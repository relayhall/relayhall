/**
 * The request context of a CLI act session (CLI step-up design §4.4 item 5,
 * §7.3, §8; slice CS-2).
 *
 * The `rhca_` branch of `authMiddleware` runs the rest of the request inside
 * `runInCliHandoff`, so two low-level seams that never see the request can
 * still tell an act-session request from every other one:
 *
 *   * `StepUpService.consume` binds by hand-off: inside an act session it
 *     consumes only a step-up row carrying THAT hand-off's id, and outside one
 *     it consumes only a row carrying none. A hand-off's step-up is therefore
 *     worthless anywhere but its own act session, and an act session can
 *     spend no step-up but its own.
 *   * `AuditService.record` stamps every `cli_session` row with transport
 *     `cli`, the hand-off id and the requester (the migration 174 CHECK
 *     refuses a `cli_session` row without them), and remembers the act's
 *     audit row so the hand-off can record it as its outcome.
 *
 * The context is set ONLY by the act-session branch, after the session has
 * been verified and spent; nothing a caller sends can create it.
 */
import { AsyncLocalStorage } from 'async_hooks';

export interface CliHandoffRequestContext {
  readonly handoffId: string;
  readonly requestedByPrincipalId: string;
  /** The act's own audit rows, newest last (ids only). */
  readonly auditIds: string[];
}

const storage = new AsyncLocalStorage<CliHandoffRequestContext>();

export function runInCliHandoff<T>(context: { handoffId: string; requestedByPrincipalId: string }, fn: () => T): T {
  return storage.run({ ...context, auditIds: [] }, fn);
}

/** The act session this code runs inside, or undefined for every other request. */
export function currentCliHandoff(): CliHandoffRequestContext | undefined {
  return storage.getStore();
}
