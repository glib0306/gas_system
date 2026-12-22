"""IGPMS AI service (SDD 9).

Advisory only: predictions go to ai_predictions and the MQTT "ai" topic, never
to alarm tables or alarm topics (SDD 9.5). Reads the replica (DB-2) with the
igpms_ai account, which can insert only into ai_predictions.
"""

__version__ = "0.1.0"
