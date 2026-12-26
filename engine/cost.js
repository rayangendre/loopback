/**
 * Edge cost model (plan section 4). Every term is >= 0, so cost >= length and
 * straight-line distance is an admissible A* estimate.
 */

const STRESS_PENALTY = [0, 0.15, 0.6, 2.0];

/**
 * @param {{bike?: "road"|"gravel", traffic?: "quiet"|"balanced"|"direct", hills?: "flatter"|"any"|"hillier"}} opts
 */
export function makeWeights({ bike = "road", traffic = "balanced", hills = "any" } = {}) {
  const T = traffic === "quiet" ? 2 : traffic === "direct" ? 0.3 : 1;
  const C = hills === "flatter" ? 12 : 0; // metres of cost per metre climbed
  const gravel = bike === "gravel";
  return {
    bike,
    T,
    C,
    S: gravel ? [0, 0.1, 0.6, 0] : [0, 0, 0, 0],
    blocked: gravel ? [false, false, false, false] : [false, true, true, false],
    stressPenalty: STRESS_PENALTY,
  };
}

/** Cost of half-edge h in metres-equivalent, or Infinity when not allowed or blocked. */
export function edgeCost(graph, h, w) {
  if (!graph.allowed(h)) return Infinity;
  const s = graph.surface(h);
  if (w.blocked[s]) return Infinity;
  const sp = w.stressPenalty[graph.stress(h) - 1];
  return graph.len(h) * (1 + w.T * sp + w.S[s]) + w.C * graph.climb(h);
}
