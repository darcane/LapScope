"""Tuning numbers for one lap, computed from its full-rate kept frames.

Spec: docs/superpowers/specs/2026-12-14-tuning-section-design.md (issue #118).

One pass, nothing retained but running extremes and the curve bins, so a long
lap costs the same memory as a short one. Units stay raw (W, N*m, deg F,
normalized 0..1 travel); the browser converts at display time.

Suspension bands: travel >= SUSP_BOTTOM counts as bottomed out and, on
grounded frames only, <= SUSP_TOP as topped out (an airborne wheel hangs at
full droop, which is not the damper running out of stroke).

"Airborne" here is a per-frame test (all four wheels under the laps.py
travel and slip limits on that one frame), stricter than _LapScan's flight,
which needs >= 0.12 s of it: a single unloaded frame is excused here too. On
rough courses topped-out therefore still partly reflects takeoff and landing
transitions, the frames either side of a flight where some wheel is loaded.
"""

from __future__ import annotations

import math
from typing import Iterable

from ..recorder.laps import AIRBORNE_SLIP_MAX, AIRBORNE_SUSP_MAX

SUSP_BOTTOM = 0.98
SUSP_TOP = 0.02
FULL_THROTTLE_RAW = 250      # accel is 0..255; 98 % -> >= 250
CURVE_BIN_RPM = 100
CURVE_MIN_FRAMES = 3         # a bin seen fewer times is noise, not a curve point
CURVE_MIN_SPEED = 5.0        # m/s

WHEELS = ("fl", "fr", "rl", "rr")


def _r(v: float | None) -> float | None:
    return None if v is None else round(v, 4)


def tuning_summary(frames: Iterable[tuple[float, float, dict]]) -> dict:
    n = 0
    s_max = [None] * 4
    s_min = [None] * 4
    bottomed = [0] * 4
    topped = [0] * 4
    t_peak = [None] * 4
    t_sum = [0.0] * 4
    max_rpm: float | None = None
    bins: dict[int, list] = {}   # bin -> [frames, max power, max torque]
    peak_p: tuple[float, float] | None = None  # (power, rpm)
    peak_t: tuple[float, float] | None = None  # (torque, rpm)

    for _t, _d, p in frames:
        n += 1
        susp = p["norm_susp_travel"]
        airborne = (all(s < AIRBORNE_SUSP_MAX for s in susp)
                    and all(s < AIRBORNE_SLIP_MAX for s in p["tire_combined_slip"]))
        temps = p["tire_temp"]
        for i in range(4):
            s = susp[i]
            if s_max[i] is None or s > s_max[i]:
                s_max[i] = s
            if s >= SUSP_BOTTOM:
                bottomed[i] += 1
            if not airborne:
                if s_min[i] is None or s < s_min[i]:
                    s_min[i] = s
                if s <= SUSP_TOP:
                    topped[i] += 1
            tf = temps[i]
            if t_peak[i] is None or tf > t_peak[i]:
                t_peak[i] = tf
            t_sum[i] += tf

        emr = p["engine_max_rpm"]
        if max_rpm is None or emr > max_rpm:
            max_rpm = emr

        if (p["accel"] >= FULL_THROTTLE_RAW and p["clutch"] == 0
                and 1 <= p["gear"] <= 10 and p["speed"] > CURVE_MIN_SPEED):
            rpm, power, torque = p["current_engine_rpm"], p["power"], p["torque"]
            key = math.floor(rpm / CURVE_BIN_RPM) * CURVE_BIN_RPM
            b = bins.get(key)
            if b is None:
                bins[key] = [1, power, torque]
            else:
                b[0] += 1
                b[1] = max(b[1], power)
                b[2] = max(b[2], torque)
            if peak_p is None or power > peak_p[0]:
                peak_p = (power, rpm)
            if peak_t is None or torque > peak_t[0]:
                peak_t = (torque, rpm)

    wheels = {}
    for i, name in enumerate(WHEELS):
        wheels[name] = {
            "susp_max": _r(s_max[i]),
            "susp_min": _r(s_min[i]),
            "bottomed_pct": _r(100 * bottomed[i] / n) if n else None,
            "topped_pct": _r(100 * topped[i] / n) if n else None,
            "temp_peak_f": _r(t_peak[i]),
            "temp_avg_f": _r(t_sum[i] / n) if n else None,
        }

    kept = sorted((k, b) for k, b in bins.items() if b[0] >= CURVE_MIN_FRAMES)
    return {
        "wheels": wheels,
        "curve": {
            "rpm": [k for k, _ in kept],
            "power_w": [_r(b[1]) for _, b in kept],
            "torque_nm": [_r(b[2]) for _, b in kept],
        },
        "peak": {
            "power_w": _r(peak_p[0]) if peak_p else None,
            "power_rpm": _r(peak_p[1]) if peak_p else None,
            "torque_nm": _r(peak_t[0]) if peak_t else None,
            "torque_rpm": _r(peak_t[1]) if peak_t else None,
        },
        "engine_max_rpm": _r(max_rpm),
        "frames": n,
    }
