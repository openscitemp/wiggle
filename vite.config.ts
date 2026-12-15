import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { copyFile, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { defineConfig } from "vite";
import { parseCatalog } from "./catalog.ts";

const verifiedPath = "verified-catalog.json";
const releaseHash = createHash("sha256");
for (const file of readdirSync(".").filter(name => /\.(?:ts|html)$/u.test(name) || name === "package-lock.json").sort()) {
  releaseHash.update(file).update(readFileSync(file));
}
try { releaseHash.update(readFileSync(verifiedPath)); }
catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
const release = releaseHash.digest("hex");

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
  define: { __WIGGLE_RELEASE__: JSON.stringify(release) },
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
    async writeBundle({ dir }, bundle) {
      if (!dir) throw new Error("Build output directory is required.");
      const shell = new Set<string>(["./", "index.html", "picker.html"]);
      const assets = Object.keys(bundle).filter(name => /\.(?:js|wasm|css)$/u.test(name) && name !== "service-worker.js");
      function include(file: string): void {
        if (shell.has(file)) return;
        shell.add(file);
        const chunk = bundle[file];
        if (chunk?.type === "chunk") chunk.imports.forEach(include);
      }
      for (const output of Object.values(bundle)) {
        if (output.type === "chunk" && output.isEntry && (output.name === "page" || output.name === "picker")) {
          include(output.fileName);
        }
      }
      await Promise.all([
        writeFile(resolve(dir, "release-assets.json"), JSON.stringify({ release, shell: [...shell], assets })),
        copyFile(verifiedPath, resolve(dir, "catalog.json")),
        copyFile(".nojekyll", resolve(dir, ".nojekyll")),
      ]);
    },
  }],
});
