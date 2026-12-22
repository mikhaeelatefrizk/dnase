// Release 12 workbench: engine tests for the round 1 check findings (SCI-3 content check, visible
// format characters, differing notes, byte-offset wording) and for the new features (find on both
// strands, interval tools, BED and GFF3, record totals). Expected coordinates are worked out here
// with plain string code that shares nothing with the site. No network, no DOM.
// The page tests of the same features are in workbench-fixes.test.mjs.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { distURL, siteText } from './site.mjs';

const dist = distURL;
const F = await import(new URL('core/fasta.js', dist));
const W = await import(new URL('core/workspace.js', dist));
const T = await import(new URL('core/seqtools.js', dist));
const D = await import(new URL('device-draft.js', dist));
const read = siteText;
const blobOf = text => new Blob([text]);
const index = text => F.indexFasta(blobOf(text));

function generator(seed) {
  let state = seed >>> 0;
  const next = () => { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return state / 2 ** 32; };
  const int = (low, high) => low + Math.floor(next() * (high - low + 1));
  return { next, int, pick: text => text[int(0, text.length - 1)] };
}

// What each IUPAC letter stands for, written out by hand.
const MEANS = { A: 'A', C: 'C', G: 'G', T: 'T', R: 'AG', Y: 'CT', S: 'CG', W: 'AT', K: 'GT', M: 'AC', B: 'CGT', D: 'AGT', H: 'ACT', V: 'ACG', N: 'ACGT' };
const PAIR = { A: 'T', C: 'G', G: 'C', T: 'A', R: 'Y', Y: 'R', S: 'S', W: 'W', K: 'M', M: 'K', B: 'V', D: 'H', H: 'D', V: 'B', N: 'N' };
const rc = text => [...text].reverse().map(c => PAIR[c]).join('');
const fits = (letter, motifLetter) => [...MEANS[letter]].every(base => MEANS[motifLetter].includes(base));
// Every hit of a motif on both strands, by trying every position. 1-based inclusive, forward coordinates.
function bruteHits(sequence, motif) {
  const reverse = rc(motif), palindrome = reverse === motif, hits = [];
  for (let i = 0; i + motif.length <= sequence.length; i += 1) {
    const window = sequence.slice(i, i + motif.length);
    const at = pattern => [...window].every((letter, j) => fits(letter, pattern[j]));
    if (at(motif)) hits.push({ start: i + 1, end: i + motif.length, strand: palindrome ? '±' : '+' });
    if (!palindrome && at(reverse)) hits.push({ start: i + 1, end: i + motif.length, strand: '-' });
  }
  return hits;
}
const wrapped = (sequence, width, eol = '\n') => sequence.replace(new RegExp(`.{${width}}`, 'g'), '$&' + eol);

// ------------------------------------------------------------------ round 1 check findings --
test('SCI-3: a Blob of the same size with other content is refused when the change is at an end or at a checkpoint', async () => {
  // The audit scenario: same size, other bases. The whole file lies inside the hashed ends.
  const [record] = (await index('>a\nACGT\n')).records;
  await assert.rejects(F.readRange(blobOf('>a\nTTTT\n'), record, 1, 4), /content differs from the indexed file/);
  await assert.rejects(F.readRange(blobOf('>b\nACGT\n'), record, 1, 4), /content differs from the indexed file/);
  assert.equal(await F.readRange(blobOf('>a\nACGT\n'), record, 1, 4), 'ACGT');

  // A 60,000-base record: the ends are hashed, the middle is not.
  const sequence = 'ACGT'.repeat(15000), text = '>big\n' + sequence + '\n';
  const [big] = (await index(text)).records;
  const swap = at => text.slice(0, at) + (text[at] === 'A' ? 'C' : 'A') + text.slice(at + 1);
  const header = 5;
  await assert.rejects(F.readRange(blobOf(swap(header + 10)), big, 30000, 30010), /content differs/, 'first 4,096 bytes');
  await assert.rejects(F.readRange(blobOf(swap(text.length - 20)), big, 30000, 30010), /content differs/, 'last 4,096 bytes');
  // Base 28,673 is a checkpoint (1 + 7 × 4,096). A read that starts there sees the change.
  await assert.rejects(F.readRange(blobOf(swap(header + 28672)), big, 30000, 30010), /content differs/, 'the checkpoint base');
  await assert.rejects(F.intervalText(blobOf(swap(header + 28672)), big, 28673, 28700), /content differs/);
  await assert.rejects(F.searchRecord(blobOf(swap(header + 100)), big, 'ACGT'), /content differs/);

  // Round 3: the old limit is gone. A same-size change in the middle, away from the ends and from the
  // starting checkpoint, is refused as well, because the whole block is compared with its SHA-256.
  const changed = swap(header + 30004);
  await assert.rejects(F.readRange(blobOf(changed), big, 30001, 30008), /content differs from the indexed file/);
  await assert.rejects(F.readRange(blobOf(changed), big, 1, 8), /content differs/, 'any read of the changed block');
  const notes = read('core/format.md');
  assert.match(notes, /The SHA-256 of each block is compared with the value kept at index time before any byte of that block is used\./);
  assert.equal(/Such a change is read without an error/.test(notes), false);
});

test('format.md: every listed rejection carries a byte offset, and the three whole-file problems do not', async () => {
  const offset = / \(byte offset \d+\)$/;
  const listed = ['>a\nAC-GT\n', '>a\nACUG\n', '>a\nAC GT\n', '>a\n ACGT\n', '>a\nAC>b\n', '>a\nAC\n>a\nGT\n', '>é\nAC\n', '>\nAC\n',
    '>a\n\n>b\nAC\n', '>a\nAC\n>b\n', '>a\nAC\rGT\n', '>a\nAC\r', '\uFEFF>a\nAC\n', '>a x\u202Ey\nAC\n', ';comment\n>a\nAC\n', 'ACGT\n'];
  for (const text of listed) {
    await assert.rejects(index(text), error => { assert.match(error.message, offset, JSON.stringify(text)); return true; });
  }
  await assert.rejects(F.indexFasta(new Blob([new Uint8Array([62, 97, 32, 0xff, 10, 65, 10])])), offset);
  // An empty record points at its own header line.
  await assert.rejects(index('>a\nAC\n>b\n\n>c\nG\n'), /Record 2 has an empty sequence \(byte offset 6\)$/);
  for (const [text, message] of [['', /^FASTA input is empty$/], ['\n \n', /^FASTA input contains no records$/]]) {
    await assert.rejects(index(text), error => { assert.match(error.message, message); assert.equal(offset.test(error.message), false); return true; });
  }
  const notes = read('core/format.md');
  assert.equal(notes.includes('Rejected, each with the byte offset of the problem'), false);
  assert.match(notes, /Each problem in this list is reported with a byte offset\./);
  assert.match(notes, /Three problems concern the whole file and are reported without an offset: an empty file, a file with no record in it[^.]*, and a file over the size limit\./);
});

const two = [{ id: 'r1', length: 50 }, { id: 'r2', length: 9 }];
test('hasVisibleText: format characters that draw a glyph make a visible label', () => {
  const h = new W.History([], two);
  for (const label of ['\u0600', '\u0601\u0602', '\u06DD', '\u070F', '\u08E2', '\u{110BD}', '\u200B\u0600']) {
    assert.equal(W.hasVisibleText(label), true, JSON.stringify(label));
    h.add({ id: 'n' + h.items.length, recordId: 'r1', start: 1, end: 2, label });
  }
  assert.equal(h.items.length, 7);
  // Still refused: format characters that draw nothing.
  for (const label of ['\u200B', '\uFEFF\u00AD', '\u2060\u200D', '\u061C', '\u{E0001}']) {
    assert.equal(W.hasVisibleText(label), false, JSON.stringify(label));
  }
});

test('attachNotes: a note whose id is open with other content is returned as different, not counted as skipped', async () => {
  const text = '>r1\n' + 'ACGT'.repeat(12) + 'AC\n>r2\nGGCCGGCCA\n';
  const result = await index(text);
  const open = { id: 'n1', recordId: 'r1', start: 5, end: 20, label: 'renamed after export' };
  const stored = { ...open, label: 'promoter' };
  const moved = { id: 'n2', recordId: 'r1', start: 1, end: 9, label: 'x' };
  const same = { id: 'n3', recordId: 'r2', start: 1, end: 9, label: 'same' };
  const fresh = { id: 'n4', recordId: 'r2', start: 2, end: 3, label: 'new', strand: '-' };
  const notes = W.readNotes(W.packNotes({ filename: 's.fasta', sha256: result.sha256, sourceBytes: text.length, annotations: [stored, moved, same, fresh] }));
  const history = new W.History([open, { ...moved, start: 2 }, same], result.records);
  const outcome = W.attachNotes(history, notes, result, text.length);
  assert.equal(outcome.added, 1);
  assert.equal(outcome.skipped, 1, 'only the identical note is "already here"');
  assert.deepEqual(outcome.different.map(d => [d.id, d.file.label, d.open.label, d.file.start, d.open.start]),
    [['n1', 'promoter', 'renamed after export', 5, 5], ['n2', 'x', 'x', 1, 2]]);
  assert.deepEqual(history.items.map(a => a.label), ['renamed after export', 'x', 'same', 'new'], 'open versions are kept');
  assert.equal(history.items[3].strand, '-');
  assert.match(read('core/workspace-format.md'), /When they differ it is returned in `different` with both versions, the open one is kept/);
});

// ------------------------------------------------------------------------------ strand --
test('strand: optional on an annotation, kept by workspace, notes, report and draft, and absent when not stated', async () => {
  const text = '>r1\n' + 'ACGT'.repeat(12) + 'AC\n>r2\nGGCCGGCCA\n';
  const result = await index(text);
  const plain = { id: 'a', recordId: 'r1', start: 1, end: 50, label: 'no strand' };
  const minus = { id: 'b', recordId: 'r2', start: 9, end: 9, label: 'minus', strand: '-' };
  const history = new W.History([], result.records);
  history.add(plain); history.add({ ...minus }); history.add({ id: 'c', recordId: 'r1', start: 2, end: 3, label: 'plus', strand: '+' });
  assert.deepEqual(history.items.map(a => Object.keys(a).join()), ['id,recordId,start,end,label', 'id,recordId,start,end,label,strand', 'id,recordId,start,end,label,strand']);
  for (const strand of ['.', '±', '', null, 1, '+-']) {
    assert.throws(() => history.add({ ...plain, id: 'bad', strand }), /strand must be "\+" or "-"/, JSON.stringify(strand));
  }
  const packed = W.packWorkspace(blobOf(text), { filename: 's.fasta', sha256: result.sha256, annotations: history.items });
  const unpacked = await W.unpackWorkspace(packed);
  assert.equal(unpacked.metadataIntegrity, 'verified');
  assert.deepEqual(unpacked.annotations.map(a => a.strand), [undefined, '-', '+']);
  assert.deepEqual(W.validateRestore(unpacked, result).items, history.items);
  // Without a strand the stored metadata has exactly the 0.2.0 keys.
  const header = new Uint8Array(await W.packWorkspace(blobOf(text), { filename: 's.fasta', sha256: result.sha256, annotations: [plain] }).arrayBuffer());
  const length = new DataView(header.buffer).getUint32(8, false);
  const metadata = JSON.parse(new TextDecoder().decode(header.subarray(12, 12 + length)));
  assert.deepEqual(Object.keys(metadata.annotations[0]), ['id', 'recordId', 'start', 'end', 'label']);
  const report = W.makeReport({ filename: 's.fasta', ...result, sourceBytes: text.length }, history.items);
  assert.equal(report.annotations[1].strand, '-');
  assert.equal(W.verifyReportIntegrity(JSON.parse(JSON.stringify(report))), 'verified');
  // The revision tells a stranded annotation from an unstranded one.
  const revision = annotations => W.workspaceRevision({ filename: 's.fasta', sha256: result.sha256, sourceBytes: text.length, annotations });
  assert.notEqual(revision([minus]), revision([{ ...minus, strand: undefined }]));
  // Device draft.
  const draft = D.readDraft(D.makeDraft({ index: result, items: history.items, current: 0, example: false, label: '', range: [1, 4] }));
  assert.deepEqual(D.recoverNotes(draft, result), history.items.map(a => ({ ...a })));
  assert.throws(() => D.readDraft(JSON.stringify({ ...draft, notes: [{ ...draft.notes[0], strand: '?' }] })), /cannot be read/);
});

// -------------------------------------------------------------------------------- find --
test('GAP-3: search hits equal a position-by-position check on both strands, with IUPAC codes on both sides', async () => {
  const random = generator(31);
  for (let round = 0; round < 40; round += 1) {
    const alphabet = round % 4 === 0 ? 'ACGTRYSWKMBDHVN' : round % 4 === 1 ? 'ACGTN' : 'ACGT';
    const sequence = Array.from({ length: random.int(1, 400) }, () => random.pick(alphabet)).join('');
    const other = Array.from({ length: random.int(1, 30) }, () => random.pick('ACGT')).join('');
    const eol = round % 2 ? '\r\n' : '\n';
    const text = `>before${eol}${other}${eol}>target some text${eol}${wrapped(sequence, random.int(1, 70), eol)}${eol}${eol}>after${eol}${other}${eol}`;
    const blob = blobOf(text), { records } = await F.indexFasta(blob);
    const motif = Array.from({ length: random.int(1, 6) }, () => random.pick(round % 3 ? 'ACGT' : 'ACGTRYSWKMBDHVN')).join('');
    const found = await F.searchRecord(blob, records[1], motif);
    const expected = bruteHits(sequence, motif);
    assert.deepEqual(found.hits, expected, `${motif} in ${sequence}`);
    assert.equal(found.total, expected.length);
    assert.equal(found.palindrome, rc(motif) === motif);
    assert.equal(found.recordLength, sequence.length);
    // The tested engine in seqtools.js gives the same list for a pasted sequence.
    assert.deepEqual(T.findMotif(sequence, motif).hits, expected);
    // Every hit really is the motif, read from the file at the reported coordinates.
    for (const hit of expected.slice(0, 5)) {
      const window = await F.readRange(blob, records[1], hit.start, hit.end);
      const pattern = hit.strand === '-' ? rc(motif) : motif;
      assert.ok([...window].every((letter, j) => fits(letter, pattern[j])), `${window} at ${hit.start}`);
    }
  }
});

test('GAP-3: first base, last base, strand and record boundaries are exact', async () => {
  //            1234567890123456
  const seq = 'GGTCTCAAAAGAGACC';
  const text = `>x\nAAGGTC\n>r\n${seq.slice(0, 7)}\n${seq.slice(7)}\n>y\nTCAAGAGACC\n`;
  const blob = blobOf(text), { records } = await F.indexFasta(blob);
  const found = await F.searchRecord(blob, records[1], 'GGTCTC');
  assert.deepEqual(found.hits, [{ start: 1, end: 6, strand: '+' }, { start: 11, end: 16, strand: '-' }]);
  assert.equal(seq.slice(0, 6), 'GGTCTC');
  assert.equal(rc(seq.slice(10, 16)), 'GGTCTC');
  // The same site named by its reverse complement swaps the strands and keeps the coordinates.
  assert.deepEqual((await F.searchRecord(blob, records[1], 'GAGACC')).hits, [{ start: 1, end: 6, strand: '-' }, { start: 11, end: 16, strand: '+' }]);
  // "GGTC" ends record x and "TC" starts record y: a hit must not be assembled across records.
  assert.equal((await F.searchRecord(blob, records[0], 'GGTCTC')).total, 0);
  assert.deepEqual((await F.searchRecord(blob, records[0], 'GGTC')).hits, [{ start: 3, end: 6, strand: '+' }]);
  // One-letter motif: G on the forward strand, and C, which is G on the reverse strand. First and last base included.
  assert.deepEqual((await F.searchRecord(blob, records[1], 'G')).hits.map(h => h.start + h.strand), ['1+', '2+', '4-', '6-', '11+', '13+', '15-', '16-']);
  // Overlapping hits are all counted. A palindrome is reported once per site.
  const runs = blobOf('>p\nAAAAA\n>q\nGAATTCGAATTC\n'), second = await F.indexFasta(runs);
  assert.deepEqual((await F.searchRecord(runs, second.records[0], 'AA')).hits.map(h => h.start), [1, 2, 3, 4]);
  assert.deepEqual((await F.searchRecord(runs, second.records[1], 'GAATTC')).hits, [{ start: 1, end: 6, strand: '±' }, { start: 7, end: 12, strand: '±' }]);
  // N in the sequence matches only N in the motif. A motif longer than the record has no hit.
  const ambiguous = blobOf('>n\nACNGT\n'), third = await F.indexFasta(ambiguous);
  assert.equal((await F.searchRecord(ambiguous, third.records[0], 'ACAGT')).total, 0);
  assert.deepEqual((await F.searchRecord(ambiguous, third.records[0], 'acngt')).hits, [{ start: 1, end: 5, strand: '±' }]);
  assert.equal((await F.searchRecord(ambiguous, third.records[0], 'ACNGTA')).total, 0);
  await assert.rejects(F.searchRecord(ambiguous, third.records[0], 'AC-GT'), /"-" is not a nucleotide code/);
  await assert.rejects(F.searchRecord(ambiguous, third.records[0], ''), /Enter a motif/);
  await assert.rejects(F.searchRecord(ambiguous, third.records[0], 'A'.repeat(33)), /limited to 32 letters/);
});

test('GAP-3: a record larger than one read is searched in pieces, with hits across the 1 MiB boundary', async () => {
  // 2,600,000 bases of A, wrapped at 61 with CRLF, with sites planted around the first and second chunk boundary.
  const length = 2_600_000, letters = new Uint8Array(length).fill(65);
  const plant = (at, word) => { for (let i = 0; i < word.length; i += 1) letters[at - 1 + i] = word.charCodeAt(i); };
  // With 61 bases and CRLF per line, file byte 1,048,576 falls near base 1,015,290 and byte 2,097,152 near base 2,030,570.
  const sites = [[1, 'GGTCTC', '+'], [777_777, 'GAGACC', '-'], [length - 5, 'GGTCTC', '+']];
  for (let at = 1_015_270; at < 1_015_310; at += 8) sites.push([at, 'GGTCTC', '+']);
  for (let at = 2_030_550; at < 2_030_590; at += 8) sites.push([at, 'GAGACC', '-']);
  for (const [at, word] of sites) plant(at, word);
  const sequence = new TextDecoder().decode(letters);
  const text = '>lead\nACGT\n>big\r\n' + wrapped(sequence, 61, '\r\n') + '\r\n>tail\nGGTCTC\n';
  const blob = blobOf(text), { records } = await F.indexFasta(blob);
  assert.equal(records[1].length, length);
  // The boundaries really are inside the planted runs.
  const baseAtByte = byte => text.slice(text.indexOf('>big') + 6, byte).replace(/[\r\n]/g, '').length;
  assert.ok(baseAtByte(1_048_576) > 1_015_270 && baseAtByte(1_048_576) < 1_015_310, String(baseAtByte(1_048_576)));
  assert.ok(baseAtByte(2_097_152) > 2_030_550 && baseAtByte(2_097_152) < 2_030_590, String(baseAtByte(2_097_152)));
  const seen = [];
  const slices = [];
  const counting = { size: blob.size, slice: (a, b) => { slices.push(b - a); return blob.slice(a, b); }, arrayBuffer: () => blob.arrayBuffer() };
  const found = await F.searchRecord(counting, records[1], 'GGTCTC', { onProgress: fraction => { seen.push(fraction); } });
  const expected = sites.map(([start, , strand]) => ({ start, end: start + 5, strand })).sort((a, b) => a.start - b.start);
  assert.deepEqual(found.hits, expected);
  assert.equal(found.total, 13);
  assert.ok(Math.max(...slices) <= 1024 * 1024, 'no read is larger than 1 MiB, so the file is never held whole');
  assert.ok(slices.length >= 3 && seen.length >= 3 && seen.at(-1) === 1);
  // The hit list is capped, the count is not.
  const capped = await F.searchRecord(blob, records[1], 'A', { maxHits: 7 });
  assert.equal(capped.hits.length, 7);
  const letterCount = letter => sequence.split(letter).length - 1;
  assert.equal(capped.total, letterCount('A') + letterCount('T'), 'A on the forward strand, plus T, which is A on the reverse strand');
  assert.equal(F.FASTA_LIMITS.searchHitsListed, 10000);
  // Cancelling stops between pieces.
  let pieces = 0;
  await assert.rejects(F.searchRecord(blob, records[1], 'GGTCTC', { stopped: () => ++pieces > 1 }), /Search cancelled\./);
});

// --------------------------------------------------------------------- interval tools --
test('GAP-4: interval text, FASTA and reverse complement match a plain slice, at the first and last base', async () => {
  const random = generator(7);
  const sequence = Array.from({ length: 9000 }, () => random.pick('ACGTACGTACGTRYN')).join('');
  const text = '>lead\nAC\n>rec.1 a description\n' + wrapped(sequence, 80) + '\n';
  const blob = blobOf(text), { records } = await F.indexFasta(blob), record = records[1];
  for (const [start, end] of [[1, 1], [1, 9000], [9000, 9000], [4096, 4097], [4097, 8193], [2, 8999], ...Array.from({ length: 20 }, () => { const a = random.int(1, 9000); return [a, random.int(a, 9000)]; })]) {
    assert.equal(await F.intervalText(blob, record, start, end), sequence.slice(start - 1, end), `${start}-${end}`);
  }
  assert.equal(F.intervalHeader('rec.1', 5, 10), 'rec.1:5-10 bases 5 to 10 of rec.1, 1-based inclusive, 6 bases');
  assert.equal(F.intervalHeader('rec.1', 5, 10, true), 'rec.1:5-10/rc reverse complement of bases 5 to 10 of rec.1, 1-based inclusive, 6 bases');
  const forward = sequence.slice(99, 250);
  const fasta = F.intervalFasta('rec.1', 100, 250, forward, true).split('\n');
  assert.equal(fasta[0], '>rec.1:100-250/rc reverse complement of bases 100 to 250 of rec.1, 1-based inclusive, 151 bases');
  assert.equal(fasta.slice(1).join(''), rc(forward));
  assert.deepEqual(fasta.slice(1).map(line => line.length), [60, 60, 31, 0]);
  assert.equal(rc(rc(forward)), forward);
  assert.throws(() => F.intervalFasta('rec.1', 1, 5, 'ACG'), /does not match the interval/);
  await assert.rejects(F.intervalText(blob, record, 0, 5), /1-based inclusive/);
  await assert.rejects(F.intervalText(blob, record, 5, 4), /1-based inclusive/);
  await assert.rejects(F.intervalText(blob, record, 1, 9001), /beyond record length 9000/);
  await assert.rejects(F.intervalText(blob, record, 1, 9000, { maxBases: 8999 }), /longer than the 8,999-base limit/);
  assert.equal(F.FASTA_LIMITS.intervalTextBases, 20_000_000);
});

test('GAP-8: interval counts and GC equal a direct count, for windows of any size', async () => {
  const random = generator(99);
  const sequence = Array.from({ length: 20000 }, () => random.pick('ACGTACGTACGTRYSWKMBDHVN')).join('');
  const blob = blobOf('>r\n' + wrapped(sequence, 77) + '\n'), [record] = (await F.indexFasta(blob)).records;
  for (const [start, end] of [[1, 1], [20000, 20000], [1, 20000], [4096, 4097], [501, 1000], [7, 12345]]) {
    const part = sequence.slice(start - 1, end), counts = {};
    for (const symbol of 'ACGTRYSWKMBDHVN') counts[symbol] = 0;
    for (const symbol of part) counts[symbol] += 1;
    const canonical = counts.A + counts.C + counts.G + counts.T;
    assert.deepEqual(await F.intervalCounts(blob, record, start, end), {
      start, end, length: part.length, counts, canonical, ambiguous: part.length - canonical,
      gcPercent: canonical ? (counts.G + counts.C) / canonical * 100 : null,
    }, `${start}-${end}`);
  }
  // The whole-record interval agrees with the index.
  const whole = await F.intervalCounts(blob, record, 1, 20000);
  assert.deepEqual(whole.counts, record.counts);
  assert.equal(whole.gcPercent, record.gcPercent);
  const none = blobOf('>n\nNNRY\n'), [ambiguous] = (await F.indexFasta(none)).records;
  assert.equal((await F.intervalCounts(none, ambiguous, 1, 4)).gcPercent, null);
});

test('worker session: search, interval and stop answer on the same channel as open and range', async () => {
  const sequence = 'GGTCTC' + 'A'.repeat(100) + 'GAGACC';
  const replies = [];
  const handle = F.fastaSession(message => replies.push(message));
  const ask = async data => { await handle(data); return replies.findLast(m => m.request === data.request); };
  assert.equal((await ask({ type: 'range', request: 1, recordIndex: 0, start: 1, end: 2 })).message, 'Invalid worker command.');
  await ask({ type: 'open', request: 2, source: blobOf('>r\n' + wrapped(sequence, 30) + '\n') });
  const search = await ask({ type: 'search', request: 3, recordIndex: 0, motif: 'ggtctc' });
  assert.equal(search.type, 'search');
  assert.deepEqual(search.result.hits, [{ start: 1, end: 6, strand: '+' }, { start: 107, end: 112, strand: '-' }]);
  assert.ok(replies.some(m => m.type === 'progress' && m.chunkBytes === 'search' && m.percent === 100));
  assert.equal((await ask({ type: 'interval', request: 4, recordIndex: 0, start: 1, end: 8, mode: 'text' })).result, 'GGTCTCAA');
  assert.equal((await ask({ type: 'interval', request: 5, recordIndex: 0, start: 1, end: 8, mode: 'text', reverse: true })).result, 'TTGAGACC');
  const fasta = await ask({ type: 'interval', request: 6, recordIndex: 0, start: 107, end: 112, mode: 'fasta', reverse: true });
  assert.equal(await fasta.result.text(), '>r:107-112/rc reverse complement of bases 107 to 112 of r, 1-based inclusive, 6 bases\nGGTCTC\n');
  assert.equal((await ask({ type: 'interval', request: 7, recordIndex: 0, start: 1, end: 112, mode: 'counts' })).result.counts.A, 102);
  assert.match((await ask({ type: 'interval', request: 8, recordIndex: 0, start: 1, end: 112, mode: 'text', maxBases: 100 })).message, /longer than the 100-base limit/);
  assert.equal((await ask({ type: 'search', request: 9, recordIndex: 4, motif: 'A' })).message, 'Unknown record.');
  assert.match((await ask({ type: 'search', request: 10, recordIndex: 0, motif: 'A!' })).message, /not a nucleotide code/);
  // "stop" ends the running search: its reply is an error, and the stop itself is acknowledged.
  const running = handle({ type: 'search', request: 11, recordIndex: 0, motif: 'A' });
  await handle({ type: 'stop', request: 12, what: 'search' });
  await running;
  assert.equal(replies.find(m => m.request === 11).message, 'Search cancelled.');
  assert.equal(replies.find(m => m.request === 12).result, true);
  assert.equal((await ask({ type: 'nonsense', request: 13, recordIndex: 0 })).message, 'Invalid worker command.');
});

// ------------------------------------------------------------------------ BED and GFF3 --
const featureRecords = [{ id: 'chr1', length: 1000 }, { id: 'scaffold;2=x%y,z', length: 77 }, { id: 'seq|3.1:a', length: 5 }];
const featureSet = [
  { id: 'f1', recordId: 'chr1', start: 1, end: 1, label: 'first base', strand: '+' },
  { id: 'f2', recordId: 'chr1', start: 1000, end: 1000, label: 'last base', strand: '-' },
  { id: 'f3', recordId: 'chr1', start: 1, end: 1000, label: 'whole record' },
  { id: 'f4', recordId: 'scaffold;2=x%y,z', start: 10, end: 77, label: 'odd; name=1, 50% & more', strand: '-' },
  { id: 'f5', recordId: 'seq|3.1:a', start: 2, end: 4, label: 'جين α' },
  { id: 'id;with=odd,chars', recordId: 'chr1', start: 250, end: 499, label: 'TATA box' },
];
const shape = a => ({ recordId: a.recordId, start: a.start, end: a.end, label: a.label, ...(a.strand ? { strand: a.strand } : {}) });
const counter = () => { let n = 0; return () => 'new-' + (n += 1); };

test('GAP-6: BED is 0-based half-open: start loses 1, end stays, at the first and last base', () => {
  const bed = W.toBed(featureSet);
  const rows = bed.split('\n').slice(0, -1).map(line => line.split('\t'));
  assert.equal(bed.endsWith('\n'), true);
  assert.deepEqual(rows, [
    ['chr1', '0', '1', 'first base', '0', '+'],
    ['chr1', '999', '1000', 'last base', '0', '-'],
    ['chr1', '0', '1000', 'whole record', '0', '.'],
    ['scaffold;2=x%y,z', '9', '77', 'odd; name=1, 50% & more', '0', '-'],
    ['seq|3.1:a', '1', '4', 'جين α', '0', '.'],
    ['chr1', '249', '499', 'TATA box', '0', '.'],
  ]);
  // BED length is end − start, and equals the inclusive length end − start + 1 of the annotation.
  for (const [i, row] of rows.entries()) assert.equal(Number(row[2]) - Number(row[1]), featureSet[i].end - featureSet[i].start + 1);
  const back = W.parseFeatures(bed, { format: 'bed', records: featureRecords, newId: counter() });
  assert.deepEqual(back.skipped, []);
  assert.equal(back.features, 6);
  assert.deepEqual(back.annotations.map(shape), featureSet.map(shape), 'BED round trip');
  assert.deepEqual(back.annotations.map(a => a.id), ['new-1', 'new-2', 'new-3', 'new-4', 'new-5', 'new-6']);
});

test('GAP-6: GFF3 is 1-based inclusive, has the version line, and percent-encodes what the format reserves', () => {
  const gff = W.toGff3(featureSet, featureRecords);
  const lines = gff.split('\n');
  assert.deepEqual(lines.slice(0, 4), ['##gff-version 3', '##sequence-region chr1 1 1000', '##sequence-region scaffold%3B2%3Dx%25y%2Cz 1 77', '##sequence-region seq|3.1:a 1 5']);
  assert.deepEqual(lines.slice(4, -1).map(line => line.split('\t')), [
    ['chr1', 'DNAse', 'sequence_feature', '1', '1', '.', '+', '.', 'ID=f1;Name=first base'],
    ['chr1', 'DNAse', 'sequence_feature', '1000', '1000', '.', '-', '.', 'ID=f2;Name=last base'],
    ['chr1', 'DNAse', 'sequence_feature', '1', '1000', '.', '.', '.', 'ID=f3;Name=whole record'],
    ['scaffold%3B2%3Dx%25y%2Cz', 'DNAse', 'sequence_feature', '10', '77', '.', '-', '.', 'ID=f4;Name=odd%3B name%3D1%2C 50%25 %26 more'],
    ['seq|3.1:a', 'DNAse', 'sequence_feature', '2', '4', '.', '.', '.', 'ID=f5;Name=جين α'],
    ['chr1', 'DNAse', 'sequence_feature', '250', '499', '.', '.', '.', 'ID=id%3Bwith%3Dodd%2Cchars;Name=TATA box'],
  ]);
  assert.equal(lines.at(-1), '');
  // Every feature line has nine columns, and no attribute holds a raw reserved character.
  for (const line of lines.slice(4, -1)) {
    const columns = line.split('\t');
    assert.equal(columns.length, 9);
    for (const part of columns[8].split(';')) assert.match(part, /^[A-Za-z]+=[^;=&,\t]+$/u);
    assert.match(columns[0], /^(?:[a-zA-Z0-9.:^*$@!+_?|-]|%[0-9A-F]{2})+$/);
  }
  const back = W.parseFeatures(gff, { format: 'gff3', records: featureRecords, newId: counter() });
  assert.deepEqual(back.skipped, []);
  assert.deepEqual(back.annotations.map(shape), featureSet.map(shape), 'GFF3 round trip');
  // BED and GFF3 of the same annotations differ by exactly 1 in the start column and by 0 in the end column.
  const bedRows = W.toBed(featureSet).split('\n').slice(0, -1).map(line => line.split('\t'));
  for (const [i, line] of lines.slice(4, -1).entries()) {
    const columns = line.split('\t');
    assert.equal(Number(columns[3]) - Number(bedRows[i][1]), 1);
    assert.equal(columns[4], bedRows[i][2]);
  }
});

test('GAP-6: files written by other tools are read with the same coordinate rules', () => {
  // A BED line as UCSC documents it: chr1 with chromStart 0 and chromEnd 100 covers bases 1 to 100.
  const bed = 'browser position chr1:1-100\ntrack name="x"\n#c\nchr1 0 100\nchr1\t999\t1000\t.\t500\t-\tmore\tcolumns\n\nseq|3.1:a\t4\t5\tend\t0\t.\n';
  const read = W.parseFeatures(bed, { format: 'bed', records: featureRecords, newId: counter() });
  assert.deepEqual(read.annotations.map(shape), [
    { recordId: 'chr1', start: 1, end: 100, label: 'BED line 4' },
    { recordId: 'chr1', start: 1000, end: 1000, label: 'BED line 5', strand: '-' },
    { recordId: 'seq|3.1:a', start: 5, end: 5, label: 'end' },
  ]);
  const gff = ['\uFEFF##gff-version 3.1.26', '##sequence-region chr1 1 1000', '# note', 'chr1\tensembl\tgene\t1\t1000\t.\t+\t.\tID=gene1;Name=EDEN;Note=x',
    'chr1\t.\tmRNA\t1000\t1000\t0.5\t-\t.\tID=m%201;Parent=gene1', 'chr1\t.\texon\t5\t9\t.\t?\t0\tParent=m1', '###', 'seq%7C3.1%3Aa\t.\tregion\t1\t5\t.\t.\t.\tName=%D8%AC', '##FASTA', '>chr1', 'chr1\t.\tx\t1\t2\t.\t+\t.\tID=never'].join('\r\n');
  const parsed = W.parseFeatures(gff, { format: 'gff3', records: featureRecords, newId: counter() });
  assert.deepEqual(parsed.skipped, []);
  assert.deepEqual(parsed.annotations.map(shape), [
    { recordId: 'chr1', start: 1, end: 1000, label: 'EDEN', strand: '+' },
    { recordId: 'chr1', start: 1000, end: 1000, label: 'm 1', strand: '-' },
    { recordId: 'chr1', start: 5, end: 9, label: 'exon' },
    { recordId: 'seq|3.1:a', start: 1, end: 5, label: 'ج' },
  ]);
});

test('GAP-6: import refuses each bad line with its number and reason, and changes nothing else', () => {
  const existing = [{ id: 'e1', recordId: 'chr1', start: 5, end: 9, label: 'here', strand: '+' }];
  const bed = ['chr1\t1000\t1001\tone past the end', 'chr1\t999\t1001\ttoo long', 'chr9\t0\t5\tunknown', 'chr1\t7\t7\tempty', 'chr1\t9\t5\tbackwards',
    'chr1\t-1\t5\tnegative', 'chr1\t1.5\t5\tdecimal', 'chr1\t0', 'chr1\t4\t9\there\t0\t+', 'chr1\t4\t9\there\t0\t-', 'chr1\t0\t5\t' + 'é'.repeat(81),
    'chr1\t0\t5\t\u200B', 'chr1\t0\t5\tname\t0\tplus', 'chr1\t10\t20\ttwice', 'chr1\t10\t20\ttwice'].join('\n');
  const parsed = W.parseFeatures(bed, { format: 'bed', records: featureRecords, existing, newId: counter() });
  assert.deepEqual(parsed.annotations.map(shape), [{ recordId: 'chr1', start: 5, end: 9, label: 'here', strand: '-' }, { recordId: 'chr1', start: 11, end: 20, label: 'twice' }]);
  assert.equal(parsed.features, 15);
  assert.deepEqual(parsed.skipped, [
    { line: 1, reason: 'the end is past the last base of record chr1 (1000 bases)' },
    { line: 2, reason: 'the end is past the last base of record chr1 (1000 bases)' },
    { line: 3, reason: 'record “chr9” is not in the open file' },
    { line: 4, reason: 'the feature has no bases, because BED end is not above BED start' },
    { line: 5, reason: 'the feature has no bases, because BED end is not above BED start' },
    { line: 6, reason: 'start or end is not a whole number' },
    { line: 7, reason: 'start or end is not a whole number' },
    { line: 8, reason: 'fewer than 3 columns' },
    { line: 9, reason: 'the same record, range, strand and label is already present' },
    { line: 11, reason: 'the name is not a usable label (over 160 UTF-8 bytes, no visible text, or a control character)' },
    { line: 12, reason: 'the name is not a usable label (over 160 UTF-8 bytes, no visible text, or a control character)' },
    { line: 13, reason: 'the strand column is not +, - or .' },
    { line: 15, reason: 'the same record, range, strand and label is already present' },
  ]);
  assert.deepEqual(W.describeSkipped(parsed.skipped), [
    'Lines 1, 2: the end is past the last base of record chr1 (1000 bases).',
    'Line 3: record “chr9” is not in the open file.',
    'Lines 4, 5: the feature has no bases, because BED end is not above BED start.',
    'Lines 6, 7: start or end is not a whole number.',
    'Line 8: fewer than 3 columns.',
    'Lines 9, 15: the same record, range, strand and label is already present.',
    'Lines 11, 12: the name is not a usable label (over 160 UTF-8 bytes, no visible text, or a control character).',
    'Line 13: the strand column is not +, - or ..',
  ]);
  assert.deepEqual(W.describeSkipped(Array.from({ length: 30 }, (_, i) => ({ line: i + 1, reason: i < 12 ? 'a' : 'b' + (i % 9) })), { maxGroups: 2, maxLines: 3 }),
    ['Lines 1, 2, 3 and 9 more: a.', 'Lines 13, 22: b3.', '16 more lines skipped for other reasons.']);

  const gff = (rows) => ['##gff-version 3', ...rows].join('\n');
  const bad = W.parseFeatures(gff(['chr1\tx\tgene\t0\t5\t.\t+\t.\tID=a', 'chr1\tx\tgene\t6\t5\t.\t+\t.\tID=b', 'chr1\tx\tgene\t1000\t1001\t.\t+\t.\tID=c',
    'chr1 x gene 1 5 . + . ID=d', 'chr1\tx\tgene\t1\t5\t.\t*\t.\tID=e', 'chr2\tx\tgene\t1\t5\t.\t+\t.\tID=f', 'chr1\tx\tgene\t1000\t1000\t.\t+\t.\tID=g']),
    { format: 'gff3', records: featureRecords, newId: counter() });
  assert.deepEqual(bad.annotations.map(shape), [{ recordId: 'chr1', start: 1000, end: 1000, label: 'g', strand: '+' }]);
  assert.deepEqual(bad.skipped.map(s => [s.line, s.reason]), [
    [2, 'start is below 1 or end is below start'], [3, 'start is below 1 or end is below start'],
    [4, 'the end is past the last base of record chr1 (1000 bases)'], [5, 'not 9 tab-separated columns'],
    [6, 'the strand column is not +, -, . or ?'], [7, 'record “chr2” is not in the open file']]);
  assert.throws(() => W.parseFeatures('chr1\tx\tgene\t1\t5\t.\t+\t.\tID=a\n', { format: 'gff3', records: featureRecords }), /first line of a GFF3 file must be "##gff-version 3"/);
  assert.throws(() => W.parseFeatures('##gff-version 2\nchr1\tx\tgene\t1\t5\t.\t+\t.\ta b\n', { format: 'gff3', records: featureRecords }), /GFF2 and GTF files are not read/);
  assert.throws(() => W.parseFeatures('x'.repeat(8 * 1024 * 1024 + 1), { format: 'bed', records: featureRecords }), /at most 8 MiB/);
  assert.throws(() => W.parseFeatures('', { format: 'vcf', records: featureRecords }), /format must be/);
});

test('GAP-6: every imported note is an undoable edit, and the 1,000-annotation limit is respected', () => {
  const records = [{ id: 'chr1', length: 5000 }];
  const history = new W.History([{ id: 'old', recordId: 'chr1', start: 1, end: 2, label: 'old' }], records);
  const bed = Array.from({ length: 1002 }, (_, i) => `chr1\t${i}\t${i + 3}\tf${i}`).join('\n');
  const parsed = W.parseFeatures(bed, { format: 'bed', records, existing: history.items, newId: counter() });
  assert.equal(parsed.annotations.length, 999);
  // Round 3: reading stops at the first line that no longer fits, and says where.
  assert.deepEqual(parsed.skipped, []);
  assert.deepEqual(parsed.stopped, { line: 1000, reason: 'limit' });
  assert.equal(parsed.features, 999);
  for (const item of parsed.annotations.slice(0, 5)) history.add(item);
  assert.deepEqual(history.items.map(a => [a.start, a.end]), [[1, 2], [1, 3], [2, 4], [3, 5], [4, 6], [5, 7]]);
  for (let i = 0; i < 5; i += 1) assert.equal(history.undo(), true);
  assert.deepEqual(history.items.map(a => a.id), ['old']);
  assert.equal(history.canUndo, false);
  assert.equal(history.redo(), true);
  assert.deepEqual({ ...history.items[1] }, { id: 'new-1', recordId: 'chr1', start: 1, end: 3, label: 'f0' });
});

// ----------------------------------------------------------------------- record totals --
test('GAP-8: totals, N50 and L50 match hand-worked examples and a direct computation', async () => {
  const make = lengths => lengths.map((length, i) => ({ id: 'r' + i, length, canonical: length, counts: { G: i % 2 ? length : 0, C: 0 } }));
  // The textbook case: 2 2 2 3 3 4 8 8 sums to 32. 8 + 8 = 16 is half, so N50 is 8 and L50 is 2.
  assert.deepEqual(F.summarizeRecords(make([2, 2, 2, 3, 3, 4, 8, 8])), { records: 8, totalLength: 32, canonical: 32, gc: 17, gcPercent: 17 / 32 * 100, n50: 8, l50: 2, longest: 8, shortest: 2 });
  // 10 9 8 … 2 sums to 54. 10 + 9 = 19 is under 27. 10 + 9 + 8 = 27 reaches it, so N50 is 8 and L50 is 3.
  assert.deepEqual((({ n50, l50 }) => [n50, l50])(F.summarizeRecords(make([5, 2, 9, 4, 10, 3, 8, 7, 6]))), [8, 3]);
  assert.deepEqual((({ n50, l50, longest, shortest }) => [n50, l50, longest, shortest])(F.summarizeRecords(make([7]))), [7, 1, 7, 7]);
  assert.deepEqual((({ n50, l50 }) => [n50, l50])(F.summarizeRecords(make([1, 1, 1]))), [1, 2]);
  assert.throws(() => F.summarizeRecords([]), /non-empty array/);
  const random = generator(5);
  for (let round = 0; round < 50; round += 1) {
    const lengths = Array.from({ length: random.int(1, 60) }, () => random.int(1, 5000));
    const total = lengths.reduce((a, b) => a + b, 0), sorted = [...lengths].sort((a, b) => b - a);
    // N50 by its definition: the largest L for which records of length ≥ L hold at least half of all bases.
    const n50 = Math.max(...sorted.filter(L => sorted.filter(x => x >= L).reduce((a, b) => a + b, 0) * 2 >= total));
    const summary = F.summarizeRecords(make(lengths));
    assert.equal(summary.n50, n50, lengths.join());
    assert.equal(sorted.slice(0, summary.l50).reduce((a, b) => a + b, 0) * 2 >= total, true);
    assert.equal(sorted.slice(0, summary.l50 - 1).reduce((a, b) => a + b, 0) * 2 < total, true);
  }
  // On real index output, including a record with no canonical base.
  const { records } = await index('>a\nGGCC\n>b\nNNNNNNNN\n>c\nAT\n');
  const summary = F.summarizeRecords(records);
  assert.deepEqual([summary.totalLength, summary.canonical, summary.gcPercent, summary.n50, summary.l50], [14, 6, 4 / 6 * 100, 8, 1]);
});

test('documents: the format notes describe what the code does', () => {
  const notes = read('core/format.md'), workspace = read('core/workspace-format.md');
  assert.match(notes, /first 10,000 in position order; every hit is counted/);
  assert.match(notes, /`N` in the sequence matches only `N` in the motif/);
  assert.match(notes, /The first word of the header is `id:start-end`, 1-based inclusive on the forward strand, followed by `\/rc`/);
  assert.match(workspace, /\| Annotation 1–10 is written as \| `0` and `10` \| `1` and `10` \|/);
  assert.match(workspace, /It may also have `"strand": "\+"` or `"strand": "-"` as its last key\./);
  assert.match(workspace, /count as visible/);
  assert.equal(W.toBed([{ id: 'x', recordId: 'chr1', start: 1, end: 10, label: 'a' }]), 'chr1\t0\t10\ta\t0\t.\n');
  assert.match(W.toGff3([{ id: 'x', recordId: 'chr1', start: 1, end: 10, label: 'a' }], featureRecords), /\tsequence_feature\t1\t10\t/);
});
