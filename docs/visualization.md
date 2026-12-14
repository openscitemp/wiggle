# Visualization providers

`views/protocols.ts` defines the renderer boundary. `FieldRenderer` consumes the existing `FieldLayer` (including its `FieldBatch`); map and section interfaces add only their view operations. No reader, decoder, model, worker protocol, file limit, or storage policy depends on these providers.

Register renderers by supplying a `ViewFactories` object to `mountViews`, `TerrainData.mountViews`, or the fourth argument of `createTerrainController`. `createViewFactories()` supplies the current OpenLayers flat map, lazy Cesium globe, and Chart.js section. Override only the factory being replaced:

```ts
const factories = {
  ...createViewFactories(),
  flat: (target, context) => new MyFlatRenderer(target, context),
};
const controller = createTerrainController(data, store, queryClient, factories);
```

A map renderer owns its native scene, event listeners and outstanding terrain reads. Honor `setActive`, abort obsolete reads, report loading through `context.displayLoading`, and release those resources in `dispose`. Preserve keyboard interaction and accessible names on the supplied surfaces. `focus` can be synchronous or asynchronous; failures retain their view attribution. A failed factory must clean up its own partial construction; the adapter releases previously mounted renderers.

Terrain appearance is independent of renderer selection. Pass a `TerrainAppearanceProvider` to `createViewFactories`:

```ts
const factories = createViewFactories({
  ...defaultTerrainAppearance,
  flat: metersPerUnit => {
    const styles = defaultTerrainAppearance.flat(metersPerUnit);
    return {
      overview: { ...styles.overview, color: "#766a58" },
      detail: { ...styles.detail, color: "#766a58" },
    };
  },
});
```

The flat provider returns native OpenLayers styles. The renderer updates `water` (metres), `waterEnabled` (0 or 1), and detail `metersPerUnit` on water/projection changes. Styles can use these variables or ignore them. The globe provider receives Cesium after its lazy import and returns a native terrain material, a unit-radius sea primitive, `update(waterLevel)` and `dispose()`. The renderer controls sea visibility and radius, adds the primitive to its scene, and destroys the scene before calling appearance disposal. The appearance owns its terrain material and any additional resources. Its update method supports arbitrary materials; no elevation-ramp uniforms are assumed by the renderer. Section appearance supplies the existing water/rock fill and stroke colors.

Factories and appearance are chosen when mounting. To change an installed renderer or appearance, dispose the adapter/controller mount, then remount with the new factories and publish current UI state and layers. Data services can be reused. There is no mutable global registration, persistence, or new UI selector.

`npm test` covers adapter routing, shared batch identity, async focus errors, and failed-mount cleanup. `npm run test:browser` runs the production application checks (including the default 60-second p95 ≤ 33 ms animation gate), then builds a separate test-only entry in memory. That entry checks all three native appearance swaps by comparing rendered output, a replacement renderer factory, shared field rendering, keyboard selection, unchanged terrain samples, and disposal of scenes/materials. Test assets are not part of the application build.
