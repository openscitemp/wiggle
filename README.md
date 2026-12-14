# Wiggle

Explore present-day land and seafloor relief in a full-window viewer. Open **Tools** to adjust the water level or inspect a location. OpenLayers provides equirectangular and Equal Earth maps. CesiumJS presents the same terrain on a spherical globe. Both support map pinch zoom. Open **Cross-section** from either view to inspect the fixed Atlantic transect along 35° N with Chart.js.

## Run and verify

Serve the repository as static files and open it in a modern browser with WebGL 2 support. GitHub Pages can serve `main` from its root.

```sh
python3 -m http.server 8000
```

```sh
npm ci
npx playwright install chromium
npm test
npm run test:browser
```

The browser check serves the app under `/wiggle/`. Set `WIGGLE_URL` to check a deployed copy. It checks water coverage at two levels, native pinch and browser zoom recovery, two terrain states with a displaced and reshaped landmass, and agreement between the views using a GeoTIFF served with HTTP range responses.

## Terrain and water

The global overview averages the [NOAA ETOPO 2022 ice-surface and bathymetry product](https://doi.org/10.25921/fd45-gt74) from 1 to 10 arc-minutes. It contains signed, cell-centred metre elevations in WGS84 geographic coordinates, with EGM2008 as the vertical reference. [The manifest](terrain/etopo-2022.json) records the original GeoTIFF URL and checksums for the source and browser grid.

Both maps request the 1-arc-minute ETOPO GeoTIFF from NOAA at close zoom. The location readout and the profile sample the same source grid at any zoom. The overview is available immediately, and the readout shows the resolution of the current measurement. When the requested source data is unavailable, measurements use the overview.

Water coverage is an elevation comparison. All cells below the selected level are shown as water, including connected ocean and isolated terrain depressions. The grid shows regional relief, and city locations are geographic reference points at that scale. The globe exaggerates radial relief eightfold for visibility. The cross-section uses separate distance and elevation axes.

To rebuild the grid from the GeoTIFF listed in the manifest, install Rasterio and run:

```sh
python3 tools/prepare-terrain.py ETOPO_2022_v1_60s_N90W180_surface.tif
```

The site ships pinned local builds of OpenLayers, Proj4js, GeoTIFF.js, CesiumJS, and Chart.js. The globe loads the Cesium runtime when first opened. Rebuild the vendor files with `npm run vendor` after installing the pinned development dependencies. Third-party licenses are in [vendor](vendor/).
