# Contributing

Use a feature branch and run `npm ci --ignore-scripts` and `npm run verify` on Node 22 or later. Use small, artificial fixtures; never add personal or unpublished sequences. Document changes to parsing rules, input limits, calculations, coordinate conventions and workspace compatibility. Add tests for both normal and boundary cases. Keep the distributed site self-contained: no third-party JS or fonts fetched at runtime and no data-upload endpoints.

Record benchmark inputs, units, environment and verification method with performance claims. Do not infer clinical or biological function from descriptive results. Pull requests should describe the observable change, the commands run, and known limits.
