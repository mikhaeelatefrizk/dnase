import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { distURL } from './site.mjs';
import { makeReport as standaloneReport } from '../../docs/core/workspace.js';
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

async function backupChecks(t) {
  const posts = [];
  const previous = globalThis.self;
  t.after(() => { if (previous === undefined) delete globalThis.self; else globalThis.self = previous; });
  globalThis.self = {postMessage: value => posts.push(value)};
  const url = new URL('backup-worker.js', distURL);
  url.searchParams.set('case', t.name);
  await import(url);
  const check = async (...parts) => {
    posts.length = 0;
    const file = new File(parts, 'copy.json');
    await self.onmessage({data:{file,request:42}});
    const answer = posts.at(-1);
    assert.equal(answer.request, 42);
    return answer;
  };
  return {check, posts};
}

test('the backup worker rejects repeated fields without echoing the contents on either side of 32 MiB', async t => {
  const {check, posts} = await backupChecks(t);
  const make = records => JSON.stringify(W.makeReport({...options,records},notes));
  const alter = raw => raw.replace('"id":"first"', '"id":"secret-label","id":"first"');
  const original = make([row]);
  const ambiguous = alter(original);
  assert.notEqual(ambiguous,original);
  assert.deepEqual(JSON.parse(ambiguous), JSON.parse(original));
  const reject = async (...parts) => {
    const answer = await check(...parts);
    assert.equal(answer.type,'error');
    assert.doesNotMatch(JSON.stringify(posts),/secret-label/);
  };
  assert.equal((await check(original)).result.state,'verified');
  await reject(ambiguous);
  const description = 'x'.repeat(3900);
  const raw = make(Array.from({length:8000},(_,i)=>({...row,id:i ? 'item'+i : 'first',description})));
  const changed = alter(raw);
  const limit = 32 * 1024**2;
  // Modest trailing whitespace puts otherwise identical exports on either side
  // of the boundary without exceeding the separate cap on trailer size.
  for (const size of [limit-1,limit,limit+1]) {
    const pad = text => ' '.repeat(size-Buffer.byteLength(text));
    assert.equal((await check(raw,pad(raw))).result.state,'verified');
    await reject(changed,pad(changed));
  }
  assert.equal((await check('{"kind":"dnase-notes"}')).result.kind,'notes');
});

test('standalone exports stay unchecked across the 32 MiB worker boundary', async t => {
  const {check,posts} = await backupChecks(t);
  const write = records => JSON.stringify(standaloneReport({...options,records},notes))+'\n';
  const small = await check(write([row]));
  assert.equal(small.result.state,'legacy-unchecked');
  // Use the actual standalone serializer and inert labels, with no file bodies.
  const records = Array.from({length:100000},(_,i)=>i ? {...row,id:String(i).padStart(128,'x')} : row);
  const blob = new Blob([write(records)]);
  assert.ok(blob.size > 32*1024**2);
  t.diagnostic(records.length+' standalone labels, '+blob.size+' bytes');
  const answer = await check(blob);
  assert.equal(answer.type,'ready');
  assert.deepEqual(answer.result, {kind:'report',state:'legacy-unchecked',sha256:options.sha256,count:1});
  assert.equal(posts.filter(m=>m.type==='progress').length, Math.ceil(blob.size/262144));
  assert.doesNotMatch(JSON.stringify(posts),/tag \{text\}/);
});

test('legacy checks reject inconsistent summaries, mixed versions and partial web envelopes', async()=>{
  const legacy = standaloneReport({...options,records:[row,{...row,id:'other'}]},notes);
  const modern = W.makeReport({...options,records:[row]},notes);
  const copy = report => new Blob([JSON.stringify(report)]);
  for(const change of [
    r=>{r.version='0.2.0';}, r=>{r.sourceBytes=0;}, r=>{r.build=W.BUILD;},
    r=>{r.createdUTC=modern.createdUTC;}, r=>{r.revision=null;}, r=>{r.integrity=null;},
    r=>{r.counts.records++;}, r=>{r.counts.length++;}, r=>{r.records.pop();},
    r=>{r.identifiers.records.reverse();}, r=>{r.records[1].id=r.identifiers.records[1]='first';},
    r=>{r.identifiers.annotations[0]='missing';}, r=>{r.annotations[0].recordId='missing';},
    r=>{r.annotations[0].end++;}, r=>{r.records[0].description='web-only';},
    r=>{delete r.rawFingerprint;}, r=>{delete r.annotations;}
  ]) {
    const bad = structuredClone(legacy);
    change(bad);
    assert.throws(()=>W.verifyReportIntegrity(bad),String(change));
    await assert.rejects(W.verifyLargeReport(copy(bad)),String(change));
  }
  delete modern.integrity;
  for (const version of ['0.2.0','0.1.0']) {
    modern.version=version;
    assert.throws(()=>W.verifyReportIntegrity(modern));
    await assert.rejects(W.verifyLargeReport(copy(modern)));
  }
  const ambiguous = JSON.stringify(legacy).replace('"id":"first"', '"id":"alternate","id":"first"');
  await assert.rejects(W.verifyLargeReport(new Blob([ambiguous])));
  await assert.rejects(W.verifyLargeReport(copy(legacy).slice(0,-1)));
});
