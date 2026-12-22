"""End-to-end checks on the built site with disposable browser profiles and synthetic text."""
import argparse
import json
from pathlib import Path

from playwright.sync_api import expect, sync_playwright

from web_ui_smoke import ENGINES, site


def download(page, button):
    with page.expect_download() as waiting:
        page.locator(button).click()
    item = waiting.value
    try:
        return item.path().read_text('utf-8')
    finally:
        item.delete()


def exercise(browser, base):
    errors = []
    with browser.new_context(viewport={'width': 360, 'height': 760}, reduced_motion='reduce',
                             service_workers='block') as ctx:
        page = ctx.new_page()
        page.set_default_timeout(20_000)
        page.on('pageerror', lambda exc: errors.append(str(exc)[:160]))
        page.on('request', lambda req: errors.append('unexpected request')
                if (not req.url.startswith(base + '/') or req.method != 'GET' or
                    'SYNTHETIC-ID' in req.url or 'secret-text' in req.url) and
                not req.url.startswith(('blob:', 'data:')) else None)
        page.on('websocket', lambda _: errors.append('unexpected websocket'))
        page.goto(base + '/tools?theme=dark#inspect', wait_until='load', timeout=35000)
        loc = page.locator
        loc('#inspectSample').click()
        expect(loc('#inspectSummary')).to_contain_text('No structural issues found')
        expect(loc('#inspectIssuesHeading')).to_be_hidden()
        assert loc('#inspectRows td').all_inner_texts() == ['1', 'SAMPLE', '8', '8', 'bp', '0', 'Present']
        report = json.loads(download(page, '#inspectSave'))
        assert report['records'][0]['read'] == 8 and report['issues'] == []
        assert 'acgt' not in json.dumps(report).lower()
        loc('#inspectClear').click()
        expect(loc('#inspectReport')).to_be_hidden()
        row = b'LOCUS       TEST 4 bp\nACCESSION   SYNTHETIC-ID\nORIGIN\n        1 acgt\n//\n'
        def upload(data):
            loc('#inspectFile').set_input_files({'name':'secret-text.gb', 'mimeType':'text/plain', 'buffer':data})
        upload(row * 26)
        expect(loc('#inspectRange')).to_have_text('Showing 1–25 of 26')
        loc('#inspectNext').click()
        expect(loc('#inspectRange')).to_have_text('Showing 26–26 of 26')
        loc('#inspectPrev').click()
        expect(loc('#inspectRows tr')).to_have_count(25)
        upload(row[:-3])
        expect(loc('#inspectIssues')).to_contain_text('incomplete')
        upload(b'unrelated content')
        expect(loc('#inspectStatus')).to_have_attribute('data-error','yes')
        expect(loc('#inspectSave')).to_be_hidden()
        assert loc('#inspectRows').inner_text() == ''
        loc('#compareSample').click()
        expect(loc('#compareSummary')).to_contain_text('85.71% identity')
        assert 'GATTACA' in download(page, '#compareSave')
        loc('#compareA').fill('>first\nAC\n>second\nAC')
        expect(loc('#compareReport')).to_be_hidden()
        loc('#compareStart').click()
        expect(loc('#compareStatus')).to_contain_text('one record only')
        loc('#compareA').fill('>secret-text\nACU')
        loc('#compareB').fill('ACT')
        for mode in ('global', 'local', 'semiglobal'):
            loc('#compareMode').select_option(mode)
            loc('#compareStart').click()
            expect(loc('#compareSummary')).to_contain_text('100.00% identity')
            assert 'secret-text' not in download(page,'#compareSave')
        loc('#compareType').select_option('protein')
        expect(loc('#compareReport')).to_be_hidden()
        loc('#compareA').fill('ACDE')
        loc('#compareB').fill('ACDE')
        loc('#compareStart').click()
        expect(loc('#compareSummary')).to_contain_text('100.00% identity')
        assert 'BLOSUM62' in download(page, '#compareSave')
        loc('#compareClear').click()
        expect(loc('#compareA')).to_have_value('')
        expect(loc('#compareB')).to_have_value('')
        expect(loc('#compareSave')).to_be_hidden()
        assert loc('#compareLines').text_content() == ''
        # Cancel synchronously, before even a cached worker can reply.
        loc('#compareSample').evaluate("button => {button.click(); document.getElementById('compareStop').click()}")
        expect(loc('#compareStatus')).to_contain_text('Stopped')
        expect(loc('#compareReport')).to_be_hidden()
        assert page.evaluate('document.documentElement.scrollWidth - innerWidth') <= 1
        assert not errors, errors[:4]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    target = parser.add_mutually_exclusive_group(required=True)
    target.add_argument('--root', type=Path)
    target.add_argument('--public', action='store_true')
    parser.add_argument('--engine', choices=ENGINES)
    options = parser.parse_args()
    with site(options.root) as origin, sync_playwright() as pw:
        for name in ([options.engine] if options.engine else ENGINES):
            browser = getattr(pw, name).launch(headless=True)
            try:
                exercise(browser, origin)
            finally:
                browser.close()
            print(name, 'passed, real workers, synthetic inputs and downloads', flush=True)


if __name__ == '__main__':
    main()
