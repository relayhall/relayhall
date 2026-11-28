// @vitest-environment jsdom
/**
 * THE KNOWLEDGE NOTES TAB (card 6f1e7d16, F14 line 4, slice D-5; notes design
 * v1.2 ??2.3, 3, 5, 6 ratified as E498; F14 design ?3.6 ratified as E497).
 *
 * Verifies:
 *  - MOC discovery via POST /knowledge-queries with `relaybrain:note-moc`,
 *    switching note types (`session`, `decision`, `architecture`, `howto`,
 *    `note`, `all`), source narrowing and display-only compartment filtering;
 *  - opening any MOC, start note, outbound link or backlink in the shared
 *    `KnowledgeReader`;
 *  - bounded neighbourhood navigation via GET /knowledge-contents/neighbourhood
 *    (depth 1 and 2), grouped into Outbound links (`linked`) and Backlinks
 *    (`backlinked`), walking into a neighbour and stepping back on the trail;
 *  - cited Report (`relayhall:report/<id>@<sha256>`) and Task
 *    (`relayhall:task/<id>@stream:<entryId>`) references with revision
 *    provenance and board links;
 *  - progressive loading via `truncated` and the sealed `after` cursor;
 *  - zero disclosure of omitted/unreadable nodes or counts, and identical
 *    concealed access refusal for hidden, absent and source-refused notes.
 */
import '@testing-library/jest-dom/vitest';
import { render, screen, fireEvent, waitFor, cleanup, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { vi, test, expect, afterEach, describe } from 'vitest';
import { KnowledgeNotes } from './KnowledgeNotes';
import { isSafeReferenceId, referencePath } from './knowledgeNotes';
import { authenticatedFetch } from '../../utils/auth';
import type { KnowledgeSource } from './knowledgeModel';

vi.mock('../../utils/auth', () => ({ authenticatedFetch: vi.fn() }));

const SOURCE_A: KnowledgeSource = {
  id: 'a1111111-1111-4111-8111-111111111111',
  name: 'RelayBrain Store',
  slug: 'relaybrain',
  claimsMode: 'asserted',
  protocol_version: 2,
  compartment_mode: 'dynamic-opaque',
  categories: [
    'relaybrain:note-moc',
    'relaybrain:note-session',
    'relaybrain:note-decision',
    'relaybrain:note-architecture',
    'relaybrain:note-howto',
    'relaybrain:note-note',
  ],
  notes: { protocol_version: 1, neighbourhood: true },
};

const SOURCE_B: KnowledgeSource = {
  id: 'b2222222-2222-4222-8222-222222222222',
  name: 'Project Notes',
  slug: 'project-notes',
  claimsMode: 'asserted',
  protocol_version: 2,
  compartment_mode: 'dynamic-opaque',
  categories: ['relaybrain:note-moc', 'relaybrain:note-session'],
  notes: { protocol_version: 1, neighbourhood: true },
};

const COMP_ALPHA = { id: '11111111-1111-4111-8111-111111111111', label: 'Project Alpha' };
const COMP_PERSONAL = { id: '22222222-2222-4222-8222-222222222222', label: 'Personal' };
const REPORT_ID = '44444444-4444-4444-8444-444444444444';
const REPORT_HASH = 'c'.repeat(64);
const TASK_ID = '66666666-6666-4666-8666-666666666666';
const STREAM_ENTRY = '77777777-7777-4777-8777-777777777777';

const MOC_ANSWER = {
  success: true,
  coverage: {
    consulted: [SOURCE_A.id],
    answered: [SOURCE_A.id],
    timedOut: [],
    unavailable: [],
    refusedBySource: [],
    refusedByPolicy: [],
    skipped: [],
    truncatedResults: [],
    invalidResults: [],
  },
  groups: [
    {
      sourceId: SOURCE_A.id,
      sourceSlug: 'relaybrain',
      results: [
        {
          handle: 'kh.moc.alpha',
          title: 'Alpha Project MOC',
          snippet: 'Index of session, decision and architecture notes [session](rb:link/0123456789abcdef0123456789abcdef)',
          contentKind: 'docs',
          category: 'relaybrain:note-moc',
          compartment: COMP_ALPHA,
          score: 0.94,
        },
        {
          handle: 'kh.moc.personal',
          title: 'Personal Working Index',
          snippet: 'Private index of scratch notes',
          contentKind: 'docs',
          category: 'relaybrain:note-moc',
          compartment: COMP_PERSONAL,
          score: 0.81,
        },
      ],
    },
  ],
  auditRef: 'ka_' + 'a'.repeat(32),
};

const NEIGHBOURHOOD_PAGE_1 = {
  success: true,
  ok: true,
  protocol_version: 2,
  status: 'neighbourhood',
  sourceId: SOURCE_A.id,
  start: {
    handle: 'kh.moc.alpha',
    title: 'Alpha Project MOC',
    contentKind: 'docs',
    category: 'relaybrain:note-moc',
    compartment: COMP_ALPHA,
    references: [
      { kind: 'report', id: REPORT_ID, revision: REPORT_HASH },
      { kind: 'task', id: TASK_ID, revision: STREAM_ENTRY },
    ],
  },
  nodes: [
    {
      handle: 'kh.note.session1',
      title: 'Session 2026-10-25 lane kl-d5',
      contentKind: 'docs',
      category: 'relaybrain:note-session',
      compartment: COMP_ALPHA,
      depth: 1,
      linked: true,
      backlinked: false,
    },
    {
      handle: 'kh.note.decision1',
      title: 'Decision: INTERSECTION audience for MOCs',
      contentKind: 'docs',
      category: 'relaybrain:note-decision',
      compartment: COMP_ALPHA,
      depth: 1,
      linked: true,
      backlinked: true,
    },
    {
      handle: 'kh.note.back1',
      title: 'Architecture overview linking to MOC',
      contentKind: 'docs',
      category: 'relaybrain:note-architecture',
      compartment: COMP_PERSONAL,
      depth: 1,
      linked: false,
      backlinked: true,
    },
  ],
  truncated: true,
  after: 'kn.cursor.page1',
  retrieval: { status: 'complete', reasons: [] },
  auditRef: '88888888-8888-4888-8888-888888888888',
};

const NEIGHBOURHOOD_PAGE_2 = {
  ...NEIGHBOURHOOD_PAGE_1,
  nodes: [
    {
      handle: 'kh.note.howto2',
      title: 'How-to: run erasure verification',
      contentKind: 'docs',
      category: 'relaybrain:note-howto',
      compartment: COMP_ALPHA,
      depth: 2,
      linked: true,
      backlinked: false,
    },
  ],
  truncated: false,
  after: undefined,
  auditRef: '99999999-9999-4999-8999-999999999999',
};

const ok = (body: unknown): Response => ({ ok: true, status: 200, json: async () => body }) as Response;
const err = (status: number, body: unknown): Response => ({ ok: false, status, json: async () => body }) as Response;

const labelFor = (id: string) => (id === SOURCE_A.id ? SOURCE_A.name : id === SOURCE_B.id ? SOURCE_B.name : id);

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('MOC discovery, note types and compartment narrowing', () => {
  test('queries relaybrain:note-moc on open, filters by compartment (display only), and switches note type', async () => {
    const queryBodies: Array<Record<string, unknown>> = [];
    vi.mocked(authenticatedFetch).mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/knowledge-queries')) {
        queryBodies.push(JSON.parse(String(init?.body ?? '{}')));
        return ok(MOC_ANSWER);
      }
      throw new Error('unexpected request ' + url);
    });
    const onOpenReader = vi.fn();
    render(
      <MemoryRouter>
        <KnowledgeNotes sources={[SOURCE_A, SOURCE_B]} onOpenReader={onOpenReader} sourceLabel={labelFor} />
      </MemoryRouter>,
    );

    expect(await screen.findByRole('button', { name: 'Alpha Project MOC' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Personal Working Index' })).toBeInTheDocument();
    expect(queryBodies[0]).toMatchObject({
      protocol_version: 2,
      q: 'moc',
      kinds: ['docs'],
      sources: [SOURCE_A.id, SOURCE_B.id],
      categories: ['relaybrain:note-moc'],
      limitPerSource: 25,
    });

    // Display-only compartment narrowing filters the rendered results without sending a new query.
    fireEvent.change(screen.getByLabelText('Compartment filter (display only)'), { target: { value: COMP_ALPHA.id } });
    expect(screen.getByRole('button', { name: 'Alpha Project MOC' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Personal Working Index' })).toBeNull();
    expect(queryBodies).toHaveLength(1);

    // Reset compartment filter and switch note type to Session notes -> queries relaybrain:note-session.
    fireEvent.change(screen.getByLabelText('Compartment filter (display only)'), { target: { value: 'all' } });
    fireEvent.change(screen.getByLabelText('Note type'), { target: { value: 'session' } });
    await waitFor(() => expect(queryBodies).toHaveLength(2));
    expect(queryBodies[1]).toMatchObject({
      q: 'session',
      categories: ['relaybrain:note-session'],
    });

    // Clicking a note title opens the shared KnowledgeReader.
    fireEvent.click(screen.getByRole('button', { name: 'Alpha Project MOC' }));
    expect(onOpenReader).toHaveBeenCalledWith({
      handle: 'kh.moc.alpha',
      title: 'Alpha Project MOC',
      sourceLabel: 'RelayBrain Store',
    });
  });
});

describe('bounded neighbourhood navigation, links, backlinks and references', () => {
  test('walks outbound links and backlinks, renders Report and Task revision provenance, paginates with after, and steps along the trail', async () => {
    const neighbourhoodCalls: URL[] = [];
    vi.mocked(authenticatedFetch).mockImplementation(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), 'http://board.invalid');
      if (url.pathname.endsWith('/knowledge-queries')) return ok(MOC_ANSWER);
      if (url.pathname.endsWith('/knowledge-contents/neighbourhood')) {
        neighbourhoodCalls.push(url);
        if (url.searchParams.get('after') === 'kn.cursor.page1') return ok(NEIGHBOURHOOD_PAGE_2);
        if (url.searchParams.get('handle') === 'kh.note.session1') {
          return ok({
            ...NEIGHBOURHOOD_PAGE_2,
            start: {
              handle: 'kh.note.session1',
              title: 'Session 2026-10-25 lane kl-d5',
              contentKind: 'docs',
              category: 'relaybrain:note-session',
              compartment: COMP_ALPHA,
              references: [],
            },
            nodes: [],
            truncated: false,
          });
        }
        return ok(NEIGHBOURHOOD_PAGE_1);
      }
      throw new Error('unexpected request ' + url.toString());
    });

    const onOpenReader = vi.fn();
    render(
      <MemoryRouter>
        <KnowledgeNotes sources={[SOURCE_A]} onOpenReader={onOpenReader} sourceLabel={labelFor} />
      </MemoryRouter>,
    );

    await screen.findByRole('button', { name: 'Alpha Project MOC' });
    fireEvent.click(screen.getByRole('button', { name: 'Explore links for Alpha Project MOC' }));

    const outboundRegion = await screen.findByRole('region', { name: 'Outbound links' });
    const backlinksRegion = screen.getByRole('region', { name: 'Backlinks' });
    const refsRegion = screen.getByRole('region', { name: 'Referenced Reports and Tasks' });

    // Outbound links include linked=true nodes; Backlinks include backlinked=true nodes.
    expect(within(outboundRegion).getByRole('button', { name: 'Session 2026-10-25 lane kl-d5' })).toBeInTheDocument();
    expect(within(outboundRegion).getByRole('button', { name: 'Decision: INTERSECTION audience for MOCs' })).toBeInTheDocument();
    expect(within(outboundRegion).queryByRole('button', { name: 'Architecture overview linking to MOC' })).toBeNull();

    expect(within(backlinksRegion).getByRole('button', { name: 'Decision: INTERSECTION audience for MOCs' })).toBeInTheDocument();
    expect(within(backlinksRegion).getByRole('button', { name: 'Architecture overview linking to MOC' })).toBeInTheDocument();
    expect(within(backlinksRegion).queryByRole('button', { name: 'Session 2026-10-25 lane kl-d5' })).toBeNull();

    // Report and Task references show stable revision provenance and board links.
    const reportLink = within(refsRegion).getByRole('link', { name: `Report ${REPORT_ID}` });
    expect(reportLink).toHaveAttribute('href', `/reports/${REPORT_ID}`);
    expect(within(refsRegion).getByText(`relayhall:report/${REPORT_ID}@${REPORT_HASH}`)).toBeInTheDocument();

    const taskLink = within(refsRegion).getByRole('link', { name: `Task ${TASK_ID}` });
    expect(taskLink).toHaveAttribute('href', `/tasks/${TASK_ID}`);
    expect(within(refsRegion).getByText(`relayhall:task/${TASK_ID}@stream:${STREAM_ENTRY}`)).toBeInTheDocument();

    // Progressive loading via `after` cursor appends the depth-2 node and clears the Load next page button.
    expect(screen.getByText('More readable neighbours are available.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Load next page' }));
    expect(await within(outboundRegion).findByRole('button', { name: 'How-to: run erasure verification' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Load next page' })).toBeNull();
    expect(neighbourhoodCalls.map((u) => [u.searchParams.get('handle'), u.searchParams.get('depth'), u.searchParams.get('after')])).toEqual([
      ['kh.moc.alpha', '1', null],
      ['kh.moc.alpha', '1', 'kn.cursor.page1'],
    ]);

    // Opening a neighbour in the shared reader works.
    fireEvent.click(within(outboundRegion).getByRole('button', { name: 'How-to: run erasure verification' }));
    expect(onOpenReader).toHaveBeenCalledWith({
      handle: 'kh.note.howto2',
      title: 'How-to: run erasure verification',
      sourceLabel: 'RelayBrain Store',
    });

    // Walking into a neighbour pushes onto the breadcrumb trail (<nav><ol><li> with aria-current="step"), and stepping back returns to the MOC.
    fireEvent.click(within(outboundRegion).getByRole('button', { name: 'Explore links for Session 2026-10-25 lane kl-d5' }));
    const trailNav = await screen.findByRole('navigation', { name: 'Neighbourhood walk trail' });
    const trailItems = within(trailNav).getAllByRole('listitem');
    expect(trailItems).toHaveLength(2);
    expect(trailItems[0]).toHaveTextContent('Walked: Alpha Project MOC');
    expect(trailItems[0]).not.toHaveAttribute('aria-current');
    expect(trailItems[1]).toHaveTextContent('→ Session 2026-10-25 lane kl-d5');
    expect(trailItems[1]).toHaveAttribute('aria-current', 'step');
    fireEvent.click(screen.getByRole('button', { name: 'Back to Alpha Project MOC' }));
    await waitFor(() => expect(neighbourhoodCalls[neighbourhoodCalls.length - 1].searchParams.get('handle')).toBe('kh.moc.alpha'));
  });

  test('validates reference IDs against path traversal and renders non-UUID reference IDs as plain text instead of Router links', async () => {
    expect(isSafeReferenceId(REPORT_ID)).toBe(true);
    expect(referencePath({ kind: 'report', id: REPORT_ID, revision: REPORT_HASH })).toBe(`/reports/${REPORT_ID}`);
    expect(referencePath({ kind: 'task', id: TASK_ID, revision: STREAM_ENTRY })).toBe(`/tasks/${TASK_ID}`);

    for (const unsafeId of ['../../settings', 'foo/bar', '..', `${REPORT_ID}/../admin`, '', 'not-a-uuid']) {
      expect(isSafeReferenceId(unsafeId)).toBe(false);
      expect(referencePath({ kind: 'report', id: unsafeId, revision: REPORT_HASH })).toBeNull();
      expect(referencePath({ kind: 'task', id: unsafeId, revision: STREAM_ENTRY })).toBeNull();
    }

    vi.mocked(authenticatedFetch).mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/knowledge-queries')) return ok(MOC_ANSWER);
      if (url.includes('/knowledge-contents/neighbourhood')) {
        return ok({
          ...NEIGHBOURHOOD_PAGE_2,
          start: {
            ...NEIGHBOURHOOD_PAGE_1.start,
            references: [
              { kind: 'report', id: '../../settings', revision: REPORT_HASH },
              { kind: 'task', id: TASK_ID, revision: STREAM_ENTRY },
            ],
          },
        });
      }
      throw new Error('unexpected ' + url);
    });

    render(
      <MemoryRouter>
        <KnowledgeNotes sources={[SOURCE_A]} onOpenReader={() => undefined} sourceLabel={labelFor} />
      </MemoryRouter>,
    );
    await screen.findByRole('button', { name: 'Alpha Project MOC' });
    fireEvent.click(screen.getByRole('button', { name: 'Explore links for Alpha Project MOC' }));

    const refsRegion = await screen.findByRole('region', { name: 'Referenced Reports and Tasks' });
    expect(within(refsRegion).queryByRole('link', { name: 'Report ../../settings' })).toBeNull();
    expect(within(refsRegion).getByText('Report ../../settings')).toBeInTheDocument();
    const validTaskLink = within(refsRegion).getByRole('link', { name: `Task ${TASK_ID}` });
    expect(validTaskLink).toHaveAttribute('href', `/tasks/${TASK_ID}`);
  });

  test('aborts in-flight Load next page pagination when switching notes or clearing neighbourhood so stale responses never overwrite newer state', async () => {
    let resolveStalePage2: ((res: Response) => void) | null = null;
    let staleSignal: AbortSignal | undefined;

    const OTHER_NOTE_PAGE = {
      ...NEIGHBOURHOOD_PAGE_2,
      start: {
        handle: 'kh.moc.personal',
        title: 'Personal Working Index',
        category: 'relaybrain:note-moc',
        compartment: COMP_PERSONAL,
        depth: 0 as const,
        linked: false,
        backlinked: false,
        references: [],
      },
      nodes: [
        {
          handle: 'kh.note.personal1',
          title: 'Personal scratchpad note',
          category: 'relaybrain:note-note',
          compartment: COMP_PERSONAL,
          depth: 1 as const,
          linked: true,
          backlinked: false,
        },
      ],
    };

    vi.mocked(authenticatedFetch).mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/knowledge-queries')) return Promise.resolve(ok(MOC_ANSWER));
      if (url.includes('/knowledge-contents/neighbourhood')) {
        const parsed = new URL(url, 'https://board.example');
        const handle = parsed.searchParams.get('handle');
        const after = parsed.searchParams.get('after');
        if (handle === 'kh.moc.alpha' && !after) {
          return Promise.resolve(ok(NEIGHBOURHOOD_PAGE_1));
        }
        if (handle === 'kh.moc.alpha' && after === 'kn.cursor.page1') {
          staleSignal = init?.signal ?? undefined;
          return new Promise<Response>((resolve) => {
            resolveStalePage2 = resolve;
          });
        }
        if (handle === 'kh.moc.personal') {
          return Promise.resolve(ok(OTHER_NOTE_PAGE));
        }
      }
      return Promise.reject(new Error('unexpected ' + url));
    });

    render(
      <MemoryRouter>
        <KnowledgeNotes sources={[SOURCE_A]} onOpenReader={() => undefined} sourceLabel={labelFor} />
      </MemoryRouter>,
    );
    await screen.findByRole('button', { name: 'Alpha Project MOC' });
    fireEvent.click(screen.getByRole('button', { name: 'Explore links for Alpha Project MOC' }));

    const loadNextBtn = await screen.findByRole('button', { name: 'Load next page' });
    fireEvent.click(loadNextBtn);
    expect(resolveStalePage2).not.toBeNull();
    expect(staleSignal?.aborted).toBe(false);

    // Immediately switch to another note before the page-2 request for Alpha Project MOC finishes.
    fireEvent.click(screen.getByRole('button', { name: 'Explore links for Personal Working Index' }));
    expect(staleSignal?.aborted).toBe(true);

    const outboundRegion = await screen.findByRole('region', { name: 'Outbound links' });
    expect(await within(outboundRegion).findByRole('button', { name: 'Personal scratchpad note' })).toBeInTheDocument();

    // Now resolve the stale pagination response from Alpha Project MOC; it must NOT overwrite Personal Working Index.
    resolveStalePage2!(ok(NEIGHBOURHOOD_PAGE_2));
    await waitFor(() => {
      expect(within(outboundRegion).getByRole('button', { name: 'Personal scratchpad note' })).toBeInTheDocument();
      expect(within(outboundRegion).queryByRole('button', { name: 'How-to: run erasure verification' })).toBeNull();
    });
  });
});

describe('no-disclosure and refusal classification on neighbourhood reads', () => {
  const ACCESS_SENTENCE = 'This item cannot be opened for you. It may have changed or moved, or your access may have changed: the core checks your access again on every read.';
  const AUDIT_REF = '22222222-2222-4222-8222-222222222222';

  test('an unreadable note, an absent note and a source refusal produce the exact same concealed sentence with no Retry and no count', async () => {
    const tokens = [
      { refused: 'not_authorized', code: 'refused' },
      { refused: 'source_refused', code: 'refused' },
      { refused: 'refused', code: 'refused' },
    ];
    const outcomes: Array<{ text: string; retry: boolean; audit: boolean }> = [];

    for (const token of tokens) {
      vi.mocked(authenticatedFetch).mockImplementation(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith('/knowledge-queries')) return ok(MOC_ANSWER);
        if (url.includes('/knowledge-contents/neighbourhood')) {
          return err(403, { success: false, protocol_version: 2, status: 'refused', ...token, auditRef: AUDIT_REF });
        }
        throw new Error('unexpected ' + url);
      });
      render(
        <MemoryRouter>
          <KnowledgeNotes sources={[SOURCE_A]} onOpenReader={() => undefined} sourceLabel={labelFor} />
        </MemoryRouter>,
      );
      await screen.findByRole('button', { name: 'Alpha Project MOC' });
      fireEvent.click(screen.getByRole('button', { name: 'Explore links for Alpha Project MOC' }));
      const alert = await screen.findByRole('alert');
      outcomes.push({
        text: alert.querySelector('p')?.textContent ?? '',
        retry: within(alert).queryByRole('button', { name: 'Retry' }) !== null,
        audit: alert.textContent?.includes(`Audit reference: ${AUDIT_REF}`) ?? false,
      });
      cleanup();
    }

    expect(outcomes).toEqual([
      { text: ACCESS_SENTENCE, retry: false, audit: true },
      { text: ACCESS_SENTENCE, retry: false, audit: true },
      { text: ACCESS_SENTENCE, retry: false, audit: true },
    ]);
  });

  test('a transiently unavailable source offers Retry on the neighbourhood read', async () => {
    let calls = 0;
    vi.mocked(authenticatedFetch).mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/knowledge-queries')) return ok(MOC_ANSWER);
      if (url.includes('/knowledge-contents/neighbourhood')) {
        calls += 1;
        if (calls === 1) {
          return err(403, { success: false, refused: 'source_unavailable', protocol_version: 2, status: 'refused', code: 'source_unavailable' });
        }
        return ok(NEIGHBOURHOOD_PAGE_2);
      }
      throw new Error('unexpected ' + url);
    });

    render(
      <MemoryRouter>
        <KnowledgeNotes sources={[SOURCE_A]} onOpenReader={() => undefined} sourceLabel={labelFor} />
      </MemoryRouter>,
    );
    await screen.findByRole('button', { name: 'Alpha Project MOC' });
    fireEvent.click(screen.getByRole('button', { name: 'Explore links for Alpha Project MOC' }));
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('The source is unavailable right now. Try again.');
    fireEvent.click(within(alert).getByRole('button', { name: 'Retry' }));
    expect(await screen.findByRole('button', { name: 'How-to: run erasure verification' })).toBeInTheDocument();
  });
});

/** Review round 3c: every place the Notes explorer shows text from a note or its source shows it as TEXT. */
describe('note text in the Notes explorer is shown as text (review round 3c)', () => {

  // Every value below is markup-shaped; it must be shown as its characters, never as an element made of them.
  const MARK = (name: string) => `<b>${name}</b><img src=x onerror=alert(1)>`;
  function shownAsText(element: Element | null | undefined, ...names: string[]) {
    expect(element ?? null).not.toBeNull();
    expect(element!.querySelector('b, img, script, meta, a[href^="https://evil.example"]')).toBeNull();
    for (const name of names) expect(element!.textContent).toContain(MARK(name));
  }
  const MARKED_LIST = {
    ...MOC_ANSWER,
    groups: [{ sourceId: SOURCE_A.id, sourceSlug: 'relaybrain', results: [{ handle: 'kh.marked', title: MARK('hit-title'), snippet: MARK('hit-snippet'),
      contentKind: 'docs', category: 'relaybrain:note-moc', compartment: { id: COMP_ALPHA.id, label: MARK('hit-compartment') }, score: 0.9 }] }],
  };
  const MARKED_NEIGHBOURS = {
    ...NEIGHBOURHOOD_PAGE_1,
    start: { handle: 'kh.marked', title: MARK('start-title'), contentKind: 'docs', category: 'relaybrain:note-moc',
      compartment: { id: COMP_ALPHA.id, label: MARK('start-compartment') },
      references: [{ kind: 'report', id: REPORT_ID, revision: MARK('ref-rev') }, { kind: 'task', id: MARK('ref-id'), revision: STREAM_ENTRY }] },
    nodes: [{ handle: 'kh.n1', title: MARK('node-title'), contentKind: 'docs', category: 'relaybrain:note-session',
      compartment: { id: COMP_ALPHA.id, label: MARK('node-compartment') }, depth: 1, linked: true, backlinked: false }],
    truncated: true, after: 'kn.marked.after',
  };
  const WALKED = { ...MARKED_NEIGHBOURS, start: { ...MARKED_NEIGHBOURS.start, handle: 'kh.n1', title: MARK('node-title'), references: [] }, nodes: [], truncated: false, after: undefined };
  const failed = (name: string) => err(400, { success: false, error: 'Bad request', message: MARK(name) });
  type Setup = 'list' | 'explore' | 'walk' | 'list-failure' | 'links-failure' | 'more-failure';
  async function shown(setup: Setup) {
    vi.mocked(authenticatedFetch).mockImplementation(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), 'http://board.invalid');
      if (url.pathname.endsWith('/knowledge-queries')) return setup === 'list-failure' ? failed('list-failure') : ok(MARKED_LIST);
      if (url.pathname.endsWith('/knowledge-contents/neighbourhood')) {
        if (setup === 'links-failure') return failed('links-failure');
        if (url.searchParams.get('after')) return failed('more-failure');
        return ok(url.searchParams.get('handle') === 'kh.n1' ? WALKED : MARKED_NEIGHBOURS);
      }
      throw new Error('unexpected request ' + url.toString());
    });
    render(
      <MemoryRouter>
        <KnowledgeNotes sources={[SOURCE_A]} onOpenReader={vi.fn()} sourceLabel={() => MARK('source')} />
      </MemoryRouter>,
    );
    if (setup === 'list-failure') { await screen.findByRole('alert'); return; }
    await screen.findByText(MARK('hit-title'));
    if (setup === 'list') return;
    fireEvent.click(screen.getAllByRole('button', { name: /^Explore links for / })[0]);
    if (setup === 'links-failure') { await screen.findByRole('alert'); return; }
    const outbound = await screen.findByRole('region', { name: 'Outbound links' });
    if (setup === 'more-failure') { fireEvent.click(screen.getByRole('button', { name: 'Load next page' })); await screen.findByRole('alert'); return; }
    if (setup === 'walk') {
      fireEvent.click(within(outbound).getAllByRole('button', { name: /^Explore links for / })[0]);
      await screen.findByRole('navigation', { name: 'Neighbourhood walk trail' });
    }
  }
  const listCard = () => [...document.querySelectorAll('.knowledge-notes-card')].find((card) => card.textContent?.includes('hit-title'));
  const outboundCard = () => document.querySelector('[aria-labelledby="knowledge-notes-outbound-heading"] .knowledge-notes-card');
  const reference = (index: number) => document.querySelectorAll('.knowledge-notes-ref')[index];
  const NOTES_FIELDS: Array<[string, Setup, () => Element | null | undefined, string[]]> = [
    ['a listed note title is shown as text', 'list', () => listCard()?.querySelector('.knowledge-notes-title'), ['hit-title']],
    ['a listed note tag line is shown as text', 'list', () => listCard()?.querySelector('.knowledge-notes-tags'), ['hit-compartment']],
    ['a listed note snippet is shown as text', 'list', () => listCard()?.querySelector('.knowledge-notes-snippet'), ['hit-snippet']],
    ['a listed note source name is shown as text', 'list', () => [...(listCard()?.querySelectorAll('span') ?? [])].find((span) => span.textContent?.includes('Rank ')), ['source']],
    ['the start note tag line is shown as text', 'explore', () => document.querySelector('.knowledge-notes-start .knowledge-notes-tags'), ['start-compartment']],
    ['the start note title is shown as text', 'explore', () => document.querySelector('.knowledge-notes-start .knowledge-notes-title'), ['start-title']],
    ['the start note source name is shown as text', 'explore', () => document.querySelector('.knowledge-notes-start .knowledge-notes-meta'), ['source']],
    ['a neighbour title is shown as text', 'explore', () => outboundCard()?.querySelector('.knowledge-notes-title'), ['node-title']],
    ['a neighbour tag line is shown as text', 'explore', () => outboundCard()?.querySelector('.knowledge-notes-tags'), ['node-compartment']],
    ['a neighbour source name is shown as text', 'explore', () => outboundCard()?.querySelector('.knowledge-notes-card-foot span'), ['source']],
    ['a reference provenance is shown as text', 'explore', () => reference(0)?.querySelector('div'), ['ref-rev']],
    ['a reference citation is shown as text', 'explore', () => reference(0)?.querySelector('code'), ['ref-rev']],
    ['a reference whose id is not a UUID is shown as text', 'explore', () => reference(1)?.querySelector('div'), ['ref-id']],
    ['the walk trail shows note titles as text', 'walk', () => document.querySelectorAll('[aria-label="Neighbourhood walk trail"] li')[1], ['node-title']],
    ['a note list failure the core words itself is shown as text', 'list-failure', () => document.querySelector('.knowledge-notes-error p'), ['list-failure']],
    ['a links failure the core words itself is shown as text', 'links-failure', () => document.querySelector('.knowledge-notes-error p'), ['links-failure']],
    ['a next-page failure the core words itself is shown as text', 'more-failure', () => document.querySelector('.knowledge-notes-error p'), ['more-failure']],
  ];
  test.each(NOTES_FIELDS)('%s', async (_label, setup, locate, names) => {
    await shown(setup);
    shownAsText(locate(), ...names);
  });
});

describe('KnowledgeNotes — SR-S1 + SR-S2 honest numbers, Rank n, reading and hostile text containment', () => {
  test('renders Rank n (never Score:), Meaning/Words, match.rules, reading, No strong match and hostile text safely', async () => {
    const hostileRule = 'M3: <img src=x onerror=alert(1)>';
    const hostileHint = 'Try code search <script>window.__xss = 1</script>';
    vi.mocked(authenticatedFetch).mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/knowledge-queries')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            success: true,
            coverage: {
              consulted: ['a1111111-1111-4111-8111-111111111111'], answered: ['a1111111-1111-4111-8111-111111111111'], timedOut: [], unavailable: [],
              refusedBySource: [], refusedByPolicy: [], skipped: [], truncatedResults: [], invalidResults: [],
            },
            groups: [{
              sourceId: 'a1111111-1111-4111-8111-111111111111',
              sourceSlug: 'source-a',
              reading: { kinds: ['code identifier'], rules: ['R3'], hint: hostileHint, reranker: 'skipped' },
              results: [{
                handle: 'kh.sr-note-1',
                title: 'RRF fusion notes',
                snippet: 'How reciprocal rank fusion works.',
                contentKind: 'docs',
                category: 'relaybrain:note-moc',
                compartment: { id: 'c-1', label: 'Shared' },
                score: 0.016393,
                match: { meaning: 0.71, words: 1, strength: 'weak', rules: [hostileRule] },
              }],
            }],
            auditRef: 'ka_' + '1'.repeat(32),
          }),
        } as Response;
      }
      throw new Error('unexpected request ' + url);
    });
    const { container } = render(
      <MemoryRouter>
        <KnowledgeNotes
          sources={[{ id: 'a1111111-1111-4111-8111-111111111111', name: 'Team notes', slug: 'source-a', claimsMode: 'asserted', protocol_version: 2, categories: ['relaybrain:note-moc'], notes: { protocol_version: 1, neighbourhood: true } }]}
          onOpenReader={vi.fn()}
          sourceLabel={() => 'Team notes'}
        />
      </MemoryRouter>,
    );
    await screen.findByText('RRF fusion notes');
    expect(screen.getByText('Source: Team notes · Rank 1')).toBeInTheDocument();
    expect(screen.queryByText(/Score:/)).toBeNull();
    expect(screen.getByText('No strong match')).toBeInTheDocument();
    expect(screen.getByText(/Read as: code identifier/)).toBeInTheDocument();
    expect(screen.getByText(/re-ranker not applied/)).toBeInTheDocument();
    expect(screen.getByText(/Meaning 0\.71 · Words 1 of 1/)).toBeInTheDocument();
    expect(container.textContent).toContain(hostileRule);
    expect(container.textContent).toContain(hostileHint);
    expect(container.querySelector('script')).toBeNull();
    expect(container.querySelector('img')).toBeNull();
  });
});

describe('escaped Unicode titles in Notes explorer (KV-MOC-UX)', () => {
  test('unescapes \\u2014 in MOC list, neighbourhood start, outbound/backlink rows, walk trail and onOpenReader', async () => {
    const escapedAnswer = {
      ...MOC_ANSWER,
      groups: [{
        sourceId: SOURCE_A.id,
        sourceSlug: 'relaybrain',
        results: [{
          handle: 'kh.moc.esc',
          title: 'Alpha \\u2014 Project MOC',
          snippet: 'Topic index',
          contentKind: 'docs',
          category: 'relaybrain:note-moc',
          compartment: COMP_ALPHA,
          score: 0.9,
        }],
      }],
    };
    const escapedStartPage = {
      ...NEIGHBOURHOOD_PAGE_2,
      start: {
        handle: 'kh.moc.esc',
        title: 'Alpha \\u2014 Project MOC',
        contentKind: 'docs',
        category: 'relaybrain:note-moc',
        compartment: COMP_ALPHA,
        references: [],
      },
      nodes: [{
        handle: 'kh.note.child',
        title: 'Session \\u2014 Day One',
        contentKind: 'docs',
        category: 'relaybrain:note-session',
        compartment: COMP_ALPHA,
        depth: 1,
        linked: true,
        backlinked: false,
      }],
      truncated: false,
    };
    const escapedChildPage = {
      ...escapedStartPage,
      start: {
        ...escapedStartPage.start,
        handle: 'kh.note.child',
        title: 'Session \\u2014 Day One',
      },
      nodes: [],
    };

    vi.mocked(authenticatedFetch).mockImplementation(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), 'http://board.invalid');
      if (url.pathname.endsWith('/knowledge-queries')) return ok(escapedAnswer);
      if (url.pathname.endsWith('/knowledge-contents/neighbourhood')) {
        return ok(url.searchParams.get('handle') === 'kh.note.child' ? escapedChildPage : escapedStartPage);
      }
      throw new Error('unexpected ' + url.toString());
    });

    const onOpenReader = vi.fn();
    render(
      <MemoryRouter>
        <KnowledgeNotes sources={[SOURCE_A]} onOpenReader={onOpenReader} sourceLabel={labelFor} />
      </MemoryRouter>,
    );

    const hitBtn = await screen.findByRole('button', { name: 'Alpha — Project MOC' });
    fireEvent.click(hitBtn);
    expect(onOpenReader).toHaveBeenCalledWith({
      handle: 'kh.moc.esc',
      title: 'Alpha — Project MOC',
      sourceLabel: 'RelayBrain Store',
    });

    fireEvent.click(screen.getByRole('button', { name: 'Explore links for Alpha — Project MOC' }));
    const outboundRegion = await screen.findByRole('region', { name: 'Outbound links' });
    const childBtn = await within(outboundRegion).findByRole('button', { name: 'Session — Day One' });
    fireEvent.click(childBtn);
    expect(onOpenReader).toHaveBeenLastCalledWith({
      handle: 'kh.note.child',
      title: 'Session — Day One',
      sourceLabel: 'RelayBrain Store',
    });

    fireEvent.click(within(outboundRegion).getByRole('button', { name: 'Explore links for Session — Day One' }));
    const trailNav = await screen.findByRole('navigation', { name: 'Neighbourhood walk trail' });
    const items = within(trailNav).getAllByRole('listitem');
    expect(items[0]).toHaveTextContent('Walked: Alpha — Project MOC');
    expect(items[1]).toHaveTextContent('→ Session — Day One');
    expect(screen.getByRole('button', { name: 'Back to Alpha — Project MOC' })).toBeInTheDocument();
  });
});
