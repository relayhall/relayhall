import { createContext, useContext, type ReactNode } from 'react';

const InsideMainLandmarkContext = createContext(false);

/** Marks descendants as already enclosed in the shell <main> landmark. */
export function InsideMainLandmarkProvider({ children }: { children: ReactNode }) {
  return (
    <InsideMainLandmarkContext.Provider value={true}>
      {children}
    </InsideMainLandmarkContext.Provider>
  );
}

/** True when rendered inside the shell <main> landmark (avoid nested <main>). */
export function useInsideMainLandmark(): boolean {
  return useContext(InsideMainLandmarkContext);
}
