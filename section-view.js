import { ATLANTIC, EARTH_RADIUS_M, atlanticLongitudes } from "./terrain-grid.js?v=7";
import { Chart, Filler, LineController, LineElement, LinearScale, PointElement } from "./vendor/rendering.min.js?v=7";

Chart.register(Filler, LineController, LineElement, LinearScale, PointElement);

const kmPerDegree = Math.PI / 180 * Math.cos(ATLANTIC.latitude * Math.PI / 180) * EARTH_RADIUS_M / 1000;
const distance = (longitude) => (longitude - ATLANTIC.west) * kmPerDegree;
const sectionKm = distance(ATLANTIC.east);
const labels = "#a8b9c1";

export class SectionView {
  constructor(surface, terrain, select) {
    this.surface = surface;
    this.select = select;
    const longitudes = atlanticLongitudes(360 / terrain.info.width);
    this.setSamples({ longitudes, heights: longitudes.map(lon => terrain.elevationAt(lon, ATLANTIC.latitude)) });
    surface.addEventListener("keydown", (event) => {
      if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
      event.preventDefault();
      const step = event.key === "ArrowLeft" ? -0.25 : 0.25;
      this.selectAt(this.longitude + step);
    });
  }

  setSamples({ longitudes, heights }) {
    this.rock = Array.from(longitudes, (longitude, index) => ({ x: distance(longitude), y: heights[index] }));
  }

  selectAt(longitude) {
    this.select({
      longitude: Math.max(ATLANTIC.west, Math.min(ATLANTIC.east, longitude)),
      latitude: ATLANTIC.latitude,
    });
  }

  draw(waterLevel, longitude, elevation) {
    this.longitude = longitude;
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
        onClick: ({ x }, _elements, chart) => this.selectAt(ATLANTIC.west + chart.scales.x.getValueForPixel(x) / kmPerDegree),
        layout: { padding: { top: 68, right: 10, bottom: 8, left: 10 } },
        scales: {
          x: {
            type: "linear", min: 0, max: sectionKm,
            ticks: { color: labels, maxTicksLimit: 6 },
            title: { display: true, text: "Distance east from North America (km) · 35° N", color: labels },
            grid: { display: false },
          },
          y: {
            type: "linear", grace: "5%",
            ticks: { color: labels, maxTicksLimit: 7 },
            title: { display: true, text: "Elevation (m)", color: labels },
            grid: { color: "#bfd4de2a" },
          },
        },
      },
    });
    const [water, rock, chosen] = this.chart.data.datasets;
    water.data = [{ x: 0, y: waterLevel }, { x: sectionKm, y: waterLevel }];
    rock.data = this.rock;
    chosen.data = [{ x: distance(longitude), y: elevation }];
    this.chart.update("none");
  }
}
