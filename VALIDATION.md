# Standalone verification

Version 0.1.2 keeps workspace format 0.1.0. Check that an import rejects repeated JSON field names in the same object, including fields within a single note. Check that the previous workspace stays open and a valid backup can still be restored.

The synthetic collection tests check a final-row note, original bytes, report record counts, imports across editions, memory budget errors and incomplete file slices. The browser check uses the real worker and a 10,026-entry local file. Verify that switching records can be cancelled and that restoring a copy preserves the final note. Keep the original when testing an export.

Run `npm run verify` and `python -B scripts/standalone_records.py --root docs` from this checkout with Playwright and Chromium installed. Use `--engine firefox` or `--engine webkit` for those browsers. The opt-in benchmark below has its own fixture size limit.

## Web file reader

In build dnase-web-20261222.6 the low-level reader uses storage limits in place of a fixed record count. The web inspector streams metadata into a report of up to 128 MiB. Its pages contain at most 25 previews. The full JSON retains parsed identifiers. For other callers, retaining records has a separate estimated 256 MiB metadata budget and up to 268,435,456 characters of retained sequence text in total. The metadata estimate counts objects, fields, array entries and string lengths. It cannot guarantee browser heap usage. The per-record safeguards still apply. Callers retaining streamed objects themselves must account for their own storage.

## Historical results for v0.1.0

The acceptance criteria are intentionally observable: the bundled example must match independent expected counts; public exports must use the same scientific units as the screen; a rejected restore must leave the open workspace intact. A passing suite is not proof of absence of defects, a security certification or clinical validation.

## Methods and evidence

- **Local file safety and recovery** — Small test cases exercise malformed metadata in hand-built workspace envelopes, Unicode byte limits, failed worker requests and cancellation. Chromium checks the visible import button by keyboard, the interval form, draft retention after failure, download feedback and recovery after an injected worker response error. It checks document width at 320, 390 and 768 CSS pixels. This simulation exercises the error handler, without reproducing a browser process crash.

- **Independent fixture:** the expected SHA-256 was generated with Python `hashlib` and counts with `collections.Counter`, not with the application parser. The three records cover mixed IUPAC symbols, an undefined GC denominator and a hand-checkable example. Node compares every expected symbol count, record length and GC value and independently recomputes the raw SHA-256 with `node:crypto`.
- **Coordinate and parser boundaries:** 1-base intervals, record ends, wrapped and unwrapped records, upper/lowercase, CRLF across a chunk boundary, invalid input, record count bounds, maximum identifier length, and size rejection before reading excess data. A file-backed test indexes a real 64 MiB synthetic FASTA; it is not a 64 MiB in-memory mock.
- **Workspace and edits:** add/rename/remove, immutable snapshots, undo/redo branching, bad or incomplete envelopes, invalid cross-record annotations and hash mismatch. A round trip must restore the exact original bytes and labels without recreating stale undo history.
- **Browser acceptance:** the genuine Chromium UI and worker import and page through records, handle annotations, export JSON and binary workspaces, and reopen them. Tests reject a damaged workspace without dropping the previous session. They check local operations after network disconnection, mobile page width, and nonlocal or data-bearing browser requests during the exercised flow. This is a scoped application check, not a host-privacy audit.

## Measured checks on the release candidate

On 2026-12-13, the Linux sandbox passed 18 Node tests plus static-site checks and Chromium browser acceptance. A separate 64 MiB disk-backed Node benchmark took 1.67 s for indexing with Node 22.23.4 (one sample, not a throughput guarantee). The exact input hash was `0e5c7de5d753250a7680b0c149e688da3888bc642a23c330b93ad3a6009618b0`. The browser test used a narrow viewport as a layout check, not as evidence of physical phone performance.

### Maximum-size browser import

The real Chromium file picker received an **8 GiB file (8,589,934,592 bytes)** on the Linux desktop sandbox, not a mocked file size. Chromium 156.0.8078.129 indexed the unwrapped artificial record in about 331.2 seconds on this run. The browser's SHA-256 matched the independently generated Python hash `7097e94075a8c8c9626006ff4fbf4e198d14d6b7d88c2ec9dbb3fadf4a99a1fc`. The viewer displayed `C` at the final 1-based coordinate **8,589,934,585**. The exported report contained exactly 8,589,934,584 A bases and one C, with GC denominator 8,589,934,585. This specifically tests positions and counts beyond 32 bits. It does **not** establish an 8 GiB export/restore result or equivalent performance on other hardware.

## Reproduce

```sh
npm ci --ignore-scripts
npm run verify
npm run benchmark
python3 scripts/verify_example.py
```

For a lightweight run on a constrained device, omit the benchmark and skip the 64 MiB stress case.

```sh
node --test --test-concurrency=1 --test-skip-pattern="64 MiB" tests/*.test.js
node scripts/check-site.mjs
python3 scripts/verify_example.py
```

For the browser checks, start the [local workbench](README.md#run-locally) in a separate terminal. In a Python virtual environment:

```sh
pip install -r scripts/browser-requirements.txt
python -m playwright install chromium
python scripts/browser_smoke.py
python scripts/large_browser.py   # 64 MiB by default
```

To use installed Chromium instead, set `CHROMIUM_PATH` to its executable. To repeat the maximum-size browser import on a workstation with enough time and free temporary storage: `DNASE_STRESS_BYTES=8589934592 python scripts/large_browser.py`. The scale script creates a temporary unwrapped file, independently computes its raw digest, verifies exact counts and the final coordinate in the browser, and removes the file. It does not upload it. Validation of small-file workspace round trips is separate from large-file import testing.

## What remains unverified

No claim of unlimited capacity, throughput across devices, validated clinical use, external security certification, or universal browser support. Physical mobile devices, Safari/Firefox and maximum-size workspace downloads/restores have not been qualified for this release. Browser memory, temporary disk and download quotas vary. Prefer the local server and a desktop for large input.
