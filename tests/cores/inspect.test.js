import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { inspectFile, singleRecord, comparePair } from '../../hosted/inspect-worker.js';
import { createGenBankReader } from '../../hosted/core/genbank.js';

const read = name => fs.readFileSync(new URL(name, import.meta.url));
const record = (name='SAMPLE', letters='acgtacgt', declared=letters.length) =>
  'LOCUS       ' + name + '  ' + declared + ' bp    DNA     linear   SYN 01-JAN-2000\n' +
  'DEFINITION  Synthetic café.\nACCESSION   ' + name + '\nORIGIN\n        1 ' + letters + '\n//\n';
const pair = { a: '>first\nGATTACA', b: 'GATACA', alphabet: 'dna', mode: 'global' };

test('all checked-in comparison references have the recorded size and digest', () => {
  const files = JSON.parse(read('data/sources.json')).files;
  assert.equal(files.length, 5);
  for (const file of files) {
    const data = read('data/' + file.file);
    assert.equal(data.length, file.bytes);
    assert.equal(createHash('sha256').update(data).digest('hex'), file.sha256);
  }
});
test('reading emits metadata in file order without copying sequence text or file names', async () => {
  const bytes = new Blob([record('A'), record('B')]);
  const result = await inspectFile(bytes);
  assert.deepEqual(result.issues, []);
  assert.deepEqual(result.records.map(r => [r.id,r.read,r.complete]), [['A',8,true],['B',8,true]]);
  assert.equal(result.bytes, bytes.size);
  assert.doesNotMatch(JSON.stringify(result), /acgt|synthetic|filename|café/i);
});
test('reports missing end markers and wrong sizes instead of passing incomplete records', async () => {
  const result = await inspectFile(new Blob([record('M', 'acgt', 12).replace('//\n','')]));
  assert.equal(result.records[0].complete, false);
  assert.ok(result.issues.some(x => x.message.includes('12')));
  assert.ok(result.issues.some(x => x.message.includes('incomplete')));
});
test('does not round an oversized declared length', async () => {
  const r = await inspectFile(new Blob([record('M', 'acgt', '9007199254740993')]));
  assert.equal(r.records[0].declared, null);
  assert.match(r.issues[0].message, /too large/);
});
test('empty, corrupt UTF-8, binary, compressed and unrelated files fail without partial results', async () => {
  for (const [input, reason] of [[new Blob(), /non-empty/], [new Blob([Uint8Array.of(31,139)]), /Decompress/],
    [new Blob([record(), Uint8Array.of(0xff)]), /UTF-8/], [new Blob([record(), Uint8Array.of(0)]), /binary/],
    [new Blob(['hello\nworld']), /GenBank/i]]) await assert.rejects(inspectFile(input), reason);
});
test('CR, CRLF, LF and split multibyte text give the same result', () => {
  let expected;
  for (const line of ['\n','\r','\r\n']) {
    const reader = createGenBankReader({keepSequence:false});
    for (const c of Buffer.from(record().replaceAll('\n',line))) reader.push(Uint8Array.of(c));
    const data=reader.finish();
    assert.equal(data.records[0].sequence, null);
    assert.equal(data.records[0].definition,'Synthetic café');
    expected ??= data;
    assert.deepEqual(data,expected);
  }
});
test('does not publish partial results after a short or unreadable chunk', async () => {
  class Short extends Blob { slice() { return new Blob(['short']); } }
  await assert.rejects(inspectFile(new Short([record()])), /changed/);
});
test('streaming uses bounded reads and finishes at 100 percent', async () => {
  const progress=[];
  class Metered extends Blob {
    arrayBuffer() { throw Error('unbounded read'); }
    slice(start,end) { assert.ok(end-start<=256*1024); return super.slice(start,end); }
  }
  const data=await inspectFile(new Metered([record().repeat(5000)]),v=>progress.push(v));
  assert.equal(data.records.length,25);
  assert.equal(data.recordCount,5000);
  assert.equal(JSON.parse(await data.reportFile.text()).records.length,5000);
  assert.equal(progress.at(-1),1);
  assert.ok(progress.length>=3 && progress.every((n,i)=> !i || n>progress[i-1]));
});
test('metadata-only problems refer to row numbers without retaining the source identifiers', () => {
  const reader = createGenBankReader({ keepSequence:false, keepRecords:false, onMetadata() {} });
  for (let i=0; i<4; i++) {
    reader.push('LOCUS       ITEM 1 bp\nACCESSION   ID_' + i + '_' + 'x'.repeat(100000) + '\nORIGIN\n//\n');
  }
  const result = reader.finish();
  assert.deepEqual(result.records, []);
  assert.deepEqual(result.problems.map(p => [p.record, p.id]), [[1,null],[2,null],[3,null],[4,null]]);
});
const blank = i => 'LOCUS       ITEM 0 bp\nACCESSION   ID' + i + '\nORIGIN\n//\n';
test('collection, streamed rows and discard mode preserve counts beyond 10,000', () => {
  for (const mode of ['collect','callback','discard']) {
    let seen = 0;
    const reader = createGenBankReader({
      keepSequence:false, keepRecords:mode==='collect',
      maxCollectionBytes:mode==='collect' ? 256 * 1024 ** 2 : 1,
      onRecord:mode==='callback' ? item => {
        assert.equal(item.index, ++seen);
        assert.equal(item.id, 'ID'+seen);
        assert.equal(item.sequence,null);
      } : null
    });
    for (let i=1;i<=10026;i++) reader.push(blank(i));
    const {records,problems}=reader.finish();
    assert.equal(reader.progress().records,10026);
    assert.equal(seen,mode==='callback'?10026:0);
    assert.equal(records.length,mode==='collect'?10026:0);
    assert.equal(problems.length,0);
    records.forEach((r,i)=>assert.equal(r.id,'ID'+(i+1)));
  }
});
test('retained data has a byte budget and failure cannot publish a partial collection', () => {
  for (const limit of [0,-1,0.5,NaN,'8',Infinity,256*1024**2+1]) {
    assert.throws(()=>createGenBankReader({maxCollectionBytes:limit}),/maxCollectionBytes/);
  }
  const rows=[];
  const reader=createGenBankReader({keepRecords:true,keepSequence:false,
    maxCollectionBytes:4096,onRecord:row=>rows.push(row.id)});
  reader.push(blank(1));
  assert.throws(()=>reader.push(blank('z'.repeat(3000))),error=>
    /4,096-byte budget/.test(error.message) && error.record===2 && error.line===5);
  assert.deepEqual(rows,['ID1']);
  assert.equal(reader.progress().records,1);
  assert.throws(()=>reader.finish(),/finished/);
  assert.throws(()=>reader.push(blank(2)),/finished/);
  const cumulative=createGenBankReader({keepSequence:false,maxCollectionBytes:8192});
  assert.throws(()=>cumulative.push(blank(1).repeat(20)), /8,192-byte budget/);
  assert.ok(cumulative.progress().records>1);
  assert.throws(()=>cumulative.finish(),/finished/);
});
test('metadata-only mode still excludes collection and enforces per-record budgets', async () => {
  for (const bad of [{keepSequence:true},{keepRecords:true},{onRecord(){}},{onMetadata:1}]) {
    assert.throws(() => createGenBankReader({ keepSequence:false, keepRecords:false, onMetadata() {}, ...bad }),/Metadata-only/);
  }
  const excessive = 'LOCUS       SAMPLE 8 bp\n' + '            x\n'.repeat(150001);
  await assert.rejects(inspectFile(new Blob([excessive])),/Metadata exceeds/);
});
test('rejects extra records, empty headings, pre-existing gaps and oversized inputs', async () => {
  for (const x of ['>one\nAA\n>two\nAA','>empty','AT-G','AC3','A'.repeat(100001)]) assert.throws(()=>singleRecord(x,'A'));
  assert.equal(singleRecord('>label\r\n A G T\t','A'),'AGT');
  await assert.rejects(comparePair({...pair,a:'A'.repeat(10001), b:'A'.repeat(10000)}),/100 million/);
  await assert.rejects(comparePair({...pair,mode:'unsupported'}),/comparison mode/);
});
test('paired output reconciles its lengths and drops FASTA headings', async () => {
  for(const mode of ['global','local','semiglobal']) {
    const r = await comparePair({...pair,mode});
    assert.equal(r.length,r.alignedA.length);
    assert.equal(r.length,r.alignedB.length);
    assert.equal(r.identities,[...r.markup].filter(c=>c==='|').length);
    assert.ok(r.identities+r.gaps<=r.length);
    assert.doesNotMatch(JSON.stringify(r),/first/);
  }
  const r=await comparePair({...pair,a:'ACU',b:'ACT'});
  assert.equal(r.identities,3);
  assert.equal((await comparePair({...pair,a:'A',b:'C',mode:'local'})).length,0);
});
test('both new scripts are same-origin modules with no network, persistence or HTML insertion APIs', () => {
  for (const file of ['inspect.js','inspect-worker.js']) {
    const js=read('../../hosted/'+file).toString();
    assert.doesNotMatch(js,/fetch\(|WebSocket|sendBeacon|XMLHttpRequest|localStorage|sessionStorage|indexedDB|\.innerHTML|\.outerHTML|insertAdjacentHTML|\beval\(|https?:\/\//);
  }
});

test('mixed line endings and a leading BOM preserve row numbers when skipping text', async () => {
  const {parseFeatures} = await import('../../hosted/core/workspace.js');
  const records = [{ id: 'row', length: 9 }];
  const data = '\uFEFF# head\r\n\rbad\nrow\t1\t3\tlabel\r\nmissing';
  const result = parseFeatures(data, {format:'bed', records, newId:()=> 'one'});
  assert.deepEqual(result.skipped.map(s=>s.line), [3,5]);
  assert.equal(result.annotations.length,1);
  assert.equal(result.stopped,null);
  assert.throws(()=>parseFeatures('   \r\n  ',{format:'gff3',records}), /first line/);
  const other = parseFeatures('\n##gff-version 3\r# note\r\nbad\n##FASTA\nignored', {format:'gff3', records});
  assert.deepEqual(other.skipped.map(s=>s.line), [4]);
});
