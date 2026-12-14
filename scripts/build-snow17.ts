import { execFileSync } from "node:child_process";
import { copyFile, mkdir, readFile, readdir, stat, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const source = resolve(root, "models/snow17");
const build = resolve(root, ".generated/snow17");
const output = resolve(build, "snow17.wasm");
const sources = (await readdir(source)).filter(name => /\.[cf]$/u.test(name));
const newest = Math.max(...await Promise.all([...sources.map(name => resolve(source, name)), import.meta.filename]
  .map(async path => (await stat(path)).mtimeMs)));
if (await stat(output).then(value => value.mtimeMs >= newest, () => false)) process.exit(0);
await mkdir(build, { recursive: true });

try {
  await copyFile("/usr/include/f2c.h", resolve(build, "f2c.h"));
  for (const name of sources.filter(name => name.endsWith(".f"))) {
    let text = await readFile(resolve(source, name), "utf8");
    // f2c accepts Fortran 77; expand the two whole-array assignments without changing their values.
    text = text.replace(/^ {6}SMFV = 0$/mu, "      DO I=1,12\n        SMFV(I)=0\n      END DO")
      .replace(/^ {6}AE = 0$/mu, "      DO I=1,14\n        AE(1,I)=0\n        AE(2,I)=0\n      END DO");
    await writeFile(resolve(build, name), text);
  }
  execFileSync("f2c", ["-A", "-R", "-ec", ...sources.filter(name => name.endsWith(".f"))], { cwd: build, stdio: "pipe" });
  execFileSync("emcc", ["-O3", "-fno-common", "-fno-strict-aliasing", "-Wno-shift-op-parentheses",
    "-sSTANDALONE_WASM", "-sINITIAL_MEMORY=67108864", "-sSTACK_SIZE=65536", "-Wl,--fatal-warnings",
    "-Wl,--no-entry", "-Wl,--export=snow17_step", "-Wl,--export=malloc", "-Wl,--export=free",
    "-I", build, resolve(source, "bridge.c"), ...(await readdir(build)).filter(name => name.endsWith(".c"))
      .map(name => resolve(build, name)), "-o", output], { cwd: build, stdio: "pipe" });
} catch (error) {
  throw new Error("SNOW-17 build requires f2c, libf2c2-dev, and Emscripten. Install these build tools and retry.", { cause: error });
}
