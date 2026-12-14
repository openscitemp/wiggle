import type * as Cesium from "cesium";
import { ATLANTIC, EARTH_RADIUS_M, splitBoundsAtAntimeridian, type Bounds, type GeoPoint } from "../domain/geo.ts";
import { sampleBounds } from "../data/queries.ts";
import type { TerrainModel } from "../data/protocols.ts";
import type { LoadTracker } from "../data/protocols.ts";
import { advectVector, vectorAt } from "../fields/coordinates.ts";
import type { FieldBatch } from "../fields/protocols.ts";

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

function required<ElementType extends Element>(parent: ParentNode, selector: string): ElementType {
  const element = parent.querySelector<ElementType>(selector);
  if (!element) throw new Error(`Missing globe element: ${selector}`);
  return element;
}

export class GlobeView {
  private center: GeoPoint = HOME;
  private cesium?: typeof Cesium;
  private cities: CityMarker[] = [];
  private ellipsoid?: Cesium.Ellipsoid;
  private readonly error: HTMLElement;
  private fieldBatch?: FieldBatch;
  private fieldLayers?: Cesium.PrimitiveCollection;
  private fieldScalar?: Cesium.EllipsoidSurfaceAppearance;
  private fieldVectorFrame = 0;
  private readonly marker: HTMLElement;
  private matchRequest?: AbortController;
  private minimumZoomDistance = MIN_ZOOM_DISTANCE;
  private minimumZoomResolution: number;
  private ready?: Promise<void>;
  private sea?: Cesium.Primitive;
  private selection: GeoPoint = HOME;
  private transect?: Cesium.Polyline;
  private tilingScheme?: Cesium.GeographicTilingScheme;
  private waterLevel = 0;
  private widget?: Cesium.CesiumWidget;

  constructor(
    private readonly target: HTMLElement,
    private readonly terrain: TerrainModel,
    private readonly landmarks: GeoPoint[],
    private readonly select: (point: GeoPoint) => void,
    private readonly track: LoadTracker,
    private readonly detailLimit: (reached: boolean, resolutionArcSeconds: number) => void,
  ) {
    this.marker = required(target, "#globe-marker");
    this.error = required(target, "#globe-error");
    this.minimumZoomResolution = terrain.overview.arcSeconds;
  }

  draw(waterLevel: number, selection: GeoPoint): void {
    this.waterLevel = waterLevel;
    this.selection = selection;
    if (!this.widget || !this.cesium || !this.sea || !this.transect) {
      this.ready ??= this.track(() => this.start()).catch((error: unknown) => {
        this.error.textContent = `The globe could not open. ${error instanceof Error ? error.message : String(error)}`;
        this.error.hidden = false;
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

  async focus(point: GeoPoint): Promise<void> {
    this.center = point;
    if (!this.widget || !this.cesium || !this.ellipsoid) return;
    const { camera, scene } = this.widget;
    const height = camera.positionCartographic.height;
    let minimum = this.minimumZoomDistance;
    if (height < this.terrain.maxWaterLevel * HEIGHT_SCALE + minimum) {
      const frame = await this.terrain.sample({
        longitudes: Float64Array.of(point.longitude),
        latitudes: Float64Array.of(point.latitude),
        spacingArcSeconds: 0,
      });
      if (this.center !== point) return;
      minimum += Math.max(frame.values[0] ?? 0, this.waterLevel, 0) * HEIGHT_SCALE;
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
    this.widget.scene.globe.terrainProvider = this.createTerrainProvider();
    this.detailLimit(false, 0);
    void this.constrainZoom();
  }

  setField(batch: FieldBatch | undefined): void {
    const previous = this.fieldBatch;
    const scalarAppearance = this.fieldScalar;
    const continuingVector = batch?.kind === "vector" && previous?.kind === "vector"
      && this.fieldVectorFrame !== 0 && this.fieldLayers !== undefined;
    const continuingScalar = batch?.kind === "scalar" && previous?.kind === "scalar" && scalarAppearance !== undefined
      && batch.width === previous.width && batch.height === previous.height
      && batch.bounds.every((coordinate, index) => coordinate === previous.bounds[index]);
    this.fieldBatch = batch;
    if (continuingVector) return;
    if (continuingScalar && this.widget) {
      const uniforms = scalarAppearance.material.uniforms as { image: HTMLCanvasElement };
      uniforms.image = this.scalarImage(batch);
      this.widget.scene.requestRender();
      return;
    }
    cancelAnimationFrame(this.fieldVectorFrame);
    this.fieldVectorFrame = 0;
    if (!this.widget || !this.cesium) return;
    if (this.fieldLayers) this.widget.scene.primitives.remove(this.fieldLayers);
    this.fieldLayers = undefined;
    this.fieldScalar = undefined;
    if (!batch || batch.kind === "section") return;
    const C = this.cesium;
    const layers = this.fieldLayers = this.widget.scene.primitives.add(new C.PrimitiveCollection());
    if (batch.kind === "lines") {
      const lines = layers.add(new C.PolylineCollection());
      for (let index = 0; index + 3 < batch.positions.length; index += 4) {
        lines.add({
          material: C.Material.fromType("Color", { color: C.Color.fromCssColorString("#ffe680") }),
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
          color: C.Color.fromCssColorString("#ffe680"), pixelSize: 2,
          position: C.Cartesian3.fromDegrees(batch.positions[index], batch.positions[index + 1],
            batch.positions[index + 2] * HEIGHT_SCALE, this.ellipsoid),
        });
      }
    } else if (batch.kind === "scalar") {
      const appearance = new C.EllipsoidSurfaceAppearance({
        aboveGround: true, flat: true, translucent: true,
        material: C.Material.fromType("Image", { image: this.scalarImage(batch) }),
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
      this.fieldScalar = appearance;
    } else this.animateFieldVectors(layers);
    this.widget.scene.requestRender();
  }

  private scalarImage(batch: Extract<FieldBatch, { kind: "scalar" }>): HTMLCanvasElement {
    const canvas = document.createElement("canvas");
    canvas.width = batch.width;
    canvas.height = batch.height;
    const context = canvas.getContext("2d");
    if (!context) throw new Error("Canvas rendering is unavailable.");
    const image = new ImageData(batch.width, batch.height);
    const span = batch.max - batch.min || 1;
    for (let index = 0; index < batch.values.length; index++) {
      if (batch.mask[index] !== 1) continue;
      const fraction = Math.max(0, Math.min(1, ((batch.values[index] ?? batch.min) - batch.min) / span));
      const offset = index * 4;
      image.data[offset] = Math.round(38 + 217 * fraction);
      image.data[offset + 1] = Math.round(64 + 166 * (1 - Math.abs(fraction - 0.5) * 2));
      image.data[offset + 2] = Math.round(204 - 166 * fraction);
      image.data[offset + 3] = 184;
    }
    context.putImageData(image, 0, 0);
    return canvas;
  }

  private async start(): Promise<void> {
    globalThis.CESIUM_BASE_URL = new URL("vendor/cesium/", document.baseURI).href;
    const C = this.cesium = await import("cesium");
    const ellipsoid = this.ellipsoid = new C.Ellipsoid(EARTH_RADIUS_M, EARTH_RADIUS_M, EARTH_RADIUS_M);
    this.tilingScheme = new C.GeographicTilingScheme({ ellipsoid });
    const globe = new C.Globe(ellipsoid);
    this.widget = new C.CesiumWidget(required(this.target, "#globe-surface"), {
      globe,
      ellipsoid,
      terrainProvider: this.createTerrainProvider(),
      baseLayer: false,
      scene3DOnly: true,
      skyBox: false,
      requestRenderMode: true,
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
    required<HTMLElement>(this.target, "#globe-surface").addEventListener("keydown", event => {
      const radians = C.Math.toRadians(3);
      if (event.key === "ArrowLeft") camera.rotateLeft(radians);
      else if (event.key === "ArrowRight") camera.rotateRight(radians);
      else if (event.key === "ArrowUp") camera.rotateUp(radians);
      else if (event.key === "ArrowDown") camera.rotateDown(radians);
      else return;
      event.preventDefault();
      scene.requestRender();
    });
    scene.postRender.addEventListener(() => this.placeMarker());
    camera.moveEnd.addEventListener(() => void this.constrainZoom());
    await this.constrainZoom();
    await this.focus(this.center);
    this.draw(this.waterLevel, this.selection);
    this.setField(this.fieldBatch);
  }

  private async loadTile(rectangle: Cesium.Rectangle): Promise<Float32Array> {
    if (!this.cesium) throw new Error("Cesium is not initialized.");
    const bounds = [rectangle.west, rectangle.south, rectangle.east, rectangle.north]
      .map(this.cesium.Math.toDegrees) as Bounds;
    return (await sampleBounds(this.terrain, bounds, TILE_SIZE, TILE_SIZE, true)).values;
  }

  private createTerrainProvider(): Cesium.CustomHeightmapTerrainProvider {
    if (!this.cesium || !this.tilingScheme) throw new Error("Cesium is not initialized.");
    const tilingScheme = this.tilingScheme;
    return new this.cesium.CustomHeightmapTerrainProvider({
      tilingScheme,
      width: TILE_SIZE,
      height: TILE_SIZE,
      callback: (x, y, level) => this.loadTile(tilingScheme.tileXYToRectangle(x, y, level)),
    });
  }

  private surfacePoint({ longitude, latitude }: GeoPoint): Cesium.Cartesian3 {
    if (!this.cesium || !this.ellipsoid) throw new Error("Cesium is not initialized.");
    const height = Math.max(this.waterLevel, this.terrain.elevationAt(longitude, latitude)) * HEIGHT_SCALE + 150;
    return this.cesium.Cartesian3.fromDegrees(longitude, latitude, height, this.ellipsoid);
  }

  private overlayPoint(longitude: number, latitude: number): Cesium.Cartesian3 {
    if (!this.cesium || !this.ellipsoid) throw new Error("Cesium is not initialized.");
    const height = Math.max(0, this.terrain.elevationAt(longitude, latitude) * HEIGHT_SCALE) + 12_000;
    return this.cesium.Cartesian3.fromDegrees(longitude, latitude, height, this.ellipsoid);
  }

  private animateFieldVectors(layers: Cesium.PrimitiveCollection): void {
    if (!this.cesium || !this.widget) return;
    const initial = this.fieldBatch;
    if (initial?.kind !== "vector") return;
    const points = layers.add(new this.cesium.PointPrimitiveCollection());
    const particles = Array.from({ length: 900 }, () => ({
      longitude: initial.bounds[0] + Math.random() * (initial.bounds[2] - initial.bounds[0]),
      latitude: initial.bounds[1] + Math.random() * (initial.bounds[3] - initial.bounds[1]),
      point: points.add({ color: this.cesium!.Color.fromCssColorString("#fff1a8"), pixelSize: 2 }),
    }));
    const frame = (): void => {
      const tile = this.fieldBatch;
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
      this.fieldVectorFrame = requestAnimationFrame(frame);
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
    if (!this.widget || !this.cesium || !this.ellipsoid) return;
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
    this.matchRequest?.abort();
    const request = this.matchRequest = new AbortController();
    try {
      const matches = await Promise.all(bounds.map(viewport =>
        this.terrain.match({ bounds: viewport, spacingArcSeconds: 0 }, request.signal)));
      const match = matches.filter(value => value !== null)
        .toSorted((first, second) => first.resolutionArcSeconds - second.resolutionArcSeconds)[0];
      if (!match || request !== this.matchRequest) {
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
      if (!request.signal.aborted) throw error;
    }
  }
}
