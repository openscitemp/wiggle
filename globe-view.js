import {
  Mesh, OrthographicCamera, PlaneGeometry,
  Scene, Vector3, WebGLRenderer,
} from "./vendor/rendering.min.js?v=2";
import { ATLANTIC, wrapLongitude } from "./terrain.js";
import { createTerrainMaterial, GLOBE_HEIGHT_SCALE } from "./terrain-material.js";

const RAD = Math.PI / 180;
const clamp = (value, min, max) => Math.max(min, Math.min(max, value));

function globePoint(longitude, latitude, radius = 1) {
  const lon = longitude * RAD;
  const lat = latitude * RAD;
  return new Vector3(
    radius * Math.cos(lat) * Math.sin(lon),
    radius * Math.sin(lat),
    radius * Math.cos(lat) * Math.cos(lon),
  );
}

export class GlobeView {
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
    this.reset();

    overlay.addEventListener("pointerdown", (event) => {
      if (!event.isPrimary || event.button !== 0) return;
      overlay.setPointerCapture(event.pointerId);
      this.drag = { x: event.clientX, y: event.clientY, moved: false };
    });
    overlay.addEventListener("pointermove", (event) => {
      if (!event.isPrimary || !this.drag) return;
      const dx = event.clientX - this.drag.x;
      const dy = event.clientY - this.drag.y;
      if (this.drag.moved || Math.hypot(dx, dy) > 3) {
        this.drag = { x: event.clientX, y: event.clientY, moved: true };
        this.pan(dx, dy);
      }
    });
    overlay.addEventListener("pointerup", (event) => {
      if (!event.isPrimary || !this.drag) return;
      if (!this.drag.moved) {
        const point = this.locationAt(event.offsetX, event.offsetY);
        if (point) this.select(point);
      }
      this.drag = null;
    });
    overlay.addEventListener("lostpointercapture", () => { this.drag = null; });
    overlay.addEventListener("wheel", (event) => {
      event.preventDefault();
      this.zoom(event.deltaY < 0 ? 1.16 : 1 / 1.16);
    }, { passive: false });
    overlay.addEventListener("keydown", (event) => {
      const movement = {
        ArrowLeft: [30, 0], ArrowRight: [-30, 0], ArrowUp: [0, 30], ArrowDown: [0, -30],
      }[event.key];
      if (!movement) return;
      event.preventDefault();
      this.pan(...movement);
    });
  }

  reset() {
    this.globe = { longitude: -32, latitude: 19, zoom: 1 };
    this.redraw();
  }

  zoom(factor) {
    this.globe.zoom = clamp(this.globe.zoom * factor, 1, 8);
    this.redraw();
  }

  focus(point) {
    this.globe.longitude = point.longitude;
    this.globe.latitude = point.latitude;
    this.redraw();
  }

  pan(dx, dy) {
    const scale = 115 / Math.min(this.width, this.height) / this.globe.zoom;
    this.globe.longitude = wrapLongitude(this.globe.longitude - dx * scale);
    this.globe.latitude = clamp(this.globe.latitude + dy * scale, -89.9, 89.9);
    this.redraw();
  }

  draw(waterLevel, selection) {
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
    this.waterLevel = waterLevel;
    this.material.uniforms.waterLevel.value = waterLevel;

    const aspect = width / height;
    const halfHeight = Math.max(1.14, 1.14 / aspect) / this.globe.zoom;
    this.camera.left = -halfHeight * aspect;
    this.camera.right = halfHeight * aspect;
    this.camera.bottom = -halfHeight;
    this.camera.top = halfHeight;
    this.camera.position.copy(globePoint(this.globe.longitude, this.globe.latitude, 3));
    this.camera.lookAt(0, 0, 0);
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
    const point = globePoint(longitude, latitude, this.surfaceRadius(longitude, latitude));
    if (point.dot(this.camera.position) <= 0) return null;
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
