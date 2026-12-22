// A fresh worker owns one read-only request and its memory.
import { createGenBankReader } from './core/genbank.js';
import { alignAsync } from './core/align.js';
import { BUILD } from './core/workspace.js';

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

// Ordinary pages are UTF-8 ranges in the exact download. An unusually long
// identifier can make a page too large for a UI read. Only those pages need
// an extra preview Blob (fewer than 1,024 for a 128 MiB report).
const PAGE_ROWS = 25, PAGE_BYTES = 128 * 1024, ID_POINTS = 256;
function boundedRow(row) {
  if (row.id.length <= ID_POINTS) return row;
  // Keep a complete extra code point so the renderer can detect clipping.
  const prefix = Array.from(row.id.slice(0, 2 * (ID_POINTS + 1))).slice(0, ID_POINTS + 1);
  return { ...row, id: prefix.join('') };
}
export const MAX_REPORT_BYTES = 128 * 1024 * 1024;
function reportWriter(limit) {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_REPORT_BYTES) fail('Invalid report budget.');
  const encoder = new TextEncoder(), blocks = [], offsets = [], previewPages = {};
  let bytes = 0, page = [], first, pageStart, batch = [], idPreviews = 0;
  // Diagnostics arrive between rows but belong at the end of the JSON.
  // Keep offsets relative to the records and charge both streams to one budget.
  const issues = [], issueBlocks = [];
  let issueBatch = [], issueCount = 0, issueBytes = 0;
  let pending = [], pendingBytes = 0;
  function encode(text) {
    const data = encoder.encode(text);
    if (data.length > limit - bytes - issueBytes) fail('The full JSON report exceeds the ' + limit.toLocaleString('en-US') +
      '-byte limit. Split the file into smaller parts. No partial report was saved.');
    return data;
  }
  function writeIssues() {
    if (!issueBatch.length) return;
    const comma = issueBytes ? ',' : '';
    const data = encode(comma + JSON.stringify(issueBatch).slice(1, -1));
    issueBytes += data.length;
    issueBlocks.push(data);
    issueBatch = [];
  }
  function flush() {
    if (!pending.length) return;
    blocks.push(new Blob(pending));
    pending = [];
    pendingBytes = 0;
  }
  function append(text) {
    const data = encode(text);
    pending.push(data);
    pendingBytes += data.length;
    bytes += data.length;
    if (pendingBytes >= CHUNK) flush();
  }
  function writeBatch() {
    if (!batch.length) return;
    if (bytes !== pageStart) append(',');
    append(JSON.stringify(batch).slice(1, -1));
    batch = [];
  }
  function writePage() {
    if (!page.length) return;
    writeBatch();
    // Detach the first page from the input chunks. Subsequent previews use
    // the same comma-separated row format as a slice of the JSON report.
    if (!first) first = JSON.parse(JSON.stringify(page));
    else if (bytes - pageStart > PAGE_BYTES) {
      previewPages[offsets.length / 2] = new Blob([JSON.stringify(page).slice(1, -1)]);
    }
    offsets.push(pageStart, bytes);
    page = [];
  }
  append('{"build":' + JSON.stringify(BUILD) + ',"records":[');
  return {
    add(row) {
      if (!page.length) {
        if (offsets.length) append(',');
        pageStart = bytes;
      }
      // Never retain a whole page of large source identifiers or stringify
      // them together. Write long strings in surrogate-safe JSON fragments.
      if (row.id.length > 4096) {
        writeBatch();
        if (bytes !== pageStart) append(',');
        const { id, ...rest } = row;
        append(JSON.stringify(rest).slice(0, -1) + ',"id":"');
        for (let from = 0, end; from < id.length; from = end) {
          end = Math.min(from + 4096, id.length);
          if (end < id.length && /[\uD800-\uDBFF]/.test(id[end - 1])) end--;
          append(JSON.stringify(id.slice(from, end)).slice(1, -1));
        }
        append('"}');
      } else batch.push(row);
      const preview = boundedRow(row);
      if ((preview.id.length > ID_POINTS && Array.from(preview.id).length > ID_POINTS) ||
          /[\p{Cc}\p{Bidi_Control}]/u.test(preview.id)) idPreviews++;
      page.push(preview);
      if (page.length === PAGE_ROWS) writePage();
    },
    addIssue({ severity, record, line, message }) {
      const item = { severity, record, line, message: display(message, 512) };
      if (issues.length < 20) issues.push(item);
      issueCount++;
      issueBatch.push(item);
      if (issueBatch.length >= PAGE_ROWS) writeIssues();
    },
    finish(totals) {
      writePage();
      writeIssues();
      append('],' + JSON.stringify(totals).slice(1, -1) + ',"issues":[');
      flush();
      const end = encode(']}\n');
      const reportFile = new Blob([...blocks, ...issueBlocks, end], { type: 'application/json' });
      if (reportFile.size !== bytes + issueBytes + end.length) fail('Unable to prepare the full report. Try a smaller input.');
      return { ...totals, records: first, issues, issueCount,
        pageOffsets: Uint32Array.from(offsets), previewPages, idPreviews, reportFile };
    }
  };
}

export async function inspectFile(file, progress = () => {}, maxReportBytes = MAX_REPORT_BYTES) {
  if (!(file instanceof Blob) || !Number.isSafeInteger(file.size) || !file.size) fail('Choose a non-empty GenBank file.');
  const writer = reportWriter(maxReportBytes);
  let features = 0;
  const reader = createGenBankReader({
    keepSequence: false, keepRecords: false, onProblem: writer.addIssue,
    onMetadata(row) {
      features += row.features;
      writer.add(row);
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
  // A cached older reader can return buffered diagnostics instead.
  if (problemsDropped) fail('This reader omitted issues. Refresh the page and try again. No partial report was saved.');
  for (const item of problems) writer.addIssue(item);
  const report = writer.finish({ features, lines, bytes: file.size, problemsDropped });
  return { ...report, recordCount: reader.progress().records };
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
