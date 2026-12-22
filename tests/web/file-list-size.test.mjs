// Synthetic checksum lists only. A long comment exercises the byte boundary
// without retaining a large set of file names or rows.
import test from 'node:test';
import assert from 'node:assert/strict';
import { distURL } from './site.mjs';

const { MAX_BYTES, decodeList, decodeListBytes, decodeListText, listSession, encodeList } =
  await import(new URL('file-list.js', distURL));
const digest = '1'.repeat(64);
const suffix = '\n' + digest + '  example.txt\n';
const tooLarge = error => error.code === 'size';

test('the worker respects the file byte limit in UTF-16LE, UTF-16BE and UTF-8', () => {
  assert.equal(MAX_BYTES, 32 * 1024 * 1024);
  // Reuse one buffer. 4E 4E is the same character in either byte order and
  // becomes three UTF-8 bytes, so a second UTF-8 budget would reject it.
  const bytes = Buffer.alloc(MAX_BYTES + 1, 0x4e);
  const exact = bytes.subarray(0, MAX_BYTES);
  for (const encoding of ['utf16le', 'utf16be', 'utf8']) {
    const wide = encoding !== 'utf8';
    const start = Buffer.from('\ufeff#', wide ? 'utf16le' : 'utf8');
    const end = Buffer.from(suffix, wide ? 'utf16le' : 'utf8');
    if (encoding === 'utf16be') {
      start.swap16();
      end.swap16();
    }
    exact.set(start);
    exact.fill(0x4e, start.length, MAX_BYTES - end.length);
    exact.set(end, MAX_BYTES - end.length);
    let reply;
    const receive = listSession(value => { reply = value; });
    receive({ data: { type: 'start', mode: 'check', bytes: exact } });
    assert.deepEqual(reply, { type: 'next' }, encoding);
    receive({ data: { type: 'batch', items: [{ digest, size: 0 }], end: true } });
    assert.deepEqual(reply, { type: 'compared', matched: 1, missing: 0, extra: 0 }, encoding);
    receive({ data: { type: 'start', mode: 'check', bytes } });
    assert.equal(reply.type, 'error');
    assert.equal(reply.code, 'size', encoding);
    assert.throws(() => decodeListBytes(bytes), tooLarge);
    if (encoding === 'utf16le') {
      const text = decodeListText(exact);
      assert.ok(Buffer.byteLength(text) > MAX_BYTES);
      assert.throws(() => decodeList(text), tooLarge);
    }
  }
});

test('byte input still checks encoding and format and has no public size bypass', () => {
  const text = '# sample' + suffix;
  assert.deepEqual(decodeListBytes(Buffer.from(text)), decodeList(text));
  assert.throws(() => decodeListBytes(text), error => error.code === 'format');
  assert.throws(() => decodeListBytes(Buffer.from('not a list')), error => error.code === 'format');
  for (const bytes of [[0xc3, 0x28], [0xff, 0xfe, 0x61], [0xfe, 0xff, 0xd8, 0]]) {
    assert.throws(() => decodeListBytes(Uint8Array.from(bytes)), error => error.code === 'encoding');
  }
});

test('missing rows keep reported sizes, including zero, and text lists have unknown sizes', () => {
  const manifest = encodeList([{ digest, size: 0 }, { digest, size: 24 }]);
  for (const [text, sizes] of [[manifest, [0, 24]], [suffix, [null]]]) {
    let reply;
    const receive = listSession(value => { reply = value; });
    receive({ data: { type: 'start', mode: 'check', bytes: Buffer.from(text) } });
    assert.equal(reply.type, 'next');
    const actual = { digest: text === manifest ? digest : '2'.repeat(64), size: 23 };
    receive({ data: { type: 'batch', items: [actual], end: true } });
    assert.deepEqual(reply, { type: 'compared', matched: 0, missing: sizes.length, extra: 1 });
    receive({ data: { type: 'rows', group: 'missing', page: 0 } });
    assert.deepEqual(reply.items.map(item => item.size), sizes);
    receive({ data: { type: 'rows', group: 'extra', page: 0 } });
    assert.deepEqual(reply.items, [0]);
  }
});
