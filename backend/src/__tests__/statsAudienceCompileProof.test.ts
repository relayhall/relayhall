/**
 * Verifier condition C2 (card 529a9c61, design v0.2 section 2.2): owner ruling
 * 623632b0 is kept for sessions, session detail, session counts, presence and
 * `coverage[]` BY THE TYPE SYSTEM. The aggregate scope (`StatsReadScope`, the
 * only type with an estate member) is not accepted by any session-family
 * projection or by `renderTelemetryScopeSql`, and a plain `TelemetryReadScope`
 * is not accepted as the aggregate scope of `stats` or `series`.
 *
 * Each `@ts-expect-error` below turns this suite red (ts-jest reports TS2578,
 * "Unused '@ts-expect-error' directive") the moment the line it guards starts
 * to compile. The functions are never CALLED: the closures are type-checked
 * only, so no database is touched.
 */
import type { TelemetryProjectionService } from '../services/TelemetryProjectionService';
import { renderTelemetryScopeSql, type TelemetryReadScope } from '../services/TelemetryReadScope';
import { renderStatsScopeSql, statsScopeFromOwn, type StatsReadScope } from '../services/StatsAudience';

const OWN: TelemetryReadScope = { kind: 'account', accountId: '11111111-1111-4111-8111-111111111111' };
const STATS: StatsReadScope = statsScopeFromOwn({ kind: 'root' });
const KEY = { sessionRef: 'rhs_x', connectorId: '22222222-2222-4222-8222-222222222222', sourceProduct: 'codex' };

/** Type-checked, never run. */
function proofs(service: TelemetryProjectionService): Array<() => unknown> {
  return [
    // ── the session family refuses the aggregate scope ──
    // @ts-expect-error presence is a 623632b0 read: it takes TelemetryReadScope only
    () => service.presence(STATS),
    // @ts-expect-error the session list is a 623632b0 read
    () => service.sessions(STATS),
    // @ts-expect-error the session counts are a 623632b0 read
    () => service.sessionsCounts(STATS),
    // @ts-expect-error session detail is a 623632b0 read
    () => service.session(STATS, KEY),
    // @ts-expect-error linked session summaries name sessions: a 623632b0 read
    () => service.linkedSessionSummaries(STATS, []),
    // @ts-expect-error the session-family renderer never renders an estate
    () => renderTelemetryScopeSql(STATS, 'e.account_id', 1),
    // ── the aggregate reads refuse a plain TelemetryReadScope as their aggregate scope ──
    // @ts-expect-error stats() needs a StatsReadScope first (built by statsAudienceFor)
    () => service.stats(OWN, OWN),
    // @ts-expect-error series() needs a StatsReadScope
    () => service.series(OWN),
    // @ts-expect-error stats() needs the caller's OWN TelemetryReadScope for coverage, never the aggregate one
    () => service.stats(STATS, STATS),
    // @ts-expect-error the aggregate renderer does not take a TelemetryReadScope
    () => renderStatsScopeSql(OWN, 'u.account_id', 1),
    // @ts-expect-error an estate cannot be written by hand: the brand is module-private
    () => service.series({ kind: 'estate', via: 'root' }),
    // ── and the intended shapes compile ──
    () => service.stats(STATS, OWN),
    () => service.series(STATS),
    () => service.presence(OWN),
  ];
}

test('the C2 type boundary compiles exactly as stated (checked by ts-jest at load)', () => {
  expect(typeof proofs).toBe('function');
  expect(proofs.length).toBe(1);
});
