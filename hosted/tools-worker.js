import { createScanner, createFastqToFasta, createFastaRewriter, parseIdList, parseMotif, ToolError } from './core/seqtools.js';
import { Gunzip } from './core/vendor/fflate-0.8.4.js';
import { BUILD } from './core/workspace.js';
import { runOperation, MEMORY_OUTPUT, guardCell, GUARD_NOTE } from './tools.js';

// One File per worker. The file is read in slices and never held whole.
// Only running totals, progress and the finished result cross back to the page.
export const TOOL_NAME = 'DNAse sequence tools';
export const READ_BYTES = 2 * 1024 * 1024;
// A gzip stream can expand about a thousandfold. Small compressed steps bound
// how much plain data exists at once. The engine also receives bounded pieces.
const GZIP_STEP = 64 * 1024;
const FEED_STEP = 1024 * 1024;
const PROGRESS_MS = 100;
const MEMORY_BLOB = 8 * 1024 * 1024;

export class Cancelled extends Error {
  constructor() { super('Cancelled.'); this.name = 'Cancelled'; }
}
class WriteError extends Error {}
// The result is held in memory and would pass the size the page allowed.
export class MemoryLimit extends Error {
  constructor(limit) { super('The result is larger than the memory limit.'); this.name = 'MemoryLimit'; this.limit = limit; }
}

const READ_FAILED = 'The file could not be read to the end. It may have been moved, changed or disconnected. Choose it again and retry.';
const WRITE_FAILED = 'The output file could not be written. Check free disk space and permissions, then retry.';
const GZIP_UNCHECKED = ' The file is gzip-compressed and its checksum had not been reached at this point, so a damaged file is also possible.';
const GZIP_DAMAGED = 'The gzip data could not be decompressed. The file is damaged, was cut short, or has other data after the compressed part.';

// Compressed and container formats that are recognised only to explain why they are not read.
const UNSUPPORTED = [
  [[0x42, 0x5a, 0x68], 'bzip2'],
  [[0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00], 'xz'],
  [[0x28, 0xb5, 0x2f, 0xfd], 'Zstandard'],
  [[0x50, 0x4b, 0x03, 0x04], 'ZIP'],
];

const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n += 1) {
  let c = n;
  for (let bit = 0; bit < 8; bit += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  CRC_TABLE[n] = c >>> 0;
}
// Running CRC-32 as used by gzip. Start with 0xffffffff and invert at the end.
export function crc32(state, bytes) {
  let c = state;
  for (let i = 0; i < bytes.length; i += 1) c = CRC_TABLE[(c ^ bytes[i]) & 255] ^ (c >>> 8);
  return c >>> 0;
}

async function readSlice(file, start, end) {
  let buffer;
  try { buffer = await file.slice(start, end).arrayBuffer(); }
  catch { throw new Error(READ_FAILED); }
  if (!(buffer instanceof ArrayBuffer) || buffer.byteLength !== end - start) throw new Error(READ_FAILED);
  return new Uint8Array(buffer);
}

// Reads `file` in order and hands plain bytes to feed(). gzip is detected by
// its magic bytes, never by the file name, and every member's CRC-32 and
// length are compared with its trailer. Resolves when all bytes were fed.
export async function streamFile(file, feed, hooks = {}) {
  const { onRead = () => {}, cancelled = () => false, drain = async () => {}, readBytes = READ_BYTES } = hooks;
  const total = file?.size;
  if (!file || typeof file.slice !== 'function' || !Number.isSafeInteger(total) || total < 0) {
    throw new ToolError('Choose a readable file and try again.');
  }
  if (!total) throw new ToolError('The file is empty.');
  let offset = 0, plainBytes = 0;
  let previous = new Uint8Array(0), previousStart = 0, current = previous, currentStart = 0;
  let gunzip = null, crc = 0xffffffff, length = 0, members = 0, handed = 0;
  // One slice of gzip input can expand about a thousandfold. Progress is therefore
  // also reported for every piece of decompressed output, with the same input position.
  const give = bytes => {
    for (let at = 0; at < bytes.length; at += FEED_STEP) {
      const piece = bytes.subarray(at, at + FEED_STEP);
      feed(piece);
      plainBytes += piece.length;
      if (gunzip) onRead(handed, total, plainBytes);
    }
  };

  const late = [];
  const sameTrailer = (bytes, expected) => {
    const view = new DataView(bytes.buffer, bytes.byteOffset, 8);
    return view.getUint32(0, true) === expected.crc && view.getUint32(4, true) === expected.length;
  };
  let checksumFailed = false;
  const mismatch = member => {
    checksumFailed = true;
    return new ToolError(`The gzip checksum of member ${member.toLocaleString('en-US')} does not match its contents. The file is damaged or incomplete.`);
  };
  // The eight bytes before `end`, when they are still in the two newest slices.
  function recent(end) {
    const start = end - 8;
    if (start < previousStart || end > currentStart + current.length) return null;
    const bytes = new Uint8Array(8);
    for (let i = 0; i < 8; i += 1) {
      const at = start + i;
      bytes[i] = at >= currentStart ? current[at - currentStart] : previous[at - previousStart];
    }
    return bytes;
  }
  function closeMember(end) {
    members += 1;
    const expected = { end, member: members, crc: (crc ^ 0xffffffff) >>> 0, length };
    crc = 0xffffffff; length = 0;
    const bytes = end >= 18 ? recent(end) : null;
    if (!bytes) late.push(expected);
    else if (!sameTrailer(bytes, expected)) throw mismatch(expected.member);
  }
  function startGzip() {
    gunzip = new Gunzip();
    gunzip.ondata = data => {
      crc = crc32(crc, data);
      length = (length + data.length) % 4294967296;
      give(data);
    };
    gunzip.onmember = closeMember;
  }
  function inflate(bytes, final) {
    try { gunzip.push(bytes, final); }
    catch (error) {
      if (error instanceof MemoryLimit) throw error;
      if (!(error instanceof ToolError)) throw new ToolError(GZIP_DAMAGED);
      if (checksumFailed) throw error;
      // The engine refused the decompressed text before this member's checksum
      // could be compared. Its message is kept, and the open question is stated.
      throw new ToolError(error.message + GZIP_UNCHECKED);
    }
  }

  while (offset < total) {
    if (cancelled()) throw new Cancelled();
    const count = Math.min(readBytes, total - offset);
    const block = await readSlice(file, offset, offset + count);
    if (cancelled()) throw new Cancelled();
    if (!offset) {
      if (block.length >= 2 && block[0] === 0x1f && block[1] === 0x8b) startGzip();
      else for (const [magic, name] of UNSUPPORTED) {
        if (magic.every((byte, i) => block[i] === byte)) {
          throw new ToolError(`This looks like a ${name} file. Only plain text and gzip files are read. Decompress it first.`);
        }
      }
    }
    previous = current; previousStart = currentStart; current = block; currentStart = offset;
    if (gunzip) {
      for (let at = 0; at < block.length; at += GZIP_STEP) {
        handed = offset + at;
        inflate(block.subarray(at, at + GZIP_STEP), false);
        await drain();
        if (cancelled()) throw new Cancelled();
      }
    } else {
      give(block);
      await drain();
    }
    offset += count;
    handed = offset;
    onRead(offset, total, plainBytes);
  }
  if (gunzip) {
    inflate(new Uint8Array(0), true);
    await drain();
    if (total < 18) throw new ToolError(GZIP_DAMAGED);
    // The last member has no following header, so its trailer is the end of the file.
    closeMember(total);
    for (const expected of late) {
      if (expected.end < 18) throw new ToolError(GZIP_DAMAGED);
      if (!sameTrailer(await readSlice(file, expected.end - 8, expected.end), expected)) throw mismatch(expected.member);
    }
  }
  return { compression: gunzip ? 'gzip' : 'none', gzipMembers: gunzip ? members : 0, plainBytes };
}

const seconds = (from, to) => Math.max(0, (to - from) / 1000);

// Collects a result in memory as Blob pieces and refuses to hold more than
// `limit` bytes. The limit is on the output itself, so a small gzip file that
// expands a thousandfold is stopped by what it produces, not by its own size.
export function memorySink(limit) {
  let blobs = [], parts = [], held = 0, total = 0;
  return {
    limit,
    write: async bytes => {
      if (total + bytes.length > limit) throw new MemoryLimit(limit);
      parts.push(bytes); held += bytes.length; total += bytes.length;
      if (held >= MEMORY_BLOB) { blobs.push(new Blob(parts)); parts = []; held = 0; }
    },
    bytes: () => total,
    blob: () => new Blob([...blobs, ...parts], { type: 'text/x-fasta' }),
  };
}

// Output pieces wait here while one slice is read, then go to the sink in order.
// A sink with a limit is checked as each piece is made, before one compressed
// step can expand into much more than the limit.
function outputQueue(sink) {
  const pending = [];
  let queued = 0, written = 0;
  const write = async bytes => {
    try { await sink.write(bytes); }
    catch (error) { throw error instanceof MemoryLimit ? error : new WriteError(WRITE_FAILED); }
    written += bytes.length;
  };
  return {
    add(piece) {
      if (!piece.length) return;
      if (sink.limit && written + queued + piece.length > sink.limit) throw new MemoryLimit(sink.limit);
      pending.push(piece); queued += piece.length;
    },
    drain: async () => { for (const piece of pending.splice(0)) { await write(piece); queued -= piece.length; } },
    write, written: () => written,
  };
}

// Statistics for one FASTA or FASTQ file. Returns the engine summary and the
// facts needed to trace the result: tool, build, file and options.
export async function analyseFile(file, options = {}, hooks = {}) {
  const { onProgress = () => {}, cancelled, readBytes, now = () => performance.now(), clock = () => new Date() } = hooks;
  const k = options.k ?? 0;
  const motifText = typeof options.motif === 'string' ? options.motif.trim() : '';
  const motif = motifText ? parseMotif(motifText) : null;
  const scanner = createScanner({ k, motif });
  const started = now();
  const read = await streamFile(file, chunk => scanner.push(chunk), {
    cancelled, readBytes,
    onRead: (bytes, total, plainBytes) => onProgress({ bytes, total, plainBytes, records: scanner.progress().records }),
  });
  const summary = scanner.finish();
  const elapsed = seconds(started, now());
  const context = {
    tool: TOOL_NAME, build: BUILD, createdUTC: clock().toISOString(),
    input: { name: String(file.name ?? ''), bytes: file.size, compression: read.compression, gzipMembers: read.gzipMembers, plainBytes: read.plainBytes },
    options: { kmerSize: k || null, motif: motif ? motif.motif : null, motifIsPalindrome: motif ? motif.palindrome : null },
    timing: { seconds: elapsed, inputBytesPerSecond: elapsed > 0 ? file.size / elapsed : null },
  };
  return { summary, context };
}

// FASTQ to FASTA. Output pieces go to sink.write() in order. The caller closes
// the sink after success and discards it after any error.
export async function convertFile(file, options = {}, sink, hooks = {}) {
  const { onProgress = () => {}, cancelled, readBytes, now = () => performance.now() } = hooks;
  const width = options.width ?? 80;
  const converter = createFastqToFasta({ width });
  const queue = outputQueue(sink);
  const started = now();
  const read = await streamFile(file, chunk => queue.add(converter.push(chunk)), {
    cancelled, readBytes,
    drain: queue.drain,
    onRead: (bytes, total, plainBytes) => onProgress({ bytes, total, plainBytes, records: null }),
  });
  const { tail, records } = converter.finish();
  if (tail.length) await queue.write(tail);
  const elapsed = seconds(started, now());
  return {
    records, outputBytes: queue.written(), width, compression: read.compression, gzipMembers: read.gzipMembers,
    seconds: elapsed, inputBytesPerSecond: elapsed > 0 ? file.size / elapsed : null,
  };
}

const FASTQ_NOT_REWRITTEN = 'This looks like a FASTQ file. Clean-up and filtering work on FASTA. Convert it to FASTA first.';
const wholeNumber = (value, name) => {
  if (value === null || value === undefined || value === '') return null;
  if (!Number.isSafeInteger(value) || value < 0) throw new ToolError(name + ' must be a whole number, 0 or more.');
  return value;
};

// FASTA clean-up, rewrap and filter. With a length range the file is read
// twice: the first pass only measures each record, the second one writes.
// Neither pass holds a record in memory.
export async function rewriteFile(file, options = {}, sink, hooks = {}) {
  const { onProgress = () => {}, cancelled, readBytes, now = () => performance.now() } = hooks;
  const width = options.width ?? 60;
  const uppercase = !!options.uppercase;
  const ids = parseIdList(options.idText ?? '');
  const contains = String(options.contains ?? '').trim();
  const minLength = wholeNumber(options.minLength, 'Shortest length'), maxLength = wholeNumber(options.maxLength, 'Longest length');
  if (minLength !== null && maxLength !== null && minLength > maxLength) throw new ToolError('The shortest length is larger than the longest length.');
  const byLength = minLength !== null || maxLength !== null;
  const passes = byLength ? 2 : 1;
  // Checked before the first pass, so that wrong options never cost a read of the file.
  createFastaRewriter({ width });
  const started = now();
  let keep = new Uint8Array(1024), measured = 0;
  if (byLength) {
    const scanner = createScanner({ onRecord: ({ length }) => {
      if (measured >> 3 >= keep.length) { const larger = new Uint8Array(keep.length * 2); larger.set(keep); keep = larger; }
      if ((minLength === null || length >= minLength) && (maxLength === null || length <= maxLength)) keep[measured >> 3] |= 1 << (measured & 7);
      measured += 1;
    } });
    await streamFile(file, chunk => {
      scanner.push(chunk);
      if (scanner.progress().format === 'fastq') throw new ToolError(FASTQ_NOT_REWRITTEN);
    }, {
      cancelled, readBytes,
      onRead: (bytes, total, plainBytes) => onProgress({ bytes, total, plainBytes, records: null, pass: 1, passes }),
    });
    scanner.finish();
  }
  const rewriter = createFastaRewriter({
    width, uppercase, ids: ids.length ? ids : null, contains,
    keepIndex: byLength ? index => index < measured && ((keep[index >> 3] >> (index & 7)) & 1) === 1 : null,
  });
  const queue = outputQueue(sink);
  const read = await streamFile(file, chunk => queue.add(rewriter.push(chunk)), {
    cancelled, readBytes,
    drain: queue.drain,
    onRead: (bytes, total, plainBytes) => onProgress({ bytes, total, plainBytes, records: null, pass: passes, passes }),
  });
  const end = rewriter.finish();
  if (byLength && end.records !== measured) throw new Error(READ_FAILED);
  if (end.tail.length) await queue.write(end.tail);
  const elapsed = seconds(started, now());
  return {
    records: end.records, written: end.written, letters: end.letters, outputBytes: queue.written(),
    width, uppercase, contains, minLength, maxLength, passes,
    idsGiven: end.idsGiven, idsFound: end.idsFound, idsMissing: end.idsMissing, idsMissingCount: end.idsMissingCount,
    compression: read.compression, gzipMembers: read.gzipMembers,
    seconds: elapsed, inputBytesPerSecond: elapsed > 0 ? file.size * passes / elapsed : null,
  };
}

// ------------------------------------------------------------------ reports --
const NOTES = Object.freeze([
  'Results are descriptive. They are not validated for clinical use.',
  'GC is (G + C) / (A + C + G + T + U). Ambiguity codes and invalid characters are left out of the denominator.',
  'Lengths and letter totals count every character on a sequence line except spaces and tabs, including invalid characters.',
  'For an even number of records the median length is the upper of the two middle lengths.',
  'FASTQ qualities are read as Phred+33. Mean quality is the arithmetic mean of Phred scores.',
  'k-mers are counted on the strand as written, with U counted as T. Windows that contain any other letter are skipped.',
  'Dinucleotides are pairs of neighbouring A, C, G and T/U letters inside one record, on the strand as written, with U counted as T.',
  'CpG observed/expected is CG pairs x (A + C + G + T + U letters) / (C letters x G letters), from the totals of the whole file.',
  'A FASTA file is reported as protein when E, F, I, L, P and Q together are more than a tenth of its sequence characters. Nucleotide measures are then left out.',
  'Motif positions are counted from 1 inside each record and include every character on its sequence lines except spaces and tabs.',
  'Motif matches are counted on both strands and never span two records. A motif equal to its reverse complement is counted once per site.',
]);

function resultOf(summary, context) {
  const protein = summary.alphabet === 'protein';
  const acgt = protein ? null : summary.a + summary.c + summary.g + summary.t;
  const fastq = summary.format === 'fastq';
  return {
    format: summary.format,
    alphabet: summary.alphabet,
    lineEndings: { LF: summary.lineEndings.lf, CRLF: summary.lineEndings.crlf, CR: summary.lineEndings.cr },
    byteOrderMark: summary.bom,
    records: summary.records,
    emptyRecords: summary.empty,
    letters: summary.bases,
    length: { min: summary.minLength, median: summary.medianLength, max: summary.maxLength, mean: summary.meanLength, n50: summary.n50, l50: summary.l50 },
    gc: { fraction: summary.gc, denominatorLetters: acgt, denominator: 'A, C, G and T/U letters only' },
    composition: protein ? null : { A: summary.a, C: summary.c, G: summary.g, T: summary.t - summary.uracil, U: summary.uracil, otherIupacCodes: summary.other, invalidCharacters: summary.invalid },
    aminoAcids: summary.aminoAcids,
    dinucleotides: summary.dinucleotides,
    cpg: summary.cpg ? { cgPairs: summary.cpg.observed, observedOverExpected: summary.cpg.ratio } : null,
    lowercaseLetters: summary.lowercase,
    ambiguousLetters: summary.other,
    invalid: { count: summary.invalid, first: summary.firstInvalid },
    quality: fastq ? {
      encoding: 'Phred+33', values: summary.qualityBases, mean: summary.meanQuality, min: summary.minQuality, max: summary.maxQuality,
      q20Fraction: summary.qualityBases ? summary.q20 / summary.qualityBases : null,
      q30Fraction: summary.qualityBases ? summary.q30 / summary.qualityBases : null,
      readsByRoundedMeanQuality: summary.readsByMeanQuality,
    } : null,
    motif: context.options.motif && !protein ? {
      motif: context.options.motif, matches: summary.motifHits, strands: context.options.motifIsPalindrome ? 'both, each site counted once' : 'both',
      listed: summary.motifList.length, positions: summary.motifList,
    } : null,
    kmers: summary.kmers,
  };
}

export function buildJsonReport(context, summary) {
  return JSON.stringify({
    tool: context.tool, report: 'file-analysis', build: context.build, createdUTC: context.createdUTC,
    input: context.input,
    options: { kmerSize: context.options.kmerSize, motif: context.options.motif },
    timing: context.timing,
    result: resultOf(summary, context),
    notes: NOTES,
  }, null, 2) + '\n';
}

// Tabs, line breaks and other control characters cannot appear inside a TSV cell.
const cell = value => value === null || value === undefined ? '' : String(value).replace(/[\p{Cc}\p{Bidi_Control}\u2028\u2029]/gu, ' ');
const line = cells => cells.map(cell).join('\t');
// Text taken from the file: a file name, a record identifier or a character.
// A spreadsheet program must show it as text and never run it as a formula.
const fromFile = value => value === null || value === undefined ? '' : guardCell(String(value));

function traceRows(context) {
  return [
    ['tool', context.tool], ['build', context.build], ['created_utc', context.createdUTC],
    ['file_name', fromFile(context.input.name)], ['file_bytes', context.input.bytes],
    ['compression', context.input.compression], ['gzip_members', context.input.gzipMembers],
    ['option_kmer_size', context.options.kmerSize ?? 'off'], ['option_motif', context.options.motif ?? 'none'],
  ];
}

export function buildSummaryTsv(context, summary) {
  const r = resultOf(summary, context);
  const rows = [
    ...traceRows(context),
    ['seconds', context.timing.seconds], ['input_bytes_per_second', context.timing.inputBytesPerSecond],
    ['format', r.format], ['alphabet', r.alphabet], ['records', r.records], ['empty_records', r.emptyRecords], ['letters', r.letters],
    ['lines_ending_lf', r.lineEndings.LF], ['lines_ending_crlf', r.lineEndings.CRLF], ['lines_ending_cr', r.lineEndings.CR],
    ['length_min', r.length.min], ['length_median', r.length.median], ['length_max', r.length.max], ['length_mean', r.length.mean],
    ['n50', r.length.n50], ['l50', r.length.l50],
    ...(r.composition ? [
      ['gc_fraction', r.gc.fraction], ['gc_denominator_letters', r.gc.denominatorLetters],
      ['count_A', r.composition.A], ['count_C', r.composition.C], ['count_G', r.composition.G], ['count_T', r.composition.T], ['count_U', r.composition.U],
      ['count_other_iupac_codes', r.composition.otherIupacCodes], ['count_invalid_characters', r.composition.invalidCharacters],
      ...Object.entries(r.dinucleotides).map(([pair, value]) => ['dinucleotide_' + pair, value]),
      ['cpg_observed_over_expected', r.cpg.observedOverExpected],
    ] : [
      ...Object.entries(r.aminoAcids).map(([letter, value]) => ['count_amino_acid_' + (letter === '*' ? 'stop' : letter), value]),
      ['count_invalid_characters', r.invalid.count],
    ]),
    ['lowercase_letters', r.lowercaseLetters],
    ['first_invalid_character', r.invalid.first ? fromFile(r.invalid.first.character) : ''],
    ['first_invalid_line', r.invalid.first ? r.invalid.first.line : ''],
    ['first_invalid_record', r.invalid.first ? r.invalid.first.record : ''],
  ];
  if (r.quality) {
    rows.push(['quality_encoding', r.quality.encoding], ['quality_values', r.quality.values], ['quality_mean', r.quality.mean],
      ['quality_min', r.quality.min], ['quality_max', r.quality.max], ['q20_fraction', r.quality.q20Fraction], ['q30_fraction', r.quality.q30Fraction]);
    r.quality.readsByRoundedMeanQuality.forEach((reads, q) => { if (reads) rows.push([`reads_mean_quality_${q}`, reads]); });
  }
  if (r.motif) rows.push(['motif_matches', r.motif.matches], ['motif_strands', r.motif.strands], ['motif_positions_listed', r.motif.listed]);
  if (r.kmers) rows.push(['kmer_windows', r.kmers.total], ['kmer_distinct', r.kmers.distinct], ['kmer_possible', r.kmers.possible]);
  rows.push(['text_guard', GUARD_NOTE]);
  return [line(['field', 'value']), ...rows.map(line)].join('\n') + '\n';
}

export function buildKmerTsv(context, summary) {
  if (!summary.kmers) return null;
  const { rows, total } = summary.kmers;
  const head = [...traceRows(context), ['text_guard', GUARD_NOTE]].map(([field, value]) => `# ${field}: ${cell(value)}`);
  return [...head, line(['kmer', 'count', 'fraction']), ...rows.map(row => line([row.kmer, row.count, total ? row.count / total : '']))].join('\n') + '\n';
}

// Positions of the listed motif matches, with the record they are in.
export function buildMotifTsv(context, summary) {
  if (!context.options.motif || !summary.motifList) return null;
  const head = [...traceRows(context), ['motif_matches', summary.motifHits], ['motif_matches_listed', summary.motifList.length], ['text_guard', GUARD_NOTE]].map(([field, value]) => `# ${field}: ${cell(value)}`);
  return [...head, line(['record_number', 'record_id', 'start', 'end', 'strand']),
    ...summary.motifList.map(hit => line([hit.record, fromFile(hit.id), hit.start, hit.end, hit.strand === '±' ? 'both' : hit.strand]))].join('\n') + '\n';
}

// ------------------------------------------------------------------- worker --
if (typeof WorkerGlobalScope !== 'undefined' && self instanceof WorkerGlobalScope) {
  let phase = 'idle', stop = false;
  const cancelled = () => stop;
  const progress = () => {
    let reported = 0;
    return state => {
      const now = performance.now();
      if (state.bytes < state.total && now - reported < PROGRESS_MS) return;
      reported = now;
      self.postMessage({ type: 'progress', ...state });
    };
  };
  const finish = message => {
    if (phase === 'finished') return;
    phase = 'finished';
    self.postMessage(message);
    self.close();
  };
  const failure = error => {
    if (error instanceof Cancelled) return { type: 'cancelled' };
    // The page says what to do next. No part of the result is handed over.
    if (error instanceof MemoryLimit) return { type: 'memory', limit: error.limit };
    // Engine messages are written for the reader and are passed on unchanged.
    if (error instanceof ToolError) return { type: 'error', message: error.message, tool: true };
    if (error instanceof WriteError || error?.message === READ_FAILED) return { type: 'error', message: error.message, tool: false };
    return { type: 'error', message: 'The local tool stopped unexpectedly. Reload the page and try again.', tool: false };
  };

  async function analyse({ file, options }) {
    try {
      const { summary, context } = await analyseFile(file, options, { onProgress: progress(), cancelled });
      finish({
        type: 'done', job: 'analyse', summary, context,
        reports: { json: buildJsonReport(context, summary), tsv: buildSummaryTsv(context, summary), kmers: buildKmerTsv(context, summary), motif: buildMotifTsv(context, summary) },
      });
    } catch (error) { finish(failure(error)); }
  }

  // FASTQ to FASTA and FASTA clean-up share the way their output is written.
  async function convert({ type, file, options, handle, memoryLimit }) {
    let writable = null;
    try {
      let sink, memory = null;
      if (handle) {
        try { writable = await handle.createWritable(); }
        catch { throw new WriteError(WRITE_FAILED); }
        sink = { write: bytes => writable.write(bytes) };
      } else {
        // Without a file handle the result is collected as Blob pieces, up to the
        // size the page allows and never more than the page's largest limit.
        const most = MEMORY_OUTPUT.mostBytes;
        sink = memory = memorySink(Number.isSafeInteger(memoryLimit) && memoryLimit > 0 ? Math.min(memoryLimit, most) : most);
      }
      const result = await (type === 'rewrite' ? rewriteFile : convertFile)(file, options, sink, { onProgress: progress(), cancelled });
      let blob = null;
      if (writable) {
        try { await writable.close(); }
        catch { throw new WriteError(WRITE_FAILED); }
        writable = null;
      } else blob = memory.blob();
      finish({ type: 'done', job: type, result, blob, saved: !!handle });
    } catch (error) {
      // Closing is never reached after an error, so a chosen output file keeps no partial data.
      try { await writable?.abort(); } catch { /* the stream is already closed */ }
      finish(failure(error));
    }
  }

  self.onmessage = ({ data }) => {
    if (phase === 'finished') return;
    if (data?.type === 'cancel') { stop = true; return; }
    if (phase !== 'idle') return;
    if (data?.type === 'sequence') {
      // One tool on a pasted sequence, run here so that the page stays responsive.
      phase = 'running';
      try { finish({ type: 'done', job: 'sequence', result: runOperation(data.kind, data.text, data.options) }); }
      catch (error) { finish(failure(error)); }
      return;
    }
    if (!(data?.file instanceof Blob)) { finish({ type: 'error', message: 'Choose a readable file and try again.', tool: false }); return; }
    if (data.type === 'analyse') { phase = 'running'; void analyse(data); }
    else if (data.type === 'convert' || data.type === 'rewrite') { phase = 'running'; void convert(data); }
  };
}
