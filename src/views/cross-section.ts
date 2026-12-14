import {
  Chart, Filler, LineController, LineElement, LinearScale, PointElement, type Point,
} from "chart.js";
import { ATLANTIC, EARTH_RADIUS_M, type GeoPoint } from "../domain/geo.ts";
import type { SectionBatch } from "../fields/protocols.ts";

Chart.register(Filler, LineController, LineElement, LinearScale, PointElement);

const KM_PER_DEGREE = Math.PI / 180 * Math.cos(ATLANTIC.latitude * Math.PI / 180) * EARTH_RADIUS_M / 1_000;
const distance = (longitude: number): number => (longitude - ATLANTIC.west) * KM_PER_DEGREE;
const SECTION_KM = distance(ATLANTIC.east);
const LABEL_COLOR = "#a8b9c1";

export class CrossSectionView {
  private chart?: Chart<"line", Point[]>;
  private longitude = ATLANTIC.west;
  private rock: Point[] = [];
  private section?: SectionBatch;

  constructor(
    private readonly surface: HTMLCanvasElement,
    private readonly select: (point: GeoPoint) => void,
  ) {
    surface.addEventListener("keydown", event => {
      if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
      event.preventDefault();
      this.selectAt(this.longitude + (event.key === "ArrowLeft" ? -0.25 : 0.25));
    });
  }

  setSamples(longitudes: Float64Array, heights: Float32Array): void {
    this.rock = Array.from(longitudes, (longitude, index) => ({
      x: distance(longitude),
      y: heights[index] ?? Number.NaN,
    }));
  }

  setField(batch: SectionBatch | undefined): void {
    this.section = batch;
    if (!batch) return;
    this.chart?.destroy();
    this.chart = undefined;
    this.drawField(batch);
  }

  draw(waterLevel: number, longitude: number, elevation: number): void {
    this.longitude = longitude;
    if (this.section) {
      this.drawField(this.section);
      return;
    }
    this.chart ??= new Chart(this.surface, {
      type: "line",
      data: {
        datasets: [
          { data: [], fill: "start", order: 2, backgroundColor: "#22617b", borderColor: "#87dae8", borderDash: [5, 5] },
          { data: [], fill: "start", order: 1, backgroundColor: "#48443a", borderColor: "#c8bd8b" },
          { data: [], pointRadius: 4, backgroundColor: "#ffefac", pointBorderWidth: 0 },
        ],
      },
      options: {
        animation: false,
        parsing: false,
        maintainAspectRatio: false,
        elements: { line: { borderWidth: 1.5 }, point: { radius: 0 } },
        events: ["click"],
        onClick: event => {
          const x = event.x;
          const scale = this.chart?.scales.x;
          const value = x === null ? undefined : scale?.getValueForPixel(x);
          if (value !== undefined) this.selectAt(ATLANTIC.west + value / KM_PER_DEGREE);
        },
        layout: { padding: { top: 68, right: 10, bottom: 8, left: 10 } },
        scales: {
          x: {
            type: "linear", min: 0, max: SECTION_KM,
            ticks: { color: LABEL_COLOR, maxTicksLimit: 6 },
            title: { display: true, text: "Distance east from North America (km) · 35° N", color: LABEL_COLOR },
            grid: { display: false },
          },
          y: {
            type: "linear", grace: "5%",
            ticks: { color: LABEL_COLOR, maxTicksLimit: 7 },
            title: { display: true, text: "Elevation (m)", color: LABEL_COLOR },
            grid: { color: "#bfd4de2a" },
          },
        },
      },
    });
    const [water, rock, chosen] = this.chart.data.datasets;
    if (!water || !rock || !chosen) throw new Error("The cross-section datasets are incomplete.");
    water.data = [{ x: 0, y: waterLevel }, { x: SECTION_KM, y: waterLevel }];
    rock.data = this.rock;
    chosen.data = [{ x: distance(longitude), y: elevation }];
    this.chart.update("none");
  }

  private selectAt(longitude: number): void {
    this.select({
      longitude: Math.max(ATLANTIC.west, Math.min(ATLANTIC.east, longitude)),
      latitude: ATLANTIC.latitude,
    });
  }

  private drawField(batch: SectionBatch): void {
    const width = batch.x.length;
    const height = batch.y.length;
    if (width * height !== batch.values.length || width === 0 || height === 0) return;
    const ratio = devicePixelRatio;
    const outputWidth = Math.max(1, Math.round(this.surface.clientWidth * ratio));
    const outputHeight = Math.max(1, Math.round(this.surface.clientHeight * ratio));
    this.surface.width = outputWidth;
    this.surface.height = outputHeight;
    const context = this.surface.getContext("2d");
    if (!context) return;
    let min = Number.POSITIVE_INFINITY;
    let max = Number.NEGATIVE_INFINITY;
    for (const value of batch.values) if (Number.isFinite(value)) {
      min = Math.min(min, value);
      max = Math.max(max, value);
    }
    const span = max - min || 1;
    const image = new ImageData(width, height);
    for (let index = 0; index < batch.values.length; index++) {
      const fraction = ((batch.values[index] ?? min) - min) / span;
      const offset = index * 4;
      image.data[offset] = Math.round(40 + 215 * fraction);
      image.data[offset + 1] = Math.round(70 + 165 * (1 - Math.abs(fraction - 0.5) * 2));
      image.data[offset + 2] = Math.round(210 - 170 * fraction);
      image.data[offset + 3] = Number.isFinite(batch.values[index]) ? 255 : 0;
    }
    const source = document.createElement("canvas");
    source.width = width;
    source.height = height;
    source.getContext("2d")?.putImageData(image, 0, 0);
    context.imageSmoothingEnabled = true;
    context.drawImage(source, 0, 0, outputWidth, outputHeight);
    context.fillStyle = "#ffffffd9";
    context.font = `${12 * ratio}px sans-serif`;
    context.fillText(`${batch.y[0] ?? 0} – ${batch.y.at(-1) ?? 0}`, 8 * ratio, 18 * ratio);
    context.fillText(batch.units ?? "", 8 * ratio, 36 * ratio);
  }
}
