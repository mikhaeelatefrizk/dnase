// Static checks of the Sequence tools page and checks of the page's pure helpers.
// No browser and no network: the files are read from disk and tools.js is imported
// directly (its page code only starts when a document exists).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { distURL, dataURL, siteText } from './site.mjs';
const P = await import(new URL('tools.js', distURL));
const T = await import(new URL('core/seqtools.js', distURL));
const W = await import(new URL('tools-worker.js', distURL));
const { BUILD } = await import(new URL('core/workspace.js', distURL));

const dist = distURL;
const here = dataURL;
const read = siteText;
const exists = name => fs.existsSync(new URL(name, dist));
const html = read('tools.html'), js = read('tools.js'), css = read('tools.css'), worker = read('tools-worker.js');
const filesHtml = read('files.html');
const visible = html.replace(/<script[\s\S]*?<\/script>/g, '').replace(/<[^>]+>/g, ' ').replace(/&amp;/g, '&').replace(/\s+/g, ' ');
const tags = name => [...html.matchAll(new RegExp('<' + name + '\\b([^>]*)>', 'g'))].map(match => match[1]);
const attribute = (text, name) => text.match(new RegExp('(?:^|\\s)' + name + '="([^"]*)"'))?.[1];
const ids = [...html.matchAll(/\sid="([^"]+)"/g)].map(match => match[1]);
const toolError = pattern => error => { assert.equal(error.name, 'ToolError', error.stack); assert.match(error.message, pattern); return true; };

test('the page frame matches the other pages: policy, shared scripts, title and canonical address', () => {
  const policy = text => text.match(/<meta http-equiv="Content-Security-Policy" content="([^"]+)">/)[1];
  assert.equal(policy(html), policy(filesHtml));
  for (const directive of ["default-src 'none'", "script-src 'self'", "style-src 'self'", "worker-src 'self'", "connect-src 'self'"]) assert.ok(policy(html).includes(directive), directive);
  assert.match(html, /<title>DNAse · Sequence tools<\/title>/);
  assert.match(html, /<link rel="canonical" href="https:\/\/dnase\.vercel\.app\/tools">/);
  // The site has moved: no address of the old host is left on the page.
  assert.ok(!/chatgpt\.site/.test(html + js + worker));
  assert.match(html, /<meta property="og:url" content="https:\/\/dnase\.vercel\.app\/tools">/);
  const data = JSON.parse(html.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/)[1]);
  assert.deepEqual([data.url, data.isPartOf.url], ['https://dnase.vercel.app/tools', 'https://dnase.vercel.app/']);
  assert.match(html, /<html lang="en" data-theme="light">/);
  for (const part of ['<script src="./theme.js"></script>', '<link rel="stylesheet" href="./portfolio.css">', '<script defer src="./navigation.js"></script>',
    '<link rel="stylesheet" href="./tools.css">', '<script type="module" src="./tools.js"></script>', '<aside class="spine" aria-label="DNAse navigation">',
    '<header class="topbar">', '<dialog id="mobile-index" class="mobile-index" aria-labelledby="menu-title">', '<main class="shell" id="tools" tabindex="-1">',
    'class="project-head"', 'id="open-index"', 'id="close-index"', 'class="read-progress"', '<meta name="theme-color"']) assert.ok(html.includes(part), part);
  // The frame up to the section list is the same markup as files.html, apart from the page's own names.
  const frame = text => text.slice(text.indexOf('<aside class="spine"'), text.indexOf('<nav aria-label="Section index"'));
  assert.equal(frame(html), frame(filesHtml));
  const switches = text => text.match(/<button class="theme-switch"[\s\S]*?<\/button>/g);
  assert.deepEqual(switches(html), switches(filesHtml));
});

test('nothing on the page needs a relaxed policy: no inline script, style or event handler', () => {
  const scripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/g)];
  for (const [, attributes, body] of scripts) {
    if (/type="application\/ld\+json"/.test(attributes)) { JSON.parse(body); continue; }
    assert.match(attributes, /\ssrc="\.\/[a-z.-]+\.js"/, 'script must come from a file');
    assert.equal(body.trim(), '');
  }
  assert.ok(!/<style\b/i.test(html), 'no style element');
  assert.ok(!/\sstyle\s*=/i.test(html), 'no style attribute');
  assert.ok(!/\son[a-z]+\s*=/i.test(html), 'no inline event handler');
  assert.ok(!/javascript:/i.test(html));
  for (const [name, source] of [['tools.js', js], ['tools-worker.js', worker]]) {
    assert.ok(!/innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\s*\(|new Function|setAttribute\('style'|\.style\b|importScripts|XMLHttpRequest|WebSocket|sendBeacon|localStorage|sessionStorage|indexedDB|document\.cookie/.test(source), name + ' uses a forbidden API');
    assert.ok(!/https?:\/\//.test(source), name + ' names no other host');
    assert.ok(!/createObjectURL\([^)]*\)[^;]*Worker|Worker\(\s*URL\.createObjectURL|data:/.test(source), name + ' starts no blob or data worker');
  }
  assert.ok(!/@import|url\(|expression\(/i.test(css));
});

test('the worker is a module worker from the same folder and the only fetch is the example file', () => {
  assert.equal(js.match(/new Worker\(/g).length, 1);
  assert.ok(js.includes("new Worker(new URL('./tools-worker.js', import.meta.url), { type: 'module' })"));
  const fetches = [...js.matchAll(/fetch\(([^;]*);/g)].map(match => match[1]);
  assert.equal(fetches.length, 1);
  assert.ok(fetches[0].startsWith("new URL('./examples/atlas.fasta', import.meta.url)"));
  assert.ok(!/\bfetch\(/.test(worker));
  assert.ok(exists('examples/atlas.fasta'));
  for (const [name, source] of [['tools.js', js], ['tools-worker.js', worker]]) {
    const imports = [...source.matchAll(/^(?:import .*|\} )from '([^']+)';$/gm)].map(match => match[1]);
    assert.ok(imports.length >= 2, name);
    for (const path of imports) { assert.ok(path.startsWith('./'), path); assert.ok(exists(path), name + ' imports ' + path); }
  }
  assert.ok(worker.includes("from './core/vendor/fflate-0.8.4.js'") && worker.includes("from './core/seqtools.js'"));
});

test('every element the script uses exists, and every id is unique', () => {
  assert.equal(new Set(ids).size, ids.length, 'duplicate id: ' + ids.filter((id, i) => ids.indexOf(id) !== i));
  for (const id of P.IDS) assert.ok(ids.includes(id), 'tools.html has no #' + id);
  assert.equal(new Set(P.IDS).size, P.IDS.length);
  const used = new Set([...js.matchAll(/\bui\.([A-Za-z]\w*)/g)].map(match => match[1]));
  for (const id of used) assert.ok(P.IDS.includes(id), 'ui.' + id + ' is not listed in IDS');
  for (const id of P.IDS) assert.ok(used.has(id), '#' + id + ' is listed but never used');
  assert.ok(!/getElementById\((?!id\))/.test(js), 'elements are only looked up through IDS');
  const operations = tags('button').map(text => attribute(text, 'data-op')).filter(Boolean);
  assert.deepEqual(operations.sort(), ['composition', 'dna', 'motif', 'oligo', 'orfs', 'revcomp', 'rna', 'sites', 'translate', 'windows']);
  for (const kind of operations) assert.ok(P.runOperation(kind, 'ACGTACGTAC', { motif: 'ACG', minAminoAcids: 1 }).title, kind);
  // navigation.js looks these up on every page.
  for (const id of ['status', 'mobile-index', 'open-index', 'close-index', 'menu-title']) assert.ok(ids.includes(id), id);
});

test('every control has a visible label that is its accessible name', () => {
  const labels = new Map([...html.matchAll(/<label\b([^>]*)>([\s\S]*?)<\/label>/g)].map(match => [attribute(match[1], 'for'), match[2].replace(/<[^>]+>/g, '').trim()]));
  const controls = [...tags('input'), ...tags('select'), ...tags('textarea')];
  assert.ok(controls.length >= 12);
  for (const text of controls) {
    const id = attribute(text, 'id');
    assert.ok(id, 'control without id: ' + text);
    if (attribute(text, 'type') === 'file') {
      assert.ok(/\shidden(\s|$)/.test(text) && attribute(text, 'aria-label'), '#' + id + ' is a hidden picker with a name');
      continue;
    }
    assert.ok(labels.get(id), '#' + id + ' needs a <label for>');
    assert.equal(attribute(text, 'aria-label'), undefined, '#' + id + ' must take its name from the visible label');
    const help = attribute(text, 'aria-describedby');
    if (help) assert.ok(ids.includes(help), help);
  }
  for (const [target] of labels) assert.ok(ids.includes(target), 'label for missing #' + target);
  const buttons = [...html.matchAll(/<button\b([^>]*)>([\s\S]*?)<\/button>/g)];
  for (const [, attributes, body] of buttons) {
    const text = body.replace(/<[^>]+>/g, '').trim();
    assert.match(attributes, /type="button"/);
    if (/class="(theme-switch|index-button)"/.test(attributes)) continue;
    assert.ok(text.length > 2, 'button without text: ' + attributes);
    assert.equal(attribute(attributes, 'aria-label'), undefined);
  }
  for (const text of tags('fieldset')) assert.equal(text, '');
  assert.equal(html.match(/<fieldset>/g).length, html.match(/<fieldset><legend>[^<]+<\/legend>/g).length, 'every fieldset has a legend');
  for (const text of tags('div')) if (attribute(text, 'role') === 'region') {
    assert.ok(attribute(text, 'aria-label') && attribute(text, 'tabindex') === '0', 'scroll regions are named and reachable by keyboard');
  }
  assert.equal(tags('progress').length, 1);
  assert.ok(attribute(tags('progress')[0], 'aria-label'));
});

test('status messages are live regions and every focus target can take focus', () => {
  for (const id of ['status', 'seqStatus']) assert.match(html, new RegExp('<p class="notice" id="' + id + '" role="status" tabindex="-1">'));
  // These receive focus from the script or from the section index.
  for (const id of ['tools', 'analyse', 'sequence', 'privacy', 'resultsTitle', 'resultTitle', 'rate', 'status', 'seqStatus']) {
    const tag = html.match(new RegExp('<[a-z0-9]+\\b[^>]*\\sid="' + id + '"[^>]*>'))[0];
    assert.match(tag, /tabindex="-1"/, '#' + id);
  }
  for (const section of [...html.matchAll(/<section\b([^>]*)>/g)].map(match => match[1])) assert.ok(ids.includes(attribute(section, 'aria-labelledby')));
  const levels = [...html.slice(html.indexOf('<main')).matchAll(/<h([1-6])\b/g)].map(match => Number(match[1]));
  assert.equal(levels.filter(level => level === 1).length, 1);
  assert.ok(levels.every((level, i) => !i || level <= levels[i - 1] + 1), 'heading levels do not skip: ' + levels);
  assert.match(js, /focus\(ui\.stop\)/, 'focus moves to Stop when the start button is disabled');
  assert.match(js, /ui\.resultsTitle/, 'focus moves to the results when Stop is hidden');
});

test('links and files resolve, and the section index only lists sections that exist', () => {
  const targets = [...html.matchAll(/\s(?:href|src)="([^"]+)"/g)].map(match => match[1]);
  const pageIds = name => [...read(name).matchAll(/\sid="([^"]+)"/g)].map(match => match[1]);
  let local = 0;
  for (const target of targets) {
    if (/^https:\/\//.test(target)) continue;
    assert.ok(!/^(http:|\/\/|\/)/.test(target), 'unexpected address ' + target);
    if (target.startsWith('#')) { assert.ok(ids.includes(target.slice(1)), target); continue; }
    const [path, hash] = target.replace(/^\.\//, '').split('#');
    const file = path || 'index.html';
    assert.ok(exists(file), target + ' points to a missing file');
    if (hash) assert.ok(pageIds(file).includes(hash), target + ' points to a missing section');
    local += 1;
  }
  assert.ok(local >= 12);
  for (const name of ['Section index', 'Mobile section index']) {
    const nav = html.match(new RegExp('<nav aria-label="' + name + '"[^>]*>([\\s\\S]*?)</nav>'))[1];
    const hashes = [...nav.matchAll(/href="([^"]+)"/g)].map(match => match[1]);
    assert.deepEqual(hashes, ['#tools', '#analyse', '#sequence', '#inspect', '#compare', '#privacy']);
  }
  for (const target of targets.filter(target => /^https:\/\//.test(target))) {
    assert.match(target, /^https:\/\/(mikhaeelwahba\.vercel\.app|dnase\.vercel\.app|github\.com)\//, target);
  }
  for (const [, attributes, body] of html.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/g)) {
    const outside = /href="https:\/\/(github\.com)\//.test(attributes);
    assert.equal(/target="_blank"/.test(attributes), outside, 'only links that leave the site open a new tab: ' + attributes);
    if (!outside) continue;
    // Same pattern as every page: the notice is text for screen readers inside the link, and the arrow is decorative.
    assert.match(attributes, /rel="noopener noreferrer"/);
    const text = body.replace(/<span aria-hidden="true">[^<]*<\/span>/g, '').replace(/<[^>]+>/g, '').trim();
    assert.match(text, /\S \(opens in a new tab\)$/);
    assert.ok(body.includes('<span class="sr-only"> (opens in a new tab)</span>'), body);
    assert.doesNotMatch(attributes, /aria-label=/);
  }
});

test('the stylesheet uses only the shared palette and works in both themes', () => {
  assert.ok(!/#[0-9a-f]{3,8}\b|rgba?\(|hsla?\(|:\s*(white|black|red|green|blue|gray|grey)\s*[;}!]/i.test(css.replace(/#[a-zA-Z][\w-]*/g, '')), 'no hard-coded colour');
  const shared = read('portfolio.css');
  const properties = new Set([...css.matchAll(/var\((--[a-z-]+)\)/g)].map(match => match[1]));
  assert.ok(properties.size >= 7);
  for (const name of properties) {
    assert.ok(new RegExp('^\\s*' + name + ':', 'm').test(shared), name + ' is not defined in portfolio.css');
  }
  for (const name of ['--paper', '--base', '--raise', '--ink', '--body', '--dim', '--line', '--gold']) {
    const dark = shared.slice(shared.indexOf(':root[data-theme="dark"]'));
    assert.ok(dark.slice(0, dark.indexOf('}')).includes(name + ':'), name + ' has a dark value');
  }
  assert.ok(css.startsWith('[hidden]{display:none!important}'));
  const selectors = [...css.matchAll(/#([A-Za-z][\w-]*)/g)].map(match => match[1]);
  for (const id of selectors) assert.ok(ids.includes(id), 'tools.css styles a missing #' + id);
  for (const name of [...css.matchAll(/\.([a-z][a-z-]+)(?=[\s{,:>)\]])/g)].map(match => match[1])) {
    // "dragging" and "wide" are set by the script. The others belong to the shared page frame.
    if (['spine', 'topbar', 'mobile-index', 'mw-end', 'dragging', 'wide'].includes(name)) continue;
    assert.ok(new RegExp('class="[^"]*\\b' + name + '\\b').test(html), 'tools.css styles a missing .' + name);
  }
  assert.match(css, /min\(100%,/, 'grids collapse to one column on narrow screens');
  assert.match(css, /overflow-wrap:anywhere/);
  assert.match(css, /#tools \.scroll\{[^}]*overflow:auto/);
  assert.ok(!/\b\d+px\b/.test(css.replace(/\b(1|2|3|44|46)px\b/g, '')), 'sizes use relative units so text can be enlarged');
});

test('statements on the page are true of the code', () => {
  const said = text => assert.ok(visible.includes(text), 'page should say: ' + text);
  said(T.TOOL_LIMITS.pasteBases.toLocaleString('en-US') + ' letters');
  said('up to ' + T.TOOL_LIMITS.motifLength + ' IUPAC letters');
  said(T.TOOL_LIMITS.distinctLengths.toLocaleString('en-US') + ' lengths');
  said(T.TOOL_LIMITS.orfListed.toLocaleString('en-US') + ' ORFs');
  said(T.TOOL_LIMITS.hitsListed.toLocaleString('en-US') + ' motif matches');
  said(T.ENZYMES.length + ' built-in enzymes');
  said(Object.keys(T.GENETIC_CODES).length + ' NCBI tables');
  said('pieces of ' + P.size(W.READ_BYTES));
  said('up to ' + P.size(P.SMALL_FILE_BYTES));
  said('over ' + P.size(P.MEMORY_WARNING.plainBytes) + ', or over ' + P.size(P.MEMORY_WARNING.gzipBytes) + ' compressed');
  said('It finds recognition sites only.');
  said('Cut positions and methylation are not modelled.');
  said('They are not uploaded');
  said('Measured limits and timings are not yet published for this page.');
  said('They are not validated for diagnosis, treatment or any other clinical decision.');
  said('(G + C) divided by (A + C + G + T + U)');
  said('Phred+33');
  assert.deepEqual(tags('option').map(text => attribute(text, 'value')).slice(0, 9), ['0', '1', '2', '3', '4', '5', '6', '7', '8'].slice(0, T.TOOL_LIMITS.kmerMax + 1));
  assert.ok(!/\b(blazing|lightning|seamless|powerful|military|world-class|cutting-edge|revolutionary|best-in-class|unlimited|instantly|guarantee)/i.test(visible), 'no marketing words');
  assert.ok(exists('core/vendor/FFLATE-LICENSE.txt') && html.includes('./core/vendor/FFLATE-LICENSE.txt'));
  assert.match(js, /import \{ BUILD \} from '\.\/core\/workspace\.js'/);
  assert.match(worker, /import \{ BUILD \} from '\.\/core\/workspace\.js'/);
});

// --------------------------------------------------------------- page logic --
const dna = T.cleanSequence(P.EXAMPLE_SEQUENCE);

test('sequence tools give the engine result as text that can be copied and downloaded', () => {
  const unwrap = text => text.split('\n').filter(row => !row.startsWith('>')).join('');
  const rc = P.runOperation('revcomp', P.EXAMPLE_SEQUENCE);
  assert.equal(unwrap(rc.text), T.reverseComplement(dna));
  assert.match(rc.text, new RegExp('^>reverse_complement length=' + dna.length + '\\n'));
  assert.ok(rc.text.split('\n').every(row => row.length <= 60 || row.startsWith('>')));
  assert.equal(rc.filename, 'dnase-reverse-complement.fasta');
  const rna = P.runOperation('rna', P.EXAMPLE_SEQUENCE);
  assert.equal(unwrap(rna.text), dna.replaceAll('T', 'U'));
  assert.match(rna.summary, /Every T was replaced with U\. The strand was not reversed or complemented\./);
  assert.equal(unwrap(P.runOperation('dna', unwrap(rna.text)).text), dna);
  assert.match(P.runOperation('dna', 'ACGT').summary, /has no U\. Nothing was changed\./);
  assert.match(P.runOperation('rna', 'ACGU').summary, /of RNA read\. The sequence has no T\. Nothing was changed\./);

  const one = P.runOperation('translate', P.EXAMPLE_SEQUENCE, { code: 11, frame: '3' });
  assert.equal(unwrap(one.text), T.translate(dna, { code: 11, frame: 2 }));
  assert.match(one.text, /^>translation strand=\+ frame=3 table=11 length=\d+\n/);
  assert.match(one.summary, /table 11 \(Bacterial, archaeal and plant plastid\)/);
  const six = P.runOperation('translate', P.EXAMPLE_SEQUENCE, { code: 1, frame: 'six' });
  assert.deepEqual(six.text.split('>').slice(1).map(part => unwrap('>' + part)), T.sixFrames(dna).map(f => f.protein));
  assert.deepEqual(six.text.match(/strand=. frame=\d/g), ['strand=+ frame=1', 'strand=+ frame=2', 'strand=+ frame=3', 'strand=- frame=1', 'strand=- frame=2', 'strand=- frame=3']);
});

test('the built-in example has one ORF and known restriction sites that can be checked by eye', () => {
  const orfs = P.runOperation('orfs', P.EXAMPLE_SEQUENCE, { code: 1, minAminoAcids: 30, start: 'ATG', partial: false });
  const expected = T.findOrfs(dna, { minAminoAcids: 30 });
  assert.equal(expected.total, 1);
  assert.deepEqual(orfs.table.rows, [['1', '+', '1', '10', '129', '39', 'Yes']]);
  assert.deepEqual(orfs.table.copy, { label: 'Copy protein', item: 'ORF', done: 'Protein of ORF', values: [expected.orfs[0].protein] });
  assert.match(js, /copy\.label \+ ' of ' \+ copy\.item/, 'the accessible name starts with the visible label');
  assert.ok(expected.orfs[0].protein.startsWith('MASKGEELFTGVVPILVEFDGDVNGHKFSVSGEGEGDAT'));
  assert.equal(dna.slice(9, 12), 'ATG');
  assert.ok(['TAA', 'TAG', 'TGA'].includes(dna.slice(126, 129)));
  assert.match(orfs.text, /^>orf_1 strand=\+ frame=1 start=10 end=129 length_aa=39 stop=yes table=1\n/);
  assert.match(orfs.brief, /1 ORF of at least 30 amino acids with table 1 \(Standard\)\.$/);
  assert.equal(P.runOperation('orfs', 'ACGTACGT', { minAminoAcids: 30 }).table, null);
  assert.ok(P.runOperation('orfs', P.EXAMPLE_SEQUENCE, { minAminoAcids: 5, start: 'any', partial: true }).table.rows.length > 1);

  const sites = P.runOperation('sites', P.EXAMPLE_SEQUENCE);
  const row = name => sites.table.rows.find(cells => cells[0] === name);
  assert.equal(sites.table.rows.length, T.ENZYMES.length);
  assert.deepEqual(row('EcoRI'), ['EcoRI', 'GAATTC', '1', String(dna.indexOf('GAATTC') + 1)]);
  assert.deepEqual(row('BamHI'), ['BamHI', 'GGATCC', '1', '1']);
  assert.deepEqual(row('NotI'), ['NotI', 'GCGGCCGC', '0', '']);
  assert.match(sites.summary, /Recognition sites only\. Cut positions and methylation are not modelled\./);
  assert.equal(sites.text.split('\n')[0], 'enzyme\trecognition_sequence\tsites\tstart_positions_listed\tstart_positions');
  assert.match(P.runOperation('sites', dna.replaceAll('T', 'U')).summary, /U was read as T\./);
});

test('motif search states totals, strands and what is listed', () => {
  const found = P.runOperation('motif', P.EXAMPLE_SEQUENCE, { motif: 'gaattc' });
  const at = dna.indexOf('GAATTC') + 1;
  assert.deepEqual(found.table.rows, [[String(at), String(at + 5), '±']]);
  assert.match(found.summary, /1 match of GAATTC on both strands\. The motif equals its reverse complement, so each site is listed once with strand ±\./);
  const many = P.runOperation('motif', 'A'.repeat(5000), { motif: 'AA' });
  const engine = T.findMotif('A'.repeat(5000), 'AA');
  assert.equal(engine.total, 4999);
  assert.equal(many.table.rows.length, T.TOOL_LIMITS.hitsListed);
  assert.match(many.summary, /4,999 matches of AA on both strands\. The first 2,000 are listed\./);
  assert.equal(many.table.rows[1999][0], '2,000');
  const none = P.runOperation('motif', 'ACGT', { motif: 'GGGG' });
  assert.equal(none.table, null);
  assert.match(none.brief, /0 matches of GGGG/);
  const big = P.runOperation('sites', 'GATC'.repeat(40));
  assert.match(big.table.rows.find(cells => cells[0] === 'DpnII')[3], / and 10 more in the download$/);
});

test('composition states the GC denominator and several records are never joined silently', () => {
  const c = P.runOperation('composition', '>a\nACGTNNGC\n');
  assert.match(c.summary, /GC is 66\.67% of 6 A, C, G and T\/U letters\. Ambiguity codes: 2\. They are left out of GC\./);
  assert.deepEqual(c.table.rows, [['A', '1', '12.50%'], ['C', '2', '25.00%'], ['G', '2', '25.00%'], ['T', '1', '12.50%'], ['N', '2', '25.00%']]);
  assert.match(c.text, /^letter\tcount\tfraction\nA\t1\t0\.125\n/);
  assert.match(c.text, /gc_denominator_letters\t6\t\n$/);
  assert.match(P.runOperation('composition', 'NNNN').summary, /GC is not calculated/);
  const joined = P.runOperation('revcomp', '>a\nAC\n>b\nGG\n');
  assert.match(joined.summary, /4 letters of DNA read\. The input has 2 FASTA records\. Their sequences were joined in order and treated as one\./);
  assert.doesNotMatch(P.runOperation('revcomp', '>a\nACGG\n').summary, /joined/);
});

test('engine errors reach the reader unchanged', () => {
  assert.throws(() => P.runOperation('revcomp', ''), toolError(/^Enter a DNA or RNA sequence\.$/));
  assert.throws(() => P.runOperation('revcomp', 'ACGJ'), toolError(/^"J" at position 4 is not a nucleotide code\. J is an amino-acid letter, so this may be a protein sequence\. The sequence box works on DNA and RNA only\.$/));
  assert.throws(() => P.runOperation('rna', 'ACGU T'), toolError(/mixes T and U/));
  assert.throws(() => P.runOperation('motif', 'ACGT', { motif: '' }), toolError(/^Enter a motif/));
  assert.throws(() => P.runOperation('motif', 'ACGT', { motif: 'A'.repeat(33) }), toolError(/limited to 32/));
  assert.throws(() => P.runOperation('orfs', 'ACGT', { minAminoAcids: NaN }), toolError(/^Minimum length must be a whole number/));
  assert.throws(() => P.runOperation('orfs', 'ACGT', { minAminoAcids: 2.5 }), toolError(/whole number/));
  assert.throws(() => P.runOperation('translate', 'ACGT', { code: 7 }), toolError(/^Translation table 7 is not available\.$/));
  assert.throws(() => P.runOperation('revcomp', 'A'.repeat(T.TOOL_LIMITS.pasteBases + 1)), toolError(/limited to 2,000,000 letters/));
  assert.match(js, /error instanceof ToolError \? error\.message :/);
  assert.match(js, /end\(data\.message/);
});

test('file results are labelled with their definitions and warnings are never dropped', async () => {
  const fixed = { now: () => 0, clock: () => new Date('2026-12-19T00:00:00Z') };
  const run = async (data, name, options) => { const r = await W.analyseFile(new File([data], name), options, fixed); return P.analysisView(r.summary, r.context); };
  const fastq = await run(fs.readFileSync(new URL('sample.multi.fastq.gz', here)), 'reads.fastq.gz', { k: 2, motif: 'GAATTC' });
  const cell = label => fastq.rows.find(row => row[0] === label)[1];
  const ref = JSON.parse(fs.readFileSync(new URL('reference.json', here), 'utf8')).files.fastq;
  assert.equal(cell('Format'), 'FASTQ');
  assert.equal(cell('Compression'), 'gzip, 2 members, checksums match');
  assert.equal(cell('Records'), ref.records.toLocaleString('en-US'));
  assert.equal(cell('Total letters'), ref.bases.toLocaleString('en-US'));
  assert.match(cell('GC'), /^\d+\.\d\d% of [\d,]+ A, C, G and T\/U letters$/);
  assert.deepEqual(fastq.rows.map(row => row[0]), ['Format', 'Sequence type', 'Compression', 'Line endings', 'Records', 'Total letters', 'Shortest record', 'Median record length', 'Longest record',
    'Mean record length', 'N50', 'L50', 'GC', 'CpG observed/expected', 'Lowercase letters', 'Ambiguity codes', 'Invalid characters']);
  assert.deepEqual([cell('Sequence type'), cell('Line endings')], ['DNA or RNA', 'LF']);
  assert.deepEqual(fastq.quality.facts.map(row => row[0]), ['Mean quality', 'Bases with quality 20 or more', 'Bases with quality 30 or more', 'Lowest and highest quality']);
  assert.equal(fastq.quality.facts[1][1], P.percent(ref.q20 / ref.bases));
  const used = ref.hist.map((reads, q) => reads ? q : -1).filter(q => q >= 0);
  assert.deepEqual(fastq.quality.rows.map(row => Number(row[0])), Array.from({ length: used.at(-1) - used[0] + 1 }, (_, i) => used[0] + i));
  assert.equal(fastq.quality.rows.reduce((sum, row) => sum + Number(row[1].replaceAll(',', '')), 0), ref.hist.reduce((a, b) => a + b, 0));
  assert.ok(fastq.quality.rows.every(row => row[3].bar >= 0 && row[3].bar <= 1) && fastq.quality.rows.some(row => row[3].bar === 1));
  assert.equal(fastq.kmers.rows.length, 16);
  assert.match(fastq.kmers.note, /^16 distinct 2-mers of 16 possible, in [\d,]+ windows\. Counted on the strand as written/);
  assert.match(fastq.motif, /^[\d,]+ match(es)? of GAATTC on both strands\. The motif equals its reverse complement, so each site is counted once\./);
  assert.match(fastq.timing, /^Read 16\.87 KiB \(29\.34 KiB after decompression\) in 0\.00 s\. Build /);
  assert.match(fastq.timing, new RegExp('Build ' + BUILD.replaceAll('.', '\\.') + '\\.$'));
  assert.deepEqual(fastq.warnings, []);

  const fasta = await run(fs.readFileSync(new URL('sample.fasta', here)), 'sample.fasta', { k: 4 });
  assert.equal(fasta.quality, null); assert.equal(fasta.motif, null);
  assert.equal(fasta.kmers.rows.length, 50);
  assert.match(fasta.kmers.note, /The 50 most frequent are listed\./);
  assert.equal(fasta.rows.find(row => row[0] === 'Compression')[1], 'None');

  // The engine counts bytes: the two-byte letter é adds two invalid characters and two letters.
  const odd = await run(Buffer.from('>a\nACGU\n>b\n>c\nacXt\u00e9\n'), 'odd.fa', {});
  assert.equal(odd.warnings.length, 3);
  assert.match(odd.warnings[0], /^3 characters on sequence lines are not nucleotide codes\. The first is "X" on line 5, in record 3\. Invalid characters are counted in lengths and letter totals\. They are left out of GC, dinucleotides, k-mers and motif matches\.$/);
  assert.match(odd.warnings[1], /^1 record has no sequence\.$/);
  assert.match(odd.warnings[2], /both T and U/);
  assert.match(odd.headline, /^Analysis finished\. 3 records, 10 letters\. 3 warnings below\.$/);
  assert.deepEqual(odd.composition.map(row => row[0]), ['A', 'C', 'G', 'T', 'U', 'Other IUPAC codes', 'Invalid characters']);
  assert.equal(odd.rows.find(row => row[0] === 'Lowercase letters')[1], '3');
  const control = await run(Buffer.from('>a\nAC\u0001\n'), 'c.fa', {});
  assert.match(control.warnings[0], /^1 character on a sequence line is not a nucleotide code\. The first is byte 0x01 on line 2/);
  const blank = await run(Buffer.from('>a\nNNNN\n'), 'n.fa', {});
  assert.equal(blank.rows.find(row => row[0] === 'GC')[1], 'Not calculated: no A, C, G, T or U letters');
});

test('download names are safe and the memory warning follows the stated thresholds', () => {
  assert.equal(P.fastaName('reads_R1.fastq.gz'), 'reads_R1.fasta');
  assert.equal(P.fastaName('sample.fq'), 'sample.fasta');
  assert.equal(P.fastaName('../..\\evil name\u202e.fastq.bgz'), 'evil_name.fasta');
  assert.equal(P.fastaName('.fastq'), 'sequence.fasta');
  assert.equal(P.safeStem('x'.repeat(300) + '.fa').length, 80);
  assert.match(P.safeStem('CON<>:"|?*\n.fasta'), /^[A-Za-z0-9._-]+$/);
  assert.equal(P.readable('a\u202eb\nc'), 'a\ufffdb\ufffdc');
  assert.equal(P.needsMemoryWarning(P.MEMORY_WARNING.plainBytes, false), false);
  assert.equal(P.needsMemoryWarning(P.MEMORY_WARNING.plainBytes + 1, false), true);
  assert.equal(P.needsMemoryWarning(P.MEMORY_WARNING.gzipBytes + 1, true), true);
  assert.equal(P.needsMemoryWarning(P.MEMORY_WARNING.gzipBytes, true), false);
  assert.deepEqual([P.size(0), P.size(1023), P.size(1024), P.size(2 * 1024 * 1024), P.size(1536)], ['0 bytes', '1,023 bytes', '1 KiB', '2 MiB', '1.5 KiB']);
  assert.deepEqual([P.exactSize(874), P.exactSize(30041)], ['874 bytes', '29.34 KiB (30,041 bytes)']);
  assert.match(js, /showSaveFilePicker/);
  assert.match(js, /error\?\.name === 'AbortError'/);
});
