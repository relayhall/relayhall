import { useState, useCallback } from 'react';
import { ToastType, ToastProps, ToastAction } from '../components/Toast';

let toastIdCounter = 0;

export const useToast = () => {
  const [toasts, setToasts] = useState<ToastProps[]>([]);

  const showToast = useCallback((type: ToastType, message: string, duration?: number, actions?: ToastAction[]) => {
    const id = `toast-${++toastIdCounter}`;
    const toast: ToastProps = {
      id,
      type,
      message,
      duration,
      ...(actions && actions.length > 0 ? { actions } : {}),
      onClose: (toastId: string) => {
        setToasts(prev => prev.filter(t => t.id !== toastId));
      }
    };

    setToasts(prev => [...prev, toast]);
  }, []);

  const success = useCallback((message: string, duration?: number, actions?: ToastAction[]) => {
    showToast('success', message, duration, actions);
  }, [showToast]);

  const error = useCallback((message: string, duration?: number, actions?: ToastAction[]) => {
    showToast('error', message, duration, actions);
  }, [showToast]);

  const info = useCallback((message: string, duration?: number, actions?: ToastAction[]) => {
    showToast('info', message, duration, actions);
  }, [showToast]);

  const warning = useCallback((message: string, duration?: number, actions?: ToastAction[]) => {
    showToast('warning', message, duration, actions);
  }, [showToast]);

  return {
    toasts,
    success,
    error,
    info,
    warning,
    showToast
  };
};
