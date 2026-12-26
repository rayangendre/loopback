# Data license

`data/graph.bin.gz` and `data/places.json.gz` are derived from OpenStreetMap and are available under the [Open Database License 1.0](https://opendatacommons.org/licenses/odbl/1-0/).

- Source: © OpenStreetMap contributors, https://www.openstreetmap.org/copyright
- Extract: Geofabrik `norcal-latest.osm.pbf`. The date is `osmDate` in `data/meta.json`.
- Method: `pipeline/build.py`. Anyone can rebuild the files with `pipeline/README.md`.

`data/basemap.pmtiles` and `data/backdrop.pmtiles` are each a Produced Work cut from a Protomaps daily build. Credit OpenStreetMap and Protomaps.

`data/terrain.pmtiles` (3D and hill shading) is made from the Mapzen terrain tiles hosted by AWS Open Data, the same source as the graph's elevation. Credits as below.

Elevation in the graph: United States 3DEP (formerly NED) and global GMTED2010 and SRTM terrain data courtesy of the U.S. Geological Survey.
