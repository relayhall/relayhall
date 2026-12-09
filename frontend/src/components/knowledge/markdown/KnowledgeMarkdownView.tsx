import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent } from 'react';
import { useTheme } from '../../../contexts/ThemeContext';
import {
  needsHighlighter, renderKnowledgeMarkdown, type KnowledgeHeading, type KnowledgeHighlighter, type KnowledgeWikilinks,
} from './knowledgeMarkdown';
import { diagramThemeFor, sharedDiagramFrame } from './diagramFrameClient';
import { findAnchorTarget } from './knowledgeAnchors';
import './KnowledgeMarkdown.css';

export interface KnowledgeMarkdownViewProps {
  text: string;
  /** Called with the note's headings whenever the rendered note changes (the table of contents). */
  onHeadings?: (headings: KnowledgeHeading[]) => void;
  /** Mermaid diagrams are drawn through the isolated frame unless this is false (then they stay code). */
  drawDiagrams?: boolean;
  /**
   * An in-note anchor (a footnote, a `#heading` link) was followed. The
   * dashboard's document carries `<base href="/dashboard/">`, so a bare `#id`
   * link would leave the page; the view handles EVERY in-note `#` link
   * instead. It is called with the target's id, found inside this note
   * (knowledgeAnchors.ts: as written or percent-decoded, never through a
   * selector built from note text). Default: scroll the target into view.
   */
  onAnchor?: (id: string) => void;
  /** Shift the note's headings down this many levels (the side panel: 2, below its own h2). */
  headingOffset?: number;
  /**
   * Link browsing (S2): the targets the note's `links` pages released, by the
   * wikilink body exactly as released. Without it wikilinks stay as written.
   */
  wikilinks?: KnowledgeWikilinks;
  /** A rewritten wikilink was followed: its reader href (the host navigates; one history entry per hop). */
  onNoteLink?: (href: string) => void;
  /** A grey (not released) wikilink was selected: the host may read the next links page. */
  onUnresolvedLink?: () => void;
  /** A `sha256:<hex>` document link button was selected: the host resolves it via POST /documents/resolve. */
  onResolveDocument?: (sha256: string) => void;
}

/**
 * A NOTE, RENDERED (card d1063d31, design v5 §6, slice S3).
 *
 * The markup comes from the one shared renderer (knowledgeMarkdown.ts), whose
 * last pass is the sanitiser. This component adds nothing to that markup: once
 * it is in the DOM, a Mermaid placeholder whose diagram the isolated frame drew
 * gets an `<img>` built with the DOM API from a sanitised `data:` source
 * (diagramFrameClient.ts); every other placeholder keeps its code.
 *
 * highlight.js is loaded only when the note has a fenced block in a named
 * language; Mermaid only when it has a diagram (inside the frame, never here).
 */
export default function KnowledgeMarkdownView({
  text, onHeadings, drawDiagrams = true, onAnchor, headingOffset = 0, wikilinks, onNoteLink, onUnresolvedLink, onResolveDocument,
}: KnowledgeMarkdownViewProps) {
  const [highlighter, setHighlighter] = useState<KnowledgeHighlighter | null>(null);
  const wantsHighlighter = useMemo(() => needsHighlighter(text), [text]);
  const { resolvedTheme } = useTheme();
  const hostRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!wantsHighlighter || highlighter) return;
    let live = true;
    void import('./knowledgeHighlight').then((module) => { if (live) setHighlighter(module.knowledgeHighlighter); }).catch(() => undefined);
    return () => { live = false; };
  }, [wantsHighlighter, highlighter]);

  const rendered = useMemo(
    () => renderKnowledgeMarkdown(text, highlighter, { headingOffset, ...(wikilinks ? { wikilinks } : {}) }),
    [text, highlighter, headingOffset, wikilinks],
  );

  useEffect(() => { onHeadings?.(rendered.headings); }, [rendered, onHeadings]);

  useEffect(() => {
    const host = hostRef.current;
    if (!host || !drawDiagrams || rendered.diagrams.length === 0) return;
    let live = true;
    const theme = diagramThemeFor(resolvedTheme);
    const frame = sharedDiagramFrame();
    host.querySelectorAll<HTMLElement>('[data-kn-diagram]').forEach((placeholder) => {
      const index = Number(placeholder.dataset.knDiagram);
      const source = rendered.diagrams[index];
      if (source === undefined) return;
      placeholder.setAttribute('aria-busy', 'true');
      void frame.render(source, theme).then((src) => {
        if (!live || !placeholder.isConnected) return;
        placeholder.removeAttribute('aria-busy');
        if (src === null) {
          placeholder.classList.add('kn-diagram--code');
          const note = document.createElement('p');
          note.className = 'kn-diagram-note';
          note.textContent = 'Diagram shown as code: it could not be drawn here.';
          placeholder.appendChild(note);
          return;
        }
        const image = document.createElement('img');
        image.className = 'kn-diagram-image';
        image.alt = `Diagram ${index + 1}. Its source follows as code.`;
        image.src = src;
        const code = placeholder.querySelector('pre');
        const details = document.createElement('details');
        details.className = 'kn-diagram-source';
        const summary = document.createElement('summary');
        summary.textContent = 'Diagram source';
        details.appendChild(summary);
        if (code) details.appendChild(code);
        placeholder.replaceChildren(image, details);
      });
    });
    return () => { live = false; };
  }, [rendered, drawDiagrams, resolvedTheme]);

  const followAnchor = useCallback((event: MouseEvent<HTMLDivElement>) => {
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const docBtn = (event.target as Element).closest?.('button[data-kn-doc-sha]');
    if (docBtn && hostRef.current?.contains(docBtn)) {
      event.preventDefault();
      const sha = docBtn.getAttribute('data-kn-doc-sha') ?? '';
      if (/^[0-9a-f]{64}$/.test(sha)) onResolveDocument?.(sha);
      return;
    }
    const grey = (event.target as Element).closest?.('.kn-wikilink-unavailable');
    if (grey && hostRef.current?.contains(grey)) { onUnresolvedLink?.(); return; }
    const link = (event.target as Element).closest?.('a');
    const href = link?.getAttribute('href') ?? '';
    if (link && onNoteLink && link.hasAttribute('data-kn-link') && hostRef.current?.contains(link)) {
      // A rewritten wikilink (S2): the reader follows it in the app, so back and forward walk the hops.
      event.preventDefault();
      onNoteLink(href);
      return;
    }
    if (!link || !hostRef.current?.contains(link) || !href.startsWith('#')) return;
    // Under <base href> a bare `#…` link would leave the reader: an in-note link never navigates by itself.
    event.preventDefault();
    const target = findAnchorTarget(hostRef.current, href);
    if (!target) return;
    if (onAnchor) onAnchor(target.id);
    else target.scrollIntoView?.({ block: 'start' });
  }, [onAnchor, onNoteLink, onUnresolvedLink, onResolveDocument]);

  // The click handler only steers in-note `#…` links (see onAnchor); the markup itself is the sanitiser's.
  return <div ref={hostRef} className="kn-md" onClick={followAnchor} dangerouslySetInnerHTML={{ __html: rendered.html }} />;
}
