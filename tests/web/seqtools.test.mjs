// Engine checks against independent Biopython values (reference.py -> reference.json).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { distURL, dataURL } from './site.mjs';
const T = await import(new URL('core/seqtools.js', distURL));
const here = dataURL;
const ref = JSON.parse(fs.readFileSync(new URL('reference.json', here), 'utf8'));
const bytes = name => fs.readFileSync(new URL(name, here));
function scan(name, options) {
  const data = bytes(name); let last;
  for (const size of [1, 7, 4096, 1 << 20]) {
    const s = T.createScanner(options);
    for (let i = 0; i < data.length; i += size) s.push(data.subarray(i, i + size));
    const text = JSON.stringify(s.finish());
    if (last !== undefined) assert.equal(text, last, 'result must not depend on chunk size ' + size);
    last = text;
  }
  return JSON.parse(last);
}
test('all 12 translation tables equal NCBI tables in Biopython', () => {
  for (const [code, { aa }] of Object.entries(ref.tables)) assert.equal(T.GENETIC_CODES[code][1], aa, 'table ' + code);
  assert.equal(Object.keys(ref.tables).length, Object.keys(T.GENETIC_CODES).length);
});
test('reverse complement, transcription and translation match Biopython, ambiguity codes included', () => {
  let checked = 0;
  for (const c of ref.cases) {
    if (!c.seq) continue;
    assert.equal(T.reverseComplement(c.seq), c.rc);
    assert.equal(T.transcribe(c.seq), c.rna);
    if (c.seq.includes('T')) assert.equal(T.reverseComplement(T.transcribe(c.seq)), T.transcribe(c.rc));
    for (const [key, expected] of Object.entries(c.tr)) {
      const [code, frame] = key.split(':').map(Number);
      assert.equal(T.translate(c.seq, { code, frame }), expected, key); checked += 1;
    }
  }
  assert.ok(checked > 500);
});
test('ORFs on both strands match a brute-force reference', () => {
  for (const o of ref.orfs) {
    const r = T.findOrfs(o.seq, { minAminoAcids: o.min });
    assert.equal(r.total, o.orfs.length);
    const key = x => x.join('|');
    assert.deepEqual(new Set(r.orfs.map(x => key([x.strand, x.frame, x.start, x.end, x.aminoAcids, x.protein]))), new Set(o.orfs.map(key)));
    for (const x of r.orfs.slice(0, 50)) {
      const piece = o.seq.slice(x.start - 1, x.end);
      const coding = x.strand === '+' ? piece : T.reverseComplement(piece);
      assert.equal(T.translate(coding), x.protein + '*');
    }
  }
});
test('IUPAC motif search on both strands matches regular-expression counts and positions', () => {
  for (const m of ref.motifs) {
    const r = T.findMotif(ref.motifSeq, m.motif);
    assert.equal(r.total, m.forward.length + m.reverse.length, m.motif);
    if (r.total <= 2000) assert.deepEqual(r.hits.map(h => h.start).sort((a, b) => a - b), [...m.forward, ...m.reverse].sort((a, b) => a - b));
  }
});
test('FASTA statistics, N50, k-mers and motif counts match, at every chunk size', () => {
  const r = scan('sample.fasta', { k: 3, motif: 'GANTC' }), e = ref.files.fasta;
  assert.deepEqual([r.format, r.records, r.bases, r.a, r.c, r.g, r.t, r.other], ['fasta', e.records, e.bases, e.a, e.c, e.g, e.t, e.other]);
  assert.deepEqual([r.minLength, r.maxLength, r.n50, r.l50, r.empty, r.lowercase, r.invalid], [e.min, e.max, e.n50, e.l50, e.empty, e.lowercase, 0]);
  assert.equal(r.motifHits, e.ganTc);
  assert.deepEqual(Object.fromEntries(r.kmers.rows.map(x => [x.kmer, x.count])), e.kmers3);
});
test('FASTQ quality statistics match, including quality lines that start with @ or +', () => {
  const r = scan('sample.fastq', {}), e = ref.files.fastq;
  assert.deepEqual([r.format, r.records, r.bases, r.q20, r.q30, r.qualitySum, r.minQuality, r.maxQuality], ['fastq', e.records, e.bases, e.q20, e.q30, e.qsum, e.minq, e.maxq]);
  assert.deepEqual(r.readsByMeanQuality, e.hist);
});
test('FASTQ to FASTA conversion is exact at every chunk size', () => {
  const data = bytes('sample.fastq');
  for (const size of [1, 13, 65536]) {
    const c = T.createFastqToFasta({ width: 0 }); const out = [];
    for (let i = 0; i < data.length; i += size) out.push(Buffer.from(c.push(data.subarray(i, i + size))));
    const end = c.finish(); out.push(Buffer.from(end.tail));
    assert.equal(Buffer.concat(out).toString(), ref.files.fastq.fasta);
    assert.equal(end.records, ref.files.fastq.records);
  }
});
test('malformed input is rejected with a reason, never silently counted', () => {
  const run = text => { const s = T.createScanner(); s.push(Buffer.from(text)); return s.finish(); };
  assert.throws(() => run('ACGT'), /FASTA or FASTQ/);
  assert.throws(() => run('@r\nACGT\n+\nII\n'), /4 bases but 2 quality/);
  assert.throws(() => run('@r\nACGT\n'), /incomplete/);
  assert.throws(() => run(''), /no FASTA or FASTQ/);
  assert.equal(run('>a\nAC\n\n\n>b\nGT \n').records, 2);
  const odd = run('>a\nACXZ\n'); assert.equal(odd.invalid, 2); assert.equal(odd.firstInvalid.character, 'X');
  assert.throws(() => T.cleanSequence('ACGU T'), /mixes T and U/);
  assert.throws(() => T.cleanSequence('ACGJ'), /not a nucleotide/);
  assert.equal(T.cleanSequence('>h\nac gt\n12 NN'), 'ACGTNN');
  assert.throws(() => T.parseMotif('A'.repeat(33)), /limited/);
});
test('restriction sites are found for every listed enzyme', () => {
  const dna = T.ENZYMES.map(([, site]) => site.replaceAll('N', 'A')).join('TTTTT');
  for (const row of T.restrictionSites(dna)) assert.ok(row.count >= 1, row.name);
  assert.equal(new Set(T.ENZYMES.map(e => e[0])).size, T.ENZYMES.length);
});
