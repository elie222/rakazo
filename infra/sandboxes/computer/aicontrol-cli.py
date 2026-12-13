#!/usr/bin/env python3
"""Lightweight CLI bridge from inside a Rakazo sandbox to the host aicontrol-browser (Firefox/Camoufox) API."""

import json
import os
import sys
import urllib.error
import urllib.parse
import urllib.request

BASE_URL = (os.environ.get("AICONTROL_BROWSER_URL") or "http://172.19.0.1:9377").rstrip("/")
API_KEY = (os.environ.get("AICONTROL_API_KEY") or "").strip()
USER_ID = (os.environ.get("RAKAZO_BOT_ID") or os.environ.get("USER") or "sandbox").strip()


def request_json(method: str, path: str, body: dict | None = None, timeout: int = 30) -> tuple[int, dict]:
    headers = {"Accept": "application/json"}
    data = None
    if body is not None:
        headers["Content-Type"] = "application/json"
        data = json.dumps(body).encode("utf-8")
    if API_KEY:
        headers["Authorization"] = f"Bearer {API_KEY}"
    req = urllib.request.Request(f"{BASE_URL}{path}", data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read().decode("utf-8", errors="replace")
            return resp.status, json.loads(raw) if raw.strip() else {}
    except urllib.error.HTTPError as err:
        raw = err.read().decode("utf-8", errors="replace")
        try:
            payload = json.loads(raw) if raw.strip() else {"error": str(err)}
        except Exception:
            payload = {"error": raw or str(err)}
        return err.code, payload
    except Exception as err:
        return 0, {"error": str(err)}


def main(argv: list[str]) -> int:
    if not argv or argv[0] in ("-h", "--help"):
        print(
            "Usage: aicontrol-browser <health|open|navigate|snapshot|click|type|close> [args...]\n"
            f"Endpoint: {BASE_URL}",
            file=sys.stderr,
        )
        return 0

    cmd = argv[0]
    if cmd == "health":
        status, data = request_json("GET", "/health", timeout=5)
        print(json.dumps(data))
        return 0 if 200 <= status < 300 else 1

    if cmd in ("open", "navigate"):
        if len(argv) < 2:
            print("error: URL required", file=sys.stderr)
            return 2
        url = argv[1]
        if "://" not in url:
            url = f"https://{url}"
        status, data = request_json(
            "POST",
            "/tabs",
            {"userId": USER_ID, "sessionKey": USER_ID, "url": url},
        )
        print(json.dumps(data))
        return 0 if 200 <= status < 300 else 1

    if cmd == "snapshot":
        if len(argv) < 2:
            print("error: tabId required", file=sys.stderr)
            return 2
        tab_id = urllib.parse.quote(argv[1], safe="")
        q = urllib.parse.urlencode({"userId": USER_ID})
        status, data = request_json("GET", f"/tabs/{tab_id}/snapshot?{q}")
        print(json.dumps(data))
        return 0 if 200 <= status < 300 else 1

    if cmd == "click":
        if len(argv) < 3:
            print("error: tabId and ref required", file=sys.stderr)
            return 2
        tab_id = urllib.parse.quote(argv[1], safe="")
        status, data = request_json("POST", f"/tabs/{tab_id}/click", {"userId": USER_ID, "ref": argv[2]})
        print(json.dumps(data))
        return 0 if 200 <= status < 300 else 1

    if cmd == "type":
        if len(argv) < 4:
            print("error: tabId, ref, and text required", file=sys.stderr)
            return 2
        tab_id = urllib.parse.quote(argv[1], safe="")
        status, data = request_json(
            "POST",
            f"/tabs/{tab_id}/type",
            {"userId": USER_ID, "ref": argv[2], "text": argv[3], "clear": True},
        )
        print(json.dumps(data))
        return 0 if 200 <= status < 300 else 1

    if cmd == "close":
        if len(argv) < 2:
            print("error: tabId required", file=sys.stderr)
            return 2
        tab_id = urllib.parse.quote(argv[1], safe="")
        q = urllib.parse.urlencode({"userId": USER_ID})
        status, data = request_json("DELETE", f"/tabs/{tab_id}?{q}")
        print(json.dumps(data))
        return 0 if 200 <= status < 300 else 1

    # Fallback: treat single URL argument as `open <url>`
    if cmd.startswith(("http://", "https://")):
        return main(["open", cmd])

    print(f"error: unknown command '{cmd}'", file=sys.stderr)
    return 2


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
