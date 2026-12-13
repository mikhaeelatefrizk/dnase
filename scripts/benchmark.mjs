import { openAsBlob, closeSync, openSync, statSync, writeSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { indexFasta } from '../docs/core/fasta.js';

const targetBytes = Number(process.env.DNASE_BENCHMARK_BYTES ?? 64 * 1024 * 1024);
if (!Number.isSafeInteger(targetBytes) || targetBytes < 64 * 1024 * 1024) {
  throw new Error('DNASE_BENCHMARK_BYTES must be a safe integer of at least 67108864');
}

const directory = await mkdtemp(join(tmpdir(), 'dnase-benchmark-'));
const filename = join(directory, 'stress.fa');
const line = Buffer.from(`${'ACGTRYSWKMBDHVN'.repeat(273).slice(0, 4096)}\n`, 'ascii');
const block = Buffer.allocUnsafe(64 * 1024);
for (let i = 0; i < block.length; i += 1) block[i] = line[i % line.length];

try {
  const fd = openSync(filename, 'w');
  try {
    writeSync(fd, Buffer.from('>benchmark deterministic generated file\n', 'ascii'));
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

  const size = statSync(filename).size;
  const input = await openAsBlob(filename);
  const rssBeforeBytes = process.memoryUsage().rss;
  const started = performance.now();
  const result = await indexFasta(input);
  const elapsedMs = performance.now() - started;
  const rssAfterBytes = process.memoryUsage().rss;
  const output = {
    bytes: size,
    records: result.records.length,
    sequenceBases: result.records.reduce((sum, record) => sum + record.length, 0),
    sha256: result.sha256,
    elapsedMs: Number(elapsedMs.toFixed(2)),
    rssBeforeBytes,
    rssAfterBytes,
    rssDeltaBytes: rssAfterBytes - rssBeforeBytes,
    throughputMiBPerSecond: Number((size / 2 ** 20 / (elapsedMs / 1000)).toFixed(2)),
  };
  console.log(JSON.stringify(output, null, 2));
} finally {
  await rm(directory, { recursive: true, force: true });
}
