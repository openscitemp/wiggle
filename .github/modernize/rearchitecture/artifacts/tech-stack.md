# Existing technology stack

## Language and runtime

- TypeScript 6.0.3 with strict checking, native ES modules, DOM/WebWorker libraries, and an ES2024 language library.
- Vite emits browser code targeting ES2022 with a relative `./` base.
- Browser platform APIs include Dedicated Worker, Service Worker, CacheStorage, Fetch, AbortSignal, transferable ArrayBuffers, ResizeObserver, requestAnimationFrame, and WebGL through visualization libraries.
- `package.json` does not declare a Node engine. Build/test scripts require a Node runtime capable of the installed Vite 8, TypeScript 6, Vitest 5, Playwright 1.66, and `import.meta.dirname` usage.

## Runtime and build dependencies

All packages currently appear under `devDependencies`, including libraries imported by production code.

| Package | Declared version | Existing use |
|---|---:|---|
| `cesium` | 1.148.1 | Globe viewer, custom heightmap terrain, water ellipsoid, camera, markers, and copied runtime assets. |
| `chart.js` | 4.6.3 | Atlantic terrain cross-section and selection cursor. |
| `geotiff` | 3.1.0-beta.0 | Whole-file and HTTP-range GeoTIFF opening, metadata, raster windows, and browser fixture generation. |
| `ol` | 10.11.0 | Flat map, projections, WebGL tile layers, data-tile sources, interactions, and annotations. |
| `proj4` | 2.23.0 | Projection definition/interoperability used by the flat map. |
| `vite` | 8.4.3 | Development server and production application/service-worker bundling. |
| `vite-plugin-static-copy` | 4.1.1 | Copies manifests, `.nojekyll`, and Cesium assets into the production build. |
| `typescript` | 6.0.3 | Static checking. |
| `eslint` / `@eslint/js` | 10.17.0 / 10.0.1 | Lint runtime. |
| `typescript-eslint` | 8.75.0 | TypeScript lint integration. |
| `vitest` | 5.1.2 | Node-side contract and composition tests. |
| `playwright` | 1.66.0 | Chromium production-build browser test. |
| `tsx` | 4.23.16 | Executes the live TypeScript source probe. |
| `@types/node` | 26.6.12 | Node build/test type declarations. |
| `jiti` | 2.7.0 | Configuration loading dependency. |

## Existing build and verification commands

- `npm run build`: Vite production build.
- `npm run dev`: Vite development server.
- `npm run check`: TypeScript check.
- `npm run lint`: ESLint.
- `npm test`: TypeScript, lint, and Vitest.
- `npm run test:browser`: production build followed by the Playwright browser script.
- `npm run test:sources`: live configured-source CORS/range/decode verification.

## Existing constraints visible in the stack

- The production build includes an independently named `service-worker.js` entry and copied Cesium workers/assets.
- GeoTIFF.js is the only scientific file decoder currently installed; NetCDF, Zarr, Shapefile, LAS/LAZ, and COPC are not represented by declared dependencies.
- OpenLayers, Cesium, and Chart.js are separate renderer lifecycles owned by imperative TypeScript classes.
- The service worker currently persists cross-origin scientific GET/range responses in CacheStorage.
- The worker protocol transfers typed-array buffers but returns untyped string errors and has terrain-only operations.
- No persistent database library, state framework, UI framework, WebGPU runtime, cross-origin-isolation configuration, or SharedArrayBuffer path exists.
