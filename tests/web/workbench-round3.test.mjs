// Release 12, round 3: engine tests for the findings of the safety and science reviews that concern
// the workbench. The centre is a file that changes on disk after it was opened while the browser keeps
// serving it (Firefox): same size, still readable, other bytes. No such byte may be shown, counted,
// searched or exported. Every test here fails on the round 2 code. No network, no DOM.
// The page tests of the same fixes are at the end of workbench-fixes.test.mjs.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { distURL, dataURL, siteText } from './site.mjs';

const dist = distURL;
const F = await import(new URL('core/fasta.js', dist));
const W = await import(new URL('core/workspace.js', dist));
const read = siteText;
const encoder = new TextEncoder();
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const MIB = 1024 * 1024;

// A File as Firefox serves it: the size never changes and every read succeeds, but a read returns
// whatever the bytes are at that moment.
function liveFile(text) {
  const bytes = typeof text === 'string' ? encoder.encode(text) : text;
  const file = {
    name: 'live.fasta', size: bytes.length, bytes, reads: 0, broken: false,
    slice(start = 0, end = bytes.length) {
      return { arrayBuffer: async () => {
        file.reads += 1;
        if (file.broken) throw new Error('NotReadableError');
        return bytes.slice(start, end).buffer;
      } };
    },
    arrayBuffer: async () => bytes.slice().buffer,
    // Overwrite one base with another valid base. The size and the line structure stay as they were.
    flip(at) { bytes[at] = bytes[at] === 0x41 ? 0x43 : 0x41; },
  };
  return file;
}
// 3.2 MiB in two records, 60 bases to a line, so the file spans four 1 MiB blocks.
const LINE = 'ACGTTGCAAC'.repeat(6) + '\n';
const HEADER = '>one first record\n'.length;
const TEXT = '>one first record\n' + LINE.repeat(40000) + '>two\n' + LINE.repeat(15000);
const ONE = LINE.slice(0, 60).repeat(40000), TWO = LINE.slice(0, 60).repeat(15000);
// Byte offset of a 1-based base of record "one": 61 bytes for every 60 bases, after the header line.
const offsetOf = position => HEADER + Math.floor((position - 1) / 60) * 61 + (position - 1) % 60;
const DIFFERS = /The file content differs from the indexed file\. Open the file again\.$/;

test('HIGH read paths: a same-size change in the middle of a file is refused by every read that touches it', async () => {
  const file = liveFile(TEXT);
  const { records: [one, two] } = await F.indexFasta(file);
  assert.equal(Math.ceil(file.size / MIB), 4);
  assert.equal(await F.readRange(file, one, 1_500_001, 1_500_240), ONE.slice(1_500_000, 1_500_240));

  // Position 1,500,107 is far from both ends of the file and is not a checkpoint (those are at 1 + k × 4,096).
  const position = 1_500_107;
  assert.notEqual((position - 1) % 4096, 0);
  file.flip(offsetOf(position));
  assert.equal(file.size, TEXT.length, 'the size is unchanged');
  await assert.rejects(F.readRange(file, one, 1_500_001, 1_500_240), DIFFERS, 'the page that holds the changed base');
  await assert.rejects(F.readRange(file, one, 1_499_000, 1_499_010), DIFFERS, 'another page in the same block: nothing from a failed block is shown');
  await assert.rejects(F.intervalText(file, one, 1_400_000, 1_600_000), DIFFERS, 'copy, show, FASTA and translate');
  await assert.rejects(F.intervalCounts(file, one, 1, one.length), DIFFERS, 'count bases and GC');
  await assert.rejects(F.searchRecord(file, one, 'GAATTC'), DIFFERS, 'find');
  // Stated in format.md: a block that was not changed still reads, and reads correctly.
  assert.equal(await F.readRange(file, one, 1, 240), ONE.slice(0, 240));
  assert.equal(await F.readRange(file, two, 1, 60), TWO.slice(0, 60));
  assert.equal(F.sourceChanged('The file content differs from the indexed file. Open the file again.'), true);
  assert.equal(F.sourceChanged('The file size differs from the indexed file. Open the file again.'), true);
  assert.equal(F.sourceChanged('Search cancelled.'), false);
});

test('HIGH read paths: the worker session reports a changed block for range, interval and search', async () => {
  const file = liveFile(TEXT);
  const replies = [];
  const session = F.fastaSession(message => { if (message.type !== 'progress') replies.push(message); });
  await session({ type: 'open', request: 1, source: file });
  assert.equal(replies.at(-1).type, 'ready');
  await session({ type: 'range', request: 2, recordIndex: 0, start: 700_001, end: 700_240 });
  assert.equal(replies.at(-1).result, ONE.slice(700_000, 700_240));
  file.flip(offsetOf(700_050));
  await session({ type: 'range', request: 3, recordIndex: 0, start: 700_001, end: 700_240 });
  await session({ type: 'interval', request: 4, recordIndex: 0, start: 1, end: 2_400_000, mode: 'counts' });
  await session({ type: 'interval', request: 5, recordIndex: 0, start: 699_000, end: 701_000, mode: 'text' });
  await session({ type: 'search', request: 6, recordIndex: 0, motif: 'ACGT' });
  assert.deepEqual(replies.slice(-4).map(reply => reply.request), [3, 4, 5, 6]);
  for (const reply of replies.slice(-4)) {
    assert.equal(reply.type, 'error', 'request ' + reply.request);
    assert.equal(F.sourceChanged(reply.message), true, reply.message);
  }
});

test('HIGH read paths: a change to a byte that is not a base is found too', async () => {
  const file = liveFile(TEXT);
  const { records: [one] } = await F.indexFasta(file);
  // The line feed after base 1,200,060 becomes a space. Every base is as before, but the bytes are not.
  const newline = offsetOf(1_200_060) + 1;
  assert.equal(file.bytes[newline], 0x0a);
  file.bytes[newline] = 0x20;
  await assert.rejects(F.readRange(file, one, 1_200_001, 1_200_050), DIFFERS);
});

test('HIGH export: the check passes on the opened bytes, and the workspace holds the bytes that were hashed', async () => {
  const file = liveFile(TEXT);
  const index = await F.indexFasta(file);
  const original = file.bytes.slice();
  const check = await F.sourceSnapshot(file, { sha256: index.sha256, size: file.size, keepBytes: 256 * MIB });
  assert.equal(check.match, true);
  assert.equal(check.sha256, sha(original));
  assert.equal(check.bytes, original.length);
  // The file changes right after the check. The copy was taken while hashing, so the export does not see it.
  file.flip(offsetOf(900_000));
  const annotations = [{ id: 'n1', recordId: 'one', start: 5, end: 20, label: 'kept' }];
  const packed = W.packCheckedWorkspace(file, check, { filename: 'live.fasta', sha256: index.sha256, annotations });
  const unpacked = await W.unpackWorkspace(packed);
  const embedded = new Uint8Array(await unpacked.sourceBlob.arrayBuffer());
  assert.equal(sha(embedded), index.sha256, 'the embedded bytes hash to the recorded SHA-256');
  assert.equal(Buffer.from(embedded).equals(Buffer.from(original)), true);
  // And it opens again through the independent index, as the page does.
  const again = await F.indexFasta(unpacked.sourceBlob);
  assert.equal(W.validateRestore(unpacked, again).items.length, 1);
});

test('HIGH export: a file whose bytes changed while its size and readability stayed the same is never packed', async () => {
  for (const keepBytes of [256 * MIB, 0]) {
    const file = liveFile(TEXT);
    const index = await F.indexFasta(file);
    file.flip(offsetOf(1_234_567));
    const reads = file.reads;
    const check = await F.sourceSnapshot(file, { sha256: index.sha256, size: file.size, keepBytes });
    assert.equal(check.match, false);
    assert.equal(check.reason, 'changed');
    assert.equal(check.copy, null, 'no copy of changed bytes is handed out');
    assert.equal(check.sha256, sha(file.bytes), 'the SHA-256 of what was read is reported');
    assert.notEqual(check.sha256, index.sha256);
    assert.equal(file.reads - reads, 4, 'the whole file was read again, a block at a time');
    const options = { filename: 'live.fasta', sha256: index.sha256, annotations: [] };
    assert.throws(() => W.packCheckedWorkspace(file, check, options), /not checked against its SHA-256, or the check failed\. No workspace was written\./);
  }
});

test('HIGH export: a change during the check cannot produce a workspace with other bytes', async () => {
  // Changed behind the reader: the block was already hashed and copied, so the copy is the opened file.
  const behind = liveFile(TEXT);
  const index = await F.indexFasta(behind);
  let blocks = 0;
  const passed = await F.sourceSnapshot(behind, { sha256: index.sha256, size: behind.size, keepBytes: 256 * MIB,
    onProgress: () => { blocks += 1; if (blocks === 2) behind.flip(offsetOf(100)); } });
  assert.equal(passed.match, true);
  assert.equal(sha(new Uint8Array(await passed.copy.arrayBuffer())), index.sha256);
  assert.notEqual(sha(behind.bytes), index.sha256, 'the file itself is different by now');
  const packed = W.packCheckedWorkspace(behind, passed, { filename: 'live.fasta', sha256: index.sha256, annotations: [] });
  assert.equal(sha(new Uint8Array(await (await W.unpackWorkspace(packed)).sourceBlob.arrayBuffer())), index.sha256);

  // Changed ahead of the reader: the check sees it.
  const ahead = liveFile(TEXT);
  blocks = 0;
  const failed = await F.sourceSnapshot(ahead, { sha256: index.sha256, size: ahead.size, keepBytes: 256 * MIB,
    onProgress: () => { blocks += 1; if (blocks === 1) ahead.flip(offsetOf(2_000_000)); } });
  assert.equal(failed.match, false);
  assert.equal(failed.copy, null);
});

test('HIGH export: an unreadable file, another size, cancelling and progress', async () => {
  const file = liveFile(TEXT);
  const index = await F.indexFasta(file);
  const expected = { sha256: index.sha256, size: file.size };
  const seen = [];
  const fine = await F.sourceSnapshot(file, { ...expected, onProgress: fraction => { seen.push(fraction); } });
  assert.equal(fine.match, true);
  assert.equal(fine.copy, null, 'nothing is kept unless keepBytes covers the file');
  assert.equal(seen.length, 4);
  assert.equal(seen.at(-1), 1);
  // The workspace then refers to the file itself. A real Blob here, as only a Blob can be a part of a Blob.
  const blob = new Blob([TEXT]);
  const direct = await F.sourceSnapshot(blob, expected);
  const packed = W.packCheckedWorkspace(blob, direct, { filename: 'live.fasta', sha256: index.sha256, annotations: [] });
  assert.equal(sha(new Uint8Array(await (await W.unpackWorkspace(packed)).sourceBlob.arrayBuffer())), index.sha256);

  file.broken = true;
  assert.deepEqual(await F.sourceSnapshot(file, expected), { match: false, sha256: null, bytes: file.size, copy: null, reason: 'unreadable' });
  file.broken = false;
  assert.equal((await F.sourceSnapshot(file, { ...expected, size: file.size - 1 })).reason, 'changed');
  assert.equal((await F.sourceSnapshot(liveFile(TEXT.slice(0, -61)), expected)).reason, 'changed');
  let calls = 0;
  await assert.rejects(F.sourceSnapshot(file, { ...expected, stopped: () => ++calls > 2 }), /Cancelled\./);
  await assert.rejects(F.sourceSnapshot(file, { sha256: 'nope', size: file.size }), /sha256 must be/);

  // Through the worker session: progress is tagged "export", stop ends the run, and no index is needed.
  const replies = [];
  const session = F.fastaSession(message => replies.push(message));
  await session({ type: 'snapshot', request: 7, source: file, ...expected, keepBytes: 256 * MIB });
  assert.deepEqual(replies.filter(r => r.type === 'progress').map(r => r.chunkBytes), ['export', 'export', 'export', 'export']);
  const done = replies.at(-1);
  assert.equal(done.type, 'snapshot');
  assert.equal(done.result.match, true);
  assert.equal(done.result.copy.size, file.size);
  const running = session({ type: 'snapshot', request: 8, source: file, ...expected, keepBytes: 0 });
  await session({ type: 'stop', request: 9, what: 'snapshot' });
  await running;
  assert.deepEqual(replies.find(r => r.request === 8), { type: 'error', request: 8, message: 'Cancelled.' });
});

test('HIGH: the session behaves the same behind the adaptive reader that worker.js puts around the file', async () => {
  // worker.js is fastaSession(post, adaptiveSource). That reader allows windows of at most 1 MiB.
  assert.match(read('worker.js'), /fastaSession\(message => self\.postMessage\(message\), adaptiveSource\)/);
  const { adaptiveSource } = await import(new URL('browser-io.js', dist));
  const file = liveFile(TEXT);
  const replies = [];
  const session = F.fastaSession(message => { if (message.type !== 'progress') replies.push(message); }, adaptiveSource);
  await session({ type: 'open', request: 1, source: file });
  const sha256 = replies.at(-1).result.sha256;
  assert.equal(sha256, sha(file.bytes));
  await session({ type: 'range', request: 2, recordIndex: 0, start: 1_048_000, end: 1_048_240 });
  assert.equal(replies.at(-1).result, ONE.slice(1_047_999, 1_048_240));
  await session({ type: 'snapshot', request: 3, source: file, sha256, size: file.size, keepBytes: 256 * MIB });
  assert.equal(replies.at(-1).result.match, true);
  assert.equal(sha(new Uint8Array(await replies.at(-1).result.copy.arrayBuffer())), sha256);
  file.flip(offsetOf(1_048_100));
  await session({ type: 'range', request: 4, recordIndex: 0, start: 1_048_000, end: 1_048_240 });
  assert.equal(F.sourceChanged(replies.at(-1).message), true);
  await session({ type: 'snapshot', request: 5, source: file, sha256, size: file.size, keepBytes: 256 * MIB });
  assert.deepEqual([replies.at(-1).result.match, replies.at(-1).result.reason, replies.at(-1).result.copy], [false, 'changed', null]);
});

test('HIGH export: packCheckedWorkspace refuses everything but a matching check of the same file', async () => {
  const file = liveFile('>a\nACGTACGT\n');
  const index = await F.indexFasta(file);
  const options = { filename: 'a.fasta', sha256: index.sha256, annotations: [] };
  const good = await F.sourceSnapshot(file, { sha256: index.sha256, size: file.size, keepBytes: MIB });
  const refused = /No workspace was written/;
  assert.equal(W.packCheckedWorkspace(file, good, options).size > file.size, true);
  for (const check of [undefined, null, {}, { ...good, match: false }, { ...good, match: 'true' }, { ...good, sha256: 'a'.repeat(64) },
    { ...good, sha256: undefined }, { ...good, bytes: file.size + 1 }, { ...good, copy: new Blob(['short']) }]) {
    assert.throws(() => W.packCheckedWorkspace(file, check, options), refused);
  }
  assert.throws(() => W.packCheckedWorkspace(file, good, { ...options, sha256: 'b'.repeat(64) }), refused);
  // The page has no other way to write a workspace.
  const app = read('app.js');
  assert.equal(/\bpackWorkspace\b/.test(app), false, 'app.js does not call packWorkspace');
  assert.match(app, /packCheckedWorkspace\(a\.source, check,/);
  assert.match(app, /reader\.call\('snapshot', \{ source: a\.source, sha256: a\.index\.sha256, size: a\.source\.size, keepBytes \}\)/);
});

test('format.md states what is detected and when, without the old gap', () => {
  const notes = read('core/format.md');
  assert.match(notes, /Others, Firefox among them, keep reading and return the new bytes\. The engine therefore does not rely on the browser\./);
  assert.match(notes, /When a change is noticed: at the next read that touches a changed block\. A change in a block that is not read again is not noticed by these reads\./);
  assert.match(notes, /A file of up to 256 MiB: the check keeps the bytes it hashed, and the workspace is built from that copy\./);
  assert.match(notes, /What this does not catch: a change made after the second check has passed the changed place and before the browser has copied it\./);
  assert.equal(F.FASTA_LIMITS.snapshotBytes, 256 * MIB);
  assert.equal(/first 4,096 and last 4,096 bytes/.test(notes), false);
});

// ------------------------------------------------------------------ low findings --
const records = [{ id: 'chr1', length: 5000 }, { id: 'chr2', length: 50 }];
const counter = () => { let n = 0; const next = () => 'id-' + (n += 1); next.count = () => n; return next; };

test('LOW labels: characters that draw nothing do not make a label, and typed labels lose their outer spaces', () => {
  for (const blank of ['\u{1D159}', '\uFFFC', '\u0300', '\u0300\u0301', ' \u{1D159}\uFFFC ', '\u200B\u0301']) {
    assert.equal(W.hasVisibleText(blank), false, JSON.stringify(blank));
    assert.throws(() => new W.History([], records).add({ id: 'x', recordId: 'chr1', start: 1, end: 2, label: blank }), /visible text|non-empty/);
  }
  for (const fine of ['e\u0301', 'é', 'a', '.', '\u0915\u093E', '\u0600', '😀']) assert.equal(W.hasVisibleText(fine), true, JSON.stringify(fine));
  const history = new W.History([], records);
  assert.equal(history.add({ id: 'a', recordId: 'chr1', start: 1, end: 2, label: '  lead and trail \t' }).label, 'lead and trail');
  assert.equal(history.rename('a', ' renamed ').label, 'renamed');
  assert.equal(history.items[0].label, 'renamed');
  // A stored label is kept as it is, so that an older workspace still opens unchanged.
  assert.equal(new W.History([{ id: 'old', recordId: 'chr1', start: 1, end: 2, label: ' old ' }], records).items[0].label, ' old ');
});

test('LOW BED labels: the labels BED cannot carry are named, and the rest round-trip exactly', () => {
  const items = [
    { id: '1', recordId: 'chr1', start: 1, end: 10, label: '.' },
    { id: '2', recordId: 'chr1', start: 2, end: 10, label: ' lead' },
    { id: '3', recordId: 'chr1', start: 3, end: 10, label: 'trail ' },
    { id: '4', recordId: 'chr1', start: 4, end: 10, label: 'two words', strand: '-' },
    { id: '5', recordId: 'chr1', start: 5, end: 10, label: '..' },
    { id: '6', recordId: 'chr1', start: 6, end: 10, label: 'a.b' },
  ];
  const withoutId = list => list.map(({ id, ...rest }) => ({ ...rest }));
  assert.deepEqual(W.bedInexact(items).map(a => a.id), ['1', '2', '3']);
  const exact = items.slice(3);
  const back = W.parseFeatures(W.toBed(exact), { format: 'bed', records, newId: counter() });
  assert.deepEqual(withoutId(back.annotations), withoutId(exact));
  // What happens to the other three, which is what the export message says.
  const lossy = W.parseFeatures(W.toBed(items.slice(0, 3)), { format: 'bed', records, newId: counter() });
  assert.deepEqual(lossy.annotations.map(a => a.label), ['BED line 1', 'lead', 'trail']);
  // GFF3 keeps all six as they are.
  const gff = W.parseFeatures(W.toGff3(items, records), { format: 'gff3', records, newId: counter() });
  assert.deepEqual(gff.annotations.map(a => a.label), items.map(a => a.label));
  const app = read('app.js');
  assert.match(app, /BED cannot carry \$\{fmt\(inexact\.length\)\} label/);
  assert.match(app, /Export GFF3 to keep every label as it is\./);
});

test('metadata import counts every unusable row in exactly 8 MiB and keeps UI turns short', async () => {
  const junk = 'x\n'.repeat(4 * MIB);
  const newId = counter();
  const options = { format: 'bed', records:[{id:'item',length:1}], newId };
  const began = performance.now();
  let last = began, longest = 0, ticks = 0;
  const tick = () => {
    const now = performance.now();
    longest = Math.max(longest, now - last);
    last = now;
    ticks++;
  };
  const timer = setInterval(tick, 2);
  let parsed;
  try {
    parsed = await W.parseFeaturesAsync(junk, options);
  } finally {
    clearInterval(timer);
  }
  assert.ok(ticks >= 3, 'interruptible throughout the import');
  tick();
  // Allow scheduler contention on CI while catching a long blocking scan.
  assert.ok(longest < 500, 'longest gap between UI turns: ' + Math.round(longest) + ' ms');
  assert.ok(last - began < 12000, 'reading the full input took ' + Math.round(last - began) + ' ms');
  assert.equal(W.MAX_SKIPPED_LINES, 10_000);
  assert.equal(parsed.skipped.length, 10_000);
  assert.equal(parsed.skipped.at(-1).line, 10_000);
  assert.equal(parsed.stopped, null);
  assert.equal(parsed.features, 4 * MIB);
  assert.equal(parsed.skippedCount, parsed.features);
  assert.equal(parsed.annotations.length, 0);
  assert.equal(newId.count(), 0);
  await assert.rejects(W.parseFeaturesAsync(junk+'x', options), /at most 8 MiB/);
});

test('metadata import retains later labels after 10,000 duplicate rows, in both entry points', async () => {
  const records = Array.from({length:10001}, (_,i)=>({id:'item'+(i+1),length:1}));
  const existing = [{id:'old',recordId:'item1',start:1,end:1,label:'existing'}];
  const text = '\uFEFF# comment\r\n' + 'item1\t0\t1\texisting\r'.repeat(10002) +
    '\n# comment\nitem10001\t0\t1\tfinal\n';
  const syncId = counter(), asyncId = counter();
  const options = {format:'bed',records,existing};
  const sync = W.parseFeatures(text, {...options,newId:syncId});
  const asyncResult = await W.parseFeaturesAsync(text, {...options,newId:asyncId});
  assert.deepEqual(asyncResult, sync);
  assert.equal(sync.features,10003);
  assert.equal(sync.skippedCount,10002);
  assert.equal(sync.skipped.length,10000);
  assert.equal(sync.skipped[0].line,2);
  assert.equal(sync.skipped.at(-1).line,10001);
  assert.equal(sync.stopped,null);
  assert.deepEqual(sync.annotations,[{id:'id-1',recordId:'item10001',start:1,end:1,label:'final'}]);
  assert.equal(syncId.count(),1);
  assert.equal(asyncId.count(),1);
  assert.equal(existing.length,1);
  const duplicate = [...records.slice(0,512),records[0]];
  await assert.rejects(W.parseFeaturesAsync('', {...options,records:duplicate}),/duplicate record id/);
});

test('metadata import cancellation rejects the proposed batch without touching open notes',async()=>{
  const records = [{id:'item',length:1}];
  const existing = [{id:'old',recordId:'item',start:1,end:1,label:'open'}];
  for (const text of ['# ignored\n'.repeat(20000), 'x\n'.repeat(20000)]) {
    const newId = counter();
    let stop = false;
    const before = structuredClone(existing);
    const timer = setTimeout(()=>{stop=true;},0);
    try {
      await assert.rejects(W.parseFeaturesAsync('item\t0\t1\tbefore\n'+text+'item\t0\t1\tafter',
        {format:'bed',records,existing,newId},()=>stop),{name:'AbortError'});
    } finally { clearTimeout(timer); }
    assert.equal(newId.count(),1);
    assert.deepEqual(existing,before);
  }
  await assert.rejects(W.parseFeaturesAsync('',{format:'bed',records},()=>true),{name:'AbortError'});
});

test('metadata import still stops before the first row above the existing annotation capacity', async () => {
  // 300,000 valid lines: reading stops when the 1,000 are full, and ids are made for those only.
  const valid = Array.from({ length: 300_000 }, (_, i) => `chr1\t${i % 4000}\t${(i % 4000) + 5}\tf${i}`).join('\n');
  const ids = counter();
  const full = W.parseFeatures(valid, { format: 'bed', records, newId: ids });
  assert.deepEqual(await W.parseFeaturesAsync(valid, {format:'bed',records,newId:counter()}), full);
  assert.equal(full.skippedCount, 0);
  assert.equal(full.annotations.length, 1000);
  assert.deepEqual(full.stopped, { line: 1001, reason: 'limit' });
  assert.equal(ids.count(), 1000);
  assert.equal(new Set(full.annotations.map(a => a.id)).size, 1000);
  // A file that fits is read to its end and is not marked as stopped.
  assert.equal(W.parseFeatures('chr1\t0\t5\ta\nchr9\t0\t5\tb\n', { format: 'bed', records, newId: counter() }).stopped, null);
  // A workspace that is already full: the first feature line stops the read, and nothing is listed.
  const existing = Array.from({ length: 1000 }, (_, i) => ({ id: 'e' + i, recordId: 'chr1', start: i + 1, end: i + 2, label: 'e' + i }));
  const none = W.parseFeatures('# c\nchr1\t0\t5\ta\n', { format: 'bed', records, existing, newId: counter() });
  assert.deepEqual([none.features, none.annotations.length, none.stopped], [0, 0, { line: 2, reason: 'limit' }]);
});

test('LOW import: one import is one undo step, and dropped history steps are counted', () => {
  const history = new W.History([{ id: 'old', recordId: 'chr1', start: 1, end: 2, label: 'old' }], records);
  const parsed = W.parseFeatures('chr1\t0\t5\ta\t0\t+\nchr2\t0\t5\tb\nchr1\t9\t20\tc\n', { format: 'bed', records, existing: history.items, newId: counter() });
  assert.equal(history.addAll(parsed.annotations, 'BED'), 3);
  assert.deepEqual(history.items.map(a => a.label), ['old', 'a', 'b', 'c']);
  assert.deepEqual([...history.entries], ['Imported 3 annotations from BED']);
  assert.deepEqual({ ...history.undoTarget }, { kind: 'batch', count: 3, source: 'BED', recordId: 'chr1', start: 1, end: 5, label: 'a', previousLabel: null });
  assert.equal(W.historyMessage(history.undoTarget), 'Undone: the import of 3 annotations from BED was taken out.');
  assert.equal(history.undo(), true);
  assert.deepEqual(history.items.map(a => a.id), ['old']);
  assert.equal(history.canUndo, false, 'one step, not three');
  assert.equal(W.historyMessage(history.redoTarget, true), 'Redone: the import of 3 annotations from BED is back.');
  assert.equal(history.redo(), true);
  assert.deepEqual(history.items.map(a => a.label), ['old', 'a', 'b', 'c']);
  assert.equal(history.items[1].strand, '+');
  // An edit after the import, then undo twice, lands before the import.
  history.remove(history.items[2].id);
  history.undo(); history.undo();
  assert.deepEqual(history.items.map(a => a.id), ['old']);

  // All or nothing.
  const strict = new W.History([], records);
  assert.throws(() => strict.addAll([{ id: 'p', recordId: 'chr1', start: 1, end: 2, label: 'ok' }, { id: 'q', recordId: 'nope', start: 1, end: 2, label: 'bad' }], 'BED'), /unknown record/);
  assert.throws(() => strict.addAll([{ id: 'p', recordId: 'chr1', start: 1, end: 2, label: 'ok' }, { id: 'p', recordId: 'chr1', start: 3, end: 4, label: 'twice' }], 'BED'), /duplicate annotation id/);
  assert.throws(() => strict.addAll([], 'BED'), /at least one/);
  assert.equal(strict.items.length, 0);
  assert.equal(strict.canUndo, false);

  // A 1,000-annotation import takes one of the 1,000 history steps, so earlier steps stay undoable.
  const many = new W.History([], records);
  many.add({ id: 'first', recordId: 'chr2', start: 1, end: 2, label: 'first' });
  many.remove('first');
  const thousand = Array.from({ length: 1000 }, (_, i) => ({ id: 'm' + i, recordId: 'chr1', start: i + 1, end: i + 2, label: 'm' + i }));
  many.addAll(thousand, 'GFF3');
  assert.equal(many.entries.length, 3);
  assert.equal(many.dropped, 0);
  many.undo(); many.undo(); many.undo();
  assert.equal(many.items.length, 0);
  assert.equal(many.canUndo, false);
  // The history itself still holds 1,000 steps. Past that the oldest is dropped, and the count says so.
  const busy = new W.History([], records);
  for (let i = 0; i < 1001; i += 1) { busy.add({ id: 'k', recordId: 'chr1', start: 1, end: 2, label: 'k' }); if (i < 1000) busy.remove('k'); }
  assert.equal(busy.entries.length, 1000);
  assert.equal(busy.dropped, 1001);
});

test('LOW unsupported input: gzip and other files are named, with the page that reads them', () => {
  const bytes = (...values) => Uint8Array.from(values);
  const gzip = F.unsupportedInput(bytes(0x1f, 0x8b, 0x08, 0x00));
  assert.equal(gzip, 'This file is gzip-compressed. The workbench opens plain, uncompressed DNA FASTA only. Decompress it first, or open it on the Sequence tools page, which reads gzip FASTA and FASTQ.');
  assert.equal(F.unsupportedInput(new Uint8Array(fs.readFileSync(new URL('sample.fastq.gz', dataURL)).subarray(0, 8))), gzip);
  assert.match(F.unsupportedInput(encoder.encode('@read1\nACGT')), /starts with "@", as FASTQ does\..*Open FASTQ on the Sequence tools page\./);
  assert.match(F.unsupportedInput(bytes(0x50, 0x4b, 0x03, 0x04)), /^This file is a ZIP archive\./);
  assert.match(F.unsupportedInput(bytes(0x42, 0x5a, 0x68, 0x39)), /bzip2/);
  assert.match(F.unsupportedInput(bytes(0xfd, 0x37, 0x7a, 0x58, 0x5a, 0)), /xz/);
  assert.match(F.unsupportedInput(bytes(0x28, 0xb5, 0x2f, 0xfd)), /Zstandard/);
  for (const fine of ['>a\nACGT\n', '\n>a\nAC', 'ACGT', '']) assert.equal(F.unsupportedInput(encoder.encode(fine)), '', JSON.stringify(fine));
  assert.equal(F.unsupportedInput(undefined), '');
  assert.match(read('app.js'), /const refusal = unsupportedInput\(new Uint8Array\(await file\.slice\(0, 8\)\.arrayBuffer\(\)\)\);\s*if \(refusal\) throw Error\(refusal\);/);
});

test('MEDIUM layout: Genetic code and Frame wrap onto their own lines instead of collapsing', () => {
  const css = read('styles.css');
  assert.match(css, /\.tool-row \{[^}]*flex-wrap: wrap;[^}]*\}/);
  // 12rem + 5.5rem + the gap is more than 18rem. At 200% text a 320px page is 10rem wide, so the two cannot share a line.
  assert.match(css, /\.tool-row \.field \{ flex: 1 1 12rem; \}/);
  assert.match(css, /\.tool-row \.field-narrow \{ flex: 1 0 5\.5rem; \}/);
  assert.equal(/\.tool-row \.field-narrow \{ flex: 0 0/.test(css), false, 'Frame no longer keeps a fixed width beside a squeezed select');
  assert.match(css, /\.interval-form \.input-row \{ flex-wrap: wrap; \}/);
  assert.match(css, /\.interval-form \.input-row \.field \{ flex: 1 1 6rem; \}/);
  // A wrapped field may still shrink to the width of a narrow panel.
  assert.match(css, /\.field \{ flex: 1; min-width: 0; \}/);
  const html = read('index.html');
  assert.match(html, /<div class="input-row tool-row">\s*<div class="field">\s*<label for="codeSelect">Genetic code<\/label>/);
});

test('LOW landmarks and names: grouped divs have a role, and the portfolio block is a named region on a page with its own footer', () => {
  const html = read('index.html');
  for (const name of ['File actions', 'Nucleotide color legend', 'Sequence pages']) {
    assert.match(html, new RegExp(`<div class="[a-z-]+" role="group" aria-label="${name}">`), name);
  }
  // No div, span or p is left with an aria-label and no role.
  for (const [tag] of html.matchAll(/<(?:div|span|p)\b[^>]*\baria-label="[^"]*"[^>]*>/g)) assert.match(tag, /\brole="/, tag);
  assert.match(html, /<button class="button button-quiet" id="exportCancel" type="button" hidden>Cancel export<\/button>/);

  // Run the portfolio block of navigation.js against a small document, with and without a body-level footer.
  const source = read('navigation.js');
  const block = source.slice(source.indexOf('// Portfolio behaviour shared by all project introductions'));
  const build = withFooter => {
    const node = tag => ({ tag, attributes: {}, children: [], dataset: {},
      setAttribute(k, v) { this.attributes[k] = String(v); }, getAttribute(k) { return this.attributes[k] ?? null; },
      set lang(v) { this.attributes.lang = v; }, get lang() { return this.attributes.lang; },
      append(...kids) { this.children.push(...kids); }, replaceChildren(...kids) { this.children = kids; },
      querySelectorAll: () => [], querySelector: () => null, closest: () => null, addEventListener() {} });
    const body = node('body'), root = node('html');
    root.lang = 'en';
    root.dataset.theme = 'light';
    const document = { documentElement: root, body, createElement: node, getElementById: () => null,
      querySelector: selector => selector === 'body > footer' && withFooter ? node('footer') : null, querySelectorAll: () => [] };
    new Function('document', 'window', 'matchMedia', 'MutationObserver', 'addEventListener', 'location', 'requestAnimationFrame', 'innerHeight', block)(
      document, { scrollY: 0 }, () => ({ matches: false, addEventListener() {} }), class { observe() {} }, () => {}, { hash: '' }, () => {}, 800);
    return body.children.find(child => child.className === 'mw-end');
  };
  const onIndex = build(true);
  assert.equal(onIndex.tag, 'div');
  assert.equal(onIndex.attributes.role, 'region');
  assert.equal(onIndex.attributes['aria-label'], 'Mikhaeel Wahba portfolio');
  assert.deepEqual(onIndex.children.map(child => child.tag), ['a', 'nav'], 'the signature link sits inside the region');
  const elsewhere = build(false);
  assert.equal(elsewhere.tag, 'footer');
  assert.equal(elsewhere.attributes.role, undefined);
  assert.equal(elsewhere.attributes['aria-label'], undefined);
  // The optional account link is unchanged.
  assert.match(source, /link\.href = 'https:\/\/evidarium\.mikhaeelatef\.chatgpt\.site\/account\?lang=en&theme=light&from=dnase'/);
});
