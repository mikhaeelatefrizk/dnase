import { BUILD } from './core/workspace.js';
const $ = id => document.getElementById(id);
const count = n => n.toLocaleString('en-US');
function save(name, mime, text) {
  const link = document.createElement('a');
  link.download = name;
  link.href = URL.createObjectURL(new Blob([text], { type: mime }));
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

function showRecords(report) {
  const { records, features, issues, problemsDropped } = report;
  const total = issues.length + problemsDropped;
  $('inspectSummary').textContent = count(records.length) + (records.length === 1 ? ' record' : ' records') +
    ' · ' + count(features) + ' features · ' + (total === 0 ? 'No structural issues found' :
    count(total) + (total === 1 ? ' issue' : ' issues') + (total > 20 ? ' (first 20 shown)' : '')) +
    (problemsDropped ? '. ' + count(problemsDropped) + ' additional issues omitted from the download.' : '');
  const per = 25;
  let page = 0;
  function render() {
    const begin = page * per;
    const rows = records.slice(begin, begin + per).map(item => {
      const row = document.createElement('tr');
      for (const value of [item.record, item.id, item.declared, item.read, item.unit, item.features, item.complete ? 'Present' : 'Missing']) {
        const cell = document.createElement('td');
        cell.textContent = typeof value === 'number' ? count(value) : value ?? 'Unknown';
        row.append(cell);
      }
      return row;
    });
    $('inspectRows').replaceChildren(...rows);
    $('inspectRange').textContent = 'Showing ' + count(begin + 1) + '–' + count(begin + rows.length) + ' of ' + count(records.length);
    $('inspectPrev').disabled = !page;
    $('inspectNext').disabled = begin + per >= records.length;
    $('inspectPager').hidden = records.length <= per;
  }
  $('inspectNext').onclick = () => { page++; render(); if ($('inspectNext').disabled) $('inspectPrev').focus(); };
  $('inspectPrev').onclick = () => { page--; render(); if (!page) $('inspectNext').focus(); };
  render();
  $('inspectIssues').replaceChildren(...issues.slice(0, 20).map(item => {
    const li = document.createElement('li');
    li.textContent = [item.severity, item.record && 'record ' + item.record, item.line && 'line ' + item.line, item.message].filter(Boolean).join(' · ');
    return li;
  }));
  $('inspectSave').onclick = () => save('dnase-records.json', 'application/json', JSON.stringify({ build: BUILD, ...report }, null, 2) + '\n');
  $('inspectClear').hidden = false;
}
const inspector = task('inspect', [$('inspectChoose'), $('inspectSample')], showRecords, () => {
  $('inspectClear').hidden = true;
  $('inspectNext').onclick = $('inspectPrev').onclick = null;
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
