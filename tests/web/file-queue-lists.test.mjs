// Generic local file metadata only. Names and digest values are inert placeholders.
import test from 'node:test';
import assert from 'node:assert/strict';
import {distURL} from './site.mjs';

const {encodeList,encodeSums,decodeList,decodeListText,compareList,explainListError} =
  await import(new URL('file-list.js',distURL));
const MAX=32*1024*1024;
const A='a'.repeat(64), B='b'.repeat(64);
const item={name:'sample.txt',size:12,digest:A};
const tooLarge=error=>error.code==='size' && /32 MiB/.test(explainListError(error));

test('JSON and text preserve more than 10,000 entries, file order, names and duplicate counts',()=>{
  const files=Array(12000).fill(item);
  files.push({name:'هناء \\ 1\n2.txt',size:0,digest:B});
  for (const [raw,kind] of [[encodeList(files),'anonymous'],[encodeList(files,true),'named'],[encodeSums(files),'sums']]){
    const decoded=decodeList(decodeListText(Buffer.from(raw)));
    assert.equal(decoded.length,files.length);
    assert.equal(decoded[9999].digest,A);
    assert.equal(decoded.at(-1).digest,B);
    assert.equal(decoded.at(-1).name,kind==='anonymous'?undefined:files.at(-1).name);
    if(kind==='anonymous') assert.doesNotMatch(raw,/sample\.txt|هناء/);
    assert.deepEqual(compareList(files.values(),decoded),{matched:12001,missing:0,extra:0});
    assert.deepEqual(compareList(files.slice(0,-1),decoded),{matched:12000,missing:1,extra:0});
  }
  const unrelated={...item,size:55};
  assert.deepEqual(compareList([item,unrelated],[{digest:A,size:null},item]),{matched:2,missing:0,extra:0});
  assert.deepEqual(compareList([item,unrelated],[item,item]),{matched:1,missing:1,extra:1});
});

test('UTF-8 byte budget includes multibyte filenames, escaping and the full document envelope',()=>{
  const row={...item,name:'例\\\n'};
  for(const encode of [files=>encodeList(files,true),encodeSums]){
    const prefix=Buffer.byteLength(encode([row]));
    const finalRow={...row,name:row.name+'x'.repeat(MAX-prefix)};
    const raw=encode([finalRow]);
    assert.equal(Buffer.byteLength(raw),MAX);
    assert.equal(decodeList(raw)[0].name.length,finalRow.name.length);
    assert.throws(()=>encode([{...finalRow,name:finalRow.name+'x'}]),tooLarge);
    assert.throws(()=>decodeList(raw+' '),tooLarge);
    assert.throws(()=>decodeListText(Buffer.from(raw+' ')),tooLarge);
  }
});

test('an oversized export stops consuming entries before exhausting a huge queue',()=>{
  for(const encode of [files=>encodeList(files,true),encodeSums]){
    let visited=0;
    function* source(){
      const large={...item,name:'x'.repeat(8192)};
      for(let i=0;i<100000;i++){
        visited++;
        yield large;
      }
    }
    assert.throws(()=>encode(source()),tooLarge);
    assert.ok(visited<=4096,'only a bounded prefix was needed');
  }
});

test('a malformed entry after line 10,000 keeps the actual line number',()=>{
  const text=(A+'  file\n').repeat(10001)+'bad line';
  assert.throws(()=>decodeList(text),error=>error.line===10002 && /^Line 10,002 /.test(explainListError(error)));
  const raw=encodeList(Array(10001).fill(item));
  const duplicateKey=raw.replace('{"digest":','{"size":12,"digest":');
  assert.throws(()=>decodeList(duplicateKey),error=>error.code==='format' && error.detail==='json');
});

test('100,000 empty files round-trip through bounded worker messages in anonymous JSON, named JSON and SHA256SUMS',async()=>{
  const {listSession}=await import(new URL('file-list.js',distURL));
  const total=100000;
  async function run(mode,names=false,bytes,changed=false){
    let msg;
    const handle=listSession(value=>{msg=value});
    async function send(data){msg=null;await handle({data});assert.ok(msg);return msg;}
    await send({type:'start',mode,names,bytes});
    for(let offset=0;offset<total;offset+=1024){
      assert.equal(msg.type,'next');
      const end=Math.min(total,offset+1024);
      const items=Array.from({length:end-offset},(_,j)=>{
        const i=offset+j;
        return {digest:changed&&i===total-1?B:A,size:0,
          ...(names?{name:'empty private '+i+'-مثال.txt'}:{})};
      });
      await send({type:'batch',items,end:end===total});
    }
    return {msg,send};
  }
  for(const [mode,names] of [['json',false],['json',true],['sums',true]]){
    const {msg}=await run(mode,names);
    assert.equal(msg.type,'saved');
    assert.ok(msg.bytes.byteLength>4*1024*1024&&msg.bytes.byteLength<=MAX);
    assert.equal(new TextDecoder().decode(msg.bytes).includes('private'),names);
    const {msg:compared}=await run('check',false,msg.bytes);
    assert.deepEqual(compared,{type:'compared',matched:total,missing:0,extra:0});
    if(mode==='sums'){
      const {msg:diff,send}=await run('check',false,msg.bytes,true);
      assert.deepEqual(diff,{type:'compared',matched:total-1,missing:1,extra:1});
      const missing=(await send({type:'rows',group:'missing',page:0})).items;
      assert.equal(missing[0].line,total);
      assert.equal(missing[0].index,total-1);
      assert.equal(missing[0].name,'empty private 99999-مثال.txt');
      assert.deepEqual((await send({type:'rows',group:'extra',page:0})).items,[total-1]);
    }
  }
});
