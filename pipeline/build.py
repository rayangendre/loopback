#!/usr/bin/env python3
"""Build Loopback's data files from OpenStreetMap and AWS terrain tiles (PLAN.md section 3).

    python pipeline/build.py --region dev|full [--skip-basemap] [--out-dir DIR]

Writes graph.bin.gz, places.json.gz, meta.json and (unless --skip-basemap) basemap.pmtiles
into data/ (or --out-dir). Settings live in pipeline/config.toml. Output is deterministic.
"""
from __future__ import annotations

import argparse
import gzip
import json
import math
import shutil
import struct
import subprocess
import sys
import time
import tomllib
import urllib.request
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from pathlib import Path

import numpy as np
import osmium
from PIL import Image

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
CACHE = HERE / "cache"
DATA = ROOT / "data"
CFG = tomllib.loads((HERE / "config.toml").read_text(encoding="utf-8"))
FORMAT_VERSION = 1
MAGIC = 0x4B42504C  # bytes "LPBK"
KEYS = ["highway", "place", "natural", "tourism", "railway", "leisure", "boundary"]
PLACE_KINDS = {"city", "town", "village", "suburb"}
ACCESS = CFG["access"]
BIKE_YES = set(ACCESS["bike_yes"])
BIKE_NO = set(ACCESS["bike_no"])
HWCLASS = CFG["highway_class"]
CLASS_INDEX = CFG["class_index"]
STRESS = CFG["stress"]
STRESS_BASE = STRESS["base"]
STRESS_RULES = STRESS["rules"]
PROTECTED = set(STRESS["protected_values"])
PAINTED = set(STRESS["painted_values"])
BIG_ROAD = set(STRESS_RULES["big_road_classes"])
VEHICLE = set(STRESS_RULES["vehicle_classes"])
SPEED_DEFAULT = CFG["speed_default_mph"]
SURF = CFG["surface"]
SURF_INDEX = {}
for _name in SURF["paved"]:
    SURF_INDEX[_name] = 0
for _name in SURF["good_unpaved"]:
    SURF_INDEX[_name] = 1
for _name in SURF["rough"]:
    SURF_INDEX[_name] = 2
MAX_STRESS = STRESS["max_level"]
EARTH_R = 6371008.8


def log(msg: str) -> None:
    print(msg, flush=True)


# ---------------------------------------------------------------- downloads
def stream_download(url: str, dest: Path, retries: int) -> None:
    dest.parent.mkdir(parents=True, exist_ok=True)
    tmp = dest.with_name(dest.name + ".part")
    for attempt in range(retries):
        try:
            req = urllib.request.Request(url, headers={"User-Agent": "loopback-pipeline/1.0"})
            with urllib.request.urlopen(req, timeout=120) as resp, open(tmp, "wb") as out:
                shutil.copyfileobj(resp, out, 1 << 20)
            tmp.replace(dest)
            return
        except Exception as exc:  # network errors are retried
            if attempt == retries - 1:
                raise RuntimeError(f"download failed: {url}: {exc}") from exc
            time.sleep(2 ** attempt)


def ensure_pbf() -> Path:
    pbf = CACHE / CFG["source"]["pbf_file"]
    if not pbf.exists():
        log(f"downloading {CFG['source']['pbf_url']}")
        stream_download(CFG["source"]["pbf_url"], pbf, retries=4)
    return pbf


def pbf_date(pbf: Path) -> str:
    with osmium.io.Reader(str(pbf)) as reader:
        header = reader.header()
        stamp = header.get("osmosis_replication_timestamp") or header.get("timestamp")
    if stamp:
        return str(stamp)[:10]
    return datetime.fromtimestamp(pbf.stat().st_mtime, timezone.utc).strftime("%Y-%m-%d")


# ---------------------------------------------------------------- OSM reading
def place_kind(t) -> str | None:
    if t.get("place") in PLACE_KINDS:
        return "town"
    if t.get("natural") == "peak":
        return "summit"
    if t.get("tourism") == "viewpoint":
        return "viewpoint"
    if t.get("highway") == "trailhead":
        return "trailhead"
    if t.get("railway") == "station":
        return "station"
    if t.get("leisure") in ("park", "nature_reserve") or t.get("boundary") == "protected_area":
        return "park"
    return None


def parse_mph(value: str | None) -> float | None:
    if not value:
        return None
    raw = value.split(";")[0].strip().lower()
    try:
        if raw.endswith("mph"):
            return float(raw[:-3].strip())
        if raw.endswith("km/h"):
            return float(raw[:-4].strip()) * 0.621371
        if raw.endswith("kph"):
            return float(raw[:-3].strip()) * 0.621371
        return float(raw) * 0.621371  # bare numbers are km/h in OSM
    except ValueError:
        return None


def cycle_values(t) -> set[str]:
    out = set()
    for key in ("cycleway", "cycleway:left", "cycleway:right", "cycleway:both"):
        if key in t:
            out.add(t[key])
    return out


def way_props(t) -> tuple[str | None, dict | None]:
    """Return (drop reason, None) or (None, edge properties) for one highway way."""
    hw = t.get("highway", "")
    base = hw[:-5] if hw.endswith("_link") else hw
    if base == "motorway":
        return "motorway", None
    if hw == "steps":
        return "steps", None
    if hw == "construction":
        return "construction", None
    if base not in HWCLASS:
        return "not_bike_type", None
    if t.get("motorroad") == "yes":
        return "motorroad", None
    if t.get("service") in ACCESS["drop_service"]:
        return "driveway", None
    if t.get("golf") in ACCESS["golf_cart_values"] or t.get("golf_cart") in ("yes", "designated"):
        return "golf_cart", None
    bike = t.get("bicycle", "")
    if bike in BIKE_NO:
        return "bicycle_no", None
    bike_ok = bike in BIKE_YES
    if t.get("access", "") in ACCESS["private_values"] and not bike_ok:
        return "access", None
    cls = HWCLASS[base]
    if cls in ("path", "footway") and not bike_ok:
        return "no_bike_tag", None

    cyc = cycle_values(t)
    # Directions. oneway=-1 reverses; roundabouts are one-way implicitly.
    fwd, bwd = True, True
    ow = t.get("oneway", "")
    if ow in ("yes", "1", "true"):
        fwd, bwd = True, False
    elif ow in ("-1", "reverse"):
        fwd, bwd = False, True
    elif ow == "" and t.get("junction") in ("roundabout", "circular"):
        fwd, bwd = True, False
    ob = t.get("oneway:bicycle", "")
    if ob in ("no", "0", "false"):
        fwd, bwd = True, True
    elif ob in ("yes", "1", "true"):
        fwd, bwd = True, False
    elif ob == "-1":
        fwd, bwd = False, True
    if any(v.startswith("opposite") for v in cyc):
        fwd, bwd = True, True  # contraflow bike lane or track

    # Speed and stress.
    road = cls in VEHICLE
    speed = parse_mph(t.get("maxspeed")) if road else None
    assumed = False
    if road and speed is None:
        speed = float(SPEED_DEFAULT.get(cls, 25))
        assumed = True
    protected = bool(cyc & PROTECTED)
    painted = bool(cyc & PAINTED)
    level = int(STRESS_BASE[cls])
    if cls in BIG_ROAD and protected:
        level = min(level, STRESS_RULES["protected_on_big_road_max"])
    if cls == "secondary" and painted:
        level = min(level, STRESS_RULES["painted_lane_secondary_max"])
    if (
        cls in VEHICLE
        and cls != "living_street"
        and speed is not None
        and speed >= STRESS_RULES["speed_raise_mph"]
        and not protected
    ):
        level = min(MAX_STRESS, level + 1)

    # Surface.
    surface_tag = t.get("surface", "")
    if surface_tag in SURF_INDEX:
        surface = SURF_INDEX[surface_tag]
    elif cls in ("path", "track"):
        surface = 2 if t.get("tracktype") in SURF["tracktype_rough"] else 1
    else:
        surface = 3

    name = (t.get("name") or t.get("ref") or "").replace("\n", " ").strip()
    props = {
        "cls": CLASS_INDEX[cls],
        "stress": level,
        "surface": surface,
        "fwd": fwd,
        "bwd": bwd,
        "assumed": assumed,
        "bridge": t.get("bridge", "no") not in ("no", ""),
        "tunnel": t.get("tunnel", "no") not in ("no", ""),
        "name": name,
        "hw": hw,
        "bicycle": bike,
    }
    return None, props


class Scan:
    def __init__(self, bbox):
        self.bbox = bbox
        self.runs: list[dict] = []
        self.drops: Counter = Counter()
        self.signals: set[int] = set()
        self.places: list[tuple] = []
        self.kept_ways = 0

    def inbox(self, lon, lat) -> bool:
        w, s, e, n = self.bbox
        return w <= lon <= e and s <= lat <= n

    def node(self, o):
        t = o.tags
        if t.get("highway") == "traffic_signals":
            self.signals.add(o.id)
        kind = place_kind(t)
        name = t.get("name")
        if kind and name and self.inbox(o.location.lon, o.location.lat):
            self.places.append((name, kind, round(o.location.lon, 5), round(o.location.lat, 5)))

    def way(self, o):
        t = o.tags
        kind = place_kind(t)
        if kind and t.get("name") and o.is_closed():
            c = centroid(o)
            if c and self.inbox(*c):
                self.places.append((t["name"], kind, round(c[0], 5), round(c[1], 5)))
        if "highway" not in t:
            return
        pts = [(nr.ref, nr.location.lon, nr.location.lat) for nr in o.nodes if nr.location.valid()]
        inside = [self.inbox(p[1], p[2]) for p in pts]
        if not any(inside):
            return
        reason, props = way_props(t)
        if reason:
            self.drops[reason] += 1
            return
        self.kept_ways += 1
        seq = 0
        i, n = 0, len(pts)
        while i < n:
            if not inside[i]:
                i += 1
                continue
            j = i
            while j < n and inside[j]:
                j += 1
            if j - i >= 2:  # clip at the region edge: keep only runs inside the box
                run_pts = [(r, round(lo * 1e5), round(la * 1e5)) for r, lo, la in pts[i:j]]
                self.runs.append({"way": o.id, "seq": seq, "props": props, "pts": run_pts})
                seq += 1
            i = j


def centroid(o):
    pts = [(nr.location.lon, nr.location.lat) for nr in o.nodes if nr.location.valid()]
    if not pts:
        return None
    return (sum(p[0] for p in pts) / len(pts), sum(p[1] for p in pts) / len(pts))


def scan_osm(pbf: Path, bbox) -> Scan:
    sc = Scan(bbox)
    # Pass 1: protected-area and park relations (fast: relations only).
    parks = {}
    for r in osmium.FileProcessor(str(pbf), osmium.osm.RELATION).with_filter(
        osmium.filter.KeyFilter("boundary", "leisure")
    ):
        kind = place_kind(r.tags)
        name = r.tags.get("name")
        if kind == "park" and name:
            parks[r.id] = (name, [m.ref for m in r.members if m.type == "w"])
    member_ids = sorted({w for _, ws in parks.values() for w in ws})
    log(f"  park relations: {len(parks)}, member ways: {len(member_ids)}")

    # Pass 2: nodes and ways with the keys we need, with node locations.
    fp = osmium.FileProcessor(str(pbf)).with_locations().with_filter(osmium.filter.KeyFilter(*KEYS))
    for o in fp:
        if o.is_node():
            sc.node(o)
        elif o.is_way():
            sc.way(o)

    # Pass 3: centroids of park boundary ways.
    cent = {}
    if member_ids:
        for o in osmium.FileProcessor(str(pbf)).with_locations().with_filter(osmium.filter.IdFilter(member_ids)):
            if o.is_way():
                c = centroid(o)
                if c:
                    cent[o.id] = c
    for rid in sorted(parks):
        name, ws = parks[rid]
        pts = [cent[w] for w in ws if w in cent]
        if not pts:
            continue
        lon = sum(p[0] for p in pts) / len(pts)
        lat = sum(p[1] for p in pts) / len(pts)
        if sc.inbox(lon, lat):
            sc.places.append((name, "park", round(lon, 5), round(lat, 5)))
    return sc


# ---------------------------------------------------------------- topology
def build_topology(sc: Scan, stats: dict):
    runs = sorted(sc.runs, key=lambda r: (r["way"], r["seq"]))
    occ: Counter = Counter()
    endpoints: set[int] = set()
    node_xy: dict[int, tuple[int, int]] = {}
    for r in runs:
        refs = [p[0] for p in r["pts"]]
        occ.update(refs)
        endpoints.add(refs[0])
        endpoints.add(refs[-1])
        for ref, lx, ly in r["pts"]:
            node_xy.setdefault(ref, (lx, ly))
    is_node = endpoints | {ref for ref, c in occ.items() if c >= 2}
    is_node |= sc.signals & set(occ)

    edges = []  # (osm_a, osm_b, interior [(lon,lat)], run index)
    degenerate = 0
    for ri, r in enumerate(runs):
        pts = r["pts"]
        idx = [i for i, p in enumerate(pts) if p[0] in is_node]
        for i, j in zip(idx, idx[1:]):
            interior = [(p[1], p[2]) for p in pts[i + 1 : j]]
            if pts[i][0] == pts[j][0] and not interior:
                degenerate += 1
                continue
            p_a, p_b = pts[i][0], pts[j][0]
            edges.append((p_a, p_b, interior, ri))
    stats["degenerate_edges"] = degenerate

    # Drop edges with no legal direction for bikes.
    kept = []
    no_dir = 0
    for e in edges:
        pr = runs[e[3]]["props"]
        if pr["fwd"] or pr["bwd"]:
            kept.append(e)
        else:
            no_dir += 1
    edges = kept
    stats["no_direction_edges"] = no_dir

    node_ids = sorted({e[0] for e in edges} | {e[1] for e in edges})
    index = {nid: i for i, nid in enumerate(node_ids)}
    ea = [index[e[0]] for e in edges]
    eb = [index[e[1]] for e in edges]
    fwd = [runs[e[3]]["props"]["fwd"] for e in edges]
    bwd = [runs[e[3]]["props"]["bwd"] for e in edges]
    N = len(node_ids)
    stats["nodes_before_prune"] = N
    stats["edges_before_prune"] = len(edges)

    # Weak connectivity: keep the largest component.
    parent = list(range(N))

    def find(x):
        while parent[x] != x:
            parent[x] = parent[parent[x]]
            x = parent[x]
        return x

    for a, b in zip(ea, eb):
        ra, rb = find(a), find(b)
        if ra != rb:
            parent[ra] = rb
    roots = Counter(find(i) for i in range(N))
    big_root = max(sorted(roots), key=lambda r: roots[r]) if roots else None
    keep_node = [find(i) == big_root for i in range(N)]
    keep_edge = [keep_node[a] and keep_node[b] for a, b in zip(ea, eb)]
    stats["weak_removed_nodes"] = N - sum(keep_node)
    stats["weak_removed_edges"] = len(edges) - sum(keep_edge)
    stats["weak_components"] = len(roots)
    sel = [i for i in range(len(edges)) if keep_edge[i]]
    ea, eb, fwd, bwd = [ea[i] for i in sel], [eb[i] for i in sel], [fwd[i] for i in sel], [bwd[i] for i in sel]
    edges = [edges[i] for i in sel]

    # Strong connectivity: every node must be reachable and able to leave.
    scc_comp, n_scc = strong_components(N, ea, eb, fwd, bwd)
    sizes = Counter(scc_comp)
    big_scc = max(sorted(sizes), key=lambda c: sizes[c])
    keep2 = [scc_comp[i] == big_scc for i in range(N)]
    before_nodes = N
    before_edges = len(ea)
    sel2 = [i for i in range(len(ea)) if keep2[ea[i]] and keep2[eb[i]]]
    stats["scc_components"] = n_scc
    stats["scc_removed_nodes"] = before_nodes - sum(keep2)
    stats["scc_removed_edges"] = before_edges - len(sel2)
    ea2 = [ea[i] for i in sel2]
    eb2 = [eb[i] for i in sel2]
    fwd2 = [fwd[i] for i in sel2]
    bwd2 = [bwd[i] for i in sel2]
    edges2 = [edges[i] for i in sel2]
    # Renumber nodes along a Hilbert curve (ties by OSM id), so neighbours get nearby ids.
    w, s, e, nn = sc.bbox
    kept_osm = [node_ids[o] for o in range(N) if keep2[o]]
    lon = np.array([node_xy[o][0] for o in kept_osm], dtype=np.float64) / 1e5
    lat = np.array([node_xy[o][1] for o in kept_osm], dtype=np.float64) / 1e5
    xq = np.clip(np.round((lon - w) / (e - w) * 65535), 0, 65535).astype(np.int64)
    yq = np.clip(np.round((lat - s) / (nn - s) * 65535), 0, 65535).astype(np.int64)
    hk = hilbert_key(xq, yq)
    order = np.lexsort((np.array(kept_osm, dtype=np.int64), hk))
    final_nodes = [kept_osm[i] for i in order]
    new_index = {o: i for i, o in enumerate(final_nodes)}

    # Orient every edge low->high (swapping geometry and direction bits), then sort by
    # (A, B, first way id) so the arrays compress well and stay deterministic.
    recs = []
    for (a_o, b_o, interior, ri), f, g in zip(edges2, fwd2, bwd2):
        na, nb = new_index[a_o], new_index[b_o]
        way = runs[ri]["way"]
        if na > nb:
            recs.append((nb, na, way, b_o, a_o, interior[::-1], ri, bool(g), bool(f)))
        else:
            recs.append((na, nb, way, a_o, b_o, interior, ri, bool(f), bool(g)))
    recs.sort(key=lambda r: (r[0], r[1], r[2]))
    return {
        "node_osm": final_nodes,
        "node_xy": node_xy,
        "ea": np.array([r[0] for r in recs], dtype=np.int64),
        "eb": np.array([r[1] for r in recs], dtype=np.int64),
        "fwd": np.array([r[7] for r in recs], dtype=bool),
        "bwd": np.array([r[8] for r in recs], dtype=bool),
        "edges": [(r[3], r[4], r[5], r[6]) for r in recs],
        "runs": runs,
    }


def hilbert_key(x, y, order=16):
    """Hilbert curve index for integer grid coordinates (vectorised, after Wikipedia's xy2d)."""
    n = 1 << order
    x = x.astype(np.int64).copy()
    y = y.astype(np.int64).copy()
    d = np.zeros(x.shape, dtype=np.int64)
    s = n // 2
    while s > 0:
        rx = ((x & s) > 0).astype(np.int64)
        ry = ((y & s) > 0).astype(np.int64)
        d += s * s * ((3 * rx) ^ ry)
        flip = (ry == 0) & (rx == 1)
        x = np.where(flip, n - 1 - x, x)
        y = np.where(flip, n - 1 - y, y)
        swap = ry == 0
        x, y = np.where(swap, y, x), np.where(swap, x, y)
        s //= 2
    return d


def strong_components(N, ea, eb, fwd, bwd):
    adj = [[] for _ in range(N)]
    radj = [[] for _ in range(N)]
    for a, b, f, g in zip(ea, eb, fwd, bwd):
        if f:
            adj[a].append(b)
            radj[b].append(a)
        if g:
            adj[b].append(a)
            radj[a].append(b)
    seen = bytearray(N)
    order = []
    for s in range(N):
        if seen[s]:
            continue
        seen[s] = 1
        stack = [(s, 0)]
        while stack:
            v, i = stack[-1]
            if i < len(adj[v]):
                stack[-1] = (v, i + 1)
                w = adj[v][i]
                if not seen[w]:
                    seen[w] = 1
                    stack.append((w, 0))
            else:
                stack.pop()
                order.append(v)
    comp = [-1] * N
    c = 0
    for s in reversed(order):
        if comp[s] != -1:
            continue
        comp[s] = c
        stack = [s]
        while stack:
            v = stack.pop()
            for w in radj[v]:
                if comp[w] == -1:
                    comp[w] = c
                    stack.append(w)
        c += 1
    return comp, c


# ---------------------------------------------------------------- elevation
def lonlat_to_tile(lon, lat, n):
    x = (lon + 180.0) / 360.0 * n
    r = math.radians(lat)
    y = (1.0 - math.asinh(math.tan(r)) / math.pi) / 2.0 * n
    return x, y


def fetch_tiles(bbox, zoom, threads, retries):
    w, s, e, nn = bbox
    n = 2 ** zoom
    x0 = int(math.floor(lonlat_to_tile(w, nn, n)[0]))
    x1 = int(math.floor(lonlat_to_tile(e, nn, n)[0]))
    y0 = int(math.floor(lonlat_to_tile(w, nn, n)[1]))
    y1 = int(math.floor(lonlat_to_tile(w, s, n)[1]))
    tiles = [(x, y) for x in range(x0, x1 + 1) for y in range(y0, y1 + 1)]
    base = CACHE / "terrarium"
    url_t = CFG["source"]["dem_url"]

    def get(tile):
        x, y = tile
        path = base / str(zoom) / str(x) / f"{y}.png"
        if path.exists():
            return
        stream_download(url_t.format(z=zoom, x=x, y=y), path, retries)

    todo = [t for t in tiles if not (base / str(zoom) / str(t[0]) / f"{t[1]}.png").exists()]
    log(f"  terrain tiles: {len(tiles)} needed, {len(todo)} to download")
    with ThreadPoolExecutor(threads) as ex:
        list(ex.map(get, todo))
    return tiles, x0, y0, base, zoom


def load_dem(bbox, zoom):
    tiles, x0, y0, base, z = fetch_tiles(
        bbox, zoom, CFG["elevation"]["download_threads"], CFG["elevation"]["download_retries"]
    )
    xs = [t[0] for t in tiles]
    ys = [t[1] for t in tiles]
    X0, X1, Y0, Y1 = min(xs), max(xs), min(ys), max(ys)
    mos = np.zeros(((Y1 - Y0 + 1) * 256, (X1 - X0 + 1) * 256), dtype=np.float32)
    for x, y in tiles:
        im = np.asarray(Image.open(base / str(z) / str(x) / f"{y}.png").convert("RGB"), dtype=np.float32)
        elev = im[..., 0] * 256.0 + im[..., 1] + im[..., 2] / 256.0 - 32768.0
        # Terrarium also encodes the sea floor down to about -24,000 m. Roads here are never
        # meaningfully below sea level (a few metres at most), so clamp, which stops ocean
        # pixels from leaking into coastal road elevations.
        elev = np.maximum(elev, 0.0)
        mos[(y - Y0) * 256 : (y - Y0 + 1) * 256, (x - X0) * 256 : (x - X0 + 1) * 256] = elev
    return {"mos": mos, "X0": X0, "Y0": Y0, "n": 2 ** z}


def sample_dem(dem, lon, lat):
    """Bilinear sample of metres at lon/lat arrays (degrees)."""
    mos = dem["mos"]
    n = dem["n"] * 256.0
    fx = (lon + 180.0) / 360.0 * n - dem["X0"] * 256.0 - 0.5
    r = np.radians(lat)
    fy = (1.0 - np.arcsinh(np.tan(r)) / np.pi) / 2.0 * n - dem["Y0"] * 256.0 - 0.5
    H, W = mos.shape
    ix = np.clip(np.floor(fx).astype(np.int64), 0, W - 2)
    iy = np.clip(np.floor(fy).astype(np.int64), 0, H - 2)
    tx = np.clip(fx - ix, 0.0, 1.0)
    ty = np.clip(fy - iy, 0.0, 1.0)
    v00 = mos[iy, ix]
    v01 = mos[iy, ix + 1]
    v10 = mos[iy + 1, ix]
    v11 = mos[iy + 1, ix + 1]
    return (v00 * (1 - tx) + v01 * tx) * (1 - ty) + (v10 * (1 - tx) + v11 * tx) * ty


def hysteresis_climb(p, h):
    """Total climb in metres, counting a rise only after it exceeds h (zig-zag filter)."""
    if len(p) < 2:
        return 0.0
    pivots = [p[0]]
    ext = p[0]
    trend = 0
    for v in p[1:]:
        if trend == 0:
            if v - pivots[-1] >= h:
                trend, ext = 1, v
            elif pivots[-1] - v >= h:
                trend, ext = -1, v
        elif trend == 1:
            if v > ext:
                ext = v
            elif ext - v >= h:
                pivots.append(ext)
                trend, ext = -1, v
        else:
            if v < ext:
                ext = v
            elif v - ext >= h:
                pivots.append(ext)
                trend, ext = 1, v
    if trend != 0:
        pivots.append(ext)
    return sum(max(0.0, b - a) for a, b in zip(pivots, pivots[1:]))


def haversine(lon1, lat1, lon2, lat2):
    p1 = np.radians(lat1)
    p2 = np.radians(lat2)
    dphi = p2 - p1
    dl = np.radians(lon2 - lon1)
    h = np.sin(dphi / 2) ** 2 + np.cos(p1) * np.cos(p2) * np.sin(dl / 2) ** 2
    return 2 * EARTH_R * np.arcsin(np.sqrt(np.clip(h, 0, 1)))


def compute_elevation(bbox, topo, dem_zoom):
    """Fill node elevations, sample points, and per-edge climb values (all in decimetres)."""
    node_osm = topo["node_osm"]
    node_xy = topo["node_xy"]
    ea, eb = topo["ea"], topo["eb"]
    E = len(ea)
    nlon = np.array([node_xy[o][0] for o in node_osm], dtype=np.float64) / 1e5
    nlat = np.array([node_xy[o][1] for o in node_osm], dtype=np.float64) / 1e5
    dem = load_dem(bbox, dem_zoom)
    node_m = sample_dem(dem, nlon, nlat)
    node_dm = np.round(node_m * 10.0).astype(np.int64)

    # Flatten every edge's vertices: A, interior..., B.
    edges = topo["edges"]
    counts = np.array([len(e[2]) + 2 for e in edges], dtype=np.int64)
    vstart = np.concatenate(([0], np.cumsum(counts)[:-1]))
    vend = vstart + counts
    V = int(counts.sum())
    vlon = np.empty(V, dtype=np.float64)
    vlat = np.empty(V, dtype=np.float64)
    interior_mask = np.ones(V, dtype=bool)
    interior_mask[vstart] = False
    interior_mask[vend - 1] = False
    pos = 0
    for k, (a_osm, b_osm, interior, _) in enumerate(edges):
        ax, ay = node_xy[a_osm]
        bx, by = node_xy[b_osm]
        m = len(interior)
        vlon[pos] = ax
        vlat[pos] = ay
        if m:
            arr = np.asarray(interior, dtype=np.float64)
            vlon[pos + 1 : pos + 1 + m] = arr[:, 0]
            vlat[pos + 1 : pos + 1 + m] = arr[:, 1]
        vlon[pos + 1 + m] = bx
        vlat[pos + 1 + m] = by
        pos += m + 2
    vlon /= 1e5
    vlat /= 1e5
    edge_of_v = np.repeat(np.arange(E), counts)
    seg_same = np.zeros(V, dtype=bool)
    seg_same[:-1] = edge_of_v[:-1] == edge_of_v[1:]
    seg = np.zeros(V, dtype=np.float64)
    k_idx = np.nonzero(seg_same)[0]
    seg[k_idx] = haversine(vlon[k_idx], vlat[k_idx], vlon[k_idx + 1], vlat[k_idx + 1])
    cum = np.concatenate(([0.0], np.cumsum(seg)))[:V]
    cum_full = np.concatenate((cum, [cum[-1] + seg[-1]]))
    L = cum_full[vend - 1] - cum_full[vstart]
    # Sample counts: n = max(0, round(L/30) - 1), positions at i/(n+1).
    step = CFG["elevation"]["sample_m"]
    ncnt = np.maximum(0, np.floor(L / step + 0.5).astype(np.int64) - 1)
    S = int(ncnt.sum())
    samp_off = np.concatenate(([0], np.cumsum(ncnt)[:-1]))
    e_of_s = np.repeat(np.arange(E), ncnt)
    i_of_s = np.arange(S) - np.repeat(samp_off, ncnt) + 1
    frac = i_of_s / (np.repeat(ncnt, ncnt) + 1.0)
    t = cum_full[vstart[e_of_s]] + frac * L[e_of_s]
    kk = np.searchsorted(cum_full, t, side="right") - 1
    kk = np.clip(kk, 0, V - 2)
    segl = cum_full[kk + 1] - cum_full[kk]
    f = np.where(segl > 0, (t - cum_full[kk]) / np.where(segl > 0, segl, 1.0), 0.0)
    f = np.clip(f, 0.0, 1.0)
    slon = vlon[kk] + f * (vlon[kk + 1] - vlon[kk])
    slat = vlat[kk] + f * (vlat[kk + 1] - vlat[kk])
    samp_dm = np.round(sample_dem(dem, slon, slat) * 10.0)

    # Per-edge profiles: bridges and tunnels interpolate; the rest smooth over ~100 m.
    bridge = np.array([topo["runs"][e[3]]["props"]["bridge"] or topo["runs"][e[3]]["props"]["tunnel"] for e in edges], dtype=bool)
    smooth_m = CFG["elevation"]["smooth_m"]
    hyst = CFG["elevation"]["climb_hysteresis_m"]
    climb_f = np.zeros(E, dtype=np.int64)
    climb_b = np.zeros(E, dtype=np.int64)
    ele_deltas = np.zeros(int(ncnt.sum()), dtype=np.int64)
    for e in range(E):
        a = float(node_dm[ea[e]])
        b = float(node_dm[eb[e]])
        n = int(ncnt[e])
        if n == 0:
            sm = np.zeros(0)
        elif bridge[e]:
            sm = a + (b - a) * np.arange(1, n + 1) / (n + 1)
        else:
            o = int(samp_off[e])
            raw = np.concatenate(([a], samp_dm[o : o + n], [b]))
            d = float(L[e]) / (n + 1)
            k = max(1, int(round(smooth_m / 2.0 / d - 0.5)))
            sm_full = raw.copy()
            for i in range(1, n + 1):
                lo = max(0, i - k)
                hi = min(n + 1, i + k)
                sm_full[i] = raw[lo : hi + 1].mean()
            sm = sm_full[1:-1]
        sm_i = np.round(sm).astype(np.int64)
        if n:
            o = int(samp_off[e])
            prev = int(node_dm[ea[e]])
            for j in range(n):
                ele_deltas[o + j] = int(sm_i[j]) - prev
                prev = int(sm_i[j])
        prof = [a] + [float(x) for x in sm_i] + [b]
        climb_f[e] = min(65535, int(round(hysteresis_climb([p / 10.0 for p in prof], hyst) * 10.0)))
        climb_b[e] = min(65535, int(round(hysteresis_climb([p / 10.0 for p in prof[::-1]], hyst) * 10.0)))

    # Geometry: interior points as deltas, the first from node A.
    interior_idx = np.nonzero(interior_mask)[0]
    geom_dlon = np.zeros(len(interior_idx), dtype=np.int64)
    geom_dlat = np.zeros(len(interior_idx), dtype=np.int64)
    if len(interior_idx):
        geom_dlon = np.round((vlon[interior_idx] - vlon[interior_idx - 1]) * 1e5).astype(np.int64)
        geom_dlat = np.round((vlat[interior_idx] - vlat[interior_idx - 1]) * 1e5).astype(np.int64)
    geom_counts = counts - 2
    geom_off = np.concatenate(([0], np.cumsum(geom_counts)))
    return {
        "node_lon": np.round(nlon * 1e5).astype(np.int64),
        "node_lat": np.round(nlat * 1e5).astype(np.int64),
        "node_dm": node_dm,
        "len": L,
        "climb_f": climb_f,
        "climb_b": climb_b,
        "ele_off": np.concatenate(([0], np.cumsum(ncnt))),
        "ele_d": ele_deltas,
        "geom_off": geom_off,
        "geom_dlon": geom_dlon,
        "geom_dlat": geom_dlat,
        "ncnt": ncnt,
    }


# ---------------------------------------------------------------- output
def write_graph(path: Path, arrays: list, counts: dict) -> int:
    dtypes = {"Int32": "<i4", "Int16": "<i2", "Uint16": "<u2", "Uint32": "<u4", "Uint8": "u1", "Float32": "<f4"}
    blobs = [(name, tp, np.ascontiguousarray(arr, dtype=dtypes[tp])) for name, tp, arr in arrays]
    hdr_len = 0
    for _ in range(20):
        offsets = {}
        pos = 12 + hdr_len
        for name, tp, a in blobs:
            pos = (pos + 7) // 8 * 8
            offsets[name] = pos
            pos += a.nbytes
        hdr = {
            "counts": counts,
            "arrays": {name: {"type": tp, "offset": offsets[name], "length": int(a.size)} for name, tp, a in blobs},
        }
        js = json.dumps(hdr, separators=(",", ":"), sort_keys=True).encode("utf-8")
        padded = len(js) + (-len(js)) % 8
        if padded == hdr_len:
            break
        hdr_len = padded
    else:
        raise RuntimeError("header layout did not converge")
    out = bytearray(struct.pack("<III", MAGIC, FORMAT_VERSION, hdr_len))
    out += js + b" " * (hdr_len - len(js))
    for name, tp, a in blobs:
        while len(out) % 8:
            out += b"\0"
        assert len(out) == offsets[name], name
        out += a.tobytes()
    data = gzip.compress(bytes(out), compresslevel=9, mtime=0)
    path.write_bytes(data)
    return len(data)


def write_json_gz(path: Path, obj) -> int:
    raw = json.dumps(obj, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    data = gzip.compress(raw, compresslevel=9, mtime=0)
    path.write_bytes(data)
    return len(data)


def basemap(bbox, maxzoom, out: Path) -> str:
    meta = json.loads(urllib_read(CFG["source"]["protomaps_builds"]))
    latest = max(meta, key=lambda b: b["key"])["key"]
    url = CFG["source"]["protomaps_base"] + latest
    date = f"{latest[:4]}-{latest[4:6]}-{latest[6:8]}"
    log(f"  basemap build {latest} ({date}), zoom 0-{maxzoom}")
    if out.exists():
        out.unlink()
    w, s, e, n = bbox
    cmd = ["pmtiles", "extract", url, str(out), f"--bbox={w},{s},{e},{n}", f"--maxzoom={maxzoom}"]
    res = subprocess.run(cmd, capture_output=True, text=True)
    if res.returncode != 0:
        raise RuntimeError(f"pmtiles extract failed: {res.stderr[-800:]}")
    return date


def urllib_read(url: str) -> str:
    req = urllib.request.Request(url, headers={"User-Agent": "loopback-pipeline/1.0"})
    with urllib.request.urlopen(req, timeout=120) as resp:
        return resp.read().decode("utf-8")


def fmt_mb(n: int) -> str:
    return f"{n / 1e6:.2f} MB"


# ---------------------------------------------------------------- main
def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--region", required=True, choices=sorted(CFG["regions"]))
    ap.add_argument("--skip-basemap", action="store_true", help="do not extract the basemap")
    ap.add_argument("--out-dir", type=Path, default=None, help="write outputs here instead of data/")
    args = ap.parse_args()

    reg = CFG["regions"][args.region]
    bbox = reg["bbox"]
    out_dir = (args.out_dir or DATA).resolve()
    out_dir.mkdir(parents=True, exist_ok=True)
    CACHE.mkdir(parents=True, exist_ok=True)
    t0 = time.time()

    pbf = ensure_pbf()
    osm_date = pbf_date(pbf)
    log(f"region {args.region} bbox {bbox}, OSM data {osm_date}")

    sc = scan_osm(pbf, bbox)
    log(f"  scanned: {sc.kept_ways} highway ways kept, {len(sc.runs)} runs, {len(sc.places)} places ({time.time() - t0:.0f}s)")
    stats: dict = {}
    topo = build_topology(sc, stats)
    log(f"  topology: {stats}")
    if len(topo["ea"]) == 0:
        raise RuntimeError("no edges left after pruning")
    elev = compute_elevation(bbox, topo, CFG["source"]["dem_zoom"])
    log(f"  elevation sampled ({time.time() - t0:.0f}s)")

    N = len(topo["node_osm"])
    E = len(topo["ea"])
    ea, eb = topo["ea"], topo["eb"]
    # Edge flags and classes.
    edges = topo["edges"]
    props = [topo["runs"][e[3]]["props"] for e in edges]
    flags = np.zeros(E, dtype=np.int64)
    names_map = {"": 0}
    names_list = [""]
    name_idx = np.zeros(E, dtype=np.int64)
    cls_arr = np.zeros(E, dtype=np.int64)
    for i, p in enumerate(props):
        cls_arr[i] = p["cls"]
        flags[i] = (
            ((p["stress"] - 1) & 3)
            | ((p["surface"] & 3) << 2)
            | (int(bool(topo["fwd"][i])) << 4)
            | (int(bool(topo["bwd"][i])) << 5)
            | (int(p["assumed"]) << 6)
            | (int(p["bridge"]) << 7)
            | (int(p["tunnel"]) << 8)
            | ((p["cls"] & 15) << 9)
        )
        nm = p["name"]
        if nm not in names_map:
            names_map[nm] = len(names_list)
            names_list.append(nm)
        name_idx[i] = names_map[nm]
    # Names sorted for determinism: rebuild with sorted order, index 0 = "".
    order = [""] + sorted(n for n in names_list if n)
    remap = {n: i for i, n in enumerate(order)}
    name_idx = np.array([remap[names_list[k]] for k in name_idx], dtype=np.int64)
    names_bytes = "\n".join(order).encode("utf-8")

    # Node flags: signals, or a junction of 3+ edges with a tertiary-or-bigger road.
    deg = np.bincount(np.concatenate([ea, eb]), minlength=N)
    big = np.zeros(N, dtype=bool)
    is_big_edge = cls_arr >= CLASS_INDEX["tertiary"]
    is_big_edge &= cls_arr <= CLASS_INDEX["trunk"]
    big[ea[is_big_edge]] = True
    big[eb[is_big_edge]] = True
    signals = set(sc.signals)
    sig = np.array([o in signals for o in topo["node_osm"]], dtype=bool)
    # Bit 0: worth a short wait. Bit 1: that is a mapped traffic signal.
    major = (sig | ((deg >= 3) & big)).astype(np.uint8) | (sig.astype(np.uint8) << 1)

    counts = {"nodes": N, "edges": E}
    arrays = [
        ("nodeLon", "Int32", elev["node_lon"]),
        ("nodeLat", "Int32", elev["node_lat"]),
        ("nodeEle", "Int16", elev["node_dm"]),
        ("nodeMajor", "Uint8", major),
        ("edgeA", "Uint32", ea),
        ("edgeB", "Uint32", eb),
        ("edgeLen", "Float32", elev["len"]),
        ("edgeClimbF", "Uint16", elev["climb_f"]),
        ("edgeClimbB", "Uint16", elev["climb_b"]),
        ("edgeFlags", "Uint16", flags),
        ("edgeName", "Uint32", name_idx),
        ("names", "Uint8", np.frombuffer(names_bytes, dtype=np.uint8)),
        ("geomOff", "Uint32", elev["geom_off"]),
        ("geomX", "Int16", elev["geom_dlon"]),
        ("geomY", "Int16", elev["geom_dlat"]),
        ("eleOff", "Uint32", elev["ele_off"]),
        ("eleD", "Int16", elev["ele_d"]),
    ]
    for name, tp, arr in arrays:
        if tp == "Int16" and arr.size and (arr.min() < -32768 or arr.max() > 32767):
            raise RuntimeError(f"{name} out of Int16 range")
    graph_path = out_dir / "graph.bin.gz"
    graph_bytes = write_graph(graph_path, arrays, counts)

    # Places.
    seen = set()
    places = []
    for name, kind, lon, lat in sorted(sc.places, key=lambda x: (x[0], x[2], x[3], x[1])):
        key = (name, kind, lon, lat)
        if key in seen:
            continue
        seen.add(key)
        places.append({"n": name, "k": kind, "p": [lon, lat]})
    places.sort(key=lambda p: (p["n"], p["p"][0], p["p"][1]))
    places_path = out_dir / "places.json.gz"
    places_bytes = write_json_gz(places_path, places)

    # Debug sidecar: source way per edge, kept in cache/ (never in data/).
    sidecar = [[props[i]["hw"], props[i]["bicycle"], topo["runs"][edges[i][3]]["way"]] for i in range(E)]
    sidecar_path = CACHE / f"{args.region}-edge-sources.json.gz"
    write_json_gz(sidecar_path, sidecar)

    # Basemap.
    basemap_path = out_dir / "basemap.pmtiles"
    basemap_date = None
    basemap_bytes = None
    prev_meta = out_dir / "meta.json"
    if not args.skip_basemap:
        basemap_date = basemap(bbox, reg["basemap_maxzoom"], basemap_path)
        basemap_bytes = basemap_path.stat().st_size
        basemap(CFG["backdrop"]["bbox"], CFG["backdrop"]["maxzoom"], out_dir / "backdrop.pmtiles")
        if basemap_bytes > CFG["limits"]["basemap_budget_mb"] * 1e6:
            log(f"  WARNING: basemap {fmt_mb(basemap_bytes)} is over the {CFG['limits']['basemap_budget_mb']} MB budget")
    elif prev_meta.exists():
        old = json.loads(prev_meta.read_text(encoding="utf-8"))
        if old.get("region") == args.region:
            basemap_date = old.get("basemapDate")
            if basemap_path.exists():
                basemap_bytes = basemap_path.stat().st_size

    meta = {
        "region": args.region,
        "bbox": bbox,
        "osmDate": osm_date,
        "basemapDate": basemap_date,
        "formatVersion": FORMAT_VERSION,
        "counts": {
            "nodes": N,
            "edges": E,
            "places": len(places),
            "droppedWays": dict(sorted(sc.drops.items())),
            "degenerateEdges": stats["degenerate_edges"],
            "noDirectionEdges": stats["no_direction_edges"],
            "weakRemoved": {"nodes": stats["weak_removed_nodes"], "edges": stats["weak_removed_edges"]},
            "sccRemoved": {"nodes": stats["scc_removed_nodes"], "edges": stats["scc_removed_edges"]},
        },
        "bytes": {
            "graph": graph_bytes,
            "places": places_bytes,
            "basemap": basemap_bytes,
        },
    }
    (out_dir / "meta.json").write_text(json.dumps(meta, indent=2, sort_keys=True) + "\n", encoding="utf-8")

    log("")
    log(f"nodes {N}, edges {E}, places {len(places)}")
    log(f"dropped ways by reason: {dict(sorted(sc.drops.items()))}")
    log(f"degenerate edges {stats['degenerate_edges']}, no legal direction {stats['no_direction_edges']}")
    log(f"weak components {stats['weak_components']}: removed {stats['weak_removed_nodes']} nodes, {stats['weak_removed_edges']} edges outside the largest")
    log(f"strong components {stats['scc_components']}: removed {stats['scc_removed_nodes']} nodes, {stats['scc_removed_edges']} edges not in the largest SCC")
    log(f"graph.bin.gz {fmt_mb(graph_bytes)} ({graph_bytes} bytes), places.json.gz {fmt_mb(places_bytes)}")
    if basemap_bytes is not None:
        log(f"basemap.pmtiles {fmt_mb(basemap_bytes)}")
    log(f"output: {out_dir}  (elapsed {time.time() - t0:.0f}s)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
