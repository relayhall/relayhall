/**
 * Card 008d6ef1 slice C (Verifier V-196 K2): the pairing setup prompt and the
 * bootstrap Skill never tell the agent to approve its own device; the prompt
 * says the person approves it on the RelayHall page.
 *
 * The prompt has three renderers: this backend composer, its frontend mirror
 * (frontend/src/types/connections.ts) and the CLI's (cli/relayhall_pairing.py).
 * All three are compared with the same committed fixture; this suite holds the
 * backend side, `pairingPromptFixture.test.ts` the frontend side and
 * `cli/test_pairing_verbs.py` the CLI side.
 */
import * as fs from 'fs';
import * as path from 'path';
import {
  composePairingBootstrapPrompt,
  PAIRING_PERSON_APPROVES,
  ComposePairingBootstrapPromptInput,
} from '../utils/onboardingPack';

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const FIXTURE_DIR = path.join(__dirname, 'fixtures', 'pairing-bootstrap-prompt');
const SKILL_PATH = path.join(REPO_ROOT, 'skills', 'relayhall-connector-bootstrap', 'SKILL.md');

type FixtureCase = Omit<ComposePairingBootstrapPromptInput, 'sourceDigest'>;
const fixture = JSON.parse(fs.readFileSync(path.join(FIXTURE_DIR, 'inputs.json'), 'utf8')) as {
  cases: Record<string, FixtureCase>;
};
const CASES = Object.entries(fixture.cases);

function render(input: FixtureCase): string {
  return composePairingBootstrapPrompt({ ...input, sourceDigest: input.archiveSha256 });
}

describe('pairing setup prompt: one fixture for three renderers (backend side)', () => {
  it('has a case for Windows, macOS and Linux, and one with a confirmed trust root', () => {
    expect(CASES.map(([name]) => name).sort()).toEqual(['darwin-arm64', 'linux-x64', 'windows-x64', 'windows-x64-instance-trust']);
  });

  it.each(CASES)('%s: the backend composer equals the committed fixture byte for byte', (name, input) => {
    const expected = fs.readFileSync(path.join(FIXTURE_DIR, `${name}.txt`), 'utf8');
    expect(render(input)).toBe(expected);
  });
});

describe('K2: the prompt says the person approves on the page; it never tells the agent to approve', () => {
  it.each(CASES)('%s: the approval step follows the install run and precedes the check', (_name, input) => {
    const prompt = render(input);
    const lines = prompt.split('\n');
    const run = lines.findIndex((line) => line.startsWith('3. Run (piping the pairing code via stdin only'));
    const approves = lines.indexOf(`4. ${PAIRING_PERSON_APPROVES}`);
    const check = lines.indexOf('5. Confirm setup with: relayhall connector check');
    expect(run).toBeGreaterThan(-1);
    expect(approves).toBe(run + 1);
    expect(check).toBe(approves + 1);
  });

  it('the sentence names the person, the page and the prohibition', () => {
    expect(PAIRING_PERSON_APPROVES).toContain('I approve this device myself on the RelayHall page');
    expect(PAIRING_PERSON_APPROVES).toContain('never approve it yourself');
  });

  it.each(CASES)('%s: outside that one sentence the prompt never mentions approving', (_name, input) => {
    const prompt = render(input);
    expect(prompt.split(PAIRING_PERSON_APPROVES).length).toBe(2);
    expect(prompt.replace(PAIRING_PERSON_APPROVES, '')).not.toMatch(/approv/i);
    expect(prompt).not.toMatch(/pairing\s+approve/i);
  });

  it('the bootstrap Skill never tells the agent to approve a device', () => {
    const skill = fs.readFileSync(SKILL_PATH, 'utf8');
    // No approve command at all, in any form.
    expect(skill).not.toMatch(/pairing\s+approve/i);
    expect(skill).not.toMatch(/\/pairing\/[^\s`]*\/approve/i);
    // Every sentence that mentions approving says that the person does it, on the page.
    const sentences = skill.split(/(?<=[.!?])\s+|\n\s*\n/);
    const approving = sentences.filter((sentence) => /approv/i.test(sentence));
    for (const sentence of approving) {
      expect(sentence).toMatch(/\b(person|owner|you)\b/i);
      expect(sentence).toMatch(/\bpage\b/i);
      expect(sentence).not.toMatch(/\b(run|call|use|execute)\b[^.]*\bapprov/i);
    }
  });
});
