// Sequence workbench fixes from audit-v11.json, and the page tests of the release 12 workbench
// features (find, interval tools, BED and GFF3, record table). Every test fails on the v11 code,
// except the one named "page:", which only checks that the stand-in page works.
// The engine tests of the features are in workbench-features.test.mjs.
// No network: the page scripts run against a small stand-in for the DOM and the worker.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { distURL, dataURL, publishedBytes, siteBytes, siteText } from './site.mjs';

// DNASE_DIST (a file: URL or a folder path, see site.mjs) points the same tests at another copy, for example the v11 source.
const dist = distURL;
const F = await import(new URL('core/fasta.js', dist));
const W = await import(new URL('core/workspace.js', dist));
const read = siteText;
const SYMBOLS = 'ACGTRYSWKMBDHVN';
const encoder = new TextEncoder();
const blobOf = text => new Blob([typeof text === 'string' ? encoder.encode(text) : text]);
const index = text => F.indexFasta(blobOf(text));
const rejects = (text, pattern) => assert.rejects(index(text), pattern, JSON.stringify(text).slice(0, 60));

// An independent reading of the same grammar: split on lines, no byte offsets, no streaming.
function recount(text) {
  const records = [];
  let current = null;
  for (const raw of text.split('\n')) {
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    if (line.startsWith('>')) {
      const [, id, description = ''] = /^>([^ \t]+)(?:[ \t]+(.*?))?[ \t]*$/su.exec(line);
      current = { id, description, sequence: '' };
      records.push(current);
    } else if (current) current.sequence += line.replace(/[ \t]+$/, '').toUpperCase();
  }
  return records.map(({ id, description, sequence }) => {
    const counts = Object.fromEntries([...SYMBOLS].map(s => [s, 0]));
    for (const symbol of sequence) counts[symbol] += 1;
    const canonical = counts.A + counts.C + counts.G + counts.T;
    return { id, description, length: sequence.length, counts, canonical,
      gcPercent: canonical === 0 ? null : ((counts.G + counts.C) / canonical) * 100,
      ambiguous: sequence.length - canonical, sequence };
  });
}

async function agrees(text, windows) {
  const bytes = encoder.encode(text), blob = new Blob([bytes]);
  const result = await F.indexFasta(blob);
  const expected = recount(text);
  assert.equal(result.sha256, createHash('sha256').update(bytes).digest('hex'), 'SHA-256 covers the raw bytes');
  assert.deepEqual(JSON.parse(JSON.stringify(result.records)), expected.map(({ sequence, ...rest }) => rest));
  for (const [i, record] of result.records.entries()) {
    const sequence = expected[i].sequence;
    for (const [start, end] of windows(sequence.length, i)) {
      assert.equal(await F.readRange(blob, record, start, end), sequence.slice(start - 1, end), `${record.id}:${start}-${end}`);
    }
  }
  return result;
}

function generator(seed) {
  let state = seed >>> 0;
  const next = () => { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return state / 2 ** 32; };
  const int = (low, high) => low + Math.floor(next() * (high - low + 1));
  const pick = list => list[int(0, list.length - 1)];
  return { next, int, pick };
}

test('SCI-1: common FASTA shapes that v11 refused now open with the same counts', async () => {
  const plain = (await index('>a\nACGT\n')).records[0];
  for (const text of ['>a\nACGT\n\n', '>a\nACGT \n', '>a\nACGT\t \r\n', '\n\n>a\n\nAC\n \t\nGT', '>a\nACGT']) {
    const [record] = (await index(text)).records;
    assert.deepEqual({ ...record }, { ...plain }, JSON.stringify(text));
    assert.equal(await F.readRange(blobOf(text), record, 1, 4), 'ACGT');
  }
  const [named] = (await index('>NC_1 Homo sapiens café, штамм 7 \nACGT\n')).records;
  assert.equal(named.id, 'NC_1');
  assert.equal(named.description, 'Homo sapiens café, штамм 7');
});

test('SCI-1: everything that could miscount is still refused, with a byte offset', async () => {
  await rejects('>a\nAC-GT\n', /Invalid DNA\/IUPAC symbol 0x2d \(byte offset 5\)/);
  await rejects('>a\nACUG\n', /Invalid DNA\/IUPAC symbol/);
  await rejects('>a\nAC>b\nGT\n', /Invalid DNA\/IUPAC symbol 0x3e/);
  await rejects('>a\nAC GT\n', /only accepted at the end of a sequence line \(byte offset 5\)/);
  await rejects('>a\n ACGT\n', /cannot start with spaces or tabs \(byte offset 3\)/);
  await rejects(' >a\nACGT\n', /cannot start with spaces or tabs \(byte offset 0\)/);
  await rejects('>a\nAC\n>a\nGT\n', /Duplicate identifier "a"/);
  await rejects('>a\n\n \n>b\nAC\n', /Record 1 has an empty sequence \(byte offset 0\)/);
  await rejects('>a\nAC\n>b\n\n', /Record 2 has an empty sequence \(byte offset 6\)/);
  await rejects('>a\nAC\rGT\n', /Carriage return must be followed by line feed/);
  await rejects('>a\nAC\r', /bare carriage return/);
  await rejects('\n \n\t\n', /contains no records/);
  await rejects('ACGT\n', /before the first header/);
  await rejects(';comment\n>a\nAC\n', /before the first header/);
  await rejects('>é\nAC\n', /Identifier must use visible ASCII/);
  await rejects('\uFEFF>a\nAC\n', /byte-order mark/);
  await rejects('>a x\u202Ey\nAC\n', /control or text-direction character/);
  await rejects('>a x\u0007y\nAC\n', /control character/);
  await rejects(new Uint8Array([62, 97, 32, 0xff, 10, 65, 10]), /not valid UTF-8/);
  await rejects(new Uint8Array([62, 97, 10, 65, 0xc3, 0xa9, 10]), /Invalid DNA\/IUPAC symbol 0xc3 \(byte offset 4\)/);
});

test('SCI-1: random files with blank lines and trailing whitespace match an independent recount', async () => {
  const words = ['Homo', 'sapiens', 'café', 'штамм', '大腸菌', 'chr1', 'β-globin', 'x=1', 'عينة'];
  for (let seed = 1; seed <= 60; seed += 1) {
    const g = generator(seed);
    const eol = () => g.pick(['\n', '\n', '\r\n']);
    const blanks = () => Array.from({ length: g.pick([0, 0, 0, 1, 2]) }, () => g.pick(['', '', ' ', '\t ', '  ']) + eol()).join('');
    let text = blanks();
    const count = g.int(1, 6);
    for (let r = 0; r < count; r += 1) {
      const description = Array.from({ length: g.int(0, 4) }, () => g.pick(words)).join(g.pick([' ', '\t', '  ']));
      text += `>rec${r}.${seed}${description ? g.pick([' ', '\t', ' \t']) + description : ''}${g.pick(['', ' ', '\t'])}${eol()}${blanks()}`;
      const total = g.pick([1, 7, 60, 4095, 4096, 4097, 9000, 20000]);
      const width = g.pick([1, 60, 70, 4096, total]);
      for (let done = 0; done < total;) {
        const n = Math.min(width, total - done);
        let line = '';
        for (let k = 0; k < n; k += 1) line += g.next() < 0.03 ? g.pick([...'RYSWKMBDHVN']) : g.pick([...'ACGTacgt']);
        done += n;
        const last = r === count - 1 && done === total;
        text += line + g.pick(['', '', '', ' ', '\t', ' \t ']) + (last && g.next() < 0.5 ? '' : eol()) + (last ? '' : blanks());
      }
    }
    if (g.next() < 0.4) text += blanks();
    await agrees(text, length => {
      const windows = [[1, Math.min(length, 4096)], [Math.max(1, length - 4095), length], [length, length]];
      for (let k = 0; k < 6; k += 1) {
        const start = g.int(1, length);
        windows.push([start, Math.min(length, start + g.int(0, 4095))]);
      }
      return windows;
    });
  }
});

test('SCI-1: blank lines and trailing whitespace across the 1 MiB index boundary', async () => {
  const boundary = F.FASTA_LIMITS.indexChunkBytes;
  const header = '>big first record\n';
  for (const gap of ['\n\n', ' \n', '\r\n', '\t\r\n\r\n \r\n', '\n \n\n']) {
    for (let shift = -gap.length - 1; shift <= 1; shift += 1) {
      const lead = boundary + shift - header.length;
      const text = header + 'ACGT'.repeat(Math.ceil(lead / 4)).slice(0, lead) + gap + 'GGCCTTAARYN'.repeat(500) + '\n\n>tail\tsecond\nNNACGT \n\n';
      assert.ok(text.startsWith(gap, boundary + shift), 'the gap sits at the boundary');
      await agrees(text, (length, i) => i ? [[1, length]] : [[lead - 20, lead + 30], [lead, lead + 1], [lead + 1, lead + 4096], [length - 10, length]]);
    }
  }
});

test('SCI-1: a run of blank lines longer than one 64 KiB read chunk', async () => {
  const chunk = F.FASTA_LIMITS.readChunkBytes;
  for (const unit of ['\n', ' \n', '\r\n', '\t \r\n\n']) {
    for (let shift = 0; shift < 4; shift += 1) {
      const before = 'ACGTTGCA'.repeat(520).slice(0, 4096 + 10 + shift);
      const run = '\n' + unit.repeat(Math.ceil((chunk + 5000) / unit.length));
      assert.ok(run.length > chunk);
      const text = '>a\n' + before + run + 'GATTACA'.repeat(700) + '\n';
      await agrees(text, length => [[4097, 4200], [before.length, before.length + 1], [before.length - 3, before.length + 4000], [length - 100, length]]);
    }
  }
});

test('SCI-2: the published expected fixture equals the engine output in every field', async () => {
  const expected = JSON.parse(read('examples/atlas.expected.json'));
  const bytes = siteBytes('examples/atlas.fasta');
  const result = await F.indexFasta(new Blob([bytes]));
  assert.equal(result.sha256, expected.sha256);
  assert.equal(result.records.length, expected.records.length);
  for (const [i, record] of result.records.entries()) {
    const wanted = expected.records[i];
    assert.deepEqual(Object.keys(record).sort(), Object.keys(wanted).sort());
    for (const key of Object.keys(wanted)) {
      if (key === 'counts') for (const symbol of SYMBOLS) assert.equal(record.counts[symbol], wanted.counts[symbol], `${record.id} ${symbol}`);
      else assert.equal(record[key], wanted[key], `${record.id} ${key}`);
    }
    assert.equal(Object.keys(wanted.counts).join(''), SYMBOLS);
  }
});

test('SCI-3: readRange refuses a Blob whose size differs from the indexed file', async () => {
  const [record] = (await index('>a\nACGT\n')).records;
  await assert.rejects(F.readRange(blobOf('>ab\nACGT\n'), record, 1, 4), /size differs from the indexed file/);
  await assert.rejects(F.readRange(blobOf('>a\nACG'), record, 1, 3), /size differs from the indexed file/);
  assert.equal(await F.readRange(blobOf('>a\nACGT\n'), record, 2, 3), 'CG');
});

test('SCI-4: header descriptions reach the JSON report and survive its integrity check', async () => {
  const text = '>r1 Escherichia coli K-12\nACGT\n>r2\nGGCC\n';
  const result = await index(text);
  const report = W.makeReport({ filename: 'x.fa', ...result, sourceBytes: text.length }, []);
  assert.equal(report.records[0].description, 'Escherichia coli K-12');
  assert.equal(report.records[1].description, '');
  assert.equal(W.verifyReportIntegrity(JSON.parse(JSON.stringify(report))), 'verified');
  // The worker's message handler forwards the description.
  const replies = [];
  await F.fastaSession(message => replies.push(message))({ type: 'open', request: 1, source: blobOf(text) });
  assert.deepEqual(replies.at(-1).result.records.map(r => r.description), ['Escherichia coli K-12', '']);
  assert.match(read('worker.js'), /fastaSession\(/);
});

const twoRecords = [{ id: 'r1', length: 50 }, { id: 'r2', length: 9 }];
const promoter = { id: 'n1', recordId: 'r1', start: 5, end: 20, label: 'promoter' };

test('SW-1: history says which edit undo and redo act on, and on which record', () => {
  const h = new W.History([], twoRecords);
  assert.equal(h.undoTarget, null);
  h.add(promoter);
  assert.deepEqual({ ...h.undoTarget }, { kind: 'add', recordId: 'r1', start: 5, end: 20, label: 'promoter', previousLabel: null });
  let target = h.undoTarget;
  h.undo();
  assert.equal(W.historyMessage(target), 'Undone: annotation “promoter” (record r1, 5–20) was taken out.');
  target = h.redoTarget;
  assert.equal(target.recordId, 'r1');
  h.redo();
  assert.equal(W.historyMessage(target, true), 'Redone: annotation “promoter” (record r1, 5–20) is back.');
  h.rename('n1', 'TATA box');
  target = h.undoTarget;
  h.undo();
  assert.equal(W.historyMessage(target), 'Undone: annotation (record r1, 5–20) is named “promoter” again, not “TATA box”.');
  h.remove('n1');
  assert.equal(W.historyMessage(h.undoTarget), 'Undone: annotation “promoter” (record r1, 5–20) is back.');
  assert.equal(W.historyMessage(h.undoTarget, true), 'Redone: annotation “promoter” (record r1, 5–20) was taken out.');
});

test('SW-5: a new or renamed label must contain something visible', () => {
  const h = new W.History([], twoRecords);
  for (const label of ['\u200B', '\u200B\u2060\u3164', '\uFEFF\u00AD', '\u115F\u1160\uFFA0', '\uFE0F', '\u2800', ' \u200D ']) {
    assert.equal(W.hasVisibleText(label), false, JSON.stringify(label));
    assert.throws(() => h.add({ ...promoter, label }), /visible text|non-empty/, JSON.stringify(label));
  }
  h.add(promoter);
  assert.throws(() => h.rename('n1', '\u2060\u200B'), /visible text/);
  for (const label of ['a\u200B', 'عينة', '👩‍🔬', 'é', '.']) {
    assert.equal(W.hasVisibleText(label), true, label);
    h.rename('n1', label);
  }
  // A label stored by an older version still opens.
  assert.equal(new W.History([{ ...promoter, label: '\u200B' }], twoRecords).items.length, 1);
});

test('SW-3: notes-only export attaches again to the same file by SHA-256, and to nothing else', async () => {
  const text = '>r1 first\n' + 'ACGT'.repeat(12) + 'AC\n>r2\nGGCCGGCCA\n';
  const result = await index(text);
  const identity = { filename: 'sample.fasta', sha256: result.sha256, sourceBytes: text.length };
  const second = { id: 'n2', recordId: 'r2', start: 1, end: 9, label: 'عينة' };
  const file = JSON.stringify(W.packNotes({ ...identity, annotations: [promoter, second] }), null, 2);
  assert.equal(file.includes('ACGTACGT'), false, 'no sequence in a notes file');
  const notes = W.readNotes(JSON.parse(file));
  assert.equal(notes.sha256, result.sha256);

  const history = new W.History([promoter], result.records);
  assert.deepEqual(W.attachNotes(history, notes, result, text.length), { added: 1, skipped: 1, different: [] });
  assert.deepEqual(history.items.map(a => a.id), ['n1', 'n2']);
  assert.equal(history.undoTarget.recordId, 'r2', 're-attaching is an undoable edit');

  const changed = await index(text.replace('GGCC', 'GGCT'));
  const untouched = new W.History([], changed.records);
  assert.throws(() => W.attachNotes(untouched, notes, changed, text.length), /belong to a different file/);
  assert.throws(() => W.attachNotes(untouched, notes, result, text.length + 1), /belong to a different file/);
  assert.equal(untouched.items.length, 0);

  const parsed = JSON.parse(file);
  assert.throws(() => W.readNotes({ ...parsed, annotations: [] }), /integrity check failed/);
  assert.throws(() => W.readNotes({ ...parsed, sha256: 'b'.repeat(64) }), /integrity check failed/);
  assert.throws(() => W.readNotes({ ...parsed, extra: 1 }), /integrity check failed/);
  assert.throws(() => W.readNotes({ ...parsed, version: '0.1.0' }), /unsupported/);
  assert.throws(() => W.readNotes(W.makeReport({ filename: 'x.fa', ...result, sourceBytes: text.length }, [])), /not a DNAse notes file/);
  // An annotation that does not fit the record is refused before anything is added.
  const outside = W.readNotes(W.packNotes({ ...identity, annotations: [second, { ...promoter, id: 'n9', end: 51 }] }));
  const empty = new W.History([], result.records);
  assert.throws(() => W.attachNotes(empty, outside, result, text.length), /outside record/);
  assert.equal(empty.items.length, 0);
});

// ---------------------------------------------------------------------------
// Page scripts against a stand-in DOM. Only what app.js, care.js and
// device-draft.js touch is provided.
const page = { active: null, downloads: [], confirms: [], elements: new Map() };
class Element {
  constructor(tag = 'div') {
    this.tagName = tag; this.children = []; this.parent = null; this.listeners = {}; this.attributes = {};
    this.dataset = {}; this.className = ''; this.textContent = ''; this.value = ''; this.hidden = false; this.disabled = false;
    this.style = { removeProperty() {} }; this.files = [];
    const names = () => new Set(this.className.split(/\s+/).filter(Boolean));
    const write = set => { this.className = [...set].join(' '); };
    this.classList = {
      add: (...c) => { const s = names(); c.forEach(x => s.add(x)); write(s); },
      remove: (...c) => { const s = names(); c.forEach(x => s.delete(x)); write(s); },
      toggle: (c, on) => { const s = names(); (on ?? !s.has(c)) ? s.add(c) : s.delete(c); write(s); },
      contains: c => names().has(c),
    };
  }
  get valueAsNumber() { return this.value === '' ? NaN : Number(this.value); }
  setAttribute(name, value) { this.attributes[name] = String(value); }
  getAttribute(name) { return this.attributes[name] ?? null; }
  removeAttribute(name) { delete this.attributes[name]; }
  addEventListener(type, fn) { (this.listeners[type] ??= []).push(fn); }
  fire(type, event = {}) { for (const fn of this.listeners[type] ?? []) fn({ type, target: this, ...event }); }
  append(...items) { for (const item of items) { const child = typeof item === 'string' ? Object.assign(new Element('#text'), { textContent: item }) : item; child.parent = this; this.children.push(child); } }
  replaceChildren(...items) { this.children = []; this.append(...items); }
  contains(other) { for (let node = other; node; node = node.parent) if (node === this) return true; return false; }
  remove() {}
  focus() { page.active = this; }
  click() { if (this.tagName === 'a' && this.download) page.downloads.push({ name: this.download, blob: page.urls.get(this.href) }); return this.onclick?.({ target: this }); }
  getBoundingClientRect() { return { height: 0, top: 0 }; }
  scrollIntoView() {}
  select() {}
  querySelector() { return (this.inner ??= new Element()); }
  get text() { return this.textContent + this.children.map(child => child.text).join(''); }
  *all() { yield this; for (const child of this.children) yield* child.all(); }
}
const $ = id => { if (!page.elements.has(id)) page.elements.set(id, Object.assign(new Element(), { id })); return page.elements.get(id); };
const viewer = new Element();
page.urls = new Map();
globalThis.document = {
  getElementById: $, createElement: tag => new Element(tag), createDocumentFragment: () => new Element('#fragment'),
  body: new Element('body'), get activeElement() { return page.active ?? this.body; }, addEventListener() {}, hidden: false,
  querySelector: selector => selector === '.sequence-wrap' ? viewer : null,
};
globalThis.window = globalThis;
globalThis.addEventListener = () => {};
globalThis.innerHeight = 800;
globalThis.confirm = message => { page.confirms.push(message); return true; };
globalThis.prompt = () => null;
URL.createObjectURL = blob => { const url = 'blob:test/' + page.urls.size; page.urls.set(url, blob); return url; };
URL.revokeObjectURL = () => {};
const realTimeout = globalThis.setTimeout;
globalThis.setTimeout = (...args) => { const timer = realTimeout(...args); timer.unref?.(); return timer; };
// Serves a site file as the host does: the published bytes (see site.mjs).
globalThis.fetch = async url => {
  const bytes = publishedBytes(fs.readFileSync(new URL(url)), new URL(url).pathname);
  return { ok: true, blob: async () => new Blob([bytes]), json: async () => JSON.parse(bytes.toString('utf8')) };
};
// Same messages as dist/worker.js, on the same engine, without a second thread.
globalThis.Worker = class {
  postMessage(data) {
    queueMicrotask(async () => {
      const reply = message => { if (!this.dead) this.onmessage?.({ data: message }); };
      // dist/worker.js is this one call, plus the adaptive reader of browser-io.js.
      if (F.fastaSession) { (this.handle ??= F.fastaSession(reply))(data); return; }
      try {
        if (data.type === 'open') {
          this.source = data.source;
          this.indexed = await F.indexFasta(data.source);
          const records = this.indexed.records.map(({ id, description, length, counts, canonical, gcPercent, ambiguous }) =>
            ({ id, description, length, counts, canonical, gcPercent, ambiguous }));
          reply({ type: 'ready', request: data.request, result: { sha256: this.indexed.sha256, records } });
        } else {
          const result = await F.readRange(this.source, this.indexed.records[data.recordIndex], data.start, data.end);
          reply({ type: 'range', request: data.request, result });
        }
      } catch (error) { reply({ type: 'error', request: data.request, message: error.message }); }
    });
  }
  addEventListener() {}
  terminate() { this.dead = true; }
};
const settle = async () => { for (let i = 0; i < 40; i += 1) await new Promise(resolve => setImmediate(resolve)); };
const until = async (check, what) => {
  for (let i = 0; i < 400; i += 1) { if (check()) return; await settle(); }
  assert.fail('timed out waiting for ' + what + '; status: ' + $('status').textContent);
};
// A File stand-in whose bytes can stop being readable, as after the file on disk changes.
function fileOf(name, text) {
  const blob = blobOf(text);
  const file = { name, size: blob.size, broken: false,
    slice: (a, b) => ({ arrayBuffer: () => file.broken ? Promise.reject(new Error('NotReadableError')) : blob.slice(a, b).arrayBuffer() }),
    arrayBuffer: () => file.broken ? Promise.reject(new Error('NotReadableError')) : blob.arrayBuffer() };
  return file;
}
const choose = file => $('fileInput').onchange({ target: { files: [file], value: '' } });
const opened = () => until(() => /ready\.|loaded\./.test($('status').textContent) && $('importBtn').disabled === false, 'the file to open');
const annotate = (start, end, label) => { $('startInput').value = String(start); $('endInput').value = String(end); $('labelInput').value = label; $('labelInput').fire('input'); $('addBtn').click(); };

await import(new URL('app.js', dist));
const D = await import(new URL('device-draft.js', dist));
const C = await import(new URL('care.js', dist));

test('page: the bundled example opens in the stand-in page', async () => {
  await opened();
  assert.equal($('status').textContent, 'Illustrative dataset loaded.');
  assert.equal($('recordLength').textContent, '720');
});

test('SCI-4: the record selector and viewer status show the header description', async () => {
  await opened();
  assert.equal($('recordSelect').children[0].textContent, 'atlas-01 · illustrative test record');
  assert.equal($('viewStatus').textContent, 'atlas-01 · illustrative test record');
  assert.equal($('recordDescription').hidden, false);
  assert.equal($('recordDescription').textContent, 'Header description: illustrative test record');
  assert.match(read('index.html'), /id="recordDescription"/);
});

test('A11Y-3: annotation boundaries are in the viewer as text, and marked by class', async () => {
  await opened();
  await until(() => $('sequence').text.includes('AGACC'), 'the first page');
  const nodes = [...$('sequence').all()];
  const notes = nodes.filter(node => node.classList.contains('mark-note')).map(node => node.textContent.trim());
  assert.deepEqual(notes, ['[annotation Reference window starts]', '[annotation Reference window ends]',
    '[annotation Ambiguity window starts]', '[annotation Ambiguity window ends]']);
  const bases = nodes.filter(node => node.classList.contains('base'));
  assert.equal(bases.length, 240);
  assert.deepEqual(bases.flatMap((node, i) => node.classList.contains('mark-start') ? [i + 1] : []), [21, 171]);
  assert.deepEqual(bases.flatMap((node, i) => node.classList.contains('mark-end') ? [i + 1] : []), [48, 174]);
  assert.equal(bases.filter(node => node.classList.contains('marked')).length, 28 + 4);
  // Hidden boundary text must not leak into copied sequence text.
  assert.match(read('styles.css'), /\.mark-note\s*\{[^}]*user-select:\s*none/);
  const marks = W.pageMarks([{ id: 'x', recordId: 'r', start: 100, end: 600, label: 'long' }], 'r', 241, 480);
  assert.deepEqual(marks.continuing.map(a => a.label), ['long']);
  assert.equal(marks.covers(241) && marks.covers(480), true);
  assert.equal(marks.startsAt(241).length + marks.endsAt(480).length, 0);
});

test('A11Y-1: keyboard focus stays on a usable control at the last and first sequence page', async () => {
  await opened();
  const next = $('nextPage'), prev = $('prevPage');
  next.focus();
  next.click(); await settle();
  assert.equal(document.activeElement, next);
  next.click(); await settle();
  assert.equal($('pageLabel').textContent, '481–720 of 720 bp');
  assert.equal(next.disabled, true);
  assert.equal(document.activeElement, prev, 'focus moved to the other pager button');
  assert.equal(prev.disabled, false);
  prev.click(); await settle();
  prev.click(); await settle();
  assert.equal(prev.disabled, true);
  assert.equal(document.activeElement, next);
});

test('SW-1: undo from another record names the edit and switches to its record', async () => {
  choose(fileOf('two.fasta', '>r1 first\n' + 'ACGT'.repeat(10) + '\n>r2 second\nGGCCGGCC\n'));
  await opened();
  annotate(2, 5, 'promoter');
  assert.equal($('status').textContent, 'Annotation added.');
  $('recordSelect').value = '1';
  $('recordSelect').onchange();
  assert.equal($('viewStatus').textContent, 'r2 · second');
  assert.equal($('annotationCount').textContent, '0');
  $('undoBtn').click();
  assert.equal($('status').textContent, 'Undone: annotation “promoter” (record r1, 2–5) was taken out. Now showing record r1.');
  assert.equal($('recordSelect').value, '0');
  assert.equal($('viewStatus').textContent, 'r1 · first');
  assert.equal($('recordLength').textContent, '40');
  assert.deepEqual([$('startInput').value, $('endInput').value].map(Number), [2, 5]);
  $('redoBtn').click();
  assert.equal($('status').textContent, 'Redone: annotation “promoter” (record r1, 2–5) is back.');
  assert.equal($('annotationCount').textContent, '1');
  await settle();
});

test('SW-3: an unreadable original stops the workspace export and offers notes that re-attach', async () => {
  const text = '>r1 first\n' + 'ACGT'.repeat(10) + '\n>r2 second\nGGCCGGCC\n';
  const original = fileOf('lost.fasta', text);
  choose(original);
  await opened();
  assert.equal($('sourceLost').hidden, true);
  annotate(3, 9, 'keep me');
  await settle();
  page.downloads.length = 0;

  // While the file is readable the workspace export works as before.
  await $('exportWorkspaceBtn').click();
  assert.equal(page.downloads.at(-1).name, 'lost.dnase');
  assert.match($('exportStatus').textContent, /^Workspace download requested/);

  original.broken = true;
  page.downloads.length = 0;
  await $('exportWorkspaceBtn').click();
  assert.equal(page.downloads.length, 0, 'no workspace download is started');
  assert.match($('exportStatus').textContent, /^Workspace not exported\. The original file can no longer be read\./);
  assert.equal($('exportStatus').classList.contains('error'), true);
  assert.equal($('sourceLost').hidden, false);
  assert.match($('sourceLostText').textContent, /can no longer be read.*Export notes only.*same SHA-256/);

  $('exportNotesBtn').click();
  const [saved] = page.downloads;
  assert.equal(saved.name, 'lost.dnase-notes.json');
  const savedText = await saved.blob.text();
  assert.equal(savedText.includes('ACGTACGT'), false);

  // Opening the file again asks before discarding, and points at the notes export.
  page.confirms.length = 0;
  choose(fileOf('lost.fasta', text));
  await opened();
  assert.match(page.confirms[0], /cancel and use Export notes only\.$/);
  assert.equal($('annotationCount').textContent, '0');
  assert.equal($('sourceLost').hidden, true);

  choose(fileOf(saved.name, savedText));
  await until(() => /^Attached/.test($('status').textContent), 'the notes to attach');
  assert.equal($('status').textContent, 'Attached 1 annotation from the notes file. Export a workspace to keep them with the file.');
  assert.equal($('annotationCount').textContent, '1');
  assert.equal($('undoBtn').disabled, false);

  // The same notes are refused for a file with other content, and nothing changes.
  choose(fileOf('other.fasta', text.replace('GGCC', 'GGCT')));
  await opened();
  choose(fileOf(saved.name, savedText));
  await until(() => /^Notes were not attached/.test($('status').textContent), 'the refusal');
  assert.match($('status').textContent, /made for lost\.fasta .*different SHA-256\. The open workspace is unchanged\.$/);
  assert.equal($('annotationCount').textContent, '0');
  assert.match(read('index.html'), /id="fileInput"[^>]*accept="[^"]*\.json/);
});

test('SW-2: an over-long unfinished label is trimmed and never stops draft saving', async () => {
  const result = await index('>r1\n' + 'ACGT'.repeat(10) + '\n');
  const base = { index: result, items: [], current: 0, example: false, range: [1, 4] };
  for (const label of ['x'.repeat(4097), 'y'.repeat(200000), 'z'.repeat(4095) + '😀' + 'tail']) {
    const entry = D.readDraft(D.makeDraft({ ...base, label }));
    assert.ok(entry.label.length <= 4096 && label.startsWith(entry.label));
    assert.equal(/[\uD800-\uDBFF]$/.test(entry.label), false, 'no split character');
  }
  assert.equal(D.readDraft(D.makeDraft({ ...base, label: 'short' })).label, 'short');
  const input = /<input id="labelInput"[^>]*>/.exec(read('index.html'))[0];
  assert.match(input, /maxlength="160"/);
  assert.equal(C.LABEL_CHARACTERS, 160);
  assert.match(C.labelError('é'.repeat(81)), /^Shorten this label by 2 UTF-8 bytes\.$/);
});

test('SW-5: the label field refuses invisible-only text with a plain message', () => {
  assert.match(C.labelError('\u200B\u2060\u3164'), /^Enter a label with visible text\./);
  assert.equal(C.labelError('a\u200B'), '');
});

test('SW-4: a draft store that never answers is stopped, and a late answer writes nothing', async () => {
  const requests = [];
  const hung = { open() { const request = {}; requests.push(request); return request; } };
  for (const operation of ['read', 'save', 'remove']) {
    const started = Date.now();
    await assert.rejects(D.draftStore(operation, null, '{}', { timeoutMs: 30, idb: hung }), error => error.message === D.stalled);
    assert.ok(Date.now() - started < 5000);
  }
  assert.match(D.stalled, /did not answer within 10 seconds/);
  // The open succeeds after the timeout: the connection is closed and no transaction starts.
  const db = { closed: 0, transactions: 0, close() { this.closed += 1; }, transaction() { this.transactions += 1; return {}; } };
  requests[1].result = db;
  requests[1].onsuccess();
  assert.deepEqual([db.closed, db.transactions], [1, 0]);
  // A transaction that opened but never completes is aborted at the timeout.
  let aborted = 0;
  const stuck = { open() { const request = {}; realTimeout(() => { request.result = { close() {}, transaction: () => ({ abort() { aborted += 1; }, objectStore: () => ({ get: () => ({}) }) }) }; request.onsuccess(); }, 0); return request; } };
  await assert.rejects(D.draftStore('save', null, '{}', { timeoutMs: 40, idb: stuck }), error => error.message === D.stalled);
  assert.equal(aborted, 1);
});

// ---------------------------------------------------------------------------
// Static checks on the shipped CSS and HTML.
const rgb = hex => [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16));
const luminance = colour => { const [r, g, b] = colour.map(v => { v /= 255; return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
const contrast = (a, b) => { const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x); return (hi + 0.05) / (lo + 0.05); };
function properties(css, selector) {
  const start = css.indexOf(selector + ' {');
  assert.ok(start >= 0, selector);
  const block = css.slice(start, css.indexOf('}', start));
  return Object.fromEntries([...block.matchAll(/(--[\w-]+):\s*(#[0-9a-f]{6})\b/gi)].map(([, name, value]) => [name, value]));
}

test('A11Y-3: annotated bases have a non-colour mark at 3:1 and letters at AA contrast in both themes', () => {
  const styles = read('styles.css'), shared = read('portfolio.css');
  const rule = /\.base\.marked\s*\{([^}]*)\}/.exec(styles)[1];
  const share = Number(/color-mix\(in srgb, var\(--gold\) (\d+)%, transparent\)/.exec(rule)[1]) / 100;
  assert.match(rule, /--mark-over:\s*2px/, 'a line above every annotated base');
  assert.match(styles, /\.base\s*\{[^}]*box-shadow:[^}]*var\(--mark-over, 0px\) var\(--gold\)[^}]*var\(--mark-start, 0px\)[^}]*var\(--mark-end, 0px\)/);
  assert.match(styles, /\.base\.mark-start\s*\{\s*--mark-start:\s*2px/);
  assert.match(styles, /\.base\.mark-end\s*\{\s*--mark-end:\s*2px/);
  assert.match(styles, /@media \(forced-colors: active\)\s*\{\s*\.base\.marked\s*\{\s*text-decoration:\s*overline/);
  const light = { ...properties(shared, ':root'), ...properties(styles, ':root') };
  const dark = { ...light, ...properties(shared, ':root[data-theme="dark"]'), ...properties(styles, ':root[data-theme="dark"]') };
  for (const [name, theme] of [['light', light], ['dark', dark]]) {
    const base = rgb(theme['--base']), gold = rgb(theme['--gold']);
    const tint = gold.map((v, i) => v * share + base[i] * (1 - share));
    for (const letter of ['--a', '--c', '--g', '--t', '--other']) {
      assert.ok(contrast(rgb(theme[letter]), tint) >= 4.5, `${name} ${letter} on the annotation tint: ${contrast(rgb(theme[letter]), tint).toFixed(2)}`);
      assert.ok(contrast(rgb(theme[letter]), base) >= 4.5, `${name} ${letter} on the viewer background`);
    }
    assert.ok(contrast(gold, tint) >= 3, `${name} annotation line on the tint: ${contrast(gold, tint).toFixed(2)}`);
    assert.ok(contrast(gold, base) >= 3, `${name} annotation line on the viewer background`);
  }
  assert.match(read('index.html'), /class="sequence-footnote">Line below: selected · line above with end marks: annotated · dashed box and bold: current search hit</);
});

test('A11Y-7: every link in index.html that opens a new tab says so in its name', () => {
  const links = [...read('index.html').matchAll(/<a\b[^>]*target="_blank"[^>]*>([\s\S]*?)<\/a>/g)];
  assert.equal(links.length, 14);
  for (const [whole, inner] of links) {
    assert.ok(inner.includes('<span class="sr-only"> (opens in a new tab)</span>'), whole);
    assert.match(whole, /rel="noopener noreferrer"/);
    assert.equal(/↗/.test(inner.replace(/<span aria-hidden="true">↗<\/span>/g, '')), false, 'the arrow is decorative: ' + whole);
  }
});

test('CLAIM-1: the page and the format notes state the real grammar', () => {
  assert.match(read('index.html'), /Blank lines and spaces at line ends are ignored\./);
  const notes = read('core/format.md');
  assert.match(notes, /Blank lines anywhere/);
  assert.match(notes, /Spaces and tabs at the end of a sequence line/);
  assert.match(notes, /read as UTF-8/);
  assert.equal(/blank lines, a byte-order mark, and other control characters are rejected|strict ASCII/.test(notes), false);
});

// ---------------------------------------------------------------------------
// Release 12: fixes from the independent check of round 1, and the workbench features.
const click = async id => { await $(id).click(); await settle(); };
const bases = () => [...$('sequence').all()].filter(node => node.classList.contains('base'));
const notesIn = () => [...$('sequence').all()].filter(node => node.classList.contains('mark-note')).map(node => node.textContent.trim());
const rc = text => [...text].reverse().map(c => ({ A: 'T', C: 'G', G: 'C', T: 'A', R: 'Y', Y: 'R', N: 'N' })[c]).join('');
// 600 bases with GAATTC at 5–10 and 300–305, GGTCTC at 250–255 (+) and its reverse complement GAGACC at 400–405 (−).
function findable() {
  const letters = Array.from({ length: 600 }, (_, i) => 'AC'[i % 2]);
  const put = (at, word) => { for (const [i, c] of [...word].entries()) letters[at - 1 + i] = c; };
  put(5, 'GAATTC'); put(300, 'GAATTC'); put(250, 'GGTCTC'); put(400, 'GAGACC');
  return letters.join('');
}

test('verify: undo that would switch record asks before discarding an unfinished label, and never moves it', async () => {
  choose(fileOf('two.fasta', '>r1 first\n' + 'ACGT'.repeat(10) + '\n>r2 second\nGGCCGGCC\n'));
  await opened();
  annotate(2, 5, 'promoter');
  $('recordSelect').value = '1';
  $('recordSelect').onchange();
  $('labelInput').value = 'typed for r2';
  $('labelInput').fire('input');
  const original = globalThis.confirm;
  try {
    page.confirms.length = 0;
    globalThis.confirm = message => { page.confirms.push(message); return false; };
    $('undoBtn').click();
    assert.match(page.confirms[0], /^This edit is on record r1, not on the record shown\. Undo it, switch to record r1 and discard the unfinished annotation label\?/);
    assert.equal($('status').textContent, 'Nothing was undone. The unfinished label is still here, for record r2.');
    assert.equal($('labelInput').value, 'typed for r2');
    assert.equal($('viewStatus').textContent, 'r2 · second', 'the record on screen did not change');
    assert.equal($('undoBtn').disabled, false, 'the edit is still there to undo');
    globalThis.confirm = message => { page.confirms.push(message); return true; };
    $('undoBtn').click();
    assert.equal($('labelInput').value, '', 'the label is discarded, not carried to r1');
    assert.equal($('viewStatus').textContent, 'r1 · first');
    assert.match($('status').textContent, /^Undone: annotation “promoter” \(record r1, 2–5\) was taken out\. Now showing record r1\.$/);
  } finally { globalThis.confirm = original; }
  // On the same record nothing is asked and the label stays.
  $('labelInput').value = 'typed for r1';
  page.confirms.length = 0;
  $('redoBtn').click();
  assert.equal(page.confirms.length, 0);
  assert.equal($('labelInput').value, 'typed for r1');
  $('labelInput').value = '';
  await settle();
});

test('verify: a notes file whose id is open with other content is reported as different, not as already here', async () => {
  const text = '>r1 first\n' + 'ACGT'.repeat(10) + '\n>r2 second\nGGCCGGCC\n';
  choose(fileOf('same.fasta', text));
  await opened();
  const result = await index(text);
  const open = [{ id: 'n1', recordId: 'r1', start: 2, end: 5, label: 'renamed here' }, { id: 'n2', recordId: 'r2', start: 1, end: 4, label: 'same' }];
  const inFile = [{ ...open[0], label: 'promoter' }, open[1], { id: 'n3', recordId: 'r1', start: 7, end: 9, label: 'new' }];
  const identity = { filename: 'same.fasta', sha256: result.sha256, sourceBytes: text.length };
  choose(fileOf('first.dnase-notes.json', JSON.stringify(W.packNotes({ ...identity, annotations: open }))));
  await until(() => /^Attached 2/.test($('status').textContent), 'the first notes');
  // The second file is renamed and has no .json extension. Its content still marks it as a notes file.
  choose(fileOf('renamed-notes.txt', JSON.stringify(W.packNotes({ ...identity, annotations: inFile }))));
  await until(() => /^Attached 1 annotation/.test($('status').textContent), 'the renamed notes file');
  assert.equal($('status').textContent, 'Attached 1 annotation from the notes file. 1 identical note that is already here was skipped. ' +
    '1 note in the file has the same id as an open annotation but a different label, range or strand. ' +
    'The open version was kept and the version in the file was not added: “promoter” (r1, 2–5) in the notes file is “renamed here” (r1, 2–5) here. ' +
    'Export a workspace to keep them with the file.');
});

test('verify: a renamed notes file chosen in Verify download is called a notes file', async () => {
  const text = '>r1\nACGTACGT\n';
  const result = await index(text);
  const notes = JSON.stringify(W.packNotes({ filename: 'x.fasta', sha256: result.sha256, sourceBytes: text.length, annotations: [] }));
  for (const name of ['my notes.json', 'notes-copy.txt', 'x.dnase-notes (1).json']) {
    $('verifyInput').onchange({ target: { files: [fileOf(name, notes)], value: '' } });
    await until(() => $('copyStatus').textContent === 'This is a notes file, not a backup.', 'the notes message for ' + name);
    assert.match($('copyDetail').textContent, /Open the original file, then use Import file to attach these notes\./);
    $('copyStatus').textContent = '';
  }
  assert.equal(await C.isNotesFile(fileOf('report.json', '{"kind":"other"}')), false);
  assert.equal(await C.isNotesFile(fileOf('seq.fasta', text)), false);
  // The checking worker also decides by content.
  assert.match(read('backup-worker.js'), /report\?\.kind === 'dnase-notes'\) return \{ kind:'notes' \}/);
});

test('GAP-3 page: find marks the hit, pages to it, wraps, and annotates it with its strand', async () => {
  const sequence = findable();
  choose(fileOf('find.fasta', '>plasmid test\n' + sequence.replace(/.{70}/g, '$&\n') + '\n>other\nACGTACGT\n'));
  await opened();
  assert.equal($('prevHit').disabled && $('nextHit').disabled && $('annotateHit').disabled, true);
  const find = async motif => { $('findInput').value = motif; await $('findForm').onsubmit({ preventDefault() {} }); await settle(); };

  await find('GAATTC');
  assert.equal($('findStatus').textContent, '2 hits for GAATTC in 600 bases. Hit 1 of 2: 5–10, both strands, because the motif is its own reverse complement. Start and End now hold this hit.');
  assert.deepEqual([$('startInput').value, $('endInput').value].map(Number), [5, 10]);
  assert.equal($('pageLabel').textContent, '1–240 of 600 bp');
  let shown = bases();
  assert.deepEqual(shown.flatMap((node, i) => node.classList.contains('hit') ? [i + 1] : []), [5, 6, 7, 8, 9, 10]);
  assert.equal(shown.filter(node => node.classList.contains('hit')).map(node => node.textContent).join(''), 'GAATTC');
  assert.deepEqual(notesIn(), ['[search hit starts]', '[search hit ends]']);

  $('nextHit').focus();
  await click('nextHit');
  assert.match($('findStatus').textContent, /^Hit 2 of 2: 300–305, both strands/);
  assert.equal($('pageLabel').textContent, '241–480 of 600 bp', 'the viewer paged to the hit');
  shown = bases();
  assert.deepEqual(shown.flatMap((node, i) => node.classList.contains('hit') ? [241 + i] : []), [300, 301, 302, 303, 304, 305]);
  await click('nextHit');
  assert.match($('findStatus').textContent, /^Hit 1 of 2, back at the first one: 5–10/);
  assert.equal(document.activeElement, $('nextHit'), 'focus stays on the button');
  await click('prevHit');
  assert.match($('findStatus').textContent, /^Hit 2 of 2, back at the last one: 300–305/);

  // A motif that is not its own reverse complement: one hit on each strand, at independently placed coordinates.
  await find('ggtctc');
  assert.match($('findStatus').textContent, /^2 hits for GGTCTC in 600 bases\. Hit 1 of 2: 250–255, forward strand\./);
  assert.equal(sequence.slice(249, 255), 'GGTCTC');
  await click('nextHit');
  assert.match($('findStatus').textContent, /^Hit 2 of 2: 400–405, reverse strand\./);
  assert.equal(rc(sequence.slice(399, 405)), 'GGTCTC');
  await click('annotateHit');
  assert.equal($('status').textContent, 'Annotation “GGTCTC hit” added at 400–405 on the − strand. Use Rename in the list for another label.');
  await click('annotateHit');
  assert.equal($('findStatus').textContent, 'This hit already has the annotation “GGTCTC hit”.');
  assert.match($('annotationList').text, /GGTCTC hit400–405 bp · − strand/);
  $('undoBtn').click();
  assert.match($('status').textContent, /^Undone: annotation “GGTCTC hit”/);

  await find('GATTACA');
  assert.equal($('findStatus').textContent, 'No hit for GATTACA on either strand of plasmid (600 bases).');
  assert.equal($('nextHit').disabled, true);
  await settle();
  assert.equal(bases().some(node => node.classList.contains('hit')), false);
  await find('GAXTC');
  assert.equal($('findStatus').textContent, '"X" is not a nucleotide code.');
  assert.equal($('findStatus').classList.contains('error'), true);
  assert.equal($('findInput').getAttribute('aria-invalid'), 'true');

  // Hits belong to one record.
  await find('GAATTC');
  $('recordSelect').value = '1';
  $('recordSelect').onchange();
  assert.equal($('findStatus').textContent, 'No search yet.');
  assert.equal($('nextHit').disabled, true);
  await settle();

  const html = read('index.html');
  assert.match(html, /<form class="find-form" id="findForm" role="search"/);
  assert.match(html, /<label for="findInput">Find a motif<\/label>/);
  assert.match(html, /id="findStatus" role="status"/);
  for (const [id, name] of [['findBtn', 'Find'], ['prevHit', 'Previous hit'], ['nextHit', 'Next hit'], ['annotateHit', 'Annotate this hit'], ['findCancel', 'Cancel search']]) {
    assert.match(html, new RegExp(`<button[^>]*id="${id}"[^>]*>${name}</button>`), id);
    assert.equal(new RegExp(`id="${id}"[^>]*aria-label`).test(html), false, 'the visible text is the name of ' + id);
  }
  // Not by colour alone: a dashed box and heavier letters.
  assert.match(read('styles.css'), /\.base\.hit\s*\{\s*outline:\s*1px dashed var\(--ink\);[^}]*font-weight:\s*800/);
});

test('GAP-4 and GAP-8 page: the interval tools copy, show, download, count and translate what Start and End say', async () => {
  const sequence = 'ATGGCCAAATAGNNRCGT' + 'ACGT'.repeat(100);
  choose(fileOf('tools.fasta', '>gene one\n' + sequence.replace(/.{50}/g, '$&\n') + '\n'));
  await opened();
  const copied = [];
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { clipboard: { writeText: async text => { copied.push(text); } } } });
  const range = (start, end) => { $('startInput').value = String(start); $('endInput').value = String(end); };

  range(1, 12);
  await click('copySeqBtn');
  assert.deepEqual(copied, ['ATGGCCAAATAG']);
  assert.equal($('toolStatus').textContent, 'Copied 12 bases: gene 1–12, forward strand.');
  $('strandSelect').value = 'reverse';
  await click('showSeqBtn');
  assert.equal($('toolOutput').value, rc('ATGGCCAAATAG'));
  assert.equal($('toolOutputLabel').textContent, 'Result: gene 1–12, reverse complement');
  assert.equal($('toolResult').hidden, false);

  page.downloads.length = 0;
  range(2, 131);
  await click('downloadSeqBtn');
  assert.equal(page.downloads[0].name, 'tools_gene_2-131_rc.fasta');
  const lines = (await page.downloads[0].blob.text()).split('\n');
  assert.equal(lines[0], '>gene:2-131/rc reverse complement of bases 2 to 131 of gene, 1-based inclusive, 130 bases');
  assert.equal(lines.slice(1).join(''), rc(sequence.slice(1, 131)));
  assert.deepEqual(lines.slice(1).map(line => line.length), [60, 60, 10, 0]);
  $('strandSelect').value = 'forward';
  page.downloads.length = 0;
  range(1, 1);
  await click('downloadSeqBtn');
  assert.equal(await page.downloads[0].blob.text(), '>gene:1-1 bases 1 to 1 of gene, 1-based inclusive, 1 bases\nA\n');
  range(sequence.length, sequence.length);
  await click('showSeqBtn');
  assert.equal($('toolOutput').value, sequence.at(-1), 'the last base of the record');

  // GC and composition of the interval, against a direct count.
  range(4, 18);
  await click('compositionBtn');
  const part = sequence.slice(3, 18), count = c => [...part].filter(x => x === c).length;
  const canonical = count('A') + count('C') + count('G') + count('T'), gc = ((count('G') + count('C')) / canonical * 100).toFixed(2);
  assert.equal($('toolStatus').textContent, `gene 4–18: 15 bases, GC ${gc}% of ${canonical} A+C+G+T, 3 ambiguous. ` +
    'Each count is in the result box. Counts are for the forward strand. GC is the same on both strands.');
  assert.equal($('toolOutput').value, ['gene:4-18 (1-based inclusive, forward strand)', 'Length 15',
    `A ${count('A')}  C ${count('C')}  G ${count('G')}  T ${count('T')}`, 'Ambiguous 3  (R 1  N 2)',
    `GC ${gc}% = ${count('G') + count('C')} G+C / ${canonical} A+C+G+T`].join('\n'));

  // Translation: ATG GCC AAA TAG, then one base left over.
  range(1, 13);
  await click('translateBtn');
  assert.equal($('toolOutput').value, 'MAK*');
  assert.equal($('toolStatus').textContent, 'Translated gene 1–13, forward strand with table 1 (Standard), frame 1: 4 amino acids. ' +
    'The last base is not a full codon and was left out. * is a stop codon. X is a codon that ambiguity codes leave undecided.');
  $('frameSelect').value = '2';
  $('codeSelect').value = '2';
  range(1, 12);
  await click('translateBtn');
  assert.equal($('toolOutput').value, 'WPN', 'TGG CCA AAT with the vertebrate mitochondrial table, AG left over');
  assert.match($('toolStatus').textContent, /table 2 \(Vertebrate mitochondrial\), frame 2: 3 amino acids\. The frame skips the first base of the strand read\. The last 2 bases are not a full codon and were left out\./);
  $('frameSelect').value = '1';
  $('codeSelect').value = '1';
  range(1, 2);
  await click('translateBtn');
  assert.equal($('toolStatus').textContent, 'Frame 1 needs at least 3 bases. This interval has 2.');
  assert.equal($('toolStatus').classList.contains('error'), true);
  range(5, 4);
  await click('copySeqBtn');
  assert.match($('toolStatus').textContent, /^Enter whole coordinates from 1 to 418, with start ≤ end\.$/);

  // When the browser refuses the clipboard, the text is put where it can be selected.
  globalThis.navigator.clipboard.writeText = async () => { throw new Error('denied'); };
  range(1, 3);
  await click('copySeqBtn');
  assert.equal($('toolOutput').value, 'ATG');
  assert.match($('toolStatus').textContent, /^The browser did not allow copying\. The text is in the result box\./);
  assert.equal(document.activeElement, $('toolOutput'));

  assert.equal($('codeSelect').children.length, 12);
  assert.equal($('codeSelect').children[0].textContent, '1 · Standard');
  const html = read('index.html');
  assert.match(html, /id="toolStatus" role="status">Limits in bases: copy 1,000,000, show 100,000, FASTA 20,000,000, translate 300,000\. Counting has no limit\.</);
  for (const [id, label] of [['strandSelect', 'Strand to read'], ['codeSelect', 'Genetic code'], ['frameSelect', 'Frame'], ['toolOutput', 'Result'], ['annotationStrand', 'Strand of the annotation']]) {
    assert.match(html, new RegExp(`<label for="${id}"[^>]*>${label}</label>`), id);
  }
});

test('GAP-4 page: an interval over the limit is refused with the numbers', async () => {
  // 150,000 bases in one record: over the show limit, under the copy limit.
  choose(fileOf('long.fasta', '>long\n' + 'ACGTTGCA'.repeat(18750) + '\n'));
  await opened();
  $('startInput').value = '1'; $('endInput').value = '150000';
  await click('showSeqBtn');
  assert.equal($('toolStatus').textContent, 'This interval has 150,000 bases. Showing is limited to 100,000 bases. Enter a shorter interval in Start and End.');
  await click('compositionBtn');
  await until(() => /^long 1/.test($('toolStatus').textContent), 'the count');
  assert.match($('toolStatus').textContent, /^long 1–150,000: 150,000 bases, GC 50\.00% of 150,000 A\+C\+G\+T, 0 ambiguous\./);
});

test('GAP-6 page: BED and GFF3 export, and import with a summary of what was skipped', async () => {
  const text = '>chr1 first\n' + 'ACGT'.repeat(25) + '\n>chr2;odd second\n' + 'GGCC'.repeat(5) + '\n';
  choose(fileOf('features.fasta', text));
  await opened();
  await click('exportBedBtn');
  assert.equal($('featureStatus').textContent, 'There is no annotation to export yet.');
  annotate(1, 100, 'whole record');
  $('annotationStrand').value = '-';
  annotate(10, 20, 'gene; a=b');
  assert.equal($('annotationStrand').value, '', 'the strand choice is cleared after adding');
  page.downloads.length = 0;
  await click('exportBedBtn');
  assert.equal(page.downloads[0].name, 'features.bed');
  assert.equal(await page.downloads[0].blob.text(), 'chr1\t0\t100\twhole record\t0\t.\nchr1\t9\t20\tgene; a=b\t0\t-\n');
  assert.match($('featureStatus').textContent, /^BED download requested: 2 annotations on all records\. Each start is 1 lower than on this page and each end is the same/);
  await click('exportGffBtn');
  assert.equal(page.downloads[1].name, 'features.gff3');
  const gff = (await page.downloads[1].blob.text()).split('\n');
  assert.deepEqual(gff.slice(0, 2), ['##gff-version 3', '##sequence-region chr1 1 100']);
  assert.match(gff[2], /^chr1\tDNAse\tsequence_feature\t1\t100\t\.\t\.\t\.\tID=[0-9a-f-]{36};Name=whole record$/);
  assert.match(gff[3], /^chr1\tDNAse\tsequence_feature\t10\t20\t\.\t-\t\.\tID=[0-9a-f-]{36};Name=gene%3B a%3Db$/);

  // Import: first base, last base, another record, strand, and every kind of refusal.
  const bed = ['track name=test', '# comment', 'chr1\t0\t1\tfirst base\t0\t+', 'chr1\t99\t100\tlast base\t0\t-', 'chr2;odd\t0\t20',
    'chr1\t100\t101\tpast the end', 'chr1\t5\t5\tempty', 'chrX\t0\t5\tunknown', 'chr1\t9\t20\tgene; a=b\t0\t-', 'chr1\tx\t5', 'chr1\t0\t5\tname\t0\t*', ''].join('\n');
  const before = $('historyCount').textContent;
  choose(fileOf('in.bed', bed));
  await until(() => /^Imported 3 annotations from in\.bed/.test($('status').textContent), 'the BED import');
  assert.equal($('status').textContent, 'Imported 3 annotations from in.bed, as one Undo step. 6 lines were skipped. See Annotation files for the reasons.');
  assert.equal($('featureStatus').textContent, 'in.bed, read as BED: 3 of 9 feature lines became annotations on 2 records. ' +
    'BED starts were raised by 1 to the 1-based coordinates of this page. 6 lines were skipped. The reasons are listed below. The whole import is one Undo step.');
  assert.equal($('featureSkipped').hidden, false);
  assert.deepEqual($('featureSkipped').children.map(li => li.textContent), [
    'Line 6: the end is past the last base of record chr1 (100 bases).',
    'Line 7: the feature has no bases, because BED end is not above BED start.',
    'Line 8: record “chrX” is not in the open file.',
    'Line 9: the same record, range, strand and label is already present.',
    'Line 10: start or end is not a whole number.',
    'Line 11: the strand column is not +, - or ..',
  ]);
  assert.match($('annotationList').text, /first base1–1 bp · \+ strand/);
  assert.match($('annotationList').text, /last base100–100 bp · − strand/);
  assert.notEqual($('historyCount').textContent, before);
  // Round 3: one import is one undo step. A single Undo takes out exactly the three, and Redo puts them back.
  assert.equal($('annotationCount').textContent, '4');
  assert.equal($('historyList').children[0].textContent, 'Imported 3 annotations from BED');
  $('undoBtn').click();
  assert.equal($('status').textContent, 'Undone: the import of 3 annotations from BED was taken out.');
  assert.equal($('viewStatus').textContent, 'chr1 · first');
  assert.equal($('annotationCount').textContent, '2');
  $('redoBtn').click();
  assert.equal($('status').textContent, 'Redone: the import of 3 annotations from BED is back.');
  assert.equal($('annotationCount').textContent, '4');
  $('undoBtn').click();
  assert.equal($('annotationCount').textContent, '2');
  await settle();

  // GFF3 through its own button, with an escaped record name.
  const file = fileOf('in.gff3', ['##gff-version 3', 'chr2%3Bodd\tx\tgene\t20\t20\t.\t+\t.\tID=g1;Name=last%2C base', 'chr2%3Bodd\tx\tgene\t20\t21\t.\t+\t.\tID=g2', '##FASTA', '>chr1', 'ACGT'].join('\n'));
  $('featureInput').onchange({ target: { files: [file], value: '' } });
  await until(() => /^in\.gff3, read as GFF3/.test($('featureStatus').textContent), 'the GFF3 import');
  assert.equal($('featureStatus').textContent, 'in.gff3, read as GFF3: 1 of 2 feature lines became an annotation on 1 record. ' +
    '1 line was skipped. The reasons are listed below. The whole import is one Undo step.');
  assert.deepEqual($('featureSkipped').children.map(li => li.textContent), ['Line 3: the end is past the last base of record chr2;odd (20 bases).']);
  $('recordSelect').value = '1';
  $('recordSelect').onchange();
  assert.match($('annotationList').text, /last, base20–20 bp · \+ strand/);

  choose(fileOf('genes.gtf', 'chr1\tx\tgene\t1\t5\t.\t+\t.\tgene_id "a";\n'));
  await until(() => /^Features were not imported/.test($('status').textContent), 'the GTF refusal');
  assert.equal($('featureStatus').textContent, 'Features were not imported: GTF is not read. Use BED or GFF3. The open workspace is unchanged.');
  choose(fileOf('old.gff', 'chr1\tx\tgene\t1\t5\t.\t+\t.\tID=a\n'));
  await until(() => /gff-version 3/.test($('featureStatus').textContent), 'the missing header');
  assert.match($('featureStatus').textContent, /^Features were not imported: The first line of a GFF3 file must be "##gff-version 3"\. GFF2 and GTF files are not read\. The open workspace is unchanged\.$/);
  assert.equal($('featureSkipped').hidden, true);

  const html = read('index.html');
  for (const [id, name] of [['exportBedBtn', 'Export BED'], ['exportGffBtn', 'Export GFF3'], ['importFeaturesBtn', 'Import BED or GFF3']]) {
    assert.match(html, new RegExp(`<button[^>]*id="${id}"[^>]*>${name}</button>`));
  }
  assert.match(html, /id="featureStatus" role="status"/);
  assert.match(html, /id="fileInput"[^>]*accept="[^"]*\.bed,\.gff,\.gff3/);
  $('undoBtn').click();
  await settle();
});

test('GAP-8 page: the record table has totals and N50, sorts from the keyboard and shows 100 of 10,000 rows', async () => {
  // Single record: no table.
  choose(fileOf('one.fasta', '>only\nACGT\n'));
  await opened();
  assert.equal($('records').hidden, true);

  // 10,000 records. Record i (1-based) has i % 50 + 1 bases. The first is all G, the others one G and then A.
  const lengths = Array.from({ length: 10000 }, (_, i) => (i + 1) % 50 + 1);
  choose(fileOf('many.fasta', lengths.map((n, i) => `>s${i + 1} sample ${i + 1}\n${'G'.repeat(i === 0 ? n : 1)}${'A'.repeat(i === 0 ? 0 : n - 1)}\n`).join('')));
  await opened();
  assert.equal($('records').hidden, false);
  const total = lengths.reduce((a, b) => a + b, 0);
  const sorted = [...lengths].sort((a, b) => b - a);
  let run = 0, l50 = 0;
  while (run < total / 2) run += sorted[l50++];
  const gcBases = lengths[0] + 9999;
  assert.equal($('recordsTotals').textContent, `10,000 records · ${total.toLocaleString('en-US')} bases in total · ` +
    `GC ${(gcBases / total * 100).toFixed(2)}% of ${total.toLocaleString('en-US')} A+C+G+T · N50 ${sorted[l50 - 1]} · L50 ${l50.toLocaleString('en-US')} · longest 50 · shortest 1`);
  const rows = () => $('recordsBody').children.map(row => row.children.map(cell => cell.text));
  assert.equal($('recordsBody').children.length, 100, 'only one page of rows is in the document');
  assert.equal($('recordsPrev').hidden || $('recordsNext').hidden, false, 'the row pager is shown when there is more than one page');
  assert.deepEqual(rows()[0], ['1', 's1', 'sample 1', '2', '100.00']);
  assert.equal($('recordsStatus').textContent, 'Rows 1–100 of 10,000, sorted by file order, first in the file first.');
  assert.equal($('thOrder').getAttribute('aria-sort'), 'ascending');
  assert.equal($('recordsBody').children[0].getAttribute('aria-current'), 'true');

  const started = performance.now();
  $('sortLength').focus();
  $('sortLength').click();
  assert.ok(performance.now() - started < 500, 'sorting 10,000 records and drawing 100 rows is quick');
  assert.equal($('recordsStatus').textContent, 'Rows 1–100 of 10,000, sorted by length, longest first.');
  assert.equal($('thLength').getAttribute('aria-sort'), 'descending');
  assert.equal($('thOrder').getAttribute('aria-sort'), 'none');
  assert.deepEqual(rows().slice(0, 2).map(r => [r[1], r[3]]), [['s49', '50'], ['s99', '50']], 'ties keep file order');
  $('sortLength').click();
  assert.equal($('thLength').getAttribute('aria-sort'), 'ascending');
  assert.deepEqual(rows()[0].slice(1, 4), ['s50', 'sample 50', '1']);
  assert.equal(document.activeElement, $('sortLength'), 'the heading button keeps focus while the rows change');
  $('sortGc').click();
  assert.deepEqual(rows()[0], ['1', 's1', 'sample 1', '2', '100.00'], 'highest GC first');
  $('sortId').click();
  assert.deepEqual(rows().slice(0, 3).map(r => r[1]), ['s1', 's10', 's100']);

  // Paging keeps focus on a usable button at both ends.
  $('sortOrder').click();
  assert.equal($('recordsPrev').disabled, true);
  $('recordsNext').focus();
  for (let i = 0; i < 99; i += 1) $('recordsNext').click();
  assert.equal($('recordsStatus').textContent, 'Rows 9,901–10,000 of 10,000, sorted by file order, first in the file first.');
  assert.equal($('recordsNext').disabled, true);
  assert.equal(document.activeElement, $('recordsPrev'));
  assert.equal($('recordsBody').children.length, 100);

  // A record name shows that record.
  const row = $('recordsBody').children[99];
  row.children[1].children[0].click();
  assert.equal($('status').textContent, 'Record s10000 is shown in the viewer above.');
  assert.equal($('recordSelect').value, '9999');
  assert.equal($('recordLength').textContent, '1');
  assert.equal(row.getAttribute('aria-current'), 'true');
  assert.equal(row.classList.contains('is-shown'), true);
  await settle();

  const html = read('index.html');
  assert.match(html, /<section class="records-panel" id="records"[^>]*hidden>/);
  assert.match(html, /<div class="records-scroll" tabindex="0" role="region" aria-label="Table of records">/);
  for (const [id, name] of [['sortOrder', 'Order'], ['sortId', 'ID'], ['sortLength', 'Length'], ['sortGc', 'GC %']]) {
    assert.match(html, new RegExp(`<th scope="col" id="th\\w+"[^>]*><button type="button" class="sort-button" id="${id}">${name}</button></th>`));
  }
  assert.match(html, /id="recordsStatus" role="status"/);
});

test('release 12: the page points other inputs to Sequence tools and names its new address', () => {
  const html = read('index.html');
  assert.match(html, /<aside class="notice-strip"[\s\S]*?Gzip-compressed files, FASTQ, RNA and protein are not opened here\. Use <a class="text-link file-route" data-theme-link href="\.\/tools\.html" target="_blank" rel="noopener noreferrer">Sequence tools<span class="sr-only"> \(opens in a new tab\)<\/span><\/a>/);
  assert.match(html, /<link rel="canonical" href="https:\/\/dnase\.vercel\.app\/">/);
  assert.equal(html.includes('chatgpt.site'), false);
  // The strict policy is unchanged and nothing inline was added.
  assert.match(html, /default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self'; worker-src 'self'; connect-src 'self'/);
  assert.equal(/\sstyle="/.test(html), false);
  assert.equal(/\son[a-z]+="/.test(html), false);
  for (const name of ['app.js', 'care.js', 'worker.js', 'backup-worker.js', 'core/fasta.js', 'core/workspace.js']) {
    assert.equal(/innerHTML|insertAdjacentHTML|\beval\(|new Function|importScripts|https?:\/\//.test(read(name).replace(/\/\/.*$/gm, '')), false, name);
  }
});

// ---------------------------------------------------------------------------------------------
// Round 3. A File as Firefox serves it after the file changed on disk: the size stays, every read
// succeeds, and a read returns the bytes as they are now.
function liveFileOf(name, text) {
  const bytes = encoder.encode(text);
  const file = { name, size: bytes.length, bytes,
    slice: (a = 0, b = bytes.length) => ({ arrayBuffer: async () => bytes.slice(a, b).buffer }),
    arrayBuffer: async () => bytes.slice().buffer };
  return file;
}
const sha256Of = bytes => createHash('sha256').update(bytes).digest('hex');
const submit = id => $(id).onsubmit({ preventDefault() {} });

test('round 3 HIGH page: a file that changed while the browser keeps serving it is not exported, and the earlier export holds the opened bytes', async () => {
  const text = '>r1 first\n' + 'ACGT'.repeat(10) + '\n>r2 second\nGGCCGGCC\n';
  const live = liveFileOf('live.fasta', text);
  choose(live);
  await opened();
  const digest = $('digest').textContent;
  assert.equal(digest, sha256Of(encoder.encode(text)));
  annotate(3, 9, 'keep me');
  await settle();
  page.downloads.length = 0;

  await $('exportWorkspaceBtn').click();
  assert.equal(page.downloads.length, 1);
  assert.equal(page.downloads[0].name, 'live.dnase');
  assert.equal($('exportStatus').textContent, 'Workspace download requested. The source matched its SHA-256 before the download. Once the file is saved, use Verify download to check the copy.');
  assert.equal($('exportCancel').hidden, true);

  // The file changes on disk: one base, same size, still readable.
  live.bytes[14] = live.bytes[14] === 0x41 ? 0x43 : 0x41;
  // The workspace that was already requested was built from the bytes that were hashed, not from the file.
  const first = await W.unpackWorkspace(page.downloads[0].blob);
  assert.equal(sha256Of(new Uint8Array(await first.sourceBlob.arrayBuffer())), digest);
  assert.equal(first.sha256, digest);

  page.downloads.length = 0;
  await $('exportWorkspaceBtn').click();
  assert.equal(page.downloads.length, 0, 'no workspace is written');
  assert.equal($('exportStatus').textContent, 'Workspace not exported. The original file no longer holds the bytes that were opened: its SHA-256 is different now. Use Export notes only, below.');
  assert.equal($('exportStatus').classList.contains('error'), true);
  assert.equal($('sourceLost').hidden, false, 'the notes-only export is offered');
  assert.match($('sourceLostText').textContent, /no longer holds the bytes that were opened.*Export notes only.*same SHA-256/);
  assert.equal($('exportCancel').hidden, true);
  $('exportNotesBtn').click();
  assert.equal(page.downloads.at(-1).name, 'live.dnase-notes.json');
  assert.equal(JSON.parse(await page.downloads.at(-1).blob.text()).sha256, digest);

  // If the file is put back as it was, the export works again and the notice goes away.
  live.bytes[14] = live.bytes[14] === 0x41 ? 0x43 : 0x41;
  page.downloads.length = 0;
  await $('exportWorkspaceBtn').click();
  assert.equal(page.downloads.length, 1);
  assert.equal($('sourceLost').hidden, true);
});

test('round 3 HIGH page: the viewer, Find and the interval tools show nothing from a changed file and offer notes-only export', async () => {
  const text = '>r1 first\n' + 'ACGT'.repeat(10) + '\n>r2 second\nGGCCGGCC\n';
  const live = liveFileOf('seen.fasta', text);
  choose(live);
  await opened();
  await until(() => bases().length === 40, 'the first page');
  assert.equal($('sourceLost').hidden, true);
  live.bytes[30] = live.bytes[30] === 0x41 ? 0x43 : 0x41;

  // The viewer: a page read after the change.
  $('startInput').value = '5'; $('endInput').value = '8';
  submit('intervalForm');
  await until(() => /content differs/.test($('status').textContent), 'the refused page read');
  assert.equal($('status').textContent, 'The file content differs from the indexed file. Open the file again. Your annotations can still be saved with Export notes only, in the export section.');
  assert.equal(bases().length, 0, 'no base of the changed file is drawn');
  assert.equal($('pageLabel').textContent, 'Page unavailable');
  assert.equal($('sourceLost').hidden, false);

  // Find, count and copy read the same bytes and are refused the same way.
  $('sourceLost').hidden = true;
  $('findInput').value = 'ACGT';
  await submit('findForm');
  assert.equal($('findStatus').textContent, 'The search stopped. The file content differs from the indexed file. Open the file again. Your annotations can still be saved with Export notes only, in the export section.');
  assert.equal($('sourceLost').hidden, false);
  await click('compositionBtn');
  assert.match($('toolStatus').textContent, /^The file content differs from the indexed file\. Open the file again\./);
  await click('showSeqBtn');
  assert.match($('toolStatus').textContent, /^The file content differs from the indexed file/);
  assert.equal($('toolOutput').value.includes('ACGT'), false, 'no sequence text was produced');
});

// 257 MiB without holding it: every read is cut from one repeated line. Over 256 MiB the workspace
// refers to the file, so the page checks the file a second time after the download is requested.
function hugeFileOf(name) {
  const header = encoder.encode('>big\n'), line = encoder.encode('ACGTTGCAAC'.repeat(6) + '\n');
  const lines = Math.ceil(257 * 1024 * 1024 / line.length);
  const pattern = new Uint8Array(line.length * 17300);
  for (let at = 0; at < pattern.length; at += line.length) pattern.set(line, at);
  const size = header.length + lines * line.length;
  // Keep real Blob semantics for workspace assembly. A plain object becomes
  // the text "[object Object]" in a Blob constructor and silently loses data.
  const chunk = new Blob([pattern]);
  const whole = Math.floor((size - header.length) / chunk.size);
  const file = Object.assign(new Blob([header, ...Array(whole).fill(chunk),
    chunk.slice(0, size - header.length - whole * chunk.size)]), { name, changedAt: -1,
    slice: (a = 0, b = size) => ({ arrayBuffer: () => new Promise(resolve => setImmediate(() => {
      const out = new Uint8Array(b - a);
      for (let i = a; i < Math.min(b, header.length); i += 1) out[i - a] = header[i];
      const from = Math.max(a, header.length);
      if (b > from) out.set(pattern.subarray((from - header.length) % line.length, (from - header.length) % line.length + b - from), from - a);
      if (file.changedAt >= a && file.changedAt < b) out[file.changedAt - a] = 0x4e;
      resolve(out.buffer);
    })) }),
    arrayBuffer: () => Promise.reject(new Error('too large for one read')) });
  assert.equal(file.size, size);
  return file;
}

test('round 3 HIGH page: over 256 MiB the file is checked before and after the download request, with progress and cancel', async () => {
  // A filtered run can start while the initial example is still loading.
  await until(() => !$('importBtn').disabled, 'the previous load to finish');
  const huge = hugeFileOf('huge.fasta');
  assert.equal(huge.size > F.FASTA_LIMITS.snapshotBytes, true);
  choose(huge);
  // Indexing 257 MiB takes seconds, so this waits on the clock and not on a number of turns.
  for (let waited = 0; !/ready\./.test($('status').textContent) || $('importBtn').disabled; waited += 50) {
    assert.equal(waited < 120000, true, 'the 257 MiB file opens; status: ' + $('status').textContent);
    await new Promise(resolve => realTimeout(resolve, 50));
  }
  page.downloads.length = 0;

  // Cancel during the first check: nothing is written.
  const seen = [];
  const exportStatus = $('exportStatus');
  let shown = exportStatus.textContent;
  Object.defineProperty(exportStatus, 'textContent', { configurable: true, get: () => shown, set: value => { shown = value; seen.push(value); } });
  const cancelled = $('exportWorkspaceBtn').click();
  for (let waited = 0; !seen.some(value => /SHA-256… \d0%$/.test(value)); waited += 20) {
    assert.equal(waited < 120000, true, 'progress of the check is shown');
    await new Promise(resolve => realTimeout(resolve, 20));
  }
  assert.equal($('exportCancel').hidden, false);
  $('exportCancel').focus();
  $('exportCancel').click();
  await cancelled;
  assert.equal(shown, 'Export cancelled. No workspace was written.');
  assert.equal(page.downloads.length, 0);
  assert.equal($('exportCancel').hidden, true);
  assert.equal(document.activeElement, $('exportWorkspaceBtn'), 'focus moved off the hidden Cancel button');

  // Unchanged: both checks pass.
  seen.length = 0;
  await $('exportWorkspaceBtn').click();
  assert.equal(page.downloads.length, 1);
  assert.equal((await W.unpackWorkspace(page.downloads[0].blob)).sourceBytes, huge.size);
  assert.match(shown, /^Workspace download requested\. The original file matched its SHA-256 before the request and again after it\. A file over 256 MiB is copied from disk by the browser, so leave the original unchanged until the download has finished, then check the saved file with Verify download\.$/);
  assert.equal(seen[0], 'Checking the original file against its SHA-256…');
  assert.equal(seen.some(value => /^Workspace download requested\. Checking the original file once more while the browser saves it… \d0%$/.test(value)), true);
  assert.equal($('sourceLost').hidden, true);

  // Changed right after the download was requested: the second check finds it and says not to use the file.
  page.downloads.length = 0;
  page.downloads.push = function (...items) { huge.changedAt = 200 * 1024 * 1024; return Array.prototype.push.apply(this, items); };
  await $('exportWorkspaceBtn').click();
  delete page.downloads.push;
  assert.equal(page.downloads.length, 1, 'the request had already been made');
  assert.match(shown, /^Do not use the workspace that was just downloaded\. The original file changed or could not be read while the browser was saving it/);
  assert.equal(exportStatus.classList.contains('error'), true);
  assert.equal($('sourceLost').hidden, false);

  // Changed before the export: refused by the first check, and nothing is requested.
  page.downloads.length = 0;
  await $('exportWorkspaceBtn').click();
  assert.equal(page.downloads.length, 0);
  assert.match(shown, /^Workspace not exported\. The original file no longer holds the bytes that were opened/);
  delete exportStatus.textContent;
  exportStatus.textContent = shown;
});

test('round 3 LOW page: a gzip file is named as gzip and sent to Sequence tools, and BED export says which labels it cannot carry', async () => {
  choose(fileOf('plain.fasta', '>chr1 first\n' + 'ACGT'.repeat(25) + '\n'));
  await opened();
  const gz = fs.readFileSync(new URL('sample.fastq.gz', dataURL));
  choose(fileOf('sample.fastq.gz', new Uint8Array(gz)));
  await until(() => /^Could not open input/.test($('status').textContent), 'the gzip refusal');
  assert.equal($('status').textContent, 'Could not open input: This file is gzip-compressed. The workbench opens plain, uncompressed DNA FASTA only. ' +
    'Decompress it first, or open it on the Sequence tools page, which reads gzip FASTA and FASTQ. The open workspace is unchanged.');
  assert.equal($('fileLabel').textContent, 'plain.fasta · 1 record');
  choose(fileOf('reads.fq', '@r1\nACGT\n+\nIIII\n'));
  await until(() => /as FASTQ does/.test($('status').textContent), 'the FASTQ refusal');
  assert.match($('status').textContent, /^Could not open input: This file starts with "@", as FASTQ does\./);

  // A typed label loses its outer spaces. A label of "." is allowed, and BED export says what a reader makes of it.
  annotate(1, 4, '  spaced  ');
  annotate(5, 8, '.');
  await settle();
  assert.match($('annotationList').text, /spaced1–4 bp/);
  page.downloads.length = 0;
  await click('exportBedBtn');
  assert.equal(await page.downloads[0].blob.text(), 'chr1\t0\t4\tspaced\t0\t.\nchr1\t4\t8\t.\t0\t.\n');
  assert.match($('featureStatus').textContent, / BED cannot carry 1 label exactly, for example “\.” \(chr1, 5–8\): a reader takes a name of “\.” as no name and drops spaces at the ends of a name\. Export GFF3 to keep every label as it is\.$/);
  await click('exportGffBtn');
  assert.equal(/cannot carry/.test($('featureStatus').textContent), false);

  // A stranded annotation: the export says what an earlier build does with the file.
  $('annotationStrand').value = '+';
  annotate(9, 12, 'stranded');
  await settle();
  await $('exportWorkspaceBtn').click();
  assert.match($('exportStatus').textContent, /This workspace has a strand annotation\. Web builds before release 12 can report an integrity error for this format\. Keep the file and check it in the current web edition\.$/);
});

test('round 3 LOW page: a 1,000-line import leaves earlier edits undoable, and a full history says when it drops a step', async () => {
  choose(fileOf('many.fasta', '>chr1 first\n' + 'ACGT'.repeat(500) + '\n'));
  await opened();
  annotate(1, 4, 'before the import');
  const bed = Array.from({ length: 1200 }, (_, i) => `chr1\t${i}\t${i + 5}\tf${i}`).join('\n');
  choose(fileOf('many.bed', bed));
  await until(() => /^Imported 999 annotations from many\.bed/.test($('status').textContent), 'the import');
  assert.equal($('status').textContent, 'Imported 999 annotations from many.bed, as one Undo step. Reading stopped at line 1,000, because the limit of 1,000 annotations was reached. That line and the lines after it were not read.');
  assert.equal($('featureStatus').textContent, 'many.bed, read as BED: 999 of 999 feature lines that were read became annotations on 1 record. ' +
    'BED starts were raised by 1 to the 1-based coordinates of this page. Reading stopped at line 1,000, because the limit of 1,000 annotations was reached. ' +
    'That line and the lines after it were not read. The whole import is one Undo step.');
  assert.equal($('historyCount').textContent, '2 applied');
  $('undoBtn').click();
  assert.equal($('annotationCount').textContent, '1');
  $('undoBtn').click();
  assert.equal($('status').textContent, 'Undone: annotation “before the import” (record chr1, 1–4) was taken out.');
  assert.equal($('annotationCount').textContent, '0');

  // The workspace is full: an import says so instead of "no feature line".
  $('redoBtn').click(); $('redoBtn').click();
  assert.equal($('annotationCount').textContent, '1000');
  choose(fileOf('more.bed', 'chr1\t0\t9\tone more\n'));
  await until(() => /^Features were not imported/.test($('status').textContent), 'the refusal of a full workspace');
  assert.equal($('featureStatus').textContent, 'Features were not imported: This workspace already holds 1,000 annotations, which is the limit. Remove some before importing. The open workspace is unchanged.');
  $('undoBtn').click();
  await settle();
  assert.equal($('annotationCount').textContent, '1');

  // Fill the 1,000-step history with single edits. The next edit drops the oldest step and says so.
  assert.equal($('historyCount').textContent, '1 applied');
  for (let i = 0; $('historyCount').textContent !== '999 applied'; i += 1) {
    annotate(1, 2, 'step');
    assert.equal($('status').textContent, 'Annotation added.');
    $('annotationList').children.at(-1).children[1].children[1].click();
    assert.equal($('status').textContent, 'Annotation removed. Undo is available.');
    assert.equal(i < 600, true);
  }
  annotate(1, 2, 'fills the history');
  assert.equal($('status').textContent, 'Annotation added.');
  assert.equal($('historyCount').textContent, '1000 applied');
  annotate(1, 2, 'one too many');
  assert.equal($('status').textContent, 'Annotation added. The history holds 1,000 steps, so its oldest step was dropped and can no longer be undone.');
  await settle();
});

test('a delayed import cannot undo a manual edit, supersede a newer import or commit a short read', async () => {
  choose(fileOf('inert.fa', '>row\nN\n'));
  await opened();
  const select = file => $('featureInput').onchange({ target: { files: [file], value: '' } });
  const slow = fileOf('slow.bed', 'row\t0\t1\tstale\n');
  const content = await slow.arrayBuffer();
  let resolve;
  slow.arrayBuffer = () => new Promise(next => { resolve = next; });
  select(slow);
  assert.match($('featureStatus').textContent, /Checking/);
  annotate(1,1,'manual');
  resolve(content);
  await settle();
  assert.match($('featureStatus').textContent, /workspace changed/);
  assert.equal($('annotationCount').textContent, '1');
  assert.match($('annotationList').text, /manual/);
  select(slow);
  select(fileOf('next.bed','row\t0\t1\tnew label\n'));
  await until(() => /next\.bed, read/.test($('featureStatus').textContent), 'the newer file');
  resolve(content);
  await settle();
  assert.match($('featureStatus').textContent, /^next\.bed/);
  assert.equal($('annotationCount').textContent, '2');
  assert.doesNotMatch($('annotationList').text, /stale/);
  const short = fileOf('short.bed', 'row\t0\t1\tshort\n');
  short.size += 1;
  select(short);
  await until(() => /changed during reading/.test($('featureStatus').textContent), 'the short file');
  assert.equal($('annotationCount').textContent, '2');
  $('undoBtn').click();
  assert.equal($('annotationCount').textContent, '1');
  assert.match($('annotationList').text, /manual/);
});
