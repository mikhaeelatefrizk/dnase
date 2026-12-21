// scripts/fetch-engines.mjs: licence reading, the --verify check, and downloads (with a fake fetch;
// these tests use no network).
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {cpSync, existsSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {BIOWASM, CDN, ENGINES, EXCLUDED, GITATTRIBUTES, describeProgram, detectLicence, fetchEngines, sha256, verifyEngines} from '../../scripts/fetch-engines.mjs';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const ENGINE_DIR = join(ROOT, 'hosted', 'engines');
const licence = (tool, version) => readFileSync(join(ENGINE_DIR, tool, version, 'LICENSE.txt'), 'utf8');
const md5 = bytes => createHash('md5').update(bytes).digest('hex');
const MIT = 'MIT License\n\nCopyright (c) 2026 Someone\n\nPermission is hereby granted, free of charge, to any person obtaining a copy\n' +
  'of this software ...\n\nTHE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR\nIMPLIED.\n';
const GPL3 = '                    GNU GENERAL PUBLIC LICENSE\n                       Version 3, 29 June 2007\n\n Copyright (C) 2007 Free Software Foundation, Inc.\n';
const tempDir = () => mkdtempSync(join(tmpdir(), 'dnase-engines-'));

test('licences are named from their text', () => {
  for (const [tool, version] of [['samtools', '1.25'], ['bedtools', '2.31.0'], ['minimap2', '2.31'], ['seqkit', '2.14.0'], ['gffread', '0.12.7']]) {
    assert.deepEqual(detectLicence(licence(tool, version)), {spdx: 'MIT', permissive: true, note: ''}, tool);
  }
  assert.equal(detectLicence(licence('htslib', '1.25')).spdx, 'MIT AND BSD-3-Clause');
  const bcftools = detectLicence(licence('bcftools', '1.25'));
  assert.equal(bcftools.spdx, 'MIT');
  assert.match(bcftools.note, /GPL-3\.0.*GNU Scientific Library/s);
  assert.deepEqual(detectLicence(GPL3), {spdx: 'GPL-3.0', permissive: false, note: 'Copyleft licence.'});
  assert.equal(detectLicence('                                 Apache License\n                           Version 2.0, January 2004\n').spdx, 'Apache-2.0');
  assert.throws(() => detectLicence('All rights reserved.'), /Unrecognised licence/);
  assert.equal(detectLicence(MIT.replace(/\n/g, '\r\n')).spdx, 'MIT');
});

test('the shipped engines match engines.json, kalign 3.3.1 is left out, and the Go shim is recognised', async () => {
  assert.deepEqual(await verifyEngines(ENGINE_DIR), {engines: 7, files: 33});
  assert.ok(!ENGINES.some(e => e.tool === 'kalign'));
  assert.match(EXCLUDED.find(e => e.tool === 'kalign').reason, /GPL-3\.0-or-later/);
  const manifest = JSON.parse(readFileSync(join(ENGINE_DIR, 'engines.json'), 'utf8'));
  assert.deepEqual(manifest.engines.map(e => `${e.tool}/${e.version}`),
    ['samtools/1.25', 'bcftools/1.25', 'htslib/1.25', 'bedtools/2.31.0', 'minimap2/2.31', 'seqkit/2.14.0', 'gffread/0.12.7']);
  assert.equal(manifest.engines.find(e => e.tool === 'seqkit').programs.seqkit.loader, 'go-wasip1');
  assert.equal(manifest.engines.find(e => e.tool === 'samtools').programs.samtools.loader, 'emscripten');
  assert.deepEqual(manifest.engines.find(e => e.tool === 'minimap2').simd, {minimap2: 'minimap2-simd'});
  assert.ok(manifest.engines.every(e => Object.keys(e.files).every(name => !name.endsWith('.wasi.wasm'))));
  assert.equal(describeProgram('seqkit', ['seqkit.js', 'seqkit.wasm'], readFileSync(join(ENGINE_DIR, 'seqkit/2.14.0/seqkit.js'), 'latin1')).loader, 'go-wasip1');
});

// A copy of one engine (gffread, small) with an engines.json listing only it.
function gffreadCopy() {
  const dir = tempDir();
  cpSync(join(ENGINE_DIR, 'gffread'), join(dir, 'gffread'), {recursive: true});
  cpSync(join(ENGINE_DIR, '.gitattributes'), join(dir, '.gitattributes'));
  const manifest = JSON.parse(readFileSync(join(ENGINE_DIR, 'engines.json'), 'utf8'));
  manifest.engines = manifest.engines.filter(e => e.tool === 'gffread');
  writeFileSync(join(dir, 'engines.json'), JSON.stringify(manifest, null, 2));
  return {dir, engines: ENGINES.filter(e => e.tool === 'gffread')};
}

test('--verify fails loudly on any changed, missing, extra or relicensed file', async () => {
  const {dir, engines} = gffreadCopy();
  try {
    assert.deepEqual(await verifyEngines(dir, {engines}), {engines: 1, files: 4});
    const wasm = join(dir, 'gffread/0.12.7/gffread.wasm');
    const original = readFileSync(wasm);
    const flipped = Buffer.from(original);
    flipped[1000] ^= 0x20;
    writeFileSync(wasm, flipped);
    await assert.rejects(verifyEngines(dir, {engines}), /gffread\.wasm: SHA-256 differs/);
    writeFileSync(wasm, original);
    writeFileSync(join(dir, 'gffread/0.12.7/extra.js'), 'x');
    await assert.rejects(verifyEngines(dir, {engines}), /extra\.js: not described by engines\.json/);
    unlinkSync(join(dir, 'gffread/0.12.7/extra.js'));
    unlinkSync(join(dir, 'gffread/0.12.7/gffread.data'));
    await assert.rejects(verifyEngines(dir, {engines}), /gffread\.data: missing/);
    cpSync(join(ENGINE_DIR, 'gffread/0.12.7/gffread.data'), join(dir, 'gffread/0.12.7/gffread.data'));
    writeFileSync(join(dir, 'gffread/0.12.7/LICENSE.txt'), GPL3);
    await assert.rejects(verifyEngines(dir, {engines}), /licence GPL-3\.0 is not permissive/);
    cpSync(join(ENGINE_DIR, 'gffread/0.12.7/LICENSE.txt'), join(dir, 'gffread/0.12.7/LICENSE.txt'));
    await verifyEngines(dir, {engines});
    writeFileSync(join(dir, '.gitattributes'), '* text=auto\n');
    await assert.rejects(verifyEngines(dir, {engines}), /\.gitattributes: missing or changed/);
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});

test('the command line verifies offline and exits non-zero on a difference', () => {
  const ok = spawnSync(process.execPath, [join(ROOT, 'scripts/fetch-engines.mjs'), '--verify'], {encoding: 'utf8'});
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /Engines verified: 7 engines, 33 files/);
  const dir = tempDir();
  try {
    writeFileSync(join(dir, 'engines.json'), '{"format": 1, "cdn": "elsewhere", "engines": []}');
    const bad = spawnSync(process.execPath, [join(ROOT, 'scripts/fetch-engines.mjs'), '--verify', '--root', dir], {encoding: 'utf8'});
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /fetch-engines: engines\.json names a different CDN/);
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});

// A fake CDN and GitHub for a made-up engine.
function fakeNetwork({glue = 'var Module = function () {};\n', wasm = new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]), licenceText = MIT,
  recipe = 'emconfigure ./configure\n', tagSha = 'a'.repeat(40), md5Of = md5, redirect = null} = {}) {
  const files = {'demo.js': Buffer.from(glue), 'demo.wasm': Buffer.from(wasm)};
  const raw = `https://raw.githubusercontent.com/biowasm/biowasm/${BIOWASM.commit}`;
  const routes = new Map([
    [`${raw}/biowasm.sizes.json`, JSON.stringify(Object.fromEntries(Object.entries(files).map(([n, b]) => [`demo/1.0/${n}`, b.length])))],
    [`${raw}/biowasm.manifest.json`, JSON.stringify(Object.fromEntries(Object.entries(files).map(([n, b]) => [`demo/1.0/${n}`, `demo/1.0/${n}:${md5Of(b)}`])))],
    [`${raw}/tools/demo/compile.sh`, recipe],
    [`https://raw.githubusercontent.com/example/demo/${'a'.repeat(40)}/LICENSE`, licenceText],
    ['https://api.github.com/repos/example/demo/git/ref/tags/v1.0', JSON.stringify({object: {type: 'commit', sha: tagSha}})],
    ...Object.entries(files).map(([n, b]) => [`${CDN}/demo/1.0/${n}`, b]),
  ]);
  const requested = [];
  const fetchImpl = async url => {
    requested.push(url);
    if (!routes.has(url)) return {ok: false, status: 404, url};
    const body = Buffer.from(routes.get(url));
    return {ok: true, status: 200, url: redirect ?? url, arrayBuffer: async () => body.buffer.slice(body.byteOffset, body.byteOffset + body.length),
      json: async () => JSON.parse(body.toString())};
  };
  return {fetchImpl, requested};
}
const DEMO = {tool: 'demo', version: '1.0', programs: ['demo'], files: ['demo.js', 'demo.wasm'], repository: 'example/demo', tag: 'v1.0',
  commit: 'a'.repeat(40), licencePath: 'LICENSE', recipeMustNotMatch: /gsl/i, bundles: []};
const quiet = () => {};

test('downloads are checked against biowasm\'s own records and recorded with SHA-256 and size', async () => {
  const dir = tempDir();
  try {
    const net = fakeNetwork();
    await fetchEngines({root: dir, fetchImpl: net.fetchImpl, log: quiet, engines: [DEMO]});
    const manifest = JSON.parse(readFileSync(join(dir, 'engines.json'), 'utf8'));
    const entry = manifest.engines[0];
    assert.equal(entry.licence, 'MIT');
    assert.equal(entry.files['demo.wasm'].sha256, sha256(readFileSync(join(dir, 'demo/1.0/demo.wasm'))));
    assert.equal(entry.files['demo.wasm'].bytes, 8);
    assert.equal(entry.files['demo.wasm'].url, `${CDN}/demo/1.0/demo.wasm`);
    assert.equal(entry.files['LICENSE.txt'].url, `https://raw.githubusercontent.com/example/demo/${'a'.repeat(40)}/LICENSE`);
    assert.deepEqual(entry.upstream, {repository: 'https://github.com/example/demo', tag: 'v1.0', commit: 'a'.repeat(40), licence: entry.files['LICENSE.txt'].url});
    assert.equal(entry.downloadBytes.demo, entry.files['demo.js'].bytes + 8);
    assert.deepEqual(manifest.excluded, EXCLUDED);
    assert.equal(readFileSync(join(dir, '.gitattributes'), 'utf8'), GITATTRIBUTES);
    assert.ok(net.requested.every(url => /^https:\/\/(biowasm\.com|raw\.githubusercontent\.com|api\.github\.com)\//.test(url)));
    assert.ok(!net.requested.some(url => url.endsWith('.wasi.wasm')));
    // Re-running needs no network when everything is present and matches.
    await fetchEngines({root: dir, fetchImpl: () => { throw new Error('no network expected'); }, log: quiet, engines: [DEMO]});
    // A later download that differs from engines.json fails instead of replacing it.
    unlinkSync(join(dir, 'demo/1.0/demo.js'));
    const changed = fakeNetwork({glue: 'var Module = function () { return 2; };\n'});
    await assert.rejects(fetchEngines({root: dir, fetchImpl: changed.fetchImpl, log: quiet, engines: [DEMO]}), /demo\.js: differs from engines\.json/);
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});

test('downloads are refused when the CDN disagrees with biowasm, the licence or recipe is not permissive, the tag moved, or a host is unexpected', async () => {
  const attempts = [
    [{md5Of: () => '0'.repeat(32)}, /MD5 differs from biowasm's manifest/],
    [{licenceText: GPL3}, /GPL-3\.0 is not a permissive licence/],
    [{recipe: 'emconfigure ./configure --enable-libgsl\n'}, /recipe enables a GPL-only part/],
    [{tagSha: 'b'.repeat(40)}, /tag v1\.0 now points at b{40}/],
    [{redirect: 'https://elsewhere.example/demo.js'}, /redirected to https:\/\/elsewhere\.example/],
  ];
  for (const [options, error] of attempts) {
    const dir = tempDir();
    try {
      await assert.rejects(fetchEngines({root: dir, fetchImpl: fakeNetwork(options).fetchImpl, log: quiet, engines: [DEMO]}), error);
      if (options.md5Of) assert.ok(!existsSync(join(dir, 'demo/1.0/demo.js')), 'a file that fails its check is not kept');
    } finally {
      rmSync(dir, {recursive: true, force: true});
    }
  }
  const dir = tempDir();
  try {
    await assert.rejects(fetchEngines({root: dir, fetchImpl: fakeNetwork().fetchImpl, log: quiet, engines: [{...DEMO, files: [...DEMO.files, 'demo.wasi.wasm']}]}),
      /demo\.wasi\.wasm is not a browser file/);
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});
