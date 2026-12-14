"""tuning_summary(): suspension extremes, tire temps and the full-load power
curve, from hand-built full-rate frames."""

from __future__ import annotations

from app.api.tuning import tuning_summary
from app.telemetry.packet import empty_fields


def frame(**kw) -> dict:
    """A grounded, cruising frame (empty_fields() alone reads as airborne)."""
    p = empty_fields()
    p["norm_susp_travel"] = [0.5] * 4
    p["tire_combined_slip"] = [0.3] * 4
    p.update(kw)
    return p


def run(ps: list[dict]) -> dict:
    return tuning_summary((i / 60, float(i), p) for i, p in enumerate(ps))


def pull(rpm: float, power: float, *, torque: float = 0.0, **kw) -> dict:
    """A full-throttle, in-gear, moving frame."""
    base = dict(accel=255, clutch=0, gear=3, speed=30.0, current_engine_rpm=rpm,
                power=power, torque=torque, engine_max_rpm=8000.0)
    base.update(kw)
    return frame(**base)


def test_extremes_and_bottomed_share():
    ps = [frame() for _ in range(100)]
    for i in range(4):
        ps[i]["norm_susp_travel"] = [0.99, 0.5, 0.5, 0.5]
    for i in range(10, 12):
        ps[i]["norm_susp_travel"] = [0.5, 0.5, 0.5, 0.01]
    w = run(ps)["wheels"]
    assert w["fl"]["susp_max"] == 0.99 and w["fl"]["bottomed_pct"] == 4.0
    assert w["rr"]["susp_min"] == 0.01 and w["rr"]["topped_pct"] == 2.0
    assert w["fr"]["bottomed_pct"] == 0.0


def test_one_frame_bottom_out_counts():
    ps = [frame() for _ in range(3000)]
    ps[1500]["norm_susp_travel"] = [1.0, 0.5, 0.5, 0.5]
    fl = run(ps)["wheels"]["fl"]
    assert fl["susp_max"] == 1.0
    assert fl["bottomed_pct"] == round(100 / 3000, 4)


def test_airborne_frames_skip_min_and_topped_but_landing_bottoms():
    ps = [frame() for _ in range(50)]
    ps += [frame(norm_susp_travel=[0.05] * 4, tire_combined_slip=[0.01] * 4)
           for _ in range(10)]
    ps.append(frame(norm_susp_travel=[1.0] * 4, tire_combined_slip=[0.3] * 4))
    out = run(ps)
    for w in out["wheels"].values():
        assert w["susp_min"] == 0.5 and w["topped_pct"] == 0.0
        assert w["bottomed_pct"] == round(100 / 61, 4)


def test_temps_peak_and_mean():
    ps = [frame(tire_temp=[t, 0, 0, 0]) for t in (180, 200, 220)]
    fl = run(ps)["wheels"]["fl"]
    assert fl["temp_peak_f"] == 220 and fl["temp_avg_f"] == 200


def test_envelope_only_full_throttle_in_gear():
    ps = []
    for i in range(5):
        ps.append(pull(5000 + i * 10, 100_000))
        ps.append(pull(6000 + i * 10, 150_000))
    ps += [
        pull(6000, 900_000, accel=100),       # part throttle
        pull(6000, 900_000, gear=11),         # neutral
        pull(6000, 900_000, gear=0),          # reverse
        pull(6000, 900_000, clutch=1),        # clutch in
        pull(6000, 900_000, speed=2.0),       # crawling
        pull(7000, -50_000), pull(7000, -50_000),  # engine braking
    ]
    out = run(ps)
    assert out["curve"]["rpm"] == [5000, 6000]
    assert out["curve"]["power_w"] == [100000, 150000]
    assert out["peak"]["power_w"] == 150000
    assert 6000 <= out["peak"]["power_rpm"] < 6100
    assert out["engine_max_rpm"] == 8000


def test_sparse_bins_dropped():
    out = run([pull(4000, 80_000), pull(4010, 80_000)])
    assert out["curve"]["rpm"] == []


def test_no_full_throttle_gives_empty_curve():
    out = run([frame(accel=40, gear=4, speed=30.0, current_engine_rpm=4000)
               for _ in range(100)])
    assert out["curve"] == {"rpm": [], "power_w": [], "torque_nm": []}
    assert all(v is None for v in out["peak"].values())
    assert out["frames"] == 100


def test_empty_frames():
    out = tuning_summary([])
    assert out["frames"] == 0
    assert all(v is None for w in out["wheels"].values() for v in w.values())
    assert out["curve"] == {"rpm": [], "power_w": [], "torque_nm": []}
    assert all(v is None for v in out["peak"].values())


def test_bin_with_exactly_three_frames_is_kept():
    out = run([pull(4000, 80_000), pull(4005, 80_000), pull(4010, 80_000)])
    assert len(out["curve"]["rpm"]) == 1
