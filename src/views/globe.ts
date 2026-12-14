import type * as Cesium from "cesium";
import { ViewLoadController } from "../common/view-load.ts";
import { axis, ATLANTIC, EARTH_RADIUS_M, splitBoundsAtAntimeridian, type Bounds, type GeoPoint } from "../domain/geo.ts";
import { SNOW_COLOR } from "../domain/snow.ts";
import { sampleBounds } from "../data/queries.ts";
import type { CoverageFrame, TerrainModel } from "../data/protocols.ts";
import type { LoadTracker } from "../data/protocols.ts";

declare global {
  var CESIUM_BASE_URL: string | undefined;
}

const HEIGHT_SCALE = 8;
const TILE_SIZE = 33;
const HOME: GeoPoint = { longitude: -32, latitude: 19 };
const HOME_HEIGHT = 2.7 * EARTH_RADIUS_M;
const MIN_ZOOM_DISTANCE = 350;
const METRES_PER_ARC_SECOND = 2 * Math.PI * EARTH_RADIUS_M / (360 * 3_600);

interface CityMarker {
  location: GeoPoint;
  marker: Cesium.PointPrimitive;
}

export class GlobeView {
  private active = false;
  private disposed = false;
  private readonly events = new AbortController();
  private focusRequest?: AbortController;
  private pendingFocus = false;
  private center: GeoPoint = HOME;
  private cesium?: typeof Cesium;
  private cities: CityMarker[] = [];
  private ellipsoid?: Cesium.Ellipsoid;
  private minimumZoomDistance = MIN_ZOOM_DISTANCE;
  private minimumZoomResolution: number;
  private ready?: Promise<void>;
  private readonly requests = new ViewLoadController(() => { void this.constrainZoom(); });
  private sea?: Cesium.Primitive;
  private selection: GeoPoint = HOME;
  private snow?: CoverageFrame;
  private snowLayer?: Cesium.ImageryLayer;
  private snowRevision = 0;
  private transect?: Cesium.Polyline;
  private tilingScheme?: Cesium.GeographicTilingScheme;
  private waterLevel = 0;
  private widget?: Cesium.CesiumWidget;

  constructor(
    private readonly surface: HTMLElement,
    private readonly marker: HTMLElement,
    private readonly terrain: TerrainModel,
    private readonly landmarks: GeoPoint[],
    private readonly select: (point: GeoPoint) => void,
    private readonly track: LoadTracker,
    private readonly detailLimit: (reached: boolean, resolutionArcSeconds: number) => void,
    private readonly reportError: (error: unknown) => void,
    private readonly refreshSources: () => void,
  ) {
    this.minimumZoomResolution = terrain.overview.arcSeconds;
  }

  draw(waterLevel: number, selection: GeoPoint): void {
    this.waterLevel = waterLevel;
    this.selection = selection;
    if (!this.widget || !this.cesium || !this.sea || !this.transect) {
      this.ready ??= this.track(() => this.start()).catch((error: unknown) => {
        if (this.disposed) return;
        this.reportError(error);
      });
      return;
    }
    this.sea.modelMatrix = this.cesium.Matrix4.fromUniformScale(EARTH_RADIUS_M + waterLevel * HEIGHT_SCALE);
    const palette = this.widget.scene.globe.material as unknown as {
      uniforms: { maximumHeight: number; minimumHeight: number };
    };
    palette.uniforms.minimumHeight = (waterLevel - 7_500) * HEIGHT_SCALE;
    palette.uniforms.maximumHeight = (waterLevel + 7_500) * HEIGHT_SCALE;
    for (const { location, marker } of this.cities) marker.position = this.surfacePoint(location);
    this.transect.positions = Array.from({ length: 101 }, (_, index) => this.surfacePoint({
      longitude: ATLANTIC.west + (ATLANTIC.east - ATLANTIC.west) * index / 100,
      latitude: ATLANTIC.latitude,
    }));
    this.widget.resize();
    this.widget.scene.requestRender();
  }

  setSnow(snow: CoverageFrame | undefined): void {
    this.snow = snow;
    void this.updateSnowOverlay();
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
        minimum += Math.max(frame.values[0] ?? 0, this.waterLevel, 0) * HEIGHT_SCALE;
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
    const ground = Math.max(0, this.waterLevel * HEIGHT_SCALE, scene.globe.getHeight(position) ?? 0);
    const distance = Math.max(this.minimumZoomDistance, (position.height - ground) / factor);
    camera.zoomIn(position.height - Math.min(HOME_HEIGHT, ground + distance));
    this.detailLimit(distance <= this.minimumZoomDistance * 1.01, this.minimumZoomResolution);
    scene.requestRender();
  }

  sourcesChanged(): void {
    if (!this.widget || !this.cesium || !this.tilingScheme) return;
    this.requests.cancel();
    this.widget.scene.globe.terrainProvider = this.createTerrainProvider();
    this.detailLimit(false, 0);
    if (this.active) this.requests.schedule();
  }

  setActive(active: boolean): void {
    this.active = active;
    if (this.widget) this.widget.useDefaultRenderLoop = active;
    if (active) {
      this.requests.schedule();
      if (this.pendingFocus) void this.focus(this.center).catch(this.reportError);
    } else {
      this.focusRequest?.abort();
      this.requests.cancel();
    }
  }

  dispose(): void {
    this.disposed = true;
    this.focusRequest?.abort();
    this.requests.cancel();
    this.events.abort();
    this.snowRevision++;
    this.widget?.destroy();
    this.widget = undefined;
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
    const ramp = document.createElement("canvas");
    ramp.width = 2_048;
    ramp.height = 1;
    const context = ramp.getContext("2d");
    if (!context) throw new Error("Canvas rendering is unavailable.");
    const colors = context.createLinearGradient(0, 0, ramp.width, 0);
    for (const [position, color] of [
      [0, "#142947"], [0.38, "#216079"], [0.499, "#54bcba"],
      [0.501, "#9cab7d"], [0.67, "#a37850"], [1, "#f0eadd"],
    ] as const) colors.addColorStop(position, color);
    context.fillStyle = colors;
    context.fillRect(0, 0, ramp.width, 1);
    globe.material = C.Material.fromType("ElevationRamp", { image: ramp });
    scene.screenSpaceCameraController.minimumZoomDistance = MIN_ZOOM_DISTANCE;
    scene.screenSpaceCameraController.maximumZoomDistance = HOME_HEIGHT;
    this.sea = scene.primitives.add(new C.Primitive({
      asynchronous: false,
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
    camera.moveStart.addEventListener(() => this.requests.cancel());
    camera.moveEnd.addEventListener(() => { if (this.active) this.requests.schedule(); });
    void this.updateSnowOverlay();
    await this.constrainZoom();
    if (this.disposed) return;
    await this.focus(this.center);
    if (this.disposed) return;
    if (this.active) this.draw(this.waterLevel, this.selection);
  }

  private async updateSnowOverlay(): Promise<void> {
    const revision = ++this.snowRevision;
    if (!this.widget || !this.cesium) return;
    const layers = this.widget.scene.imageryLayers;
    if (this.snowLayer) {
      layers.remove(this.snowLayer, true);
      this.snowLayer = undefined;
    }
    const snow = this.snow;
    if (!snow) {
      this.widget.scene.requestRender();
      return;
    }
    const canvas = document.createElement("canvas");
    canvas.width = snow.width;
    canvas.height = snow.height;
    const context = canvas.getContext("2d");
    if (!context) return;
    const image = context.createImageData(snow.width, snow.height);
    for (let cell = 0; cell < snow.values.length; cell++) {
      const coverage = Math.max(0, Math.min(1, snow.values[cell] ?? Number.NaN));
      if (coverage > 0) image.data.set([...SNOW_COLOR.slice(0, 3), Math.round(SNOW_COLOR[3] * coverage)], cell * 4);
    }
    context.putImageData(image, 0, 0);
    try {
      const provider = await this.cesium.SingleTileImageryProvider.fromUrl(canvas.toDataURL("image/png"), {
        rectangle: this.cesium.Rectangle.fromDegrees(-180, -90, 180, 90),
        ellipsoid: this.ellipsoid,
        credit: snow.source.name,
      });
      if (revision !== this.snowRevision || !this.widget) return;
      this.snowLayer = layers.addImageryProvider(provider);
      this.widget.scene.requestRender();
    } catch (error) {
      if (revision === this.snowRevision) console.error("Snow overlay could not be drawn.", error);
    }
  }

  private async loadTile(rectangle: Cesium.Rectangle, signal: AbortSignal): Promise<Float32Array> {
    if (!this.cesium) throw new Error("Cesium is not initialized.");
    const bounds = [rectangle.west, rectangle.south, rectangle.east, rectangle.north]
      .map(this.cesium.Math.toDegrees) as Bounds;
    try {
      return (await sampleBounds(this.terrain, bounds, TILE_SIZE, TILE_SIZE, true, signal)).values;
    } catch (error) {
      if (!signal.aborted) throw error;
      const [west, south, east, north] = bounds;
      const longitudes = axis(west, east, TILE_SIZE, true);
      return Float32Array.from(axis(north, south, TILE_SIZE, true).flatMap(latitude =>
        longitudes.map(longitude => this.terrain.elevationAt(longitude, latitude))));
    }
  }

  private createTerrainProvider(): Cesium.CustomHeightmapTerrainProvider {
    if (!this.cesium || !this.tilingScheme) throw new Error("Cesium is not initialized.");
    const tilingScheme = this.tilingScheme;
    return new this.cesium.CustomHeightmapTerrainProvider({
      tilingScheme,
      width: TILE_SIZE,
      height: TILE_SIZE,
      callback: (x, y, level) => this.loadTile(
        tilingScheme.tileXYToRectangle(x, y, level),
        this.requests.signal,
      ),
    });
  }

  private surfacePoint({ longitude, latitude }: GeoPoint): Cesium.Cartesian3 {
    if (!this.cesium || !this.ellipsoid) throw new Error("Cesium is not initialized.");
    const height = Math.max(this.waterLevel, this.terrain.elevationAt(longitude, latitude)) * HEIGHT_SCALE + 150;
    return this.cesium.Cartesian3.fromDegrees(longitude, latitude, height, this.ellipsoid);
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
    const request = this.requests.start();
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
      const ground = Math.max(0, this.waterLevel * HEIGHT_SCALE, scene.globe.getHeight(position) ?? 0);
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
