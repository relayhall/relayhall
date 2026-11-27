import React from 'react';
import { Clipboard, X } from 'lucide-react';
import { Button } from '../Button';
import { IconButton } from '../ui/IconButton';

interface ProjectTaskBriefDialogProps {
  taskTitle: string;
  brief: string;
  onCopy: () => void;
  onClose: () => void;
}

/**
 * The agent brief a Project's Work sub-view generates for one of its Tasks,
 * shown over the Project page. Its own module: the Project page is a page, not
 * a window, and this dialog is the only overlay it opens.
 */
export const ProjectTaskBriefDialog: React.FC<ProjectTaskBriefDialogProps> = ({ taskTitle, brief, onCopy, onClose }) => (
  <div className="brief-modal-overlay project-detail-modal-brief-modal-overlay" onClick={onClose}>
    <div className="brief-modal project-detail-modal-brief-modal" onClick={(e) => e.stopPropagation()}>
      <div className="brief-modal-header">
        <h3>Agent brief: {taskTitle}</h3>
        <div className="brief-modal-actions">
          <Button
            variant="secondary"
            size="compact"
            className="btn-copy-context-inline"
            onClick={onCopy}
            icon={<Clipboard size={16} />}
          >
            Copy
          </Button>
          <IconButton
            icon={<X size={20} />}
            ariaLabel="Close"
            variant="ghost"
            size="compact"
            className="modal-close"
            onClick={onClose}
          />
        </div>
      </div>
      <pre className="brief-content">{brief}</pre>
    </div>
  </div>
);
