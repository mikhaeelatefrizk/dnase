# DNAse

**A local-first DNA FASTA workbench.** Browse records, annotate intervals without changing sequence letters, and export descriptive results that another person can check. The standalone release is **v0.1.2**. Use DNAse for research and education only. Do not use it for clinical decisions.

**[Download the release](https://github.com/mikhaeelatefrizk/dnase/releases/tag/v0.1.2) · [Open hosted workbench](https://dnase.vercel.app) · [Sequence tools](https://dnase.vercel.app/tools) · [Run locally without sign-in](#run-locally) · [Expected example results](docs/examples/atlas.expected.json)**

The public workbench and guide use the [portfolio](https://mikhaeelwahba.vercel.app/#projects) navigation. Choose **All projects** to return in the same theme. [Run the local app](#run-locally) from this checkout to use the code in `docs/` without an account.

![DNAse welcome screen with a gold and charcoal double helix and an Open workbench link](assets/workbench.png)

## Independent review

Qualified reviewers can [submit a scoped review](https://github.com/mikhaeelatefrizk/dnase/issues/new?template=independent-review.md) of the [hosted build](https://dnase.vercel.app/release.json). The form is public. Use synthetic examples and omit all identifying or sensitive data. Record the independent reference and acceptance criterion before testing. Automated checks and development fixtures alone do not establish independent scientific validation. DNAse is for research and education.

## Choose your edition

Both workbenches are free and work without sign-in. The hosted web edition is at [dnase.vercel.app](https://dnase.vercel.app) and its source is kept in [`hosted/`](hosted). The [hosted guide](https://dnase.vercel.app/guide) describes it. Its [release manifest](https://dnase.vercel.app/release.json) lists the SHA-256 and size of every published file.

**Release 13** adds [GenBank inspection](https://dnase.vercel.app/tools#inspect) for plain files and [comparison of two sequences](https://dnase.vercel.app/tools#compare). Processing stays in the browser. The JSON report contains identifiers and issue details. The text alignment includes the compared letters. Both are optional local downloads. See the [guide](https://dnase.vercel.app/guide#tools) for limits and [HOSTED.md](HOSTED.md) for release checks. This edition does not distribute third-party WebAssembly engines.

Release 12 of the web edition added a **Sequence tools** page (streaming statistics for plain or gzip-compressed FASTA and FASTQ files; motif positions; k-mers; FASTQ quality; FASTQ to FASTA; FASTA clean-up and filtering; and, for a pasted sequence, reverse complement, translation in 12 genetic codes, open reading frames, restriction sites, GC skew, molecular weight and melting temperature). The workbench gains motif search on both strands, interval tools, BED and GFF3 export and import, and a record table. Results are descriptive and not for clinical use.

| Feature | Hosted web edition | GitHub release |
| --- | --- | --- |
| Version | Release 13, build `dnase-web-20261223.15` | Standalone v0.1.2 |
| Workspace and report schema | `0.2.0` | `0.1.0` |
| Keeping work | Optional browser draft and portable exports | In-memory session and portable exports |
| Opening a workspace | Reads both schemas | Use `0.1.0` files |

Keep the original file and an older backup if you rely on the standalone release. A new web export uses schema `0.2.0` even after you open an older file. The web edition can check the saved notes and file details in new exports. Schema `0.1.0` stores a checksum for the original file only. Review its notes after opening. Standalone v0.1.2 rejects repeated JSON field names in the same workspace object, including inside a note. If an import fails, keep your current work open and try a fresh export.

## Check large files in the browser

The hosted [Large files](https://dnase.vercel.app/files) page accepts any file type your browser can read. Browse a small byte range or preview the start of UTF-8 text, CSV and TSV. Gzip and bgzip are decompressed on the device. VCF, SAM headers, BED and GFF3 samples are summarised; BAM, CRAM and BCF are recognised but not decoded. A sample can stop mid-row.

Choose **Calculate checksums** to read every original byte in chunks of up to 2 MiB. Save the list as JSON or as a SHA256SUMS file that `sha256sum -c` accepts, select the copies, calculate their checksums and compare against the saved list. JSON lists omit filenames by default. SHA256SUMS files always include them. The comparison counts duplicate files and accepts renamed copies. Keep the original files. A checksum list cannot restore them.

To check a MediaGrab download after copying it, select just that file on the Large files page and calculate its checksum. Compare it with the original MediaGrab JSON receipt. Both the exact byte count and SHA-256 must match, even if you renamed the file. Keep the receipt separately. It is unsigned and cannot prove who made the file or when it was checked.

An empty file must still pass a browser read before it receives a checksum. If a file is unavailable, select it again. A check applies to the selected snapshot. Select the files again for a fresh check after changing them on disk.

For JSON lists, use plain unsigned decimal digits for the version and known sizes in bytes. The version is `1` and the largest accepted size is `9007199254740991`. A size of `null` means unknown. Signed values, decimals and exponents are rejected before rounding could change their meaning. These rules do not restrict punctuation in filenames.

The queue stays in this tab. **Pause** keeps your place. If the current file finishes first, the queue waits before starting the next one. **Stop** keeps completed checksums. The next run starts the unfinished file from the beginning. If a file cannot be read, choose **Show unreadable file** to find its row, then **Select again** to choose a readable copy. Browser and device limits apply.

On Windows, an earlier build of the hosted file tools was tested locally with a 9 GiB + 113 byte punctuation file in Chromium, WebKit and Firefox. All three SHA-256 results matched an independent disk read. This measures file handling. The hosted workbench reads files in chunks. For long collections use **Go to** with a record number or exact ID. The menu and table each display up to 100 records at once.

## Try it in one minute

1. Open the workbench. The bundled `atlas.fasta` loads automatically; its three records are illustrative, not an organism or a biological prediction.
2. Under **Annotations**, choose **Ambiguity window** on `atlas-01`. Bases 171–174 are `NNRY`. Coordinates are **1-based and inclusive** everywhere.
3. Select `denominator-check`. Its sequence is `ACGTNNGC`: **8 bases**, **6 canonical**, **2 ambiguous**, and **66.67% GC** (four G/C bases divided by six A/C/G/T bases). `ambiguity-check` deliberately has no canonical bases: GC is undefined, shown as **N/A** and exported as `null`.
4. Add a label, undo and redo it, then **Export workspace**. Reopen the `.dnase` file to restore the original FASTA bytes and annotations. **Export report** writes a separate JSON record of the calculation, without the raw sequence.

## Run locally

Download a release source archive or clone this repository. No package install, API keys or framework build is required to run the app. With Python 3 installed:

```sh
git clone https://github.com/mikhaeelatefrizk/dnase.git
cd dnase
python3 -m http.server 3000 --bind 127.0.0.1 --directory docs
```

Open `http://127.0.0.1:3000/` in a modern browser. Use localhost or HTTPS, not `file://`. All JavaScript, CSS and example data ship in `docs/`. Once downloaded, a local static server works without internet access. The hosted page needs a connection to load or reload; there is no service-worker offline cache.

## What standalone v0.1.2 supports

| Capability | Behavior |
|---|---|
| Input | Strict plain ASCII **DNA FASTA**. Multiple records, arbitrary wrapping, lowercase and all 15 IUPAC DNA symbols. Unique nonempty IDs. The estimated record index budget is **256 MiB**. Use **Go to** for a record number or exact ID. See [exact grammar and limits](docs/core/format.md). |
| Navigation | One record at a time, 240 bases per page. Jump to any valid interval. Record-wide exact base counts and GC exclude ambiguity from the GC denominator only. |
| Annotations | Add, inspect, rename and remove labels on inclusive intervals. Supports 1,000 annotations and 1,000 session undo commands. The original sequence is read-only. |
| Portable workspace | `.dnase` contains versioned metadata **and the entire original FASTA**. Restore recalculates SHA-256 and validates record IDs and interval boundaries before replacing the active workspace. Undo history does not persist. |
| Evidence | JSON report stores the format version, raw input SHA-256, calculation rules, per-record counts, GC numerator/denominator, and annotations. [Report and workspace format](docs/core/workspace-format.md). |

Not supported: FASTQ, BAM/CRAM, VCF, GenBank, GFF/BED import, compressed files, read mapping, variant calling, sequence editing, gene prediction or diagnosis. This is a descriptive workbench, not a genome-scale inference pipeline. [Next validation priorities](CHANGELOG.md).

## Data handling

**On either edition**, the browser reads the file locally. The web host can see ordinary page requests and connection metadata. Both editions use a 256 MiB estimated index budget. Longer headers take more space. The web edition verifies original workbench reports up to 320 MiB and accepts checksum lists up to 32 MiB. The read-only inspector accepts metadata reports up to 128 MiB. It preserves full parsed identifiers in downloads and marks shortened previews. A standalone report lacks a report checksum. Its structure can be checked, but its contents remain unverified. Browser and device resources may constrain both tools earlier. The older standalone v0.1.0 cannot reopen files above 8 GiB or 10,000 records. Keep your original file. In the web edition, you can also save a separate notes file. In the standalone edition, save a workspace to keep your notes.

**On the hosted site**, select **Remember this draft** on a trusted device to keep one unencrypted draft of up to 1 MiB in this browser profile. It stores saved notes, the unfinished label, selection and file checksum. Keep the matching original file. Pausing leaves the stored copy in place. **Remove draft** clears that copy and leaves your open work and downloads intact. Clearing site data can erase the draft.

The optional account and feedback link opens Evidarium. Signing in cannot sync or restore DNAse files or drafts. See [privacy and account details](SECURITY.md).

**Before closing or sharing**, choose **Add annotation** for any label you want in a download. Export a workspace and confirm that the browser saved it. On the hosted site, use **Verify download** to check the copy against the open work. Both downloads are unencrypted. A workspace contains the entire original file. A report can expose filenames, identifiers and notes. Review both before sharing.

## Verify the release

Use Node.js **22 or 24** for automated checks. The browser runtime has no network package dependencies. The small MIT-licensed SHA-256 implementation from [noble-hashes](https://github.com/paulmillr/noble-hashes) is vendored with [its notice](docs/core/vendor/NOBLE-HASHES-LICENSE.txt).

```sh
npm ci --ignore-scripts
npm run verify
npm run benchmark
```

The suite covers malformed FASTA, case and line endings, position lookup, annotation boundaries, undo/redo, worker failures, workspace metadata, calculation units, the independent expected example and a real 64 MiB file. See [validation and scale](VALIDATION.md) for the separate 8 GiB release test and reproduction instructions.

The [verification workflow](.github/workflows/verify.yml) defines Node 22 and 24 checks, an independent Python fixture check and a Chromium smoke test for pull requests, pushes to `main` and manual runs. The 8 GiB test remains opt-in.

## Source map

`docs/core/` contains the FASTA index and workspace format. `docs/worker.js` runs the index off the UI thread. `docs/app.js` wires the sequence viewer and exports to the core. `docs/examples/` contains the public fixture and expected outputs. `tests/` and `scripts/` contain checks and benchmarks. The local command serves `docs/` from this checkout. The hosted edition is maintained separately.

[MIT license](LICENSE) · [Contributing](CONTRIBUTING.md) · [Security and privacy](SECURITY.md) · [Changelog](CHANGELOG.md)
