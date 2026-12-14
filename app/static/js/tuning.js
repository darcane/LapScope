/* Analysis page: the collapsible Tuning panel (issue #118).

   Four along-the-lap charts for the picked laps — RPM with lap A's gear
   changes, power, per-wheel suspension travel, per-wheel tire temperature —
   built through analysis.js's makeChart, so they join state.charts and share
   its cursor sync, drag-zoom, pin line and resize. analysis.js only calls in:
   renderTuning() after every drawCharts(), resizeTuning() from its resize
   handler, and refetchPickData() drops the per-pick caches (p.tuning,
   p.tuningSummary). A wheel switch rebuilds only the two per-wheel charts:
   the strip and the power-vs-rpm chart don't depend on the wheel.

   Under the charts: a per-wheel summary strip and a power & torque vs rpm
   chart, both from GET /api/laps/{id}/tuning (computed from every kept frame,
   not the 1500-point resample the charts draw).

   Everything is fetched lazily — nothing is requested while the panel is
   closed, and each pick is fetched once (the channels not at all, when the
   raw-data toggle already brought every packet field in with p.data). */

const TUNING_CHANNELS = "rpm,gear,raw_power,"
  + "raw_norm_susp_travel_fl,raw_norm_susp_travel_fr,raw_norm_susp_travel_rl,raw_norm_susp_travel_rr,"
  + "raw_tire_temp_fl,raw_tire_temp_fr,raw_tire_temp_rl,raw_tire_temp_rr";
const TUNING_WHEELS = ["fl", "fr", "rl", "rr"];
// one pick: the four wheels are the series, so they need colors of their own
const WHEEL_COLORS = { fl: "#38bdf8", fr: "#f472b6", rl: "#34d399", rr: "#fbbf24" };
const TUNING_EMPTY =
  `<div class="empty-hint">Tag laps in the table above (or ＋ on a session card) to compare.</div>`;
const IMPORTED_NOTE =
  "Imported laps carry only the curated channels — no power, suspension or tire data.";

let tuningWheel = "fl";  // charts 3–4 with several picks; shared, not persisted
let tuningToken = 0;     // bumped per render: a render overtaken mid-fetch draws nothing
let tuningCharts = [];   // the uPlot instances this panel created
let wheelCharts = [];    // the suspension + tire temp ones: all a wheel switch redraws
let tuningDrawn = 0;     // the render token whose charts are on screen (0: none yet)
let dynoChart = null;    // power & torque vs rpm: its own x axis, so not in state.charts
// per cache field: pick -> { data, promise } while its fetch runs
const tuningInflight = { tuning: new Map(), tuningSummary: new Map() };

/* CSV import is the only producer of a session without a car */
const isImportedPick = (p) => p.session.car_ordinal == null;

/* Where lap A's forward gear changes. Neutral (11) and reverse (0) frames are
   skipped, so a shift that passes through neutral is one entry, at the new
   gear. The first forward gear seen is an entry too: it labels the gear the
   lap starts in. */
function gearShifts(x, gear) {
  const out = [];
  let last = null;
  for (let i = 0; i < gear.length; i++) {
    const g = gear[i];
    if (!(g >= 1 && g <= 10)) continue;
    if (g !== last) out.push({ x: x[i], gear: g });
    last = g;
  }
  return out;
}

/* the panel's channels from a /data payload. A payload fetched with the
   raw-data toggle on carries current_engine_rpm / gear only under raw_ names. */
function tuningFrom(d) {
  const ch = d.channels;
  const channels = {
    rpm: ch.rpm ?? ch.raw_current_engine_rpm,
    gear: ch.gear ?? ch.raw_gear,
    raw_power: ch.raw_power,
  };
  for (const w of TUNING_WHEELS) {
    channels[`raw_norm_susp_travel_${w}`] = ch[`raw_norm_susp_travel_${w}`];
    channels[`raw_tire_temp_${w}`] = ch[`raw_tire_temp_${w}`];
  }
  return { dist: d.dist, channels };
}

/* Fetch one per-pick cache field (p.tuning, p.tuningSummary) once. Resolves
   once it is set, or the fetch failed (apiFetch has said why; the pick is just
   left out). A response that lands after the pick's data was refetched
   (reprocess, manual edit) belongs to the old lap rows: dropped.
   A failure is remembered on the pick (p.tuningFailed, p.tuningSummaryFailed)
   as the p.data it was made for: every render after it — a wheel switch, a
   unit change — would otherwise ask again and put the same dialog up again.
   refetchPickData() gives the pick a new p.data, which earns one more try. */
const failedKey = (field) => `${field}Failed`;
const pickSettled = (p, field) => !!p[field] || p[failedKey(field)] === p.data;
function fetchPickField(p, field, url, what, take) {
  if (pickSettled(p, field)) return Promise.resolve();
  const inflight = tuningInflight[field];
  const running = inflight.get(p);
  if (running && running.data === p.data) return running.promise;
  const dataAt = p.data;
  const promise = apiFetch(url, { what })
    .then((d) => { if (p.data === dataAt) p[field] = take(d); })
    .catch(() => {  // reported by apiFetch: once, for this p.data
      if (p.data === dataAt) p[failedKey(field)] = dataAt;
    })
    .finally(() => {
      if (inflight.get(p)?.promise === promise) inflight.delete(p);
    });
  inflight.set(p, { data: dataAt, promise });
  return promise;
}

/* the along-the-lap channels (p.tuning) and, for a lap with packet data, the
   per-wheel summary + full-load curve (p.tuningSummary) */
function loadTuning(p) {
  const jobs = [];
  if (!p.tuning && getSettings().rawAnalysis && rawLoaded(p)) p.tuning = tuningFrom(p.data);
  else jobs.push(fetchPickField(p, "tuning",
    `/api/laps/${p.lapId}/data?channels=${TUNING_CHANNELS}&max_points=1500`,
    "load the tuning data", tuningFrom));
  if (!isImportedPick(p))
    jobs.push(fetchPickField(p, "tuningSummary", `/api/laps/${p.lapId}/tuning`,
      "load the tuning summary", (d) => d));
  return Promise.all(jobs);
}

/* destroy this panel's charts and take them out of state.charts. drawCharts()
   may already have destroyed them (it tears down everything in state.charts);
   a destroyed chart's root is detached, which is what skips it here. */
function clearTuningCharts() {
  for (const c of tuningCharts) {
    const i = state.charts.indexOf(c);
    if (i >= 0) state.charts.splice(i, 1);
    if (c.root.isConnected) c.destroy();
  }
  tuningCharts = [];
  wheelCharts = [];
}

/* A chart created after drawCharts() (all of this panel's, and the main ones
   on every settings change) has no cursor. A paused replay that is showing
   ghosts owns the cursor, so it is put back on every chart; while playing,
   the next tick does it.
   Not synchronously: a new uPlot sets its scales in a microtask, so a cursor
   placed in the same task lands on an unscaled chart, and the chart's first
   commit then re-fires it as if the mouse had moved there, which scrubs the
   replay away (to the lap's end, as measured). One frame later every chart
   is laid out. */
let redrivePending = false;
function redriveReplayCursor() {
  if (redrivePending) return;
  redrivePending = true;
  requestAnimationFrame(() => {
    redrivePending = false;
    if (replay.engaged && !replay.playing && refPick()) driveChartCursor(replayRefIndex());
  });
}

function syncWheelButtons() {
  for (const b of document.querySelectorAll("#tuning-wheel button"))
    b.setAttribute("aria-pressed", String(b.dataset.wheel === tuningWheel));
}

/* A wheel switch: only the suspension and tire temp charts show one wheel, so
   only they are rebuilt (the RPM and power charts, the strip and the
   power-vs-rpm chart — its zoom included — stay as they are). A render still
   fetching draws with the new wheel when it lands. */
function switchTuningWheel(wheel) {
  if (tuningWheel === wheel) return;
  tuningWheel = wheel;
  syncWheelButtons();
  const ref = refPick();
  if (tuningDrawn !== tuningToken || !ref || !$("#tuning-charts")) return;
  for (const c of wheelCharts) {
    const i = state.charts.indexOf(c);
    if (i >= 0) state.charts.splice(i, 1);
    const j = tuningCharts.indexOf(c);
    if (j >= 0) tuningCharts.splice(j, 1);
    const el = c.root.parentElement;
    c.destroy();
    el.remove();
  }
  wheelCharts = [];
  drawTuningCharts(ref, state.picks.filter((p) => p.data && p.tuning && p.tuning.dist.length),
    { wheelOnly: true });
  redriveReplayCursor();
}

/* (Re)wire the controls of the currently mounted pane: the template is
   re-cloned on every session switch, so this runs on every render. */
function bindTuningControls() {
  $("#tuning-toggle").onclick = () => {
    saveSettings({ tuningOpen: !getSettings().tuningOpen });
    renderTuning();
  };
  for (const b of document.querySelectorAll("#tuning-wheel button"))
    b.onclick = () => switchTuningWheel(b.dataset.wheel);
  syncWheelButtons();
}

async function renderTuning() {
  const token = ++tuningToken;
  const toggle = $("#tuning-toggle");
  const body = $("#tuning-body");
  const holder = $("#tuning-charts");
  clearTuningCharts();
  destroyDynoChart();
  if (!toggle || !body || !holder) return;
  bindTuningControls();
  const open = !!getSettings().tuningOpen;
  toggle.setAttribute("aria-expanded", String(open));
  body.hidden = !open;
  holder.innerHTML = "";
  const extra = tuningExtraHolder(body, holder);
  extra.innerHTML = "";
  $("#tuning-bar").hidden = true;
  $("#tuning-imported").hidden = true;
  if (!open) {  // closed: nothing fetched, nothing drawn
    redriveReplayCursor();  // drawCharts() may just have rebuilt the main charts
    return;
  }

  const ref = refPick();
  if (!ref) { holder.innerHTML = TUNING_EMPTY; return; }
  const picks = state.picks.filter((p) => p.data);
  if (picks.some((p) => !pickSettled(p, "tuning")
      || (!isImportedPick(p) && !pickSettled(p, "tuningSummary"))))
    holder.innerHTML = `<div class="empty-hint">loading…</div>`;
  await Promise.all(picks.map(loadTuning));
  // a newer render (pick change, settings) owns the panel now,
  // or the pane this one was drawing into has been replaced
  if (token !== tuningToken || !holder.isConnected) return;
  holder.innerHTML = "";
  drawTuningCharts(ref, picks.filter((p) => p.tuning && p.tuning.dist.length));
  drawTuningExtras(extra, picks);
  tuningDrawn = token;
  redriveReplayCursor();
}

/* The strip, the power-vs-rpm chart and the footnote go in a container after
   the four charts. analysis.html has no slot for it: the pane is cloned from
   a template, so it is created on the first render into each clone. */
function tuningExtraHolder(body, holder) {
  let el = body.querySelector(".tuning-extra");
  if (!el) {
    el = document.createElement("div");
    el.className = "tuning-extra";
    holder.after(el);
  }
  return el;
}

function destroyDynoChart() {
  if (dynoChart) dynoChart.destroy();
  dynoChart = null;
}

/* Charts the panel owns that are not in state.charts (the power-vs-rpm chart
   has its own x axis, so it can't join the track-position set). The ones in
   state.charts are resized by analysis.js's own loop. */
function resizeTuning() {
  for (const c of tuningCharts)
    if (!state.charts.includes(c) && c.root.isConnected)
      c.setSize({ width: c.root.parentElement.clientWidth, height: c.height });
  if (dynoChart && dynoChart.root.isConnected)
    dynoChart.setSize({ width: dynoChart.root.parentElement.clientWidth, height: dynoChart.height });
}

/* uPlot `init` hooks: they run before the first auto-range and before the
   axes are first laid out, and change the instance, not makeChart's shared
   options. */

/* The panel's charts are short, and the default 30 px between y ticks left
   one or two labels on them: magnitude couldn't be read off. */
const TUNING_TICK_SPACE = 20;
function denseYTicks(u) {
  u.axes[1].space = () => TUNING_TICK_SPACE;
}

/* Stretch the RPM chart's y range downwards so the bottom GEAR_BAND of the
   plot is empty, and the gear numbers drawn there never sit on a trace.
   Wrapping the scale's own range keeps the band through every re-range
   (zoom, setSize). The stretch can reach below 0 rpm on a lap that idles;
   those ticks, labels and grid lines are filtered out. */
const GEAR_BAND = 0.2;  // share of the plot height kept for the gear numbers
function reserveGearBand(u) {
  const y = u.scales.y;
  const base = y.range;
  y.range = (self, min, max, key) => {
    const [lo, hi] = base(self, min, max, key);
    return [lo - (hi - lo) * GEAR_BAND / (1 - GEAR_BAND), hi];
  };
  const ax = u.axes[1];
  const noNegative = (f) => (self, splits, ...rest) =>
    f(self, splits, ...rest).map((v) => (v != null && v < 0 ? null : v));
  ax.filter = noNegative(ax.filter);
  ax.ticks.filter = noNegative(ax.ticks.filter);
  ax.grid.filter = noNegative(ax.grid.filter);
}

/* 1 px tick + gear number at each of lap A's gear changes, in the empty band
   along the bottom of the RPM chart (reserveGearBand) */
function drawGearShifts(u, shifts) {
  if (!shifts.length) return;
  const pr = uPlot.pxRatio || window.devicePixelRatio || 1;
  const { left, top, width, height } = u.bbox;
  const bottom = top + height;
  const ctx = u.ctx;
  ctx.save();
  ctx.strokeStyle = "rgba(226, 232, 240, 0.55)";
  ctx.fillStyle = "#cbd5e1";
  ctx.lineWidth = pr;
  ctx.font = `600 ${11 * pr}px Rajdhani, "Segoe UI", sans-serif`;
  ctx.textAlign = "center";
  ctx.textBaseline = "bottom";
  let lastRight = -Infinity;
  for (const s of shifts) {
    const cx = Math.round(u.valToPos(s.x, "x", true)) + 0.5;
    if (cx < left || cx > left + width) continue;  // zoomed out of view
    ctx.beginPath();
    ctx.moveTo(cx, bottom);
    ctx.lineTo(cx, bottom - 6 * pr);
    ctx.stroke();
    const label = String(s.gear);
    const half = ctx.measureText(label).width / 2;
    if (cx - half < lastRight + 2 * pr) continue;  // tick only: no room for the number
    ctx.fillText(label, cx, bottom - 7 * pr);
    lastRight = cx + half;
  }
  ctx.restore();
}

/* Mirrors SUSP_BOTTOM / SUSP_TOP in app/api/tuning.py: the strip's bottomed /
   topped-out percentages count the frames inside these same bands. */
const SUSP_BOTTOM = 0.98;
const SUSP_TOP = 0.02;
const SUSP_BAND_FILL = "rgba(255, 93, 93, 0.3)";  // style.css --bad, faint

/* Travel is 0–100 % by definition: pinned, the chart shows how close a lap
   came to either stop, where auto-ranging stretched an 85 % peak to the top. */
function pinSuspensionRange(u) {
  u.scales.y.range = () => [0, 100];
}

/* the bottomed-out (>= 98 %) and topped-out (<= 2 %) bands, tinted under the
   traces (a drawClear hook runs before the grid and the series) */
function drawSuspensionBands(u) {
  const { left, top, width, height } = u.bbox;
  const yBottomed = u.valToPos(SUSP_BOTTOM * 100, "y", true);
  const yTopped = u.valToPos(SUSP_TOP * 100, "y", true);
  const ctx = u.ctx;
  ctx.save();
  ctx.fillStyle = SUSP_BAND_FILL;
  ctx.fillRect(left, top, width, yBottomed - top);
  ctx.fillRect(left, yTopped, width, top + height - yTopped);
  ctx.restore();
}

/* the four along-the-lap charts; wheelOnly: just the two per-wheel ones,
   appended after the RPM and power charts already on screen */
function drawTuningCharts(ref, picks, { wheelOnly = false } = {}) {
  const holder = $("#tuning-charts");
  if (!picks.length) {
    if (wheelOnly) return;
    holder.innerHTML = `<div class="empty-hint">No tuning data could be loaded for these laps.</div>`;
    return;
  }
  const x = ref.data.dist;
  // every series, A's included, onto A's axis by its own dist: the tuning
  // fetch and p.data are separate requests and need not have the same samples
  const onA = (p, arr) => interp(p.tuning.dist, arr, x);
  const tuned = picks.filter((p) => !isImportedPick(p));
  const imported = picks.filter(isImportedPick);
  const multi = tuned.length > 1;

  if (!wheelOnly) {
    $("#tuning-bar").hidden = !multi;
    const note = $("#tuning-imported");
    note.hidden = !imported.length;
    if (imported.length)
      note.textContent = `${imported.length > 1 ? "Laps" : "Lap"} `
        + `${imported.map(pickLetter).join(", ")}: ${IMPORTED_NOTE}`;
  }

  const chart = (title, series, height, hooks = {}) => {
    const el = document.createElement("div");
    el.setAttribute("role", "img");
    el.setAttribute("aria-label", `${title}, along lap A's track position`);
    holder.appendChild(el);
    makeChart(el, title, x, series, height,
      { ...hooks, init: [denseYTicks, ...(hooks.init || [])] });
    const c = state.charts[state.charts.length - 1];
    tuningCharts.push(c);
    // created while the other charts are drag-zoomed: join the same window
    if (state.zoomRange) c.setScale("x", { min: state.zoomRange[0], max: state.zoomRange[1] });
    return c;
  };
  const width = (p) => (p === ref ? 1.6 : 1.2);

  if (!wheelOnly) {
    const shifts = ref.tuning ? gearShifts(ref.tuning.dist, ref.tuning.channels.gear) : [];
    chart("RPM · gear changes on A", picks.map((p) => ({
      label: pickLetter(p), stroke: p.color, width: width(p), _vals: onA(p, p.tuning.channels.rpm),
    })), 220, { init: [reserveGearBand], draw: [(u) => drawGearShifts(u, shifts)] });
  }

  if (!tuned.length) return;  // nothing below exists in an import

  if (!wheelOnly) {
    chart(`Power (${powerUnit()})`, tuned.map((p) => ({
      label: pickLetter(p), stroke: p.color, width: width(p),
      _vals: onA(p, p.tuning.channels.raw_power).map((w) => powerFromW(Math.max(0, w))),
    })), 200);
  }

  // one pick: its four wheels; several: one series per pick, for one wheel
  const perWheel = (field, conv) => (multi
    ? tuned.map((p) => ({
        label: `${pickLetter(p)} ${tuningWheel.toUpperCase()}`, stroke: p.color, width: width(p),
        _vals: onA(p, p.tuning.channels[`${field}_${tuningWheel}`]).map(conv),
      }))
    : TUNING_WHEELS.map((w) => ({
        label: `${pickLetter(tuned[0])} ${w.toUpperCase()}`, stroke: WHEEL_COLORS[w], width: 1.3,
        _vals: onA(tuned[0], tuned[0].tuning.channels[`${field}_${w}`]).map(conv),
      })));

  wheelCharts = [
    chart("Suspension travel (%) — 100 = full compression",
      perWheel("raw_norm_susp_travel", (v) => v * 100), 190,
      { init: [pinSuspensionRange], drawClear: [drawSuspensionBands] }),
    chart(`Tire temp (${tempUnit()})`, perWheel("raw_tire_temp", tempFromF), 190),
  ];
}

/* ---------- summary strip + power-vs-rpm chart (GET /laps/{id}/tuning) ---------- */

const DASH = "—";
const FOOTNOTE =
  "FH6 sends one temperature per tire (not inner/middle/outer), no tire pressure and no camber value.";
const fmtRpm = (rpm) => Math.round(rpm).toLocaleString("en-US");
const fmtPair = (a, b, f) => `${a == null ? DASH : f(a)} / ${b == null ? DASH : f(b)}`;

/* the strip's three rows per lap. Bottomed and topped-out shares are usually
   a few percent of the lap at most, so they keep two decimals. */
const STRIP_ROWS = [
  { label: () => "susp max / min %",
    cell: (w) => fmtPair(w.susp_max, w.susp_min, (v) => Math.round(v * 100)) },
  { label: () => "bottomed / topped %",
    cell: (w) => fmtPair(w.bottomed_pct, w.topped_pct, (v) => v.toFixed(2)) },
  { label: () => `temp peak / avg ${tempUnit()}`,
    cell: (w) => fmtPair(w.temp_peak_f, w.temp_avg_f, (v) => Math.round(tempFromF(v))) },
];

/* "peak 412 hp @ 7,100 rpm · 520 N·m @ 5,300 rpm"; a summary that failed to
   load is a dash, a lap with no full-throttle stretch says so */
function peakText(s) {
  if (!s) return DASH;
  const pk = s.peak || {};
  if (pk.power_w == null && pk.torque_nm == null) return "no full-throttle stretch";
  const power = pk.power_w == null ? DASH
    : `${Math.round(powerFromW(pk.power_w))} ${powerUnit()} @ ${fmtRpm(pk.power_rpm)} rpm`;
  const torque = pk.torque_nm == null ? DASH
    : `${Math.round(pk.torque_nm)} N·m @ ${fmtRpm(pk.torque_rpm)} rpm`;
  return `peak ${power} · ${torque}`;
}

function stripHtml(tuned) {
  const head = `<thead><tr><th scope="col">Lap</th><td></td>`
    + TUNING_WHEELS.map((w) => `<th scope="col">${w.toUpperCase()}</th>`).join("")
    + `<th scope="col">Full-throttle peak</th></tr></thead>`;
  const body = tuned.map((p) => {
    const s = p.tuningSummary;
    const rows = STRIP_ROWS.map((r, i) => {
      const cells = TUNING_WHEELS.map((w) => {
        const wheel = s && s.wheels ? s.wheels[w] : null;
        return `<td>${wheel ? r.cell(wheel) : DASH}</td>`;
      }).join("");
      const lead = i ? "" : `<th scope="rowgroup" rowspan="${STRIP_ROWS.length}">${pickLetter(p)}</th>`;
      const peak = i ? "" : `<td class="tuning-peak" rowspan="${STRIP_ROWS.length}">${peakText(s)}</td>`;
      return `<tr>${lead}<th scope="row">${r.label()}</th>${cells}${peak}</tr>`;
    }).join("");
    return `<tbody style="--pick: ${p.color}">${rows}</tbody>`;
  }).join("");
  return `<div class="tuning-strip-wrap"><table class="tuning-strip">`
    + `<caption>Per wheel, over the whole lap</caption>${head}${body}</table></div>`;
}

/* Power (solid) and torque (dashed, own N·m axis on the right) against rpm,
   one pair per lap, on a regular grid of the API's bins (tuning.py
   CURVE_BIN_RPM). A series is null — a gap, never a bridge — wherever its lap
   has no bin: the curve drops buckets with too few frames, and the spec keeps
   those gaps as gaps. */
const DYNO_BIN_RPM = 100;
function drawDynoChart(wrap, tuned) {
  const withCurve = tuned.filter((p) => p.tuningSummary?.curve?.rpm?.length);
  if (!withCurve.length) {
    wrap.innerHTML = `<div class="empty-hint">${tuned.some((p) => p.tuningSummary)
      ? "No full-throttle stretch in these laps" : "The power curve could not be loaded."}</div>`;
    return;
  }
  // x is every bin from the lowest to the highest across the picks, so a bin
  // a lap lacks is a null — a visible break — even when no other lap has it
  const bin = (r) => Math.round(r / DYNO_BIN_RPM);
  const bins = withCurve.flatMap((p) => p.tuningSummary.curve.rpm.map(bin));
  const lo = Math.min(...bins);
  const xs = Array.from({ length: Math.max(...bins) - lo + 1 }, (_, i) => (lo + i) * DYNO_BIN_RPM);
  const onX = (p, arr, conv) => {
    const out = new Array(xs.length).fill(null);
    p.tuningSummary.curve.rpm.forEach((r, i) => {
      if (arr[i] != null) out[bin(r) - lo] = conv(arr[i]);
    });
    return out;
  };
  const fmt = (v) => (v == null ? DASH : Math.round(v).toLocaleString("en-US"));
  const series = [{ label: "rpm", value: (u, v) => fmt(v) }];
  const data = [xs];
  for (const p of withCurve) {
    const c = p.tuningSummary.curve;
    series.push(
      { label: `${pickLetter(p)} power`, scale: "power", stroke: p.color, width: 1.6,
        spanGaps: false, value: (u, v) => fmt(v) },
      { label: `${pickLetter(p)} torque`, scale: "torque", stroke: p.color, width: 1.3,
        dash: [5, 5], spanGaps: false, value: (u, v) => fmt(v) });
    data.push(onX(p, c.power_w, powerFromW), onX(p, c.torque_nm, (v) => v));
  }
  const yAxis = (scale, label, extra = {}) => ({ ...AXIS, scale, label, space: 24, ...extra });

  const el = document.createElement("div");
  el.setAttribute("role", "img");
  el.setAttribute("aria-label", `Power and torque against engine rpm for lap`
    + `${withCurve.length > 1 ? "s" : ""} ${withCurve.map(pickLetter).join(", ")}, full-throttle frames only`);
  wrap.appendChild(el);
  dynoChart = new uPlot({
    title: `Power & torque vs RPM (${powerUnit()}, N·m) — full-throttle frames only`,
    width: el.clientWidth, height: 240,
    cursor: { drag: { x: true, y: false } },  // no sync key: rpm is not track position
    scales: { x: { time: false } },
    axes: [
      { ...AXIS, label: "rpm", space: 60 },
      yAxis("power", powerUnit()),
      yAxis("torque", "N·m", { side: 1, grid: { show: false } }),
    ],
    series,
  }, data, el);
}

function drawTuningExtras(extra, picks) {
  const tuned = picks.filter((p) => !isImportedPick(p));
  if (tuned.length) {
    extra.insertAdjacentHTML("beforeend", stripHtml(tuned));
    const wrap = document.createElement("div");
    wrap.className = "tuning-dyno";
    extra.appendChild(wrap);
    drawDynoChart(wrap, tuned);
  }
  const note = document.createElement("p");
  note.className = "raw-hint tuning-footnote";
  note.textContent = FOOTNOTE;
  extra.appendChild(note);
}
