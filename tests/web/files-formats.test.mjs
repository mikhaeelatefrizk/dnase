// Large files, release 12 round 2: what the Sample worker recognises in the first 32 KiB
// (audit GAP-11 at inspection level), the gzip end-of-data check, and the checksum-list fixes.
// The worker and list scripts run unmodified. Fixtures are small synthetic files in data/fixtures.
// No network. Set DNASE_DIST to another folder to run the same checks against another build.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import zlib from 'node:zlib';
import { distDir, distURL, dataURL, siteText } from './site.mjs';

const read = siteText;
const fixture = name => fs.readFileSync(new URL('fixtures/' + name, dataURL));
const L = await import(new URL('file-list.js', distURL));
const A = 'a'.repeat(64), B = 'b'.repeat(64);

const scope = { out: [], postMessage(m) { this.out.push(m); }, close() {} };
globalThis.self = scope;
globalThis.importScripts = file => vm.runInThisContext(read(file), { filename: path.join(distDir, file) });
new vm.Script(read('sample-worker.js'), {
  filename: path.join(distDir, 'sample-worker.js'),
  importModuleDynamically: vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER,
}).runInThisContext();
const handler = scope.onmessage;
async function sampleOf(data, name = 'sample', mode = 'text') {
  globalThis.self = scope;
  scope.out.length = 0;
  await handler({ data: { file: data instanceof File ? data : new File([data], name), mode } });
  assert.equal(scope.out.length, 1, 'the worker answers exactly once');
  return scope.out[0];
}
// Three gzip members with an empty last one, the layout bgzip writes.
const bgzipLike = buffer => {
  const cut = Math.floor(buffer.length / 2);
  return Buffer.concat([zlib.gzipSync(buffer.subarray(0, cut)), zlib.gzipSync(buffer.subarray(cut)), zlib.gzipSync('')]);
};
const allText = format => [format.title, ...format.facts, ...format.notes].join('\n');
const noValidityClaim = format => assert.doesNotMatch(allText(format), /\b(is valid|valid VCF|valid SAM|valid BED|valid GFF|validated|well-formed|conforms)\b/i);

// ---------------------------------------------------------------- VCF
test('VCF: the file format line, header counts, sample names and first records are reported', async () => {
  const { format, text, error } = await sampleOf(fixture('small.vcf'), 'calls.vcf');
  assert.equal(error, undefined);
  assert.equal(text, fixture('small.vcf').toString(), 'the plain sample is unchanged');
  assert.equal(format.kind, 'vcf');
  assert.equal(format.title, 'VCF');
  assert.deepEqual(format.facts, [
    'File format line: VCFv4.2',
    'Header lines starting with ## in the sample: 9 (contig 2, INFO 2, FORMAT 2, FILTER 1)',
    'Samples named in the #CHROM line: 3 (NA00001, NA00002, NA00003)',
    'Records in the sample: 4',
  ]);
  assert.deepEqual(format.columns, ['CHROM', 'POS', 'ID', 'REF', 'ALT', 'QUAL', 'FILTER', 'INFO', 'FORMAT', 'NA00001', 'NA00002', 'NA00003']);
  assert.equal(format.rows.length, 4);
  assert.deepEqual(format.rows[0], ['chr1', '14370', 'rs6054257', 'G', 'A', '29', 'PASS', 'DP=14;AF=0.5', 'GT:GQ', '0|0:48', '1|0:48', '1/1:43']);
  assert.deepEqual(format.rows[2].slice(0, 5), ['chr2', '1110696', 'rs6040355', 'A', 'G,T']);
  assert.equal(format.more, 0);
  assert.ok(format.notes.includes('POS is 1-based: the first base of a sequence is position 1.'), 'the coordinate convention is stated');
  assert.equal(format.caption, 'First VCF records');
  noValidityClaim(format);
});
test('VCF: gzip and bgzip-style files give the same summary as the plain file', async () => {
  const plain = await sampleOf(fixture('small.vcf'), 'calls.vcf');
  for (const packed of [zlib.gzipSync(fixture('small.vcf')), bgzipLike(fixture('small.vcf'))]) {
    const result = await sampleOf(packed, 'calls.vcf.gz');
    assert.equal(result.gzip, true);
    assert.equal(result.partial, false);
    assert.deepEqual(result.format, plain.format);
  }
});
test('VCF: sites-only files, short records and the table mode are handled without overstating', async () => {
  const sites = await sampleOf(fixture('sites-only.vcf'), 'sites.vcf', 'tsv');
  assert.ok(Array.isArray(sites.rows), 'the delimited table is still produced in TSV mode');
  assert.equal(sites.format.facts[0], 'File format line: VCFv4.3');
  assert.ok(sites.format.facts.includes('Samples named in the #CHROM line: none. The file lists sites without genotypes.'));
  assert.ok(sites.format.facts.includes('Records in the sample: 2'));
  assert.ok(sites.format.notes.includes('1 of them has fewer than 8 tab-separated columns.'), 'a short record is counted, not hidden');
  assert.equal(sites.format.columns.length, 8);
  noValidityClaim(sites.format);
});
test('VCF: a header longer than the sample is reported as unseen, and a cut last record is not counted', async () => {
  const contigs = Array.from({ length: 1500 }, (_, i) => '##contig=<ID=scaffold_' + i + ',length=' + (1000 + i) + '>').join('\n');
  const long = await sampleOf('##fileformat=VCFv4.2\n' + contigs + '\n#CHROM\tPOS\tID\tREF\tALT\tQUAL\tFILTER\tINFO\n1\t5\t.\tA\tC\t.\t.\t.\n', 'big.vcf');
  assert.equal(long.partial, true);
  assert.equal(long.count, 32768);
  assert.match(long.format.facts[1], /^Header lines starting with ## in the sample: \d+ \(contig \d+, INFO 0, FORMAT 0, FILTER 0\)$/);
  assert.ok(long.format.notes.includes('The header continues past the sampled part, so the column line (#CHROM) and the sample names were not seen.'));
  assert.ok(!long.format.facts.some(f => /^Samples named/.test(f)), 'no sample count is invented');
  assert.equal(long.format.rows.length, 0);
  const head = '##fileformat=VCFv4.2\n#CHROM\tPOS\tID\tREF\tALT\tQUAL\tFILTER\tINFO\n';
  const record = n => 'chr1\t' + n + '\t.\tA\tC\t50\tPASS\tDP=' + 'x'.repeat(40) + '\n';
  let body = head, n = 0;
  while (body.length <= 40000) body += record(++n);
  const many = await sampleOf(body, 'many.vcf');
  const whole = body.slice(0, 32768).split('\n').length - 1 - 2;
  assert.equal(many.format.facts.at(-1), 'Records in the sample: ' + whole.toLocaleString('en-US'));
  assert.equal(many.format.rows.length, 20, 'the table is capped at 20 records');
  assert.equal(many.format.more, whole - 20);
  assert.ok(many.format.rows.every(r => r.length === 8));
});
test('VCF: text that merely mentions VCF is not recognised, and long cells are shortened', async () => {
  assert.equal((await sampleOf('notes about ##fileformat=VCFv4.2\n', 'notes.txt')).format, undefined);
  assert.equal((await sampleOf('#CHROM\tPOS\n1\t2\n', 'x.vcf')).format, undefined, 'the file name alone is not enough for VCF');
  const info = 'AC=' + '9'.repeat(400);
  const wide = await sampleOf('##fileformat=VCFv4.2\n#CHROM\tPOS\tID\tREF\tALT\tQUAL\tFILTER\tINFO\n1\t5\t.\tA\tC\t.\t.\t' + info + '\n', 'w.vcf');
  assert.equal(wide.format.rows[0][7], info.slice(0, 80) + '…');
});

// ---------------------------------------------------------------- SAM
test('SAM: the @HD line, @SQ count, other header lines and reference names are reported', async () => {
  const { format } = await sampleOf(fixture('header.sam'), 'reads.sam');
  assert.equal(format.kind, 'sam');
  assert.deepEqual(format.facts, [
    '@HD line: version 1.6, sort order coordinate',
    '@SQ reference sequence lines in the sample: 3',
    'Other header lines in the sample: @RG 1, @PG 1, @CO 1',
    'Alignment lines after the header in the sample: 2',
  ]);
  assert.deepEqual(format.columns, ['Name (SN)', 'Length (LN)']);
  assert.deepEqual(format.rows, [['chr1', '248956422'], ['chr2', '242193529'], ['chrM', '16569']]);
  assert.ok(format.notes.includes('Only the header is summarised. Alignment lines are not interpreted.'));
  noValidityClaim(format);
  assert.deepEqual((await sampleOf(zlib.gzipSync(fixture('header.sam')), 'reads.sam.gz')).format, format);
});
test('SAM: a header without @HD, more than 20 references, and a header longer than the sample', async () => {
  const refs = Array.from({ length: 25 }, (_, i) => '@SQ\tSN:contig' + (i + 1) + '\tLN:' + (i + 1) * 100).join('\n');
  const { format } = await sampleOf(refs + '\nr1\t4\t*\t0\t0\t*\t*\t0\t0\tACGT\tIIII\n', 'x.sam');
  assert.equal(format.facts[0], '@HD line: none in the sample');
  assert.equal(format.facts[1], '@SQ reference sequence lines in the sample: 25');
  assert.equal(format.rows.length, 20);
  assert.equal(format.more, 5);
  assert.deepEqual(format.rows[19], ['contig20', '2000']);
  const huge = Array.from({ length: 2000 }, (_, i) => '@SQ\tSN:scaffold_number_' + i + '\tLN:' + (5000 + i)).join('\n') + '\n';
  const long = await sampleOf('@HD\tVN:1.6\n' + huge, 'long.sam');
  assert.equal(long.partial, true);
  assert.ok(long.format.notes.includes('The header continues past the sampled part, so these counts cover only its start.'));
  assert.ok(!long.format.facts.some(f => /^Alignment lines/.test(f)));
  assert.equal(long.format.facts[0], '@HD line: version 1.6, sort order not given');
  assert.equal((await sampleOf('@username wrote this\n', 'post.txt')).format, undefined);
});

// ---------------------------------------------------------------- BED and GFF3
test('BED: the column table carries BED column names and the 0-based half-open convention is stated', async () => {
  const { format } = await sampleOf(fixture('regions.bed'), 'regions.bed');
  assert.equal(format.kind, 'bed');
  assert.deepEqual(format.facts, [
    'Recognised by the .bed file name and the first data line.',
    'Data lines in the sample: 4, with 6 columns',
    'Track, browser and comment lines in the sample: 3',
  ]);
  assert.deepEqual(format.columns, ['chrom', 'chromStart', 'chromEnd', 'name', 'score', 'strand']);
  assert.deepEqual(format.rows[0], ['chr7', '127471196', '127472363', 'Pos1', '0', '+']);
  assert.deepEqual(format.rows[3], ['chr7', '0', '100', 'first100', '960', '+']);
  assert.ok(format.notes.some(n => /^BED positions are 0-based and half-open: chromStart counts from 0 and chromEnd is the first position after the feature\./.test(n)));
  noValidityClaim(format);
  assert.deepEqual((await sampleOf(bgzipLike(fixture('regions.bed')), 'regions.bed.gz')).format, format);
});
test('BED: recognition needs both the file name and a fitting first line, and odd lines are counted', async () => {
  assert.equal((await sampleOf(fixture('regions.bed'), 'regions.txt')).format, undefined, 'three columns with two numbers are not called BED without the name');
  assert.equal((await sampleOf('gene\tlength\tnote\nabc\t12\tx\n', 'table.bed')).format, undefined, 'a .bed name with other content is not called BED');
  const mixed = await sampleOf('chr1 10 20\nchr1\t30\t25\nchr1\t40\t50\tname\n', 'mixed.bed');
  assert.equal(mixed.format.facts[1], 'Data lines in the sample: 3, with between 3 and 4 columns');
  assert.ok(mixed.format.notes.includes('1 of the data lines does not start with a name and two whole numbers with the start not after the end.'));
  assert.deepEqual(mixed.format.rows[0], ['chr1', '10', '20'], 'space-separated BED lines are split too');
});
test('GFF3: the version line, feature lines, types and the 1-based inclusive convention are reported', async () => {
  const { format } = await sampleOf(fixture('genes.gff3'), 'genes.gff3');
  assert.equal(format.kind, 'gff3');
  assert.deepEqual(format.facts, [
    'Version line: ##gff-version 3.1.26',
    'Feature lines in the sample: 5',
    'Directive lines (##) in the sample: 2. Comment lines (#): 1',
    'Feature types in the sample: exon 2, gene 1, mRNA 1, CDS 1',
  ]);
  assert.deepEqual(format.columns, ['seqid', 'source', 'type', 'start', 'end', 'score', 'strand', 'phase', 'attributes']);
  assert.equal(format.rows.length, 5, 'the FASTA section is not listed as features');
  assert.deepEqual(format.rows[0], ['ctg123', '.', 'gene', '1000', '9000', '.', '+', '.', 'ID=gene00001;Name=EDEN']);
  assert.ok(format.notes.includes('A FASTA section starts inside the sample. The lines after it are sequence, not features.'));
  assert.ok(format.notes.some(n => /^GFF3 start and end are 1-based and both are part of the feature\./.test(n)));
  noValidityClaim(format);
  assert.deepEqual((await sampleOf(zlib.gzipSync(fixture('genes.gff3')), 'anything.gz')).format, format, 'the version line is enough, whatever the name');
});
test('GFF3: without a version line the .gff3 name and a fitting first line are both needed', async () => {
  const line = 'ctg1\tsrc\tgene\t5\t90\t.\t-\t.\tID=g1\n';
  const named = await sampleOf(line + 'ctg1\tsrc\tgene\tfive\t90\n', 'x.gff3');
  assert.equal(named.format.facts[0], 'Recognised by the .gff3 file name. The sample does not start with a ##gff-version line.');
  assert.ok(named.format.notes.includes('1 of the feature lines does not have 9 tab-separated columns with whole-number start and end.'));
  assert.equal((await sampleOf(line, 'x.txt')).format, undefined);
  assert.equal((await sampleOf('##gff-version 2\n' + line, 'old.gff')).format, undefined, 'GFF2 is not reported as GFF3');
});
test('formats: plain text and tables are left alone', async () => {
  for (const [name, body] of [['notes.txt', 'hello\nworld\n'], ['t.csv', 'a,b\n1,2\n'], ['reads.fastq', '@r1\nACGT\n+\nIIII\n'], ['seq.fasta', '>s\nACGT\n']]) {
    const result = await sampleOf(body, name);
    assert.equal(result.format, undefined, name);
    assert.equal(result.text, body);
  }
});

// ---------------------------------------------------------------- BAM, CRAM, BCF
test('BAM, BCF and CRAM are recognised by their first bytes, with a note that nothing in them is decoded', async () => {
  const bam = await sampleOf(fixture('tiny.bam'), 'reads.bam');
  assert.equal(bam.error, undefined, 'a BAM file is no longer answered with only "not UTF-8 text"');
  assert.equal(bam.binary, true);
  assert.equal(bam.text, undefined);
  assert.equal(bam.gzip, true);
  assert.equal(bam.format.kind, 'bam');
  assert.deepEqual(bam.format.facts, ['After gzip decompression the data starts with the BAM signature: the letters BAM, then a byte with the value 1.']);
  assert.match(bam.format.notes[0], /^BAM is a binary alignment format\. Its header and alignments are not decoded on this page yet\./);
  const bcf = await sampleOf(fixture('tiny.bcf'), 'calls.bcf');
  assert.equal(bcf.format.kind, 'bcf');
  assert.match(bcf.format.facts[0], /^After gzip decompression the data starts with the BCF signature: the letters BCF, then version bytes 2 and 2 \(BCF 2\.2\)\.$/);
  assert.match(bcf.format.notes[0], /Its header and records are not decoded on this page yet\./);
  const cram = await sampleOf(fixture('tiny.cram'), 'reads.cram');
  assert.equal(cram.gzip, false);
  assert.equal(cram.format.kind, 'cram');
  assert.match(cram.format.facts[0], /^The file starts with the CRAM signature: the letters CRAM, then version bytes 3 and 0 \(CRAM 3\.0\)\.$/);
  assert.match(cram.format.notes[0], /Its header and alignments are not decoded on this page yet\./);
  for (const result of [bam, bcf, cram]) {
    assert.equal(result.format.binary, true);
    assert.equal(result.format.rows, undefined, 'no table is offered for an undecoded format');
  }
  // The recognition goes by content, not by name, and is not fooled by ordinary text.
  assert.equal((await sampleOf(fixture('tiny.bam'), 'unnamed')).format.kind, 'bam');
  const words = await sampleOf('CRAMMING for the exam\n', 'notes.txt');
  assert.equal(words.format, undefined);
  assert.equal(words.text, 'CRAMMING for the exam\n');
  assert.match((await sampleOf(Buffer.from([0x42, 0x41, 0x4d, 0x02, 0, 0, 0, 0]), 'x.bam')).error, /not UTF-8 text/, 'a wrong signature byte is not called BAM');
});

// ---------------------------------------------------------------- gzip end-of-data check
test('gzip: complete files followed by zero padding are complete, with the padding reported', async () => {
  const text = 'a\tb\nc\td\n', whole = zlib.gzipSync(text);
  const exact = await sampleOf(whole);
  assert.deepEqual([exact.text, exact.partial, exact.padded, exact.truncated, exact.damaged], [text, false, false, false, false]);
  for (const zeros of [1, 2, 3, 4, 512, 9000]) {
    const result = await sampleOf(Buffer.concat([whole, Buffer.alloc(zeros)]));
    assert.equal(result.error, undefined, zeros + ' zero bytes');
    assert.deepEqual([result.text, result.partial, result.padded, result.truncated, result.damaged], [text, false, true, false, false], zeros + ' zero bytes');
  }
  const blocks = await sampleOf(Buffer.concat([bgzipLike(Buffer.from(text)), Buffer.alloc(512)]), 't.tsv.gz', 'tsv');
  assert.deepEqual(blocks.rows, [['a', 'b'], ['c', 'd']]);
  assert.deepEqual([blocks.partial, blocks.padded, blocks.damaged], [false, true, false], 'zeros after an empty bgzip end block');
  const junk = await sampleOf(Buffer.concat([whole, Buffer.alloc(600), Buffer.from('x')]));
  assert.deepEqual([junk.text, junk.padded, junk.damaged, junk.partial], [text, false, true, true], 'padding followed by other bytes is still unreadable data');
});
test('gzip: every way of cutting a two-member file short is noticed, and only the real ends count as complete', async () => {
  const first = zlib.gzipSync('first member line\n'.repeat(30)), second = zlib.gzipSync('second member, other words\n'.repeat(30));
  const file = Buffer.concat([first, second]);
  const complete = new Set([first.length, file.length]);
  for (let cut = 2; cut <= file.length; cut++) {
    const result = await sampleOf(file.subarray(0, cut));
    if (complete.has(cut)) {
      assert.deepEqual([result.truncated, result.partial, result.padded, result.damaged], [false, false, false, false], 'complete at ' + cut);
    } else if (result.error) {
      assert.match(result.error, /starts like gzip but could not be decompressed/, 'cut at ' + cut);
    } else {
      assert.deepEqual([result.truncated, result.partial, result.padded], [true, true, false], 'cut at ' + cut + ' must be reported as incomplete');
    }
  }
});
test('gzip: data that decompresses but does not match its stored checksum is reported, not passed as complete', async () => {
  const whole = Buffer.from(zlib.gzipSync('checksum protected line\n'.repeat(20)));
  whole[whole.length - 8] ^= 0xff;
  const result = await sampleOf(whole);
  assert.equal(result.text, 'checksum protected line\n'.repeat(20));
  assert.equal(result.truncated, true);
  const header = await sampleOf(Buffer.concat([Buffer.from([31, 139, 0]), Buffer.alloc(40)]));
  assert.match(header.error, /starts like gzip but could not be decompressed/, 'zeros after a broken header are not "complete with padding"');
  // A member without data ends with eight zero bytes, so a header followed only by zeros must not pass for one.
  const start = Buffer.from([31, 139, 8, 0, 0, 0, 0, 0, 0, 255]);
  const hollow = await sampleOf(Buffer.concat([start, Buffer.alloc(64)]));
  assert.match(hollow.error, /starts like gzip but could not be decompressed/);
  const afterData = await sampleOf(Buffer.concat([zlib.gzipSync('kept\n'), start, Buffer.alloc(64)]));
  assert.equal(afterData.text, 'kept\n');
  assert.deepEqual([afterData.truncated, afterData.partial, afterData.padded], [true, true, false]);
  const empty = await sampleOf(zlib.gzipSync(''));
  assert.deepEqual([empty.count, empty.truncated, empty.partial, empty.padded], [0, false, false, false], 'a real empty member is complete');
  const emptyPadded = await sampleOf(Buffer.concat([zlib.gzipSync('x\n'), zlib.gzipSync(''), Buffer.alloc(3)]));
  assert.deepEqual([emptyPadded.text, emptyPadded.truncated, emptyPadded.partial, emptyPadded.padded], ['x\n', false, false, true]);
});

// ---------------------------------------------------------------- checksum lists
test('lists: one space or a tab before the name is read, and binary-mode and leading-space names keep their meaning', () => {
  const read = text => L.decodeList(text).map(x => [x.line, x.name, x.digest]);
  assert.deepEqual(read(A + ' one-space.txt\n' + B + '\ttabbed name.bam\r\n' + A + '\t\ttwo tabs.txt\n'),
    [[1, 'one-space.txt', A], [2, 'tabbed name.bam', B], [3, 'two tabs.txt', A]]);
  assert.deepEqual(read(A + ' *binary.bin\n' + B + '   leading space.txt\n'), [[1, 'binary.bin', A], [2, ' leading space.txt', B]]);
  assert.deepEqual(read('\\' + A + ' back\\\\slash\n'), [[1, 'back\\slash', A]], 'escaped names work with one space too');
  assert.throws(() => L.decodeList(A + ' \n' + B + '  ok\n'), error => error.line === 1, 'a line without a name is still refused');
  assert.throws(() => L.decodeList(A + 'name-without-separator\n'), error => error.line === 1);
});
test('lists: BSD lines with trailing spaces or tabs are read', () => {
  const list = L.decodeList('SHA256 (reads.fastq.gz) = ' + A + ' \nSHA256 (b.txt) = ' + B + '\t \r\nSHA2-256(c.txt)= ' + A + '   \n');
  assert.deepEqual(list.map(x => [x.line, x.name, x.digest]), [[1, 'reads.fastq.gz', A], [2, 'b.txt', B], [3, 'c.txt', A]]);
});
test('lists: the note about another hash type has no wrong article, for any name or length', () => {
  const explain = text => { try { L.decodeList(text); } catch (error) { return L.explainListError(error); } throw new Error('accepted'); };
  const notes = [
    explain('MD5 (a.txt) = d41d8cd98f00b204e9800998ecf8427e\n'),
    explain('SHA1 (a.txt) = ' + 'a'.repeat(40) + ' \n'),
    explain('d41d8cd98f00b204e9800998ecf8427e  a.txt\n'),
    explain('d41d8cd98f00b204e9800998ecf8427e a.txt\n'),
    explain('abcdef01\ta.txt\n'),
    explain('a'.repeat(80) + '  a.txt\n'),
  ];
  assert.match(notes[0], /^Line 1 is not a SHA-256 checksum line\. It is labelled MD5\. Only SHA-256 is supported\. Accepted:/);
  assert.match(notes[1], /It is labelled SHA1\. Only SHA-256 is supported\./);
  assert.match(notes[2], /Its hash has 32 characters\. SHA-256 has 64\. Only SHA-256 is supported\./);
  assert.match(notes[3], /Its hash has 32 characters\./, 'the hint is given for a one-space line too');
  assert.match(notes[4], /Its hash has 8 characters\./);
  assert.match(notes[5], /Its hash has 80 characters\./);
  for (const note of notes) assert.doesNotMatch(note, /\ba (MD5|8|11|18|80|[aeiou])/i, note);
});
