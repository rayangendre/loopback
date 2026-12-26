// Panel: the form, points list, saved rides, route cards, route detail and settings.
// Renders from the state that app.js owns and reports user actions through handlers.
import { elevationChart, fmtDist, fmtElev, fmtDuration, fmtTimeRange } from "./chart.js";
import { toGPX, toTCX, shareOrDownload, fileBase } from "./export.js";
import { LINKS } from "../config.js";

const SHAPE_LABEL = { loop: "Loop", outback: "Out and back", oneway: "One way" };
const STRESS_NAMES = ["Low stress", "Medium", "High", "Very high"];
const SURFACE_LABEL = { paved: "Paved", good: "Good unpaved", rough: "Rough unpaved", unknown: "Not mapped (treated as paved)" };
const SURFACE_KEYS = ["paved", "good", "rough", "unknown"];
const GRADE_NAMES = ["under 3%", "3 to 6%", "6 to 10%", "over 10%"];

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

const $ = (id) => document.getElementById(id);
/** Position along a ride, always to one decimal. */
const distAt = (m, units) => (m / (units === "metric" ? 1000 : 1609.344)).toFixed(1);

/** Roads worth listing: short unnamed links are dropped and a road split by one becomes a single entry. */
function mainRoads(roads) {
  const out = [];
  for (const r of roads) {
    if (r.distM < (r.name ? 80 : 400)) continue;
    const last = out[out.length - 1];
    if (last && last.name === r.name) last.distM += r.distM;
    else out.push({ name: r.name, distM: r.distM });
  }
  return out;
}

const pctOf = (part, total) => (total ? Math.round((part / total) * 100) : 0);
const distNum = (m, units) => fmtDist(m, units).replace(/ (mi|km)$/, "");
const elevNum = (m, units) => fmtElev(m, units).replace(/ (ft|m)$/, "");
const coordText = (p) => p.lat.toFixed(4) + ", " + p.lon.toFixed(4);
/** A point's name: its label ("Near Danville", "My location") or its coordinates. */
const where = (p) => p.label || coordText(p);

function stressBlock(route, units) {
  const total = route.distM || 1;
  const parts = route.stressM || [0, 0, 0, 0];
  const pct = parts.map((m) => pctOf(m, total));
  const label = "Stress: " + pct.map((p, i) => p + "% " + STRESS_NAMES[i].toLowerCase()).join(", ");
  const bar = mk("div", { class: "stress-bar", role: "img", "aria-label": label },
    parts.map((m, i) => mk("span", { class: "stress-" + (i + 1), style: "width:" + (m / total) * 100 + "%" })));
  const legend = mk("div", { class: "stress-legend", "aria-hidden": "true" },
    pct.map((p, i) => mk("div", null, mk("b", { text: p + "%" }), STRESS_NAMES[i])));
  return mk("div", { class: "stress" }, bar, legend);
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

/** Number the visible steps 1, 2, 3... so hidden ones leave no gap. */
function numberSteps() {
  let n = 0;
  for (const el of document.querySelectorAll("#form .num")) {
    const sec = el.closest("section");
    if (sec && sec.hidden) continue;
    n += 1;
    el.textContent = String(n);
  }
}

/** Saved rides, as a list with Open and Remove. Used in the form and in Settings. */
function rideList(ul, empty, rides, units, h) {
  ul.replaceChildren();
  for (const r of rides) {
    const route = r.route || {};
    ul.append(mk("li", null,
      mk("div", null,
        mk("span", { class: "pl-name", text: r.name }),
        mk("div", { class: "sub", text: distNum(route.distM || 0, units) + " " + (units === "metric" ? "km" : "mi") + ", " + elevNum(route.climbM || 0, units) + " " + (units === "metric" ? "m" : "ft") + " climbing" })),
      mk("div", { class: "pl-actions" },
        mk("button", { type: "button", class: "btn", "aria-label": "Open saved ride " + r.name, onclick: () => h.onOpenSaved(r.id), text: "Open" }),
        mk("button", { type: "button", class: "btn", "aria-label": "Remove saved ride " + r.name, onclick: () => h.onRemoveSaved(r.id), text: "Remove" }))));
  }
  empty.hidden = rides.length > 0;
}

/** @param {Record<string, Function>} h handlers from app.js */
export function createPanel(h) {
  let chart = null;
  let toastTimer = 0;
  let lastCardIndex = -1;
  let detailKey = null;

  function toast(msg, ms = 3200) {
    const t = $("toast");
    t.textContent = msg;
    t.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { t.hidden = true; }, ms);
  }

  function renderDetail(state, route) {
    const units = state.settings.units;
    const box = $("detail");
    box.replaceChildren();
    if (chart) { chart.destroy(); chart = null; }

    const parts = [
      mk("div", { class: "detail-top" },
        mk("p", { class: "kicker", text: SHAPE_LABEL[route.shape] || "Ride" }),
        mk("button", { type: "button", class: "btn", onclick: () => h.onDetailBack(), text: state.detailFrom === "saved" ? "Back to form" : "Back to rides" })),
      mk("h2", { id: "detail-name", text: route.name }),
      mk("div", { class: "card-nums" },
        mk("div", null, mk("p", { class: "printed", text: "Distance" }),
          mk("p", { class: "numbers" }, distNum(route.distM, units), mk("small", { text: units === "metric" ? "km" : "mi" }))),
        mk("div", null, mk("p", { class: "printed", text: "Climbing" }),
          mk("p", { class: "numbers" }, elevNum(route.climbM, units), mk("small", { text: units === "metric" ? "m" : "ft" })))),
      mk("p", { class: "card-time", style: "padding:6px 0 4px" }, "Time " + fmtTimeRange(route.timeS),
        mk("span", { text: "Estimate, range plus or minus 8%." })),
    ];

    if (route.shape === "outback" && route.out && route.back) {
      parts.push(mk("ul", { class: "ruled-list" },
        mk("li", null, mk("span", { text: "Out: climbing" }),
          mk("span", { text: fmtElev(route.out.climbM, units) + " in " + fmtDuration(route.out.timeS) })),
        mk("li", null, mk("span", { text: "Back: climbing" }),
          mk("span", { text: fmtElev(route.back.climbM, units) + " in " + fmtDuration(route.back.timeS) }))));
    }

    const readout = mk("p", { class: "chart-readout", "aria-live": "polite", text: "Move along the profile" });
    const chartBox = mk("div", { style: "min-height:170px" });
    const key = mk("div", { class: "chart-key", "aria-hidden": "true" },
      GRADE_NAMES.map((t, i) => mk("span", null, mk("i", { style: "background:var(--g" + (i + 1) + ")" }), t)));
    parts.push(mk("div", { class: "chart-wrap" }, chartBox, readout, key));
    parts.push(mk("p", { class: "status", text: "Drag, or use the arrow keys on the profile. The dot on the map follows." }));
    parts.push(stressBlock(route, units));
    parts.push(mk("p", { class: "status", text: "Stress is estimated from road type, traffic lanes and speed limits." }));

    if (route.climbs && route.climbs.length) {
      parts.push(mk("div", { class: "ruled" }, mk("h3", { class: "printed", text: "Climbs" }),
        mk("ul", { class: "ruled-list" }, route.climbs.map((c, i) => mk("li", null,
          mk("span", { text: "Climb " + (i + 1) + ", from " + distAt(c.startM, units) + " to " + distAt(c.endM, units) + (units === "metric" ? " km" : " mi") }),
          mk("span", { text: fmtElev(c.gainM, units) + (c.avgGrade != null ? ", average " + (c.avgGrade * 100).toFixed(1) + "%" : "") }))))));
    }

    const sm = route.surfaceM || {};
    const sTotal = SURFACE_KEYS.reduce((a, k) => a + (sm[k] || 0), 0) || 1;
    parts.push(mk("div", { class: "ruled" }, mk("h3", { class: "printed", text: "Surface" }),
      mk("div", { class: "mix", role: "img", "aria-label": "Surface: " + SURFACE_KEYS.map((k) => SURFACE_LABEL[k] + " " + pctOf(sm[k] || 0, sTotal) + "%").join(", ") },
        SURFACE_KEYS.map((k, i) => mk("span", { class: "mix-" + (i + 1), style: "width:" + ((sm[k] || 0) / sTotal) * 100 + "%" }))),
      mk("div", { class: "mix-legend", "aria-hidden": "true" },
        SURFACE_KEYS.map((k) => mk("div", { text: pctOf(sm[k] || 0, sTotal) + "%  " + SURFACE_LABEL[k] })))));

    if (route.roads && route.roads.length) {
      parts.push(mk("div", { class: "ruled" }, mk("h3", { class: "printed", text: "Roads, in ride order" }),
        mk("ul", { class: "ruled-list" }, mainRoads(route.roads).map((r) => mk("li", null,
          mk("span", { text: r.name || "Unnamed road" }), mk("span", { text: fmtDist(r.distM, units) }))))));
    }

    if (route.turns && route.turns.length) {
      parts.push(mk("details", { class: "help" },
        mk("summary", { text: "Turn cues (" + route.turns.length + ")" }),
        mk("ol", null, route.turns.map((t) => mk("li", {
          text: t.type + (t.road ? " onto " + t.road : "") + (t.distM != null ? ", after " + fmtDist(t.distM, units) : ""),
        })))));
    }

    // A repeated road is normal on an out and back, so that note is only for loops and one-ways.
    const notes = (route.notes || []).filter((n) => !(route.shape === "outback" && /repeat/i.test(n)));
    if (route.assumedM > 0) notes.unshift("Speed limit not mapped on " + fmtDist(route.assumedM, units) + " of this ride. Stress there is assumed.");
    if (route.shape !== "outback" && route.repeatedFrac > 0.02) notes.push("About " + Math.round(route.repeatedFrac * 100) + "% of this ride repeats a road.");
    parts.push(mk("div", { class: "ruled" }, mk("h3", { class: "printed", text: "Notes" }),
      mk("ul", { class: "notes" }, notes.map((n) => mk("li", { text: n }))),
      mk("p", { class: "status", text: "Map data from OpenStreetMap, " + (state.dataDate || "date not known") + ". Conditions and closures are not checked." })));

    const stravaHelp = mk("details", { class: "help" },
      mk("summary", { text: "How to add it to Strava" }),
      mk("ol", null,
        mk("li", { text: "On the Strava website, choose Dashboard." }),
        mk("li", { text: "Choose My Routes, then Create New Route." }),
        mk("li", { text: "Choose the upload button, pick the GPX file you just saved, then Save." })),
      mk("p", { text: "The upload may need a Strava subscription. Strava does not say so on its help page." }),
      mk("p", { text: "This is website only. The app cannot send the route to your account." }),
      mk("p", null, mk("a", { href: LINKS.stravaRouteHelp, target: "_blank", rel: "noopener" }, "Strava help: create a route from a GPX file")));
    const garminHelp = mk("details", { class: "help" },
      mk("summary", { text: "How to add it to Garmin" }),
      mk("ol", null,
        mk("li", { text: "Open Garmin Connect on the web." }),
        mk("li", { text: "Choose Training & Planning, then Courses." }),
        mk("li", { text: "Choose Import, pick the TCX file you just saved, and save it as a course." }),
        mk("li", { text: "Choose Send to Device and pick your unit." })),
      mk("p", { text: "Garmin sometimes renames these menus." }),
      mk("p", { text: "Garmin Connect may drop the turn cues when it imports the file. To keep them, connect the Garmin by USB and copy the TCX into its Garmin/NewFiles folder." }),
      mk("p", null, mk("a", { href: LINKS.garminCourses, target: "_blank", rel: "noopener" }, "Garmin Connect courses")));

    parts.push(mk("div", { class: "export" },
      mk("button", { type: "button", class: "btn", onclick: () => sendFile(route, "gpx", stravaHelp), text: "Send to Strava" }),
      mk("button", { type: "button", class: "btn", onclick: () => sendFile(route, "tcx", garminHelp), text: "Send to Garmin" }),
      mk("button", { type: "button", class: "btn primary", onclick: () => h.onSave(route), text: "Save ride" })));
    parts.push(stravaHelp, garminHelp);
    box.append(...parts);

    chart = elevationChart(chartBox, route, {
      units,
      onCursor: (i, text) => {
        readout.textContent = text;
        h.onCursor(i);
      },
    });
    chart.setIndex(0);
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

  let cardsKey = "";
  function renderCards(state) {
    const key = JSON.stringify([state.routes.map((r) => r.id + ":" + r.distM), state.activeId, state.settings.units]);
    if (key === cardsKey) return;
    cardsKey = key;
    const cards = $("cards");
    const dots = $("dots");
    cards.replaceChildren();
    dots.replaceChildren();
    const units = state.settings.units;
    const total = state.routes.length;
    state.routes.forEach((r, i) => {
      const active = r.id === state.activeId;
      cards.append(mk("article", { class: "card" + (active ? " active" : ""), "aria-label": "Ride " + (i + 1) + " of " + total + ": " + r.name },
        mk("div", { class: "card-head" },
          mk("p", { class: "kicker", text: "Ride " + (i + 1) + " of " + total }),
          mk("p", { class: "kicker", text: SHAPE_LABEL[r.shape] || "" })),
        mk("h3", { class: "card-name", text: r.name }),
        mk("div", { class: "card-nums" },
          mk("div", null, mk("p", { class: "printed", text: "Distance" }),
            mk("p", { class: "numbers" }, distNum(r.distM, units), mk("small", { text: units === "metric" ? "km" : "mi" }))),
          mk("div", null, mk("p", { class: "printed", text: "Climbing" }),
            mk("p", { class: "numbers" }, elevNum(r.climbM, units), mk("small", { text: units === "metric" ? "m" : "ft" })))),
        mk("p", { class: "card-time" }, fmtTimeRange(r.timeS), mk("span", { text: "Time, estimated" })),
        r.shape === "outback" && r.out && r.back
          ? mk("p", { class: "status", style: "padding:0 12px", text: "Climbing out " + fmtElev(r.out.climbM, units) + ", back " + fmtElev(r.back.climbM, units) })
          : null,
        stressBlock(r, units),
        mk("button", { type: "button", class: "btn card-open", onclick: () => h.onOpen(r.id), text: "Open ride " + (i + 1) })));
      dots.append(mk("span", { class: active ? "on" : "" }));
    });
    const idx = Math.max(0, state.routes.findIndex((r) => r.id === state.activeId));
    if (total && cards.children[idx]) {
      cards.scrollLeft = cards.children[idx].offsetLeft - cards.offsetLeft;
      lastCardIndex = idx;
    }
  }

  let pointsKey = "";
  function renderPoints(state) {
    const key = JSON.stringify([state.vias]);
    if (key === pointsKey) return;
    pointsKey = key;
    const list = $("points");
    list.replaceChildren();
    const n = state.vias.length;
    state.vias.forEach((p, i) => {
      list.append(mk("li", { "data-index": i },
        mk("button", { type: "button", class: "grip", "aria-label": "Drag to move pass-through point " + (i + 1), text: "≡" }),
        mk("div", { class: "point-label" }, "Pass-through " + (i + 1),
          mk("small", { text: where(p) })),
        mk("div", { class: "point-tools" },
          mk("button", { type: "button", class: "btn", disabled: i === 0, "aria-label": "Move point " + (i + 1) + " up", text: "↑", onclick: () => h.onMove(i, i - 1) }),
          mk("button", { type: "button", class: "btn", disabled: i === n - 1, "aria-label": "Move point " + (i + 1) + " down", text: "↓", onclick: () => h.onMove(i, i + 1) }),
          mk("button", { type: "button", class: "btn", "aria-label": "Remove pass-through point " + (i + 1), text: "×", onclick: () => h.onRemove(i) }))));
    });
    if (!n) list.append(mk("li", { class: "status", style: "display:block;padding:8px 0", text: "None yet." }));
  }

  let placesKey = "";
  function renderPlaces(state) {
    const key = JSON.stringify([state.placeResults, state.placeMsg, state.shape]);
    if (key === placesKey) return;
    placesKey = key;
    const ul = $("place-results");
    ul.replaceChildren();
    if (state.placeMsg) ul.append(mk("li", { class: "status", text: state.placeMsg }));
    for (const p of state.placeResults) {
      ul.append(mk("li", null,
        mk("div", null, mk("span", { class: "pl-name", text: p.n }), " ", mk("span", { class: "pl-kind", text: p.k })),
        mk("div", { class: "pl-actions" },
          mk("button", { type: "button", class: "btn", onclick: () => h.onPlacePick(p, "start"), text: "Start here" }),
          mk("button", { type: "button", class: "btn", onclick: () => h.onPlacePick(p, "via"), text: "Go through" }),
          state.shape === "loop" ? null : mk("button", { type: "button", class: "btn", onclick: () => h.onPlacePick(p, "end"), text: "End here" }))));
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
      mk("button", { type: "button", class: "btn", "aria-label": "Remove saved start " + s.name, onclick: () => h.onRemoveStart(i), text: "Remove" }))));
    $("starts-empty").hidden = state.starts.length > 0;
  }

  let ridesKey = "";
  function renderRides(state) {
    const key = JSON.stringify([state.savedRides.map((r) => r.id + r.name), state.settings.units]);
    if (key === ridesKey) return;
    ridesKey = key;
    rideList($("saved-rides"), $("saved-rides-empty"), state.savedRides, state.settings.units, h);
    rideList($("settings-rides"), $("settings-rides-empty"), state.savedRides, state.settings.units, h);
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
    $("offline-start").textContent = (off && off.saved ? "Re-save map for offline" : "Save map for offline") + sizeTxt;
    $("offline-status").textContent = off && off.saved ? "Saved on this device " + (off.savedAt || "") + "." : "Not saved on this device.";
    $("offline-remove").hidden = !(off && off.saved);
  }

  let shownView = "";
  function setView(state) {
    const v = state.view;
    const viewKey = v === "detail" ? v + state.detailId : v;
    if (viewKey !== shownView) {
      shownView = viewKey;
      requestAnimationFrame(() => { $("sheet").scrollTop = 0; });
    }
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
      checkRadio("shape", state.shape);
      checkRadio("bike", state.bike);
      checkRadio("traffic", state.traffic);
      checkRadio("hills", state.hills);
      checkRadio("kind", state.target.kind);
      $("target-unit").textContent = state.target.kind === "time" ? "minutes" : state.settings.units === "metric" ? "km" : "miles";

      $("step-dest-wrap").hidden = state.shape === "loop";
      $("dest-status").textContent = state.end
        ? "End: " + where(state.end) + (state.shape === "outback" ? ". The ride turns back here." : ".")
        : state.shape === "outback"
          ? "Optional. Leave it empty and the ride picks a turnaround."
          : "Not set. Tap the map or search, then choose End.";
      $("clear-dest").disabled = !state.end;
      $("start-status").textContent = state.start
        ? "Start: " + where(state.start) + "."
        : "No start yet. Tap the map, search a place or use your location.";
      $("save-start").disabled = !state.start;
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
      numberSteps();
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
      menu.replaceChildren(
        mk("button", { type: "button", class: "btn", text: "Start here", onclick: choose("start") }),
        mk("button", { type: "button", class: "btn", text: "Go through here", onclick: choose("via") }),
        state.shape === "loop" ? null : mk("button", { type: "button", class: "btn", text: "End here", onclick: choose("end") }),
        mk("button", { type: "button", class: "btn", text: "Cancel", onclick: () => api.hideMapMenu() }));
      menu.style.left = (mapRect.left - appRect.left + point.x) + "px";
      menu.style.top = (mapRect.top - appRect.top + point.y) + "px";
      menu.hidden = false;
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
        if (ev.target.id !== "place-q" && ev.target.id !== "start-name") h.onFormChange(api.readForm());
      });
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
      $("offline-ask").textContent = "This downloads about " + mb + " MB once. Nothing downloads until you press Download now.";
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
