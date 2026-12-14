import { ATLANTIC, EARTH_RADIUS_M, sampleAtlantic } from "./terrain.js";

const span = ATLANTIC.east - ATLANTIC.west;
const sectionKm = span * Math.PI / 180 * Math.cos(ATLANTIC.latitude * Math.PI / 180)
  * EARTH_RADIUS_M / 1000;

export class SectionView {
  constructor(surface, terrain, select) {
    this.surface = surface;
    this.context = surface.getContext("2d");
    this.terrain = terrain;
    this.samples = sampleAtlantic(terrain);
    this.low = Math.min(...this.samples.map(({ elevation }) => elevation));
    this.high = Math.max(...this.samples.map(({ elevation }) => elevation));
    surface.addEventListener("click", (event) => {
      const position = (event.offsetX - this.left) / this.plotWidth;
      if (position >= 0 && position <= 1) {
        select({ longitude: ATLANTIC.west + position * span, latitude: ATLANTIC.latitude });
      }
    });
    surface.addEventListener("keydown", (event) => {
      if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
      event.preventDefault();
      const step = event.key === "ArrowLeft" ? -0.25 : 0.25;
      const longitude = Math.max(ATLANTIC.west, Math.min(ATLANTIC.east, this.longitude + step));
      select({ longitude, latitude: ATLANTIC.latitude });
    });
  }

  draw(waterLevel, longitude) {
    this.longitude = longitude;
    const { clientWidth: width, clientHeight: height } = this.surface;
    if (!width || !height) return;
    const scale = Math.min(window.devicePixelRatio || 1, 2);
    const pixelWidth = Math.round(width * scale);
    const pixelHeight = Math.round(height * scale);
    if (this.surface.width !== pixelWidth) this.surface.width = pixelWidth;
    if (this.surface.height !== pixelHeight) this.surface.height = pixelHeight;
    const ctx = this.context;
    ctx.setTransform(scale, 0, 0, scale, 0, 0);
    ctx.clearRect(0, 0, width, height);
    ctx.font = "11px system-ui";
    ctx.lineWidth = 1;

    const left = this.left = width > 520 ? 62 : 51;
    const plotWidth = this.plotWidth = width - left - 19;
    const top = 19;
    const bottom = height - 43;
    const low = Math.min(this.low, waterLevel);
    const high = Math.max(this.high, waterLevel);
    const tick = Math.max(100, Math.ceil((high - low) / 5000) * 1000);
    const minimum = Math.floor(low / tick) * tick - tick / 4;
    const maximum = Math.ceil(high / tick) * tick + tick / 4;
    const y = (elevation) => top + (maximum - elevation) / (maximum - minimum) * (bottom - top);
    const x = (longitude) => left + (longitude - ATLANTIC.west) / span * plotWidth;
    const traceTerrain = () => {
      ctx.beginPath();
      ctx.moveTo(left, y(this.samples[0].elevation));
      for (const { longitude, elevation } of this.samples) ctx.lineTo(x(longitude), y(elevation));
    };

    const waterY = y(waterLevel);
    const water = ctx.createLinearGradient(0, waterY, 0, bottom);
    water.addColorStop(0, "#27738b");
    water.addColorStop(1, "#122b4d");
    ctx.fillStyle = water;
    ctx.fillRect(left, waterY, plotWidth, bottom - waterY);

    const rock = ctx.createLinearGradient(0, top, 0, bottom);
    rock.addColorStop(0, "#a48f69");
    rock.addColorStop(1, "#434239");
    traceTerrain();
    ctx.lineTo(left + plotWidth, bottom);
    ctx.lineTo(left, bottom);
    ctx.closePath();
    ctx.fillStyle = rock;
    ctx.fill();

    ctx.textAlign = "right";
    ctx.textBaseline = "middle";
    const meters = new Intl.NumberFormat("en", { maximumFractionDigits: 0 });
    for (let elevation = Math.ceil(minimum / tick) * tick; elevation <= maximum; elevation += tick) {
      const line = y(elevation);
      ctx.strokeStyle = "rgba(191, 212, 222, 0.17)";
      ctx.beginPath();
      ctx.moveTo(left, line);
      ctx.lineTo(left + plotWidth, line);
      ctx.stroke();
      ctx.fillStyle = "#a8b9c1";
      ctx.fillText(meters.format(elevation), left - 8, line);
    }
    ctx.fillStyle = "#a8b9c1";
    ctx.fillText("m", left - 8, top - 5);

    traceTerrain();
    ctx.strokeStyle = "#c8bd8b";
    ctx.lineWidth = 1.6;
    ctx.stroke();

    ctx.strokeStyle = "#87dae8";
    ctx.lineWidth = 1;
    ctx.setLineDash([5, 5]);
    ctx.beginPath();
    ctx.moveTo(left, waterY);
    ctx.lineTo(left + plotWidth, waterY);
    ctx.stroke();
    ctx.setLineDash([]);

    const chosenX = x(longitude);
    const chosenY = y(this.terrain.elevationAt(longitude, ATLANTIC.latitude));
    ctx.strokeStyle = "rgba(255, 239, 172, 0.55)";
    ctx.beginPath();
    ctx.moveTo(chosenX, top);
    ctx.lineTo(chosenX, bottom);
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(chosenX, chosenY, 4, 0, Math.PI * 2);
    ctx.fillStyle = "#ffefac";
    ctx.fill();

    ctx.fillStyle = "#a8b9c1";
    ctx.textAlign = "left";
    ctx.fillText("North America", left, bottom + 18);
    ctx.textAlign = "right";
    ctx.fillText("North Africa", left + plotWidth, bottom + 18);
    ctx.textAlign = "center";
    ctx.fillText(`${meters.format(sectionKm)} km along 35° N`, left + plotWidth / 2, bottom + 37);
  }
}
