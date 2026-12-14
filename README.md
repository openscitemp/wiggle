# Wiggle

Explore present-day land and seafloor relief in a full-window viewer. Open **Tools** to adjust the water level or inspect a location. OpenLayers provides the flat map, with equirectangular and Equal Earth projections and built-in map pinch zoom. The globe shows the same terrain on a sphere. Open **Cross-section** from either view to inspect the fixed Atlantic transect along 35° N. The water level and the geographic elevation values are shared between views.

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

The browser check serves the app under `/wiggle/`. Set `WIGGLE_URL` to check a deployed copy. It checks the rendered water coverage and the elevation readouts at two water levels and substitutes two synthetic terrain states through the regular data loader to verify a displaced, reshaped landmass.

## Terrain and water

The global grid averages the [NOAA ETOPO 2022 ice-surface and bathymetry product](https://doi.org/10.25921/fd45-gt74) from 1 to 10 arc-minutes. It contains signed, cell-centred metre elevations in WGS84 geographic coordinates, with EGM2008 as the vertical reference. [The manifest](terrain/etopo-2022.json) records the original GeoTIFF URL and checksums for the source and browser grid. The viewer uses the compact numeric grid for its overview, location readout, and Atlantic profile. At close zoom, OpenLayers requests 60-arc-second terrain directly from NOAA using HTTP ranges. The detailed flat-map overlay extends the overview. The globe and scientific readouts currently use the overview resolution.

Water coverage is an elevation comparison. All cells below the selected level are shown as water, including connected ocean and isolated terrain depressions. The grid shows regional relief, and city locations are geographic reference points at that scale. The globe exaggerates radial relief eightfold for visibility. The cross-section uses separate distance and elevation axes.

To rebuild the grid from the GeoTIFF listed in the manifest, install Rasterio and run:

```sh
python3 tools/prepare-terrain.py ETOPO_2022_v1_60s_N90W180_surface.tif
```

The site ships a fixed local build of OpenLayers, Proj4js, and Three.js so it can load from a static host in one origin. Rebuild that bundle with `npm run vendor` after installing the pinned development dependencies. Third-party licenses are in [vendor](vendor/).
