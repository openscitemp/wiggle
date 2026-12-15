import OlMap from "ol/Map.js";
import View from "ol/View.js";
import GeoJSON from "ol/format/GeoJSON.js";
import WebGLTileLayer from "ol/layer/WebGLTile.js";
import VectorLayer from "ol/layer/Vector.js";
import { get as getProjection } from "ol/proj.js";
import DataTileSource from "ol/source/DataTile.js";
import VectorSource from "ol/source/Vector.js";
import TileGrid from "ol/tilegrid/TileGrid.js";
import type { Batch } from "./data.ts";
import type { Renderer } from "./visualization.ts";

type Raster = Extract<Batch, { kind: "grid" }>;
type MapLayer = WebGLTileLayer | VectorLayer;
type Record = { readonly layer: MapLayer; readonly batch: Batch };

function raster(batch: Raster): { source: DataTileSource; low: number; high: number } {
  const projection = getProjection(batch.crs);
  if (!projection) throw new TypeError("Unregistered raster projection: " + batch.crs);
  const [height, width] = batch.shape;
  if (batch.values.length !== height * width || batch.mask.length !== batch.values.length) {
    throw new RangeError("Raster dimensions do not match its values and mask.");
  }
  const data = new Float32Array(batch.values.length * 2);
  let low = Infinity;
  let high = -Infinity;
  for (let index = 0; index < batch.values.length; index++) {
    const value = batch.values[index];
    if (!batch.mask[index] || !Number.isFinite(value)) continue;
    low = Math.min(low, value);
    high = Math.max(high, value);
    data[index * 2] = value;
    data[index * 2 + 1] = 1;
  }
  if (!Number.isFinite(low)) low = 0;
  if (!(high > low)) high = low + 1;
  const extent = [...batch.bounds];
  const resolution = (extent[2] - extent[0]) / width;
  const source = new DataTileSource({
    projection, transition: 0, wrapX: false, bandCount: 2, tileSize: [width, height],
    tileGrid: new TileGrid({ extent, resolutions: [resolution], tileSize: [width, (extent[3] - extent[1]) / resolution] }),
    loader: (z, x, y) => {
      if (z || x || y) throw new RangeError("Tile lies outside the data window.");
      return data;
    },
  });
  return { source, low, high };
}

function applyRaster(batch: Raster, layer?: WebGLTileLayer): WebGLTileLayer {
  const { source, low, high } = raster(batch);
  if (layer) {
    const oldSource = layer.getSource();
    layer.setSource(source);
    layer.updateStyleVariables({ low, high });
    oldSource?.dispose();
    return layer;
  }
  return new WebGLTileLayer({
    source, cacheSize: 2,
    style: { variables: { low, high }, color: ["case", ["==", ["band", 2], 1],
      ["interpolate", ["linear"], ["band", 1], ["var", "low"], "#282082", ["var", "high"], "#e9d05f"], "#00000000"] },
  });
}

export function createMapRenderer(target: HTMLElement): Renderer {
  const map = new OlMap({ target, controls: [], layers: [],
    view: new View({ projection: "EPSG:4326", center: [0, 0], zoom: 1 }) });
  const layers = new Map<string, Record>();
  const geojson = new GeoJSON();

  function remove(id: string): void {
    const record = layers.get(id);
    if (!record) return;
    map.removeLayer(record.layer);
    record.layer.getSource()?.dispose();
    record.layer.dispose();
    layers.delete(id);
  }

  return {
    present(frame) {
      const ready = frame.layers.filter(result => result.status === "ready");
      const visible = new Set(ready.map(result => result.layer.id));
      for (const id of layers.keys()) if (!visible.has(id)) remove(id);
      for (const [index, result] of ready.entries()) {
        const { data: batch, layer: description } = result;
        const prior = layers.get(description.id);
        let layer = prior?.layer;
        if (prior?.batch !== batch) {
          if (batch.kind === "grid") {
            if (!(prior?.layer instanceof WebGLTileLayer)) remove(description.id);
            layer = applyRaster(batch, prior?.layer instanceof WebGLTileLayer ? prior.layer : undefined);
          } else if (batch.kind === "features") {
            remove(description.id);
            layer = new VectorLayer({ source: new VectorSource({
              wrapX: false,
              features: geojson.readFeatures({ type: "FeatureCollection", features: batch.features }, {
                dataProjection: batch.crs, featureProjection: map.getView().getProjection(),
              }),
            }) });
          } else {
            remove(description.id);
            continue;
          }
          if (!prior || prior.layer !== layer) map.addLayer(layer);
          layers.set(description.id, { layer, batch });
        }
        layer?.setOpacity(description.opacity ?? 1);
        layer?.setZIndex(index);
      }
      map.render();
    },
    dispose() {
      for (const id of layers.keys()) remove(id);
      map.setTarget(undefined);
      map.dispose();
    },
  };
}
