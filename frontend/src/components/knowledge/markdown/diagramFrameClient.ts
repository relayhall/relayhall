/**
 * THE DASHBOARD SIDE OF THE DIAGRAM FRAME (card d1063d31, design v5 §6.1).
 *
 * One hidden frame per page, created on first use (a note with a diagram):
 *
 *   <iframe sandbox="allow-scripts" src="<base>diagram-frame.html">
 *
 * `allow-scripts` and NOTHING ELSE: without `allow-same-origin` the frame's
 * document has an opaque origin, so script running in it (Mermaid, or a
 * Mermaid flaw) cannot read this page's storage, cookies or DOM. The frame
 * page is served with its own stricter CSP (nginx.conf).
 *
 * Every answer is checked before use: it must come from that frame's window,
 * from an opaque origin, in the exact result shape (diagramProtocol.ts). The
 * SVG then goes through the OUTPUT PASS: DOMPurify with the SVG profile,
 * `foreignObject` and every fetching or scripting element forbidden, no link
 * other than an in-page `#` reference, no `javascript:` anywhere. The result is
 * shown only as `<img src="data:image/svg+xml;base64,…">`, where an SVG can
 * neither run script nor fetch anything.
 *
 * Any failure (the frame does not load, does not answer in time, refuses the
 * diagram, or the output pass rejects it) leaves the code block in place.
 */
import DOMPurify from 'dompurify';
import {
  DIAGRAM_MAX_CHARS, FRAME_READY, FRAME_RENDER, frameMessageOf,
  type DiagramTheme, type FrameRenderRequest,
} from './diagramProtocol';

/** The sandbox the frame runs in. Adding `allow-same-origin` would undo the isolation. */
export const DIAGRAM_FRAME_SANDBOX = 'allow-scripts';
const READY_TIMEOUT_MS = 15000;
const RENDER_TIMEOUT_MS = 20000;

export function diagramFrameUrl(): string {
  const base = import.meta.env.BASE_URL || '/';
  return `${base.endsWith('/') ? base : `${base}/`}diagram-frame.html`;
}

let svgPurifier: ReturnType<typeof DOMPurify> | null = null;

function purifierForSvg(): ReturnType<typeof DOMPurify> {
  if (svgPurifier) return svgPurifier;
  const instance = DOMPurify(window);
  instance.addHook('afterSanitizeAttributes', (node) => {
    const element = node as Element;
    if (!element.getAttributeNames) return;
    for (const name of element.getAttributeNames()) {
      const value = element.getAttribute(name) ?? '';
      const lower = name.toLowerCase();
      if ((lower === 'href' || lower === 'xlink:href') && !value.startsWith('#')) element.removeAttribute(name);
      else if (/javascript:|data:|url\(\s*['"]?\s*(?!#)/i.test(value) && lower !== 'd') element.removeAttribute(name);
    }
  });
  svgPurifier = instance;
  return instance;
}

/**
 * THE OUTPUT PASS (design §6.1 control 4). Returns the sanitised SVG markup, or
 * null when nothing drawable is left.
 */
export function sanitizeDiagramSvg(svg: string): string | null {
  const clean = purifierForSvg().sanitize(svg, {
    USE_PROFILES: { svg: true, svgFilters: true },
    FORBID_TAGS: ['foreignObject', 'script', 'image', 'iframe', 'a', 'animate', 'set', 'animateTransform', 'animateMotion'],
    FORBID_ATTR: ['onload', 'onerror', 'onclick', 'onbegin', 'onend'],
  }) as string;
  if (!/^\s*<svg[\s>]/i.test(clean) || /<foreignObject/i.test(clean) || /javascript:/i.test(clean)) return null;
  return clean;
}

/** The sanitised SVG as an image source: base64 over UTF-8 bytes. */
export function svgImageSource(svg: string): string {
  const bytes = new TextEncoder().encode(svg);
  let binary = '';
  for (let index = 0; index < bytes.length; index += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
  }
  return `data:image/svg+xml;base64,${btoa(binary)}`;
}

interface Pending {
  resolve: (svg: string | null) => void;
  timer: ReturnType<typeof setTimeout>;
}

/** One isolated frame and its queue of render requests. */
export class DiagramFrame {
  private frame: HTMLIFrameElement | null = null;
  private ready: Promise<boolean> | null = null;
  private nextId = 1;
  private pending = new Map<number, Pending>();
  private readyResolve: ((ok: boolean) => void) | null = null;
  private readonly listener = (event: MessageEvent) => this.onMessage(event);

  constructor(private readonly doc: Document = document, private readonly url: string = diagramFrameUrl()) {}

  private start(): Promise<boolean> {
    if (this.ready) return this.ready;
    this.ready = new Promise<boolean>((resolve) => {
      this.readyResolve = resolve;
      const frame = this.doc.createElement('iframe');
      frame.setAttribute('sandbox', DIAGRAM_FRAME_SANDBOX);
      frame.setAttribute('title', 'Diagram renderer');
      frame.setAttribute('aria-hidden', 'true');
      frame.setAttribute('tabindex', '-1');
      frame.className = 'kn-diagram-frame';
      frame.src = this.url;
      this.frame = frame;
      this.doc.defaultView?.addEventListener('message', this.listener);
      this.doc.body.appendChild(frame);
      setTimeout(() => this.settleReady(false), READY_TIMEOUT_MS);
    });
    return this.ready;
  }

  private settleReady(ok: boolean): void {
    if (!this.readyResolve) return;
    const resolve = this.readyResolve;
    this.readyResolve = null;
    resolve(ok);
  }

  private onMessage(event: MessageEvent): void {
    const message = frameMessageOf(event, this.frame?.contentWindow ?? null);
    if (!message) return;
    if (message.type === FRAME_READY) { this.settleReady(true); return; }
    const entry = this.pending.get(message.id);
    if (!entry) return;
    this.pending.delete(message.id);
    clearTimeout(entry.timer);
    entry.resolve(message.ok ? message.svg : null);
  }

  /** Draw one diagram; resolves to a sanitised `data:` image source, or null to keep the code. */
  async render(text: string, theme: DiagramTheme): Promise<string | null> {
    if (text.length === 0 || text.length > DIAGRAM_MAX_CHARS) return null;
    const ok = await this.start();
    const target = this.frame?.contentWindow;
    if (!ok || !target) return null;
    const id = this.nextId++;
    const svg = await new Promise<string | null>((resolve) => {
      const timer = setTimeout(() => { this.pending.delete(id); resolve(null); }, RENDER_TIMEOUT_MS);
      this.pending.set(id, { resolve, timer });
      const request: FrameRenderRequest = { type: FRAME_RENDER, id, text, theme };
      // The frame's document origin is opaque, so "*" is the only target that reaches it;
      // the request carries nothing but diagram text the reader already shows as code.
      target.postMessage(request, '*');
    });
    if (svg === null) return null;
    const clean = sanitizeDiagramSvg(svg);
    return clean === null ? null : svgImageSource(clean);
  }

  dispose(): void {
    this.doc.defaultView?.removeEventListener('message', this.listener);
    for (const entry of this.pending.values()) { clearTimeout(entry.timer); entry.resolve(null); }
    this.pending.clear();
    this.frame?.remove();
    this.frame = null;
    this.ready = null;
    this.settleReady(false);
  }
}

let shared: DiagramFrame | null = null;

/** The page's one diagram frame. */
export function sharedDiagramFrame(): DiagramFrame {
  if (!shared) shared = new DiagramFrame();
  return shared;
}

/** Mermaid's theme for the dashboard's applied Theme. */
export function diagramThemeFor(theme: string | null | undefined): DiagramTheme {
  return theme === 'relay-light' ? 'default' : 'dark';
}
