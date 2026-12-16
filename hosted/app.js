import { History, packWorkspace, unpackWorkspace, validateFilename, validateRestore, makeReport } from './core/workspace.js';
import { mountRecovery, recoverNotes } from './device-draft.js';
import { workerChannel } from './worker-channel.js';
import { mountCare, labelError } from './care.js';

const $ = id => document.getElementById(id);
const fmt = n => n.toLocaleString('en-US');
const PAGE = 240, ROW = 40;
let active = null, pending = null, page = 0, current = 0, selection = [1, 1], paint = 0;
const display = (id, text) => { $(id).textContent = text; };
const status = (text, error = false) => { display('status', text); $('status').classList.toggle('error', error); };
const exportStatus = (text, error = false) => { display('exportStatus', text); $('exportStatus').classList.toggle('error', error); };
const element = (tag, cls, text = '') => { const el = document.createElement(tag); el.className = cls; el.textContent = text; return el; };
const record = () => active?.index.records[current];
const hasDraft = () => $('labelInput').value.length > 0;
const dirty = () => active && (hasDraft() || JSON.stringify(active.history.items) !== active.saved);
window.addEventListener('beforeunload', e => { if (dirty() || recovery.pending) { e.preventDefault(); e.returnValue = ''; } });
const care = mountCare({current:()=>active, opening:()=>!!pending, reopen:file=>openInput(file)});

const recovery = mountRecovery({
  capture: () => {
    let range, selectionValid=true;
    try { range = readSelection(); } catch { range = selection; selectionValid=false; }
    return {
      index: active.index, items: active.history.items, example: active.example,
      label: $('labelInput').value, current, range, selectionValid,
    };
  },
  restore: (file, draft) => openInput(file, draft),
});
for (const id of ['labelInput', 'startInput', 'endInput']) $(id).addEventListener('input', recovery.changed);

let stalled=null;
function dismissReader() { stalled=null; $('readerNotice').hidden=true; }
function readerNotice(reader,token,failed=false) {
  if (pending && pending!==token) return;
  if (pending!==token && active?.reader!==reader && !token.retry) return;
  stalled={reader,token};
  $('readerNotice').hidden=false;
  $('readerWait').hidden=failed;
  $('readerStop').hidden=failed;
  display('readerText',failed?'Reading stopped. You can retry without replacing your open notes.':
    'No progress for 30 seconds. Keep waiting, retry or cancel. Two minutes of silence stops the reader.');
}
$('readerWait').onclick=()=>{stalled?.reader?.keepWaiting(); $('status').focus();};
$('readerStop').onclick=()=>{
  if (!stalled) return;
  const {reader,token}=stalled;
  if(pending===token){$('cancelBtn').click();return;}
  if(active?.reader===reader){
    ++paint;reader.close();busy(false);readerNotice(reader,token,true);
    showUnavailable();
    status('Read cancelled. Notes are still available to export.');
    $('readerRetry').focus();
  }
};
$('readerRetry').onclick=()=>{
  if(!stalled)return;
  const {reader,token}=stalled;
  if (pending===token) $('cancelBtn').click();
  if (pending) return;
  if (token.reconnect || active?.reader===reader) void reconnect();
  else if (token.draft) {
    dismissReader();
    status('Resume the stored draft again to check the latest version.');
    $('deviceDraft').open=true;
    $($('draftPicker').hidden?'resumeDraft':'chooseDraft').focus();
  } else void openInput(token.file);
};
async function reconnect() {
  if (!active || pending) return;
  if (recovery.pending) { status('Please wait for the current save, then retry.'); return; }
  const owner=active;
  const token={controller:new AbortController(),reader:null,reconnect:true};
  ++paint;
  dismissReader();
  pending=token;
  busy(true);
  $('progress').value=0;
  status('Reopening the same local file. Your notes will stay in place.');
  try {
    token.reader=channel(token);
    const index=await token.reader.call('open',{source:owner.source});
    if(pending!==token)return;
    if(index.sha256!==owner.index.sha256)throw Error('The input has changed. Keep the current tab open.');
    owner.reader.close();
    owner.reader=token.reader;token.reader=null;
    status('Reader restored. Your work was preserved.');
    void draw();
  } catch(error) {
    if(pending===token){
      owner.reader.close();
      showUnavailable();
      status(error.message,true);
    }
  } finally {
    token.reader?.close();
    if(pending===token){
      pending=null;busy(false);
      if (owner.reader.closed) readerNotice(owner.reader,{},true);
    }
  }
}
function showUnavailable(){
  $('sequence').style.removeProperty('min-height');
  $('sequence').replaceChildren();
  $('sequenceEmpty').classList.add('is-visible');
  display('pageLabel','Page unavailable');
}
// One isolated worker per candidate input. Only a validated candidate replaces the open workspace.
function channel(token) {
  const worker = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });
  const reader = workerChannel(worker, (percent, chunkBytes) => {
    if (pending !== token) return;
    $('progress').value = percent;
    if (!Number.isFinite(chunkBytes)) { display('readBudget', 'Reading locally'); return; }
    const step = chunkBytes === 1024 * 1024 ? '1 MiB' : (chunkBytes / 1024) + ' KiB';
    display('readBudget', 'Adaptive reads · up to ' + step + ' at a time');
    if (percent % 10 === 0) status(`Indexing locally · ${percent}%`);
  }, error => {
    if (active?.reader !== reader || pending) return;
    ++paint;
    showUnavailable();
    busy(false); readerNotice(reader,token,true);
    const draft = hasDraft() ? ' Copy your draft label first.' : '';
    status(`${error.message}${draft} Export your workspace to keep edits, then reopen it.`, true);
  },{onStall:slow=>{
    if(slow) readerNotice(reader,token);
    else if(stalled?.reader===reader)dismissReader();
  }});
  return reader;
}
function updatePagination() {
  const blocked = !!pending || !active || active.reader.closed;
  $('prevPage').disabled = blocked || page === 0;
  $('nextPage').disabled = blocked || (page + 1) * PAGE >= record().length;
}
function busy(value) {
  recovery.setBusy(value, !!active);
  $('readBudget').hidden = !value;
  if (value) display('readBudget', 'Choosing a read size…');
  $('cancelBtn').hidden = !value; $('progress').hidden = !value;
  for (const id of ['importBtn','sampleBtn','fileInput']) $(id).disabled = value;
  for (const id of ['exportWorkspaceBtn','exportReportBtn']) $(id).disabled = value || !active;
  const blocked = value || !active || active.reader.closed;
  for (const id of ['recordSelect','applyIntervalBtn','addBtn','startInput','endInput']) $(id).disabled = blocked;
  $('labelInput').disabled = value || !active;
  $('labelInput').readOnly = blocked;
  $('annotationList').inert = blocked;
  $('undoBtn').disabled = blocked || !active.history.canUndo;
  $('redoBtn').disabled = blocked || !active.history.canRedo;
  updatePagination();
  care.refresh();
  if (!active && !value) $('sequenceEmpty').classList.add('is-visible');
}
async function sampleInput(signal) {
  const get = async name => { const r = await fetch(new URL(`./examples/${name}`, import.meta.url), { signal }); if (!r.ok) throw Error('Example assets are unavailable. Import a local FASTA instead.'); return r; };
  const [f, meta] = await Promise.all([get('atlas.fasta'), get('atlas.expected.json')]);
  const data = await meta.json();
  return { sourceBlob: await f.blob(), filename: data.filename, sha256: data.sha256, annotations: data.annotations };
}
async function openInput(file = null, draft = null) {
  if (pending) return;
  if (recovery.pending) { status('Wait for the local draft operation to finish, then try again.'); return; }
  if (dirty() && !confirm('Replace this workspace and discard unsaved changes? To keep them, cancel, add any draft label and export the workspace.')) return;
  const initiator = document.activeElement;
  const restoreFocus = ['sampleBtn','importBtn','practiceAction','reopenCopy','readerRetry'].includes(initiator?.id);
  care.beforeOpen(); dismissReader();
  const token = { controller: new AbortController(), reader: null, file, draft }; pending = token;
  $('progress').value = 0; busy(true); status('Opening local input…');
  try {
    let candidate, verify = false;
    if (!file) {
      const timer = setTimeout(() => token.controller.abort(), 20000);
      try { candidate = await sampleInput(token.controller.signal); verify = true; }
      catch (error) {
        if (token.controller.signal.aborted) throw Error('Example download timed out. Retry with Reset example or choose a local file.');
        throw error;
      } finally { clearTimeout(timer); }
    }
    else if (/\.dnase$/i.test(file.name)) { candidate = await unpackWorkspace(file); verify = true; }
    else { candidate = { sourceBlob: file, filename: file.name, annotations: [] }; }
    if (pending !== token) return;
    validateFilename(candidate.filename);
    token.reader = channel(token);
    const index = await token.reader.call('open', { source: candidate.sourceBlob });
    if (pending !== token) return;
    const original = verify ? validateRestore(candidate, index) : new History([], index.records);
    const history = draft ? new History(recoverNotes(draft, index), index.records) : original;
    active?.reader.close();
    active = { index, history, reader: token.reader, source: candidate.sourceBlob, filename: candidate.filename, example: !file, saved: JSON.stringify(original.items) };
    token.reader = null; current = draft?.current ?? 0; page = 0;
    recovery.replaced(!!draft);
    $('legacy').hidden = candidate.metadataIntegrity!=='legacy-unchecked';
    $('labelInput').value = draft?.label ?? '';
    care.refresh(true);
    exportStatus('Ready to export locally');
    $('recordSelect').replaceChildren(...index.records.map((r, i) => { const o = document.createElement('option'); o.value = String(i); o.textContent = r.id; return o; }));
    $('recordSelect').value = String(current);
    display('fileLabel', `${candidate.filename} · ${fmt(index.records.length)} record${index.records.length === 1 ? '' : 's'}`);
    display('sampleMeta',file ? 'Imported locally · read-only sequence' : 'Bundled example · read-only sequence');
    display('digest', index.sha256); $('digest').title = 'SHA-256 of the exact original FASTA bytes';
    const first = history.items.find(a => a.recordId === record().id);
    selection = draft ? draft.range : first ? [first.start, first.end] : [1, Math.min(20, record().length)];
    page = Math.floor((selection[0] - 1) / PAGE); syncRange(); refresh();
    status(draft ? 'Draft restored. Export a workspace to keep a backup.' : file ? 'Local workspace ready.' : 'Illustrative dataset loaded.');
  } catch (error) {
    if (pending===token) {
      status('Could not open input: '+error.message+(active?' The open workspace is unchanged.':''),true);
      if (token.reader?.closed) token.retry=true;
    }
  }
  finally {
    token.reader?.close();
    if (pending === token) {
      const returnFocus = document.activeElement === $('cancelBtn');
      pending = null;
      busy(false);
      if(token.retry) readerNotice(null,token,true);
      else if (active?.reader.closed) readerNotice(active.reader,{},true);
      if (draft && $('draftPicker').hidden) $('rememberDraft').focus();
      else if (returnFocus) $('importBtn').focus();
      else if (restoreFocus && document.activeElement === document.body) {
        const next = initiator.id === 'reopenCopy' ? $('status') :
          initiator.id === 'readerRetry' && $('readerNotice').hidden ? $('importBtn') : initiator;
        next.focus();
      }
    }
  }
}
$('cancelBtn').onclick = () => {
  if (!pending) return;
  const token = pending;
  pending = null;
  dismissReader();
  token.controller.abort();
  token.reader?.close();
  busy(false);
  if (active?.reader.closed) readerNotice(active.reader,{},true);
  if (token.reconnect && active && !active.reader.closed) void draw();
  status(active ? 'Import cancelled. The open workspace was kept.' : 'Import cancelled.');
  $('importBtn').focus();
};
$('sampleBtn').onclick = () => openInput();
$('importBtn').onclick = () => $('fileInput').click();
$('fileInput').onchange = e => { const [file] = e.target.files; e.target.value = ''; if (file) openInput(file); };
function syncRange() { $('startInput').value = selection[0]; $('endInput').value = selection[1]; display('selectionLabel', `${fmt(selection[0])}–${fmt(selection[1])} · ${fmt(selection[1] - selection[0] + 1)} bp`); }
function readSelection() {
  const a = $('startInput').valueAsNumber, b = $('endInput').valueAsNumber;
  if (!Number.isSafeInteger(a) || !Number.isSafeInteger(b) || a < 1 || b < a || b > record().length) throw Error(`Enter whole coordinates from 1 to ${fmt(record().length)}, with start ≤ end.`);
  return [a, b];
}
function setRange(range) { selection = range; page = Math.floor((range[0] - 1) / PAGE); syncRange(); }
function applyRange(range) { setRange(range); void draw(); recovery.changed(); }
$('intervalForm').onsubmit = e => {
  e.preventDefault();
  if ($('applyIntervalBtn').disabled) return;
  try { applyRange(readSelection()); status('Interval applied.'); }
  catch (error) { status(error.message, true); }
};
$('prevPage').onclick = () => { if (!active || page <= 0) return; page--; void draw(); };
$('nextPage').onclick = () => { if (!active || (page + 1) * PAGE >= record().length) return; page++; void draw(); };
$('recordSelect').onchange = () => {
  const next = Number($('recordSelect').value);
  if (current === next) return;
  if (hasDraft() && !confirm('Switch records and discard the draft annotation label?')) {
    $('recordSelect').value = String(current);
    return;
  }
  $('labelInput').value = '';
  current = next; page = 0;
  selection = [1, Math.min(20, record().length)];
  syncRange(); refresh(); care.refresh(); recovery.changed();
};
async function draw() {
  const seq = ++paint, r = record(); if (!r) return;
  const start = 1 + page * PAGE, end = Math.min(start + PAGE - 1, r.length);
  updatePagination();
  // Preserve keyboard focus position below the view while its rows refresh.
  const previousHeight = $('sequence').getBoundingClientRect().height;
  if (previousHeight) $('sequence').style.minHeight = previousHeight+'px';
  $('sequence').replaceChildren();
  $('sequenceEmpty').classList.remove('is-visible');
  display('pageLabel', `${fmt(start)}–${fmt(end)} of ${fmt(r.length)} bp`);
  try {
    const text = await active.reader.call('range', { recordIndex: current, start, end });
    if (seq !== paint) return;
    const features = active.history.items.filter(a => a.recordId === r.id && a.start <= end && a.end >= start);
    const fragment = document.createDocumentFragment();
    for (let i = 0; i < text.length; i += ROW) {
      const row = element('div', 'seq-row'); row.append(element('span', 'pos', fmt(start + i)));
      const letters = element('span', 'letters');
      for (let j = i; j < Math.min(i + ROW, text.length); j += 10) {
        const group = element('span', 'group');
        for (let k = j; k < Math.min(j + 10, i + ROW, text.length); k++) {
          const p = start + k, b = text[k], base = element('span', 'base nt-' + ('ACGT'.includes(b) ? b : 'other'), b);
          if (p >= selection[0] && p <= selection[1]) base.classList.add('selected');
          if (features.some(f => f.start <= p && f.end >= p)) base.classList.add('marked');
          group.append(base);
        }
        letters.append(group);
      }
      row.append(letters); fragment.append(row);
    }
    $('sequence').replaceChildren(fragment);
  } catch (e) {
    if (seq !== paint) return;
    $('sequenceEmpty').classList.add('is-visible');
    display('pageLabel', 'Page unavailable');
    status(e.message, true);
  } finally {
    if (seq === paint) $('sequence').style.removeProperty('min-height');
  }
}
function refresh() {
  const r = record();
  display('viewStatus', r.id);
  display('recordLength', fmt(r.length)); display('canonicalValue', fmt(r.canonical)); display('ambiguousValue', fmt(r.ambiguous));
  display('gcValue', r.gcPercent === null ? 'N/A' : `${r.gcPercent.toFixed(2)}%`);
  display('gcDetail', `${fmt(r.counts.G + r.counts.C)} G+C / ${fmt(r.canonical)} A+C+G+T`);
  for (const id of ['startInput','endInput']) $(id).max = r.length;
  $('counts').replaceChildren(...Object.entries(r.counts).filter(([k,v]) => 'ACGT'.includes(k) || v > 0).map(([k,v]) => element('span','count-item',`${k} ${fmt(v)}`)));
  renderAnnotations(); void draw();
}
function act(fn, text) {
  const anchor = document.activeElement;
  const fromList = $('annotationList').contains(anchor);
  try {
    fn(); renderAnnotations(); void draw(); status(text); care.refresh(); recovery.changed();
    exportStatus('Annotations changed. Export to keep the current version.');
    if (anchor === $('addBtn')) {
      const next = $('nextPractice').hidden ? $('labelInput') : $('nextPractice');
      next.focus({preventScroll:true});
      next.scrollIntoView({block:'center',behavior:'instant'});
    } else if (fromList || (anchor === $('redoBtn') && anchor.disabled)) {
      if (!$('undoBtn').disabled) $('undoBtn').focus();
    } else if (anchor === $('undoBtn') && anchor.disabled) $('redoBtn').focus();
  } catch (e) { status(e.message, true); }
}
function btn(caption, onClick, title) { const b = element('button','annotation-action',caption); b.type='button'; b.onclick=onClick; if (title) b.setAttribute('aria-label', title); return b; }
function renderAnnotations() {
  const h = active.history, list = $('annotationList'), items = h.items.filter(a => a.recordId === record().id);
  display('annotationCount',String(items.length)); display('historyCount',`${h.entries.length} applied`);
  list.replaceChildren();
  if (!items.length) list.append(element('p','muted','No annotations on this record yet.'));
  for (const a of items) {
    const row = element('div','annotation'), info = element('div','annotation-info');
    info.append(btn(a.label, () => applyRange([a.start,a.end]), `Inspect ${a.label}`),element('small','',`${fmt(a.start)}–${fmt(a.end)} bp`));
    const tools = element('div','annotation-actions');
    tools.append(btn('Rename', () => {
      let name=a.label, message='New label · up to 160 UTF-8 bytes';
      while ((name=prompt(message,name))!==null) {
        const problem=labelError(name);
        if(problem){message=problem;continue;}
        act(()=>h.rename(a.id,name),'Annotation renamed.');break;
      }
    }, `Rename ${a.label}`),
      btn('Remove', () => act(() => h.remove(a.id),'Annotation removed. Undo is available.'), `Remove ${a.label}`));
    row.append(info,tools); list.append(row);
  }
  $('undoBtn').disabled = !h.canUndo; $('redoBtn').disabled = !h.canRedo;
  const events = h.entries; $('historyList').replaceChildren(...(events.length ? events.slice(-1000).reverse() : ['No applied edits.']).map(e => element('li','',e)));
}
$('addBtn').onclick = () => act(() => {
  const [start,end] = readSelection(); active.history.add({ id: crypto.randomUUID(), recordId: record().id, start, end, label: $('labelInput').value });
  $('labelInput').value=''; setRange([start,end]);
}, 'Annotation added.');
$('undoBtn').onclick = () => act(() => active.history.undo(),'Edit undone.');
$('redoBtn').onclick = () => act(() => active.history.redo(),'Edit restored.');
function download(blob,name) {
  const a = document.createElement('a');
  const url = URL.createObjectURL(blob);
  try {
    a.href = url;
    a.download = name;
    document.body.append(a);
    a.click();
  } finally {
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 120000);
  }
}
const fileStem = f => f.replace(/\.[^.]+$/,'').replace(/[^A-Za-z0-9_-]/g,'_').slice(0,80) || 'sequence';
$('exportWorkspaceBtn').onclick = () => {
  if(!care.includeCommittedOnly())return;
  try { const a = active; const annotations = a.history.items; const b = packWorkspace(a.source,{filename:a.filename,sha256:a.index.sha256,annotations});
    download(b,`${fileStem(a.filename)}.dnase`);
    exportStatus('Workspace download requested. Confirm the file was saved before closing.' + (hasDraft() ? ' Draft label excluded.' : ''));
    care.exported();
    // Browser downloads can be cancelled; keep the unsaved-change guard active.
  } catch(e) { exportStatus(`Could not export workspace: ${e.message}`, true); }
};
$('exportReportBtn').onclick = () => {
  if(!care.includeCommittedOnly())return;
  try { const report = makeReport({ filename:active.filename, ...active.index, sourceBytes:active.source.size },active.history.items);
    download(new Blob([JSON.stringify(report,null,2)+'\n'],{type:'application/json'}),`${fileStem(active.filename)}.report.json`);
    exportStatus('Report download requested.' + (hasDraft() ? ' Draft label excluded.' : ''));
  } catch(e) { exportStatus(`Could not export report: ${e.message}`, true); }
};
$('status').dataset.started = 'true';
void openInput();
