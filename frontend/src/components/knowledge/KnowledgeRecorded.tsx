import { useState } from 'react';
import { Button } from '../Button';
import {
  audienceText, dayLabel, loadRecordedFigures, queriesTotal, RECORDED_WINDOW_TEXT, refusedText, shareText, type RecordedFigures,
} from './knowledgeStatistics';
import { ScrollTable } from '../ui/ScrollTable';

type State =
  | { kind: 'idle' }
  | { kind: 'loading' }
  | { kind: 'unavailable' }
  | { kind: 'failed' }
  | { kind: 'shown'; figures: RecordedFigures };

/**
 * THE STATUS PANEL'S RECORDED FIGURES (card 1fd5de08, F14 line 3, slice F14-3c;
 * design ratified as E497, sections 3.1 and 3.4).
 *
 * The core's own record of the last seven UTC days: queries per day, and how
 * often each source answered (the share reached, with a refusal of the caller
 * counted on its own and never as a failure). The figures are asked for only
 * when the viewer opens them, so the rest of the panel still makes no request
 * of its own. Whose searches they count is the core's decision, shown as it
 * answered: every caller's for an administrator, otherwise the viewer's own
 * with its own Connectors' and Agents'.
 */
export function KnowledgeRecorded() {
  const [state, setState] = useState<State>({ kind: 'idle' });
  const load = async () => {
    setState({ kind: 'loading' });
    const result = await loadRecordedFigures();
    if (result.ok) setState({ kind: 'shown', figures: result.figures });
    else setState({ kind: result.reason });
  };
  return <section className="knowledge-recorded" aria-labelledby="knowledge-recorded-heading">
    <h3 id="knowledge-recorded-heading">Last 7 days, as recorded by the core</h3>
    {state.kind === 'idle' && <>
      <p className="knowledge-recorded-intro">The core keeps its own record of every knowledge search and read. Open it to see the
        queries per day and how often each source answered: an administrator sees every caller&apos;s, everyone else their own and their own Connectors&apos; and Agents&apos;.</p>
      <Button variant="secondary" size="compact" onClick={() => { void load(); }}>Show recorded figures</Button>
    </>}
    {state.kind === 'loading' && <p className="knowledge-recorded-intro" role="status">Loading the recorded figures…</p>}
    {state.kind === 'unavailable' && <p className="knowledge-recorded-intro">The recorded figures are not available to you.</p>}
    {state.kind === 'failed' && <div role="alert" className="knowledge-recorded-error">
      <p>The recorded figures could not be loaded.</p>
      <Button variant="secondary" size="compact" onClick={() => { void load(); }}>Retry</Button>
    </div>}
    {state.kind === 'shown' && <RecordedView figures={state.figures} />}
  </section>;
}

function RecordedView({ figures }: { figures: RecordedFigures }) {
  return <>
    <p className="knowledge-recorded-intro">{audienceText(figures.audience)} {figures.recordedBy} {RECORDED_WINDOW_TEXT}</p>
    <ScrollTable caption="Queries per day">
    <table className="knowledge-recorded-days">
      <caption>Queries per day: {queriesTotal(figures)} in {figures.windowDays} days</caption>
      <thead><tr><th scope="col">Day</th><th scope="col">Queries</th></tr></thead>
      <tbody>{figures.days.map((day) => <tr key={day.date}><th scope="row">{dayLabel(day.date)}</th><td>{day.queries}</td></tr>)}</tbody>
    </table>
    </ScrollTable>
    {figures.sources.length
      ? <ul className="knowledge-recorded-sources" aria-label="Share reached per source">
        {figures.sources.map((row) => {
          const refused = refusedText(row);
          return <li className="knowledge-recorded-source" key={row.sourceId}>
            <h4>{row.name}</h4>
            <p>{shareText(row)}</p>
            {refused && <p className="knowledge-recorded-note">{refused}</p>}
          </li>;
        })}
      </ul>
      : <p className="knowledge-recorded-intro">There are no sources to show.</p>}
  </>;
}
