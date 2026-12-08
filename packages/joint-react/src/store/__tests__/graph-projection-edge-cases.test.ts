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
    const view = graphProjection<ElementRecord, LinkRecord>({ graph });
    view.connect({ onIncrementalCellsChange: incrementalCallback });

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
});

describe('graphProjection — updateGraph branch coverage', () => {
  it('handles a missing cell after syncCells (defensive continue)', () => {
    const graph = createGraph();
    const view = graphProjection({ graph });
    view.connect();

    // Inject a stub `getCell` that returns undefined for 'phantom-id'.
    const realGetCell = graph.getCell.bind(graph);
    jest.spyOn(graph, 'getCell').mockImplementation(((id: unknown) => {
      if (id === 'phantom-id') return undefined as unknown as dia.Cell;
      return realGetCell(id as Parameters<typeof realGetCell>[0]);
    }) as typeof graph.getCell);

    // Pass a cell whose id resolves to undefined after the sync: the graph does
    // not hold it, so no record is mirrored for it.
    const cells: readonly CellRecord[] = [
      {
        id: 'phantom-id',
        type: ELEMENT_MODEL_TYPE,
        position: { x: 0, y: 0 },
        size: { width: 10, height: 10 },
      } as CellRecord,
    ];

    expect(() => view.updateGraph({ cells })).not.toThrow();
    expect(view.cells.has('phantom-id')).toBe(false);
    view.destroy();
  });
});
