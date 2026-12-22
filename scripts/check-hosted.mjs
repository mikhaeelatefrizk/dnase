// Node 22+. Both modes are read-only. Normalize source text as the publisher
// does, but require exact on-disk bytes in a staged Vercel package.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {existsSync, readFileSync} from 'node:fs';
import {basename, join, posix, resolve} from 'node:path';
import {ASSETS, SITE_VERSION, RELEASE_DATE, VERCEL, inventory, publishedBytes} from './make-release.mjs';

const [input = 'hosted', mode = '--check', ...extra] = process.argv.slice(2);
assert(!extra.length && ['--verify', '--check'].includes(mode),
  'Usage: node scripts/check-hosted.mjs [hosted] [--check|--verify]. To regenerate the manifest use node scripts/make-release.mjs.');
const root = resolve(input);
const staged = mode === '--verify' && (basename(root) === 'site' || existsSync(join(root, 'vercel.json')));
const entries = new Set(inventory(root, staged));
if (staged) {
  assert.deepEqual(JSON.parse(readFileSync(join(root, 'vercel.json'), 'utf8')), VERCEL, 'Unexpected hosting configuration');
  entries.delete('vercel.json');
}
const read = key => {
  assert(entries.has(key), 'Missing hosted asset: ' + key);
  return readFileSync(join(root, key), 'utf8');
};
// The host serves clean URLs (/guide serves guide.html). The manifest lists the public pages.
const routes = new Set(Object.keys(JSON.parse(read('release.json')).pages || {}));
assert.equal(routes.size, 4, 'Expected exactly four public routes');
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
  const data = publishedBytes(root, key);
  if (staged) assert(data.equals(readFileSync(path)), 'Noncanonical staged file: ' + key);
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
assert.equal(manifest.siteVersion, SITE_VERSION, 'Wrong web release');
assert.equal(manifest.date, RELEASE_DATE, 'Wrong release date');
assert.equal(manifest.fileCount, ASSETS.length, 'Wrong asset count');
assert.deepEqual(manifest.files, hashes, 'Stale or incomplete release hashes');
console.log('DNAse ' + mode + ' passed for ' + routes.size + ' routes and ' + Object.keys(hashes).length + ' static assets.');
