import { sha256 } from './core/vendor/sha256.js';

// One File per worker. Only an offset and the final digest cross back to the page.
const CHUNK = 2 * 1024 * 1024;
const PROGRESS_MS = 100;
let phase = 'idle';
let bytes = 0;
let total = 0;
let wake;

function send(type, extra = {}) {
  self.postMessage({ type, bytes, total, ...extra });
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
  self.close();
}

async function verify(file) {
  let hash;
  try {
    hash = sha256.create();
    send('progress');
    let reported = performance.now();
    while (bytes < total) {
      // Offset arithmetic stays within the safe integer range, even on the last slice.
      const count = Math.min(CHUNK, total - bytes);
      const block = await file.slice(bytes, bytes + count).arrayBuffer();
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
    }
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
  switch (data?.type) {
    case 'start': {
      if (phase !== 'idle') return;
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
