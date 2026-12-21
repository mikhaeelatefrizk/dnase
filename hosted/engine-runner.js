// DNAse engine runner: a classic dedicated worker that runs the command-line tools listed in
// engines/engines.json (WebAssembly builds from biowasm) on files the visitor chose. Files are
// read where they are and never leave the device. Start it from a page on this origin with
//   const worker = new Worker('./engine-runner.js');
// To cancel a run, terminate the worker and start a new one.
//
// Request (page -> worker), one at a time per worker; later requests wait their turn:
//   {id, tool, version, program, args: string[], inputs: [{name, data: File|Blob}],
//    limits: {stdoutBytes, stderrBytes, outputBytes}, simd?: boolean}
//   - tool, version and program must be listed in engines/engines.json. Nothing else is loaded.
//     A program with a SIMD build (minimap2 -> minimap2-simd) runs that build when the browser
//     supports WebAssembly SIMD, unless simd is false.
//   - Each input appears read-only at /in/<name>, read on demand (not copied into memory).
//     Names may not contain "/" or "\" and may not be "." or "..".
//   - The tool runs in /out, a writable folder in memory. Write results there. /out starts with a
//     link <name> -> /in/<name> for every input, so a tool that writes next to its input (tabix,
//     samtools faidx or index without -o) can be given the bare name. Links are not returned.
//   - Standard input is empty. Standard output is captured as bytes; to the tool it is not a
//     terminal. C programs flush it line by line (the runtime never runs exit handlers), so a
//     last line without a newline can be lost: write such output to a file instead.
//   - limits are byte caps (defaults 16 MiB, 1 MiB, 512 MiB). Output beyond a cap is dropped and
//     flagged in truncated; output files that would pass outputBytes are left out and listed.
// Responses (worker -> page), all carrying the request id:
//   {id, type: 'progress', stage: 'loading'|'running'|'collecting', program, loadedBytes, totalBytes}
//   {id, type: 'done', program, exitCode, stdout, stderr, stdoutBlob,
//    truncated: {stdout, stderr, files}, files: [{name, blob, bytes}], omittedFiles: [{name, bytes}],
//    outOfMemory, ms, loadMs, runMs}
//     exitCode is the tool's status as a shell reports it (0-255); non-zero means the tool reported
//     a failure. stdout and stderr are UTF-8 text; stdoutBlob holds the exact stdout bytes. files
//     are every regular file under /out after the run (name is the path inside /out), in path order.
//   {id, type: 'error', code, error, program, exitCode, stdout, stderr, stdoutBlob, truncated, ms}
//     code is one of: invalid-request, not-allowed, load-failed, blocked (the browser's security
//     policy refused the engine), out-of-memory, aborted, crashed, internal. error is a sentence
//     for people. No files are returned after an error.
//
// Hosting: the worker script and engines/ need, when served with a Content-Security-Policy, exactly
//   default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'self'
// ('wasm-unsafe-eval' to compile the engines, script-src 'self' for importScripts, connect-src 'self'
// for fetching engines.json, .wasm and .data). The page itself needs worker-src 'self' only.
//
// Each run gets a fresh WebAssembly instance and file system, so nothing carries over between runs
// except the compiled code, which is compiled once per worker and checked against the SHA-256 in
// engines.json before use. The engines may not fetch, import or compile anything themselves.
'use strict';
(function (scope) {
  const DEFAULT_LIMITS = {stdoutBytes: 16 * 1024 * 1024, stderrBytes: 1024 * 1024, outputBytes: 512 * 1024 * 1024};
  const MAX_ARGS = 4096;
  const MAX_ARG_CHARS = 65536;
  const MAX_INPUTS = 1024;
  const SIMD_TEST = new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 123, 3, 2, 1, 0, 10, 10, 1, 8, 0, 65, 0, 253, 15, 253, 98, 11]);
  const OOM = /\bOOM\b|out of memory|Cannot enlarge memory|could not allocate memory|Array buffer allocation failed|Maximum memory size exceeded|bad_alloc|allocation failed/i;
  const OOM_STDERR = /\bout of memory\b|cannot allocate memory|std::bad_alloc/i;
  const START_TIMEOUT_MS = 120000;
  const encoder = new TextEncoder();

  const nativeFetch = scope.fetch.bind(scope);
  const nativeImportScripts = scope.importScripts.bind(scope);
  const runnerUrl = String(scope.location.href);
  const enginesUrl = new URL('engines/engines.json', runnerUrl).href;

  let manifestPromise = null;
  let simdSupported = null;
  // Loaded once per worker, each by URL: glue scripts become module factories, .wasm files compiled
  // modules, .data packages checked bytes. A failed load is forgotten so that a later run retries.
  const factories = new Map();       // url -> Promise<Emscripten module factory>
  const compiled = new Map();        // url -> Promise<WebAssembly.Module>
  const packages = new Map();        // url -> Promise<Uint8Array>
  const tagged = new WeakMap();      // placeholder Response -> compiled module, for the Go shim

  // The engines' own loaders must not reach the network or load code: everything they need is
  // handed to them below. Requests they make anyway fail instead of fetching something unchecked.
  const refuse = what => { throw new TypeError(`DNAse engines may not ${what}`); };
  scope.fetch = function (input) {
    const url = new URL(typeof input === 'string' || input instanceof URL ? String(input) : input.url, runnerUrl).href;
    const module = compiled.get(url);
    if (!module) return Promise.reject(new TypeError(`DNAse engines may not fetch ${url}`));
    const placeholder = new Response(null, {headers: {'content-type': 'application/wasm'}});
    tagged.set(placeholder, module);
    return Promise.resolve(placeholder);
  };
  WebAssembly.compileStreaming = async function (source) {
    const response = await source;
    const module = tagged.get(response);
    if (!module) refuse('compile code that is not listed in engines.json');
    return module;
  };
  WebAssembly.instantiateStreaming = async function () { refuse('fetch WebAssembly code'); };
  scope.importScripts = function () { refuse('import scripts'); };
  scope.XMLHttpRequest = function XMLHttpRequest() { refuse('use XMLHttpRequest'); };

  const post = message => scope.postMessage(message);

  class RunnerError extends Error {
    constructor(code, message) { super(message); this.code = code; }
  }

  function supportsSimd() {
    if (simdSupported === null) {
      try { simdSupported = WebAssembly.validate(SIMD_TEST); } catch { simdSupported = false; }
    }
    return simdSupported;
  }

  async function loadManifest() {
    manifestPromise ??= (async () => {
      const response = await nativeFetch(enginesUrl, {cache: 'no-cache', credentials: 'same-origin'});
      if (!response.ok) throw new RunnerError('load-failed', `Could not read the engine list (HTTP ${response.status}).`);
      const manifest = await response.json();
      if (manifest?.format !== 1 || !Array.isArray(manifest.engines)) throw new RunnerError('load-failed', 'The engine list has an unknown format.');
      return manifest;
    })();
    try {
      return await manifestPromise;
    } catch (error) {
      manifestPromise = null;
      throw error;
    }
  }

  function hex(buffer) {
    return Array.from(new Uint8Array(buffer), b => b.toString(16).padStart(2, '0')).join('');
  }

  const engineUrl = (engine, name) => new URL(`engines/${engine.tool}/${engine.version}/${name}`, runnerUrl).href;

  // Fetch one engine file and check its size and SHA-256 against engines.json.
  async function verifiedFetch(engine, name) {
    const record = engine.files?.[name];
    if (!record || !/^[0-9a-f]{64}$/.test(record.sha256)) throw new RunnerError('not-allowed', `${name} is not listed for ${engine.tool} ${engine.version}.`);
    const response = await nativeFetch(engineUrl(engine, name), {credentials: 'same-origin'});
    if (!response.ok) throw new RunnerError('load-failed', `Could not download ${name} (HTTP ${response.status}).`);
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.length !== record.bytes || hex(await crypto.subtle.digest('SHA-256', bytes)) !== record.sha256) {
      throw new RunnerError('load-failed', `${name} does not match engines.json; it may be damaged or out of date.`);
    }
    return bytes;
  }

  function once(cache, url, load) {
    if (!cache.has(url)) {
      const job = load();
      cache.set(url, job);
      job.catch(() => cache.delete(url));
    }
    return cache.get(url);
  }

  // The glue is checked, then imported from the same URL (the browser serves it from its cache).
  const loadGlue = (engine, name) => once(factories, engineUrl(engine, name), async () => {
    await verifiedFetch(engine, name);
    scope.Module = undefined;
    nativeImportScripts(engineUrl(engine, name));
    const factory = scope.Module;
    scope.Module = undefined;
    if (typeof factory !== 'function') throw new RunnerError('load-failed', `${name} did not define an engine.`);
    return factory;
  });
  const loadModule = (engine, name) => once(compiled, engineUrl(engine, name), async () => WebAssembly.compile(await verifiedFetch(engine, name)));
  const loadData = (engine, name) => once(packages, engineUrl(engine, name), () => verifiedFetch(engine, name));

  function resolveProgram(manifest, request) {
    const engine = manifest.engines.find(e => e.tool === request.tool && e.version === request.version);
    if (!engine) throw new RunnerError('not-allowed', `${request.tool} ${request.version} is not an available engine.`);
    const programs = engine.programs || {};
    if (!Object.hasOwn(programs, request.program)) throw new RunnerError('not-allowed', `${request.program} is not part of ${request.tool} ${request.version}.`);
    let program = request.program;
    const simdBuild = engine.simd?.[program];
    if (simdBuild && request.simd !== false && supportsSimd()) program = simdBuild;
    if (Object.values(engine.simd || {}).includes(program) && !supportsSimd()) {
      throw new RunnerError('not-allowed', `${program} needs WebAssembly SIMD, which this browser does not support.`);
    }
    // The name the tool sees as argv[0]: the base program, so that a SIMD build reports
    // itself the same way as the plain build and the native tool.
    const base = Object.keys(engine.simd || {}).find(key => engine.simd[key] === program) || program;
    return {engine, program, base, info: programs[program]};
  }

  function validateRequest(request) {
    if (!request || typeof request !== 'object') throw new RunnerError('invalid-request', 'A request must be an object.');
    for (const key of ['tool', 'version', 'program']) {
      if (typeof request[key] !== 'string' || !request[key]) throw new RunnerError('invalid-request', `${key} must be a non-empty string.`);
    }
    if (!Array.isArray(request.args) || request.args.length > MAX_ARGS) throw new RunnerError('invalid-request', `args must be an array of at most ${MAX_ARGS} strings.`);
    for (const arg of request.args) {
      if (typeof arg !== 'string' || arg.length > MAX_ARG_CHARS || arg.includes('\0')) throw new RunnerError('invalid-request', 'Each argument must be a string without NUL characters.');
    }
    const inputs = request.inputs ?? [];
    if (!Array.isArray(inputs) || inputs.length > MAX_INPUTS) throw new RunnerError('invalid-request', `inputs must be an array of at most ${MAX_INPUTS} files.`);
    const names = new Set();
    for (const input of inputs) {
      const name = input?.name;
      if (typeof name !== 'string' || !name || name.length > 255 || /[\/\\\0]/.test(name) || name === '.' || name === '..') {
        throw new RunnerError('invalid-request', 'Each input needs a plain file name without slashes.');
      }
      if (names.has(name)) throw new RunnerError('invalid-request', `Two inputs are called ${name}.`);
      names.add(name);
      if (!(input.data instanceof Blob)) throw new RunnerError('invalid-request', `Input ${name} must be a File or Blob.`);
    }
    const limits = {...DEFAULT_LIMITS};
    for (const [key, value] of Object.entries(request.limits ?? {})) {
      if (!(key in DEFAULT_LIMITS)) continue;
      if (!Number.isSafeInteger(value) || value < 0) throw new RunnerError('invalid-request', `limits.${key} must be a whole number of bytes.`);
      limits[key] = value;
    }
    return {inputs, limits};
  }

  // Collects bytes up to a cap. Bytes past the cap are counted but dropped.
  function byteSink(cap) {
    const chunks = [];
    let kept = 0;
    let seen = 0;
    return {
      write(view) {
        seen += view.length;
        if (kept < cap) {
          const part = view.subarray(0, Math.min(view.length, cap - kept));
          chunks.push(part.slice());
          kept += part.length;
        }
      },
      text(line) { this.write(encoder.encode(line)); },
      get truncated() { return seen > kept; },
      bytes() {
        const out = new Uint8Array(kept);
        let at = 0;
        for (const chunk of chunks) { out.set(chunk, at); at += chunk.length; }
        return out;
      },
    };
  }

  // A character device that hands every byte written to it to a sink. With asTerminal, the C
  // library line-buffers it (so text reaches the sink even though the runtime never calls exit
  // handlers), and fd_fdstat_get below still reports a regular file so isatty() is false, as with
  // a native redirect to a file.
  function captureDevice(FS, path, major, sink, asTerminal) {
    const dev = FS.makedev(major, 0);
    FS.registerDevice(dev, {
      open(stream) { stream.seekable = false; if (asTerminal) stream.tty = {ops: {}}; },
      close() {},
      fsync() {},
      read() { throw new FS.ErrnoError(28); },
      write(stream, buffer, offset, length) {
        sink.write(new Uint8Array(buffer.buffer, buffer.byteOffset + offset, length));
        return length;
      },
    });
    FS.mkdev(path, 0o666, dev);
    return dev;
  }

  function listOutputs(FS, dir, prefix, found) {
    for (const name of FS.readdir(dir).filter(n => n !== '.' && n !== '..').sort()) {
      const path = `${dir}/${name}`;
      const rel = prefix ? `${prefix}/${name}` : name;
      const stat = FS.lstat(path);
      if (FS.isDir(stat.mode)) listOutputs(FS, path, rel, found);
      else if (FS.isFile(stat.mode)) found.push({path, name: rel, bytes: stat.size});
    }
    return found;
  }

  function errorCode(error, abortReason) {
    const text = `${abortReason || ''} ${error?.message || error || ''}`;
    if (OOM.test(text)) return 'out-of-memory';
    if (/Maximum call stack size exceeded/i.test(text)) return 'crashed';
    if (abortReason !== null || /^Aborted\(|abort\(/.test(error?.message || '')) return 'aborted';
    if (error instanceof WebAssembly.RuntimeError) return 'crashed';
    return 'internal';
  }

  // Failures while fetching, checking, compiling or starting an engine.
  function loadFailure(error, program) {
    if (error instanceof RunnerError) return error;
    const text = String(error?.message || error);
    if (OOM.test(text)) return new RunnerError('out-of-memory', MESSAGES['out-of-memory']);
    if (/Content.Security.Policy|\bCSP\b|unsafe-eval/i.test(text)) {
      return new RunnerError('blocked', `This browser's security policy blocked ${program}: ${text}`);
    }
    return new RunnerError('load-failed', `Could not load ${program}: ${text}`);
  }

  const MESSAGES = {
    'out-of-memory': 'The tool ran out of memory. The browser could not give it more; try a smaller file or another browser.',
    aborted: 'The tool stopped itself because of an internal error.',
    crashed: 'The tool crashed.',
    internal: 'The engine runner failed unexpectedly.',
  };

  async function run(request) {
    const started = performance.now();
    const {inputs, limits} = validateRequest(request);
    let manifest;
    try {
      manifest = await loadManifest();
    } catch (error) {
      throw loadFailure(error, request.program);
    }
    const {engine, program, base, info} = resolveProgram(manifest, request);
    if (!info || info.js !== `${program}.js` || info.wasm !== `${program}.wasm` || !['emscripten', 'go-wasip1'].includes(info.loader)) {
      throw new RunnerError('not-allowed', `${program} is not described correctly in engines.json.`);
    }

    // Load (once per worker): glue script, compiled WebAssembly, data package.
    const names = [info.js, info.wasm, ...(info.data ? [info.data] : [])];
    const totalBytes = names.reduce((n, name) => n + (engine.files?.[name]?.bytes || 0), 0);
    let loadedBytes = 0;
    const loaded = name => value => {
      loadedBytes += engine.files?.[name]?.bytes || 0;
      post({id: request.id, type: 'progress', stage: 'loading', program, loadedBytes, totalBytes});
      return value;
    };
    post({id: request.id, type: 'progress', stage: 'loading', program, loadedBytes, totalBytes});
    let factory, module, data;
    try {
      [factory, module, data] = await Promise.all([
        loadGlue(engine, info.js).then(loaded(info.js)),
        loadModule(engine, info.wasm).then(loaded(info.wasm)),
        info.data ? loadData(engine, info.data).then(loaded(info.data)) : null,
      ]);
    } catch (error) {
      throw loadFailure(error, program);
    }
    const dataUrl = info.data ? engineUrl(engine, info.data) : null;
    const loadMs = performance.now() - started;

    // A fresh instance and file system for this run only.
    const stdout = byteSink(limits.stdoutBytes);
    const stderr = byteSink(limits.stderrBytes);
    let abortReason = null;
    let quitStatus = null;
    let instanceFailed;
    const failure = new Promise((_, reject) => { instanceFailed = reject; });
    let memory = null;
    let FS = null;
    let stdoutDevice = null;
    const baseUrl = new URL(`engines/${engine.tool}/${engine.version}/`, runnerUrl).href;
    const options = {
      thisProgram: base,
      noInitialRun: true,
      locateFile: path => new URL(path, baseUrl).href,
      print: line => stdout.text(`${line}\n`),
      printErr: line => stderr.text(`${line}\n`),
      stdin: () => null,
      onAbort: reason => { abortReason = String(reason); },
      quit: (status, toThrow) => {
        quitStatus = toThrow && toThrow.name === 'ExitStatus' ? toThrow.status : status;
        throw toThrow;
      },
      getPreloadedPackage: (name, size) => {
        if (!data || name !== dataUrl || size !== data.length) return null;
        return new Uint8Array(data).buffer;
      },
    };
    if (info.loader === 'emscripten') {
      options.instantiateWasm = (imports, receiveInstance) => {
        // Report a regular file, not a terminal, for the captured standard output.
        const env = imports.wasi_snapshot_preview1 || imports.env;
        const original = env?.fd_fdstat_get;
        const patched = original ? {
          ...env,
          fd_fdstat_get(fd, pbuf) {
            const result = original(fd, pbuf);
            const stream = FS?.streams?.[fd];
            if (result === 0 && stream && stdoutDevice !== null && stream.node?.rdev === stdoutDevice) {
              new Uint8Array(memory.buffer)[pbuf] = 4;
            }
            return result;
          },
        } : env;
        const wasmImports = {...imports};
        if (imports.wasi_snapshot_preview1) wasmImports.wasi_snapshot_preview1 = patched;
        if (imports.env === imports.wasi_snapshot_preview1 || !imports.wasi_snapshot_preview1) wasmImports.env = patched;
        WebAssembly.instantiate(module, wasmImports).then(instance => {
          memory = instance.exports.memory;
          receiveInstance(instance, module);
        }, instanceFailed);
        return {};
      };
    }
    let mod;
    const timer = setTimeout(() => instanceFailed(new RunnerError('load-failed', `${program} did not start within ${START_TIMEOUT_MS / 1000} seconds.`)), START_TIMEOUT_MS);
    try {
      mod = await Promise.race([factory(options), failure]);
    } catch (error) {
      throw loadFailure(error, program);
    } finally {
      clearTimeout(timer);
    }
    FS = mod.FS;

    FS.mkdir('/in');
    FS.mount(mod.WORKERFS, {blobs: inputs.map(input => ({name: input.name, data: input.data}))}, '/in');
    FS.mkdir('/out');
    for (const input of inputs) FS.symlink(`/in/${input.name}`, `/out/${input.name}`);
    FS.chdir('/out');
    stdoutDevice = captureDevice(FS, '/dev/dnase-stdout', 250, stdout, true);
    captureDevice(FS, '/dev/dnase-stderr', 251, stderr, false);
    FS.close(FS.streams[1]);
    FS.close(FS.streams[2]);
    if (FS.open('/dev/dnase-stdout', 1).fd !== 1 || FS.open('/dev/dnase-stderr', 1).fd !== 2) {
      throw new RunnerError('internal', 'Could not attach the output streams.');
    }

    post({id: request.id, type: 'progress', stage: 'running', program, loadedBytes, totalBytes});
    const runStarted = performance.now();
    let exitCode = null;
    let failed = false;
    let thrown;
    try {
      const result = mod.callMain([...request.args]);
      exitCode = typeof result === 'number' ? result : quitStatus ?? 0;
    } catch (error) {
      if (error && error.name === 'ExitStatus') exitCode = error.status;
      else { failed = true; thrown = error; }
    }
    if (typeof exitCode === 'number') exitCode = ((exitCode % 256) + 256) % 256;
    const runMs = performance.now() - runStarted;
    const stdoutBytes = stdout.bytes();
    const text = bytes => new TextDecoder().decode(bytes);
    const common = {
      id: request.id, program, exitCode,
      stdout: text(stdoutBytes), stderr: text(stderr.bytes()), stdoutBlob: new Blob([stdoutBytes]),
      truncated: {stdout: stdout.truncated, stderr: stderr.truncated, files: false},
    };
    if (failed) {
      const code = errorCode(thrown, abortReason);
      return {...common, type: 'error', code, error: MESSAGES[code] + (code === 'internal' ? ` (${thrown?.message || thrown})` : ''), ms: performance.now() - started};
    }

    post({id: request.id, type: 'progress', stage: 'collecting', program, loadedBytes, totalBytes});
    const files = [];
    const omittedFiles = [];
    let budget = limits.outputBytes;
    for (const file of listOutputs(FS, '/out', '', [])) {
      if (file.bytes > budget) { omittedFiles.push({name: file.name, bytes: file.bytes}); continue; }
      budget -= file.bytes;
      files.push({name: file.name, blob: new Blob([FS.readFile(file.path)]), bytes: file.bytes});
    }
    common.truncated.files = omittedFiles.length > 0;
    return {
      ...common, type: 'done', files, omittedFiles,
      outOfMemory: exitCode !== 0 && OOM_STDERR.test(common.stderr),
      ms: performance.now() - started, loadMs, runMs,
    };
  }

  let queue = Promise.resolve();
  scope.addEventListener('message', event => {
    const request = event.data;
    const id = request && typeof request === 'object' ? request.id : undefined;
    queue = queue.then(async () => {
      const started = performance.now();
      try {
        const result = await run(request);
        post(result);
      } catch (error) {
        const code = error instanceof RunnerError ? error.code : errorCode(error, null);
        const message = error instanceof RunnerError ? error.message : `${MESSAGES[code] || MESSAGES.internal} (${error?.message || error})`;
        post({id, type: 'error', code, error: message, program: request?.program, exitCode: null,
          stdout: '', stderr: '', stdoutBlob: new Blob([]), truncated: {stdout: false, stderr: false, files: false},
          ms: performance.now() - started});
      }
    });
  });
})(self);
