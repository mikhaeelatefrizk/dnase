// Only the first 32 KiB of output are used. Limit compressed input separately.
const limit=32768;
async function sample(file) {
  const head = new Uint8Array(await file.slice(0,2).arrayBuffer());
  const gzip = head[0]===31 && head[1]===139;
  if (!gzip) return {raw:new Uint8Array(await file.slice(0,limit).arrayBuffer()),partial:file.size>limit,gzip};
  if (!self.DecompressionStream) return {error:'Gzip preview is unavailable in this browser. You can still browse the original bytes.'};
  const end = Math.min(file.size,256*1024);
  let n=0;
  const input = new ReadableStream({async pull(controller){
    if(n>=end){ controller.close(); return; }
    const stop=Math.min(n+1024,end);
    controller.enqueue(new Uint8Array(await file.slice(n,stop).arrayBuffer()));
    n=stop;
  }});
  const reader=input.pipeThrough(new DecompressionStream('gzip')).getReader();
  const buffer=new Uint8Array(limit);
  let used=0;
  try {
    while (used<limit) {
      const {value,done}=await reader.read();
      if (done) break;
      const next=value.subarray(0,limit-used);
      buffer.set(next,used);
      used+=next.length;
    }
  } finally {reader.cancel().catch(()=>{});}
  return {raw:buffer.subarray(0,used),partial:used===limit||n<file.size,gzip};
}
self.onmessage=async ({data:{file,mode}})=>{
  try {
    const {raw,partial,gzip,error}=await sample(file);
    if(error){self.postMessage({error});return;}
    const text=new TextDecoder('utf-8',{fatal:true}).decode(raw,{stream:partial});
    if (/[\x00-\x08\x0B\x0E-\x1F]/.test(text))throw Error();
    const info={partial,gzip,count:raw.length};
    if(mode==='text'||!text)self.postMessage({...info,text});
    else {
      importScripts('./core/vendor/papaparse-5.7.2.min.js');
      const result=Papa.parse(text,{delimiter:({csv:',',tsv:'\t',semi:';'})[mode],preview:21,skipEmptyLines:true,header:false,dynamicTyping:false});
      const rows=result.data;
      const clipped=rows.length>20||rows.some(r=>r.length>16||r.some(x=>x.length>512));
      self.postMessage({...info,clipped,issues:result.errors.length>0,
        rows:rows.slice(0,20).map(r=>r.slice(0,16).map(s=>s.length>512?s.slice(0,512)+'…':s))});
    }
  }catch{self.postMessage({error:'This sample could not be shown as UTF-8 text. The file may be binary, compressed or unreadable. Try Browse bytes.'});}
  self.close();
};
