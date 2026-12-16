/*
 * DRIFT CONTROL — the frontend's pairing setup prompt equals the committed
 * fixture byte for byte (card 008d6ef1 slice C; Verifier V-196 K2).
 *
 * `composePairingBootstrapPrompt` here is a declared mirror of the backend
 * composer in `backend/src/utils/onboardingPack.ts` (the frontend image is
 * built from `frontend/` alone). The backend suite
 * `pairingPromptPersonApproves.test.ts` and the CLI suite
 * `cli/test_pairing_verbs.py` compare their renderers with the same fixture,
 * so the three copies cannot drift apart. It follows the cross-package
 * pattern of `connectionReservedSlugDrift.test.ts`.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { composeAgentExchangeBootstrapPrompt, PAIRING_PERSON_APPROVES, composePairingBootstrapPrompt, validateBoardOrigin } from './connections';

const HERE = dirname(fileURLToPath(import.meta.url));
const FIXTURE_DIR = join(HERE, '../../../backend/src/__tests__/fixtures/pairing-bootstrap-prompt');

type Case = Parameters<typeof composePairingBootstrapPrompt>[0];
const fixture = JSON.parse(readFileSync(join(FIXTURE_DIR, 'inputs.json'), 'utf-8')) as { cases: Record<string, Case> };
const CASES = Object.entries(fixture.cases);

describe('pairing setup prompt: frontend mirror equals the fixture', () => {
  it('covers a signed instance client in addition to the platform cases', () => {
    expect(CASES).toHaveLength(4);
  });

  it.each(CASES)('%s renders the committed text byte for byte', (name, input) => {
    const expected = readFileSync(join(FIXTURE_DIR, `${name}.txt`), 'utf-8');
    expect(composePairingBootstrapPrompt(input)).toBe(expected);
  });

  it.each(CASES)('%s: the person approves on the page; the agent is never told to approve', (_name, input) => {
    const prompt = composePairingBootstrapPrompt(input);
    expect(prompt).toContain(`\n4. ${PAIRING_PERSON_APPROVES}\n`);
    expect(prompt.replace(PAIRING_PERSON_APPROVES, '')).not.toMatch(/approv/i);
  });

  // Card 008d6ef1 slice B, T6: step 0 (`connector status`) after the download and
  // before `install`; the pairing code only on stdin, never after `install`.
  it.each(CASES)('%s: step 0 checks `connector status` before install; the code travels only on stdin', (_name, input) => {
    const prompt = composePairingBootstrapPrompt(input);
    const lines = prompt.split('\n');
    const status = lines.findIndex((line) => line.startsWith('2. Before installing, run: '));
    expect(lines[status - 1]).toMatch(/^1\. Download the RelayHall client/);
    expect(lines[status + (input.trustRoot ? 2 : 1)]).toContain('connector install');
    expect(lines[status]).toContain('connector status');
    expect(lines[status]).toContain(`harness ${input.harness} and board ${input.origin.replace(/\/+$/, '')}`);
    expect(lines[status]).toContain('stop here, change nothing, and ask me what to do');
    const code = input.pairingCode;
    expect(prompt.split(code).length - 1).toBe(1);
    const at = prompt.indexOf(code);
    expect(prompt[at - 1]).toBe("'");
    expect(prompt.slice(at + code.length)).toMatch(/^' \| /);
    expect(prompt.slice(prompt.indexOf('connector install'))).not.toContain(code);
  });

  it('V-209 (2): validates board origin host and refuses malformed origins before composing prompt', () => {
    expect(validateBoardOrigin('https://board.example/')).toBe('https://board.example');
    expect(validateBoardOrigin('http://127.0.0.1:8082')).toBe('http://127.0.0.1:8082');
    for (const bad of ['https://evil.example;rm -rf /', 'https://bad host', 'https://user@board.example', 'https://board.example/api', 'ftp://board.example']) {
      expect(validateBoardOrigin(bad)).toBeNull();
      expect(() => composePairingBootstrapPrompt({ ...fixture.cases['windows-x64'], origin: bad })).toThrow();
    }
  });
});

describe('verified bootstrap and VS Code metrics', () => {
  it.each(CASES)('%s pins the served set before extraction and execution', (_name, input) => {
    const prompt = composePairingBootstrapPrompt({ ...input, harness: 'vscode', harnessLabel: 'VS Code' });
    expect(prompt).toContain('/connectors/client/served-set');
    expect(prompt).toContain('Ed25519');
    expect(prompt).toContain('Stop on any mismatch');
    expect(prompt.indexOf(input.instanceKeyFingerprint)).toBeLessThan(prompt.indexOf('Then extract'));
    expect(prompt.indexOf('Then extract')).toBeLessThan(prompt.indexOf('connector status'));
    expect(prompt).toContain('/api/connectors/setup');
  });

  it('keeps direct exchange separate from signed install and requires explicit opt-in', () => {
    const input = fixture.cases['linux-x64'];
    const prompt = composeAgentExchangeBootstrapPrompt({ ...input, os: 'linux' });
    expect(prompt.split(input.pairingCode)).toHaveLength(2);
    expect(prompt).toContain('Follow that prompt only and stop here');
    expect(prompt).toContain('Stop on network errors or failed verification');
    expect(prompt).toContain('Only when no CLI and no supported distribution');
    expect(prompt).toContain('/api/connectors/pairing/exchange');
    expect(prompt).toContain('telemetrySetup');
    expect(prompt).toContain('/api/connectors/setup');
    expect(prompt).toContain('reporting.allowed is true');
    expect(prompt).toContain('ask me explicitly for consent before enabling metrics');
    expect(prompt).toContain('leave telemetry export off');
    expect(prompt).toContain('Never put the paired connector credential or any broad bearer token in OTEL_EXPORTER_OTLP_HEADERS or VS Code settings.json');
    expect(prompt).toContain('github.copilot.chat.otel.otlpEndpoint = "http://127.0.0.1:<port>/<secret>"');
    expect(prompt).toContain('github.copilot.chat.otel.captureContent = false');
    expect(prompt).toContain('github.copilot.chat.otel.captureIdentity = false');
    expect(prompt).toContain('settingsSync.ignoredSettings');
    expect(prompt).toContain('TEMPORALITY_PREFERENCE=delta');
    expect(prompt).toContain('/api/telemetry/otlp/v1/metrics');

    const nonVscode = composeAgentExchangeBootstrapPrompt({ ...input, harness: 'claude-code', harnessLabel: 'Claude Code', os: 'linux' });
    expect(nonVscode).not.toContain('github.copilot.chat.otel');
  });
});
