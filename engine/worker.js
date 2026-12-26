// engine/worker.js: module Worker. Loads the graph, answers find, cancel, snap and search.
import {parseGraph} from './graph.js';
import {findRoutes, reverseRoute} from './shapes.js';

let graph = null;
let places = [];
let active = 0; // id of the newest find; any other id is stale

async function readMaybeGz(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error('Could not load ' + url + ' (' + res.status + ')');
  let buf = await res.arrayBuffer();
  const u = new Uint8Array(buf);
  if (u[0] === 0x1f && u[1] === 0x8b) {
    const stream = new Blob([buf]).stream().pipeThrough(new DecompressionStream('gzip'));
    buf = await new Response(stream).arrayBuffer();
  }
  return buf;
}

async function runFind(id, req) {
  if (!graph) { self.postMessage({type: 'error', id, message: 'The map is not loaded yet.'}); return; }
  try {
    for await (const item of findRoutes(graph, places, req, {shouldStop: () => active !== id})) {
      if (active !== id) return;
      if (item.type === 'route') self.postMessage({type: 'route', id, route: item.route});
      else self.postMessage({type: 'done', id, count: item.count, message: item.message});
    }
  } catch (e) {
    self.postMessage({type: 'error', id, message: String((e && e.message) || e)});
  }
}

self.onmessage = async (ev) => {
  const msg = ev.data || {};
  try {
    if (msg.type === 'load') {
      graph = parseGraph(await readMaybeGz(msg.graphUrl));
      places = JSON.parse(new TextDecoder().decode(await readMaybeGz(msg.placesUrl)));
      self.postMessage({type: 'ready', counts: {nodes: graph.N, edges: graph.E}});
    } else if (msg.type === 'find') {
      active = msg.id;
      await runFind(msg.id, msg.req);
    } else if (msg.type === 'cancel') {
      if (active === msg.id) active = 0;
    } else if (msg.type === 'snap') {
      const s = graph.snap(msg.point, msg.bike || 'road');
      graph.resetVirtual();
      self.postMessage({type: 'snapped', id: msg.id, point: s ? s.point : null, distM: s ? s.distM : null});
    } else if (msg.type === 'reverse') {
      self.postMessage({type: 'reversed', id: msg.id, route: graph ? reverseRoute(graph, places, msg.req, msg.route) : null});
    } else if (msg.type === 'near') {
      // Nearest known place to a point, for labels such as "Near Danville". Straight-line metres.
      const lon = msg.point[0], lat = msg.point[1];
      const kx = Math.cos(lat * Math.PI / 180) * 111320, ky = 110574;
      let best = null, bestD = Infinity;
      for (const p of places) {
        const dx = (p.p[0] - lon) * kx, dy = (p.p[1] - lat) * ky;
        const d = dx * dx + dy * dy;
        if (d < bestD) { bestD = d; best = p; }
      }
      self.postMessage({type: 'near', id: msg.id, name: best ? best.n : null, distM: best ? Math.sqrt(bestD) : null});
    } else if (msg.type === 'search') {
      const q = String(msg.q || '').trim().toLowerCase();
      const results = q
        ? places.filter((p) => p.n.toLowerCase().includes(q))
          .sort((a, b) => Number(b.n.toLowerCase().startsWith(q)) - Number(a.n.toLowerCase().startsWith(q)))
          .slice(0, 12).map((p) => ({n: p.n, k: p.k, p: p.p}))
        : [];
      self.postMessage({type: 'places', id: msg.id, results});
    }
  } catch (e) {
    self.postMessage({type: 'error', id: msg.id, message: String((e && e.message) || e)});
  }
};
