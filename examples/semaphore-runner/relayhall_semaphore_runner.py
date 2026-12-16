#!/usr/bin/env python3
"""Reference Tier-C Workflow Runner Connector for RelayHall (stdlib only).

Demonstrates the complete RelayHall Runner Connector lifecycle using Semaphore
UI as the backing workflow engine:

  1. Service + descriptor registration (`units[]` + `secretReference` names)
  2. Constant-time HMAC-SHA256 verification for `plane: "work"` webhook POSTs
  3. Cursor-based feed polling / reconciliation (`GET /api/events?cursor=...`)
  4. Authoritative Task pull (`GET /api/tasks/{id}`) & epoch extraction
  5. Optional Task-bound Agent minting (`POST /api/delegation/agent-mints`
     with Warrant fast-path or Approval collect)
  6. Compare-and-set Task claim (`POST /api/tasks/{id}/claim`)
  7. Semaphore task launch, status polling, and external cancellation watch
  8. Bounded progress streaming (`POST /api/tasks/{id}/stream`)
  9. Report creation (`POST /api/reports`) and atomic finish into `review`
     (`POST /api/tasks/{id}/finish`)
 10. Failure (`status: "stuck"` or `release`) and external cancellation handling

Usage:
  export RELAYHALL_URL="https://relayhall.example.com"
  export RELAYHALL_CONNECTOR_TOKEN="rh_..."
  export RELAYHALL_WEBHOOK_SECRET="whsec_..."
  export SEMAPHORE_URL="https://semaphore.example.com"
  export SEMAPHORE_PROJECT_ID="1"
  export RELAYHALL_SECRET_SEMAPHORE_API_TOKEN="..."

  python3 relayhall_semaphore_runner.py register
  python3 relayhall_semaphore_runner.py run --listen 127.0.0.1:8787
"""

from __future__ import annotations

import argparse
import base64
import hashlib
import hmac
import json
import logging
import os
import re
import signal
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
from dataclasses import dataclass, field
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any, Callable, Dict, Iterable, List, Optional, Tuple

LOG = logging.getLogger("relayhall.semaphore_runner")

DEFAULT_DESCRIPTOR: Dict[str, Any] = {
    "options": [
        {
            "key": "dryRun",
            "type": "boolean",
            "label": "Dry run",
            "default": False,
        }
    ],
    "units": [
        {
            "unitRef": "deploy-service",
            "kind": "workflow",
            "title": "Deploy service playbook",
            "description": "Triggers a Semaphore template for a target service and environment.",
            "roles": ["implementer"],
            "inputs": [
                {"key": "templateId", "type": "number", "required": True},
                {
                    "key": "environment",
                    "type": "enum",
                    "required": True,
                    "values": [
                        {"value": "dev"},
                        {"value": "staging"},
                        {"value": "production"},
                    ],
                },
                {"key": "gitRef", "type": "string", "required": True},
                {
                    "key": "deploySecret",
                    "type": "secretReference",
                    "allowedReferences": ["semaphore-api-token", "deploy-ssh-key"],
                },
            ],
        },
        {
            "unitRef": "run-playbook",
            "kind": "workflow",
            "title": "Run operational template",
            "description": "Runs a parameterized Ansible template via Semaphore.",
            "roles": ["implementer"],
            "inputs": [
                {"key": "templateId", "type": "number", "required": True},
                {"key": "inventoryLimit", "type": "string", "required": False},
                {"key": "argumentsJson", "type": "string", "required": False},
                {
                    "key": "apiSecret",
                    "type": "secretReference",
                    "allowedReferences": ["semaphore-api-token"],
                },
            ],
        },
    ],
}

TERMINAL_OR_CANCELLED_STATUSES = {"stuck", "completed", "archived"}
SECRET_ENV_CLEAN_RE = re.compile(r"[^A-Za-z0-9]+")
INVOKER_ASSERTION_TYP = "rh-invoker-assertion+jwt"
INVOKER_ASSERTION_CLOCK_SKEW_SEC = 10

# Curve25519 / Ed25519 RFC 8032 constants for stdlib-only JWS verification.
_ED25519_Q = (1 << 255) - 19
_ED25519_L = (1 << 252) + 27742317777372353535851937790883648493
_ED25519_D = (-121665 * pow(121666, _ED25519_Q - 2, _ED25519_Q)) % _ED25519_Q
_ED25519_I = pow(2, (_ED25519_Q - 1) // 4, _ED25519_Q)


class RelayHallApiError(RuntimeError):
    """Raised when RelayHall returns a non-2xx HTTP response."""

    def __init__(self, status: int, code: str, message: str, body: Optional[Dict[str, Any]] = None) -> None:
        super().__init__(f"HTTP {status} {code}: {message}")
        self.status = status
        self.code = code
        self.message = message
        self.body = body or {}


class InvokerVerificationError(RuntimeError):
    """Raised when a Core-signed invoker statement or group policy fails closed."""

    def __init__(self, code: str, message: str) -> None:
        super().__init__(f"{code}: {message}")
        self.code = code
        self.message = message


def _b64url_decode(segment: str) -> bytes:
    if not isinstance(segment, str) or not segment:
        raise ValueError("Empty base64url segment")
    padded = segment + ("=" * (-len(segment) % 4))
    return base64.urlsafe_b64decode(padded.encode("ascii"))


def _ed25519_xrecover(y: int) -> Optional[int]:
    q = _ED25519_Q
    xx = ((y * y - 1) * pow(_ED25519_D * y * y + 1, q - 2, q)) % q
    x = pow(xx, (q + 3) // 8, q)
    if (x * x - xx) % q != 0:
        x = (x * _ED25519_I) % q
    if (x * x - xx) % q != 0:
        return None
    return x


def _ed25519_decode_point(raw: bytes) -> Optional[Tuple[int, int, int, int]]:
    if len(raw) != 32:
        return None
    y = int.from_bytes(raw, "little") & ((1 << 255) - 1)
    if y >= _ED25519_Q:
        return None
    sign = (raw[31] >> 7) & 1
    x = _ed25519_xrecover(y)
    if x is None or (x == 0 and sign == 1):
        return None
    if (x & 1) != sign:
        x = _ED25519_Q - x
    return (x, y, 1, (x * y) % _ED25519_Q)


def _ed25519_point_add(
    p1: Tuple[int, int, int, int],
    p2: Tuple[int, int, int, int],
) -> Tuple[int, int, int, int]:
    q = _ED25519_Q
    x1, y1, z1, t1 = p1
    x2, y2, z2, t2 = p2
    a = ((y1 - x1) * (y2 - x2)) % q
    b = ((y1 + x1) * (y2 + x2)) % q
    c = (2 * _ED25519_D * t1 * t2) % q
    d = (2 * z1 * z2) % q
    e = (b - a) % q
    f = (d - c) % q
    g = (d + c) % q
    h = (b + a) % q
    return ((e * f) % q, (g * h) % q, (f * g) % q, (e * h) % q)


def _ed25519_scalar_mult(point: Tuple[int, int, int, int], scalar: int) -> Tuple[int, int, int, int]:
    acc = (0, 1, 1, 0)
    cur = point
    e = scalar
    while e > 0:
        if e & 1:
            acc = _ed25519_point_add(acc, cur)
        cur = _ed25519_point_add(cur, cur)
        e >>= 1
    return acc


_ED25519_BY = (4 * pow(5, _ED25519_Q - 2, _ED25519_Q)) % _ED25519_Q
_ED25519_BX = _ed25519_xrecover(_ED25519_BY)
assert _ED25519_BX is not None
if _ED25519_BX % 2 != 0:
    _ED25519_BX = _ED25519_Q - _ED25519_BX
_ED25519_B = (_ED25519_BX, _ED25519_BY, 1, (_ED25519_BX * _ED25519_BY) % _ED25519_Q)


def ed25519_verify(public_key_bytes: bytes, message: bytes, signature: bytes) -> bool:
    """Verify an Ed25519 signature using pure Python RFC 8032 arithmetic (stdlib only)."""
    if len(public_key_bytes) != 32 or len(signature) != 64:
        return False
    point_a = _ed25519_decode_point(public_key_bytes)
    point_r = _ed25519_decode_point(signature[:32])
    if point_a is None or point_r is None:
        return False
    scalar_s = int.from_bytes(signature[32:], "little")
    if not (0 <= scalar_s < _ED25519_L):
        return False
    h = int.from_bytes(hashlib.sha512(signature[:32] + public_key_bytes + message).digest(), "little") % _ED25519_L
    p1 = _ed25519_scalar_mult(_ED25519_B, scalar_s)
    p2 = _ed25519_point_add(point_r, _ed25519_scalar_mult(point_a, h))
    neg_p2 = ((-p2[0]) % _ED25519_Q, p2[1], p2[2], (-p2[3]) % _ED25519_Q)
    diff = _ed25519_point_add(p1, neg_p2)
    for _ in range(3):
        diff = _ed25519_point_add(diff, diff)
    return diff[0] % _ED25519_Q == 0 and (diff[1] - diff[2]) % _ED25519_Q == 0


def canonical_json(value: Any) -> str:
    """Canonical JSON matching Core InvokerProvenance.canonicalJson (sorted keys, no spaces)."""
    if value is None or isinstance(value, (bool, int, float, str)):
        return json.dumps(value, ensure_ascii=False)
    if isinstance(value, list):
        return "[" + ",".join(canonical_json(item) for item in value) + "]"
    if isinstance(value, dict):
        items = sorted((str(k), v) for k, v in value.items() if v is not None)
        return "{" + ",".join(f"{json.dumps(k, ensure_ascii=False)}:{canonical_json(v)}" for k, v in items) + "}"
    return json.dumps(value, ensure_ascii=False)


def canonical_unit_inputs_hash(unit_inputs: Any) -> str:
    """SHA-256 lower-hex digest of canonicalized unitInputs matching Core InvokerProvenance."""
    normalized = unit_inputs if isinstance(unit_inputs, dict) else {}
    return hashlib.sha256(canonical_json(normalized).encode("utf-8")).hexdigest()


def extract_ed25519_public_keys(jwks: Dict[str, Any]) -> Dict[str, bytes]:
    """Parse OKP/Ed25519 public keys keyed by `kid` from a RelayHall JWKS response."""
    keys: Dict[str, bytes] = {}
    for entry in jwks.get("keys") or []:
        if not isinstance(entry, dict):
            continue
        if entry.get("kty") != "OKP" or entry.get("crv") != "Ed25519":
            continue
        if entry.get("alg") not in (None, "EdDSA"):
            continue
        if entry.get("use") not in (None, "sig"):
            continue
        kid = entry.get("kid")
        x = entry.get("x")
        if not isinstance(kid, str) or not kid or not isinstance(x, str) or not x:
            continue
        try:
            pub_bytes = _b64url_decode(x)
        except Exception:  # noqa: BLE001
            continue
        if len(pub_bytes) == 32:
            keys[kid] = pub_bytes
    return keys


def verify_invoker_assertion(
    token: str,
    *,
    jwks: Dict[str, Any],
    expected_service_id: str,
    expected_task_id: str,
    expected_unit_ref: Optional[str] = None,
    expected_descriptor_version: Optional[int] = None,
    expected_inputs_hash: Optional[str] = None,
    expected_nonce: Optional[str] = None,
    reject_stale_directory: bool = False,
    now: Optional[float] = None,
    skew_seconds: int = INVOKER_ASSERTION_CLOCK_SKEW_SEC,
) -> Dict[str, Any]:
    """Verify compact `rh-invoker-assertion+jwt` signature, TTL, audience, task, and snapshot claims."""
    if not isinstance(token, str) or not token.strip():
        raise InvokerVerificationError("INVOKER_ASSERTION_MISSING", "Invoker assertion token is required")
    parts = token.strip().split(".")
    if len(parts) != 3 or any(not p for p in parts):
        raise InvokerVerificationError("INVOKER_ASSERTION_MALFORMED", "Invoker assertion is not a compact JWS")

    raw_header, raw_payload, raw_sig = parts
    try:
        header = json.loads(_b64url_decode(raw_header).decode("utf-8"))
        claims = json.loads(_b64url_decode(raw_payload).decode("utf-8"))
        sig_bytes = _b64url_decode(raw_sig)
    except Exception as exc:  # noqa: BLE001
        raise InvokerVerificationError("INVOKER_ASSERTION_MALFORMED", "Failed to decode invoker assertion JWS") from exc

    if not isinstance(header, dict) or not isinstance(claims, dict):
        raise InvokerVerificationError("INVOKER_ASSERTION_MALFORMED", "Invalid JWS header or claims object")
    if header.get("alg") != "EdDSA" or header.get("typ") != INVOKER_ASSERTION_TYP:
        raise InvokerVerificationError("INVOKER_ASSERTION_INVALID_HEADER", "Unsupported JWS header algorithm or typ")

    kid = header.get("kid")
    if not isinstance(kid, str) or not kid:
        raise InvokerVerificationError("INVOKER_ASSERTION_UNKNOWN_KEY", "Missing JWS kid")

    public_keys = extract_ed25519_public_keys(jwks)
    pub_bytes = public_keys.get(kid)
    if pub_bytes is None:
        raise InvokerVerificationError("INVOKER_ASSERTION_UNKNOWN_KEY", "Signing key is not present in JWKS")

    signing_input = f"{raw_header}.{raw_payload}".encode("ascii")
    if not ed25519_verify(pub_bytes, signing_input, sig_bytes):
        raise InvokerVerificationError("INVOKER_ASSERTION_BAD_SIGNATURE", "Invoker assertion signature check failed")

    exp = claims.get("exp")
    nbf = claims.get("nbf")
    iat = claims.get("iat")
    if not isinstance(exp, (int, float)) or not isinstance(nbf, (int, float)) or not isinstance(iat, (int, float)):
        raise InvokerVerificationError("INVOKER_ASSERTION_INVALID_CLAIMS", "Invoker assertion timestamps are invalid")

    current_ts = time.time() if now is None else float(now)
    if current_ts > float(exp) + skew_seconds:
        raise InvokerVerificationError("EXPIRED", "Invoker assertion has expired")
    if current_ts + skew_seconds < float(nbf):
        raise InvokerVerificationError("NOT_YET_VALID", "Invoker assertion is not yet valid")

    if claims.get("act") != "relayhall-core":
        raise InvokerVerificationError("INVOKER_ASSERTION_INVALID_CLAIMS", "Invalid invoker assertion actor claim")

    aud = str(claims.get("aud") or "").lower()
    if not expected_service_id or aud != expected_service_id.lower():
        raise InvokerVerificationError("INVOKER_AUDIENCE_MISMATCH", "Invoker assertion audience does not match runner service")

    tsk = str(claims.get("tsk") or "").lower()
    if not expected_task_id or tsk != expected_task_id.lower():
        raise InvokerVerificationError("INVOKER_TASK_MISMATCH", "Invoker assertion task binding mismatch")

    jti = claims.get("jti")
    if not isinstance(jti, str) or not jti.strip():
        raise InvokerVerificationError("INVOKER_ASSERTION_INVALID_CLAIMS", "Missing assertion jti")

    if expected_nonce is not None and claims.get("nce") != expected_nonce:
        raise InvokerVerificationError("INVOKER_NONCE_MISMATCH", "Invoker assertion nonce mismatch")

    grp = claims.get("grp")
    if not isinstance(grp, list) or not all(isinstance(g, str) and g.strip() for g in grp):
        raise InvokerVerificationError("INVOKER_ASSERTION_INVALID_CLAIMS", "Invalid invoker assertion grp claim")

    unit = claims.get("unit") if isinstance(claims.get("unit"), dict) else {}
    if expected_unit_ref is not None and unit.get("ref") != expected_unit_ref:
        raise InvokerVerificationError("INVOKER_STALE", "Invoker assertion unitRef no longer matches task snapshot")
    if expected_descriptor_version is not None and unit.get("dv") != expected_descriptor_version:
        raise InvokerVerificationError("INVOKER_STALE", "Invoker assertion descriptorVersion no longer matches task snapshot")
    if expected_inputs_hash is not None and claims.get("inh") != expected_inputs_hash:
        raise InvokerVerificationError("INVOKER_STALE", "Invoker assertion unitInputs hash no longer matches task snapshot")

    if reject_stale_directory and claims.get("dstale") is True:
        raise InvokerVerificationError("DIRECTORY_STALE", "Invoker directory group sync is stale")

    return claims


def check_allowed_groups(claims: Dict[str, Any], allowed_group_ids: Iterable[str]) -> Tuple[str, ...]:
    """Enforce that signed `claims.grp` intersects the configured allowed Group IDs without leaking IDs."""
    allowed = {str(g).strip().lower() for g in allowed_group_ids if str(g).strip()}
    claimed = sorted({str(g).strip().lower() for g in (claims.get("grp") or []) if str(g).strip()})
    if not allowed:
        return tuple(claimed)
    matched = tuple(g for g in claimed if g in allowed)
    if not matched:
        raise InvokerVerificationError(
            "INVOKER_GROUP_NOT_ALLOWED",
            "Caller does not hold an authorized group membership for this runner",
        )
    return matched


def verify_webhook_signature(secret: str, raw_body: bytes, signature_header: Optional[str]) -> bool:
    """Verify `X-RelayHall-Signature: sha256=<hex>` using constant-time comparison."""
    if not secret or not signature_header:
        return False
    expected = "sha256=" + hmac.new(secret.encode("utf-8"), raw_body, hashlib.sha256).hexdigest()
    return hmac.compare_digest(expected, signature_header.strip())


def resolve_secret_reference(reference_name: str, overrides: Optional[Dict[str, str]] = None) -> str:
    """Resolve a `secretReference` name strictly from local environment/overrides.

    RelayHall stores only reference names in descriptors and execution profiles;
    secret material is always resolved locally on the runner host.
    """
    if overrides and reference_name in overrides:
        return overrides[reference_name]
    normalized = SECRET_ENV_CLEAN_RE.sub("_", reference_name.strip()).upper().strip("_")
    env_key = f"RELAYHALL_SECRET_{normalized}"
    value = os.environ.get(env_key, "").strip()
    if not value:
        raise ValueError(
            f"Secret reference {reference_name!r} is not configured on runner host (expected {env_key})"
        )
    return value


def sanitize_diagnostic(text: str, secret_values: Iterable[str] = ()) -> str:
    """Redact any known local secret strings before posting diagnostics to RelayHall."""
    cleaned = text
    for secret in secret_values:
        if secret:
            cleaned = cleaned.replace(secret, "[REDACTED]")
    if len(cleaned) > 1800:
        cleaned = cleaned[:1780] + "... [truncated]"
    return cleaned


class HttpJsonClient:
    """Minimal stdlib JSON HTTP client with bearer auth and Idempotency-Key support."""

    def __init__(self, base_url: str, default_token: str = "", timeout_sec: float = 15.0) -> None:
        self.base_url = base_url.rstrip("/")
        self.default_token = default_token
        self.timeout_sec = timeout_sec

    def request(
        self,
        method: str,
        path: str,
        *,
        token: Optional[str] = None,
        payload: Optional[Dict[str, Any]] = None,
        idempotency_key: Optional[str] = None,
        extra_headers: Optional[Dict[str, str]] = None,
    ) -> Tuple[int, Dict[str, Any]]:
        url = path if path.startswith("http://") or path.startswith("https://") else f"{self.base_url}{path}"
        headers: Dict[str, str] = {"Accept": "application/json"}
        auth_token = self.default_token if token is None else token
        if auth_token:
            headers["Authorization"] = f"Bearer {auth_token}"
        if idempotency_key:
            headers["Idempotency-Key"] = idempotency_key
        if extra_headers:
            headers.update(extra_headers)

        data: Optional[bytes] = None
        if payload is not None:
            data = json.dumps(payload, separators=(",", ":")).encode("utf-8")
            headers["Content-Type"] = "application/json"

        req = urllib.request.Request(url, data=data, headers=headers, method=method.upper())
        try:
            with urllib.request.urlopen(req, timeout=self.timeout_sec) as resp:
                raw = resp.read().decode("utf-8")
                parsed = json.loads(raw) if raw.strip() else {}
                return int(resp.status), parsed
        except urllib.error.HTTPError as exc:
            raw = exc.read().decode("utf-8", errors="replace")
            try:
                parsed = json.loads(raw) if raw.strip() else {}
            except json.JSONDecodeError:
                parsed = {"error": raw}
            code = str(parsed.get("code") or f"HTTP_{exc.code}")
            msg = str(parsed.get("message") or parsed.get("error") or exc.reason)
            raise RelayHallApiError(int(exc.code), code, msg, parsed) from exc


class RelayHallClient:
    """Typed client for the RelayHall Runner Connector REST API."""

    def __init__(self, base_url: str, connector_token: str, timeout_sec: float = 15.0) -> None:
        self.http = HttpJsonClient(base_url, connector_token, timeout_sec=timeout_sec)

    def register_connector(
        self,
        *,
        slug: str,
        name: str,
        descriptor: Optional[Dict[str, Any]] = None,
        description: str = "External workflow runner Connector",
        dry_run: bool = False,
    ) -> Dict[str, Any]:
        suffix = "?dryRun=true" if dry_run else ""
        _, body = self.http.request(
            "POST",
            f"/api/services{suffix}",
            payload={
                "slug": slug,
                "name": name,
                "description": description,
                "kind": "connector",
                "telemetryTier": "none",
                "descriptor": descriptor or DEFAULT_DESCRIPTOR,
            },
        )
        return body

    def poll_events(self, cursor: str, limit: int = 200) -> Tuple[List[Dict[str, Any]], str]:
        qs = urllib.parse.urlencode({"cursor": cursor, "limit": limit})
        _, body = self.http.request("GET", f"/api/events?{qs}")
        events = list(body.get("events") or [])
        next_cursor = str(body.get("nextCursor") or cursor)
        return events, next_cursor

    def get_task(self, task_id: str, *, token: Optional[str] = None) -> Dict[str, Any]:
        _, body = self.http.request("GET", f"/api/tasks/{task_id}", token=token)
        return dict(body.get("task") or body)

    def claim_task(
        self,
        task_id: str,
        *,
        expected_assignment_epoch: Optional[str] = None,
        token: Optional[str] = None,
    ) -> Dict[str, Any]:
        payload: Dict[str, Any] = {}
        if expected_assignment_epoch:
            payload["expectedAssignmentEpoch"] = str(expected_assignment_epoch)
        _, body = self.http.request("POST", f"/api/tasks/{task_id}/claim", token=token, payload=payload)
        return body

    def release_task(self, task_id: str, *, token: Optional[str] = None) -> Dict[str, Any]:
        _, body = self.http.request("POST", f"/api/tasks/{task_id}/release", token=token, payload={})
        return body

    def mark_task_stuck(self, task_id: str, *, token: Optional[str] = None) -> Dict[str, Any]:
        _, body = self.http.request("PATCH", f"/api/tasks/{task_id}", token=token, payload={"status": "stuck"})
        return body

    def mint_task_agent(
        self,
        task_id: str,
        *,
        via: Optional[str] = "warrant",
        warrant_id: Optional[str] = None,
        label: Optional[str] = None,
        requested_scopes: Optional[List[str]] = None,
        idempotency_key: Optional[str] = None,
    ) -> Dict[str, Any]:
        payload: Dict[str, Any] = {
            "targetTaskId": task_id,
            "role": "implementer",
            "requestedScopes": requested_scopes or ["tasks:read", "tasks:write", "reports:write"],
        }
        if via is not None:
            payload["via"] = via
        if warrant_id:
            payload["warrantId"] = warrant_id
        if label:
            payload["label"] = label[:128]
        _, body = self.http.request(
            "POST",
            "/api/delegation/agent-mints",
            payload=payload,
            idempotency_key=idempotency_key or f"mint-{task_id}",
        )
        return body

    def collect_agent_mint(self, approval_id: str, *, idempotency_key: Optional[str] = None) -> Dict[str, Any]:
        _, body = self.http.request(
            "POST",
            f"/api/delegation/agent-mints/{approval_id}/collect",
            payload={},
            idempotency_key=idempotency_key or f"collect-{approval_id}",
        )
        return body

    def stream_note(
        self,
        task_id: str,
        content: str,
        *,
        token: Optional[str] = None,
        event_type: str = "handover.note",
        idempotency_key: Optional[str] = None,
    ) -> Dict[str, Any]:
        _, body = self.http.request(
            "POST",
            f"/api/tasks/{task_id}/stream",
            token=token,
            payload={
                "eventType": event_type,
                "provenance": "authored",
                "content": content,
            },
            idempotency_key=idempotency_key,
        )
        return body

    def create_report(
        self,
        *,
        title: str,
        content: str,
        summary: str,
        task_id: str,
        project_id: Optional[str] = None,
        tags: Optional[List[str]] = None,
        token: Optional[str] = None,
        idempotency_key: Optional[str] = None,
    ) -> Dict[str, Any]:
        payload: Dict[str, Any] = {
            "title": title,
            "content": content,
            "summary": summary,
            "task_ids": [task_id],
            "tags": tags or ["workflow-runner", "semaphore"],
        }
        if project_id:
            payload["project_id"] = project_id
        _, body = self.http.request(
            "POST",
            "/api/reports",
            token=token,
            payload=payload,
            idempotency_key=idempotency_key or f"report-{task_id}",
        )
        return dict(body.get("report") or body)

    def finish_task(
        self,
        task_id: str,
        *,
        handover: str,
        report_id: Optional[str] = None,
        report: Optional[Dict[str, str]] = None,
        token: Optional[str] = None,
    ) -> Dict[str, Any]:
        payload: Dict[str, Any] = {"handover": handover}
        if report_id:
            payload["reportId"] = report_id
        elif report:
            payload["report"] = report
        _, body = self.http.request("POST", f"/api/tasks/{task_id}/finish", token=token, payload=payload)
        return body

    def get_assertion_jwks(self) -> Dict[str, Any]:
        """Fetch Core's unauthenticated public Ed25519 verification keyset."""
        _, body = self.http.request("GET", "/.well-known/relayhall-assertion-jwks", token="")
        return body

    def pull_invoker_assertion(
        self,
        task_id: str,
        *,
        run_id: Optional[str] = None,
        ttl_seconds: Optional[int] = None,
        request_id: Optional[str] = None,
        token: Optional[str] = None,
    ) -> Dict[str, Any]:
        payload: Dict[str, Any] = {}
        if run_id:
            payload["runId"] = run_id
        if ttl_seconds is not None:
            payload["ttlSeconds"] = int(ttl_seconds)
        extra_headers = {"X-Request-Id": request_id} if request_id else None
        _, body = self.http.request(
            "POST",
            f"/api/tasks/{task_id}/invoker-assertion",
            token=token,
            payload=payload,
            extra_headers=extra_headers,
        )
        return body

    def introspect_invoker_assertion(
        self,
        assertion: str,
        *,
        token: Optional[str] = None,
    ) -> Dict[str, Any]:
        _, body = self.http.request(
            "POST",
            "/api/assertions/invoker/introspect",
            token=token,
            payload={"assertion": assertion},
        )
        return body


@dataclass
class RunRequest:
    task_id: str
    task_title: str
    unit_ref: str
    unit_inputs: Dict[str, Any]
    options: Dict[str, Any]
    brief: Optional[str] = None
    secrets: Dict[str, str] = field(default_factory=dict)


@dataclass
class EngineRunResult:
    status: str  # "success" | "failed" | "cancelled"
    external_run_id: str
    summary: str
    logs: str = ""
    metadata: Dict[str, Any] = field(default_factory=dict)


class SemaphoreEngineAdapter:
    """Drives Ansible Semaphore UI REST API (/api/project/{projectId}/tasks)."""

    def __init__(
        self,
        *,
        base_url: str,
        project_id: str,
        default_api_token: str = "",
        poll_interval_sec: float = 1.0,
        max_wait_sec: float = 1800.0,
    ) -> None:
        self.base_url = base_url.rstrip("/")
        self.project_id = str(project_id)
        self.default_api_token = default_api_token
        self.poll_interval_sec = poll_interval_sec
        self.max_wait_sec = max_wait_sec

    def _client(self, req: RunRequest) -> HttpJsonClient:
        token = (
            req.secrets.get("deploySecret")
            or req.secrets.get("apiSecret")
            or self.default_api_token
        )
        return HttpJsonClient(self.base_url, default_token=token, timeout_sec=15.0)

    def run_unit(
        self,
        req: RunRequest,
        *,
        should_cancel: Callable[[], bool],
        on_progress: Callable[[str], None],
    ) -> EngineRunResult:
        if req.options.get("dryRun"):
            return EngineRunResult(
                status="success",
                external_run_id="dry-run",
                summary=f"Dry-run completed for unit {req.unit_ref}.",
                logs="dryRun=true; skipped Semaphore template execution.",
            )

        template_id = req.unit_inputs.get("templateId")
        if template_id is None:
            raise ValueError(f"unit {req.unit_ref!r} requires numeric input 'templateId'")

        env_vars: Dict[str, Any] = {
            "RELAYHALL_TASK_ID": req.task_id,
            "RELAYHALL_UNIT_REF": req.unit_ref,
        }
        for key, value in req.unit_inputs.items():
            if key in {"templateId", "deploySecret", "apiSecret", "inventoryLimit", "argumentsJson"}:
                continue
            env_vars[f"INPUT_{key.upper()}"] = value

        trigger_body: Dict[str, Any] = {
            "template_id": int(template_id),
            "message": f"RelayHall Task {req.task_id}: {req.task_title}",
            "environment": json.dumps(env_vars),
        }
        if req.unit_inputs.get("inventoryLimit"):
            trigger_body["limit"] = str(req.unit_inputs["inventoryLimit"])
        if req.unit_inputs.get("argumentsJson"):
            trigger_body["arguments"] = str(req.unit_inputs["argumentsJson"])

        client = self._client(req)
        _, created = client.request(
            "POST",
            f"/api/project/{self.project_id}/tasks",
            payload=trigger_body,
        )
        sem_task_id = str(created.get("id") or "")
        if not sem_task_id:
            raise RuntimeError("Semaphore did not return a task id")

        on_progress(f"Started Semaphore task #{sem_task_id} for template #{template_id}.")
        deadline = time.monotonic() + self.max_wait_sec
        last_status = ""
        while time.monotonic() < deadline:
            if should_cancel():
                self._stop_remote(client, sem_task_id)
                return EngineRunResult(
                    status="cancelled",
                    external_run_id=sem_task_id,
                    summary=f"Cancelled Semaphore task #{sem_task_id} after RelayHall Task stopped.",
                    logs="External cancellation observed before engine completion.",
                )

            _, status_body = client.request("GET", f"/api/project/{self.project_id}/tasks/{sem_task_id}")
            sem_status = str(status_body.get("status") or "").lower()
            if sem_status != last_status and sem_status:
                last_status = sem_status
                on_progress(f"Semaphore task #{sem_task_id} status: {sem_status}.")

            if sem_status == "success":
                return EngineRunResult(
                    status="success",
                    external_run_id=sem_task_id,
                    summary=f"Semaphore task #{sem_task_id} succeeded (template #{template_id}).",
                    logs=str(status_body.get("output") or ""),
                    metadata={"templateId": template_id, "semaphoreStatus": sem_status},
                )
            if sem_status in {"error", "failed"}:
                return EngineRunResult(
                    status="failed",
                    external_run_id=sem_task_id,
                    summary=f"Semaphore task #{sem_task_id} failed ({sem_status}).",
                    logs=str(status_body.get("output") or status_body.get("error") or ""),
                    metadata={"templateId": template_id, "semaphoreStatus": sem_status},
                )
            if sem_status in {"stopped", "cancelled"}:
                return EngineRunResult(
                    status="cancelled",
                    external_run_id=sem_task_id,
                    summary=f"Semaphore task #{sem_task_id} stopped ({sem_status}).",
                    logs=str(status_body.get("output") or ""),
                )

            time.sleep(self.poll_interval_sec)

        self._stop_remote(client, sem_task_id)
        return EngineRunResult(
            status="failed",
            external_run_id=sem_task_id,
            summary=f"Semaphore task #{sem_task_id} timed out after {self.max_wait_sec:.0f}s.",
        )

    def _stop_remote(self, client: HttpJsonClient, sem_task_id: str) -> None:
        try:
            client.request("POST", f"/api/project/{self.project_id}/tasks/{sem_task_id}/stop", payload={})
        except Exception as exc:  # noqa: BLE001 - best-effort remote stop
            LOG.warning("Failed to stop Semaphore task %s: %s", sem_task_id, exc)


@dataclass
class RunnerConfig:
    service_id: str = ""
    webhook_secret: str = ""
    mint_agent: bool = True
    claim_as_agent: bool = False
    warrant_id: Optional[str] = None
    approval_poll_timeout_sec: float = 0.0
    approval_poll_interval_sec: float = 2.0
    release_on_transient_failure: bool = False
    cursor_file: Optional[Path] = None
    secret_overrides: Dict[str, str] = field(default_factory=dict)
    allowed_group_ids: Tuple[str, ...] = ()
    require_invoker_assertion: bool = False
    introspect_before_execute: bool = False
    reject_stale_directory: bool = False
    invoker_assertion_ttl_sec: int = 60
    invoker_refusal_mode: str = "stuck"  # "stuck" | "skip"


class CursorTracker:
    """Thread-safe monotonic cursor store for at-least-once webhook + poll dedupe."""

    def __init__(self, initial_cursor: str = "0", cursor_file: Optional[Path] = None) -> None:
        self._lock = threading.Lock()
        self._cursor_file = cursor_file
        self._cursor = int(initial_cursor or "0")
        self._seen_event_cursors: set[int] = set()
        if cursor_file and cursor_file.exists():
            raw = cursor_file.read_text(encoding="utf-8").strip()
            if raw.isdigit():
                self._cursor = max(self._cursor, int(raw))

    @property
    def current(self) -> str:
        with self._lock:
            return str(self._cursor)

    def should_process(self, cursor_str: str) -> bool:
        val = int(cursor_str)
        with self._lock:
            if val in self._seen_event_cursors or val <= self._cursor:
                return False
            self._seen_event_cursors.add(val)
            return True

    def advance(self, cursor_str: str) -> None:
        val = int(cursor_str)
        with self._lock:
            if val > self._cursor:
                self._cursor = val
                if self._cursor_file:
                    self._cursor_file.parent.mkdir(parents=True, exist_ok=True)
                    self._cursor_file.write_text(f"{self._cursor}\n", encoding="utf-8")


class RunnerOrchestrator:
    """Coordinates RelayHall pull/mint/claim/stream/finish with an EngineAdapter."""

    def __init__(
        self,
        relayhall: RelayHallClient,
        engine: Any,
        config: RunnerConfig,
    ) -> None:
        self.relayhall = relayhall
        self.engine = engine
        self.config = config
        self.cursors = CursorTracker(cursor_file=config.cursor_file)
        self._active_tasks_lock = threading.Lock()
        self._active_tasks: set[str] = set()
        self._jwks_lock = threading.Lock()
        self._jwks_cache: Optional[Dict[str, Any]] = None

    def _resolve_profile_secrets(self, unit_inputs: Dict[str, Any]) -> Dict[str, str]:
        resolved: Dict[str, str] = {}
        for key in ("deploySecret", "apiSecret"):
            ref_name = unit_inputs.get(key)
            if isinstance(ref_name, str) and ref_name.strip():
                resolved[key] = resolve_secret_reference(ref_name.strip(), self.config.secret_overrides)
        return resolved

    @staticmethod
    def _extract_pack_token(pack: Dict[str, Any]) -> Tuple[Optional[str], Optional[str]]:
        onboarding = pack.get("onboarding") or {}
        credential = onboarding.get("credential") or {}
        token = pack.get("secretOnce") or credential.get("secretOnce")
        return (str(token) if token else None), onboarding.get("brief")

    def _obtain_actor_token(self, task_id: str, cursor_hint: str) -> Tuple[Optional[str], Optional[str]]:
        if not self.config.mint_agent:
            return None, None

        via = "warrant" if self.config.warrant_id or self.config.approval_poll_timeout_sec <= 0 else None
        resp = self.relayhall.mint_task_agent(
            task_id,
            via=via,
            warrant_id=self.config.warrant_id,
            label=f"runner-{cursor_hint}",
            idempotency_key=f"mint-{task_id}-{cursor_hint}",
        )
        pack = resp.get("pack")
        if pack:
            return self._extract_pack_token(pack)

        approval = resp.get("approval") or {}
        approval_id = str(approval.get("id") or "")
        if not approval_id or self.config.approval_poll_timeout_sec <= 0:
            raise RuntimeError(f"Agent mint returned pending approval {approval_id!r} with wait disabled")

        deadline = time.monotonic() + self.config.approval_poll_timeout_sec
        while time.monotonic() < deadline:
            try:
                collected = self.relayhall.collect_agent_mint(
                    approval_id,
                    idempotency_key=f"collect-{approval_id}",
                )
                pack = collected.get("pack") or {}
                bearer, brief = self._extract_pack_token(pack)
                if bearer:
                    return bearer, brief
            except RelayHallApiError as exc:
                if exc.status not in (409, 422):
                    raise
            time.sleep(self.config.approval_poll_interval_sec)

        raise TimeoutError(f"Timed out waiting to collect agent mint approval {approval_id}")

    def _is_externally_cancelled(self, task_id: str, actor_token: Optional[str]) -> bool:
        try:
            task = self.relayhall.get_task(task_id, token=actor_token)
            return str(task.get("status") or "").lower() in TERMINAL_OR_CANCELLED_STATUSES
        except RelayHallApiError as exc:
            return exc.status in (403, 404)

    def handle_webhook_bytes(
        self,
        raw_body: bytes,
        headers: Dict[str, str],
    ) -> Tuple[int, Dict[str, Any]]:
        """Handle an inbound signed RelayHall webhook HTTP POST synchronously."""
        lower_headers = {k.lower(): v for k, v in headers.items()}
        sig = lower_headers.get("x-relayhall-signature")
        if self.config.webhook_secret and not verify_webhook_signature(self.config.webhook_secret, raw_body, sig):
            return 401, {"ok": False, "error": "INVALID_SIGNATURE"}

        try:
            payload = json.loads(raw_body.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError):
            return 400, {"ok": False, "error": "INVALID_JSON"}

        plane = payload.get("plane")
        if plane != "work":
            return 202, {"ok": True, "ignored": True, "reason": "NON_WORK_PLANE"}

        processed: List[Dict[str, Any]] = []
        for event in payload.get("events") or []:
            ev_cursor = str(event.get("cursor") or "0")
            if not self.cursors.should_process(ev_cursor):
                continue
            if event.get("name") == "task.ready" and event.get("objectType") == "task":
                outcome = self.process_task(str(event.get("objectId")), cursor_hint=ev_cursor)
                processed.append({"taskId": event.get("objectId"), "cursor": ev_cursor, "outcome": outcome})
            self.cursors.advance(ev_cursor)

        if payload.get("cursor") and self.cursors.should_process(str(payload["cursor"])):
            self.cursors.advance(str(payload["cursor"]))

        return 200, {"ok": True, "processed": processed, "cursor": self.cursors.current}

    def reconcile_once(self) -> List[Dict[str, Any]]:
        """Pull authoritative cursor feed and execute any due ready tasks."""
        events, next_cursor = self.relayhall.poll_events(self.cursors.current)
        results: List[Dict[str, Any]] = []
        for event in events:
            ev_cursor = str(event.get("cursor") or "0")
            if not self.cursors.should_process(ev_cursor):
                continue
            if event.get("name") == "task.ready" and event.get("objectType") == "task":
                outcome = self.process_task(str(event.get("objectId")), cursor_hint=ev_cursor)
                results.append({"taskId": event.get("objectId"), "cursor": ev_cursor, "outcome": outcome})
            self.cursors.advance(ev_cursor)
        self.cursors.advance(next_cursor)
        return results

    def process_task(self, task_id: str, *, cursor_hint: str = "0") -> str:
        """Execute one ready Task end-to-end; returns an outcome label."""
        with self._active_tasks_lock:
            if task_id in self._active_tasks:
                return "already_running"
            self._active_tasks.add(task_id)

        try:
            return self._run_task_lifecycle(task_id, cursor_hint)
        finally:
            with self._active_tasks_lock:
                self._active_tasks.discard(task_id)

    def _run_task_lifecycle(self, task_id: str, cursor_hint: str) -> str:
        task = self.relayhall.get_task(task_id)
        status = str(task.get("status") or "").lower()
        if status != "todo" or task.get("autoStart") is False or task.get("blocked") is True:
            return f"skipped_status_{status or 'unknown'}"
        if self.config.service_id and str(task.get("executionServiceId") or "") != self.config.service_id:
            return "skipped_unassigned"
        if task.get("executionNeedsAdjustment") is True:
            return "skipped_needs_adjustment"

        profile = dict(task.get("executionProfile") or {})
        unit_ref = str(profile.get("unitRef") or "").strip()
        if not unit_ref:
            return "skipped_missing_unit_ref"
        unit_inputs = dict(profile.get("unitInputs") or {})
        options = dict(profile.get("options") or {})

        lifecycle = task.get("lifecycleAccess") or {}
        epoch = ((lifecycle.get("claim") or {}).get("expectedAssignmentEpoch"))

        verified_assertion_token: Optional[str] = None
        if self.config.require_invoker_assertion or self.config.allowed_group_ids:
            service_id = self.config.service_id or str(task.get("executionServiceId") or "").strip()
            raw_dv = task.get("executionDescriptorVersion")
            if raw_dv is None:
                raw_dv = profile.get("descriptorVersion")
            expected_dv = int(raw_dv) if raw_dv is not None else None
            try:
                verified_assertion_token, _claims = self._pull_and_verify_invoker(
                    task_id=task_id,
                    expected_service_id=service_id,
                    expected_unit_ref=unit_ref,
                    expected_descriptor_version=expected_dv,
                    expected_inputs_hash=canonical_unit_inputs_hash(unit_inputs),
                )
            except InvokerVerificationError as exc:
                return self._handle_invoker_refusal(task_id, exc.code, epoch=epoch)
            except RelayHallApiError as exc:
                return self._handle_invoker_refusal(task_id, exc.code, epoch=epoch)

        actor_token: Optional[str] = None
        brief: Optional[str] = None
        claimant_token: Optional[str] = None

        if self.config.mint_agent and self.config.claim_as_agent:
            actor_token, brief = self._obtain_actor_token(task_id, cursor_hint)
            claimant_token = actor_token

        try:
            claim_resp = self.relayhall.claim_task(
                task_id,
                expected_assignment_epoch=None if claimant_token else epoch,
                token=claimant_token,
            )
            LOG.info("Claimed task %s (%s)", task_id, (claim_resp.get("claim") or {}).get("outcome"))
        except RelayHallApiError as exc:
            if exc.status == 409:
                LOG.info("Task %s claim refused (409 %s); skipping", task_id, exc.code)
                return f"claim_conflict_{exc.code}"
            raise

        if verified_assertion_token and self.config.introspect_before_execute:
            try:
                intro = self.relayhall.introspect_invoker_assertion(verified_assertion_token)
                if not intro.get("active"):
                    reason = str(intro.get("reason") or "INVOKER_INACTIVE")
                    self._fail_task_zero_leak(
                        task_id,
                        reason,
                        actor_token=actor_token,
                        claimant_token=claimant_token,
                    )
                    return f"refused_invoker_{reason}"
            except RelayHallApiError as exc:
                self._fail_task_zero_leak(
                    task_id,
                    exc.code,
                    actor_token=actor_token,
                    claimant_token=claimant_token,
                )
                return f"refused_invoker_{exc.code}"

        if self.config.mint_agent and not self.config.claim_as_agent:
            actor_token, brief = self._obtain_actor_token(task_id, cursor_hint)

        try:
            secrets = self._resolve_profile_secrets(unit_inputs)
        except ValueError as exc:
            self._fail_task(task_id, str(exc), actor_token=actor_token, claimant_token=claimant_token)
            return "failed_missing_secret"

        secret_values = list(secrets.values())
        step_counter = [0]

        def post_progress(msg: str) -> None:
            step_counter[0] += 1
            safe_msg = sanitize_diagnostic(msg, secret_values)
            self.relayhall.stream_note(
                task_id,
                safe_msg,
                token=actor_token,
                idempotency_key=f"stream-{task_id}-{cursor_hint}-{step_counter[0]}",
            )

        run_req = RunRequest(
            task_id=task_id,
            task_title=str(task.get("title") or task_id),
            unit_ref=unit_ref,
            unit_inputs=unit_inputs,
            options=options,
            brief=brief,
            secrets=secrets,
        )

        try:
            result = self.engine.run_unit(
                run_req,
                should_cancel=lambda: self._is_externally_cancelled(task_id, actor_token),
                on_progress=post_progress,
            )
        except Exception as exc:  # noqa: BLE001
            self._fail_task(
                task_id,
                sanitize_diagnostic(f"Workflow engine error: {exc}", secret_values),
                actor_token=actor_token,
                claimant_token=claimant_token,
            )
            return "failed_exception"

        if result.status == "cancelled":
            if not self._is_externally_cancelled(task_id, actor_token):
                self.relayhall.stream_note(
                    task_id,
                    sanitize_diagnostic(result.summary, secret_values),
                    token=actor_token,
                    idempotency_key=f"cancel-{task_id}-{cursor_hint}",
                )
            return "cancelled"

        if result.status != "success":
            self._fail_task(
                task_id,
                sanitize_diagnostic(f"{result.summary}\n{result.logs}".strip(), secret_values),
                actor_token=actor_token,
                claimant_token=claimant_token,
            )
            return "failed_engine"

        if self._is_externally_cancelled(task_id, actor_token):
            return "cancelled_before_finish"

        safe_summary = sanitize_diagnostic(result.summary, secret_values)
        safe_logs = sanitize_diagnostic(result.logs or "(no output captured)", secret_values)
        report = self.relayhall.create_report(
            title=f"{unit_ref}: {task.get('title') or task_id}",
            summary=safe_summary,
            content=(
                f"## Workflow Execution Report\n\n"
                f"- **Unit:** `{unit_ref}`\n"
                f"- **External Run:** `{result.external_run_id}`\n"
                f"- **Outcome:** `{result.status}`\n\n"
                f"### Output\n\n```\n{safe_logs}\n```\n"
            ),
            task_id=task_id,
            project_id=task.get("projectId"),
            token=actor_token,
            idempotency_key=f"report-{task_id}-{cursor_hint}",
        )
        # TaskElementService.assertFinishable enforces claimant_principal_id === actor.principalId
        self.relayhall.finish_task(
            task_id,
            handover=safe_summary,
            report_id=str(report["id"]),
            token=claimant_token,
        )
        return "finished_review"

    def _get_jwks(self, *, refresh: bool = False) -> Dict[str, Any]:
        with self._jwks_lock:
            if self._jwks_cache is None or refresh:
                self._jwks_cache = self.relayhall.get_assertion_jwks()
            return self._jwks_cache

    def _pull_and_verify_invoker(
        self,
        *,
        task_id: str,
        expected_service_id: str,
        expected_unit_ref: str,
        expected_descriptor_version: Optional[int],
        expected_inputs_hash: str,
    ) -> Tuple[str, Dict[str, Any]]:
        if not expected_service_id:
            raise InvokerVerificationError("INVOKER_AUDIENCE_MISSING", "Runner service id is required for assertion check")

        req_nonce = f"sem-{uuid.uuid4().hex}"
        pulled = self.relayhall.pull_invoker_assertion(
            task_id,
            ttl_seconds=self.config.invoker_assertion_ttl_sec,
            request_id=req_nonce,
        )
        token = str(pulled.get("assertion") or "")
        jwks = self._get_jwks(refresh=False)
        try:
            claims = verify_invoker_assertion(
                token,
                jwks=jwks,
                expected_service_id=expected_service_id,
                expected_task_id=task_id,
                expected_unit_ref=expected_unit_ref,
                expected_descriptor_version=expected_descriptor_version,
                expected_inputs_hash=expected_inputs_hash,
                expected_nonce=req_nonce,
                reject_stale_directory=self.config.reject_stale_directory,
            )
        except InvokerVerificationError as exc:
            if exc.code != "INVOKER_ASSERTION_UNKNOWN_KEY":
                raise
            jwks = self._get_jwks(refresh=True)
            claims = verify_invoker_assertion(
                token,
                jwks=jwks,
                expected_service_id=expected_service_id,
                expected_task_id=task_id,
                expected_unit_ref=expected_unit_ref,
                expected_descriptor_version=expected_descriptor_version,
                expected_inputs_hash=expected_inputs_hash,
                expected_nonce=req_nonce,
                reject_stale_directory=self.config.reject_stale_directory,
            )

        check_allowed_groups(claims, self.config.allowed_group_ids)

        if self.config.introspect_before_execute:
            intro = self.relayhall.introspect_invoker_assertion(token)
            if not intro.get("active"):
                reason = str(intro.get("reason") or "INVOKER_INACTIVE")
                raise InvokerVerificationError(reason, "Invoker assertion failed live Core introspection")

        return token, claims

    def _handle_invoker_refusal(self, task_id: str, code: str, *, epoch: Optional[str]) -> str:
        LOG.info("Refused task %s execution (%s)", task_id, code)
        if self.config.invoker_refusal_mode == "skip":
            return f"refused_invoker_{code}"
        try:
            self.relayhall.claim_task(task_id, expected_assignment_epoch=epoch)
        except RelayHallApiError as exc:
            if exc.status == 409:
                return f"claim_conflict_{exc.code}"
            raise
        self._fail_task_zero_leak(task_id, code, actor_token=None, claimant_token=None)
        return f"refused_invoker_{code}"

    def _fail_task_zero_leak(
        self,
        task_id: str,
        code: str,
        *,
        actor_token: Optional[str],
        claimant_token: Optional[str],
    ) -> None:
        # Deliberately omit group UUIDs, configured allowlists, and invoker handles/subjects.
        safe_note = "Execution refused: caller does not satisfy runner authorization requirements."
        if code in {"INVOKER_STALE", "EXPIRED", "NOT_YET_VALID", "DIRECTORY_STALE", "INVOKER_DISABLED", "INVOKER_NONE", "TASK_DISARMED"}:
            safe_note = f"Execution refused before launch ({code}). Re-arm the Task to refresh authorization."
        self._fail_task(task_id, safe_note, actor_token=actor_token, claimant_token=claimant_token)

    def _fail_task(
        self,
        task_id: str,
        diagnostic: str,
        *,
        actor_token: Optional[str],
        claimant_token: Optional[str],
    ) -> None:
        try:
            self.relayhall.stream_note(
                task_id,
                diagnostic,
                token=actor_token,
                idempotency_key=f"fail-{task_id}-{int(time.time())}",
            )
        except Exception as exc:  # noqa: BLE001
            LOG.warning("Failed to append diagnostic note to %s: %s", task_id, exc)

        if self.config.release_on_transient_failure:
            self.relayhall.release_task(task_id, token=claimant_token)
        else:
            self.relayhall.mark_task_stuck(task_id, token=claimant_token)


def make_webhook_server(host: str, port: int, orchestrator: RunnerOrchestrator) -> ThreadingHTTPServer:
    """Create a multi-threaded HTTP webhook receiver bound to `orchestrator`."""

    class Handler(BaseHTTPRequestHandler):
        def do_POST(self) -> None:  # noqa: N802
            if self.path.rstrip("/") not in ("", "/relayhall/webhook", "/webhook"):
                self._send_json(404, {"ok": False, "error": "NOT_FOUND"})
                return
            length = int(self.headers.get("Content-Length") or "0")
            raw_body = self.rfile.read(length)
            headers = {k: v for k, v in self.headers.items()}
            status, body = orchestrator.handle_webhook_bytes(raw_body, headers)
            self._send_json(status, body)

        def _send_json(self, status: int, body: Dict[str, Any]) -> None:
            encoded = json.dumps(body).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(encoded)))
            self.end_headers()
            self.wfile.write(encoded)

        def log_message(self, fmt: str, *args: Any) -> None:
            LOG.debug("webhook: " + fmt, *args)

    return ThreadingHTTPServer((host, port), Handler)


def _env(name: str, default: str = "") -> str:
    return os.environ.get(name, default).strip()


def build_cli() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(description="RelayHall reference workflow runner Connector (Semaphore UI)")
    sub = p.add_subparsers(dest="command", required=True)

    reg = sub.add_parser("register", help="Register the Connector and publish its workflow units")
    reg.add_argument("--slug", default="semaphore-runner")
    reg.add_argument("--name", default="Semaphore Workflow Runner")
    reg.add_argument("--dry-run", action="store_true")

    run = sub.add_parser("run", help="Start webhook listener and/or poll reconciliation loop")
    run.add_argument("--listen", default="127.0.0.1:8787", help="Webhook host:port (empty to run poll-only)")
    run.add_argument("--poll-interval", type=float, default=30.0, help="Authoritative /events reconcile interval")
    run.add_argument("--service-id", default=_env("RELAYHALL_SERVICE_ID"))
    run.add_argument("--no-mint-agent", action="store_true", help="Act with Connector credential instead of minting an Agent")
    run.add_argument("--claim-as-agent", action="store_true", help="Mint Agent before claiming so the Agent acts as claimant (requires Warrant tasks:write)")
    run.add_argument("--warrant-id", default=_env("RELAYHALL_WARRANT_ID") or None)
    run.add_argument("--cursor-file", default=_env("RELAYHALL_CURSOR_FILE") or None)
    run.add_argument(
        "--allowed-group-id",
        action="append",
        dest="allowed_group_ids",
        default=None,
        help="Allowed RelayHall Group UUID (repeatable, or set RELAYHALL_ALLOWED_GROUP_IDS)",
    )
    run.add_argument(
        "--require-invoker-assertion",
        action="store_true",
        default=_env("RELAYHALL_REQUIRE_INVOKER_ASSERTION").lower() in ("1", "true", "yes"),
        help="Require and verify Core rh-invoker-assertion+jwt before running",
    )
    run.add_argument(
        "--introspect-invoker",
        action="store_true",
        default=_env("RELAYHALL_INTROSPECT_INVOKER").lower() in ("1", "true", "yes"),
        help="Also call POST /api/assertions/invoker/introspect right before launch",
    )
    run.add_argument(
        "--reject-stale-directory",
        action="store_true",
        default=_env("RELAYHALL_REJECT_STALE_DIRECTORY").lower() in ("1", "true", "yes"),
        help="Fail closed when signed statement reports dstale=true",
    )
    run.add_argument(
        "--invoker-refusal-mode",
        choices=("stuck", "skip"),
        default=_env("RELAYHALL_INVOKER_REFUSAL_MODE", "stuck"),
        help="When caller is unauthorized: mark task stuck with zero-leak note or skip without claiming",
    )
    run.add_argument("--once", action="store_true", help="Run one poll reconciliation cycle and exit")
    return p


def main(argv: Optional[List[str]] = None) -> int:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")
    args = build_cli().parse_args(argv)

    relayhall_url = _env("RELAYHALL_URL")
    connector_token = _env("RELAYHALL_CONNECTOR_TOKEN")
    if not relayhall_url or not connector_token:
        print("RELAYHALL_URL and RELAYHALL_CONNECTOR_TOKEN are required", file=sys.stderr)
        return 2

    client = RelayHallClient(relayhall_url, connector_token)

    if args.command == "register":
        res = client.register_connector(slug=args.slug, name=args.name, dry_run=args.dry_run)
        print(json.dumps(res, indent=2))
        return 0

    semaphore_url = _env("SEMAPHORE_URL", "https://semaphore.example.com")
    semaphore_project = _env("SEMAPHORE_PROJECT_ID", "1")
    engine = SemaphoreEngineAdapter(base_url=semaphore_url, project_id=semaphore_project)
    raw_groups: List[str] = []
    if _env("RELAYHALL_ALLOWED_GROUP_IDS"):
        raw_groups.extend(part.strip() for part in _env("RELAYHALL_ALLOWED_GROUP_IDS").split(",") if part.strip())
    if args.allowed_group_ids:
        raw_groups.extend(part.strip() for part in args.allowed_group_ids if part.strip())
    allowed_groups = tuple(dict.fromkeys(g.lower() for g in raw_groups))

    config = RunnerConfig(
        service_id=args.service_id,
        webhook_secret=_env("RELAYHALL_WEBHOOK_SECRET"),
        mint_agent=not args.no_mint_agent,
        claim_as_agent=args.claim_as_agent,
        warrant_id=args.warrant_id,
        cursor_file=Path(args.cursor_file) if args.cursor_file else None,
        allowed_group_ids=allowed_groups,
        require_invoker_assertion=bool(args.require_invoker_assertion or allowed_groups),
        introspect_before_execute=bool(args.introspect_invoker),
        reject_stale_directory=bool(args.reject_stale_directory),
        invoker_refusal_mode=args.invoker_refusal_mode,
    )
    orchestrator = RunnerOrchestrator(client, engine, config)

    if args.once:
        outcomes = orchestrator.reconcile_once()
        print(json.dumps({"outcomes": outcomes, "cursor": orchestrator.cursors.current}, indent=2))
        return 0

    stop_event = threading.Event()
    signal.signal(signal.SIGTERM, lambda *_: stop_event.set())
    signal.signal(signal.SIGINT, lambda *_: stop_event.set())

    server: Optional[ThreadingHTTPServer] = None
    if args.listen:
        host, port_s = args.listen.rsplit(":", 1)
        server = make_webhook_server(host, int(port_s), orchestrator)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        LOG.info("Listening for RelayHall work webhooks on http://%s:%s/relayhall/webhook", host, port_s)

    while not stop_event.is_set():
        try:
            orchestrator.reconcile_once()
        except Exception as exc:  # noqa: BLE001
            LOG.warning("Feed reconcile error (preserving cursor %s): %s", orchestrator.cursors.current, exc)
        stop_event.wait(args.poll_interval)

    if server:
        server.shutdown()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
