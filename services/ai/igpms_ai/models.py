"""Phase 1 models (SDD 9.2), in the standard library only.

robust_zscore   per channel: how far the recent value is from the 7-day
                median, in units of the median absolute deviation (MAD).
                Also the "insufficient data" and flat-line sensor fault rules.
exp_smoothing   per channel: Holt's linear exponential smoothing on the last
                hours of 1-minute averages, 15 to 60 minutes ahead.

Isolation Forest and gradient boosting (scikit-learn) are not built yet.
"""
from __future__ import annotations

import math
from dataclasses import dataclass, field
from statistics import median
from typing import Any, Optional, Sequence

MINUTE = 60.0
DAY = 86400.0
# 1.4826 * MAD estimates the standard deviation of normally distributed data.
MAD_TO_SIGMA = 1.4826


@dataclass(frozen=True)
class Bucket:
    """One row of readings_1m or readings_15m. ts is epoch seconds (start of the interval)."""

    ts: float
    v_avg: Optional[float]
    v_min: Optional[float]
    v_max: Optional[float]
    n_samples: int
    n_good: int

    @property
    def good(self) -> bool:
        # Only intervals where every sample was GOOD count as data (SDD 9.3).
        return self.n_samples > 0 and self.n_good == self.n_samples and self.v_avg is not None


@dataclass(frozen=True)
class Channel:
    id: int
    zone_id: int
    tag: str
    unit: str
    range_min: float
    range_max: float


@dataclass
class Prediction:
    channel_id: int
    zone_id: int
    outcome: str  # ai_predictions.outcome
    score: Optional[float] = None
    confidence: Optional[float] = None
    horizon_min: Optional[int] = None
    forecast: Optional[list[dict[str, Any]]] = None
    explanation: dict[str, Any] = field(default_factory=dict)


@dataclass(frozen=True)
class ZScoreParams:
    baseline_days: float = 7.0
    watch_z: float = 3.0
    anomaly_z: float = 5.0
    # "more than 20% of samples not GOOD in the window" means insufficient data (SDD 9.2).
    min_good_fraction: float = 0.8
    # How many recent minutes are averaged into the value tested.
    recent_minutes: int = 5
    # The newest minute must be at most this old.
    max_age_minutes: int = 5
    # Smallest spread used, as a share of the channel range, so a sensor that
    # reads a steady 0 does not turn the first small reading into an anomaly.
    min_scale_fraction: float = 0.005
    # Flat-line fault: this many minutes with no change at all, on a channel
    # whose baseline normally varies.
    flatline_minutes: int = 60

    @staticmethod
    def from_manifest(params: dict[str, Any]) -> "ZScoreParams":
        known = {k: float(v) if k not in ("recent_minutes", "max_age_minutes", "flatline_minutes") else int(v) for k, v in params.items() if k in ZScoreParams.__dataclass_fields__}
        p = ZScoreParams(**known)  # type: ignore[arg-type]
        if not 0 < p.watch_z < p.anomaly_z:
            raise ValueError("need 0 < watch_z < anomaly_z")
        if not 0 < p.min_good_fraction <= 1:
            raise ValueError("min_good_fraction must be in (0, 1]")
        return p


def good_fraction(buckets: Sequence[Bucket]) -> float:
    total = sum(b.n_samples for b in buckets)
    return sum(b.n_good for b in buckets) / total if total else 0.0


def robust_zscore(channel: Channel, baseline: Sequence[Bucket], recent: Sequence[Bucket], now: float, p: ZScoreParams, confidence_threshold: float) -> Prediction:
    """baseline: readings_15m over p.baseline_days; recent: readings_1m, newest last."""
    pred = Prediction(channel.id, channel.zone_id, "insufficient_data")
    base_good = [b for b in baseline if b.good]
    gf = good_fraction(baseline)
    covered_days = (now - min(b.ts for b in base_good)) / DAY if base_good else 0.0
    pred.explanation = {"rule": "robust_zscore", "goodFraction": round(gf, 4), "baselineDays": round(covered_days, 2)}

    # One hour of slack: the 15-minute tier lags the clock a little.
    if covered_days < p.baseline_days - 1 / 24:
        pred.explanation["reason"] = f"fewer than {p.baseline_days:g} days of data"
        return pred
    if gf < p.min_good_fraction:
        pred.explanation["reason"] = f"more than {100 * (1 - p.min_good_fraction):.0f}% of samples not GOOD"
        return pred
    recent_good = [b for b in recent if b.good]
    if not recent_good or now - recent_good[-1].ts > (p.max_age_minutes + 1) * MINUTE:
        pred.explanation["reason"] = "no recent GOOD data"
        return pred

    values = [b.v_avg for b in base_good if b.v_avg is not None]
    med = median(values)
    mad = median(abs(v - med) for v in values)
    scale = max(MAD_TO_SIGMA * mad, p.min_scale_fraction * (channel.range_max - channel.range_min))
    last = recent_good[-p.recent_minutes :]
    x = sum(b.v_avg for b in last if b.v_avg is not None) / len(last)
    z = (x - med) / scale
    pred.score = round(z, 3)
    pred.explanation.update({"value": round(x, 4), "median": round(med, 4), "mad": round(mad, 4), "scale": round(scale, 4), "z": round(z, 3), "direction": "up" if z > 0 else "down" if z < 0 else "none"})
    # Confidence reflects how much good data stands behind the result.
    pred.confidence = round(min(1.0, gf) * min(1.0, covered_days / p.baseline_days) * min(1.0, len(last) / p.recent_minutes), 3)

    flat = recent_good[-p.flatline_minutes :]
    if (
        len(flat) >= p.flatline_minutes
        and mad > 0
        and all(b.v_min == b.v_max == b.v_avg == flat[0].v_avg for b in flat)
        and flat[-1].ts - flat[0].ts <= (p.flatline_minutes + 5) * MINUTE
    ):
        pred.outcome = "sensor_fault"
        pred.explanation["reason"] = f"no change at all for {p.flatline_minutes} minutes on a channel that normally varies"
        return pred

    if pred.confidence < confidence_threshold:
        pred.outcome = "uncertain"
    elif abs(z) >= p.anomaly_z:
        pred.outcome = "anomaly"
    elif abs(z) >= p.watch_z:
        pred.outcome = "watch"
    else:
        pred.outcome = "normal"
    return pred


@dataclass(frozen=True)
class SmoothingParams:
    alpha: float = 0.3
    beta: float = 0.05
    history_minutes: int = 180
    horizons: tuple[int, ...] = (15, 30, 60)
    min_points: int = 60

    @staticmethod
    def from_manifest(params: dict[str, Any]) -> "SmoothingParams":
        p = SmoothingParams(
            alpha=float(params.get("alpha", 0.3)),
            beta=float(params.get("beta", 0.05)),
            history_minutes=int(params.get("history_minutes", 180)),
            horizons=tuple(int(h) for h in params.get("horizons", (15, 30, 60))),
            min_points=int(params.get("min_points", 60)),
        )
        if not (0 < p.alpha <= 1 and 0 <= p.beta <= 1):
            raise ValueError("alpha must be in (0, 1] and beta in [0, 1]")
        if not p.horizons or any(not 1 <= h <= 60 for h in p.horizons):
            raise ValueError("horizons must be 1 to 60 minutes (SDD 9.2)")
        return p


def holt_forecast(channel: Channel, recent: Sequence[Bucket], now: float, p: SmoothingParams, confidence_threshold: float) -> Prediction:
    pred = Prediction(channel.id, channel.zone_id, "insufficient_data", explanation={"rule": "exp_smoothing"})
    pts = [b for b in recent if b.good and now - b.ts <= p.history_minutes * MINUTE]
    if len(pts) < p.min_points:
        pred.explanation["reason"] = f"fewer than {p.min_points} GOOD minutes in the last {p.history_minutes}"
        return pred
    level = pts[0].v_avg or 0.0
    trend = 0.0
    sq_err = 0.0
    prev_ts = pts[0].ts
    for b in pts[1:]:
        steps = max(1.0, (b.ts - prev_ts) / MINUTE)
        forecast = level + trend * steps
        err = (b.v_avg or 0.0) - forecast
        sq_err += err * err
        new_level = forecast + p.alpha * err
        trend = p.beta * (new_level - level) / steps + (1 - p.beta) * trend
        level = new_level
        prev_ts = b.ts
    rmse = math.sqrt(sq_err / (len(pts) - 1))
    lo, hi = channel.range_min, channel.range_max
    ahead = (now - prev_ts) / MINUTE
    pred.forecast = [
        {"minutes": h, "value": round(min(hi, max(lo, level + trend * (ahead + h))), 4), "band": round(1.96 * rmse * math.sqrt(1 + h * p.alpha * p.alpha), 4)} for h in p.horizons
    ]
    pred.horizon_min = max(p.horizons)
    # Narrow error bands relative to the range give high confidence.
    pred.confidence = round(max(0.0, 1.0 - rmse / ((hi - lo) * 0.05)), 3)
    pred.score = round(trend, 6)
    pred.explanation.update({"level": round(level, 4), "trendPerMin": round(trend, 6), "rmse": round(rmse, 4), "points": len(pts)})
    pred.outcome = "uncertain" if pred.confidence < confidence_threshold else "normal"
    return pred
