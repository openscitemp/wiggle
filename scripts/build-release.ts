import { spawn } from "node:child_process";
import { mkdtemp, rename, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { build } from "vite";

const root = resolve(import.meta.dirname, "..");
const distribution = join(root, "dist");

async function buildData(outDir: string): Promise<void> {
  await build({ root, configFile: join(root, "vite.data.config.ts"), build: { outDir } });
  await new Promise<void>((resolve, reject) => {
    const declarations = spawn(process.execPath, [
      join(root, "node_modules/typescript/bin/tsc"), "-p", "tsconfig.data.json",
      "--outDir", join(outDir, "types"),
    ], { cwd: root, stdio: "inherit" });
    declarations.once("error", reject);
    declarations.once("close", (code, signal) => {
      if (code === 0) resolve();
      else reject(new Error(`Data declarations failed with exit status ${code ?? signal}.`));
    });
  });
}

async function publishRelease(staging: string): Promise<void> {
  const previous = `${staging}-previous`;
  let hasPrevious = false;
  try {
    await rename(distribution, previous);
    hasPrevious = true;
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
  }
  try {
    await rename(staging, distribution);
  } catch (error) {
    if (hasPrevious) {
      try { await rename(previous, distribution); }
      catch (restoreError) {
        throw new AggregateError([error, restoreError], `Previous release is still at ${previous}.`, { cause: restoreError });
      }
    }
    throw error;
  }
  if (hasPrevious) await rm(previous, { recursive: true, force: true });
}

async function buildRelease(): Promise<void> {
  const staging = await mkdtemp(join(root, ".release-"));
  try {
    // The SDK owns data/. Keep the app build from emptying its parent directory.
    const results = await Promise.allSettled([
      build({ root, configFile: join(root, "vite.config.ts"), build: { outDir: staging, emptyOutDir: false } }),
      buildData(join(staging, "data")),
    ]);
    const failures: unknown[] = [];
    for (const result of results) {
      if (result.status === "rejected") failures.push(result.reason);
    }
    if (failures.length) throw new AggregateError(failures, "Release build failed.");
    await publishRelease(staging);
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

switch (process.argv[2]) {
  case undefined:
    await buildRelease();
    break;
  case "data":
    await buildData(join(distribution, "data"));
    break;
  default:
    throw new Error("Expected a release build or the standalone data build.");
}
