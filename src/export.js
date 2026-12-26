/**
 * Route exports: GPX 1.1 for Strava (no timestamps) and a TCX course for Garmin.
 * Importing this module touches no DOM. shareOrDownload() uses the DOM only when called.
 * @module export
 */

/** @typedef {[number, number, number]} Coord  lon, lat, metres */
/**
 * @typedef {{i:number, type:string, road?:string, distM?:number}} Turn
 * @typedef {{startM:number, endM:number, gainM:number, avgGrade?:number}} Climb
 * @typedef {{i:number, name?:string}} Turnaround
 * @typedef {{id?:string, shape?:string, name:string, coords:Coord[], cum?:number[], times?:number[],
 *   distM:number, turns?:Turn[], climbs?:Climb[], turnaround?:Turnaround|null, notes?:string[]}} Route
 *   times[i] is the cumulative ride time in seconds at coords[i]; cum[i] the cumulative metres.
 */

/** Epoch for every TCX timestamp: 2020-01-01T00:00:00Z. Times are offsets from it. */
export const TCX_EPOCH_MS = Date.UTC(2020, 0, 1);

const XML_DECL = '<?xml version="1.0" encoding="UTF-8"?>';
const ENTITIES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' };
const COURSE_NAME_MAX = 15;
const POINT_NAME_MAX = 10;

/**
 * Escape text for element content or attribute values, dropping characters XML 1.0 forbids.
 * @param {unknown} value
 * @returns {string}
 */
export function xmlEscape(value) {
  return String(value)
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, '')
    .replace(/[&<>"']/g, (c) => ENTITIES[c]);
}

/**
 * Collapse whitespace and keep at most max characters (code points).
 * @param {unknown} value
 * @param {number} max
 * @param {string} [fallback]
 * @returns {string}
 */
export function clip(value, max, fallback = '') {
  const s = String(value ?? '')
    .replace(/[\x00-\x1F\x7F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return Array.from(s).slice(0, max).join('').trim() || fallback;
}

/** A file-name base from the route name: "Iron Horse and Danville" -> "iron-horse-and-danville". */
export function fileBase(route) {
  const slug = String(route?.name ?? '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  return slug || 'loopback-ride';
}

const f6 = (n) => Number(n).toFixed(6);
const f1 = (n) => (Math.round(Number.isFinite(n) ? n * 10 : 0) / 10).toFixed(1);

/** @param {Route} route */
function assertRoute(route) {
  if (!route || !Array.isArray(route.coords) || route.coords.length < 2) {
    throw new Error('Nothing to export: the route has fewer than two points.');
  }
}

/** Ride distance at each point: route.cum when present, else spread evenly.
 * @param {Route} route @returns {number[]} */
function distances(route) {
  const n = route.coords.length;
  return route.coords.map((_, i) => {
    const v = route.cum?.[i];
    return Number.isFinite(v) ? v : ((route.distM ?? 0) * i) / (n - 1);
  });
}

/** Ride time at each point, forced to be non-decreasing.
 * @param {Route} route @returns {number[]} */
function pointTimes(route) {
  let prev = 0;
  return route.coords.map((_, i) => {
    const t = route.times?.[i];
    prev = Number.isFinite(t) ? Math.max(t, prev) : prev;
    return prev;
  });
}

/** First index whose distance reaches m. @param {number[]} dist @param {number} m */
function indexAtDistance(dist, m) {
  let i = 0;
  while (i < dist.length - 1 && dist[i] < m) i++;
  return i;
}

/**
 * GPX 1.1 track with elevation. Deliberately has no timestamps: a planned route, not an activity.
 * @param {Route} route
 * @returns {string}
 */
export function toGPX(route) {
  assertRoute(route);
  const name = xmlEscape(clip(route.name, 200, 'Loopback ride'));
  const points = route.coords
    .map(([lon, lat, ele]) => `      <trkpt lat="${f6(lat)}" lon="${f6(lon)}"><ele>${f1(ele)}</ele></trkpt>`)
    .join('\n');
  return `${XML_DECL}
<gpx version="1.1" creator="Loopback" xmlns="http://www.topografix.com/GPX/1/1" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:schemaLocation="http://www.topografix.com/GPX/1/1 http://www.topografix.com/GPX/1/1/gpx.xsd">
  <metadata><name>${name}</name></metadata>
  <trk>
    <name>${name}</name>
    <trkseg>
${points}
    </trkseg>
  </trk>
</gpx>
`;
}

/**
 * ISO 8601 UTC time for an offset in seconds from TCX_EPOCH_MS, whole seconds.
 * @param {number} seconds
 * @returns {string}
 */
export function tcxTime(seconds) {
  const ms = TCX_EPOCH_MS + Math.round((Number.isFinite(seconds) ? seconds : 0) * 1000);
  return new Date(ms).toISOString().replace('.000Z', 'Z');
}

/**
 * Turn, climb-top and turnaround course points, sorted by position along the ride.
 * @param {Route} route
 * @param {number[]} dist
 * @returns {{idx:number, name:string, type:string}[]}
 */
function coursePoints(route, dist) {
  const last = route.coords.length - 1;
  const clampIdx = (i) => Math.min(last, Math.max(0, Math.round(Number(i) || 0)));
  const found = [];
  for (const t of route.turns ?? []) {
    const kind = String(t.type ?? '').toLowerCase();
    if (kind.includes('u-turn')) {
      found.push({ idx: clampIdx(t.i), name: clip(t.road, POINT_NAME_MAX, 'U-turn'), type: 'Generic' });
    } else if (kind.includes('left')) {
      found.push({ idx: clampIdx(t.i), name: clip(t.road, POINT_NAME_MAX, 'Left'), type: 'Left' });
    } else if (kind.includes('right')) {
      found.push({ idx: clampIdx(t.i), name: clip(t.road, POINT_NAME_MAX, 'Right'), type: 'Right' });
    }
  }
  for (const c of route.climbs ?? []) {
    found.push({ idx: indexAtDistance(dist, c.endM), name: 'Climb top', type: 'Summit' });
  }
  if (route.turnaround) {
    found.push({ idx: clampIdx(route.turnaround.i), name: 'Turnaround', type: 'Generic' });
  }
  return found
    .map((p, k) => ({ ...p, k }))
    .sort((a, b) => a.idx - b.idx || a.k - b.k)
    .map(({ idx, name, type }) => ({ idx, name, type }));
}

/**
 * TCX course (Garmin Connect / devices): one Lap, a Track with times from the speed model,
 * and CoursePoints for turns, climb tops and the turnaround, in time order.
 * @param {Route} route
 * @returns {string}
 */
export function toTCX(route) {
  assertRoute(route);
  const { coords } = route;
  const last = coords.length - 1;
  const times = pointTimes(route);
  const dist = distances(route);
  const name = xmlEscape(clip(route.name, COURSE_NAME_MAX, 'Loopback ride'));
  const latlon = (i) => `<LatitudeDegrees>${f6(coords[i][1])}</LatitudeDegrees><LongitudeDegrees>${f6(coords[i][0])}</LongitudeDegrees>`;
  const el = (tag, i) => `<${tag}>${latlon(i)}</${tag}>`;
  const track = coords
    .map((c, i) => `        <Trackpoint><Time>${tcxTime(times[i])}</Time><Position>${latlon(i)}</Position><AltitudeMeters>${f1(c[2])}</AltitudeMeters><DistanceMeters>${f1(dist[i])}</DistanceMeters></Trackpoint>`)
    .join('\n');
  const points = coursePoints(route, dist)
    .map((p) => `
      <CoursePoint><Name>${xmlEscape(p.name)}</Name><Time>${tcxTime(times[p.idx])}</Time><Position>${latlon(p.idx)}</Position><AltitudeMeters>${f1(coords[p.idx][2])}</AltitudeMeters><PointType>${p.type}</PointType></CoursePoint>`)
    .join('');
  const notes = (route.notes ?? []).map((n) => clip(n, 500)).filter(Boolean).join('. ');
  const notesXml = notes ? `      <Notes>${xmlEscape(notes)}</Notes>
` : '';
  return `${XML_DECL}
<TrainingCenterDatabase xmlns="http://www.garmin.com/xmlschemas/TrainingCenterDatabase/v2" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:schemaLocation="http://www.garmin.com/xmlschemas/TrainingCenterDatabase/v2 https://www8.garmin.com/xmlschemas/TrainingCenterDatabasev2.xsd">
  <Courses>
    <Course>
      <Name>${name}</Name>
      <Lap><TotalTimeSeconds>${f1(times[last])}</TotalTimeSeconds><DistanceMeters>${f1(route.distM)}</DistanceMeters>${el('BeginPosition', 0)}${el('EndPosition', last)}<Intensity>Active</Intensity></Lap>
      <Track>
${track}
      </Track>
${notesXml}${points}
    </Course>
  </Courses>
</TrainingCenterDatabase>
`;
}

/**
 * Offer a file through the share sheet when the browser can share files; otherwise download it.
 * @param {string} filename
 * @param {string} mime
 * @param {string} text
 * @returns {Promise<'shared'|'cancelled'|'downloaded'>}
 */
export async function shareOrDownload(filename, mime, text) {
  const blob = new Blob([text], { type: mime });
  const nav = globalThis.navigator;
  if (typeof File === 'function' && nav?.canShare && nav?.share) {
    const file = new File([blob], filename, { type: mime });
    if (nav.canShare({ files: [file] })) {
      try {
        await nav.share({ files: [file], title: filename });
        return 'shared';
      } catch (err) {
        if (err?.name === 'AbortError') return 'cancelled';
        // Sharing failed for another reason: fall through to a download.
      }
    }
  }
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  return 'downloaded';
}
