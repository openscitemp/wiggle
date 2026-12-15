import { defineConfig } from "vite";

export default defineConfig({
  base: "./",
  plugins: [{ name: "data-types-entry", generateBundle() {
    this.emitFile({ type: "asset", fileName: "data.d.ts", source: 'export * from "./types/data/index.js";\n' });
  } }],
  build: {
    lib: { entry: "src/data/index.ts", formats: ["es"], fileName: "data" },
    outDir: "dist/data",
    sourcemap: true,
    target: "es2022",
  },
});
