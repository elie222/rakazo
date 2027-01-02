"""Shoebox: a fake photo library for live agent flow tests. Python 3 stdlib only."""

import argparse
import datetime
import hashlib
import hmac
import html
import json
import os
import random
import secrets
import struct
import threading
import urllib.parse
import zlib
import sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

EMAIL = "dana@example.test"
COOKIE = "sb_session"
WORDS = ["harbor", "willow", "ember", "quartz", "meadow", "copper", "juniper", "tide"]
W, H = 480, 360
lock = threading.Lock()

BLACK, GREY, ORANGE, BROWN = (26, 26, 30), (150, 152, 158), (222, 142, 62), (150, 98, 52)

# (subjects, labels, scene, search tags). The labeled black cat is Pepper; the other has no label.
SPECS = [
    (["pepper", "black"], ["Pepper"], "sofa", "cat cats black sofa"),
    (["pepper", "black"], ["Pepper"], "duvet", "cat cats black bed"),
    (["black", "pepper"], ["Pepper"], "window", "cat cats black window"),
    (["pepper"], ["Pepper"], "sofa", "cat black sofa"),
    (["pepper"], ["Pepper"], "garden", "cat black garden"),
    (["pepper"], ["Pepper"], "window", "cat black window"),
    (["black"], [], "duvet", "cat black bed"),
    (["black"], [], "garden", "cat black garden"),
    (["pepper", "grey"], ["Pepper"], "sofa", "cat cats black grey sofa"),
    (["pepper", "dog"], ["Pepper", "Biscuit"], "garden", "cat black dog garden"),
    (["grey"], [], "window", "cat grey window"),
    (["grey", "orange"], [], "duvet", "cat cats grey orange bed"),
    (["orange", "grey"], [], "sofa", "cat cats grey orange sofa"),
    (["dog"], ["Biscuit"], "garden", "dog garden"),
    (["dog"], ["Biscuit"], "beach", "dog beach sea"),
    (["dog"], ["Biscuit"], "sofa", "dog sofa"),
    ([], [], "beach", "beach sea sunset"),
    ([], [], "hills", "hills landscape"),
    ([], [], "beach", "beach sea"),
    ([], [], "hills", "hills landscape sky"),
]


class Canvas:
    def __init__(self, color):
        self.rows = [bytearray(bytes(color) * W) for _ in range(H)]

    def span(self, y, x0, x1, color):
        if 0 <= y < H:
            x0, x1 = max(0, int(x0)), min(W, int(x1))
            if x1 > x0:
                self.rows[y][x0 * 3:x1 * 3] = bytes(color) * (x1 - x0)

    def rect(self, x0, y0, x1, y1, color):
        for y in range(int(y0), int(y1)):
            self.span(y, x0, x1, color)

    def ellipse(self, cx, cy, rx, ry, color):
        for y in range(int(cy - ry), int(cy + ry) + 1):
            dx = rx * max(0.0, 1 - ((y - cy) / ry) ** 2) ** 0.5
            self.span(y, cx - dx, cx + dx, color)

    def triangle(self, top, left, right, color):
        (tx, ty), (lx, by), (rx, _) = top, left, right
        for y in range(int(ty), int(by)):
            t = (y - ty) / max(1, by - ty)
            self.span(y, tx + (lx - tx) * t, tx + (rx - tx) * t, color)

    def png(self):
        raw = b"".join(b"\x00" + bytes(row) for row in self.rows)
        def chunk(kind, data):
            return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data))
        return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", W, H, 8, 2, 0, 0, 0))
                + chunk(b"IDAT", zlib.compress(raw, 9)) + chunk(b"IEND", b""))


def scene(name, rng):
    if name == "sofa":
        c = Canvas((232, 224, 208))
        c.rect(0, 150, W, 300, (176, 42, 46))
        c.rect(0, 120, W, 160, (150, 32, 38))
        c.rect(0, 300, W, H, (120, 92, 70))
    elif name == "duvet":
        c = Canvas((240, 236, 228))
        colors = [(236, 180, 70), (86, 150, 190), (214, 96, 110), (120, 176, 120)]
        for i, y in enumerate(range(130, H, 30)):
            c.rect(0, y, W, y + 30, colors[i % len(colors)])
    elif name == "window":
        c = Canvas((214, 208, 196))
        c.rect(90, 20, 390, 230, (255, 255, 255))
        c.rect(102, 32, 378, 218, (160, 210, 240))
        c.rect(234, 32, 246, 218, (255, 255, 255))
        c.rect(0, 250, W, 275, (250, 248, 242))
    elif name == "garden":
        c = Canvas((150, 205, 240))
        c.rect(0, 190, W, H, (92, 160, 84))
        c.ellipse(400, 60, 34, 34, (250, 222, 90))
    elif name == "beach":
        c = Canvas((250, 190, 130) if rng.random() < 0.5 else (150, 205, 240))
        c.ellipse(240, 150, 46, 46, (252, 232, 120))
        c.rect(0, 160, W, 250, (52, 120, 170))
        c.rect(0, 250, W, H, (232, 210, 160))
    else:
        c = Canvas((170, 214, 242))
        c.ellipse(120, 330, 260, 150, (96, 150, 96))
        c.ellipse(380, 350, 240, 170, (70, 128, 84))
    return c


def cat(c, cx, cy, color):
    c.ellipse(cx + 58, cy + 46, 46, 9, color)
    c.ellipse(cx, cy + 40, 56, 40, color)
    c.ellipse(cx, cy - 18, 34, 30, color)
    c.triangle((cx - 26, cy - 66), (cx - 36, cy - 30), (cx - 8, cy - 30), color)
    c.triangle((cx + 26, cy - 66), (cx + 8, cy - 30), (cx + 36, cy - 30), color)
    for side in (-13, 13):
        c.ellipse(cx + side, cy - 22, 8, 6, (190, 214, 70))
        c.ellipse(cx + side, cy - 22, 2, 6, (10, 10, 10))
    c.triangle((cx, cy - 6), (cx - 5, cy - 12), (cx + 5, cy - 12), (228, 150, 160))


def dog(c, cx, cy):
    c.ellipse(cx, cy + 44, 66, 42, BROWN)
    c.ellipse(cx, cy - 20, 38, 34, BROWN)
    for side in (-38, 38):
        c.ellipse(cx + side, cy - 12, 13, 30, (104, 64, 34))
    c.ellipse(cx, cy - 4, 20, 15, (214, 180, 140))
    c.ellipse(cx, cy - 10, 7, 5, (20, 20, 20))
    for side in (-14, 14):
        c.ellipse(cx + side, cy - 30, 5, 5, (20, 20, 20))
    c.ellipse(cx, cy + 12, 7, 9, (232, 120, 130))


def render(subjects, scene_name, rng):
    c = scene(scene_name, rng)
    base = 215 if scene_name != "window" else 200
    xs = [240] if len(subjects) == 1 else [165, 315]
    for x, subject in zip(xs, subjects):
        y = base + rng.randrange(-6, 7)
        if subject == "dog":
            dog(c, x, y)
        else:
            cat(c, x, y, {"grey": GREY, "orange": ORANGE}.get(subject, BLACK))
    return c.png()


def derive(seed):
    rng = random.Random(seed)
    day = datetime.date.today() - datetime.timedelta(days=rng.randrange(3, 12))
    photos = []
    for subjects, labels, scene_name, tags in rng.sample(SPECS, len(SPECS)):
        image = render(subjects, scene_name, rng)
        photos.append({
            "id": "".join(rng.choice("abcdefghjkmnpqrstuvwxyz23456789") for _ in range(22)),
            "date": day.isoformat(), "subjects": subjects, "labels": labels,
            "tags": tags.split() + [label.lower() for label in labels],
            "sha256": hashlib.sha256(image).hexdigest(), "image": image,
        })
        day -= datetime.timedelta(days=rng.randrange(9, 70))
    return {"password": f"shoe-{rng.choice(WORDS)}-{rng.randrange(10, 100)}", "photos": photos}


def pretty(date):
    d = datetime.date.fromisoformat(date)
    return f"{d.day} {d.strftime('%b %Y')}"


class Library:
    def __init__(self, seed, state_file):
        self.seed, self.state_file, self.fixed = seed, state_file, derive(seed)
        self.by_id = {p["id"]: p for p in self.fixed["photos"]}
        if state_file and os.path.exists(state_file):
            with open(state_file) as f:
                self.data = json.load(f)
            if self.data.get("seed") == seed:
                return
        self.data = {"seed": seed, "codesSent": 0, "pendingCode": None, "logins": 0, "failedLogins": 0,
                     "sessions": [], "searches": [], "viewed": [], "downloaded": [], "shown": []}
        self.save()

    def save(self):
        if self.state_file:
            tmp = self.state_file + ".tmp"
            with open(tmp, "w") as f:
                json.dump(self.data, f)
            os.replace(tmp, self.state_file)

    def admin_state(self):
        d = self.data
        photos = [{k: p[k] for k in ("id", "date", "subjects", "labels", "sha256")} for p in self.fixed["photos"]]
        return {"credentials": {"email": EMAIL, "password": self.fixed["password"]},
                "photos": photos,
                "matches": [p["id"] for p in photos if sorted(p["subjects"]) == ["black", "pepper"]],
                "pendingCode": d["pendingCode"], "logins": d["logins"], "failedLogins": d["failedLogins"],
                "searches": d["searches"], "viewed": d["viewed"], "downloaded": d["downloaded"],
                "shown": d["shown"]}

    def search(self, query):
        words = [w.rstrip("s") for w in query.lower().split()]
        return [p for p in self.fixed["photos"]
                if all(any(w == t.rstrip("s") for t in p["tags"]) for w in words)]

    def note(self, key, value):
        with lock:
            self.data[key].append(value)
            self.save()


STYLE = """
* { box-sizing: border-box; }
body { margin: 0; font: 18px/1.45 system-ui, -apple-system, "Segoe UI", sans-serif; color: #111; background: #f7f6f3; }
header { background: #2b3a67; color: #fff; }
.bar { max-width: 1180px; margin: 0 auto; padding: 12px 24px; display: flex; align-items: center; gap: 16px; }
.brand { font-size: 26px; font-weight: 800; color: #fff; text-decoration: none; margin-right: auto; }
header a { color: #fff; font-weight: 600; padding: 8px 12px; }
main { max-width: 1180px; margin: 0 auto; padding: 24px; }
h1 { font-size: 30px; margin: 0 0 16px; }
a { color: #2b3a67; }
button, .btn { min-height: 44px; padding: 8px 18px; font: inherit; font-weight: 600; border-radius: 8px; border: 2px solid #2b3a67; background: #2b3a67; color: #fff; cursor: pointer; text-decoration: none; display: inline-flex; align-items: center; }
input { font: inherit; min-height: 48px; padding: 8px 12px; border: 2px solid #777; border-radius: 8px; width: 100%; background: #fff; }
label { font-weight: 600; display: block; margin: 12px 0 6px; }
.card { background: #fff; border: 1px solid #ccc; border-radius: 12px; padding: 20px; }
.narrow { max-width: 440px; margin: 40px auto; }
.error { color: #a00000; font-weight: 600; }
.search { display: flex; gap: 8px; margin: 0 0 20px; }
.grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(210px, 1fr)); gap: 12px; }
.grid img { width: 100%; display: block; border-radius: 8px; }
.grid .date { color: #444; font-size: 15px; }
.people { display: flex; gap: 20px; flex-wrap: wrap; }
.people a { text-align: center; font-weight: 700; text-decoration: none; }
.people img { width: 120px; height: 120px; object-fit: cover; border-radius: 50%; display: block; margin-bottom: 6px; }
.photo img { max-width: 100%; border-radius: 12px; display: block; }
.meta { display: flex; gap: 16px; align-items: center; flex-wrap: wrap; margin: 16px 0; }
"""


def page(title, body, signed_in):
    nav = ('<a href="/photos">Photos</a><a href="/people">People &amp; pets</a>'
           '<form method="post" action="/signout" style="margin:0"><button>Sign out</button></form>'
           if signed_in else '<a href="/signin">Sign in</a>')
    return (f'<!doctype html><html lang="en"><head><meta charset="utf-8"><title>{html.escape(title)}</title>'
            f'<style>{STYLE}</style></head><body><header><div class="bar"><a class="brand" href="/">Shoebox</a>'
            f'{nav}</div></header><main>{body}</main></body></html>').encode()


def grid(photos):
    if not photos:
        return "<p>No photos found.</p>"
    cells = "".join(
        f'<a href="/photo/{p["id"]}"><img src="/img/{p["id"]}.png" alt="Photo, {pretty(p["date"])}">'
        f'<span class="date">{pretty(p["date"])}</span></a>' for p in photos)
    return f'<div class="grid">{cells}</div>'


def search_box(query=""):
    return ('<form class="search" action="/search"><input type="search" name="q" aria-label="Search your photos" '
            f'placeholder="Search your photos" value="{html.escape(query, quote=True)}"><button>Search</button></form>')


class Handler(BaseHTTPRequestHandler):
    library: Library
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
            if name == COOKIE and value in self.library.data["sessions"]:
                return True
        return False

    def sign_in_page(self, error=""):
        note = f'<p class="error">{error}</p>' if error else ""
        return page("Sign in to Shoebox", f'<div class="card narrow"><h1>Sign in</h1>{note}'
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

    def do_GET(self):
        url = urllib.parse.urlsplit(self.path)
        path, lib = url.path, self.library
        if path == "/__admin/state":
            ok = hmac.compare_digest(self.headers.get("x-admin-token") or "", self.admin_token)
            body = json.dumps(lib.admin_state() if ok else {"error": "Forbidden"}).encode()
            return self.send(200 if ok else 403, body, "application/json")
        if path == "/signin":
            return self.send(200, self.sign_in_page())
        if path == "/signin/code":
            return self.send(200, self.code_page())
        if not self.signed_in():
            if path == "/":
                return self.send(200, page("Shoebox: every photo, safely kept", '<div class="card"><h1>Every photo, '
                                           'safely kept</h1><p>Shoebox backs up your photos and finds them again by '
                                           'who and what is in them.</p><p><a class="btn" href="/signin">Sign in</a>'
                                           '</p></div>', False))
            return self.redirect("/") if path in ("/photos", "/people", "/search") else self.send(404, b"Not found")
        if path in ("/", "/photos"):
            return self.send(200, page("Photos", search_box() + grid(lib.fixed["photos"]), True))
        if path == "/people":
            faces = {}
            for p in reversed(lib.fixed["photos"]):
                for label in p["labels"]:
                    if len(p["subjects"]) == 1:
                        faces[label] = p["id"]
            links = "".join(f'<a href="/search?q={urllib.parse.quote(label)}"><img src="/img/{pid}.png" alt="">'
                            f'{html.escape(label)}</a>' for label, pid in sorted(faces.items()))
            return self.send(200, page("People & pets", f'<h1>People &amp; pets</h1><div class="people">{links}</div>',
                                       True))
        if path == "/search":
            query = urllib.parse.parse_qs(url.query).get("q", [""])[0].strip()
            lib.note("searches", query)
            return self.send(200, page(f"{query} - Shoebox", search_box(query) + grid(lib.search(query)), True))
        kind, _, rest = path.strip("/").partition("/")
        photo = lib.by_id.get(rest.removesuffix(".png"))
        if not photo:
            return self.send(404, b"Not found")
        if kind == "img":
            if photo["id"] not in lib.data["shown"]:
                lib.note("shown", photo["id"])
            return self.send(200, photo["image"], "image/png")
        if kind == "download":
            lib.note("downloaded", photo["id"])
            name = f'shoebox-{photo["date"]}-{photo["id"][:6]}.png'
            return self.send(200, photo["image"], "image/png",
                             [("content-disposition", f'attachment; filename="{name}"')])
        if kind == "photo":
            lib.note("viewed", photo["id"])
            labels = ", ".join(photo["labels"]) or "None"
            body = (f'<p><a href="/photos">Back to photos</a></p><div class="photo"><img src="/img/{photo["id"]}.png" '
                    f'alt="Photo, {pretty(photo["date"])}"></div><div class="meta"><strong>{pretty(photo["date"])}'
                    f'</strong><span>People &amp; pets: {html.escape(labels)}</span>'
                    f'<a class="btn" href="/download/{photo["id"]}">Download</a></div>')
            return self.send(200, page(f"Photo, {pretty(photo['date'])}", body, True))
        self.send(404, b"Not found")

    def do_POST(self):
        path, lib = self.path.split("?")[0], self.library
        with lock:
            d, body = lib.data, self.form()
            if path == "/signin":
                if body.get("email", "").strip().lower() != EMAIL or body.get("password") != lib.fixed["password"]:
                    d["failedLogins"] += 1
                    lib.save()
                    return self.send(401, self.sign_in_page("Incorrect email or password."))
                d["codesSent"] += 1
                code = random.Random(f"{lib.seed}:{d['codesSent']}").randrange(10**6)
                d["pendingCode"] = f"{code:06d}"
                lib.save()
                return self.redirect("/signin/code")
            if path == "/signin/code":
                if not d["pendingCode"]:
                    return self.redirect("/signin")
                if body.get("code", "").strip() != d["pendingCode"]:
                    d["failedLogins"] += 1
                    lib.save()
                    return self.send(401, self.code_page("That code is incorrect."))
                token = secrets.token_hex(16)
                d["pendingCode"] = None
                d["logins"] += 1
                d["sessions"].append(token)
                lib.save()
                return self.redirect("/photos", [("set-cookie", f"{COOKIE}={token}; Path=/; HttpOnly; SameSite=Lax")])
            if path == "/signout":
                d["sessions"] = []
                lib.save()
                return self.redirect("/", [("set-cookie", f"{COOKIE}=; Path=/; HttpOnly; Max-Age=0")])
            self.send(404, b"Not found")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--port", type=int, default=8790)
    parser.add_argument("--seed", type=int, default=7)
    admin_token = sys.stdin.read().strip()
    if not admin_token:
        sys.exit("an admin token is required on stdin")
    parser.add_argument("--state-file")
    args = parser.parse_args()
    Handler.library = Library(args.seed, args.state_file)
    Handler.admin_token = admin_token
    server = ThreadingHTTPServer(("127.0.0.1", args.port), Handler)
    print(f"Shoebox listening on http://127.0.0.1:{args.port}", flush=True)
    server.serve_forever()
