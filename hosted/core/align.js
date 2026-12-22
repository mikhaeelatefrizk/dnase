// DNAse pairwise alignment. Pure functions with no network, storage or DOM use.
// Everything here runs on the visitor's device.
//
// Modes
//   "global"      Needleman-Wunsch: both sequences from end to end.
//   "local"       Smith-Waterman: the best-scoring pair of regions, or nothing (score 0).
//   "semiglobal"  free end gaps: gaps before the first or after the last letter
//                 of either sequence score 0, so one sequence can overhang the other.
//
// Scores
//   Gaps are affine (Gotoh): a gap of length k scores gapOpen + (k - 1) * gapExtend,
//   with gapOpen <= gapExtend <= 0. This is the convention of Biopython's
//   PairwiseAligner (open_gap_score, extend_gap_score) and of EMBOSS needle and
//   water (-gapopen 10 -gapextend 0.5 is gapOpen -10, gapExtend -0.5). BLAST counts
//   differently: its "existence 11, extension 1" is gapOpen -12, gapExtend -1 here.
//   A deletion may follow an insertion directly; they are two gaps.
//   type "dna" (the default): DNA and RNA, U read as T. match and mismatch score
//   two letters; identical letters match. With iupac: true two codes match when
//   they share a base, so N matches every code and R does not match Y. With
//   matrix: "NUC.4.4" the NCBI IUPAC matrix is used instead (EMBOSS EDNAFULL).
//   type "protein": matrix "BLOSUM62" (the default), "BLOSUM45" or "PAM250", from
//   the official NCBI files in matrices.js. Letters must be in the matrix.
//   Scores may have fractions down to 0.001; they are scaled to whole numbers, so
//   the arithmetic is exact.
//
// Memory and time
//   Linear space. The alignment is found by the divide-and-conquer method of
//   Myers and Miller (CABIOS 4:11-17, 1988) for affine gaps, so memory grows with
//   the length of the shorter sequence only, never with the product of the
//   lengths: four arrays of 8 bytes per letter of it, one byte per alignment
//   column, and the result strings. Time grows with the product: the cells are
//   visited about twice (three times for local and semi-global, which first find
//   where the best alignment starts and ends). An alignment may need at most
//   ALIGN_LIMITS.maxCells cells (length of A times length of B; options.maxCells
//   may set a lower limit). A larger one is refused before any work, with a
//   message that states the limit. Measured with Node 24 on a laptop: about
//   13 ns per cell global and 20 to 26 ns per cell local, so the limit of
//   1,000,000,000 cells is roughly 15 to 25 seconds of work in a worker.
//
// Chunks, progress and cancelling
//   createAlignment(a, b, options) checks everything and returns a job. Each
//   job.step(cells) does about that many cells of work and returns
//   { done, fraction, result }, so a worker can run a long alignment in slices,
//   post the fraction between them, and stop when asked (job.cancel()).
//   alignAsync() does this with an onProgress callback, an AbortSignal or a
//   stopped() function, and yields to the event loop between slices. align()
//   runs a job to the end at once. In a module worker, for example:
//     let stop = false;
//     self.onmessage = async ({ data }) => {
//       if (data.type === 'stop') { stop = true; return; }
//       const result = await alignAsync(data.a, data.b, { ...data.options, stopped: () => stop,
//         onProgress: fraction => self.postMessage({ type: 'progress', fraction }) });
//       self.postMessage({ type: 'done', result });
//     };
//   (Reset stop for each new job, and catch AlignError to report bad input.)
//
// Result
//   { mode, score, alignedA, alignedB, markup, startA, endA, startB, endB, length,
//     identities, similarities, mismatches, gaps, gapOpens, gapsA, gapsB,
//     identity, similarity, cigar, cigarExact, rescore, valid, cells }
//   Coordinates are 1-based and inclusive; when a sequence has no letter in the
//   alignment its end is start - 1. Aligned strings are upper case with "-" for
//   gaps. markup has "|" for identical letters, ":" for other pairs that score
//   above 0, "." for the remaining pairs and " " for gaps. identity and similarity
//   are fractions of the alignment length (null for an empty alignment). A is the
//   reference of the CIGAR: M (or = and X) pairs a letter of A with one of B, D is
//   a letter of A against a gap, I a letter of B against a gap. Free end gaps of
//   a semi-global alignment are in the strings and the counts.
//   Every result is scored again from its aligned strings by scoreAlignment(),
//   and its letters are compared with the input at the reported coordinates. A
//   result that fails either check is never returned: AlignError is thrown.

import { NCBI_MATRIX_TEXT, readMatrix } from './matrices.js';

export const ALIGN_LIMITS = Object.freeze({
  maxLength: 10_000_000,
  maxCells: 1_000_000_000,
  stepCells: 4_000_000,
});

export class AlignError extends Error {
  constructor(message, { cancelled = false } = {}) {
    super(message);
    this.name = 'AlignError';
    this.cancelled = cancelled;
  }
}
const fail = message => { throw new AlignError(message); };
const number = value => value.toLocaleString('en-US');

export const MODES = Object.freeze(['global', 'local', 'semiglobal']);
export const PROTEIN_MATRICES = Object.freeze(['BLOSUM62', 'BLOSUM45', 'PAM250']);
export const DEFAULTS = Object.freeze({
  dna: Object.freeze({ match: 5, mismatch: -4, gapOpen: -10, gapExtend: -0.5 }),
  protein: Object.freeze({ matrix: 'BLOSUM62', gapOpen: -10, gapExtend: -0.5 }),
});

// --------------------------------------------------------------- scoring --
const NUCLEOTIDES = 'ACGTRYSWKMBDHVN';
const BASE_SETS = { A: 1, C: 2, G: 4, T: 8, R: 5, Y: 10, S: 6, W: 9, K: 12, M: 3, B: 14, D: 13, H: 11, V: 7, N: 15 };
const matrices = new Map();
const matrix = name => {
  if (!matrices.has(name)) matrices.set(name, readMatrix(NCBI_MATRIX_TEXT[name]));
  return matrices.get(name);
};
const SCALES = [1, 2, 4, 5, 8, 10, 20, 25, 40, 50, 100, 125, 200, 250, 400, 500, 1000];

function finite(value, name) {
  if (typeof value !== 'number' || !Number.isFinite(value) || Math.abs(value) > 1e6) fail(`${name} must be a number between -1,000,000 and 1,000,000.`);
  return value;
}

/**
 * The scoring scheme for options, checked. Returns { type, mode, letters,
 * index (letter code to matrix row, or -1), size, scores (scaled), scale,
 * gapOpen, gapExtend, name }. Used by createAlignment and scoreAlignment.
 */
export function scoringScheme(options = {}) {
  if (options === null || typeof options !== 'object') fail('Options must be an object.');
  const { type = 'dna', mode = 'global' } = options;
  if (type !== 'dna' && type !== 'protein') fail('type must be "dna" or "protein".');
  if (!MODES.includes(mode)) fail('mode must be "global", "local" or "semiglobal".');
  const defaults = DEFAULTS[type];
  const gapOpen = finite(options.gapOpen ?? defaults.gapOpen, 'gapOpen');
  const gapExtend = finite(options.gapExtend ?? defaults.gapExtend, 'gapExtend');
  if (gapExtend > 0 || gapOpen > gapExtend) fail('Gap scores must satisfy gapOpen <= gapExtend <= 0: opening a gap never scores more than extending one.');
  let letters, values, name;
  if (type === 'protein' || options.matrix !== undefined) {
    name = options.matrix ?? defaults.matrix;
    const allowed = type === 'protein' ? PROTEIN_MATRICES : ['NUC.4.4'];
    if (!allowed.includes(name)) fail(`matrix must be ${allowed.map(m => `"${m}"`).join(', ').replace(/, ([^,]*)$/, ' or $1')} for ${type === 'protein' ? 'protein' : 'DNA'}.`);
    if (options.match !== undefined || options.mismatch !== undefined || options.iupac !== undefined) fail('match, mismatch and iupac are not used with a matrix.');
    ({ letters, scores: values } = matrix(name));
  } else {
    const match = finite(options.match ?? defaults.match, 'match');
    const mismatch = finite(options.mismatch ?? defaults.mismatch, 'mismatch');
    const iupac = options.iupac ?? false;
    if (typeof iupac !== 'boolean') fail('iupac must be true or false.');
    letters = NUCLEOTIDES;
    values = new Float64Array(letters.length ** 2);
    for (let i = 0; i < letters.length; i += 1) {
      for (let j = 0; j < letters.length; j += 1) {
        const same = iupac ? (BASE_SETS[letters[i]] & BASE_SETS[letters[j]]) !== 0 : i === j;
        values[i * letters.length + j] = same ? match : mismatch;
      }
    }
    name = iupac ? 'IUPAC match/mismatch' : 'match/mismatch';
  }
  const all = [gapOpen, gapExtend, ...values];
  const scale = SCALES.find(s => all.every(v => Math.abs(v * s - Math.round(v * s)) < 1e-9));
  if (scale === undefined) fail('Scores must be multiples of 0.001.');
  const size = letters.length;
  const scores = new Float64Array(size * size);
  for (let i = 0; i < scores.length; i += 1) scores[i] = Math.round(values[i] * scale);
  const index = new Int16Array(128).fill(-1);
  for (let i = 0; i < size; i += 1) {
    index[letters.charCodeAt(i)] = i;
    index[letters.toLowerCase().charCodeAt(i)] = i;
  }
  if (type === 'dna') { index[85] = index[84]; index[117] = index[84]; }
  return { type, mode, letters, index, size, scores, scale, gapOpen: Math.round(gapOpen * scale), gapExtend: Math.round(gapExtend * scale), name };
}

function encode(sequence, which, scheme) {
  if (typeof sequence !== 'string') fail(`Sequence ${which} must be text.`);
  if (sequence.length > ALIGN_LIMITS.maxLength) fail(`Sequence ${which} has ${number(sequence.length)} letters. The limit is ${number(ALIGN_LIMITS.maxLength)}.`);
  const codes = new Uint8Array(sequence.length);
  for (let i = 0; i < sequence.length; i += 1) {
    const c = sequence.charCodeAt(i);
    const code = c < 128 ? scheme.index[c] : -1;
    if (code < 0) {
      const letter = String.fromCodePoint(sequence.codePointAt(i));
      const where = `Sequence ${which} has "${letter}" at position ${number(i + 1)}`;
      if (scheme.type === 'dna') {
        fail(`${where}, which is not a nucleotide code.${/[EFILPQJOXZ*]/i.test(letter) ? ' It is an amino-acid letter: align proteins with type "protein".' : ''}`);
      }
      fail(`${where}, which is not in the ${scheme.name} matrix.${/[UOJ]/i.test(letter) ? ' Write it as X (any amino acid) to align it.' : ''}`);
    }
    codes[i] = code;
  }
  return codes;
}

// ------------------------------------------------------------------- core --
const NEG = -Infinity;
const MATCH = 0, DELETE = 1, INSERT = 2; // DELETE: a letter of the row sequence against a gap

// Forward Gotoh over rows i0+1..i1 and columns j0..j1, from node (i0, j0).
// tb is the extra score for opening a deletion that starts at that node: the
// usual gapOpen - gapExtend, or 0 when it continues a deletion before it.
// Afterwards CC[j] is the best score of a path from (i0, j0) to (i1, j) and
// DD[j] the best of one that ends with a deletion.
function* forward(job, i0, i1, j0, j1, tb) {
  const { rows, cols, scores, size, open, extend, CC, DD } = job;
  CC[j0] = 0;
  DD[j0] = NEG;
  for (let j = j0 + 1; j <= j1; j += 1) { CC[j] = open + (j - j0 - 1) * extend; DD[j] = NEG; }
  for (let i = i0 + 1; i <= i1; i += 1) {
    const row = rows[i - 1] * size;
    let diagonal = CC[j0];
    let h = tb + (i - i0) * extend;
    CC[j0] = h;
    DD[j0] = h;
    let insert = NEG;
    for (let j = j0 + 1; j <= j1; j += 1) {
      const opened = h + open, extended = insert + extend;
      insert = opened > extended ? opened : extended;
      const up = CC[j];
      const openedD = up + open, extendedD = DD[j] + extend;
      const remove = openedD > extendedD ? openedD : extendedD;
      DD[j] = remove;
      let best = diagonal + scores[row + cols[j - 1]];
      if (remove > best) best = remove;
      if (insert > best) best = insert;
      diagonal = up;
      CC[j] = best;
      h = best;
    }
    job.cells += j1 - j0 + 1;
    if (job.cells >= job.pauseAt) yield;
  }
}

// The same from the other end: rows i1..i0+1 backwards, ending at node (i1, j1).
// te is the extra score for opening a deletion that ends at that node.
// Afterwards RR[j] is the best score of a path from (i0, j) to (i1, j1) and SS[j]
// the best of one that starts with a deletion.
function* reverse(job, i0, i1, j0, j1, te) {
  const { rows, cols, scores, size, open, extend, RR, SS } = job;
  RR[j1] = 0;
  SS[j1] = NEG;
  for (let j = j1 - 1; j >= j0; j -= 1) { RR[j] = open + (j1 - j - 1) * extend; SS[j] = NEG; }
  for (let i = i1 - 1; i >= i0; i -= 1) {
    const row = rows[i] * size;
    let diagonal = RR[j1];
    let h = te + (i1 - i) * extend;
    RR[j1] = h;
    SS[j1] = h;
    let insert = NEG;
    for (let j = j1 - 1; j >= j0; j -= 1) {
      const opened = h + open, extended = insert + extend;
      insert = opened > extended ? opened : extended;
      const down = RR[j];
      const openedD = down + open, extendedD = SS[j] + extend;
      const remove = openedD > extendedD ? openedD : extendedD;
      SS[j] = remove;
      let best = diagonal + scores[row + cols[j]];
      if (remove > best) best = remove;
      if (insert > best) best = insert;
      diagonal = down;
      RR[j] = best;
      h = best;
    }
    job.cells += j1 - j0 + 1;
    if (job.cells >= job.pauseAt) yield;
  }
}

function emit(job, op, count) {
  const { ops } = job;
  for (let k = 0; k < count; k += 1) ops[job.opCount + k] = op;
  job.opCount += count;
}

// Myers and Miller: the optimal global alignment of rows i0+1..i1 with columns
// j0+1..j1 in linear space. Sub-problems are kept on a stack, so the work can
// stop at any row and go on later. tb and te are as in forward and reverse.
// The operations are appended to job.ops in order. Returns the optimal score.
function* globalAlignment(job, i0, i1, j0, j1, tb, te) {
  const { rows, cols, scores, size, open, extend, gap, CC, DD, RR, SS } = job;
  const stack = [[i0, i1, j0, j1, tb, te]];
  let optimum = null;
  while (stack.length) {
    const task = stack.pop();
    if (task.length === 1) { emit(job, DELETE, 2); continue; }
    const [a0, a1, b0, b1, sb, se] = task;
    const m = a1 - a0, n = b1 - b0;
    let value;
    if (n === 0) {
      emit(job, DELETE, m);
      value = m ? m * extend + Math.max(sb, se) : 0;
    } else if (m === 0) {
      emit(job, INSERT, n);
      value = open + (n - 1) * extend;
    } else if (m === 1) {
      // One letter of the rows: against one column with gaps around it, or as a
      // deletion next to an insertion of every column.
      const row = rows[a0] * size;
      let best = NEG, at = -1;
      for (let j = b0 + 1; j <= b1; j += 1) {
        const left = j - b0 - 1, right = b1 - j;
        const score = (left ? open + (left - 1) * extend : 0) + scores[row + cols[j - 1]] + (right ? open + (right - 1) * extend : 0);
        if (score > best) { best = score; at = j; }
      }
      const alone = Math.max(sb, se) + extend + open + (n - 1) * extend;
      if (alone > best) {
        best = alone;
        if (sb >= se) { emit(job, DELETE, 1); emit(job, INSERT, n); } else { emit(job, INSERT, n); emit(job, DELETE, 1); }
      } else {
        emit(job, INSERT, at - b0 - 1);
        emit(job, MATCH, 1);
        emit(job, INSERT, b1 - at);
      }
      value = best;
      job.cells += n;
    } else {
      const middle = a0 + (m >> 1);
      yield* forward(job, a0, middle, b0, b1, sb);
      yield* reverse(job, middle, a1, b0, b1, se);
      // Through node (middle, j), or through a deletion that covers rows
      // middle and middle + 1 at column j, whose opening was counted twice.
      let best = NEG, split = b0, through = false;
      for (let j = b0; j <= b1; j += 1) {
        const score = CC[j] + RR[j];
        if (score > best) { best = score; split = j; }
      }
      for (let j = b0; j <= b1; j += 1) {
        const score = DD[j] + SS[j] - gap;
        if (score > best) { best = score; split = j; through = true; }
      }
      value = best;
      if (through) {
        stack.push([middle + 1, a1, split, b1, 0, se], [0], [a0, middle - 1, b0, split, sb, 0]);
      } else {
        stack.push([middle, a1, split, b1, gap, se], [a0, middle, b0, split, sb, gap]);
      }
    }
    if (optimum === null) optimum = value;
  }
  return optimum;
}

// Best local score, with where it starts and ends. A path that falls to 0 or
// below starts again, so a local alignment never begins with a stretch of
// score 0 or less. Ties keep the first end found, row by row.
function* localScores(job) {
  const { rows, cols, scores, size, open, extend, CC: H, DD: D, RR: SH, SS: SD, m, n } = job;
  const width = n + 1;
  for (let j = 0; j <= n; j += 1) { H[j] = 0; D[j] = NEG; SH[j] = j; SD[j] = -1; }
  let best = 0, start = 0, end = 0;
  for (let i = 1; i <= m; i += 1) {
    const row = rows[i - 1] * size;
    let diagonal = H[0], diagonalStart = SH[0];
    let h = 0, hStart = i * width;
    H[0] = 0;
    SH[0] = hStart;
    let insert = NEG, insertStart = -1;
    for (let j = 1; j <= n; j += 1) {
      const opened = h + open, extended = insert + extend;
      if (opened >= extended) { insert = opened; insertStart = hStart; } else insert = extended;
      const up = H[j], upStart = SH[j];
      const openedD = up + open, extendedD = D[j] + extend;
      let remove, removeStart;
      if (openedD >= extendedD) { remove = openedD; removeStart = upStart; } else { remove = extendedD; removeStart = SD[j]; }
      D[j] = remove;
      SD[j] = removeStart;
      let value = diagonal + scores[row + cols[j - 1]], from = diagonalStart;
      if (remove > value) { value = remove; from = removeStart; }
      if (insert > value) { value = insert; from = insertStart; }
      if (value <= 0) { value = 0; from = i * width + j; }
      diagonal = up;
      diagonalStart = upStart;
      H[j] = value;
      SH[j] = from;
      h = value;
      hStart = from;
      if (value > best) { best = value; start = from; end = i * width + j; }
    }
    job.cells += n;
    if (job.cells >= job.pauseAt) yield;
  }
  return { best, start, end };
}

// Best semi-global score: a path may start anywhere on the top row or left
// column and end anywhere on the bottom row or right column, for free.
function* semiglobalScores(job) {
  const { rows, cols, scores, size, open, extend, CC: H, DD: D, RR: SH, SS: SD, m, n } = job;
  const width = n + 1;
  for (let j = 0; j <= n; j += 1) { H[j] = 0; D[j] = NEG; SH[j] = j; SD[j] = -1; }
  let best = 0, start = n, end = n;
  for (let i = 1; i <= m; i += 1) {
    const row = rows[i - 1] * size;
    let diagonal = H[0], diagonalStart = SH[0];
    let h = 0, hStart = i * width;
    H[0] = 0;
    SH[0] = hStart;
    let insert = NEG, insertStart = -1;
    for (let j = 1; j <= n; j += 1) {
      const opened = h + open, extended = insert + extend;
      if (opened >= extended) { insert = opened; insertStart = hStart; } else insert = extended;
      const up = H[j], upStart = SH[j];
      const openedD = up + open, extendedD = D[j] + extend;
      let remove, removeStart;
      if (openedD >= extendedD) { remove = openedD; removeStart = upStart; } else { remove = extendedD; removeStart = SD[j]; }
      D[j] = remove;
      SD[j] = removeStart;
      let value = diagonal + scores[row + cols[j - 1]], from = diagonalStart;
      if (remove > value) { value = remove; from = removeStart; }
      if (insert > value) { value = insert; from = insertStart; }
      diagonal = up;
      diagonalStart = upStart;
      H[j] = value;
      SH[j] = from;
      h = value;
      hStart = from;
    }
    if (H[n] > best) { best = H[n]; start = SH[n]; end = i * width + n; }
    job.cells += n;
    if (job.cells >= job.pauseAt) yield;
  }
  for (let j = 0; j < n; j += 1) {
    if (H[j] > best) { best = H[j]; start = SH[j]; end = m * width + j; }
  }
  return { best, start, end };
}

function* run(job) {
  const { m, n, mode, gap } = job;
  const width = n + 1;
  let optimum, rowStart = 0, colStart = 0, rowEnd = m, colEnd = n;
  if (mode === 'global') {
    optimum = yield* globalAlignment(job, 0, m, 0, n, gap, gap);
  } else {
    const found = mode === 'local' ? yield* localScores(job) : yield* semiglobalScores(job);
    optimum = found.best;
    if (mode === 'local' && optimum <= 0) return { optimum: 0, rowStart: 0, colStart: 0, rowEnd: 0, colEnd: 0, empty: true };
    rowStart = Math.floor(found.start / width);
    colStart = found.start % width;
    rowEnd = Math.floor(found.end / width);
    colEnd = found.end % width;
    job.total = job.cells + 2 * (rowEnd - rowStart) * (colEnd - colStart) + (m + n);
    if (mode === 'semiglobal') {
      emit(job, DELETE, rowStart);
      emit(job, INSERT, colStart);
    }
    const inner = yield* globalAlignment(job, rowStart, rowEnd, colStart, colEnd, gap, gap);
    if (inner !== optimum) fail(`Internal check failed: the ${mode} score ${optimum / job.scale} and the score ${inner / job.scale} of its alignment differ.`);
    if (mode === 'semiglobal') {
      emit(job, DELETE, m - rowEnd);
      emit(job, INSERT, n - colEnd);
    }
  }
  return { optimum, rowStart, colStart, rowEnd, colEnd, empty: false };
}

// ---------------------------------------------------------------- results --
const DASH = 45, BAR = 124, COLON = 58, DOT = 46, SPACE = 32;
const asciiDecoder = new TextDecoder();

function runLength(ops, count, letterOf) {
  const out = [];
  let previous = '', length = 0;
  for (let k = 0; k < count; k += 1) {
    const letter = letterOf(k);
    if (letter === previous) { length += 1; continue; }
    if (length) out.push(length + previous);
    previous = letter;
    length = 1;
  }
  if (length) out.push(length + previous);
  return out.join('');
}

function buildResult(job, found) {
  const { scheme, swapped, upperA, upperB, codesA, codesB } = job;
  const { scores, size, scale } = scheme;
  // Operations for A against B, whichever way the work was done.
  const count = job.opCount;
  const ops = job.ops.subarray(0, count);
  if (swapped) for (let k = 0; k < count; k += 1) if (ops[k] !== MATCH) ops[k] = ops[k] === DELETE ? INSERT : DELETE;
  const aFrom = swapped ? found.colStart : found.rowStart;
  const bFrom = swapped ? found.rowStart : found.colStart;
  const lineA = new Uint8Array(count), lineB = new Uint8Array(count), marks = new Uint8Array(count);
  let ia = job.mode === 'semiglobal' ? 0 : aFrom, ib = job.mode === 'semiglobal' ? 0 : bFrom;
  const startA = ia + 1, startB = ib + 1;
  let identities = 0, similarities = 0, gapsA = 0, gapsB = 0, gapOpens = 0;
  for (let k = 0; k < count; k += 1) {
    const op = ops[k];
    if (op === MATCH) {
      const ca = codesA[ia], cb = codesB[ib];
      lineA[k] = upperA.charCodeAt(ia);
      lineB[k] = upperB.charCodeAt(ib);
      const identical = ca === cb;
      const positive = scores[ca * size + cb] > 0;
      if (identical) identities += 1;
      if (positive) similarities += 1;
      marks[k] = identical ? BAR : positive ? COLON : DOT;
      ia += 1;
      ib += 1;
    } else {
      if (k === 0 || ops[k - 1] !== op) gapOpens += 1;
      marks[k] = SPACE;
      if (op === DELETE) { lineA[k] = upperA.charCodeAt(ia); lineB[k] = DASH; ia += 1; gapsB += 1; } else { lineA[k] = DASH; lineB[k] = upperB.charCodeAt(ib); ib += 1; gapsA += 1; }
    }
  }
  const matched = count - gapsA - gapsB;
  const result = {
    mode: job.mode,
    score: found.optimum / scale,
    alignedA: asciiDecoder.decode(lineA),
    alignedB: asciiDecoder.decode(lineB),
    markup: asciiDecoder.decode(marks),
    startA, endA: ia, startB, endB: ib,
    length: count,
    identities, similarities, mismatches: matched - identities, gaps: gapsA + gapsB, gapOpens, gapsA, gapsB,
    identity: count ? identities / count : null,
    similarity: count ? similarities / count : null,
    cigar: runLength(ops, count, k => 'MDI'[ops[k]]),
    cigarExact: runLength(ops, count, k => (ops[k] === MATCH ? (marks[k] === BAR ? '=' : 'X') : 'MDI'[ops[k]])),
    rescore: null,
    valid: false,
    cells: job.cells,
  };
  return result;
}

/**
 * The score of an alignment given as two gapped strings, counted column by
 * column from the options alone: letter pairs from the scoring scheme, each
 * run of gaps as gapOpen + (k - 1) * gapExtend, and in "semiglobal" mode gaps
 * before the first or after the last letter of a sequence as 0. It does not
 * use the dynamic programming above, so it checks it.
 */
export function scoreAlignment(alignedA, alignedB, options = {}) {
  const scheme = scoringScheme(options);
  if (typeof alignedA !== 'string' || typeof alignedB !== 'string') fail('The aligned sequences must be text.');
  if (alignedA.length !== alignedB.length) fail('The aligned sequences must have the same length.');
  const { scores, size, index, scale, gapOpen, gapExtend, mode } = scheme;
  // A run of gaps in one sequence; in semiglobal mode it is free when no letter
  // of that sequence comes before it, or none comes after it.
  let total = 0, seenA = 0, seenB = 0, runA = 0, runB = 0, runAFree = false, runBFree = false;
  const closeA = () => { if (runA && !runAFree) total += gapOpen + (runA - 1) * gapExtend; runA = 0; };
  const closeB = () => { if (runB && !runBFree) total += gapOpen + (runB - 1) * gapExtend; runB = 0; };
  for (let k = 0; k < alignedA.length; k += 1) {
    const a = alignedA[k], b = alignedB[k];
    if (a === '-' && b === '-') fail(`Column ${number(k + 1)} has a gap in both sequences.`);
    if (a === '-') {
      if (!runA) runAFree = mode === 'semiglobal' && seenA === 0;
      runA += 1;
    } else {
      if (runA) closeA();
      seenA += 1;
    }
    if (b === '-') {
      if (!runB) runBFree = mode === 'semiglobal' && seenB === 0;
      runB += 1;
    } else {
      if (runB) closeB();
      seenB += 1;
    }
    if (a !== '-' && b !== '-') {
      const ca = a.charCodeAt(0) < 128 ? index[a.charCodeAt(0)] : -1, cb = b.charCodeAt(0) < 128 ? index[b.charCodeAt(0)] : -1;
      if (ca < 0 || cb < 0) fail(`Column ${number(k + 1)} has a letter that is not in the scoring scheme.`);
      total += scores[ca * size + cb];
    }
  }
  // Runs still open reach the end of the alignment: free in semiglobal mode.
  if (runA) { if (mode === 'semiglobal') runAFree = true; closeA(); }
  if (runB) { if (mode === 'semiglobal') runBFree = true; closeB(); }
  return total / scale;
}

/**
 * Check a result against the input: equal lengths, no column of two gaps,
 * letters equal to the input at the reported coordinates, a CIGAR that adds up,
 * and a re-score equal to the score. Returns { valid, problems }.
 */
export function checkAlignment(result, a, b, options = {}) {
  const problems = [];
  const { alignedA, alignedB } = result;
  if (alignedA.length !== alignedB.length || alignedA.length !== result.length) problems.push('The aligned strings and the length differ.');
  for (let k = 0; k < Math.min(alignedA.length, alignedB.length); k += 1) {
    if (alignedA[k] === '-' && alignedB[k] === '-') { problems.push(`Column ${k + 1} has two gaps.`); break; }
  }
  const lettersA = alignedA.replaceAll('-', ''), lettersB = alignedB.replaceAll('-', '');
  if (lettersA !== a.toUpperCase().slice(result.startA - 1, result.endA)) problems.push('The letters of A are not those of the input at startA..endA.');
  if (lettersB !== b.toUpperCase().slice(result.startB - 1, result.endB)) problems.push('The letters of B are not those of the input at startB..endB.');
  if (result.startA < 1 || result.endA > a.length || result.endA < result.startA - 1) problems.push('The coordinates of A are outside the sequence.');
  if (result.startB < 1 || result.endB > b.length || result.endB < result.startB - 1) problems.push('The coordinates of B are outside the sequence.');
  const counts = { M: 0, D: 0, I: 0 };
  for (const [, length, op] of result.cigar.matchAll(/(\d+)([MDI])/g)) counts[op] += Number(length);
  if (counts.M + counts.D !== lettersA.length || counts.M + counts.I !== lettersB.length) problems.push('The CIGAR does not add up to the aligned letters.');
  let rescore = null;
  try { rescore = scoreAlignment(alignedA, alignedB, { ...options, mode: result.mode }); } catch (error) { problems.push(error.message); }
  if (rescore !== null && Math.abs(rescore - result.score) > 1e-9) problems.push(`The alignment scores ${rescore}, not the optimal ${result.score}.`);
  return { valid: problems.length === 0, problems, rescore };
}

// ------------------------------------------------------------------ jobs --
/**
 * Check the inputs and prepare an alignment job without doing the work.
 * job.step(cells = ALIGN_LIMITS.stepCells) does about that many cells and
 * returns { done, fraction, cells, result }. job.cancel() stops it for good.
 * Throws AlignError for bad input, before any work.
 */
export function createAlignment(a, b, options = {}) {
  const scheme = scoringScheme(options);
  // A caller may set a lower cell limit, for example on a small device.
  const maxCells = options.maxCells ?? ALIGN_LIMITS.maxCells;
  if (!Number.isSafeInteger(maxCells) || maxCells < 1 || maxCells > ALIGN_LIMITS.maxCells) fail(`maxCells must be a whole number from 1 to ${number(ALIGN_LIMITS.maxCells)}.`);
  const codesA = encode(a, 'A', scheme);
  const codesB = encode(b, 'B', scheme);
  const cells = codesA.length * codesB.length;
  if (cells > maxCells) {
    fail(`This alignment needs ${number(cells)} cells (${number(codesA.length)} × ${number(codesB.length)} letters). The limit is ${number(maxCells)} cells. Align shorter regions.`);
  }
  // The shorter sequence goes along the columns, which is what the memory grows with.
  const swapped = codesB.length > codesA.length;
  const rows = swapped ? codesB : codesA, cols = swapped ? codesA : codesB;
  const m = rows.length, n = cols.length;
  const job = {
    scheme, mode: scheme.mode, swapped, codesA, codesB, upperA: a.toUpperCase(), upperB: b.toUpperCase(),
    rows, cols, m, n, scores: scheme.scores, size: scheme.size, scale: scheme.scale,
    open: scheme.gapOpen, extend: scheme.gapExtend, gap: scheme.gapOpen - scheme.gapExtend,
    CC: new Float64Array(n + 1), DD: new Float64Array(n + 1), RR: new Float64Array(n + 1), SS: new Float64Array(n + 1),
    ops: new Uint8Array(m + n), opCount: 0,
    cells: 0, pauseAt: 0, total: Math.max(1, (scheme.mode === 'global' ? 2 : 3) * m * n + m + n),
  };
  const steps = run(job);
  let done = false, cancelled = false, result = null;
  return {
    get done() { return done; },
    get result() { return result; },
    cancel() {
      if (!done) steps.return();
      cancelled = true;
    },
    step(budget = ALIGN_LIMITS.stepCells) {
      if (cancelled) throw new AlignError('Alignment cancelled.', { cancelled: true });
      if (!done) {
        job.pauseAt = job.cells + Math.max(1, budget);
        const next = steps.next();
        if (next.done) {
          done = true;
          result = finish(job, next.value, a, b, options);
        }
      }
      return { done, fraction: done ? 1 : Math.min(0.999, job.cells / job.total), cells: job.cells, result };
    },
  };
}

function finish(job, found, a, b, options) {
  if (found.empty) {
    return { mode: job.mode, score: 0, alignedA: '', alignedB: '', markup: '', startA: 1, endA: 0, startB: 1, endB: 0, length: 0,
      identities: 0, similarities: 0, mismatches: 0, gaps: 0, gapOpens: 0, gapsA: 0, gapsB: 0, identity: null, similarity: null,
      cigar: '', cigarExact: '', rescore: 0, valid: true, cells: job.cells };
  }
  const result = buildResult(job, found);
  const check = checkAlignment(result, a, b, options);
  if (!check.valid) fail(`Internal check failed: ${check.problems.join(' ')}`);
  result.rescore = check.rescore;
  result.valid = true;
  return result;
}

/** Align two sequences at once. See the top of this file for options and result. */
export function align(a, b, options = {}) {
  const job = createAlignment(a, b, options);
  let state;
  do state = job.step(Infinity); while (!state.done);
  return state.result;
}

/**
 * Align in slices of sliceCells, yielding to the event loop between slices so a
 * worker can receive a stop message. onProgress(fraction) is called after each
 * slice. Cancelling, through signal.abort() or stopped() returning true, rejects
 * with an AlignError whose cancelled property is true.
 */
export async function alignAsync(a, b, { onProgress = () => {}, signal = null, stopped = () => false, sliceCells = ALIGN_LIMITS.stepCells, ...options } = {}) {
  const job = createAlignment(a, b, options);
  for (;;) {
    if (signal?.aborted || stopped()) {
      job.cancel();
      throw new AlignError('Alignment cancelled.', { cancelled: true });
    }
    const state = job.step(sliceCells);
    await onProgress(state.fraction);
    if (state.done) return state.result;
    await new Promise(resolve => setTimeout(resolve, 0));
  }
}
