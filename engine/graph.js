/**
 * Loopback routing graph (graph.bin format version 1, see the data contract).
 * Half-edge h = e * 2 + dir: dir 0 runs A->B, dir 1 runs B->A. h leaves tail(h).
 * Coordinates are integers in 1e-5 degrees. Elevations are metres unless a name says Dm.
 * No DOM access: runs in Node and in a module Worker.
 */

const MAGIC = 0x4b42504c;
const NODE_SPARE = 64;
const EDGE_SPARE = 256;
const JOIN_M = 15;
const CELL_M = 250;

const TYPES = {
  Int32: Int32Array,
  Int16: Int16Array,
  Uint16: Uint16Array,
  Uint32: Uint32Array,
  Uint8: Uint8Array,
  Float32: Float32Array,
};

const cp = (T, src, cap) => {
  const out = new T(cap);
  out.set(src);
  return out;
};
const clampi = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);

let projT = 0;
/** Projects (qx,qy) onto a segment. Sets projT (0..1) and returns the squared distance. */
function proj(qx, qy, x0, y0, x1, y1) {
  const dx = x1 - x0;
  const dy = y1 - y0;
  const L2 = dx * dx + dy * dy;
  let t = L2 > 0 ? ((qx - x0) * dx + (qy - y0) * dy) / L2 : 0;
  t = t < 0 ? 0 : t > 1 ? 1 : t;
  const px = x0 + t * dx - qx;
  const py = y0 + t * dy - qy;
  projT = t;
  return px * px + py * py;
}

/**
 * @param {ArrayBuffer} arrayBuffer decompressed graph.bin
 * @returns {Graph}
 */
export function parseGraph(arrayBuffer) {
  const bytes = new Uint8Array(arrayBuffer);
  const dv = new DataView(arrayBuffer);
  if (dv.getUint32(0, true) !== MAGIC) throw new Error("graph: bad magic");
  if (dv.getUint32(4, true) !== 1) throw new Error("graph: unsupported version");
  const hlen = dv.getUint32(8, true);
  const header = JSON.parse(new TextDecoder().decode(bytes.subarray(12, 12 + hlen)));
  const N = header.counts.nodes;
  const E = header.counts.edges;
  const arr = {};
  for (const [name, spec] of Object.entries(header.arrays)) {
    const T = TYPES[spec.type];
    if (!T) throw new Error(`graph: unknown type ${spec.type} for ${name}`);
    if (spec.offset % T.BYTES_PER_ELEMENT) throw new Error(`graph: ${name} is misaligned`);
    arr[name] = new T(arrayBuffer, spec.offset, spec.length);
  }
  const names = new TextDecoder().decode(arr.names).split("\n");
  return new Graph({ N, E, arr, names, header });
}

export class Graph {
  constructor({ N, E, arr, names, header }) {
    this.header = header;
    this.names = names;
    this.N0 = N;
    this.E0 = E;
    this.N = N;
    this.E = E;
    this.nodeCap = N + NODE_SPARE;
    this.edgeCap = E + EDGE_SPARE;
    const nc = this.nodeCap;
    const ec = this.edgeCap;
    this.nodeLon = cp(Int32Array, arr.nodeLon, nc);
    this.nodeLat = cp(Int32Array, arr.nodeLat, nc);
    this.nodeEle = cp(Int16Array, arr.nodeEle, nc);
    this.nodeMajor = cp(Uint8Array, arr.nodeMajor, nc);
    this.edgeA = cp(Uint32Array, arr.edgeA, ec);
    this.edgeB = cp(Uint32Array, arr.edgeB, ec);
    this.edgeLen = cp(Float32Array, arr.edgeLen, ec);
    this.edgeClimbF = cp(Uint16Array, arr.edgeClimbF, ec);
    this.edgeClimbB = cp(Uint16Array, arr.edgeClimbB, ec);
    this.edgeFlags = cp(Uint16Array, arr.edgeFlags, ec);
    this.edgeName = cp(Uint32Array, arr.edgeName, ec);
    // Original geometry and elevation (only ids < E0 read these).
    this.geomOff = arr.geomOff;
    this.geomX = arr.geomX;
    this.geomY = arr.geomY;
    this.eleOff = arr.eleOff;
    this.eleD = arr.eleD;

    this.parents = new Int32Array(ec);
    for (let e = 0; e < E; e++) this.parents[e] = e;
    this.splitFlag = new Uint8Array(ec);
    /** Geometry of virtual edges: index e - E0 -> {lon, lat, ele} in A->B order, ends included. */
    this.vLine = [];

    let latSum = 0;
    for (let n = 0; n < N; n++) latSum += this.nodeLat[n];
    const latRef = (N ? latSum / N : 0) * 1e-5;
    /** metres per integer coordinate unit */
    this.kx = 1.1132 * Math.cos((latRef * Math.PI) / 180);
    this.ky = 1.1054;
    // For the A* estimate: metres per unit at the highest latitude, so it never overestimates.
    let latMax = -Infinity;
    for (let n = 0; n < N; n++) if (this.nodeLat[n] > latMax) latMax = this.nodeLat[n];
    this.kxMin = N ? 1.1132 * Math.cos((latMax * 1e-5 * Math.PI) / 180) : this.kx;
    this._out = new Int16Array(2 * E).fill(-1);

    this.head = new Int32Array(nc).fill(-1);
    this.next = new Int32Array(2 * ec).fill(-1);
    for (let e = 0; e < E; e++) {
      this._link(2 * e, this.edgeA[e]);
      this._link(2 * e + 1, this.edgeB[e]);
    }
    this.headOrig = this.head.slice(0, N);
    this._grid = null;
    this._ox = 0;
    this._oy = 0;
  }

  // ---- half-edge accessors -------------------------------------------------

  tail(h) {
    return h & 1 ? this.edgeB[h >> 1] : this.edgeA[h >> 1];
  }
  head_(h) {
    return h & 1 ? this.edgeA[h >> 1] : this.edgeB[h >> 1];
  }
  /** Compass heading (0..359) on leaving tail(h), taken about 10 m along the edge. */
  outHeading(h) {
    const own = h < this._out.length;
    if (own && this._out[h] >= 0) return this._out[h];
    const c = this.coords(h);
    const x0 = c[0][0], y0 = c[0][1];
    let b = 0;
    for (let i = 1; i < c.length; i++) {
      const dx = (c[i][0] - x0) * 1e5 * this.kx, dy = (c[i][1] - y0) * 1e5 * this.ky;
      b = (Math.atan2(dx, dy) * 180) / Math.PI;
      if (dx * dx + dy * dy > 100) break;
    }
    const v = Math.round(b + 360) % 360;
    if (own) this._out[h] = v;
    return v;
  }
  /** Heading change in degrees (0..180) when going from half-edge p onto h. */
  turnAngle(p, h) {
    const d = Math.abs(((this.outHeading(p ^ 1) + 180) % 360) - this.outHeading(h));
    return d > 180 ? 360 - d : d;
  }
  allowed(h) {
    return ((this.edgeFlags[h >> 1] >> (4 + (h & 1))) & 1) === 1;
  }
  len(h) {
    return this.edgeLen[h >> 1];
  }
  /** Filtered climb in this direction, metres. */
  climb(h) {
    const e = h >> 1;
    return (h & 1 ? this.edgeClimbB[e] : this.edgeClimbF[e]) / 10;
  }
  stress(h) {
    return (this.edgeFlags[h >> 1] & 3) + 1;
  }
  /** True when the data marks traffic signals (bit 1 of nodeMajor). Older data files do not. */
  hasSignals() {
    if (this._sig === undefined) {
      this._sig = false;
      for (let i = 0; i < this.N; i++) if (this.nodeMajor[i] & 2) { this._sig = true; break; }
    }
    return this._sig;
  }
  /** 0 paved, 1 good unpaved, 2 rough, 3 unknown (treated as paved). */
  surface(h) {
    return (this.edgeFlags[h >> 1] >> 2) & 3;
  }
  /** Class index: 0 cycleway ... 12 other (see the contract). */
  cls(h) {
    return (this.edgeFlags[h >> 1] >> 9) & 15;
  }
  name(h) {
    return this.names[this.edgeName[h >> 1]] ?? "";
  }
  /** Original edge id for a virtual split edge; e itself otherwise. */
  parent(e) {
    return this.parents[e];
  }
  /** True when half-edge h may be ridden by this bike. */
  legal(h, bike) {
    if (!this.allowed(h)) return false;
    if (bike === "road") {
      const s = this.surface(h);
      return s !== 1 && s !== 2;
    }
    return true;
  }
  legalEdge(e, bike) {
    return this.legal(2 * e, bike) || this.legal(2 * e + 1, bike);
  }

  /** Interior and end geometry of edge e in A->B order: {lon[], lat[], ele[]} (ints, ints, metres). */
  lineOf(e) {
    if (e >= this.E0) return this.vLine[e - this.E0];
    const A = this.edgeA[e];
    const B = this.edgeB[e];
    const lon = [this.nodeLon[A]];
    const lat = [this.nodeLat[A]];
    let x = lon[0];
    let y = lat[0];
    const ge = this.geomOff[e + 1];
    for (let i = this.geomOff[e]; i < ge; i++) {
      x += this.geomX[i];
      y += this.geomY[i];
      lon.push(x);
      lat.push(y);
    }
    lon.push(this.nodeLon[B]);
    lat.push(this.nodeLat[B]);

    // Elevation samples (decimetres), equally spaced at i/(n+1) of the length.
    const s = [this.nodeEle[A]];
    let v = s[0];
    for (let i = this.eleOff[e]; i < this.eleOff[e + 1]; i++) {
      v += this.eleD[i];
      s.push(v);
    }
    s.push(this.nodeEle[B]);
    const ns = s.length - 1;
    const cum = this._cum(lon, lat);
    const total = cum[cum.length - 1];
    const ele = new Array(lon.length);
    for (let i = 0; i < lon.length; i++) {
      const fr = total > 0 ? cum[i] / total : 0;
      const pos = Math.min(fr * ns, ns);
      const j = Math.min(Math.floor(pos), ns - 1);
      const w = pos - j;
      ele[i] = (s[j] * (1 - w) + s[j + 1] * w) / 10;
    }
    return { lon, lat, ele };
  }

  /** [[lon, lat, eleMetres], ...] in travel direction of half-edge h, both ends included. */
  coords(h) {
    const L = this.lineOf(h >> 1);
    const n = L.lon.length;
    const rev = h & 1;
    const out = new Array(n);
    for (let i = 0; i < n; i++) {
      const j = rev ? n - 1 - i : i;
      out[i] = [L.lon[j] / 1e5, L.lat[j] / 1e5, L.ele[j]];
    }
    return out;
  }

  // ---- snapping ------------------------------------------------------------

  /**
   * Nearest legal point on an edge. Returns {node, distM, point:[lon,lat]} or null.
   * Within 15 m of an end node it returns that node; otherwise it splits the edge
   * with a virtual node. There is no distance limit: callers compare distM.
   */
  snap(pt, bike = "road") {
    this._buildGrid();
    const qx = (pt[0] * 1e5 - this._ox) * this.kx;
    const qy = (pt[1] * 1e5 - this._oy) * this.ky;
    const best = this._bestSegment(qx, qy, bike);
    if (!best) return null;
    const { e, k, t } = best;
    const line = this.lineOf(e);
    const m = line.lon.length;
    const pLon = line.lon[k] + t * (line.lon[k + 1] - line.lon[k]);
    const pLat = line.lat[k] + t * (line.lat[k + 1] - line.lat[k]);
    const pEle = line.ele[k] + t * (line.ele[k + 1] - line.ele[k]);
    const dA = this._dM(pLon, pLat, line.lon[0], line.lat[0]);
    const dB = this._dM(pLon, pLat, line.lon[m - 1], line.lat[m - 1]);
    if (dA <= JOIN_M) return this._hit(this.edgeA[e], pt);
    if (dB <= JOIN_M) return this._hit(this.edgeB[e], pt);
    const cum = this._cum(line.lon, line.lat);
    const s = cum[k] + t * (cum[k + 1] - cum[k]);
    const f = cum[m - 1] > 0 ? s / cum[m - 1] : 0;
    const V = this._splitEdge(e, k, pLon, pLat, pEle, f, line);
    return this._hit(V, pt);
  }

  /** Nearest usable node (has a legal outgoing half-edge) passing filterFn, or null. */
  nearestNode(pt, bike = "road", filterFn = null) {
    this._buildGrid();
    const qx = (pt[0] * 1e5 - this._ox) * this.kx;
    const qy = (pt[1] * 1e5 - this._oy) * this.ky;
    const ok = (n) => this._nodeOk(n, bike) && (!filterFn || filterFn(n));
    const g = this._grid;
    let bestN = -1;
    let bestD2 = Infinity;
    const hit = this._ring(g.nodeStart, g.nodeItems, qx, qy, (n) => {
      if (!ok(n)) return Infinity;
      const dx = (this.nodeLon[n] - this._ox) * this.kx - qx;
      const dy = (this.nodeLat[n] - this._oy) * this.ky - qy;
      return dx * dx + dy * dy;
    });
    if (hit) {
      bestN = hit.id;
      bestD2 = hit.d2;
    }
    for (let n = this.N0; n < this.N; n++) {
      if (!ok(n)) continue;
      const dx = (this.nodeLon[n] - this._ox) * this.kx - qx;
      const dy = (this.nodeLat[n] - this._oy) * this.ky - qy;
      const d2 = dx * dx + dy * dy;
      if (d2 < bestD2) {
        bestD2 = d2;
        bestN = n;
      }
    }
    return bestN < 0 ? null : bestN;
  }

  /** Removes every virtual node and edge, restoring the original graph. */
  resetVirtual() {
    this.N = this.N0;
    this.E = this.E0;
    this.vLine.length = 0;
    this.splitFlag.fill(0);
    this.head.set(this.headOrig);
    this.head.fill(-1, this.N0);
  }

  // ---- internals -----------------------------------------------------------

  _link(h, tailNode) {
    this.next[h] = this.head[tailNode];
    this.head[tailNode] = h;
  }

  _cum(lon, lat) {
    const n = lon.length;
    const c = new Float64Array(n);
    for (let i = 1; i < n; i++) {
      c[i] = c[i - 1] + Math.hypot((lon[i] - lon[i - 1]) * this.kx, (lat[i] - lat[i - 1]) * this.ky);
    }
    return c;
  }

  _dM(lon1, lat1, lon2, lat2) {
    return Math.hypot((lon1 - lon2) * this.kx, (lat1 - lat2) * this.ky);
  }

  _hit(node, pt) {
    const lon = this.nodeLon[node];
    const lat = this.nodeLat[node];
    return {
      node,
      distM: this._dM(lon, lat, pt[0] * 1e5, pt[1] * 1e5),
      point: [lon / 1e5, lat / 1e5],
    };
  }

  _nodeOk(n, bike) {
    for (let h = this.head[n]; h !== -1; h = this.next[h]) if (this.legal(h, bike)) return true;
    return false;
  }

  _bestSegment(qx, qy, bike) {
    let e = -1;
    let k = 0;
    let t = 0;
    let bestD2 = Infinity;
    const ox = this._ox;
    const oy = this._oy;
    const kx = this.kx;
    const ky = this.ky;
    // Virtual edges are few, so scan them directly.
    for (let f = this.E0; f < this.E; f++) {
      if (this.splitFlag[f] || !this.legalEdge(f, bike)) continue;
      const L = this.vLine[f - this.E0];
      for (let i = 0; i + 1 < L.lon.length; i++) {
        const d2 = proj(qx, qy, (L.lon[i] - ox) * kx, (L.lat[i] - oy) * ky, (L.lon[i + 1] - ox) * kx, (L.lat[i + 1] - oy) * ky);
        if (d2 < bestD2) {
          bestD2 = d2;
          e = f;
          k = i;
          t = projT;
        }
      }
    }
    const g = this._grid;
    const hit = this._ring(g.segStart, g.segItems, qx, qy, (s) => {
      const f = g.segEdge[s];
      if (this.splitFlag[f] || !this.legalEdge(f, bike)) return Infinity;
      return proj(qx, qy, g.x0[s], g.y0[s], g.x1[s], g.y1[s]);
    });
    if (hit && hit.d2 < bestD2) {
      const s = hit.id;
      proj(qx, qy, g.x0[s], g.y0[s], g.x1[s], g.y1[s]);
      e = g.segEdge[s];
      k = g.segK[s];
      t = projT;
      bestD2 = hit.d2;
    }
    return e < 0 ? null : { e, k, t, d: Math.sqrt(bestD2) };
  }

  /**
   * Expanding ring search over grid cells. visit(id) returns a squared distance
   * (Infinity to reject). Returns {id, d2} or null.
   */
  _ring(cellStart, items, qx, qy, visit) {
    const { nx, ny } = this._grid;
    const cx = clampi(Math.floor(qx / CELL_M), 0, nx - 1);
    const cy = clampi(Math.floor(qy / CELL_M), 0, ny - 1);
    const W = nx * CELL_M;
    const H = ny * CELL_M;
    const outX = qx < 0 ? -qx : qx > W ? qx - W : 0;
    const outY = qy < 0 ? -qy : qy > H ? qy - H : 0;
    const outMin = Math.min(outX, outY);
    let bestId = -1;
    let bestD2 = Infinity;
    const maxR = Math.max(nx, ny);
    for (let r = 0; r <= maxR; r++) {
      for (let y = cy - r; y <= cy + r; y++) {
        if (y < 0 || y >= ny) continue;
        const full = y === cy - r || y === cy + r;
        const step = full ? 1 : 2 * r;
        for (let x = cx - r; x <= cx + r; x += step) {
          if (x < 0 || x >= nx) continue;
          const c = y * nx + x;
          for (let i = cellStart[c], end = cellStart[c + 1]; i < end; i++) {
            const id = items[i];
            const d2 = visit(id);
            if (d2 < bestD2) {
              bestD2 = d2;
              bestId = id;
            }
          }
        }
      }
      // Cells beyond ring r are at least r * CELL_M + outMin away.
      if (bestId >= 0 && Math.sqrt(bestD2) <= r * CELL_M + outMin) break;
    }
    return bestId >= 0 ? { id: bestId, d2: bestD2 } : null;
  }

  _buildGrid() {
    if (this._grid) return;
    const { N0, E0, nodeLon, nodeLat, geomOff, geomX, geomY, edgeA, edgeB } = this;
    let minLon = Infinity;
    let minLat = Infinity;
    let maxLon = -Infinity;
    let maxLat = -Infinity;
    const see = (lo, la) => {
      if (lo < minLon) minLon = lo;
      if (lo > maxLon) maxLon = lo;
      if (la < minLat) minLat = la;
      if (la > maxLat) maxLat = la;
    };
    let S = 0;
    for (let n = 0; n < N0; n++) see(nodeLon[n], nodeLat[n]);
    for (let e = 0; e < E0; e++) {
      S += geomOff[e + 1] - geomOff[e] + 1;
      let x = nodeLon[edgeA[e]];
      let y = nodeLat[edgeA[e]];
      for (let i = geomOff[e]; i < geomOff[e + 1]; i++) {
        x += geomX[i];
        y += geomY[i];
        see(x, y);
      }
    }
    if (minLon === Infinity) minLon = minLat = maxLon = maxLat = 0;
    this._ox = minLon;
    this._oy = minLat;
    const ox = minLon;
    const oy = minLat;
    const kx = this.kx;
    const ky = this.ky;
    const nx = Math.floor(((maxLon - minLon) * kx) / CELL_M) + 1;
    const ny = Math.floor(((maxLat - minLat) * ky) / CELL_M) + 1;
    const nc = nx * ny;

    const segEdge = new Int32Array(S);
    const segK = new Uint32Array(S);
    const x0 = new Float32Array(S);
    const y0 = new Float32Array(S);
    const x1 = new Float32Array(S);
    const y1 = new Float32Array(S);
    let s = 0;
    for (let e = 0; e < E0; e++) {
      const A = edgeA[e];
      const B = edgeB[e];
      const gs = geomOff[e];
      const ge = geomOff[e + 1];
      let x = nodeLon[A];
      let y = nodeLat[A];
      let px = (x - ox) * kx;
      let py = (y - oy) * ky;
      for (let i = gs; i <= ge; i++) {
        if (i < ge) {
          x += geomX[i];
          y += geomY[i];
        } else {
          x = nodeLon[B];
          y = nodeLat[B];
        }
        const qx = (x - ox) * kx;
        const qy = (y - oy) * ky;
        segEdge[s] = e;
        segK[s] = i - gs;
        x0[s] = px;
        y0[s] = py;
        x1[s] = qx;
        y1[s] = qy;
        s++;
        px = qx;
        py = qy;
      }
    }

    const cellX = (v) => clampi(Math.floor(v / CELL_M), 0, nx - 1);
    const cellY = (v) => clampi(Math.floor(v / CELL_M), 0, ny - 1);
    const segStart = new Int32Array(nc + 1);
    for (let i = 0; i < S; i++) {
      const ax = cellX(Math.min(x0[i], x1[i]));
      const bx = cellX(Math.max(x0[i], x1[i]));
      const ay = cellY(Math.min(y0[i], y1[i]));
      const by = cellY(Math.max(y0[i], y1[i]));
      for (let yy = ay; yy <= by; yy++) for (let xx = ax; xx <= bx; xx++) segStart[yy * nx + xx + 1]++;
    }
    for (let c = 0; c < nc; c++) segStart[c + 1] += segStart[c];
    const segItems = new Int32Array(segStart[nc]);
    const fp = segStart.slice(0, nc);
    for (let i = 0; i < S; i++) {
      const ax = cellX(Math.min(x0[i], x1[i]));
      const bx = cellX(Math.max(x0[i], x1[i]));
      const ay = cellY(Math.min(y0[i], y1[i]));
      const by = cellY(Math.max(y0[i], y1[i]));
      for (let yy = ay; yy <= by; yy++) for (let xx = ax; xx <= bx; xx++) segItems[fp[yy * nx + xx]++] = i;
    }

    const nodeStart = new Int32Array(nc + 1);
    const cellOfNode = new Int32Array(N0);
    for (let n = 0; n < N0; n++) {
      const c = cellY((nodeLat[n] - oy) * ky) * nx + cellX((nodeLon[n] - ox) * kx);
      cellOfNode[n] = c;
      nodeStart[c + 1]++;
    }
    for (let c = 0; c < nc; c++) nodeStart[c + 1] += nodeStart[c];
    const nodeItems = new Int32Array(N0);
    const fn = nodeStart.slice(0, nc);
    for (let n = 0; n < N0; n++) nodeItems[fn[cellOfNode[n]]++] = n;

    this._grid = { nx, ny, segEdge, segK, x0, y0, x1, y1, segStart, segItems, nodeStart, nodeItems };
  }

  _growNodes(need) {
    if (need <= this.nodeCap) return;
    const cap = Math.max(need, this.nodeCap * 2);
    this.nodeLon = cp(Int32Array, this.nodeLon, cap);
    this.nodeLat = cp(Int32Array, this.nodeLat, cap);
    this.nodeEle = cp(Int16Array, this.nodeEle, cap);
    this.nodeMajor = cp(Uint8Array, this.nodeMajor, cap);
    this.head = cp(Int32Array, this.head, cap).fill(-1, this.nodeCap);
    this.nodeCap = cap;
  }

  _growEdges(need) {
    if (need <= this.edgeCap) return;
    const cap = Math.max(need, this.edgeCap * 2);
    this.edgeA = cp(Uint32Array, this.edgeA, cap);
    this.edgeB = cp(Uint32Array, this.edgeB, cap);
    this.edgeLen = cp(Float32Array, this.edgeLen, cap);
    this.edgeClimbF = cp(Uint16Array, this.edgeClimbF, cap);
    this.edgeClimbB = cp(Uint16Array, this.edgeClimbB, cap);
    this.edgeFlags = cp(Uint16Array, this.edgeFlags, cap);
    this.edgeName = cp(Uint32Array, this.edgeName, cap);
    this.parents = cp(Int32Array, this.parents, cap);
    this.splitFlag = cp(Uint8Array, this.splitFlag, cap);
    this.next = cp(Int32Array, this.next, 2 * cap).fill(-1, 2 * this.edgeCap);
    this.edgeCap = cap;
  }

  /** Splits edge e at point k/t into two virtual edges meeting at a new virtual node. */
  _splitEdge(e, k, pLon, pLat, pEle, f, line) {
    const lonI = Math.round(pLon);
    const latI = Math.round(pLat);
    this._growNodes(this.N + 1);
    this._growEdges(this.E + 2);
    const V = this.N++;
    this.nodeLon[V] = lonI;
    this.nodeLat[V] = latI;
    this.nodeEle[V] = Math.round(pEle * 10);
    this.nodeMajor[V] = 0;

    const A = this.edgeA[e];
    const B = this.edgeB[e];
    const e1 = this.E;
    const e2 = e1 + 1;
    this.E += 2;
    const flags = this.edgeFlags[e];
    const name = this.edgeName[e];
    const par = this.parents[e];
    const L = this.edgeLen[e];
    const cF = this.edgeClimbF[e];
    const cB = this.edgeClimbB[e];
    const cF1 = Math.round(cF * f);
    const cB1 = Math.round(cB * f);

    this.edgeA[e1] = A;
    this.edgeB[e1] = V;
    this.edgeLen[e1] = L * f;
    this.edgeClimbF[e1] = cF1;
    this.edgeClimbB[e1] = cB1;
    this.edgeA[e2] = V;
    this.edgeB[e2] = B;
    this.edgeLen[e2] = L * (1 - f);
    this.edgeClimbF[e2] = cF - cF1;
    this.edgeClimbB[e2] = cB - cB1;
    for (const x of [e1, e2]) {
      this.edgeFlags[x] = flags;
      this.edgeName[x] = name;
      this.parents[x] = par;
      this.splitFlag[x] = 0;
    }
    this.splitFlag[e] = 1;

    const { lon, lat, ele } = line;
    this.vLine[e1 - this.E0] = {
      lon: [...lon.slice(0, k + 1), lonI],
      lat: [...lat.slice(0, k + 1), latI],
      ele: [...ele.slice(0, k + 1), pEle],
    };
    this.vLine[e2 - this.E0] = {
      lon: [lonI, ...lon.slice(k + 1)],
      lat: [latI, ...lat.slice(k + 1)],
      ele: [pEle, ...ele.slice(k + 1)],
    };
    this._link(2 * e1, A);
    this._link(2 * e1 + 1, V);
    this._link(2 * e2, V);
    this._link(2 * e2 + 1, B);
    return V;
  }
}
