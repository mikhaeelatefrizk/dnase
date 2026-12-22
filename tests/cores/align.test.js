// Pairwise alignment (hosted/core/align.js) and its matrices (hosted/core/matrices.js),
// checked against Biopython 1.87 PairwiseAligner (reference.py -> reference-align.json),
// against the official NCBI matrix files, and against a plain full-matrix Gotoh
// written here. No network and no Python at test time.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import * as A from '../../hosted/core/align.js';
import { NCBI_MATRIX_TEXT, readMatrix } from '../../hosted/core/matrices.js';

const here = new URL('./', import.meta.url);
const reference = JSON.parse(fs.readFileSync(new URL('reference-align.json', here), 'utf8'));

// ---------------------------------------------------------------- matrices --
test('the matrices are the official NCBI files, byte for byte, and read back to the same numbers', () => {
  for (const name of ['BLOSUM62', 'BLOSUM45', 'PAM250', 'NUC.4.4']) {
    const file = fs.readFileSync(new URL(`data/matrices/${name}`, here), 'ascii');
    assert.equal(NCBI_MATRIX_TEXT[name], file, name);
    // An independent reading of the file: letters on the first table line, then rows.
    const lines = file.split('\n').filter(line => line.trim() && !line.startsWith('#'));
    const letters = lines[0].trim().split(/\s+/);
    const { letters: read, scores } = readMatrix(NCBI_MATRIX_TEXT[name]);
    assert.equal(read, letters.join(''));
    lines.slice(1).forEach((line, i) => {
      const cells = line.trim().split(/\s+/);
      assert.equal(cells[0], letters[i]);
      cells.slice(1).forEach((cell, j) => assert.equal(scores[i * letters.length + j], Number(cell), `${name} ${letters[i]}${letters[j]}`));
    });
  }
  // Spot values everyone knows.
  const b62 = readMatrix(NCBI_MATRIX_TEXT.BLOSUM62), at = (m, x, y) => m.scores[m.letters.indexOf(x) * m.letters.length + m.letters.indexOf(y)];
  assert.deepEqual([at(b62, 'W', 'W'), at(b62, 'C', 'C'), at(b62, 'A', 'A'), at(b62, 'W', 'G'), at(b62, '*', '*')], [11, 9, 4, -2, 1]);
  const nuc = readMatrix(NCBI_MATRIX_TEXT['NUC.4.4']);
  assert.deepEqual([at(nuc, 'A', 'A'), at(nuc, 'A', 'T'), at(nuc, 'A', 'R'), at(nuc, 'N', 'N')], [5, -4, 1, -1]);
  assert.throws(() => readMatrix('  A C\nA 1 2\nC 3 1\n'), /not symmetric/);
  assert.throws(() => readMatrix('  A C\nA 1 2\n'), /1 rows for 2 letters/);
  assert.throws(() => readMatrix('  A C\nA 1 x\nC x 1\n'), /not a whole number/);
  assert.throws(() => readMatrix('  A C\nC 1 2\nA 2 1\n'), /does not match its letters/);
});

// --------------------------------------------------------------- Biopython --
function consistent(result, a, b, options) {
  const where = `${options.mode} ${a.length}x${b.length}`;
  assert.equal(result.valid, true, where);
  assert.equal(result.rescore, result.score, where);
  assert.deepEqual(A.checkAlignment(result, a, b, options).problems, [], where);
  assert.equal(A.scoreAlignment(result.alignedA, result.alignedB, options), result.score, where);
  assert.equal(result.alignedA.replaceAll('-', ''), a.toUpperCase().slice(result.startA - 1, result.endA), where);
  assert.equal(result.alignedB.replaceAll('-', ''), b.toUpperCase().slice(result.startB - 1, result.endB), where);
  if (options.mode !== 'local') {
    assert.deepEqual([result.startA, result.endA, result.startB, result.endB], [1, a.length, 1, b.length], where);
  }
  const columns = [...result.alignedA].map((x, k) => [x, result.alignedB[k]]);
  assert.equal(result.gapsA, columns.filter(([x]) => x === '-').length);
  assert.equal(result.gapsB, columns.filter(([, y]) => y === '-').length);
  assert.equal(result.identities + result.mismatches + result.gaps, result.length);
  assert.equal(result.markup.length, result.length);
  assert.equal([...result.markup].filter(c => c === '|').length, result.identities);
  const total = (cigar, ops) => [...cigar.matchAll(/(\d+)([MIDX=])/g)].filter(([, , op]) => ops.includes(op)).reduce((sum, [, n]) => sum + Number(n), 0);
  assert.equal(total(result.cigar, 'MD'), result.endA - result.startA + 1);
  assert.equal(total(result.cigar, 'MI'), result.endB - result.startB + 1);
  assert.equal(total(result.cigarExact, '='), result.identities);
  assert.equal(total(result.cigarExact, '=X'), total(result.cigar, 'M'));
}

test('optimal scores equal Biopython PairwiseAligner in global, local and semi-global mode, and every alignment re-scores to it', () => {
  const random = reference.cases.filter(c => c.kind.startsWith('random-'));
  assert.ok(random.length >= 300, `${random.length} random pairs`);
  assert.ok(random.filter(c => c.kind === 'random-dna').length >= 200 && random.filter(c => c.scheme === 'protein-blosum62' || c.scheme === 'protein-blosum62-emboss').length >= 150);
  assert.equal(reference.biopython, '1.87');
  let compared = 0;
  const kinds = new Set();
  for (const item of reference.cases) {
    const scheme = reference.schemes[item.scheme];
    for (const mode of reference.modes) {
      const options = { ...scheme, mode };
      const result = A.align(item.a, item.b, options);
      assert.ok(Math.abs(result.score - item.scores[mode]) < 1e-9, `${item.kind} ${item.scheme} ${mode}: ${result.score} vs Biopython ${item.scores[mode]}`);
      consistent(result, item.a, item.b, options);
      compared += 1;
    }
    kinds.add(item.kind.split(' ')[0]);
  }
  assert.ok(compared >= 1900, `${compared} alignments`);
  assert.deepEqual([...kinds].sort(), ['identical', 'length-1', 'long-dna', 'no-similarity', 'random-dna', 'random-iupac', 'random-protein', 'real-protein', 'unequal']);
});

test('real protein pairs: the globins, lysozymes and alpha-lactalbumin align as expected', () => {
  const proteins = new Map(fs.readFileSync(new URL('data/proteins.fasta', here), 'ascii').split('>').slice(1)
    .map(entry => { const [header, ...lines] = entry.trim().split('\n'); return [header.split(' ')[0], lines.join('')]; }));
  const options = { type: 'protein', matrix: 'BLOSUM62', gapOpen: -11, gapExtend: -1, mode: 'global' };
  const alphaBeta = A.align(proteins.get('NP_000549.1'), proteins.get('NP_000509.1'), options);
  const human = A.align(proteins.get('NP_000230.1'), proteins.get('NP_990612.1'), options);
  const lactalbumin = A.align(proteins.get('NP_000230.1'), proteins.get('NP_002280.1'), options);
  const unrelated = A.align(proteins.get('NP_000230.1'), proteins.get('NP_061820.1'), { ...options, mode: 'local' });
  // Haemoglobin alpha and beta are about 43% identical; human and chicken lysozyme about 60%.
  assert.ok(alphaBeta.identities / Math.min(142, 147) > 0.4 && alphaBeta.identities / 142 < 0.5, String(alphaBeta.identities));
  assert.ok(human.identity > 0.55 && human.identity < 0.7, String(human.identity));
  assert.ok(lactalbumin.identity > 0.3 && lactalbumin.identity < 0.45, String(lactalbumin.identity));
  assert.ok(unrelated.score < lactalbumin.score && unrelated.length < 60);
  for (const [item, a, b] of [[alphaBeta, 'NP_000549.1', 'NP_000509.1'], [human, 'NP_000230.1', 'NP_990612.1']]) {
    const expected = reference.cases.find(c => c.kind === `real-protein ${a} ${b}` && c.scheme === 'protein-blosum62');
    assert.equal(item.score, expected.scores.global);
  }
});

// ------------------------------------------------- an independent oracle --
// A plain Gotoh over the whole matrix, score only, written from the textbook
// recurrences and nothing else in this repository.
function gotoh(a, b, { mode, score, open, extend }) {
  const m = a.length, n = b.length, NEG = -Infinity;
  const gap = k => (k ? open + (k - 1) * extend : 0);
  const H = Array.from({ length: m + 1 }, () => new Array(n + 1).fill(NEG));
  const D = Array.from({ length: m + 1 }, () => new Array(n + 1).fill(NEG));
  const I = Array.from({ length: m + 1 }, () => new Array(n + 1).fill(NEG));
  const free = mode !== 'global';
  for (let i = 0; i <= m; i += 1) H[i][0] = free ? 0 : gap(i);
  for (let j = 0; j <= n; j += 1) H[0][j] = free ? 0 : gap(j);
  for (let i = 1; i <= m; i += 1) D[i][0] = mode === 'global' ? gap(i) : NEG;
  for (let j = 1; j <= n; j += 1) I[0][j] = mode === 'global' ? gap(j) : NEG;
  let best = mode === 'local' ? 0 : NEG;
  for (let i = 1; i <= m; i += 1) {
    for (let j = 1; j <= n; j += 1) {
      D[i][j] = Math.max(H[i - 1][j] + open, D[i - 1][j] + extend);
      I[i][j] = Math.max(H[i][j - 1] + open, I[i][j - 1] + extend);
      H[i][j] = Math.max(H[i - 1][j - 1] + score(a[i - 1], b[j - 1]), D[i][j], I[i][j]);
      if (mode === 'local') { H[i][j] = Math.max(H[i][j], 0); best = Math.max(best, H[i][j]); }
    }
  }
  if (mode === 'global') return H[m][n];
  if (mode === 'local') return best;
  for (let i = 0; i <= m; i += 1) best = Math.max(best, H[i][n]);
  for (let j = 0; j <= n; j += 1) best = Math.max(best, H[m][j]);
  return best;
}

test('a plain full-matrix Gotoh agrees, also for linear and zero gap scores, fractions and very unequal lengths', () => {
  let seed = 20261221;
  const random = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  const word = (length, letters) => Array.from({ length }, () => letters[Math.floor(random() * letters.length)]).join('');
  const schemes = [
    { match: 1, mismatch: -1, gapOpen: -1, gapExtend: -1 },
    { match: 2, mismatch: -1, gapOpen: 0, gapExtend: 0 },
    { match: 1.5, mismatch: -0.75, gapOpen: -2.25, gapExtend: -0.1 },
    { match: 3, mismatch: -2, gapOpen: -8, gapExtend: -0.5 },
    { match: 1, mismatch: 0, gapOpen: -3, gapExtend: -1 },
  ];
  let compared = 0;
  for (let k = 0; k < 150; k += 1) {
    const scheme = schemes[k % schemes.length];
    const long = k % 10 === 0;
    const a = word(long ? 1 + Math.floor(random() * 3) : Math.floor(random() * 40), 'ACGT');
    const b = word(long ? 150 + Math.floor(random() * 100) : Math.floor(random() * 40), 'ACGT');
    for (const mode of A.MODES) {
      const options = { ...scheme, mode };
      const expected = gotoh(a, b, { mode, score: (x, y) => (x === y ? scheme.match : scheme.mismatch), open: scheme.gapOpen, extend: scheme.gapExtend });
      for (const [x, y] of [[a, b], [b, a]]) {
        const result = A.align(x, y, options);
        assert.ok(Math.abs(result.score - expected) < 1e-9, `${mode} ${JSON.stringify(scheme)} ${x} / ${y}: ${result.score} vs ${expected}`);
        consistent(result, x, y, options);
        compared += 1;
      }
    }
  }
  assert.equal(compared, 900);
});

// ------------------------------------------------------------ edge cases --
test('edge cases: empty sequences, identical sequences, no similarity, one letter, very unequal lengths', () => {
  const emboss = { match: 5, mismatch: -4, gapOpen: -10, gapExtend: -0.5 };
  const pick = r => [r.score, r.alignedA, r.alignedB, r.startA, r.endA, r.startB, r.endB, r.cigar];
  assert.deepEqual(pick(A.align('', '', { ...emboss, mode: 'global' })), [0, '', '', 1, 0, 1, 0, '']);
  assert.deepEqual(pick(A.align('', 'ACG', { ...emboss, mode: 'global' })), [-11, '---', 'ACG', 1, 0, 1, 3, '3I']);
  assert.deepEqual(pick(A.align('ACGT', '', { ...emboss, mode: 'global' })), [-11.5, 'ACGT', '----', 1, 4, 1, 0, '4D']);
  assert.deepEqual(pick(A.align('ACG', '', { ...emboss, mode: 'semiglobal' })), [0, 'ACG', '---', 1, 3, 1, 0, '3D']);
  assert.deepEqual(pick(A.align('', 'ACG', { ...emboss, mode: 'local' })), [0, '', '', 1, 0, 1, 0, '']);
  for (const mode of A.MODES) {
    const same = A.align('ACGTTGCA'.repeat(50), 'acgttgca'.repeat(50), { ...emboss, mode });
    assert.deepEqual([same.score, same.identity, same.cigar, same.cigarExact], [2000, 1, '400M', '400=']);
  }
  assert.deepEqual(pick(A.align('AAAA', 'TTTT', { ...emboss, mode: 'local' })), [0, '', '', 1, 0, 1, 0, '']);
  assert.equal(A.align('AAAA', 'TTTT', { ...emboss, mode: 'global' }).score, -16);
  assert.equal(A.align('AAAA', 'TTTT', { ...emboss, mode: 'semiglobal' }).score, 0);
  assert.deepEqual(pick(A.align('A', 'A', { ...emboss, mode: 'global' })), [5, 'A', 'A', 1, 1, 1, 1, '1M']);
  assert.deepEqual(pick(A.align('A', 'C', { ...emboss, mode: 'global' })), [-4, 'A', 'C', 1, 1, 1, 1, '1M']);
  assert.deepEqual(pick(A.align('G', 'TTTTGTTTT', { ...emboss, mode: 'local' })), [5, 'G', 'G', 1, 1, 5, 5, '1M']);
  assert.deepEqual(pick(A.align('G', 'TTTTGTTTT', { ...emboss, mode: 'semiglobal' })), [5, '----G----', 'TTTTGTTTT', 1, 1, 1, 9, '4I1M4I']);
  const long = 'ACGT'.repeat(1500);
  const short = A.align('GTAC', long, { ...emboss, mode: 'local' });
  // GTAC occurs in ACGTACGT..., so the best local alignment is the whole of A.
  assert.deepEqual([short.score, short.length, short.startA, short.endA, short.endB - short.startB, short.cigar], [20, 4, 1, 4, 3, '4M']);
  const global = A.align(long, 'CGTA', { ...emboss, mode: 'global' });
  assert.equal(global.score, 20 + 2 * (-10 + 2997 * -0.5));
  consistent(global, long, 'CGTA', { ...emboss, mode: 'global' });
});

test('hand-checked alignments: the Smith-Waterman textbook example, Needleman-Wunsch GATTACA, U read as T, gap lengths', () => {
  const sw = A.align('TGTTACGG', 'GGTTGACTA', { match: 3, mismatch: -3, gapOpen: -2, gapExtend: -2, mode: 'local' });
  assert.deepEqual([sw.score, sw.alignedA, sw.alignedB, sw.markup, sw.startA, sw.endA, sw.startB, sw.endB, sw.cigar, sw.cigarExact],
    [13, 'GTT-AC', 'GTTGAC', '||| ||', 2, 6, 2, 7, '3M1I2M', '3=1I2=']);
  const nw = A.align('GATTACA', 'GCATGCU', { match: 1, mismatch: -1, gapOpen: -1, gapExtend: -1 });
  assert.deepEqual([nw.score, nw.identities, nw.mismatches, nw.gaps, nw.gapOpens, nw.alignedB.replaceAll('-', '')], [0, 4, 2, 2, 2, 'GCATGCU']);
  const rna = A.align('ACGU', 'acgt', {});
  assert.deepEqual([rna.score, rna.alignedA, rna.alignedB, rna.identity, rna.markup], [20, 'ACGU', 'ACGT', 1, '||||']);
  // A gap of k letters scores gapOpen + (k - 1) * gapExtend: 7 matches and one gap of 3.
  const gap = A.align('AAAAAAAAAA', 'AAAAAAA', { match: 5, mismatch: -4, gapOpen: -10, gapExtend: -0.5 });
  assert.deepEqual([gap.score, gap.gaps, gap.gapOpens, gap.cigar], [35 - 11, 3, 1, '2M3D5M']);
  // BLAST's existence 11 and extension 1 is gapOpen -12 here: the same gap of 3 costs 14.
  assert.equal(A.align('AAAAAAAAAA', 'AAAAAAA', { match: 5, mismatch: -4, gapOpen: -12, gapExtend: -1 }).score, 35 - 14);
  // A semi-global overlap: the ends hang over for free.
  const overlap = A.align('ACGTTTTTTTTTT', 'TTTTTTTTTTGCA', { match: 1, mismatch: -1, gapOpen: -2, gapExtend: -1, mode: 'semiglobal' });
  assert.deepEqual([overlap.score, overlap.alignedA, overlap.alignedB, overlap.cigar], [10, 'ACGTTTTTTTTTT---', '---TTTTTTTTTTGCA', '3D10M3I']);
});

test('IUPAC codes: identical codes match by default; with iupac true codes that share a base match; NUC.4.4 scores partly', () => {
  const plain = { match: 2, mismatch: -3, gapOpen: -50, gapExtend: -50 };
  assert.equal(A.align('NNRY', 'NNRY', plain).score, 8);
  assert.equal(A.align('NARA', 'ANAR', plain).score, -12);
  assert.equal(A.align('NARA', 'ANAR', { ...plain, iupac: true }).score, 8);
  assert.equal(A.align('RY', 'YR', { ...plain, iupac: true }).score, -6);
  const iupac = A.align('NAR', 'ANA', { ...plain, iupac: true });
  assert.deepEqual([iupac.alignedA, iupac.alignedB, iupac.identities, iupac.similarities, iupac.markup], ['NAR', 'ANA', 0, 3, ':::']);
  assert.equal(A.align('ARN', 'AAA', { type: 'dna', matrix: 'NUC.4.4', gapOpen: -10, gapExtend: -0.5 }).score, 5 + 1 - 2);
});

// ------------------------------------------------------------- re-scoring --
test('scoreAlignment counts columns from the options alone, and checkAlignment catches a result that does not add up', () => {
  const options = { match: 1, mismatch: -1, gapOpen: -3, gapExtend: -1 };
  assert.equal(A.scoreAlignment('AC--GT', 'ACTTGA', options), 1 + 1 - 4 + 1 - 1);
  assert.equal(A.scoreAlignment('--ACGT--', 'TTACGTAA', options), -4 + 4 - 4);
  assert.equal(A.scoreAlignment('--ACGT--', 'TTACGTAA', { ...options, mode: 'semiglobal' }), 4);
  assert.equal(A.scoreAlignment('A-C', '-G-', { ...options, mode: 'semiglobal' }), -3);
  assert.equal(A.scoreAlignment('A-', '-G', { ...options, mode: 'semiglobal' }), 0);
  assert.equal(A.scoreAlignment('A-T', 'AG-', options), 1 - 3 - 3);
  assert.equal(A.scoreAlignment('', '', options), 0);
  assert.throws(() => A.scoreAlignment('A-', '-', options), /same length/);
  assert.throws(() => A.scoreAlignment('A-', 'A-', options), /Column 2 has a gap in both sequences/);
  assert.throws(() => A.scoreAlignment('AJ', 'AA', options), /Column 2 has a letter that is not in the scoring scheme/);
  const good = A.align('ACGTACGT', 'ACGACGT', options);
  assert.deepEqual(A.checkAlignment(good, 'ACGTACGT', 'ACGACGT', options), { valid: true, problems: [], rescore: good.score });
  const tampered = [
    [{ ...good, score: good.score + 1 }, /scores \d+, not the optimal/],
    [{ ...good, alignedA: good.alignedA.replace('C', 'G') }, /letters of A are not those of the input/],
    [{ ...good, endB: good.endB - 1 }, /letters of B are not those of the input/],
    [{ ...good, cigar: '8M' }, /CIGAR does not add up/],
    [{ ...good, length: good.length + 1 }, /aligned strings and the length differ/],
  ];
  for (const [result, problem] of tampered) {
    const check = A.checkAlignment(result, 'ACGTACGT', 'ACGACGT', options);
    assert.equal(check.valid, false);
    assert.ok(check.problems.some(text => problem.test(text)), check.problems.join(' | '));
  }
});

// ------------------------------------------------------- chunks and limits --
test('work done in small steps gives the same result, reports rising progress and can be cancelled', async () => {
  let seed = 99;
  const random = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  const a = Array.from({ length: 900 }, () => 'ACGT'[Math.floor(random() * 4)]).join('');
  const b = a.slice(100, 800).replace(/A/g, (x, k) => (k % 17 ? x : 'T'));
  for (const mode of A.MODES) {
    const options = { match: 2, mismatch: -3, gapOpen: -5, gapExtend: -2, mode };
    const whole = A.align(a, b, options);
    const job = A.createAlignment(a, b, options);
    const fractions = [];
    let state;
    do { state = job.step(5_000); fractions.push(state.fraction); } while (!state.done);
    assert.ok(fractions.length > 20, `${mode}: ${fractions.length} steps`);
    assert.ok(fractions.every((f, k) => k === 0 || f >= fractions[k - 1]) && fractions.at(-1) === 1 && fractions.slice(0, -1).every(f => f < 1));
    assert.deepEqual(state.result, whole);
    assert.deepEqual(job.step(), { done: true, fraction: 1, cells: state.cells, result: whole });
    const seen = [];
    assert.deepEqual(await A.alignAsync(a, b, { ...options, sliceCells: 20_000, onProgress: f => { seen.push(f); } }), whole);
    assert.ok(seen.length > 5 && seen.at(-1) === 1);
  }
  const job = A.createAlignment(a, b, {});
  job.step(10_000);
  job.cancel();
  assert.throws(() => job.step(), error => error instanceof A.AlignError && error.cancelled && error.message === 'Alignment cancelled.');
  const controller = new AbortController();
  let calls = 0;
  await assert.rejects(A.alignAsync(a, b, { signal: controller.signal, sliceCells: 10_000, onProgress: () => { calls += 1; if (calls === 3) controller.abort(); } }),
    error => error instanceof A.AlignError && error.cancelled);
  assert.equal(calls, 3);
  let asked = 0;
  await assert.rejects(A.alignAsync(a, b, { stopped: () => ++asked > 2, sliceCells: 10_000 }), { name: 'AlignError', message: 'Alignment cancelled.' });
});

test('memory stays linear: a 2,000,000 by 100 alignment needs a few megabytes, not one byte per cell', () => {
  const a = 'ACGTTGCAAC'.repeat(200_000), b = 'TTGCAACGTA'.repeat(10);
  globalThis.gc?.();
  const before = process.memoryUsage();
  const result = A.align(a, b, { mode: 'global' });
  const after = process.memoryUsage();
  assert.deepEqual([result.startA, result.endA, result.startB, result.endB], [1, a.length, 1, b.length]);
  // Linear space costs time instead: the cells are visited about twice.
  assert.ok(result.cells >= 2_000_000 * 100 && result.cells <= 2.2 * 2_000_000 * 100, String(result.cells));
  // A full traceback matrix would hold 200,000,000 cells. The arrays here grow with the shorter sequence.
  const grown = (after.heapUsed + after.arrayBuffers - before.heapUsed - before.arrayBuffers) / 1e6;
  assert.ok(grown < 120, `${grown.toFixed(1)} MB`);
});

test('limits and bad input are refused before any work, in plain words', () => {
  assert.throws(() => A.createAlignment('A'.repeat(40_000), 'C'.repeat(30_000)),
    { name: 'AlignError', message: 'This alignment needs 1,200,000,000 cells (40,000 × 30,000 letters). The limit is 1,000,000,000 cells. Align shorter regions.' });
  assert.throws(() => A.createAlignment('A'.repeat(10_000_001), ''), { message: 'Sequence A has 10,000,001 letters. The limit is 10,000,000.' });
  const refused = [
    [['ACGX', 'ACGT'], {}, 'Sequence A has "X" at position 4, which is not a nucleotide code. It is an amino-acid letter: align proteins with type "protein".'],
    [['ACGT', 'AC-T'], {}, 'Sequence B has "-" at position 3, which is not a nucleotide code.'],
    [['ACGT', 'AC T'], {}, 'Sequence B has " " at position 3, which is not a nucleotide code.'],
    [['MKUV', 'MKV'], { type: 'protein' }, 'Sequence A has "U" at position 3, which is not in the BLOSUM62 matrix. Write it as X (any amino acid) to align it.'],
    [['MKV', 'MK😀'], { type: 'protein' }, 'Sequence B has "😀" at position 3, which is not in the BLOSUM62 matrix.'],
    [[5, 'A'], {}, 'Sequence A must be text.'],
    [['A', 'A'], { mode: 'fit' }, 'mode must be "global", "local" or "semiglobal".'],
    [['A', 'A'], { type: 'rna' }, 'type must be "dna" or "protein".'],
    [['A', 'A'], { gapOpen: -1, gapExtend: -2 }, 'Gap scores must satisfy gapOpen <= gapExtend <= 0: opening a gap never scores more than extending one.'],
    [['A', 'A'], { gapExtend: 1, gapOpen: 1 }, 'Gap scores must satisfy gapOpen <= gapExtend <= 0: opening a gap never scores more than extending one.'],
    [['A', 'A'], { match: 0.0001 }, 'Scores must be multiples of 0.001.'],
    [['A', 'A'], { match: Infinity }, 'match must be a number between -1,000,000 and 1,000,000.'],
    [['A', 'A'], { mismatch: '1' }, 'mismatch must be a number between -1,000,000 and 1,000,000.'],
    [['A', 'A'], { iupac: 'yes' }, 'iupac must be true or false.'],
    [['A', 'A'], { matrix: 'BLOSUM62' }, 'matrix must be "NUC.4.4" for DNA.'],
    [['A', 'A'], { type: 'protein', matrix: 'BLOSUM80' }, 'matrix must be "BLOSUM62", "BLOSUM45" or "PAM250" for protein.'],
    [['A', 'A'], { type: 'protein', match: 1 }, 'match, mismatch and iupac are not used with a matrix.'],
  ];
  for (const [[a, b], options, message] of refused) assert.throws(() => A.align(a, b, options), { name: 'AlignError', message }, message);
  assert.throws(() => A.align('A', 'A', null), { message: 'Options must be an object.' });
  // Protein letters that are in the matrix, in either case.
  assert.equal(A.align('mkvbzx*', 'MKVBZX*', { type: 'protein' }).identities, 7);
});

test('a caller can lower the cell limit, and a finished job keeps its result', () => {
  assert.throws(() => A.createAlignment('ACGT'.repeat(100), 'ACGT'.repeat(100), { maxCells: 100_000 }),
    { name: 'AlignError', message: 'This alignment needs 160,000 cells (400 × 400 letters). The limit is 100,000 cells. Align shorter regions.' });
  for (const maxCells of [0, 2.5, 1_000_000_001, '5']) {
    assert.throws(() => A.createAlignment('A', 'A', { maxCells }), { message: 'maxCells must be a whole number from 1 to 1,000,000,000.' });
  }
  const job = A.createAlignment('ACGTACGT', 'ACGACGT', { maxCells: 56 });
  assert.equal(job.done, false);
  assert.equal(job.result, null);
  job.step(Infinity);
  assert.equal(job.done, true);
  assert.deepEqual(job.result, A.align('ACGTACGT', 'ACGACGT'));
  job.cancel();
  assert.throws(() => job.step(), { message: 'Alignment cancelled.' });
});

test('a local alignment never starts with a stretch that scores 0, so of equal scores the shorter is given', () => {
  const options = { match: 1, mismatch: -1, gapOpen: -5, gapExtend: -5, mode: 'local' };
  // A/A then C/T sum to 0: the alignment starts after them.
  const result = A.align('ACGGGG', 'ATGGGG', options);
  assert.deepEqual([result.score, result.alignedA, result.startA, result.startB, result.cigar], [4, 'GGGG', 3, 3, '4M']);
  assert.equal(A.scoreAlignment('ACGGGG', 'ATGGGG', options), result.score);
});
