// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { cleanup,render,screen,fireEvent,waitFor } from '@testing-library/react';
import { QueryClient,QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import { afterEach,expect,test,vi } from 'vitest';
import { NativeReviewPanel,ReviewEvidenceBreakdown,nativeSessionPath,latestTaskReviewDecision,supersessionControlTaskId } from './NativeReviewPanel';
import { authenticatedFetch } from '../../utils/auth';
vi.mock('../../utils/auth',()=>({authenticatedFetch:vi.fn()}));
afterEach(()=>{cleanup();vi.mocked(authenticatedFetch).mockReset();});
test.each(['restricted','expired','unavailable'])('%s session never creates a partial identity link',state=>{
  expect(nativeSessionPath({state,sessionRef:'rhp_private',connectorId:'connector',sourceProduct:'claude-code'})).toBeNull();
});
test('full triple deep link keeps all exact identifiers',()=>{
  expect(nativeSessionPath({state:'available',sessionRef:'rhp_x',connectorId:'connector-y',sourceProduct:'claude-code'})).toBe('/sessions?sessionRef=rhp_x&connectorId=connector-y&sourceProduct=claude-code');
  expect(nativeSessionPath({state:'available',sessionRef:'rhp_x'})).toBeNull();
});
test('Task shows unavailable without claiming an actual session, with separate output Report',async()=>{
  vi.mocked(authenticatedFetch).mockResolvedValue(new Response(JSON.stringify({result:[{id:'request',state:'passed',session:{state:'unavailable'},verdict:{reportId:'report'}}]})));
  render(<QueryClientProvider client={new QueryClient({defaultOptions:{queries:{retry:false}}})}><MemoryRouter><NativeReviewPanel taskId="task" status="completed"/></MemoryRouter></QueryClientProvider>);
  expect(await screen.findByText('Session unavailable.')).toBeInTheDocument();
  expect(screen.queryByText('View reported native session')).not.toBeInTheDocument();
  expect(screen.getByRole('link',{name:'Review evidence'})).toHaveAttribute('href','/reports/report');
});

test('accepted middle slice shows Todo and exact scope rather than claiming Task completion',async()=>{
  vi.mocked(authenticatedFetch).mockResolvedValue(new Response(JSON.stringify({result:[{id:'request',state:'passed',reviewScope:{kind:'subtask_slice',includesTaskCriteria:false},session:{state:'unavailable'},verdict:{reportId:'report',result:{status:'todo'}}}]})));
  render(<QueryClientProvider client={new QueryClient({defaultOptions:{queries:{retry:false}}})}><MemoryRouter><NativeReviewPanel taskId="task" status="todo"/></MemoryRouter></QueryClientProvider>);
  expect(await screen.findByText('Task status: todo.')).toBeInTheDocument();
  expect(screen.getByText(/Scope: subtask_slice/)).toBeInTheDocument();
  expect(screen.queryByText(/Task status: completed/)).not.toBeInTheDocument();
});
test('unstarted cancellation sends only bound digest and never claims or completes',async()=>{
  vi.mocked(authenticatedFetch).mockImplementation(async(_url,options)=>new Response(JSON.stringify({result:options?.method==='POST'?{state:'cancelled'}:[{id:'request',inputDigest:'a'.repeat(64),state:'pending',reviewScope:{kind:'task_final',includesTaskCriteria:true},session:{state:'not-started'}}]})));
  render(<QueryClientProvider client={new QueryClient({defaultOptions:{queries:{retry:false}}})}><MemoryRouter><NativeReviewPanel taskId="task" status="review"/></MemoryRouter></QueryClientProvider>);
  fireEvent.click(await screen.findByRole('button',{name:'Cancel unstarted review'}));
  await waitFor(()=>expect(vi.mocked(authenticatedFetch).mock.calls.some(([url,options])=>String(url).endsWith('/request/cancel') && options?.method==='POST' && options.body===JSON.stringify({inputDigest:'a'.repeat(64)}))).toBe(true));
});

test('latest decision uses timestamp across legacy and native records even when native verdict details are restricted',()=>{
  const legacy={id:'legacy',decision:'reject',createdAt:'2026-09-27T10:00:00.000Z',completedAt:'2026-09-27T10:01:00.000Z'};
  const native={id:'native',state:'passed',serviceId:'service',verifierPrincipalId:'verifier',createdAt:'2026-09-27T10:02:00.000Z',finishedAt:'2026-09-27T10:03:00.000Z',verdict:null,session:{state:'restricted'}};
  expect(latestTaskReviewDecision([legacy] as any,[native])).toBe('pass (native verification)');
  expect(latestTaskReviewDecision([{...legacy,completedAt:'2026-09-27T10:04:00.000Z'}] as any,[native])).toBe('reject');
  expect(latestTaskReviewDecision([],[])).toBe('None');
  expect(latestTaskReviewDecision([], [{...native,state:'pending'}])).toBe('None');
  expect(latestTaskReviewDecision([], [{...native,finishedAt:null}])).toBe('Unavailable; decision time missing');
});

test('redacted completed request shows state without leaking or inventing verdict details',async()=>{
  vi.mocked(authenticatedFetch).mockResolvedValue(new Response(JSON.stringify({result:[{id:'request',state:'passed',finishedAt:'2026-09-27T10:03:00.000Z',session:{state:'restricted'},verdict:null}]})));
  render(<QueryClientProvider client={new QueryClient({defaultOptions:{queries:{retry:false}}})}><MemoryRouter><NativeReviewPanel taskId="task" status="completed"/></MemoryRouter></QueryClientProvider>);
  expect(await screen.findByText('Evidence details restricted.')).toBeInTheDocument();
  expect(screen.getByText(/Verification passed/)).toBeInTheDocument();
  expect(screen.queryByRole('link',{name:'Review evidence'})).not.toBeInTheDocument();
});

test('ReviewEvidenceBreakdown separates current unresolved failures from current verification and resolved historical evidence', () => {
  const history = [
    {
      id: 'rev-2',
      decision: 'reject' as const,
      summary: 'Verifier rejected',
      triggeredBy: 'user' as const,
      createdAt: '2026-11-06T00:00:00.000Z',
      completedAt: '2026-11-06T00:01:00.000Z',
      findings: [
        { severity: 'error' as const, message: 'Linked review reports contain unresolved failing or error signals.' },
        { severity: 'info' as const, message: '1 historical report(s) with earlier failure signals remain preserved.' },
      ],
      evidence: {
        successCriteria: ['Tests pass'],
        reports: [
          {
            id: 'rep-current-fail',
            title: 'Current failing report',
            disposition: 'current_failure' as const,
            dispositionReason: 'Unresolved negative test or runtime signal in report',
          },
          {
            id: 'rep-current-pass',
            title: 'Current passing sub-report',
            disposition: 'current_pass' as const,
            dispositionReason: 'Current verification evidence with positive signal',
          },
          {
            id: 'rep-historical',
            title: 'Round 1 baseline failure report',
            disposition: 'resolved_historical' as const,
            dispositionReason: 'Superseded by newer verification report rep-current',
          },
        ],
        sessionRefs: [],
        testSignals: ['[Current passing sub-report] 12 passed'],
        resolvedTestSignals: ['[Round 1 baseline failure report] 1 failed in round 1'],
      },
    },
  ];

  render(
    <MemoryRouter>
      <ReviewEvidenceBreakdown reviewHistory={history} />
    </MemoryRouter>,
  );

  const unresolvedRegion = screen.getByRole('region', { name: 'Current unresolved failures' });
  const currentPassRegion = screen.getByRole('region', { name: 'Current verification evidence' });
  const resolvedRegion = screen.getByRole('region', { name: 'Resolved historical evidence' });

  expect(unresolvedRegion).toHaveTextContent('Linked review reports contain unresolved failing or error signals.');
  expect(unresolvedRegion).toHaveTextContent('Current failing report');
  expect(unresolvedRegion).not.toHaveTextContent('Round 1 baseline failure report');

  expect(currentPassRegion).toHaveTextContent('Current passing sub-report');
  expect(currentPassRegion).toHaveTextContent('[Current passing sub-report] 12 passed');

  expect(resolvedRegion).toHaveTextContent('Round 1 baseline failure report');
  expect(resolvedRegion).toHaveTextContent('[Round 1 baseline failure report] 1 failed in round 1');
});

// Review brief 3.3: the dashboard plane of the supersession link. It sends the
// same route and body as REST, MCP and the CLI, so one server check applies.
function failingAndPassingHistory() {
  return [{
    id: 'rev-3', decision: 'reject' as const, summary: 'Verifier rejected', triggeredBy: 'user' as const,
    createdAt: '2026-11-06T00:00:00.000Z', completedAt: '2026-11-06T00:01:00.000Z',
    findings: [{ severity: 'error' as const, message: 'Linked evidence contains an unresolved failing test/build signal.' }],
    evidence: {
      successCriteria: ['Tests pass'], sessionRefs: [], testSignals: ['lint passed'],
      reports: [
        { id: '11111111-1111-4111-8111-111111111111', title: 'Older run', disposition: 'current_failure' as const },
        { id: '22222222-2222-4222-8222-222222222222', title: 'Rework run', disposition: 'current_pass' as const },
      ],
    },
  }];
}

test('Mark superseded records the link on the Task Reference route with the older Report named in metadata', async () => {
  vi.mocked(authenticatedFetch).mockResolvedValue(new Response(JSON.stringify({ success: true, reference: { id: 'ref' } }), { status: 201 }));
  render(<MemoryRouter><ReviewEvidenceBreakdown reviewHistory={failingAndPassingHistory()} taskId="33333333-3333-4333-8333-333333333333" /></MemoryRouter>);
  expect(screen.getByLabelText('Superseded by')).toHaveValue('22222222-2222-4222-8222-222222222222');
  fireEvent.click(screen.getByRole('button', { name: 'Mark superseded' }));
  expect(await screen.findByRole('status')).toHaveTextContent('Supersession recorded');
  const [url, options] = vi.mocked(authenticatedFetch).mock.calls[0];
  expect(String(url)).toMatch(/\/tasks\/33333333-3333-4333-8333-333333333333\/references$/);
  expect(options?.method).toBe('POST');
  expect((options?.headers as Record<string, string>)['Idempotency-Key']).toBeTruthy();
  expect(JSON.parse(String(options?.body))).toEqual({
    kind: 'report', targetId: '22222222-2222-4222-8222-222222222222', label: expect.any(String),
    metadata: { supersedesReportId: '11111111-1111-4111-8111-111111111111' },
  });
});

test('a refused supersession link shows the server refusal and claims nothing', async () => {
  vi.mocked(authenticatedFetch).mockResolvedValue(new Response(JSON.stringify({ success: false, code: 'INVALID_SUPERSESSION_LINK', error: 'the superseding Report must have been created after the Report it supersedes' }), { status: 400 }));
  render(<MemoryRouter><ReviewEvidenceBreakdown reviewHistory={failingAndPassingHistory()} taskId="33333333-3333-4333-8333-333333333333" /></MemoryRouter>);
  fireEvent.click(screen.getByRole('button', { name: 'Mark superseded' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('created after');
  expect(screen.queryByRole('status')).not.toBeInTheDocument();
});

test('no Mark superseded control without a Task id or without a current passing Report', () => {
  const { unmount } = render(<MemoryRouter><ReviewEvidenceBreakdown reviewHistory={failingAndPassingHistory()} /></MemoryRouter>);
  expect(screen.queryByRole('button', { name: 'Mark superseded' })).not.toBeInTheDocument();
  unmount();
  const onlyFailing = failingAndPassingHistory();
  onlyFailing[0].evidence.reports = onlyFailing[0].evidence.reports.filter(report => report.disposition === 'current_failure');
  render(<MemoryRouter><ReviewEvidenceBreakdown reviewHistory={onlyFailing} taskId="33333333-3333-4333-8333-333333333333" /></MemoryRouter>);
  expect(screen.queryByRole('button', { name: 'Mark superseded' })).not.toBeInTheDocument();
});

// Owner ruling E762: the control is offered only to a viewer the server says holds the verify act.
test.each([
  [{ allowed: true }, 'task-1'],
  [{ allowed: false }, undefined],
  [undefined, undefined],
  [null, undefined],
])('supersessionLinkAccess %j offers the Mark superseded control for Task %s', (access, expected) => {
  expect(supersessionControlTaskId({ id: 'task-1', supersessionLinkAccess: access as any })).toBe(expected);
});

test('ReviewEvidenceBreakdown renders extracted Markdown signals cleanly and collapses long disclosures', () => {
  const manyReports = Array.from({ length: 6 }, (_, i) => ({
    id: `rep-pass-${i + 1}`,
    title: `Passing Report ${i + 1}`,
    disposition: 'current_pass' as const,
    dispositionReason: 'Current verification evidence with positive signal',
  }));
  const manySignals = [
    '- **Publish Gate & CLI**: `test-publish-gate.sh` PASS;',
    '2. **Frontend Vitest**: `NativeReviewPanel.test.tsx` PASS;',
    '- **Backend Jest**: 24/24 PASS;',
    '- **Gitea CI**: 8/8 PASS;',
  ];
  const history = [{
    id: 'rev-dense',
    decision: 'reject' as const,
    summary: 'Verifier rejected',
    triggeredBy: 'user' as const,
    createdAt: '2026-12-15T05:00:00.000Z',
    completedAt: '2026-12-15T05:01:00.000Z',
    findings: [{ severity: 'error' as const, message: 'Linked evidence contains an unresolved failing test/build signal.' }],
    evidence: {
      successCriteria: ['Tests pass'],
      sessionRefs: [],
      reports: [
        { id: 'rep-conflict', title: 'Handover snapshot', disposition: 'conflicting' as const, dispositionReason: 'Conflicting pass and failure signals for the same candidate.' },
        ...manyReports,
        { id: 'rep-hist-1', title: 'Archived baseline', disposition: 'resolved_historical' as const },
      ],
      testSignals: manySignals,
      resolvedTestSignals: ['- **Historical run**: `old.sh` resolved'],
    },
  }];

  render(<MemoryRouter><ReviewEvidenceBreakdown reviewHistory={history} /></MemoryRouter>);

  const unresolvedRegion = screen.getByRole('region', { name: 'Current unresolved failures' });
  const currentPassRegion = screen.getByRole('region', { name: 'Current verification evidence' });
  const resolvedRegion = screen.getByRole('region', { name: 'Resolved historical evidence' });

  expect(unresolvedRegion).toHaveTextContent('Handover snapshot');
  expect(unresolvedRegion).toHaveTextContent('conflicting');

  const reportsSummary = screen.getByText('Linked passing reports (6)');
  const signalsSummary = screen.getByText('Extracted verification signals (4)');
  const resolvedSummary = screen.getByText('Show resolved historical items (2)');

  expect(reportsSummary.closest('details')).not.toHaveAttribute('open');
  expect(signalsSummary.closest('details')).not.toHaveAttribute('open');
  expect(resolvedSummary.closest('details')).not.toHaveAttribute('open');

  // Markdown bold/code formatting renders as HTML rather than literal asterisks/backticks.
  const strongEl = currentPassRegion.querySelector('strong');
  const codeEl = currentPassRegion.querySelector('code');
  expect(strongEl).toHaveTextContent('Publish Gate & CLI');
  expect(codeEl).toHaveTextContent('test-publish-gate.sh');
  expect(currentPassRegion).not.toHaveTextContent('**Publish Gate & CLI**');
  expect(resolvedRegion).toHaveTextContent('Archived baseline');
});
