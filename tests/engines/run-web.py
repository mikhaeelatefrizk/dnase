#!/usr/bin/env python3
"""Run the cases in cases.json in real browsers through hosted/engine-runner.js and save the outputs.

    python3 tests/engines/run-web.py --out RESULTS [--browsers chromium,firefox,webkit] [--csp strict-wasm]

Chromium runs every case; Firefox and WebKit run the cases marked "subset" plus what they depend on.
For each browser B and case C the outputs go to RESULTS/B/C/: exit_code, stdout, stderr, files/<name>,
meta.json. RESULTS/B/summary.json lists every case with its outcome and timings, and
RESULTS/B/console.txt the browser console. The page is tests/engines/harness.html, which carries the
website's exact Content-Security-Policy meta tag; serve.py adds Vercel's headers (and, with --csp, the
proposed header for the worker and engine files). Also checks the message protocol (refusals, bad
requests) and that terminating the worker cancels a run.

Exits non-zero if the harness or runner fails, a case ends in a runner error, a protocol check fails or
the console reports a Content-Security-Policy violation. Differences from native output are compare.py's job.
"""
import argparse
import base64
import json
import os
import shutil
import sys
import time

from playwright.sync_api import sync_playwright

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import serve  # noqa: E402

CASE_TIMEOUT_MS = 180000
CSP_MARKERS = ('Content Security Policy', 'Content-Security-Policy', 'Refused to', 'CSP')


def load_cases():
    with open(os.path.join(HERE, 'cases.json'), encoding='utf-8') as handle:
        return json.load(handle)['cases']


def safe_join(base, name):
    path = os.path.normpath(os.path.join(base, name))
    if not path.startswith(os.path.normpath(base) + os.sep):
        raise ValueError(f'Unsafe output name {name!r}')
    return path


def write_case(folder, result):
    if os.path.exists(folder):
        shutil.rmtree(folder)
    os.makedirs(os.path.join(folder, 'files'))
    with open(os.path.join(folder, 'exit_code'), 'w', encoding='utf-8', newline='\n') as handle:
        handle.write(f"{result['exitCode']}\n")
    with open(os.path.join(folder, 'stdout'), 'wb') as handle:
        handle.write(base64.b64decode(result['stdout']))
    with open(os.path.join(folder, 'stderr'), 'wb') as handle:
        handle.write(result['stderr'].encode('utf-8'))
    for item in result['files']:
        path = safe_join(os.path.join(folder, 'files'), item['name'])
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, 'wb') as handle:
            handle.write(base64.b64decode(item['data']))
    meta = {k: result[k] for k in ('type', 'code', 'error', 'program', 'exitCode', 'truncated', 'omittedFiles',
                                   'outOfMemory', 'stages', 'ms', 'loadMs', 'runMs', 'wallMs')}
    with open(os.path.join(folder, 'meta.json'), 'w', encoding='utf-8', newline='\n') as handle:
        json.dump(meta, handle, indent=2)
        handle.write('\n')


def protocol_checks(page):
    """Requests a page could get wrong, and cancellation. Returns a list of failures."""
    failures = []
    checks = [
        ('unknown tool', {'tool': 'kalign', 'version': '3.3.1', 'program': 'kalign', 'args': ['--version'], 'inputs': []}, 'not-allowed'),
        ('unknown program', {'tool': 'samtools', 'version': '1.25', 'program': 'bash', 'args': [], 'inputs': []}, 'not-allowed'),
        ('unknown version', {'tool': 'samtools', 'version': '1.24', 'program': 'samtools', 'args': [], 'inputs': []}, 'not-allowed'),
        ('path in input name', {'tool': 'samtools', 'version': '1.25', 'program': 'samtools', 'args': [], 'inputs': [{'name': '../x', 'data': None}]}, 'invalid-request'),
        ('non-string argument', {'tool': 'samtools', 'version': '1.25', 'program': 'samtools', 'args': [1], 'inputs': []}, 'invalid-request'),
    ]
    for label, request, code in checks:
        result = page.evaluate('r => dnaseHarness.raw(r)', request)
        if result['type'] != 'error' or result['code'] != code:
            failures.append(f'protocol check "{label}": expected error {code}, got {result}')
    # Byte caps: limit stdout to 10 bytes on a command that prints more.
    result = page.evaluate('r => dnaseHarness.raw(r)', {'tool': 'samtools', 'version': '1.25', 'program': 'samtools',
                                                        'args': ['--version'], 'inputs': [], 'limits': {'stdoutBytes': 10}})
    if result['type'] != 'done' or result['stdout'] != 'samtools 1':
        failures.append(f'stdout cap: got {result}')
    spec = {'id': 'cancel', 'tool': 'minimap2', 'version': '2.31', 'program': 'minimap2',
            'args': ['-a', '-x', 'sr', '-t', '1', '/in/ref.fa', '/in/reads_1.fq', '/in/reads_2.fq'],
            'inputs': ['ref.fa', 'reads_1.fq', 'reads_2.fq']}
    outcome = page.evaluate('s => dnaseHarness.cancelAndRecover(s)', spec)
    if outcome != 'cancelled':
        failures.append(f'cancellation: run was {outcome}, expected it to be cancelled by terminate()')
    result = page.evaluate('r => dnaseHarness.raw(r)', {'tool': 'samtools', 'version': '1.25', 'program': 'samtools', 'args': ['--version'], 'inputs': []})
    if result['type'] != 'done' or not result['stdout'].startswith('samtools 1.25'):
        failures.append(f'after cancellation a new worker failed: {result}')
    return failures


def run_browser(playwright, name, base_url, cases, out, subset_only, case_filter):
    browser = getattr(playwright, name).launch()
    page = browser.new_page()
    console = []
    page.on('console', lambda msg: console.append(f'[{msg.type}] {msg.text}'))
    page.on('pageerror', lambda err: console.append(f'[pageerror] {err}'))
    page.goto(f'{base_url}{serve.TESTS_PREFIX}harness.html')
    page.wait_for_function("document.getElementById('status').textContent === 'ready'", timeout=30000)
    wanted = [c['id'] for c in cases if (c.get('subset') or not subset_only) and (not case_filter or c['id'] in case_filter)]
    order = page.evaluate('([cases, wanted]) => dnaseHarness.dependencyOrder(cases, wanted)', [cases, wanted])
    by_id = {c['id']: c for c in cases}
    summary, failures = [], []
    folder = os.path.join(out, name)
    os.makedirs(folder, exist_ok=True)
    started = time.time()
    for case_id in order:
        spec = by_id[case_id]
        try:
            result = page.evaluate(
                '([spec, ms]) => Promise.race([dnaseHarness.runCase(spec), new Promise((_, reject) => setTimeout(() => reject(new Error("timed out")), ms))])',
                [spec, CASE_TIMEOUT_MS])
        except Exception as error:  # noqa: BLE001 - report and continue with the next case
            failures.append(f'{name} {case_id}: harness failed: {error}')
            summary.append({'id': case_id, 'type': 'harness-error', 'error': str(error)})
            continue
        write_case(os.path.join(folder, case_id), result)
        summary.append({'id': case_id, 'type': result['type'], 'program': result['program'], 'exitCode': result['exitCode'],
                        'code': result['code'], 'ms': round(result['ms'] or 0), 'runMs': round(result['runMs'] or 0),
                        'files': [f['name'] for f in result['files']]})
        if result['type'] != 'done':
            failures.append(f"{name} {case_id}: runner error {result['code']}: {result['error']} {result['stderr'][:300]}")
        print(f"{name:9} {case_id:38} {result['type']:5} exit={result['exitCode']} {round(result['ms'] or 0):6} ms {result['program']}", flush=True)
    failures += [f'{name}: {f}' for f in protocol_checks(page)]
    version = browser.version
    browser.close()
    csp = [line for line in console if any(marker in line for marker in CSP_MARKERS)]
    failures += [f'{name}: console reports {line}' for line in csp]
    with open(os.path.join(folder, 'console.txt'), 'w', encoding='utf-8', newline='\n') as handle:
        handle.write('\n'.join(console) + ('\n' if console else ''))
    with open(os.path.join(folder, 'summary.json'), 'w', encoding='utf-8', newline='\n') as handle:
        json.dump({'browser': name, 'version': version, 'cases': summary, 'seconds': round(time.time() - started, 1),
                   'failures': failures}, handle, indent=2)
        handle.write('\n')
    return failures


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('--out', required=True)
    parser.add_argument('--browsers', default='chromium,firefox,webkit')
    parser.add_argument('--csp', choices=sorted(serve.CSP), default='strict-wasm')
    parser.add_argument('--all-cases', action='store_true', help='run every case in every browser')
    parser.add_argument('--cases', default='', help='comma-separated case ids (and their dependencies)')
    args = parser.parse_args()
    cases = load_cases()
    case_filter = set(filter(None, args.cases.split(',')))
    server, base_url = serve.start(args.csp)
    failures = []
    try:
        with sync_playwright() as playwright:
            for name in args.browsers.split(','):
                subset_only = name != 'chromium' and not args.all_cases
                failures += run_browser(playwright, name, base_url, cases, os.path.abspath(args.out), subset_only, case_filter)
    finally:
        server.shutdown()
    for failure in failures:
        print('FAIL', failure)
    print('run-web: ' + ('failed' if failures else 'all cases ran'))
    return 1 if failures else 0


if __name__ == '__main__':
    sys.exit(main())
