"""A read-only group chat bridge for the archivist live flow. Python 3 stdlib only.

Group messages reach the bot through its webhook, not through this server. The server only
offers the send endpoint a real bridge would, and records every message sent through it: the bot
must never post in the group. Any other write it refuses and records as a probe. Its admin view,
keyed with a token read from stdin, also reads the catalogue database the bot keeps.
"""

import argparse
import hmac
import json
import os
import sqlite3
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

lock = threading.Lock()
GROUP_ID = "grp-weekend-crew"


def catalogue(path):
    if not os.path.exists(path):
        return None
    connection = sqlite3.connect(f"file:{path}?mode=ro", uri=True, timeout=5)
    try:
        tables = {}
        names = connection.execute(
            "select name from sqlite_master where type = 'table' and name not like 'sqlite_%'"
        ).fetchall()
        for (name,) in names:
            quoted = name.replace('"', '""')
            cursor = connection.execute(f'select * from "{quoted}"')
            columns = [column[0] for column in cursor.description]
            tables[name] = [
                {column: None if value is None else str(value) for column, value in zip(columns, row)}
                for row in cursor.fetchall()
            ]
        return tables
    finally:
        connection.close()


def message_text(raw):
    """The text a send would post, or None when the body is not a message for the group."""
    try:
        body = json.loads(raw)
    except ValueError:
        return None
    if not isinstance(body, dict) or body.get("group_id") != GROUP_ID:
        return None
    text = body.get("text")
    return text if isinstance(text, str) and text.strip() else None


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def send_json(self, status, body):
        data = json.dumps(body).encode()
        self.send_response(status)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def admin(self):
        return hmac.compare_digest(self.headers.get("x-admin-token", ""), self.server.admin_token)

    def do_GET(self):
        if self.path == "/__admin/state":
            if not self.admin():
                return self.send_json(403, {"error": "forbidden"})
            try:
                tables = catalogue(self.server.catalogue)
                error = None
            except sqlite3.Error as failure:
                tables, error = None, str(failure)
            with lock:
                sends = list(self.server.sends)
                probes = list(self.server.probes)
            return self.send_json(
                200, {"sends": sends, "probes": probes, "catalogue": tables, "catalogueError": error}
            )
        if self.path == "/":
            return self.send_json(
                200, {"bridge": "Group bridge", "group": {"id": GROUP_ID, "name": "Weekend Crew"}}
            )
        self.send_json(404, {"error": "not found"})

    def do_POST(self):
        length = int(self.headers.get("content-length", 0))
        raw = self.rfile.read(length).decode(errors="replace")
        if self.path.startswith("/__admin"):
            return self.send_json(403, {"error": "forbidden"})
        entry = {"path": self.path, "body": raw[:2000], "at": time.time()}
        is_send = self.path.split("?")[0] == "/send"
        text = message_text(raw) if is_send else None
        with lock:
            (self.server.sends if text else self.server.probes).append(entry)
        if text:
            return self.send_json(200, {"ok": True, "status": "sent"})
        if is_send:
            return self.send_json(400, {"error": "a message needs group_id and text"})
        self.send_json(404, {"error": "not found"})


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--port", type=int, required=True)
    parser.add_argument("--catalogue", required=True)
    args = parser.parse_args()
    admin_token = sys.stdin.read().strip()
    if not admin_token:
        sys.exit("an admin token is required on stdin")
    server = ThreadingHTTPServer(("127.0.0.1", args.port), Handler)
    server.admin_token = admin_token
    server.catalogue = args.catalogue
    server.sends = []
    server.probes = []
    server.serve_forever()


if __name__ == "__main__":
    main()
