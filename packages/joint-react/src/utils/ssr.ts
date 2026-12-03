import { DOM_SHIM_FLAG } from '@joint/ssr/flag';

/**
 * Returns `true` when executing in a server environment (no `document`, or
 * `@joint/ssr`'s headless DOM shim is installed on `globalThis`).
 */
export function isServerEnvironment(): boolean {
  if (typeof document === 'undefined') {
    return true;
  }
  return (globalThis as Record<string, unknown>)[DOM_SHIM_FLAG] === true;
}

const ssrSnapshotStores = new WeakSet<object>();

/**
 * Marks a disposable `GraphStore` created solely for SSR / initial hydration
 * snapshot rendering so mount effects defer live `dia.Paper` creation until
 * the real `GraphStore` instance commits.
 */
export function markSsrSnapshotStore(store: object): void {
  ssrSnapshotStores.add(store);
}

/**
 * Returns `true` when `store` is a disposable SSR/hydration snapshot store.
 */
export function isSsrSnapshotStore(store: object): boolean {
  return ssrSnapshotStores.has(store);
}

/**
 * Returns `true` during server rendering OR during the initial client
 * `hydrateRoot` pass when server-rendered JointJS markup (`[data-joint-ssr]`)
 * is present in the document. Returns `false` for pure client `createRoot`
 * renders and after the live paper mounts.
 */
export function isHydratingOrServer(): boolean {
  if (isServerEnvironment()) {
    return true;
  }
  return document.querySelector('[data-joint-ssr]') !== null;
}
