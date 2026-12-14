# Wiggle

Explore present-day land and seafloor relief in a full-window viewer. Switch widgets on or off in **Tools**. They stack on the right in the order you enable them. On mobile, swipe up from the first widget or tap the drawer handle to see the full stack. OpenLayers provides equirectangular and Equal Earth maps, CesiumJS presents the same terrain on a spherical globe, and Chart.js draws the Atlantic transect along 35° N. The progress bar appears during startup and while the views load terrain.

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

The browser check serves the app under `/wiggle/`. Set `WIGGLE_URL` to check a deployed copy. It checks the terrain worker, full-viewport views, loading, water coverage at two levels, pinch and browser zoom recovery, two changing terrain states, and a GeoTIFF served with HTTP range responses.

## Terrain and water

All sources use WGS84 geographic coordinates and EGM2008 elevations in metres. [The manifest](terrain/etopo-2022.json) records their footprints and published endpoints. The browser fetches elevation rasters at runtime. The repository stores source metadata and tile availability indexes.

| Source | Spacing | Coverage and surface |
| --- | --- | --- |
| [NOAA ETOPO 2022](https://www.ncei.noaa.gov/products/etopo-global-relief-model) | 10′, 60″, 15″ | Global land, ice surface, and seafloor. The overview requests a 10′ GeoTIFF from NOAA’s image service, locked to the ETOPO 2022 surface raster. |
| [NOAA Coastal Relief Model, Vol. 7](https://www.ncei.noaa.gov/products/coastal-relief-model) | 1″ | Golden Gate and nearby coast, with signed ground and seabed elevations. |
| [Copernicus DEM, via OpenTopography](https://doi.org/10.5069/G9028PQB) | 3″, 1″ | Global land coverage where the 90 m and 30 m tiles are published. This surface model includes vegetation and buildings. |

The flat map and globe request the same elevation mosaic at the spacing of their terrain tiles. A Web Worker fetches, decodes, and merges the relevant GeoTIFF ranges, then transfers the elevation arrays to the views. Finer coverage takes priority and the next available source fills gaps. Copernicus encodes ocean surfaces as zero, so those cells use the underlying relief grid. Negative land elevations are retained. The flat map shades local slopes in its detail layer. The Atlantic transect uses the same mosaic at 15″ sampling. The inspector shows the grid spacing, dataset citation, and any surface or attribution details for the selected elevation.

Water coverage is an elevation comparison. All cells below the selected level are shown as water, including connected ocean and isolated terrain depressions. The grid shows regional relief, and city locations are geographic reference points at that scale. The globe exaggerates radial relief eightfold for visibility. The cross-section uses separate distance and elevation axes.

Refresh the Copernicus tile indexes from the OpenTopography listings with `python3 tools/index-copernicus.py`. To add a regional patch, publish its WGS84/EGM2008 GeoTIFF at a URL that supports HTTP ranges and add its bounds and spacing to the manifest. `tools/prepare-region.py` can crop a published raster for a regional source.

The site ships pinned local builds of OpenLayers, Proj4js, GeoTIFF.js, CesiumJS, and Chart.js. The globe loads the Cesium runtime when first opened. Rebuild the vendor files with `npm run vendor` after installing the pinned development dependencies. Third-party licenses are in [vendor](vendor/).
