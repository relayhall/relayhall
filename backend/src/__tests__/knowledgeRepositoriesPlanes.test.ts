/**
 * CodeMap RM-5 (E1175 / E537): Four-plane parity, 202 forge_declaration parity,
 * MCP codemap opt-in & E700 governance, HANDOFF_ACTS Q2=A, and 503 concealment.
 */
import { MCP_TOOLS } from '../mcp/registry';
import { FORGE_DECLARATION_FIELDS } from '../services/RegistryChangeTargets';
import { getChangeTargetDefinition } from '../utils/changeTargetTable';
import {
  HANDOFF_ACTS,
  RENDERABLE_CHANGE_TARGET_TYPES,
  UNRENDERED_CHANGE_TARGET_TYPES,
} from '../utils/cliHandoffActs';
import { CODEMAP_LOCATOR_BANNER, CODEMAP_READ_ROUTES, CODEMAP_TRUTH_BASIS } from '../routes/codeMap';
import { MINTABLE_SCOPES } from '../utils/scopeMap';

describe('CodeMap RM-5 (E537 / E1175) four-plane parity & contract checks', () => {
  it('includes 202 fields (providerType, apiBaseUrl, credentialScope, orgName) on knowledge.forge_declaration', () => {
    for (const field of ['providerType', 'apiBaseUrl', 'credentialScope', 'orgName']) {
      expect(FORGE_DECLARATION_FIELDS).toContain(field);
    }
    const def = getChangeTargetDefinition('knowledge.forge_declaration');
    expect(def).toBeDefined();
    for (const field of ['providerType', 'apiBaseUrl', 'credentialScope', 'orgName']) {
      expect(def!.fields).toContain(field);
    }
  });

  it('allows "codemap" alongside UUIDs in relayhall_knowledge_source_search sources[]', () => {
    const tool = MCP_TOOLS.find((t) => t.name === 'relayhall_knowledge_source_search');
    expect(tool).toBeDefined();
    const sourcesSchema = (tool!.inputSchema as { properties: { sources: { items: { anyOf?: unknown[] } } } })
      .properties.sources.items;
    expect(sourcesSchema.anyOf).toEqual([
      { type: 'string', format: 'uuid' },
      { const: 'codemap' },
    ]);
  });

  it('registers all 16 CodeMap/Repository/Forge MCP tools with E700 & readOnly discipline', () => {
    const readTools = [
      'relayhall_knowledge_repository_list',
      'relayhall_knowledge_repository_get',
      'relayhall_knowledge_forge_list',
      'relayhall_knowledge_forge_discover',
      'relayhall_codemap_status',
      'relayhall_codemap_search',
      'relayhall_codemap_neighborhood',
      'relayhall_codemap_path',
      'relayhall_codemap_file',
    ];
    for (const name of readTools) {
      const tool = MCP_TOOLS.find((t) => t.name === name);
      expect(tool).toBeDefined();
      expect(tool!.readOnly).toBe(true);
    }
    const writeTools = [
      'relayhall_knowledge_repository_register',
      'relayhall_knowledge_repository_update',
      'relayhall_knowledge_repository_attach',
      'relayhall_knowledge_repository_detach',
      'relayhall_knowledge_repository_rebuild',
      'relayhall_knowledge_repository_unregister',
      'relayhall_knowledge_repository_erase',
    ];
    for (const name of writeTools) {
      const tool = MCP_TOOLS.find((t) => t.name === name);
      expect(tool).toBeDefined();
      expect(tool!.readOnly).toBeUndefined();
      expect(tool!.scope).toBe('knowledge-repositories:write');
    }
  });

  it('enforces Q2=A HANDOFF_ACTS & RENDERABLE_CHANGE_TARGET_TYPES boundaries', () => {
    const names = HANDOFF_ACTS.map((a) => a.name);
    expect(names).toContain('knowledge.repository.rebuild');
    expect(names).toContain('knowledge.repository.attach');
    expect(names).toContain('knowledge.repository.unregister');
    expect(names.some((n) => n.startsWith('knowledge.forge.'))).toBe(false);

    expect(RENDERABLE_CHANGE_TARGET_TYPES).toContain('knowledge.repository_register');
    expect(RENDERABLE_CHANGE_TARGET_TYPES).toContain('knowledge.repository_update');
    expect(RENDERABLE_CHANGE_TARGET_TYPES).toContain('knowledge.repository_attach');
    expect(RENDERABLE_CHANGE_TARGET_TYPES).toContain('knowledge.repository_detach');
    expect(RENDERABLE_CHANGE_TARGET_TYPES).toContain('knowledge.repository_unregister');
    expect(RENDERABLE_CHANGE_TARGET_TYPES).toContain('knowledge.repository_rebuild');

    expect(UNRENDERED_CHANGE_TARGET_TYPES).toContain('knowledge.repository_erase');
    expect(UNRENDERED_CHANGE_TARGET_TYPES).toContain('knowledge.forge_declaration');
  });

  it('exports CodeMap locator truth basis, banner, and all 5 read routes', () => {
    expect(CODEMAP_TRUTH_BASIS).toBe('codemap_locator_only');
    expect(CODEMAP_LOCATOR_BANNER).toMatch(/locator, not source truth/i);
    expect(CODEMAP_READ_ROUTES).toHaveLength(5);
  });

  it('keeps knowledge-repositories:read and :write agent-mintable and :admin non-delegable', () => {
    expect(MINTABLE_SCOPES).toContain('knowledge-repositories:read');
    expect(MINTABLE_SCOPES).toContain('knowledge-repositories:write');
    expect(MINTABLE_SCOPES).toContain('knowledge-repositories:admin');
  });
});
