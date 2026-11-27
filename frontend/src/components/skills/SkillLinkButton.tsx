import type { ReactNode } from 'react';
import { Link } from 'react-router-dom';

/**
 * A link drawn as a kit button (design SK-S2: "New Skill" and "New draft" are
 * links to their own pages, so they open in a new tab and survive a reload).
 * It carries the kit's `btn` classes and inner spans, so the object page
 * header guard and the kit's look apply to it as to a button.
 */
export function SkillLinkButton({ to, icon, children, variant = 'secondary', compact = true }: {
  to: string;
  icon?: ReactNode;
  children: ReactNode;
  variant?: 'primary' | 'secondary';
  compact?: boolean;
}) {
  return (
    <Link to={to} className={`btn btn-${variant}${compact ? ' btn-compact' : ''}`}>
      {icon && <span className="btn-icon" aria-hidden="true">{icon}</span>}
      <span className="btn-text">{children}</span>
    </Link>
  );
}
