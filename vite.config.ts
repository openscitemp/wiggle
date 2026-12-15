import { createHash } from "node:crypto";
import { copyFile, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { defineConfig } from "vite";
import { parseCatalog } from "./catalog.ts";

const verifiedPath = "verified-catalog.json";

async function checkVerifiedCatalog(): Promise<void> {
  const bytes = await readFile(verifiedPath).catch((error: unknown) => {
    throw new Error("Generate verified-catalog.json with npm run test:data-access before building.", { cause: error });
  });
  const verified = JSON.parse(bytes.toString("utf8")) as { sourceSha256: string };
  const sha = createHash("sha256").update(await readFile("source-catalog.json")).digest("hex");
  if (verified.sourceSha256 !== sha) throw new Error("Verified catalog belongs to a different source inventory.");
  parseCatalog(verified);
}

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
        picker: resolve("picker.html"),
        data: resolve("data.ts"),
        visualization: resolve("visualization.ts"),
        "map-renderer": resolve("map-renderer.ts"),
        "service-worker": resolve("service-worker.ts"),
      },
      output: { entryFileNames: chunk => chunk.name === "page" || chunk.name === "picker" ? "assets/[name]-[hash].js" : "[name].js" },
    },
  },
  plugins: [{
    name: "pages-assets",
    buildStart: checkVerifiedCatalog,
    async writeBundle({ dir }) {
      if (!dir) throw new Error("Build output directory is required.");
      await Promise.all([
        copyFile(verifiedPath, resolve(dir, "catalog.json")),
        copyFile(".nojekyll", resolve(dir, ".nojekyll")),
      ]);
    },
  }],
});
