// Only a deliberate button press can create a local draft. Never retain a File,
// file handle, filename, raw record names, browser identifier or source bytes.
import { hasVisibleText } from './core/workspace.js';

const MAX_BYTES = 1024 * 1024;
// The label field allows 160 characters. Older drafts may hold up to 4,096.
const MAX_DRAFT_LABEL = 4096;
const STORE_TIMEOUT_MS = 10000;
const safeNumber = (n, min, max) => Number.isSafeInteger(n) && n >= min && n <= max;
const fail = message => { throw new Error(message); };
const damaged = 'This draft cannot be read. Open a backup or remove the draft.';
const unavailable = 'Browser storage is unavailable or full. Keep this tab open and export a workspace.';
export const stalled = 'Browser storage did not answer within 10 seconds, so the draft request was stopped. Your open work is unchanged. Export a workspace to keep it.';
const conflict = 'Another tab changed or removed the draft. Saving paused. Review the stored copy before replacing it.';
const digest = value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);

const sizeOf = text => new TextEncoder().encode(text).byteLength;
const issue = text => /[\p{Cc}\p{Cs}\p{Bidi_Control}\u2028\u2029]/u.test(text);
const validText = (text, limit) => typeof text === 'string' && !!text.trim() && !issue(text) && sizeOf(text) <= limit;

// Text still being typed must never stop a save. Keep what fits and do not split a character.
function clipLabel(text) {
  if (typeof text !== 'string') return '';
  if (text.length <= MAX_DRAFT_LABEL) return text;
  const cut = /[\uD800-\uDBFF]/.test(text[MAX_DRAFT_LABEL - 1]) ? MAX_DRAFT_LABEL - 1 : MAX_DRAFT_LABEL;
  return text.slice(0, cut);
}

const draftRows = new WeakMap();

export function makeDraft({index, items, current, example, label: unfinished, range}) {
  const label = clipLabel(unfinished);
  // Keep positions for annotated IDs only. Empty drafts need no scan.
  // Keep the last save's lookups for this index only. Recheck the row
  // before reuse and drop positions for notes that have since been removed.
  const previous = draftRows.get(index.records);
  const positions = new Map();
  let missing = 0;
  for (const { recordId } of items) {
    if (positions.has(recordId)) continue;
    const saved = previous?.get(recordId);
    if (saved !== undefined && index.records[saved]?.id === recordId) positions.set(recordId, saved);
    else { positions.set(recordId, undefined); missing++; }
  }
  for (let row = 0; missing && row < index.records.length; row++) {
    const id = index.records[row].id;
    if (positions.has(id) && positions.get(id) === undefined) {
      positions.set(id, row);
      missing--;
    }
  }
  draftRows.set(index.records, positions);
  // strand is left out of the stored note when the annotation has none.
  const notes = items.map(({id, recordId, start, end, label, strand}) =>
    ({id, row: positions.get(recordId), start, end, label, strand}));
  const entry = {version: 1, hash: index.sha256, example, current, range: [...range], label, notes};
  const json = JSON.stringify(entry);
  if (new TextEncoder().encode(json).byteLength > MAX_BYTES) fail('Draft exceeds 1 MiB. Export a workspace instead.');
  readDraft(json);
  if (!index.records[current] || range[1] > index.records[current].length ||
    notes.some(n => n.end > index.records[n.row].length)) fail(damaged);
  return json;
}

// A row must be a valid array index. Only the matching file establishes
// the actual bounds. recoverNotes checks each row again before restoring.
export function readDraft(json) {
  if (typeof json !== 'string' || json.length > MAX_BYTES || new TextEncoder().encode(json).byteLength > MAX_BYTES) fail(damaged);
  let entry;
  try { entry = JSON.parse(json); } catch { fail(damaged); }
  if (entry?.version !== 1 || !digest(entry.hash) || typeof entry.example !== 'boolean' ||
    !safeNumber(entry.current, 0, 0xffff_fffe) || !Array.isArray(entry.range) || entry.range.length !== 2 ||
    !entry.range.every(x => safeNumber(x, 1, Number.MAX_SAFE_INTEGER)) || entry.range[0] > entry.range[1] ||
    // Unfinished text must stay editable. Committed labels still require 160 UTF-8 bytes.
    typeof entry.label !== 'string' || entry.label.length > MAX_DRAFT_LABEL || !Array.isArray(entry.notes) ||
    entry.notes.length > 1000 || entry.notes.some(note =>
      !safeNumber(note?.row, 0, 0xffff_fffe) || !validText(note.id, 128) || !validText(note.label, 160) ||
      ![undefined, '+', '-'].includes(note.strand) ||
      !safeNumber(note.start, 1, Number.MAX_SAFE_INTEGER) || !safeNumber(note.end, note.start, Number.MAX_SAFE_INTEGER)) ||
    new Set(entry.notes.map(n => n.id)).size !== entry.notes.length) fail(damaged);
  return entry;
}

// Reuse the application's own history validation after resolving file-relative
// references. A mismatch must never replace the previous open workspace.
export function recoverNotes(entry, index) {
  if (entry.hash !== index.sha256) fail('This file does not match the saved draft. Select the original file or a matching workspace.');
  if (!index.records[entry.current] || entry.range[1] > index.records[entry.current].length) fail(damaged);
  return entry.notes.map(({id, row, start, end, label, strand}) => {
    if (!index.records[row] || end > index.records[row].length) fail(damaged);
    return {id, recordId: index.records[row].id, start, end, label, ...(strand ? {strand} : {})};
  });
}

// One slot, with atomic version checks to prevent a stale tab from reviving a
// deletion or overwriting a newer draft. Reads never create an empty database.
// A store that never answers is stopped after timeoutMs, so it cannot hold up
// opening files. A late answer after that is closed without writing.
export function draftStore(operation, expected, json, {timeoutMs = STORE_TIMEOUT_MS, idb = globalThis.indexedDB} = {}) {
  return new Promise((settle, refuse) => {
    let request, absent = false, stopped = false, live = null;
    const timer = setTimeout(() => {
      stop(stalled);
      try { live?.abort(); } catch { /* The transaction already ended. */ }
    }, timeoutMs);
    const resolve = value => { clearTimeout(timer); settle(value); };
    const reject = error => { clearTimeout(timer); refuse(error); };
    const stop = (message = unavailable) => { stopped = true; reject(new Error(message)); };
    try { request = idb.open('dnase-device-draft', 1); } catch { stop(); return; }
    request.onblocked = () => stop('Close other DNAse tabs and try again. This tab still holds your work.');
    request.onupgradeneeded = () => {
      if (stopped || operation !== 'save') { absent = true; request.transaction.abort(); }
      else request.result.createObjectStore('draft');
    };
    request.onerror = () => absent ? resolve(null) : stop();
    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => db.close();
      if (stopped) { db.close(); return; }
      try {
        const tx = db.transaction('draft', operation === 'read' ? 'readonly' : 'readwrite');
        let result, message;
        live = tx;
        tx.oncomplete = () => { live = null; db.close(); if (!stopped) resolve(result); };
        tx.onabort = () => { live = null; db.close(); if (!stopped) stop(message); };
        const store = tx.objectStore('draft');
        const query = store.get('current');
        query.onsuccess = () => {
          if (stopped) { tx.abort(); return; }
          const prior = query.result ?? null;
          if (operation === 'read') { result = prior; return; }
          if ((prior?.revision ?? null) !== expected) { message = conflict; tx.abort(); return; }
          if (operation === 'remove') { store.delete('current'); result = null; }
          else if (operation === 'save' && typeof json === 'string' && json.length <= MAX_BYTES && sizeOf(json) <= MAX_BYTES) {
            try {
              readDraft(json);
              result = {revision: crypto.randomUUID(), json};
              store.put(result, 'current');
            } catch { tx.abort(); }
          } else tx.abort();
        };
      } catch { db.close(); stop(); }
    };
  });
}


export function mountRecovery({capture, restore}) {
  const get = id => document.getElementById(id);
  const save = get('rememberDraft'), resume = get('resumeDraft'), remove = get('removeDraft');
  const picker = get('draftFile'), choose = get('chooseDraft'), close = get('closeDraft');
  const prompt = get('draftPicker'), message = get('draftMessage'), summary = get('draftState');
  const panel = get('deviceDraft');
  let working = false, opening = false, enabled = false, writing = false, finishing = false;
  let queued = null, selected = null, revision = null, available = false;
  let retained = 'Checking…', epoch = 0, lastWarning = '';
  summary.setAttribute?.('role', 'status');
  summary.setAttribute?.('aria-atomic', 'true');
  function tell(text, error = false) {
    if (error) panel.open = true;
    if (message.textContent !== text) message.textContent = text;
    message.classList.toggle('error', error);
  }
  function render() {
    save.textContent = finishing ? 'Finishing save…' : enabled ? 'Pause draft saving' : 'Remember this draft';
    save.disabled = working || opening || !available || !!selected || finishing || (writing && !enabled);
    remove.disabled = working || opening || writing || !!selected;
    resume.disabled = enabled || remove.disabled;
    choose.disabled = close.disabled = working || opening;
    prompt.hidden = !selected;
    const state = finishing ? 'Finishing save…' : writing ? 'Saving…'
      : enabled ? lastWarning ? 'Check draft' : 'This browser' : retained;
    if (summary.textContent !== state) summary.textContent = state;
    panel.setAttribute?.('aria-busy', String(working || writing));
  }
  function stop() {
    ++epoch;
    enabled = finishing = false;
    queued = null;
    revision = null;
  }
  function retention(row) {
    if (!row) return 'Session only';
    try {
      readDraft(row.json);
      if (typeof row.revision !== 'string' || !row.revision) fail(damaged);
      return 'Draft on device';
    } catch { return 'Draft unreadable'; }
  }
  // Inspect presence without enabling saves, displaying private labels, or blocking initial loading.
  async function refresh() {
    if (working || writing) return;
    const ticket = ++epoch;
    try {
      const row = await draftStore('read');
      if (ticket !== epoch) return;
      retained = retention(row);
      if ((enabled || selected) && (row?.revision !== revision || retained !== 'Draft on device')) {
        selected = null;
        stop();
        tell(conflict, true);
      }
    } catch (error) {
      if (ticket !== epoch) return;
      retained = 'Storage unavailable';
      if (enabled || selected) {
        selected = null;
        stop();
        tell(error.message === stalled ? stalled : unavailable, true);
      }
    }
    render();
  }
  function warning(snapshot) {
    const notes = [];
    const start = get('startInput'), end = get('endInput');
    if (snapshot.selectionValid === false ||
      (typeof start?.valueAsNumber === 'number' && typeof end?.valueAsNumber === 'number' &&
        (start.valueAsNumber !== snapshot.range[0] || end.valueAsNumber !== snapshot.range[1]))) {
      notes.push('Incomplete or invalid range omitted. The previous valid selection was kept.');
    }
    if (snapshot.label && (!validText(snapshot.label, 160) || !hasVisibleText(snapshot.label))) {
      notes.push('The unfinished label needs valid text of at most 160 UTF-8 bytes before it can be added.');
    }
    return notes.join(' ');
  }
  function paused() {
    stop();
    tell('Saving paused. A draft remains on this device.' + (lastWarning ? ' ' + lastWarning : ''));
    render();
  }
  async function persist() {
    if (writing || working || !enabled || !queued) return;
    ++epoch;
    writing = true;
    render();
    tell('Saving on this device…');
    try {
      // Keep accepting edits during a pending pause. Settle only after the newest revision commits.
      while (queued) {
        const next = queued;
        queued = null;
        const saved = await draftStore('save', revision, next.json);
        revision = saved.revision;
        retained = 'Draft on device';
        lastWarning = next.warning;
        if (!enabled) break;
      }
      if (!enabled) return;
      if (finishing) paused();
      else if (lastWarning) tell('Draft updated. ' + lastWarning, true);
      else tell('Draft saved in this browser. Keep the original file for recovery.');
    } catch (error) {
      stop();
      retained = 'Check storage';
      tell([conflict, stalled].includes(error.message) ? error.message : unavailable, true);
    } finally {
      writing = false;
      render();
      if (!enabled && retained === 'Check storage') void refresh();
    }
  }
  function changed() {
    if (!enabled || opening) return;
    try {
      const snapshot = capture();
      queued = { json: makeDraft(snapshot), warning: warning(snapshot) };
      void persist();
    } catch {
      stop();
      retained = 'Check storage';
      tell('Latest changes could not be saved. Keep this tab open and export a workspace.', true);
      render();
      if (!writing) void refresh();
    }
  }
  async function check(operation, file = null) {
    if (working || opening || writing || (!!selected && operation !== 'restore')) return;
    working = true;
    ++epoch;
    render();
    let entry;
    try {
      const previous = await draftStore('read');
      retained = retention(previous);
      if (operation === 'restore' || operation === 'pause') {
        if (retained !== 'Draft on device' || previous.revision !== revision) fail(conflict);
        if (operation === 'pause') {
          if (!enabled) return;
          if (queued) { finishing = true; return; }
          return paused();
        }
        entry = readDraft(previous.json);
      } else if (operation === 'save') {
        if (previous && !confirm('Replace the draft already stored in this browser? This cannot be undone.')) return;
        revision = previous?.revision ?? null;
        enabled = true;
        lastWarning = '';
        changed();
      } else if (!previous) {
        stop();
        tell('There is no saved draft in this browser.');
      } else if (operation === 'remove') {
        if (enabled && previous.revision !== revision) fail(conflict);
        if (!confirm('Remove the local draft and stop saving? Your open work and downloads will stay intact.')) return;
        stop();
        await draftStore('remove', previous.revision ?? null);
        retained = 'Session only';
        tell('The draft was removed. This session is temporary.');
      } else {
        if (retained !== 'Draft on device') fail(damaged);
        selected = readDraft(previous.json);
        revision = previous.revision;
        tell(selected.example ? 'The stored draft uses the built-in example.' : 'Choose the same original file. DNAse checks it before restoring your notes.');
        choose.textContent = selected.example ? 'Restore example draft' : 'Choose matching file';
      }
    } catch (error) {
      selected = null;
      stop();
      retained = error.message === damaged ? 'Draft unreadable' : error.message === conflict ? 'Check storage' : 'Storage unavailable';
      tell([damaged, conflict, unavailable, stalled].includes(error.message) ? error.message : unavailable, true);
    } finally {
      working = false;
      render();
      if (enabled && queued) void persist();
      if (selected && !entry) choose.focus();
      if (retained === 'Check storage') void refresh();
    }
    // Let the existing parent recheck the source fingerprint before applying the selected revision.
    if (entry) {
      try { await restore(file, entry); }
      catch { tell('The draft could not be opened. Keep this tab open and try again.', true); }
    }
  }
  save.onclick = () => {
    if (save.disabled) return;
    if (!enabled) void check('save');
    else if (writing) {
      finishing = true;
      render();
      tell('Finishing the latest save before pausing. Keep this tab open.');
    } else void check('pause');
  };
  resume.onclick = () => void check('resume');
  remove.onclick = () => void check('remove');
  choose.onclick = () => {
    if (selected?.example) void check('restore');
    else if (selected) picker.click();
  };
  picker.onchange = () => {
    const file = picker.files[0];
    picker.value = '';
    if (file && selected) void check('restore', file);
  };
  close.onclick = () => {
    selected = null;
    render();
    tell('Restore cancelled. Your open work is unchanged.');
    resume.focus();
  };
  globalThis.addEventListener?.('focus', refresh);
  globalThis.addEventListener?.('pageshow', refresh);
  document.addEventListener?.('visibilitychange', () => { if (!document.hidden) void refresh(); });
  render();
  void refresh();
  return {
    changed,
    get pending() { return working || writing; },
    setBusy(value, hasWorkspace) { opening = value; available = hasWorkspace; render(); },
    replaced(restored) {
      const wasEnabled = enabled;
      selected = null;
      stop();
      lastWarning = '';
      tell(restored ? 'Draft restored. This session is temporary until you choose Remember this draft again.'
        : wasEnabled ? 'Saving paused. Check Draft recovery for the previous saved version.' : 'No automatic saving in this session.');
      render();
      void refresh();
    },
  };
}
