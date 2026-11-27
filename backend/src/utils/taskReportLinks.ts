/**
 * Card f3322b25 (E767, design section 2.6): the legacy Task `links` field and
 * Report links. Dependency-free, so the Task store can import it.
 */

export const LINK_ROUTE_REQUIRED_MESSAGE =
  'Link a Report to a Task through POST /tasks/{id}/report-links; this Task cannot be linked by this request';

/** A report entry added to or removed from a Task's legacy `links`: refused, nothing written. */
export class TaskReportLinkRouteRequiredError extends Error {
  readonly status = 409;
  readonly code = 'TASK_REPORT_LINK_ROUTE_REQUIRED';
  constructor() {
    super(LINK_ROUTE_REQUIRED_MESSAGE);
    this.name = 'TaskReportLinkRouteRequiredError';
  }
}

/**
 * The key a legacy link is compared by when its type is `report`: the Report
 * UUID its url names, extracted exactly as the 086 mirror trigger extracts it
 * (case-insensitive, version 1-5, variant 8/9/a/b), lower-cased; a report url
 * that names no UUID keys by the url itself. Any other type: null.
 */
const LEGACY_REPORT_UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/i;
export function legacyReportLinkKey(link: { type?: unknown; url?: unknown }): string | null {
  if (link.type !== 'report') return null;
  const url = typeof link.url === 'string' ? link.url : '';
  const match = LEGACY_REPORT_UUID.exec(url);
  return match ? match[0].toLowerCase() : `url:${url}`;
}
