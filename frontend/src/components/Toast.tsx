import React, { useEffect, useState } from 'react';
import { Link, useInRouterContext } from 'react-router-dom';
import { CheckCircle, XCircle, Info, AlertCircle, X } from 'lucide-react';
import { Button } from './Button';
import { isPlainLeftClick } from '../utils/openInPlace';
import './Toast.css';

export type ToastType = 'success' | 'error' | 'info' | 'warning';

/**
 * A follow-up a toast offers (card 861605b5, E1434): "Show archived", "View in
 * Timeline", "Details". A timed toast's action is a convenience beside the
 * message, never the only way to the thing it opens, because a timed toast
 * leaves on its own; when an action IS the only way, the toast uses
 * TOAST_UNTIL_CLOSED. Choosing an action closes the toast.
 */
export interface ToastAction {
  label: string;
  onClick: () => void;
  /** When set, renders a real `<Link>` so middle-click and Ctrl-click open in a new tab (E1489). */
  to?: string;
}

/**
 * A toast that stays until it is closed or one of its actions is chosen
 * (Verifier V-197 B1): pass it as the duration when an action is the only way
 * to what it opens, as the bulk archive's "Details" is.
 */
export const TOAST_UNTIL_CLOSED = Number.POSITIVE_INFINITY;

export interface ToastProps {
  id: string;
  type: ToastType;
  message: string;
  duration?: number;
  actions?: ToastAction[];
  onClose: (id: string) => void;
}

const ICONS: Record<ToastType, React.ReactNode> = {
  success: <CheckCircle size={20} />,
  error: <XCircle size={20} />,
  info: <Info size={20} />,
  warning: <AlertCircle size={20} />
};

export const Toast: React.FC<ToastProps> = ({ id, type, message, duration = 5000, actions, onClose }) => {
  const inRouter = useInRouterContext();
  // A toast with actions waits while the pointer or keyboard focus is on it,
  // so an action is never pulled away mid-reach (WCAG 2.2.1); leaving restarts
  // the full time.
  const [held, setHeld] = useState(false);
  const holdable = Boolean(actions && actions.length > 0);

  useEffect(() => {
    // A non-finite duration never times out (setTimeout would fire at once).
    if (held || !Number.isFinite(duration)) return undefined;
    const timer = setTimeout(() => {
      onClose(id);
    }, duration);

    return () => clearTimeout(timer);
  }, [id, duration, onClose, held]);

  const hold = holdable ? () => setHeld(true) : undefined;
  const release = holdable ? (event: React.FocusEvent<HTMLDivElement> | React.MouseEvent<HTMLDivElement>) => {
    if ('relatedTarget' in event && event.type === 'blur' && event.currentTarget.contains(event.relatedTarget as Node | null)) return;
    setHeld(false);
  } : undefined;

  return (
    <div
      className={`toast toast-${type}`}
      onMouseEnter={hold}
      onMouseLeave={release}
      onFocus={hold}
      onBlur={release}
    >
      <div className="toast-icon">
        {ICONS[type]}
      </div>
      <div className="toast-body">
        <div className="toast-message">
          {message}
        </div>
        {holdable && (
          <div className="toast-actions">
            {actions!.map(action => (
              action.to ? (
                inRouter ? (
                  <Link
                    key={action.label}
                    to={action.to}
                    className="btn btn-secondary btn-compact toast-action-link"
                    onClick={(event) => {
                      if (!isPlainLeftClick(event)) return;
                      onClose(id);
                    }}
                  >
                    {action.label}
                  </Link>
                ) : (
                  <a
                    key={action.label}
                    href={action.to}
                    className="btn btn-secondary btn-compact toast-action-link"
                    onClick={(event) => {
                      if (!isPlainLeftClick(event)) return;
                      event.preventDefault();
                      onClose(id);
                      action.onClick();
                    }}
                  >
                    {action.label}
                  </a>
                )
              ) : (
                <Button
                  key={action.label}
                  variant="secondary"
                  size="compact"
                  onClick={() => { onClose(id); action.onClick(); }}
                >
                  {action.label}
                </Button>
              )
            ))}
          </div>
        )}
      </div>
      <button
        className="toast-close"
        onClick={() => onClose(id)}
        aria-label="Close notification"
      >
        <X size={16} />
      </button>
    </div>
  );
};

export const ToastContainer: React.FC<{ toasts: ToastProps[] }> = ({ toasts }) => {
  return (
    <div className="toast-container">
      {toasts.map(toast => (
        <Toast key={toast.id} {...toast} />
      ))}
    </div>
  );
};
