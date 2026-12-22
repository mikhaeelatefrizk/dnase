"""Exercise real standalone imports and exports with inert file labels."""
import argparse
from functools import partial
import hashlib
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Thread

from playwright.sync_api import expect, sync_playwright


class SilentHandler(SimpleHTTPRequestHandler):
    def log_message(self, *args):
        pass


def check(browser, url, folder, count):
    with browser.new_context(viewport={'width': 320, 'height': 740}, accept_downloads=True,
                             service_workers='block') as ctx:
        page = ctx.new_page()
        page.set_default_timeout(45000)
        errors = []
        page.on('pageerror', lambda e: errors.append('page error'))
        page.on('request', lambda r: errors.append('unexpected request')
                if r.method != 'GET' or not r.url.startswith((url, 'blob:', 'data:'))
                or 'inert-private' in r.url else None)
        page.on('websocket', lambda ws: errors.append('socket'))
        discard = False
        page.on('dialog', lambda d: d.accept() if discard else d.dismiss())
        page.goto(url)
        loc = page.locator
        expect(loc('#recordLength')).to_have_text('720')
        expect(loc('#recordJump')).to_be_hidden()
        final = 'x' * 128
        raw = b''.join(f'>item{i}\nN\n'.encode() for i in range(1, count)) + ('>'+final+'\nN\n').encode()
        digest = hashlib.sha256(raw).hexdigest()
        source = folder / 'inert-private.fa'
        source.write_bytes(raw)
        loc('#fileInput').set_input_files(str(source))
        expect(loc('#digest')).to_have_text(digest, timeout=90000)
        expect(loc('#recordSelect option')).to_have_count(100)
        loc('#jumpNext').click()
        expect(loc('#recordSelect')).to_have_value('100')
        loc('#labelInput').fill('unsaved')
        loc('#jumpPrev').focus()
        loc('#jumpPrev').press('Enter')
        expect(loc('#recordSelect')).to_have_value('100')
        expect(loc('#labelInput')).to_have_value('unsaved')
        loc('#labelInput').fill('')
        loc('#jumpPrev').focus()
        loc('#jumpPrev').press('Enter')
        expect(loc('#jumpNext')).to_be_focused()
        expect(loc('#recordSelect')).to_have_value('0')
        loc('#jumpValue').fill(str(count+1))
        loc('#jumpValue').press('Enter')
        expect(loc('#jumpValue')).to_have_attribute('aria-invalid', 'true')
        loc('#labelInput').fill('draft')
        loc('#jumpValue').fill(str(count))
        loc('#jumpGo').click()
        expect(loc('#recordSelect')).to_have_value('0')
        expect(loc('#labelInput')).to_have_value('draft')
        discard = True
        loc('#jumpGo').click()
        expect(loc('#recordSelect')).to_have_value(str(count-1))
        expect(loc('#labelInput')).to_have_value('')
        expect(loc('#recordSelect option:checked')).to_have_text(final)
        expect(loc('#jumpNext')).to_be_disabled()
        expect(loc('#recordSelect option')).to_have_count((count-1)%100+1)
        for width in (320, 390, 704, 768, 1024, 1366):
            page.set_viewport_size({'width': width, 'height': 740})
            page.evaluate('document.fonts.ready')
            assert page.evaluate('document.documentElement.scrollWidth <= innerWidth + 1'), width
        loc('#labelInput').fill('Last row')
        loc('#addBtn').click()
        expect(loc('#annotationList')).to_contain_text('Last row')

        def save(selector, filename):
            path = folder / filename
            with page.expect_download(timeout=90000) as download:
                loc(selector).click()
            download.value.save_as(str(path))
            assert not download.value.failure()
            return path

        report = json.loads(save('#exportReportBtn', 'report.json').read_bytes())
        assert report['version']=='0.1.0' and report['sha256']==digest
        assert report['annotations'][0]['recordId']==final
        assert len(report['records'])==count and report['records'][-1]['id']==final
        assert all(v['id']==f'item{i}' for i,v in enumerate(report['records'][:-1],1))
        del report
        backup = save('#exportWorkspaceBtn','copy.dnase')
        assert backup.read_bytes().endswith(raw)
        loc('#sampleBtn').click()
        expect(loc('#recordJump')).to_be_hidden()
        loc('#fileInput').set_input_files(str(backup))
        expect(loc('#digest')).to_have_text(digest, timeout=90000)
        loc('#jumpBy').select_option('id')
        loc('#jumpValue').fill(final)
        loc('#jumpValue').press('Enter')
        expect(loc('#recordSelect')).to_have_value(str(count-1))
        expect(loc('#annotationList')).to_contain_text('Last row')
        saved=backup.read_bytes()
        length=int.from_bytes(saved[8:12],'big')
        before=saved[12:12+length]
        amended=before.replace(b'"label":',b'"la\\u0062el":"ignored","label":',1)
        assert amended!=before and json.loads(amended)==json.loads(before)
        conflict=folder/'ambiguous.dnase'
        conflict.write_bytes(saved[:8]+len(amended).to_bytes(4,'big')+amended+saved[12+length:])
        loc('#fileInput').set_input_files(str(conflict))
        expect(loc('#status')).to_contain_text('Duplicate fields in workspace metadata')
        expect(loc('#digest')).to_have_text(digest)
        expect(loc('#recordSelect')).to_have_value(str(count-1))
        expect(loc('#annotationList')).to_contain_text('Last row')
        source.write_bytes(raw+b'>item1\nN\n')
        loc('#fileInput').set_input_files(str(source))
        expect(loc('#status')).to_contain_text('Duplicate identifier', timeout=90000)
        expect(loc('#digest')).to_have_text(digest)
        expect(loc('#annotationList')).to_contain_text('Last row')
        assert not errors,errors
        print(json.dumps(dict(engine=browser.browser_type.name, version=browser.version,
                              records=count, exactBytes=True, draft=True, restored=True,
                              rejectedDuplicate=True, rejectedConflictingMetadata=True, widths=6, passed=True)),flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--root', type=Path, required=True)
    parser.add_argument('--engine', choices=('chromium','firefox','webkit'), default='chromium')
    parser.add_argument('--rows', type=int, default=10026)
    args = parser.parse_args()
    if not 10001 <= args.rows <= 100000:
        parser.error('Use 10,001 to 100,000 inert labels for this test.')
    root = args.root.resolve(strict=True)
    assert (root / 'index.html').is_file()
    handler = partial(SilentHandler, directory=str(root))
    with TemporaryDirectory() as folder, ThreadingHTTPServer(('127.0.0.1',0),handler) as server:
        thread = Thread(target=server.serve_forever,daemon=True)
        thread.start()
        try:
            with sync_playwright() as pw, getattr(pw,args.engine).launch() as browser:
                check(browser, f'http://127.0.0.1:{server.server_port}/', Path(folder), args.rows)
        finally:
            server.shutdown()
            thread.join()


if __name__=='__main__':
    main()
