import React from 'react';
import type { StepWhereInfo } from '../../types/connectionSteps';
import './connections.css';

/**
 * One numbered block of the last step, with its "where" strip (card 008d6ef1,
 * slice A; design "Connect your agent, last step" section 2).
 *
 * Every block says three things before anything else: which machine it runs
 * on, in what (a terminal, the agent's chat, this page, a secret store), and
 * what it changes. One block of a pane is marked "Start here". The copy comes
 * from `types/connectionSteps`; this component only places it.
 *
 * A block is a labelled GROUP, not a heading or a landmark: the same panes
 * render in the wizard and on My connections, under different heading levels,
 * so a heading here would break the heading order on one of them, and a
 * landmark per block would repeat names across a page.
 */
export const StepWhere: React.FC<{ where: StepWhereInfo }> = ({ where }) => (
  <dl className="conn-where" data-testid="step-where">
    <div className="conn-where-item"><dt className="conn-where-label">Runs on</dt><dd className="conn-where-value">{where.runsOn}</dd></div>
    <div className="conn-where-item"><dt className="conn-where-label">In</dt><dd className="conn-where-value">{where.in}</dd></div>
    <div className="conn-where-item"><dt className="conn-where-label">Changes</dt><dd className="conn-where-value">{where.changes}</dd></div>
  </dl>
);

export interface SetupStepProps {
  /** The block's number in its pane, from 1. */
  number: number;
  title: string;
  where: StepWhereInfo;
  /** Exactly one block of a pane says where to begin. */
  startHere?: boolean;
  children?: React.ReactNode;
}

export const SetupStep: React.FC<SetupStepProps> = ({ number, title, where, startHere = false, children }) => {
  const titleId = React.useId();
  return (
    <div className="conn-setup-step" role="group" aria-labelledby={titleId} data-testid="setup-step" data-step={number}>
      <div className="conn-setup-step-head">
        <span className="conn-setup-step-number" aria-hidden="true">{number}</span>
        <p id={titleId} className="conn-setup-step-title">
          <span className="sr-only">Step {number}: </span>{title}
        </p>
        {startHere && <span className="conn-start-here">Start here</span>}
      </div>
      <StepWhere where={where} />
      {children}
    </div>
  );
};
