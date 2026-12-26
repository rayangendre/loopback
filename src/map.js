// Map: MapLibre GL JS over a Protomaps PMTiles basemap, tinted to the paper palette.
// Route lines, numbered pins and the elevation cursor are drawn here. No routing logic.
import * as maplibregl from "../vendor/maplibre/maplibre-gl.mjs";
import * as basemaps from "../vendor/basemaps/basemaps.mjs";
import { REGION_BBOX } from "../config.js";

let ACCENT = "#cc3d1b";
let CASING = "#ffffff";
let OTHER_ROUTE = "#9aa1ab";
/** Route colours for the current theme. The accent is the chosen route; the others are grey. */
function applyPalette(dark) {
  ACCENT = dark ? "#ff6a3c" : "#cc3d1b";
  CASING = dark ? "#15171b" : "#ffffff";
  OTHER_ROUTE = dark ? "#6b717c" : "#9aa1ab";
}
const ATTRIBUTION =
  '<a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">© OpenStreetMap</a> contributors, ' +
  '<a href="https://protomaps.com" target="_blank" rel="noopener">Protomaps</a>';

// Neutral tints for the Protomaps flavor: light grey land, soft green parks, pale blue water, white roads.
// Keys not listed keep the named flavor's colours.
const LIGHT_TINT = {
  background: "#f1f2f4", earth: "#eceef1", water: "#cde1f0",
  park_a: "#dcebd6", park_b: "#dcebd6", wood_a: "#d3e6cf", wood_b: "#d3e6cf",
  scrub_a: "#e2ebdc", scrub_b: "#e2ebdc", zoo: "#dcebd6", beach: "#f3f0e8",
  buildings: "#e3e5e9", industrial: "#e6e8ec", hospital: "#eceef1", school: "#eceef1", pedestrian: "#f5f6f7",
  other: "#ffffff", minor_service: "#ffffff", minor_a: "#ffffff", minor_b: "#ffffff", link: "#ffffff",
  major: "#ffffff", highway: "#ffffff",
  bridges_other: "#ffffff", bridges_minor: "#ffffff", bridges_link: "#ffffff", bridges_major: "#ffffff", bridges_highway: "#ffffff",
  roads_label_minor: "#636a75", roads_label_minor_halo: "#f1f2f4",
  roads_label_major: "#40464f", roads_label_major_halo: "#f1f2f4",
  city_label: "#16181d", city_label_halo: "#f1f2f4",
  subplace_label: "#4a505a", subplace_label_halo: "#f1f2f4",
  landcover: { grassland: "rgba(220,235,214,1)", barren: "rgba(236,237,239,1)", urban_area: "rgba(234,236,240,1)",
    farmland: "rgba(222,236,216,1)", glacier: "rgba(255,255,255,1)", scrub: "rgba(226,235,220,1)", forest: "rgba(206,228,202,1)" },
};

const DARK_TINT = {
  background: "#1b1d22", earth: "#1e2126", water: "#1f2f3d",
  park_a: "#213126", park_b: "#213126", wood_a: "#243428", wood_b: "#243428",
  scrub_a: "#22291f", scrub_b: "#22291f", zoo: "#213126", beach: "#2a2a26",
  buildings: "#262a30", industrial: "#24272d", hospital: "#1e2126", school: "#1e2126", pedestrian: "#23262c",
  other: "#2c3037", minor_service: "#2c3037", minor_a: "#2c3037", minor_b: "#2c3037", link: "#2c3037",
  major: "#363a42", highway: "#3d424b",
  bridges_other: "#2c3037", bridges_minor: "#2c3037", bridges_link: "#2c3037", bridges_major: "#363a42", bridges_highway: "#3d424b",
  roads_label_minor: "#9aa1ac", roads_label_minor_halo: "#1b1d22",
  roads_label_major: "#c9ced6", roads_label_major_halo: "#1b1d22",
  city_label: "#e2e5ea", city_label_halo: "#1b1d22",
  subplace_label: "#9aa1ac", subplace_label_halo: "#1b1d22",
  landcover: { grassland: "rgba(33,49,38,1)", barren: "rgba(36,38,44,1)", urban_area: "rgba(38,42,48,1)",
    farmland: "rgba(33,48,37,1)", glacier: "rgba(40,44,50,1)", scrub: "rgba(34,41,31,1)", forest: "rgba(36,52,40,1)" },
};

/** @param {string} path @returns {string} absolute URL. Built with the base, never with new URL(template). */
/** Centre of the region box, so the first view is never tied to one area. */
function regionCenter() {
  const [w, s, e, n] = REGION_BBOX;
  return [(w + e) / 2, (s + n) / 2];
}

function abs(path) {
  return new URL(path, document.baseURI).href;
}

/** A Blob holding the whole basemap, read by byte range like a remote file. */
class BlobSource {
  /** @param {Blob} blob @param {string} key */
  constructor(blob, key) {
    this.blob = blob;
    this.key = key;
  }
  getKey() {
    return this.key;
  }
  async getBytes(offset, length) {
    const data = await this.blob.slice(offset, offset + length).arrayBuffer();
    return { data };
  }
}

/** The backdrop: a small California map, loaded once in full, so there is always something under the detailed tiles. */
class WholeFileSource {
  /** @param {string} url @param {string} key */
  constructor(url, key) {
    this.url = url;
    this.key = key;
    this.blob = null;
  }
  getKey() {
    return this.key;
  }
  async getBytes(offset, length) {
    if (!this.blob) {
      this.blob = fetch(this.url).then((r) => {
        if (!r.ok) throw new Error("Backdrop map did not load: " + r.status);
        return r.blob();
      });
      // A failed download is tried again on the next request.
      this.blob.catch(() => { this.blob = null; });
    }
    const data = await (await this.blob).slice(offset, offset + length).arrayBuffer();
    return { data };
  }
}

/** Heights for 3D and hill shading: read from the saved copy when there is one, otherwise by byte range. */
class TerrainSource {
  /** @param {string} url */
  constructor(url) {
    this.url = url;
    this.net = new (/** @type {any} */ (window).pmtiles.FetchSource)(url);
    this.saved = null;
  }
  getKey() {
    return "terrain";
  }
  async getBytes(offset, length, signal, etag) {
    if (!this.saved) this.saved = savedTerrain(this.url).catch(() => null);
    const blob = await this.saved;
    if (blob) return { data: await blob.slice(offset, offset + length).arrayBuffer() };
    return this.net.getBytes(offset, length, signal, etag);
  }
}
const TERRAIN_CACHE = "loopback-basemap";
async function savedTerrain(url) {
  if (typeof caches === "undefined") return null;
  const hit = await (await caches.open(TERRAIN_CACHE)).match(url);
  return hit ? hit.blob() : null;
}
/** Keep a copy of the terrain on the device, next to the saved map. */
export async function saveTerrain() {
  const url = abs("data/terrain.pmtiles");
  const res = await fetch(url);
  if (!res.ok) throw new Error("Terrain download failed (" + res.status + ").");
  await (await caches.open(TERRAIN_CACHE)).put(url, res);
}
export async function deleteTerrain() {
  if (typeof caches !== "undefined") await (await caches.open(TERRAIN_CACHE)).delete(abs("data/terrain.pmtiles"));
}
const EXAGGERATION = 1.4;
const PITCH_3D = 58;

/** The 3D button, in the same group style as the zoom buttons. */
class ThreeDControl {
  constructor(onToggle) {
    this.onToggle = onToggle;
  }
  onAdd() {
    this.box = document.createElement("div");
    this.box.className = "maplibregl-ctrl maplibregl-ctrl-group";
    this.btn = document.createElement("button");
    this.btn.type = "button";
    this.btn.className = "btn-3d";
    this.btn.textContent = "3D";
    this.btn.setAttribute("aria-label", "3D map");
    this.btn.setAttribute("aria-pressed", "false");
    this.btn.addEventListener("click", () => this.onToggle());
    this.box.append(this.btn);
    return this.box;
  }
  onRemove() {
    this.box.remove();
  }
  set(on) {
    this.btn.setAttribute("aria-pressed", String(on));
  }
}

/** Area the backdrop covers. The map stops here, so it never shows blank space. Same box as pipeline/config. */
const BACKDROP_BBOX = [-125, 32, -113, 42.5];

/** Plain land, water, main roads and town names, drawn under the detailed map. */
function backdropLayers(flavor) {
  return basemaps.layers("backdrop", flavor, { lang: "en" })
    .filter((l) => l.type !== "background")
    .filter((l) => (l.type === "symbol" ? l.id.startsWith("places_") : !/building|minor|link|other|tunnel|bridge|casing|pier|runway|taxiway/.test(l.id)))
    .map((l) => Object.assign({}, l, { id: "backdrop-" + l.id }));
}

let protocolReady = false;
let protocol = null;

function ensureProtocol() {
  if (protocolReady) return protocol;
  const lib = /** @type {any} */ (window).pmtiles;
  if (!lib) throw new Error("PMTiles script did not load");
  protocol = new lib.Protocol();
  protocol.add(new lib.PMTiles(new WholeFileSource(abs("data/backdrop.pmtiles"), "backdrop")));
  protocol.add(new lib.PMTiles(new TerrainSource(abs("data/terrain.pmtiles"))));
  maplibregl.addProtocol("pmtiles", protocol.tile);
  protocolReady = true;
  return protocol;
}

/**
 * @param {boolean} dark
 * @param {string} source  a pmtiles:// URL for the vector source
 */
function buildStyle(dark, source) {
  const base = dark ? basemaps.namedFlavor("dark") : basemaps.namedFlavor("light");
  const flavor = Object.assign({}, base, dark ? DARK_TINT : LIGHT_TINT);
  const detail = basemaps.layers("protomaps", flavor, { lang: "en" });
  const over = detail.filter((l) => l.type !== "background");
  // Shade the hills above the land and parks, below the roads and names.
  const at = Math.max(0, over.findIndex((l) => l.id.startsWith("roads_")));
  over.splice(at, 0, { id: "hills", type: "hillshade", source: "hills", paint: {
    "hillshade-exaggeration": dark ? 0.45 : 0.32,
    "hillshade-shadow-color": dark ? "#05090a" : "#51655c",
    "hillshade-highlight-color": dark ? "#33484a" : "#ffffff",
    "hillshade-accent-color": dark ? "#0b1416" : "#7d9186",
  } });
  const heights = () => ({ type: "raster-dem", url: "pmtiles://terrain", tileSize: 256, encoding: "terrarium" });
  return {
    version: 8,
    glyphs: abs("vendor/fonts/") + "{fontstack}/{range}.pbf",
    sprite: abs("vendor/sprites/v4/" + (dark ? "dark" : "light")),
    sources: {
      terrain: heights(),
      hills: heights(),
      backdrop: { type: "vector", url: "pmtiles://backdrop" },
      protomaps: { type: "vector", url: source, attribution: ATTRIBUTION },
    },
    layers: [...detail.filter((l) => l.type === "background"), ...backdropLayers(flavor), ...over],
  };
}

/** @param {{coords:number[][]}} route */
function lineOf(route) {
  return { type: "Feature", properties: { id: route.id, active: false }, geometry: { type: "LineString", coordinates: route.coords.map((c) => [c[0], c[1]]) } };
}

/**
 * @param {HTMLElement} container
 * @param {{dark?: boolean, blob?: Blob|null, onTap?: (lonlat:[number,number], point:{x:number,y:number}) => void,
 *   onMarkerMoved?: (index:number, lonlat:[number,number]) => void}} [opts]
 */
export function createMap(container, opts = {}) {
  ensureProtocol();
  const onTap = opts.onTap || (() => {});
  const onMarkerMoved = opts.onMarkerMoved || (() => {});
  applyPalette(!!opts.dark);
  const state = { dark: !!opts.dark, routes: [], activeId: null, points: [], cursor: null, source: opts.blob ? "saved-basemap" : abs("data/basemap.pmtiles") };
  let localPm = null;
  if (opts.blob) {
    localPm = new window.pmtiles.PMTiles(new BlobSource(opts.blob, "saved-basemap"));
    protocol.add(localPm);
  }
  let markers = [];
  let cursorMarker = null;

  const sourceUrl = () => "pmtiles://" + state.source;

  const map = new maplibregl.Map({
    container,
    style: buildStyle(state.dark, sourceUrl()),
    center: regionCenter(),
    zoom: 8,
    minZoom: 5,
    maxZoom: 16,
    maxBounds: [[BACKDROP_BBOX[0], BACKDROP_BBOX[1]], [BACKDROP_BBOX[2], BACKDROP_BBOX[3]]],
    // Three pixels per point costs a phone more than twice the drawing of two, and looks the same on a map.
    pixelRatio: Math.min(window.devicePixelRatio || 1, 2),
    maxPitch: 70,
    dragRotate: false,
    touchPitch: false,
    pitchWithRotate: true,
    // Attribution is added below at top-left, so the bottom sheet can never cover it.
    attributionControl: false,
  });
  // North stays up: there is no compass to straighten a map turned by a pinch.
  map.touchZoomRotate.disableRotation();
  map.keyboard.disableRotation();
  let three = false;
  let flight = null;
  const calm = () => !!(window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches);
  /** Turn the terrain on or off. In 3D the map may be turned and tilted; leaving 3D puts north back up. */
  function set3D(on, move = true) {
    three = on;
    button3D.set(on);
    map.setTerrain(on ? { source: "terrain", exaggeration: EXAGGERATION } : null);
    for (const [handler, yes, no] of [[map.dragRotate, "enable", "disable"], [map.touchPitch, "enable", "disable"],
      [map.touchZoomRotate, "enableRotation", "disableRotation"], [map.keyboard, "enableRotation", "disableRotation"]]) handler[on ? yes : no]();
    if (move) map.easeTo({ pitch: on ? PITCH_3D : 0, bearing: on ? map.getBearing() : 0, duration: calm() ? 0 : 700 });
  }
  const button3D = new ThreeDControl(() => { if (!flight) { set3D(!three); if (opts.on3D) opts.on3D(three); } });
  map.addControl(new maplibregl.NavigationControl({ showCompass: false }), "top-right");
  map.addControl(button3D, "top-right");
  map.addControl(new maplibregl.AttributionControl({ compact: false }), "top-left");

  map.on("click", (e) => onTap([e.lngLat.lng, e.lngLat.lat], { x: e.point.x, y: e.point.y }));

  // A new style (theme change or a local basemap) drops our layers, so add them back here.
  map.on("style.load", () => {
    if (three) map.setTerrain({ source: "terrain", exaggeration: EXAGGERATION });
    if (!map.getSource("routes")) {
      map.addSource("routes", { type: "geojson", data: { type: "FeatureCollection", features: [] } });
      map.addLayer({ id: "routes-other", type: "line", source: "routes", filter: ["!", ["get", "active"]],
        layout: { "line-join": "round", "line-cap": "round" },
        paint: { "line-color": OTHER_ROUTE, "line-width": 4, "line-opacity": 0.85 } });
      map.addLayer({ id: "routes-casing", type: "line", source: "routes", filter: ["get", "active"],
        layout: { "line-join": "round", "line-cap": "round" },
        paint: { "line-color": CASING, "line-width": 9 } });
      map.addLayer({ id: "routes-active", type: "line", source: "routes", filter: ["get", "active"],
        layout: { "line-join": "round", "line-cap": "round" },
        paint: { "line-color": ACCENT, "line-width": 5 } });
    }
    drawRoutes();
  });

  function drawRoutes() {
    const src = map.getSource("routes");
    if (!src) return;
    const features = state.routes.map((r) => {
      const f = lineOf(r);
      f.properties.active = r.id === state.activeId;
      return f;
    });
    // Draw the active route last so it sits on top.
    features.sort((a, b) => Number(a.properties.active) - Number(b.properties.active));
    src.setData({ type: "FeatureCollection", features });
  }

  function drawPoints() {
    markers.forEach((m) => m.remove());
    markers = state.points.map((p, i) => {
      const el = document.createElement("div");
      el.className = "pin " + p.role;
      el.textContent = p.label;
      el.setAttribute("aria-hidden", "true");
      const marker = new maplibregl.Marker({ element: el, draggable: true })
        .setLngLat([p.lon, p.lat])
        .addTo(map);
      marker.on("dragend", () => {
        const ll = marker.getLngLat();
        onMarkerMoved(i, [ll.lng, ll.lat]);
      });
      return marker;
    });
  }

  function drawCursor() {
    if (!state.cursor) {
      if (cursorMarker) cursorMarker.remove();
      cursorMarker = null;
      return;
    }
    if (!cursorMarker) {
      const el = document.createElement("div");
      el.className = "cursor-dot";
      el.setAttribute("aria-hidden", "true");
      cursorMarker = new maplibregl.Marker({ element: el }).setLngLat(state.cursor).addTo(map);
    } else {
      cursorMarker.setLngLat(state.cursor);
    }
  }

  /** centerOn and reveal leave their padding on the map, and fitBounds adds to it. Too much and it gives up. */
  const clearPadding = () => map.setPadding({ top: 0, right: 0, bottom: 0, left: 0 });

  return {
    map,
    /** @param {object[]} routes @param {string|null} activeId */
    setRoutes(routes, activeId) {
      state.routes = routes || [];
      state.activeId = activeId || null;
      drawRoutes();
    },
    /** @param {{lon:number,lat:number,role:string,label:string}[]} points */
    setPoints(points) {
      state.points = points || [];
      drawPoints();
    },
    /** @param {[number,number]|null} lonlat */
    setCursor(lonlat) {
      state.cursor = lonlat || null;
      drawCursor();
    },
    /**
     * Fit the view to a route, keeping the sheet's area clear.
     * @param {{coords:number[][]}} route
     * @param {{top?:number,right?:number,bottom?:number,left?:number}} [pad]
     */
    fit(route, pad = {}) {
      let w = Infinity, s = Infinity, e = -Infinity, n = -Infinity;
      for (const c of route.coords) {
        if (c[0] < w) w = c[0];
        if (c[0] > e) e = c[0];
        if (c[1] < s) s = c[1];
        if (c[1] > n) n = c[1];
      }
      const reduce = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      clearPadding();
      if (three) {
        // Tilted, the box needs a little more room, and its middle must sit in the middle of the uncovered map.
        const room = { top: pad.top ?? 40, right: pad.right ?? 30, bottom: pad.bottom ?? 40, left: pad.left ?? 30 };
        const cam = map.cameraForBounds([[w, s], [e, n]], { padding: room, maxZoom: 15 });
        if (cam) map.easeTo({ center: [(w + e) / 2, (s + n) / 2], zoom: cam.zoom - 0.15, pitch: PITCH_3D, bearing: map.getBearing(), padding: room, duration: reduce ? 0 : 700 });
        return;
      }
      map.fitBounds([[w, s], [e, n]], {
        padding: { top: pad.top ?? 40, right: pad.right ?? 30, bottom: pad.bottom ?? 40, left: pad.left ?? 30 },
        pitch: 0,
        bearing: 0,
        maxZoom: 15,
        duration: reduce ? 0 : 500,
      });
    },
    /** @param {[number,number]} lonlat @param {number} [zoom] */
    /** Centre a point in the visible area. pad keeps it clear of the bottom sheet. */
    centerOn(lonlat, zoom = 14, pad = null) {
      map.jumpTo({ center: lonlat, zoom: Math.max(map.getZoom(), zoom), padding: pad || {} });
    },
    /** Pan only if the point sits under the sheet (pad.bottom) or at the edge. */
    reveal(lonlat, pad = null) {
      const p = map.project(lonlat);
      const h = map.getContainer().clientHeight;
      const covered = h - ((pad && pad.bottom) || 0);
      if (p.y > 24 && p.y < covered - 30) return;
      const reduce = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      map.easeTo({ center: lonlat, padding: pad || {}, duration: reduce ? 0 : 400 });
    },
    set3D,
    is3D: () => three,
    /**
     * Ride along a route from above, in 3D. onStep gets the point index; onEnd runs once, however it ends.
     * @returns {() => void} stop
     */
    fly(route, { onStep = () => {}, onEnd = () => {} } = {}) {
      if (flight) flight();
      const was3D = three;
      const { coords, cum } = route;
      const total = cum[cum.length - 1];
      const at = (d) => {
        const x = Math.max(0, Math.min(total, d));
        let lo = 0, hi = cum.length - 1;
        while (lo < hi) { const mid = (lo + hi) >> 1; if (cum[mid] < x) lo = mid + 1; else hi = mid; }
        const i = Math.max(1, lo), seg = cum[i] - cum[i - 1], t = seg > 0 ? (x - cum[i - 1]) / seg : 0;
        return { i, ll: [coords[i - 1][0] + t * (coords[i][0] - coords[i - 1][0]), coords[i - 1][1] + t * (coords[i][1] - coords[i - 1][1])] };
      };
      // The camera follows a smoothed line, so tight corners do not swing it about.
      const smooth = (d) => { let x = 0, y = 0; for (let k = -3; k <= 3; k++) { const p = at(d + k * 120).ll; x += p[0]; y += p[1]; } return [x / 7, y / 7]; };
      const heading = (a, b) => Math.atan2((b[0] - a[0]) * Math.cos((a[1] * Math.PI) / 180), b[1] - a[1]) * 180 / Math.PI;
      const secs = Math.max(20, Math.min(100, (total / 1609) * 2.4));
      let raf = 0, begun = 0, last = 0, done = false;
      let bearing = heading(smooth(0), smooth(900));
      const finish = () => {
        if (done) return;
        done = true;
        cancelAnimationFrame(raf);
        flight = null;
        if (!was3D) set3D(false, false);
        map.jumpTo({ pitch: was3D ? PITCH_3D : 0, bearing: 0 });
        onEnd();
      };
      flight = finish;
      set3D(true, false);
      clearPadding();
      const frame = (now) => {
        if (done) return;
        if (!begun) begun = last = now;
        const dt = Math.min(0.1, (now - last) / 1000);
        last = now;
        const d = ((now - begun) / 1000 / secs) * total;
        const here = smooth(d);
        const turn = ((heading(here, smooth(d + 900)) - bearing + 540) % 360) - 180;
        if (total - d > 200) bearing += turn * Math.min(1, dt * 1.2);
        const p = at(d);
        onStep(p.i, p.ll);
        map.jumpTo({ center: here, zoom: 13.6, pitch: 62, bearing });
        if (d >= total) { finish(); return; }
        raf = requestAnimationFrame(frame);
      };
      map.jumpTo({ center: smooth(0), zoom: 13.6, pitch: 62, bearing });
      raf = requestAnimationFrame(frame);
      return finish;
    },
    /** Screen position of a point, relative to the map container. */
    project(lonlat) {
      const p = map.project(lonlat);
      return { x: p.x, y: p.y };
    },
    /** Fit the whole region box. */
    fitRegion(bbox, pad = {}) {
      const [w, s, e, n] = bbox;
      clearPadding();
      map.fitBounds([[w, s], [e, n]], { animate: false, padding: pad });
    },
    /** Switch light and dark. The style is rebuilt; routes and pins are redrawn after it loads. */
    setDark(dark) {
      applyPalette(dark);
      if (dark === state.dark) return;
      state.dark = dark;
      map.setStyle(buildStyle(state.dark, sourceUrl()), { diff: false });
    },
    /**
     * Use a saved basemap Blob (read by byte range), or the network file when null.
     * @param {Blob|null} blob
     */
    setBasemapBlob(blob) {
      const lib = /** @type {any} */ (window).pmtiles;
      if (blob) {
        const key = "saved-basemap";
        localPm = new lib.PMTiles(new BlobSource(blob, key));
        protocol.add(localPm);
        state.source = key;
      } else {
        state.source = abs("data/basemap.pmtiles");
      }
      map.setStyle(buildStyle(state.dark, sourceUrl()), { diff: false });
    },
  };
}
