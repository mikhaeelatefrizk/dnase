import {mountPeek} from './peek.js';
import {encodeList,encodeSums,decodeList,decodeChecksumFile,explainListError,matchQueue,MAX_BYTES} from './file-list.js';
const $=id=>document.getElementById(id);
const el=(tag,value='')=>{const node=document.createElement(tag);node.textContent=value;return node;};
const show=(id,on)=>$(id).hidden=!on;
const count=n=>n.toLocaleString('en-US');
const exactBytes=n=>count(n)+(n===1?' byte':' bytes');
const units=['bytes','KiB','MiB','GiB','TiB','PiB'];
function size(value){
  let i=0;
  while(value>=1024&&i<units.length-1){i++;value/=1024;}
  if(!i)return exactBytes(Math.round(value));
  return value.toLocaleString('en-US',{maximumFractionDigits:2})+' '+units[i];
}
const readable=name=>name.replace(/[\p{Cc}\p{Bidi_Control}]/gu,'�');
const brief=name=>{const text=[...readable(name)];return text.length>120?text.slice(0,120).join('')+'…':text.join('');};
const focus=node=>{node.focus({preventScroll:true});node.scrollIntoView({block:'center',behavior:'instant'});};
function message(id,text,error=false){
  const node=$(id);node.dataset.error=error?'yes':'no';node.textContent=text;node.hidden=false;
}
const status=(value,problem)=>message('status',value,problem);
// Rows are rebuilt while checksums run, so the button that opened a panel may be gone
// when the panel closes. Return to the same action in the same file's row, or the heading.
let origin=null;
function rowButton(){
  const index=origin?entries.findIndex(e=>e.file===origin.file):-1;
  return index<0?null:[...$('list').querySelectorAll('button')].find(b=>b.dataset.action===origin.action&&b.dataset.row===String(index))||null;
}
const landing=()=>rowButton()||$('queueTitle');
const peek=mountPeek($('file-peek'),{fallback:landing});
let fileSample=null,sampleJob=null,sampleTimer,opener;
const modeButtons=[...document.querySelectorAll('[data-mode]')];
function hideSample(){
  clearTimeout(sampleTimer);
  sampleJob?.terminate();sampleJob=null;
  fileSample=null;
  $('output').replaceChildren();
  $('pformat').replaceChildren();show('pformat',false);
  $('pname').textContent='';
  $('pstatus').textContent='';
  show('preview',false);
}
function clearViews(){hideSample();peek.clear();opener=origin=null;}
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
      const labels=[data.gzip?'Gzip preview':'UTF-8 preview',exactBytes(data.count)+' sampled'];
      if(data.truncated)labels.push('The gzip data does not end with a matching end marker, so this file may be cut short or damaged');
      if(data.damaged)labels.push('The gzip data could not be read past this point');
      if(data.padded)labels.push('Zero bytes follow the gzip data and are not part of the sample');
      if(data.format)showFormat(data.format);
      if(data.binary){
        message('pstatus',(data.gzip?'Gzip file. ':'')+'Recognised as '+data.format.title+' by its first bytes. Its contents are not decoded on this page yet.');
        return;
      }
      if(data.format)labels.push('Recognised as '+data.format.title+' from the sample, not validated');
      if(data.partial)labels.push('Sample ends early and may cut off the last row');
      if(data.clipped)labels.push('Limited to 20 rows, 16 columns and 512 characters per cell');
      if(data.issues)labels.push('Check the delimiter and quotes');
      if(data.rows){
        const cols=Math.max(0,...data.rows.map(row=>row.length));
        $('output').append(grid('Delimited text sample',Array.from({length:cols},(_,i)=>'Column '+(i+1)),data.rows));
      }else $('output').append(el('pre',readableCell(data.text)));
      message('pstatus',labels.join('. ')+'.');
      show('output',true);$('output').scrollTo(0,0);
    };
    w.postMessage({file,mode});
  }catch{fail();}
}
function grid(label,columns,rows){
  const table=el('table');table.setAttribute('aria-label',label);
  const head=table.createTHead().insertRow();
  for(const name of ['Row',...columns]){const h=el('th',readableCell(name));h.scope='col';head.append(h);}
  const body=table.createTBody();
  for(const [i,row] of rows.entries()){
    const tr=body.insertRow();
    const h=el('th',String(i+1));h.scope='row';tr.append(h);
    for(let j=0;j<columns.length;j++)tr.append(el('td',readableCell(row[j]??'')));
  }
  return table;
}
// What the sample worker recognised in the sampled bytes. Every string is file content or
// built from it, so it is added as text only.
function showFormat(format){
  const box=$('pformat');
  box.append(el('h4',(format.binary?'Recognised as ':'Looks like ')+format.title));
  const facts=el('ul');
  for(const fact of format.facts)facts.append(el('li',readableCell(fact)));
  box.append(facts);
  if(format.rows?.length){
    const region=el('div');region.className='scroll';region.tabIndex=0;
    region.setAttribute('role','region');region.setAttribute('aria-label',format.caption);
    region.append(grid(format.caption,format.columns,format.rows));
    box.append(region);
    if(format.more)box.append(el('p','The table shows the first '+count(format.rows.length)+' of '+count(format.rows.length+format.more)+' found in the sample.'));
  }
  for(const note of format.notes)box.append(el('p',readableCell(note)));
  if(!format.binary)box.append(el('p','This summary covers the sampled part only. The file is not checked against the '+format.title+' specification.'));
  show('pformat',true);
}
function readableCell(s){return s.replace(/\p{Bidi_Control}/gu,'�');}
for(const button of modeButtons)button.onclick=()=>{if(fileSample)sample(fileSample,button.dataset.mode);};
$('closePreview').onclick=()=>{hideSample();focus(opener?.isConnected&&!opener.disabled?opener:landing());opener=null;};
let entries=[],page=0,job=null,run=null,selection=0,compareId=0;
const perPage=12;
const busy=()=>!!run;
// Rows are paginated. Keep the summary incremental too, so checking N
// files never rescans N rows every time a worker finishes.
let bytes=0n,checked=0,errors=0,lastProblem=-1;
const copies=new Map();
function account(entry,delta){
  if(entry.error)errors+=delta;
  if(!entry.digest)return;
  checked+=delta;
  const key=entry.digest+':'+entry.file.size;
  const left=(copies.get(key)||0)+delta;
  if(left)copies.set(key,left);
  else copies.delete(key);
}
function invalidate(){
  ++selection;stopList();lastProblem=-1;
  $('result').replaceChildren();show('result',false);$('digest').value='';
  $('activeFile').textContent=$('speed').textContent='';
  show('activity',false);
  $('fileNumber').value='';
  clearNumberError();
}
function update(){
  const available=entries.length>0;
  const ready=available&&!busy()&&checked===entries.length;
  for(const id of ['choose','demo'])$(id).disabled=busy();
  $('start').disabled=!available||busy()||ready;
  $('start').textContent=errors?'Retry unfinished files':'Calculate checksums';
  $('clear').disabled=!available||busy();
  show('failedFile',!busy()&&errors>0);
  $('failedFile').textContent=errors>1?'Show next unreadable file':'Show unreadable file';
  for(const id of ['loadList','saveList','saveSums'])$(id).disabled=!ready;
  // Paging updates the controls while a download may still be preparing.
  $('names').disabled=!ready||listSaving;
  $('compare').disabled=$('digest').disabled=!ready||entries.length!==1;
  for(const id of ['pause','stop'])show(id,busy());
  show('activity',!!job);
  const repeats=checked-copies.size;
  $('total').textContent=available?count(entries.length)+' selected · '+(bytes>BigInt(Number.MAX_SAFE_INTEGER)?count(bytes)+' bytes':size(Number(bytes))):'No files selected';
  $('summary').textContent=available?
    count(checked)+' of '+count(entries.length)+' checked. '+(repeats?count(repeats)+' duplicate '+(repeats===1?'copy. ':'copies. '):'')+
    (ready?'Save a list or compare your files below.':busy()?'':
      errors?count(errors)+' unreadable. Choose Select again or retry unfinished files.':'Choose Calculate checksums to check unfinished files.'):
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
    const sizeLabel=el('div',exactBytes(file.size)+' · '+(entry.digest?'SHA-256':job?.entry===entry?'Reading':entry.error||'Ready'));
    sizeLabel.className='size';
    info.append(el('bdi',readable(file.name)),sizeLabel);
    if(entry.digest)info.append(el('code',entry.digest));
    const action=(label,handler)=>{
      const button=el('button',label);
      button.setAttribute('aria-label',label+' for file '+(index+1)+', '+readable(file.name));
      button.dataset.action=label;button.dataset.row=String(index);
      button.onclick=()=>handler(button);buttons.append(button);
      return button;
    };
    action('Browse bytes',b=>{hideSample();origin={file,action:'Browse bytes'};void peek.open(file,b);});
    action('Sample',b=>{
      sample(file,/\.csv(?:\.gz)?$/i.test(file.name)?'csv':/\.tsv(?:\.gz)?$/i.test(file.name)?'tsv':'text',b);
      origin={file,action:'Sample'};
    });
    if(entry.digest)action('Copy SHA-256',async b=>{
      const token=selection,where=' for file '+(index+1)+', '+readable(file.name);
      let copied=false;
      try{await navigator.clipboard.writeText(entry.digest);copied=true;}catch{}
      if(token!==selection)return;
      // The visible text stays the start of the accessible name, and the result is announced.
      b.textContent=copied?'Copied SHA-256':'Not copied';
      b.setAttribute('aria-label',(copied?'Copied SHA-256':'Not copied. Copy SHA-256')+where);
      status(copied?'SHA-256 for file '+(index+1)+' copied to the clipboard.':
        'The browser blocked copying. Select the SHA-256 text under the file name and copy it by hand.',!copied);
    });
    if(entry.error)action('Select again',()=>{
      if(busy())return;
      replacing=entry;$('repick').click();
    }).disabled=busy();
    action('Remove',()=>{
      if(busy())return;
      if(entries[index]!==entry)return;
      account(entry,-1);bytes-=BigInt(file.size);
      entries.splice(index,1);clearViews();invalidate();render();
      status('File removed from this tab. The original is unchanged.');
      focus($('list').querySelector('button')||$('choose'));
    }).disabled=busy();
    li.append(info,buttons);list.append(li);
  }
}
$('failedFile').onclick=()=>{
  if(busy()||!errors)return;
  for(let offset=1;offset<=entries.length;offset++){
    const i=(lastProblem+offset)%entries.length;
    if(!entries[i].error)continue;
    lastProblem=i;page=Math.floor(i/perPage);render();
    status('File '+count(i+1)+' of '+count(entries.length)+' · '+entries[i].error,true);
    const button=[...$('list').querySelectorAll('button')].find(b=>b.dataset.action==='Select again'&&b.dataset.row===String(i));
    focus(button||$('queueTitle'));
    break;
  }
};
$('prev').onclick=()=>{--page;render();focus($('list').querySelector('button'));};
$('next').onclick=()=>{++page;render();focus($('list').querySelector('button'));};
function clearNumberError(){
  $('fileNumber').removeAttribute('aria-invalid');
  $('numberError').textContent='';
}
$('fileNumber').oninput=clearNumberError;
$('jumpFile').onclick=()=>{
  const field=$('fileNumber'),raw=field.value.trim(),number=Number(raw);
  if(!/^[0-9]+$/.test(raw)||!Number.isSafeInteger(number)||number<1||number>entries.length){
    field.setAttribute('aria-invalid','true');
    $('numberError').textContent='Enter a file number from 1 to '+count(entries.length)+'.';
    focus(field);
    return;
  }
  clearNumberError();
  page=Math.floor((number-1)/perPage);render();
  focus($('list').querySelectorAll('li')[(number-1)%perPage].querySelector('button'));
};
$('fileNumber').onkeydown=e=>{
  if(e.key==='Enter'&&!e.isComposing){e.preventDefault();$('jumpFile').click();}
};
function add(files){
  if(busy()){status('Finish or stop the current check before adding files.',true);return;}
  if(!files.length)return;
  if(files.length>0xffffffff-entries.length){
    status('This browser cannot hold this many files. Choose a smaller batch. No files were added.',true);return;
  }
  const next=[];
  let added=0n;
  for(const file of files){
    if(!(file instanceof File)||!Number.isSafeInteger(file.size)||file.size<0){
      status('This browser cannot read the exact file size. No files were added.',true);return;
    }
    next.push({file});added+=BigInt(file.size);
  }
  clearViews();invalidate();
  page=Math.floor(entries.length/perPage);
  if(!entries.length)entries=next;
  else for(const entry of next)entries.push(entry);
  bytes+=added;
  render();status('Files selected. Browse any byte position or choose Sample for a text or table preview.');
}
$('choose').onclick=()=>$('picked').click();
$('picked').onchange=e=>{add(e.target.files);e.target.value='';};
// A File is a snapshot of one moment. Once the file on disk changes, only a new selection can be read.
let replacing=null;
$('repick').onchange=e=>{
  const file=e.target.files[0],index=entries.indexOf(replacing);
  e.target.value='';replacing=null;
  if(!file||busy()||index<0)return;
  if(!(file instanceof File)||!Number.isSafeInteger(file.size)||file.size<0){
    status('This browser cannot read the exact file size. The file was not replaced.',true);return;
  }
  account(entries[index],-1);
  bytes+=BigInt(file.size)-BigInt(entries[index].file.size);
  entries[index]={file};
  clearViews();invalidate();render();
  status('File '+count(index+1)+' selected again: '+readable(file.name)+', '+exactBytes(file.size)+'. Choose '+$('start').textContent+' to check it.');
  focus($('start'));
};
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
  for(const item of e.dataTransfer.items)if(item.webkitGetAsEntry?.()?.isDirectory){
    status('Choose individual files instead of folders.',true);return;
  }
  add(e.dataTransfer.files);
};
$('clear').onclick=()=>{
  if(busy())return;
  entries=[];page=0;replacing=null;bytes=0n;checked=errors=0;copies.clear();
  clearViews();invalidate();$('names').checked=false;
  render();status('Cleared from this tab. Files and downloads are unchanged.');$('choose').focus();
};

function endRun(note,error=false){
  const restore=[$('pause'),$('stop')].includes(document.activeElement);
  release();clearTimeout(run?.paintTimer);run?.worker?.terminate();run=null;render();
  $('activeFile').textContent=$('speed').textContent='';
  status(note,error);
  if(restore)focus($('rate'));
}
function release(){
  if(!job)return;
  clearTimeout(job.timer);job=null;
}
function tick(active){
  clearTimeout(active.timer);
  if(active.paused&&!active.waiting)return;
  active.timer=setTimeout(()=>{
    if(job!==active)return;
    endRun('Reading stopped after two minutes without progress. Check the original file and retry.',true);
  },120000);
}
function runFile(){
  if(!run||job)return;
  if(run.index===run.items.length){
    const failed=entries.length-checked;
    endRun(failed?count(failed)+' unfinished. A file that changed, moved or was deleted after you selected it cannot be read from the old selection. Choose Select again in its row or remove it, then choose Retry unfinished files.':'All checksums are ready.',!!failed);
    return;
  }
  // An empty file (or the last block of a file) may finish before its
  // worker can acknowledge Pause. Respect the request at the boundary.
  if(run.hold){
    $('pause').textContent='Resume';
    $('activeFile').textContent=$('speed').textContent='';
    status('Paused. Resume to check file '+count(run.items[run.index].number)+' of '+count(entries.length)+'.');
    if($('list').contains(document.activeElement))update();else render();
    return;
  }
  const {entry,number}=run.items[run.index++];
  const active={entry,id:run.index,paused:false,bytes:0,t0:performance.now(),pauseMs:0};
  job=active;
  const current=run;
  // For a burst of small files, repaint the progress controls at most ten
  // times per second. Updating the native progress bar for every empty
  // file can force WebKit to wait a frame before delivering the next result.
  function paintFile(){
    current.lastPaint=performance.now();
    active.visible=true;
    $('activeFile').textContent='File '+count(number)+' of '+count(entries.length)+' · '+readable(entry.file.name);
    $('speed').textContent='Starting…';
    $('pause').textContent='Pause';$('pause').disabled=false;
    show('progress',true);$('progress').value=0;
  }
  active.paint=paintFile;
  if(current.items.length<=perPage||active.t0-current.lastPaint>=100||entry.file.size>=2*1024*1024)paintFile();
  else if(current.paintTimer==null){
    // If a small read stalls, identify the file even without a progress event.
    current.paintTimer=setTimeout(()=>{
      current.paintTimer=null;
      if(run===current&&job&&!job.visible)job.paint();
    },100);
  }
  if(current.index===1||active.t0-current.last>500){
    current.last=active.t0;
    if(current.index===1||!$('list').contains(document.activeElement))render();
    else update();
  }
  const finish=(success,digest,reason)=>{
    if(job!==active||run!==current)return;
    account(entry,-1);
    if(success){entry.digest=digest;entry.error='';}
    else{
      entry.tries=(entry.tries||0)+1;
      entry.error=reason==='missing'?'Not found. It was moved, renamed or deleted after you selected it. Select it again.':
        reason==='changed'?'Unreadable. It changed after you selected it, or access to it was lost. Select it again.':
        entry.tries>1?'Still unreadable. Select it again or remove it.':'Reading failed. Retry, or select it again.';
    }
    account(entry,1);
    release();
    // Only first failures count. A file that already failed stays marked and never ends a retry early.
    if(!success&&entry.tries===1&&++current.errors>=3){endRun('Stopped after three files could not be read. Check that their drive or folder is still available. Choose Select again in each unreadable row or remove it, then choose Retry unfinished files.',true);return;}
    // Each worker reply already yields to the event loop. Send the next
    // file directly, keeping at most one file in flight.
    runFile();
  };
  try{
    const w=current.worker??=new Worker(new URL('./byte-worker.js',import.meta.url),{type:'module'});
    w.onerror=w.onmessageerror=event=>{
      event.preventDefault();
      if(job===active)endRun('The local checker stopped. Reload if needed, then try again.',true);
    };
    w.onmessage=({data})=>{
      if(job!==active||run!==current)return;
      if(!data||!Number.isSafeInteger(data.id)||data.id>active.id||data.id<1){
        endRun('The file checker sent an unexpected response. Reload this page and retry.',true);return;
      }
      if(data.id!==active.id)return;
      const {bytes,total,type,digest}=data;
      if(type==='error'){finish(false,'',data.reason);return;}
      if(!Number.isSafeInteger(bytes)||bytes<active.bytes||total!==entry.file.size||bytes>total){finish(false);return;}
      active.bytes=bytes;
      if(type==='done'){finish(bytes===total&&typeof digest==='string'&&/^[a-f0-9]{64}$/.test(digest),digest);return;}
      if(!['progress','paused','resumed'].includes(type)){
        endRun('The file checker sent an unexpected response. Reload this page and retry.',true);return;
      }
      const now=performance.now();
      if(!active.visible){
        if(type==='progress'&&now-current.lastPaint<100)return;
        paintFile();
      }
      if(type==='paused'){
        active.waiting=false;
        active.paused=true;active.hold=now;
        $('pause').textContent='Resume';$('pause').disabled=false;
        // Tiny files can finish between throttled repaints. Flush the last
        // completed count and visible rows as soon as the queue is paused.
        if($('list').contains(document.activeElement))update();else render();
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
      // Update the text node in place. Frequent transfer statistics stay
      // outside the live status and the navigation's child-list observer.
      const meter=$('speed');
      const text=Math.floor(ratio*100)+'% · '+size(bytes)+' of '+size(total)+(speed&&!active.paused?' · '+size(speed)+'/s':'');
      if(meter.firstChild)meter.firstChild.nodeValue=text;
      else meter.textContent=text;
    };
    tick(active);w.postMessage({type:'start',id:active.id,file:entry.file});
  }catch{endRun('This browser could not start the file checker. Try reopening this page.',true);}
}
$('start').onclick=()=>{
  if(busy()||!entries.length)return;
  // Files that have not failed are read first, then earlier failures get one more attempt.
  const items=[];
  for(let i=0;i<entries.length;i++){
    const entry=entries[i];
    if(!entry.digest)items.push({entry,number:i+1});
  }
  items.sort((a,b)=>(a.entry.tries?1:0)-(b.entry.tries?1:0));
  if(!items.length)return;
  invalidate();
  $('progress').value=0;
  run={items,index:0,errors:0,last:0,lastPaint:-Infinity,hold:false,worker:null};
  status('Reading locally. Leave this tab open.');
  runFile();
  if(run)focus($('pause'));
};
$('pause').onclick=()=>{
  if(!run||job?.waiting)return;
  if(!job){
    if(!run.hold)return;
    run.hold=false;run.last=run.lastPaint=-Infinity;
    status('Reading locally. Leave this tab open.');
    runFile();
    return;
  }
  if(!job.visible)job.paint();
  run.hold=!job.paused;
  job.waiting=true;
  tick(job);
  try{run.worker.postMessage({type:run.hold?'pause':'resume',id:job.id});}
  catch{endRun('The local checker stopped. Restart to check unfinished files.',true);}
};
$('stop').onclick=()=>{if(run)endRun('Stopped. Completed checksums remain. Restart to check unfinished files from the beginning.');};
window.addEventListener('beforeunload',event=>{if(busy()){event.preventDefault();event.returnValue='';}});
function* entriesForList(){
  for(const {file,digest} of entries)yield {size:file.size,name:file.name,digest};
}
function report(text,error=false){
  message('result',text,error);focus($('result'));
}
// Large list operations run off the UI thread. Only a page of differences
// crosses back to the document, and a changed selection cancels all replies.
let listWorker=null, listTimer, listReader=null, listSaving=false;
function stopList(){
  ++compareId;
  clearTimeout(listTimer);
  listWorker?.terminate();
  listWorker=null;
  listReader?.abort();listReader=null;
  listSaving=false;
  $('names').disabled=$('saveList').disabled;
  $('cancelList').hidden=true;
}
$('cancelList').onclick=()=>{
  stopList();report('List operation stopped. Your completed checksums are unchanged.');
};
function showComparison(result,source,fetchRows){
  const {matched,missing,extra,mediaGrabBytes}=result;
  const receipt=mediaGrabBytes!==undefined;
  if(receipt&&entries.length!==1){
    stopList();
    report('A MediaGrab receipt covers one file. You selected '+count(entries.length)+'. Keep only the file you want to check and choose the receipt again.',true);
    return;
  }
  const from=receipt?'MediaGrab receipt for one file. ':source?'Checked against '+brief(source)+'. ':'';
  if(!missing&&!extra){
    report(from+(receipt?
      'Exact match. The SHA-256 and byte count ('+exactBytes(mediaGrabBytes)+') match. This unsigned receipt cannot verify the source or check time.':
      'Exact match. '+count(matched)+' of '+count(matched)+' checksums match, including duplicate copies.'));
    return;
  }
  const totals=count(matched)+' matched, '+count(missing)+' missing, '+count(extra)+' extra.';
  const summary=el('span',from+(receipt?
    (mediaGrabBytes===entries[0].file.size?'The SHA-256 differs despite the same byte count.':
      'Size mismatch. The receipt expects '+exactBytes(mediaGrabBytes)+' and the selected file has '+exactBytes(entries[0].file.size)+'.'):
    'Different files. '+totals+' Checksums and any listed sizes must match. Filenames can differ.'));
  const resultNode=$('result');
  resultNode.replaceChildren(summary);resultNode.dataset.error='yes';resultNode.hidden=false;
  // One unmatched pair can be explained without guessing which of several
  // duplicates go together. Worker replies can arrive in either order.
  let expected,selected;
  function explainPair(group,item){
    if(receipt||missing!==1||extra!==1)return;
    if(group==='missing')expected=item;
    else selected=entries[item];
    if(!selected||expected?.size==null||expected.digest!==selected.digest||expected.size===selected.file.size)return;
    summary.textContent=from+'Size mismatch. '+totals+' The checksum matches. The list expects '+
      exactBytes(expected.size)+' and the selected file has '+exactBytes(selected.file.size)+'. Check the original list before relying on this copy.';
  }
  function list(group,label,total){
    if(!total)return;
    const details=el('details');
    details.append(el('summary',label+' ('+count(total)+')'));
    let page=0;
    const lastPage=Math.ceil(total/12)-1;
    const container=el('div'),position=el('span'),controls=el('div');
    controls.className='controls';
    controls.setAttribute('role','group');controls.setAttribute('aria-label',label+' pages');
    function button(name,destination){
      const b=el('button',name);
      b.onclick=()=>{page=destination();present();focus(details.querySelector('summary'));};
      return b;
    }
    const first=button('First page',()=>0),prev=button('Previous',()=>page-1);
    const next=button('Next',()=>page+1),last=button('Last page',()=>lastPage);
    controls.append(first,prev,position,next,last);
    function present(){
      first.disabled=prev.disabled=page===0;
      last.disabled=next.disabled=page===lastPage;
      position.textContent='Page '+count(page+1)+' of '+count(lastPage+1);
      container.replaceChildren();
      fetchRows(group,page,items=>{
        for(const item of items){
          explainPair(group,item);
          const line=el('p');
          if(group==='extra'){
            const e=entries[item];
            line.append('File '+count(item+1)+' · ',el('bdi',brief(e.file.name)),' · '+e.digest+' · Selected '+exactBytes(e.file.size));
          }else{
            line.append((item.line?'List line '+count(item.line):'List entry '+count(item.index+1))+' · ');
            if(item.name)line.append(el('bdi',brief(item.name)),' · ');
            line.append(item.digest);
            if(item.size!=null)line.append(' · Expected '+exactBytes(item.size));
          }
          container.append(line);
        }
      });
    }
    present();details.append(container);
    if(lastPage)details.append(controls);
    $('result').append(details);
  }
  list('missing','Missing from this selection',missing);
  list('extra','Extra in this selection',extra);
  focus(resultNode);
}
function compare(expected,source='',mediaGrabBytes){
  const job=matchQueue(expected,mediaGrabBytes);
  job.add(entriesForList());
  showComparison(job.finish(),source,(group,page,display)=>display(job.rows(group,page)));
}
function download(raw,type,name){
  const url=URL.createObjectURL(new Blob([raw],{type}));
  const link=el('a');link.href=url;link.download=name;
  try{document.body.append(link);link.click();}
  finally{link.remove();setTimeout(()=>URL.revokeObjectURL(url),90000);}
}
const stamp=()=>new Date().toISOString().replace(/[:.]/g,'-');
function saveResult(mode,raw,names,distinct){
  if(mode==='json'){
    download(raw,'application/json','dnase-checksums-'+stamp()+'.json');
    report('Download requested '+(names?'with':'without')+' filenames. Confirm it was saved and choose the downloaded list to check it.');
  }else{
    download(raw,'text/plain;charset=utf-8','SHA256SUMS-'+stamp()+'.txt');
    const repeats=entries.length-distinct;
    report('SHA256SUMS download requested. It contains the filenames. To check copies, run sha256sum -c on it from the folder that holds them.'+
      (repeats?' '+count(repeats)+' of the filenames '+(repeats===1?'repeats':'repeat')+' an earlier one. sha256sum finds files by name, so keep files that share a name in separate folders with separate lists.':''));
  }
}
function listError(mode,error){
  if(mode==='check')return report(error.message||'Could not read the checksum list. Select it again.',true);
  if(error.code==='size')return report('The checksum list would exceed 32 MiB. Try a smaller batch or a JSON list without filenames.',true);
  report('Could not save the checksum list. Check the filenames or try a smaller batch.',true);
}
function backgroundList(mode,names,file,retried=false){
  const rows={};
  let offset=0;
  const ticket=compareId;
  function failed(){
    if(ticket!==compareId)return;
    stopList();
    report('The list operation stopped. Your checksums are unchanged. Try again or use a smaller batch.',true);
  }
  function unavailable(){
    if(ticket!==compareId)return;
    stopList();
    report('The list helper could not start. Your completed checksums are unchanged. Check your connection and try again.',true);
  }
  function arm(){
    clearTimeout(listTimer);
    listTimer=setTimeout(failed,120000);
  }
  let worker,responded=false;
  try{worker=listWorker=new Worker(new URL('./file-list.js',import.meta.url),{type:'module'});}
  catch{return unavailable();}
  try{
    worker.onmessageerror=failed;
    worker.onerror=event=>{
      if(ticket!==compareId||worker!==listWorker)return;
      if(responded)return failed();
      event.preventDefault();
      if(retried)return unavailable();
      // A long local check can outlive the connection used to load this module.
      // Retire the entire attempt before retrying. A comparison must read the
      // File again because its first buffer may already have been transferred.
      stopList();
      backgroundList(mode,names,file,true);
    };
    worker.onmessage=({data})=>{
      if(ticket!==compareId||worker!==listWorker)return;
      responded=true;
      clearTimeout(listTimer);
      try{
        if(data.type==='next'){
          const batch=[];
          const end=Math.min(offset+1024,entries.length);
          for(;offset<end;offset++){
            const {digest,file}=entries[offset];
            batch.push(names?{digest,size:file.size,name:file.name}:{digest,size:file.size});
          }
          arm();
          worker.postMessage({type:'batch',items:batch,end:offset===entries.length});
        }else if(data.type==='saved'){
          stopList();
          try{saveResult(mode,data.bytes,names,data.distinct);}
          catch{listError(mode,{});}
        }else if(data.type==='compared'){
          $('cancelList').hidden=true;
          if(!data.missing&&!data.extra)stopList();
          showComparison(data,file.name,(group,page,display)=>{
            if(worker!==listWorker)return;
            rows[group]={page,display};arm();
            worker.postMessage({type:'rows',group,page});
          });
        }else if(data.type==='rows'){
          if(rows[data.group]?.page===data.page){
            rows[data.group].display(data.items);
            delete rows[data.group];
          }
          if(Object.keys(rows).length)arm();
        }else{
          stopList();listError(mode,data);
        }
      }catch{failed();}
    };
    message('result',retried?'Restarting the list helper…':
      mode==='check'?'Comparing the list on this device…':'Preparing the list on this device…');
    $('cancelList').hidden=false;
    arm();
    if(mode==='check'){
      const reader=listReader=new FileReader();
      reader.onerror=failed;
      reader.onload=()=>{
        if(ticket!==compareId||worker!==listWorker)return;
        listReader=null;
        try{
          const raw=reader.result;
          if(raw.byteLength!==file.size)return failed();
          arm();
          worker.postMessage({type:'start',mode,bytes:new Uint8Array(raw)},[raw]);
        }catch{failed();}
      };
      reader.readAsArrayBuffer(file);
    }else{
      listSaving=true;
      $('names').disabled=true;
      worker.postMessage({type:'start',mode,names});
    }
  }catch{failed();}
}
function saveList(mode){
  if($(mode==='json'?'saveList':'saveSums').disabled)return;
  stopList();
  const names=mode==='sums'||$('names').checked;
  if(entries.length>=8192)return backgroundList(mode,names);
  try{
    const raw=mode==='sums'?encodeSums(entriesForList()):encodeList(entriesForList(),names);
    const distinct=mode==='sums'?new Set(entries.map(e=>e.file.name)).size:null;
    saveResult(mode,raw,names,distinct);
  }catch(error){listError(mode,error);}
}
$('saveList').onclick=()=>saveList('json');
$('saveSums').onclick=()=>saveList('sums');
$('loadList').onclick=()=>$('expectedList').click();
$('expectedList').onchange=async event=>{
  const file=event.target.files[0];event.target.value='';
  if(!file||$('loadList').disabled)return;
  stopList();
  const ticket=compareId;
  $('digest').value='';
  if(file.size>MAX_BYTES){
    report('This list is '+count(file.size)+' bytes. A checksum list can be up to 32 MiB, which is '+count(MAX_BYTES)+' bytes. Split it into smaller lists and check each part.',true);return;
  }
  if(file.size>2*1024*1024||entries.length>=8192)return backgroundList('check',false,file);
  message('result','Reading the checksum list…');
  let raw;
  try{
    raw=await file.arrayBuffer();
    if(raw.byteLength!==file.size)throw Error();
  }catch{if(ticket===compareId)report('The list file could not be read. If it changed after you chose it, choose it again.',true);return;}
  if(ticket!==compareId)return;
  try{
    const expected=decodeChecksumFile(new Uint8Array(raw));
    compare(expected.entries,file.name,expected.mediaGrabBytes);
  }
  catch(error){report(explainListError(error),true);}
};
$('digest').oninput=()=>{stopList();show('result',false);};
$('compare').onclick=()=>{
  stopList();
  const text=$('digest').value.trim();
  if(!/^[0-9a-fA-F]{64}$/.test(text)){report('Enter exactly 64 hexadecimal characters.',true);return;}
  compare(decodeList(text));
};
$('digest').onkeydown=e=>{if(e.key==='Enter')$('compare').click();};
$('status').dataset.started='true';$('names').checked=false;
$('digest').value='';render();status('Free to use. This tab keeps your selection only while it is open.');
