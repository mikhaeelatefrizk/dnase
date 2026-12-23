# DNAse portable workspace and report format

This guide applies to hosted build `dnase-web-20261223.15`. The schema is `0.2.0`. Build and schema identify different things. A file's creation time comes from the device clock. Treat it as a convenience for identifying copies.

**Keep private copies private.** These downloads are unencrypted. Checksums can detect accidental changes. Someone able to rewrite a file can also regenerate its checksums. A passing check cannot establish authorship, independent validation, scientific accuracy or a trusted timestamp.

## What a backup contains

| Item | Workspace | JSON report |
| --- | --- | --- |
| Original bytes | Entire original | Omitted |
| Original filename and SHA-256 fingerprint | Included | Included |
| Saved annotations and identifiers | Included | Included |
| Unfinished label and current screen selection | Omitted | Omitted |
| Undo history, device drafts and account details | Omitted | Omitted |
| Recovery of the open work | Supported after verification | Unsupported |

Exporting preserves saved annotations in order. An unfinished label must be added before export. An optional local draft is separate and cannot replace a portable workspace.

## Binary container

| Offset | Encoding |
| --- | --- |
| 0–7 | Eight ASCII bytes `DNASEWS1` |
| 8–11 | Four-byte unsigned big-endian metadata length |
| 12 onward | Exactly that many bytes of UTF-8 JSON metadata, at most 1 MiB |
| Following metadata | The original bytes, exactly `sourceBytes` long. The total container size including the header must be a safe integer. Web builds before Release 13 build 2 and standalone v0.1.0 have an 8 GiB source limit |

The framing remains unchanged. New metadata uses the following key order. Placeholder strings illustrate the format.

```json
{
  "version": "0.2.0",
  "build": "dnase-web-20261223.15",
  "createdUTC": "2026-12-16T01:23:45.000Z",
  "filename": "example.txt",
  "sha256": "<64 lowercase hexadecimal characters>",
  "sourceBytes": 8,
  "annotations": [
    { "id": "mark-1", "recordId": "row-1", "start": 1, "end": 2, "label": "Read later" }
  ],
  "integrity": {
    "algorithm": "SHA-256",
    "digest": "<64 lowercase hexadecimal characters>"
  }
}
```

The actual binary header uses compact `JSON.stringify` output with no indentation, padding or byte-order mark. The new reader rejects duplicate fields, unexpected fields and alternate encodings of checked metadata. The example above has extra whitespace for readability.

Basenames are limited to 512 UTF-8 bytes, identifiers to 128 and labels to 160. Up to 1,000 annotations may be stored. Each annotation has a unique ID, a record ID, an ordered 1-based inclusive range and a label. It may also have `"strand": "+"` or `"strand": "-"` as its last key. The key is left out when the strand is not stated, so omitting it preserves the earlier field order. Readers can still reject files that exceed their size or record limits. Web builds before release 12 can report an integrity error on a workspace with a strand. They do not support separate notes files. Earlier report readers have not been checked for compatibility with this version. A new or renamed label must contain at least one visible character; spaces, zero-width characters and filler characters alone are refused. The Arabic, Syriac and Kaithi number and abbreviation signs (U+0600 to U+0605, U+06DD, U+070F, U+0890, U+0891, U+08E2, U+110BD, U+110CD) are format characters that draw a glyph, and count as visible. Labels already stored in a file stay readable. The range must fit its record. Record membership is checked during restoration. Filenames cannot contain path separators or a drive prefix. The text fields support ordinary Unicode including Arabic.

## Notes file

When the original file can no longer be read, a workspace cannot be written, because a workspace embeds the original bytes. `packNotes({ filename, sha256, sourceBytes, annotations, createdUTC })` returns a JSON object with the annotations and the file identity only. The workbench saves it as `<name>.dnase-notes.json`.

```json
{
  "kind": "dnase-notes",
  "version": "0.2.0",
  "build": "<producer build>",
  "createdUTC": "2026-12-16T01:23:45.000Z",
  "filename": "example.txt",
  "sha256": "<64 lowercase hexadecimal characters>",
  "sourceBytes": 8,
  "annotations": [
    { "id": "mark-1", "recordId": "row-1", "start": 1, "end": 2, "label": "Read later" }
  ],
  "integrity": { "algorithm": "SHA-256", "digest": "<64 lowercase hexadecimal characters>" }
}
```

The digest uses the scope `dnase.notesfile.v1` over the object with `integrity` omitted. `readNotes(parsed)` requires exactly these keys in this order and a matching digest. `attachNotes(history, notes, indexResult, sourceBytes)` adds the annotations to an open `History` only when the SHA-256 and byte length equal those of the open file and every annotation fits its record. An annotation whose `id` is already open is never added. When its record, range, strand and label equal the open one it is counted in `skipped`. When they differ it is returned in `different` with both versions, the open one is kept, and the workbench says so and names both. Each added annotation is an ordinary undoable edit. A notes file cannot be opened on its own and is not a backup of the sequence.

## BED and GFF3

Annotations can leave and enter as plain feature files. These hold no sequence and no checksum, and they are not backups.

| | BED | GFF3 |
| --- | --- | --- |
| Coordinates | 0-based start, end not included | 1-based, end included |
| Annotation 1–10 is written as | `0` and `10` | `1` and `10` |
| Columns written | record, start, end, label, `0`, strand | record, `DNAse`, `sequence_feature`, start, end, `.`, strand, `.`, `ID=…;Name=…` |
| Strand not stated | `.` | `.` |

`toBed(annotations)` writes one tab-separated line per annotation and no header. Labels are written as they are. A label can contain spaces, which a tool that splits BED on any whitespace will misread. `toGff3(annotations, records)` starts with `##gff-version 3` and one `##sequence-region` line per record that has an annotation. In column 1 every character outside `a-zA-Z0-9.:^*$@!+_?-|` is percent-encoded. In column 9 the tab, line ends, other control characters and `%`, `;`, `=`, `&` and `,` are percent-encoded. Other characters, including spaces and non-ASCII text, are written as UTF-8.

`parseFeatures(text, { format, records, existing })` reads up to 8 MiB of BED or GFF3 text without changing the current annotations. It returns the `annotations` to add and the number of feature lines read in `features`.

`skippedCount` counts every skipped line. `skipped` holds the line number and reason for the first 10,000 skipped lines, which supply the grouped summary. Further skipped lines still count, and the reader continues looking for usable rows.

If the limit of 1,000 annotations, including existing ones, prevents the next line from being read, `stopped` is then `{ line, reason }` with reason `limit`. The first unread line is `line`. Unread lines do not count as skipped. Otherwise `stopped` is `null`.

Blank lines and lines starting with `#` are ignored, as are BED `track` and `browser` lines. GFF3 must start with `##gff-version 3`, and reading stops at `##FASTA`. A line is skipped when its record is not in the open file, when its end is past the last base of the record, when the range is empty or not numeric, when the strand column is not valid, when the name cannot be a label, or when the same record, range, strand and label is already present. BED uses column 4 as the label, or `BED line N` when it is missing. GFF3 uses `Name`, then `ID`, then the type in column 3. Strands `+` and `-` are kept; `.` and `?` become not stated. Score, phase, source and every other attribute are not kept. Each line that is kept gets a new ID. `bedInexact(annotations)` returns the annotations whose label BED cannot carry exactly: a label that is only `.`, which reads back as an unnamed feature, and a label with spaces at its ends, which reads back trimmed.

## Three distinct checks

1. **Input fingerprint.** `sha256` covers only the original bytes. The caller must recompute it independently when reading the source. The packing function uses the supplied fingerprint and does not read the whole source into memory.
2. **Saved metadata.** The embedded digest covers the payload with `integrity` omitted. For a workspace the payload includes the filename, original hash, byte length, build, schema, creation time and ordered annotations. For a JSON report the payload includes all exported report fields. Standard JSON indentation in a report is harmless. Keep its exported property order when comparing digests.
3. **Current revision.** Use `workspaceRevision` to compare the open file and saved notes to a backup. Its payload uses the fixed key order `filename`, `sha256`, `sourceBytes`, `annotations`. This excludes build, time and other session state so identical content compares equal across exports. Changing the filename, the fingerprint, length, annotation order, coordinates or saved text changes the revision.

For each metadata, report or revision digest, respectively, encode `JSON.stringify([scope, payload])` as UTF-8, hash those bytes with SHA-256 and encode the result in lowercase hexadecimal. The scopes are `dnase.workspace.v1`, `dnase.report.v1` and `dnase.notes.v1`. Preserve Unicode code points and the annotation field order in the example. This is a format-specific encoding.

## Reading and restoring

- `packWorkspace(blob, { filename, sha256, annotations, createdUTC })` returns a Blob. The optional timestamp defaults to the current UTC instant with millisecond precision. A fixed value supports repeatable tests.
- `await unpackWorkspace(blob)` checks framing, metadata and stored length. It returns `sourceBlob`, `filename`, `sha256`, `annotations`, `sourceBytes`, `version`, `build`, `createdUTC`, `revision` and `metadataIntegrity`.
- `metadataIntegrity` is `verified` for intact checked metadata or `legacy-unchecked` for a readable older envelope. An invalid new digest causes an error. The reader never falls back to an older schema after a failed checksum.
- `packCheckedWorkspace(sourceBlob, check, options)` is the only way the workbench writes a workspace. `check` is the result of `sourceSnapshot()` in `fasta.js` for the same Blob. Without a matching check nothing is written. When the check kept the bytes it hashed, the workspace is built from that copy.
- `validateRestore(unpacked, indexResult)` checks the independently computed fingerprint, optional source length and record boundaries. It returns a new `History`. Keep the open work unchanged until all checks pass.
- `workspaceRevision({ filename, sha256, sourceBytes, annotations })` computes the current digest synchronously. Only compare it to the unloaded copy's `revision` after verifying the original bytes. Distinguish a valid different revision from damaged metadata.
- `History` exposes snapshots through `items` and `entries`. The current session supports `add`, `addAll`, `rename`, `remove`, `undo` and `redo`. `add` and `rename` remove spaces at the start and end of the label. `addAll(annotations, source)` adds every annotation of one import as a single step, with labels as given. The history holds 1,000 steps, and `dropped` counts the oldest steps that were dropped to make room and can no longer be undone. `undoTarget` and `redoTarget` describe the edit that the next `undo` or `redo` would act on, including its record. A subsequent import does not recreate command history.

## JSON reports

`makeReport(input, annotations)` preserves the existing summary fields and adds `build`, `createdUTC`, `sourceBytes`, `revision` and `integrity`. Each entry in `records` carries `description`, the FASTA header text after the identifier, when the index supplied one. Reports written before this field existed still verify. Pass `input.sourceBytes` for a comparable revision. Both length and revision are `null` if omitted. A test may pass `input.createdUTC`.

`verifyReportIntegrity(parsedReport)` accepts an already parsed JSON object. It returns `verified` or `legacy-unchecked` and throws on an invalid check. It verifies the envelope and checksum. It cannot verify the original bytes or recompute the report's conclusions. It does not restore a workspace.

Workbench reports can be up to 320 MiB. The checker reads original exports over 32 MiB in 256 KiB chunks. For web reports it checks the saved revision and checksum. All exports must keep the field order and representation used by DNAse. Duplicate fields are rejected. Formatting a copy in another application can make verification fail. Keep the original download.

Standalone reports in schema `0.1.0` have no saved report checksum. At every file size, the reader checks the older envelope, record and annotation IDs, lengths and note references within the standalone 256 MiB index budget. It labels a readable copy `legacy-unchecked`. Missing or damaged integrity fields in a `0.2.0` report cause verification to fail. Keep the original file and inspect the notes before relying on an older copy.

## Older copies

The web edition accepts schema `0.1.0` workspaces that pass current checks. Their stored fingerprint still protects the original bytes when independently verified. Earlier metadata has no checksum, so a structurally valid change to a label may be impossible to detect. The reader returns `null` for missing build and timestamp and computes a comparison revision from the data it found. Keep the original, inspect the notes and save a new copy. Older readers may reject schema `0.2.0`.
