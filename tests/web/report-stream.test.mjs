import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { distURL } from './site.mjs';
const W = await import(new URL('core/workspace.js', distURL));
const row = { id:'first', length:1, counts:{A:0,C:0,G:0,T:0,ambiguity:1} };
const options = { filename:'شاشة 🔎.txt', sha256:'a'.repeat(64), sourceBytes:77 };
const notes = [{id:'one',recordId:'first',start:1,end:1,label:'tag {text} ], " \\ 🌙'}];

test('large reports use ordinary JSON with the same independent checksum, in bounded reads', async () => {
  const description = 'x'.repeat(3370) + '"\\{🧭,] [';
  const records = Array.from({length:10001},(_,i)=>({...row,id:i ? 'item'+i : 'first',description}));
  const report = W.makeReport({...options,records},notes);
  const { integrity, ...payload } = report;
  const expected = createHash('sha256').update(JSON.stringify(['dnase.report.v1',payload])).digest('hex');
  assert.equal(integrity.digest,expected);
  const blob = W.reportDownload(report);
  assert.ok(blob.size > 32*1024**2);
  let last = 0;
  const progress = [];
  const answer = await W.verifyLargeReport({size:blob.size,arrayBuffer:assert.fail,slice(a,b){
    assert.equal(a,last);
    assert.ok(b>a && b-a<=262144);
    last=b;
    return blob.slice(a,b);
  }},p=>progress.push(p));
  assert.equal(last,blob.size);
  assert.equal(answer.revision,report.revision);
  assert.equal(answer.state,'verified');
  assert.equal(answer.count,1);
  assert.equal(progress.at(-1),100);
  assert.equal(await blob.text(), JSON.stringify(report)+'\n');
  const where=blob.size-128*1024;
  const changed=new Blob([blob.slice(0,where),'!',blob.slice(where+1)]);
  await assert.rejects(W.verifyLargeReport(changed));
});

test('large-file reader also checks formatted exports and fails on incomplete or inconsistent data',async()=>{
  const report = W.makeReport({...options,records:[row,{...row,id:'trailer',description:'}\t,\\"[]]]'}]},notes);
  const raw = JSON.stringify(report,null,2)+'\n';
  const copy = new Blob([raw]);
  assert.equal((await W.verifyLargeReport(copy)).state,'verified');
  for(const other of [
    raw.slice(0,-4), raw+raw,raw.replace('trailer','replaced'),raw.replace('tag','lag'),
    raw.replace('"length": 1','"length": 2, "length": 1'),
    raw.replace(report.revision,'0'.repeat(64)),raw.replace(report.integrity.digest,'0'.repeat(64))
  ]) await assert.rejects(W.verifyLargeReport(new Blob([other])));
  await assert.rejects(W.verifyLargeReport({size:copy.size,slice:()=>copy.slice(0,10)}));
  await assert.rejects(W.verifyLargeReport({size:W.REPORT_BYTES+1,slice:assert.fail}));
  assert.equal(W.verifyReportIntegrity(JSON.parse(raw)),'verified');
});
