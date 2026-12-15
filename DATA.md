# Wiggle data verification

Run `npm ci` and `npm run test:data-access` with Node 24 and curl. The job starts with every candidate endpoint in `source-catalog.json` and opens Chromium only for failed curl probes. Set `PLAYWRIGHT_CHROME_PATH` to an installed browser executable or use Playwright's bundled Chromium.

The full check is scheduled for minute 17 of each hour (UTC), with a manual trigger and immediate runs when verification code or dependencies change. A running check finishes, and a newer check replaces any run still waiting.

The primary probe sends the Pages Origin and browser-style request headers. It checks for an HTTP success, a compatible response origin, and a bounded sample of the expected payload. File probes read a prefix. Directory, JSON, TIFF and range probes also check the response shape. Chromium confirms access when the curl attempt reports an error. It retries transient failures twice and skips retries for invalid payloads or permanent HTTP errors. The job writes both diagnostics into `verification-report.json` when neither succeeds. It produces `verified-catalog.json` from the successful checks, discards datasets with no passing resource, and omits model profiles with missing input datasets. It fails if no datasets qualify.

A curl success verifies the HTTP response and its exposed access header. Chromium has stronger coverage of browser rules, including redirects, while the curl-first run limits the number of browser requests. This is an accessibility check. Scientific decoding and full-file integrity require separate verification.

Python's standard library is a good option for scripting. This job stays in TypeScript because the current Node and Playwright setup already supports the fallback. Moving the runner would require another Playwright environment or a separate browser bridge.

The catalog draws on the browser-selected definitions in `../dataset-browser-library.json`, the mappings in `../dataset-library.json`, and the source and model definitions at Git checkpoint `2371134`. The sibling ledgers preserve source provenance and prior selection evidence. The checked-in candidate inventory includes mapped download portals and prior exclusions, so verification works in a clean checkout. The generated catalog records the digest of that inventory. Previously excluded or unreachable resources can be traced through the sibling ledgers and Git history.

The browser picker opens only the selected resource. Its worker browses a directory or reads a 64 KiB byte preview. The Service Worker caches the application shell and verified catalog metadata. Raw resources and byte ranges stay outside persistent browser storage.

The [Earth science source survey](SOURCE-SURVEY.md) records institution relationships, repository leads, and coverage against published source lists. To collect new resources, add candidates under the corresponding dataset ID in `source-catalog.json`. Give a new dataset a stable ID, a name, category paths, resource kinds and HTTPS URLs, formats, providers, and citations. Add concrete probe URLs for services. At collection time, check that the candidate URL resolves and returns a response. Skip missing files and persistent DNS, connection, or timeout failures. Retain the source lead in the survey if a different URL might be available later. GitHub Actions owns browser access and payload verification and emits the catalog for the build.

When importing a batch, screen resource URLs for resolution, append resources by dataset ID, and keep the existing descriptions and resources. Skip URLs already present for that resource kind. See the [Data Verification workflow](.github/workflows/deploy.yml) for remote triggers.
