// @vitest-environment jsdom
/**
 * THE ISOLATED DIAGRAM FRAME (card d1063d31, design v5 §6.1).
 *
 * The unit half of the proof: the Mermaid configuration and its `secure`
 * list, the frame's sandbox, both sides' message checks, and the output pass.
 * The browser half (the frame loads its script in Chromium and Firefox, draws
 * a diagram, a `%%{init}%%` directive changes nothing, the advisory payloads
 * stay inert) is qa/diagram-frame-drill.mjs against a built dashboard.
 */
import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  DIAGRAM_MAX_CHARS, DIAGRAM_MAX_SVG_CHARS, FRAME_READY, FRAME_RENDER, FRAME_RESULT, MERMAID_SECURE_KEYS,
  frameMessageOf, frameRequestOf, mermaidConfig,
} from './diagramProtocol';
import {
  DIAGRAM_FRAME_SANDBOX, DiagramFrame, diagramThemeFor, sanitizeDiagramSvg, svgImageSource,
} from './diagramFrameClient';

// The frame's own entry (diagramFrame/main.ts) is loaded below with Mermaid replaced by a recorder.
const DEFAULT_MOCK_SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 4 2"></svg>';
const mermaidCalls = vi.hoisted(() => ({ rendered: [] as string[], nextSvg: null as string | null }));
vi.mock('mermaid', () => ({
  default: {
    initialize: () => undefined,
    render: async (_id: string, text: string) => {
      mermaidCalls.rendered.push(text);
      return { svg: mermaidCalls.nextSvg ?? DEFAULT_MOCK_SVG };
    },
  },
}));

afterEach(() => { vi.useRealTimers(); document.body.innerHTML = ''; });

describe('Mermaid configuration (design §6.1 control 2)', () => {
  test('strict, no HTML labels, the caps, and every named key in secure', () => {
    const config = mermaidConfig('dark');
    expect(config).toMatchObject({
      securityLevel: 'strict', startOnLoad: false, htmlLabels: false, flowchart: { htmlLabels: false },
      maxTextSize: 20000, maxEdges: 500, theme: 'dark',
    });
    expect([...config.secure].sort()).toEqual([
      'dompurifyConfig', 'flowchart', 'fontFamily', 'htmlLabels', 'maxEdges', 'maxTextSize',
      'securityLevel', 'startOnLoad', 'theme', 'themeCSS', 'themeVariables',
    ]);
    expect(config.secure).toEqual([...MERMAID_SECURE_KEYS]);
  });

  test('the dashboard Theme picks Mermaid\'s theme', () => {
    expect(['relay-dark', 'relay-light', 'high-contrast', undefined].map(diagramThemeFor)).toEqual(['dark', 'default', 'dark', 'dark']);
  });
});

describe('message checks', () => {
  const parent = {};
  const origin = 'https://board.example';
  const request = { type: FRAME_RENDER, id: 7, text: 'graph TD\nA-->B', theme: 'default' };

  test('the frame accepts a request only from its parent, from the dashboard origin, in the exact shape', () => {
    expect(frameRequestOf({ data: request, origin, source: parent as MessageEventSource }, { parent, origin })).toEqual(request);
    expect(frameRequestOf({ data: request, origin: 'https://evil.example', source: parent as MessageEventSource }, { parent, origin })).toBeNull();
    expect(frameRequestOf({ data: request, origin: 'null', source: parent as MessageEventSource }, { parent, origin })).toBeNull();
    expect(frameRequestOf({ data: request, origin, source: {} as MessageEventSource }, { parent, origin })).toBeNull();
    for (const data of [
      { ...request, type: 'other' }, { ...request, id: '7' }, { ...request, text: 3 }, { ...request, text: '' },
      { ...request, text: 'x'.repeat(DIAGRAM_MAX_CHARS + 1) }, { ...request, theme: 'loose' }, 'graph TD', null,
    ]) {
      expect(frameRequestOf({ data, origin, source: parent as MessageEventSource }, { parent, origin }), JSON.stringify(data)?.slice(0, 40)).toBeNull();
    }
  });

  test('the dashboard accepts an answer only from the frame window, from an opaque origin, in the exact shape', () => {
    const frame = {};
    const ok = { type: FRAME_RESULT, id: 1, ok: true, svg: '<svg></svg>' };
    expect(frameMessageOf({ data: ok, origin: 'null', source: frame as MessageEventSource }, frame)).toEqual(ok);
    expect(frameMessageOf({ data: { type: FRAME_READY }, origin: 'null', source: frame as MessageEventSource }, frame)).toEqual({ type: FRAME_READY });
    expect(frameMessageOf({ data: ok, origin: 'https://board.example', source: frame as MessageEventSource }, frame)).toBeNull();
    expect(frameMessageOf({ data: ok, origin: 'null', source: {} as MessageEventSource }, frame)).toBeNull();
    expect(frameMessageOf({ data: ok, origin: 'null', source: frame as MessageEventSource }, null)).toBeNull();
    expect(frameMessageOf({ data: { ...ok, svg: 5 }, origin: 'null', source: frame as MessageEventSource }, frame)).toBeNull();
    expect(frameMessageOf({ data: { ...ok, ok: 'yes' }, origin: 'null', source: frame as MessageEventSource }, frame)).toBeNull();
  });
});

describe('the frame element (isolation)', () => {
  test('one hidden frame with sandbox="allow-scripts" and nothing else, at the frame page', async () => {
    vi.useFakeTimers();
    const frame = new DiagramFrame(document, '/dashboard/diagram-frame.html');
    const pending = frame.render('graph TD\nA-->B', 'dark');
    const element = document.querySelector('iframe');
    expect(element).not.toBeNull();
    expect(element!.getAttribute('sandbox')).toBe('allow-scripts');
    expect(DIAGRAM_FRAME_SANDBOX).toBe('allow-scripts');
    expect(element!.getAttribute('src')).toBe('/dashboard/diagram-frame.html');
    expect(element!.getAttribute('aria-hidden')).toBe('true');
    expect(element!.getAttribute('tabindex')).toBe('-1');
    expect(element!.className).toBe('kn-diagram-frame');
    await vi.advanceTimersByTimeAsync(16000);
    await expect(pending).resolves.toBeNull();
    frame.dispose();
  });

  test('a ready frame gets the request; its answer passes the output pass; another window\'s answer is ignored', async () => {
    const frame = new DiagramFrame(document, '/dashboard/diagram-frame.html');
    const pending = frame.render('graph TD\nA-->B', 'default');
    const element = document.querySelector('iframe')!;
    const target = element.contentWindow!;
    const posted: unknown[] = [];
    target.postMessage = ((message: unknown) => { posted.push(message); }) as typeof target.postMessage;
    window.dispatchEvent(new MessageEvent('message', { data: { type: FRAME_READY }, origin: 'null', source: target }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(posted).toEqual([{ type: FRAME_RENDER, id: 1, text: 'graph TD\nA-->B', theme: 'default' }]);
    const evil = '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script><text>evil</text></svg>';
    window.dispatchEvent(new MessageEvent('message', { data: { type: FRAME_RESULT, id: 1, ok: true, svg: evil }, origin: 'null', source: window }));
    window.dispatchEvent(new MessageEvent('message', { data: { type: FRAME_RESULT, id: 1, ok: true, svg: evil }, origin: 'https://other.example', source: target }));
    const good = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><script>alert(1)</script><g><text>ok</text></g></svg>';
    window.dispatchEvent(new MessageEvent('message', { data: { type: FRAME_RESULT, id: 1, ok: true, svg: good }, origin: 'null', source: target }));
    const src = await pending;
    expect(src).toMatch(/^data:image\/svg\+xml;base64,/);
    const decoded = new TextDecoder().decode(Uint8Array.from(atob(src!.split(',')[1]), (c) => c.charCodeAt(0)));
    expect(decoded).toContain('<text>ok</text>');
    expect(decoded).not.toContain('evil');
    // The output pass ran on the frame's own answer, too.
    expect(decoded).not.toContain('<script');
    frame.dispose();
  });

  test('an over-size diagram never reaches the frame', async () => {
    const frame = new DiagramFrame(document, '/dashboard/diagram-frame.html');
    await expect(frame.render('x'.repeat(DIAGRAM_MAX_CHARS + 1), 'dark')).resolves.toBeNull();
    expect(document.querySelector('iframe')).toBeNull();
  });
});

describe('the frame entry (review round 1, m6)', () => {
  test('the frame draws only for its parent posting from the dashboard origin; a message from any other origin is ignored', async () => {
    const posted: Array<{ message: unknown; origin: string }> = [];
    const parentPost = window.parent.postMessage.bind(window.parent);
    window.parent.postMessage = ((message: unknown, origin: string) => { posted.push({ message, origin }); }) as typeof window.postMessage;
    try {
      await import('../../../diagramFrame/main');
      expect(posted).toEqual([{ message: { type: FRAME_READY }, origin: window.location.origin }]);
      const request = (text: string) => ({ type: FRAME_RENDER, id: 3, text, theme: 'default' });
      const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
      window.dispatchEvent(new MessageEvent('message', { data: request('graph TD\nEVIL-->X'), origin: 'https://evil.example', source: window.parent }));
      window.dispatchEvent(new MessageEvent('message', { data: request('graph TD\nNULL-->X'), origin: 'null', source: window.parent }));
      window.dispatchEvent(new MessageEvent('message', { data: request('graph TD\nOTHER-->X'), origin: window.location.origin, source: null }));
      await settle();
      expect(mermaidCalls.rendered).toEqual([]);
      window.dispatchEvent(new MessageEvent('message', { data: request('graph TD\nA-->B'), origin: window.location.origin, source: window.parent }));
      await settle();
      expect(mermaidCalls.rendered).toEqual(['graph TD\nA-->B']);
      expect(posted.slice(1).map(({ message, origin }) => [(message as { type: string }).type, (message as { id: number }).id, origin]))
        .toEqual([[FRAME_RESULT, 3, window.location.origin]]);

      const { sizeDiagramSvg } = await import('../../../diagramFrame/main');
      const parseSpy = vi.spyOn(DOMParser.prototype, 'parseFromString');
      try {
        expect(() => sizeDiagramSvg('<!DOCTYPE svg [<!ENTITY lol "lol">]><svg xmlns="http://www.w3.org/2000/svg"/>')).toThrow(/unsafe or oversized/i);
        expect(() => sizeDiagramSvg('<!doctype html><svg xmlns="http://www.w3.org/2000/svg"/>')).toThrow(/unsafe or oversized/i);
        expect(() => sizeDiagramSvg('<!ENTITY x "y"><svg xmlns="http://www.w3.org/2000/svg"/>')).toThrow(/unsafe or oversized/i);
        expect(() => sizeDiagramSvg(`<svg xmlns="http://www.w3.org/2000/svg">${'a'.repeat(DIAGRAM_MAX_SVG_CHARS)}</svg>`)).toThrow(/unsafe or oversized/i);
        expect(parseSpy).not.toHaveBeenCalled();

        const valid = sizeDiagramSvg('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 40"/>');
        expect(valid).toContain('width="120"');
        expect(valid).toContain('height="40"');
      } finally {
        parseSpy.mockRestore();
      }

      mermaidCalls.nextSvg = '<!DOCTYPE svg [<!ENTITY bomb "boom">]><svg xmlns="http://www.w3.org/2000/svg"><text>&bomb;</text></svg>';
      window.dispatchEvent(new MessageEvent('message', { data: { type: FRAME_RENDER, id: 4, text: 'graph TD\nB-->C', theme: 'default' }, origin: window.location.origin, source: window.parent }));
      await settle();
      expect(posted.at(-1)).toEqual({ message: { type: FRAME_RESULT, id: 4, ok: false }, origin: window.location.origin });
    } finally {
      mermaidCalls.nextSvg = null;
      window.parent.postMessage = parentPost;
    }
  });
});

describe('the output pass (design §6.1 control 4)', () => {
  test('script, handlers, foreignObject, external references and javascript: are removed', () => {
    const hostile = [
      '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" onload="alert(1)" viewBox="0 0 10 10">',
      '<script>alert(1)</script>',
      '<foreignObject><div xmlns="http://www.w3.org/1999/xhtml"><img src=x onerror=alert(1)></div></foreignObject>',
      '<a href="javascript:alert(1)"><text>link</text></a>',
      '<a xlink:href="javascript:alert(1)"><text>xlink</text></a>',
      '<image href="https://tracker.example/p.png"/>',
      '<use href="https://evil.example/s.svg#x"/>',
      '<use xlink:href="#local"/>',
      '<rect fill="url(https://evil.example/x)" stroke="url(#grad)" onclick="alert(1)"/>',
      '<animate attributeName="href" to="javascript:alert(1)"/>',
      '<set attributeName="onmouseover" to="alert(1)"/>',
      '<text>kept</text>',
      '</svg>',
    ].join('');
    const clean = sanitizeDiagramSvg(hostile);
    expect(clean).not.toBeNull();
    const lower = clean!.toLowerCase();
    for (const banned of ['<script', 'foreignobject', 'javascript:', 'onload', 'onclick', 'onerror', '<image', 'tracker.example', 'evil.example', '<animate', '<set']) {
      expect(lower, banned).not.toContain(banned);
    }
    expect(clean).toContain('<text>kept</text>');
    // `<use>` is dropped by the SVG profile altogether (even an in-page reference); markers keep url(#…).
    expect(lower).not.toContain('<use');
    expect(clean).toContain('url(#grad)');
  });

  test('a reference the SVG profile keeps loses any target that is not an in-page # reference (m5)', () => {
    const svg = [
      '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 10 10">',
      '<defs><linearGradient id="far" xlink:href="https://evil.example/g.svg#a"/><linearGradient id="near" xlink:href="#far"/>',
      '<linearGradient id="far2" href="https://evil.example/h.svg#b"/><path id="p" d="M0 0L10 10"/></defs>',
      '<text><textPath xlink:href="https://evil.example/t.svg#p">far</textPath><textPath href="#p">near</textPath></text>',
      '</svg>',
    ].join('');
    const clean = sanitizeDiagramSvg(svg)!;
    expect(clean).not.toBeNull();
    const doc = new DOMParser().parseFromString(clean, 'image/svg+xml');
    const refs = [...doc.querySelectorAll('*')].flatMap((el) => ['href', 'xlink:href'].map((name) => el.getAttribute(name)).filter((v): v is string => v !== null));
    // The elements survive the profile; only their external targets are gone.
    expect(doc.querySelectorAll('linearGradient')).toHaveLength(3);
    expect(clean).not.toContain('evil.example');
    expect(refs.length).toBeGreaterThan(0);
    for (const ref of refs) expect(ref.startsWith('#'), ref).toBe(true);
  });

  test('something that is not an SVG is refused', () => {
    expect(sanitizeDiagramSvg('<div>not svg</div>')).toBeNull();
    expect(sanitizeDiagramSvg('<script>alert(1)</script>')).toBeNull();
  });

  test('the image source is base64 over UTF-8', () => {
    const src = svgImageSource('<svg xmlns="http://www.w3.org/2000/svg"><text>żółw</text></svg>');
    const bytes = Uint8Array.from(atob(src.slice('data:image/svg+xml;base64,'.length)), (c) => c.charCodeAt(0));
    expect(new TextDecoder().decode(bytes)).toContain('żółw');
  });
});
