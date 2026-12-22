# Third-party code

The vendored ESM files in `docs/core/vendor/` come from [`@noble/hashes` 1.8.0](https://www.npmjs.com/package/@noble/hashes/v/1.8.0). They implement incremental SHA-256 for browser files too large for whole-input Web Crypto hashing. The npm package integrity is `sha512-jCs9ldd7NwzpgXDIf6P3+NrHh9/sD6CQdxHyjQI+h/6rDNo88ypBxxz45UDuZHz9r3tNz7N/VInSVoVdtXEI4A==`. The browser crypto import in `utils.js` resolves to the bundled relative `./crypto.js`; do not fetch it from a CDN at runtime. The original [MIT notice](docs/core/vendor/NOBLE-HASHES-LICENSE.txt) is retained. SHA-256 is an integrity fingerprint, not a signature, privacy mechanism, or certification.

Playwright is a development-only browser testing tool, installed separately. It is not bundled in the workbench. The FASTA example is synthetic and ships under the project license.

## Fonts

[Hanken Grotesk](docs/fonts/hanken-OFL.txt) and [Newsreader](docs/fonts/newsreader-OFL.txt) are bundled under the SIL Open Font License 1.1. Each link opens the full copyright and license notice for that font.

## Illustration

The [decorative double helix](docs/helix.webp) on the DNAse welcome screen was generated with OpenAI. It is an illustrative engraving and does not depict an experimental structure or sequence data.

## Data sources and reference checks

DNAse's JavaScript in `hosted/core/genbank.js`, `align.js` and the table reader in `matrices.js` is project code. The embedded tables retain the headers from the [NCBI BLAST matrix collection](https://ftp.ncbi.nlm.nih.gov/blast/matrices/), National Center for Biotechnology Information, U.S. National Library of Medicine. The table sources are BLOSUM45 and BLOSUM62 ([Henikoff and Henikoff, 1992](https://pmc.ncbi.nlm.nih.gov/articles/PMC50453/)), PAM250 (Dayhoff, Schwartz and Orcutt, *Atlas of Protein Sequence and Structure*, 1978, pp. 345–352) and NUC.4.4 (Todd Lowe, 1992).

`tests/cores/data/sources.json` records the public NCBI record identifiers, source URLs and SHA-256 checksums for the downloaded test files and tables. See [NCBI policies and disclaimers](https://www.ncbi.nlm.nih.gov/home/about/policies/). NCBI imposes no use or distribution restrictions of its own on molecular database records. Contributors may retain rights. DNAse's license covers its own code.

The core tests also include synthetic and hand-written examples. The web test fixtures come from the DNAse release 12 test suite. [Biopython](https://pubmed.ncbi.nlm.nih.gov/19304878/) provided reference values for both suites. It is a development tool and is not bundled in the website.
