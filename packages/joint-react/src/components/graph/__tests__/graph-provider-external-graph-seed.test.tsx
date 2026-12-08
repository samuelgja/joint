/**
 * `<GraphProvider graph initialCells>` writes the seed into the external graph
 * when its store is built, before any child reads the graph. Children must not
 * see or write the graph before that, and the seed is the starting point, not a
 * change to report. Mostly rendered without StrictMode: its second effect pass
 * re-runs the children's effects after the seed and hides the ordering.
 */
import { useLayoutEffect } from 'react';
import { act, render } from '@testing-library/react';
import { dia } from '@joint/core';
import { GraphProvider } from '../graph-provider';
import { useGraph } from '../../../hooks/use-graph';
import { DEFAULT_CELL_NAMESPACE, GraphStore } from '../../../store/graph-store';
import { ELEMENT_MODEL_TYPE } from '../../../mvc/element-model';
import type { CellRecord } from '../../../types/cell.types';
import type { IncrementalCellsChange } from '../../../store/graph-projection';

const SEED: readonly CellRecord[] = [
  { id: 'seed', type: ELEMENT_MODEL_TYPE, position: { x: 0, y: 0 }, size: { width: 10, height: 10 } },
];
const NEXT_CELLS: readonly CellRecord[] = [{ ...SEED[0], id: 'next' }];
const NO_CELLS: readonly CellRecord[] = [];
const ONLY_DEFAULT_LAYER = [{ id: 'cells' }];
const NOT_STRICT = { reactStrictMode: false } as const;

/** The cell ids the child saw in its first layout effect. */
let seenIds: string[] = [];
/** What the provider reported to `onIncrementalCellsChange`. */
let reportedChanges: IncrementalCellsChange[] = [];

/** Copies the change: its maps are cleared once the callback returns. */
function recordChange({ added, changed, removed }: IncrementalCellsChange) {
  reportedChanges.push({ added: new Map(added), changed: new Map(changed), removed: new Set(removed) });
}

function ChildAddingInLayoutEffect() {
  const { graph } = useGraph();
  useLayoutEffect(() => {
    seenIds = graph.getCells().map((cell) => String(cell.id));
    graph.addCell({
      id: 'child',
      type: ELEMENT_MODEL_TYPE,
      position: { x: 1, y: 1 },
      size: { width: 5, height: 5 },
    });
  }, [graph]);
  return null;
}

function createGraphWithStaleCell() {
  const graph = new dia.Graph({}, { cellNamespace: DEFAULT_CELL_NAMESPACE });
  graph.addCell({
    id: 'stale',
    type: ELEMENT_MODEL_TYPE,
    position: { x: 0, y: 0 },
    size: { width: 1, height: 1 },
  });
  return graph;
}

/** The ids reported as added, in order. */
function reportedAddedIds(): string[] {
  return reportedChanges.flatMap(({ added }) => [...added.keys()].map(String));
}

beforeEach(() => {
  seenIds = [];
  reportedChanges = [];
});

describe('GraphProvider with an external graph and a seed', () => {
  it('seeds the graph before a child layout effect reads or writes it', () => {
    const graph = createGraphWithStaleCell();
    render(
      <GraphProvider graph={graph} initialCells={SEED}>
        <ChildAddingInLayoutEffect />
      </GraphProvider>,
      NOT_STRICT
    );
    expect(seenIds).toEqual(['seed']);
    expect(graph.getCells().map((cell) => cell.id)).toEqual(['seed', 'child']);
  });

  it('does not report the seed to onIncrementalCellsChange', async () => {
    const graph = createGraphWithStaleCell();
    await act(async () => {
      render(
        <GraphProvider graph={graph} initialCells={SEED} onIncrementalCellsChange={recordChange} />,
        NOT_STRICT
      );
    });
    expect(reportedChanges).toEqual([]);
  });

  it('reports a change made by a child after the seed', async () => {
    const graph = createGraphWithStaleCell();
    await act(async () => {
      render(
        <GraphProvider graph={graph} initialCells={SEED} onIncrementalCellsChange={recordChange}>
          <ChildAddingInLayoutEffect />
        </GraphProvider>,
        NOT_STRICT
      );
    });
    expect(reportedAddedIds()).toEqual(['child']);
  });

  it('seeds a store passed in over an external graph before a child layout effect', () => {
    const graph = createGraphWithStaleCell();
    const store = new GraphStore({ graph, initialCells: SEED });
    render(
      <GraphProvider store={store}>
        <ChildAddingInLayoutEffect />
      </GraphProvider>,
      NOT_STRICT
    );
    expect(seenIds).toEqual(['seed']);
    expect(graph.getCells().map((cell) => cell.id)).toEqual(['seed', 'child']);
  });

  // StrictMode builds the store twice for one mount. Cells without an id get a
  // new id each time, so a second seed showed up as removed + added.
  it('seeds once under StrictMode, and reports nothing', async () => {
    const graph = createGraphWithStaleCell();
    const onReset = jest.fn();
    graph.on('reset', onReset);
    const seedWithoutId = [{ type: ELEMENT_MODEL_TYPE, position: { x: 0, y: 0 } }];
    await act(async () => {
      render(
        <GraphProvider
          graph={graph}
          initialCells={seedWithoutId}
          onIncrementalCellsChange={recordChange}
        />,
        { reactStrictMode: true }
      );
    });
    expect(onReset).toHaveBeenCalledTimes(1);
    expect(reportedChanges).toEqual([]);
  });

  // The new store is built while the old provider is still mounted.
  it('seeds again when the provider is remounted with a new key', () => {
    const graph = createGraphWithStaleCell();
    const { rerender } = render(
      <GraphProvider key="first" graph={graph} initialCells={SEED} />,
      NOT_STRICT
    );
    graph.addCell({ id: 'user', type: ELEMENT_MODEL_TYPE });

    rerender(<GraphProvider key="second" graph={graph} initialCells={SEED} />);

    expect(graph.getCells().map((cell) => cell.id)).toEqual(['seed']);
  });

  it('applies the new controlled cells when key and cells change together', () => {
    const graph = createGraphWithStaleCell();
    const { rerender } = render(
      <GraphProvider key="first" graph={graph} cells={SEED} />,
      NOT_STRICT
    );

    rerender(<GraphProvider key="second" graph={graph} cells={NEXT_CELLS} />);

    expect(graph.getCells().map((cell) => cell.id)).toEqual(['next']);
  });

  it('clears an external graph for an empty controlled array', () => {
    const graph = createGraphWithStaleCell();
    render(<GraphProvider graph={graph} cells={NO_CELLS} />, NOT_STRICT);
    expect(graph.getCells()).toEqual([]);
  });

  it('removes an empty layer the controlled layers do not declare', () => {
    const graph = createGraphWithStaleCell();
    graph.addLayer({ id: 'extra' });
    render(<GraphProvider graph={graph} layers={ONLY_DEFAULT_LAYER} />, NOT_STRICT);
    expect(graph.getLayers().map((layer) => layer.id)).toEqual(['cells']);
  });
});
