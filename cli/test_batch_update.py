"""Card 2bc7b303 (Gap B): CLI `batch-update` verb and read-back reporting."""
import importlib.machinery
import importlib.util
import pathlib
import sys

CLI_PATH = pathlib.Path(__file__).with_name("relayhall")
loader = importlib.machinery.SourceFileLoader("relayhall_cli_batch_update_test", str(CLI_PATH))
spec = importlib.util.spec_from_loader("relayhall_cli_batch_update_test", loader)
cli = importlib.util.module_from_spec(spec)
loader.exec_module(cli)

T1 = "11111111-1111-4111-8111-111111111111"
T2 = "22222222-2222-4222-8222-222222222222"


PROJ = "12345678-1234-4123-8123-1234567890ab"


def _run(monkeypatch, argv, response):
    calls = []

    def fake_api(method, path, body=None, headers=None, **kwargs):
        if method == "GET" and path.startswith("/projects"):
            return {"projects": [{"id": PROJ, "name": "Alpha"}]}
        calls.append((method, path, body, headers))
        return response

    monkeypatch.setattr(cli, "api", fake_api)
    monkeypatch.setattr(sys, "argv", ["relayhall", *argv])
    code = 0
    try:
        cli.main()
    except SystemExit as exc:
        code = int(exc.code or 0)
    return calls, code


def test_batch_update_sends_patch_payload_with_all_fields(monkeypatch):
    calls, code = _run(
        monkeypatch,
        [
            "batch-update",
            T2,
            T1,
            "--status",
            "in-progress",
            "--priority",
            "high",
            "--project",
            "12345678-1234-4123-8123-1234567890ab",
            "--auto-start",
            "true",
            "--tags",
            "alpha, beta",
            "--notes",
            "batch-note",
            "--blocked-reason",
            "waiting",
            "--acknowledge-shepherd",
        ],
        {"success": True, "batchId": "b1", "total": 2, "succeeded": 2, "results": []},
    )
    assert code == 0
    assert calls == [
        (
            "PATCH",
            "/tasks/batch",
            {
                "ids": [T2, T1],
                "updates": {
                    "status": "in-progress",
                    "priority": "high",
                    "project": "12345678-1234-4123-8123-1234567890ab",
                    "autoStart": True,
                    "tags": ["alpha", "beta"],
                    "notes": "batch-note",
                    "blockedReason": "waiting",
                },
                "acknowledgeShepherd": True,
            },
            None,
        )
    ]


def test_batch_update_clears_nullable_fields_and_validates_inputs(monkeypatch):
    calls, code = _run(
        monkeypatch,
        ["batch-update", T1, "--project", "", "--auto-start", "false", "--tags", "", "--clear-notes", "--clear-blocked-reason"],
        {"success": True, "results": []},
    )
    assert code == 0
    assert calls[0][2]["updates"] == {
        "project": None,
        "autoStart": False,
        "tags": [],
        "notes": None,
        "blockedReason": None,
    }

    calls, code = _run(monkeypatch, ["batch-update", T1], {"success": True})
    assert code == 2 and calls == []

    calls, code = _run(monkeypatch, ["batch-update", *([T1] * 101), "--priority", "low"], {"success": True})
    assert code == 2 and calls == []


def test_batch_update_reports_read_back_clean_drift_and_unavailable(monkeypatch, capsys):
    clean = {
        "success": True,
        "results": [{"id": T1, "success": True}, {"id": T2, "success": True}],
        "readBack": {"checked": 2, "clean": True, "drift": []},
    }
    _, code = _run(monkeypatch, ["batch-update", T1, T2, "--priority", "high"], clean)
    assert code == 0
    assert "Read-back: 2 Task(s) checked, no drift" in capsys.readouterr().err

    dirty = {
        "success": True,
        "results": [{"id": T1, "success": True}],
        "readBack": {
            "checked": 1,
            "clean": False,
            "drift": [{"id": T1, "field": "priority", "expected": "high", "actual": "low"}],
        },
    }
    _, code = _run(monkeypatch, ["batch-update", T1, "--priority", "high"], dirty)
    assert code == 1
    err = capsys.readouterr().err
    assert "Read-back found 1 difference(s)" in err
    assert f"{T1} priority: expected high, found low" in err

    unavailable = {
        "success": True,
        "results": [{"id": T1, "success": True}],
        "readBack": {"checked": 0, "clean": False, "drift": [], "unavailable": True},
    }
    _, code = _run(monkeypatch, ["batch-update", T1, "--priority", "high"], unavailable)
    assert code == 1
    assert "Read-back unavailable" in capsys.readouterr().err


def test_batch_update_forwards_and_validates_idempotency_key(monkeypatch):
    key = "cli-batch-test-key-123456"
    calls, code = _run(
        monkeypatch,
        ["batch-update", T1, "--priority", "high", "--idempotency-key", key],
        {"success": True, "batchId": "b1", "total": 1, "succeeded": 1, "results": [{"id": T1, "success": True}]},
    )
    assert code == 0
    assert calls[0][3] == {"Idempotency-Key": key}

    bad_calls, bad_code = _run(
        monkeypatch,
        ["batch-update", T1, "--priority", "high", "--idempotency-key", "too-short"],
        {"success": True},
    )
    assert bad_code == 2
    assert bad_calls == []
