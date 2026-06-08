import json
import requests

with open("voice_agent/agents/debug_history_outbound.json", "r") as f:
    data = json.load(f)

payload = {
    "room_name": "test-room",
    "history": {"items": data["history"]},
    "start_time": "2026-06-08T10:29:43.216479+00:00",
    "end_time": "2026-06-08T10:31:18.860766+00:00",
    "call_duration_seconds": 95.64,
    "call_log_id": None,
    "type": "outbound",
    "participant_connected": True
}

resp = requests.post("http://localhost:8000/api/v1/webhooks/call-summary", json=payload)
print(resp.status_code)
print(resp.text)
