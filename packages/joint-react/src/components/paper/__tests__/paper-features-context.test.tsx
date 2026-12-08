/**
 * A component wrapping `<Paper>` connects its features to each paper below it
 * through `PaperFeaturesContext`. Every `<Paper>` connects once its paper store
 * is registered and disconnects before the store is removed, on a hide, an
 * unmount and a replacement. Testing Library renders in StrictMode.
 */
import React, { Suspense, useCallback, useSyncExternalStore, type ReactNode } from 'react';
import { act, render } from '@testing-library/react';
import { GraphProvider } from '../../graph/graph-provider';
import { Paper } from '../paper';
import { PaperFeaturesContext } from '../../../context';
import { useGraphStore } from '../../../hooks/use-graph-store';
import type { PaperStore } from '../../../store';

const PAPER_STYLE = { width: 100, height: 100 } as const;

/** The paper stores connected right now. */
const connected = new Set<PaperStore>();
/** Connects and disconnects made to a store that was not registered. */
let unregisteredCalls: string[] = [];

function FeatureHost({ children }: Readonly<{ children: ReactNode }>) {
  const graphStore = useGraphStore();
  const connectPaperFeatures = useCallback(
    (paperStore: PaperStore) => {
      const { paperId } = paperStore;
      if (graphStore.getPaperStore(paperId) !== paperStore) unregisteredCalls.push(`connect ${paperId}`);
      if (connected.has(paperStore)) throw new Error(`${paperId} connected twice`);
      connected.add(paperStore);
      return () => {
        if (graphStore.getPaperStore(paperId) !== paperStore) {
          unregisteredCalls.push(`disconnect ${paperId}`);
        }
        connected.delete(paperStore);
      };
    },
    [graphStore]
  );
  return (
    <PaperFeaturesContext.Provider value={connectPaperFeatures}>{children}</PaperFeaturesContext.Provider>
  );
}

function connectedIds() {
  return [...connected].map((paperStore) => paperStore.paperId).toSorted((a, b) => a.localeCompare(b));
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

beforeEach(() => {
  connected.clear();
  unregisteredCalls = [];
});

afterEach(() => {
  expect(unregisteredCalls).toEqual([]);
});

describe('PaperFeaturesContext', () => {
  it('connects every paper below the provider', () => {
    render(
      <GraphProvider>
        <FeatureHost>
          <Paper id="one" style={PAPER_STYLE} />
          <Paper id="two" style={PAPER_STYLE} />
        </FeatureHost>
      </GraphProvider>
    );
    expect(connectedIds()).toEqual(['one', 'two']);
  });

  it('disconnects a removed paper and keeps the other connected', () => {
    function App({ hasSecond }: Readonly<{ hasSecond: boolean }>) {
      return (
        <GraphProvider>
          <FeatureHost>
            <Paper id="one" style={PAPER_STYLE} />
            {hasSecond && <Paper id="two" style={PAPER_STYLE} />}
          </FeatureHost>
        </GraphProvider>
      );
    }
    const { rerender } = render(<App hasSecond />);
    const first = [...connected].find((paperStore) => paperStore.paperId === 'one');
    rerender(<App hasSecond={false} />);
    expect(connectedIds()).toEqual(['one']);
    expect([...connected][0]).toBe(first);
  });

  it('disconnects everything on unmount', () => {
    const { unmount } = render(
      <GraphProvider>
        <FeatureHost>
          <Paper id="one" style={PAPER_STYLE} />
        </FeatureHost>
      </GraphProvider>
    );
    unmount();
    expect(connected.size).toBe(0);
  });

  it('connects nothing without a provider', () => {
    render(
      <GraphProvider>
        <Paper id="one" style={PAPER_STYLE} />
      </GraphProvider>
    );
    expect(connected.size).toBe(0);
  });

  itWithActivity('disconnects on an <Activity> hide and connects the new paper on show', () => {
    function App({ isVisible }: Readonly<{ isVisible: boolean }>) {
      return (
        <GraphProvider>
          <FeatureHost>
            <Paper id="one" style={PAPER_STYLE} />
            <ActivityHost isVisible={isVisible}>
              <Paper id="two" style={PAPER_STYLE} />
            </ActivityHost>
          </FeatureHost>
        </GraphProvider>
      );
    }
    const { rerender } = render(<App isVisible />);
    const firstTwo = [...connected].find((paperStore) => paperStore.paperId === 'two');

    rerender(<App isVisible={false} />);
    expect(connectedIds()).toEqual(['one']);

    rerender(<App isVisible />);
    expect(connectedIds()).toEqual(['one', 'two']);
    const secondTwo = [...connected].find((paperStore) => paperStore.paperId === 'two');
    expect(secondTwo).not.toBe(firstTwo);
  });

  it('disconnects while a Suspense boundary hides the paper and connects again on reveal', async () => {
    const resource = createResource();
    render(
      <GraphProvider>
        <FeatureHost>
          <Suspense fallback={null}>
            <Paper id="one" style={PAPER_STYLE} />
            <Suspender resource={resource} />
          </Suspense>
        </FeatureHost>
      </GraphProvider>
    );
    expect(connectedIds()).toEqual(['one']);

    act(() => resource.suspend());
    expect(connected.size).toBe(0);

    await act(async () => resource.resolve());
    expect(connectedIds()).toEqual(['one']);
  });
});
