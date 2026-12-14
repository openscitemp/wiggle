import Feature from "ol/Feature.js";
import OlMap from "ol/Map.js";
import View from "ol/View.js";
import type { Extent } from "ol/extent.js";
import type { ExpressionValue } from "ol/expr/expression.js";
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
import type { FieldLayer, FieldViewport } from "../fields/protocols.ts";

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

const relative: ExpressionValue = ["-", ["band", 1], ["var", "water"]];
const waterColor: ExpressionValue = ["case", ["<", relative, 0],
  ["interpolate", ["linear"], relative, -7500, "#142947", -1800, "#216079", 0, "#54bcba"],
  ["interpolate", ["linear"], relative, 0, "#9cab7d", 2400, "#a37850", 6500, "#f0eadd"],
];
const monochromeColor: ExpressionValue = ["interpolate", ["linear"], ["band", 1],
  -7_500, "#1a222b", 0, "#778189", 6_500, "#f1f3f4",
];
const terrainColor: ExpressionValue = ["case", ["==", ["var", "waterEnabled"], 1], waterColor, monochromeColor];
const sampleSpan: ExpressionValue = ["clamp", ["*", 2 * Math.SQRT2, ["resolution"], ["var", "metersPerUnit"]], 1, 1e8];
const northwestSlope: ExpressionValue = ["/", ["-", ["band", 1, -1, -1], ["band", 1, 1, 1]], sampleSpan];
const light: ExpressionValue = ["clamp", ["+", 235, ["*", 150, northwestSlope]], 150, 255];
const shadedTerrain: ExpressionValue = ["*", terrainColor, ["color", light]];

function coordinates(point: GeoPoint): [number, number] {
  return [point.longitude, point.latitude];
}

interface VectorParticle {
  latitude: number;
  longitude: number;
}

class DetailTileSource extends DataTileSource {
  invalidate(): void {
    this.setKey(String(this.getRevision() + 1));
  }
}

export class FlatMapView {
  private active = false;
  private loading = false;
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
    private readonly displayLoading: (loading: boolean) => void = () => undefined,
  ) {
    const { width, height } = terrain.info;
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
      style: { variables: { water: 0, waterEnabled: 0 }, color: terrainColor },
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
        // A tile can stay visible after a zoom. Its disposal signal owns the read.
        const frame = await terrain.sampleGrid({
          bounds: [west - step, south - step, east + step, north + step],
          width: TILE_SIZE + 2, height: TILE_SIZE + 2, edges: false,
        }, options.signal);
        return frame.values;
      },
    });
    // An exhausted read leaves the overview visible rather than a perpetually incomplete tile.
    detailSource.on("tileloaderror", ({ tile }) => tile.setState(TileState.EMPTY));
    this.detail = new WebGLTileLayer({
      source: detailSource,
      visible: false,
      style: { variables: { water: 0, waterEnabled: 0, metersPerUnit: METERS_PER_DEGREE }, color: shadedTerrain },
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
      if (resolution !== undefined && resolution >= this.fitResolution) this.reset();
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
      this.setLoading(layerStatesArray.some(({ layer }) => {
        if (!(layer instanceof WebGLTileLayer)) return false;
        const source = layer.getRenderSource();
        if (!source || layer.getRenderer()?.renderComplete !== false) return false;
        return Object.hasOwn(wantedTiles, getUid(source));
      }));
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
    this.map.setView(new View({
      projection,
      center: [0, 0],
      zoom: 0,
      maxZoom: 17,
      enableRotation: false,
      extent,
      constrainOnlyCenter: true,
    }));
    this.reset();
  }

  setField(layer: FieldLayer): void {
    const previous = this.fields.get(layer.id);
    const batch = layer.batch;
    const priorBatch = previous?.batch;
    const raster = this.fieldRasters.get(layer.id);
    const continuingScalar = batch?.kind === "scalar" && priorBatch?.kind === "scalar" && raster !== undefined
      && batch.width === priorBatch.width && batch.height === priorBatch.height
      && batch.bounds.every((coordinate, index) => coordinate === priorBatch.bounds[index]);
    if (!batch) {
      this.fields.delete(layer.id);
      this.removeFieldArtifacts(layer.id);
    } else {
      this.fields.set(layer.id, layer);
      if (continuingScalar) {
        const span = batch.max - batch.min || 1;
        raster.setOpacity(layer.style?.opacity ?? 0.72);
        raster.updateStyleVariables({ fieldMin: batch.min, fieldMid: batch.min + span * 0.5, fieldMax: batch.max });
        raster.getSource()?.clear();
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
      const source = new DataTileSource({
        projection: GEOGRAPHIC,
        tileSize: [batch.width, batch.height],
        bandCount: 1,
        interpolate: layer.style?.interpolation !== "nearest",
        wrapX: false,
        tileGrid: new TileGrid({ extent: batch.bounds, resolutions: [(batch.bounds[2] - batch.bounds[0]) / batch.width],
          tileSize: [batch.width, batch.width * (batch.bounds[3] - batch.bounds[1]) / (batch.bounds[2] - batch.bounds[0])] }),
        loader: () => {
          const current = this.fields.get(layer.id)?.batch;
          return current?.kind === "scalar" ? current.values : batch.values;
        },
      });
      const span = batch.max - batch.min || 1;
      const raster = new WebGLTileLayer({
        opacity: layer.style?.opacity ?? 0.72,
        source,
        style: { variables: { fieldMin: batch.min, fieldMid: batch.min + span * 0.5, fieldMax: batch.max },
          color: ["interpolate", ["linear"], ["band", 1], ["var", "fieldMin"], colors[0],
            ["var", "fieldMid"], colors[1], ["var", "fieldMax"], colors[2]] },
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
      this.map.removeLayer(raster);
      raster.dispose();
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
    if (active) this.displayLoading(this.loading);
    if (active) this.requests.settled(() => { void this.constrainZoom(); this.viewportChanged(false); });
    else this.requests.moving();
  }

  private setLoading(loading: boolean): void {
    if (this.loading === loading) return;
    this.loading = loading;
    if (this.active) this.displayLoading(loading);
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
