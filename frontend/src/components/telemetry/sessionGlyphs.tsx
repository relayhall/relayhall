/**
 * The session State and Product / Connector-type glyphs (Sessions table design,
 * card 3e6f46b8 + Reporting sources E1453): one icon per state or product, its
 * word in visually hidden text and in the native `title`. Clean MIT-safe inline
 * geometric SVGs only (no external or copyrighted third-party brand assets).
 */
import React from 'react';
import {
  Circle,
  CircleCheck,
  CircleDot,
  CirclePause,
  Plug,
  TriangleAlert,
  Workflow,
  type LucideIcon,
} from 'lucide-react';
import {
  MCP_ACTION_LOG_PRODUCT,
  SESSION_STATE_HINTS,
  SESSION_STATE_LABELS,
  statedEfforts,
  type TelemetrySessionState,
} from '../../utils/telemetryProjection';
import './sessionGlyphs.css';

type GlyphProps = { className?: string; size?: number };

/** Clean geometric orbit-spark mark for Antigravity. */
const AntigravityMark: React.FC<GlyphProps> = ({ className = 'glyph-antigravity', size = 16 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
    <ellipse cx="12" cy="12" rx="9" ry="4.5" transform="matrix(0.8829 -0.4695 0.4695 0.8829 -4.229 7.0383)" />
    <path d="M12 4.5L13.8 10.2L19.5 12L13.8 13.8L12 19.5L10.2 13.8L4.5 12L10.2 10.2Z" />
  </svg>
);

/** Clean geometric prompt-bars mark for Claude Code. */
const ClaudeCodeMark: React.FC<GlyphProps> = ({ className = 'glyph-claude-code', size = 16 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
    <rect x="3" y="4" width="18" height="16" rx="3" />
    <path d="M7.5 9.5L10.5 12L7.5 14.5" />
    <path d="M12.5 14.5H16.5" />
  </svg>
);

/** Clean geometric hexagonal-knot mark for Codex. */
const CodexMark: React.FC<GlyphProps> = ({ className = 'glyph-codex', size = 16 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
    <polygon points="12 3 20 7.5 20 16.5 12 21 4 16.5 4 7.5" />
    <path d="M9.5 9.5L7 12L9.5 14.5" />
    <path d="M14.5 9.5L17 12L14.5 14.5" />
  </svg>
);

/** Clean geometric split-ribbon brackets mark for VS Code. */
const VsCodeMark: React.FC<GlyphProps> = ({ className = 'glyph-vscode', size = 16 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
    <path d="M16.5 4L20 5.8V18.2L16.5 20L7.5 12L16.5 4Z" />
    <path d="M4 9L10.5 14.5" />
    <path d="M4 15L10.5 9.5" />
  </svg>
);

/** Clean geometric workflow-node mark for automation connectors (n8n, Kestra, Windmill, Ansible, Hermes). */
const AutomationMark: React.FC<GlyphProps> = ({ className = 'glyph-automation', size = 16 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
    <circle cx="6" cy="7" r="2.5" />
    <circle cx="18" cy="7" r="2.5" />
    <circle cx="12" cy="17" r="2.5" />
    <path d="M8.2 8.2L10.5 14.8" />
    <path d="M15.8 8.2L13.5 14.8" />
    <path d="M8.5 7H15.5" />
  </svg>
);

type IconComponent = React.FC<GlyphProps>;

const STATE_ICONS: Record<TelemetrySessionState, LucideIcon> = {
  active: CircleDot,
  idle: CirclePause,
  stale: TriangleAlert,
  finished: CircleCheck,
};

/** Every state, in the order the legend lists them. */
export const SESSION_STATES: readonly TelemetrySessionState[] = ['active', 'idle', 'stale', 'finished'];

/** The products the board knows by name; any other string is shown as itself. */
export const PRODUCT_GLYPHS: Readonly<Record<string, { icon: IconComponent; name: string }>> = {
  'claude-code': { icon: ClaudeCodeMark, name: 'Claude Code' },
  codex: { icon: CodexMark, name: 'Codex' },
  'openai-codex': { icon: CodexMark, name: 'Codex' },
  antigravity: { icon: AntigravityMark, name: 'Antigravity' },
  vscode: { icon: VsCodeMark, name: 'VS Code' },
  [MCP_ACTION_LOG_PRODUCT]: { icon: ({ className = 'glyph-mcp', size = 16 }) => <Plug size={size} className={className} aria-hidden="true" />, name: 'Board calls (MCP)' },
  n8n: { icon: AutomationMark, name: 'n8n' },
  ansible: { icon: AutomationMark, name: 'Ansible' },
  kestra: { icon: AutomationMark, name: 'Kestra' },
  windmill: { icon: AutomationMark, name: 'Windmill' },
  hermes: { icon: AutomationMark, name: 'Hermes' },
};

const knownProduct = (product: string) =>
  Object.prototype.hasOwnProperty.call(PRODUCT_GLYPHS, product) ? PRODUCT_GLYPHS[product] : null;

export function connectorTypeLabel(product: string): string {
  const known = knownProduct(product);
  if (known) return known.name;
  const lower = product.toLowerCase();
  if (lower.startsWith('n8n')) return 'n8n';
  if (lower.startsWith('ansible')) return 'Ansible';
  if (lower.startsWith('kestra')) return 'Kestra';
  if (lower.startsWith('windmill')) return 'Windmill';
  if (lower.startsWith('hermes')) return 'Hermes';
  return product;
}

/** Concise chip label for reporting channel badges/filter chips (E1492/E1493). */
export function channelChipLabel(product: string): string {
  if (product === MCP_ACTION_LOG_PRODUCT) return 'MCP calls';
  return connectorTypeLabel(product);
}

/**
 * The products whose model names carry the reasoning effort as a trailing
 * `-<effort>` (Antigravity: `gemini-4-hydrogen-high`). Verifier C1: the split
 * is made ONLY for these products, and never when the session stated its
 * efforts separately; every other name stays whole (`gpt-5-1-codex-max` is a
 * real model name, not "gpt-5-1-codex" at effort max).
 */
export const EFFORT_SUFFIX_PRODUCTS: ReadonlySet<string> = new Set(['antigravity']);

export function splitsEffortSuffix(product: string, statedEffortValues: unknown): boolean {
  return EFFORT_SUFFIX_PRODUCTS.has(product.trim().toLowerCase()) && statedEfforts(statedEffortValues).length === 0;
}

const stateText = (state: TelemetrySessionState) => `${SESSION_STATE_LABELS[state]} — ${SESSION_STATE_HINTS[state]}`;

export const StateIcon: React.FC<{
  state: TelemetrySessionState;
  focused?: boolean;
  elsewhereTitle?: string;
}> = ({ state, focused = true, elsewhereTitle }) => {
  if (state === 'active' && !focused) {
    const label = elsewhereTitle ?? 'Active elsewhere — working on another Task';
    return (
      <span className="session-glyph session-glyph--elsewhere" title={label}>
        <Circle size={16} aria-hidden="true" />
        <span className="telemetry-session-elsewhere-label" aria-hidden="true">Active elsewhere</span>
        <span className="sr-only">{label}</span>
      </span>
    );
  }
  const Icon = STATE_ICONS[state];
  return (
    <span className={`session-glyph session-glyph--${state}`} title={stateText(state)}>
      <Icon size={16} aria-hidden="true" />
      <span className="sr-only">{stateText(state)}</span>
    </span>
  );
};

export const ProductIcon: React.FC<{ product: string }> = ({ product }) => {
  const known = knownProduct(product);
  if (!known) {
    return <span className="session-glyph-product-text" title={product}>{product}</span>;
  }
  const Icon = known.icon;
  return (
    <span className="session-glyph session-glyph--product" title={known.name}>
      <Icon size={16} aria-hidden="true" />
      <span className="sr-only">{known.name}</span>
    </span>
  );
};

/** Connector-type mark for compact Reporting sources tiles (always renders an icon). */
export const ConnectorIcon: React.FC<{ product: string; size?: number; decorative?: boolean }> = ({
  product,
  size = 16,
  decorative = false,
}) => {
  const known = knownProduct(product);
  const label = connectorTypeLabel(product);
  const Icon = known?.icon ?? (({ className = 'glyph-workflow', size: s = size }: GlyphProps) => (
    <Workflow size={s} className={className} aria-hidden="true" />
  ));
  return (
    <span className="session-glyph session-glyph--product" title={decorative ? undefined : label}>
      <Icon size={size} aria-hidden="true" />
      {!decorative && <span className="sr-only">{label}</span>}
    </span>
  );
};

/**
 * What each icon means, visible on the page (Verifier C3: a `title` is
 * mouse-only and the phone label is phone-only, so a touch reader on a tablet
 * or a touch laptop reads the legend). Lists every state, and the products
 * present on the page.
 */
export const SessionGlyphLegend: React.FC<{ products: readonly string[]; id?: string }> = ({ products, id }) => {
  const shown = [...new Set(products)].filter((product) => knownProduct(product) !== null);
  return (
    <div className="session-glyph-legend" id={id}>
      <span className="session-glyph-legend-title">Key</span>
      <ul className="session-glyph-legend-list" aria-label="Session states">
        {SESSION_STATES.map((state) => {
          const Icon = STATE_ICONS[state];
          return (
            <li key={state} className="session-glyph-legend-item">
              <span className={`session-glyph session-glyph--${state}`}><Icon size={16} aria-hidden="true" /></span>
              {SESSION_STATE_LABELS[state]}
            </li>
          );
        })}
      </ul>
      {shown.length > 0 && (
        <ul className="session-glyph-legend-list" aria-label="Products">
          {shown.map((product) => {
            const { icon: Icon, name } = PRODUCT_GLYPHS[product];
            return (
              <li key={product} className="session-glyph-legend-item">
                <span className="session-glyph session-glyph--product"><Icon size={16} aria-hidden="true" /></span>
                {name}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
};
