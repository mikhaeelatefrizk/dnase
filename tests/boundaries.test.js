import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {indexFasta,readRange,FASTA_LIMITS} from '../docs/core/fasta.js';
import {makeReport,History,packWorkspace,unpackWorkspace,validateRestore} from '../docs/core/workspace.js';

test('CRLF split across 1 MiB chunks, 128-byte identifier, and next record stay correctly indexed',async()=>{
  const name='r'.repeat(128), header=`>${name}\n`, aCount=FASTA_LIMITS.indexChunkBytes-header.length-1;
  const raw=header+'a'.repeat(aCount)+'\r\nC\n>test\nNN\n';const blob=new Blob([raw]);const idx=await indexFasta(blob);
  assert.equal(idx.sha256,createHash('sha256').update(raw).digest('hex'));assert.equal(idx.records[0].length,aCount+1);
  assert.equal(await readRange(blob,idx.records[0],aCount,aCount+1),'AC');assert.equal(idx.records[1].length,2);
  const h=new History([],idx.records);h.add({id:'end',recordId:name,start:aCount+1,end:aCount+1,label:'End'});
  const restored=await unpackWorkspace(await packWorkspace(blob,{filename:'boundary.fa',sha256:idx.sha256,annotations:h.items}));assert.deepEqual(validateRestore(restored,idx).items,h.items);
});
test('one byte beyond the ceiling fails before attempting to allocate or read it',async()=>{
  const forbidden=()=>{throw Error('must not read');};await assert.rejects(indexFasta({size:FASTA_LIMITS.maxBytes+1,slice:forbidden,arrayBuffer:forbidden}),/safe integer/);
});
test('exported percent is scaled to 0–100 and IUPAC counts survive export',async()=>{
  const idx=await indexFasta(new Blob(['>pct\nCCNNRY\n>undefined\nWS\n']));const rep=makeReport({filename:'pct.fa',...idx},[]);
  assert.equal(rep.records[0].gc.percent,100);assert.equal(rep.counts.gc.percent,100);assert.equal(rep.records[1].gc.percent,null);assert.equal(rep.records[0].symbolCounts.R,1);assert.equal(rep.records[1].symbolCounts.W,1);
});
