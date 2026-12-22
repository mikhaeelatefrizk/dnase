"""Release 13 UI contract tests. Use --root <site> or --public.

Exercise the real UI, downloads and cancellation with controlled worker
messages. No worker algorithms run. No user files, accounts or external
services. The reports test presentation and must not be used as evidence
of numerical or scientific correctness.
"""
import argparse
import json
from pathlib import Path
import re
from urllib.parse import urlsplit

from playwright.sync_api import expect, sync_playwright

from web_ui_smoke import BLOCK_EXAMPLE, ENGINES, HOST, check, document, quiet, shape, site, theme

WORKERS = """
(() => {
  const jobs = [];
  window.__uiJobs = jobs;
  window.Worker = class {
    constructor(url, options) {
      const target = new URL(url, location.href);
      if (target.origin !== location.origin || target.pathname !== '/inspect-worker.js' ||
          target.search || target.hash || options?.type !== 'module') {
        throw Error('Unexpected worker constructor');
      }
      this.ended = false;
      jobs.push(this);
    }
    postMessage(data) {
      if (this.started || this.ended) throw Error('Invalid worker state');
      this.started = true;
      this.kind = data.kind;
      this.hasInput = data.kind === 'inspect'
        ? data.file instanceof Blob && data.file.size > 0
        : !!(data.a && data.b);
    }
    terminate() { this.ended = true; }
  };
  // Capture only the UI inactivity watchdog. Ordinary browser timers,
  // rendering and the object URL revocation timer keep running normally.
  const original = window.setTimeout.bind(window);
  window.setTimeout = (callback, delay, ...args) => {
    if (delay === 120000) window.__watchdog = callback;
    return original(callback, delay, ...args);
  };
})();
"""

MARKER = 'synthetic-private-ui-marker'
INVALID = 'Unusable synthetic report.'


def press(page, selector):
    control = page.locator(selector)
    expect(control).to_be_visible()
    expect(control).to_be_enabled()
    control.focus()
    page.keyboard.press('Enter')


def signal(page, sequence, kind, **payload):
    page.evaluate("""([i,data])=>window.__uiJobs[i].onmessage({data})""",
                  [sequence, dict(kind=kind, **payload)])


def expect_closed(page, index):
    check(page.evaluate('i=>window.__uiJobs[i].ended', index), 'Background task still active')


def begin(page, kind, use_sample=True):
    before = page.evaluate('window.__uiJobs.length')
    press(page, '#' + kind + ('Sample' if use_sample else 'Start'))
    expected = 'inspectChoose' if kind == 'inspect' else 'compareStart'
    expect(page.locator('#'+kind+'Stop')).to_be_focused()
    expect(page.locator('#'+kind+'Sample')).to_be_disabled()
    expect(page.locator('#'+expected)).to_be_disabled()
    expect(page.locator('#'+kind+'Report')).to_be_hidden()
    check(page.evaluate("""([i,kind])=>{
        const jobs=window.__uiJobs, current=jobs[i];
        return jobs.length === i+1 && current.kind===kind && current.hasInput && !current.ended;
    }""", [before, kind]), 'Sample button did not start one local UI task')
    signal(page, before, 'progress', percent=37)
    expect(page.locator('#'+kind+'Status')).to_contain_text('37%')
    return before


def save(page, kind, filename, downloads):
    before = len(downloads)
    with page.expect_download(timeout=10000) as event:
        press(page, '#'+kind+'Save')
    item = event.value
    try:
        check(item.url.startswith('blob:'), 'Download used a remote URL')
        check(item.suggested_filename == filename, 'Unexpected suggested filename')
        check(item.failure() is None and len(downloads)==before+1, 'Download failed or duplicated')
        return item.path().read_text('utf-8-sig')
    finally:
        item.delete()


def output_layout(page, selector):
    region = page.locator(selector)
    expect(region).to_be_visible()
    expect(region).to_have_attribute('tabindex', '0')
    for width, scale in ((320,100),(320,200),(768,100),(1366,100)):
        page.set_viewport_size(dict(width=width,height=770))
        page.evaluate("pct=>document.documentElement.style.fontSize=pct+'%'", scale)
        shape(page, f'{selector} {width}px {scale}%')
        check(region.evaluate("""e=>{
            const box=e.getBoundingClientRect();
            return box.left>=-1 && box.right<=innerWidth+1 &&
              (e.scrollWidth<=e.clientWidth || ['auto','scroll'].includes(getComputedStyle(e).overflowX));
        }"""), 'Report overflows or is clipped')
    page.evaluate("document.documentElement.style.removeProperty('font-size')")
    page.set_viewport_size(dict(width=390,height=844))
    quiet(page)


def metadata_report():
    rows = [dict(record=i+1, id=f'row-{i+1}', declared=1, read=1, unit='unit',
                 features=0, complete=True) for i in range(26)]
    rows[0]['id'] = '<b>plain UI text</b>'+'x'*70
    return dict(records=rows, features=0, problemsDropped=2,
                issues=[dict(severity='notice',record=1,line=1,message=f'Example <b>{i}</b>')
                        for i in range(24)])


def display_report():
    # Visible placeholder glyphs exercise the preview cutoff and full download.
    n = 1203
    return dict(length=n, identities=0, gaps=0, score=0, mode='sample',
                startA=1, endA=n, startB=1, endB=n, alignedA='#'*n,
                alignedB='?'*(n-3)+'END', markup=' '*n)


def check_inspect(page, build, downloads):
    get = page.locator
    press(page,'.tools-jump a[href="#inspect"]')
    expect(get('#inspect')).to_be_focused()
    expect(get('#inspectStatus')).to_have_attribute('role','status')
    expect(get('#inspectChoose')).to_have_accessible_name(re.compile('GenBank'))
    expect(get('#inspectFile')).to_be_hidden()
    expect(get('#inspectReport')).to_be_hidden()
    data = metadata_report()
    first = begin(page, 'inspect')
    press(page,'#inspectStop')
    expect_closed(page,first)
    expect(get('#inspectChoose')).to_be_focused()
    expect(get('#inspectStatus')).to_contain_text('Stopped')
    second = begin(page,'inspect')
    signal(page,first,'done',report=data)
    expect(get('#inspectReport')).to_be_hidden()
    expect(get('#inspectStatus')).to_contain_text('37%')
    signal(page,second,'error',message=INVALID)
    expect_closed(page,second)
    expect(get('#inspectStatus')).to_have_text(INVALID)
    expect(get('#inspectStatus')).to_be_focused()
    expect(get('#inspectReport')).to_be_hidden()
    current = begin(page,'inspect')
    signal(page,current,'done',report=data)
    expect_closed(page,current)
    expect(get('#inspectHeading')).to_be_focused()
    expect(get('#inspectRows tr')).to_have_count(25)
    expect(get('#inspectRange')).to_contain_text('1–25 of 26')
    expect(get('#inspectRows tr').first).to_contain_text('<b>plain UI text</b>')
    expect(get('#inspectIssues li')).to_have_count(20)
    expect(get('#inspectIssuesHeading')).to_have_text('First 20 issues in the file')
    expect(get('#inspectIssues')).to_have_attribute('aria-labelledby','inspectIssuesHeading')
    expect(get('#inspectIssues b,#inspectRows b')).to_have_count(0)
    expect(get('#inspectSummary')).to_contain_text('first 20')
    expect(get('#inspectPrev')).to_be_disabled()
    press(page,'#inspectNext')
    expect(get('#inspectRows tr')).to_have_count(1)
    expect(get('#inspectRange')).to_contain_text('26–26 of 26')
    expect(get('#inspectNext')).to_be_disabled()
    expect(get('#inspectPrev')).to_be_focused()
    press(page,'#inspectPrev')
    expect(get('#inspectNext')).to_be_focused()
    expect(get('#inspectRows tr')).to_have_count(25)
    output_layout(page,'.inspect-table')
    text = save(page,'inspect','dnase-records.json',downloads)
    check(json.loads(text) == dict(build=build,**data), 'Download differs from complete synthetic report')
    press(page,'#inspectClear')
    expect(get('#inspectReport')).to_be_hidden()
    expect(get('#inspectChoose')).to_be_focused()
    expect(get('#inspectRows tr,#inspectIssues li')).to_have_count(0)
    expect(get('#inspectSummary')).to_have_text('')
    expect(get('#inspectIssuesHeading')).to_have_text('')
    expect(get('#inspectIssuesHeading')).to_be_hidden()
    expect(get('#inspectScroll')).to_be_hidden()
    check(get('#inspectSave').evaluate('el=>el.onclick===null'), 'Stale inspection download')


def check_compare(page, build, downloads):
    get = page.locator
    press(page,'.tools-jump a[href="#compare"]')
    expect(get('#compare')).to_be_focused()
    expect(get('#compareStatus')).to_have_attribute('role','status')
    for suffix in 'AB':
        text = get('#compare'+suffix)
        expect(text).to_have_accessible_name('Sequence '+suffix)
        expect(text).to_have_attribute('autocomplete','off')
        expect(text).to_have_attribute('spellcheck','false')
        expect(text).to_have_attribute('aria-describedby','compareLimit')
    get('#compareA').fill(MARKER)
    press(page,'#compareSample')
    expect(get('#compareA')).to_have_value(MARKER)
    expect(get('#compareStatus')).to_contain_text('Clear both')
    press(page,'#compareClear')
    expect(get('#compareA')).to_be_focused()
    first = begin(page,'compare')
    press(page,'#compareStop')
    expect_closed(page,first)
    expect(get('#compareStart')).to_be_focused()
    expect(get('#compareStatus')).to_contain_text('Stopped')
    second = begin(page,'compare',False)
    get('#compareA').fill(MARKER)
    expect_closed(page,second)
    signal(page,second,'done',report=display_report())
    expect(get('#compareReport')).to_be_hidden()
    expect(get('#compareStart')).to_be_enabled()
    expect(get('#compareStop')).to_be_hidden()
    third = begin(page,'compare',False)
    page.evaluate('window.__watchdog()')
    expect_closed(page,third)
    expect(get('#compareStatus')).to_be_focused()
    expect(get('#compareStatus')).to_contain_text('No progress')
    expect(get('#compareReport')).to_be_hidden()
    press(page,'#compareClear')
    current = begin(page,'compare')
    signal(page,current,'done',report=display_report())
    expect_closed(page,current)
    expect(get('#compareHeading')).to_be_focused()
    expect(get('#compareLines')).to_contain_text('1,200')
    check('END' not in get('#compareLines').inner_text(), 'Expected a bounded preview')
    output_layout(page,'#compareLines')
    text = save(page,'compare','dnase-comparison.txt',downloads)
    check(text.startswith(build+'\n') and text.rstrip().endswith('END') and MARKER not in text,
          'Comparison file lost its build or tail, or included stale input')
    get('#compareMode').select_option(index=1)
    expect(get('#compareReport')).to_be_hidden()
    expect(get('#compareLines')).to_have_text('')
    check(get('#compareSave').evaluate('el=>el.onclick===null'), 'Stale comparison download')
    press(page,'#compareClear')
    for suffix in 'AB':
        expect(get('#compare'+suffix)).to_have_value('')
    expect(get('#compareA')).to_be_focused()
    expect(get('#compareStatus')).to_contain_text('cleared')


def run(browser, base, build):
    context = browser.new_context(viewport=dict(width=390,height=844), has_touch=True,
                                  service_workers='block', reduced_motion='reduce',accept_downloads=True)
    context.set_default_timeout(8500)
    context.set_default_navigation_timeout(30000)
    errors,downloads = [],[]
    testing = False

    def guard(route):
        uri = urlsplit(route.request.url)
        if (testing or f'{uri.scheme}://{uri.netloc}'!=base or route.request.method!='GET'
                or uri.path.startswith('/examples/') or route.request.resource_type in ('fetch','xhr','worker')):
            errors.append('Unexpected network activity')
            route.abort()
        else:
            route.continue_()

    context.route('**/*',guard)
    context.add_init_script(BLOCK_EXAMPLE)
    context.add_init_script(WORKERS)
    page = context.new_page()
    page.on('pageerror', lambda e: errors.append(str(e)[:95]))
    page.on('console', lambda msg: errors.append(msg.text[:100]) if msg.type=='error' else None)
    page.on('websocket',lambda _:errors.append('Unexpected socket'))
    page.on('worker',lambda _:errors.append('Uncontrolled worker'))
    page.on('download',lambda item:downloads.append(item.suggested_filename))
    page.on('popup',lambda _:errors.append('Unexpected popup'))
    try:
        response=page.goto(base+'/tools?theme=dark',wait_until='load')
        document(page,response,'/tools',base==HOST)
        theme(page,'dark')
        quiet(page)
        testing=True
        check_inspect(page,build,downloads)
        check_compare(page,build,downloads)
        shape(page,'after clearing')
        check(not errors,str(errors))
        check(downloads==['dnase-records.json','dnase-comparison.txt'],'Unexpected number of downloads')
        check(page.evaluate('window.__uiJobs.every(job=>job.ended)'), 'Leaked task after report')
        check(page.evaluate("""() => !JSON.stringify([localStorage, sessionStorage, location.href,
              document.body.innerText]).includes('synthetic-private-ui-marker')"""),'Retained input')
    except Exception as exc:
        raise AssertionError(f'{str(exc)[:370]} {errors[:3]}') from exc
    finally:
        context.unroute_all(behavior='wait')
        context.close()


def main():
    parser=argparse.ArgumentParser(description=__doc__)
    source=parser.add_mutually_exclusive_group(required=True)
    source.add_argument('--root',type=Path)
    source.add_argument('--public',action='store_true')
    parser.add_argument('--engine',choices=ENGINES)
    args=parser.parse_args()
    failures=0
    with site(args.root) as base,sync_playwright() as pw:
        if args.public:
            request=pw.request.new_context()
            try:
                reply=request.get(HOST+'/release.json',max_redirects=0,timeout=20000)
                check(reply.status==200,'Missing public manifest')
                manifest=reply.json()
            finally:
                request.dispose()
        else:
            manifest=json.loads((args.root/'release.json').read_text('utf-8-sig'))
        check(manifest.get('siteVersion',0)>=13, 'Expected Release 13 or later')
        for engine in ([args.engine] if args.engine else ENGINES):
            browser=getattr(pw,engine).launch()
            result=dict(engine=engine,public=bool(args.public),build=manifest['build'],worker='synthetic',passed=True)
            try:
                run(browser,base,manifest['build'])
            except Exception as exc:
                failures+=1
                result.update(passed=False,error=str(exc)[:650])
            finally:
                browser.close()
            print(json.dumps(result),flush=True)
    raise SystemExit(1 if failures else 0)


if __name__=='__main__':
    main()
