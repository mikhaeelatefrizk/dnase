// Worker checks added in release 12, round 2: progress on decompressed output,
// FASTA clean-up and filtering of files, new report fields, and tools on a
// pasted sequence run inside the worker. No network and no browser: the worker
// module is imported directly, and its message handler is driven by a stand-in
// for the worker global.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import zlib from 'node:zlib';
import { distURL, dataURL, siteText } from './site.mjs';
const W = await import(new URL('tools-worker.js', distURL));
const T = await import(new URL('core/seqtools.js', distURL));
const P = await import(new URL('tools.js', distURL));

const here = dataURL;
const ref = JSON.parse(fs.readFileSync(new URL('reference.json', here), 'utf8'));
const bytes = name => new Uint8Array(fs.readFileSync(new URL(name, here)));
const asFile = (data, name = 'input.fasta') => new File([data], name);
const toolError = pattern => error => { assert.equal(error.name, 'ToolError', error.stack); assert.match(error.message, pattern); return true; };
const fixed = { now: () => 0, clock: () => new Date('2026-12-19T00:00:00Z') };
async function rewrite(data, options = {}, hooks = {}) {
  const out = [];
  const result = await W.rewriteFile(asFile(data), options, { write: async piece => { out.push(Buffer.from(piece)); } }, hooks);
  return { result, text: Buffer.concat(out).toString('latin1') };
}

test('a gzip slice that expands a thousandfold reports progress while it is decompressed', async () => {
  // 24 MiB of sequence compress to far less than one read slice.
  const plain = Buffer.concat([Buffer.from('>big\n'), Buffer.alloc(24 * 1024 * 1024, 'ACGTTGCA\n')]);
  const data = zlib.gzipSync(plain);
  assert.ok(data.length < W.READ_BYTES / 8, 'the whole file is one slice: ' + data.length);
  const seen = [];
  const { summary, context } = await W.analyseFile(asFile(data, 'big.fa.gz'), {}, { onProgress: p => seen.push({ ...p }) });
  assert.equal(context.input.plainBytes, plain.length);
  assert.equal(summary.records, 1);
  // Before this change there was one report, after the whole slice.
  assert.ok(seen.length >= 20, seen.length + ' progress reports');
  const during = seen.filter(p => p.bytes < p.total);
  assert.ok(during.length >= 20, 'reports arrive before the slice is finished');
  assert.ok(seen.every((p, i) => p.total === data.length && p.bytes <= p.total && Number.isSafeInteger(p.plainBytes) && (!i || (p.bytes >= seen[i - 1].bytes && p.plainBytes >= seen[i - 1].plainBytes))));
  assert.ok(during.every((p, i) => !i || p.plainBytes > during[i - 1].plainBytes), 'decompressed bytes grow with every report');
  assert.ok(during[0].plainBytes <= 2 * 1024 * 1024, 'the first report comes after at most 2 MiB of output');
  assert.deepEqual([seen.at(-1).bytes, seen.at(-1).plainBytes], [data.length, plain.length]);
  // The same holds for conversion and clean-up.
  const converted = [];
  const fastq = zlib.gzipSync(Buffer.from(('@r\n' + 'ACGT'.repeat(250) + '\n+\n' + 'IIII'.repeat(250) + '\n').repeat(4000)));
  await W.convertFile(asFile(fastq), {}, { write: async () => {} }, { onProgress: p => converted.push(p) });
  assert.ok(converted.filter(p => p.bytes < p.total).length >= 5);
  const cleaned = [];
  await W.rewriteFile(asFile(data), {}, { write: async () => {} }, { onProgress: p => cleaned.push(p) });
  assert.ok(cleaned.filter(p => p.bytes < p.total).length >= 20);
});

test('plain files still report once for each slice, and the page watchdog is fed by every message', async () => {
  const data = bytes('sample.fasta'), seen = [];
  await W.analyseFile(asFile(data), {}, { readBytes: 50000, onProgress: p => seen.push(p) });
  assert.equal(seen.length, Math.ceil(data.length / 50000));
  assert.ok(seen.every(p => p.plainBytes === p.bytes));
  const js = siteText('tools.js');
  assert.match(js, /worker\.onmessage = \(\{ data \}\) => \{\s*if \(job !== active \|\| !data\) return;\s*tick\(active\);/, 'any worker message restarts the two-minute timer');
  assert.match(js, /plainBytes > bytes \? ' · ' \+ size\(plainBytes\) \+ ' decompressed'/, 'the decompressed amount is shown');
});

test('files with a byte-order mark or CR line endings are analysed and converted like any other', async () => {
  const bom = Buffer.from([0xef, 0xbb, 0xbf]);
  const marked = await W.analyseFile(asFile(Buffer.concat([bom, Buffer.from('>a\nACGT\n')]), 'bom.fa'), {}, fixed);
  assert.deepEqual([marked.summary.records, marked.summary.bases, marked.summary.bom], [1, 4, true]);
  assert.equal(JSON.parse(W.buildJsonReport(marked.context, marked.summary)).result.byteOrderMark, true);
  const cr = await W.analyseFile(asFile(Buffer.from('>a\rACGT\r>b\rGG\r'), 'cr.fa'), {}, fixed);
  assert.deepEqual([cr.summary.records, cr.summary.bases, cr.summary.empty], [2, 6, 0]);
  const report = JSON.parse(W.buildJsonReport(cr.context, cr.summary));
  assert.deepEqual(report.result.lineEndings, { LF: 0, CRLF: 0, CR: 4 });
  const table = Object.fromEntries(W.buildSummaryTsv(cr.context, cr.summary).trimEnd().split('\n').map(row => row.split('\t')));
  assert.deepEqual([table.lines_ending_lf, table.lines_ending_crlf, table.lines_ending_cr, table.alphabet], ['0', '0', '4', 'nucleotide']);
  // gzip of a CR-only FASTQ with a byte-order mark, converted.
  const fastq = fs.readFileSync(new URL('sample.fastq', here)).toString('latin1').replaceAll('\n', '\r');
  const out = [];
  const result = await W.convertFile(asFile(zlib.gzipSync(Buffer.concat([bom, Buffer.from(fastq, 'latin1')]))), { width: 0 }, { write: async piece => { out.push(Buffer.from(piece)); } });
  assert.equal(Buffer.concat(out).toString('latin1'), ref.files.fastq.fasta);
  assert.equal(result.records, ref.files.fastq.records);
  await assert.rejects(W.analyseFile(asFile(Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('>a\nACGT\n', 'utf16le')]))), toolError(/UTF-16/));
});

test('clean-up and filtering of a file give the Python output, for plain and gzip input at every slice size', async () => {
  const messy = bytes('sample.messy.fasta'), e = ref.rewrite;
  for (const [label, data] of [['plain', messy], ['gzip', new Uint8Array(zlib.gzipSync(messy))], ['two members', new Uint8Array(Buffer.concat([zlib.gzipSync(messy.subarray(0, 9000)), zlib.gzipSync(messy.subarray(9000))]))]]) {
    for (const readBytes of [7, 4096, undefined]) {
      const hooks = { readBytes };
      const plain = await rewrite(data, { width: 60 }, hooks);
      assert.equal(plain.text, e.plain60, label + ' at ' + readBytes);
      assert.deepEqual([plain.result.records, plain.result.written, plain.result.letters, plain.result.outputBytes, plain.result.passes, plain.result.compression],
        [e.records, e.records, e.letters, e.plain60.length, 1, label === 'plain' ? 'none' : 'gzip']);
      assert.equal((await rewrite(data, { width: 7, uppercase: true }, hooks)).text, e.upper7);
      const listed = await rewrite(data, { width: 60, idText: e.ids.join('\n') }, hooks);
      assert.equal(listed.text, e.byId);
      assert.deepEqual([listed.result.idsGiven, listed.result.idsFound, listed.result.idsMissing], [e.ids.length, e.idsFound, ['missing_one', 'rec1']]);
      assert.equal((await rewrite(data, { width: 60, contains: ' ' + e.contains + ' ' }, hooks)).text, e.byContains, 'spaces around the text are dropped');
      const ranged = await rewrite(data, { width: 60, minLength: e.min, maxLength: e.max }, hooks);
      assert.equal(ranged.text, e.byLength);
      assert.equal(ranged.result.passes, 2);
      assert.equal((await rewrite(data, { width: 80, uppercase: true, contains: e.allContains, minLength: e.allMin }, hooks)).text, e.byAll);
    }
  }
  assert.equal((await rewrite(messy, { width: 0 })).text, e.plain0);
  assert.equal((await rewrite(messy)).text, e.plain60, 'the default width is 60');
  const none = await rewrite(messy, { idText: 'nobody' });
  assert.deepEqual([none.text, none.result.written, none.result.outputBytes, none.result.idsMissingCount], ['', 0, 0, 1]);
});

test('a length range reads the file twice, reports both passes, and never writes on a refusal', async () => {
  const messy = bytes('sample.messy.fasta'), seen = [];
  await rewrite(messy, { minLength: 60 }, { readBytes: 5000, onProgress: p => seen.push(p) });
  const slices = Math.ceil(messy.length / 5000);
  assert.deepEqual(seen.map(p => p.pass), [...new Array(slices).fill(1), ...new Array(slices).fill(2)]);
  assert.ok(seen.every(p => p.passes === 2 && p.total === messy.length));
  const single = [];
  await rewrite(messy, { contains: 'beta' }, { readBytes: 5000, onProgress: p => single.push(p) });
  assert.ok(single.length === slices && single.every(p => p.pass === 1 && p.passes === 1));

  let writes = 0, reads = 0;
  const sink = { write: async () => { writes += 1; } };
  const counted = data => ({ name: 'x.fa', size: data.length, slice: (a, b) => { reads += 1; return new Blob([data]).slice(a, b); } });
  await assert.rejects(W.rewriteFile(counted(bytes('sample.fastq')), { minLength: 5 }, sink), toolError(/^This looks like a FASTQ file\. Clean-up and filtering work on FASTA\. Convert it to FASTA first\.$/));
  await assert.rejects(W.rewriteFile(counted(bytes('sample.fastq')), {}, sink), toolError(/looks like a FASTQ file/));
  assert.equal(writes, 0);
  reads = 0;
  // Wrong options are refused before the file is read.
  await assert.rejects(W.rewriteFile(counted(messy), { minLength: 9, maxLength: 3 }, sink), toolError(/^The shortest length is larger than the longest length\.$/));
  await assert.rejects(W.rewriteFile(counted(messy), { minLength: -1 }, sink), toolError(/^Shortest length must be a whole number, 0 or more\.$/));
  await assert.rejects(W.rewriteFile(counted(messy), { maxLength: 2.5 }, sink), toolError(/^Longest length must be a whole number, 0 or more\.$/));
  await assert.rejects(W.rewriteFile(counted(messy), { width: 2000, minLength: 1 }, sink), toolError(/Line width/));
  assert.deepEqual([reads, writes], [0, 0]);
  await assert.rejects(W.rewriteFile(asFile(Buffer.from('>a\nAC>GT\n')), {}, sink), toolError(/Line 2 has ">" inside a sequence line/));
  let checks = 0;
  await assert.rejects(W.rewriteFile(asFile(messy), { minLength: 1 }, sink, { readBytes: 3000, cancelled: () => ++checks > 30 }), error => error instanceof W.Cancelled);
  const full = { write: async () => { throw new DOMException('full', 'QuotaExceededError'); } };
  await assert.rejects(W.rewriteFile(asFile(messy), {}, full), /could not be written/);
  const gz = zlib.gzipSync(messy);
  await assert.rejects(W.rewriteFile(asFile(gz.subarray(0, gz.length - 4)), {}, sink), toolError(/gzip/));
});

test('reports carry dinucleotides, CpG, line endings and every listed motif position', async () => {
  const data = bytes('sample.fasta'), e = ref.files.fasta;
  const { summary, context } = await W.analyseFile(asFile(data, 'sample.fasta'), { motif: 'ACG' }, fixed);
  const r = JSON.parse(W.buildJsonReport(context, summary)).result;
  assert.equal(r.alphabet, 'nucleotide');
  assert.deepEqual(r.dinucleotides, e.dinucleotides);
  assert.deepEqual([r.cpg.cgPairs, Math.abs(r.cpg.observedOverExpected - e.cpg) < 1e-12], [e.dinucleotides.CG, true]);
  assert.deepEqual([r.motif.matches, r.motif.listed, r.motif.positions.length], [e.motifs.ACG.total, 2000, 2000]);
  assert.deepEqual(r.motif.positions.map(hit => [hit.record, hit.id, hit.start, hit.end, hit.strand]), e.motifs.ACG.first);
  assert.ok(r.lineEndings.LF > 0 && r.lineEndings.CRLF > 0 && r.lineEndings.CR === 0, 'sample.fasta mixes LF and CRLF');
  const table = Object.fromEntries(W.buildSummaryTsv(context, summary).trimEnd().split('\n').map(row => row.split('\t')));
  assert.deepEqual([table.dinucleotide_CG, table.dinucleotide_TT, table.motif_matches, table.motif_positions_listed],
    [String(e.dinucleotides.CG), String(e.dinucleotides.TT), String(e.motifs.ACG.total), '2000']);
  assert.ok(Math.abs(Number(table.cpg_observed_over_expected) - e.cpg) < 1e-12);

  const tsv = W.buildMotifTsv(context, summary).trimEnd().split('\n');
  assert.ok(tsv.includes('# motif_matches: ' + e.motifs.ACG.total) && tsv.includes('# motif_matches_listed: 2000') && tsv.includes('# option_motif: ACG') && tsv.includes('# file_name: sample.fasta'));
  const body = tsv.filter(row => !row.startsWith('#'));
  assert.equal(body[0], 'record_number\trecord_id\tstart\tend\tstrand');
  assert.deepEqual(body.slice(1).map(row => row.split('\t')), e.motifs.ACG.first.map(hit => hit.map(String)));
  const both = await W.analyseFile(asFile(data, 'sample.fasta'), { motif: 'GANTC' }, fixed);
  assert.deepEqual(W.buildMotifTsv(both.context, both.summary).trimEnd().split('\n').filter(row => !row.startsWith('#')).slice(1).map(row => row.split('\t')),
    e.motifs.GANTC.first.map(hit => hit.map(String)));
  const without = await W.analyseFile(asFile(data, 'sample.fasta'), {}, fixed);
  assert.equal(W.buildMotifTsv(without.context, without.summary), null);
  // A record identifier cannot break the table.
  const odd = await W.analyseFile(asFile(Buffer.from('>id\u0001x\u202e desc\nACGACG\n'), 'odd.fa'), { motif: 'ACG' }, fixed);
  const rows = W.buildMotifTsv(odd.context, odd.summary).trimEnd().split('\n').filter(row => !row.startsWith('#'));
  assert.deepEqual(rows.slice(1).map(row => row.split('\t')), [['1', 'id x ', '1', '3', '+'], ['1', 'id x ', '4', '6', '+']]);
});

test('a protein file is reported as protein in every report, without nucleotide measures', async () => {
  const e = ref.files.protein;
  const { summary, context } = await W.analyseFile(asFile(zlib.gzipSync(bytes('sample.protein.fasta')), 'p.faa.gz'), { k: 3, motif: 'GANTC' }, fixed);
  const r = JSON.parse(W.buildJsonReport(context, summary)).result;
  assert.deepEqual([r.format, r.alphabet, r.records, r.letters, r.length.min, r.length.max, r.length.n50, r.length.l50], ['fasta', 'protein', e.records, e.letters, e.min, e.max, e.n50, e.l50]);
  assert.deepEqual(new Map(Object.entries(r.aminoAcids)), new Map(Object.entries(e.counts)));
  assert.deepEqual([r.composition, r.gc.fraction, r.gc.denominatorLetters, r.dinucleotides, r.cpg, r.kmers, r.motif], [null, null, null, null, null, null, null]);
  const table = Object.fromEntries(W.buildSummaryTsv(context, summary).trimEnd().split('\n').map(row => row.split('\t')));
  assert.deepEqual([table.alphabet, table.count_amino_acid_L, table.count_amino_acid_stop, table.count_invalid_characters], ['protein', String(e.counts.L), String(e.counts['*']), '0']);
  for (const key of ['gc_fraction', 'count_A', 'dinucleotide_CG', 'cpg_observed_over_expected', 'motif_matches', 'kmer_windows']) assert.ok(!(key in table), key);
  assert.equal(W.buildKmerTsv(context, summary), null);
  assert.equal(W.buildMotifTsv(context, summary), null);
  const view = P.analysisView(summary, context);
  assert.equal(view.rows.find(row => row[0] === 'Sequence type')[1], 'Protein');
});

// ---------------------------------------------------------- message handler --
// Loads a fresh copy of the worker module with a stand-in worker global, sends
// one message and returns everything the worker posted before it closed.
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
    await import(new URL('tools-worker.js?copy=' + (copies += 1), distURL));
    self.onmessage({ data: message });
    await finished;
    // One worker does one job: later messages are ignored.
    self.onmessage({ data: message });
  } finally { [globalThis.WorkerGlobalScope, globalThis.self] = saved; }
  return posted;
}

test('the worker runs a tool on a pasted sequence and answers with the same result as the page helper', async () => {
  const text = '>long\n' + 'GAATTCGGATCCAAGCTTGATC'.repeat(40);
  for (const [kind, options] of [['sites', {}], ['motif', { motif: 'GANTC' }], ['orfs', { minAminoAcids: 5 }], ['windows', { window: 50, step: 25 }], ['oligo', {}], ['translate', { frame: 'six' }]]) {
    const posted = await inWorker({ type: 'sequence', kind, text: kind === 'oligo' ? 'GAATTCGGATCCAAGCTT' : text, options });
    assert.equal(posted.length, 1, kind);
    assert.deepEqual([posted[0].type, posted[0].job], ['done', 'sequence']);
    assert.deepEqual(structuredClone(posted[0].result), P.runOperation(kind, kind === 'oligo' ? 'GAATTCGGATCCAAGCTT' : text, options), kind + ' survives the copy between threads');
  }
  // Engine messages reach the page unchanged, and are marked as written for the reader.
  assert.deepEqual(await inWorker({ type: 'sequence', kind: 'revcomp', text: 'ACGJ', options: {} }), [{ type: 'error', message: '"J" at position 4 is not a nucleotide code. J is an amino-acid letter, so this may be a protein sequence. The sequence box works on DNA and RNA only.', tool: true }]);
  assert.deepEqual(await inWorker({ type: 'sequence', kind: 'windows', text: 'ACGT', options: { window: NaN, step: NaN } }), [{ type: 'error', message: 'Window size must be a whole number, 1 or more.', tool: true }]);
  const unknown = await inWorker({ type: 'sequence', kind: 'nothing', text: 'ACGT', options: {} });
  assert.deepEqual([unknown[0].type, unknown[0].tool], ['error', false]);
});

test('the worker analyses and rewrites a file end to end through its message handler', async () => {
  const analysed = await inWorker({ type: 'analyse', file: asFile(bytes('sample.fasta'), 'sample.fasta'), options: { k: 2, motif: 'ACG' } });
  const done = analysed.at(-1);
  assert.deepEqual([done.type, done.job, done.summary.records, done.summary.motifHits], ['done', 'analyse', ref.files.fasta.records, ref.files.fasta.motifs.ACG.total]);
  assert.ok(analysed.slice(0, -1).every(m => m.type === 'progress'));
  assert.deepEqual(Object.keys(done.reports), ['json', 'tsv', 'kmers', 'motif']);
  assert.ok(done.reports.motif.includes('record_number\trecord_id\tstart\tend\tstrand'));
  const rewritten = await inWorker({ type: 'rewrite', file: asFile(bytes('sample.messy.fasta'), 'm.fa'), options: { width: 60, idText: ref.rewrite.ids.join(' ') }, handle: null });
  const last = rewritten.at(-1);
  assert.deepEqual([last.type, last.job, last.saved, last.result.written], ['done', 'rewrite', false, ref.rewrite.idsFound]);
  assert.equal(await last.blob.text(), ref.rewrite.byId);
  // With a file handle the output is written through it and closed once.
  const written = []; let closes = 0;
  const handle = { createWritable: async () => ({ write: async piece => { written.push(Buffer.from(piece)); }, close: async () => { closes += 1; }, abort: async () => { throw new Error('not expected'); } }) };
  const saved = await inWorker({ type: 'rewrite', file: asFile(bytes('sample.messy.fasta'), 'm.fa'), options: { width: 0 }, handle });
  assert.deepEqual([saved.at(-1).saved, saved.at(-1).blob, closes], [true, null, 1]);
  assert.equal(Buffer.concat(written).toString('latin1'), ref.rewrite.plain0);
  let aborted = 0;
  const refused = { createWritable: async () => ({ write: async () => {}, close: async () => { throw new Error('not expected'); }, abort: async () => { aborted += 1; } }) };
  const failed = await inWorker({ type: 'rewrite', file: asFile(bytes('sample.fastq'), 'r.fq'), options: {}, handle: refused });
  assert.deepEqual([failed.at(-1).type, failed.at(-1).tool, aborted], ['error', true, 1]);
  assert.match(failed.at(-1).message, /looks like a FASTQ file/);
  assert.deepEqual(await inWorker({ type: 'rewrite', options: {} }), [{ type: 'error', message: 'Choose a readable file and try again.', tool: false }]);
});

test('the engine exports what the worker and the page import', () => {
  for (const name of ['createScanner', 'createFastqToFasta', 'createFastaRewriter', 'parseIdList', 'molecularWeight', 'meltingTemperature', 'gcWindows']) assert.equal(typeof T[name], 'function', name);
  assert.equal(typeof W.rewriteFile, 'function');
});
