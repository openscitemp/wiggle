# Native composition of scientific rasters on globe surfaces

Status: proposed; no approval or implementation claimed. Main remains b1ad591. The active worktree has the working land-snow profile, worker source bindings, controls and palette fixes; its full integration is unfinished.

The present renderer draws every scalar raster on a Cesium RectangleGeometry at 12,000 m (`src/views/globe.ts`, `addFieldArtifacts`). Terrain uses height scale 8. A 4,000 m terrain surface therefore renders at 32,000 m and hides the raster. This is a rendering-composition issue independent of the pending Fieldglass/native solver-grid decision.

A production-renderer probe uses the existing visualization harness and real Cesium, with a uniform terrain and an all-white opaque scalar field. At 4,000 m terrain, the central pixel remains [184,151,118,255] before and after the field. At zero terrain, it changes from [60,157,190,255] to [255,255,255,255]. Both runs have no console/page errors. Code: `/tmp/wiggle-globe-occlusion-probe.mjs`; run with argument `4000` or `0`. Separate image pairs are under `/tmp/wiggle-globe-occlusion-4000/` and `/tmp/wiggle-globe-occlusion-0/` after regeneration. These are controlled fixture renders, not scientific observations.

The requested architecture change is a native globe surface compositor. It applies scalar images, masks, opacity and palette ranges on the actual visible terrain and water surfaces, while keeping point/vector primitives in their normal depth order. FieldBatch, FieldLayer, scientific readers and ScenarioService retain their current roles. Raster slicing stays in the worker; the compositor receives only normalized geographic images and bounds. No historical data or browser persistence is introduced.

The current appearance provider returns an already compiled arbitrary Cesium Material and an arbitrary native sea Primitive. That interface does not give a compositor a public way to wrap their shaders while preserving their behavior. Migrate the globe appearance provider to composable native [Cesium Fabric definitions](https://cesium.com/learn/cesiumjs/ref-doc/Material.html) and an update callback that receives the compiled base submaterials. The renderer owns sea geometry; a dedicated compositor owns compilation and disposal of terrain/water materials and the ordered raster stack. A raster must be applied once on the visible surface, with underwater terrain excluded when water is visible, and ordinary alpha composition preserved. Flat-map and section appearance APIs remain unchanged. Built-in appearance and the replacement-provider fixtures migrate together.

Proposed ownership/signatures, with final native type names checked against the installed Cesium version during implementation:

```ts
interface GlobeSurfaceAppearance {
  terrain: NativeCesiumFabricDefinition;
  water: NativeCesiumFabricDefinition;
  update(base: { terrain: Cesium.Material; water: Cesium.Material }, level?: number): void;
  dispose(): void;
}
interface GlobeSurfaceCompositor {
  setRasters(layers: readonly { id: string; image: HTMLCanvasElement;
    bounds: Bounds; opacity: number }[]): void;
  setWaterLevel(level?: number): void;
  dispose(): void;
}
```

Use Cesium's public Material/Fabric composition API and native surface positions for geographic texture mapping. Source metadata and physical axes remain explicit. This replaces the fixed-height rectangle; it does not infer that a source slice physically lives at an arbitrary altitude. Scalar slices remain geographic visualization overlays. Volume/particle rendering and deferred Fieldglass vector/Zarr-axis work stay outside this change.

Acceptance: the controlled 4,000 m case must render the field; native sample locations and north/south/east/west orientation must agree with colour positions; masks and zero-alpha palettes must preserve terrain and water; changing water level and appearance providers must preserve layers; point/line depth order must remain correct; opacity changes and model steps must release old resources. Complete browser integration, all three appearance swaps, disposal/remount regressions, and the 60-second p95 <=33 ms gate are required. The existing native solver-grid question for sea-ice/glacier dynamics remains separate and pending.

The approval is needed under the user's instruction: “If existing architecture requires shoehorn-like approaches stop and request architecture change.” Correct composition requires evolving the accepted appearance-provider contract. Raising the rectangle or overriding depth tests would retain the geometry defect.
