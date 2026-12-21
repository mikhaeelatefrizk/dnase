#!/usr/bin/env node
// Fetch the browser builds of DNAse's analysis engines and record exactly what was fetched.
// Node 22+, no dependencies.
//
//   node scripts/fetch-engines.mjs            download what is missing, verify everything present
//   node scripts/fetch-engines.mjs --verify   check hosted/engines against engines.json, offline
//   node scripts/fetch-engines.mjs --root DIR use DIR instead of hosted/engines (tests)
//
// Sources, and nothing else:
//   - https://biowasm.com/cdn/v3/<tool>/<version>/<file>: the .js glue, .wasm and .data files that
//     a browser loads. Never the .wasi.wasm builds. Each file must match the size and MD5 that
//     biowasm's own repository records for it at BIOWASM.commit (biowasm.sizes.json and
//     biowasm.manifest.json).
//   - https://raw.githubusercontent.com/<owner>/<repo>/<commit>/<licence>: the tool's licence at the
//     commit its release tag points to. The tag is checked through api.github.com when reachable.
//
// engines.json is the only list hosted/engine-runner.js loads from. Once a file is recorded there,
// its SHA-256 is authoritative: a later download that differs fails instead of replacing it.
import {createHash} from 'node:crypto';
import {mkdir, readFile, readdir, rename, stat, writeFile} from 'node:fs/promises';
import {dirname, join, resolve} from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';

export const CDN = 'https://biowasm.com/cdn/v3';
export const BIOWASM = Object.freeze({
  repository: 'https://github.com/biowasm/biowasm',
  commit: '52df41d13acbbad68dc618f6c956713f0bf17f20',
  licence: 'MIT',
});
const RAW = 'https://raw.githubusercontent.com';
export const MANIFEST_FORMAT = 1;

// Exactly the files a browser needs. `simd` maps a program to the build the runner uses instead
// when WebAssembly SIMD is available. `bundles` lists what biowasm's recipe links into the build
// (tools/<tool>/compile.sh at BIOWASM.commit); the runner does not use it.
export const ENGINES = Object.freeze([
  {
    tool: 'samtools', version: '1.25', programs: ['samtools'],
    files: ['samtools.js', 'samtools.wasm', 'samtools.data'],
    repository: 'samtools/samtools', tag: '1.25', commit: '7162950d0988480faeddeb49f03520737e13a9c4',
    licencePath: 'LICENSE',
    bundles: ['htslib 1.25 (MIT AND BSD-3-Clause)', 'zlib (Emscripten port)', 'bzip2 (Emscripten port)', 'liblzma from xz 5.2.5'],
  },
  {
    tool: 'bcftools', version: '1.25', programs: ['bcftools'],
    files: ['bcftools.js', 'bcftools.wasm', 'bcftools.data'],
    repository: 'samtools/bcftools', tag: '1.25', commit: '09795cc2d3f9275e0ac2d0b44d837855b8aceee2',
    licencePath: 'LICENSE',
    // The LICENSE offers MIT/Expat or GPL, and the GPL governs builds with the GNU Scientific
    // Library. biowasm's recipe configures without --enable-libgsl, which assertRecipe checks.
    recipeMustNotMatch: /gsl/i,
    bundles: ['htslib 1.25 (MIT AND BSD-3-Clause)', 'zlib (Emscripten port)', 'bzip2 (Emscripten port)', 'liblzma from xz 5.2.5'],
  },
  {
    tool: 'htslib', version: '1.25', programs: ['bgzip', 'tabix', 'htsfile'],
    files: ['bgzip.js', 'bgzip.wasm', 'tabix.js', 'tabix.wasm', 'htsfile.js', 'htsfile.wasm'],
    repository: 'samtools/htslib', tag: '1.25', commit: '20b9f2a85371732a10f4ea285b9708ceb2dd41e2',
    licencePath: 'LICENSE',
    bundles: ['zlib (Emscripten port)', 'bzip2 (Emscripten port)', 'liblzma from xz 5.2.5'],
  },
  {
    tool: 'bedtools', version: '2.31.0', programs: ['bedtools'],
    files: ['bedtools.js', 'bedtools.wasm', 'bedtools.data'],
    repository: 'arq5x/bedtools2', tag: 'v2.31.0', commit: '333405a2bc5dc03c4aa89d5d31c356315f9cf7f1',
    licencePath: 'LICENSE',
    bundles: ['zlib (Emscripten port)', 'bzip2 (Emscripten port)', 'libc++ (Apache-2.0 WITH LLVM-exception)'],
  },
  {
    tool: 'minimap2', version: '2.31', programs: ['minimap2', 'minimap2-simd'], simd: {minimap2: 'minimap2-simd'},
    files: ['minimap2.js', 'minimap2.wasm', 'minimap2.data', 'minimap2-simd.js', 'minimap2-simd.wasm', 'minimap2-simd.data'],
    repository: 'lh3/minimap2', tag: 'v2.31', commit: '3c28777e7e2dcc90f825de1b9f17a89cca7d4452',
    licencePath: 'LICENSE.txt',
    bundles: ['SIMDe v0.8.2 (MIT), non-SIMD build only', 'zlib (Emscripten port)'],
  },
  {
    tool: 'seqkit', version: '2.14.0', programs: ['seqkit'],
    files: ['seqkit.js', 'seqkit.wasm'],
    repository: 'shenwei356/seqkit', tag: 'v2.14.0', commit: 'facf0f7120483f9e39725c66dd83f5f14e048afd',
    licencePath: 'LICENSE',
    bundles: ['Go runtime and standard library (BSD-3-Clause)', 'Go modules listed in seqkit go.mod at v2.14.0, vendored and patched by biowasm',
      'Liberation Serif Regular font through gonum plot (SIL OFL 1.1)'],
  },
  {
    tool: 'gffread', version: '0.12.7', programs: ['gffread'],
    files: ['gffread.js', 'gffread.wasm', 'gffread.data'],
    repository: 'gpertea/gffread', tag: 'v0.12.7', commit: '5647f076f616c583ea32fd19629d549d70fc43ea',
    licencePath: 'LICENSE',
    bundles: ['gclib v0.12.8 (Artistic-2.0), linked as a library', 'libc++ (Apache-2.0 WITH LLVM-exception)'],
  },
]);

// Requested but not shipped. Kept here so that nobody adds them back by accident.
export const EXCLUDED = Object.freeze([
  {
    tool: 'kalign', version: '3.3.1',
    reason: 'GPL-3.0-or-later: COPYING at tag v3.3.1 is the GNU GPL version 3 and README states "either version 3 of the License, or (at your option) any later version". kalign is Apache-2.0 only from v4.0.0.',
  },
]);

// The repository sets "* text=auto", which would give text-like engine files (glue, data packages,
// licences) CRLF line endings in Windows checkouts and break their recorded SHA-256.
export const GITATTRIBUTES = '# Engine files are byte-exact copies recorded in engines.json. Never convert line endings.\n* -text\n';
const BROWSER_FILE = /^[a-z0-9][a-z0-9_-]*\.(?:js|wasm|data)$/;
const LICENCE_FILE = 'LICENSE.txt';

export const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const md5 = bytes => createHash('md5').update(bytes).digest('hex');

// Name the licence from its text alone. Returns {spdx, permissive, note}; throws when unsure.
export function detectLicence(text) {
  const t = String(text).replace(/\r\n?/g, '\n');
  const mit = /Permission is hereby granted, free of charge, to any person obtaining/.test(t)
    && /THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND/.test(t);
  const bsd3 = /Redistribution and use in source and binary forms, with or without\s+modification, are permitted/.test(t)
    && /Neither the name/.test(t);
  const gpl = /GNU GENERAL PUBLIC LICENSE\s+Version (\d)/i.exec(t);
  const apache = /Apache License\s+Version 2\.0, January 2004/.test(t);
  const head = t.slice(0, 1200);
  if (gpl && mit && /choice of one of two licenses/i.test(head) && /MIT\/Expat license or the GNU\s+General Public License/i.test(head)) {
    return {spdx: 'MIT', permissive: true,
      note: `Dual licence: MIT/Expat or GPL-${gpl[1]}.0. The GPL governs only builds that link the GNU Scientific Library; the MIT/Expat option is used.`};
  }
  if (gpl && !mit) return {spdx: `GPL-${gpl[1]}.0`, permissive: false, note: 'Copyleft licence.'};
  if (gpl) throw new Error('Licence text mixes GPL and other terms in an unrecognised way');
  if (mit && bsd3) return {spdx: 'MIT AND BSD-3-Clause', permissive: true, note: 'MIT/Expat, with a Modified 3-Clause BSD licence for part of the source.'};
  if (mit) return {spdx: 'MIT', permissive: true, note: ''};
  if (bsd3) return {spdx: 'BSD-3-Clause', permissive: true, note: ''};
  if (apache) return {spdx: 'Apache-2.0', permissive: true, note: ''};
  throw new Error('Unrecognised licence text');
}

const fail = message => { throw new Error(message); };

function checkDefinition(engine) {
  const where = `${engine.tool}/${engine.version}`;
  if (!/^[a-z0-9][a-z0-9-]*$/.test(engine.tool) || !/^[0-9][0-9A-Za-z.-]*$/.test(engine.version)) fail(`Bad engine name ${where}`);
  for (const file of engine.files) {
    if (!BROWSER_FILE.test(file) || file.endsWith('.wasi.wasm')) fail(`${where}: ${file} is not a browser file`);
  }
  for (const program of engine.programs) {
    if (!engine.files.includes(`${program}.js`) || !engine.files.includes(`${program}.wasm`)) fail(`${where}: ${program} lacks .js or .wasm`);
  }
  for (const [from, to] of Object.entries(engine.simd || {})) {
    if (!engine.programs.includes(from) || !engine.programs.includes(to)) fail(`${where}: bad SIMD mapping ${from} -> ${to}`);
  }
  if (!/^[0-9a-f]{40}$/.test(engine.commit)) fail(`${where}: commit must be a full SHA-1`);
}

// What the runner needs to know about each program. biowasm's Go shim (bin/go-shim.js, appended
// to a tiny Emscripten program) compiles <program>.wasm itself and runs it as a WASI program;
// plain Emscripten programs let the runner compile <program>.wasm through Module.instantiateWasm.
export function describeProgram(program, files, glueText) {
  const goShim = /\bfd_prestat_get\b/.test(glueText) && /compileStreaming\(fetch\(locateFile\(/.test(glueText);
  const loader = goShim ? 'go-wasip1' : 'emscripten';
  const entry = {loader, js: `${program}.js`, wasm: `${program}.wasm`};
  if (files.includes(`${program}.data`)) entry.data = `${program}.data`;
  return entry;
}

async function exists(path) {
  try { await stat(path); return true; } catch { return false; }
}

async function readJson(path) {
  return JSON.parse(await readFile(path, 'utf8'));
}

// --verify: everything recorded is present with the recorded size and digests, nothing else is
// there, the manifest matches ENGINES, and every licence text still reads as permissive.
export async function verifyEngines(root, {engines = ENGINES} = {}) {
  const manifestPath = join(root, 'engines.json');
  if (!await exists(manifestPath)) fail(`Missing ${manifestPath}`);
  const manifest = await readJson(manifestPath);
  if (manifest.format !== MANIFEST_FORMAT) fail(`engines.json format ${manifest.format} is not ${MANIFEST_FORMAT}`);
  if (manifest.cdn !== CDN) fail('engines.json names a different CDN');
  if (manifest.biowasm?.commit !== BIOWASM.commit) fail('engines.json names a different biowasm commit');
  const recorded = new Map((manifest.engines || []).map(e => [`${e.tool}/${e.version}`, e]));
  const expected = new Set(engines.map(e => `${e.tool}/${e.version}`));
  for (const key of recorded.keys()) if (!expected.has(key)) fail(`engines.json lists ${key}, which this script does not ship`);
  for (const ex of EXCLUDED) if (recorded.has(`${ex.tool}/${ex.version}`)) fail(`${ex.tool}/${ex.version} is excluded: ${ex.reason}`);
  const problems = [];
  const allowed = new Set(['engines.json', '.gitattributes']);
  const attributes = join(root, '.gitattributes');
  if (!await exists(attributes) || await readFile(attributes, 'utf8') !== GITATTRIBUTES) problems.push('.gitattributes: missing or changed');
  for (const engine of engines) {
    checkDefinition(engine);
    const key = `${engine.tool}/${engine.version}`;
    const entry = recorded.get(key);
    if (!entry) { problems.push(`${key}: not in engines.json`); continue; }
    const names = [...engine.files, LICENCE_FILE].sort();
    if (JSON.stringify(Object.keys(entry.files || {}).sort()) !== JSON.stringify(names)) problems.push(`${key}: engines.json lists other files than the script`);
    if (JSON.stringify(entry.programs && Object.keys(entry.programs)) !== JSON.stringify(engine.programs)) problems.push(`${key}: programs differ`);
    if (JSON.stringify(entry.simd || {}) !== JSON.stringify(engine.simd || {})) problems.push(`${key}: SIMD mapping differs`);
    if (entry.upstream?.commit !== engine.commit || entry.upstream?.tag !== engine.tag) problems.push(`${key}: upstream tag or commit differs`);
    allowed.add(engine.tool);
    allowed.add(`${engine.tool}/${engine.version}`);
    for (const name of names) {
      const record = entry.files?.[name];
      const path = join(root, engine.tool, engine.version, name);
      allowed.add(`${engine.tool}/${engine.version}/${name}`);
      if (!record) continue;
      if (!await exists(path)) { problems.push(`${key}/${name}: missing`); continue; }
      const bytes = await readFile(path);
      if (bytes.length !== record.bytes) problems.push(`${key}/${name}: ${bytes.length} bytes, engines.json says ${record.bytes}`);
      if (sha256(bytes) !== record.sha256) problems.push(`${key}/${name}: SHA-256 differs from engines.json`);
      if (record.md5 && md5(bytes) !== record.md5) problems.push(`${key}/${name}: MD5 differs from biowasm's manifest`);
      if (name === LICENCE_FILE) {
        try {
          const licence = detectLicence(bytes.toString('utf8'));
          if (!licence.permissive) problems.push(`${key}: licence ${licence.spdx} is not permissive`);
          if (licence.spdx !== entry.licence) problems.push(`${key}: licence text reads ${licence.spdx}, engines.json says ${entry.licence}`);
        } catch (error) { problems.push(`${key}: ${error.message}`); }
      }
    }
    for (const [program, info] of Object.entries(entry.programs || {})) {
      if (info.js !== `${program}.js` || info.wasm !== `${program}.wasm`) problems.push(`${key}: ${program} points at other files`);
      if (info.data && info.data !== `${program}.data`) problems.push(`${key}: ${program} points at another data file`);
      if (!['emscripten', 'go-wasip1'].includes(info.loader)) problems.push(`${key}: ${program} has unknown loader ${info.loader}`);
    }
  }
  // Nothing may sit in the folder that engines.json does not describe.
  async function walk(dir, prefix) {
    for (const item of await readdir(dir, {withFileTypes: true})) {
      const rel = prefix ? `${prefix}/${item.name}` : item.name;
      if (!allowed.has(rel)) problems.push(`${rel}: not described by engines.json`);
      else if (item.isDirectory()) await walk(join(dir, item.name), rel);
      else if (!item.isFile()) problems.push(`${rel}: not a regular file`);
    }
  }
  await walk(root, '');
  if (problems.length) fail(`Engine files differ from engines.json:\n  ${problems.join('\n  ')}`);
  const files = engines.reduce((n, e) => n + e.files.length + 1, 0);
  return {engines: engines.length, files};
}

const ALLOWED_HOSTS = new Set(['biowasm.com', 'raw.githubusercontent.com', 'api.github.com']);

async function download(fetchImpl, url, {json = false} = {}) {
  const host = new URL(url).hostname;
  if (!ALLOWED_HOSTS.has(host)) fail(`Refusing to download from ${host}`);
  const headers = {'user-agent': 'dnase-fetch-engines'};
  if (host === 'api.github.com' && process.env.GITHUB_TOKEN) headers.authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  const response = await fetchImpl(url, {headers, redirect: 'follow', signal: AbortSignal.timeout(180000)});
  if (!response.ok) fail(`${url}: HTTP ${response.status}`);
  if (response.url && !ALLOWED_HOSTS.has(new URL(response.url).hostname)) fail(`${url} redirected to ${response.url}`);
  return json ? response.json() : Buffer.from(await response.arrayBuffer());
}

// Confirm the release tag still points at the pinned commit. Skipped, with a note, when the
// GitHub API is unreachable or rate limited, because the licence is fetched by commit anyway.
async function tagCommit(fetchImpl, repository, tag, log) {
  try {
    let ref = await download(fetchImpl, `https://api.github.com/repos/${repository}/git/ref/tags/${tag}`, {json: true});
    if (ref.object.type === 'tag') ref = await download(fetchImpl, `https://api.github.com/repos/${repository}/git/tags/${ref.object.sha}`, {json: true});
    return ref.object?.sha || ref.sha;
  } catch (error) {
    log(`  note: could not confirm tag ${repository}@${tag} through the GitHub API (${error.message})`);
    return null;
  }
}

// Download what is missing into a temporary name, check it, then move it into place.
export async function fetchEngines({root, fetchImpl = globalThis.fetch, log = console.log, engines = ENGINES} = {}) {
  await mkdir(root, {recursive: true});
  await writeFile(join(root, '.gitattributes'), GITATTRIBUTES);
  const manifestPath = join(root, 'engines.json');
  const previous = await exists(manifestPath) ? await readJson(manifestPath) : null;
  if (previous && previous.biowasm?.commit !== BIOWASM.commit) fail('engines.json was made from another biowasm commit; delete it deliberately to refetch');
  const before = new Map((previous?.engines || []).map(e => [`${e.tool}/${e.version}`, e]));
  const biowasmBase = `${RAW}/biowasm/biowasm/${BIOWASM.commit}`;
  let upstreamSizes = null, upstreamMd5 = null;
  const loadBiowasmRecords = async () => {
    if (upstreamSizes) return;
    upstreamSizes = await download(fetchImpl, `${biowasmBase}/biowasm.sizes.json`, {json: true});
    upstreamMd5 = await download(fetchImpl, `${biowasmBase}/biowasm.manifest.json`, {json: true});
  };
  const out = [];
  for (const engine of engines) {
    checkDefinition(engine);
    const key = `${engine.tool}/${engine.version}`;
    const dir = join(root, engine.tool, engine.version);
    await mkdir(dir, {recursive: true});
    const old = before.get(key);
    log(`${key}`);
    const files = {};
    const record = async (name, url, bytes, extra = {}) => {
      const entry = {sha256: sha256(bytes), bytes: bytes.length, ...extra, url};
      const known = old?.files?.[name];
      if (known && (known.sha256 !== entry.sha256 || known.bytes !== entry.bytes)) {
        fail(`${key}/${name}: differs from engines.json (recorded ${known.bytes} bytes ${known.sha256}, now ${entry.bytes} bytes ${entry.sha256})`);
      }
      files[name] = entry;
    };
    for (const name of engine.files) {
      const path = join(dir, name);
      const url = `${CDN}/${engine.tool}/${engine.version}/${name}`;
      let bytes;
      if (await exists(path)) {
        bytes = await readFile(path);
        if (!old?.files?.[name]) fail(`${key}/${name}: present on disk but not in engines.json; remove it deliberately to refetch`);
        log(`  ${name}: present, checking`);
      } else {
        await loadBiowasmRecords();
        log(`  ${name}: downloading ${url}`);
        bytes = await download(fetchImpl, url);
      }
      const md5Line = upstreamMd5 ? upstreamMd5[`${key}/${name}`] : null;
      const expectedMd5 = md5Line ? md5Line.split(':').pop() : old?.files?.[name]?.md5;
      const expectedBytes = upstreamSizes ? upstreamSizes[`${key}/${name}`] : old?.files?.[name]?.bytes;
      if (!expectedMd5 || expectedBytes === undefined) fail(`${key}/${name}: biowasm's repository does not record this file`);
      if (bytes.length !== expectedBytes) fail(`${key}/${name}: ${bytes.length} bytes, biowasm records ${expectedBytes}`);
      if (md5(bytes) !== expectedMd5) fail(`${key}/${name}: MD5 differs from biowasm's manifest at ${BIOWASM.commit}`);
      await record(name, url, bytes, {md5: expectedMd5});
      if (!await exists(path)) {
        await writeFile(`${path}.part`, bytes);
        await rename(`${path}.part`, path);
      }
    }
    const licenceUrl = `${RAW}/${engine.repository}/${engine.commit}/${engine.licencePath}`;
    const licencePath = join(dir, LICENCE_FILE);
    let licenceBytes;
    if (await exists(licencePath)) {
      if (!old?.files?.[LICENCE_FILE]) fail(`${key}/${LICENCE_FILE}: present on disk but not in engines.json`);
      licenceBytes = await readFile(licencePath);
    } else {
      log(`  ${LICENCE_FILE}: downloading ${licenceUrl}`);
      licenceBytes = await download(fetchImpl, licenceUrl);
    }
    const licence = detectLicence(licenceBytes.toString('utf8'));
    if (!licence.permissive) fail(`${key}: ${licence.spdx} is not a permissive licence; leave this engine out`);
    await record(LICENCE_FILE, licenceUrl, licenceBytes);
    if (!await exists(licencePath)) {
      await writeFile(`${licencePath}.part`, licenceBytes);
      await rename(`${licencePath}.part`, licencePath);
    }
    // The recipe decides what is linked in, so it is part of the licence check.
    const recipeUrl = `${biowasmBase}/tools/${engine.tool}/compile.sh`;
    let recipe = old?.buildRecipe;
    if (!recipe || old?.biowasmCommit !== BIOWASM.commit) {
      const text = (await download(fetchImpl, recipeUrl)).toString('utf8');
      if (engine.recipeMustNotMatch && engine.recipeMustNotMatch.test(text)) fail(`${key}: biowasm's recipe enables a GPL-only part (${engine.recipeMustNotMatch})`);
      recipe = {url: recipeUrl, sha256: sha256(text)};
    }
    let commit = engine.commit;
    if (!old) {
      const actual = await tagCommit(fetchImpl, engine.repository, engine.tag, log);
      if (actual && actual !== engine.commit) fail(`${key}: tag ${engine.tag} now points at ${actual}, not ${engine.commit}`);
    }
    const programs = {};
    for (const program of engine.programs) {
      const glue = await readFile(join(dir, `${program}.js`), 'utf8');
      programs[program] = describeProgram(program, engine.files, glue);
    }
    const sum = names => names.reduce((n, name) => n + files[name].bytes, 0);
    const programBytes = Object.fromEntries(engine.programs.map(p => [p, sum([`${p}.js`, `${p}.wasm`, ...(files[`${p}.data`] ? [`${p}.data`] : [])])]));
    out.push({
      tool: engine.tool,
      version: engine.version,
      programs,
      ...(engine.simd ? {simd: engine.simd} : {}),
      licence: licence.spdx,
      ...(licence.note ? {licenceNote: licence.note} : {}),
      licenceFile: LICENCE_FILE,
      upstream: {repository: `https://github.com/${engine.repository}`, tag: engine.tag, commit, licence: licenceUrl},
      biowasmCdn: `${CDN}/${engine.tool}/${engine.version}/`,
      biowasmCommit: BIOWASM.commit,
      buildRecipe: recipe,
      bundles: engine.bundles,
      downloadBytes: programBytes,
      totalBytes: sum(Object.keys(files)),
      files: Object.fromEntries(Object.keys(files).sort().map(name => [name, files[name]])),
    });
  }
  const manifest = {
    format: MANIFEST_FORMAT,
    note: 'Generated by scripts/fetch-engines.mjs. hosted/engine-runner.js loads only the files listed here.',
    cdn: CDN,
    biowasm: {...BIOWASM, records: [`${biowasmBase}/biowasm.sizes.json`, `${biowasmBase}/biowasm.manifest.json`]},
    engines: out,
    excluded: EXCLUDED,
  };
  await writeFile(`${manifestPath}.part`, JSON.stringify(manifest, null, 2) + '\n');
  await rename(`${manifestPath}.part`, manifestPath);
  return verifyEngines(root, {engines});
}

async function main(argv) {
  const args = [...argv];
  let root = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'hosted', 'engines');
  let verify = false;
  while (args.length) {
    const arg = args.shift();
    if (arg === '--verify') verify = true;
    else if (arg === '--root' && args.length) root = resolve(args.shift());
    else fail(`Unknown argument ${arg}. Usage: node scripts/fetch-engines.mjs [--verify] [--root DIR]`);
  }
  const summary = verify ? await verifyEngines(root) : await fetchEngines({root});
  console.log(`Engines ${verify ? 'verified' : 'fetched and verified'}: ${summary.engines} engines, ${summary.files} files in ${root}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).catch(error => {
    console.error(`fetch-engines: ${error.message}`);
    process.exitCode = 1;
  });
}

