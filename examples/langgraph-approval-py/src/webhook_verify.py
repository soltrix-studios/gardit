"""Zero-dependency HMAC-SHA256 webhook verifier and local test listener for Gardit webhooks."""

from __future__ import annotations

import hashlib
import hmac
import json
import os
import threading
import time
from dataclasses import dataclass
from http.server import BaseHTTPRequestHandler, HTTPServer
from typing import Any


def verify_webhook_signature(
    secret: str,
    signature_header: str,
    raw_body: bytes | str,
    *,
    tolerance_sec: int = 300,
    now_sec: int | None = None,
) -> bool:
    """Verify X-Gardit-Signature (`t=<unix>,v1=<hex>`) in constant time."""
    if not secret or not signature_header:
        return False

    ts_str = ""
    sig_hex = ""
    for part in signature_header.split(","):
        item = part.strip()
        if item.startswith("t="):
            ts_str = item[2:]
        elif item.startswith("v1="):
            sig_hex = item[3:]

    if not ts_str or not sig_hex:
        return False

    try:
        ts = int(ts_str)
    except ValueError:
        return False

    current = now_sec if now_sec is not None else int(time.time())
    if abs(current - ts) > tolerance_sec:
        return False

    body_text = raw_body.decode("utf-8") if isinstance(raw_body, bytes) else raw_body
    expected = hmac.new(
        secret.encode("utf-8"),
        f"{ts_str}.{body_text}".encode("utf-8"),
        hashlib.sha256,
    ).hexdigest()
    return hmac.compare_digest(sig_hex, expected)


@dataclass(frozen=True)
class VerifiedWebhookEvent:
    delivery_id: str
    event: str
    payload: dict[str, Any]


class WebhookListener:
    def __init__(self, server: HTTPServer, thread: threading.Thread, events: list[VerifiedWebhookEvent], cond: threading.Condition) -> None:
        self._server = server
        self._thread = thread
        self._events = events
        self._cond = cond
        self.port = int(server.server_address[1])

    def wait_for_event(self, event_type: str, timeout: float = 5.0) -> VerifiedWebhookEvent:
        deadline = time.monotonic() + timeout
        with self._cond:
            while True:
                for ev in self._events:
                    if ev.event == event_type:
                        return ev
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    seen = [e.event for e in self._events]
                    raise TimeoutError(f"Timed out waiting for webhook '{event_type}' (seen: {seen})")
                self._cond.wait(timeout=remaining)

    def close(self) -> None:
        self._server.shutdown()
        self._server.server_close()


def start_webhook_listener(secret: str, port: int = 0, bind_host: str | None = None) -> WebhookListener:
    host = bind_host or os.environ.get("GARDIT_WEBHOOK_BIND", "127.0.0.1")
    events: list[VerifiedWebhookEvent] = []
    cond = threading.Condition()

    class Handler(BaseHTTPRequestHandler):
        def do_POST(self) -> None:
            length = int(self.headers.get("content-length", "0"))
            raw = self.rfile.read(length)
            sig = self.headers.get("x-gardit-signature", "")
            event_name = self.headers.get("x-gardit-event", "")
            delivery_id = self.headers.get("x-gardit-delivery", "")

            if not verify_webhook_signature(secret, sig, raw):
                self.send_response(401)
                self.end_headers()
                self.wfile.write(b'{"ok":false,"error":"invalid_signature"}')
                return

            payload = json.loads(raw.decode("utf-8"))
            with cond:
                events.append(VerifiedWebhookEvent(delivery_id=delivery_id, event=event_name, payload=payload))
                cond.notify_all()

            self.send_response(200)
            self.send_header("content-type", "application/json")
            self.end_headers()
            self.wfile.write(b'{"ok":true}')

        def log_message(self, format: str, *args: Any) -> None:
            return

    server = HTTPServer((host, port), Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    return WebhookListener(server=server, thread=thread, events=events, cond=cond)
