import {
  geoEquirectangular, geoEqualEarth, Mesh, OrthographicCamera, PlaneGeometry, pointer,
  Scene, selectElement, Vector3, WebGLRenderer, zoom, zoomIdentity,
} from "./vendor/rendering.min.js?v=2";
import { ATLANTIC, wrapLongitude } from "./terrain.js";
import { createTerrainMaterial, GLOBE_HEIGHT_SCALE } from "./terrain-material.js?v=2";

const RAD = Math.PI / 180;
const clamp = (value, min, max) => Math.max(min, Math.min(max, value));

const projections = {
  equirectangular: geoEquirectangular(),
  "equal-earth": geoEqualEarth(),
};
for (const projection of Object.values(projections)) {
  projection.translate([0, 0]).scale(1);
  projection.scale(1 / projection([180, 0])[0]);
}

function globePoint(longitude, latitude, radius = 1) {
  const lon = longitude * RAD;
  const lat = latitude * RAD;
  return new Vector3(
    radius * Math.cos(lat) * Math.sin(lon),
    radius * Math.sin(lat),
    radius * Math.cos(lat) * Math.cos(lon),
  );
}

export class MapView {
  constructor(surface, overlay, terrain, landmarks, { select, redraw }) {
    this.surface = surface;
    this.overlay = overlay;
    this.terrain = terrain;
    this.landmarks = landmarks;
    this.select = select;
    this.redraw = redraw;
    this.canvas = overlay.getContext("2d");
    this.renderer = new WebGLRenderer({ canvas: surface, alpha: true, antialias: true });
    this.scene = new Scene();
    this.camera = new OrthographicCamera(-1, 1, 1, -1, 0.1, 10);
    this.material = createTerrainMaterial(terrain);
    this.flatGeometry = new PlaneGeometry(2, 1, 36, 180);
    this.sphereGrid = new PlaneGeometry(2, 1, 360, 180);
    this.mesh = new Mesh(this.flatGeometry, this.material);
    // Globe vertices are transformed into a sphere in the vertex shader.
    this.mesh.frustumCulled = false;
    this.scene.add(this.mesh);
    this.mode = "flat";

    const viewport = window.visualViewport;
    const browserZoomed = () => (viewport?.scale ?? 1) > 1.01;
    const updateTouchAction = () => {
      // A magnified page needs browser gestures to get back to normal size.
      overlay.style.touchAction = browserZoomed() ? "auto" : "none";
    };
    viewport?.addEventListener("resize", updateTouchAction);
    updateTouchAction();

    const gestures = zoom().scaleExtent([1, 8]).clickDistance(3);
    const defaultFilter = gestures.filter();
    gestures.filter((event) => !browserZoomed() && defaultFilter(event));
    let previous = zoomIdentity;
    gestures.on("zoom", ({ transform }) => {
      if (transform === previous) return;
      const ratio = transform.k / previous.k;
      // Convert D3's screen-space transform to the active camera's relative pan.
      const dx = transform.x - ratio * previous.x + (ratio - 1) * overlay.clientWidth / 2;
      const dy = transform.y - ratio * previous.y + (ratio - 1) * overlay.clientHeight / 2;
      previous = transform;
      this[this.mode].zoom = transform.k;
      if (this.mode === "flat" && transform.k === 1) this.flat.x = this.flat.y = 0;
      this.pan(dx, dy);
    });
    const controls = selectElement(overlay).call(gestures);
    this.zoom = (factor) => controls.call(gestures.scaleBy, factor);
    this.syncZoom = () => {
      previous = zoomIdentity.scale(this[this.mode].zoom);
      controls.call(gestures.transform, previous);
    };
    overlay.addEventListener("click", (event) => {
      const point = this.locationAt(...pointer(event, overlay));
      if (point) this.select(point);
    });
    overlay.addEventListener("keydown", (event) => {
      const movement = {
        ArrowLeft: [30, 0], ArrowRight: [-30, 0], ArrowUp: [0, 30], ArrowDown: [0, -30],
      }[event.key];
      if (!movement) return;
      event.preventDefault();
      this.pan(...movement);
    });
    this.reset();
    this.setProjection("equirectangular");
  }

  reset() {
    this.flat = { x: 0, y: 0, zoom: 1 };
    this.globe = { longitude: -32, latitude: 19, zoom: 1 };
    this.syncZoom();
    this.redraw();
  }

  focus(point) {
    this.globe.longitude = point.longitude;
    this.globe.latitude = point.latitude;
    if (this.flat.zoom > 1) {
      const [x, y] = this.flatProjection([point.longitude, point.latitude]);
      this.flat.x = x;
      this.flat.y = -y;
    }
    this.redraw();
  }

  setProjection(name) {
    const projection = projections[name];
    if (this.flatProjection) {
      const centre = this.flatProjection.invert([this.flat.x, -this.flat.y]);
      const [x, y] = projection(centre);
      if (Number.isFinite(x) && Number.isFinite(y)) {
        this.flat.x = clamp(x, -0.99, 0.99);
        this.flat.y = clamp(-y, -0.49, 0.49);
      }
    }
    this.flatProjection = projection;
    this.flatHeight = -projection([0, 90])[1];
    const { position, uv } = this.flatGeometry.attributes;
    for (let i = 0; i < position.count; i++) {
      const longitude = (uv.getX(i) - 0.5) * 360;
      const latitude = (uv.getY(i) - 0.5) * 180;
      const [x, y] = projection([longitude, latitude]);
      position.setXY(i, x, -y);
    }
    position.needsUpdate = true;
    this.redraw();
  }

  pan(dx, dy) {
    if (this.mode === "globe") {
      const scale = 115 / Math.min(this.width, this.height) / this.globe.zoom;
      this.globe.longitude = wrapLongitude(this.globe.longitude - dx * scale);
      this.globe.latitude = clamp(this.globe.latitude + dy * scale, -89.9, 89.9);
    } else if (this.flat.zoom > 1) {
      const scale = 2 * this.fitHeight / (this.height * this.flat.zoom);
      this.flat.x = clamp(this.flat.x - dx * scale, -0.99, 0.99);
      this.flat.y = clamp(this.flat.y + dy * scale, -0.49, 0.49);
    }
    this.redraw();
  }

  draw(mode, waterLevel, selection) {
    const width = this.overlay.clientWidth;
    const height = this.overlay.clientHeight;
    if (!width || !height) return;
    const deviceScale = Math.min(window.devicePixelRatio || 1, 2);
    if (width !== this.width || height !== this.height || deviceScale !== this.deviceScale) {
      this.width = width;
      this.height = height;
      this.deviceScale = deviceScale;
      this.renderer.setPixelRatio(deviceScale);
      this.renderer.setSize(width, height, false);
      this.overlay.width = Math.round(width * deviceScale);
      this.overlay.height = Math.round(height * deviceScale);
      this.canvas.setTransform(deviceScale, 0, 0, deviceScale, 0, 0);
    }
    if (mode !== this.mode) {
      this.mode = mode;
      this.syncZoom();
    }
    this.waterLevel = waterLevel;
    const spherical = mode === "globe";
    this.mesh.geometry = spherical ? this.sphereGrid : this.flatGeometry;
    this.material.uniforms.globe.value = spherical;
    this.material.uniforms.waterLevel.value = waterLevel;

    const aspect = width / height;
    this.fitHeight = spherical
      ? Math.max(1.14, 1.14 / aspect)
      : Math.max(this.flatHeight + 0.06, 1.07 / aspect);
    const halfHeight = this.fitHeight / this[mode].zoom;
    this.camera.left = -halfHeight * aspect;
    this.camera.right = halfHeight * aspect;
    this.camera.bottom = -halfHeight;
    this.camera.top = halfHeight;
    if (spherical) {
      this.camera.position.copy(globePoint(this.globe.longitude, this.globe.latitude, 3));
      this.camera.lookAt(0, 0, 0);
    } else {
      const { x, y } = this.flat;
      this.camera.position.set(x, y, 3);
      this.camera.lookAt(x, y, 0);
    }
    this.camera.updateProjectionMatrix();
    this.renderer.render(this.scene, this.camera);
    this.drawOverlay(selection);
  }

  surfaceRadius(longitude, latitude) {
    return 1 + GLOBE_HEIGHT_SCALE * Math.max(
      this.waterLevel, this.terrain.elevationAt(longitude, latitude),
    );
  }

  locationAt(x, y) {
    const point = new Vector3(x / this.width * 2 - 1, 1 - y / this.height * 2, 0);
    if (this.mode === "flat") {
      point.unproject(this.camera);
      const [longitude, latitude] = this.flatProjection.invert([point.x, -point.y]);
      if (!Number.isFinite(longitude) || !Number.isFinite(latitude)
        || Math.abs(longitude) > 180 || Math.abs(latitude) > 90) return null;
      const [x, y] = this.flatProjection([longitude, latitude]);
      // The inverse can wrap longitudes outside the projected outline.
      return Math.hypot(point.x - x, point.y + y) < 0.0001 ? { longitude, latitude } : null;
    }

    const origin = point.setZ(-1).unproject(this.camera);
    const direction = this.camera.getWorldDirection(new Vector3());
    const nearest = -origin.dot(direction);
    const offsetSquared = origin.lengthSq() - nearest * nearest;
    let radius = 1 + GLOBE_HEIGHT_SCALE * Math.max(this.waterLevel, 0);
    let longitude;
    let latitude;
    // Refine the spherical pick against the elevation or water at that coordinate.
    for (let step = 0; step < 4; step++) {
      if (offsetSquared > radius * radius) return null;
      const hit = origin.clone().addScaledVector(direction, nearest - Math.sqrt(radius * radius - offsetSquared));
      longitude = Math.atan2(hit.x, hit.z) / RAD;
      latitude = Math.asin(clamp(hit.y / radius, -1, 1)) / RAD;
      radius = this.surfaceRadius(longitude, latitude);
    }
    return { longitude, latitude };
  }

  screenPoint({ longitude, latitude }) {
    let point;
    if (this.mode === "flat") {
      const [x, y] = this.flatProjection([longitude, latitude]);
      point = new Vector3(x, -y, 0);
    } else {
      point = globePoint(longitude, latitude, this.surfaceRadius(longitude, latitude));
      if (point.dot(this.camera.position) <= 0) return null;
    }
    point.project(this.camera);
    return [(point.x + 1) * this.width / 2, (1 - point.y) * this.height / 2];
  }

  drawOverlay(selection) {
    const ctx = this.canvas;
    ctx.clearRect(0, 0, this.width, this.height);
    ctx.save();
    ctx.lineWidth = 1.6;
    ctx.strokeStyle = "#eaffed";
    ctx.setLineDash([4, 4]);
    ctx.beginPath();
    let drawing = false;
    for (let i = 0; i <= 100; i++) {
      const longitude = ATLANTIC.west + i / 100 * (ATLANTIC.east - ATLANTIC.west);
      const point = this.screenPoint({ longitude, latitude: ATLANTIC.latitude });
      if (!point) {
        drawing = false;
        continue;
      }
      if (drawing) ctx.lineTo(...point);
      else ctx.moveTo(...point);
      drawing = true;
    }
    ctx.stroke();
    ctx.restore();

    for (const landmark of this.landmarks) {
      if (landmark.type !== "city") continue;
      const point = this.screenPoint(landmark);
      if (!point) continue;
      ctx.beginPath();
      ctx.arc(...point, 2.3, 0, Math.PI * 2);
      ctx.fillStyle = "#131f2a";
      ctx.fill();
      ctx.strokeStyle = "#fff4cf";
      ctx.lineWidth = 1;
      ctx.stroke();
    }

    const marker = this.screenPoint(selection);
    if (!marker) return;
    ctx.beginPath();
    ctx.arc(...marker, 5, 0, Math.PI * 2);
    ctx.lineWidth = 4;
    ctx.strokeStyle = "#12232b";
    ctx.stroke();
    ctx.lineWidth = 1.8;
    ctx.strokeStyle = "#ffefac";
    ctx.stroke();
  }
}
