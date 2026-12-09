// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import axe from 'axe-core';
import {
  ATTACHMENT_PREVIEW_MAX_BYTES,
  KnowledgeAttachmentPreview,
  sanitizeDownloadFilename,
  sha256Hex,
  sniffSafeRasterMime,
} from './KnowledgeAttachmentPreview';
import { KnowledgePage } from '../../pages/KnowledgePage';
import { authenticatedFetch } from '../../utils/auth';

vi.mock('../../utils/auth', () => ({ authenticatedFetch: vi.fn() }));
vi.setConfig({ testTimeout: 30000 });

const pngMagic = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01, 0x02, 0x03]);
const respond = (status: number, body: unknown) => ({ ok: status >= 200 && status < 300, status, json: async () => body } as Response);
const toB64 = (bytes: Uint8Array) => btoa(Array.from(bytes, (b) => String.fromCharCode(b)).join(''));

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.restoreAllMocks();
});

describe('KnowledgeAttachmentPreview helpers', () => {
  it('computes identical SHA-256 via WebCrypto and pure-JS fallback', async () => {
    const sample = new TextEncoder().encode('abc');
    expect(await sha256Hex(sample, true)).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    expect(await sha256Hex(sample, false)).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  });

  it('sniffs ONLY safe raster formats and rejects SVG/HTML/unknown headers', () => {
    expect(sniffSafeRasterMime(pngMagic)).toBe('image/png');
    expect(sniffSafeRasterMime(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]))).toBe('image/jpeg');
    expect(sniffSafeRasterMime(new TextEncoder().encode('GIF89a...'))).toBe('image/gif');
    expect(sniffSafeRasterMime(new TextEncoder().encode('RIFF\x00\x00\x00\x00WEBP'))).toBe('image/webp');
    expect(sniffSafeRasterMime(new TextEncoder().encode('<svg onload=alert(1)>'))).toBeNull();
    expect(sniffSafeRasterMime(new TextEncoder().encode('<?xml version="1.0"?><svg/>'))).toBeNull();
    expect(sniffSafeRasterMime(new TextEncoder().encode('<!DOCTYPE html><script>x</script>'))).toBeNull();
  });

  it('sanitizes download filenames against traversal and special chars', () => {
    expect(sanitizeDownloadFilename('../../etc/passwd\n.png')).toBe('passwd-.png');
    expect(sanitizeDownloadFilename('....')).toBe('attachment.bin');
    expect(sanitizeDownloadFilename('invoice 4711.png')).toBe('invoice-4711.png');
  });
});

describe('KnowledgeAttachmentPreview component (F14-ATTACH)', () => {
  it('renders nothing when originalHandle is omitted', () => {
    const { container } = render(<KnowledgeAttachmentPreview derivedText="plain derived text" />);
    expect(container.firstChild).toBeNull();
  });

  it('joins serial byte windows, verifies SHA-256, renders safe raster data URL, downloads safely, and passes axe', async () => {
    const digest = await sha256Hex(pngMagic, true);
    const part1 = pngMagic.slice(0, 6);
    const part2 = pngMagic.slice(6);
    const createdBlobs: Blob[] = [];
    const createUrlSpy = vi.fn((blob: Blob) => { createdBlobs.push(blob); return 'blob:verified-test-url'; });
    const revokeUrlSpy = vi.fn();
    Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: createUrlSpy });
    Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: revokeUrlSpy });

    let call = 0;
    vi.mocked(authenticatedFetch).mockImplementation(async () => {
      call += 1;
      if (call === 1) {
        return respond(200, {
          status: 'content', sha256: digest, content_base64: toB64(part1), continuation: 'c2',
          offset: 0, byteLength: part1.length, totalBytes: pngMagic.length, truncated: true,
        });
      }
      return respond(200, {
        status: 'content', sha256: digest, content_base64: toB64(part2),
        offset: part1.length, byteLength: part2.length, totalBytes: pngMagic.length, truncated: false,
      });
    });

    const { container } = render(
      <KnowledgeAttachmentPreview
        originalHandle="kh.orig.handle"
        derivedText={'<script>alert(1)</script>Derived speech text'}
        filename="../../scan.png"
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Verify & preview original' }));

    const img = await screen.findByRole('img', { name: 'Verified attachment preview for scan.png' });
    expect(img.getAttribute('src')).toMatch(/^data:image\/png;base64,/);
    expect(screen.getByText(/SHA-256 verified/i)).toBeTruthy();
    expect(container.querySelector('script')).toBeNull();
    expect(container.querySelector('pre')?.textContent).toBe('<script>alert(1)</script>Derived speech text');

    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
    const dlBtn = screen.getByRole('button', { name: /Download verified original \(scan\.png\)/ });
    fireEvent.click(dlBtn);
    expect(clickSpy).toHaveBeenCalledTimes(1);
    expect(createUrlSpy).toHaveBeenCalledTimes(1);
    const blobArg = createdBlobs[0];
    expect(blobArg.type).toBe('application/octet-stream');
    expect(blobArg.size).toBe(pngMagic.length);
    expect(revokeUrlSpy).toHaveBeenCalledWith('blob:verified-test-url');

    const results = await axe.run(container, { rules: { 'color-contrast': { enabled: false } }, resultTypes: ['violations'] });
    expect(results.violations).toEqual([]);
  });

  it('refuses preview and download cleanly when client SHA-256 mismatches server digest', async () => {
    const createUrlSpy = vi.fn();
    Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: createUrlSpy });
    vi.mocked(authenticatedFetch).mockResolvedValue(
      respond(200, { status: 'content', sha256: '0'.repeat(64), content_base64: toB64(pngMagic), byteLength: pngMagic.length, truncated: false }),
    );

    render(<KnowledgeAttachmentPreview originalHandle="kh.tampered" filename="bad.png" autoLoad />);
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toMatch(/SHA-256 mismatch/);
    expect(screen.queryByRole('img')).toBeNull();
    expect(screen.queryByRole('button', { name: /Download verified original/ })).toBeNull();
    expect(createUrlSpy).not.toHaveBeenCalled();
  });

  it('blocks inline SVG and HTML active payloads even when named .png', async () => {
    const svg = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"></svg>');
    const digest = await sha256Hex(svg, true);
    vi.mocked(authenticatedFetch).mockResolvedValue(
      respond(200, { status: 'content', sha256: digest, content_base64: toB64(svg), byteLength: svg.length, truncated: false }),
    );
    const { container } = render(<KnowledgeAttachmentPreview originalHandle="kh.svg" filename="fake.png" autoLoad />);
    await screen.findByText(/Active SVG or HTML content cannot be previewed inline/i);
    expect(container.querySelector('img')).toBeNull();
    expect(container.querySelector('svg[onload]')).toBeNull();
  });

  it('blocks inline data: URL preview when raster image exceeds 8 MiB ceiling while permitting verified download', async () => {
    expect(ATTACHMENT_PREVIEW_MAX_BYTES).toBe(8 * 1024 * 1024);
    const digest = await sha256Hex(pngMagic, true);
    vi.mocked(authenticatedFetch).mockResolvedValue(
      respond(200, { status: 'content', sha256: digest, content_base64: toB64(pngMagic), byteLength: pngMagic.length, truncated: false }),
    );
    const { container } = render(
      <KnowledgeAttachmentPreview originalHandle="kh.huge" filename="huge.png" previewMaxBytes={4} autoLoad />,
    );
    await screen.findByText(/exceeds the 8 MiB inline preview limit/i);
    expect(container.querySelector('img')).toBeNull();
    expect(screen.getByRole('button', { name: /Download verified original/ })).toBeTruthy();
  });

  it('renders Preview original attachment button on KnowledgePage ONLY when hit.original is present', async () => {
    const digest = await sha256Hex(pngMagic, true);
    const fetchedHandles: string[] = [];
    vi.mocked(authenticatedFetch).mockImplementation(async (input) => {
      const url = new URL(String(input), 'http://board.invalid');
      if (url.pathname === '/api/principals/me') return respond(200, { principal: { id: 'p-1', kind: 'human', handle: 'holder', status: 'active' } });
      if (url.pathname === '/api/knowledge-sources') {
        return respond(200, { sources: [{ id: 's-1', name: 'KF', categories: ['kf:shared', 'kf:attachment'], claimsMode: 'asserted' }] });
      }
      if (url.pathname === '/api/knowledge-queries') {
        return respond(200, {
          coverage: { consulted: ['s-1'], answered: ['s-1'], timedOut: [], unavailable: [], refusedBySource: [], refusedByPolicy: [], skipped: [], truncatedResults: [], invalidResults: [], searchedCategories: [{ id: 's-1', categories: ['kf:shared', 'kf:attachment'] }], archive: { included: false, declaredBy: [] } },
          groups: [{
            sourceId: 's-1', sourceSlug: 'kf',
            results: [
              { handle: 'h.plain', title: 'Plain note', snippet: 'No attachment here', contentKind: 'docs', category: 'kf:shared', compartment: { id: 'c1', label: 'Shared' }, score: 0.9 },
              { handle: 'h.drv', original: 'h.att.orig', title: 'scan.png', snippet: 'OCR derived text', contentKind: 'docs', category: 'kf:attachment', compartment: { id: 'c1', label: 'Shared' }, score: 0.8 },
            ],
          }],
          auditRef: 'a-1',
        });
      }
      if (url.pathname === '/api/knowledge-contents') {
        const h = url.searchParams.get('handle');
        if (h) fetchedHandles.push(h);
        if (h === 'h.att.orig') {
          return respond(200, { status: 'content', sha256: digest, content_base64: toB64(pngMagic), byteLength: pngMagic.length, totalBytes: pngMagic.length, truncated: false });
        }
        return respond(200, { status: 'content', sha256: digest, content_base64: toB64(new TextEncoder().encode('OCR derived text')), byteLength: 16, totalBytes: 16, truncated: false, provenance: { sourceId: 's-1', compartment: { id: 'c1', label: 'Shared' }, contentKind: 'docs', category: 'kf:attachment' }, retrieval: { status: 'complete', reasons: [] } });
      }
      return respond(404, {});
    });

    const { container } = render(<KnowledgePage />);
    await waitFor(() => expect((screen.getByRole('button', { name: 'Search' }) as HTMLButtonElement).disabled).toBe(false));
    const box = screen.getByLabelText('Search knowledge');
    fireEvent.change(box, { target: { value: 'invoice' } });
    fireEvent.submit(box.closest('form')!);

    await screen.findByText('Plain note');
    const previewBtns = screen.getAllByRole('button', { name: /Preview original attachment:/ });
    expect(previewBtns).toHaveLength(1);
    expect(previewBtns[0].getAttribute('aria-label')).toContain('scan.png');

    fireEvent.click(previewBtns[0]);
    const img = await screen.findByRole('img', { name: 'Verified attachment preview for scan.png' });
    expect(img.getAttribute('src')).toMatch(/^data:image\/png;base64,/);
    expect(fetchedHandles).toContain('h.drv');
    expect(fetchedHandles).toContain('h.att.orig');
    const axeRes = await axe.run(container, { rules: { 'color-contrast': { enabled: false } }, resultTypes: ['violations'] });
    expect(axeRes.violations).toEqual([]);
  });
});
