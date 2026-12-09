// @vitest-environment jsdom
/**
 * F7-QUOTA S3 (card 5908f92c; design v1.1 section 4): the warrant form's Agent limits. The draft sends only the
 * fields given, in the board's canonical order; the edit form starts from the stored value; and an edit that may
 * widen (a new key, a key dropped back to the default, or a higher value) asks for the step-up, while a lower
 * value saves as a narrowing. The board decides the direction and who may raise above the default.
 */
import { expect, test } from 'vitest';
import { WARRANT_AGENT_QUOTAS, agentQuotaMayWiden, draftAgentQuota, quotaDraftOf } from './AccessManagerPage';

test('the counted quotas, in the board\'s order', () => {
  expect(WARRANT_AGENT_QUOTAS.map(({ key }) => key)).toEqual(['request_pending', 'request_daily', 'run_daily']);
  expect(new Set(WARRANT_AGENT_QUOTAS.map(({ id }) => id)).size).toBe(3);
});

test('the draft sends only the fields given, as numbers, in canonical order', () => {
  expect(draftAgentQuota({ agentRequestPending: '', agentRequestDaily: '', agentRunDaily: '' })).toEqual({});
  const sent = draftAgentQuota({ agentRunDaily: '4', agentRequestPending: '0', agentRequestDaily: ' ' });
  expect(Object.entries(sent)).toEqual([['request_pending', 0], ['run_daily', 4]]);
});

test('the edit form starts from the stored value; absent keys are empty', () => {
  expect(quotaDraftOf({ agentQuota: { run_daily: 3 } })).toEqual({ agentRequestPending: '', agentRequestDaily: '', agentRunDaily: '3' });
  expect(quotaDraftOf({})).toEqual({ agentRequestPending: '', agentRequestDaily: '', agentRunDaily: '' });
  expect(draftAgentQuota(quotaDraftOf({ agentQuota: { request_daily: 9, request_pending: 2 } }))).toEqual({ request_pending: 2, request_daily: 9 });
});

test('a lower value narrows; a new key, a dropped key or a higher value may widen', () => {
  expect(agentQuotaMayWiden({ request_pending: 4 }, { request_pending: 2 })).toBe(false);
  expect(agentQuotaMayWiden({ request_pending: 4 }, { request_pending: 4 })).toBe(false);
  expect(agentQuotaMayWiden({ request_pending: 4 }, { request_pending: 5 })).toBe(true);
  expect(agentQuotaMayWiden({ request_pending: 4 }, {})).toBe(true);
  expect(agentQuotaMayWiden({}, { run_daily: 1 })).toBe(true);
});
