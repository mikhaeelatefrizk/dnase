#!/usr/bin/env python3
"""Find out which Content-Security-Policy the engine worker needs, in Chromium, Firefox and WebKit.

    python3 tests/engines/csp-check.py --out RESULTS [--browsers chromium,firefox,webkit]

For every header mode in serve.py (no header on the worker, as Vercel serves it today; the proposed
strict header with and without 'wasm-unsafe-eval'; and the proposed header minus connect-src or minus
script-src 'self') it opens harness.html, whose meta tag is the website's exact policy, and runs one
--version command and one real operation of every engine. Writes RESULTS/csp-check.json and prints a
table. Exits non-zero only if the proposed header (strict-wasm) fails somewhere, or if the browser
behaviour this conclusion rests on changes: no worker policy must work, strict must be refused.
"""
import argparse
import json
import os
import sys

from playwright.sync_api import sync_playwright

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import serve  # noqa: E402

PROBES = ['samtools-version', 'samtools-view-bam', 'bcftools-version', 'bcftools-view-vcfgz', 'bgzip-version',
          'bgzip-to-stdout', 'tabix-version', 'tabix-index-bed', 'htsfile-detect', 'bedtools-version', 'bedtools-sort',
          'minimap2-version', 'minimap2-long-reads-paf', 'minimap2-short-reads-sam-no-simd', 'seqkit-version',
          'seqkit-stats', 'gffread-version', 'gffread-gtf']
MODES = ['none', 'strict', 'strict-wasm', 'wasm-no-connect', 'wasm-no-script']


def run(playwright, browser_name, mode, cases):
    server, base_url = serve.start(mode)
    browser = getattr(playwright, browser_name).launch()
    try:
        page = browser.new_page()
        console = []
        page.on('console', lambda msg: console.append(f'[{msg.type}] {msg.text}'))
        page.goto(f'{base_url}{serve.TESTS_PREFIX}harness.html')
        page.wait_for_function("document.getElementById('status').textContent === 'ready'", timeout=30000)
        order = page.evaluate('([cases, wanted]) => dnaseHarness.dependencyOrder(cases, wanted)', [cases, PROBES])
        by_id = {c['id']: c for c in cases}
        results = {}
        for case_id in order:
            try:
                result = page.evaluate(
                    '([spec]) => Promise.race([dnaseHarness.runCase(spec), new Promise((_, reject) => setTimeout(() => reject(new Error("timed out")), 60000))])',
                    [by_id[case_id]])
                results[case_id] = {'type': result['type'], 'code': result['code'], 'error': result['error'],
                                    'exitCode': result['exitCode'], 'program': result['program']}
            except Exception as error:  # noqa: BLE001 - a refused dependency makes later cases fail here
                results[case_id] = {'type': 'harness-error', 'error': str(error).splitlines()[0]}
        return {'version': browser.version, 'results': results,
                'console': [line for line in console if 'Security' in line or 'Refused' in line or 'CSP' in line][:20]}
    finally:
        browser.close()
        server.shutdown()


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('--out', required=True)
    parser.add_argument('--browsers', default='chromium,firefox,webkit')
    args = parser.parse_args()
    with open(os.path.join(HERE, 'cases.json'), encoding='utf-8') as handle:
        cases = json.load(handle)['cases']
    report = {'page_policy': "default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self'; "
                             "worker-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'",
              'worker_policies': {mode: serve.CSP[mode] for mode in MODES}, 'runs': {}}
    problems = []
    with sync_playwright() as playwright:
        for browser_name in args.browsers.split(','):
            for mode in MODES:
                outcome = run(playwright, browser_name, mode, cases)
                report['runs'][f'{browser_name}/{mode}'] = outcome
                probes = {k: v for k, v in outcome['results'].items() if k in PROBES}
                ok = sum(1 for v in probes.values() if v['type'] == 'done')
                errors = sorted({(v.get('code') or v['type']) + ': ' + (v.get('error') or '')[:150] for v in probes.values() if v['type'] == 'error'})
                print(f'{browser_name:9} {outcome["version"]:16} {mode:16} {ok:2}/{len(PROBES)} ran' + (f'  first error: {errors[0]}' if errors else ''), flush=True)
                if mode in ('none', 'strict-wasm') and ok != len(PROBES):
                    problems.append(f'{browser_name} {mode}: only {ok} of {len(PROBES)} probes ran')
                if mode == 'strict' and ok == len(PROBES):
                    problems.append(f'{browser_name} strict: WebAssembly compiled without wasm-unsafe-eval')
    os.makedirs(args.out, exist_ok=True)
    with open(os.path.join(args.out, 'csp-check.json'), 'w', encoding='utf-8', newline='\n') as handle:
        json.dump(report, handle, indent=2)
        handle.write('\n')
    for problem in problems:
        print('FAIL', problem)
    return 1 if problems else 0


if __name__ == '__main__':
    sys.exit(main())
