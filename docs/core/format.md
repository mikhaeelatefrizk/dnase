# DNAse FASTA engine format

The FASTA engine is a read-only descriptive inspector. It does not edit, order, design, screen, or export biological sequences. `indexFasta(blob, onProgress)` reads the original `Blob` in fixed 1 MiB slices and returns a SHA-256 fingerprint of the exact original bytes plus per-record summaries. It never uploads or expands the complete input into one in-memory string.

## Accepted grammar

A file is a non-empty sequence of records. Every record has one header line followed by one or more sequence lines:

```text
>identifier[ horizontal-space description ] LF
IUPAC-DNA-symbols LF
IUPAC-DNA-symbols
```

`LF` is `\n`; `CRLF` (`\r\n`) is also accepted. A final line feed is optional. Bare carriage returns, blank lines, a byte-order mark, and other control characters are rejected. Input is strict ASCII: bytes above `0x7f` are rejected.

The header marker `>` must be the first byte of a line. The identifier is the first non-empty run of visible ASCII characters after `>` and before a space or tab. It may contain letters, numbers, punctuation, and separators except `>`; matching is case-sensitive, and identifiers must be unique. The optional description is the remaining printable ASCII text after one or more spaces/tabs. Leading and trailing spaces/tabs around the description are removed; interior spaces/tabs are preserved, including tabs.

Sequence lines contain only these IUPAC DNA symbols, in either case:

```text
A C G T R Y S W K M B D H V N
```

Line wrapping is arbitrary, including fully unwrapped megabase or gigabase contigs. Lowercase sequence symbols are accepted and normalized to uppercase for counts and `readRange()` output. No spaces, tabs, gap characters, or comments are accepted in sequence lines.

## Limits

| Item | Limit |
| --- | ---: |
| Plain, uncompressed input | Exact browser byte offsets, up to `Number.MAX_SAFE_INTEGER` including overhead for workspace files |
| Estimated record index | 256 MiB, allowing 2,048 bytes per entry and twice the number of bytes in its header |
| Complete header line | 8,192 bytes, excluding `LF`/`CRLF` |
| Identifier | 128 bytes |
| `readRange()` window | 4,096 bases |
| Indexing chunk / window-read chunk | 1 MiB / 64 KiB |

There is no per-line sequence length limit: sequence bytes are counted as they stream past, so unwrapped contigs remain bounded only by the total input limit and safe counters. These limits are deliberate browser-safety limits, not promises of unlimited hardware. A compressed archive is not a FASTA input and is not decompressed by this engine.

## Returned values

Each record has `id`, `description`, `length`, counts for all 15 IUPAC symbols, `canonical`, `gcPercent`, and `ambiguous`:

- `canonical` is the number of canonical `A`, `C`, `G`, and `T` bases.
- `ambiguous` is the number of IUPAC ambiguity symbols (`RYSWKMBDHVN`), so `canonical + ambiguous === length`.
- `gcPercent` is `(G + C) / canonical * 100`, or `null` when no canonical bases exist. Ambiguity symbols are excluded from both numerator and denominator.
- Counts and summaries are case-insensitive. `sha256` is lowercase hexadecimal SHA-256 over the exact original raw bytes, including line endings and final newline state.

`readRange(blob, record, start, end)` uses 1-based inclusive sequence coordinates, rejects windows longer than 4,096 bases, and returns uppercase IUPAC symbols. The interval between stored offsets is at least 4,096 and grows with file size to bound memory. The offsets are private implementation data.

The SHA-256 implementation is vendored from `@noble/hashes` 1.8.0 under its MIT license in `docs/core/vendor/`.
