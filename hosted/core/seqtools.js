// DNAse sequence tools. Pure functions with no network, storage or DOM use.
// Everything here runs on the visitor's device. Results are descriptive only.

export const TOOL_LIMITS = Object.freeze({
  pasteBases: 2_000_000,
  motifLength: 32,
  kmerMax: 8,
  hitsListed: 2_000,
  distinctLengths: 5_000_000,
  orfListed: 2_000,
  oligoMin: 8,
  oligoMax: 60,
  windowsListed: 100_000,
  idBytes: 4_096,
});

// ---------------------------------------------------------------- alphabet --
// IUPAC nucleotide codes as 4-bit sets: A=1, C=2, G=4, T/U=8.
const SETS = { A:1, C:2, G:4, T:8, U:8, R:5, Y:10, S:6, W:9, K:12, M:3, B:14, D:13, H:11, V:7, N:15 };
const COMPLEMENT = { A:'T', C:'G', G:'C', T:'A', U:'A', R:'Y', Y:'R', S:'S', W:'W', K:'M', M:'K', B:'V', D:'H', H:'D', V:'B', N:'N' };

export class ToolError extends Error {
  constructor(message) { super(message); this.name = 'ToolError'; }
}
const fail = message => { throw new ToolError(message); };

// Remove FASTA header lines (">"), comment lines (";"), digits and white space
// from pasted text. Returns uppercase IUPAC letters. Anything else is refused
// with its position, never silently dropped.
export function cleanSequence(text, { limit = TOOL_LIMITS.pasteBases } = {}) {
  if (typeof text !== 'string') fail('Sequence must be text.');
  const body = text.split(/\r?\n|\r/).filter(line => !line.startsWith('>') && !line.startsWith(';')).join('');
  const letters = body.replace(/[\s\d]/g, '').toUpperCase();
  if (!letters) fail('Enter a DNA or RNA sequence.');
  if (letters.length > limit) fail(`Pasted sequences are limited to ${limit.toLocaleString('en-US')} letters. Use a file for longer input.`);
  const bad = letters.match(/[^ACGTURYSWKMBDHVN]/);
  if (bad) {
    fail(`"${bad[0]}" at position ${(bad.index + 1).toLocaleString('en-US')} is not a nucleotide code.` +
      (PROTEIN_LETTERS.includes(bad[0]) ? ' ' + bad[0] + ' is an amino-acid letter, so this may be a protein sequence. The sequence box works on DNA and RNA only.' : ''));
  }
  if (letters.includes('T') && letters.includes('U')) fail('The sequence mixes T and U. Use DNA or RNA letters, not both.');
  return letters;
}

// Amino-acid letters that are not nucleotide codes.
const PROTEIN_LETTERS = 'EFILPQJOXZ';
// A cleaned sequence is probably protein when more than half of its letters are
// ambiguity codes other than N. Real DNA and RNA are mostly A, C, G and T or U,
// while a protein written only with nucleotide code letters is mostly the others.
// Returns the number of such letters, or 0 when the sequence does not look like protein.
export const PROTEIN_HINT_SHARE = 0.5;
export function proteinLikeLetters(sequence) {
  let other = 0;
  for (let i = 0; i < sequence.length; i += 1) if (!'ACGTUN'.includes(sequence[i])) other += 1;
  return other > sequence.length * PROTEIN_HINT_SHARE ? other : 0;
}

export const isRna = sequence => sequence.includes('U');

export function reverseComplement(sequence) {
  const rna = isRna(sequence);
  let out = '';
  for (let i = sequence.length - 1; i >= 0; i -= 1) {
    const c = COMPLEMENT[sequence[i]];
    if (!c) fail(`"${sequence[i]}" is not a nucleotide code.`);
    out += rna && c === 'T' ? 'U' : c;
  }
  return out;
}
export const transcribe = dna => dna.replaceAll('T', 'U');
export const backTranscribe = rna => rna.replaceAll('U', 'T');

// ------------------------------------------------------------ translation --
// NCBI translation tables, codon order TCAG for each of the three positions.
export const GENETIC_CODES = Object.freeze({
  1: ['Standard', 'FFLLSSSSYY**CC*WLLLLPPPPHHQQRRRRIIIMTTTTNNKKSSRRVVVVAAAADDEEGGGG'],
  2: ['Vertebrate mitochondrial', 'FFLLSSSSYY**CCWWLLLLPPPPHHQQRRRRIIMMTTTTNNKKSS**VVVVAAAADDEEGGGG'],
  3: ['Yeast mitochondrial', 'FFLLSSSSYY**CCWWTTTTPPPPHHQQRRRRIIMMTTTTNNKKSSRRVVVVAAAADDEEGGGG'],
  4: ['Mold, protozoan and coelenterate mitochondrial; Mycoplasma', 'FFLLSSSSYY**CCWWLLLLPPPPHHQQRRRRIIIMTTTTNNKKSSRRVVVVAAAADDEEGGGG'],
  5: ['Invertebrate mitochondrial', 'FFLLSSSSYY**CCWWLLLLPPPPHHQQRRRRIIMMTTTTNNKKSSSSVVVVAAAADDEEGGGG'],
  6: ['Ciliate, dasycladacean and Hexamita nuclear', 'FFLLSSSSYYQQCC*WLLLLPPPPHHQQRRRRIIIMTTTTNNKKSSRRVVVVAAAADDEEGGGG'],
  9: ['Echinoderm and flatworm mitochondrial', 'FFLLSSSSYY**CCWWLLLLPPPPHHQQRRRRIIIMTTTTNNNKSSSSVVVVAAAADDEEGGGG'],
  10: ['Euplotid nuclear', 'FFLLSSSSYY**CCCWLLLLPPPPHHQQRRRRIIIMTTTTNNKKSSRRVVVVAAAADDEEGGGG'],
  11: ['Bacterial, archaeal and plant plastid', 'FFLLSSSSYY**CC*WLLLLPPPPHHQQRRRRIIIMTTTTNNKKSSRRVVVVAAAADDEEGGGG'],
  12: ['Alternative yeast nuclear', 'FFLLSSSSYY**CC*WLLLSPPPPHHQQRRRRIIIMTTTTNNKKSSRRVVVVAAAADDEEGGGG'],
  13: ['Ascidian mitochondrial', 'FFLLSSSSYY**CCWWLLLLPPPPHHQQRRRRIIMMTTTTNNKKSSGGVVVVAAAADDEEGGGG'],
  14: ['Alternative flatworm mitochondrial', 'FFLLSSSSYYY*CCWWLLLLPPPPHHQQRRRRIIIMTTTTNNNKSSSSVVVVAAAADDEEGGGG'],
});
const BASE_INDEX = { T:0, U:0, C:1, A:2, G:3 };
const ORDER = 'TCAG';

function tableFor(code) {
  const entry = GENETIC_CODES[code];
  if (!entry) fail(`Translation table ${code} is not available.`);
  return entry[1];
}
// A codon with ambiguity codes is translated when every possibility gives the
// same amino acid, or one of the standard pairs B, Z or J. Otherwise it is X.
function aminoAcid(table, a, b, c) {
  const ia = BASE_INDEX[a], ib = BASE_INDEX[b], ic = BASE_INDEX[c];
  if (ia !== undefined && ib !== undefined && ic !== undefined) return table[ia * 16 + ib * 4 + ic];
  const sa = SETS[a], sb = SETS[b], sc = SETS[c];
  if (!sa || !sb || !sc) fail('The sequence contains a letter that is not a nucleotide code.');
  let found = '';
  for (let x = 0; x < 4; x += 1) {
    if (!(sa & SETS[ORDER[x]])) continue;
    for (let y = 0; y < 4; y += 1) {
      if (!(sb & SETS[ORDER[y]])) continue;
      for (let z = 0; z < 4; z += 1) {
        if (!(sc & SETS[ORDER[z]])) continue;
        const aa = table[x * 16 + y * 4 + z];
        if (!found.includes(aa)) found += aa;
        if (found.length > 2) return 'X';
      }
    }
  }
  if (found.length === 1) return found;
  // Standard two-way ambiguity letters: B = D or N, Z = E or Q, J = I or L.
  const pair = [...found].sort().join('');
  return pair === 'DN' ? 'B' : pair === 'EQ' ? 'Z' : pair === 'IL' ? 'J' : 'X';
}
export function translate(sequence, { code = 1, frame = 0 } = {}) {
  if (![0, 1, 2].includes(frame)) fail('Frame must be 1, 2 or 3.');
  const table = tableFor(code);
  let protein = '';
  for (let i = frame; i + 3 <= sequence.length; i += 3) protein += aminoAcid(table, sequence[i], sequence[i + 1], sequence[i + 2]);
  return protein;
}
export function sixFrames(sequence, { code = 1 } = {}) {
  const reverse = reverseComplement(sequence);
  return [0, 1, 2].map(frame => ({ strand: '+', frame: frame + 1, protein: translate(sequence, { code, frame }) }))
    .concat([0, 1, 2].map(frame => ({ strand: '-', frame: frame + 1, protein: translate(reverse, { code, frame }) })));
}

// ------------------------------------------------------------------- ORFs --
// Open reading frames on both strands. With start "ATG" an ORF opens at the
// first ATG read in its frame, from the start of the frame or after a stop
// codon, and runs to the next stop. With start "any" it opens at the start of
// the frame and at the codon after each stop. Positions are 1-based on the
// forward strand, start <= end.
export function findOrfs(sequence, { code = 1, minAminoAcids = 30, start = 'ATG', requireStop = true } = {}) {
  if (!Number.isInteger(minAminoAcids) || minAminoAcids < 1) fail('Minimum length must be a whole number of amino acids, 1 or more.');
  if (!['ATG', 'any'].includes(start)) fail('Start must be ATG or any.');
  const table = tableFor(code);
  const n = sequence.length;
  const reverse = reverseComplement(sequence);
  const orfs = [];
  for (const [strand, text] of [['+', sequence], ['-', reverse]]) {
    for (let frame = 0; frame < 3; frame += 1) {
      let open = start === 'any' ? frame : -1;
      let i = frame;
      for (; i + 3 <= n; i += 3) {
        const aa = aminoAcid(table, text[i], text[i + 1], text[i + 2]);
        if (aa === '*') {
          if (open >= 0) push(strand, frame, text, open, i, true);
          open = start === 'any' ? i + 3 : -1;
        } else if (open < 0 && aa === 'M' && (text[i] === 'A') && (text[i + 1] === 'T' || text[i + 1] === 'U') && text[i + 2] === 'G') {
          open = i;
        }
      }
      if (open >= 0 && !requireStop) push(strand, frame, text, open, i, false);
    }
  }
  function push(strand, frame, text, from, to, stopped) {
    const aminoAcids = (to - from) / 3;
    if (aminoAcids < minAminoAcids) return;
    const begin = strand === '+' ? from + 1 : n - (to + (stopped ? 3 : 0)) + 1;
    const end = strand === '+' ? to + (stopped ? 3 : 0) : n - from;
    orfs.push({ strand, frame: frame + 1, start: begin, end, aminoAcids, complete: stopped,
      protein: translateRange(table, text, from, to) });
  }
  orfs.sort((a, b) => b.aminoAcids - a.aminoAcids || a.start - b.start || (a.strand < b.strand ? -1 : 1));
  return { total: orfs.length, orfs: orfs.slice(0, TOOL_LIMITS.orfListed) };
}
function translateRange(table, text, from, to) {
  let protein = '';
  for (let i = from; i < to; i += 3) protein += aminoAcid(table, text[i], text[i + 1], text[i + 2]);
  return protein;
}

// ----------------------------------------------------------------- motifs --
const NL = 10, CR = 13, GT = 62, AT = 64, PLUS = 43, SPACE = 32, TAB = 9;
const UPPER = new Uint8Array(256);
for (let i = 0; i < 256; i += 1) UPPER[i] = i >= 97 && i <= 122 ? i - 32 : i;
const MASK = new Uint8Array(256);
for (const [letter, value] of Object.entries(SETS)) MASK[letter.charCodeAt(0)] = value;

// A motif position matches when the sequence letter's possibilities are all
// allowed by the motif letter. N in the sequence matches only N in the motif.
const within = (sequenceSet, motifSet) => sequenceSet && (sequenceSet & motifSet) === sequenceSet;

// Bit j of table[byte] is set when that letter, in either case, may stand at
// motif position j. The search keeps one bit per motif prefix that still matches.
function bitTable(pattern) {
  const table = new Int32Array(256);
  for (let byte = 0; byte < 256; byte += 1) {
    const set = MASK[UPPER[byte]];
    let bits = 0;
    for (let j = 0; j < pattern.length; j += 1) if (within(set, pattern[j])) bits |= 1 << j;
    table[byte] = bits;
  }
  return table;
}

export function parseMotif(text) {
  if (typeof text !== 'string') fail('Motif must be text.');
  const motif = text.replace(/\s/g, '').toUpperCase();
  if (!motif) fail('Enter a motif, for example GAATTC or GANTC.');
  if (motif.length > TOOL_LIMITS.motifLength) fail(`Motifs are limited to ${TOOL_LIMITS.motifLength} letters.`);
  const bad = motif.match(/[^ACGTURYSWKMBDHVN]/);
  if (bad) fail(`"${bad[0]}" is not a nucleotide code.`);
  const forward = Uint8Array.from(motif, c => SETS[c]);
  const reverseText = reverseComplement(motif.replaceAll('U', 'T'));
  const reverse = Uint8Array.from(reverseText, c => SETS[c]);
  const palindrome = forward.every((value, i) => value === reverse[i]);
  return { motif, forward, reverse, palindrome, length: motif.length, forwardBits: bitTable(forward), reverseBits: bitTable(reverse), top: 1 << (motif.length - 1) };
}

export function findMotif(sequence, motifText) {
  const parsed = typeof motifText === 'string' ? parseMotif(motifText) : motifText;
  const { forwardBits, reverseBits, palindrome, length, top } = parsed;
  const hits = [];
  let total = 0, f = 0, r = 0;
  for (let i = 0; i < sequence.length; i += 1) {
    const code = sequence.charCodeAt(i);
    f = ((f << 1) | 1) & forwardBits[code];
    if (f & top) {
      total += 1;
      if (hits.length < TOOL_LIMITS.hitsListed) hits.push({ start: i - length + 2, end: i + 1, strand: palindrome ? '±' : '+' });
    }
    if (palindrome) continue;
    r = ((r << 1) | 1) & reverseBits[code];
    if (r & top) {
      total += 1;
      if (hits.length < TOOL_LIMITS.hitsListed) hits.push({ start: i - length + 2, end: i + 1, strand: '-' });
    }
  }
  return { motif: parsed.motif, palindrome, total, hits };
}

// Recognition sequences of widely used restriction enzymes. Sites are located
// by recognition sequence only. Cut positions and methylation are not modelled.
export const ENZYMES = Object.freeze([
  ['AgeI', 'ACCGGT'], ['AluI', 'AGCT'], ['ApaI', 'GGGCCC'], ['AscI', 'GGCGCGCC'], ['BamHI', 'GGATCC'],
  ['BglII', 'AGATCT'], ['ClaI', 'ATCGAT'], ['DpnII', 'GATC'], ['EcoRI', 'GAATTC'], ['EcoRV', 'GATATC'],
  ['HaeIII', 'GGCC'], ['HindIII', 'AAGCTT'], ['HinfI', 'GANTC'], ['KpnI', 'GGTACC'], ['MluI', 'ACGCGT'],
  ['NcoI', 'CCATGG'], ['NdeI', 'CATATG'], ['NheI', 'GCTAGC'], ['NotI', 'GCGGCCGC'], ['PacI', 'TTAATTAA'],
  ['PstI', 'CTGCAG'], ['PvuII', 'CAGCTG'], ['SacI', 'GAGCTC'], ['SalI', 'GTCGAC'], ['ScaI', 'AGTACT'],
  ['SfiI', 'GGCCNNNNNGGCC'], ['SmaI', 'CCCGGG'], ['SpeI', 'ACTAGT'], ['SphI', 'GCATGC'], ['TaqI', 'TCGA'],
  ['XbaI', 'TCTAGA'], ['XhoI', 'CTCGAG'],
]);
const ENZYME_MOTIFS = ENZYMES.map(([, site]) => parseMotif(site));
export function restrictionSites(sequence) {
  const dna = backTranscribe(sequence);
  return ENZYMES.map(([name, site], index) => {
    const found = findMotif(dna, ENZYME_MOTIFS[index]);
    return { name, site, count: found.total, positions: found.hits.map(h => h.start) };
  });
}

// ------------------------------------------------------- pasted summaries --
export function composition(sequence) {
  const counts = {};
  for (const c of sequence) counts[c] = (counts[c] || 0) + 1;
  const g = counts.G || 0, c = counts.C || 0, a = counts.A || 0, t = (counts.T || 0) + (counts.U || 0);
  const s = counts.S || 0;
  const unambiguous = a + c + g + t;
  return {
    length: sequence.length, counts, unambiguous,
    // GC fraction over A, C, G, T/U only. Ambiguity codes are excluded.
    gc: unambiguous ? (g + c) / unambiguous : null,
    ambiguous: sequence.length - unambiguous, strong: s,
  };
}

// Average molecular weight of one linear strand with a 5' phosphate, in g/mol:
// the sum of the nucleoside monophosphates minus one water for each bond.
const DNA_WEIGHTS = { A: 331.2218, C: 307.1971, G: 347.2212, T: 322.2085 };
const RNA_WEIGHTS = { A: 347.2212, C: 323.1965, G: 363.2206, U: 324.1813 };
const WATER = 18.0153;
export const PHOSPHATE = 79.9799; // HPO3, the difference between a 5' phosphate and a 5' hydroxyl
export function molecularWeight(sequence) {
  const rna = isRna(sequence);
  const table = rna ? RNA_WEIGHTS : DNA_WEIGHTS;
  let weight = 0;
  for (let i = 0; i < sequence.length; i += 1) {
    const w = table[sequence[i]];
    if (!w) fail(`Molecular weight needs A, C, G and ${rna ? 'U' : 'T'} only. "${sequence[i]}" at position ${(i + 1).toLocaleString('en-US')} is an ambiguity code.`);
    weight += w;
  }
  if (!sequence.length) fail('Enter a DNA or RNA sequence.');
  return { type: rna ? 'RNA' : 'DNA', length: sequence.length, weight: weight - (sequence.length - 1) * WATER };
}

// Nearest-neighbour melting temperature of a short DNA duplex.
// Enthalpy in kcal/mol and entropy in cal/(K mol) from Allawi and SantaLucia
// (1997). The sodium correction of SantaLucia (1998) is added to the entropy.
export const TM_CONDITIONS = Object.freeze({ oligoNanomolar: 25, complementNanomolar: 25, sodiumMillimolar: 50, gasConstant: 1.987 });
const NN = {
  AA: [-7.9, -22.2], AT: [-7.2, -20.4], TA: [-7.2, -21.3], CA: [-8.5, -22.7], GT: [-8.4, -22.4],
  CT: [-7.8, -21.0], GA: [-8.2, -22.2], CG: [-10.6, -27.2], GC: [-9.8, -24.4], GG: [-8.0, -19.9],
};
for (const [pair, to] of [['TT', 'AA'], ['TG', 'CA'], ['AC', 'GT'], ['AG', 'CT'], ['TC', 'GA'], ['CC', 'GG']]) NN[pair] = NN[to];
const END_AT = [2.3, 4.1], END_GC = [0.1, -2.8], SYMMETRY = -1.4;
export function meltingTemperature(sequence) {
  const n = sequence.length;
  if (isRna(sequence)) fail('The melting temperature uses DNA parameters. Convert the sequence to DNA first.');
  if (n < TOOL_LIMITS.oligoMin || n > TOOL_LIMITS.oligoMax) fail(`The melting temperature is calculated for ${TOOL_LIMITS.oligoMin} to ${TOOL_LIMITS.oligoMax} letters. This sequence has ${n.toLocaleString('en-US')}.`);
  const bad = sequence.match(/[^ACGT]/);
  if (bad) fail(`The melting temperature needs A, C, G and T only. "${bad[0]}" at position ${(bad.index + 1).toLocaleString('en-US')} is an ambiguity code.`);
  let h = 0, s = 0;
  for (const end of [sequence[0], sequence[n - 1]]) {
    const [dh, ds] = end === 'A' || end === 'T' ? END_AT : END_GC;
    h += dh; s += ds;
  }
  for (let i = 0; i + 1 < n; i += 1) {
    const [dh, ds] = NN[sequence[i] + sequence[i + 1]];
    h += dh; s += ds;
  }
  const selfComplementary = reverseComplement(sequence) === sequence;
  const { oligoNanomolar, complementNanomolar, sodiumMillimolar, gasConstant } = TM_CONDITIONS;
  let molar = (oligoNanomolar - complementNanomolar / 2) * 1e-9;
  if (selfComplementary) { molar = oligoNanomolar * 1e-9; s += SYMMETRY; }
  s += 0.368 * (n - 1) * Math.log(sodiumMillimolar / 1000);
  return { tm: 1000 * h / (s + gasConstant * Math.log(molar)) - 273.15, enthalpy: h, entropy: s, selfComplementary };
}

// GC and GC skew in windows along one sequence. Windows of `window` letters
// start every `step` letters, and every window starts inside the sequence.
// When the full windows stop short of the end, one last, shorter window starts
// at the next step, if that start is still inside the sequence. With a step
// larger than the window, the letters between two windows are in no window.
export function gcWindows(sequence, { window = 100, step = window } = {}) {
  const n = sequence.length;
  if (!Number.isInteger(window) || window < 1) fail('Window size must be a whole number, 1 or more.');
  if (!Number.isInteger(step) || step < 1) fail('Step must be a whole number, 1 or more.');
  if (!n) fail('Enter a DNA or RNA sequence.');
  const full = n >= window ? Math.floor((n - window) / step) + 1 : 0;
  const covered = full ? (full - 1) * step + window : 0;
  const total = full + (covered < n && full * step < n ? 1 : 0);
  if (total > TOOL_LIMITS.windowsListed) fail(`This gives ${total.toLocaleString('en-US')} windows. The limit is ${TOOL_LIMITS.windowsListed.toLocaleString('en-US')}. Use a larger step.`);
  const g = new Int32Array(n + 1), c = new Int32Array(n + 1), at = new Int32Array(n + 1);
  for (let i = 0; i < n; i += 1) {
    const letter = sequence[i];
    g[i + 1] = g[i] + (letter === 'G' ? 1 : 0);
    c[i + 1] = c[i] + (letter === 'C' ? 1 : 0);
    at[i + 1] = at[i] + (letter === 'A' || letter === 'T' || letter === 'U' ? 1 : 0);
  }
  const rows = [];
  for (let w = 0; w < total; w += 1) {
    const from = w * step, to = Math.min(n, from + window);
    const gs = g[to] - g[from], cs = c[to] - c[from], acgt = gs + cs + at[to] - at[from];
    // GC over A, C, G, T/U in the window. Skew is (G - C) / (G + C).
    rows.push({ start: from + 1, end: to, g: gs, c: cs, unambiguous: acgt, gc: acgt ? (gs + cs) / acgt : null, skew: gs + cs ? (gs - cs) / (gs + cs) : null });
  }
  return { window, step, rows };
}

// ------------------------------------------------------- streaming reader --
// Byte-level FASTA and FASTQ reader for files of any size. Feed it chunks in
// order, then call finish(). Memory use does not grow with sequence length.
// Lines end with LF, CRLF or CR. A UTF-8 byte-order mark at the start is skipped.
const BOM = [0xef, 0xbb, 0xbf];
const NOT_SEQUENCE = 'This does not look like FASTA or FASTQ. The first record must start with ">" or "@".';
const UTF16 = 'This looks like UTF-16 text. Save the file as UTF-8 or plain text and try again.';
// Class of a byte on a sequence line: 0..3 = A C G T/U, 4 = another IUPAC
// nucleotide code, 5 = another letter or "*", 6 = anything else.
const KIND = new Uint8Array(256).fill(6);
for (let i = 65; i <= 90; i += 1) { KIND[i] = 5; KIND[i + 32] = 5; }
KIND[42] = 5;
for (const letter of 'RYSWKMBDHVN') { KIND[letter.charCodeAt(0)] = 4; KIND[letter.charCodeAt(0) + 32] = 4; }
for (const [letter, value] of [['A', 0], ['C', 1], ['G', 2], ['T', 3], ['U', 3]]) { KIND[letter.charCodeAt(0)] = value; KIND[letter.charCodeAt(0) + 32] = value; }
// Amino-acid letters that are not nucleotide codes. A FASTA file is read as
// protein when they are more than a tenth of its sequence characters.
const PROTEIN_ONLY = 'EFILPQ';
export const PROTEIN_SHARE = 0.1;
const decoder = new TextDecoder('utf-8');

export function createScanner({ k = 0, motif = null, onRecord = null } = {}) {
  if (!Number.isInteger(k) || k < 0 || k > TOOL_LIMITS.kmerMax) fail(`k must be between 1 and ${TOOL_LIMITS.kmerMax}.`);
  const pattern = motif ? (typeof motif === 'string' ? parseMotif(motif) : motif) : null;
  const counts = new Float64Array(256);     // every character on a sequence line, by byte
  const pairs = new Float64Array(20);       // adjacent A, C, G, T/U letters: previous * 4 + current
  const qualities = new Float64Array(94);   // Phred scores 0..93
  const meanQuality = new Float64Array(61); // reads by rounded mean Phred score, 0..60
  const lengths = new Map();
  let lengthsExact = true;
  const kmers = k ? new Float64Array(4 ** k) : null;
  const kmask = k ? 4 ** k - 1 : 0;
  const forwardBits = pattern ? pattern.forwardBits : null;
  const reverseBits = pattern && !pattern.palindrome ? pattern.reverseBits : null;
  const top = pattern ? pattern.top : 0, motifLength = pattern ? pattern.length : 0;
  const forwardStrand = pattern && pattern.palindrome ? '±' : '+';
  const hits = [];
  let motifHits = 0;
  let format = 0; // 0 unknown, 1 FASTA, 2 FASTQ
  let records = 0, bases = 0, minLength = null, maxLength = 0, empty = 0;
  let bytes = 0, lines = 1, lf = 0, crlf = 0, cr = 0, bom = 0, afterCR = false;
  let firstInvalid = null, firstOther = null, hadBom = false;
  // state: 0 between records, 1 header, 2 sequence, 3 plus line, 4 quality
  let state = 0, lineStart = true, started = false, length = 0, qualityLength = 0, qualitySum = 0;
  let previous = 4, roll = 0, run = 0, forwardState = 0, reverseState = 0;
  const headerBytes = new Uint8Array(256);
  let headerLength = 0, id = null;

  const headerText = () => decoder.decode(headerBytes.subarray(0, headerLength));
  function recordId() {
    if (id === null) {
      let end = 0;
      while (end < headerLength && headerBytes[end] !== SPACE && headerBytes[end] !== TAB) end += 1;
      id = decoder.decode(headerBytes.subarray(0, end));
    }
    return id;
  }
  function endRecord() {
    if (!started) return;
    records += 1;
    bases += length;
    if (!length) empty += 1;
    if (minLength === null || length < minLength) minLength = length;
    if (length > maxLength) maxLength = length;
    if (lengthsExact) {
      lengths.set(length, (lengths.get(length) || 0) + 1);
      if (lengths.size > TOOL_LIMITS.distinctLengths) { lengthsExact = false; lengths.clear(); }
    }
    if (format === 2) {
      if (qualityLength !== length) fail(`Record ${records.toLocaleString('en-US')} has ${length} bases but ${qualityLength} quality values.`);
      if (length) meanQuality[Math.min(60, Math.max(0, Math.round(qualitySum / length)))] += 1;
    }
    if (onRecord) onRecord({ length, get header() { return headerText(); } });
    started = false;
  }
  function beginRecord() {
    started = true; length = 0; qualityLength = 0; qualitySum = 0;
    previous = 4; roll = 0; run = 0; forwardState = 0; reverseState = 0;
    headerLength = 0; id = null;
  }
  // A character that is not a nucleotide code. Rare, so it is kept out of the loop.
  function odd(byte, kind) {
    const where = { character: String.fromCharCode(byte), line: lines, record: records + 1 };
    if (firstInvalid === null) firstInvalid = where;
    if (kind === 6 && firstOther === null) firstOther = where;
  }
  function hit(end, strand) {
    motifHits += 1;
    if (hits.length < TOOL_LIMITS.hitsListed) hits.push({ record: records + 1, id: recordId(), start: end - motifLength + 1, end, strand });
  }
  function endLine() {
    lines += 1;
    if (state === 1) state = 2;
    else if (state === 3) state = 4;
    else if (state === 4 && qualityLength >= length) { endRecord(); state = 0; }
    lineStart = true;
  }

  function push(chunk) {
    const n = chunk.length;
    let i = 0;
    bytes += n;
    while (i < n) {
      if (!lineStart) {
        // The rest of a line whose first character was handled below.
        if (state === 2) {
          let len = length, p = previous, r = roll, u = run, f = forwardState, v = reverseState;
          for (; i < n; i += 1) {
            const b = chunk[i];
            if (b <= SPACE) {
              if (b === NL || b === CR) break;
              if (b === SPACE || b === TAB) continue;
            }
            const kind = KIND[b];
            counts[b] += 1;
            len += 1;
            if (kind < 4) {
              pairs[p * 4 + kind] += 1;
              p = kind;
              if (kmers !== null) {
                r = ((r << 2) | kind) & kmask;
                u += 1;
                if (u >= k) kmers[r] += 1;
              }
            } else {
              p = 4; u = 0;
              if (kind > 4 && (firstInvalid === null || (kind === 6 && firstOther === null))) odd(b, kind);
            }
            if (forwardBits !== null) {
              f = ((f << 1) | 1) & forwardBits[b];
              if (f & top) hit(len, forwardStrand);
              if (reverseBits !== null) {
                v = ((v << 1) | 1) & reverseBits[b];
                if (v & top) hit(len, '-');
              }
            }
          }
          length = len; previous = p; roll = r; run = u; forwardState = f; reverseState = v;
        } else if (state === 4) {
          let count = qualityLength, sum = qualitySum;
          for (; i < n; i += 1) {
            const b = chunk[i];
            if (b <= SPACE) {
              if (b === NL || b === CR) break;
              if (b === SPACE || b === TAB) continue;
            }
            const q = b - 33;
            if (q < 0 || q > 93) fail(`Quality character with code ${b} on line ${lines.toLocaleString('en-US')} is outside the Phred+33 range.`);
            qualities[q] += 1;
            sum += q; count += 1;
          }
          qualityLength = count; qualitySum = sum;
        } else if (state === 1) {
          for (; i < n; i += 1) {
            const b = chunk[i];
            if (b === NL || b === CR) break;
            if (headerLength < 256) { headerBytes[headerLength] = b; headerLength += 1; }
          }
        } else {
          for (; i < n; i += 1) if (chunk[i] === NL || chunk[i] === CR) break;
        }
        if (i >= n) break;
      }
      const byte = chunk[i];
      i += 1;
      if (byte === NL) {
        if (afterCR) { afterCR = false; cr -= 1; crlf += 1; } else { lf += 1; endLine(); }
        continue;
      }
      if (byte === CR) { afterCR = true; cr += 1; endLine(); continue; }
      afterCR = false;
      // From here on the byte is the first one of a line.
      if (bom < 3) {
        if (byte === BOM[bom] && (bom > 0 || bytes - n + i === 1)) { bom += 1; hadBom = bom === 3; continue; }
        if (bom > 0) fail(NOT_SEQUENCE);
        bom = 3;
      }
      lineStart = false;
      if (format === 0) {
        if (byte === SPACE || byte === TAB) { lineStart = true; continue; }
        if (byte === GT) format = 1;
        else if (byte === AT) format = 2;
        else fail(byte === 0xff || byte === 0xfe ? UTF16 : NOT_SEQUENCE);
      }
      if (format === 1) {
        if (byte === GT) { endRecord(); beginRecord(); state = 1; continue; }
      } else if (state === 0) {
        if (byte !== AT) fail(`Line ${lines.toLocaleString('en-US')} should start a FASTQ record with "@".`);
        beginRecord(); state = 1; continue;
      } else if (state === 2 && byte === PLUS) { state = 3; continue; }
      i -= 1; // an ordinary character: the loops above read it with the rest of its line
    }
  }
  function finish() {
    if (format === 0) fail('The file has no FASTA or FASTQ records.');
    if (format === 2 && started && (state === 1 || state === 2 || state === 3)) fail('The last FASTQ record is incomplete.');
    endRecord();
    return summary();
  }
  function summary() {
    const of = text => { let sum = 0; for (const c of text) sum += counts[c.charCodeAt(0)]; return sum; };
    const both = letter => of(letter) + of(letter.toLowerCase());
    let lowercase = 0, other = 0, notNucleotide = 0, notLetter = 0;
    for (let b = 0; b < 256; b += 1) {
      if (b >= 97 && b <= 122) lowercase += counts[b];
      if (KIND[b] === 4) other += counts[b];
      else if (KIND[b] >= 5) { notNucleotide += counts[b]; if (KIND[b] === 6) notLetter += counts[b]; }
    }
    let proteinOnly = 0;
    for (const letter of PROTEIN_ONLY) proteinOnly += both(letter);
    const protein = format === 1 && bases > 0 && proteinOnly / bases > PROTEIN_SHARE;
    const a = both('A'), c = both('C'), g = both('G'), uracil = both('U'), t = both('T') + uracil;
    const acgt = a + c + g + t;
    let qualityBases = 0, qualityTotal = 0, q20 = 0, q30 = 0, minQuality = null, maxQuality = null;
    for (let q = 0; q < 94; q += 1) {
      if (!qualities[q]) continue;
      qualityBases += qualities[q]; qualityTotal += qualities[q] * q;
      if (q >= 20) q20 += qualities[q];
      if (q >= 30) q30 += qualities[q];
      if (minQuality === null) minQuality = q;
      maxQuality = q;
    }
    const result = {
      format: format === 2 ? 'fastq' : 'fasta', alphabet: protein ? 'protein' : 'nucleotide',
      records, bases, a, c, g, t, other, uracil, lowercase,
      invalid: protein ? notLetter : notNucleotide, firstInvalid: protein ? firstOther : firstInvalid,
      minLength, maxLength, empty,
      qualityBases, q20, q30, qualitySum: qualityTotal, minQuality, maxQuality,
      motifHits, bytes, lines, bom: hadBom,
      lineEndings: { lf, crlf, cr },
      meanLength: records ? bases / records : null,
      gc: acgt ? (g + c) / acgt : null,
      n50: null, l50: null, medianLength: null,
      meanQuality: qualityBases ? qualityTotal / qualityBases : null,
      readsByMeanQuality: format === 2 ? Array.from(meanQuality) : null,
      kmers: kmers ? topKmers(kmers, k) : null,
      dinucleotides: null, cpg: null, aminoAcids: null,
      motifList: pattern ? hits.slice() : null,
    };
    if (protein) {
      // Nucleotide measures do not apply to protein and are left out.
      Object.assign(result, { a: null, c: null, g: null, t: null, other: null, uracil: null, gc: null, kmers: null, motifHits: null, motifList: null });
      result.aminoAcids = {};
      for (let b = 65; b <= 90; b += 1) {
        const letter = String.fromCharCode(b);
        if (both(letter)) result.aminoAcids[letter] = both(letter);
      }
      if (counts[42]) result.aminoAcids['*'] = counts[42];
    } else {
      // Pairs of neighbouring A, C, G and T/U letters inside one record, on the strand as written.
      result.dinucleotides = {};
      for (let x = 0; x < 4; x += 1) for (let y = 0; y < 4; y += 1) result.dinucleotides['ACGT'[x] + 'ACGT'[y]] = pairs[x * 4 + y];
      const observed = pairs[1 * 4 + 2];
      // CpG observed/expected = CG pairs x (A + C + G + T/U letters) / (C letters x G letters).
      result.cpg = { observed, c, g, letters: acgt, ratio: c && g ? observed * acgt / (c * g) : null };
    }
    if (lengthsExact && records) {
      const sorted = [...lengths.entries()].sort((x, y) => y[0] - x[0]);
      let running = 0, count = 0;
      for (const [len, n] of sorted) {
        const need = bases / 2 - running;
        if (len * n >= need && result.n50 === null) {
          result.n50 = len;
          result.l50 = count + (len ? Math.max(1, Math.ceil(need / len)) : n);
        }
        running += len * n; count += n;
      }
      const middle = (records + 1) / 2;
      let seen = 0;
      for (let i = sorted.length - 1; i >= 0; i -= 1) {
        seen += sorted[i][1];
        if (seen >= middle) { result.medianLength = sorted[i][0]; break; }
      }
    }
    return result;
  }
  return { push, finish, progress: () => ({ bytes, records, format: format === 2 ? 'fastq' : format === 1 ? 'fasta' : null }) };
}

function topKmers(counts, k) {
  const letters = 'ACGT';
  let total = 0;
  for (const value of counts) total += value;
  const rows = [];
  for (let index = 0; index < counts.length; index += 1) {
    if (!counts[index]) continue;
    let word = '', rest = index;
    for (let j = 0; j < k; j += 1) { word = letters[rest & 3] + word; rest >>= 2; }
    rows.push({ kmer: word, count: counts[index] });
  }
  rows.sort((x, y) => y.count - x.count || (x.kmer < y.kmer ? -1 : 1));
  return { k, total, distinct: rows.length, possible: counts.length, rows };
}

// FASTQ to FASTA conversion as a streaming transform over byte chunks.
// Returns Uint8Array pieces. Sequence lines are wrapped at `width` letters.
// The byte-order mark and line endings are handled as in the reader.
export function createFastqToFasta({ width = 80 } = {}) {
  if (!Number.isInteger(width) || width < 0 || width > 1000) fail('Line width must be between 0 and 1000.');
  let state = 0, lineStart = true, column = 0, sequenceLength = 0, qualityLength = 0, records = 0, format = null;
  let bom = 0, afterCR = false, offset = 0;
  function endLine(out, o) {
    if (state === 1) { out[o] = NL; o += 1; state = 2; column = 0; }
    else if (state === 3) state = 4;
    else if (state === 4 && qualityLength >= sequenceLength) {
      // The same refusal, with the same words, as the reader behind Analyse file.
      if (qualityLength !== sequenceLength) fail(`Record ${records.toLocaleString('en-US')} has ${sequenceLength} bases but ${qualityLength} quality values.`);
      if (column) { out[o] = NL; o += 1; }
      state = 0;
    }
    lineStart = true;
    return o;
  }
  function push(chunk) {
    const n = chunk.length;
    // Every input byte gives at most one output byte, plus one line break for each full line of letters.
    const out = new Uint8Array(n + (width ? Math.ceil(n / width) + 2 : 0) + 4);
    let o = 0, i = 0;
    while (i < n) {
      if (!lineStart) {
        if (state === 2) {
          let col = column, len = sequenceLength;
          for (; i < n; i += 1) {
            const b = chunk[i];
            if (b <= SPACE) {
              if (b === NL || b === CR) break;
              if (b === SPACE || b === TAB) continue;
            }
            if (width && col === width) { out[o] = NL; o += 1; col = 0; }
            out[o] = b; o += 1; col += 1; len += 1;
          }
          column = col; sequenceLength = len;
        } else if (state === 1) {
          for (; i < n; i += 1) {
            const b = chunk[i];
            if (b === NL || b === CR) break;
            out[o] = b; o += 1;
          }
        } else if (state === 4) {
          let count = qualityLength;
          for (; i < n; i += 1) {
            const b = chunk[i];
            if (b === NL || b === CR) break;
            if (b !== SPACE && b !== TAB) count += 1;
          }
          qualityLength = count;
        } else {
          for (; i < n; i += 1) if (chunk[i] === NL || chunk[i] === CR) break;
        }
        if (i >= n) break;
      }
      const byte = chunk[i];
      i += 1;
      if (byte === NL) {
        if (afterCR) afterCR = false; else o = endLine(out, o);
        continue;
      }
      if (byte === CR) { afterCR = true; o = endLine(out, o); continue; }
      afterCR = false;
      if (bom < 3) {
        if (byte === BOM[bom] && (bom > 0 || offset + i === 1)) { bom += 1; continue; }
        if (bom > 0) fail('This is not a FASTQ file. The first record must start with "@".');
        bom = 3;
      }
      lineStart = false;
      if (state === 0) {
        if (format === null && (byte === SPACE || byte === TAB)) { lineStart = true; continue; }
        if (byte !== AT) fail(format === null ? (byte === 0xff || byte === 0xfe ? UTF16 : 'This is not a FASTQ file. The first record must start with "@".') : 'A FASTQ record does not start with "@".');
        format = 'fastq'; out[o] = GT; o += 1; state = 1; sequenceLength = 0; qualityLength = 0; records += 1; continue;
      }
      if (state === 2 && byte === PLUS) { state = 3; continue; }
      i -= 1;
    }
    offset += n;
    return out.subarray(0, o);
  }
  function finish() {
    if (format === null) fail('The file has no FASTQ records.');
    if (state === 1 || state === 2 || state === 3 || (state === 4 && qualityLength < sequenceLength)) fail('The last FASTQ record is incomplete.');
    if (state === 4 && qualityLength !== sequenceLength) fail(`Record ${records.toLocaleString('en-US')} has ${sequenceLength} bases but ${qualityLength} quality values.`);
    return { tail: state === 4 && column ? Uint8Array.of(NL) : new Uint8Array(0), records };
  }
  return { push, finish };
}

// Text as a string with one character per UTF-8 byte, so that it can be
// compared with bytes read from a file.
const encoder = new TextEncoder();
export function byteString(text) {
  const data = typeof text === 'string' ? encoder.encode(text) : text;
  let out = '';
  for (let at = 0; at < data.length; at += 8192) out += String.fromCharCode.apply(null, data.subarray(at, at + 8192));
  return out;
}

// Identifiers from pasted text: one for each run of characters without white
// space. A leading ">" is dropped, so copied header lines work.
export function parseIdList(text) {
  if (typeof text !== 'string') fail('The identifier list must be text.');
  const ids = [];
  const seen = new Set();
  for (const word of text.split(/\s+/)) {
    const id = word.startsWith('>') ? word.slice(1) : word;
    if (id && !seen.has(id)) { seen.add(id); ids.push(id); }
  }
  return ids;
}

// FASTA clean-up, rewrap and filter as a streaming transform over byte chunks.
// Output always has LF line endings, no byte-order mark, no blank lines and no
// spaces or tabs on sequence lines or at the end of header lines. Letters are
// copied unchanged unless `uppercase` is set. A record is written when it
// passes every filter that is given:
//   ids       array of identifiers; the identifier is the header up to the first space or tab
//   contains  text that must occur in the identifier, compared exactly
//   keepIndex function (record number from 0) -> true or false, used for length ranges
export function createFastaRewriter({ width = 60, uppercase = false, ids = null, contains = '', keepIndex = null } = {}) {
  if (!Number.isInteger(width) || width < 0 || width > 1000) fail('Line width must be between 0 and 1000.');
  const wanted = ids ? new Map(ids.map(id => [byteString(id), false])) : null;
  const part = contains ? byteString(contains) : '';
  let header = new Uint8Array(1024), headerLength = 0;
  let state = 0, lineStart = true, bom = 0, afterCR = false, offset = 0, lines = 1;
  let records = 0, written = 0, letters = 0, column = 0, keeping = false, found = 0;

  function endHeader(out, o) {
    let end = headerLength;
    while (end && (header[end - 1] === SPACE || header[end - 1] === TAB)) end -= 1;
    let idEnd = 0;
    while (idEnd < end && header[idEnd] !== SPACE && header[idEnd] !== TAB) idEnd += 1;
    keeping = true;
    if (wanted || part) {
      // Identifiers longer than the limit are never matched.
      const id = idEnd <= TOOL_LIMITS.idBytes ? byteString(header.subarray(0, idEnd)) : null;
      if (wanted) {
        if (id === null || !wanted.has(id)) keeping = false;
        else if (!wanted.get(id)) { wanted.set(id, true); found += 1; }
      }
      if (part && (id === null || !id.includes(part))) keeping = false;
    }
    if (keeping && keepIndex && !keepIndex(records)) keeping = false;
    records += 1;
    if (keeping) {
      written += 1;
      if (o + end + 2 > out.length) { const larger = new Uint8Array(o + end + 2 + out.length); larger.set(out.subarray(0, o)); out = larger; }
      out[o] = GT; o += 1;
      out.set(header.subarray(0, end), o); o += end;
      out[o] = NL; o += 1;
    }
    headerLength = 0; column = 0; state = 2;
    return [out, o];
  }
  function push(chunk) {
    const n = chunk.length;
    // A letter gives at most itself and one line break. A header is written when its line ends.
    let out = new Uint8Array(2 * n + headerLength + 8);
    let o = 0, i = 0;
    while (i < n) {
      if (!lineStart) {
        if (state === 2) {
          if (keeping) {
            let col = column, count = 0;
            for (; i < n; i += 1) {
              const b = chunk[i];
              if (b <= SPACE || b === GT || b === 127) {
                if (b === NL || b === CR) break;
                if (b === SPACE || b === TAB) continue;
                column = col;
                fail(b === GT ? `Line ${lines.toLocaleString('en-US')} has ">" inside a sequence line. A header must start its own line.`
                  : `Line ${lines.toLocaleString('en-US')} has a control character (code ${b}) in the sequence. Nothing was written for this file.`);
              }
              if (width && col === width) { out[o] = NL; o += 1; col = 0; }
              out[o] = uppercase ? UPPER[b] : b; o += 1; col += 1; count += 1;
            }
            column = col; letters += count;
          } else {
            for (; i < n; i += 1) {
              const b = chunk[i];
              if (b === NL || b === CR) break;
              if (b === GT || b === 127 || (b < SPACE && b !== TAB)) {
                fail(b === GT ? `Line ${lines.toLocaleString('en-US')} has ">" inside a sequence line. A header must start its own line.`
                  : `Line ${lines.toLocaleString('en-US')} has a control character (code ${b}) in the sequence. Nothing was written for this file.`);
              }
            }
          }
        } else {
          for (; i < n; i += 1) {
            const b = chunk[i];
            if (b === NL || b === CR) break;
            if (headerLength === header.length) { const larger = new Uint8Array(header.length * 2); larger.set(header); header = larger; }
            header[headerLength] = b; headerLength += 1;
          }
        }
        if (i >= n) break;
      }
      const byte = chunk[i];
      i += 1;
      if (byte === NL || byte === CR) {
        if (byte === NL && afterCR) { afterCR = false; continue; }
        afterCR = byte === CR;
        lines += 1;
        if (state === 1) [out, o] = endHeader(out, o);
        lineStart = true;
        continue;
      }
      afterCR = false;
      if (bom < 3) {
        if (byte === BOM[bom] && (bom > 0 || offset + i === 1)) { bom += 1; continue; }
        if (bom > 0) fail('This is not a FASTA file. The first record must start with ">".');
        bom = 3;
      }
      lineStart = false;
      if (byte === GT) {
        // The previous record's last line of letters is closed here.
        if (state === 2 && keeping && column) { out[o] = NL; o += 1; column = 0; }
        state = 1; headerLength = 0;
        continue;
      }
      if (state === 0) {
        if (byte === SPACE || byte === TAB) { lineStart = true; continue; }
        fail(byte === AT ? 'This looks like a FASTQ file. Clean-up and filtering work on FASTA. Convert it to FASTA first.'
          : byte === 0xff || byte === 0xfe ? UTF16 : 'This is not a FASTA file. The first record must start with ">".');
      }
      i -= 1;
    }
    offset += n;
    return out.subarray(0, o);
  }
  function finish() {
    if (state === 0) fail('The file has no FASTA records.');
    let out = new Uint8Array(headerLength + 8), o = 0;
    if (state === 1) [out, o] = endHeader(out, o);
    else if (keeping && column) { out[o] = NL; o += 1; }
    const missing = wanted ? [...wanted].filter(([, seen]) => !seen).map(([id]) => id) : [];
    return {
      tail: out.subarray(0, o), records, written, letters,
      idsGiven: wanted ? wanted.size : 0, idsFound: found,
      // Shown as text: the bytes are turned back into characters.
      idsMissing: missing.slice(0, 50).map(id => decoder.decode(Uint8Array.from(id, c => c.charCodeAt(0)))), idsMissingCount: missing.length,
    };
  }
  return { push, finish };
}

export function wrap(sequence, width = 60) {
  if (!width) return sequence;
  const lines = [];
  for (let i = 0; i < sequence.length; i += width) lines.push(sequence.slice(i, i + width));
  return lines.join('\n');
}
