"""CC-3 CLI contract tests for run-start holds (409 TASK_CONTENT_UNCONFIRMED) and Brief gate."""
import importlib.machinery
import importlib.util
import io
import json
import sys
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path
import urllib.error


CLI_PATH = Path(__file__).parent / "relayhall"
TASK_ID = "11111111-1111-4111-8111-111111111111"
NOTICE_RUN_CHANGED = "This Task changed after your run started; the change is not confirmed"
NOTICE_OUTSIDE_RUN = "This Task has unconfirmed changes; the change is not confirmed"


def load_cli():
    spec = importlib.util.spec_from_loader(
        "relayhall_cli_cc3_holds",
        importlib.machinery.SourceFileLoader("relayhall_cli_cc3_holds", str(CLI_PATH)),
    )
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


cli = load_cli()


def run_cli_with_http_error(monkeypatch, argv, status_code, body_dict):
    def fake_urlopen(req, timeout=None):
        raw = json.dumps(body_dict).encode("utf-8")
        raise urllib.error.HTTPError(
            req.full_url,
            status_code,
            "Conflict",
            hdrs={"Content-Type": "application/json"},
            fp=io.BytesIO(raw),
        )

    monkeypatch.setattr(cli.urllib.request, "urlopen", fake_urlopen)
    monkeypatch.setattr(cli, "resolve_task_id", lambda value: TASK_ID)
    monkeypatch.setattr(cli, "get_api_url", lambda: "http://127.0.0.1:9")
    monkeypatch.setattr(cli, "get_token", lambda: "test-key")

    out = io.StringIO()
    err = io.StringIO()
    old_argv = sys.argv
    sys.argv = ["relayhall"] + argv
    code = 0
    try:
        with redirect_stdout(out), redirect_stderr(err):
            cli.main()
    except SystemExit as exc:
        code = int(exc.code) if exc.code is not None else 0
    finally:
        sys.argv = old_argv
    return code, out.getvalue(), err.getvalue()


def test_task_claim_409_task_content_unconfirmed_preserves_concealed_envelope(monkeypatch):
    payload = {
        "success": False,
        "code": "TASK_CONTENT_UNCONFIRMED",
        "error": f"Task {TASK_ID} content is unconfirmed for role implementer",
        "details": {"taskId": TASK_ID, "role": "implementer"},
    }
    code, _, err = run_cli_with_http_error(monkeypatch, ["task-claim", TASK_ID], 409, payload)
    assert code == 1
    assert "TASK_CONTENT_UNCONFIRMED" in err
    assert TASK_ID in err
    assert "implementer" in err
    assert "connector" not in err.lower()
    assert "owner" not in err.lower()


def test_brief_surfaces_one_line_unconfirmed_notice(monkeypatch):
    def fake_api(method, path, data=None, **kwargs):
        assert method == "POST"
        assert path == f"/tasks/{TASK_ID}/brief"
        return {"success": True, "brief": NOTICE_RUN_CHANGED, "content": NOTICE_RUN_CHANGED}

    monkeypatch.setattr(cli, "api", fake_api)
    monkeypatch.setattr(cli, "resolve_task_id", lambda value: TASK_ID)

    out = io.StringIO()
    err = io.StringIO()
    old_argv = sys.argv
    sys.argv = ["relayhall", "brief", TASK_ID]
    code = 0
    try:
        with redirect_stdout(out), redirect_stderr(err):
            cli.main()
    except SystemExit as exc:
        code = int(exc.code) if exc.code is not None else 0
    finally:
        sys.argv = old_argv

    assert code == 0
    assert out.getvalue().strip() == NOTICE_RUN_CHANGED
    assert err.getvalue() == ""


def test_brief_outside_run_unconfirmed_notice(monkeypatch):
    def fake_api(method, path, data=None, **kwargs):
        return {"success": True, "brief": NOTICE_OUTSIDE_RUN, "content": NOTICE_OUTSIDE_RUN}

    monkeypatch.setattr(cli, "api", fake_api)
    monkeypatch.setattr(cli, "resolve_task_id", lambda value: TASK_ID)

    out = io.StringIO()
    old_argv = sys.argv
    sys.argv = ["relayhall", "brief", TASK_ID]
    try:
        with redirect_stdout(out):
            cli.main()
    except SystemExit:
        pass
    finally:
        sys.argv = old_argv

    assert out.getvalue().strip() == NOTICE_OUTSIDE_RUN
