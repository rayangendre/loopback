/**
 * Rider speed model (plan section 4). Units: speeds in m/s inside the model,
 * slopes as fractions (0.05 = 5 %), power in watts.
 */

export const K = {
  mass: 85, // kg, rider + bike
  crr: 0.005, // road rolling resistance
  crrGravel: 0.01,
  rho: 1.2, // air density, kg/m^3
  cdA: 0.32, // m^2
  g: 9.81,
  boostFactor: 1.3, // extra power above boostAboveGrade when boost is on
  boostAboveGrade: 0.03,
  descentCapMps: 30 * 0.44704, // 30 mph
};

const MPH = 0.44704;

/** Power needed to hold speed v (m/s) on slope (fraction). */
export function powerAtSpeed(v, slope, { gravel = false } = {}) {
  const crr = gravel ? K.crrGravel : K.crr;
  const norm = Math.sqrt(1 + slope * slope);
  const force = K.mass * K.g * ((crr + slope) / norm);
  return force * v + 0.5 * K.rho * K.cdA * v * v * v;
}

/** Speed (m/s) at which powerAtSpeed equals P on slope. Unique positive root (the function is convex). */
export function speedForPower(P, slope, { gravel = false } = {}) {
  let lo = 0;
  let hi = 100;
  for (let i = 0; i < 80; i++) {
    const mid = (lo + hi) / 2;
    if (powerAtSpeed(mid, slope, { gravel }) < P) lo = mid;
    else hi = mid;
  }
  return (lo + hi) / 2;
}

/**
 * Seconds elapsed at each point (times[0] = 0).
 * @param {number[][]} points [lon, lat, eleMetres]
 * @param {number[]} cum cumulative metres along points
 * @param {{flatMph?: number, surfaceAt?: (i:number)=>number, boost?: boolean}} opts
 *   surfaceAt(i) returns the surface index of point i; 1 and 2 use gravel rolling resistance.
 *   The rider's power is fixed by flatMph on the road; boost raises it 1.3x above 3 % grade.
 */
export function rideTimes(points, cum, { flatMph = 17, surfaceAt, boost = true } = {}) {
  const n = points.length;
  const out = new Float64Array(n);
  if (n < 2) return out;
  const P0 = powerAtSpeed(flatMph * MPH, 0);
  const total = cum[n - 1];
  const elevAt = (s) => {
    if (s <= 0) return points[0][2];
    if (s >= total) return points[n - 1][2];
    let lo = 0;
    let hi = n - 1;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (cum[mid] <= s) lo = mid;
      else hi = mid;
    }
    const d = cum[hi] - cum[lo];
    const t = d > 0 ? (s - cum[lo]) / d : 0;
    return points[lo][2] + t * (points[hi][2] - points[lo][2]);
  };
  for (let i = 0; i < n - 1; i++) {
    const d = cum[i + 1] - cum[i];
    if (!(d > 0)) {
      out[i + 1] = out[i];
      continue;
    }
    // Grade over a 60 m window centred on the segment.
    const mid = (cum[i] + cum[i + 1]) / 2;
    const lo = Math.max(0, mid - 30);
    const hi = Math.min(total, mid + 30);
    const grade = hi > lo ? (elevAt(hi) - elevAt(lo)) / (hi - lo) : 0;
    const P = P0 * (boost && grade > K.boostAboveGrade ? K.boostFactor : 1);
    const s = surfaceAt ? surfaceAt(i) : 0;
    let v = speedForPower(P, grade, { gravel: s === 1 || s === 2 });
    v = Math.min(v, K.descentCapMps);
    v = Math.max(v, 0.5);
    out[i + 1] = out[i] + d / v;
  }
  return out;
}
