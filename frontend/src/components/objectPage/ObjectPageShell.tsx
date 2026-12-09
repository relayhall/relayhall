import { useEffect, useRef, type ReactNode } from 'react';
import { Link, NavLink } from 'react-router-dom';
import { ChevronLeft } from 'lucide-react';
import { Button } from '../Button';
import { ContextPreview, ContextPreviewPanel } from '../BriefContextPreview';
import type { ContextKind } from '../../utils/contextPreview';
import './ObjectPageShell.css';

/**
 * THE SHARED OBJECT PAGE SHELL (design SK-S1, section 5.1).
 *
 * One frame for every object that opens as a full page with its own link
 * (Project, Skill): a header with the back link, the object's `h1`, its badges
 * and actions; the routed section navigation on the left; and the content
 * region of the section the address names. The heading takes focus and the
 * document title is re-set on every section change, so a keyboard or
 * screen-reader user starts from the top of each section.
 *
 * Every element carries a neutral `object-page-*` class. An object whose own
 * classes are pinned by its stylesheet and tests passes `classPrefix`, and its
 * `<prefix>-*` classes are kept beside the neutral ones (the Project page keeps
 * `project-detail-*`).
 *
 * The header guard lives in ObjectPageShell.css: the actions row wraps, its
 * items keep their own width, and button labels never break (deviation D-1).
 */

export interface ObjectPageSection<K extends string = string> {
  key: K;
  /** The child path under the object's link; '' is the index section. */
  path: string;
  /** The section's name: the content region's label and the document title. */
  label: string;
  icon?: ReactNode;
  /** The navigation entry's text when it says more than the label (a count). */
  navLabel?: string;
}

export interface ObjectPageHeader {
  backTo: string;
  backLabel: string;
  title: string;
  badges?: ReactNode;
  actions?: ReactNode;
}

export interface ObjectPageShellProps<K extends string> {
  /** The object's name ("Project"): it labels the header and the section navigation. */
  noun: string;
  /** The object's own class prefix, kept beside the neutral classes. */
  classPrefix?: string;
  header: ObjectPageHeader;
  sections: readonly ObjectPageSection<K>[];
  pathFor: (key: K) => string;
  activeSection: K;
  /** A page below a section is open; leaving it re-focuses and re-titles the object page. */
  childPage?: boolean;
  /** The section whose child pages keep its navigation entry current (no exact match). */
  childPageSection?: K;
  /** The document title for the open section's label. */
  titleFor: (sectionLabel: string) => string;
  /** Wraps the page in a context preview and draws its panel under the header. */
  contextPreview?: { kind: ContextKind; id: string; name?: string };
  /** Drawn between the header and the sections (banners, conflict notices). */
  notices?: ReactNode;
  /** Drawn after the page, inside the context preview (dialogs, toasts). */
  overlays?: ReactNode;
  /** The content region's sr-only `h2`; false when the section draws its own heading. */
  sectionHeading?: boolean;
  children?: ReactNode;
}

const classNames = (...names: Array<string | false | null | undefined>) => names.filter(Boolean).join(' ');

/** The neutral class of one part, with the object's own class beside it. */
const partClass = (classPrefix: string | undefined, part: string) =>
  classNames(classPrefix && `${classPrefix}-${part}`, `object-page-${part}`);

/** The header's actions row: the element the header guard styles. */
export function ObjectPageActions({ className, children }: { className?: string; children?: ReactNode }) {
  return <div className={classNames(className, 'object-page-actions')}>{children}</div>;
}

export function ObjectPageShell<K extends string>({
  noun,
  classPrefix,
  header,
  sections,
  pathFor,
  activeSection,
  childPage = false,
  childPageSection,
  titleFor,
  contextPreview,
  notices,
  overlays,
  sectionHeading = true,
  children,
}: ObjectPageShellProps<K>) {
  const headingRef = useRef<HTMLHeadingElement>(null);
  const idBase = classPrefix ?? 'object-page';
  const sectionLabel = sections.find(item => item.key === activeSection)?.label ?? sections[0]?.label ?? noun;
  const documentTitle = titleFor(sectionLabel);

  // Focus moves to the page heading whenever the section changes, and on
  // leaving a page below a section (which moves focus to its own heading).
  useEffect(() => {
    headingRef.current?.focus();
  }, [activeSection, childPage]);

  // Re-set on leaving a page below a section, whose own title names it.
  useEffect(() => {
    if (typeof document !== 'undefined') document.title = documentTitle;
  }, [documentTitle, childPage]);

  const page = (
    <>
      <div className={classNames(classPrefix && `${classPrefix}-page`, 'object-page')}>
        <header
          className={classNames(classPrefix && `${classPrefix}-header`, classPrefix && `${classPrefix}-page-header`, 'object-page-header')}
          aria-label={`${noun} identity and actions`}
        >
          <div className={partClass(classPrefix, 'title')}>
            <Link className={partClass(classPrefix, 'back')} to={header.backTo}>
              <ChevronLeft size={16} aria-hidden="true" /> {header.backLabel}
            </Link>
            <h1 id={`${idBase}-title`} className={partClass(classPrefix, 'heading')} ref={headingRef} tabIndex={-1}>{header.title}</h1>
            {header.badges}
          </div>
          {header.actions !== undefined && (
            <ObjectPageActions className={classPrefix && `${classPrefix}-actions`}>{header.actions}</ObjectPageActions>
          )}
        </header>

        {contextPreview && <ContextPreviewPanel />}

        {notices}

        {/* With no sections there is no navigation column: the content takes the
            whole width instead of the nav's 180-220px track (triage row 8b). */}
        <div className={classNames(partClass(classPrefix, 'layout'), sections.length === 0 && 'object-page-layout--single')}>
          {sections.length > 0 && (
            // Every section has its own address under the object's link, so Back returns here.
            <nav className={partClass(classPrefix, 'nav')} aria-label={`${noun} sections`}>
              <ul className={partClass(classPrefix, 'nav-list')}>
                {sections.map(item => (
                  <li key={item.key}>
                    <NavLink
                      to={pathFor(item.key)}
                      end={item.key !== childPageSection}
                      className={({ isActive }) => classNames(
                        classPrefix && `${classPrefix}-nav-link`,
                        classPrefix && isActive && `${classPrefix}-nav-link--active`,
                        'object-page-nav-link',
                        isActive && 'object-page-nav-link--active',
                      )}
                    >
                      {item.icon}
                      <span>{item.navLabel ?? item.label}</span>
                    </NavLink>
                  </li>
                ))}
              </ul>
            </nav>
          )}

          <div id={`${idBase}-content`} className={partClass(classPrefix, 'content')} role="region" aria-label={sectionLabel}>
            {sectionHeading && <h2 className="sr-only">{sectionLabel}</h2>}
            {children}
          </div>
        </div>
      </div>
      {overlays}
    </>
  );

  return contextPreview
    ? <ContextPreview kind={contextPreview.kind} elementId={contextPreview.id} elementName={contextPreview.name}>{page}</ContextPreview>
    : page;
}

export interface ObjectPageStateProps {
  kind: 'not-found' | 'error';
  /** The object's name ("Project"). */
  noun: string;
  backTo: string;
  backLabel: string;
  /** The error's text; not-found always says the same thing. */
  message?: string;
  onRetry?: () => void;
  classPrefix?: string;
}

/**
 * The page drawn instead of an object that is concealed (not found) or could
 * not be loaded (error, with Retry). Its heading takes focus; a not-found page
 * is titled "<Noun> not found".
 */
export function ObjectPageState({ kind, noun, backTo, backLabel, message, onRetry, classPrefix }: ObjectPageStateProps) {
  const headingRef = useRef<HTMLHeadingElement>(null);
  const notFound = kind === 'not-found';
  const headingId = `${classPrefix ?? 'object-page'}-state-heading`;

  useEffect(() => {
    headingRef.current?.focus();
    if (notFound) document.title = `${noun} not found`;
  }, [notFound, noun]);

  return (
    <section className={partClass(classPrefix, 'state')} aria-labelledby={headingId}>
      <h1 id={headingId} ref={headingRef} tabIndex={-1}>
        {notFound ? `${noun} not found` : `${noun} could not be loaded`}
      </h1>
      <p role="alert">{notFound ? `The requested ${noun.toLowerCase()} does not exist.` : (message ?? `The ${noun.toLowerCase()} could not be loaded.`)}</p>
      {!notFound && onRetry && <Button variant="secondary" size="compact" onClick={onRetry}>Retry</Button>}
      <Link to={backTo}>{backLabel}</Link>
    </section>
  );
}
