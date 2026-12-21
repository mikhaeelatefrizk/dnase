// compare.py, run on small made-up result folders.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {crc32, deflateRawSync} from 'node:zlib';

const HERE = fileURLToPath(new URL('./', import.meta.url));
const PYTHON = process.env.PYTHON || (process.platform === 'win32' ? 'python' : 'python3');

function bgzf(data, level) {
  const block = chunk => {
    const body = deflateRawSync(chunk, {level});
    const head = Buffer.from([31, 139, 8, 4, 0, 0, 0, 0, 0, 255, 6, 0, 66, 67, 2, 0, 0, 0]);
    head.writeUInt16LE(head.length + body.length + 8 - 1, 16);
    const tail = Buffer.alloc(8);
    tail.writeUInt32LE(crc32(chunk) >>> 0, 0);
    tail.writeUInt32LE(chunk.length, 4);
    return Buffer.concat([head, body, tail]);
  };
  const blocks = [];
  for (let i = 0; i < data.length; i += 0xff00) blocks.push(block(data.subarray(i, i + 0xff00)));
  blocks.push(block(Buffer.alloc(0)));
  return Buffer.concat(blocks);
}

function bam(headerText, records) {
  const text = Buffer.from(headerText);
  const length = Buffer.alloc(4);
  length.writeInt32LE(text.length);
  return Buffer.concat([Buffer.from('BAM\x01', 'latin1'), length, text, Buffer.from(records)]);
}

function bai({mapped, voffset}) {
  const parts = [Buffer.from('BAI\x01', 'latin1')];
  const i32 = n => { const b = Buffer.alloc(4); b.writeInt32LE(n); return b; };
  const u32 = n => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; };
  const u64 = n => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b; };
  parts.push(i32(1), i32(2));
  parts.push(u32(4681), i32(1), u64(voffset), u64(voffset + 500));
  parts.push(u32(37450), i32(2), u64(voffset), u64(voffset + 500), u64(mapped), u64(0));
  parts.push(i32(1), u64(voffset), u64(0));
  return Buffer.concat(parts);
}

// Write RESULTS/<side>/<case>/ for each side given as {exit, stdout, stderr, files}.
function results(cases, sides) {
  const dir = mkdtempSync(join(tmpdir(), 'dnase-compare-'));
  writeFileSync(join(dir, 'cases.json'), JSON.stringify({format: 1, cases}));
  for (const [side, perCase] of Object.entries(sides)) {
    for (const [id, out] of Object.entries(perCase)) {
      const base = join(dir, side, id);
      mkdirSync(join(base, 'files'), {recursive: true});
      writeFileSync(join(base, 'exit_code'), `${out.exit ?? 0}\n`);
      writeFileSync(join(base, 'stdout'), out.stdout ?? '');
      writeFileSync(join(base, 'stderr'), out.stderr ?? '');
      for (const [name, bytes] of Object.entries(out.files ?? {})) {
        mkdirSync(dirname(join(base, 'files', name)), {recursive: true});
        writeFileSync(join(base, 'files', name), bytes);
      }
    }
  }
  return dir;
}

function compare(cases, native, chromium) {
  const dir = results(cases, {native, chromium});
  const run = spawnSync(PYTHON, ['-I', join(HERE, 'compare.py'), dir, '--browsers', 'chromium', '--cases', join(dir, 'cases.json')], {encoding: 'utf8'});
  const report = existsSync(join(dir, 'compare-report.json')) ? JSON.parse(readFileSync(join(dir, 'compare-report.json'), 'utf8')) : null;
  const diffs = join(dir, 'diffs');
  const hasDiffs = existsSync(diffs);
  rmSync(dir, {recursive: true, force: true});
  return {status: run.status, out: run.stdout + run.stderr, report, hasDiffs};
}

const one = (extra = {}) => [{id: 'c', tool: 'samtools', version: '1.25', program: 'samtools', args: [], ...extra}];

test('identical outputs match; any other byte difference fails and is written out as a diff', () => {
  const same = {c: {stdout: 'a\tb\n', files: {'x.txt': 'hello\n'}}};
  assert.equal(compare(one(), same, same).status, 0);
  const changed = compare(one(), same, {c: {stdout: 'a\tb\n', files: {'x.txt': 'hellO\n'}}});
  assert.equal(changed.status, 1);
  assert.ok(changed.hasDiffs);
  assert.deepEqual(changed.report.browsers.chromium.cases[0].problems, ['files/x.txt']);
  assert.equal(compare(one(), {c: {stdout: '1\n'}}, {c: {stdout: '2\n'}}).status, 1);
});

test('exit codes and the set of output files must match', () => {
  assert.equal(compare(one(), {c: {exit: 0}}, {c: {exit: 1}}).status, 1);
  assert.equal(compare(one(), {c: {files: {'a.txt': 'x'}}}, {c: {files: {}}}).status, 1);
});

test('only the documented variable lines are normalised', () => {
  const pg = run => `@HD\tVN:1.6\n@PG\tID:samtools\tPN:samtools\tVN:${run}\tCL:samtools view /in/${run}.sam\nr1\t0\n`;
  const result = compare(one(), {c: {stdout: pg('a')}}, {c: {stdout: pg('b')}});
  assert.equal(result.status, 0, result.out);
  assert.match(result.out, /identical after normalising 1 line/);
  const vcf = date => `##fileformat=VCFv4.2\n##bcftools_viewVersion=1.25+htslib-1.25\n##bcftools_viewCommand=view x.vcf; Date=${date}\n#CHROM\n`;
  assert.equal(compare(one(), {c: {stdout: vcf('Mon')}}, {c: {stdout: vcf('Tue')}}).status, 0);
  const version = v => `##fileformat=VCFv4.2\n##bcftools_viewVersion=${v}\n`;
  assert.equal(compare(one(), {c: {stdout: version('1.25')}}, {c: {stdout: version('1.24')}}).status, 1);
  const stats = cmd => `# This file was produced by samtools stats (1.25+htslib-1.25)\n# The command line was:  stats ${cmd}\nSN\t1\n`;
  assert.equal(compare(one(), {c: {stdout: stats('/in/a.bam')}}, {c: {stdout: stats('/in/b.bam')}}).status, 0);
  assert.equal(compare(one(), {c: {stdout: '@CO\tCL:x\n'}}, {c: {stdout: '@CO\tCL:y\n'}}).status, 1, 'only @PG lines lose CL');
});

test('first-line mode ignores build details after the version line; stderr is compared only when asked', () => {
  const cases = one({compare: {stdout: 'first-line'}});
  assert.equal(compare(cases, {c: {stdout: 'samtools 1.25\nCC: gcc\n'}}, {c: {stdout: 'samtools 1.25\nCC: emcc\n'}}).status, 0);
  assert.equal(compare(cases, {c: {stdout: 'samtools 1.25\n'}}, {c: {stdout: 'samtools 1.24\n'}}).status, 1);
  assert.equal(compare(one(), {c: {stderr: 'took 1s\n'}}, {c: {stderr: 'took 2s\n'}}).status, 0);
  assert.equal(compare(one({compare: {stderr: 'text'}}), {c: {stderr: 'removed 6\n'}}, {c: {stderr: 'removed 5\n'}}).status, 1);
});

test('BGZF files and BAM files are compared decompressed, so the compressor does not matter', () => {
  const text = Buffer.from('chr1\t1\t2\n'.repeat(5000));
  assert.equal(compare(one(), {c: {files: {'a.bed.gz': bgzf(text, 1)}}}, {c: {files: {'a.bed.gz': bgzf(text, 9)}}}).status, 0);
  const other = Buffer.from('chr1\t1\t3\n'.repeat(5000));
  assert.equal(compare(one(), {c: {files: {'a.bed.gz': bgzf(text, 1)}}}, {c: {files: {'a.bed.gz': bgzf(other, 1)}}}).status, 1);
  const header = cl => `@HD\tVN:1.6\n@PG\tID:samtools\tVN:1.25\tCL:${cl}\n`;
  const records = [1, 2, 3, 4, 5];
  assert.equal(compare(one(), {c: {files: {'a.bam': bgzf(bam(header('x'), records), 1)}}},
    {c: {files: {'a.bam': bgzf(bam(header('y'), records), 6)}}}).status, 0);
  assert.equal(compare(one(), {c: {files: {'a.bam': bgzf(bam(header('x'), records), 1)}}},
    {c: {files: {'a.bam': bgzf(bam(header('x'), [1, 2, 3, 4, 6]), 1)}}}).status, 1);
  const stdoutCase = one({compare: {stdout: 'bgzf-text'}});
  assert.equal(compare(stdoutCase, {c: {stdout: bgzf(text, 1)}}, {c: {stdout: bgzf(text, 9)}}).status, 0);
});

test('indexes are compared by their compressor-independent content', () => {
  assert.equal(compare(one(), {c: {files: {'a.bam.bai': bai({mapped: 10, voffset: 1000})}}},
    {c: {files: {'a.bam.bai': bai({mapped: 10, voffset: 7000})}}}).status, 0);
  assert.equal(compare(one(), {c: {files: {'a.bam.bai': bai({mapped: 10, voffset: 1000})}}},
    {c: {files: {'a.bam.bai': bai({mapped: 11, voffset: 1000})}}}).status, 1);
});

test('a browser that skipped a required case fails the comparison', () => {
  const result = compare([...one(), {id: 'd', tool: 'samtools', version: '1.25', program: 'samtools', args: []}], {c: {}, d: {}}, {c: {}});
  assert.equal(result.status, 1);
  assert.match(result.out, /MISSING\s+chromium\/d/);
});
