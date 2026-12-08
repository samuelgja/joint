import { useLayoutEffect, useState, type DependencyList } from 'react';
import { areArraysShallowEqual } from '../utils/selector-utils';

interface CreatedView<View> {
  readonly view: View;
  readonly deps: DependencyList;
}

/**
 * Creates a JointJS view while the component is visible, like `useMemo` for
 * something with a `remove()`. The view is removed on every cleanup: unmount,
 * an `<Activity>` hide, a `<Suspense>` boundary hiding it, a StrictMode replay
 * and a change of `deps`.
 *
 * Views bind DOM and listeners when constructed, so `create` runs in a layout
 * effect, never during render: the first render gets `null`, then the
 * component renders again with the view. Listen to other objects with
 * `view.listenTo()`, which `remove()` undoes.
 * @param create - Builds the view from the committed render's values, or
 *   returns `null` while something it needs is missing.
 * @param deps - Values that rebuild the view when they change.
 * @returns The live view, or `null` while there is none.
 * @internal
 */
export function useView<View extends { readonly remove: () => unknown }>(
  create: () => View | null,
  deps: DependencyList
): View | null {
  const [created, setCreated] = useState<CreatedView<View> | null>(null);
  // `deps` are compared here, by length and identity, and the effect depends
  // on a counter of their changes. React requires a dependency array of the
  // same size on every render and compares only the overlapping part; `deps`
  // may change size, e.g. when built from an options object.
  const [depsVersion, setDepsVersion] = useState<{
    readonly deps: DependencyList;
    readonly version: number;
  }>(() => ({ deps, version: 0 }));
  if (!areArraysShallowEqual(depsVersion.deps, deps)) {
    // Adjusting state to changed props during render: React renders again at
    // once, before committing.
    setDepsVersion({ deps, version: depsVersion.version + 1 });
  }

  useLayoutEffect(() => {
    const view = create();
    if (!view) return;
    // The view exists only after this effect; state renders the component
    // again with it, before paint.
    // eslint-disable-next-line @eslint-react/hooks-extra/no-direct-set-state-in-use-effect
    setCreated({ view, deps });
    return () => {
      // Without it, the render that shows an `<Activity>` again would return
      // the view removed on the hide.
      setCreated(null);
      view.remove();
    };
    // `deps` are the dependencies, through their version; `create` is read from
    // the committed render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [depsVersion.version]);

  // In the render where `deps` change, the view is built for the old ones and
  // is removed in this commit: never hand it out.
  if (!created || !areArraysShallowEqual(created.deps, deps)) return null;
  return created.view;
}
