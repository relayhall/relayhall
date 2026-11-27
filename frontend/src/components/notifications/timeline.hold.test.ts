/**
 * The Timeline's connector-hold rows (owner ruling E492, Budgets design
 * section 3.2; slice H1): the type filter offers them, and a row says which
 * transition it is (set, cleared by its holder, released, expired) with the
 * holder's code, about a connector.
 */
import { describe, expect, test } from 'vitest';
import { TIMELINE_TYPE_OPTIONS, timelineLink, timelineSubject, timelineWhat, type TimelineItem } from './timeline';

function row(event: string): TimelineItem {
  return {
    key: `hold-event:${event}`, at: '2026-10-28T10:00:00.000Z', kind: 'hold', label: 'Connector hold',
    object: { type: 'connector', id: 'conn-1', title: null }, project: null, actor: { handle: 'owner' },
    detail: { event, reasonCode: 'weekly-budget', holdId: 'hold-1' },
  } as TimelineItem;
}

describe('connector-hold Timeline rows', () => {
  test('the type filter offers connector holds', () => {
    expect(TIMELINE_TYPE_OPTIONS).toContainEqual({ value: 'hold', label: 'Connector hold' });
  });

  test('each transition reads in words with the holder code; the subject is a connector and there is no link', () => {
    expect(timelineWhat(row('set'))).toBe('Hold set (weekly-budget)');
    expect(timelineWhat(row('cleared'))).toBe('Hold cleared by its holder (weekly-budget)');
    expect(timelineWhat(row('released'))).toBe('Hold released (weekly-budget)');
    expect(timelineWhat(row('expired'))).toBe('Hold expired (weekly-budget)');
    expect(timelineSubject(row('set'))).toBe('A connector');
    expect(timelineLink(row('set'))).toBeNull();
  });
});
