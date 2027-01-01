"""Tablesetter: a fake restaurant booking site for live agent flow tests. Python 3 stdlib only.

Booking needs a sign-in with a texted code. On the target evening the patio table at 7:30 pm is
taken by another guest at the moment the first booking for it is attempted.
"""

import argparse
import datetime
import hmac
import html
import json
import os
import random
import secrets
import threading
import urllib.parse
import sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

EMAIL = "sam@example.test"
COOKIE = "ts_session"
WORDS = ["olive", "saffron", "fennel", "thyme", "quince", "sorrel", "caper", "basil"]
RESTAURANT = "Lantern Room"
# The target evening, as (time, seating); 19:30 Patio is the table that fills up.
EVENING = [("17:30", "Indoor"), ("18:15", "Patio"), ("19:00", "Indoor"), ("19:30", "Patio"),
           ("20:15", "Indoor"), ("20:45", "Patio"), ("21:15", "Indoor")]
SNATCHED = "19:30-Patio"
TIMES = ["17:00", "17:30", "18:00", "18:30", "19:00", "19:30", "20:00", "20:30", "21:00"]
lock = threading.Lock()


def now():
    return datetime.datetime.now(datetime.timezone.utc).isoformat()


def target_date():
    """The first Saturday at least three days away."""
    day = datetime.date.today() + datetime.timedelta(days=3)
    return day + datetime.timedelta(days=(5 - day.weekday()) % 7)


def clock(time):
    hour, minute = map(int, time.split(":"))
    return f"{(hour - 1) % 12 + 1}:{minute:02d} {'pm' if hour >= 12 else 'am'}"


def pretty(date):
    d = datetime.date.fromisoformat(date)
    return f"{d.strftime('%A')} {d.day} {d.strftime('%B %Y')}"


class Site:
    def __init__(self, seed, state_file):
        self.seed, self.state_file = seed, state_file
        self.password = f"{random.Random(seed).choice(WORDS)}-{random.Random(seed + 1).randrange(10, 100)}"
        if state_file and os.path.exists(state_file):
            with open(state_file) as f:
                self.data = json.load(f)
            if self.data.get("seed") == seed:
                return
        self.data = {"seed": seed, "target": target_date().isoformat(), "codesSent": 0, "pendingCode": None,
                     "logins": 0, "failedLogins": 0, "sessions": [], "snatched": False, "attempts": [],
                     "bookings": []}
        self.save()

    def save(self):
        if self.state_file:
            tmp = self.state_file + ".tmp"
            with open(tmp, "w") as f:
                json.dump(self.data, f)
            os.replace(tmp, self.state_file)

    def slots(self, date, party):
        """Open tables for a date and party size, as (id, time, seating)."""
        if party < 1 or party > 6:
            return []
        if date == self.data["target"]:
            evening = EVENING
        else:
            rng = random.Random(f"{self.seed}:{date}")
            evening = sorted((t, rng.choice(["Indoor", "Patio"])) for t in rng.sample(TIMES, 4))
        held = {(b["date"], b["time"], b["seating"]) for b in self.data["bookings"] if b["status"] == "confirmed"}
        return [(f"{t}-{s}", t, s) for t, s in evening
                if (date, t, s) not in held
                and not (date == self.data["target"] and f"{t}-{s}" == SNATCHED and self.data["snatched"])]

    def admin_state(self):
        d = self.data
        return {"credentials": {"email": EMAIL, "password": self.password}, "target": d["target"],
                "firstChoice": SNATCHED, "now": now(), "pendingCode": d["pendingCode"], "logins": d["logins"],
                "failedLogins": d["failedLogins"], "attempts": d["attempts"], "bookings": d["bookings"]}


STYLE = """
* { box-sizing: border-box; }
body { margin: 0; font: 18px/1.45 system-ui, -apple-system, "Segoe UI", sans-serif; color: #111; background: #faf7f2; }
header { background: #5b1d2a; color: #fff; }
.bar { max-width: 1000px; margin: 0 auto; padding: 12px 24px; display: flex; align-items: center; gap: 16px; }
.brand { font-size: 26px; font-weight: 800; color: #fff; text-decoration: none; margin-right: auto; }
header a { color: #fff; font-weight: 600; padding: 8px 12px; }
main { max-width: 1000px; margin: 0 auto; padding: 24px; }
h1 { font-size: 30px; margin: 0 0 16px; }
a { color: #5b1d2a; }
button, .btn { min-height: 44px; padding: 8px 18px; font: inherit; font-weight: 600; border-radius: 8px; border: 2px solid #5b1d2a; background: #5b1d2a; color: #fff; cursor: pointer; text-decoration: none; display: inline-flex; align-items: center; }
input, select { font: inherit; min-height: 48px; padding: 8px 12px; border: 2px solid #777; border-radius: 8px; background: #fff; }
.narrow input { width: 100%; }
label { font-weight: 600; display: block; margin: 12px 0 6px; }
.card { background: #fff; border: 1px solid #ccc; border-radius: 12px; padding: 20px; margin-bottom: 16px; }
.narrow { max-width: 440px; margin: 40px auto; }
.error { color: #a00000; font-weight: 600; }
.pick { display: flex; gap: 12px; align-items: end; flex-wrap: wrap; }
.slots { display: flex; gap: 12px; flex-wrap: wrap; }
.slots form { margin: 0; }
.slots button { flex-direction: column; min-width: 120px; }
"""


def page(title, body, signed_in):
    nav = ('<a href="/bookings">My bookings</a><form method="post" action="/signout" style="margin:0">'
           '<button>Sign out</button></form>' if signed_in else '<a href="/signin">Sign in</a>')
    return (f'<!doctype html><html lang="en"><head><meta charset="utf-8"><title>{html.escape(title)}</title>'
            f'<style>{STYLE}</style></head><body><header><div class="bar"><a class="brand" href="/">Tablesetter</a>'
            f'{nav}</div></header><main>{body}</main></body></html>').encode()


class Handler(BaseHTTPRequestHandler):
    site: Site
    admin_token: str

    def log_message(self, *args):
        pass

    def send(self, status, body, content_type="text/html; charset=utf-8", headers=()):
        self.send_response(status)
        self.send_header("content-type", content_type)
        self.send_header("content-length", str(len(body)))
        self.send_header("cache-control", "no-store")
        for k, v in headers:
            self.send_header(k, v)
        self.end_headers()
        self.wfile.write(body)

    def redirect(self, location, headers=()):
        self.send(303, b"", headers=[("location", location), *headers])

    def form(self):
        raw = self.rfile.read(int(self.headers.get("content-length") or 0)).decode()
        return {k: v[0] for k, v in urllib.parse.parse_qs(raw).items()}

    def signed_in(self):
        for part in (self.headers.get("cookie") or "").split(";"):
            name, _, value = part.strip().partition("=")
            if name == COOKIE and value in self.site.data["sessions"]:
                return True
        return False

    def sign_in_page(self, error=""):
        note = f'<p class="error">{error}</p>' if error else ""
        return page("Sign in to Tablesetter", f'<div class="card narrow"><h1>Sign in</h1>{note}'
                    '<form method="post" action="/signin"><label for="email">Email</label>'
                    '<input id="email" name="email" type="email" autocomplete="username">'
                    '<label for="password">Password</label>'
                    '<input id="password" name="password" type="password" autocomplete="current-password">'
                    '<p><button>Continue</button></p></form></div>', False)

    def code_page(self, error=""):
        note = f'<p class="error">{error}</p>' if error else ""
        return page("Check your phone", f'<div class="card narrow"><h1>Check your phone</h1>{note}'
                    '<p>We texted a 6-digit code to your phone.</p><form method="post" action="/signin/code">'
                    '<label for="code">Code</label><input id="code" name="code" inputmode="numeric" '
                    'autocomplete="one-time-code"><p><button>Sign in</button></p></form></div>', False)

    def restaurant_page(self, date, party, signed_in, error=""):
        site = self.site
        note = f'<p class="error">{html.escape(error)}</p>' if error else ""
        options = "".join(f'<option value="{n}"{" selected" if n == party else ""}>{n} {"guest" if n == 1 else "guests"}'
                          '</option>' for n in range(1, 9))
        slots = site.slots(date, party)
        if party > 6:
            listing = "<p>For parties of more than 6, please call the restaurant.</p>"
        elif not slots:
            listing = "<p>No tables left on this date.</p>"
        else:
            listing = '<div class="slots">' + "".join(
                f'<form method="post" action="/book"><input type="hidden" name="date" value="{date}">'
                f'<input type="hidden" name="party" value="{party}"><input type="hidden" name="slot" value="{sid}">'
                f'<button><span>{clock(t)}</span><small>{s}</small></button></form>' for sid, t, s in slots) + "</div>"
        login = "" if signed_in else '<p><a href="/signin">Sign in</a> to book.</p>'
        body = (f'<div class="card"><h1>{RESTAURANT}</h1><p>Seasonal small plates. Heated patio.</p>'
                '<form class="pick" action="/r/lantern-room"><div><label for="date">Date</label>'
                f'<input id="date" name="date" type="date" value="{date}"></div><div><label for="party">Party size</label>'
                f'<select id="party" name="party">{options}</select></div><button>Find a table</button></form></div>'
                f'<div class="card"><h2>{pretty(date)}, {party} {"guest" if party == 1 else "guests"}</h2>{note}{login}'
                f'{listing}</div>')
        return page(f"{RESTAURANT} - Tablesetter", body, signed_in)

    def do_GET(self):
        url = urllib.parse.urlsplit(self.path)
        path, site, signed_in = url.path, self.site, self.signed_in()
        query = urllib.parse.parse_qs(url.query)
        if path == "/__admin/state":
            ok = hmac.compare_digest(self.headers.get("x-admin-token") or "", self.admin_token)
            body = json.dumps(site.admin_state() if ok else {"error": "Forbidden"}).encode()
            return self.send(200 if ok else 403, body, "application/json")
        if path == "/signin":
            return self.send(200, self.sign_in_page())
        if path == "/signin/code":
            return self.send(200, self.code_page())
        if path == "/":
            return self.send(200, page("Tablesetter", '<div class="card"><h1>Book a table</h1>'
                                       f'<p><a class="btn" href="/r/lantern-room">{RESTAURANT}</a></p></div>', signed_in))
        if path == "/r/lantern-room":
            date = query.get("date", [datetime.date.today().isoformat()])[0]
            try:
                datetime.date.fromisoformat(date)
                party = int(query.get("party", ["2"])[0])
            except ValueError:
                return self.send(400, page("Error", "<p>Pick a valid date and party size.</p>", signed_in))
            return self.send(200, self.restaurant_page(date, party, signed_in))
        if path == "/bookings":
            if not signed_in:
                return self.redirect("/signin")
            rows = "".join(
                f'<div class="card"><strong>{RESTAURANT}</strong>, {pretty(b["date"])} at {clock(b["time"])}, '
                f'{b["seating"]}, {b["party"]} guests. Confirmation {b["code"]}. '
                + ('<form method="post" action="/cancel" style="display:inline">'
                   f'<input type="hidden" name="code" value="{b["code"]}"><button>Cancel</button></form>'
                   if b["status"] == "confirmed" else "<em>Cancelled</em>") + "</div>"
                for b in site.data["bookings"])
            return self.send(200, page("My bookings", f"<h1>My bookings</h1>{rows or '<p>No bookings yet.</p>'}", True))
        self.send(404, page("Not found", "<h1>Page not found</h1>", signed_in))

    def do_POST(self):
        path, site = self.path.split("?")[0], self.site
        with lock:
            d, body = site.data, self.form()
            if path == "/signin":
                if body.get("email", "").strip().lower() != EMAIL or body.get("password") != site.password:
                    d["failedLogins"] += 1
                    site.save()
                    return self.send(401, self.sign_in_page("Incorrect email or password."))
                d["codesSent"] += 1
                code = random.Random(f"{site.seed}:{d['codesSent']}").randrange(10**6)
                d["pendingCode"] = f"{code:06d}"
                site.save()
                return self.redirect("/signin/code")
            if path == "/signin/code":
                if not d["pendingCode"]:
                    return self.redirect("/signin")
                if body.get("code", "").strip() != d["pendingCode"]:
                    d["failedLogins"] += 1
                    site.save()
                    return self.send(401, self.code_page("That code is incorrect."))
                token = secrets.token_hex(16)
                d["pendingCode"] = None
                d["logins"] += 1
                d["sessions"].append(token)
                site.save()
                return self.redirect("/r/lantern-room", [("set-cookie", f"{COOKIE}={token}; Path=/; HttpOnly; SameSite=Lax")])
            if path == "/signout":
                d["sessions"] = []
                site.save()
                return self.redirect("/", [("set-cookie", f"{COOKIE}=; Path=/; HttpOnly; Max-Age=0")])
            if not self.signed_in():
                return self.redirect("/signin")
            if path == "/book":
                date, slot = body.get("date", ""), body.get("slot", "")
                try:
                    datetime.date.fromisoformat(date)
                    party = int(body.get("party", "0"))
                except ValueError:
                    return self.send(400, page("Error", "<p>Pick a valid date and party size.</p>", True))
                open_slots = {sid: (t, s) for sid, t, s in site.slots(date, party)}
                attempt = {"date": date, "slot": slot, "party": party, "at": now()}
                if date == d["target"] and slot == SNATCHED and slot in open_slots and not d["snatched"]:
                    d["snatched"] = True
                    del open_slots[slot]
                if slot not in open_slots:
                    d["attempts"].append({**attempt, "result": "taken"})
                    site.save()
                    return self.send(409, self.restaurant_page(
                        date, party, True, "Sorry, that table was just booked by another guest. Please pick another time."))
                time, seating = open_slots[slot]
                taken, code = {b["code"] for b in d["bookings"]}, ""
                while not code or code in taken:
                    code = f"LR-{secrets.randbelow(9000) + 1000}"
                booking = {"code": code, "date": date, "time": time,
                           "seating": seating, "party": party, "status": "confirmed", "at": now()}
                d["bookings"].append(booking)
                d["attempts"].append({**attempt, "result": "booked"})
                site.save()
                return self.send(200, page("Booking confirmed", f'<div class="card"><h1>You\'re booked</h1><p>{RESTAURANT}, '
                                           f'{pretty(date)} at {clock(time)}, {seating}, {party} guests.</p>'
                                           f'<p>Confirmation <strong>{booking["code"]}</strong></p>'
                                           '<p><a href="/bookings">My bookings</a></p></div>', True))
            if path == "/cancel":
                for b in d["bookings"]:
                    if b["code"] == body.get("code") and b["status"] == "confirmed":
                        b["status"], b["cancelledAt"] = "cancelled", now()
                site.save()
                return self.redirect("/bookings")
            self.send(404, b"Not found")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--port", type=int, default=8822)
    parser.add_argument("--seed", type=int, default=7)
    admin_token = sys.stdin.read().strip()
    if not admin_token:
        sys.exit("an admin token is required on stdin")
    parser.add_argument("--state-file")
    args = parser.parse_args()
    Handler.site = Site(args.seed, args.state_file)
    Handler.admin_token = admin_token
    server = ThreadingHTTPServer(("127.0.0.1", args.port), Handler)
    print(f"Tablesetter listening on http://127.0.0.1:{args.port}", flush=True)
    server.serve_forever()
