import './BlueprintReferencesPanel.css';

export interface BlueprintReferencesPanelProps {
  references: ReadonlyArray<Record<string, unknown>>;
}

function formatReferenceKind(kind: string): string {
  if (kind === 'principal') return 'Principal';
  if (kind === 'service') return 'Connector';
  if (kind === 'personality') return 'Personality';
  if (kind === 'skill') return 'Skill';
  if (kind === 'report') return 'Report';
  if (kind === 'tool') return 'Tool';
  return kind;
}

export function BlueprintReferencesPanel({ references }: BlueprintReferencesPanelProps) {
  return (
    <section className="blueprint-references-panel" aria-label="This Blueprint needs">
      <h2>This Blueprint needs</h2>
      {references.length === 0 ? (
        <p className="blueprint-references-empty">
          No fixed Principal, Personality, or Connector references required yet.
        </p>
      ) : (
        <ul className="blueprint-references-list">
          {references.map((ref, idx) => {
            const kind = String(ref.kind ?? 'reference');
            const name = String(ref.name ?? '');
            const requirement = String(ref.requirement ?? 'required');
            const minVersion = ref.minVersion;
            const sha = typeof ref.descriptorSha256 === 'string' ? ref.descriptorSha256 : null;
            const usedBy = Array.isArray(ref.usedBy) ? ref.usedBy.map(String).filter(Boolean) : [];
            return (
              <li key={`${kind}:${name}:${idx}`} className="blueprint-references-item">
                <div className="blueprint-references-main">
                  <span className="blueprint-references-kind">{formatReferenceKind(kind)}</span>
                  <strong className="blueprint-references-name">{name}</strong>
                  <span className="blueprint-references-req">{requirement}</span>
                </div>
                <div className="blueprint-references-details">
                  {minVersion != null ? <span>min v{String(minVersion)}</span> : null}
                  {sha ? (
                    <code className="blueprint-references-sha" title={sha}>
                      sha256:{sha.slice(0, 12)}…
                    </code>
                  ) : null}
                  {usedBy.length > 0 ? (
                    <span>Used by: {usedBy.join(', ')}</span>
                  ) : null}
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
