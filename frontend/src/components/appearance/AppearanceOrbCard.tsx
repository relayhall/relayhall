import React, { useEffect, useMemo, useRef, useState } from 'react';
import { ImageUp, Plus, RotateCcw, Trash2 } from 'lucide-react';
import {
  type OrbBranding,
  type OrbBrandingMode,
} from '../../services/appearance';
import { canonicalHexColour } from '../../utils/appearanceRuntime';
import './AppearanceOrbCard.css';

export type OrbPreviewState = 'empty' | 'idle' | 'working' | 'error';

export const MAX_ORB_SVG_BYTES = 32768;

const HASH = String.fromCharCode(35);

type Rgb = [number, number, number];

const DEFAULT_TEAL_RGBS: Rgb[] = [
  [13, 148, 136],
  [20, 184, 166],
  [45, 212, 191],
  [34, 211, 238],
];

const STALE_RGBS: Rgb[] = [
  [71, 85, 105],
  [100, 116, 139],
  [148, 163, 184],
];

const ERROR_RGBS: Rgb[] = [
  [153, 27, 27],
  [220, 38, 38],
  [239, 68, 68],
  [249, 115, 22],
  [253, 186, 116],
];

function rgbToHex(rgb: Rgb): string {
  return HASH + rgb.map((v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0')).join('');
}

function hexToRgb(hex: string): Rgb {
  const c = canonicalHexColour(hex);
  if (!c) return DEFAULT_TEAL_RGBS[1];
  return [
    parseInt(c.slice(1, 3), 16),
    parseInt(c.slice(3, 5), 16),
    parseInt(c.slice(5, 7), 16),
  ];
}

function defaultPrimaryHex(): string {
  return rgbToHex(DEFAULT_TEAL_RGBS[1]);
}

function defaultSecondaryHex(): string {
  return rgbToHex(DEFAULT_TEAL_RGBS[3]);
}

function rgbToHsl(r: number, g: number, b: number): [number, number, number] {
  const rn = r / 255;
  const gn = g / 255;
  const bn = b / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  let h = 0;
  let s = 0;
  const l = (max + min) / 2;
  if (max !== min) {
    const d = max - min;
    s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    if (max === rn) h = (gn - bn) / d + (gn < bn ? 6 : 0);
    else if (max === gn) h = (bn - rn) / d + 2;
    else h = (rn - gn) / d + 4;
    h /= 6;
  }
  return [h, s, l];
}

function hslToRgb(h: number, s: number, l: number): Rgb {
  const hn = ((h % 1) + 1) % 1;
  if (s === 0) {
    const v = Math.round(l * 255);
    return [v, v, v];
  }
  const hue2rgb = (p: number, q: number, t: number) => {
    const tt = ((t % 1) + 1) % 1;
    if (tt < 1 / 6) return p + (q - p) * 6 * tt;
    if (tt < 1 / 2) return q;
    if (tt < 2 / 3) return p + (q - p) * (2 / 3 - tt) * 6;
    return p;
  };
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
  const p = 2 * l - q;
  return [
    Math.round(hue2rgb(p, q, hn + 1 / 3) * 255),
    Math.round(hue2rgb(p, q, hn) * 255),
    Math.round(hue2rgb(p, q, hn - 1 / 3) * 255),
  ];
}

function expandPaletteRgbs(colors: string[] | null): Rgb[] {
  if (!colors || colors.length === 0) return DEFAULT_TEAL_RGBS;
  const valid = colors.map((c) => canonicalHexColour(c)).filter((c): c is string => Boolean(c));
  if (valid.length === 0) return DEFAULT_TEAL_RGBS;
  if (valid.length === 1) {
    const base = hexToRgb(valid[0]);
    const [h, s, l] = rgbToHsl(base[0], base[1], base[2]);
    return [
      hslToRgb(h, s, Math.max(0.24, l - 0.14)),
      base,
      hslToRgb(h, Math.min(1, s + 0.06), Math.min(0.76, l + 0.12)),
      hslToRgb(h + 10 / 360, Math.min(1, s + 0.08), Math.min(0.86, l + 0.24)),
    ];
  }
  return valid.map(hexToRgb);
}

function deriveAgentDotColors(rgbs: Rgb[]): { core: Rgb; glow: Rgb } {
  const anchor = rgbs[Math.min(Math.floor(rgbs.length * 0.65), rgbs.length - 1)] ?? DEFAULT_TEAL_RGBS[2];
  const [h, s] = rgbToHsl(anchor[0], anchor[1], anchor[2]);
  const shiftedHue = h + 22 / 360;
  return {
    core: hslToRgb(shiftedHue, Math.max(0.72, s), 0.88),
    glow: hslToRgb(shiftedHue, Math.max(0.8, s), 0.66),
  };
}

const ALLOWED_SVG_TAGS = new Set(['svg', 'g', 'path', 'rect', 'circle', 'ellipse', 'polygon', 'polyline', 'line']);

const FORBIDDEN_SVG_PATTERNS: Array<[RegExp, string]> = [
  [/<!DOCTYPE\b/i, 'SVG must not contain <!DOCTYPE'],
  [/<!ENTITY\b/i, 'SVG must not contain <!ENTITY'],
  [/<!\[CDATA\[/i, 'SVG must not contain CDATA'],
  [/<\?/, 'SVG must not contain processing instructions'],
  [/<\/?script\b/i, 'SVG must not contain <script>'],
  [/<\/?style\b/i, 'SVG must not contain <style>'],
  [/<\/?foreignObject\b/i, 'SVG must not contain <foreignObject>'],
  [/<\/?image\b/i, 'SVG must not contain <image>'],
  [/<\/?use\b/i, 'SVG must not contain <use>'],
  [/<\/?text\b/i, 'SVG must not contain <text>'],
  [/<\/?tspan\b/i, 'SVG must not contain <tspan>'],
  [/<\/?a(?=\s|>|\/|$)/i, 'SVG must not contain <a>'],
  [/<\/?animate/i, 'SVG must not contain <animate*>'],
  [/<\/?set\b/i, 'SVG must not contain <set>'],
  [/<\/?filter\b/i, 'SVG must not contain <filter>'],
  [/<\/?fe[a-z0-9_-]*/i, 'SVG must not contain <fe*> filter primitives'],
  [/<\/?iframe\b/i, 'SVG must not contain <iframe>'],
  [/<\/?object\b/i, 'SVG must not contain <object>'],
  [/<\/?embed\b/i, 'SVG must not contain <embed>'],
  [/(?:^|[\s/])on[a-z0-9_-]*\s*=/i, 'SVG must not contain event handler attributes'],
  [/(?:^|[\s/])(?:xlink:)?href\s*=/i, 'SVG must not contain href attributes'],
  [/javascript\s*:/i, 'SVG must not contain javascript: URIs'],
  [/data\s*:/i, 'SVG must not contain data: URIs'],
  [/url\s*\(/i, 'SVG must not contain url() references'],
];

export function validatePureGeometrySvgClient(rawSvg: string): { ok: true; svg: string } | { ok: false; error: string } {
  if (/\u0000/.test(rawSvg)) return { ok: false, error: 'SVG contains null bytes' };
  const trimmed = rawSvg.trim();
  if (!trimmed) return { ok: false, error: 'SVG file is empty' };
  const byteLen = new TextEncoder().encode(trimmed).length;
  if (byteLen > MAX_ORB_SVG_BYTES) {
    return { ok: false, error: `SVG must be ${MAX_ORB_SVG_BYTES} bytes or smaller` };
  }
  for (const [pattern, msg] of FORBIDDEN_SVG_PATTERNS) {
    if (pattern.test(trimmed)) return { ok: false, error: msg };
  }
  let cleaned = trimmed;
  let previousCleaned: string;
  do {
    previousCleaned = cleaned;
    cleaned = cleaned.replace(/<!--[\s\S]*?-->/g, '');
  } while (cleaned !== previousCleaned);
  cleaned = cleaned.trim();
  if (cleaned.includes('<!--') || cleaned.includes('-->')) {
    return { ok: false, error: 'SVG contains malformed XML comments' };
  }
  for (const [pattern, msg] of FORBIDDEN_SVG_PATTERNS) {
    if (pattern.test(cleaned)) return { ok: false, error: msg };
  }
  if (!/^<svg(?:\s|>|\/)/i.test(cleaned)) {
    return { ok: false, error: 'SVG must have a single root <svg> element' };
  }
  const tagRegex = /<([^<>]*)>/g;
  const stack: string[] = [];
  let elementCount = 0;
  let rootClosed = false;
  let rootAttrs = '';
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = tagRegex.exec(cleaned)) !== null) {
    const between = cleaned.slice(lastIndex, match.index);
    if (/[<>]/.test(between) || (stack.length === 0 && between.trim().length > 0)) {
      return { ok: false, error: 'SVG contains malformed markup' };
    }
    if (rootClosed) return { ok: false, error: 'SVG must have a single root <svg> element' };
    lastIndex = tagRegex.lastIndex;
    const inner = match[1].trim();
    if (!inner || inner.startsWith('!') || inner.startsWith('?')) {
      return { ok: false, error: 'SVG contains disallowed directives' };
    }
    if (inner.startsWith('/')) {
      const closeName = inner.slice(1).trim().toLowerCase();
      if (stack.pop() !== closeName) return { ok: false, error: 'SVG tags are not balanced' };
      if (stack.length === 0) rootClosed = true;
      continue;
    }
    const selfClosing = inner.endsWith('/');
    const body = selfClosing ? inner.slice(0, -1).trim() : inner;
    const nameMatch = /^([a-zA-Z][a-zA-Z0-9:-]*)(?:\s+([\s\S]*))?$/.exec(body);
    if (!nameMatch) return { ok: false, error: 'SVG contains an invalid element' };
    const tag = nameMatch[1].toLowerCase();
    if (!ALLOWED_SVG_TAGS.has(tag)) {
      return { ok: false, error: `SVG tag <${tag}> is not allowed (pure geometry only)` };
    }
    if (elementCount === 0 && tag !== 'svg') return { ok: false, error: 'Root element must be <svg>' };
    if (elementCount === 0) rootAttrs = nameMatch[2] ?? '';
    elementCount += 1;
    if (elementCount > 512) return { ok: false, error: 'SVG exceeds 512 elements' };
    if (selfClosing) {
      if (stack.length === 0) rootClosed = true;
    } else {
      stack.push(tag);
    }
  }
  if (lastIndex === 0 || stack.length !== 0 || !rootClosed || cleaned.slice(lastIndex).trim().length > 0) {
    return { ok: false, error: 'SVG must be a balanced <svg> document' };
  }
  const vbMatch = /\bviewBox\s*=\s*(?:\x22([^\x22]+)\x22|\x27([^\x27]+)\x27)/i.exec(rootAttrs);
  const vbRaw = vbMatch ? (vbMatch[1] ?? vbMatch[2] ?? '') : '';
  const vbParts = vbRaw.trim().split(/[\s,]+/);
  if (vbParts.length !== 4 || vbParts.some((p) => !/^-?(?:\d+\.?\d*|\.\d+)$/.test(p))) {
    return { ok: false, error: 'SVG requires a numeric 4-number viewBox' };
  }
  const nums = vbParts.map(Number);
  if (!nums.every(Number.isFinite) || nums[2] <= 0 || nums[3] <= 0) {
    return { ok: false, error: 'SVG viewBox width and height must be positive' };
  }
  return { ok: true, svg: trimmed };
}

function buildPreviewSvgDataUrl(svg: string): string {
  const colored = svg.replace(/<svg\b([^>]*)>/i, (_m, attrs) => `<svg${attrs} fill="white">`);
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(colored)}`;
}

function stageRgbForDocument(): Rgb {
  if (typeof document === 'undefined') return [7, 10, 16];
  const t = document.documentElement.getAttribute('data-theme');
  if (t === 'high-contrast') return [0, 0, 0];
  if (t === 'relay-light') return [11, 17, 24];
  return [7, 10, 16];
}

function drawDefaultRhMark(ctx: CanvasRenderingContext2D, size: number) {
  ctx.font = `800 ${Math.round(size * 0.42)}px "IBM Plex Sans", system-ui, sans-serif`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText('RH', size / 2, size / 2 + size * 0.02);
}

function drawCustomTextMark(ctx: CanvasRenderingContext2D, text: string, size: number) {
  const clean = (text.trim() || 'RH').slice(0, 12);
  let fontPx = Math.round(size * (clean.length <= 3 ? 0.40 : clean.length <= 6 ? 0.24 : 0.16));
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.font = `800 ${fontPx}px "IBM Plex Sans", system-ui, sans-serif`;
  const measured = ctx.measureText(clean).width;
  const maxW = size * 0.78;
  if (measured > maxW && measured > 0) {
    fontPx = Math.max(12, Math.floor((fontPx * maxW) / measured));
    ctx.font = `800 ${fontPx}px "IBM Plex Sans", system-ui, sans-serif`;
  }
  ctx.fillText(clean, size / 2, size / 2 + 1);
}

interface AppearanceOrbCardProps {
  orbBranding: OrbBranding;
  onChange: (next: OrbBranding) => void;
}

const MODE_OPTIONS: Array<{ mode: OrbBrandingMode; label: string }> = [
  { mode: 'default', label: 'Default (RH)' },
  { mode: 'text', label: 'Custom Text' },
  { mode: 'svg', label: 'Upload SVG' },
];

const PREVIEW_STATES: Array<{ state: OrbPreviewState; label: string }> = [
  { state: 'empty', label: 'Empty' },
  { state: 'idle', label: 'Idle' },
  { state: 'working', label: 'Working (5)' },
  { state: 'error', label: 'Error' },
];

export const AppearanceOrbCard: React.FC<AppearanceOrbCardProps> = ({ orbBranding, onChange }) => {
  const [previewState, setPreviewState] = useState<OrbPreviewState>('idle');
  const [svgError, setSvgError] = useState<string | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const svgImageRef = useRef<HTMLImageElement | null>(null);

  const normalizedColors = orbBranding.colors && orbBranding.colors.length > 0 ? orbBranding.colors : null;
  const paletteRgbs = useMemo(() => expandPaletteRgbs(normalizedColors), [normalizedColors]);
  const svgUrl = useMemo(
    () => (orbBranding.mode === 'svg' && orbBranding.svg ? buildPreviewSvgDataUrl(orbBranding.svg) : null),
    [orbBranding.mode, orbBranding.svg],
  );

  useEffect(() => {
    if (!svgUrl || typeof Image === 'undefined') {
      svgImageRef.current = null;
      return;
    }
    let cancelled = false;
    const img = new Image();
    img.onload = () => {
      if (!cancelled) svgImageRef.current = img;
    };
    img.src = svgUrl;
    return () => {
      cancelled = true;
    };
  }, [svgUrl]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    if (typeof navigator !== 'undefined' && /\bjsdom\b/i.test(navigator.userAgent ?? '')) return;
    let ctx: CanvasRenderingContext2D | null = null;
    try {
      ctx = canvas.getContext('2d');
    } catch {
      return;
    }
    if (!ctx) return;

    const size = 180;
    const reduced =
      (typeof document !== 'undefined' && document.documentElement.getAttribute('data-reduced-motion') === 'reduce') ||
      (typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches);

    let rafId = 0;
    const maskCanvas = document.createElement('canvas');
    maskCanvas.width = size;
    maskCanvas.height = size;
    const maskCtx = maskCanvas.getContext('2d');

    const drawFrame = (nowMs: number) => {
      if (!ctx) return;
      const t = reduced ? 0 : nowMs * 0.001;
      const [sr, sg, sb] = stageRgbForDocument();
      ctx.clearRect(0, 0, size, size);
      ctx.fillStyle = `rgb(${sr}, ${sg}, ${sb})`;
      ctx.fillRect(0, 0, size, size);

      const cx = size / 2;
      const cy = size / 2;
      const isError = previewState === 'error';
      const isEmpty = previewState === 'empty';
      const isWorking = previewState === 'working';
      const activeRgbs = isError ? ERROR_RGBS : isEmpty ? STALE_RGBS : paletteRgbs;
      const mid = activeRgbs[Math.min(1, activeRgbs.length - 1)] ?? DEFAULT_TEAL_RGBS[1];
      const hi = activeRgbs[activeRgbs.length - 1] ?? DEFAULT_TEAL_RGBS[3];
      const breath = 0.5 - 0.5 * Math.cos(t * 1.4);

      // Ambient stage aura
      const aura = ctx.createRadialGradient(cx, cy, 4, cx, cy, size * 0.52);
      aura.addColorStop(0, `rgba(${mid[0]}, ${mid[1]}, ${mid[2]}, ${isEmpty ? 0.14 : 0.28 + 0.08 * breath})`);
      aura.addColorStop(0.6, `rgba(${mid[0]}, ${mid[1]}, ${mid[2]}, ${isEmpty ? 0.05 : 0.10})`);
      aura.addColorStop(1, 'rgba(0, 0, 0, 0)');
      ctx.fillStyle = aura;
      ctx.fillRect(0, 0, size, size);

      if (isWorking) {
        // Volumetric 3D nebula clouds + 5 smart orbiting agent dots
        for (let i = 0; i < 18; i++) {
          const angle = (i / 18) * Math.PI * 2 + t * 0.55;
          const r = size * (0.09 + 0.14 * ((i % 4) / 3));
          const px = cx + Math.cos(angle) * r;
          const py = cy + Math.sin(angle * 1.15) * r * 0.85;
          const c = activeRgbs[i % activeRgbs.length];
          const g = ctx.createRadialGradient(px, py, 0, px, py, size * 0.22);
          g.addColorStop(0, `rgba(${c[0]}, ${c[1]}, ${c[2]}, 0.52)`);
          g.addColorStop(0.5, `rgba(${c[0]}, ${c[1]}, ${c[2]}, 0.18)`);
          g.addColorStop(1, 'rgba(0, 0, 0, 0)');
          ctx.fillStyle = g;
          ctx.beginPath();
          ctx.arc(px, py, size * 0.22, 0, Math.PI * 2);
          ctx.fill();
        }
        const dotColors = deriveAgentDotColors(paletteRgbs);
        for (let d = 0; d < 5; d++) {
          const orbitTilt = (d % 2 === 0 ? 0.42 : -0.38) + d * 0.12;
          const phase = t * (0.62 + (d % 3) * 0.14) + (d * Math.PI * 2) / 5;
          const rx = size * (0.31 + (d % 2) * 0.07);
          const ry = rx * 0.44;
          const lx = Math.cos(phase) * rx;
          const ly = Math.sin(phase) * ry;
          const dx = cx + lx * Math.cos(orbitTilt) - ly * Math.sin(orbitTilt);
          const dy = cy + lx * Math.sin(orbitTilt) + ly * Math.cos(orbitTilt);
          const dg = ctx.createRadialGradient(dx, dy, 0, dx, dy, 9);
          dg.addColorStop(0, `rgba(${dotColors.core[0]}, ${dotColors.core[1]}, ${dotColors.core[2]}, 0.98)`);
          dg.addColorStop(0.45, `rgba(${dotColors.glow[0]}, ${dotColors.glow[1]}, ${dotColors.glow[2]}, 0.72)`);
          dg.addColorStop(1, 'rgba(0, 0, 0, 0)');
          ctx.fillStyle = dg;
          ctx.beginPath();
          ctx.arc(dx, dy, 9, 0, Math.PI * 2);
          ctx.fill();
        }
      } else if (maskCtx) {
        // Clipped living cloud inside active mark (RH / Custom Text / SVG)
        maskCtx.clearRect(0, 0, size, size);
        maskCtx.globalCompositeOperation = 'source-over';
        maskCtx.fillStyle = 'rgb(255, 255, 255)';
        if (orbBranding.mode === 'text') {
          drawCustomTextMark(maskCtx, orbBranding.text ?? '', size);
        } else if (orbBranding.mode === 'svg' && svgImageRef.current) {
          const pad = size * 0.14;
          maskCtx.drawImage(svgImageRef.current, pad, pad, size - pad * 2, size - pad * 2);
        } else {
          drawDefaultRhMark(maskCtx, size);
        }

        maskCtx.globalCompositeOperation = 'source-in';
        const grad = maskCtx.createLinearGradient(size * 0.15, size * 0.15, size * 0.85, size * 0.85);
        activeRgbs.forEach((rgb, idx) => {
          grad.addColorStop(idx / Math.max(1, activeRgbs.length - 1), `rgb(${rgb[0]}, ${rgb[1]}, ${rgb[2]})`);
        });
        maskCtx.globalAlpha = isEmpty ? 0.52 : 0.44 + 0.08 * breath;
        maskCtx.fillStyle = grad;
        maskCtx.fillRect(0, 0, size, size);

        // Living shimmer puffs inside mark
        maskCtx.globalCompositeOperation = 'source-atop';
        maskCtx.globalAlpha = 1;
        for (let i = 0; i < 8; i++) {
          const px = cx + Math.cos(t * 0.8 + i * 0.9) * size * 0.24;
          const py = cy + Math.sin(t * 0.65 + i * 1.1) * size * 0.18;
          const c = activeRgbs[i % activeRgbs.length];
          const pg = maskCtx.createRadialGradient(px, py, 0, px, py, size * 0.22);
          pg.addColorStop(0, `rgba(${c[0]}, ${c[1]}, ${c[2]}, ${isEmpty ? 0.35 : 0.75})`);
          pg.addColorStop(1, 'rgba(0, 0, 0, 0)');
          maskCtx.fillStyle = pg;
          maskCtx.fillRect(0, 0, size, size);
        }

        // Pinpoint starlight sparks inside mark for Idle / Error
        if (!isEmpty) {
          for (let s = 0; s < 5; s++) {
            const sx = cx + Math.sin(t * 1.1 + s * 1.7) * size * 0.24;
            const sy = cy + Math.cos(t * 0.9 + s * 2.1) * size * 0.16;
            const sg = maskCtx.createRadialGradient(sx, sy, 0, sx, sy, 5);
            sg.addColorStop(0, `rgba(${hi[0]}, ${hi[1]}, ${hi[2]}, 0.95)`);
            sg.addColorStop(1, 'rgba(0, 0, 0, 0)');
            maskCtx.fillStyle = sg;
            maskCtx.fillRect(sx - 5, sy - 5, 10, 10);
          }
        }
        ctx.drawImage(maskCanvas, 0, 0);
      }

      if (isError) {
        ctx.fillStyle = 'rgb(220, 38, 38)';
        ctx.beginPath();
        ctx.arc(size - 20, size - 20, 10, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = 'rgb(255, 255, 255)';
        ctx.font = '800 13px "IBM Plex Sans", system-ui, sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText('!', size - 20, size - 19);
      }

      if (!reduced) {
        rafId = requestAnimationFrame(drawFrame);
      }
    };

    drawFrame(performance.now());
    return () => {
      if (rafId) cancelAnimationFrame(rafId);
    };
  }, [orbBranding.mode, orbBranding.text, orbBranding.svg, paletteRgbs, previewState]);

  const setMode = (mode: OrbBrandingMode) => {
    setSvgError(null);
    if (mode === 'default') {
      onChange({ mode: 'default', text: null, svg: null, colors: normalizedColors });
    } else if (mode === 'text') {
      onChange({ mode: 'text', text: orbBranding.text ?? '', svg: null, colors: normalizedColors });
    } else {
      onChange({ mode: 'svg', text: null, svg: orbBranding.svg ?? null, colors: normalizedColors });
    }
  };

  const handleSvgFile = async (file?: File) => {
    if (!file) return;
    setSvgError(null);
    try {
      const content = await file.text();
      const checked = validatePureGeometrySvgClient(content);
      if (!checked.ok) {
        setSvgError(checked.error);
        return;
      }
      onChange({ mode: 'svg', text: null, svg: checked.svg, colors: normalizedColors });
    } catch {
      setSvgError('Could not read the selected SVG file');
    }
  };

  const setColorAt = (index: number, raw: string) => {
    const next = [...(normalizedColors ?? [defaultPrimaryHex()])];
    next[index] = raw;
    onChange({ ...orbBranding, colors: next });
  };

  const addColorStop = () => {
    const current = normalizedColors ? [...normalizedColors] : [defaultPrimaryHex()];
    if (current.length >= 4) return;
    current.push(current.length === 1 ? defaultSecondaryHex() : rgbToHex(DEFAULT_TEAL_RGBS[current.length % DEFAULT_TEAL_RGBS.length]));
    onChange({ ...orbBranding, colors: current });
  };

  const removeColorStop = (index: number) => {
    if (!normalizedColors) return;
    const next = normalizedColors.filter((_, i) => i !== index);
    onChange({ ...orbBranding, colors: next.length > 0 ? next : null });
  };

  const resetTeal = () => {
    onChange({ ...orbBranding, colors: null });
  };

  const displayedColors = normalizedColors ?? [defaultPrimaryHex()];
  const textLen = (orbBranding.text ?? '').length;

  return (
    <section id="orb-branding" className="appearance-card appearance-orb-card" aria-labelledby="appearance-orb-heading">
      <div>
        <h2 id="appearance-orb-heading">Sidebar Orb branding</h2>
        <p className="appearance-card-note">
          Customize the sidebar status orb silhouette and nebula palette. Changes propagate to active widgets on save, reset, or revert.
        </p>
      </div>

      <div className="appearance-orb-grid">
        <div className="appearance-orb-controls">
          <div className="appearance-orb-fieldgroup">
            <span className="appearance-orb-label">Logo / Mark</span>
            <div className="appearance-orb-mode-row" role="group" aria-label="Orb mark mode">
              {MODE_OPTIONS.map(({ mode, label }) => (
                <button
                  key={mode}
                  type="button"
                  aria-pressed={orbBranding.mode === mode}
                  className={`appearance-orb-mode-btn${orbBranding.mode === mode ? ' appearance-orb-mode-btn--active' : ''}`}
                  onClick={() => setMode(mode)}
                >
                  {label}
                </button>
              ))}
            </div>

            {orbBranding.mode === 'text' && (
              <div className="appearance-orb-text-row">
                <label>
                  Custom text (1–12 characters)
                  <input
                    aria-label="Custom Orb text"
                    value={orbBranding.text ?? ''}
                    maxLength={12}
                    placeholder="e.g. ACME"
                    onChange={(e) => onChange({ mode: 'text', text: e.target.value, svg: null, colors: normalizedColors })}
                  />
                </label>
                <span className="appearance-hint">{textLen} / 12 characters</span>
              </div>
            )}

            {orbBranding.mode === 'svg' && (
              <div className="appearance-orb-fieldgroup">
                <div className="appearance-orb-svg-row">
                  <label className="appearance-upload">
                    <ImageUp size={16} aria-hidden="true" />
                    Upload SVG
                    <input
                      type="file"
                      accept=".svg,image/svg+xml"
                      aria-label="Upload pure-geometry SVG"
                      onChange={(e) => {
                        void handleSvgFile(e.target.files?.[0]);
                        e.currentTarget.value = '';
                      }}
                    />
                  </label>
                  {orbBranding.svg && (
                    <span className="appearance-hint">
                      Pure-geometry SVG loaded ({new TextEncoder().encode(orbBranding.svg).length} B)
                    </span>
                  )}
                </div>
                {svgError && (
                  <div className="appearance-error" role="alert">
                    {svgError}
                  </div>
                )}
              </div>
            )}
          </div>

          <div className="appearance-orb-fieldgroup">
            <div className="appearance-orb-colors-head">
              <span className="appearance-orb-label">Nebula Colors</span>
              <div className="appearance-orb-color-actions">
                {displayedColors.length < 4 && (
                  <button type="button" className="appearance-button appearance-button--secondary" onClick={addColorStop}>
                    <Plus size={16} aria-hidden="true" /> Add color
                  </button>
                )}
                <button type="button" className="appearance-button appearance-button--secondary" onClick={resetTeal}>
                  <RotateCcw size={16} aria-hidden="true" /> Use default RelayHall teal
                </button>
              </div>
            </div>

            <div className="appearance-orb-color-list">
              {displayedColors.map((colorVal, idx) => {
                const label = idx === 0 ? 'Primary' : idx === 1 ? 'Secondary' : `Stop ${idx + 1}`;
                const pickerHex = canonicalHexColour(colorVal) ?? (idx === 0 ? defaultPrimaryHex() : defaultSecondaryHex());
                const canRemove = normalizedColors !== null && (idx > 0 || displayedColors.length > 1);
                return (
                  <div
                    key={idx}
                    className={`appearance-orb-color-item${canRemove ? '' : ' appearance-orb-color-item--no-remove'}`}
                  >
                    <span className="appearance-orb-color-name">{label}</span>
                    <input
                      type="text"
                      aria-label={`Orb nebula ${label.toLowerCase()} hex`}
                      value={normalizedColors ? colorVal : ''}
                      placeholder={pickerHex}
                      maxLength={7}
                      onChange={(e) => setColorAt(idx, e.target.value)}
                    />
                    <input
                      type="color"
                      className="appearance-colour-picker"
                      aria-label={`Choose orb nebula ${label.toLowerCase()} color`}
                      value={pickerHex}
                      onChange={(e) => setColorAt(idx, e.target.value)}
                    />
                    {canRemove && (
                      <button
                        type="button"
                        className="appearance-orb-remove-btn"
                        aria-label={`Remove ${label.toLowerCase()} orb color`}
                        onClick={() => removeColorStop(idx)}
                      >
                        <Trash2 size={16} aria-hidden="true" />
                      </button>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        </div>

        <div className="appearance-orb-preview-panel">
          <div className="appearance-orb-canvas-frame">
            <canvas
              ref={canvasRef}
              width={180}
              height={180}
              className="appearance-orb-canvas"
              aria-label="Live Orb branding preview"
            />
          </div>
          <div className="appearance-orb-state-row" role="group" aria-label="Orb preview state">
            {PREVIEW_STATES.map(({ state, label }) => (
              <button
                key={state}
                type="button"
                aria-pressed={previewState === state}
                className={`appearance-orb-state-btn${previewState === state ? ' appearance-orb-state-btn--active' : ''}`}
                onClick={() => setPreviewState(state)}
              >
                {label}
              </button>
            ))}
          </div>
        </div>
      </div>
    </section>
  );
};
