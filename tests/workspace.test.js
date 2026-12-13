import test from 'node:test';
import assert from 'node:assert/strict';
import {
  History,
  VERSION,
  makeReport,
  packWorkspace,
  unpackWorkspace,
  validateFilename,
  validateRestore,
} from '../docs/core/workspace.js';

const sha256 = 'a'.repeat(64);
const records = [
  { id: 'r1', length: 8 },
  { id: 'r2', length: 4 },
];

function annotation(id = 'a1', recordId = 'r1', start = 2, end = 4, label = 'site') {
  return { id, recordId, start, end, label };
}

test('file metadata accepts a bounded Unicode basename, never paths or control characters', async () => {
  const source = new Blob(['example']);
  const options = { filename: 'ملاحظات.fa', sha256, annotations: [] };
  const packed = packWorkspace(source, options);
  assert.equal((await unpackWorkspace(packed)).filename, options.filename);
  assert.equal(validateFilename('é'.repeat(256)).length, 256);
  assert.throws(() => validateFilename('é'.repeat(257)), /512-byte/);
  for (const filename of ['.', '..', ' ../x', '/private/x', 'a\\x', 'C:x', 'a:b', 'x\u202Efa', 'a\0b', 'x\ny']) {
    assert.throws(() => packWorkspace(source, { ...options, filename }), /filename/);
    assert.throws(() => makeReport({ filename, sha256, records: [] }, []), /filename/);
  }
});

test('untrusted envelopes cannot bypass filename or annotation validation', async () => {
  const source = new Blob(['example']);
  for (const change of [{ filename: '../x' }, { annotations: [annotation('line\nbreak')] },
    { annotations: [{ ...annotation(), label: 'one\ttwo' }] }]) {
    const meta = { version: VERSION, filename: 'x', sha256, sourceBytes: source.size, annotations: [], ...change };
    const payload = new TextEncoder().encode(JSON.stringify(meta));
    const length = new DataView(new ArrayBuffer(4));
    length.setUint32(0, payload.length);
    const blob = new Blob(['DNASEWS1', length, payload, source]);
    await assert.rejects(unpackWorkspace(blob), /filename|control character/);
  }
});

test('single-line label limits apply before any history mutation', () => {
  const history = new History([annotation()], records);
  for (const label of ['a\0b', 'a\u007fb', 'a\u0085b', 'a\nb', 'a\u2028b', 'a\u2066b', 'a\ud800b', '📝'.repeat(41)]) {
    assert.throws(() => history.rename('a1', label), /label/);
    assert.throws(() => history.add({ ...annotation('a2'), label }), /label/);
  }
  assert.equal(history.canUndo, false);
  assert.deepEqual(history.items, [annotation()]);
  assert.equal(history.rename('a1', '📝'.repeat(40)).label, '📝'.repeat(40));
});

test('History edits are bounded, undoable, redoable, and immutable at its public edges', () => {
  const sourceRecords = records.map((record) => ({ ...record }));
  const history = new History([annotation()], sourceRecords);
  sourceRecords[0].length = 1;

  const snapshot = history.items;
  assert.equal(snapshot[0].end, 4);
  assert.throws(() => {
    snapshot[0].label = 'changed';
  }, TypeError);
  assert.throws(() => snapshot.push(annotation()), TypeError);
  assert.deepEqual(history.items[0], annotation());
  assert.deepEqual(history.entries, []);
  assert.equal(history.canUndo, false);

  history.add(annotation('a2', 'r2', 1, 2, 'second'));
  history.rename('a1', 'renamed');
  history.remove('a2');
  assert.equal(history.entries.length, 3);
  assert.equal(history.canUndo, true);
  assert.equal(history.undo(), true);
  assert.equal(history.items.length, 2);
  assert.equal(history.items[0].label, 'renamed');
  assert.equal(history.redo(), true);
  assert.equal(history.items.length, 1);
  assert.equal(history.canRedo, false);

  history.undo();
  history.add(annotation('a3', 'r1', 5, 5, 'new branch'));
  assert.equal(history.canRedo, false);
  assert.deepEqual(history.items.map(({ id }) => id), ['a1', 'a2', 'a3']);
});

test('History rejects malformed, cross-record, and out-of-range annotations', () => {
  assert.throws(() => new History([annotation('x', 'missing')], records), /unknown record/);
  assert.throws(() => new History([annotation('x', 'r1', 1, 9)], records), /outside record/);
  assert.throws(() => new History([annotation('x', 'r1', 4, 3)], records), /ordered/);
  assert.throws(() => new History([annotation('x', 'r1', 1, 1, '')], records), /label/);
  assert.throws(() => new History([annotation(), annotation()], records), /duplicate/);
});

test('History enforces the 1000-annotation boundary', () => {
  const history = new History([], [{ id: 'r1', length: 1000 }]);
  for (let index = 0; index < 1000; index += 1) {
    history.add(annotation(`a${index}`, 'r1', index + 1, index + 1));
  }
  assert.equal(history.items.length, 1000);
  assert.throws(() => history.add(annotation('overflow', 'r1', 1, 1)), /1000/);
});

test('workspace Blob round trip preserves the complete source and current annotations', async () => {
  const source = new Blob(['>r1\nACGT\n'], { type: 'text/fasta' });
  const packed = await packWorkspace(source, {
    filename: 'sample.fasta',
    sha256,
    annotations: [annotation('a1', 'r1', 1, 2, 'front')],
  });
  const unpacked = await unpackWorkspace(packed);
  assert.equal(unpacked.filename, 'sample.fasta');
  assert.equal(unpacked.sha256, sha256);
  assert.equal(unpacked.sourceBlob.type, '');
  assert.equal(await unpacked.sourceBlob.text(), '>r1\nACGT\n');
  assert.deepEqual(unpacked.annotations, [annotation('a1', 'r1', 1, 2, 'front')]);

  const restored = validateRestore(unpacked, { sha256, records: [{ id: 'r1', length: 4 }] });
  assert.deepEqual(restored.items, [annotation('a1', 'r1', 1, 2, 'front')]);
  assert.throws(
    () => validateRestore(unpacked, { sha256: 'b'.repeat(64), records: [{ id: 'r1', length: 4 }] }),
    /SHA-256/,
  );
});

test('workspace unpacking fails closed for bad magic and truncation', async () => {
  const source = new Blob(['>r1\nACGT\n']);
  const packed = await packWorkspace(source, {
    filename: 'sample.fasta',
    sha256,
    annotations: [],
  });
  const badMagic = new Uint8Array(await packed.arrayBuffer());
  badMagic[0] ^= 0xff;
  await assert.rejects(() => unpackWorkspace(new Blob([badMagic])), /magic/);
  await assert.rejects(() => unpackWorkspace(packed.slice(0, packed.size - 1)), /truncated|trailing/);
});

test('makeReport returns JSON-safe exact counts, rules, identifiers, fingerprint, and coordinates', () => {
  const report = makeReport(
    {
      filename: 'counts.fasta',
      sha256,
      records: [
        {
          id: 'r1',
          length: 6,
          counts: { A: 1, C: 2, G: 1, T: 1, ambiguity: 1 },
          privateIndex: [1, 2, 3],
          sequence: 'ACGTRY',
        },
        { id: 'r2', length: 0, counts: { A: 0, C: 0, G: 0, T: 0, ambiguity: 0 } },
      ],
    },
    [annotation('a1', 'r1', 2, 4, 'motif')],
  );

  assert.equal(report.version, VERSION);
  assert.equal(report.coordinates, '1-based inclusive');
  assert.deepEqual(report.rawFingerprint, { algorithm: 'SHA-256', filename: 'counts.fasta', sha256 });
  assert.deepEqual(report.identifiers.records, ['r1', 'r2']);
  assert.deepEqual(report.identifiers.annotations, ['a1']);
  assert.deepEqual(report.counts, {
    records: 2,
    annotations: 1,
    length: 6,
    A: 1,
    C: 2,
    G: 1,
    T: 1,
    ambiguity: 1,
    gc: { numerator: 3, denominator: 5, percent: 60 },
  });
  assert.equal(report.records[1].gc.percent, null);
  assert.deepEqual(report.annotations, [annotation('a1', 'r1', 2, 4, 'motif')]);
  assert.equal(JSON.parse(JSON.stringify(report)).records[0].sequence, undefined);
  assert.equal(report.records[0].privateIndex, undefined);
});

test('makeReport rejects stale, cross-record, and inconsistent indexed data', () => {
  assert.throws(
    () => makeReport({ filename: 'x', sha256, records }, [annotation('x', 'r1', 1, 9)]),
    /outside record/,
  );
  assert.throws(
    () => makeReport({ filename: 'x', sha256, records: [{ id: 'r1', length: 2, counts: { A: 2, C: 0, G: 0, T: 0, ambiguity: 1 } }] }, []),
    /counts do not equal/,
  );
});
