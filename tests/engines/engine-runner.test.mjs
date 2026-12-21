// hosted/engine-runner.js, run in a worker-like vm context (worker-context.mjs) against the real
// engines in hosted/engines, plus a small fake engine for failures real tools cannot be made to have.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {createWorker, SyncBlob, HOSTED, ORIGIN} from './worker-context.mjs';

const FIXTURES = fileURLToPath(new URL('./fixtures/', import.meta.url));
const fixture = name => ({name, data: new SyncBlob(readFileSync(FIXTURES + name))});
const engines = JSON.parse(readFileSync(`${HOSTED}/engines/engines.json`, 'utf8'));
let nextId = 1;
const request = (tool, version, program, args, inputs = [], extra = {}) =>
  ({id: nextId++, tool, version, program, args, inputs, ...extra});
const samtools = (args, inputs, extra) => request('samtools', '1.25', 'samtools', args, inputs, extra);
const text = async blob => Buffer.from(await blob.arrayBuffer()).toString('utf8');

test('runs a real engine on an input file and reports its exit code and output', async () => {
  const worker = createWorker();
  const result = await worker.call(samtools(['view', '-c', '/in/aln.sam'], [fixture('aln.sam')]));
  assert.equal(result.type, 'done');
  assert.equal(result.exitCode, 0);
  assert.equal(result.stdout, '1132\n');
  assert.equal(await text(result.stdoutBlob), '1132\n');
  assert.deepEqual(result.progress.map(p => p.stage).filter((s, i, a) => s !== a[i - 1]), ['loading', 'running', 'collecting']);
  const failed = await worker.call(samtools(['nosuchcommand']));
  assert.equal(failed.type, 'done');
  assert.equal(failed.exitCode, 1);
  assert.match(failed.stderr, /unrecognized command 'nosuchcommand'/);
});

test('inputs are read-only at /in; links in /out let tools write beside them; links are not outputs', async () => {
  const worker = createWorker();
  const blocked = await worker.call(samtools(['faidx', '/in/ref.fa', 'chr1:1-10'], [fixture('ref.fa')]));
  assert.notEqual(blocked.exitCode, 0, 'building ref.fa.fai inside /in must fail');
  const beside = await worker.call(samtools(['faidx', 'ref.fa'], [fixture('ref.fa')]));
  assert.equal(beside.exitCode, 0);
  assert.deepEqual(beside.files.map(f => f.name), ['ref.fa.fai']);
  assert.match(await text(beside.files[0].blob), /^chr1\t5000\t6\t60\t61\n/);
});

test('every run starts from a fresh instance and an empty /out', async () => {
  const worker = createWorker();
  const first = await worker.call(samtools(['faidx', 'ref.fa'], [fixture('ref.fa')]));
  assert.deepEqual(first.files.map(f => f.name), ['ref.fa.fai']);
  const second = await worker.call(samtools(['faidx', '/out/ref.fa.fai'], []));
  assert.notEqual(second.exitCode, 0, 'a file written by the previous run must not exist');
  assert.deepEqual(second.files, []);
});

test('each engine file is downloaded and compiled once per worker, and checked against engines.json', async () => {
  const requests = [];
  const worker = createWorker({requests});
  await worker.call(samtools(['--version']));
  await worker.call(samtools(['--version']));
  const wasm = requests.filter(url => url.endsWith('/engines/samtools/1.25/samtools.wasm'));
  assert.equal(wasm.length, 1);
  assert.equal(requests.filter(url => url.endsWith('/engines/samtools/1.25/samtools.js')).length, 2, 'fetched to check, then imported');
  assert.ok(requests.every(url => url.startsWith(`${ORIGIN}/`)));
});

test('a file that does not match engines.json is refused', async () => {
  const tampered = new Uint8Array(readFileSync(`${HOSTED}/engines/htslib/1.25/bgzip.wasm`));
  tampered[100] ^= 1;
  const worker = createWorker({files: {'/engines/htslib/1.25/bgzip.wasm': tampered}});
  const result = await worker.call(request('htslib', '1.25', 'bgzip', ['--version']));
  assert.equal(result.type, 'error');
  assert.equal(result.code, 'load-failed');
  assert.match(result.error, /does not match engines\.json/);
});

test('only tools, versions and programs listed in engines.json can run', async () => {
  const worker = createWorker();
  for (const [tool, version, program] of [['kalign', '3.3.1', 'kalign'], ['samtools', '1.24', 'samtools'], ['samtools', '1.25', 'bcftools'], ['samtools', '1.25', 'constructor']]) {
    const result = await worker.call(request(tool, version, program, []));
    assert.equal(result.type, 'error', `${tool} ${version} ${program}`);
    assert.equal(result.code, 'not-allowed');
  }
});

test('malformed requests are rejected before anything loads', async () => {
  const requests = [];
  const worker = createWorker({requests});
  const bad = [
    {args: 'view'}, {args: [1]}, {args: ['a\0b']},
    {inputs: [{name: '../x', data: new SyncBlob('')}]}, {inputs: [{name: 'a/b', data: new SyncBlob('')}]},
    {inputs: [{name: '..', data: new SyncBlob('')}]}, {inputs: [{name: 'x', data: 'text'}]},
    {inputs: [{name: 'x', data: new SyncBlob('')}, {name: 'x', data: new SyncBlob('')}]},
    {limits: {stdoutBytes: -1}}, {limits: {outputBytes: 1.5}}, {tool: ''},
  ];
  for (const change of bad) {
    const result = await worker.call({...samtools(['--version']), ...change});
    assert.equal(result.type, 'error', JSON.stringify(change));
    assert.equal(result.code, 'invalid-request', JSON.stringify(change));
  }
  assert.deepEqual(requests, []);
});

test('standard output and error are capped at the requested byte limits', async () => {
  const worker = createWorker();
  const result = await worker.call(samtools(['--version'], [], {limits: {stdoutBytes: 10}}));
  assert.equal(result.stdout, 'samtools 1');
  assert.equal(result.truncated.stdout, true);
  assert.equal(result.truncated.stderr, false);
  const errors = await worker.call(samtools(['nosuchcommand'], [], {limits: {stderrBytes: 6}}));
  assert.equal(errors.stderr, '[main]');
  assert.equal(errors.truncated.stderr, true);
});

test('output files beyond outputBytes are left out and listed', async () => {
  const worker = createWorker();
  const args = ['fastq', '-1', 'r1.fq', '-2', 'r2.fq', '/in/aln.sam'];
  const full = await worker.call(samtools(args, [fixture('aln.sam')]));
  assert.deepEqual(full.files.map(f => f.name), ['r1.fq', 'r2.fq']);
  const r1 = full.files[0].bytes;
  const result = await worker.call(samtools(args, [fixture('aln.sam')], {limits: {outputBytes: r1}}));
  assert.equal(result.exitCode, 0);
  assert.deepEqual(result.files.map(f => f.name), ['r1.fq']);
  assert.deepEqual(result.omittedFiles.map(f => f.name), ['r2.fq']);
  assert.equal(result.truncated.files, true);
  assert.equal(result.files[0].bytes, (await result.files[0].blob.arrayBuffer()).byteLength);
});

test('standard output is binary-safe and not a terminal, so bgzip -c writes compressed data', async () => {
  const worker = createWorker();
  const result = await worker.call(request('htslib', '1.25', 'bgzip', ['-c', '/in/targets.bed'], [fixture('targets.bed')]));
  assert.equal(result.exitCode, 0);
  const bytes = new Uint8Array(await result.stdoutBlob.arrayBuffer());
  assert.deepEqual([...bytes.subarray(0, 4)], [0x1f, 0x8b, 0x08, 0x04]);
  const {gunzipSync} = await import('node:zlib');
  assert.equal(gunzipSync(bytes).toString(), readFileSync(FIXTURES + 'targets.bed', 'utf8'));
  // Without -c, bgzip refuses to write compressed data to a terminal. Like a native redirect to a
  // file, the captured standard output is not one, so the (empty) standard input is compressed.
  const piped = await worker.call(request('htslib', '1.25', 'bgzip', []));
  assert.equal(piped.exitCode, 0, piped.stderr);
  assert.equal((await piped.stdoutBlob.arrayBuffer()).byteLength, 28, 'just the BGZF end-of-file block');
});

test('standard input is empty and is not a terminal', async () => {
  const worker = createWorker();
  const result = await worker.call(request('bcftools', '1.25', 'bcftools', ['index']));
  assert.match(result.stderr, /must specify an output path for index file when reading VCF\/BCF from stdin/);
});

test('exit codes are reported the way a shell sees them (0-255)', async () => {
  const worker = createWorker();
  const result = await worker.call(request('bcftools', '1.25', 'bcftools', ['convert']));
  assert.equal(result.exitCode, 255, 'bcftools exits with -1 here');
  const old = await worker.call(request('bedtools', '2.31.0', 'bedtools', ['nosuch']));
  assert.equal(old.exitCode, 1, 'older Emscripten glue reports the status through Module.quit');
});

test('the SIMD build runs when WebAssembly SIMD is available, unless simd is false', async () => {
  const worker = createWorker();
  const simd = await worker.call(request('minimap2', '2.31', 'minimap2', ['--version']));
  assert.equal(simd.program, 'minimap2-simd');
  assert.equal(simd.stdout, '2.31-r1302\n');
  const plain = await worker.call(request('minimap2', '2.31', 'minimap2', ['--version'], [], {simd: false}));
  assert.equal(plain.program, 'minimap2');
  assert.equal(plain.stdout, simd.stdout);
});

test('the Go engine (seqkit) runs through the shim, with its large module compiled once', async () => {
  const requests = [];
  const worker = createWorker({requests});
  const first = await worker.call(request('seqkit', '2.14.0', 'seqkit', ['stats', '-T', '/in/cds.fa'], [fixture('cds.fa')]));
  assert.equal(first.exitCode, 0, first.stderr);
  assert.match(first.stdout, /^file\tformat\ttype\tnum_seqs\tsum_len\tmin_len\tavg_len\tmax_len\n\/in\/cds\.fa\tFASTA\tDNA\t3\t/);
  await worker.call(request('seqkit', '2.14.0', 'seqkit', ['version']));
  assert.equal(requests.filter(url => url.endsWith('/seqkit.wasm')).length, 1);
});

test('requests sent together are answered in order, each with its own id', async () => {
  const worker = createWorker();
  const a = samtools(['--version']);
  const b = samtools(['view', '-c', '/in/aln.sam'], [fixture('aln.sam')]);
  const [ra, rb] = await Promise.all([worker.call(a), worker.call(b)]);
  assert.equal(ra.id, a.id);
  assert.equal(rb.stdout, '1132\n');
  const finals = worker.messages.filter(m => m.type !== 'progress').map(m => m.id);
  assert.deepEqual(finals, [a.id, b.id]);
});

// A fake engine: a tiny Emscripten-like module with an in-memory file system, so that the runner's
// handling of aborts, traps, exit statuses and outputs can be checked directly.
const FAKE_GLUE = `
var Module = function (opts) {
  return new Promise(function (resolve) {
    var imports = {env: {fd_fdstat_get: function () { return 0; }}};
    imports.wasi_snapshot_preview1 = imports.env;
    opts.instantiateWasm(imports, function () { resolve(make(opts)); });
  });
};
function make(opts) {
  var DIR = 16384, FILE = 32768, LINK = 40960;
  var nodes = new Map([['/', DIR], ['/dev', DIR]]), data = new Map(), devices = new Map(), names = new Map();
  var streams = [{fd: 0}, {fd: 1, node: {}}, {fd: 2, node: {}}];
  function ErrnoError(errno) { this.errno = errno; }
  var FS = {
    ErrnoError: ErrnoError, streams: streams,
    mkdir: function (p) { nodes.set(p, DIR); },
    mount: function () {},
    symlink: function (target, p) { nodes.set(p, LINK); },
    chdir: function () {},
    makedev: function (ma, mi) { return ma * 256 + mi; },
    registerDevice: function (dev, ops) { devices.set(dev, ops); },
    mkdev: function (p, mode, dev) { names.set(p, dev); },
    close: function (s) { streams[s.fd] = null; },
    open: function (p) {
      var fd = streams.indexOf(null); if (fd < 0) fd = streams.length;
      var s = {fd: fd, node: {rdev: names.get(p)}, stream_ops: devices.get(names.get(p))};
      s.stream_ops.open(s); streams[fd] = s; return s;
    },
    readdir: function (dir) {
      var out = ['.', '..'];
      nodes.forEach(function (kind, p) {
        if (p.indexOf(dir + '/') === 0 && p.slice(dir.length + 1).indexOf('/') < 0) out.push(p.slice(dir.length + 1));
      });
      return out;
    },
    lstat: function (p) { return {mode: nodes.get(p), size: (data.get(p) || []).length}; },
    isDir: function (m) { return m === DIR; }, isFile: function (m) { return m === FILE; },
    readFile: function (p) { return data.get(p).slice(); }
  };
  function write(fd, s) {
    var bytes = new TextEncoder().encode(s), st = streams[fd];
    st.stream_ops.write(st, new Int8Array(bytes.buffer), 0, bytes.length);
  }
  function file(p, s) { nodes.set(p, FILE); data.set(p, new TextEncoder().encode(s)); }
  return {FS: FS, WORKERFS: {}, callMain: function (args) {
    var op = args[0];
    if (op === 'out') { write(1, args[1]); write(2, args[2] || ''); return Number(args[3] || 0); }
    if (op === 'files') { nodes.set('/out/sub', DIR); file('/out/b.txt', 'bbb'); file('/out/sub/a.txt', 'a'); return 0; }
    if (op === 'return') return Number(args[1]);
    if (op === 'quit') { try { opts.quit(Number(args[1]), {name: 'ExitStatus', status: Number(args[1])}); } catch (e) {} return undefined; }
    if (op === 'abort') { opts.onAbort(args[1]); throw new WebAssembly.RuntimeError('Aborted(' + args[1] + ')'); }
    if (op === 'trap') throw new WebAssembly.RuntimeError('unreachable');
    if (op === 'range') throw new RangeError(args[1]);
    throw new Error('unknown fake op');
  }};
}`;
const EMPTY_WASM = new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]);

function fakeWorker() {
  const sha = bytes => createHash('sha256').update(bytes).digest('hex');
  const glue = Buffer.from(FAKE_GLUE);
  const manifest = structuredClone(engines);
  manifest.engines.push({tool: 'fake', version: '1.0', programs: {fake: {loader: 'emscripten', js: 'fake.js', wasm: 'fake.wasm'}},
    files: {'fake.js': {sha256: sha(glue), bytes: glue.length}, 'fake.wasm': {sha256: sha(EMPTY_WASM), bytes: EMPTY_WASM.length}}});
  return createWorker({files: {'/engines/engines.json': JSON.stringify(manifest), '/engines/fake/1.0/fake.js': glue, '/engines/fake/1.0/fake.wasm': EMPTY_WASM}});
}
const fake = (args, extra) => request('fake', '1.0', 'fake', args, [], extra);

test('aborts, traps and allocation failures become clear error codes, with output so far', async () => {
  const worker = fakeWorker();
  const expectations = [
    [['abort', 'OOM'], 'out-of-memory'],
    [['abort', 'Cannot enlarge memory arrays'], 'out-of-memory'],
    [['abort', 'Assertion failed: x'], 'aborted'],
    [['trap'], 'crashed'],
    [['range', 'Array buffer allocation failed'], 'out-of-memory'],
    [['range', 'Maximum call stack size exceeded'], 'crashed'],
  ];
  for (const [args, code] of expectations) {
    const result = await worker.call(fake(args));
    assert.equal(result.type, 'error', args.join(' '));
    assert.equal(result.code, code, args.join(' '));
    assert.equal(typeof result.error, 'string');
    assert.equal(result.files, undefined);
  }
});

test('exit statuses: returned, through Module.quit, and wrapped to 0-255', async () => {
  const worker = fakeWorker();
  for (const [args, code] of [[['return', '7'], 7], [['return', '-1'], 255], [['return', '300'], 44], [['quit', '3'], 3]]) {
    const result = await worker.call(fake(args));
    assert.equal(result.type, 'done');
    assert.equal(result.exitCode, code, args.join(' '));
  }
});

test('output files come back in path order, from subfolders too, and links are skipped', async () => {
  const worker = fakeWorker();
  const result = await worker.call({...fake(['files']), inputs: [{name: 'input.txt', data: new SyncBlob('x')}]});
  assert.deepEqual(result.files.map(f => [f.name, f.bytes]), [['b.txt', 3], ['sub/a.txt', 1]]);
  assert.equal(await text(result.files[1].blob), 'a');
});

test('a failing run that reports running out of memory is flagged', async () => {
  const worker = fakeWorker();
  const oom = await worker.call(fake(['out', '', 'samtools: Out of memory\n', '1']));
  assert.equal(oom.type, 'done');
  assert.equal(oom.outOfMemory, true);
  const fine = await worker.call(fake(['out', 'all good\n', 'note: out of memory checks passed\n', '0']));
  assert.equal(fine.outOfMemory, false);
  assert.equal(fine.stdout, 'all good\n');
});

test('engines cannot fetch, import scripts or compile code on their own', async () => {
  const worker = createWorker();
  const {context} = worker;
  await worker.call(samtools(['--version']));
  await assert.rejects(context.fetch('https://example.org/'), /may not fetch/);
  assert.throws(() => context.importScripts('/engines/samtools/1.25/samtools.js'), /may not import/);
  const wasm = worker.evaluate('WebAssembly');
  await assert.rejects(wasm.compileStreaming(Promise.resolve(new Response(EMPTY_WASM))), /may not compile/);
  await assert.rejects(wasm.instantiateStreaming(Promise.resolve(new Response(EMPTY_WASM))), /may not fetch WebAssembly/);
  assert.throws(() => new context.XMLHttpRequest(), /may not use XMLHttpRequest/);
});
