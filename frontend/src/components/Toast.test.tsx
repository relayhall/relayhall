// @vitest-environment jsdom
/**
 * Toast follow-up actions (card 861605b5, owner E1434): the bulk archive
 * outcome is a toast with "Show archived", "View in Timeline" or "Details"
 * instead of a standing results panel. An action is a shared button, choosing
 * it closes the toast, and a toast with actions waits while it holds the
 * pointer or keyboard focus (WCAG 2.2.1), then gets its full time again.
 */
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { useEffect } from 'react';
import { Toast, ToastContainer, TOAST_UNTIL_CLOSED } from './Toast';
import { useToast } from '../hooks/useToast';

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { cleanup(); vi.useRealTimers(); });

describe('a toast with actions', () => {
  test('renders each action as a shared compact button; choosing one runs it and closes the toast', () => {
    const onClose = vi.fn();
    const reveal = vi.fn();
    render(<Toast id="t1" type="success" message="Archived 7 completed tasks" onClose={onClose}
      actions={[{ label: 'Show archived', onClick: reveal }, { label: 'View in Timeline', onClick: vi.fn() }]} />);
    const button = screen.getByRole('button', { name: 'Show archived' });
    expect(button).toHaveClass('btn');
    expect(screen.getByRole('button', { name: 'View in Timeline' })).toBeInTheDocument();
    fireEvent.click(button);
    expect(reveal).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledWith('t1');
  });

  test('waits while focus is inside, and gets its full time again after focus leaves', () => {
    const onClose = vi.fn();
    render(<Toast id="t2" type="warning" message="1 task was not archived" duration={1000} onClose={onClose}
      actions={[{ label: 'Details', onClick: vi.fn() }]} />);
    const details = screen.getByRole('button', { name: 'Details' });
    act(() => { details.focus(); });
    act(() => { vi.advanceTimersByTime(5000); });
    expect(onClose).not.toHaveBeenCalled();
    act(() => { details.blur(); });
    act(() => { vi.advanceTimersByTime(999); });
    expect(onClose).not.toHaveBeenCalled();
    act(() => { vi.advanceTimersByTime(1); });
    expect(onClose).toHaveBeenCalledWith('t2');
  });

  test('a toast without actions keeps its plain timer, hover or not', () => {
    const onClose = vi.fn();
    const { container } = render(<Toast id="t3" type="success" message="Saved" duration={1000} onClose={onClose} />);
    fireEvent.mouseEnter(container.querySelector('.toast')!);
    expect(container.querySelector('.toast-actions')).toBeNull();
    act(() => { vi.advanceTimersByTime(1000); });
    expect(onClose).toHaveBeenCalledWith('t3');
  });
});

describe('a toast whose action is the only way to what it opens (Verifier V-197 B1)', () => {
  // The bulk archive's warning: Details is the only way to the list of what was
  // not archived, so the toast stays until it is closed or Details is chosen.
  function Host({ onDetails }: { onDetails: () => void }) {
    const { toasts, warning } = useToast();
    useEffect(() => {
      warning('2 tasks were not archived (Task is no longer completed: 2).', TOAST_UNTIL_CLOSED, [{ label: 'Details', onClick: onDetails }]);
    }, [warning, onDetails]);
    return <ToastContainer toasts={toasts} />;
  }

  test('Details still opens long after a timed toast would have left', () => {
    const onDetails = vi.fn();
    render(<Host onDetails={onDetails} />);
    // Ten times the warning's former 10 s, and well past the 5 s default.
    act(() => { vi.advanceTimersByTime(100_000); });
    fireEvent.click(screen.getByRole('button', { name: 'Details' }));
    expect(onDetails).toHaveBeenCalledTimes(1);
    // Choosing it closes the toast.
    expect(screen.queryByRole('button', { name: 'Details' })).toBeNull();
  });

  test('it leaves when it is closed', () => {
    render(<Host onDetails={vi.fn()} />);
    act(() => { vi.advanceTimersByTime(100_000); });
    fireEvent.click(screen.getByRole('button', { name: 'Close notification' }));
    expect(screen.queryByRole('button', { name: 'Details' })).toBeNull();
  });

  test('a timed toast with the same action does leave (the control for the case above)', () => {
    const onClose = vi.fn();
    render(<Toast id="t4" type="warning" message="x" duration={10000} onClose={onClose} actions={[{ label: 'Details', onClick: vi.fn() }]} />);
    act(() => { vi.advanceTimersByTime(10000); });
    expect(onClose).toHaveBeenCalledWith('t4');
  });
});
