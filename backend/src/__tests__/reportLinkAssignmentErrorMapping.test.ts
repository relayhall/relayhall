/**
 * Track 10B: Unit contract for mapping AssignmentAccessError across both
 * Report-link doors (routes/tasks.ts sendTaskElementError / sendReportLinkError
 * and routes/reports.ts sendLinkDoorRefusal) so assignment-access refusals never
 * degrade into HTTP 500 TASK_ELEMENT_FAILURE or REPORT_CREATE_FAILED.
 */
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import ts from 'typescript';
import { AssignmentAccessError } from '../services/AccessVehicleService';
import { TaskElementError } from '../services/TaskElementService';
import { RequestFaultError } from '../utils/httpErrors';

jest.mock('../db/connection', () => ({ pool: { query: jest.fn(), connect: jest.fn(), on: jest.fn() } }));

function extractFunction(file: string, name: string, extra: Record<string, unknown> = {}) {
  const text = fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
  const ast = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const node = ast.statements.find((n: any) => ts.isFunctionDeclaration(n) && n.name?.text === name);
  if (!node) throw new Error(`Missing maintained mapper ${name} in ${file}`);
  const source = ts.transpileModule(node.getText(ast), {
    compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS },
  }).outputText;
  return vm.runInNewContext(`${source}; ${name}`, {
    AssignmentAccessError,
    RequestFaultError,
    TaskElementError,
    sendShepherdAcknowledgeError: () => false,
    reviewBusyCode: () => null,
    logCaughtFailure: jest.fn(() => {
      throw new Error('Generic 500 fallback must not be reached for AssignmentAccessError');
    }),
    ...extra,
  });
}

function fakeResponse() {
  const res: any = {};
  res.status = jest.fn(() => res);
  res.json = jest.fn(() => res);
  res.setHeader = jest.fn(() => res);
  return res;
}

describe('Report-link route error mappers preserve AssignmentAccessError', () => {
  test.each([
    [403, 'ROLE_EXCEEDS_ASSIGNER', 'the implementer task row assigner is no longer live', undefined],
    [409, 'ROLE_ASSIGNER_UNKNOWN', 'the implementer task row has no provable assigning principal', undefined],
    [403, 'CEILING_EXCEEDED', 'the implementer holder pinned warrant is unavailable', 'warrantId'],
  ] as const)(
    'routes/tasks.ts sendTaskElementError and sendReportLinkError forward %i %s without 500 fallback',
    (status, code, message, field) => {
      const error = new AssignmentAccessError(status, code, message, field);
      const sendApiError = jest.fn();
      const sendReviewEvidenceBusy = extractFunction('routes/tasks.ts', 'sendReviewEvidenceBusy', { sendApiError });
      const sendTaskElementError = extractFunction('routes/tasks.ts', 'sendTaskElementError', {
        sendApiError,
        sendReviewEvidenceBusy,
      });
      const sendReportLinkError = extractFunction('routes/tasks.ts', 'sendReportLinkError', {
        sendApiError,
        sendTaskElementError,
      });

      const res1 = fakeResponse();
      sendTaskElementError(res1, error);
      expect(sendApiError).toHaveBeenCalledWith(
        res1,
        status,
        code,
        message,
        undefined,
        field ? { field } : undefined,
      );

      sendApiError.mockClear();
      const res2 = fakeResponse();
      sendReportLinkError(res2, error);
      expect(sendApiError).toHaveBeenCalledWith(
        res2,
        status,
        code,
        message,
        undefined,
        field ? { field } : undefined,
      );
    },
  );

  test.each([
    [403, 'ROLE_EXCEEDS_ASSIGNER', 'the implementer task row assigner is no longer live', undefined],
    [409, 'ROLE_ASSIGNER_UNKNOWN', 'the implementer task row has no provable assigning principal', undefined],
    [409, 'ASSIGNMENT_REFERENCE_BUSY', 'Assignment reference lifecycle busy', 'task_ids'],
  ] as const)(
    'routes/reports.ts sendLinkDoorRefusal forwards %i %s without falling through to REPORT_CREATE_FAILED / REPORT_UPDATE_FAILED',
    (status, code, message, field) => {
      const error = new AssignmentAccessError(status, code, message, field);
      const sendApiError = jest.fn();
      const sendLinkDoorRefusal = extractFunction('routes/reports.ts', 'sendLinkDoorRefusal', { sendApiError });
      const res = fakeResponse();

      expect(sendLinkDoorRefusal(res, error)).toBe(true);
      expect(sendApiError).toHaveBeenCalledWith(
        res,
        status,
        code,
        message,
        undefined,
        field ? { field } : undefined,
      );
    },
  );
});
