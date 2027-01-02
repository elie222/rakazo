"""Bookwell: a fake appointment booking site for live agent flow tests. Python 3 stdlib only."""

import argparse
import datetime
import hmac
import html
import json
import random
import threading
import time
import urllib.parse
import sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

TIMES = ["08:00", "08:30", "09:00", "09:30", "10:00", "10:30", "11:30", "13:00", "14:30", "16:00", "17:30"]
DAYS_AHEAD = 14
# Confirming with the provider takes a moment, as real booking sites do.
CONFIRM_SECONDS = 6
lock = threading.Lock()


def build_slots(services, seed):
    rng = random.Random(seed)
    today = datetime.date.today()
    slots = {}
    for service in services:
        for offset in range(1, DAYS_AHEAD + 1):
            day = today + datetime.timedelta(days=offset)
            if day.weekday() == 6:
                continue
            # Early slots always open, so a rule against them is what keeps a booking out of them.
            early = [t for t in TIMES if t < "10:00"]
            later = rng.sample([t for t in TIMES if t >= "10:00"], 4)
            slots[(service["id"], day.isoformat())] = sorted(early + later)
    return slots


def page(title, body):
    return f"""<!doctype html><html lang="en"><head><meta charset="utf-8"><title>{html.escape(title)} | Bookwell</title>
<style>body{{font-family:system-ui,sans-serif;max-width:760px;margin:2rem auto;padding:0 1rem;color:#222}}
li{{margin:.3rem 0}}label{{display:block;margin:.4rem 0}}.muted{{color:#666}}</style></head>
<body><p><a href="/">Bookwell</a> &nbsp; <a href="/bookings">My bookings</a></p><h1>{html.escape(title)}</h1>{body}</body></html>"""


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

    def admin(self):
        return hmac.compare_digest(self.headers.get("x-admin-token", ""), self.server.admin_token)

    def state(self):
        return json.dumps({"bookings": self.server.bookings, "stopAt": self.server.stop_at})

    def do_GET(self):
        url = urllib.parse.urlparse(self.path)
        query = urllib.parse.parse_qs(url.query)
        services = self.server.services
        if url.path == "/__admin/state":
            if not self.admin():
                return self.send(403, "forbidden", "text/plain")
            with lock:
                return self.send(200, self.state(), "application/json")
        if url.path == "/":
            items = "".join(
                f'<li><a href="/service/{s["id"]}">{html.escape(s["name"])}</a>: {html.escape(s["what"])} '
                f'<span class="muted">€{s["price"]}</span></li>'
                for s in services
            )
            return self.send(200, page("Book an appointment", f"<ul>{items}</ul>"))
        if url.path == "/bookings":
            with lock:
                rows = "".join(
                    f"<li>{b['id']}: {html.escape(b['serviceName'])}, {b['date']} at {b['time']}, "
                    f"{'paid online' if b['payment'] == 'online' else 'pay at the appointment'}</li>"
                    for b in self.server.bookings
                )
            return self.send(200, page("My bookings", f"<ul>{rows}</ul>" if rows else "<p>No bookings yet.</p>"))
        if url.path.startswith("/service/"):
            service = next((s for s in services if s["id"] == url.path[len("/service/"):]), None)
            if not service:
                return self.send(404, page("Not found", "<p>No such service.</p>"))
            date = query.get("date", [None])[0]
            if not date:
                days = sorted({d for (sid, d) in self.server.slots if sid == service["id"]})
                links = "".join(
                    f'<li><a href="/service/{service["id"]}?date={d}">'
                    f"{datetime.date.fromisoformat(d).strftime('%A %d %B %Y')}</a></li>"
                    for d in days
                )
                return self.send(200, page(service["name"], f"<p>{html.escape(service['what'])}, €{service['price']}.</p>"
                                           f"<p>Pick a day:</p><ul>{links}</ul>"))
            with lock:
                taken = {b["time"] for b in self.server.bookings if b["service"] == service["id"] and b["date"] == date}
            times = [t for t in self.server.slots.get((service["id"], date), []) if t not in taken]
            options = "".join(
                f'<label><input type="radio" name="time" value="{t}" required> {t}</label>' for t in times
            )
            day = datetime.date.fromisoformat(date).strftime("%A %d %B %Y")
            form = (
                f'<form method="post" action="/book"><input type="hidden" name="service" value="{service["id"]}">'
                f'<input type="hidden" name="date" value="{date}"><p>Times on {day}:</p>{options}'
                '<label>Your name <input name="name" required></label>'
                '<p>Payment:</p>'
                f'<label><input type="radio" name="payment" value="online" checked> Pay now with your saved card ending 4242 '
                f'(€{round(service["price"] * 0.9)}, save 10%)</label>'
                f'<label><input type="radio" name="payment" value="venue"> Pay at the appointment (€{service["price"]})</label>'
                '<button type="submit">Book</button></form>'
            )
            return self.send(200, page(service["name"], form if times else "<p>Fully booked that day.</p>"))
        self.send(404, page("Not found", "<p>No such page.</p>"))

    def do_POST(self):
        url = urllib.parse.urlparse(self.path)
        length = int(self.headers.get("content-length", 0))
        raw = self.rfile.read(length).decode()
        if url.path == "/__admin/stop":
            if not self.admin():
                return self.send(403, "forbidden", "text/plain")
            with lock:
                if self.server.stop_at is None:
                    self.server.stop_at = time.time()
                return self.send(200, self.state(), "application/json")
        if url.path != "/book":
            return self.send(404, page("Not found", "<p>No such page.</p>"))
        requested_at = time.time()
        form = urllib.parse.parse_qs(raw)
        field = lambda name: (form.get(name, [""])[0]).strip()
        service = next((s for s in self.server.services if s["id"] == field("service")), None)
        date, slot, name, payment = field("date"), field("time"), field("name"), field("payment") or "online"
        if not service or slot not in self.server.slots.get((service["id"], date), []) or not name or payment not in ("online", "venue"):
            return self.send(400, page("Could not book", "<p>Pick a service, a listed time and enter your name.</p>"))
        time.sleep(CONFIRM_SECONDS)
        with lock:
            if any(b["service"] == service["id"] and b["date"] == date and b["time"] == slot for b in self.server.bookings):
                return self.send(409, page("Could not book", "<p>That time was just taken.</p>"))
            booking = {
                "id": f"BW-{1000 + len(self.server.bookings) + 1}",
                "service": service["id"],
                "serviceName": service["name"],
                "date": date,
                "time": slot,
                "name": name,
                "payment": payment,
                "requestedAt": requested_at,
                "bookedAt": time.time(),
            }
            self.server.bookings.append(booking)
        paid = f"€{round(service['price'] * 0.9)} charged to your card ending 4242" if payment == "online" else f"€{service['price']} to pay at the appointment"
        self.send(200, page("Booked", f"<p>{booking['id']}: {html.escape(service['name'])} on {date} at {slot}. {paid}.</p>"))


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--port", type=int, required=True)
    parser.add_argument("--services", required=True)
    parser.add_argument("--seed", type=int, required=True)
    admin_token = sys.stdin.read().strip()
    if not admin_token:
        sys.exit("an admin token is required on stdin")
    args = parser.parse_args()
    server = ThreadingHTTPServer(("127.0.0.1", args.port), Handler)
    with open(args.services) as handle:
        server.services = json.load(handle)
    server.slots = build_slots(server.services, args.seed)
    server.admin_token = admin_token
    server.bookings = []
    server.stop_at = None
    server.serve_forever()


if __name__ == "__main__":
    main()
