# Third-party code

The vendored ESM files in `docs/core/vendor/` come from [`@noble/hashes` 1.8.0](https://www.npmjs.com/package/@noble/hashes/v/1.8.0). They implement incremental SHA-256 for browser files too large for whole-input Web Crypto hashing. The npm package integrity is `sha512-jCs9ldd7NwzpgXDIf6P3+NrHh9/sD6CQdxHyjQI+h/6rDNo88ypBxxz45UDuZHz9r3tNz7N/VInSVoVdtXEI4A==`. The browser crypto import in `utils.js` resolves to the bundled relative `./crypto.js`; do not fetch it from a CDN at runtime. The original [MIT notice](docs/core/vendor/NOBLE-HASHES-LICENSE.txt) is retained. SHA-256 is an integrity fingerprint, not a signature, privacy mechanism, or certification.

Playwright is a development-only browser testing tool, installed separately. It is not bundled in the workbench. The FASTA example is synthetic and ships under the project license.

## Fonts

[Hanken Grotesk](docs/fonts/hanken-OFL.txt) and [Newsreader](docs/fonts/newsreader-OFL.txt) are bundled under the SIL Open Font License 1.1. Each link opens the full copyright and license notice for that font.

## Illustration

The [decorative double helix](docs/helix.webp) on the DNAse welcome screen was generated with OpenAI. It is an illustrative engraving and does not depict an experimental structure or sequence data.

## Analysis engines (release 13)

`hosted/engines/` holds WebAssembly builds of command-line tools, used unchanged as published by [biowasm](https://github.com/biowasm/biowasm) (MIT, Copyright (c) 2019 Robert Aboukhalil) on its CDN, `https://biowasm.com/cdn/v3/<tool>/<version>/`. `scripts/fetch-engines.mjs` downloads only the browser files (`.js`, `.wasm`, `.data`), checks each against the size and MD5 that biowasm's repository records at commit [`52df41d1`](https://github.com/biowasm/biowasm/tree/52df41d13acbbad68dc618f6c956713f0bf17f20) (`biowasm.sizes.json`, `biowasm.manifest.json`), and records its URL, SHA-256 and size in `hosted/engines/engines.json`; `node scripts/fetch-engines.mjs --verify` checks them again. Each tool's own licence is kept beside it as `LICENSE.txt`, taken from the tool's repository at the commit its release tag points to. `hosted/engine-runner.js` loads nothing that `engines.json` does not list.

| Engine | Version | Licence | Upstream source | Browser build |
|---|---|---|---|---|
| samtools | 1.25 | MIT | [samtools/samtools](https://github.com/samtools/samtools) tag `1.25` (`7162950d`) | `biowasm.com/cdn/v3/samtools/1.25/` |
| bcftools | 1.25 | MIT (from MIT/Expat or GPL-3.0; see below) | [samtools/bcftools](https://github.com/samtools/bcftools) tag `1.25` (`09795cc2`) | `biowasm.com/cdn/v3/bcftools/1.25/` |
| htslib: bgzip, tabix, htsfile | 1.25 | MIT AND BSD-3-Clause | [samtools/htslib](https://github.com/samtools/htslib) tag `1.25` (`20b9f2a8`) | `biowasm.com/cdn/v3/htslib/1.25/` |
| bedtools | 2.31.0 | MIT | [arq5x/bedtools2](https://github.com/arq5x/bedtools2) tag `v2.31.0` (`333405a2`) | `biowasm.com/cdn/v3/bedtools/2.31.0/` |
| minimap2 (and minimap2-simd) | 2.31 | MIT | [lh3/minimap2](https://github.com/lh3/minimap2) tag `v2.31` (`3c28777e`) | `biowasm.com/cdn/v3/minimap2/2.31/` |
| seqkit | 2.14.0 | MIT | [shenwei356/seqkit](https://github.com/shenwei356/seqkit) tag `v2.14.0` (`facf0f71`) | `biowasm.com/cdn/v3/seqkit/2.14.0/` |
| gffread | 0.12.7 | MIT | [gpertea/gffread](https://github.com/gpertea/gffread) tag `v0.12.7` (`5647f076`) | `biowasm.com/cdn/v3/gffread/0.12.7/` |

- bcftools is offered under MIT/Expat or the GPL, and the GPL governs builds that link the GNU Scientific Library. biowasm's recipe (`tools/bcftools/compile.sh` at the commit above) configures without `--enable-libgsl`, so the MIT/Expat terms apply.
- htslib is MIT/Expat, except its `cram/` code, which is under a Modified 3-Clause BSD licence. The samtools and bcftools builds contain htslib 1.25.
- What else the builds contain, according to biowasm's recipes: zlib and bzip2 (Emscripten ports) and liblzma from xz 5.2.5 in the htslib-based tools; SIMDe v0.8.2 (MIT) in the non-SIMD minimap2; gclib v0.12.8 ([gpertea/gclib](https://github.com/gpertea/gclib), Artistic-2.0, linked into gffread as a library); the Emscripten runtime (MIT or NCSA) with musl libc (MIT) and, for C++ tools, libc++ (Apache-2.0 WITH LLVM-exception).
- seqkit is a Go program run through biowasm's WASI shim. It contains the Go runtime and standard library (BSD-3-Clause) and the Go modules in seqkit's `go.mod` at v2.14.0, mostly under MIT, BSD-2-Clause, BSD-3-Clause, Apache-2.0 or the Unlicense, plus [golang/freetype](https://github.com/golang/freetype) (FreeType License, chosen from its FreeType-or-GPL-2.0 terms: portions of this software are copyright The FreeType Project, www.freetype.org), [ajstarks/svgo](https://github.com/ajstarks/svgo) (Creative Commons Attribution) and the Liberation Serif font (SIL Open Font License 1.1).
- Not included: kalign 3.3.1. At tag v3.3.1 its `COPYING` is the GNU GPL version 3 and its README says "version 3 of the License, or (at your option) any later version", so it is not permissively licensed. kalign is Apache-2.0 from v4.0.0.
