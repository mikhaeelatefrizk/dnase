// The synthetic fixtures: reproducible from make-fixtures.py and internally consistent.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtempSync, readFileSync, readdirSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createWorker, SyncBlob} from './worker-context.mjs';

const HERE = fileURLToPath(new URL('./', import.meta.url));
const FIXTURES = join(HERE, 'fixtures');
const PYTHON = process.env.PYTHON || (process.platform === 'win32' ? 'python' : 'python3');
const read = name => readFileSync(join(FIXTURES, name), 'utf8');
const COMP = {A: 'T', C: 'G', G: 'C', T: 'A', a: 't', c: 'g', g: 'c', t: 'a', N: 'N'};
const revcomp = s => [...s].reverse().map(b => COMP[b]).join('');

function fasta(text) {
  const out = new Map();
  let name = null;
  for (const line of text.split('\n')) {
    if (line.startsWith('>')) { name = line.slice(1).split(/\s/)[0]; out.set(name, ''); }
    else if (name) out.set(name, out.get(name) + line.trim());
  }
  return out;
}

function fastq(text) {
  const lines = text.trimEnd().split('\n');
  const out = new Map();
  for (let i = 0; i < lines.length; i += 4) out.set(lines[i].slice(1).split(' ')[0], {seq: lines[i + 1], qual: lines[i + 3]});
  return out;
}

const CODE = (() => {
  const bases = 'TCAG';
  const aa = 'FFLLSSSSYY**CC*WLLLLPPPPHHQQRRRRIIIMTTTTNNKKSSRRVVVVAAAADDEEGGGG';
  const table = {};
  let k = 0;
  for (const a of bases) for (const b of bases) for (const c of bases) table[a + b + c] = aa[k++];
  return table;
})();
const translate = s => s.match(/.{3}/g).map(c => CODE[c.toUpperCase()]).join('');

test('make-fixtures.py reproduces the committed fixtures byte for byte', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dnase-fixtures-'));
  try {
    const run = spawnSync(PYTHON, ['-I', join(HERE, 'make-fixtures.py'), dir], {encoding: 'utf8'});
    assert.equal(run.status, 0, run.stderr);
    const committed = readdirSync(FIXTURES).sort();
    assert.deepEqual(readdirSync(dir).sort(), committed);
    for (const name of committed) assert.ok(readFileSync(join(dir, name)).equals(readFileSync(join(FIXTURES, name))), name);
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});

test('aln.sam holds exactly the FASTQ read pairs, in reference orientation, with CIGARs that fit', () => {
  const r1 = fastq(read('reads_1.fq'));
  const r2 = fastq(read('reads_2.fq'));
  const records = read('aln.sam').trimEnd().split('\n').filter(line => !line.startsWith('@')).map(line => line.split('\t'));
  assert.equal(records.length, r1.size + r2.size);
  for (const [name, flagText, rname, , , cigar, , , , seq, qual] of records) {
    const flag = Number(flagText);
    const read = (flag & 64 ? r1 : r2).get(name);
    assert.ok(read, name);
    assert.equal(seq, flag & 16 ? revcomp(read.seq) : read.seq, name);
    assert.equal(qual, flag & 16 ? [...read.qual].reverse().join('') : read.qual, name);
    if (flag & 4) {
      assert.equal(cigar, '*');
    } else {
      const consumed = [...cigar.matchAll(/(\d+)([MIS=X])/g)].reduce((n, m) => n + Number(m[1]), 0);
      assert.equal(consumed, seq.length, `${name} ${cigar}`);
      assert.notEqual(rname, '*');
    }
  }
  assert.ok(records.some(f => /\d+[ID]/.test(f[5])), 'some reads carry the sample\'s indels');
  assert.ok(records.some(f => Number(f[1]) & 1024), 'duplicates are flagged');
  assert.ok(records.some(f => f[4] === '0' && f[5] !== '*'), 'reads inside the duplication have MAPQ 0');
});

test('calls.vcf REF alleles are the reference bases', () => {
  const ref = fasta(read('ref.fa'));
  const rows = read('calls.vcf').trimEnd().split('\n').filter(line => !line.startsWith('#')).map(line => line.split('\t'));
  assert.ok(rows.length >= 15);
  for (const [chrom, pos, , refAllele] of rows) {
    assert.equal(ref.get(chrom).slice(Number(pos) - 1, Number(pos) - 1 + refAllele.length).toUpperCase(), refAllele, `${chrom}:${pos}`);
  }
});

test('genes.gff3 CDS pieces, read from ref.fa, are cds.fa and translate to proteins without internal stops', () => {
  const ref = fasta(read('ref.fa'));
  const cds = [...fasta(read('cds.fa')).values()];
  const pieces = new Map();
  for (const line of read('genes.gff3').split('\n')) {
    const f = line.split('\t');
    if (f[2] !== 'CDS') continue;
    const parent = /Parent=([^;]+)/.exec(f[8])[1];
    if (!pieces.has(parent)) pieces.set(parent, {chrom: f[0], strand: f[6], parts: []});
    pieces.get(parent).parts.push([Number(f[3]), Number(f[4])]);
  }
  const spliced = [...pieces.values()].map(({chrom, strand, parts}) => {
    const plus = parts.sort((a, b) => a[0] - b[0]).map(([s, e]) => ref.get(chrom).slice(s - 1, e)).join('');
    return (strand === '+' ? plus : revcomp(plus)).toUpperCase();
  });
  assert.deepEqual(spliced, cds);
  for (const sequence of cds) {
    const protein = translate(sequence);
    assert.equal(protein[0], 'M');
    assert.equal(protein.at(-1), '*');
    assert.ok(!protein.slice(0, -1).includes('*'));
  }
});

test('samtools calmd agrees with every NM and MD tag in aln.sam', async () => {
  const worker = createWorker();
  const input = name => ({name, data: new SyncBlob(readFileSync(join(FIXTURES, name)))});
  const result = await worker.call({id: 1, tool: 'samtools', version: '1.25', program: 'samtools',
    args: ['calmd', '-e', '/in/aln.sam', 'ref.fa'], inputs: [input('aln.sam'), input('ref.fa')]});
  assert.equal(result.exitCode, 0, result.stderr);
  assert.equal(result.stderr, '');
});
