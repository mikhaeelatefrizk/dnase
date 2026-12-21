// serve.py: the test server must answer like Vercel does for DNAse, plus the proposed worker policy.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createInterface} from 'node:readline';

const HERE = fileURLToPath(new URL('./', import.meta.url));
const PYTHON = process.env.PYTHON || (process.platform === 'win32' ? 'python' : 'python3');

async function withServer(csp, fn) {
  const child = spawn(PYTHON, ['-I', join(HERE, 'serve.py'), '--port', '0', '--csp', csp], {stdio: ['ignore', 'pipe', 'inherit']});
  try {
    const line = await new Promise((resolve, reject) => {
      createInterface({input: child.stdout}).once('line', resolve);
      child.once('exit', code => reject(new Error(`serve.py exited with ${code}`)));
    });
    await fn(/at (http:\/\/127\.0\.0\.1:\d+)\//.exec(line)[1]);
  } finally {
    child.kill();
  }
}

test('serve.py sends Vercel\'s headers everywhere and the worker policy only on the worker and engine files', async () => {
  await withServer('strict-wasm', async base => {
    const runner = await fetch(`${base}/engine-runner.js`);
    assert.equal(runner.status, 200);
    assert.equal(runner.headers.get('content-type'), 'application/javascript; charset=utf-8');
    assert.equal(runner.headers.get('content-security-policy'), "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'self'");
    for (const [name, value] of [['x-content-type-options', 'nosniff'], ['referrer-policy', 'no-referrer'], ['x-frame-options', 'DENY'],
      ['permissions-policy', 'camera=(), microphone=(), geolocation=()'], ['cache-control', 'public, max-age=0, must-revalidate']]) {
      assert.equal(runner.headers.get(name), value, name);
    }
    assert.equal(await runner.text(), readFileSync(join(HERE, '../../hosted/engine-runner.js'), 'utf8'));
    const wasm = await fetch(`${base}/engines/htslib/1.25/bgzip.wasm`);
    assert.equal(wasm.headers.get('content-type'), 'application/wasm');
    assert.match(wasm.headers.get('content-security-policy'), /wasm-unsafe-eval/);
    const harness = await fetch(`${base}/__tests__/engines/harness.html`);
    assert.equal(harness.status, 200);
    assert.equal(harness.headers.get('content-security-policy'), null, 'pages carry their policy in a meta tag');
    assert.match(await harness.text(), /<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'self';/);
    const guide = await fetch(`${base}/guide`);
    assert.equal(guide.status, 200, 'clean URLs serve guide.html');
    assert.equal(guide.headers.get('content-type'), 'text/html; charset=utf-8');
    const etag = wasm.headers.get('etag');
    assert.equal((await fetch(`${base}/engines/htslib/1.25/bgzip.wasm`, {headers: {'if-none-match': etag}})).status, 304);
    assert.equal((await fetch(`${base}/engines/../../tests/engines/serve.py`)).status, 404);
    assert.equal((await fetch(`${base}/%2e%2e/%2e%2e/scripts/fetch-engines.mjs`)).status, 404);
  });
  await withServer('none', async base => {
    const runner = await fetch(`${base}/engine-runner.js`);
    assert.equal(runner.headers.get('content-security-policy'), null);
  });
});
