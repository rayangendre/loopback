import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { fileURLToPath } from "node:url";
import { parseGraph } from "../../engine/graph.js";
import { makeWeights } from "../../engine/cost.js";
import { astar, dijkstra, reach } from "../../engine/search.js";
import { powerAtSpeed, speedForPower, rideTimes } from "../../engine/speed.js";
import { makeFixture, makeFixtureData, encodeGraph, rng } from "./fixture.js";

const MPH = 0.44704;
const REAL = fileURLToPath(new URL("../../data/graph.bin.gz", import.meta.url));
const WEIGHTS = [
  { bike: "road", traffic: "balanced", hills: "any" },
  { bike: "road", traffic: "quiet", hills: "flatter" },
  { bike: "gravel", traffic: "direct", hills: "hillier" },
  { bike: "gravel", traffic: "balanced", hills: "flatter" },
];

function randomPairs(n, count, seed) {
  const r = rng(seed);
  const out = [];
  for (let i = 0; i < count; i++) out.push([Math.floor(r() * n), Math.floor(r() * n)]);
  return out;
}

/** Asserts A* and Dijkstra agree on every pair. Returns how many pairs are reachable. */
function compareAlgorithms(g, w, pairs) {
  let reachable = 0;
  for (const [a, b] of pairs) {
    const d = dijkstra(g, a, b, w);
    const s = astar(g, a, b, w);
    if (d === null) {
      assert.equal(s, null, `astar found ${a}->${b} which dijkstra did not`);
      continue;
    }
    assert.notEqual(s, null, `astar missed ${a}->${b}`);
    assert.ok(
      Math.abs(s.cost - d.cost) <= 1e-6 * Math.max(1, d.cost),
      `cost mismatch ${a}->${b}: astar ${s.cost} dijkstra ${d.cost}`,
    );
    reachable++;
  }
  return reachable;
}

const nodeId = (data, x, y) => y * data.nx + x;
function findEdge(data, a, b) {
  for (let e = 0; e < data.E; e++) {
    if ((data.edgeA[e] === a && data.edgeB[e] === b) || (data.edgeA[e] === b && data.edgeB[e] === a)) return e;
  }
  throw new Error("edge not found");
}

test("parse round trip keeps every array and the geometry", () => {
  const data = makeFixtureData();
  const g = parseGraph(encodeGraph(data));
  assert.equal(g.N, data.N);
  assert.equal(g.E, data.E);
  assert.equal(g.N0, data.N);
  assert.equal(g.E0, data.E);
  const N = data.N;
  const E = data.E;
  assert.deepEqual(Array.from(g.nodeLon.subarray(0, N)), Array.from(data.nodeLon));
  assert.deepEqual(Array.from(g.nodeLat.subarray(0, N)), Array.from(data.nodeLat));
  assert.deepEqual(Array.from(g.nodeEle.subarray(0, N)), Array.from(data.nodeEle));
  assert.deepEqual(Array.from(g.nodeMajor.subarray(0, N)), Array.from(data.nodeMajor));
  assert.deepEqual(Array.from(g.edgeA.subarray(0, E)), Array.from(data.edgeA));
  assert.deepEqual(Array.from(g.edgeB.subarray(0, E)), Array.from(data.edgeB));
  assert.deepEqual(Array.from(g.edgeLen.subarray(0, E)), Array.from(data.edgeLen));
  assert.deepEqual(Array.from(g.edgeFlags.subarray(0, E)), Array.from(data.edgeFlags));
  assert.deepEqual(Array.from(g.edgeName.subarray(0, E)), Array.from(data.edgeName));
  assert.deepEqual(g.names, data.names);
  for (let e = 0; e < E; e++) {
    assert.equal(g.climb(2 * e), data.edgeClimbF[e] / 10);
    assert.equal(g.climb(2 * e + 1), data.edgeClimbB[e] / 10);
  }
  // Geometry in both directions, with elevation at the ends from the nodes.
  const e = findEdge(data, nodeId(data, 5, 5), nodeId(data, 6, 5));
  const fwd = data.edgeA[e] === nodeId(data, 5, 5) ? 2 * e : 2 * e + 1;
  const c = g.coords(fwd);
  assert.equal(c[0][0], g.nodeLon[g.tail(fwd)] / 1e5);
  assert.equal(c[c.length - 1][1], g.nodeLat[g.head_(fwd)] / 1e5);
  assert.equal(c[0][2], g.nodeEle[g.tail(fwd)] / 10);
  const back = g.coords(fwd ^ 1);
  assert.deepEqual(back.slice().reverse(), c.map((p) => p));
  assert.ok(g.name(fwd).length > 0);
});

test("A* cost equals Dijkstra on the fixture city, 200 pairs, four weight settings", () => {
  const g = parseGraph(makeFixture());
  const pairs = randomPairs(g.N, 200, 11);
  for (const opts of WEIGHTS) {
    const reachable = compareAlgorithms(g, makeWeights(opts), pairs);
    assert.ok(reachable >= 100, `only ${reachable} reachable pairs for ${JSON.stringify(opts)}`);
  }
});

test("A* cost equals Dijkstra on data/graph.bin.gz, 200 pairs", { skip: !existsSync(REAL), timeout: 1800000 }, () => {
  const g = parseGraph(gunzipSync(readFileSync(REAL)).buffer);
  const pairs = randomPairs(g.N, 200, 5);
  const reachable = compareAlgorithms(g, makeWeights(WEIGHTS[0]), pairs);
  assert.ok(reachable > 0);
});

test("snap: mid-edge split, second split on the same edge, resetVirtual", () => {
  const data = makeFixtureData();
  const g = parseGraph(encodeGraph(data));
  const w = makeWeights({ bike: "road", traffic: "balanced", hills: "any" });
  const a = nodeId(data, 5, 5);
  const b = nodeId(data, 6, 5);
  const e = findEdge(data, a, b);
  const base = dijkstra(g, a, b, w);
  assert.ok(base);
  const A = [g.nodeLon[a], g.nodeLat[a]];
  const B = [g.nodeLon[b], g.nodeLat[b]];
  const midLon = (A[0] + B[0]) / 2 / 1e5;
  const lineLat = A[1] / 1e5;

  const s1 = g.snap([midLon, lineLat + 10 / 110540], "road");
  assert.ok(s1, "snap returned null");
  assert.ok(s1.node >= g.N0, "mid-edge snap should create a virtual node");
  assert.ok(Math.abs(s1.distM - 10) < 1.5, `distM ${s1.distM}`);
  assert.ok(Math.abs(s1.point[0] - midLon) < 2e-5, "snapped point off the midpoint");
  const r1 = astar(g, s1.node, a, w);
  assert.ok(r1);
  assert.ok(Math.abs(r1.lenM - 100) < 2, `half-edge length ${r1.lenM}`);
  assert.equal(g.parent(r1.halfEdges[0] >> 1), e);

  // Second split on the same original edge, a quarter of the way along, 5 m off the line.
  const s2 = g.snap([(A[0] + (B[0] - A[0]) / 4) / 1e5, lineLat + 5 / 110540], "road");
  assert.ok(s2.node >= g.N0 && s2.node !== s1.node, "second snap should create a new virtual node");
  assert.ok(Math.abs(s2.distM - 5) < 1.5, `second distM ${s2.distM}`);
  const r2 = astar(g, s2.node, s1.node, w);
  assert.ok(r2);
  assert.equal(r2.halfEdges.length, 1);
  assert.ok(Math.abs(r2.lenM - 50) < 2, `split pieces length ${r2.lenM}`);
  assert.equal(g.parent(r2.halfEdges[0] >> 1), e);
  assert.equal(g.surface(r2.halfEdges[0]), 0);

  g.resetVirtual();
  assert.equal(g.N, g.N0);
  assert.equal(g.E, g.E0);
  const again = dijkstra(g, a, b, w);
  assert.ok(Math.abs(again.cost - base.cost) < 1e-6, "cost changed after resetVirtual");
  const s3 = g.snap([midLon, lineLat + 10 / 110540], "road");
  assert.equal(s3.node, g.N0, "virtual ids restart after resetVirtual");
  assert.ok(Math.abs(s3.distM - 10) < 1.5);
});

test("nearestNode finds the node itself", () => {
  const data = makeFixtureData();
  const g = parseGraph(encodeGraph(data));
  const n = nodeId(data, 12, 7);
  const pt = [g.nodeLon[n] / 1e5, g.nodeLat[n] / 1e5];
  assert.equal(g.nearestNode(pt, "road"), n);
});

test("one-way streets are never ridden the wrong way; road never uses unpaved surfaces", () => {
  const data = makeFixtureData();
  const g = parseGraph(encodeGraph(data));
  let oneWay = 0;
  let unpaved = 0;
  for (let e = 0; e < data.E; e++) {
    const f = data.edgeFlags[e];
    if (((f >> 4) & 3) !== 3) oneWay++;
    if (((f >> 2) & 3) === 1 || ((f >> 2) & 3) === 2) unpaved++;
  }
  assert.ok(oneWay > 50 && unpaved > 20, "fixture must contain one-way and unpaved edges");

  const pairs = randomPairs(g.N, 200, 23);
  for (const bike of ["road", "gravel"]) {
    const w = makeWeights({ bike, traffic: "balanced", hills: "any" });
    let checked = 0;
    for (const [a, b] of pairs) {
      const r = astar(g, a, b, w);
      if (!r) continue;
      checked++;
      let at = a;
      for (const h of r.halfEdges) {
        assert.equal(g.tail(h), at, "path is not contiguous");
        assert.ok(g.allowed(h), `one-way violated on half-edge ${h}`);
        if (bike === "road") assert.ok(g.surface(h) !== 1 && g.surface(h) !== 2, "road used an unpaved surface");
        at = g.head_(h);
      }
      assert.equal(at, b);
    }
    assert.ok(checked > 100, `only ${checked} routable pairs for ${bike}`);
  }
});

test("reach respects the length limit", () => {
  const g = parseGraph(makeFixture());
  const w = makeWeights({ bike: "road" });
  const r = reach(g, nodeId(makeFixtureData(), 20, 20), w, 1000);
  assert.ok(r.nodes.length > 1);
  for (const n of r.nodes) assert.ok(r.lenM(n) <= 1000 + 1e-6);
});

test("speed: 17 mph flat needs about 116 W", () => {
  const P = powerAtSpeed(17 * MPH, 0);
  assert.ok(Math.abs(P - 116) <= 2, `P = ${P}`);
});

test("speed: 116 W on a 5 % grade is about 5.5 mph with boost off", () => {
  const mph = speedForPower(116, 0.05) / MPH;
  assert.ok(Math.abs(mph - 5.5) <= 0.2, `mph = ${mph}`);
});

test("rideTimes: flat 17 mph, and the 5 % grade with boost off", () => {
  const n = 11;
  const cum = Array.from({ length: n }, (_, i) => i * 100);
  const flat = cum.map((d) => [0, d / 1e5, 10]);
  const t = rideTimes(flat, cum, { flatMph: 17, boost: false });
  const flatMph = 1000 / t[n - 1] / MPH;
  assert.ok(Math.abs(flatMph - 17) < 0.2, `flat mph ${flatMph}`);

  const hill = cum.map((d) => [0, d / 1e5, 10 + d * 0.05]);
  const th = rideTimes(hill, cum, { flatMph: 17, boost: false });
  const hillMph = 1000 / th[n - 1] / MPH;
  assert.ok(Math.abs(hillMph - 5.5) <= 0.2, `5 pct mph ${hillMph}`);
  const tb = rideTimes(hill, cum, { flatMph: 17, boost: true });
  assert.ok(tb[n - 1] < th[n - 1], "boost should make the climb faster");
});

test("A* on a 500k-node grid: 12 km trip", { timeout: 600000 }, (t) => {
  const data = makeFixtureData({ nx: 710, ny: 710 });
  const g = parseGraph(encodeGraph(data));
  const w = makeWeights({ bike: "road", traffic: "balanced", hills: "any" });
  const from = nodeId(data, 100, 100);
  const to = nodeId(data, 142, 142); // about 11.9 km straight line
  let r = astar(g, from, to, w);
  assert.ok(r);
  const times = [];
  for (let i = 0; i < 7; i++) {
    const t0 = performance.now();
    r = astar(g, from, to, w);
    times.push(performance.now() - t0);
  }
  times.sort((x, y) => x - y);
  t.diagnostic(`A* 500k nodes, 12 km: median ${times[3].toFixed(2)} ms, best ${times[0].toFixed(2)} ms, route ${(r.lenM / 1000).toFixed(2)} km, nodes ${g.N}`);
  assert.ok(times[3] < 200, `median ${times[3]} ms`);
});
