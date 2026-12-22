"""ai_* tables and readings through PyMySQL, as the igpms_ai account on the replica."""
from __future__ import annotations

import json
from collections import defaultdict
from typing import Any, Dict, List, Sequence, Tuple

import pymysql

from .config import DbSettings
from .models import Bucket, Channel, Prediction
from .runner import Deployment, chunks, prediction_row

INSERT = (
    "INSERT INTO ai_predictions (deployment_id, ts, channel_id, zone_id, outcome, score, confidence, horizon_min, forecast, explanation, shadow) "
    "VALUES (%s, FROM_UNIXTIME(%s), %s, %s, %s, %s, %s, %s, %s, %s, %s)"
)


class MysqlStore:
    def __init__(self, db: DbSettings) -> None:
        self.db = db
        self.conn = self._connect()

    def _connect(self) -> "pymysql.connections.Connection":
        return pymysql.connect(
            host=self.db.host, port=self.db.port, user=self.db.user, password=self.db.password, database=self.db.database,
            ssl={"ca": self.db.ca_file} if self.db.ca_file else None, ssl_verify_cert=bool(self.db.ca_file), ssl_verify_identity=bool(self.db.ca_file),
            # All DATETIME columns hold UTC.
            init_command="SET time_zone = '+00:00'", autocommit=True, connect_timeout=10, read_timeout=120, write_timeout=120,
            cursorclass=pymysql.cursors.Cursor,
        )

    def _query(self, sql: str, args: Any = None) -> List[Tuple[Any, ...]]:
        self.conn.ping(reconnect=True)
        with self.conn.cursor() as cur:
            cur.execute(sql, args)
            return list(cur.fetchall())

    def deployments(self) -> List[Deployment]:
        rows = self._query(
            "SELECT d.id, m.name, m.version, m.model_type, d.stage, d.confidence_threshold, m.manifest, d.scope "
            "FROM ai_model_deployments d JOIN ai_models m ON m.id = d.model_id "
            "WHERE d.stage IN ('shadow', 'active') AND d.ended_at IS NULL AND m.signature_ok = 1"
        )
        out = []
        for id_, name, version, mtype, stage, thr, manifest, scope in rows:
            man = json.loads(manifest) if isinstance(manifest, (str, bytes)) else (manifest or {})
            sc = json.loads(scope) if isinstance(scope, (str, bytes)) else scope
            zones = tuple(int(z) for z in sc["zones"]) if isinstance(sc, dict) and "zones" in sc else None
            chans = tuple(int(c) for c in sc["channels"]) if isinstance(sc, dict) and "channels" in sc else None
            out.append(Deployment(int(id_), name, version, mtype, stage, float(thr), dict(man.get("params", {})), zones, chans))
        return out

    def channels(self) -> List[Channel]:
        rows = self._query(
            "SELECT c.id, d.zone_id, c.tag, c.unit, c.range_min, c.range_max FROM channels c JOIN devices d ON d.id = c.device_id "
            "WHERE c.enabled = 1 AND d.status = 'active' AND c.measurement_type IN ('concentration', 'path_concentration')"
        )
        return [Channel(int(a), int(b), t, u, float(lo), float(hi)) for a, b, t, u, lo, hi in rows]

    def buckets(self, table: str, channel_ids: Sequence[int], since: float, until: float) -> Dict[int, List[Bucket]]:
        if table not in ("readings_1m", "readings_15m"):
            raise ValueError(table)
        out: Dict[int, List[Bucket]] = defaultdict(list)
        for part in chunks(list(channel_ids), 1000):
            marks = ",".join(["%s"] * len(part))
            rows = self._query(
                f"SELECT channel_id, UNIX_TIMESTAMP(ts), v_avg, v_min, v_max, n_samples, n_good FROM {table} "
                f"WHERE channel_id IN ({marks}) AND ts >= FROM_UNIXTIME(%s) AND ts < FROM_UNIXTIME(%s) ORDER BY channel_id, ts",
                [*part, int(since), int(until)],
            )
            for cid, ts, avg, lo, hi, n, good in rows:
                out[int(cid)].append(Bucket(float(ts), avg, lo, hi, int(n), int(good)))
        return out

    def insert_predictions(self, rows: Sequence[Tuple[int, float, Prediction, bool]]) -> None:
        values = [prediction_row(*r) for r in rows]
        self.conn.ping(reconnect=True)
        with self.conn.cursor() as cur:
            for i in range(0, len(values), 1000):
                cur.executemany(INSERT, values[i : i + 1000])

    def close(self) -> None:
        self.conn.close()
