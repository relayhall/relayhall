// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import axe from 'axe-core';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SkillVersion } from '../../types/skill';
import { authenticatedFetch } from '../../utils/auth';
import { SkillDraftFilesSection, SkillFilesPanel, validateSkillRelPathClient } from './SkillFilesPanel';

vi.mock('../../utils/auth', () => ({ authenticatedFetch: vi.fn() }));

vi.setConfig({ testTimeout: 30_000 });

const SKILL_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

const baseVersion = (overrides: Partial<SkillVersion> = {}): SkillVersion => ({
  id: 'vvvvvvvv-vvvv-4vvv-8vvv-vvvvvvvvvvvv',
  skill_id: SKILL_ID,
  version: 2,
  content_sha256: 'c'.repeat(64),
  bundle_sha256: 'b'.repeat(64),
  file_count: 2,
  total_file_bytes: 120,
  description: 'Bitwarden Safe CLI',
  category: 'security',
  tags: [],
  config: {},
  provenance: 'human-authored',
  source_uri: null,
  created_by_principal_id: '11111111-1111-4111-8111-111111111111',
  created_at: '2026-12-08T00:00:00Z',
  status: 'review',
  status_note: null,
  status_changed_at: '2026-12-08T00:00:00Z',
  files: [
    { path: 'bw-safe.js', sha256: '1'.repeat(64), byteSize: 80, mime: 'application/javascript', executable: false },
    { path: 'scripts/install.sh', sha256: '2'.repeat(64), byteSize: 40, mime: 'text/x-shellscript', executable: true },
  ],
  ...overrides,
});

describe('SkillFilesPanel (E1514)', () => {
  beforeEach(() => {
    vi.mocked(authenticatedFetch).mockReset();
  });
  afterEach(() => cleanup());

  it('omits the folder panel cleanly for 0-file single-SKILL.md versions', () => {
    const { container } = render(
      <SkillFilesPanel skillId={SKILL_ID} version={baseVersion({ file_count: 0, total_file_bytes: 0, files: [] })} />,
    );
    expect(container.firstChild).toBeNull();
  });

  it('renders folder tree, file-only diff notice, inline script preview, and passes axe', async () => {
    vi.mocked(authenticatedFetch).mockResolvedValueOnce(
      new Response('#!/usr/bin/env bash\necho bitwarden-safe\n', { status: 200 }),
    );
    const prev = baseVersion({
      version: 1,
      status: 'published',
      file_count: 1,
      files: [{ path: 'bw-safe.js', sha256: '1'.repeat(64), byteSize: 80, mime: 'application/javascript', executable: false }],
    });
    const { container } = render(
      <SkillFilesPanel skillId={SKILL_ID} version={baseVersion()} compareWith={prev} />,
    );
    expect(screen.getByText(/Files \(2\)/)).toBeInTheDocument();
    expect(screen.getByText(/SKILL\.md unchanged — file bundle updated/i)).toBeInTheDocument();
    expect(screen.getByText('scripts/')).toBeInTheDocument();
    expect(screen.getByText('+x')).toBeInTheDocument();
    expect(screen.getByText('Added')).toBeInTheDocument();

    const previewButtons = screen.getAllByRole('button', { name: 'Preview' });
    await userEvent.click(previewButtons[1]);
    await waitFor(() => expect(screen.getByText(/echo bitwarden-safe/)).toBeInTheDocument());

    const results = await axe.run(container);
    expect(results.violations).toEqual([]);
  });

  it('stages multipart blob uploads via POST /skills/:id/blobs and toggles executable flag', async () => {
    vi.mocked(authenticatedFetch).mockResolvedValueOnce(
      new Response(JSON.stringify({ success: true, blob: { sha256: 'f'.repeat(64), byteSize: 15, mime: 'text/x-shellscript' } }), { status: 201 }),
    );
    const onChange = vi.fn();
    render(<SkillDraftFilesSection skillId={SKILL_ID} files={[]} onChange={onChange} />);

    const input = screen.getByLabelText('Choose files to attach') as HTMLInputElement;
    const file = new File(['#!/bin/sh\necho ok'], 'install.sh', { type: 'text/x-shellscript' });
    await userEvent.upload(input, file);

    await waitFor(() => {
      expect(onChange).toHaveBeenCalledWith([
        { path: 'install.sh', sha256: 'f'.repeat(64), byteSize: 15, mime: 'text/x-shellscript', executable: true },
      ]);
    });
  });

  it('flags invalid and duplicate companion paths inline beside the filename input', async () => {
    expect(validateSkillRelPathClient('my guide.md')).toMatch(/cannot contain spaces/i);
    expect(validateSkillRelPathClient('../secret.txt')).toMatch(/\.\./);
    expect(validateSkillRelPathClient('SKILL.md')).toMatch(/SKILL\.md/i);
    expect(validateSkillRelPathClient('scripts/install.sh')).toBeNull();

    const onChange = vi.fn();
    render(
      <SkillDraftFilesSection
        skillId={SKILL_ID}
        files={[
          { path: 'my guide.md', sha256: '1'.repeat(64), byteSize: 42, mime: 'text/markdown', executable: false },
          { path: 'scripts/run.sh', sha256: '2'.repeat(64), byteSize: 20, mime: 'text/x-shellscript', executable: true },
        ]}
        onChange={onChange}
      />,
    );

    const firstInput = screen.getByLabelText('Companion file path 1') as HTMLInputElement;
    expect(firstInput).toHaveAttribute('aria-invalid', 'true');
    expect(firstInput).toHaveAccessibleDescription(/cannot contain spaces/i);
    expect(screen.getByLabelText('Companion file path 2')).not.toHaveAttribute('aria-invalid', 'true');
  });
});
