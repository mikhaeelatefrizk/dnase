# DNAse web release

The visitor-facing source is in `hosted/`. The downloadable standalone edition in `docs/` has a separate version. All web processing runs on the visitor’s device. Use synthetic, non-sensitive input for QA.

## Reproduce the web release

Use Node 24 for the web suite. The older standalone checks also run on Node 22. Run these commands from the repository root.

```sh
npm ci --ignore-scripts --no-audit --no-fund
npm run verify
npm run test:release
python -m pip install -r scripts/browser-requirements.txt
python -m playwright install chromium firefox webkit
python -B scripts/web_ui_smoke.py --root .release/site
python -B scripts/web_tools_smoke.py --root .release/site
python -B scripts/web_lifecycle_smoke.py --root .release/site
python -B scripts/web_records_smoke.py --root .release/site
python -B scripts/web_records_smoke.py --root .release/site --wide --engine chromium
```

For a change to a hosted file, run `npm run release:build` first and review the generated `hosted/release.json`. The read-only manifest check in `npm run test:release` stages a verified copy under `.release/site`, normalizes line endings in published text and preserves binary bytes. It fails if the checked-in manifest is stale. Build identifiers and schema versions are independent. Keep timing data associated with its original build.

The staging directory must be absent, empty, or an intact previous output with the same inventory. When the inventory changes, choose a new empty folder ending in `site` with `DNASE_RELEASE_OUT`, or preserve the old staging folder elsewhere first. Never point staging at source or a folder with unrelated files.

## Publish and verify

Use the tested commit on main and only the files in `.release/site` for the existing Vercel project `dnase`. Its generated `vercel.json` controls clean URLs and headers. Keep repository metadata, drafts, external engines, credentials and all test inputs out of the public tree. Adding a file requires a review of its purpose, license, name and type before entering it in the release inventory.

Check the build and all file sizes and SHA-256 values at [the public manifest](https://dnase.vercel.app/release.json). For HTML use the clean paths `/`, `/tools`, `/files` and `/guide`. Run each browser check with `--public` in place of the local root. The UI script checks recovery in disposable profiles and simulates an offline example. The tools script exercises real workers on synthetic inputs. The lifecycle script uses synthetic worker responses to exercise cancellation, timeouts and stale replies. The records script checks large synthetic collections including a late annotation, draft recovery, workspace and report downloads, duplicate rejection and full inspector pagination. The engine names Chromium, Firefox and WebKit refer to software browsers.

The GitHub jobs verify changes. Production promotion is a separate action. On a mismatch, retain the failing evidence and roll back to the last verified deployment before preparing a fix. Never use a passing branch run as proof of publication.
