// Exercise only local storage contracts, file I/O, and browser-worker messaging.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {adaptiveSource} from '../hosted/browser-io.js';
import {encodeList, decodeList, compareList} from '../hosted/file-list.js';
import {makeDraft, readDraft, recoverNotes} from '../hosted/device-draft.js';
import {workerChannel} from '../hosted/worker-channel.js';

const hash = text => createHash('sha256').update(text).digest('hex');
test('File lists omit names by default and preserve duplicates', () => {
  const item = {name:'private.txt', digest:hash('hello'), size:5};
  const encoded = encodeList([item, item]);
  assert(!encoded.includes('private.txt'));
  assert.deepEqual(compareList([item], decodeList(encoded)), {matched:1, missing:1, extra:0});
  assert.deepEqual(decodeList(encodeList([item], true)), [item]);
});
test('Malformed hashes and tampered checksum lists are rejected', () => {
  assert.throws(() => decodeList('not-a-hash'));
  const good = encodeList([{digest:hash('test'), size:4}]);
  assert.throws(() => decodeList(good.replace('"size":4', '"size":3,"size":4')));
  assert.throws(() => decodeList('x'.repeat(32 * 1024 * 1024 + 1)), RangeError);
});
test('Browser reads are bounded, abortable and exact', async () => {
  const controller = new AbortController();
  const src = new Blob(['abcdef']);
  const reader = adaptiveSource(src, {signal:controller.signal});
  assert.equal(new TextDecoder().decode(await reader.slice(1,4).arrayBuffer()), 'bcd');
  await assert.rejects(reader.slice(0,7).arrayBuffer(), RangeError);
  controller.abort();
  await assert.rejects(reader.arrayBuffer(), {name:'AbortError'});
});
test('Missing bytes fail instead of silently truncating', async () => {
  const source = {size:5, slice:()=>new Blob(['oops'])};
  await assert.rejects(adaptiveSource(source).arrayBuffer(), /changed|completely/);
});
test('Draft contains no raw record names and cannot be attached to another file', () => {
  const index = {sha256:hash('file one'), records:[{id:'private-key-001',length:7}]};
  const items = [{id:'note1', recordId:index.records[0].id, start:2,end:4,label:'test'}];
  const json = makeDraft({index,items,current:0,example:false,label:'',range:[1,2]});
  assert(!json.includes(index.records[0].id));
  const entry = readDraft(json);
  assert.deepEqual(recoverNotes(entry,index),items);
  assert.throws(() => recoverNotes(entry,{...index,sha256:hash('file two')}), /does not match/);
});
test('Cancelling a pending read terminates its worker and rejects future requests', async () => {
  let stopped=false;
  const worker={terminate(){stopped=true;},addEventListener(){},postMessage(){}};
  const bridge=workerChannel(worker,()=>{},()=>{});
  const work=bridge.call('read',{});
  bridge.close();
  await assert.rejects(work,/cancelled/);
  await assert.rejects(bridge.call('read',{}),/cancelled/);
  assert(bridge.closed && stopped);
});
