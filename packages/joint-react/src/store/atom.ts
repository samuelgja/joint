import { simpleScheduler } from '../utils/scheduler';
import { isStrictEqual } from '../selectors/selector-utils';

/**
 * Update payload for array-shaped state, replace or transform-from-previous.
 * `Input` defaults to `T` (same type for read and write). Override it to
 * widen the write side, e.g. `ArrayUpdate<Record, Record | dia.Cell>`.
 */
export type ArrayUpdate<T, Input = T> =
  | readonly Input[]
  | ((previous: readonly T[]) => readonly Input[]);

/** Updater for atom values — always receives the current value (never undefined). */
type AtomUpdate<T> = ((previous: T) => T) | T;

/** Return type of {@link createAtom}. */
export interface Atom<T> {
  /** Get the current value. */
  readonly get: () => T;
  /** Alias for `get`, compatible with `useSyncExternalStore`. */
  readonly getSnapshot: () => T;
  /** Update the value. Accepts a new value or an updater function. Pass `sync` to notify synchronously. */
  readonly set: (update: AtomUpdate<T>, sync?: boolean) => void;
  /** Alias for `set`, matches the old `createState` API during migration. */
  readonly setState: (update: AtomUpdate<T>, sync?: boolean) => void;
  /** Subscribe to value changes. Returns an unsubscribe function. */
  readonly subscribe: (listener: () => void) => () => void;
  /** Remove all listeners. */
  readonly clean: () => void;
}

/**
 * Creates a simple atomic value container with get/set/subscribe.
 * Items are immutable, the container replaces the value on each update.
 * @param initialValue - The initial value of the atom.
 */
export function createAtom<T>(initialValue: T): Atom<T> {
  let value = initialValue;
  const listeners = new Set<() => void>();

  function get(): T {
    return value;
  }

  function notifyListeners(): void {
    for (const listener of listeners) {
      listener();
    }
  }

  /**
   * Updates the atom value and notifies listeners if the value changed.
   *
   * By default notifications are batched onto a microtask so cascading updates
   * coalesce into a single React render — and so a write that happens DURING
   * render does not synchronously setState another component. Pass `sync` to
   * notify synchronously when inside an effect/commit. Never call with `sync`
   * during React's render phase.
   * @param update - New value or a previous-state updater.
   * @param sync - Notify synchronously instead of on a microtask.
   */
  function set(update: AtomUpdate<T>, sync = false): void {
    const newValue = typeof update === 'function' ? (update as (previous: T) => T)(value) : update;
    if (isStrictEqual(value, newValue)) {
      return;
    }
    value = newValue;
    if (sync) {
      notifyListeners();
      return;
    }
    simpleScheduler(notifyListeners);
  }

  function subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }

  function clean(): void {
    listeners.clear();
  }

  return { get, getSnapshot: get, set, setState: set, subscribe, clean };
}
