# Project structure

Wiggle is a static browser-only TypeScript frontend. It has one HTML page, one dedicated module worker for terrain data, one service worker, and one live-source verification CLI. There is no backend, database, ORM, server-side rendering, or monorepo package boundary.

## Entry points

| Entry | Trigger | Role |
|---|---|---|
| `index.html` → `src/main.ts` | browser navigation | Constructs the terrain model, three views, controls, interaction state, service-worker registration, and visible bootstrap errors. |
| `src/data/worker.ts` | dedicated-worker messages | Loads terrain plus transient scientific datasets and dispatches cancellable, transferable terrain/field operations. |
| `src/service-worker.ts` | service-worker lifecycle/fetch events | Installs and versions application assets while bypassing scientific bytes and range requests. |
| `scripts/check-sources.ts` | `npm run test:sources` | Verifies deployed-origin CORS, byte ranges, raster decode, and a finite probe value for configured terrain sources. |

## Source layers

| Directory | Files | Existing responsibility |
|---|---:|---|
| `src/common` | 4 | Generic driver registry, fetch detachment, runtime validation helpers, and cache revision. |
| `src/domain` | 1 | Geographic bounds/points, terrain grid metadata, interpolation, global/Atlantic constants, and overview sampling. |
| `src/data` | 9 | Terrain compatibility, source discovery/composition, and typed terrain/scientific worker transport. |
| `src/fields` | 11 | Shared field contracts, bounded byte sources/cache, coordinate mapping/sampling, format decoders, and dataset lifecycle. |
| `src/views` | 3 | Source-independent OpenLayers, Cesium, and Chart.js terrain/field rendering. |
| `src/ui` | 5 | Loading/cache/source/widget controls plus cancellable scientific field/time/vertical selection. |
| `test` | 3 suites plus fixtures/browser | Terrain, scientific-format, architecture, and production-browser verification. |
| `scripts` | 2 | Live public-source probe and deterministic terrain benchmark. |
| `manifests` | 1 | Runtime terrain source catalogue. |

The implementation contains 4,536 TypeScript lines across the runtime source directories at completion review time.

## Functional domains

- Terrain catalogue and source discovery: custom manifest plus URL, geographic template, S3 listing, and STAC search clients.
- Scientific fields: GeoTIFF/COG, NetCDF, consolidated Zarr, GeoJSON, zipped Shapefile, LAS/LAZ, and ranged COPC behind shared metadata/read/batch contracts.
- Raster decode and sampling: shared regular/affine coordinate mapper, projected/rotated GeoTIFF support, bulk fast path, masks, contours, and scalar time/vertical selection.
- Terrain composition: detail-source priority, enabled state, failure backoff, provenance, overview fallback, and water-level bounds.
- Worker execution: request IDs, typed failures, cancellation, transferable batches, byte-bounded time-slice caching, and dataset close.
- Visualization: projected flat-map and globe GPU rasters, contours, point clouds, terrain/water/annotations, and NetCDF physical-coordinate sections.
- Browser lifecycle: application-only cache handling, transient scientific bytes, responsive controls, loading state, and accessible visible errors.
- Verification: deterministic fixture tests, production-build browser checks, and live provider transport/decode checks.

## Configuration and build files

- `package.json`: scripts and dependency versions.
- `tsconfig.json`: strict TypeScript compiler configuration.
- `eslint.config.ts`: JavaScript/TypeScript lint and directional architecture contracts.
- `vite.config.ts`: relative-base application and service-worker build plus Cesium asset copying.
- `.github/workflows/deploy.yml`: static project-page build/deployment workflow.
- `manifests/terrain.json`: production terrain catalogue and decoder/source driver configuration.

No entity/data-model artifact is emitted because the project has no persistent application entities, database schema, ORM mapping, or transaction model.
