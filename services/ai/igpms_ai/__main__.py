"""Entry point: python -m igpms_ai (settings in igpms_ai/config.py)."""
from __future__ import annotations

import json
import logging
import signal
import sys
import threading
import time

from . import __version__
from .config import ConfigError, load


class JsonFormatter(logging.Formatter):
    def format(self, r: logging.LogRecord) -> str:
        return json.dumps({"ts": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(r.created)), "level": r.levelname.lower(), "service": "ai", "msg": r.getMessage()})


def main() -> int:
    h = logging.StreamHandler(sys.stdout)
    h.setFormatter(JsonFormatter())
    logging.basicConfig(level=logging.INFO, handlers=[h])
    log = logging.getLogger("igpms_ai")
    log.info("starting version %s, Python %s", __version__, sys.version.split()[0])
    try:
        s = load()
    except ConfigError as e:
        log.error("start-up failed: %s", e)
        return 1
    # Imported here so a settings error is reported even without the libraries.
    from .mqtt_out import MqttPublisher
    from .runner import Runner
    from .store_mysql import MysqlStore

    stop = threading.Event()
    signal.signal(signal.SIGTERM, lambda *_: stop.set())
    signal.signal(signal.SIGINT, lambda *_: stop.set())
    store = MysqlStore(s.db)
    pub = MqttPublisher(s)
    runner = Runner(store, pub, s.site)
    next_beat = 0.0
    try:
        while not stop.is_set():
            now = time.time()
            # Run 20 s into each interval, once the 1-minute tier holds the last minute.
            due = now - now % s.interval_s + 20
            if due <= now:
                due += s.interval_s
            while not stop.is_set() and time.time() < due:
                if time.time() >= next_beat:
                    pub.heartbeat({**runner.totals, "version": __version__})
                    next_beat = time.time() + 5
                stop.wait(min(1.0, max(0.0, due - time.time())))
            if stop.is_set():
                break
            try:
                c = runner.cycle(time.time())
                log.info("cycle done: %s predictions, %s published", c["predictions"], c["published"])
            except Exception as e:  # keep running; the next cycle tries again
                runner.totals["errors"] += 1
                log.error("cycle failed: %s", e)
    finally:
        pub.close()
        store.close()
        log.info("stopped")
    return 0


if __name__ == "__main__":
    sys.exit(main())
