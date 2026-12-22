import { BUILD } from './core/workspace.js';
const $ = id => document.getElementById(id);
const count = n => n.toLocaleString('en-US');
function save(name, mime, text) {
  const link = document.createElement('a');
  link.download = name;
  link.href = URL.createObjectURL(text instanceof Blob ? text : new Blob([text], { type: mime }));
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(link.href), 30000);
}

// A late response cannot replace a subsequent report, and input changes
// invalidate any associated download.
function task(kind, start, finish, dispose) {
  const el = suffix => $(kind + suffix);
  const stop = el('Stop'), status = el('Status'), report = el('Report');
  let active, timer;
  function close() {
    clearTimeout(timer);
    active?.terminate();
    active = null;
    stop.hidden = true;
    for (const button of start) button.disabled = false;
  }
  function clear(note = '') {
    close();
    report.hidden = true;
    dispose();
    el('Save').onclick = null;
    status.textContent = note;
    status.dataset.error = 'no';
  }
  stop.onclick = () => { clear('Stopped. No partial result was saved.'); start[0].focus(); };
  function run(payload) {
    clear('Starting…');
    function failed(message) {
      const restore = document.activeElement === stop;
      clear(message);
      status.dataset.error = 'yes';
      if (restore) status.focus();
    }
    function arm() {
      clearTimeout(timer);
      timer = setTimeout(() => failed('No progress for two minutes. Try a smaller input.'), 120000);
    }
    try {
      const worker = new Worker(new URL('./inspect-worker.js', import.meta.url), { type: 'module' });
      active = worker;
      stop.hidden = false;
      stop.focus();
      for (const button of start) button.disabled = true;
      worker.onerror = worker.onmessageerror = () => {
        if (worker === active) failed('The background task stopped. Reload this page or try a smaller input.');
      };
      worker.onmessage = ({ data }) => {
        if (active !== worker) return;
        if (data.kind === 'activity') { arm(); return; }
        if (data.kind === 'progress') {
          arm();
          status.textContent = (kind === 'inspect' ? 'Reading… ' : 'Comparing… ') + data.percent + '%';
        } else if (data.kind === 'done') {
          const move = document.activeElement === stop;
          close();
          status.textContent = '';
          try {
            finish(data.report);
            report.hidden = false;
            if (move) el('Heading').focus();
          } catch { failed('Unable to display this result. Try a smaller input.'); }
        } else failed(data.message || 'The task could not finish.');
      };
      arm();
      worker.postMessage({ kind, ...payload });
    } catch { failed('Unable to start a local worker. Check your browser settings and reload.'); }
  }
  close();
  window.addEventListener('pagehide', () => clear());
  return { run, clear };
}

const segments = typeof Intl.Segmenter === 'function' ? new Intl.Segmenter() : null;
function identifierLabel({ id, record }) {
  if (typeof id !== 'string') return id;
  const points = id.length > 256 ? Array.from(id.slice(0, 2 * 257)) : null;
  const clipped = points && points.length > 256;
  let prefix = id;
  if (clipped) {
    const end = points.slice(0, 256).join('').length;
    // If the cut falls within a grapheme, omit that whole cluster. Browsers
    // without Segmenter still stop at a complete Unicode code point.
    const cluster = segments?.segment(id).containing?.(end);
    prefix = id.slice(0, cluster?.index ?? end);
  }
  const safe = prefix.replace(/[\p{Cc}\p{Bidi_Control}]/gu, '�');
  if (!clipped && safe === id) return id;
  return safe + (clipped ? '…' : '') + ' [record ' + count(record) + ' preview]';
}
let detachInspector;
function showRecords(report) {
  const { records, features, issues, problemsDropped, reportFile, pageOffsets } = report;
  // Keep supporting complete, in-memory reports from an earlier cached worker.
  const length = report.recordCount ?? records.length;
  const per = 25, pages = Math.ceil(length / per);
  if (!Number.isSafeInteger(length) || length < 1 ||
      (reportFile ? !(reportFile instanceof Blob) || pageOffsets?.length !== 2 * pages : records.length !== length)) {
    throw new Error('Missing inspection data.');
  }
  const total = (report.issueCount ?? issues.length) + problemsDropped;
  $('inspectSummary').textContent = count(length) + (length === 1 ? ' record' : ' records') +
    ' · ' + count(features) + ' features · ' + (total === 0 ? 'No structural issues found' :
    count(total) + (total === 1 ? ' issue' : ' issues') + (total > 20 ? ' (first 20 shown)' : '')) +
    (problemsDropped ? '. ' + count(problemsDropped) + ' additional issues omitted from the download.' : '') +
    (report.idPreviews ? ' · Marked IDs are previews. Download the JSON for the full identifiers.' : '');
  const table = $('inspectTable'), range = $('inspectRange'), field = $('inspectPage');
  const prev = $('inspectPrev'), next = $('inspectNext'), first = $('inspectFirst'), last = $('inspectLast');
  const go = $('inspectGo');
  $('inspectPager').hidden = pages < 2;
  $('inspectJump').hidden = pages < 3;
  $('inspectPages').textContent = 'of ' + count(pages);
  field.max = String(pages);
  let page = 0, pending = null, timer;
  function describe() {
    return 'Showing ' + count(page * per + 1) + '–' + count(Math.min(length, (page + 1) * per)) + ' of ' + count(length);
  }
  function render(index, items, trigger) {
    const begin = index * per;
    if (!Array.isArray(items) || items.length !== Math.min(per, length - begin) ||
        items.some((item, i) => item.record !== begin + i + 1)) throw new Error('Missing page rows.');
    const rows = items.map(item => {
      const row = document.createElement('tr');
      for (const value of [item.record, identifierLabel(item), item.declared, item.read, item.unit, item.features, item.complete ? 'Present' : 'Missing']) {
        const cell = document.createElement('td');
        cell.textContent = typeof value === 'number' ? count(value) : value ?? 'Unknown';
        row.append(cell);
      }
      return row;
    });
    const restore = trigger && document.activeElement === trigger;
    page = index;
    $('inspectRows').replaceChildren(...rows);
    table.scrollTop = table.scrollLeft = 0;
    range.textContent = describe();
    field.value = String(page + 1);
    first.disabled = prev.disabled = page === 0;
    last.disabled = next.disabled = page === pages - 1;
    if (restore && trigger.disabled) (page ? prev : next).focus();
  }
  function stopRead() {
    clearTimeout(timer);
    table.removeAttribute('aria-busy');
    if (pending) {
      pending.onload = pending.onerror = pending.onabort = null;
      pending.abort();
      pending = null;
    }
  }
  function failed() {
    stopRead();
    field.value = String(page + 1);
    range.textContent = 'Unable to read that page. ' + describe() + '. Try again or reopen the file.';
  }
  function visit(index, trigger) {
    if (pending || index < 0 || index >= pages) return;
    if (!index || !reportFile) {
      render(index, records.slice(index * per, (index + 1) * per), trigger);
      return;
    }
    const start = pageOffsets[index * 2], end = pageOffsets[index * 2 + 1];
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) ||
        start < 0 || end <= start || end > reportFile.size) { failed(); return; }
    table.setAttribute('aria-busy', 'true');
    range.textContent = 'Loading page ' + count(index + 1) + '…';
    try {
      const source = end - start > 128 * 1024 ? report.previewPages?.[index] : reportFile.slice(start, end);
      if (!(source instanceof Blob) || !source.size || source.size > 128 * 1024) { failed(); return; }
      const reader = pending = new FileReader();
      reader.onload = () => {
        if (pending !== reader) return;
        try {
          const rows = JSON.parse('[' + reader.result + ']');
          stopRead();
          render(index, rows, trigger);
        } catch { failed(); }
      };
      reader.onerror = reader.onabort = () => { if (pending === reader) failed(); };
      timer = setTimeout(failed, 30000);
      reader.readAsText(source, 'utf-8');
    } catch { failed(); }
  }
  first.onclick = () => visit(0, first);
  last.onclick = () => visit(pages - 1, last);
  next.onclick = () => visit(page + 1, next);
  prev.onclick = () => visit(page - 1, prev);
  function jump(trigger) {
    if (field.reportValidity()) visit(field.valueAsNumber - 1, trigger);
  }
  go.onclick = () => jump(go);
  field.onkeydown = event => {
    if (event.key === 'Enter') { event.preventDefault(); jump(field); }
  };
  detachInspector = () => {
    stopRead();
    first.onclick = last.onclick = prev.onclick = next.onclick = go.onclick = field.onkeydown = null;
    field.value = '';
    $('inspectPages').textContent = '';
  };
  render(0, records.slice(0, per));
  $('inspectIssues').replaceChildren(...issues.slice(0, 20).map(item => {
    const li = document.createElement('li');
    li.textContent = [item.severity, item.record && 'record ' + item.record, item.line && 'line ' + item.line, item.message].filter(Boolean).join(' · ');
    return li;
  }));
  $('inspectSave').onclick = () => {
    try {
      save('dnase-records.json', 'application/json', reportFile ?? JSON.stringify({ build: BUILD, ...report }, null, 2) + '\n');
    } catch {
      $('inspectStatus').textContent = 'Unable to download the report. Check available storage and try again.';
    }
  };
  $('inspectClear').hidden = false;
}
const inspector = task('inspect', [$('inspectChoose'), $('inspectSample')], showRecords, () => {
  $('inspectClear').hidden = true;
  detachInspector?.();
  detachInspector = null;
  for (const part of ['Rows', 'Range', 'Summary', 'Issues']) $('inspect' + part).replaceChildren();
});
$('inspectChoose').onclick = () => $('inspectFile').click();
$('inspectFile').onchange = event => {
  const file = event.target.files[0];
  event.target.value = '';
  if (file) inspector.run({ file });
};
$('inspectSample').onclick = () => inspector.run({ file: new Blob([
  'LOCUS       SAMPLE                     8 bp    DNA     linear   SYN 01-JAN-2000\n',
  'DEFINITION  Illustrative record.\nACCESSION   SAMPLE\nORIGIN\n        1 acgtacgt\n//\n'
]) });
$('inspectClear').onclick = () => { inspector.clear('Report cleared.'); $('inspectChoose').focus(); };

function method() {
  return ($('compareType').value === 'protein' ? 'Protein · BLOSUM62' : 'DNA or RNA · U counts as T · match +5 · mismatch −4') +
    ' · gap opening −10 · extension −0.5';
}
function showPair(r) {
  const { length, identities, gaps, alignedA, alignedB, markup } = r;
  const summary = length ? [
    (100 * identities / length).toFixed(2) + '% identity', count(identities) + ' identical',
    count(length - identities - gaps) + ' different', count(gaps) + ' gaps', 'score ' + r.score
  ].join(' · ') : 'No positive-scoring match was found.';
  const ranges = length ? 'A ' + r.startA + '–' + r.endA + ' · B ' + r.startB + '–' + r.endB + ' · positions start at 1' : '';
  $('compareSummary').textContent = summary;
  $('compareCoordinates').textContent = ranges;
  for (const part of ['Lines', 'Legend']) $('compare' + part).hidden = !length;
  const blocks = [];
  for (let pos = 0; pos < length; pos += 60) {
    blocks.push('A  ' + alignedA.slice(pos, pos + 60) + '\n   ' + markup.slice(pos, pos + 60) + '\nB  ' + alignedB.slice(pos, pos + 60));
  }
  $('compareLines').textContent = blocks.slice(0, 20).join('\n\n') + (blocks.length > 20 ? '\n\nPreview ends at column 1,200. Download the complete alignment below.' : '');
  const heading = [BUILD, method(), r.mode, summary, ranges].join('\n');
  $('compareSave').onclick = () => save('dnase-comparison.txt', 'text/plain;charset=utf-8', heading + '\n\n' + blocks.join('\n\n') + '\n');
}
const comparison = task('compare', [$('compareStart'), $('compareSample')], showPair, () => {
  for (const part of ['Summary', 'Coordinates', 'Lines']) $('compare' + part).replaceChildren();
  $('compareMethod').textContent = method();
});
for (const id of ['compareA','compareB','compareType','compareMode']) {
  $(id).addEventListener('input', () => comparison.clear());
  if ($(id).tagName === 'SELECT') $(id).addEventListener('change', () => comparison.clear());
}
$('compareStart').onclick = () => {
  if ($('compareA').value.length > 500000 || $('compareB').value.length > 500000) {
    comparison.clear('Limit each box to 500,000 characters including whitespace.');
    return;
  }
  comparison.run({ a: $('compareA').value, b: $('compareB').value,
    alphabet: $('compareType').value, mode: $('compareMode').value });
};
$('compareSample').onclick = () => {
  if ($('compareA').value || $('compareB').value) {
    $('compareStatus').textContent = 'Choose Clear both before loading an example pair.';
    return;
  }
  $('compareA').value = 'GATTACA';
  $('compareB').value = 'GATACA';
  $('compareStart').click();
};
$('compareClear').onclick = () => {
  $('compareA').value = $('compareB').value = '';
  comparison.clear('Both inputs and the comparison were cleared.');
  $('compareA').focus();
};
$('compareMethod').textContent = method();
