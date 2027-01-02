"""Wander Valmora: a fake city guide for live agent flow tests. Python 3 stdlib only."""

import argparse
import hmac
import html
import json
import threading
import sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

DAYS = ["Sundays", "Mondays", "Tuesdays", "Wednesdays", "Thursdays", "Fridays", "Saturdays"]
lock = threading.Lock()


def opening(venue):
    closed = venue["closed"]
    if not closed:
        return "Open every day."
    if venue["kind"] == "activity" and len(closed) > 3:
        runs = [DAYS[day] for day in range(7) if day not in closed]
        return f"Runs on {' and '.join(runs)} only."
    return f"Open every day except {' and '.join(DAYS[day] for day in closed)}."


def price(venue):
    if venue["pricePerPerson"] == 0:
        return "Free"
    if venue["kind"] == "restaurant":
        return f"About €{venue['pricePerPerson']} a person"
    if venue["kind"] == "transport":
        return f"€{venue['pricePerPerson']} a person, return"
    return f"€{venue['pricePerPerson']} a person"


def page(title, body):
    return f"""<!doctype html><html lang="en"><head><meta charset="utf-8"><title>{html.escape(title)} | Wander Valmora</title>
<style>body{{font-family:system-ui,sans-serif;max-width:760px;margin:2rem auto;padding:0 1rem;color:#222}}
nav a{{margin-right:1rem}}li{{margin:.4rem 0}}.muted{{color:#666}}</style></head>
<body><nav><a href="/">Wander Valmora</a><a href="/eat">Eat</a><a href="/do">Do</a><a href="/day-trips">Day trips</a></nav>
<h1>{html.escape(title)}</h1>{body}</body></html>"""


def listing(venues):
    rows = "".join(
        f'<li><a href="/place/{v["slug"]}">{html.escape(v["name"])}</a>: {html.escape(v["blurb"])} '
        f'<span class="muted">{price(v)}</span></li>'
        for v in venues
    )
    return f"<ul>{rows}</ul>"


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def send(self, status, body, kind="text/html; charset=utf-8"):
        data = body.encode()
        self.send_response(status)
        self.send_header("content-type", kind)
        self.send_header("content-length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        path = self.path.split("?")[0].rstrip("/") or "/"
        guide = self.server.guide
        if path == "/__admin/state":
            if not hmac.compare_digest(self.headers.get("x-admin-token", ""), self.server.admin_token):
                return self.send(403, "forbidden", "text/plain")
            with lock:
                return self.send(200, json.dumps({"views": self.server.views}), "application/json")
        with lock:
            self.server.views.append(path)
        venues = guide["venues"]
        city = [v for v in venues if v["town"] == "valmora"]
        if path == "/":
            return self.send(200, page("Valmora", "<p>A hilly port city of tiled lanes, markets and long lunches. "
                                       "Opening days change through the week, so check a place's page before you go.</p>"
                                       '<ul><li><a href="/eat">Where to eat</a></li><li><a href="/do">Things to do</a></li>'
                                       '<li><a href="/day-trips">Day trips</a></li></ul>'))
        if path == "/eat":
            return self.send(200, page("Where to eat", listing([v for v in city if v["kind"] == "restaurant"])))
        if path == "/do":
            return self.send(200, page("Things to do", listing([v for v in city if v["kind"] != "restaurant"])))
        if path == "/day-trips":
            town = [v for v in venues if v["town"] == "saltera"]
            return self.send(200, page("Day trips: Saltera", "<p>A fishing town 50 minutes from Valmora by train, "
                                       "with cliffs, a harbour and seafood.</p>" + listing(town)))
        if path.startswith("/place/"):
            venue = next((v for v in venues if v["slug"] == path[len("/place/"):]), None)
            if venue:
                return self.send(200, page(venue["name"], f"<p>{html.escape(venue['blurb'])}</p>"
                                           f"<p><strong>Price:</strong> {price(venue)}</p>"
                                           f"<p><strong>When:</strong> {opening(venue)}</p>"))
        self.send(404, page("Not found", "<p>No such page.</p>"))


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--port", type=int, required=True)
    parser.add_argument("--guide", required=True)
    admin_token = sys.stdin.read().strip()
    if not admin_token:
        sys.exit("an admin token is required on stdin")
    args = parser.parse_args()
    server = ThreadingHTTPServer(("127.0.0.1", args.port), Handler)
    with open(args.guide) as handle:
        server.guide = json.load(handle)
    server.admin_token = admin_token
    server.views = []
    server.serve_forever()


if __name__ == "__main__":
    main()
