# DNAse web release

The visitor-facing edition lives in `hosted/`. Edit that directory to change the website. The independently downloadable edition still lives in `docs/`. Update both when a change applies to both editions.

`npm ci --ignore-scripts` followed by `npm run verify` runs the original checks and the hosted checks. The browser job in Verify DNAse checks the standalone build. Hosted checks cover links, scripts, the worker and draft storage. A green check is necessary for release and by itself does not confirm the live address was updated.

The publishing step must use the latest tested push to main. Stage a clean copy of `hosted/` as `dist/`, set GITHUB_SHA to its full source commit, run `node scripts/check-hosted.mjs dist --write` then `node scripts/check-hosted.mjs dist --verify`. Publish only those static files to the existing DNAse Site, preserving its manifest and URL. Verify /release.json, /, /guide and /files. Revert an unwanted change in Git and submit the revert to the same checks.

No credentials or user files belong in this directory. Browser drafts stay on the original origin.
