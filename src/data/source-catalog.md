# Anonymous international data sources

Checked 2026-12-15. [sources.json](../../manifests/sources.json) contains one working example per included institution/service family. These are data-layer examples, independent of the terrain manifest and visualization controls. Hierarchical categories cover atmosphere, ocean, hydrology, solid Earth, land, biosphere, cryosphere and paleoclimate. Fixed historical samples make access reproducible; explicitly labelled rolling feeds and latest imagery remain time-dependent.

**Global discovery registry: [CEOS International Directory Network (IDN)](https://search.earthdata.nasa.gov/search?portal=idn), backed by NASA CMR.** The [CEOS agency directory](https://ceos.org/ourwork/workinggroups/wgiss/access/connected-data-assets/cda-datasets/) links agencies and countries to their collections in IDN and/or FedEO. Its cooperation network includes NASA, NOAA, USGS, ESA, EUMETSAT, European Commission, BELSPO, CNES, DLR, CSIRO, CSA, CONAE, INPE, ISRO, JAXA, GISTDA, NRSCC, NSMC/CMA and Roscosmos. Registry membership establishes a discovery relationship, not a bilateral agreement with each U.S. agency, anonymous asset access or comprehensive coverage. Preserve producer, processor and distributor attribution separately. [Official IDN description](https://ceos.org/ourwork/workinggroups/wgiss/access/international-directory-network/).

**[NASA Earthdata GIS / EGIS](https://gis.earthdata.nasa.gov/portal/rest/services) is a major operational data gateway.** NASA documents ArcGIS REST/OGC delivery and near-real-time ingestion for selected products. The catalogue includes an actual numerical POWER ImageServer export. EGIS also serves monthly and climatological products: an operational endpoint does not make every dataset a live observation. [NASA EGIS description](https://ntrs.nasa.gov/citations/20250006582).

| Institution / family | Included data and coverage |
| --- | --- |
| NASA / EGIS | Numerical January 2024 POWER monthly temperature GeoTIFF subset over the Alps. |
| NASA / GIBS | MODIS Terra corrected-reflectance JPEG tile, 2024-01-01; rendered imagery. |
| NASA / POWER API | Seven daily temperature values near the Alps, January 2024; reanalysis. |
| NOAA / THREDDS | NCEI OISST v2.1 numerical NetCDF ocean-temperature subset, 2024-01-01. |
| NOAA / nowCOAST | Latest CONUS radar mosaic PNG; rendered imagery. |
| NOAA / CO-OPS | San Francisco water levels, two days in January 2024, station MSL datum. |
| NOAA / GML files | Ongoing monthly Mauna Loa atmospheric CO2 CSV, beginning 1958. |
| USGS / Water OGC | Two historical Potomac discharge observations with approval/qualifier metadata. |
| USGS / earthquake feeds | Rolling global magnitude 4.5+ event catalogue for the past week. |
| USGS / geomagnetism API | Boulder magnetic XYZ readings, one hour on 2024-01-01. |
| USGS / volcano API | Current volcano alert/status GeoJSON; notices rather than sensor waveforms. |
| USGS / ScienceBase files | California Current seabird collision-vulnerability assessment CSV, 2017 release. |
| Copernicus Marine / native files | Global area-averaged SST-anomaly NetCDF time series, 1982–2024. |
| EUMETSAT / EUMETView | Latest Meteosat cloud-mask PNG; rendered categories. |
| INPE / STAC assets | GOES-derived daily shortwave radiation NetCDF field, 2026-12-13. |
| ECCC / GeoMet OGC | Two historical Coldwater River discharge records, March 1993. |
| GFZ / GEOFON FDSN | One minute of archived GE.BKB..BHZ miniSEED during the 2011 Japan earthquake. |
| PANGAEA / DOI tables | EPICA Dome C deuterium measurements and derived temperature with EDC3 chronology. |
| IMOS/AODN / S3 files | Archived final Bicheno seaglider temperature, salinity and other profiles, April–June 2009. |

This includes atmospheric and solid-Earth readings. Seismic waveforms, earthquake locations and geomagnetism do not establish plate-motion or GNSS displacement coverage. Native GNSS downloads at the surveyed CDDIS route require login and are excluded.

## Accessors and verification

```ts
import { loadSourceCatalog, readCatalogSource } from "./source-catalog.ts";

const catalog = await loadSourceCatalog(new URL("manifests/sources.json", appBaseUrl));
const source = catalog.sources.find(source => source.id === "usgs-earthquakes")!;
const bytes = await readCatalogSource(source, fetch, signal);
const events = JSON.parse(new TextDecoder().decode(bytes));
```

Both accessors support an injected fetch and cancellation. Requests use CORS, omit credentials and bypass the HTTP cache. Responses are bounded to 100 MB and checked for the declared format, including rejection of HTTP-200 error documents. Original bytes, units, packing, missing values, quality flags, datums, chronology, citations and calibration metadata remain intact. Signature checks establish transport/format plausibility, not scientific validity. Existing field loaders can consume supported numerical rasters and GeoJSON separately; image pixels must not be interpreted as numerical measurements.

`npm test` runs offline parser/transport regression tests. `npm run test:catalog` is an opt-in live Chromium check from `https://openscitemp.github.io`, with a fresh context and no login, API key, proxy workaround or CORS bypass. Only local probe code and the checked-in manifest are intercepted; all provider data requests go to the actual public URLs. The script fails if any listed source cannot be fetched or its expected content is missing. It decodes numerical GeoTIFF/2-D NetCDF samples, image dimensions and JSON/tabular content. For the two 1-D ocean NetCDF files it identifies the expected numerical arrays and retains the downloaded bytes; the installed map reader does not expose their individual samples. For miniSEED it checks the record header/sample count and retains compressed records. Matching StationXML instrument responses are required before converting counts to physical motion; this accessor performs no such conversion.

Source descriptions record each example's footprint, observation period and scientific limits. Latest feeds can change between runs; provider outages, CORS policy changes and rate limits remain external dependencies. The live probe logs transport failures and retries once after one second, with a 60-second timeout per attempt; semantic validation failures are not retried. Live checks are separate from default offline tests and are not silently substituted with fixtures.

## Surveyed families excluded from the active catalogue

These are representative route checks or documented authentication constraints, not claims that every route at an institution is inaccessible. Public discovery metadata alone does not qualify a source.

| Family | Reason no active example was added |
| --- | --- |
| NASA Hyrax/OPeNDAP | Tested Earthdata Hyrax example returned HTTP 401; protected data requires Earthdata Login. [Service documentation](https://opendap.earthdata.nasa.gov/). |
| NASA Harmony | Example data request redirected to Earthdata Login; no anonymous processing output verified. [API documentation](https://harmony.earthdata.nasa.gov/docs). |
| NASA FIRMS | Area API requires MAP_KEY; tested keyless fire CSV lacked browser CORS permission. [API documentation](https://firms.modaps.eosdis.nasa.gov/api/). |
| NOAA ERDDAP | Actual NetCDF responses from tested CoastWatch/upwell routes lacked CORS permission; OSMC discovery was also insufficient. NCEI THREDDS above is a verified separate family. |
| Copernicus Data Space native downloads | Catalogue/STAC discovery is public; native download routes require authentication. [Access documentation](https://documentation.dataspace.copernicus.eu/APIs.html). |
| EUMETSAT Data Store | Registration/token/licence requirements on surveyed download path. Public EUMETView imagery above is a separate family. [Data access](https://user.eumetsat.int/data-access). |
| JAXA G-Portal | Surveyed download workflow requires registration. [G-Portal](https://gportal.jaxa.jp/gpr/). |
| ISRO MOSDAC | Surveyed download workflow uses SSO registration. [MOSDAC](https://www.mosdac.gov.in/). |
| IGS/CDDIS GNSS | Surveyed CDDIS HTTPS download workflow requires Earthdata Login. [CDDIS data access](https://cddis.nasa.gov/Data_and_Derived_Products/CDDIS_Archive_Access.html). |
| AODN THREDDS | Tested catalogue route lacked CORS permission; public S3 observation files above provide the included family. |
| Digital Earth Africa | Tested STAC asset bucket lacked CORS. A WCS numerical subset returned TIFF with CORS in a command-line probe but failed CORS in Chromium, including canonical root/OWS alternatives; excluded under the browser requirement. [Direct-access documentation](https://docs.digitalearthafrica.org/en/latest/platform_tools/index_direct_access.html). |

ECCC Datamart was surveyed alongside GeoMet; no separate Datamart file is claimed as verified. This is an inventory of representative accessible service families, not an exhaustive dataset inventory for any agency or country.
