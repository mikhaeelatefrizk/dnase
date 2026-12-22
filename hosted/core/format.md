# DNAse FASTA engine format

The FASTA engine is a read-only descriptive inspector. It does not edit, order, design or screen biological sequences. It can copy an interval out of a record as FASTA text, and nothing else is written. `indexFasta(blob, onProgress)` reads the original `Blob` in fixed 1 MiB slices and returns a SHA-256 fingerprint of the exact original bytes plus per-record summaries. It never uploads or expands the complete input into one in-memory string.

## Accepted grammar

A file is a non-empty sequence of records. Every record has one header line followed by one or more sequence lines:

```text
>identifier[ horizontal-space description ] LF
IUPAC-DNA-symbols[ trailing spaces or tabs ] LF
IUPAC-DNA-symbols
```

`LF` is `\n`; `CRLF` (`\r\n`) is also accepted. A final line feed is optional.

Accepted and ignored, because they cannot change a count or a coordinate:

- Blank lines anywhere: before the first header, between records, inside a sequence and at the end of the file. A line that holds only spaces or tabs counts as blank.
- Spaces and tabs at the end of a sequence line.
- A last line with no line feed.

The header marker `>` must be the first byte of a line. The identifier is the first non-empty run of visible ASCII characters after `>` and before a space or tab. It may contain letters, numbers, punctuation, and separators except `>`; matching is case-sensitive, and identifiers must be unique. The optional description is the remaining text after one or more spaces/tabs. It is read as UTF-8, so names with accents or non-Latin scripts are kept. Leading and trailing spaces/tabs around the description are removed; interior spaces/tabs are preserved, including tabs.

Rejected. Each problem in this list is reported with a byte offset. It points at the offending byte, or at the start of the header line or identifier concerned. For an empty record it is the start of that record's header line:

- Any byte in a sequence line that is not one of the symbols below. This covers digits, `-` and `.` gaps, `*`, `U`, protein letters and non-ASCII bytes.
- A space or tab before a header or sequence on the same line, or between symbols on a sequence line.
- `>` anywhere except the first byte of a line.
- A duplicate identifier, a non-ASCII identifier, or a header with no identifier.
- A record with no sequence symbols.
- A carriage return that is not followed by a line feed.
- A UTF-8 byte-order mark at the start of the file.
- A description that is not valid UTF-8, or that contains a control character other than tab, a text-direction control, or U+2028/U+2029.
- Comment lines that start with `;`. They are read as sequence and fail on the first byte.

Three problems concern the whole file and are reported without an offset: an empty file, a file with no record in it (for example only blank lines), and a file over the size limit.

Sequence lines contain only these IUPAC DNA symbols, in either case:

```text
A C G T R Y S W K M B D H V N
```

Line wrapping is arbitrary, including fully unwrapped megabase or gigabase contigs. Lowercase sequence symbols are accepted and normalized to uppercase for counts and `readRange()` output.

## Limits

| Item | Limit |
| --- | ---: |
| Plain, uncompressed input | An exact, nonnegative safe-integer byte count, subject to browser and device resources |
| Record index | 256 MiB estimate across all records, counting 2,048 bytes per entry plus twice its header bytes. This is a guard on estimated index cost. Actual memory use varies. |
| Complete header line | 8,192 UTF-8 bytes, excluding `LF`/`CRLF` |
| Identifier | 128 bytes |
| `readRange()` window | 4,096 bases |
| Indexing chunk and block that is hashed and checked on every read | 1 MiB |
| Search hits returned by `searchRecord()` | first 10,000 in position order; every hit is counted |
| `intervalText()` and interval FASTA | 20,000,000 bases |
| `intervalCounts()` | no limit; nothing is held in memory |

There is no per-line sequence length limit: sequence bytes are counted as they stream past, so unwrapped contigs remain bounded only by the total input limit and safe counters. These limits are deliberate browser-safety limits, not promises of unlimited hardware. A compressed archive is not a FASTA input and is not decompressed by this engine.

## Returned values

Each record has `id`, `description`, `length`, counts for all 15 IUPAC symbols, `canonical`, `gcPercent`, and `ambiguous`:

- `canonical` is the number of canonical `A`, `C`, `G`, and `T` bases.
- `ambiguous` is the number of IUPAC ambiguity symbols (`RYSWKMBDHVN`), so `canonical + ambiguous === length`.
- `gcPercent` is `(G + C) / canonical * 100`, or `null` when no canonical bases exist. Ambiguity symbols are excluded from both numerator and denominator.
- Counts and summaries are case-insensitive. `sha256` is lowercase hexadecimal SHA-256 over the exact original raw bytes, including line endings, blank lines, trailing spaces and final newline state. Two files with the same sequences and different blank lines have different fingerprints.
- `description` is the decoded header text after the identifier, or an empty string.

`readRange(blob, record, start, end)` uses 1-based inclusive sequence coordinates, rejects windows longer than 4,096 bases, and returns uppercase IUPAC symbols. The index records byte offsets every 4,096 bases through 4 GiB. For larger files the spacing is the file size in bytes divided by 1,048,576 and rounded up. This bounds the number of offsets at 1,048,576 plus one per record. Private index data is non-enumerable. `readRange()` skips line ends, blank lines and trailing spaces/tabs.

## Checking that the Blob is the indexed file

Byte offsets only mean something for the bytes that were indexed. Some browsers refuse to read a `File` once the file behind it changed on disk. Others, Firefox among them, keep reading and return the new bytes. The engine therefore does not rely on the browser.

While indexing, `indexFasta()` keeps the SHA-256 of every 1 MiB block of the file, next to the SHA-256 of the whole file. A file of 8 GiB has 8,192 block hashes. Digests use 32 bytes per block, allocated in pages of up to 1,024 blocks as the file is read.

What every later read does. This covers `readRange()`, `intervalText()`, `intervalCounts()` and `searchRecord()`, and so the page view, Find, and every interval tool of the workbench:

1. The size must equal the indexed size.
2. The file is read in whole 1 MiB blocks. The SHA-256 of each block is compared with the value kept at index time before any byte of that block is used.
3. The byte at the checkpoint where the read starts must be the base that was there at index time.

If a check fails, the read is refused with "The file content differs from the indexed file. Open the file again." or "The file size differs from the indexed file. Open the file again." No base from a block that failed is returned. The workbench then offers the notes-only export.

When a change is noticed: at the next read that touches a changed block. A change in a block that is not read again is not noticed by these reads. Nothing wrong is shown in that case, because nothing from that block is shown. A read that already finished is not checked again, so bases that were shown or copied before the change stay as they were read.

### Before a workspace is written

`sourceSnapshot(blob, { sha256, size, keepBytes })` reads the whole Blob once more, 1 MiB at a time, and returns `match: true` only when the size and the SHA-256 of the bytes it read equal the values from index time. A file that cannot be read gives `match: false` with `reason: "unreadable"`. Other bytes give `reason: "changed"`. The workbench runs this in a worker for every workspace export, with progress and a cancel button, and `packCheckedWorkspace()` refuses to build a workspace without a matching result.

- A file of up to 256 MiB: the check keeps the bytes it hashed, and the workspace is built from that copy. The bytes in the download are the bytes whose SHA-256 was compared. A later change to the file on disk cannot reach the download.
- A file over 256 MiB: holding a second copy in memory is not safe in every browser, so the workspace refers to the file and the browser copies it from disk while it saves the download. The file is checked once before the download is requested and once more after the request. If the second check fails, the page says that the download must not be used. What this does not catch: a change made after the second check has passed the changed place and before the browser has copied it. The page says so and asks for Verify download, which hashes the saved file itself.

The report and the notes-only export do not read the file again. They hold the SHA-256 from index time and no sequence.

## Reading more than one window

- `intervalText(blob, record, start, end, { maxBases })` returns the uppercase bases of a 1-based inclusive interval of at most 20,000,000 bases.
- `intervalCounts(blob, record, start, end)` counts the 15 symbols in an interval of any length and returns `length`, `counts`, `canonical`, `ambiguous` and `gcPercent`, with the same definitions as for a whole record.
- `intervalHeader(id, start, end, reverse)` and `intervalFasta(id, start, end, forwardBases, reverse)` write an interval as FASTA, 60 letters to a line. The first word of the header is `id:start-end`, 1-based inclusive on the forward strand, followed by `/rc` when the bases are the reverse complement. The rest of the header says the same in words and gives the length.
- `searchRecord(blob, record, motif)` finds an IUPAC motif of up to 32 letters on both strands of one whole record, reading 1 MiB at a time. Hits are 1-based inclusive on the forward strand for both strands. A `-` hit means that the reverse complement of the motif is written at those forward coordinates. A motif that equals its own reverse complement is reported once per site with strand `±`. Overlapping hits are counted. A sequence letter matches a motif letter when every base it stands for is allowed by the motif letter, so `N` in the sequence matches only `N` in the motif, and `R` in the sequence matches `R`, `D`, `V` and `N`. `total` counts every hit. `hits` holds the first 10,000.
- `summarizeRecords(records)` returns the record count, total length, GC over all canonical bases, longest and shortest record, and N50 and L50. N50 is the length L such that the records of length L or more hold at least half of all bases. L50 is the number of those records.
- `fastaSession(post, wrapSource)` is the message handler used by `worker.js`: `open`, `range`, `search`, `interval`, `snapshot` and `stop`.
- `unsupportedInput(firstBytes)` returns a sentence for a file that starts as gzip, ZIP, bzip2, xz, Zstandard or FASTQ does, and an empty string otherwise. The workbench shows it instead of a byte-offset error.

The SHA-256 implementation is vendored from `@noble/hashes` 1.8.0 under its MIT license in `core/vendor/`.
