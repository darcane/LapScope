# The FH6 "Data Out" packet

Forza Horizon 6 broadcasts one fixed **324-byte little-endian UDP packet per
rendered frame** while you're driving (nothing in menus, photo mode, or the
pause screen). The layout is FH4/FH5's 324-byte "Dash" format; FH6's official
documentation newly names the FH-specific block at offsets 232–243
(`CarGroup`, `SmashableVelDiff`, `SmashableMass`). The final byte (offset 323)
is undocumented padding, present since FH4.

- Official reference: [FH6 Data Out documentation](https://support.forza.net/hc/en-us/articles/51744149102611-Forza-Horizon-6-Data-Out-Documentation)
- LapScope's parser: [`app/telemetry/packet.py`](https://github.com/darcane/LapScope/blob/main/app/telemetry/packet.py)
  — the struct is annotated field by field and verified by a round-trip
  self-test (`python app/telemetry/packet.py`) and against the real game.

## Layout at a glance

| Offset block | Fields |
|---|---|
| 0–7 | `IsRaceOn` (i32), `TimestampMS` (u32) |
| 8–19 | `EngineMaxRpm`, `EngineIdleRpm`, `CurrentEngineRpm` |
| 20–43 | `AccelerationX/Y/Z`, `VelocityX/Y/Z` (both **car-local**, m/s²; X=right, Y=up, Z=forward) |
| 44–67 | `AngularVelocityX/Y/Z`; `Yaw`, `Pitch`, `Roll` (**world-space**) |
| 68–211 | Wheel arrays ×4: `NormalizedSuspensionTravel` (0 = full stretch, 1 = full compression), `TireSlipRatio`, `WheelRotationSpeed`, `WheelOnRumbleStrip`, `WheelInPuddleDepth`, `SurfaceRumble`, `TireSlipAngle`, `TireCombinedSlip` (>1 = past the grip limit), `SuspensionTravelMeters` |
| 212–231 | `CarOrdinal`, `CarClass`, `CarPerformanceIndex`, `DrivetrainType`, `NumCylinders` |
| 232–243 | `CarGroup`, `SmashableVelDiff`, `SmashableMass` (the FH-only block) |
| 244–267 | `PositionX/Y/Z` (world meters); `Speed` (m/s), `Power` (W), `Torque` (Nm) |
| 268–295 | `TireTemp` ×4 (**Fahrenheit**); `Boost` (psi), `Fuel`, `DistanceTraveled` |
| 296–311 | `BestLap`, `LastLap`, `CurrentLap`, `CurrentRaceTime` (seconds) |
| 312–322 | `LapNumber` (u16, 0-based), `RacePosition`, `Accel`, `Brake`, `Clutch`, `HandBrake` (0–255), `Gear` (0 = reverse), `Steer` (−127..127), `NormalizedDrivingLine`, `NormalizedAIBrakeDifference` |
| 323 | undocumented padding |

All wheel arrays are ordered **FL, FR, RL, RR**.

## What's NOT in the packet

Half of LapScope exists to work around what the game *doesn't* send:

| Missing | LapScope's workaround |
|---|---|
| Route / track names | Courses are fingerprinted from lap geometry (start position + lap length + the lap's bounding box). A bundled catalogue maps the official courses' fingerprints to their names, so most name themselves; anything else you name once and every session on it picks the name up. See [Event Detection](Event-Detection). |
| Car name strings | `CarOrdinal` is looked up in a community list (`app/car_ordinals.json`): a bundled copy ships with the build and LapScope re-downloads the maintained version from this repo about once a day (Settings → Car list has a manual Refresh), with your own overrides always on top. An unknown ordinal shows as `Car #<number>` with an "unknown car — help name it" button that pre-fills a [name-this-car issue](https://github.com/darcane/LapScope/issues/new?template=unknown_car.yml) — once merged, everyone's list picks the name up automatically. |
| Weather | Wet conditions are inferred from `WheelInPuddleDepth` over the session; snow is a manual tag. |
| Game mode (race / Rivals / free roam) | Inferred — see [Event Detection](Event-Detection). `IsRaceOn` does **not** mean "in an event" (below). |
| Event boundaries / finishes | Inferred from lap fields, the odometer, the race clock, and the stream itself — see [Event Detection](Event-Detection). |
| Lap-invalidated flag | Inferred dirty-lap flags: ⏪ rewind and 💥 contact — see [Event Detection](Event-Detection). |
| Camber | Not sent, and not estimated: the Tuning panel shows no camber value. |
| Tire pressure | Not sent. The Tuning panel can't show it. |
| Tire temperature zones | One temperature per tire (`TireTemp`), not inner / middle / outer, so a camber-style spread can't be read from it. |
| Rival / opponent data | Only your car is broadcast, so LapScope compares you against your own best lap and the grip limit. |

## Field quirks (verified on real captures)

These are the facts that shaped the app — each one broke a naive assumption:

- **`IsRaceOn` is 1 in free roam too.** It only separates *driving* from
  *menus*. Detecting an actual event takes other signals: races grid you with
  `RacePosition > 0` from the first countdown frame; World Time Attack and
  point-to-point events reset `DistanceTraveled` to 0 at launch; free roam has
  neither.
- **`DistanceTraveled` is NOT meters on real circuits.** It is *normalized
  route progress*: 0 → ~5950 over a full route, **whatever the route** (swept
  over ~56 routes whose true lengths run 2.1–6.9 km). That makes it a
  *track-position parameter*, not an odometer. It's perfect for aligning laps
  of one route by track position (how the lap comparison charts work) and for
  recognizing a route while you drive it (the same progress is the same spot
  on every lap of a route, and a different spot on any other), but useless as
  a length or for telling routes apart by length: the "Driven" figure on the
  analysis page is integrated from `Speed` instead.
- **Its zero is the start line, and the grid can sit behind it.** Some events
  open at `DistanceTraveled` -71 or -132 on the grid and count up to 0 as you
  cross the line, so lap-1 progress has to be measured from 0, not from where
  the lap began.
- **`VelocityX/Y/Z` is car-local**, like `AccelerationX/Y/Z`: it reads
  ~`(0, 0, speed)` whatever direction you're going in the world, so it can't
  give a heading. **`Yaw` is world-space** — the car moves along
  `(sin yaw, cos yaw)` in world X/Z (verified against position deltas).
- **`TireTemp` is Fahrenheit**, whatever your in-game units.
- **`TireCombinedSlip` tracks driver aggression, not the surface.** Across the
  stored real captures, hard-driven tarmac laps sustain *more* combined slip
  than clean dirt runs — so surface detection (the auto-suggested track type)
  reads suspension roughness and jump rate instead.
- **`NormalizedDrivingLine` saturates at ±127 far off the course.** During
  events it sits mid-range 73–97 % of frames on every surface (dirt courses
  have a driving line too); the saturated frames are the off-course moments.
  LapScope uses that as an on-course gate: off-line frames contribute no
  surface evidence, so off-roading a tarmac event can't fake a dirt tag.
  (`NormalizedAIBrakeDifference` was checked too — ~0 on most frames, no
  useful signal.)
- `DrivetrainType`: 0 = FWD, 1 = RWD, 2 = AWD.
- `CarClass` indexes into **D, C, B, A, S1, S2, R, X** — the **R class is new
  in FH6** (901–998 PI; X is 999 only, verified on a real 998 car).
- **The game binds its own socket on UDP ports 5200–5300** — pointing Data Out
  there sends telemetry to the game itself. Never use that range.
- **A title update can change the packet.** LapScope logs a warning with the
  received size and a hex dump instead of crashing — see
  [Troubleshooting](Troubleshooting#wrong-size-packets).

## Recording format

LapScope stores the raw 324-byte packets losslessly (~70 MB per driving hour),
so every improvement to the inference can be replayed onto old recordings with
the **Reprocess** button — nothing has to be re-driven.

## Getting the raw fields out

Every field above is in the recording, so every field can leave it. Two ways:

- **Frame by frame, on screen** — ⚙ Settings → *Raw data* turns on the live
  telemetry panel and the raw-values-at-cursor table on the Analysis page.
  Good for "what is this field actually doing".
- **A whole lap or session, as CSV** — the ⬇ button on a lap row, or
  **Export CSV…** in the Analysis ⋯ menu. Both ask which columns:

  | | Columns | What you get |
  |---|---|---|
  | **Curated channels** | 19 | Speed, inputs, G, slip, boost, position — converted to canonical units (km/h, %, g, psi) and named with them (`speed_kmh`, `throttle_pct`). Opens in a spreadsheet as-is, and is what **Import CSV** reads back. |
  | **Every packet field** | 107 | The 19 above, plus one `raw_*` column per packet value in packet order — wheel arrays split into `_fl` / `_fr` / `_rl` / `_rr`. Unconverted: `raw_speed` is m/s, `raw_tire_temp_fl` is Fahrenheit, `raw_accel` is 0–255. About 5× the file size (~3.5 MB for a 90-second lap). |

The two land under different filenames (`…_raw.csv` for the wide one), so
exporting both of the same lap doesn't overwrite anything. Column names match
the channel names the API uses, so a `raw_*` column and a
`/api/laps/{id}/data?channels=raw_*` fetch are the same number.

Both variants carry **every recorded frame** — the decimation you see in the
charts is for drawing only — with rewound stretches trimmed out, exactly as the
charts and the map show them.
