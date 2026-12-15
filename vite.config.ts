import react, { reactCompilerPreset } from "@vitejs/plugin-react";
import babel from "@rolldown/plugin-babel";
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { defineConfig } from "vite";
import { viteStaticCopy } from "vite-plugin-static-copy";

function buildCommit(): string {
  try {
    return execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: import.meta.dirname, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return "";
  }
}

export default defineConfig({
  base: "./",
  define: { __BUILD_COMMIT__: JSON.stringify(buildCommit()) },
  build: {
    sourcemap: true,
    target: "es2022",
    rollupOptions: {
      preserveEntrySignatures: "strict",
      input: {
        app: resolve(import.meta.dirname, "index.html"),
        data: resolve(import.meta.dirname, "src/data/datasets.ts"),
        "service-worker": resolve(import.meta.dirname, "src/service-worker.ts"),
      },
      output: {
        entryFileNames: chunk => chunk.name === "service-worker" || chunk.name === "data"
          ? chunk.name + ".js"
          : "assets/[name]-[hash].js",
      },
    },
  },
  plugins: [react(), babel({ presets: [reactCompilerPreset()] }), viteStaticCopy({
    targets: [
      { src: ".nojekyll", dest: "." },
      { src: "manifests", dest: "." },
      { src: "models/snow17/LICENSE", dest: "vendor/snow17" },
      { src: "node_modules/cesium/LICENSE.md", dest: "vendor/cesium", rename: { stripBase: 2 } },
      ...["Assets", "ThirdParty", "Workers"].map(name => ({
        src: `node_modules/cesium/Build/Cesium/${name}`,
        dest: "vendor/cesium",
        rename: { stripBase: 4 },
      })),
    ],
  })],
});
