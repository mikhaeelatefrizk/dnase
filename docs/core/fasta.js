import { SHA256 } from './vendor/sha256.js';

export const FASTA_LIMITS = Object.freeze({
  maxBytes: Number.MAX_SAFE_INTEGER,
  recordIndexBudget: 256 * 1024 * 1024,
  checkpointBudget: 1_048_576,
  maxHeaderBytes: 8_192,
  maxIdentifierBytes: 128,
  maxRangeBases: 4_096,
  checkpointBases: 4_096,
  readChunkBytes: 64 * 1024,
  indexChunkBytes: 1024 * 1024,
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
    if ((byte < 0x20 && byte !== 0x09) || byte > 0x7e) {
      fail('Description must use printable ASCII, spaces, or tabs', lineStart + i);
    }
  }
  return {
    id,
    description: headerText(bytes, cursor, descriptionEnd),
  };
}

function makeRecord(header, spacing) {
  // Each byte counter stays within the exactly addressable file size.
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
    _spacing: spacing,
    _nextCheckpoint: 1,
    _sequenceStart: null,
  };
}

function finishRecord(state, recordNumber) {
  if (!state) return null;
  if (state.length === 0) fail(`Record ${recordNumber} has an empty sequence`);
  const counts = Object.fromEntries([...IUPAC_SYMBOLS].map((s,i) => [s,state.counts[i]]));
  state.canonical = counts.A + counts.C + counts.G + counts.T;
  state.ambiguous = state.length - state.canonical;
  const gc = counts.G + counts.C;
  state.gcPercent = state.canonical === 0 ? null : (gc / state.canonical) * 100;
  const index = {
    checkpoints: state._checkpoints,
    spacing: state._spacing,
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
    state._nextCheckpoint += state._spacing;
  }
  state.counts[code] += 1;
  state.length += 1;
}

/**
 * Index a strict, uncompressed ASCII FASTA Blob without materializing the file.
 * Headers are bounded; sequence bytes are counted directly as they stream past,
 * so an unwrapped megabase or gigabase contig is not collected as one line.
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
  let lineKind = 0;
  let lineHasData = false;
  let pendingCR = false;
  let current = null;
  let sawLine = false;
  let recordNumber = 0;
  let recordIndexBytes = 0;
  // Bound secondary offsets independently of the estimated header budget.
  const spacing = Math.max(FASTA_LIMITS.checkpointBases, Math.ceil(blob.size / FASTA_LIMITS.checkpointBudget));

  await onProgress(0);
  const processLine = () => {
    if (!lineHasData) fail('Blank lines are not allowed', lineStart);
    sawLine = true;
    if (lineKind === 1) {
      if (current) records.push(finishRecord(current, recordNumber));
      recordNumber += 1;
      // Reserve space per entry, including copies of the complete header.
      recordIndexBytes += 2048 + 2 * lineLength;
      if (recordIndexBytes > FASTA_LIMITS.recordIndexBudget) {
        fail('The estimated record index exceeds 256 MiB. Open a smaller collection', lineStart);
      }
      current = makeRecord(parseHeader(header, lineStart, lineLength, identifiers), spacing);
    }
    lineLength = 0;
    lineKind = 0;
    lineHasData = false;
  };

  for (let offset = 0; offset < blob.size; offset += FASTA_LIMITS.indexChunkBytes) {
    const end = Math.min(blob.size, offset + FASTA_LIMITS.indexChunkBytes);
    const bytes = await readBytes(blob, offset, end);
    hash.update(bytes);
    for (let i = 0; i < bytes.length; i += 1) {
      const byte = bytes[i];
      const absolute = offset + i;
      if (byte > 0x7f) fail('Input contains non-ASCII bytes', absolute);
      if (byte === 0x0a) {
        processLine();
        pendingCR = false;
        lineStart = absolute + 1;
      } else if (byte === 0x0d) {
        if (pendingCR) fail('Carriage return must be followed by line feed', absolute);
        pendingCR = true;
      } else {
        if (pendingCR) fail('Carriage return must be followed by line feed', absolute - 1);
        if (!lineHasData) {
          lineHasData = true;
          if (byte === 0x3e) {
            lineKind = 1;
            header[0] = byte;
            lineLength = 1;
          } else {
            lineKind = 2;
            addSequenceByte(current, byte, absolute);
          }
        } else if (lineKind === 1) {
          if (lineLength >= header.length) fail(`Header exceeds the ${FASTA_LIMITS.maxHeaderBytes}-byte limit`, lineStart);
          header[lineLength] = byte;
          lineLength += 1;
        } else {
          addSequenceByte(current, byte, absolute);
        }
      }
    }
    await onProgress(end / blob.size);
  }

  if (pendingCR) fail('Input ends with a bare carriage return', blob.size - 1);
  if (lineHasData) processLine();
  if (!sawLine || !current) fail('FASTA input contains no records');
  records.push(finishRecord(current, recordNumber));

  const digest = hash.digest();
  for (const record of records) record._index.fileSize = blob.size;
  return { sha256: hex(digest), records };
}

function findCheckpoint(index, start) {
  const slot = Math.floor((start - 1) / index.spacing);
  return {position: 1 + slot * index.spacing, byteOffset: index.checkpoints[slot]};
}

/**
 * Read a 1-based inclusive sequence window. The requested window is limited
 * to 4,096 bases and is normalized to uppercase IUPAC symbols.
 */
export async function readRange(blob, record, start, end) {
  assertBlob(blob);
  if (!record || !record._index) throw new TypeError('record is not an indexFasta() record');
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 1 || end < start) {
    throw new RangeError('start and end must be 1-based inclusive safe integers');
  }
  if (end > record.length) throw new RangeError(`Range ends beyond record length ${record.length}`);
  if (end - start + 1 > FASTA_LIMITS.maxRangeBases) {
    throw new RangeError(`readRange is limited to ${FASTA_LIMITS.maxRangeBases} bases`);
  }

  if (record._index.fileSize !== blob.size) fail('The source size changed. Reopen the original file.');
  const checkpoint = findCheckpoint(record._index, start);
  let rawOffset = checkpoint.byteOffset;
  let position = checkpoint.position;
  let output = '';
  while (position <= end) {
    const rawEnd = Math.min(blob.size, rawOffset + FASTA_LIMITS.readChunkBytes);
    if (rawEnd <= rawOffset) throw new FastaError('Range index ended before the requested sequence');
    const bytes = await readBytes(blob, rawOffset, rawEnd);
    for (const byte of bytes) {
      if (byte === 0x0a || byte === 0x0d) continue;
      const code = byte < 128 ? SYMBOL_CODE[byte] : -1;
      if (code < 0) throw new FastaError('Range index encountered an invalid sequence byte', rawOffset);
      if (position >= start) output += IUPAC_SYMBOLS[code];
      position += 1;
      if (position > end) return output;
    }
    rawOffset = rawEnd;
  }
  throw new FastaError('Range index ended before the requested sequence');
}
