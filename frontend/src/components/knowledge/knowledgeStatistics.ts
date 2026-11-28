/**
 * THE STATUS PANEL'S RECORDED FIGURES (card 1fd5de08, F14 line 3, slice F14-3c;
 * design ratified as E497, sections 3.1 and 3.4).
 *
 * One read, from the core, asked only when the viewer opens the section:
 *
 *   GET /knowledge-source-statistics   queries per UTC day over the last seven
 *                                      days, and for each source the viewer may
 *                                      address the requests in each outcome
 *                                      class with the share reached. Aggregates
 *                                      only; the AUDIENCE is the server's
 *                                      decision: every caller's rows for an
 *                                      administrator, otherwise the viewer's
 *                                      own searches and those of the viewer's
 *                                      own Connectors and Agents.
 *
 * The page never computes an audience itself and never widens one: it shows
 * the `audience` the core answered. A refusal says "not available to you";
 * any other failure offers Retry. Nothing is stored.
 */
import { authenticatedFetch } from '../../utils/auth';

const API = import.meta.env.VITE_API_BASE_URL || '/api';

export interface RecordedCounts { searches: number; gets: number }

export interface RecordedSource {
  sourceId: string;
  name: string;
  inProcess: boolean;
  reached: RecordedCounts;
  sourceFailure: RecordedCounts;
  refusedForCaller: RecordedCounts;
  shareReached: number | null;
}

export interface RecordedFigures {
  audience: 'estate' | 'own';
  windowDays: number;
  recordedBy: string;
  days: Array<{ date: string; queries: number }>;
  sources: RecordedSource[];
}

export type RecordedResult = { ok: true; figures: RecordedFigures } | { ok: false; reason: 'unavailable' | 'failed' };

const num = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) ? value : 0);
const str = (value: unknown): string => (typeof value === 'string' ? value : '');
const counts = (raw: any): RecordedCounts => ({ searches: num(raw?.searches), gets: num(raw?.gets) });

async function readJson(response: Response): Promise<any> {
  try { return await response.json(); } catch { return null; }
}

/** The recorded figures. A 401 or 403 is "not available to you"; anything else that is not a 200 is a failed read. */
export async function loadRecordedFigures(): Promise<RecordedResult> {
  let response: Response;
  try { response = await authenticatedFetch(`${API}/knowledge-source-statistics`); } catch { return { ok: false, reason: 'failed' }; }
  if (response.status === 401 || response.status === 403) return { ok: false, reason: 'unavailable' };
  if (!response.ok) return { ok: false, reason: 'failed' };
  const body = await readJson(response);
  if (!body || typeof body !== 'object' || !Array.isArray(body.days) || !Array.isArray(body.sources)) return { ok: false, reason: 'failed' };
  return {
    ok: true,
    figures: {
      audience: body.audience === 'estate' ? 'estate' : 'own',
      windowDays: num(body.windowDays) || 7,
      recordedBy: str(body.recordedBy) || 'As recorded by the core; a search whose audit write failed is not counted.',
      days: body.days.map((day: any) => ({ date: str(day?.date), queries: num(day?.queries) })),
      sources: body.sources.map((row: any) => ({
        sourceId: str(row?.sourceId), name: str(row?.name) || str(row?.sourceId), inProcess: row?.inProcess === true,
        reached: counts(row?.reached), sourceFailure: counts(row?.sourceFailure), refusedForCaller: counts(row?.refusedForCaller),
        shareReached: typeof row?.shareReached === 'number' ? row.shareReached : null,
      })),
    },
  };
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
const total = (c: RecordedCounts) => c.searches + c.gets;

/** Whose searches the figures count, in the core's own decision. */
export function audienceText(audience: RecordedFigures['audience']): string {
  return audience === 'estate'
    ? "Every caller's searches and reads, because you are an administrator."
    : 'Your own searches and reads, and those of your own Connectors and Agents.';
}

/**
 * The window these figures cover, named apart from the Sources tab's, which is a
 * different one (the last 168 hours, rolling).
 */
export const RECORDED_WINDOW_TEXT =
  "These figures cover the seven calendar days ending today, in UTC, today included; the Sources tab's reachability covers the last 168 hours instead.";

/**
 * The share a source answered, in words; a source nothing was dialled at has no
 * share, never a zero. The percentage is FLOORED from the counts, so a source
 * that failed even once never reads 100% (999 of 1000 is 99%).
 */
export function shareText(row: RecordedSource): string {
  const reached = total(row.reached);
  const dialled = reached + total(row.sourceFailure);
  if (row.shareReached === null || dialled === 0) {
    return total(row.refusedForCaller) ? 'No answered or failed requests in 7 days.' : 'Not asked in 7 days.';
  }
  const percent = Math.floor((reached * 100) / dialled);
  return `Reached ${percent}% of the time: ${reached} of ${plural(dialled, 'request', 'requests')} answered, `
    + `${total(row.sourceFailure)} failed.`;
}

/** Refusals of the caller, counted on their own and never as an outage; null when there were none. */
export function refusedText(row: RecordedSource): string | null {
  const refused = total(row.refusedForCaller);
  if (!refused) return null;
  return `${plural(refused, 'request was', 'requests were')} refused by the source; a refusal is not counted as a failure.`;
}

/** The total queries of the window. */
export function queriesTotal(figures: RecordedFigures): number {
  return figures.days.reduce((n, day) => n + day.queries, 0);
}

/** A UTC calendar day ("2026-10-27") as a short date, read in UTC so it never shifts a day. */
export function dayLabel(date: string): string {
  const at = Date.parse(`${date}T00:00:00Z`);
  if (!Number.isFinite(at)) return date;
  return new Intl.DateTimeFormat(undefined, { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' }).format(at);
}
