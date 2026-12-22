"""Unit tests: python -m unittest discover -s tests (from services/ai)."""
from __future__ import annotations

import json
import math
import random
import unittest

from igpms_ai.config import ConfigError, load
from igpms_ai.models import Bucket, Channel, SmoothingParams, ZScoreParams, holt_forecast, robust_zscore
from igpms_ai.runner import Deployment, Runner, prediction_row

NOW = 1_797_000_000.0 - (1_797_000_000.0 % 60)  # a whole minute
CH = Channel(101, 1, "S01-A01-GD-001.PV", "ppm", 0.0, 100.0)


def baseline(days: float = 7.5, level: float = 10.0, noise: float = 1.0, good: float = 1.0, seed: int = 1):
    rnd = random.Random(seed)
    n = int(days * 96)
    out = []
    for i in range(n):
        v = level + rnd.gauss(0, noise)
        ok = rnd.random() < good
        out.append(Bucket(NOW - (n - i) * 900.0, v, v - 0.5, v + 0.5, 900, 900 if ok else 600))
    return out


def recent(values, end=NOW - 60.0):
    n = len(values)
    return [Bucket(end - (n - 1 - i) * 60.0, v, v, v, 60, 60) for i, v in enumerate(values)]


class RobustZScoreTest(unittest.TestCase):
    p = ZScoreParams()

    def test_normal_watch_anomaly_in_both_directions(self):
        base = baseline()
        self.assertEqual(robust_zscore(CH, base, recent([10.2] * 5), NOW, self.p, 0.5).outcome, "normal")
        watch = robust_zscore(CH, base, recent([14.0] * 5), NOW, self.p, 0.5)
        self.assertEqual(watch.outcome, "watch")
        self.assertGreater(watch.score, 3)
        self.assertEqual(watch.explanation["direction"], "up")
        low = robust_zscore(CH, base, recent([2.0] * 5), NOW, self.p, 0.5)
        self.assertEqual((low.outcome, low.explanation["direction"]), ("anomaly", "down"))
        self.assertGreater(low.confidence, 0.9)

    def test_insufficient_data(self):
        r = robust_zscore(CH, baseline(days=3), recent([10.0] * 5), NOW, self.p, 0.5)
        self.assertEqual(r.outcome, "insufficient_data")
        self.assertIn("fewer than 7 days", r.explanation["reason"])
        r = robust_zscore(CH, baseline(good=0.2), recent([10.0] * 5), NOW, self.p, 0.5)
        self.assertIn("not GOOD", r.explanation["reason"])
        stale = recent([10.0] * 5, end=NOW - 20 * 60)
        self.assertEqual(robust_zscore(CH, baseline(), stale, NOW, self.p, 0.5).explanation["reason"], "no recent GOOD data")
        bad = [Bucket(NOW - 60, 10.0, 10.0, 10.0, 60, 30)]
        self.assertEqual(robust_zscore(CH, baseline(), bad, NOW, self.p, 0.5).outcome, "insufficient_data")

    def test_steady_zero_channel_uses_a_floor_on_the_spread(self):
        zero = [Bucket(b.ts, 0.0, 0.0, 0.0, 900, 900) for b in baseline()]
        r = robust_zscore(CH, zero, recent([0.2] * 5), NOW, self.p, 0.5)
        self.assertEqual(r.explanation["scale"], 0.5)  # 0.5 % of the 0-100 range
        self.assertEqual(r.outcome, "normal")
        self.assertEqual(robust_zscore(CH, zero, recent([3.0] * 5), NOW, self.p, 0.5).outcome, "anomaly")
        # A steady zero is not a flat-line fault: the baseline never varied either.
        self.assertEqual(robust_zscore(CH, zero, recent([0.0] * 60), NOW, self.p, 0.5).outcome, "normal")

    def test_flat_line_on_a_channel_that_normally_varies(self):
        r = robust_zscore(CH, baseline(), recent([10.0] * 60), NOW, self.p, 0.5)
        self.assertEqual(r.outcome, "sensor_fault")
        self.assertEqual(robust_zscore(CH, baseline(), recent([10.0] * 59 + [10.1]), NOW, self.p, 0.5).outcome, "normal")

    def test_low_confidence_is_uncertain(self):
        r = robust_zscore(CH, baseline(), recent([30.0]), NOW, self.p, 0.5)  # 1 of 5 recent minutes
        self.assertEqual((r.outcome, r.confidence), ("uncertain", 0.2))

    def test_parameters_from_the_manifest(self):
        self.assertEqual(ZScoreParams.from_manifest({"watch_z": 2, "anomaly_z": 4, "flatline_minutes": 30, "other": 1}).flatline_minutes, 30)
        with self.assertRaises(ValueError):
            ZScoreParams.from_manifest({"watch_z": 5, "anomaly_z": 4})


class HoltTest(unittest.TestCase):
    def test_follows_a_rising_trend_and_stays_in_range(self):
        p = SmoothingParams(alpha=0.5, beta=0.3)
        r = holt_forecast(CH, recent([10 + 0.1 * i for i in range(120)]), NOW, p, 0.5)
        self.assertEqual((r.outcome, r.horizon_min), ("normal", 60))
        f = {x["minutes"]: x["value"] for x in r.forecast}
        self.assertAlmostEqual(f[15], 10 + 0.1 * (119 + 16), delta=0.3)
        self.assertGreater(f[60], f[30])
        top = holt_forecast(CH, recent([90 + 0.5 * i for i in range(120)]), NOW, p, 0.5)
        self.assertEqual(max(x["value"] for x in top.forecast), 100.0)

    def test_needs_enough_history_and_valid_parameters(self):
        self.assertEqual(holt_forecast(CH, recent([10.0] * 30), NOW, SmoothingParams(), 0.5).outcome, "insufficient_data")
        with self.assertRaises(ValueError):
            SmoothingParams.from_manifest({"horizons": [90]})


class FakeStore:
    def __init__(self, deployments):
        self._deployments = deployments
        self.reads = []
        self.inserted = []
        self.chs = [CH, Channel(102, 2, "S01-A02-GD-001.PV", "ppm", 0.0, 100.0)]

    def deployments(self):
        return self._deployments

    def channels(self):
        return self.chs

    def buckets(self, table, ids, since, until):
        self.reads.append((table, tuple(ids), round((until - since) / 60)))
        if table == "readings_15m":
            return {i: baseline(seed=i) for i in ids}
        return {101: recent([30.0] * 5), 102: recent([10.1] * 5)}

    def insert_predictions(self, rows):
        self.inserted.extend(rows)


class FakePublisher:
    def __init__(self):
        self.messages = []

    def publish(self, m):
        self.messages.append(json.loads(json.dumps(m)))


def dep(id_, stage="active", mtype="robust_zscore", zones=None, params=None):
    return Deployment(id_, "zscore", "1.0", mtype, stage, 0.5, params or {}, zones, None)


class RunnerTest(unittest.TestCase):
    def test_stores_every_result_publishes_active_findings_only(self):
        store, pub = FakeStore([dep(1), dep(2, stage="shadow"), dep(3, mtype="isolation_forest")]), FakePublisher()
        r = Runner(store, pub, "S01")
        self.assertEqual(r.cycle(NOW + 25), {"predictions": 4, "published": 1})
        self.assertEqual([(d, ch.channel_id, ch.outcome, s) for d, _, ch, s in store.inserted], [(1, 101, "anomaly", False), (1, 102, "normal", False), (2, 101, "anomaly", True), (2, 102, "normal", True)])
        self.assertEqual(store.inserted[0][1], NOW)
        self.assertEqual(len(pub.messages), 1)
        m = pub.messages[0]
        self.assertRegex(m["ts"], r"^\d{4}-\d\d-\d\dT\d\d:\d\d:00Z$")
        self.assertEqual((m["type"], m["advisory"], [p["channelId"] for p in m["predictions"]]), ("ai_predictions", True, [101]))

    def test_reads_the_baseline_hourly_and_only_new_minutes_after_the_first_cycle(self):
        store = FakeStore([dep(1, zones=(1,))])
        r = Runner(store, FakePublisher(), "S01")
        r.cycle(NOW)
        r.cycle(NOW + 60)
        self.assertEqual(store.reads, [("readings_15m", (101,), 7 * 1440), ("readings_1m", (101,), 240), ("readings_1m", (101,), 6)])
        r.cycle(NOW + 3600)
        self.assertEqual(store.reads[-2][0], "readings_15m")

    def test_bad_parameters_skip_the_deployment(self):
        store = FakeStore([dep(1, params={"watch_z": 9, "anomaly_z": 1})])
        self.assertEqual(Runner(store, FakePublisher(), "S01").cycle(NOW), {"predictions": 0, "published": 0})

    def test_prediction_row_matches_the_insert(self):
        r = robust_zscore(CH, baseline(), recent([10.0] * 5), NOW, ZScoreParams(), 0.5)
        row = prediction_row(7, NOW, r, True)
        self.assertEqual(len(row), 11)
        self.assertEqual((row[0], row[4], row[10]), (7, "normal", 1))
        self.assertIsNone(row[8])
        self.assertEqual(json.loads(row[9])["rule"], "robust_zscore")
        self.assertFalse(math.isnan(row[5]))


class ConfigTest(unittest.TestCase):
    def test_lists_every_problem(self):
        with self.assertRaises(ConfigError) as e:
            load({"IGPMS_SITE": "bad site!", "IGPMS_AI_INTERVAL_S": "5"})
        self.assertEqual(
            e.exception.problems,
            ["IGPMS_SITE must be 1-16 letters, digits, _ or -", "IGPMS_DB_URL_FILE or IGPMS_DB_URL is required", "IGPMS_MQTT_CA_FILE is required",
             "IGPMS_MQTT_CERT_FILE is required", "IGPMS_MQTT_KEY_FILE is required", "IGPMS_AI_INTERVAL_S must be an integer from 10 to 3600"],
        )

    def test_reads_a_plain_setup(self):
        s = load({"IGPMS_SITE": "S01", "IGPMS_DB_URL": "mysql://igpms_ai:p%40ss@db2:3307/igpms_db", "IGPMS_MQTT_URL": "mqtt://broker"})
        self.assertEqual((s.db.host, s.db.port, s.db.password, s.mqtt_port, s.mqtt_tls, s.interval_s), ("db2", 3307, "p@ss", 1883, False, 60))


if __name__ == "__main__":
    unittest.main()
