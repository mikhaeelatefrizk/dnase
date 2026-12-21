// Test-only: run hosted/engine-runner.js in Node inside a vm context that behaves like a dedicated
// worker on http://dnase.test/. Files are served from a folder (default hosted/). Inputs must be
// SyncBlob objects, because FileReaderSync has to read them synchronously, as browsers do.
import {readFileSync, statSync} from 'node:fs';
import {join, normalize, resolve, sep} from 'node:path';
import {fileURLToPath} from 'node:url';
import {webcrypto} from 'node:crypto';
import vm from 'node:vm';

export const HOSTED = resolve(fileURLToPath(new URL('../../hosted', import.meta.url)));
export const ORIGIN = 'http://dnase.test';
const TYPES = {'.js': 'text/javascript', '.json': 'application/json', '.wasm': 'application/wasm', '.data': 'application/octet-stream'};

export class SyncBlob extends Blob {
  #bytes;
  constructor(bytes, options) {
    const view = typeof bytes === 'string' ? new TextEncoder().encode(bytes) : new Uint8Array(bytes);
    super([view], options);
    this.#bytes = view;
  }
  slice(start = 0, end = this.size) {
    const clamp = n => Math.max(0, Math.min(this.size, n < 0 ? this.size + n : n));
    return new SyncBlob(this.#bytes.subarray(clamp(start), Math.max(clamp(start), clamp(end))));
  }
  get syncBytes() { return this.#bytes; }
}

// Options: root (folder served at the origin), files (map of path -> bytes overriding or adding
// files), requests (array receiving every URL fetched or imported).
export function createWorker({root = HOSTED, files = {}, requests = [], navigatorLanguages = ['en-US']} = {}) {
  const messages = [];
  const waiters = [];
  const listeners = [];
  const readPath = url => {
    const parsed = new URL(url);
    if (parsed.origin !== ORIGIN) throw new TypeError(`Blocked cross-origin request to ${url}`);
    const path = decodeURIComponent(parsed.pathname);
    if (Object.hasOwn(files, path)) return files[path] === null ? null : Buffer.from(files[path]);
    const full = normalize(join(root, path));
    if (!full.startsWith(normalize(root) + sep)) return null;
    try { if (!statSync(full).isFile()) return null; } catch { return null; }
    return readFileSync(full);
  };
  const context = {
    console, URL, Blob, Response, Headers, TextEncoder, TextDecoder, performance,
    setTimeout, clearTimeout, queueMicrotask, structuredClone, crypto: webcrypto,
    navigator: {languages: navigatorLanguages},
    location: new URL(`${ORIGIN}/engine-runner.js`),
    WorkerGlobalScope: function WorkerGlobalScope() {},
    FileReaderSync: class FileReaderSync {
      readAsArrayBuffer(blob) {
        if (!(blob instanceof SyncBlob)) throw new TypeError('Test inputs must be SyncBlob');
        return blob.syncBytes.slice().buffer;
      }
    },
    addEventListener(type, listener) { if (type === 'message') listeners.push(listener); },
    postMessage(message) {
      messages.push(message);
      for (const waiter of waiters.splice(0)) waiter();
    },
    async fetch(input) {
      const url = String(input instanceof Request ? input.url : input);
      requests.push(url);
      const bytes = readPath(url);
      if (!bytes) return new Response('not found', {status: 404});
      const ext = url.slice(url.lastIndexOf('.'));
      return new Response(bytes, {status: 200, headers: {'content-type': TYPES[ext] || 'application/octet-stream'}});
    },
    importScripts(...urls) {
      for (const url of urls) {
        const absolute = new URL(url, `${ORIGIN}/engine-runner.js`).href;
        requests.push(absolute);
        const bytes = readPath(absolute);
        if (!bytes) throw new Error(`importScripts failed for ${absolute}`);
        vm.runInContext(bytes.toString('utf8'), context, {filename: absolute});
      }
    },
  };
  vm.createContext(context);
  vm.runInContext('globalThis.self = globalThis;', context);
  vm.runInContext(readFileSync(join(root, 'engine-runner.js'), 'utf8'), context, {filename: `${ORIGIN}/engine-runner.js`});

  const send = request => { for (const listener of listeners) listener({data: request}); };
  // Resolve with the final message (done or error) for this id, collecting progress on the way.
  // Messages are cloned, as postMessage would, which also moves them out of the vm's realm.
  async function call(request) {
    send(request);
    for (;;) {
      const final = messages.find(m => m.id === request.id && m.type !== 'progress');
      if (final) {
        return {...structuredClone(final), progress: structuredClone(messages.filter(m => m.id === request.id && m.type === 'progress'))};
      }
      await new Promise(resolveWait => waiters.push(resolveWait));
    }
  }
  const evaluate = code => vm.runInContext(code, context);
  return {context, messages, requests, send, call, evaluate};
}

export async function text(blob) {
  return Buffer.from(await blob.arrayBuffer()).toString('utf8');
}
