"""KV-S8: CLI `relayhall knowledge-content-statistics <source-id> [--json]` tests."""
import http.server
import importlib.machinery
import importlib.util
import json
import os
import subprocess
import sys
import threading

import pytest

CLI_PATH = os.path.join(os.path.dirname(__file__), "relayhall")
loader = importlib.machinery.SourceFileLoader("relayhall_cli_content_statistics", CLI_PATH)
spec = importlib.util.spec_from_loader(loader.name, loader)
cli = importlib.util.module_from_spec(spec)
loader.exec_module(cli)

RB_ID = "9540495c-426d-4864-8d1c-fe54efa922aa"


class Args:
    def __init__(self, source_id=RB_ID, json_out=False):
        self.source_id = source_id
        self.json = json_out


def answering(calls, status, body):
    def resource_api(method, path, data=None, headers=None):
        calls.append((method, path, data))
        return status, json.dumps(body)
    return resource_api


def run_cmd(args):
    with pytest.raises(SystemExit) as exit_info:
        cli.cmd_knowledge_content_statistics(args)
    return exit_info.value.code


def estate_envelope():
    return {
        "success": True,
        "schemaVersion": "rh.knowledge-source.content-statistics/1",
        "sourceId": RB_ID,
        "sourceName": "RelayBrain PROD",
        "audience": "estate",
        "supported": True,
        "broker": {
            "reachable": True,
            "asOf": "2026-11-16T16:00:00Z",
            "vaultNotes": {
                "total": 10529,
                "bySource": {"clawboard": 5107, "relayhall": 3800},
                "byTier": {"shared": 398, "public": 12, "groups": 25, "projects": 14, "personal": 919},
            },
            "vectors": {
                "ledgerNotes": 9671,
                "ledgerChunks": 109303,
                "livePoints": 112276,
                "byTier": {"kf_shared": {"notes": 398, "chunks": 1042, "livePoints": 1042}},
            },
            "retrievalEval": {"hybridMrr": 0.752, "recallAt5": 0.914, "evalDate": "2026-07-21"},
            "storage": {"usedBytes": 2362232012, "totalBytes": 33822867456, "usedPercent": 7},
            "sync": {"ok": True, "couchdbUp": True, "daemonUp": True, "couchdbVaultSizeBytes": 369623040},
            "gitSnapshot": {"ok": True, "ageSeconds": 420, "lastAt": None},
            "backup": {"ok": True, "ageSeconds": 39600, "lastAt": None},
            "restoreTest": {"ok": True, "ageSeconds": 115200, "lastAt": None},
            "privacyCanary": {"clean": True, "ageSeconds": 10800, "lastAt": None},
            "pipelines": [{"id": "clawboard", "label": "ClawBoard connector", "ageSeconds": 420, "lastRunAt": None, "items": 3811, "status": "ok"}],
            "vaultHealth": {"brokenLinks": 806, "missingFrontmatter": 187, "staleNotes": 2057, "duplicates": 4, "notesScanned": 10510, "orphans": 584, "wikilinkEdges": 21291},
            "notesOverTime": [{"date": "2026-11-16", "notes": 10529, "orphans": 584}],
        },
        "digestion": {"available": True, "digested": 42, "working": 2, "reviewPaused": 1, "failed": 0},
    }


def own_envelope():
    return {
        "success": True,
        "schemaVersion": "rh.knowledge-source.content-statistics/1",
        "sourceId": RB_ID,
        "sourceName": "RelayBrain PROD",
        "audience": "own",
        "supported": True,
        "indexComplete": True,
        "indexUpdatedAt": "2026-11-16T15:55:00Z",
        "readable": {
            "notes": 420,
            "mocs": 18,
            "documents": 7,
            "wikilinkEdges": 1120,
            "orphans": 14,
            "byTier": {"shared": 300, "public": 10, "groups": 20, "projects": 12, "personal": 5, "sources": 73},
        },
        "digestion": {"available": True, "digested": 5, "working": 1, "reviewPaused": 0, "failed": 1},
    }


def test_renders_estate_summary_and_calls_exact_route(monkeypatch, capsys):
    calls = []
    monkeypatch.setattr(cli, "resource_api", answering(calls, 200, estate_envelope()))
    assert run_cmd(Args()) == 0
    assert calls == [("GET", f"/knowledge-source-content-statistics/{RB_ID}", None)]
    out = capsys.readouterr().out
    assert "RelayBrain PROD" in out
    assert "Notes in vault: 10529" in out
    assert "Vector chunks indexed: 109303" in out
    assert "digested=42" in out


def test_renders_own_summary_and_handles_degraded_states(monkeypatch, capsys):
    monkeypatch.setattr(cli, "resource_api", answering([], 200, own_envelope()))
    assert run_cmd(Args()) == 0
    out = capsys.readouterr().out
    assert "Readable vault: notes=420, mocs=18, documents=7" in out
    assert "digested=5, working=1, reviewPaused=0, failed=1" in out

    down = estate_envelope()
    down["broker"] = {"reachable": False, "asOf": None}
    monkeypatch.setattr(cli, "resource_api", answering([], 200, down))
    assert run_cmd(Args()) == 0
    out_down = capsys.readouterr().out
    assert "Broker DOWN" in out_down
    assert "Notes in vault" not in out_down

    monkeypatch.setattr(cli, "resource_api", answering([], 200, {
        "success": True, "schemaVersion": "rh.knowledge-source.content-statistics/1",
        "sourceId": RB_ID, "sourceName": "Board", "audience": "estate", "supported": False,
    }))
    assert run_cmd(Args()) == 0
    assert "not supported" in capsys.readouterr().out


def test_strips_control_chars_and_passes_json_through(monkeypatch, capsys):
    env = own_envelope()
    env["sourceName"] = "Evil\x1b[31mSource\nLine"
    monkeypatch.setattr(cli, "resource_api", answering([], 200, env))
    assert run_cmd(Args()) == 0
    out = capsys.readouterr().out
    assert "\x1b" not in out

    monkeypatch.setattr(cli, "resource_api", answering([], 200, estate_envelope()))
    assert run_cmd(Args(json_out=True)) == 0
    assert json.loads(capsys.readouterr().out) == estate_envelope()


def test_wire_cli_dispatches_knowledge_content_statistics(tmp_path):
    seen = []

    class Handler(http.server.BaseHTTPRequestHandler):
        def do_GET(self):  # noqa: N802
            seen.append((self.path, self.headers.get("Authorization")))
            payload = json.dumps(own_envelope()).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)

        def log_message(self, *args):
            pass

    server = http.server.HTTPServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        env = dict(
            os.environ,
            RELAYHALL_API_URL=f"http://127.0.0.1:{server.server_port}",
            RELAYHALL_TOKEN="eyJ.session.jwt",
            HOME=str(tmp_path),
        )
        res = subprocess.run([sys.executable, CLI_PATH, "knowledge-content-statistics", RB_ID], env=env, capture_output=True, text=True, timeout=60)
    finally:
        server.shutdown()
    assert res.returncode == 0, res.stderr
    assert seen == [(f"/knowledge-source-content-statistics/{RB_ID}", "Bearer eyJ.session.jwt")]
