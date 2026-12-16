import { sha256 as hash256 } from './vendor/sha256.js';

// The schema revision and the producer build have independent lifecycles.
export const VERSION = '0.2.0';
export const BUILD = 'dnase-web-20261216.1';
const LEGACY_VERSION = '0.1.0';

const MAX_ANNOTATIONS = 1000;
const MAX_HISTORY = 1000;
const MAX_ID_BYTES = 128;
const MAX_LABEL_BYTES = 160;
const MAX_FILENAME_BYTES = 512;
const MAX_METADATA_BYTES = 1024 * 1024;
const MAX_SOURCE_BYTES = 8 * 1024 ** 3;
const MAX_COORDINATE = MAX_SOURCE_BYTES;
const MAGIC_TEXT = 'DNASEWS1';
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder('utf-8', { fatal: true });
const MAGIC = textEncoder.encode(MAGIC_TEXT);
const HEADER_BYTES = MAGIC.length + 4;

function fail(message) {
  throw new TypeError(message);
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function utf8Length(value) {
  return textEncoder.encode(value).byteLength;
}

function stringValue(value, name, maximum) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    fail(`${name} must be a non-empty string`);
  }
  // These values are shown as single lines in the UI and exported verbatim.
  if (/[\p{Cc}\p{Cs}\p{Bidi_Control}\u2028\u2029]/u.test(value)) {
    fail(`${name} contains a control character, line separator or invalid Unicode`);
  }
  if (utf8Length(value) > maximum) {
    throw new RangeError(`${name} exceeds its ${maximum}-byte limit`);
  }
  return value;
}

export function validateFilename(value) {
  const name = stringValue(value, 'filename', MAX_FILENAME_BYTES);
  if (/[/\\:]/u.test(name) || /^\.{1,2}$/u.test(name.trim())) {
    fail('Use a filename without a path, drive prefix or colon.');
  }
  return name;
}

function identifier(value, name) {
  return stringValue(value, name, MAX_ID_BYTES);
}

function digest(value, name = 'sha256') {
  const result = stringValue(value, name, 64);
  if (!/^[a-f\d]{64}$/iu.test(result)) {
    fail(`${name} must be a 64-character SHA-256 hexadecimal digest`);
  }
  return result.toLowerCase();
}

function integer(value, name, maximum = Number.MAX_SAFE_INTEGER) {
  if (!Number.isSafeInteger(value) || value < 0 || value > maximum) {
    throw new RangeError(`${name} must be a non-negative safe integer <= ${maximum}`);
  }
  return value;
}

function annotationShape(annotation, recordsById) {
  if (!isObject(annotation)) fail('annotation must be an object');
  const id = identifier(annotation.id, 'annotation id');
  const recordId = identifier(annotation.recordId, 'annotation recordId');
  const start = integer(annotation.start, 'annotation start', MAX_COORDINATE);
  const end = integer(annotation.end, 'annotation end', MAX_COORDINATE);
  if (start < 1 || end < start) {
    throw new RangeError('annotation coordinates must be 1-based, inclusive, and ordered');
  }
  if (recordsById) {
    const record = recordsById.get(recordId);
    if (!record) fail(`annotation ${id} references an unknown record`);
    if (end > record.length) {
      throw new RangeError(`annotation ${id} is outside record ${recordId}`);
    }
  }
  const label = stringValue(annotation.label, 'annotation label', MAX_LABEL_BYTES);
  return Object.freeze({ id, recordId, start, end, label });
}

function normalizeAnnotations(annotations, recordsById) {
  if (!Array.isArray(annotations)) fail('annotations must be an array');
  if (annotations.length > MAX_ANNOTATIONS) {
    throw new RangeError(`annotations exceed the ${MAX_ANNOTATIONS}-item limit`);
  }
  const seen = new Set();
  const result = [];
  for (const annotation of annotations) {
    const normalized = annotationShape(annotation, recordsById);
    if (seen.has(normalized.id)) fail(`duplicate annotation id: ${normalized.id}`);
    seen.add(normalized.id);
    result.push(normalized);
  }
  return result;
}

function normalizeRecords(records) {
  if (!Array.isArray(records)) fail('records must be an array');
  if (records.length > 10_000) throw new RangeError('records exceed the bounded record limit');
  const seen = new Set();
  const normalized = [];
  for (const record of records) {
    if (!isObject(record)) fail('each record must be an object');
    const id = identifier(record.id, 'record id');
    if (seen.has(id)) fail(`duplicate record id: ${id}`);
    seen.add(id);
    const length = integer(record.length, `record ${id} length`, MAX_COORDINATE);
    normalized.push(Object.freeze({ id, length }));
  }
  return normalized;
}

function recordMap(records) {
  return new Map(records.map((record) => [record.id, record]));
}

function cloneAnnotation(annotation) {
  return Object.freeze({ ...annotation });
}

function cloneAnnotations(annotations) {
  return Object.freeze(annotations.map(cloneAnnotation));
}

function sameDigest(left, right) {
  try {
    return digest(left) === digest(right);
  } catch {
    return false;
  }
}

function validateBlob(value, name) {
  if (
    !value ||
    typeof value.size !== 'number' ||
    !Number.isSafeInteger(value.size) ||
    typeof value.slice !== 'function' ||
    typeof value.arrayBuffer !== 'function'
  ) {
    fail(`${name} must be a Blob`);
  }
  return value;
}

function description(kind, annotation) {
  if (kind === 'add') return `Added annotation ${annotation.label} (${annotation.recordId}:${annotation.start}–${annotation.end})`;
  if (kind === 'rename') return `Renamed annotation ${annotation.label} (${annotation.recordId}:${annotation.start}–${annotation.end})`;
  return `Removed annotation ${annotation.label} (${annotation.recordId}:${annotation.start}–${annotation.end})`;
}

/**
 * A bounded command history for immutable source annotations.
 * The source record list and every public snapshot are copied and frozen.
 */
export class History {
  #records;
  #recordById;
  #items;
  #done = [];
  #undone = [];

  constructor(initialAnnotations = [], records = []) {
    this.#records = normalizeRecords(records);
    this.#recordById = recordMap(this.#records);
    this.#items = normalizeAnnotations(initialAnnotations, this.#recordById);
  }

  get items() {
    return cloneAnnotations(this.#items);
  }

  get entries() {
    return Object.freeze(this.#done.map((command) => command.description));
  }

  get canUndo() {
    return this.#done.length > 0;
  }

  get canRedo() {
    return this.#undone.length > 0;
  }

  #commit(command) {
    this.#done.push(command);
    if (this.#done.length > MAX_HISTORY) this.#done.shift();
    this.#undone = [];
  }

  #apply(command, forward) {
    if (command.kind === 'add') {
      if (forward) this.#items.splice(command.index, 0, command.annotation);
      else this.#items.splice(command.index, 1);
      return;
    }
    if (command.kind === 'remove') {
      if (forward) this.#items.splice(command.index, 1);
      else this.#items.splice(command.index, 0, command.annotation);
      return;
    }
    const index = this.#items.findIndex((item) => item.id === command.id);
    if (index < 0) fail(`annotation ${command.id} is no longer present`);
    this.#items[index] = forward ? command.after : command.before;
  }

  add(annotation) {
    const normalized = annotationShape(annotation, this.#recordById);
    if (this.#items.some((item) => item.id === normalized.id)) {
      fail(`duplicate annotation id: ${normalized.id}`);
    }
    if (this.#items.length >= MAX_ANNOTATIONS) {
      throw new RangeError(`annotations exceed the ${MAX_ANNOTATIONS}-item limit`);
    }
    const command = {
      kind: 'add',
      index: this.#items.length,
      annotation: normalized,
      description: description('add', normalized),
    };
    this.#apply(command, true);
    this.#commit(command);
    return cloneAnnotation(normalized);
  }

  rename(id, label) {
    const annotationId = identifier(id, 'annotation id');
    const index = this.#items.findIndex((item) => item.id === annotationId);
    if (index < 0) fail(`unknown annotation id: ${annotationId}`);
    const nextLabel = stringValue(label, 'annotation label', MAX_LABEL_BYTES);
    const before = this.#items[index];
    const after = Object.freeze({ ...before, label: nextLabel });
    const command = {
      kind: 'rename',
      id: annotationId,
      before,
      after,
      description: description('rename', after),
    };
    this.#apply(command, true);
    this.#commit(command);
    return cloneAnnotation(after);
  }

  remove(id) {
    const annotationId = identifier(id, 'annotation id');
    const index = this.#items.findIndex((item) => item.id === annotationId);
    if (index < 0) fail(`unknown annotation id: ${annotationId}`);
    const annotation = this.#items[index];
    const command = {
      kind: 'remove',
      index,
      annotation,
      description: description('remove', annotation),
    };
    this.#apply(command, true);
    this.#commit(command);
    return cloneAnnotation(annotation);
  }

  undo() {
    const command = this.#done.pop();
    if (!command) return false;
    this.#apply(command, false);
    this.#undone.push(command);
    return true;
  }

  redo() {
    const command = this.#undone.pop();
    if (!command) return false;
    this.#apply(command, true);
    this.#done.push(command);
    return true;
  }
}

function checkedFields(options) {
  if (!isObject(options)) fail('workspace metadata options must be an object');
  const filename = validateFilename(options.filename);
  const sha256 = digest(options.sha256);
  const sourceBytes = integer(options.sourceBytes, 'sourceBytes', MAX_SOURCE_BYTES);
  const annotations = normalizeAnnotations(options.annotations, undefined);
  return { filename, sha256, sourceBytes, annotations };
}

// Domain-separate revisions, stored metadata, and reports. Only bounded
// metadata and the existing fingerprint are hashed. Never read the source here.
function fingerprint(scope, payload) {
  const encoded = textEncoder.encode(JSON.stringify([scope, payload]));
  return Array.from(hash256(encoded), byte => byte.toString(16).padStart(2, '0')).join('');
}

/** Compare the current committed notes and file identity across producer builds. */
export function workspaceRevision(options) {
  return fingerprint('dnase.notes.v1', checkedFields(options));
}

function seal(scope, payload) {
  return { ...payload, integrity: { algorithm: 'SHA-256', digest: fingerprint(scope, payload) } };
}

function validUTC(value) {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)
    && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
}

function createdUTC(value = new Date().toISOString()) {
  if (!validUTC(value)) fail('createdUTC must be a UTC timestamp in ISO format with milliseconds.');
  return value;
}

function integrityFailure(scope) {
  fail(scope === 'workspace'
    ? 'Workspace metadata integrity check failed. The saved notes or file details may be damaged. Choose another backup.'
    : 'Report integrity check failed. Use an unchanged export.');
}

function unchecked(value, scope) {
  if (!isObject(value) || ![VERSION, LEGACY_VERSION].includes(value.version)) {
    fail('unsupported ' + scope + ' version');
  }
  if (value.version === LEGACY_VERSION) {
    // A partial or damaged new envelope must never silently take the legacy path.
    if (['build', 'createdUTC', 'integrity', 'revision'].some(key => Object.hasOwn(value, key))) integrityFailure(scope);
    return true;
  }
  if (!validUTC(value.createdUTC) || typeof value.build !== 'string' || !/^dnase-web-\d{8}\.[0-9]{1,10}$/.test(value.build) ||
      !isObject(value.integrity) || Object.keys(value.integrity).length !== 2 ||
      value.integrity.algorithm !== 'SHA-256' || typeof value.integrity.digest !== 'string' ||
      !/^[a-f0-9]{64}$/.test(value.integrity.digest)) integrityFailure(scope);
  return false;
}

/** Accept a parsed JSON export. A checksum does not establish authorship. */
export function verifyReportIntegrity(report) {
  const legacy = unchecked(report, 'report');
  if (!Array.isArray(report.records) || !isObject(report.rawFingerprint) ||
      report.rawFingerprint.algorithm !== 'SHA-256' || report.rawFingerprint.filename !== report.filename ||
      report.rawFingerprint.sha256 !== report.sha256) integrityFailure('report');
  if (!legacy) {
    const { integrity, ...payload } = report;
    if (fingerprint('dnase.report.v1', payload) !== integrity.digest) integrityFailure('report');
    const expected = report.sourceBytes === null ? null : workspaceRevision(report);
    if (report.revision !== expected) integrityFailure('report');
  }
  validateFilename(report.filename);
  digest(report.sha256);
  normalizeAnnotations(report.annotations, undefined);
  return legacy ? 'legacy-unchecked' : 'verified';
}

function metadataFor(sourceBlob, options) {
  if (!isObject(options)) fail('workspace metadata options must be an object');
  validateBlob(sourceBlob, 'sourceBlob');
  if (sourceBlob.size > MAX_SOURCE_BYTES) {
    throw new RangeError(`sourceBlob exceeds the ${MAX_SOURCE_BYTES}-byte limit`);
  }
  const fields = checkedFields({ filename: options.filename, sha256: options.sha256,
    sourceBytes: sourceBlob.size, annotations: options.annotations });
  return seal('dnase.workspace.v1', {
    version: VERSION, build: BUILD, createdUTC: createdUTC(options.createdUTC), ...fields,
  });
}

/**
 * Serializes metadata followed by the original FASTA Blob. The source Blob is
 * passed as a Blob part rather than expanded into an ArrayBuffer.
 */
export function packWorkspace(sourceBlob, options) {
  const metadata = metadataFor(sourceBlob, options);
  const metadataBytes = textEncoder.encode(JSON.stringify(metadata));
  if (metadataBytes.byteLength > MAX_METADATA_BYTES) {
    throw new RangeError(`workspace metadata exceeds the ${MAX_METADATA_BYTES}-byte limit`);
  }
  const lengthBytes = new Uint8Array(4);
  new DataView(lengthBytes.buffer).setUint32(0, metadataBytes.byteLength, false);
  return new Blob([MAGIC, lengthBytes, metadataBytes, sourceBlob], {
    type: 'application/vnd.dnase.workspace',
  });
}

function parseMetadata(value, bytes) {
  const legacy = unchecked(value, 'workspace');
  if (legacy) return checkedFields(value);
  const { integrity, ...payload } = value;
  if (fingerprint('dnase.workspace.v1', payload) !== integrity.digest) integrityFailure('workspace');
  const fields = checkedFields(value);
  // The new binary format has one exact encoding. Refuse duplicate keys,
  // ignored extension fields, ambiguous spellings, and other byte changes.
  const canonical = textEncoder.encode(JSON.stringify({
    version: VERSION, build: value.build, createdUTC: value.createdUTC, ...fields,
    integrity: { algorithm: 'SHA-256', digest: integrity.digest },
  }));
  if (canonical.byteLength !== bytes.byteLength || !canonical.every((byte, i) => byte === bytes[i])) {
    integrityFailure('workspace');
  }
  return fields;
}

/** Unpacks metadata and returns a Blob view of the original source bytes. */
export async function unpackWorkspace(blob) {
  validateBlob(blob, 'workspace blob');
  if (blob.size < HEADER_BYTES) fail('truncated workspace header');
  const header = new Uint8Array(await blob.slice(0, HEADER_BYTES).arrayBuffer());
  for (let index = 0; index < MAGIC.length; index += 1) {
    if (header[index] !== MAGIC[index]) fail('invalid workspace magic');
  }
  const metadataLength = new DataView(header.buffer, header.byteOffset + MAGIC.length, 4).getUint32(0, false);
  if (metadataLength > MAX_METADATA_BYTES) fail('workspace metadata length is too large');
  const sourceOffset = HEADER_BYTES + metadataLength;
  if (sourceOffset > blob.size) fail('truncated workspace metadata');
  const metadataBytes = new Uint8Array(await blob.slice(HEADER_BYTES, sourceOffset).arrayBuffer());
  let parsed;
  try {
    parsed = JSON.parse(textDecoder.decode(metadataBytes));
  } catch {
    fail('workspace metadata is not valid UTF-8 JSON');
  }
  const metadata = parseMetadata(parsed, metadataBytes);
  const sourceBytes = blob.size - sourceOffset;
  if (sourceBytes !== metadata.sourceBytes) fail('workspace source is truncated or has trailing bytes');
  if (sourceBytes > MAX_SOURCE_BYTES) fail('workspace source exceeds the size limit');
  return {
    sourceBlob: blob.slice(sourceOffset, blob.size),
    sourceBytes,
    version: parsed.version,
    build: parsed.build ?? null,
    createdUTC: parsed.createdUTC ?? null,
    metadataIntegrity: parsed.version === VERSION ? 'verified' : 'legacy-unchecked',
    revision: fingerprint('dnase.notes.v1', metadata),
    filename: metadata.filename,
    sha256: metadata.sha256,
    annotations: cloneAnnotations(metadata.annotations),
  };
}

function indexDigest(indexResult) {
  if (!isObject(indexResult)) fail('indexResult must be an object');
  return indexResult.sha256 ?? indexResult.digest;
}

/**
 * Restores annotations only after an independent index has supplied the same
 * SHA-256 and validated record identifiers and lengths.
 */
export function validateRestore(unpacked, indexResult) {
  if (!isObject(unpacked)) fail('unpacked workspace must be an object');
  validateBlob(unpacked.sourceBlob, 'unpacked sourceBlob');
  const expected = digest(unpacked.sha256);
  if (!sameDigest(expected, indexDigest(indexResult))) {
    fail('workspace SHA-256 does not match the independent index result');
  }
  const records = normalizeRecords(indexResult.records);
  const history = new History(unpacked.annotations, records);
  if (indexResult.sourceBytes !== undefined && indexResult.sourceBytes !== unpacked.sourceBlob.size) {
    fail('indexed source length does not match the workspace source');
  }
  return history;
}

function countValue(record, symbol, aliases = []) {
  const candidates = [];
  if (isObject(record.counts)) candidates.push(record.counts[symbol], record.counts[symbol.toLowerCase()]);
  candidates.push(record[symbol], record[symbol.toLowerCase()], record[`count${symbol}`], record[`count${symbol.toLowerCase()}`]);
  for (const alias of aliases) candidates.push(record[alias]);
  const value = candidates.find((candidate) => candidate !== undefined);
  if (value === undefined) return undefined;
  return integer(value, `${record.id} ${symbol} count`, MAX_COORDINATE);
}

function reportRecord(record) {
  const A = countValue(record, 'A');
  const C = countValue(record, 'C');
  const G = countValue(record, 'G');
  const T = countValue(record, 'T');
  const ambiguity = countValue(record, 'ambiguity', ['ambiguous', 'N', 'n', 'countAmbiguity']);
  if ([A, C, G, T, ambiguity].some((value) => value === undefined)) {
    fail(`record ${record.id} is missing exact A/C/G/T/ambiguity counts`);
  }
  const canonical = A + C + G + T;
  if (canonical + ambiguity !== record.length) {
    fail(`record ${record.id} counts do not equal its length`);
  }
  const denominator = canonical;
  const numerator = G + C;
  return {
    id: record.id,
    length: record.length,
    counts: { A, C, G, T, ambiguity },
    ...(record.counts && [...'ACGTRYSWKMBDHVN'].every(k => Number.isSafeInteger(record.counts[k])) ? { symbolCounts: Object.fromEntries([...'ACGTRYSWKMBDHVN'].map(k => [k,record.counts[k]])) } : {}),
    gc: { numerator, denominator, percent: denominator === 0 ? null : (numerator / denominator) * 100 },
  };
}

function sumCounts(summaries) {
  const total = { A: 0, C: 0, G: 0, T: 0, ambiguity: 0, length: 0 };
  for (const summary of summaries) {
    total.length += summary.length;
    for (const symbol of ['A', 'C', 'G', 'T', 'ambiguity']) total[symbol] += summary.counts[symbol];
  }
  return total;
}

/** Creates a JSON-safe report without sequences or private index arrays. */
export function makeReport(input, annotations) {
  if (!isObject(input)) fail('report input must be an object');
  const filename = validateFilename(input.filename);
  const sha256 = digest(input.sha256);
  const sourceRecords = input.records;
  const records = normalizeRecords(sourceRecords);
  const normalizedAnnotations = normalizeAnnotations(annotations, recordMap(records));
  const recordSummaries = records.map((record, index) =>
    reportRecord({ ...sourceRecords[index], id: record.id, length: record.length }),
  );
  const totals = sumCounts(recordSummaries);
  const denominator = totals.A + totals.C + totals.G + totals.T;
  const numerator = totals.G + totals.C;
  const sourceBytes = input.sourceBytes === undefined ? null : integer(input.sourceBytes, 'sourceBytes', MAX_SOURCE_BYTES);
  const revision = sourceBytes === null ? null : workspaceRevision({
    filename, sha256, sourceBytes, annotations: normalizedAnnotations,
  });
  return seal('dnase.report.v1', {
    version: VERSION,
    build: BUILD,
    createdUTC: createdUTC(input.createdUTC),
    sourceBytes,
    revision,
    filename,
    sha256,
    rawFingerprint: { algorithm: 'SHA-256', filename, sha256 },
    coordinates: '1-based inclusive',
    rules: {
      coordinates: 'starts and ends are 1-based and inclusive',
      counts: 'A/C/G/T are canonical symbols; ambiguity is all non-canonical IUPAC DNA symbols',
      gc: {
        numerator: 'G + C',
        denominator: 'A + C + G + T',
        undefinedWhen: 'denominator is zero',
        formula: '100 * (G + C) / (A + C + G + T)',
        unit: 'percent',
        canonicalOnly: true,
      },
    },
    identifiers: {
      records: records.map((record) => record.id),
      annotations: normalizedAnnotations.map((annotation) => annotation.id),
    },
    counts: {
      records: records.length,
      annotations: normalizedAnnotations.length,
      length: totals.length,
      A: totals.A,
      C: totals.C,
      G: totals.G,
      T: totals.T,
      ambiguity: totals.ambiguity,
      gc: { numerator, denominator, percent: denominator === 0 ? null : (numerator / denominator) * 100 },
    },
    records: recordSummaries,
    annotations: normalizedAnnotations.map((annotation) => ({ ...annotation })),
  });
}
