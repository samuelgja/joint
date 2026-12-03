import { useEffect, useLayoutEffect, type DependencyList, type EffectCallback } from 'react';
import { isServerEnvironment } from '../utils/ssr';

/**
 * `useLayoutEffect` in the browser, `useEffect` during server-side rendering.
 * Evaluated per call rather than cached at module load so the order of
 * `@joint/react` vs `@joint/ssr/install` imports never locks in the wrong hook.
 */
export function useIsomorphicLayoutEffect(
  effect: EffectCallback,
  dependencies?: DependencyList
): void {
  const hook = isServerEnvironment() ? useEffect : useLayoutEffect;
  hook(effect, dependencies);
}
