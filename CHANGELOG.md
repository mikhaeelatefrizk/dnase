# Changes

## Hosted web release 13, build 14 · 2026-12-23

- Pausing a fast batch refreshes the completed count immediately, even between progress updates.
- Empty files now require a successful read before receiving a checksum. The check can still be paused or stopped during that read.
- The file list reader rejects signed, fractional and exponential notation for JSON version and byte counts. A number that would round to a valid integer can no longer pass as that integer.

## Standalone v0.1.2 · 2026-12-22

- Reject repeated JSON fields within the same workspace object, including fields inside notes. Keep the current workspace open after a failed import. The workspace format remains 0.1.0.

## Standalone v0.1.1 · 2026-12-22

- Replace fixed input byte and row ceilings with exact offsets and a 256 MiB estimated index budget. Reject truncated reads and preserve the previous file after a failed import.
- Navigate with 100-record groups, record numbers and exact IDs. Keep workspace format 0.1.0. Standalone v0.1.0 still has the original limits.

## Hosted web release 13 · 2026-12-22

- Build nine includes every detected issue in a successful inspection report and shows the first 20 on screen. The 128 MiB report limit includes issue details. If the report is too large, the inspector offers no partial download.
- Annotation imports continue past 10,000 skipped lines. The summary counts all skipped lines and groups reasons from the first 10,000. The 8 MiB file limit and 1,000 annotation capacity still apply.
- The 32 MiB checksum list limit applies to the original bytes on import and the encoded bytes on export. This keeps UTF-16 lists within the import limit even when the same text would be larger in UTF-8.

- Build eight makes **Export notes only** available while the original file is open. It rejects duplicate JSON fields in notes and workspace metadata. It keeps the checksum queue paused between files if the current file finishes first. Choose **Show unreadable file** to find an entry that needs attention.

- Build five verifies original workbench reports up to 320 MiB and checks large downloads in chunks. The limit for checksum lists is now 32 MiB. The record selector fits long IDs on narrow WebKit screens.

- The fourth build removes the fixed 10,000-record cutoff on the hosted workbench and metadata inspector. Navigate large files by record number or exact ID. The estimated workbench index budget is 256 MiB and a complete inspection report can be up to 128 MiB. The file queue and checksum lists also accept more than 10,000 entries within available resources and the 4 MiB list size limit.
- The third build keeps mobile section headings visible after navigating in landscape Safari. A new tap, scroll or key cancels the adjustment.
- The second build removes the fixed 8 GiB source cutoff for the web workbench and workspace files. Exact byte offsets and available resources still constrain file size. The standalone edition is unchanged.
- Space file offsets according to source size and store full block checksums compactly. Reject incomplete workspace reads and writes.

- Inspect plain GenBank records locally. Review declared and observed lengths, check for truncation, and save an optional metadata report.
- Compare two existing sequences with cancellable, read-only background processing. Clear stale output on input changes and omit input headers from the downloaded alignment.
- Validate the release manifest, every approved asset and all four routes. Test all three browser engines against the staged web edition.
- Retain workspace schema 0.2.0 and compatibility with 0.1.0. The standalone release is unchanged.
- Exclude experimental WebAssembly binaries while redistribution and provenance remain under review.

## Unreleased

- Kept draft labels with their record. Cancelling or rejecting an import preserves the draft. Successful replacement clears it.
- Added keyboard access through the visible import button, an Enter shortcut for applying intervals, visible focus, and download feedback beside the export controls.
- Preserved exports after reader failure. The viewer clears stale content and explains how to reopen the workspace.
- Tightened filename and single-line metadata validation. Older files with path-like names or disallowed control characters may fail validation. See [workspace format](docs/core/workspace-format.md).
- Added worker failure, input validation and browser regression tests. Configured a read-only [verification workflow](.github/workflows/verify.yml).

## 0.1.0 — 2026-12-13 · Research preview

First published implementation of the local-first workbench, newly written from the previously documented intent. Opens an illustrative three-record dataset and also accepts local, uncompressed multi-record DNA FASTA. Adds file-backed interval viewing, exact IUPAC counts, canonical-denominator GC, reversible annotation edits, and portable workspace and JSON report exports. Ships a field guide, independent expected results, browser checks, and opt-in scale tests. No underlying sequence modification or clinical interpretation.

## Next validation priorities (not shipped features)

Broaden the browser/device matrix, including real Android and iOS devices; measure large-file export and restore on memory-constrained devices; add accessible direct range selection if it improves on numeric inputs; evaluate standards-based interval interchange with explicit coordinate conversion. Prioritize measured user needs before new file formats or biological inference.
