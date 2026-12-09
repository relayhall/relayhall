/**
 * The selector-v2 contract, pinned BY VALUE (card 40e0e542, selector amendment
 * v1.2; owner ruling E127 (5)).
 *
 * `docs/contracts/knowledge-v2/selector-v2.schema.json` is ONE contract with
 * two readers: the core validates its requests by hand (KnowledgeV2.ts), and a
 * source validates against a byte-identical copy of this file with a JSON
 * Schema validator. Nothing pinned the file before this amendment, so the two
 * copies could drift with no test noticing. The sha256 below is a constant
 * this suite does not compute from the file: it is the value recorded in
 * selector-amendment-v1.2.md, and a source keeps the same value in its own
 * parity test. Editing the schema without moving this pin turns the first test
 * red; moving the pin is a contract amendment, in the same change, with the
 * source's copy moving beside it.
 */
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { V2_QUERY_KEYS, RETRIEVAL_REASONS, DEADLINE_FIRED } from '../services/KnowledgeV2';
import { KNOWLEDGE_AUTHORITY_CLASSES, KNOWLEDGE_MATCH_STRENGTHS, KNOWLEDGE_RETRIEVERS, KNOWLEDGE_SCORE_KINDS } from '../services/KnowledgeResultValidator';

const SCHEMA = path.join(__dirname, '..', '..', '..', 'docs', 'contracts', 'knowledge-v2', 'selector-v2.schema.json');
// MOVED with RelayBrain S0b (card 029705b4, amendment v1.8: $defs.compartment.kind / .project and the rules
// tying them; the source's copy moved first in S0b). Before that with CodeMap v2 RM-1b (amendment v1.7).
const AMENDMENT = path.join(__dirname, '..', '..', '..', 'docs', 'contracts', 'knowledge-v2', 'selector-amendment-v1.8.md');

// MOVED with card 40e0e542 (selector amendment v1.2: $defs.query.includeArchive
// and $defs.descriptor.archiveCategories), then with card 3e0ae06e (amendment
// v1.3: $defs.sourceSearchRequest.budget_ms and
// $defs.sourceSearchResponse.deadline_fired), then with card 9d12548f
// (amendment v1.4, search ratings: $defs.result.explain/authorityClass/
// superseded, $defs.sourceSearchRequest.include_superseded,
// $defs.query.includeSuperseded, and the source's `original` folded in so the
// two copies are byte-identical again). The v1.3 file was
// 53d03a7fadf3a2bb7992a3f633881bac93dc40f5c7409349731805d342fe8f43; the v1.2 file was
// e557d432be1a6764f8ff95665f8d96929f9ca71bf57da19360a7091226acf99f; the v1.1 file was
// f13bbfb97ba6fb3bd5403e42af4c11aaad554fe1b93ebe7cd7ad1e4614003650.
// MOVED again with card 44f6f690 (amendment v1.5, SR-S1 + SR-S2: $defs.result.match
// and $defs.sourceSearchResponse.reading; v1.4 was fbde2a3f35f5dd7f68efc28b543991b287cd5342d8fe82c561de6e2fbfe025cc).
// MOVED again with CodeMap v2 RM-1b (amendment v1.7; v1.6 was 0b2aff22c784bdc8e35c9c0fc8a33fc933106dfe4063b2093649a3b39ea2d704).
// MOVED again with RelayBrain S0b (amendment v1.8; v1.7 was ce96989a324cbd5f2fd89ede55191a89d0f586cb9e13c54bfcf7f69984b27ecd).
const SELECTOR_V2_SCHEMA_SHA256 = '6fc2835f4e96ff8832cb59c40dd1546a43e78cadf2a6aa9a6266d4c76e22b563';

const raw = fs.readFileSync(SCHEMA);
const schema = JSON.parse(raw.toString('utf8')) as { $defs: Record<string, { properties?: Record<string, unknown>; additionalProperties?: boolean }> };

describe('selector-v2 schema pin (card 40e0e542)', () => {
  it('the selector-v2 schema file is the pinned bytes (MOVES with card 40e0e542)', () => {
    expect(crypto.createHash('sha256').update(raw).digest('hex')).toBe(SELECTOR_V2_SCHEMA_SHA256);
  });

  it('the amendment records the same sha256 the core pins', () => {
    expect(fs.readFileSync(AMENDMENT, 'utf8').match(/schema sha256 `([0-9a-f]{64})`/g)).toEqual([`schema sha256 \`${SELECTOR_V2_SCHEMA_SHA256}\``]);
  });

  it("the core's request allowlist is exactly the schema's query properties, and the query stays closed", () => {
    expect(Object.keys(schema.$defs.query.properties ?? {}).sort()).toEqual([...V2_QUERY_KEYS].sort());
    expect(schema.$defs.query.additionalProperties).toBe(false);
    expect(schema.$defs.query.properties?.includeArchive).toEqual({ type: 'boolean' });
    expect(schema.$defs.query.properties?.includeSuperseded).toEqual({ type: 'boolean' });
  });

  it('search ratings (amendment v1.4) are additive: score keeps its type and the result its required set', () => {
    const result = schema.$defs.result as unknown as { properties: Record<string, unknown>; required: string[] };
    expect(result.properties.score).toEqual({ type: 'number' });
    expect([...result.required].sort()).toEqual(['category', 'compartment', 'contentKind', 'ref', 'score', 'snippet', 'title']);
    expect(Object.keys(result.properties).sort()).toEqual(['authorityClass', 'category', 'compartment', 'contentKind', 'explain', 'match', 'original', 'parentRef', 'ref', 'score', 'snippet', 'superseded', 'title', 'updatedAt']);
    const match = result.properties.match as { properties: Record<string, { enum?: string[] }>; required: string[]; additionalProperties: boolean };
    expect(match.additionalProperties).toBe(false);
    expect(match.required).toEqual(['words']);
    expect(match.properties.strength.enum).toEqual([...KNOWLEDGE_MATCH_STRENGTHS]);
    expect((result.properties.authorityClass as { enum: string[] }).enum).toEqual([...KNOWLEDGE_AUTHORITY_CLASSES]);
    const explain = result.properties.explain as { properties: Record<string, { enum?: string[]; items?: { enum: string[] } }>; additionalProperties: boolean };
    expect(explain.additionalProperties).toBe(false);
    expect(explain.properties.retrievers.items?.enum).toEqual([...KNOWLEDGE_RETRIEVERS]);
    expect(explain.properties.scoreKind.enum).toEqual([...KNOWLEDGE_SCORE_KINDS]);
  });

  it('the descriptor declares archiveCategories; the source wire adds only budget_ms and deadline_fired (card 3e0ae06e); the filter and the retrieval reasons are unchanged', () => {
    expect(Object.keys(schema.$defs.descriptor.properties ?? {})).toContain('archiveCategories');
    // CodeMap v2 RM-1b (amendment v1.7): include_codemap and codemap_only join the source wire.
    expect(Object.keys(schema.$defs.sourceSearchRequest.properties ?? {}).sort()).toEqual(['assertion', 'budget_ms', 'codemap_only', 'filter', 'include_codemap', 'include_superseded', 'limit', 'protocol_version', 'q']);
    expect(schema.$defs.sourceSearchRequest.properties?.include_codemap).toMatchObject({ type: 'boolean' });
    expect(schema.$defs.sourceSearchRequest.properties?.codemap_only).toMatchObject({ type: 'boolean' });
    expect(schema.$defs.sourceSearchRequest.properties?.budget_ms).toEqual({ type: 'integer', minimum: 1, maximum: 8000 });
    expect(Object.keys(schema.$defs.sourceSearchResponse.properties ?? {}).sort()).toEqual(['deadline_fired', 'protocol_version', 'reading', 'results', 'retrieval', 'truncated']);
    const reading = schema.$defs.sourceSearchResponse.properties?.reading as { required: string[]; additionalProperties: boolean };
    expect(reading.additionalProperties).toBe(false);
    expect(reading.required).toEqual(['kinds', 'rules']);
    expect(schema.$defs.sourceSearchResponse.properties?.deadline_fired).toEqual({ enum: [...DEADLINE_FIRED] });
    // Both releases may ship in either order only because both shapes stay OPEN: a source built on the
    // v1.2 shape accepts budget_ms as an unknown property, and a v1.2 core ignores deadline_fired.
    expect(schema.$defs.sourceSearchRequest.additionalProperties).toBeUndefined();
    expect(schema.$defs.sourceSearchResponse.additionalProperties).toBeUndefined();
    expect(Object.keys(schema.$defs.filter.properties ?? {}).sort()).toEqual(['categories', 'kinds', 'version']);
    expect(schema.$defs.filter.additionalProperties).toBe(false);
    const reasons = ((schema.$defs.retrieval.properties?.reasons as { items: { enum: string[] } }).items.enum);
    expect(reasons).toEqual([...RETRIEVAL_REASONS]);
  });
});
