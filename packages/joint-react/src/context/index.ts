import { createContext } from 'react';
import type { CellId } from '../types/cell.types';
import type { GraphStore, PaperStore } from '../store';

// The context is deliberately untyped by ElementData/LinkData: consumers cast
// to their own specialized GraphStore<E, L> at the call site.
export const GraphStoreContext = createContext<GraphStore | null>(null);
export const PaperStoreContext = createContext<PaperStore | null>(null);

export const CellIdContext = createContext<CellId | undefined>(undefined);

/**
 * Connects the features of a component wrapping `<Paper>` to that paper. Each `<Paper>` below calls it in a layout effect
 * once its paper store exists, and calls the returned function to disconnect
 * when it is hidden, unmounted or replaced.
 * @internal
 */
export const PaperFeaturesContext = createContext<((paperStore: PaperStore) => () => void) | null>(
  null
);
