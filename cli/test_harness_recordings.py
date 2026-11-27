"""S-B0 (card fd45804f): ring-side facts from REAL harness stdout, kept executable.

Fixtures in `harness_recordings/` (identifying ids replaced by placeholders):
  claude-code-print-result.json  `claude -p --output-format json`, Claude Code 2.1.246.
                                 The stored login had expired (api_error), so the
                                 counts are 0; the field NAMES are the real ones.
  codex-exec-x1.json             `codex exec --json`, Codex 0.167.0-alpha.3.2, turn 1.
  codex-exec-x2-resume.json      `codex exec resume --json` of the same thread, turn 2.
The Codex OTLP exports of the same two runs live beside the backend fixtures and
are read here to prove that `turn.completed.usage` is cumulative per thread.
"""
import json
import os
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
REC = os.path.join(HERE, "harness_recordings")
OTLP = os.path.join(HERE, "..", "backend", "src", "__tests__", "fixtures", "telemetry-recordings")


def load(name):
    with open(os.path.join(REC, name), encoding="utf-8") as f:
        return json.load(f)


def turn_usage(name):
    done = [e for e in load(name)["events"] if e.get("type") == "turn.completed"]
    assert len(done) == 1, done
    return done[0]["usage"]


def last_response_completed(name):
    with open(os.path.join(OTLP, name), encoding="utf-8") as f:
        raw = json.load(f)
    out = []
    for req in raw["requests"]:
        for rl in json.loads(req["bodyText"])["resourceLogs"]:
            for sl in rl["scopeLogs"]:
                for r in sl["logRecords"]:
                    a = {x["key"]: list(x["value"].values())[0] for x in r.get("attributes", [])}
                    if a.get("event.name") == "codex.sse_event" and a.get("event.kind") == "response.completed":
                        out.append(a)
    return out[-1]


class ClaudeResultUsage(unittest.TestCase):
    def test_result_usage_names_match_what_the_ring_reads(self):
        res = load("claude-code-print-result.json")["result"]
        self.assertEqual(res["type"], "result")
        usage = res["usage"]
        for key in ("input_tokens", "output_tokens", "cache_read_input_tokens", "cache_creation_input_tokens"):
            self.assertIn(key, usage)
            self.assertIsInstance(usage[key], int)
        self.assertIn("thinking_tokens", usage["output_tokens_details"])
        self.assertIn("total_cost_usd", res)
        self.assertIn("duration_ms", res)
        self.assertIn("modelUsage", res)

    def test_result_states_no_effort(self):
        res = load("claude-code-print-result.json")["result"]
        self.assertNotIn("effort", json.dumps(res))


class CodexTurnUsage(unittest.TestCase):
    NAMES = {"input_tokens", "cached_input_tokens", "cache_write_input_tokens", "output_tokens", "reasoning_output_tokens"}

    def test_turn_completed_usage_names(self):
        self.assertEqual(set(turn_usage("codex-exec-x1.json")), self.NAMES)
        self.assertEqual(set(turn_usage("codex-exec-x2-resume.json")), self.NAMES)

    def test_turn_one_equals_its_own_model_response(self):
        u1 = turn_usage("codex-exec-x1.json")
        r1 = last_response_completed("codex-x1-exec.json")
        self.assertEqual(u1["input_tokens"], int(r1["input_token_count"]))
        self.assertEqual(u1["output_tokens"], int(r1["output_token_count"]))

    def test_turn_usage_is_cumulative_over_the_thread(self):
        u1 = turn_usage("codex-exec-x1.json")
        u2 = turn_usage("codex-exec-x2-resume.json")
        r2 = last_response_completed("codex-x2-exec-resume.json")
        self.assertEqual(u2["input_tokens"], u1["input_tokens"] + int(r2["input_token_count"]))
        self.assertEqual(u2["cached_input_tokens"], u1["cached_input_tokens"] + int(r2["cached_token_count"]))
        self.assertEqual(u2["output_tokens"], u1["output_tokens"] + int(r2["output_token_count"]))

    def test_cached_input_is_inside_input(self):
        u = turn_usage("codex-exec-x1.json")
        self.assertLessEqual(u["cached_input_tokens"], u["input_tokens"])


if __name__ == "__main__":
    unittest.main()
