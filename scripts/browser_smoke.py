"""Run with Python Playwright and Chromium. Optionally set DNASE_URL or CHROMIUM_PATH."""
import hashlib, json, os, tempfile
from pathlib import Path
from playwright.sync_api import sync_playwright, expect

URL = os.environ.get('DNASE_URL', 'http://127.0.0.1:3000/')
with sync_playwright() as pw, tempfile.TemporaryDirectory() as wd:
    browser = pw.chromium.launch(headless=True, executable_path=os.environ.get('CHROMIUM_PATH') or None)
    ctx = browser.new_context(accept_downloads=True, viewport={'width': 1365, 'height': 900})
    page = ctx.new_page()
    errors = []
    page.on('pageerror', lambda e: errors.append(str(e)))
    def dialog(d):
        if d.type == 'prompt': d.accept('Renamed review window')
        else: d.accept()
    page.on('dialog', dialog)
    page.goto(URL)
    expect(page.locator('#recordLength')).to_have_text('720')
    expect(page.locator('#gcValue')).to_have_text('48.88%')
    expect(page.locator('#sequence .base')).to_have_count(240)
    expect(page.locator('#annotationCount')).to_have_text('3')
    page.get_by_role('button', name='Inspect Ambiguity window', exact=True).click()
    assert ''.join(page.locator('#sequence .selected').all_inner_texts()) == 'NNRY'
    page.locator('#nextPage').click()
    expect(page.locator('#pageLabel')).to_contain_text('241–480')
    page.locator('#recordSelect').select_option('1')
    expect(page.locator('#gcValue')).to_have_text('N/A')
    page.locator('#recordSelect').select_option('2')
    expect(page.locator('#gcValue')).to_have_text('66.67%')
    # Observe all requests after initialization; only same-origin static assets are expected.
    requests = []
    def intercept(route):
        from urllib.parse import urlsplit
        if route.request.method != 'GET' or urlsplit(route.request.url).netloc != urlsplit(URL).netloc or urlsplit(route.request.url).query or 'private-record' in route.request.url:
            requests.append((route.request.method, route.request.url)); route.abort()
        else: route.continue_()
    ctx.route('**/*', intercept)
    original=b'>private-record\r\nACGTNNGC\r\n'
    page.locator('#fileInput').set_input_files({'name':'input.fa','mimeType':'text/plain','buffer': original})
    expect(page.locator('#fileLabel')).to_contain_text('input.fa')
    expect(page.locator('#digest')).to_have_text(hashlib.sha256(original).hexdigest())
    expect(page.locator('#sequence .base')).to_have_count(8)
    page.locator('#startInput').fill('2');page.locator('#endInput').fill('4');page.locator('#labelInput').fill('Review window');page.locator('#addBtn').click()
    expect(page.locator('#annotationCount')).to_have_text('1')
    page.get_by_role('button',name='Rename Review window',exact=True).click()
    expect(page.get_by_role('button',name='Inspect Renamed review window',exact=True)).to_be_visible()
    page.get_by_role('button',name='Remove Renamed review window',exact=True).click()
    expect(page.locator('#annotationCount')).to_have_text('0');page.locator('#undoBtn').click();page.locator('#redoBtn').click();page.locator('#undoBtn').click()
    expect(page.locator('#annotationCount')).to_have_text('1')
    page.locator('#endInput').fill('9');page.locator('#applyIntervalBtn').click();expect(page.locator('#status')).to_contain_text('whole coordinates')
    with page.expect_download() as evt: page.locator('#exportReportBtn').click()
    report=json.loads(Path(evt.value.path()).read_text())
    assert report['annotations'][0]['label']=='Renamed review window'
    assert abs(report['records'][0]['gc']['percent']-100*4/6)<1e-9
    assert report['records'][0]['symbolCounts']['N']==2 and report['sha256']==hashlib.sha256(original).hexdigest()
    with page.expect_download() as evt: page.locator('#exportWorkspaceBtn').click()
    path=Path(wd)/'session.dnase';evt.value.save_as(path)
    page.locator('#fileInput').set_input_files(path)
    expect(page.locator('#status')).to_have_text('Local workspace ready.');expect(page.locator('#undoBtn')).to_be_disabled()
    expect(page.get_by_role('button',name='Inspect Renamed review window',exact=True)).to_be_visible()
    corrupt=bytearray(path.read_bytes());corrupt[-3]=ord('T')
    page.locator('#fileInput').set_input_files({'name':'bad.dnase','mimeType':'application/octet-stream','buffer':bytes(corrupt)})
    expect(page.locator('#status')).to_contain_text('SHA-256');expect(page.locator('#annotationCount')).to_have_text('1')
    page.locator('#fileInput').set_input_files({'name':'bad.fa','mimeType':'text/plain','buffer':b'>bad\nACGTU\n'})
    expect(page.locator('#status')).to_contain_text('Could not open input');expect(page.locator('#fileLabel')).to_contain_text('input.fa')
    # Cancel an in-flight import before its worker can replace the active workspace.
    page.evaluate("""() => { const t=new DataTransfer();t.items.add(new File(['>cancel\\n', 'A'.repeat(2**20)], 'cancel.fa'));const f=document.querySelector('#fileInput');f.files=t.files;f.dispatchEvent(new Event('change'));document.querySelector('#cancelBtn').click(); }""")
    expect(page.locator('#status')).to_contain_text('cancelled');expect(page.locator('#fileLabel')).to_contain_text('input.fa')
    ctx.set_offline(True)
    page.locator('#startInput').fill('8');page.locator('#endInput').fill('8');page.locator('#applyIntervalBtn').click();expect(page.locator('#sequence .selected')).to_have_count(1);expect(page.locator('#sequence .selected')).to_have_text('C')
    page.locator('#labelInput').fill('Offline note');page.locator('#addBtn').click();expect(page.locator('#annotationCount')).to_have_text('2');page.locator('#undoBtn').click();expect(page.locator('#annotationCount')).to_have_text('1')
    ctx.set_offline(False)
    assert not errors and not requests,(errors,requests)
    page.set_viewport_size({'width':390,'height':844})
    assert page.evaluate('document.documentElement.scrollWidth <= innerWidth'), 'page overflow on mobile'
    ctx.close();browser.close()
print('Browser checks passed: sample, pagination, selection, import, deterministic GC, edits, undo/redo, reports, workspace round-trip, failed imports, mobile width, and no observed data-bearing requests.')
