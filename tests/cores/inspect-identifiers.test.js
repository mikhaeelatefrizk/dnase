// Synthetic labels only. All records are empty.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { inspectFile } from '../../hosted/inspect-worker.js';

const file = ids => new Blob(ids.map(id => 'LOCUS       ITEM 0 bp\nACCESSION   ' + id + '\nORIGIN\n//\n'));
const ids = Array.from({ length: 76 }, (_, i) => 'ITEM_' + (i + 1));
const prefix = 'x'.repeat(255) + '😀';
const huge = 'y'.repeat(4095) + '😀' + '水"\\'.repeat(50000);
ids[0] = prefix + 'same-A';
ids[1] = prefix + 'same-B';
ids[2] = 'a\u202eb\u0001';
ids[3] = huge;
ids[4] = 'x'.repeat(255) + 'e\u0301';
ids[5] = '😀'.repeat(256);
ids[25] = prefix + 'ordinary';
ids[26] = 'x'.repeat(4096);
ids[27] = 'x'.repeat(4097);
ids[29] = 'before\u2066after';
ids[50] = huge + 'one';
ids[51] = huge + 'two';
ids[75] = huge + 'last';

test('first, ordinary, oversized and final pages retain complete IDs in the exact report budget', async () => {
  const source = file(ids);
  const result = structuredClone(await inspectFile(source));
  const { reportFile, pageOffsets, previewPages } = result;
  const json = JSON.parse(await reportFile.text());
  assert.deepEqual(json.records.map(row => row.id), ids);
  assert.equal(result.idPreviews, 12);
  assert.deepEqual(Object.keys(previewPages), ['2', '3']);
  assert.equal(result.records.length, 25);
  assert.ok(result.records.every(row => row.id.isWellFormed() && Array.from(row.id).length <= 257));
  for (let i = 0; i < 4; i++) {
    const [start, end] = pageOffsets.slice(2 * i, 2 * i + 2);
    const rows = JSON.parse('[' + await reportFile.slice(start, end).text() + ']');
    assert.deepEqual(rows, json.records.slice(25 * i, 25 * (i + 1)));
    if (i) assert.ok((previewPages[i]?.size ?? end - start) <= 128 * 1024);
  }
  const exact = await inspectFile(source, undefined, reportFile.size);
  assert.equal(await exact.reportFile.text(), await reportFile.text());
  await assert.rejects(inspectFile(source, undefined, reportFile.size - 1), /No partial report/);
  await assert.rejects(inspectFile(source, undefined, 128 * 1024), /No partial report/);
});

test('table distinguishes clipped labels on every page and sends the original Blob to download', async t => {
  const result = structuredClone(await inspectFile(file(ids)));
  const elements = new Map(), reads = [];
  let download, done;
  function element(tag) {
    return {
      tag,
      contains(target) { return this === target || this.children.some(n => n.contains(target)); },
      dataset: {}, children: [], addEventListener() {}, setAttribute() {}, removeAttribute() {},
      focus() { document.activeElement = this; }, click() {}, remove() {},
      append(...children) { this.children.push(...children); },
      replaceChildren(...children) { this.children = children; }
    };
  }
  function get(id) {
    if (!elements.has(id)) elements.set(id, element());
    return elements.get(id);
  }
  const stubs = {
    document: { getElementById: get, createElement: element, body: element() },
    window: { addEventListener() {}, removeEventListener() {} },
    requestAnimationFrame: () => 1, cancelAnimationFrame() {},
    Worker: class {
      terminate() {}
      postMessage() { this.onmessage({ data: { kind: 'done', report: result } }); }
    },
    FileReader: class {
      abort() {}
      async readAsText(blob) {
        reads.push(blob.size);
        this.result = await blob.text();
        this.onload();
        done();
      }
    }
  };
  for (const [key, value] of Object.entries(stubs)) {
    const old = Object.getOwnPropertyDescriptor(globalThis, key);
    t.after(() => old ? Object.defineProperty(globalThis, key, old) : delete globalThis[key]);
    Object.defineProperty(globalThis, key, { value, configurable: true });
  }
  t.mock.method(URL, 'createObjectURL', blob => { download = blob; return 'blob:memory'; });
  t.mock.method(globalThis, 'setTimeout', () => 1);
  await import('../../hosted/inspect.js');
  const cell = i => get('inspectRows').children[i].children[1];
  const label = i => {
    if (!cell(i).children.length) return cell(i).textContent;
    const [prefix, details] = cell(i).children;
    assert.equal(prefix.tag, 'bdi');
    assert.equal(details.tag, 'details');
    const [summary, text] = details.children;
    assert.equal(summary.tag, 'summary');
    assert.equal(text.tag, 'bdi');
    assert.ok(prefix.textContent.endsWith('…'));
    assert.ok(prefix.textContent.isWellFormed());
    return text.textContent;
  };
  const next = () => new Promise(resolve => { done = resolve; get('inspectNext').onclick(); });
  get('inspectFile').onchange({ target: { files: [file(ids)] } });
  assert.match(get('inspectSummary').textContent, /full identifiers/);
  assert.equal(label(0), prefix + '… [record 1 preview]');
  assert.notEqual(label(0), label(1));
  assert.equal(label(2), 'a�b� [record 3 preview]');
  assert.equal(label(4), 'x'.repeat(255) + '… [record 5 preview]');
  assert.equal(label(5), ids[5]);
  assert.equal(cell(0).children[1].children[0].textContent, 'ID preview');
  assert.equal(cell(5).children[1].children[0].textContent, 'Full ID');
  assert.equal(cell(5).children[0].textContent, '😀'.repeat(16) + '…');
  assert.equal(get('inspectIssuesHeading').hidden, true);
  await next();
  assert.equal(label(0), prefix + '… [record 26 preview]');
  assert.equal(label(4), 'before�after [record 30 preview]');
  await next();
  assert.notEqual(label(0), label(1));
  assert.equal(label(2), ids[52]);
  await next();
  assert.equal(label(0), 'y'.repeat(256) + '… [record 76 preview]');
  assert.equal(reads.length, 3);
  assert.ok(reads.every(size => size > 0 && size <= 128 * 1024));
  get('inspectFirst').onclick();
  assert.equal(label(0), prefix + '… [record 1 preview]');
  get('inspectSave').onclick();
  assert.equal(download, result.reportFile);
  assert.deepEqual(JSON.parse(await download.text()).records.map(row => row.id), ids);
});
