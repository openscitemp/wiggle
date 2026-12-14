# Deferred Fieldglass capabilities

User-approved scope amendment: 2026-12-14.

Wiggle uses the released `@fieldglass/wasm` 0.6.2 package for NetCDF/Zarr metadata, scalar slices, coordinate-aware warp, contours, indexed time selection, and NetCDF physical-coordinate sections. Production adapters do not expose vector pairs because that release does not expose an authoritative component frame or a joint raw-vector warp. NetCDF, Zarr, and GeoTIFF vector reads therefore return a typed `unsupported` error, and the vector selector stays hidden when adapters publish no `vector-component` variables.

For Zarr, `coordinateChunks()` exposes which axis objects to fetch, but the only public method returning their decoded values is `decodeLine()`, which also requires variable data chunks. Fetching whole variable lines merely to label axes would violate the bounded three-time-slice policy. Zarr therefore supports scalar windows, contours, indexed time/level selection, animation, flat map, and globe; physical time/vertical labels and Zarr sections return typed `unsupported` until Fieldglass exposes axis-only decode. Wiggle does not infer semantics from dimension names or parse Zarr attributes in parallel.

Generic `VectorTile` contracts and source-independent flat-map/globe renderers remain as dormant foundation. They do not claim production support.

Generic `FieldLayer` IDs/styles now let any scalar, contour, point, section, or future vector layer use the same render lifecycle. Time remains an authoritative `FieldAxis` with indexed/fractional reads and bounded adjacent-slice caching. This architectural support does not add historical data, provider archive discovery, or product-specific temporal services.

Deferred to the Fieldglass sprint:

- authoritative CF component-frame metadata and pair validation;
- joint collocation, interpolation, and rotation of grid-relative/curvilinear/staggered vectors;
- direct ITCZ atmospheric circulation particles;
- direct GOC/Gulf Stream and other ocean-current particles;
- production vector time interpolation and its sustained frame benchmark.
- direct Zarr physical time/vertical coordinates and sections through an axis-only decode API.

The sprint may resume only against a released Fieldglass API that exposes component frame plus joint vector warp and axis-only Zarr coordinate decode. Fixtures must prove east/north and grid x/y pairs under non-trivial rotation, plus physical Zarr time and vertical axes without loading variable data. A host-side CF/Zarr attribute parser, source-name override, independently warped components, speculative data prefetch, or source-specific view branch is not an accepted fallback.
