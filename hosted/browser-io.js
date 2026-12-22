// Read one bounded window at a time. Budgets are transient and specific to this
// open file. No hardware fingerprint or durable performance log is needed.
const MIN = 64 * 1024;
const MAX = 1024 * 1024;

export function adaptiveSource(source, {signal, onBudget, onActivity, now = () => performance.now()} = {}) {
  if (!source || !Number.isSafeInteger(source.size) || source.size < 0 || typeof source.slice !== 'function') {
    throw new TypeError('Choose a readable local file.');
  }
  let chunkBytes = typeof globalThis.scheduler?.yield === 'function' ? 256 * 1024 : 128 * 1024;
  let quick = 0;
  let lastActivity;
  const abort = () => {
    if (signal?.aborted) throw new DOMException('Read cancelled.', 'AbortError');
  };
  async function read(start, end) {
    abort();
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 ||
        end < start || end > source.size || end - start > MAX) {
      throw new RangeError('Choose a valid read window of at most 1 MiB.');
    }
    if (start === end) return new ArrayBuffer(0);
    let output;
    for (let offset = start; offset < end;) {
      abort();
      const limit = chunkBytes;
      const size = Math.min(limit, end - offset);
      const before = now();
      lastActivity ??= before;
      const part = await source.slice(offset, offset + size).arrayBuffer();
      abort();
      if (!(part instanceof ArrayBuffer) || part.byteLength !== size) {
        throw new Error('The file changed or could not be read completely. Select it again.');
      }
      const finished = now();
      const elapsed = finished - before;
      // Only verified reads keep the worker alive. A stalled read must still time out.
      if (onActivity && finished - lastActivity >= 10000) {
        lastActivity = finished;
        onActivity();
      }
      // Ignore tiny tail reads when increasing the budget. A slow read always
      // reduces pressure, even if the underlying file is nearly exhausted.
      if (elapsed > 35) { chunkBytes = Math.max(MIN, limit / 2); quick = 0; }
      else if (size === limit && elapsed >= 0 && elapsed < 9) {
        if (++quick === 4) { chunkBytes = Math.min(MAX, limit * 2); quick = 0; }
      } else quick = 0;
      if (chunkBytes !== limit) onBudget?.(chunkBytes);
      abort();
      if (size === end - start) return part;
      output ??= new Uint8Array(end - start);
      output.set(new Uint8Array(part), offset - start);
      offset += size;
    }
    return output.buffer;
  }
  return Object.freeze({
    size: source.size,
    get chunkBytes() { return chunkBytes; },
    slice(start = 0, end = source.size) { return {arrayBuffer: () => read(start, end)}; },
    arrayBuffer: () => read(0, source.size),
  });
}
