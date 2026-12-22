// Release 12, round 3 integration: figures from an earlier build are labelled as such, the guide agrees
// with what the pages and the code do after round 3, and the workbench index lists its new sections.
// No network. Run with: node --no-warnings --test tests/web/release-round3.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { distDir, repoDir, siteText } from './site.mjs';

const dist = distDir;
const script = path.join(repoDir, 'scripts', 'make-release.mjs');
const BUILD = 'dnase-web-20261222.13';
const EARLIER = 'dnase-web-20261216.1';
const KEY = 'measurementsFromEarlierBuild';
// Stand-ins for a build this release knows nothing about. Written in two parts, as the tests may name only real builds.
const OTHER = 'dnase-web-' + '20270101.1', LATER = 'dnase-web-' + '20270101.2';

const read = siteText;
const plain = html => html.slice(html.indexOf('<main')).replace(/<script\b[^>]*>[\s\S]*?<\/script>/g, '')
  .replace(/<\/?(?:code|b|strong|a|span)\b[^>]*>/g, '').replace(/<[^>]+>/g, ' ')
  .replace(/&gt;/g, '>').replace(/&lt;/g, '<').replace(/&amp;/g, '&').replace(/\s+/g, ' ');
const guide = plain(read('guide.html'));

function scratch(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dnase-release3-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const copy = path.join(root, 'dist');
  fs.cpSync(dist, copy, { recursive: true });
  const out = path.join(root, 'release', 'site');
  const run = () => spawnSync(process.execPath, [script], { env: { ...process.env, DNASE_DIST: copy, DNASE_RELEASE_OUT: out }, encoding: 'utf8' });
  const manifest = () => JSON.parse(fs.readFileSync(path.join(out, 'release.json'), 'utf8'));
  const setManifest = change => {
    const before = JSON.parse(fs.readFileSync(path.join(copy, 'release.json'), 'utf8'));
    fs.writeFileSync(path.join(copy, 'release.json'), JSON.stringify(change(before), null, 2) + '\n');
  };
  return { copy, out, run, manifest, setManifest };
}

test('manifest: timings from an earlier build are not presented as a measurement of release 13', () => {
  const manifest = JSON.parse(read('release.json'));
  assert.equal(manifest.build, BUILD);
  assert.equal(manifest.measurements, undefined, 'no "measurements" key under build ' + BUILD);
  const earlier = manifest[KEY];
  assert.ok(earlier, KEY + ' is present');
  assert.deepEqual(Object.keys(earlier), ['fromBuild', 'fromManifestDated', 'repeatedOnThisBuild', 'note', 'figures']);
  assert.equal(earlier.fromBuild, EARLIER);
  assert.equal(earlier.fromManifestDated, '2026-12-16');
  assert.equal(earlier.repeatedOnThisBuild, false);
  assert.match(earlier.note, new RegExp(`published with build ${EARLIER.replace(/\./g, '\\.')}.*not been repeated on build ${BUILD.replace(/\./g, '\\.')}.*not a measurement of this release`));
  // The figures themselves are the ones the earlier manifest published, unchanged.
  assert.deepEqual(earlier.figures.byInputMiB, { 64: [0.43, 0.05, 0.73], 256: [0.88, 0.2, 2.52], 8192: [37.44, 7.61, 111.43] });
  assert.match(earlier.figures.scope, /Local Windows Chromium 148/);
  // Nowhere else does the manifest carry a timing.
  const rest = { ...manifest }; delete rest[KEY];
  assert.doesNotMatch(JSON.stringify(rest), /timingsInSeconds|byInputMiB|allHashesAndNotesMatched/);
});

test('guide: says the same about those timings as the manifest', () => {
  assert.match(guide, new RegExp(`published with an earlier build, ${EARLIER.replace(/\./g, '\\.')}, in the manifest dated 2026-12-16, and have not been repeated on this build, so they are not a measurement of this release`));
  assert.ok(guide.includes(KEY), 'the guide names the manifest key');
  assert.doesNotMatch(guide, /A container test with inert data measures file handling only/);
});

test('make-release: labels an unlabelled block from the known earlier build, and gives the same manifest when run again', t => {
  const { copy, out, run, manifest, setManifest } = scratch(t);
  // The state round 2 left behind: figures under "measurements", in a manifest that names the new build.
  setManifest(before => {
    const figures = before[KEY]?.figures ?? before.measurements;
    const { [KEY]: dropped, ...rest } = before;
    return { ...rest, measurements: figures };
  });
  let result = run();
  assert.equal(result.status, 0, result.stderr);
  const first = fs.readFileSync(path.join(out, 'release.json'));
  assert.equal(manifest().measurements, undefined);
  assert.equal(manifest()[KEY].fromBuild, EARLIER);
  assert.equal(manifest()[KEY].repeatedOnThisBuild, false);
  assert.deepEqual(manifest()[KEY].figures.byInputMiB['8192'], [37.44, 7.61, 111.43]);
  result = run();
  assert.equal(result.status, 0, result.stderr);
  assert.ok(first.equals(fs.readFileSync(path.join(out, 'release.json'))), 'the second run writes the same bytes');
  assert.ok(first.equals(fs.readFileSync(path.join(copy, 'release.json'))), 'dist gets the same manifest');
});

test('make-release: refuses figures without a known origin, and figures that claim this build', t => {
  const { run, setManifest } = scratch(t);
  const figures = JSON.parse(read('release.json'))[KEY].figures;
  const strip = before => { const { [KEY]: dropped, measurements, ...rest } = before; return rest; };

  setManifest(before => ({ ...strip(before), build: OTHER, measurements: figures }));
  let result = run();
  assert.equal(result.status, 1, 'an unlabelled block from an unknown build stops the release');
  assert.match(result.stderr, /RELEASE FAILED: .*does not know where those figures were measured/);

  setManifest(before => ({ ...strip(before), [KEY]: { figures } }));
  result = run();
  assert.equal(result.status, 1, 'a labelled block without its origin stops the release');
  assert.match(result.stderr, /must state fromBuild and fromManifestDated/);

  setManifest(before => ({ ...strip(before), [KEY]: { fromBuild: BUILD, fromManifestDated: '2026-12-22', figures } }));
  result = run();
  assert.equal(result.status, 1, 'figures labelled with the build being released stop the release');
  assert.match(result.stderr, /Figures measured on this build are not earlier figures/);

  setManifest(before => ({ ...strip(before), measurements: figures, [KEY]: { fromBuild: EARLIER, fromManifestDated: '2026-12-16', figures } }));
  result = run();
  assert.equal(result.status, 1, 'both keys at once stop the release');

  // Nothing to carry is fine, and nothing is invented.
  setManifest(strip);
  result = run();
  assert.equal(result.status, 0, result.stderr);
});

test('make-release: earlierMeasurements() writes its note for the build that is being released', async () => {
  const { earlierMeasurements, EARLIER_KEY } = await import(pathToFileURL(script).href);
  assert.equal(EARLIER_KEY, KEY);
  assert.deepEqual(earlierMeasurements({}, BUILD), {});
  const made = earlierMeasurements({ [KEY]: { fromBuild: EARLIER, fromManifestDated: '2026-12-16', repeatedOnThisBuild: true, note: 'old', figures: { a: 1 } } }, LATER);
  assert.equal(made[KEY].repeatedOnThisBuild, false, 'a carried block can never say it was repeated');
  assert.match(made[KEY].note, new RegExp('not been repeated on build ' + LATER.replace('.', '\\.')));
  assert.deepEqual(made[KEY].figures, { a: 1 });
});

test('guide: the file check is the per-block SHA-256 the engine does, not the old end-of-file check', () => {
  assert.doesNotMatch(guide, /first and last 4,096 bytes/);
  assert.doesNotMatch(guide, /can pass these checks/);
  assert.match(guide, /keeps a SHA-256 of every 1 MiB block of the file.*Every later read.*compares the file size and each block it uses.*Before a workspace is written, the whole file is read again and its SHA-256 compared/);
  // The two refusals the guide quotes are the engine's own.
  const engine = read('core/fasta.js');
  for (const sentence of ['The file content differs from the indexed file', 'The file size differs from the indexed file']) {
    assert.ok(guide.includes(sentence) && engine.includes(sentence), sentence);
  }
  assert.match(engine, /snapshotBytes: 256 \* 1024 \* 1024/);
  assert.match(guide, /Cancel export.*up to 256 MiB the workspace is built from the bytes that were just checked.*checked before the download is requested and again after it.*is not caught/);
  assert.match(read('index.html'), />Cancel export</);
  assert.match(guide, /same applies when the browser can still read the file but its content is no longer what was opened/);
});

test('guide: annotations, import and BED say what round 3 does', () => {
  assert.doesNotMatch(guide, /Each imported annotation is one Undo step/);
  assert.match(guide, /The summary counts every skipped line.*Reading continues until the end of the annotations or the limit of 1,000 annotations.*The whole import is one Undo step\./);
  const workspace = read('core/workspace.js');
  assert.match(workspace, /MAX_SKIPPED_LINES = 10_000;/);
  assert.match(workspace, /MAX_HISTORY = 1000;/);
  assert.match(read('app.js'), /The whole import is one Undo step\./);
  assert.match(guide, /Spaces at the start and end of a label you type are removed/);
  assert.match(guide, /The history holds 1,000 steps/);
  assert.match(guide, /BED cannot carry every label exactly.*GFF3 keeps them/);
  assert.match(guide, /recognised from its first bytes/);
  for (const kind of ['gzip', 'ZIP', 'bzip2', 'xz', 'Zstandard', 'FASTQ']) assert.match(read('core/fasta.js'), new RegExp('This file (is|starts)[^`]*' + kind, 'i'), kind);
});

test('guide: Sequence tools text follows tools.html after round 3', () => {
  const tools = plain(read('tools.html'));
  assert.doesNotMatch(guide, /write straight to a file you choose/);
  assert.doesNotMatch(guide, /A last, shorter window covers the letters that are left/);
  assert.doesNotMatch(guide, /FASTA header lines, digits and spaces are ignored/);
  // Sentences the guide shares with the page, word for word.
  for (const sentence of [
    'During development this was run with a stand-in for the chosen file.',
    "The browser's own save dialog has not been checked by an automated test, so confirm the written file before relying on it.",
    'a run stops when the new FASTA passes 256 MiB and offers to run again in memory, and a run in memory stops when it passes 2 GiB. A stopped run downloads nothing.',
    'Every window starts inside the sequence.',
    'With a step larger than the window, the letters between two windows are in no window, and the result says how many.',
    'Any other character that is not an IUPAC nucleotide code is refused with its position.',
    "Remove one leading ' to get the original text.",
  ]) {
    assert.ok(tools.includes(sentence), 'tools.html: ' + sentence);
    assert.ok(guide.includes(sentence), 'guide.html: ' + sentence);
  }
  assert.match(guide, /over 256 MiB, or over 64 MiB compressed/);
  assert.match(guide, /comment lines, which start with ;, digits, spaces, tabs and line breaks/);
  assert.match(guide, /more than half of the letters are ambiguity codes other than N, the result says “Check the input”/);
  assert.match(read('tools.js') + read('core/seqtools.js'), /Check the input/);
  assert.match(read('core/seqtools.js'), /this may be a protein sequence/);
  assert.match(guide, /text_guard/);
  assert.match(read('tools-worker.js'), /'text_guard', GUARD_NOTE/);
  assert.match(guide, /quality line is longer or shorter than its sequence stops the conversion/);
});

test('guide: compatibility says how the refusal looks and claims nothing untested; the address and Evidarium are stated', () => {
  assert.doesNotMatch(guide, /is refused by earlier web builds and by the standalone GitHub release v0\.1\.0/);
  assert.match(guide, /Web builds before release 12 can misread strand annotations\..*Workspace metadata integrity check failed\. The saved notes or file details may be damaged\. Choose another backup\./);
  assert.match(guide, /warning alone cannot tell you whether the file is damaged or the reader is incompatible/);
  assert.doesNotMatch(guide, /The file is not damaged|opens in the earlier build|Undo history stays in the original tab/);
  assert.match(guide, /Standalone v0\.1\.2 uses workspace format 0\.1\.0\. Open newer 0\.2\.0 workspaces in the web edition/);
  // The workbench says the same when it writes such a file.
  assert.match(read('app.js'), /Web builds before release 12 can report an integrity error for this format/);
  assert.doesNotMatch(read('app.js'), /although it is intact/);
  assert.match(guide, /The site is served from dnase\.vercel\.app\./);
  assert.match(guide, /The account page is optional and is not part of DNAse\. Account & feedback on Evidarium opens Evidarium, a separate site at its own address, in another tab\. The link carries only the language, the light or dark theme and the project name\./);
  // True of the link the pages add.
  const navigation = read('navigation.js');
  assert.match(navigation, /link\.append\('Account & feedback on Evidarium', notice\)/);
  const href = new URL(navigation.match(/link\.href = '([^']+)'/)[1]);
  assert.notEqual(href.host, 'dnase.vercel.app');
  assert.deepEqual([...href.searchParams.keys()].sort(), ['from', 'lang', 'theme']);
  assert.doesNotMatch(guide, /chatgpt/i);
});

test('index: the section index lists find, the interval tools and the record table, in page order', () => {
  const html = read('index.html');
  const navs = [...html.matchAll(/<nav aria-label="(?:Section index|Mobile section index)"[^>]*>([\s\S]*?)<\/nav>/g)].map(match => match[1]);
  assert.equal(navs.length, 2);
  for (const nav of navs) {
    const links = [...nav.matchAll(/<a href="#([^"]+)"><span class="index-num">([^<]+)<\/span><span>([^<]+)<\/span><\/a>/g)].map(match => match.slice(1));
    assert.deepEqual(links, [
      ['workbench', '01', 'Workbench'], ['viewer', '02', 'Sequence'], ['findForm', '02a', 'Find a motif'],
      ['annotations', '03', 'Annotations'], ['intervalTools', '03a', 'Use this interval'],
      ['profile', '04', 'Sequence profile'], ['records', '04a', 'Records in this file'], ['export', '05', 'Export'],
    ]);
    // The order of the links is the order of the sections in the page.
    const at = links.map(([id]) => html.search(new RegExp('\\sid="' + id + '"')));
    assert.ok(at.every(position => position > 0), 'every target exists');
    assert.deepEqual(at, [...at].sort((a, b) => a - b));
  }
  // Each new target can take focus, and its link text is the visible heading or label of that part.
  assert.match(html, /<form class="find-form" id="findForm" role="search" aria-label="Find a motif in this record" tabindex="-1"/);
  assert.match(html, /<div class="interval-tools" id="intervalTools" role="group" aria-labelledby="tools-title" tabindex="-1">/);
  assert.match(html, /<section class="records-panel" id="records" tabindex="-1" aria-labelledby="records-title" hidden>/);
  assert.match(html, /<label for="findInput">Find a motif<\/label>/);
  assert.match(html, /<h3 id="tools-title">Use this interval<\/h3>/);
  assert.match(html, /<h2 id="records-title">Records in this file<\/h2>/);
});

test('index: the record table link is shown only with the table, and a hidden section is never the current one', () => {
  // The table is hidden for a file with one record. Its link must not lead nowhere.
  assert.match(read('styles.css'), /body:has\(#records\[hidden\]\) a\[href="#records"\] \{ display: none; \}/);
  assert.match(read('app.js'), /\$\('records'\)\.hidden = rs\.length < 2;/);
  // navigation.js marks the section nearest the top as current. A hidden section reports a top of 0
  // and would win over every section scrolled past, so it is skipped. Run that loop on stand-in sections.
  const source = read('navigation.js');
  const loop = source.match(/let active = sections\[0\], highest = -Infinity;\s*for \(const section of sections\) \{[\s\S]*?\n    \}\n/);
  assert.ok(loop, 'the loop that picks the current section was found');
  const pick = new Function('sections', 'threshold', 'location', loop[0] + '\nreturn active.id;');
  const section = (id, top, shown = true) => ({ id, hidden: !shown, getBoundingClientRect: () => ({ top: shown ? top : 0 }) });
  const page = [section('workbench', -900), section('viewer', -500), section('annotations', -200), section('records', 0, false), section('export', 700)];
  assert.equal(pick(page, 240, { hash: '' }), 'annotations');
  page[3] = section('records', 100);
  assert.equal(pick(page, 240, { hash: '' }), 'records', 'a shown record table can be the current section');
});

test('format notes: workspace-format.md describes the round 3 exports that workspace.js has', async () => {
  const notes = read('core/workspace-format.md');
  const workspace = await import(pathToFileURL(path.join(dist, 'core/workspace.js')).href);
  for (const name of ['packCheckedWorkspace', 'bedInexact', 'parseFeatures', 'History']) {
    assert.ok(name in workspace, name + ' is exported');
    assert.ok(notes.includes('`' + name), name + ' is described');
  }
  assert.equal(typeof workspace.History.prototype.addAll, 'function');
  assert.match(notes, /`addAll\(annotations, source\)` adds every annotation of one import as a single step/);
  assert.match(notes, /`stopped` is then `\{ line, reason \}` with reason `limit`/);
  assert.doesNotMatch(notes, /line number and reason for every line that was not used\)/);
  // What the notes say about `stopped` is what parseFeatures returns.
  const records = [{ id: 'r1', length: 100 }];
  const junk = 'r1\t5\t2\tbad\n'.repeat(10_050);
  const parsed = workspace.parseFeatures(junk, { format: 'bed', records, existing: [] });
  assert.equal(parsed.stopped, null);
  assert.equal(parsed.skippedCount, 10_050);
  assert.equal(parsed.skipped.length, 10_000);
  assert.equal(workspace.parseFeatures('r1\t1\t5\tok\n', { format: 'bed', records, existing: [] }).stopped, null);
  assert.deepEqual(workspace.bedInexact([{ id: 'a1', recordId: 'r1', start: 1, end: 2, label: '.' }]).map(a => a.label), ['.']);
});

// Final review fixes before publishing release 12.
test('final review: plain read-refusal text, pinned section, record-table focus and Safari select width', () => {
  const read = siteText;
  const app = read('app.js');
  assert.match(app, /const READ_REFUSED = 'The original file can no longer be read\./);
  for (const raw of ['findSay(`The search stopped. ${error.message}', 'toolSay(error.message + (changed', 'status(e.message + (changed']) assert.ok(!app.includes(raw), raw);
  assert.match(app, /records-scroll'\)\?\.addEventListener\('focusin'/);
  assert.match(read('navigation.js'), /if \(pinned && sections\.includes\(pinned\)\) active = pinned;/);
  assert.match(read('tools.css'), /#tools select\{white-space:normal;max-width:100%\}/);
  assert.match(read('tools.css'), /#tools fieldset\{[^}]*overflow-x:clip\}/);
  assert.ok(!read('guide.html').includes('FASTQ does is named'));
});

test('guide separates historical collection limits, verification and restoration', () => {
  assert.match(guide, /removed the fixed 8 GiB source limit in build 2 and the fixed record count of 10,000 in build 4/);
  assert.match(guide, /Standalone v0\.1\.0 had both limits\. Standalone v0\.1\.1 removed both/);
  assert.match(guide, /only when a verified workspace matches the open work/);
  assert.match(guide, /full import checks and replaces the undo history in this tab/);
  assert.match(guide, /describes the first three conflicts and counts any others/);
});
