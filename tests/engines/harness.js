// Test-only page script for harness.html: runs cases from cases.json through /engine-runner.js the
// way a DNAse page would (a dedicated worker, visitor files passed as File objects) and hands the
// results to Playwright. Never shipped with the website.
import {dependencyOrder, resolveInput} from './cases.mjs';

const status = document.getElementById('status');
const fixtures = new Map();
const outputs = new Map();
let worker = null;
let nextId = 1;

function startWorker() {
  worker?.terminate();
  worker = new Worker('/engine-runner.js');
  return worker;
}

async function fixture(name) {
  if (!fixtures.has(name)) {
    const response = await fetch(`./fixtures/${encodeURIComponent(name)}`);
    if (!response.ok) throw new Error(`Fixture ${name}: HTTP ${response.status}`);
    fixtures.set(name, new File([await response.blob()], name, {type: 'application/octet-stream'}));
  }
  return fixtures.get(name);
}

async function base64(blob) {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let text = '';
  for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(text);
}

function call(request) {
  return new Promise((resolve, reject) => {
    const stages = [];
    const onMessage = event => {
      const message = event.data;
      if (!message || message.id !== request.id) return;
      if (message.type === 'progress') { stages.push(message.stage); return; }
      cleanup();
      resolve({...message, stages});
    };
    const onError = event => {
      cleanup();
      reject(new Error(`Worker error: ${event.message || 'unknown'} ${event.filename || ''}:${event.lineno || ''}`));
    };
    const cleanup = () => {
      worker.removeEventListener('message', onMessage);
      worker.removeEventListener('error', onError);
    };
    worker.addEventListener('message', onMessage);
    worker.addEventListener('error', onError);
    worker.postMessage(request);
  });
}

async function runCase(spec, {simd} = {}) {
  if (!worker) startWorker();
  const inputs = [];
  for (const item of spec.inputs || []) {
    inputs.push(await resolveInput(item, {fixture, output: (from, which) => {
      const prior = outputs.get(from);
      if (!prior) throw new Error(`${spec.id} needs ${from}, which has not run`);
      return which === null ? prior.stdout : prior.files.get(which);
    }}));
  }
  const request = {
    id: nextId++, tool: spec.tool, version: spec.version, program: spec.program, args: spec.args,
    inputs, limits: spec.limits, simd: spec.simd ?? simd,
  };
  const started = performance.now();
  const result = await call(request);
  const wall = performance.now() - started;
  if (result.type === 'done') {
    outputs.set(spec.id, {stdout: result.stdoutBlob, files: new Map(result.files.map(f => [f.name, f.blob]))});
  }
  return {
    id: spec.id, type: result.type, code: result.code ?? null, error: result.error ?? null,
    program: result.program, exitCode: result.exitCode, stderr: result.stderr,
    stdout: await base64(result.stdoutBlob), truncated: result.truncated,
    files: await Promise.all((result.files || []).map(async f => ({name: f.name, bytes: f.bytes, data: await base64(f.blob)}))),
    omittedFiles: result.omittedFiles || [], outOfMemory: result.outOfMemory ?? false,
    stages: result.stages, ms: result.ms, loadMs: result.loadMs ?? null, runMs: result.runMs ?? null, wallMs: wall,
  };
}

// Run a request that is not a case (protocol checks from run-web.py).
async function raw(request) {
  if (!worker) startWorker();
  const result = await call({...request, id: nextId++});
  return {type: result.type, code: result.code ?? null, error: result.error ?? null, exitCode: result.exitCode ?? null,
    stdout: result.stdout ?? '', stderr: result.stderr ?? '', files: (result.files || []).map(f => f.name)};
}

// Cancel by terminating the worker part-way through a run, then show a fresh worker still works.
async function cancelAndRecover(spec) {
  startWorker();
  const inputs = [];
  for (const item of spec.inputs || []) inputs.push(await resolveInput(item, {fixture, output: () => null}));
  const request = {id: nextId++, tool: spec.tool, version: spec.version, program: spec.program, args: spec.args, inputs};
  const pending = call(request).then(() => 'finished', () => 'failed');
  await new Promise(resolve => setTimeout(resolve, 5));
  worker.terminate();
  const outcome = await Promise.race([pending, new Promise(resolve => setTimeout(() => resolve('cancelled'), 1500))]);
  startWorker();
  return outcome;
}

window.dnaseHarness = {runCase, raw, cancelAndRecover, restart: () => { startWorker(); outputs.clear(); }, dependencyOrder};
status.textContent = 'ready';
