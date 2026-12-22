// All fixture files are inert. Only the release scripts are executed.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { ASSETS, RELEASE_DATE } from '../../scripts/make-release.mjs';

const script = fileURLToPath(new URL('../../scripts/make-release.mjs', import.meta.url));
const checker = fileURLToPath(new URL('../../scripts/check-hosted.mjs', import.meta.url));

function fixture(t) {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'dnase-safety-'));
  t.after(() => fs.rmSync(root, {recursive:true, force:true}));
  const dist = path.join(root, 'input');
  const out = path.join(root, 'output', 'site');
  const source = path.join(dist, 'release.json');
  const staged = path.join(out, 'release.json');
  const build = 'dnase-web-' + RELEASE_DATE.replaceAll('-', '') + '.1';
  for (const name of ASSETS) {
    const p = path.join(dist, name);
    fs.mkdirSync(path.dirname(p), {recursive:true});
    fs.writeFileSync(p, name === 'core/workspace.js' ? "export const BUILD = '" + build + "';\r\n" : 'test\r\n');
  }
  function invoke(command, args) {
    const result = spawnSync(process.execPath, [command, ...args], {
      cwd: root, encoding: 'utf8',
      env: {...process.env, DNASE_DIST: dist, DNASE_RELEASE_OUT: out, GITHUB_SHA: 'a'.repeat(40)},
    });
    assert.ifError(result.error);
    return result;
  }
  const run = (...args) => invoke(script, args);
  return {root, dist, out, source, staged, run, invoke};
}

function pass(result) {
  assert.equal(result.status, 0, result.stderr);
}

function fail(result, reason) {
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stderr, reason);
}

test('check stages a release without changing source bytes, timestamps or metadata on Windows or Linux', t => {
  const {source, staged, out, run} = fixture(t);
  fail(run('--check'), /Missing release.json/);
  assert.equal(fs.existsSync(source), false);
  assert.equal(fs.existsSync(out), false);
  pass(run());
  const canonical = fs.readFileSync(source, 'utf8');
  const crlf = canonical.replaceAll('\n', '\r\n');
  fs.writeFileSync(source, crlf);
  fs.utimesSync(source, 1_600_000_000, 1_600_000_000);
  const stamp = fs.statSync(source).mtimeMs;
  fs.rmSync(out, {recursive:true});
  pass(run('--check'));
  pass(run('--check'));
  assert.equal(fs.statSync(source).mtimeMs, stamp);
  assert.equal(fs.readFileSync(source, 'utf8'), crlf);
  assert.equal(fs.readFileSync(staged, 'utf8'), canonical);
  assert.equal(JSON.parse(canonical).siteVersion, 13);
  assert.equal(JSON.parse(canonical).sourceCommit, undefined);
});

test('stale source, unknown flags and missing assets leave the previous package intact', t => {
  const {source, staged, dist, out, run} = fixture(t);
  pass(run());
  const initial = fs.readFileSync(source);
  const css = path.join(dist, 'styles.css');
  fs.writeFileSync(css, '/* revision */\n');
  fail(run('--check'), /Stale release.json/);
  fail(run('--verify'), /Usage:/);
  fail(run('--check', '--write'), /Usage:/);
  assert.deepEqual(fs.readFileSync(staged), initial);
  assert.deepEqual(fs.readFileSync(source), initial);
  assert.equal(fs.readFileSync(path.join(out, 'styles.css'), 'utf8'), 'test\n');
  pass(run());
  assert.notDeepEqual(fs.readFileSync(staged), initial);
  const updated = fs.readFileSync(source);
  assert.deepEqual(fs.readFileSync(staged), updated);
  fs.unlinkSync(css);
  fail(run(), /Missing release asset/);
  assert.deepEqual(fs.readFileSync(staged), updated);
  assert.deepEqual(fs.readFileSync(source), updated);
});

test('an unrelated site folder or altered output survives a release attempt', t => {
  const {out, run} = fixture(t);
  fs.mkdirSync(out, {recursive:true});
  const sentinel = path.join(out, 'index.html');
  fs.writeFileSync(sentinel, 'unrelated page');
  fail(run(), /Missing release asset/);
  assert.equal(fs.readFileSync(sentinel, 'utf8'), 'unrelated page');
  fs.unlinkSync(sentinel);
  pass(run());
  fs.writeFileSync(sentinel, 'changed locally');
  fail(run('--check'), /SHA-256 differs/);
  assert.equal(fs.readFileSync(sentinel, 'utf8'), 'changed locally');
  const extra = path.join(out, 'private.txt');
  fs.writeFileSync(extra, 'keep me');
  fail(run(), /Unexpected public path or link/);
  assert.equal(fs.readFileSync(extra, 'utf8'), 'keep me');
});

test('a release cannot replace its source directory or a directory containing it', t => {
  const {root, dist} = fixture(t);
  const parent = path.join(root, 'site');
  fs.mkdirSync(parent);
  const src = path.join(parent, 'site');
  fs.renameSync(dist, src);
  const sentinel = path.join(src, 'index.html');
  const original = fs.readFileSync(sentinel);
  for (const out of [parent, src, path.join(src, 'site'), path.join(root, 'elsewhere')]) {
    const result = spawnSync(process.execPath, [script], {
      cwd: root, encoding: 'utf8',
      env: {...process.env, DNASE_DIST: src, DNASE_RELEASE_OUT: out},
    });
    fail(result, /separate folders|must be named "site"/);
    assert.deepEqual(fs.readFileSync(sentinel), original);
  }
});

test('source links, hard-linked files and an output junction cannot forward writes', t => {
  const {root, dist, out, source, run} = fixture(t);
  const target = path.join(root, 'outside');
  fs.mkdirSync(target);
  const sentinel = path.join(target, 'untouched');
  fs.writeFileSync(sentinel, 'outside');
  const core = path.join(dist, 'core');
  const actual = path.join(root, 'actual-core');
  fs.renameSync(core, actual);
  fs.symlinkSync(actual, core, 'junction');
  fail(run(), /Unexpected public path or link/);
  fs.unlinkSync(core);
  fs.renameSync(actual, core);
  fs.linkSync(sentinel, source);
  fail(run(), /Unexpected public path or link/);
  fs.unlinkSync(source);
  fs.symlinkSync(target, path.dirname(out), 'junction');
  fail(run(), /Expected a real directory/);
  assert.equal(fs.existsSync(source), false);
  assert.deepEqual(fs.readdirSync(target), ['untouched']);
  assert.equal(fs.readFileSync(sentinel, 'utf8'), 'outside');
});

test('the independent checker refuses leaked metadata, missing hosting settings and legacy writes', t => {
  const {dist, out, source, invoke, run} = fixture(t);
  pass(run());
  const before = fs.readFileSync(source);
  fail(invoke(checker, [dist, '--write']), /Usage:/);
  assert.deepEqual(fs.readFileSync(source), before);
  fs.writeFileSync(path.join(dist, '.gitattributes'), '* text=auto');
  fail(invoke(checker, [dist]), /Unexpected public path or link/);
  fs.unlinkSync(path.join(out, 'vercel.json'));
  fail(invoke(checker, [out, '--verify']), /Missing release asset: vercel.json/);
});

test('unrecognized text encodings and NUL bytes cannot silently change during staging', t => {
  const {dist, source, run} = fixture(t);
  const css = path.join(dist, 'styles.css');
  fs.writeFileSync(css, Buffer.from([0xff,0xfe]));
  fail(run(), /RELEASE FAILED:/);
  fs.writeFileSync(css, 'style\0');
  fail(run(), /null byte/);
  assert.equal(fs.existsSync(source), false);
});
