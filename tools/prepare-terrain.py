"""Build a browser grid from NOAA's global 60 arc-second ETOPO 2022 GeoTIFF."""

import argparse
import hashlib
import json
from pathlib import Path

import numpy as np
import rasterio
from rasterio.enums import Resampling


WIDTH, HEIGHT = 2160, 1080
SOURCE = "ETOPO_2022_v1_60s_N90W180_surface.tif"
SOURCE_URL = (
    "https://www.ngdc.noaa.gov/mgg/global/relief/ETOPO2022/data/60s/"
    f"60s_surface_elev_gtif/{SOURCE}"
)


def prepare(source, destination):
    with rasterio.open(source) as dataset:
        if (
            dataset.crs.to_epsg() != 9518  # WGS 84 + EGM2008 height
            or not np.allclose(tuple(dataset.bounds), (-180, -90, 180, 90))
            or (dataset.width, dataset.height) != (21600, 10800)
        ):
            raise ValueError("Expected the global 60 arc-second WGS84 ETOPO 2022 grid")
        heights = dataset.read(
            1, out_shape=(HEIGHT, WIDTH), resampling=Resampling.average, masked=True
        )
    if (
        np.ma.getmaskarray(heights).any()
        or not np.isfinite(heights).all()
        or heights.min() < -32768
        or heights.max() > 32767
    ):
        raise ValueError("Expected finite elevation values in the int16 range")

    binary = np.rint(heights.data).astype("<i2").tobytes()
    with source.open("rb") as stream:
        source_hash = hashlib.file_digest(stream, "sha256").hexdigest()
    manifest = {
        "name": "NOAA ETOPO 2022",
        "variant": "Ice surface and bathymetry",
        "sourceUrl": SOURCE_URL,
        "sourceSha256": source_hash,
        "citationUrl": "https://doi.org/10.25921/fd45-gt74",
        "horizontalCrs": "EPSG:4326",
        "verticalDatum": "EGM2008",
        "units": "m",
        "resolutionArcMinutes": 10,
        "width": WIDTH,
        "height": HEIGHT,
        "file": "etopo-2022.i16",
        "sha256": hashlib.sha256(binary).hexdigest(),
    }
    destination.mkdir(parents=True, exist_ok=True)
    manifest_file = destination / "etopo-2022.json"
    if manifest_file.exists():
        existing = json.loads(manifest_file.read_text())
        if "sources" in existing:
            manifest["sources"] = existing["sources"]
    (destination / manifest["file"]).write_bytes(binary)
    manifest_file.write_text(json.dumps(manifest, indent=2) + "\n")
    print(f"Wrote {WIDTH} × {HEIGHT} elevations, {heights.min():.0f} to {heights.max():.0f} m")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("geotiff", type=Path)
    parser.add_argument(
        "--output",
        type=Path,
        default=Path(__file__).resolve().parents[1] / "terrain",
    )
    args = parser.parse_args()
    prepare(args.geotiff, args.output)
