// File plumbing only. No multi-gigabyte allocation is needed on CI.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { distURL, siteText } from './site.mjs';

const F = await import(new URL('core/fasta.js', distURL));
const W = await import(new URL('core/workspace.js', distURL));
const options = {filename:'inert.fa', sha256:'0'.repeat(64), annotations:[]};
const GiB = 2 ** 30;

test('over 8 GiB, reading starts in bounded chunks and a short read is refused', async () => {
  for (const size of [8 * GiB + 1, 1024 * GiB + 113, Number.MAX_SAFE_INTEGER]) {
    const requests = [];
    const source = { size, arrayBuffer: assert.fail, slice(start, end) {
      requests.push([start, end]);
      return new Blob(['short']);
    }};
    await assert.rejects(F.indexFasta(source), /short chunk/);
    assert.deepEqual(requests, [[0, 1024 ** 2]]);
    const snapshot = await F.sourceSnapshot(source, {...options, size});
    assert.equal(snapshot.reason, 'unreadable');
    assert.equal(snapshot.match, false);
    assert.equal(W.readNotes(W.packNotes({...options, sourceBytes:size})).sourceBytes, size);
  }
  const ceiling = JSON.parse(siteText('release.json')).inputCeiling;
  assert.equal(ceiling.bytes, F.FASTA_LIMITS.maxBytes);
  assert.equal(ceiling.records, null);
  assert.equal(ceiling.recordIndexBudget, F.FASTA_LIMITS.recordIndexBudget);
  assert.equal(ceiling.recordIndexBudget, 256 * 1024 ** 2);
});

test('workspace parsing preserves a large source as a view without reading its contents', async () => {
  // The installed Node runtime cannot slice a native Blob beyond uint32 offsets.
  // Use a virtual source for parser boundaries. The separate browser test uses disk.
  const sourceBytes = 8 * GiB + 3;
  const metadata = Buffer.from(JSON.stringify({...options,version:'0.1.0',sourceBytes}));
  const header = Buffer.alloc(12);
  header.write('DNASEWS1');
  header.writeUInt32BE(metadata.length,8);
  const prefix = new Blob([header,metadata]);
  const views = [];
  function input(delta=0) {
    return {size:prefix.size+sourceBytes+delta,arrayBuffer:assert.fail,slice(a,b){
      if (a<prefix.size) return prefix.slice(a,b);
      views.push([a,b]);
      return {size:b-a,arrayBuffer:assert.fail};
    }};
  }
  const unpacked = await W.unpackWorkspace(input());
  assert.equal(unpacked.sourceBlob.size, sourceBytes);
  assert.equal(unpacked.metadataIntegrity,'legacy-unchecked');
  await assert.rejects(W.unpackWorkspace(input(-1)), /truncated/);
  await assert.rejects(W.unpackWorkspace(input(1)), /trailing bytes/);
  assert.deepEqual(views,[[prefix.size,prefix.size+sourceBytes]]);
});

test('reject inexact lengths, overflow, silent string conversion and short workspace slices', async () => {
  const standIn = size => ({size,arrayBuffer:assert.fail,slice:assert.fail});
  for (const size of [-1,0.5,2**53]) {
    await assert.rejects(F.indexFasta(standIn(size)), /safe integer/);
    assert.throws(()=>W.packWorkspace(standIn(size),options), /must be a Blob/);
    assert.throws(()=>W.packNotes({...options,sourceBytes:size}));
  }
  assert.throws(()=>W.packWorkspace(standIn(Number.MAX_SAFE_INTEGER),options), /exact byte offsets/);
  assert.throws(()=>W.packWorkspace(standIn(8 * GiB + 1),options), /assemble the full workspace/);
  const valid=W.packWorkspace(new Blob(['inert']),options);
  for (let n=1;n<=3;n++) {
    let calls=0;
    const short={...standIn(valid.size),slice(a,b){return valid.slice(a,++calls===n ? b-1 : b);}};
    await assert.rejects(W.unpackWorkspace(short), /truncated/);
  }
});

test('compact verification preserves complete block digests and rejects a changed byte', async () => {
  const data = Buffer.from('>A\nN\n' + ' '.repeat(1024 ** 2) + '\n>B\nN\n');
  const source = new Blob([data]);
  const {records,sha256} = await F.indexFasta(source);
  const digest = bytes => createHash('sha256').update(bytes).digest();
  assert.equal(sha256, digest(data).toString('hex'));
  assert.equal(records[0]._index.blocks,records[1]._index.blocks);
  assert.deepEqual(Buffer.from(records[0]._index.blocks[0]),Buffer.concat([digest(data.subarray(0,1024**2)),digest(data.subarray(1024**2))]));
  assert.equal(await F.readRange(source,records[1],1,1),'N');
  data[1024**2] = 9;
  await assert.rejects(F.readRange(new Blob([data]),records[1],1,1), /content differs/);
});

test('slow healthy reads refresh the watchdog even below 1 percent, short reads never do', async () => {
  const {adaptiveSource} = await import(new URL('browser-io.js', distURL));
  const file = new Blob([new Uint8Array(512 * 1024).fill(32)]);
  for (const type of ['open','snapshot']) {
    const events=[];
    let time=0, calls=0;
    const source = {size: 1024 * GiB, arrayBuffer:assert.fail, slice(a,b){
      time += 11000;
      return ++calls <= 2 ? file.slice(0,b-a) : new Blob([]);
    }};
    const handle = F.fastaSession(msg=>events.push(msg), (input,hooks) =>
      adaptiveSource(input,{...hooks, now:()=>time}));
    await handle({type,request:1,source,size:source.size,sha256:options.sha256});
    assert.equal(events.filter(e=>e.type==='activity').length,2);
    assert.ok(events.filter(e=>e.type==='progress').every(e=>e.percent===0));
    if (type==='snapshot') assert.equal(events.at(-1).result.reason,'unreadable');
    else assert.match(events.at(-1).message,/short|completely/);
  }
});

test('activity from the reader does not appear as progress or resolve an active request', async () => {
  const {workerChannel} = await import(new URL('worker-channel.js', distURL));
  const worker={postMessage(){},addEventListener(){},terminate(){}};
  const events=[];
  const channel=workerChannel(worker,()=>events.push('progress'),assert.fail);
  try {
    const job=channel.call('open',{});
    worker.onmessage({data:{type:'activity',request:1}});
    worker.onmessage({data:{type:'ready',request:1,result:'done'}});
    assert.equal(await job,'done');
    assert.deepEqual(events,[]);
  } finally {channel.close();}
});

test('large draft positions survive a second save and stale rows never restore', async () => {
  const {makeDraft, readDraft, recoverNotes} = await import(new URL('device-draft.js', distURL));
  let gets = 0;
  const records = Array.from({length: 12_345}, (_,i) => ({get id() { gets++; return 'ID'+i; }, length:1}));
  const index = {records, sha256:'1'.repeat(64)};
  const current = records.length - 1;
  const state = {index,items:[{id:'a',recordId:'ID'+current,start:1,end:1,label:'test'}],
    current, range:[1,1], label:'', example:false};
  const saved = readDraft(makeDraft(state));
  assert.equal(saved.current, current);
  assert.equal(saved.notes[0].row, current);
  assert.deepEqual(recoverNotes(saved, index), state.items);
  gets = 0;
  assert.deepEqual(readDraft(makeDraft({...state,label:'next'})).notes, saved.notes);
  assert.ok(gets < 10, 'a label edit should reuse the known row');
  const swapped = {records:[...records].reverse(), sha256:index.sha256};
  assert.equal(readDraft(makeDraft({...state,index:swapped})).notes[0].row, 0);
  assert.throws(() => recoverNotes(saved, {...index, records:records.slice(0,-1)}), /draft cannot be read/);
  assert.throws(() => recoverNotes({...saved, current:0}, {...index, records:records.slice(0,-1)}), /draft cannot be read/);
  assert.throws(() => recoverNotes(saved, {...index, sha256:'2'.repeat(64)}), /does not match/);
  for (const invalid of [-1, 0xffff_ffff, 0.5, null, '10000']) {
    assert.throws(() => readDraft(JSON.stringify({...saved,current:invalid})), /draft cannot be read/);
    assert.throws(() => readDraft(JSON.stringify({...saved,notes:[{...saved.notes[0],row:invalid}]})), /draft cannot be read/);
  }
});

test('the workbench retains distant records, detects a late duplicate and refuses a truncated import', async () => {
  const fixture = Array.from({length:10003}, (_,i) => '>label'+i+'\nN\n').join('');
  const index = await F.indexFasta(new Blob([fixture]));
  assert.equal(index.records.length,10003);
  assert.equal(index.sha256,createHash('sha256').update(fixture).digest('hex'));
  const note = {id:'m',recordId:'label10002',start:1,end:1,label:'review'};
  assert.equal(new W.History([note],index.records).items[0].recordId, note.recordId);
  assert.throws(() => new W.History([note],index.records.slice(0,-1)), /unknown/);
  await assert.rejects(F.indexFasta(new Blob([fixture,'>label1\nN\n'])), /Duplicate identifier/);
  await assert.rejects(F.indexFasta(new Blob([fixture,'>incomplete'])), /empty sequence/);
});
