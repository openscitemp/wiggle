# Mutable scalar raster pass for the flat map

Status: proposed, unapproved. The seasonal profile and correctness checkpoint remain outside main. The globe surface-compositor and sea-ice/glacier computational-grid proposals are separate pending decisions.

The existing OpenLayers 10.11.0 WebGL tile layer caches scalar pixels by source key. Its source `clear()` is empty, so the previous passing animation benchmark could retain old data. A same-ID, same-grid, same-palette pixel regression now requires value and mask updates to appear without remounting. Correct source replacement passes that check but has not met the animation budget.

Evidence on the production browser workload, Chromium 160.0.8195.19 in this Linux ARM64 container, with no concurrent browser benchmark:

- Key invalidation with tile fades: 60 seconds, 2,205 frames, 66.8 ms p95. A diagnostic with explicit cache cleanup reproduced 66.7 ms over 10 seconds. Cache cleanup is protected in the installed renderer API, so that direct call was rejected by TypeScript and removed.
- Public source replacement with fades disabled: 60 seconds, 3,111 frames, 33.3 ms p95. This fails the unchanged 33 ms limit.
- Four-channel Float32 upload and unchanged-style reuse each reached 50 ms p95 in 10-second diagnostics. Both experiments were removed. Short runs are diagnostic evidence, not acceptance passes.

Logs and CPU samples are in `/tmp/wiggle-profile-fixes-browser.log`, `/tmp/wiggle-profile-final-browser.log`, `/tmp/wiggle-browser-cpu-before.{json,log}`, `/tmp/wiggle-rgba-diagnostic.log`, and `/tmp/wiggle-style-reuse-diagnostic.log`. These measurements do not isolate a single browser-internal cause or prove every possible OpenLayers optimization insufficient. They establish that the tested correct path misses the required budget; the earlier stale-image pass cannot establish performance for changing data.

Approve a dedicated scalar-raster pass inside the existing MapRenderer boundary. Keep OpenLayers for terrain, map navigation, annotations, points, contours and layer ordering. Use its public custom-layer render API to own a WebGL2 canvas and scalar GPU resources. FieldBatch/FieldLayer, scientific readers, ScenarioService, native inspection and UI controls keep their accepted contracts. No decoder, Fieldglass, file-limit or storage-policy changes are needed for this pass.

The pass owns reusable Float32 value textures, separate byte masks, palette/range uniforms, and stable geographic geometry. Update inactive textures and commit a complete batch; do not recreate the source, layer or shader for each time step. Tile uploads to the device's declared texture limits, account for interpolation halos, and release superseded resources. Bound resident scalar textures across all active layers to an explicit tested budget; two complete buffers at the current four-million-cell limit require approximately 40 MiB per layer before halos. Reject unsupported capabilities or exhausted budgets with the existing typed error path; do not silently lower scientific resolution.

Projection belongs to the renderer. Use registered native projection transforms with an explicit pixel-error criterion for geometry, preserving pixel centers, sample orientation, date-line splits and polar edges. Do not identify a source CRS or vector frame from its appearance. Native inspection remains independent of rendered sampling. The globe still needs its own approved surface-composition migration; this proposal does not work around that defect.

Acceptance: numeric ramp/sample-center fixtures in both flat-map projections, date-line and polar boundaries, masks and palette alpha, palette/range/opacity changes, water independence, same-grid frame replacement, cancelled/obsolete generations, projection and viewport changes, disposal/remount and source/provider swaps. Include 100 MB input integration and repeated-frame CPU/GPU resource evidence. Run the complete production browser flow and at least two independent 60-second animation trials, each p95 <=33 ms. Preserve raw frame distributions and bind measurements to the exact source/build/runtime. A correctness pass or a short performance run does not complete this gate.

This decision is requested under the user's instruction: “If existing architecture requires shoehorn-like approaches stop and request architecture change.” It authorizes a native scalar backend with explicit ownership, rather than private renderer calls, fabricated events, tile-state manipulation, a relaxed performance limit or reduced data sampling.
