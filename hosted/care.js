import {BUILD, VERSION, REPORT_BYTES, workspaceRevision, hasVisibleText} from './core/workspace.js';
import {workerChannel} from './worker-channel.js';

const $ = id => document.getElementById(id);
const show = (id,shown) => { $(id).hidden = !shown; };
const say = (id,text) => { if ($(id).textContent !== text) $(id).textContent = text; };
const jump = id => {
  const target = $(id);
  target.focus({preventScroll:true});
  target.scrollIntoView({block:'center',behavior:'instant'});
};
const length = text => new TextEncoder().encode(text).length;
const unfinished = () => $('labelInput').value.length > 0;
// The field's maxlength. The stored limit is 160 UTF-8 bytes, which can be fewer characters.
export const LABEL_CHARACTERS = 160;

export function labelError(value) {
  if (!hasVisibleText(value)) return 'Enter a label with visible text. Spaces and invisible characters do not count.';
  if (/[\p{Cc}\p{Cs}\p{Bidi_Control}\u2028\u2029]/u.test(value)) return 'Remove control characters or line breaks.';
  const excess = length(value)-160;
  return excess > 0 ? 'Shorten this label by '+excess+' UTF-8 byte'+(excess===1?'':'s')+'.' : '';
}

// True for a DNAse notes file under any name. Only small non-workspace files are read.
export async function isNotesFile(file) {
  if (/\.dnase$/i.test(file.name) || file.size > 2 * 1024 * 1024) return false;
  try {
    return JSON.parse(new TextDecoder('utf-8', {fatal:true}).decode(await file.arrayBuffer()))?.kind === 'dnase-notes';
  } catch { return false; }
}

export function mountCare({current, opening, reopen}) {
  let practice = null, task = null, revision = null, checkedFile = null;
  const copy = $('copyPanel');
  function focusResult() {
    if (document.activeElement !== document.body && !copy.contains(document.activeElement) &&
        !['verifyBtn','practiceAction'].includes(document.activeElement.id)) return;
    copy.focus({preventScroll:true});
    copy.scrollIntoView({block:copy.offsetHeight > innerHeight * .65 ? 'start' : 'center',behavior:'instant'});
  }
  say('webBuild',BUILD);
  say('fileVersion',VERSION);
  function practiceStep() {
    const a = current();
    if (!practice || !a?.example) return 0;
    if (!a.history.items.some(note=>!practice.before.has(note.id))) return 1;
    if (practice.exported !== revision) return 2;
    if (practice.verified !== revision) return 3;
    return 4;
  }
  function progress() {
    const stage = practiceStep();
    const active = current();
    const locked = opening() || !active;
    $('practiceAction').disabled = locked || !!active?.reader.closed || (!!task && stage===3);
    $('nextPractice').disabled = locked;
    say('practiceStatus',['Optional','1 of 3','2 of 3','3 of 3','Verified'][stage]);
    say('practiceAction',[active && !active.example?'Switch to example':'Start practice','Write a note','Go to export','Choose download','Finish practice'][stage]);
    const firstStep = active && !active.example
      ? 'The example will replace the current workspace. Back up your file first.'
      : 'Use a fictional label. No information is sent to an account.';
    say('practiceHelp',[firstStep,'Write a note such as “Review later” and choose Add annotation.',
      'Export a workspace to include your added note and the original file.',
      'Select the .dnase file you just saved. Your open work stays in place.',
      'Your downloaded workspace matches the open file and all added notes.'][stage]);
    for (const [i,el] of [...$('practiceSteps').children].entries()) {
      el.classList.toggle('done',stage>i+1);
      if (stage===i+1) el.setAttribute('aria-current','step');
      else el.removeAttribute('aria-current');
    }
    show('endPractice',stage>0 && stage<4);
    show('practiceTip',stage===1 || stage===2);
    show('nextPractice',stage===2);
    say('tipText',stage===1?'Practice · Type a short label and choose Add annotation.':'Your note is in the example. Save a portable copy next.');
  }
  function stopPractice() {
    practice = null;
    progress();
    $('practice').open = false;
    $('practice').querySelector('summary').focus();
  }
  $('endPractice').onclick = stopPractice;
  $('nextPractice').onclick = ()=>jump('exportWorkspaceBtn');
  $('practiceAction').onclick = () => {
    const a=current();
    if (opening() || !a) return;
    if (!a.example) { $('sampleBtn').click(); return; }
    switch (practiceStep()) {
      case 0:
        practice={before:new Set(a.history.items.map(note=>note.id))};
        progress();
        jump('labelInput'); break;
      case 1: jump('labelInput'); break;
      case 2: jump('exportWorkspaceBtn'); break;
      case 3: $('verifyBtn').click(); break;
      case 4: stopPractice(); break;
    }
  };
  let clipped=false;
  // maxlength cuts a long paste without saying so. Say so.
  $('labelInput').addEventListener('paste',event=>{
    const field=event.target, pasted=event.clipboardData?.getData('text') ?? '';
    const room=LABEL_CHARACTERS-field.value.length+(field.selectionEnd-field.selectionStart);
    clipped=pasted.length>room;
  });
  function label(event) {
    const value=$('labelInput').value, n=length(value), error=labelError(value);
    const a=current();
    const cut=clipped && event?.type==='input';
    clipped=false;
    say('labelBytes',n+' of 160 UTF-8 bytes');
    say('labelProblem',value?(error || (cut?'The pasted text was longer than '+LABEL_CHARACTERS+' characters and was cut to fit. Check the label.':'')):'');
    $('labelInput').setAttribute('aria-invalid',String(!!value && !!error));
    $('addBtn').disabled = opening() || !a || a.reader.closed || !!error;
    const count=a?.history.items.length ?? 0;
    say('exportSummary',count+' added annotation'+(count===1?'':'s')+'. '+
      (unfinished()?'Your unfinished label will be left out. ':'')+'Undo history stays in this tab.');
  }
  $('labelInput').addEventListener('input',label);
  function resetCheck() {
    if (task) { task.reader.close(); task=null; }
    checkedFile=null;
    copy.hidden=true;
    show('reopenCopy',false);
    $('verifyBtn').disabled=opening();
  }
  function refresh(replaced=false) {
    const a=current();
    const next=a?workspaceRevision({filename:a.filename,sourceBytes:a.source.size,
      sha256:a.index.sha256,annotations:a.history.items}):null;
    if (replaced || next!==revision) {
      resetCheck();
      if (replaced) practice=null;
      else if (practice) { practice.exported=null; practice.verified=null; }
      revision=next;
      say('noteRevision',revision || 'Open a file first');
    }
    $('verifyBtn').disabled=opening()||!!task;
    $('reopenCopy').disabled=opening();
    $('retryCheck').disabled=opening();
    label();
    progress();
  }
  function result(message,detail,problem=false) {
    copy.hidden=false;
    copy.dataset.state=problem?'problem':'done';
    say('copyStatus',message);
    say('copyDetail',detail);
    for (const key of ['copyProgress','stopCheck','extendCheck','retryCheck','reopenCopy']) show(key,false);
    $('verifyBtn').disabled=opening();
  }
  function cancel() {
    const t=task;
    if (!t) return;
    t.reader.close();
    task=null;
    checkedFile=null;
    result('Verification cancelled.','No changes were made to the open workspace.');
    progress();
    jump('verifyBtn');
  }
  $('stopCheck').onclick=cancel;
  $('extendCheck').onclick=()=>{task?.reader.keepWaiting();$('stopCheck').focus();};
  $('retryCheck').onclick=()=>$('verifyBtn').click();
  $('reopenCopy').onclick=()=>{ if (checkedFile && !opening()) void reopen(checkedFile); };
  $('verifyBtn').onclick=()=>$('verifyInput').click();
  $('verifyInput').onchange = event => {
    const file=event.target.files[0];
    event.target.value='';
    if (file) void check(file);
  };
  function notesChosen() {
    result('This is a notes file, not a backup.','It holds annotations without the original file. Open the original file, then use Import file to attach these notes.',true);
    show('retryCheck',true);
    focusResult();
  }
  async function check(file) {
    if (opening() || task) return;
    resetCheck();
    // The file name can be changed after download. The content decides.
    if (/\.dnase-notes\.json$/i.test(file.name) || await isNotesFile(file)) {
      if (opening() || task) return;
      notesChosen();
      return;
    }
    if (opening() || task) return;
    if (!/\.(?:json|dnase)$/i.test(file.name) || (/\.json$/i.test(file.name) && file.size>REPORT_BYTES)) {
      result('Choose a workspace or report.', 'Verification accepts a .dnase file or a workbench JSON report up to 320 MiB.',true);
      show('retryCheck',true);
      focusResult();
      return;
    }
    checkedFile=file;
    const chosen=revision;
    const t={};
    result('Checking your download…','You can cancel at any time. This does not replace your open work.');
    show('stopCheck',true);
    $('verifyBtn').disabled=true;
    $('copyProgress').removeAttribute('value');
    show('copyProgress',true);
    jump('stopCheck');
    try {
      t.reader=workerChannel(new Worker(new URL('./backup-worker.js',import.meta.url),{type:'module'}),
        percent=>{if (task===t) $('copyProgress').value=percent;},()=>{},
        {onStall:slow=>{
          if(task!==t)return;
          show('extendCheck',slow);
          say('copyStatus',slow?'Verification is taking longer than expected. You can keep waiting or cancel.':'Checking your download…');
        }});
      task=t;
      progress();
      const answer=await t.reader.call('verify',{file});
      if(task!==t || revision!==chosen)return;
      if (answer.kind==='notes') { checkedFile=null; notesChosen(); return; }
      const a=current();
      const isReport=answer.kind==='report';
      const legacy=answer.state!=='verified';
      const match=!legacy && !!a && answer.revision===chosen && answer.sha256===a.index.sha256;
      if (legacy) {
        result(isReport?'Older report without an integrity check.':'Original file checked. Notes are unchecked.',
          'An older format cannot confirm that the notes are intact. Review the original before relying on this copy.',true);
      } else {
        const kind=isReport?'Report':'Workspace';
        const title=match?kind+' verified against the open file and added notes.':
          (!answer.revision?'Report checksum verified. Revision comparison unavailable.':
           !a?kind+' checksum verified.':kind+' passed its checks but differs from the open version.');
        const detail=[answer.build,answer.createdUTC,answer.count+' added annotation'+(answer.count===1?'':'s')].join(' · ');
        const explanation=isReport?'A report cannot restore your workspace.':
          match?'This copy contains the original file and committed notes.':'The open workspace has not been replaced.';
        result(title,detail+'. '+explanation+' Unfinished text is excluded from comparisons.',!!a&&!match&&!!answer.revision);
        if (match && !isReport) {
          a.saved=JSON.stringify(a.history.items);
          say('exportStatus','Workspace verified. Keep this copy and the original file.');
          $('exportStatus').classList.remove('error');
          if (practice?.exported===chosen) practice.verified=chosen;
          progress();
          if(practiceStep()===4) say('copyStatus','Practice complete. Your saved workspace matches the original file and added notes.');
          show('reopenCopy',true);
        }
      }
      focusResult();
    } catch (error) {
      if (task && task!==t) return;
      if (task===null && t.reader) return;
      result('Could not verify this file.',error.message+' The open workspace is unchanged.',true);
      show('retryCheck',true);
      focusResult();
    } finally {
      if (task===t) task=null;
      t.reader?.close();
      progress();
    }
  }
  return {
    refresh,
    beforeOpen:resetCheck,
    includeCommittedOnly:()=>!unfinished() || confirm('Leave the unfinished label out of this download? Choose Cancel to return and add it. The text will remain in this tab.'),
    exported:()=>{
      if (practiceStep()===2 || practiceStep()===3) {
        practice.exported=revision;
        progress();
        jump('verifyBtn');
        say('exportStatus','Practice · Once your file is saved, choose Verify download and select the .dnase copy.');
      }
    }
  };
}
