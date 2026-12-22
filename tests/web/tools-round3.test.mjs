// Sequence tools and Large files, round 3: fixes for the independent reviewers'
// findings. GC windows that never start past the end, FASTQ to FASTA refusing a
// quality line of the wrong length, a hint for pasted protein, formula-safe TSV
// cells, a limit on the result held in memory, and page wording that says only
// what was checked. No network and no browser.
// Window reference values come from reference-windows.py (standard-library
// Python, a plain walk over the windows) -> reference-windows.json.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import zlib from 'node:zlib';
import { distURL, dataURL, siteText } from './site.mjs';
const T = await import(new URL('core/seqtools.js', distURL));
const P = await import(new URL('tools.js', distURL));
const W = await import(new URL('tools-worker.js', distURL));

const here = dataURL;
const read = siteText;
const html = read('tools.html'), js = read('tools.js'), worker = read('tools-worker.js');
const visible = html.replace(/<script[\s\S]*?<\/script>/g, '').replace(/<[^>]+>/g, ' ').replace(/&amp;/g, '&').replace(/&gt;/g, '>').replace(/\s+/g, ' ');
const said = text => assert.ok(visible.includes(text), 'page should say: ' + text);
const toolError = pattern => error => { assert.equal(error.name, 'ToolError', error.stack); assert.match(error.message, pattern); return true; };
const asFile = (data, name = 'input.fasta') => new File([data], name);
const fixed = { now: () => 0, clock: () => new Date('2026-12-20T00:00:00Z') };
const MiB = 1024 * 1024;
// A small repeatable generator, so that a failure can be run again.
function random(seed) { let s = seed; return n => { s = (Math.imul(s, 1103515245) + 12345) & 0x7fffffff; return s % n; }; }

let copies = 0;
async function inWorker(message) {
  const posted = [];
  class Scope {}
  let closed;
  const finished = new Promise(resolve => { closed = resolve; });
  const self = Object.assign(new Scope(), { postMessage: data => posted.push(data), close: closed });
  const saved = [globalThis.WorkerGlobalScope, globalThis.self];
  globalThis.WorkerGlobalScope = Scope; globalThis.self = self;
  try {
    await import(new URL('tools-worker.js?round3=' + (copies += 1), distURL));
    self.onmessage({ data: message });
    await finished;
  } finally { [globalThis.WorkerGlobalScope, globalThis.self] = saved; }
  return posted;
}

// ------------------------------------------------------------- GC windows --
const windowRef = JSON.parse(fs.readFileSync(new URL('reference-windows.json', here), 'utf8')).cases;

test('GC windows equal the independent Python walk for every window, step and length, and none starts past the end', () => {
  assert.ok(windowRef.length > 3000);
  assert.ok(windowRef.filter(e => e.step > e.window).length > 1000, 'steps larger than the window are covered');
  for (const e of windowRef) {
    const label = `length ${e.seq.length}, window ${e.window}, step ${e.step}`;
    const found = T.gcWindows(e.seq, { window: e.window, step: e.step });
    assert.deepEqual(found.rows.map(r => [r.start, r.end, r.g, r.c, r.unambiguous, r.gc, r.skew]), e.rows, label);
    for (const row of found.rows) {
      assert.ok(row.start >= 1 && row.start <= e.seq.length && row.end >= row.start && row.end <= e.seq.length, label + ': a window lies inside the sequence');
      for (const value of Object.values(row)) assert.ok(value === null || Number.isFinite(value), label + ': every value is a number or null');
    }
  }
});

test('GC windows: the reviewer\'s cases give no bogus last window', () => {
  const spans = (seq, window, step) => T.gcWindows(seq, { window, step }).rows.map(r => [r.start, r.end]);
  assert.deepEqual(spans('ACGTACGTAC', 4, 10), [[1, 4]]);
  assert.deepEqual(spans('ACGTACGTAC', 4, 6), [[1, 4], [7, 10]]);
  assert.deepEqual(spans('ACGTACGTA', 4, 6), [[1, 4], [7, 9]]);
  assert.deepEqual(spans('ACGT'.repeat(17), 26, 130), [[1, 26]]);
  assert.deepEqual(spans('ACGTACGTACG', 4, 2), [[1, 4], [3, 6], [5, 8], [7, 10], [9, 11]]);
  assert.deepEqual(spans('ACG', 10, 50), [[1, 3]]);
});

test('GC windows on the page: no NaN in the table or the download, and uncovered letters are stated', () => {
  for (const e of windowRef.filter((_, i) => i % 7 === 0 || i < 3)) {
    const label = `length ${e.seq.length}, window ${e.window}, step ${e.step}`;
    const r = P.runOperation('windows', e.seq, { window: e.window, step: e.step });
    assert.ok(!/NaN|undefined|Infinity/.test(r.text + r.summary + JSON.stringify(r.table)), label);
    const lines = r.text.split('\n').slice(1, -1).map(row => row.split('\t'));
    assert.equal(lines.length, e.rows.length, label);
    assert.equal(r.table.rows.length, e.rows.length, label);
    lines.forEach((cells, i) => {
      const [start, end, g, c, acgt, gc, skew] = e.rows[i];
      assert.deepEqual(cells, [String(i + 1), String(start), String(end), String(g), String(c), String(acgt), gc === null ? '' : String(gc), skew === null ? '' : String(skew)], label);
    });
    assert.ok(!/shorter: (0|-)/.test(r.summary), label + ': ' + r.summary);
    const last = e.rows.at(-1), lastLength = last[1] - last[0] + 1;
    assert.equal(r.summary.includes('The last window is shorter: ' + lastLength.toLocaleString('en-US') + (lastLength === 1 ? ' letter. ' : ' letters. ')), lastLength < e.window, label);
    const note = 'The step is larger than the window, so ' + e.uncovered.toLocaleString('en-US') + (e.uncovered === 1 ? ' letter is' : ' letters are') + ' in no window. ';
    assert.equal(r.summary.includes(note), e.uncovered > 0, label + ': ' + r.summary);
    if (!e.uncovered) assert.ok(!r.summary.includes('in no window'), label);
  }
  const r = P.runOperation('windows', 'ACGT'.repeat(17), { window: 26, step: 130 });
  assert.match(r.summary, /^68 letters of DNA read\. 1 window of 26 letters, one every 130 letters\. GC ranges from 50\.00% to 50\.00%\. The step is larger than the window, so 42 letters are in no window\. /);
  assert.equal(r.text, 'window\tstart\tend\tg\tc\tacgt_letters\tgc_fraction\tgc_skew\n1\t1\t26\t6\t7\t26\t0.5\t' + String(-1 / 13) + '\n');
  said('Every window starts inside the sequence.');
  said('With a step larger than the window, the letters between two windows are in no window, and the result says how many.');
  assert.ok(!visible.includes('A last, shorter window covers the letters that are left.'), 'the statement that was false for a large step is gone');
});

// -------------------------------------------------------- FASTQ to FASTA --
const convertText = (text, size = 1 << 20) => {
  const data = Buffer.from(text, 'latin1'), c = T.createFastqToFasta({ width: 0 }), out = [];
  for (let i = 0; i < data.length; i += size) out.push(Buffer.from(c.push(data.subarray(i, i + size))));
  const end = c.finish(); out.push(Buffer.from(end.tail));
  return { text: Buffer.concat(out).toString('latin1'), records: end.records };
};
const scanText = text => { const s = T.createScanner(); s.push(Buffer.from(text, 'latin1')); return s.finish(); };

test('FASTQ to FASTA refuses a quality line that is longer than its sequence, with the words Analyse file uses', async () => {
  const cases = [
    ['@a\nACGT\n+\nIIIIII\n@b\nAC\n+\nII\n', 'Record 1 has 4 bases but 6 quality values.'],
    ['@a\nACGT\n+\nIIII\n@b\nAC\n+\nIII\n', 'Record 2 has 2 bases but 3 quality values.'],
    ['@a\nACGT\n+\nIIIII', 'Record 1 has 4 bases but 5 quality values.'],
    ['@a\r\nACGT\r\n+\r\nIIIII\r\n', 'Record 1 has 4 bases but 5 quality values.'],
    ['@a\nAC\nGT\n+\nII\nIII\n', 'Record 1 has 4 bases but 5 quality values.'],
    ['@a\n\n+\nI\n', 'Record 1 has 0 bases but 1 quality values.'],
  ];
  for (const [text, message] of cases) {
    const exact = error => { assert.equal(error.name, 'ToolError'); assert.equal(error.message, message); return true; };
    assert.throws(() => scanText(text), exact, 'Analyse: ' + JSON.stringify(text));
    for (const size of [1, 2, 3, 5, 1 << 20]) assert.throws(() => convertText(text, size), exact, 'Convert at ' + size + ': ' + JSON.stringify(text));
    await assert.rejects(W.convertFile(asFile(text, 'r.fq'), { width: 0 }, { write: async () => {} }, fixed), exact);
    await assert.rejects(W.convertFile(asFile(zlib.gzipSync(text), 'r.fq.gz'), { width: 0 }, { write: async () => {} }, fixed), toolError(new RegExp('^' + message.replace(/\./g, '\\.'))));
  }
  // Well-formed records, including a quality line that starts with @ or +, still convert.
  assert.deepEqual(convertText('@a\nACGT\n+\n@III\n@b\nAC\n+a\n+I\n'), { text: '>a\nACGT\n>b\nAC\n', records: 2 });
  assert.deepEqual(convertText('@a\nACGT\n+\nII\nII\n'), { text: '>a\nACGT\n', records: 1 }, 'a quality value wrapped over two lines is complete');
});

test('FASTQ to FASTA accepts and refuses exactly the files that Analyse file does', () => {
  const r = random(20261220), pick = list => list[r(list.length)];
  let refusedLong = 0, accepted = 0, refused = 0;
  for (let i = 0; i < 6000; i += 1) {
    let text = '';
    const records = 1 + r(3);
    for (let k = 0; k < records; k += 1) {
      const length = r(6), nl = pick(['\n', '\n', '\r\n', '\r']);
      const seq = Array.from({ length }, () => pick([...'ACGTN'])).join('');
      const quality = Array.from({ length: r(10) < 6 ? length : r(8) }, () => pick([...'I5!@+>#'])).join('');
      text += '@r' + k + nl + (r(8) ? seq : seq.slice(0, 2) + nl + seq.slice(2)) + nl + '+' + nl +
        (r(8) ? quality : quality.slice(0, 2) + nl + quality.slice(2)) + (k === records - 1 && r(3) === 0 ? '' : nl);
      if (r(20) === 0) text += nl;
    }
    const outcome = run => { try { return { ok: true, records: run().records }; } catch (error) { assert.equal(error.name, 'ToolError', error.stack); return { ok: false, message: error.message }; } };
    const analysed = outcome(() => scanText(text)), converted = outcome(() => convertText(text, 1 + r(9)));
    assert.equal(converted.ok, analysed.ok, JSON.stringify(text) + ' -> ' + JSON.stringify([analysed, converted]));
    if (analysed.ok) { accepted += 1; assert.equal(converted.records, analysed.records, JSON.stringify(text)); }
    else {
      refused += 1;
      const long = /has (\d+) bases but (\d+) quality values/.exec(analysed.message);
      // A quality line that is too long gets the same sentence from both. One that is cut short at the end of the file is "incomplete" in Convert.
      if (long && Number(long[2]) > Number(long[1])) { refusedLong += 1; assert.equal(converted.message, analysed.message, JSON.stringify(text)); }
    }
  }
  assert.ok(accepted > 500 && refused > 500 && refusedLong > 200, `enough of each: ${accepted} accepted, ${refused} refused, ${refusedLong} with a long quality line`);
});

// ----------------------------------------------------------- pasted input --
test('pasted protein gets a clear hint and is never read silently as DNA', () => {
  // A letter that is no nucleotide code: refused, and the message says why it may be protein.
  for (const [text, letter, at] of [['MKVLAAGIVG', 'L', 4], ['>p\nMSTEQ', 'E', 4], ['ACGTF', 'F', 5], ['mkvqa', 'Q', 4], ['ACGJ', 'J', 4], ['ACGTX', 'X', 5], ['ACGZ', 'Z', 4], ['ACGO', 'O', 4], ['ACGIT', 'I', 4], ['PACGT', 'P', 1]]) {
    assert.throws(() => P.runOperation('translate', text), toolError(new RegExp(`^"${letter}" at position ${at} is not a nucleotide code\\. ${letter} is an amino-acid letter, so this may be a protein sequence\\. The sequence box works on DNA and RNA only\\.$`)), text);
  }
  // Other characters are refused without a guess about protein.
  for (const [text, shown] of [['ACGT-ACGT', '-'], ['ACG*', '\\*'], ['ACG.T', '\\.'], ['ACG?T', '\\?']]) {
    assert.throws(() => T.cleanSequence(text), toolError(new RegExp(`^"${shown}" at position \\d is not a nucleotide code\\.$`)), text);
  }
  // A protein written only with letters that are also nucleotide codes: the result carries the hint, in the announced line too.
  const hint = n => new RegExp(`^${n} letters of DNA read\\. Check the input: \\d+ of them are ambiguity codes other than N, which is more than half\\. If this is a protein sequence, this result is not meaningful, because the sequence box reads every letter as a DNA or RNA code\\.( |$)`);
  for (const protein of ['MKV', 'MKVHGSTAWRNDYVKHMSGGDRW', 'MSKGAVHRDYWTNGSKDVHRAMCKY']) {
    for (const kind of ['translate', 'composition', 'revcomp', 'orfs', 'windows', 'sites']) {
      const r = P.runOperation(kind, protein, { minAminoAcids: 1, window: 5, step: 5 });
      assert.match(r.brief, hint(protein.length), kind + ' ' + protein);
      assert.match(r.summary, hint(protein.length), kind + ' ' + protein);
    }
  }
  assert.match(P.runOperation('translate', 'MKV').brief, /Check the input: 3 of them are ambiguity codes/);
  // DNA and RNA are not flagged: plain letters, runs of N, and a few ambiguity codes.
  for (const dna of ['ACGT', 'ACGTACGTNNNNNNNNNNNNNNNN', 'NNNN', 'ACGURYACGU', 'ACGTRYKM', 'GATTACA', P.EXAMPLE_SEQUENCE]) {
    const r = P.runOperation('composition', dna);
    assert.ok(!r.summary.includes('Check the input'), dna);
    assert.equal(T.proteinLikeLetters(T.cleanSequence(dna)), 0, dna);
  }
  assert.equal(T.proteinLikeLetters('MKV'), 3);
  assert.equal(T.proteinLikeLetters('ACRY'), 0, 'exactly half is not more than half');
  assert.equal(T.proteinLikeLetters('ARYK'), 3);
  assert.equal(T.PROTEIN_HINT_SHARE, 0.5);
  said('A protein sequence is refused when it has a letter that is not a nucleotide code, such as E, F, I, L, P or Q.');
  said('when more than half of the letters are ambiguity codes other than N, the result says so and asks you to check the input.');
});

test('the page lists everything that is ignored in pasted input, and the engine ignores nothing else', () => {
  said('These are ignored: FASTA header lines, which start with “>”, comment lines, which start with “;”, digits, spaces, tabs and line breaks. Any other character that is not an IUPAC nucleotide code is refused with its position.');
  assert.ok(!visible.includes('FASTA header lines, digits and spaces are ignored.'), 'the incomplete list is gone');
  // Each listed thing is ignored.
  assert.equal(T.cleanSequence('>header EFILPQ\n;comment EFILPQ =1\n 1 acgt\t10\r\nACGT 20\r;second comment\n>next\nNN\n'), 'ACGTACGTNN');
  assert.equal(T.cleanSequence(';c\nacgu 12\n'), 'ACGU');
  assert.equal(T.cleanSequence('>h\n;c\n1 ACGT 5\n'), 'ACGT');
  // Every other printable ASCII character is refused: nothing else is dropped without a message.
  const allowed = new Set('ACGTURYSWKMBDHVNacgturyswkmbdhvn0123456789 ');
  for (let code = 33; code < 127; code += 1) {
    const ch = String.fromCharCode(code);
    if (allowed.has(ch)) continue;
    assert.throws(() => T.cleanSequence('ACG' + ch + 'ACG'), toolError(/at position 4 is not a nucleotide code\./), JSON.stringify(ch));
  }
  // ">" and ";" are ignored only at the start of a line.
  assert.throws(() => T.cleanSequence('AC;GT'), toolError(/^";" at position 3 is not a nucleotide code\.$/));
  assert.throws(() => T.cleanSequence(' >id\nACGT'), toolError(/^">" at position 1 is not a nucleotide code\.$/));
});

// ------------------------------------------------------------- TSV cells --
const DANGEROUS = ['=HYPERLINK("http://example.invalid","x")', '=cmd|calc!A0', '+1+1', '-2+3', '@SUM(A1)', "'=1+1", "''", '=', '+', '-', '@', "'"];
const cellsOf = (tsv, column) => tsv.split('\n').filter(row => row && !row.startsWith('#')).slice(1).map(row => row.split('\t')[column]);

test('guardCell is reversible and leaves ordinary text alone', () => {
  const r = random(7), alphabet = [...'=+-@\'ab1 .|!("'];
  const samples = [...DANGEROUS, '', 'seq1', 'chr1', 'NC_000913.3', 'a=b', 'x+y', 'read-1', 'user@host', "it's", ' =1', '1+1'];
  for (let i = 0; i < 4000; i += 1) samples.push(Array.from({ length: r(6) }, () => alphabet[r(alphabet.length)]).join(''));
  const seen = new Map();
  for (const text of samples) {
    const guarded = P.guardCell(text);
    assert.ok(!/^[=+\-@\t\r]/.test(guarded), JSON.stringify(text) + ' -> ' + JSON.stringify(guarded));
    assert.equal(P.unguardCell(guarded), text, JSON.stringify(text));
    if (seen.has(guarded)) assert.equal(seen.get(guarded), text, 'two different texts never give the same cell');
    seen.set(guarded, text);
    if (!/^[=+\-@\t\r']/.test(text)) assert.equal(guarded, text, 'ordinary text is unchanged: ' + JSON.stringify(text));
    else assert.equal(guarded, "'" + text);
  }
  for (const start of ['\t', '\r']) assert.equal(P.guardCell(start + '=1'), "'" + start + '=1');
});

test('TSV downloads of a file neutralise formulas in the file name, record identifiers and the first invalid character', async () => {
  const fasta = DANGEROUS.map(id => '>' + id + ' description\nACGTACGGATCACGT\n').join('') + '>plain\nACG-ACGT\n';
  const name = '=HYPERLINK("http://example.invalid","click").fasta';
  const { summary, context } = await W.analyseFile(asFile(fasta, name), { k: 2, motif: 'ACG' }, fixed);
  const tsv = W.buildSummaryTsv(context, summary), kmers = W.buildKmerTsv(context, summary), motif = W.buildMotifTsv(context, summary);
  for (const [label, text] of [['summary', tsv], ['k-mers', kmers], ['motif', motif]]) {
    for (const row of text.split('\n').filter(row => row && !row.startsWith('#'))) {
      for (const value of row.split('\t')) {
        // The only cells that start with + or - are the strand column and numbers written by the tool.
        assert.ok(!/^[=@\t\r]/.test(value) && (!/^[+-]/.test(value) || /^[+-]$/.test(value) || /^-\d/.test(value)), label + ': ' + JSON.stringify(row));
      }
    }
    assert.ok(text.includes('text_guard' + (label === 'summary' ? '\t' : ': ') + P.GUARD_NOTE), label + ' states the rule');
    assert.ok(!text.includes('\t=') && !text.includes('\t@'), label);
  }
  const field = key => tsv.split('\n').find(row => row.startsWith(key + '\t')).split('\t')[1];
  assert.equal(field('file_name'), "'" + name);
  assert.equal(P.unguardCell(field('file_name')), name);
  assert.equal(field('first_invalid_character'), "'-");
  assert.equal(P.unguardCell(field('first_invalid_character')), '-');
  assert.ok(kmers.includes("# file_name: '" + name + '\n') && motif.includes("# file_name: '" + name + '\n'));
  // Every record identifier comes back exactly, and strands stay as the tool writes them.
  const ids = cellsOf(motif, 1), records = cellsOf(motif, 0).map(Number), strands = new Set(cellsOf(motif, 4));
  assert.ok(ids.length >= DANGEROUS.length * 2);
  ids.forEach((cell, i) => {
    const original = records[i] <= DANGEROUS.length ? DANGEROUS[records[i] - 1] : 'plain';
    assert.equal(P.unguardCell(cell), original);
    assert.equal(cell, /^[=+\-@']/.test(original) ? "'" + original : original);
  });
  assert.deepEqual([...strands].sort(), ['+', '-']);
  // The JSON report is not a spreadsheet format and keeps the text unchanged.
  const report = JSON.parse(W.buildJsonReport(context, summary));
  assert.equal(report.input.name, name);
  assert.equal(report.result.motif.positions[0].id, DANGEROUS[0]);
  assert.equal(report.result.invalid.first.character, '-');
  // An ordinary file is written exactly as before, plus the note.
  const plain = await W.analyseFile(asFile('>seq1 x\nACGTACGT\n', 'reads.fasta'), { motif: 'ACG' }, fixed);
  assert.ok(W.buildSummaryTsv(plain.context, plain.summary).includes('file_name\treads.fasta\n'));
  assert.deepEqual(cellsOf(W.buildMotifTsv(plain.context, plain.summary), 1), ['seq1', 'seq1', 'seq1', 'seq1']);
  said("In the TSV downloads, the file name, a record identifier or the first invalid character gets one ' in front when it starts with = , + , - , @ or ' , so that a spreadsheet program shows it as text and does not run it as a formula. Remove one leading ' to get the original text. The JSON report holds the text unchanged.");
  assert.match(P.GUARD_NOTE, /^Text taken from the file \(file_name, record_id, first_invalid_character\) gets one ' in front when it starts with = \+ - @ ' or a tab or carriage return/);
});

test('TSV downloads of a pasted sequence hold only letters, names and numbers written by the tool', () => {
  const text = '>=cmd|calc!A0\n;@SUM(A1)\n' + 'GAATTCGGATCCAAGCTTGATCRYN'.repeat(8);
  for (const [kind, options] of [['composition', {}], ['motif', { motif: 'GANTC' }], ['sites', {}], ['windows', { window: 7, step: 9 }], ['oligo', {}]]) {
    const r = P.runOperation(kind, kind === 'oligo' ? '>=x\nGAATTCGGATCCAAGCTT' : text, options);
    assert.match(r.filename, /\.tsv$/, kind);
    assert.ok(!r.text.includes('cmd') && !r.text.includes('SUM'), kind + ': header and comment lines are not copied into the download');
    for (const row of r.text.trimEnd().split('\n')) {
      for (const value of row.split('\t')) {
        assert.ok(/^(|[A-Za-z][A-Za-z0-9_,]*|-?\d+(\.\d+)?(e-?\d+)?|\d+(,\d+)*|[+\-±])$/.test(value), kind + ': unexpected cell ' + JSON.stringify(value));
      }
    }
  }
});

test('the Large files page offers no TSV or CSV download, so it has no spreadsheet cell to guard', () => {
  const files = read('files.js');
  const calls = [...files.matchAll(/\bdownload\((.*)\);$/gm)].map(m => m[1] + ')').filter(call => !call.startsWith('raw,type,name'));
  assert.equal(calls.length, 2, 'two downloads: ' + calls.join(' | '));
  assert.match(calls[0], /^encodeList\(.*'application\/json','dnase-checksums-'\+stamp\(\)\+'\.json'\)$/);
  assert.match(calls[1], /^encodeSums\(list\),'text\/plain;charset=utf-8','SHA256SUMS-'\+stamp\(\)\+'\.txt'\)$/);
  for (const name of ['files.js', 'file-list.js', 'sample-worker.js']) {
    const source = read(name);
    assert.ok(!/tab-separated-values/.test(source), name + ' writes no TSV');
    assert.ok(!/\.(tsv|csv)'/.test(source.replace("'example.csv'", '')), name + ' names no TSV or CSV download');
    assert.ok(!/createObjectURL/.test(source) || name === 'files.js', name + ' creates no download');
  }
  assert.equal((files.match(/createObjectURL/g) || []).length, 1);
});

// ------------------------------------------------- result held in memory --
// A FASTQ file with one very long read compresses about a thousandfold.
const bombRead = 8 * MiB;
const fastqBomb = zlib.gzipSync(Buffer.concat([Buffer.from('@r\n'), Buffer.alloc(bombRead, 'A'), Buffer.from('\n+\n'), Buffer.alloc(bombRead, 'I'), Buffer.from('\n')]));
const fastaBomb = zlib.gzipSync(Buffer.concat([Buffer.from('>r\n'), Buffer.alloc(bombRead, 'a'), Buffer.from('\n')]));

test('memorySink holds a result up to its limit and refuses the piece that would pass it', async () => {
  const sink = W.memorySink(10);
  await sink.write(Uint8Array.of(1, 2, 3, 4));
  await sink.write(Uint8Array.of(5, 6, 7, 8, 9, 10));
  assert.equal(sink.bytes(), 10);
  await assert.rejects(sink.write(Uint8Array.of(11)), error => error instanceof W.MemoryLimit && error.limit === 10);
  assert.equal(sink.bytes(), 10, 'the refused piece is not kept');
  assert.deepEqual([...new Uint8Array(await sink.blob().arrayBuffer())], [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  assert.equal(sink.blob().type, 'text/x-fasta');
});

test('a small gzip file that expands past the limit is stopped by the size of its output, for Convert and Clean up', async () => {
  assert.ok(fastqBomb.length < 64 * 1024 && fastaBomb.length < 64 * 1024, 'the inputs are far below the size the page warns about: ' + fastqBomb.length + ' and ' + fastaBomb.length);
  assert.equal(P.needsMemoryWarning(fastqBomb.length, true), false);
  for (const [run, file, options] of [[W.convertFile, asFile(fastqBomb, 'r.fq.gz'), { width: 80 }], [W.rewriteFile, asFile(fastaBomb, 'g.fa.gz'), { width: 60, uppercase: true }]]) {
    for (const limit of [1, 4096, MiB, 3 * MiB + 17]) {
      const sink = W.memorySink(limit);
      let most = 0;
      const write = sink.write;
      sink.write = async piece => { await write(piece); most = Math.max(most, sink.bytes()); };
      await assert.rejects(run(file, options, sink, fixed), error => error instanceof W.MemoryLimit && error.limit === limit, run.name + ' at ' + limit);
      assert.ok(sink.bytes() <= limit && most <= limit, run.name + ': never more than the limit is held, ' + most + ' of ' + limit);
    }
    // The limit is on output bytes exactly: the full result fits a limit of its own size and not one byte less.
    const all = W.memorySink(Number.MAX_SAFE_INTEGER);
    const result = await run(file, options, all, fixed);
    assert.equal(all.bytes(), result.outputBytes);
    assert.ok(result.outputBytes > bombRead);
    const exact = W.memorySink(result.outputBytes);
    assert.equal((await run(file, options, exact, fixed)).outputBytes, result.outputBytes);
    assert.ok(Buffer.from(await exact.blob().arrayBuffer()).equals(Buffer.from(await all.blob().arrayBuffer())));
    await assert.rejects(run(file, options, W.memorySink(result.outputBytes - 1), fixed), error => error instanceof W.MemoryLimit);
  }
});

test('the queue stops making output as soon as the limit is passed, before one compressed step is written out', async () => {
  // One 64 KiB step of this input expands to several MiB. The check runs on each piece of at most 1 MiB.
  let handed = 0;
  const sink = { limit: MiB, write: async piece => { handed += piece.length; } };
  await assert.rejects(W.convertFile(asFile(fastqBomb), { width: 0 }, sink, fixed), error => error instanceof W.MemoryLimit && error.limit === MiB);
  assert.ok(handed <= MiB, 'nothing past the limit reached the sink: ' + handed);
  // A sink without a limit, which is how a chosen output file is written, is never stopped.
  let written = 0;
  const result = await W.convertFile(asFile(fastqBomb), { width: 0 }, { write: async piece => { written += piece.length; } }, fixed);
  assert.equal(written, bombRead + 4);
  assert.equal(result.outputBytes, written);
  // A failed write is still reported as a failed write.
  await assert.rejects(W.convertFile(asFile(fastqBomb), {}, { write: async () => { throw new Error('disk full'); } }, fixed), /could not be written/);
});

test('the worker reports a passed memory limit to the page and hands over no part of the result', async () => {
  for (const [type, file] of [['convert', asFile(fastqBomb, 'r.fq.gz')], ['rewrite', asFile(fastaBomb, 'g.fa.gz')]]) {
    const posted = await inWorker({ type, file, options: { width: 80 }, handle: null, memoryLimit: 2 * MiB });
    assert.deepEqual(posted.at(-1), { type: 'memory', limit: 2 * MiB }, type);
    assert.ok(posted.slice(0, -1).every(m => m.type === 'progress'), type);
    // With room for the result the same run finishes and hands over the whole FASTA.
    const done = await inWorker({ type, file, options: { width: 80 }, handle: null, memoryLimit: 64 * MiB });
    assert.deepEqual([done.at(-1).type, done.at(-1).job, done.at(-1).saved, done.at(-1).blob.size], ['done', type, false, done.at(-1).result.outputBytes], type);
    // A chosen output file has no memory limit, and is closed once.
    let bytes = 0, closes = 0;
    const handle = { createWritable: async () => ({ write: async piece => { bytes += piece.length; }, close: async () => { closes += 1; }, abort: async () => { throw new Error('not expected'); } }) };
    const saved = await inWorker({ type, file, options: { width: 80 }, handle, memoryLimit: 1 });
    assert.deepEqual([saved.at(-1).type, saved.at(-1).saved, saved.at(-1).blob, closes, bytes], ['done', true, null, 1, saved.at(-1).result.outputBytes], type);
  }
  // A message without a usable limit gets the page's largest limit, never an unlimited run.
  assert.match(worker, /sink = memory = memorySink\(Number\.isSafeInteger\(memoryLimit\) && memoryLimit > 0 \? Math\.min\(memoryLimit, most\) : most\);/);
  assert.match(worker, /const most = MEMORY_OUTPUT\.mostBytes;/);
  assert.match(worker, /if \(error instanceof MemoryLimit\) return \{ type: 'memory', limit: error\.limit \};/);
});

test('the page sends the limit, says what happened when it is passed, and offers the larger limit once', () => {
  assert.deepEqual({ ...P.MEMORY_OUTPUT }, { firstBytes: 256 * MiB, mostBytes: 2048 * MiB });
  assert.equal(P.MEMORY_OUTPUT.firstBytes, P.MEMORY_WARNING.plainBytes, 'the first output limit is the size the page already names');
  assert.equal(P.memoryStopNote('convert', P.MEMORY_OUTPUT.firstBytes),
    'Stopped. The new FASTA passed 256 MiB, and this browser holds it in memory before it is downloaded. Nothing was downloaded. Choose Convert in memory to run again and hold up to 2 GiB, or use a browser with a save-file picker.');
  assert.equal(P.memoryStopNote('rewrite', P.MEMORY_OUTPUT.firstBytes),
    'Stopped. The new FASTA passed 256 MiB, and this browser holds it in memory before it is downloaded. Nothing was downloaded. Choose Clean up in memory to run again and hold up to 2 GiB, or use a browser with a save-file picker.');
  assert.equal(P.memoryStopNote('convert', P.MEMORY_OUTPUT.mostBytes),
    'Stopped. The new FASTA passed 2 GiB, the most this page holds in memory. Nothing was downloaded. Use a browser with a save-file picker, or split the input into smaller files.');
  const write = js.slice(js.indexOf('async function writeJob('), js.indexOf('ui.convert.onclick'));
  assert.match(write, /const memoryLimit = handle \? null : memoryAccepted === type \? MEMORY_OUTPUT\.mostBytes : MEMORY_OUTPUT\.firstBytes;/);
  assert.match(write, /begin\(type, \{ options, handle, memoryLimit \}, label\);/);
  assert.ok(write.indexOf('const memoryLimit =') < write.indexOf('if (needsMemoryWarning('), 'the limit is read before the warning changes what was accepted');
  assert.match(write, /The run stops if the new FASTA passes ' \+ size\(MEMORY_OUTPUT\.mostBytes\) \+ '\.'/);
  assert.match(js, /else if \(data\.type === 'memory'\) \{[\s\S]{0,260}const again = data\.limit < MEMORY_OUTPUT\.mostBytes;\s*if \(again\) memoryAccepted = active\.type;\s*end\(memoryStopNote\(active\.type, data\.limit\), true, again \? \(active\.type === 'rewrite' \? ui\.rewrite : ui\.convert\) : ui\.status\);/);
  // The message goes to the status line, which is a live region, and focus moves to a control that is enabled.
  assert.match(html, /<p class="notice" id="status" role="status" tabindex="-1">/);
  said('The result itself is also measured as it grows, after decompression: a run stops when the new FASTA passes ' + P.size(P.MEMORY_OUTPUT.firstBytes) + ' and offers to run again in memory, and a run in memory stops when it passes ' + P.size(P.MEMORY_OUTPUT.mostBytes) + '. A stopped run downloads nothing.');
  said('over ' + P.size(P.MEMORY_WARNING.plainBytes) + ', or over ' + P.size(P.MEMORY_WARNING.gzipBytes) + ' compressed');
});

// ------------------------------------------------------------ page wording --
test('the page claims about writing to a chosen file only what was run', () => {
  said('When the browser offers a save-file picker, FASTQ to FASTA and Clean up or filter FASTA ask for an output file first and write the result to it piece by piece. During development this was run with a stand-in for the chosen file. The browser\'s own save dialog has not been checked by an automated test, so confirm the written file before relying on it.');
  assert.ok(!/write straight to/.test(visible));
  // The code path the sentence describes: the picker is asked first, and the worker writes through the handle.
  const write = js.slice(js.indexOf('async function writeJob('), js.indexOf('ui.convert.onclick'));
  assert.ok(write.indexOf('window.showSaveFilePicker(') > 0 && write.indexOf('window.showSaveFilePicker(') < write.indexOf('begin(type'));
  assert.match(worker, /writable = await handle\.createWritable\(\);/);
  assert.match(worker, /sink = \{ write: bytes => writable\.write\(bytes\) \};/);
});

test('the page keeps a strict content security policy and adds no inline style or script', () => {
  assert.match(html, /default-src 'none'/);
  assert.ok(!/\sstyle=/.test(html), 'no style attribute');
  assert.ok(!/<style/.test(html), 'no style element');
  assert.deepEqual([...html.matchAll(/<script\b[^>]*>/g)].map(m => m[0]).filter(tag => !/\ssrc="\.\//.test(tag) && !/type="application\/ld\+json"/.test(tag)), [], 'every script is a file of this site');
  for (const source of [js, worker, read('core/seqtools.js')]) assert.ok(!/innerHTML|\beval\(|new Function\(/.test(source));
});
