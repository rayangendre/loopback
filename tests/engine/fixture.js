/**
 * Synthetic grid city in the graph.bin contract format (version 1).
 * Streets every 200 m with hills, one-way streets, unpaved streets, mixed stress and named streets.
 * Built with no map data. Used by tests/engine/core.test.js.
 */

export const ORIGIN = { lon: -122.0, lat: 37.8 };
const M_LAT = 110540;
const M_LON = 111320;
const MAGIC = 0x4b42504c;

/** Small seeded PRNG (mulberry32), returns floats in [0, 1). */
export function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Logical graph data (typed arrays, as in the contract). */
export function makeFixtureData({ nx = 40, ny = 40, spacing = 200 } = {}) {
  const N = nx * ny;
  const cosLat = Math.cos((ORIGIN.lat * Math.PI) / 180);
  const dLat = spacing / M_LAT;
  const dLon = spacing / (M_LON * cosLat);
  const nodeLon = new Int32Array(N);
  const nodeLat = new Int32Array(N);
  const nodeEle = new Int16Array(N);
  const nodeMajor = new Uint8Array(N);
  for (let y = 0; y < ny; y++) {
    for (let x = 0; x < nx; x++) {
      const n = y * nx + x;
      nodeLon[n] = Math.round((ORIGIN.lon + x * dLon) * 1e5);
      nodeLat[n] = Math.round((ORIGIN.lat + y * dLat) * 1e5);
      const m = 60 + 50 * Math.sin(x / 5) + 35 * Math.cos(y / 6);
      nodeEle[n] = Math.round(m * 10);
      nodeMajor[n] = x % 5 === 0 && y % 5 === 0 ? 1 : 0;
    }
  }

  const names = [""];
  const nameIdx = new Map();
  const nameOf = (s) => {
    if (!nameIdx.has(s)) {
      nameIdx.set(s, names.length);
      names.push(s);
    }
    return nameIdx.get(s);
  };
  const edgeA = [];
  const edgeB = [];
  const edgeLen = [];
  const cF = [];
  const cB = [];
  const flags = [];
  const edgeName = [];
  const geomOff = [0];
  const geomX = [];
  const geomY = [];
  const eleOff = [0];
  const eleD = [];

  const mDist = (lon1, lat1, lon2, lat2) =>
    Math.hypot(((lon2 - lon1) * 1e-5 * M_LON * cosLat), (lat2 - lat1) * 1e-5 * M_LAT);

  const addEdge = (a, b, kind, x, y) => {
    const arterial = kind === "h" ? y % 5 === 0 : x % 5 === 0;
    let cls;
    let stress;
    let name;
    if ((x + y) % 11 === 0) {
      cls = 0;
      stress = 1;
      name = kind === "h" ? `Trail ${y}` : `Path ${x}`;
    } else if (arterial) {
      if (kind === "h" && y % 10 === 0) {
        cls = 10;
        stress = 4;
        name = `Primary Boulevard ${y}`;
      } else {
        cls = 9;
        stress = 3;
        name = kind === "h" ? `Row ${y} Avenue` : `Column ${x} Avenue`;
      }
    } else if (kind === "v" && x % 7 === 3) {
      cls = 6;
      stress = 2;
      name = `Service ${x}-${y}`;
    } else {
      cls = 5;
      stress = 2;
      name = kind === "h" ? `Street ${y}` : `Lane ${x}`;
    }
    const assumed = cls === 5 && (x * y) % 3 === 0 ? 1 : 0;
    // oneWay: 0 both ways, 1 only A->B, 2 only B->A
    let oneWay = 0;
    if (kind === "v" && cls === 5) {
      if (x % 8 === 2) oneWay = 1;
      else if (x % 8 === 6) oneWay = 2;
    }
    let surface = 0;
    if (cls !== 0) {
      if (kind === "v" && y >= 26 && x % 9 === 4) surface = 1;
      if (kind === "h" && y >= 30 && x % 7 === 1) surface = 2;
      if ((x + y) % 13 === 5) surface = 3;
    }
    const bridge = kind === "h" && y === 17 && (x === 20 || x === 21) ? 1 : 0;
    const allowA = oneWay === 2 ? 0 : 1;
    const allowB = oneWay === 1 ? 0 : 1;
    const f =
      (stress - 1) | (surface << 2) | (allowA << 4) | (allowB << 5) | (assumed << 6) | (bridge << 7) | (cls << 9);

    const ax = nodeLon[a];
    const ay = nodeLat[a];
    const bx = nodeLon[b];
    const by = nodeLat[b];
    const bend = (x * 3 + y * 5) % 7 === 0;
    let L = 0;
    let px = ax;
    let py = ay;
    if (bend) {
      const ix = Math.round((ax + bx) / 2) + (kind === "v" ? 57 : 0);
      const iy = Math.round((ay + by) / 2) + (kind === "h" ? 45 : 0);
      geomX.push(ix - px);
      geomY.push(iy - py);
      L += mDist(px, py, ix, iy);
      px = ix;
      py = iy;
    }
    L += mDist(px, py, bx, by);
    geomOff.push(geomX.length);

    const nS = Math.max(0, Math.round(L / 30) - 1);
    let prev = nodeEle[a];
    for (let i = 1; i <= nS; i++) {
      const v = Math.round(nodeEle[a] + ((nodeEle[b] - nodeEle[a]) * i) / (nS + 1));
      eleD.push(v - prev);
      prev = v;
    }
    eleOff.push(eleD.length);

    edgeA.push(a);
    edgeB.push(b);
    edgeLen.push(L);
    cF.push(Math.max(0, nodeEle[b] - nodeEle[a]));
    cB.push(Math.max(0, nodeEle[a] - nodeEle[b]));
    flags.push(f);
    edgeName.push(nameOf(name));
  };

  for (let y = 0; y < ny; y++) {
    for (let x = 0; x < nx; x++) {
      const n = y * nx + x;
      if (x + 1 < nx) addEdge(n, n + 1, "h", x, y);
      if (y + 1 < ny) addEdge(n, n + nx, "v", x, y);
    }
  }

  return {
    nx,
    ny,
    N,
    E: edgeA.length,
    nodeLon,
    nodeLat,
    nodeEle,
    nodeMajor,
    edgeA: Uint32Array.from(edgeA),
    edgeB: Uint32Array.from(edgeB),
    edgeLen: Float32Array.from(edgeLen),
    edgeClimbF: Uint16Array.from(cF),
    edgeClimbB: Uint16Array.from(cB),
    edgeFlags: Uint16Array.from(flags),
    edgeName: Uint32Array.from(edgeName),
    names,
    geomOff: Uint32Array.from(geomOff),
    geomX: Int16Array.from(geomX),
    geomY: Int16Array.from(geomY),
    eleOff: Uint32Array.from(eleOff),
    eleD: Int16Array.from(eleD),
  };
}

const typeName = (arr) => arr.constructor.name.replace("Array", "");

/** Encodes logical data as graph.bin (version 1): header padded so every array starts 8-byte aligned. */
export function encodeGraph(d) {
  const enc = new TextEncoder();
  const namesBytes = enc.encode(d.names.join("\n"));
  const list = [
    ["nodeLon", d.nodeLon], ["nodeLat", d.nodeLat], ["nodeEle", d.nodeEle], ["nodeMajor", d.nodeMajor],
    ["edgeA", d.edgeA], ["edgeB", d.edgeB], ["edgeLen", d.edgeLen], ["edgeClimbF", d.edgeClimbF],
    ["edgeClimbB", d.edgeClimbB], ["edgeFlags", d.edgeFlags], ["edgeName", d.edgeName],
    ["names", namesBytes], ["geomOff", d.geomOff], ["geomX", d.geomX], ["geomY", d.geomY],
    ["eleOff", d.eleOff], ["eleD", d.eleD],
  ];
  let pad = 0;
  let json = "";
  let meta = {};
  let end = 12;
  for (let guard = 0; guard < 20; guard++) {
    let cur = 12 + pad;
    meta = {};
    for (const [name, arr] of list) {
      cur = Math.ceil(cur / 8) * 8;
      meta[name] = { type: typeName(arr), offset: cur, length: arr.length };
      cur += arr.byteLength;
    }
    end = cur;
    json = JSON.stringify({ counts: { nodes: d.N, edges: d.E }, arrays: meta });
    const need = Math.ceil(json.length / 8) * 8;
    if (need === pad) break;
    pad = need;
  }
  const buf = new ArrayBuffer(end);
  const dv = new DataView(buf);
  dv.setUint32(0, MAGIC, true);
  dv.setUint32(4, 1, true);
  dv.setUint32(8, pad, true);
  new Uint8Array(buf, 12, pad).set(enc.encode(json.padEnd(pad, " ")));
  for (const [name, arr] of list) {
    const src = arr instanceof Uint8Array ? arr : new Uint8Array(arr.buffer, arr.byteOffset, arr.byteLength);
    new Uint8Array(buf, meta[name].offset, arr.byteLength).set(src);
  }
  return buf;
}

/** Fixture city as a contract-format ArrayBuffer. */
export function makeFixture(opts) {
  return encodeGraph(makeFixtureData(opts));
}
