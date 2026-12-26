#!/usr/bin/env python3
"""Build data/terrain.pmtiles: heights for the 3D map and the hill shading.

Region heights come from the same zoom 13 tiles the climbing figures use, averaged down to zoom 12 to 8.
A wide, coarse set (zoom 5 to 8) covers the rest of the backdrop. Heights are rounded to whole metres
(two on zoom 12), which is finer than the eye can see and keeps the file small.
Run from the repo root: pipeline/.venv/bin/python pipeline/terrain.py
"""
import io
import sqlite3
import subprocess
import tempfile
from concurrent.futures import ProcessPoolExecutor
from pathlib import Path

import numpy as np
from PIL import Image

import build as b

OUT = Path(__file__).resolve().parent.parent / "data" / "terrain.pmtiles"
TOP = 12


def encode(job: tuple[np.ndarray, int]) -> bytes:
    h, step = job
    v = (np.round(h / step) * step + 32768).astype(np.uint32)
    rgb = np.zeros(h.shape + (3,), np.uint8)
    rgb[..., 0] = v >> 8
    rgb[..., 1] = v & 255
    buf = io.BytesIO()
    Image.fromarray(rgb, "RGB").save(buf, "WEBP", lossless=True, quality=80, method=4)
    return buf.getvalue()


def halve(m: np.ndarray) -> np.ndarray:
    return (m[0::2, 0::2] + m[1::2, 0::2] + m[0::2, 1::2] + m[1::2, 1::2]) / 4


def main() -> None:
    region = b.CFG["regions"]["full"]["bbox"]
    wide = b.CFG["backdrop"]["bbox"]
    jobs: dict[tuple[int, int, int], tuple[np.ndarray, int]] = {}

    # Wide and coarse.
    for z in range(5, 9):
        d = b.load_dem(wide, z)
        rows, cols = d["mos"].shape[0] // 256, d["mos"].shape[1] // 256
        for r in range(rows):
            for c in range(cols):
                jobs[(z, d["X0"] + c, d["Y0"] + r)] = (d["mos"][r * 256:(r + 1) * 256, c * 256:(c + 1) * 256], 1)

    # Region, averaged down from zoom 13. Only tiles fully covered by the zoom 13 mosaic are written.
    d = b.load_dem(region, 13)
    m, x0, y0 = d["mos"], d["X0"], d["Y0"]
    for z in range(TOP, 8, -1):
        if x0 % 2:
            m, x0 = m[:, 256:], x0 + 1
        if y0 % 2:
            m, y0 = m[256:, :], y0 + 1
        m = m[: m.shape[0] // 512 * 512, : m.shape[1] // 512 * 512]
        m, x0, y0 = halve(m), x0 // 2, y0 // 2
        for r in range(m.shape[0] // 256):
            for c in range(m.shape[1] // 256):
                jobs[(z, x0 + c, y0 + r)] = (m[r * 256:(r + 1) * 256, c * 256:(c + 1) * 256], 2 if z == TOP else 1)

    with ProcessPoolExecutor() as pool:
        tiles = dict(zip(jobs, pool.map(encode, jobs.values(), chunksize=8)))

    with tempfile.TemporaryDirectory() as tmp:
        mb = Path(tmp) / "t.mbtiles"
        db = sqlite3.connect(mb)
        db.execute("create table metadata (name text, value text)")
        db.execute("create table tiles (zoom_level int, tile_column int, tile_row int, tile_data blob)")
        meta = {"name": "Loopback terrain", "format": "webp", "minzoom": "5", "maxzoom": str(TOP),
                "bounds": ",".join(str(v) for v in wide), "attribution": "Terrain: USGS and others, via Mapzen terrain tiles"}
        db.executemany("insert into metadata values (?,?)", meta.items())
        db.executemany("insert into tiles values (?,?,?,?)", [(z, x, 2 ** z - 1 - y, t) for (z, x, y), t in sorted(tiles.items())])
        db.commit()
        db.close()
        OUT.unlink(missing_ok=True)
        subprocess.run(["pmtiles", "convert", str(mb), str(OUT)], check=True, capture_output=True)
    by = {}
    for (z, _, _), t in tiles.items():
        n, s = by.get(z, (0, 0))
        by[z] = (n + 1, s + len(t))
    for z in sorted(by):
        print(f"  zoom {z}: {by[z][0]} tiles, {by[z][1] / 1e6:.2f} MB")
    print(f"terrain.pmtiles {OUT.stat().st_size / 1e6:.2f} MB")


if __name__ == "__main__":
    main()
