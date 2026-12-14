import { ATLANTIC, EARTH_RADIUS_M } from "./terrain.js";
import { fromGeoTIFF } from "./vendor/rendering.min.js?v=3";

const HEIGHT_SCALE = 8;
const TILE_SIZE = 33;
const HOME = { longitude: -32, latitude: 19 };
const HOME_HEIGHT = 2.7 * EARTH_RADIUS_M;

export class GlobeView {
  constructor(target, terrain, landmarks, select) {
    this.target = target;
    this.terrain = terrain;
    this.landmarks = landmarks;
    this.select = select;
    this.center = HOME;
    this.marker = target.querySelector("#globe-marker");
    this.loading = target.querySelector("#globe-loading");
  }

  async start() {
    globalThis.CESIUM_BASE_URL = new URL("./vendor/cesium/", import.meta.url).href;
    const C = this.cesium = await import("./vendor/cesium/index.js");
    const ellipsoid = this.ellipsoid = new C.Ellipsoid(EARTH_RADIUS_M, EARTH_RADIUS_M, EARTH_RADIUS_M);
    const tilingScheme = new C.GeographicTilingScheme({ellipsoid});
    const terrainProvider = new C.CustomHeightmapTerrainProvider({
      tilingScheme,
      width: TILE_SIZE,
      height: TILE_SIZE,
      callback: (x, y, level) => this.loadTile(tilingScheme.tileXYToRectangle(x, y, level), level),
    });
    const globe = new C.Globe(ellipsoid);
    this.widget = new C.CesiumWidget(this.target.querySelector("#globe-surface"), {
      globe,
      ellipsoid,
      terrainProvider,
      baseLayer: false,
      scene3DOnly: true,
      skyBox: false,
      requestRenderMode: true,
      maximumRenderTimeChange: Infinity,
    });
    const { scene, camera } = this.widget;
    globe.depthTestAgainstTerrain = true;
    globe.showGroundAtmosphere = false;
    scene.verticalExaggeration = HEIGHT_SCALE;
    const ramp = document.createElement("canvas");
    ramp.width = 2048;
    ramp.height = 1;
    const context = ramp.getContext("2d");
    const colors = context.createLinearGradient(0, 0, ramp.width, 0);
    for (const [position, color] of [
      [0, "#142947"], [0.38, "#216079"], [0.499, "#54bcba"],
      [0.501, "#9cab7d"], [0.67, "#a37850"], [1, "#f0eadd"],
    ]) colors.addColorStop(position, color);
    context.fillStyle = colors;
    context.fillRect(0, 0, ramp.width, 1);
    globe.material = C.Material.fromType("ElevationRamp", { image: ramp });
    scene.screenSpaceCameraController.minimumZoomDistance = 20000;
    scene.screenSpaceCameraController.maximumZoomDistance = HOME_HEIGHT;
    const viewport = window.visualViewport;
    const updatePageZoom = () => {
      // Let the browser receive its own zoom gesture on a magnified page.
      this.target.classList.toggle("browser-zoomed", (viewport?.scale ?? 1) > 1.01);
    };
    viewport?.addEventListener("resize", updatePageZoom);
    updatePageZoom();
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
    this.cities = this.landmarks.filter(({ type }) => type === "city").map((location) => ({
      location,
      marker: labels.add({ pixelSize: 5, color: C.Color.fromCssColorString("#131f2a"), outlineWidth: 1, outlineColor: C.Color.CORNSILK }),
    }));
    this.transect = scene.primitives.add(new C.PolylineCollection()).add({
      width: 1.6,
      material: C.Material.fromType("PolylineDash", { color: C.Color.HONEYDEW, dashLength: 8 }),
    });
    this.widget.screenSpaceEventHandler.setInputAction(({ position }) => {
      const hit = globe.pick(camera.getPickRay(position), scene);
      if (!hit) return;
      const point = ellipsoid.cartesianToCartographic(hit);
      this.select({ longitude: C.Math.toDegrees(point.longitude), latitude: C.Math.toDegrees(point.latitude) });
    }, C.ScreenSpaceEventType.LEFT_CLICK);
    this.target.querySelector("#globe-surface").addEventListener("keydown", (event) => {
      const turn = { ArrowLeft: "rotateLeft", ArrowRight: "rotateRight", ArrowUp: "rotateUp", ArrowDown: "rotateDown" }[event.key];
      if (!turn) return;
      event.preventDefault();
      camera[turn](C.Math.toRadians(3));
      scene.requestRender();
    });
    scene.postRender.addEventListener(() => this.placeMarker());
    this.loading.hidden = true;
    this.focus(this.center);
    this.draw(this.waterLevel, this.selection);
  }

  async loadTile(rectangle, level) {
    const { west, south, east, north } = rectangle;
    const bounds = [west, south, east, north].map(this.cesium.Math.toDegrees);
    if (level >= 7 && this.terrain.info.sourceUrl) {
      try {
        this.nativeSource ??= fromGeoTIFF(this.terrain.info.sourceUrl);
        return await (await this.nativeSource).readRasters({
          bbox: bounds, width: TILE_SIZE, height: TILE_SIZE, samples: [0], interleave: true, resampleMethod: "bilinear",
        });
      } catch {
        // Cesium can still render the overview where a source range is unavailable.
      }
    }
    const heights = new Float32Array(TILE_SIZE * TILE_SIZE);
    for (let i = 0; i < heights.length; i++) {
      const x = (i % TILE_SIZE) / (TILE_SIZE - 1);
      const y = Math.floor(i / TILE_SIZE) / (TILE_SIZE - 1);
      heights[i] = this.terrain.elevationAt(bounds[0] + x * (bounds[2] - bounds[0]), bounds[3] - y * (bounds[3] - bounds[1]));
    }
    return heights;
  }

  surfacePoint({ longitude, latitude }) {
    const height = Math.max(this.waterLevel, this.terrain.elevationAt(longitude, latitude)) * HEIGHT_SCALE + 150;
    return this.cesium.Cartesian3.fromDegrees(longitude, latitude, height, this.ellipsoid);
  }

  placeMarker() {
    const { scene, camera } = this.widget;
    const point = this.surfacePoint(this.selection);
    const { Cartesian3, SceneTransforms } = this.cesium;
    const front = Cartesian3.dot(camera.positionWC, point) > Cartesian3.magnitudeSquared(point);
    const pixel = front && SceneTransforms.worldToWindowCoordinates(scene, point);
    this.marker.hidden = !pixel;
    if (pixel) this.marker.style.transform = `translate(${pixel.x}px, ${pixel.y}px)`;
  }

  draw(waterLevel, selection) {
    this.waterLevel = waterLevel;
    this.selection = selection;
    if (!this.widget) {
      this.ready ??= this.start().catch(error => {
        this.loading.textContent = `The globe could not open. ${error.message}`;
        this.loading.setAttribute("role", "alert");
      });
      return;
    }
    this.sea.modelMatrix = this.cesium.Matrix4.fromUniformScale(EARTH_RADIUS_M + waterLevel * HEIGHT_SCALE);
    const palette = this.widget.scene.globe.material.uniforms;
    palette.minimumHeight = (waterLevel - 7500) * HEIGHT_SCALE;
    palette.maximumHeight = (waterLevel + 7500) * HEIGHT_SCALE;
    for (const { location, marker } of this.cities) marker.position = this.surfacePoint(location);
    this.transect.positions = Array.from({length: 101}, (_, i) => this.surfacePoint({
      longitude: ATLANTIC.west + (ATLANTIC.east - ATLANTIC.west) * i / 100,
      latitude: ATLANTIC.latitude,
    }));
    this.widget.resize();
    this.widget.scene.requestRender();
  }

  focus(point) {
    this.center = point;
    if (!this.widget) return;
    const height = this.widget.camera.positionCartographic.height;
    this.widget.camera.setView({ destination: this.cesium.Cartesian3.fromDegrees(
      point.longitude, point.latitude, Math.min(HOME_HEIGHT, height), this.ellipsoid,
    ) });
    this.widget.scene.requestRender();
  }

  reset() {
    this.center = HOME;
    if (!this.widget) return;
    this.widget.camera.setView({ destination: this.cesium.Cartesian3.fromDegrees(
      HOME.longitude, HOME.latitude, HOME_HEIGHT, this.ellipsoid,
    ) });
    this.widget.scene.requestRender();
  }

  zoom(factor) {
    if (!this.widget) return;
    const { camera, scene } = this.widget;
    const height = camera.positionCartographic.height;
    const next = Math.min(HOME_HEIGHT, Math.max(20000, height / factor));
    camera.zoomIn(height - next);
    scene.requestRender();
  }
}
