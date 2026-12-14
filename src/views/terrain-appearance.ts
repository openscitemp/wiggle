import type * as Cesium from "cesium";
import type { ExpressionValue } from "ol/expr/expression.js";
import type { Style } from "ol/layer/WebGLTile.js";

export interface GlobeTerrainAppearance {
  material: Cesium.Material;
  sea: Cesium.Primitive;
  update(waterLevel: number | undefined): void;
  dispose(): void;
}

export interface SectionTerrainAppearance {
  waterFill: string;
  waterStroke: string;
  rockFill: string;
  rockStroke: string;
}

export interface TerrainAppearanceProvider {
  flat: (metersPerUnit: number) => { overview: Style; detail: Style };
  globe: (cesium: typeof Cesium, heightScale: number) => GlobeTerrainAppearance;
  section: SectionTerrainAppearance;
}

const relative: ExpressionValue = ["-", ["band", 1], ["var", "water"]];
const waterColor: ExpressionValue = ["case", ["<", relative, 0],
  ["interpolate", ["linear"], relative, -7500, "#142947", -1800, "#216079", 0, "#54bcba"],
  ["interpolate", ["linear"], relative, 0, "#9cab7d", 2400, "#a37850", 6500, "#f0eadd"],
];
const monochromeColor: ExpressionValue = ["interpolate", ["linear"], ["band", 1],
  -7_500, "#1a222b", 0, "#778189", 6_500, "#f1f3f4",
];
const terrainColor: ExpressionValue = ["case", ["==", ["var", "waterEnabled"], 1], waterColor, monochromeColor];
const sampleSpan: ExpressionValue = ["clamp", ["*", 2 * Math.SQRT2, ["resolution"], ["var", "metersPerUnit"]], 1, 1e8];
const northwestSlope: ExpressionValue = ["/", ["-", ["band", 1, -1, -1], ["band", 1, 1, 1]], sampleSpan];
const light: ExpressionValue = ["clamp", ["+", 235, ["*", 150, northwestSlope]], 150, 255];

function colorRamp(stops: readonly (readonly [number, string])[]): HTMLCanvasElement {
  const ramp = document.createElement("canvas");
  ramp.width = 2_048;
  ramp.height = 1;
  const context = ramp.getContext("2d");
  if (!context) throw new Error("Canvas rendering is unavailable.");
  const colors = context.createLinearGradient(0, 0, ramp.width, 0);
  for (const [position, color] of stops) colors.addColorStop(position, color);
  context.fillStyle = colors;
  context.fillRect(0, 0, ramp.width, 1);
  return ramp;
}

export const defaultTerrainAppearance: TerrainAppearanceProvider = {
  flat: metersPerUnit => ({
    overview: { variables: { water: 0, waterEnabled: 0 }, color: terrainColor },
    detail: { variables: { water: 0, waterEnabled: 0, metersPerUnit }, color: ["*", terrainColor, ["color", light]] },
  }),
  globe(C, heightScale) {
    const ramps = {
      monochrome: colorRamp([[0, "#1a222b"], [0.5, "#778189"], [1, "#f1f3f4"]]),
      water: colorRamp([[0, "#142947"], [0.38, "#216079"], [0.499, "#54bcba"],
        [0.501, "#9cab7d"], [0.67, "#a37850"], [1, "#f0eadd"]]),
    };
    const material = C.Material.fromType("ElevationRamp", { image: ramps.monochrome });
    const sea = new C.Primitive({
      asynchronous: false,
      show: false,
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
    });
    const uniforms = material.uniforms as { image: HTMLCanvasElement; minimumHeight: number; maximumHeight: number };
    return { material, sea, dispose: () => { material.destroy(); }, update(waterLevel) {
      const level = waterLevel ?? 0;
      uniforms.image = waterLevel === undefined ? ramps.monochrome : ramps.water;
      uniforms.minimumHeight = (level - 7_500) * heightScale;
      uniforms.maximumHeight = (level + 7_500) * heightScale;
    } };
  },
  section: { waterFill: "#22617b", waterStroke: "#87dae8", rockFill: "#4f5961", rockStroke: "#d5dadd" },
};
