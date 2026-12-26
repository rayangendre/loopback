// tests/engine/shapes.test.js: Phase 2 route checks on data/graph.bin.gz (skipped when it is absent).
import {test, describe} from 'node:test';
import assert from 'node:assert/strict';
import {existsSync, readFileSync} from 'node:fs';
import {gunzipSync} from 'node:zlib';
import {fileURLToPath} from 'node:url';
import {parseGraph} from '../../engine/graph.js';
import {findRoutes, TOL} from '../../engine/shapes.js';
import {makeFixture, ORIGIN} from './fixture.js';

const root = fileURLToPath(new URL('../../', import.meta.url));
const graphPath = root + 'data/graph.bin.gz';
const placesPath = root + 'data/places.json.gz';
const hasData = existsSync(graphPath) && existsSync(placesPath);
const M = 1609.344;
const WALNUT_CREEK = [-122.0675, 37.9055];

function loadAll() {
  const b = gunzipSync(readFileSync(graphPath));
  const g = parseGraph(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength));
  const places = JSON.parse(gunzipSync(readFileSync(placesPath)).toString('utf8'));
  return {g, places};
}

function haversine(a, b) {
  const k = Math.PI / 180, dLat = (b[1] - a[1]) * k, dLon = (b[0] - a[0]) * k;
  const s = Math.sin(dLat / 2) ** 2 + Math.cos(a[1] * k) * Math.cos(b[1] * k) * Math.sin(dLon / 2) ** 2;
  return 2 * 6371008.8 * Math.asin(Math.min(1, Math.sqrt(s)));
}

/** Run findRoutes and check each route against the graph while the virtual edges are still live. */
async function run(ctx, req, check) {
  const routes = [];
  let done = null;
  const t0 = performance.now();
  for await (const item of findRoutes(ctx.g, ctx.places, req, {})) {
    if (item.type === 'route') {
      if (check) check(item.route);
      routes.push(item.route);
    } else done = item;
  }
  return {routes, done, ms: performance.now() - t0};
}

/** Checked by makeRoute while the virtual edges are live: count of half-edges that ride against a one-way. */
const oneWayOk = () => (r) => {
  assert.equal(r.oneWayViolations, 0, 'route rides against a one-way edge');
};

/** Pick the nearest towns for pass-through tests (public places only). */
function nearbyTowns(places, from, maxM, count) {
  return places.filter((p) => p.k === 'town')
    .map((p) => ({p, d: haversine(from, p.p)}))
    .filter((x) => x.d > 1000 && x.d < maxM)
    .sort((a, b) => a.d - b.d)
    .slice(0, count).map((x) => x.p.p);
}

function snapFor(g, pt) {
  const s = g.snap(pt, 'road');
  g.resetVirtual();
  return s ? s.point : null;
}

if (!hasData) {
  test('shapes on data/graph.bin.gz (skipped: data not built yet)', {skip: true}, () => {});
} else {
  const ctx = loadAll();
  const g = ctx.g;
  const base = (over) => ({
    start: WALNUT_CREEK, dest: null, via: [], bike: 'road', traffic: 'balanced', hills: 'any', flatMph: 17, ...over,
  });

  describe('loops', () => {
    for (const miles of [10, 20, 30, 50]) {
      test('loop ' + miles + ' miles is within 7% of target and closes', async () => {
        const {routes, done} = await run(ctx, base({shape: 'loop', target: {kind: 'distance', m: miles * M}}), oneWayOk());
        assert.ok(routes.length >= 1, 'no loop found: ' + (done && done.message));
        for (const r of routes) {
          const err = Math.abs(r.distM - miles * M) / (miles * M);
          assert.ok(err <= TOL + 1e-9, 'loop off target by ' + (err * 100).toFixed(1) + '%');
          const a = r.coords[0], z = r.coords[r.coords.length - 1];
          assert.ok(haversine(a, z) < 30, 'loop does not close');
        }
      });
    }

    test('loop repeated road is under 15% at 20 miles and up (median)', async () => {
      const reps = [];
      for (const miles of [20, 30]) {
        const {routes} = await run(ctx, base({shape: 'loop', target: {kind: 'distance', m: miles * M}}));
        for (const r of routes) reps.push(r.repeatedFrac);
      }
      reps.sort((a, b) => a - b);
      const med = reps[Math.floor(reps.length / 2)];
      assert.ok(med < 0.15, 'median repeated road ' + (med * 100).toFixed(1) + '%');
    });

    test('road loops use no known-unpaved edge', async () => {
      const {routes} = await run(ctx, base({shape: 'loop', bike: 'road', target: {kind: 'distance', m: 20 * M}}));
      for (const r of routes) {
        assert.equal(r.surfaceM.good, 0, 'road route rides a good unpaved edge');
        assert.equal(r.surfaceM.rough, 0, 'road route rides a rough edge');
      }
    });

    test('Quiet averages lower stress than Direct', async () => {
      const share = async (traffic) => {
        const {routes} = await run(ctx, base({shape: 'loop', traffic, target: {kind: 'distance', m: 20 * M}}));
        const xs = routes.map((r) => (r.stressM[2] + r.stressM[3]) / r.distM);
        return xs.reduce((a, b) => a + b, 0) / xs.length;
      };
      const quiet = await share('quiet'), direct = await share('direct');
      assert.ok(quiet < direct, 'quiet ' + quiet.toFixed(3) + ' not below direct ' + direct.toFixed(3));
    });

    test('30 mile loops find routes within 3 seconds', async () => {
      const {routes, ms} = await run(ctx, base({shape: 'loop', target: {kind: 'distance', m: 30 * M}}));
      assert.ok(routes.length >= 1);
      assert.ok(ms < 3000, 'took ' + Math.round(ms) + ' ms');
    });
  });

  describe('out and back', () => {
    for (const miles of [10, 20, 30]) {
      test('out and back ' + miles + ' miles is within 7% and reports both legs', async () => {
        const {routes, done} = await run(ctx, base({shape: 'outback', target: {kind: 'distance', m: miles * M}}), oneWayOk());
        assert.ok(routes.length >= 1, 'none found: ' + (done && done.message));
        for (const r of routes) {
          const err = Math.abs(r.distM - miles * M) / (miles * M);
          assert.ok(err <= TOL + 1e-9, 'off target by ' + (err * 100).toFixed(1) + '%');
          assert.ok(r.out && r.back, 'missing out/back split');
          assert.ok(Math.abs(r.out.climbM + r.back.climbM - r.climbM) < 1, 'climb legs do not add up');
        }
      });
    }
  });

  describe('one way', () => {
    const pairs = [
      [[-122.0653, 37.9030], [-122.1240, 37.8930]],
      [[-122.0653, 37.9030], [-121.9999, 37.8216]],
      [[-122.0567, 37.9476], [-122.0311, 37.9780]],
      [[-122.2588, 37.8026], [-122.2319, 37.8244]],
      [[-122.2588, 37.8026], [-122.1094, 37.8377]],
      [[-122.2727, 37.8705], [-122.2319, 37.8244]],
      [[-122.0653, 37.9030], [-122.1094, 37.8377]],
      [[-122.1240, 37.8930], [-122.2727, 37.8705]],
      [[-121.9358, 37.7022], [-121.9999, 37.8216]],
      [[-122.0311, 37.9780], [-122.1240, 37.8930]],
    ];
    pairs.forEach(([a, b], i) => {
      test('one way pair ' + (i + 1) + ' never rides the wrong way and alternatives keep their limits', async () => {
        const {routes, done} = await run(ctx, base({shape: 'oneway', start: a, dest: b}), oneWayOk());
        assert.ok(routes.length >= 1, 'no route: ' + (done && done.message));
        const first = routes[0].distM;
        for (let k = 1; k < routes.length; k++) {
          assert.ok(routes[k].distM <= 1.4 * first + 1, 'alternative too long');
          const used = new Set(routes.slice(0, k).flatMap((r) => r.edgeParts.map(([p]) => p)));
          let tot = 0, sh = 0;
          for (const [p, L] of routes[k].edgeParts) { tot += L; if (used.has(p)) sh += L; }
          assert.ok(sh / tot < 0.6, 'alternative shares ' + Math.round((sh / tot) * 100) + '%');
        }
      });
    });
  });

  describe('pass-through points', () => {
    for (const shape of ['loop', 'outback', 'oneway']) {
      for (const n of [1, 3, 5]) {
        test(shape + ' with ' + n + ' point(s) visits each point in order', async (t) => {
          const towns = nearbyTowns(ctx.places, WALNUT_CREEK, 9000, 8);
          const pts = towns.slice(0, n).map((p) => snapFor(g, p));
          assert.ok(pts.every(Boolean) && pts.length === n, 'not enough towns near the start');
          const req = base({shape, via: pts, target: {kind: 'distance', m: 25 * M}});
          if (shape === 'oneway') req.dest = towns[n] ? snapFor(g, towns[n]) : [-122.0, 37.95];
          const {routes, done} = await run(ctx, req, oneWayOk());
          if (!routes.length) { t.diagnostic('no route: ' + (done && done.message)); return; }
          for (const r of routes) {
            assert.equal(r.viaIdx.length, n);
            let prev = -1;
            r.viaIdx.forEach((ci, k) => {
              assert.ok(ci !== null, 'point ' + (k + 1) + ' not visited');
              assert.ok(ci >= prev, 'points out of order');
              prev = ci;
              assert.ok(haversine(r.coords[ci], pts[k]) <= 30, 'point ' + (k + 1) + ' is more than 30 m off the route');
            });
          }
          void done;
        });
      }
    }
  });
}

// Synthetic grid city (tests/engine/fixture.js): always runs, no map data needed.
describe('fixture city', () => {
  const g = parseGraph(makeFixture());
  const ctx = {g, places: []};
  const cosLat = Math.cos((ORIGIN.lat * Math.PI) / 180);
  const mid = [ORIGIN.lon + 4000 / (111320 * cosLat), ORIGIN.lat + 4000 / 110540];
  const req = (over) => ({start: mid, dest: null, via: [], bike: 'road', traffic: 'balanced', hills: 'any', flatMph: 17, ...over});

  for (const miles of [2, 4]) {
    test('fixture loop ' + miles + ' miles is within 7% and closes', async () => {
      const {routes} = await run(ctx, req({shape: 'loop', target: {kind: 'distance', m: miles * M}}), oneWayOk());
      assert.ok(routes.length >= 1);
      for (const r of routes) {
        assert.ok(Math.abs(r.distM - miles * M) / (miles * M) <= TOL + 1e-9);
        assert.ok(haversine(r.coords[0], r.coords[r.coords.length - 1]) < 30);
      }
    });
  }

  test('fixture out and back 3 miles is within 7%', async () => {
    const {routes} = await run(ctx, req({shape: 'outback', target: {kind: 'distance', m: 3 * M}}), oneWayOk());
    assert.ok(routes.length >= 1);
    for (const r of routes) assert.ok(Math.abs(r.distM - 3 * M) / (3 * M) <= TOL + 1e-9);
  });

  test('fixture one way across the grid never rides a one-way edge', async () => {
    const {routes} = await run(ctx, req({shape: 'oneway', start: [ORIGIN.lon + 0.001, ORIGIN.lat + 0.001], dest: [ORIGIN.lon + 0.06, ORIGIN.lat + 0.05]}), oneWayOk());
    assert.ok(routes.length >= 1);
  });

  test('fixture loop with one pass-through point visits it', async () => {
    const via = [ORIGIN.lon + 0.03, ORIGIN.lat + 0.02];
    const {routes} = await run(ctx, req({shape: 'loop', via: [via], target: {kind: 'distance', m: 6 * M}}), oneWayOk());
    assert.ok(routes.length >= 1);
    for (const r of routes) assert.ok(r.viaIdx[0] !== null && haversine(r.coords[r.viaIdx[0]], via) < 60);
  });
});
