/**
 * `useModel` creates a model during render and keeps it while the component is
 * mounted, hidden or not. `connect()` runs in a layout effect, so the model
 * listens only while the component is visible: a StrictMode replay, an
 * `<Activity>` hide, a `<Suspense>` boundary hiding mounted content and an
 * unmount all disconnect it.
 * Testing Library renders everything in StrictMode (see `jest-setup.ts`).
 */
import React, { Suspense, useState, useSyncExternalStore, type ReactNode } from 'react';
import { act, render, screen } from '@testing-library/react';
import { useModel } from '../use-model';

/** The models listening right now. */
const connectedModels = new Set<TestModel>();
/** Every model created. */
const createdModels: TestModel[] = [];

/** A stand-in for a JointJS model: inert when constructed, listening while connected. */
class TestModel {
  constructor(readonly source: string) {
    createdModels.push(this);
  }
  connect() {
    if (connectedModels.has(this)) throw new Error('connected twice');
    connectedModels.add(this);
    return () => {
      connectedModels.delete(this);
    };
  }
}

/** Every model value a component rendered, in order. */
let renderedModels: TestModel[] = [];

function ModelUser({ source }: Readonly<{ source: string }>) {
  const model = useModel(() => new TestModel(source), [source]);
  renderedModels.push(model);
  if (model.source !== source) throw new Error('rendered a model built for other deps');
  return <span data-testid="model">{model.source}</span>;
}

/** A model whose dep is NaN, which React treats as unchanged. */
function NanModelUser() {
  const model = useModel(() => new TestModel('nan'), [Number.NaN]);
  renderedModels.push(model);
  return null;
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

function HiddenModelUser({ isVisible }: Readonly<{ isVisible: boolean }>) {
  return (
    <ActivityHost isVisible={isVisible}>
      <ModelUser source="a" />
    </ActivityHost>
  );
}

/** Re-renders the mounted `TickingParent`. */
let forceTick = noop;

function TickingParent() {
  const [, setTick] = useState(0);
  forceTick = () => setTick((tick) => tick + 1);
  return <ModelUser source="a" />;
}

function lastModel() {
  return renderedModels.at(-1);
}

beforeEach(() => {
  connectedModels.clear();
  createdModels.length = 0;
  renderedModels = [];
});

describe('useModel', () => {
  it('returns the model on the first render and connects it after mount', () => {
    render(<ModelUser source="a" />);
    expect(renderedModels[0].source).toBe('a');
    expect([...connectedModels]).toEqual([lastModel()]);
    expect(screen.getByTestId('model').textContent).toBe('a');
  });

  it('keeps one connected model after a StrictMode replay', () => {
    render(<ModelUser source="a" />);
    expect([...connectedModels]).toEqual([lastModel()]);
  });

  it('keeps the same model across re-renders', () => {
    render(<TickingParent />);
    const model = lastModel();
    act(() => forceTick());
    expect(lastModel()).toBe(model);
    expect([...connectedModels]).toEqual([model]);
  });

  it('keeps the model when a dep is NaN, like React', () => {
    const { rerender } = render(<NanModelUser />);
    const [model] = connectedModels;
    rerender(<NanModelUser />);
    expect([...connectedModels]).toEqual([model]);
    expect(renderedModels.at(-1)).toBe(model);
  });

  it('replaces and disconnects the model when a dep changes', () => {
    const { rerender } = render(<ModelUser source="a" />);
    const first = lastModel();
    rerender(<ModelUser source="b" />);
    const second = lastModel();
    expect(second).not.toBe(first);
    expect(second?.source).toBe('b');
    expect([...connectedModels]).toEqual([second]);
  });

  it('disconnects the model on unmount', () => {
    const { unmount } = render(<ModelUser source="a" />);
    unmount();
    expect(connectedModels.size).toBe(0);
  });

  it('never connects a model of a render that never commits', async () => {
    const resource = createResource();
    resource.suspend();
    render(
      <Suspense fallback={<i data-testid="fallback" />}>
        <ModelUser source="a" />
        <Suspender resource={resource} />
      </Suspense>
    );
    expect(screen.getByTestId('fallback')).toBeTruthy();
    expect(createdModels.length).toBeGreaterThan(0);
    expect(connectedModels.size).toBe(0);

    await act(async () => resource.resolve());
    expect([...connectedModels]).toEqual([lastModel()]);
  });

  it('disconnects while a Suspense boundary hides it and reconnects the same model on reveal', async () => {
    const resource = createResource();
    render(
      <Suspense fallback={<i data-testid="fallback" />}>
        <ModelUser source="a" />
        <Suspender resource={resource} />
      </Suspense>
    );
    const model = lastModel();

    act(() => resource.suspend());
    expect(screen.getByTestId('fallback')).toBeTruthy();
    expect(connectedModels.size).toBe(0);

    await act(async () => resource.resolve());
    expect(lastModel()).toBe(model);
    expect([...connectedModels]).toEqual([model]);
  });

  itWithActivity('disconnects on an <Activity> hide and reconnects the same model on show', () => {
    const { rerender } = render(<HiddenModelUser isVisible />);
    const model = lastModel();

    rerender(<HiddenModelUser isVisible={false} />);
    expect(connectedModels.size).toBe(0);

    rerender(<HiddenModelUser isVisible />);
    expect(lastModel()).toBe(model);
    expect([...connectedModels]).toEqual([model]);
  });
});
