#!/usr/bin/env node
// engine/cli.js: run the ride engine from the command line and print a stats table.
// node engine/cli.js --graph data/graph.bin.gz --places data/places.json.gz --shape loop
//   --start 37.9055,-122.0675 --miles 20 [--minutes] [--dest lat,lon] [--via lat,lon;lat,lon]
//   --bike road --traffic balanced --hills any [--gpx-dir dir]
import {readFileSync, writeFileSync, mkdirSync} from 'node:fs';
import {gunzipSync} from 'node:zlib';
import {join} from 'node:path';
import {parseGraph} from './graph.js';
import {findRoutes} from './shapes.js';

function parseArgs(argv) {
  const o = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) continue;
    const nxt = argv[i + 1];
    if (nxt === undefined || nxt.startsWith('--')) o[a.slice(2)] = true;
    else { o[a.slice(2)] = nxt; i++; }
  }
  return o;
}
function loadBytes(path) {
  const b = readFileSync(path);
  return b[0] === 0x1f && b[1] === 0x8b ? gunzipSync(b) : b;
}
const toArrayBuffer = (b) => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
/** "lat,lon" to [lon, lat]. */
function ll(s) {
  const [lat, lon] = String(s).split(',').map(Number);
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) throw new Error('Bad coordinate: ' + s);
  return [lon, lat];
}
function gpx(route) {
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;'}[c]));
  const pts = route.coords.map(([lon, lat, ele]) =>
    '<trkpt lat="' + lat.toFixed(6) + '" lon="' + lon.toFixed(6) + '"><ele>' + ele.toFixed(1) + '</ele></trkpt>').join('\n');
  return '<?xml version="1.0" encoding="UTF-8"?>\n<gpx version="1.1" creator="Loopback CLI" xmlns="http://www.topografix.com/GPX/1/1">\n' +
    '<trk><name>' + esc(route.name) + '</name><trkseg>\n' + pts + '\n</trkseg></trk>\n</gpx>\n';
}

async function main() {
  const a = parseArgs(process.argv.slice(2));
  if (!a.graph || !a.places || !a.start) {
    console.error('Usage: node engine/cli.js --graph FILE --places FILE --shape loop|outback|oneway --start lat,lon [--miles N [--minutes]] [--dest lat,lon] [--via lat,lon;lat,lon] [--bike road|gravel] [--traffic quiet|balanced|direct] [--hills flatter|any|hillier] [--gpx-dir DIR]');
    process.exit(2);
  }
  const g = parseGraph(toArrayBuffer(loadBytes(a.graph)));
  const places = JSON.parse(loadBytes(a.places).toString('utf8'));
  let target = null;
  if (a.miles !== undefined && a.miles !== true) {
    const v = Number(a.miles);
    target = a.minutes ? {kind: 'time', s: v * 60} : {kind: 'distance', m: v * 1609.344};
  }
  const req = {
    shape: a.shape || 'loop', start: ll(a.start), dest: a.dest ? ll(a.dest) : null,
    via: a.via ? String(a.via).split(';').filter(Boolean).map(ll) : [],
    target, bike: a.bike || 'road', traffic: a.traffic || 'balanced', hills: a.hills || 'any', flatMph: 17,
  };
  const rows = [];
  let done = null;
  const t0 = performance.now();
  let last = t0;
  for await (const item of findRoutes(g, places, req, {})) {
    if (item.type === 'route') {
      const now = performance.now();
      item.route._ms = Math.round(now - last);
      last = now;
      rows.push(item.route);
    } else done = item;
  }
  const total = Math.round(performance.now() - t0);
  const pad = (s, n) => String(s).padEnd(n);
  const rpad = (s, n) => String(s).padStart(n);
  const lines = [];
  lines.push(pad('#', 3) + pad('name', 36) + rpad('miles', 7) + rpad('climb ft', 10) + rpad('time', 8) + rpad('stress3+%', 11) + rpad('repeat%', 9) + rpad('turns', 7) + rpad('ms', 7));
  rows.forEach((r, i) => {
    const high = r.distM > 0 ? ((r.stressM[2] + r.stressM[3]) / r.distM) * 100 : 0;
    lines.push(pad(i + 1, 3) + pad(r.name, 36).slice(0, 36) + rpad((r.distM / 1609.344).toFixed(1), 7) +
      rpad(Math.round(r.climbM * 3.28084), 10) + rpad((r.timeS / 60).toFixed(0) + ' min', 8) +
      rpad(high.toFixed(0) + '%', 11) + rpad((r.repeatedFrac * 100).toFixed(0) + '%', 9) +
      rpad(r.turns.length, 7) + rpad(r._ms, 7));
    for (const note of r.notes) lines.push('    note: ' + note);
  });
  console.log(lines.join('\n'));
  console.log('message: ' + (done ? done.message : '(none)'));
  console.log('routes: ' + (done ? done.count : 0) + ', total ms: ' + total);
  if (a['gpx-dir']) {
    mkdirSync(a['gpx-dir'], {recursive: true});
    rows.forEach((r, i) => writeFileSync(join(a['gpx-dir'], 'route-' + (i + 1) + '.gpx'), gpx(r)));
    console.log('wrote ' + rows.length + ' GPX file(s) to ' + a['gpx-dir']);
  }
}

main().catch((e) => { console.error(e && e.stack ? e.stack : e); process.exit(1); });
