import { execFileSync } from "node:child_process";
import { mkdir, stat } from "node:fs/promises";
import { resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const source = resolve(root, "models/pdd/snow.c");
const build = resolve(root, ".generated/pdd");
const output = resolve(build, "pdd.wasm");
const newest = Math.max((await stat(source)).mtimeMs, (await stat(import.meta.filename)).mtimeMs);
if (await stat(output).then(value => value.mtimeMs >= newest, () => false)) process.exit(0);
await mkdir(build, { recursive: true });
execFileSync("emcc", [source, "-O3", "-sSTANDALONE_WASM", "-sINITIAL_MEMORY=33554432", "-sSTACK_SIZE=65536",
  "-Wl,--fatal-warnings", "-Wl,--no-entry", "-Wl,--export=snow_pdd_step", "-Wl,--export=malloc", "-Wl,--export=free",
  "-o", output], { stdio: "pipe" });
