import React from 'react';
import { Lock, Users } from 'lucide-react';
import './ReportVisibilityBadge.css';

export type ReportVisibilityVariant = 'private' | 'project' | 'team' | 'shared';

export interface ReportVisibilityDescriptor {
  variant: ReportVisibilityVariant;
  label: string;
  title: string;
}

export function describeReportVisibility(
  visibility?: string | null,
  projectId?: string | null,
): ReportVisibilityDescriptor {
  const normalized = (visibility || 'default').trim().toLowerCase();
  if (normalized === 'private') {
    return {
      variant: 'private',
      label: 'Private',
      title: 'Private report — only the owner and explicitly granted readers can access it',
    };
  }
  if (normalized === 'team') {
    return {
      variant: 'team',
      label: projectId ? 'Project' : 'Team',
      title: projectId
        ? 'Project visibility — readable by everyone who can read this Project'
        : 'Team visibility',
    };
  }
  if (projectId) {
    return {
      variant: 'project',
      label: 'Project',
      title: 'Project visibility — readable by everyone who can read this Project',
    };
  }
  return {
    variant: 'shared',
    label: 'Shared',
    title: 'Shared visibility — readable by signed-in board readers',
  };
}

export const ReportVisibilityBadge: React.FC<{
  visibility?: string | null;
  projectId?: string | null;
}> = ({ visibility, projectId }) => {
  const descriptor = describeReportVisibility(visibility, projectId);
  const Icon = descriptor.variant === 'private' ? Lock : Users;

  return (
    <span
      className={`report-visibility-badge report-visibility-badge--${descriptor.variant}`}
      title={descriptor.title}
    >
      <Icon size={16} aria-hidden="true" />
      <span>{descriptor.label}</span>
    </span>
  );
};
