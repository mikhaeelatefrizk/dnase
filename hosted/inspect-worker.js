// A fresh worker owns one read-only request and its memory.
import { createGenBankReader } from './core/genbank.js';
import { alignAsync } from './core/align.js';

const CHUNK = 256 * 1024, CELLS = 100_000_000;
const fail = message => { throw new Error(message); };
const display = (value, limit) => {
  const s = String(value ?? '').replace(/[\p{Cc}\p{Bidi_Control}]/gu, ' ');
  return s.length > limit ? s.slice(0, limit) + '…' : s;
};

export function singleRecord(text, label) {
  if (typeof text !== 'string' || text.length > 500_000) fail('Limit each box to 500,000 characters including whitespace.');
  let data = text.trim();
  if (data.startsWith('>')) data = data.replace(/^>[^\r\n]*/, '');
  if (data.includes('>')) fail('Use one record only in box ' + label + '.');
  data = data.replace(/[ \r\n\t]/g, '');
  if (!data) fail('Enter a sequence in box ' + label + '.');
  if (data.length > 100_000) fail('Box ' + label + ' exceeds 100,000 letters.');
  if (!/^[A-Za-z*]+$/.test(data)) fail('Use plain, unaligned letters in box ' + label + '. Remove numbering, punctuation and gaps.');
  return data;
}

export async function comparePair({ a, b, alphabet, mode }, progress = () => {}) {
  const first = singleRecord(a, 'A'), second = singleRecord(b, 'B');
  if (!['dna', 'protein'].includes(alphabet) || !['global', 'local', 'semiglobal'].includes(mode)) fail('Choose a sequence type and a comparison mode.');
  if (first.length * second.length > CELLS) fail('This comparison exceeds 100 million cells. Choose shorter inputs.');
  const result = await alignAsync(first, second, { type: alphabet, mode, maxCells: CELLS, onProgress: progress });
  if (!result.valid || result.score !== result.rescore) fail('The alignment failed its consistency check.');
  const { startA, startB, endA, endB, alignedA, alignedB, markup, identities, gaps, score, length } = result;
  return { alphabet, mode, startA, startB, endA, endB, alignedA, alignedB, markup, identities, gaps, score, length };
}

export async function inspectFile(file, progress = () => {}) {
  if (!(file instanceof Blob) || !Number.isSafeInteger(file.size) || !file.size) fail('Choose a non-empty GenBank file.');
  const records = [];
  let features = 0;
  const reader = createGenBankReader({
    keepSequence: false, keepRecords: false,
    onRecord(r) {
      features += r.features.length;
      records.push({ record: r.index, id: display(r.id, 256), declared: r.locusLength, read: r.length,
        unit: r.unit, features: r.features.length, complete: r.complete });
    }
  });
  const decoder = new TextDecoder('utf-8', { fatal: true });
  for (let offset = 0; offset < file.size; offset += CHUNK) {
    const end = Math.min(offset + CHUNK, file.size);
    const data = new Uint8Array(await file.slice(offset, end).arrayBuffer());
    if (data.length !== end - offset) fail('The file changed or could not be read in full. Choose it again.');
    if (!offset && data[0] === 31 && data[1] === 139) fail('Decompress a copy of this file before opening it here.');
    if (data.includes(0)) fail('Choose a plain UTF-8 GenBank file. The input contains binary data.');
    let text;
    try { text = decoder.decode(data, { stream: end !== file.size }); }
    catch { fail('The file contains invalid UTF-8 text. Check its encoding.'); }
    reader.push(text);
    progress(end / file.size);
  }
  const { lines, problems, problemsDropped } = reader.finish();
  return { records, features, lines, bytes: file.size, problemsDropped,
    issues: problems.map(({ severity, record, line, message }) => ({ severity, record, line, message: display(message, 512) })) };
}

if (typeof self !== 'undefined' && typeof document === 'undefined') {
  self.onmessage = async ({ data }) => {
    let last = -1, lastSignal = performance.now();
    const progress = fraction => {
      const now = Math.floor(fraction * 100);
      const time = performance.now();
      if (now > last) {
        last = now;
        lastSignal = time;
        self.postMessage({ kind: 'progress', percent: now });
      } else if (time - lastSignal >= 10000) {
        lastSignal = time;
        self.postMessage({ kind: 'activity' });
      }
    };
    try {
      const report = data.kind === 'inspect' ? await inspectFile(data.file, progress)
        : data.kind === 'compare' ? await comparePair(data, progress) : fail('Unexpected operation.');
      self.postMessage({ kind: 'done', report });
    } catch (error) {
      const reason = error instanceof DOMException ? 'Unable to read the file. Select it again.' : display(error.message, 512);
      self.postMessage({ kind: 'error', message: reason });
    }
  };
}
