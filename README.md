# DNAse

**A local-first DNA FASTA workbench.** Browse records, annotate intervals without changing sequence letters, and export descriptive results that another person can check. Research preview **v0.1.0**, for research and education; not for clinical decisions.

**[Download the release](https://github.com/mikhaeelatefrizk/dnase/releases/tag/v0.1.0) · [Open hosted workbench](https://dnase.mikhaeelatef.chatgpt.site) · [Run locally without sign-in](#run-locally) · [Expected example results](docs/examples/atlas.expected.json)**

The public workbench and guide use the [portfolio](https://mikhaeelwahba.vercel.app/#projects) navigation. Choose **All projects** to return in the same theme. [Run the local app](#run-locally) from this checkout to use the code in `docs/` without an account.

![DNAse welcome screen with a gold and charcoal double helix and an Open workbench link](assets/workbench.png)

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

## What v0.1.0 supports

| Capability | Behavior |
|---|---|
| Input | Strict plain ASCII **DNA FASTA**. Multiple records, arbitrary wrapping, lowercase and all 15 IUPAC DNA symbols. Unique nonempty IDs. Raw file ceiling: **8 GiB**; up to **10,000 records**. See [exact grammar and limits](docs/core/format.md). |
| Navigation | One record at a time, 240 bases per page. Jump to any valid interval. Record-wide exact base counts and GC exclude ambiguity from the GC denominator only. |
| Annotations | Add, inspect, rename and remove labels on inclusive intervals. Supports 1,000 annotations and 1,000 session undo commands. The original sequence is read-only. |
| Portable workspace | `.dnase` contains versioned metadata **and the entire original FASTA**. Restore recalculates SHA-256 and validates record IDs and interval boundaries before replacing the active workspace. Undo history does not persist. |
| Evidence | JSON report stores app version, raw input SHA-256, calculation rules, per-record counts, GC numerator/denominator, and annotations. [Report and workspace format](docs/core/workspace-format.md). |

Not supported: FASTQ, BAM/CRAM, VCF, GenBank, GFF/BED import, compressed files, read mapping, variant calling, sequence editing, gene prediction or diagnosis. This is a descriptive workbench, not a genome-scale inference pipeline. [Next validation priorities](CHANGELOG.md).

## Data handling

The application processes the selected file in a local browser worker. It reads chunks, retains a sparse byte-offset index and renders only the requested page. No application backend, upload endpoint, cloud account or autosave. The host may see ordinary asset requests and connection metadata. On a sensitive workstation, use the local command above. Closing or refreshing the tab discards in-memory edits. Exports are **not encrypted**; a workspace includes the original file, and a report may contain sensitive identifiers or labels. A fingerprint verifies input consistency, not authorship.

Choose **Add annotation** to include a label in downloads. A draft stays with its record if you cancel an import or the new file fails validation. Switching records or replacing the workspace asks before discarding a draft. If the local reader stops, copy any draft text, export the workspace and reopen the downloaded file. Confirm the browser saved it before closing the tab.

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

`docs/core/` contains the FASTA index and workspace format. `docs/worker.js` runs the index off the UI thread. `docs/app.js` wires the sequence viewer and exports to the core. `docs/examples/` contains the public fixture and expected outputs. `tests/` and `scripts/` contain checks and benchmarks. The website serves the `docs/` directory from this repository.

[MIT license](LICENSE) · [Contributing](CONTRIBUTING.md) · [Security and privacy](SECURITY.md) · [Changelog](CHANGELOG.md)
