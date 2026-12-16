"""Tests for cross-origin redirect credential stripping in the CLI HTTP layer (cs4)."""

import importlib.util
import json
import threading
import urllib.request

import pytest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from importlib.machinery import SourceFileLoader
from pathlib import Path

import relayhall_handoff
import relayhall_http
import relayhall_session
import relayhall_telemetry_backfill

CLI_PATH = Path(__file__).with_name("relayhall")
loader = SourceFileLoader("redirect_auth_cli", str(CLI_PATH))
spec = importlib.util.spec_from_loader(loader.name, loader)
cli = importlib.util.module_from_spec(spec)
loader.exec_module(cli)


def _start_server(handler_cls):
    server = ThreadingHTTPServer(("127.0.0.1", 0), handler_cls)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    return server


def test_is_same_origin_handles_ports_hosts_schemes_and_relative_urls():
    assert relayhall_http.is_same_origin("https://board.example/a", "/b") is True
    assert relayhall_http.is_same_origin("https://board.example:443/a", "https://board.example/b") is True
    assert relayhall_http.is_same_origin("http://board.example:80/a", "http://board.example/b") is True
    assert relayhall_http.is_same_origin("https://board.example/a", "http://board.example/b") is False
    assert relayhall_http.is_same_origin("https://board.example/a", "https://evil.example/b") is False
    assert relayhall_http.is_same_origin("http://127.0.0.1:8001/a", "http://127.0.0.1:8002/b") is False
    assert relayhall_http.is_same_origin("http://localhost:8001/a", "http://127.0.0.1:8001/b") is False


def test_same_origin_redirect_preserves_credentials_and_cross_port_strips_them(monkeypatch):
    seen = []

    class TargetHandler(BaseHTTPRequestHandler):
        def do_GET(self):
            seen.append(
                {
                    "host": self.headers.get("Host"),
                    "authorization": self.headers.get("Authorization"),
                    "cookie": self.headers.get("Cookie"),
                    "proxy_authorization": self.headers.get("Proxy-Authorization"),
                    "x_custom": self.headers.get("X-Custom"),
                }
            )
            payload = json.dumps({"ok": True, "path": self.path}).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)

        def log_message(self, *_args):
            pass

    target_server = _start_server(TargetHandler)
    target_port = target_server.server_port

    class OriginHandler(BaseHTTPRequestHandler):
        def do_GET(self):
            if self.path == "/same-origin":
                self.send_response(302)
                self.send_header("Location", "/final")
                self.end_headers()
                return
            if self.path == "/final":
                seen.append(
                    {
                        "host": self.headers.get("Host"),
                        "authorization": self.headers.get("Authorization"),
                        "cookie": self.headers.get("Cookie"),
                        "proxy_authorization": self.headers.get("Proxy-Authorization"),
                        "x_custom": self.headers.get("X-Custom"),
                    }
                )
                payload = json.dumps({"ok": True, "sameOrigin": True}).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(payload)))
                self.end_headers()
                self.wfile.write(payload)
                return
            if self.path == "/cross-port":
                self.send_response(302)
                self.send_header("Location", f"http://127.0.0.1:{target_port}/leaked")
                self.end_headers()
                return
            if self.path == "/cross-host":
                self.send_response(307)
                self.send_header("Location", f"http://localhost:{target_port}/leaked-host")
                self.end_headers()
                return
            self.send_response(404)
            self.end_headers()

        def do_POST(self):
            if self.path == "/telemetry/events/batch?mode=backfill":
                self.send_response(302)
                self.send_header("Location", f"http://127.0.0.1:{target_port}/backfill-target")
                self.end_headers()
                return
            self.send_response(404)
            self.end_headers()

        def log_message(self, *_args):
            pass

    TargetHandler.do_POST = TargetHandler.do_GET

    origin_server = _start_server(OriginHandler)
    origin_url = f"http://127.0.0.1:{origin_server.server_port}"

    try:
        monkeypatch.setattr(cli, "get_api_url", lambda: origin_url)
        monkeypatch.setattr(cli, "get_token", lambda: "rh_secret_token")

        extra_headers = {
            "Cookie": "relayhall_session=session-secret",
            "Proxy-Authorization": "Basic proxy-secret",
            "X-Custom": "keep-me",
        }

        # 1. Same-origin redirect via cli.api() preserves credentials.
        same = cli.api("GET", "/same-origin", headers=extra_headers)
        assert same == {"ok": True, "sameOrigin": True}
        assert seen[-1]["authorization"] == "Bearer rh_secret_token"
        assert seen[-1]["cookie"] == "relayhall_session=session-secret"
        assert seen[-1]["proxy_authorization"] == "Basic proxy-secret"
        assert seen[-1]["x_custom"] == "keep-me"

        # 2. Cross-port redirect via cli.api() strips all credential headers.
        cross = cli.api("GET", "/cross-port", headers=extra_headers)
        assert cross["ok"] is True
        assert seen[-1]["authorization"] is None
        assert seen[-1]["cookie"] is None
        assert seen[-1]["proxy_authorization"] is None
        assert seen[-1]["x_custom"] == "keep-me"

        # 3. Cross-host redirect (127.0.0.1 -> localhost) via cli.api_raw() and cli.resource_api().
        raw_body, _ = cli.api_raw("GET", "/cross-host", headers=extra_headers)
        assert json.loads(raw_body)["ok"] is True
        assert seen[-1]["authorization"] is None
        assert seen[-1]["cookie"] is None
        assert seen[-1]["proxy_authorization"] is None
        assert seen[-1]["x_custom"] == "keep-me"

        res_status, _ = cli.resource_api("GET", "/cross-port", headers=extra_headers)
        assert res_status == 200
        assert seen[-1]["authorization"] is None
        assert seen[-1]["cookie"] is None

        # 4. Sibling CLI HTTP helpers strip credential headers on cross-origin redirect too.
        h_status, _ = relayhall_handoff.http_call(
            origin_url,
            "GET",
            "/cross-port",
            headers={"Authorization": "Bearer handoff-secret", "Cookie": "sid=1", "X-Custom": "h"},
        )
        assert h_status == 200
        assert seen[-1]["authorization"] is None
        assert seen[-1]["cookie"] is None
        assert seen[-1]["x_custom"] == "h"

        s_status, _, _ = relayhall_session.http_call(
            origin_url,
            "GET",
            "/cross-port",
            headers={"Authorization": "Bearer session-secret", "Cookie": "sid=2", "X-Custom": "s"},
        )
        assert s_status == 200
        assert seen[-1]["authorization"] is None
        assert seen[-1]["cookie"] is None
        assert seen[-1]["x_custom"] == "s"

        before_backfill = len(seen)
        backfill = relayhall_telemetry_backfill.BackfillDestination(origin_url, "backfill-secret")
        with pytest.raises(relayhall_telemetry_backfill.BackfillError, match="HTTP 302"):
            backfill.post(b"{}\n")
        assert len(seen) == before_backfill

        # 5. Direct safe_urlopen check with Authorization passed in unredirected_hdrs too.
        req = urllib.request.Request(f"{origin_url}/cross-port", method="GET")
        req.add_unredirected_header("Authorization", "Bearer unredirected-secret")
        req.add_header("X-Custom", "direct")
        with relayhall_http.safe_urlopen(req, timeout=5) as resp:
            assert resp.status == 200
        assert seen[-1]["authorization"] is None
        assert seen[-1]["x_custom"] == "direct"
    finally:
        origin_server.shutdown()
        origin_server.server_close()
        target_server.shutdown()
        target_server.server_close()
