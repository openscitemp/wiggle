# Wiggle v2

The root page registers and mounts an empty visualization element. Its shadow DOM contains one viewport with stable mount points for a map, a globe, and a section. The viewport reports a compact layout for narrow screens or a coarse primary pointer. A host can supply renderers and a data reader through the same API on both layouts. The default page registers none and loads no datasets, canvas, controls, or styles. The separate `picker.html` entry provides dataset search, resource selection, directory browsing, and cancellable previews capped at 64 KiB.

## Module tree

| Module | Responsibilities |
| --- | --- |
| `catalog.ts`, `transport.ts` | Validate the checked-in catalog. Resolve model inputs by stable dataset ID. Read anonymous resources with byte limits and verify exact explicit ranges. |
| `data.ts`, `dataset-*.ts`, `worker-driver.ts` | Select an installed dataset adapter. Decode COG and GeoTIFF through the established GeoTIFF library and parse GeoJSON feature collections. Fieldglass decodes and warps NetCDF slices in WebAssembly. Transfer numeric raster buffers out of a bounded, cancellable worker. |
| `scenario.ts` | Sequence model kernels with explicit dated forcing, contiguous intervals, cancellation, reset, and disposal. |
| `layer-tree.ts`, `scene.ts` | Own layer hierarchy, inherited visibility, surface membership, ordering, and opacity. Resolve a bounded number of layer reads concurrently. Discard superseded frames and retain diagnostics for individual layers. |
| `visualization.ts`, `map-renderer.ts` | Own the viewport, layout changes, and renderer lifecycle. Provide an optional OpenLayers map adapter for raster and feature overlays. Raster updates reuse the existing WebGL layer. |
| `main.ts`, `register-worker.ts`, `service-worker.ts` | Load the empty element. Cache the compiled app shell and verified catalog metadata, replace obsolete Wiggle caches, and bypass scientific payloads and range requests. |
| `access-probe.ts`, `check-data-access.ts` | Verify every source candidate through curl with Chromium fallback and emit the catalog required by the build. See `DATA.md`. |
| `assets.ts`, `picker.ts` | Open a selected resource through its worker. Browse a directory or read a small range preview. Raw data responses are transient. |

Model kernels are installable through `ScenarioSession`. The PDD and SNOW-17 source kernels, reference fixtures and supporting model code remain in Git at `2371134`. This build exposes their catalog definitions and runtime interface. The catalog includes formats beyond the current GeoTIFF, NetCDF and GeoJSON drivers. Consumers can install additional drivers and supply globe or section renderers through the same ports.

## Inventory from the v1 checkpoint

| Prior capability | Evidence in `2371134` | v2 disposition |
| --- | --- | --- |
| Projected map, globe, cross-section, location picking, and viewport requests | `src/views/` | Stable surfaces with a shared renderer contract and a concrete OpenLayers map implementation. |
| Terrain, elevation source selection, sea level and water overlay | `manifests/terrain.json`, `src/data/terrain-dataset.ts` | NOAA ETOPO and Copernicus elevation entries are independent datasets. |
| Scalar fields, vectors, contour layers, point clouds, temporal and vertical slicing | `src/fields/`, `src/ui/scientific-layer.ts` | Typed batches and source-independent layer tree. Concrete raster and feature adapters available. |
| Browser-selected ocean, atmosphere, ice, sediment and observation data | `manifests/datasets/`, `manifests/{sources,observations}.json`, sibling library and ledgers | A standalone catalog of active public resources with provider, citations, metadata and byte-level probes. |
| NASA POWER climatology, MERRA-2 forcing constants, monthly PDD, and SNOW-17 | `src/fields/power-climatology.ts`, `src/scenarios/`, `models/` | Catalog-linked model inputs and outputs, PDD profile, and kernel session interface. |
| Tools menu, status, mobile drawer, source toggles and location controls | `src/ui/`, `style.css` | The viewport and mobile DOM remain available for host integrations. The release page is empty. |

The v1 source tree and test fixtures remain accessible through Git. The v2 modules live at the repository root. TypeScript is the authored browser source. Vite emits browser JavaScript and copies the catalog to the ignored build output.

## Verification

Run `npm run test:data-access` to produce the verified inventory for this snapshot, then run `npm test` to type-check and build the static Pages release. Chromium loads the built site from the project-relative base, verifies that the container makes no data requests on startup, reads a ranged TIFF and a selected NetCDF time slice through the worker, mounts the OpenLayers renderer, resizes the viewport, and checks that switching surfaces releases the renderer. The picker test also browses a directory and reads only a bounded preview of a selected CSV through the worker. The offline test checks app-shell and catalog fallback, legacy cache cleanup, and that raw data stays outside Cache Storage.

Astra's benchmark at `2bd3005` captures frame percentiles and verifies ongoing field updates. The corresponding architectural choice is to transfer raster buffers and reuse the GPU layer across frames. The integration test exercises those runtime boundaries. Set `WIGGLE_ANIMATION_MS=60000` for a sustained 128 by 128 raster fixture. The check reports p95 and p99 frame intervals, long tasks and frame updates. It validates updates in both halves and applies Astra’s 35 ms p95 budget for a 60-second run. The fixture measures the local map rendering path. A comparison with v1 would require the same workload and browser setup.
