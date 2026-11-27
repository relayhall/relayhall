import React, { useCallback, useEffect, useState } from 'react';
import { Button } from '../Button';
import { StepUpDialog } from '../access/StepUpDialog';
import { authenticatedFetch } from '../../utils/auth';
import { formatDateTime } from '../../utils/dateFormat';
import './LinkedChatIdentitiesPanel.css';

const API_BASE = import.meta.env.VITE_API_BASE_URL || '/api';

interface PlatformLinkView {
  id: string;
  platformProvider: string | null;
  workspaceId: string | null;
  externalUserId: string | null;
  externalHandleHint: string | null;
  state: string;
  establishedAt: string;
  lastSeenAt: string | null;
  revokedAt: string | null;
}

export const LinkedChatIdentitiesPanel: React.FC = () => {
  const [links, setLinks] = useState<PlatformLinkView[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [pendingUnlink, setPendingUnlink] = useState<PlatformLinkView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const loadLinks = useCallback(async () => {
    try {
      const res = await authenticatedFetch(`${API_BASE}/identity-links/platform/me`);
      if (!res.ok) {
        setLoaded(true);
        return;
      }
      const data = await res.json().catch(() => ({}));
      setLinks(Array.isArray(data.links) ? data.links as PlatformLinkView[] : []);
    } catch {
      // Non-fatal in minimal test fixtures
    } finally {
      setLoaded(true);
    }
  }, []);

  useEffect(() => { void loadLinks(); }, [loadLinks]);

  const confirmUnlink = async (stepUpToken: string) => {
    if (!pendingUnlink) return;
    setError(null); setNotice(null);
    const res = await authenticatedFetch(`${API_BASE}/identity-links/platform/me/${encodeURIComponent(pendingUnlink.id)}`, {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ stepUpToken, reason: 'self unlink from connections' }),
    });
    const data = await res.json().catch(() => ({}));
    setPendingUnlink(null);
    if (!res.ok) {
      setError(data.message || data.error || 'Could not unlink chat identity');
      return;
    }
    setNotice('Chat identity unlinked and all gateway sessions revoked.');
    await loadLinks();
  };

  if (!loaded) return null;

  return (
    <section className="gwi-panel" aria-labelledby="gwi-heading">
      <div className="gwi-header">
        <h2 id="gwi-heading">Linked Chat Identities</h2>
        <p className="gwi-subtitle">
          External chat identities linked to your account for Messaging Gateway verification and OBO calls.
        </p>
      </div>
      {notice && <p className="gwi-note" role="status">{notice}</p>}
      {error && <p className="gwi-error" role="alert">{error}</p>}
      {links.length === 0 ? (
        <p className="gwi-note">No external chat identities are currently linked to this account.</p>
      ) : (
        <ul className="gwi-list">
          {links.map((link) => (
            <li key={link.id} className="gwi-item">
              <div className="gwi-meta">
                <strong>{link.platformProvider ?? 'chat'}: {link.externalHandleHint ?? link.externalUserId}</strong>
                <span>Workspace: {link.workspaceId} · State: {link.state}</span>
                <span>
                  Linked {formatDateTime(link.establishedAt, link.establishedAt)}
                  {link.lastSeenAt ? ` · Last active ${formatDateTime(link.lastSeenAt, link.lastSeenAt)}` : ''}
                </span>
              </div>
              <Button type="button" variant="danger" size="compact" onClick={() => setPendingUnlink(link)}>
                Unlink
              </Button>
            </li>
          ))}
        </ul>
      )}
      {pendingUnlink && (
        <StepUpDialog
          action="gateway.identity.unlink"
          targetId={pendingUnlink.id}
          description={`Unlink ${pendingUnlink.platformProvider ?? 'chat'} user ${pendingUnlink.externalHandleHint ?? pendingUnlink.externalUserId}.`}
          onToken={(token) => { void confirmUnlink(token); }}
          onCancel={() => setPendingUnlink(null)}
        />
      )}
    </section>
  );
};
