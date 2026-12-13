"""Run with Python Playwright and Chromium. Optionally set DNASE_URL or CHROMIUM_PATH."""
import hashlib, json, os, tempfile
from pathlib import Path
from urllib.parse import urljoin
from playwright.sync_api import sync_playwright, expect

URL = os.environ.get('DNASE_URL', 'http://127.0.0.1:3000/')
with sync_playwright() as pw, tempfile.TemporaryDirectory() as wd:
    browser = pw.chromium.launch(headless=True, executable_path=os.environ.get('CHROMIUM_PATH') or None)
    ctx = browser.new_context(accept_downloads=True, viewport={'width': 1365, 'height': 900})
    page = ctx.new_page()
    errors = []
    page.on('pageerror', lambda e: errors.append(str(e)))
    # Exercise the real worker, with a handle for injecting a browser-level
    # messageerror event after indexing has finished.
    page.add_init_script("""
      window.Worker = class extends Worker {
        constructor(...args) { super(...args); window.lastReader = this; }
      };
      document.addEventListener('securitypolicyviolation', e => {
        window.blockedDirective = e.violatedDirective;
      });
    """)
    discard = True
    def dialog(d):
        if d.type == 'prompt': d.accept('Renamed review window')
        elif d.type == 'confirm' and not discard: d.dismiss()
        else: d.accept()
    page.on('dialog', dialog)
    page.goto(URL)
    expect(page.locator('#recordLength')).to_have_text('720')
    expect(page.locator('#gcValue')).to_have_text('48.88%')
    expect(page.locator('#sequence .base')).to_have_count(240)
    expect(page.locator('#annotationCount')).to_have_text('3')
    expect(page.locator('#fileInput')).to_be_hidden()
    page.locator('#importBtn').focus()
    page.keyboard.press('Tab')
    expect(page.locator('.notice-strip a')).to_be_focused()
    page.locator('#labelInput').fill('Keep this draft')
    discard = False
    page.locator('#recordSelect').select_option('1')
    expect(page.locator('#recordSelect')).to_have_value('0')
    expect(page.locator('#labelInput')).to_have_value('Keep this draft')
    discard = True
    page.locator('#recordSelect').select_option('1')
    expect(page.locator('#labelInput')).to_have_value('')
    page.locator('#recordSelect').select_option('0')
    page.get_by_role('button', name='Inspect Ambiguity window', exact=True).click()
    expect(page.locator('#sequence .selected')).to_have_count(4)
    assert ''.join(page.locator('#sequence .selected').all_inner_texts()) == 'NNRY'
    page.locator('#nextPage').click()
    expect(page.locator('#pageLabel')).to_contain_text('241–480')
    page.locator('#recordSelect').select_option('1')
    expect(page.locator('#gcValue')).to_have_text('N/A')
    page.locator('#recordSelect').select_option('2')
    expect(page.locator('#gcValue')).to_have_text('66.67%')
    # Only known static assets are needed for imports. Block any unexpected URL.
    requests = []
    docs = Path(__file__).resolve().parents[1] / 'docs'
    assets = {urljoin(URL, path.relative_to(docs).as_posix()) for path in docs.rglob('*') if path.is_file()}
    def intercept(route):
        if route.request.method != 'GET' or route.request.url not in assets:
            requests.append((route.request.method, route.request.url)); route.abort()
        else: route.continue_()
    ctx.route('**/*', intercept)
    original=b'>private-record\r\nACGTNNGC\r\n'
    page.locator('#labelInput').fill('Unsaved draft')
    with page.expect_file_chooser() as picker:
        page.locator('#importBtn').press('Enter')
    picker.value.set_files({'name':'input.fa','mimeType':'text/plain','buffer': original})
    expect(page.locator('#fileLabel')).to_contain_text('input.fa')
    expect(page.locator('#labelInput')).to_have_value('')
    expect(page.locator('#digest')).to_have_text(hashlib.sha256(original).hexdigest())
    expect(page.locator('#sequence .base')).to_have_count(8)
    page.locator('#startInput').fill('2')
    page.locator('#endInput').fill('4')
    page.locator('#endInput').press('Enter')
    expect(page.locator('#status')).to_have_text('Interval applied.')
    expect(page.locator('#sequence .selected')).to_have_count(3)
    page.locator('#labelInput').fill('Review window')
    page.locator('#addBtn').click()
    expect(page.locator('#annotationCount')).to_have_text('1')
    page.get_by_role('button',name='Rename Review window',exact=True).click()
    expect(page.get_by_role('button',name='Inspect Renamed review window',exact=True)).to_be_visible()
    page.get_by_role('button',name='Remove Renamed review window',exact=True).click()
    expect(page.locator('#annotationCount')).to_have_text('0');page.locator('#undoBtn').click();page.locator('#redoBtn').click();page.locator('#undoBtn').click()
    expect(page.locator('#annotationCount')).to_have_text('1')
    page.locator('#endInput').fill('9');page.locator('#applyIntervalBtn').click();expect(page.locator('#status')).to_contain_text('whole coordinates')
    page.locator('#labelInput').fill('Draft only')
    page.evaluate("""() => {
      const create = URL.createObjectURL;
      URL.createObjectURL = () => {
        URL.createObjectURL = create;
        throw new Error('Simulated download failure');
      };
    }""")
    page.locator('#exportReportBtn').click()
    expect(page.locator('#exportStatus')).to_contain_text('Could not export report')
    expect(page.locator('#exportStatus')).to_have_class('export-status error')
    with page.expect_download() as evt: page.locator('#exportReportBtn').click()
    expect(page.locator('#exportStatus')).to_contain_text('Report download requested')
    expect(page.locator('#exportStatus')).to_have_class('export-status')
    expect(page.locator('#exportStatus')).to_contain_text('Draft label excluded')
    report=json.loads(Path(evt.value.path()).read_text())
    assert 'Draft only' not in json.dumps(report)
    assert report['annotations'][0]['label']=='Renamed review window'
    assert abs(report['records'][0]['gc']['percent']-100*4/6)<1e-9
    assert report['records'][0]['symbolCounts']['N']==2 and report['sha256']==hashlib.sha256(original).hexdigest()
    page.evaluate("window.lastReader.dispatchEvent(new MessageEvent('messageerror'))")
    expect(page.locator('#status')).to_contain_text('Export your workspace')
    expect(page.locator('#sequence .base')).to_have_count(0)
    expect(page.locator('#sequenceEmpty')).to_be_visible()
    expect(page.locator('#applyIntervalBtn')).to_be_disabled()
    expect(page.locator('#labelInput')).to_have_value('Draft only')
    expect(page.locator('#labelInput')).to_be_enabled()
    expect(page.locator('#exportWorkspaceBtn')).to_be_enabled()
    with page.expect_download() as evt: page.locator('#exportWorkspaceBtn').click()
    expect(page.locator('#exportStatus')).to_contain_text('Workspace download requested')
    path=Path(wd)/'session.dnase';evt.value.save_as(path)
    page.locator('#fileInput').set_input_files(path)
    expect(page.locator('#status')).to_have_text('Local workspace ready.');expect(page.locator('#undoBtn')).to_be_disabled()
    expect(page.locator('#applyIntervalBtn')).to_be_enabled()
    expect(page.locator('#exportStatus')).to_have_text('Ready to export locally')
    expect(page.locator('#labelInput')).to_have_value('')
    expect(page.locator('#sequenceEmpty')).to_be_hidden()
    expect(page.get_by_role('button',name='Inspect Renamed review window',exact=True)).to_be_visible()
    page.locator('#labelInput').fill('Preserve on failure')
    corrupt=bytearray(path.read_bytes());corrupt[-3]=ord('T')
    page.locator('#fileInput').set_input_files({'name':'bad.dnase','mimeType':'application/octet-stream','buffer':bytes(corrupt)})
    expect(page.locator('#status')).to_contain_text('SHA-256');expect(page.locator('#annotationCount')).to_have_text('1')
    expect(page.locator('#labelInput')).to_have_value('Preserve on failure')
    page.locator('#fileInput').set_input_files({'name':'bad:name.fa','mimeType':'text/plain','buffer':original})
    expect(page.locator('#status')).to_contain_text('filename')
    expect(page.locator('#fileLabel')).to_contain_text('input.fa')
    page.locator('#fileInput').set_input_files({'name':'bad.fa','mimeType':'text/plain','buffer':b'>bad\nACGTU\n'})
    expect(page.locator('#status')).to_contain_text('Could not open input');expect(page.locator('#fileLabel')).to_contain_text('input.fa')
    # Cancel an in-flight import before its worker can replace the active workspace.
    page.evaluate("""() => {
      const transfer = new DataTransfer();
      transfer.items.add(new File(['cancel'], 'cancel.fa'));
      const picker = document.querySelector('#fileInput');
      picker.files = transfer.files;
      picker.dispatchEvent(new Event('change'));
      document.querySelector('#cancelBtn').click();
    }""")
    expect(page.locator('#status')).to_contain_text('cancelled');expect(page.locator('#fileLabel')).to_contain_text('input.fa')
    expect(page.locator('#labelInput')).to_have_value('Preserve on failure')
    expect(page.locator('#importBtn')).to_be_focused()
    ctx.set_offline(True)
    page.locator('#startInput').fill('8');page.locator('#endInput').fill('8');page.locator('#applyIntervalBtn').click();expect(page.locator('#sequence .selected')).to_have_count(1);expect(page.locator('#sequence .selected')).to_have_text('C')
    page.locator('#labelInput').fill('Offline note');page.locator('#addBtn').click();expect(page.locator('#annotationCount')).to_have_text('2');page.locator('#undoBtn').click();expect(page.locator('#annotationCount')).to_have_text('1')
    ctx.set_offline(False)
    assert not page.evaluate('window.blockedDirective'), 'unexpected content security policy violation'
    assert not errors and not requests,(errors,requests)
    for width in (320, 390, 768):
        page.set_viewport_size({'width':width,'height':844})
        assert page.evaluate('document.documentElement.scrollWidth <= innerWidth'), f'page overflow at {width}px'
    ctx.close();browser.close()
print('Browser checks passed: sample, pagination, keyboard controls, draft handling, import, edits, reports, reader failure and restore, rejected inputs, cancellation, offline edits, mobile widths, and request checks.')
