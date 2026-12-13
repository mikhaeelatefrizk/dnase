import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {indexFasta,readRange} from '../docs/core/fasta.js';
import {packWorkspace,unpackWorkspace,validateRestore,makeReport,VERSION} from '../docs/core/workspace.js';
const f = new URL('../docs/examples/atlas.fasta',import.meta.url);
const expected = JSON.parse(await readFile(new URL('../docs/examples/atlas.expected.json',import.meta.url),'utf8'));
const bytes = await readFile(f), blob = new Blob([bytes]);
test('shipped atlas: all independent Python reference counts and raw SHA-256 agree',async()=>{
 const index=await indexFasta(blob); assert.equal(index.sha256,expected.sha256); assert.equal(index.sha256,createHash('sha256').update(bytes).digest('hex'));
 assert.equal(index.records.length,expected.records.length);
 for(let i=0;i<index.records.length;i++) { const actual=index.records[i], e=expected.records[i]; for(const k of ['id','length','canonical','ambiguous'])assert.equal(actual[k],e[k]); assert.deepEqual({...actual.counts},e.counts); if(e.gcPercent===null)assert.equal(actual.gcPercent,null);else assert.ok(Math.abs(actual.gcPercent-e.gcPercent)<1e-10); }
 assert.equal(await readRange(blob,index.records[0],171,174),'NNRY');
 assert.equal(await readRange(blob,index.records[2],1,8),'ACGTNNGC');
});
test('shipped example can be annotated, undone and restored without changing source bytes',async()=>{
 const index=await indexFasta(blob); const hist=validateRestore({...expected,sourceBlob:blob},index); hist.rename('interval-1','Verified label'); hist.undo(); hist.redo();
 const packed=await packWorkspace(blob,{filename:expected.filename,sha256:index.sha256,annotations:hist.items}); const reopened=await unpackWorkspace(packed);
 const rerun=await indexFasta(reopened.sourceBlob); const restored=validateRestore(reopened,rerun); assert.deepEqual(restored.items,hist.items); assert.equal(restored.canUndo,false); assert.deepEqual(Buffer.from(await reopened.sourceBlob.arrayBuffer()),bytes);
 const json=JSON.stringify(makeReport({filename:expected.filename,...rerun},restored.items)); for(const token of [VERSION,index.sha256,'Verified label'])assert.ok(json.includes(token)); assert.ok(!json.includes('ACGTNNGC'));
});
