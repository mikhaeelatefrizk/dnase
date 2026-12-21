#!/usr/bin/env python3
"""Compare browser outputs with native outputs for every case in cases.json.

    python3 tests/engines/compare.py RESULTS [--browsers chromium,firefox,webkit]

RESULTS/native/<case>/ comes from run-native.sh and RESULTS/<browser>/<case>/ from run-web.py; each holds
exit_code, stdout, stderr and files/. Chromium must have every case, Firefox and WebKit every case
marked "subset". Writes RESULTS/compare-report.json, RESULTS/compare-report.txt and, for each
difference, RESULTS/diffs/<browser>/<case>/<what>.diff. Exits 1 on any difference.

Exit codes and the list of output files must match exactly. Contents must be byte-identical after
these normalisations, and nothing else:

  Text (stdout, stderr where a case asks for it, and text files):
    - SAM/BAM header @PG lines: the CL: (command line) and VN: (version) fields are dropped.
    - VCF/BCF headers: the value of ##bcftools_<command>Command=, which holds the command line
      and the date and time of the run.
    - samtools stats and bcftools stats: the "# The command line was:" comment.
  first-line: only the first line of stdout is compared (version commands, whose remaining lines
    describe build settings such as compiler flags).
  Compressed and binary files, which differ legitimately because the native tools compress with
  libdeflate and the WebAssembly builds with zlib:
    - .gz (BGZF) and bgzf-text stdout: decompressed, then compared as text.
    - .bam: decompressed; the header text is normalised as above, everything after it byte for byte.
    - .bcf: decompressed; the header text is normalised as above, all records byte for byte.
    - .bai, .csi, .tbi: indexes store virtual file offsets into the compressed file, and htslib
      merges index bins and chunks by compressed distance, so bins and chunks vary with the
      compressor. Compared: format and header fields (min_shift, depth, tabix columns, sequence
      names), number of references, per-reference mapped and unmapped counts, number of reads
      without coordinates. The indexes are also used by later cases whose query results are
      compared exactly.
    - .gzi: the number of blocks and every uncompressed offset (compressed offsets vary).
  Every other file (for example minimap2's .mmi) is compared byte for byte.
"""
import argparse
import difflib
import gzip
import json
import os
import re
import struct
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
COMMAND_LINE = re.compile(rb'^(##bcftools_\w+Command=).*$')
STATS_COMMAND = re.compile(rb'^# The command line was:.*$')


def normalise_text(data):
    """Return (normalised bytes, number of lines changed)."""
    lines = data.split(b'\n')
    changed = 0
    for i, line in enumerate(lines):
        new = line
        if line.startswith(b'@PG\t'):
            new = b'\t'.join(f for f in line.split(b'\t') if not f.startswith((b'CL:', b'VN:')))
        elif COMMAND_LINE.match(line):
            new = COMMAND_LINE.sub(rb'\1<command and date>', line)
        elif STATS_COMMAND.match(line):
            new = b'# The command line was: <command>'
        if new != line:
            lines[i] = new
            changed += 1
    return b'\n'.join(lines), changed


def bgzf_decompress(data):
    if data[:4] != b'\x1f\x8b\x08\x04':
        raise ValueError('not BGZF')
    return gzip.decompress(data)


class Reader:
    def __init__(self, data):
        self.data, self.at = data, 0

    def take(self, fmt):
        size = struct.calcsize(fmt)
        values = struct.unpack_from('<' + fmt, self.data, self.at)
        self.at += size
        return values if len(values) > 1 else values[0]

    def bytes(self, n):
        chunk = self.data[self.at:self.at + n]
        self.at += n
        return chunk

    def done(self):
        return self.at >= len(self.data)


def split_header(data, magic, length_fmt):
    """Split a decompressed BAM or BCF stream into (header text, rest)."""
    if not data.startswith(magic):
        raise ValueError(f'missing {magic!r} magic')
    reader = Reader(data)
    reader.bytes(len(magic))
    length = reader.take(length_fmt)
    text = reader.bytes(length)
    return text, data[reader.at:]


def read_bins(reader, n_ref, csi, pseudo_bin):
    """Per-reference mapped and unmapped counts from an index's pseudo-bin. Bins, chunks and
    linear-index offsets are skipped: they depend on the compressed layout."""
    refs = []
    for _ in range(n_ref):
        counts = None
        for _ in range(reader.take('i')):
            bin_id = reader.take('I')
            if csi:
                reader.take('Q')
            n_chunk = reader.take('i')
            chunks = [reader.take('QQ') for _ in range(n_chunk)]
            if bin_id == pseudo_bin and n_chunk == 2:
                counts = {'mapped': chunks[1][0], 'unmapped': chunks[1][1]}
        if not csi:
            reader.bytes(8 * reader.take('i'))
        refs.append(counts)
    return refs


def summarise_index(name, data):
    """Compressor-independent facts about an index file, as a JSON-able structure."""
    ext = name.rsplit('.', 1)[-1].lower()
    if ext in ('csi', 'tbi'):
        data = bgzf_decompress(data)
    reader = Reader(data)
    if ext == 'bai':
        if reader.bytes(4) != b'BAI\x01':
            raise ValueError('not a BAI index')
        n_ref = reader.take('i')
        refs = read_bins(reader, n_ref, csi=False, pseudo_bin=37450)
        return {'format': 'BAI', 'n_ref': n_ref, 'refs': refs, 'n_no_coor': None if reader.done() else reader.take('Q')}
    if ext == 'csi':
        if reader.bytes(4) != b'CSI\x01':
            raise ValueError('not a CSI index')
        min_shift, depth, l_aux = reader.take('iii')
        aux = reader.bytes(l_aux)
        n_ref = reader.take('i')
        refs = read_bins(reader, n_ref, csi=True, pseudo_bin=((1 << ((depth + 1) * 3)) - 1) // 7 + 1)
        return {'format': 'CSI', 'min_shift': min_shift, 'depth': depth, 'aux': aux.hex(), 'n_ref': n_ref, 'refs': refs,
                'n_no_coor': None if reader.done() else reader.take('Q')}
    if ext == 'tbi':
        if reader.bytes(4) != b'TBI\x01':
            raise ValueError('not a TBI index')
        n_ref, fmt, col_seq, col_beg, col_end, meta, skip, l_nm = reader.take('iiiiiiii')
        names = reader.bytes(l_nm)
        refs = read_bins(reader, n_ref, csi=False, pseudo_bin=37450)
        return {'format': 'TBI', 'n_ref': n_ref, 'columns': [fmt, col_seq, col_beg, col_end, meta, skip],
                'names': names.decode('ascii', 'replace').split('\0'), 'refs': refs,
                'n_no_coor': None if reader.done() else reader.take('Q')}
    if ext == 'gzi':
        n = reader.take('Q')
        pairs = [reader.take('QQ') for _ in range(n)]
        return {'format': 'GZI', 'blocks': n, 'uncompressed_offsets': [u for _, u in pairs]}
    raise ValueError(f'no index reader for {name}')


def comparable(name, data, normalise=True):
    """Turn an output file into (kind, bytes to compare, lines normalised)."""
    lower = name.lower()
    text_of = (lambda b: normalise_text(b)) if normalise else (lambda b: (b, 0))
    if lower.endswith('.bam'):
        text, rest = split_header(bgzf_decompress(data), b'BAM\x01', 'i')
        norm, changed = text_of(text)
        return 'bam', norm + b'\n--records--\n' + rest, changed
    if lower.endswith('.bcf'):
        text, rest = split_header(bgzf_decompress(data), b'BCF\x02\x02', 'I')
        norm, changed = text_of(text)
        return 'bcf', norm + b'\n--records--\n' + rest, changed
    if lower.endswith(('.bai', '.csi', '.tbi', '.gzi')):
        return 'index', json.dumps(summarise_index(name, data), indent=1, sort_keys=True).encode(), 0
    if lower.endswith('.gz'):
        norm, changed = text_of(bgzf_decompress(data))
        return 'bgzf-text', norm, changed
    if b'\0' in data[:65536]:
        return 'binary', data, 0
    norm, changed = text_of(data)
    return 'text', norm, changed


def read(path):
    with open(path, 'rb') as handle:
        return handle.read()


def unified(a, b, label):
    a_lines = a.decode('utf-8', 'replace').splitlines(keepends=True)
    b_lines = b.decode('utf-8', 'replace').splitlines(keepends=True)
    diff = ''.join(difflib.unified_diff(a_lines, b_lines, f'native/{label}', f'web/{label}', n=2))
    return diff or f'Binary contents differ ({len(a)} native bytes, {len(b)} web bytes)\n'


def compare_case(spec, native_dir, web_dir):
    """Return (problems: list of (what, diff text), notes: list of str)."""
    problems, notes = [], []
    compare = spec.get('compare', {})
    native_exit, web_exit = read(os.path.join(native_dir, 'exit_code')).strip(), read(os.path.join(web_dir, 'exit_code')).strip()
    if native_exit != web_exit:
        problems.append(('exit_code', f'native exit code {native_exit.decode()}, web exit code {web_exit.decode()}\n'))
    mode = compare.get('stdout', 'text')
    if mode != 'none':
        a, b = read(os.path.join(native_dir, 'stdout')), read(os.path.join(web_dir, 'stdout'))
        if mode == 'first-line':
            a, b = a.split(b'\n', 1)[0], b.split(b'\n', 1)[0]
            notes.append('stdout: first line only')
        else:
            if mode == 'bgzf-text':
                try:
                    a, b = bgzf_decompress(a), bgzf_decompress(b)
                    notes.append('stdout: BGZF decompressed')
                except (ValueError, OSError, EOFError) as error:
                    problems.append(('stdout', f'stdout is not BGZF: {error}\n'))
            raw_equal = a == b
            (a, ca), (b, cb) = normalise_text(a), normalise_text(b)
            if a == b and not raw_equal:
                notes.append(f'stdout: identical after normalising {max(ca, cb)} line(s)')
        if a != b:
            problems.append(('stdout', unified(a, b, 'stdout')))
    if compare.get('stderr', 'ignore') == 'text':
        a, ca = normalise_text(read(os.path.join(native_dir, 'stderr')))
        b, cb = normalise_text(read(os.path.join(web_dir, 'stderr')))
        if a != b:
            problems.append(('stderr', unified(a, b, 'stderr')))
    native_files, web_files = list_files(os.path.join(native_dir, 'files')), list_files(os.path.join(web_dir, 'files'))
    if native_files != web_files:
        problems.append(('files', f'native files {sorted(native_files)}, web files {sorted(web_files)}\n'))
    for name in sorted(native_files & web_files):
        a_raw, b_raw = read(os.path.join(native_dir, 'files', name)), read(os.path.join(web_dir, 'files', name))
        try:
            kind, a, ca = comparable(name, a_raw)
            _, b, cb = comparable(name, b_raw)
        except (ValueError, OSError, EOFError, struct.error) as error:
            problems.append((f'files/{name}', f'could not read {name}: {error}\n'))
            continue
        if a != b:
            problems.append((f'files/{name}', unified(a, b, f'files/{name} ({kind})')))
        elif a_raw == b_raw:
            notes.append(f'{name}: byte-identical')
        elif comparable(name, a_raw, normalise=False)[1] == comparable(name, b_raw, normalise=False)[1]:
            notes.append(f'{name}: identical as {kind}')
        else:
            notes.append(f'{name}: identical as {kind}' + (f' after normalising {max(ca, cb)} line(s)' if max(ca, cb) else ''))
    return problems, notes


def list_files(folder):
    found = set()
    for root, _, files in os.walk(folder):
        for name in files:
            found.add(os.path.relpath(os.path.join(root, name), folder).replace(os.sep, '/'))
    return found


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('results')
    parser.add_argument('--browsers', default='chromium,firefox,webkit')
    parser.add_argument('--cases', default=os.path.join(HERE, 'cases.json'))
    args = parser.parse_args()
    with open(args.cases, encoding='utf-8') as handle:
        cases = json.load(handle)['cases']
    report = {'browsers': {}, 'differences': 0, 'missing': []}
    lines = []
    for browser in args.browsers.split(','):
        entries = []
        for spec in cases:
            native_dir = os.path.join(args.results, 'native', spec['id'])
            web_dir = os.path.join(args.results, browser, spec['id'])
            required = browser == 'chromium' or spec.get('subset')
            if not os.path.isdir(web_dir):
                if required:
                    report['missing'].append(f'{browser}/{spec["id"]}')
                continue
            if not os.path.isdir(native_dir):
                report['missing'].append(f'native/{spec["id"]}')
                continue
            problems, notes = compare_case(spec, native_dir, web_dir)
            for what, diff in problems:
                path = os.path.join(args.results, 'diffs', browser, spec['id'], what.replace('/', '_') + '.diff')
                os.makedirs(os.path.dirname(path), exist_ok=True)
                with open(path, 'w', encoding='utf-8', newline='\n') as handle:
                    handle.write(diff)
            report['differences'] += len(problems)
            entries.append({'id': spec['id'], 'match': not problems, 'problems': [w for w, _ in problems], 'notes': notes})
            lines.append(f'{browser:9} {spec["id"]:38} {"MATCH" if not problems else "DIFFERS: " + ", ".join(w for w, _ in problems)}'
                         + (f'  ({"; ".join(notes)})' if notes and not problems else ''))
        report['browsers'][browser] = {'compared': len(entries), 'matching': sum(e['match'] for e in entries), 'cases': entries}
    for item in report['missing']:
        lines.append(f'MISSING  {item}')
    summary = ', '.join(f'{b}: {v["matching"]}/{v["compared"]} match' for b, v in report['browsers'].items())
    ok = report['differences'] == 0 and not report['missing']
    lines.append(f'compare: {summary}; {report["differences"]} difference(s), {len(report["missing"])} missing: {"PASS" if ok else "FAIL"}')
    with open(os.path.join(args.results, 'compare-report.json'), 'w', encoding='utf-8', newline='\n') as handle:
        json.dump(report, handle, indent=2)
        handle.write('\n')
    with open(os.path.join(args.results, 'compare-report.txt'), 'w', encoding='utf-8', newline='\n') as handle:
        handle.write('\n'.join(lines) + '\n')
    print('\n'.join(lines))
    return 0 if ok else 1


if __name__ == '__main__':
    sys.exit(main())
