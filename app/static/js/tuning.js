/* Analysis page: the collapsible Tuning panel (issue #118).

   Four along-the-lap charts for the picked laps — RPM with lap A's gear
   changes, power, per-wheel suspension travel, per-wheel tire temperature —
   built through analysis.js's makeChart, so they join state.charts and share
   its cursor sync, drag-zoom, pin line and resize. analysis.js only calls in:
   renderTuning() after every drawCharts(), resizeTuning() from its resize
   handler, and refetchPickData() drops the per-pick cache (p.tuning).

   The channels are fetched lazily — nothing is requested while the panel is
   closed, and each pick is fetched once (or not at all, when the raw-data
   toggle already brought every packet field in with p.data). */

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
const tuningInflight = new Map();  // pick -> { data, promise } while its fetch runs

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

/* Resolves once p.tuning is set, or the fetch failed (apiFetch has said why;
   the pick is just left out). A response that lands after the pick's data was
   refetched (reprocess, manual edit) belongs to the old lap rows: dropped. */
function loadTuning(p) {
  if (p.tuning) return Promise.resolve();
  if (getSettings().rawAnalysis && rawLoaded(p)) {
    p.tuning = tuningFrom(p.data);
    return Promise.resolve();
  }
  const running = tuningInflight.get(p);
  if (running && running.data === p.data) return running.promise;
  const dataAt = p.data;
  const promise = apiFetch(
    `/api/laps/${p.lapId}/data?channels=${TUNING_CHANNELS}&max_points=1500`,
    { what: "load the tuning data" })
    .then((d) => { if (p.data === dataAt) p.tuning = tuningFrom(d); })
    .catch(() => { /* reported by apiFetch */ })
    .finally(() => {
      if (tuningInflight.get(p)?.promise === promise) tuningInflight.delete(p);
    });
  tuningInflight.set(p, { data: dataAt, promise });
  return promise;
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
}

/* (Re)wire the controls of the currently mounted pane: the template is
   re-cloned on every session switch, so this runs on every render. */
function bindTuningControls() {
  $("#tuning-toggle").onclick = () => {
    saveSettings({ tuningOpen: !getSettings().tuningOpen });
    renderTuning();
  };
  for (const b of document.querySelectorAll("#tuning-wheel button")) {
    b.setAttribute("aria-pressed", String(b.dataset.wheel === tuningWheel));
    b.onclick = () => {
      if (tuningWheel === b.dataset.wheel) return;
      tuningWheel = b.dataset.wheel;
      renderTuning();
    };
  }
}

async function renderTuning() {
  const token = ++tuningToken;
  const toggle = $("#tuning-toggle");
  const body = $("#tuning-body");
  const holder = $("#tuning-charts");
  clearTuningCharts();
  if (!toggle || !body || !holder) return;
  bindTuningControls();
  const open = !!getSettings().tuningOpen;
  toggle.setAttribute("aria-expanded", String(open));
  body.hidden = !open;
  holder.innerHTML = "";
  $("#tuning-bar").hidden = true;
  $("#tuning-imported").hidden = true;
  if (!open) return;  // closed: nothing fetched, nothing drawn

  const ref = refPick();
  if (!ref) { holder.innerHTML = TUNING_EMPTY; return; }
  const picks = state.picks.filter((p) => p.data);
  if (picks.some((p) => !p.tuning))
    holder.innerHTML = `<div class="empty-hint">loading…</div>`;
  await Promise.all(picks.map(loadTuning));
  // a newer render (pick change, settings, wheel switch) owns the panel now,
  // or the pane this one was drawing into has been replaced
  if (token !== tuningToken || !holder.isConnected) return;
  holder.innerHTML = "";
  drawTuningCharts(ref, picks.filter((p) => p.tuning && p.tuning.dist.length));
  // Task 4 seam: the per-wheel summary strip and the power-vs-RPM chart
}

/* Charts the panel owns that are not in state.charts (Task 4's power-vs-RPM
   chart has its own x axis, so it can't join the track-position set). The
   ones in state.charts are resized by analysis.js's own loop. */
function resizeTuning() {
  for (const c of tuningCharts)
    if (!state.charts.includes(c) && c.root.isConnected)
      c.setSize({ width: c.root.parentElement.clientWidth, height: c.height });
}

/* 1 px tick + gear number at each of lap A's gear changes, along the bottom
   of the RPM chart */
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

function drawTuningCharts(ref, picks) {
  const holder = $("#tuning-charts");
  if (!picks.length) {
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

  $("#tuning-bar").hidden = !multi;
  const note = $("#tuning-imported");
  note.hidden = !imported.length;
  if (imported.length)
    note.textContent = `${imported.length > 1 ? "Laps" : "Lap"} `
      + `${imported.map(pickLetter).join(", ")}: ${IMPORTED_NOTE}`;

  const chart = (title, series, height, hooks) => {
    const el = document.createElement("div");
    el.setAttribute("role", "img");
    el.setAttribute("aria-label", `${title}, along lap A's track position`);
    holder.appendChild(el);
    makeChart(el, title, x, series, height, hooks);
    const c = state.charts[state.charts.length - 1];
    tuningCharts.push(c);
    // created while the other charts are drag-zoomed: join the same window
    if (state.zoomRange) c.setScale("x", { min: state.zoomRange[0], max: state.zoomRange[1] });
  };
  const width = (p) => (p === ref ? 1.6 : 1.2);

  const shifts = ref.tuning ? gearShifts(ref.tuning.dist, ref.tuning.channels.gear) : [];
  chart("RPM · gear changes on A", picks.map((p) => ({
    label: pickLetter(p), stroke: p.color, width: width(p), _vals: onA(p, p.tuning.channels.rpm),
  })), 150, { draw: [(u) => drawGearShifts(u, shifts)] });

  if (!tuned.length) return;  // nothing below exists in an import

  chart(`Power (${powerUnit()})`, tuned.map((p) => ({
    label: pickLetter(p), stroke: p.color, width: width(p),
    _vals: onA(p, p.tuning.channels.raw_power).map((w) => powerFromW(Math.max(0, w))),
  })), 140);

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

  chart("Suspension travel (%) — 100 = full compression",
    perWheel("raw_norm_susp_travel", (v) => v * 100), 150);
  chart(`Tire temp (${tempUnit()})`, perWheel("raw_tire_temp", tempFromF), 150);
}
