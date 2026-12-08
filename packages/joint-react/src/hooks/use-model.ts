import { useLayoutEffect, useState, type DependencyList } from 'react';
import { areArraysShallowEqual } from '../utils/selector-utils';

interface CreatedModel<Model> {
  readonly model: Model;
  readonly deps: DependencyList;
}

/**
 * Creates a model for the lifetime of a component and connects it while the
 * component is visible.
 *
 * The model is created during render, so its constructor must leave nothing
 * running: a render React throws away (StrictMode, a suspended or interrupted
 * render) never disconnects it. It starts listening in `connect()`, which
 * returns the function that stops it. `connect()` runs in a layout effect, and
 * its cleanup on an `<Activity>` hide, a `<Suspense>` boundary hiding it and
 * unmount; the model itself survives a hide, so `connect()` must catch up with
 * what changed meanwhile. A change of `deps` creates a new model.
 * @param create - Builds the model. Called during render.
 * @param deps - Values that create a new model when they change.
 * @returns The model.
 * @internal
 */
export function useModel<Model extends { readonly connect: () => () => void }>(
  create: () => Model,
  deps: DependencyList
): Model {
  const [created, setCreated] = useState<CreatedModel<Model>>(() => ({ model: create(), deps }));
  let { model } = created;
  // A new model for new deps while rendering: React's way of adjusting state
  // to changed props. React renders again before it commits.
  if (!areArraysShallowEqual(created.deps, deps)) {
    model = create();
    setCreated({ model, deps });
  }

  useLayoutEffect(() => model.connect(), [model]);

  return model;
}
