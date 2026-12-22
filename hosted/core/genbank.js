// DNAse GenBank reader. Pure functions with no network,
// storage or DOM use. Everything here runs on the visitor's device.
//
// Reading
//   createGenBankReader(options) reads GenBank flat files with one or more
//   records from chunks given in file order: push(chunk) for each piece, then
//   finish(). A chunk is a string or a Uint8Array of UTF-8 bytes and may be cut
//   anywhere, so a large file never has to be one string; time and memory grow
//   with the file, never faster. parseGenBank(text) does both steps for a
//   string. Lines end with LF, CRLF or CR. options: onRecord(record) is called
//   as each record ends; keepRecords: false does not collect them;
//   keepSequence: false keeps only the length of each sequence;
//   onMetadata receives only a small summary for each record. This mode
//   requires both collection options to be false and excludes onRecord.
//   maxSequenceBases lowers the 256 Mi letters one record may hold in memory.
//   maxCollectionBytes can lower the estimated 256 MiB metadata budget.
//   The retained text is bounded separately. Streaming callbacks own any
//   data they choose to keep. There is no record-count cutoff.
//
// Records
//   Each record has: index (1-based place in the file), line (of LOCUS), name,
//   locusLength, unit ("bp" or "aa"), moleculeType, topology ("linear",
//   "circular" or null), division, date, definition (the DEFINITION text
//   without its final period, which belongs to the format, as Biopython and
//   NCBI FASTA titles have it), accessions, version, id (accession.version,
//   else accession, else LOCUS name), keywords, source, organism, taxonomy,
//   dblink, comment, references (a count), segment, contig, features,
//   hasSequence, length (letters read after ORIGIN), sequence (upper case, or
//   null), complete (the closing "//" was read) and problems.
//
// Features and qualifiers
//   A feature has type, line, location (the text as written, white space
//   removed), operator ("join", "order", "bond" or null), parts, strand
//   ("+", "-", "mixed", or null for protein records), remote (some part is in
//   another record), qualifiers ([name, value] pairs in file order; value is
//   null for a qualifier written without "=") and error (null, or why the
//   location could not be read; then parts is empty). A quoted value ends
//   where its quote marks pair up ("" is a quote inside it), so lines that
//   start with "/" inside quotes stay in the value. Lines of a value are joined
//   with one space, those of /translation with none. A value whose closing
//   quote is missing ends before the next line that can only start a
//   qualifier, and that is reported.
//   Locations follow the INSDC Feature Table grammar, section 3.4:
//     467             one base              102.110          one base somewhere in 102..110
//     340..565        a range               <345..500, 1..>888  partial at the 5' or 3' end
//     (23.45)..600    start within 23..45   one-of(2,5)..30  start is one of the listed positions
//     123^124         the site between two neighbouring bases (L^1 at the origin of a circular record)
//     J00194.1:100..202   bases of another record (a remote reference)
//     complement(), join(), order() and bond(), nested to any depth. join and
//     order may not be combined, as the INSDC rules say.
//   Parts are listed in biological order: complement(join(a,b)) gives
//   complement(b), complement(a). Every part has start and end (1-based,
//   inclusive), strand, kind ("range", "site", "within" or "between"),
//   startFuzzy and endFuzzy (null, "<", ">", "within" or "one-of"; a fuzzy
//   start is the lowest possible position and a fuzzy end the highest) and ref
//   (null, or the accession of another record). A between site n^n+1 has start
//   n+1 and end n, an empty range, as Ensembl writes insertions. A range that
//   runs backwards across the origin of a circular record becomes two parts.
//   Remote parts remain in the parsed metadata and are never fetched.
//
// Problems
//   Everything unexpected is reported, never silently corrected:
//   { severity: "error" or "warning", record (1-based, or null), id, line, message }.
//   Errors: a sequence whose length differs from the LOCUS line, a record cut
//   off before "//", a location that cannot be read or lies outside the
//   sequence (a circular record may join across its origin), letters that are
//   not sequence codes, ORIGIN numbering that skips or repeats, a quoted value
//   without its closing quote, and a record with no sequence. Warnings: lines
//   that were not understood and were ignored, a join that goes back across
//   the start of a linear sequence, and similar. At most 10,000 problems are
//   retained by default, with the remainder counted in problemsDropped.
//   Metadata-only callers may stream all diagnostics to onProblem instead.
//   A file that is not GenBank at all,
//   or breaks a limit in GENBANK_LIMITS, throws GenBankError with the line.
//   formatProblem(problem) gives one plain sentence with record and line.
//
export const GENBANK_LIMITS = Object.freeze({
  collectionBytes: 256 * 1024 ** 2,
  lineChars: 1_048_576,
  featuresPerRecord: 1_000_000,
  locationChars: 1_048_576,
  locationParts: 100_000,
  locationDepth: 64,
  qualifierChars: 4_194_304,
  sequenceBases: 268_435_456,
  problems: 10_000,
  annotations: 1_000,
  labelBytes: 160,
  idBytes: 128,
  bedNameChars: 255,
});

export class GenBankError extends Error {
  constructor(message, { line = null, record = null } = {}) {
    super(message);
    this.name = 'GenBankError';
    this.line = line;
    this.record = record;
  }
}
const fail = (message, where) => { throw new GenBankError(message, where); };
const number = value => value.toLocaleString('en-US');
const clip = (text, max = 80) => (text.length > max ? text.slice(0, max - 1) + '…' : text);

// ------------------------------------------------------------- locations --
const REFERENCE = /([A-Za-z][A-Za-z0-9_.|]*):/y;
const LIST_OPERATORS = ['join', 'order', 'bond'];

/**
 * Parse one INSDC feature location. length and circular are those of the
 * record: they are needed for a range that crosses the origin and for L^1.
 * stranded is false for protein records, whose parts have strand null.
 * Returns { parts, operator }. Throws GenBankError with a plain sentence.
 */
export function parseLocation(text, { length = null, circular = false, stranded = true } = {}) {
  if (typeof text !== 'string') throw new TypeError('location must be a string');
  const source = text.replace(/\s+/g, '');
  const shown = clip(source);
  const error = message => fail(`Location "${shown}": ${message}`);
  if (!source) fail('The location is empty.');
  if (source.length > GENBANK_LIMITS.locationChars) error(`it is longer than ${number(GENBANK_LIMITS.locationChars)} characters.`);
  let at = 0, count = 0, operator = null;
  const used = new Set();

  function unexpected() {
    if (at >= source.length) error('it ends early. A position, "," or ")" is missing.');
    error(`"${source[at]}" at character ${at + 1} was not expected.`);
  }
  function expect(character) {
    if (source[at] !== character) unexpected();
    at += 1;
  }
  function integer() {
    const begin = at;
    while (at < source.length && source.charCodeAt(at) >= 48 && source.charCodeAt(at) <= 57) at += 1;
    if (at === begin) unexpected();
    const digits = source.slice(begin, at);
    if (digits.length > 15) error(`${digits} is too large to be a position.`);
    const value = Number(digits);
    if (value < 1) error(`positions start at 1, so ${digits} is not a position.`);
    return value;
  }
  // < n, > n, n, (n.m) or one-of(n,m,...)
  function position() {
    const character = source[at];
    if (character === '<' || character === '>') {
      at += 1;
      const value = integer();
      return { low: value, high: value, fuzzy: character };
    }
    if (character === '(') {
      at += 1;
      const low = integer();
      expect('.');
      const high = integer();
      expect(')');
      if (high < low) error(`(${low}.${high}) runs backwards.`);
      return { low, high, fuzzy: 'within' };
    }
    if (source.startsWith('one-of(', at)) {
      at += 7;
      let low = integer(), high = low, values = 1;
      while (source[at] === ',') {
        at += 1;
        const value = integer();
        if (value < low) low = value;
        if (value > high) high = value;
        values += 1;
      }
      expect(')');
      if (values < 2) error('one-of() needs at least two positions.');
      return { low, high, fuzzy: 'one-of' };
    }
    const value = integer();
    return { low: value, high: value, fuzzy: null };
  }
  const part = (kind, start, end, startFuzzy, endFuzzy, ref) =>
    ({ start, end, strand: stranded ? '+' : null, kind, startFuzzy, endFuzzy, ref });
  // A simple location ends at ",", ")" or the end of the text.
  function ended() {
    if (at < source.length && source[at] !== ',' && source[at] !== ')') unexpected();
  }
  function simple() {
    let ref = null;
    REFERENCE.lastIndex = at;
    const match = REFERENCE.exec(source);
    if (match) { ref = match[1]; at = REFERENCE.lastIndex; }
    const first = position();
    if (source[at] === '^') {
      at += 1;
      if (first.fuzzy) error('a site between two bases cannot have "<", ">", "(" or one-of.');
      const second = integer();
      ended();
      const n = first.low;
      if (second === n + 1 || (second === 1 && circular && ref === null && length !== null && n === length)) {
        return [part('between', n + 1, n, null, null, ref)];
      }
      error(`${n}^${second} is not between two neighbouring bases.`);
    }
    if (source.startsWith('..', at)) {
      at += 2;
      const second = position();
      ended();
      const start = first.low, end = second.high;
      if (end >= start) return [part('range', start, end, first.fuzzy, second.fuzzy, ref)];
      if (ref !== null) error(`${start}..${end} runs backwards.`);
      if (!circular) error(`${start}..${end} runs backwards. Only a circular sequence can have a range that crosses its origin.`);
      if (length === null || start > length) error(`${start}..${end} runs backwards and starts after the end of the sequence.`);
      // Crossing the origin of a circular sequence: start..length, then 1..end.
      return [part('range', start, length, first.fuzzy, null, ref), part('range', 1, end, null, second.fuzzy, ref)];
    }
    if (source[at] === '.' && first.fuzzy === null) {
      at += 1;
      const high = integer();
      ended();
      if (high < first.low) error(`${first.low}.${high} runs backwards.`);
      return [part('within', first.low, high, null, null, ref)];
    }
    ended();
    return [part('site', first.low, first.high, first.fuzzy, first.fuzzy, ref)];
  }
  function node(depth) {
    if (depth > GENBANK_LIMITS.locationDepth) error(`it is nested more than ${GENBANK_LIMITS.locationDepth} levels deep.`);
    if (source.startsWith('complement(', at)) {
      at += 11;
      const inner = node(depth + 1);
      if (source[at] === ',') error('complement() takes one location. Several parts go inside join() or order().');
      expect(')');
      inner.reverse();
      for (const item of inner) item.strand = item.strand === '-' ? '+' : '-';
      return inner;
    }
    for (const name of LIST_OPERATORS) {
      if (!source.startsWith(name + '(', at)) continue;
      at += name.length + 1;
      used.add(name);
      if (used.size > 1) error(`${[...used].join(' and ')} are combined. The INSDC feature table does not allow that.`);
      if (operator === null) operator = name;
      const list = node(depth + 1);
      while (source[at] === ',') {
        at += 1;
        for (const item of node(depth + 1)) list.push(item);
      }
      expect(')');
      return list;
    }
    const parts = simple();
    count += parts.length;
    if (count > GENBANK_LIMITS.locationParts) error(`it has more than ${number(GENBANK_LIMITS.locationParts)} parts.`);
    return parts;
  }
  const parts = node(0);
  if (at !== source.length) unexpected();
  // A single range across the origin is joined at the origin.
  return { parts, operator: operator ?? (parts.length > 1 ? 'join' : null) };
}

/** A part written back in INSDC form, for messages. */
export function describePart(part, length = null) {
  let text;
  if (part.kind === 'between') text = part.end === length && length !== null && part.start > length ? `${part.end}^1` : `${part.end}^${part.end + 1}`;
  else if (part.kind === 'within') text = `${part.start}.${part.end}`;
  else {
    const mark = fuzzy => (fuzzy === '<' || fuzzy === '>' ? fuzzy : '');
    text = part.kind === 'site' ? `${mark(part.startFuzzy)}${part.start}` : `${mark(part.startFuzzy)}${part.start}..${mark(part.endFuzzy)}${part.end}`;
  }
  if (part.ref) text = `${part.ref}:${text}`;
  return part.strand === '-' ? `complement(${text})` : text;
}

function strandOf(parts) {
  let strand;
  for (const part of parts) {
    if (strand === undefined) strand = part.strand;
    else if (strand !== part.strand) return 'mixed';
  }
  return strand ?? null;
}

// ------------------------------------------------------------------ reader --
const BETWEEN = 0, HEADER = 1, FEATURES = 2, SEQUENCE = 3, CONTIG = 4, OTHER = 5;
const SEQUENCE_HEADER = /^(?:ORIGIN|CONTIG|BASE COUNT|WGS_SCAFLD|WGS|TSA|TLS)(?:\s|$)/;
const HEADER_KEYWORD = /^( {0,3})([A-Z][A-Z_]*(?: COUNT)?)(?: +(.*))?$/;
const LINEAGE_ENDS = new Set(['Bacteria.', 'Archaea.', 'Eukaryota.', 'Unclassified.', 'Viruses.', 'cellular organisms.', 'other sequences.', 'unclassified sequences.']);
const NUCLEOTIDE_TEXT = /[^ACGTURYSWKMBDHVNacgturyswkmbdhvn]/;
const PROTEIN_TEXT = /[^A-Za-z*]/;
// A line that starts a qualifier: "/name=", or one of the qualifiers that the
// INSDC feature table defines without a value. Inside quotes such a line can
// still belong to the value (real records have notes with "/prediction=(...)").
const QUALIFIER_START = /^\/(?:[A-Za-z0-9_]+=|(?:pseudo|environmental_sample|focus|germline|macronuclear|proviral|rearranged|ribosomal_slippage|trans_splicing|transgenic|partial|metagenomic)$)/;
// But "/name=" followed by a single quote cannot: inside a value a quote is written "".
const QUOTED_QUALIFIER_START = /^\/[A-Za-z0-9_]+="(?!")/;

function countQuotes(text) {
  let quotes = 0;
  for (let at = text.indexOf('"'); at >= 0; at = text.indexOf('"', at + 1)) quotes += 1;
  return quotes;
}

function notGenBank(line, lineNumber) {
  if (line.startsWith('>')) return 'This looks like a FASTA file. A GenBank file starts with a LOCUS line.';
  if (/^ID {3}/.test(line)) return 'This looks like an EMBL file. Only GenBank flat files are read here.';
  if (line.startsWith('##gff-version')) return 'This looks like a GFF3 file. A GenBank file starts with a LOCUS line.';
  if (line.startsWith('@')) return 'This looks like a FASTQ file. A GenBank file starts with a LOCUS line.';
  return `Line ${number(lineNumber)} should start a GenBank record with "LOCUS". This does not look like a GenBank flat file.`;
}

// Estimate retained strings, containers and fields without serializing them.
// Reader output contains only shallow, acyclic objects. The budget estimates
// storage, and actual heap use varies between browsers.
function retainedCost(value) {
  if (typeof value === 'string') return 32 + 2 * value.length;
  if (!value || typeof value !== 'object') return 0;
  let bytes = 64;
  if (Array.isArray(value)) {
    for (const item of value) bytes += 16 + retainedCost(item);
  } else {
    for (const key of Object.keys(value)) bytes += 32 + retainedCost(value[key]);
  }
  return bytes;
}

/**
 * Streaming GenBank reader. push(chunk) takes a string or Uint8Array, cut
 * anywhere. finish() returns { records, problems, problemsDropped, lines }.
 * progress() returns { lines, characters, records }.
 */
export function createGenBankReader({ keepSequence = true, onRecord = null, onMetadata = null, onProblem = null, keepRecords = onRecord === null, maxSequenceBases = GENBANK_LIMITS.sequenceBases,
  maxCollectionBytes = GENBANK_LIMITS.collectionBytes } = {}) {
  if (onRecord !== null && typeof onRecord !== 'function') throw new TypeError('onRecord must be a function');
  if (onMetadata !== null && (typeof onMetadata !== 'function' || onRecord !== null || keepRecords !== false || keepSequence !== false)) {
    throw new TypeError('Metadata-only inspection requires a callback, no record collection and no sequence collection.');
  }
  if (onProblem !== null && (!onMetadata || typeof onProblem !== 'function')) {
    throw new TypeError('Streaming problems requires a metadata-only reader and a callback.');
  }
  if (!Number.isSafeInteger(maxSequenceBases) || maxSequenceBases < 1 || maxSequenceBases > GENBANK_LIMITS.sequenceBases) {
    throw new TypeError(`maxSequenceBases must be a whole number from 1 to ${number(GENBANK_LIMITS.sequenceBases)}`);
  }
  if (!Number.isSafeInteger(maxCollectionBytes) || maxCollectionBytes < 1 || maxCollectionBytes > GENBANK_LIMITS.collectionBytes) {
    throw new TypeError('maxCollectionBytes must be a positive whole number up to ' + number(GENBANK_LIMITS.collectionBytes));
  }
  let metadataRoom = maxCollectionBytes, textRoom = GENBANK_LIMITS.sequenceBases;
  let decoder = null, carry = '', afterCR = false, finished = false;
  let lineNumber = 0, characters = 0, recordCount = 0, emitted = 0;
  let state = BETWEEN, rec = null, header = null, feature = null, qual = null;
  let pieces = [], strayReported = false, metadataChars = 0, metadataLines = 0;
  const records = [], problems = [];
  let problemsDropped = 0;

  // At most GENBANK_LIMITS.problems are kept, for the file and its records
  // together, so a file of junk cannot fill the memory. The rest are counted.
  function problem(record, line, message, severity = 'error') {
    const item = { severity, record: record ? record.index : null, id: null, line,
      message: message.length > 512 ? message.slice(0, 512) + '…' : message };
    if (onProblem) {
      onProblem(item);
      return item;
    }
    if (problems.length >= GENBANK_LIMITS.problems) { problemsDropped += 1; return item; }
    // Detached diagnostic text cannot pin a much larger source string.
    if (!keepRecords) item.message = [...item.message].join('');
    problems.push(item);
    if (record) record.problems.push(item);
    return item;
  }

  function newRecord(line) {
    recordCount += 1;
    return {
      index: recordCount, line, name: '', locusLength: null, unit: null, moleculeType: null, topology: null,
      division: null, date: null, definition: '', accessions: [], version: null, id: null, keywords: [],
      source: '', organism: '', taxonomy: [], dblink: [], comment: '', references: 0, segment: null, contig: null,
      features: [], hasSequence: false, length: 0, sequence: null, complete: false, problems: [],
      _numbering: 0, _letters: 0, _unnumbered: false, _replacement: false,
    };
  }

  function parseLocus(line) {
    const tokens = line.slice(5).trim().split(/\s+/).filter(Boolean);
    const unitAt = tokens.findIndex((token, i) => i > 0 && /^(?:bp|aa|rc)$/.test(token) && /^\d+$/.test(tokens[i - 1]));
    if (unitAt < 0) {
      rec.name = tokens[0] ?? '';
      problem(rec, lineNumber, 'The LOCUS line has no length in bp or aa, so the sequence length cannot be checked.', 'warning');
      return;
    }
    rec.name = tokens.slice(0, unitAt - 1).join(' ');
    rec.locusLength = Number(tokens[unitAt - 1]);
    if (!Number.isSafeInteger(rec.locusLength)) {
      problem(rec, lineNumber, 'The recorded length is too large to check exactly.');
      rec.locusLength = null;
    }
    rec.unit = tokens[unitAt];
    for (const token of tokens.slice(unitAt + 1)) {
      if (/^(?:linear|circular)$/i.test(token)) rec.topology = token.toLowerCase();
      else if (/^\d{1,2}-[A-Za-z]{3}-\d{4}$/.test(token)) rec.date = token;
      else if (rec.moleculeType === null && rec.topology === null && /(?:DNA|RNA)$/i.test(token)) rec.moleculeType = token;
      else if (/^[A-Z]{3}$/.test(token)) rec.division = token;
    }
  }

  function flushHeader() {
    if (!header) return;
    const { key, texts } = header;
    header = null;
    const joined = texts.filter(Boolean).join(' ');
    switch (key) {
      case 'DEFINITION': {
        // The final period belongs to the format, not to the text (GenBank release notes 3.4.5).
        const text = joined.endsWith('.') ? joined.slice(0, -1) : joined;
        rec.definition = rec.definition ? `${rec.definition} ${text}` : text;
        break;
      }
      case 'ACCESSION':
        for (const accession of joined.replace(/;/g, ' ').split(/\s+/)) {
          if (accession && !rec.accessions.includes(accession)) rec.accessions.push(accession);
        }
        break;
      case 'VERSION': rec.version = joined.split(/\s+/)[0] || null; break;
      case 'KEYWORDS': {
        const text = joined === '.' ? '' : joined.endsWith('.') ? joined.slice(0, -1) : joined;
        for (const word of text.split(';')) if (word.trim()) rec.keywords.push(word.trim());
        break;
      }
      case 'SOURCE': rec.source = joined.endsWith('.') ? joined.slice(0, -1) : joined; break;
      case 'ORGANISM': {
        let organism = texts[0] ?? '', lineage = '';
        for (const text of texts.slice(1)) {
          if (lineage || text.includes(';') || LINEAGE_ENDS.has(text)) lineage += ` ${text}`;
          else if (text !== '.') organism += ` ${text}`;
        }
        rec.organism = organism.trim();
        const tax = lineage.trim();
        const body = tax.endsWith('.') ? tax.slice(0, -1) : tax;
        rec.taxonomy = body && body !== '.' ? body.split(';').map(item => item.trim()).filter(Boolean) : [];
        break;
      }
      case 'DBLINK': for (const text of texts) if (text) rec.dblink.push(text); break;
      case 'COMMENT': rec.comment = rec.comment ? `${rec.comment}\n${texts.join('\n')}` : texts.join('\n'); break;
      case 'REFERENCE': rec.references += 1; break;
      case 'SEGMENT': rec.segment = joined; break;
      default: break;
    }
  }

  function headerLine(line) {
    if (line.startsWith('FEATURES')) { flushHeader(); state = FEATURES; return; }
    if (SEQUENCE_HEADER.test(line)) { flushHeader(); sequenceSection(line); return; }
    if (line.startsWith('//')) { flushHeader(); endRecord(true); return; }
    const match = HEADER_KEYWORD.exec(line);
    if (match) {
      flushHeader();
      header = { key: match[2], line: lineNumber, texts: [(match[3] ?? '').trim()] };
      return;
    }
    if (line.trim() === '') return;
    if (header && /^ {4,}/.test(line)) { header.texts.push(line.trim()); return; }
    problem(rec, lineNumber, `Line ${number(lineNumber)} in the record header was not understood and was ignored.`, 'warning');
  }

  // "(" minus ")" in a piece of location text. A location goes on while it ends
  // with "," or has more "(" than ")". The pieces, their length, the count and
  // the last character are kept as lines are added, so a location wrapped over
  // many lines is read in linear time.
  function depthOf(text) {
    let depth = 0;
    for (let i = 0; i < text.length; i += 1) {
      const c = text.charCodeAt(i);
      if (c === 40) depth += 1;
      else if (c === 41) depth -= 1;
    }
    return depth;
  }
  const locationOpen = item => item.comma || item.depth > 0;
  function addLocation(item, piece) {
    item.pieces.push(piece);
    item.size += piece.length;
    item.depth += depthOf(piece);
    if (piece) item.comma = piece.endsWith(',');
  }

  function startFeature(type, text) {
    if (rec.features.length >= GENBANK_LIMITS.featuresPerRecord) {
      fail(`Record ${rec.index} has more than ${number(GENBANK_LIMITS.featuresPerRecord)} features.`, { line: lineNumber, record: rec.index });
    }
    feature = { type, line: lineNumber, pieces: [], size: 0, depth: 0, comma: false, qualifiers: [] };
    addLocation(feature, text.trim());
    qual = null;
  }

  // A quoted value that cannot go on: its closing quote is missing, or a quote
  // inside it was not written "". It ends before its first line that starts a
  // qualifier, the problem is reported, and the lines after it are read again.
  function cutOpenValue() {
    const cut = qual.pieces.findIndex((piece, i) => i > 0 && QUALIFIER_START.test(piece));
    if (cut < 0) return false;
    const { key, line } = qual;
    const rest = qual.pieces.slice(cut), restLines = qual.lines.slice(cut);
    qual.pieces = qual.pieces.slice(0, cut);
    qual.lines = qual.lines.slice(0, cut);
    const where = `It was ended before line ${number(restLines[0])}, which starts another qualifier.`;
    problem(rec, line, qual.pieces.join(' ').endsWith('"')
      ? `The value of /${key} that starts on line ${number(line)} has an odd number of quote marks (a quote inside a value is written ""). ${where}`
      : `The value of /${key} that starts on line ${number(line)} has no closing quote. ${where}`);
    qual.open = false;
    qual.unclosed = true;
    finishQualifier();
    const current = lineNumber;
    rest.forEach((piece, i) => { lineNumber = restLines[i]; featureContinuation(piece); });
    lineNumber = current;
    return true;
  }

  function finishQualifier() {
    if (!qual) return;
    if (qual.open && cutOpenValue()) { finishQualifier(); return; }
    const { key, line } = qual;
    let value;
    if (qual.quoted) {
      const text = qual.pieces.join(' ');
      if (qual.open || qual.unclosed) {
        if (qual.open) problem(rec, line, `The value of /${key} that starts on line ${number(line)} has no closing quote.`);
        value = text.length > 1 && text.endsWith('"') ? text.slice(1, -1) : text.slice(1);
      } else {
        const last = text.lastIndexOf('"');
        if (last !== text.length - 1) problem(rec, line, `The value of /${key} on line ${number(line)} has text after its closing quote.`, 'warning');
        value = text.slice(1, last);
      }
      value = value.replaceAll('""', '"');
    } else {
      value = qual.pieces.join(' ');
    }
    if (key === 'translation') value = value.replace(/\s+/g, '');
    feature.qualifiers.push([key, value]);
    qual = null;
  }

  function startQualifier(content) {
    finishQualifier();
    const equals = content.indexOf('=');
    const key = (equals < 0 ? content.slice(1) : content.slice(1, equals)).trim();
    if (!/^[A-Za-z0-9_]+$/.test(key)) problem(rec, lineNumber, `Line ${number(lineNumber)} has the qualifier name "/${clip(key, 40)}", which is not a valid name.`, 'warning');
    if (equals < 0) { feature.qualifiers.push([key, null]); return; }
    let raw = content.slice(equals + 1);
    if (/^ +"/.test(raw)) raw = raw.trimStart();
    const quoted = raw.startsWith('"');
    const quotes = quoted ? countQuotes(raw) : 0;
    qual = { key, line: lineNumber, pieces: [raw], lines: [lineNumber], quoted, quotes, open: quotes % 2 === 1, unclosed: false, size: raw.length };
  }

  function addPiece(content) {
    qual.size += content.length + 1;
    if (qual.size > GENBANK_LIMITS.qualifierChars) {
      fail(`The value of /${qual.key} that starts on line ${number(qual.line)} is longer than ${number(GENBANK_LIMITS.qualifierChars)} characters.`, { line: lineNumber, record: rec.index });
    }
    qual.pieces.push(content);
    qual.lines.push(lineNumber);
  }

  function featureContinuation(content) {
    if (!content) return;
    if (!feature) {
      problem(rec, lineNumber, `Line ${number(lineNumber)} comes before the first feature and was ignored.`, 'warning');
      return;
    }
    if (qual && qual.open) {
      // Inside quotes a line belongs to the value, even one that starts with
      // "/name=". The value ends when its quote marks pair up.
      addPiece(content);
      if (QUOTED_QUALIFIER_START.test(content)) { cutOpenValue(); return; }
      qual.quotes += countQuotes(content);
      qual.open = qual.quotes % 2 === 1;
      return;
    }
    // A location never holds "/", so a qualifier line always ends it.
    if (!qual && feature.qualifiers.length === 0 && content[0] !== '/' && (locationOpen(feature) || content[0] === ')' || content[0] === ',')) {
      addLocation(feature, content);
      if (feature.size > GENBANK_LIMITS.locationChars) {
        fail(`The location of the feature on line ${number(feature.line)} is longer than ${number(GENBANK_LIMITS.locationChars)} characters.`, { line: lineNumber, record: rec.index });
      }
      return;
    }
    if (content[0] === '/') { startQualifier(content); return; }
    if (qual) { addPiece(content); return; }
    problem(rec, lineNumber, `Line ${number(lineNumber)} is not a qualifier of the ${feature.type} feature on line ${number(feature.line)} and was ignored.`, 'warning');
  }

  function endFeature() {
    if (!feature) return;
    finishQualifier();
    const { type, line, qualifiers } = feature;
    const text = feature.pieces.join('');
    feature = null;
    let parts = [], operator = null, error = null;
    try {
      ({ parts, operator } = parseLocation(text, { length: rec.locusLength, circular: rec.topology === 'circular', stranded: rec.unit !== 'aa' }));
    } catch (caught) {
      if (!(caught instanceof GenBankError)) throw caught;
      error = caught.message;
      problem(rec, line, `The ${type} feature on line ${number(line)} has a location that could not be read, so it has no parts. ${error}`);
    }
    rec.features.push({ type, line, location: text.replace(/\s+/g, ''), operator, parts, strand: strandOf(parts),
      remote: parts.some(part => part.ref !== null), qualifiers, error });
  }

  function featureLine(line) {
    if (line.trim() === '') return;
    if (line.charCodeAt(0) !== 32) {
      endFeature();
      if (SEQUENCE_HEADER.test(line)) sequenceSection(line);
      else if (line.startsWith('//')) endRecord(true);
      else if (line.startsWith('LOCUS')) { unterminated(); beginRecord(line); }
      else problem(rec, lineNumber, `Line ${number(lineNumber)} in the feature table was not understood and was ignored.`, 'warning');
      return;
    }
    if (line.slice(0, 21).trim() !== '') {
      endFeature();
      const match = /^\s+(\S+)\s*(.*)$/.exec(line);
      startFeature(match[1], match[2]);
      return;
    }
    featureContinuation(line.slice(21).trim());
  }

  function sequenceSection(line) {
    if (line.startsWith('ORIGIN')) { state = SEQUENCE; rec.hasSequence = true; return; }
    if (line.startsWith('CONTIG')) { state = CONTIG; rec.contig = line.slice(6).trim(); return; }
    state = OTHER;
  }

  function sequenceLine(line) {
    if (line.charCodeAt(0) === 47 && line.startsWith('//')) { endRecord(true); return; }
    if (line.startsWith('LOCUS')) { unterminated(); beginRecord(line); return; }
    const n = line.length;
    let i = 0;
    while (i < n && line.charCodeAt(i) === 32) i += 1;
    if (i === n) return;
    let position = 0, digits = 0;
    while (i < n) {
      const c = line.charCodeAt(i);
      if (c < 48 || c > 57) break;
      position = position * 10 + (c - 48);
      digits += 1;
      i += 1;
    }
    let body = line.slice(i);
    if (body.indexOf(' ') >= 0) body = body.replaceAll(' ', '');
    if (!digits) {
      if (!rec._unnumbered) problem(rec, lineNumber, `Line ${number(lineNumber)} in the sequence has no position number at its start.`, 'warning');
      rec._unnumbered = true;
    } else if (position !== rec.length + 1) {
      if (rec._numbering === 0) {
        problem(rec, lineNumber, `Line ${number(lineNumber)} starts at position ${number(position)}, but ${number(rec.length + 1)} was expected. Sequence lines may be missing or repeated.`);
      }
      rec._numbering += 1;
    }
    if (!body) return;
    const bad = (rec.unit === 'aa' ? PROTEIN_TEXT : NUCLEOTIDE_TEXT).exec(body);
    if (bad) {
      if (rec._letters === 0) {
        const what = rec.unit === 'aa' ? 'an amino-acid code' : 'a nucleotide code';
        problem(rec, lineNumber, `Line ${number(lineNumber)} has "${bad[0]}" in the sequence, which is not ${what}.`);
      }
      rec._letters += 1;
    }
    rec.length += body.length;
    if (keepSequence) {
      if (rec.length > maxSequenceBases) {
        fail(`Record ${rec.index} has more than ${number(maxSequenceBases)} letters, too many to hold in memory. Read it with keepSequence: false.`, { line: lineNumber, record: rec.index });
      }
      if (keepRecords && rec.length > textRoom) {
        const record = rec.index;
        finished = true;
        records.length = pieces.length = 0;
        rec = null;
        fail('Collected text exceeds the storage budget. Read without collecting records.', { line: lineNumber, record });
      }
      pieces.push(body.toUpperCase());
    }
  }

  function otherLine(line) {
    if (line.startsWith('//')) endRecord(true);
    else if (line.startsWith('ORIGIN') || line.startsWith('CONTIG')) sequenceSection(line);
    else if (line.startsWith('LOCUS')) { unterminated(); beginRecord(line); }
    else if (state === CONTIG && /^ {12}/.test(line)) rec.contig += line.trim();
  }

  function idOf(record) {
    const version = record.version;
    const match = version ? /^(.+)\.(\d+)$/.exec(version) : null;
    if (match) return `${record.accessions[0] ?? match[1]}.${match[2]}`;
    if (version) return version;
    if (record.accessions.length) return record.accessions[0];
    return record.name || `record${record.index}`;
  }

  // A record whose "//" never came: reported, then closed.
  function unterminated() {
    problem(rec, lineNumber, `Record ${rec.index} has no closing "//" line before line ${number(lineNumber)}. The record may be incomplete.`);
    endRecord(false);
  }

  function endRecord(closed) {
    endFeature();
    flushHeader();
    const record = rec;
    record.id = idOf(record);
    record.complete = closed;
    record.sequence = keepSequence && record.hasSequence ? pieces.join('') : null;
    pieces = [];
    const unit = record.unit === 'aa' ? 'residues' : 'bases';
    if (record._numbering > 1) problem(record, record.line, `${number(record._numbering - 1)} more sequence lines in record ${record.index} start at an unexpected position.`);
    if (record._letters > 1) problem(record, record.line, `${number(record._letters - 1)} more sequence lines in record ${record.index} have letters that are not sequence codes.`);
    if (!record.hasSequence) {
      problem(record, record.line, record.contig
        ? `Record ${record.index} has no sequence, only a CONTIG line that joins other records. Download it as GenBank with parts (rettype gbwithparts) to include the sequence.`
        : `Record ${record.index} has no ORIGIN section, so it has no sequence.`);
    } else if (record.locusLength !== null && record.length !== record.locusLength) {
      problem(record, record.line, `The sequence of record ${record.index} has ${number(record.length)} ${unit}, but its LOCUS line says ${number(record.locusLength)}.`);
    }
    // A record cut off early is checked against the length its LOCUS line gives,
    // so the missing bases are reported once and not again for every feature.
    const length = record.hasSequence && (closed || record.locusLength === null) ? record.length : record.locusLength;
    if (length !== null) checkBounds(record, length);
    // The inspector identifies issues by row. A sliced identifier on every
    // diagnostic could retain entire input chunks until the scan finishes.
    if (!onMetadata && record.problems.length) {
      const displayId = [...(record.id || '').slice(0, 256)].join('');
      for (const item of record.problems) item.id = displayId;
    }
    for (const key of ['_numbering', '_letters', '_unnumbered', '_replacement']) delete record[key];
    if (keepRecords) {
      const { sequence, ...metadata } = record;
      const bytes = 64 + retainedCost(metadata);
      if (bytes > metadataRoom) {
        // A failed collection must never return a partial result on finish().
        finished = true;
        records.length = 0;
        rec = null;
        fail('Collected metadata exceeds the estimated ' + number(maxCollectionBytes) +
          '-byte budget. Read without collecting records.', { line: record.line, record: record.index });
      }
      metadataRoom -= bytes;
      textRoom -= sequence?.length ?? 0;
      records.push(record);
    }
    rec = null;
    header = null;
    state = BETWEEN;
    strayReported = false;
    emitted += 1;
    if (onMetadata) onMetadata({
      record: record.index, id: record.id, declared: record.locusLength, read: record.length,
      unit: record.unit, features: record.features.length, complete: record.complete
    });
    if (onRecord) onRecord(record);
  }

  function checkBounds(record, length) {
    const circular = record.topology === 'circular';
    const unit = record.unit === 'aa' ? 'residues' : 'bases';
    for (const item of record.features) {
      for (const part of item.parts) {
        if (part.ref !== null) continue;
        const inside = part.kind === 'between'
          ? part.end <= length - 1 || (circular && part.end === length)
          : part.end <= length;
        if (!inside) {
          problem(record, item.line, `The ${item.type} feature on line ${number(item.line)} has the part ${describePart(part, length)}, which is outside the sequence of ${number(length)} ${unit}.`);
        }
      }
      if (!circular && item.operator === 'join' && !item.qualifiers.some(([key]) => key === 'trans_splicing')) {
        const local = item.parts.filter(part => part.ref === null);
        for (let i = 1; i < local.length; i += 1) {
          const before = local[i - 1], after = local[i];
          const back = before.strand === '-' ? after.strand === '-' && after.end > before.end : after.strand === '+' && after.start < before.start;
          if (back) {
            problem(record, item.line, `The ${item.type} feature on line ${number(item.line)} joins ${describePart(after)} after ${describePart(before)}, going back across the start of a linear sequence. Only a circular sequence can join across its origin.`, 'warning');
            break;
          }
        }
      }
    }
  }

  function beginRecord(line) {
    rec = newRecord(lineNumber);
    pieces = [];
    parseLocus(line);
    state = HEADER;
    header = null;
    feature = null;
    qual = null;
  }

  function processLine(raw) {
    lineNumber += 1;
    let line = raw;
    // Limit accumulated annotation text independently of streamed sequence size.
    if (/^LOCUS(?:\s|$)/.test(line)) { metadataChars = 0; metadataLines = 0; }
    if (state !== SEQUENCE || line.startsWith('LOCUS')) {
      metadataChars += raw.length;
      if (++metadataLines > 150000 || metadataChars > 8 * 1024 * 1024) {
        fail('Metadata exceeds 150,000 lines or 8,388,608 characters in one record.', { line: lineNumber });
      }
    }
    if (lineNumber === 1 && line.charCodeAt(0) === 0xfeff) line = line.slice(1);
    if (rec && !rec._replacement && line.indexOf('\uFFFD') >= 0) {
      rec._replacement = true;
      problem(rec, lineNumber, `Line ${number(lineNumber)} has bytes that are not UTF-8 text. They were replaced with "\uFFFD".`, 'warning');
    }
    switch (state) {
      case BETWEEN:
        if (line.trim() === '') return;
        if (line.startsWith('LOCUS')) { beginRecord(line); return; }
        if (!emitted && !rec) fail(notGenBank(line, lineNumber), { line: lineNumber });
        if (!strayReported) problem(null, lineNumber, `Line ${number(lineNumber)} is outside any record and was ignored.`, 'warning');
        strayReported = true;
        return;
      case HEADER: if (line.startsWith('LOCUS')) { unterminated(); beginRecord(line); return; } headerLine(line); return;
      case FEATURES: featureLine(line); return;
      case SEQUENCE: sequenceLine(line); return;
      default: otherLine(line);
    }
  }

  function pushText(text) {
    characters += text.length;
    const n = text.length;
    let from = 0;
    if (afterCR) {
      afterCR = false;
      if (text.charCodeAt(0) === 10) from = 1;
    }
    let nextCR = text.indexOf('\r', from), nextLF = text.indexOf('\n', from);
    if (nextCR < 0) nextCR = n;
    if (nextLF < 0) nextLF = n;
    while (from < n) {
      const end = nextCR < nextLF ? nextCR : nextLF;
      if (end >= n) {
        carry += text.slice(from);
        if (carry.length > GENBANK_LIMITS.lineChars) {
          fail(`Line ${number(lineNumber + 1)} is longer than ${number(GENBANK_LIMITS.lineChars)} characters. This does not look like a GenBank file.`, { line: lineNumber + 1 });
        }
        return;
      }
      const piece = text.slice(from, end);
      const line = carry ? carry + piece : piece;
      carry = '';
      if (line.length > GENBANK_LIMITS.lineChars) {
        fail(`Line ${number(lineNumber + 1)} is longer than ${number(GENBANK_LIMITS.lineChars)} characters. This does not look like a GenBank file.`, { line: lineNumber + 1 });
      }
      processLine(line);
      if (end === nextCR) {
        if (end + 1 < n) from = text.charCodeAt(end + 1) === 10 ? end + 2 : end + 1;
        else { afterCR = true; from = end + 1; }
      } else from = end + 1;
      if (nextCR < from) { nextCR = text.indexOf('\r', from); if (nextCR < 0) nextCR = n; }
      if (nextLF < from) { nextLF = text.indexOf('\n', from); if (nextLF < 0) nextLF = n; }
    }
  }

  function push(chunk) {
    if (finished) throw new GenBankError('This reader has finished. Make a new reader for another file.');
    if (typeof chunk === 'string') { pushText(chunk); return; }
    if (!(chunk instanceof Uint8Array)) throw new TypeError('push() takes a string or a Uint8Array');
    if (!decoder) {
      if (chunk.length >= 2 && chunk[0] === 0x1f && chunk[1] === 0x8b) fail('This file is gzip-compressed. Decompress it first, then open the GenBank file.');
      decoder = new TextDecoder('utf-8');
    }
    pushText(decoder.decode(chunk, { stream: true }));
  }

  function finish() {
    if (finished) throw new GenBankError('This reader has finished already.');
    if (decoder) {
      const tail = decoder.decode();
      if (tail) pushText(tail);
    }
    if (carry) { const line = carry; carry = ''; processLine(line); }
    finished = true;
    if (rec) {
      problem(rec, lineNumber, `The file ends inside record ${rec.index} (${idOf(rec)}) before its closing "//" line. The record may be incomplete.`);
      endRecord(false);
    }
    if (!emitted) fail('The file has no GenBank records. A GenBank file starts with a LOCUS line.');
    return { records, problems, problemsDropped, lines: lineNumber };
  }

  return { push, finish, progress: () => ({ lines: lineNumber, characters, records: emitted }) };
}

/** Read a whole GenBank file given as one string or Uint8Array. */
export function parseGenBank(text, options = {}) {
  const reader = createGenBankReader(options);
  reader.push(text);
  return reader.finish();
}

/** One plain sentence for a problem, naming the record and the line. */
export function formatProblem(item) {
  const where = [];
  if (item.record !== null) where.push(`Record ${item.record}${item.id ? ` (${item.id})` : ''}`);
  if (item.line !== null) where.push(`line ${number(item.line)}`);
  return where.length ? `${where.join(', ')}: ${item.message}` : item.message;
}
