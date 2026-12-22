// Page checks added in release 12, round 2. Static checks of tools.html,
// tools.css and tools.js, and checks of the page's pure helpers. No browser and
// no network.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { distURL, dataURL, siteText } from './site.mjs';
const P = await import(new URL('tools.js', distURL));
const T = await import(new URL('core/seqtools.js', distURL));
const W = await import(new URL('tools-worker.js', distURL));

const here = dataURL;
const read = siteText;
const html = read('tools.html'), js = read('tools.js'), css = read('tools.css'), worker = read('tools-worker.js');
const ref = JSON.parse(fs.readFileSync(new URL('reference.json', here), 'utf8'));
const visible = html.replace(/<script[\s\S]*?<\/script>/g, '').replace(/<[^>]+>/g, ' ').replace(/&amp;/g, '&').replace(/&gt;/g, '>').replace(/\s+/g, ' ');
const said = text => assert.ok(visible.includes(text), 'page should say: ' + text);
const rule = selector => {
  const at = css.indexOf(selector + '{');
  assert.ok(at >= 0, 'tools.css has no rule ' + selector);
  return css.slice(at + selector.length + 1, css.indexOf('}', at));
};
const body = (name, source = js) => {
  const at = source.indexOf('function ' + name + '(');
  assert.ok(at >= 0, name);
  let depth = 0, i = source.indexOf('{', source.indexOf(')', at));
  const from = i;
  for (; i < source.length; i += 1) { if (source[i] === '{') depth += 1; else if (source[i] === '}' && !(depth -= 1)) break; }
  return source.slice(from, i + 1);
};
const fixed = { now: () => 0, clock: () => new Date('2026-12-19T00:00:00Z') };
const view = async (data, name, options = {}) => { const r = await W.analyseFile(new File([data], name), options, fixed); return P.analysisView(r.summary, r.context); };

test('result tables scroll sideways inside their region and never break a number', () => {
  const cells = rule('#tools .scroll :is(td,th)');
  assert.match(cells, /white-space:nowrap/, 'a cell stays on one line');
  assert.ok(!/overflow-wrap|word-break/.test(cells), 'cells do not break inside words or numbers');
  const table = rule('#tools .scroll table');
  assert.match(table, /width:max-content/, 'the table takes the width its cells need');
  assert.match(table, /min-width:100%/);
  assert.match(rule('#tools .scroll'), /overflow:auto/, 'and its region scrolls');
  // Long text gets a block that wraps between words and has a floor, so it cannot collapse to one letter per line.
  const wide = rule('#tools .scroll .wide');
  assert.match(wide, /white-space:normal/); assert.match(wide, /min-width:\d+rem/); assert.match(wide, /max-width:min\(\d+rem,\d+vw\)/);
  assert.ok(!/overflow-wrap:anywhere/.test(wide));
  assert.match(js, /else if \(i && value\.length > LONG_CELL\) \{[\s\S]{0,200}block\.className = 'wide'/);
  assert.ok(P.LONG_CELL >= 20 && P.LONG_CELL <= 40);
  // The quality table: short column heads, the long words moved to the caption.
  assert.match(js, /caption: 'Reads by mean quality, rounded to a whole number', head: \['Mean quality', 'Reads', 'Share of reads', 'Bar'\]/);
  for (const region of [...html.matchAll(/<div class="scroll" id="(\w+)" role="region" aria-label="[^"]+" tabindex="0"/g)].map(match => match[1])) {
    assert.ok(['summaryBox', 'compositionBox', 'qualityBox', 'pairBox', 'kmerBox', 'motifBox', 'resultTableBox', 'resultTextBox'].includes(region), region);
  }
  assert.equal(html.match(/<div class="scroll"/g).length, 8, 'every table sits in a named scroll region');
});

test('the outcome of a run is written once, in the status line', () => {
  const end = body('end');
  assert.equal(end.match(/status\(note, error\)/g).length, 1);
  assert.ok(!/message\(ui\.rate|ui\.rate\.textContent = note|show\(ui\.activity, true\)/.test(js), 'the progress box never repeats the outcome');
  assert.match(end, /ui\.activeFile\.textContent = ui\.rate\.textContent = ''/);
  // update() hides the progress box as soon as no run is active.
  assert.match(body('update'), /for \(const node of \[ui\.stop, ui\.activity\]\) show\(node, busy\(\)\)/);
  assert.match(end, /release\(\); update\(\);/);
});

test('ORF wording says what the engine does: an ORF can start before any stop codon', () => {
  // ATG at the very start of the frame, no stop codon before it.
  const found = T.findOrfs('ATGAAACCCGGGTAA', { minAminoAcids: 3 });
  assert.deepEqual(found.orfs.map(o => [o.strand, o.frame, o.start, o.end, o.protein]), [['+', 1, 1, 15, 'MKPG']]);
  const any = T.findOrfs('CCCAAATAAGGG', { minAminoAcids: 2, start: 'any' });
  assert.deepEqual(any.orfs.filter(o => o.strand === '+' && o.frame === 1).map(o => [o.start, o.end, o.protein]), [[1, 9, 'PK']], 'with any codon, the frame start opens an ORF');
  assert.ok(!/first ATG after a stop codon|Any codon after a stop codon|from one stop codon to the next/.test(html + js));
  assert.match(html, /<option value="ATG" selected>The first ATG in the frame or after a stop codon<\/option><option value="any">The start of the frame or the codon after a stop codon<\/option>/);
  const atg = P.runOperation('orfs', 'ATGAAACCCGGGTAA', { minAminoAcids: 3 });
  assert.match(atg.summary, /An ORF starts at the first ATG \(AUG\) read in its frame, counted from the start of the frame or from the last stop codon, and runs to the next stop codon\. Other start codons are not used\./);
  assert.match(P.runOperation('orfs', 'CCCAAATAAGGG', { minAminoAcids: 2, start: 'any' }).summary, /An ORF starts at the first codon of its frame or at the codon after a stop codon, and runs to the next stop codon\./);
  said('from the first ATG read in its frame, counted from the start of the frame or from the last stop codon');
});

test('tools on a pasted sequence run in the worker, say so first, and keep focus on the button', () => {
  const run = body('runSequence');
  assert.match(js, /for \(const button of document\.querySelectorAll\('\[data-op\]'\)\) button\.onclick = \(\) => runSequence\(button\.dataset\.op\);/);
  const working = run.indexOf("seqStatus('Working on this device…')"), spawned = run.indexOf('spawn()'), posted = run.indexOf("worker.postMessage({ type: 'sequence', kind, text, options: chosen })");
  assert.ok(working > 0 && spawned > working && posted > spawned, 'the working message is shown before the worker starts');
  assert.ok(!/\.disabled\s*=/.test(run), 'no button is disabled during the run, so focus is not lost');
  assert.match(run, /if \(working\) \{ seqStatus\('Still working on the previous request\. Wait for it to finish\.'\); return; \}/);
  assert.match(run, /worker\.onerror = worker\.onmessageerror = event => \{ event\.preventDefault\?\.\(\); if \(done\(\)\) here\(\); \};/, 'without a worker the tool runs on the page');
  assert.match(run, /SEQUENCE_TIMEOUT_MS/);
  assert.equal(P.SEQUENCE_TIMEOUT_MS, 120000);
  // The page never calls a sequence tool directly in a click handler.
  assert.equal(js.match(/runOperation\(/g).length, 2, 'one definition and one fallback call');
  assert.match(worker, /import \{ runOperation[^}]*\} from '\.\/tools\.js';/);
  assert.match(worker, /data\?\.type === 'sequence'/);
  assert.equal(js.match(/new Worker\(/g).length, 1);
});

test('restriction mapping near the paste limit is quick enough to wait for, and unchanged in result', () => {
  let state = 9;
  const letters = Array.from({ length: 200000 }, () => 'ACGT'[(state = (Math.imul(state, 1103515245) + 12345) >>> 0) >>> 30]).join('');
  const sequence = letters.repeat(10);
  assert.equal(sequence.length, T.TOOL_LIMITS.pasteBases);
  const started = performance.now();
  const sites = T.restrictionSites(sequence);
  const elapsed = performance.now() - started;
  // The round 1 search took several seconds for this input. This bound is loose on purpose.
  assert.ok(elapsed < 4000, 'restriction map of 2,000,000 letters took ' + Math.round(elapsed) + ' ms');
  for (const [name, site] of [['EcoRI', 'GAATTC'], ['AluI', 'AGCT'], ['NotI', 'GCGGCCGC']]) {
    let count = 0;
    for (let at = letters.indexOf(site); at >= 0; at = letters.indexOf(site, at + 1)) count += 1;
    const across = (letters.slice(-site.length + 1) + letters.slice(0, site.length - 1)).includes(site) ? 1 : 0;
    assert.equal(sites.find(row => row.name === name).count, count * 10 + across * 9, name);
  }
});

test('molecular weight and Tm on the page repeat the engine values and state their assumptions', () => {
  const o = ref.oligos.find(x => !x.selfcomp && x.seq.length >= 18 && x.seq.length <= 25);
  const r = P.runOperation('oligo', o.seq);
  assert.equal(r.title, 'Molecular weight and melting temperature');
  const cell = label => r.table.rows.find(row => row[0] === label)[1];
  const fix = (value, digits) => value.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits });
  assert.equal(cell('Molecular weight with a 5′ phosphate'), fix(o.mw, 2) + ' g/mol');
  assert.equal(cell('Molecular weight with a 5′ hydroxyl'), fix(o.mw - 79.9799, 2) + ' g/mol');
  assert.equal(cell('Melting temperature'), fix(o.tm, 1) + ' °C');
  assert.equal(cell('Length'), o.seq.length + ' letters');
  assert.equal(cell('Equals its reverse complement'), 'No');
  assert.match(r.brief, new RegExp('Molecular weight ' + fix(o.mw, 2).replace('.', '\\.') + ' g/mol\\. Melting temperature ' + fix(o.tm, 1).replace('.', '\\.') + ' °C\\.$'));
  assert.match(r.summary, /one linear strand of DNA as entered, with a 5′ phosphate, from average atomic masses\. The melting temperature is a nearest-neighbour estimate for the strand paired with its exact complement, at 25 nM of each strand and 50 mM sodium, without magnesium\. It is not a measured value\./);
  const fields = Object.fromEntries(r.text.trimEnd().split('\n').map(row => row.split('\t')));
  assert.ok(Math.abs(Number(fields.molecular_weight_5_phosphate) - o.mw) < 1e-6 && Math.abs(Number(fields.melting_temperature_celsius) - o.tm) < 1e-9);
  assert.equal(P.runOperation('oligo', 'GAATTCGAATTC').table.rows.find(row => row[0] === 'Equals its reverse complement')[1], 'Yes');
  // Where no Tm is calculated the reason is given, and the weight still is.
  const long = P.runOperation('oligo', 'ACGT'.repeat(20));
  assert.match(long.brief, /Molecular weight [\d,.]+ g\/mol\. Melting temperature not calculated\. The melting temperature is calculated for 8 to 60 letters\. This sequence has 80\.$/);
  assert.ok(!long.table.rows.some(row => row[0] === 'Melting temperature'));
  assert.match(P.runOperation('oligo', 'ACGUACGUACGU').brief, /not calculated\. The melting temperature uses DNA parameters\. Convert the sequence to DNA first\.$/);
  assert.match(P.runOperation('oligo', 'ACGUACGUACGU').summary, /one linear strand of RNA/);
  assert.throws(() => P.runOperation('oligo', 'ACGTNACGT'), error => error.name === 'ToolError' && /Molecular weight needs A, C, G and T only/.test(error.message));
  // The formula and every assumed value are on the page, and they are the values the engine uses.
  said('Tm = 1000 × ΔH ÷ (ΔS + R × ln C) − 273.15');
  said('Allawi and SantaLucia (1997)');
  said('0.368 × (N − 1) × ln [Na+] is added to ΔS (SantaLucia 1998)');
  said('R is ' + T.TM_CONDITIONS.gasConstant + ' cal/(K·mol)');
  said('with ' + T.TM_CONDITIONS.oligoNanomolar + ' nM of each strand, so C is ' + (T.TM_CONDITIONS.oligoNanomolar - T.TM_CONDITIONS.complementNanomolar / 2) + ' nM');
  said('C is ' + T.TM_CONDITIONS.oligoNanomolar + ' nM and 1.4 is subtracted from ΔS');
  said('Sodium is ' + T.TM_CONDITIONS.sodiumMillimolar + ' mM');
  said('There is no magnesium, no mismatch and no overhanging end.');
  said('for ' + T.TOOL_LIMITS.oligoMin + ' to ' + T.TOOL_LIMITS.oligoMax + ' letters of DNA');
  said('minus one water (18.0153) for each bond, for one linear strand with a 5′ phosphate');
  said('Subtracting ' + T.PHOSPHATE.toFixed(2) + ' gives the weight with a 5′ hydroxyl');
});

test('GC windows on the page give an accessible table with a bar for each window', () => {
  const e = ref.windows.find(x => x.window === 64 && x.step === 16);
  const r = P.runOperation('windows', ref.windowSeq, { window: 64, step: 16 });
  assert.deepEqual(r.table.head, ['Window', 'Start', 'End', 'GC', 'GC skew', 'GC bar']);
  assert.equal(r.table.caption, 'GC and GC skew in windows');
  assert.equal(r.table.rows.length, e.rows.length);
  for (const [i, [start, end, gc, skew]] of e.rows.entries()) {
    const row = r.table.rows[i];
    assert.deepEqual(row.slice(0, 3), [String(i + 1), start.toLocaleString('en-US'), end.toLocaleString('en-US')]);
    assert.equal(row[3], P.percent(gc));
    assert.equal(row[4], skew.toLocaleString('en-US', { minimumFractionDigits: 3, maximumFractionDigits: 3 }));
    assert.ok(Math.abs(row[5].bar - gc) < 1e-12 && row[5].bar >= 0 && row[5].bar <= 1, 'the bar is the GC fraction');
  }
  const lines = r.text.trimEnd().split('\n').map(row => row.split('\t'));
  assert.deepEqual(lines[0], ['window', 'start', 'end', 'g', 'c', 'acgt_letters', 'gc_fraction', 'gc_skew']);
  assert.equal(lines.length, e.rows.length + 1);
  assert.match(r.brief, new RegExp('^3,217 letters of DNA read\\. ' + e.rows.length + ' windows of 64 letters, one every 16 letters\\. GC ranges from \\d+\\.\\d\\d% to \\d+\\.\\d\\d%\\.$'));
  assert.match(r.summary, /GC is \(G \+ C\) ÷ \(A \+ C \+ G \+ T \+ U\) in the window\. GC skew is \(G − C\) ÷ \(G \+ C\)\. Ambiguity codes are left out of both\./);
  const short = P.runOperation('windows', 'GGCCA', { window: 2, step: 2 });
  assert.match(short.summary, /The last window is shorter: 1 letter\./);
  assert.deepEqual(short.table.rows[2].slice(0, 5), ['3', '5', '5', '0.00%', 'Not calculated']);
  assert.deepEqual(P.runOperation('windows', 'NNNN', { window: 2, step: 2 }).table.rows[0].slice(3), ['Not calculated', 'Not calculated', { bar: 0 }]);
  assert.match(P.runOperation('windows', 'NNNN', { window: 2, step: 2 }).brief, /GC is not calculated/);
  assert.throws(() => P.runOperation('windows', 'ACGT', { window: NaN, step: 1 }), error => error.name === 'ToolError' && /^Window size must be a whole number/.test(error.message));
  // Bars are drawn by a progress element that is hidden from assistive technology: the numbers are in the cells beside it.
  assert.match(js, /const bar = el\('progress'\); bar\.max = 1; bar\.value = value\.bar; bar\.setAttribute\('aria-hidden', 'true'\);/);
  assert.match(css, /#tools progress\{[^}]*accent-color:var\(--gold\)/);
  said('up to ' + T.TOOL_LIMITS.windowsListed.toLocaleString('en-US') + ' windows');
  for (const id of ['gcWindow', 'gcStep']) assert.match(html, new RegExp('<label for="' + id + '">[^<]+</label>\\s*<input type="number" id="' + id + '" min="1" step="1" value="100"'));
});

test('a protein file gets a protein view: counts by letter, a stated reason, and no nucleotide rows', async () => {
  const e = ref.files.protein;
  const v = await view(fs.readFileSync(new URL('sample.protein.fasta', here)), 'p.faa', { k: 2, motif: 'ACG' });
  const cell = label => v.rows.find(row => row[0] === label)?.[1];
  assert.deepEqual([cell('Format'), cell('Sequence type'), cell('Records'), cell('Total letters')], ['FASTA', 'Protein', String(e.records), e.letters.toLocaleString('en-US')]);
  for (const label of ['GC', 'CpG observed/expected', 'Ambiguity codes']) assert.equal(cell(label), undefined, label);
  assert.equal(v.compositionCaption, 'Amino-acid composition');
  assert.deepEqual(Object.fromEntries(v.composition.slice(0, -1).map(row => [row[0], Number(row[1].replaceAll(',', ''))])), e.counts);
  assert.deepEqual(v.composition.at(-1), ['Invalid characters', '0', '0.00%']);
  const only = [...'EFILPQ'].reduce((sum, letter) => sum + e.counts[letter], 0);
  assert.ok(v.typeNote.startsWith('This file is read as protein. E, F, I, L, P and Q are amino-acid letters that are not nucleotide codes, and they are ' + P.percent(only / e.letters) + ' of its sequence characters. Above 10.00% a FASTA file is read as protein.'));
  assert.match(v.headline, /^Analysis finished\. Protein FASTA\. 73 records, [\d,]+ letters\. 2 warnings below\.$/);
  assert.deepEqual(v.warnings.slice(-1), ['k-mers and motif matches are counted for DNA and RNA only. They were not counted for this protein file.']);
  assert.deepEqual([v.kmers, v.motif, v.motifTable, v.dinucleotides, v.quality], [null, null, null, null, null]);
  const gapped = await view(Buffer.from('>p\nMKV-LEFP\n'), 'aln.fa');
  assert.match(gapped.warnings[0], /^1 character on a sequence line is not a letter or \*\. The first is "-" on line 2, in record 1\. Invalid characters are counted in lengths and letter totals\.$/);
  const dna = await view(fs.readFileSync(new URL('sample.fasta', here)), 's.fa');
  assert.deepEqual([dna.typeNote, dna.compositionCaption, dna.rows.find(row => row[0] === 'Sequence type')[1]], ['', 'Composition', 'DNA or RNA']);
  assert.match(js, /show\(ui\.typeNote, !!view\.typeNote\)/);
  said('A protein FASTA file is recognised and reported as protein.');
  said('more than 10% of its sequence characters');
  assert.ok(!visible.includes('Protein FASTA is not supported'));
});

test('file results show line endings, CpG, dinucleotides and motif positions with their record', async () => {
  const e = ref.files.fasta;
  const v = await view(fs.readFileSync(new URL('sample.fasta', here)), 'sample.fasta', { motif: 'GANTC' });
  const cell = label => v.rows.find(row => row[0] === label)[1];
  assert.match(cell('Line endings'), /^Mixed: [\d,]+ LF, [\d,]+ CRLF$/);
  assert.equal(cell('CpG observed/expected'), e.cpg.toFixed(3) + ' from ' + e.dinucleotides.CG.toLocaleString('en-US') + ' CG pairs');
  assert.deepEqual(v.dinucleotides.rows.map(row => [row[0], Number(row[1].replaceAll(',', ''))]), Object.entries(e.dinucleotides).sort(([x], [y]) => 'ACGT'.indexOf(x[0]) * 4 + 'ACGT'.indexOf(x[1]) - 'ACGT'.indexOf(y[0]) * 4 - 'ACGT'.indexOf(y[1])));
  assert.match(v.dinucleotides.note, /A pair never spans two records, and a pair with any other letter is skipped\. CpG observed\/expected is the number of CG pairs × the number of A, C, G and T\/U letters ÷ \(C letters × G letters\), from the totals of the whole file\.$/);
  assert.deepEqual(v.motifTable.map(row => [Number(row[0]), row[1], Number(row[2].replaceAll(',', '')), Number(row[3].replaceAll(',', '')), row[4] === '±' ? 'both' : row[4]]), e.motifs.GANTC.first);
  assert.match(v.motif, new RegExp('^' + e.motifs.GANTC.total.toLocaleString('en-US') + ' matches of GANTC on both strands\\. .* Every match is listed, in file order\\. Positions are counted from 1 inside each record\\.$'));
  const many = await view(fs.readFileSync(new URL('sample.fasta', here)), 'sample.fasta', { motif: 'ACG' });
  assert.match(many.motif, /The first 2,000 matches are listed, in file order\. Positions are counted from 1 inside each record\.$/);
  assert.equal(many.motifTable.length, T.TOOL_LIMITS.hitsListed);
  const none = await view(Buffer.from('>a\nAAAA\n'), 'a.fa', { motif: 'GGG' });
  assert.deepEqual([none.motifTable, /listed/.test(none.motif)], [null, false]);
  assert.equal((await view(Buffer.from('\u00ef\u00bb\u00bf>a\rACGT\r', 'latin1'), 'mac.fa')).rows.find(row => row[0] === 'Line endings')[1], 'CR, after a UTF-8 byte-order mark');
  assert.equal((await view(Buffer.from('>a\r\nACGT\r\n'), 'win.fa')).rows.find(row => row[0] === 'Line endings')[1], 'CRLF');
  assert.equal((await view(Buffer.from('>a'), 'one.fa')).rows.find(row => row[0] === 'Line endings')[1], 'None: the text is one line');
  assert.equal((await view(Buffer.from('>a\nAATT\n'), 'at.fa')).rows.find(row => row[0] === 'CpG observed/expected')[1], 'Not calculated: no C or no G letters');
  // An identifier from the file is shown as text, with control characters replaced.
  const odd = await view(Buffer.from('> desc only\nACG\n>x\u0007y\nACG\n'), 'odd.fa', { motif: 'ACG' });
  assert.deepEqual(odd.motifTable.map(row => row[1]), ['(no identifier)', 'x\ufffdy']);
  assert.match(js, /fill\(ui\.motifBox, \{ caption: 'Motif matches', head: \['Record', 'Identifier', 'Start', 'End', 'Strand'\], rows: view\.motifTable \}\)/);
  assert.match(js, /ui\.saveMotif\.onclick = \(\) => save\('motif', 'motif-matches', '\.tsv', 'text\/tab-separated-values'\)/);
});

test('the clean-up message says what was read, written and not found, and the controls are wired', () => {
  const base = { records: 91, written: 5, letters: 1234, outputBytes: 2048, seconds: 0.5, passes: 1, width: 60, uppercase: false, idsGiven: 0, idsFound: 0, idsMissing: [], idsMissingCount: 0 };
  assert.equal(P.rewriteNote(base), 'Read 91 records and wrote 5 records with 1,234 letters (2 KiB) in 0.50 s. Line endings are LF. Each line holds up to 60 letters. Letters were copied unchanged. ');
  assert.equal(P.rewriteNote({ ...base, written: 1, letters: 1, passes: 2, width: 0, uppercase: true, idsGiven: 7, idsFound: 5, idsMissing: ['missing_one', 'rec\u202e1'], idsMissingCount: 2 }),
    'Read 91 records and wrote 1 record with 1 letter (2 KiB) in 0.50 s, reading the file twice. Line endings are LF. Each line holds one whole sequence. Letters were changed to uppercase. ' +
    '5 of 7 listed identifiers were found. Not found: missing_one, rec\ufffd1. ');
  assert.match(P.rewriteNote({ ...base, idsGiven: 80, idsFound: 0, idsMissing: Array.from({ length: 50 }, (_, i) => 'id' + i), idsMissingCount: 80 }), /Not found: id0, .*id49 and 30 more\. $/);
  assert.equal(P.cleanName('genome.v2.fa.gz'), 'genome.v2.clean.fasta');
  assert.match(js, /void writeJob\('rewrite', \{ width, uppercase: ui\.cleanUpper\.checked, idText: ui\.idList\.value, contains: ui\.idContains\.value, minLength: lengths\[0\], maxLength: lengths\[1\] \},/);
  assert.match(js, /'No record passed the filters\. ' \+ \(saved \? 'The file you chose is empty\.' : 'Nothing was downloaded\.'\)/);
  // Both writers use the save-file picker when there is one, and warn before holding a large result in memory.
  const write = js.slice(js.indexOf('async function writeJob('), js.indexOf('ui.convert.onclick'));
  assert.match(write, /window\.showSaveFilePicker\(\{ suggestedName: name,/);
  assert.match(write, /if \(needsMemoryWarning\(source\.size, gzip\)\)/);
  assert.match(js, /memoryAccepted === 'rewrite' \? inMemoryLabel\('rewrite'\) : 'Clean up or filter FASTA'/);
  assert.equal(P.inMemoryLabel('rewrite'), 'Clean up in memory');
  assert.match(html, /<button type="button" id="rewrite" disabled>Clean up or filter FASTA<\/button>/);
  for (const id of ['cleanUpper', 'idList', 'idContains', 'minLength', 'maxLength']) assert.match(body('update'), new RegExp('ui\\.' + id + '\\b'), id + ' is locked during a run');
});

test('Privacy and limits: every new statement is true of the code', () => {
  said('LF, CRLF or CR line endings, with or without a UTF-8 byte-order mark');
  said('UTF-16 text');
  said('The first ' + T.TOOL_LIMITS.hitsListed.toLocaleString('en-US') + ' matches are listed with their record and position.');
  said('It also keeps the first ' + T.TOOL_LIMITS.hitsListed.toLocaleString('en-US') + ' motif matches. The total number of matches is always exact.');
  said('A run that reports no progress for two minutes is stopped. Progress is reported for compressed input and for decompressed output.');
  assert.match(js, /end\('Stopped after two minutes without progress\. Check the original file and try again\.', true\);\s*\}, 120000\)/);
  // Round 3: the sentence about writing to a chosen file says what was run, and no more.
  said('When the browser offers a save-file picker, FASTQ to FASTA and Clean up or filter FASTA ask for an output file first and write the result to it piece by piece.');
  assert.ok(!visible.includes('write straight to a file'), 'the unverified wording is gone');
  said('over ' + P.size(P.MEMORY_WARNING.plainBytes) + ', or over ' + P.size(P.MEMORY_WARNING.gzipBytes) + ' compressed');
  said('With a length range it reads the file twice and keeps one bit for each record between the two passes.');
  assert.match(worker, /keep\[measured >> 3\] \|= 1 << \(measured & 7\)/);
  said('Identifiers longer than ' + T.TOOL_LIMITS.idBytes.toLocaleString('en-US') + ' bytes are never matched.');
  said('GC windows are limited to ' + T.TOOL_LIMITS.windowsListed.toLocaleString('en-US') + ' for one run.');
  said('Tools on a pasted sequence run in the background when the browser can start a worker, and one that has not finished there after two minutes is stopped.');
  said('The identifier of a record is its header line up to the first space or tab. Identifiers are compared exactly, including upper and lower case.');
  said('It removes a byte-order mark, blank lines, spaces and tabs inside sequences, and spaces and tabs at the end of header lines.');
  said('It stops when a sequence line holds a control character or a “>”.');
  said('It describes the file as a whole and does not locate CpG islands.');
  said('the motif download includes record identifiers');
  said('Measured limits and timings are not yet published for this page.');
  said('filtering or trimming of FASTQ');
  // Nothing on the page sends data anywhere: the worker still has no fetch, and the page has one, for the example file.
  assert.ok(!/\bfetch\(/.test(worker) && js.match(/\bfetch\(/g).length === 1);
  // Preserve existing links and verify both Release 13 sections in page order.
  assert.deepEqual([...html.matchAll(/<section id="(\w+)"/g)].map(match => match[1]), ['analyse', 'sequence', 'inspect', 'compare', 'privacy']);
});
