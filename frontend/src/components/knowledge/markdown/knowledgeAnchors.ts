/**
 * IN-NOTE ANCHORS (card d1063d31, knowledge views design v5 §4 and §6; review round 1, B2).
 *
 * A note's own ids live in the reader's `kn-` namespace: headings are
 * `kn-h-<slug>` (the slug keeps letters of any script, so "Wyłączenie" stays
 * "wyłaczenie"), footnotes are `kn-fn-<label, percent-encoded>`. The sanitiser
 * keeps an id only when it matches KNOWLEDGE_ANCHOR_ID, so a note can never
 * name an id outside that namespace and can never clobber the page's own ids.
 *
 * A link or an address names its target in one of two spellings: the id as
 * written (a footnote's `%C5%BA…`, a heading's `ł`), or the browser's
 * percent-encoded form of it (`location.hash` after the router pushed a
 * heading's id). The lookup tries the fragment as written, then decoded; a
 * malformed escape (`%E0%A4%A`) is simply not decoded, never thrown.
 *
 * The lookup compares ids as strings (getElementById, then a walk of the
 * root's own elements). No CSS selector is ever built from note text.
 */

/** The ids a note may carry: the `kn-` prefix, then letters and digits of any script, marks, and the characters percent-encoding leaves. */
export const KNOWLEDGE_ANCHOR_ID = /^kn-[\p{L}\p{M}\p{N}_.!~*'()%-]+$/u;

/** The ids a fragment (with or without its `#`) can name: as written, then decoded. Only `kn-` ids. */
export function anchorIdsOf(fragment: string): string[] {
  const raw = fragment.startsWith('#') ? fragment.slice(1) : fragment;
  const ids = [raw];
  try {
    const decoded = decodeURIComponent(raw);
    if (decoded !== raw) ids.push(decoded);
  } catch {
    // A malformed escape: the fragment can only name an id spelled exactly as written.
  }
  return ids.filter((id) => KNOWLEDGE_ANCHOR_ID.test(id));
}

/** The element inside `root` that a fragment names, or null. */
export function findAnchorTarget(root: Element | null | undefined, fragment: string): HTMLElement | null {
  if (!root) return null;
  for (const id of anchorIdsOf(fragment)) {
    const byId = root.ownerDocument.getElementById(id);
    if (byId && root.contains(byId)) return byId;
    // The same note can be open twice (the page and its side panel): find the copy inside this root.
    for (const element of root.querySelectorAll<HTMLElement>('[id]')) if (element.id === id) return element;
  }
  return null;
}
