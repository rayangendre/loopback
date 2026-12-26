/**
 * A* and Dijkstra over the half-edge graph, with reusable typed-array scratch space
 * (generation stamps) and a binary heap in typed arrays.
 */
import { edgeCost } from "./cost.js";

const HEUR_FACTOR = 0.999;

function scratchFor(graph) {
  let sc = graph._scratch;
  const cap = graph.nodeCap;
  if (!sc || sc.cap < cap) {
    sc = graph._scratch = {
      cap,
      stamp: 0,
      gen: new Uint32Array(cap),
      closed: new Uint32Array(cap),
      g: new Float64Array(cap),
      lenT: new Float64Array(cap),
      hh: new Int32Array(cap),
      hk: new Float64Array(4096),
      hv: new Int32Array(4096),
      size: 0,
    };
  }
  return sc;
}

function nextStamp(sc) {
  sc.stamp++;
  if (sc.stamp >= 0xfffffff0) {
    sc.gen.fill(0);
    sc.closed.fill(0);
    sc.stamp = 1;
  }
  return sc.stamp;
}

function heapPush(sc, key, val) {
  if (sc.size === sc.hk.length) {
    const hk = new Float64Array(sc.size * 2);
    const hv = new Int32Array(sc.size * 2);
    hk.set(sc.hk);
    hv.set(sc.hv);
    sc.hk = hk;
    sc.hv = hv;
  }
  const hk = sc.hk;
  const hv = sc.hv;
  let i = sc.size++;
  while (i > 0) {
    const p = (i - 1) >> 1;
    if (hk[p] <= key) break;
    hk[i] = hk[p];
    hv[i] = hv[p];
    i = p;
  }
  hk[i] = key;
  hv[i] = val;
}

function heapPop(sc) {
  const hk = sc.hk;
  const hv = sc.hv;
  const top = hv[0];
  const n = --sc.size;
  if (n === 0) return top;
  const key = hk[n];
  const val = hv[n];
  let i = 0;
  for (;;) {
    let c = 2 * i + 1;
    if (c >= n) break;
    if (c + 1 < n && hk[c + 1] < hk[c]) c++;
    if (hk[c] >= key) break;
    hk[i] = hk[c];
    hv[i] = hv[c];
    i = c;
  }
  hk[i] = key;
  hv[i] = val;
  return top;
}

function search(graph, from, to, w, opts, useHeur) {
  if (from === to) return { halfEdges: [], cost: 0, lenM: 0 };
  const sc = scratchFor(graph);
  const st = nextStamp(sc);
  const { gen, closed, g, hh } = sc;
  const mult = opts.mult ?? null;
  const multMap = mult instanceof Map ? mult : null;
  const forbid = opts.forbidHalfEdge ?? -1;
  const maxCost = opts.maxCost ?? Infinity;
  const turnM = w.turnM || 0;
  const hk = HEUR_FACTOR * (opts.greed || 1);
  const lon = graph.nodeLon;
  const lat = graph.nodeLat;
  const kx = graph.kxMin;
  const ky = graph.ky;
  const tx = lon[to] * kx;
  const ty = lat[to] * ky;
  const hf = (n) => {
    if (!useHeur) return 0;
    const dx = lon[n] * kx - tx;
    const dy = lat[n] * ky - ty;
    return Math.sqrt(dx * dx + dy * dy) * hk;
  };

  sc.size = 0;
  gen[from] = st;
  g[from] = 0;
  hh[from] = -1;
  heapPush(sc, hf(from), from);
  let found = false;
  while (sc.size > 0) {
    const n = heapPop(sc);
    if (closed[n] === st) continue;
    closed[n] = st;
    if (n === to) {
      found = true;
      break;
    }
    const gn = g[n];
    for (let h = graph.head[n]; h !== -1; h = graph.next[h]) {
      if (h === forbid && n === from) continue;
      let c = edgeCost(graph, h, w);
      if (c === Infinity) continue;
      if (multMap) {
        const m = multMap.get(graph.parents[h >> 1]);
        if (m !== undefined) c *= m;
      } else if (mult) {
        const m = mult[graph.parents[h >> 1]];
        if (m !== undefined) c *= m;
      }
      const nb = h & 1 ? graph.edgeA[h >> 1] : graph.edgeB[h >> 1];
      if (closed[nb] === st) continue;
      // Optional: w.turnM metres per real turn. One label per node, so this is a close approximation.
      if (turnM && hh[n] !== -1 && graph.turnAngle(hh[n], h) > 45) c += turnM;
      const ng = gn + c;
      if (ng > maxCost) continue;
      if (gen[nb] !== st || ng < g[nb]) {
        gen[nb] = st;
        g[nb] = ng;
        hh[nb] = h;
        heapPush(sc, ng + hf(nb), nb);
      }
    }
  }
  if (!found) return null;
  const halfEdges = [];
  let lenM = 0;
  let n = to;
  while (n !== from) {
    const h = hh[n];
    halfEdges.push(h);
    lenM += graph.len(h);
    n = graph.tail(h);
  }
  halfEdges.reverse();
  return { halfEdges, cost: g[to], lenM };
}

/**
 * @returns {{halfEdges:number[], cost:number, lenM:number}|null}
 * opts: greed (default 1 = exact; above 1 searches less and may cost up to that factor more), mult (Map or array indexed by parent edge, values >= 1), forbidHalfEdge, maxCost.
 * Heuristic: straight-line metres * 0.999.
 */
export function astar(graph, from, to, w, opts = {}) {
  return search(graph, from, to, w, opts, true);
}

export function dijkstra(graph, from, to, w, opts = {}) {
  return search(graph, from, to, w, opts, false);
}

/**
 * Best-cost tree from `from`, not expanding past maxLenM metres of route.
 * The returned lenM(node) and path(node) read scratch space, so they are valid
 * only until the next search on this graph.
 */
export function reach(graph, from, w, maxLenM) {
  const turnM = w.turnM || 0;
  const sc = scratchFor(graph);
  const st = nextStamp(sc);
  const { gen, closed, g, hh, lenT } = sc;
  sc.size = 0;
  gen[from] = st;
  g[from] = 0;
  lenT[from] = 0;
  hh[from] = -1;
  heapPush(sc, 0, from);
  const settled = [];
  while (sc.size > 0) {
    const n = heapPop(sc);
    if (closed[n] === st) continue;
    closed[n] = st;
    settled.push(n);
    const gn = g[n];
    const ln = lenT[n];
    for (let h = graph.head[n]; h !== -1; h = graph.next[h]) {
      let c = edgeCost(graph, h, w);
      if (c === Infinity) continue;
      const nl = ln + graph.len(h);
      if (nl > maxLenM) continue;
      const nb = graph.head_(h);
      if (closed[nb] === st) continue;
      if (turnM && hh[n] !== -1 && graph.turnAngle(hh[n], h) > 45) c += turnM;
      const ng = gn + c;
      if (gen[nb] !== st || ng < g[nb]) {
        gen[nb] = st;
        g[nb] = ng;
        lenT[nb] = nl;
        hh[nb] = h;
        heapPush(sc, ng, nb);
      }
    }
  }
  return {
    nodes: Int32Array.from(settled),
    lenM: (n) => (gen[n] === st ? lenT[n] : Infinity),
    path: (n) => {
      if (gen[n] !== st) return null;
      const hs = [];
      let m = n;
      while (m !== from) {
        const h = hh[m];
        hs.push(h);
        m = graph.tail(h);
      }
      return hs.reverse();
    },
  };
}
