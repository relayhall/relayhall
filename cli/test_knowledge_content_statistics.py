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

RB_ID = "00000000-0000-4000-8000-0000000000c1"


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
        "sourceName": "RelayBrain Primary",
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
        "sourceName": "RelayBrain Primary",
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
    assert "RelayBrain Primary" in out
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


def test_renders_native_relaybrain_estate_without_broker_down(monkeypatch, capsys):
    native_env = {
        "success": True,
        "schemaVersion": "rh.knowledge-source.content-statistics/1",
        "sourceId": RB_ID,
        "sourceName": "RelayBrain Standalone",
        "audience": "estate",
        "supported": True,
        "broker": {"reachable": False, "asOf": None},
        "native": {
            "available": True,
            "notes": {
                "total": 42,
                "mocs": 3,
                "documents": 5,
                "links": 19,
                "orphans": 2,
                "byTier": {"shared": 12, "public": 10, "groups": 8, "projects": 7, "personal": 5},
            },
            "vectors": {
                "available": True,
                "activeGeneration": 2,
                "modelId": "bge-m3",
                "dimensions": 1024,
                "indexedItems": 40,
                "chunks": 120,
                "projections": 120,
            },
            "storage": {"casObjects": 9, "casBytes": 4096},
        },
        "digestion": {"available": True, "digested": 5, "working": 0, "reviewPaused": 0, "failed": 0},
    }
    monkeypatch.setattr(cli, "resource_api", answering([], 200, native_env))
    assert run_cmd(Args()) == 0
    out = capsys.readouterr().out
    assert "Native RelayBrain OK" in out
    assert "Native notes: total=42, mocs=3, documents=5, links=19, orphans=2" in out
    assert "Native vector index: model=bge-m3, items=40, chunks=120, projections=120, dim=1024" in out
    assert "CAS storage: objects=9, size=4.0 KB" in out
    assert "Broker DOWN" not in out
    assert "kf_" not in out


def test_renders_adapted_relaybrain_stats_v2_estate_and_own_note_types(monkeypatch, capsys):
    # E1126: Core adapts RelayBrain's stats_version 2 nativeStore; unreported fields arrive as null.
    v2_env = {
        "success": True,
        "schemaVersion": "rh.knowledge-source.content-statistics/1",
        "sourceId": RB_ID,
        "sourceName": "RelayBrain Turnkey",
        "audience": "estate",
        "supported": True,
        "broker": {"reachable": False, "asOf": None},
        "native": {
            "available": True,
            "asOf": "2026-11-29T03:20:41Z",
            "notes": {"total": 1, "mocs": 0, "documents": 0, "links": 0, "orphans": None, "byTier": None, "compartments": 3},
            "vectors": {
                "available": False, "activeGeneration": None, "modelId": None, "dimensions": None,
                "indexedItems": None, "chunks": None, "projections": 0, "metric": None, "coverageRatio": 0,
            },
        },
        "digestion": {"available": True, "digested": 0, "working": 0, "reviewPaused": 0, "failed": 0},
    }
    monkeypatch.setattr(cli, "resource_api", answering([], 200, v2_env))
    assert run_cmd(Args()) == 0
    out = capsys.readouterr().out
    assert "Native RelayBrain OK | Vectors: unavailable" in out
    assert "Native notes: total=1, mocs=0, documents=0, links=0, orphans=-, compartments=3" in out
    assert "None" not in out
    assert "CAS storage" not in out
    assert "Broker DOWN" not in out

    own_env = {
        "success": True,
        "schemaVersion": "rh.knowledge-source.content-statistics/1",
        "sourceId": RB_ID,
        "sourceName": "RelayBrain Turnkey",
        "audience": "own",
        "supported": True,
        "indexComplete": True,
        "indexUpdatedAt": "2026-11-29T03:20:41Z",
        "readable": {"notes": 3, "mocs": 1, "documents": 1, "wikilinkEdges": 0, "orphans": 0, "byTier": None,
                     "byNoteType": {"note": 1, "moc": 1, "document": 1}},
        "digestion": {"available": True, "digested": 0, "working": 0, "reviewPaused": 0, "failed": 0},
    }
    monkeypatch.setattr(cli, "resource_api", answering([], 200, own_env))
    assert run_cmd(Args()) == 0
    out = capsys.readouterr().out
    assert "By note type: document=1, moc=1, note=1" in out
    assert "By tier:" not in out


def test_default_source_is_all_and_forwards_growth_flags(monkeypatch, capsys):
    calls = []
    all_env = {
        "success": True,
        "schemaVersion": "rh.knowledge-source.content-statistics/1",
        "mode": "all",
        "audience": "estate",
        "sources": [
            {"sourceId": "00000000-0000-4000-8000-0000000000b0", "sourceName": "Board\x1b[31m", "inProcess": True, "status": "ok", "summaryCount": 25},
            {"sourceId": RB_ID, "sourceName": "RelayBrain", "inProcess": False, "status": "unavailable", "summaryCount": None},
        ],
        "combined": {
            "sourcesTotal": 2,
            "sourcesOnline": 1,
            "sourcesUnsupported": 0,
            "sourcesUnavailable": 1,
            "searchableObjects": 25,
            "boardReports": 5,
            "boardReportsPinned": 1,
            "boardTasks": 12,
            "boardTasksOpen": 6,
            "boardTasksCompleted": 6,
            "boardProjects": 3,
            "boardSkills": 5,
            "externalNotes": None,
            "externalDocuments": None,
            "boardSearchCoverage": {"engine": "pg_trgm", "extensionInstalled": True, "readableIndexed": 22, "overallCoverageRatio": 1},
        },
    }
    monkeypatch.setattr(cli, "resource_api", answering(calls, 200, all_env))
    args = Args(source_id=None)
    args.granularity = "day"
    args.window_days = 30
    args.kind = "task"
    assert run_cmd(args) == 0
    assert calls[0][1] == "/knowledge-source-content-statistics/all?granularity=day&windowDays=30&kind=task"
    out = capsys.readouterr().out
    assert "Knowledge overview: All sources [audience: estate]" in out
    assert "External knowledge: unavailable" in out
    assert "Board search coverage: engine=pg_trgm, extension=ready, readableIndexed=22, coverage=100%" in out
    assert "\x1b" not in out


def test_renders_board_overview_stats_and_indexes_inertly(monkeypatch, capsys):
    calls = []
    board_env = {
        "success": True,
        "schemaVersion": "rh.knowledge-source.content-statistics/1",
        "sourceId": "00000000-0000-4000-8000-0000000000b0",
        "sourceName": "RelayHall",
        "inProcess": True,
        "audience": "estate",
        "supported": True,
        "board": {
            "available": True,
            "kpis": {
                "reports": {"active": 8, "archived": 2, "pinned": 3},
                "tasks": {"active": 14, "todo": 5, "inProgress": 3, "review": 2, "completed": 3, "stuck": 1},
                "projects": {"active": 4, "archived": 1},
                "skills": {"total": 5},
            },
            "searchCoverage": {
                "engine": "pg_trgm",
                "extensionInstalled": True,
                "compartments": [
                    {"compartment": "reports", "readableCount": 8, "indexedCount": 8, "totalActiveCount": 8},
                    {"compartment": "tasks", "readableCount": 14, "indexedCount": 14, "totalActiveCount": 14},
                ],
                "indexes": [{"name": "idx_reports_title_trgm", "table": "reports", "valid": True}],
                "overallCoverageRatio": 1,
            },
            "growth": {
                "granularity": "week",
                "windowDays": 90,
                "priorBaselineTotal": 10,
                "buckets": [{"bucketDate": "2026-12-07", "newTotal": 4, "cumulativeTotal": 14}],
            },
        },
    }
    monkeypatch.setattr(cli, "resource_api", answering(calls, 200, board_env))
    assert run_cmd(Args(source_id="00000000-0000-4000-8000-0000000000b0")) == 0
    out = capsys.readouterr().out
    assert "Knowledge overview: RelayHall (00000000-0000-4000-8000-0000000000b0) [audience: estate, board]" in out
    assert "Search coverage: engine=pg_trgm, extension=ready, coverage=100%" in out
    assert "pg_trgm/order indexes: valid=1/1" in out
    assert "Growth: window=90d, granularity=week, latestTotal=14, windowAdded=4" in out
