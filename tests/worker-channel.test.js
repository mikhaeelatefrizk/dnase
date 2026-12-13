import test from 'node:test';
import assert from 'node:assert/strict';
import { workerChannel } from '../docs/worker-channel.js';

function setup() {
  const messages = [], progress = [], errors = [];
  let stops = 0;
  const worker = Object.assign(new EventTarget(), {
    postMessage: data => messages.push(data),
    terminate: () => ++stops,
  });
  const reader = workerChannel(worker, value => progress.push(value), error => errors.push(error));
  return { worker, reader, messages, progress, errors, stops: () => stops };
}

test('a worker crash settles outstanding and later requests and ignores late progress', { timeout: 1000 }, async () => {
  const { worker, reader, messages, progress, errors, stops } = setup();
  const pending = [reader.call('first'), reader.call('second')];
  worker.onmessage({ data: { type: 'progress', percent: 30 } });
  worker.onerror({ preventDefault() {} });
  worker.onmessage({ data: { type: 'progress', percent: 90 } });
  worker.dispatchEvent(new Event('messageerror'));
  reader.close();
  await Promise.all([...pending, reader.call('later')].map(promise => assert.rejects(promise, /stopped/)));
  assert.equal(reader.closed, true);
  assert.equal(messages.length, 2);
  assert.equal(stops(), 1);
  assert.equal(errors.length, 1);
  assert.deepEqual(progress, [30]);
});

test('an idle response error closes the reader while cancellation is quiet', { timeout: 1000 }, async () => {
  const idle = setup(), cancelled = setup();
  idle.worker.dispatchEvent(new Event('messageerror'));
  await assert.rejects(idle.reader.call('later'), /worker response/);
  assert.equal(idle.errors.length, 1);
  const pending = cancelled.reader.call('open');
  cancelled.reader.close();
  await assert.rejects(pending, /cancelled/);
  await assert.rejects(cancelled.reader.call('later'), /cancelled/);
  assert.equal(cancelled.errors.length, 0);
});

test('a per-request failure leaves the channel usable', { timeout: 1000 }, async () => {
  const { worker, reader, messages, errors } = setup();
  const post = worker.postMessage;
  worker.postMessage = () => { throw new Error('Could not copy'); };
  await assert.rejects(reader.call('open'), /Could not copy/);
  worker.postMessage = post;
  const first = reader.call('read'), second = reader.call('read');
  worker.onmessage({ data: { request: messages[1].request, type: 'ready', result: 'ok' } });
  worker.onmessage({ data: { request: messages[0].request, type: 'error', message: 'Read failed' } });
  await assert.rejects(first, /Read failed/);
  assert.equal(await second, 'ok');
  assert.equal(reader.closed, false);
  assert.deepEqual(errors, []);
  reader.close();
});
