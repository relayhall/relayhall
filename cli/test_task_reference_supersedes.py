"""Review brief 3.3 - CLI plane of the review-evidence supersession link.

The automated Verifier treats an older failing Report as superseded only
through a Task Reference of kind `report` whose `metadata.supersedesReportId`
names it. These tests measure what `relayhall task-reference add --supersedes`
SENDS: the same route and body the REST, MCP and dashboard planes send, so the
server applies one validation and one authority to all of them.
"""
import importlib.util
import os
import sys

import pytest

HERE = os.path.dirname(os.path.abspath(__file__))


def load_cli():
    spec = importlib.util.spec_from_loader(
        "relayhall_cli", importlib.machinery.SourceFileLoader("relayhall_cli", os.path.join(HERE, "relayhall")))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


cli = load_cli()
TASK = "11111111-1111-4111-8111-111111111111"
NEWER = "22222222-2222-4222-8222-222222222222"
OLDER = "33333333-3333-4333-8333-333333333333"


class Recorder:
    def __init__(self):
        self.calls = []

    def __call__(self, method, path, data=None, **kwargs):
        self.calls.append((method, path, data))
        return {"success": True, "reference": {"id": "ref-1"}}


@pytest.fixture
def recorder(monkeypatch):
    rec = Recorder()
    monkeypatch.setattr(cli, "api", rec)
    monkeypatch.setattr(cli, "resolve_task_id", lambda value: value)
    return rec


def run(argv, monkeypatch):
    monkeypatch.setattr(sys, "argv", ["relayhall", *argv])
    cli.main()


def test_supersedes_sends_the_link_on_the_task_reference_route(recorder, monkeypatch):
    run(["task-reference", "add", TASK, "--kind", "report", "--target-id", NEWER,
         "--label", "Rework verdict", "--supersedes", OLDER], monkeypatch)
    assert recorder.calls == [("POST", f"/tasks/{TASK}/references", {
        "kind": "report", "targetId": NEWER, "targetUri": None, "label": "Rework verdict",
        "dryRun": False, "metadata": {"supersedesReportId": OLDER},
    })]


def test_supersedes_merges_with_other_metadata(recorder, monkeypatch):
    run(["task-reference", "add", TASK, "--kind", "report", "--target-id", NEWER, "--label", "L",
         "--metadata", '{"note": "kept"}', "--supersedes", OLDER, "--dry-run"], monkeypatch)
    assert recorder.calls[0][2]["metadata"] == {"note": "kept", "supersedesReportId": OLDER}
    assert recorder.calls[0][2]["dryRun"] is True


@pytest.mark.parametrize("argv", [
    ["--kind", "reference", "--target-id", NEWER],
    ["--kind", "report", "--target-uri", "/reports/x"],
])
def test_supersedes_without_a_report_target_is_refused_before_sending(recorder, argv, monkeypatch):
    with pytest.raises(SystemExit) as exit_info:
        run(["task-reference", "add", TASK, *argv, "--label", "L", "--supersedes", OLDER], monkeypatch)
    assert exit_info.value.code == 2
    assert recorder.calls == []
