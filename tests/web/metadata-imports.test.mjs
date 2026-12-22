// Generic file metadata only. These tests never open or process a source file.
import test from 'node:test';
import assert from 'node:assert/strict';
import { distURL } from './site.mjs';
import * as standalone from '../../docs/core/workspace.js';
const web = await import(new URL('core/workspace.js', distURL));
const { isNotesFile, readNotesImport } = await import(new URL('care.js', distURL));

const records = Array.from({length:10001}, (_,i)=>({id:'row'+(i+1),length:1}));
const note = {id:'note1',recordId:'row10001',start:1,end:1,label:'Final: "label" \\ شي'};
const options = {filename:'store.txt',sha256:'0'.repeat(64),sourceBytes:42,annotations:[note]};
const json = JSON.stringify(web.packNotes(options),null,2);
const file = (text,name='copy.json') => new File([text],name);
const addDuplicate = (text,key,alias) => text.replace('"'+key+'":','"'+alias+'":"hidden-value","'+key+'":');
const duplicates = [['label','label'],['label','la\\u0062el'],['sourceBytes','source\\u0042ytes']];

test('notes reject duplicate fields before changing a 10,001-row history', async()=>{
  const history = new web.History([{...note,id:'open'}],records);
  const before = history.items;
  async function importFile(text) {
    const incoming = await readNotesImport(file(text));
    return web.attachNotes(history,incoming,{records,sha256:options.sha256},options.sourceBytes);
  }
  for (const [key,alias] of [...duplicates,['digest','di\\u0067est']]) {
    const ambiguous = addDuplicate(json,key,alias);
    assert.notEqual(ambiguous,json);
    assert.deepEqual(JSON.parse(ambiguous),JSON.parse(json));
    await assert.rejects(importFile(ambiguous),e=>/Duplicate fields/.test(e.message)&&!e.message.includes('hidden-value'));
    assert.deepEqual(history.items,before);
  }
  const result = await importFile(json.replace('"label":','"la\\u0062el":'));
  assert.equal(result.added,1);
  assert.equal(history.items.at(-1).label,note.label);
});

test('a renamed notes file is identified by its content, without reading binary workspace data',async()=>{
  for (const name of ['copy.json','other.txt','copy.dnase','no-extension','copy.DNASE']) {
    const source = file(json,name);
    assert.equal(await isNotesFile(source),true);
    assert.deepEqual((await readNotesImport(source)).annotations,[note]);
  }
  let reads = 0;
  class Binary extends File {
    slice(a,b) { reads++; assert.equal(a,0);assert.equal(b,8);return super.slice(a,b); }
    arrayBuffer() { reads=100;throw Error('Unexpected full read'); }
  }
  assert.equal(await isNotesFile(new Binary(['DNASEWS1','private bytes'],'copy.dnase')),false);
  assert.equal(reads,1);
  const report = file('{"rawFingerprint":{}}','renamed.dnase-notes.json');
  assert.equal(await isNotesFile(report),false);
  await assert.rejects(readNotesImport(report),/This is a report.*Verify download/);
});

test('the 2 MiB notes boundary stays exact, short reads fail and large reports get directions without reading',async()=>{
  const limit=2*1024*1024;
  const full=file(json+' '.repeat(limit-Buffer.byteLength(json)));
  assert.equal(full.size,limit);
  assert.deepEqual((await readNotesImport(full)).annotations,[note]);
  let reads=0;
  const short={size:full.size,arrayBuffer:()=>file(json).arrayBuffer()};
  await assert.rejects(readNotesImport(short),/complete file/);
  for (const size of [limit+1,40*1024*1024,web.REPORT_BYTES]) {
    const large={name:'large.json',size,arrayBuffer(){reads++;},slice(){reads++;}};
    assert.equal(await isNotesFile(large),false);
    await assert.rejects(readNotesImport(large),/320 MiB.*Verify download.*2 MiB/);
  }
  await assert.rejects(readNotesImport({size:web.REPORT_BYTES+1,arrayBuffer(){reads++;}}),/exceeds the 320 MiB report limit/);
  assert.equal(reads,0);
  await assert.rejects(readNotesImport(file('{"hidden-value":')),e=>/UTF-8 JSON/.test(e.message)&&!e.message.includes('hidden-value'));
});

test('both workspace readers reject ambiguous metadata before slicing a large source',async()=>{
  const sourceBytes=9*1024**3+37;
  const base=JSON.stringify({version:'0.1.0',...options,sourceBytes});
  for (const [key,alias] of duplicates) {
    const raw=addDuplicate(base,key,alias);
    assert.deepEqual(JSON.parse(raw),JSON.parse(base));
    const header=Buffer.alloc(12);
    header.write('DNASEWS1');
    header.writeUInt32BE(Buffer.byteLength(raw),8);
    let sourceReads=0;
    class Virtual extends Blob {
      get size(){return super.size+sourceBytes;}
      slice(a,b){if (b>super.size) sourceReads++;return super.slice(a,b);}
    }
    const input=new Virtual([header,raw]);
    for (const reader of [web,standalone]) {
      await assert.rejects(reader.unpackWorkspace(input),/Duplicate fields in workspace metadata/);
    }
    assert.equal(sourceReads,0);
  }
});

test('valid legacy workspaces remain readable and checked workspaces refuse ambiguous aliases',async()=>{
  for (const writer of [standalone,web]) {
    const packed=writer.packWorkspace(new Blob(['test']),options);
    const header=Buffer.from(await packed.slice(0,12).arrayBuffer());
    const length=header.readUInt32BE(8);
    const text=await packed.slice(12,12+length).text();
    const source=packed.slice(12+length);
    const rewrite=raw=>{
      header.writeUInt32BE(Buffer.byteLength(raw),8);
      return new Blob([header,raw,source]);
    };
    const ambiguous=rewrite(addDuplicate(text,'label','la\\u0062el'));
    await assert.rejects(web.unpackWorkspace(ambiguous),/Duplicate fields in workspace metadata/);
    if(writer===standalone){
      const escaped=rewrite(text.replace('"label":','"la\\u0062el":'));
      for(const reader of [standalone,web]) assert.deepEqual((await reader.unpackWorkspace(escaped)).annotations,[note]);
    }
    assert.deepEqual((await web.unpackWorkspace(packed)).annotations,[note]);
  }
});
