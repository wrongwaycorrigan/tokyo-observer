"""Bundle ESA WorldCover 2021 tiles as data/landcover_<zoom>.png. Needs Pillow (pip install pillow)."""
import io
import math
import os
import sys
import time
import urllib.error
import urllib.request
from concurrent.futures import ThreadPoolExecutor

from PIL import Image

# Keep CENTER and the half sizes in step with world/geo.js, and the zooms with world/terrain.js.
CENTER_LON, CENTER_LAT = 139.82, 35.5
REGIONS = [(11, 70_000), (8, 220_000)]
R = 6378137
URL = 'https://mapproxy.terrascope.be/mapproxy/wmts/esa-worldcover-map-10m-2021-v2_map/webmercator/%d/%d/%d.png'
# Same order as LEGEND in world/terrain.js; palette index 0 is "no data".
LEGEND = [
    (0, 100, 0), (255, 187, 34), (255, 255, 76), (240, 150, 255), (250, 0, 0), (180, 180, 180),
    (240, 240, 240), (0, 100, 200), (0, 150, 160), (0, 207, 117), (250, 230, 160),
]
WORKERS = 4
ATTEMPTS = 6


def tile_range(half, z):
    dlat = math.degrees(half / R)
    dlon = dlat / math.cos(math.radians(CENTER_LAT))

    def tile(lon, lat):
        s = math.sin(math.radians(lat))
        n = 2 ** z
        return int((lon + 180) / 360 * n), int((0.5 - math.log((1 + s) / (1 - s)) / (4 * math.pi)) * n)

    return (*tile(CENTER_LON - dlon, CENTER_LAT + dlat), *tile(CENTER_LON + dlon, CENTER_LAT - dlat))


def fetch(tile):
    req = urllib.request.Request(URL % tile, headers={'User-Agent': 'TokyoObserver/2.0'})
    for attempt in range(ATTEMPTS):
        try:
            with urllib.request.urlopen(req, timeout=20) as res:
                return Image.open(io.BytesIO(res.read())).convert('RGBA')
        except (urllib.error.URLError, TimeoutError) as ex:
            if attempt == ATTEMPTS - 1:
                raise RuntimeError(f'tile {tile} failed: {ex}') from ex
            time.sleep(2 ** attempt)  # the server answers 429 when asked too quickly


def classify(rgba):
    if rgba[3] < 128:
        return 0
    return 1 + min(range(len(LEGEND)), key=lambda i: sum((a - b) ** 2 for a, b in zip(rgba, LEGEND[i])))


def build(z, half, out_dir):
    x0, y0, x1, y1 = tile_range(half, z)
    tiles = [(z, x, y) for y in range(y0, y1 + 1) for x in range(x0, x1 + 1)]
    mosaic = Image.new('RGBA', ((x1 - x0 + 1) * 256, (y1 - y0 + 1) * 256))
    with ThreadPoolExecutor(WORKERS) as pool:
        for (_, x, y), img in zip(tiles, pool.map(fetch, tiles)):
            mosaic.paste(img, ((x - x0) * 256, (y - y0) * 256))
    known = {}
    raw = mosaic.tobytes()
    index = bytearray(len(raw) // 4)
    for i in range(len(index)):
        px = raw[i * 4:i * 4 + 4]
        if px not in known:
            known[px] = classify(px)
        index[i] = known[px]
    out = Image.frombytes('P', mosaic.size, bytes(index))
    out.putpalette([0, 0, 0] + [v for rgb in LEGEND for v in rgb])
    path = os.path.join(out_dir, f'landcover_{z}.png')
    out.save(path, optimize=True, transparency=0)
    print(f'{path}: {len(tiles)} tiles, {mosaic.size}, {os.path.getsize(path) // 1024} KB, {len(known)} source colours')


def main():
    out_dir = sys.argv[1] if len(sys.argv) > 1 else os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'data')
    for z, half in REGIONS:
        build(z, half, out_dir)


if __name__ == '__main__':
    main()
