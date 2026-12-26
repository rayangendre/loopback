/**
 * Device-only storage: settings, saved starts, saved rides, export/import, and the optional offline basemap.
 * Nothing here leaves the device. Only saveBasemap() makes a network request, and only when called.
 * @module store
 */

const PREFIX = 'loopback:';
const EXPORT_FORMAT = 'loopback-export';
const EXPORT_VERSION = 1;
const BASEMAP_FILE = 'basemap.pmtiles';
const IDB_NAME = 'loopback-files';
const IDB_STORE = 'files';
const IDB_BASEMAP_KEY = 'basemap';

/** @type {Readonly<{units:string, bike:string, traffic:string, hills:string, flatMph:number, dark:string}>} */
export const DEFAULT_SETTINGS = Object.freeze({
  units: 'imperial',
  bike: 'road',
  traffic: 'balanced',
  hills: 'any',
  flatMph: 17,
  dark: 'auto',
});

/** @param {string} key @param {unknown} fallback */
function readKey(key, fallback) {
  try {
    const raw = globalThis.localStorage?.getItem(PREFIX + key);
    return raw == null ? fallback : JSON.parse(raw);
  } catch {
    return fallback;
  }
}

/** @param {string} key @param {unknown} value */
function writeKey(key, value) {
  try {
    globalThis.localStorage.setItem(PREFIX + key, JSON.stringify(value));
  } catch (err) {
    const full = !!err && (err.name === 'QuotaExceededError' || err.name === 'NS_ERROR_DOM_QUOTA_REACHED' || err.code === 22);
    const e = new Error(full
      ? 'This browser has no room left to save. Remove a saved ride or start, or export a backup and clear some.'
      : 'Could not save on this device.');
    e.code = full ? 'QUOTA' : 'WRITE';
    throw e;
  }
  return value;
}

/** A saved ride keeps what the screen and the exports need. Half-edge ids and per-edge parts are dropped. */
function slimRoute(route) {
  const { halfEdges, edgeParts, ...rest } = route;
  return rest;
}

function removeKey(key) {
  globalThis.localStorage?.removeItem(PREFIX + key);
}

const asArray = (v) => (Array.isArray(v) ? v : []);
const isObject = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);
const newId = () =>
  globalThis.crypto?.randomUUID?.() ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
const round6 = (n) => Math.round(n * 1e6) / 1e6;
const isPoint = (p) => Array.isArray(p) && p.length === 2 && p.every((n) => Number.isFinite(n));
const isStart = (s) => isObject(s) && typeof s.id === 'string' && isPoint(s.p);
const isRide = (r) => isObject(r) && typeof r.id === 'string' && isObject(r.route) && Array.isArray(r.route.coords);

/** @returns {typeof DEFAULT_SETTINGS} */
export function getSettings() {
  const saved = readKey('settings', {});
  return { ...DEFAULT_SETTINGS, ...(isObject(saved) ? saved : {}) };
}

/** @param {Partial<typeof DEFAULT_SETTINGS>} patch */
export function setSettings(patch) {
  const next = { ...getSettings(), ...patch };
  writeKey('settings', next);
  return next;
}

/** @returns {{id:string, name:string, p:[number,number], savedAt:string}[]} */
export function listStarts() {
  return asArray(readKey('starts', [])).filter(isStart);
}

/**
 * @param {{name?:string, p:[number,number]}} start
 */
export function saveStart({ name, p }) {
  if (!isPoint(p)) throw new Error('A start needs a [lon, lat] position.');
  const item = {
    id: newId(),
    name: String(name ?? '').trim().slice(0, 80) || 'Start',
    p: [round6(p[0]), round6(p[1])],
    savedAt: new Date().toISOString(),
  };
  writeKey('starts', [...listStarts(), item]);
  return item;
}

/** @param {string} id */
export function deleteStart(id) {
  writeKey('starts', listStarts().filter((s) => s.id !== id));
}

/** @returns {{id:string, name:string, shape?:string, savedAt:string, route:object}[]} */
export function listRides() {
  return asArray(readKey('rides', [])).filter(isRide);
}

/**
 * @param {{name?:string, shape?:string, route:object}} ride
 */
export function saveRide({ name, shape, route }) {
  if (!isRide({ id: 'x', route })) throw new Error('Only a planned route can be saved.');
  const item = {
    id: newId(),
    name: String(name ?? '').trim().slice(0, 80) || route.name || 'Ride',
    shape,
    savedAt: new Date().toISOString(),
    route: slimRoute(route),
  };
  writeKey('rides', [...listRides(), item]);
  return item;
}

/** @param {string} id */
export function deleteRide(id) {
  writeKey('rides', listRides().filter((r) => r.id !== id));
}

/**
 * Everything the user saved, as one JSON file. The access gate is not included.
 * @returns {string}
 */
export function exportAll() {
  return JSON.stringify(
    {
      format: EXPORT_FORMAT,
      version: EXPORT_VERSION,
      exportedAt: new Date().toISOString(),
      settings: getSettings(),
      starts: listStarts(),
      rides: listRides(),
    },
    null,
    2,
  );
}

/**
 * Merge a file made by exportAll(). Items with the same id are replaced.
 * @param {string} text
 * @returns {{starts:number, rides:number}}
 */
export function importAll(text) {
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error('That file is not valid JSON.');
  }
  if (!isObject(data) || data.format !== EXPORT_FORMAT || typeof data.version !== 'number') {
    throw new Error('That file is not a Loopback export.');
  }
  if (data.version > EXPORT_VERSION) throw new Error('That export is from a newer version of Loopback.');

  const incomingStarts = asArray(data.starts).filter(isStart);
  const incomingRides = asArray(data.rides).filter(isRide);
  const merge = (current, incoming) => {
    const byId = new Map(current.map((x) => [x.id, x]));
    for (const x of incoming) byId.set(x.id, x);
    return [...byId.values()];
  };
  writeKey('starts', merge(listStarts(), incomingStarts));
  writeKey('rides', merge(listRides(), incomingRides));

  if (isObject(data.settings)) {
    const patch = {};
    for (const key of Object.keys(DEFAULT_SETTINGS)) if (key in data.settings) patch[key] = data.settings[key];
    setSettings(patch);
  }
  return { starts: incomingStarts.length, rides: incomingRides.length };
}

/* ---------- Offline basemap: one whole file, never precached by the service worker ---------- */

/** @param {boolean} create */
async function opfsHandle(create) {
  const root = await globalThis.navigator?.storage?.getDirectory?.();
  if (!root) return null;
  return root.getFileHandle(BASEMAP_FILE, { create });
}

function openIdb() {
  return new Promise((resolve, reject) => {
    if (!globalThis.indexedDB) return reject(new Error('No storage for the offline map is available.'));
    const req = indexedDB.open(IDB_NAME, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(IDB_STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

/**
 * @param {IDBTransactionMode} mode
 * @param {(store: IDBObjectStore) => IDBRequest} run
 */
async function idbRun(mode, run) {
  const db = await openIdb();
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(IDB_STORE, mode);
      const req = run(tx.objectStore(IDB_STORE));
      tx.oncomplete = () => resolve(req.result);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

/**
 * Download the whole basemap once, with progress. Stored in the Origin Private File System,
 * or in IndexedDB where the file system is not available.
 * @param {string} url
 * @param {(p: {loaded:number, total:number}) => void} [onProgress]
 * @returns {Promise<{backend:'opfs'|'indexeddb', bytes:number, savedAt:string}>}
 */
export async function saveBasemap(url, onProgress) {
  const res = await fetch(url);
  if (!res.ok || !res.body) throw new Error('Map download failed (' + res.status + ').');
  const total = Number(res.headers.get('content-length')) || 0;
  const reader = res.body.getReader();

  let writable = null;
  try {
    const handle = await opfsHandle(true);
    if (handle) writable = await handle.createWritable();
  } catch {
    writable = null;
  }

  const chunks = [];
  let loaded = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      loaded += value.byteLength;
      if (writable) await writable.write(value);
      else chunks.push(value);
      onProgress?.({ loaded, total });
    }
    let backend;
    if (writable) {
      await writable.close();
      backend = 'opfs';
    } else {
      await idbRun('readwrite', (store) => store.put(new Blob(chunks), IDB_BASEMAP_KEY));
      backend = 'indexeddb';
    }
    const record = { backend, bytes: loaded, savedAt: new Date().toISOString() };
    writeKey('basemap', record);
    return record;
  } catch (err) {
    try {
      await writable?.abort();
    } catch {
      // Nothing to clean up if the write never started.
    }
    throw err;
  }
}

/** @returns {{backend:string, bytes:number, savedAt:string} | null} */
export function getBasemapInfo() {
  const info = readKey('basemap', null);
  return isObject(info) ? info : null;
}

/** @returns {Promise<Blob | null>} the saved basemap, or null when none is saved */
export async function getBasemapBlob() {
  try {
    const handle = await opfsHandle(false);
    if (handle) return await handle.getFile();
  } catch {
    // Not in the file system: look in IndexedDB.
  }
  try {
    const blob = await idbRun('readonly', (store) => store.get(IDB_BASEMAP_KEY));
    return blob instanceof Blob ? blob : null;
  } catch {
    return null;
  }
}

/** Remove the saved basemap and its record. */
export async function deleteBasemap() {
  try {
    const root = await globalThis.navigator?.storage?.getDirectory?.();
    await root?.removeEntry(BASEMAP_FILE);
  } catch (err) {
    if (err?.name !== 'NotFoundError') throw err;
  }
  try {
    await idbRun('readwrite', (store) => store.delete(IDB_BASEMAP_KEY));
  } catch {
    // IndexedDB not available: nothing stored there.
  }
  removeKey('basemap');
}
