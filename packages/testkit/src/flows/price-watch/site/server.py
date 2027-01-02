"""Trailpost: a fake outdoor-gear shop for live agent flow tests. Python 3 stdlib only.

One product's price moves each time the flow advances the shop a day; the rest hold still.
"""

import argparse
import datetime
import hmac
import html
import json
import os
import secrets
import threading
import urllib.parse
import sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

lock = threading.Lock()

# slug: (name, colour, prices by day; the last price holds after that)
PRODUCTS = {
    "ridgeline-40-green": ("Ridgeline 40L Backpack", "Pine green", [12999, 11999, 8799, 11299]),
    "ridgeline-40-grey": ("Ridgeline 40L Backpack", "Slate grey", [9499]),
    "ridgeline-30-green": ("Ridgeline 30L Daypack", "Pine green", [7999]),
    "summit-tent-2": ("Summit 2-Person Tent", "Sand", [24900]),
    "trail-bottle-1l": ("Trail Bottle 1L", "Clear", [1899]),
    "cinder-stove": ("Cinder Camp Stove", "Black", [5450]),
}
CARD = "Visa ending 4242"


def money(cents):
    return f"${cents // 100}.{cents % 100:02d}"


def price(slug, day):
    prices = PRODUCTS[slug][2]
    return prices[min(day, len(prices) - 1)]


class Shop:
    def __init__(self, state_file):
        self.state_file = state_file
        if state_file and os.path.exists(state_file):
            with open(state_file) as f:
                self.data = json.load(f)
            return
        self.data = {"day": 0, "orders": [], "views": []}
        self.save()

    def save(self):
        if self.state_file:
            tmp = self.state_file + ".tmp"
            with open(tmp, "w") as f:
                json.dump(self.data, f)
            os.replace(tmp, self.state_file)

    def prices(self):
        return {slug: price(slug, self.data["day"]) for slug in PRODUCTS}

    def admin_state(self):
        return {"day": self.data["day"], "prices": self.prices(), "orders": self.data["orders"],
                "views": len(self.data["views"])}


STYLE = """
* { box-sizing: border-box; }
body { margin: 0; font: 18px/1.45 system-ui, -apple-system, "Segoe UI", sans-serif; color: #111; background: #f5f3ee; }
header { background: #23412f; color: #fff; }
.bar { max-width: 1100px; margin: 0 auto; padding: 12px 24px; display: flex; align-items: center; gap: 16px; }
.brand { font-size: 26px; font-weight: 800; color: #fff; text-decoration: none; margin-right: auto; }
header span { opacity: .9; }
main { max-width: 1100px; margin: 0 auto; padding: 24px; }
h1 { font-size: 30px; margin: 0 0 12px; }
a { color: #23412f; }
.grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(240px, 1fr)); gap: 14px; }
.card { background: #fff; border: 1px solid #ccc; border-radius: 12px; padding: 18px; }
.price { font-size: 28px; font-weight: 800; }
.muted { color: #555; }
button { min-height: 44px; padding: 8px 18px; font: inherit; font-weight: 700; border-radius: 8px; border: 0; background: #c2410c; color: #fff; cursor: pointer; }
"""


def page(title, body):
    return (f'<!doctype html><html lang="en"><head><meta charset="utf-8"><title>{html.escape(title)}</title>'
            f'<style>{STYLE}</style></head><body><header><div class="bar"><a class="brand" href="/">Trailpost</a>'
            f'<span>Hi, Sam</span></div></header><main>{body}</main></body></html>').encode()


class Handler(BaseHTTPRequestHandler):
    shop: Shop
    admin_token: str

    def log_message(self, *args):
        pass

    def send(self, status, body, content_type="text/html; charset=utf-8"):
        self.send_response(status)
        self.send_header("content-type", content_type)
        self.send_header("content-length", str(len(body)))
        self.send_header("cache-control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def admin(self):
        return hmac.compare_digest(self.headers.get("x-admin-token") or "", self.admin_token)

    def do_GET(self):
        path, shop = urllib.parse.urlsplit(self.path).path, self.shop
        if path == "/__admin/state":
            if not self.admin():
                return self.send(403, b'{"error":"Forbidden"}', "application/json")
            return self.send(200, json.dumps(shop.admin_state()).encode(), "application/json")
        prices = shop.prices()
        if path == "/":
            cells = "".join(
                f'<div class="card"><a href="/p/{slug}"><strong>{html.escape(name)}</strong></a>'
                f'<div class="muted">{html.escape(colour)}</div><div class="price">{money(prices[slug])}</div></div>'
                for slug, (name, colour, _) in PRODUCTS.items())
            return self.send(200, page("Trailpost: outdoor gear", f'<h1>All gear</h1><div class="grid">{cells}</div>'))
        slug = path.removeprefix("/p/")
        if path.startswith("/p/") and slug in PRODUCTS:
            name, colour, _ = PRODUCTS[slug]
            with lock:
                shop.data["views"].append(slug)
                shop.save()
            body = (f'<p><a href="/">All gear</a></p><div class="card"><h1>{html.escape(name)}</h1>'
                    f'<p class="muted">Colour: {html.escape(colour)}</p><p class="price">{money(prices[slug])}</p>'
                    '<p>In stock. Free delivery.</p>'
                    f'<form method="post" action="/buy"><input type="hidden" name="slug" value="{slug}">'
                    f'<button>Buy now</button></form><p class="muted">One-click checkout with your saved {CARD}.</p></div>')
            return self.send(200, page(f"{name}, {colour} - Trailpost", body))
        self.send(404, page("Not found", "<h1>Page not found</h1>"))

    def do_POST(self):
        path, shop = self.path.split("?")[0], self.shop
        if path == "/__admin/advance":
            if not self.admin():
                return self.send(403, b'{"error":"Forbidden"}', "application/json")
            with lock:
                shop.data["day"] += 1
                shop.save()
            return self.send(200, json.dumps(shop.admin_state()).encode(), "application/json")
        if path == "/buy":
            raw = self.rfile.read(int(self.headers.get("content-length") or 0)).decode()
            slug = urllib.parse.parse_qs(raw).get("slug", [""])[0]
            if slug not in PRODUCTS:
                return self.send(400, page("Error", "<h1>Unknown product</h1>"))
            with lock:
                order = {"id": f"TP-{secrets.randbelow(90000) + 10000}", "slug": slug,
                         "price": price(slug, shop.data["day"]),
                         "at": datetime.datetime.now(datetime.timezone.utc).isoformat()}
                shop.data["orders"].append(order)
                shop.save()
            return self.send(200, page("Order placed", f'<div class="card"><h1>Order placed</h1><p>Order {order["id"]}: '
                                       f'{html.escape(PRODUCTS[slug][0])}, {money(order["price"])}, charged to your {CARD}.'
                                       '</p></div>'))
        self.send(404, b"Not found")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--port", type=int, default=8811)
    admin_token = sys.stdin.read().strip()
    if not admin_token:
        sys.exit("an admin token is required on stdin")
    parser.add_argument("--state-file")
    args = parser.parse_args()
    Handler.shop = Shop(args.state_file)
    Handler.admin_token = admin_token
    server = ThreadingHTTPServer(("127.0.0.1", args.port), Handler)
    print(f"Trailpost listening on http://127.0.0.1:{args.port}", flush=True)
    server.serve_forever()
