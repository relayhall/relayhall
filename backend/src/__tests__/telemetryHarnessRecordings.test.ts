/**
 * S-B0 (card fd45804f): the facts the telemetry second-wave design left open,
 * asserted against REAL harness exports so they stay executable.
 *
 * Fixtures: `__tests__/fixtures/telemetry-recordings/`. Each file holds every
 * OTLP/HTTP JSON logs request one run sent to a loopback capture receiver,
 * with identifying values (ids, account, organization, email, host name)
 * replaced by obvious placeholders; `sha256` is over the committed bodyText.
 * They are deliberately NOT under `fixtures/otlp/`, so the existing replay
 * suites do not pick them up before S-C1 adds a Codex translation.
 *
 * Runs (all non-interactive, prompt "reply with the word ok", prompt logging off):
 *   claude-code-c1..c4  Claude Code 2.1.246 `-p`; its stored login had expired,
 *                       so each run ended in api_error before a model call. The
 *                       export itself is real and is what settles Q2 below.
 *   codex-x1, codex-x2  Codex 0.167.0-alpha.3.2 `exec`, then `exec resume` of
 *                       the same thread in a new process.
 */
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';

const ROOT = path.join(__dirname, 'fixtures', 'telemetry-recordings');

interface Rec { event: string; attrs: Record<string, { type: string; value: unknown }>; scope: string; resource: Record<string, unknown> }

function load(name: string): { raw: any; records: Rec[] } {
  const raw = JSON.parse(fs.readFileSync(path.join(ROOT, name), 'utf8'));
  const records: Rec[] = [];
  for (const req of raw.requests) {
    expect(crypto.createHash('sha256').update(req.bodyText).digest('hex')).toBe(req.sha256);
    expect(req.contentType).toBe('application/json');
    const body = JSON.parse(req.bodyText);
    for (const rl of body.resourceLogs) {
      const resource: Record<string, unknown> = {};
      for (const a of rl.resource.attributes) resource[a.key] = Object.values(a.value)[0];
      for (const sl of rl.scopeLogs) {
        for (const r of sl.logRecords) {
          const attrs: Rec['attrs'] = {};
          for (const a of r.attributes ?? []) {
            const [type, value] = Object.entries(a.value)[0] as [string, unknown];
            attrs[a.key] = { type, value };
          }
          records.push({ event: String(attrs['event.name']?.value ?? ''), attrs, scope: sl.scope.name, resource });
        }
      }
    }
  }
  return { raw, records };
}

const num = (r: Rec, k: string): number => Number(r.attrs[k].value);

describe('S-B0 Claude Code recordings (2.1.246)', () => {
  const c1 = load('claude-code-c1-env.json');

  it('exports logs with the env names the installer would write, as service claude-code', () => {
    expect(c1.raw.requestCount).toBeGreaterThan(0);
    for (const r of c1.records) {
      expect(r.resource['service.name']).toBe('claude-code');
      expect(r.scope).toBe('com.anthropic.claude_code.events');
    }
    expect(c1.records.map((r) => r.event)).toEqual(['user_prompt', 'api_error']);
  });

  it('redacts the prompt by default and states the effort it ran with', () => {
    const prompt = c1.records.find((r) => r.event === 'user_prompt')!;
    expect(prompt.attrs.prompt.value).toBe('<REDACTED>');
    const err = c1.records.find((r) => r.event === 'api_error')!;
    expect(err.attrs.effort).toEqual({ type: 'stringValue', value: 'low' });
    expect(typeof err.attrs.model.value).toBe('string');
  });

  it('carries identity attributes the relay forwards and Tier 0 must drop', () => {
    for (const k of ['user.id', 'user.email', 'organization.id', 'user.account_uuid', 'user.account_id', 'session.id']) {
      expect(c1.records[0].attrs[k]).toBeDefined();
    }
  });

  // Q2: a per-run --settings env beats a settings FILE env block, but NOT the process environment.
  it.each([
    ['claude-code-c1-env.json', true],          // process env on
    ['claude-code-c2-env-override.json', true], // process env on + --settings off: still exports
    ['claude-code-c4-file.json', true],         // settings file on
    ['claude-code-c3-file-override.json', false], // settings file on + --settings off: silent
  ])('%s exported: %s', (name, exported) => {
    const { raw } = load(name);
    expect(raw.requestCount > 0).toBe(exported);
    expect(raw.requests.length).toBe(raw.requestCount);
  });
});

describe('S-B0 Codex recordings (0.167.0-alpha.3.2)', () => {
  const x1 = load('codex-x1-exec.json');
  const x2 = load('codex-x2-exec-resume.json');
  const logs = (s: { records: Rec[] }) => s.records.filter((r) => r.scope === 'codex_otel.log_only');

  it('names its service codex_exec, not codex', () => {
    for (const r of [...x1.records, ...x2.records]) expect(r.resource['service.name']).toBe('codex_exec');
  });

  it('emits these log event names on an exec run', () => {
    const names = new Set(logs(x1).map((r) => r.event));
    expect([...names].sort()).toEqual([
      'codex.api_request', 'codex.conversation_starts', 'codex.sse_event', 'codex.startup_phase',
      'codex.turn_ttft', 'codex.user_prompt', 'codex.websocket_connect', 'codex.websocket_request',
    ]);
  });

  it('states model and reasoning effort on conversation_starts and on each completed response', () => {
    const start = logs(x1).find((r) => r.event === 'codex.conversation_starts')!;
    expect(start.attrs.reasoning_effort.value).toBe('low');
    expect(typeof start.attrs.model.value).toBe('string');
    const last = logs(x1).filter((r) => r.event === 'codex.sse_event').pop()!;
    expect(last.attrs.model_reasoning_effort.value).toBe('low');
  });

  it('codex.api_request is a /models call, not a model call', () => {
    for (const r of logs(x1).filter((r) => r.event === 'codex.api_request')) {
      expect(r.attrs.endpoint.value).toBe('/models');
      expect(r.attrs.input_token_count).toBeUndefined();
    }
  });

  it('response.completed carries the token names, in mixed value types', () => {
    const done = logs(x1).filter((r) => r.event === 'codex.sse_event' && r.attrs['event.kind'].value === 'response.completed');
    const last = done[done.length - 1];
    expect(Object.fromEntries(['input_token_count', 'output_token_count', 'tool_token_count', 'cached_token_count',
      'cache_write_token_count', 'reasoning_token_count'].map((k) => [k, last.attrs[k].type]))).toEqual({
      input_token_count: 'stringValue', output_token_count: 'stringValue', tool_token_count: 'stringValue',
      cached_token_count: 'intValue', cache_write_token_count: 'intValue', reasoning_token_count: 'intValue',
    });
    // tool_token_count is the request TOTAL (input + output), not a tool share
    for (const r of done) expect(num(r, 'tool_token_count')).toBe(num(r, 'input_token_count') + num(r, 'output_token_count'));
    // cached input is INSIDE input
    expect(num(last, 'cached_token_count')).toBeLessThanOrEqual(num(last, 'input_token_count'));
  });

  it('each exec sends a start-up prewarm response.completed before the turn', () => {
    for (const run of [x1, x2]) {
      const done = logs(run).filter((r) => r.event === 'codex.sse_event');
      expect(done).toHaveLength(2);
      expect(num(done[0], 'output_token_count')).toBe(0);
      expect(done[0].attrs.model_reasoning_effort).toBeUndefined();
      expect(done[1].attrs.model_reasoning_effort).toBeDefined();
    }
  });

  it('redacts the prompt with log_user_prompt=false and keys every record by one conversation.id', () => {
    const p = logs(x1).find((r) => r.event === 'codex.user_prompt')!;
    expect(p.attrs.prompt.value).toBe('[REDACTED]');
    const ids = new Set([...logs(x1), ...logs(x2)].map((r) => r.attrs['conversation.id']?.value).filter(Boolean));
    expect(ids.size).toBe(1);
  });
});
