# Wiggle data verification

Run `npm ci` and `npm run test:data-access` with Node 24 and curl. The job verifies the catalog from the Pages origin and opens Chromium only for failed curl probes. Set `PLAYWRIGHT_CHROME_PATH` to an installed browser executable or use Playwright's bundled Chromium.

The primary probe sends the Pages Origin and browser-style request headers. It checks for an HTTP success, a compatible response origin, and a bounded sample of the expected payload. File probes read a prefix. Directory, JSON, TIFF and range probes also check the response shape. Chromium confirms access when the curl attempt reports an error. The job reports counts for each stage and fails with both diagnostics when neither succeeds.

A curl success verifies the HTTP response and its exposed access header. Chromium has stronger coverage of browser rules, including redirects, while the curl-first run limits the number of browser requests. This is an accessibility check. Scientific decoding and full-file integrity require separate verification.

Python's standard library is a good option for scripting. This job stays in TypeScript because the current Node and Playwright setup already supports the fallback. Moving the runner would require another Playwright environment or a separate browser bridge.

The catalog draws on the browser-selected definitions in `../dataset-browser-library.json`, the mappings in `../dataset-library.json`, and the source and model definitions at Git checkpoint `2371134`. The sibling ledgers preserve source provenance and prior selection evidence. The checked-in catalog contains the public resource addresses used in the job, so verification works in a clean checkout. Previously excluded or unreachable resources can be traced through the sibling ledgers and Git history.
