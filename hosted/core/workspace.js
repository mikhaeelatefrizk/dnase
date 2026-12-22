import { sha256 as hash256 } from './vendor/sha256.js';

// The schema revision and the producer build have independent lifecycles.
export const VERSION = '0.2.0';
export const BUILD = 'dnase-web-20261222.10';
const LEGACY_VERSION = '0.1.0';

const MAX_ANNOTATIONS = 1000;
const MAX_HISTORY = 1000;
const MAX_ID_BYTES = 128;
const MAX_LABEL_BYTES = 160;
const MAX_FILENAME_BYTES = 512;
const MAX_METADATA_BYTES = 1024 * 1024;
const MAX_SOURCE_BYTES = Number.MAX_SAFE_INTEGER;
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

// Spaces, format characters and fillers that draw nothing. A label made only of
// these would show as an empty button and an empty field in every export.
// U+FFFC (object replacement) and U+1D159 (musical null notehead) have no glyph either.
// Combining marks are taken out too: a mark with no letter under it is not a readable label.
const INVISIBLE = /[\s\p{Z}\p{Cc}\p{Cf}\p{M}\p{Default_Ignorable_Code_Point}\u2800\uFFFC\u{1D159}]/gu;
// Format characters that do draw a glyph: the Arabic, Syriac and Kaithi signs
// that Unicode lists as Prepended_Concatenation_Mark.
const DRAWN_FORMAT = /[\u0600-\u0605\u06DD\u070F\u0890\u0891\u08E2\u{110BD}\u{110CD}]/u;

/** True when the text has at least one character that draws something. */
export function hasVisibleText(value) {
  return typeof value === 'string' && (DRAWN_FORMAT.test(value) || value.replace(INVISIBLE, '').length > 0);
}

// New and renamed labels must be visible. Stored labels stay readable so that
// an older workspace or draft still opens.
function newLabel(value) {
  const label = stringValue(value, 'annotation label', MAX_LABEL_BYTES);
  if (!hasVisibleText(label)) fail('annotation label must contain visible text');
  return label;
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

function annotationShape(annotation, recordsById, created = false) {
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
  const label = created ? newLabel(annotation.label) : stringValue(annotation.label, 'annotation label', MAX_LABEL_BYTES);
  // Optional. Absent means the strand is not stated, and the stored object has no such key.
  const strand = annotation.strand;
  if (strand === undefined) return Object.freeze({ id, recordId, start, end, label });
  if (strand !== '+' && strand !== '-') fail('annotation strand must be "+" or "-" when present');
  return Object.freeze({ id, recordId, start, end, label, strand });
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
  const result = new Map();
  for (const record of records) result.set(record.id, record);
  return result;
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
    !Number.isSafeInteger(value.size) || value.size < 0 ||
    typeof value.slice !== 'function' ||
    typeof value.arrayBuffer !== 'function'
  ) {
    fail(`${name} must be a Blob`);
  }
  return value;
}

function description(kind, annotation) {
  if (kind === 'batch') return annotation;
  if (kind === 'add') return `Added annotation ${annotation.label} (${annotation.recordId}:${annotation.start}–${annotation.end})`;
  if (kind === 'rename') return `Renamed annotation ${annotation.label} (${annotation.recordId}:${annotation.start}–${annotation.end})`;
  return `Removed annotation ${annotation.label} (${annotation.recordId}:${annotation.start}–${annotation.end})`;
}

function commandTarget(command) {
  if (!command) return null;
  const annotation = command.kind === 'rename' ? command.after : command.kind === 'batch' ? command.annotations[0] : command.annotation;
  return Object.freeze({
    kind: command.kind,
    // An import is one step that holds many annotations. The record and range are those of its first one.
    ...(command.kind === 'batch' ? { count: command.annotations.length, source: command.source } : {}),
    recordId: annotation.recordId,
    start: annotation.start,
    end: annotation.end,
    label: annotation.label,
    previousLabel: command.kind === 'rename' ? command.before.label : null,
  });
}

/**
 * One plain sentence for the status line after undo or redo. `target` is the
 * value of undoTarget or redoTarget read before the call.
 */
export function historyMessage(target, redo = false) {
  if (target.kind === 'batch') {
    const what = `the import of ${target.count} annotation${target.count === 1 ? '' : 's'} from ${target.source}`;
    return redo ? `Redone: ${what} is back.` : `Undone: ${what} was taken out.`;
  }
  const where = `(record ${target.recordId}, ${target.start}–${target.end})`;
  const name = `“${target.label}”`;
  if (target.kind === 'rename') {
    return redo
      ? `Redone: annotation ${where} is named ${name} again.`
      : `Undone: annotation ${where} is named “${target.previousLabel}” again, not ${name}.`;
  }
  const present = (target.kind === 'add') === redo;
  return `${redo ? 'Redone' : 'Undone'}: annotation ${name} ${where} ${present ? 'is back' : 'was taken out'}.`;
}

/**
 * Where annotations begin, end or continue inside one viewer page. Positions
 * are 1-based and inclusive, like every other coordinate.
 */
export function pageMarks(annotations, recordId, start, end) {
  const inside = annotations.filter(a => a.recordId === recordId && a.start <= end && a.end >= start);
  return {
    covers: position => inside.some(a => a.start <= position && a.end >= position),
    startsAt: position => inside.filter(a => a.start === position),
    endsAt: position => inside.filter(a => a.end === position),
    continuing: inside.filter(a => a.start < start),
  };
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
  #dropped = 0;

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

  /** The edit that undo() would reverse next, or null. */
  get undoTarget() {
    return commandTarget(this.#done.at(-1));
  }

  /** The edit that redo() would apply again next, or null. */
  get redoTarget() {
    return commandTarget(this.#undone.at(-1));
  }

  /**
   * How many of the oldest steps were dropped so far because the history holds
   * at most 1,000. A dropped step can no longer be undone.
   */
  get dropped() {
    return this.#dropped;
  }

  #commit(command) {
    this.#done.push(command);
    if (this.#done.length > MAX_HISTORY) { this.#done.shift(); this.#dropped += 1; }
    this.#undone = [];
  }

  #apply(command, forward) {
    if (command.kind === 'add') {
      if (forward) this.#items.splice(command.index, 0, command.annotation);
      else this.#items.splice(command.index, 1);
      return;
    }
    if (command.kind === 'batch') {
      if (forward) this.#items.splice(command.index, 0, ...command.annotations);
      else this.#items.splice(command.index, command.annotations.length);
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

  /** A label typed by a person loses the spaces at its ends, so that every export can carry it exactly. */
  add(annotation) {
    const typed = isObject(annotation) && typeof annotation.label === 'string' ? { ...annotation, label: annotation.label.trim() } : annotation;
    return this.#add(annotationShape(typed, this.#recordById, true));
  }

  /**
   * Add every annotation of one import as a single step: one undo() takes them
   * all out and one redo() puts them back. Nothing is added unless all of them
   * fit. Labels are kept as given. source names the import in the history.
   */
  addAll(annotations, source = 'a file') {
    if (!Array.isArray(annotations) || annotations.length === 0) fail('an import must hold at least one annotation');
    const what = stringValue(source, 'import source', MAX_FILENAME_BYTES);
    const ids = new Set(this.#items.map(item => item.id));
    const shaped = annotations.map(annotation => {
      const normalized = annotationShape(annotation, this.#recordById, true);
      if (ids.has(normalized.id)) fail(`duplicate annotation id: ${normalized.id}`);
      ids.add(normalized.id);
      return normalized;
    });
    if (this.#items.length + shaped.length > MAX_ANNOTATIONS) {
      throw new RangeError(`annotations exceed the ${MAX_ANNOTATIONS}-item limit`);
    }
    const command = {
      kind: 'batch',
      index: this.#items.length,
      annotations: shaped,
      source: what,
      description: description('batch', `Imported ${shaped.length} annotation${shaped.length === 1 ? '' : 's'} from ${what}`),
    };
    this.#apply(command, true);
    this.#commit(command);
    return shaped.length;
  }

  #add(normalized) {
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

  /** Add an annotation that an earlier export already accepted. Undoable like add(). */
  restore(annotation) {
    return this.#add(annotationShape(annotation, this.#recordById));
  }

  rename(id, label) {
    const annotationId = identifier(id, 'annotation id');
    const index = this.#items.findIndex((item) => item.id === annotationId);
    if (index < 0) fail(`unknown annotation id: ${annotationId}`);
    const nextLabel = newLabel(typeof label === 'string' ? label.trim() : label);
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
  if (scope === REPORT_SCOPE) return reportFingerprint(payload);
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

// Keep the existing JSON format and checksum byte order. A report can contain
// a long array of summaries even when the input itself is tiny.
export const REPORT_BYTES = 320 * 1024 ** 2;
const REPORT_BLOCK = 256 * 1024;
const REPORT_SCOPE = 'dnase.report.v1';

function* reportParts(value) {
  let part = '{', comma = '';
  for (const key of Object.keys(value)) {
    const item = value[key];
    if (item === undefined) continue;
    part += comma + JSON.stringify(key) + ':';
    comma = ',';
    if (key !== 'records' || !Array.isArray(item)) {
      part += JSON.stringify(item);
      continue;
    }
    part += '[';
    for (let i = 0; i < item.length; i++) {
      part += (i ? ',' : '') + JSON.stringify(item[i]);
      if (part.length >= REPORT_BLOCK) { yield part; part = ''; }
    }
    part += ']';
  }
  yield part + '}';
}

function reportFingerprint(payload) {
  const hash = hash256.create();
  hash.update(textEncoder.encode('["' + REPORT_SCOPE + '",'));
  for (const part of reportParts(payload)) hash.update(textEncoder.encode(part));
  return hexReport(hash.update(textEncoder.encode(']')).digest());
}

function hexReport(bytes) {
  return Array.from(bytes, v => v.toString(16).padStart(2, '0')).join('');
}

/** Return one ordinary JSON file, with bounded groups of rows in large exports. */
export function reportDownload(report) {
  const parts = report.records.length > 10000 ? [...reportParts(report)] : [JSON.stringify(report, null, 2)];
  const blob = new Blob([...parts, '\n'], { type: 'application/json' });
  if (blob.size > REPORT_BYTES) fail('The JSON report exceeds 320 MiB. Save the workspace instead.');
  return blob;
}

// Reject duplicate fields or alternate object representations at every size.
// JSON.parse validates structure and escaping. Whitespace may vary between tokens.
export function parseExportPart(raw) {
  const value = JSON.parse(raw);
  const compact = JSON.stringify(value);
  let j = 0, quoted = false, escaped = false;
  for (let i = 0; i < raw.length; ++i) {
    const c = raw[i];
    if (!quoted && (c === ' ' || c === '\n' || c === '\t' || c === '\r')) continue;
    if (c !== compact[j++]) integrityFailure('report');
    if (escaped) escaped = false;
    else if (quoted && c === '\\') escaped = true;
    else if (c === '"') quoted = !quoted;
  }
  if (j !== compact.length) integrityFailure('report');
  return value;
}

// Standalone 0.1.0 reports are unsealed. Recognize only that envelope and
// check its cross-references without retaining the row summaries. Mirror the
// standalone writer's 256 MiB index estimate when tracking IDs and lengths.
function legacyReportRows(header) {
  const fields = ['version','filename','sha256','rawFingerprint','coordinates','rules','identifiers','counts','records'];
  if (fields.some(key => !Object.hasOwn(header, key)) ||
      Object.keys(header).some(key => key !== 'annotations' && !fields.includes(key)) ||
      typeof header.coordinates !== 'string' || !isObject(header.rules) ||
      !Array.isArray(header.identifiers?.records) || !Array.isArray(header.identifiers.annotations) ||
      header.counts?.records !== header.identifiers.records.length || !header.counts.records ||
      header.counts.annotations !== header.identifiers.annotations.length ||
      header.counts.annotations > MAX_ANNOTATIONS) integrityFailure('report');
  const rowFields = new Set(['id','length','counts','symbolCounts','gc']);
  const lengths = new Map();
  let estimated = 0, total = 0;
  return {
    add(row) {
      if (!isObject(row) || row.id !== header.identifiers.records[lengths.size] ||
          lengths.has(row.id) || !isObject(row.counts) || !isObject(row.gc) ||
          Object.keys(row).some(key => !rowFields.has(key)) ||
          (Object.hasOwn(row, 'symbolCounts') && !isObject(row.symbolCounts))) integrityFailure('report');
      const id = identifier(row.id, 'record id');
      const length = integer(row.length, 'record length', MAX_COORDINATE);
      estimated += 2048 + 2 * utf8Length(id);
      if (estimated > 256 * 1024 ** 2) integrityFailure('report');
      total = integer(total + length, 'total length');
      lengths.set(id, {length});
    },
    finish(notes) {
      if (lengths.size !== header.counts.records || total !== header.counts.length ||
          !Array.isArray(notes) || notes.length !== header.counts.annotations ||
          notes.some((note, i) => note?.id !== header.identifiers.annotations[i])) integrityFailure('report');
      normalizeAnnotations(notes, lengths);
    },
  };
}

/**
 * Check a large, original download in its worker. Keep the bounded index,
 * one row, a checksum batch and the trailer. The scanner locates boundaries
 * outside strings. JSON.parse handles each complete piece, including the
 * nested identifier array. No row data or user labels are posted to the UI.
 */
export async function verifyLargeReport(blob, progress = () => {}) {
  if (!Number.isSafeInteger(blob.size) || blob.size <= 0 || blob.size > REPORT_BYTES) integrityFailure('report');
  const hash = hash256.create();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let buffer = '', batch = '', count = 0, header, legacyRows;
  let depth = 0, quoted = false, escaped = false, state = 'head';
  const flush = () => { hash.update(textEncoder.encode(batch)); batch = ''; };
  for (let offset = 0; offset < blob.size;) {
    const end = Math.min(blob.size, offset + REPORT_BLOCK);
    const bytes = await blob.slice(offset, end).arrayBuffer();
    if (bytes.byteLength !== end - offset) integrityFailure('report');
    const chunk = decoder.decode(bytes, { stream: end < blob.size });
    let start = 0;
    for (let i = 0; i < chunk.length; ++i) {
      const c = chunk[i];
      if (quoted) {
        if (escaped) escaped = false;
        else if (c === '\\') escaped = true;
        else if (c === '"') quoted = false;
        continue;
      }
      if (c === '"') { quoted = true; continue; }
      if (state === 'head' && depth === 1 && c === '[') {
        // In both supported formats the first top-level array is records.
        const raw = buffer + chunk.slice(start, i + 1) + ']}';
        header = parseExportPart(raw);
        if (Object.keys(header).at(-1) !== 'records' || !Array.isArray(header.identifiers?.records) ||
            !Number.isSafeInteger(header.counts?.records) || header.counts.records !== header.identifiers.records.length ||
            Object.hasOwn(header, 'annotations') || Object.hasOwn(header, 'integrity')) integrityFailure('report');
        if (header.version === LEGACY_VERSION) {
          legacyRows = legacyReportRows(header);
        } else {
          batch = '["' + REPORT_SCOPE + '",' + JSON.stringify(header).slice(0, -2);
          flush();
        }
        buffer = '';
        start = i + 1;
        state = 'rows';
      } else if (state === 'rows' && depth === 2 && (c === ',' || c === ']')) {
        const raw = buffer + chunk.slice(start, i);
        if (raw.length > 65536) integrityFailure('report');
        const row = parseExportPart(raw);
        if (!isObject(row) || typeof row.id !== 'string' ||
            row.id !== header.identifiers.records[count]) integrityFailure('report');
        if (legacyRows) legacyRows.add(row);
        else {
          batch += (count ? ',' : '') + JSON.stringify(row);
          if (batch.length >= REPORT_BLOCK) flush();
        }
        count++;
        buffer = '';
        start = i + 1;
        if (c === ']') state = 'tail';
      }
      if (c === '{' || c === '[') depth++;
      if (c === '}' || c === ']') depth--;
      if (depth < 0 || depth > 16) integrityFailure('report');
    }
    buffer += chunk.slice(start);
    const limit = state === 'head' ? 32 * 1024 ** 2 : state === 'rows' ? 65536 : 2 * 1024 ** 2;
    if (buffer.length > limit) integrityFailure('report');
    offset = end;
    progress(Math.floor(100 * end / blob.size));
  }
  if (state !== 'tail' || depth || quoted || !count || count !== header.counts.records) integrityFailure('report');
  const tail = parseExportPart('{"records":[]' + buffer);
  const expected = legacyRows ? 'records,annotations' : 'records,annotations,integrity';
  if (Object.keys(tail).join(',') !== expected || !Array.isArray(tail.annotations) ||
      tail.annotations.length !== header.counts.annotations) integrityFailure('report');
  if (legacyRows) {
    const report = { ...header, annotations: tail.annotations };
    const state = verifyReportFields(report, unchecked(report, 'report'), legacyRows);
    return { kind:'report', state, sha256:report.sha256, count:report.annotations.length };
  }
  const report = { ...header, annotations: tail.annotations, integrity: tail.integrity };
  batch += '],"annotations":' + JSON.stringify(tail.annotations) + '}]';
  flush();
  if (unchecked(report, 'report') || hexReport(hash.digest()) !== report.integrity.digest) integrityFailure('report');
  verifyReportFields(report, false);
  return { kind:'report', state:'verified', revision:report.revision, sha256:report.sha256,
    createdUTC:report.createdUTC, build:report.build, count:report.annotations.length };
}

/** Accept a parsed JSON export. A checksum does not establish authorship. */
export function verifyReportIntegrity(report) {
  const legacy = unchecked(report, 'report');
  if (!legacy) {
    const { integrity, ...payload } = report;
    if (fingerprint(REPORT_SCOPE, payload) !== integrity.digest) integrityFailure('report');
  }
  return verifyReportFields(report, legacy);
}

function verifyReportFields(report, legacy, streamedRows) {
  if (!Array.isArray(report.records) || !isObject(report.rawFingerprint) ||
      report.rawFingerprint.algorithm !== 'SHA-256' || report.rawFingerprint.filename !== report.filename ||
      report.rawFingerprint.sha256 !== report.sha256) integrityFailure('report');
  if (!legacy) {
    const expected = report.sourceBytes === null ? null : workspaceRevision(report);
    if (report.revision !== expected) integrityFailure('report');
  }
  validateFilename(report.filename);
  digest(report.sha256);
  if (legacy) {
    const rows = streamedRows ?? legacyReportRows(report);
    if (!streamedRows) for (const row of report.records) rows.add(row);
    rows.finish(report.annotations);
  } else normalizeAnnotations(report.annotations, undefined);
  return legacy ? 'legacy-unchecked' : 'verified';
}

function metadataFor(sourceBlob, options) {
  if (!isObject(options)) fail('workspace metadata options must be an object');
  validateBlob(sourceBlob, 'sourceBlob');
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
  const expected = HEADER_BYTES + metadataBytes.byteLength + sourceBlob.size;
  if (!Number.isSafeInteger(expected)) throw new RangeError('The workspace is too large for exact byte offsets. Save notes instead.');
  const lengthBytes = new Uint8Array(4);
  new DataView(lengthBytes.buffer).setUint32(0, metadataBytes.byteLength, false);
  const packed = new Blob([MAGIC, lengthBytes, metadataBytes, sourceBlob], {
    type: 'application/vnd.dnase.workspace',
  });
  if (packed.size !== expected) fail('The browser could not assemble the full workspace. Save notes instead.');
  return packed;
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

const UNCHECKED = 'The original file was not checked against its SHA-256, or the check failed. No workspace was written.';

/**
 * The only way the workbench writes a workspace. check is the result of
 * sourceSnapshot() in fasta.js for the same Blob: the whole file was read again
 * and its SHA-256 and size equal the values recorded when it was indexed. When
 * the check kept a copy of the bytes it hashed, the workspace is built from that
 * copy and the file is not read a second time. Anything else is refused.
 */
export function packCheckedWorkspace(sourceBlob, check, options) {
  validateBlob(sourceBlob, 'sourceBlob');
  if (!isObject(options)) fail('workspace metadata options must be an object');
  if (!isObject(check) || check.match !== true || !sameDigest(check.sha256, options.sha256) || check.bytes !== sourceBlob.size) {
    fail(UNCHECKED);
  }
  if (check.copy === null || check.copy === undefined) return packWorkspace(sourceBlob, options);
  validateBlob(check.copy, 'checked copy');
  if (check.copy.size !== check.bytes) fail(UNCHECKED);
  return packWorkspace(check.copy, options);
}

// Count property separators outside strings before and after JSON parsing.
// Each repeated field removes at least one separator, even if the same key
// was spelled using a Unicode escape. Comparing counts permits harmless
// whitespace and escaping in older exports. Input is bounded by the caller.
function fieldCount(text) {
  let count = 0, quoted = false;
  for (let i = 0; i < text.length; i++) {
    if (quoted && text[i] === '\\') i++;
    else if (text[i] === '"') quoted = !quoted;
    else if (!quoted && text[i] === ':') count++;
  }
  return count;
}

export function decodeMetadata(bytes, label = 'workspace metadata') {
  let raw, parsed, compact;
  try {
    raw = textDecoder.decode(bytes);
    parsed = JSON.parse(raw);
    compact = JSON.stringify(parsed);
  } catch {
    fail(label + ' is not valid UTF-8 JSON');
  }
  if (fieldCount(raw) !== fieldCount(compact)) {
    fail('Duplicate fields in ' + label + '. Choose an unchanged export.');
  }
  return parsed;
}

/** Unpacks metadata and returns a Blob view of the original source bytes. */
export async function unpackWorkspace(blob) {
  validateBlob(blob, 'workspace blob');
  if (blob.size < HEADER_BYTES) fail('truncated workspace header');
  const header = new Uint8Array(await blob.slice(0, HEADER_BYTES).arrayBuffer());
  if (header.byteLength !== HEADER_BYTES) fail('truncated workspace header');
  for (let index = 0; index < MAGIC.length; index += 1) {
    if (header[index] !== MAGIC[index]) fail('invalid workspace magic');
  }
  const metadataLength = new DataView(header.buffer, header.byteOffset + MAGIC.length, 4).getUint32(0, false);
  if (metadataLength > MAX_METADATA_BYTES) fail('workspace metadata length is too large');
  const sourceOffset = HEADER_BYTES + metadataLength;
  if (sourceOffset > blob.size) fail('truncated workspace metadata');
  const metadataBytes = new Uint8Array(await blob.slice(HEADER_BYTES, sourceOffset).arrayBuffer());
  if (metadataBytes.byteLength !== metadataLength) fail('truncated workspace metadata');
  const parsed = decodeMetadata(metadataBytes);
  const metadata = parseMetadata(parsed, metadataBytes);
  const sourceBytes = blob.size - sourceOffset;
  if (sourceBytes !== metadata.sourceBytes) fail('workspace source is truncated or has trailing bytes');
  const sourceBlob = blob.slice(sourceOffset, blob.size);
  if (sourceBlob.size !== sourceBytes) fail('workspace source is truncated or has trailing bytes');
  return {
    sourceBlob,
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

const NOTES_KIND = 'dnase-notes';
const NOTES_KEYS = ['kind', 'version', 'build', 'createdUTC', 'filename', 'sha256', 'sourceBytes', 'annotations', 'integrity'];

/**
 * Annotations and file identity without the original bytes. For the case where
 * the original file can no longer be read and a workspace cannot be written.
 */
export function packNotes(options) {
  if (!isObject(options)) fail('notes options must be an object');
  const fields = checkedFields(options);
  return seal('dnase.notesfile.v1', {
    kind: NOTES_KIND, version: VERSION, build: BUILD, createdUTC: createdUTC(options.createdUTC), ...fields,
  });
}

/** Check a parsed notes file. Throws unless the envelope and checksum are intact. */
export function readNotes(value) {
  if (!isObject(value) || value.kind !== NOTES_KIND) fail('This is not a DNAse notes file.');
  if (value.version !== VERSION) fail('unsupported notes file version');
  const damagedNotes = 'Notes file integrity check failed. Use an unchanged export.';
  let fields;
  try {
    unchecked(value, 'report');
    fields = checkedFields(value);
  } catch {
    fail(damagedNotes);
  }
  const { integrity, ...payload } = value;
  const keys = Object.keys(value);
  if (keys.length !== NOTES_KEYS.length || keys.some((key, i) => key !== NOTES_KEYS[i]) ||
      fingerprint('dnase.notesfile.v1', payload) !== integrity.digest) fail(damagedNotes);
  return {
    filename: fields.filename,
    sha256: fields.sha256,
    sourceBytes: fields.sourceBytes,
    annotations: cloneAnnotations(fields.annotations),
    build: value.build,
    createdUTC: value.createdUTC,
  };
}

/**
 * Add the annotations of a checked notes file to an open History. Nothing is
 * added unless the file identity matches and every annotation fits. Each
 * addition is an ordinary undoable edit. A note whose id is already open is not
 * added: it counts as `skipped` when record, range, strand and label are equal,
 * and is listed in `different` with both versions when they are not.
 */
export function attachNotes(history, notes, indexResult, sourceBytes) {
  if (!(history instanceof History)) fail('history must be a History');
  if (!sameDigest(notes.sha256, indexDigest(indexResult)) || notes.sourceBytes !== sourceBytes) {
    fail('These notes belong to a different file. The SHA-256 or size of the open file does not match.');
  }
  // Validate every record reference and range before changing anything.
  new History(notes.annotations, indexResult.records);
  const present = new Map(history.items.map(item => [item.id, item]));
  const fresh = notes.annotations.filter(item => !present.has(item.id));
  if (present.size + fresh.length > MAX_ANNOTATIONS) {
    throw new RangeError(`annotations exceed the ${MAX_ANNOTATIONS}-item limit`);
  }
  const different = [];
  for (const item of notes.annotations) {
    const open = present.get(item.id);
    if (open && JSON.stringify(open) !== JSON.stringify(item)) different.push({ id: item.id, open, file: item });
  }
  for (const item of fresh) history.restore(item);
  return { added: fresh.length, skipped: notes.annotations.length - fresh.length - different.length, different };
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
    // The text after the identifier on the FASTA header line, when the index kept it.
    ...(typeof record.description === 'string' ? { description: record.description } : {}),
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

// ---------------------------------------------------------------------------
// BED and GFF3. Internal coordinates are 1-based inclusive. BED is 0-based
// half-open, so start loses 1 and end is unchanged. GFF3 is 1-based inclusive.
const MAX_FEATURE_TEXT = 8 * 1024 * 1024;
// Cap stored examples independently of the number of lines read or counted.
export const MAX_SKIPPED_LINES = 10_000;
const featureKey = a => [a.recordId, a.start, a.end, a.strand ?? '.', a.label].join('\t');
const percentByte = byte => '%' + byte.toString(16).toUpperCase().padStart(2, '0');
const escapeWith = (value, unsafe) => value.replace(unsafe, char => Array.from(textEncoder.encode(char), percentByte).join(''));
// GFF3 column 1 allows only these characters unescaped.
const gffSeqid = value => escapeWith(value, /[^a-zA-Z0-9.:^*$@!+_?|-]/gu);
// GFF3 column 9: tab, line ends, other control characters, "%", ";", "=", "&" and "," are escaped.
const gffAttribute = value => escapeWith(value, /[\p{Cc}%;=&,]/gu);

function gffDecode(value) {
  return value.replace(/(?:%[0-9A-Fa-f]{2})+/g, run =>
    new TextDecoder().decode(Uint8Array.from(run.slice(1).split('%'), pair => parseInt(pair, 16))));
}

/**
 * The annotations whose label BED cannot carry exactly. A reader takes a name
 * of "." as no name, and drops spaces at the ends of a column. GFF3 escapes
 * every character and has no such case.
 */
export function bedInexact(annotations) {
  return normalizeAnnotations(annotations, undefined).filter(a => a.label !== a.label.trim() || a.label.trim() === '.');
}

/** Six-column BED text for the given annotations, one line each, in order. */
export function toBed(annotations) {
  return normalizeAnnotations(annotations, undefined).map(a =>
    [a.recordId, a.start - 1, a.end, a.label, 0, a.strand ?? '.'].join('\t') + '\n').join('');
}

/** GFF3 text for the given annotations. records supplies the lengths for ##sequence-region. */
export function toGff3(annotations, records) {
  const byId = recordMap(normalizeRecords(records));
  const items = normalizeAnnotations(annotations, byId);
  const lines = ['##gff-version 3'];
  for (const id of new Set(items.map(a => a.recordId))) {
    lines.push(`##sequence-region ${gffSeqid(id)} 1 ${byId.get(id).length}`);
  }
  for (const a of items) {
    lines.push([gffSeqid(a.recordId), 'DNAse', 'sequence_feature', a.start, a.end, '.', a.strand ?? '.', '.',
      `ID=${gffAttribute(a.id)};Name=${gffAttribute(a.label)}`].join('\t'));
  }
  return lines.join('\n') + '\n';
}

// A malformed 8 MiB import can contain over four million short lines.
// Read only the lines actually requested and leave the remainder untouched.
function* featureLines(text) {
  const separator = /\r\n?|\n/g;
  let offset = text.charCodeAt(0) === 0xfeff ? 1 : 0;
  for (let match; (match = separator.exec(text));) {
    yield text.slice(offset, match.index);
    offset = separator.lastIndex;
  }
  if (offset < text.length) yield text.slice(offset);
}

const wholeNumber = text => /^\d{1,16}$/.test(text) ? Number(text) : NaN;

function bedFeature(line, number) {
  const columns = line.includes('\t') ? line.split('\t', 6) : line.trim().split(/\s+/, 6);
  if (columns.length < 3) return { reason: 'fewer than 3 columns' };
  const [recordId, startText, endText, name, , strandText] = columns.map(column => column.trim());
  const start0 = wholeNumber(startText), end = wholeNumber(endText);
  if (!Number.isSafeInteger(start0) || !Number.isSafeInteger(end)) return { reason: 'start or end is not a whole number' };
  if (end <= start0) return { reason: 'the feature has no bases, because BED end is not above BED start' };
  if (![undefined, '', '.', '+', '-'].includes(strandText)) return { reason: 'the strand column is not +, - or .' };
  return { recordId, start: start0 + 1, end, label: name && name !== '.' ? name : `BED line ${number}`,
    strand: strandText === '+' || strandText === '-' ? strandText : undefined };
}

function gffFeature(line) {
  const columns = line.split('\t', 10);
  if (columns.length !== 9) return { reason: 'not 9 tab-separated columns' };
  const start = wholeNumber(columns[3]), end = wholeNumber(columns[4]);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)) return { reason: 'start or end is not a whole number' };
  if (start < 1 || end < start) return { reason: 'start is below 1 or end is below start' };
  if (!['+', '-', '.', '?'].includes(columns[6])) return { reason: 'the strand column is not +, -, . or ?' };
  const attributes = new Map();
  for (const part of columns[8].split(';')) {
    const at = part.indexOf('=');
    if (at > 0) attributes.set(part.slice(0, at).trim(), gffDecode(part.slice(at + 1)));
  }
  const label = attributes.get('Name') || attributes.get('ID') || gffDecode(columns[2]);
  return { recordId: gffDecode(columns[0]), start, end, label,
    strand: columns[6] === '+' || columns[6] === '-' ? columns[6] : undefined };
}

/**
 * Both entry points use the same iterator. Yield between bounded batches,
 * including during indexing and runs of ignored lines. Keep only the first
 * MAX_SKIPPED_LINES reasons. Counting skips never stops a later valid row.
 */
function* featureSteps(text, { format, records, existing = [], newId = () => crypto.randomUUID() }) {
  if (typeof text !== 'string') fail('feature text must be a string');
  if (!['bed', 'gff3'].includes(format)) fail('format must be "bed" or "gff3"');
  if (text.length > MAX_FEATURE_TEXT) throw new RangeError('A BED or GFF3 file is at most 8 MiB here.');
  if (!Array.isArray(records)) fail('records must be an array');
  const byId = new Map();
  for (let i = 0; i < records.length; i += 512) {
    if (i) yield;
    for (const record of normalizeRecords(records.slice(i, i + 512))) {
      if (byId.has(record.id)) fail('duplicate record id: ' + record.id);
      byId.set(record.id, record);
    }
  }
  const seen = new Set(existing.map(featureKey));
  let room = MAX_ANNOTATIONS - existing.length;
  const annotations = [], skipped = [];
  let features = 0, skippedCount = 0, stopped = null, number = 0, chars = 0;
  const skip = reason => {
    if (++skippedCount <= MAX_SKIPPED_LINES) skipped.push({ line: number, reason });
  };
  let needHeader = format === 'gff3';
  for (const line of featureLines(text)) {
    number++;
    chars += line.length;
    if (number % 512 === 0 || chars >= 65536) {
      chars = 0;
      yield;
    }
    if (!line.trim()) continue;
    if (needHeader) {
      if (!/^##gff-version\s+3(?:\.|\s|$)/.test(line)) break;
      needHeader = false;
    }
    if (format === 'gff3' && /^##FASTA\s*$/.test(line)) break;
    if (line.startsWith('#')) continue;
    if (format === 'bed' && /^(?:track|browser)(?:\s|$)/.test(line)) continue;
    if (room <= 0) {
      stopped = { line: number, reason: 'limit' };
      break;
    }
    features++;
    // Tiny nonblank lines cannot hold even three columns. Once the detail
    // sample is full, count them without allocating millions of split arrays.
    if (line.length < 3 && skippedCount >= MAX_SKIPPED_LINES) { skippedCount++; continue; }
    const feature = format === 'bed' ? bedFeature(line, number) : gffFeature(line);
    if (feature.reason) { skip(feature.reason); continue; }
    const record = byId.get(feature.recordId);
    if (!record) { skip(`record “${brief(feature.recordId)}” is not in the open file`); continue; }
    if (feature.end > record.length) {
      skip(`the end is past the last base of record ${record.id} (${record.length} bases)`);
      continue;
    }
    let shaped;
    try {
      shaped = annotationShape({ id: 'pending', ...feature, recordId: record.id }, byId, true);
    } catch {
      skip('the name is not a usable label (over 160 UTF-8 bytes, no visible text, or a control character)');
      continue;
    }
    const key = featureKey(shaped);
    if (seen.has(key)) { skip('the same record, range, strand and label is already present'); continue; }
    seen.add(key);
    room -= 1;
    // An id is made only for a line that is kept.
    annotations.push(annotationShape({ ...shaped, id: newId() }, byId, true));
  }
  if (needHeader) fail('The first line of a GFF3 file must be "##gff-version 3". GFF2 and GTF files are not read.');
  return { format, features, annotations, skipped, skippedCount, stopped };
}

/** Parse into a proposed batch. Only the caller can commit it to the open workspace. */
export function parseFeatures(text, options) {
  const steps = featureSteps(text, options);
  let step;
  do { step = steps.next(); } while (!step.done);
  return step.value;
}

/** Yield to the UI on large imports. A cancelled read never returns a partial batch. */
export async function parseFeaturesAsync(text, options, shouldCancel = () => false) {
  const steps = featureSteps(text, options);
  let deadline = 0;
  while (true) {
    if (shouldCancel()) throw new DOMException('Import cancelled.', 'AbortError');
    const step = steps.next();
    if (step.done) return step.value;
    if (performance.now() >= deadline) {
      await new Promise(resolve => setTimeout(resolve, 0));
      deadline = performance.now() + 8;
    }
  }
}

function brief(text) {
  const chars = [...text.slice(0, 82).replace(/[\p{Cc}\p{Bidi_Control}\u2028\u2029]/gu, '?')];
  return chars.length > 40 ? chars.slice(0, 40).join('') + '…' : chars.join('');
}

/** Skipped lines grouped by reason, as sentences. At most maxGroups reasons and maxLines line numbers each. */
export function describeSkipped(skipped, { maxGroups = 8, maxLines = 8 } = {}) {
  const groups = new Map();
  for (const { line, reason } of skipped) {
    if (!groups.has(reason)) groups.set(reason, []);
    groups.get(reason).push(line);
  }
  const sentences = [];
  for (const [reason, lines] of groups) {
    if (sentences.length === maxGroups) {
      const rest = [...groups.values()].slice(maxGroups).reduce((sum, list) => sum + list.length, 0);
      sentences.push(`${rest} more line${rest === 1 ? '' : 's'} skipped for other reasons.`);
      break;
    }
    const shown = lines.slice(0, maxLines).join(', ');
    const more = lines.length > maxLines ? ` and ${lines.length - maxLines} more` : '';
    sentences.push(`Line${lines.length === 1 ? '' : 's'} ${shown}${more}: ${reason}.`);
  }
  return sentences;
}
