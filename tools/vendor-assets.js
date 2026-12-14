import { copyFile, cp, mkdir } from "node:fs/promises";

await mkdir("vendor/cesium", { recursive: true });
await Promise.all([
  copyFile("node_modules/ol/ol.css", "vendor/openlayers.css"),
  copyFile("node_modules/cesium/LICENSE.md", "vendor/cesium/LICENSE.md"),
  ...["index.js", "Assets", "ThirdParty", "Workers", "Widgets"].map((name) =>
    cp(`node_modules/cesium/Build/Cesium/${name}`, `vendor/cesium/${name}`, { recursive: true }),
  ),
]);
