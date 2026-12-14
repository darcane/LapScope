# Tuning section on the Analysis page — design

Issue: [#118](https://github.com/darcane/LapScope/issues/118). Date: 2026-12-14.

## Intent

Tuners want to change a setup, drive a lap, and see afterwards whether it
helped, without screen-recording the in-game telemetry. LapScope records every
packet field, but Analysis only charts speed, throttle/brake, steering, slip and
Δ time. The data a tuner reads (RPM and gear, power, suspension, tire temps) is
stored but only reachable point by point: the opt-in "Raw data at cursor" table
(Settings → Raw data) shows every field at the hovered spot, and the raw CSV
export has it all — but nothing shows it *over the lap*, and nothing sums it up.
On Reddit, curbs1 was pulling it out of the database by hand to improve their
tunes.

Who asked:
- **zoborist** (comment on #27): a power chart, to compare peak power between
  engines at the same PI and between shifting methods.
- **coconutsuicide** (Reddit): suspension peaks and lows to check the suspension
  setup; tire temps to check camber; how much power was made at each point
  through each gear and around the track.

## Goals

- Show the tuning channels for any recorded lap, after the drive, on the page
  where laps are already compared, with the same multi-lap overlay.
- Give the numbers a tuner checks (suspension extremes, how long the car spent
  bottomed out, peak and average tire temps, peak power and where it comes)
  computed exactly, not read off a decimated chart.
- Let two laps in different cars or engines be compared on one power-vs-RPM
  chart.

## Non-goals

- No camber number, no tire pressure, no inner/middle/outer tire temps. FH6
  Data Out carries none of them. The UI and the docs say so.
- No setup log or long-term trend view ("this car over the last 20 sessions").
  Comparing is done the way it is today: pick laps, from any sessions.
- No change to what is recorded or stored. Everything here is read from frames
  already on disk.

## Anti-goals (a failure even if it works)

- The driving view getting busier for people who don't tune. The section is
  collapsed by default and loads nothing until it is opened.
- Peaks read off decimated data. A one-frame bottom-out must not disappear
  because `/data` thinned the lap to 1500 points. The same rule applies to
  contact spikes today.
- Anything presented as a camber value or a camber estimate.
- Units leaking into stored data. Conversions happen at display time only
  (`powerFromW`, `tempFromF`; AGENTS.md frontend conventions).

## Constraints from the project

- Vanilla JS, uPlot on Analysis, no build step (AGENTS.md).
- Charts share lap A's x array and the `"fc"` cursor-sync group, so hover drives
  the map dot and the raw table. New along-the-lap charts must use `makeChart`
  and the same x array.
- `/api/laps/{id}/data` already serves every packet field as a `raw_*` channel
  (`CHANNELS` in api/routes.py, generated from `packet.FIELDS`). With the same
  `max_points`, two requests for one lap return identical `dist` arrays, because
  the stride depends only on the frame count.
- `_LapScan` yields a lap's kept frames with rewound frames dropped. Anything
  computed from full-resolution frames iterates it, as `/data` and the CSV
  export do.
- Imported sessions (CSV import) carry only the curated channels. RPM and gear
  are real; suspension is synthesized flat, and power, torque and tire temps are
  0 (`_synth_frame`). Tuning numbers from those would be fiction. There is no
  stored "imported" marker: it is inferred from `sessions.car_ordinal IS NULL`,
  which only `/import/csv` produces (`_car_name` / `car_known` already read it
  that way).
- Data Out gear: 0 = reverse, 1–10 forward, 11 = neutral (cockpit.js).
- `drawCharts()` destroys everything in `state.charts` on each rebuild, and
  `syncZoom` and the resize handler loop over that list.
- Anything clickable is a `<button type="button">` with `aria-expanded` /
  `aria-pressed` as appropriate. A canvas gets `role="img"` and an
  `aria-label`. Resize work goes through `rafThrottle` and `setSize()`.
- API handlers read through `Store.reader()` (threadpool rule).

## Approaches considered

1. **All client-side.** Fetch the extra `raw_*` channels through `/data` and
   compute the summary and the power curve in the browser. One endpoint fewer,
   but the numbers come from decimated data (anti-goal 2), and every open would
   transfer 12+ channels × 1500 points just to find peaks.
2. **All server-side.** One new endpoint returns both the chart series and the
   summary. It duplicates `/data`'s decimation and interpolation contract, and
   the charts would no longer share A's x array for free.
3. **Split (chosen).** Along-the-lap charts use `/data` with tuning channels,
   fetched lazily, which gives the same x array and overlay for free. A small
   new `GET /api/laps/{id}/tuning` computes the summary and the power curve from
   full-resolution frames. Each piece is computed where it is exact and cheap.

## The design

### Where it lives

A new panel, **Tuning**, directly below *Lap comparison* on the Analysis page.
Its heading is the toggle: a `<button type="button" aria-expanded>` reading
"Tuning — RPM & gear, power, suspension, tire temps". It is collapsed by
default. Whether it is open is remembered in `ls_settings` as `tuningOpen` (a
display preference, like the raw-data toggle; it must be added to
`SETTINGS_DEFAULTS`, or `coerceSettings` drops it on reload). Nothing is fetched
until it is open. Opening fetches for the current picks, and a pick added while
it is open fetches for that pick only. When the raw-data setting is on, `p.data`
already holds every `raw_*` channel and no extra fetch is made.

When there are no picks, it shows the same empty hint as the comparison charts.
**Imported laps:** their RPM and gear are real, so they appear on the RPM & gear
chart (gear ticks included if the imported lap is A). They are left out of the
power, suspension and tire charts, the summary strip and the power-vs-RPM chart,
with one line naming them: "Imported laps carry only the curated channels — no
power, suspension or tire data." If A is imported, those charts still use A's x
array (they all must) and simply have no A series.

### Along-the-lap charts (synced with the map, the other charts and the raw table)

Data: `/api/laps/{id}/data?channels=rpm,gear,raw_power,
raw_norm_susp_travel_{fl,fr,rl,rr},raw_tire_temp_{fl,fr,rl,rr}&max_points=1500`,
cached on the pick (`p.tuning`), and interpolated onto A's x array for the other
picks, as `drawCharts` does. The tuning charts join `state.charts` (so zoom,
resize and teardown cover them) and are rebuilt with the rest; the
power-vs-RPM chart is kept out of that list (different x axis).

1. **RPM & gear.** One RPM line per pick. For lap A, a thin vertical tick at
   each gear change, with the new gear's number at the top of the plot (drawn
   in a `draw` hook, like `drawPinLine`). Gear labels for lap A only, or six
   laps' labels would be noise. Neutral (11) and reverse (0) are not drawn as
   gears: a shift through neutral is one tick, at the forward gear it lands in.
2. **Power** (`powerUnit()`). One line per pick. Negative values (engine
   braking) are clamped to 0 for display, as the cockpit does. Torque is not
   charted along the lap — it lives on the power-vs-RPM chart, where it means
   something; always N·m (no new unit setting).
3. **Suspension travel (%)**, 0 = full droop, 100 = full compression. With one
   pick: four lines, one per wheel, in fixed wheel colors with an FL/FR/RL/RR
   legend. With several picks: a four-button wheel switcher (FL FR RL RR,
   `aria-pressed`) above the chart, one line per pick for the chosen wheel.
   Bands near both ends are shaded so bottoming and topping out stand out.
4. **Tire temp** (`tempUnit()`). The same wheel scheme as suspension. The
   switcher's choice is shared by both charts.

### Summary strip (from `/tuning`, full resolution)

A compact table under the charts. One row group per pick, in pick colors,
columns FL FR RL RR:

- suspension **max** and **min** (%), and **% of the lap bottomed out** /
  **topped out**. **Airborne frames are left out of min and topped-out**
  (`_LapScan` already classifies them): in the air the wheels hang at droop, so
  on dirt and cross-country "topped out" would measure airtime, not the droop
  setup. A landing that bottoms out **does** count as bottoming — that is
  exactly what a tuner wants to see;
- tire temp **peak** and **average**, in the display unit.

Next to the table, per pick: **peak power @ RPM** and **peak torque @ RPM**.

### Power-vs-RPM chart (the engine comparison)

A separate uPlot. Its x axis is RPM, so it is **not** in the `"fc"` sync group
and not linked to the map. One power line per pick (solid) and one torque line
per pick (dashed), from `/tuning`'s curve.

The curve is the engine's full-load envelope, built from full-resolution frames
where throttle ≥ 98 %, clutch = 0, 1 ≤ gear ≤ 10 (not reverse, not neutral)
and speed > 5 m/s. RPM is bucketed
(100 rpm), each bucket keeps the maximum power and the maximum torque, and
buckets with fewer than 3 frames are dropped. Gaps stay gaps, with no
interpolation across them.

Its title says it is built from full-throttle frames, so a lap with little full
throttle shows a short curve rather than a wrong one.

### `GET /api/laps/{lap_id}/tuning`

Raw units, so units stay a display concern:

```json
{
  "lap_id": 123,
  "imported": false,
  "wheels": {"fl": {"susp_max": 0.97, "susp_min": 0.21, "bottomed_pct": 0.4,
                    "topped_pct": 0.0, "temp_peak_f": 212.5, "temp_avg_f": 188.1},
             "fr": {}, "rl": {}, "rr": {}},
  "curve": {"rpm": [3000, 3100], "power_w": [], "torque_nm": []},
  "peak": {"power_w": 0, "power_rpm": 0, "torque_nm": 0, "torque_rpm": 0},
  "engine_max_rpm": 8500
}
```

It iterates `_LapScan` (rewound frames excluded), 404s an unknown lap, and for
an imported lap (session `car_ordinal IS NULL`) returns `imported: true` with
nulls. It reads through
`Store.reader()`.

### Packet limits, said in the product

The Tuning panel's footnote, the Feature-Tour section and the
FH6-Data-Out-Packet page all state: no camber value, one temperature per tire
(not inner/middle/outer), no tire pressure.

### Docs and tests

- **Docs:** a Feature-Tour section (with a screenshot once media is
  recaptured), a README feature line, the new endpoint in ARCHITECTURE.md, and
  the packet-limits line on FH6-Data-Out-Packet.
- **Tests (pytest):** `/tuning` on hand-built frames:
  - extremes and bottomed % match a hand count;
  - a one-frame bottom-out is counted although `/data` would decimate it;
  - rewound frames are excluded;
  - airborne frames are left out of min / topped-out, a bottoming landing is
    still counted;
  - the power envelope keeps only full-throttle frames, and the buckets are right;
  - an imported lap returns `imported: true`;
  - an unknown lap returns 404.

## Decided out: a camber hint

The issue first proposed a "camber hint": the inside-vs-outside tire temp
difference through corners. It is dropped (decided 2026-12-14). With one
temperature per tire it mostly measures weight transfer, because the outside
tire runs hotter whatever the camber, so it would look like a camber reading
without being one. The summary strip's per-wheel peak and average temps already
show the front/rear and left/right balance this data can honestly support. #118
was amended to match.

## Left to the builder

- The exact thresholds for "bottomed" and "topped" (start at ≥ 0.98 / ≤ 0.02 of
  normalized travel). Sanity-check them against a few real stored laps with
  `tools/inspect_session.py`, or a quick DB read, before fixing them.
- Wheel colors, chart heights, and the strip's layout and typography, within
  the existing theme tokens.
- Whether the full-load envelope needs a minimum-duration filter (e.g. 3
  consecutive qualifying frames) if real laps show shift-blip noise.
