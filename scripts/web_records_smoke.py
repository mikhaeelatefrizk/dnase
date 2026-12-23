"""Exercise large collections using only synthetic file labels and inert markers."""
import argparse
from pathlib import Path
import hashlib
import json
import tempfile

from playwright.sync_api import expect, sync_playwright
from web_ui_smoke import quiet, site


def check_issue_pager(page):
    # Recreate the short last page that moved a focused button behind the
    # fixed header in iPhone Safari. Playwright's visibility alone misses it.
    loc = page.locator
    original = page.viewport_size
    page.set_viewport_size({'width': 440, 'height': 810})
    quiet(page)
    assert loc('#inspectTable').evaluate('el => el.scrollWidth > el.clientWidth')
    expect(loc('#inspectScroll')).to_be_visible()
    expect(loc('#inspectTable')).to_have_attribute('aria-describedby', 'inspectRange inspectScroll')

    def check_page(button, target, first, last, *, tap=False):
        loc(button).evaluate("""b => {
            b.scrollIntoView({block:'center', behavior:'instant'});
            b.focus({preventScroll:true});
        }""")
        if tap:
            # WebKit can focus the containing section when a button is tapped.
            loc('#inspect').evaluate('el => el.focus({preventScroll:true})')
            loc(button).tap()
        else:
            page.keyboard.press('Enter')
        expect(loc('#inspectRange')).to_have_text(f'Showing {first:,}–{last:,} of 10,026')
        quiet(page)
        if not tap:
            expect(loc(target)).to_be_focused()
        positions = page.evaluate("""target => {
            const header = document.querySelector('.topbar').getBoundingClientRect().bottom;
            return ['#inspectRange', target].map(selector => {
                const node = document.querySelector(selector);
                const r = node.getBoundingClientRect();
                const hit = document.elementFromPoint(r.x+r.width/2, r.y+r.height/2);
                return {selector, header, top:r.top, bottom:r.bottom, height:innerHeight,
                    visible:r.top>=header && r.bottom<=innerHeight && node.contains(hit)};
            });
        }""", target)
        assert all(item['visible'] for item in positions), positions

    check_page('#inspectLast', '#inspectPrev', 10026, 10026)
    expect(loc('#inspectRows tr').last.locator('td').first).to_have_text('10,026')
    expect(loc('#inspectIssuesHeading')).to_be_visible()
    expect(loc('#inspectIssuesHeading')).to_have_text('First 20 issues in the file')
    check_page('#inspectPrev', '#inspectPrev', 10001, 10025)
    check_page('#inspectNext', '#inspectPrev', 10026, 10026)
    check_page('#inspectFirst', '#inspectNext', 1, 25)

    for width, height in [(320, 568), (568, 320)]:
        page.set_viewport_size({'width': width, 'height': height})
        quiet(page)
        check_page('#inspectLast', '#inspectPrev', 10026, 10026, tap=True)
        check_page('#inspectFirst', '#inspectNext', 1, 25, tap=True)

    # Change focus in the same task, before the real FileReader can finish.
    assert loc('#inspectLast').evaluate("""button => {
        button.focus({preventScroll:true});
        button.click();
        document.getElementById('inspectGo').focus({preventScroll:true});
        return document.getElementById('inspectTable').getAttribute('aria-busy')==='true'
            && document.activeElement.id==='inspectGo';
    }""")
    expect(loc('#inspectRange')).to_have_text('Showing 10,026–10,026 of 10,026')
    quiet(page)
    expect(loc('#inspectGo')).to_be_focused()
    page.set_viewport_size(original)


def exercise(browser, base, root, total, wide):
    ctx = browser.new_context(viewport={'width': 360, 'height': 740}, has_touch=True,
                              service_workers='block', accept_downloads=True)
    ctx.set_default_timeout(30000)
    page = ctx.new_page()
    errors = []
    page.on('pageerror', lambda exc: errors.append('page error ' + str(exc)[:90]))
    page.on('websocket', lambda _: errors.append('unexpected socket'))

    def inspect(request):
        if (request.method != 'GET' or not request.url.startswith((base + '/', 'blob:', 'data:'))
                or 'inert-many' in request.url or 'qa_note' in request.url):
            errors.append('unexpected request')

    page.on('request', inspect)
    page.on('dialog', lambda d: d.accept() if d.type == 'beforeunload' else d.dismiss())
    loc = page.locator

    def save(button):
        with page.expect_download(timeout=45000) as capture:
            loc(button).click()
        download = capture.value
        assert download.failure() is None
        return download.path().read_bytes()

    def assert_fit():
        assert page.evaluate('document.documentElement.scrollWidth <= innerWidth + 1')

    name = 'inert-many.fa'
    filler = ' ' + 'x' * 3200 if wide else ''
    def label(i):
        return 'ID1' + 'x' * 125 if i == 1 else f'ID{i}'

    raw = b''.join(f'>{label(i)}{filler}\nN\n'.encode() for i in range(1, total + 1))
    source = root / name
    source.write_bytes(raw)
    digest = hashlib.sha256(raw).hexdigest()

    try:
        page.goto(base + '/')
        build = page.evaluate("async () => (await import('/core/workspace.js')).BUILD")
        expect(loc('#importBtn')).to_be_enabled(timeout=30000)
        loc('#fileInput').set_input_files(str(source))
        expect(loc('#digest')).to_have_text(digest, timeout=60000)
        expect(loc('#recordSelect option')).to_have_count(100)
        expect(loc('#recordsBody tr')).to_have_count(100)
        assert_fit()
        # WebKit can let the full native option label widen the page.
        expect(loc('#recordSelect option:checked')).to_contain_text(label(1))
        page.set_viewport_size({'width': 704, 'height': 740})
        assert_fit()
        page.set_viewport_size({'width': 360, 'height': 740})
        loc('#jumpValue').fill(str(total + 1))
        loc('#jumpGo').click()
        expect(loc('#jumpValue')).to_have_attribute('aria-invalid', 'true')
        expect(loc('#recordSelect')).to_have_value('0')
        loc('#jumpValue').fill(str(total))
        loc('#jumpValue').press('Enter')
        expect(loc('#recordSelect')).to_have_value(str(total - 1))
        expect(loc('#recordSelect option:checked')).to_contain_text(f'ID{total}')
        expect(loc('#recordsBody tr[aria-current="true"]')).to_have_count(1)
        expect(loc('#recordLength')).to_have_text('1')
        loc('#labelInput').fill('qa_note')
        loc('#jumpValue').fill('1')
        loc('#jumpGo').click()
        expect(loc('#labelInput')).to_have_value('qa_note')
        expect(loc('#recordSelect')).to_have_value(str(total - 1))
        loc('#addBtn').click()
        expect(loc('#annotationList')).to_contain_text('qa_note')
        loc('#recordsFirst').click()
        loc('#recordsBody tr').first.locator('button').click()
        expect(loc('#recordSelect')).to_have_value('0')
        loc('#recordsLast').click()
        expect(loc('#recordsBody tr').last.locator('th')).to_have_text(f'ID{total}')
        loc('#jumpBy').select_option('id')
        loc('#jumpValue').fill(f'ID{total}')
        loc('#jumpGo').click()
        expect(loc('#recordSelect')).to_have_value(str(total - 1))
        assert_fit()
        report_bytes = save('#exportReportBtn')
        report = json.loads(report_bytes)
        assert report['build'] == build and report['sha256'] == digest
        assert len(report['records']) == total
        assert all(row['id'] == label(i) for i, row in enumerate(report['records'], 1))
        assert report['annotations'][0]['recordId'] == f'ID{total}'
        saved = root / 'verified.json'
        saved.write_bytes(report_bytes)
        if wide:
            assert len(report_bytes) > 32 * 1024**2
        loc('#verifyInput').set_input_files(str(saved))
        expect(loc('#copyStatus')).to_contain_text('Report verified against', timeout=90000)
        if wide:
            damaged = root / 'damaged.json'
            with damaged.open('wb') as fh:
                fh.write(report_bytes.replace(b'xxxxxxxxx', b'xxxxxxxxZ', 1))
            loc('#verifyInput').set_input_files(str(damaged))
            expect(loc('#copyStatus')).to_contain_text('Could not verify', timeout=90000)
            expect(loc('#digest')).to_have_text(digest)
            expect(loc('#annotationList')).to_contain_text('qa_note')
            print(json.dumps(dict(stage='large report', build=build, engine=browser.browser_type.name,
                                  bytes=len(report_bytes), verified=True, damagedRejected=True,
                                  public=base.startswith('https:'), passed=True)), flush=True)
        del report_bytes, report
        packed = save('#exportWorkspaceBtn')
        assert packed.endswith(raw)
        backup = root / 'inert-many.dnase'
        backup.write_bytes(packed)
        # A successful export request is not proof that the saved file can
        # be restored. Reject a damaged copy without clearing the open work.
        expect(loc('#exportStatus')).to_contain_text('Older builds may reject this collection.')
        expect(loc('#exportStatus')).to_contain_text('Verify download')
        altered = root / 'truncated.dnase'
        altered.write_bytes(packed[:-1])
        loc('#verifyInput').set_input_files(str(altered))
        expect(loc('#copyStatus')).to_contain_text('Could not verify', timeout=90000)
        expect(loc('#reopenCopy')).to_be_hidden()
        expect(loc('#digest')).to_have_text(digest)
        expect(loc('#annotationList')).to_contain_text('qa_note')
        loc('#verifyInput').set_input_files(str(backup))
        expect(loc('#copyStatus')).to_contain_text('Workspace verified against the open file and added notes.', timeout=90000)
        expect(loc('#reopenCopy')).to_be_visible()
        expect(loc('#exportStatus')).to_contain_text('Workspace verified')
        expect(loc('#digest')).to_have_text(digest)
        expect(loc('#annotationList')).to_contain_text('qa_note')
        loc('#deviceDraft summary').click()
        loc('#rememberDraft').click()
        expect(loc('#draftMessage')).to_contain_text('Draft saved', timeout=15000)
        page.reload()
        expect(loc('#importBtn')).to_be_enabled(timeout=30000)
        if not loc('#resumeDraft').is_visible():
            loc('#deviceDraft summary').click()
        loc('#resumeDraft').click()
        expect(loc('#chooseDraft')).to_be_visible()
        loc('#draftFile').set_input_files(str(source))
        expect(loc('#status')).to_contain_text('Draft restored', timeout=60000)
        expect(loc('#recordsBody tr[aria-current="true"] th')).to_have_text(f'ID{total}')
        expect(loc('#recordSelect')).to_have_value(str(total - 1))
        expect(loc('#annotationList')).to_contain_text('qa_note')
        page.reload()
        expect(loc('#importBtn')).to_be_enabled(timeout=30000)
        loc('#fileInput').set_input_files(str(backup))
        expect(loc('#digest')).to_have_text(digest, timeout=60000)
        loc('#jumpValue').fill(str(total))
        loc('#jumpGo').click()
        expect(loc('#annotationList')).to_contain_text('qa_note')
        # Conflicting keys must fail before the browser can attach a note
        # or replace the current file. JSON.parse alone keeps only the last.
        notes = save('#exportNotesBtn')
        renamed = root / 'renamed.dnase'
        renamed.write_bytes(notes)
        loc('#verifyInput').set_input_files(str(renamed))
        expect(loc('#copyStatus')).to_contain_text('This is a notes file')
        duplicate = notes.replace(b'"label":', b'"la\\u0062el":"ignored","label":', 1)
        assert duplicate != notes and json.loads(duplicate) == json.loads(notes)
        loc('#fileInput').set_input_files(dict(name='conflict.json',mimeType='application/json',buffer=duplicate))
        expect(loc('#status')).to_contain_text('Duplicate fields in notes file')
        expect(loc('#annotationList')).to_contain_text('qa_note')
        expect(loc('#recordSelect')).to_have_value(str(total-1))
        loc('#fileInput').set_input_files(str(saved))
        expect(loc('#status')).to_contain_text('Verify download')
        expect(loc('#digest')).to_have_text(digest)
        expect(loc('#annotationList')).to_contain_text('qa_note')
        bad = root / 'inert-many-duplicate.fa'
        bad.write_bytes(raw + b'>ID2\nN\n')
        loc('#fileInput').set_input_files(str(bad))
        expect(loc('#status')).to_contain_text('Duplicate identifier', timeout=60000)
        expect(loc('#digest')).to_have_text(digest)
        expect(loc('#annotationList')).to_contain_text('qa_note')
        # Reload the original by itself. A valid renamed export must attach
        # to the last record without replacing the open source or its digest.
        page.reload()
        expect(loc('#importBtn')).to_be_enabled(timeout=30000)
        loc('#fileInput').set_input_files(str(source))
        expect(loc('#digest')).to_have_text(digest,timeout=60000)
        loc('#jumpValue').fill(str(total))
        loc('#jumpGo').click()
        expect(loc('#recordSelect')).to_have_value(str(total-1))
        expect(loc('#annotationList')).not_to_contain_text('qa_note')
        loc('#fileInput').set_input_files(str(renamed))
        expect(loc('#status')).to_contain_text('Attached 1 annotation')
        expect(loc('#annotationList')).to_contain_text('qa_note')
        expect(loc('#digest')).to_have_text(digest)
        # An unrecognizable row must not consume space for a later label.
        # Check the last record in the saved notes, then undo the single import.
        bad_rows = 10026
        labels = b'x\n'*bad_rows + f'ID{total}\t0\t1\tend_label\n'.encode()
        loc('#featureInput').set_input_files(dict(name='labels.bed', mimeType='text/plain', buffer=labels))
        expect(loc('#featureStatus')).to_contain_text('10,026 lines were skipped.', timeout=30000)
        expect(loc('#featureStatus')).to_contain_text('first 10,000 skipped lines')
        expect(loc('#featureStatus')).not_to_contain_text('Reading stopped')
        expect(loc('#annotationList')).to_contain_text('end_label')
        assert b'end_label' in save('#exportNotesBtn')
        loc('#undoBtn').click()
        expect(loc('#annotationList')).not_to_contain_text('end_label')
        expect(loc('#annotationList')).to_contain_text('qa_note')
        expect(loc('#digest')).to_have_text(digest)
        assert_fit()
        assert not errors, errors
        print(json.dumps(dict(stage='workbench', skippedRows=bad_rows, laterLabel=True, undo=True, build=build, engine=browser.browser_type.name,
                              rows=total, report=True, draft=True, backup=True, rejectedDuplicate=True,
                              historicalWarning=True, truncatedRejected=True, copyRechecked=True,
                              duplicateNoteRejected=True, renamedNotes=True, noteRestored=True, reportHint=True,
                              public=base.startswith('https:'), passed=True)), flush=True)

        page.goto(base + '/tools#inspect')
        metadata = root / 'inert-many.gb'
        metadata.write_bytes(b''.join(
            f'LOCUS       ENTRY 0 bp\nACCESSION   ID{i}\nORIGIN\n//\n'.encode()
            for i in range(1, total + 1)))
        expect(loc('#inspectSample')).to_be_enabled(timeout=30000)
        loc('#inspectFile').set_input_files(str(metadata))
        expect(loc('#inspectSummary')).to_contain_text(f'{total:,} records', timeout=60000)
        expect(loc('#inspectRows tr')).to_have_count(25)
        loc('#inspectLast').click()
        expect(loc('#inspectRows tr').last.locator('td').nth(1)).to_have_text(f'ID{total}')
        loc('#inspectFirst').click()
        expect(loc('#inspectRows tr').first.locator('td').nth(1)).to_have_text('ID1')
        loc('#inspectPage').fill('401')
        loc('#inspectGo').click()
        expect(loc('#inspectRows tr').first.locator('td').nth(1)).to_have_text('ID10001')
        assert_fit()
        details = json.loads(save('#inspectSave'))
        assert details['build'] == build and len(details['records']) == total
        assert all(row['id'] == f'ID{i}' and row['record'] == i
                   for i, row in enumerate(details['records'], 1))
        # An inconsistent declared count generates one diagnostic per empty
        # row. The detail preview stays small and the full download stays intact.
        invalid_count = 10026
        noisy = b'LOCUS       ITEM 1 bp\nACCESSION   INERT\nORIGIN\n//\n' * invalid_count
        loc('#inspectFile').set_input_files(dict(name='empty-labels.gb', mimeType='text/plain', buffer=noisy))
        expect(loc('#inspectSummary')).to_contain_text('10,026 issues', timeout=30000)
        expect(loc('#inspectIssues li')).to_have_count(20)
        check_issue_pager(page)
        expect(loc('#inspectRows tr').last.locator('td').first).to_have_text('10,026')
        assert_fit()
        noisy_report = json.loads(save('#inspectSave'))
        assert len(noisy_report['records']) == len(noisy_report['issues']) == invalid_count
        assert noisy_report['problemsDropped'] == 0
        assert all(item['record'] == i for i, item in enumerate(noisy_report['issues'], 1))
        loc('#inspectClear').click()
        expect(loc('#inspectIssuesHeading')).to_be_hidden()
        assert loc('#inspectScroll').evaluate('el => el.hidden')
        expect(loc('#inspectTable')).to_have_attribute('aria-describedby', 'inspectRange')
        print(json.dumps(dict(stage='issue export', engine=browser.browser_type.name, build=build,
                              rows=invalid_count, visible=20, exported=invalid_count, dropped=0,
                              pagerWidth=440, touchWidths=[320,568], pagerUnobscured=True, preservedFocus=True, scrollHint=True,
                              public=base.startswith('https:'), passed=True)), flush=True)
        # Shared long prefixes, an astral symbol at the display boundary,
        # and a page whose full JSON is bigger than the bounded page read.
        shared = 'x'*255 + '\U0001f9ed'
        names = [shared + '-' + str(i) + ('y'*6000 if 26 <= i <= 50 else '')
                 for i in range(1,52)]
        labels = ''.join(f'LOCUS       ITEM 0 bp\nACCESSION   {value}\nORIGIN\n//\n'
                         for value in names)
        loc('#inspectFile').set_input_files(dict(name='labels.gb',mimeType='text/plain',
                                                  buffer=labels.encode('utf8')))
        expect(loc('#inspectSummary')).to_contain_text('51 records')
        expect(loc('#inspectSummary')).to_contain_text('full identifiers')
        for number in (1,26,51,26,1):
            loc('#inspectPage').fill(str((number-1)//25+1))
            loc('#inspectGo').click()
            cells = loc('#inspectRows tr').first.locator('td')
            expect(cells.first).to_have_text(str(number))
            disclosure = cells.nth(1).locator('details')
            preview = disclosure.locator('bdi')
            assert not disclosure.evaluate('el => el.open')
            expect(preview).to_be_hidden()
            toggle = disclosure.locator('summary')
            expect(toggle).to_have_accessible_name(f'ID preview for record {number}')
            toggle.click()
            expect(preview).to_be_visible()
            expect(preview).to_have_text(f'{shared}… [record {number} preview]')
            assert_fit()
            toggle.click()
            expect(preview).to_be_hidden()
            assert_fit()
        checked = json.loads(save('#inspectSave'))
        assert [r['id'] for r in checked['records']] == names
        print(json.dumps(dict(stage='long identifiers',engine=browser.browser_type.name,
                              build=build,rows=51,exact=True,disclosure=True,public=base.startswith('https:'),
                              passed=True)),flush=True)
        loc('#inspectFile').set_input_files(dict(name='invalid.gb', mimeType='text/plain',
                                                  buffer=b'\xff\xfe\xff\xfe'))
        expect(loc('#inspectStatus')).to_have_attribute('data-error', 'yes')
        expect(loc('#inspectSave')).to_be_hidden()
        expect(loc('#inspectRows tr')).to_have_count(0)
        loc('#inspectSample').click()
        expect(loc('#inspectSummary')).to_contain_text('1 record')
        assert not errors, errors
        print(json.dumps(dict(stage='inspector', build=build, engine=browser.browser_type.name,
                              rows=total, completeDownload=True, recovered=True,
                              public=base.startswith('https:'), passed=True)), flush=True)

        # Browser File objects keep the fixture off disk. Even the first
        # empty file requires a successful asynchronous read.
        page.goto(base + '/files')
        expect(loc('#choose')).to_be_enabled(timeout=30000)
        payloads = {'2': 'second file', '5001': 'middle \u2713\n',
                    '8192': 'batch boundary', '10001': 'final file\r\n'}
        loc('#picked').evaluate("""(input, payloads) => {
            const dt = new DataTransfer();
            for (let i = 1; i <= 10001; ++i) {
                const parts = payloads[i] ? [payloads[i]] : [];
                dt.items.add(new File(parts, 'row-' + i));
            }
            input.files = dt.files;
            input.dispatchEvent(new Event('change', {bubbles:true}));
        }""", payloads)
        expect(loc('#total')).to_contain_text('10,001 selected')
        loc('#pages summary').click()
        loc('#fileNumber').fill('10001')
        loc('#fileNumber').press('Enter')
        last = loc('#list li').last
        expect(last.locator('bdi')).to_have_text('row-10001')
        expect(last.locator('button').first).to_be_focused()
        assert_fit()
        queue_checks = {}
        if not wide:
            # The worker also reads empty files asynchronously. Start followed
            # immediately by Pause can legitimately suspend the very first read.
            # Exercise the other race here. Register before the app's listener and
            # press Pause with a real completion in flight. No events are faked.
            page.evaluate("""() => {
                const NativeWorker = window.Worker;
                let watching = false;
                window.Worker = class extends NativeWorker {
                    constructor(...args) {
                        super(...args);
                        if (new URL(args[0], location.href).pathname !== '/byte-worker.js') return;
                        watching = true;
                        const pauseAtBoundary = event => {
                            if (event.data?.type !== 'done') return;
                            this.removeEventListener('message', pauseAtBoundary);
                            document.getElementById('pause').click();
                        };
                        this.addEventListener('message', pauseAtBoundary);
                    }
                };
                try {
                    document.getElementById('start').click();
                } finally {
                    window.Worker = NativeWorker;
                }
                if (!watching) throw new Error('The file checker did not start');
            }""")
            expect(loc('#pause')).to_have_text('Resume', timeout=30000)
            expect(loc('#pause')).to_be_visible()
            expect(loc('#pause')).to_be_enabled()
            expect(loc('#summary')).to_contain_text('1 of 10,001 checked.', timeout=30000)
            paused = loc('#summary').inner_text()
            assert paused.startswith('1 of 10,001 checked.'), paused
            expect(loc('#stop')).to_be_enabled()
            expect(loc('#saveList')).to_be_disabled()
            page.wait_for_timeout(750)
            assert loc('#summary').inner_text() == paused
            expect(loc('#pause')).to_have_text('Resume')
            loc('#pause').click()
            expect(loc('#summary')).to_contain_text('10,001 of 10,001 checked.', timeout=150000)
            expect(loc('#names')).not_to_be_checked()
            checklist = save('#saveList')
            manifest = json.loads(checklist)
            assert manifest['version'] == 1 and manifest['algorithm'] == 'SHA-256'
            assert len(manifest['entries']) == 10001 and b'row-' not in checklist
            for i, item in enumerate(manifest['entries'], 1):
                expected = payloads.get(str(i), '').encode('utf-8')
                assert item == {'size': len(expected), 'digest': hashlib.sha256(expected).hexdigest()}, i
            with page.expect_file_chooser() as chooser:
                loc('#loadList').click()
            chooser.value.set_files(dict(name='queue.json', mimeType='application/json', buffer=checklist))
            expect(loc('#result')).to_contain_text('Exact match. 10,001 of 10,001 checksums match', timeout=45000)
            assert_fit()
            queue_checks = dict(pausedAfter=1, resumed=True, checked=10001,
                                anonymousDownload=True, rechecked=True)
        loc('#clear').click()
        expect(loc('#list li')).to_have_count(0)
        expect(loc('#pages')).to_be_hidden()
        assert not errors, errors
        print(json.dumps(dict(stage='file queue', build=build, engine=browser.browser_type.name,
                              files=10001, jump=True, cleared=True,
                              public=base.startswith('https:'), passed=True, **queue_checks)), flush=True)
    finally:
        ctx.close()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    target = parser.add_mutually_exclusive_group(required=True)
    target.add_argument('--root', type=Path)
    target.add_argument('--public', action='store_true')
    parser.add_argument('--engine', choices=['chromium', 'firefox', 'webkit'])
    parser.add_argument('--rows', type=int, default=10026)
    parser.add_argument('--wide', action='store_true', help='Verify a report above 32 MiB and detect a changed byte')
    args = parser.parse_args()
    if args.wide and args.rows > 12000:
        parser.error('The wide-header fixture supports up to 12,000 labels.')
    if not 10001 <= args.rows <= 100000:
        parser.error('The regression fixture requires 10,001 to 100,000 labels.')
    with site(args.root) as base, sync_playwright() as pw:
        for name in ([args.engine] if args.engine else ['chromium', 'firefox', 'webkit']):
            with tempfile.TemporaryDirectory(prefix='dnase-records-') as folder:
                with getattr(pw, name).launch() as browser:
                    exercise(browser, base, Path(folder), args.rows, args.wide)


if __name__ == '__main__':
    main()
