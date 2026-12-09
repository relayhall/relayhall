import React from 'react';
import { Link } from 'react-router-dom';
import { Bot } from 'lucide-react';
import { getPersonalityColor } from '../types/personality';
import './PersonalityBadge.css';

interface PersonalityBadgeProps {
  personality: {
    id: string;
    slug?: string | null;
    name: string;
    color?: string | null;
    category?: string | null;
  } | null | undefined;
  /** If true, clicking navigates to the personality detail page */
  clickable?: boolean;
  size?: 'sm' | 'md';
}

export const PersonalityBadge: React.FC<PersonalityBadgeProps> = ({
  personality,
  clickable = true,
  size = 'sm',
}) => {
  if (!personality) return null;

  const color = getPersonalityColor(personality.color ?? null);
  const title = `Personality: ${personality.name}${personality.category ? ` (${personality.category})` : ''}`;

  if (clickable) {
    return (
      <Link
        to={`/personalities/${personality.id}`}
        className={`personality-badge personality-badge--${size} personality-badge--clickable`}
        style={{ '--badge-color': color } as React.CSSProperties}
        onClick={(e) => e.stopPropagation()}
        title={title}
      >
        <Bot size={size === 'sm' ? 10 : 13} />
        <span className="badge-label">{personality.name}</span>
      </Link>
    );
  }

  return (
    <span
      className={`personality-badge personality-badge--${size}`}
      style={{ '--badge-color': color } as React.CSSProperties}
      title={title}
    >
      <Bot size={size === 'sm' ? 10 : 13} />
      <span className="badge-label">{personality.name}</span>
    </span>
  );
};
