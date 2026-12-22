// Engine checks added in release 12, round 2: line endings, byte-order marks, the
// rewritten reader and writers, motif positions in files, dinucleotides and CpG,
// protein FASTA, FASTA clean-up and filtering, oligo properties and GC windows.
// Reference values come from Biopython (reference.py -> reference.json) or from
// the plain, line-by-line implementations in this file.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { distURL, dataURL } from './site.mjs';
const T = await import(new URL('core/seqtools.js', distURL));

const here = dataURL;
const ref = JSON.parse(fs.readFileSync(new URL('reference.json', here), 'utf8'));
const bytes = name => new Uint8Array(fs.readFileSync(new URL(name, here)));
const latin = data => Buffer.from(data).toString('latin1');
const CHUNKS = [1, 2, 3, 7, 64, 4096, 1 << 22];
const toolError = pattern => error => { assert.equal(error.name, 'ToolError', error.stack); assert.match(error.message, pattern); return true; };

function scanAt(data, size, options) {
  const s = T.createScanner(options);
  for (let i = 0; i < data.length; i += size) s.push(data.subarray(i, i + size));
  return s.finish();
}
function scan(data, options = {}) {
  let first;
  for (const size of CHUNKS) {
    const text = JSON.stringify(scanAt(data, size, options));
    if (first === undefined) first = text; else assert.equal(text, first, 'chunk size ' + size);
  }
  return JSON.parse(first);
}
function through(make, data, size) {
  const t = make(); const out = [];
  for (let i = 0; i < data.length; i += size) out.push(Buffer.from(t.push(data.subarray(i, i + size))));
  const end = t.finish(); out.push(Buffer.from(end.tail));
  return { text: Buffer.concat(out).toString('latin1'), end };
}

// ------------------------------------------------------- plain implementations --
// Written for clarity, not speed: the whole text is split into lines first.
const SETS = { A: 'A', C: 'C', G: 'G', T: 'T', U: 'T', R: 'AG', Y: 'CT', S: 'CG', W: 'AT', K: 'GT', M: 'AC', B: 'CGT', D: 'AGT', H: 'ACT', V: 'ACG', N: 'ACGT' };
const COMPLEMENT = { A: 'T', C: 'G', G: 'C', T: 'A', R: 'Y', Y: 'R', S: 'S', W: 'W', K: 'M', M: 'K', B: 'V', D: 'H', H: 'D', V: 'B', N: 'N' };
const allowed = (letter, motifLetter) => !!SETS[letter] && [...SETS[letter]].every(base => SETS[motifLetter].includes(base));
function plainLines(data) {
  let text = latin(data);
  const bom = text.startsWith('\u00ef\u00bb\u00bf');
  if (bom) text = text.slice(3);
  const endings = { lf: 0, crlf: 0, cr: 0 };
  for (const match of text.matchAll(/\r\n|\r|\n/g)) endings[match[0] === '\n' ? 'lf' : match[0] === '\r' ? 'cr' : 'crlf'] += 1;
  return { lines: text.split(/\r\n|\r|\n/), bom, endings };
}
function plainRecords(data) {
  const { lines, bom, endings } = plainLines(data);
  const first = lines.find(line => line.trim() !== '');
  const fastq = first.trimStart().startsWith('@');
  const records = [];
  if (!fastq) {
    for (const [index, line] of lines.entries()) {
      if (line.startsWith('>')) records.push({ header: line.slice(1), parts: [] });
      else records.at(-1)?.parts.push([index + 1, line.replace(/[ \t]/g, '')]);
    }
  } else {
    for (let i = 0; i < lines.length;) {
      if (lines[i] === '') { i += 1; continue; }
      const record = { header: lines[i].slice(1), parts: [], quality: '' };
      i += 1;
      while (!lines[i].startsWith('+')) { record.parts.push([i + 1, lines[i].replace(/[ \t]/g, '')]); i += 1; }
      i += 1;
      const length = record.parts.reduce((sum, part) => sum + part[1].length, 0);
      do { record.quality += lines[i].replace(/[ \t]/g, ''); i += 1; } while (record.quality.length < length);
      records.push(record);
    }
  }
  return { records, fastq, bom, endings, lineCount: lines.length };
}
function plainScan(data, { k = 0, motif = '' } = {}) {
  const { records, fastq, bom, endings, lineCount } = plainRecords(data);
  const r = { format: fastq ? 'fastq' : 'fasta', records: records.length, bases: 0, a: 0, c: 0, g: 0, t: 0, other: 0, uracil: 0, lowercase: 0, invalid: 0,
    firstInvalid: null, minLength: null, maxLength: 0, empty: 0, qualityBases: 0, q20: 0, q30: 0, qualitySum: 0, minQuality: null, maxQuality: null,
    motifHits: 0, lines: lineCount, bom, lineEndings: endings };
  const kmers = {}, pairs = {}, hits = [], lengths = [], histogram = new Array(61).fill(0);
  const reverse = [...motif].reverse().map(letter => COMPLEMENT[letter]).join('');
  for (const [index, record] of records.entries()) {
    const sequence = record.parts.map(part => part[1]).join('');
    lengths.push(sequence.length);
    r.bases += sequence.length;
    if (!sequence.length) r.empty += 1;
    r.minLength = r.minLength === null ? sequence.length : Math.min(r.minLength, sequence.length);
    r.maxLength = Math.max(r.maxLength, sequence.length);
    for (const [line, text] of record.parts) for (const letter of text) {
      const upper = letter >= 'a' && letter <= 'z' ? letter.toUpperCase() : letter;
      if (letter !== upper) r.lowercase += 1;
      if (upper === 'A') r.a += 1; else if (upper === 'C') r.c += 1; else if (upper === 'G') r.g += 1;
      else if (upper === 'T' || upper === 'U') { r.t += 1; if (upper === 'U') r.uracil += 1; }
      else if ('RYSWKMBDHVN'.includes(upper)) r.other += 1;
      else { r.invalid += 1; r.firstInvalid ??= { character: letter, line, record: index + 1 }; }
    }
    const upper = [...sequence].map(letter => letter >= 'a' && letter <= 'z' ? letter.toUpperCase() : letter).map(letter => letter === 'U' ? 'T' : letter);
    for (let i = 0; i + 2 <= upper.length; i += 1) {
      const pair = upper[i] + upper[i + 1];
      if (/^[ACGT]{2}$/.test(pair)) pairs[pair] = (pairs[pair] || 0) + 1;
    }
    if (k) for (let i = 0; i + k <= upper.length; i += 1) {
      const word = upper.slice(i, i + k).join('');
      if (/^[ACGT]+$/.test(word)) kmers[word] = (kmers[word] || 0) + 1;
    }
    if (motif) for (let i = 0; i + motif.length <= upper.length; i += 1) {
      const fits = pattern => [...pattern].every((letter, j) => allowed(upper[i + j], letter));
      const id = record.header.split(/[ \t]/)[0];
      if (fits(motif)) hits.push({ record: index + 1, id, start: i + 1, end: i + motif.length, strand: reverse === motif ? '±' : '+' });
      if (reverse !== motif && fits(reverse)) hits.push({ record: index + 1, id, start: i + 1, end: i + motif.length, strand: '-' });
    }
    if (fastq) {
      let sum = 0;
      for (const letter of record.quality) {
        const q = letter.charCodeAt(0) - 33;
        sum += q; r.qualityBases += 1; r.qualitySum += q;
        if (q >= 20) r.q20 += 1;
        if (q >= 30) r.q30 += 1;
        r.minQuality = r.minQuality === null ? q : Math.min(r.minQuality, q);
        r.maxQuality = r.maxQuality === null ? q : Math.max(r.maxQuality, q);
      }
      if (sequence.length) histogram[Math.min(60, Math.round(sum / sequence.length))] += 1;
    }
  }
  r.motifHits = hits.length;
  r.motifList = motif ? hits.slice(0, T.TOOL_LIMITS.hitsListed) : null;
  r.readsByMeanQuality = fastq ? histogram : null;
  r.kmers = k ? kmers : null;
  r.dinucleotides = pairs;
  lengths.sort((x, y) => y - x);
  let running = 0;
  for (const [i, length] of lengths.entries()) { running += length; if (running >= r.bases / 2) { r.n50 = length; r.l50 = i + 1; break; } }
  r.medianLength = lengths.length ? lengths[Math.floor((lengths.length - 1) / 2)] : null;
  return r;
}
function sameAsPlain(result, plain, label) {
  for (const key of ['format', 'records', 'bases', 'a', 'c', 'g', 't', 'other', 'uracil', 'lowercase', 'invalid', 'firstInvalid', 'minLength', 'maxLength', 'empty',
    'qualityBases', 'q20', 'q30', 'qualitySum', 'minQuality', 'maxQuality', 'motifHits', 'lines', 'bom', 'lineEndings', 'motifList', 'readsByMeanQuality', 'medianLength']) {
    assert.deepEqual(result[key], plain[key], label + ': ' + key);
  }
  if (plain.records && plain.bases) assert.deepEqual([result.n50, result.l50], [plain.n50, plain.l50], label + ': N50 and L50');
  assert.deepEqual(result.kmers ? Object.fromEntries(result.kmers.rows.map(row => [row.kmer, row.count])) : null, plain.kmers, label + ': k-mers');
  assert.deepEqual(Object.fromEntries(Object.entries(result.dinucleotides).filter(([, value]) => value)), plain.dinucleotides, label + ': dinucleotides');
}

// A small generator with a fixed seed, so a failure can be repeated.
function generator(seed) {
  let state = Math.imul(seed, 2654435761) >>> 0;
  const next = () => { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return state / 4294967296; };
  for (let i = 0; i < 8; i += 1) next();
  const pick = list => list[Math.floor(next() * list.length)];
  const word = (length, alphabet) => Array.from({ length }, () => pick(alphabet)).join('');
  return { next, pick, word, whole: (low, high) => low + Math.floor(next() * (high - low + 1)) };
}
function randomFile(seed, kind) {
  const g = generator(seed);
  const eols = g.pick([['\n'], ['\r\n'], ['\r'], ['\n', '\r\n', '\r']]);
  const eol = () => g.pick(eols);
  // Nucleotide-like alphabets only: the share of E, F, I, L, P and Q stays far below the protein threshold.
  const alphabet = g.pick(['ACGT', 'ACGTacgtN', 'ACGTUNRYKMSWBDHVacgtn', 'ACGTACGTACGTACGTACGTXZ-*.j']);
  let text = g.next() < 0.3 ? '\u00ef\u00bb\u00bf' : '';
  if (kind === 'fasta') {
    if (g.next() < 0.2) text += eol();
    for (let i = g.whole(1, 12); i > 0; i -= 1) {
      text += '>' + g.word(g.whole(0, 12), 'abcXYZ019_|.') + (g.next() < 0.5 ? g.pick([' ', '\t']) + g.word(g.whole(0, 20), 'abc >@+ \t') : '') + eol();
      for (let lines = g.whole(0, 5); lines > 0; lines -= 1) {
        let row = g.word(g.whole(0, 70), alphabet);
        if (row.startsWith('>')) row = 'A' + row;
        if (g.next() < 0.2 && row.length > 3) row = row.slice(0, 2) + g.pick([' ', '\t']) + row.slice(2);
        text += row + (g.next() < 0.2 ? ' ' : '') + eol();
        if (g.next() < 0.15) text += eol();
      }
    }
    if (g.next() < 0.3) text = text.replace(/(\r\n|\r|\n)$/, '');
  } else {
    for (let i = g.whole(1, 12); i > 0; i -= 1) {
      const length = g.whole(1, 90);
      const sequence = g.word(length, alphabet), quality = Array.from({ length }, () => String.fromCharCode(g.whole(33, 126))).join('');
      const split = g.next() < 0.2 && length > 4 ? g.whole(1, length - 1) : 0;
      text += '@' + g.word(g.whole(0, 12), 'abcXYZ019_|.') + (g.next() < 0.5 ? ' ' + g.word(g.whole(0, 10), 'abc @+') : '') + eol();
      // A second sequence line must not start with "+", which would end the sequence.
      if (split && sequence[split] !== '+') text += sequence.slice(0, split) + eol() + sequence.slice(split) + eol();
      else text += sequence + eol();
      text += '+' + (g.next() < 0.3 ? 'again' : '') + eol();
      text += quality + (i > 1 || g.next() < 0.7 ? eol() : '');
      if (g.next() < 0.1 && i > 1) text += eol();
    }
  }
  return { data: new Uint8Array(Buffer.from(text, 'latin1')), options: { k: g.pick([0, 1, 2, 3, 5, 8]), motif: g.pick(['', 'A', 'CG', 'GANTC', 'RY', 'ACN', 'NNNN', 'TTAA']) } };
}

// ------------------------------------------------------------------- reader --
test('the fast reader equals a plain line-by-line reader on random files, at every chunk size', () => {
  let files = 0, withCr = 0, withBom = 0;
  for (let seed = 1; seed <= 240; seed += 1) {
    const kind = seed % 2 ? 'fasta' : 'fastq';
    const { data, options } = randomFile(seed, kind);
    const label = kind + ' seed ' + seed + ' ' + JSON.stringify(options);
    const plain = plainScan(data, options);
    const result = scan(data, { k: options.k, motif: options.motif || null });
    assert.equal(result.alphabet, 'nucleotide', label);
    sameAsPlain(result, plain, label);
    files += 1; withCr += plain.lineEndings.cr ? 1 : 0; withBom += plain.bom ? 1 : 0;
  }
  assert.ok(files === 240 && withCr >= 60 && withBom >= 40, 'the random files cover CR line endings and byte-order marks: ' + withCr + ', ' + withBom);
});

test('the sample files give the same result as the plain reader, including every listed motif match', () => {
  for (const [name, options] of [['sample.fasta', { k: 4, motif: 'GANTC' }], ['sample.fasta', { k: 0, motif: 'ACG' }], ['sample.fastq', { k: 3, motif: 'CCWGG' }], ['sample.messy.fasta', { k: 2, motif: 'TTAA' }]]) {
    const data = bytes(name);
    sameAsPlain(scan(data, options), plainScan(data, options), name);
  }
});

test('a UTF-8 byte-order mark is accepted and reported, and it changes no number', () => {
  const bom = Uint8Array.of(0xef, 0xbb, 0xbf);
  for (const name of ['sample.fasta', 'sample.fastq']) {
    const data = bytes(name);
    const plain = scan(data, { k: 2, motif: 'GANTC' });
    const marked = scan(new Uint8Array(Buffer.concat([bom, data])), { k: 2, motif: 'GANTC' });
    assert.equal(plain.bom, false); assert.equal(marked.bom, true);
    assert.deepEqual({ ...marked, bom: false, bytes: 0 }, { ...plain, bytes: 0 }, name);
    assert.equal(marked.bytes, plain.bytes + 3);
  }
  const small = scan(new Uint8Array(Buffer.concat([bom, Buffer.from('>a\nACGT\n')])));
  assert.deepEqual([small.records, small.bases, small.bom, small.invalid], [1, 4, true, 0]);
  // Only a complete mark at the very start is skipped.
  const run = list => () => scan(new Uint8Array(Buffer.concat(list.map(part => Buffer.from(part)))));
  assert.throws(run([[0xef, 0xbb], '>a\nACGT\n']), toolError(/does not look like FASTA or FASTQ/));
  assert.throws(run(['\n', bom, '>a\nACGT\n']), toolError(/does not look like FASTA or FASTQ/));
  assert.throws(run([bom, bom, '>a\nACGT\n']), toolError(/does not look like FASTA or FASTQ/));
  assert.throws(run([bom]), toolError(/no FASTA or FASTQ records/));
  assert.throws(run([[0xff, 0xfe], Buffer.from('>a\nACGT\n', 'utf16le')]), toolError(/^This looks like UTF-16 text\. Save the file as UTF-8 or plain text and try again\.$/));
  assert.throws(run([[0xfe, 0xff, 0, 0x3e]]), toolError(/UTF-16/));
});

test('CR-only, CRLF and LF files give the same numbers, and CR-only is never one empty record', () => {
  const tiny = scan(new Uint8Array(Buffer.from('>a\rACGT\r>b\rGG\r')));
  assert.deepEqual([tiny.format, tiny.records, tiny.bases, tiny.empty, tiny.lines], ['fasta', 2, 6, 0, 5]);
  assert.deepEqual(tiny.lineEndings, { lf: 0, crlf: 0, cr: 4 });
  for (const name of ['sample.fasta', 'sample.fastq']) {
    const lf = latin(bytes(name)).replace(/\r\n/g, '\n');
    const expected = scan(new Uint8Array(Buffer.from(lf, 'latin1')), { k: 3, motif: 'GANTC' });
    const count = lf.split('\n').length - 1;
    assert.deepEqual(expected.lineEndings, { lf: count, crlf: 0, cr: 0 });
    for (const [eol, key] of [['\r', 'cr'], ['\r\n', 'crlf']]) {
      const result = scan(new Uint8Array(Buffer.from(lf.replaceAll('\n', eol), 'latin1')), { k: 3, motif: 'GANTC' });
      assert.deepEqual(result.lineEndings, { lf: 0, crlf: 0, cr: 0, [key]: count }, name + ' ' + key);
      assert.deepEqual({ ...result, lineEndings: 0, bytes: 0 }, { ...expected, lineEndings: 0, bytes: 0 }, name + ' ' + key);
    }
  }
  const e = ref.files.fasta, cr = scan(new Uint8Array(Buffer.from(latin(bytes('sample.fasta')).replace(/\r\n|\n/g, '\r'), 'latin1')));
  assert.deepEqual([cr.records, cr.bases, cr.n50, cr.l50, cr.empty], [e.records, e.bases, e.n50, e.l50, e.empty]);
  // A line break that falls between two chunks is still one line break.
  const mixed = scan(new Uint8Array(Buffer.from('>a\r\nAC\rGT\n\r\n>b\n\rTT')));
  assert.deepEqual([mixed.records, mixed.bases, mixed.lines], [2, 6, 7]);
  assert.deepEqual(mixed.lineEndings, { lf: 2, crlf: 2, cr: 2 });
});

// ------------------------------------------------------------------- motifs --
test('motif positions in a file match Biopython-side regular expressions, record by record', () => {
  for (const [motif, e] of Object.entries(ref.files.fasta.motifs)) {
    const r = scan(bytes('sample.fasta'), { motif });
    assert.equal(r.motifHits, e.total, motif);
    assert.equal(r.motifList.length, Math.min(e.total, T.TOOL_LIMITS.hitsListed), motif);
    assert.deepEqual(r.motifList.map(hit => [hit.record, hit.id, hit.start, hit.end, hit.strand === '±' ? 'both' : hit.strand]), e.first, motif);
  }
  assert.ok(ref.files.fasta.motifs.ACG.total > 2000 && ref.files.fasta.motifs.GANTC.total < 2000, 'one motif is cut at the list limit and one is not');
  assert.equal(scan(bytes('sample.fasta')).motifList, null);
});

test('the bit-parallel motif search equals a letter-by-letter search, up to the longest motif', () => {
  const g = generator(77);
  for (let round = 0; round < 300; round += 1) {
    const motif = g.word(round < 6 ? 32 : g.whole(1, 12), round % 3 ? 'ACGT' : 'ACGTNRYSWKMBDHV');
    const sequence = round < 6 ? g.word(40, 'ACGT') + [...motif].map(letter => SETS[letter][0]).join('') + g.word(40, 'ACGTN') : g.word(g.whole(0, 400), round % 2 ? 'ACGT' : 'ACGTNRYSW');
    const reverse = [...motif].reverse().map(letter => COMPLEMENT[letter]).join('');
    const expected = [];
    for (let i = 0; i + motif.length <= sequence.length; i += 1) {
      const fits = pattern => [...pattern].every((letter, j) => allowed(sequence[i + j], letter));
      if (fits(motif)) expected.push({ start: i + 1, end: i + motif.length, strand: reverse === motif ? '±' : '+' });
      if (reverse !== motif && fits(reverse)) expected.push({ start: i + 1, end: i + motif.length, strand: '-' });
    }
    const found = T.findMotif(sequence, motif);
    assert.equal(found.total, expected.length, motif);
    assert.deepEqual(found.hits, expected.slice(0, 2000), motif + ' in ' + sequence);
    if (round < 6) assert.ok(found.total >= 1, 'a motif of 32 letters is found');
  }
  assert.equal(T.findMotif('ACGTACGT', 'u').total, 4, 'U in a motif is read as T: two T on the strand as written and two on the other strand');
});

// -------------------------------------------------- dinucleotides and protein --
test('dinucleotide counts and CpG observed/expected match values computed in Python', () => {
  const r = scan(bytes('sample.fasta')), e = ref.files.fasta;
  assert.deepEqual(Object.keys(r.dinucleotides), ['AA', 'AC', 'AG', 'AT', 'CA', 'CC', 'CG', 'CT', 'GA', 'GC', 'GG', 'GT', 'TA', 'TC', 'TG', 'TT']);
  assert.deepEqual(r.dinucleotides, e.dinucleotides);
  assert.equal(r.cpg.observed, e.dinucleotides.CG);
  assert.ok(Math.abs(r.cpg.ratio - e.cpg) < 1e-12, r.cpg.ratio + ' vs ' + e.cpg);
  assert.deepEqual([r.cpg.c, r.cpg.g, r.cpg.letters], [e.c, e.g, e.a + e.c + e.g + e.t]);
  // Worked by hand: CGCG has 2 CG pairs, 2 C, 2 G and 4 letters, so 2 x 4 / (2 x 2) = 2.
  assert.equal(scan(new Uint8Array(Buffer.from('>a\nCGCG\n'))).cpg.ratio, 2);
  // Pairs do not cross records, line breaks do not split a pair, U counts as T, and N breaks a pair.
  const pairs = scan(new Uint8Array(Buffer.from('>a\nAC\nGU\n>b\nGNCg\n'))).dinucleotides;
  assert.deepEqual(Object.entries(pairs).filter(([, n]) => n), [['AC', 1], ['CG', 2], ['GT', 1]]);
  assert.equal(scan(new Uint8Array(Buffer.from('>a\nAATT\n'))).cpg.ratio, null);
});

test('a protein FASTA file is reported as protein, with Biopython amino-acid counts and length statistics', () => {
  const r = scan(bytes('sample.protein.fasta'), { k: 3, motif: 'GANTC' }), e = ref.files.protein;
  assert.deepEqual([r.format, r.alphabet, r.records, r.bases, r.minLength, r.maxLength, r.n50, r.l50, r.empty, r.lowercase],
    ['fasta', 'protein', e.records, e.letters, e.min, e.max, e.n50, e.l50, e.empty, e.lowercase]);
  assert.deepEqual(r.aminoAcids, Object.fromEntries(Object.entries(e.counts).sort(([x], [y]) => (x === '*') - (y === '*') || (x < y ? -1 : 1))));
  assert.ok(r.aminoAcids.X > 0 && r.aminoAcids.U > 0 && r.aminoAcids['*'] > 0, 'X, U and * are counted as written');
  assert.deepEqual([r.invalid, r.firstInvalid], [0, null]);
  // Measures that only make sense for nucleotides are absent, not zero.
  assert.deepEqual([r.a, r.c, r.g, r.t, r.gc, r.kmers, r.motifHits, r.motifList, r.dinucleotides, r.cpg], [null, null, null, null, null, null, null, null, null, null]);
  const gapped = scan(new Uint8Array(Buffer.from('>p\nMKV-LE.FP\n')));
  assert.deepEqual([gapped.alphabet, gapped.invalid, gapped.firstInvalid], ['protein', 2, { character: '-', line: 2, record: 1 }]);
});

test('the protein rule is the stated one: more than a tenth of E, F, I, L, P and Q, in FASTA only', () => {
  const kind = text => scan(new Uint8Array(Buffer.from(text))).alphabet;
  assert.equal(T.PROTEIN_SHARE, 0.1);
  assert.equal(kind('>a\n' + 'ACGTACGTA' + 'E' + '\n'), 'nucleotide', 'exactly one tenth is not enough');
  assert.equal(kind('>a\n' + 'ACGTACGT' + 'E' + '\n'), 'protein');
  assert.equal(kind('>a\n' + 'ACGTNNNNRYKM'.repeat(10) + 'XZJO' + '\n'), 'nucleotide', 'X, Z, J and O are not evidence of protein');
  assert.equal(kind('>a\nMKVLAAGIEF\n>b\nacgt\n'), 'protein');
  assert.equal(kind('@r\nEFILPQ\n+\nIIIIII\n'), 'nucleotide', 'FASTQ is always read as nucleotide');
  assert.equal(scan(bytes('sample.fasta')).alphabet, 'nucleotide');
  const dna = scan(new Uint8Array(Buffer.from('>a\nACGTE\n' + 'ACGT'.repeat(20) + '\n')));
  assert.deepEqual([dna.alphabet, dna.invalid, dna.firstInvalid.character], ['nucleotide', 1, 'E']);
});

// ------------------------------------------------------------------ writers --
function plainFastqToFasta(data, width) {
  const { records } = plainRecords(data);
  let out = '';
  for (const record of records) {
    const sequence = record.parts.map(part => part[1]).join('');
    out += '>' + record.header + '\n';
    if (!width && sequence) out += sequence + '\n';
    if (width) for (let i = 0; i < sequence.length; i += width) out += sequence.slice(i, i + width) + '\n';
  }
  return out;
}
test('FASTQ to FASTA with preallocated output equals the plain conversion on random input, at every chunk size', () => {
  for (let seed = 2; seed <= 200; seed += 2) {
    const { data } = randomFile(seed, 'fastq');
    for (const width of [0, 1, 5, 80]) {
      const expected = plainFastqToFasta(data, width);
      for (const size of CHUNKS) {
        const { text, end } = through(() => T.createFastqToFasta({ width }), data, size);
        assert.equal(text, expected, 'seed ' + seed + ' width ' + width + ' chunk ' + size);
        assert.equal(end.records, plainRecords(data).records.length);
      }
    }
  }
  for (const width of [0, 7, 80, 1000]) {
    const data = bytes('sample.fastq');
    assert.equal(through(() => T.createFastqToFasta({ width }), data, 4096).text, plainFastqToFasta(data, width), 'sample.fastq at width ' + width);
  }
  const piece = T.createFastqToFasta().push(new Uint8Array(Buffer.from('@r\nACGT\n+\nIIII\n')));
  assert.ok(piece instanceof Uint8Array, 'pieces are typed arrays');
  assert.equal(through(() => T.createFastqToFasta({ width: 0 }), new Uint8Array(Buffer.from('\u00ef\u00bb\u00bf@r x\rACGT\r+\rIIII\r', 'latin1')), 3).text, '>r x\nACGT\n');
  assert.throws(() => through(() => T.createFastqToFasta(), new Uint8Array(Buffer.from('>a\nACGT\n')), 4), toolError(/not a FASTQ file/));
  assert.throws(() => through(() => T.createFastqToFasta(), Uint8Array.of(0xff, 0xfe, 0x40, 0), 4), toolError(/UTF-16/));
});

function plainRewrite(data, { width = 60, uppercase = false, ids = null, contains = '', min = null, max = null } = {}) {
  const { records } = plainRecords(data);
  let out = '', written = 0, letters = 0;
  for (const record of records) {
    let sequence = record.parts.map(part => part[1]).join('');
    const header = record.header.replace(/[ \t]+$/, ''), id = header.split(/[ \t]/)[0];
    if (ids && !ids.includes(id)) continue;
    if (contains && !id.includes(contains)) continue;
    if ((min !== null && sequence.length < min) || (max !== null && sequence.length > max)) continue;
    if (uppercase) sequence = sequence.replace(/[a-z]/g, letter => letter.toUpperCase());
    out += '>' + header + '\n';
    if (!width && sequence) out += sequence + '\n';
    if (width) for (let i = 0; i < sequence.length; i += width) out += sequence.slice(i, i + width) + '\n';
    written += 1; letters += sequence.length;
  }
  return { out, records: records.length, written, letters };
}
const lengthsOf = data => { const list = []; scanAt(data, 4096, { onRecord: ({ length }) => list.push(length) }); return list; };
const byLength = (data, min, max) => { const list = lengthsOf(data); return index => (min === null || list[index] >= min) && (max === null || list[index] <= max); };

test('FASTA clean-up and filtering give the output written by Python from the same records', () => {
  const data = bytes('sample.messy.fasta'), e = ref.rewrite;
  const run = options => {
    let first;
    for (const size of CHUNKS) {
      const result = through(() => T.createFastaRewriter(options), data, size);
      if (first === undefined) first = result; else assert.equal(result.text, first.text, 'chunk size ' + size);
      assert.equal(result.end.records, e.records);
    }
    return first;
  };
  const plain = run({ width: 60 });
  assert.equal(plain.text, e.plain60);
  assert.deepEqual([plain.end.written, plain.end.letters], [e.records, e.letters]);
  assert.equal(run({ width: 0 }).text, e.plain0);
  assert.equal(run({ width: 7, uppercase: true }).text, e.upper7);
  const listed = run({ width: 60, ids: e.ids });
  assert.equal(listed.text, e.byId);
  assert.deepEqual([listed.end.idsGiven, listed.end.idsFound, listed.end.idsMissing, listed.end.idsMissingCount], [e.ids.length, e.idsFound, ['missing_one', 'rec1'], 2]);
  assert.equal(run({ width: 60, contains: e.contains }).text, e.byContains);
  assert.equal(run({ width: 60, keepIndex: byLength(data, e.min, e.max) }).text, e.byLength);
  assert.equal(run({ width: 80, uppercase: true, contains: e.allContains, keepIndex: byLength(data, e.allMin, null) }).text, e.byAll);
  // What the clean-up promises about its output.
  assert.ok(!/\r|\u00ef|[ \t]\n|\n\n|^\n/.test(e.plain60) && e.plain60.endsWith('\n'));
  assert.ok(e.plain60.split('\n').every(row => row.startsWith('>') || row.length <= 60));
  assert.ok(/[a-z]/.test(e.plain60.replace(/^>.*$/gm, '')) && !/[a-z]/.test(e.upper7.replace(/^>.*$/gm, '')), 'letters keep their case unless uppercase is chosen');
  // The cleaned file reads back as the same records, and cleaning it again changes nothing.
  const again = new Uint8Array(Buffer.from(e.plain60, 'latin1'));
  assert.equal(through(() => T.createFastaRewriter({ width: 60 }), again, 4096).text, e.plain60);
  const before = scan(data), after = scan(again);
  assert.deepEqual([after.records, after.bases, after.a, after.c, after.g, after.t, after.other, after.lowercase], [before.records, before.bases, before.a, before.c, before.g, before.t, before.other, before.lowercase]);
  assert.deepEqual(after.lineEndings, { lf: e.plain60.split('\n').length - 1, crlf: 0, cr: 0 });
});

test('the FASTA rewriter equals a plain rewrite on random files with random options, at every chunk size', () => {
  for (let seed = 1; seed <= 239; seed += 2) {
    const { data } = randomFile(seed, 'fasta');
    if (/\n>|\r>|^>/.test(latin(data).replace(/^\u00ef\u00bb\u00bf/, '')) === false) continue;
    const g = generator(seed * 31);
    const { records } = plainRecords(data);
    const names = records.map(record => record.header.replace(/[ \t]+$/, '').split(/[ \t]/)[0]);
    const options = {
      width: g.pick([0, 1, 3, 60, 1000]), uppercase: g.next() < 0.5,
      ids: g.next() < 0.4 ? [g.pick(names), g.pick(names), 'nobody'] : null,
      contains: g.next() < 0.4 ? g.pick(names).slice(0, 2) : '',
      min: g.next() < 0.3 ? g.whole(0, 60) : null, max: g.next() < 0.3 ? g.whole(60, 200) : null,
    };
    // Lines such as "A>..." are sequence lines with a ">" inside. The rewriter refuses those files.
    const refused = records.some(record => record.parts.some(part => /[>\x00-\x1f\x7f]/.test(part[1])));
    const make = () => T.createFastaRewriter({
      width: options.width, uppercase: options.uppercase, ids: options.ids, contains: options.contains,
      keepIndex: options.min !== null || options.max !== null ? byLength(data, options.min, options.max) : null,
    });
    if (refused) { assert.throws(() => through(make, data, 64), toolError(/sequence/)); continue; }
    const expected = plainRewrite(data, options);
    for (const size of CHUNKS) {
      const { text, end } = through(make, data, size);
      assert.equal(text, expected.out, 'seed ' + seed + ' chunk ' + size + ' ' + JSON.stringify(options));
      assert.deepEqual([end.records, end.written, end.letters], [expected.records, expected.written, expected.letters]);
    }
  }
});

test('the FASTA rewriter refuses input it cannot repair, with a reason', () => {
  const run = (text, options) => through(() => T.createFastaRewriter(options), new Uint8Array(Buffer.from(text, 'latin1')), 5);
  assert.throws(() => run('@r\nACGT\n+\nIIII\n'), toolError(/^This looks like a FASTQ file\. Clean-up and filtering work on FASTA\. Convert it to FASTA first\.$/));
  assert.throws(() => run('ACGT\n>a\nAC\n'), toolError(/^This is not a FASTA file\. The first record must start with ">"\.$/));
  assert.throws(() => run(''), toolError(/^The file has no FASTA records\.$/));
  assert.throws(() => run('>a\nAC>b\nGG\n'), toolError(/^Line 2 has ">" inside a sequence line\. A header must start its own line\.$/));
  assert.throws(() => run('>a\nAC\u0000GT\n'), toolError(/^Line 2 has a control character \(code 0\) in the sequence/));
  assert.throws(() => run('>skipped\nAC\u0007GT\n', { ids: ['other'] }), toolError(/control character/), 'records that are filtered out are checked too');
  assert.throws(() => run('>a\nAC\n', { width: 1001 }), toolError(/Line width/));
  assert.throws(() => run('\u00ff\u00fe>\u0000a\u0000'), toolError(/UTF-16/));
  // Protein and unusual letters are copied: the clean-up does not judge the alphabet.
  assert.equal(run('\u00ef\u00bb\u00bf>p one \t\r\nMKV LE*\r\n\r\nxz-\r\n>empty\r\n>last', { width: 4 }).text, '>p one\nMKVL\nE*xz\n-\n>empty\n>last\n');
  // Identifiers are compared as bytes, so other scripts work, and matching is exact.
  const named = run('>\u00ce\u00b1-1 alpha\nAC\n>a-1\nGG\n>A-1\nTT\n', { ids: T.parseIdList('\u03b1-1\n>A-1 a-10') });
  assert.equal(named.text, '>\u00ce\u00b1-1 alpha\nAC\n>A-1\nTT\n');
  assert.deepEqual([named.end.idsFound, named.end.idsMissing], [2, ['a-10']]);
  assert.deepEqual(T.parseIdList('  b a\tb\r\n>c \n'), ['b', 'a', 'c']);
  const long = 'x'.repeat(T.TOOL_LIMITS.idBytes + 1);
  assert.equal(run('>' + long + '\nAC\n>' + long.slice(1) + '\nGG\n', { contains: 'x' }).end.written, 1, 'identifiers over the stated limit are never matched');
});

// ----------------------------------------------------- oligos and GC windows --
test('molecular weight and nearest-neighbour Tm match Biopython', () => {
  let selfComplementary = 0;
  for (const o of ref.oligos) {
    const weight = T.molecularWeight(o.seq), tm = T.meltingTemperature(o.seq);
    assert.ok(Math.abs(weight.weight - o.mw) < 1e-6, o.seq + ' weight ' + weight.weight + ' vs ' + o.mw);
    assert.ok(Math.abs(tm.tm - o.tm) < 1e-9, o.seq + ' Tm ' + tm.tm + ' vs ' + o.tm);
    assert.equal(tm.selfComplementary, o.selfcomp);
    selfComplementary += o.selfcomp ? 1 : 0;
  }
  assert.ok(ref.oligos.length >= 80 && selfComplementary >= 5);
  assert.ok(ref.weights.filter(w => w.seq.includes('T')).length >= 4);
  for (const w of ref.weights) {
    assert.ok(Math.abs(T.molecularWeight(w.seq).weight - w.dna) < 1e-6 * w.seq.length);
    // A sequence without T or U is weighed as DNA, so RNA is compared only where a U says so.
    if (!w.seq.includes('T')) continue;
    const rna = T.molecularWeight(w.seq.replaceAll('T', 'U'));
    assert.ok(Math.abs(rna.weight - w.rna) < 1e-6 * w.seq.length);
    assert.equal(rna.type, 'RNA');
  }
  assert.deepEqual(T.TM_CONDITIONS, { oligoNanomolar: 25, complementNanomolar: 25, sodiumMillimolar: 50, gasConstant: 1.987 });
  assert.ok(Math.abs(T.PHOSPHATE - (1.00794 + 30.973762 + 3 * 15.9994)) < 1e-4, 'the 5-prime phosphate difference is HPO3');
  assert.throws(() => T.molecularWeight('ACGN'), toolError(/^Molecular weight needs A, C, G and T only\. "N" at position 4 is an ambiguity code\.$/));
  assert.throws(() => T.meltingTemperature('ACGTACG'), toolError(/calculated for 8 to 60 letters\. This sequence has 7\./));
  assert.throws(() => T.meltingTemperature('A'.repeat(61)), toolError(/8 to 60 letters/));
  assert.throws(() => T.meltingTemperature('ACGUACGUAC'), toolError(/uses DNA parameters/));
  assert.throws(() => T.meltingTemperature('ACGTACGTRC'), toolError(/"R" at position 9 is an ambiguity code/));
});

test('GC and GC skew in windows match Biopython', () => {
  for (const e of ref.windows) {
    const found = T.gcWindows(ref.windowSeq, { window: e.window, step: e.step });
    assert.equal(found.rows.length, e.rows.length, e.window + '/' + e.step);
    for (const [i, [start, end, gc, skew]] of e.rows.entries()) {
      const row = found.rows[i];
      assert.deepEqual([row.start, row.end], [start, end]);
      for (const [mine, theirs] of [[row.gc, gc], [row.skew, skew]]) {
        if (theirs === null) assert.equal(mine, null); else assert.ok(Math.abs(mine - theirs) < 1e-12);
      }
      // Bio.SeqUtils.GC_skew gives 0 where no G or C is present. Here that window has no skew.
      if (e.biopythonSkew) assert.ok(row.skew === null ? e.biopythonSkew[i] === 0 : Math.abs(row.skew - e.biopythonSkew[i]) < 1e-12);
    }
    if (e.biopythonSkew) assert.equal(e.biopythonSkew.length, found.rows.length);
  }
  assert.ok(ref.windows.some(e => e.rows.some(row => row[2] === null)), 'a window without A, C, G or T is covered');
  assert.deepEqual(T.gcWindows('GGCCA', { window: 2, step: 2 }).rows.map(row => [row.start, row.end, row.gc, row.skew]), [[1, 2, 1, 1], [3, 4, 1, -1], [5, 5, 0, null]]);
  assert.deepEqual(T.gcWindows('GGCU', { window: 3, step: 1 }).rows.map(row => [row.start, row.end]), [[1, 3], [2, 4]]);
  assert.throws(() => T.gcWindows('ACGT', { window: 0 }), toolError(/^Window size must be a whole number, 1 or more\.$/));
  assert.throws(() => T.gcWindows('ACGT', { window: 2, step: 1.5 }), toolError(/^Step must be a whole number, 1 or more\.$/));
  assert.throws(() => T.gcWindows('A'.repeat(T.TOOL_LIMITS.windowsListed + 5), { window: 5, step: 1 }), toolError(/^This gives 100,001 windows\. The limit is 100,000\. Use a larger step\.$/));
});
