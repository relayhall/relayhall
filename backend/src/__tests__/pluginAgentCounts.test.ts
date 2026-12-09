const sessionsMock = jest.fn();

jest.mock('../services/TelemetryProjectionService', () => {
  const actual = jest.requireActual('../services/TelemetryProjectionService');
  return {
    ...actual,
    telemetryProjectionService: {
      sessions: (...args: unknown[]) => sessionsMock(...args),
    },
  };
});

import { PLUGIN_AGENTS_SCHEMA, pluginAgentCounts } from '../routes/pluginHost';

describe('pluginAgentCounts (2087646)', () => {
  beforeEach(() => {
    sessionsMock.mockReset();
  });

  test('under 200 total sessions skips activeOnly follow-up and sets capped=false', async () => {
    sessionsMock.mockResolvedValueOnce({
      sessions: [
        { state: 'active' },
        { state: 'idle' },
        { state: 'finished' },
      ],
    });

    const out = await pluginAgentCounts('acct-1');

    expect(sessionsMock).toHaveBeenCalledTimes(1);
    expect(sessionsMock).toHaveBeenCalledWith(
      { kind: 'account', accountId: 'acct-1' },
      { limit: 200, includeShort: false, includeTotals: false },
    );
    expect(out).toMatchObject({
      schemaVersion: PLUGIN_AGENTS_SCHEMA,
      whose: 'mine',
      shortSessions: 'excluded',
      active: 1,
      idle: 1,
      stale: 0,
      finished: 1,
      capped: false,
    });
  });

  test('200 mixed sessions (198 finished + 2 active) fetches activeOnly and sets capped=false', async () => {
    const firstPage = [
      ...Array.from({ length: 198 }, () => ({ state: 'finished' })),
      { state: 'active' },
      { state: 'active' },
    ];
    sessionsMock
      .mockResolvedValueOnce({ sessions: firstPage })
      .mockResolvedValueOnce({ sessions: [{ state: 'active' }, { state: 'active' }] });

    const out = await pluginAgentCounts('acct-1');

    expect(sessionsMock).toHaveBeenCalledTimes(2);
    expect(sessionsMock).toHaveBeenNthCalledWith(
      2,
      { kind: 'account', accountId: 'acct-1' },
      { limit: 200, includeShort: false, includeTotals: false, activeOnly: true },
    );
    expect(out).toMatchObject({
      active: 2,
      finished: 198,
      capped: false,
    });
  });

  test('200 newer finished sessions pushing 3 active sessions past page 1 still reports active=3, capped=false', async () => {
    sessionsMock
      .mockResolvedValueOnce({
        sessions: Array.from({ length: 200 }, () => ({ state: 'finished' })),
      })
      .mockResolvedValueOnce({
        sessions: [{ state: 'active' }, { state: 'active' }, { state: 'active' }],
      });

    const out = await pluginAgentCounts('acct-1');

    expect(out).toMatchObject({
      active: 3,
      idle: 0,
      stale: 0,
      finished: 200,
      capped: false,
    });
  });

  test('200 active sessions reports active=200 and capped=true', async () => {
    const fullActive = Array.from({ length: 200 }, () => ({ state: 'active' }));
    sessionsMock
      .mockResolvedValueOnce({ sessions: fullActive })
      .mockResolvedValueOnce({ sessions: fullActive });

    const out = await pluginAgentCounts('acct-1');

    expect(out).toMatchObject({
      active: 200,
      capped: true,
    });
  });
});
