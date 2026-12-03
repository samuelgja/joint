/**
 * Global flag the DOM shim sets on `globalThis` once installed.
 *
 * Kept in its own zero-Node-import entry (`@joint/ssr/flag`) so client bundles
 * can detect server-side rendering without pulling Node modules, `jsdom`,
 * `happy-dom`, or `@napi-rs/canvas`.
 */
export const DOM_SHIM_FLAG = '__JOINTJS_SSR_DOM_SHIM__';
