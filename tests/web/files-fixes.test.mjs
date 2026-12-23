// Large files page and shared navigation: one test group per audited defect
// (LF-1 to LF-5, A11Y-2, A11Y-5 to A11Y-8 in audit-v11.json).
// The page scripts run unmodified against a small DOM built from the real HTML files.
// No network. Set DNASE_DIST to another folder to run the same checks against another build.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { distDir, distURL, dataURL, siteText } from './site.mjs';

const here = dataURL;
const read = siteText;
const fixture = name => fs.readFileSync(new URL(name, here));
const L = await import(new URL('file-list.js', distURL));
const A = 'a'.repeat(64), B = 'b'.repeat(64), C = 'c'.repeat(64);
const settle = async () => { for (let i = 0; i < 6; i++) await new Promise(resolve => setImmediate(resolve)); };

// ---------------------------------------------------------------- a small DOM
const VOID = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'source', 'track', 'wbr']);
const NATIVE = new Set(['button', 'input', 'select', 'textarea', 'summary']);
const BASE = 'https://dnase.test/';
const decodeEntities = s => s.replace(/&(amp|lt|gt|quot|#39|nbsp);/g, (_, k) => ({ amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'", nbsp: '\u00a0' })[k]);
class Text {
  constructor(text) { this.text = String(text); this.parent = null; }
  get textContent() { return this.text; }
  cloneNode() { return new Text(this.text); }
  remove() { if (this.parent) { this.parent.children.splice(this.parent.children.indexOf(this), 1); this.parent = null; } }
}
class Element {
  constructor(tag, doc) {
    this.tagName = tag; this.doc = doc; this.attrs = new Map(); this.children = []; this.parent = null;
    this.listeners = {}; this.clicks = 0; this.valueText = '';
    this.style = { removeProperty(name) { delete this[name]; } };
    const element = this;
    this.dataset = new Proxy({}, {
      get: (_, key) => typeof key === 'string' ? element.attrs.get('data-' + key.replace(/[A-Z]/g, c => '-' + c.toLowerCase())) : undefined,
      set: (_, key, value) => { element.attrs.set('data-' + key.replace(/[A-Z]/g, c => '-' + c.toLowerCase()), String(value)); return true; },
    });
    this.classList = {
      add: name => { if (!this.classes.includes(name)) this.className = [...this.classes, name].join(' '); },
      remove: name => { this.className = this.classes.filter(c => c !== name).join(' '); },
      contains: name => this.classes.includes(name),
      toggle: (name, on) => { (on ?? !this.classes.includes(name)) ? this.classList.add(name) : this.classList.remove(name); },
    };
  }
  get classes() { return (this.attrs.get('class') || '').split(/\s+/).filter(Boolean); }
  get className() { return this.attrs.get('class') || ''; }
  set className(v) { this.attrs.set('class', v); }
  get id() { return this.attrs.get('id') || ''; }
  set id(v) { this.attrs.set('id', v); }
  getAttribute(name) { return this.attrs.has(name) ? this.attrs.get(name) : null; }
  setAttribute(name, value) { this.attrs.set(name, String(value)); }
  removeAttribute(name) { this.attrs.delete(name); }
  hasAttribute(name) { return this.attrs.has(name); }
  get href() { return this.attrs.has('href') ? new URL(this.attrs.get('href'), this.doc.base).href : ''; }
  set href(v) { this.attrs.set('href', String(v)); }
  get hash() { return this.attrs.has('href') ? new URL(this.href).hash : ''; }
  get value() { return this.valueText; }
  set value(v) { this.valueText = String(v); }
  get tabIndex() { return this.attrs.has('tabindex') ? Number(this.attrs.get('tabindex')) : NATIVE.has(this.tagName) || (this.tagName === 'a' && this.attrs.has('href')) ? 0 : -1; }
  set tabIndex(v) { this.attrs.set('tabindex', String(v)); }
  get textContent() { return this.children.map(c => c.textContent).join(''); }
  set textContent(v) { this.replaceChildren(String(v)); }
  set innerHTML(html) { this.replaceChildren(); parseInto(this, html, this.doc); }
  get isConnected() { for (let n = this; n; n = n.parent) if (n === this.doc.documentElement) return true; return false; }
  get shown() { for (let n = this; n; n = n.parent) if (n.attrs.has('hidden')) return false; return true; }
  get focusable() {
    return this.isConnected && this.shown && !this.attrs.has('disabled') &&
      (this.attrs.has('tabindex') || NATIVE.has(this.tagName) || (this.tagName === 'a' && this.attrs.has('href')));
  }
  focus() { if (this.focusable) this.doc.focused = this; }
  scrollIntoView() {} scrollTo() {} showModal() { this.open = true; } close() { this.open = false; }
  getBoundingClientRect() { return { top: 0, left: 0, width: 0, height: 0 }; }
  get offsetHeight() { return 0; }
  adopt(nodes) {
    const out = [];
    for (const node of nodes) {
      if (node instanceof Element && node.tagName === '#fragment') { out.push(...this.adopt([...node.children])); continue; }
      const child = node instanceof Element || node instanceof Text ? node : new Text(node);
      child.remove(); child.parent = this; out.push(child);
    }
    return out;
  }
  append(...nodes) { this.children.push(...this.adopt(nodes)); }
  replaceChildren(...nodes) { for (const c of [...this.children]) c.remove(); this.append(...nodes); }
  after(node) { const [child] = this.parent.adopt([node]); this.parent.children.splice(this.parent.children.indexOf(this) + 1, 0, child); }
  remove() { Text.prototype.remove.call(this); }
  contains(node) { for (let n = node; n; n = n.parent) if (n === this) return true; return false; }
  cloneNode(deep) {
    const copy = new Element(this.tagName, this.doc);
    for (const [k, v] of this.attrs) copy.attrs.set(k, v);
    if (deep) copy.append(...this.children.map(c => c.cloneNode(true)));
    return copy;
  }
  addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
  dispatch(type, event = {}) {
    const e = { type, target: this, preventDefault() {}, ...event };
    this['on' + type]?.(e);
    for (const fn of this.listeners[type] || []) fn(e);
  }
  click() { this.clicks++; if (!this.attrs.has('disabled')) return this.onclick?.({ target: this, preventDefault() {} }); }
  *walk() { for (const c of this.children) if (c instanceof Element) { yield c; yield* c.walk(); } }
  matches(selector) { return selector.split(',').some(part => matchComplex(this, part.trim())); }
  closest(selector) { for (let n = this; n; n = n.parent) if (n.matches(selector)) return n; return null; }
  querySelectorAll(selector) { return [...this.walk()].filter(e => e.matches(selector)); }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
  // The few table helpers the sample view calls.
  createTHead() { const n = this.doc.createElement('thead'); this.append(n); return n; }
  createTBody() { const n = this.doc.createElement('tbody'); this.append(n); return n; }
  insertRow() { const n = this.doc.createElement('tr'); this.append(n); return n; }
}
// Keep assertion messages short: describe a node instead of printing the whole tree.
const INSPECT = Symbol.for('nodejs.util.inspect.custom');
Element.prototype[INSPECT] = function () { return '<' + this.tagName + (this.id ? '#' + this.id : '') + '> ' + JSON.stringify(this.textContent.slice(0, 60)); };
Text.prototype[INSPECT] = function () { return '#text ' + JSON.stringify(this.text.slice(0, 60)); };
for (const name of ['hidden', 'disabled', 'checked']) {
  Object.defineProperty(Element.prototype, name, {
    get() { return this.attrs.has(name); },
    set(v) { v ? this.attrs.set(name, '') : this.attrs.delete(name); },
  });
}
for (const name of ['type', 'target', 'rel', 'download', 'lang', 'dir', 'title', 'scope', 'content']) {
  Object.defineProperty(Element.prototype, name, {
    get() { return this.attrs.get(name) || ''; },
    set(v) { this.attrs.set(name, String(v)); },
  });
}
function matchCompound(element, compound) {
  const m = /^([a-zA-Z0-9*]+)?((?:#[\w-]+|\.[\w-]+|\[[^\]]+\])*)$/.exec(compound);
  if (!m) throw new Error('Unsupported selector in test DOM: ' + compound);
  if (m[1] && m[1] !== '*' && m[1] !== element.tagName) return false;
  for (const [piece] of m[2].matchAll(/#[\w-]+|\.[\w-]+|\[[^\]]+\]/g)) {
    if (piece[0] === '#') { if (element.id !== piece.slice(1)) return false; }
    else if (piece[0] === '.') { if (!element.classes.includes(piece.slice(1))) return false; }
    else {
      const [, name, , value] = /^\[([\w-]+)(=["']?([^"'\]]*)["']?)?\]$/.exec(piece);
      if (!element.attrs.has(name) || (value !== undefined && element.attrs.get(name) !== value)) return false;
    }
  }
  return true;
}
function matchComplex(element, selector) {
  const tokens = selector.replace(/\s*>\s*/g, ' > ').split(/\s+/);
  const step = (node, i) => {
    if (!matchCompound(node, tokens[i])) return false;
    if (i === 0) return true;
    if (tokens[i - 1] === '>') return !!node.parent && node.parent instanceof Element && step(node.parent, i - 2);
    for (let p = node.parent; p; p = p.parent) if (step(p, i - 1)) return true;
    return false;
  };
  return step(element, tokens.length - 1);
}
function parseInto(root, html, doc) {
  const token = /<!--[\s\S]*?-->|<!doctype[^>]*>|<(\/?)([a-zA-Z][a-zA-Z0-9]*)((?:\s+[^\s=>\/]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+))?)*)\s*(\/?)>|[^<]+|</gi;
  let at = root, m;
  while ((m = token.exec(html))) {
    if (m[0].startsWith('<!')) continue;
    if (m[2] === undefined) { at.append(new Text(decodeEntities(m[0]))); continue; }
    const tag = m[2].toLowerCase();
    if (m[1]) { for (let n = at; n && n !== root.parent; n = n.parent) if (n.tagName === tag) { at = n.parent || root; break; } continue; }
    const node = new Element(tag, doc);
    for (const a of m[3].matchAll(/([^\s=>\/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g)) {
      node.attrs.set(a[1].toLowerCase(), decodeEntities(a[2] ?? a[3] ?? a[4] ?? ''));
    }
    at.append(node);
    if (VOID.has(tag) || m[4]) continue;
    if (tag === 'script' || tag === 'style') {
      const close = html.toLowerCase().indexOf('</' + tag, token.lastIndex);
      node.append(new Text(html.slice(token.lastIndex, close)));
      token.lastIndex = html.indexOf('>', close) + 1;
      continue;
    }
    at = node;
  }
}
function loadPage(name) {
  const doc = { base: BASE + name, focused: null };
  const holder = new Element('#root', doc);
  parseInto(holder, read(name), doc);
  doc.documentElement = holder.querySelector('html');
  doc.documentElement.parent = null;
  doc.body = doc.documentElement.querySelector('body');
  doc.createElement = tag => new Element(tag.toLowerCase(), doc);
  doc.createDocumentFragment = () => new Element('#fragment', doc);
  doc.getElementById = id => [...doc.documentElement.walk()].find(e => e.id === id) || null;
  doc.querySelectorAll = selector => doc.documentElement.matches(selector) ? [doc.documentElement, ...doc.documentElement.querySelectorAll(selector)] : doc.documentElement.querySelectorAll(selector);
  doc.querySelector = selector => doc.querySelectorAll(selector)[0] || null;
  doc.addEventListener = () => {};
  // As in a browser: focus falls to <body> when the focused element is hidden, disabled or removed.
  Object.defineProperty(doc, 'activeElement', { get: () => doc.focused?.focusable ? doc.focused : doc.body });
  return doc;
}
function setGlobal(name, value) { Object.defineProperty(globalThis, name, { value, configurable: true, writable: true }); }
function installWindow(doc) {
  const clipboard = { text: null, fail: false, async writeText(text) { if (this.fail) throw new Error('denied'); this.text = text; } };
  class FakeWorker {
    static all = [];
    constructor(url, options) { this.url = String(url); this.options = options; this.sent = []; this.dead = false; FakeWorker.all.push(this); }
    postMessage(message) { this.sent.push(message); }
    terminate() { this.dead = true; }
  }
  class FakeReader {
    readAsArrayBuffer(blob) { blob.arrayBuffer().then(result => { if (this.stopped) return; this.result = result; this.onload?.(); }, () => this.onerror?.()); }
    abort() { this.stopped = true; }
  }
  const blobs = [];
  const observer = class { observe() {} disconnect() {} };
  const globals = {
    document: doc, window: globalThis, navigator: { clipboard }, Worker: FakeWorker, FileReader: FakeReader,
    location: { href: doc.base, hash: '', reload() {} }, history: { state: null, replaceState() {} },
    innerWidth: 1280, innerHeight: 800, scrollY: 0, localStorage: { getItem: () => null, setItem() {} },
    requestAnimationFrame: fn => { fn(0); return 0; }, matchMedia: () => ({ matches: false, addEventListener() {} }),
    getComputedStyle: () => ({ scrollPaddingTop: '0', scrollMarginTop: '0' }),
    MutationObserver: observer, ResizeObserver: observer, addEventListener() {},
  };
  for (const [name, value] of Object.entries(globals)) setGlobal(name, value);
  URL.createObjectURL = blob => { blobs.push(blob); return 'blob:test/' + blobs.length; };
  URL.revokeObjectURL = () => {};
  return { doc, clipboard, FakeWorker, blobs };
}
let serial = 0;
async function filesPage(t) {
  if (!t.timersOn) { t.mock.timers.enable({ apis: ['setTimeout'] }); t.timersOn = true; }
  const env = installWindow(loadPage('files.html'));
  await import(new URL('files.js?page=' + ++serial, distURL));
  const $ = id => env.doc.getElementById(id);
  const rowButton = (row, label) => $('list').querySelectorAll('li')[row].querySelectorAll('button').find(b => b.textContent === label);
  const pick = files => $('picked').onchange({ target: { files, value: '' } });
  // Plays the part of byte-worker.js for the file being read.
  const worker = () => env.FakeWorker.all.filter(w => w.url.includes('byte-worker') && !w.dead).at(-1);
  const answer = (message) => {
    const w = worker(), { file, id } = w.sent.findLast(m => m.type === 'start'), size = file.size;
    w.onmessage({ data: { id, bytes: message.type === 'done' ? size : 0, total: size, ...message } });
    t.mock.timers.tick(1);
  };
  return { ...env, $, rowButton, pick, worker, answer, tick: ms => t.mock.timers.tick(ms) };
}
const fileOf = (text, name) => new File([text], name);
const digestOf = text => crypto.createHash('sha256').update(text).digest('hex');
// navigation.js arms a 12 second startup timer, so every caller runs on mocked timers.
function runNavigation(doc, t) {
  if (!t.timersOn) { t.mock.timers.enable({ apis: ['setTimeout'] }); t.timersOn = true; }
  installWindow(doc);
  vm.runInThisContext(read('navigation.js'), { filename: path.join(distDir, 'navigation.js') });
}
const visibleText = link => {
  const copy = link.cloneNode(true);
  for (const hidden of copy.querySelectorAll('[aria-hidden]')) hidden.remove();
  return copy.textContent.replace(/\s+/g, ' ').trim();
};
// Nodes are compared by identity and described in words. A failed assert.equal on a node
// would make the test runner serialise the whole document.
const describe = node => node instanceof Element ? '<' + node.tagName + (node.id ? '#' + node.id : '') + '> ' + JSON.stringify(node.textContent.slice(0, 40)) : String(node);
const sameNode = (actual, expected, message = '') => assert.ok(actual === expected, message + ' (got ' + describe(actual) + ', expected ' + describe(expected) + ')');
const absent = (node, message = '') => assert.ok(node === undefined || node === null, message + ' (got ' + describe(node) + ')');
const pages = ['index.html', 'guide.html', 'files.html', 'tools.html'].filter(name => fs.existsSync(path.join(distDir, name)));

// ---------------------------------------------------------------- LF-1 gzip sample
// A worker scope: the build under test may use the browser's own DecompressionStream.
const sampleSelf = { out: [], postMessage(m) { this.out.push(m); }, close() {}, DecompressionStream: globalThis.DecompressionStream };
globalThis.self = sampleSelf;
globalThis.importScripts = file => vm.runInThisContext(read(file), { filename: path.join(distDir, file) });
new vm.Script(read('sample-worker.js'), {
  filename: path.join(distDir, 'sample-worker.js'),
  importModuleDynamically: vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER,
}).runInThisContext();
const sampleHandler = sampleSelf.onmessage;
async function sampleOf(file, mode = 'text') {
  globalThis.self = sampleSelf;
  sampleSelf.out.length = 0;
  await sampleHandler({ data: { file: file instanceof File ? file : new File([file], 'sample'), mode } });
  assert.equal(sampleSelf.out.length, 1, 'the worker answers exactly once');
  return sampleSelf.out[0];
}

test('LF-1: a multi-member gzip file as written by bgzip gives the same sample as the plain file', async () => {
  const plain = await sampleOf(fixture('sample.fastq'));
  const single = await sampleOf(fixture('sample.fastq.gz'));
  const multi = await sampleOf(fixture('sample.multi.fastq.gz'));
  assert.equal(plain.error, undefined);
  assert.equal(multi.error, undefined, 'multi-member gzip must not be reported as an error');
  assert.equal(multi.text, plain.text);
  assert.equal(single.text, plain.text);
  assert.equal(multi.gzip, true);
  assert.equal(plain.gzip, false);
  assert.equal(multi.partial, false, 'the whole 30 KiB file fits in the sample');
});
test('LF-1: a small bgzip-style table (data block, second block, empty end block) is parsed', async () => {
  const file = Buffer.concat([zlib.gzipSync('chr1\t10\t20\n'), zlib.gzipSync('chr2\t30\t40\n'), zlib.gzipSync('')]);
  const result = await sampleOf(file, 'tsv');
  assert.deepEqual(result.rows, [['chr1', '10', '20'], ['chr2', '30', '40']]);
  assert.equal(result.truncated, false);
  assert.equal(result.partial, false);
});
test('LF-1: a gzip file that is cut short still shows what it holds and says it is incomplete', async () => {
  const text = 'sample line one\nsample line two\nsample line three\n'.repeat(40);
  const whole = zlib.gzipSync(text);
  const result = await sampleOf(whole.subarray(0, whole.length - 12));
  assert.equal(result.error, undefined);
  assert.ok(result.text.length > 0 && text.startsWith(result.text));
  assert.equal(result.truncated, true);
  assert.equal(result.partial, true);
  const exact = await sampleOf(whole);
  assert.equal(exact.truncated, false);
  assert.equal(exact.text, text);
});
test('LF-1: the first 256 KiB of a large gzip file is treated as a preview, not as damage', async () => {
  const text = Array.from({ length: 4000 }, (_, i) => 'read-' + i + '\t' + crypto.createHash('md5').update(String(i)).digest('hex')).join('\n');
  const result = await sampleOf(zlib.gzipSync(text));
  assert.equal(result.count, 32768);
  assert.equal(result.text, text.slice(0, 32768));
  assert.equal(result.partial, true);
  assert.equal(result.truncated, false);
  assert.equal(result.damaged, false);
});
test('LF-1: messages are accurate when the data is not text or not readable gzip', async () => {
  const binary = await sampleOf(zlib.gzipSync(Buffer.from([0, 1, 2, 3, 0, 0, 7, 255])));
  assert.match(binary.error, /decompressed data is not UTF-8 text/);
  assert.doesNotMatch(binary.error, /may be binary, compressed or unreadable/);
  const broken = await sampleOf(Buffer.from([31, 139, 8, 0, 0, 0, 0, 0, 0, 3, 255, 255, 255, 255, 255, 255]));
  assert.match(broken.error, /starts like gzip but could not be decompressed/);
  const headerOnly = await sampleOf(Buffer.from([31, 139]));
  assert.match(headerOnly.error, /starts like gzip but could not be decompressed/);
  const plainBinary = await sampleOf(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 1]));
  assert.match(plainBinary.error, /not UTF-8 text/);
  assert.doesNotMatch(plainBinary.error, /compressed/);
  const tail = await sampleOf(Buffer.concat([zlib.gzipSync('kept line\n'), Buffer.from('not gzip at all')]));
  assert.equal(tail.text, 'kept line\n');
  assert.equal(tail.damaged, true);
  class Unreadable extends File { slice() { return { arrayBuffer: () => Promise.reject(new DOMException('gone', 'NotReadableError')) }; } }
  const unreadable = await sampleOf(new Unreadable(['abc'], 'x.txt'));
  assert.match(unreadable.error, /could not be read/);
  assert.match(unreadable.error, /select it again/);
});
test('LF-1: a decompression bomb stops after the output limit and reads only a little input', async () => {
  class Counting extends File {
    static read = 0;
    slice(from, to) { Counting.read += to - from; return super.slice(from, to); }
  }
  const bomb = zlib.gzipSync(Buffer.alloc(96 * 1024 * 1024, 0x41), { level: 9 });
  assert.ok(bomb.length > 64 * 1024, 'fixture is larger than the first read steps');
  const before = process.memoryUsage().arrayBuffers;
  const result = await sampleOf(new Counting([bomb], 'bomb.gz'));
  assert.equal(result.count, 32768, 'output is capped at 32 KiB');
  assert.equal(result.text, 'A'.repeat(32768));
  assert.equal(result.partial, true);
  assert.ok(Counting.read <= 2 + 4096, 'read ' + Counting.read + ' compressed bytes, expected one step');
  assert.ok(process.memoryUsage().arrayBuffers - before < 32 * 1024 * 1024, 'decompression stays far below the 96 MiB payload');
});
test('LF-1: the gzip reader offers the documented callbacks the end-of-data check is built on', async () => {
  const { Gunzip } = await import(new URL('core/vendor/fflate-0.8.4.js', distURL));
  const out = [], members = [];
  const stream = new Gunzip(chunk => { if (chunk.length) out.push(Buffer.from(chunk).toString()); });
  stream.onmember = offset => members.push([offset, out.join('')]);
  const first = zlib.gzipSync('one,'), second = zlib.gzipSync('two');
  stream.push(Buffer.concat([first, second]), false);
  assert.equal(out.join(''), 'one,two');
  assert.deepEqual(members, [[first.length, 'one,']], 'onmember gives the offset of the next header after the earlier data was delivered');
  assert.doesNotMatch(read('sample-worker.js'), /stream\.(v|p|s|o|r|d)\b/, 'no private reader fields are read');
});

// ---------------------------------------------------------------- LF-2, LF-4, LF-5 list logic
test('LF-2: text list entries carry the line number a text editor shows, and keep their names', () => {
  const list = L.decodeList('# made by hand\n#\n\n' + A + '  first.fastq\r\n\n' + B + ' *second file.bam\n');
  assert.deepEqual(list.map(x => [x.line, x.name, x.digest]), [[4, 'first.fastq', A], [6, 'second file.bam', B]]);
  const compared = L.compareList([{ digest: A, size: 3 }], list);
  assert.deepEqual(compared, { matched: 1, missing: 1, extra: 0 });
});
test('LF-4: BSD and "sha256sum --tag" lines are accepted, with GNU escaping', () => {
  const text = 'SHA256 (reads 1.fastq.gz) = ' + A + '\nSHA256(b.txt)= ' + B.toUpperCase() + '\nSHA2-256(c (copy).txt)= ' + C + '\n\\SHA256 (odd\\\\name\\nx) = ' + A + '\n';
  assert.deepEqual(L.decodeList(text).map(x => [x.line, x.name, x.digest]),
    [[1, 'reads 1.fastq.gz', A], [2, 'b.txt', B], [3, 'c (copy).txt', C], [4, 'odd\\name\nx', A]]);
});
test('LF-4: each reason a list is refused gets its own message', () => {
  const explain = text => { try { L.decodeList(text); } catch (error) { return L.explainListError(error); } throw new Error('accepted'); };
  const empty = explain('# only a comment\n');
  assert.match(empty, /^This file is not a SHA-256 checksum list/);
  const large = explain(A + '  ' + 'n'.repeat(32 * 1024 * 1024) + '\n');
  assert.match(large, /larger than 32 MiB/);
  const md5 = explain(A + '  ok.txt\nd41d8cd98f00b204e9800998ecf8427e  x.txt\n');
  assert.match(md5, /^Line 2 is not a SHA-256 checksum line\. Its hash has 32 characters\. SHA-256 has 64\. Only SHA-256 is supported\./);
  assert.match(md5, /BSD lines in the form "SHA256 \(reads\.fastq\.gz\) = " followed by 64 hexadecimal characters/, 'the message shows an accepted BSD line');
  assert.match(md5, /lines written by sha256sum \(64 hexadecimal characters, two spaces, then the filename\)/, 'the sha256sum line is described');
  assert.doesNotMatch(md5, /  /, 'no double space: a page would collapse it and misstate the format');
  assert.match(explain('MD5 (x.txt) = d41d8cd98f00b204e9800998ecf8427e\n'), /^Line 1 is not a SHA-256 checksum line\. It is labelled MD5\. Only SHA-256 is supported\./);
  assert.match(explain('# note\n\n' + A + 'one-space.txt\n'), /^Line 3 is not a SHA-256 checksum line/);
  assert.match(explain('{"version":2}'), /starts like JSON but is not a DNAse checksum list/);
  assert.doesNotMatch(explain('secret-name.txt is here\n'), /secret-name/, 'list content is never echoed');
  const all = new Set([empty, large, md5, explain('{"version":2}')]);
  assert.equal(all.size, 4, 'the messages differ');
  assert.match(L.explainListError(new Error('other')), /^Could not read this list\./);
});
test('LF-4: a UTF-16 list saved by Windows PowerShell is read, other encodings are named', () => {
  const text = A + '  reads.fastq\r\n';
  const utf16 = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')]);
  assert.deepEqual(L.decodeList(L.decodeListText(new Uint8Array(utf16))).map(x => x.name), ['reads.fastq']);
  assert.equal(L.decodeListText(new TextEncoder().encode(text)), text);
  assert.throws(() => L.decodeListText(new Uint8Array([0x41, 0xc3, 0x28, 0x0a])), error => /not UTF-8 text/.test(L.explainListError(error)));
});
test('LF-5: the SHA256SUMS export follows the GNU line format and escaping rules', () => {
  const entries = [
    { digest: A, size: 1, name: 'reads_R1.fastq.gz' },
    { digest: B.toUpperCase(), size: 2, name: ' leading space *and star.txt' },
    { digest: C, size: 3, name: 'back\\slash' },
    { digest: A, size: 4, name: 'two\nlines\r.txt' },
  ];
  const text = L.encodeSums(entries);
  assert.equal(text,
    A + '  reads_R1.fastq.gz\n' +
    B + '   leading space *and star.txt\n' +
    '\\' + C + '  back\\\\slash\n' +
    '\\' + A + '  two\\nlines\\r.txt\n');
  assert.deepEqual(L.decodeList(text).map(x => [x.digest, x.name]), entries.map(x => [x.digest.toLowerCase(), x.name]));
  assert.throws(() => L.encodeSums([]));
  assert.throws(() => L.encodeSums([{ digest: A, size: 1 }]), 'a SHA256SUMS line needs a name');
  assert.throws(() => L.encodeSums([{ digest: A, size: 1, name: 'bad\ud800' }]), 'names must be valid Unicode');
});
test('LF-5: GNU "sha256sum -c" accepts the export and detects a changed file', t => {
  if (spawnSync('sha256sum', ['--version']).status !== 0) return t.skip('sha256sum is not installed');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dnase-sums-'));
  try {
    const files = { 'reads_R1.fastq.gz': 'ACGT\n', 'two words.txt': 'second\n', 'données-β.tsv': 'a\tb\n', '#hash.txt': 'third\n' };
    const entries = Object.entries(files).map(([name, body]) => {
      fs.writeFileSync(path.join(dir, name), body);
      return { name, size: Buffer.byteLength(body), digest: digestOf(body) };
    });
    fs.writeFileSync(path.join(dir, 'SHA256SUMS.txt'), L.encodeSums(entries));
    const opts = { cwd: dir, encoding: 'utf8', env: { ...process.env, LC_ALL: 'C' } };
    const ok = spawnSync('sha256sum', ['-c', '--strict', 'SHA256SUMS.txt'], opts);
    assert.equal(ok.status, 0, ok.stdout + ok.stderr);
    assert.equal((ok.stdout.match(/: OK/g) || []).length, 4);
    fs.writeFileSync(path.join(dir, 'two words.txt'), 'changed\n');
    const bad = spawnSync('sha256sum', ['-c', '--strict', 'SHA256SUMS.txt'], opts);
    assert.equal(bad.status, 1);
    // Coreutils versions differ in how they quote a filename containing spaces.
    const failed = bad.stdout.split(/\r?\n/).filter(line => line.endsWith(': FAILED'));
    assert.equal(failed.length, 1);
    assert.match(failed[0], /^(?:'two words\.txt'|two words\.txt): FAILED$/);
    assert.equal((bad.stdout.match(/: OK/g) || []).length, 3);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// ---------------------------------------------------------------- LF-3 worker reason
async function hashWith(file) {
  const out = [];
  globalThis.self = { postMessage: m => out.push(m), close() {} };
  const own = globalThis.self;
  await import(new URL('byte-worker.js?run=' + ++serial, distURL));
  own.onmessage({ data: { type: 'start', file } });
  for (let i = 0; i < 50 && !['done', 'error'].includes(out.at(-1)?.type); i++) await settle();
  return out.at(-1);
}
test('LF-3: the checksum worker says why a read failed', async () => {
  const failing = name => class extends File { slice() { return { arrayBuffer: () => Promise.reject(new DOMException('x', name)) }; } };
  assert.equal((await hashWith(new (failing('NotReadableError'))(['abc'], 'a'))).reason, 'changed');
  assert.equal((await hashWith(new (failing('NotFoundError'))(['abc'], 'a'))).reason, 'missing');
  assert.equal((await hashWith(new (failing('AbortError'))(['abc'], 'a'))).reason, 'failed');
  const done = await hashWith(new File(['abc'], 'a'));
  assert.equal(done.digest, 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
});

// ---------------------------------------------------------------- page behaviour
test('LF-3: a file that changed after selection is explained, can be selected again, and retry reads the new file', async t => {
  const page = await filesPage(t), { $ } = page;
  const stale = fileOf('old bytes', 'run1.fastq'), good = fileOf('fine', 'run2.fastq');
  page.pick([stale, good]);
  $('start').click();
  assert.ok(page.worker().sent[0].file === stale);
  page.answer({ type: 'error', reason: 'changed' });
  page.answer({ type: 'done', digest: digestOf('fine') });
  const end = $('status').textContent;
  assert.match(end, /^1 unfinished\./);
  assert.doesNotMatch(end, /permission/i, 'permissions are not the cause');
  assert.match(end, /changed, moved or was deleted after you selected it/);
  assert.match(end, /Select again/);
  assert.match($('list').querySelectorAll('li')[0].textContent, /changed after you selected it.*Select it again/);
  assert.equal($('start').textContent, 'Retry unfinished files');
  const again = page.rowButton(0, 'Select again');
  assert.ok(again, 'the unreadable row offers Select again');
  assert.equal(again.getAttribute('aria-label'), 'Select again for file 1, run1.fastq');
  absent(page.rowButton(1, 'Select again'), 'a finished row does not');
  const before = $('repick').clicks;
  again.click();
  assert.equal($('repick').clicks, before + 1, 'Select again opens the file picker');
  const fresh = fileOf('new bytes!', 'run1.fastq');
  $('repick').onchange({ target: { files: [fresh], value: '' } });
  assert.match($('status').textContent, /^File 1 selected again: run1\.fastq, 10 bytes\./);
  sameNode(page.doc.activeElement, $('start'));
  absent(page.rowButton(0, 'Select again'));
  $('start').click();
  assert.ok(page.worker().sent[0].file === fresh, 'the retry reads the newly selected file');
  page.answer({ type: 'done', digest: digestOf('new bytes!') });
  assert.match($('status').textContent, /^All checksums are ready/);
});
test('LF-3: retry reads unread files first and repeated failures of the same selection do not end it early', async t => {
  const page = await filesPage(t), { $ } = page;
  const stale = [1, 2, 3].map(i => fileOf('s' + i, 'stale' + i + '.bin'));
  const good = [1, 2].map(i => fileOf('g' + i, 'good' + i + '.bin'));
  page.pick([...stale, ...good]);
  $('start').click();
  for (let i = 0; i < 3; i++) page.answer({ type: 'error', reason: i ? 'changed' : 'missing' });
  assert.match($('status').textContent, /^Stopped after three files could not be read\./);
  assert.match($('list').querySelectorAll('li')[0].textContent, /Not found\. It was moved, renamed or deleted/);
  $('start').click();
  const order = [];
  for (let i = 0; i < 5; i++) {
    const file = page.worker().sent.at(-1).file;
    order.push(file.name);
    if (good.includes(file)) page.answer({ type: 'done', digest: digestOf(file.name) });
    else page.answer({ type: 'error', reason: 'changed' });
  }
  assert.deepEqual(order, ['good1.bin', 'good2.bin', 'stale1.bin', 'stale2.bin', 'stale3.bin']);
  assert.match($('status').textContent, /^3 unfinished\./);
  assert.match($('summary').textContent, /^2 of 5 checked/);
});
test('file queue: checks 10,001 inert files, jumps to the last row and exports anonymous JSON', async t => {
  const page = await filesPage(t), { $ } = page;
  // The real queue and list code run against inert files and disposable worker replies.
  let sizeReads = 0;
  class InertFile extends File { get size() { sizeReads++; return 1; } }
  const first = new InertFile(['.'], 'private-queue-name.txt');
  const files = Array(10000).fill(first);
  files.push(new InertFile(['.'], 'last.txt'));
  page.pick(files);
  assert.match($('total').textContent, /^10,001 selected/);
  assert.equal($('list').querySelectorAll('li').length, 12);
  assert.equal($('position').textContent, 'Page 1 of 834');
  $('fileNumber').value = '10002';
  $('jumpFile').click();
  sameNode(page.doc.activeElement, $('fileNumber'));
  assert.equal($('fileNumber').getAttribute('aria-invalid'), 'true');
  assert.match($('numberError').textContent, /1 to 10,001/);
  $('fileNumber').value = '10001';
  $('fileNumber').dispatch('keydown', { key:'Enter' });
  assert.equal($('numberError').textContent, '');
  assert.equal($('position').textContent, 'Page 834 of 834');
  sameNode(page.doc.activeElement, page.rowButton(4,'Browse bytes'));
  assert.match(page.doc.activeElement.getAttribute('aria-label'), /file 10001, last\.txt$/);
  // Reject the entire addition. The first valid item must not slip through.
  page.pick([first, {size:-1}]);
  assert.match($('status').textContent, /No files were added/);
  $('start').click();
  for (let i=0; i<files.length; i++) {
    const checker = page.FakeWorker.all.at(-1);
    assert.equal(checker.dead, false);
    const { id, file } = checker.sent.at(-1);
    assert.equal(file, files[i]);
    assert.equal(id, i + 1);
    checker.onmessage({ data:{ id, type:'done', bytes:1, total:1, digest:A } });
    page.tick(1);
  }
  assert.match($('summary').textContent, /10,001 of 10,001 checked\. 10,000 duplicate copies/);
  assert.equal(page.FakeWorker.all.filter(w => w.url.includes('byte-worker')).length, 1);
  assert.ok(page.FakeWorker.all[0].dead, 'worker freed on success');
  assert.ok(sizeReads < 20 * files.length, 'summary rescanned the file queue');
  assert.equal($('saveList').disabled, false);
  $('saveList').click();
  const firstAttempt = page.FakeWorker.all.at(-1);
  $('prev').click();
  assert.equal($('names').disabled, true, 'paging cannot change the choice during an export');
  firstAttempt.onerror(new Event('error'));
  const worker = page.FakeWorker.all.at(-1);
  assert.ok(firstAttempt.dead && worker !== firstAttempt);
  firstAttempt.onmessage({data:{type:'saved',bytes:new Uint8Array([7])}});
  firstAttempt.onerror(new Event('error'));
  assert.equal(worker, page.FakeWorker.all.at(-1));
  assert.equal(worker.dead, false);
  assert.equal(page.blobs.length, 0);
  $('next').click();
  assert.match(worker.url, /file-list\.js$/);
  assert.equal(worker.options.type, 'module');
  assert.equal($('cancelList').hidden, false);
  assert.equal($('names').disabled, true);
  worker.onmessage({data:{type:'next'}});
  assert.equal(worker.sent[1].items.length, 1024);
  assert.ok(worker.sent[1].items.every(row => !('name' in row) && !('file' in row)));
  $('cancelList').click();
  assert.equal(worker.dead, true);
  assert.equal($('names').disabled, false);
  worker.onmessage({data:{type:'saved',bytes:new Uint8Array([9])}});
  assert.equal(page.blobs.length, 0);
  worker.onerror(new Event('error'));
  assert.equal(worker, page.FakeWorker.all.at(-1), 'cancelled retry cannot restart');
  $('saveSums').click();
  const failedSums = page.FakeWorker.all.at(-1);
  failedSums.onerror(new Event('error'));
  assert.ok(failedSums.dead);
  assert.equal(page.FakeWorker.all.at(-1).sent[0].mode, 'sums');
  function drain(w) {
    w.pos ??= 0;
    w.session ??= L.listSession(data => w.onmessage({data}));
    while (w.pos<w.sent.length) w.session({data:w.sent[w.pos++]});
  }
  drain(page.FakeWorker.all.at(-1));
  assert.equal(page.blobs.length, 1);
  assert.equal($('names').disabled, false);
  assert.match(await page.blobs[0].text(), /private-queue-name\.txt/);
  const file = fileOf('# header\n'+(B+'  from-list.txt\n').repeat(files.length), 'other.txt');
  await $('expectedList').onchange({target:{files:[file],value:''}});
  await new Promise(resolve=>setImmediate(resolve));
  const compare=page.FakeWorker.all.at(-1);
  drain(compare);
  assert.match($('result').textContent, /10,001 missing, 10,001 extra/);
  assert.match($('result').textContent, /List line 2 · from-list\.txt/);
  assert.equal($('result').querySelectorAll('p').length, 24);
  const [missing, extra] = $('result').querySelectorAll('details');
  for(const group of [missing,extra]){
    const nav = group.querySelectorAll('button');
    assert.ok(nav[0].disabled);
    nav.find(b=>b.textContent==='Last page').click();
    drain(compare);
    assert.match(group.textContent,/Page 834 of 834/);
    assert.match(group.textContent,group===extra?/File 10,001 /:/List line 10,002 /);
    assert.equal(group.querySelectorAll('p').length,5);
    assert.ok(nav.at(-1).disabled);
    nav.find(b=>b.textContent==='First page').click();
    drain(compare);
    assert.match(group.textContent,/Page 1 of 834/);
    assert.equal(group.querySelectorAll('p').length,12);
  }
  $('saveList').click();
  assert.equal(compare.dead, true);
  const anonymous = page.FakeWorker.all.at(-1);
  anonymous.onerror(new Event('error'));
  assert.ok(anonymous.dead);
  drain(page.FakeWorker.all.at(-1));
  assert.equal(page.blobs.length, 2, 'each completed action produces just one file');
  const list = page.blobs.at(-1);
  const text = await list.text();
  assert.equal(L.decodeList(text).length, files.length);
  assert.doesNotMatch(text, /private-queue-name|last\.txt/);
  await $('expectedList').onchange({target:{files:[fileOf(text, 'saved.json')],value:''}});
  await new Promise(resolve=>setImmediate(resolve));
  drain(page.FakeWorker.all.at(-1));
  assert.match($('result').textContent, /Exact match\. 10,001 of 10,001/);
  page.rowButton(4,'Remove').click();
  assert.match($('summary').textContent, /10,000 of 10,000 checked\. 9,999 duplicate copies/);
  assert.equal($('result').hidden, true);
  $('clear').click();
  assert.equal($('total').textContent, 'No files selected');
  assert.equal($('fileNumber').value, '');
  page.pick([first]);
  $('start').click();
  page.answer({type:'done',digest:A});
  assert.match($('summary').textContent, /^1 of 1 checked\. Save a list/);
});
test('file queue: one byte is singular across selection, preview, replacement and progress', async t => {
  const page = await filesPage(t), { $ } = page;
  const tiny = fileOf('x', 'tiny.txt');
  page.pick([tiny]);
  assert.equal($('total').textContent, '1 selected · 1 byte');
  assert.match($('list').textContent, /1 byte · Ready/);
  page.rowButton(0,'Sample').click();
  page.FakeWorker.all.at(-1).onmessage({data:{count:1,text:'x'}});
  assert.match($('pstatus').textContent, /1 byte sampled/);
  $('closePreview').click();
  page.rowButton(0,'Browse bytes').click();
  await settle();
  assert.equal($('file-peek').querySelector('.pk-file').textContent, 'tiny.txt · 1 byte');
  $('file-peek').querySelector('[data-pk="close"]').click();
  $('start').click();
  page.answer({type:'progress',bytes:1});
  assert.match($('rate').textContent, /1 byte of 1 byte\b/);
  page.answer({type:'error',reason:'missing'});
  page.rowButton(0, 'Select again').click();
  $('repick').onchange({target:{files:[tiny],value:''}});
  assert.match($('status').textContent, /tiny\.txt, 1 byte\./);
  page.pick([fileOf('', 'empty'), fileOf('xx', 'pair')]);
  assert.match($('list').textContent, /0 bytes · Ready.*2 bytes · Ready/);
  assert.doesNotMatch($('files').textContent, /\b1 bytes\b/);
});
test('file queue: announce each outcome once and keep controls and focus usable', async t => {
  const page = await filesPage(t), { $ } = page;
  const live = $('status');
  function outcome(pattern) {
    sameNode($('status'), live);
    assert.equal(live.getAttribute('role'), 'status');
    assert.ok(live.shown);
    assert.match(live.textContent,pattern);
    assert.equal($('files').textContent.split(live.textContent).length,2);
    assert.equal($('activity').hidden,true);
  }
  page.pick([fileOf('', 'first'), fileOf('xx', 'next')]);
  $('start').click();
  $('pause').click();
  page.answer({type:'done',digest:A});
  outcome(/^Paused\. Resume to check file 2 of 2/);
  assert.equal($('pause').textContent,'Resume');
  $('pause').click();
  page.answer({type:'progress',bytes:1});
  assert.equal($('activity').hidden,false);
  assert.match($('rate').textContent,/1 byte of 2 bytes/);
  assert.doesNotMatch(live.textContent,/bytes|%/);
  $('stop').focus();
  $('stop').click();
  outcome(/^Stopped\. Completed checksums remain/);
  sameNode(page.doc.activeElement,$('rate'));
  $('start').click();
  page.answer({type:'error',reason:'changed'});
  outcome(/^1 unfinished/);
  $('start').click();
  page.answer({type:'done',digest:B});
  outcome(/^All checksums are ready\./);
  sameNode(page.doc.activeElement,$('rate'));
  assert.match($('summary').textContent,/2 of 2 checked\. Save a list/);
});
test('file queue: a pending pause survives an empty file and late replies cannot replace another checksum', async t => {
  const page = await filesPage(t), { $ } = page;
  page.pick([fileOf('', 'empty'), fileOf('b', 'second')]);
  $('start').click();
  const w = page.worker();
  $('pause').click();
  $('pause').click();
  assert.deepEqual(w.sent.slice(1), [{ type:'pause', id:1 }]);
  page.answer({ type:'done', digest:digestOf('') });
  page.tick(125000);
  assert.equal(w.sent.length, 2);
  assert.equal($('pause').textContent, 'Resume');
  assert.match($('summary').textContent, /^1 of 2 checked/);
  assert.match($('status').textContent, /Resume to check file 2 of 2/);
  assert.ok($('saveList').disabled);
  $('pause').click();
  assert.equal(w.sent.at(-1).file.name, 'second');
  assert.equal(w.sent.at(-1).id, 2);
  w.onmessage({ data:{ type:'done', id:1, total:1, bytes:1, digest:A } });
  w.onmessage({ data:{ type:'error', id:1, reason:'missing' } });
  assert.equal(w.dead, false);
  assert.ok($('saveList').disabled);
  page.answer({ type:'done', digest:digestOf('b') });
  assert.equal(w.dead, true);
  assert.match($('summary').textContent, /^2 of 2 checked/);
  assert.equal($('list').querySelectorAll('code')[1].textContent, digestOf('b'));
});

test('file queue: stop at an error boundary retains successful files and retries keep their original numbers', async t => {
  const page = await filesPage(t), { $ } = page;
  page.pick([fileOf('a','one'),fileOf('b','two'),fileOf('c','three')]);
  $('start').click();
  page.answer({type:'done',digest:A});
  $('pause').click();
  page.answer({type:'error',reason:'missing'});
  assert.equal($('pause').textContent, 'Resume');
  const old = page.worker();
  $('stop').click();
  assert.ok(old.dead);
  assert.match($('summary').textContent, /^1 of 3 checked/);
  $('start').click();
  assert.match($('activeFile').textContent, /^File 3 of 3/);
  old.onmessage({data:{type:'done',id:1,total:1,bytes:1,digest:B}});
  assert.ok($('saveList').disabled);
  page.answer({type:'done',digest:C});
  assert.match($('activeFile').textContent, /^File 2 of 3/);
  page.answer({type:'done',digest:B});
  assert.deepEqual($('list').querySelectorAll('code').map(el=>el.textContent), [A,B,C]);
});

test('file queue: pausing during a read suspends the deadline and resuming restarts it', async t => {
  const page = await filesPage(t), { $ } = page;
  page.pick([fileOf('hello','a')]);
  $('start').click();
  const w = page.worker();
  $('pause').click();
  page.answer({type:'paused',bytes:1});
  page.tick(121000);
  assert.equal(w.dead,false);
  $('pause').click();
  assert.deepEqual(w.sent.at(-1),{type:'resume',id:1});
  page.tick(121000);
  assert.equal(w.dead,true);
  assert.match($('status').textContent,/without progress/);
  assert.ok($('saveList').disabled);
  $('start').click();
  page.answer({type:'done',digest:digestOf('hello')});
  assert.equal($('saveList').disabled,false);
});

test('file queue: jump to unreadable entries across pages, wrap and update after removal', async t => {
  const page = await filesPage(t), { $ } = page;
  page.pick(Array.from({length:27},(_,i)=>fileOf('x','entry'+(i+1))));
  $('start').click();
  for (let i=1;i<=27;i++) page.answer([15,27].includes(i)?{type:'error'}:{type:'done',digest:A});
  assert.equal($('position').textContent,'Page 1 of 3');
  assert.equal($('failedFile').hidden,false);
  for(const [i,localIndex] of [[15,2],[27,2],[15,2]]){
    $('failedFile').click();
    assert.ok($('status').textContent.startsWith('File '+i+' of 27'));
    sameNode(page.doc.activeElement,page.rowButton(localIndex,'Select again'));
  }
  page.rowButton(2,'Remove').click();
  $('failedFile').click();
  assert.match($('status').textContent,/File 26 of 26/);
  sameNode(page.doc.activeElement,page.rowButton(1,'Select again'));
  page.rowButton(1,'Remove').click();
  assert.ok($('failedFile').hidden);
  assert.equal($('saveList').disabled,false);
});

test('file queue: the throttled status identifies a slow small file and never overwrites Stop', async t => {
  const page = await filesPage(t), { $ } = page;
  page.pick(Array.from({length:30},(_,i)=>fileOf('', 'small'+(i+1))));
  $('start').click();
  for(let i=1;i<9;i++)page.answer({type:'done',digest:A});
  page.tick(200);
  assert.match($('activeFile').textContent,/File 9 of 30 .*small9/);
  page.answer({type:'done',digest:A});
  $('stop').click();
  page.tick(300);
  assert.equal($('activeFile').textContent,'');
  assert.match($('rate').textContent,/Stopped/);
  assert.match($('summary').textContent,/9 of 30 checked/);
});

test('file checker reuses a worker without carrying over bytes or stale controls', async () => {
  const out=[];
  let closed=false;
  globalThis.self={postMessage:m=>out.push(m),close(){ closed=true; }};
  const scope=globalThis.self;
  await import(new URL('byte-worker.js?run=' + ++serial, distURL));
  const send=data=>scope.onmessage({data});
  send({type:'start',id:1,file:fileOf('', 'empty')});
  assert.equal(out.length,0,'the worker must await the empty file read');
  await settle();
  assert.deepEqual(out.at(-1), {type:'done', id:1, bytes:0, total:0, digest:digestOf('')});
  send({type:'start',id:2,file:fileOf('abc','a')});
  send({type:'pause',id:1});
  send({type:'pause',id:2});
  await settle();
  assert.equal(out.at(-1).type,'paused');
  send({type:'resume',id:2});
  await settle();
  assert.deepEqual(out.at(-1), {type:'done', id:2, bytes:3, total:3, digest:digestOf('abc')});
  send({type:'start',id:3,file:fileOf('x','b')});
  await settle();
  assert.deepEqual(out.at(-1), {type:'done', id:3, bytes:1, total:1, digest:digestOf('x')});
  assert.equal(closed,false);
});

test('file queue: a second batch never spreads all file entries into a single call', async t => {
  const page = await filesPage(t), { $ } = page;
  const item = fileOf('', 'empty.txt');
  page.pick([item]);
  page.pick(Array(150000).fill(item));
  assert.match($('total').textContent, /^150,001 selected · 0 bytes/);
  $('fileNumber').value = '150001';
  $('jumpFile').click();
  assert.equal($('list').querySelectorAll('li').length, 1);
  sameNode(page.doc.activeElement, page.rowButton(0,'Browse bytes'));
  $('clear').click();
});
test('A11Y-2: closing Sample after the rows were rebuilt puts focus on the same row button', async t => {
  const page = await filesPage(t), { $ } = page;
  page.pick([fileOf('a,b\n1,2\n', 'table.csv')]);
  const opener = page.rowButton(0, 'Sample');
  opener.focus(); opener.click();
  sameNode(page.doc.activeElement, $('previewTitle'));
  $('start').click();
  assert.equal(opener.isConnected, false, 'the run rebuilt the row');
  $('closePreview').click();
  assert.equal($('preview').hidden, true);
  assert.ok(page.doc.activeElement !== page.doc.body, 'focus must not fall to <body>');
  sameNode(page.doc.activeElement, page.rowButton(0, 'Sample'));
});
test('A11Y-2: when the row is on another page of the list, focus lands on the focusable section heading', async t => {
  const page = await filesPage(t), { $ } = page;
  page.pick(Array.from({ length: 13 }, (_, i) => fileOf('x' + i, 'f' + i + '.txt')));
  $('prev').click();
  page.rowButton(0, 'Sample').click();
  $('next').click();
  $('closePreview').click();
  sameNode(page.doc.activeElement, $('queueTitle'));
  assert.equal($('queueTitle').getAttribute('tabindex'), '-1');
});
test('A11Y-2: closing Browse bytes after the rows were rebuilt keeps focus in the list', async t => {
  const page = await filesPage(t), { $ } = page;
  page.pick([fileOf('hello', 'a.txt'), ...Array.from({ length: 12 }, (_, i) => fileOf('y' + i, 'g' + i))]);
  $('prev').click();
  const opener = page.rowButton(0, 'Browse bytes');
  opener.click();
  await settle();
  const close = $('file-peek').querySelector('[data-pk="close"]');
  assert.equal($('file-peek').hidden, false);
  $('start').click();
  assert.equal(opener.isConnected, false);
  close.click();
  assert.equal($('file-peek').hidden, true);
  sameNode(page.doc.activeElement, page.rowButton(0, 'Browse bytes'));
  $('stop').click();
  page.rowButton(0, 'Browse bytes').click();
  await settle();
  $('next').click();
  close.click();
  sameNode(page.doc.activeElement, $('queueTitle'), 'the heading takes focus when the row is not shown');
});
test('A11Y-5: Copy SHA-256 announces success and failure, and the label stays inside the accessible name', async t => {
  const page = await filesPage(t), { $ } = page;
  page.pick([fileOf('abc', 'reads.fastq')]);
  $('start').click();
  page.answer({ type: 'done', digest: digestOf('abc') });
  assert.equal($('status').getAttribute('role'), 'status');
  const consistent = b => assert.ok(b.getAttribute('aria-label').startsWith(b.textContent), b.textContent + ' / ' + b.getAttribute('aria-label'));
  let copy = page.rowButton(0, 'Copy SHA-256');
  consistent(copy);
  copy.click(); await settle();
  assert.equal(page.clipboard.text, digestOf('abc'));
  assert.equal($('status').textContent, 'SHA-256 for file 1 copied to the clipboard.');
  assert.equal($('status').dataset.error, 'no');
  consistent(copy);
  assert.match(copy.getAttribute('aria-label'), /for file 1, reads\.fastq$/);
  // Rebuild the row, then deny clipboard access.
  page.pick([fileOf('zz', 'other.txt')]);
  $('start').click();
  page.answer({ type: 'done', digest: digestOf('zz') });
  page.clipboard.fail = true; page.clipboard.text = 'stale clipboard';
  copy = page.rowButton(0, 'Copy SHA-256');
  copy.click(); await settle();
  assert.equal(page.clipboard.text, 'stale clipboard');
  assert.match($('status').textContent, /blocked copying/);
  assert.equal($('status').dataset.error, 'yes');
  consistent(copy);
  assert.notEqual(copy.textContent, 'Copied SHA-256');
});
async function checked(t, files) {
  const page = await filesPage(t);
  page.pick(files.map(([name, body]) => fileOf(body, name)));
  page.$('start').click();
  for (const [, body] of files) page.answer({ type: 'done', digest: digestOf(body) });
  assert.equal(page.$('loadList').disabled, false);
  page.load = async (text, name = 'SHA256SUMS') => {
    const input = page.$('expectedList');
    await input.onchange({ target: { files: [text instanceof File ? text : fileOf(text, name)], value: '' } });
    return page.$('result').textContent;
  };
  return page;
}
test('LF-2: the mismatch report gives the real line number and the name from the list, as inert text', async t => {
  const page = await checked(t, [['kept.fastq', 'kept']]);
  const list = '# batch 7\n# copied by hand\n\n' + digestOf('kept') + '  kept.fastq\n' + B + '  lost\u202e<b>gpj.fastq\n';
  const text = await page.load(list, 'batch7.sha256');
  assert.match(text, /^Checked against batch7\.sha256\. Different files\. 1 matched, 1 missing, 0 extra\./);
  assert.match(text, /List line 5 · lost\ufffd<b>gpj\.fastq · b{64}/, 'line 5 in an editor, name shown, direction override replaced');
  assert.doesNotMatch(text, /List entry 2/);
  absent(page.$('result').querySelector('b'), 'the name never becomes markup');
  assert.equal(page.$('result').dataset.error, 'yes');
  const json = JSON.stringify({ version: 1, algorithm: 'SHA-256', createdUTC: new Date(0).toISOString(), entries: [{ digest: C, size: 9, name: 'gone.bam' }] });
  assert.match(await page.load(json, 'list.json'), /List entry 1 · gone\.bam · c{64}/);
  const long = await page.load(A + '  ' + 'n'.repeat(500) + '\n');
  assert.match(long, /List line 1 · n{120}… · a{64}/, 'a very long name is shortened');
});
test('size mismatch: the same filename and checksum still require the exact listed bytes', async t => {
  const page = await checked(t, [['copy.txt', 'x']]);
  const result = page.$('result'), digest = digestOf('x');
  const list = size => L.encodeList([{digest, size, name:'copy.txt'}], true);
  const text = await page.load(list(Number.MAX_SAFE_INTEGER), 'saved.json');
  assert.match(text, /Size mismatch\. 0 matched, 1 missing, 1 extra\. The checksum matches\./);
  assert.match(text, /The list expects 9,007,199,254,740,991 bytes and the selected file has 1 byte\./);
  const [missing, extra] = result.querySelectorAll('details');
  assert.match(missing.textContent, /copy\.txt .*Expected 9,007,199,254,740,991 bytes/);
  assert.match(extra.textContent, /copy\.txt .*Selected 1 byte$/);
  assert.equal(result.dataset.error, 'yes');
  sameNode(page.doc.activeElement, result, 'size warning receives focus');
  assert.match(await page.load(list(0)), /The list expects 0 bytes and the selected file has 1 byte\./);
  assert.match(await page.load(list(1)), /Exact match/);
  assert.match(await page.load(list(null)), /Exact match/);
  assert.match(await page.load(digest + '  renamed.txt\n'), /Exact match/);
  const other = await page.load(A + '  copy.txt\n');
  assert.doesNotMatch(other, /The checksum matches|Expected |null bytes|undefined bytes/);
  page.$('digest').value = digest;
  page.$('compare').click();
  assert.match(result.textContent, /Exact match/);
});
test('a list startup retry reads a fresh buffer after transfer and ignores old events', async t => {
  const page = await checked(t, [['one.txt', 'first']]);
  const raw = ' '.repeat(2 * 1024 * 1024) + L.encodeList([{digest:digestOf('first'), size:5}]);
  await page.load(raw, 'batch.json');
  await settle();
  const original = page.FakeWorker.all.at(-1);
  const buffer = original.sent[0].bytes.buffer;
  structuredClone(buffer, {transfer:[buffer]});
  assert.equal(buffer.byteLength, 0);
  const startupError = new Event('error', {cancelable:true});
  original.onerror(startupError);
  assert.ok(startupError.defaultPrevented && original.dead);
  const retry = page.FakeWorker.all.at(-1);
  assert.notEqual(retry, original);
  await settle();
  assert.equal(retry.sent[0].bytes.byteLength, raw.length);
  original.onmessage({data:{type:'next'}});
  original.onmessageerror();
  assert.equal(original.sent.length, 1);
  assert.ok(!retry.dead);
  const send = L.listSession(data => retry.onmessage({data}));
  for (const data of retry.sent) send({data});
  assert.match(page.$('result').textContent, /Exact match/);
  assert.ok(retry.dead);
  assert.equal(page.blobs.length, 0);
});

test('list retry is bounded, preserves completed files and never replays active operations', async t => {
  const page = await checked(t, [['one.txt', 'first']]);
  const latest = () => page.FakeWorker.all.at(-1);
  const load = async () => {
    await page.load(' '.repeat(2 * 1024 * 1024) + digestOf('first'), 'batch.txt');
    await settle();
    return latest();
  };
  const first = await load();
  first.onerror(new Event('error'));
  const second = latest();
  assert.notEqual(first, second);
  second.onerror(new Event('error'));
  await settle();
  assert.equal(latest(), second);
  assert.ok(second.dead && page.$('cancelList').hidden);
  assert.match(page.$('result').textContent, /could not start.*unchanged.*connection/);
  assert.equal(page.$('saveList').disabled, false);
  const active = await load();
  active.onmessage({data:{type:'next'}});
  active.onerror(new Event('error'));
  assert.ok(active.dead && latest() === active);
  const badMessage = await load();
  badMessage.onmessageerror();
  assert.ok(badMessage.dead && latest() === badMessage);
  const invalid = await load();
  invalid.onmessage({data:{type:'error', message:'Invalid comparison list.'}});
  assert.ok(invalid.dead && latest() === invalid);
  assert.match(page.$('result').textContent, /Invalid comparison list/);
  assert.match(await page.load(digestOf('first')), /Exact match/);
  assert.equal(page.blobs.length, 0);
});
test('size mismatch: the worker can return the extra file first alongside matching rows', async t => {
  const page = await checked(t, [['one.txt', 'first'], ['two.txt', 'last']]);
  const result = page.$('result');
  // Padding uses the background comparison path with just two anonymous entries.
  const large = ' '.repeat(2 * 1024 * 1024) + L.encodeList([
    {digest:digestOf('first'), size:5}, {digest:digestOf('last'), size:0},
  ]);
  await page.load(large, 'batch.json');
  await settle();
  const worker = page.FakeWorker.all.at(-1);
  assert.match(worker.url, /file-list\.js$/);
  const send = L.listSession(data => worker.onmessage({data}));
  send({data:worker.sent[0]});
  send({data:worker.sent[1]});
  assert.deepEqual(worker.sent.slice(2).map(m => m.group), ['missing','extra']);
  send({data:worker.sent[3]});
  send({data:worker.sent[2]});
  assert.match(result.textContent, /Size mismatch\. 1 matched, 1 missing, 1 extra\. The checksum matches\./);
  assert.match(result.textContent, /The list expects 0 bytes and the selected file has 4 bytes\./);
  assert.match(result.textContent, /List entry 2 .*Expected 0 bytes/);
  assert.match(result.textContent, /File 2 .*Selected 4 bytes/);
  const multiple = await page.load(L.encodeList([
    {digest:digestOf('first'), size:4}, {digest:digestOf('last'), size:0},
  ]));
  assert.match(multiple, /2 missing, 2 extra/);
  assert.match(multiple, /Expected 4 bytes.*Expected 0 bytes.*Selected 5 bytes.*Selected 4 bytes/);
  assert.doesNotMatch(result.textContent, /The checksum matches/);
  assert.equal(worker.dead, true);
});
test('LF-4: the page shows the specific reason a list was refused and accepts BSD lines', async t => {
  const page = await checked(t, [['kept.fastq', 'kept']]);
  assert.match(await page.load('SHA256 (kept.fastq) = ' + digestOf('kept') + '\n'), /Exact match\. 1 of 1 checksums match/);
  assert.equal(page.$('result').dataset.error, 'no');
  assert.match(await page.load((A + '  f\n').repeat(10001)), /Different files\. 0 matched, 10,001 missing, 1 extra\./);
  assert.equal(page.$('result').dataset.error, 'yes');
  assert.match(await page.load('d41d8cd98f00b204e9800998ecf8427e  kept.fastq\n'), /^Line 1 is not a SHA-256 checksum line\. Its hash has 32 characters\./);
  assert.match(await page.load(fileOf(Buffer.alloc(32 * 1024 * 1024 + 1, 0x61), 'big')), /^This list is 33,554,433 bytes\. A checksum list can be up to 32 MiB, which is 33,554,432 bytes\./);
  assert.match(await page.load(fileOf(new Uint8Array([0x41, 0xc3, 0x28]), 'latin')), /^This list is not UTF-8 text\./);
  const utf16 = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(digestOf('kept') + '  kept.fastq\r\n', 'utf16le')]);
  assert.match(await page.load(fileOf(utf16, 'powershell.txt')), /Exact match/);
  sameNode(page.doc.activeElement, page.$('result'), 'the result takes focus so it is read out');
});
test('LF-5: Save SHA256SUMS file downloads the standard text format with filenames', async t => {
  const page = await checked(t, [['reads_R1.fastq.gz', 'one'], ['notes \\ draft.txt', 'two'], ['reads_R1.fastq.gz', 'three']]);
  const button = page.$('saveSums');
  assert.equal(button.tagName, 'button');
  assert.equal(button.textContent, 'Save SHA256SUMS file');
  assert.equal(button.disabled, false);
  const links = [];
  const append = page.doc.body.append.bind(page.doc.body);
  page.doc.body.append = (...nodes) => { links.push(...nodes.filter(n => n.tagName === 'a')); append(...nodes); };
  button.click();
  assert.equal(links.length, 1);
  assert.match(links[0].download, /^SHA256SUMS-.*\.txt$/);
  assert.equal(links[0].clicks, 1);
  assert.equal(links[0].isConnected, false, 'the temporary link is removed');
  const blob = page.blobs.at(-1);
  assert.equal(blob.type, 'text/plain;charset=utf-8');
  assert.equal(await blob.text(),
    digestOf('one') + '  reads_R1.fastq.gz\n\\' + digestOf('two') + '  notes \\\\ draft.txt\n' + digestOf('three') + '  reads_R1.fastq.gz\n');
  const said = page.$('result').textContent;
  assert.match(said, /sha256sum -c/);
  assert.match(said, /contains the filenames/);
  assert.match(said, /1 of the filenames repeats an earlier one/);
  // The JSON list is still offered, and a fresh page keeps both disabled until checksums exist.
  page.$('saveList').click();
  assert.equal(page.blobs.at(-1).type, 'application/json');
  assert.equal(JSON.parse(await page.blobs.at(-1).text()).entries.length, 3);
  const empty = await filesPage(t);
  assert.equal(empty.$('saveSums').disabled, true);
});
test('LF-1: the page labels an incomplete gzip sample and starts the worker the CSP allows', async t => {
  const page = await filesPage(t), { $ } = page;
  page.pick([fileOf('x', 'calls.vcf.gz')]);
  page.rowButton(0, 'Sample').click();
  const w = page.FakeWorker.all.filter(x => x.url.includes('sample-worker')).at(-1);
  assert.ok(w.url.startsWith(distURL.href), 'the worker is a same-origin file, not a blob: or data: URL');
  w.onmessage({ data: { gzip: true, partial: true, truncated: true, damaged: false, count: 12, text: 'chr1\t1\t2\n' } });
  assert.match($('pstatus').textContent, /^Gzip preview\. 12 bytes sampled\. The gzip data does not end with a matching end marker, so this file may be cut short or damaged\./);
  assert.equal($('output').hidden, false);
  assert.equal($('output').textContent, 'chr1\t1\t2\n');
});

// ---------------------------------------------------------------- release 12, round 2
test('A11Y-2: closing Sample when its opener is disabled moves focus to the section heading, never to <body>', async t => {
  const page = await filesPage(t), { $ } = page;
  page.pick([fileOf('x'.repeat(64), 'big.bin')]);
  $('demo').focus(); $('demo').click();
  sameNode(page.doc.activeElement, $('previewTitle'), 'Try an example opens Sample');
  $('start').click();
  assert.equal($('demo').disabled, true, 'the opener is disabled while checksums run');
  assert.equal($('demo').isConnected, true);
  $('closePreview').click();
  assert.equal($('preview').hidden, true);
  assert.ok(page.doc.activeElement !== page.doc.body, 'focus must not fall to <body>');
  sameNode(page.doc.activeElement, $('queueTitle'));
  // An enabled opener still gets focus back.
  $('stop').click();
  $('demo').click();
  $('closePreview').click();
  sameNode(page.doc.activeElement, $('demo'));
});
test('LF-4: the size refusal states both sizes in bytes, so a list just over the limit is not told it is "32 MiB"', async t => {
  const page = await checked(t, [['kept.fastq', 'kept']]);
  const said = await page.load(fileOf(Buffer.alloc(32 * 1024 * 1024 + 6, 0x61), 'big'));
  assert.match(said, /^This list is 33,554,438 bytes\. A checksum list can be up to 32 MiB, which is 33,554,432 bytes\./);
  assert.doesNotMatch(said, /is 32 MiB\. A checksum list can be up to 32 MiB/);
});
test('LF-4: lists with one space or a tab before the name, and BSD lines with trailing spaces, compare as usual', async t => {
  const page = await checked(t, [['kept.fastq', 'kept']]);
  for (const line of [digestOf('kept') + ' kept.fastq', digestOf('kept') + '\tkept.fastq', 'SHA256 (kept.fastq) = ' + digestOf('kept') + ' \t']) {
    assert.match(await page.load(line + '\n'), /Exact match\. 1 of 1 checksums match/, JSON.stringify(line));
  }
  assert.match(page.doc.getElementById('copies').textContent, /one space or a tab between the checksum and the name is read too/);
});
const formatSample = async (page, name, data) => {
  page.pick([fileOf('x', name)]);
  page.rowButton(0, 'Sample').click();
  page.FakeWorker.all.filter(x => x.url.includes('sample-worker')).at(-1).onmessage({ data });
};
test('GAP-11: a recognised text format is shown as facts and a labelled table, as text only, and announced', async t => {
  const page = await filesPage(t), { $ } = page;
  const format = { kind: 'vcf', title: 'VCF', caption: 'First VCF records', columns: ['CHROM', 'POS'], more: 3,
    facts: ['File format line: VCFv4.2', 'Samples named in the #CHROM line: 1 (<img src=x>\u202e)'],
    notes: ['POS is 1-based: the first base of a sequence is position 1.'], rows: [['chr1', '14370'], ['<b>chr2</b>', '5']] };
  await formatSample(page, 'calls.vcf', { gzip: false, partial: false, count: 40, text: 'raw text', format });
  const box = $('pformat');
  assert.equal(box.hidden, false);
  assert.equal(box.querySelector('h4').textContent, 'Looks like VCF');
  assert.deepEqual(box.querySelectorAll('li').map(li => li.textContent), ['File format line: VCFv4.2', 'Samples named in the #CHROM line: 1 (<img src=x>\ufffd)']);
  absent(box.querySelector('img'), 'file content never becomes markup');
  absent(box.querySelector('b'));
  const region = box.querySelector('[role="region"]');
  assert.equal(region.getAttribute('aria-label'), 'First VCF records');
  assert.equal(region.getAttribute('tabindex'), '0', 'the scrolling table can be reached and scrolled from the keyboard');
  assert.deepEqual(region.querySelectorAll('thead th').map(th => th.textContent), ['Row', 'CHROM', 'POS']);
  assert.deepEqual(region.querySelectorAll('tbody tr').map(tr => tr.textContent), ['1chr114370', '2<b>chr2</b>5']);
  assert.match(box.textContent, /The table shows the first 2 of 5 found in the sample\./);
  assert.match(box.textContent, /POS is 1-based/);
  assert.match(box.textContent, /This summary covers the sampled part only\. The file is not checked against the VCF specification\./);
  assert.equal($('pstatus').getAttribute('role'), 'status');
  assert.equal($('pstatus').textContent, 'UTF-8 preview. 40 bytes sampled. Recognised as VCF from the sample, not validated.');
  assert.equal($('output').textContent, 'raw text', 'the plain sample is still shown');
  // The summary is removed with the sample, and a later plain file shows none.
  $('closePreview').click();
  assert.equal(box.hidden, true);
  assert.equal(box.children.length, 0);
  page.rowButton(0, 'Sample').click();
  page.FakeWorker.all.filter(x => x.url.includes('sample-worker')).at(-1).onmessage({ data: { gzip: false, partial: false, count: 3, text: 'abc' } });
  assert.equal(box.hidden, true);
  assert.equal($('pstatus').textContent, 'UTF-8 preview. 3 bytes sampled.');
});
test('GAP-11: a binary format recognised by its first bytes gets an honest note and no text', async t => {
  const page = await filesPage(t), { $ } = page;
  const format = { kind: 'bam', title: 'BAM', binary: true, facts: ['After gzip decompression the data starts with the BAM signature: the letters BAM, then a byte with the value 1.'],
    notes: ['BAM is a binary alignment format. Its header and alignments are not decoded on this page yet. Browse bytes shows the bytes as stored, and a checksum covers the whole file.'] };
  await formatSample(page, 'reads.bam', { gzip: true, partial: false, count: 66, binary: true, format });
  assert.equal($('pstatus').textContent, 'Gzip file. Recognised as BAM by its first bytes. Its contents are not decoded on this page yet.');
  assert.doesNotMatch($('pstatus').textContent, /UTF-8|preview/, 'binary data is not called a text preview');
  assert.equal($('pstatus').dataset.error, 'no');
  assert.equal($('pformat').querySelector('h4').textContent, 'Recognised as BAM');
  assert.match($('pformat').textContent, /not decoded on this page yet/);
  assert.doesNotMatch($('pformat').textContent, /specification/);
  absent($('pformat').querySelector('table'));
  assert.equal($('output').hidden, true);
});
test('LF-1: zero bytes after complete gzip data are described plainly, without the damage or cut-off wording', async t => {
  const page = await filesPage(t), { $ } = page;
  await formatSample(page, 'table.tsv.gz', { gzip: true, partial: false, padded: true, damaged: false, truncated: false, count: 8, text: 'a\tb\nc\td\n' });
  assert.equal($('pstatus').textContent, 'Gzip preview. 8 bytes sampled. Zero bytes follow the gzip data and are not part of the sample.');
});
test('GAP-11: the Large files page says what Sample recognises and points to Sequence tools for FASTA and FASTQ statistics', () => {
  const doc = loadPage('files.html');
  const section = doc.querySelectorAll('details').find(d => d.querySelector('summary').textContent === 'Which formats can I see?');
  const link = section.querySelectorAll('a').find(a => a.textContent === 'Sequence tools');
  assert.equal(link.getAttribute('href'), './tools.html');
  assert.match(link.parent.textContent, /For FASTA and FASTQ statistics, use Sequence tools\./);
  assert.match(section.textContent, /VCF .* SAM header .* GFF3 .* BED/);
  assert.match(section.textContent, /BAM, CRAM and BCF are recognised by their first bytes\. Their contents are not decoded on this page yet/);
  assert.doesNotMatch(section.textContent, /do not interpret biological content/);
  assert.match(section.textContent, /does not check the file against the format's specification/);
  assert.ok(doc.getElementById('pformat').hidden);
  assert.ok(doc.getElementById('preview').contains(doc.getElementById('pformat')));
  assert.ok(doc.querySelectorAll('nav').find(n => n.getAttribute('aria-label') === 'Project links').querySelectorAll('a').some(a => a.getAttribute('href') === './tools.html'));
  assert.equal(doc.querySelector('link[rel="canonical"]').getAttribute('href'), 'https://dnase.vercel.app/files');
  assert.doesNotMatch(read('files.html'), /chatgpt\.site/);
  assert.doesNotMatch(read('files.css') + read('peek.css'), /#[0-9a-fA-F]{3,8}\b|rgb\(|hsl\(/, 'no hard-coded colours');
});

// ---------------------------------------------------------------- shared navigation
const landmarkFooters = doc => doc.querySelectorAll('footer').filter(f => !f.parent.closest('article,aside,main,nav,section'));
for (const name of pages) {
  test('A11Y-6: ' + name + ' has exactly one body-level footer landmark after navigation.js runs', t => {
    const doc = loadPage(name);
    runNavigation(doc, t);
    assert.equal(landmarkFooters(doc).length, 1, landmarkFooters(doc).map(f => f.className).join(' | '));
    const end = doc.querySelector('.mw-end');
    assert.ok(end, 'the portfolio links are still added');
    assert.equal(end.querySelector('nav').getAttribute('aria-label'), 'Portfolio sections');
    assert.equal(end.querySelectorAll('a').length, 6);
    const names = doc.querySelectorAll('nav').filter(n => n.shown && !n.closest('dialog')).map(n => n.getAttribute('aria-label'));
    assert.ok(names.every(Boolean), 'every navigation landmark is named');
    assert.equal(new Set(names).size, names.length, 'navigation landmark names are unique: ' + names.join(', '));
  });
  test('A11Y-7: every link on ' + name + ' that opens a new tab says so in its accessible name', t => {
    const doc = loadPage(name);
    runNavigation(doc, t);
    const links = doc.querySelectorAll('a[target="_blank"]');
    assert.ok(links.length > 0);
    for (const link of links) {
      // The name is the aria-label when there is one, otherwise the text that is not aria-hidden.
      const label = link.getAttribute('aria-label');
      const seen = visibleText(link).replace(/[↗→]/g, '').trim();
      assert.match(label || seen, /\(opens in a new tab\)$|\(optional, opens in a new tab\)$/, 'no new-tab notice: ' + seen);
      if (label) assert.ok(label.startsWith(seen), 'the accessible name starts with the visible text: "' + seen + '" / "' + label + '"');
    }
  });
  test('A11Y-8: the startup watchdog on ' + name + ' uses wording that fits the page', t => {
    const doc = loadPage(name);
    const status = doc.getElementById('status');
    runNavigation(doc, t);
    if (!status) { t.mock.timers.tick(12000); return; }
    t.mock.timers.tick(11999);
    assert.doesNotMatch(status.textContent, /not finished starting/);
    t.mock.timers.tick(1);
    if (name !== 'index.html') assert.doesNotMatch(status.textContent, /workbench/i, 'this page is not the workbench');
    assert.match(status.textContent, /^This page has not finished starting, so its tools are not ready\. Check your connection\. Reload page$/);
    const retry = status.querySelector('button');
    assert.equal(retry.textContent, 'Reload page');
    assert.equal(retry.type, 'button');
    // A page that started is left alone.
    const started = loadPage(name);
    runNavigation(started, t);
    const live = started.getElementById('status');
    live.dataset.started = 'true';
    const before = live.textContent;
    t.mock.timers.tick(12000);
    assert.equal(live.textContent, before);
  });
}
test('A11Y-6: a page with its own body-level footer keeps that one and the added block is not a second landmark', t => {
  const doc = loadPage('files.html');
  const own = doc.createElement('footer');
  own.className = 'site-footer';
  doc.body.append(own);
  runNavigation(doc, t);
  assert.deepEqual(landmarkFooters(doc).map(f => f.className), ['site-footer']);
  assert.equal(doc.querySelector('.mw-end').tagName, 'div');
});
test('A11Y-7: Large files and guide mark new-tab links in the HTML itself and use the same link labels', () => {
  for (const name of ['files.html', 'guide.html']) {
    const doc = loadPage(name);
    const blank = doc.querySelectorAll('a[target="_blank"]');
    assert.ok(blank.length >= 3, name);
    for (const link of blank) {
      const seen = visibleText(link);
      // One pattern on every page: the notice is text for screen readers inside the link, not an aria-label.
      assert.match(seen, /\S \(opens in a new tab\)$/, name + ': ' + seen);
      assert.equal(link.hasAttribute('aria-label'), false, name + ': ' + seen);
      assert.equal(link.querySelectorAll('span').filter(span => span.className === 'sr-only' && span.textContent === ' (opens in a new tab)').length, 1, name + ': ' + seen);
      assert.match(link.getAttribute('rel'), /noopener/);
      assert.equal(link.querySelector('span[aria-hidden="true"]')?.textContent, '↗', 'a visible arrow marks the link: ' + seen);
    }
    for (const link of doc.querySelectorAll('a')) {
      if (link.textContent.includes('↗')) assert.equal(link.target, '_blank', name + ': an arrow promises a new tab: ' + link.textContent);
      if (link.href === 'https://github.com/mikhaeelatefrizk/dnase') assert.equal(visibleText(link), 'Standalone source (opens in a new tab)');
    }
  }
  const files = loadPage('files.html');
  const guideLinks = files.querySelectorAll('a').filter(a => new URL(a.href).pathname === '/guide.html' && !a.hash);
  assert.ok(guideLinks.length >= 2);
  for (const link of guideLinks) assert.equal(visibleText(link), 'Guide');
});
test('A11Y-2, LF-5: the Large files HTML carries the controls the script relies on', () => {
  const doc = loadPage('files.html');
  for (const id of ['queueTitle', 'repick', 'saveSums', 'saveList', 'names', 'status', 'result']) assert.ok(doc.getElementById(id), id);
  assert.ok(doc.getElementById('repick').getAttribute('aria-label'));
  assert.equal(doc.getElementById('repick').hidden, true);
  const csp = doc.querySelector('meta[http-equiv="Content-Security-Policy"]').content;
  assert.match(csp, /default-src 'none'; script-src 'self'; style-src 'self'/);
  assert.equal(doc.querySelectorAll('[style]').length, 0, 'no inline styles');
  assert.equal(doc.querySelectorAll('script').filter(s => !s.hasAttribute('src') && s.type !== 'application/ld+json').length, 0, 'no inline scripts');
  assert.doesNotMatch(read('files.js') + read('peek.js') + read('sample-worker.js'), /\beval\(|new Function|blob:|DecompressionStream/);
  assert.match(doc.documentElement.textContent, /bgzip/);
  assert.match(doc.documentElement.textContent, /fflate 0\.8\.4/);
});
