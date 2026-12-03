import { dia } from '@joint/core';
import { DEFAULT_CELL_NAMESPACE } from '../graph-store';
import { graphProjection } from '../graph-projection';
import { ELEMENT_MODEL_TYPE } from '../../mvc/element-model';
import { LINK_MODEL_TYPE } from '../../mvc/link-model';
import type { CellRecord, ElementRecord, LinkRecord } from '../../types/cell.types';

const flush = () => new Promise<void>((resolve) => queueMicrotask(resolve));

function createGraph(): dia.Graph {
  return new dia.Graph({}, { cellNamespace: DEFAULT_CELL_NAMESPACE });
}

describe('graphProjection — incremental remove of element with connected links', () => {
  it('removes connected links from the container when element is removed', async () => {
    const graph = createGraph();
    const incrementalCallback = jest.fn();
    const view = graphProjection<ElementRecord, LinkRecord>({
      graph,
      onIncrementalCellsChange: incrementalCallback,
    });

    graph.addCells([
      {
        id: 'a',
        type: ELEMENT_MODEL_TYPE,
        position: { x: 0, y: 0 },
        size: { width: 10, height: 10 },
      },
      {
        id: 'b',
        type: ELEMENT_MODEL_TYPE,
        position: { x: 50, y: 0 },
        size: { width: 10, height: 10 },
      },
      {
        id: 'l1',
        type: LINK_MODEL_TYPE,
        source: { id: 'a' },
        target: { id: 'b' },
      },
    ]);
    await flush();
    incrementalCallback.mockClear();

    (graph.getCell('a') as dia.Element).remove();
    await flush();

    expect(view.cells.has('a')).toBe(false);
    expect(view.cells.has('l1')).toBe(false);
    expect(incrementalCallback).toHaveBeenCalled();
    view.destroy();
  });

  it('ignores graph-model attribute changes (graph.set) without throwing or polluting cache', async () => {
    const graph = createGraph();
    const incrementalCallback = jest.fn();
    const view = graphProjection<ElementRecord, LinkRecord>({
      graph,
      onIncrementalCellsChange: incrementalCallback,
    });

    expect(() => graph.set('customMeta', 'value')).not.toThrow();
    await flush();
    expect(view.cells.getSize()).toBe(0);
    expect(incrementalCallback).not.toHaveBeenCalled();
    view.destroy();
  });
});

describe('graphProjection — updateGraph branch coverage', () => {
  it('syncs the graph and notifies via normal graph events when flag is not "updateFromReact"', async () => {
    const graph = createGraph();
    const incrementalCallback = jest.fn();
    const view = graphProjection({ graph, onIncrementalCellsChange: incrementalCallback });
    const listener = jest.fn();
    view.cells.subscribe(listener);
    const cells: readonly CellRecord[] = [
      {
        id: 'a',
        type: ELEMENT_MODEL_TYPE,
        position: { x: 0, y: 0 },
        size: { width: 10, height: 10 },
      } as CellRecord,
    ];

    // No flag → updateGraph syncs the graph without React-origin tagging:
    // live reads see `'a'` immediately, and notifications defer to the normal microtask flush.
    view.updateGraph({ cells });
    expect(view.cells.has('a')).toBe(true);
    expect(listener).not.toHaveBeenCalled();
    expect(incrementalCallback).not.toHaveBeenCalled();

    await flush();
    expect(listener).toHaveBeenCalledTimes(1);
    expect(incrementalCallback).toHaveBeenCalledTimes(1);
    view.destroy();
  });

  it('handles a missing cell after syncCells (defensive continue)', () => {
    const graph = createGraph();
    const view = graphProjection({ graph });

    // Inject a stub `getCell` that returns undefined for 'phantom-id'.
    const realGetCell = graph.getCell.bind(graph);
    jest.spyOn(graph, 'getCell').mockImplementation(((id: unknown) => {
      if (id === 'phantom-id') return undefined as unknown as dia.Cell;
      return realGetCell(id as Parameters<typeof realGetCell>[0]);
    }) as typeof graph.getCell);

    // Pass a cell whose id will resolve to undefined post-sync. The internal
    // updateGraph result will include the id from cellIds and writeCell will
    // be skipped via the `continue` branch.
    const cells: readonly CellRecord[] = [
      {
        id: 'phantom-id',
        type: ELEMENT_MODEL_TYPE,
        position: { x: 0, y: 0 },
        size: { width: 10, height: 10 },
      } as CellRecord,
    ];

    expect(() => view.updateGraph({ cells, flag: 'updateFromReact' })).not.toThrow();
    expect(view.cells.has('phantom-id')).toBe(false);
    view.destroy();
  });
});
