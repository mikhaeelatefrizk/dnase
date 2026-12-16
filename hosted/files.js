import {mountPeek} from './peek.js';
import {encodeList,decodeList,compareList} from './file-list.js';
const $=id=>document.getElementById(id);
const el=(tag,value='')=>{const node=document.createElement(tag);node.textContent=value;return node;};
const show=(id,on)=>$(id).hidden=!on;
const count=n=>n.toLocaleString('en-US');
const units=['bytes','KiB','MiB','GiB','TiB','PiB'];
function size(value){
  let i=0;
  while(value>=1024&&i<units.length-1){i++;value/=1024;}
  return value.toLocaleString('en-US',{maximumFractionDigits:i?2:0})+' '+units[i];
}
const readable=name=>name.replace(/[\p{Cc}\p{Bidi_Control}]/gu,'�');
const focus=node=>{node.focus({preventScroll:true});node.scrollIntoView({block:'center',behavior:'instant'});};
function message(id,text,error=false){
  const node=$(id);node.dataset.error=error?'yes':'no';node.textContent=text;node.hidden=false;
}
const status=(value,problem)=>message('status',value,problem);
const peek=mountPeek($('file-peek'));
let fileSample=null,sampleJob=null,sampleTimer,opener;
const modeButtons=[...document.querySelectorAll('[data-mode]')];
function hideSample(){
  clearTimeout(sampleTimer);
  sampleJob?.terminate();sampleJob=null;
  fileSample=null;
  $('output').replaceChildren();
  $('pname').textContent='';
  $('pstatus').textContent='';
  show('preview',false);
}
function clearViews(){hideSample();peek.clear();opener=null;}
function sample(file,mode,button){
  hideSample();peek.clear();
  fileSample=file;
  if(button)opener=button;
  show('preview',true);
  $('pname').textContent=readable(file.name);
  for(const btn of modeButtons)btn.setAttribute('aria-pressed',String(btn.dataset.mode===mode));
  show('output',false);message('pstatus','Reading a small sample…');
  if(button)focus($('previewTitle'));
  const fail=()=>{
    clearTimeout(sampleTimer);
    sampleJob?.terminate();sampleJob=null;
    message('pstatus','Sample unavailable. Try again or use Browse bytes.',true);
  };
  try{
    const w=new Worker(new URL('./sample-worker.js',import.meta.url));
    sampleJob=w;
    sampleTimer=setTimeout(fail,18000);
    w.onerror=w.onmessageerror=()=>{if(sampleJob===w)fail();};
    w.onmessage=({data})=>{
      if(sampleJob!==w)return;
      clearTimeout(sampleTimer);w.terminate();sampleJob=null;
      if(data.error){message('pstatus',data.error,true);return;}
      if(!data.count){message('pstatus','The file has no text to display.');return;}
      const labels=[data.gzip?'Gzip preview':'UTF-8 preview',count(data.count)+' bytes sampled'];
      if(data.partial)labels.push('Sample ends early and may cut off the last row');
      if(data.clipped)labels.push('Limited to 20 rows, 16 columns and 512 characters per cell');
      if(data.issues)labels.push('Check the delimiter and quotes');
      if(data.rows){
        const table=el('table');table.setAttribute('aria-label','Delimited text sample');
        const cols=Math.max(0,...data.rows.map(row=>row.length));
        const head=table.createTHead().insertRow();
        for(let i=0;i<=cols;i++){const h=el('th',i?'Column '+i:'Row');h.scope='col';head.append(h);}
        const body=table.createTBody();
        for(const [i,row] of data.rows.entries()){
          const tr=body.insertRow();
          const h=el('th',String(i+1));h.scope='row';tr.append(h);
          for(let j=0;j<cols;j++)tr.append(el('td',readableCell(row[j]??'')));
        }
        $('output').append(table);
      }else $('output').append(el('pre',readableCell(data.text)));
      message('pstatus',labels.join('. ')+'.');
      show('output',true);$('output').scrollTo(0,0);
    };
    w.postMessage({file,mode});
  }catch{fail();}
}
function readableCell(s){return s.replace(/\p{Bidi_Control}/gu,'�');}
for(const button of modeButtons)button.onclick=()=>{if(fileSample)sample(fileSample,button.dataset.mode);};
$('closePreview').onclick=()=>{hideSample();focus(opener?.isConnected?opener:$('queueTitle'));opener=null;};
let entries=[],page=0,job=null,run=null,selection=0,compareId=0;
const perPage=12;
const busy=()=>!!run;
function invalidate(){
  ++selection;++compareId;
  $('result').replaceChildren();show('result',false);$('digest').value='';
  $('activeFile').textContent=$('rate').textContent='';
  show('activity',false);
}
function update(){
  const available=entries.length>0;
  const ready=available&&!busy()&&entries.every(e=>!!e.digest);
  for(const id of ['choose','demo'])$(id).disabled=busy();
  $('start').disabled=!available||busy()||ready;
  $('start').textContent=entries.some(e=>e.error)?'Retry unfinished files':'Calculate checksums';
  $('clear').disabled=!available||busy();
  for(const id of ['loadList','saveList','names'])$(id).disabled=!ready;
  $('compare').disabled=$('digest').disabled=!ready||entries.length!==1;
  for(const id of ['pause','stop','activity'])show(id,busy());
  const done=entries.filter(e=>e.digest);
  const repeats=done.length-new Set(done.map(e=>e.digest+':'+e.file.size)).size;
  const bytes=entries.reduce((sum,e)=>sum+BigInt(e.file.size),0n);
  $('total').textContent=available?count(entries.length)+' selected · '+(bytes>BigInt(Number.MAX_SAFE_INTEGER)?count(bytes)+' bytes':size(Number(bytes))):'No files selected';
  $('summary').textContent=available?
    count(done.length)+' of '+count(entries.length)+' checked. '+(repeats?count(repeats)+' duplicate '+(repeats===1?'copy. ':'copies. '):'')+
    (ready?'Save a list or compare your files below.':busy()?'Keep this tab open until the check finishes.':'Choose Calculate checksums to check unfinished files.'):
    'Preview a small part immediately or calculate a SHA-256 checksum by reading the entire file in chunks.';
  page=Math.max(0,Math.min(page,Math.ceil(entries.length/perPage)-1));
  show('pages',entries.length>perPage);
  $('prev').disabled=!page;$('next').disabled=(page+1)*perPage>=entries.length;
  $('position').textContent='Page '+(page+1)+' of '+Math.ceil(entries.length/perPage);
}
function render(){
  update();
  const list=$('list');list.replaceChildren();list.start=page*perPage+1;
  for(const [i,entry] of entries.slice(page*perPage,(page+1)*perPage).entries()){
    const file=entry.file,index=i+page*perPage;
    const li=el('li'),info=el('div'),buttons=el('div');
    info.className='description';buttons.className='controls';
    const sizeLabel=el('div',count(file.size)+' bytes · '+(entry.digest?'SHA-256':entry.error|| (job?.entry===entry?'Reading':'Ready')));
    sizeLabel.className='size';
    info.append(el('bdi',readable(file.name)),sizeLabel);
    if(entry.digest)info.append(el('code',entry.digest));
    const action=(label,handler)=>{
      const button=el('button',label);
      button.setAttribute('aria-label',label+' for file '+(index+1)+', '+readable(file.name));
      button.onclick=()=>handler(button);buttons.append(button);
      return button;
    };
    action('Browse bytes',b=>{hideSample();void peek.open(file,b);});
    action('Sample',b=>sample(file,/\.csv(?:\.gz)?$/i.test(file.name)?'csv':/\.tsv(?:\.gz)?$/i.test(file.name)?'tsv':'text',b));
    if(entry.digest)action('Copy SHA-256',async b=>{
      const token=selection;
      try{await navigator.clipboard.writeText(entry.digest);if(token===selection)b.textContent='Copied';}
      catch{if(token===selection)b.textContent='Select the hash to copy';}
    });
    action('Remove',()=>{
      if(busy())return;
      entries.splice(index,1);clearViews();invalidate();render();
      status('File removed from this tab. The original is unchanged.');
      focus($('list').querySelector('button')||$('choose'));
    }).disabled=busy();
    li.append(info,buttons);list.append(li);
  }
}
$('prev').onclick=()=>{--page;render();focus($('list').querySelector('button'));};
$('next').onclick=()=>{++page;render();focus($('list').querySelector('button'));};
function add(files){
  if(busy()){status('Finish or stop the current check before adding files.',true);return;}
  if(!files.length)return;
  if(files.length+entries.length>10000){status('Choose up to 10,000 files per batch. No files were added.',true);return;}
  const next=Array.from(files);
  if(next.some(f=>!(f instanceof File)||!Number.isSafeInteger(f.size)||f.size<0)){
    status('This browser cannot read the exact file size. No files were added.',true);return;
  }
  clearViews();invalidate();
  page=Math.floor(entries.length/perPage);
  entries.push(...next.map(file=>({file})));
  render();status('Files selected. Browse any byte position or choose Sample for a text or table preview.');
}
$('choose').onclick=()=>$('picked').click();
$('picked').onchange=e=>{add(e.target.files);e.target.value='';};
$('demo').onclick=()=>{
  if(busy())return;
  const demo=new File(['Folder,Count,Status\nFirst,18,Reviewed\nSecond,23,Pending\n'], 'example.csv',{type:'text/csv'});
  add([demo]);
  if(entries.at(-1)?.file===demo)sample(demo,'csv',$('demo'));
};
for(const event of ['dragover','drop'])window.addEventListener(event,e=>{if(e.dataTransfer?.types.includes('Files'))e.preventDefault();});
$('dropzone').ondragover=()=>{$('dropzone').classList.add('dragging');};
$('dropzone').ondragleave=()=>$('dropzone').classList.remove('dragging');
$('dropzone').ondrop=e=>{
  e.preventDefault();$('dropzone').classList.remove('dragging');
  if([...e.dataTransfer.items].some(i=>i.webkitGetAsEntry?.()?.isDirectory)){status('Choose individual files instead of folders.',true);return;}
  add(e.dataTransfer.files);
};
$('clear').onclick=()=>{
  if(busy())return;
  entries=[];page=0;clearViews();invalidate();$('names').checked=false;
  $('rate').textContent=$('activeFile').textContent='';
  render();status('Cleared from this tab. Files and downloads are unchanged.');$('choose').focus();
};

function endRun(note,error=false){
  const restore=[$('pause'),$('stop')].includes(document.activeElement);
  release();run=null;render();
  message('rate',note,error);
  show('activity',true);show('progress',false);
  $('activeFile').textContent='';
  status(note,error);
  if(restore)focus($('rate'));
}
function release(){
  if(!job)return;
  clearTimeout(job.timer);job.worker?.terminate();job=null;
}
function tick(active){
  clearTimeout(active.timer);
  if(active.paused)return;
  active.timer=setTimeout(()=>{
    if(job!==active)return;
    endRun('Reading stopped after two minutes without progress. Check the original file and retry.',true);
  },120000);
}
function runFile(){
  if(!run)return;
  const entry=run.items[run.index++];
  if(!entry){
    const failed=entries.filter(e=>!e.digest).length;
    endRun(failed?count(failed)+' unfinished. Check the file permissions and retry.':'All checksums are ready. Save the list or compare it with a trusted copy.',!!failed);
    return;
  }
  const active={entry,worker:null,paused:false,bytes:0,t0:performance.now(),pauseMs:0};
  job=active;entry.error='';
  const current=run;
  $('activeFile').textContent='File '+count(current.index)+' of '+count(current.items.length)+' · '+readable(entry.file.name);
  $('rate').textContent='Starting…';
  $('pause').textContent='Pause';$('pause').disabled=false;
  show('progress',true);$('progress').value=0;
  if(current.index===1||current.index%10===0||performance.now()-current.last>500){
    current.last=performance.now();
    render();
  }
  const finish=(success,digest)=>{
    if(job!==active||run!==current)return;
    if(success)entry.digest=digest;
    else entry.error='Unreadable. Retry or select again.';
    release();
    if(!success&&++current.errors>=3){endRun('Three files could not be read. Reselect them or remove them before retrying.',true);return;}
    setTimeout(()=>{if(run===current)runFile();},0);
  };
  try{
    const w=new Worker(new URL('./byte-worker.js',import.meta.url),{type:'module'});
    active.worker=w;
    w.onerror=w.onmessageerror=event=>{
      event.preventDefault();
      if(job===active)endRun('The local checker stopped. Reload if needed, then try again.',true);
    };
    w.onmessage=({data})=>{
      if(job!==active||run!==current)return;
      const {bytes,total,type,digest}=data;
      if(type==='error'||!Number.isSafeInteger(bytes)||bytes<active.bytes||total!==entry.file.size||bytes>total){finish(false);return;}
      active.bytes=bytes;
      if(type==='done'){finish(bytes===total&&/^[a-f0-9]{64}$/.test(digest),digest);return;}
      const now=performance.now();
      if(type==='paused'){
        active.waiting=false;
        active.paused=true;active.hold=now;
        $('pause').textContent='Resume';$('pause').disabled=false;
        status('Paused. Resume in this tab to continue from the same position.');
      }else if(type==='resumed'){
        active.waiting=false;
        active.paused=false;active.pauseMs+=now-active.hold;
        $('pause').textContent='Pause';$('pause').disabled=false;
        status('Reading locally. Leave this tab open.');
      }
      tick(active);
      const ratio=total?bytes/total:0;
      const seconds=(now-active.t0-active.pauseMs)/1000;
      const speed=seconds>.5?bytes/seconds:0;
      $('progress').value=ratio;
      $('rate').textContent=(active.paused?'Paused · ':'')+Math.floor(ratio*100)+'% · '+size(bytes)+' of '+size(total)+(speed&&!active.paused?' · '+size(speed)+'/s':'');
    };
    tick(active);w.postMessage({type:'start',file:entry.file});
  }catch{endRun('This browser could not start the file checker. Try reopening this page.',true);}
}
$('start').onclick=()=>{
  if(busy()||!entries.length)return;
  const items=entries.filter(e=>!e.digest);
  if(!items.length)return;
  invalidate();
  $('progress').value=0;
  run={items,index:0,errors:0,last:0};
  status('Reading locally. Leave this tab open.');
  runFile();
  if(run)focus($('pause'));
};
$('pause').onclick=()=>{
  if(!job||job.waiting)return;
  job.waiting=true;
  job.worker.postMessage({type:job.paused?'resume':'pause'});
};
$('stop').onclick=()=>{if(run)endRun('Stopped. Completed checksums remain. Restart to check unfinished files from the beginning.');};
window.addEventListener('beforeunload',event=>{if(busy()){event.preventDefault();event.returnValue='';}});
const entriesForList=()=>entries.map(({file,digest})=>({size:file.size,name:file.name,digest}));
function report(text,error=false){
  message('result',text,error);focus($('result'));
}
// Refer to positions in the user's two lists. Never print filenames from an untrusted list.
function showDifferences(expected,missing,extra){
  const groups=new Map(),taken=new Set(),absent=[];
  for(const [index,e] of entries.entries()){
    if(!groups.has(e.digest))groups.set(e.digest,new Map());
    const sizes=groups.get(e.digest);
    if(!sizes.has(e.file.size))sizes.set(e.file.size,[]);
    sizes.get(e.file.size).push(index);
  }
  for(const [i,x] of expected.entries()){
    if(x.size===null)continue;
    const id=groups.get(x.digest)?.get(x.size)?.pop();
    if(id===undefined)absent.push(i);else taken.add(id);
  }
  const remaining=new Map();
  for(const [hash,bySize] of groups)remaining.set(hash,[...bySize.values()].flat());
  for(const [i,x] of expected.entries()){
    if(x.size!==null)continue;
    const id=remaining.get(x.digest)?.pop();
    if(id===undefined)absent.push(i);else taken.add(id);
  }
  const added=entries.map((_,i)=>i).filter(i=>!taken.has(i));
  if(absent.length!==missing||added.length!==extra)return;
  function list(label,positions,read){
    if(!positions.length)return;
    const details=el('details');
    details.append(el('summary',label+' ('+count(positions.length)+')'));
    let page=0;
    const container=el('div'),prev=el('button','Previous'),next=el('button','Next');
    function present(){
      container.replaceChildren(...positions.slice(page*12,page*12+12).map(i=>el('p',read(i))));
      prev.disabled=page===0;next.disabled=(page+1)*12>=positions.length;
    }
    prev.onclick=()=>{--page;present();focus(details.querySelector('summary'));};
    next.onclick=()=>{++page;present();focus(details.querySelector('summary'));};
    present();details.append(container);
    if(positions.length>12)details.append(prev,next);
    $('result').append(details);
  }
  list('Missing from this selection',absent.sort((a,b)=>a-b),i=>'List entry '+(i+1)+' · '+expected[i].digest);
  list('Extra in this selection',added,i=>'File '+(i+1)+' · '+readable(entries[i].file.name)+' · '+entries[i].digest);
}
function compare(text){
  const expected=decodeList(text);
  const {matched,missing,extra}=compareList(entriesForList(),expected);
  if(!missing&&!extra)report('Exact match. '+count(matched)+' of '+count(expected.length)+' checksums match, including duplicate copies.');
  else {
    report('Different files. '+count(matched)+' matched, '+count(missing)+' missing, '+count(extra)+' extra. Names are ignored.',true);
    showDifferences(expected,missing,extra);
  }
}
$('saveList').onclick=()=>{
  if($('saveList').disabled)return;
  ++compareId;
  try{
    const raw=encodeList(entriesForList(),$('names').checked);
    const url=URL.createObjectURL(new Blob([raw],{type:'application/json'}));
    const link=el('a');link.href=url;link.download='dnase-checksums-'+new Date().toISOString().replace(/[:.]/g,'-')+'.json';
    try{document.body.append(link);link.click();}
    finally{link.remove();setTimeout(()=>URL.revokeObjectURL(url),90000);}
    report('Download requested '+($('names').checked?'with':'without')+' filenames. Confirm it was saved and choose the downloaded list to check it.');
  }catch{report('Could not create the list. Try excluding names or saving a smaller batch.',true);}
};
$('loadList').onclick=()=>$('expectedList').click();
$('expectedList').onchange=async event=>{
  const file=event.target.files[0];event.target.value='';
  if(!file||$('loadList').disabled)return;
  const ticket=++compareId;
  $('digest').value='';
  if(file.size>4*1024*1024){report('Choose a checksum list up to 4 MiB.',true);return;}
  message('result','Reading the checksum list…');
  try{
    const raw=await file.arrayBuffer();
    if(ticket!==compareId)return;
    if(raw.byteLength!==file.size)throw Error();
    compare(new TextDecoder('utf-8',{fatal:true}).decode(raw));
  }catch{if(ticket===compareId)report('Could not read this list. Choose valid DNAse checksum JSON, SHA256SUMS text or a single SHA-256 digest.',true);}
};
$('digest').oninput=()=>{++compareId;show('result',false);};
$('compare').onclick=()=>{
  ++compareId;
  const text=$('digest').value.trim();
  if(!/^[0-9a-fA-F]{64}$/.test(text)){report('Enter exactly 64 hexadecimal characters.',true);return;}
  compare(text);
};
$('digest').onkeydown=e=>{if(e.key==='Enter')$('compare').click();};
$('rate').tabIndex=-1;
$('status').dataset.started='true';$('names').checked=false;
$('digest').value='';render();status('Free to use. This tab keeps your selection only while it is open.');
