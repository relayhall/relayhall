"""The connector's loopback OTLP/HTTP relay and `relayhall connector telemetry on | off | status` (telemetry design
S-B sections 3.1 and 4, slices S-B1 and S-B2; design v3 section 3.1, E961).

What these pin:
 - the relay listens on 127.0.0.1 only and answers OTLP/HTTP logs under `/<path secret>/v1/logs` alone; any other
   path, method or secret (or a relay switched off since) is a 404 with no body;
 - it takes JSON or protobuf up to 4 MiB, answers the empty OTLP success, and a 503 with Retry-After when its 8 MiB
   queue is full; it refuses a compressed body and an unknown media type;
 - it forwards under the connector's token to POST /api/telemetry/otlp/v1/logs, joins JSON exports within 1 MiB
   and 1000 records, sends protobuf one by one, and follows the board's answers (429 waits and resends, a 5xx or
   no answer is tried three times, a 4xx is dropped under the board's code); it keeps counts and codes only;
 - a port in use never moves it (RELAY_PORT_IN_USE);
 - `telemetry on` writes exactly the four managed keys into Claude Code's user settings `env`, never
   OTEL_LOG_USER_PROMPTS, refuses a file that already sets an export key it did not write (naming the key, never
   its value; nothing changed), keeps the path secret out of connector.json and every output, and rotates it when
   run again; `off` removes exactly what `on` wrote (a key changed since stays and is named) and restores the file;
   both are idempotent; `status` writes nothing;
 - Codex is refused as not yet supported (exit 3, nothing changed), Antigravity too, and an unknown
   harness fails closed;
 - VS Code requires explicit opt-in and a live board policy declaring vscode, only accepts metrics,
   and never puts the connector bearer in settings, the harness environment, or command output;
 - `connector run` serves the relay with or without the ring; uninstall removes the keys.
"""
import hashlib
import io
import json
import re
import socket
import threading
import time
from email.message import Message
import urllib.error
import urllib.request
from pathlib import Path

import pytest

import relayhall_connector as connector
import relayhall_connector_relay as relay_module
from connector_testkit import HANDLE, TOKEN, StubBoard, make_runtime, output, run_verb

SECRET = "A" * 21 + "b" * 21 + "_"
CANARY = "canary-value-0f3a-must-not-print"


@pytest.fixture
def board():
    with StubBoard() as stub:
        stub.otlp = []
        stub.otlp_answers = []

        def routes(method, path, headers, body):
            if method == "GET" and path == "/api/connectors/setup" and hasattr(stub, "setup"):
                assert headers.get("Authorization") == f"Bearer {TOKEN}"
                return 200, stub.setup
            if method == "POST" and path in tuple(route for route, _ in relay_module.SIGNALS.values()):
                stub.otlp.append({"path": path, "headers": headers, "body": body})
                if stub.otlp_answers:
                    return stub.otlp_answers.pop(0)
                encoding = headers.get("Content-Type")
                return 200, (b"{}" if encoding == relay_module.JSON_TYPE else b""), encoding
            return None
        stub.routes = routes
        yield stub


def installed(tmp_path, board, harness="claude-code"):
    rt = make_runtime(tmp_path, board)
    rt.opener = None
    assert run_verb(rt, ["install", "--harness", harness, "--board", board.origin, "--name", HANDLE]) == 0, output(rt)
    rt.stdout.truncate(0)
    rt.stdout.seek(0)
    rt.stderr.truncate(0)
    rt.stderr.seek(0)
    return rt


def settings_file(rt):
    return Path(rt.environ["USERPROFILE"]) / ".claude" / "settings.json"


def manifest(rt):
    return connector.load_manifest(rt, HANDLE)


def manifest_text(rt):
    return (connector.state_dir(rt, HANDLE) / connector.MANIFEST).read_text(encoding="utf-8")


def snapshot(root):
    return {str(p): p.read_bytes() for p in Path(root).rglob("*") if p.is_file()}


def export(records=1, marker="x"):
    return {"resourceLogs": [{"resource": {"attributes": []}, "scopeLogs": [
        {"scope": {"name": "s"}, "logRecords": [{"body": {"stringValue": f"{marker}{i}"}} for i in range(records)]}]}]}


def post(port, path, body=b"{}", content_type="application/json", method="POST", headers=None):
    request = urllib.request.Request(f"http://127.0.0.1:{port}{path}", data=body if method == "POST" else None,
                                     method=method)
    if content_type:
        request.add_header("Content-Type", content_type)
    for key, value in (headers or {}).items():
        request.add_header(key, value)
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    try:
        with opener.open(request, timeout=10) as response:
            return response.status, response.read(), dict(response.headers)
    except urllib.error.HTTPError as error:
        return error.code, error.read(), dict(error.headers)


def make_relay(board, tmp_path, digest=None, interval=3600.0, **kwargs):
    current = {"digest": hashlib.sha256(SECRET.encode()).hexdigest() if digest is None else digest}
    relay = relay_module.Relay(relay_module.free_port(), lambda: current["digest"], board.origin, lambda: TOKEN,
                               state_path=tmp_path / "relay-state.json", interval=interval, **kwargs)
    relay.current = current
    relay.waits = []
    relay._wait = relay.waits.append  # retries and back-off are recorded, never slept
    return relay


@pytest.fixture
def relay(board, tmp_path):
    started = make_relay(board, tmp_path).start()
    yield started
    started.stop()


LOGS = f"/{SECRET}/v1/logs"


# ── the listener ───────────────────────────────────────────────────────────────

def test_the_relay_listens_on_the_loopback_only(relay):
    host, port = relay.server.server_address[:2]
    assert (host, port) == ("127.0.0.1", relay.port)


@pytest.mark.parametrize("path, method", [
    ("/", "POST"), ("/v1/logs", "POST"), (f"/{SECRET}/v1/traces", "POST"), (f"/{SECRET}/v1/metrics", "POST"),
    (f"/{SECRET}/v1/logs/", "POST"), (f"/{SECRET}/v1/logs?x=1", "POST"), (f"/{SECRET[:-1]}x/v1/logs", "POST"),
    (f"/{SECRET}x/v1/logs", "POST"), (f"/{SECRET}/{SECRET}/v1/logs", "POST"), (LOGS, "GET"), (LOGS, "PUT"),
    (LOGS, "DELETE")])
def test_anything_but_the_secret_logs_path_is_a_404_with_no_body(relay, path, method):
    status, body, _ = post(relay.port, path, json.dumps(export()).encode(), method=method)
    assert (status, body) == (404, b"")
    assert relay.queue == [] and relay.counts["received"] == 0


def test_a_relay_switched_off_since_it_started_answers_404(relay):
    relay.current["digest"] = None
    assert post(relay.port, LOGS, json.dumps(export()).encode())[:2] == (404, b"")
    relay.current["digest"] = hashlib.sha256(b"another-secret").hexdigest()
    assert post(relay.port, LOGS, json.dumps(export()).encode())[:2] == (404, b"")
    assert relay.counts["received"] == 0


def test_json_and_protobuf_exports_get_the_empty_otlp_success(relay):
    status, body, headers = post(relay.port, LOGS, json.dumps(export()).encode())
    assert (status, body, headers.get("Content-Type")) == (200, b"{}", "application/json")
    status, body, headers = post(relay.port, LOGS, b"\x0a\x00", content_type="application/x-protobuf")
    assert (status, body, headers.get("Content-Type")) == (200, b"", "application/x-protobuf")
    assert relay.counts["received"] == 2 and len(relay.queue) == 2


@pytest.mark.parametrize("content_type, extra, status", [
    ("text/plain", {}, 415), (None, {}, 415), ("application/json", {"Content-Encoding": "gzip"}, 415)])
def test_an_export_the_relay_cannot_forward_unread_is_refused(relay, content_type, extra, status):
    assert post(relay.port, LOGS, b"{}", content_type=content_type, headers=extra)[0] == status
    assert relay.queue == []


def test_an_export_over_four_mebibytes_is_refused(relay):
    big = b"x" * (relay_module.MAX_REQUEST_BYTES + 1)
    try:
        status = post(relay.port, LOGS, big, content_type="application/x-protobuf")[0]
    except (ConnectionError, urllib.error.URLError):
        status = 413  # the relay may close before the client finished sending
    assert status == 413 and relay.queue == []
    assert post(relay.port, LOGS, b"x" * relay_module.MAX_REQUEST_BYTES, content_type="application/x-protobuf")[0] \
        == 200


def test_a_full_queue_answers_503_with_retry_after(relay, monkeypatch):
    monkeypatch.setattr(relay_module, "QUEUE_MAX_BYTES", 10)
    assert post(relay.port, LOGS, b"12345678", content_type="application/x-protobuf")[0] == 200
    status, body, headers = post(relay.port, LOGS, b"12345678", content_type="application/x-protobuf")
    assert (status, body, headers.get("Retry-After")) == (503, b"", "5")
    assert len(relay.queue) == 1 and relay.counts["refused"] == {"QUEUE_FULL": 1}


def test_a_port_in_use_never_moves_the_relay(board, tmp_path):
    with socket.socket() as taken:
        taken.bind(("127.0.0.1", 0))
        taken.listen(1)
        relay = make_relay(board, tmp_path)
        relay.port = taken.getsockname()[1]
        with pytest.raises(relay_module.RelayError) as caught:
            relay.start()
    assert caught.value.code == "RELAY_PORT_IN_USE"
    assert json.loads((tmp_path / "relay-state.json").read_text())["status"] == "RELAY_PORT_IN_USE"


# ── forwarding ─────────────────────────────────────────────────────────────────

def test_json_exports_are_joined_into_one_request_under_the_connectors_token(relay, board):
    for marker in ("a", "b", "c"):
        assert post(relay.port, LOGS, json.dumps(export(2, marker)).encode())[0] == 200
    assert relay.forward_once() is True
    assert len(board.otlp) == 1
    sent = board.otlp[0]
    assert sent["headers"]["Authorization"] == f"Bearer {TOKEN}"
    assert sent["headers"]["Content-Type"] == "application/json"
    joined = json.loads(sent["body"])
    assert joined == {"resourceLogs": export(2, "a")["resourceLogs"] + export(2, "b")["resourceLogs"]
                      + export(2, "c")["resourceLogs"]}
    assert (relay.counts["forwarded"], relay.counts["joined"], relay.counts["batches"]) == (3, 2, 1)
    assert relay.forward_once() is False and len(board.otlp) == 1


def test_protobuf_exports_go_one_by_one_and_bytes_as_received(relay, board):
    first, second = b"\x0a\x03abc", b"\x0a\x03def"
    for body in (first, second):
        post(relay.port, LOGS, body, content_type="application/x-protobuf")
    relay.forward_once()
    relay.forward_once()
    assert [s["body"] for s in board.otlp] == [first, second]
    assert {s["headers"]["Content-Type"] for s in board.otlp} == {"application/x-protobuf"}


def test_a_join_stays_within_one_thousand_records(relay, board):
    for count in (600, 600):
        post(relay.port, LOGS, json.dumps(export(count)).encode())
    relay.forward_once()
    assert relay_module.count_records(json.loads(board.otlp[0]["body"])) == 600
    relay.forward_once()
    assert len(board.otlp) == 2


def test_a_join_stays_within_one_mebibyte(relay, board):
    half = relay_module.MAX_FORWARD_BYTES // 2 + 10
    for marker in ("a", "b"):
        document = export(1, marker)
        document["resourceLogs"][0]["scopeLogs"][0]["logRecords"][0]["body"]["stringValue"] = marker * half
        post(relay.port, LOGS, json.dumps(document).encode())
    relay.forward_once()
    relay.forward_once()
    assert len(board.otlp) == 2 and all(len(s["body"]) <= relay_module.MAX_FORWARD_BYTES for s in board.otlp)


def test_an_export_that_is_not_plain_otlp_json_goes_alone_and_unchanged(relay, board):
    odd = b'{"resourceLogs": [], "extra": 1}'
    post(relay.port, LOGS, json.dumps(export()).encode())
    post(relay.port, LOGS, odd)
    post(relay.port, LOGS, json.dumps(export()).encode())
    for _ in range(3):
        relay.forward_once()
    assert [s["body"] for s in board.otlp][1] == odd and len(board.otlp) == 3


def test_a_429_waits_its_retry_after_and_resends_the_same_batch(relay, board):
    board.otlp_answers = [(429, {"code": 8, "rhCode": "RATE_LIMITED"}, "application/json", {"Retry-After": "2"})]
    post(relay.port, LOGS, json.dumps(export()).encode())
    relay.forward_once()
    assert len(board.otlp) == 2 and board.otlp[0]["body"] == board.otlp[1]["body"]
    assert relay.waits == [2] and relay.counts["forwarded"] == 1 and relay.counts["dropped"] == {}


def test_a_board_that_keeps_failing_is_tried_three_times_then_the_batch_is_dropped(relay, board):
    board.otlp_answers = [(503, {"rhCode": "X"}), (502, None), (500, None)]
    post(relay.port, LOGS, json.dumps(export()).encode())
    relay.forward_once()
    assert len(board.otlp) == 3 and relay.counts["dropped"] == {"HTTP_500": 1} and relay.counts["forwarded"] == 0
    assert relay.queue == []  # nothing is spooled


@pytest.mark.parametrize("answer, code", [
    ((403, {"code": 7, "rhCode": "OTLP_PRODUCT_NOT_DECLARED"}), "OTLP_PRODUCT_NOT_DECLARED"),
    ((400, {"code": 3, "rhCode": "OTLP_DECODE_FAILED"}), "OTLP_DECODE_FAILED"),
    ((401, {"error": "Unauthorized"}), "HTTP_401"),
    ((403, {"rhCode": "not a code; " + CANARY}), "HTTP_403")])
def test_a_refusal_is_dropped_under_the_boards_code_and_never_retried(relay, board, answer, code):
    board.otlp_answers = [answer]
    post(relay.port, LOGS, json.dumps(export()).encode())
    relay.forward_once()
    assert len(board.otlp) == 1 and relay.counts["dropped"] == {code: 1} and relay.waits == []
    assert CANARY not in json.dumps(relay_module.read_state(relay.state_path.parent))


def test_an_unreachable_board_is_tried_three_times(board, tmp_path):
    relay = make_relay(board, tmp_path)
    relay.board = "http://127.0.0.1:9"
    relay._bearer = TOKEN
    relay.accept("application/json", json.dumps(export()).encode())
    relay.forward_once()
    assert relay.counts["dropped"] == {"BOARD_UNAVAILABLE": 1} and len(relay.waits) == 2


def test_the_relay_keeps_counts_and_codes_only(relay, board, tmp_path):
    post(relay.port, LOGS, json.dumps(export(1, CANARY)).encode())
    relay.forward_once()
    state_text = (tmp_path / "relay-state.json").read_text()
    state = json.loads(state_text)
    assert (state["forwarded"], state["status"], state["port"]) == (1, "listening", relay.port)
    for secret in (SECRET, TOKEN, TOKEN.split(".", 1)[1], CANARY):
        assert secret not in state_text
    assert [p.name for p in tmp_path.iterdir() if p.is_file()] == ["relay-state.json"]  # no spool


# ── the board's partial success (card 8da753a7) ─────────────────────────────────

def _varint(value):
    out = bytearray()
    while True:
        byte = value & 0x7F
        value >>= 7
        out.append(byte | (0x80 if value else 0))
        if not value:
            return bytes(out)


def protobuf_partial(rejected, message):
    """An ExportLogsServiceResponse as the board encodes it (otlpSuccessBody): field 1 { 1: count, 2: message }."""
    text = message.encode()
    inner = (b"\x08" + _varint(rejected) if rejected else b"") + (b"\x12" + _varint(len(text)) + text if text else b"")
    return b"\x0a" + _varint(len(inner)) + inner


def test_a_protobuf_partial_success_is_counted_by_the_boards_codes(relay, board, tmp_path):
    board.otlp_answers.append((200, protobuf_partial(7, "5 OTLP_PRODUCT_NOT_DECLARED; 2 OTLP_CHANNEL_NOT_TRANSLATED"),
                               relay_module.PROTOBUF))
    post(relay.port, LOGS, b"\x0a\x00", content_type="application/x-protobuf")
    relay.forward_once()
    assert relay.counts["forwarded"] == 1 and relay.counts["dropped"] == {}
    assert relay.counts["rejectedRecords"] == 7
    assert relay.counts["rejectedBy"] == {"OTLP_PRODUCT_NOT_DECLARED": 5, "OTLP_CHANNEL_NOT_TRANSLATED": 2}
    state = json.loads((tmp_path / "relay-state.json").read_text())
    assert state["rejectedRecords"] == 7 and state["rejectedBy"] == relay.counts["rejectedBy"]
    line = relay_module.state_line(tmp_path)
    assert "7 record(s) the board did not keep (OTLP_PRODUCT_NOT_DECLARED 5, OTLP_CHANNEL_NOT_TRANSLATED 2)" in line


def test_a_json_partial_success_is_counted_by_the_boards_codes(relay, board):
    board.otlp_answers.append((200, json.dumps({"partialSuccess": {
        "rejectedLogRecords": "3", "errorMessage": "3 OTLP_PRODUCT_NOT_DECLARED"}}).encode(), relay_module.JSON_TYPE))
    post(relay.port, LOGS, json.dumps(export(3)).encode())
    relay.forward_once()
    assert relay.counts["rejectedRecords"] == 3
    assert relay.counts["rejectedBy"] == {"OTLP_PRODUCT_NOT_DECLARED": 3}


def test_a_full_success_counts_no_rejection_for_either_encoding(relay, board):
    post(relay.port, LOGS, b"\x0a\x00", content_type="application/x-protobuf")
    post(relay.port, LOGS, json.dumps(export()).encode())
    relay.forward_once()
    relay.forward_once()
    assert relay.counts["forwarded"] == 2
    assert (relay.counts["rejectedRecords"], relay.counts["rejectedBy"]) == (0, {})


def test_a_refusal_message_without_codes_is_counted_unnamed_so_the_counts_add_up(relay, board):
    board.otlp_answers.append((200, protobuf_partial(4, "1 OTLP_NO_TRANSLATION; three were bad"), relay_module.PROTOBUF))
    post(relay.port, LOGS, b"\x0a\x00", content_type="application/x-protobuf")
    relay.forward_once()
    assert relay.counts["rejectedBy"] == {"OTLP_NO_TRANSLATION": 1, "UNNAMED": 3}
    assert sum(relay.counts["rejectedBy"].values()) == relay.counts["rejectedRecords"] == 4


HTML = b"<!DOCTYPE html><html><body>proxy page</body></html>"


@pytest.mark.parametrize("content_type", ["text/html", relay_module.JSON_TYPE])
def test_an_unreadable_json_success_body_counts_the_batch_unconfirmed(relay, board, content_type):
    board.otlp_answers.append((200, HTML, content_type))
    post(relay.port, LOGS, json.dumps(export(3)).encode())
    relay.forward_once()
    assert relay.counts["forwarded"] == 1 and relay.counts["dropped"] == {}
    assert relay.counts["rejectedRecords"] == 3
    assert relay.counts["rejectedBy"] == {"UNPARSEABLE_SUCCESS_BODY": 3}


@pytest.mark.parametrize("body", [b'"ok"', b"[1]"])
def test_a_json_success_that_is_not_an_object_counts_the_batch_unconfirmed(relay, board, body):
    board.otlp_answers.append((200, body, relay_module.JSON_TYPE))
    post(relay.port, LOGS, json.dumps(export(2)).encode())
    relay.forward_once()
    assert relay.counts["rejectedBy"] == {"UNPARSEABLE_SUCCESS_BODY": 2}


@pytest.mark.parametrize("content_type", ["text/html", relay_module.PROTOBUF])
def test_an_unreadable_protobuf_success_body_counts_each_export_unconfirmed(relay, board, content_type):
    board.otlp_answers.append((200, HTML, content_type))
    post(relay.port, LOGS, b"\x0a\x00", content_type="application/x-protobuf")
    relay.forward_once()
    assert relay.counts["forwarded"] == 1
    assert (relay.counts["rejectedRecords"], relay.counts["rejectedBy"]) == (1, {"UNPARSEABLE_SUCCESS_BODY": 1})


def test_an_empty_success_body_stays_a_full_success(relay, board):
    board.otlp_answers.append((200, b"", relay_module.PROTOBUF))
    board.otlp_answers.append((200, b"", relay_module.JSON_TYPE))
    post(relay.port, LOGS, b"\x0a\x00", content_type="application/x-protobuf")
    post(relay.port, LOGS, json.dumps(export(2)).encode())
    relay.forward_once()
    relay.forward_once()
    assert (relay.counts["forwarded"], relay.counts["rejectedRecords"], relay.counts["rejectedBy"]) == (2, 0, {})


@pytest.mark.parametrize("body", [b"", b"\x0a", b"\x0a\x05\x08", b"\xff\xff\xff", b"\x0b\x00"])
def test_a_malformed_protobuf_answer_is_no_partial_success(body):
    assert relay_module.protobuf_partial_success(body) is None


def test_the_protobuf_reader_matches_the_boards_encoding():
    assert relay_module.protobuf_partial_success(protobuf_partial(300, "300 OTLP_PRODUCT_NOT_DECLARED")) == {
        "partialSuccess": {"rejectedLogRecords": "300", "errorMessage": "300 OTLP_PRODUCT_NOT_DECLARED"}}
    assert relay_module.protobuf_partial_success(protobuf_partial(0, "")) == {
        "partialSuccess": {"rejectedLogRecords": "0", "errorMessage": ""}}


def test_the_rejected_codes_stay_bounded(relay, board):
    many = "; ".join(f"1 CODE_{i:03d}" for i in range(40))
    board.otlp_answers.append((200, protobuf_partial(40, many), relay_module.PROTOBUF))
    post(relay.port, LOGS, b"\x0a\x00", content_type="application/x-protobuf")
    relay.forward_once()
    assert len(relay.counts["rejectedBy"]) <= relay_module.REJECTED_BY_MAX_CODES + 1
    assert sum(relay.counts["rejectedBy"].values()) == 40


def test_the_forwarder_sends_at_most_one_request_per_interval(board, tmp_path):
    relay = make_relay(board, tmp_path, interval=0.3)
    relay._wait = lambda seconds: relay.stopping.wait(seconds)
    relay.start()
    try:
        for _ in range(4):
            post(relay.port, LOGS, b"\x0a\x00", content_type="application/x-protobuf")
        time.sleep(0.75)
        assert 1 <= len(board.otlp) <= 3
    finally:
        relay.stop()


# ── telemetry on | off | status ────────────────────────────────────────────────

def test_on_writes_the_four_managed_keys_and_enables_the_relay(tmp_path, board):
    rt = installed(tmp_path, board)
    assert run_verb(rt, ["telemetry", "on"]) == 0, output(rt)
    env = json.loads(settings_file(rt).read_text())["env"]
    assert set(env) == {"CLAUDE_CODE_ENABLE_TELEMETRY", "OTEL_LOGS_EXPORTER", "OTEL_EXPORTER_OTLP_LOGS_ENDPOINT",
                        "OTEL_EXPORTER_OTLP_LOGS_PROTOCOL"}
    assert (env["CLAUDE_CODE_ENABLE_TELEMETRY"], env["OTEL_LOGS_EXPORTER"], env["OTEL_EXPORTER_OTLP_LOGS_PROTOCOL"]) \
        == ("1", "otlp", "http/protobuf")
    found = re.fullmatch(r"http://127\.0\.0\.1:(\d+)/([A-Za-z0-9_-]{43})/v1/logs", env["OTEL_EXPORTER_OTLP_LOGS_ENDPOINT"])
    assert found
    port, path_secret = int(found.group(1)), found.group(2)
    relay = manifest(rt)["relay"]
    assert relay == {"enabled": True, "port": port, "pathSecretSha256": hashlib.sha256(path_secret.encode()).hexdigest()}
    assert path_secret not in manifest_text(rt) and path_secret not in output(rt)
    assert "OTEL_LOG_USER_PROMPTS" not in settings_file(rt).read_text()


def test_on_honours_claude_config_dir_and_keeps_the_persons_other_settings(tmp_path, board):
    rt = installed(tmp_path, board)
    folder = tmp_path / "claude-b"
    folder.mkdir()
    rt.environ["CLAUDE_CONFIG_DIR"] = str(folder)
    before = {"model": "opus", "env": {"MY_VAR": "1"}, "permissions": {"allow": ["Bash(ls)"]}}
    (folder / "settings.json").write_text(json.dumps(before, indent=2))
    assert run_verb(rt, ["telemetry", "on"]) == 0, output(rt)
    after = json.loads((folder / "settings.json").read_text())
    assert after["model"] == "opus" and after["permissions"] == before["permissions"]
    assert after["env"]["MY_VAR"] == "1" and len(after["env"]) == 5
    assert not settings_file(rt).exists()


@pytest.mark.parametrize("key", ["OTEL_EXPORTER_OTLP_HEADERS", "OTEL_LOGS_EXPORTER", "CLAUDE_CODE_ENABLE_TELEMETRY",
                                 "OTEL_LOG_USER_PROMPTS", "otel_exporter_otlp_endpoint"])
def test_on_refuses_a_file_with_an_export_key_it_did_not_write(tmp_path, board, key):
    rt = installed(tmp_path, board)
    settings_file(rt).parent.mkdir(parents=True, exist_ok=True)
    settings_file(rt).write_text(json.dumps({"env": {key: CANARY}}))
    before, record = snapshot(tmp_path), manifest_text(rt)
    assert run_verb(rt, ["telemetry", "on"]) == 1
    text = output(rt)
    assert key in text and "Nothing was changed" in text and CANARY not in text
    assert snapshot(tmp_path) == before and manifest_text(rt) == record


@pytest.mark.parametrize("content", ["{\n  // a comment\n}", "[1, 2]", '{"env": []}', '{"env": {}, "env": {}}'])
def test_on_refuses_a_file_it_cannot_rewrite_safely(tmp_path, board, content):
    rt = installed(tmp_path, board)
    settings_file(rt).parent.mkdir(parents=True, exist_ok=True)
    settings_file(rt).write_text(content)
    before = snapshot(tmp_path)
    assert run_verb(rt, ["telemetry", "on"]) == 1
    assert "Nothing was changed" in output(rt) and snapshot(tmp_path) == before


def test_on_again_rotates_the_path_secret_and_keeps_the_port_and_the_record(tmp_path, board):
    rt = installed(tmp_path, board)
    original = json.dumps({"theme": "dark"}, indent=2) + "\n"
    settings_file(rt).parent.mkdir(parents=True, exist_ok=True)
    settings_file(rt).write_text(original)
    assert run_verb(rt, ["telemetry", "on"]) == 0
    first_env = json.loads(settings_file(rt).read_text())["env"]
    first = manifest(rt)
    assert run_verb(rt, ["telemetry", "on"]) == 0, output(rt)
    second_env = json.loads(settings_file(rt).read_text())["env"]
    second = manifest(rt)
    assert set(first_env) == set(second_env)
    assert first_env["OTEL_EXPORTER_OTLP_LOGS_ENDPOINT"] != second_env["OTEL_EXPORTER_OTLP_LOGS_ENDPOINT"]
    assert first["relay"]["port"] == second["relay"]["port"]
    assert first["relay"]["pathSecretSha256"] != second["relay"]["pathSecretSha256"]
    assert (second["telemetry"]["createdFile"], second["telemetry"]["createdEnv"]) == (False, True)
    assert "rotated" in output(rt)
    # ... and `off` still puts the file back exactly as it was before the first `on`.
    assert run_verb(rt, ["telemetry", "off"]) == 0, output(rt)
    assert settings_file(rt).read_text() == original
    assert "telemetry" not in manifest(rt) and manifest(rt)["relay"] == {"enabled": False, "port": first["relay"]["port"]}


def test_off_removes_a_file_on_created_and_is_idempotent(tmp_path, board):
    rt = installed(tmp_path, board)
    assert run_verb(rt, ["telemetry", "on"]) == 0
    assert run_verb(rt, ["telemetry", "off"]) == 0, output(rt)
    assert not settings_file(rt).exists()
    before, record = snapshot(tmp_path), manifest_text(rt)
    assert run_verb(rt, ["telemetry", "off"]) == 0
    assert "already off" in output(rt) and snapshot(tmp_path) == before and manifest_text(rt) == record


def test_off_leaves_a_key_changed_since_and_names_it(tmp_path, board):
    rt = installed(tmp_path, board)
    assert run_verb(rt, ["telemetry", "on"]) == 0
    data = json.loads(settings_file(rt).read_text())
    data["env"]["OTEL_EXPORTER_OTLP_LOGS_ENDPOINT"] = "http://collector.example.invalid/v1/logs"
    settings_file(rt).write_text(json.dumps(data))
    assert run_verb(rt, ["telemetry", "off"]) == 0
    env = json.loads(settings_file(rt).read_text())["env"]
    assert env == {"OTEL_EXPORTER_OTLP_LOGS_ENDPOINT": "http://collector.example.invalid/v1/logs"}
    assert "left OTEL_EXPORTER_OTLP_LOGS_ENDPOINT in place" in output(rt)


def test_status_writes_nothing_and_never_shows_the_path_secret(tmp_path, board):
    rt = installed(tmp_path, board)
    assert run_verb(rt, ["telemetry", "status"]) == 0
    assert "telemetry  off (claude-code)" in output(rt)
    assert run_verb(rt, ["telemetry", "on"]) == 0
    path_secret = json.loads(settings_file(rt).read_text())["env"]["OTEL_EXPORTER_OTLP_LOGS_ENDPOINT"].split("/")[3]
    before = snapshot(tmp_path)
    for _ in range(2):
        assert run_verb(rt, ["telemetry", "status"]) == 0
    assert snapshot(tmp_path) == before
    text = output(rt)
    assert "telemetry  on (claude-code)" in text and "OTEL_LOGS_EXPORTER present" in text
    assert "<path secret>" in text and path_secret not in text
    assert run_verb(rt, ["status"]) == 0 and path_secret not in output(rt)


@pytest.mark.parametrize("harness", ["codex", "antigravity"])
def test_on_and_off_refuse_a_harness_without_a_recorded_export_route(tmp_path, board, harness):
    rt = installed(tmp_path, board, harness=harness)
    before, record = snapshot(tmp_path), manifest_text(rt)
    for verb in ("on", "off"):
        assert run_verb(rt, ["telemetry", verb]) == connector.EXIT_UNSUPPORTED
        assert "Nothing was changed" in output(rt)
    assert snapshot(tmp_path) == before and manifest_text(rt) == record
    assert run_verb(rt, ["telemetry", "status"]) == 0 and "not available" in output(rt)
    if harness == "codex":
        assert "not yet supported for codex" in output(rt)


def test_an_unknown_harness_fails_closed(tmp_path, board):
    rt = installed(tmp_path, board)
    record = manifest(rt)
    record["harness"] = "something-else"
    connector.save_manifest(rt, record)
    before = snapshot(tmp_path)
    for verb in ("on", "off", "status"):
        assert run_verb(rt, ["telemetry", verb]) == 1
    assert snapshot(tmp_path) == before and "unknown harness" in output(rt)


def test_uninstall_removes_the_managed_keys(tmp_path, board):
    rt = installed(tmp_path, board)
    settings_file(rt).parent.mkdir(parents=True, exist_ok=True)
    settings_file(rt).write_text(json.dumps({"theme": "dark"}))
    assert run_verb(rt, ["telemetry", "on"]) == 0
    (connector.state_dir(rt, HANDLE) / relay_module.STATE_FILE).write_text("{}")
    assert run_verb(rt, ["uninstall"]) == 0, output(rt)
    assert json.loads(settings_file(rt).read_text()) == {"theme": "dark"}
    assert not connector.state_dir(rt, HANDLE).exists()


# ── connector run ──────────────────────────────────────────────────────────────

class StubRelay:
    def __init__(self, fail=None):
        self.fail, self.events = fail, []

    def start(self):
        self.events.append("start")
        if self.fail:
            raise relay_module.RelayError(self.fail)
        return self

    def stop(self):
        self.events.append("stop")


class StubDaemon:
    def __init__(self, events):
        self.events = events

    def serve(self):
        self.events.append("serve")
        return 0

    def stop(self):
        self.events.append("daemon stop")


def test_run_serves_the_relay_alone_when_the_ring_is_off(tmp_path, board):
    rt = installed(tmp_path, board)
    assert run_verb(rt, ["telemetry", "on"]) == 0
    stub = StubRelay()
    seen = []
    rt.relay = lambda name, record, settings: seen.append(settings) or stub
    rt.relay_daemon = lambda name, record, server: StubDaemon(stub.events)
    rt.ring = lambda *a: pytest.fail("no ring without ring.json")
    assert run_verb(rt, ["run", "--name", HANDLE]) == 0, output(rt)
    assert stub.events == ["start", "serve", "stop"]
    assert seen == [{"port": manifest(rt)["relay"]["port"], "digest": manifest(rt)["relay"]["pathSecretSha256"]}]
    assert "relay stopped" in output(rt)


def test_run_records_a_port_in_use_and_fails(tmp_path, board):
    rt = installed(tmp_path, board)
    assert run_verb(rt, ["telemetry", "on"]) == 0
    stub = StubRelay(fail="RELAY_PORT_IN_USE")
    rt.relay = lambda *a: stub
    rt.relay_daemon = lambda *a: pytest.fail("no daemon without a relay")
    assert run_verb(rt, ["run", "--name", HANDLE]) == connector.EXIT_FAILED
    state = json.loads((connector.state_dir(rt, HANDLE) / "run-state.json").read_text())
    assert "RELAY_PORT_IN_USE" in state["result"]


def test_run_serves_the_relay_beside_the_ring(tmp_path, board):
    import relayhall_connector_ring as ring_module
    rt = installed(tmp_path, board)
    assert run_verb(rt, ["telemetry", "on"]) == 0
    work = tmp_path / "work"
    work.mkdir()
    (connector.state_dir(rt, HANDLE) / ring_module.RING_FILE).write_text(json.dumps(
        {"schemaVersion": "rh.connector-ring/1", "enabled": True, "workdirs": [{"path": str(work)}]}))
    stub = StubRelay()

    class StubRing:
        def serve(self):
            stub.events.append("ring")
            return 0

        def stop(self):
            pass
    rt.relay = lambda *a: stub
    rt.ring = lambda *a: StubRing()
    assert run_verb(rt, ["run", "--name", HANDLE]) == 0, output(rt)
    assert stub.events == ["start", "ring", "stop"] and "ring stopped" in output(rt)


def test_run_without_the_relay_is_the_one_cycle_run(tmp_path, board):
    rt = installed(tmp_path, board)
    rt.relay = lambda *a: pytest.fail("no relay while telemetry is off")
    assert run_verb(rt, ["run", "--name", HANDLE]) == 0
    assert "collector not configured" in output(rt)
    assert run_verb(rt, ["telemetry", "on"]) == 0 and run_verb(rt, ["telemetry", "off"]) == 0
    assert run_verb(rt, ["run", "--name", HANDLE]) == 0


def test_a_damaged_relay_record_is_named_and_the_relay_not_started(tmp_path, board):
    rt = installed(tmp_path, board)
    record = manifest(rt)
    record["relay"] = {"enabled": True, "port": "4318"}
    connector.save_manifest(rt, record)
    rt.relay = lambda *a: pytest.fail("a damaged relay record starts nothing")
    assert run_verb(rt, ["run", "--name", HANDLE]) == 0
    assert "RELAY_CONFIG_INVALID" in output(rt)


def test_end_to_end_a_claude_export_reaches_the_board_through_the_relay(tmp_path, board):
    """`telemetry on`, then the real relay the daemon builds from connector.json, then an export posted to the very
    endpoint Claude Code's settings now name: the board receives it under the connector's token."""
    rt = installed(tmp_path, board)
    assert run_verb(rt, ["telemetry", "on"]) == 0
    endpoint = json.loads(settings_file(rt).read_text())["env"]["OTEL_EXPORTER_OTLP_LOGS_ENDPOINT"]
    real = rt.relay(HANDLE, manifest(rt), relay_module.relay_settings(manifest(rt)))
    real.start()
    try:
        port, path = endpoint.split("127.0.0.1:")[1].split("/", 1)
        assert post(int(port), "/" + path, json.dumps(export()).encode())[0] == 200
        real.forward_once()
        assert len(board.otlp) == 1 and board.otlp[0]["headers"]["Authorization"] == f"Bearer {TOKEN}"
        assert json.loads(board.otlp[0]["body"]) == export()
        # `off` takes effect on the running relay at once.
        assert run_verb(rt, ["telemetry", "off"]) == 0
        assert post(int(port), "/" + path, json.dumps(export()).encode())[:2] == (404, b"")
    finally:
        real.stop()


def test_end_to_end_a_claude_protobuf_export_reaches_the_board_through_the_relay(tmp_path, board):
    """`telemetry on` configures `http/protobuf`, and an OTLP/HTTP protobuf export posted to that endpoint reaches
    the board intact with `application/x-protobuf` under the connector's token."""
    rt = installed(tmp_path, board)
    assert run_verb(rt, ["telemetry", "on"]) == 0
    env = json.loads(settings_file(rt).read_text())["env"]
    assert env["OTEL_EXPORTER_OTLP_LOGS_PROTOCOL"] == "http/protobuf"
    endpoint = env["OTEL_EXPORTER_OTLP_LOGS_ENDPOINT"]
    payload = b"\x0a\x0d\x0a\x0bclaude-code"
    real = rt.relay(HANDLE, manifest(rt), relay_module.relay_settings(manifest(rt)))
    real.start()
    try:
        port, path = endpoint.split("127.0.0.1:")[1].split("/", 1)
        status, body, headers = post(int(port), "/" + path, payload, content_type="application/x-protobuf")
        assert (status, body, headers.get("Content-Type")) == (200, b"", "application/x-protobuf")
        real.forward_once()
        assert len(board.otlp) == 1
        assert board.otlp[0]["headers"]["Authorization"] == f"Bearer {TOKEN}"
        assert board.otlp[0]["headers"]["Content-Type"] == "application/x-protobuf"
        assert board.otlp[0]["body"] == payload
        assert run_verb(rt, ["telemetry", "off"]) == 0
        assert post(int(port), "/" + path, payload, content_type="application/x-protobuf")[:2] == (404, b"")
    finally:
        real.stop()


def test_on_again_upgrades_a_prior_http_json_install_to_http_protobuf(tmp_path, board):
    """Re-running `telemetry on` on a connector previously enabled with `http/json` upgrades settings.json and the
    manifest record cleanly to `http/protobuf`, and `off` still restores the original file."""
    rt = installed(tmp_path, board)
    original = json.dumps({"theme": "dark"}, indent=2) + "\n"
    settings_file(rt).parent.mkdir(parents=True, exist_ok=True)
    settings_file(rt).write_text(original)
    assert run_verb(rt, ["telemetry", "on"]) == 0
    # Simulate an existing manifest + settings written before the http/protobuf switch.
    record = manifest(rt)
    settings = json.loads(settings_file(rt).read_text())
    settings["env"]["OTEL_EXPORTER_OTLP_LOGS_PROTOCOL"] = "http/json"
    settings_file(rt).write_text(json.dumps(settings, indent=2) + "\n")
    record["telemetry"]["values"]["OTEL_EXPORTER_OTLP_LOGS_PROTOCOL"] = "http/json"
    connector.save_manifest(rt, record)
    assert run_verb(rt, ["telemetry", "on"]) == 0, output(rt)
    upgraded_env = json.loads(settings_file(rt).read_text())["env"]
    assert upgraded_env["OTEL_EXPORTER_OTLP_LOGS_PROTOCOL"] == "http/protobuf"
    assert manifest(rt)["telemetry"]["values"]["OTEL_EXPORTER_OTLP_LOGS_PROTOCOL"] == "http/protobuf"
    assert run_verb(rt, ["telemetry", "status"]) == 0
    assert "OTEL_EXPORTER_OTLP_LOGS_PROTOCOL present" in output(rt)
    assert run_verb(rt, ["telemetry", "off"]) == 0, output(rt)
    assert settings_file(rt).read_text() == original


# ── review B1: a running daemon follows a later `telemetry on|off` or ring enable ─────────────────────────────

class BlockingRing:
    """A ring that serves until stopped; `busy` stands for a run in progress (Ring.idle() is False)."""

    def __init__(self, events, busy=False):
        self.events, self.busy = events, busy
        self.stopped = threading.Event()

    def serve(self):
        self.events.append("ring")
        self.stopped.wait(30)
        return 0

    def stop(self):
        self.events.append("ring stop")
        self.stopped.set()

    def idle(self):
        return not self.busy


def enable_ring(rt, tmp_path):
    import relayhall_connector_ring as ring_module
    work = tmp_path / "work"
    work.mkdir(exist_ok=True)
    (connector.state_dir(rt, HANDLE) / ring_module.RING_FILE).write_text(json.dumps(
        {"schemaVersion": "rh.connector-ring/1", "enabled": True, "workdirs": [{"path": str(work)}]}))


def run_in_thread(rt):
    result = {}
    thread = threading.Thread(target=lambda: result.setdefault("code", run_verb(rt, ["run", "--name", HANDLE])),
                              daemon=True)
    thread.start()
    return thread, result


def wait_until(predicate, seconds=10.0):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        if predicate():
            return True
        time.sleep(0.02)
    return predicate()


def last_run_state(rt):
    return json.loads((connector.state_dir(rt, HANDLE) / "run-state.json").read_text())["result"]


def test_a_running_ring_daemon_stops_once_telemetry_is_turned_on_and_the_next_run_serves_the_relay(tmp_path, board):
    """B1 (a): `telemetry on` while the ring daemon runs. The daemon notices, stops cleanly, and the task's next start
    serves the ring AND the relay (the task ignores a start while a daemon holds the lock)."""
    rt = installed(tmp_path, board)
    rt.settings_poll_seconds = 0.05
    enable_ring(rt, tmp_path)
    events = []
    ring = BlockingRing(events)
    rt.ring = lambda *a: ring
    rt.relay = lambda *a: pytest.fail("the relay is off when this daemon starts")
    thread, result = run_in_thread(rt)
    assert wait_until(lambda: events == ["ring"])
    assert run_verb(rt, ["telemetry", "on"]) == 0, output(rt)
    thread.join(10)
    assert not thread.is_alive() and result["code"] == 0
    assert "ring stop" in events and "settings changed" in last_run_state(rt)
    # The task's next start, in the new shape: the ring and the relay together.
    stub = StubRelay()
    rt.relay = lambda *a: stub
    ring2 = BlockingRing(stub.events)
    rt.ring = lambda *a: ring2
    thread, result = run_in_thread(rt)
    assert wait_until(lambda: stub.events == ["start", "ring"])
    ring2.stop()
    thread.join(10)
    assert stub.events[-1] == "stop"


def test_a_ring_daemon_with_a_run_in_progress_waits_for_it_before_it_restarts(tmp_path, board):
    rt = installed(tmp_path, board)
    rt.settings_poll_seconds = 0.05
    enable_ring(rt, tmp_path)
    events = []
    ring = BlockingRing(events, busy=True)
    rt.ring = lambda *a: ring
    rt.relay = lambda *a: StubRelay()
    thread, _result = run_in_thread(rt)
    assert wait_until(lambda: events == ["ring"])
    assert run_verb(rt, ["telemetry", "on"]) == 0
    time.sleep(0.4)
    assert thread.is_alive() and "ring stop" not in events  # a run in progress is never cut short
    ring.busy = False
    thread.join(10)
    assert not thread.is_alive() and "ring stop" in events


def test_a_relay_only_daemon_stops_once_the_ring_is_enabled_and_the_next_run_serves_both(tmp_path, board):
    """B1 (b): the relay-only daemon used to loop for ever, so a later ring enable never started the ring."""
    rt = installed(tmp_path, board)
    rt.settings_poll_seconds = 0.05
    assert run_verb(rt, ["telemetry", "on"]) == 0
    stub = StubRelay()
    rt.relay = lambda *a: stub
    rt.ring = lambda *a: pytest.fail("the ring is off when this daemon starts")
    thread, result = run_in_thread(rt)  # the real RelayDaemon (no collector configured)
    assert wait_until(lambda: stub.events == ["start"])
    enable_ring(rt, tmp_path)
    thread.join(10)
    assert not thread.is_alive() and result["code"] == 0 and stub.events == ["start", "stop"]
    assert "settings changed" in last_run_state(rt)
    ring = BlockingRing(stub.events)
    rt.ring = lambda *a: ring
    thread, _result = run_in_thread(rt)
    assert wait_until(lambda: stub.events[-2:] == ["start", "ring"])
    ring.stop()
    thread.join(10)


def test_a_relay_only_daemon_stops_once_telemetry_is_turned_off(tmp_path, board):
    rt = installed(tmp_path, board)
    rt.settings_poll_seconds = 0.05
    assert run_verb(rt, ["telemetry", "on"]) == 0
    stub = StubRelay()
    rt.relay = lambda *a: stub
    thread, result = run_in_thread(rt)
    assert wait_until(lambda: stub.events == ["start"])
    assert run_verb(rt, ["telemetry", "off"]) == 0
    thread.join(10)
    assert not thread.is_alive() and result["code"] == 0 and stub.events == ["start", "stop"]


def test_a_port_change_restarts_the_daemon_and_a_rotation_does_not(tmp_path, board):
    rt = installed(tmp_path, board)
    rt.settings_poll_seconds = 0.05
    assert run_verb(rt, ["telemetry", "on"]) == 0
    stub = StubRelay()
    rt.relay = lambda *a: stub
    thread, _result = run_in_thread(rt)
    assert wait_until(lambda: stub.events == ["start"])
    assert run_verb(rt, ["telemetry", "on"]) == 0  # a new path secret only: the running relay re-reads it
    time.sleep(0.4)
    assert thread.is_alive() and stub.events == ["start"]
    port = manifest(rt)["relay"]["port"]
    assert run_verb(rt, ["telemetry", "on", "--port", str(port + 1 if port < 65535 else port - 1)]) == 0
    thread.join(10)
    assert not thread.is_alive() and stub.events == ["start", "stop"]


def test_on_says_how_a_running_daemon_picks_the_change_up(tmp_path, board):
    rt = installed(tmp_path, board)
    assert run_verb(rt, ["telemetry", "on"]) == 0
    text = output(rt)
    assert "the connector's task starts it within five minutes" in text
    assert "a daemon already running stops on its own and the task starts it again" in text
    assert run_verb(rt, ["telemetry", "off"]) == 0
    assert "a daemon already running stops on its own and the task starts it again" in output(rt)


def vscode_setup():
    return {"success": True, "status": "published", "telemetryTier": "presence",
            "reporting": {"allowed": True, "defaultOn": False, "mode": "off_by_default", "products": ["vscode"]}}


def vscode_settings(rt):
    return Path(rt.environ["APPDATA"]) / "Code" / "User" / "settings.json"


@pytest.mark.parametrize("setting", ["no-setup", "no-policy", "disabled", "wrong-product", "unpublished", "no-tier"])
def test_vscode_telemetry_requires_current_policy_and_declared_product(tmp_path, board, setting):
    if setting != "no-setup":
        board.setup = vscode_setup()
        if setting == "no-policy":
            del board.setup["reporting"]
        elif setting == "disabled":
            board.setup["reporting"]["allowed"] = False
        elif setting == "wrong-product":
            board.setup["reporting"]["products"] = ["claude-code"]
        elif setting == "unpublished":
            board.setup["status"] = "draft"
        elif setting == "no-tier":
            board.setup["telemetryTier"] = "none"
    rt = make_runtime(tmp_path, board)
    assert run_verb(rt, ["install", "--harness", "vscode", "--board", board.origin, "--name", HANDLE,
                         "--reporting", "on"]) == 0, output(rt)
    assert not manifest(rt).get("telemetry") and not vscode_settings(rt).exists()
    before = snapshot(tmp_path)
    assert run_verb(rt, ["telemetry", "on"]) == 1
    assert "current board policy" in output(rt) and snapshot(tmp_path) == before


@pytest.mark.parametrize("setting", ["headers", "user-exporter", "invalid-sync", "JSONC"])
def test_vscode_does_not_overwrite_or_echo_exporter_settings(tmp_path, board, setting):
    board.setup = vscode_setup()
    rt = installed(tmp_path, board, harness="vscode")
    path = vscode_settings(rt)
    if setting == "headers":
        rt.environ["OTEL_EXPORTER_OTLP_HEADERS"] = CANARY
    elif setting == "user-exporter":
        path.write_text(json.dumps({"github.copilot.chat.otel.otlpEndpoint": CANARY}))
    elif setting == "invalid-sync":
        path.write_text(json.dumps({"settingsSync.ignoredSettings": ["-github.copilot.chat.otel.otlpEndpoint"]}))
    else:
        path.write_text("{// " + CANARY + "\n}")
    before = snapshot(tmp_path)
    assert run_verb(rt, ["telemetry", "on"]) == 1
    assert "Nothing was changed" in output(rt) and snapshot(tmp_path) == before
    assert CANARY not in output(rt) and TOKEN not in output(rt)


def test_vscode_requires_opt_in_rotates_and_restores_only_managed_keys(tmp_path, board):
    board.setup = vscode_setup()
    board.setup["reporting"].update({"defaultOn": True, "mode": "on_by_default"})
    rt = installed(tmp_path, board, harness="vscode")
    path = vscode_settings(rt)
    assert not manifest(rt).get("telemetry") and not path.exists()
    existing = {"workbench.colorTheme": "Dark", "settingsSync.ignoredSettings": ["editor.fontSize"]}
    path.write_text(json.dumps(existing))
    assert run_verb(rt, ["telemetry", "on", "--name", HANDLE]) == 0, output(rt)
    data = json.loads(path.read_text())
    first = data["github.copilot.chat.otel.otlpEndpoint"]
    assert re.fullmatch(r"http://127\.0\.0\.1:\d+/[a-zA-Z0-9_-]{43}", first)
    assert data["github.copilot.chat.otel.enabled"] is True
    assert data["github.copilot.chat.otel.exporterType"] == "otlp-http"
    assert data["github.copilot.chat.otel.captureContent"] is False
    assert data["github.copilot.chat.otel.captureIdentity"] is False
    assert set(data["settingsSync.ignoredSettings"]) == {"editor.fontSize", *relay_module.VSCODE_FIXED,
                                                          relay_module.VSCODE_ENDPOINT}
    assert "env" not in data and "statusLine" not in data
    assert "OTEL_EXPORTER_OTLP_HEADERS" not in path.read_text() and "OTEL_EXPORTER_OTLP_HEADERS" not in rt.environ
    assert run_verb(rt, ["telemetry", "on"]) == 0, output(rt)
    second = json.loads(path.read_text())[relay_module.VSCODE_ENDPOINT]
    assert first != second and first.rsplit("/", 1)[0] == second.rsplit("/", 1)[0]
    assert run_verb(rt, ["telemetry", "status"]) == 0
    assert "v1/metrics" in output(rt) and "statusLine" not in output(rt)
    for endpoint in (first, second):
        secret = endpoint.split("/")[-1]
        assert secret not in manifest_text(rt) + output(rt)
    assert TOKEN not in path.read_text() + manifest_text(rt) + output(rt)
    assert run_verb(rt, ["telemetry", "off"]) == 0
    assert json.loads(path.read_text()) == existing
    assert not manifest(rt)["relay"]["enabled"] and manifest(rt)["reporting"]["choice"] == "off"
    assert run_verb(rt, ["telemetry", "on"]) == 0
    edited = json.loads(path.read_text())
    edited["github.copilot.chat.otel.captureContent"] = True
    path.write_text(json.dumps(edited))
    assert run_verb(rt, ["telemetry", "on"]) == 1
    assert run_verb(rt, ["uninstall"]) == 0, output(rt)
    kept = json.loads(path.read_text())
    assert kept["github.copilot.chat.otel.captureContent"] is True
    assert relay_module.VSCODE_ENDPOINT not in kept and kept["workbench.colorTheme"] == "Dark"


@pytest.mark.parametrize("encoding", ["application/json", "application/x-protobuf"])
def test_vscode_metrics_reach_board_using_custody_and_surface_rejections(tmp_path, board, encoding):
    board.setup = vscode_setup()
    rt = installed(tmp_path, board, harness="vscode")
    assert run_verb(rt, ["telemetry", "on"]) == 0, output(rt)
    endpoint = json.loads(vscode_settings(rt).read_text())[relay_module.VSCODE_ENDPOINT]
    port, secret = endpoint.split("127.0.0.1:")[1].split("/")
    port = int(port)
    relay = rt.relay(HANDLE, manifest(rt), relay_module.relay_settings(manifest(rt)))
    relay.interval = 3600
    relay.start()
    try:
        for path in ("/v1/metrics", f"/{secret}/v1/logs", f"/{secret}/v1/traces", f"/{SECRET}/v1/metrics"):
            assert post(port, path)[:2] == (404, b"")
        assert not relay.queue
        rejected = "2 OTLP_TEMPORALITY_NOT_TRANSLATED"
        if encoding == "application/json":
            payload = b'{"resourceMetrics":[{"scopeMetrics":[]}]}'
            reply = json.dumps({"partialSuccess": {"rejectedDataPoints": "2", "errorMessage": rejected}}).encode()
        else:
            payload = b"\x0a\x00"
            reply = protobuf_partial(2, rejected)
        board.otlp_answers.append((200, reply, encoding))
        path = f"/{secret}/v1/metrics"
        assert post(port, path, payload, content_type=encoding, headers={"Authorization": CANARY})[0] == 200
        assert relay.forward_once()
        assert len(board.otlp) == 1
        sent = board.otlp[0]
        assert sent["path"] == "/api/telemetry/otlp/v1/metrics" and sent["body"] == payload
        assert sent["headers"]["Authorization"] == f"Bearer {TOKEN}"
        assert sent["headers"]["Content-Type"] == encoding
        assert relay.counts["rejectedBy"] == {"OTLP_TEMPORALITY_NOT_TRANSLATED": 2}
        assert run_verb(rt, ["telemetry", "status"]) == 0
        assert "OTLP_TEMPORALITY_NOT_TRANSLATED 2" in output(rt) and secret not in output(rt)
        assert run_verb(rt, ["telemetry", "off"]) == 0
        assert not vscode_settings(rt).exists()
        assert post(port, path, payload, content_type=encoding)[:2] == (404, b"")
    finally:
        relay.stop()


def test_vscode_install_explicit_reporting_rechecks_policy_and_reports_real_relay_state(tmp_path, board):
    board.setup = vscode_setup()
    rt = make_runtime(tmp_path, board)
    assert run_verb(rt, ["install", "--harness", "vscode", "--board", board.origin, "--name", HANDLE,
                         "--reporting", "on"]) == 0, output(rt)
    assert manifest(rt)["relay"]["enabled"] and vscode_settings(rt).exists()

    def last_state():
        reports = [json.loads(req["body"]) for req in board.requests if req["path"] == "/api/connectors/client-state"]
        return reports[-1]["components"]["otlpRelay"]

    assert last_state()["status"] == "on"
    board.setup["reporting"]["allowed"] = False
    assert run_verb(rt, ["configure"]) == 0, output(rt)
    assert not manifest(rt)["relay"]["enabled"] and not vscode_settings(rt).exists()
    assert last_state()["status"] == "off" and last_state()["reason"] == "off by policy"
    assert run_verb(rt, ["telemetry", "on"]) == 1
    assert not vscode_settings(rt).exists()
    board.setup = vscode_setup()
    assert run_verb(rt, ["configure"]) == 0, output(rt)
    assert not vscode_settings(rt).exists()
    assert run_verb(rt, ["telemetry", "on"]) == 0
    assert vscode_settings(rt).exists()


def test_vscode_settings_write_failure_rolls_back_the_manifest(tmp_path, board, monkeypatch):
    board.setup = vscode_setup()
    rt = installed(tmp_path, board, harness="vscode")
    before = manifest(rt)
    # A new affirmative policy must not overwrite a previously recorded refusal if settings fail to save.
    before["reporting"]["allowed"] = False
    connector.save_manifest(rt, before)

    def fail_write(*_args):
        raise OSError(CANARY)

    monkeypatch.setattr(relay_module, "_write_settings", fail_write)
    assert run_verb(rt, ["telemetry", "on"]) == 1
    assert manifest(rt) == before and not vscode_settings(rt).exists()
    assert CANARY not in output(rt)


@pytest.mark.parametrize("shutdown", ["opt-out", "policy"])
@pytest.mark.parametrize("unsafe", ["comment", "write-error"])
def test_vscode_shutdown_revokes_running_relay_before_retryable_settings_cleanup(
        tmp_path, board, monkeypatch, shutdown, unsafe):
    board.setup = vscode_setup()
    rt = installed(tmp_path, board, harness="vscode")
    assert run_verb(rt, ["telemetry", "on"]) == 0
    settings = vscode_settings(rt)
    original = json.dumps(dict(json.loads(settings.read_text()), **{"editor.fontSize": 15}))
    settings.write_text(original)
    endpoint = json.loads(original)[relay_module.VSCODE_ENDPOINT]
    port, secret = endpoint.split("127.0.0.1:")[1].split("/")
    port = int(port)
    path = f"/{secret}/v1/metrics"
    relay = rt.relay(HANDLE, manifest(rt), relay_module.relay_settings(manifest(rt)))
    relay.interval = 3600
    relay.start()
    try:
        assert post(port, path, b'{"resourceMetrics":[]}')[0] == 200
        with monkeypatch.context() as patch:
            if unsafe == "comment":
                settings.write_text("// personal preference\n" + original)
            else:
                def refuse_write(*_args):
                    assert post(port, path)[:2] == (404, b"")
                    raise PermissionError(CANARY)

                patch.setattr(relay_module, "_write_settings", refuse_write)
            before = settings.read_bytes()
            if shutdown == "policy":
                board.setup["reporting"]["allowed"] = False
                assert run_verb(rt, ["configure"]) == 0, output(rt)
            else:
                assert run_verb(rt, ["telemetry", "off"]) == 0, output(rt)
            assert settings.read_bytes() == before
            assert "cleanup pending" in output(rt) and CANARY not in output(rt)
            state = manifest(rt)
            assert not state.get("telemetry") and state["telemetryCleanup"]["harness"] == "vscode"
            assert state["relay"] == {"enabled": False, "port": port}
            assert state["reporting"]["choice"] == "off"
            assert state["reporting"]["allowed"] is (shutdown == "opt-out")
            assert post(port, path)[:2] == (404, b"")
            assert relay.forward_once() and board.otlp == []
            assert run_verb(rt, ["telemetry", "status"]) == 0
            assert "telemetry  off (vscode)" in output(rt)
            assert secret not in output(rt) + manifest_text(rt)
            assert run_verb(rt, ["telemetry", "on"]) == 1
        settings.write_text(original)
        assert run_verb(rt, ["telemetry", "off"]) == 0, output(rt)
        assert json.loads(settings.read_text()) == {"editor.fontSize": 15}
        assert "telemetryCleanup" not in manifest(rt)
        assert not manifest(rt)["relay"]["enabled"]
    finally:
        relay.stop()


def test_vscode_multi_signal_is_explicit_content_filtered_and_revocable(tmp_path, board):
    board.setup = vscode_setup()
    rt = installed(tmp_path, board, harness="vscode")
    assert run_verb(rt, ["telemetry", "on", "--all-signals"]) == 0, output(rt)
    settings = json.loads(vscode_settings(rt).read_text())
    endpoint = settings[relay_module.VSCODE_ENDPOINT]
    base = "/" + endpoint.rsplit("/", 1)[-1]
    assert settings[relay_module.VSCODE_PREFIX + "captureContent"] is False
    assert settings[relay_module.VSCODE_PREFIX + "captureIdentity"] is False
    assert manifest(rt)["relay"]["allSignals"] is True
    relay = rt.relay(HANDLE, manifest(rt), relay_module.relay_settings(manifest(rt)))
    trace = {"resourceSpans": [{"resource": {"attributes": [
        {"key": "service.name", "value": {"stringValue": "github-copilot"}},
        {"key": "host.name", "value": {"stringValue": CANARY}},
    ]}, "scopeSpans": [{"spans": [{
        "name": CANARY, "traceId": "a" * 32, "spanId": "b" * 16,
        "startTimeUnixNano": "1796937820000000000", "endTimeUnixNano": "1796937821000000000",
        "events": [{"name": CANARY}], "status": {"code": 2, "message": CANARY},
        "attributes": [
            {"key": "gen_ai.operation.name", "value": {"stringValue": "chat"}},
            {"key": "gen_ai.usage.input_tokens", "value": {"intValue": "100"}},
            {"key": "gen_ai.usage.reasoning.output_tokens", "value": {"intValue": "12"}},
            {"key": "gen_ai.input.messages", "value": {"stringValue": CANARY}},
        ],
    }]}]}]}
    logs = {"resourceLogs": [{"resource": {"attributes": [
        {"key": "service.name", "value": {"stringValue": "copilot-chat"}},
    ]}, "scopeLogs": [{"logRecords": [{"body": {"stringValue": CANARY}, "severityNumber": 9}]}]}]}
    metrics = {"resourceMetrics": []}
    relay.start()
    try:
        assert post(relay.port, base)[0] == 404  # the bare URL is an exporter base, not a signal
        assert post(relay.port, base + "/v1/traces", b"raw", relay_module.PROTOBUF)[0] == 415
        assert post(relay.port, base + "/v1/traces", b"{}")[0] == 400
        for signal, payload in (("traces", trace), ("logs", logs), ("metrics", metrics)):
            assert post(relay.port, base + "/v1/" + signal, json.dumps(payload).encode())[0] == 200
        assert all(relay.forward_once() for _ in range(3))
        assert [sent["path"] for sent in board.otlp] == [
            relay_module.BOARD_TRACES_PATH, relay_module.BOARD_LOGS_PATH, relay_module.BOARD_METRICS_PATH,
        ]
        assert all(sent["headers"].get("Authorization") == f"Bearer {TOKEN}" for sent in board.otlp)
        assert all(CANARY.encode() not in sent["body"] for sent in board.otlp)
        assert b"gen_ai.usage.input_tokens" not in board.otlp[0]["body"]
        assert b"gen_ai.usage.reasoning.output_tokens" in board.otlp[0]["body"]
        assert post(relay.port, base + "/v1/logs", json.dumps(logs).encode())[0] == 200
        assert run_verb(rt, ["telemetry", "on"]) == 0, output(rt)
        assert not manifest(rt)["relay"].get("allSignals")
        assert relay.forward_once()
        assert len(board.otlp) == 3
        assert post(relay.port, base + "/v1/traces", json.dumps(trace).encode())[0] == 404
    finally:
        relay.stop()
    assert run_verb(rt, ["telemetry", "off"]) == 0, output(rt)
    assert not vscode_settings(rt).exists()


def test_vscode_multi_signal_never_overrides_reporting_policy(tmp_path, board):
    board.setup = vscode_setup()
    rt = installed(tmp_path, board, harness="vscode")
    board.setup["reporting"]["allowed"] = False
    assert run_verb(rt, ["telemetry", "on", "--all-signals"]) != 0
    assert not vscode_settings(rt).exists()
    assert not manifest(rt).get("relay", {}).get("enabled")



def test_pair_stdin_trust_confirmation_uses_the_terminal_and_precedes_exchange(monkeypatch):
    import builtins
    from types import SimpleNamespace

    inherited_open = builtins.open
    runtime = SimpleNamespace(stdin=io.StringIO("yes\n"), stdout=io.StringIO(), platform="win32")

    def open_terminal(path, *args, **kwargs):
        if path == "CONIN$":
            return io.StringIO("no\n")
        return inherited_open(path, *args, **kwargs)

    monkeypatch.setattr(builtins, "open", open_terminal)
    with pytest.raises(connector.ConnectorError, match="confirmation declined"):
        connector.confirm_install_trust(runtime, "https://board.example", "instance",
                                        assume_yes=False, from_terminal=True)
    assert runtime.stdin.tell() == 0



def test_vscode_daemon_watch_follows_mode_changes_on_the_existing_port(tmp_path, board):
    board.setup = vscode_setup()
    rt = installed(tmp_path, board, harness="vscode")
    rt.settings_poll_seconds = 0.02
    assert run_verb(rt, ["telemetry", "on"]) == 0, output(rt)
    original_port = manifest(rt)["relay"]["port"]
    for flags in (["--all-signals"], []):
        started = connector.daemon_settings_shape(None, relay_module.relay_settings(manifest(rt)))
        assert started == connector.daemon_shape(rt, HANDLE)
        stopped = threading.Event()
        watch = connector.SettingsWatch(rt, HANDLE, started)
        watch.follow(stopped.set)
        try:
            assert run_verb(rt, ["telemetry", "on", *flags]) == 0, output(rt)
            assert manifest(rt)["relay"]["port"] == original_port
            assert stopped.wait(2)
            assert connector.daemon_shape(rt, HANDLE) == (False, (original_port, bool(flags)))
        finally:
            watch.close()


def test_vscode_queue_does_not_forward_across_an_off_on_transition(tmp_path, board):
    board.setup = vscode_setup()
    rt = installed(tmp_path, board, harness="vscode")
    assert run_verb(rt, ["telemetry", "on"]) == 0, output(rt)
    port = manifest(rt)["relay"]["port"]
    relay = rt.relay(HANDLE, manifest(rt), relay_module.relay_settings(manifest(rt)))
    relay.start()
    try:
        def metrics_path():
            bare = json.loads(vscode_settings(rt).read_text())[relay_module.VSCODE_ENDPOINT]
            return "/" + bare.rsplit("/", 1)[-1] + "/v1/metrics"

        assert post(port, metrics_path(), b'{"resourceMetrics":[]}')[0] == 200
        assert run_verb(rt, ["telemetry", "off"]) == 0, output(rt)
        assert run_verb(rt, ["telemetry", "on"]) == 0, output(rt)
        assert manifest(rt)["relay"]["port"] == port
        assert post(port, metrics_path(), b'{"resourceMetrics":[]}')[0] == 200

        assert relay.forward_once() and not board.otlp
        assert relay.counts["dropped"]["CONSENT_CHANGED"] == 1
        assert relay.forward_once() and len(board.otlp) == 1
    finally:
        relay.stop()


def test_body_reader_bounds_fixed_and_chunked_framing(monkeypatch):
    monkeypatch.setattr(relay_module, "MAX_REQUEST_BYTES", 8)

    def read(headers, data):
        handler = object.__new__(relay_module._Handler)
        handler.headers = Message()
        for name, value in headers:
            handler.headers[name] = value
        handler.rfile = io.BytesIO(data)
        return handler._read_body()

    fixed = [("Content-Length", "8")]
    chunked = [("Transfer-Encoding", "chunked")]
    assert read(fixed, b"abcdefgh") == b"abcdefgh"
    assert read(chunked, b"4\r\nabcd\r\n4\r\nefgh\r\n0\r\nX-Trace: test\r\n\r\n") == b"abcdefgh"
    assert read(chunked, b"4;ext=val\r\nabcd\r\n4\r\nefgh\r\n0\r\nX-Trace: test\r\n\r\n") == b"abcdefgh"
    with pytest.raises(relay_module.RelayError, match="REQUEST_TOO_LARGE"):
        read([("Content-Length", "9")], b"")
    with pytest.raises(relay_module.RelayError, match="REQUEST_TOO_LARGE"):
        read(chunked, b"9\r\n")
    with pytest.raises(relay_module.RelayError, match="MALFORMED_REQUEST_BODY"):
        read(fixed, b"partial")
    with pytest.raises(relay_module.RelayError, match="MALFORMED_REQUEST_BODY"):
        read(chunked, b"2\r\nab\r\n0\r\n")
    # Linear non-regex framing validation rejects near-matching adversarial chunk/trailer lines in bounded time.
    assert relay_module._is_valid_trailer_line(b"X-Trace: ok")
    assert not relay_module._is_valid_trailer_line(b"A" * 1020)
    assert not relay_module._is_valid_trailer_line(b": missing-name")
    assert not relay_module._is_valid_trailer_line(b"Bad Space: value")
    assert not relay_module._is_valid_chunk_line(b"f" * 17)
    assert not relay_module._is_valid_chunk_line(b"4;")
    started = time.monotonic()
    with pytest.raises(relay_module.RelayError, match="MALFORMED_REQUEST_BODY"):
        read(chunked, b"0\r\n" + (b"!" * 1000) + b"\r\n")
    assert time.monotonic() - started < 0.5


def test_vscode_projected_body_uses_the_same_request_limit(tmp_path, board, monkeypatch):
    monkeypatch.setattr(relay_module, "MAX_REQUEST_BYTES", 64)
    monkeypatch.setattr(relay_module, "safe_vscode_export", lambda *_: b"{}" + b" " * 62)
    relay = make_relay(board, tmp_path, metrics=True, all_signals=True).start()
    try:
        path = f"/{SECRET}/v1/traces"
        raw = b'{"resourceSpans":[]}'
        assert post(relay.port, path, raw)[0] == 200
        assert relay.counts["received"] == 1
        monkeypatch.setattr(relay_module, "safe_vscode_export", lambda *_: b" " * 65)
        assert post(relay.port, path, raw)[0] == 413
        assert relay.counts["received"] == 1
    finally:
        relay.stop()


def test_vscode_fallback_no_distribution_consumes_pairing_hints_and_preserves_opt_out(tmp_path, board):
    """141ef6f4 B1: with distribution unavailable, consuming pairing telemetrySetup + /connectors/setup configures safe loopback telemetry on consent and preserves opt-out."""
    import urllib.request

    board.setup = vscode_setup()
    telemetry_hint = {
        "transport": "loopback",
        "signal": "metrics",
        "temporality": "delta",
        "requiresConsent": True,
        "command": "relayhall connector telemetry on",
    }

    prev = board.routes

    def fallback_routes(method, path, headers, body):
        if method == "GET" and path.startswith("/api/connectors/client/status"):
            return (200, {"configured": False, "trustMode": "none", "platforms": []})
        if method == "GET" and path == "/api/connectors/client/served-set":
            return (404, {"error": "Not Found", "message": "Client distribution unavailable"})
        if method == "POST" and path == "/api/connectors/pairing/exchange":
            return (200, {
                "success": True,
                "status": "issued",
                "connectorPrincipalId": "11111111-1111-4111-8111-111111111111",
                "token": TOKEN,
                "scopes": ["tasks:read", "tasks:write", "telemetry:write"],
                "transport": "any",
                "telemetrySetup": telemetry_hint,
            })
        return prev(method, path, headers, body) if prev else None

    board.routes = fallback_routes

    # 1. Distribution is explicitly unavailable on the board
    req_dist = urllib.request.Request(board.origin + "/api/connectors/client/status", method="GET")
    with urllib.request.urlopen(req_dist, timeout=10) as resp:
        assert json.loads(resp.read())["platforms"] == []

    # 2. Direct fallback exchange yields credential + telemetrySetup hints
    req_ex = urllib.request.Request(
        board.origin + "/api/connectors/pairing/exchange",
        data=json.dumps({"code": "RH-AB12-CD34-EF56", "deviceOs": "linux"}).encode("utf-8"),
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    with urllib.request.urlopen(req_ex, timeout=10) as resp:
        issued = json.loads(resp.read())
    assert issued["telemetrySetup"] == telemetry_hint

    # 3. Opt-out / consent declined: installs MCP connector with reporting off; VS Code settings stay absent
    (tmp_path / "opt-out").mkdir()
    rt_opt_out = make_runtime(tmp_path / "opt-out", board)
    assert run_verb(
        rt_opt_out,
        ["install", "--harness", "vscode", "--board", board.origin, "--name", HANDLE, "--reporting", "off"],
    ) == 0, output(rt_opt_out)
    assert not vscode_settings(rt_opt_out).exists()
    assert not manifest(rt_opt_out).get("telemetry")

    # 4. Reporting disallowed by policy even with consent: refused, nothing written
    board.setup["reporting"]["allowed"] = False
    (tmp_path / "policy-denied").mkdir()
    rt_denied = make_runtime(tmp_path / "policy-denied", board)
    assert run_verb(
        rt_denied,
        ["install", "--harness", "vscode", "--board", board.origin, "--name", HANDLE, "--reporting", "on"],
    ) == 0, output(rt_denied)
    assert not vscode_settings(rt_denied).exists()
    assert not manifest(rt_denied).get("relay", {}).get("enabled")

    # 5. Distribution unavailable + reporting.allowed=True + explicit consent: safe loopback config + working delta export
    board.setup = vscode_setup()
    (tmp_path / "consented").mkdir()
    rt = make_runtime(tmp_path / "consented", board)
    assert run_verb(
        rt,
        ["install", "--harness", "vscode", "--board", board.origin, "--name", HANDLE, "--reporting", "off"],
    ) == 0, output(rt)
    assert not vscode_settings(rt).exists()

    # Fallback setup step consumes telemetrySetup hints after explicit consent
    assert issued["telemetrySetup"]["requiresConsent"] is True
    assert issued["telemetrySetup"]["transport"] == "loopback"
    assert issued["telemetrySetup"]["signal"] == "metrics"
    assert issued["telemetrySetup"]["temporality"] == "delta"
    assert run_verb(rt, ["telemetry", "on", "--name", HANDLE]) == 0, output(rt)

    cfg_text = vscode_settings(rt).read_text(encoding="utf-8")
    assert TOKEN not in cfg_text
    assert "OTEL_EXPORTER_OTLP_HEADERS" not in cfg_text
    assert "Authorization" not in cfg_text
    cfg = json.loads(cfg_text)
    assert cfg["github.copilot.chat.otel.enabled"] is True
    assert cfg["github.copilot.chat.otel.exporterType"] == "otlp-http"
    assert cfg["github.copilot.chat.otel.captureContent"] is False
    assert cfg["github.copilot.chat.otel.captureIdentity"] is False
    assert set(cfg["settingsSync.ignoredSettings"]) >= set(relay_module.VSCODE_FIXED) | {relay_module.VSCODE_ENDPOINT}
    endpoint = cfg[relay_module.VSCODE_ENDPOINT]
    assert re.fullmatch(r"http://127\.0\.0\.1:\d+/[a-zA-Z0-9_-]{43}", endpoint)

    port, secret = endpoint.split("127.0.0.1:")[1].split("/")
    relay = rt.relay(HANDLE, manifest(rt), relay_module.relay_settings(manifest(rt)))
    relay.interval = 3600
    relay.start()
    try:
        delta_payload = json.dumps({
            "resourceMetrics": [{
                "resource": {"attributes": [{"key": "service.name", "value": {"stringValue": "github-copilot"}}]},
                "scopeMetrics": [{"metrics": [{"name": "gen_ai.client.token.usage", "sum": {"aggregationTemporality": 1, "dataPoints": [{"asInt": "15"}]}}]}],
            }],
        }).encode("utf-8")
        assert post(int(port), f"/{secret}/v1/metrics", delta_payload, content_type="application/json")[0] == 200
        assert relay.forward_once()
        assert len(board.otlp) == 1
        assert board.otlp[0]["path"] == "/api/telemetry/otlp/v1/metrics"
        assert board.otlp[0]["headers"]["Authorization"] == f"Bearer {TOKEN}"
    finally:
        relay.stop()

def test_relay_response_content_type_ignores_header_suffix_and_crlf(relay):
    sock = socket.create_connection(("127.0.0.1", relay.port), timeout=5)
    try:
        body = b'{"resourceLogs":[]}'
        raw_req = (
            f"POST {LOGS} HTTP/1.1\r\n"
            f"Host: 127.0.0.1:{relay.port}\r\n"
            "Content-Type: application/json; charset=utf-8; evil=nope\r\n"
            f"Content-Length: {len(body)}\r\n"
            "Connection: close\r\n\r\n"
        ).encode("latin-1") + body
        sock.sendall(raw_req)
        raw_resp = b""
        while True:
            chunk = sock.recv(4096)
            if not chunk:
                break
            raw_resp += chunk
    finally:
        sock.close()
    head, _, resp_body = raw_resp.partition(b"\r\n\r\n")
    header_lines = head.decode("latin-1").split("\r\n")
    assert header_lines[0].startswith("HTTP/1.0 200") or header_lines[0].startswith("HTTP/1.1 200")
    ctype_lines = [h for h in header_lines[1:] if h.lower().startswith("content-type:")]
    assert ctype_lines == ["Content-Type: application/json"]
    assert resp_body == b"{}"
