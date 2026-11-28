/**
 * Stable note id design v2 section 6 (slice N1): the reader's "no note twice"
 * checks key on the core's `noteId`, falling back to the handle when an answer
 * carries none (an older core). Every handle is sealed with a fresh nonce, so
 * the same note read twice arrives as two handles and only the id matches.
 */
import { describe, expect, it } from 'vitest';
import { classifyKnowledgeFailure, noteKey } from './knowledgeModel';
import { appendBacklinksPage, appendLinksPage, type NoteBacklinksView, type NoteLinksView } from './knowledgeRead';
import { appendBrowsePage, type BrowsePage } from './knowledgeBrowse';
import { appendNeighbourhoodPage, type NoteNeighbourhoodView } from './knowledgeNotes';

const compartment = { id: '11111111-1111-4111-8111-111111111111' };
const entry = (handle: string, noteId?: string) => ({
  handle, ...(noteId !== undefined ? { noteId } : {}), title: `t ${handle}`, contentKind: 'docs', category: 'kf:shared', compartment,
});

describe('noteKey', () => {
  it('is the noteId when there is one, else the handle', () => {
    expect(noteKey({ handle: 'h1.k', noteId: 'nid1_AAAAAAAAAAAAAAAAAAAAAA' })).toBe('nid1_AAAAAAAAAAAAAAAAAAAAAA');
    expect(noteKey({ handle: 'h1.k' })).toBe('h1.k');
    expect(noteKey({ handle: 'h1.k', noteId: '' })).toBe('h1.k');
    expect(noteKey({ handle: 'h1.k', noteId: 7 })).toBe('h1.k');
  });
});

describe('the reader shows no note twice across pages (by noteId, else handle)', () => {
  it('outgoing links', () => {
    const current: NoteLinksView = { sourceId: 's', start: entry('s.k', 'nid1_S'), links: [entry('a1.k', 'nid1_A')], truncated: true, after: 'c1', partial: false };
    const next: NoteLinksView = { ...current, links: [entry('a2.k', 'nid1_A'), entry('b.k', 'nid1_B')], truncated: false, after: undefined };
    expect(appendLinksPage(current, next).links.map((l) => l.handle)).toEqual(['a1.k', 'b.k']);
    // An older core sends no id: the handle is the key, as before.
    const old = appendLinksPage({ ...current, links: [entry('a1.k')] }, { ...next, links: [entry('a1.k'), entry('a2.k')] });
    expect(old.links.map((l) => l.handle)).toEqual(['a1.k', 'a2.k']);
  });

  it('backlinks', () => {
    const shown: NoteBacklinksView = { sourceId: 's', backlinks: [entry('a1.k', 'nid1_A')], truncated: true, after: 'c1', partial: false };
    const next: NoteBacklinksView = { ...shown, backlinks: [entry('a2.k', 'nid1_A'), entry('b.k', 'nid1_B')], truncated: false, after: undefined };
    expect(appendBacklinksPage(shown, next).backlinks.map((b) => b.handle)).toEqual(['a1.k', 'b.k']);
  });

  it('Browse', () => {
    const current = { sourceId: 's', notes: [entry('a1.k', 'nid1_A')], truncated: true, after: 'c1', partial: false } as unknown as BrowsePage;
    const next = { sourceId: 's', notes: [entry('a2.k', 'nid1_A'), entry('b.k', 'nid1_B')], truncated: false, partial: false } as unknown as BrowsePage;
    expect(appendBrowsePage(current, next).notes.map((n) => n.handle)).toEqual(['a1.k', 'b.k']);
  });

  it('neighbourhood', () => {
    const node = (handle: string, noteId: string) => ({ ...entry(handle, noteId), depth: 1, linked: true, backlinked: false });
    const current = { nodes: [node('a1.k', 'nid1_A')], truncated: true, after: 'c1' } as unknown as NoteNeighbourhoodView;
    const next = { nodes: [node('a2.k', 'nid1_A'), node('b.k', 'nid1_B')], truncated: false } as unknown as NoteNeighbourhoodView;
    expect(appendNeighbourhoodPage(current, next).nodes.map((n) => n.handle)).toEqual(['a1.k', 'b.k']);
  });
});

describe('the core page cap (cursor_limit)', () => {
  it('is a request the reader does not retry', () => {
    const failure = classifyKnowledgeFailure(403, { success: false, refused: 'cursor_limit', code: 'cursor_limit' }, 'read');
    expect(failure.kind).toBe('request');
    expect(failure.retry).toBe(false);
  });
});
