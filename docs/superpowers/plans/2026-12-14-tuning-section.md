# Tuning Section Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A collapsible **Tuning** panel on the Analysis page. It holds four
along-the-lap charts (RPM & gear, power, per-wheel suspension, per-wheel tire
temp), a per-wheel summary strip, and a power-vs-RPM chart, for any picked
laps.

**Architecture:** A pure Python function (`app/api/tuning.py`) computes the
summary and the full-load power curve from a lap's full-resolution kept frames.
A new `GET /api/laps/{id}/tuning` serves it. The along-the-lap charts reuse
`/api/laps/{id}/data` with tuning channels, fetched lazily when the panel
opens. A new `app/static/js/tuning.js` owns the panel, and analysis.js only
calls into it.

**Tech Stack:** FastAPI, pytest, vanilla JS, uPlot (vendored).

**Spec:** `docs/superpowers/specs/2026-12-14-tuning-section-design.md`
(issue #118)

## Global Constraints

- Branch `feat/tuning-section`. One PR; each task is a commit. Never push.
- Vanilla JS, no new dependency, no build step.
- Units are converted at display time only (`powerFromW`/`powerUnit`,
  `tempFromF`/`tempUnit`). The API returns W, N·m, °F, and normalized travel
  (0..1).
- Torque is always N·m. No new unit setting.
- No camber value or camber estimate anywhere.
- Every control is a `<button type="button">`: the panel toggle has
  `aria-expanded`, the wheel switcher buttons have `aria-pressed`. Every chart
  canvas wrapper gets `role="img"` and an `aria-label`.
- Resize goes through the existing `rafThrottle` handler with `setSize()`,
  never a rebuild.
- Imported lap = its session has `car_ordinal == null` (CSV import is the only
  producer).
- Data Out gear: 0 = reverse, 1–10 forward, 11 = neutral.
- Before each commit, `python -m pytest -q` and `python -m ruff check .` pass.

## Review Focus

1. **A lap with no full-throttle stretch** (WTA roll-in, a short clipped lap).
   The curve is empty, peaks are `null`, and the power-vs-RPM chart says "no
   full-throttle stretch in this lap" instead of drawing empty axes. Tested in
   Task 1 (`test_no_full_throttle_gives_empty_curve`); UI in Task 4.
2. **A lap that is still recording, or a pick refetched after a
   reprocess/edit.** `p.data.dist` and the tuning fetch's `dist` can differ in
   length. A's tuning series is always interpolated onto `A.dist` by its own
   dist, never index-matched, and `refetchPickData` drops the cached tuning.
   Task 3.
3. **A lap with a rewind.** The rewound frames count nowhere in the summary.
   Tested in Task 2 (`test_tuning_endpoint_skips_rewound_frames`).
4. **Engine braking.** Negative power is clamped to 0 in the power chart. The
   curve only uses full-throttle frames, so its values are never negative.
   Tested in Task 1 (`test_envelope_only_full_throttle_in_gear`).
5. **Settings changed while the panel is open** (unit, accent, raw-data
   toggle). The panel redraws in the new units and colors without refetching
   needlessly. Task 3 hooks `onSettingsChange`.

---

### Task 1: `tuning_summary()` — the full-resolution numbers

**Files:**
- Create: `app/api/tuning.py`
- Test: `tests/test_tuning.py`

**Interfaces:**
- Consumes: `AIRBORNE_SUSP_MAX`, `AIRBORNE_SLIP_MAX` from
  `app.recorder.laps`. Frames as `_LapScan` yields them: `(t: float, d: float,
  p: dict)`, where `p` is `packet.parse()` output (wheel fields are 4-lists,
  FL FR RL RR).
- Produces: `tuning_summary(frames: Iterable[tuple[float, float, dict]]) ->
  dict`, with this shape:
  - `"wheels"`: `{"fl"|"fr"|"rl"|"rr": {"susp_max", "susp_min",
    "bottomed_pct", "topped_pct", "temp_peak_f", "temp_avg_f"}}`
  - `"curve"`: `{"rpm": [...], "power_w": [...], "torque_nm": [...]}`
  - `"peak"`: `{"power_w", "power_rpm", "torque_nm", "torque_rpm"}`
  - `"engine_max_rpm"`
  - `"frames"`: int

  Values are rounded to 4 decimals, or `None` when there is no data.

Module constants, named exactly:
- `SUSP_BOTTOM = 0.98`
- `SUSP_TOP = 0.02`
- `FULL_THROTTLE_RAW = 250` (accel is 0..255; 98 % → ≥ 250)
- `CURVE_BIN_RPM = 100`
- `CURVE_MIN_FRAMES = 3`
- `CURVE_MIN_SPEED = 5.0` (m/s)

Rules:
- **Airborne** frame: every `norm_susp_travel` < `AIRBORNE_SUSP_MAX` **and**
  every `tire_combined_slip` < `AIRBORNE_SLIP_MAX`. This is the same
  instantaneous test as `_LapScan.step`.
- `susp_max` uses all frames. `susp_min` uses grounded frames only, and is
  `None` if there are none.
- `bottomed_pct` = 100 × frames with travel ≥ `SUSP_BOTTOM` / all frames. A
  bottoming landing counts.
- `topped_pct` = 100 × **grounded** frames with travel ≤ `SUSP_TOP` / all
  frames.
- Temps: peak and mean of `tire_temp` over all frames.
- A curve frame needs all of: `accel ≥ FULL_THROTTLE_RAW`, `clutch == 0`,
  `1 ≤ gear ≤ 10`, `speed > CURVE_MIN_SPEED`.
- Bins: `floor(rpm / CURVE_BIN_RPM) * CURVE_BIN_RPM`. Each bin keeps its max
  `power` and max `torque`. Bins with fewer than `CURVE_MIN_FRAMES` frames are
  dropped. The output is sorted by rpm.
- Peaks are the max power and the max torque over the qualifying frames, with
  the rpm of that frame. All four are `None` if there are none.
- `engine_max_rpm` = the max of `engine_max_rpm` seen, or `None`.

- [ ] **Step 1: Write the failing tests** in `tests/test_tuning.py`. Build
  frames with `empty_fields()` from `app.telemetry.packet`. Set grounded
  defaults explicitly (`norm_susp_travel=[0.5]*4`,
  `tire_combined_slip=[0.3]*4`), or every frame reads as airborne (the
  AGENTS.md fixture gotcha).
  - `test_extremes_and_bottomed_share`: 100 grounded frames at 0.5, with FL at
    0.99 on 4 of them and RR at 0.01 on 2.
    - Asserts FL `susp_max == 0.99` and `bottomed_pct == 4.0`.
    - Asserts RR `susp_min == 0.01` and `topped_pct == 2.0`.
    - Asserts FR `bottomed_pct == 0.0`.
  - `test_one_frame_bottom_out_counts`: 3000 frames, one at FL 1.0. Asserts
    `susp_max == 1.0` and `bottomed_pct == round(100/3000, 4)`.
  - `test_airborne_frames_skip_min_and_topped_but_landing_bottoms`: 50
    grounded frames at 0.5, then 10 airborne frames (susp 0.05, slip 0.01),
    then 1 frame at 1.0 with slip 0.3.
    - Asserts every wheel's `susp_min == 0.5` and `topped_pct == 0.0`.
    - Asserts `bottomed_pct == round(100/61, 4)`.
  - `test_temps_peak_and_mean`: temps of 180, 200 and 220 °F on FL. Asserts
    `temp_peak_f == 220` and `temp_avg_f == 200`.
  - `test_envelope_only_full_throttle_in_gear`: frames at rpm 5000–5099 and
    6000–6099, 5 frames each, full throttle in gear 3 at 30 m/s, with power
    100 kW and 150 kW. Add frames that must be ignored: part throttle at 900 kW,
    gear 11 at 900 kW, gear 0 at 900 kW, clutch 1 at 900 kW, speed 2 m/s at
    900 kW, and negative power at full throttle with rpm 7000 × 2 frames.
    - Asserts `curve["rpm"] == [5000, 6000]` and
      `curve["power_w"] == [100000, 150000]`.
    - Asserts `peak["power_w"] == 150000` and `peak["power_rpm"]` is in
      [6000, 6100).
  - `test_sparse_bins_dropped`: 2 qualifying frames at 4000 rpm. Asserts
    `curve["rpm"] == []`.
  - `test_no_full_throttle_gives_empty_curve`: 100 cruising frames. Asserts
    the curve lists are empty and every `peak` value is `None`.
- [ ] **Step 2: Run** `python -m pytest tests/test_tuning.py -q`. Expected:
  FAIL (`ModuleNotFoundError: app.api.tuning`).
- [ ] **Step 3: Implement `tuning_summary`** in `app/api/tuning.py` as a single
  pass over the frames, with the constants above and a module docstring that
  points at the spec.
- [ ] **Step 4: Run** `python -m pytest tests/test_tuning.py -q`. Expected:
  all PASS.
- [ ] **Step 5: Sanity-check the thresholds on real data (read-only).** Open
  `data/telemetry.db` with `?mode=ro`. Run `tuning_summary` over
  `_LapScan(store.lap_frames(lap), …)` for ~10 timed laps: 5 on routes of type
  `road` and 5 on `dirt`/`cross`. Print each wheel's `bottomed_pct` and
  `topped_pct`.
  - Expected: road laps mostly < 5 % bottomed; dirt/cross higher.
  - If road laps sit near 100 % or 0 % everywhere because travel never
    reaches the band, adjust `SUSP_BOTTOM`/`SUSP_TOP` and note the measured
    distribution in the module docstring.

  Don't commit the script.
- [ ] **Step 6: Commit**
  `git commit -m "feat(api): tuning_summary - suspension, temps and full-load curve from full-rate frames (#118)" -- app/api/tuning.py tests/test_tuning.py`

### Task 2: `GET /api/laps/{lap_id}/tuning`

**Files:**
- Modify: `app/api/routes.py` (next to `lap_data`)
- Modify: `ARCHITECTURE.md` (API table row, below `/laps/{id}/data`)
- Test: `tests/test_api.py`

**Interfaces:**
- Consumes: `tuning_summary` (Task 1), `_LapScan`, `store.get_lap`,
  `store.get_session`, `store.lap_frames`.
- Produces: `def lap_tuning(lap_id: int, request: Request) -> dict`. It returns
  `{"lap_id", "imported": bool, **tuning_summary(...)}`. For an imported lap
  it returns `{"lap_id", "imported": True, "wheels": None, "curve": None,
  "peak": None, "engine_max_rpm": None, "frames": 0}`. An unknown lap raises
  `HTTPException(404, "lap not found")`.

- [ ] **Step 1: Write the failing tests** in `tests/test_api.py`, using the
  existing `run(...)` harness and `_request_for`.
  - `test_tuning_endpoint_shape`: one `sim.event(120, "event")` lap.
    - Asserts `imported is False`.
    - Asserts the set of wheel keys is `{"fl","fr","rl","rr"}`.
    - Asserts `frames == lap_data(...)["n_frames"]`.
  - `test_tuning_endpoint_skips_rewound_frames`: on the lap from `_dirty_store`
    that carries the `rewind` flag. Asserts `frames` equals the frame count
    `_LapScan` yields (iterate it), and that this is less than
    `len(store.lap_frames(lap))`.
  - `test_tuning_endpoint_imported_lap`: import a session through
    `import_csv(_import_request(...))`, as
    `test_import_csv_round_trips_a_session_export` does. Assert
    `imported is True` and `wheels is None`.
  - `test_tuning_endpoint_unknown_lap_404`: `lap_tuning(999999, req)` raises
    `HTTPException` with status 404.
- [ ] **Step 2: Run** `python -m pytest tests/test_api.py -q -k tuning`.
  Expected: FAIL (cannot import `lap_tuning`).
- [ ] **Step 3: Implement** `@router.get("/laps/{lap_id}/tuning") def
  lap_tuning(...)`. It's a plain `def`, which runs in the threadpool. The store
  calls it uses already read through `reader()`, the same as `lap_data`.
- [ ] **Step 4: Run** `python -m pytest -q`. Expected: all PASS.
- [ ] **Step 5: Add the ARCHITECTURE.md row.** It says: full-rate, rewinds
  dropped, airborne frames excluded from min/topped, raw units, the
  `imported` rule, and that the curve comes from full-throttle frames only.
- [ ] **Step 6: Commit**
  `git commit -m "feat(api): GET /laps/{id}/tuning (#118)" -- app/api/routes.py tests/test_api.py ARCHITECTURE.md`

### Task 3: Tuning panel shell + along-the-lap charts

**Files:**
- Create: `app/static/js/tuning.js` (loaded after `analysis.js`, in
  `analysis.html`)
- Modify: `app/static/analysis.html` (panel after the *Lap comparison*
  section, plus the script tag)
- Modify: `app/static/js/settings.js` (`tuningOpen: false` in
  `SETTINGS_DEFAULTS`)
- Modify: `app/static/js/analysis.js` (three hook lines, listed below)
- Modify: `app/static/css/style.css` (panel toggle, wheel switcher)

**Interfaces:**
- Consumes these analysis.js globals: `state`, `refPick()`, `pickLetter(p)`,
  `makeChart(el, title, x, seriesDefs, height)`, `interp(xs, ys, xNew)`,
  `apiFetch`, `rawLoaded(p)`, `getSettings()`, `saveSettings(patch)`, `powerFromW`,
  `powerUnit`, `tempFromF`, `tempUnit`.
- Produces: `renderTuning(): Promise<void>`, `gearShifts(x: number[], gear:
  number[]) -> {x: number, gear: number}[]`,
  `isImportedPick(p) -> boolean`, and `resizeTuning(): void`.
  Per-pick caches: `p.tuning = {dist, channels}` and
  `p.tuningSummary` (Task 4).

Rules:
- **Section markup:** `<section class="panel" id="tuning-section">`. Its
  `<h2>` holds `<button type="button" id="tuning-toggle"
  aria-expanded="false">`. The button text is "Tuning — RPM & gear, power,
  suspension, tire temps". The body is `<div id="tuning-body" hidden>`.
- **Toggle:** flips `tuningOpen` in settings, then `renderTuning()`.
- **Fetch:** `/api/laps/${id}/data?channels=${TUNING_CHANNELS}&max_points=1500`.
  - `TUNING_CHANNELS = "rpm,gear,raw_power,raw_norm_susp_travel_fl,…_rr,raw_tire_temp_fl,…_rr"`.
  - If `getSettings().rawAnalysis && rawLoaded(p)`, reuse `p.data` instead of
    fetching.
  - Fetch only when the panel is open, and only for picks without `p.tuning`.
- **Async race:** a module-level render token. A render that finishes after a
  newer one started draws nothing.
- **Interpolation:** every series, A included, goes through
  `interp(p.tuning.dist, series, A.dist)` (Review Focus 2).
- **Charts,** via `makeChart`, so they join `state.charts` and get cursor
  sync, zoom and the pin:
  1. `"RPM · gear changes on A"`. One series per pick. A `draw` hook draws a
     1 px tick and the gear number at each `gearShifts(A.dist, A gear)` entry.
     `makeChart` takes no extra hooks today, so add an optional
     `extraHooks = {}` parameter that is merged into `opts.hooks`. That is the
     one analysis.js signature change.
  2. `` `Power (${powerUnit()})` ``, values `powerFromW(Math.max(0, w))`.
     Imported picks are omitted.
  3. `"Suspension travel (%) — 100 = full compression"`.
  4. `` `Tire temp (${tempUnit()})` ``.

  With one non-imported pick, charts 3–4 show 4 wheel series. With several,
  they show one series per pick for the wheel chosen by the switcher.
- **Wheel switcher:** four buttons (FL FR RL RR) with `aria-pressed`. Its
  state is in module-level `tuningWheel = "fl"`, shared by charts 3 and 4, and
  is not persisted.
- **`gearShifts`** emits an entry when the forward gear (1–10) differs from
  the last forward gear seen. Neutral (11) and reverse (0) frames are skipped,
  so a shift through neutral is one entry, at the new gear.
- **Imported picks:** a line under the switcher names them: "Imported laps
  carry only the curated channels — no power, suspension or tire data." They
  stay on chart 1.
- **Hooks in analysis.js:**
  - `renderTuning()` right after each `drawCharts()` call: the pick-change
    path and `onSettingsChange`.
  - `resizeTuning()` inside the resize handler.
  - `delete p.tuning; delete p.tuningSummary;` per pick in `refetchPickData`.
- **Empty state:** with no picks, the body shows the same empty hint text as
  `#charts`.

- [ ] **Step 1: Write the panel.** Add the markup, the
  `SETTINGS_DEFAULTS.tuningOpen` default, the CSS (the toggle styled as a
  heading, with a chevron that turns via `[aria-expanded=true]`), and the
  script tag.
- [ ] **Step 2: Implement `tuning.js`** with the rules above, and add the three
  analysis.js hooks plus the `makeChart` `extraHooks` parameter.
- [ ] **Step 3: Browser check.** Set up the scratch server as in memory
  `verify-from-source-without-docker`: copy the index tables plus frames for a
  few laps, including one dirt/cross lap and one lap with gear changes.
  Confirm each of these with `javascript_tool` / `read_page`:
  - the panel is collapsed by default, and no `/data?channels=rpm` request is
    made until it opens (`read_network_requests`);
  - opening it draws 4 charts, and hovering one moves the map dot (the
    `mapCursor.idx` changes);
  - `gearShifts` on lap A returns plausible gear numbers in order;
  - with 2 picks, the switcher changes charts 3–4;
  - switching °F/°C relabels chart 4 without a new request;
  - reloading keeps the panel open.

  `python -m pytest -q` and `python -m ruff check .` pass.
- [ ] **Step 4: Commit**
  `git commit -m "feat(analysis): Tuning panel - RPM & gear, power, suspension and tire charts (#118)" -- <the five files>`

### Task 4: Summary strip + power-vs-RPM chart

**Files:**
- Modify: `app/static/js/tuning.js`
- Modify: `app/static/css/style.css`

**Interfaces:**
- Consumes: `GET /api/laps/{id}/tuning` (Task 2), and `renderTuning` and
  `resizeTuning` (Task 3).
- Produces: `p.tuningSummary` (the endpoint's JSON), cached and fetched in
  the same lazy pass as `p.tuning`.

Rules:
- **Strip:** a `<table class="tuning-strip">` under the four charts. Columns:
  pick | FL FR RL RR. For each non-imported pick, three rows in its pick color:
  - susp `max / min %`;
  - `bottomed / topped %`;
  - temp `peak / avg` in `tempUnit()`.

  `None` shows as "—". To the right, per pick: "peak 412 hp @ 7,100 rpm ·
  520 N·m @ 5,300 rpm", in the user's power unit.
- **Power-vs-RPM chart:** its own `new uPlot(...)`, not `makeChart`, kept in a
  module-level `dynoChart` and **not** pushed to `state.charts`.
  - x = rpm, with `cursor.sync` off.
  - For each non-imported pick, a solid power series and a dashed torque series
    (`dash: [5,5]`) in the pick color.
  - Torque is on a second y axis labelled N·m.
  - Title: `` `Power & torque vs RPM (${powerUnit()}, N·m) — full-throttle frames only` ``.
  - Picks have different rpm bins, so build the x array as the sorted union of
    all picks' `curve.rpm`. Each series is `null` where it has no bin; uPlot
    leaves gaps (`spanGaps: false`).
  - If every pick's curve is empty, show the text "No full-throttle stretch in
    these laps" instead of the chart.
  - `renderTuning` destroys `dynoChart` before rebuilding it, and
    `resizeTuning` calls `dynoChart.setSize`.
- **Packet-limit footnote** at the end of the body: "FH6 sends one temperature
  per tire (not inner/middle/outer), no tire pressure and no camber value."

- [ ] **Step 1: Implement** the strip, the chart and the footnote.
- [ ] **Step 2: Browser check** (same scratch server).
  - The strip's numbers for lap A match `GET /api/laps/{A}/tuning`, and the
    unit conversion matches the settings.
  - Picking two laps from different cars overlays both curves.
  - A WTA or no-full-throttle lap shows the empty text.
  - Resizing the window resizes the chart without rebuilding it (the same
    `dynoChart` instance survives).
  - Tests and ruff pass.
- [ ] **Step 3: Commit**
  `git commit -m "feat(analysis): tuning summary strip and power-vs-RPM chart (#118)" -- app/static/js/tuning.js app/static/css/style.css`

### Task 5: Docs + close-out

**Files:**
- Modify: `docs/wiki/Feature-Tour.md` (new `### Tuning` under *Lap
  analysis*: what each chart shows, the strip's definitions — airborne frames
  excluded from min/topped, bottoming landings counted — the power-vs-RPM
  chart, and the packet limits)
- Modify: `README.md` (one feature line in `## Features`)
- Modify: `docs/wiki/FH6-Data-Out-Packet.md` (the "not in the packet" table:
  camber, tire pressure, and tire temp zones)

- [ ] **Step 1: Write the three doc edits.** No screenshot in this PR; media
  recapture goes through `tools/capture_media.py` later. Note that in the PR
  description.
- [ ] **Step 2: Run** `python -m pytest -q` and `python -m ruff check .`.
  Expected: all PASS.
- [ ] **Step 3: Commit** with a message body ending `Closes #118`.
