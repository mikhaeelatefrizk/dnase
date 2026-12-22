// Release 13 moved the release 12 web tests and make-release.mjs into this repository. These tests cover what
// the move added: how the tests find the site and their inputs, how they read site files from a Windows or a
// Linux checkout, where make-release.mjs reads and writes by default, and the file types it publishes.
// No network. Run with: node --no-warnings --test tests/web/repo-layout.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { siteFolder, folderURL, repoDir, dataURL, PUBLISHED_TEXT, publishedBytes, withLf } from './site.mjs';

const script = path.join(repoDir, 'scripts', 'make-release.mjs');
const release = await import(pathToFileURL(script).href);
// The environment of a plain run: no folder overrides.
const plainEnv = () => { const env = { ...process.env }; delete env.DNASE_DIST; delete env.DNASE_RELEASE_OUT; return env; };

// A stand-in repository in a temporary folder: scripts/make-release.mjs and a small site in hosted/.
// The build string is put together from the release date, so this file names no build.
function standInRepo(t, extra = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dnase-repo-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'scripts'));
  fs.copyFileSync(script, path.join(root, 'scripts', 'make-release.mjs'));
  const page = title => '<!doctype html>\r\n<title>' + title + '</title>\r\n';
  const files = {
    'index.html': page('Workbench'), 'guide.html': page('Guide'), 'files.html': page('Large files'), 'tools.html': page('Tools'),
    'core/workspace.js': "export const BUILD = 'dnase-web-" + release.RELEASE_DATE.replaceAll('-', '') + ".1';\n",
    ...extra,
  };
  for (const name of release.ASSETS) files[name] ??= 'fixture\n';
  for (const [name, body] of Object.entries(files)) {
    const file = path.join(root, 'hosted', name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, body);
  }
  return root;
}
const runScript = (file, env) => spawnSync(process.execPath, [file], { cwd: os.tmpdir(), env, encoding: 'utf8' });

test('layout: the tests find hosted/, data/ and make-release.mjs from their own location, from any working directory', () => {
  const probe = 'import * as site from ' + JSON.stringify(pathToFileURL(path.join(repoDir, 'tests', 'web', 'site.mjs')).href) + ';\n' +
    'console.log(JSON.stringify({ distDir: site.distDir, distURL: site.distURL.href, repoDir: site.repoDir, dataURL: site.dataURL.href }));';
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', probe], { cwd: os.tmpdir(), env: plainEnv(), encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  const seen = JSON.parse(result.stdout);
  assert.equal(seen.repoDir, repoDir);
  assert.equal(seen.distDir, path.join(repoDir, 'hosted'), 'by default the site under test is hosted/ in this repository');
  assert.equal(seen.distURL, pathToFileURL(path.join(repoDir, 'hosted')).href + '/');
  assert.equal(seen.dataURL, dataURL.href);
  assert.ok(fs.existsSync(path.join(seen.distDir, 'index.html')), 'hosted/index.html');
  assert.ok(fs.existsSync(new URL('reference.json', seen.dataURL)), 'data/reference.json');
  assert.ok(fs.existsSync(new URL('fixtures/small.vcf', seen.dataURL)), 'data/fixtures/small.vcf');
  assert.ok(fs.existsSync(script), 'scripts/make-release.mjs');
});

test('layout: DNASE_DIST is read as a file: URL or as a folder path, with or without a trailing separator', t => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'dnase-site-'));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  for (const setting of [pathToFileURL(folder).href, pathToFileURL(folder).href + '/', folder, folder + path.sep, path.relative(process.cwd(), folder)]) {
    assert.equal(siteFolder(setting), folder, setting);
  }
  assert.equal(siteFolder(''), path.join(repoDir, 'hosted'), 'an empty setting means the default');
  assert.equal(folderURL(folder).href, pathToFileURL(folder).href + '/', 'the URL ends in /');
  assert.equal(new URL('core/seqtools.js', folderURL(folder)).href, pathToFileURL(path.join(folder, 'core', 'seqtools.js')).href);
});

test('published text: site text files are read with LF line endings and other files byte for byte, as make-release.mjs publishes them', () => {
  const crlf = Buffer.from('>a\r\nACGT\r\n');
  for (const name of ['index.html', 'tools.css', 'core/seqtools.js', 'm.mjs', 'release.json', 'core/format.md', 'robots.txt', 'sitemap.xml', 'icon.svg', 'examples/atlas.fasta', 'UPPER.HTML']) {
    assert.equal(publishedBytes(crlf, name).toString('latin1'), '>a\nACGT\n', name);
  }
  for (const name of ['fonts/hanken.woff2', 'helix.webp', 'engines/x/1/x.wasm', 'engines/x/1/x.data', 'notes.xyz', 'fasta']) {
    assert.ok(publishedBytes(crlf, name).equals(crlf), name + ' keeps every byte');
  }
  assert.equal(withLf(Buffer.from('a\rb\r\n\n')).toString('latin1'), 'a\rb\n\n', 'a carriage return on its own is not a line ending and stays');
  const every = Buffer.from(Array.from({ length: 256 }, (_, i) => i));
  assert.ok(withLf(every).equals(every), 'every byte value survives');
  // The tests treat as text exactly the file types that make-release.mjs gives LF line endings.
  const listed = PUBLISHED_TEXT.source.match(/\(([a-z|]+)\)/)[1].split('|');
  assert.deepEqual([...listed].sort(), [...release.TEXT].sort());
});

test('make-release: by default reads hosted/ beside scripts/ and writes the release copy to .release/site, from any working directory', t => {
  const root = standInRepo(t);
  const result = runScript(path.join(root, 'scripts', 'make-release.mjs'), plainEnv());
  assert.equal(result.status, 0, result.stderr);
  // The script names folders by its own real path, so compare with the real path of the stand-in.
  const out = path.join(fs.realpathSync(root), '.release', 'site');
  assert.ok(result.stdout.includes(out), result.stdout);
  assert.match(result.stdout, /SHA-256 values and sizes verified/);
  const manifest = fs.readFileSync(path.join(out, 'release.json'));
  assert.ok(manifest.equals(fs.readFileSync(path.join(root, 'hosted', 'release.json'))), 'the same manifest is written back to hosted/');
  assert.deepEqual(Object.keys(JSON.parse(manifest).files), release.ASSETS);
  assert.equal(fs.readFileSync(path.join(out, 'index.html'), 'latin1'), '<!doctype html>\n<title>Workbench</title>\n', 'LF in the release copy');
  assert.ok(fs.existsSync(path.join(out, 'vercel.json')));
  assert.equal(fs.existsSync(path.join(root, 'hosted', 'vercel.json')), false);
  assert.equal(fs.existsSync(path.join(root, 'release')), false, 'nothing is written to the old release/ folder');
});

test('make-release: started through a symbolic link or a junction, it builds and checks the release instead of doing nothing', t => {
  const root = standInRepo(t);
  const link = root + '-link';
  fs.symlinkSync(root, link, 'junction');
  t.after(() => fs.rmSync(link, { force: true }));
  const result = runScript(path.join(link, 'scripts', 'make-release.mjs'), plainEnv());
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /SHA-256 values and sizes verified/, 'the run did its work');
  assert.ok(fs.existsSync(path.join(root, '.release', 'site', 'release.json')));
  // Imported, as the tests do, it builds nothing.
  fs.rmSync(path.join(root, '.release'), { recursive: true });
  const imported = spawnSync(process.execPath, ['--input-type=module', '-e', 'await import(' + JSON.stringify(pathToFileURL(path.join(link, 'scripts', 'make-release.mjs')).href) + ')'],
    { cwd: os.tmpdir(), env: plainEnv(), encoding: 'utf8' });
  assert.equal(imported.status, 0, imported.stderr);
  assert.equal(imported.stdout, '');
  assert.equal(fs.existsSync(path.join(root, '.release')), false);
});

test('make-release: unapproved engines, metadata and hidden files cannot enter the web package', t => {
  for (const name of ['engines/tool.js', 'engine-runner.js', 'module.wasm', 'cache.data', 'engines.json', '.gitattributes', 'core/.env', 'core/vendor/hidden.json']) {
    const root = standInRepo(t, { [name]: 'unapproved' });
    const result = runScript(path.join(root, 'scripts', 'make-release.mjs'), plainEnv());
    assert.equal(result.status, 1, name);
    assert.match(result.stderr, /Unexpected public path or link/);
    assert.equal(fs.existsSync(path.join(root, '.release', 'site')), false, name);
    assert.equal(fs.existsSync(path.join(root, 'hosted', 'release.json')), false, name);
  }
});
