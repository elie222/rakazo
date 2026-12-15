#!/usr/bin/env python3
"""Lightweight CLI bridge from inside a Rakazo sandbox to the host MoliPanda Streamable-HTTP MCP server."""

import json
import os
import sys
import urllib.error
import urllib.request

BASE_URL = (os.environ.get("MOLIPANDA_URL") or "http://172.19.0.1:8765").rstrip("/")
if BASE_URL.endswith("/mcp"):
    BASE_URL = BASE_URL[:-4]
MCP_TOKEN = (os.environ.get("MOLIPANDA_MCP_TOKEN") or "").strip()


def _headers(session_id: str | None = None, json_body: bool = False) -> dict[str, str]:
    headers = {"Accept": "application/json"}
    if json_body:
        headers["Content-Type"] = "application/json"
    if session_id:
        headers["Mcp-Session-Id"] = session_id
    if MCP_TOKEN:
        headers["Authorization"] = f"Bearer {MCP_TOKEN}"
    return headers


def _http_json(method: str, path: str, body: dict | None = None, session_id: str | None = None, timeout: int = 30) -> tuple[int, dict, str | None]:
    data = json.dumps(body).encode("utf-8") if body is not None else None
    req = urllib.request.Request(
        f"{BASE_URL}{path}",
        data=data,
        headers=_headers(session_id=session_id, json_body=body is not None),
        method=method,
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read().decode("utf-8", errors="replace")
            sid = resp.headers.get("Mcp-Session-Id")
            return resp.status, (json.loads(raw) if raw.strip() else {}), sid
    except urllib.error.HTTPError as err:
        raw = err.read().decode("utf-8", errors="replace")
        try:
            payload = json.loads(raw) if raw.strip() else {"error": str(err)}
        except Exception:
            payload = {"error": raw or str(err)}
        return err.code, payload, None
    except Exception as err:
        return 0, {"error": str(err)}, None


def _open_session() -> tuple[str | None, dict | None]:
    status, data, sid = _http_json(
        "POST",
        "/mcp",
        {
            "jsonrpc": "2.0",
            "id": 1,
            "method": "initialize",
            "params": {
                "protocolVersion": "2025-03-26",
                "capabilities": {},
                "clientInfo": {"name": "rakazo-sandbox-cli", "version": "1.0.0"},
            },
        },
        timeout=15,
    )
    if 200 <= status < 300 and sid:
        return sid, None
    return None, data


def _close_session(sid: str) -> None:
    try:
        _http_json("DELETE", "/mcp", session_id=sid, timeout=5)
    except Exception:
        pass


def _call_tool(sid: str, rpc_id: int, name: str, arguments: dict) -> tuple[int, dict]:
    status, data, _ = _http_json(
        "POST",
        "/mcp",
        {
            "jsonrpc": "2.0",
            "id": rpc_id,
            "method": "tools/call",
            "params": {"name": name, "arguments": arguments},
        },
        session_id=sid,
        timeout=45,
    )
    return status, data


def _extract_text(payload: dict) -> str:
    content = (payload.get("result") or {}).get("content") or []
    parts = [c.get("text", "") for c in content if isinstance(c, dict) and isinstance(c.get("text"), str)]
    return "\n".join(parts)


def main(argv: list[str]) -> int:
    if not argv or argv[0] in ("-h", "--help"):
        print(
            "Usage: molipanda-browser <health|open|navigate|tree|markdown|screenshot> [args...]\n"
            f"Endpoint: {BASE_URL}",
            file=sys.stderr,
        )
        return 0

    cmd = argv[0]
    if cmd == "health":
        status, data, _ = _http_json("GET", "/health", timeout=5)
        print(json.dumps(data))
        return 0 if 200 <= status < 300 else 1

    if cmd in ("open", "navigate", "tree", "markdown", "screenshot"):
        if len(argv) < 2:
            print("error: URL required", file=sys.stderr)
            return 2
        url = argv[1]
        if "://" not in url:
            url = f"https://{url}"
        sid, err = _open_session()
        if not sid:
            print(json.dumps(err or {"error": "failed to initialize MoliPanda session"}))
            return 1
        try:
            status, nav = _call_tool(sid, 2, "goto", {"url": url})
            if not (200 <= status < 300) or (nav.get("result") or {}).get("isError"):
                print(json.dumps(nav))
                return 1
            if cmd in ("open", "navigate"):
                status, data = _call_tool(sid, 3, "fast_page_data", {"max_chars": 4000})
                print(_extract_text(data) or json.dumps(data))
                return 0 if 200 <= status < 300 else 1
            if cmd == "tree":
                status, data = _call_tool(sid, 3, "tree", {})
                print(_extract_text(data) or json.dumps(data))
                return 0 if 200 <= status < 300 else 1
            if cmd == "markdown":
                status, data = _call_tool(sid, 3, "markdown", {})
                print(_extract_text(data) or json.dumps(data))
                return 0 if 200 <= status < 300 else 1
            if cmd == "screenshot":
                args = {"path": argv[2]} if len(argv) >= 3 else {}
                status, data = _call_tool(sid, 3, "screenshot", args)
                print(_extract_text(data) or json.dumps(data))
                return 0 if 200 <= status < 300 else 1
        finally:
            _close_session(sid)

    if cmd.startswith(("http://", "https://")):
        return main(["open", cmd])

    print(f"error: unknown command '{cmd}'", file=sys.stderr)
    return 2


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
