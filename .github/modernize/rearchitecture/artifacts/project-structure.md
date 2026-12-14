# Project structure

Wiggle is a static browser-only TypeScript frontend. It has one HTML page, one dedicated module worker for terrain data, one service worker, and one live-source verification CLI. There is no backend, database, ORM, server-side rendering, or monorepo package boundary.

## Entry points

| Entry | Trigger | Role |
|---|---|---|
| `index.html` → `src/main.ts` | browser navigation | Constructs the terrain model, three views, controls, interaction state, service-worker registration, and visible bootstrap errors. |
| `src/data/worker.ts` | dedicated-worker messages | Loads one terrain dataset and dispatches match, sample, source-state, and cancel operations. |
| `src/service-worker.ts` | service-worker lifecycle/fetch events | Installs and versions application cache entries and currently intercepts all GET requests. |
| `scripts/check-sources.ts` | `npm run test:sources` | Verifies deployed-origin CORS, byte ranges, raster decode, and a finite probe value for configured terrain sources. |

## Source layers

| Directory | Files | Existing responsibility |
|---|---:|---|
| `src/common` | 3 | Generic driver registry, runtime validation helpers, and cache revision. |
| `src/domain` | 1 | Geographic bounds/points, terrain grid metadata, interpolation, global/Atlantic constants, and overview sampling. |
| `src/data` | 9 | Terrain contracts, manifest validation, URL/template/S3/STAC source clients, GeoTIFF access, terrain composition, worker wire protocol, and page/worker transport. |
| `src/views` | 3 | OpenLayers flat terrain map, Cesium terrain globe, and Chart.js Atlantic cross-section. |
| `src/ui` | 4 | Loading state, cache reset/registration, terrain source controls, and responsive widget dock. |
| `test` | 2 | Vitest terrain/source contracts and one Playwright-driven production-build browser path. |
| `scripts` | 1 | Live public-source probe. |
| `manifests` | 1 | Runtime terrain source catalogue. |

The source tree contains 2,107 lines across `src/common`, `src/domain`, `src/data`, `src/views`, and `src/ui` at analysis time.

## Functional domains

- Terrain catalogue and source discovery: custom manifest plus URL, geographic template, S3 listing, and STAC search clients.
- Raster decode and sampling: GeoTIFF.js metadata validation, window reads, no-data handling, and bilinear point sampling.
- Terrain composition: detail-source priority, enabled state, failure backoff, provenance, overview fallback, and water-level bounds.
- Worker execution: request IDs, cancellation, transferables, and worker failure propagation.
- Visualization: projected flat map, globe terrain, water surface, annotations, location inspection, and Atlantic section.
- Browser lifecycle: application/data cache handling, responsive controls, loading state, and accessible visible errors.
- Verification: deterministic fixture tests, production-build browser checks, and live provider transport/decode checks.

## Configuration and build files

- `package.json`: scripts and dependency versions.
- `tsconfig.json`: strict TypeScript compiler configuration.
- `eslint.config.js`: JavaScript/TypeScript lint configuration.
- `vite.config.ts`: relative-base application and service-worker build plus Cesium asset copying.
- `.github/workflows/deploy.yml`: static project-page build/deployment workflow.
- `manifests/terrain.json`: production terrain catalogue and decoder/source driver configuration.

No entity/data-model artifact is emitted because the project has no persistent application entities, database schema, ORM mapping, or transaction model.
