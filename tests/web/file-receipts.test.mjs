// Opaque byte streams and checksum metadata only. No external files or services.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {distURL} from './site.mjs';

const {decodeList, decodeListBytes, encodeList, listSession} = await import(new URL('file-list.js', distURL));
const checksum = bytes => createHash('sha256').update(bytes).digest('hex');
const digest = checksum(Buffer.from([0, 1, 255]));
const filename = 'cost-0.5-E+3 "size":1e-5000.txt';
const list = (size, version = '1') => '{"algorithm":"SHA-256","version":' + version +
  ',"createdUTC":"2026-01-01T00:00:00.000Z","entries":[{"digest":"' + digest +
  '","name":' + JSON.stringify(filename) + ',"size":' + size + '}]}';

test('reject size and version tokens before numeric conversion can round them into valid integers', () => {
  const malformed = [
    list('3.00000000000000001'), list('2.99999999999999999'), list('1e-5000'), list('-1e-5000'),
    list('3', '0.99999999999999999'), list('3', '1.00000000000000001'),
    list('-0'), list('3e0'), list('3.0'), list('9007199254740992'), list('3', '1e0'),
  ];
  const invalid = e => e.code === 'format' && e.detail === 'json';
  for (const text of malformed) {
    assert.throws(() => decodeList(text), invalid);
    assert.throws(() => decodeListBytes(Buffer.from(text)), invalid);
    assert.throws(() => decodeListBytes(Buffer.from('\ufeff' + text, 'utf16le')), invalid);
    const events = [];
    const receive = listSession(event => events.push(event));
    receive({data: {type: 'start', mode: 'check', bytes: Buffer.from(text)}});
    assert.deepEqual(events.map(e => [e.type, e.code]), [['error', 'format']]);
    assert.ok(!events[0].message.includes(filename));
  }
});

test('preserve zero, unknown and safe byte counts plus punctuation inside quoted filenames', () => {
  for (const size of [0, 3, 2 ** 33, Number.MAX_SAFE_INTEGER, null]) {
    const expected = [{digest, size, name: filename}];
    assert.deepEqual(decodeList(list(String(size))), expected);
    assert.deepEqual(decodeListBytes(Buffer.from(list(String(size)))), expected);
    assert.deepEqual(decodeList(encodeList(expected, true)), expected);
  }
});

let workerNumber = 0;
async function worker(t) {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'self');
  t.after(() => {
    if (original) Object.defineProperty(globalThis, 'self', original);
    else delete globalThis.self;
  });
  const events = [];
  const endpoint = globalThis.self = {postMessage(event) { events.push(event); }, close() {}};
  await import(new URL('byte-worker.js?receipt=' + ++workerNumber, distURL));
  return {events, send(data) { endpoint.onmessage({data}); }};
}

// The File doubles perform no I/O. Drain queued microtasks without wall-clock sleeps.
const flush = () => new Promise(resolve => setImmediate(resolve));

test('an unreadable empty file cannot receive a checksum or contaminate the next job', async t => {
  const {events, send} = await worker(t);
  for (const [id, name, reason] of [[1, 'NotReadableError', 'changed'], [2, 'NotFoundError', 'missing']]) {
    class Unreadable extends File {
      async arrayBuffer() { throw new DOMException('private filename', name); }
      slice() { return this; }
    }
    send({type: 'start', id, file: new Unreadable([], 'empty.bin')});
    await flush();
    const result = events.at(-1);
    assert.equal(result.id, id);
    assert.equal(result.type, 'error');
    assert.equal(result.reason, reason);
    assert.ok(!('digest' in result));
    assert.ok(!result.message.includes('private filename'));
  }
  send({type: 'start', id: 3, file: new File([], 'empty.bin')});
  await flush();
  assert.deepEqual(events.at(-1), {type: 'done', id: 3, total: 0, bytes: 0, digest: checksum(Buffer.alloc(0))});
  assert.equal(events.filter(e => e.type === 'done').length, 1);
});

test('empty input must read zero bytes and respect pause or cancellation while the read is pending', async t => {
  const {events, send} = await worker(t);
  let release;
  class Deferred extends File {
    arrayBuffer() { return new Promise(resolve => { release = resolve; }); }
    slice() { throw new Error('A zero-length slice cannot confirm that the file is readable'); }
  }
  function start(id) {
    release = null;
    send({type: 'start', id, file: new Deferred([], 'empty.bin')});
    assert.equal(typeof release, 'function');
  }
  start(1);
  release(new ArrayBuffer(1));
  await flush();
  assert.equal(events.at(-1).type, 'error');
  start(2);
  send({type: 'pause', id: 2});
  release(new ArrayBuffer(0));
  await flush();
  assert.equal(events.at(-1).type, 'paused');
  send({type: 'resume', id: 2});
  await flush();
  assert.equal(events.at(-1).type, 'done');
  start(3);
  send({type: 'cancel', id: 3});
  release(new ArrayBuffer(0));
  await flush();
  assert.deepEqual(events.filter(e => e.id === 3).map(e => e.type), ['cancelled']);
});

test('nonempty files still use bounded reads across a chunk boundary', async t => {
  const {events, send} = await worker(t);
  const chunk = 2 * 1024 * 1024;
  const data = Buffer.alloc(chunk + 3, 42);
  const reads = [];
  class Chunked extends File {
    arrayBuffer() { throw new Error('Do not read the whole file'); }
    slice(start, end) {
      reads.push([start, end]);
      return {arrayBuffer: async () => data.buffer.slice(data.byteOffset + start, data.byteOffset + end)};
    }
  }
  send({type: 'start', id: 1, file: new Chunked([data], 'opaque.bin')});
  await flush();
  assert.deepEqual(reads, [[0, chunk], [chunk, data.length]]);
  assert.equal(events.at(-1).digest, checksum(data));
});
