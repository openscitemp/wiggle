import {
  Chart, Filler, LineController, LineElement, LinearScale, PointElement, type Point,
} from "chart.js";
import { ATLANTIC, EARTH_RADIUS_M, type GeoPoint } from "../domain/geo.ts";
import { snowPosition } from "../domain/snow.ts";
import type { CoverageFrame } from "../data/protocols.ts";

Chart.register(Filler, LineController, LineElement, LinearScale, PointElement);

const KM_PER_DEGREE = Math.PI / 180 * Math.cos(ATLANTIC.latitude * Math.PI / 180) * EARTH_RADIUS_M / 1_000;
const distance = (longitude: number): number => (longitude - ATLANTIC.west) * KM_PER_DEGREE;
const SECTION_KM = distance(ATLANTIC.east);
const LABEL_COLOR = "#a8b9c1";

export class CrossSectionView {
  private readonly events = new AbortController();
  private chart?: Chart<"line", Point[]>;
  private longitude = ATLANTIC.west;
  private longitudes: Float64Array<ArrayBufferLike> = new Float64Array();
  private rock: Point[] = [];
  private snow?: CoverageFrame;

  constructor(
    private readonly surface: HTMLCanvasElement,
    private readonly select: (point: GeoPoint) => void,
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
    this.longitudes = longitudes;
    this.rock = Array.from(longitudes, (longitude, index) => ({
      x: distance(longitude),
      y: heights[index] ?? Number.NaN,
    }));
  }

  setSnow(snow: CoverageFrame | undefined): void {
    this.snow = snow;
  }

  draw(waterLevel: number, longitude: number, elevation: number): void {
    this.longitude = longitude;
    this.chart ??= new Chart(this.surface, {
      type: "line",
      data: {
        datasets: [
          { data: [], fill: "start", order: 2, backgroundColor: "#22617b", borderColor: "#87dae8", borderDash: [5, 5] },
          { data: [], fill: "start", order: 1, backgroundColor: "#48443a", borderColor: "#c8bd8b" },
          { data: [], showLine: false, pointRadius: 2.5, backgroundColor: "#e9f8ff", pointBorderWidth: 0 },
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
    const [water, rock, snow, chosen] = this.chart.data.datasets;
    if (!water || !rock || !snow || !chosen) throw new Error("The cross-section datasets are incomplete.");
    water.data = [{ x: 0, y: waterLevel }, { x: SECTION_KM, y: waterLevel }];
    rock.data = this.rock;
    const coverage = this.snow;
    snow.data = coverage ? this.rock.flatMap((point, index) => {
      const longitudeAtPoint = this.longitudes[index];
      if (longitudeAtPoint === undefined || !Number.isFinite(point.y)) return [];
      const [row, column] = snowPosition(coverage.width, coverage.height, longitudeAtPoint, ATLANTIC.latitude);
      return (coverage.values[row * coverage.width + column] ?? 0) > 0 ? [point] : [];
    }) : [];
    chosen.data = [{ x: distance(longitude), y: elevation }];
    this.chart.update("none");
  }

  private selectAt(longitude: number): void {
    this.select({
      longitude: Math.max(ATLANTIC.west, Math.min(ATLANTIC.east, longitude)),
      latitude: ATLANTIC.latitude,
    });
  }
}
