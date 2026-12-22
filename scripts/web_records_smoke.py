"""Exercise large collections using only synthetic file labels and inert markers."""
import argparse
from pathlib import Path
import hashlib
import json
import tempfile

from playwright.sync_api import expect, sync_playwright
from web_ui_smoke import site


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
        bad = root / 'inert-many-duplicate.fa'
        bad.write_bytes(raw + b'>ID2\nN\n')
        loc('#fileInput').set_input_files(str(bad))
        expect(loc('#status')).to_contain_text('Duplicate identifier', timeout=60000)
        expect(loc('#digest')).to_have_text(digest)
        expect(loc('#annotationList')).to_contain_text('qa_note')
        assert not errors, errors
        print(json.dumps(dict(stage='workbench', build=build, engine=browser.browser_type.name,
                              rows=total, report=True, draft=True, backup=True, rejectedDuplicate=True,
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
            cell = loc('#inspectRows tr').first.locator('td').nth(1)
            expect(cell).to_have_text(f'{shared}… [record {number} preview]')
            assert_fit()
        checked = json.loads(save('#inspectSave'))
        assert [r['id'] for r in checked['records']] == names
        print(json.dumps(dict(stage='long identifiers',engine=browser.browser_type.name,
                              build=build,rows=51,exact=True,public=base.startswith('https:'),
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

        # Use inert browser File objects so the check does not need 10,001
        # local disk files or 10,001 checksum workers on the CI machine.
        page.goto(base + '/files')
        expect(loc('#choose')).to_be_enabled(timeout=30000)
        loc('#picked').evaluate("""input => {
            const dt = new DataTransfer();
            for (let i = 1; i <= 10001; ++i) dt.items.add(new File([], 'row-' + i));
            input.files = dt.files;
            input.dispatchEvent(new Event('change', {bubbles:true}));
        }""")
        expect(loc('#total')).to_contain_text('10,001 selected')
        loc('#pages summary').click()
        loc('#fileNumber').fill('10001')
        loc('#fileNumber').press('Enter')
        last = loc('#list li').last
        expect(last.locator('bdi')).to_have_text('row-10001')
        expect(last.locator('button').first).to_be_focused()
        assert_fit()
        loc('#clear').click()
        expect(loc('#list li')).to_have_count(0)
        expect(loc('#pages')).to_be_hidden()
        assert not errors, errors
        print(json.dumps(dict(stage='file queue', build=build, engine=browser.browser_type.name,
                              files=10001, jump=True, cleared=True,
                              public=base.startswith('https:'), passed=True)), flush=True)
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
