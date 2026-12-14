import type * as Cesium from "cesium";
import { ViewportRequests } from "../common/viewport-requests.ts";
import { ATLANTIC, EARTH_RADIUS_M, splitBoundsAtAntimeridian, type Bounds, type GeoPoint } from "../domain/geo.ts";
import type { TerrainModel } from "../data/protocols.ts";
import { advectVector, vectorAt } from "../fields/coordinates.ts";
import type { FieldLayer, FieldViewport } from "../fields/protocols.ts";

declare global {
  var CESIUM_BASE_URL: string | undefined;
}

const HEIGHT_SCALE = 8;
const TILE_SIZE = 33;
const HOME: GeoPoint = { longitude: -32, latitude: 19 };
const HOME_HEIGHT = 2.7 * EARTH_RADIUS_M;
const MIN_ZOOM_DISTANCE = 350;
const METRES_PER_ARC_SECOND = 2 * Math.PI * EARTH_RADIUS_M / (360 * 3_600);
const monochromeRamp = [[0, "#1a222b"], [0.5, "#778189"], [1, "#f1f3f4"]] as const;
const waterRamp = [
  [0, "#142947"], [0.38, "#216079"], [0.499, "#54bcba"],
  [0.501, "#9cab7d"], [0.67, "#a37850"], [1, "#f0eadd"],
] as const;

function colorRamp(stops: readonly (readonly [number, string])[]): HTMLCanvasElement {
  const ramp = document.createElement("canvas");
  ramp.width = 2_048;
  ramp.height = 1;
  const context = ramp.getContext("2d");
  if (!context) throw new Error("Canvas rendering is unavailable.");
  const colors = context.createLinearGradient(0, 0, ramp.width, 0);
  for (const [position, color] of stops) colors.addColorStop(position, color);
  context.fillStyle = colors;
  context.fillRect(0, 0, ramp.width, 1);
  return ramp;
}

interface CityMarker {
  location: GeoPoint;
  marker: Cesium.PointPrimitive;
}

export class GlobeView {
  private active = false;
  private loading = true;
  private disposed = false;
  private readonly events = new AbortController();
  private focusRequest?: AbortController;
  private pendingFocus = false;
  private center: GeoPoint = HOME;
  private cesium?: typeof Cesium;
  private cities: CityMarker[] = [];
  private ellipsoid?: Cesium.Ellipsoid;
  private readonly fields = new Map<string, FieldLayer>();
  private readonly fieldLayers = new Map<string, Cesium.PrimitiveCollection>();
  private readonly fieldScalars = new Map<string, Cesium.EllipsoidSurfaceAppearance>();
  private readonly fieldVectorFrames = new Map<string, number>();
  private minimumZoomDistance = MIN_ZOOM_DISTANCE;
  private minimumZoomResolution: number;
  private ready?: Promise<void>;
  private readonly requests = new ViewportRequests();
  private ramps?: { monochrome: HTMLCanvasElement; water: HTMLCanvasElement };
  private sea?: Cesium.Primitive;
  private selection: GeoPoint = HOME;
  private tileReads?: AbortController;
  private transect?: Cesium.Polyline;
  private tilingScheme?: Cesium.GeographicTilingScheme;
  private waterLevel?: number;
  private widget?: Cesium.CesiumWidget;

  constructor(
    private readonly surface: HTMLElement,
    private readonly marker: HTMLElement,
    private readonly terrain: TerrainModel,
    private readonly landmarks: GeoPoint[],
    private readonly select: (point: GeoPoint) => void,
    private readonly detailLimit: (reached: boolean, resolutionArcSeconds: number) => void,
    private readonly reportError: (error: unknown) => void,
    private readonly refreshSources: () => void,
    private readonly viewportChanged: (moving: boolean) => void = () => undefined,
    private readonly displayLoading: (loading: boolean) => void = () => undefined,
  ) {
    this.minimumZoomResolution = terrain.overview.arcSeconds;
  }

  viewport(): FieldViewport | undefined {
    if (!this.widget || !this.cesium || !this.ellipsoid) return undefined;
    const rectangle = this.widget.camera.computeViewRectangle(this.ellipsoid);
    if (!rectangle) return undefined;
    const degrees = this.cesium.Math.toDegrees;
    const bounds = splitBoundsAtAntimeridian(degrees(rectangle.west), degrees(rectangle.south),
      degrees(rectangle.east), degrees(rectangle.north));
    const { height, width } = this.widget.scene.canvas;
    if (width < 1 || height < 1 || bounds.length === 0) return undefined;
    return {
      bounds, height, width,
    };
  }

  draw(waterLevel: number | undefined, selection: GeoPoint): void {
    this.waterLevel = waterLevel;
    this.selection = selection;
    if (!this.widget || !this.cesium || !this.sea || !this.transect) {
      this.ready ??= this.start().catch((error: unknown) => {
        if (this.disposed) return;
        this.setLoading(false);
        this.reportError(error);
      });
      return;
    }
    const level = waterLevel ?? 0;
    this.sea.show = waterLevel !== undefined;
    this.sea.modelMatrix = this.cesium.Matrix4.fromUniformScale(EARTH_RADIUS_M + level * HEIGHT_SCALE);
    const palette = this.widget.scene.globe.material as unknown as {
      uniforms: { image: HTMLCanvasElement; maximumHeight: number; minimumHeight: number };
    };
    if (this.ramps) palette.uniforms.image = waterLevel === undefined ? this.ramps.monochrome : this.ramps.water;
    palette.uniforms.minimumHeight = (level - 7_500) * HEIGHT_SCALE;
    palette.uniforms.maximumHeight = (level + 7_500) * HEIGHT_SCALE;
    for (const { location, marker } of this.cities) marker.position = this.surfacePoint(location);
    this.transect.positions = Array.from({ length: 101 }, (_, index) => this.surfacePoint({
      longitude: ATLANTIC.west + (ATLANTIC.east - ATLANTIC.west) * index / 100,
      latitude: ATLANTIC.latitude,
    }));
    this.widget.resize();
    this.widget.scene.requestRender();
  }

  async focus(point: GeoPoint): Promise<void> {
    this.center = point;
    this.focusRequest?.abort();
    this.pendingFocus = !this.active;
    if (!this.active || !this.widget || !this.cesium || !this.ellipsoid) return;
    const { camera, scene } = this.widget;
    const height = camera.positionCartographic.height;
    let minimum = this.minimumZoomDistance;
    if (height < this.terrain.maxWaterLevel * HEIGHT_SCALE + minimum) {
      const request = this.focusRequest = new AbortController();
      try {
        const frame = await this.terrain.sample({
          longitudes: Float64Array.of(point.longitude),
          latitudes: Float64Array.of(point.latitude),
          spacingArcSeconds: 0,
        }, request.signal);
        if (request.signal.aborted) return;
        minimum += Math.max(frame.values[0] ?? 0, this.waterLevel ?? 0, 0) * HEIGHT_SCALE;
      } catch (error) {
        if (request.signal.aborted) return;
        throw error;
      } finally {
        if (this.focusRequest === request) this.focusRequest = undefined;
      }
    }
    camera.setView({ destination: this.cesium.Cartesian3.fromDegrees(
      point.longitude,
      point.latitude,
      Math.min(HOME_HEIGHT, Math.max(height, minimum)),
      this.ellipsoid,
    ) });
    scene.requestRender();
  }

  reset(): void {
    this.focusRequest?.abort();
    this.center = HOME;
    this.detailLimit(false, 0);
    if (!this.widget || !this.cesium || !this.ellipsoid) return;
    this.widget.camera.setView({ destination: this.cesium.Cartesian3.fromDegrees(
      HOME.longitude, HOME.latitude, HOME_HEIGHT, this.ellipsoid,
    ) });
    this.widget.scene.requestRender();
  }

  zoom(factor: number): void {
    if (!this.widget) return;
    const { camera, scene } = this.widget;
    const position = camera.positionCartographic;
    const ground = Math.max(0, (this.waterLevel ?? 0) * HEIGHT_SCALE, scene.globe.getHeight(position) ?? 0);
    const distance = Math.max(this.minimumZoomDistance, (position.height - ground) / factor);
    camera.zoomIn(position.height - Math.min(HOME_HEIGHT, ground + distance));
    this.detailLimit(distance <= this.minimumZoomDistance * 1.01, this.minimumZoomResolution);
    scene.requestRender();
  }

  sourcesChanged(): void {
    if (!this.widget || !this.cesium || !this.tilingScheme) return;
    this.requests.moving();
    this.widget.scene.globe.terrainProvider = this.createTerrainProvider();
    this.detailLimit(false, 0);
    if (this.active) this.requests.settled(() => void this.constrainZoom());
  }

  setActive(active: boolean): void {
    this.active = active;
    if (this.widget) this.widget.useDefaultRenderLoop = active;
    if (active) {
      this.displayLoading(this.loading);
      this.requests.settled(() => { void this.constrainZoom(); this.viewportChanged(false); });
      if (this.pendingFocus) void this.focus(this.center).catch(this.reportError);
    } else {
      this.focusRequest?.abort();
      this.requests.moving();
    }
  }

  private setLoading(loading: boolean): void {
    if (this.loading === loading) return;
    this.loading = loading;
    if (this.active) this.displayLoading(loading);
  }

  dispose(): void {
    this.disposed = true;
    this.focusRequest?.abort();
    this.requests.moving();
    this.tileReads?.abort();
    this.events.abort();
    for (const id of this.fields.keys()) this.removeFieldArtifacts(id);
    this.fields.clear();
    this.widget?.destroy();
    this.widget = undefined;
  }

  setField(layer: FieldLayer): void {
    const previous = this.fields.get(layer.id)?.batch;
    const batch = layer.batch;
    const scalarAppearance = this.fieldScalars.get(layer.id);
    const continuingVector = batch?.kind === "vector" && previous?.kind === "vector"
      && this.fieldVectorFrames.has(layer.id) && this.fieldLayers.has(layer.id);
    const continuingScalar = batch?.kind === "scalar" && previous?.kind === "scalar" && scalarAppearance !== undefined
      && batch.width === previous.width && batch.height === previous.height
      && batch.bounds.every((coordinate, index) => coordinate === previous.bounds[index]);
    if (!batch) this.fields.delete(layer.id);
    else this.fields.set(layer.id, layer);
    if (continuingVector) return;
    if (continuingScalar && this.widget) {
      const uniforms = scalarAppearance.material.uniforms as { image: HTMLCanvasElement };
      uniforms.image = this.scalarImage(layer);
      this.widget.scene.requestRender();
      return;
    }
    this.removeFieldArtifacts(layer.id);
    if (!this.widget || !this.cesium || !batch || batch.kind === "section") return;
    const C = this.cesium;
    const layers = this.widget.scene.primitives.add(new C.PrimitiveCollection());
    this.fieldLayers.set(layer.id, layers);
    const color = layer.style?.colors?.[2] ?? "#ffe680";
    if (batch.kind === "lines") {
      const lines = layers.add(new C.PolylineCollection());
      for (let index = 0; index + 3 < batch.positions.length; index += 4) {
        lines.add({
          material: C.Material.fromType("Color", { color: C.Color.fromCssColorString(color) }),
          positions: [this.overlayPoint(batch.positions[index], batch.positions[index + 1]),
            this.overlayPoint(batch.positions[index + 2], batch.positions[index + 3])],
          width: 1.2,
        });
      }
    } else if (batch.kind === "points") {
      const points = layers.add(new C.PointPrimitiveCollection());
      const stride = Math.max(1, Math.ceil(batch.positions.length / 3 / 100_000));
      for (let index = 0; index + 2 < batch.positions.length; index += 3 * stride) {
        points.add({
          color: C.Color.fromCssColorString(color), pixelSize: 2,
          position: C.Cartesian3.fromDegrees(batch.positions[index], batch.positions[index + 1],
            batch.positions[index + 2] * HEIGHT_SCALE, this.ellipsoid),
        });
      }
    } else if (batch.kind === "scalar") {
      const appearance = new C.EllipsoidSurfaceAppearance({
        aboveGround: true, flat: true, translucent: true,
        material: C.Material.fromType("Image", { image: this.scalarImage(layer) }),
      });
      layers.add(new C.Primitive({
        asynchronous: false,
        appearance,
        geometryInstances: new C.GeometryInstance({ geometry: new C.RectangleGeometry({
          ellipsoid: this.ellipsoid,
          height: 12_000,
          rectangle: C.Rectangle.fromDegrees(...batch.bounds),
          vertexFormat: C.EllipsoidSurfaceAppearance.VERTEX_FORMAT,
        }) }),
      }));
      this.fieldScalars.set(layer.id, appearance);
    } else this.animateFieldVectors(layer.id, layers);
    this.widget.scene.requestRender();
  }

  private removeFieldArtifacts(id: string): void {
    const frame = this.fieldVectorFrames.get(id);
    if (frame !== undefined) cancelAnimationFrame(frame);
    this.fieldVectorFrames.delete(id);
    this.fieldScalars.delete(id);
    const layers = this.fieldLayers.get(id);
    if (layers && this.widget) {
      this.widget.scene.primitives.remove(layers);
      this.widget.scene.requestRender();
    }
    this.fieldLayers.delete(id);
  }

  private scalarImage(layer: FieldLayer): HTMLCanvasElement {
    const batch = layer.batch;
    if (batch?.kind !== "scalar") throw new Error("A scalar image requires a scalar field batch.");
    const canvas = document.createElement("canvas");
    canvas.width = batch.width;
    canvas.height = batch.height;
    const context = canvas.getContext("2d");
    if (!context) throw new Error("Canvas rendering is unavailable.");
    const image = new ImageData(batch.width, batch.height);
    const span = batch.max - batch.min || 1;
    const colors = (layer.style?.colors ?? ["#261bcc", "#1fd2a4", "#ffe76a"])
      .map(color => this.cssColor(color));
    const opacity = Math.max(0, Math.min(1, layer.style?.opacity ?? 0.72));
    for (let index = 0; index < batch.values.length; index++) {
      if (batch.mask[index] !== 1) continue;
      const fraction = Math.max(0, Math.min(1, ((batch.values[index] ?? batch.min) - batch.min) / span));
      const segment = fraction < 0.5 ? fraction * 2 : (fraction - 0.5) * 2;
      const first = fraction < 0.5 ? colors[0] : colors[1];
      const second = fraction < 0.5 ? colors[1] : colors[2];
      const offset = index * 4;
      for (let channel = 0; channel < 3; channel++) {
        image.data[offset + channel] = Math.round((first?.[channel] ?? 0) * (1 - segment) + (second?.[channel] ?? 0) * segment);
      }
      image.data[offset + 3] = Math.round(255 * opacity);
    }
    context.putImageData(image, 0, 0);
    return canvas;
  }

  private cssColor(value: string): Uint8ClampedArray {
    const context = document.createElement("canvas").getContext("2d");
    if (!context) throw new Error("Canvas rendering is unavailable.");
    context.fillStyle = value;
    context.fillRect(0, 0, 1, 1);
    return context.getImageData(0, 0, 1, 1).data;
  }

  private async start(): Promise<void> {
    globalThis.CESIUM_BASE_URL = new URL("vendor/cesium/", document.baseURI).href;
    const C = this.cesium = await import("cesium");
    if (this.disposed) return;
    const ellipsoid = this.ellipsoid = new C.Ellipsoid(EARTH_RADIUS_M, EARTH_RADIUS_M, EARTH_RADIUS_M);
    this.tilingScheme = new C.GeographicTilingScheme({ ellipsoid });
    const globe = new C.Globe(ellipsoid);
    this.widget = new C.CesiumWidget(this.surface, {
      globe,
      ellipsoid,
      terrainProvider: this.createTerrainProvider(),
      baseLayer: false,
      scene3DOnly: true,
      skyBox: false,
      requestRenderMode: true,
      useDefaultRenderLoop: this.active,
      maximumRenderTimeChange: Number.POSITIVE_INFINITY,
    });
    const { scene, camera } = this.widget;
    globe.depthTestAgainstTerrain = true;
    globe.showGroundAtmosphere = false;
    scene.verticalExaggeration = HEIGHT_SCALE;
    this.ramps = { monochrome: colorRamp(monochromeRamp), water: colorRamp(waterRamp) };
    globe.material = C.Material.fromType("ElevationRamp", { image: this.ramps.monochrome });
    scene.screenSpaceCameraController.minimumZoomDistance = MIN_ZOOM_DISTANCE;
    scene.screenSpaceCameraController.maximumZoomDistance = HOME_HEIGHT;
    this.sea = scene.primitives.add(new C.Primitive({
      asynchronous: false,
      show: false,
      geometryInstances: new C.GeometryInstance({
        geometry: new C.EllipsoidGeometry({
          radii: new C.Cartesian3(1, 1, 1),
          vertexFormat: C.PerInstanceColorAppearance.FLAT_VERTEX_FORMAT,
          stackPartitions: 128,
          slicePartitions: 256,
        }),
        attributes: { color: C.ColorGeometryInstanceAttribute.fromColor(new C.Color(0.04, 0.38, 0.82, 0.30)) },
      }),
      appearance: new C.PerInstanceColorAppearance({ flat: true, translucent: true, closed: true }),
    }));
    const labels = scene.primitives.add(new C.PointPrimitiveCollection());
    this.cities = this.landmarks.filter(({ type }) => type === "city").map(location => ({
      location,
      marker: labels.add({
        pixelSize: 5,
        color: C.Color.fromCssColorString("#131f2a"),
        outlineWidth: 1,
        outlineColor: C.Color.CORNSILK,
      }),
    }));
    this.transect = scene.primitives.add(new C.PolylineCollection()).add({
      width: 1.6,
      material: C.Material.fromType("PolylineDash", { color: C.Color.HONEYDEW, dashLength: 8 }),
    });
    this.widget.screenSpaceEventHandler.setInputAction((event: Cesium.ScreenSpaceEventHandler.PositionedEvent) => {
      const ray = camera.getPickRay(event.position);
      const hit = ray ? globe.pick(ray, scene) : undefined;
      if (!hit) return;
      const point = ellipsoid.cartesianToCartographic(hit);
      this.select({ longitude: C.Math.toDegrees(point.longitude), latitude: C.Math.toDegrees(point.latitude) });
    }, C.ScreenSpaceEventType.LEFT_CLICK);
    this.surface.addEventListener("keydown", event => {
      const radians = C.Math.toRadians(3);
      if (event.key === "ArrowLeft") camera.rotateLeft(radians);
      else if (event.key === "ArrowRight") camera.rotateRight(radians);
      else if (event.key === "ArrowUp") camera.rotateUp(radians);
      else if (event.key === "ArrowDown") camera.rotateDown(radians);
      else return;
      event.preventDefault();
      scene.requestRender();
    }, { signal: this.events.signal });
    scene.postRender.addEventListener(() => this.placeMarker());
    globe.tileLoadProgressEvent.addEventListener((remaining: number) => this.setLoading(remaining > 0));
    camera.moveStart.addEventListener(() => {
      this.requests.moving();
      this.viewportChanged(true);
    });
    camera.moveEnd.addEventListener(() => {
      if (this.active) this.requests.settled(() => {
        void this.constrainZoom();
        this.viewportChanged(false);
      });
    });
    await this.constrainZoom();
    if (this.disposed) return;
    await this.focus(this.center);
    if (this.disposed || !this.active) return;
    this.setLoading(!globe.tilesLoaded);
    this.draw(this.waterLevel, this.selection);
    for (const layer of this.fields.values()) this.setField(layer);
    this.viewportChanged(false);
  }

  private async loadTile(rectangle: Cesium.Rectangle, signal: AbortSignal): Promise<Float32Array> {
    if (!this.cesium) throw new Error("Cesium is not initialized.");
    const bounds = [rectangle.west, rectangle.south, rectangle.east, rectangle.north]
      .map(this.cesium.Math.toDegrees) as Bounds;
    return (await this.terrain.sampleGrid({ bounds, width: TILE_SIZE, height: TILE_SIZE, edges: true }, signal)).values;
  }

  private createTerrainProvider(): Cesium.CustomHeightmapTerrainProvider {
    if (!this.cesium || !this.tilingScheme) throw new Error("Cesium is not initialized.");
    const tilingScheme = this.tilingScheme;
    this.tileReads?.abort();
    const { signal } = this.tileReads = new AbortController();
    return new this.cesium.CustomHeightmapTerrainProvider({
      tilingScheme,
      width: TILE_SIZE,
      height: TILE_SIZE,
      callback: (x, y, level) => this.loadTile(
        tilingScheme.tileXYToRectangle(x, y, level),
        signal,
      ),
    });
  }

  private surfacePoint({ longitude, latitude }: GeoPoint): Cesium.Cartesian3 {
    if (!this.cesium || !this.ellipsoid) throw new Error("Cesium is not initialized.");
    const height = Math.max(this.waterLevel ?? Number.NEGATIVE_INFINITY,
      this.terrain.elevationAt(longitude, latitude)) * HEIGHT_SCALE + 150;
    return this.cesium.Cartesian3.fromDegrees(longitude, latitude, height, this.ellipsoid);
  }

  private overlayPoint(longitude: number, latitude: number): Cesium.Cartesian3 {
    if (!this.cesium || !this.ellipsoid) throw new Error("Cesium is not initialized.");
    const height = Math.max(0, this.terrain.elevationAt(longitude, latitude) * HEIGHT_SCALE) + 12_000;
    return this.cesium.Cartesian3.fromDegrees(longitude, latitude, height, this.ellipsoid);
  }

  private animateFieldVectors(id: string, layers: Cesium.PrimitiveCollection): void {
    if (!this.cesium || !this.widget) return;
    const initial = this.fields.get(id)?.batch;
    if (initial?.kind !== "vector") return;
    const points = layers.add(new this.cesium.PointPrimitiveCollection());
    const color = this.fields.get(id)?.style?.colors?.[2] ?? "#fff1a8";
    const particles = Array.from({ length: 900 }, () => ({
      longitude: initial.bounds[0] + Math.random() * (initial.bounds[2] - initial.bounds[0]),
      latitude: initial.bounds[1] + Math.random() * (initial.bounds[3] - initial.bounds[1]),
      point: points.add({ color: this.cesium!.Color.fromCssColorString(color), pixelSize: 2 }),
    }));
    const frame = (): void => {
      const tile = this.fields.get(id)?.batch;
      if (tile?.kind !== "vector") return;
      for (const particle of particles) {
        const vector = vectorAt(tile, particle.longitude, particle.latitude);
        if (vector) {
          const next = advectVector(tile, particle.longitude, particle.latitude, 1_800);
          if (next) [particle.longitude, particle.latitude] = next;
        }
        if (!vector || particle.longitude < tile.bounds[0] || particle.longitude > tile.bounds[2]
          || particle.latitude < tile.bounds[1] || particle.latitude > tile.bounds[3]) {
          particle.longitude = tile.bounds[0] + Math.random() * (tile.bounds[2] - tile.bounds[0]);
          particle.latitude = tile.bounds[1] + Math.random() * (tile.bounds[3] - tile.bounds[1]);
        }
        particle.point.position = this.overlayPoint(particle.longitude, particle.latitude);
      }
      this.widget?.scene.requestRender();
      this.fieldVectorFrames.set(id, requestAnimationFrame(frame));
    };
    frame();
  }

  private placeMarker(): void {
    if (!this.widget || !this.cesium) return;
    const { scene, camera } = this.widget;
    const point = this.surfacePoint(this.selection);
    const front = this.cesium.Cartesian3.dot(camera.positionWC, point)
      > this.cesium.Cartesian3.magnitudeSquared(point);
    const pixel = front ? this.cesium.SceneTransforms.worldToWindowCoordinates(scene, point) : undefined;
    this.marker.hidden = !pixel;
    if (pixel) this.marker.style.transform = `translate(${pixel.x}px, ${pixel.y}px)`;
  }

  private async constrainZoom(): Promise<void> {
    if (!this.active || !this.widget || !this.cesium || !this.ellipsoid) return;
    const { camera, scene } = this.widget;
    const rectangle = camera.computeViewRectangle(this.ellipsoid);
    if (!rectangle) return;
    const west = this.cesium.Math.toDegrees(rectangle.west);
    const east = this.cesium.Math.toDegrees(rectangle.east);
    const bounds = splitBoundsAtAntimeridian(
      west,
      this.cesium.Math.toDegrees(rectangle.south),
      east,
      this.cesium.Math.toDegrees(rectangle.north),
    );
    const request = this.requests.begin();
    try {
      const matches = await Promise.all(bounds.map(viewport =>
        this.terrain.match({ bounds: viewport, spacingArcSeconds: 0 }, request.signal)));
      const match = matches.filter(value => value !== null)
        .toSorted((first, second) => first.resolutionArcSeconds - second.resolutionArcSeconds)[0];
      if (!this.requests.isCurrent(request)) return;
      if (!match) {
        this.detailLimit(false, 0);
        return;
      }
      const frustum = camera.frustum;
      const fieldOfView = ("fovy" in frustum ? frustum.fovy : undefined) ?? Math.PI / 3;
      this.minimumZoomDistance = Math.max(MIN_ZOOM_DISTANCE,
        match.resolutionArcSeconds * METRES_PER_ARC_SECOND * scene.canvas.clientHeight
          / (2 * Math.tan(fieldOfView / 2)));
      this.minimumZoomResolution = match.resolutionArcSeconds;
      scene.screenSpaceCameraController.minimumZoomDistance = this.minimumZoomDistance;
      const position = camera.positionCartographic;
      const ground = Math.max(0, (this.waterLevel ?? 0) * HEIGHT_SCALE, scene.globe.getHeight(position) ?? 0);
      let distance = position.height - ground;
      if (distance < this.minimumZoomDistance) {
        camera.zoomOut(this.minimumZoomDistance - distance);
        distance = this.minimumZoomDistance;
        scene.requestRender();
      }
      this.detailLimit(distance <= this.minimumZoomDistance * 1.01, match.resolutionArcSeconds);
    } catch (error) {
      if (this.requests.isCurrent(request)) this.reportError(error);
    } finally {
      if (this.requests.isCurrent(request)) this.refreshSources();
    }
  }
}
