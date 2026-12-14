import react, { reactCompilerPreset } from "@vitejs/plugin-react";
import babel from "@rolldown/plugin-babel";
import { resolve } from "node:path";
import { defineConfig } from "vite";
import { viteStaticCopy } from "vite-plugin-static-copy";

export default defineConfig({
  base: "./",
  build: {
    sourcemap: true,
    target: "es2022",
    rollupOptions: {
      input: {
        app: resolve(import.meta.dirname, "index.html"),
        "service-worker": resolve(import.meta.dirname, "src/service-worker.ts"),
      },
      output: {
        entryFileNames: chunk => chunk.name === "service-worker"
          ? "service-worker.js"
          : "assets/[name]-[hash].js",
      },
    },
  },
  worker: { format: "es" },
  plugins: [react(), babel({ presets: [reactCompilerPreset()] }), viteStaticCopy({
    targets: [
      { src: ".nojekyll", dest: "." },
      { src: "manifests", dest: "." },
      { src: "node_modules/h5wasm/LICENSE.txt", dest: "vendor/h5wasm" },
      { src: "node_modules/cesium/LICENSE.md", dest: "vendor/cesium", rename: { stripBase: 2 } },
      ...["Assets", "ThirdParty", "Workers"].map(name => ({
        src: `node_modules/cesium/Build/Cesium/${name}`,
        dest: "vendor/cesium",
        rename: { stripBase: 4 },
      })),
    ],
  })],
});
