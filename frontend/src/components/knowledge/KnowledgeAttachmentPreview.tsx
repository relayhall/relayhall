import React, { useCallback, useEffect, useState } from 'react';
import { Download, Eye, Loader2, ShieldCheck } from 'lucide-react';
import { Button } from '../Button';
import { readKnowledgeWindows } from './knowledgeRead';

export const ATTACHMENT_PREVIEW_MAX_BYTES = 8 * 1024 * 1024;
export const ATTACHMENT_DOWNLOAD_MAX_BYTES = 64 * 1024 * 1024;

export type SafeRasterMime = 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp';

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function sha256FallbackHex(bytes: Uint8Array): string {
  const bitLen = bytes.length * 8;
  const padLen = ((bytes.length + 9 + 63) >> 6) << 6;
  const buf = new Uint8Array(padLen);
  buf.set(bytes, 0);
  buf[bytes.length] = 0x80;
  const view = new DataView(buf.buffer);
  view.setUint32(padLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(padLen - 4, bitLen >>> 0, false);

  const h = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
    0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ]);
  const w = new Uint32Array(64);
  const rotr = (x: number, n: number) => (x >>> n) | (x << (32 - n));

  for (let off = 0; off < padLen; off += 64) {
    for (let i = 0; i < 16; i += 1) w[i] = view.getUint32(off + i * 4, false);
    for (let i = 16; i < 64; i += 1) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let [a, b, c, d, e, f, g, hh] = h;
    for (let i = 0; i < 64; i += 1) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (hh + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;
      hh = g; g = f; f = e; e = (d + temp1) >>> 0;
      d = c; c = b; b = a; a = (temp1 + temp2) >>> 0;
    }
    h[0] = (h[0] + a) >>> 0; h[1] = (h[1] + b) >>> 0;
    h[2] = (h[2] + c) >>> 0; h[3] = (h[3] + d) >>> 0;
    h[4] = (h[4] + e) >>> 0; h[5] = (h[5] + f) >>> 0;
    h[6] = (h[6] + g) >>> 0; h[7] = (h[7] + hh) >>> 0;
  }
  return Array.from(h, (x) => x.toString(16).padStart(8, '0')).join('');
}

export async function sha256Hex(bytes: Uint8Array, forceFallback = false): Promise<string> {
  if (!forceFallback && globalThis.crypto?.subtle?.digest) {
    try {
      const copy = new Uint8Array(bytes.byteLength);
      copy.set(bytes);
      const digest = await globalThis.crypto.subtle.digest('SHA-256', copy.buffer);
      return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
    } catch {
      // Cross-realm TypedArray/ArrayBuffer in jsdom under Node 20 falls back cleanly to pure-JS SHA-256.
    }
  }
  return sha256FallbackHex(bytes);
}

/** Sniff ONLY safe raster image magic bytes; never accepts SVG/XML/HTML or server-asserted MIME. */
export function sniffSafeRasterMime(bytes: Uint8Array): SafeRasterMime | null {
  if (bytes.length >= 8
    && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47
    && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a) {
    return 'image/png';
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg';
  }
  if (bytes.length >= 6) {
    const head6 = String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3], bytes[4], bytes[5]);
    if (head6 === 'GIF87a' || head6 === 'GIF89a') return 'image/gif';
  }
  if (bytes.length >= 12
    && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
    && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) {
    return 'image/webp';
  }
  return null;
}

export function isActiveWebPayload(bytes: Uint8Array): boolean {
  const sampleLen = Math.min(bytes.length, 512);
  let text = '';
  for (let i = 0; i < sampleLen; i += 1) text += String.fromCharCode(bytes[i]);
  const norm = text.trimStart().toLowerCase();
  return norm.startsWith('<svg')
    || norm.startsWith('<?xml')
    || norm.startsWith('<!doctype')
    || norm.startsWith('<html')
    || norm.startsWith('<script');
}

export function uint8ToBase64(bytes: Uint8Array): string {
  const CHUNK = 0x8000;
  const parts: string[] = [];
  for (let i = 0; i < bytes.length; i += CHUNK) {
    parts.push(String.fromCharCode(...bytes.subarray(i, i + CHUNK)));
  }
  return btoa(parts.join(''));
}

export function sanitizeDownloadFilename(raw?: string): string {
  const base = (raw ?? '').split(/[/\\]/).pop() ?? '';
  const cleaned = base
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^\.+/, '')
    .slice(0, 120);
  return cleaned || 'attachment.bin';
}

export interface VerifiedAttachmentResult {
  ok: true;
  bytes: Uint8Array;
  sha256: string;
  mime: SafeRasterMime | null;
  previewUrl: string | null;
  tooLargeForPreview: boolean;
  blockedActiveContent: boolean;
}

export async function verifyAndLoadAttachment(input: {
  handle: string;
  previewMaxBytes?: number;
  signal?: AbortSignal;
}): Promise<VerifiedAttachmentResult | { ok: false; error: string }> {
  const previewMaxBytes = input.previewMaxBytes ?? ATTACHMENT_PREVIEW_MAX_BYTES;
  const res = await readKnowledgeWindows({
    handle: input.handle,
    limit: ATTACHMENT_DOWNLOAD_MAX_BYTES + 1,
    signal: input.signal,
  });
  if (!res.ok) {
    return {
      ok: false,
      error: res.failure.kind === 'other' ? res.failure.failure.text : res.failure.text,
    };
  }
  if (res.continuation) {
    return { ok: false, error: 'Original attachment exceeds the 64 MiB verified download ceiling.' };
  }
  const declared = typeof res.first.sha256 === 'string' ? res.first.sha256.trim().toLowerCase() : '';
  if (!/^[0-9a-f]{64}$/.test(declared)) {
    return { ok: false, error: 'Original attachment integrity digest is missing; preview and download blocked.' };
  }
  const actual = await sha256Hex(res.bytes);
  if (actual !== declared) {
    return {
      ok: false,
      error: 'Original attachment integrity check failed (SHA-256 mismatch). Preview and download blocked.',
    };
  }
  const mime = sniffSafeRasterMime(res.bytes);
  const blockedActiveContent = mime === null && isActiveWebPayload(res.bytes);
  const tooLargeForPreview = mime !== null && res.bytes.byteLength > previewMaxBytes;
  const previewUrl = mime !== null && !tooLargeForPreview
    ? `data:${mime};base64,${uint8ToBase64(res.bytes)}`
    : null;
  return {
    ok: true,
    bytes: res.bytes,
    sha256: actual,
    mime,
    previewUrl,
    tooLargeForPreview,
    blockedActiveContent,
  };
}

type PreviewState =
  | { status: 'idle' }
  | { status: 'loading' }
  | { status: 'failed'; error: string }
  | { status: 'ready'; result: VerifiedAttachmentResult };

export const KnowledgeAttachmentPreview: React.FC<{
  originalHandle?: string;
  derivedText?: string | null;
  filename?: string;
  autoLoad?: boolean;
  previewMaxBytes?: number;
}> = ({ originalHandle, derivedText, filename, autoLoad = false, previewMaxBytes }) => {
  const [state, setState] = useState<PreviewState>({ status: 'idle' });
  const safeName = sanitizeDownloadFilename(filename);

  const loadOriginal = useCallback(async (signal?: AbortSignal) => {
    if (!originalHandle) return;
    setState({ status: 'loading' });
    try {
      const outcome = await verifyAndLoadAttachment({ handle: originalHandle, previewMaxBytes, signal });
      if (signal?.aborted) return;
      if (!outcome.ok) {
        setState({ status: 'failed', error: outcome.error });
        return;
      }
      setState({ status: 'ready', result: outcome });
    } catch {
      if (!signal?.aborted) {
        setState({ status: 'failed', error: 'Could not verify the original attachment just now.' });
      }
    }
  }, [originalHandle, previewMaxBytes]);

  useEffect(() => {
    setState({ status: 'idle' });
    if (!originalHandle || !autoLoad) return undefined;
    const controller = new AbortController();
    void loadOriginal(controller.signal);
    return () => controller.abort();
  }, [originalHandle, autoLoad, loadOriginal]);

  if (!originalHandle) return null;

  const triggerDownload = () => {
    if (state.status !== 'ready') return;
    const copy = new Uint8Array(state.result.bytes.byteLength);
    copy.set(state.result.bytes);
    const blob = new Blob([copy], { type: 'application/octet-stream' });
    const url = URL.createObjectURL(blob);
    try {
      const link = document.createElement('a');
      link.href = url;
      link.download = safeName;
      link.rel = 'noopener';
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
    } finally {
      URL.revokeObjectURL(url);
    }
  };

  return (
    <section className="knowledge-attachment-preview" aria-label="Original attachment">
      <div className="knowledge-attachment-head">
        <h3>Original attachment</h3>
        <div className="knowledge-attachment-actions">
          {state.status !== 'ready' && (
            <Button
              variant="secondary"
              size="compact"
              icon={state.status === 'loading' ? <Loader2 className="axm-spin" size={16} aria-hidden="true" /> : <Eye size={16} aria-hidden="true" />}
              disabled={state.status === 'loading'}
              onClick={() => void loadOriginal()}
            >
              {state.status === 'loading' ? 'Verifying original…' : 'Verify & preview original'}
            </Button>
          )}
          {state.status === 'ready' && (
            <Button
              variant="secondary"
              size="compact"
              icon={<Download size={16} aria-hidden="true" />}
              onClick={triggerDownload}
            >
              Download verified original ({safeName})
            </Button>
          )}
        </div>
      </div>

      {derivedText && (
        <div className="knowledge-attachment-derived-wrap">
          <p className="knowledge-reader-meta">Derived text window (plain text)</p>
          <pre className="knowledge-attachment-derived">{derivedText}</pre>
        </div>
      )}

      {state.status === 'failed' && (
        <p className="knowledge-attachment-error" role="alert">{state.error}</p>
      )}

      {state.status === 'ready' && (
        <div className="knowledge-attachment-verified">
          <p className="knowledge-attachment-badge">
            <ShieldCheck size={16} aria-hidden="true" />
            <span>SHA-256 verified ({state.result.bytes.byteLength} bytes): </span>
            <code className="knowledge-reader-digest">{state.result.sha256}</code>
          </p>
          {state.result.previewUrl && (
            <img
              className="knowledge-attachment-image"
              src={state.result.previewUrl}
              alt={`Verified attachment preview for ${safeName}`}
            />
          )}
          {state.result.tooLargeForPreview && (
            <p className="knowledge-reader-meta">
              Raster image exceeds the 8 MiB inline preview limit; use the verified download above.
            </p>
          )}
          {state.result.blockedActiveContent && (
            <p className="knowledge-reader-meta">
              Active SVG or HTML content cannot be previewed inline under Content-Security-Policy.
            </p>
          )}
          {!state.result.previewUrl && !state.result.tooLargeForPreview && !state.result.blockedActiveContent && (
            <p className="knowledge-reader-meta">
              Binary attachment verified; no inline raster preview applies to this format.
            </p>
          )}
        </div>
      )}
    </section>
  );
};
