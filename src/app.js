// App: state, the routing worker, store wiring and the glue between map and panel.
// Runs only after the gate unlocks (gate.js imports this file).
import { DATA_DIR } from "../config.js";
import * as store from "./store.js";
import { createMap } from "./map.js";
import { createPanel } from "./panel.js";
import { saveTerrain, deleteTerrain } from "./map.js";
import { sunset } from "./sun.js";
import { shareOrDownload } from "./export.js";

const M_PER_MI = 1609.344;
const SNAP_LIMIT_M = 400;
const NEAR_LIMIT_M = 5000;
const AUTO_DELAY_MS = 350;
const MAX_HISTORY = 50;
const $ = (id) => document.getElementById(id);
const dataUrl = (name) => new URL(DATA_DIR + name, document.baseURI).href;

const settings0 = store.getSettings();
const state = {
  view: "form",
  shape: "loop",
  bike: settings0.bike,
  traffic: settings0.traffic,
  hills: settings0.hills,
  target: { kind: "distance", value: "25" },
  start: null,
  end: null,
  vias: [],
  history: [],
  placeResults: [],
  placeMsg: "",
  routes: [],
  routeFindId: 0,
  resultsBackup: null,
  detailFrom: "results",
  activeId: null,
  detailId: null,
  finding: false,
  loading: true,
  findId: 0,
  findMsg: "",
  resultsNote: "",
  lastReq: null,
  summaryText: "",
  settings: { units: settings0.units, flatMph: settings0.flatMph },
  starts: [],
  savedRides: [],
  dataDate: "",
  basemapBytes: 0,
  offline: null,
  settingsReturn: "form",
};

let worker = null;
let nextId = 1;
const pending = new Map();
let autoTimer = 0;
let map = null;
let panel = null;

/* ---------- helpers ---------- */

function toast(msg, ms) {
  if (panel) panel.toast(msg, ms);
}

function num(text) {
  const v = Number(String(text).replace(",", ".").trim());
  return Number.isFinite(v) && v > 0 ? v : null;
}

function lonLatOf(p) {
  return [p.lon, p.lat];
}

/** Map padding for the area the bottom sheet covers on a phone. Desktop has no cover. */
function coverPad() {
  if (window.matchMedia("(min-width: 900px)").matches) {
    // Clear of the side panel, and of the elevation strip when it is open.
    const strip = $("elev");
    return { top: 48, right: 72, bottom: strip.hidden ? 40 : strip.offsetHeight + 40, left: 412 + 40 };
  }
  const sheet = $("sheet");
  const covered = Math.min(sheet.offsetHeight, window.innerHeight * 0.72);
  return { top: 40, right: 20, left: 20, bottom: covered + 16 };
}

function pushHistory() {
  state.history.push(JSON.stringify({ start: state.start, end: state.end, vias: state.vias }));
  if (state.history.length > MAX_HISTORY) state.history.shift();
}

/** Points in the order markers are drawn. Each one knows where it lives in state. */
function mapPoints() {
  const out = [];
  if (state.start) out.push({ ref: { role: "start" }, lon: state.start.lon, lat: state.start.lat, role: "start", label: "S" });
  state.vias.forEach((p, i) => out.push({ ref: { role: "via", index: i }, lon: p.lon, lat: p.lat, role: "via", label: String(i + 1) }));
  if (state.end && state.shape !== "loop") out.push({ ref: { role: "end" }, lon: state.end.lon, lat: state.end.lat, role: "end", label: "E" });
  return out;
}

function refresh() {
  if (!panel) return;
  panel.render(state);
  if (!map) return;
  map.setPoints(mapPoints());
  map.setRoutes(state.routes, state.activeId);
}

function activeRoute() {
  return state.routes.find((r) => r.id === state.activeId) || null;
}

/* ---------- worker ---------- */

/** Resolves once the road data is loaded. Taps made before that wait here instead of being dropped. */
let readyResolve;
const ready = new Promise((resolve) => { readyResolve = resolve; });
async function whenReady() {
  if (!state.loading) return;
  toast("Loading the roads. This will finish on its own.", 6000);
  await ready;
  const note = $("toast");
  if (note.textContent.startsWith("Loading the roads")) note.hidden = true;
}

function ask(msg) {
  return new Promise((resolve, reject) => {
    const id = nextId++;
    pending.set(id, { resolve, reject });
    worker.postMessage(Object.assign({}, msg, { id }));
  });
}

function onWorker(msg) {
  if (!msg || typeof msg !== "object") return;
  if (msg.type === "ready") {
    state.loading = false;
    readyResolve();
    state.findMsg = "";
    refresh();
    return;
  }
  if (msg.type === "snapped" || msg.type === "places" || msg.type === "near" || msg.type === "reversed") {
    const p = pending.get(msg.id);
    if (p) { pending.delete(msg.id); p.resolve(msg); }
    return;
  }
  if (msg.type === "route") {
    if (msg.id !== state.findId) return;
    if (state.routeFindId !== msg.id) {
      state.routeFindId = msg.id;
      state.routes = [];
    }
    state.routes.push(msg.route);
    if (!state.activeId) state.activeId = msg.route.id;
    if (state.view === "form" && !state.lastReq.auto) state.view = "results";
    refresh();
    return;
  }
  if (msg.type === "done") {
    if (msg.id !== state.findId) return;
    state.finding = false;
    state.routeFindId = msg.id;
    if (!state.routes.length) {
      state.resultsNote = msg.message || "No rides found. Try a longer target, another start, or looser choices.";
      state.findMsg = "";
      if (!state.lastReq.auto) state.view = "results";
      refresh();
      return;
    }
    state.resultsNote = msg.message || "";
    state.findMsg = state.routes.length + (state.routes.length === 1 ? " ride found." : " rides found.");
    if (!state.routes.some((r) => r.id === state.activeId)) state.activeId = state.routes[0].id;
    if (!state.lastReq.auto) {
      state.view = "results";
      const route = activeRoute();
      if (route) map.fit(route, coverPad());
    }
    refresh();
    return;
  }
  if (msg.type === "error") {
    if (msg.id != null && pending.has(msg.id)) {
      const p = pending.get(msg.id);
      pending.delete(msg.id);
      p.reject(new Error(msg.message || "Engine error"));
      return;
    }
    if (msg.id == null || msg.id === state.findId) {
      state.finding = false;
      state.findMsg = "";
    }
    toast("Routing error: " + (msg.message || "unknown"), 5000);
    refresh();
  }
}

function startWorker() {
  worker = new Worker(new URL("../engine/worker.js", import.meta.url), { type: "module" });
  worker.onmessage = (ev) => onWorker(ev.data);
  worker.onerror = () => {
    state.loading = false;
    state.finding = false;
    state.findMsg = "The routing engine failed to start. Reload the page.";
    refresh();
  };
  worker.postMessage({ type: "load", graphUrl: dataUrl("graph.bin.gz"), placesUrl: dataUrl("places.json.gz") });
}

/* ---------- points ---------- */

/** Name a snapped point after the nearest known place, or leave it unnamed when none is close. */
async function nearLabel(point) {
  try {
    const r = await ask({ type: "near", point });
    return r.name && r.distM != null && r.distM <= NEAR_LIMIT_M ? "Near " + r.name : "";
  } catch (e) {
    return "";
  }
}

/**
 * Snap a spot to the road and put it in a role.
 * @param {{role:string, index?:number}} ref
 * @param {[number, number]} lonlat
 * @param {{label?:string}} [opts] a name to show; when absent the nearest place is looked up
 */
let pointJob = Promise.resolve();
function setPoint(ref, lonlat, opts = {}) {
  pointJob = placePoint(ref, lonlat, opts);
  return pointJob;
}

async function placePoint(ref, lonlat, opts) {
  await whenReady();
  if (ref.role === "via" && (ref.index === undefined || ref.index < 0) && state.vias.length >= 5) {
    toast("Up to 5 pass-through points.");
    return;
  }
  let res;
  try {
    res = await ask({ type: "snap", point: lonlat, bike: state.bike });
  } catch (e) {
    toast("Could not use that spot.");
    return;
  }
  if (!res || !res.point || !(res.distM <= SNAP_LIMIT_M)) {
    toast("No road within " + SNAP_LIMIT_M + " m. Tap closer to a road.");
    return;
  }
  const label = opts.label !== undefined ? opts.label : await nearLabel(res.point);
  const p = { lon: res.point[0], lat: res.point[1], label };
  pushHistory();
  if (ref.role === "start") state.start = p;
  else if (ref.role === "end") state.end = p;
  else if (typeof ref.index === "number" && ref.index >= 0 && ref.index < state.vias.length) state.vias[ref.index] = p;
  else state.vias.push(p);
  refresh();
  if (map) map.reveal([p.lon, p.lat], coverPad());
  scheduleAuto();
}

function scheduleAuto() {
  clearTimeout(autoTimer);
  if (!state.lastReq) return;
  autoTimer = setTimeout(() => {
    const req = buildReq(true);
    if (typeof req === "string") {
      state.resultsNote = req;
      refresh();
      return;
    }
    runFind(req, true);
  }, AUTO_DELAY_MS);
}

/** @returns {object|string} the request, or a message saying what is missing */
function buildReq(auto) {
  if (!state.start) return "Choose a start first.";
  if (state.shape === "oneway" && !state.end) return "A one-way ride needs an end.";
  const v = num(state.target.value);
  if (!v) return "Enter a target length or time above zero.";
  const metric = state.settings.units === "metric";
  const target = state.target.kind === "time"
    ? { kind: "time", s: v * 60 }
    : { kind: "distance", m: metric ? v * 1000 : v * M_PER_MI };
  return {
    shape: state.shape,
    start: lonLatOf(state.start),
    dest: state.shape === "loop" || !state.end ? null : lonLatOf(state.end),
    via: state.vias.map(lonLatOf).slice(0, 5),
    target,
    bike: state.bike,
    traffic: state.traffic,
    hills: state.hills,
    flatMph: state.settings.flatMph,
    auto: !!auto,
  };
}

function summaryFor() {
  const t = state.target;
  const unit = state.settings.units === "metric" ? "km" : "mi";
  const tgt = t.kind === "time" ? t.value + " min" : t.value + " " + unit;
  const hills = state.hills === "any" ? "any hills" : state.hills + " hills";
  return [panel.SHAPE_LABEL[state.shape], tgt, (state.bike === "gravel" ? "gravel" : "road") + " bike", state.traffic + " traffic", hills].join(", ");
}

function runFind(req, auto) {
  const id = ++state.findId;
  const clean = Object.assign({}, req);
  delete clean.auto;
  state.lastReq = Object.assign({}, req, { auto });
  state.finding = true;
  state.findMsg = "Searching...";
  state.resultsNote = "";
  state.summaryText = summaryFor();
  if (!auto) state.detailId = null;
  worker.postMessage({ type: "find", id, req: clean });
  refresh();
}

/* ---------- form ---------- */

function readFormInto(vals) {
  if (!vals) return;
  if (vals.shape && vals.shape !== state.shape) {
    state.shape = vals.shape;
    scheduleAuto();
  }
  if (vals.bike) state.bike = vals.bike;
  if (vals.traffic) state.traffic = vals.traffic;
  if (vals.hills) state.hills = vals.hills;
  if (vals.kind) state.target.kind = vals.kind;
  if (typeof vals.value === "string") state.target.value = vals.value;
  store.setSettings({ bike: state.bike, traffic: state.traffic, hills: state.hills });
}

async function onFind(vals) {
  readFormInto(vals);
  await whenReady();
  await pointJob; // a start tapped a moment ago may still be snapping to its road
  const req = buildReq(false);
  if (typeof req === "string") {
    toast(req);
    state.resultsNote = req;
    refresh();
    return;
  }
  runFind(req, false);
}

/* ---------- detail and saved rides ---------- */

/** The clock figures: when you would be back if you left now, and tonight's sunset at the start. */
function addClock(route) {
  if (!route.stats) return;
  const now = new Date();
  const step = 5 * 60000;
  const back = new Date(Math.ceil((now.getTime() + route.timeS * 1000) / step) * step);
  const [lon, lat] = route.coords[0];
  const set = sunset(now, lat, lon);
  const clock = (d) => d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  route.stats.backBy = clock(back);
  route.stats.sunset = set ? clock(set) : null;
  route.stats.afterDark = !!set && back > set;
}

let stopFlight = null;
function endFlight() {
  if (stopFlight) stopFlight();
}

function flyover(id) {
  const route = state.routes.find((r) => r.id === id);
  if (!route) return;
  const bar = $("fly");
  const u = state.settings.units;
  document.body.classList.add("flying");
  bar.hidden = false;
  $("fly-stop").focus();
  let shown = 0;
  stopFlight = map.fly(route, {
    onStep: (i, ll) => {
      map.setCursor(ll);
      const now = performance.now();
      if (now - shown < 120) return;
      shown = now;
      const d = u === "metric" ? (route.cum[i] / 1000).toFixed(1) + " km" : (route.cum[i] / M_PER_MI).toFixed(1) + " mi";
      const e = u === "metric" ? Math.round(route.coords[i][2]) + " m" : Math.round(route.coords[i][2] * 3.28084) + " ft";
      const pp = route.perPoint;
      const road = pp && pp.names ? pp.names[pp.name[i]] : "";
      $("fly-read").textContent = d + ", " + e + (road ? ", " + road : "");
    },
    onEnd: () => {
      stopFlight = null;
      document.body.classList.remove("flying");
      bar.hidden = true;
      map.setCursor(null);
      map.fit(route, coverPad());
    },
  });
}

async function reverse(id) {
  const at = state.routes.findIndex((r) => r.id === id);
  const route = state.routes[at];
  if (!route) return;
  if (!route.halfEdges) { toast("To reverse a saved ride, find it again first."); return; }
  try {
    await whenReady();
    const res = await ask({ type: "reverse", route: { id: route.id, name: route.name, shape: route.shape, coords: route.coords, halfEdges: route.halfEdges },
      req: { bike: state.bike, traffic: state.traffic, hills: state.hills, flatMph: state.settings.flatMph } });
    if (!res.route) { toast("This ride can't be reversed: one-way streets block the way."); return; }
    if (state.routes[at] !== route) return;
    state.routes = state.routes.map((r, i) => (i === at ? res.route : r));
    openRoute(res.route.id);
    toast("Reversed.");
  } catch (e) {
    toast("Could not reverse this ride.");
  }
}

function openRoute(id) {
  const route = state.routes.find((r) => r.id === id);
  if (!route) return;
  addClock(route);
  state.activeId = id;
  state.detailId = id;
  state.detailFrom = "results";
  state.view = "detail";
  refresh();
  map.fit(route, coverPad());
}

function reloadSaved() {
  state.savedRides = store.listRides().map((r) => ({ id: r.id, name: r.name, route: r.route, savedAt: r.savedAt }));
}

/** Opens a saved ride from the device. No search and no network: the route is already stored. */
function openSaved(id) {
  const ride = state.savedRides.find((r) => r.id === id);
  if (!ride || !ride.route) return;
  addClock(ride.route);
  if (state.detailFrom !== "saved") state.resultsBackup = state.routes;
  state.routes = [ride.route];
  state.activeId = ride.route.id;
  state.detailId = ride.route.id;
  state.detailFrom = "saved";
  state.view = "detail";
  refresh();
  map.fit(ride.route, coverPad());
}

function setDataDate(meta) {
  state.dataDate = meta && meta.osmDate ? meta.osmDate : "";
  state.basemapBytes = meta && meta.bytes && meta.bytes.basemap ? meta.bytes.basemap : 0;
}

/* ---------- settings and offline ---------- */

function reloadStarts() {
  state.starts = store.listStarts().map((s) => ({ id: s.id, name: s.name, lon: s.p[0], lat: s.p[1] }));
}

function basemapUrl() {
  return dataUrl("basemap.pmtiles");
}

async function offlineGo() {
  panel.setOfflineStatus("Downloading the map...");
  try {
    const info = await store.saveBasemap(basemapUrl(), (p) => {
      if (p.total) panel.setOfflineStatus("Downloading the map... " + Math.round((p.loaded / p.total) * 100) + "%");
    });
    panel.setOfflineStatus("Downloading the hills...");
    await saveTerrain();
    state.offline = { saved: true, savedAt: info.savedAt ? info.savedAt.slice(0, 10) : "" };
    $("offline-confirm").hidden = true;
    const blob = await store.getBasemapBlob();
    if (blob) map.setBasemapBlob(blob);
    panel.setOfflineStatus("Saved on this device.");
    toast("Map saved for offline use.");
  } catch (e) {
    panel.setOfflineStatus("Could not save the map: " + (e && e.message ? e.message : "unknown error"));
  }
  refresh();
}

/* ---------- wiring ---------- */

function roleOf(role) {
  return role === "start" ? { role: "start" } : role === "end" ? { role: "end" } : { role: "via", index: -1 };
}

function wirePanel() {
  panel = createPanel({
    onFormChange: (vals) => {
      readFormInto(vals);
      refresh();
    },
    onFind: (vals) => onFind(vals),
    onCancel: () => {
      worker.postMessage({ type: "cancel", id: state.findId });
      state.finding = false;
      state.findMsg = "Stopped. Showing the rides found so far.";
      refresh();
    },
    onGps: () => {
      if (!navigator.geolocation) { toast("This browser has no location access. Tap the map instead."); return; }
      // Find rides waits for this, so tapping it before the phone has a fix still works.
      pointJob = new Promise((resolve) => {
        navigator.geolocation.getCurrentPosition(
          (pos) => {
            const ll = [pos.coords.longitude, pos.coords.latitude];
            map.centerOn(ll, 14, coverPad());
            placePoint({ role: "start" }, ll, { label: "My location" }).then(resolve, resolve);
          },
          () => { toast("Location is off or blocked. Tap the map instead."); resolve(); },
          { enableHighAccuracy: true, timeout: 15000, maximumAge: 60000 });
      });
    },
    onSaveStart: (name) => {
      if (!state.start) return;
      try {
        store.saveStart({ name: name || "Start " + (state.starts.length + 1), p: [state.start.lon, state.start.lat] });
        reloadStarts();
        refresh();
        toast("Start saved.");
      } catch (e) {
        toast(e.message, 6000);
      }
    },
    onUseSavedStart: (i) => {
      const s = state.starts[i];
      if (!s) return;
      pushHistory();
      state.start = { lon: s.lon, lat: s.lat, label: s.name };
      scheduleAuto();
      map.centerOn([s.lon, s.lat], 13, coverPad());
      refresh();
    },
    onRemoveStart: (i) => {
      const s = state.starts[i];
      if (!s) return;
      store.deleteStart(s.id);
      reloadStarts();
      refresh();
    },
    onClearEnd: () => {
      pushHistory();
      state.end = null;
      scheduleAuto();
      refresh();
    },
    onUndo: () => {
      const prev = state.history.pop();
      if (!prev) return;
      const v = JSON.parse(prev);
      state.start = v.start;
      state.end = v.end;
      state.vias = v.vias;
      scheduleAuto();
      refresh();
    },
    onMove: (from, to) => {
      if (to < 0 || to >= state.vias.length || from < 0 || from >= state.vias.length) return;
      pushHistory();
      const [item] = state.vias.splice(from, 1);
      state.vias.splice(to, 0, item);
      scheduleAuto();
      refresh();
    },
    onRemove: (i) => {
      if (i < 0 || i >= state.vias.length) return;
      pushHistory();
      state.vias.splice(i, 1);
      scheduleAuto();
      refresh();
    },
    onSearch: (q) => {
      const text = String(q || "").trim();
      if (!text) { state.placeResults = []; state.placeMsg = ""; refresh(); return; }
      whenReady().then(() => ask({ type: "search", q: text })).then((msg) => {
        state.placeResults = (msg.results || []).slice(0, 8);
        state.placeMsg = state.placeResults.length ? "" : "No places match " + JSON.stringify(text) + ".";
        refresh();
      }).catch(() => toast("Place search failed."));
    },
    onPlacePick: (place, role) => {
      // Clear the search now, not when the snap finishes: a slower pick must not wipe a newer search.
      state.placeResults = [];
      state.placeMsg = "";
      panel.clearSearch();
      // A searched place keeps its own name as its label.
      if (map) map.centerOn([place.p[0], place.p[1]], 13, coverPad());
      setPoint(roleOf(role), [place.p[0], place.p[1]], { label: place.n });
    },
    onMapRole: (role, lonlat) => setPoint(roleOf(role), lonlat),
    onSummary: () => { state.view = "form"; refresh(); },
    onBackToResults: () => { if (state.routes.length) { state.view = "results"; refresh(); } },
    onOpen: (id) => openRoute(id),
    onFlyover: (id) => flyover(id),
    onReverse: (id) => reverse(id),
    onOpenSaved: (id) => openSaved(id),
    onRemoveSaved: (id) => {
      store.deleteRide(id);
      reloadSaved();
      refresh();
    },
    onDetailBack: () => {
      if (state.detailFrom === "saved") {
        state.routes = state.resultsBackup || [];
        state.resultsBackup = null;
        state.detailFrom = "results";
        state.detailId = null;
        state.activeId = state.routes.length ? state.routes[0].id : null;
        state.view = "form";
        refresh();
        return;
      }
      state.view = "results";
      state.detailId = null;
      refresh();
      if (activeRoute()) map.fit(activeRoute(), coverPad());
    },
    onCardIndex: (i) => {
      const r = state.routes[i];
      if (!r) return;
      state.activeId = r.id;
      map.setRoutes(state.routes, state.activeId);
      panel.setActive(i);
    },
    onCursor: (i) => {
      const r = state.routes.find((x) => x.id === state.detailId);
      if (!r || !r.coords[i]) { map.setCursor(null); return; }
      map.setCursor([r.coords[i][0], r.coords[i][1]]);
    },
    onSave: (route) => {
      try {
        store.saveRide({ name: route.name, shape: route.shape, route });
        reloadSaved();
        refresh();
        toast("Ride saved on this device.");
      } catch (e) {
        toast(e.code === "QUOTA" ? e.message : "Not saved. " + e.message, 7000);
      }
    },
    onOpenSettings: () => {
      state.settingsReturn = state.view === "settings" ? "form" : state.view;
      state.view = "settings";
      refresh();
    },
    onCloseSettings: () => {
      state.view = state.settingsReturn && state.settingsReturn !== "settings" ? state.settingsReturn : "form";
      refresh();
    },
    onUnits: (units) => {
      state.settings.units = units === "metric" ? "metric" : "imperial";
      store.setSettings({ units: state.settings.units });
      refresh();
    },
    onFlatSpeed: (text) => {
      let mph = num(text);
      if (!mph) { toast("Enter a speed above zero."); refresh(); return; }
      if (state.settings.units === "metric") mph = mph / 1.609344;
      mph = Math.min(30, Math.max(8, mph));
      state.settings.flatMph = Math.round(mph * 10) / 10;
      store.setSettings({ flatMph: state.settings.flatMph });
      toast("Flat speed saved.");
      refresh();
    },
    onExportAll: () => {
      const text = store.exportAll();
      const stamp = new Date().toISOString().slice(0, 10);
      shareOrDownload("loopback-backup-" + stamp + ".json", "application/json", text)
        .then((how) => { if (how !== "cancelled") $("backup-status").textContent = "Backup ready."; })
        .catch(() => { $("backup-status").textContent = "Could not export."; });
    },
    onImportAll: (file) => {
      file.text().then((text) => {
        const res = store.importAll(text);
        const s = store.getSettings();
        state.bike = s.bike; state.traffic = s.traffic; state.hills = s.hills;
        state.settings.units = s.units;
        state.settings.flatMph = s.flatMph;
        reloadStarts();
        reloadSaved();
        $("backup-status").textContent = "Imported " + res.starts + " starts and " + res.rides + " rides.";
        refresh();
      }).catch((e) => { $("backup-status").textContent = (e && e.message ? e.message : "That file could not be imported."); });
    },
    onOfflineAsk: () => {
      const mb = state.basemapBytes ? Math.round(state.basemapBytes / 1e6) : null;
      if (mb === null) { panel.setOfflineStatus("The size is not in the data yet. Try again after the next data update."); return; }
      panel.askOffline(mb);
    },
    onOfflineGo: () => offlineGo(),
    onOfflineRemove: () => {
      store.deleteBasemap().then(() => {
        deleteTerrain().catch(() => {});
        map.setBasemapBlob(null);
        state.offline = { saved: false };
        panel.setOfflineStatus("Removed.");
        refresh();
      });
    },
  });
  panel.bind();
  $("fly-stop").addEventListener("click", endFlight);
  document.addEventListener("keydown", (ev) => { if (ev.key === "Escape") endFlight(); });
}

/** Tells the user when a new service worker has taken over. The first install does not count. */
function watchUpdates() {
  const sw = navigator.serviceWorker;
  if (!sw) return;
  const hadController = !!sw.controller;
  sw.addEventListener("controllerchange", () => {
    if (hadController) $("update").hidden = false;
  });
}

async function boot() {
  reloadStarts();
  reloadSaved();
  const dark = window.matchMedia("(prefers-color-scheme: dark)");
  wirePanel();
  startWorker();

  // A saved basemap is read before the map is built, so an offline start never asks the network for it.
  let blob = null;
  try {
    if (store.getBasemapInfo()) blob = await store.getBasemapBlob();
  } catch (e) {
    blob = null;
  }

  map = createMap($("map"), {
    dark: dark.matches,
    blob,
    onTap: (lonlat, point) => {
      if (state.view === "settings") return;
      panel.showMapMenu(state, point, lonlat, $("map").getBoundingClientRect(), $("app").getBoundingClientRect());
    },
    // Keep the ride in view when the map tilts or flattens.
    on3D: () => {
      const route = state.view === "form" ? null : state.routes.find((r) => r.id === state.activeId);
      if (route) map.fit(route, coverPad());
    },
    onMarkerMoved: (i, lonlat) => {
      const pts = mapPoints();
      if (pts[i]) setPoint(pts[i].ref, lonlat);
    },
  });
  dark.addEventListener("change", (ev) => map.setDark(ev.matches));

  fetch(dataUrl("meta.json"), { cache: "no-cache" })
    .then((r) => (r.ok ? r.json() : null))
    .then((meta) => {
      setDataDate(meta);
      if (meta && Array.isArray(meta.bbox) && !state.start) map.fitRegion(meta.bbox, coverPad());
      refresh();
    })
    .catch(() => { state.dataDate = ""; refresh(); });

  refresh();
  watchUpdates();
  if (navigator.serviceWorker) {
    navigator.serviceWorker.register(new URL("sw.js", document.baseURI)).catch(() => {});
  }
  // Hooks for the e2e tests. Not used by the app itself.
  window.__loopback = {
    zoom: () => map.map.getZoom(),
    state,
    centerOn: (ll, zoom) => map.centerOn(ll, zoom, coverPad()),
    project: (ll) => map.project(ll),
    is3D: () => map.is3D(),
    pitch: () => map.map.getPitch(),
    bearing: () => map.map.getBearing(),
    terrainAt: (ll) => map.map.queryTerrainElevation(ll),
    mapLoaded: () => map.map.loaded(),
    mapCanvas: () => !!map.map.getCanvas(),
  };
}

boot().catch((e) => {
  toast("Loopback could not start: " + (e && e.message ? e.message : "unknown error"), 8000);
});
