# DNAse workspace format and core API

This module is a local-first research-preview component. It does not upload source bytes or publish a workspace. The original FASTA bytes are treated as immutable input; annotation edits are stored separately from sequence indexing.

## Public module

`docs/core/workspace.js` is pure ESM and has no npm dependencies. It exports:

- `VERSION`, currently `'0.1.0'`.
- `validateFilename(filename)` returns the original basename or throws before import or export.
- `History`, the bounded annotation command history.
- `packWorkspace(sourceBlob, { filename, sha256, annotations })`.
- `unpackWorkspace(blob)`.
- `validateRestore(unpacked, indexResult)`.
- `makeReport({ filename, sha256, records }, annotations)`.

The implementation uses 1-based, inclusive coordinates everywhere. An annotation has exactly these persisted fields:

```js
{ id, recordId, start, end, label }
```

`id`, `recordId`, and labels must be non-empty strings. Annotation and record identifiers are limited to 128 UTF-8 bytes; labels are limited to 160 UTF-8 bytes. At most 1,000 annotations are accepted. Coordinates are safe, non-negative integers with `1 <= start <= end <= record.length`. Record IDs must be unique, and annotation IDs must be unique within a workspace.

Filenames must be nonempty basenames of at most 512 UTF-8 bytes. Path separators (`/` and `\`), colons, `.` and `..` are invalid. Filenames, labels and identifiers must fit on one line. They cannot include control characters, Unicode directional controls, line or paragraph separators, or unpaired surrogates. Ordinary Unicode text, including Arabic, is supported for filenames and labels. The envelope version is unchanged. Earlier workspaces containing newly disallowed metadata will be rejected without replacing the open workspace.

## `History`

Construct with `new History(initialAnnotations = [], records = [])`. Records are indexed-record descriptors such as `{ id, length }`; the constructor copies and freezes the IDs and lengths, so later changes to the caller's record objects cannot change validation. Initial annotations are copied, validated against those records, and frozen internally.

The public properties are defensive snapshots:

- `items`: a frozen array of frozen annotation copies.
- `entries`: a frozen array of short descriptions for the currently applied commands. Undone commands are not listed; a new edit after undo clears the redo branch.
- `canUndo` and `canRedo`: booleans.

`add(annotation)`, `rename(id, label)`, and `remove(id)` return a defensive copy of the affected annotation. `undo()` and `redo()` return `true` when an operation was performed and `false` when the corresponding stack is empty. The applied command stack is capped at 1,000 commands. Each command stores only bounded annotation metadata; it never stores source sequence bytes or private index arrays.

The source FASTA is never edited by `History`. Malformed, duplicate, unknown-record, cross-record, and out-of-range edits throw rather than being partially applied.

## Workspace envelope

`packWorkspace` accepts a Blob containing the complete original FASTA. The source plus the header must fit in an exact browser byte count. The returned Blob is a compact, versioned envelope assembled from small header/metadata parts plus the original Blob; it does not first copy the whole source into a JavaScript `ArrayBuffer`.

The binary layout is:

| Offset | Size | Meaning |
| --- | ---: | --- |
| `0` | 8 bytes | ASCII magic `DNASEWS1` |
| `8` | 4 bytes | Big-endian unsigned metadata byte length |
| `12` | bounded | UTF-8 JSON metadata |
| after metadata | source size | Original FASTA bytes, byte-for-byte |

Metadata is limited to 1 MiB and contains:

```json
{
  "version": "0.1.0",
  "filename": "sample.fasta",
  "sha256": "<64 lowercase hexadecimal characters>",
  "sourceBytes": 1234,
  "annotations": [
    { "id": "a1", "recordId": "r1", "start": 2, "end": 4, "label": "site" }
  ]
}
```

The envelope includes the source byte length so `unpackWorkspace` can reject a truncated source or unexpected trailing bytes before the application attempts restore. It also rejects bad magic, oversized metadata, invalid UTF-8/JSON, unsupported versions, invalid digests, invalid annotation metadata, and inexact lengths or incomplete file slices.

`unpackWorkspace` returns:

```js
{
  sourceBlob, // a Blob view over all original source bytes
  filename,
  sha256,
  annotations
}
```

The returned source is the entire original input, not a reconstructed sequence and not a subset of records. The export stores the current annotation set only; it deliberately does **not** store `History`'s undo/redo stacks or application-private index arrays.

## Restore gate

Each JSON object in the workspace metadata must have unique field names. This rule applies to the outer object and each nested object, including individual annotations. A repeated name makes the entire import fail, even if the values agree. Separate annotations can use the same field names.

The application must independently index `unpacked.sourceBlob` before restoring annotations. The index result must provide a digest and records:

```js
{
  sha256, // `digest` is also accepted as an alias
  sourceBytes, // optional additional length check
  records: [{ id, length, ...privateIndexFields }]
}
```

`validateRestore(unpacked, indexResult)` compares the independently calculated SHA-256 with the workspace fingerprint, validates record IDs and lengths, and then constructs a new `History` so every annotation is checked against the newly indexed records. A digest mismatch, missing digest, source-length mismatch, unknown record, cross-record/out-of-range interval, duplicate ID, or malformed field fails closed. The caller should keep the existing active workspace until this function succeeds, then replace it with the returned history.

## JSON report

`makeReport` accepts the raw fingerprint, indexed record descriptors, and current annotations. Each record must expose exact `A`, `C`, `G`, `T`, and `ambiguity` counts either in `record.counts` or supported direct count fields. The five counts must sum to the record length.

The result is a plain JSON-safe object containing:

- `version`, `filename`, and `sha256`.
- `rawFingerprint` with the SHA-256 algorithm, filename, and full hex digest.
- `coordinates: "1-based inclusive"` and explicit `rules` for canonical counts and GC.
- `identifiers.records` and `identifiers.annotations`.
- Aggregate `counts` for records, annotations, total length, A/C/G/T, ambiguity, and GC.
- A safe `records` summary containing only IDs, lengths, exact counts (including individual IUPAC symbol counts from the FASTA engine), and GC values.
- Current `annotations` with ID, record ID, inclusive coordinates, and label.

GC uses canonical bases only: numerator `G + C`, denominator `A + C + G + T`, and `percent = 100 × numerator / denominator` (0–100). It is `null` when the denominator is zero. Reports never include raw sequences, sequence strings, private index arrays, or undo/redo state.

## Validation and limits

Standalone v0.1.2 keeps workspace schema `0.1.0`. The storage envelope must fit in an exact browser byte count. The record index has a 256 MiB estimated budget. Device memory, available space and browser restrictions can limit exports earlier. Standalone v0.1.0 cannot reopen inputs larger than 8 GiB or collections above 10,000 entries. Web schema `0.2.0` requires the hosted edition.
