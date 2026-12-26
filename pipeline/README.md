# Data pipeline

Builds the files the app loads: `data/graph.bin.gz`, `data/places.json.gz`, `data/meta.json` and `data/basemap.pmtiles`.

## Setup

    python3 -m venv pipeline/.venv
    pipeline/.venv/bin/pip install osmium numpy pillow pytest
    brew install pmtiles          # CLI used for the basemap extract

## Run

    pipeline/.venv/bin/python pipeline/build.py --region dev           # Walnut Creek, Mt. Diablo, Oakland hills
    pipeline/.venv/bin/python pipeline/build.py --region full         # whole Bay Area
    pipeline/.venv/bin/python pipeline/build.py --region dev --skip-basemap
    pipeline/.venv/bin/python pipeline/build.py --region full --out-dir /some/other/dir

The first run downloads the Geofabrik extract (about 660 MB) into `pipeline/cache/`. Terrain tiles go to `pipeline/cache/terrarium/`. Nothing in `cache/` is committed.

## What it does

- **Sources:** OpenStreetMap (Geofabrik `norcal-latest.osm.pbf`), AWS Terrain Tiles (Terrarium, zoom 13), and the latest Protomaps daily build for the basemap.
- **Ways:** keeps bike-legal highways, clipped to the box. Drops and counts motorways, `bicycle=no`, access-restricted, driveways, parking aisles, golf cart paths, steps, and paths or footways without a bike tag.
- **Direction:** `oneway`, `oneway:bicycle`, `oneway=-1`, roundabouts, and contraflow bike lanes.
- **Connectivity:** keeps the largest weakly connected piece, then the largest strongly connected piece, so every node can be reached and left. The removal counts are printed and stored in `meta.json`.
- **Elevation:** bilinear samples about every 30 m. Bridges and tunnels are interpolated between their ends. Other edges are smoothed over about 100 m with end nodes fixed. Climbs use a 3 m hysteresis.
- **Rules:** `config.toml` holds the access rules, the stress table, default speeds, surface classes and region boxes.
- **Determinism:** everything is sorted, and gzip uses `mtime=0`, so two runs on the same input give identical bytes.

## Debug sidecar

`pipeline/cache/<region>-edge-sources.json.gz` lists, for each edge, its source highway, `bicycle` tag and OSM way id. The tests read it. It is never written to `data/`.

## Tests

    pipeline/.venv/bin/python -m pytest tests/pipeline

These run on the dev output: no motorway or `bicycle=no` edge, Mt. Diablo summit within 150 ft, and two builds byte-identical.

## Known limits

- The Terrarium sea floor goes down to about -24,000 m. Elevations below sea level are clamped to 0 m.
- Turn restrictions are not modelled.
- Ways crossing the box edge are cut there, which leaves dead ends at the boundary.
