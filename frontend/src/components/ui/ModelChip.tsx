/**
 * A model name as a bubble (Sessions table design, card 3e6f46b8).
 *
 * The chip ellipsizes at its own maximum width; the full name stays in the
 * text node (a screen reader reads it in full) and in the `title`.
 *
 * `splitEffort` cuts a trailing `-<effort>` (an effort on the closed list) off
 * the name and shows it as a second segment: `gemini-4-hydrogen │ high`, read
 * as "gemini-4-hydrogen, effort high". The CALLER decides when that is right
 * (Verifier C1: only for a product known to suffix, never when the effort was
 * stated separately); by default a name is never split.
 */
import React from 'react';
import { REASONING_EFFORTS, type ReasoningEffort } from '../../utils/telemetryProjection';
import './ModelChip.css';

export function splitModelEffort(name: string): { base: string; effort: ReasoningEffort | null } {
  const trimmed = name.trim();
  const cut = trimmed.lastIndexOf('-');
  if (cut <= 0) return { base: trimmed || name, effort: null };
  const base = trimmed.slice(0, cut).trim();
  const suffix = trimmed.slice(cut + 1).toLowerCase();
  if (!base || !/[a-z0-9]/i.test(base) || /[-_.\s]$/.test(base)) {
    return { base: trimmed || name, effort: null };
  }
  const effort = (REASONING_EFFORTS as readonly string[]).includes(suffix) ? (suffix as ReasoningEffort) : null;
  return effort ? { base, effort } : { base: trimmed || name, effort: null };
}

export const ModelChip: React.FC<{ name: string; splitEffort?: boolean }> = ({ name, splitEffort = false }) => {
  const { base, effort } = splitEffort ? splitModelEffort(name) : { base: name, effort: null };
  return (
    <span className="model-chip" title={name}>
      <span className="model-chip-name">{base}</span>
      {effort && (
        <>
          <span className="sr-only">, effort </span>
          <span className="model-chip-effort">{effort}</span>
        </>
      )}
    </span>
  );
};

/** The quiet marker an `mcp` row shows instead of a model: it is not a model. */
export const BoardCallsMarker: React.FC = () => <span className="model-chip-marker">board calls only</span>;
