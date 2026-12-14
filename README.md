# Wiggle

Explore present-day land and seafloor relief in a full-window viewer. Open **Tools** to adjust the water level, change the flat projection, or inspect a location. OpenLayers provides equirectangular and Equal Earth maps, CesiumJS presents the same terrain on a spherical globe, and Chart.js draws the Atlantic transect along 35° N. The progress bar appears during startup and while the views load terrain.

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

The browser check serves the app under `/wiggle/`. Set `WIGGLE_URL` to check a deployed copy. It checks the full-viewport views, startup and source loading, water coverage at two levels, pinch and browser zoom recovery, two changing terrain states, and a GeoTIFF served with HTTP range responses.

## Terrain and water

All sources use WGS84 geographic coordinates and EGM2008 elevations in metres. [The manifest](terrain/etopo-2022.json) records footprints, published URLs, and checksums for the on-site files.

| Source | Spacing | Coverage and surface |
| --- | --- | --- |
| [NOAA ETOPO 2022](https://www.ncei.noaa.gov/products/etopo-global-relief-model) | 10′, 60″, 15″ | Global land, ice surface, and seafloor. The bundled overview is averaged from the 60″ grid. |
| [NOAA Coastal Relief Model, Vol. 7](https://www.ncei.noaa.gov/products/coastal-relief-model) | 1″ | Golden Gate and nearby coast, with signed ground and seabed elevations. |
| [Copernicus GLO-30 Public](https://registry.opendata.aws/copernicus-dem/) | 1″ | Inland subsets around the Swiss Alps and Everest. This surface model includes features such as vegetation and buildings. |

The flat map and globe request the same elevation mosaic at the spacing of their terrain tiles. Higher-resolution cells take priority inside their coverage and the next available source fills gaps. Both map engines use HTTP ranges to fetch relevant GeoTIFF blocks. The fixed Atlantic view uses the same mosaic at 15″ sampling, and the inspector reports the best available source for the selected location.

Water coverage is an elevation comparison. All cells below the selected level are shown as water, including connected ocean and isolated terrain depressions. The grid shows regional relief, and city locations are geographic reference points at that scale. The globe exaggerates radial relief eightfold for visibility. The cross-section uses separate distance and elevation axes.

Install Rasterio to rebuild the overview and crop the regional files. Use each regional entry’s `originalUrl` with the requested bounds below.

```sh
python3 tools/prepare-terrain.py ETOPO_2022_v1_60s_N90W180_surface.tif
python3 tools/prepare-region.py "$CRM_URL" -122.59 37.73 -122.43 37.89 terrain/golden-gate.tif
python3 tools/prepare-region.py "$ALPS_URL" 7.81 46.47 7.99 46.65 terrain/swiss-alps.tif
python3 tools/prepare-region.py "$EVEREST_URL" 86.81 27.83 86.99 27.99 terrain/himalaya.tif
```

The site ships pinned local builds of OpenLayers, Proj4js, GeoTIFF.js, CesiumJS, and Chart.js. The globe loads the Cesium runtime when first opened. Rebuild the vendor files with `npm run vendor` after installing the pinned development dependencies. Third-party licenses are in [vendor](vendor/).
