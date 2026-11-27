/**
 * THE DIAGRAM FRAME PROTOCOL (card d1063d31, knowledge views design v5 §6.1).
 *
 * Mermaid lays diagrams out by measuring live DOM, so it writes its SVG into a
 * document before any sanitiser of ours can run, and it cannot run in a Web
 * Worker. It therefore runs in an ISOLATED FRAME: a static page
 * (`diagram-frame.html`) inside `<iframe sandbox="allow-scripts">` with no
 * `allow-same-origin`, so the frame has an opaque origin and a Mermaid flaw
 * that executes script there cannot read the dashboard's JS-readable auth
 * token. The frame receives diagram text by `postMessage` and returns an SVG
 * string; the dashboard checks the message source and shape, then applies its
 * own pre-check and output pass (diagramFrameClient.ts).
 *
 * This module is shared by both sides and imports nothing heavy: the dashboard
 * never loads Mermaid, only the frame does.
 */

/** Pre-check (design §6.1 control 3): longer diagrams are shown as code. */
export const DIAGRAM_MAX_CHARS = 20000;
/** Pre-check (design §6.1 control 3): a note with more diagrams shows the rest as code. */
export const DIAGRAM_MAX_PER_NOTE = 10;
/** The largest SVG answer the dashboard accepts from the frame. */
export const DIAGRAM_MAX_SVG_CHARS = 2 * 1024 * 1024;

export const FRAME_READY = 'kn-diagram-ready';
export const FRAME_RENDER = 'kn-diagram-render';
export const FRAME_RESULT = 'kn-diagram-result';

export type DiagramTheme = 'default' | 'dark';

export interface FrameRenderRequest {
  type: typeof FRAME_RENDER;
  id: number;
  text: string;
  theme: DiagramTheme;
}

export type FrameResult =
  | { type: typeof FRAME_RESULT; id: number; ok: true; svg: string }
  | { type: typeof FRAME_RESULT; id: number; ok: false };

/**
 * The keys a `%%{init: …}%%` directive may never change (design §6.1 control 2).
 * Mermaid ignores a directive's value for every key listed in `secure`.
 */
export const MERMAID_SECURE_KEYS: readonly string[] = [
  'securityLevel', 'startOnLoad', 'maxTextSize', 'maxEdges', 'htmlLabels', 'flowchart',
  'dompurifyConfig', 'themeCSS', 'fontFamily', 'theme', 'themeVariables',
];

/**
 * The one Mermaid configuration (design §6.1 control 2). `strict` encodes
 * labels and disables click callbacks; HTML labels are off everywhere, so no
 * `foreignObject` is drawn; the size caps are Mermaid's own second line behind
 * the dashboard's pre-check.
 */
export function mermaidConfig(theme: DiagramTheme) {
  return {
    securityLevel: 'strict' as const,
    startOnLoad: false,
    htmlLabels: false,
    flowchart: { htmlLabels: false },
    maxTextSize: DIAGRAM_MAX_CHARS,
    maxEdges: 500,
    theme,
    secure: [...MERMAID_SECURE_KEYS],
  };
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * FRAME SIDE. A render request is accepted only from the window that framed
 * this page, posted from the dashboard's own origin (the frame's URL origin;
 * its document origin is opaque), and only in the exact request shape.
 */
export function frameRequestOf(
  event: Pick<MessageEvent, 'data' | 'origin' | 'source'>,
  expected: { parent: unknown; origin: string },
): FrameRenderRequest | null {
  if (event.source !== expected.parent || event.origin !== expected.origin) return null;
  const data = event.data;
  if (!isRecord(data) || data.type !== FRAME_RENDER) return null;
  if (!Number.isSafeInteger(data.id) || typeof data.text !== 'string') return null;
  if (data.text.length === 0 || data.text.length > DIAGRAM_MAX_CHARS) return null;
  if (data.theme !== 'default' && data.theme !== 'dark') return null;
  return { type: FRAME_RENDER, id: data.id as number, text: data.text, theme: data.theme };
}

/**
 * DASHBOARD SIDE. An answer is accepted only from the frame's own window, from
 * an opaque origin (the sandbox without `allow-same-origin` serialises as the
 * string "null"), and only in the exact result shape.
 */
export function frameMessageOf(
  event: Pick<MessageEvent, 'data' | 'origin' | 'source'>,
  frameWindow: unknown,
): FrameResult | { type: typeof FRAME_READY } | null {
  if (!frameWindow || event.source !== frameWindow || event.origin !== 'null') return null;
  const data = event.data;
  if (!isRecord(data)) return null;
  if (data.type === FRAME_READY) return { type: FRAME_READY };
  if (data.type !== FRAME_RESULT || !Number.isSafeInteger(data.id)) return null;
  if (data.ok === true) {
    if (typeof data.svg !== 'string' || data.svg.length === 0 || data.svg.length > DIAGRAM_MAX_SVG_CHARS) return null;
    return { type: FRAME_RESULT, id: data.id as number, ok: true, svg: data.svg };
  }
  if (data.ok === false) return { type: FRAME_RESULT, id: data.id as number, ok: false };
  return null;
}
