# Wiggle v2 plan

This plan inventories the user’s instructions and records which decisions still apply. It covers the current Codex session, `01a27b67-f54f-77e3-8b70-835d2ca80c00`, through the request for this file on December 15, 2026. The review used the original goal and 60 visible user messages from rollout lines 65–3604. Repeated status questions and push requests are grouped with the corresponding decisions.

## Current instructions

| Area | User direction |
| --- | --- |
| Architecture | Inventory v1, discard the terrain-coupled architecture, and build and deploy a production-ready v2 data layer and visualization module tree. Use the existing implementation and Astra’s work for ideas. Reject a prototype as the deliverable. |
| Repository | Commit the v1 deletion first so the code, tests, and fixtures remain recoverable. Build from the clean repository root and avoid new source directories. Keep authored browser code in TypeScript under the instruction against JavaScript source in the repo. |
| Landing page | Keep `index.html` blank apart from the mounted advanced visualization container. Include the mobile DOM, stable visualization surfaces, and overall layer tree. The landing page has no content, styles, or controls. |
| Data picker | Provide a browser-based picker for targeted resource selection. Let the user search datasets, browse a selected directory, and preview a selected resource. Include the Service Worker and Web Worker in this step. |
| Storage | Keep scientific payloads transient and remove retained raw artifacts. Cache only the application shell and verified catalog metadata. Avoid routine reminders about disk usage unless there is an actionable issue. |
| Source inventory | Use dataset and model definitions from the code and sibling datasource files under `../`. Keep collecting candidates in `source-catalog.json`. Start verification from every candidate, then admit only verified resources to the build. Retain candidate records for future checks. |
| Accessibility | Make the data accessibility job the first pipeline change. Try curl with browser-style request parameters first. Use Chromium through Playwright only for curl failures. Retry transient failures, surface provider and workflow issues explicitly, and emit the verified catalog and diagnostics. |
| Tooling | Use evidence-first review and performance evidence. Compare language tradeoffs before changing the stack. The discussion of Python for scripting did not authorize a rewrite. The verifier remains in TypeScript with curl and Playwright. |
| Branches and publishing | Work on `main` locally and remotely. Merge current `origin/main` changes, push, preserve relevant history, and remove all other branch refs, including `wiggle-v2`. Keep `dist/` as the Pages publish directory. |
| Concurrency | Run the full check hourly at minute 17 UTC and on demand. Run it immediately when verifier files or dependencies change. Allow one active check and one pending check. Let the active check finish and replace an older waiting check when a newer one arrives. Keep Pages publishing in its own serial group. |

## Instructions refined during the session

- The original goal centered on architecture and an empty landing page. The later data-picker request adds a separate browser entry at `picker.html`. The landing page remains empty.
- “Load all data” established the need for a functioning data layer beyond reachability checks. The later instructions narrow the application to targeted browser access. The picker opens the selected resource through a worker and reads a bounded preview.
- “Remove unreachable data” applies to the build’s verified catalog. The later instruction to start verification from all sources preserves failed candidates for retries or later requalification.
- Early work used a temporary `wiggle-v2` branch. The final instruction is local and remote `main` only.
- Verification originally ran on every catalog push. The follow-up changed it to hourly and manual checks for catalog updates, with immediate checks for verifier changes.
- An earlier push attempt was rejected on the HTTPS path. The user confirmed that the configured Git remote was the intended route, and subsequent pushes through `git push origin` succeeded.

## Completed and verified

- [Architecture inventory](ARCHITECTURE.md) maps the old terrain, rendering, catalog, and scenario modules to the v2 architecture. Commit `60d9bc7` records the v1 deletion. Commit `820c05d` records the historical workflow and test branches as parents while preserving the v2 working tree.
- [The live landing page](https://openscitemp.github.io/wiggle/) and [data picker](https://openscitemp.github.io/wiggle/picker.html) were tested in Chromium. The checks covered the empty compact viewport, map/globe/section mount points, a worker-delivered preview, and Service Worker cache behavior. The [Pages release](https://github.com/openscitemp/wiggle/actions/runs/49654184910) passed seven build tests.
- The release used the verified `d28b834` snapshot with 454 datasets. Its [verification run](https://github.com/openscitemp/wiggle/actions/runs/49653019765) checked 1,484 endpoints and uploaded the catalog artifact. The published catalog digest matched that snapshot.
- The active data path is `source-catalog.json` → verifier → `verified-catalog.json` → `dist/catalog.json` → picker or visualization consumer. The build checks the input catalog digest before packaging the output.
- Local and remote branch inventories showed only `main` after cleanup. The old test worktrees are detached, and the existing uncommitted fixture edit was preserved. No authored JavaScript files were tracked.
- Commit `eb72a33` pushed the revised concurrency and schedule to `main`. The [first matching Actions run](https://github.com/openscitemp/wiggle/actions/runs/49656378628) was pending at the time of this review.

## Ongoing work and limits

- The user indicated a continuing collection job for new candidates. Keep provenance and alternative source leads in the [source survey](SOURCE-SURVEY.md) and use the [data workflow](DATA.md) to admit them to a build.
- When publishing an updated snapshot, use the existing Pages workflow. It selects the latest successful verification artifact from `main`, checks out that exact revision, tests the build, and publishes `dist/`.
- GeoTIFF/COG, NetCDF, and GeoJSON readers are implemented. The catalog includes more formats, with additional reader integrations still available as extension points. Globe and section have mount points. PDD and SNOW-17 retain their catalog definitions and session interface, with their original kernels in the historical checkpoint.
- The optional Astra-inspired sustained animation fixture recorded 50 ms p95 against its 35 ms target on the local software renderer. This remains a performance follow-up.
- The final collector paragraph in `DATA.md` still says that a push to `main` starts verification. The workflow’s schedule and path filters are the current authority.
