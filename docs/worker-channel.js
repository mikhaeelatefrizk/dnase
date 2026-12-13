// A terminated Worker silently drops postMessage calls. Keep its terminal
// error so both outstanding and future requests settle, even after an idle crash.
export function workerChannel(worker, onProgress, onFailure) {
  let nextRequest = 0;
  let closed = null;
  const requests = new Map();

  function close(reason = 'Operation cancelled.') {
    if (closed) return;
    closed = new Error(reason);
    worker.terminate();
    for (const { reject } of requests.values()) reject(closed);
    requests.clear();
  }

  function fail(reason) {
    if (closed) return;
    close(reason);
    onFailure(closed);
  }

  worker.onerror = event => {
    event.preventDefault();
    fail('The local file reader stopped.');
  };
  // Some browsers expose this event without an onmessageerror property.
  worker.addEventListener('messageerror', () => fail('The browser could not read a worker response.'));
  worker.onmessage = ({ data }) => {
    if (closed) return;
    if (data.type === 'progress') { onProgress(data.percent); return; }
    const req = requests.get(data.request);
    if (!req) return;
    requests.delete(data.request);
    if (data.type === 'error') req.reject(new Error(data.message));
    else req.resolve(data.result);
  };

  function call(type, payload) {
    if (closed) return Promise.reject(closed);
    return new Promise((resolve, reject) => {
      const request = ++nextRequest;
      requests.set(request, { resolve, reject });
      try {
        worker.postMessage({ ...payload, type, request });
      } catch (error) {
        requests.delete(request);
        reject(error);
      }
    });
  }

  return { close, call, get closed() { return closed !== null; } };
}
