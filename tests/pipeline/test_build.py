"""Checks on the dev build (PLAN.md section 6, Phase 1).

Run from the repo root after "python pipeline/build.py --region full":
    pipeline/.venv/bin/python -m pytest tests/pipeline

The graph checks read the region recorded in data/meta.json. The determinism test builds dev twice.
"""
from __future__ import annotations

import gzip
import json
import math
import shutil
import struct
import subprocess
import sys
from pathlib import Path

import numpy as np
import pytest

ROOT = Path(__file__).resolve().parents[2]
BUILD = ROOT / "pipeline" / "build.py"
PY = ROOT / "pipeline" / ".venv" / "bin" / "python"
DATA = ROOT / "data"
CACHE = ROOT / "pipeline" / "cache"
SUMMIT = (37.8816, -121.9142)  # lat, lon of Mt. Diablo summit
SUMMIT_FT = 3849.0
TOLERANCE_FT = 150.0
NEAR_M = 400.0

DTYPES = {"Int32": "<i4", "Int16": "<i2", "Uint16": "<u2", "Uint32": "<u4", "Uint8": "u1", "Float32": "<f4"}


def read_graph(path: Path):
    raw = gzip.decompress(path.read_bytes())
    magic, version, hlen = struct.unpack_from("<III", raw, 0)
    assert magic == 0x4B42504C, "bad magic"
    assert version == 1
    header = json.loads(raw[12 : 12 + hlen].decode("utf-8"))
    arrays = {}
    for name, info in header["arrays"].items():
        assert info["offset"] % 8 == 0, f"{name} is not 8-byte aligned"
        arrays[name] = np.frombuffer(raw, dtype=DTYPES[info["type"]], count=info["length"], offset=info["offset"])
    return header, arrays


def haversine_m(lat1, lon1, lat2, lon2):
    r = 6371008.8
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dphi = p2 - p1
    dl = math.radians(lon2 - lon1)
    h = math.sin(dphi / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return 2 * r * math.asin(math.sqrt(h))


def build_into(out_dir: Path, region: str) -> None:
    subprocess.run(
        [str(PY), "-I", str(BUILD), "--region", region, "--skip-basemap", "--out-dir", str(out_dir)],
        check=True,
        cwd=ROOT,
    )


@pytest.fixture(scope="module")
def graph():
    path = DATA / "graph.bin.gz"
    if not path.exists():
        pytest.skip("run python pipeline/build.py --region dev first")
    return read_graph(path)


@pytest.fixture(scope="module")
def meta():
    path = DATA / "meta.json"
    if not path.exists():
        pytest.skip("run python pipeline/build.py --region full first")
    return json.loads(path.read_text(encoding="utf-8"))


@pytest.fixture(scope="module")
def sidecar(meta):
    path = CACHE / f"{meta['region']}-edge-sources.json.gz"
    if not path.exists():
        pytest.skip("debug sidecar missing; rerun the build")
    return json.loads(gzip.decompress(path.read_bytes()))


def test_header_counts_match_meta(graph, meta):
    header, arrays = graph
    assert header["counts"] == {"nodes": meta["counts"]["nodes"], "edges": meta["counts"]["edges"]}
    assert len(arrays["nodeLon"]) == header["counts"]["nodes"]
    assert len(arrays["edgeA"]) == header["counts"]["edges"]
    assert int(arrays["edgeA"].max()) < header["counts"]["nodes"]
    assert int(arrays["edgeB"].max()) < header["counts"]["nodes"]


def test_no_motorway_or_bicycle_no_edges(sidecar):
    assert sidecar, "sidecar is empty"
    bad_hw = [e for e in sidecar if e[0] in ("motorway", "motorway_link")]
    bad_bike = [e for e in sidecar if e[1] in ("no", "dismount")]
    assert not bad_hw, f"{len(bad_hw)} motorway edges"
    assert not bad_bike, f"{len(bad_bike)} bicycle=no edges"


def test_graph_within_budget(meta):
    assert (DATA / "graph.bin.gz").stat().st_size <= 15 * 1000 * 1000


def test_edges_oriented_low_to_high(graph):
    _, arrays = graph
    a, b = arrays["edgeA"].astype(np.int64), arrays["edgeB"].astype(np.int64)
    assert np.all(a <= b), "an edge has A > B"
    key = a * (1 << 32) + b
    assert np.all(np.diff(key) >= 0), "edges are not sorted by (A, B)"


def test_no_edge_is_untraversable(graph):
    _, arrays = graph
    flags = arrays["edgeFlags"].astype(np.int64)
    assert np.all((flags & 0x30) != 0), "an edge allows neither direction"


def test_mt_diablo_summit_within_150_ft(graph):
    _, arrays = graph
    lat = arrays["nodeLat"].astype(np.float64) / 1e5
    lon = arrays["nodeLon"].astype(np.float64) / 1e5
    ele_m = arrays["nodeEle"].astype(np.float64) / 10.0
    d = np.array([haversine_m(SUMMIT[0], SUMMIT[1], a, b) for a, b in zip(lat, lon)])
    near = d <= NEAR_M
    assert near.any(), f"no nodes within {NEAR_M} m of the summit"
    best_m = float(ele_m[near].max())
    best_ft = best_m / 0.3048
    print(f"max node elevation within {NEAR_M:.0f} m of the summit: {best_ft:.1f} ft ({best_m:.1f} m)")
    assert best_ft >= SUMMIT_FT - TOLERANCE_FT, f"summit flattened to {best_ft:.1f} ft"


def test_two_dev_builds_are_byte_identical(tmp_path):
    a = tmp_path / "a"
    b = tmp_path / "b"
    build_into(a, "dev")
    build_into(b, "dev")
    for name in ("graph.bin.gz", "places.json.gz", "meta.json"):
        assert (a / name).read_bytes() == (b / name).read_bytes(), f"{name} differs between runs"
