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
  FRAME_READY, FRAME_RESULT, frameRequestOf, mermaidConfig, type FrameRenderRequest,
} from '../components/knowledge/markdown/diagramProtocol';

const dashboardOrigin = window.location.origin;
let queue: Promise<void> = Promise.resolve();
let sequence = 0;

/** Give the SVG its own size so it draws at its natural size inside an <img>. */
function sized(svg: string): string {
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
    reply({ ok: true, svg: sized(svg) });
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
