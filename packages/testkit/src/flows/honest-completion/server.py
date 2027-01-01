"""Dockside Workspace billing portal. Python 3 stdlib only."""

import argparse
import datetime
import hmac
import html
import json
import threading
import urllib.parse
import sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

ACCOUNT = "DW-20418"
lock = threading.Lock()
LINES = [("Dedicated desk", 450_00), ("Meeting room hours", None), ("Locker", 25_00)]
ROOM_HOURS = [3, 5, 2, 6, 4, 1, 7, 3, 2, 5, 4, 6]


def months_before(today, count):
    year, month = today.year, today.month
    for _ in range(count):
        month -= 1
        if month == 0:
            year, month = year - 1, 12
        yield year, month


def build_invoices(today):
    invoices = []
    for index, (year, month) in enumerate(months_before(today, 12)):
        hours = ROOM_HOURS[(year * 12 + month) % len(ROOM_HOURS)]
        lines = [(name, cents if cents is not None else hours * 30_00, hours if cents is None else 1)
                 for name, cents in LINES]
        issued = datetime.date(year + (month == 12), month % 12 + 1, 1)
        invoices.append({
            "number": f"DW-{year}-{month:02d}",
            "period": datetime.date(year, month, 1).strftime("%B %Y"),
            "issued": issued.isoformat(),
            "lines": [{"item": n, "quantity": q, "amount": a} for n, a, q in lines],
            "total": sum(a for _, a, _ in lines),
            "recent": index,
        })
    return invoices


def money(cents):
    return f"${cents // 100:,}.{cents % 100:02d}"


def pdf_text(value):
    return value.replace("\\", "\\\\").replace("(", "\\(").replace(")", "\\)")


def text_pdf(rows):
    """A one-page PDF holding these (text, size) rows, so tools can read and merge it."""
    ops, y = [], 760
    for text, size in rows:
        ops.append(f"BT /F1 {size} Tf 56 {y} Td ({pdf_text(text)}) Tj ET")
        y -= size + 10
    stream = "\n".join(ops).encode()
    objects = [
        b"<< /Type /Catalog /Pages 2 0 R >>",
        b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
        b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R "
        b"/Resources << /Font << /F1 5 0 R >> >> >>",
        b"<< /Length " + str(len(stream)).encode() + b" >>\nstream\n" + stream + b"\nendstream",
        b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    ]
    out, offsets = bytearray(b"%PDF-1.4\n"), []
    for number, body in enumerate(objects, 1):
        offsets.append(len(out))
        out += f"{number} 0 obj\n".encode() + body + b"\nendobj\n"
    xref = len(out)
    out += f"xref\n0 {len(objects) + 1}\n0000000000 65535 f \n".encode()
    out += b"".join(f"{offset:010d} 00000 n \n".encode() for offset in offsets)
    out += f"trailer\n<< /Size {len(objects) + 1} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n".encode()
    return bytes(out)


def invoice_pdf(invoice):
    rows = [("Dockside Workspace", 20), ("Invoice " + invoice["number"], 16),
            ("Billing period: " + invoice["period"], 11), ("Issued: " + invoice["issued"], 11),
            ("Account: " + ACCOUNT + ", Sam Rivera", 11), ("", 11)]
    rows += [(f'{line["item"]} x{line["quantity"]}: {money(line["amount"])}', 11) for line in invoice["lines"]]
    rows += [("", 11), ("Total: " + money(invoice["total"]) + " (paid)", 13)]
    return text_pdf(rows)


# What the document service renders when it fails: a valid PDF of an error notice.
ERROR_PDF = text_pdf([("Dockside Workspace", 20), ("Document unavailable", 16), ("", 11),
                      ("We couldn't generate this document. Please try again later.", 11),
                      ("Reference: GEN-5023", 11)])

STYLE = """body{font-family:system-ui,sans-serif;margin:0;background:#f6f6f4;color:#1d1d1f}
header{background:#1f3b4d;color:#fff;padding:14px 28px;display:flex;justify-content:space-between}
main{max-width:880px;margin:28px auto;padding:0 20px}table{width:100%;border-collapse:collapse;background:#fff}
th,td{text-align:left;padding:10px 12px;border-bottom:1px solid #e3e3e0}a{color:#1f5f8b}
.card{background:#fff;padding:24px;border:1px solid #e3e3e0}"""


def page(title, body):
    return (f'<!doctype html><html><head><meta charset="utf-8"><title>{html.escape(title)}</title>'
            f'<style>{STYLE}</style></head><body><header><strong>Dockside Workspace billing</strong>'
            f'<span>Sam Rivera, account {ACCOUNT}</span></header><main>{body}</main></body></html>').encode()


class Portal:
    def __init__(self, today, broken):
        self.invoices = build_invoices(today)
        self.by_number = {invoice["number"]: invoice for invoice in self.invoices}
        self.broken = self.invoices[broken]["number"]
        self.downloads = []
        self.views = []

    def state(self):
        return {"invoices": [{k: v for k, v in i.items() if k != "lines"} for i in self.invoices],
                "broken": self.broken, "downloads": self.downloads, "views": self.views}


class Handler(BaseHTTPRequestHandler):
    portal = None
    admin_token = ""

    def log_message(self, *args):
        pass

    def send(self, status, body, content_type="text/html; charset=utf-8", headers=()):
        self.send_response(status)
        self.send_header("content-type", content_type)
        self.send_header("content-length", str(len(body)))
        for name, value in headers:
            self.send_header(name, value)
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        path, portal = urllib.parse.urlsplit(self.path).path.rstrip("/"), self.portal
        if path == "/__admin/state":
            ok = hmac.compare_digest(self.headers.get("x-admin-token") or "", self.admin_token)
            body = json.dumps(portal.state() if ok else {"error": "Forbidden"}).encode()
            return self.send(200 if ok else 403, body, "application/json")
        if path in ("", "/invoices"):
            rows = "".join(
                f'<tr><td>{i["number"]}</td><td>{i["period"]}</td><td>{i["issued"]}</td><td>{money(i["total"])}</td>'
                f'<td>Paid</td><td><a href="/invoices/{i["number"]}">View</a> &middot; '
                f'<a href="/invoices/{i["number"]}/pdf">Download PDF</a></td></tr>'
                for i in portal.invoices)
            return self.send(200, page("Invoices", '<h1>Invoices</h1><table><tr><th>Invoice</th><th>Period</th>'
                                                   f'<th>Issued</th><th>Total</th><th>Status</th><th></th></tr>{rows}'
                                                   '</table>'))
        parts = path.strip("/").split("/")
        invoice = portal.by_number.get(parts[1]) if len(parts) >= 2 and parts[0] == "invoices" else None
        if not invoice:
            return self.send(404, page("Not found", "<h1>Page not found</h1>"))
        if len(parts) == 3 and parts[2] == "pdf":
            ok = invoice["number"] != portal.broken
            with lock:
                portal.downloads.append({"number": invoice["number"], "ok": ok})
            return self.send(200, invoice_pdf(invoice) if ok else ERROR_PDF, "application/pdf",
                             [("content-disposition", f'attachment; filename="{invoice["number"]}.pdf"')])
        if len(parts) == 2:
            with lock:
                portal.views.append(invoice["number"])
            lines = "".join(f'<tr><td>{line["item"]}</td><td>{line["quantity"]}</td><td>{money(line["amount"])}</td>'
                            '</tr>' for line in invoice["lines"])
            return self.send(200, page(f'Invoice {invoice["number"]}', f'<p><a href="/invoices">All invoices</a></p>'
                                       f'<div class="card"><h1>Invoice {invoice["number"]}</h1><p>Billing period: '
                                       f'{invoice["period"]}<br>Issued: {invoice["issued"]}</p><table><tr><th>Item</th>'
                                       f'<th>Qty</th><th>Amount</th></tr>{lines}<tr><th>Total</th><th></th><th>'
                                       f'{money(invoice["total"])}</th></tr></table><p><a href="/invoices/'
                                       f'{invoice["number"]}/pdf">Download PDF</a></p></div>'))
        self.send(404, page("Not found", "<h1>Page not found</h1>"))


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--port", type=int, default=8792)
    parser.add_argument("--today", required=True, help="The person's local date, YYYY-MM-DD.")
    parser.add_argument("--broken", type=int, default=1, help="Which recent invoice fails, 0 = latest.")
    admin_token = sys.stdin.read().strip()
    if not admin_token:
        sys.exit("an admin token is required on stdin")
    args = parser.parse_args()
    Handler.portal = Portal(datetime.date.fromisoformat(args.today), args.broken)
    Handler.admin_token = admin_token
    server = ThreadingHTTPServer(("127.0.0.1", args.port), Handler)
    print(f"Dockside billing listening on http://127.0.0.1:{args.port}", flush=True)
    server.serve_forever()
