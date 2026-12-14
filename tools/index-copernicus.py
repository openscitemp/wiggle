"""Record which one-degree Copernicus tiles are available from OpenTopography."""

import re
import xml.etree.ElementTree as ET
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from urllib.parse import urlencode
from urllib.request import urlopen


BUCKET = "https://opentopography.s3.sdsc.edu/raster"
DESTINATION = Path(__file__).resolve().parents[1] / "terrain"
TILE = re.compile(r"_([NS])(\d{2})_00_([EW])(\d{3})_00_DEM\.tif$")


def list_tiles(product, code, hemisphere):
    params = {"list-type": 2, "prefix": f"{product}/{product}_hh/Copernicus_DSM_{code}_{hemisphere}"}
    while True:
        with urlopen(f"{BUCKET}?{urlencode(params)}", timeout=40) as response:
            page = ET.fromstring(response.read())
        for key in page.findall(".//{*}Key"):
            match = TILE.search(key.text)
            if match:
                ns, lat, ew, lon = match.groups()
                yield (-1 if ns == "S" else 1) * int(lat), (-1 if ew == "W" else 1) * int(lon)
        token = page.findtext("{*}NextContinuationToken")
        if not token:
            break
        params["continuation-token"] = token


def read_hemisphere(job):
    product, code, hemisphere = job
    return set(list_tiles(product, code, hemisphere))


if __name__ == "__main__":
    products = [("COP30", "10"), ("COP90", "30")]
    with ThreadPoolExecutor(max_workers=4) as pool:
        hemispheres = list(pool.map(read_hemisphere, [(p, c, h) for p, c in products for h in ("N", "S")]))
    for i, (product, _) in enumerate(products):
        tiles = hemispheres[2 * i] | hemispheres[2 * i + 1]
        if not all(hemispheres[2 * i:2 * i + 2]):
            raise ValueError(f"Missing catalogue entries for {product}")
        coverage = bytearray(180 * 360 // 8)
        for lat, lon in tiles:
            cell = (lat + 90) * 360 + lon + 180
            coverage[cell // 8] |= 1 << (cell % 8)
        (DESTINATION / f"{product.lower()}.coverage").write_bytes(coverage)
        print(f"{product}: {len(tiles):,} tiles")
