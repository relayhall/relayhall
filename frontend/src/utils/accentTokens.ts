/**
 * The deployment accent drives the WHOLE accent family (E803 item 2).
 *
 * A Theme binds its accent tokens from one teal ramp: `--accent-color`,
 * `--accent-hover`, `--accent-active`, `--accent-soft`, `--text-accent` and
 * `--focus-ring-color`, plus `--text-on-fill`, the ink on accent fills
 * (`--border-accent` and `--glow-accent` reference the first ones and follow
 * by themselves). A custom accent used to replace `--accent-color` alone, so a
 * filled button turned to the deployment colour while every accent label,
 * link, chip, tab underline and focus ring stayed teal.
 *
 * This module derives the rest of the family from the custom accent, against
 * the Theme it lands in, and keeps every derived token inside the pairs the
 * contrast matrix (docs/design-system.md section 4) declares for it:
 *
 *   --text-accent       text (4.5:1) on --bg-surface, and here also on
 *                       --bg-app, --bg-elevated and the accent's soft fill
 *   --accent-hover      ui (3:1) on --bg-surface; its on-fill ink at 4.5:1
 *   --accent-active     the same two pairs as the hover step
 *   (both steps)        distinct from the accent and from each other by at
 *                       least STEP_DISTINCT, wherever the pairs above allow
 *   --focus-ring-color  ui (3:1) on --bg-app and --bg-surface, composited
 *   --text-on-fill      the better of the Theme's two inks, by contrast
 *
 * The derivation only ever moves a colour along the line between the accent
 * and one of the Theme's own grounds (its primary text or its app
 * background), so the hue stays the deployment's and the far end is a
 * colour the matrix already proves. No colour is written as a literal here:
 * every input is read from the cascade.
 */

export interface AccentGround {
  /** The Theme's grounds and text ink, as resolved #rrggbb colours. */
  bgApp: string;
  bgSurface: string;
  bgElevated: string;
  textPrimary: string;
  /** The two on-fill inks the palette offers (white and slate-900). */
  lightInk: string;
  darkInk: string;
  /** The Theme's own alpha for the soft fill and the focus ring (0..1). */
  softAlpha: number;
  ringAlpha: number;
}

/** The accent-family tokens this module writes, in one place. */
export const DERIVED_ACCENT_TOKENS = [
  '--text-on-fill',
  '--text-accent',
  '--accent-hover',
  '--accent-active',
  '--accent-soft',
  '--border-accent',
  '--focus-ring-color',
] as const;

type Rgb = [number, number, number];

const HEX = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i;
/** What the cascade and this module write: #rgb, #rrggbb or #rrggbbaa. */
const HEX_ANY = /^#([0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i;
const RGB_FUNCTION = /^rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)(?:[\s,/]+([\d.]+%?))?\s*\)$/i;

export function isAccentHex(value: unknown): value is string {
  return typeof value === 'string' && HEX.test(value.trim());
}

/** #rgb / #rrggbb / #rrggbbaa / rgb() / rgba() to channels and alpha; null otherwise. */
export function parseColour(value: string | null | undefined): { rgb: Rgb; alpha: number } | null {
  const text = (value ?? '').trim();
  if (HEX_ANY.test(text)) {
    const long = text.length === 4 ? text.slice(1).split('').map((c) => c + c).join('') : text.slice(1);
    const alpha = long.length === 8 ? parseInt(long.slice(6, 8), 16) / 255 : 1;
    return { rgb: [0, 2, 4].map((at) => parseInt(long.slice(at, at + 2), 16)) as Rgb, alpha };
  }
  const match = RGB_FUNCTION.exec(text);
  if (!match) return null;
  const rgb = [match[1], match[2], match[3]].map((part) => Math.max(0, Math.min(255, Math.round(Number(part))))) as Rgb;
  let alpha = 1;
  if (match[4] !== undefined) alpha = match[4].endsWith('%') ? Number(match[4].slice(0, -1)) / 100 : Number(match[4]);
  if (rgb.some((channel) => !Number.isFinite(channel)) || !Number.isFinite(alpha)) return null;
  return { rgb, alpha: Math.max(0, Math.min(1, alpha)) };
}

function toHex([r, g, b]: Rgb, alpha = 1): string {
  const pair = (n: number) => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, '0');
  return '#' + pair(r) + pair(g) + pair(b) + (alpha < 1 ? pair(alpha * 255) : '');
}

function rgbOf(colour: string): Rgb {
  const parsed = parseColour(colour);
  if (!parsed) throw new Error('not a colour');
  return parsed.rgb;
}

function luminance([r, g, b]: Rgb): number {
  const linear = [r, g, b].map((channel) => {
    const value = channel / 255;
    return value <= 0.04045 ? value / 12.92 : Math.pow((value + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * linear[0] + 0.7152 * linear[1] + 0.0722 * linear[2];
}

/** WCAG contrast ratio of two colours given as hex / rgb() strings. */
export function contrastOf(a: string, b: string): number {
  return contrastRatio(rgbOf(a), rgbOf(b));
}

function contrastRatio(a: Rgb, b: Rgb): number {
  const [high, low] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (high + 0.05) / (low + 0.05);
}

function mix(from: Rgb, to: Rgb, amount: number): Rgb {
  return [0, 1, 2].map((i) => from[i] + (to[i] - from[i]) * amount) as Rgb;
}

/** `over` painted at `alpha` on `under`, the way the contrast gate composites. */
export function compositeOver(over: string, under: string): string {
  const top = parseColour(over);
  if (!top) throw new Error('not a colour');
  return toHex(mix(rgbOf(under), top.rgb, top.alpha));
}

/** Rounded to whole channels, the way the colour is actually written. */
function settle(colour: Rgb): Rgb {
  return colour.map((channel) => Math.round(channel)) as Rgb;
}

/** The fill steps are searched finely: for some accents the band both fill pairs allow is narrow. */
const FILL_STEPS = Array.from({ length: 101 }, (_, i) => i / 100);

/**
 * The least contrast ratio between two neighbouring fill states (the accent,
 * its hover step and its active step). A step equal to the accent, or to the
 * other step, gives a pointer or a press no visible feedback: a dark accent
 * such as a deep red in relay-dark once got the same colour for all three,
 * because the first candidate that held both contrast pairs was the accent
 * itself. The contrast pairs always come first; distinctness is chosen within
 * them.
 */
export const STEP_DISTINCT = 1.08;

/**
 * The derived accent family for `accent` in the Theme `ground` describes, or
 * null when there is no ground or the accent is not a #rgb / #rrggbb colour
 * (a half-typed draft).
 */
export function deriveAccentTokens(accent: string, ground: AccentGround | null): Record<string, string> | null {
  if (!ground || !isAccentHex(accent)) return null;
  const base = rgbOf(accent.trim());
  const app = rgbOf(ground.bgApp);
  const surface = rgbOf(ground.bgSurface);
  const elevated = rgbOf(ground.bgElevated);
  const text = rgbOf(ground.textPrimary);
  const light = rgbOf(ground.lightInk);
  const dark = rgbOf(ground.darkInk);

  // Ink on the accent's fills: whichever clears more (the server floor
  // guarantees at least one clears 4.5:1 on the accent itself).
  const ink = contrastRatio(base, light) >= contrastRatio(base, dark) ? light : dark;
  // Hover and active prefer to move AWAY from that ink, so the ink gains.
  const away = contrastRatio(app, ink) >= contrastRatio(text, ink) ? app : text;
  const toward = away === app ? text : app;

  const soft = settle(mix(surface, base, ground.softAlpha));

  // Text tier: the accent itself when it already reads as text on every
  // ground, otherwise the first step towards the Theme's own text ink that
  // does. The far end is --text-primary, which the matrix already proves.
  const textGrounds = [surface, app, elevated, soft];
  const readsAsText = (c: Rgb) => textGrounds.every((g) => contrastRatio(c, g) >= 4.5);
  const textAccent = FILL_STEPS.map((t) => settle(mix(base, text, t))).find(readsAsText) ?? text;

  const borderGrounds = [surface, app, elevated];
  const readsAsUiBorder = (c: Rgb) => borderGrounds.every((g) => contrastRatio(c, g) >= 3);
  const borderAccent = FILL_STEPS.map((t) => settle(mix(base, text, t))).find(readsAsUiBorder) ?? text;

  // A hover or active step: ink at 4.5:1 on it and 3:1 against the surface,
  // and distinct from the fill states it follows (STEP_DISTINCT). When no
  // candidate holds both pairs at that distance, the step still differs from
  // them if any candidate allows it; the contrast pairs are never traded.
  const fillStep = (preferred: number, neighbours: Rgb[]): Rgb => {
    const ok = (c: Rgb) => contrastRatio(ink, c) >= 4.5 && contrastRatio(c, surface) >= 3;
    const distinct = (c: Rgb) => neighbours.every((other) => contrastRatio(c, other) >= STEP_DISTINCT);
    const differs = (c: Rgb) => neighbours.every((other) => toHex(other) !== toHex(c));
    const candidates = [preferred, preferred / 2].map((t) => settle(mix(base, away, t)))
      .concat(FILL_STEPS.map((t) => settle(mix(base, toward, t))))
      .concat(FILL_STEPS.map((t) => settle(mix(base, away, t))));
    return candidates.find((c) => ok(c) && distinct(c))
      ?? candidates.find((c) => ok(c) && differs(c))
      ?? candidates.find(ok)
      ?? settle(mix(base, away, preferred));
  };
  const hover = fillStep(0.15, [base]);
  const active = fillStep(0.3, [base, hover]);

  // Focus ring: the text tier at the Theme's ring alpha, raised until it
  // clears 3:1 against both grounds it is declared on.
  let ringAlpha = ground.ringAlpha;
  const ringOk = (alpha: number) => [app, surface].every((g) => contrastRatio(settle(mix(g, textAccent, Math.round(alpha * 255) / 255)), g) >= 3);
  while (ringAlpha < 1 && !ringOk(ringAlpha)) ringAlpha = Math.min(1, ringAlpha + 0.05);

  return {
    '--text-on-fill': toHex(ink),
    '--text-accent': toHex(textAccent),
    '--accent-hover': toHex(hover),
    '--accent-active': toHex(active),
    '--accent-soft': toHex(base, ground.softAlpha),
    '--border-accent': toHex(borderAccent),
    '--focus-ring-color': toHex(textAccent, ringAlpha),
  };
}

/**
 * Read the Theme's grounds from a computed style. Returns null when the
 * stylesheet is not applied (jsdom, a detached node), so callers fall back to
 * writing the accent alone, as before.
 */
export function readAccentGround(style: CSSStyleDeclaration | null | undefined): AccentGround | null {
  if (!style) return null;
  const solid = (name: string) => {
    const parsed = parseColour(style.getPropertyValue(name));
    return parsed ? toHex(parsed.rgb) : null;
  };
  const alphaOf = (name: string) => parseColour(style.getPropertyValue(name))?.alpha ?? null;
  const bgApp = solid('--bg-app');
  const bgSurface = solid('--bg-surface');
  const bgElevated = solid('--bg-elevated');
  const textPrimary = solid('--text-primary');
  const lightInk = solid('--white');
  const darkInk = solid('--slate-900');
  const softAlpha = alphaOf('--accent-soft');
  const ringAlpha = alphaOf('--focus-ring-color');
  if (!bgApp || !bgSurface || !bgElevated || !textPrimary || !lightInk || !darkInk || softAlpha === null || ringAlpha === null) {
    return null;
  }
  return { bgApp, bgSurface, bgElevated, textPrimary, lightInk, darkInk, softAlpha, ringAlpha };
}
