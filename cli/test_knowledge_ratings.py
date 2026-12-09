"""Search ratings (knowledge views S9, selector amendment v1.4) on the CLI plane.

`knowledge search --explain` draws the same view as the dashboard from the same fields; the parity fixture
docs/contracts/knowledge-v2/fixtures-ratings-v1.4.json is read here as it is by the backend and dashboard suites.
"""
import importlib.machinery, importlib.util, json, sys
from pathlib import Path

FIXTURES = json.loads((Path(__file__).resolve().parent.parent / "docs" / "contracts" / "knowledge-v2" / "fixtures-ratings-v1.4.json").read_text(encoding="utf-8"))
FIXTURES_V15 = json.loads((Path(__file__).resolve().parent.parent / "docs" / "contracts" / "knowledge-v2" / "fixtures-ratings-v1.5.json").read_text(encoding="utf-8"))
# E1191 (RELAYHAL-6): the count line and No close match, read here as by the backend (MCP) and dashboard suites.
SUMMARY = json.loads((Path(__file__).resolve().parent.parent / "docs" / "contracts" / "knowledge-v2" / "fixtures-results-summary-v1.json").read_text(encoding="utf-8"))


def _summary_groups(case):
    return [{"results": [{"match": {"words": 0, "strength": r["strength"]}} if r.get("strength") else {} for r in g["results"]]}
            for g in case["groups"]]


def test_results_summary_parity_fixture():
    cli = load()
    assert cli.NO_CLOSE_MATCH_TEXT == SUMMARY["rules"]["noCloseMatchText"]
    for case in SUMMARY["cases"]:
        groups = _summary_groups(case)
        assert (case["name"], cli._results_count_text(groups)) == (case["name"], case["countText"])
        assert (case["name"], cli._answer_no_close_match(groups)) == (case["name"], case["noCloseMatch"])


def test_explain_prints_count_and_no_close_match_first_and_keeps_every_hit(monkeypatch, capsys):
    cli = load()
    weak = lambda i: {"handle": "w%d.k" % i, "title": "weak %d" % i, "score": 0.5, "match": {"meaning": 0.64, "words": 0, "strength": "weak"}}
    answer = {"coverage": {"answered": ["s", "t"], "consulted": ["s", "t"]}, "auditRef": "ka_x", "groups": [
        {"sourceId": "s", "sourceSlug": "notes", "results": [weak(1), weak(2)]},
        {"sourceId": "t", "sourceSlug": "code", "results": []},
    ]}
    monkeypatch.setattr(cli, "api", lambda *a, **k: answer)
    monkeypatch.setattr(sys, "argv", ["relayhall", "knowledge", "search", "blorptak vemmish", "--explain"])
    cli.main()
    lines = capsys.readouterr().out.splitlines()
    assert lines[:3] == ["2 results from 1 source", cli.NO_CLOSE_MATCH_TEXT, "== notes"]
    assert [l for l in lines if l.startswith("Rank ")] == ['Rank 1 "weak 1"', 'Rank 2 "weak 2"']


def test_explain_says_nothing_about_closeness_when_a_hit_is_strong_or_unrated(monkeypatch, capsys):
    cli = load()
    answer = {"coverage": {"answered": ["s"], "consulted": ["s"]}, "auditRef": "ka_x", "groups": [
        {"sourceId": "s", "sourceSlug": "notes", "results": [
            {"handle": "a.k", "title": "a", "score": 0.5, "match": {"meaning": 0.8, "words": 1, "strength": "strong"}},
            {"handle": "b.k", "title": "b", "score": 0.5}]},
    ]}
    monkeypatch.setattr(cli, "api", lambda *a, **k: answer)
    monkeypatch.setattr(sys, "argv", ["relayhall", "knowledge", "search", "needle", "--explain", "--limit-per-source", "25"])
    cli.main()
    out = capsys.readouterr().out
    assert out.startswith("2 results from 1 source\n== notes\n")
    assert "No close match" not in out


def load():
    spec = importlib.util.spec_from_loader("knowledge_ratings_cli", importlib.machinery.SourceFileLoader(
        "knowledge_ratings_cli", str(Path(__file__).parent / "relayhall")))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def emitted(case, index):
    hit = {"handle": "h%d.k" % index, "title": case["name"], "snippet": "", "contentKind": "docs", "score": case["source"]["score"], **case["emitted"]}
    if isinstance(hit.get("superseded"), dict) and hit["superseded"].get("by") is True:
        hit["superseded"] = {"by": "newer%d.k" % index}
    return hit


def test_every_fixture_case_draws_the_fixture_view():
    cli = load()
    for index, case in enumerate(FIXTURES["cases"]):
        assert cli._rating_view(emitted(case, index)) == case["view"], case["name"]


def test_the_bar_is_never_drawn_from_score():
    cli = load()
    view = cli._rating_view({"score": 0.5, "title": "t"})
    assert view["barPercent"] is None and view["barLabel"] is None


def test_explain_prints_rank_bar_chips_authority_and_superseded(monkeypatch, capsys):
    cli = load()
    calls = []
    hits = [emitted(case, index) for index, case in enumerate(FIXTURES["cases"])]
    answer = {"coverage": {"answered": ["s"], "consulted": ["s"]}, "groups": [{"sourceId": "s", "sourceSlug": "notes", "results": hits}], "auditRef": "ka_x"}
    monkeypatch.setattr(cli, "api", lambda *a, **k: calls.append(a) or answer)
    monkeypatch.setattr(sys, "argv", ["relayhall", "knowledge", "search", "needle", "--explain", "--include-superseded"])
    cli.main()
    assert calls[0][2] == {"protocol_version": 2, "q": "needle", "includeSuperseded": True, "limitPerSource": 8, "timeoutMs": 8000}
    out = capsys.readouterr().out
    assert "Rank 1 " in out and "Rank %d " % len(hits) in out
    assert "Score:" not in out
    assert "bar: [##########] 100% score" in out
    assert "bar: [#####.....] 50% score" in out
    assert "99% rank agreement" in out
    assert "bar: none (rank only)" in out
    assert "Words | Meaning | Canonical" in out
    assert "newer version: newer6.k" in out
    assert out.count("Superseded") == 2
    assert out.count("newer version:") == 1  # the word alone for the unreadable newer version


def test_search_without_the_flags_sends_neither(monkeypatch, capsys):
    cli = load()
    calls = []
    monkeypatch.setattr(cli, "api", lambda *a, **k: calls.append(a) or {"coverage": {}, "groups": []})
    monkeypatch.setattr(sys, "argv", ["relayhall", "knowledge", "search", "needle"])
    cli.main()
    assert "includeSuperseded" not in calls[0][2]
    assert json.loads(capsys.readouterr().out) == {"coverage": {}, "groups": []}  # the JSON answer, unchanged


def test_every_v15_fixture_case_and_group_matches_the_cli_view():
    cli = load()
    for case in FIXTURES_V15["cases"]:
        assert len(cli._kf_bm25_query_terms(case["query"])) == case["queryTermCount"], case["name"]
        hit = {"score": case["source"]["score"], **case["emitted"]}
        assert cli._match_view(hit, case["query"]) == case["view"], case["name"]
    for group_case in FIXTURES_V15["groups"]:
        group = {"results": group_case["hits"]}
        if "emittedReading" in group_case:
            group["reading"] = group_case["emittedReading"]
        assert cli._group_match_view(group) == group_case["view"], group_case["name"]


def test_explain_prints_v15_rank_match_rules_reading_no_strong_match_and_strips_controls(monkeypatch, capsys):
    cli = load()
    answer = {
        "coverage": {"answered": ["s1", "s2"], "consulted": ["s1", "s2"]},
        "groups": [
            {
                "sourceId": "s1",
                "sourceSlug": "notes",
                "reading": {
                    "kinds": ["code identifier"],
                    "rules": ["R3"],
                    "hint": "This looks like code.\x1b[31m Search a code source.",
                    "reranker": "skipped",
                },
                "results": [
                    {
                        "handle": "h1.k",
                        "title": "RRF note",
                        "snippet": "s",
                        "contentKind": "docs",
                        "score": 0.016393,
                        "match": {
                            "meaning": 0.84,
                            "words": 0.5,
                            "strength": "weak",
                            "wordScoreRaw": 6.42,
                            "rules": ["M3: newest\x1b[2J of 3 handovers"],
                        },
                    },
                    {
                        "handle": "h2.k",
                        "title": "Legacy hit",
                        "snippet": "s",
                        "contentKind": "docs",
                        "score": 0.016129,
                    },
                ],
            },
            {
                "sourceId": "s2",
                "sourceSlug": "archive",
                "reading": {"kinds": ["date"], "rules": ["R4"]},
                "results": [],
            },
        ],
        "auditRef": "ka_v15",
    }
    monkeypatch.setattr(cli, "api", lambda *a, **k: answer)
    monkeypatch.setattr(sys, "argv", ["relayhall", "knowledge", "search", "rrf_fuse score", "--explain"])
    cli.main()
    out = capsys.readouterr().out
    assert "Read as: code identifier | rules: R3 | re-ranker not applied" in out
    assert "hint: This looks like code.[31m Search a code source." in out or "Search a code source." in out
    assert "\x1b" not in out
    assert "   No strong match\nRank 1 " in out
    assert "   match: Meaning 0.84 · Words 2 of 4 (raw BM25 6.42)" in out
    assert "   rules: M3: newest" in out
    assert 'Rank 2 "Legacy hit"\n   match: not measured' in out
    assert "== archive\n   Read as: date | rules: R4\n   no matching authorized results" in out
    assert out.count("No strong match") == 1
    assert "Score:" not in out

