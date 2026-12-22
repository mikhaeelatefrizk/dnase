// Builds the release copy of the DNAse site. Node only, no dependencies.
//
//   node scripts/make-release.mjs           update hosted/release.json and stage .release/site
//   node scripts/make-release.mjs --check   stage only if the source manifest already matches
//
// The site folder is hosted/ in this repository and the release copy is .release/site, which Git ignores.
// 1. Copies the site folder to .release/site. Text files get LF line endings; binary files are copied byte for byte.
// 2. Writes .release/site/vercel.json (clean URLs and security headers). Hosting configuration is not kept in hosted/.
// 3. Writes release.json, the same bytes in .release/site and in hosted/, with the SHA-256 and size of every
//    published file as it is in the release copy.
//    Timings measured on an earlier build are kept only under "measurementsFromEarlierBuild", with the build they
//    came from and the statement that they were not repeated. The manifest never has a "measurements" key.
// 4. Reads everything back and checks it. Any mismatch ends the run with exit code 1.
//
// The script first validates a fresh staging folder. An existing release can only be
// replaced if every file is accounted for and still matches the prior release.
// DNASE_DIST and DNASE_RELEASE_OUT (folder paths) point it at other folders, which is how the tests run it on a
// scratch copy. The variable names are kept from release 12, when the site folder was called dist.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const dist = path.resolve(process.env.DNASE_DIST || path.join(here, '../hosted'));
const out = path.resolve(process.env.DNASE_RELEASE_OUT || path.join(here, '../.release/site'));

export const SITE = 'https://dnase.vercel.app';
export const SITE_VERSION = 13;
export const RELEASE_DATE = '2026-12-22';
export const TEXT = new Set(['html', 'css', 'js', 'mjs', 'json', 'md', 'txt', 'xml', 'svg', 'fasta']);
export const BINARY = new Set(['woff2', 'webp']);
// A public asset needs its own review. A recognized extension alone does not
// authorize publishing local notes, test inputs, engine loaders or metadata.
export const ASSETS = Object.freeze([
  'app.js', 'backup-worker.js', 'browser-io.js', 'byte-worker.js', 'care.js',
  'core/align.js', 'core/fasta.js', 'core/format.md', 'core/genbank.js', 'core/matrices.js',
  'core/seqtools.js', 'core/workspace-format.md', 'core/workspace.js',
  'core/vendor/FFLATE-LICENSE.txt', 'core/vendor/NOBLE-HASHES-LICENSE.txt',
  'core/vendor/PAPAPARSE-LICENSE.txt', 'core/vendor/_md.js', 'core/vendor/_u64.js',
  'core/vendor/crypto.js', 'core/vendor/fflate-0.8.4.js', 'core/vendor/papaparse-5.7.2.min.js',
  'core/vendor/sha2.js', 'core/vendor/sha256.js', 'core/vendor/utils.js',
  'device-draft.js', 'examples/atlas.expected.json', 'examples/atlas.fasta',
  'file-list.js', 'files.css', 'files.html', 'files.js',
  'fonts/hanken-OFL.txt', 'fonts/hanken.woff2', 'fonts/newsreader-OFL.txt', 'fonts/newsreader.woff2',
  'guide.css', 'guide.html', 'helix.webp', 'icon.svg', 'index.html',
  'inspect-worker.js', 'inspect.css', 'inspect.js', 'navigation.js', 'peek.css', 'peek.js',
  'portfolio.css', 'robots.txt', 'safekeeping.css', 'sample-worker.js', 'sitemap.xml',
  'styles.css', 'theme.js', 'tools-worker.js', 'tools.css', 'tools.html', 'tools.js',
  'worker-channel.js', 'worker.js',
].sort());
// Not listed in the manifest: the manifest itself, and the hosting configuration, which Vercel reads and is not a page asset.
const MANIFEST = 'release.json';
const HOSTING = 'vercel.json';

// The container timings in the manifest were published with this earlier build and have not been repeated since.
// They are carried forward under EARLIER_KEY with their origin, never as a measurement of the build being released.
export const EARLIER_KEY = 'measurementsFromEarlierBuild';
export const EARLIER_ORIGIN = { fromBuild: 'dnase-web-20261216.1', fromManifestDated: '2026-12-16' };

export const VERCEL = {
  cleanUrls: true,
  trailingSlash: false,
  headers: [{
    source: '/(.*)',
    headers: [
      { key: 'X-Content-Type-Options', value: 'nosniff' },
      { key: 'Referrer-Policy', value: 'no-referrer' },
      { key: 'X-Frame-Options', value: 'DENY' },
      { key: 'Permissions-Policy', value: 'camera=(), microphone=(), geolocation=()' },
    ],
  }],
};

const PAGES = {
  '/': 'Sequence workbench. Reads one plain DNA FASTA file in chunks. Jump to a record number or exact ID. The estimated index budget is 256 MiB, subject to device resources. Motif search on both strands, interval copy, FASTA download, base counts and translation, annotations with optional strand, BED and GFF3 export and import, a record table with N50 and L50, workspace, report and notes-only export.',
  '/tools': 'Sequence tools. Read-only GenBank file inspection with a 128 MiB report budget and pairwise comparison of two supplied sequences on this device. Streaming statistics for plain or gzip-compressed FASTA and FASTQ files. Motif positions, dinucleotide counts and CpG observed/expected, k-mers, FASTQ quality, protein FASTA length statistics and amino-acid counts, FASTQ to FASTA, FASTA clean-up and filtering. For a pasted sequence: reverse complement, translation, open reading frames, motif search, restriction sites, GC and GC skew in windows, molecular weight and melting temperature.',
  '/files': 'Large files. Browse the bytes of any file, sample the first 32 KiB as text or a table, with gzip and bgzip decompressed on the device. Summaries of VCF, SAM headers, GFF3 and BED from the sample. BAM, CRAM and BCF are recognised and not decoded. SHA-256 checksums, JSON and SHA256SUMS lists, and comparison against a list.',
  '/guide': 'Guide. What each page does, the accepted formats, the limits, what is not supported, and privacy.',
};

class ReleaseError extends Error {}
const fail = message => { throw new ReleaseError(message); };
const sha256 = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const extension = name => path.extname(name).slice(1).toLowerCase();

// Check every existing ancestor, including a junction such as .release itself.
export function ensureRealPath(root, allowMissing = false) {
  const parts = [];
  for (let p = path.resolve(root); p !== path.dirname(p); p = path.dirname(p)) parts.push(p);
  for (const p of parts.reverse()) {
    const info = fs.lstatSync(p, { throwIfNoEntry: false });
    if (!info && allowMissing) return false;
    if (!info?.isDirectory() || info.isSymbolicLink()) fail('Expected a real directory: ' + p);
  }
  return true;
}

function listFiles(root, folder = '') {
  const found = [];
  for (const entry of fs.readdirSync(path.join(root, folder), { withFileTypes: true })) {
    const relative = folder ? folder + '/' + entry.name : entry.name;
    const info = fs.lstatSync(path.join(root, relative));
    if (info.isDirectory() && ASSETS.some(name => name.startsWith(relative + '/'))) {
      found.push(...listFiles(root, relative));
    } else if (info.isFile() && info.nlink === 1 && (ASSETS.includes(relative) || relative === MANIFEST || relative === HOSTING)) {
      found.push(relative);
    } else fail('Unexpected public path or link: ' + relative);
  }
  return found.sort();
}

export function inventory(root, packaged = false) {
  ensureRealPath(root);
  const names = listFiles(root);
  if (!packaged && names.includes(HOSTING)) fail('Hosting configuration must stay outside the site source.');
  const required = packaged ? [...ASSETS, MANIFEST, HOSTING] : ASSETS;
  for (const name of required) if (!names.includes(name)) fail('Missing release asset: ' + name);
  return names;
}

// CRLF becomes LF. A carriage return on its own is not a line ending this site writes, so it stops the build.
export function toLf(bytes, name) {
  const result = Buffer.alloc(bytes.length);
  let length = 0;
  for (let i = 0; i < bytes.length; i++) {
    if (bytes[i] === 13) {
      if (bytes[i + 1] !== 10) fail(`${name} has a carriage return without a line feed at byte ${i}.`);
      continue;
    }
    result[length++] = bytes[i];
  }
  return result.subarray(0, length);
}

export function publishedBytes(root, name) {
  const bytes = fs.readFileSync(path.join(root, name));
  if (!bytes.length) fail('Empty release asset: ' + name);
  const kind = extension(name);
  if (TEXT.has(kind)) {
    if (bytes.includes(0)) fail(name + ' contains a null byte.');
    new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    return toLf(bytes, name);
  }
  if (BINARY.has(kind)) return bytes;
  return fail(`${name} has a file type this script does not know. Add it to TEXT or BINARY, or remove the file.`);
}

function readBuild() {
  const source = fs.readFileSync(path.join(dist, 'core/workspace.js'), 'utf8');
  const found = source.match(/^export const BUILD = '(dnase-web-(\d{8})\.\d+)';/m);
  if (!found) fail('core/workspace.js does not state BUILD.');
  if (found[2] !== RELEASE_DATE.replaceAll('-', '')) fail(`BUILD ${found[1]} does not carry the release date ${RELEASE_DATE}.`);
  return found[1];
}

// What the manifest may say about measurements. `before` is the manifest already in the site folder.
// Returns {} when there is nothing to carry. Stops the build when figures have no known origin,
// or when they claim to come from the build that is being released without having been made on it.
export function earlierMeasurements(before, buildId) {
  const labelled = before[EARLIER_KEY];
  let origin, figures;
  if (labelled !== undefined) {
    if (before.measurements !== undefined) fail(`release.json in the site folder has both "measurements" and "${EARLIER_KEY}". Keep one.`);
    origin = { fromBuild: labelled?.fromBuild, fromManifestDated: labelled?.fromManifestDated };
    figures = labelled?.figures;
  } else if (before.measurements !== undefined) {
    // The unlabelled block as build 20261216.1 published it, and as round 2 of this release carried it over.
    if (before.build !== EARLIER_ORIGIN.fromBuild && before.build !== buildId) {
      fail(`release.json in the site folder has a "measurements" block from build ${before.build}, and this script does not know where those figures were measured. Remove the block, or record it under "${EARLIER_KEY}" with fromBuild and fromManifestDated.`);
    }
    origin = EARLIER_ORIGIN;
    figures = before.measurements;
  } else return {};
  if (!/^dnase-web-\d{8}\.\d+$/.test(origin.fromBuild || '') || !/^\d{4}-\d{2}-\d{2}$/.test(origin.fromManifestDated || '')) {
    fail(`"${EARLIER_KEY}" in release.json must state fromBuild and fromManifestDated.`);
  }
  if (origin.fromBuild === buildId) fail(`"${EARLIER_KEY}" names ${buildId}, the build being released. Figures measured on this build are not earlier figures.`);
  if (!figures || typeof figures !== 'object' || Array.isArray(figures)) fail(`"${EARLIER_KEY}" in release.json has no figures.`);
  return {
    [EARLIER_KEY]: {
      fromBuild: origin.fromBuild,
      fromManifestDated: origin.fromManifestDated,
      repeatedOnThisBuild: false,
      note: `These figures were published with build ${origin.fromBuild}, in the manifest dated ${origin.fromManifestDated}. ` +
        `They have not been repeated on build ${buildId}, whose file reading and workspace export code is different. ` +
        'They are not a measurement of this release.',
      figures,
    },
  };
}

function build(stage) {
  const buildId = readBuild();
  const files = {};
  for (const name of ASSETS) {
    const bytes = publishedBytes(dist, name);
    const target = path.join(stage, name);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, bytes, { flag: 'wx' });
    files[name] = { sha256: sha256(bytes), bytes: bytes.length };
  }
  fs.writeFileSync(path.join(stage, HOSTING), JSON.stringify(VERCEL, null, 2) + '\n', { flag: 'wx' });

  // Facts that this script does not compute are carried over from the manifest already in the site folder.
  const before = fs.existsSync(path.join(dist, MANIFEST)) ? JSON.parse(fs.readFileSync(path.join(dist, MANIFEST), 'utf8')) : {};
  const keep = key => before[key] === undefined ? {} : { [key]: before[key] };
  const manifest = {
    name: 'DNAse',
    edition: 'Hosted web',
    siteVersion: SITE_VERSION,
    build: buildId,
    date: RELEASE_DATE,
    site: SITE + '/',
    guide: SITE + '/guide',
    pages: PAGES,
    ...keep('format'),
    ...keep('readsWorkspace'),
    ...keep('standalone'),
    ...keep('usage'),
    ...keep('storage'),
    ...keep('integrity'),
    inputCeiling: {
      bytes: Number.MAX_SAFE_INTEGER,
      records: null,
      recordIndexBudget: 256 * 1024 * 1024,
      note: 'The byte count describes addressing precision. Record capacity depends on header sizes and the estimated index budget. Browser, time, memory and disk limits may be much lower. Workspace headers also need space.',
      scope: 'Sequence workbench only. The file tools are independent.',
    },
    ...earlierMeasurements(before, buildId),
    digestAlgorithm: 'SHA-256',
    scope: 'SHA-256 and size in bytes of every file of the site as published, with LF line endings in text files. ' +
      'This manifest and the hosting configuration (vercel.json) are not listed. Checksums cannot establish authorship.',
    fileCount: Object.keys(files).length,
    files,
  };
  const text = JSON.stringify(manifest, null, 2) + '\n';
  fs.writeFileSync(path.join(stage, MANIFEST), text, { flag: 'wx' });
  return { buildId, count: Object.keys(files).length };
}

// Re-read from disk. Never replace an output directory containing unexpected
// files, unrecognized metadata, links or a previously generated file that was edited.
function verify(folder, againstSource) {
  const onDisk = inventory(folder, true);
  const manifest = JSON.parse(fs.readFileSync(path.join(folder, MANIFEST), 'utf8'));
  if (manifest.name !== 'DNAse' || manifest.edition !== 'Hosted web' || manifest.site !== SITE + '/' ||
      manifest.digestAlgorithm !== 'SHA-256') fail('Unrecognized release manifest.');
  if (againstSource && (manifest.siteVersion !== SITE_VERSION || manifest.date !== RELEASE_DATE || manifest.build !== readBuild())) {
    fail('release.json does not state this release.');
  }
  const listed = Object.keys(manifest.files);
  const expected = [...listed, MANIFEST, HOSTING].sort();
  const extra = onDisk.filter(name => !expected.includes(name));
  const missing = expected.filter(name => !onDisk.includes(name));
  if (extra.length) fail('Files in the release copy that the manifest does not list: ' + extra.join(', '));
  if (missing.length) fail('Files the manifest lists that are not in the release copy: ' + missing.join(', '));
  if (manifest.measurements !== undefined) fail('release.json has a "measurements" key. Figures from an earlier build belong under "' + EARLIER_KEY + '".');
  const earlier = manifest[EARLIER_KEY];
  if (earlier !== undefined && (earlier.repeatedOnThisBuild !== false || earlier.fromBuild === manifest.build || !earlier.note.includes(manifest.build) || !earlier.note.includes(earlier.fromBuild))) {
    fail('"' + EARLIER_KEY + '" in release.json does not state where its figures came from.');
  }
  if (manifest.fileCount !== listed.length || listed.length !== ASSETS.length) fail('fileCount does not match the list of files.');
  const problems = [];
  for (const name of ASSETS) {
    const bytes = fs.readFileSync(path.join(folder, name));
    const entry = manifest.files[name];
    if (sha256(bytes) !== entry.sha256) problems.push(`${name}: SHA-256 differs`);
    if (bytes.length !== entry.bytes) problems.push(`${name}: size is ${bytes.length}, listed ${entry.bytes}`);
    if (TEXT.has(extension(name)) && bytes.includes(13)) problems.push(`${name}: carriage return in a text file`);
    if (againstSource && !bytes.equals(publishedBytes(dist, name))) problems.push(`${name}: differs from the site folder`);
  }
  if (problems.length) fail('Verification failed:\n  ' + problems.join('\n  '));
  const hosting = JSON.parse(fs.readFileSync(path.join(folder, HOSTING), 'utf8'));
  if (JSON.stringify(hosting) !== JSON.stringify(VERCEL)) fail('vercel.json in the release copy is not what this script writes.');
  return listed.length;
}

function nested(parent, child) {
  const rel = path.relative(parent, child);
  return !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep);
}

function release(check) {
  if (nested(out, dist) || nested(dist, out)) fail('The release folder and the site folder must be separate folders.');
  if (path.basename(out) !== 'site') fail(`The release folder must be named "site": ${out}`);
  const sourceFiles = inventory(dist);
  if (check && !sourceFiles.includes(MANIFEST)) fail('Missing release.json. Run scripts/make-release.mjs first.');
  const exists = ensureRealPath(out, true);
  if (exists && fs.readdirSync(out).length) verify(out, false);
  const parent = path.dirname(out);
  fs.mkdirSync(parent, { recursive: true });
  ensureRealPath(parent);
  const temporary = fs.mkdtempSync(path.join(parent, '.dnase-build-'));
  const stage = path.join(temporary, 'next');
  const previous = path.join(temporary, 'previous');
  const original = path.join(dist, MANIFEST);
  // Only a directory created by this invocation can be recursively removed.
  // If rollback fails, leave the previous release intact for manual recovery.
  let keepBackup = false;
  try {
    fs.mkdirSync(stage);
    const made = build(stage);
    inventory(dist);
    const checked = verify(stage, true);
    const expected = fs.readFileSync(path.join(stage, MANIFEST));
    const matches = sourceFiles.includes(MANIFEST) && publishedBytes(dist, MANIFEST).equals(expected);
    if (check && !matches) fail('Stale release.json. Run scripts/make-release.mjs and review the changes.');
    if (exists) {
      ensureRealPath(out);
      if (fs.readdirSync(out).length) verify(out, false);
      fs.renameSync(out, previous);
      keepBackup = true;
    }
    try {
      fs.renameSync(stage, out);
      if (!matches && !check) {
        const scratch = path.join(dist, '.manifest-' + crypto.randomUUID());
        fs.writeFileSync(scratch, expected, { flag: 'wx' });
        try { fs.renameSync(scratch, original); }
        finally { fs.rmSync(scratch, { force: true }); }
      }
    } catch (error) {
      if (!fs.existsSync(stage)) fs.renameSync(out, stage);
      if (exists) fs.renameSync(previous, out);
      keepBackup = false;
      throw error;
    }
    keepBackup = false;
    return { ...made, checked };
  } finally {
    if (!keepBackup) {
      ensureRealPath(temporary);
      fs.rmSync(temporary, { recursive: true });
    }
  }
}

// Builds only when started as a script, not when a test imports it. Both paths are compared as real paths: Node
// names this module by its real path, so a start through a symbolic link or a Windows junction would otherwise
// not match, and the run would end with exit code 0 having built and checked nothing.
function startedAsScript() {
  try {
    return !!process.argv[1] && fs.realpathSync(path.resolve(process.argv[1])) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (startedAsScript()) {
  try {
    const check = process.argv[2] === '--check';
    if (process.argv.length > (check ? 3 : 2)) fail('Usage: node scripts/make-release.mjs [--check]');
    const made = release(check);
    console.log(`Release ${SITE_VERSION}, build ${made.buildId}, ${RELEASE_DATE}`);
    console.log(`${made.count} files copied to ${out}`);
    console.log(`${made.checked} SHA-256 values and sizes verified. Source manifest ${check ? 'checked' : 'current'}.`);
  } catch (error) {
    console.error('RELEASE FAILED: ' + (error instanceof ReleaseError ? error.message : error.stack));
    process.exit(1);
  }
}
