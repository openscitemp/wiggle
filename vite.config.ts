import { copyFile } from "node:fs/promises";
import { resolve } from "node:path";
import { defineConfig } from "vite";

export default defineConfig({
  base: "./",
  publicDir: false,
  worker: { format: "es" },
  build: {
    target: "es2022",
    rollupOptions: {
      preserveEntrySignatures: "strict",
      input: {
        page: resolve("index.html"),
        data: resolve("data.ts"),
        visualization: resolve("visualization.ts"),
        "map-renderer": resolve("map-renderer.ts"),
        "service-worker": resolve("service-worker.ts"),
      },
      output: { entryFileNames: chunk => chunk.name === "page" ? "assets/[name]-[hash].js" : "[name].js" },
    },
  },
  plugins: [{
    name: "pages-assets",
    async writeBundle({ dir }) {
      if (!dir) throw new Error("Build output directory is required.");
      await Promise.all(["catalog.json", ".nojekyll"].map(name => copyFile(name, resolve(dir, name))));
    },
  }],
});
