// Panel: the sheet's markup behaviour. Renders from the state app.js owns and reports user actions through handlers.
import { elevationChart, fmtDist, fmtElev, fmtDuration, MODES } from "./chart.js";
import { toGPX, toTCX, shareOrDownload, fileBase } from "./export.js";
import { LINKS } from "../config.js";

const SHAPE_LABEL = { loop: "Loop", outback: "Out and back", oneway: "One way" };
const STRESS_NAMES = ["Quiet roads", "Some traffic", "Busy", "Very busy"];
const SURFACE_LABEL = { paved: "Paved", good: "Good unpaved", rough: "Rough unpaved", unknown: "Not mapped" };
const SURFACE_KEYS = ["paved", "good", "rough", "unknown"];
const GRADE_NAMES = ["under 3%", "3 to 6%", "6 to 10%", "over 10%"];
const SVG_NS = "http://www.w3.org/2000/svg";

/** Small DOM builder. Text is always set with textContent, never innerHTML. */
function mk(tag, props, ...kids) {
  const node = document.createElement(tag);
  if (props) {
    for (const k of Object.keys(props)) {
      const v = props[k];
      if (v === undefined || v === null || v === false) continue;
      if (k === "class") node.className = v;
      else if (k === "text") node.textContent = v;
      else if (k.startsWith("on")) node.addEventListener(k.slice(2), v);
      else if (v === true) node.setAttribute(k, "");
      else node.setAttribute(k, String(v));
    }
  }
  for (const c of kids.flat()) {
    if (c === null || c === undefined || c === false) continue;
    node.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return node;
}

/** Short durations for the figures: 1h 45m, 2h, 40m. */
function shortDur(s) {
  const mins = Math.max(1, Math.round(s / 60));
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  if (h === 0) return m + "m";
  return m ? h + "h " + m + "m" : h + "h";
}
/** Time range for a planned ride, plus or minus 8%, rounded to 5 minutes. */
function timeRange(s) {
  const lo = Math.max(60, Math.round((s * 0.92) / 300) * 300);
  const hi = Math.max(lo + 300, Math.round((s * 1.08) / 300) * 300);
  return shortDur(lo) + " to " + shortDur(hi);
}

/** Chevron for the back button, drawn as SVG. */
function chevron() {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  const p = document.createElementNS(SVG_NS, "path");
  p.setAttribute("d", "M15 5l-7 7 7 7");
  svg.append(p);
  return svg;
}

const $ = (id) => document.getElementById(id);
const pctOf = (part, total) => (total ? Math.round((part / total) * 100) : 0);
const distNum = (m, units) => fmtDist(m, units).replace(/ (mi|km)$/, "");
const elevNum = (m, units) => fmtElev(m, units).replace(/ (ft|m)$/, "");
const distUnit = (units) => (units === "metric" ? "km" : "mi");
const elevUnit = (units) => (units === "metric" ? "m" : "ft");
const coordText = (p) => p.lat.toFixed(4) + ", " + p.lon.toFixed(4);
/** A point's name: its label ("Near Danville", "My location") or its coordinates. */
const where = (p) => p.label || coordText(p);

/** Traffic bar: four stress levels, quiet to very busy. */
function trafficBar(route, tall) {
  const total = route.distM || 1;
  const parts = route.stressM || [0, 0, 0, 0];
  const pct = parts.map((m) => pctOf(m, total));
  const label = "Traffic: " + pct.map((p, i) => p + "% " + STRESS_NAMES[i].toLowerCase()).join(", ");
  return mk("div", { class: "traffic-bar" + (tall ? " tall" : ""), role: "img", "aria-label": label },
    parts.map((m, i) => mk("span", { class: "stress-" + (i + 1), style: "width:" + (m / total) * 100 + "%" })));
}

/** One-line traffic summary for a card: quiet share and busy share. */
function trafficLine(route) {
  const total = route.distM || 1;
  const s = route.stressM || [0, 0, 0, 0];
  return pctOf(s[0], total) + "% quiet roads, " + pctOf(s[2] + s[3], total) + "% busy";
}

/** Pointer-driven reordering of the points list. The arrow buttons do the same job. */
function attachDrag(list, onMove) {
  let from = -1;
  let to = -1;
  let row = null;
  list.addEventListener("pointerdown", (ev) => {
    const grip = ev.target.closest(".grip");
    if (!grip) return;
    ev.preventDefault();
    row = grip.closest("li");
    from = Number(row.dataset.index);
    to = from;
    row.classList.add("dragging");
    grip.setPointerCapture(ev.pointerId);
  });
  list.addEventListener("pointermove", (ev) => {
    if (!row) return;
    const rows = [...list.querySelectorAll("li[data-index]")];
    let target = rows.length - 1;
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i].getBoundingClientRect();
      if (ev.clientY < r.top + r.height / 2) { target = i; break; }
    }
    to = target;
  });
  const finish = () => {
    if (!row) return;
    row.classList.remove("dragging");
    const f = from;
    const t = to;
    row = null;
    if (f >= 0 && t >= 0 && f !== t) onMove(f, t);
  };
  list.addEventListener("pointerup", finish);
  list.addEventListener("pointercancel", () => { if (row) row.classList.remove("dragging"); row = null; });
}

/** Saved rides, as a plain list with Open and Remove. Used in the form and in Settings. */
function rideList(ul, rides, units, h) {
  ul.replaceChildren();
  for (const r of rides) {
    const route = r.route || {};
    ul.append(mk("li", null,
      mk("div", null,
        mk("span", { class: "pl-name", text: r.name }),
        mk("span", { class: "pl-sub", text: distNum(route.distM || 0, units) + " " + distUnit(units) + ", " + elevNum(route.climbM || 0, units) + " " + elevUnit(units) + " climbing" })),
      mk("div", { class: "pl-actions" },
        mk("button", { type: "button", class: "text-btn", "aria-label": "Open saved ride " + r.name, onclick: () => h.onOpenSaved(r.id), text: "Open" }),
        mk("button", { type: "button", class: "text-btn", "aria-label": "Remove saved ride " + r.name, onclick: () => h.onRemoveSaved(r.id), text: "Remove" }))));
  }
}

/** @param {Record<string, Function>} h handlers from app.js */
export function createPanel(h) {
  let chart = null;
  let toastTimer = 0;
  let lastCardIndex = -1;
  let detailKey = null;
  let units = "imperial";
  let shownStart = null;

  function toast(msg, ms = 3200) {
    const t = $("toast");
    t.textContent = msg;
    t.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { t.hidden = true; }, ms);
  }

  function sendFile(route, kind, helpEl) {
    const isGpx = kind === "gpx";
    const text = isGpx ? toGPX(route) : toTCX(route);
    const mime = isGpx ? "application/gpx+xml" : "application/vnd.garmin.tcx+xml";
    shareOrDownload(fileBase(route) + "." + kind, mime, text)
      .then((how) => {
        helpEl.open = true;
        if (how !== "cancelled") toast(kind.toUpperCase() + " ready. Follow the steps below.");
      })
      .catch(() => toast("Could not save the file."));
  }

  function renderDetail(state, route) {
    const u = state.settings.units;
    const box = $("detail");
    const elevSlot = $("elev");
    box.replaceChildren();
    if (elevSlot) elevSlot.hidden = true;
    if (chart) { chart.destroy(); chart = null; }
    const desktop = window.matchMedia("(min-width: 900px)").matches;

    const back = mk("button", { type: "button", class: "icon-btn", "aria-label": "Back to rides", onclick: () => h.onDetailBack() }, chevron());

    const stravaHelp = mk("details", { class: "more" },
      mk("summary", { text: "Add to Strava" }),
      mk("div", { class: "help-body" },
        mk("ol", null,
          mk("li", { text: "On the Strava website, choose Dashboard." }),
          mk("li", { text: "Choose My Routes, then Create New Route." }),
          mk("li", { text: "Choose the upload button, pick the GPX file you just saved, then Save." })),
        mk("p", { text: "The upload may need a Strava subscription. Strava does not say so on its help page." }),
        mk("p", { text: "This is website only. The app cannot send the route to your account." }),
        mk("p", null, mk("a", { href: LINKS.stravaRouteHelp, target: "_blank", rel: "noopener" }, "Strava help: create a route from a GPX file"))));
    const garminHelp = mk("details", { class: "more" },
      mk("summary", { text: "Add to Garmin" }),
      mk("div", { class: "help-body" },
        mk("ol", null,
          mk("li", { text: "Open Garmin Connect on the web." }),
          mk("li", { text: "Choose Training & Planning, then Courses." }),
          mk("li", { text: "Choose Import, pick the TCX file you just saved, and save it as a course." }),
          mk("li", { text: "Choose Send to Device and pick your unit." })),
        mk("p", { text: "Garmin sometimes renames these menus." }),
        mk("p", { text: "Garmin Connect may drop the turn cues when it imports the file. To keep them, connect the Garmin by USB and copy the TCX into its Garmin/NewFiles folder." }),
        mk("p", null, mk("a", { href: LINKS.garminCourses, target: "_blank", rel: "noopener" }, "Garmin Connect courses"))));

    const st = route.stats || {};
    const sm = route.surfaceM || {};
    const sTotal = SURFACE_KEYS.reduce((a, k) => a + (sm[k] || 0), 0) || 1;
    const stress = route.stressM || [0, 0, 0, 0];
    const sPct = stress.map((m) => pctOf(m, route.distM || 1));
    const letter = String.fromCharCode(65 + Math.max(0, state.routes.indexOf(route)));
    const summary = route.name + ": " + distNum(route.distM, u) + " " + distUnit(u) + ", " + elevNum(route.climbM, u) + " " + elevUnit(u) + " climbing, about " + timeRange(route.timeS) + ".";
    const fig = (v, l, small) => mk("div", { class: "fig" }, mk("span", { class: small ? "v small" : "v", text: v }), mk("span", { class: "l", text: l }));

    // 2. Ride header card, with a small elevation sparkline.
    const coords = route.coords || [];
    const cum = route.cum || [];
    const n = Math.min(coords.length, cum.length);
    const spark = document.createElementNS(SVG_NS, "svg");
    spark.setAttribute("viewBox", "0 0 100 30");
    spark.setAttribute("preserveAspectRatio", "none");
    spark.setAttribute("class", "spark");
    spark.setAttribute("aria-hidden", "true");
    if (n >= 2) {
      let lo = Infinity, hi = -Infinity;
      for (let i = 0; i < n; i++) { const e = coords[i][2] || 0; if (e < lo) lo = e; if (e > hi) hi = e; }
      const span = hi - lo || 1;
      const total = cum[n - 1] || 1;
      let d = "";
      for (let i = 0; i < n; i++) {
        const e = coords[i][2] || 0;
        d += (i ? "L" : "M") + ((cum[i] / total) * 100).toFixed(2) + " " + (1 + (1 - (e - lo) / span) * 27).toFixed(2) + " ";
      }
      const p = document.createElementNS(SVG_NS, "path");
      p.setAttribute("d", d.trim());
      p.setAttribute("style", "stroke:var(--accent);fill:none;stroke-width:1.5;vector-effect:non-scaling-stroke");
      spark.append(p);
    }
    const header = mk("div", { class: "ride-card" },
      mk("div", { class: "ride-top" },
        mk("span", { class: "badge", text: letter }),
        mk("h2", { id: "detail-name", text: route.name })),
      spark,
      mk("div", { class: "figures" },
        fig(distNum(route.distM, u) + " " + distUnit(u), "Distance"),
        fig(elevNum(route.climbM, u) + " " + elevUnit(u), "Climbing"),
        fig(timeRange(route.timeS), "Time, estimated", true)));

    // 3. Main send button, with a menu of Strava and Garmin, and their help under it.
    const sendBtn = mk("button", { type: "button", class: "btn primary block", "aria-expanded": "false", text: "Send to Strava or Garmin" });
    const sendMenu = mk("div", { class: "send-menu", hidden: true },
      mk("button", { type: "button", class: "btn", text: "Strava (GPX file)", onclick: () => sendFile(route, "gpx", stravaHelp) }),
      mk("button", { type: "button", class: "btn", text: "Garmin (TCX file)", onclick: () => sendFile(route, "tcx", garminHelp) }),
      stravaHelp, garminHelp);
    sendBtn.addEventListener("click", () => {
      const opening = sendMenu.hidden;
      sendMenu.hidden = !opening;
      sendBtn.setAttribute("aria-expanded", String(opening));
    });
    const sendBlock = mk("div", { class: "send" }, sendBtn, sendMenu);

    // 4. Action row.
    const actions = mk("div", { class: "actions" },
      mk("button", { type: "button", class: "btn", "aria-label": "Save ride", text: "Save", onclick: () => h.onSave(route) }),
      mk("button", { type: "button", class: "btn", text: "Share", onclick: () => {
        if (navigator.share) { navigator.share({ title: route.name, text: summary }).catch(() => {}); return; }
        if (navigator.clipboard) {
          navigator.clipboard.writeText(summary).then(() => toast("Summary copied."), () => toast("Could not copy the summary."));
        } else toast("Sharing is not available here.");
      } }),
      mk("button", { type: "button", class: "btn", text: "Flyover", disabled: typeof h.onFlyover !== "function", onclick: () => h.onFlyover(route.id) }),
      mk("button", { type: "button", class: "btn", text: "Reverse", disabled: typeof h.onReverse !== "function", onclick: () => h.onReverse(route.id) }));

    // 5. Tabs. Switching only shows and hides panels; the chart is not rebuilt.
    const climbCount = (route.climbs || []).length;
    const cueCount = (route.turns || []).length;
    const tabDefs = [
      ["overview", "Overview"],
      ["climbs", "Climbs (" + climbCount + ")"],
      ["cues", "Cues (" + cueCount + ")"],
      ["stops", "Stops"],
    ];
    const tabBtns = tabDefs.map(([key, label], i) => mk("button", {
      type: "button", role: "tab", id: "tab-" + key, "aria-selected": i === 0 ? "true" : "false", text: label,
      onclick: () => selectTab(key),
    }));
    const panels = {};
    function selectTab(key) {
      tabDefs.forEach(([k], i) => {
        tabBtns[i].setAttribute("aria-selected", String(k === key));
        panels[k].hidden = k !== key;
      });
    }
    const tablist = mk("div", { role: "tablist", class: "tabs", "aria-label": "Ride details" }, tabBtns);

    // 6. Overview.
    const figs = [];
    if (st.avgMovingMph != null) figs.push(fig(u === "metric" ? (st.avgMovingMph * 1.609344).toFixed(1) + " km/h" : Number(st.avgMovingMph).toFixed(1) + " mph", "Average moving speed"));
    if (st.steepest150Pct != null) figs.push(fig(Math.round(st.steepest150Pct) + "%", u === "metric" ? "Steepest 150 m" : "Steepest 500 ft"));
    if (st.highPointM != null) figs.push(fig(fmtElev(st.highPointM, u), "High point"));
    if (st.backBy != null) figs.push(fig(String(st.backBy), route.shape === "oneway" ? "There by, leaving now" : "Back by, leaving now"));
    if (st.sunset != null) figs.push(fig(String(st.sunset), "Sunset today"));
    if (st.trafficLights != null) figs.push(fig(String(st.trafficLights), "Traffic lights"));

    const rt = Array.isArray(st.roadTypes) ? st.roadTypes : null;
    const roadBlock = rt && rt.length ? (() => {
      const total = rt.reduce((a, r) => a + (r.distM || 0), 0) || 1;
      const kls = (i) => "k" + (Math.min(rt[i].type != null ? rt[i].type : i, 5) + 1);
      return mk("div", { class: "section" }, mk("h3", { text: "Road types" }),
        mk("div", { class: "roadbar", role: "img", "aria-label": "Road types: " + rt.map((r) => r.label + " " + fmtDist(r.distM || 0, u)).join(", ") },
          rt.map((r, i) => mk("span", { class: kls(i), style: "width:" + ((r.distM || 0) / total) * 100 + "%" }))),
        mk("ul", { class: "legend", "aria-hidden": "true" },
          rt.map((r, i) => mk("li", null, mk("i", { class: kls(i) }), mk("span", { text: r.label }), mk("b", { text: pctOf(r.distM || 0, total) + "%" })))));
    })() : null;

    const overview = [
      figs.length ? mk("div", { class: "figgrid" }, figs) : null,
      st.afterDark ? mk("p", { class: "after-dark", text: "You would finish after sunset. Bring lights." }) : null,
      route.shape === "outback" && route.out && route.back
        ? mk("p", { class: "hint", text: "Out: " + fmtElev(route.out.climbM, u) + " climbing in " + fmtDuration(route.out.timeS) + ". Back: " + fmtElev(route.back.climbM, u) + " in " + fmtDuration(route.back.timeS) + "." })
        : null,
      roadBlock,
      mk("div", { class: "section" },
        mk("h3", { text: "Traffic" }),
        trafficBar(route, true),
        mk("ul", { class: "legend", "aria-hidden": "true" },
          STRESS_NAMES.map((name, i) => mk("li", null, mk("i", { class: "stress-" + (i + 1) }), mk("span", { text: name }), mk("b", { text: sPct[i] + "%" }))))),
      mk("div", { class: "section" }, mk("h3", { text: "Surface" }),
        mk("div", { class: "mix", role: "img", "aria-label": "Surface: " + SURFACE_KEYS.map((k) => SURFACE_LABEL[k] + " " + pctOf(sm[k] || 0, sTotal) + "%").join(", ") },
          SURFACE_KEYS.map((k, i) => mk("span", { class: "mix-" + (i + 1), style: "width:" + ((sm[k] || 0) / sTotal) * 100 + "%" }))),
        mk("ul", { class: "legend legend-mix", "aria-hidden": "true" },
          SURFACE_KEYS.map((k, i) => mk("li", null, mk("i", { class: "mix-" + (i + 1) }), mk("span", { text: SURFACE_LABEL[k] }), mk("b", { text: pctOf(sm[k] || 0, sTotal) + "%" }))))),
      route.roads && route.roads.length
        ? mk("details", { class: "more" },
          mk("summary", { text: "Roads, in ride order (" + route.roads.length + ")" }),
          mk("ul", { class: "kv help-body" }, route.roads.map((r) => mk("li", null,
            mk("span", { text: r.name || "Unnamed road" }), mk("span", { text: fmtDist(r.distM, u) })))))
        : null,
      mk("div", { class: "fine" }, (() => {
        const notes = (route.notes || []).filter((x) => !(route.shape === "outback" && /repeat/i.test(x)));
        if (route.shape !== "outback" && route.repeatedFrac > 0.02) notes.push("About " + Math.round(route.repeatedFrac * 100) + "% of this ride repeats a road.");
        const fine = [
          "Time is an estimate, within 8%.",
          route.assumedM > 0 ? "Speed limit not mapped on " + fmtDist(route.assumedM, u) + " of this ride." : null,
          "Map data " + (state.dataDate || "date not known") + ". Closures and construction are not checked.",
        ].concat(notes);
        return fine.filter(Boolean).map((line) => mk("p", { text: line }));
      })()),
    ];
    panels.overview = mk("div", { role: "tabpanel", id: "panel-overview", "aria-labelledby": "tab-overview" }, overview);

    // 7. Climbs.
    const climbs = route.climbs || [];
    panels.climbs = mk("div", { role: "tabpanel", id: "panel-climbs", "aria-labelledby": "tab-climbs", hidden: true },
      climbs.length
        ? mk("ul", { class: "kv" }, climbs.map((c, k) => mk("li", null,
          mk("span", { text: c.name || "Climb " + (k + 1) }),
          mk("span", { text: "From mile " + fmtDist(c.startM, u) + ", gain " + fmtElev(c.gainM, u) + (c.avgGrade != null ? ", " + (c.avgGrade * 100).toFixed(1) + "%" : "") }))))
        : mk("p", { class: "hint", text: "No climbs on this ride." }));

    // 8. Cues.
    const turns = route.turns || [];
    panels.cues = mk("div", { role: "tabpanel", id: "panel-cues", "aria-labelledby": "tab-cues", hidden: true },
      turns.length
        ? mk("ol", { class: "help-body" }, turns.map((t) => mk("li", {
          text: t.type + (t.road ? " onto " + t.road : "") + (t.distM != null ? ", after " + fmtDist(t.distM, u) : ""),
        })))
        : mk("p", { class: "hint", text: "No turn cues on this ride." }));

    // 9. Stops.
    const stops = [];
    if (state.start) stops.push(["Start", where(state.start)]);
    (state.vias || []).forEach((p, i) => stops.push(["Stop " + (i + 1), where(p)]));
    if (state.end && route.shape !== "loop") stops.push(["End", where(state.end)]);
    panels.stops = mk("div", { role: "tabpanel", id: "panel-stops", "aria-labelledby": "tab-stops", hidden: true },
      mk("ul", { class: "kv" }, stops.map(([k, v]) => mk("li", null, mk("span", { text: k }), mk("span", { text: v })))));

    // 10. Elevation strip: in #elev on desktop, otherwise inline after the tabs.
    const modeLabel = { plain: "Plain", grade: "Grade", road: "Road type", surface: "Surface" };
    const modeBtns = MODES.map((m) => mk("button", {
      type: "button", "aria-pressed": "false", "data-mode": m, text: modeLabel[m] || m,
      onclick: () => { if (!chart) return; chart.setMode(m); syncModes(); },
    }));
    const syncModes = () => {
      if (!chart) return;
      const cur = chart.mode();
      drawKey(cur);
      for (const b of modeBtns) {
        const m = b.dataset.mode;
        b.setAttribute("aria-pressed", String(m === cur));
        b.disabled = !chart.available(m);
      }
    };
    const keyBox = mk("div", { class: "grade-key", "aria-hidden": "true" });
    /** The colour key belongs to the current mode, and lists only what this ride has. */
    const drawKey = (mode) => {
      const pp = route.perPoint || {};
      const rows = mode === "grade" ? GRADE_NAMES.map((t, i) => ["--g" + (i + 1), t])
        : mode === "road" ? [...new Set(pp.road)].sort().map((i) => ["--k" + (i + 1), pp.roadLabels[i]])
          : mode === "surface" ? [...new Set(pp.surface)].sort().map((i) => ["--k" + (i + 1), pp.surfaceLabels[i]]) : [];
      keyBox.replaceChildren(...rows.map(([v, t]) => mk("span", null, mk("i", { style: "background:var(" + v + ")" }), t)));
    };
    const readout = mk("p", { class: "readout", "aria-live": "polite", text: "Move along the profile" });
    const chartBox = mk("div", { class: "elev-chart", style: "min-height:170px" });
    const strip = mk("div", { class: "elev-head" },
      mk("div", { class: "elev-modes", role: "group", "aria-label": "Colour the profile by" }, modeBtns),
      readout,
      chartBox,
      keyBox);

    const useSlot = desktop && elevSlot;
    if (useSlot) {
      elevSlot.hidden = false;
      elevSlot.replaceChildren(strip);
    }

    box.append(...[
      mk("div", { class: "detail-top" }, back),
      header,
      sendBlock,
      actions,
      useSlot ? null : mk("div", { class: "elev-inline" }, strip),
      tablist,
      panels.overview,
      panels.climbs,
      panels.cues,
      panels.stops,
    ].filter(Boolean));

    chart = elevationChart(chartBox, route, {
      units: u,
      mode: "plain",
      onCursor: (i, text) => {
        readout.textContent = text;
        h.onCursor(i);
      },
    });
    chart.setIndex(0);
    syncModes();
  }

  let cardsKey = "";
  function renderCards(state) {
    const key = JSON.stringify([state.routes.map((r) => r.id + ":" + r.distM), state.activeId, state.settings.units]);
    if (key === cardsKey) return;
    cardsKey = key;
    const cards = $("cards");
    const dots = $("dots");
    cards.replaceChildren();
    dots.replaceChildren();
    const u = state.settings.units;
    const total = state.routes.length;
    state.routes.forEach((r, i) => {
      const active = r.id === state.activeId;
      cards.append(mk("article", { class: "card" + (active ? " active" : "") },
        mk("button", { type: "button", class: "card-open", "aria-label": "Open ride " + (i + 1) + ": " + r.name, onclick: () => h.onOpen(r.id) },
          mk("span", { class: "card-name", text: r.name }),
          mk("span", { class: "card-figs" },
            mk("span", { class: "big", text: distNum(r.distM, u) + " " + distUnit(u) }),
            mk("span", { text: elevNum(r.climbM, u) + " " + elevUnit(u) }),
            mk("span", { text: timeRange(r.timeS) })),
          trafficBar(r, false),
          mk("span", { class: "card-line", text: trafficLine(r) }))));
      dots.append(mk("span", { class: active ? "on" : "", "aria-hidden": "true" }));
    });
    const idx = Math.max(0, state.routes.findIndex((r) => r.id === state.activeId));
    if (total && cards.children[idx]) {
      cards.scrollLeft = cards.children[idx].offsetLeft - cards.offsetLeft;
      lastCardIndex = idx;
    }
  }

  let pointsKey = "";
  function renderPoints(state) {
    const key = JSON.stringify([state.vias, state.shape]);
    if (key === pointsKey) return;
    pointsKey = key;
    const list = $("points");
    list.replaceChildren();
    const n = state.vias.length;
    $("points-empty").hidden = n > 0;
    list.hidden = n === 0;
    state.vias.forEach((p, i) => {
      list.append(mk("li", { "data-index": i },
        mk("button", { type: "button", class: "grip", "aria-label": "Drag to move pass-through point " + (i + 1), text: "≡" }),
        mk("div", { class: "point-label" }, mk("span", { text: "Stop " + (i + 1) }),
          mk("small", { text: where(p) })),
        mk("div", { class: "point-tools" },
          mk("button", { type: "button", class: "icon-btn", disabled: i === 0, "aria-label": "Move point " + (i + 1) + " up", text: "↑", onclick: () => h.onMove(i, i - 1) }),
          mk("button", { type: "button", class: "icon-btn", disabled: i === n - 1, "aria-label": "Move point " + (i + 1) + " down", text: "↓", onclick: () => h.onMove(i, i + 1) }),
          mk("button", { type: "button", class: "icon-btn", "aria-label": "Remove pass-through point " + (i + 1), text: "×", onclick: () => h.onRemove(i) }))));
    });
  }

  let placesKey = "";
  function renderPlaces(state) {
    const key = JSON.stringify([state.placeResults, state.placeMsg, state.shape]);
    if (key === placesKey) return;
    placesKey = key;
    const ul = $("place-results");
    ul.replaceChildren();
    if (state.placeMsg) ul.append(mk("li", { class: "hint", text: state.placeMsg }));
    for (const p of state.placeResults) {
      ul.append(mk("li", null,
        mk("div", null, mk("span", { class: "pl-name", text: p.n }), " ", mk("span", { class: "pl-kind", text: p.k })),
        mk("div", { class: "row-actions" },
          mk("button", { type: "button", class: "text-btn", onclick: () => h.onPlacePick(p, "start"), text: "Start here" }),
          mk("button", { type: "button", class: "text-btn", onclick: () => h.onPlacePick(p, "via"), text: "Go through" }),
          state.shape === "loop" ? null : mk("button", { type: "button", class: "text-btn", onclick: () => h.onPlacePick(p, "end"), text: "End here" }))));
    }
  }

  let startsKey = "";
  function renderStarts(state) {
    const key = JSON.stringify(state.starts);
    if (key === startsKey) return;
    startsKey = key;
    const sel = $("saved-starts");
    sel.replaceChildren(mk("option", { value: "", text: "Choose a saved start" }));
    state.starts.forEach((s, i) => sel.append(mk("option", { value: String(i), text: s.name })));
    $("saved-wrap").hidden = state.starts.length === 0;
    const list = $("starts-list");
    list.replaceChildren();
    state.starts.forEach((s, i) => list.append(mk("li", null,
      mk("span", { text: s.name + " (" + s.lat.toFixed(4) + ", " + s.lon.toFixed(4) + ")" }),
      mk("button", { type: "button", class: "text-btn", "aria-label": "Remove saved start " + s.name, onclick: () => h.onRemoveStart(i), text: "Remove" }))));
    $("starts-empty").hidden = state.starts.length > 0;
  }

  let ridesKey = "";
  function renderRides(state) {
    const key = JSON.stringify([state.savedRides.map((r) => r.id + r.name), state.settings.units]);
    $("saved-section").hidden = state.savedRides.length === 0;
    $("settings-rides-empty").hidden = state.savedRides.length > 0;
    if (key === ridesKey) return;
    ridesKey = key;
    rideList($("saved-rides"), state.savedRides, state.settings.units, h);
    rideList($("settings-rides"), state.savedRides, state.settings.units, h);
  }

  function renderSettings(state) {
    const s = state.settings;
    $("units").value = s.units;
    $("speed-unit").textContent = s.units === "metric" ? "(km/h)" : "(mph)";
    if (document.activeElement !== $("flat-speed")) {
      const flat = s.units === "metric" ? s.flatMph * 1.609344 : s.flatMph;
      $("flat-speed").value = String(Math.round(flat * 10) / 10);
    }
    $("data-date").textContent = "Map data date: " + (state.dataDate || "loading");
    const off = state.offline;
    const sizeMb = Math.round((state.basemapBytes || 0) / 1e6);
    const sizeTxt = state.basemapBytes ? " (" + sizeMb + " MB)" : "";
    $("offline-start").textContent = (off && off.saved ? "Re-save map" : "Save map for offline") + sizeTxt;
    $("offline-status").textContent = off && off.saved ? "Saved on this device " + (off.savedAt || "") + "." : "";
    $("offline-remove").hidden = !(off && off.saved);
  }

  function setView(state) {
    const v = state.view;
    const hasRides = state.routes.length > 0;
    $("form").hidden = v !== "form";
    $("results").hidden = v !== "results";
    $("detail").hidden = v !== "detail";
    $("settings").hidden = v !== "settings";
    $("summary").hidden = v === "settings" || v === "form" || !(hasRides || state.finding);
    $("back-results").hidden = !(v === "form" && hasRides);
    $("open-settings").hidden = v === "settings";
  }

  function checkRadio(name, value) {
    for (const r of document.querySelectorAll('input[name="' + name + '"]')) r.checked = r.value === value;
  }

  const api = {
    /** Build the whole UI from state. Cheap enough to call after every change. */
    render(state) {
      units = state.settings.units;
      checkRadio("shape", state.shape);
      checkRadio("bike", state.bike);
      checkRadio("traffic", state.traffic);
      checkRadio("hills", state.hills);
      checkRadio("kind", state.target.kind);
      $("target-unit").textContent = state.target.kind === "time" ? "min" : distUnit(units);

      $("step-dest-wrap").hidden = state.shape === "loop";
      $("dest-status").textContent = state.end
        ? where(state.end)
        : state.shape === "outback" ? "Optional" : "Not set";
      $("clear-dest").disabled = !state.end;
      $("start-status").textContent = state.start ? "Start: " + where(state.start) + "." : "No start yet.";
      // The start field shows the start's name. It is only rewritten when the start changes, so a search being typed survives other renders.
      const startText = state.start ? where(state.start) : "";
      if (startText !== shownStart) {
        shownStart = startText;
        if (document.activeElement !== $("place-q") || !startText) $("place-q").value = startText;
      }
      $("save-start").hidden = !state.start;
      if (!state.start) $("start-name-wrap").hidden = true;
      renderStarts(state);
      renderPoints(state);
      $("undo").disabled = !state.history.length;
      renderPlaces(state);
      renderRides(state);

      $("find").disabled = state.finding || state.loading;
      $("cancel-find").hidden = !state.finding;
      $("find-status").textContent = state.loading ? "Loading road data..." : (state.findMsg || "");
      $("results-note").textContent = state.resultsNote || "";
      $("summary-text").textContent = state.summaryText || "";

      if (state.view === "results") renderCards(state);
      if (state.view === "detail") {
        const route = state.routes.find((r) => r.id === state.detailId);
        const key = route ? route.id + "|" + state.settings.units + "|" + (state.dataDate || "") + "|" + state.detailFrom : null;
        if (route && key !== detailKey) {
          detailKey = key;
          renderDetail(state, route);
        }
      } else {
        detailKey = null;
      }
      if (state.view === "settings") renderSettings(state);
      setView(state);
    },

    readForm() {
      const val = (name) => {
        const el = document.querySelector('input[name="' + name + '"]:checked');
        return el ? el.value : null;
      };
      return { shape: val("shape"), bike: val("bike"), traffic: val("traffic"), hills: val("hills"), kind: val("kind"), value: $("target-value").value };
    },

    /** Route-role menu over the map, at a point inside the map box. */
    showMapMenu(state, point, lonlat, mapRect, appRect) {
      const menu = $("map-menu");
      const choose = (role) => () => { api.hideMapMenu(); h.onMapRole(role, lonlat); };
      menu.replaceChildren(...[
        mk("button", { type: "button", class: "btn", text: "Start here", onclick: choose("start") }),
        mk("button", { type: "button", class: "btn", text: "Go through here", onclick: choose("via") }),
        state.shape === "loop" ? null : mk("button", { type: "button", class: "btn", text: "End here", onclick: choose("end") }),
        mk("button", { type: "button", class: "btn", text: "Cancel", onclick: () => api.hideMapMenu() }),
      ].filter(Boolean));
      menu.hidden = false;
      // Above the tapped spot when there is room, below it otherwise, and always fully on screen.
      const x = mapRect.left + point.x, y = mapRect.top + point.y;
      const w = menu.offsetWidth, tall = menu.offsetHeight, gap = 14, edge = 8;
      const above = y - gap - tall;
      const left = Math.max(edge, Math.min(x - w / 2, window.innerWidth - w - edge));
      const top = Math.max(edge, Math.min(above >= edge ? above : y + gap, window.innerHeight - tall - edge));
      menu.style.left = (left - appRect.left) + "px";
      menu.style.top = (top - appRect.top) + "px";
      menu.querySelector("button").focus({ preventScroll: true });
    },
    hideMapMenu() {
      $("map-menu").hidden = true;
    },
    mapMenuOpen() {
      return !$("map-menu").hidden;
    },
    toast,
    clearSearch() {
      $("place-q").value = "";
    },
    /** Shows the inline name field for a new saved start, prefilled with the start's label. */
    openStartName(prefill) {
      const wrap = $("start-name-wrap");
      $("start-name").value = prefill;
      wrap.hidden = false;
      $("start-name").focus();
      $("start-name").select();
    },
    /** Wire the static DOM once. */
    bind() {
      const form = $("form");
      // The search box and the name field have their own handlers. Their change events (on blur) must not rebuild the lists under the pointer.
      form.addEventListener("change", (ev) => {
        if (ev.target.id === "place-q" || ev.target.id === "start-name") return;
        if (ev.target.name === "kind") {
          // Keep a sensible default when switching: 25 miles is 90 minutes, and back again.
          const v = $("target-value");
          if (ev.target.value === "time" && v.value === "25") v.value = "90";
          if (ev.target.value === "distance" && v.value === "90") v.value = "25";
        }
        h.onFormChange(api.readForm());
      });
      const step = (dir) => {
        const vals = api.readForm();
        const amount = vals.kind === "time" ? 15 : 5;
        const cur = Number(String(vals.value).replace(",", ".").trim()) || 0;
        const next = Math.max(amount, Math.round((cur + dir * amount) * 10) / 10);
        $("target-value").value = String(next);
        h.onFormChange(api.readForm());
      };
      $("len-less").addEventListener("click", () => step(-1));
      $("len-more").addEventListener("click", () => step(1));
      $("target-value").addEventListener("input", () => h.onFormChange(api.readForm()));
      form.addEventListener("submit", (ev) => { ev.preventDefault(); h.onFind(api.readForm()); });
      $("cancel-find").addEventListener("click", () => h.onCancel());
      $("gps").addEventListener("click", () => h.onGps());
      $("save-start").addEventListener("click", () => h.onAskStartName());
      const saveName = () => {
        const name = $("start-name").value.trim();
        $("start-name-wrap").hidden = true;
        h.onSaveStart(name);
      };
      $("start-name-save").addEventListener("click", saveName);
      $("start-name-cancel").addEventListener("click", () => { $("start-name-wrap").hidden = true; });
      $("start-name").addEventListener("keydown", (ev) => {
        if (ev.key === "Enter") { ev.preventDefault(); saveName(); }
        if (ev.key === "Escape") { ev.preventDefault(); $("start-name-wrap").hidden = true; }
      });
      $("saved-starts").addEventListener("change", (ev) => {
        const i = ev.target.value;
        ev.target.value = "";
        if (i !== "") h.onUseSavedStart(Number(i));
      });
      $("clear-dest").addEventListener("click", () => h.onClearEnd());
      $("undo").addEventListener("click", () => h.onUndo());
      $("place-q").addEventListener("keydown", (ev) => { if (ev.key === "Enter") { ev.preventDefault(); h.onSearch(ev.target.value); } });
      $("place-q").addEventListener("search", (ev) => h.onSearch(ev.target.value));
      attachDrag($("points"), (f, t) => h.onMove(f, t));
      $("summary").addEventListener("click", () => h.onSummary());
      $("back-results").addEventListener("click", () => h.onBackToResults());
      $("cards").addEventListener("scroll", () => {
        const cards = $("cards");
        const c = cards.children;
        if (!c.length) return;
        const w = c[0].offsetWidth + 12;
        const i = Math.round(cards.scrollLeft / w);
        if (i !== lastCardIndex && c[i]) { lastCardIndex = i; h.onCardIndex(i); }
      }, { passive: true });
      $("open-settings").addEventListener("click", () => h.onOpenSettings());
      $("close-settings").addEventListener("click", () => h.onCloseSettings());
      $("units").addEventListener("change", (ev) => h.onUnits(ev.target.value));
      $("flat-speed").addEventListener("change", (ev) => h.onFlatSpeed(ev.target.value));
      $("export").addEventListener("click", () => h.onExportAll());
      $("import").addEventListener("change", (ev) => {
        const f = ev.target.files && ev.target.files[0];
        ev.target.value = "";
        if (f) h.onImportAll(f);
      });
      $("offline-start").addEventListener("click", () => h.onOfflineAsk());
      $("offline-cancel").addEventListener("click", () => { $("offline-confirm").hidden = true; });
      $("offline-go").addEventListener("click", () => h.onOfflineGo());
      $("offline-remove").addEventListener("click", () => h.onOfflineRemove());
      $("update-reload").addEventListener("click", () => window.location.reload());
      document.addEventListener("keydown", (ev) => { if (ev.key === "Escape") api.hideMapMenu(); });
    },
    askOffline(mb) {
      $("offline-ask").textContent = "This downloads about " + mb + " MB once.";
      $("offline-confirm").hidden = false;
    },
    setOfflineStatus(text) {
      $("offline-status").textContent = text;
    },
    setCardIndex(i) {
      lastCardIndex = i;
    },
    /** Move the active-card highlight without re-rendering, so a swipe keeps its place. */
    setActive(i) {
      [...$("cards").children].forEach((c, k) => c.classList.toggle("active", k === i));
      [...$("dots").children].forEach((d, k) => d.classList.toggle("on", k === i));
    },
    SHAPE_LABEL,
  };
  return api;
}
