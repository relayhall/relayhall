import React, { useRef, useState } from 'react';
import { Share2, Users } from 'lucide-react';
import { Button } from '../Button';
import { ShareDialog, type ShareObjectType } from './ShareDialog';

export interface ShareButtonProps {
  objectType: ShareObjectType;
  objectId: string;
  objectTitle?: string;
  label?: string;
  size?: 'compact' | 'standard';
  /** For ordinary (non-confidential) Phases: opens the parent Project's sharing dialog instead. */
  parentProjectId?: string | null;
  parentProjectName?: string | null;
  isConfidentialPhase?: boolean;
  onChanged?: () => void;
}

export const ShareButton: React.FC<ShareButtonProps> = ({
  objectType,
  objectId,
  objectTitle,
  label,
  size = 'compact',
  parentProjectId,
  parentProjectName,
  isConfidentialPhase = true,
  onChanged,
}) => {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLSpanElement>(null);

  const effectiveType: ShareObjectType =
    objectType === 'phase' && !isConfidentialPhase && parentProjectId ? 'project' : objectType;
  const effectiveId =
    objectType === 'phase' && !isConfidentialPhase && parentProjectId ? parentProjectId : objectId;
  const effectiveTitle =
    objectType === 'phase' && !isConfidentialPhase && parentProjectName ? parentProjectName : objectTitle;

  const buttonLabel =
    label
    ?? (objectType === 'phase'
      ? (isConfidentialPhase ? 'Share phase' : 'Inherits Project access')
      : 'Share');

  return (
    <>
      <span ref={triggerRef}>
      <Button
        type="button"
        variant="secondary"
        size={size}
        icon={objectType === 'phase' && !isConfidentialPhase
          ? <Users size={16} aria-hidden="true" />
          : <Share2 size={16} aria-hidden="true" />}
        onClick={() => setOpen(true)}
      >
        {buttonLabel}
      </Button>
      </span>
      <ShareDialog
        objectType={effectiveType}
        objectId={effectiveId}
        objectTitle={effectiveTitle}
        open={open}
        onClose={() => {
          setOpen(false);
          triggerRef.current?.querySelector('button')?.focus();
        }}
        onChanged={onChanged}
      />
    </>
  );
};
