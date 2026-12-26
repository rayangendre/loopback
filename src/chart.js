// Elevation profile: plain, grade, road type or surface colouring, with a scrub cursor, mile ticks and named climbs.
// Also exports the unit formatters the rest of the UI shares.

const SVG_NS = "http://www.w3.org/2000/svg";
const M_PER_MI = 1609.344;
const FT_PER_M = 3.28084;

/** Whole numbers with a thousands separator: 1,055. */
function group(n) {
  return Math.round(n).toLocaleString("en-US");
}

// Grade bands: upper bound in percent, and the colour token used for each.
const BANDS = [
  { max: 3, token: "--g1", label: "under 3%" },
  { max: 6, token: "--g2", label: "3 to 6%" },
  { max: 10, token: "--g3", label: "6 to 10%" },
  { max: Infinity, token: "--g4", label: "over 10%" },
];
const CLASS_TOKENS = ["--k1", "--k2", "--k3", "--k4", "--k5", "--k6"];
export const MODES = ["plain", "grade", "road", "surface"];

/** @param {number} m @param {string} units */
export function fmtDist(m, units) {
  if (units === "metric") {
    const km = m / 1000;
    return (km < 10 ? km.toFixed(1) : String(Math.round(km))) + " km";
  }
  const mi = m / M_PER_MI;
  return (mi < 10 ? mi.toFixed(1) : String(Math.round(mi))) + " mi";
}

/** @param {number} m @param {string} units */
export function fmtElev(m, units) {
  return units === "metric" ? group(m) + " m" : group(m * FT_PER_M) + " ft";
}

/** @param {number} s seconds, rounded to whole minutes */
export function fmtDuration(s) {
  const mins = Math.max(1, Math.round(s / 60));
  const h = Math.floor(mins / 60);
  const mm = mins % 60;
  if (h === 0) return mm + " min";
  return h + " h " + (mm < 10 ? "0" + mm : String(mm)) + " min";
}

/** Time range for a planned ride: plus or minus 8%, rounded to 5 minutes. */
export function fmtTimeRange(s) {
  const lo = Math.max(60, Math.round((s * 0.92) / 300) * 300);
  const hi = Math.max(lo + 300, Math.round((s * 1.08) / 300) * 300);
  return fmtDuration(lo) + " to " + fmtDuration(hi);
}

/** A tick step of 1, 2, 5 or 10 times a power of ten, giving at most maxTicks ticks. */
function niceStep(span, maxTicks) {
  const raw = span / Math.max(1, maxTicks);
  const pow = Math.pow(10, Math.floor(Math.log10(raw || 1)));
  for (const m of [1, 2, 5, 10]) if (m * pow >= raw) return m * pow;
  return 10 * pow;
}

/**
 * Colour series for the profile. A route may carry per-point arrays aligned with coords:
 * route.perPoint.road (indexes into perPoint.roadLabels) and route.perPoint.surface (indexes into perPoint.surfaceLabels).
 * Without them the Road and Surface modes are not offered.
 */
function seriesOf(route) {
  const pp = route.perPoint || {};
  const pick = (values, labels) => (Array.isArray(values) && Array.isArray(labels) && values.length === route.coords.length ? { values, labels } : null);
  return { road: pick(pp.road, pp.roadLabels), surface: pick(pp.surface, pp.surfaceLabels) };
}

/**
 * @param {HTMLElement} el
 * @param {{coords:number[][], cum:number[], climbs?:object[], perPoint?:object}} route
 * @param {{onCursor?: (index:number, text:string, info:object) => void, units?: string, mode?: string}} [opts]
 */
export function elevationChart(el, route, opts = {}) {
  const imperial = (opts.units || "imperial") !== "metric";
  const onCursor = opts.onCursor || (() => {});
  const coords = route.coords;
  const cum = route.cum;
  const n = coords.length;
  const total = cum[n - 1] || 1;
  const ele = coords.map((c) => c[2] || 0);
  const grade = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const a = Math.max(0, i - 4);
    const b = Math.min(n - 1, i + 4);
    const dd = cum[b] - cum[a];
    grade[i] = dd > 1 ? ((ele[b] - ele[a]) / dd) * 100 : 0;
  }
  let eMin = Math.min(...ele);
  let eMax = Math.max(...ele);
  if (eMax - eMin < 10) eMax = eMin + 10;
  const series = seriesOf(route);
  const available = (m) => (m === "road" ? !!series.road : m === "surface" ? !!series.surface : true);
  let mode = MODES.includes(opts.mode) && available(opts.mode) ? opts.mode : "plain";

  const distUnitM = imperial ? M_PER_MI : 1000;
  const distUnit = imperial ? "mi" : "km";
  const eUnit = imperial ? "ft" : "m";
  const toEle = (m) => (imperial ? m * FT_PER_M : m);

  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("class", "chart");
  svg.setAttribute("role", "slider");
  svg.setAttribute("tabindex", "0");
  svg.setAttribute("aria-label", "Elevation profile. Use the left and right arrow keys, or drag, to move along the ride.");
  svg.setAttribute("aria-valuemin", "0");
  svg.setAttribute("aria-valuemax", String(n - 1));
  el.replaceChildren(svg);

  const PAD = { l: 44, r: 12, t: 22, b: 24 };
  let index = 0;
  let W = 300;
  let H = 150;

  const xOf = (d) => PAD.l + (d / total) * (W - PAD.l - PAD.r);
  const yOf = (e) => PAD.t + (H - PAD.t - PAD.b) * (1 - (e - eMin) / (eMax - eMin));

  function el_(name, attrs, parent) {
    const node = document.createElementNS(SVG_NS, name);
    for (const k of Object.keys(attrs)) node.setAttribute(k, String(attrs[k]));
    (parent || svg).appendChild(node);
    return node;
  }

  function bandOf(g) {
    const a = Math.abs(g);
    for (const b of BANDS) if (a < b.max) return b;
    return BANDS[BANDS.length - 1];
  }

  function roadAt(i) {
    const pp = route.perPoint || {};
    if (Array.isArray(pp.name) && Array.isArray(pp.names)) return pp.names[pp.name[i]] || null;
    if (!series.road) return null;
    return series.road.labels[series.road.values[i]] || null;
  }

  /** The readout for a point: mile, elevation, grade and road when known. */
  function describe(i) {
    const mile = (cum[i] / distUnitM).toFixed(1);
    const elev = group(toEle(ele[i])) + " " + eUnit;
    const g = grade[i].toFixed(1);
    const road = roadAt(i);
    const info = { mile: Number(mile), elevation: Math.round(toEle(ele[i])), grade: Number(g), road };
    const text = mile + " " + distUnit + ", " + elev + ", " + g + "% grade" + (road ? ", " + road : "");
    return { text, info };
  }

  function drawRuns(keyOf, tokenOf) {
    let run = null;
    let runKey = null;
    const flush = () => {
      if (run && run.length > 1) {
        const p = el_("path", { d: run.join(" "), fill: "none", "stroke-width": 3, "stroke-linejoin": "round", "stroke-linecap": "round" });
        p.style.stroke = "var(" + tokenOf(runKey) + ")";
      }
      run = null;
    };
    for (let i = 0; i < n - 1; i++) {
      const key = keyOf(i);
      const x0 = xOf(cum[i]).toFixed(1), y0 = yOf(ele[i]).toFixed(1);
      const x1 = xOf(cum[i + 1]).toFixed(1), y1 = yOf(ele[i + 1]).toFixed(1);
      if (key !== runKey) {
        flush();
        runKey = key;
        run = ["M" + x0 + " " + y0];
      }
      run.push("L" + x1 + " " + y1);
    }
    flush();
  }

  function draw() {
    W = Math.max(260, Math.round(el.clientWidth) || 300);
    H = Math.max(120, Math.round(el.clientHeight) || 150);
    svg.setAttribute("viewBox", "0 0 " + W + " " + H);
    svg.replaceChildren();
    const base = H - PAD.b;

    // Soft fill under the whole profile
    let area = "M" + xOf(0).toFixed(1) + " " + base;
    for (let i = 0; i < n; i++) area += " L" + xOf(cum[i]).toFixed(1) + " " + yOf(ele[i]).toFixed(1);
    area += " L" + xOf(cum[n - 1]).toFixed(1) + " " + base + " Z";
    const fillPath = el_("path", { d: area });
    fillPath.style.fill = "var(--accent)";
    fillPath.setAttribute("fill-opacity", "0.14");

    // Profile line, coloured for the mode
    if (mode === "plain") {
      const pts = [];
      for (let i = 0; i < n; i++) pts.push((i ? "L" : "M") + xOf(cum[i]).toFixed(1) + " " + yOf(ele[i]).toFixed(1));
      const line = el_("path", { d: pts.join(" "), fill: "none", "stroke-width": 2.5, "stroke-linejoin": "round", "stroke-linecap": "round" });
      line.style.stroke = "var(--accent)";
    } else if (mode === "grade") {
      drawRuns((i) => bandOf(grade[i]).token, (tok) => tok);
    } else if (mode === "road") {
      drawRuns((i) => series.road.values[i], (k) => CLASS_TOKENS[k % CLASS_TOKENS.length]);
    } else if (mode === "surface") {
      drawRuns((i) => series.surface.values[i], (k) => CLASS_TOKENS[k % CLASS_TOKENS.length]);
    }

    // Axes
    el_("line", { x1: PAD.l, y1: base, x2: W - PAD.r, y2: base, stroke: "currentColor", "stroke-width": 1, opacity: "0.5" });
    const label = (x, y, text, anchor) => {
      const t = el_("text", { x, y, "text-anchor": anchor || "start", "font-size": 13, fill: "currentColor" });
      t.textContent = text;
      t.style.fontVariantNumeric = "tabular-nums";
      return t;
    };
    // Elevation axis: the top and bottom values, in feet or metres
    const eTop = Math.ceil(toEle(eMax) / 50) * 50;
    const eBottom = Math.floor(toEle(eMin) / 50) * 50;
    label(4, yOf(imperial ? eTop / FT_PER_M : eTop) + 4, group(eTop) + " " + eUnit);
    if (eTop - eBottom > 60) label(4, yOf(imperial ? eBottom / FT_PER_M : eBottom) - 2, group(eBottom));
    // Mile (or km) ticks along the bottom
    const span = total / distUnitM;
    const maxTicks = Math.max(2, Math.floor((W - PAD.l - PAD.r) / 64));
    const step = niceStep(span, maxTicks);
    for (let d = 0; d <= span + 1e-9; d += step) {
      const v = Math.round(d * 100) / 100;
      const x = xOf(v * distUnitM);
      el_("line", { x1: x, y1: base, x2: x, y2: base + 4, stroke: "currentColor", "stroke-width": 1, opacity: "0.5" });
      label(x, H - 6, v + (v === Math.round(span) ? " " + distUnit : ""), v === 0 ? "start" : "middle");
    }

    // Named climbs, labelled at their tops. The biggest go first; a label that would touch another is left out.
    const taken = [];
    (route.climbs || []).map((c, k) => ({ c, k })).sort((p, q) => q.c.gainM - p.c.gainM).forEach(({ c, k }) => {
      let i0 = 0;
      while (i0 < n - 1 && cum[i0] < c.startM) i0++;
      let i1 = i0;
      while (i1 < n - 1 && cum[i1] < c.endM) i1++;
      let peak = i0;
      for (let i = i0; i <= i1; i++) if (ele[i] > ele[peak]) peak = i;
      const text = c.name || "Climb " + (k + 1);
      const half = text.length * 3.6 + 6;
      const x = Math.min(W - PAD.r - half, Math.max(PAD.l + half, xOf(cum[peak])));
      const y = Math.max(12, yOf(ele[peak]) - 8);
      el_("circle", { cx: xOf(cum[peak]), cy: yOf(ele[peak]), r: 3, fill: "var(--text)" });
      if (taken.some((t) => Math.abs(t.x - x) < t.half + half && Math.abs(t.y - y) < 16)) return;
      taken.push({ x, y, half });
      label(x, y, text, "middle").style.fill = "var(--text)";
    });

    // Scrub cursor
    const cx = xOf(cum[index]);
    el_("line", { x1: cx, y1: PAD.t, x2: cx, y2: base, stroke: "currentColor", "stroke-width": 1.5 });
    el_("circle", { cx, cy: yOf(ele[index]), r: 6, fill: "var(--accent)", stroke: "var(--surface)", "stroke-width": 2 });
    svg.setAttribute("aria-valuenow", String(index));
    svg.setAttribute("aria-valuetext", describe(index).text);
  }

  function setIndex(i, notify) {
    index = Math.min(n - 1, Math.max(0, i));
    draw();
    if (notify !== false) {
      const d = describe(index);
      onCursor(index, d.text, d.info);
    }
  }

  /** @param {PointerEvent} ev */
  function indexFromEvent(ev) {
    const rect = svg.getBoundingClientRect();
    const scale = W / rect.width;
    const x = (ev.clientX - rect.left) * scale;
    const d = Math.min(total, Math.max(0, ((x - PAD.l) / (W - PAD.l - PAD.r)) * total));
    let lo = 0, hi = n - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (cum[mid] < d) lo = mid + 1; else hi = mid;
    }
    return lo;
  }

  let dragging = false;
  svg.addEventListener("pointerdown", (ev) => {
    dragging = true;
    svg.setPointerCapture(ev.pointerId);
    setIndex(indexFromEvent(ev));
  });
  svg.addEventListener("pointermove", (ev) => {
    if (dragging) setIndex(indexFromEvent(ev));
  });
  const endDrag = () => { dragging = false; };
  svg.addEventListener("pointerup", endDrag);
  svg.addEventListener("pointercancel", endDrag);

  svg.addEventListener("keydown", (ev) => {
    const step = Math.max(1, Math.round(n / 100));
    let next = null;
    if (ev.key === "ArrowRight" || ev.key === "ArrowUp") next = index + step;
    else if (ev.key === "ArrowLeft" || ev.key === "ArrowDown") next = index - step;
    else if (ev.key === "Home") next = 0;
    else if (ev.key === "End") next = n - 1;
    if (next === null) return;
    ev.preventDefault();
    setIndex(next);
  });

  let ro = null;
  if (typeof ResizeObserver !== "undefined") {
    ro = new ResizeObserver(() => draw());
    ro.observe(el);
  }

  draw();
  return {
    setIndex: (i) => setIndex(i, false),
    /** Switch the colouring. Returns false when the route has no data for that mode. */
    setMode(m) {
      if (!MODES.includes(m) || !available(m)) return false;
      mode = m;
      draw();
      return true;
    },
    mode: () => mode,
    available,
    destroy() {
      if (ro) ro.disconnect();
      el.replaceChildren();
    },
    bands: BANDS,
  };
}
