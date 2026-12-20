// Only the first 32 KiB of output are used. Limit compressed input separately.
const limit=32768;
// At most 256 KiB of compressed input is read, in small steps, so a hostile
// stream cannot expand far past the output limit before reading stops.
const inputLimit=256*1024,step=4096;
const UNREADABLE='The file could not be read. If it changed, moved or was deleted after you selected it, select it again.';
const NOT_TEXT='This file is not UTF-8 text, so there is no text sample. It may be binary or use another text encoding. Use Browse bytes to see its bytes.';
const UTF16='This file looks like UTF-16 text. Sample reads UTF-8 only. Use Browse bytes to see its bytes.';
const GZIP_NOT_TEXT='The decompressed data is not UTF-8 text, so there is no text sample. Gzip can also hold binary formats such as BAM. Use Browse bytes to see the compressed bytes.';
const BAD_GZIP='This file starts like gzip but could not be decompressed. It may be damaged or cut short. Use Browse bytes to see its bytes.';
const NO_GUNZIP='The gzip reader could not be loaded. Check your connection, then choose Sample again.';
const FAILED='The sample could not be prepared. Choose Sample again or use Browse bytes.';
class SampleError extends Error {}
async function bytes(file,from,to) {
  let part;
  try {part=new Uint8Array(await file.slice(from,to).arrayBuffer());}
  catch {throw new SampleError(UNREADABLE);}
  if (part.length!==to-from) throw new SampleError(UNREADABLE);
  return part;
}
// CRC-32 as gzip stores it (reflected polynomial 0xEDB88320).
const CRC=new Uint32Array(256);
for (let i=0;i<256;i++) {
  let c=i;
  for (let k=0;k<8;k++) c=c&1?0xEDB88320^(c>>>1):c>>>1;
  CRC[i]=c;
}
// Streams every gzip member in turn, as bgzip and concatenated gzip files need.
//
// How the end of the data is checked. RFC 1952 ends every gzip member with 8 bytes:
// the CRC-32 of that member's decompressed data, then its length modulo 2^32, both
// little-endian. This function computes both itself for the member being read, so
// the file is complete exactly when those 8 bytes sit at its end. Only the reader's
// documented interface is used (the data callback, and "onmember", which fflate calls
// with the input offset of each further member's header), never its private fields.
// The check is made only when the whole file was read and its output fits the sample.
// Otherwise the sample is just marked as partial, with no claim about the file's end.
// A member without data has an end marker of eight zero bytes, which zero padding
// would match as well. Its end is therefore confirmed with a second reader (see endsAt).
//   - end marker at the end of the file: complete
//   - end marker, then nothing but zero bytes: complete, and "padded" is reported
//     (tape blocks, disk images and some transfer tools pad files with zeros)
//   - reader error and no end marker: "damaged"
//   - no error and no end marker: "truncated" (cut short, or the marker does not match)
// The smallest gzip member header: signature, deflate, no flags, no time, unknown system.
const HEADER=Uint8Array.of(31,139,8,0,0,0,0,0,0,255);
// True when the gzip member that starts at "from" ends exactly at "to". A fresh reader is
// given those bytes and then a new header. It reports a new member at that offset only if
// the first one, end marker included, stopped right there.
async function endsAt(Gunzip,file,from,to) {
  let next=-1;
  const reader=new Gunzip(()=>{});
  reader.onmember=offset=>{next=offset;};
  try {
    reader.push(await bytes(file,from,to),false);
    reader.push(HEADER,false);
  } catch {return false;}
  return next===to-from;
}
async function gunzipHead(file) {
  let Gunzip;
  try {({Gunzip}=await import('./core/vendor/fflate-0.8.4.js'));}
  catch {throw new SampleError(NO_GUNZIP);}
  const buffer=new Uint8Array(limit);
  let used=0,crc=-1,length=0,memberStart=0;
  const stream=new Gunzip(chunk=>{
    if (used>=limit) return;
    for (let i=0;i<chunk.length;i++) crc=CRC[(crc^chunk[i])&255]^(crc>>>8);
    length+=chunk.length;
    const next=chunk.subarray(0,limit-used);
    buffer.set(next,used);
    used+=next.length;
  });
  stream.onmember=offset=>{crc=-1;length=0;memberStart=offset;};
  const end=Math.min(file.size,inputLimit);
  let n=0,failed=false,last=new Uint8Array(0),before=last;
  while (n<end&&used<limit) {
    const stop=Math.min(n+step,end);
    const part=await bytes(file,n,stop);
    n=stop;before=last;last=part;
    try {stream.push(part,false);}
    catch {failed=true;break;}
  }
  const raw=buffer.subarray(0,used);
  if (used>=limit) return {raw,gzip:true,partial:true};
  // The reader stops within four bytes of anything that is not a member header,
  // so the end marker of the last member lies in the two most recent steps.
  const tail=new Uint8Array(before.length+last.length);
  tail.set(before);tail.set(last,before.length);
  const sum=~crc>>>0,size=length>>>0;
  const marker=[sum,sum>>>8,sum>>>16,sum>>>24,size,size>>>8,size>>>16,size>>>24].map(b=>b&255);
  const start=n-tail.length;
  let data=tail.length;
  while (data>0&&tail[data-1]===0) data--;
  // Only zero bytes may follow the marker, and a deflate stream ends with few zero bytes.
  let found=-1;
  for (let e=Math.min(tail.length,data+12);e>=Math.max(data,8)&&found<0;e--) {
    if (marker.every((b,i)=>tail[e-8+i]===b)&&(length>0||await endsAt(Gunzip,file,memberStart,start+e))) found=e;
  }
  let padded=found>=0&&(failed||found<tail.length);
  while (found>=0&&n<end) {
    const stop=Math.min(n+step,end);
    const part=await bytes(file,n,stop);
    if (part.some(b=>b)) found=-1;
    else padded=true;
    n=stop;
  }
  if (found>=0) return {raw,gzip:true,padded,partial:n<file.size};
  const damaged=failed,truncated=!failed&&n>=file.size;
  if (!used&&(damaged||truncated)) throw new SampleError(BAD_GZIP);
  return {raw,gzip:true,damaged,truncated,partial:true};
}
async function sample(file) {
  const head=await bytes(file,0,Math.min(2,file.size));
  if (head[0]===31&&head[1]===139) return gunzipHead(file);
  if (file.size>2&&((head[0]===255&&head[1]===254)||(head[0]===254&&head[1]===255))) throw new SampleError(UTF16);
  return {raw:await bytes(file,0,Math.min(limit,file.size)),partial:file.size>limit,gzip:false};
}
// ---- Format recognition -------------------------------------------------------
// Everything below reads only the sampled bytes. It reports what those lines hold
// and never states that a file is valid.
const clip=(value,max=80)=>value.length>max?[...value].slice(0,max).join('')+'…':value;
const plural=(n,one,many)=>n.toLocaleString('en-US')+' '+(n===1?one:many);
const ROWS=20;
// An unfinished last line is kept only when the sample reached the end of the data.
function wholeLines(text,partial) {
  const lines=text.split(/\r?\n/);
  const last=lines.pop();
  if (last&&!partial) lines.push(last);
  return lines;
}
const wholeNumber=value=>/^\d+$/.test(value);
function vcf(lines) {
  const version=/^##fileformat=(VCFv[0-9.]+)\s*$/.exec(lines[0]);
  if (!version) return null;
  const seen={contig:0,INFO:0,FORMAT:0,FILTER:0};
  let i=0;
  for (;i<lines.length&&lines[i].startsWith('##');i++) {
    const kind=/^##(contig|INFO|FORMAT|FILTER)=/.exec(lines[i]);
    if (kind) seen[kind[1]]++;
  }
  const facts=['File format line: '+version[1],
    'Header lines starting with ## in the sample: '+i.toLocaleString('en-US')+' (contig '+seen.contig+', INFO '+seen.INFO+', FORMAT '+seen.FORMAT+', FILTER '+seen.FILTER+')'];
  const notes=[];
  let columns=['CHROM','POS','ID','REF','ALT','QUAL','FILTER','INFO'];
  if (i>=lines.length) notes.push('The header continues past the sampled part, so the column line (#CHROM) and the sample names were not seen.');
  else if (lines[i].startsWith('#CHROM')) {
    const names=lines[i++].slice(1).split('\t');
    if (names.length<8) notes.push('The #CHROM line has '+plural(names.length,'tab-separated column','tab-separated columns')+'. VCF has 8 fixed columns.');
    const samples=names.slice(9);
    facts.push(samples.length?'Samples named in the #CHROM line: '+samples.length.toLocaleString('en-US')+' ('+samples.slice(0,5).map(s=>clip(s,40)).join(', ')+(samples.length>5?' and '+(samples.length-5).toLocaleString('en-US')+' more':'')+')':
      'Samples named in the #CHROM line: none. The file lists sites without genotypes.');
    if (names.length>=8) columns=names.map(s=>clip(s,40));
  } else notes.push('No #CHROM column line comes before the first record in the sample.');
  const records=lines.slice(i).filter(line=>line&&!line.startsWith('#')).map(line=>line.split('\t'));
  const short=records.filter(r=>r.length<8).length;
  facts.push('Records in the sample: '+records.length.toLocaleString('en-US'));
  if (short) notes.push(short.toLocaleString('en-US')+' of them '+(short===1?'has':'have')+' fewer than 8 tab-separated columns.');
  notes.push('POS is 1-based: the first base of a sequence is position 1.');
  const width=Math.min(12,Math.max(8,columns.length));
  if (columns.length>width) notes.push('The table shows the first '+width+' of '+columns.length.toLocaleString('en-US')+' columns.');
  return {kind:'vcf',title:'VCF',facts,notes,caption:'First VCF records',columns:columns.slice(0,width),
    rows:records.slice(0,ROWS).map(r=>r.slice(0,width).map(s=>clip(s))),more:Math.max(0,records.length-ROWS)};
}
function sam(lines) {
  if (!/^@(HD|SQ|RG|PG|CO)\t/.test(lines[0])) return null;
  const seen={HD:0,SQ:0,RG:0,PG:0,CO:0},refs=[];
  let i=0,head='';
  for (;i<lines.length&&/^@[A-Za-z][A-Za-z0-9](\t|$)/.test(lines[i]);i++) {
    const fields=lines[i].split('\t'),tag=fields[0].slice(1);
    if (tag in seen) seen[tag]++;
    const field=key=>fields.find(f=>f.startsWith(key+':'))?.slice(3);
    if (tag==='HD'&&!head) head='version '+clip(field('VN')??'not given',20)+', sort order '+clip(field('SO')??'not given',20);
    if (tag==='SQ') refs.push([clip(field('SN')??''),clip(field('LN')??'',20)]);
  }
  const facts=[seen.HD?'@HD line: '+head:'@HD line: none in the sample',
    '@SQ reference sequence lines in the sample: '+seen.SQ.toLocaleString('en-US'),
    'Other header lines in the sample: @RG '+seen.RG+', @PG '+seen.PG+', @CO '+seen.CO];
  const notes=[];
  if (i>=lines.length) notes.push('The header continues past the sampled part, so these counts cover only its start.');
  else facts.push('Alignment lines after the header in the sample: '+lines.slice(i).filter(Boolean).length.toLocaleString('en-US'));
  if (seen.HD>1) notes.push('The sample has '+seen.HD+' @HD lines. SAM allows one.');
  notes.push('Only the header is summarised. Alignment lines are not interpreted.');
  return {kind:'sam',title:'SAM',facts,notes,caption:'Reference sequences named in the header',
    columns:['Name (SN)','Length (LN)'],rows:refs.slice(0,ROWS),more:Math.max(0,refs.length-ROWS)};
}
const GFF=['seqid','source','type','start','end','score','strand','phase','attributes'];
function gff3(lines,name) {
  const version=/^##gff-version\s+(3(?:\.\d+)*)\s*$/.exec(lines[0]);
  if (!version&&!/\.gff3(\.gz|\.bgz)?$/i.test(name)) return null;
  let directives=0,comments=0,fasta=false;
  const features=[];
  for (const line of lines) {
    if (/^##FASTA\s*$/.test(line)||line.startsWith('>')) {fasta=true;break;}
    if (line.startsWith('##')) directives++;
    else if (line.startsWith('#')) comments++;
    else if (line.trim()) features.push(line.split('\t'));
  }
  const fits=r=>r.length===9&&wholeNumber(r[3])&&wholeNumber(r[4]);
  if (!version&&!(features.length&&fits(features[0]))) return null;
  const types=new Map();
  for (const r of features) if (r.length===9) types.set(r[2],(types.get(r[2])||0)+1);
  const top=[...types].sort((a,b)=>b[1]-a[1]).slice(0,6).map(([type,n])=>clip(type,30)+' '+n.toLocaleString('en-US'));
  const facts=[version?'Version line: ##gff-version '+version[1]:'Recognised by the .gff3 file name. The sample does not start with a ##gff-version line.',
    'Feature lines in the sample: '+features.length.toLocaleString('en-US'),
    'Directive lines (##) in the sample: '+directives.toLocaleString('en-US')+'. Comment lines (#): '+comments.toLocaleString('en-US')];
  if (top.length) facts.push((types.size>6?'Most frequent feature types in the sample: ':'Feature types in the sample: ')+top.join(', '));
  const notes=[];
  const odd=features.filter(r=>!fits(r)).length;
  if (odd) notes.push(odd.toLocaleString('en-US')+' of the feature lines '+(odd===1?'does':'do')+' not have 9 tab-separated columns with whole-number start and end.');
  if (fasta) notes.push('A FASTA section starts inside the sample. The lines after it are sequence, not features.');
  notes.push('GFF3 start and end are 1-based and both are part of the feature. A feature covering the first 100 bases has start 1 and end 100.');
  return {kind:'gff3',title:'GFF3',facts,notes,caption:'First GFF3 feature lines',columns:GFF,
    rows:features.slice(0,ROWS).map(r=>r.slice(0,9).map(s=>clip(s))),more:Math.max(0,features.length-ROWS)};
}
const BED=['chrom','chromStart','chromEnd','name','score','strand','thickStart','thickEnd','itemRgb','blockCount','blockSizes','blockStarts'];
// BED has no signature line, so it is recognised only when the file name says BED
// and the first data line starts with a name and two whole numbers.
function bed(lines,name) {
  if (!/\.bed(\.gz|\.bgz)?$/i.test(name)) return null;
  let other=0;
  const data=[];
  for (const line of lines) {
    if (!line.trim()) continue;
    if (/^(#|track(\s|$)|browser(\s|$))/.test(line)) other++;
    else data.push(line.includes('\t')?line.split('\t'):line.trim().split(/ +/));
  }
  const fits=r=>r.length>=3&&wholeNumber(r[1])&&wholeNumber(r[2])&&Number(r[1])<=Number(r[2]);
  if (!data.length||!fits(data[0])) return null;
  const widths=data.map(r=>r.length),low=Math.min(...widths),high=Math.max(...widths);
  const facts=['Recognised by the .bed file name and the first data line.',
    'Data lines in the sample: '+data.length.toLocaleString('en-US')+', with '+(low===high?plural(low,'column','columns'):'between '+low+' and '+high+' columns'),
    'Track, browser and comment lines in the sample: '+other.toLocaleString('en-US')];
  const notes=[];
  const odd=data.filter(r=>!fits(r)).length;
  if (odd) notes.push(odd.toLocaleString('en-US')+' of the data lines '+(odd===1?'does':'do')+' not start with a name and two whole numbers with the start not after the end.');
  notes.push('BED positions are 0-based and half-open: chromStart counts from 0 and chromEnd is the first position after the feature. A feature covering the first 100 bases has chromStart 0 and chromEnd 100.');
  const width=Math.min(12,high);
  if (high>width) notes.push('The table shows the first 12 of '+high+' columns.');
  return {kind:'bed',title:'BED',facts,notes,caption:'First BED lines',columns:BED.slice(0,width),
    rows:data.slice(0,ROWS).map(r=>r.slice(0,width).map(s=>clip(s))),more:Math.max(0,data.length-ROWS)};
}
function recognise(text,partial,name) {
  const lines=wholeLines(text.replace(/^\uFEFF/,''),partial);
  if (!lines.length) return null;
  return vcf(lines)||sam(lines)||gff3(lines,name)||bed(lines,name);
}
// Binary formats are recognised by their first bytes only. Nothing in them is decoded.
const UNDECODED=' are not decoded on this page yet. Browse bytes shows the bytes as stored, and a checksum covers the whole file.';
function signature(raw,gzip) {
  const starts=(...codes)=>codes.every((code,i)=>raw[i]===code);
  const where=gzip?'After gzip decompression the data starts':'The file starts';
  if (starts(66,65,77,1)) return {kind:'bam',title:'BAM',binary:true,
    facts:[where+' with the BAM signature: the letters BAM, then a byte with the value 1.'],
    notes:['BAM is a binary alignment format. Its header and alignments'+UNDECODED]};
  if (starts(66,67,70,2)&&raw[4]<=9) return {kind:'bcf',title:'BCF',binary:true,
    facts:[where+' with the BCF signature: the letters BCF, then version bytes '+raw[3]+' and '+raw[4]+' (BCF '+raw[3]+'.'+raw[4]+').'],
    notes:['BCF is the binary form of VCF. Its header and records'+UNDECODED]};
  if (starts(67,82,65,77)&&raw[4]>=1&&raw[4]<=9&&raw[5]<=9) return {kind:'cram',title:'CRAM',binary:true,
    facts:[where+' with the CRAM signature: the letters CRAM, then version bytes '+raw[4]+' and '+raw[5]+' (CRAM '+raw[4]+'.'+raw[5]+').'],
    notes:['CRAM is a binary alignment format that is usually read together with its reference sequence. Its header and alignments'+UNDECODED]};
  return null;
}
self.onmessage=async ({data:{file,mode}})=>{
  try {
    const {raw,partial,gzip,damaged=false,truncated=false,padded=false}=await sample(file);
    const info={partial,gzip,damaged,truncated,padded,count:raw.length};
    const binary=signature(raw,gzip);
    if (binary) {self.postMessage({...info,binary:true,format:binary});self.close();return;}
    let text;
    try {
      text=new TextDecoder('utf-8',{fatal:true}).decode(raw,{stream:partial});
      if (/[\x00-\x08\x0B\x0E-\x1F]/.test(text)) throw Error();
    } catch {throw new SampleError(gzip?GZIP_NOT_TEXT:NOT_TEXT);}
    const format=text?recognise(text,partial,String(file.name||'')):null;
    if (format) info.format=format;
    if(mode==='text'||!text)self.postMessage({...info,text});
    else {
      importScripts('./core/vendor/papaparse-5.7.2.min.js');
      const result=Papa.parse(text,{delimiter:({csv:',',tsv:'\t',semi:';'})[mode],preview:21,skipEmptyLines:true,header:false,dynamicTyping:false});
      const rows=result.data;
      const clipped=rows.length>20||rows.some(r=>r.length>16||r.some(x=>x.length>512));
      self.postMessage({...info,clipped,issues:result.errors.length>0,
        rows:rows.slice(0,20).map(r=>r.slice(0,16).map(s=>s.length>512?s.slice(0,512)+'…':s))});
    }
  }catch(error){self.postMessage({error:error instanceof SampleError?error.message:FAILED});}
  self.close();
};
