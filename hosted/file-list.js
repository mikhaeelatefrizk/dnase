// Portable SHA-256 lists. Callers supply already-computed hashes and handle file I/O.
export const MAX_BYTES = 32 * 1024 * 1024;
const UTF8 = new TextEncoder();
const HEX = /^[0-9a-fA-F]{64}$/;
const SUM = /^(\\?)([0-9a-fA-F]{64}) [ *]([^\r\n]+)$/;
// Hand-made and re-saved lists often hold one space or a tab where sha256sum writes two characters.
// Tried only after SUM, so "hash *name" still means binary mode and a name keeps its own leading space.
const LOOSE = /^(\\?)([0-9a-fA-F]{64})(?: |\t+)(\S[^\r\n]*)$/;
// BSD and "sha256sum --tag" lines, and the same layout as written by OpenSSL.
const TAG = /^(\\?)(?:SHA256|SHA2-256) ?\((.+)\) ?= ([0-9a-fA-F]{64})[ \t]*$/;
const OTHER_TAG = /^\\?([A-Za-z][A-Za-z0-9/_-]*) ?\(.+\) ?= [0-9a-fA-F]+[ \t]*$/;
const OTHER_SUM = /^\\?([0-9a-fA-F]{8,})[ \t]+\*?\S/u;
const INVALID = 'Invalid SHA-256 list. Choose a supported JSON list, SHA256SUMS file or a single digest.';
// Spelled out in words because a web page collapses the two spaces a sha256sum line needs.
const ACCEPTED = 'Accepted: a DNAse JSON list, one MediaGrab check receipt, lines written by sha256sum (64 hexadecimal characters, two spaces, then the filename), ' +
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
  const error = new RangeError('The checksum list exceeds 32 MiB.');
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
// One writer is reused across the worker's bounded batches. Names are opt-in
// for JSON. A SHA256SUMS file must include the original filenames.
function listWriter(sums, includeNames) {
  if (typeof includeNames !== 'boolean') invalid();
  let remaining = MAX_BYTES, count = 0;
  const parts = [];
  const append = text => {
    if (text.length > remaining) tooLarge();
    remaining -= /[^\x00-\x7F]/.test(text) ? UTF8.encode(text).byteLength : text.length;
    if (remaining < 0) tooLarge();
    parts.push(text);
  };
  if (!sums) {
    const header = { version: 1, algorithm: 'SHA-256', createdUTC: new Date().toISOString() };
    append(JSON.stringify(header).slice(0, -1) + ',"entries":[');
  }
  return {
    add(entries) {
      for (const item of checkedEntries(entries, sums || includeNames)) {
        if (sums) {
          const {digest,name} = item;
          if (name === undefined) invalid();
          const safe = name.replace(/[\\\n\r]/g, c => c === '\\' ? '\\\\' : c === '\n' ? '\\n' : '\\r');
          append((safe === name ? '' : '\\') + digest + '  ' + safe + '\n');
        } else append((count ? ',' : '') + JSON.stringify(item));
        count++;
      }
    },
    finish() {
      if (!count) invalid();
      if (!sums) append(']}');
      return parts.join('');
    },
  };
}

export function encodeList(entries, includeNames = false) {
  const writer = listWriter(false, includeNames);
  writer.add(entries);
  return writer.finish();
}

export function encodeSums(entries) {
  const writer = listWriter(true, true);
  writer.add(entries);
  return writer.finish();
}

// MediaGrab writes Java Instant.toString() in UTC. Check its calendar fields
// at whole-second precision without rounding microseconds or nanoseconds.
// This checks syntax only. The device clock and origin cannot be verified.
function validCheckTime(value) {
  if (typeof value !== 'string') return false;
  const match = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(?:\d{3}){1,3})?Z$/.exec(value);
  if (!match) return false;
  const iso = match[1] + '.000Z';
  const time = Date.parse(iso);
  return Number.isFinite(time) && new Date(time).toISOString() === iso;
}

function decodeJSON(text) {
  // Allow a flat receipt or one envelope with one array of flat objects.
  // Before allocating an object graph, reject excess nesting or
  // more elements than could possibly fit 64 hex digits each. Also count
  // keys because JSON.parse would silently discard duplicate fields.
  let keys = 0, quoted = false, depth = 0, arrays = 0, rows = 1;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted && c === '\\') i++;
    else if (c === '"') quoted = !quoted;
    else if (!quoted) {
      // Version and byte counts are the only numbers. Check their syntax
      // before JSON.parse can round a decimal or exponent to a valid integer.
      if (c === '-' || c === '.' || c === 'e' || c === 'E') invalid();
      if (c === '[') {
        if (depth !== 1 || ++arrays > 1) invalid();
        depth++;
      } else if (c === '{') {
        if (depth !== 0 && depth !== 2) invalid();
        depth++;
      } else if (c === ']' || c === '}') depth--;
      else if (c === ',' && depth === 2 && ++rows > MAX_BYTES / 64) invalid();
      else if (c === ':' && ++keys > 4 + rows * 3) invalid();
    }
  }
  let list;
  try { list = JSON.parse(text); } catch { invalid(); }
  if (record(list) && keys === 3 && Object.keys(list).length === 3 &&
      Object.hasOwn(list, 'sha256') && Object.hasOwn(list, 'bytes') && Object.hasOwn(list, 'checkedAtUtc')) {
    const {sha256, bytes, checkedAtUtc} = list;
    // A MediaGrab output must be nonempty. Native lists still allow zero
    // and unknown sizes. Never downgrade a malformed receipt to a bare hash.
    if (typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(sha256) ||
        !Number.isSafeInteger(bytes) || bytes <= 0 || !validCheckTime(checkedAtUtc)) invalid();
    return {entries: [{digest: sha256, size: bytes}], mediaGrabBytes: bytes};
  }
  if (!record(list) || Object.keys(list).length !== 4 || list.version !== 1 ||
      list.algorithm !== 'SHA-256' || typeof list.createdUTC !== 'string' ||
      !Number.isFinite(Date.parse(list.createdUTC)) ||
      new Date(list.createdUTC).toISOString() !== list.createdUTC) invalid();
  if (!Array.isArray(list.entries) || !list.entries.length) invalid();
  const items = list.entries.map(value => entry(value, true, true));
  if (keys !== 4 + items.reduce((n, item) => n + (item.name === undefined ? 2 : 3), 0)) invalid();
  return {entries: items};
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
 * Read JSON v1, one MediaGrab receipt, GNU SHA256SUMS text (including escaped names, and lines with one space or
 * tabs before the name), BSD "SHA256 (name) = hash" lines, or one bare hex hash. Entries read from text lines carry their 1-based line number.
 */
export function decodeList(text) {
  boundText(text);
  return parseList(text).entries;
}

// The file limit counts input bytes, including any BOM. decodeListText
// enforces it before decoding. Re-encoding a valid UTF-16 file as UTF-8
// could both exceed that size and allocate another copy unnecessarily.
export function decodeListBytes(bytes) {
  return decodeChecksumFile(bytes).entries;
}

// Preserve the source format for result messages without attaching receipt
// metadata to individual entries or to lists saved later.
export function decodeChecksumFile(bytes) {
  return parseList(decodeListText(bytes));
}

function parseList(text) {
  const body = text.replace(/^\uFEFF/, '');
  if (body.trimStart().startsWith('{')) {
    try { return decodeJSON(body); }
    catch (error) {
      if (error.code === 'format') error.detail = 'json';
      throw error;
    }
  }
  const single = body.trim();
  if (HEX.test(single)) return {entries: [{digest: single.toLowerCase(), size: null}]};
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
  return {entries: items};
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
    case 'size': return 'This list is larger than 32 MiB. Split it into smaller lists and check each part.';
    case 'encoding': return 'This list is not UTF-8 text. Save it as UTF-8 text and choose it again.';
    case 'format':
      if (error.detail === 'json') return 'This list starts like JSON but is not a DNAse checksum list or a valid MediaGrab receipt. ' + ACCEPTED;
      if (where) return where + ' is not a SHA-256 checksum line. ' + (error.detail ? error.detail + ' Only SHA-256 is supported. ' : '') + ACCEPTED;
      return 'This file is not a SHA-256 checksum list. ' + ACCEPTED;
    default: return 'Could not read this list. ' + ACCEPTED;
  }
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

// Selected files always have known sizes. Keep only a chain of positions for
// each expected digest/size pair. Consume exact sizes before text wildcards.
// Differences use original positions, with only one 12-row page sent at a time.
export function matchQueue(expected, mediaGrabBytes) {
  const head = new Map(), next = new Int32Array(expected.length);
  for (let i = expected.length - 1; i >= 0; --i) {
    const item = expected[i], key = item.digest + ':' + item.size;
    next[i] = head.get(key) ?? -1;
    head.set(key, i);
  }
  const extra = [], missing = [];
  let seen = 0;
  return {
    add(entries) {
      for (const {digest,size} of checkedEntries(entries,false)) {
        if (size === null) invalid();
        let key = digest + ':' + size;
        if (!head.has(key)) key = digest + ':null';
        const index = head.get(key);
        if (index === undefined) extra.push(seen);
        else {
          if (next[index] === -1) head.delete(key);
          else head.set(key, next[index]);
          next[index] = -2;
        }
        seen++;
      }
    },
    finish() {
      for (let i = 0; i < next.length; i++) if (next[i] !== -2) missing.push(i);
      head.clear();
      const result = {matched: seen - extra.length, missing: missing.length, extra: extra.length};
      if (mediaGrabBytes !== undefined) result.mediaGrabBytes = mediaGrabBytes;
      return result;
    },
    rows(group, page) {
      const start = page * 12;
      if (group === 'extra') return extra.slice(start, start + 12);
      return missing.slice(start, start + 12).map(index => {
        const {name,line,digest,size} = expected[index];
        return {index, line, digest, size, name: name?.slice(0, 243)};
      });
    },
  };
}

// This same-origin module doubles as a dedicated worker. The page sends
// metadata only, one batch per acknowledgement. Transfer only the bounded
// list buffer, never the original files. WebKit may reject cross-thread
// Blob reads even when the page itself can read the file.
export function listSession(send) {
  let job, mode, names;
  return ({data}) => {
    try {
      if (data.type === 'start') {
        mode = data.mode;
        if (mode === 'check') {
          const file = decodeChecksumFile(data.bytes);
          job = matchQueue(file.entries, file.mediaGrabBytes);
        } else {
          names = mode === 'sums' ? new Set() : null;
          job = listWriter(mode === 'sums', data.names);
        }
        send({type:'next'});
      } else if (data.type === 'batch') {
        job.add(data.items);
        if (names) for (const item of data.items) names.add(item.name);
        if (!data.end) return send({type:'next'});
        if (mode === 'check') send({type:'compared', ...job.finish()});
        else {
          const bytes = UTF8.encode(job.finish());
          send({type:'saved',bytes,distinct:names?.size}, [bytes.buffer]);
        }
      } else if (data.type === 'rows') {
        const {group,page} = data;
        send({type:'rows',group,page,items:job.rows(group,page)});
      }
    } catch (error) {
      send({type:'error', code:error.code, message:explainListError(error)});
    }
  };
}
if (typeof DedicatedWorkerGlobalScope !== 'undefined' && self instanceof DedicatedWorkerGlobalScope) {
  self.onmessage = listSession((message, transfer) => self.postMessage(message, transfer || []));
}
