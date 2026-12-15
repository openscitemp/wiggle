import {
  DataTexture, FloatType, GLSL3, RedFormat, ShaderMaterial, Vector2,
} from "./vendor/rendering.min.js?v=2";
import { EARTH_RADIUS_M } from "./terrain.js";

// Map and globe use the same cell-centred grid and interpolation as Terrain.elevationAt().
const sampleGrid = /* glsl */ `
  uniform sampler2D heights;
  uniform vec2 gridSize;
  uniform float waterLevel;
  uniform bool globe;
  uniform float heightScale;

  float elevationAt(vec2 coordinate) {
    vec2 cell = vec2(fract(coordinate.x), 1.0 - coordinate.y) * gridSize - 0.5;
    cell.y = clamp(cell.y, 0.0, gridSize.y - 1.0);
    ivec2 first = ivec2(floor(cell));
    int width = int(gridSize.x);
    int west = (first.x + width) % width;
    int east = (west + 1) % width;
    int south = min(first.y + 1, int(gridSize.y) - 1);
    vec2 blend = fract(cell);
    float a = mix(texelFetch(heights, ivec2(west, first.y), 0).r,
                  texelFetch(heights, ivec2(east, first.y), 0).r, blend.x);
    float b = mix(texelFetch(heights, ivec2(west, south), 0).r,
                  texelFetch(heights, ivec2(east, south), 0).r, blend.x);
    return mix(a, b, blend.y);
  }
`;

export const GLOBE_HEIGHT_SCALE = 8 / EARTH_RADIUS_M;

export function createTerrainMaterial(terrain) {
  const { width, height } = terrain.info;
  const texture = new DataTexture(terrain.heights, width, height, RedFormat, FloatType);
  texture.needsUpdate = true;
  return new ShaderMaterial({
    glslVersion: GLSL3,
    uniforms: {
      heights: { value: texture },
      gridSize: { value: new Vector2(width, height) },
      waterLevel: { value: 0 },
      globe: { value: false },
      heightScale: { value: GLOBE_HEIGHT_SCALE },
    },
    vertexShader: /* glsl */ `
      ${sampleGrid}
      out vec2 coordinates;
      out vec3 sphereNormal;

      void main() {
        coordinates = uv;
        vec3 point = position;
        sphereNormal = vec3(0.0, 0.0, 1.0);
        if (globe) {
          vec2 angles = (uv - 0.5) * vec2(6.28318531, 3.14159265);
          sphereNormal = vec3(cos(angles.y) * sin(angles.x),
                              sin(angles.y),
                              cos(angles.y) * cos(angles.x));
          float surface = max(elevationAt(uv), waterLevel);
          point = sphereNormal * (1.0 + surface * heightScale);
        }
        gl_Position = projectionMatrix * modelViewMatrix * vec4(point, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      ${sampleGrid}
      in vec2 coordinates;
      in vec3 sphereNormal;
      out vec4 rgb;

      void main() {
        float elevation = elevationAt(coordinates);
        float relative = elevation - waterLevel;
        vec2 stepSize = 1.0 / gridSize;
        float west = elevationAt(coordinates - vec2(stepSize.x, 0.0));
        float north = elevationAt(coordinates + vec2(0.0, stepSize.y));
        float relief = clamp((west + north - 2.0 * elevation) * 0.00055, -0.31, 0.29);
        vec3 color;
        if (relative < 0.0) {
          float depth = -relative;
          vec3 shelf = mix(vec3(0.30, 0.74, 0.73), vec3(0.10, 0.42, 0.54),
                           smoothstep(0.0, 1200.0, depth));
          color = mix(shelf, vec3(0.047, 0.115, 0.23), smoothstep(500.0, 7000.0, depth));
          color *= 1.0 + relief * 0.60;
        } else {
          vec3 hills = mix(vec3(0.61, 0.67, 0.49), vec3(0.63, 0.45, 0.29),
                           smoothstep(80.0, 2200.0, relative));
          color = mix(hills, vec3(0.95, 0.92, 0.82), smoothstep(1800.0, 5800.0, relative));
          color *= 1.0 + relief;
        }

        vec2 grid = abs(fract((coordinates * vec2(12.0, 6.0)) - 0.5) - 0.5);
        vec2 line = 1.0 - smoothstep(vec2(0.0), max(fwidth(grid), vec2(0.0001)), grid);
        color = mix(color, vec3(0.66, 0.79, 0.84), 0.10 * max(line.x, line.y));
        if (globe) {
          vec3 normal = normalize(mat3(viewMatrix) * normalize(sphereNormal));
          float light = 0.76 + 0.24 * max(0.0, dot(normal, normalize(vec3(-0.40, 0.53, 0.75))));
          float rim = 0.18 * pow(1.0 - clamp(normal.z, 0.0, 1.0), 4.0);
          color = mix(color * light, vec3(0.38, 0.69, 0.76), rim);
        }
        rgb = vec4(color, 1.0);
      }
    `,
  });
}
