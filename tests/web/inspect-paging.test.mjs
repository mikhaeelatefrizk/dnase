// File inspection only. All fixtures are inert metadata with zero content.
import test from 'node:test';
import assert from 'node:assert/strict';
import { distURL } from './site.mjs';

const { inspectFile, MAX_REPORT_BYTES } = await import(new URL('inspect-worker.js', distURL));
const { BUILD } = await import(new URL('core/workspace.js', distURL));
const row = (id, declared = 0) =>
  'LOCUS       ITEM ' + declared + ' bp\nACCESSION   ' + id + '\nORIGIN\n//\n';

async function page(report, index) {
  const { pageOffsets: offsets, reportFile: file } = report;
  const [start, end] = offsets.slice(2 * index, 2 * index + 2);
  assert.ok(start > 0 && start < end && end < file.size && end - start <= 128 * 1024);
  const parsed = JSON.parse('[' + await file.slice(start, end).text() + ']');
  assert.ok(parsed.length > 0 && parsed.length <= 25);
  return parsed;
}

test('the worker returns a bounded preview and indexes every metadata row in the download', async () => {
  const n = 10026;
  const id = i => 'ID_' + i + '_é水';
  const source = Array.from({length:n}, (_, i) => row(id(i + 1))).join('');
  class Metered extends Blob {
    arrayBuffer() { throw new Error('Unexpected full file read'); }
    text() { throw new Error('Unexpected full text read'); }
    slice(from, to) {
      assert.ok(to - from <= 256 * 1024);
      return super.slice(from, to);
    }
  }
  const file = new Metered([source]);
  const report = structuredClone(await inspectFile(file));
  assert.equal(report.recordCount, n);
  assert.equal(report.records.length, 25);
  assert.equal(report.reportFile.type, 'application/json');
  assert.deepEqual(report.issues, []);
  assert.equal(report.pageOffsets.length, 2 * Math.ceil(n / 25));
  const doc = JSON.parse(await report.reportFile.text());
  assert.deepEqual(Object.keys(doc).sort(), ['build','bytes','features','issues','lines','problemsDropped','records']);
  assert.equal(doc.build, BUILD);
  assert.equal(doc.bytes, file.size);
  assert.equal(doc.lines, 4 * n);
  assert.equal(doc.records.length, n);
  for (let i = 0; i < n; i++) {
    assert.deepEqual(doc.records[i], {
      record:i + 1, id:id(i + 1), declared:0, read:0, unit:'bp', features:0, complete:true
    });
  }
  assert.deepEqual(report.records, doc.records.slice(0, 25));
  for (let i = 0; i < report.pageOffsets.length / 2; i++) {
    assert.deepEqual(await page(report,i), doc.records.slice(i*25, i*25+25));
  }
});

test('empty, exact page, partial page and former record boundary produce no phantom page', async () => {
  await assert.rejects(inspectFile(new Blob([])), /non-empty/);
  for (const n of [1, 24, 25, 26, 50, 10000, 10001]) {
    const result = await inspectFile(new Blob([row('ITEM').repeat(n)]));
    assert.equal(result.recordCount, n);
    assert.equal(result.pageOffsets.length, 2 * Math.ceil(n / 25));
    const last = await page(result, Math.ceil(n / 25)-1);
    assert.equal(last.length, n % 25 || 25);
    assert.equal(last.at(-1).record, n);
  }
});

test('the report byte allowance includes the last byte, UTF-8, escaped text and issue details', async () => {
  const file = new Blob([row('é"水\\',1).repeat(53)]);
  const reference = await inspectFile(file);
  const size = reference.reportFile.size;
  assert.equal(MAX_REPORT_BYTES, 128 * 1024 * 1024);
  assert.ok(size > (await reference.reportFile.text()).length);
  const exact = await inspectFile(file, undefined, size);
  assert.equal(await exact.reportFile.text(), await reference.reportFile.text());
  await assert.rejects(inspectFile(file, undefined, size - 1), /full JSON report exceeds/);
  await assert.rejects(inspectFile(file, undefined, 900), /No partial report/);
  for (const limit of [0, -1, Infinity, 1.5, MAX_REPORT_BYTES + 1]) {
    await assert.rejects(inspectFile(file, undefined, limit), /Invalid report budget/);
  }
});

test('a small preview never truncates the download or shifts record page offsets', async () => {
  const file = new Blob([row('INERT',1).repeat(10003)]);
  const result = await inspectFile(file);
  const json = JSON.parse(await result.reportFile.text());
  assert.equal(result.issues.length, 20);
  assert.equal(result.issueCount, 10003);
  assert.equal(json.issues.length, 10003);
  assert.equal(result.problemsDropped, 0);
  assert.equal(json.problemsDropped, 0);
  assert.deepEqual(result.issues, json.issues.slice(0,20));
  for (let i = 0; i < json.issues.length; i++) assert.equal(json.issues[i].record, i + 1);
  for (const n of [0, 1, 399, 400]) {
    assert.deepEqual(await page(result,n),json.records.slice(n*25,n*25+25));
  }
  await assert.rejects(inspectFile(file, undefined, result.reportFile.size - 1), /No partial report/);
  assert.equal(json.records.length,10003);
  assert.equal((await page(result,400)).at(-1).record,10003);
});

test('invalid trailing bytes and a read failure after completed pages reject the whole report', async () => {
  const good = row('INERT').repeat(10001);
  class Truncated extends Blob {
    slice(a,b) { return super.slice(a, a ? b - 1 : b); }
  }
  await assert.rejects(inspectFile(new Blob([good, Uint8Array.of(0xff)])), /UTF-8/);
  await assert.rejects(inspectFile(new Truncated([good])), /could not be read in full/);
});
