// Only one active and one replacement page read can be outstanding.
// Waiting is measured from the last worker response, not the size of the file.
export function workerChannel(worker, onProgress, onFailure, options = {}) {
  const { onStall = () => {}, warnMs = 30000, stopMs = 120000 } = options;
  let nextRequest = 0, closed = null, runningRange = null, queuedRange = null;
  let warning, deadline, warned = false;
  const requests = new Map();
  function monitor() {
    clearTimeout(warning);
    clearTimeout(deadline);
    if (warned) { warned = false; onStall(false); }
    if (closed || !requests.size) return;
    warning = setTimeout(() => { warned = true; onStall(true); }, warnMs);
    deadline = setTimeout(() => fail('The reader stopped responding. Retry the read when ready.'), stopMs);
  }
  function close(reason = 'Operation cancelled.') {
    if (closed) return;
    closed = new Error(reason);
    worker.terminate();
    for (const { reject } of requests.values()) reject(closed);
    queuedRange?.reject(closed);
    queuedRange = null;
    runningRange = null;
    requests.clear();
    monitor();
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
  worker.addEventListener('messageerror', () => fail('The browser could not read a worker response.'));
  worker.onmessage = ({ data }) => {
    if (closed || !data) return;
    // Very large reads can take minutes to advance by a whole percentage.
    // A completed chunk resets the watchdog without repeating an announcement.
    if (data.type === 'activity') {
      if (requests.size) monitor();
      return;
    }
    if (data.type === 'progress') {
      if (!requests.size) return;
      monitor();
      onProgress(data.percent, data.chunkBytes);
      return;
    }
    const req = requests.get(data.request);
    if (!req) return;
    requests.delete(data.request);
    if (data.type === 'error') req.reject(new Error(data.message));
    else req.resolve(data.result);
    if (runningRange === data.request) {
      runningRange = null;
      const next = queuedRange;
      queuedRange = null;
      if (next) send(next);
    }
    monitor();
  };
  function send(job) {
    const request = ++nextRequest;
    requests.set(request,job);
    if (job.type === 'range') runningRange = request;
    try {
      worker.postMessage({ ...job.payload, type:job.type, request });
      if (requests.size === 1) monitor();
    } catch (error) {
      requests.delete(request);
      if (runningRange === request) runningRange = null;
      job.reject(error);
      monitor();
    }
  }
  function call(type, payload) {
    if (closed) return Promise.reject(closed);
    return new Promise((resolve,reject) => {
      const job = {type,payload,resolve,reject};
      if (type === 'range' && runningRange !== null) {
        queuedRange?.reject(new Error('Superseded by a newer page.'));
        queuedRange = job;
      } else send(job);
    });
  }
  return { close, call, keepWaiting:monitor, get closed() { return closed !== null; } };
}
