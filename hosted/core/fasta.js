import { SHA256, sha256 } from './vendor/sha256.js';
import { parseMotif, reverseComplement, wrap } from './seqtools.js';

export const FASTA_LIMITS = Object.freeze({
  maxBytes: Number.MAX_SAFE_INTEGER,
  // Estimate space for record objects and the two copies of the header text.
  recordIndexBudget: 256 * 1024 * 1024,
  maxHeaderBytes: 8_192,
  maxIdentifierBytes: 128,
  maxRangeBases: 4_096,
  checkpointBases: 4_096,
  // Scale the spacing with the source so long records do not accumulate
  // an unbounded array of offsets. Each record also needs its first offset.
  checkpointBudget: 1_048_576,
  readChunkBytes: 64 * 1024,
  // The file is read and hashed in blocks of this many bytes while it is indexed. Every later
  // read takes whole blocks and compares each with its hash before using a byte of it.
  indexChunkBytes: 1024 * 1024,
  // Up to this size the export check keeps the bytes it hashed, and the workspace is built from them.
  snapshotBytes: 256 * 1024 * 1024,
  searchHitsListed: 10_000,
  intervalTextBases: 20_000_000,
});

const IUPAC_SYMBOLS = 'ACGTRYSWKMBDHVN';
const SYMBOL_CODE = new Int8Array(128);
SYMBOL_CODE.fill(-1);
for (let i = 0; i < IUPAC_SYMBOLS.length; i += 1) {
  const symbol = IUPAC_SYMBOLS[i];
  SYMBOL_CODE[symbol.charCodeAt(0)] = i;
  SYMBOL_CODE[symbol.toLowerCase().charCodeAt(0)] = i;
}
const HEX = '0123456789abcdef';
const descriptionDecoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
// Shown on one line and exported verbatim, so the same characters are refused as in labels.
const DESCRIPTION_ISSUE = /[\p{Cc}\p{Bidi_Control}\u2028\u2029]/u;

export class FastaError extends Error {
  constructor(message, byteOffset = undefined) {
    super(byteOffset === undefined ? message : `${message} (byte offset ${byteOffset})`);
    this.name = 'FastaError';
    this.byteOffset = byteOffset;
  }
}

function fail(message, byteOffset) {
  throw new FastaError(message, byteOffset);
}

function assertBlob(blob) {
  if (!blob || typeof blob.slice !== 'function' || typeof blob.arrayBuffer !== 'function') {
    throw new TypeError('indexFasta/readRange expects a Blob-like object with slice() and arrayBuffer()');
  }
  if (!Number.isSafeInteger(blob.size) || blob.size < 0) {
    throw new TypeError('Blob size must be a non-negative safe integer');
  }
}

async function readBytes(blob, start, end) {
  const part = blob.slice(start, end);
  if (!part || typeof part.arrayBuffer !== 'function') {
    throw new TypeError('Blob.slice() must return an object with arrayBuffer()');
  }
  const bytes = new Uint8Array(await part.arrayBuffer());
  if (bytes.byteLength !== end - start) {
    throw new FastaError('Blob returned a short chunk while reading');
  }
  return bytes;
}

// SHA-256 of one block. The browser's own implementation is used where there is one.
async function blockDigest(bytes) {
  const subtle = globalThis.crypto?.subtle;
  if (subtle) {
    try { return new Uint8Array(await subtle.digest('SHA-256', bytes)); } catch { /* fall through */ }
  }
  return sha256(bytes);
}

// Keep the complete 32-byte digest of every 1 MiB block. Pages avoid both
// per-block hex strings and a single giant allocation from an untrusted size.
const BLOCKS_PER_PAGE = 1024;
const DIGEST_BYTES = 32;
function addDigest(pages, block, digest, total) {
  const page = Math.floor(block / BLOCKS_PER_PAGE);
  const slot = block % BLOCKS_PER_PAGE;
  if (!slot) pages.push(new Uint8Array(Math.min(total - block, BLOCKS_PER_PAGE) * DIGEST_BYTES));
  pages[page].set(digest, slot * DIGEST_BYTES);
}

function matchesDigest(pages, block, digest) {
  const page = pages[Math.floor(block / BLOCKS_PER_PAGE)];
  const offset = (block % BLOCKS_PER_PAGE) * DIGEST_BYTES;
  return !!page && digest.length === DIGEST_BYTES &&
    digest.every((value, i) => page[offset + i] === value);
}

function hex(bytes) {
  let output = '';
  for (const byte of bytes) output += HEX[byte >>> 4] + HEX[byte & 0x0f];
  return output;
}

function isHorizontalWhitespace(byte) {
  return byte === 0x20 || byte === 0x09;
}

function headerText(bytes, start, end) {
  let output = '';
  for (let i = start; i < end; i += 1) output += String.fromCharCode(bytes[i]);
  return output;
}

function parseHeader(bytes, lineStart, lineLength, identifiers) {
  if (lineLength < 2) fail('Header must contain an identifier after ">"', lineStart);
  let cursor = 1;
  while (cursor < lineLength && !isHorizontalWhitespace(bytes[cursor])) cursor += 1;
  const identifierLength = cursor - 1;
  if (identifierLength === 0) fail('Identifier cannot be empty or whitespace-only', lineStart + 1);
  if (identifierLength > FASTA_LIMITS.maxIdentifierBytes) {
    fail(`Identifier exceeds the ${FASTA_LIMITS.maxIdentifierBytes}-byte limit`, lineStart);
  }
  for (let i = 1; i < cursor; i += 1) {
    const byte = bytes[i];
    if (byte < 0x21 || byte > 0x7e || byte === 0x3e) {
      fail('Identifier must use visible ASCII other than ">"', lineStart + i);
    }
  }
  const id = headerText(bytes, 1, cursor);
  if (identifiers.has(id)) fail(`Duplicate identifier "${id}"`, lineStart + 1);
  identifiers.add(id);

  while (cursor < lineLength && isHorizontalWhitespace(bytes[cursor])) cursor += 1;
  let descriptionEnd = lineLength;
  while (descriptionEnd > cursor && isHorizontalWhitespace(bytes[descriptionEnd - 1])) descriptionEnd -= 1;
  for (let i = cursor; i < descriptionEnd; i += 1) {
    const byte = bytes[i];
    if ((byte < 0x20 && byte !== 0x09) || byte === 0x7f) {
      fail('Description contains a control character', lineStart + i);
    }
  }
  let description;
  try {
    description = descriptionDecoder.decode(bytes.subarray(cursor, descriptionEnd));
  } catch {
    fail('Description is not valid UTF-8 text', lineStart + cursor);
  }
  // Tabs were allowed above; every other control or direction override is refused.
  if (DESCRIPTION_ISSUE.test(description.replaceAll('\t', ' '))) {
    fail('Description contains a control or text-direction character', lineStart + cursor);
  }
  return { id, description, offset: lineStart };
}

function makeRecord(header, spacing) {
  // Float64 counters preserve every integer across the supported range of exact byte offsets.
  const counts = new Float64Array(IUPAC_SYMBOLS.length);
  return {
    id: header.id,
    description: header.description,
    length: 0,
    counts,
    canonical: 0,
    gcPercent: null,
    ambiguous: 0,
    _checkpoints: [],
    _checkCodes: [],
    _headerOffset: header.offset,
    _nextCheckpoint: 1,
    _spacing: spacing,
    _sequenceStart: null,
  };
}

function finishRecord(state, recordNumber) {
  if (!state) return null;
  if (state.length === 0) fail(`Record ${recordNumber} has an empty sequence`, state._headerOffset);
  const counts = Object.fromEntries([...IUPAC_SYMBOLS].map((s,i) => [s,state.counts[i]]));
  state.canonical = counts.A + counts.C + counts.G + counts.T;
  state.ambiguous = state.length - state.canonical;
  const gc = counts.G + counts.C;
  state.gcPercent = state.canonical === 0 ? null : (gc / state.canonical) * 100;
  const index = {
    spacing: state._spacing,
    checkpoints: Float64Array.from(state._checkpoints),
    checkCodes: Uint8Array.from(state._checkCodes),
    sequenceStart: state._sequenceStart,
    length: state.length,
  };
  const record = {
    id: state.id,
    description: state.description,
    length: state.length,
    counts,
    canonical: state.canonical,
    gcPercent: state.gcPercent,
    ambiguous: state.ambiguous,
  };
  Object.defineProperty(record, '_index', {
    value: index,
    enumerable: false,
    writable: false,
  });
  return record;
}

function addSequenceByte(state, byte, byteOffset) {
  if (!state) fail('Sequence data appeared before the first header', byteOffset);
  const code = byte < 128 ? SYMBOL_CODE[byte] : -1;
  if (code < 0) fail(`Invalid DNA/IUPAC symbol 0x${byte.toString(16).padStart(2, '0')}`, byteOffset);
  const position = state.length + 1;
  if (state._sequenceStart === null) state._sequenceStart = byteOffset;
  if (position === state._nextCheckpoint) {
    state._checkpoints.push(byteOffset);
    state._checkCodes.push(code);
    state._nextCheckpoint += state._spacing;
  }
  state.counts[code] += 1;
  state.length += 1;
}

/**
 * Index an uncompressed FASTA Blob without materializing the file.
 * Headers are bounded; sequence bytes are counted directly as they stream past,
 * so an unwrapped megabase or gigabase contig is not collected as one line.
 *
 * Tolerated without changing any count: blank lines (empty, or spaces/tabs
 * only), spaces/tabs at the end of a sequence line, a missing final newline and
 * UTF-8 text in header descriptions. Everything else is refused. A problem at
 * one place in the file is reported with its byte offset.
 */
export async function indexFasta(blob, onProgress = () => {}) {
  assertBlob(blob);
  if (typeof onProgress !== 'function') throw new TypeError('onProgress must be a function');
  if (blob.size === 0) fail('FASTA input is empty');

  const hash = new SHA256();
  const records = [];
  const identifiers = new Set();
  const header = new Uint8Array(FASTA_LIMITS.maxHeaderBytes);
  let lineLength = 0;
  let lineStart = 0;
  // 0: nothing but spaces/tabs so far, 1: header line, 2: sequence line.
  let lineKind = 0;
  // Offset of the first space/tab that has not been followed by data on this line.
  let spaceAt = -1;
  let pendingCR = false;
  let current = null;
  let recordNumber = 0;
  let recordIndexBytes = 0;
  const blocks = [];
  const totalBlocks = Math.ceil(blob.size / FASTA_LIMITS.indexChunkBytes);
  const spacing = Math.max(FASTA_LIMITS.checkpointBases, Math.ceil(blob.size / FASTA_LIMITS.checkpointBudget));

  await onProgress(0);
  const endLine = () => {
    if (lineKind === 1) {
      if (current) records.push(finishRecord(current, recordNumber));
      recordNumber += 1;
      // Account for per-record objects, lookup and header text. This is a
      // working-set estimate, separate from the size of the source on disk.
      recordIndexBytes += 2048 + 2 * lineLength;
      if (recordIndexBytes > FASTA_LIMITS.recordIndexBudget) {
        fail('The estimated record index exceeds 256 MiB. Open a smaller file or use Sequence tools for file statistics', lineStart);
      }
      current = makeRecord(parseHeader(header, lineStart, lineLength, identifiers), spacing);
    }
    // A line with no data (empty, or spaces/tabs only) is ignored.
    lineLength = 0;
    lineKind = 0;
    spaceAt = -1;
  };

  for (let offset = 0; offset < blob.size; offset += FASTA_LIMITS.indexChunkBytes) {
    const end = Math.min(blob.size, offset + FASTA_LIMITS.indexChunkBytes);
    const bytes = await readBytes(blob, offset, end);
    hash.update(bytes);
    addDigest(blocks, offset / FASTA_LIMITS.indexChunkBytes, await blockDigest(bytes), totalBlocks);
    if (offset === 0 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
      fail('File starts with a UTF-8 byte-order mark. Save it as UTF-8 without BOM', 0);
    }
    for (let i = 0; i < bytes.length; i += 1) {
      const byte = bytes[i];
      const absolute = offset + i;
      if (byte === 0x0a) {
        endLine();
        pendingCR = false;
        lineStart = absolute + 1;
      } else if (byte === 0x0d) {
        if (pendingCR) fail('Carriage return must be followed by line feed', absolute);
        pendingCR = true;
      } else {
        if (pendingCR) fail('Carriage return must be followed by line feed', absolute - 1);
        if (lineKind === 2) {
          if (byte === 0x20 || byte === 0x09) {
            if (spaceAt < 0) spaceAt = absolute;
          } else {
            if (spaceAt >= 0) fail('Spaces or tabs are only accepted at the end of a sequence line', spaceAt);
            addSequenceByte(current, byte, absolute);
          }
        } else if (lineKind === 1) {
          if (lineLength >= header.length) fail(`Header exceeds the ${FASTA_LIMITS.maxHeaderBytes}-byte limit`, lineStart);
          header[lineLength] = byte;
          lineLength += 1;
        } else if (byte === 0x20 || byte === 0x09) {
          if (spaceAt < 0) spaceAt = absolute;
        } else {
          if (spaceAt >= 0) fail('A header or sequence line cannot start with spaces or tabs', spaceAt);
          if (byte === 0x3e) {
            lineKind = 1;
            header[0] = byte;
            lineLength = 1;
          } else {
            lineKind = 2;
            addSequenceByte(current, byte, absolute);
          }
        }
      }
    }
    await onProgress(end / blob.size);
  }

  if (pendingCR) fail('Input ends with a bare carriage return', blob.size - 1);
  if (lineKind !== 0) endLine();
  if (!current) fail('FASTA input contains no records');
  records.push(finishRecord(current, recordNumber));

  const digest = hash.digest();
  for (const record of records) {
    record._index.fileSize = blob.size;
    record._index.blocks = blocks;
  }
  return { sha256: hex(digest), records };
}

function findCheckpoint(index, start) {
  const slot = Math.floor((start - 1) / index.spacing);
  return {position: 1 + slot * index.spacing, byteOffset: index.checkpoints[slot], code: index.checkCodes[slot]};
}

const CHANGED = 'The file content differs from the indexed file. Open the file again.';
const RESIZED = 'The file size differs from the indexed file. Open the file again.';

/** True for the message of a read that was refused because the Blob no longer holds the indexed bytes. */
export function sourceChanged(message) {
  return message === CHANGED || message === RESIZED;
}

// Byte offsets are only meaningful for the exact bytes that were indexed.
function assertSameFile(blob, index) {
  if (blob.size !== index.fileSize) throw new FastaError(RESIZED);
}

// One whole block of the file, compared with the SHA-256 it had when the file was
// indexed. A browser may keep serving a File after its bytes changed on disk, so
// no byte is used before its block has passed this check.
async function verifiedBlock(blob, index, block) {
  const start = block * FASTA_LIMITS.indexChunkBytes;
  const bytes = await readBytes(blob, start, Math.min(blob.size, start + FASTA_LIMITS.indexChunkBytes));
  if (!matchesDigest(index.blocks, block, await blockDigest(bytes))) throw new FastaError(CHANGED);
  return bytes;
}


const ASCII_OF_CODE = Uint8Array.from(IUPAC_SYMBOLS, symbol => symbol.charCodeAt(0));
const asciiDecoder = new TextDecoder();

function assertWindow(record, start, end) {
  if (!record || !record._index) throw new TypeError('record is not an indexFasta() record');
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 1 || end < start) {
    throw new RangeError('start and end must be 1-based inclusive safe integers');
  }
  if (end > record.length) throw new RangeError(`Range ends beyond record length ${record.length}`);
}

// Uppercase bases of a 1-based inclusive window, in file order, a chunk at a
// time. Line ends, blank lines and trailing spaces/tabs were validated while
// indexing and are skipped. Memory use does not grow with the window.
async function* baseChunks(blob, record, start, end) {
  const index = record._index;
  assertSameFile(blob, index);
  const checkpoint = findCheckpoint(index, start);
  let rawOffset = checkpoint.byteOffset;
  let position = checkpoint.position;
  let first = true;
  while (position <= end) {
    if (rawOffset >= blob.size) throw new FastaError('Range index ended before the requested sequence');
    const block = Math.floor(rawOffset / FASTA_LIMITS.indexChunkBytes);
    const blockStart = block * FASTA_LIMITS.indexChunkBytes;
    const bytes = await verifiedBlock(blob, index, block);
    const from = rawOffset - blockStart;
    const bases = new Uint8Array(bytes.length - from);
    let count = 0;
    for (let i = from; i < bytes.length && position <= end; i += 1) {
      const byte = bytes[i];
      if (byte === 0x0a || byte === 0x0d || byte === 0x20 || byte === 0x09) continue;
      const code = byte < 128 ? SYMBOL_CODE[byte] : -1;
      if (first) {
        // The index recorded which base sits at this checkpoint offset.
        first = false;
        if (i !== from || code !== checkpoint.code) throw new FastaError(CHANGED);
      }
      if (code < 0) throw new FastaError('Range index encountered an invalid sequence byte', blockStart + i);
      if (position >= start) { bases[count] = ASCII_OF_CODE[code]; count += 1; }
      position += 1;
    }
    if (first) throw new FastaError(CHANGED);
    if (count) yield bases.subarray(0, count);
    rawOffset = blockStart + bytes.length;
  }
}

/**
 * Read a 1-based inclusive sequence window. The requested window is limited
 * to 4,096 bases and is normalized to uppercase IUPAC symbols.
 */
export async function readRange(blob, record, start, end) {
  assertBlob(blob);
  assertWindow(record, start, end);
  if (end - start + 1 > FASTA_LIMITS.maxRangeBases) {
    throw new RangeError(`readRange is limited to ${FASTA_LIMITS.maxRangeBases} bases`);
  }
  let output = '';
  for await (const bases of baseChunks(blob, record, start, end)) {
    output += asciiDecoder.decode(bases);
  }
  return output;
}

/**
 * The bases of a 1-based inclusive interval as one string. Limited to
 * maxBases (at most 20,000,000) because the result is held in memory.
 */
export async function intervalText(blob, record, start, end, { maxBases = FASTA_LIMITS.intervalTextBases, stopped = () => false } = {}) {
  assertBlob(blob);
  assertWindow(record, start, end);
  const limit = Math.min(maxBases, FASTA_LIMITS.intervalTextBases);
  if (end - start + 1 > limit) {
    throw new RangeError(`This interval is longer than the ${limit.toLocaleString('en-US')}-base limit for this action.`);
  }
  const parts = [];
  for await (const bases of baseChunks(blob, record, start, end)) {
    if (stopped()) throw new FastaError('Cancelled.');
    parts.push(asciiDecoder.decode(bases));
  }
  return parts.join('');
}

/**
 * Count the symbols of a 1-based inclusive interval of any length without
 * holding it in memory. GC uses A, C, G and T only, as for whole records.
 */
export async function intervalCounts(blob, record, start, end, { onProgress = () => {}, stopped = () => false } = {}) {
  assertBlob(blob);
  assertWindow(record, start, end);
  const tally = new Float64Array(128);
  const length = end - start + 1;
  let done = 0;
  for await (const bases of baseChunks(blob, record, start, end)) {
    if (stopped()) throw new FastaError('Cancelled.');
    for (let i = 0; i < bases.length; i += 1) tally[bases[i]] += 1;
    done += bases.length;
    await onProgress(done / length);
  }
  const counts = Object.fromEntries([...IUPAC_SYMBOLS].map(symbol => [symbol, tally[symbol.charCodeAt(0)]]));
  const canonical = counts.A + counts.C + counts.G + counts.T;
  return {
    start, end, length, counts, canonical,
    ambiguous: length - canonical,
    gcPercent: canonical === 0 ? null : ((counts.G + counts.C) / canonical) * 100,
  };
}

/**
 * The header line, without ">", for an interval taken out of a record. The
 * first word is "id:start-end" with 1-based inclusive coordinates on the
 * forward strand, followed by "/rc" when the bases are the reverse complement.
 */
export function intervalHeader(recordId, start, end, reverse = false) {
  return `${recordId}:${start}-${end}${reverse ? '/rc' : ''} ` +
    `${reverse ? 'reverse complement of bases' : 'bases'} ${start} to ${end} of ${recordId}, 1-based inclusive, ` +
    `${end - start + 1} bases`;
}

/** FASTA text for an interval, 60 letters to a line. */
export function intervalFasta(recordId, start, end, forwardBases, reverse = false) {
  if (forwardBases.length !== end - start + 1) throw new RangeError('The sequence length does not match the interval.');
  const bases = reverse ? reverseComplement(forwardBases) : forwardBases;
  return `>${intervalHeader(recordId, start, end, reverse)}\n${wrap(bases, 60)}\n`;
}

/**
 * Read the whole Blob once more and compare its SHA-256 with the one recorded
 * when it was indexed. This is the check behind every workspace export.
 * Resolves to { match, sha256, bytes, copy, reason }:
 * - match is true only when the size and the SHA-256 of the bytes read equal the expected values.
 * - copy is a Blob of the very bytes that were hashed, kept when the file is at
 *   most keepBytes long, so a workspace can be built from checked bytes and not
 *   from a second read of the file. Otherwise it is null.
 * - reason is "changed" or "unreadable" when match is false.
 * A file that cannot be read is a result, not an error. Only cancelling throws.
 */
export async function sourceSnapshot(blob, { sha256: expected, size, keepBytes = 0, onProgress = () => {}, stopped = () => false } = {}) {
  assertBlob(blob);
  if (typeof expected !== 'string' || !/^[a-f\d]{64}$/.test(expected)) throw new TypeError('sha256 must be the lowercase SHA-256 recorded at index time');
  if (!Number.isSafeInteger(size)) throw new TypeError('size must be the byte length recorded at index time');
  const refused = reason => ({ match: false, sha256: null, bytes: blob.size, copy: null, reason });
  if (blob.size !== size || size === 0) return refused('changed');
  const keep = size <= keepBytes && typeof Blob === 'function';
  const hash = new SHA256();
  const parts = [];
  for (let offset = 0; offset < size;) {
    if (stopped()) throw new FastaError('Cancelled.');
    const end = Math.min(size, offset + FASTA_LIMITS.indexChunkBytes);
    let bytes;
    try { bytes = await readBytes(blob, offset, end); } catch { return refused('unreadable'); }
    hash.update(bytes);
    // The Blob copies these bytes now. Nothing can change them afterwards.
    if (keep) parts.push(new Blob([bytes]));
    offset = end;
    await onProgress(offset / size);
  }
  if (stopped()) throw new FastaError('Cancelled.');
  const actual = hex(hash.digest());
  if (actual !== expected) return { ...refused('changed'), sha256: actual };
  return { match: true, sha256: actual, bytes: size, copy: keep ? new Blob(parts) : null, reason: null };
}

/**
 * A plain sentence when the first bytes show a file that the FASTA reader does
 * not open, or '' when there is nothing to say. The sentence names the problem
 * and the page that reads such a file.
 */
export function unsupportedInput(firstBytes) {
  const b = firstBytes instanceof Uint8Array ? firstBytes : new Uint8Array(0);
  const starts = (...values) => values.every((value, i) => b[i] === value);
  const plain = 'The workbench opens plain, uncompressed DNA FASTA only.';
  if (starts(0x1f, 0x8b)) {
    return `This file is gzip-compressed. ${plain} Decompress it first, or open it on the Sequence tools page, which reads gzip FASTA and FASTQ.`;
  }
  if (starts(0x50, 0x4b, 0x03, 0x04)) return `This file is a ZIP archive. ${plain} Extract the FASTA file from it first.`;
  if (starts(0x42, 0x5a, 0x68)) return `This file is bzip2-compressed. ${plain} Decompress it first.`;
  if (starts(0xfd, 0x37, 0x7a, 0x58, 0x5a)) return `This file is xz-compressed. ${plain} Decompress it first.`;
  if (starts(0x28, 0xb5, 0x2f, 0xfd)) return `This file is Zstandard-compressed. ${plain} Decompress it first.`;
  if (starts(0x40)) return `This file starts with "@", as FASTQ does. ${plain} Open FASTQ on the Sequence tools page.`;
  return '';
}

// IUPAC codes as sets of bases: A=1, C=2, G=4, T=8. The same sets as seqtools.js.
const BASE_SET = new Uint8Array(128);
for (const [symbol, set] of Object.entries({ A: 1, C: 2, G: 4, T: 8, R: 5, Y: 10, S: 6, W: 9, K: 12, M: 3, B: 14, D: 13, H: 11, V: 7, N: 15 })) {
  BASE_SET[symbol.charCodeAt(0)] = set;
}

/**
 * Find an IUPAC motif on both strands of one whole record, streamed through
 * the file a chunk at a time. Coordinates are 1-based inclusive on the forward
 * strand for both strands. A "-" hit means the reverse complement of the motif
 * is written at start..end on the forward strand. Overlapping hits are counted.
 * A sequence letter matches a motif letter when every base it stands for is
 * allowed by the motif letter, so N in the sequence matches only N in the motif.
 * Every hit is counted in total. The first maxHits are returned in position order.
 */
export async function searchRecord(blob, record, motifText, { maxHits = FASTA_LIMITS.searchHitsListed, onProgress = () => {}, stopped = () => false } = {}) {
  assertBlob(blob);
  if (!record || !record._index) throw new TypeError('record is not an indexFasta() record');
  const { motif, forward, reverse, palindrome, length } = parseMotif(motifText);
  const hits = [];
  let total = 0;
  const result = () => ({ motif, length, palindrome, total, hits, recordLength: record.length });
  if (length > record.length) return result();
  const keep = length - 1;
  let carry = new Uint8Array(0);
  let windowStart = 1;
  let done = 0;
  for await (const bases of baseChunks(blob, record, 1, record.length)) {
    if (stopped()) throw new FastaError('Search cancelled.');
    const sets = new Uint8Array(carry.length + bases.length);
    sets.set(carry);
    for (let i = 0; i < bases.length; i += 1) sets[carry.length + i] = BASE_SET[bases[i]];
    const last = sets.length - length;
    for (let i = 0; i <= last; i += 1) {
      let plus = true;
      for (let j = 0; j < length; j += 1) if (sets[i + j] & ~forward[j]) { plus = false; break; }
      let minus = false;
      if (!palindrome) {
        minus = true;
        for (let j = 0; j < length; j += 1) if (sets[i + j] & ~reverse[j]) { minus = false; break; }
      }
      if (!plus && !minus) continue;
      const start = windowStart + i;
      if (plus) {
        total += 1;
        if (hits.length < maxHits) hits.push({ start, end: start + length - 1, strand: palindrome ? '±' : '+' });
      }
      if (minus) {
        total += 1;
        if (hits.length < maxHits) hits.push({ start, end: start + length - 1, strand: '-' });
      }
    }
    done += bases.length;
    const kept = Math.min(keep, sets.length);
    carry = sets.slice(sets.length - kept);
    windowStart = done + 1 - kept;
    await onProgress(done / record.length);
  }
  return result();
}

/**
 * Totals across the records of one file. N50 is the length L such that records
 * of length L or more hold at least half of all bases. L50 is how many records that takes.
 */
export function summarizeRecords(records) {
  if (!Array.isArray(records) || records.length === 0) throw new TypeError('records must be a non-empty array');
  const lengths = records.map(record => record.length).sort((a, b) => b - a);
  const totalLength = lengths.reduce((sum, length) => sum + length, 0);
  let running = 0;
  let l50 = 0;
  while (running * 2 < totalLength) { running += lengths[l50]; l50 += 1; }
  let canonical = 0;
  let gc = 0;
  for (const record of records) {
    canonical += record.canonical;
    gc += record.counts.G + record.counts.C;
  }
  return {
    records: records.length, totalLength, canonical, gc,
    gcPercent: canonical === 0 ? null : (gc / canonical) * 100,
    n50: lengths[l50 - 1], l50,
    longest: lengths[0], shortest: lengths.at(-1),
  };
}

/**
 * The message handler behind dist/worker.js. post() receives every reply.
 * wrapSource may put a reader with its own limits around the opened Blob.
 * One search, one interval job and one export check run at a time. A newer one, or "stop", ends the older.
 */
export function fastaSession(post, wrapSource = source => source) {
  let source;
  let indexed;
  let searchRun = 0;
  let intervalRun = 0;
  let snapshotRun = 0;
  const reader = input => wrapSource(input, { onActivity: () => post({ type: 'activity' }) });
  const progress = (tag, fraction, state) => {
    const percent = Math.floor(fraction * 100);
    if (percent !== state.last) post({ type: 'progress', percent, chunkBytes: tag });
    state.last = percent;
  };
  return async function handle(data) {
    const { type, request } = data;
    try {
      if (type === 'open') {
        source = reader(data.source);
        const state = { last: -1 };
        indexed = await indexFasta(source, fraction => {
          const percent = Math.floor(fraction * 100);
          if (state.last !== percent) post({ type: 'progress', percent, chunkBytes: source.chunkBytes });
          state.last = percent;
        });
        const records = indexed.records.map(({ id, description, length, counts, canonical, gcPercent, ambiguous }) =>
          ({ id, description, length, counts, canonical, gcPercent, ambiguous }));
        post({ type: 'ready', request, result: { sha256: indexed.sha256, records } });
        return;
      }
      if (type === 'snapshot') {
        // Does not need an open index: the expected SHA-256 and size come with the request.
        const run = ++snapshotRun;
        const state = { last: -1 };
        const result = await sourceSnapshot(reader(data.source), {
          sha256: data.sha256, size: data.size, keepBytes: data.keepBytes,
          onProgress: fraction => progress('export', fraction, state), stopped: () => run !== snapshotRun });
        post({ type: 'snapshot', request, result });
        return;
      }
      if (type === 'stop') {
        if (data.what === 'search') searchRun += 1;
        else if (data.what === 'snapshot') snapshotRun += 1;
        else intervalRun += 1;
        post({ type: 'stopped', request, result: true });
        return;
      }
      const record = indexed?.records[data.recordIndex];
      if (!indexed || !['range', 'search', 'interval'].includes(type)) throw Error('Invalid worker command.');
      if (!record) throw Error('Unknown record.');
      if (type === 'range') {
        post({ type: 'range', request, result: await readRange(source, record, data.start, data.end) });
      } else if (type === 'search') {
        const run = ++searchRun;
        const state = { last: -1 };
        const result = await searchRecord(source, record, data.motif, {
          onProgress: fraction => progress('search', fraction, state), stopped: () => run !== searchRun });
        post({ type: 'search', request, result });
      } else {
        const run = ++intervalRun;
        const stopped = () => run !== intervalRun;
        const { start, end, mode, reverse = false, maxBases } = data;
        let result;
        if (mode === 'counts') {
          const state = { last: -1 };
          result = await intervalCounts(source, record, start, end, { onProgress: fraction => progress('interval', fraction, state), stopped });
        } else if (mode === 'text' || mode === 'fasta') {
          const forward = await intervalText(source, record, start, end, { maxBases, stopped });
          result = mode === 'fasta'
            ? new Blob([intervalFasta(record.id, start, end, forward, reverse)], { type: 'text/x-fasta' })
            : reverse ? reverseComplement(forward) : forward;
        } else throw Error('Invalid worker command.');
        post({ type: 'interval', request, result });
      }
    } catch (error) {
      post({ type: 'error', request, message: error instanceof Error ? error.message : 'File read failed.' });
    }
  };
}
