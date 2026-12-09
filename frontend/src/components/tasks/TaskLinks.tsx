import React from 'react';
import { Link } from 'react-router-dom';
import { TaskLink } from '../../types/task';
import { Brain, FileText, Folder, GitBranch, Link2, MessageSquare, Wrench } from 'lucide-react';
import './TaskLinks.css';

interface TaskLinksProps {
  links: TaskLink[];
  compact?: boolean;
}

const LINK_ICONS: Record<string, React.ReactNode> = {
  project: <Folder size={16} />,
  tool: <Wrench size={16} />,
  git: <GitBranch size={16} />,
  doc: <FileText size={16} />,
  memory: <Brain size={16} />,
  session: <MessageSquare size={16} />,
  report: <FileText size={16} />,
};

const LINK_LABELS: Record<string, string> = {
  project: 'Project',
  tool: 'Tool',
  git: 'Git',
  doc: 'Doc',
  memory: 'Memory',
  session: 'Session',
  report: 'Report',
};

function isExternalUrl(url: string): boolean {
  return url.startsWith('http://') || url.startsWith('https://');
}

export const TaskLinks: React.FC<TaskLinksProps> = ({ links, compact = false }) => {
  if (!links || links.length === 0) return null;

  const displayLinks = compact ? links.slice(0, 3) : links;

  return (
    <div className={`task-links ${compact ? 'task-links-compact' : ''}`}>
      <div className="task-links-header">
        <Link2 size={16} aria-hidden="true" /> Links
      </div>
      <div className="task-links-list">
        {displayLinks.map((link, i) => {
          const content = (
            <>
              <span className="task-link-icon">
                {link.icon || LINK_ICONS[link.type] || <FileText size={16} />}
              </span>
              <span className="task-link-title">{link.title}</span>
              <span className="task-link-type">{LINK_LABELS[link.type] || link.type}</span>
            </>
          );
          if (isExternalUrl(link.url)) {
            return (
              <a
                key={i}
                href={link.url}
                target="_blank"
                rel="noopener noreferrer"
                className="task-link-item"
                title={link.title}
                onClick={(e) => e.stopPropagation()}
              >
                {content}
              </a>
            );
          }
          const reportMatch = link.url.match(/(?:^|\/)(?:dashboard\/)?reports\/([0-9a-f-]+)$/i);
          if (link.type === 'report' || reportMatch) {
            const reportId = reportMatch?.[1] || link.url.replace(/^.*\//, '');
            return (
              <Link
                key={i}
                to={`/reports/${reportId}`}
                className="task-link-item"
                title={link.title}
                onClick={(e) => e.stopPropagation()}
              >
                {content}
              </Link>
            );
          }
          // P1.3 (F11): non-URL workspace file paths render as plain labels.
          return (
            <span key={i} className="task-link-item" title={link.title}>
              {content}
            </span>
          );
        })}
        {compact && links.length > 3 && (
          <span className="task-links-more">+{links.length - 3} more</span>
        )}
      </div>
    </div>
  );
};
