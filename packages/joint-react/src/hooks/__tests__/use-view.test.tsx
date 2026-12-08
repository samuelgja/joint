/**
 * `useView` builds a view in a layout effect and removes it on every cleanup:
 * a StrictMode replay, an `<Activity>` hide, a `<Suspense>` boundary hiding
 * mounted content, an unmount, an error boundary and a change of its deps.
 * Testing Library renders everything in StrictMode (see `jest-setup.ts`).
 */
import React, { Component, Suspense, useState, useSyncExternalStore, type ReactNode } from 'react';
import { act, render, screen } from '@testing-library/react';
import { useView } from '../use-view';

/** The views created and not removed yet. */
const live = new Set<TestView>();
/** How many views were created. */
let createdCount = 0;

/** A stand-in for a JointJS view: it is live until `remove()` is called. */
class TestView {
  isRemoved = false;
  constructor(
    readonly target: string,
    readonly color: string | undefined
  ) {
    createdCount++;
    live.add(this);
  }
  remove() {
    if (this.isRemoved) throw new Error('removed twice');
    this.isRemoved = true;
    live.delete(this);
  }
}

/** Every view value a component rendered, in order. */
let renderedViews: Array<TestView | null> = [];

function ViewUser({ target, color }: Readonly<{ target: string | null; color?: string }>) {
  const view = useView(() => (target === null ? null : new TestView(target, color)), [target]);
  renderedViews.push(view);
  if (view?.isRemoved) throw new Error('rendered a removed view');
  if (view && view.target !== target) throw new Error('rendered a view built for other deps');
  return <span data-testid="view">{view ? `${view.target}:${view.color}` : 'none'}</span>;
}

/** The placeholder resolver, replaced as soon as a pending promise is created. */
function noop() {}

/** A suspense resource that can go pending again after it resolved once. */
function createResource() {
  let pending: { promise: Promise<void>; resolve: () => void } | null = null;
  let version = 0;
  const listeners = new Set<() => void>();
  const notify = () => {
    version++;
    for (const listener of listeners) listener();
  };
  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  };
  const getVersion = () => version;
  return {
    suspend() {
      let resolve = noop;
      const promise = new Promise<void>((done) => {
        resolve = done;
      });
      pending = { promise, resolve };
      notify();
    },
    resolve() {
      const current = pending;
      pending = null;
      current?.resolve();
      notify();
    },
    useResource() {
      useSyncExternalStore(subscribe, getVersion);
      if (pending) throw pending.promise;
    },
  };
}

type Resource = ReturnType<typeof createResource>;

function Suspender({ resource }: Readonly<{ resource: Resource }>) {
  resource.useResource();
  return null;
}

class ErrorBoundary extends Component<{ readonly children: ReactNode }, { readonly error: boolean }> {
  state = { error: false };
  static getDerivedStateFromError() {
    return { error: true };
  }
  render() {
    return this.state.error ? <b data-testid="error">error</b> : this.props.children;
  }
}

function Thrower({ shouldThrow }: Readonly<{ shouldThrow: boolean }>) {
  if (shouldThrow) throw new Error('boom');
  return null;
}

type ActivityComponent = React.ExoticComponent<
  Readonly<{ mode: 'visible' | 'hidden'; children?: ReactNode }>
>;

/**
 * `<Activity>` ships with React 19.2 and is a symbol at runtime, like
 * `Fragment`. The installed types predate it and the React 18 lane has none.
 * @param value - The `Activity` export read from the running React.
 * @returns Whether the running React provides `<Activity>`.
 */
function isActivityComponent(value: unknown): value is ActivityComponent {
  return typeof value === 'symbol';
}

const activityExport: unknown = Reflect.get(React, 'Activity');
const itWithActivity = isActivityComponent(activityExport) ? it : it.skip;

function ActivityHost({
  isVisible,
  children,
}: Readonly<{ isVisible: boolean; children: ReactNode }>) {
  if (!isActivityComponent(activityExport)) return children;
  const Activity = activityExport;
  return <Activity mode={isVisible ? 'visible' : 'hidden'}>{children}</Activity>;
}

function HiddenViewUser({ isVisible, color }: Readonly<{ isVisible: boolean; color: string }>) {
  return (
    <ActivityHost isVisible={isVisible}>
      <ViewUser target="a" color={color} />
    </ActivityHost>
  );
}

/** Every view value the child of `ViewParent` rendered, in order. */
let childViews: Array<TestView | null> = [];

function ViewChild({ view }: Readonly<{ view: TestView | null }>) {
  childViews.push(view);
  return null;
}

function ViewParent({ target }: Readonly<{ target: string }>) {
  const view = useView(() => new TestView(target, undefined), [target]);
  return <ViewChild view={view} />;
}

/** Re-renders the mounted `TickingParent`. */
let forceTick = noop;

function TickingParent() {
  const [, setTick] = useState(0);
  forceTick = () => setTick((tick) => tick + 1);
  return <ViewUser target="a" color="red" />;
}

const NAN_OPTION = { a: Number.NaN } as const;
const ONE_OPTION = { a: 1 } as const;
const TWO_OPTIONS = { a: 1, b: 2 } as const;
const ONE_OPTION_AGAIN = { a: 1 } as const;

/** Deps of a different length per call, like a spread of an options object. */
function SpreadDepsUser({ options }: Readonly<{ options: Readonly<Record<string, unknown>> }>) {
  const view = useView(() => new TestView('spread', undefined), Object.values(options));
  renderedViews.push(view);
  return null;
}

function liveViews() {
  return [...live];
}

beforeEach(() => {
  live.clear();
  createdCount = 0;
  renderedViews = [];
  childViews = [];
});

describe('useView', () => {
  it('creates the view after mount and returns it', () => {
    render(<ViewUser target="a" color="red" />);
    expect(liveViews()).toHaveLength(1);
    expect(screen.getByTestId('view').textContent).toBe('a:red');
    // The first render has no view yet: it is created in a layout effect.
    expect(renderedViews[0]).toBeNull();
  });

  it('leaves exactly one live view after a StrictMode replay', () => {
    render(<ViewUser target="a" />);
    expect(createdCount).toBeGreaterThan(1);
    expect(liveViews()).toHaveLength(1);
    expect(renderedViews.at(-1)).toBe(liveViews()[0]);
  });

  it('creates nothing while `create` returns null and creates the view once it can', () => {
    const { rerender } = render(<ViewUser target={null} />);
    expect(createdCount).toBe(0);
    expect(screen.getByTestId('view').textContent).toBe('none');

    rerender(<ViewUser target="a" />);
    expect(liveViews()).toHaveLength(1);
    expect(screen.getByTestId('view').textContent).toContain('a:');
  });

  it('removes the view when `create` returns null again', () => {
    const { rerender } = render(<ViewUser target="a" />);
    const [view] = liveViews();
    rerender(<ViewUser target={null} />);
    expect(view.isRemoved).toBe(true);
    expect(liveViews()).toHaveLength(0);
    expect(screen.getByTestId('view').textContent).toBe('none');
  });

  it('replaces the view when a dep changes, never rendering the old one with the new deps', () => {
    const { rerender } = render(<ViewUser target="a" color="red" />);
    const [first] = liveViews();
    renderedViews = [];
    rerender(<ViewUser target="b" color="red" />);
    expect(first.isRemoved).toBe(true);
    expect(liveViews()).toHaveLength(1);
    expect(liveViews()[0].target).toBe('b');
    // `ViewUser` throws if it renders a view built for other deps.
    expect(renderedViews).not.toContain(first);
  });

  it('builds the view from the values of the render that committed it', () => {
    const { rerender } = render(<ViewUser target="a" color="red" />);
    rerender(<ViewUser target="b" color="blue" />);
    expect(liveViews()[0].color).toBe('blue');
  });

  it('keeps the view when a value outside the deps changes', () => {
    const { rerender } = render(<ViewUser target="a" color="red" />);
    const [view] = liveViews();
    rerender(<ViewUser target="a" color="blue" />);
    expect(liveViews()).toEqual([view]);
  });

  it('rebuilds once when the deps change length, without a React warning', () => {
    const consoleError = jest.spyOn(console, 'error');
    const { rerender } = render(<SpreadDepsUser options={ONE_OPTION} />);
    const [first] = liveViews();

    rerender(<SpreadDepsUser options={TWO_OPTIONS} />);
    expect(first.isRemoved).toBe(true);
    const [second] = liveViews();
    expect(liveViews()).toHaveLength(1);

    // Shorter again, with a value the longer array also starts with.
    rerender(<SpreadDepsUser options={ONE_OPTION_AGAIN} />);
    expect(second.isRemoved).toBe(true);
    expect(liveViews()).toHaveLength(1);

    const [third] = liveViews();
    rerender(<SpreadDepsUser options={ONE_OPTION_AGAIN} />);
    expect(liveViews()).toEqual([third]);
    expect(consoleError).not.toHaveBeenCalled();
    consoleError.mockRestore();
  });

  it('treats a NaN dep as unchanged, like React', () => {
    const { rerender } = render(<SpreadDepsUser options={NAN_OPTION} />);
    const [view] = liveViews();
    rerender(<SpreadDepsUser options={NAN_OPTION} />);
    expect(liveViews()).toEqual([view]);
  });

  it('keeps the view across unrelated re-renders', () => {
    render(<TickingParent />);
    const [view] = liveViews();
    act(() => forceTick());
    expect(liveViews()).toEqual([view]);
  });

  it('gives a child the view through state, so it re-renders when the view is replaced', () => {
    const { rerender } = render(<ViewParent target="a" />);
    const [first] = liveViews();
    childViews = [];
    rerender(<ViewParent target="b" />);
    const [liveView] = liveViews();
    expect(liveView.target).toBe('b');
    expect(childViews.at(-1)).toBe(liveView);
    expect(childViews).not.toContain(first);
  });

  it('removes the view on unmount', () => {
    const { unmount } = render(<ViewUser target="a" />);
    const [view] = liveViews();
    unmount();
    expect(view.isRemoved).toBe(true);
    expect(liveViews()).toHaveLength(0);
  });

  it('removes the view once when an error boundary unmounts it', () => {
    const consoleError = jest.spyOn(console, 'error').mockImplementation(noop);
    const { rerender } = render(
      <ErrorBoundary>
        <ViewUser target="a" />
        <Thrower shouldThrow={false} />
      </ErrorBoundary>
    );
    const [view] = liveViews();
    rerender(
      <ErrorBoundary>
        <ViewUser target="a" />
        <Thrower shouldThrow />
      </ErrorBoundary>
    );
    consoleError.mockRestore();
    expect(screen.getByTestId('error')).toBeTruthy();
    expect(view.isRemoved).toBe(true);
    expect(liveViews()).toHaveLength(0);
  });

  it('creates nothing for a render that never commits', async () => {
    const resource = createResource();
    resource.suspend();
    render(
      <Suspense fallback={<i data-testid="fallback" />}>
        <ViewUser target="a" />
        <Suspender resource={resource} />
      </Suspense>
    );
    expect(screen.getByTestId('fallback')).toBeTruthy();
    expect(createdCount).toBe(0);

    await act(async () => resource.resolve());
    expect(liveViews()).toHaveLength(1);
  });

  it('removes the view while a Suspense boundary hides it and creates a new one on reveal', async () => {
    const resource = createResource();
    render(
      <Suspense fallback={<i data-testid="fallback" />}>
        <ViewUser target="a" />
        <Suspender resource={resource} />
      </Suspense>
    );
    const [first] = liveViews();

    act(() => resource.suspend());
    expect(screen.getByTestId('fallback')).toBeTruthy();
    expect(first.isRemoved).toBe(true);
    expect(liveViews()).toHaveLength(0);

    await act(async () => resource.resolve());
    expect(liveViews()).toHaveLength(1);
    expect(liveViews()[0]).not.toBe(first);
    expect(renderedViews.at(-1)).toBe(liveViews()[0]);
  });

  itWithActivity('removes the view on an <Activity> hide and creates a new one on show', () => {
    const { rerender } = render(<HiddenViewUser isVisible color="red" />);
    const [first] = liveViews();

    rerender(<HiddenViewUser isVisible={false} color="red" />);
    expect(first.isRemoved).toBe(true);
    expect(liveViews()).toHaveLength(0);

    rerender(<HiddenViewUser isVisible color="red" />);
    expect(liveViews()).toHaveLength(1);
    const [second] = liveViews();
    expect(second).not.toBe(first);
    expect(screen.getByTestId('view').textContent).toBe('a:red');
    expect(renderedViews.at(-1)).toBe(second);
  });

  itWithActivity('builds the view on show from values changed while hidden', () => {
    const { rerender } = render(<HiddenViewUser isVisible color="red" />);
    rerender(<HiddenViewUser isVisible={false} color="red" />);
    rerender(<HiddenViewUser isVisible={false} color="blue" />);
    rerender(<HiddenViewUser isVisible color="blue" />);
    expect(liveViews()).toHaveLength(1);
    expect(liveViews()[0].color).toBe('blue');
  });
});
