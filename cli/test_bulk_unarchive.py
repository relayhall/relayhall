import importlib.machinery
import importlib.util
import pathlib
import sys

CLI_PATH = pathlib.Path(__file__).with_name("relayhall")
loader = importlib.machinery.SourceFileLoader("relayhall_cli_bulk_unarchive_test", str(CLI_PATH))
spec = importlib.util.spec_from_loader("relayhall_cli_bulk_unarchive_test", loader)
cli = importlib.util.module_from_spec(spec)
loader.exec_module(cli)

T1 = "11111111-1111-4111-8111-111111111111"
T2 = "22222222-2222-4222-8222-222222222222"
KEY = "cli-bulk-unarchive-fixed-test-key"


def _run(monkeypatch, argv, response):
    calls = []

    def fake_api(method, path, body=None, headers=None, **kwargs):
        calls.append((method, path, body, headers or {}))
        return response

    monkeypatch.setattr(cli, "api", fake_api)
    monkeypatch.setattr(sys, "argv", ["relayhall", *argv])
    code = 0
    try:
        cli.main()
    except SystemExit as exc:
        code = int(exc.code or 0)
    return calls, code


def test_bulk_unarchive_sends_task_ids_reason_and_key(monkeypatch):
    calls, code = _run(
        monkeypatch,
        ["bulk-unarchive", T2, T1, "--reason", "reopened", "--idempotency-key", KEY],
        {"success": True, "batchId": "33333333-3333-4333-8333-333333333333", "results": [], "restoredCount": 0, "failedCount": 0},
    )
    assert code == 0
    assert calls == [
        ("POST", "/tasks/bulk-unarchive", {"taskIds": [T2, T1], "reason": "reopened"}, {"Idempotency-Key": KEY})
    ]


def test_bulk_unarchive_mints_idempotency_key_when_omitted(monkeypatch, capsys):
    calls, code = _run(monkeypatch, ["bulk-unarchive", T1], {"success": True, "results": []})
    assert code == 0
    sent = calls[0][3]["Idempotency-Key"]
    assert sent.startswith("cli-bulk-unarchive-") and 16 <= len(sent) <= 128
    assert f"Retry key: {sent}" in capsys.readouterr().err


def test_bulk_unarchive_refuses_more_than_200_before_request(monkeypatch):
    calls, code = _run(monkeypatch, ["bulk-unarchive", *([T1] * 201)], {"success": True})
    assert code == 2
    assert calls == []


def test_bulk_unarchive_refuses_short_key_before_sending(monkeypatch):
    calls, code = _run(monkeypatch, ["bulk-unarchive", T1, "--idempotency-key", "short"], {"success": True})
    assert code == 2
    assert calls == []


def test_bulk_unarchive_reports_read_back_drift_and_unavailable(monkeypatch, capsys):
    clean = {
        "success": True,
        "results": [{"id": T1, "restored": True, "restoredTo": "review", "code": "UNARCHIVED"}],
        "readBack": {"checked": 1, "clean": True, "drift": []},
    }
    _, code = _run(monkeypatch, ["bulk-unarchive", T1, "--idempotency-key", KEY], clean)
    assert code == 0
    assert "Read-back: 1 Task(s) checked, no drift" in capsys.readouterr().err

    dirty = {
        "success": True,
        "results": [{"id": T1, "restored": True, "restoredTo": "review", "code": "UNARCHIVED"}],
        "readBack": {
            "checked": 1,
            "clean": False,
            "drift": [{"id": T1, "field": "status", "expected": "review", "actual": "archived"}],
        },
    }
    _, code = _run(monkeypatch, ["bulk-unarchive", T1, "--idempotency-key", KEY], dirty)
    assert code == 1
    err = capsys.readouterr().err
    assert "Read-back found 1 difference(s)" in err
    assert f"{T1} status: expected review, found archived" in err

    unavailable = {
        "success": True,
        "results": [],
        "readBack": {"checked": 0, "clean": False, "drift": [], "unavailable": True},
    }
    _, code = _run(monkeypatch, ["bulk-unarchive", T1, "--idempotency-key", KEY], unavailable)
    assert code == 1
    assert "Read-back unavailable" in capsys.readouterr().err
