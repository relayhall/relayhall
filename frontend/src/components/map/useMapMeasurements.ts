import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import type { SizeMap } from './mapGraphModel';
import { recordMapMeasurements, type MapMeasurements } from './mapMeasurements';

export interface UseMapMeasurementsResult {
  measurements: MapMeasurements;
  sizes: SizeMap;
  planeSizes: SizeMap;
  measure: (id: string, element: HTMLElement | null, planeGeometry?: boolean) => void;
}

/**
 * Batched DOM measurement hook for Map canvases (`MapView` & `BlueprintMap`).
 * Ref callbacks attach during commit and read untransformed `offsetWidth` /
 * `offsetHeight` once per layout effect before publishing state updates.
 */
export function useMapMeasurements(): UseMapMeasurementsResult {
  const [measurements, setMeasurements] = useState<MapMeasurements>({ sizes: {}, planeSizes: {} });
  const pendingMeasurements = useRef(new Map<string, { element: HTMLElement; planeGeometry: boolean }>());

  const measure = useCallback((id: string, element: HTMLElement | null, planeGeometry = false) => {
    if (element) pendingMeasurements.current.set(id, { element, planeGeometry });
    else pendingMeasurements.current.delete(id);
  }, []);

  useLayoutEffect(() => {
    if (!pendingMeasurements.current.size) return;
    const batch = [...pendingMeasurements.current].map(([id, { element, planeGeometry }]) => ({
      id, w: element.offsetWidth, h: element.offsetHeight, planeGeometry,
    }));
    pendingMeasurements.current.clear();
    setMeasurements(previous => recordMapMeasurements(previous, batch));
  });

  return {
    measurements,
    sizes: measurements.sizes,
    planeSizes: measurements.planeSizes,
    measure,
  };
}
