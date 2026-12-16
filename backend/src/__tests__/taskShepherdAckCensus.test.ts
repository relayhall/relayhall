/**
 * SD-A1 section 3(a) route census:
 * Every non-GET route on Task, Batch, Native Execution/Review, and Blueprint
 * Instantiation routers must be explicitly classified here, and every
 * triggering route must wire `sendShepherdAcknowledgeError` (or batch
 * enforcement via `BlueprintSetupService`). Any new unclassed non-GET Task
 * route fails CI until classified and wired.
 */
import fs from 'fs';
import path from 'path';
import ts from 'typescript';

type Classification =
  | 'triggering'
  | 'claim_release_exempt'
  | 'verdict_only'
  | 'non_triggering_note_or_read'
  | 'ownership_or_access_control'
  | 'blueprint_non_task_setup';

interface CensusEntry {
  method: 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  route: string;
  classification: Classification;
  wiresAckError: boolean;
}

const ROUTE_FILES = [
  'routes/tasks.ts',
  'routes/tasksBatch.ts',
  'routes/nativeExecutions.ts',
  'routes/nativeReviews.ts',
  'routes/blueprints.ts',
] as const;

const EXPECTED_CENSUS: Record<string, Record<string, Classification>> = {
  'routes/tasks.ts': {
    'PUT /:id/account-owner': 'ownership_or_access_control',
    'PUT /:id/account-owner/steward': 'ownership_or_access_control',
    'POST /orchestration/:id/claim': 'triggering',
    'POST /orchestration/:id/lease/:leaseId/heartbeat': 'non_triggering_note_or_read',
    'POST /orchestration/:id/lease/:leaseId/release': 'claim_release_exempt',
    'POST /reviewer/:id/run': 'verdict_only',
    'POST /reviewer/:id/escalate': 'verdict_only',
    'POST /reviewer/:id/reject': 'verdict_only',
    'POST /:id/notifications/deliver': 'non_triggering_note_or_read',
    'POST /': 'non_triggering_note_or_read',
    'PATCH /:id/success-criteria': 'triggering',
    'PATCH /:id/roles': 'triggering',
    'PATCH /:id': 'triggering',
    'PATCH /:id/access': 'ownership_or_access_control',
    'DELETE /:id': 'triggering',
    'POST /:id/notes': 'non_triggering_note_or_read',
    'POST /bulk-archive': 'non_triggering_note_or_read',
    'POST /bulk-unarchive': 'triggering',
    'POST /:id/unarchive': 'triggering',
    'POST /:id/stream': 'triggering',
    'POST /:id/reports': 'triggering',
    'POST /:id/arm': 'triggering',
    'POST /:id/park': 'triggering',
    'POST /:id/rearm': 'triggering',
    'POST /:id/invoker-assertion': 'non_triggering_note_or_read',
    'POST /:id/guide': 'triggering',
    'POST /:id/stuck-escalations': 'triggering',
    'POST /:id/stuck-escalations/:escalationId/response': 'triggering',
    'POST /:id/review-limit/extensions': 'triggering',
    'POST /:id/resume': 'triggering',
    'POST /:id/shepherd-recovery/ack': 'non_triggering_note_or_read',
    'POST /:id/shepherd-recovery/attempts': 'triggering',
    'POST /:id/shepherd-recovery/progress': 'triggering',
    'POST /:id/verify-dispatch': 'triggering',
    'POST /:id/verify-dispatch/:dispatchId/ack': 'non_triggering_note_or_read',
    'POST /:id/verify-dispatch/:dispatchId/reconcile': 'non_triggering_note_or_read',
    'POST /:id/verify-dispatch/:dispatchId/verdict': 'verdict_only',
    'POST /:id/namings/:role/revoke': 'ownership_or_access_control',
    'POST /:id/finish': 'triggering',
    'POST /:id/references': 'triggering',
    'POST /:id/report-links': 'triggering',
    'POST /:id/report-links/:reportId/unlink': 'triggering',
    'POST /:id/stream/:entryId/redact': 'triggering',
    'POST /:id/archive': 'triggering',
    'POST /:id/brief': 'non_triggering_note_or_read',
    'POST /:id/claim': 'triggering',
    'POST /:id/content-confirm': 'ownership_or_access_control',
    'POST /:id/content-consent/discard': 'ownership_or_access_control',
    'POST /:id/recover': 'triggering',
    'POST /:id/release': 'triggering',
    'POST /:id/breakdown': 'triggering',
    'POST /auto-archive': 'non_triggering_note_or_read',
    'POST /:id/dependencies': 'triggering',
    'DELETE /:id/dependencies/:depTaskId': 'triggering',
    'POST /:id/subtasks': 'triggering',
    'POST /:id/subtasks/reorder': 'triggering',
    'PATCH /:id/subtasks/by-id/:subtaskId/text': 'triggering',
    'PATCH /:id/subtasks/by-id/:subtaskId/status': 'triggering',
    'POST /:id/subtasks/by-id/:subtaskId/escalate': 'verdict_only',
    'POST /:id/subtasks/by-id/:subtaskId/approve': 'verdict_only',
    'POST /:id/subtasks/by-id/:subtaskId/reject': 'verdict_only',
    'POST /:id/subtasks/by-id/:subtaskId/skip': 'triggering',
    'PUT /:id/subtasks/by-id/:subtaskId': 'triggering',
    'PATCH /:id/subtasks/:index/status': 'triggering',
    'PUT /:id/subtasks/:index': 'triggering',
    'POST /:id/subtasks/:index/approve': 'verdict_only',
    'POST /:id/subtasks/:index/reject': 'verdict_only',
    'POST /:id/subtasks/:index/skip': 'triggering',
  },
  'routes/tasksBatch.ts': {
    'PATCH /batch': 'triggering',
  },
  'routes/nativeExecutions.ts': {
    'POST /:id/native-executions': 'triggering',
    'POST /:id/native-executions/:executionId/${action}': 'triggering',
    'POST /:id/native-executions/generations': 'triggering',
    'POST /:id/native-executions/generations/:generationId/consume': 'triggering',
    'POST /:id/native-executions/generations/:generationId/publication-intent': 'triggering',
    'POST /:id/native-executions/quarantine/dry-run': 'non_triggering_note_or_read',
    'POST /:id/native-executions/quarantine': 'triggering',
  },
  'routes/nativeReviews.ts': {
    'POST /:id/native-reviews': 'triggering',
    'POST /:id/native-reviews/:reviewId/reconcile': 'non_triggering_note_or_read',
    'POST /:id/native-reviews/:reviewId/cancel': 'verdict_only',
    'POST /:id/native-reviews/:reviewId/${action}': 'verdict_only',
  },
  'routes/blueprints.ts': {
    'POST /': 'blueprint_non_task_setup',
    'POST /capture': 'blueprint_non_task_setup',
    'POST /import': 'blueprint_non_task_setup',
    'POST /validate': 'blueprint_non_task_setup',
    'POST /:id/versions': 'blueprint_non_task_setup',
    'PATCH /:id/versions/:n': 'blueprint_non_task_setup',
    'POST /:id/versions/:n/${action}': 'blueprint_non_task_setup',
    'POST /:id/instantiations/preview': 'blueprint_non_task_setup',
    'POST /:id/instantiations': 'blueprint_non_task_setup',
    'PUT /:id/owner': 'blueprint_non_task_setup',
    'DELETE /:id': 'blueprint_non_task_setup',
    'POST /:id/setup/preview': 'blueprint_non_task_setup',
    'POST /:id/setup': 'triggering',
  },
};

function routeLiteral(expr: ts.Expression, sf: ts.SourceFile): string | null {
  if (ts.isStringLiteral(expr)) return expr.text;
  if (ts.isNoSubstitutionTemplateLiteral(expr)) return expr.text;
  if (ts.isTemplateExpression(expr)) {
    let out = expr.head.text;
    for (const span of expr.templateSpans) {
      out += '${' + span.expression.getText(sf) + '}' + span.literal.text;
    }
    return out;
  }
  return null;
}

function collectNonGetRoutes(relFile: string): CensusEntry[] {
  const full = path.resolve(__dirname, '..', relFile);
  const src = fs.readFileSync(full, 'utf8');
  const sf = ts.createSourceFile(full, src, ts.ScriptTarget.ES2020, true);
  const fileUsesHandleWrapper = src.includes('function handle(') && src.includes('sendShepherdAcknowledgeError');
  const fileUsesElementHelpers = src.includes('function sendTaskElementError(')
    && src.includes('if (sendShepherdAcknowledgeError(res, error)) return;')
    && (!src.includes('function sendReportLinkError(') || src.includes('sendTaskElementError(res, error);'));
  const found: CensusEntry[] = [];

  const visit = (node: ts.Node) => {
    if (
      ts.isCallExpression(node)
      && ts.isPropertyAccessExpression(node.expression)
      && node.arguments.length >= 2
    ) {
      const m = node.expression.name.text.toUpperCase();
      if (m === 'POST' || m === 'PUT' || m === 'PATCH' || m === 'DELETE') {
        const route = routeLiteral(node.arguments[0], sf);
        if (route !== null) {
          const handlerText = node.getText(sf);
          const wiresAckError = handlerText.includes('sendShepherdAcknowledgeError')
            || (fileUsesHandleWrapper && handlerText.includes('handle('))
            || (fileUsesElementHelpers && (handlerText.includes('sendTaskElementError(') || handlerText.includes('sendReportLinkError(')));
          found.push({
            method: m,
            route,
            classification: EXPECTED_CENSUS[relFile]?.[`${m} ${route}`] ?? 'triggering',
            wiresAckError,
          });
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
}

describe('SD-A1 §3(a) route-to-enforcement census', () => {
  test.each(ROUTE_FILES)('every non-GET route in %s is classified and triggering routes wire 409 TASK_SHEPHERDED handling', (relFile) => {
    const discovered = collectNonGetRoutes(relFile);
    const expected = EXPECTED_CENSUS[relFile];
    const discoveredKeys = discovered.map((d) => `${d.method} ${d.route}`).sort();
    expect(discoveredKeys).toEqual(Object.keys(expected).sort());

    for (const entry of discovered) {
      if (entry.classification === 'triggering') {
        expect({ key: `${entry.method} ${entry.route}`, wiresAckError: entry.wiresAckError })
          .toEqual({ key: `${entry.method} ${entry.route}`, wiresAckError: true });
      }
    }
  });

  test('sharedAuthorizationMiddleware recognizes acknowledgeShepherd on /tasks* and setup routes', () => {
    const src = fs.readFileSync(path.resolve(__dirname, '../middleware/sharedAuthorization.ts'), 'utf8');
    expect(src).toContain("normalizedAckPath.startsWith('/tasks/')");
    expect(src).toContain('instantiations');
    expect(src).toContain('INVALID_ACKNOWLEDGE_SHEPHERD');
  });
});

describe('ShepherdAcknowledgeService flag rules (§3(b))', () => {
  it('Shepherd-only credential ignores acknowledgeShepherd flag inside enforceInTransaction', async () => {
    const { shepherdAcknowledgeService, ShepherdAcknowledgeError } = require('../services/ShepherdAcknowledgeService');
    const mockClient = {
      query: jest.fn(async () => ({
        rows: [{ id: '22222222-2222-4222-8222-222222222222', handle: 'shep-bot', kind: 'service', visible_in_directory: true }],
      })),
    };
    const task = {
      id: '11111111-1111-4111-8111-111111111111',
      status: 'todo',
      shepherd_principal_id: '22222222-2222-4222-8222-222222222222',
      shepherd_source: 'explicit',
    };
    const shepOnlyActor = {
      principalId: '33333333-3333-4333-8333-333333333333',
      handle: 'other-bot',
      authMethod: 'principal_api_key',
      acknowledgeShepherd: true,
      authorization: {
        scopes: ['tasks:read', 'tasks:shepherd'],
        delegation: { links: [] },
      },
    };
    await expect(shepherdAcknowledgeService.enforceInTransaction(mockClient, task, shepOnlyActor, {
      act: 'park',
      category: 'shepherd_act',
    })).rejects.toBeInstanceOf(ShepherdAcknowledgeError);
  });
});
