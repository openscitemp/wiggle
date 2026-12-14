# Native rasters and stateful scenarios

Status: implementation in the deferred scientific fields worktree. This is not a completion claim for the global snow/ice scenario.

## Native raster path

`FieldViewport` supplies visible geographic bounds and physical display dimensions. Flat map and globe publish movement/settled notifications through `ViewAdapter` and `TerrainController`; React field controls cancel superseded reads and publish only complete current results. Date-line parts retain generic layer IDs and share visibility and opacity. The native probe path is independent of display resampling and preserves small scientific values and masks.

GeoTIFF/COG display reads select the finest suitable declared overview. A source decode window contains at most 4,194,304 cells; a decoded TIFF block may contain at most 128 MiB. Native probes always address the original image. File opening and raster requests propagate cancellation. A real 100 MiB TIFF fixture is accepted and inspected.

Geographic TIFFs map queries into the source's longitude range, including 0–360 and regional date-line grids. Full global regular grids interpolate across their source seam, including PixelIsPoint grids with a duplicate endpoint. PixelIsArea coverage extends to the raster border. These rules live in the shared mapper/sampler used by terrain and overlays.

Zarr encoded objects use a transient 32 MiB / 8192-entry LRU. Each decode owns its store handle and object snapshot, avoiding cross-read handle invalidation. Closing the dataset cancels its pending fetches. No scientific bytes are persisted.

### Required Fieldglass change

Installed version: `@fieldglass/wasm` 0.6.2. `planWindow()` selects cells whose centers are inside a box; an empty plan means only that it holds no centers. `decodeWindow()` decodes exactly that plan. Metadata exposes no axis-only point location or interpolation-halo planning operation. A tight viewport can therefore omit all cells or a needed neighbor even while intersecting the source.

Reproduction: the shared Zarr fixture has latitude centers 34.5, 35.5 and longitude centers -120, -40, 0. Bounds selecting only the last two longitude centers omit the western neighbor needed to sample points toward the western edge. A NASA POWER climatology read at [-0.5,-0.5,0.5,0.5] likewise returned a masked western column despite surrounding valid source cells. The production adapter now refuses plans that do not cover the full source grid, rather than labeling these omissions as no-data. Native Zarr inspection returns unsupported. Existing full-source scalar/contour reads remain available.

Requested extension: authoritative native point location/probing and window planning with interpolation neighbors, supported without parsing coordinate attributes in Wiggle or decoding unrelated variable data. The user has been asked whether to approve this extension or keep these capabilities explicitly incomplete. Earlier vector and physical Zarr-axis deferrals remain in force.

## Generic ScenarioService

The user explicitly approved this architecture on 2026-12-14. Contracts live in `src/scenarios/protocols.ts`; the worker registry and serialized lifecycle live in `src/scenarios/service.ts`. Worker operations are `openScenario`, `advanceScenario`, `resetScenario`, `closeScenario`, plus existing request cancellation. Inputs reference open fields and selections; all reads still pass through `ScientificFieldService`. Outputs are existing `FieldBatch` values with transferable buffers. Views have no model-specific branch.

The service allows two live scenarios with at most 262,144 cells apiece. Reset aborts the active operation and invalidates queued steps. Close cancels work, waits for the current operation, and releases model state while preserving the caller's ownership of shared input datasets. The SNOW-17 adapter computes into temporary state and commits only after cancellation and numerical checks succeed.

### Scientific candidate and remaining work

NOAA's original SNOW-17 routines are vendored under Apache-2.0 and compiled through f2c/Emscripten to a 33 KiB WebAssembly module with fixed 64 MiB memory. The independent reference generator compiles the unmodified Fortran with gfortran and matching saved-local storage; see `models/snow17/README.md` for the upstream uninitialized-local caveat. Numeric fixtures exercise accumulation, refreezing, rain, melt, outflow and depth across season, latitude and elevation. Missing forcing invalidates affected cells until reset; units, geometry, parameters and clock continuity are checked explicitly.

This adapter requires explicit temperature, timestep precipitation, elevation, pressure, binary land mask and all 22 model parameters. It has no calibrated global defaults or default forcing configuration. NOAA's built-in seasonal melt curve is Northern Hemisphere only; unsupported Southern Hemisphere use is rejected. It models seasonal land snow and its refrozen water, not ocean sea ice or glacier dynamics. The user has been asked to clarify the intended ice scope. A complete global model choice, authoritative forcing integration, seasonal/elevation validation and essential user controls are still required before the snow/ice goal is complete. No historical catalogue or observation replay has been added.

NASA POWER's public climatology Zarr store was verified for CORS and decoded codec support, but its physical climatology coordinates and tight native sampling cannot bypass the Fieldglass boundaries. NOAA PSL's probed daily climatology file lacked browser CORS headers. Neither source is silently treated as current weather.
