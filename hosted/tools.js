import {
  TOOL_LIMITS, ToolError, GENETIC_CODES, ENZYMES, cleanSequence, isRna, reverseComplement, transcribe,
  backTranscribe, translate, sixFrames, findOrfs, findMotif, restrictionSites, composition, wrap,
  molecularWeight, meltingTemperature, gcWindows, PHOSPHATE, TM_CONDITIONS, PROTEIN_SHARE, proteinLikeLetters,
} from './core/seqtools.js';
import { BUILD } from './core/workspace.js';

// ------------------------------------------------------------ pure helpers --
// Everything above start() has no DOM use, so it can be checked outside a browser.
export const SMALL_FILE_BYTES = 4 * 1024 * 1024;
export const DISPLAY_CHARACTERS = 400_000;
export const TABLE_STEP = 200;
export const LONG_CELL = 28;
// A tool on a pasted sequence that has not answered after this long is ended.
export const SEQUENCE_TIMEOUT_MS = 120000;
// Without a save-file picker the converted FASTA is held in memory first.
export const MEMORY_WARNING = Object.freeze({ plainBytes: 256 * 1024 * 1024, gzipBytes: 64 * 1024 * 1024 });
// The same run is also limited by the size of the FASTA it produces, which is
// what is held. A run stops at firstBytes and asks. A run that was asked for
// "in memory" stops at mostBytes and goes no further.
export const MEMORY_OUTPUT = Object.freeze({ firstBytes: 256 * 1024 * 1024, mostBytes: 2 * 1024 * 1024 * 1024 });
export const EXAMPLE_SEQUENCE = '>example illustrative sequence\n' +
  'GGATCCACCATGGCTAGCAAAGGAGAAGAACTTTTCACTGGAGTTGTCCCAATTCTTGTT\n' +
  'GAATTCGATGGTGATGTTAATGGGCACAAATTTTCTGTCAGTGGAGAGGGTGAAGGTGAT\n' +
  'GCTACATAAGCTTCTCGAG\n';

export const count = value => value.toLocaleString('en-US');
const decimal = (value, digits = 1) => value.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits });
export const percent = fraction => decimal(fraction * 100, 2) + '%';
const UNITS = ['bytes', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB'];
export function size(value) {
  let i = 0;
  while (value >= 1024 && i < UNITS.length - 1) { i += 1; value /= 1024; }
  return value.toLocaleString('en-US', { maximumFractionDigits: i ? 2 : 0 }) + ' ' + UNITS[i];
}
export const readable = name => name.replace(/[\p{Cc}\p{Bidi_Control}]/gu, '\ufffd');
// Sizes of chosen files are shown exactly as well as rounded.
export const exactSize = bytes => bytes < 1024 ? size(bytes) : size(bytes) + ' (' + count(bytes) + ' bytes)';
const plural = (n, one, many) => count(n) + ' ' + (n === 1 ? one : many);

// A download name that is safe on every file system and keeps the source recognisable.
export function safeStem(name) {
  const stem = String(name).replace(/\.(gz|bgz)$/i, '').replace(/\.(fastq|fq|fasta|fa|fna|ffn|faa|frn|txt)$/i, '')
    .replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^[._]+|[._]+$/g, '').slice(0, 80);
  return stem || 'sequence';
}
export const fastaName = name => safeStem(name) + '.fasta';
export const cleanName = name => safeStem(name) + '.clean.fasta';
export const needsMemoryWarning = (bytes, gzip) => bytes > (gzip ? MEMORY_WARNING.gzipBytes : MEMORY_WARNING.plainBytes);

export const inMemoryLabel = type => type === 'rewrite' ? 'Clean up in memory' : 'Convert in memory';
// What is said when a result held in memory passed its limit. Nothing is downloaded.
export function memoryStopNote(type, limit) {
  const most = MEMORY_OUTPUT.mostBytes;
  return limit < most
    ? 'Stopped. The new FASTA passed ' + size(limit) + ', and this browser holds it in memory before it is downloaded. Nothing was downloaded. ' +
      'Choose ' + inMemoryLabel(type) + ' to run again and hold up to ' + size(most) + ', or use a browser with a save-file picker.'
    : 'Stopped. The new FASTA passed ' + size(most) + ', the most this page holds in memory. Nothing was downloaded. ' +
      'Use a browser with a save-file picker, or split the input into smaller files.';
}

// Spreadsheet programs run a cell as a formula when it starts with one of these.
// Text taken from a file gets one ' in front when it starts with any of them, or
// with ' itself, so removing one leading ' always gives the original text back.
const FORMULA_START = /^[=+\-@\t\r']/;
export const guardCell = text => FORMULA_START.test(text) ? "'" + text : text;
export const unguardCell = text => text.startsWith("'") ? text.slice(1) : text;
export const GUARD_NOTE = "Text taken from the file (file_name, record_id, first_invalid_character) gets one ' in front when it starts with = + - @ ' or a tab or carriage return, so that a spreadsheet shows it as text. Remove one leading ' to get the original text. Control characters are written as spaces.";

const shownCharacter = text => /^[\x21-\x7e]$/.test(text) ? `"${text}"` : 'byte 0x' + text.charCodeAt(0).toString(16).padStart(2, '0');

const ENDINGS = [['lf', 'LF'], ['crlf', 'CRLF'], ['cr', 'CR']];
function lineEndingText(s) {
  const used = ENDINGS.filter(([key]) => s.lineEndings[key]);
  const text = !used.length ? 'None: the text is one line'
    : used.length === 1 ? used[0][1]
    : 'Mixed: ' + used.map(([key, name]) => count(s.lineEndings[key]) + ' ' + name).join(', ');
  return text + (s.bom ? ', after a UTF-8 byte-order mark' : '');
}

// Turns the engine summary into labelled rows. No number is recomputed here
// except shares of a total that the engine also reports.
export function analysisView(summary, context) {
  const s = summary;
  const fastq = s.format === 'fastq';
  const protein = s.alphabet === 'protein';
  const acgt = protein ? 0 : s.a + s.c + s.g + s.t;
  const share = value => s.bases ? percent(value / s.bases) : '';
  const unknownLength = 'Not calculated: more than ' + count(TOOL_LIMITS.distinctLengths) + ' distinct record lengths';
  const length = value => value === null ? unknownLength : count(value);
  const input = context.input;
  const rows = [
    ['Format', fastq ? 'FASTQ' : 'FASTA'],
    ['Sequence type', protein ? 'Protein' : 'DNA or RNA'],
    ['Compression', input.compression === 'gzip' ? 'gzip, ' + plural(input.gzipMembers, 'member', 'members') + ', checksums match' : 'None'],
    ['Line endings', lineEndingText(s)],
    ['Records', count(s.records)],
    ['Total letters', count(s.bases)],
    ['Shortest record', s.minLength === null ? '' : count(s.minLength)],
    ['Median record length', length(s.medianLength)],
    ['Longest record', count(s.maxLength)],
    ['Mean record length', s.meanLength === null ? '' : decimal(s.meanLength)],
    ['N50', length(s.n50)],
    ['L50', length(s.l50)],
  ];
  if (!protein) {
    rows.push(['GC', s.gc === null ? 'Not calculated: no A, C, G, T or U letters' : percent(s.gc) + ' of ' + count(acgt) + ' A, C, G and T/U letters'],
      ['CpG observed/expected', s.cpg.ratio === null ? 'Not calculated: no C or no G letters' : decimal(s.cpg.ratio, 3) + ' from ' + plural(s.cpg.observed, 'CG pair', 'CG pairs')]);
  }
  rows.push(['Lowercase letters', count(s.lowercase)]);
  if (!protein) rows.push(['Ambiguity codes', count(s.other)]);
  rows.push(['Invalid characters', count(s.invalid)]);
  const warnings = [];
  if (s.invalid) {
    const f = s.firstInvalid;
    warnings.push((protein
      ? plural(s.invalid, 'character on a sequence line is not a letter or *', 'characters on sequence lines are not letters or *')
      : plural(s.invalid, 'character on a sequence line is not a nucleotide code', 'characters on sequence lines are not nucleotide codes')) +
      '. The first is ' + shownCharacter(f.character) + ' on line ' + count(f.line) + ', in record ' + count(f.record) +
      '. Invalid characters are counted in lengths and letter totals.' + (protein ? '' : ' They are left out of GC, dinucleotides, k-mers and motif matches.'));
  }
  if (s.empty) warnings.push(plural(s.empty, 'record has', 'records have') + ' no sequence.');
  if (!protein && s.uracil && s.t > s.uracil) warnings.push('The file contains both T and U letters.');
  if (protein && (context.options.kmerSize || context.options.motif)) warnings.push('k-mers and motif matches are counted for DNA and RNA only. They were not counted for this protein file.');
  let letters, typeNote = '';
  if (protein) {
    letters = Object.entries(s.aminoAcids);
    const only = [...'EFILPQ'].reduce((sum, letter) => sum + (s.aminoAcids[letter] || 0), 0);
    typeNote = 'This file is read as protein. E, F, I, L, P and Q are amino-acid letters that are not nucleotide codes, and they are ' + percent(only / s.bases) +
      ' of its sequence characters. Above ' + percent(PROTEIN_SHARE) + ' a FASTA file is read as protein. GC, CpG, dinucleotides, k-mers and motif matches are left out.' +
      ' Letters are counted as written: B, J, O, U, X and Z are listed when present, and * is a stop.';
  } else {
    letters = [['A', s.a], ['C', s.c], ['G', s.g], ['T', s.t - s.uracil]];
    if (s.uracil) letters.push(['U', s.uracil]);
    letters.push(['Other IUPAC codes', s.other]);
  }
  letters.push(['Invalid characters', s.invalid]);
  const view = {
    headline: 'Analysis finished. ' + (protein ? 'Protein FASTA. ' : '') + plural(s.records, 'record', 'records') + ', ' + plural(s.bases, 'letter', 'letters') + '.' +
      (warnings.length ? ' ' + plural(warnings.length, 'warning', 'warnings') + ' below.' : ''),
    warnings, rows, typeNote,
    compositionCaption: protein ? 'Amino-acid composition' : 'Composition',
    composition: letters.map(([name, value]) => [name, count(value), share(value)]),
    quality: null, kmers: null, motif: null, motifTable: null, dinucleotides: null,
    timing: 'Read ' + size(input.bytes) + (input.compression === 'gzip' ? ' (' + size(input.plainBytes) + ' after decompression)' : '') + ' in ' + decimal(context.timing.seconds, 2) + ' s' +
      (context.timing.seconds >= 0.1 ? ' (' + size(context.timing.inputBytesPerSecond) + '/s of input)' : '') +
      '. Build ' + context.build + '.',
  };
  if (fastq) {
    const bins = s.readsByMeanQuality;
    const used = bins.map((reads, q) => reads ? q : -1).filter(q => q >= 0);
    const peak = Math.max(1, ...bins);
    const scored = bins.reduce((sum, reads) => sum + reads, 0);
    const bars = [];
    for (let q = used[0] ?? 0; q <= (used.at(-1) ?? -1); q += 1) {
      bars.push([String(q), count(bins[q]), scored ? percent(bins[q] / scored) : '', { bar: bins[q] / peak }]);
    }
    view.quality = {
      facts: s.qualityBases ? [
        ['Mean quality', decimal(s.meanQuality, 2)],
        ['Bases with quality 20 or more', percent(s.q20 / s.qualityBases)],
        ['Bases with quality 30 or more', percent(s.q30 / s.qualityBases)],
        ['Lowest and highest quality', count(s.minQuality) + ' and ' + count(s.maxQuality)],
      ] : [],
      rows: bars,
    };
  }
  if (s.dinucleotides) {
    const pairs = Object.entries(s.dinucleotides);
    const total = pairs.reduce((sum, [, value]) => sum + value, 0);
    view.dinucleotides = {
      note: plural(total, 'pair', 'pairs') + ' of neighbouring A, C, G and T/U letters, on the strand as written, with U counted as T. ' +
        'A pair never spans two records, and a pair with any other letter is skipped. ' +
        'CpG observed/expected is the number of CG pairs × the number of A, C, G and T/U letters ÷ (C letters × G letters), from the totals of the whole file.',
      rows: pairs.map(([pair, value]) => [pair, count(value), total ? percent(value / total) : '']),
    };
  }
  if (s.kmers) {
    const { k, total, distinct, possible } = s.kmers;
    view.kmers = {
      note: plural(distinct, 'distinct ' + k + '-mer', 'distinct ' + k + '-mers') + ' of ' + count(possible) + ' possible, in ' +
        plural(total, 'window', 'windows') + '. ' + (distinct > 50 ? 'The 50 most frequent are listed. ' : '') +
        'Counted on the strand as written, with U counted as T. Windows with any other letter are skipped.',
      rows: s.kmers.rows.slice(0, 50).map(row => [row.kmer, count(row.count), total ? percent(row.count / total) : '']),
    };
  }
  if (context.options.motif && !protein) {
    const list = s.motifList;
    view.motif = plural(s.motifHits, 'match', 'matches') + ' of ' + context.options.motif + ' on both strands. ' +
      (context.options.motifIsPalindrome ? 'The motif equals its reverse complement, so each site is counted once. ' : '') +
      'Matches never span two records. An ambiguity code in the sequence matches only when the motif allows every base it stands for.' +
      (list.length ? ' ' + (s.motifHits > list.length ? 'The first ' + count(list.length) + ' matches are listed, in file order.' : 'Every match is listed, in file order.') +
        ' Positions are counted from 1 inside each record.' : '');
    if (list.length) {
      view.motifTable = list.map(hit => [count(hit.record), hit.id === '' ? '(no identifier)' : readable(hit.id), count(hit.start), count(hit.end), hit.strand]);
    }
  }
  return view;
}

// What a finished clean-up or filter run did, in one message.
export function rewriteNote(r) {
  const listed = r.idsMissing.map(readable).join(', ');
  return 'Read ' + plural(r.records, 'record', 'records') + ' and wrote ' + plural(r.written, 'record', 'records') + ' with ' + plural(r.letters, 'letter', 'letters') +
    ' (' + size(r.outputBytes) + ') in ' + decimal(r.seconds, 2) + ' s' + (r.passes === 2 ? ', reading the file twice' : '') + '. ' +
    'Line endings are LF. Each line holds ' + (r.width ? 'up to ' + plural(r.width, 'letter', 'letters') : 'one whole sequence') + '. ' +
    (r.uppercase ? 'Letters were changed to uppercase. ' : 'Letters were copied unchanged. ') +
    (r.idsGiven ? count(r.idsFound) + ' of ' + plural(r.idsGiven, 'listed identifier was', 'listed identifiers were') + ' found. ' +
      (r.idsMissingCount ? 'Not found: ' + listed + (r.idsMissingCount > r.idsMissing.length ? ' and ' + count(r.idsMissingCount - r.idsMissing.length) + ' more' : '') + '. ' : '') : '');
}

const fasta = (title, sequence) => '>' + title + '\n' + wrap(sequence, 60) + '\n';
const headerLines = text => text.split(/\r?\n|\r/).filter(row => row.startsWith('>')).length;
const tsv = rows => rows.map(row => row.join('\t')).join('\n') + '\n';

// One tool on a pasted sequence. Returns the title, a plain summary, an
// optional table and a text form that is used for copy and download.
export function runOperation(kind, text, options = {}) {
  const sequence = cleanSequence(text);
  const rna = isRna(sequence);
  const records = headerLines(text);
  const unusual = proteinLikeLetters(sequence);
  const read = plural(sequence.length, 'letter', 'letters') + ' of ' + (rna ? 'RNA' : 'DNA') + ' read.' +
    (unusual ? ' Check the input: ' + count(unusual) + ' of them are ambiguity codes other than N, which is more than half. If this is a protein sequence, this result is not meaningful, ' +
      'because the sequence box reads every letter as a DNA or RNA code.' : '') +
    (records > 1 ? ' The input has ' + count(records) + ' FASTA records. Their sequences were joined in order and treated as one.' : '');
  const code = options.code ?? 1;
  const tableName = () => 'table ' + code + ' (' + (GENETIC_CODES[code]?.[0] ?? 'unknown') + ')';
  // `finding` is the outcome that is announced. `details` says how to read it.
  const result = (title, finding, details, rest) => ({
    title, brief: [read, finding].filter(Boolean).join(' '), summary: [read, finding, details].filter(Boolean).join(' '), table: null, ...rest,
  });
  switch (kind) {
    case 'revcomp': {
      const out = reverseComplement(sequence);
      return result('Reverse complement', '', '', { text: fasta('reverse_complement length=' + out.length, out), filename: 'dnase-reverse-complement.fasta' });
    }
    case 'rna': case 'dna': {
      const toRna = kind === 'rna';
      const out = toRna ? transcribe(sequence) : backTranscribe(sequence);
      const letter = toRna ? 'T' : 'U';
      return result(toRna ? 'DNA to RNA' : 'RNA to DNA',
        out === sequence ? 'The sequence has no ' + letter + '. Nothing was changed.' : 'Every ' + letter + ' was replaced with ' + (toRna ? 'U' : 'T') + '.',
        out === sequence ? '' : 'The strand was not reversed or complemented.',
        { text: fasta((toRna ? 'rna' : 'dna') + ' length=' + out.length, out), filename: toRna ? 'dnase-rna.fasta' : 'dnase-dna.fasta' });
    }
    case 'composition': {
      const c = composition(sequence);
      const order = [...'ACGTU', ...Object.keys(c.counts).filter(key => !'ACGTU'.includes(key)).sort()].filter(key => c.counts[key]);
      const rows = order.map(key => [key, c.counts[key], c.counts[key] / c.length]);
      return result('Composition and GC',
        c.gc === null ? 'GC is not calculated: there are no A, C, G, T or U letters.'
          : 'GC is ' + percent(c.gc) + ' of ' + plural(c.unambiguous, 'A, C, G or T/U letter', 'A, C, G and T/U letters') + '.',
        'Ambiguity codes: ' + count(c.ambiguous) + '. They are left out of GC.', {
          table: { caption: 'Letter counts', head: ['Letter', 'Count', 'Share of all letters'], rows: rows.map(([key, n, part]) => [key, count(n), percent(part)]) },
          text: tsv([['letter', 'count', 'fraction'], ...rows, ['gc_fraction', c.gc ?? '', ''], ['gc_denominator_letters', c.unambiguous, '']]),
          filename: 'dnase-composition.tsv',
        });
    }
    case 'translate': {
      const six = options.frame === 'six';
      const frame = Number(options.frame ?? 1);
      const frames = six ? sixFrames(sequence, { code }) : [{ strand: '+', frame, protein: translate(sequence, { code, frame: frame - 1 }) }];
      return result(six ? 'Translation, six frames' : 'Translation, frame ' + frame,
        'Translated with ' + tableName() + '.',
        '* marks a stop codon. X marks a codon that ambiguity codes leave undecided. Letters at the end that do not fill a codon are not translated.' +
          (six ? ' Frames on the - strand read the reverse complement.' : ''), {
          text: frames.map(f => fasta('translation strand=' + f.strand + ' frame=' + f.frame + ' table=' + code + ' length=' + f.protein.length, f.protein)).join(''),
          filename: 'dnase-translation.fasta',
        });
    }
    case 'orfs': {
      const start = options.start ?? 'ATG';
      const minAminoAcids = options.minAminoAcids ?? 30;
      const found = findOrfs(sequence, { code, minAminoAcids, start, requireStop: !options.partial });
      const listed = found.orfs;
      return result('Open reading frames',
        plural(found.total, 'ORF', 'ORFs') + ' of at least ' + plural(minAminoAcids, 'amino acid', 'amino acids') + ' with ' + tableName() + '.',
        (found.total > listed.length ? 'The longest ' + count(listed.length) + ' are listed. ' : '') +
          (start === 'ATG' ? 'An ORF starts at the first ATG (AUG) read in its frame, counted from the start of the frame or from the last stop codon, and runs to the next stop codon. Other start codons are not used. '
            : 'An ORF starts at the first codon of its frame or at the codon after a stop codon, and runs to the next stop codon. ') +
          'Positions are counted from 1 on the strand as entered. A stop codon, when present, is inside the range and outside the length.', {
          table: listed.length ? {
            caption: 'Open reading frames, longest first', head: ['ORF', 'Strand', 'Frame', 'Start', 'End', 'Length (aa)', 'Ends with stop'],
            rows: listed.map((o, i) => [String(i + 1), o.strand, String(o.frame), count(o.start), count(o.end), count(o.aminoAcids), o.complete ? 'Yes' : 'No']),
            copy: { label: 'Copy protein', item: 'ORF', done: 'Protein of ORF', values: listed.map(o => o.protein) },
          } : null,
          text: listed.map((o, i) => fasta('orf_' + (i + 1) + ' strand=' + o.strand + ' frame=' + o.frame + ' start=' + o.start + ' end=' + o.end +
            ' length_aa=' + o.aminoAcids + ' stop=' + (o.complete ? 'yes' : 'no') + ' table=' + code, o.protein)).join(''),
          filename: 'dnase-orfs.fasta',
        });
    }
    case 'motif': {
      const found = findMotif(sequence, options.motif ?? '');
      return result('Motif search',
        plural(found.total, 'match', 'matches') + ' of ' + found.motif + ' on both strands.',
        (found.total > found.hits.length ? 'The first ' + count(found.hits.length) + ' are listed. ' : '') +
          (found.palindrome ? 'The motif equals its reverse complement, so each site is listed once with strand ±. ' : '') +
          'Positions are counted from 1 on the strand as entered. An ambiguity code in the sequence matches only when the motif allows every base it stands for.', {
          table: found.hits.length ? { caption: 'Motif matches', head: ['Start', 'End', 'Strand'], rows: found.hits.map(h => [count(h.start), count(h.end), h.strand]) } : null,
          text: tsv([['start', 'end', 'strand'], ...found.hits.map(h => [h.start, h.end, h.strand])]),
          filename: 'dnase-motif.tsv',
        });
    }
    case 'sites': {
      const sites = restrictionSites(sequence);
      const cut = sites.filter(site => site.count).length;
      const positions = site => site.positions.slice(0, 30).map(count).join(', ') + (site.count <= 30 ? ''
        : ' and ' + count(site.count - 30) + ' more' + (site.count > site.positions.length ? '. The download lists the first ' + count(site.positions.length) : ' in the download'));
      return result('Restriction-site map',
        count(cut) + ' of ' + count(ENZYMES.length) + ' built-in enzymes have at least one recognition site.',
        'Recognition sites only. Cut positions and methylation are not modelled. ' + (rna ? 'U was read as T. ' : '') +
          'Start positions are counted from 1 on the strand as entered.', {
          table: {
            caption: 'Recognition sites of the built-in enzymes', head: ['Enzyme', 'Recognition sequence', 'Sites', 'Start positions'],
            rows: sites.map(site => [site.name, site.site, count(site.count), positions(site)]),
          },
          text: tsv([['enzyme', 'recognition_sequence', 'sites', 'start_positions_listed', 'start_positions'],
            ...sites.map(site => [site.name, site.site, site.count, site.positions.length, site.positions.join(',')])]),
          filename: 'dnase-restriction-sites.tsv',
        });
    }
    case 'oligo': {
      const mw = molecularWeight(sequence);
      const c = composition(sequence);
      let tm = null, why = '';
      try { tm = meltingTemperature(sequence); }
      catch (error) { if (!(error instanceof ToolError)) throw error; why = error.message; }
      const grams = value => decimal(value, 2) + ' g/mol';
      const rows = [
        ['Length', plural(mw.length, 'letter', 'letters'), mw.length],
        ['Molecular weight with a 5′ phosphate', grams(mw.weight), mw.weight],
        ['Molecular weight with a 5′ hydroxyl', grams(mw.weight - PHOSPHATE), mw.weight - PHOSPHATE],
        ['GC', percent(c.gc), c.gc],
      ];
      if (tm) {
        rows.push(['Melting temperature', decimal(tm.tm) + ' °C', tm.tm], ['ΔH', decimal(tm.enthalpy) + ' kcal/mol', tm.enthalpy],
          ['ΔS, salt-corrected', decimal(tm.entropy) + ' cal/(K·mol)', tm.entropy], ['Equals its reverse complement', tm.selfComplementary ? 'Yes' : 'No', tm.selfComplementary ? 'yes' : 'no']);
      }
      const names = ['length', 'molecular_weight_5_phosphate', 'molecular_weight_5_hydroxyl', 'gc_fraction', 'melting_temperature_celsius', 'enthalpy_kcal_per_mol', 'entropy_cal_per_kelvin_mol', 'self_complementary'];
      return result('Molecular weight and melting temperature',
        'Molecular weight ' + grams(mw.weight) + '. ' + (tm ? 'Melting temperature ' + decimal(tm.tm) + ' °C.' : 'Melting temperature not calculated. ' + why),
        'The weight is for one linear strand of ' + mw.type + ' as entered, with a 5′ phosphate, from average atomic masses. ' +
          (tm ? 'The melting temperature is a nearest-neighbour estimate for the strand paired with its exact complement, at ' +
            TM_CONDITIONS.oligoNanomolar + ' nM of each strand and ' + TM_CONDITIONS.sodiumMillimolar + ' mM sodium, without magnesium. It is not a measured value.' : ''), {
          table: { caption: 'Oligo properties', head: ['Measure', 'Value'], rows: rows.map(row => row.slice(0, 2)) },
          text: tsv([['field', 'value'], ...rows.map((row, i) => [names[i], row[2]])]),
          filename: 'dnase-oligo.tsv',
        });
    }
    case 'windows': {
      const found = gcWindows(sequence, { window: options.window ?? 100, step: options.step ?? options.window ?? 100 });
      const shown = value => value === null ? 'Not calculated' : decimal(value, 3);
      let low = null, high = null;
      for (const row of found.rows) {
        if (row.gc === null) continue;
        if (low === null || row.gc < low) low = row.gc;
        if (high === null || row.gc > high) high = row.gc;
      }
      const last = found.rows.at(-1);
      // With a step larger than the window, the letters between two windows are in none.
      const skipped = sequence.length - (found.step > found.window ? found.rows.reduce((sum, row) => sum + row.end - row.start + 1, 0) : sequence.length);
      return result('GC and GC skew in windows',
        plural(found.rows.length, 'window', 'windows') + ' of ' + plural(found.window, 'letter', 'letters') + ', one every ' + plural(found.step, 'letter', 'letters') + '. ' +
          (low === null ? 'GC is not calculated: there are no A, C, G, T or U letters.' : 'GC ranges from ' + percent(low) + ' to ' + percent(high) + '.'),
        (last.end - last.start + 1 < found.window ? 'The last window is shorter: ' + plural(last.end - last.start + 1, 'letter', 'letters') + '. ' : '') +
          (skipped ? 'The step is larger than the window, so ' + plural(skipped, 'letter is', 'letters are') + ' in no window. ' : '') +
          'GC is (G + C) ÷ (A + C + G + T + U) in the window. GC skew is (G − C) ÷ (G + C). Ambiguity codes are left out of both. ' +
          'Positions are counted from 1 on the strand as entered. The bar shows GC from 0% to 100%.', {
          table: {
            caption: 'GC and GC skew in windows', head: ['Window', 'Start', 'End', 'GC', 'GC skew', 'GC bar'],
            rows: found.rows.map((row, i) => [String(i + 1), count(row.start), count(row.end), row.gc === null ? 'Not calculated' : percent(row.gc), shown(row.skew), { bar: row.gc ?? 0 }]),
          },
          text: tsv([['window', 'start', 'end', 'g', 'c', 'acgt_letters', 'gc_fraction', 'gc_skew'],
            ...found.rows.map((row, i) => [i + 1, row.start, row.end, row.g, row.c, row.unambiguous, row.gc ?? '', row.skew ?? ''])]),
          filename: 'dnase-gc-windows.tsv',
        });
    }
    default: throw new TypeError('Unknown tool.');
  }
}

// Ids in tools.html that this script uses. start() refuses to run if one is missing.
export const IDS = Object.freeze([
  'dropzone', 'choose', 'demo', 'clearFile', 'picked', 'status', 'fileName', 'kmer', 'motif', 'width', 'startAnalysis', 'convert', 'stop',
  'cleanUpper', 'idList', 'idContains', 'minLength', 'maxLength', 'rewrite',
  'activity', 'activeFile', 'progress', 'rate', 'results', 'resultsTitle', 'warnings', 'typeNote', 'summaryBox', 'compositionBox',
  'qualityBlock', 'qualityFacts', 'qualityBox', 'pairBlock', 'pairNote', 'pairBox', 'kmerBlock', 'kmerNote', 'kmerBox',
  'motifBlock', 'motifLine', 'motifBox', 'timing', 'saveJson', 'saveTsv', 'saveKmers', 'saveMotif',
  'seqInput', 'seqLoad', 'seqFile', 'seqExample', 'seqClear', 'seqStatus', 'geneticCode', 'frame', 'orfMin', 'orfStart', 'orfPartial',
  'seqMotif', 'gcWindow', 'gcStep', 'seqResult', 'resultTitle', 'resultSummary', 'resultTableBox', 'resultMore', 'resultTextNote', 'resultTextBox', 'resultText',
  'copyResult', 'saveResult',
]);

// -------------------------------------------------------------------- page --
function start() {
  const ui = Object.fromEntries(IDS.map(id => [id, document.getElementById(id)]));
  const missing = IDS.filter(id => !ui[id]);
  if (missing.length) throw new Error('Missing page elements: ' + missing.join(', '));
  const el = (tag, value = '') => { const node = document.createElement(tag); node.textContent = value; return node; };
  const show = (node, on) => { node.hidden = !on; };
  const focus = node => { node.focus({ preventScroll: true }); node.scrollIntoView({ block: 'center', behavior: 'instant' }); };
  function message(node, text, error = false) {
    node.dataset.error = error ? 'yes' : 'no'; node.textContent = text; node.hidden = false;
  }
  const status = (text, error) => message(ui.status, text, error);
  const seqStatus = (text, error) => message(ui.seqStatus, text, error);

  function download(name, parts, type) {
    const url = URL.createObjectURL(parts instanceof Blob ? parts : new Blob(parts, { type }));
    const link = el('a'); link.href = url; link.download = name;
    try { document.body.append(link); link.click(); }
    finally { link.remove(); setTimeout(() => URL.revokeObjectURL(url), 90000); }
  }

  // Builds a table from text cells. A cell of the form {bar: fraction} becomes a bar.
  function addRows(body, rows, from, copy, announce) {
    for (const [offset, row] of rows.entries()) {
      const tr = body.insertRow();
      for (const [i, value] of row.entries()) {
        if (typeof value === 'object') {
          const bar = el('progress'); bar.max = 1; bar.value = value.bar; bar.setAttribute('aria-hidden', 'true');
          tr.insertCell().append(bar);
        } else if (i && value.length > LONG_CELL) {
          // Long text wraps between words inside its cell. Short cells stay on one line and the table scrolls sideways.
          const block = el('div', value); block.className = 'wide';
          tr.insertCell().append(block);
        } else if (i) tr.insertCell().textContent = value;
        else { const th = el('th', value); th.scope = 'row'; tr.append(th); }
      }
      if (copy) {
        const index = from + offset;
        const button = el('button', copy.label); button.type = 'button';
        button.setAttribute('aria-label', copy.label + ' of ' + copy.item + ' ' + (index + 1));
        button.onclick = () => copyText(copy.values[index], copy.done + ' ' + (index + 1) + ' copied.', announce);
        tr.insertCell().append(button);
      }
    }
  }
  function table({ caption, head, rows, copy }, limit = rows.length, announce) {
    const node = el('table');
    node.createCaption().textContent = caption;
    const top = node.createTHead().insertRow();
    for (const label of copy ? [...head, 'Copy'] : head) { const th = el('th', label); th.scope = 'col'; top.append(th); }
    addRows(node.createTBody(), rows.slice(0, limit), 0, copy, announce);
    return node;
  }
  async function copyText(text, done, announce) {
    try { await navigator.clipboard.writeText(text); announce(done); }
    catch { announce('Could not copy. Select the text and copy it with the keyboard.', true); }
  }

  // --------------------------------------------------------- analyse a file --
  let file = null, job = null, last = null, memoryAccepted = null, ticket = 0;
  const spawn = () => new Worker(new URL('./tools-worker.js', import.meta.url), { type: 'module' });
  const busy = () => !!job;

  function update() {
    for (const node of [ui.choose, ui.demo, ui.kmer, ui.motif, ui.width, ui.cleanUpper, ui.idList, ui.idContains, ui.minLength, ui.maxLength]) node.disabled = busy();
    for (const node of [ui.startAnalysis, ui.convert, ui.rewrite, ui.clearFile]) node.disabled = !file || busy();
    for (const node of [ui.stop, ui.activity]) show(node, busy());
    ui.convert.textContent = memoryAccepted === 'convert' ? inMemoryLabel('convert') : 'Convert FASTQ to FASTA';
    ui.rewrite.textContent = memoryAccepted === 'rewrite' ? inMemoryLabel('rewrite') : 'Clean up or filter FASTA';
    ui.fileName.textContent = file ? readable(file.name) + ' · ' + exactSize(file.size) : 'No file selected.';
  }
  function clearResults() {
    last = null; memoryAccepted = null;
    show(ui.results, false);
    for (const node of [ui.warnings, ui.summaryBox, ui.compositionBox, ui.qualityFacts, ui.qualityBox, ui.pairBox, ui.kmerBox, ui.motifBox]) node.replaceChildren();
    ui.activeFile.textContent = ui.rate.textContent = '';
  }
  function select(next) {
    if (busy()) { status('Stop the current run before choosing another file.', true); return false; }
    if (!(next instanceof File) || !Number.isSafeInteger(next.size) || next.size < 0) {
      status('This browser cannot read the exact file size. No file was selected.', true); return false;
    }
    ++ticket; file = next; clearResults(); update();
    status('File selected. Choose Analyse file, Convert FASTQ to FASTA, or Clean up or filter FASTA.');
    return true;
  }

  function release() {
    if (!job) return;
    clearTimeout(job.timer); clearTimeout(job.force); job.worker.terminate(); job = null;
  }
  function end(note, error = false, target = ui.status) {
    const restore = document.activeElement === ui.stop || document.activeElement === document.body;
    release(); update();
    // The outcome is stated once, in the status line. The progress box is only shown during a run.
    ui.activeFile.textContent = ui.rate.textContent = '';
    status(note, error);
    if (restore) focus(target);
  }
  function tick(active) {
    clearTimeout(active.timer);
    active.timer = setTimeout(() => {
      if (job === active) end('Stopped after two minutes without progress. Check the original file and try again.', true);
    }, 120000);
  }
  function begin(type, payload, label) {
    let worker;
    try { worker = spawn(); }
    catch { status('This browser could not start the local tool. Try reopening this page.', true); return; }
    const active = { worker, type, t0: performance.now(), timer: 0, force: 0, stopping: false, saved: !!payload.handle };
    job = active;
    clearResults(); update();
    show(ui.progress, true); ui.progress.value = 0;
    ui.activeFile.textContent = label + ' · ' + readable(file.name);
    ui.rate.textContent = 'Starting…';
    worker.onerror = worker.onmessageerror = event => {
      event.preventDefault?.();
      if (job === active) end('The local tool stopped. Reload the page and try again.', true);
    };
    worker.onmessage = ({ data }) => {
      if (job !== active || !data) return;
      tick(active);
      if (data.type === 'progress') {
        const { bytes, total, plainBytes } = data;
        if (!Number.isSafeInteger(bytes) || !total || bytes > total) return;
        const elapsed = (performance.now() - active.t0) / 1000;
        const passes = data.passes === 2 ? 2 : 1, pass = data.pass === 2 ? 2 : 1;
        const read = (pass - 1) * total + bytes;
        ui.progress.value = read / (passes * total);
        ui.rate.textContent = (passes > 1 ? 'Pass ' + pass + ' of ' + passes + ' · ' : '') + Math.floor(bytes / total * 100) + '% · ' + size(bytes) + ' of ' + size(total) +
          (elapsed > 0.5 ? ' · ' + size(read / elapsed) + '/s' : '') +
          (Number.isSafeInteger(plainBytes) && plainBytes > bytes ? ' · ' + size(plainBytes) + ' decompressed' : '') +
          (Number.isSafeInteger(data.records) ? ' · ' + plural(data.records, 'record', 'records') : '');
      } else if (data.type === 'error') {
        end(data.message + (active.saved ? ' The output file was not completed. Delete it if it is not needed.' : ''), true);
      } else if (data.type === 'memory') {
        // The result outgrew what may be held in memory. The same button then offers the larger limit once.
        const again = data.limit < MEMORY_OUTPUT.mostBytes;
        if (again) memoryAccepted = active.type;
        end(memoryStopNote(active.type, data.limit), true, again ? (active.type === 'rewrite' ? ui.rewrite : ui.convert) : ui.status);
      } else if (data.type === 'cancelled') stopped(active);
      else if (data.type === 'done' && data.job === 'analyse') analysed(data);
      else if (data.type === 'done' && (data.job === 'convert' || data.job === 'rewrite')) converted(data);
    };
    tick(active);
    try { worker.postMessage({ type, file, ...payload }); }
    catch { end('This browser could not hand the file to the local tool. Try reopening this page.', true); return; }
    status(label + ' on this device. Keep this tab open.');
    focus(ui.stop);
  }
  function stopped(active) {
    if (job !== active) return;
    end('Stopped. No results were kept.' + (active.saved ? ' The output file was not completed. Delete it if it is not needed.' : ''));
  }
  ui.stop.onclick = () => {
    const active = job;
    if (!active || active.stopping) return;
    active.stopping = true;
    active.worker.postMessage({ type: 'cancel' });
    ui.rate.textContent = 'Stopping…';
    // A worker that is deep in one slice may not answer. Stop it regardless.
    active.force = setTimeout(() => stopped(active), 3000);
  };

  function fill(box, spec) { box.replaceChildren(table(spec)); }
  function analysed({ summary, context, reports }) {
    const view = analysisView(summary, context);
    last = { reports, stem: safeStem(context.input.name) };
    ui.warnings.replaceChildren(...view.warnings.map(text => { const p = el('p', text); p.dataset.error = 'yes'; return p; }));
    show(ui.typeNote, !!view.typeNote);
    ui.typeNote.textContent = view.typeNote;
    fill(ui.summaryBox, { caption: 'Summary', head: ['Measure', 'Value'], rows: view.rows });
    fill(ui.compositionBox, { caption: view.compositionCaption, head: ['Letter', 'Count', 'Share of all letters'], rows: view.composition });
    show(ui.qualityBlock, !!view.quality);
    if (view.quality) {
      ui.qualityFacts.replaceChildren(...view.quality.facts.map(([label, value]) => el('p', label + ': ' + value)));
      if (view.quality.rows.length) fill(ui.qualityBox, { caption: 'Reads by mean quality, rounded to a whole number', head: ['Mean quality', 'Reads', 'Share of reads', 'Bar'], rows: view.quality.rows });
    }
    show(ui.pairBlock, !!view.dinucleotides);
    if (view.dinucleotides) {
      ui.pairNote.textContent = view.dinucleotides.note;
      fill(ui.pairBox, { caption: 'Dinucleotides', head: ['Pair', 'Count', 'Share of pairs'], rows: view.dinucleotides.rows });
    }
    show(ui.kmerBlock, !!view.kmers);
    if (view.kmers) {
      ui.kmerNote.textContent = view.kmers.note;
      fill(ui.kmerBox, { caption: 'Most frequent ' + summary.kmers.k + '-mers', head: [summary.kmers.k + '-mer', 'Count', 'Share of windows'], rows: view.kmers.rows });
    }
    show(ui.saveKmers, !!reports.kmers);
    show(ui.motifBlock, !!view.motif);
    ui.motifLine.textContent = view.motif ?? '';
    if (view.motifTable) fill(ui.motifBox, { caption: 'Motif matches', head: ['Record', 'Identifier', 'Start', 'End', 'Strand'], rows: view.motifTable });
    show(ui.saveMotif, !!view.motifTable);
    ui.timing.textContent = view.timing;
    show(ui.results, true);
    end(view.headline, false, ui.resultsTitle);
  }
  function converted({ job: kind, result, blob, saved }) {
    const rewrite = kind === 'rewrite';
    const name = rewrite ? cleanName(file.name) : fastaName(file.name);
    let note = rewrite ? rewriteNote(result)
      : 'Converted ' + plural(result.records, 'record', 'records') + ' to ' + size(result.outputBytes) + ' of FASTA in ' + decimal(result.seconds, 2) + ' s. ';
    try {
      if (rewrite && !result.written) {
        end(note + 'No record passed the filters. ' + (saved ? 'The file you chose is empty.' : 'Nothing was downloaded.'));
        return;
      }
      if (!saved) download(name, blob);
      note += (saved ? 'Saved to the file you chose.' : 'Download requested as ' + name + '. Confirm that it was saved.') +
        (rewrite ? '' : ' Quality values were dropped. Sequence letters were copied unchanged.');
      end(note);
    } catch { end('The FASTA could not be offered as a download. Try a smaller file or a browser with a save-file picker.', true); }
  }

  ui.startAnalysis.onclick = () => {
    if (busy() || !file) return;
    begin('analyse', { options: { k: Number(ui.kmer.value), motif: ui.motif.value } }, 'Analysing');
  };
  const lineWidth = () => {
    const width = ui.width.value.trim() === '' ? NaN : Number(ui.width.value);
    if (Number.isInteger(width) && width >= 0 && width <= 1000) return width;
    status('Line width must be between 0 and 1000.', true);
    return null;
  };
  // Starts a run that writes a new file: to a file the visitor chooses when the
  // browser can do that, otherwise to memory and then a download.
  async function writeJob(type, options, label, name) {
    const source = file, current = ticket;
    let handle = null;
    if (typeof window.showSaveFilePicker === 'function') {
      try {
        handle = await window.showSaveFilePicker({ suggestedName: name, types: [{ description: 'FASTA', accept: { 'text/x-fasta': ['.fasta', '.fa'] } }] });
      } catch (error) {
        if (error?.name === 'AbortError') { status('No output file was chosen. Nothing was written.'); return; }
        handle = null; // The picker is unavailable here, for example inside a frame. Fall back to memory.
      }
      if (busy() || current !== ticket) return;
    }
    // Held in memory, the result may grow to firstBytes, or to mostBytes once "in memory" was chosen.
    const memoryLimit = handle ? null : memoryAccepted === type ? MEMORY_OUTPUT.mostBytes : MEMORY_OUTPUT.firstBytes;
    if (!handle && memoryAccepted !== type) {
      let gzip = false;
      try { const head = new Uint8Array(await source.slice(0, 2).arrayBuffer()); gzip = head[0] === 0x1f && head[1] === 0x8b; }
      catch { status('The file could not be read. Choose it again and retry.', true); return; }
      if (busy() || current !== ticket) return;
      if (needsMemoryWarning(source.size, gzip)) {
        memoryAccepted = type; update();
        status('This browser cannot write the result straight to disk, so the whole FASTA would be held in memory before it is downloaded. ' +
          'This input is ' + size(source.size) + (gzip ? ' compressed' : '') + ' and the result may not fit. ' +
          'Choose ' + inMemoryLabel(type) + ' to continue anyway, or use a browser with a save-file picker. The run stops if the new FASTA passes ' + size(MEMORY_OUTPUT.mostBytes) + '.');
        return;
      }
    }
    begin(type, { options, handle, memoryLimit }, label);
  }
  ui.convert.onclick = () => {
    if (busy() || !file) return;
    const width = lineWidth();
    if (width !== null) void writeJob('convert', { width }, 'Converting', fastaName(file.name));
  };
  ui.rewrite.onclick = () => {
    if (busy() || !file) return;
    const width = lineWidth();
    if (width === null) return;
    const lengths = [];
    for (const [node, name] of [[ui.minLength, 'Shortest length'], [ui.maxLength, 'Longest length']]) {
      const value = node.value.trim() === '' ? null : Number(node.value);
      if (value !== null && (!Number.isSafeInteger(value) || value < 0)) { status(name + ' must be a whole number, 0 or more, or empty.', true); return; }
      lengths.push(value);
    }
    if (lengths[0] !== null && lengths[1] !== null && lengths[0] > lengths[1]) { status('The shortest length is larger than the longest length.', true); return; }
    void writeJob('rewrite', { width, uppercase: ui.cleanUpper.checked, idText: ui.idList.value, contains: ui.idContains.value, minLength: lengths[0], maxLength: lengths[1] },
      'Writing FASTA', cleanName(file.name));
  };

  ui.choose.onclick = () => ui.picked.click();
  ui.picked.onchange = event => { const [first] = event.target.files; event.target.value = ''; if (first) select(first); };
  ui.clearFile.onclick = () => {
    if (busy()) return;
    ++ticket; file = null; clearResults(); show(ui.activity, false); update();
    status('Cleared from this tab. The original file is unchanged.'); ui.choose.focus();
  };
  ui.demo.onclick = async () => {
    if (busy()) return;
    const current = ++ticket;
    status('Loading the example file…');
    try {
      const response = await fetch(new URL('./examples/atlas.fasta', import.meta.url));
      if (!response.ok) throw new Error('Not found');
      const blob = await response.blob();
      if (busy() || current !== ticket) return;
      if (select(new File([blob], 'atlas.fasta', { type: 'text/plain' }))) ui.startAnalysis.click();
    } catch { if (current === ticket) status('The example file could not be loaded. Check your connection and try again.', true); }
  };
  for (const type of ['dragover', 'drop']) window.addEventListener(type, event => { if (event.dataTransfer?.types.includes('Files')) event.preventDefault(); });
  ui.dropzone.ondragover = () => { ui.dropzone.classList.add('dragging'); };
  ui.dropzone.ondragleave = () => ui.dropzone.classList.remove('dragging');
  ui.dropzone.ondrop = event => {
    event.preventDefault(); ui.dropzone.classList.remove('dragging');
    if ([...event.dataTransfer.items].some(item => item.webkitGetAsEntry?.()?.isDirectory)) { status('Choose a file instead of a folder.', true); return; }
    const files = event.dataTransfer.files;
    if (!files.length) return;
    if (select(files[0]) && files.length > 1) status('One file is analysed at a time. The first dropped file was selected.');
  };
  window.addEventListener('beforeunload', event => { if (busy()) { event.preventDefault(); event.returnValue = ''; } });

  const stamp = () => new Date().toISOString().replace(/[:.]/g, '-');
  function save(kind, label, extension, type) {
    if (!last?.reports[kind]) return;
    try {
      download('dnase-' + last.stem + '-' + label + '-' + stamp() + extension, [last.reports[kind]], type);
      status('Download requested. The file includes the tool name, build ' + BUILD + ', the file name and size, and the options used.');
    } catch { status('The download could not be created.', true); }
  }
  ui.saveJson.onclick = () => save('json', 'report', '.json', 'application/json');
  ui.saveTsv.onclick = () => save('tsv', 'summary', '.tsv', 'text/tab-separated-values');
  ui.saveKmers.onclick = () => save('kmers', 'kmers', '.tsv', 'text/tab-separated-values');
  ui.saveMotif.onclick = () => save('motif', 'motif-matches', '.tsv', 'text/tab-separated-values');

  // ----------------------------------------------------- work with a sequence --
  for (const [code, [name]] of Object.entries(GENETIC_CODES)) {
    const option = el('option', code + '. ' + name); option.value = code;
    ui.geneticCode.append(option);
  }
  ui.geneticCode.value = '1';
  let shown = null;

  function hideResult() { shown = null; show(ui.seqResult, false); ui.resultTableBox.replaceChildren(); ui.resultText.textContent = ''; }
  function present(result) {
    shown = result;
    ui.resultTitle.textContent = result.title;
    ui.resultSummary.textContent = result.summary;
    const spec = result.table;
    show(ui.resultTableBox, !!spec);
    ui.resultTableBox.replaceChildren();
    let listed = 0;
    if (spec) {
      listed = Math.min(spec.rows.length, TABLE_STEP);
      ui.resultTableBox.append(table(spec, listed, seqStatus));
      ui.resultTableBox.setAttribute('aria-label', spec.caption);
    }
    const more = () => {
      show(ui.resultMore, !!spec && listed < spec.rows.length);
      if (spec) ui.resultMore.textContent = 'Show ' + count(Math.min(TABLE_STEP, spec.rows.length - listed)) + ' more rows (' + count(listed) + ' of ' + count(spec.rows.length) + ' shown)';
    };
    more();
    ui.resultMore.onclick = () => {
      const next = Math.min(spec.rows.length, listed + TABLE_STEP);
      addRows(ui.resultTableBox.querySelector('tbody'), spec.rows.slice(listed, next), listed, spec.copy, seqStatus);
      listed = next;
      if (listed >= spec.rows.length) focus(ui.resultTableBox);
      more();
      seqStatus(count(listed) + ' of ' + count(spec.rows.length) + ' rows shown.');
    };
    const cut = result.text.length > DISPLAY_CHARACTERS;
    ui.resultText.textContent = cut ? result.text.slice(0, DISPLAY_CHARACTERS) : result.text;
    show(ui.resultTextNote, cut);
    ui.resultTextNote.textContent = cut ? 'Showing the first ' + count(DISPLAY_CHARACTERS) + ' of ' + count(result.text.length) + ' characters. Copy and download include all of them.' : '';
    ui.resultTextBox.scrollTo(0, 0);
    show(ui.seqResult, true);
  }
  function options() {
    return {
      code: Number(ui.geneticCode.value), frame: ui.frame.value,
      minAminoAcids: ui.orfMin.value.trim() === '' ? NaN : Number(ui.orfMin.value),
      start: ui.orfStart.value, partial: ui.orfPartial.checked, motif: ui.seqMotif.value,
      window: number(ui.gcWindow), step: number(ui.gcStep),
    };
  }
  const number = node => node.value.trim() === '' ? NaN : Number(node.value);
  // Engine messages are written for the reader and are shown unchanged.
  const failed = text => { hideResult(); seqStatus(text ?? 'This tool stopped unexpectedly. Reload the page and try again.', true); };
  function finished(result) { present(result); seqStatus(result.title + ' ready. ' + result.brief); }
  let working = null;
  // Tools on a pasted sequence run in the worker, so a long sequence does not
  // freeze the page. The buttons stay enabled and keep focus. A second request waits.
  function runSequence(kind) {
    if (working) { seqStatus('Still working on the previous request. Wait for it to finish.'); return; }
    const text = ui.seqInput.value, chosen = options();
    hideResult();
    seqStatus('Working on this device…');
    const here = () => {
      try { finished(runOperation(kind, text, chosen)); }
      catch (error) { failed(error instanceof ToolError ? error.message : null); }
    };
    let worker;
    try { worker = spawn(); }
    catch { here(); return; }
    const active = { worker, timer: 0 };
    working = active;
    const done = () => { if (working !== active) return false; clearTimeout(active.timer); worker.terminate(); working = null; return true; };
    active.timer = setTimeout(() => { if (done()) failed('Stopped after two minutes without a result. Try a shorter sequence.'); }, SEQUENCE_TIMEOUT_MS);
    worker.onmessage = ({ data }) => {
      if (!done()) return;
      if (data?.type === 'done' && data.job === 'sequence') finished(data.result);
      else failed(data?.type === 'error' && data.tool ? data.message : null);
    };
    // A worker that cannot start, for example without a connection, is replaced by a run on the page itself.
    worker.onerror = worker.onmessageerror = event => { event.preventDefault?.(); if (done()) here(); };
    try { worker.postMessage({ type: 'sequence', kind, text, options: chosen }); }
    catch { if (done()) here(); }
  }
  for (const button of document.querySelectorAll('[data-op]')) button.onclick = () => runSequence(button.dataset.op);
  ui.copyResult.onclick = () => { if (shown) void copyText(shown.text, shown.title + ' copied.', seqStatus); };
  ui.saveResult.onclick = () => {
    if (!shown) return;
    try { download(shown.filename, [shown.text], 'text/plain'); seqStatus('Download requested as ' + shown.filename + '.'); }
    catch { seqStatus('The download could not be created.', true); }
  };
  ui.seqLoad.onclick = () => ui.seqFile.click();
  ui.seqFile.onchange = async event => {
    const [picked] = event.target.files; event.target.value = '';
    if (!picked) return;
    if (picked.size > SMALL_FILE_BYTES) { seqStatus('Files loaded here are limited to ' + size(SMALL_FILE_BYTES) + '. Use Analyse a file for larger files.', true); return; }
    try {
      const raw = new Uint8Array(await picked.arrayBuffer());
      if (raw[0] === 0x1f && raw[1] === 0x8b) { seqStatus('This file is gzip-compressed. The sequence box reads plain text. Decompress it first, or use Analyse a file.', true); return; }
      ui.seqInput.value = new TextDecoder('utf-8', { fatal: true }).decode(raw);
      hideResult();
      seqStatus('Loaded ' + readable(picked.name) + '. Choose a tool below.');
    } catch { seqStatus('This file could not be read as plain text.', true); }
  };
  ui.seqExample.onclick = () => { ui.seqInput.value = EXAMPLE_SEQUENCE; hideResult(); seqStatus('Example sequence inserted. Choose a tool below.'); };
  ui.seqClear.onclick = () => { ui.seqInput.value = ''; hideResult(); seqStatus('Sequence cleared.'); ui.seqInput.focus(); };

  ui.motif.value = ''; ui.seqMotif.value = ''; ui.kmer.value = '0';
  for (const node of [ui.seqLoad, ui.seqExample, ui.seqClear, ui.copyResult, ui.saveResult, ui.resultMore, ...document.querySelectorAll('[data-op]')]) node.disabled = false;
  ui.status.dataset.started = 'true';
  update();
  status('Ready. Files are read on this device and are not uploaded.');
}

if (typeof document !== 'undefined') start();
