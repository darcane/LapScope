# Feature Tour

Everything LapScope does, one screen at a time. The
[README](https://github.com/darcane/LapScope#readme) has the one-line version;
every screenshot here is regenerated from real Forza Horizon 6 drives by
[`tools/capture_media.py`](https://github.com/darcane/LapScope/blob/main/docs/MEDIA.md).

## Live dashboard

The Live page is one **cockpit**, laid out like a car's instrument cluster: a
tach with shift lights and the gear, speed, power and boost, a friction circle
(G-forces — an impact past full scale pins to the rim and flashes red), per-tire
grip (green = grip, red = sliding) with an understeer/oversteer indicator,
throttle/brake/steering bars, and a lap timer with a **live delta**: on a route
you've driven before it runs **from the first lap**, against your best lap there
in this car (or the class best, if this car has never driven it), and against the
session's best otherwise. The label says which. Below it, a **track map that draws itself as you drive** and
a 12-second input trace. The map survives a mid-race pause (photo mode included)
and marks contacts and jumps as they happen. On a route you've driven before, it
**recognizes the route a few seconds into the first lap**, from your own
history: the map names it and draws the whole course faintly ahead of you, from
your fastest lap there (see [Event detection](Event-Detection)). Whatever lap
the delta is chasing also races you on the map as a **ghost**, a hollow ring
in your accent colour (the GHOST key in the map's title row says it's there):
it leaves the line when your lap clock starts and is wherever that lap was at
the same time, so the gap between you and it is the delta, as track. The whole scene scales to fit the
window and re-stacks itself on a portrait screen.

The cockpit draws with WebGL, which every current desktop browser has, and falls
back to WebGPU or plain Canvas on its own. If none of them starts, the page says
so and points at the fix (usually hardware acceleration switched off — see
[Troubleshooting](Troubleshooting#the-cockpit-could-not-start)).

An optional **raw telemetry panel** (off by default, ⚙ Settings) shows every
packet field live in game-native units, with a ⏸ Hold button to freeze the values
mid-drive.

![The live cockpit: tach, lap timer, live delta, tires, live track map and input trace](https://media.githubusercontent.com/media/darcane/LapScope/main/docs/media/hero.gif)

On a portrait screen (a tablet beside the rig, say) the same cockpit re-stacks
into one column — tach, timing and delta, then grip, then the map and the trace:

<img src="https://raw.githubusercontent.com/darcane/LapScope/main/docs/media/cockpit-portrait.png" alt="The live cockpit re-stacked for a portrait tablet" width="420" />

**When the game pauses.** FH6 stops sending telemetry the moment it loses focus,
so alt-tabbing to a second screen just shows an amber **paused** chip instead of
covering the page:

![The dashboard's amber paused chip after the game stops sending](https://raw.githubusercontent.com/darcane/LapScope/main/docs/media/paused-chip.png)

## Lap analysis

Every timed drive is stored. Browse sessions, see lap times, and **compare laps**
with distance-aligned charts: time delta, speed, inputs, steering, and slip.
Overlay up to 6 laps, even from different sessions, each in its own color.
**Drag-zoom any chart** and every chart follows while the map **highlights exactly
that stretch of road** (double-click to reset). Turn on **raw data at cursor** in
Settings and hovering any chart reads every channel of every compared lap at that
exact spot.

![Analysis lap comparison](https://raw.githubusercontent.com/darcane/LapScope/main/docs/media/analysis-compare.png)

### Tuning

A collapsible **Tuning** panel under *Lap comparison* (closed by default, and it
remembers whether you left it open) for tuning a car against your own laps. It
works on whichever laps you have picked, in their colors:

![The Tuning panel comparing two laps: RPM and gear, power, suspension travel and tire temperature, the per-wheel summary strip, and power and torque vs RPM](https://raw.githubusercontent.com/darcane/LapScope/main/docs/media/tuning-panel.png)

- **RPM and gear** — engine RPM along the lap, with the gear number in a band under
  the trace (for lap A; neutral and reverse are skipped).
- **Power** — engine power in your power unit (kW / hp / PS). Engine braking is
  clamped to 0 so the chart shows what the engine delivers.
- **Suspension travel** and **tire temperature** — one chart each, with a line
  per wheel. With one lap picked you see all four wheels; with several, a
  **FL / FR / RL / RR** switcher picks the wheel and each lap gets a line for it.
  Suspension travel always runs 0–100 %, and the last 2 % at each end is shaded:
  a line in the top band is the wheel bottoming out, one in the bottom band
  topping out.
- **Per-wheel summary strip** — suspension max and min travel (%), time spent
  **bottomed out** and **topped out** (% of the lap), and tire temperature peak and
  average. It is computed from every recorded frame, not the thinned-out chart data.
  Airborne frames are left out of the minimum and the topped-out figure (a wheel
  hanging in the air is not a stiff spring), but a landing that bottoms the
  suspension out still counts.
- **Peak power / peak torque** per lap.
- **Power and torque vs RPM** — built from full-throttle frames only, in 100-rpm
  bins; a bin the lap never reached, or saw fewer than 3 times, stays a gap.
  Overlay laps from different engines or cars to compare them. A lap with no
  full-throttle stretch says so instead of drawing empty axes.

Imported (CSV) laps carry no tuning channels and appear only on the RPM chart.
FH6 sends one temperature per tire (not inner / middle / outer), no tire pressure
and no camber value, so none of those can be shown; see
[the packet's missing fields](FH6-Data-Out-Packet).

## Track map, 2D and 3D

Your **racing line colored by speed or tire slip**. The 3D view uses the packet's
elevation and is drag-to-rotate. A **chequered bar** lies across the track at the
start line, with an arrow for the drive direction; a point-to-point run (sprint,
dirt, touge, cross-country) gets a second one where it finishes. ✦ markers are
detected contacts. Scroll to zoom,
drag to pan, double-click to reset. Hovering a chart marks that spot on every
tagged lap; a drag-zoom on a chart highlights that stretch of track.

### Ghost replay

Press ▶ under the map and the tagged laps **race each other on the map**: one
marker per lap, in its tray color and letter, with a live gap to lap A for each.

- **By time** puts every lap where it was after the same lap time — a real
  race, the gap is the distance between the markers.
- **By distance** puts every lap where A is on the track (the Δ chart's
  alignment) — the markers stack, the gap is in the readout.

Scrub with the slider (arrow keys work), pick a speed from 0.25× to 4×, or press
Space on the map. The charts follow the replay; hovering a chart pauses it and
jumps there, and a chart drag-zoom turns that stretch into a loop. Laps are timed
on the game's own lap clock, so a rewound stretch is not replayed twice. A lap
that finishes early waits at the line, dimmed.

**Follow camera.** Zoomed in, the cars soon drive off the edge. The crosshair
button in the map's top-right corner (or **F** on the map) locks the camera on
a car: it zooms in if the map is at full size and keeps that car centred while
it plays, scrubs or loops. You can still rotate the 3D view, which now turns
around the car, and zoom with the wheel. Pick what to follow next to the
button: lap A, the **Leader** (the lap furthest round the track — *By time*
only; a new leader must hold the lead for half a second before the camera
moves), or any other tagged lap. Dragging to pan, double-clicking, or clicking
the button again gives you the free camera back.

![Three tagged laps racing each other on the track map, follow camera on lap A](https://media.githubusercontent.com/media/darcane/LapScope/main/docs/media/ghost-replay.gif)

The map draws with WebGL. If your browser can't (hardware acceleration off, a
VM, remote desktop), it falls back to the plain map without the replay; you can
also force that with `analysis.html?canvas`.

![Track map in 2D, colored by speed](https://raw.githubusercontent.com/darcane/LapScope/main/docs/media/track-map.png)

![Track map in 3D, drag-to-rotate](https://media.githubusercontent.com/media/darcane/LapScope/main/docs/media/track-map-3d-animated.gif)

## Jumps, drawn as jumps

Airborne stretches are detected from suspension + tire load and drawn as an
explicit **takeoff ○ → touchdown ▸ flight line** on both maps. A hard landing gets
an amber glow + impact ring instead of being mistaken for a crash; a red ✦ is a
real contact. How the landing classifier works:
[Event Detection](Event-Detection).

![Jump glyphs on the 3D track map](https://raw.githubusercontent.com/darcane/LapScope/main/docs/media/track-map-3d-jumps.png)

## Dirty-lap flags, and the final say

The packet has no "lap invalidated" field, so LapScope infers it: ⏪ **rewind**
(the lap clock ran backwards) and 💥 **contact** (a G-spike with the shape of an
impact, beyond what tires can generate). Rewound stretches are trimmed from the
charts and map.

![Lap list with dirty-lap flags](https://raw.githubusercontent.com/darcane/LapScope/main/docs/media/session-list.png)

Detection wrong on a recording? Right-click a contact marker on the map to dismiss
it, edit a lap's flags, or exclude junk laps from the bests. All of it is
reversible (**Reset edits**) and kept across a **Reprocess**.

## Sessions, routes and cars

Every drive gets Forza-colored class/PI ribbons (including the new **R class**),
a drivetrain badge, its car name (a bundled community list plus your own
overrides), auto-detected wet conditions, and a track-type tag that fills itself
in: road / dirt / cross-country / WTC, read from the telemetry. Your own tag always
wins, and can be applied to a whole route in one click.

The game never sends route names, so courses are fingerprinted from lap geometry.
LapScope ships a catalogue of the official courses, so most routes name themselves
on your first completed lap. Anything it doesn't recognize (a blueprint, a custom
route, a course added after your build) you name once, and every past and future
session on it picks it up. Your name always wins over the catalogue.

![Session list with ribbons](https://raw.githubusercontent.com/darcane/LapScope/main/docs/media/session-sidebar.png)

The browse bar searches, filters and sorts the list; the ⋯ menu holds the
session's actions, each with a line saying what it reaches:

![Browse bar and the session header menu](https://raw.githubusercontent.com/darcane/LapScope/main/docs/media/browse-bar-menu.png)

### Run groups: merging a sitting's attempts

Every restart in Horizon is a new session, so grinding one event leaves a stack of
cards. Once you have some history, a banner above the list offers to **merge** a
sitting's attempts (same route, same car, one sitting) into a **run group**: one
card, one lap list scored together, so the best lap and the gaps compare every
attempt. Nothing is rewritten — frames, laps and your manual edits stay on their
sessions, and **Ungroup** in the group's ⋯ menu splits it back at any time.
**Not now** hides that suggestion for good; **Merge runs** in a session's header
does the same by hand, and lets you name the group.

## Automatic event detection

Races, Rivals, sprints, drags, touge, cross-country and **World Time Attack** are
each detected and timed correctly, even though the game never labels them (it
doesn't even count the last lap of a race). Free-roam cruising is discarded
automatically, so the list stays clean. The rules, and the real captures that
proved each one: [Event Detection](Event-Detection).

## Take it with you

- **CSV export:** any lap (⬇ in the lap table) or the whole session (**Export
  CSV…**) as full-rate telemetry for spreadsheets or MoTeC-style tools. Each
  download asks which columns: the 19 curated channels, or **every packet field**
  (all 107, tire temps and per-wheel slip and suspension included, exactly as the
  game sends them, about 5× the file size).
- **Import CSV** (above the session list) closes the loop: send a friend your
  lap's CSV and they can open it like a recording, with laps, charts and map
  rebuilt from the file.
- **Save PNG** turns the track map as drawn (colors, 2D/3D, A + B overlay) into a
  shareable image with a title / car / lap-time caption.

![CSV export column choice dialog](https://raw.githubusercontent.com/darcane/LapScope/main/docs/media/csv-export-choice.png)

## Settings and themes

A ⚙ **Settings** panel (top-right on both pages) switches units (**speed** km/h ↔
mph, **tire temp** °C ↔ °F, **distance** km ↔ mi, **power** kW / hp / PS, **boost**
psi / bar), picks an **accent theme**, and holds the map preferences (draw the live
map in free roam, show/hide contact markers, default 2D/3D view and color-by), the
raw-data toggles, privacy and storage. Preferences are saved in your browser.

![Settings panel](https://raw.githubusercontent.com/darcane/LapScope/main/docs/media/settings.png)

Six curated accent presets; every gauge, map and chart follows along. Here, the
live cockpit in Sunset:

![Live dashboard in the Sunset accent](https://raw.githubusercontent.com/darcane/LapScope/main/docs/media/accent-live-sunset.png)

## The Windows launcher

The exe opens a small control panel, not the dashboard: one line telling you what
the recorder is doing (*Waiting for telemetry*, *Recording — session 12*,
*Telemetry port blocked*), a live log, and four buttons: **Open Dashboard**,
**Stop**, **Restart**, **Open Data Folder**. Closing it stops the server cleanly
and saves the lap you were on.

![The LapScope launcher window](https://raw.githubusercontent.com/darcane/LapScope/main/docs/media/launcher-window.png)

## Accessibility

Every control is reachable by keyboard, and looping animations (including the
shift lights on the limiter) stop if your system asks for reduced motion.
