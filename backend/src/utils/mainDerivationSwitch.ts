// The Main derivation rollout switch (F2-MAIN design section 5; E706, E719,
// E750). No imports: server.ts reads and validates it at boot, before bind
// (review 4.9), and DelegationService re-exports it for every per-call reader.
export interface MainDerivationSwitchState {
  mode: 'on' | 'off';
  enabled: boolean;
  raw: string;
}

export function readMainDerivationSwitch(env: NodeJS.ProcessEnv = process.env): MainDerivationSwitchState {
  const primary = env.RELAYHALL_MAIN_DERIVATION;
  const alias = env.RELAYHALL_MAIN_DERIVES_FROM_ACCOUNT;
  if (
    primary !== undefined &&
    alias !== undefined &&
    primary.trim() !== '' &&
    alias.trim() !== ''
  ) {
    const normPrimary = primary.trim().toLowerCase();
    const normAlias = alias.trim().toLowerCase();
    const pOn = normPrimary === 'on' || normPrimary === 'true' || normPrimary === '1';
    const aOn = normAlias === 'on' || normAlias === 'true' || normAlias === '1';
    if (pOn !== aOn) {
      throw new Error(
        `Main derivation switch mismatch: RELAYHALL_MAIN_DERIVATION=${JSON.stringify(primary)} vs RELAYHALL_MAIN_DERIVES_FROM_ACCOUNT=${JSON.stringify(alias)}`,
      );
    }
  }
  const raw = String(primary ?? alias ?? 'off').trim().toLowerCase();
  const enabled = raw === 'on' || raw === 'true' || raw === '1';
  return { mode: enabled ? 'on' : 'off', enabled, raw: raw || 'off' };
}

/**
 * The per-call read of the switch. A mismatch between the two env names is
 * refused at boot (`readMainDerivationSwitchAtBoot`, called from server.ts
 * before bind), so a running process never meets one; should the environment
 * be changed under a running process, the per-call read never throws on a
 * request path and falls closed to `off` (every key at its stored list).
 */
export function isMainDerivationEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  try {
    return readMainDerivationSwitch(env).enabled;
  } catch {
    return false;
  }
}

/**
 * Review 4.9 / design section 5: the switch is read and validated ONCE at
 * boot. A mismatch between RELAYHALL_MAIN_DERIVATION and its alias throws
 * here, and the caller (server.ts) stops the process before it binds. The
 * returned line is the one boot log line the rollout read-back relies on.
 */
export function readMainDerivationSwitchAtBoot(env: NodeJS.ProcessEnv = process.env): { state: MainDerivationSwitchState; line: string } {
  const state = readMainDerivationSwitch(env);
  const named = env.RELAYHALL_MAIN_DERIVATION !== undefined && env.RELAYHALL_MAIN_DERIVATION.trim() !== ''
    ? 'RELAYHALL_MAIN_DERIVATION'
    : env.RELAYHALL_MAIN_DERIVES_FROM_ACCOUNT !== undefined && env.RELAYHALL_MAIN_DERIVES_FROM_ACCOUNT.trim() !== ''
      ? 'RELAYHALL_MAIN_DERIVES_FROM_ACCOUNT'
      : 'default';
  return {
    state,
    line: `[Boot] Main derivation switch: ${state.mode} (read from ${named}${named === 'default' ? '' : `=${JSON.stringify(state.raw)}`})`,
  };
}

export function assertMainDerivationSwitchExpected(
  expected: 'on' | 'off',
  env: NodeJS.ProcessEnv = process.env,
): MainDerivationSwitchState {
  const state = readMainDerivationSwitch(env);
  if (state.mode !== expected) {
    throw new Error(
      `Main derivation rollout switch read-back mismatch (N1/N2): expected ${JSON.stringify(expected)}, got ${JSON.stringify(state.mode)} (raw=${JSON.stringify(state.raw)})`,
    );
  }
  return state;
}
