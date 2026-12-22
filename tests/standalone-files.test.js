import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {indexFasta, FASTA_LIMITS} from '../docs/core/fasta.js';
import {makeReport, packWorkspace, unpackWorkspace, validateRestore} from '../docs/core/workspace.js';
import * as web from '../hosted/core/workspace.js';

const options = {filename:'inert.txt',sha256:'0'.repeat(64),annotations:[]};
test('10,026 entries preserve file order, a final note, and the legacy envelope across editions',async()=>{
  const total = 10026;
  const data = Array.from({length:total},(_,i)=>'>item'+(i+1)+'\nN\n').join('');
  const source = new Blob([data]);
  const index = await indexFasta(source);
  assert.equal(index.sha256,createHash('sha256').update(data).digest('hex'));
  const last = 'item'+total;
  const note = {id:'test',recordId:last,start:1,end:1,label:'Final row'};
  const packed = packWorkspace(source,{...options,sha256:index.sha256,annotations:[note]});
  const reopened = await unpackWorkspace(packed);
  assert.equal(await reopened.sourceBlob.text(),data);
  const restored = validateRestore(reopened,index);
  assert.deepEqual(restored.items,[note]);
  const report = makeReport({...options,...index},restored.items);
  assert.equal(report.records.length,total);
  assert.equal(report.records.at(-1).id,last);
  assert.equal(web.verifyReportIntegrity(report),'legacy-unchecked');
  const imported = await web.unpackWorkspace(packed);
  assert.equal(imported.metadataIntegrity,'legacy-unchecked');
  assert.equal(web.validateRestore(imported,index).items.at(-1).recordId,last);
  await assert.rejects(unpackWorkspace(web.packWorkspace(source,{...options,sha256:index.sha256})),/unsupported/);
});
test('an over-budget collection fails with an explicit reason and a byte offset',async()=>{
  const count = Math.ceil(FASTA_LIMITS.recordIndexBudget/2048);
  const data = Array.from({length:count},(_,i)=>'>i'+i+'\nN\n').join('');
  await assert.rejects(indexFasta(new Blob([data])), e =>
    /estimated record index exceeds 256 MiB/.test(e.message) && e.byteOffset>0 && data[e.byteOffset]==='>');
});
test('file sizes above 8 GiB are read in chunks, truncated slices are rejected',async()=>{
  for (const size of [2**33+1,2**40+113,Number.MAX_SAFE_INTEGER]) {
    const slices = [];
    const fake = {size, arrayBuffer:assert.fail, slice(a,b){slices.push([a,b]);return new Blob(['short']);}};
    await assert.rejects(indexFasta(fake),/short chunk/);
    assert.deepEqual(slices,[[0,1048576]]);
  }
  const standIn = size=>({size,arrayBuffer:assert.fail,slice:assert.fail});
  assert.throws(()=>packWorkspace(standIn(Number.MAX_SAFE_INTEGER),options),/exact byte offsets/);
  assert.throws(()=>packWorkspace(standIn(2**33+1),options),/assemble the full workspace/);
  const copy = packWorkspace(new Blob(['data']),options);
  for(let n=1;n<=3;n++) {
    let k=0;
    const bad={...standIn(copy.size),slice(a,b){return copy.slice(a,++k===n?b-1:b);}};
    await assert.rejects(unpackWorkspace(bad),/truncated/);
  }
});
