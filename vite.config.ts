import { resolve } from "node:path";
import { defineConfig } from "vite";
import { viteStaticCopy } from "vite-plugin-static-copy";

export default defineConfig({
  base: "./",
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
  plugins: [viteStaticCopy({
    targets: [
      { src: ".nojekyll", dest: "." },
      { src: "manifests", dest: "." },
      { src: "node_modules/cesium/LICENSE.md", dest: "vendor/cesium", rename: { stripBase: 2 } },
      ...["Assets", "ThirdParty", "Workers"].map(name => ({
        src: `node_modules/cesium/Build/Cesium/${name}`,
        dest: "vendor/cesium",
        rename: { stripBase: 4 },
      })),
    ],
  })],
});
