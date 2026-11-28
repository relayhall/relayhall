import { useCallback, useRef, useState } from 'react';
import { useMapInteractions } from './useMapInteractions';

export interface UseMapCanvasControlsOptions {
  zoomBy: (factor: number, anchor: { x: number; y: number }) => void;
  panBy: (dx: number, dy: number) => void;
  /** Invoked whenever the user initiates zoom or pan on the canvas. */
  onUserNavigate?: () => void;
}

/**
 * Shared hover state and pan/zoom/viewport wiring over `useMapInteractions`.
 */
export function useMapCanvasControls({
  zoomBy,
  panBy,
  onUserNavigate,
}: UseMapCanvasControlsOptions) {
  const [hoveredId, setHoveredId] = useState<string | null>(null);
  const onNavigateRef = useRef(onUserNavigate);
  onNavigateRef.current = onUserNavigate;
  const viewportRef = useRef({ width: 0, height: 0 });

  const onZoom = useCallback((factor: number, anchor: { x: number; y: number }) => {
    onNavigateRef.current?.();
    zoomBy(factor, anchor);
  }, [zoomBy]);

  const onZoomCentre = useCallback((factor: number) => {
    onNavigateRef.current?.();
    const { width, height } = viewportRef.current;
    zoomBy(factor, { x: width / 2, y: height / 2 });
  }, [zoomBy]);

  const onPan = useCallback((dx: number, dy: number) => {
    onNavigateRef.current?.();
    panBy(dx, dy);
  }, [panBy]);

  const { canvasRef, canvas, viewport, isPanning } = useMapInteractions({
    onZoom,
    onPan,
    onZoomCentre,
  });
  viewportRef.current = viewport;

  return {
    hoveredId,
    setHoveredId,
    canvasRef,
    canvas,
    viewport,
    isPanning,
    onZoom,
    onZoomCentre,
    onPan,
  };
}
