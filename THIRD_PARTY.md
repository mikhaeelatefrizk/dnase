# Third-party code

The vendored ESM files in `docs/core/vendor/` come from [`@noble/hashes` 1.8.0](https://www.npmjs.com/package/@noble/hashes/v/1.8.0). They implement incremental SHA-256 for browser files too large for whole-input Web Crypto hashing. The npm package integrity is `sha512-jCs9ldd7NwzpgXDIf6P3+NrHh9/sD6CQdxHyjQI+h/6rDNo88ypBxxz45UDuZHz9r3tNz7N/VInSVoVdtXEI4A==`. The browser crypto import in `utils.js` resolves to the bundled relative `./crypto.js`; do not fetch it from a CDN at runtime. The original [MIT notice](docs/core/vendor/NOBLE-HASHES-LICENSE.txt) is retained. SHA-256 is an integrity fingerprint, not a signature, privacy mechanism, or certification.

Playwright is a development-only browser testing tool, installed separately. It is not bundled in the workbench. The FASTA example is synthetic and ships under the project license.

## Fonts

[Hanken Grotesk](docs/fonts/hanken-OFL.txt) and [Newsreader](docs/fonts/newsreader-OFL.txt) are bundled under the SIL Open Font License 1.1. Each link opens the full copyright and license notice for that font.

## Illustration

The [decorative double helix](docs/helix.webp) on the DNAse welcome screen was generated with OpenAI. It is an illustrative engraving and does not depict an experimental structure or sequence data.
