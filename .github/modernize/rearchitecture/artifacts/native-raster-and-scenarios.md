# Native rasters and stateful scenarios

Status: implementation in the deferred scientific fields worktree. This is not a completion claim for the global snow/ice scenario.

## Native raster path

`FieldViewport` supplies visible geographic bounds and physical display dimensions. Flat map and globe publish movement/settled notifications through `ViewAdapter` and `TerrainController`; React field controls cancel superseded reads and publish only complete current results. Date-line parts retain generic layer IDs and share visibility and opacity. The native probe path is independent of display resampling and preserves small scientific values and masks.

Rendered tile bounds describe outer pixel edges; affine origins identify the first sample center. GeoTIFF sampling, Fieldglass warps, contour positions and scenario grids use this convention. Continuous values use linear interpolation; forcing bindings can request nearest-neighbor sampling for categorical masks. Single-row/column Fieldglass display warps are explicitly unsupported; native cell inspection uses `probe`. Date-line scalar parts share a color range.

GeoTIFF/COG display reads select the finest suitable declared overview. A source decode window contains at most 4,194,304 cells; a decoded TIFF block may contain at most 128 MiB. Native probes always address the original image. File opening and raster requests propagate cancellation. A real 100 MiB TIFF fixture is accepted and inspected.

Geographic TIFFs map queries into the source's longitude range, including 0–360 and regional date-line grids. Full global regular grids interpolate across their source seam, including PixelIsPoint grids with a duplicate endpoint. PixelIsArea coverage extends to the raster border. These rules live in the shared mapper/sampler used by terrain and overlays.

Zarr encoded objects use a transient 32 MiB / 8192-entry LRU. Each decode owns its store handle and object snapshot, avoiding cross-read handle invalidation. Closing the dataset cancels its pending fetches. No scientific bytes are persisted.

Scientific HTTP requests use `cache: no-store` and omit credentials. A known uncompressed Content-Length is filled directly into one bounded buffer, including on servers without byte ranges; absent lengths and compressed responses remain bounded while streaming. Terrain and overlays share the same bounded GeoTIFF HTTP client.

The live-source gate additionally opens the dataset library's 89,199,981-byte WOA18 nitrate NetCDF, verifies browser CORS, and compares a native probe with a co-registered display cell. A Node measurement with explicit garbage collection between stages reported 327–333 MiB RSS and 172 MiB Fieldglass linear memory for open/probe/repeated reads. This is a reproducible sample, not a browser peak-memory guarantee; Fieldglass linear memory retains its high-water allocation after handles close.

### Required Fieldglass change

Installed version: `@fieldglass/wasm` 0.6.2. `planWindow()` selects cells whose centers are inside a box; an empty plan means only that it holds no centers. `decodeWindow()` decodes exactly that plan. Metadata exposes no axis-only point location or interpolation-halo planning operation. A tight viewport can therefore omit all cells or a needed neighbor even while intersecting the source.

Reproduction: the shared regular Zarr fixture has latitude centers 34.5, 35.5 and longitude centers -120, -60, 0. Bounds selecting only the last two longitude centers omit the western neighbor needed to sample points toward the western edge. A NASA POWER climatology read at [-0.5,-0.5,0.5,0.5] likewise returned a masked western column despite surrounding valid source cells. The production adapter now refuses plans that do not cover the full source grid, rather than labeling these omissions as no-data. Native Zarr inspection returns unsupported. Existing full-source scalar/contour reads remain available.

Separate reproduction: longitude coordinates [-120,-40,0] are reported by `decodeLine`, while the decoded field's `georef()` describes a regular 60-degree spacing. Interior probes/warps therefore shift values. The adapter validates one-dimensional geographic coordinates through the existing line API once per variable, rejects uneven axes, and releases the field on failure. Supporting those grids requires coordinate-aware Fieldglass geometry; Wiggle does not invent a regular approximation.

Requested extension: authoritative native point location/probing and window planning with interpolation neighbors, supported without parsing coordinate attributes in Wiggle or decoding unrelated variable data. The user has been asked whether to approve this extension or keep these capabilities explicitly incomplete. Earlier vector and physical Zarr-axis deferrals remain in force.

The proposed boundary is confined to Fieldglass: extend window planning to include the nearest cell or bilinear neighbors even when the requested box contains no cell centers; expose native point reads over that plan; and preserve or reject uneven coordinate geometry explicitly. Wiggle would supply fetched coordinate/chunk bytes through the existing store API and consume the resulting native probe or normalized raster. Acceptance requires native point and tight-viewport fixtures (including source edges, masks and date-line wrapping), correct interpolation of uneven axes or an explicit unsupported error, and no full-variable decode merely to locate coordinates. This does not approve vector frames or physical Zarr time/vertical axes.

## Generic ScenarioService

The user explicitly approved this architecture on 2026-12-14. Contracts live in `src/scenarios/protocols.ts`; the worker registry and serialized lifecycle live in `src/scenarios/service.ts`. Worker operations are `openScenario`, `advanceScenario`, `resetScenario`, `closeScenario`, plus existing request cancellation. Inputs reference open fields and selections; all reads still pass through `ScientificFieldService`. Outputs are existing `FieldBatch` values with transferable buffers. Views have no model-specific branch.

The service allows two live scenarios with at most 262,144 cells apiece. Reset aborts the active operation and invalidates queued steps. Close cancels work, waits for the current operation, and releases model state while preserving the caller's ownership of shared input datasets. The SNOW-17 adapter computes into temporary state and commits only after cancellation and numerical checks succeed.

Worker cancellation has a terminal acknowledgement. Reads and opens reject promptly; if an open completed just before cancellation, the client closes its late handle. An advance waits for the authoritative outcome: an already committed result or acknowledged cancellation. It cannot reject early and silently lose track of an advanced model clock. Result dates identify the end of the forcing interval; step dates identify its beginning. Consumers use their request signal to suppress obsolete display updates. SNOW-17 fixes its timestep on the first successful commit because its carryover layout depends on duration; reset permits a different duration, while cancellation does not pin it.

### Scientific candidate and remaining work

NOAA's original SNOW-17 routines are vendored under Apache-2.0 and compiled through f2c/Emscripten to a 33 KiB WebAssembly module with fixed 64 MiB memory. The independent reference generator compiles the unmodified Fortran with gfortran and matching saved-local storage; see `models/snow17/README.md` for the upstream uninitialized-local caveat. Numeric fixtures exercise accumulation, refreezing, rain, melt, outflow and depth across season, latitude and elevation. Missing forcing invalidates affected cells until reset; units, geometry, parameters and clock continuity are checked explicitly.

This adapter requires explicit temperature, timestep precipitation, elevation, pressure, binary land mask and all 22 model parameters. It has no calibrated global defaults or default forcing configuration. NOAA's built-in seasonal melt curve is Northern Hemisphere only; unsupported Southern Hemisphere use is rejected. It models seasonal land snow and its refrozen water, not ocean sea ice or glacier dynamics. The user has been asked to clarify the intended ice scope. A complete global model choice, authoritative forcing integration, seasonal/elevation validation and essential user controls are still required before the snow/ice goal is complete. No historical catalogue or observation replay has been added.

NASA POWER's public climatology Zarr store was verified for CORS and decoded codec support, but its physical climatology coordinates and tight native sampling cannot bypass the Fieldglass boundaries. NOAA PSL's probed daily climatology file lacked browser CORS headers. Neither source is silently treated as current weather.

## Verified checkpoint — 2026-12-14

- `npm test`: TypeScript, ESLint and all 54 tests pass, including numeric reference fixtures, native 100 MiB input, coordinate registration, categorical sampling, source reservations and handle cleanup.
- `npm run test:sources`: five live terrain sources and the 89 MB scientific NetCDF source pass CORS/decoding checks.
- `npm run test:browser`: production build and complete Chromium flow pass, including the real scenario worker/WASM lifecycle, native inspection, viewport reads and absence of scientific CacheStorage/IndexedDB/OPFS/localStorage entries. The 60-second animation gate records 3,310 frames at 16.8 ms p95 (limit 33 ms).
- `npm run benchmark:terrain`: 512×256 cells, 10 warmups and 60 iterations; 11.96 ms p50, 28.89 ms p95.
- `git diff --check`: clean. Existing large-bundle warnings remain. No push or deployment; this checkpoint does not complete the global snow/ice product or the blocked native Zarr path.

## Cancellation and browser-memory checkpoint — 2026-12-14

`npm test` now passes 55 tests, including late field/scenario handle cleanup, acknowledged advance cancellation and committed result dates. The final production Chromium flow passes at 3,314 frames over 60 seconds, with 16.8 ms p95.

`npm run benchmark:fields` builds the production worker and measures Linux renderer-process RSS at 50 ms intervals, plus kernel process high-water counters. It exercises three sequential 100 MiB file transfer/open/probe/read/close cycles, direct browser access to the live 89 MB NetCDF with three 2047×2047 viewport reads, and two SNOW-17 scenarios at the 262,144-cell limit. Uploaded buffers are checked for transfer rather than copying; native/display values and maximum-grid outputs are verified.

Two runs with Chromium 160.0.8195.19 recorded approximately 337–342 MiB during repeated 100 MiB file cycles and 537–540 MiB overall sampled peak. The final run's live-NetCDF phase sampled 508 MiB (515 MiB process high-water); RSS after terminating the scientific worker was 186 MiB, from an 82 MiB startup baseline. These are renderer-process measurements for this workload, including shared mappings, rather than a universal browser or mobile memory guarantee. The benchmark page isolates scientific workers and does not include terrain/globe GPU memory. Scientific bytes remain transient; no downloaded scientific input is written to disk by the benchmark.

Astra's integration review identified a carryover-layout corruption when a 24-hour step was followed by a 3-hour step. The adapter now rejects duration changes until reset. A regression verifies conservation during a dry retry, reset behavior and cancellation before the initial commit; `npm test` passes all 56 tests after this correction.

The next review caught shifted default PixelIsPoint bounds and mask-overview selection. Point-image perimeters now extend half a pixel around sample centers, reduced point overviews retain that same outer extent, and images marked as masks cannot replace scalar overviews. Terrain overview validation uses the shared mapper's pixel-edge extent. Point/area native reads, reduced overviews, mask exclusion and terrain registration have regressions; all 59 tests pass. Live-source probes also validate the complete production terrain overview's dimensions and geographic extent, and pass alongside all five terrain probes and the 89 MB NetCDF probe.

## Model forcing checkpoint — 2026-12-14

The scientific foundation and the UI checkpoint were reviewed by Astra and merged as `38bba23`. Main's CI fixture setup correction is `66e5072`; the full [verification and Pages workflow](https://github.com/openscitemp/wiggle/actions/runs/49412599481) passes. No model-ready global snow/ice configuration is claimed by that release.

NASA's [NetCDF datastore](https://registry.opendata.aws/nasa-power/) provides public, browser-accessible monthly files under 100 MB. The 83,253,143-byte October 2026 UTC meteorology frame was opened with the production field adapter; it exposes 472 two-dimensional variables. Native probes confirmed `T2M` in C, `PS` in hPa, and `PRECTOTCORR` in mm/day. It also contains modeled `FRSNO`, `FRSEAICE` and `SNODP`; these are not substituted for a scenario simulation. This monthly frame is an input-source probe, not a seasonal forcing catalogue, climatological default, elevation/land-mask source or historical-data feature.

The model adapter now accepts explicitly declared mm/day precipitation rates, integrating a rate held constant over the step into the original NOAA routine's required millimetres per timestep. It preserves shared input arrays. Three-hour and daily accumulation checks verify the conversion and unsupported units remain errors. Independently compiled native fixtures now cover 154 steps across every supported duration (1, 2, 3, 4, 6, 8, 12, 24 hours), retaining all original 56 numeric results unchanged. All 61 tests pass. Production browser integration verifies daily and three-hour rate inputs, reset and committed dates; the 60-second gate records 3,287 frames at 16.8 ms p95.

Remaining model work includes authoritative seasonal forcing and domain/elevation inputs, a validated global parameterization or model, its seasonal/latitude/elevation evaluation, and essential generic scenario controls. The water feature remains the separately controlled uniform level over present-day terrain; flow simulation is outside the recovered build requirements. Fieldglass native Zarr and physical-axis boundaries remain unchanged.
