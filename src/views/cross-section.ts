import {
  Chart, Filler, LineController, LineElement, LinearScale, PointElement, type Point,
} from "chart.js";
import { ATLANTIC, EARTH_RADIUS_M, type GeoPoint } from "../domain/geo.ts";
import type { FieldLayer, SectionBatch } from "../fields/protocols.ts";
import { defaultTerrainAppearance, type SectionTerrainAppearance } from "./terrain-appearance.ts";

Chart.register(Filler, LineController, LineElement, LinearScale, PointElement);

const KM_PER_DEGREE = Math.PI / 180 * Math.cos(ATLANTIC.latitude * Math.PI / 180) * EARTH_RADIUS_M / 1_000;
const distance = (longitude: number): number => (longitude - ATLANTIC.west) * KM_PER_DEGREE;
const SECTION_KM = distance(ATLANTIC.east);
const LABEL_COLOR = "#a8b9c1";

export class CrossSectionView {
  private readonly events = new AbortController();
  private chart?: Chart<"line", Point[]>;
  private readonly fields = new Map<string, FieldLayer>();
  private longitude = ATLANTIC.west;
  private rock: Point[] = [];

  constructor(
    private readonly surface: HTMLCanvasElement,
    private readonly select: (point: GeoPoint) => void,
    private readonly appearance: SectionTerrainAppearance = defaultTerrainAppearance.section,
  ) {
    surface.addEventListener("keydown", event => {
      if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
      event.preventDefault();
      this.selectAt(this.longitude + (event.key === "ArrowLeft" ? -0.25 : 0.25));
    }, { signal: this.events.signal });
  }

  dispose(): void {
    this.events.abort();
    this.chart?.destroy();
  }

  setSamples(longitudes: Float64Array, heights: Float32Array): void {
    this.rock = Array.from(longitudes, (longitude, index) => ({
      x: distance(longitude),
      y: heights[index] ?? Number.NaN,
    }));
  }

  setField(layer: FieldLayer): void {
    if (layer.batch?.kind === "section") this.fields.set(layer.id, layer);
    else this.fields.delete(layer.id);
    if (this.fields.size === 0) return;
    this.chart?.destroy();
    this.chart = undefined;
    this.drawFields();
  }

  draw(waterLevel: number | undefined, longitude: number, elevation: number): void {
    this.longitude = longitude;
    if (this.fields.size > 0) {
      this.drawFields();
      return;
    }
    this.chart ??= new Chart(this.surface, {
      type: "line",
      data: {
        datasets: [
          { data: [], fill: "start", order: 2, backgroundColor: this.appearance.waterFill, borderColor: this.appearance.waterStroke, borderDash: [5, 5] },
          { data: [], fill: "start", order: 1, backgroundColor: this.appearance.rockFill, borderColor: this.appearance.rockStroke },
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
    water.data = waterLevel === undefined ? [] : [{ x: 0, y: waterLevel }, { x: SECTION_KM, y: waterLevel }];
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

  private drawFields(): void {
    const ratio = devicePixelRatio;
    const outputWidth = Math.max(1, Math.round(this.surface.clientWidth * ratio));
    const outputHeight = Math.max(1, Math.round(this.surface.clientHeight * ratio));
    this.surface.width = outputWidth;
    this.surface.height = outputHeight;
    const context = this.surface.getContext("2d");
    if (!context) return;
    context.clearRect(0, 0, outputWidth, outputHeight);
    let label: SectionBatch | undefined;
    for (const layer of this.fields.values()) {
      const batch = layer.batch;
      if (batch?.kind !== "section") continue;
      const width = batch.x.length;
      const height = batch.y.length;
      if (width * height !== batch.values.length || width === 0 || height === 0) continue;
      this.drawField(context, batch, layer.style?.colors ?? ["#2846d2", "#28d2a4", "#ffe76a"],
        layer.style?.opacity ?? 0.72, outputWidth, outputHeight);
      label = batch;
    }
    if (!label) return;
    context.globalAlpha = 1;
    context.fillStyle = "#ffffffd9";
    context.font = `${12 * ratio}px sans-serif`;
    context.fillText(`${label.y[0] ?? 0} – ${label.y.at(-1) ?? 0}`, 8 * ratio, 18 * ratio);
    context.fillText(label.units ?? "", 8 * ratio, 36 * ratio);
  }

  private drawField(
    context: CanvasRenderingContext2D, batch: SectionBatch, colors: readonly [string, string, string],
    opacity: number, outputWidth: number, outputHeight: number,
  ): void {
    const width = batch.x.length;
    const height = batch.y.length;
    let min = Number.POSITIVE_INFINITY;
    let max = Number.NEGATIVE_INFINITY;
    for (const value of batch.values) if (Number.isFinite(value)) {
      min = Math.min(min, value);
      max = Math.max(max, value);
    }
    const span = max - min || 1;
    const channels = colors.map(color => {
      const parser = document.createElement("canvas").getContext("2d");
      if (!parser) throw new Error("Canvas rendering is unavailable.");
      parser.fillStyle = color;
      parser.fillRect(0, 0, 1, 1);
      return parser.getImageData(0, 0, 1, 1).data;
    });
    const image = new ImageData(width, height);
    for (let index = 0; index < batch.values.length; index++) {
      const fraction = ((batch.values[index] ?? min) - min) / span;
      const segment = fraction < 0.5 ? fraction * 2 : (fraction - 0.5) * 2;
      const first = fraction < 0.5 ? channels[0] : channels[1];
      const second = fraction < 0.5 ? channels[1] : channels[2];
      const offset = index * 4;
      for (let channel = 0; channel < 3; channel++) {
        image.data[offset + channel] = Math.round((first?.[channel] ?? 0) * (1 - segment)
          + (second?.[channel] ?? 0) * segment);
      }
      image.data[offset + 3] = Number.isFinite(batch.values[index]) ? 255 : 0;
    }
    const source = document.createElement("canvas");
    source.width = width;
    source.height = height;
    source.getContext("2d")?.putImageData(image, 0, 0);
    context.imageSmoothingEnabled = true;
    context.globalAlpha = Math.max(0, Math.min(1, opacity));
    context.drawImage(source, 0, 0, outputWidth, outputHeight);
  }
}
