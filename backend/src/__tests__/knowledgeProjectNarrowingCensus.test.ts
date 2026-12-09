/**
 * S0a census (card 029705b4, Verifier condition C1): every place that can
 * release relayed knowledge to a caller admitted through Project coverage
 * decides through the ALLOW-LIST in KnowledgeProjectNarrowing.ts, and no place
 * decides by category.
 *
 * The census is anchored on the producers, not on a list of consumers:
 *   - `evaluateKnowledgeArms(` is the only producer of a read arm set (and of
 *     `coverageBasis`); `evaluateKnowledgeWriteArms(` the only producer of a
 *     write arm set; `{ projectArm: true }` the only way to ask for Project
 *     coverage directly.
 * Every non-test file that calls one of them is classified below. A new file
 * that calls one fails this test until it is classified: either it narrows
 * through the module (and the test checks it does), or it is exempt with a
 * stated reason (it releases no source item).
 */
import fs from 'fs';
import path from 'path';

const SRC = path.resolve(__dirname, '..');

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === '__tests__' || entry.name === 'node_modules') continue;
      out.push(...walk(full));
    } else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.d.ts')) {
      out.push(full);
    }
  }
  return out;
}

const FILES = walk(SRC).map((file) => ({
  rel: path.relative(SRC, file).split(path.sep).join('/'),
  text: fs.readFileSync(file, 'utf8'),
}));

/** Producers of a coverage decision. */
const PRODUCER = /\bevaluateKnowledgeArms\(|\bevaluateKnowledgeWriteArms\(|projectArm:\s*true/;

/** The helper calls a narrowing site must make (at least one). */
const HELPER = /\b(knowledgeProjectNarrowing|admitKnowledgeItems?|narrowingAdmitsUnplacedRead|projectCompartmentAdmits)\(/g;

/**
 * Files that release relayed items and therefore MUST narrow through the
 * module, with the minimum number of helper calls this slice put there.
 */
const NARROWING_SITES: Record<string, number> = {
  'services/KnowledgeFanoutExecutor.ts': 2, // search results, superseded `by` (matched Projects read under the clock)
  'services/KnowledgeGetExecutor.ts': 4, // v1 refusal, v2 answer placement
  'services/KnowledgeNotesRelay.ts': 3, // links/backlinks/neighbourhood/list narrowing; edges refusal
  'services/KnowledgeContentStatistics.ts': 2, // own statistics: unsupported for Project-only callers
  'services/KnowledgeDocumentStatusExecutor.ts': 2, // answer placement
  'services/KnowledgeDocumentsResolveExecutor.ts': 2, // no placement on the answer: refused
  'services/KnowledgeWriteExecutor.ts': 4, // resolved write target; attached_to read check
};

/** Files that call a producer but release no source item, with the reason. */
const EXEMPT: Record<string, string> = {
  'services/KnowledgeArmEvaluator.ts': 'the producer itself: computes coverageBasis, releases nothing',
  'services/CodeMapRelayService.ts': 'repository-gated: mapReadable() conceals before the dial; answers carry no compartment items',
  'routes/knowledge.ts': 'source listing (which sources are queryable), no item released',
  'services/GrantEffectService.ts': 'grant-effect evaluation, no item released',
  'services/KnowledgeCandidateAdmission.ts': 'candidate source selection for the fan-out, no item released',
  'services/KnowledgeProjectNarrowing.ts': 'the allow-list module',
};

/** Consumers that receive a narrowed relay result and must apply it to every released note. */
const RELAY_CONSUMERS: Record<string, RegExp> = {
  'services/KnowledgeLinksExecutor.ts': /admitKnowledgeItem\(relayed\.narrowing, page\.start\.placement\)[\s\S]*admitKnowledgeItems\(relayed\.narrowing, page\.links/,
  'services/KnowledgeBacklinksExecutor.ts': /admitKnowledgeItem\(relayed\.narrowing, page\.start\.placement\)[\s\S]*admitKnowledgeItems\(relayed\.narrowing, page\.backlinks/,
  'services/KnowledgeNeighbourhoodExecutor.ts': /admitKnowledgeItem\(relayed\.narrowing, page\.start\.placement\)[\s\S]*admitKnowledgeItems\(relayed\.narrowing, page\.nodes/,
  'services/KnowledgeNotesListExecutor.ts': /narrowingAdmitsUnplacedRead\(relayed\.narrowing\)[\s\S]*admitKnowledgeItems\(relayed\.narrowing, page\.notes/,
};

describe('S0a Project-coverage allow-list census (card 029705b4)', () => {
  it('no category deny-list survives anywhere in the source tree', () => {
    const offenders = FILES
      .filter(({ text }) => /\b(isNonProjectOnlyCategory|filterCategoriesForProjectCoverage|NON_PROJECT_KNOWLEDGE_CATEGORIES)\b/.test(text))
      .map(({ rel }) => rel);
    expect(offenders).toEqual([]);
  });

  it('every file that produces a coverage decision is classified (a new call site fails here)', () => {
    const producers = FILES.filter(({ text }) => PRODUCER.test(text)).map(({ rel }) => rel).sort();
    const classified = [...Object.keys(NARROWING_SITES), ...Object.keys(EXEMPT)].sort();
    expect(producers.filter((rel) => !classified.includes(rel))).toEqual([]);
  });

  it.each(Object.entries(NARROWING_SITES))('%s narrows through KnowledgeProjectNarrowing (>= %i helper calls)', (rel, minimum) => {
    const file = FILES.find((entry) => entry.rel === rel);
    expect(file).toBeDefined();
    expect(file!.text).toMatch(/from '\.\/KnowledgeProjectNarrowing'/);
    expect((file!.text.match(HELPER) ?? []).length).toBeGreaterThanOrEqual(minimum);
  });

  it.each(Object.entries(RELAY_CONSUMERS))('%s applies the relay narrowing to the start note and every released note', (rel, shape) => {
    const file = FILES.find((entry) => entry.rel === rel);
    expect(file).toBeDefined();
    expect(file!.text).toMatch(shape);
  });

  it('no narrowing site or relay consumer decides Project coverage by a category', () => {
    // A category may still be VALIDATED (declared, filtered as the caller asked), but the
    // coverage decision is the placement: no line may combine coverage with a category test.
    const sites = [...Object.keys(NARROWING_SITES), ...Object.keys(RELAY_CONSUMERS)];
    const offenders: string[] = [];
    for (const rel of sites) {
      const text = FILES.find((entry) => entry.rel === rel)!.text;
      text.split('\n').forEach((line, i) => {
        if (/coverageBasis|projectOnlyCovered|relayed\.narrowing|knowledgeProjectNarrowing|admitKnowledgeItems?\(/.test(line) && /categor/i.test(line)) offenders.push(`${rel}:${i + 1}`);
      });
    }
    expect(offenders).toEqual([]);
  });

  it('the allow-list module itself reads no category', () => {
    const text = FILES.find((entry) => entry.rel === 'services/KnowledgeProjectNarrowing.ts')!.text;
    const code = text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
    expect(code).not.toMatch(/categor/i);
  });
});
