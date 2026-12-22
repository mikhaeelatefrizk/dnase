import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { openAsBlob, writeSync, closeSync, openSync, statSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { indexFasta, readRange, FASTA_LIMITS, FastaError } from '../docs/core/fasta.js';

function blob(text) {
  return new Blob([text]);
}

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

async function assertInvalid(text, message) {
  await assert.rejects(() => indexFasta(blob(text)), (error) => {
    assert.ok(error instanceof FastaError, `expected FastaError, got ${error}`);
    assert.match(error.message, message);
    return true;
  });
}

test('indexes records, preserves the raw-byte hash, and reports IUPAC counts and GC', async () => {
  const raw = '>alpha example\r\nacgtRY\nNN\r\n>beta\nVVVV\n';
  const progress = [];
  const result = await indexFasta(blob(raw), (fraction) => progress.push(fraction));

  assert.equal(result.sha256, sha256(Buffer.from(raw, 'ascii')));
  assert.equal(result.records.length, 2);
  assert.deepEqual(result.records[0], {
    id: 'alpha',
    description: 'example',
    length: 8,
    counts: { A: 1, C: 1, G: 1, T: 1, R: 1, Y: 1, S: 0, W: 0, K: 0, M: 0, B: 0, D: 0, H: 0, V: 0, N: 2 },
    canonical: 4,
    gcPercent: 50,
    ambiguous: 4,
  });
  assert.equal(result.records[1].gcPercent, null);
  assert.equal(result.records[1].canonical, 0);
  assert.equal(result.records[1].ambiguous, 4);
  assert.equal(progress[0], 0);
  assert.equal(progress.at(-1), 1);
  assert.ok(progress.every((fraction) => fraction >= 0 && fraction <= 1));

  assert.equal(await readRange(blob(raw), result.records[0], 2, 7), 'CGTRYN');
  assert.equal(await readRange(blob(raw), result.records[0], 1, 8), 'ACGTRYNN');
});

test('accepts internal header tabs and rejects whitespace-only identifiers', async () => {
  const raw = '>id\tfirst\tsecond\nACGT\n';
  const result = await indexFasta(blob(raw));
  assert.equal(result.records[0].id, 'id');
  assert.equal(result.records[0].description, 'first\tsecond');
  await assertInvalid('> blank\nA\n', /Identifier cannot be empty/);
});

test('looks up positions across a fixed read-chunk boundary and arbitrary line wraps', async () => {
  const line = 'ACGTRYSWKMBDHVN'.repeat(273).slice(0, 4096);
  const sequence = `${line}\n`.repeat(20);
  const raw = `>wrapped\n${sequence}`;
  const result = await indexFasta(blob(raw));
  const expected = sequence.replaceAll('\n', '');
  assert.equal(result.records[0].length, expected.length);
  assert.equal(await readRange(blob(raw), result.records[0], 4090, 4105), expected.slice(4089, 4105));
  assert.equal(await readRange(blob(raw), result.records[0], 16_380, 16_420), expected.slice(16_379, 16_420));
});

test('rejects malformed, ambiguous-format, and over-limit inputs', async () => {
  await assertInvalid('', /empty/);
  await assertInvalid('ACGT\n', /before the first header/);
  await assertInvalid('>x\nACGT\n\n', /Blank lines/);
  await assertInvalid('>x\nACGZ\n', /Invalid DNA\/IUPAC symbol/);
  await assertInvalid('>x\nACGT\n>x\nTT\n', /Duplicate identifier/);
  await assertInvalid('>x\nACGT\r', /bare carriage return/);
  await assertInvalid('>x\nACGT\rX\n', /Carriage return/);
  await assertInvalid('>x\nACGT\n>empty\n', /empty sequence/);
  await assertInvalid(`>${'a'.repeat(FASTA_LIMITS.maxIdentifierBytes + 1)}\nA\n`, /Identifier exceeds/);
  await assertInvalid('>x\nA\u0080\n', /non-ASCII/);

  const unwrapped = `>unwrapped\n${'A'.repeat(FASTA_LIMITS.maxHeaderBytes * 2)}\n`;
  const unwrappedResult = await indexFasta(blob(unwrapped));
  assert.equal(unwrappedResult.records[0].length, FASTA_LIMITS.maxHeaderBytes * 2);

  const collection = Array.from({ length: 10001 }, (_, i) => '>r' + i + '\nN\n').join('');
  const opened = await indexFasta(blob(collection));
  assert.equal(opened.records.length, 10001);
  assert.equal(opened.records.at(-1).id, 'r10000');
});

test('enforces bounded range reads and 1-based coordinates', async () => {
  const raw = '>x\nACGT\n';
  const result = await indexFasta(blob(raw));
  await assert.rejects(() => readRange(blob(raw), result.records[0], 0, 1), RangeError);
  await assert.rejects(() => readRange(blob(raw), result.records[0], 1, 0), RangeError);
  await assert.rejects(() => readRange(blob(raw), result.records[0], 1, 5), RangeError);
  await assert.rejects(() => readRange(blob(raw), result.records[0], 1, FASTA_LIMITS.maxRangeBases + 1), RangeError);
});

test('indexes a reproducible 64 MiB-plus file-backed FASTA with measured time and RSS', { timeout: 120_000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'dnase-stress-'));
  const filename = join(directory, 'stress.fa');
  const targetBytes = 64 * 1024 * 1024;
  const line = Buffer.from(`${'ACGTRYSWKMBDHVN'.repeat(273).slice(0, 4096)}\n`, 'ascii');
  const block = Buffer.allocUnsafe(64 * 1024);
  for (let i = 0; i < block.length; i += 1) block[i] = line[i % line.length];
  const fd = openSync(filename, 'w');
  try {
    writeSync(fd, Buffer.from('>stress deterministic generated file\n', 'ascii'));
    let written = statSync(filename).size;
    while (written < targetBytes) {
      const remaining = targetBytes - written;
      const chunk = remaining >= block.length ? block : block.subarray(0, remaining);
      writeSync(fd, chunk);
      written += chunk.length;
    }
  } finally {
    closeSync(fd);
  }

  try {
    const fileBlob = await openAsBlob(filename);
    const before = process.memoryUsage().rss;
    const started = performance.now();
    const result = await indexFasta(fileBlob);
    const elapsedMs = performance.now() - started;
    const after = process.memoryUsage().rss;
    const size = statSync(filename).size;
    assert.ok(size >= targetBytes);
    assert.equal(result.records.length, 1);
    assert.ok(result.records[0].length > 0);
    console.log(JSON.stringify({ stressBytes: size, elapsedMs: Number(elapsedMs.toFixed(2)), rssBeforeBytes: before, rssAfterBytes: after }));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
