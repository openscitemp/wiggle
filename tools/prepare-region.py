"""Crop a published WGS84/EGM2008 elevation GeoTIFF to a small range-readable tile."""

import argparse
from pathlib import Path

import rasterio
from rasterio.windows import from_bounds


def crop(source, bounds, destination):
    with rasterio.Env(CPL_VSIL_CURL_ALLOWED_EXTENSIONS=".tif", GDAL_DISABLE_READDIR_ON_OPEN="EMPTY_DIR"):
        with rasterio.open(source) as raster:
            # Some publishers omit the vertical GeoKey and document EGM2008 in their metadata.
            if raster.crs.to_epsg() not in (4326, 9518):
                raise ValueError("Expected a WGS84 source documented in EGM2008")
            left, bottom, right, top = raster.bounds
            west, south, east, north = bounds
            if not (left <= west < east <= right and bottom <= south < north <= top):
                raise ValueError("The crop must fall within the source bounds")
            window = from_bounds(*bounds, raster.transform).round_offsets().round_lengths()
            data = raster.read(1, window=window, masked=True)
            with rasterio.open(
                destination, "w", driver="COG", width=data.shape[1], height=data.shape[0],
                count=1, dtype="float32", crs="EPSG:9518", nodata=-99999,
                transform=raster.window_transform(window), compress="deflate",
                blocksize=128, predictor=3,
            ) as output:
                output.write(data.astype("float32").filled(-99999), 1)
    with rasterio.open(destination) as output:
        print(destination, tuple(output.bounds))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source")
    parser.add_argument("bounds", nargs=4, type=float, metavar="DEGREES")
    parser.add_argument("destination", type=Path)
    args = parser.parse_args()
    crop(args.source, args.bounds, args.destination)
