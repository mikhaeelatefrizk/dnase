import { History, packCheckedWorkspace, unpackWorkspace, validateFilename, validateRestore, makeReport, reportDownload,
  historyMessage, pageMarks, packNotes, attachNotes, hasVisibleText,
  toBed, toGff3, parseFeaturesAsync, describeSkipped, bedInexact } from './core/workspace.js';
import { FASTA_LIMITS, summarizeRecords, intervalHeader, sourceChanged, unsupportedInput } from './core/fasta.js';
import { parseMotif, translate, GENETIC_CODES } from './core/seqtools.js';
import { mountRecovery, recoverNotes } from './device-draft.js';
import { workerChannel } from './worker-channel.js';
import { mountCare, labelError, isNotesFile, readNotesImport } from './care.js';

const $ = id => document.getElementById(id);
const fmt = n => n.toLocaleString('en-US');
const PAGE = 240, ROW = 40;
let active = null, pending = null, page = 0, current = 0, selection = [1, 1], paint = 0;
// found: the hits of the last finished search. finding and job: a search or interval read that is still running.
let found = null, finding = null, job = null;
const display = (id, text) => { $(id).textContent = text; };
const status = (text, error = false) => { display('status', text); $('status').classList.toggle('error', error); };
const exportStatus = (text, error = false) => { display('exportStatus', text); $('exportStatus').classList.toggle('error', error); };
const element = (tag, cls, text = '') => { const el = document.createElement(tag); el.className = cls; el.textContent = text; return el; };
const record = () => active?.index.records[current];
const brief = (text, limit) => { const chars = [...text]; return chars.length > limit ? chars.slice(0, limit).join('') + '…' : text; };
const recordName = r => r.description ? `${r.id} · ${brief(r.description, 80)}` : r.id;
const labelText = a => hasVisibleText(a.label) ? a.label : '(label without visible characters)';
const strandSign = strand => strand === '+' ? '+' : '−';
const where = a => `${a.recordId}, ${fmt(a.start)}–${fmt(a.end)}${a.strand ? `, ${strandSign(a.strand)} strand` : ''}`;
const LOST = 'The original file can no longer be read, or it no longer holds the bytes that were opened. It was probably changed, moved or deleted after you opened it. A workspace needs those bytes, so it cannot be exported. Use Export notes only to save your annotations. Then open the file again with Import file and import the notes file. Notes attach only to a file with the same SHA-256.';
const NOTES_HINT = ' Your annotations can still be saved with Export notes only, in the export section.';
// Reads the first and last byte. Some browsers refuse both once the file behind a File has changed.
// Others keep serving the new bytes, which is why every page read and every export checks SHA-256 values.
async function sourceReadable(blob) {
  let timer;
  try {
    if (blob.size === 0) return false;
    const read = (async () => {
      for (const at of [0, blob.size - 1]) if ((await blob.slice(at, at + 1).arrayBuffer()).byteLength !== 1) return false;
      return true;
    })();
    return await Promise.race([read, new Promise(resolve => { timer = setTimeout(resolve, 10000, false); })]);
  } catch { return false; } finally { clearTimeout(timer); }
}
function sourceLost(owner) {
  if (active !== owner) return;
  owner.lost = true;
  $('sourceLost').hidden = false;
  display('sourceLostText', LOST);
}
async function probe(owner) {
  if (!owner || owner.lost || await sourceReadable(owner.source) || active !== owner) return;
  sourceLost(owner);
  status('The original file can no longer be read. See Export notes only in the export section.', true);
}
// After a failed read. A read that found other bytes than the indexed ones marks the file as lost at once.
// Any other failure is probed, because the file may only be slow.
// Browsers word a refused read in their own way. Show one plain sentence instead.
const READ_REFUSED = 'The original file can no longer be read. It was probably changed, moved or deleted.';
function readMessage(error) {
  const text = String(error?.message ?? '');
  const refused = ['NotReadableError', 'NotFoundError'].includes(error?.name) ||
    /could not be read, typically due to permission|can not be found here|could not be found at the time/i.test(text);
  return refused ? READ_REFUSED : text;
}
function readFailed(owner, error) {
  if (!owner || active !== owner) return false;
  if (!sourceChanged(error.message)) { void probe(owner); return false; }
  sourceLost(owner);
  return true;
}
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
    if(index.sha256!==owner.index.sha256){
      sourceLost(owner);
      throw Error('The file now has different content from the one you opened. Keep this tab open and use Export notes only to keep your annotations.');
    }
    owner.reader.close();
    owner.reader=token.reader;token.reader=null;
    status('Reader restored. Your work was preserved.');
    void draw();
  } catch(error) {
    if(pending===token){
      owner.reader.close();
      showUnavailable();
      status(readMessage(error),true);
      void probe(owner);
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
    if (chunkBytes === 'search' || chunkBytes === 'interval') {
      // Every tenth percent, so a screen reader is not flooded.
      if (active?.reader !== reader || percent % 10 !== 0 || percent === 0 || percent === 100) return;
      if (chunkBytes === 'search' && finding) findSay(`Searching on both strands… ${percent}%`);
      else if (chunkBytes === 'interval' && job) toolSay(`Counting bases… ${percent}%`);
      return;
    }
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
    readFailed(active, error);
  },{onStall:slow=>{
    if(slow) readerNotice(reader,token);
    else if(stalled?.reader===reader)dismissReader();
  }});
  return reader;
}
function updatePagination() {
  const blocked = !!pending || !active || active.reader.closed;
  const prev = $('prevPage'), next = $('nextPage'), focused = document.activeElement;
  prev.disabled = blocked || page === 0;
  next.disabled = blocked || (page + 1) * PAGE >= record().length;
  // A disabled button loses keyboard focus. Hand it to the other pager button, or to the viewer.
  if (!blocked && (focused === prev || focused === next) && focused.disabled) {
    const other = focused === prev ? next : prev;
    (other.disabled ? document.querySelector('.sequence-wrap') : other).focus({preventScroll:true});
  }
}
function busy(value) {
  recovery.setBusy(value, !!active);
  $('readBudget').hidden = !value;
  if (value) display('readBudget', 'Choosing a read size…');
  $('cancelBtn').hidden = !value; $('progress').hidden = !value;
  for (const id of ['importBtn','sampleBtn','fileInput']) $(id).disabled = value;
  for (const id of ['exportWorkspaceBtn','exportReportBtn','exportNotesBtn']) $(id).disabled = value || !active;
  const blocked = value || !active || active.reader.closed;
  for (const id of ['recordSelect','jumpBy','jumpValue','jumpGo','applyIntervalBtn','addBtn','startInput','endInput','annotationStrand',...TOOL_IDS,...FEATURE_IDS]) $(id).disabled = blocked;
  syncFind();
  $('labelInput').disabled = value || !active;
  $('labelInput').readOnly = blocked;
  $('annotationList').inert = blocked;
  $('undoBtn').disabled = blocked || !active.history.canUndo;
  $('redoBtn').disabled = blocked || !active.history.canRedo;
  updatePagination();
  care.refresh();
  // A control that was just disabled cannot keep keyboard focus. Move it to the status line.
  const focused = document.activeElement;
  if (!value && focused?.disabled && [...TOOL_IDS, ...FEATURE_IDS, 'findInput', 'findBtn', 'prevHit', 'nextHit', 'annotateHit', 'annotationStrand'].includes(focused.id)) {
    $('status').focus({preventScroll:true});
  }
  if (!active && !value) $('sequenceEmpty').classList.add('is-visible');
}
async function sampleInput(signal) {
  const get = async name => { const r = await fetch(new URL(`./examples/${name}`, import.meta.url), { signal }); if (!r.ok) throw Error('Example assets are unavailable. Import a local FASTA instead.'); return r; };
  const [f, meta] = await Promise.all([get('atlas.fasta'), get('atlas.expected.json')]);
  const data = await meta.json();
  return { sourceBlob: await f.blob(), filename: data.filename, sha256: data.sha256, annotations: data.annotations };
}
// A notes file holds annotations without the sequence. It is added to the open file, never opened on its own.
async function attachFile(file) {
  const a = active;
  try {
    if (!a) throw Error('Open the original FASTA first, then import the notes file.');
    if (a.reader.closed) throw Error('Retry the read or open the file again before attaching notes.');
    const notes = await readNotesImport(file);
    if (active !== a || pending) return;
    if (notes.sha256 !== a.index.sha256) {
      throw Error(`These notes were made for ${notes.filename} (SHA-256 ${notes.sha256.slice(0, 12)}…). The open file has a different SHA-256.`);
    }
    let outcome;
    const differing = () => {
      const n = outcome.different.length;
      if (!n) return '';
      const listed = outcome.different.slice(0, 3).map(d => `“${labelText(d.file)}” (${where(d.file)}) in the notes file is “${labelText(d.open)}” (${where(d.open)}) here`).join('; ');
      return ` ${fmt(n)} note${n === 1 ? '' : 's'} in the file ${n === 1 ? 'has' : 'have'} the same id as an open annotation but a different label, range or strand. ` +
        `The open version was kept and the version in the file was not added: ${listed}${n > 3 ? `; and ${fmt(n - 3)} more` : ''}.`;
    };
    act(() => { outcome = attachNotes(a.history, notes, a.index, a.source.size); },
      () => (outcome.added ? `Attached ${fmt(outcome.added)} annotation${outcome.added === 1 ? '' : 's'} from the notes file.` : 'No annotations were added.') +
        (outcome.skipped ? ` ${fmt(outcome.skipped)} identical ${outcome.skipped === 1 ? 'note that is already here was' : 'notes that are already here were'} skipped.` : '') +
        differing() +
        (outcome.added ? ' Export a workspace to keep them with the file.' : ''));
  } catch (error) {
    if (active !== a || pending) return;
    status('Notes were not attached: ' + error.message + (a ? ' The open workspace is unchanged.' : ''), true);
  }
}
async function openInput(file = null, draft = null) {
  if (pending) return;
  if (file && !draft && /\.(?:bed|gff3?|gtf)$/i.test(file.name)) { await importFeatures(file); return; }
  // A notes file is recognised by its content too, so a renamed one still attaches.
  if (file && !draft && (/\.json$/i.test(file.name) ||
      (!/\.(?:fasta|fa|fna)$/i.test(file.name) && await isNotesFile(file)))) { await attachFile(file); return; }
  if (pending) return;
  if (recovery.pending) { status('Wait for the local draft operation to finish, then try again.'); return; }
  if (dirty() && !confirm('Replace this workspace and discard unsaved changes? To keep them, cancel' +
    (active.lost ? ' and use Export notes only.' : ', add any draft label and export the workspace.'))) return;
  const initiator = document.activeElement;
  const restoreFocus = ['sampleBtn','importBtn','practiceAction','reopenCopy','readerRetry'].includes(initiator?.id);
  cancelFeatureImport();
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
    else {
      // Say what a compressed file or a FASTQ is before the FASTA reader fails on its first byte.
      const refusal = unsupportedInput(new Uint8Array(await file.slice(0, 8).arrayBuffer()));
      if (refusal) throw Error(refusal);
      candidate = { sourceBlob: file, filename: file.name, annotations: [] };
    }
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
    $('sourceLost').hidden = true;
    stopExport();
    $('labelInput').value = draft?.label ?? '';
    $('annotationStrand').value = '';
    resetFind(); stopJob(); toolSay(TOOL_HELP); featureSay('');
    $('toolResult').hidden = true; $('toolOutput').value = '';
    care.refresh(true);
    exportStatus('Ready to export locally');
    $('jumpBy').value = 'number';
    syncRecordSelector();
    display('fileLabel', `${candidate.filename} · ${fmt(index.records.length)} record${index.records.length === 1 ? '' : 's'}`);
    display('sampleMeta',file ? 'Imported locally · read-only sequence' : 'Bundled example · read-only sequence');
    display('digest', index.sha256); $('digest').title = 'SHA-256 of the exact original FASTA bytes';
    const first = history.items.find(a => a.recordId === record().id);
    selection = draft ? draft.range : first ? [first.start, first.end] : [1, Math.min(20, record().length)];
    page = Math.floor((selection[0] - 1) / PAGE); syncRange(); refresh(); openRecords();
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
// Keep only the selected block of options in the DOM. Values always refer
// to original file order, independent of how the table below was sorted.
function resetJump() {
  const byId = $('jumpBy').value === 'id';
  const input = $('jumpValue');
  input.value = '';
  input.inputMode = byId ? 'text' : 'numeric';
  input.placeholder = byId ? 'Exact ID' : String(current + 1);
  input.setAttribute('aria-label', byId ? 'Go to exact record ID' : 'Go to record number in file');
  input.removeAttribute('aria-invalid');
  if (!active) return;
  const first = Math.floor(current / TABLE_ROWS) * TABLE_ROWS, total = active.index.records.length;
  display('jumpHint', 'Record ' + fmt(current + 1) + ' of ' + fmt(total) +
    ' · Menu shows ' + fmt(first + 1) + '–' + fmt(Math.min(first + TABLE_ROWS, total)) + ' in file order.');
}
function syncRecordSelector() {
  const rs = active.index.records;
  const first = Math.floor(current / TABLE_ROWS) * TABLE_ROWS;
  $('recordSelect').replaceChildren(...rs.slice(first, first + TABLE_ROWS).map((r, i) => {
    const option = document.createElement('option');
    option.value = String(first + i);
    option.textContent = recordName(r);
    return option;
  }));
  $('recordSelect').value = String(current);
  $('recordJump').hidden = rs.length <= TABLE_ROWS;
  resetJump();
}
function switchRecord(next) {
  if (!active || $('recordSelect').disabled || !Number.isSafeInteger(next) || !active.index.records[next]) return false;
  if (current === next) { resetJump(); return true; }
  if (hasDraft() && !confirm('Switch records and discard the draft annotation label?')) {
    $('recordSelect').value = String(current);
    return false;
  }
  $('labelInput').value = '';
  current = next; page = 0;
  syncRecordSelector();
  selection = [1, Math.min(20, record().length)];
  leaveRecord();
  syncRange(); refresh(); care.refresh(); recovery.changed();
  return true;
}
function followRecord() {
  const row = table.rows.indexOf(current);
  if (row >= 0 && Math.floor(row / TABLE_ROWS) !== table.page) {
    table.page = Math.floor(row / TABLE_ROWS);
    renderRecords();
  }
}
$('recordSelect').onchange = () => {
  if (switchRecord(Number($('recordSelect').value))) followRecord();
};
$('jumpBy').onchange = () => { resetJump(); $('jumpValue').focus(); };
$('jumpGo').onclick = () => {
  if (!active || $('recordSelect').disabled) return;
  const input = $('jumpValue'), term = input.value.trim(), rows = active.index.records;
  const byId = $('jumpBy').value === 'id';
  const next = byId ? rows.findIndex(r => r.id === term) : (/^[0-9]+$/.test(term) ? Number(term) - 1 : -1);
  if (!Number.isSafeInteger(next) || next < 0 || next >= rows.length) {
    input.setAttribute('aria-invalid', 'true');
    display('jumpHint', byId ? 'Enter an exact ID from this file, including capitalization.' :
      'Enter a record number from 1 to ' + fmt(rows.length) + ' without separators.');
    input.focus();
    return;
  }
  input.removeAttribute('aria-invalid');
  if (switchRecord(next)) {
    followRecord();
    status('Showing record ' + fmt(next + 1) + ' of ' + fmt(rows.length) + '.');
  }
};
$('jumpValue').onkeydown = event => {
  if (event.key === 'Enter' && !event.isComposing) { event.preventDefault(); $('jumpGo').click(); }
};
// Hits and interval reads belong to one record.
function leaveRecord() {
  resetFind();
  if (job) { stopJob(); toolSay('Reading cancelled, because another record is now shown.'); }
  markShown();
}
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
    const marks = pageMarks(active.history.items, r.id, start, end);
    const hit = currentHit();
    // Hidden boundary text for assistive technology. It is kept out of copied sequence text by CSS.
    const note = words => element('span', 'sr-only mark-note', ` [${words}] `);
    const fragment = document.createDocumentFragment();
    for (let i = 0; i < text.length; i += ROW) {
      const row = element('div', 'seq-row'); row.append(element('span', 'pos', fmt(start + i)));
      const letters = element('span', 'letters');
      for (let j = i; j < Math.min(i + ROW, text.length); j += 10) {
        const group = element('span', 'group');
        for (let k = j; k < Math.min(j + 10, i + ROW, text.length); k++) {
          const p = start + k, b = text[k], base = element('span', 'base nt-' + ('ACGT'.includes(b) ? b : 'other'), b);
          const opens = marks.startsAt(p), closes = marks.endsAt(p);
          if (k === 0) for (const f of marks.continuing) group.append(note(`inside annotation ${labelText(f)}, which starts at ${fmt(f.start)}`));
          const inHit = hit && p >= hit.start && p <= hit.end;
          if (inHit && k === 0 && hit.start < p) group.append(note(`inside the search hit, which starts at ${fmt(hit.start)}`));
          if (inHit && p === hit.start) group.append(note('search hit starts'));
          if (inHit) base.classList.add('hit');
          for (const f of opens) group.append(note(`annotation ${labelText(f)} starts`));
          if (p >= selection[0] && p <= selection[1]) base.classList.add('selected');
          if (marks.covers(p)) base.classList.add('marked');
          if (opens.length) base.classList.add('mark-start');
          if (closes.length) base.classList.add('mark-end');
          group.append(base);
          for (const f of closes) group.append(note(`annotation ${labelText(f)} ends`));
          if (inHit && p === hit.end) group.append(note('search hit ends'));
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
    const changed = readFailed(active, e);
    status(readMessage(e) + (changed || readMessage(e) === READ_REFUSED ? NOTES_HINT : ''), true);
  } finally {
    if (seq === paint) $('sequence').style.removeProperty('min-height');
  }
}
function refresh() {
  const r = record();
  display('viewStatus', recordName(r));
  $('recordDescription').hidden = !r.description;
  display('recordDescription', !r.description ? '' : 'Header description: ' + brief(r.description, 400) +
    ([...r.description].length > 400 ? ' (shortened here. The report has the full text.)' : ''));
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
    // A full history drops its oldest step to take a new one. Say so, as that step can no longer be undone.
    const history = active.history, before = history.dropped;
    fn(); cancelFeatureImport(); renderAnnotations(); void draw();
    const dropped = history.dropped - before;
    status((typeof text === 'function' ? text() : text) + (dropped
      ? ` The history holds 1,000 steps, so ${dropped === 1 ? 'its oldest step was' : `its ${fmt(dropped)} oldest steps were`} dropped and can no longer be undone.` : ''));
    care.refresh(); recovery.changed();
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
    info.append(btn(labelText(a), () => applyRange([a.start,a.end]), `Inspect ${labelText(a)}`),element('small','',`${fmt(a.start)}–${fmt(a.end)} bp${a.strand ? ` · ${strandSign(a.strand)} strand` : ''}`));
    const tools = element('div','annotation-actions');
    tools.append(btn('Rename', () => {
      let name=a.label, message='New label · up to 160 UTF-8 bytes';
      while ((name=prompt(message,name))!==null) {
        const problem=labelError(name);
        if(problem){message=problem;continue;}
        act(()=>h.rename(a.id,name),'Annotation renamed.');break;
      }
    }, `Rename ${labelText(a)}`),
      btn('Remove', () => act(() => h.remove(a.id),'Annotation removed. Undo is available.'), `Remove ${labelText(a)}`));
    row.append(info,tools); list.append(row);
  }
  $('undoBtn').disabled = !h.canUndo; $('redoBtn').disabled = !h.canRedo;
  const events = h.entries; $('historyList').replaceChildren(...(events.length ? events.slice(-1000).reverse() : ['No applied edits.']).map(e => element('li','',e)));
}
$('addBtn').onclick = () => act(() => {
  const [start,end] = readSelection(), strand = $('annotationStrand').value;
  active.history.add({ id: crypto.randomUUID(), recordId: record().id, start, end, label: $('labelInput').value, ...(strand ? {strand} : {}) });
  $('labelInput').value=''; $('annotationStrand').value=''; setRange([start,end]);
}, 'Annotation added.');
// History covers every record. Say which edit was reversed, and show its record.
function reverse(redo) {
  const h = active.history, target = redo ? h.redoTarget : h.undoTarget;
  if (!target) return;
  const index = active.index.records.findIndex(r => r.id === target.recordId);
  // The unfinished label was typed for the record on screen. Never carry it to another record unasked.
  if (index !== current && hasDraft()) {
    const verb = redo ? 'Redo' : 'Undo', done = redo ? 'redone' : 'undone';
    if (!confirm(`This edit is on record ${target.recordId}, not on the record shown. ${verb} it, switch to record ${target.recordId} and discard the unfinished annotation label? Choose Cancel to keep the label. Nothing will be ${done}.`)) {
      status(`Nothing was ${done}. The unfinished label is still here, for record ${record().id}.`);
      return;
    }
    $('labelInput').value = '';
  }
  let message;
  act(() => {
    if (redo) h.redo(); else h.undo();
    message = historyMessage(target, redo);
    if (index === current) return;
    current = index;
    syncRecordSelector();
    followRecord();
    setRange([target.start, target.end]);
    leaveRecord();
    refresh();
    message += ` Now showing record ${target.recordId}.`;
  }, () => message);
}
$('undoBtn').onclick = () => reverse(false);
$('redoBtn').onclick = () => reverse(true);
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
// A workspace embeds the original bytes. Before anything is written, the whole file is read again in
// a worker of its own and its SHA-256 is compared with the one from indexing. Up to 256 MiB the
// workspace is then built from the bytes that were hashed, not from a second read of the file.
let exporting = null;
const CHECKING = 'Checking the original file against its SHA-256…';
function stopExport() {
  const run = exporting;
  if (!run) return null;
  exporting = null;
  run.reader?.close();
  hide('exportCancel', 'exportWorkspaceBtn');
  return run;
}
async function checkSource(run, keepBytes, phase) {
  const say = text => { if (exporting === run) exportStatus(text); };
  say(phase);
  const reader = run.reader = workerChannel(new Worker(new URL('./worker.js', import.meta.url), { type: 'module' }),
    // Every tenth percent, so a screen reader is not flooded.
    percent => { if (percent % 10 === 0 && percent > 0 && percent < 100) say(`${phase} ${percent}%`); },
    () => {},
    { onStall: slow => { if (slow) say(`${phase} No progress for 30 seconds. The check stops after two minutes of silence. You can cancel it.`); } });
  try {
    const a = run.owner;
    return await reader.call('snapshot', { source: a.source, sha256: a.index.sha256, size: a.source.size, keepBytes });
  } finally {
    reader.close();
    if (run.reader === reader) run.reader = null;
  }
}
function exportRefused(a, check) {
  sourceLost(a);
  exportStatus(check.reason === 'changed'
    ? 'Workspace not exported. The original file no longer holds the bytes that were opened: its SHA-256 is different now. Use Export notes only, below.'
    : 'Workspace not exported. The original file can no longer be read. Use Export notes only, below.', true);
}
$('exportWorkspaceBtn').onclick = async () => {
  if (exporting || !active || !care.includeCommittedOnly()) return;
  const a = active, run = exporting = { owner: a, reader: null, requested: false };
  const large = a.source.size > FASTA_LIMITS.snapshotBytes;
  $('exportCancel').hidden = false;
  try {
    const check = await checkSource(run, FASTA_LIMITS.snapshotBytes, CHECKING);
    if (exporting !== run || active !== a) return;
    if (!check.match) { exportRefused(a, check); return; }
    if (a.lost) { a.lost = false; $('sourceLost').hidden = true; }
    const annotations = a.history.items;
    const b = packCheckedWorkspace(a.source, check, {filename:a.filename,sha256:a.index.sha256,annotations});
    download(b,`${fileStem(a.filename)}.dnase`);
    run.requested = true;
    // Historical reader limits are compatibility warnings only. The saved
    // browser download still needs its own verification.
    const compatibility =
      (a.index.records.length > 10_000 || a.source.size > 8 * 1024 ** 3
        ? ' Older builds may reject this collection. Reopen it in the current web edition.' : '') +
      (annotations.some(item => item.strand)
        ? ' This workspace has a strand annotation. Web builds before release 12 can report an integrity error for this format. Keep the file and check it in the current web edition.' : '');
    const draft = hasDraft() ? ' Draft label excluded.' : '';
    if (large) {
      // The browser copies a file of this size from disk while it saves. Read it once more, so that
      // a change made during the save is found.
      const again = await checkSource(run, 0, 'Workspace download requested. Checking the original file once more while the browser saves it…');
      if (exporting !== run || active !== a) return;
      if (!again.match) {
        sourceLost(a);
        exportStatus('Do not use the workspace that was just downloaded. The original file changed or could not be read while the browser was saving it, so the download may not hold the bytes that were opened. Delete it and use Export notes only, below.', true);
        return;
      }
      exportStatus('Workspace download requested. The original file matched its SHA-256 before the request and again after it. ' +
        'A file over 256 MiB is copied from disk by the browser, so leave the original unchanged until the download has finished, then check the saved file with Verify download.' + compatibility + draft);
    } else {
      exportStatus('Workspace download requested. The source matched its SHA-256 before the download. Once the file is saved, use Verify download to check the copy.' + compatibility + draft);
    }
    care.exported();
    // Browser downloads can be cancelled; keep the unsaved-change guard active.
  } catch(e) { if (exporting === run) exportStatus(`${run.requested ? 'The check after the download request did not finish' : 'Workspace not exported'}: ${e.message}${run.requested ? ' Check the saved file with Verify download before relying on it.' : ''}`, true); }
  finally { if (exporting === run) { exporting = null; hide('exportCancel', 'exportWorkspaceBtn'); } }
};
$('exportCancel').onclick = () => {
  const run = stopExport();
  if (!run) return;
  exportStatus(run.requested
    ? 'The second check was cancelled. A download was already requested. Check the saved file with Verify download before relying on it.'
    : 'Export cancelled. No workspace was written.', run.requested);
};
$('exportNotesBtn').onclick = () => {
  if(!active || !care.includeCommittedOnly())return;
  try { const a = active, notes = packNotes({filename:a.filename,sha256:a.index.sha256,sourceBytes:a.source.size,annotations:a.history.items});
    download(new Blob([JSON.stringify(notes,null,2)+'\n'],{type:'application/json'}),`${fileStem(a.filename)}.dnase-notes.json`);
    exportStatus('Notes download requested. It holds your annotations and the file name, size and SHA-256, not the sequence. Open the same file again, then choose the notes file with Import file.' + (hasDraft() ? ' Draft label excluded.' : ''));
  } catch(e) { exportStatus(`Could not export notes: ${e.message}`, true); }
};
$('exportReportBtn').onclick = () => {
  if(!care.includeCommittedOnly())return;
  try { const report = makeReport({ filename:active.filename, ...active.index, sourceBytes:active.source.size },active.history.items);
    const blob = reportDownload(report);
    download(blob, `${fileStem(active.filename)}.report.json`);
    exportStatus('Report download requested. Use Verify download to check your copy.' + (hasDraft() ? ' Draft label excluded.' : ''));
  } catch(e) { exportStatus(`Could not export report: ${e.message}`, true); }
};
// ---------------------------------------------------------------------------
// Find a motif in the open record. The worker streams the whole record, so the
// page holds only the hit list.
const HIT_STRAND = { '+': 'forward strand', '-': 'reverse strand', '±': 'both strands, because the motif is its own reverse complement' };
function findSay(text, error = false) { display('findStatus', text); $('findStatus').classList.toggle('error', error); }
function currentHit() {
  return found && found.owner === active && found.recordIndex === current && found.at >= 0 ? found.hits[found.at] : null;
}
// Hide a control without dropping keyboard focus on the page body.
function hide(id, fallback) {
  const el = $(id);
  if (document.activeElement === el) $(fallback).focus({preventScroll:true});
  el.hidden = true;
}
function syncFind() {
  const blocked = !!pending || !active || active.reader.closed;
  for (const id of ['findInput','findBtn']) $(id).disabled = blocked;
  const none = blocked || !found?.hits.length;
  for (const id of ['prevHit','nextHit','annotateHit']) $(id).disabled = none;
}
function resetFind(text = 'No search yet.') {
  if (finding) { finding.owner.reader.call('stop', {what:'search'}).catch(() => {}); finding = null; }
  hide('findCancel', 'findBtn');
  const marked = !!currentHit();
  found = null;
  findSay(text);
  syncFind();
  return marked;
}
function goHit(index, fresh = false) {
  const f = found, n = f.hits.length, wrapped = !fresh && (index < 0 || index >= n);
  f.at = (index + n) % n;
  const hit = f.hits[f.at];
  setRange([hit.start, hit.end]); void draw(); recovery.changed();
  const capped = f.total > n;
  const totals = fresh ? `${fmt(f.total)} hit${f.total === 1 ? '' : 's'} for ${f.motif} in ${fmt(f.recordLength)} bases.` +
    (capped ? ` Only the first ${fmt(n)} can be stepped through.` : '') + ' ' : '';
  findSay(`${totals}Hit ${fmt(f.at + 1)} of ${capped ? 'the first ' : ''}${fmt(n)}` +
    `${wrapped ? (index < 0 ? ', back at the last one' : ', back at the first one') : ''}: ${fmt(hit.start)}–${fmt(hit.end)}, ${HIT_STRAND[hit.strand]}. ` +
    'Start and End now hold this hit.');
}
$('findForm').onsubmit = async e => {
  e.preventDefault();
  if ($('findBtn').disabled || !active) return;
  let motif;
  try { motif = parseMotif($('findInput').value).motif; }
  catch (error) {
    if (resetFind()) void draw();
    $('findInput').setAttribute('aria-invalid', 'true');
    findSay(error.message, true);
    return;
  }
  $('findInput').setAttribute('aria-invalid', 'false');
  const r = record();
  if (resetFind(`Searching ${fmt(r.length)} bases of ${r.id} on both strands…`)) void draw();
  const run = finding = { owner: active, recordIndex: current };
  $('findCancel').hidden = false;
  try {
    const result = await run.owner.reader.call('search', { recordIndex: run.recordIndex, motif });
    if (finding !== run) return;
    finding = null;
    hide('findCancel', 'findBtn');
    found = { ...result, owner: run.owner, recordIndex: run.recordIndex, at: -1 };
    syncFind();
    if (result.total) goHit(0, true);
    else findSay(`No hit for ${result.motif} on either strand of ${r.id} (${fmt(r.length)} bases).`);
  } catch (error) {
    if (finding !== run) return;
    finding = null;
    hide('findCancel', 'findBtn');
    const changed = readFailed(run.owner, error);
    findSay(`The search stopped. ${readMessage(error)}${changed || readMessage(error) === READ_REFUSED ? NOTES_HINT : ''}`, true);
  }
};
$('findCancel').onclick = () => { resetFind('Search cancelled.'); };
$('prevHit').onclick = () => { if (found?.hits.length) goHit(found.at - 1); };
$('nextHit').onclick = () => { if (found?.hits.length) goHit(found.at + 1); };
$('annotateHit').onclick = () => {
  const hit = currentHit();
  if (!hit) { findSay('Choose Next hit first, so that a hit is shown.', true); return; }
  const r = record(), label = `${found.motif} hit`, strand = hit.strand === '±' ? undefined : hit.strand;
  if (active.history.items.some(a => a.recordId === r.id && a.start === hit.start && a.end === hit.end && a.label === label && a.strand === strand)) {
    findSay(`This hit already has the annotation “${label}”.`);
    return;
  }
  act(() => active.history.add({ id: crypto.randomUUID(), recordId: r.id, start: hit.start, end: hit.end, label, ...(strand ? {strand} : {}) }),
    `Annotation “${label}” added at ${fmt(hit.start)}–${fmt(hit.end)}${strand ? ` on the ${strandSign(strand)} strand` : ''}. Use Rename in the list for another label.`);
};

// ---------------------------------------------------------------------------
// Tools for the interval in the Start and End fields.
const TOOL_BASES = { copy: 1_000_000, show: 100_000, fasta: FASTA_LIMITS.intervalTextBases, translate: 300_000 };
const TOOL_IDS = ['strandSelect','copySeqBtn','showSeqBtn','downloadSeqBtn','compositionBtn','codeSelect','frameSelect','translateBtn'];
const TOOL_HELP = 'Limits in bases: copy 1,000,000, show 100,000, FASTA 20,000,000, translate 300,000. Counting has no limit.';
function toolSay(text, error = false) { display('toolStatus', text); $('toolStatus').classList.toggle('error', error); }
function stopJob() {
  if (!job) return;
  job.owner.reader.call('stop', {what:'interval'}).catch(() => {});
  job = null;
  hide('toolCancel', 'translateBtn');
}
function toolTarget(limit, what) {
  if (!active || pending || active.reader.closed) throw Error('Open a file first.');
  const [start, end] = readSelection(), length = end - start + 1;
  if (limit && length > limit) {
    throw Error(`This interval has ${fmt(length)} bases. ${what} is limited to ${fmt(limit)} bases. Enter a shorter interval in Start and End.`);
  }
  const reverse = $('strandSelect').value === 'reverse', r = record();
  return { start, end, length, reverse, r, recordIndex: current,
    name: `${r.id} ${fmt(start)}–${fmt(end)}, ${reverse ? 'reverse complement' : 'forward strand'}` };
}
// Resolves to undefined when a newer job, another record or Cancel replaced this one.
async function intervalJob(mode, t, maxBases) {
  stopJob();
  const run = job = { owner: active };
  $('toolCancel').hidden = false;
  toolSay(`Reading ${fmt(t.length)} bases of ${t.r.id}…`);
  try {
    const result = await run.owner.reader.call('interval',
      { recordIndex: t.recordIndex, start: t.start, end: t.end, mode, reverse: t.reverse, maxBases });
    return job === run ? result : undefined;
  } catch (error) {
    if (job !== run) return undefined;
    throw error;
  } finally {
    if (job === run) { job = null; hide('toolCancel', 'translateBtn'); }
  }
}
// A control that receives keyboard focus inside the sideways-scrolling record
// table is brought fully into view, so the focused column or record is visible.
document.querySelector('.records-scroll')?.addEventListener('focusin', event => {
  if (event.target !== event.currentTarget) event.target.scrollIntoView({ block: 'nearest', inline: 'nearest' });
});
const tool = fn => async () => {
  const owner = active;
  try { await fn(); } catch (error) {
    const changed = sourceChanged(error.message) && readFailed(owner, error);
    toolSay(readMessage(error) + (changed || readMessage(error) === READ_REFUSED ? NOTES_HINT : ''), true);
  }
};
function showResult(title, text) {
  $('toolResult').hidden = false;
  display('toolOutputLabel', `Result: ${title}`);
  $('toolOutput').value = text;
}
async function copyText(text, done, title) {
  try {
    await navigator.clipboard.writeText(text);
    toolSay(done);
  } catch {
    if (title) showResult(title, text);
    toolSay('The browser did not allow copying. The text is in the result box. Select it there and copy it.', true);
    $('toolOutput').focus();
    $('toolOutput').select();
  }
}
const safeName = text => text.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 60) || 'record';
$('copySeqBtn').onclick = tool(async () => {
  const t = toolTarget(TOOL_BASES.copy, 'Copying');
  const text = await intervalJob('text', t, TOOL_BASES.copy);
  if (text !== undefined) await copyText(text, `Copied ${fmt(t.length)} base${t.length === 1 ? '' : 's'}: ${t.name}.`, t.name);
});
$('showSeqBtn').onclick = tool(async () => {
  const t = toolTarget(TOOL_BASES.show, 'Showing');
  const text = await intervalJob('text', t, TOOL_BASES.show);
  if (text === undefined) return;
  showResult(t.name, text);
  toolSay(`The result box shows ${fmt(t.length)} base${t.length === 1 ? '' : 's'}: ${t.name}.`);
});
$('downloadSeqBtn').onclick = tool(async () => {
  const t = toolTarget(TOOL_BASES.fasta, 'A FASTA download');
  const blob = await intervalJob('fasta', t, TOOL_BASES.fasta);
  if (blob === undefined) return;
  download(blob, `${fileStem(active.filename)}_${safeName(t.r.id)}_${t.start}-${t.end}${t.reverse ? '_rc' : ''}.fasta`);
  toolSay(`FASTA download requested: ${fmt(t.length)} bases. The header starts with ${intervalHeader(t.r.id, t.start, t.end, t.reverse).split(' ')[0]}, which gives 1-based inclusive coordinates on the forward strand${t.reverse ? '. /rc marks the reverse complement' : ''}.`);
});
$('compositionBtn').onclick = tool(async () => {
  const t = toolTarget(0, '');
  const c = await intervalJob('counts', t);
  if (c === undefined) return;
  const gc = c.gcPercent === null ? 'N/A' : `${c.gcPercent.toFixed(2)}%`;
  const others = Object.entries(c.counts).filter(([k, v]) => !'ACGT'.includes(k) && v > 0).map(([k, v]) => `${k} ${fmt(v)}`).join('  ');
  showResult(`base counts of ${t.r.id} ${fmt(t.start)}–${fmt(t.end)}, forward strand`, [
    `${t.r.id}:${t.start}-${t.end} (1-based inclusive, forward strand)`,
    `Length ${fmt(c.length)}`,
    `A ${fmt(c.counts.A)}  C ${fmt(c.counts.C)}  G ${fmt(c.counts.G)}  T ${fmt(c.counts.T)}`,
    `Ambiguous ${fmt(c.ambiguous)}${others ? `  (${others})` : ''}`,
    `GC ${gc} = ${fmt(c.counts.G + c.counts.C)} G+C / ${fmt(c.canonical)} A+C+G+T`,
  ].join('\n'));
  toolSay(`${t.r.id} ${fmt(t.start)}–${fmt(t.end)}: ${fmt(c.length)} base${c.length === 1 ? '' : 's'}, GC ${gc} of ${fmt(c.canonical)} A+C+G+T, ${fmt(c.ambiguous)} ambiguous. ` +
    'Each count is in the result box. Counts are for the forward strand. GC is the same on both strands.');
});
$('translateBtn').onclick = tool(async () => {
  const t = toolTarget(TOOL_BASES.translate, 'Translation');
  const code = Number($('codeSelect').value), frame = Number($('frameSelect').value) - 1;
  if (!GENETIC_CODES[code] || ![0, 1, 2].includes(frame)) throw Error('Choose a genetic code and a frame.');
  if (t.length - frame < 3) throw Error(`Frame ${frame + 1} needs at least ${frame + 3} bases. This interval has ${fmt(t.length)}.`);
  const text = await intervalJob('text', t, TOOL_BASES.translate);
  if (text === undefined) return;
  const protein = translate(text, { code, frame }), left = (t.length - frame) % 3;
  showResult(`translation of ${t.name}, frame ${frame + 1}, table ${code}`, protein);
  toolSay(`Translated ${t.name} with table ${code} (${GENETIC_CODES[code][0]}), frame ${frame + 1}: ${fmt(protein.length)} amino acid${protein.length === 1 ? '' : 's'}. ` +
    (frame ? `The frame skips the first ${frame === 1 ? 'base' : '2 bases'} of the strand read. ` : '') +
    (left ? `The last ${left === 1 ? 'base is' : '2 bases are'} not a full codon and ${left === 1 ? 'was' : 'were'} left out. ` : '') +
    '* is a stop codon. X is a codon that ambiguity codes leave undecided.');
});
$('toolCancel').onclick = () => { stopJob(); toolSay('Reading cancelled.'); };
$('copyResultBtn').onclick = () => void copyText($('toolOutput').value, 'The result box was copied.');
$('codeSelect').replaceChildren(...Object.entries(GENETIC_CODES).map(([number, [name]]) => {
  const o = document.createElement('option'); o.value = number; o.textContent = `${number} · ${name}`; return o;
}));
$('codeSelect').value = '1';
$('frameSelect').value = '1';
$('strandSelect').value = 'forward';

// ---------------------------------------------------------------------------
// BED and GFF3 for the annotations of the open file.
const FEATURE_IDS = ['exportBedBtn','exportGffBtn','importFeaturesBtn'];
function featureSay(text, error = false, reasons = [], caution = false) {
  display('featureStatus', text);
  $('featureStatus').classList.toggle('error', error || caution);
  $('featureSkipped').replaceChildren(...reasons.map(reason => element('li', '', reason)));
  $('featureSkipped').hidden = !reasons.length;
}
function exportFeatures(bed) {
  if (!active || !care.includeCommittedOnly()) return;
  const items = active.history.items, n = items.length;
  if (!n) { featureSay('There is no annotation to export yet.', true); return; }
  try {
    const text = bed ? toBed(items) : toGff3(items, active.index.records);
    const inexact = bed ? bedInexact(items) : [];
    download(new Blob([text], {type:'text/plain'}), `${fileStem(active.filename)}.${bed ? 'bed' : 'gff3'}`);
    featureSay(`${bed ? 'BED' : 'GFF3'} download requested: ${fmt(n)} annotation${n === 1 ? '' : 's'} on all records. ` +
      (bed ? 'Each start is 1 lower than on this page and each end is the same, as BED counts from 0 and leaves the end out. Columns: record, start, end, label, 0, strand.'
        : 'Coordinates are 1-based inclusive, as on this page. Each line has the type sequence_feature, with the label as Name.') +
      (inexact.length ? ` BED cannot carry ${fmt(inexact.length)} label${inexact.length === 1 ? '' : 's'} exactly, for example “${brief(inexact[0].label, 40)}” (${where(inexact[0])}): ` +
        'a reader takes a name of “.” as no name and drops spaces at the ends of a name. Export GFF3 to keep every label as it is.' : '') +
      (hasDraft() ? ' Draft label excluded.' : ''), false, [], inexact.length > 0);
  } catch (e) { featureSay(`Could not export: ${e.message}`, true); }
}
$('exportBedBtn').onclick = () => exportFeatures(true);
$('exportGffBtn').onclick = () => exportFeatures(false);
$('importFeaturesBtn').onclick = () => $('featureInput').click();
$('featureInput').onchange = e => { const [file] = e.target.files; e.target.value = ''; if (file) void importFeatures(file); };
// Never commit an asynchronous preview against a replaced file or a changed history.
let featureRead = null;
function cancelFeatureImport() {
  if (!featureRead) return;
  featureRead = null;
  featureSay('The workspace changed during the import. No labels from that file were added. Select it again to retry.', true);
}
async function importFeatures(file) {
  const a = active, token = {};
  featureRead = token;
  const superseded = () => featureRead !== token || active !== a;
  const cancelled = () => superseded() || !!pending || a.reader.closed;
  try {
    if (!a) throw Error('Open the FASTA that these features belong to first.');
    if (pending || a.reader.closed) throw Error('Wait for the open file to be readable, then try again.');
    if (/\.gtf$/i.test(file.name)) throw Error('GTF is not read. Use BED or GFF3.');
    if (file.size > 8 * 1024 * 1024) throw Error('A BED or GFF3 file is at most 8 MiB here.');
    featureSay('Checking the annotation file. Changes will be applied together when the check finishes.');
    let bytes;
    try { bytes = await file.arrayBuffer(); }
    catch { throw Error('Could not read the annotation file. Choose it again.'); }
    if (superseded()) return;
    if (bytes.byteLength !== file.size) throw Error('The annotation file changed during reading. Choose it again.');
    let text;
    try { text = new TextDecoder('utf-8', {fatal:true}).decode(bytes); }
    catch { throw Error('This file is not UTF-8 text.'); }
    const format = /^\uFEFF?\s*##gff-version/.test(text) || /\.gff3?$/i.test(file.name) ? 'gff3' : 'bed';
    const kind = format === 'bed' ? 'BED' : 'GFF3';
    const parsed = await parseFeaturesAsync(text, { format, records: a.index.records, existing: a.history.items }, cancelled);
    if (cancelled()) { if (!superseded()) cancelFeatureImport(); return; }
    const added = parsed.annotations.length, skipped = parsed.skippedCount;
    const reasons = skipped > parsed.skipped.length
      ? 'Reasons below cover the first ' + fmt(parsed.skipped.length) + ' skipped lines. '
      : 'The reasons are listed below. ';
    if (!parsed.features && !parsed.stopped) throw Error(`No feature line was found in this ${kind} file.`);
    if (!parsed.features) throw Error('This workspace already holds 1,000 annotations, which is the limit. Remove some before importing.');
    const halted = !parsed.stopped ? '' : 'Reading stopped at line ' + fmt(parsed.stopped.line) +
      ', because the limit of 1,000 annotations was reached. That line and the lines after it were not read. ';
    const records = new Set(parsed.annotations.map(item => item.recordId)).size;
    const summary = `${file.name}, read as ${kind}: ${fmt(added)} of ${fmt(parsed.features)} feature line${parsed.features === 1 ? '' : 's'}${parsed.stopped ? ' that were read' : ''} became ` +
      `${added === 1 ? 'an annotation' : 'annotations'}${added ? ` on ${fmt(records)} record${records === 1 ? '' : 's'}` : ''}. ` +
      (format === 'bed' ? 'BED starts were raised by 1 to the 1-based coordinates of this page. ' : '') +
      (skipped ? `${fmt(skipped)} line${skipped === 1 ? ' was' : 's were'} skipped. ` + reasons : '') + halted +
      (added ? `The whole import is one Undo step.` : 'The open workspace is unchanged.');
    if (added) {
      const before = a.history.dropped;
      featureRead = null;
      act(() => { a.history.addAll(parsed.annotations, kind); },
        `Imported ${fmt(added)} annotation${added === 1 ? '' : 's'} from ${file.name}, as one Undo step.${skipped ? ` ${fmt(skipped)} line${skipped === 1 ? ' was' : 's were'} skipped. See Annotation files for the reasons.` : ''}${halted ? ' ' + halted.trim() : ''}`);
      featureSay(summary + (a.history.dropped > before ? ' The history already held 1,000 steps, so its oldest step was dropped and can no longer be undone.' : ''), false, describeSkipped(parsed.skipped), !!parsed.stopped);
    } else {
      status(`No annotation was imported from ${file.name}. See Annotation files for the reasons.`, true);
      featureSay(summary, true, describeSkipped(parsed.skipped));
    }
  } catch (error) {
    if (superseded()) return;
    if (error.name === 'AbortError') { cancelFeatureImport(); return; }
    featureSay(`Features were not imported: ${error.message}${a ? ' The open workspace is unchanged.' : ''}`, true);
    status(`Features were not imported: ${error.message}`, true);
  } finally {
    if (featureRead === token) featureRead = null;
  }
}

// ---------------------------------------------------------------------------
// Keep both the table and the native record selector small.
const TABLE_ROWS = 100;
const SORTS = {
  order: ['sortOrder', 'thOrder', 'file order', 'first in the file first', 'last in the file first'],
  id: ['sortId', 'thId', 'ID', 'A to Z', 'Z to A'],
  length: ['sortLength', 'thLength', 'length', 'shortest first', 'longest first'],
  gc: ['sortGc', 'thGc', 'GC', 'lowest first', 'highest first'],
};
const table = { key: 'order', down: false, page: 0, rows: [] };
const gcText = r => r.gcPercent === null ? 'N/A' : r.gcPercent.toFixed(2);
function sortRecords() {
  const rs = active.index.records;
  const value = { order: i => i, id: i => rs[i].id, length: i => rs[i].length, gc: i => rs[i].gcPercent }[table.key];
  table.rows = rs.map((_, i) => i).sort((a, b) => {
    const x = value(a), y = value(b);
    // A record with no A, C, G or T has no GC value. It stays last in both directions.
    if (x === null || y === null) return (x === null) - (y === null) || a - b;
    const d = typeof x === 'string' ? (x < y ? -1 : x > y ? 1 : 0) : x - y;
    return (table.down ? -d : d) || a - b;
  });
}
function markShown() {
  for (const row of $('recordsBody').children) {
    const shown = Number(row.dataset.index) === current;
    row.classList.toggle('is-shown', shown);
    if (shown) row.setAttribute('aria-current', 'true'); else row.removeAttribute('aria-current');
  }
}
function showRecord(index) {
  if ($('recordSelect').disabled) return;
  if (index !== current) switchRecord(index);
  if (index === current) status(`Record ${record().id} is shown in the viewer above.`);
}
function renderRecords() {
  const rs = active.index.records;
  $('records').hidden = rs.length < 2;
  if (rs.length < 2) { $('recordsBody').replaceChildren(); return; }
  const pages = Math.ceil(rs.length / TABLE_ROWS);
  table.page = Math.max(0, Math.min(table.page, pages - 1));
  const from = table.page * TABLE_ROWS, shown = table.rows.slice(from, from + TABLE_ROWS);
  $('recordsBody').replaceChildren(...shown.map(i => {
    const r = rs[i], row = element('tr', ''), name = element('th', 'record-id');
    row.dataset.index = String(i);
    name.scope = 'row';
    name.append(btn(r.id, () => showRecord(i)));
    row.append(element('td', 'num', fmt(i + 1)), name, element('td', 'record-description', r.description),
      element('td', 'num', fmt(r.length)), element('td', 'num', gcText(r)));
    return row;
  }));
  markShown();
  for (const [key, [, th]] of Object.entries(SORTS)) {
    $(th).setAttribute('aria-sort', key !== table.key ? 'none' : table.down ? 'descending' : 'ascending');
  }
  const prev = $('recordsPrev'), next = $('recordsNext'), focused = document.activeElement;
  prev.disabled = table.page === 0;
  next.disabled = table.page >= pages - 1;
  // With one page there is nothing to step through.
  prev.hidden = next.hidden = pages === 1;
  const first = $('recordsFirst'), last = $('recordsLast');
  first.hidden = last.hidden = pages <= 2;
  first.disabled = prev.disabled;
  last.disabled = next.disabled;
  if (focused === first && first.disabled) next.focus({preventScroll:true});
  if (focused === last && last.disabled) prev.focus({preventScroll:true});
  if ((focused === prev || focused === next) && focused.disabled) (focused === prev ? next : prev).focus({preventScroll:true});
  const [, , what, up, down] = SORTS[table.key];
  display('recordsStatus', `Rows ${fmt(from + 1)}–${fmt(from + shown.length)} of ${fmt(rs.length)}, sorted by ${what}, ${table.down ? down : up}.`);
}
function openRecords() {
  const rs = active.index.records, s = summarizeRecords(rs);
  Object.assign(table, { key: 'order', down: false, page: Math.floor(current / TABLE_ROWS) });
  display('recordsTotals', `${fmt(s.records)} records · ${fmt(s.totalLength)} bases in total · ` +
    `GC ${s.gcPercent === null ? 'N/A' : s.gcPercent.toFixed(2) + '%'} of ${fmt(s.canonical)} A+C+G+T · N50 ${fmt(s.n50)} · L50 ${fmt(s.l50)} · ` +
    `longest ${fmt(s.longest)} · shortest ${fmt(s.shortest)}`);
  sortRecords();
  renderRecords();
}
for (const [key, [button]] of Object.entries(SORTS)) {
  $(button).onclick = () => {
    if (!active) return;
    if (table.key === key) table.down = !table.down;
    else { table.key = key; table.down = key === 'length' || key === 'gc'; }
    table.page = 0;
    sortRecords();
    renderRecords();
  };
}
$('recordsFirst').onclick = () => { if (active) { table.page = 0; renderRecords(); } };
$('recordsLast').onclick = () => {
  if (active) { table.page = Math.floor((table.rows.length - 1) / TABLE_ROWS); renderRecords(); }
};
$('recordsPrev').onclick = () => { if (active && table.page > 0) { table.page -= 1; renderRecords(); } };
$('recordsNext').onclick = () => { if (active) { table.page += 1; renderRecords(); } };

$('status').dataset.started = 'true';
void openInput();
