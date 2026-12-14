#!/usr/bin/env python3
import json
import sys


def verify():
    try:
        path = json.load(sys.stdin.buffer).get("payload_path")
        with open(path, "rb") as payload:
            json.load(payload)
    except (OSError, TypeError, AttributeError):
        return "payload file unavailable"
    except (ValueError, RecursionError):
        return "payload is not valid JSON"
    return None


details = {"handler": "payload_json_valid"}
error = verify()
if error is not None:
    details["error"] = error
print(json.dumps({"passed": error is None, "details": details}))
