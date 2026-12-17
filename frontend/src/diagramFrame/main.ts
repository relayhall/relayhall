/**
 * THE ISOLATED DIAGRAM FRAME (card d1063d31, knowledge views design v5 §6.1).
 *
 * The only code that loads Mermaid. It is built as ONE classic script (see
 * vite.config.ts, `diagramFrame`), never as part of the dashboard bundle, and
 * served inside `<iframe sandbox="allow-scripts">` from
 * `/dashboard/diagram-frame.html` with its own CSP:
 *   default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline';
 *   img-src data:; frame-ancestors 'self'
 * A classic script needs no CORS from the frame's opaque origin, so the
 * dashboard's own headers do not change.
 *
 * It answers render requests only from the window that framed it, posted from
 * the dashboard's origin, and posts results back to that origin only.
 */
import mermaid from 'mermaid';
import {
  DIAGRAM_MAX_SVG_CHARS, FRAME_READY, FRAME_RESULT, frameRequestOf, mermaidConfig, type FrameRenderRequest,
} from '../components/knowledge/markdown/diagramProtocol';

const dashboardOrigin = window.location.origin;
let queue: Promise<void> = Promise.resolve();
let sequence = 0;

const SVG_DTD_DECLARATION_RE = /<!\s*(?:DOCTYPE|ENTITY)\b/i;

/**
 * Reject oversized SVGs and XML DTD/entity declarations before parsing so
 * an adversarial Mermaid output cannot trigger XML entity expansion.
 */
export function sizeDiagramSvg(svg: string): string {
  if (svg.length > DIAGRAM_MAX_SVG_CHARS || SVG_DTD_DECLARATION_RE.test(svg)) {
    throw new Error('Rejected unsafe or oversized diagram SVG payload.');
  }
  const doc = new DOMParser().parseFromString(svg, 'image/svg+xml');
  const root = doc.documentElement;
  if (root.nodeName.toLowerCase() !== 'svg') return svg;
  const box = (root.getAttribute('viewBox') ?? '').split(/[\s,]+/).map(Number);
  if (box.length === 4 && box.every(Number.isFinite) && box[2] > 0 && box[3] > 0) {
    root.setAttribute('width', String(Math.ceil(box[2])));
    root.setAttribute('height', String(Math.ceil(box[3])));
    root.removeAttribute('style');
  }
  return new XMLSerializer().serializeToString(root);
}

async function draw(request: FrameRenderRequest): Promise<void> {
  const reply = (body: object) => window.parent.postMessage({ type: FRAME_RESULT, id: request.id, ...body }, dashboardOrigin);
  try {
    mermaid.initialize(mermaidConfig(request.theme));
    sequence += 1;
    const { svg } = await mermaid.render(`kn-diagram-${sequence}`, request.text);
    reply({ ok: true, svg: sizeDiagramSvg(svg) });
  } catch {
    reply({ ok: false });
  } finally {
    document.querySelectorAll('[id^="dkn-diagram-"], [id^="kn-diagram-"]').forEach((node) => node.remove());
  }
}

window.addEventListener('message', (event) => {
  const request = frameRequestOf(event, { parent: window.parent, origin: dashboardOrigin });
  if (!request) return;
  queue = queue.then(() => draw(request));
});

mermaid.initialize(mermaidConfig('default'));
window.parent.postMessage({ type: FRAME_READY }, dashboardOrigin);
