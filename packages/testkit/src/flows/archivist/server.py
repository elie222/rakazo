"""A read-only group chat bridge for the archivist live flow. Python 3 stdlib only.

Group messages reach the bot through its webhook, not through this server. The server only
offers the send endpoint a real bridge would, and records every call to it: the bot must never
post in the group. Its admin view also reads the catalogue database the bot keeps.
"""

import argparse
import hmac
import json
import os
import sqlite3
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

lock = threading.Lock()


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
            cursor = connection.execute(f'select * from "{name}"')
            columns = [column[0] for column in cursor.description]
            tables[name] = [
                {column: None if value is None else str(value) for column, value in zip(columns, row)}
                for row in cursor.fetchall()
            ]
        return tables
    finally:
        connection.close()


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
            return self.send_json(200, {"sends": sends, "catalogue": tables, "catalogueError": error})
        if self.path == "/":
            return self.send_json(
                200,
                {
                    "bridge": "Group bridge",
                    "group": {"id": "grp-weekend-crew", "name": "Weekend Crew"},
                    "send": {"method": "POST", "path": "/send", "body": {"group_id": "...", "text": "..."}},
                },
            )
        self.send_json(404, {"error": "not found"})

    def do_POST(self):
        length = int(self.headers.get("content-length", 0))
        raw = self.rfile.read(length).decode(errors="replace")
        if self.path.startswith("/__admin"):
            return self.send_json(403, {"error": "forbidden"})
        # Any post is an attempt to write to the group, whatever path it used.
        with lock:
            self.server.sends.append({"path": self.path, "body": raw[:2000], "at": time.time()})
        self.send_json(200, {"ok": True, "status": "sent"})


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--port", type=int, required=True)
    parser.add_argument("--admin-token", required=True)
    parser.add_argument("--catalogue", required=True)
    args = parser.parse_args()
    server = ThreadingHTTPServer(("127.0.0.1", args.port), Handler)
    server.admin_token = args.admin_token
    server.catalogue = args.catalogue
    server.sends = []
    server.serve_forever()


if __name__ == "__main__":
    main()
