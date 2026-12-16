# DNAse portable workspace and report format

This guide applies to hosted build `dnase-web-20261216.1`. The schema is `0.2.0`. Build and schema identify different things. A file's creation time comes from the device clock. Treat it as a convenience for identifying copies.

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
| Following metadata | The original bytes, exactly `sourceBytes` long, at most 8 GiB |

The framing remains unchanged. New metadata uses the following key order. Placeholder strings illustrate the format.

```json
{
  "version": "0.2.0",
  "build": "dnase-web-20261216.1",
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

Basenames are limited to 512 UTF-8 bytes, identifiers to 128 and labels to 160. Up to 1,000 annotations may be stored. Each annotation has a unique ID, a record ID, an ordered 1-based inclusive range and a label. The range must fit its record. Record membership is checked during restoration. Filenames cannot contain path separators or a drive prefix. The text fields support ordinary Unicode including Arabic.

## Three distinct checks

1. **Input fingerprint.** `sha256` covers only the original bytes. The caller must recompute it independently when reading the source. The packing function uses the supplied fingerprint and does not read the whole source into memory.
2. **Saved metadata.** The embedded digest covers the payload with `integrity` omitted. For a workspace the payload includes the filename, original hash, byte length, build, schema, creation time and ordered annotations. For a JSON report the payload includes all exported report fields. Standard JSON indentation in a report is harmless. Keep its exported property order when comparing digests.
3. **Current revision.** Use `workspaceRevision` to compare the open file and saved notes to a backup. Its payload uses the fixed key order `filename`, `sha256`, `sourceBytes`, `annotations`. This excludes build, time and other session state so identical content compares equal across exports. Changing the filename, the fingerprint, length, annotation order, coordinates or saved text changes the revision.

For each metadata, report or revision digest, respectively, encode `JSON.stringify([scope, payload])` as UTF-8, hash those bytes with SHA-256 and encode the result in lowercase hexadecimal. The scopes are `dnase.workspace.v1`, `dnase.report.v1` and `dnase.notes.v1`. Preserve Unicode code points and the annotation field order in the example. This is a format-specific encoding.

## Reading and restoring

- `packWorkspace(blob, { filename, sha256, annotations, createdUTC })` returns a Blob. The optional timestamp defaults to the current UTC instant with millisecond precision. A fixed value supports repeatable tests.
- `await unpackWorkspace(blob)` checks framing, metadata and stored length. It returns `sourceBlob`, `filename`, `sha256`, `annotations`, `sourceBytes`, `version`, `build`, `createdUTC`, `revision` and `metadataIntegrity`.
- `metadataIntegrity` is `verified` for intact checked metadata or `legacy-unchecked` for a readable older envelope. An invalid new digest causes an error. The reader never falls back to an older schema after a failed checksum.
- `validateRestore(unpacked, indexResult)` checks the independently computed fingerprint, optional source length and record boundaries. It returns a new `History`. Keep the open work unchanged until all checks pass.
- `workspaceRevision({ filename, sha256, sourceBytes, annotations })` computes the current digest synchronously. Only compare it to the unloaded copy's `revision` after verifying the original bytes. Distinguish a valid different revision from damaged metadata.
- `History` exposes snapshots through `items` and `entries`. The current session supports `add`, `rename`, `remove`, `undo` and `redo`. A subsequent import does not recreate command history.

## JSON reports

`makeReport(input, annotations)` preserves the existing summary fields and adds `build`, `createdUTC`, `sourceBytes`, `revision` and `integrity`. Pass `input.sourceBytes` for a comparable revision. Both length and revision are `null` if omitted. A test may pass `input.createdUTC`.

`verifyReportIntegrity(parsedReport)` accepts an already parsed JSON object. It returns `verified` or `legacy-unchecked` and throws on an invalid check. It verifies the envelope and checksum. It cannot verify the original bytes or recompute the report's conclusions. It does not restore a workspace.

## Older copies

Valid `0.1.0` workspaces remain readable. Their stored fingerprint still protects the original bytes when independently verified. Earlier metadata has no checksum, so a structurally valid change to a label may be impossible to detect. The reader returns `null` for missing build and timestamp and computes a comparison revision from the data it found. Keep the original, inspect the notes and save a new copy. Older readers may reject schema `0.2.0`.
