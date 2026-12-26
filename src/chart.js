// Elevation profile: coloured by grade, with pointer and keyboard scrubbing.
// Also exports the unit formatters the rest of the UI shares.

const SVG_NS = "http://www.w3.org/2000/svg";
const M_PER_MI = 1609.344;
const FT_PER_M = 3.28084;

/** Whole numbers with a thousands separator: 1,055. */
function group(n) {
  return Math.round(n).toLocaleString("en-US");
}
const PAD = { l: 40, r: 10, t: 10, b: 24 };
// Grade bands: upper bound in percent, and the colour token used for each.
const BANDS = [
  { max: 3, token: "--g1", label: "under 3%" },
  { max: 6, token: "--g2", label: "3 to 6%" },
  { max: 10, token: "--g3", label: "6 to 10%" },
  { max: Infinity, token: "--g4", label: "over 10%" },
];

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

/**
 * @param {HTMLElement} el
 * @param {{coords:number[][], cum:number[], id?:string}} route
 * @param {{onCursor?: (index:number, text:string) => void, units?: string}} [opts]
 */
export function elevationChart(el, route, opts = {}) {
  const units = opts.units || "imperial";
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

  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("class", "chart");
  svg.setAttribute("role", "slider");
  svg.setAttribute("tabindex", "0");
  svg.setAttribute("aria-label", "Elevation profile. Use the left and right arrow keys, or drag, to move along the ride.");
  svg.setAttribute("aria-valuemin", "0");
  svg.setAttribute("aria-valuemax", String(n - 1));
  el.replaceChildren(svg);

  let index = 0;
  let W = 300;
  let H = 170;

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

  function describe(i) {
    const d = fmtDist(cum[i], units);
    const e = fmtElev(ele[i], units);
    const g = grade[i].toFixed(1);
    return d + " · " + e + " · grade " + g + "%";
  }

  function draw() {
    W = Math.max(260, Math.round(el.clientWidth - 16) || 300);
    H = 170;
    svg.setAttribute("viewBox", "0 0 " + W + " " + H);
    svg.replaceChildren();
    const base = H - PAD.b;

    // Area under the profile
    let area = "M" + xOf(0).toFixed(1) + " " + base;
    for (let i = 0; i < n; i++) area += " L" + xOf(cum[i]).toFixed(1) + " " + yOf(ele[i]).toFixed(1);
    area += " L" + xOf(cum[n - 1]).toFixed(1) + " " + base + " Z";
    const areaPath = el_("path", { d: area });
    areaPath.style.fill = "var(--paper-3)";
    areaPath.style.stroke = "none";

    // Grade-coloured runs
    let run = null;
    let runBand = null;
    const flush = () => {
      if (run && run.length > 1) {
        const p = el_("path", { d: run.join(" "), fill: "none", "stroke-width": 4, "stroke-linejoin": "round", "stroke-linecap": "round" });
        p.style.stroke = "var(" + runBand.token + ")";
      }
      run = null;
    };
    for (let i = 0; i < n - 1; i++) {
      const band = bandOf(grade[i]);
      const x0 = xOf(cum[i]).toFixed(1), y0 = yOf(ele[i]).toFixed(1);
      const x1 = xOf(cum[i + 1]).toFixed(1), y1 = yOf(ele[i + 1]).toFixed(1);
      if (band !== runBand) {
        flush();
        runBand = band;
        run = ["M" + x0 + " " + y0];
      }
      run.push("L" + x1 + " " + y1);
    }
    flush();

    // Axes
    el_("line", { x1: PAD.l, y1: base, x2: W - PAD.r, y2: base, stroke: "currentColor", "stroke-width": 1 });
    const label = (x, y, text, anchor) => {
      const t = el_("text", { x, y, "text-anchor": anchor || "start", "font-size": 12, fill: "currentColor" });
      t.textContent = text;
      t.style.fontVariantNumeric = "tabular-nums";
      return t;
    };
    label(4, PAD.t + 10, fmtElev(eMax, units));
    label(4, base - 4, fmtElev(eMin, units));
    label(PAD.l, H - 6, "0");
    label(W - PAD.r, H - 6, fmtDist(total, units), "end");

    // Cursor
    const cx = xOf(cum[index]);
    el_("line", { x1: cx, y1: PAD.t, x2: cx, y2: base, stroke: "currentColor", "stroke-width": 2 });
    el_("circle", { cx, cy: yOf(ele[index]), r: 6, fill: "var(--ink)", stroke: "var(--paper)", "stroke-width": 2 });
    svg.setAttribute("aria-valuenow", String(index));
    svg.setAttribute("aria-valuetext", describe(index));
  }

  function setIndex(i, notify) {
    index = Math.min(n - 1, Math.max(0, i));
    draw();
    if (notify !== false) onCursor(index, describe(index));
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
    destroy() {
      if (ro) ro.disconnect();
      el.replaceChildren();
    },
    bands: BANDS,
  };
}
