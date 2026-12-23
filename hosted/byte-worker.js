import { sha256 } from './core/vendor/sha256.js';

// Process one file at a time. Tag both directions so a late pause, progress
// update or result can never be applied to the next file in the same run.
let id;
const CHUNK = 2 * 1024 * 1024;
const PROGRESS_MS = 100;
let phase = 'idle';
let bytes = 0;
let total = 0;
let wake;

function send(type, extra = {}) {
  self.postMessage({ id, type, bytes, total, ...extra });
}

function release() {
  const resolve = wake;
  wake = undefined;
  resolve?.();
}

function finish(type, extra) {
  if (phase === 'finished') return;
  phase = 'finished';
  release();
  send(type, extra);
  if (id === undefined || type === 'cancelled') self.close();
  else phase = 'idle';
}

async function verify(file) {
  let hash;
  try {
    hash = sha256.create();
    if (total > 0) send('progress');
    let reported = performance.now();
    do {
      // Offset arithmetic stays within the safe integer range, even on the last slice.
      const count = Math.min(CHUNK, total - bytes);
      // Even an empty selection must be readable. A zero-width slice can be
      // an unrelated empty Blob, so ask the original File for its zero bytes.
      const block = await (count ? file.slice(bytes, bytes + count) : file).arrayBuffer();
      // A pause can arrive during the asynchronous read. Hold at most this one block.
      while (phase === 'paused') await new Promise(resolve => { wake = resolve; });
      if (phase === 'finished') return;
      if (block.byteLength !== count) throw new Error('Incomplete read');
      hash.update(new Uint8Array(block));
      bytes += count;
      const now = performance.now();
      if (bytes < total && now - reported >= PROGRESS_MS) {
        send('progress');
        reported = now;
      }
    } while (bytes < total);
    const digest = Array.from(hash.digest(), b => b.toString(16).padStart(2, '0')).join('');
    finish('done', { digest });
  } catch (error) {
    // A File is a snapshot. Browsers refuse to read it once the file on disk has
    // changed, moved or been deleted, so reading the same File again cannot succeed.
    const reason = error?.name === 'NotFoundError' ? 'missing' : error?.name === 'NotReadableError' ? 'changed' : 'failed';
    finish('error', { reason, message: 'Could not read the entire file. Select it again.' });
  } finally {
    hash?.destroy();
  }
}

self.onmessage = ({ data }) => {
  if (phase === 'finished') return;
  if (data?.type !== 'start' && (phase === 'idle' || data?.id !== id)) return;
  switch (data?.type) {
    case 'start': {
      if (phase !== 'idle') return;
      id = data.id;
      bytes = total = 0;
      const file = data.file;
      if (!(file instanceof File) || !Number.isSafeInteger(file.size) || file.size < 0) {
        finish('error', { message: 'Choose a readable file and try again.' });
        return;
      }
      total = file.size;
      phase = 'running';
      void verify(file);
      break;
    }
    case 'pause':
      if (phase !== 'running') return;
      phase = 'paused';
      send('paused');
      break;
    case 'resume':
      if (phase !== 'paused') return;
      phase = 'running';
      send('resumed');
      release();
      break;
    case 'cancel':
      finish('cancelled');
      break;
  }
};
