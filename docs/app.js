import { History, packWorkspace, unpackWorkspace, validateFilename, validateRestore, makeReport } from './core/workspace.js';
import { workerChannel } from './worker-channel.js';

const $ = id => document.getElementById(id);
const fmt = n => n.toLocaleString('en-US');
const PAGE = 240, ROW = 40;
let active = null, pending = null, page = 0, current = 0, selection = [1, 1], paint = 0;
const display = (id, text) => { $(id).textContent = text; };
const status = (text, error = false) => { display('status', text); $('status').classList.toggle('error', error); };
const exportStatus = (text, error = false) => { display('exportStatus', text); $('exportStatus').classList.toggle('error', error); };
const element = (tag, cls, text = '') => { const el = document.createElement(tag); el.className = cls; el.textContent = text; return el; };
const record = () => active?.index.records[current];
const hasDraft = () => $('labelInput').value.trim().length > 0;
const dirty = () => active && (hasDraft() || JSON.stringify(active.history.items) !== active.saved);
window.addEventListener('beforeunload', e => { if (dirty()) { e.preventDefault(); e.returnValue = ''; } });

// One isolated worker per candidate input. Only a validated candidate replaces the open workspace.
function channel(token) {
  const worker = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });
  const reader = workerChannel(worker, percent => {
    if (pending !== token) return;
    $('progress').value = percent;
    if (percent % 10 === 0) status(`Indexing locally · ${percent}%`);
  }, error => {
    if (active?.reader !== reader) return;
    ++paint;
    $('sequence').replaceChildren();
    $('sequenceEmpty').classList.add('is-visible');
    display('pageLabel', 'Page unavailable');
    busy(!!pending);
    const draft = hasDraft() ? ' Copy your draft label first.' : '';
    status(`${error.message}${draft} Export your workspace to keep edits, then reopen it.`, true);
  });
  return reader;
}
function updatePagination() {
  const blocked = !!pending || !active || active.reader.closed;
  $('prevPage').disabled = blocked || page === 0;
  $('nextPage').disabled = blocked || (page + 1) * PAGE >= record().length;
}
function busy(value) {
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
  if (!active && !value) $('sequenceEmpty').classList.add('is-visible');
}
async function sampleInput(signal) {
  const get = async name => { const r = await fetch(new URL(`./examples/${name}`, import.meta.url), { signal }); if (!r.ok) throw Error('Example assets are unavailable. Import a local FASTA instead.'); return r; };
  const [f, meta] = await Promise.all([get('atlas.fasta'), get('atlas.expected.json')]);
  const data = await meta.json();
  return { sourceBlob: await f.blob(), filename: data.filename, sha256: data.sha256, annotations: data.annotations };
}
async function openInput(file = null) {
  if (pending) return;
  if (dirty() && !confirm('Replace this workspace and discard unsaved changes? To keep them, cancel, add any draft label and export the workspace.')) return;
  const token = { controller: new AbortController(), reader: null }; pending = token;
  $('progress').value = 0; busy(true); status('Opening local input…');
  try {
    let candidate, verify = false;
    if (!file) { candidate = await sampleInput(token.controller.signal); verify = true; }
    else if (/\.dnase$/i.test(file.name)) { candidate = await unpackWorkspace(file); verify = true; }
    else { candidate = { sourceBlob: file, filename: file.name, annotations: [] }; }
    if (pending !== token) return;
    validateFilename(candidate.filename);
    token.reader = channel(token);
    const index = await token.reader.call('open', { source: candidate.sourceBlob });
    if (pending !== token) return;
    const history = verify ? validateRestore(candidate, index) : new History([], index.records);
    active?.reader.close();
    active = { index, history, reader: token.reader, source: candidate.sourceBlob, filename: candidate.filename, saved: JSON.stringify(history.items) };
    token.reader = null; current = 0; page = 0;
    $('labelInput').value = '';
    exportStatus('Ready to export locally');
    $('recordSelect').replaceChildren(...index.records.map((r, i) => { const o = document.createElement('option'); o.value = String(i); o.textContent = r.id; return o; }));
    display('fileLabel', `${candidate.filename} · ${fmt(index.records.length)} record${index.records.length === 1 ? '' : 's'}`);
    display('sampleMeta',file ? 'Imported locally · read-only sequence' : 'Bundled example · read-only sequence');
    display('digest', index.sha256); $('digest').title = 'SHA-256 of the exact original FASTA bytes';
    const first = history.items.find(a => a.recordId === record().id);
    selection = first ? [first.start, first.end] : [1, Math.min(20, record().length)];
    page = Math.floor((selection[0] - 1) / PAGE); syncRange(); refresh();
    status(file ? 'Local workspace ready.' : 'Illustrative dataset loaded.');
  } catch (error) { if (pending === token) status(`Could not open input: ${error.message}`, true); }
  finally {
    token.reader?.close();
    if (pending === token) {
      const returnFocus = document.activeElement === $('cancelBtn');
      pending = null;
      busy(false);
      if (returnFocus) $('importBtn').focus();
    }
  }
}
$('cancelBtn').onclick = () => {
  if (!pending) return;
  const token = pending;
  pending = null;
  token.controller.abort();
  token.reader?.close();
  busy(false);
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
function applyRange(range) { setRange(range); void draw(); }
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
  syncRange(); refresh();
};
async function draw() {
  const seq = ++paint, r = record(); if (!r) return;
  const start = 1 + page * PAGE, end = Math.min(start + PAGE - 1, r.length);
  updatePagination();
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
  try {
    fn(); renderAnnotations(); void draw(); status(text);
    exportStatus('Annotations changed. Export to keep the current version.');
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
    tools.append(btn('Rename', () => { const name = prompt('New annotation label',a.label); if (name !== null) act(() => h.rename(a.id,name),'Annotation renamed.'); }, `Rename ${a.label}`),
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
  try { const a = active; const annotations = a.history.items; const b = packWorkspace(a.source,{filename:a.filename,sha256:a.index.sha256,annotations});
    download(b,`${fileStem(a.filename)}.dnase`);
    exportStatus('Workspace download requested. Confirm the file was saved before closing.' + (hasDraft() ? ' Draft label excluded.' : ''));
    // Browser downloads can be cancelled; keep the unsaved-change guard active.
  } catch(e) { exportStatus(`Could not export workspace: ${e.message}`, true); }
};
$('exportReportBtn').onclick = () => {
  try { const report = makeReport({ filename:active.filename, ...active.index },active.history.items);
    download(new Blob([JSON.stringify(report,null,2)+'\n'],{type:'application/json'}),`${fileStem(active.filename)}.report.json`);
    exportStatus('Report download requested.' + (hasDraft() ? ' Draft label excluded.' : ''));
  } catch(e) { exportStatus(`Could not export report: ${e.message}`, true); }
};
void openInput();
