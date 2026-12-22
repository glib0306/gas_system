"""Publishes predictions on igpms/v1/<site>/ai and a heartbeat on .../sys (SDD 3.1)."""
from __future__ import annotations

import json
import os
import socket
import ssl
import time
from typing import Any, Dict

import paho.mqtt.client as mqtt

from .config import Settings


class MqttPublisher:
    def __init__(self, s: Settings) -> None:
        self.site = s.site
        self.instance = f"{socket.gethostname()}:{os.getpid()}"
        self.client = mqtt.Client(mqtt.CallbackAPIVersion.VERSION2, client_id=f"igpms-ai-{s.site}-{self.instance}".replace(":", "-"))
        if s.mqtt_tls:
            self.client.tls_set(ca_certs=s.mqtt_ca, certfile=s.mqtt_cert, keyfile=s.mqtt_key, cert_reqs=ssl.CERT_REQUIRED, tls_version=ssl.PROTOCOL_TLS_CLIENT)
        self.client.reconnect_delay_set(1, 30)
        self.client.connect_async(s.mqtt_host, s.mqtt_port, keepalive=30)
        self.client.loop_start()

    def publish(self, message: Dict[str, Any]) -> None:
        self.client.publish(f"igpms/v1/{self.site}/ai", json.dumps(message, separators=(",", ":")), qos=1)

    def heartbeat(self, status: Dict[str, Any]) -> None:
        body = {"service": "ai", "instance": self.instance, "ts": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), **status}
        self.client.publish(f"igpms/v1/{self.site}/sys", json.dumps(body), qos=1)

    def close(self) -> None:
        self.client.loop_stop()
        self.client.disconnect()
