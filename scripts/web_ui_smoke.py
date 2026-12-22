"""Guest UI checks. Requires Playwright for Python and its three browsers.

python -B scripts/web_ui_smoke.py --root .release/site
python -B scripts/web_ui_smoke.py --public

Uses disposable browser profiles and only synthetic draft metadata. The
workbench's example fetch returns a synthetic offline response before it
reaches the network. No analysis, input files or real drafts are used.
"""
from __future__ import annotations

import argparse
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import mimetypes
from pathlib import Path
import re
import time
from threading import Thread
from urllib.parse import parse_qs, urlsplit

from playwright.sync_api import expect, sync_playwright

HOST = 'https://dnase.vercel.app'
PAGES = ('/', '/files', '/guide', '/tools')
ENGINES = ('chromium', 'firefox', 'webkit')
BLOCK_EXAMPLE = """
(() => {
    const original = window.fetch.bind(window);
    window.fetch = (input, options) => {
      const url = new URL(input.url || input, location.href);
      if (url.origin === location.origin && url.pathname.startsWith('/examples/'))
        return Promise.resolve(new Response('', {status: 503}));
      return original(input, options);
    };
    window.cspEvents = [];
    document.addEventListener('securitypolicyviolation',
      event => window.cspEvents.push(event.effectiveDirective));
})();
"""
DENY_STORAGE = """
for (const key of ['indexedDB','localStorage']) {
    Object.defineProperty(window, key, {get() {
      throw new DOMException('Storage unavailable', 'SecurityError');
    }});
}
"""
STORE = """
async (mode) => {
  const db = await new Promise((resolve,reject) => {
    const r = indexedDB.open('dnase-device-draft', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('draft');
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
  try {
    return await new Promise((resolve,reject) => {
      const tx = db.transaction('draft', mode==='read' ? 'readonly':'readwrite');
      const store = tx.objectStore('draft');
      const entry = {version:1,hash:'0'.repeat(64),example:false,current:0,
                     range:[1,1],label:'synthetic-private-marker',notes:[]};
      const data = {revision:'test-only',json:mode==='damaged' ? '{' : JSON.stringify(entry)};
      const r = mode==='read' ? store.get('current') : store.put(data,'current');
      tx.oncomplete = () => resolve(mode==='read' ? r.result : data);
      tx.onabort = () => reject(tx.error);
    });
  } finally { db.close(); }
}
"""


def check(test, message):
    if not test:
        raise AssertionError(message)


@contextmanager
def site(root):
    if root is None:
        yield HOST
        return
    root = root.resolve(strict=True)
    check((root/'index.html').is_file(), 'Missing web root')

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_GET(self):
            uri = urlsplit(self.path).path.strip('/') or 'index'
            if '/' not in uri and '.' not in uri:
                uri += '.html'
            if not re.fullmatch(r'[\w-]+(?:/[\w-]+)*\.[\w.-]+', uri):
                self.send_error(404)
                return
            file = (root / uri).resolve()
            if not file.is_relative_to(root) or not file.is_file() or file.suffix not in {
                '.html', '.js', '.mjs', '.css', '.woff2', '.svg', '.ico', '.webp', '.png',
            }:
                self.send_error(404)
                return
            data = file.read_bytes()
            mime = 'text/javascript' if file.suffix in ('.mjs', '.js') else mimetypes.guess_type(uri)[0]
            self.send_response(200)
            self.send_header('Content-Type', mime or 'application/octet-stream')
            self.send_header('Content-Length', str(len(data)))
            self.end_headers()
            self.wfile.write(data)

    with ThreadingHTTPServer(('127.0.0.1', 0), Handler) as httpd:
        thread = Thread(target=httpd.serve_forever, daemon=True)
        thread.start()
        try:
            yield 'http://127.0.0.1:' + str(httpd.server_port)
        finally:
            httpd.shutdown()
            thread.join()


def quiet(page):
    page.evaluate("""async () => {
        await document.fonts.ready;
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    }""")


def shape(page, label):
    quiet(page)
    spill = page.evaluate('document.documentElement.scrollWidth - innerWidth')
    check(spill <= 1, f'{label} horizontal overflow of {spill}px')
    check(page.evaluate('window.cspEvents.length') == 0, f'{label} CSP violation')


def expect_draft(state, expected):
    # draftStore has a 10-second watchdog. Observe a completed storage
    # result before failing, but keep evidence of a slower-than-usual read.
    start = time.monotonic()
    expect(state).to_have_text(expected, timeout=12_000)
    elapsed = time.monotonic() - start
    if elapsed > 5:
        print(json.dumps(dict(slowDraftCheck=round(elapsed, 2), expected=expected)), flush=True)


def theme(page, value):
    expect(page.locator('html')).to_have_attribute('data-theme', value)
    quiet(page)
    buttons = page.locator('button.theme-switch:visible')
    expect(buttons).to_have_count(1)
    expect(buttons).to_have_accessible_name(re.compile('Switch to ' + ('light' if value=='dark' else 'dark')))
    destinations = page.locator('a[data-theme-link],.mw-end a').evaluate_all(
        'items=>items.map(i=>i.href)')
    check(destinations, 'No themed navigation')
    for dest in destinations:
        parsed = urlsplit(dest)
        params = parse_qs(parsed.query)
        check(params.get('theme') == [value], f'Theme not propagated to {parsed.path}')
        if parsed.hostname == 'mikhaeelwahba.vercel.app':
            check(set(params) == {'theme'}, 'Portfolio link sent extra query parameters')
        if parsed.hostname == 'evidarium.mikhaeelatef.chatgpt.site':
            check(params == dict(theme=[value], lang=['en'], **{'from':['dnase']}),
                  'Account link sent extra query parameters')


def document(page, response, path, public):
    check(response and response.status == 200, 'Page did not load')
    if public:
        headers = response.headers
        for key, value in [('x-content-type-options', 'nosniff'), ('referrer-policy', 'no-referrer'),
                           ('x-frame-options', 'DENY')]:
            check(headers.get(key) == value, f'Missing {key} protection')
        for capability in ('camera=()', 'microphone=()', 'geolocation=()'):
            check(capability in headers.get('permissions-policy', ''), f'Unexpected {capability} policy')
    expect(page.locator('html.ready')).to_have_count(1)
    expect(page.locator('main')).to_have_count(1)
    expect(page.locator('h1')).to_have_count(1)
    expect(page.locator('link[rel=canonical]')).to_have_attribute('href', HOST + path)
    expect(page.locator('meta[name=referrer]')).to_have_attribute('content', 'no-referrer')
    csp = page.locator('meta[http-equiv="Content-Security-Policy"]').get_attribute('content')
    policy = {entry[0]: entry[1:] for e in csp.split(';') if (entry := e.split())}
    for directive in ('default-src','base-uri','form-action'):
        check(policy.get(directive)==["'none'"], 'Unexpected ' + directive)
    for directive in ('script-src','worker-src','style-src','connect-src','font-src','img-src'):
        check(policy.get(directive)==["'self'"], 'Unexpected ' + directive)
    if path != '/guide':
        expect(page.locator('#status')).to_have_attribute('data-started', 'true')
    if path == '/':
        expect(page.locator('#status')).to_contain_text('Example assets are unavailable')
    issues = page.evaluate(r"""() => {
      const errors = [];
      const ids = [...document.querySelectorAll('[id]')].map(e => e.id);
      if (ids.length !== new Set(ids).size) errors.push('duplicate id');
      for (const e of document.querySelectorAll('[aria-labelledby],[aria-controls],[aria-describedby]'))
        for (const a of ['aria-labelledby','aria-controls','aria-describedby'])
          for (const id of (e.getAttribute(a)||'').split(/\s+/))
            if (id && !document.getElementById(id)) errors.push('missing ARIA target ' + id);
      for (const a of document.querySelectorAll('a[href^="#"]'))
        if (!document.getElementById(a.hash.slice(1))) errors.push('missing anchor ' + a.hash);
      for (const a of document.querySelectorAll('a[target="_blank"]')) {
        if (!a.relList.contains('noopener') || !a.relList.contains('noreferrer'))
          errors.push('unprotected new tab');
        if (!/new tab/i.test(a.getAttribute('aria-label') || a.textContent))
          errors.push('missing tab announcement');
      }
      for (const e of document.querySelectorAll('button,input,select,textarea')) {
        if(!e.getClientRects().length || e.type==='hidden') continue;
        if (!(e.getAttribute('aria-label') || e.getAttribute('aria-labelledby') ||
              e.labels?.length || e.textContent.trim())) errors.push('unnamed control ' + e.id);
      }
      return errors;
    }""")
    check(not issues, str(issues[:6]))
    links = page.locator('.index-foot a').evaluate_all(
        'items=>items.filter(a=>a.origin===location.origin).map(a=>a.pathname)')
    check({p.removesuffix('.html') for p in links} >= set(PAGES), 'Incomplete site navigation')
    check(page.locator('.mw-end [data-chapter]').count()==6, 'Missing portfolio destinations')
    shape(page, 'initial')


def layout(page, width, height):
    page.set_viewport_size(dict(width=width, height=height))
    mobile = width < 1024
    label = f'{width}x{height}'
    rail = page.locator('.spine')
    menu, opener, close = map(page.locator, ('#mobile-index','#open-index','#close-index'))
    expect(rail).to_be_visible(visible=not mobile)
    expect(opener).to_be_visible(visible=mobile)
    shape(page,label)
    if mobile:
        opener.click()
        expect(menu).to_be_visible()
        expect(opener).to_have_attribute('aria-expanded', 'true')
        expect(close).to_be_focused()
        box = menu.bounding_box()
        check(box and box['x'] >= -1 and box['x']+box['width']<=width+1, f'{label} dialog outside viewport')
        check(menu.evaluate('el=>el.scrollWidth-el.clientWidth')<=1, f'{label} dialog overflow')
        if width == 320:
            # Run both transitions within a single turn before the queued native close event.
            check(page.evaluate("""() => {
                const dialog = document.querySelector('#mobile-index');
                const button = document.querySelector('#open-index');
                document.querySelector('#close-index').click();
                const closed = !dialog.open && button.getAttribute('aria-expanded') === 'false';
                button.click();
                return closed && dialog.open && button.getAttribute('aria-expanded') === 'true';
            }"""), 'Mobile menu state was stale during close and reopen')
            page.evaluate("() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))")
            expect(opener).to_have_attribute('aria-expanded', 'true')
            items = menu.locator('a:visible,button:visible')
            items.first.focus()
            page.keyboard.press('Shift+Tab')
            expect(items.last).to_be_focused()
            page.keyboard.press('Tab')
            expect(items.first).to_be_focused()
        page.keyboard.press('Escape')
        expect(menu).to_be_hidden()
        expect(opener).to_be_focused()
        expect(opener).to_have_attribute('aria-expanded', 'false')
    if width == 320:
        page.evaluate("document.documentElement.style.fontSize='200%'")
        shape(page,'320px with 200% text')
        page.evaluate("document.documentElement.style.removeProperty('font-size')")
        quiet(page)


def exercise(browser, base, path, drafts=False):
    ctx = browser.new_context(viewport=dict(width=390,height=844), service_workers='block',
                              has_touch=True, reduced_motion='reduce', accept_downloads=False)
    ctx.set_default_timeout(8500)
    ctx.set_default_navigation_timeout(30000)
    errors=[]
    def guard(route):
        req = route.request
        uri = urlsplit(req.url)
        if (f'{uri.scheme}://{uri.netloc}' != base or req.method!='GET' or
            uri.path.startswith('/examples/') or req.resource_type in ('worker','websocket') or
            'synthetic-private-marker' in req.url):
            errors.append(f'Blocked unexpected {req.method} {uri.path[:60]}')
            route.abort()
        else:
            route.continue_()
    ctx.route('**/*', guard)
    ctx.add_init_script(BLOCK_EXAMPLE)
    page=ctx.new_page()
    page.on('pageerror',lambda exc: errors.append(f'page error {str(exc)[:90]}'))
    page.on('console',lambda msg: errors.append(f'console error {msg.text[:100]}') if msg.type=='error' else None)
    page.on('response',lambda r: errors.append(f'HTTP {r.status} {urlsplit(r.url).path}') if r.status>=400 else None)
    page.on('worker',lambda _:errors.append('Unexpected worker'))
    page.on('websocket',lambda _:errors.append('Unexpected socket'))
    page.on('popup',lambda _:errors.append('Unexpected popup'))
    try:
        res=page.goto(base+path+'?theme=dark&probe=discard', wait_until='load')
        document(page,res,path,base==HOST)
        theme(page,'dark')
        page.locator('.theme-switch:visible').click()
        theme(page,'light')
        for w,h in ((320,680),(768,1024),(1024,768),(1366,800)):
            layout(page,w,h)
        for item in page.locator('.rail-links a:visible').all():
            section = page.locator(item.get_attribute('href'))
            item.click()
            expect(section).to_be_focused()
            quiet(page)
            check(section.evaluate('el=>el.getBoundingClientRect().top >= -3'),
                  'Desktop anchor was scrolled past its heading')
        skip=page.locator('a.skip')
        skip.focus()
        expect(skip).to_be_focused()
        destination=skip.get_attribute('href')
        page.keyboard.press('Enter')
        expect(page.locator(destination)).to_be_focused()
        page.set_viewport_size(dict(width=390,height=844))
        page.locator('#open-index').click()
        first=page.locator('#mobile-index nav a:visible').first
        target=first.get_attribute('href')
        first.click()
        expect(page.locator('#mobile-index')).to_be_hidden()
        expect(page.locator(target)).to_be_focused()
        expect(page.locator('#open-index')).to_have_attribute('aria-expanded','false')
        shape(page, 'mobile anchor')
        if path == '/files':
            page.locator('#open-index').click()
            page.set_viewport_size({'width':852,'height':393})
            expect(page.locator('#mobile-index')).to_be_visible()
            page.locator('#mobile-index a[href="#copies"]').click()
            expect(page.locator('#copies')).to_be_focused()
            # Reproduce a late Safari toolbar movement by putting the target
            # under the bar after the native fragment navigation has completed.
            page.evaluate('''() => {
                const top = document.querySelector('#copies').getBoundingClientRect().top;
                window.scrollBy({top:top - 12, behavior:'instant'});
            }''')
            visible = '''() => document.querySelector('#copyTitle').getBoundingClientRect().top >=
                document.querySelector('.topbar').getBoundingClientRect().bottom - 1'''
            page.wait_for_function(visible,timeout=3000)
            check(page.evaluate("() => document.querySelector('#copyTitle').getBoundingClientRect().bottom < innerHeight"),
                  'Landscape destination is below the viewport')
            # A wheel gesture must immediately release the destination.
            page.evaluate('''() => {
                window.dispatchEvent(new WheelEvent('wheel',{deltaY:80}));
                const top = document.querySelector('#copies').getBoundingClientRect().top;
                window.scrollBy({top:top-8, behavior:'instant'});
                window.dispatchEvent(new Event('scrollend'));
            }''')
            check(not page.evaluate(visible), 'User scroll was overridden')
        if drafts:
            state=page.locator('#draftState')
            expect_draft(state,'Session only')
            seed=page.evaluate(STORE, 'seed')
            page.goto(base+'/')
            expect_draft(state,'Draft on device')
            theme(page,'light')
            page.locator('#deviceDraft summary').click()
            page.locator('#resumeDraft').click()
            expect(page.locator('#chooseDraft')).to_be_focused()
            page.locator('#closeDraft').click()
            expect(page.locator('#resumeDraft')).to_be_focused()
            page.once('dialog',lambda d:d.dismiss())
            page.locator('#removeDraft').click()
            expect(page.locator('#removeDraft')).to_be_enabled()
            check(page.evaluate(STORE,'read')==seed, 'Draft lost after cancellation')
            check('synthetic-private-marker' not in page.locator('body').inner_text(), 'Draft content disclosed')
            page.evaluate(STORE,'damaged')
            page.goto(base+'/')
            expect_draft(state,'Draft unreadable')
            page.add_init_script(DENY_STORAGE)
            page.goto(base+'/?theme=dark')
            expect_draft(state,'Storage unavailable')
            theme(page,'dark')
            page.locator('.theme-switch:visible').click()
            theme(page,'light')
        check(not errors,str(errors[:6]))
    except Exception as e:
        raise AssertionError(f'{str(e)[:320]} {errors[:4]}') from e
    finally:
        ctx.unroute_all(behavior='wait')
        ctx.close()


def main():
    parser=argparse.ArgumentParser(description=__doc__)
    source=parser.add_mutually_exclusive_group(required=True)
    source.add_argument('--root',type=Path)
    source.add_argument('--public',action='store_true')
    parser.add_argument('--engine', choices=ENGINES)
    parser.add_argument('--page', choices=PAGES)
    args=parser.parse_args()
    failures=0
    with site(args.root) as base,sync_playwright() as pw:
        for engine in ([args.engine] if args.engine else ENGINES):
            browser=getattr(pw,engine).launch(headless=True)
            try:
                for path in ([args.page] if args.page else PAGES):
                    result=dict(engine=engine,page=path,public=bool(args.public),passed=True)
                    try:
                        exercise(browser,base,path,drafts=(path=='/'))
                    except Exception as exc:
                        failures+=1
                        result.update(passed=False,error=str(exc)[:680])
                    print(json.dumps(result),flush=True)
            finally:
                browser.close()
    raise SystemExit(1 if failures else 0)


if __name__=='__main__':
    main()
