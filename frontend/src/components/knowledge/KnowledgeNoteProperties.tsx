import { Fragment } from 'react';
import { formatDate, formatDateTime } from '../../utils/dateFormat';
import type { FrontMatterScalar, FrontMatterSplit, FrontMatterValue } from './markdown/knowledgeFrontMatter';
import './KnowledgeNoteProperties.css';

/** The labels of the properties the vault writes; any other key is shown by its own name. */
const PROPERTY_LABELS: ReadonlyMap<string, string> = new Map([
  ['title', 'Title'], ['date', 'Date'], ['updated', 'Updated'], ['type', 'Type'], ['tags', 'Tags'],
  ['visibility', 'Visibility'], ['authority', 'Authority'], ['confidence', 'Confidence'],
  ['captured-by', 'Captured by'], ['ai-first', 'AI-first'],
]);
export const PROPERTIES_UNREAD = 'This block could not be read as properties; it is shown as written.';
/** A block that could not be read is shown up to this many characters; the Raw view has the rest. */
export const PROPERTIES_RAW_SHOWN = 4096;
export const PROPERTIES_REST_IN_RAW = 'The rest of this block is in the Raw view.';

const DATE_ONLY = /^(\d{4})-(\d{2})-(\d{2})$/;

/** A date without a time, formatted from its own parts: no time zone can move it to another day. */
function dateOnlyText(text: string): string | null {
  const parts = DATE_ONLY.exec(text);
  if (!parts) return null;
  const [year, month, day] = [Number(parts[1]), Number(parts[2]), Number(parts[3])];
  const local = new Date(year, month - 1, day);
  if (local.getFullYear() !== year || local.getMonth() !== month - 1 || local.getDate() !== day) return null;
  return formatDate(local, text);
}

/**
 * One value as text: Yes/No for a boolean; a moment (a time with a zone) in the app's date format and a date
 * without a time from its parts, each keeping the raw value; a date-time without a zone as written.
 */
function PropertyScalar({ value }: { value: FrontMatterScalar }) {
  if (value.kind === 'boolean') return <>{value.value ? 'Yes' : 'No'}</>;
  if (value.kind === 'empty') return <span className="knowledge-properties-empty">Empty</span>;
  if (value.kind === 'date') {
    const shown = value.instant ? formatDateTime(value.text, value.text) : dateOnlyText(value.text);
    if (shown !== null) return <time dateTime={value.text} title={value.text} aria-label={shown !== value.text ? `${shown} (${value.text})` : undefined}>{shown}</time>;
  }
  return <>{value.text}</>;
}

function PropertyValue({ value }: { value: FrontMatterValue }) {
  if (value.kind !== 'list') return <PropertyScalar value={value} />;
  if (value.items.length === 0) return <span className="knowledge-properties-empty">Empty</span>;
  return (
    <ul className="knowledge-properties-chips">
      {value.items.map((item, index) => <li key={index} className="knowledge-properties-chip"><PropertyScalar value={item} /></li>)}
    </ul>
  );
}

/**
 * KV-8 (card 4efb6f86): a note's leading metadata block, shown beside the note (the full-page reader's "About this
 * note" and the side panel's facts). Every key and value is the source's DATA: rendered as React text only, never
 * as markup, a link or Markdown. A block outside the parser's subset is shown as written, in a <pre>, up to
 * PROPERTIES_RAW_SHOWN characters. Collapsed by default; the native summary toggles it from the keyboard.
 */
export function KnowledgeNoteProperties({ split, defaultOpen = false }: { split: FrontMatterSplit; defaultOpen?: boolean }) {
  if (split.status === 'none') return null;
  if (split.status === 'parsed' && split.properties.size === 0) return null;
  const cut = split.status === 'unparsed' && split.raw.length > PROPERTIES_RAW_SHOWN;
  return (
    <details className="knowledge-properties" open={defaultOpen}>
      <summary className="knowledge-properties-summary">Properties</summary>
      {split.status === 'unparsed' ? (
        <>
          <p className="knowledge-properties-note">{PROPERTIES_UNREAD}</p>
          <pre className="knowledge-properties-raw">{cut ? split.raw.slice(0, PROPERTIES_RAW_SHOWN) : split.raw}</pre>
          {cut && <p className="knowledge-properties-note">{PROPERTIES_REST_IN_RAW}</p>}
        </>
      ) : (
        <dl className="knowledge-properties-list">
          {[...split.properties].map(([key, value]) => (
            <Fragment key={key}>
              <dt>{PROPERTY_LABELS.get(key) ?? key}</dt>
              <dd><PropertyValue value={value} /></dd>
            </Fragment>
          ))}
        </dl>
      )}
    </details>
  );
}
