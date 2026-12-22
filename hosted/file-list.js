// Portable SHA-256 lists. Callers supply already-computed hashes and handle file I/O.
const MAX_BYTES = 4 * 1024 * 1024;
const UTF8 = new TextEncoder();
const HEX = /^[0-9a-fA-F]{64}$/;
const SUM = /^(\\?)([0-9a-fA-F]{64}) [ *]([^\r\n]+)$/u;
// Hand-made and re-saved lists often hold one space or a tab where sha256sum writes two characters.
// Tried only after SUM, so "hash *name" still means binary mode and a name keeps its own leading space.
const LOOSE = /^(\\?)([0-9a-fA-F]{64})(?: |\t+)(\S[^\r\n]*)$/u;
// BSD and "sha256sum --tag" lines, and the same layout as written by OpenSSL.
const TAG = /^(\\?)(?:SHA256|SHA2-256) ?\((.+)\) ?= ([0-9a-fA-F]{64})[ \t]*$/u;
const OTHER_TAG = /^\\?([A-Za-z][A-Za-z0-9/_-]*) ?\(.+\) ?= [0-9a-fA-F]+[ \t]*$/u;
const OTHER_SUM = /^\\?([0-9a-fA-F]{8,})[ \t]+\*?\S/u;
const INVALID = 'Invalid SHA-256 list. Choose a supported JSON list, SHA256SUMS file or a single digest.';
// Spelled out in words because a web page collapses the two spaces a sha256sum line needs.
const ACCEPTED = 'Accepted: a DNAse JSON list, lines written by sha256sum (64 hexadecimal characters, two spaces, then the filename), ' +
  'BSD lines in the form "SHA256 (reads.fastq.gz) = " followed by 64 hexadecimal characters, or one SHA-256 on its own.';

// Each failure carries a code, and a line number where one applies, so the page can say what went wrong.
function invalid(line, detail) {
  const error = new TypeError(INVALID);
  error.code = 'format';
  if (line) error.line = line;
  if (detail) error.detail = detail;
  throw error;
}
function tooLarge() {
  const error = new RangeError('The checksum list exceeds 4 MiB.');
  error.code = 'size';
  throw error;
}
function boundText(text) {
  if (typeof text !== 'string') invalid();
  if (text.length > MAX_BYTES || UTF8.encode(text).byteLength > MAX_BYTES) tooLarge();
}
function record(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function entry(value, includeName, strict) {
  if (!record(value)) invalid();
  const {digest, size, name} = value;
  if (typeof digest !== 'string' || !HEX.test(digest)) invalid();
  if (size !== null && (!Number.isSafeInteger(size) || size < 0)) invalid();
  if (strict && Object.keys(value).some(k => k !== 'digest' && k !== 'size' && k !== 'name')) invalid();
  const result = {digest: digest.toLowerCase(), size};
  if (includeName && name !== undefined) {
    if (typeof name !== 'string' || !name.length || /[\0\uD800-\uDFFF]/u.test(name)) invalid();
    result.name = name;
  }
  return result;
}
// The queue can supply a lazy iterator. Stop at the first oversized row
// rather than mapping or stringifying the entire selection in advance.
function* checkedEntries(entries, includeNames) {
  if (!Array.isArray(entries) && typeof entries?.[Symbol.iterator] !== 'function') invalid();
  for (const value of entries) {
    const item = entry(value, includeNames, false);
    if (item.name?.length > MAX_BYTES) tooLarge();
    yield item;
  }
}
function documentWriter() {
  let remaining = MAX_BYTES;
  const parts = [];
  return {
    append(text) {
      if (text.length > remaining) tooLarge();
      remaining -= /[^\x00-\x7F]/.test(text) ? UTF8.encode(text).byteLength : text.length;
      if (remaining < 0) tooLarge();
      parts.push(text);
    },
    finish() { return parts.join(''); },
  };
}

/** Export only digests and sizes unless the caller explicitly opts into filenames. */
export function encodeList(entries, includeNames = false) {
  if (typeof includeNames !== 'boolean') invalid();
  const out = documentWriter();
  const header = { version: 1, algorithm: 'SHA-256', createdUTC: new Date().toISOString() };
  out.append(JSON.stringify(header).slice(0, -1) + ',"entries":[');
  let first = true;
  for (const item of checkedEntries(entries, includeNames)) {
    out.append((first ? '' : ',') + JSON.stringify(item));
    first = false;
  }
  if (first) invalid();
  out.append(']}');
  return out.finish();
}

function decodeJSON(text) {
  let list;
  try { list = JSON.parse(text); } catch { invalid(); }
  if (!record(list) || Object.keys(list).length !== 4 || list.version !== 1 ||
      list.algorithm !== 'SHA-256' || typeof list.createdUTC !== 'string' ||
      !Number.isFinite(Date.parse(list.createdUTC)) ||
      new Date(list.createdUTC).toISOString() !== list.createdUTC) invalid();
  if (!Array.isArray(list.entries) || !list.entries.length) invalid();
  const items = list.entries.map(value => entry(value, true, true));
  // JSON.parse otherwise silently chooses the last occurrence of duplicate fields.
  // Count property separators outside strings against the validated, flat schema.
  let keys = 0, quoted = false;
  for (let i = 0; i < text.length; i++) {
    if (quoted && text[i] === '\\') i++;
    else if (text[i] === '"') quoted = !quoted;
    else if (!quoted && text[i] === ':') keys++;
  }
  if (keys !== 4 + items.reduce((n, item) => n + (item.name === undefined ? 2 : 3), 0)) invalid();
  return items;
}

// GNU coreutils prefixes the whole line with a backslash when it escaped the name.
function unescapeName(name, line) {
  return name.replace(/\\(.|$)/gu, (_, c) => {
    if (c === 'n') return '\n';
    if (c === 'r') return '\r';
    if (c === '\\') return c;
    invalid(line);
  });
}
function unsupported(text, line) {
  const tag = OTHER_TAG.exec(text);
  // Worded without "a" or "an", which would be wrong for half of the names and lengths.
  if (tag) invalid(line, 'It is labelled ' + tag[1].slice(0, 24) + '.');
  const sum = OTHER_SUM.exec(text);
  if (sum && sum[1].length !== 64) invalid(line, 'Its hash has ' + sum[1].length + ' characters. SHA-256 has 64.');
  invalid(line);
}

/**
 * Read JSON v1, GNU SHA256SUMS text (including escaped names, and lines with one space or
 * tabs before the name), BSD "SHA256 (name) = hash" lines, or one bare hex hash. Entries read from text lines carry their 1-based line number.
 */
export function decodeList(text) {
  boundText(text);
  const body = text.replace(/^\uFEFF/, '');
  if (body.trimStart().startsWith('{')) {
    try { return decodeJSON(body); }
    catch (error) {
      if (error.code === 'format') error.detail = 'json';
      throw error;
    }
  }
  const single = body.trim();
  if (HEX.test(single)) return [{digest: single.toLowerCase(), size: null}];
  const items = [];
  let number = 0;
  // Iterate by line rather than allocating a large array for newline-heavy inputs.
  for (let start = 0; start < body.length;) {
    const end = body.indexOf('\n', start);
    const line = body.slice(start, end < 0 ? body.length : end).replace(/\r$/, '');
    start = end < 0 ? body.length : end + 1;
    number++;
    if (!line.trim() || line.startsWith('#')) continue;
    const gnu = SUM.exec(line) || LOOSE.exec(line), bsd = gnu ? null : TAG.exec(line);
    if (!gnu && !bsd) unsupported(line, number);
    const escaped = (gnu || bsd)[1];
    const raw = gnu ? gnu[3] : bsd[2];
    const name = escaped ? unescapeName(raw, number) : raw;
    let item;
    try { item = entry({digest: gnu ? gnu[2] : bsd[3], size: null, name}, true, true); }
    catch { invalid(number); }
    item.line = number;
    items.push(item);
  }
  if (!items.length) invalid();
  return items;
}

/** Decode list bytes. UTF-8 is expected. UTF-16 with a byte order mark, as Windows PowerShell writes, is also read. */
export function decodeListText(bytes) {
  if (!(bytes instanceof Uint8Array)) invalid();
  if (bytes.byteLength > MAX_BYTES) tooLarge();
  const wide = bytes[0] === 0xFF && bytes[1] === 0xFE ? 'utf-16le' : bytes[0] === 0xFE && bytes[1] === 0xFF ? 'utf-16be' : '';
  try {
    const text = new TextDecoder(wide || 'utf-8', {fatal: true}).decode(bytes);
    if (wide && /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(text)) throw new TypeError();
    return text;
  } catch {
    const error = new TypeError('The checksum list is not UTF-8 text.');
    error.code = 'encoding';
    throw error;
  }
}

/** One plain sentence or two for the person who chose the list. Never echoes list content. */
export function explainListError(error) {
  const where = Number.isSafeInteger(error?.line) && error.line > 0 ? 'Line ' + error.line.toLocaleString('en-US') : '';
  switch (error?.code) {
    case 'size': return 'This list is larger than 4 MiB. Split it into smaller lists and check each part.';
    case 'encoding': return 'This list is not UTF-8 text. Save it as UTF-8 text and choose it again.';
    case 'format':
      if (error.detail === 'json') return 'This list starts like JSON but is not a DNAse checksum list. ' + ACCEPTED;
      if (where) return where + ' is not a SHA-256 checksum line. ' + (error.detail ? error.detail + ' Only SHA-256 is supported. ' : '') + ACCEPTED;
      return 'This file is not a SHA-256 checksum list. ' + ACCEPTED;
    default: return 'Could not read this list. ' + ACCEPTED;
  }
}

/**
 * Write a SHA256SUMS file that "sha256sum -c" accepts: one "<hash>  <name>" line per file.
 * As GNU coreutils does, a name containing a backslash, line feed or carriage return is
 * escaped and its line starts with a backslash. Filenames are always included.
 */
export function encodeSums(entries) {
  const out = documentWriter();
  let empty = true;
  for (const {digest, name} of checkedEntries(entries, true)) {
    if (name === undefined) invalid();
    empty = false;
    const safe = name.replace(/[\\\n\r]/g, c => c === '\\' ? '\\\\' : c === '\n' ? '\\n' : '\\r');
    out.append((safe === name ? '' : '\\') + digest + '  ' + safe + '\n');
  }
  if (empty) invalid();
  return out.finish();
}

/** Multiset comparison. Unknown sizes are wildcards only within the same digest. */
export function compareList(actual, expected) {
  const want = Array.from(checkedEntries(expected, false));
  let count = 0;
  const groups = new Map();
  for (const {digest, size} of checkedEntries(actual, false)) {
    count++;
    let group = groups.get(digest);
    if (!group) {
      group = {left: 0, counts: new Map()};
      groups.set(digest, group);
    }
    group.left++;
    group.counts.set(size, (group.counts.get(size) || 0) + 1);
  }
  let matched = 0;
  // Satisfy known sizes first. Never spend a wildcard when an exact match exists.
  for (const {digest, size} of want) {
    const group = groups.get(digest);
    if (size === null || !group?.left) continue;
    const key = group.counts.get(size) ? size : null;
    const available = group.counts.get(key);
    if (!available) continue;
    group.counts.set(key, available - 1);
    group.left--;
    matched++;
  }
  for (const {digest, size} of want) {
    const group = groups.get(digest);
    if (size !== null || !group?.left) continue;
    group.left--;
    matched++;
  }
  return {matched, missing: want.length - matched, extra: count - matched};
}
