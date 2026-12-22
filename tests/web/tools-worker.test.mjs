// File reading, gzip integrity, conversion and report building of the Sequence tools worker.
// The worker module is imported directly: its message handler only starts inside a real worker.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import zlib from 'node:zlib';
import { distURL, dataURL } from './site.mjs';
const W = await import(new URL('tools-worker.js', distURL));
const T = await import(new URL('core/seqtools.js', distURL));
const { BUILD } = await import(new URL('core/workspace.js', distURL));

const here = dataURL;
const ref = JSON.parse(fs.readFileSync(new URL('reference.json', here), 'utf8'));
const bytes = name => new Uint8Array(fs.readFileSync(new URL(name, here)));
const asFile = (data, name = 'input') => new File([data], name);
const join = (...parts) => new Uint8Array(Buffer.concat(parts.map(part => Buffer.from(part))));
const direct = (data, options) => { const s = T.createScanner(options); s.push(data); return s.finish(); };
const toolError = pattern => error => { assert.equal(error.name, 'ToolError', error.stack); assert.match(error.message, pattern); return true; };
const fixed = { now: () => 0, clock: () => new Date('2026-12-19T00:00:00Z') };
async function collect(data, options = {}, hooks = {}) {
  const out = [];
  const result = await W.convertFile(asFile(data, 'reads.fastq'), options, { write: async piece => { out.push(Buffer.from(piece)); } }, hooks);
  return { result, text: Buffer.concat(out).toString('latin1') };
}

test('CRC-32 matches the standard check value', () => {
  assert.equal((W.crc32(0xffffffff, Buffer.from('123456789')) ^ 0xffffffff) >>> 0, 0xcbf43926);
});

test('a file gives the same statistics as the engine fed directly, at every slice size', async () => {
  const options = { k: 3, motif: 'GANTC' };
  for (const name of ['sample.fasta', 'sample.fastq']) {
    const data = bytes(name);
    const expected = JSON.stringify(direct(data, options));
    for (const readBytes of [4093, 65536, undefined]) {
      const { summary, context } = await W.analyseFile(asFile(data, name), options, { readBytes });
      assert.equal(JSON.stringify(summary), expected, name + ' at ' + readBytes);
      assert.deepEqual([context.input.compression, context.input.gzipMembers, context.input.plainBytes], ['none', 0, data.length]);
    }
  }
});

test('gzip and multi-member gzip are detected by content and read to the end', async () => {
  const plain = bytes('sample.fastq');
  const expected = JSON.stringify(direct(plain, {}));
  for (const [name, members] of [['sample.fastq.gz', 1], ['sample.multi.fastq.gz', 2]]) {
    for (const readBytes of [3, 4096, undefined]) {
      // The name has no .gz ending on purpose: detection must not depend on it.
      const { summary, context } = await W.analyseFile(asFile(bytes(name), 'reads.txt'), {}, { readBytes });
      assert.equal(JSON.stringify(summary), expected, name + ' at ' + readBytes);
      assert.deepEqual([context.input.compression, context.input.gzipMembers, context.input.plainBytes], ['gzip', members, plain.length]);
    }
  }
  assert.equal(JSON.parse(expected).records, ref.files.fastq.records);
});

test('bgzip-style files with many small members and an empty last member are read whole', async () => {
  const plain = bytes('sample.fastq');
  const parts = [];
  for (let at = 0; at < plain.length; at += 997) parts.push(zlib.gzipSync(plain.subarray(at, at + 997)));
  parts.push(zlib.gzipSync(Buffer.alloc(0)));
  const data = join(...parts);
  for (const readBytes of [5, 300, undefined]) {
    const { summary, context } = await W.analyseFile(asFile(data), {}, { readBytes });
    assert.equal(JSON.stringify(summary), JSON.stringify(direct(plain, {})));
    assert.equal(context.input.gzipMembers, parts.length);
  }
});

test('damaged, cut short or padded gzip files are rejected and never give partial results', async () => {
  const one = bytes('sample.fastq.gz'), multi = bytes('sample.multi.fastq.gz');
  const cases = [];
  for (const cut of [1, 2, 4, 8, 9, 20, 5000]) cases.push(['cut ' + cut, one.subarray(0, one.length - cut)], ['multi cut ' + cut, multi.subarray(0, multi.length - cut)]);
  for (const keep of [2, 3, 10, 12, 17, 18, 40]) cases.push(['header only ' + keep, one.subarray(0, keep)]);
  const flipped = one.slice(); flipped[5000] ^= 0xff; cases.push(['flipped data byte', flipped]);
  const trailer = one.slice(); trailer[trailer.length - 6] ^= 1; cases.push(['wrong CRC-32', trailer]);
  const isize = one.slice(); isize[isize.length - 1] ^= 1; cases.push(['wrong length', isize]);
  const first = multi.slice(); first[7251 - 6] ^= 1; cases.push(['wrong CRC-32 in the first member', first]);
  cases.push(['3 bytes after the end', join(one, [1, 2, 3])], ['zero padding', join(one, new Uint8Array(512))], ['part of a second header', join(one, [0x1f, 0x8b, 8, 0, 0])]);
  for (const [label, data] of cases) {
    for (const readBytes of [3, 4096]) {
      await assert.rejects(W.analyseFile(asFile(data), {}, { readBytes }), toolError(/gzip/), label + ' at ' + readBytes);
    }
  }
});

test('unsupported compression, empty files and other formats are refused with a reason', async () => {
  await assert.rejects(W.analyseFile(asFile(new Uint8Array(0))), toolError(/^The file is empty\.$/));
  await assert.rejects(W.analyseFile(asFile(join(Buffer.from('BZh91AY&SY'), new Uint8Array(20)))), toolError(/bzip2/));
  await assert.rejects(W.analyseFile(asFile(join([0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00, 0, 0]))), toolError(/xz/));
  await assert.rejects(W.analyseFile(asFile(join([0x28, 0xb5, 0x2f, 0xfd, 0, 0]))), toolError(/Zstandard/));
  await assert.rejects(W.analyseFile(asFile(join([0x50, 0x4b, 3, 4, 0, 0]))), toolError(/ZIP/));
  // Engine messages pass through unchanged.
  await assert.rejects(W.analyseFile(asFile(Buffer.from('ACGT\n'))), toolError(/^This does not look like FASTA or FASTQ\./));
  await assert.rejects(W.analyseFile(asFile(Buffer.from('@r\nACGT\n+\nII\n'))), toolError(/4 bases but 2 quality/));
  await assert.rejects(W.analyseFile(asFile(zlib.gzipSync(Buffer.from('@r\nACGT\n')))), toolError(/^The last FASTQ record is incomplete\.$/));
  // Refused before the gzip checksum was reached: the engine message stays first and the open question is stated.
  await assert.rejects(W.analyseFile(asFile(zlib.gzipSync(Buffer.from('ACGT\n')))), toolError(/^This does not look like FASTA or FASTQ\. .* its checksum had not been reached/));
  await assert.rejects(W.analyseFile(asFile(bytes('sample.fasta')), { motif: 'GAXTC' }), toolError(/not a nucleotide code/));
  await assert.rejects(W.analyseFile(asFile(bytes('sample.fasta')), { k: 9 }), toolError(/k must be between/));
  await assert.rejects(W.analyseFile(null), toolError(/readable file/));
});

test('a file that cannot be read to the end is reported, not summarised', async () => {
  const data = bytes('sample.fasta');
  const failing = { name: 'gone.fasta', size: data.length, slice: (a, b) => ({ arrayBuffer: async () => { if (a > 8000) throw new DOMException('gone', 'NotReadableError'); return data.slice(a, b).buffer; } }) };
  await assert.rejects(W.analyseFile(failing, {}, { readBytes: 4096 }), /could not be read to the end/);
  const short = { name: 'short.fasta', size: data.length, slice: (a, b) => ({ arrayBuffer: async () => data.slice(a, Math.max(a, b - 1)).buffer }) };
  await assert.rejects(W.analyseFile(short, {}, { readBytes: 4096 }), /could not be read to the end/);
});

test('progress only moves forward and ends at the file size, and Stop ends the run', async () => {
  const data = bytes('sample.fasta'), seen = [];
  await W.analyseFile(asFile(data), {}, { readBytes: 50000, onProgress: p => seen.push(p) });
  assert.ok(seen.length >= 6);
  assert.ok(seen.every((p, i) => p.total === data.length && p.bytes <= p.total && (!i || p.bytes > seen[i - 1].bytes) && Number.isSafeInteger(p.records)));
  assert.equal(seen.at(-1).bytes, data.length);
  let reads = 0;
  await assert.rejects(W.analyseFile(asFile(data), {}, { readBytes: 50000, cancelled: () => ++reads > 4 }), error => error instanceof W.Cancelled);
  reads = 0;
  await assert.rejects(W.analyseFile(asFile(bytes('sample.fastq.gz')), {}, { readBytes: 2000, cancelled: () => ++reads > 12 }), error => error instanceof W.Cancelled);
});

test('FASTQ to FASTA output is exact for plain and gzip input', async () => {
  const plain = bytes('sample.fastq');
  for (const name of ['sample.fastq', 'sample.fastq.gz', 'sample.multi.fastq.gz']) {
    for (const readBytes of [7, 4096, undefined]) {
      const { result, text } = await collect(bytes(name), { width: 0 }, { readBytes });
      assert.equal(text, ref.files.fastq.fasta, name + ' at ' + readBytes);
      assert.deepEqual([result.records, result.outputBytes, result.width], [ref.files.fastq.records, Buffer.byteLength(ref.files.fastq.fasta, 'latin1'), 0]);
      assert.equal(result.compression, name.endsWith('.gz') ? 'gzip' : 'none');
    }
  }
  const c = T.createFastqToFasta({ width: 80 });
  const expected = Buffer.concat([Buffer.from(c.push(plain)), Buffer.from(c.finish().tail)]).toString('latin1');
  assert.equal((await collect(plain)).text, expected, 'the default width is 80');
  assert.ok(expected.split('\n').every(row => row.startsWith('>') || row.length <= 80));
});

test('conversion stops with a reason on bad input or a failed write', async () => {
  await assert.rejects(collect(bytes('sample.fasta')), toolError(/not a FASTQ file/));
  await assert.rejects(collect(Buffer.from('@r\nACGT\n+\nII')), toolError(/incomplete/));
  await assert.rejects(collect(bytes('sample.fastq'), { width: 2000 }), toolError(/Line width/));
  const gz = bytes('sample.fastq.gz');
  await assert.rejects(collect(gz.subarray(0, gz.length - 3)), toolError(/gzip/));
  const full = { write: async () => { throw new DOMException('full', 'QuotaExceededError'); } };
  await assert.rejects(W.convertFile(asFile(bytes('sample.fastq')), {}, full), /could not be written/);
});

test('reports name the tool, build, file, size and options, and repeat the engine values', async () => {
  const data = bytes('sample.fastq.gz');
  const { summary, context } = await W.analyseFile(asFile(data, 'run 7\t"A"\n.fastq.gz'), { k: 2, motif: ' ganTc ' }, fixed);
  const report = JSON.parse(W.buildJsonReport(context, summary));
  assert.deepEqual([report.tool, report.build, report.report, report.createdUTC], [W.TOOL_NAME, BUILD, 'file-analysis', '2026-12-19T00:00:00.000Z']);
  assert.deepEqual(report.input, { name: 'run 7\t"A"\n.fastq.gz', bytes: data.length, compression: 'gzip', gzipMembers: 1, plainBytes: bytes('sample.fastq').length });
  assert.deepEqual(report.options, { kmerSize: 2, motif: 'GANTC' });
  const e = ref.files.fastq, r = report.result;
  assert.deepEqual([r.format, r.records, r.letters, r.quality.encoding, r.quality.readsByRoundedMeanQuality], ['fastq', e.records, e.bases, 'Phred+33', e.hist]);
  assert.equal(r.quality.q20Fraction, e.q20 / e.bases);
  assert.equal(r.quality.q30Fraction, e.q30 / e.bases);
  assert.equal(r.gc.fraction, summary.gc);
  assert.equal(r.gc.denominatorLetters, summary.a + summary.c + summary.g + summary.t);
  assert.match(r.gc.denominator, /A, C, G and T\/U letters only/);
  assert.equal(r.composition.A + r.composition.C + r.composition.G + r.composition.T + r.composition.U + r.composition.otherIupacCodes + r.composition.invalidCharacters, r.letters);
  assert.deepEqual([r.motif.motif, r.motif.matches], ['GANTC', summary.motifHits]);
  assert.equal(r.kmers.rows.length, 16);
  assert.ok(report.notes.some(note => /not validated for clinical use/.test(note)));

  const rows = W.buildSummaryTsv(context, summary).trimEnd().split('\n').map(row => row.split('\t'));
  assert.ok(rows.every(row => row.length === 2), 'every row has exactly two cells');
  const table = Object.fromEntries(rows);
  assert.deepEqual([table.field, table.tool, table.build, table.file_name, table.file_bytes, table.option_kmer_size, table.option_motif],
    ['value', W.TOOL_NAME, BUILD, 'run 7 "A" .fastq.gz', String(data.length), '2', 'GANTC']);
  assert.deepEqual([table.records, table.letters, table.gc_fraction, table.motif_matches, table.compression],
    [String(e.records), String(e.bases), String(summary.gc), String(summary.motifHits), 'gzip']);

  const kmers = W.buildKmerTsv(context, summary).trimEnd().split('\n');
  assert.ok(kmers.includes('# build: ' + BUILD) && kmers.includes('# tool: ' + W.TOOL_NAME) && kmers.includes('# file_bytes: ' + data.length));
  const body = kmers.filter(row => !row.startsWith('#'));
  assert.equal(body[0], 'kmer\tcount\tfraction');
  assert.deepEqual(body.slice(1).map(row => row.split('\t')[0]), summary.kmers.rows.map(row => row.kmer));
  assert.equal(body.slice(1).reduce((sum, row) => sum + Number(row.split('\t')[1]), 0), summary.kmers.total);
});

test('reports without optional parts say so', async () => {
  const { summary, context } = await W.analyseFile(asFile(bytes('sample.fasta'), 'a.fasta'), {}, fixed);
  const report = JSON.parse(W.buildJsonReport(context, summary));
  assert.deepEqual([report.options, report.result.quality, report.result.motif, report.result.kmers], [{ kmerSize: null, motif: null }, null, null, null]);
  assert.equal(W.buildKmerTsv(context, summary), null);
  const table = Object.fromEntries(W.buildSummaryTsv(context, summary).trimEnd().split('\n').map(row => row.split('\t')));
  assert.deepEqual([table.option_kmer_size, table.option_motif, table.n50, table.l50], ['off', 'none', String(ref.files.fasta.n50), String(ref.files.fasta.l50)]);
  assert.ok(!('quality_mean' in table) && !('motif_matches' in table));
});

test('invalid characters are reported with their first location', async () => {
  const { summary, context } = await W.analyseFile(asFile(Buffer.from('>a\nACGT\n>b\nACXZ\n'), 'odd.fa'), {}, fixed);
  const report = JSON.parse(W.buildJsonReport(context, summary));
  assert.deepEqual(report.result.invalid, { count: 2, first: { character: 'X', line: 4, record: 2 } });
  const table = Object.fromEntries(W.buildSummaryTsv(context, summary).trimEnd().split('\n').map(row => row.split('\t')));
  assert.deepEqual([table.count_invalid_characters, table.first_invalid_character, table.first_invalid_line, table.first_invalid_record], ['2', 'X', '4', '2']);
});
