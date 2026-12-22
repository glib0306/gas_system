# IGPMS AI service (SDD 9)

Python 3.12. Advisory only: writes `ai_predictions` and publishes on `igpms/v1/<site>/ai`,
never alarm tables or alarm topics (SDD 9.5). Runs on AI-1 as `igpms_ai` against the replica.

- `igpms_ai/models.py`: robust z-score (normal, watch, anomaly, insufficient data, uncertain,
  flat-line sensor fault) and Holt exponential smoothing forecasts. Standard library only.
- `igpms_ai/runner.py`: one cycle a minute for every shadow and active deployment. Baseline from
  `readings_15m`, refreshed hourly; recent minutes from `readings_1m`, kept in memory.
- `igpms_ai/store_mysql.py`, `igpms_ai/mqtt_out.py`: PyMySQL and paho-mqtt adapters.
- Settings: see `igpms_ai/config.py`. Start with `python -m igpms_ai`.

Model parameters come from `ai_models.manifest` (`{"params": {...}}`). Deployments in `shadow`
are stored with `shadow = 1` and never published; `active` ones need an approved change request
(database check `ck_aid_active`).

Not built yet: Isolation Forest, gradient boosting for maintenance, the step-without-neighbor
fault rule, model package signature checking (the service trusts `ai_models.signature_ok`),
and the AI dashboard in the web client.

Tests: `python -m unittest discover -s tests`.
