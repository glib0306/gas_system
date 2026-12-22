"""One prediction cycle per minute (SDD 9.1).

The baseline (readings_15m over 7 days) is read once an hour. Recent data
(readings_1m) is kept in memory: the first cycle reads the last few hours,
later cycles read only the last few minutes. At 20,000 channels this is about
2 million baseline rows an hour and 100,000 recent rows a minute, instead of
re-reading 7 days of 1-minute data every minute.
"""
from __future__ import annotations

import json
import logging
import time
from collections import defaultdict, deque
from dataclasses import dataclass
from typing import Any, Deque, Dict, Iterable, List, Optional, Sequence, Tuple

try:
    from typing import Protocol
except ImportError:  # Python 3.7, used only to run the tests on a development machine
    Protocol = object  # type: ignore[assignment,misc]

from .models import Bucket, Channel, Prediction, SmoothingParams, ZScoreParams, holt_forecast, robust_zscore

log = logging.getLogger("igpms_ai")

MINUTE = 60.0
BASELINE_REFRESH_S = 3600.0
RECENT_KEEP_MIN = 240
# Re-read this many minutes each cycle: the 1-minute tier fills a little late.
RECENT_OVERLAP_MIN = 5
MODEL_TYPES = ("robust_zscore", "exp_smoothing")


@dataclass(frozen=True)
class Deployment:
    id: int
    model_name: str
    model_version: str
    model_type: str
    stage: str  # shadow | active
    confidence_threshold: float
    params: Dict[str, Any]
    zone_ids: Optional[Tuple[int, ...]]  # None: the whole site
    channel_ids: Optional[Tuple[int, ...]]


class Store(Protocol):
    def deployments(self) -> List[Deployment]: ...
    def channels(self) -> List[Channel]: ...
    def buckets(self, table: str, channel_ids: Sequence[int], since: float, until: float) -> Dict[int, List[Bucket]]: ...
    def insert_predictions(self, rows: Sequence[Tuple[int, float, Prediction, bool]]) -> None: ...


class Publisher(Protocol):
    def publish(self, message: Dict[str, Any]) -> None: ...


def in_scope(d: Deployment, c: Channel) -> bool:
    if d.zone_ids is None and d.channel_ids is None:
        return True
    return (d.zone_ids is not None and c.zone_id in d.zone_ids) or (d.channel_ids is not None and c.id in d.channel_ids)


class Runner:
    def __init__(self, store: Store, publisher: Publisher, site: str) -> None:
        self.store = store
        self.publisher = publisher
        self.site = site
        self.baseline: Dict[int, List[Bucket]] = {}
        self.baseline_at = -1e18
        self.recent: Dict[int, Deque[Bucket]] = defaultdict(lambda: deque(maxlen=RECENT_KEEP_MIN))
        self.recent_until: Optional[float] = None
        self.bad_models: set = set()
        self.totals = {"cycles": 0, "predictions": 0, "published": 0, "errors": 0}

    def _refresh(self, channel_ids: List[int], now: float, baseline_days: float) -> None:
        if now - self.baseline_at >= BASELINE_REFRESH_S:
            self.baseline = self.store.buckets("readings_15m", channel_ids, now - baseline_days * 86400.0, now)
            self.baseline_at = now
        since = now - RECENT_KEEP_MIN * MINUTE if self.recent_until is None else self.recent_until - RECENT_OVERLAP_MIN * MINUTE
        fresh = self.store.buckets("readings_1m", channel_ids, since, now)
        for cid, rows in fresh.items():
            buf = self.recent[cid]
            known = {b.ts: i for i, b in enumerate(buf)}
            for b in sorted(rows, key=lambda r: r.ts):
                if b.ts in known:
                    buf[known[b.ts]] = b  # a minute that was still filling last time
                elif not buf or b.ts > buf[-1].ts:
                    buf.append(b)
        self.recent_until = now

    def cycle(self, now: float) -> Dict[str, int]:
        """Runs every active and shadow deployment once. now: epoch seconds."""
        minute = now - now % MINUTE
        deployments = [d for d in self.store.deployments() if d.stage in ("shadow", "active")]
        channels = self.store.channels()
        usable = []
        for d in deployments:
            if d.model_type not in MODEL_TYPES:
                if (d.id, "type") not in self.bad_models:
                    log.warning("model type %s of %s %s is not implemented; deployment %s skipped", d.model_type, d.model_name, d.model_version, d.id)
                    self.bad_models.add((d.id, "type"))
                continue
            try:
                params = ZScoreParams.from_manifest(d.params) if d.model_type == "robust_zscore" else SmoothingParams.from_manifest(d.params)
            except (TypeError, ValueError) as e:
                if (d.id, "params") not in self.bad_models:
                    log.error("deployment %s has bad parameters (%s); skipped", d.id, e)
                    self.bad_models.add((d.id, "params"))
                continue
            usable.append((d, params, [c for c in channels if in_scope(d, c)]))
        wanted = sorted({c.id for _, _, cs in usable for c in cs})
        counts = {"predictions": 0, "published": 0}
        if not wanted:
            self.totals["cycles"] += 1
            return counts
        days = max((p.baseline_days for _, p, _ in usable if isinstance(p, ZScoreParams)), default=7.0)
        self._refresh(wanted, now, days)

        rows: List[Tuple[int, float, Prediction, bool]] = []
        shown: List[Dict[str, Any]] = []
        for d, params, chans in usable:
            shadow = d.stage == "shadow"
            for c in chans:
                recent = list(self.recent.get(c.id, ()))
                if isinstance(params, ZScoreParams):
                    p = robust_zscore(c, self.baseline.get(c.id, []), recent, now, params, d.confidence_threshold)
                else:
                    p = holt_forecast(c, recent, now, params, d.confidence_threshold)
                rows.append((d.id, minute, p, shadow))
                # Operators see active models only, and only results worth a look (SDD 9.4, 9.5).
                if not shadow and p.outcome in ("watch", "anomaly", "sensor_fault"):
                    shown.append(
                        {"deploymentId": d.id, "model": f"{d.model_name} {d.model_version}", "channelId": c.id, "tag": c.tag, "zoneId": c.zone_id,
                         "outcome": p.outcome, "score": p.score, "confidence": p.confidence, "explanation": p.explanation}
                    )
        self.store.insert_predictions(rows)
        if shown:
            self.publisher.publish({"type": "ai_predictions", "site": self.site, "ts": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(minute)), "advisory": True, "predictions": shown})
        counts = {"predictions": len(rows), "published": len(shown)}
        self.totals["cycles"] += 1
        self.totals["predictions"] += len(rows)
        self.totals["published"] += len(shown)
        return counts


def prediction_row(deployment_id: int, minute: float, p: Prediction, shadow: bool) -> Tuple[Any, ...]:
    """Values for INSERT INTO ai_predictions, in column order."""
    return (
        deployment_id,
        minute,
        p.channel_id,
        p.zone_id,
        p.outcome,
        p.score,
        p.confidence,
        p.horizon_min,
        None if p.forecast is None else json.dumps(p.forecast),
        json.dumps(p.explanation, sort_keys=True),
        1 if shadow else 0,
    )


def chunks(seq: Sequence[int], n: int) -> Iterable[Sequence[int]]:
    for i in range(0, len(seq), n):
        yield seq[i : i + n]
