import Feature from "ol/Feature.js";
import DataTile from "ol/DataTile.js";
import OlMap from "ol/Map.js";
import View from "ol/View.js";
import type { Extent } from "ol/extent.js";
import LineString from "ol/geom/LineString.js";
import Point from "ol/geom/Point.js";
import Polygon from "ol/geom/Polygon.js";
import VectorLayer from "ol/layer/Vector.js";
import WebGLTileLayer from "ol/layer/WebGLTile.js";
import { get as getProjection, getPointResolution, transform, transformExtent } from "ol/proj.js";
import { register as registerProjection } from "ol/proj/proj4.js";
import DataTileSource from "ol/source/DataTile.js";
import TileState from "ol/TileState.js";
import VectorSource from "ol/source/Vector.js";
import { Circle as CircleStyle, Fill, Stroke, Style } from "ol/style.js";
import TileGrid from "ol/tilegrid/TileGrid.js";
import { getUid } from "ol/util.js";
import proj4 from "proj4";
import { ViewportRequests } from "../common/viewport-requests.ts";
import { ATLANTIC, WORLD, type Bounds, type GeoPoint } from "../domain/geo.ts";
import type { TerrainModel } from "../data/protocols.ts";
import { advectVector, vectorAt } from "../fields/coordinates.ts";
import type { FieldLayer, FieldViewport, ScalarTile } from "../fields/protocols.ts";
import type { DisplayProgress } from "./protocols.ts";
import { defaultTerrainAppearance, type TerrainAppearanceProvider } from "./terrain-appearance.ts";

const GEOGRAPHIC = "EPSG:4326";
const EQUAL_EARTH = "EPSG:8857";
const TILE_SIZE = 128;
const geographicProjection = getProjection(GEOGRAPHIC);
if (!geographicProjection) throw new Error("OpenLayers is missing EPSG:4326.");
const metresPerDegree = geographicProjection.getMetersPerUnit();
if (metresPerDegree === undefined) throw new Error("EPSG:4326 has no unit conversion.");
const METERS_PER_DEGREE = metresPerDegree;
proj4.defs(EQUAL_EARTH, "+proj=eqearth +lon_0=0 +datum=WGS84 +units=m +no_defs");
registerProjection(proj4);
const [east = 0] = transform([180, 0], GEOGRAPHIC, EQUAL_EARTH);
const [, north = 0] = transform([0, 90], GEOGRAPHIC, EQUAL_EARTH);
const equalEarthExtent: Extent = [-east, -north, east, north];
const views: Record<string, [projection: string, extent: Extent]> = {
  equirectangular: [GEOGRAPHIC, WORLD],
  "equal-earth": [EQUAL_EARTH, equalEarthExtent],
};
const latitudes = Array.from({ length: 37 }, (_, index) => -90 + 5 * index);
const worldOutline = new Polygon([[
  ...latitudes.map(latitude => [-180, latitude]),
  ...latitudes.toReversed().map(latitude => [180, latitude]),
  [-180, -90],
]]).transform(GEOGRAPHIC, EQUAL_EARTH);

function coordinates(point: GeoPoint): [number, number] {
  return [point.longitude, point.latitude];
}

interface VectorParticle {
  latitude: number;
  longitude: number;
}

function scalarSource(batch: ScalarTile, interpolate: boolean): DataTileSource {
  return new DataTileSource({
    projection: GEOGRAPHIC, transition: 0, tileSize: [batch.width, batch.height], bandCount: 2, interpolate, wrapX: false,
    tileGrid: new TileGrid({ extent: batch.bounds, resolutions: [(batch.bounds[2] - batch.bounds[0]) / batch.width],
      tileSize: [batch.width, batch.width * (batch.bounds[3] - batch.bounds[1]) / (batch.bounds[2] - batch.bounds[0])] }),
    loader: () => {
      const data = new Float32Array(batch.values.length * 2);
      for (let index = 0; index < batch.values.length; index++) {
        if (batch.mask[index] !== 1 || !Number.isFinite(batch.values[index])) continue;
        data[index * 2] = batch.values[index];
        data[index * 2 + 1] = 1;
      }
      return data;
    },
  });
}

const supersededTile = new DOMException("A finer view replaced this tile.", "AbortError");

class DetailTileSource extends DataTileSource<DataTile> {
  private readonly tiles = new Map<string, WeakRef<DataTile>>();
  private readonly reads = new Map<string, { zoom: number; controller: AbortController }>();
  private quiet?: PromiseWithResolvers<void>;
  private quietTimer?: ReturnType<typeof setTimeout>;

  override getTile(...args: Parameters<DataTileSource<DataTile>["getTile"]>): DataTile | null {
    const tile = super.getTile(...args);
    if (tile) {
      this.tiles.set(tile.getKey(), new WeakRef(tile));
      if (this.tiles.size > 2048) {
        const oldest = this.tiles.keys().next().value;
        if (oldest !== undefined) this.tiles.delete(oldest);
      }
    }
    return tile;
  }

  moving(): void {
    this.quiet ??= Promise.withResolvers<void>();
    clearTimeout(this.quietTimer);
    this.quietTimer = setTimeout(() => this.settled(), 250);
  }

  settled(): void {
    clearTimeout(this.quietTimer);
    this.quiet?.resolve();
    this.quiet = undefined;
  }

  private async waitForView(signal: AbortSignal): Promise<void> {
    while (this.quiet) {
      signal.throwIfAborted();
      const aborted = Promise.withResolvers<never>();
      const abort = (): void => aborted.reject(signal.reason);
      signal.addEventListener("abort", abort, { once: true });
      try {
        await Promise.race([this.quiet.promise, aborted.promise]);
      } finally {
        signal.removeEventListener("abort", abort);
      }
    }
    signal.throwIfAborted();
  }

  async read<Value>(zoom: number, x: number, y: number, signal: AbortSignal,
    fetchTile: (signal: AbortSignal) => Promise<Value>): Promise<Value> {
    const key = `${this.getKey()}/${zoom},${x},${y}`;
    const controller = new AbortController();
    const read = { zoom, controller };
    this.reads.set(key, read);
    const lifetime = AbortSignal.any([signal, controller.signal]);
    try {
      await this.waitForView(lifetime);
      return await fetchTile(lifetime);
    } finally {
      if (this.reads.get(key) === read) this.reads.delete(key);
    }
  }

  progress(wanted: Record<string, boolean>, native: boolean): DisplayProgress | undefined {
    let ready = 0;
    let total = 0;
    let finest = -1;
    for (const key of Object.keys(wanted)) {
      const tile = this.tiles.get(key)?.deref();
      if (!tile) continue;
      const [zoom] = tile.getTileCoord();
      if (zoom < finest) continue;
      if (zoom > finest) {
        finest = zoom;
        ready = 0;
        total = 0;
      }
      const state: unknown = tile.getState();
      if (state === TileState.LOADED || state === TileState.EMPTY) ready++;
      total++;
    }
    if (native) {
      for (const [key, { zoom, controller }] of this.reads) {
        if (zoom < finest && !wanted[key]) controller.abort(supersededTile);
      }
    }
    return total > 0 ? { ready, total } : undefined;
  }

  invalidate(): void {
    this.setKey(String(this.getRevision() + 1));
  }
}

export class FlatMapView {
  private active = false;
  private loading = false;
  private progress?: DisplayProgress;
  private readonly annotations: VectorSource;
  private readonly detail: WebGLTileLayer;
  private readonly detailSource: DetailTileSource;
  private extent: Extent = WORLD;
  private fitResolution = Number.POSITIVE_INFINITY;
  private readonly fields = new Map<string, FieldLayer>();
  private readonly fieldFeatures = new Map<string, VectorLayer<VectorSource>>();
  private readonly fieldRasters = new Map<string, WebGLTileLayer>();
  private readonly map: OlMap;
  private maximumZoom = 17;
  private projection = GEOGRAPHIC;
  private readonly requests = new ViewportRequests();
  private readonly relief: WebGLTileLayer;
  private readonly selection: Feature<Point>;
  private readonly vectorCanvas: HTMLCanvasElement;
  private vectorFrame = 0;
  private readonly vectorParticles = new Map<string, VectorParticle[]>();
  private waterLevel?: number;

  constructor(
    target: HTMLElement,
    private readonly terrain: TerrainModel,
    landmarks: GeoPoint[],
    select: (point: GeoPoint) => void,
    private readonly detailLimit: (reached: boolean, resolutionArcSeconds: number) => void,
    private readonly reportError: (error: unknown) => void,
    private readonly refreshSources: () => void,
    private readonly viewportChanged: (moving: boolean) => void = () => undefined,
    private readonly displayLoading: (loading: boolean, progress?: DisplayProgress) => void = () => undefined,
    appearance: TerrainAppearanceProvider["flat"] = defaultTerrainAppearance.flat,
  ) {
    const { width, height } = terrain.info;
    const styles = appearance(METERS_PER_DEGREE);
    const overview = new DataTileSource({
      projection: GEOGRAPHIC,
      tileSize: [width, height],
      bandCount: 1,
      interpolate: true,
      wrapX: false,
      tileGrid: new TileGrid({ extent: WORLD, resolutions: [360 / width], tileSize: [width, height] }),
      loader: () => terrain.heights,
    });
    this.relief = new WebGLTileLayer({
      source: overview,
      style: styles.overview,
    });
    const tileGrid = new TileGrid({
      extent: WORLD,
      tileSize: TILE_SIZE,
      resolutions: Array.from({ length: 19 }, (_, zoom) => 180 / (TILE_SIZE * 2 ** zoom)),
    });
    const detailSource = this.detailSource = new DetailTileSource({
      projection: GEOGRAPHIC,
      tileSize: TILE_SIZE,
      tileGrid,
      bandCount: 1,
      gutter: 1,
      interpolate: true,
      wrapX: false,
      loader: async (zoom, x, y, options) => {
        const [west, south, east, north] = tileGrid.getTileCoordExtent([zoom, x, y]) as Bounds;
        const step = tileGrid.getResolution(zoom);
        if (step === undefined) throw new Error("The terrain tile zoom is unsupported.");
        const frame = await this.detailSource.read(zoom, x, y, options.signal, signal => terrain.sampleGrid({
          bounds: [west - step, south - step, east + step, north + step],
          width: TILE_SIZE + 2, height: TILE_SIZE + 2, edges: false,
        }, signal));
        return frame.values;
      },
    });
    detailSource.on("tileloaderror", ({ tile }) => {
      if (tile instanceof DataTile && tile.getError() === supersededTile) {
        // Let the queue release this slot on ERROR before allowing a later view to requeue it.
        queueMicrotask(() => { if (tile.getState() === TileState.ERROR) tile.setState(TileState.IDLE); });
      } else tile.setState(TileState.EMPTY);
    });
    this.detail = new WebGLTileLayer({
      source: detailSource,
      visible: false,
      style: styles.detail,
    });
    const transect = new Feature(new LineString([
      [ATLANTIC.west, ATLANTIC.latitude], [ATLANTIC.east, ATLANTIC.latitude],
    ]));
    transect.setStyle(new Style({ stroke: new Stroke({ color: "#eaffed", width: 1.6, lineDash: [4, 4] }) }));
    const cities = landmarks.filter(({ type }) => type === "city")
      .map(place => new Feature(new Point(coordinates(place))));
    const cityStyle = new Style({ image: new CircleStyle({
      radius: 2.3,
      fill: new Fill({ color: "#131f2a" }),
      stroke: new Stroke({ color: "#fff4cf", width: 1 }),
    }) });
    this.selection = new Feature(new Point([0, 0]));
    this.selection.setStyle(new Style({ image: new CircleStyle({
      radius: 5,
      stroke: new Stroke({ color: "#ffefac", width: 2 }),
    }) }));
    this.annotations = new VectorSource({ features: [transect, ...cities, this.selection], wrapX: false });
    this.map = new OlMap({
      target,
      controls: [],
      layers: [
        this.relief,
        this.detail,
        new VectorLayer({ source: this.annotations, style: cityStyle, className: "ol-layer flat-annotations" }),
      ],
    });
    this.vectorCanvas = document.createElement("canvas");
    this.vectorCanvas.className = "field-vector-canvas";
    this.vectorCanvas.setAttribute("aria-hidden", "true");
    target.append(this.vectorCanvas);
    this.setProjection("equirectangular");
    this.map.on("change:size", () => {
      const resolution = this.map.getView().getResolution();
      if (resolution !== undefined && (!Number.isFinite(this.fitResolution) || resolution >= this.fitResolution)) this.reset();
    });
    this.map.on("movestart", () => {
      this.requests.moving();
      this.viewportChanged(true);
    });
    this.map.on("moveend", () => {
      const view = this.map.getView();
      const resolution = view.getResolution();
      const center = view.getCenter();
      if (resolution === undefined || center === undefined) return;
      const metres = getPointResolution(view.getProjection(), resolution, center, "m");
      this.detail.setVisible(terrain.sources.length > 1 && metres / METERS_PER_DEGREE < 1 / 30);
      if (this.active) this.requests.settled(() => {
        void this.constrainZoom();
        this.viewportChanged(false);
      });
    });
    this.map.on("click", event => {
      if (this.projection === EQUAL_EARTH && !worldOutline.intersectsCoordinate(event.coordinate)) return;
      const [longitude, latitude] = transform(event.coordinate, this.projection, GEOGRAPHIC);
      if (longitude !== undefined && latitude !== undefined && Number.isFinite(longitude) && Number.isFinite(latitude)
        && Math.abs(longitude) <= 180 && Math.abs(latitude) <= 90) select({ longitude, latitude });
    });
    const layerContainer = this.map.getViewport()?.querySelector<HTMLElement>(".ol-layers");
    this.map.on("postrender", event => {
      if (!event.frameState) return;
      const { layerStatesArray, wantedTiles } = event.frameState;
      const progress = this.detailSource.progress(wantedTiles[getUid(this.detailSource)] ?? {}, this.projection === GEOGRAPHIC);
      const loading = layerStatesArray.some(({ layer }) => {
        if (!(layer instanceof WebGLTileLayer)) return false;
        const source = layer.getRenderSource();
        if (!source || layer.getRenderer()?.renderComplete !== false) return false;
        return Object.hasOwn(wantedTiles, getUid(source));
      });
      this.setLoading(loading, progress);
    });
    this.map.on("postrender", event => {
      if (!event.frameState || !layerContainer) return;
      layerContainer.style.clipPath = this.projection === EQUAL_EARTH
        ? `polygon(${worldOutline.getCoordinates()[0]?.map(point =>
          this.map.getPixelFromCoordinate(point).map(pixel => `${pixel}px`).join(" "),
        ).join(", ") ?? ""})`
        : "";
    });
  }

  viewport(): FieldViewport | undefined {
    const size = this.map.getSize();
    if (!size || size[0] < 1 || size[1] < 1) return undefined;
    const extent = transformExtent(this.map.getView().calculateExtent(size), this.projection, GEOGRAPHIC, 16);
    const bounds: Bounds = [Math.max(-180, extent[0]), Math.max(-90, extent[1]),
      Math.min(180, extent[2]), Math.min(90, extent[3])];
    if (bounds[0] >= bounds[2] || bounds[1] >= bounds[3] || !bounds.every(Number.isFinite)) return undefined;
    return { bounds: [bounds], height: size[1] * devicePixelRatio, width: size[0] * devicePixelRatio };
  }

  setProjection(name: string): void {
    const next = views[name];
    if (!next) throw new Error(`Unknown map projection: ${name}`);
    const [projection, extent] = next;
    this.requests.moving();
    for (const feature of this.annotations.getFeatures()) feature.getGeometry()?.transform(this.projection, projection);
    for (const layer of this.fieldFeatures.values()) {
      for (const feature of layer.getSource()?.getFeatures() ?? []) {
        feature.getGeometry()?.transform(this.projection, projection);
      }
    }
    this.projection = projection;
    this.extent = extent;
    this.maximumZoom = 17;
    this.detailLimit(false, 0);
    const selectedProjection = getProjection(projection);
    if (!selectedProjection) throw new Error(`OpenLayers is missing ${projection}.`);
    const metersPerUnit = selectedProjection.getMetersPerUnit();
    if (metersPerUnit === undefined) throw new Error(`${projection} has no unit conversion.`);
    this.detail.updateStyleVariables({ metersPerUnit });
    const view = new View({
      projection,
      center: [0, 0],
      zoom: 0,
      maxZoom: 17,
      enableRotation: false,
      extent,
      constrainOnlyCenter: true,
    });
    view.on("change:resolution", () => { if (this.active) this.detailSource.moving(); });
    this.map.setView(view);
    this.reset();
  }

  setField(layer: FieldLayer): void {
    const previous = this.fields.get(layer.id);
    const batch = layer.batch;
    const priorBatch = previous?.batch;
    const raster = this.fieldRasters.get(layer.id);
    const continuingScalar = batch?.kind === "scalar" && priorBatch?.kind === "scalar" && raster !== undefined
      && layer.style?.colors === previous?.style?.colors && layer.style?.interpolation === previous?.style?.interpolation
      && batch.width === priorBatch.width && batch.height === priorBatch.height
      && batch.bounds.every((coordinate, index) => coordinate === priorBatch.bounds[index]);
    if (!batch) {
      this.fields.delete(layer.id);
      this.removeFieldArtifacts(layer.id);
    } else {
      this.fields.set(layer.id, layer);
      if (continuingScalar) {
        if (batch !== priorBatch) {
          const source = raster.getSource();
          raster.setSource(scalarSource(batch, layer.style?.interpolation !== "nearest"));
          source?.dispose();
        }
        const [min, max] = layer.style?.colorRange ?? [batch.min, batch.max];
        const span = max - min || 1;
        raster.setOpacity(layer.style?.opacity ?? 0.72);
        raster.updateStyleVariables({ fieldMin: min, fieldMid: min + span * 0.5, fieldMax: max });
      } else {
        this.removeFieldArtifacts(layer.id);
        this.addFieldArtifacts(layer);
      }
    }
    if (batch?.kind === "vector" || priorBatch?.kind === "vector") this.animateVectors();
    this.map.render();
  }

  private addFieldArtifacts(layer: FieldLayer): void {
    const batch = layer.batch;
    if (!batch) return;
    const colors = layer.style?.colors ?? ["#281b8f", "#1fd2a4", "#ffe76a"];
    if (batch.kind === "scalar") {
      const source = scalarSource(batch, layer.style?.interpolation !== "nearest");
      const [min, max] = layer.style?.colorRange ?? [batch.min, batch.max];
      const span = max - min || 1;
      const raster = new WebGLTileLayer({
        opacity: layer.style?.opacity ?? 0.72,
        source,
        style: { variables: { fieldMin: min, fieldMid: min + span * 0.5, fieldMax: max },
          color: ["case", ["==", ["band", 2], 1],
            ["interpolate", ["linear"], ["band", 1], ["var", "fieldMin"], colors[0],
              ["var", "fieldMid"], colors[1], ["var", "fieldMax"], colors[2]], "#00000000"] },
      });
      this.fieldRasters.set(layer.id, raster);
      this.map.addLayer(raster);
      return;
    }
    if (batch.kind === "vector" || batch.kind === "section") return;
    const source = new VectorSource({ wrapX: false });
    const featureLayer = new VectorLayer({
      source,
      style: new Style({
        image: new CircleStyle({ radius: 2, fill: new Fill({ color: colors[2] }) }),
        stroke: new Stroke({ color: colors[2], width: 1.2 }),
      }),
    });
    if (batch.kind === "lines") {
      for (let index = 0; index + 3 < batch.positions.length; index += 4) {
        source.addFeature(new Feature(new LineString([
          transform([batch.positions[index], batch.positions[index + 1]], GEOGRAPHIC, this.projection),
          transform([batch.positions[index + 2], batch.positions[index + 3]], GEOGRAPHIC, this.projection),
        ])));
      }
    } else {
      const stride = Math.max(1, Math.ceil(batch.positions.length / 3 / 100_000));
      for (let index = 0; index + 2 < batch.positions.length; index += 3 * stride) {
        source.addFeature(new Feature(new Point(transform(
          [batch.positions[index], batch.positions[index + 1]], GEOGRAPHIC, this.projection,
        ))));
      }
    }
    this.fieldFeatures.set(layer.id, featureLayer);
    this.map.addLayer(featureLayer);
  }

  private removeFieldArtifacts(id: string): void {
    const raster = this.fieldRasters.get(id);
    if (raster) {
      const source = raster.getSource();
      this.map.removeLayer(raster);
      raster.dispose();
      source?.dispose();
    }
    this.fieldRasters.delete(id);
    const features = this.fieldFeatures.get(id);
    if (features) {
      this.map.removeLayer(features);
      features.dispose();
    }
    this.fieldFeatures.delete(id);
    this.vectorParticles.delete(id);
  }

  reset(): void {
    const size = this.map.getSize();
    if (!size?.every(dimension => dimension > 24)) return;
    const view = this.map.getView();
    this.fitResolution = view.getResolutionForExtent(this.extent, size.map(dimension => dimension - 24));
    const fitZoom = view.getZoomForResolution(this.fitResolution) ?? view.getMinZoom();
    view.setMinZoom(fitZoom);
    if (view.getMaxZoom() < fitZoom) view.setMaxZoom(fitZoom);
    view.setCenter([0, 0]);
    view.setResolution(this.fitResolution);
    this.detailLimit(false, 0);
  }

  zoom(factor: number): void {
    const view = this.map.getView();
    const resolution = view.getResolution();
    if (resolution !== undefined) view.setResolution(Math.min(this.fitResolution, resolution / factor));
  }

  focus(point: GeoPoint): void {
    const view = this.map.getView();
    const resolution = view.getResolution();
    if (resolution !== undefined && resolution < this.fitResolution) {
      view.setCenter(transform(coordinates(point), GEOGRAPHIC, this.projection));
    }
  }

  sourcesChanged(): void {
    this.requests.moving();
    this.detailSource.invalidate();
    this.maximumZoom = 17;
    this.map.getView().setMaxZoom(this.maximumZoom);
    this.detailLimit(false, 0);
    if (this.active) this.requests.settled(() => void this.constrainZoom());
  }

  setActive(active: boolean): void {
    this.active = active;
    if (active) this.displayLoading(this.loading, this.progress);
    if (active) this.requests.settled(() => { void this.constrainZoom(); this.viewportChanged(false); });
    else {
      this.requests.moving();
      this.detailSource.settled();
    }
  }

  private setLoading(loading: boolean, progress?: DisplayProgress): void {
    if (this.loading === loading && this.progress?.ready === progress?.ready && this.progress?.total === progress?.total) return;
    this.loading = loading;
    this.progress = progress;
    if (this.active) this.displayLoading(loading, progress);
  }

  draw(waterLevel: number | undefined, selection: GeoPoint): void {
    if (!Number.isFinite(this.fitResolution)) this.reset();
    if (this.waterLevel !== waterLevel) {
      this.waterLevel = waterLevel;
      const variables = { water: waterLevel ?? 0, waterEnabled: waterLevel === undefined ? 0 : 1 };
      this.relief.updateStyleVariables(variables);
      this.detail.updateStyleVariables(variables);
    }
    this.selection.getGeometry()?.setCoordinates(transform(coordinates(selection), GEOGRAPHIC, this.projection));
  }

  dispose(): void {
    this.setActive(false);
    cancelAnimationFrame(this.vectorFrame);
    this.vectorCanvas.remove();
    this.map.dispose();
    this.map.getLayers().forEach(layer => layer.dispose());
  }

  private async constrainZoom(): Promise<void> {
    const size = this.map.getSize();
    const view = this.map.getView();
    const center = view.getCenter();
    const resolution = view.getResolution();
    const zoom = view.getZoom();
    if (!size || center === undefined || resolution === undefined || zoom === undefined) return;
    const geographic = transformExtent(view.calculateExtent(size), this.projection, GEOGRAPHIC, 8);
    const bounds: Bounds = [
      Math.max(-180, geographic[0] ?? -180),
      Math.max(-90, geographic[1] ?? -90),
      Math.min(180, geographic[2] ?? 180),
      Math.min(90, geographic[3] ?? 90),
    ];
    const request = this.requests.begin();
    try {
      const match = await this.terrain.match({ bounds, spacingArcSeconds: 0 }, request.signal);
      if (!this.requests.isCurrent(request)) return;
      if (!match) {
        this.detailLimit(false, 0);
        return;
      }
      const metres = getPointResolution(view.getProjection(), resolution, center, "m");
      const nativeMetres = match.resolutionArcSeconds * METERS_PER_DEGREE / 3_600;
      const maximum = Math.max(view.getMinZoom(), zoom + Math.log2(metres / nativeMetres));
      if (Math.abs(maximum - this.maximumZoom) > 1e-3) {
        this.maximumZoom = maximum;
        view.setMaxZoom(maximum);
      }
      const constrainedMaximum = view.getMaxZoom();
      if ((view.getZoom() ?? constrainedMaximum) > constrainedMaximum) view.setZoom(constrainedMaximum);
      this.detailLimit(
        (view.getZoom() ?? constrainedMaximum) >= constrainedMaximum - 0.01,
        match.resolutionArcSeconds,
      );
    } catch (error) {
      if (this.requests.isCurrent(request)) this.reportError(error);
    } finally {
      if (this.requests.isCurrent(request)) this.refreshSources();
    }
  }

  private animateVectors(): void {
    cancelAnimationFrame(this.vectorFrame);
    this.vectorFrame = 0;
    for (const [id, layer] of this.fields) {
      const batch = layer.batch;
      if (batch?.kind !== "vector") continue;
      this.vectorParticles.set(id, Array.from({ length: 900 }, () => ({
        longitude: batch.bounds[0] + Math.random() * (batch.bounds[2] - batch.bounds[0]),
        latitude: batch.bounds[1] + Math.random() * (batch.bounds[3] - batch.bounds[1]),
      })));
    }
    const canvas = this.vectorCanvas;
    const context = canvas.getContext("2d");
    if (!context) return;
    if (this.vectorParticles.size === 0) {
      context.clearRect(0, 0, canvas.width, canvas.height);
      return;
    }
    const frame = (): void => {
      const ratio = devicePixelRatio;
      const width = Math.max(1, Math.round(canvas.clientWidth * ratio));
      const height = Math.max(1, Math.round(canvas.clientHeight * ratio));
      if (canvas.width !== width || canvas.height !== height) {
        canvas.width = width;
        canvas.height = height;
      }
      context.fillStyle = "#10182018";
      context.fillRect(0, 0, width, height);
      context.lineWidth = ratio;
      for (const [id, particles] of this.vectorParticles) {
        const layer = this.fields.get(id);
        const tile = layer?.batch;
        if (tile?.kind !== "vector") continue;
        context.strokeStyle = layer?.style?.colors?.[2] ?? "#fff1a8b8";
        context.beginPath();
        for (const particle of particles) {
          const vector = vectorAt(tile, particle.longitude, particle.latitude);
          if (!vector) {
            particle.longitude = tile.bounds[0] + Math.random() * (tile.bounds[2] - tile.bounds[0]);
            particle.latitude = tile.bounds[1] + Math.random() * (tile.bounds[3] - tile.bounds[1]);
            continue;
          }
          const before = this.map.getPixelFromCoordinate(transform(
            [particle.longitude, particle.latitude], GEOGRAPHIC, this.projection,
          ));
          const next = advectVector(tile, particle.longitude, particle.latitude, 1_800);
          if (!next) continue;
          [particle.longitude, particle.latitude] = next;
          if (particle.longitude < tile.bounds[0] || particle.longitude > tile.bounds[2]
            || particle.latitude < tile.bounds[1] || particle.latitude > tile.bounds[3]) {
            particle.longitude = tile.bounds[0] + Math.random() * (tile.bounds[2] - tile.bounds[0]);
            particle.latitude = tile.bounds[1] + Math.random() * (tile.bounds[3] - tile.bounds[1]);
            continue;
          }
          const after = this.map.getPixelFromCoordinate(transform(
            [particle.longitude, particle.latitude], GEOGRAPHIC, this.projection,
          ));
          context.moveTo(before[0] * ratio, before[1] * ratio);
          context.lineTo(after[0] * ratio, after[1] * ratio);
        }
        context.stroke();
      }
      this.vectorFrame = requestAnimationFrame(frame);
    };
    frame();
  }
}
