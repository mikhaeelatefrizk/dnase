// Release 13 integration: the new address, one navigation on every page, one new-tab pattern,
// links that resolve, no leftover files, one build string, and a manifest that matches the files.
// No network. Run with: node --no-warnings --test tests/web/release-integration.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { distDir, repoDir, siteBytes, siteText } from './site.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const dist = distDir;
const script = path.join(repoDir, 'scripts', 'make-release.mjs');
const SITE = 'https://dnase.vercel.app';
const BUILD = 'dnase-web-20261222.13';
const PAGES = { 'index.html': '/', 'tools.html': '/tools', 'files.html': '/files', 'guide.html': '/guide' };
const TEXT = /\.(html|css|js|mjs|json|md|txt|xml|svg|fasta)$/;

const read = siteText;
const lf = bytes => Buffer.from(bytes.toString('latin1').replace(/\r\n/g, '\n'), 'latin1');
const sha256 = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
function listFiles(root, folder = '') {
  const found = [];
  for (const entry of fs.readdirSync(path.join(root, folder), { withFileTypes: true })) {
    const relative = folder ? folder + '/' + entry.name : entry.name;
    if (entry.isDirectory()) found.push(...listFiles(root, relative)); else found.push(relative);
  }
  return found.sort();
}
const all = listFiles(dist);
const attribute = (tag, name) => (tag.match(new RegExp('\\s' + name + '="([^"]*)"')) || [])[1];
// Every <a>: its attributes, its inner HTML, and its text without the decorative, aria-hidden parts.
function anchors(html) {
  return [...html.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/g)].map(([whole, attributes, inner]) => ({
    whole, attributes, inner,
    href: attribute(whole, 'href'),
    name: inner.replace(/<span aria-hidden="true">[^<]*<\/span>/g, '').replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim(),
  }));
}
const ids = html => new Set([...html.matchAll(/\sid="([^"]+)"/g)].map(match => match[1]));
const withoutScripts = html => html.replace(/<script\b[^>]*>[\s\S]*?<\/script>/g, '');

test('address: nothing under dist names the old host', () => {
  for (const name of all.filter(name => TEXT.test(name))) {
    assert.doesNotMatch(read(name), /dnase\.mikhaeelatef\.chatgpt\.site/, name);
    assert.doesNotMatch(read(name), /manus/i, name);
  }
});

test('address: canonical link, og:url and JSON-LD of every page use the new host and a clean path', () => {
  for (const [page, route] of Object.entries(PAGES)) {
    const html = read(page);
    const url = SITE + route;
    assert.equal(attribute(html.match(/<link rel="canonical"[^>]*>/)[0], 'href'), url, page);
    assert.equal(attribute(html.match(/<meta property="og:url"[^>]*>/)[0], 'content'), url, page);
    const data = JSON.parse(html.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/)[1]);
    assert.equal(data.url, url, page);
    if (data.isPartOf) assert.equal(data.isPartOf.url, SITE + '/', page);
    for (const found of html.matchAll(/https:\/\/dnase\.vercel\.app[^"'<\s]*/g)) {
      assert.match(found[0], /^https:\/\/dnase\.vercel\.app\/(tools|files|guide)?$/, page + ': not a clean address: ' + found[0]);
    }
  }
});

test('address: sitemap and robots list the four clean addresses on the new host', () => {
  const locations = [...read('sitemap.xml').matchAll(/<loc>([^<]+)<\/loc>/g)].map(match => match[1]);
  assert.deepEqual(locations.sort(), Object.values(PAGES).map(route => SITE + route).sort());
  assert.match(read('robots.txt'), /^Sitemap: https:\/\/dnase\.vercel\.app\/sitemap\.xml$/m);
});

const NAMES = ['Sequence workbench', 'Sequence tools', 'Large files', 'Guide', 'Standalone source'];
const TARGETS = ['index.html', 'tools.html', 'files.html', 'guide.html', 'https://github.com/mikhaeelatefrizk/dnase'];
const TOP = { 'index.html': '#workbench', 'tools.html': '#tools', 'files.html': '#files', 'guide.html': '#guide' };
const NOTICE = '<span class="sr-only"> (opens in a new tab)</span>';

test('navigation: every page has the same project links, same names, same order, in the page and in the mobile index', () => {
  for (const page of Object.keys(PAGES)) {
    const html = read(page);
    const blocks = [
      html.match(/<nav aria-label="Project links">([\s\S]*?)<\/nav>/),
      html.match(/<div class="index-foot">([\s\S]*?)<\/div>/),
    ];
    for (const [index, block] of blocks.entries()) {
      const where = page + (index ? ' mobile index' : ' project links');
      assert.ok(block, where + ' is missing');
      const links = anchors(block[1]);
      assert.deepEqual(links.map(link => link.name.replace(' (opens in a new tab)', '')), NAMES, where);
      links.forEach((link, position) => {
        const target = TARGETS[position];
        const current = target === page;
        assert.equal(/aria-current="page"/.test(link.attributes), current, where + ': only the page being read is marked: ' + link.name);
        if (current) assert.equal(link.href, TOP[page], where + ': the current page links to its own top');
        else if (target === 'index.html') assert.equal(link.href, './#workbench', where);
        else if (target.startsWith('https:')) assert.equal(link.href, target, where);
        else assert.equal(link.href, './' + target, where);
      });
      assert.match(links[4].attributes, /target="_blank"/, where + ': the source repository opens in a new tab');
    }
    // Same links in both places, including how they open.
    assert.equal(blocks[0][1].replace(/\s+/g, ' ').trim(), blocks[1][1].replace(/\s+/g, ' ').trim(), page + ': the two link rows are the same');
  }
});

test('navigation: links that open a new tab use one pattern on every page', () => {
  for (const page of Object.keys(PAGES)) {
    const links = anchors(withoutScripts(read(page)));
    const blank = links.filter(link => /target="_blank"/.test(link.attributes));
    assert.ok(blank.length >= 1, page);
    for (const link of blank) {
      assert.match(link.attributes, /rel="noopener noreferrer"/, page + ': ' + link.whole);
      assert.equal(link.inner.split(NOTICE).length, 2, page + ': the notice is written once, as text for screen readers: ' + link.whole);
      assert.equal(attribute(link.whole, 'aria-label'), undefined, page + ': the name comes from the text, not from aria-label: ' + link.whole);
      assert.match(link.name, /\S \(opens in a new tab\)$/, page + ': ' + link.whole);
      assert.doesNotMatch(link.name, /[↗→]/, page + ': an arrow is decorative and hidden from the name: ' + link.whole);
    }
    for (const link of links) {
      if (link.inner.includes('↗')) assert.match(link.attributes, /target="_blank"/, page + ': an arrow promises a new tab: ' + link.whole);
      if (/^https?:/.test(link.href || '') && !/mikhaeelwahba\.vercel\.app/.test(link.href)) {
        assert.match(link.attributes, /target="_blank"/, page + ': a link to another site opens a new tab: ' + link.whole);
      }
      if (page !== 'index.html' && !/^https?:/.test(link.href || '')) {
        assert.doesNotMatch(link.attributes, /target="_blank"/, page + ': links inside the site stay in the tab: ' + link.whole);
      }
    }
    assert.match(read(page), /<link rel="stylesheet" href="\.\/portfolio\.css">/, page + ' loads the shared stylesheet');
  }
  // The class lives in the stylesheet that every page loads, and only there.
  assert.match(read('portfolio.css'), /\.sr-only \{[^}]*position: absolute;[^}]*clip-path: inset\(50%\);[^}]*\}/);
  for (const sheet of all.filter(name => name.endsWith('.css') && name !== 'portfolio.css')) assert.doesNotMatch(read(sheet), /\.sr-only\s*\{/, sheet);
  // The link that navigation.js adds follows the same pattern.
  const navigation = read('navigation.js');
  assert.match(navigation, /notice\.className = 'sr-only';\s*notice\.textContent = ' \(optional, opens in a new tab\)';/);
  assert.doesNotMatch(navigation, /link\.setAttribute\('aria-label', link\.textContent/);
});

test('links: every href, src and #anchor on every page resolves', () => {
  let local = 0, fragments = 0;
  for (const page of Object.keys(PAGES)) {
    const html = withoutScripts(read(page));
    const own = ids(html);
    const targets = [...read(page).matchAll(/<(?:a|link|script|img|source)\b[^>]*?\s(?:href|src)="([^"]*)"/g)].map(match => match[1]);
    assert.ok(targets.length > 10, page);
    for (const target of targets) {
      if (/^https:\/\//.test(target)) { assert.doesNotThrow(() => new URL(target), target); continue; }
      assert.doesNotMatch(target, /^(http:|\/\/|\/|data:|blob:|javascript:)/, page + ': ' + target);
      const [beforeHash, hash] = target.split('#');
      const file = beforeHash.split('?')[0];
      if (file === '') {
        assert.ok(hash && own.has(hash), page + ': no element with id "' + hash + '" for ' + target);
        fragments += 1;
        continue;
      }
      assert.match(file, /^\.\//, page + ': links inside the site are relative: ' + target);
      const resolved = file === './' ? 'index.html' : file.slice(2);
      assert.ok(all.includes(resolved), page + ': ' + target + ' points to a missing file');
      local += 1;
      if (hash !== undefined) {
        assert.ok(resolved.endsWith('.html'), page + ': ' + target);
        assert.ok(ids(withoutScripts(read(resolved))).has(hash), page + ': ' + target + ' points to a missing section');
        fragments += 1;
      }
    }
    // The section index and the skip link point at sections that can take focus.
    for (const match of html.matchAll(/<nav aria-label="(?:Section index|Mobile section index)"[^>]*>([\s\S]*?)<\/nav>/g)) {
      for (const link of anchors(match[1])) {
        assert.match(html, new RegExp('<[a-z0-9]+\\b[^>]*\\sid="' + link.href.slice(1) + '"[^>]*tabindex="-1"|<[a-z0-9]+\\b[^>]*tabindex="-1"[^>]*\\sid="' + link.href.slice(1) + '"'), page + ': ' + link.href + ' can take focus');
      }
    }
    assert.equal(own.size, [...html.matchAll(/\sid="([^"]+)"/g)].length, page + ': ids are unique');
  }
  assert.ok(local > 60 && fragments > 40, 'links were found: ' + local + ', ' + fragments);
});

test('links: the anchors other pages and older links rely on are still in the guide', () => {
  const guide = ids(read('guide.html'));
  for (const id of ['guide', 'example', 'limits', 'format', 'labels', 'results', 'privacy', 'learn']) assert.ok(guide.has(id), id);
});

// Files reached from the four pages through links, stylesheets, scripts, imports, workers and fetches.
function reachable() {
  const seen = new Set();
  const queue = [...Object.keys(PAGES)];
  const add = name => { if (all.includes(name) && !seen.has(name)) { seen.add(name); queue.push(name); } };
  for (const page of queue) seen.add(page);
  while (queue.length) {
    const name = queue.shift();
    if (!/\.(html|css|js)$/.test(name)) continue;
    const text = read(name);
    const folder = path.posix.dirname(name);
    const resolve = target => path.posix.normalize(path.posix.join(folder, target));
    const found = [];
    if (name.endsWith('.html')) for (const match of text.matchAll(/\s(?:href|src)="(\.\/[^"#?]+)/g)) found.push(match[1]);
    if (name.endsWith('.css')) for (const match of text.matchAll(/url\(["']?(\.\/[^"')]+)/g)) found.push(match[1]);
    if (name.endsWith('.js')) for (const match of text.matchAll(/['"`](\.\.?\/[A-Za-z0-9_.\/-]+)(['"`]|\$\{)/g)) {
      // './examples/${name}' reaches every file of that folder.
      if (match[2] === '${') for (const file of all) { if (file.startsWith(resolve(match[1]))) found.push('./' + path.posix.relative(folder, file)); }
      else found.push(match[1]);
    }
    for (const target of found) add(resolve(target));
  }
  return seen;
}

test('leftovers: every file under dist is used by a page, or is one of the three site files', () => {
  const used = reachable();
  const standing = ['robots.txt', 'sitemap.xml', 'release.json'];
  const unused = all.filter(name => !used.has(name) && !standing.includes(name));
  assert.deepEqual(unused, [], 'files nothing refers to');
  for (const gone of ['manus-routes.json', '.nojekyll', 'vercel.json']) assert.equal(fs.existsSync(path.join(dist, gone)), false, gone + ' does not belong in dist');
  assert.deepEqual(all.filter(name => path.posix.basename(name).startsWith('.')), []);
  // Documents and licence texts are linked from the guide, so a reader can reach them.
  const guide = read('guide.html');
  for (const name of all.filter(name => /\.md$|LICENSE\.txt$|OFL\.txt$/.test(name))) assert.ok(guide.includes('href="./' + name + '"'), name + ' is linked from the guide');
  assert.ok(used.has('release.json'), 'the manifest is linked from a page');
});

test('build: the build string is the same everywhere it is written', () => {
  assert.match(read('core/workspace.js'), new RegExp("^export const BUILD = '" + BUILD.replaceAll('.', '\\.') + "';", 'm'));
  // One earlier build may be named, and only where the timings it published are labelled as its own:
  // in the manifest block measurementsFromEarlierBuild (fromBuild and note) and in the guide sentence about it.
  const EARLIER = 'dnase-web-20261216.1';
  let seen = 0;
  const earlier = {};
  for (const name of all.filter(name => TEXT.test(name))) {
    for (const found of read(name).matchAll(/dnase-web-\d{8}\.\d+/g)) {
      if (found[0] === EARLIER) { earlier[name] = (earlier[name] || 0) + 1; continue; }
      assert.equal(found[0], BUILD, name);
      seen += 1;
    }
  }
  assert.deepEqual(earlier, { 'guide.html': 1, 'release.json': 2 });
  const { measurementsFromEarlierBuild, ...rest } = JSON.parse(read('release.json'));
  assert.ok(!JSON.stringify(rest).includes(EARLIER), 'outside that block the manifest names only this build');
  assert.match(read('guide.html'), /published with an earlier build, <code>dnase-web-20261216\.1<\/code>/);
  assert.ok(seen >= 4, 'workspace.js, workspace-format.md (twice) and release.json state it');
  assert.equal(JSON.parse(read('release.json')).build, BUILD);
  assert.ok(read('core/workspace-format.md').includes('applies to hosted build `' + BUILD + '`'));
  // Pages and reports take it from the one constant.
  for (const name of ['care.js', 'tools.js', 'tools-worker.js']) assert.ok(/import \{[^}]*\bBUILD\b[^}]*\} from '\.\/core\/workspace\.js'/.test(read(name)), name + ' imports BUILD');
  for (const name of fs.readdirSync(here).filter(name => name.endsWith('.mjs'))) {
    for (const found of fs.readFileSync(path.join(here, name), 'utf8').matchAll(/dnase-web-\d{8}\.\d+/g)) assert.ok(found[0] === BUILD || found[0] === EARLIER, 'tests/web/' + name + ' names ' + found[0]);
  }
});

test('manifest: release.json in dist states release 13 and the SHA-256 and size of every file with LF line endings', () => {
  const manifest = JSON.parse(read('release.json'));
  assert.deepEqual([manifest.siteVersion, manifest.build, manifest.date], [13, BUILD, '2026-12-22']);
  assert.deepEqual([manifest.site, manifest.guide], [SITE + '/', SITE + '/guide']);
  assert.deepEqual(Object.keys(manifest.pages), ['/', '/tools', '/files', '/guide']);
  for (const word of ['GenBank file inspection', 'pairwise comparison of two supplied sequences', 'Motif positions', 'clean-up and filtering', 'CpG', 'dinucleotide', 'molecular weight', 'GC skew in windows', 'protein FASTA']) {
    assert.ok(manifest.pages['/tools'].includes(word), 'Sequence tools description: ' + word);
  }
  assert.deepEqual(Object.keys(manifest.files), all.filter(name => name !== 'release.json'));
  assert.equal(manifest.fileCount, all.length - 1);
  for (const [name, entry] of Object.entries(manifest.files)) {
    const raw = fs.readFileSync(path.join(dist, name));
    const bytes = TEXT.test(name) ? lf(raw) : raw;
    assert.equal(entry.sha256, sha256(bytes), name + ' changed after release.json was written. Run make-release.mjs again.');
    assert.equal(entry.bytes, bytes.length, name);
  }
  // The example's fingerprint in the fixture is the fingerprint of the published bytes.
  assert.equal(JSON.parse(read('examples/atlas.expected.json')).sha256, manifest.files['examples/atlas.fasta'].sha256);
});

// make-release.mjs on a scratch copy, so the test never touches dist or the real release folder.
function scratch(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dnase-release-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const copy = path.join(root, 'dist');
  fs.cpSync(dist, copy, { recursive: true });
  const out = path.join(root, 'release', 'site');
  const run = () => spawnSync(process.execPath, [script], { env: { ...process.env, DNASE_DIST: copy, DNASE_RELEASE_OUT: out }, encoding: 'utf8' });
  return { copy, out, run };
}

test('make-release: writes LF text, untouched binaries, vercel.json and a manifest that verifies, and can be run again', t => {
  const { copy, out, run } = scratch(t);
  // A text file with CRLF and a stale manifest: both must be put right.
  const css = fs.readFileSync(path.join(copy, 'guide.css'), 'utf8').replace(/\r\n/g, '\n');
  fs.writeFileSync(path.join(copy, 'guide.css'), css.replace(/\n/g, '\r\n'));
  fs.writeFileSync(path.join(copy, 'release.json'), JSON.stringify({ build: 'old', format: '0.2.0', files: { 'app.js': 'stale' } }));
  for (const round of [1, 2]) {
    const result = run();
    assert.equal(result.status, 0, 'run ' + round + ': ' + result.stderr);
    assert.match(result.stdout, /SHA-256 values and sizes verified/);
  }
  const manifest = JSON.parse(fs.readFileSync(path.join(out, 'release.json'), 'utf8'));
  assert.deepEqual([manifest.siteVersion, manifest.build, manifest.date, manifest.format], [13, BUILD, '2026-12-22', '0.2.0']);
  assert.ok(fs.readFileSync(path.join(out, 'release.json')).equals(fs.readFileSync(path.join(copy, 'release.json'))), 'the same manifest is written to dist');
  const published = listFiles(out);
  assert.deepEqual(published, [...Object.keys(manifest.files), 'release.json', 'vercel.json'].sort());
  assert.equal(manifest.files['release.json'], undefined);
  for (const [name, entry] of Object.entries(manifest.files)) {
    const bytes = fs.readFileSync(path.join(out, name));
    assert.equal(sha256(bytes), entry.sha256, name);
    assert.equal(bytes.length, entry.bytes, name);
    if (TEXT.test(name)) assert.equal(bytes.includes(13), false, name + ' has LF line endings');
    else assert.ok(bytes.equals(fs.readFileSync(path.join(copy, name))), name + ' is copied byte for byte');
  }
  assert.equal(fs.readFileSync(path.join(out, 'guide.css'), 'utf8'), css);
  assert.ok(Object.keys(manifest.files).some(name => name.endsWith('.woff2')) && manifest.files['helix.webp']);
  const hosting = JSON.parse(fs.readFileSync(path.join(out, 'vercel.json'), 'utf8'));
  assert.equal(hosting.cleanUrls, true);
  assert.equal(hosting.trailingSlash, false);
  assert.equal(hosting.headers[0].source, '/(.*)');
  const headers = Object.fromEntries(hosting.headers[0].headers.map(header => [header.key, header.value]));
  assert.deepEqual(headers, {
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'X-Frame-Options': 'DENY',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
  });
  assert.equal(fs.existsSync(path.join(copy, 'vercel.json')), false, 'hosting configuration is not written into dist');
});

test('make-release: stops with an error on input it cannot publish correctly', t => {
  const { copy, run } = scratch(t);
  const expectFailure = (message, undo) => {
    const result = run();
    assert.equal(result.status, 1, message);
    assert.match(result.stderr, /^RELEASE FAILED: /, message);
    undo();
  };
  fs.writeFileSync(path.join(copy, 'notes.xyz'), 'x');
  expectFailure('an unknown file type', () => fs.rmSync(path.join(copy, 'notes.xyz')));
  const theme = fs.readFileSync(path.join(copy, 'theme.js'));
  fs.writeFileSync(path.join(copy, 'theme.js'), Buffer.concat([theme, Buffer.from('// a\rb\n')]));
  expectFailure('a carriage return on its own', () => fs.writeFileSync(path.join(copy, 'theme.js'), theme));
  const workspace = fs.readFileSync(path.join(copy, 'core/workspace.js'), 'utf8');
  fs.writeFileSync(path.join(copy, 'core/workspace.js'), workspace.replace(BUILD, BUILD.replace('20261222', '20261216')));
  expectFailure('a build that is not of the release date', () => fs.writeFileSync(path.join(copy, 'core/workspace.js'), workspace));
  fs.writeFileSync(path.join(copy, 'vercel.json'), '{}');
  expectFailure('hosting configuration inside dist', () => fs.rmSync(path.join(copy, 'vercel.json')));
  assert.equal(run().status, 0, 'the restored copy builds');
});

test('release copy: .release/site holds what dist holds now, so nothing changed after the last run of make-release', () => {
  const out = path.join(repoDir, '.release', 'site');
  assert.ok(fs.existsSync(path.join(out, 'release.json')), 'run scripts/make-release.mjs (npm run release:check) first');
  assert.ok(fs.readFileSync(path.join(out, 'release.json')).equals(siteBytes('release.json')));
  const manifest = JSON.parse(fs.readFileSync(path.join(out, 'release.json'), 'utf8'));
  assert.deepEqual(listFiles(out), [...Object.keys(manifest.files), 'release.json', 'vercel.json'].sort());
  for (const [name, entry] of Object.entries(manifest.files)) assert.equal(sha256(fs.readFileSync(path.join(out, name))), entry.sha256, name);
});

test('guide: describes release 13 and agrees with the pages it describes', () => {
  const html = read('guide.html');
  const text = withoutScripts(html.slice(html.indexOf('<main'))).replace(/<[^>]+>/g, ' ').replace(/&gt;/g, '>').replace(/&lt;/g, '<').replace(/\s+/g, ' ');
  const says = (pattern, what) => assert.match(text, pattern, 'the guide covers ' + what);
  says(/blank lines anywhere in the file, lines that hold only spaces or tabs, and spaces or tabs at the end of a sequence line/, 'the accepted FASTA grammar');
  says(/a UTF-8 byte-order mark; a description that is not valid UTF-8/, 'what the workbench refuses');
  says(/Export notes only .*\.dnase-notes\.json.*Import file.*SHA-256 and size equal/, 'notes-only export and re-attach');
  says(/Find a motif .*first 10,000 are listed/, 'find');
  says(/Copy sequence takes up to 1,000,000 bases\. Show sequence takes up to 100,000\. Download FASTA takes up to 20,000,000.*Translate takes up to 300,000 bases/, 'the interval tools');
  says(/Export BED and Export GFF3 .*##gff-version 3.*GTF and GFF2 are refused/, 'BED and GFF3');
  says(/table of its records .*N50 .*L50/, 'the record table');
  for (const tool of ['Analyse a file', 'Convert FASTQ to FASTA', 'Clean up or filter FASTA', 'Convert', 'Composition and GC', 'Translate', 'Find ORFs', 'Find motif', 'Map restriction sites', 'GC and GC skew in windows', 'Molecular weight and Tm']) {
    assert.ok(text.includes(tool), 'the guide names the tool ' + tool);
  }
  says(/Allawi and SantaLucia \(1997\).*25 nM of each strand, 50 mM sodium, no magnesium/, 'the Tm assumptions');
  says(/gzip file, including one written by bgzip, is decompressed on this device/, 'gzip samples');
  for (const format of ['VCF', 'SAM header', 'GFF3', 'BED', 'BAM, CRAM and BCF']) assert.ok(text.includes(format), format);
  says(/SHA256SUMS file records each checksum and filename.*sha256sum -c.*one space or a tab.*BSD or OpenSSL lines/, 'checksum list formats');
  says(/What is not supported yet .*Alignment\..*BAM, CRAM and BCF\..*GenBank/, 'what is not supported');
  says(/not validated for diagnosis, treatment or any other clinical decision/, 'clinical use');
  says(/No page sends file contents, sequences, identifiers or results anywhere/, 'privacy');
  assert.doesNotMatch(text, /where supported|field guide|chatgpt/i);

  // Numbers the guide repeats must be the numbers the pages and the code state.
  const index = read('index.html'), tools = read('tools.html'), files = read('files.html');
  for (const section of ['inspect', 'compare']) {
    assert.ok(tools.includes('id="' + section + '"'), 'Missing on-page destination: ' + section);
    assert.ok(html.includes('href="./tools.html#' + section + '"'), 'Missing guide link to ' + section);
  }
  assert.match(tools, /<link rel="stylesheet" href="\.\/inspect\.css">/);
  assert.match(tools, /<script type="module" src="\.\/inspect\.js"><\/script>/);
  assert.match(index, /copy 1,000,000, show 100,000, FASTA 20,000,000, translate 300,000/);
  assert.match(index, /Up to 32 IUPAC letters/);
  assert.match(tools, /Paste up to 2,000,000 letters of DNA or RNA, or load a plain text file up to 4 MiB/);
  assert.match(tools, /32 built-in enzymes/);
  assert.match(tools, /E, F, I, L, P and Q together are more than 10%/);
  assert.match(tools, /over 256 MiB, or over 64 MiB compressed/);
  assert.match(tools, /up to 100,000 windows/);
  assert.match(tools, /up to 5,000,000 lengths/);
  assert.match(files, /up to 32 MiB/);
  assert.match(index, /256 MiB estimated memory budget/);
  assert.match(text, /complete report can be up to 128 MiB/);
  for (const page of [files, tools, index, text]) {
    assert.doesNotMatch(page, /10,000 (records|entries|files)|10,000-record limit/i);
  }
  assert.match(files, /first 32 KiB/);
  assert.match(read('core/fasta.js') + read('core/format.md'), /first 10,000/);
  assert.match(read('core/workspace.js'), /MAX_ANNOTATIONS = 1000;/);
  assert.match(read('core/workspace.js'), /MAX_LABEL_BYTES = 160;/);
  assert.match(read('file-list.js'), /SHA256\|SHA2-256/);
});

test('policy: every page keeps the strict content security policy and has nothing inline', () => {
  for (const page of Object.keys(PAGES)) {
    const html = read(page);
    assert.match(html, /<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self'; worker-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'">/, page);
    assert.doesNotMatch(html, /\sstyle="|<style\b|\son[a-z]+="/, page);
    for (const script of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/g)) {
      if (/type="application\/ld\+json"/.test(script[1])) continue;
      assert.match(script[1], /\ssrc="\.\//, page);
      assert.equal(script[2].trim(), '', page);
    }
  }
});

test('Public pages explain device limits and offer a voluntary public review', () => {
  for (const page of ['guide.html', 'tools.html', 'release.json']) {
    assert.doesNotMatch(read(page), /\bfiles? of any size\b|\bunlimited file sizes?\b/i);
  }
  for (const page of ['guide.html', 'tools.html']) {
    assert.match(read(page), /browser, [^.]*memory and [^.]*disk space/i);
  }
  const guide = read('guide.html');
  const form = 'https://github.com/mikhaeelatefrizk/dnase/issues/new?template=independent-review.md';
  assert.ok(guide.includes('href="' + form + '"'));
  assert.match(guide, /is public\. Use synthetic examples only\./);
  assert.match(guide, /Independent scientific validation is still pending/);
  assert.ok(fs.existsSync(path.join(repoDir, '.github', 'ISSUE_TEMPLATE', 'independent-review.md')));
});
