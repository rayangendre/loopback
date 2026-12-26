// engine/shapes.js: ride shapes (loop, out and back, one way) with pass-through points.
// Plain ES module, no DOM. Works on the graph from graph.js and the cost model from cost.js.
import {makeWeights} from './cost.js';
import {astar, reach} from './search.js';
import {rideTimes} from './speed.js';

/** Scoring weights for finished candidates. Each term is 0..1, lower is better. */
export const SCORE = {target: 1.5, stress: 4, repeat: 1.5, turns: 1, hills: 1, place: 1};
/** Allowed relative error from the target. */
export const TOL = 0.07;
/** Snap distance above which a point is refused. */
export const SNAP_MAX_M = 300;
/** The same limit for waypoints the engine makes up. */
const MADE_MAX_M = 15000;
/** A loop may not repeat more of itself than this. */
const LOOP_REPEAT_MAX = 0.3;
/** Loops are generated and scored, so their legs need not be exact: this searches far fewer roads. */
const LOOP_GREED = 1.3;
/** Delay added per major junction (traffic signal or major junction), seconds. */
export const JUNCTION_DELAY_S = 8;
export const LIMITS = {loopReuse: 4, altPenalty: 1.5, altLonger: 1.4, maxRoutes: 3, placeNearM: 400, candidates: 24, pool: 20, rounds: 4};
/** Metres of cost per turn while building rides. Without it, routes zigzag through side streets. */
const TURN_COST_M = 120;
const OVERLAP_MAX = {loop: 0.5, outback: 0.5, oneway: 0.6};
const SHAPE_WORD = {loop: 'loop', outback: 'out and back', oneway: 'one way ride'};
const M_PER_MILE = 1609.344;
const SURF = ['paved', 'good', 'rough', 'unknown'];
const META = new WeakMap();

/**
 * Let waiting messages (such as cancel) in. Not setTimeout: browsers stretch it to 50 ms or more for quiet
 * pages and in low power mode, and a search does this for every candidate.
 */
const macrotask = (() => {
  if (typeof setImmediate === 'function') return (fn) => setImmediate(fn); // Node
  const ch = new MessageChannel(), queue = [];
  ch.port1.onmessage = () => queue.shift()();
  return (fn) => { queue.push(fn); ch.port2.postMessage(0); };
})();
const tick = () => new Promise(macrotask);

function haversine(a, b) {
  const R = 6371008.8, k = Math.PI / 180;
  const dLat = (b[1] - a[1]) * k, dLon = (b[0] - a[0]) * k;
  const s = Math.sin(dLat / 2) ** 2 + Math.cos(a[1] * k) * Math.cos(b[1] * k) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(s)));
}
function bearing(a, b) {
  const k = Math.PI / 180;
  const y = Math.sin((b[0] - a[0]) * k) * Math.cos(b[1] * k);
  const x = Math.cos(a[1] * k) * Math.sin(b[1] * k) - Math.sin(a[1] * k) * Math.cos(b[1] * k) * Math.cos((b[0] - a[0]) * k);
  return (Math.atan2(y, x) / k + 360) % 360;
}
/** Point dM metres from p along compass bearing brg (0 = north). */
function offsetPt(p, dM, brg) {
  const k = Math.PI / 180;
  return [p[0] + (dM * Math.sin(brg * k)) / (111320 * Math.cos(p[1] * k)), p[1] + (dM * Math.cos(brg * k)) / 111320];
}
/** Signed heading change in degrees, (-180, 180]; positive is clockwise (right). */
const angleChange = (from, to) => ((((to - from) % 360) + 540) % 360) - 180;
const nodePos = (g, n) => [g.nodeLon[n] / 1e5, g.nodeLat[n] / 1e5];
const milesText = (m) => { const v = m / M_PER_MILE; return (v < 10 ? v.toFixed(1) : String(Math.round(v))) + ' miles'; };

function nearestPlace(places, pt, maxM = Infinity, kinds = null) {
  let best = null, bd = Infinity;
  for (const p of places) {
    if (kinds && !kinds.includes(p.k)) continue;
    const d = haversine(pt, p.p);
    if (d < bd) { bd = d; best = p; }
  }
  return best && bd <= maxM ? {place: best, distM: bd} : null;
}

function junctionDegree(g, n) {
  let c = 0;
  for (let h = g.head[n]; h !== -1; h = g.next[h]) if (g.allowed(h) || g.allowed(h ^ 1)) c++;
  return c;
}
function turnType(c) {
  const ac = Math.abs(c), side = c > 0 ? 'right' : 'left';
  if (ac >= 150) return 'u-turn';
  if (ac >= 100) return 'sharp ' + side;
  if (ac > 35) return side;
  return 'slight ' + side;
}

/** Hysteresis climb totals over eles[a..b]; a climb counts only after it rises more than T metres. */
function climbStats(eles, cum, a, b, T = 3) {
  let climbM = 0, descM = 0; const climbs = [];
  if (b <= a) return {climbM, descM, climbs};
  const piv = [a]; let dir = 0, ext = a;
  for (let i = a + 1; i <= b; i++) {
    const e = eles[i];
    if (dir === 0) {
      if (e - eles[a] > T) { dir = 1; ext = i; } else if (eles[a] - e > T) { dir = -1; ext = i; }
    } else if (dir === 1) {
      if (e >= eles[ext]) ext = i;
      else if (eles[ext] - e > T) { piv.push(ext); dir = -1; ext = i; }
    } else {
      if (e <= eles[ext]) ext = i;
      else if (e - eles[ext] > T) { piv.push(ext); dir = 1; ext = i; }
    }
  }
  if (dir !== 0 && piv[piv.length - 1] !== ext) piv.push(ext);
  for (let k = 1; k < piv.length; k++) {
    const p = piv[k - 1], q = piv[k], d = eles[q] - eles[p];
    if (d > 0) {
      climbM += d;
      climbs.push({startM: cum[p], endM: cum[q], gainM: d, avgGrade: cum[q] > cum[p] ? d / (cum[q] - cum[p]) : 0});
    } else descM -= d;
  }
  return {climbM, descM, climbs};
}
/** Point at metre d along the route. */
function pointAt(coords, cum, d) {
  let lo = 0, hi = cum.length - 1;
  while (hi - lo > 1) { const m = (lo + hi) >> 1; if (cum[m] <= d) lo = m; else hi = m; }
  const f = cum[hi] > cum[lo] ? Math.min(1, Math.max(0, (d - cum[lo]) / (cum[hi] - cum[lo]))) : 0;
  return [coords[lo][0] + f * (coords[hi][0] - coords[lo][0]), coords[lo][1] + f * (coords[hi][1] - coords[lo][1])];
}
const TURN_LOOK_M = 28, TURN_MERGE_M = 45;
/**
 * Turns a rider needs to be told about. Junctions closer than TURN_MERGE_M are one manoeuvre, and the
 * heading is measured well before and after it, so kerb ramps and crossing jogs do not count.
 */
function findTurns(g, hs, nodeSeq, coordIdx, coords, cum) {
  const total = cum[cum.length - 1], groups = [];
  for (let k = 1; k < hs.length; k++) {
    const uTurn = hs[k] === (hs[k - 1] ^ 1);
    if (!uTurn && junctionDegree(g, nodeSeq[k]) < 3) continue;
    const d = cum[coordIdx[k]], last = groups[groups.length - 1];
    if (last && !uTurn && !last.uTurn && d - last.d0 <= TURN_MERGE_M) { last.k1 = k; last.d1 = d; }
    else groups.push({k0: k, k1: k, d0: d, d1: d, uTurn});
  }
  const named = (k, step) => { // name in force around the junction, skipping short unnamed links
    let m = 0;
    for (let j = k; j >= 0 && j < hs.length && m < 80; j += step) { const nm = g.name(hs[j]); if (nm) return nm; m += g.len(hs[j]); }
    return '';
  };
  const turns = [];
  for (const q of groups) {
    const i = coordIdx[q.k0], nextName = named(q.k1, 1);
    if (q.uTurn) { turns.push({i, type: 'u-turn', road: nextName, distM: q.d0}); continue; }
    const a = pointAt(coords, cum, Math.max(0, q.d0 - TURN_LOOK_M)), b = pointAt(coords, cum, q.d0);
    const c = pointAt(coords, cum, q.d1), e = pointAt(coords, cum, Math.min(total, q.d1 + TURN_LOOK_M));
    if (haversine(a, b) < 3 || haversine(c, e) < 3) continue;
    const turn = angleChange(bearing(a, b), bearing(c, e)), ac = Math.abs(turn);
    const changed = named(q.k0 - 1, -1) !== nextName;
    if (!(ac > (changed ? 25 : 50))) continue;
    turns.push({i, type: turnType(turn), road: nextName, distM: q.d0});
  }
  return turns;
}

export const ROAD_TYPES = ['Bike path', 'Trail', 'Quiet street', 'Minor road', 'Main road'];
export const SURFACE_TYPES = ['Paved', 'Smooth gravel', 'Rough', 'Not mapped'];
/** Road type of a half-edge, from its map class and how busy it is. */
function roadType(g, h) {
  const c = g.cls(h);
  if (c === 0 || c === 2) return 0;
  if (c === 1 || c === 3) return 1;
  if (c <= 7 || c === 12) return g.stress(h) <= 2 ? 2 : 3;
  return c === 8 ? 3 : 4;
}
/** Signals closer together than this are one set of lights. */
const SIGNAL_GAP_M = 40;
const STEEP_M = 150;

/** What the Overview shows, and the per-point series the elevation strip is coloured by. */
function describeRoute(g, hs, nodeSeq, coordIdx, coords, cum, movingT) {
  const n = coords.length, total = cum[n - 1] || 0;
  const road = new Array(n).fill(0), surface = new Array(n).fill(0), nameAt = new Array(n).fill(0);
  const names = [], nameId = new Map(), typeM = ROAD_TYPES.map(() => 0);
  hs.forEach((h, k) => {
    const t = roadType(g, h), s = g.surface(h), nm = g.name(h) || '';
    if (!nameId.has(nm)) { nameId.set(nm, names.length); names.push(nm); }
    typeM[t] += g.len(h);
    for (let i = coordIdx[k]; i <= coordIdx[k + 1]; i++) { road[i] = t; surface[i] = s; nameAt[i] = nameId.get(nm); }
  });
  let lights = null;
  if (g.hasSignals()) {
    lights = 0;
    let last = -Infinity;
    for (let k = 0; k < nodeSeq.length; k++) {
      if (!(g.nodeMajor[nodeSeq[k]] & 2)) continue;
      const d = cum[coordIdx[k]];
      if (d - last > SIGNAL_GAP_M) lights++;
      last = d;
    }
  }
  // Steepest uphill over any stretch of 150 m.
  let steepest = 0, high = -Infinity, a = 0;
  for (let i = 0; i < n; i++) {
    if (coords[i][2] > high) high = coords[i][2];
    while (a + 1 < i && cum[i] - cum[a + 1] >= STEEP_M) a++;
    const run = cum[i] - cum[a];
    if (run >= STEEP_M) {
      // The point 150 m back, between two mapped points.
      const over = run - STEEP_M, seg = cum[a + 1] - cum[a];
      const e0 = coords[a][2] + (seg > 0 ? Math.min(1, over / seg) : 0) * (coords[a + 1][2] - coords[a][2]);
      steepest = Math.max(steepest, (coords[i][2] - e0) / STEEP_M);
    }
  }
  const moving = n ? movingT[n - 1] : 0;
  return {
    perPoint: {road, roadLabels: ROAD_TYPES, surface, surfaceLabels: SURFACE_TYPES, name: nameAt, names},
    stats: {
      avgMovingMph: moving > 0 ? total / moving / 0.44704 : null,
      steepest150Pct: total >= STEEP_M ? steepest * 100 : null,
      highPointM: n ? high : null,
      trafficLights: lights,
      roadTypes: ROAD_TYPES.map((label, i) => ({label, type: i, distM: typeM[i]})).filter((r) => r.distM > 0),
    },
  };
}

/** Name each climb after the road that covers most of it. Climbs on unnamed paths stay unnamed. */
function nameClimbs(climbs, pp, cum) {
  for (const c of climbs) {
    const m = new Map();
    for (let i = 1; i < cum.length; i++) {
      if (cum[i] <= c.startM || cum[i] > c.endM) continue;
      const nm = pp.names[pp.name[i]];
      if (nm) m.set(nm, (m.get(nm) || 0) + cum[i] - cum[i - 1]);
    }
    let best = null, d = 0;
    for (const [nm, v] of m) if (v > d) { best = nm; d = v; }
    c.name = best;
  }
  return climbs;
}

/** Build the full route object from a list of half-edges (must be a connected walk). */
function makeRoute(ctx, hs, o = {}) {
  const g = ctx.g;
  if (!hs || !hs.length) return null;
  const coords = [], coordIdx = [0], nodeSeq = [g.tail(hs[0])];
  for (let k = 0; k < hs.length; k++) {
    const pts = g.coords(hs[k]);
    for (let j = coords.length ? 1 : 0; j < pts.length; j++) coords.push(pts[j]);
    coordIdx.push(coords.length - 1);
    nodeSeq.push(g.head_(hs[k]));
  }
  const n = coords.length;
  const cumH = new Float64Array(n);
  for (let i = 1; i < n; i++) cumH[i] = cumH[i - 1] + haversine(coords[i - 1], coords[i]);

  let distM = 0, assumedM = 0, repeatM = 0, oneWayViolations = 0;
  const parts = [], seen = new Set();
  const stressM = [0, 0, 0, 0], surfaceM = {paved: 0, good: 0, rough: 0, unknown: 0};
  for (const h of hs) {
    const L = g.len(h), p = g.parent(h >> 1);
    distM += L; parts.push([p, L]);
    if (!g.allowed(h)) oneWayViolations++;
    stressM[g.stress(h) - 1] += L;
    surfaceM[SURF[g.surface(h)]] += L;
    if (g.edgeFlags[h >> 1] & 64) assumedM += L;
    if (seen.has(p)) repeatM += L; else seen.add(p);
  }
  // Geometry is interpolated from the same edges; scale cumulative metres to the edge-length total.
  const scale = cumH[n - 1] > 0 ? distM / cumH[n - 1] : 1;
  const cum = Array.from(cumH, (v) => v * scale);

  // rideTimes returns cumulative seconds; keep per-point segment seconds so sums and splits are simple.
  const segSurf = new Uint8Array(Math.max(n, 1));
  for (let k = 0; k < hs.length; k++) {
    const s = g.surface(hs[k]);
    for (let i = coordIdx[k]; i < coordIdx[k + 1]; i++) segSurf[i] = s;
  }
  const cumT = rideTimes(coords, cum, {flatMph: ctx.flatMph, surfaceAt: (i) => segSurf[i] || 0});
  const delay = new Float64Array(n);
  for (let k = 1; k < hs.length; k++) if (g.nodeMajor[nodeSeq[k]] > 0) delay[coordIdx[k]] += JUNCTION_DELAY_S;
  // times[i] is cumulative seconds from the start, junction delays included.
  const times = new Array(n);
  let waited = 0;
  for (let i = 0; i < n; i++) { waited += delay[i]; times[i] = cumT[i] + waited; }
  const timeS = n ? times[n - 1] : 0;

  const turns = findTurns(ctx.g, hs, nodeSeq, coordIdx, coords, cum);

  const roads = [];
  for (const h of hs) {
    const nm = g.name(h), L = g.len(h), last = roads[roads.length - 1];
    if (last && last.name === nm) last.distM += L; else roads.push({name: nm, distM: L});
  }

  const {perPoint, stats} = describeRoute(g, hs, nodeSeq, coordIdx, coords, cum, cumT);

  const eles = coords.map((c) => c[2]);
  const whole = climbStats(eles, cum, 0, n - 1);

  let out = null, back = null, turnaround = null, turnBrg = null, placeNamed = false;
  if (o.splitAt != null && o.splitAt > 0) {
    const ci = coordIdx[o.splitAt];
    const oc = climbStats(eles, cum, 0, ci), bc = climbStats(eles, cum, ci, n - 1);
    out = {climbM: oc.climbM, timeS: times[ci]};
    back = {climbM: bc.climbM, timeS: timeS - times[ci]};
    whole.climbM = oc.climbM + bc.climbM; // the legs shown on the card must add up to the total
    whole.descM = oc.descM + bc.descM;
    const tp = nearestPlace(ctx.places, coords[ci], LIMITS.placeNearM);
    placeNamed = !!tp;
    turnaround = {i: ci, name: tp ? tp.place.n : (g.name(hs[o.splitAt - 1]) || null)};
    turnBrg = bearing(ctx.start, coords[ci]);
  }

  const viaIdx = [];
  let pos = 0;
  for (const vn of o.viaNodes || []) {
    let k = pos;
    while (k < nodeSeq.length && nodeSeq[k] !== vn) k++;
    if (k < nodeSeq.length) { viaIdx.push(coordIdx[k]); pos = k + 1; } else viaIdx.push(null);
  }

  const route = {
    id: null, shape: ctx.shape, name: null, coords, cum, times, distM,
    climbM: whole.climbM, descM: whole.descM, timeS,
    stressM, surfaceM, assumedM, repeatedFrac: distM > 0 ? repeatM / distM : 0,
    turns, roads, climbs: nameClimbs(whole.climbs.filter((c) => c.gainM >= 15 && c.avgGrade >= 0.015), perPoint, cum), perPoint, stats, turnaround, out, back, viaIdx,
    notes: [...(o.notes || [])],
    // edgeParts: [parent edge id, metres] per half-edge. halfEdges uses ids of virtual edges, which are only
    // valid until the next search; oneWayViolations is checked while they are live.
    halfEdges: hs, edgeParts: parts, oneWayViolations,
  };
  META.set(route, {
    parts, keyParts: o.splitAt != null ? parts.slice(0, o.splitAt) : parts,
    turnBrg, placeNamed,
  });
  return route;
}
const keyParts = (r) => META.get(r).keyParts;
const partsOf = (r) => META.get(r).parts;

/** Share of the length (by parent edge) that is already in the used set. */
function sharedShare(parts, used) {
  let tot = 0, sh = 0;
  for (const [p, L] of parts) { tot += L; if (used.has(p)) sh += L; }
  return tot > 0 ? sh / tot : 0;
}

/** Remove immediate back-and-forth sections (h then its reverse, nested). Never cancel a turnaround at a protected node. */
function trimSpurs(g, hs, protect) {
  const out = [];
  for (const h of hs) {
    const top = out.length ? out[out.length - 1] : undefined;
    if (top !== undefined && top === (h ^ 1) && !protect.has(g.tail(h))) out.pop();
    else out.push(h);
  }
  return out;
}

/**
 * Snap points fresh (resets virtual nodes first). Returns node ids, or null if any point is too far.
 * isMade(i) marks points the engine made up: those may move a long way, so one that lands in the bay or
 * the ocean moves to the shore.
 */
function freshNodes(ctx, pts, isMade = null) {
  ctx.g.resetVirtual();
  const nodes = [];
  for (let i = 0; i < pts.length; i++) {
    const s = ctx.g.snap(pts[i], ctx.bike);
    if (!s || s.distM > (isMade && isMade(i) ? MADE_MAX_M : SNAP_MAX_M)) return null;
    nodes.push(s.node);
  }
  return nodes;
}

/** Walk the nodes in order with A* legs. Mult is indexed by parent edge; reuse multiplies edges used so far. */
function chain(ctx, nodes, mult, reuse) {
  const g = ctx.g, hs = [];
  let prev = -1;
  for (let i = 0; i + 1 < nodes.length; i++) {
    const from = nodes[i], to = nodes[i + 1];
    if (from === to) { prev = -1; continue; }
    const forbid = i > 0 && prev >= 0 ? prev ^ 1 : undefined;
    // No U-turn at a pass-through point, unless the point is a dead end and the only way on is back.
    let r = astar(g, from, to, ctx.w, {mult: mult || undefined, forbidHalfEdge: forbid, greed: reuse ? LOOP_GREED : 1});
    if (!r && forbid !== undefined) r = astar(g, from, to, ctx.w, {mult: mult || undefined, greed: reuse ? LOOP_GREED : 1});
    if (!r) return null;
    for (const h of r.halfEdges) {
      hs.push(h);
      if (reuse && mult) mult[g.parent(h >> 1)] *= reuse;
    }
    prev = r.halfEdges[r.halfEdges.length - 1];
  }
  return hs;
}

/**
 * Return walk for an out and back. Every road that was not ridden on the way out costs RETURN_OFF times
 * more, so the search keeps to the outbound roads and leaves them only where a one-way street forces it,
 * once per blocked stretch instead of once per blocked edge.
 */
const RETURN_OFF = 4;
function returnPath(ctx, out) {
  const g = ctx.g;
  if (out.every((h) => g.allowed(h ^ 1))) return out.map((h) => h ^ 1).reverse();
  const mult = ctx.returnMult || (ctx.returnMult = new Float32Array(ctx.mult.length));
  mult.fill(RETURN_OFF);
  for (const h of out) mult[g.parent(h >> 1)] = 1;
  const r = astar(g, g.head_(out[out.length - 1]), g.tail(out[0]), {...ctx.w, turnM: 0}, {mult});
  return r && r.halfEdges;
}

/** Route through nodes (optionally closed back to the first), with trimming for loops. */
function pathRoute(ctx, nodes, userVias, o = {}) {
  const seq = o.closed ? [...nodes, nodes[0]] : nodes;
  if (o.base) ctx.mult.set(o.base); else if (o.closed) ctx.mult.fill(1);
  const hs0 = chain(ctx, seq, ctx.mult, o.reuse || null);
  if (!hs0) return null;
  const hs = o.closed ? trimSpurs(ctx.g, hs0, new Set(userVias)) : hs0;
  return makeRoute(ctx, hs, {viaNodes: userVias, notes: o.notes});
}

/** One candidate whose length is tuned by a parameter p. */
const tunable = (p, build) => ({p, build, lo: null, hi: null, best: null, done: false, dead: false});

function stepTunable(ctx, c) {
  const tgt = ctx.tgtVal;
  const route = c.build(c.p);
  if (!route || !(c.p > 0)) {
    // Points off the road network: shrink the parameter a little and try again, a few times.
    c.fails = (c.fails || 0) + 1;
    if (c.best || c.fails >= 3) { if (c.best) c.done = true; else c.dead = true; return; }
    c.p *= 0.8;
    return;
  }
  const v = ctx.measure(route), err = (v - tgt) / tgt;
  if (!(v > 0)) { c.done = true; return; }
  if (!c.best || Math.abs(err) < Math.abs(c.best.err)) c.best = {route, err};
  if (Math.abs(err) <= TOL) { c.done = true; return; }
  if (v < tgt) { if (!c.lo || v > c.lo.v) c.lo = {p: c.p, v}; }
  else if (!c.hi || v < c.hi.v) c.hi = {p: c.p, v};
  let p;
  if (c.lo && c.hi && c.hi.v !== c.lo.v) {
    const lo = Math.min(c.lo.p, c.hi.p), hi = Math.max(c.lo.p, c.hi.p);
    if (hi - lo < 1e-3 * hi) { c.done = true; return; }
    p = c.lo.p + ((tgt - c.lo.v) * (c.hi.p - c.lo.p)) / (c.hi.v - c.lo.v);
    p = Math.min(hi - 1e-3 * hi, Math.max(lo + 1e-3 * hi, p));
  } else {
    p = c.p * (tgt / v);
    p = Math.min(c.p * 2, Math.max(c.p * 0.5, p));
  }
  c.p = p;
}

/** Cheap pass over all candidates, then refine the best pool for the remaining rounds. */
async function tuneAll(ctx, cands) {
  for (const c of cands) {
    if (ctx.shouldStop()) return [];
    await tick();
    stepTunable(ctx, c);
  }
  for (let round = 2; round <= LIMITS.rounds; round++) {
    const live = cands.filter((c) => !c.done && !c.dead && c.best)
      .sort((a, b) => Math.abs(a.best.err) - Math.abs(b.best.err)).slice(0, LIMITS.pool);
    if (!live.length) break;
    for (const c of live) {
      if (ctx.shouldStop()) return [];
      await tick();
      stepTunable(ctx, c);
    }
  }
  return cands.filter((c) => c.best && Math.abs(c.best.err) <= TOL)
    .map((c) => ({route: c.best.route, err: c.best.err}));
}

/** Detour candidates: insert one generated point in the longest gap of seq, 12 bearings. */
function detourTunables(ctx, seq, baseM, build) {
  let j = 0, gl = -1;
  for (let k = 0; k + 1 < seq.length; k++) {
    const d = haversine(seq[k], seq[k + 1]);
    if (d > gl) { gl = d; j = k; }
  }
  const a = seq[j], b = seq[j + 1], mid = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
  const need = Math.max(0, ctx.tgtM - baseM);
  const d0 = Math.max(100, Math.sqrt(Math.max(0, ((need + gl) / 2) ** 2 - (gl / 2) ** 2)));
  const out = [];
  for (let i = 0; i < 12; i++) {
    const brg = i * 30;
    out.push(tunable(d0, (d) => {
      const ps = seq.slice();
      ps.splice(j + 1, 0, offsetPt(mid, d, brg));
      return build(ps, j + 1);
    }));
  }
  return out;
}

async function loopCands(ctx) {
  if (ctx.tgtM == null) return {error: 'Set a distance or time for the loop.'};
  const start = ctx.start;
  if (!ctx.via.length) {
    const s0 = ctx.tgtM / (3 * 1.3);
    const cands = [];
    // Each bearing is tried clockwise and anticlockwise.
    for (const spread of [60, 95]) for (let b = 0; b < 12; b++) for (const o of [1, -1]) {
      const brg = b * 30;
      cands.push(tunable(s0, (s) => {
        const nodes = freshNodes(ctx, [start, offsetPt(start, s, brg), offsetPt(start, s, brg + spread * o)], (i) => i > 0);
        return nodes ? pathRoute(ctx, nodes, [], {closed: true, reuse: LIMITS.loopReuse}) : null;
      }));
    }
    // Long thin loops through one far point: the only kind that fits a coast or a peninsula.
    for (let b = 0; b < 16; b++) cands.push(tunable(ctx.tgtM / (2 * 1.35), (s) => {
      const nodes = freshNodes(ctx, [start, offsetPt(start, s, b * 22.5)], (i) => i > 0);
      return nodes ? pathRoute(ctx, nodes, [], {closed: true, reuse: LIMITS.loopReuse}) : null;
    }));
    const list = (await tuneAll(ctx, cands)).filter((c) => c.route.repeatedFrac <= LOOP_REPEAT_MAX);
    return {list};
  }
  // Pass-through points: start -> points -> start, in order.
  const userNodes = freshNodes(ctx, [start, ...ctx.via]);
  if (!userNodes) return {error: 'A point is not near a road this bike can use.'};
  const base = pathRoute(ctx, userNodes, userNodes.slice(1), {closed: true, reuse: LIMITS.loopReuse});
  if (!base) return {error: 'No loop through these points on roads this bike can use.'};
  const errOf = (r) => (ctx.measure(r) - ctx.tgtVal) / ctx.tgtVal;
  if (errOf(base) >= -TOL) {
    // Points already meet or beat the target. Alternatives differ between the points.
    const list = [{route: base, err: errOf(base)}], penalty = new Float32Array(ctx.mult.length).fill(1);
    let last = base;
    for (let k = 0; k < 4 && !ctx.shouldStop(); k++) {
      await tick();
      for (const [p] of partsOf(last)) penalty[p] *= LIMITS.altPenalty;
      const nodes = freshNodes(ctx, [start, ...ctx.via]);
      last = nodes && pathRoute(ctx, nodes, nodes.slice(1), {closed: true, reuse: LIMITS.loopReuse, base: penalty});
      if (!last) break;
      if (last.distM <= LIMITS.altLonger * base.distM) list.push({route: last, err: errOf(last)});
    }
    return {list};
  }
  const seq = [start, ...ctx.via, start];
  const cands = detourTunables(ctx, seq, base.distM, (ps, gi) => {
    const nodes = freshNodes(ctx, ps.slice(0, -1), (i) => i === gi);
    if (!nodes) return null;
    const uv = nodes.slice(1).filter((_, i) => i + 1 !== gi);
    return pathRoute(ctx, nodes, uv, {closed: true, reuse: LIMITS.loopReuse});
  });
  const acc = await tuneAll(ctx, cands);
  if (acc.length) return {list: acc};
  return {list: [{route: base, err: errOf(base)}], note: 'Could not add a loop to reach the target within 7%; showing the route through your points.'};
}

async function onewayCands(ctx) {
  const g = ctx.g;
  if (!ctx.dest) return {error: 'A one way ride needs a destination. Tap the map or search for a place.'};
  const seq = [ctx.start, ...ctx.via, ctx.dest];
  ctx.mult.fill(1);
  const nodes0 = freshNodes(ctx, seq);
  if (!nodes0) return {error: 'A point is not near a road this bike can use.'};
  const base = pathRoute(ctx, nodes0, nodes0.slice(1, -1));
  if (!base) return {error: 'No road route connects these points for this bike.'};
  let note = null;
  const errOf = (r) => (ctx.tgtM == null ? null : (ctx.measure(r) - ctx.tgtVal) / ctx.tgtVal);
  if (ctx.tgtM != null) {
    const v = ctx.measure(base);
    if (v < ctx.tgtVal * (1 - TOL)) {
      const build = (ps, gi) => {
        const nodes = freshNodes(ctx, ps, (i) => i === gi);
        if (!nodes) return null;
        return pathRoute(ctx, nodes, nodes.slice(1, -1).filter((_, i) => i + 1 !== gi));
      };
      const acc = await tuneAll(ctx, detourTunables(ctx, seq, base.distM, build));
      if (acc.length) return {list: acc};
      note = 'Could not make this ride longer within 7%; showing the shortest legal routes.';
    } else if (v > ctx.tgtVal * (1 + TOL)) {
      note = 'The shortest legal route here is ' + milesText(base.distM) + ', over your target.';
    }
  }
  const list = [{route: base, err: errOf(base)}];
  const kept = [base], union = new Set(keyParts(base).map(([p]) => p));
  let last = base;
  for (let k = 0; k < 6 && kept.length < LIMITS.maxRoutes; k++) {
    if (ctx.shouldStop()) return {list, note};
    await tick();
    for (const [p] of partsOf(last)) ctx.mult[p] *= LIMITS.altPenalty;
    const nodes = freshNodes(ctx, seq);
    if (!nodes) break;
    const alt = pathRoute(ctx, nodes, nodes.slice(1, -1));
    if (!alt) break;
    last = alt;
    if (alt.distM > LIMITS.altLonger * base.distM) continue;
    if (sharedShare(keyParts(alt), union) >= OVERLAP_MAX.oneway) continue;
    kept.push(alt);
    for (const [p] of keyParts(alt)) union.add(p);
    list.push({route: alt, err: errOf(alt)});
  }
  return {list, note};
}

async function outbackDestCands(ctx) {
  const seq = [ctx.start, ...ctx.via, ctx.dest];
  ctx.mult.fill(1);
  const list = [], union = new Set();
  let firstLen = null;
  for (let k = 0; k < 6 && list.length < LIMITS.maxRoutes; k++) {
    if (ctx.shouldStop()) break;
    await tick();
    const nodes = freshNodes(ctx, seq);
    if (!nodes) break;
    const out = chain(ctx, nodes, ctx.mult, null);
    if (!out) break;
    for (const h of out) ctx.mult[ctx.g.parent(h >> 1)] *= LIMITS.altPenalty;
    const outLen = out.reduce((s, h) => s + ctx.g.len(h), 0);
    if (firstLen === null) firstLen = outLen;
    else if (outLen > LIMITS.altLonger * firstLen) continue;
    const outParts = out.map((h) => [ctx.g.parent(h >> 1), ctx.g.len(h)]);
    if (list.length && sharedShare(outParts, union) >= OVERLAP_MAX.outback) continue;
    const ret = returnPath(ctx, out);
    if (!ret) continue;
    const route = makeRoute(ctx, [...out, ...ret], {viaNodes: nodes.slice(1, -1), splitAt: out.length});
    if (!route) continue;
    list.push({route, err: null});
    for (const [p] of outParts) union.add(p);
  }
  return {list};
}

function outbackViaCands(ctx) {
  const nodes = freshNodes(ctx, [ctx.start, ...ctx.via]);
  if (!nodes) return {error: 'A point is not near a road this bike can use.'};
  const out = chain(ctx, nodes, ctx.mult, null);
  if (!out) return {error: 'No road route reaches the last point.'};
  const ret = returnPath(ctx, out);
  if (!ret) return {error: 'No way back along these roads.'};
  const route = makeRoute(ctx, [...out, ...ret], {viaNodes: nodes.slice(1), splitAt: out.length});
  return {list: route ? [{route, err: null}] : []};
}

async function outbackReachCands(ctx) {
  const g = ctx.g, half = ctx.tgtM / 2;
  const nodes = freshNodes(ctx, [ctx.start]);
  if (!nodes) return {error: 'The start is not near a road this bike can use.'};
  const R = reach(g, nodes[0], ctx.w, half * (1 + TOL));
  const bins = Array.from({length: 12}, () => []);
  for (const n of R.nodes) {
    const L = R.lenM(n);
    if (!(L > 0)) continue;
    const e = Math.abs(L - half) / half;
    if (e > TOL) continue;
    const brg = bearing(ctx.start, nodePos(g, n));
    bins[Math.floor(brg / 30) % 12].push({n, e});
  }
  const picks = [];
  for (const bin of bins) {
    bin.sort((a, b) => a.e - b.e);
    const top = bin.slice(0, 30);
    const placed = top.filter((c) => nearestPlace(ctx.places, nodePos(g, c.n), LIMITS.placeNearM));
    const rest = top.filter((c) => !placed.includes(c));
    picks.push(...[...placed, ...rest].slice(0, 2));
  }
  // reach() paths share scratch arrays with astar(), so read every path before any further search.
  const outs = [];
  for (const c of picks.slice(0, LIMITS.candidates)) {
    const out = R.path(c.n);
    if (out && out.length) outs.push(out);
  }
  const list = [];
  for (const out of outs) {
    const ret = returnPath(ctx, out);
    if (!ret) continue;
    const route = makeRoute(ctx, [...out, ...ret], {splitAt: out.length});
    if (!route) continue;
    const err = (ctx.measure(route) - ctx.tgtVal) / ctx.tgtVal;
    if (Math.abs(err) <= TOL) list.push({route, err});
  }
  return {list};
}

async function outbackCands(ctx) {
  if (ctx.dest) return outbackDestCands(ctx);
  if (ctx.via.length) return outbackViaCands(ctx);
  if (ctx.tgtM == null) return {error: 'Set a distance or time for the out and back.'};
  return outbackReachCands(ctx);
}

/** Lower is better. Every term is 0..1. Weights live in SCORE. */
function scoreRoute(ctx, c) {
  const r = c.route, m = META.get(r);
  const miles = Math.max(r.distM / M_PER_MILE, 0.5), km = Math.max(r.distM / 1000, 0.5);
  const cpk = r.climbM / km;
  const hills = ctx.req.hills === 'flatter' ? Math.min(1, cpk / 40)
    : ctx.req.hills === 'hillier' ? 1 - Math.min(1, cpk / 40) : 0;
  const t = {
    target: c.err == null ? 0 : Math.min(1, Math.abs(c.err) / TOL),
    // Busy roads count double. The scale runs to 1 so a mostly busy ride never ties with a half busy one.
    stress: Math.min(1, (r.stressM[2] * 0.5 + r.stressM[3]) / Math.max(r.distM, 1) / 0.6),
    repeat: ctx.shape === 'outback' ? 0 : Math.min(1, r.repeatedFrac / 0.5),
    turns: Math.min(1, r.turns.length / miles / 4),
    hills,
    place: ctx.shape === 'outback' && !m.placeNamed ? 1 : 0,
  };
  let s = 0, ws = 0;
  const stressBy = {quiet: 2, balanced: 1, direct: 0.3}[ctx.req.traffic || 'balanced'];
  for (const k of Object.keys(SCORE)) {
    const weight = SCORE[k] * (k === 'stress' ? stressBy : 1);
    s += weight * t[k]; ws += weight;
  }
  return s / ws;
}

/** Best first. Each kept route shares under the limit (by parent edge length) with those kept. Outback spreads bearings first. */
function selectRoutes(ctx, list) {
  const max = LIMITS.maxRoutes, overlapMax = OVERLAP_MAX[ctx.shape];
  const chosen = [], used = new Set();
  const take = (c, spread) => {
    if (chosen.length >= max || chosen.includes(c)) return;
    const m = META.get(c.route);
    if (chosen.length && sharedShare(m.keyParts, used) >= overlapMax) return;
    if (spread && chosen.some((x) => Math.abs(angleChange(META.get(x.route).turnBrg, m.turnBrg)) < 40)) return;
    chosen.push(c);
    for (const [p] of m.keyParts) used.add(p);
  };
  if (ctx.shape === 'outback') for (const c of list) take(c, true);
  for (const c of list) take(c, false);
  return chosen.sort((a, b) => a.score - b.score);
}

function routeName(ctx, r, taken = new Set()) {
  const sums = new Map();
  for (const x of r.roads) if (x.name) sums.set(x.name, (sums.get(x.name) || 0) + x.distM);
  const ranked = [...sums.entries()].sort((a, b) => b[1] - a[1]).map((x) => x[0]);
  // Two cards must not share a name: swap the second road for the next longest.
  for (let k = 1; k < Math.min(ranked.length, 8); k++) {
    const name = ranked[0] + ' and ' + ranked[k];
    if (!taken.has(name)) { taken.add(name); return name; }
  }
  if (ranked.length) return ranked[0];
  const t = nearestPlace(ctx.places, ctx.start, Infinity, ['town']) || nearestPlace(ctx.places, ctx.start);
  const where = t ? t.place.n : 'here';
  return ctx.shape === 'loop' ? 'Loop near ' + where : ctx.shape === 'outback' ? 'Out and back near ' + where : 'Ride near ' + where;
}

function addPointsNote(ctx, r) {
  if (!ctx.via.length || ctx.tgtVal == null || (ctx.shape === 'outback' && ctx.dest)) return;
  const v = ctx.measure(r), diff = v - ctx.tgtVal;
  if (Math.abs(diff) <= TOL * ctx.tgtVal) return;
  const total = ctx.isTime ? Math.round(v / 60) + ' minutes' : Math.round(v / M_PER_MILE) + ' miles';
  const amount = ctx.isTime ? Math.round(Math.abs(diff) / 60) : Math.round(Math.abs(diff) / M_PER_MILE);
  r.notes.push('Your points make this ' + total + ', ' + amount + ' ' + (diff > 0 ? 'over' : 'under') + ' target');
}

function summary(ctx, count, note) {
  const word = SHAPE_WORD[ctx.shape];
  const hasTarget = ctx.tgtVal != null && !(ctx.shape === 'outback' && ctx.dest);
  const want = hasTarget ? ' of about ' + (ctx.isTime ? Math.round(ctx.tgtVal / 60) + ' minutes' : milesText(ctx.tgtVal)) : '';
  let msg;
  if (count === 0) msg = 'No ' + word + ' route' + want + ' found from here.';
  else if (count < LIMITS.maxRoutes) msg = 'Only ' + count + ' different ' + word + (count === 1 ? ' route' : ' routes') + (ctx.via.length ? ' through your points.' : want + ' from here.');
  else msg = 'Found ' + count + ' ' + word + ' routes.';
  return note ? msg + ' ' + note : msg;
}

/**
 * Find up to three routes. Yields {type:"route",route} best first, then {type:"done",count,message}.
 * Stops quietly when shouldStop() returns true.
 */
export async function* findRoutes(graph, places, req, opts = {}) {
  const g = graph;
  const shouldStop = opts.shouldStop || (() => false);
  const shape = req.shape;
  const bike = req.bike || 'road';
  const flatMph = req.flatMph || 17;
  const via = (req.via || []).slice(0, 5);
  const dest = req.dest || null;
  const isTime = !!req.target && req.target.kind === 'time';
  const tgtVal = req.target ? (isTime ? req.target.s : req.target.m) : null;
  const tgtM = req.target ? (isTime ? req.target.s * flatMph * 0.44704 : req.target.m) : null;
  const done = (count, message) => ({type: 'done', count, message});
  if (!SHAPE_WORD[shape]) { yield done(0, 'Choose loop, out and back, or one way.'); return; }
  if (!Array.isArray(req.start)) { yield done(0, 'Set a start first.'); return; }

  g.resetVirtual();
  const ctx = {
    g, places: places || [], req, shape, bike, flatMph, via, dest, start: req.start,
    isTime, tgtVal, tgtM, shouldStop, measure: (r) => (isTime ? r.timeS : r.distM),
    w: {...makeWeights({bike, traffic: req.traffic || 'balanced', hills: req.hills || 'any'}), turnM: TURN_COST_M},
    mult: new Float32Array(g.E).fill(1),
  };

  const checks = [['Your start', req.start], ...via.map((p, i) => ['Point ' + (i + 1), p])];
  if (dest) checks.push(['Your destination', dest]);
  for (const [label, p] of checks) {
    const s = g.snap(p, bike);
    if (!s) { g.resetVirtual(); yield done(0, label + ' is not near any road this bike can use.'); return; }
    if (s.distM > SNAP_MAX_M) {
      g.resetVirtual();
      yield done(0, label + ' is ' + Math.round(s.distM) + ' m from the nearest road this bike can use.');
      return;
    }
  }
  g.resetVirtual();

  let res;
  if (shape === 'loop') res = await loopCands(ctx);
  else if (shape === 'outback') res = await outbackCands(ctx);
  else res = await onewayCands(ctx);
  if (shouldStop()) return;
  if (res.error) { yield done(0, res.error); return; }

  const list = (res.list || []).filter((c) => c && c.route);
  for (const c of list) c.score = scoreRoute(ctx, c);
  list.sort((a, b) => a.score - b.score);
  const chosen = selectRoutes(ctx, list);
  let count = 0;
  const taken = new Set();
  for (const c of chosen) {
    if (shouldStop()) return;
    count++;
    const r = c.route;
    r.id = ctx.shape + '-' + count;
    r.name = routeName(ctx, r, taken);
    addPointsNote(ctx, r);
    yield {type: 'route', route: r};
  }
  yield done(count, summary(ctx, count, res.note || null));
}

/**
 * The same ride the other way round. Keeps to the same roads, and searches for a way around only where a
 * one-way street makes that illegal. Needs route.halfEdges, so it works for a ride found with this graph.
 */
export function reverseRoute(graph, places, req, route) {
  const g = graph;
  g.resetVirtual();
  const bike = req.bike || 'road';
  const pts = route.coords, last = pts[pts.length - 1];
  const own = (route.halfEdges || []).filter((h) => (h >> 1) < g.E);
  if (!own.length) return null;
  const from = g.snap([last[0], last[1]], bike), to = g.snap([pts[0][0], pts[0][1]], bike);
  if (!from || !to) return null;
  const ctx = {
    g, places: places || [], req, shape: route.shape, bike, flatMph: req.flatMph || 17, start: [last[0], last[1]],
    w: {...makeWeights({bike, traffic: req.traffic || 'balanced', hills: req.hills || 'any'}), turnM: TURN_COST_M},
  };
  const back = own.map((h) => h ^ 1).reverse();
  const hs = [];
  let cur = from.node, detour = false;
  const go = (node) => {
    if (cur === node) return true;
    const r = astar(g, cur, node, ctx.w, {});
    if (!r) return false;
    for (const h of r.halfEdges) hs.push(h);
    cur = node;
    return true;
  };
  for (const h of back) {
    if (!g.allowed(h)) { detour = true; continue; }
    if (!go(g.tail(h))) continue;
    hs.push(h);
    cur = g.head_(h);
  }
  if (!go(to.node) || !hs.length) { g.resetVirtual(); return null; }
  const r = makeRoute(ctx, hs, {notes: detour ? ['One-way streets make parts of this differ from the original direction.'] : []});
  g.resetVirtual();
  if (!r) return null;
  r.id = route.id.endsWith('-rev') ? route.id.slice(0, -4) : route.id + '-rev';
  r.name = r.id.endsWith('-rev') ? route.name + ', reversed' : route.name.replace(/, reversed$/, '');
  return r;
}
