/**
 * ConnectorHealthNoticeService — Task 1f50a257:
 * Server-side persistence for per-viewer ConnectorHealthNotice dismissals
 * (`acknowledged` for an exact signature, or `ignored` for a category).
 */
import type { Pool } from 'pg';
import { pool as defaultPool } from '../db/connection';

export type ConnectorHealthIssueCategory =
  | 'version_drift'
  | 'binding_blocker'
  | 'connectivity'
  | 'manual_mode'
  | 'config_error';

export type ConnectorHealthDismissalMode = 'acknowledged' | 'ignored';

export interface ConnectorHealthDismissalRecord {
  connectorPrincipalId: string;
  category: ConnectorHealthIssueCategory;
  mode: ConnectorHealthDismissalMode;
  signature: string;
  connectorName: string;
  headline: string;
  updatedAt: string;
}

export class ConnectorHealthNoticeError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly field?: string,
  ) {
    super(message);
    this.name = 'ConnectorHealthNoticeError';
  }
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/;

export const CONNECTOR_HEALTH_CATEGORIES = new Set<ConnectorHealthIssueCategory>([
  'version_drift',
  'binding_blocker',
  'connectivity',
  'manual_mode',
  'config_error',
]);

export const CONNECTOR_HEALTH_DISMISSAL_MODES = new Set<ConnectorHealthDismissalMode>([
  'acknowledged',
  'ignored',
]);

function normalizeUuid(raw: unknown, field: string): string {
  if (typeof raw !== 'string' || !UUID_RE.test(raw.trim())) {
    throw new ConnectorHealthNoticeError(400, 'INVALID_CONNECTOR_ID', `${field} must be a valid UUID`, field);
  }
  return raw.trim().toLowerCase();
}

function normalizeCategory(raw: unknown): ConnectorHealthIssueCategory {
  if (typeof raw !== 'string' || !CONNECTOR_HEALTH_CATEGORIES.has(raw as ConnectorHealthIssueCategory)) {
    throw new ConnectorHealthNoticeError(
      422,
      'INVALID_HEALTH_CATEGORY',
      'category must be one of version_drift, binding_blocker, connectivity, manual_mode, config_error',
      'category',
    );
  }
  return raw as ConnectorHealthIssueCategory;
}

function normalizeMode(raw: unknown): ConnectorHealthDismissalMode {
  if (typeof raw !== 'string' || !CONNECTOR_HEALTH_DISMISSAL_MODES.has(raw as ConnectorHealthDismissalMode)) {
    throw new ConnectorHealthNoticeError(422, 'INVALID_DISMISSAL_MODE', 'mode must be acknowledged or ignored', 'mode');
  }
  return raw as ConnectorHealthDismissalMode;
}

function normalizeText(raw: unknown, field: string, maxLen: number, required: boolean): string {
  if (raw === undefined || raw === null) {
    if (required) {
      throw new ConnectorHealthNoticeError(422, 'INVALID_DISMISSAL_FIELD', `${field} is required`, field);
    }
    return '';
  }
  if (typeof raw !== 'string' || CONTROL_CHARS_RE.test(raw)) {
    throw new ConnectorHealthNoticeError(422, 'INVALID_DISMISSAL_FIELD', `${field} must be plain text`, field);
  }
  const trimmed = raw.trim();
  if (required && !trimmed) {
    throw new ConnectorHealthNoticeError(422, 'INVALID_DISMISSAL_FIELD', `${field} must not be empty`, field);
  }
  return trimmed.slice(0, maxLen);
}

function mapRow(row: any): ConnectorHealthDismissalRecord {
  return {
    connectorPrincipalId: String(row.connector_principal_id).toLowerCase(),
    category: String(row.category) as ConnectorHealthIssueCategory,
    mode: String(row.mode) as ConnectorHealthDismissalMode,
    signature: String(row.signature),
    connectorName: String(row.connector_name ?? ''),
    headline: String(row.headline ?? ''),
    updatedAt: row.updated_at ? new Date(row.updated_at).toISOString() : new Date().toISOString(),
  };
}

export class ConnectorHealthNoticeService {
  constructor(private readonly db: Pool = defaultPool) {}

  async listDismissals(viewerPrincipalId: string): Promise<ConnectorHealthDismissalRecord[]> {
    const viewerId = normalizeUuid(viewerPrincipalId, 'viewerPrincipalId');
    const res = await this.db.query(
      `SELECT d.connector_principal_id,
              d.category,
              d.mode,
              d.signature,
              d.connector_name,
              d.headline,
              d.updated_at
         FROM connector_health_notice_dismissals d
         JOIN principals p ON p.id = d.connector_principal_id
         LEFT JOIN services s ON s.principal_id = p.id
        WHERE d.viewer_principal_id = $1::uuid
          AND (s.status IS NULL OR s.status <> 'retired')
          AND p.status <> 'terminated'
        ORDER BY d.updated_at DESC`,
      [viewerId],
    );
    return res.rows.map(mapRow);
  }

  async upsertDismissal(input: {
    viewerPrincipalId: string;
    connectorPrincipalId: unknown;
    category: unknown;
    mode: unknown;
    signature: unknown;
    connectorName?: unknown;
    headline?: unknown;
  }): Promise<ConnectorHealthDismissalRecord> {
    const viewerId = normalizeUuid(input.viewerPrincipalId, 'viewerPrincipalId');
    const connectorId = normalizeUuid(input.connectorPrincipalId, 'connectorPrincipalId');
    const category = normalizeCategory(input.category);
    const mode = normalizeMode(input.mode);
    const signature = mode === 'ignored'
      ? '*'
      : normalizeText(input.signature, 'signature', 512, true);
    const connectorName = normalizeText(input.connectorName, 'connectorName', 128, false);
    const headline = normalizeText(input.headline, 'headline', 256, false);

    // Ensure the target principal is a real, non-retired connector visible to this viewer
    // (owned by this Account or in the connector/gateway registry).
    const connCheck = await this.db.query(
      `SELECT p.id
         FROM principals p
         LEFT JOIN services s ON s.principal_id = p.id
        WHERE p.id = $1::uuid
          AND p.kind = 'service'
          AND p.status <> 'terminated'
          AND (s.status IS NULL OR s.status <> 'retired')
          AND (
            p.parent_principal_id = $2::uuid
            OR s.kind IN ('connector', 'gateway')
          )
        LIMIT 1`,
      [connectorId, viewerId],
    );
    if (connCheck.rows.length === 0) {
      throw new ConnectorHealthNoticeError(404, 'CONNECTOR_NOT_FOUND', 'Connector not found');
    }

    const res = await this.db.query(
      `INSERT INTO connector_health_notice_dismissals (
         viewer_principal_id,
         connector_principal_id,
         category,
         mode,
         signature,
         connector_name,
         headline,
         updated_at
       )
       VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6, $7, NOW())
       ON CONFLICT (viewer_principal_id, connector_principal_id, category)
       DO UPDATE SET
         mode = EXCLUDED.mode,
         signature = EXCLUDED.signature,
         connector_name = EXCLUDED.connector_name,
         headline = EXCLUDED.headline,
         updated_at = NOW()
       RETURNING connector_principal_id, category, mode, signature, connector_name, headline, updated_at`,
      [viewerId, connectorId, category, mode, signature, connectorName, headline],
    );
    return mapRow(res.rows[0]);
  }

  async deleteDismissal(
    viewerPrincipalId: string,
    connectorPrincipalId: unknown,
    categoryRaw: unknown,
  ): Promise<boolean> {
    const viewerId = normalizeUuid(viewerPrincipalId, 'viewerPrincipalId');
    const connectorId = normalizeUuid(connectorPrincipalId, 'connectorPrincipalId');
    const category = normalizeCategory(categoryRaw);
    const res = await this.db.query(
      `DELETE FROM connector_health_notice_dismissals
        WHERE viewer_principal_id = $1::uuid
          AND connector_principal_id = $2::uuid
          AND category = $3
        RETURNING connector_principal_id`,
      [viewerId, connectorId, category],
    );
    return res.rows.length > 0;
  }
}

export const connectorHealthNoticeService = new ConnectorHealthNoticeService();
