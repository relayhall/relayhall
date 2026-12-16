"""Authenticated local webhook hint receiver and channel comparator for Windows connectors
(Task 2a1cdd41).

Stdlib-only. Receives signed ID-only board deliveries on 127.0.0.1, verifies the
HMAC-SHA256 body signature, validates channel/principal/device target bindings,
enforces delivery freshness and replay/duplicate deduplication, and forwards only
ID-only hint descriptors into the connector triage queue (never trusting
webhook payloads as execution authority).
"""
import datetime
import hashlib
import hmac
import http.server
import json
import re
import threading
import time

UUID_SHAPE = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}")
SIG_SHAPE = re.compile(r"^sha256=([0-9a-fA-F]{64})$")
SHA256_HEX = re.compile(r"^[0-9a-fA-F]{64}$")
MAX_WEBHOOK_BYTES = 256 * 1024
MAX_WEBHOOK_AGE_SECONDS = 300
MAX_FUTURE_SKEW_SECONDS = 60

WEBHOOK_EVENT_TO_KIND = {
    "task.ready": "implement",
    "task.review_requested": "verify",
    "task.stuck": "stuck",
    "task.guidance": "guidance",
    "task.shepherd_arm": "armable",
    "task.shepherd_orchestrate": "orchestrate",
}


class WebhookRefusal(Exception):
    """Typed HTTP refusal for unauthenticated, stale, or mismatched webhook hints."""

    def __init__(self, status, code, detail=None):
        super().__init__(code)
        self.status = status
        self.code = code
        self.detail = detail or code


def parse_iso_utc(raw):
    if not isinstance(raw, str) or not raw.strip():
        return None
    text = raw.strip()
    if text.endswith("Z"):
        text = text[:-1] + "+00:00"
    try:
        dt = datetime.datetime.fromisoformat(text)
    except ValueError:
        return None
    if dt.tzinfo is None:
        return None
    return dt.astimezone(datetime.timezone.utc)


def compute_webhook_signature(hmac_key, raw_body):
    """Build `sha256=<hex>` matching backend WebhookService.buildSignature byte-for-byte."""
    key_bytes = hmac_key.encode("utf-8") if isinstance(hmac_key, str) else bytes(hmac_key)
    body_bytes = raw_body.encode("utf-8") if isinstance(raw_body, str) else bytes(raw_body)
    return "sha256=" + hmac.new(key_bytes, body_bytes, hashlib.sha256).hexdigest()


def verify_webhook_delivery(
    raw_body,
    headers,
    *,
    hmac_key,
    expected_service_id=None,
    expected_principal_id=None,
    expected_device_id=None,
    expected_device_key_sha256=None,
    expected_org_key=None,
    is_duplicate_fn=None,
    mark_seen_fn=None,
    now_wall=None,
    max_age_seconds=MAX_WEBHOOK_AGE_SECONDS,
):
    """Authenticate an inbound webhook delivery and return ID-only hint items.

    Rejects forged signatures, observation-plane messages, approval events,
    mismatched service/principal/device/org targets, expired/stale timestamps,
    and deduplicates repeated delivery keys without starting a second run.
    """
    if not hmac_key:
        raise WebhookRefusal(503, "WEBHOOK_KEY_MISSING", "Webhook signing key is not configured.")
    body_bytes = raw_body.encode("utf-8") if isinstance(raw_body, str) else bytes(raw_body)
    if len(body_bytes) > MAX_WEBHOOK_BYTES:
        raise WebhookRefusal(413, "WEBHOOK_PAYLOAD_TOO_LARGE", "Webhook body exceeds limit.")

    norm_headers = {str(k).lower(): str(v) for k, v in (headers or {}).items()}
    sig_header = norm_headers.get("x-relayhall-signature", "").strip()
    sig_match = SIG_SHAPE.fullmatch(sig_header)
    if not sig_match:
        raise WebhookRefusal(401, "WEBHOOK_SIGNATURE_MISSING", "Missing or malformed X-RelayHall-Signature.")
    expected_sig = compute_webhook_signature(hmac_key, body_bytes)
    if not hmac.compare_digest(expected_sig.lower(), sig_header.lower()):
        raise WebhookRefusal(401, "WEBHOOK_SIGNATURE_INVALID", "Webhook HMAC signature check failed.")

    try:
        payload = json.loads(body_bytes.decode("utf-8"))
    except (UnicodeDecodeError, ValueError):
        raise WebhookRefusal(400, "WEBHOOK_INVALID_JSON", "Webhook body must be valid UTF-8 JSON.") from None
    if not isinstance(payload, dict):
        raise WebhookRefusal(400, "WEBHOOK_INVALID_PAYLOAD", "Webhook body must be a JSON object.")

    plane = payload.get("plane")
    header_plane = norm_headers.get("x-relayhall-plane")
    if header_plane and plane and header_plane != plane:
        raise WebhookRefusal(400, "WEBHOOK_PLANE_MISMATCH", "Header plane disagrees with payload plane.")
    if plane == "observation":
        raise WebhookRefusal(403, "WEBHOOK_OBSERVATION_PLANE_REJECTED", "Observation webhooks never dispatch runs.")
    if plane != "work":
        raise WebhookRefusal(400, "WEBHOOK_INVALID_PLANE", "Webhook plane must be 'work'.")

    channel_id = str(payload.get("channelId") or "")
    header_channel = norm_headers.get("x-relayhall-channel-id")
    if header_channel and channel_id and header_channel != channel_id:
        raise WebhookRefusal(403, "WEBHOOK_CHANNEL_MISMATCH", "Header channelId disagrees with payload.")
    if expected_service_id and channel_id != str(expected_service_id):
        raise WebhookRefusal(403, "WEBHOOK_CHANNEL_MISMATCH", "Webhook channelId does not match this connector service.")

    target_principal = payload.get("targetPrincipalId") or payload.get("principalId") or norm_headers.get("x-relayhall-principal-id")
    if target_principal and expected_principal_id and str(target_principal).lower() != str(expected_principal_id).lower():
        raise WebhookRefusal(403, "WEBHOOK_TARGET_MISMATCH", "Webhook principal target does not match this connector.")

    target_device_id = payload.get("targetDeviceId") or payload.get("deviceId") or norm_headers.get("x-relayhall-device-id")
    if target_device_id and expected_device_id and str(target_device_id).lower() != str(expected_device_id).lower():
        raise WebhookRefusal(403, "WEBHOOK_DEVICE_MISMATCH", "Webhook target deviceId does not match this device.")

    target_device_fp = (
        payload.get("targetDeviceKeySha256")
        or payload.get("deviceKeySha256")
        or norm_headers.get("x-relayhall-device-key-sha256")
    )
    if target_device_fp:
        if not SHA256_HEX.fullmatch(str(target_device_fp)):
            raise WebhookRefusal(400, "WEBHOOK_INVALID_DEVICE_KEY", "Malformed deviceKeySha256 target.")
        if expected_device_key_sha256 and str(target_device_fp).lower() != str(expected_device_key_sha256).lower():
            raise WebhookRefusal(403, "WEBHOOK_DEVICE_MISMATCH", "Webhook device key fingerprint mismatch.")

    target_org = payload.get("organizationKey")
    if target_org and expected_org_key and str(target_org).lower() != str(expected_org_key).lower():
        raise WebhookRefusal(403, "WEBHOOK_ORG_MISMATCH", "Webhook organization target mismatch.")

    now_epoch = time.time() if now_wall is None else float(now_wall())
    now_dt = datetime.datetime.fromtimestamp(now_epoch, datetime.timezone.utc)
    delivered_dt = parse_iso_utc(payload.get("deliveredAt"))
    if delivered_dt is None:
        raise WebhookRefusal(400, "WEBHOOK_MISSING_TIMESTAMP", "deliveredAt ISO-8601 UTC timestamp is required.")
    age = (now_dt - delivered_dt).total_seconds()
    if age > max_age_seconds:
        raise WebhookRefusal(409, "STALE_DELIVERY", "Webhook delivery timestamp exceeded freshness window.")
    if -age > MAX_FUTURE_SKEW_SECONDS:
        raise WebhookRefusal(409, "DELIVERY_TIMESTAMP_FUTURE", "Webhook delivery timestamp is too far in the future.")

    if payload.get("expiresAt") is not None:
        expires_dt = parse_iso_utc(payload.get("expiresAt"))
        if expires_dt is None or now_dt >= expires_dt:
            raise WebhookRefusal(409, "EVENT_EXPIRED", "Webhook event has expired.")

    cursor = str(payload.get("cursor") or "")
    header_cursor = norm_headers.get("x-relayhall-cursor")
    if header_cursor and cursor and header_cursor != cursor:
        raise WebhookRefusal(400, "WEBHOOK_CURSOR_MISMATCH", "Header cursor disagrees with payload cursor.")

    events = payload.get("events")
    if not isinstance(events, list):
        raise WebhookRefusal(400, "WEBHOOK_INVALID_EVENTS", "events must be an array.")

    hints = []
    for ev in events:
        if not isinstance(ev, dict):
            continue
        name = str(ev.get("name") or "")
        obj_type = str(ev.get("objectType") or "")
        if obj_type == "approval" or name.startswith("approval."):
            raise WebhookRefusal(403, "E1085_APPROVAL_WEBHOOK_FORBIDDEN", "Approval events are forbidden on webhooks.")
        obj_id = str(ev.get("objectId") or "").lower()
        kind = WEBHOOK_EVENT_TO_KIND.get(name)
        if kind and obj_type == "task" and UUID_SHAPE.fullmatch(obj_id):
            hints.append({
                "kind": kind,
                "taskId": obj_id,
                "cursor": str(ev.get("cursor") or cursor or ""),
                "occurredAt": str(ev.get("occurredAt") or payload.get("deliveredAt") or ""),
                "eventName": name,
            })

    delivery_id = norm_headers.get("x-relayhall-delivery") or (
        "wh:" + hashlib.sha256(
            f"{channel_id}:{cursor}:{hashlib.sha256(body_bytes).hexdigest()}".encode("utf-8")
        ).hexdigest()[:32]
    )
    if callable(is_duplicate_fn) and is_duplicate_fn(delivery_id, cursor):
        return {
            "accepted": True,
            "duplicate": True,
            "deliveryId": delivery_id,
            "cursor": cursor,
            "hints": [],
        }

    if callable(mark_seen_fn):
        mark_seen_fn(delivery_id, cursor)

    return {
        "accepted": True,
        "duplicate": False,
        "deliveryId": delivery_id,
        "cursor": cursor,
        "hints": hints,
    }


def compare_event_channels(*, webhook_configured=False, wake_connected=False, catch_up_enabled=True, device_bound=False):
    """Return the structured comparison of webhook hints, outbound wake WS, and catch-up reconcile."""
    return {
        "hintOnlyDoctrine": True,
        "reReadsLiveBeforeWork": ["audience", "role", "task", "device", "authorization", "pendingAction"],
        "channels": {
            "webhook": {
                "configured": bool(webhook_configured),
                "direction": "inbound_loopback_http",
                "mutualAuth": "hmac_sha256_body + channelId/principal/device_binding + age_window",
                "replayDefense": "deliveryId + cursor deduplication persisted across restarts",
                "authorityCarried": "none (ID-only hint)",
            },
            "wakeWs": {
                "connected": bool(wake_connected),
                "direction": "outbound_wss_tls",
                "mutualAuth": "https_tls_server_cert + connector_bearer_header + wake_status_handshake",
                "replayDefense": "wakeId + cursor + completedOccurrences persisted across restarts",
                "authorityCarried": "none (ID-only hint)",
            },
            "catchUp": {
                "enabled": bool(catch_up_enabled),
                "direction": "outbound_https_poll",
                "mutualAuth": "https_tls_server_cert + connector_bearer_header + principals_me",
                "replayDefense": "feed_cursor + completedOccurrences + attempted markers",
                "authorityCarried": "truth pull (read-only discovery before claim/mint)",
            },
        },
        "deviceBound": bool(device_bound),
    }


class WebhookListener:
    """Loopback-only HTTP server receiving signed webhook hints into a Ring daemon."""

    def __init__(self, *, key_loader, on_delivery, host="127.0.0.1", port=0, **verify_kwargs):
        if host != "127.0.0.1":
            raise ValueError("WebhookListener binds to 127.0.0.1 only.")
        self._key_loader = key_loader
        self._on_delivery = on_delivery
        self._verify_kwargs = dict(verify_kwargs)
        self._lock = threading.Lock()
        listener = self

        class _Handler(http.server.BaseHTTPRequestHandler):
            def do_POST(self):  # noqa: N802
                if self.path not in ("/webhook", "/"):
                    self._send(404, {"success": False, "code": "NOT_FOUND"})
                    return
                length_raw = self.headers.get("Content-Length") or "0"
                if not length_raw.isdigit() or int(length_raw) > MAX_WEBHOOK_BYTES:
                    self._send(413, {"success": False, "code": "WEBHOOK_PAYLOAD_TOO_LARGE"})
                    return
                raw = self.rfile.read(int(length_raw))
                hdrs = {k: v for k, v in self.headers.items()}
                try:
                    hmac_material = listener._key_loader()
                    with listener._lock:
                        verified = verify_webhook_delivery(
                            raw,
                            hdrs,
                            hmac_key=hmac_material,
                            **listener._verify_kwargs,
                        )
                    if not verified["duplicate"] and verified["hints"]:
                        listener._on_delivery(verified)
                    self._send(200, {
                        "success": True,
                        "accepted": True,
                        "duplicate": verified["duplicate"],
                        "hintCount": len(verified["hints"]),
                    })
                except WebhookRefusal as refusal:
                    self._send(refusal.status, {"success": False, "code": refusal.code})

            def _send(self, status, payload):
                encoded = json.dumps(payload, separators=(",", ":"), ensure_ascii=True).encode("utf-8")
                self.send_response(status)
                self.send_header("Content-Type", "application/json")
                self.send_header("Cache-Control", "no-store")
                self.send_header("Content-Length", str(len(encoded)))
                self.end_headers()
                self.wfile.write(encoded)

            def log_message(self, *args):
                pass

        self._server = http.server.ThreadingHTTPServer((host, port), _Handler)
        self.port = self._server.server_address[1]
        self._thread = None

    def start(self):
        self._thread = threading.Thread(target=self._server.serve_forever, daemon=True)
        self._thread.start()
        return self.port

    def close(self):
        self._server.shutdown()
        self._server.server_close()
        if self._thread is not None:
            self._thread.join(timeout=3.0)
