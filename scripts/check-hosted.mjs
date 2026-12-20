// Node 22+. Source checks are read-only. Stage a copy before using --write.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {lstatSync, readdirSync, readFileSync, writeFileSync} from 'node:fs';
import {join, posix, resolve} from 'node:path';

const [input = 'hosted', mode = '--check', ...extra] = process.argv.slice(2);
assert(!extra.length && ['--write', '--verify', '--check'].includes(mode),
  'Usage: node scripts/check-hosted.mjs [hosted] [--check|--write|--verify]');
const root = resolve(input);
assert(lstatSync(root).isDirectory(), 'Expected a real directory');
const entries = new Set();
function walk(dir = '') {
  for (const item of readdirSync(join(root, dir), {withFileTypes: true})) {
    const key = posix.join(dir, item.name);
    assert(key === '.nojekyll' || /^[A-Za-z0-9_-][A-Za-z0-9_.-]*$/.test(item.name), 'Unexpected file: ' + key);
    if (item.isDirectory()) walk(key);
    else {
      assert(item.isFile(), 'Links and special files cannot be deployed: ' + key);
      assert(key === '.nojekyll' || /\.(?:html|css|js|mjs|woff2|webp|png|svg|ico|jpe?g|json|md|txt|xml|fasta)$/i.test(key), 'Unsupported public asset: ' + key);
      entries.add(key);
    }
  }
}
walk();
const read = key => {
  assert(entries.has(key), 'Missing hosted asset: ' + key);
  return readFileSync(join(root, key), 'utf8');
};
const required = ['index.html', 'guide.html', 'files.html', 'tools.html', 'worker.js', 'device-draft.js',
  'backup-worker.js', 'worker-channel.js', 'file-list.js', 'sample-worker.js', 'byte-worker.js',
  'tools.js', 'tools-worker.js', 'core/seqtools.js', 'core/workspace.js',
  'core/vendor/PAPAPARSE-LICENSE.txt', 'core/vendor/NOBLE-HASHES-LICENSE.txt', 'core/vendor/FFLATE-LICENSE.txt'];
for (const name of required) assert(entries.has(name), 'Missing hosted feature: ' + name);
// The host serves clean URLs (/guide serves guide.html). The manifest lists the public pages.
const routes = new Set(Object.keys(JSON.parse(read('release.json')).pages || {}));
for (const path of ['/', '/guide', '/files', '/tools']) assert(routes.has(path), 'Missing route: ' + path);
for (const path of routes) assert(entries.has(path === '/' ? 'index.html' : path.slice(1) + '.html'), 'Missing route page: ' + path);
function local(from, value) {
  const path = value.split(/[?#]/)[0];
  if (!path) return;
  const key = posix.normalize((path.startsWith('/') ? path.slice(1) : posix.join(posix.dirname(from), path)) || '.');
  const name = key === '.' || key === './' ? 'index.html' : key;
  assert(entries.has(name) || entries.has(name + '.html'), 'Broken local reference in ' + from + ': ' + value);
}
const hashes = {};
for (const key of [...entries].sort()) {
  const path = join(root, key);
  const data = readFileSync(path);
  if (key === '.nojekyll') { assert.equal(data.toString().trim(), ''); continue; }
  assert(data.length, 'Empty asset: ' + key);
  if (key !== 'release.json') hashes[key] = {sha256: createHash('sha256').update(data).digest('hex'), bytes: data.length};
  if (key.endsWith('.json')) JSON.parse(read(key));
  if (key.endsWith('.html')) {
    const page = read(key);
    const ids = [...page.matchAll(/\sid=['"]([^'"]+)['"]/g)].map(m => m[1]);
    assert.equal(new Set(ids).size, ids.length, 'Duplicate ID in ' + key);
    assert(!/<script\b[^>]*\bsrc\s*=\s*['"]?(?:[a-z]+:|\/\/)/i.test(page), 'External script in ' + key);
    for (const [, link] of page.matchAll(/\s(?:href|src)\s*=\s*["']([^"']+)["']/gi)) {
      if (!/^(?:https?:\/\/|mailto:|data:)/i.test(link)) local(key, link);
    }
  }
  if (key.endsWith('.css')) {
    for (const [, link] of read(key).matchAll(/url\(\s*['"]?([^"')\s]+)['"]?\s*\)/g)) {
      if (!link.startsWith('data:')) local(key, link);
    }
  }
  if (/\.[cm]?js$/.test(key)) {
    execFileSync(process.execPath, ['--check', path]);
    if (!key.includes('/vendor/')) {
      for (const [, link] of read(key).matchAll(/(?:\bfrom\s*|\bimport\s*|\b(?:import|importScripts|URL)\s*\(\s*)['"](\.{1,2}\/[^'"]+)['"]/g)) local(key, link);
    }
  }
}
const manifest = JSON.parse(read('release.json'));
assert.equal(manifest.name, 'DNAse');
assert.equal(manifest.edition, 'Hosted web');
assert.equal(manifest.digestAlgorithm, 'SHA-256');
for (const [field, constant] of [['format', 'VERSION'], ['build', 'BUILD']]) {
  const match = read('core/workspace.js').match(new RegExp('export\\s+const\\s+' + constant + '\\s*=\\s*["\\x27]([^"\\x27]+)["\\x27]'));
  assert(match && match[1] === manifest[field], 'Release metadata differs from ' + constant);
}
if (mode === '--write') {
  if (process.env.GITHUB_SHA) {
    assert(/^[0-9a-f]{40}$/.test(process.env.GITHUB_SHA), 'Invalid source revision');
    manifest.sourceCommit = process.env.GITHUB_SHA;
    // The host assigns its own version on publication. Do not predict it.
    delete manifest.siteVersion;
  }
  manifest.files = hashes;
  writeFileSync(join(root, 'release.json'), JSON.stringify(manifest, null, 2) + '\n');
}
if (mode !== '--check') {
  const actual = JSON.parse(read('release.json'));
  assert.deepEqual(actual.files, hashes, 'Stale or incomplete release hashes');
  if (process.env.GITHUB_SHA) assert.equal(actual.sourceCommit, process.env.GITHUB_SHA);
}
console.log('DNAse ' + mode + ' passed for ' + routes.size + ' routes and ' + Object.keys(hashes).length + ' static assets.');
