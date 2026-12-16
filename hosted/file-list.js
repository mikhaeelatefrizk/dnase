// Portable SHA-256 lists. Callers supply already-computed hashes and handle file I/O.
const MAX_BYTES = 4 * 1024 * 1024;
const MAX_ENTRIES = 10000;
const UTF8 = new TextEncoder();
const HEX = /^[0-9a-fA-F]{64}$/;
const SUM = /^(\\?)([0-9a-fA-F]{64}) [ *]([^\r\n]+)$/u;
const INVALID = 'Invalid SHA-256 list. Choose a supported JSON list, SHA256SUMS file or a single digest.';

function invalid() {
  throw new TypeError(INVALID);
}
function tooLarge() {
  throw new RangeError('The checksum list exceeds 4 MiB.');
}
function boundText(text) {
  if (typeof text !== 'string') invalid();
  if (text.length > MAX_BYTES || UTF8.encode(text).byteLength > MAX_BYTES) tooLarge();
}
function boundCount(n) {
  if (n > MAX_ENTRIES) throw new RangeError('A checksum list can contain at most 10,000 entries.');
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
function normalize(entries, includeNames, strict = false) {
  if (!Array.isArray(entries)) invalid();
  boundCount(entries.length);
  const result = [];
  let length = 0;
  for (const value of entries) {
    const item = entry(value, includeNames, strict);
    length += item.name?.length || 0;
    if (length > MAX_BYTES) tooLarge();
    result.push(item);
  }
  return result;
}

/** Export only digests and sizes unless the caller explicitly opts into filenames. */
export function encodeList(entries, includeNames = false) {
  if (typeof includeNames !== 'boolean') invalid();
  const items = normalize(entries, includeNames);
  if (!items.length) invalid();
  const text = JSON.stringify({
    version: 1, algorithm: 'SHA-256', createdUTC: new Date().toISOString(), entries: items
  });
  boundText(text);
  return text;
}

function decodeJSON(text) {
  let list;
  try { list = JSON.parse(text); } catch { invalid(); }
  if (!record(list) || Object.keys(list).length !== 4 || list.version !== 1 ||
      list.algorithm !== 'SHA-256' || typeof list.createdUTC !== 'string' ||
      !Number.isFinite(Date.parse(list.createdUTC)) ||
      new Date(list.createdUTC).toISOString() !== list.createdUTC) invalid();
  const items = normalize(list.entries, true, true);
  if (!items.length) invalid();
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

/** Read JSON v1, GNU SHA256SUMS text (including escaped names), or one bare hex hash. */
export function decodeList(text) {
  boundText(text);
  const body = text.replace(/^\uFEFF/, '');
  if (body.trimStart().startsWith('{')) return decodeJSON(body);
  const single = body.trim();
  if (HEX.test(single)) return [{digest: single.toLowerCase(), size: null}];
  const items = [];
  // Iterate by line rather than allocating a large array for newline-heavy inputs.
  for (let start = 0; start < body.length;) {
    const end = body.indexOf('\n', start);
    const line = body.slice(start, end < 0 ? body.length : end).replace(/\r$/, '');
    start = end < 0 ? body.length : end + 1;
    if (!line.trim() || line.startsWith('#')) continue;
    boundCount(items.length + 1);
    const parts = SUM.exec(line);
    if (!parts) invalid();
    let name = parts[3];
    if (parts[1]) {
      // GNU coreutils prefixes the whole line with a backslash for escaped names.
      name = name.replace(/\\(.|$)/gu, (_, c) => {
        if (c === 'n') return '\n';
        if (c === 'r') return '\r';
        if (c === '\\') return c;
        invalid();
      });
    }
    items.push(entry({digest: parts[2], size: null, name}, true, true));
  }
  if (!items.length) invalid();
  return items;
}

/** Multiset comparison. Unknown sizes are wildcards only within the same digest. */
export function compareList(actual, expected) {
  const have = normalize(actual, false);
  const want = normalize(expected, false);
  const groups = new Map();
  for (const {digest, size} of have) {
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
  return {matched, missing: want.length - matched, extra: have.length - matched};
}
