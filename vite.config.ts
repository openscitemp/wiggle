import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";

const path = (relative: string) => fileURLToPath(new URL(relative, import.meta.url));

export default defineConfig({
  base: "./",
  publicDir: false,
  worker: { format: "es" },
  build: {
    rolldownOptions: {
      preserveEntrySignatures: "strict",
      input: {
        index: path("index.html"),
        datasources: path("datasources.html"),
        data: path("src/data/client.ts"),
        "service-worker": path("src/service-worker.ts"),
      },
      output: {
        entryFileNames: chunk => chunk.name === "data" || chunk.name === "service-worker"
          ? "[name].js" : "assets/[name]-[hash].js",
      },
    },
  },
  plugins: [{
    name: "wiggle-shell",
    enforce: "post",
    generateBundle: {
      order: "post",
      handler(_options, bundle) {
        const worker = bundle["service-worker.js"];
        if (!worker || worker.type !== "chunk") throw new Error("Missing root service-worker.js bundle.");
        const paths = Object.keys(bundle).filter(name => name !== worker.fileName).sort();
        const hash = createHash("sha256");
        for (const name of [...paths, worker.fileName]) {
          const asset = bundle[name];
          hash.update(name).update("\0").update(asset.type === "chunk" ? asset.code : asset.source).update("\0");
        }
        const manifest = { version: hash.digest("hex"), paths: ["./", ...paths] };
        worker.code = `const __WIGGLE_SHELL__ = ${JSON.stringify(manifest)};\n${worker.code}`;
      },
    },
  }],
});
