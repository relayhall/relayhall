import { authenticatedFetch } from '../../utils/auth';
export const BLUEPRINT_API_BASE = import.meta.env.VITE_API_BASE_URL || '/api';
export class BlueprintRequestError extends Error {
  constructor(
    message: string,
    public code: string,
    public field?: string,
    public uncertain = false,
    public details?: Record<string, unknown>,
  ) { super(message); }
}
export async function blueprintRequest<T>(path: string, options?: RequestInit): Promise<T> {
  let response: Response;
  try { response = await authenticatedFetch(`${BLUEPRINT_API_BASE}${path}`, options); }
  catch { throw new BlueprintRequestError('The connection ended before a response was received. Retry the same request.', 'CONNECTION_UNCERTAIN', undefined, true); }
  let body;
  try { body = await response.json(); }
  catch { throw new BlueprintRequestError('A complete response was not received. Retry the same request.', 'RESPONSE_UNCERTAIN', undefined, true); }
  return blueprintAnswer<T>(response, body);
}
/** One answer already read (card 72b8fb97: the step-up retry reads it), judged
 * as `blueprintRequest` judges it; a body that was not JSON (null) is an
 * uncertain response. */
export function blueprintAnswer<T>(response: Response, body: any): T {
  if (body === null || typeof body !== 'object') {
    throw new BlueprintRequestError('A complete response was not received. Retry the same request.', 'RESPONSE_UNCERTAIN', undefined, true);
  }
  if (!response.ok || body.success === false) {
    throw new BlueprintRequestError(
      typeof body.error === 'string' ? body.error : 'The operation could not be completed.',
      typeof body.code === 'string' ? body.code : 'OPERATION_REFUSED',
      typeof body.field === 'string' ? body.field : undefined,
      response.status >= 500,
      body.details && typeof body.details === 'object' && !Array.isArray(body.details)
        ? (body.details as Record<string, unknown>)
        : undefined,
    );
  }
  return body as T;
}
export const blueprintJson = (body: unknown, method = 'POST'): RequestInit => ({ method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
export function blueprintError(error: unknown): BlueprintRequestError {
  return error instanceof BlueprintRequestError ? error : new BlueprintRequestError('The operation could not be completed.', 'OPERATION_REFUSED');
}

export async function deleteBlueprint(id: string): Promise<{ success: true; deleted: { id: string; key: string } }> {
  return blueprintRequest<{ success: true; deleted: { id: string; key: string } }>(
    `/blueprints/${encodeURIComponent(id)}`,
    { method: 'DELETE' },
  );
}
export function blueprintDeleteBlockedMessage(
  reason: 'published' | 'instantiated' | null | undefined,
  instantiationCount?: number,
): string | null {
  if (reason === 'published') return 'Retire published versions before deleting.';
  if (reason === 'instantiated') {
    return instantiationCount && instantiationCount > 0
      ? `Cannot delete: ${instantiationCount} instantiation${instantiationCount === 1 ? '' : 's'} exist.`
      : 'Cannot delete while instantiations exist.';
  }
  return null;
}
