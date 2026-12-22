"""Settings from the environment, collecting every problem before failing,
like the Node.js services (SDD 11.1a).

  IGPMS_SITE                 site code
  IGPMS_DB_URL_FILE / IGPMS_DB_URL   mysql://igpms_ai:<pw>@db2:3306/igpms_db
  IGPMS_DB_CA_FILE           CA for MySQL TLS (optional)
  IGPMS_MQTT_URL             default mqtts://127.0.0.1:8883
  IGPMS_MQTT_CA_FILE, IGPMS_MQTT_CERT_FILE, IGPMS_MQTT_KEY_FILE   required for mqtts
  IGPMS_AI_INTERVAL_S        default 60
"""
from __future__ import annotations

import os
import re
from dataclasses import dataclass
from typing import Mapping, Optional
from urllib.parse import unquote, urlparse


class ConfigError(Exception):
    def __init__(self, problems: list[str]) -> None:
        super().__init__("configuration problems:\n  " + "\n  ".join(problems))
        self.problems = problems


@dataclass(frozen=True)
class DbSettings:
    host: str
    port: int
    user: str
    password: str
    database: str
    ca_file: Optional[str]


@dataclass(frozen=True)
class Settings:
    site: str
    db: DbSettings
    mqtt_host: str
    mqtt_port: int
    mqtt_tls: bool
    mqtt_ca: Optional[str]
    mqtt_cert: Optional[str]
    mqtt_key: Optional[str]
    interval_s: int


def _read(path: str, problems: list[str], name: str) -> str:
    try:
        with open(path, encoding="utf-8") as f:
            return f.read().strip()
    except OSError as e:
        problems.append(f"{name}: cannot read {path} ({e.strerror})")
        return ""


def load(env: Mapping[str, str] = os.environ) -> Settings:
    problems: list[str] = []

    def get(name: str, default: Optional[str] = None) -> Optional[str]:
        v = env.get(name, "").strip()
        return v if v else default

    site = get("IGPMS_SITE") or ""
    if not site:
        problems.append("IGPMS_SITE is required")
    elif not re.fullmatch(r"[A-Za-z0-9_-]{1,16}", site):
        problems.append("IGPMS_SITE must be 1-16 letters, digits, _ or -")

    url = ""
    if get("IGPMS_DB_URL_FILE"):
        url = _read(get("IGPMS_DB_URL_FILE") or "", problems, "IGPMS_DB_URL_FILE")
    else:
        url = get("IGPMS_DB_URL") or ""
        if not url:
            problems.append("IGPMS_DB_URL_FILE or IGPMS_DB_URL is required")
    db = DbSettings("", 3306, "", "", "", get("IGPMS_DB_CA_FILE"))
    if url:
        u = urlparse(url)
        if u.scheme != "mysql" or not u.hostname or not u.username or not u.path.strip("/"):
            problems.append("the database URL must be mysql://user:password@host[:port]/database")
        else:
            db = DbSettings(u.hostname, u.port or 3306, unquote(u.username), unquote(u.password or ""), u.path.strip("/"), get("IGPMS_DB_CA_FILE"))

    mqtt = urlparse(get("IGPMS_MQTT_URL", "mqtts://127.0.0.1:8883") or "")
    tls = mqtt.scheme == "mqtts"
    if mqtt.scheme not in ("mqtt", "mqtts") or not mqtt.hostname:
        problems.append("IGPMS_MQTT_URL must be mqtt://host[:port] or mqtts://host[:port]")
    ca = cert = key = None
    if tls:
        ca, cert, key = get("IGPMS_MQTT_CA_FILE"), get("IGPMS_MQTT_CERT_FILE"), get("IGPMS_MQTT_KEY_FILE")
        for name, v in (("IGPMS_MQTT_CA_FILE", ca), ("IGPMS_MQTT_CERT_FILE", cert), ("IGPMS_MQTT_KEY_FILE", key)):
            if not v:
                problems.append(f"{name} is required")

    interval = get("IGPMS_AI_INTERVAL_S", "60") or "60"
    if not interval.isdigit() or not 10 <= int(interval) <= 3600:
        problems.append("IGPMS_AI_INTERVAL_S must be an integer from 10 to 3600")
        interval = "60"

    if problems:
        raise ConfigError(problems)
    return Settings(site, db, mqtt.hostname or "", mqtt.port or (8883 if tls else 1883), tls, ca, cert, key, int(interval))
