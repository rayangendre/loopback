import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { toGPX, toTCX, xmlEscape, clip, shareOrDownload } from '../../src/export.js';

const SCHEMAS = fileURLToPath(new URL('../schemas/', import.meta.url));
const GPX_XSD = SCHEMAS + 'gpx.xsd';
const TCX_XSD = SCHEMAS + 'TrainingCenterDatabasev2.xsd';
const SHAPES = ['loop', 'outback', 'oneway'];

/** Returns null when the XML validates, else xmllint's complaint. Input goes through stdin. */
function xmllint(xml, xsd) {
  try {
    execFileSync('xmllint', ['--noout', '--schema', xsd, '-'], { input: xml, stdio: ['pipe', 'pipe', 'pipe'] });
    return null;
  } catch (err) {
    return String(err.stderr || err.message);
  }
}

const M_PER_DEG_LAT = 111320;
const M_PER_DEG_LON = 111320 * Math.cos((37.9 * Math.PI) / 180);
const hav = (a, b) => Math.hypot((b[0] - a[0]) * M_PER_DEG_LON, (b[1] - a[1]) * M_PER_DEG_LAT);

/** Points every ~20 m along straight segments between vertices. */
function densify(vertices, stepM = 20) {
  const pts = [vertices[0]];
  for (let k = 1; k < vertices.length; k++) {
    const a = vertices[k - 1];
    const b = vertices[k];
    const n = Math.max(1, Math.ceil(hav(a, b) / stepM));
    for (let s = 1; s <= n; s++) {
      pts.push([a[0] + ((b[0] - a[0]) * s) / n, a[1] + ((b[1] - a[1]) * s) / n]);
    }
  }
  return pts;
}

/** A small route built from public places near Walnut Creek, in the shape the engine returns. */
function buildRoute(shape) {
  const [lon, lat] = [-122.06, 37.9];
  const start = [lon, lat];
  let pts;
  let turns;
  let turnaround = null;
  let name;
  if (shape === 'loop') {
    pts = densify([start, [lon + 0.04, lat], [lon + 0.04, lat + 0.03], [lon, lat + 0.03], start]);
    turns = [
      { i: Math.floor(pts.length / 4), type: 'right', road: 'Ygnacio Valley Road' },
      { i: Math.floor(pts.length / 2), type: 'sharp left', road: 'Iron Horse Trail & <Danville>' },
    ];
    name = 'Iron Horse & "Danville" <loop>';
  } else if (shape === 'outback') {
    const out = densify([start, [lon + 0.05, lat + 0.01]]);
    const mid = out.length - 1;
    pts = [...out, ...out.slice(0, -1).reverse()];
    turns = [{ i: 5, type: 'left', road: 'Tice Creek Drive' }, { i: mid, type: 'u-turn', road: 'Ygnacio Valley Road' }];
    turnaround = { i: mid, name: 'Summit' };
    name = 'Mt. Diablo out & back';
  } else {
    pts = densify([start, [lon - 0.05, lat + 0.02]]);
    turns = [{ i: Math.floor(pts.length / 2), type: 'left', road: 'Lafayette Ave' }];
    name = 'Oakland Hills one way';
  }
  const cum = [0];
  for (let i = 1; i < pts.length; i++) cum.push(cum[i - 1] + hav(pts[i - 1], pts[i]));
  const distM = cum[cum.length - 1];
  const n = pts.length;
  const coords = pts.map(([x, y], i) => [x, y, 80 + 40 * Math.sin((i / n) * Math.PI * 2)]);
  const times = cum.map((d) => d / 7.6); // about 17 mph
  const climbs = [{ startM: cum[Math.floor(n * 0.2)], endM: cum[Math.floor(n * 0.45)], gainM: 40, avgGrade: 0.04 }];
  return {
    id: shape,
    shape,
    name,
    coords,
    cum,
    times,
    distM,
    climbM: 40,
    descM: 40,
    timeS: times[n - 1],
    turns,
    roads: [],
    climbs,
    turnaround,
    out: null,
    back: null,
    viaIdx: [],
    notes: ['Speed limit not mapped on 1 road'],
    halfEdges: [],
  };
}

describe('GPX 1.1 track', () => {
  for (const shape of SHAPES) {
    test(shape + ': has no time element anywhere', () => {
      assert.doesNotMatch(toGPX(buildRoute(shape)), /<time[\s>]/);
    });
    test(shape + ': one trackpoint per coordinate, each with ele', () => {
      const route = buildRoute(shape);
      const gpx = toGPX(route);
      const pts = gpx.match(/<trkpt [^>]*>/g) ?? [];
      assert.equal(pts.length, route.coords.length);
      assert.equal((gpx.match(/<ele>/g) ?? []).length, route.coords.length);
    });
    test(shape + ': validates against gpx.xsd', () => {
      assert.equal(xmllint(toGPX(buildRoute(shape)), GPX_XSD), null);
    });
  }
});

describe('TCX course', () => {
  for (const shape of SHAPES) {
    test(shape + ': validates against TrainingCenterDatabasev2.xsd', () => {
      assert.equal(xmllint(toTCX(buildRoute(shape)), TCX_XSD), null);
    });
    test(shape + ': course name <= 15 chars, point names <= 10, time ordered', () => {
      const tcx = toTCX(buildRoute(shape));
      const courseName = tcx.match(/<Course>\s*<Name>(.*?)<\/Name>/)[1];
      const decoded = courseName.replace(/&(amp|lt|gt|quot|apos);/g, '_');
      assert.ok(decoded.length <= 15, 'course name too long: ' + courseName);
      for (const [, name] of tcx.matchAll(/<CoursePoint><Name>(.*?)<\/Name>/g)) {
        const d = name.replace(/&(amp|lt|gt|quot|apos);/g, '_');
        assert.ok(d.length >= 1 && d.length <= 10, 'point name bad: ' + name);
      }
      const times = [...tcx.matchAll(/<CoursePoint><Name>.*?<\/Name><Time>(.*?)<\/Time>/g)].map((m) => Date.parse(m[1]));
      for (let k = 1; k < times.length; k++) assert.ok(times[k] >= times[k - 1], 'course points out of order');
    });
    test(shape + ': track starts at 2020-01-01T00:00:00Z and never goes back in time', () => {
      const tcx = toTCX(buildRoute(shape));
      const times = [...tcx.matchAll(/<Trackpoint><Time>(.*?)<\/Time>/g)].map((m) => Date.parse(m[1]));
      assert.equal(new Date(times[0]).toISOString(), '2020-01-01T00:00:00.000Z');
      for (let k = 1; k < times.length; k++) assert.ok(times[k] >= times[k - 1]);
    });
  }

  test('outback: turnaround and climb top are course points', () => {
    const tcx = toTCX(buildRoute('outback'));
    assert.match(tcx, /<PointType>Generic<\/PointType>/);
    assert.match(tcx, /<Name>Turnaround<\/Name>/);
    assert.match(tcx, /<PointType>Summit<\/PointType>/);
  });

  test('XML-special characters in names are escaped and still validate', () => {
    const tcx = toTCX(buildRoute('loop'));
    assert.match(tcx, /<Name>Iron Horse &amp; &quot;D<\/Name>/);
    assert.doesNotMatch(tcx, /<Name>[^<]*[<>][^<]*<\/Name>/);
    assert.equal(xmllint(tcx, TCX_XSD), null);
  });

  test('lap distance matches the route', () => {
    const route = buildRoute('oneway');
    assert.match(toTCX(route), new RegExp('<DistanceMeters>' + route.distM.toFixed(1) + '</DistanceMeters>'));
  });
});

describe('helpers', () => {
  test('xmlEscape escapes the five XML specials', () => {
    assert.equal(xmlEscape('a&b<c>"d"\'e\''), 'a&amp;b&lt;c&gt;&quot;d&quot;&apos;e&apos;');
  });

  test('clip keeps at most max characters and falls back when empty', () => {
    assert.equal(clip('  Iron   Horse and Danville  ', 15), 'Iron Horse and');
    assert.equal(clip('   ', 10, 'Turn'), 'Turn');
  });

  test('shareOrDownload uses the share sheet when files can be shared', async () => {
    const calls = [];
    const fake = { canShare: () => true, share: async (data) => { calls.push(data); } };
    const original = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    Object.defineProperty(globalThis, 'navigator', { value: fake, configurable: true });
    try {
      assert.equal(await shareOrDownload('ride.gpx', 'application/gpx+xml', '<gpx/>'), 'shared');
      assert.equal(calls[0].files[0].name, 'ride.gpx');
    } finally {
      if (original) Object.defineProperty(globalThis, 'navigator', original);
      else delete globalThis.navigator;
    }
  });

  test('shareOrDownload reports a cancelled share without downloading', async () => {
    const fake = { canShare: () => true, share: async () => { throw Object.assign(new Error('x'), { name: 'AbortError' }); } };
    const original = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    Object.defineProperty(globalThis, 'navigator', { value: fake, configurable: true });
    try {
      assert.equal(await shareOrDownload('ride.tcx', 'application/xml', '<x/>'), 'cancelled');
    } finally {
      if (original) Object.defineProperty(globalThis, 'navigator', original);
      else delete globalThis.navigator;
    }
  });
});
