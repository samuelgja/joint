import { dia } from '@joint/core';
import { DEFAULT_CELL_NAMESPACE } from '../graph-store';
import { DEFER_COMMIT_BATCH_OPTION, graphProjection } from '../graph-projection';
import type { ElementRecord, LinkRecord } from '../../types/cell.types';
import { ELEMENT_MODEL_TYPE } from '../../mvc/element-model';
import { LINK_MODEL_TYPE } from '../../mvc/link-model';

function createGraph() {
  return new dia.Graph({}, { cellNamespace: DEFAULT_CELL_NAMESPACE });
}

function setup(initialTrackChanges?: boolean) {
  const graph = createGraph();
  const onIncrementalCellsChange = jest.fn();
  const view = graphProjection<ElementRecord, LinkRecord>({
    graph,
    onIncrementalCellsChange,
    initialTrackChanges,
  });
  return { graph, onIncrementalCellsChange, view };
}

function addElement(graph: dia.Graph, id: string, x = 10, y = 20, width = 100, height = 50) {
  graph.addCell({
    id,
    type: ELEMENT_MODEL_TYPE,
    position: { x, y },
    size: { width, height },
  });
}

function addLink(graph: dia.Graph, id: string, source: string, target: string) {
  graph.addCell({
    id,
    type: LINK_MODEL_TYPE,
    source: { id: source },
    target: { id: target },
  });
}

const flush = () => new Promise<void>((resolve) => queueMicrotask(resolve));

// Regression: a cell naming an undeclared layer made joint-core throw inside
// the React-origin batch (and inside core's own `sync-cells` batch), so every
// later change was reported as inside a batch. The input is rejected first.
describe('graphProjection.updateGraph — pre-batch layer validation', () => {
  it('throws before any batch opens when a cell names an undeclared layer and leaves the graph usable', async () => {
    const { graph, onIncrementalCellsChange, view } = setup();
    const onBatchStart = jest.fn();
    graph.on('batch:start', onBatchStart);

    expect(() =>
      view.updateGraph({
        cells: [{ id: 'orphan', type: ELEMENT_MODEL_TYPE, layer: 'missing' } as ElementRecord],
        flag: 'updateFromReact',
      })
    ).toThrow(/cell "orphan" names layer "missing"/);

    expect(onBatchStart).not.toHaveBeenCalled();
    expect(graph.hasActiveBatch('updateFromReact')).toBe(false);
    expect(graph.hasActiveBatch('sync-cells')).toBe(false);

    // A later graph-origin change reports normally outside any batch.
    onIncrementalCellsChange.mockClear();
    addElement(graph, 'later');
    await flush();
    expect(onIncrementalCellsChange).toHaveBeenCalledTimes(1);
    expect(onIncrementalCellsChange.mock.calls[0][0].added.has('later')).toBe(true);
    view.destroy();
  });

  it('throws before any batch opens on an invalid layer record', () => {
    const { graph, view } = setup();
    const onBatchStart = jest.fn();
    graph.on('batch:start', onBatchStart);

    expect(() =>
      view.updateGraph({ layers: [{ id: '' }], flag: 'updateFromReact' })
    ).toThrow(/empty layer id/);
    expect(() =>
      view.updateGraph({ layers: [{ id: 'a', type: 'Nope' }], flag: 'updateFromReact' })
    ).toThrow(/type "Nope"/);
    expect(() =>
      view.updateGraph({ layers: [{ id: 'a' }, { id: 'a' }], flag: 'updateFromReact' })
    ).toThrow(/declared twice/);

    expect(onBatchStart).not.toHaveBeenCalled();
    expect(graph.hasActiveBatch('updateFromReact')).toBe(false);
    expect(graph.getLayers().map((layer) => layer.id)).toEqual(['cells']);
    view.destroy();
  });

  it('accepts a layer declared in the same commit', () => {
    const { graph, view } = setup();
    view.updateGraph({
      layers: [{ id: 'fresh' }],
      cells: [{ id: 'x', type: ELEMENT_MODEL_TYPE, layer: 'fresh' } as ElementRecord],
      flag: 'updateFromReact',
    });
    expect(graph.getCell('x').layer()).toBe('fresh');
    expect(view.cells.has('x')).toBe(true);
    view.destroy();
  });
});

describe('graphProjection — event routing & incremental deltas', () => {
  it('emits added, changed, and removed deltas for elements and links', async () => {
    const { graph, onIncrementalCellsChange, view } = setup();
    addElement(graph, 'el-1');
    addElement(graph, 'el-2');
    await flush();

    expect(onIncrementalCellsChange).toHaveBeenCalledTimes(1);
    expect(onIncrementalCellsChange.mock.calls[0][0].added.has('el-1')).toBe(true);
    expect(onIncrementalCellsChange.mock.calls[0][0].added.has('el-2')).toBe(true);
    onIncrementalCellsChange.mockClear();

    addLink(graph, 'link-1', 'el-1', 'el-2');
    await flush();
    expect(onIncrementalCellsChange.mock.calls[0][0].added.has('link-1')).toBe(true);
    onIncrementalCellsChange.mockClear();

    (graph.getCell('el-1') as dia.Element).position(50, 60);
    await flush();
    expect(onIncrementalCellsChange.mock.calls[0][0].changed.has('el-1')).toBe(true);
    onIncrementalCellsChange.mockClear();

    (graph.getCell('el-1') as dia.Element).remove();
    await flush();
    expect(onIncrementalCellsChange.mock.calls[0][0].removed.has('el-1')).toBe(true);
    expect(onIncrementalCellsChange.mock.calls[0][0].removed.has('link-1')).toBe(true);
    view.destroy();
  });

  it('flushes synchronously on graph.resetCells (bypasses scheduler)', () => {
    const { graph, onIncrementalCellsChange, view } = setup();
    addElement(graph, 'el-1');

    onIncrementalCellsChange.mockClear();
    graph.resetCells([
      {
        id: 'reset-el',
        type: ELEMENT_MODEL_TYPE,
        position: { x: 0, y: 0 },
        size: { width: 50, height: 50 },
      },
    ]);

    expect(onIncrementalCellsChange).toHaveBeenCalledTimes(1);
    const [[{ added, removed }]] = onIncrementalCellsChange.mock.calls;
    expect(added.has('reset-el')).toBe(true);
    expect(removed.has('el-1')).toBe(true);
    expect(view.cells.has('reset-el')).toBe(true);
    expect(view.cells.has('el-1')).toBe(false);
    view.destroy();
  });

  it('ignores add, change, and remove events tagged with isUpdateFromReact', async () => {
    const { graph, onIncrementalCellsChange, view } = setup();
    const allListener = jest.fn();
    view.cells.subscribe(allListener);

    graph.addCell(
      {
        id: 'el-1',
        type: ELEMENT_MODEL_TYPE,
        position: { x: 0, y: 0 },
        size: { width: 50, height: 50 },
      },
      { isUpdateFromReact: true }
    );
    await flush();
    expect(onIncrementalCellsChange).not.toHaveBeenCalled();
    expect(allListener).not.toHaveBeenCalled();

    const element = graph.getCell('el-1') as dia.Element;
    element.position(50, 60, { isUpdateFromReact: true });
    await flush();
    expect(onIncrementalCellsChange).not.toHaveBeenCalled();

    element.remove({ isUpdateFromReact: true });
    await flush();
    expect(onIncrementalCellsChange).not.toHaveBeenCalled();
    view.destroy();
  });

  it('defers incremental delta until outermost batch stops while notifying cell subscribers live', async () => {
    const { graph, onIncrementalCellsChange, view } = setup();
    const allListener = jest.fn();
    view.cells.subscribe(allListener);

    graph.startBatch('outer');
    graph.startBatch('inner');
    addElement(graph, 'el-1');
    await flush();

    // Live cell subscribers notify during plain batches; incremental callback waits for batchDepth === 0.
    expect(allListener).toHaveBeenCalledTimes(1);
    expect(onIncrementalCellsChange).not.toHaveBeenCalled();

    graph.stopBatch('inner');
    await flush();
    expect(onIncrementalCellsChange).not.toHaveBeenCalled();

    graph.stopBatch('outer');
    await flush();
    expect(onIncrementalCellsChange).toHaveBeenCalledTimes(1);
    expect(onIncrementalCellsChange.mock.calls[0][0].added.has('el-1')).toBe(true);
    view.destroy();
  });

  it('syncs unified elements and links in updateGraph and suppresses incremental echo for updateFromReact', async () => {
    const { graph, onIncrementalCellsChange, view } = setup();
    const cells: ReadonlyArray<ElementRecord | LinkRecord> = [
      {
        id: 'a',
        type: ELEMENT_MODEL_TYPE,
        position: { x: 10, y: 20 },
        size: { width: 100, height: 50 },
      } as ElementRecord,
      {
        id: 'b',
        type: ELEMENT_MODEL_TYPE,
        position: { x: 50, y: 0 },
        size: { width: 10, height: 10 },
      } as ElementRecord,
      {
        id: 'l1',
        type: LINK_MODEL_TYPE,
        source: { id: 'a' },
        target: { id: 'b' },
      } as LinkRecord,
    ];

    view.updateGraph({ cells, flag: 'updateFromReact' });
    await flush();

    expect(onIncrementalCellsChange).not.toHaveBeenCalled();
    expect((graph.getCell('a') as dia.Element).position()).toEqual({ x: 10, y: 20 });
    expect((graph.getCell('l1') as dia.Link).source()).toEqual({ id: 'a' });
    expect((graph.getCell('l1') as dia.Link).target()).toEqual({ id: 'b' });

    view.updateGraph({ cells: [], flag: 'updateFromReact' });
    await flush();
    expect(graph.getCell('a')).toBeUndefined();
    expect(view.cells.getSize()).toBe(0);
    view.destroy();
  });

  it('stops listening and freezes reads after destroy()', async () => {
    const { graph, onIncrementalCellsChange, view } = setup();
    addElement(graph, 'el-1', 10, 20);
    await flush();
    onIncrementalCellsChange.mockClear();

    const snapBefore = view.cells.getSnapshot();
    const idsBefore = view.cells.getIds();
    const allListener = jest.fn();
    view.cells.subscribe(allListener);

    view.destroy();

    (graph.getCell('el-1') as dia.Element).position(99, 99);
    addElement(graph, 'el-2');
    await flush();

    expect(onIncrementalCellsChange).not.toHaveBeenCalled();
    expect(allListener).not.toHaveBeenCalled();
    // Frozen post-destroy reads stay referentially stable.
    expect(view.cells.getSnapshot()).toBe(snapBefore);
    expect(view.cells.getIds()).toBe(idsBefore);
    expect(view.cells.getSize()).toBe(1);
    expect(view.cells.has('el-1')).toBe(true);
    expect(view.cells.has('el-2')).toBe(false);
    expect(view.cells.get('el-1')?.position).toEqual({ x: 10, y: 20 });
  });
});

describe('graphProjection.cells — ReadonlyContainer invariants & lazy memoization', () => {
  it('returns undefined/false for missing ids and memoizes getSnapshot within a commit', async () => {
    const { graph, view } = setup();
    expect(view.cells.get('a')).toBeUndefined();
    expect(view.cells.has('a')).toBe(false);
    expect(view.cells.getSize()).toBe(0);

    addElement(graph, 'a', 1, 2);
    addElement(graph, 'b', 3, 4);
    await flush();

    const readerA = view.cells.getSnapshot();
    const readerB = view.cells.getSnapshot();
    expect(readerA).toBe(readerB);
    expect(readerA).toHaveLength(2);
    expect(view.cells.getSize()).toBe(2);

    // Held snapshot is never mutated by subsequent edits or removals.
    (graph.getCell('a') as dia.Element).position(100, 200);
    await flush();
    const afterEdit = view.cells.getSnapshot();
    expect(afterEdit).not.toBe(readerA);
    expect(readerA.find((c) => c.id === 'a')?.position).toEqual({ x: 1, y: 2 });
    expect(afterEdit.find((c) => c.id === 'a')?.position).toEqual({ x: 100, y: 200 });

    (graph.getCell('a') as dia.Element).remove();
    await flush();
    expect(view.cells.has('a')).toBe(false);
    expect(view.cells.get('a')).toBeUndefined();
    expect(view.cells.getSize()).toBe(1);
    expect(readerA).toHaveLength(2);
    view.destroy();
  });

  it('keeps getIds() referentially identical across data-only commits and invalidates on structural changes', async () => {
    const { graph, view } = setup();
    addElement(graph, 'a', 1, 2);
    addElement(graph, 'b', 3, 4);
    await flush();

    const idsBefore = view.cells.getIds();
    expect(idsBefore).toEqual(['a', 'b']);

    // Data/position edit: getIds() stays the exact same reference (O(1) drags).
    (graph.getCell('a') as dia.Element).position(9, 9);
    await flush();
    expect(view.cells.getIds()).toBe(idsBefore);

    // Add invalidates getIds().
    addElement(graph, 'c', 5, 6);
    await flush();
    const idsAfterAdd = view.cells.getIds();
    expect(idsAfterAdd).not.toBe(idsBefore);
    expect(idsAfterAdd).toEqual(['a', 'b', 'c']);

    // Same-count swap (remove + add in one reset) invalidates getIds().
    graph.resetCells([
      { id: 'x', type: ELEMENT_MODEL_TYPE, position: { x: 0, y: 0 }, size: { width: 10, height: 10 } },
      { id: 'y', type: ELEMENT_MODEL_TYPE, position: { x: 0, y: 0 }, size: { width: 10, height: 10 } },
      { id: 'z', type: ELEMENT_MODEL_TYPE, position: { x: 0, y: 0 }, size: { width: 10, height: 10 } },
    ]);
    const idsAfterSwap = view.cells.getIds();
    expect(idsAfterSwap).not.toBe(idsAfterAdd);
    expect(idsAfterSwap).toEqual(['x', 'y', 'z']);
    view.destroy();
  });

  it('supports multiple subscribeById listeners, isolates unrelated ids, and cleans up on unsubscribe', async () => {
    const { graph, view } = setup();
    addElement(graph, 'a', 1, 2);
    await flush();

    const listener1 = jest.fn();
    const listener2 = jest.fn();
    const unsub1 = view.cells.subscribeById('a', listener1);
    const unsub2 = view.cells.subscribeById('a', listener2);

    // Unrelated cell add does not notify 'a'.
    addElement(graph, 'b', 3, 4);
    await flush();
    expect(listener1).not.toHaveBeenCalled();
    expect(listener2).not.toHaveBeenCalled();

    // Update 'a' notifies both listeners once.
    (graph.getCell('a') as dia.Element).position(10, 20);
    await flush();
    expect(listener1).toHaveBeenCalledTimes(1);
    expect(listener2).toHaveBeenCalledTimes(1);

    // Unsubscribing one leaves the other active.
    unsub1();
    (graph.getCell('a') as dia.Element).position(30, 40);
    await flush();
    expect(listener1).toHaveBeenCalledTimes(1);
    expect(listener2).toHaveBeenCalledTimes(2);

    // Unsubscribing the last cleans up cleanly.
    unsub2();
    (graph.getCell('a') as dia.Element).remove();
    await flush();
    expect(listener2).toHaveBeenCalledTimes(2);
    view.destroy();
  });

  it('computes getSize() in O(L) without calling graph.getCells()', () => {
    const { graph, view } = setup();
    addElement(graph, 'a');
    addElement(graph, 'b');
    const getCellsSpy = jest.spyOn(graph, 'getCells');

    expect(view.cells.getSize()).toBe(2);
    expect(getCellsSpy).not.toHaveBeenCalled();

    getCellsSpy.mockRestore();
    view.destroy();
  });

  it('stress — 1,000 deterministic ops keep live snapshot and graph in sync', async () => {
    const { graph, view } = setup();
    const oracle = new Map<string, number>();
    let seed = 1;
    const rand = (): number => {
      seed = (seed * 9301 + 49_297) % 233_280;
      return seed / 233_280;
    };

    for (let index = 0; index < 1000; index++) {
      const id = `k${Math.floor(rand() * 100)}`;
      if (rand() < 0.7) {
        const existing = graph.getCell(id) as dia.Element | undefined;
        if (existing) {
          existing.position(index, index);
        } else {
          addElement(graph, id, index, index);
        }
        oracle.set(id, index);
      } else {
        graph.getCell(id)?.remove();
        oracle.delete(id);
      }
    }
    await flush();

    expect(view.cells.getSize()).toBe(oracle.size);
    expect(view.cells.getSnapshot()).toHaveLength(oracle.size);
    for (const [id, expectedX] of oracle) {
      expect(view.cells.get(id)?.position).toEqual({ x: expectedX, y: expectedX });
    }
    view.destroy();
  });
});

describe('graphProjection — transaction isolation, layer moves, changeId, ordering & re-entrancy', () => {
  it('freezes useSyncExternalStore readers across deferred transaction awaits, including reset and destroy', async () => {
    const { graph, view } = setup();
    addElement(graph, 'a', 10, 20);
    await flush();

    const preIds = view.cells.getIds();
    const preSnap = view.cells.getSnapshot();
    const listener = jest.fn();
    view.cells.subscribe(listener);

    graph.startBatch('tx', { [DEFER_COMMIT_BATCH_OPTION]: true });
    (graph.getCell('a') as dia.Element).position(99, 99);
    addElement(graph, 'b', 50, 50);
    await flush();

    // Readers see the exact frozen pre-transaction snapshot while the deferred batch is open.
    expect(listener).not.toHaveBeenCalled();
    expect(view.cells.getIds()).toBe(preIds);
    expect(view.cells.getSnapshot()).toBe(preSnap);
    expect(view.cells.getSize()).toBe(1);
    expect(view.cells.has('b')).toBe(false);
    expect(view.cells.get('a')?.position).toEqual({ x: 10, y: 20 });

    // Even a resetCells mid-transaction stays isolated until batch:stop.
    graph.resetCells([
      { id: 'c', type: ELEMENT_MODEL_TYPE, position: { x: 7, y: 8 }, size: { width: 10, height: 10 } },
    ]);
    expect(view.cells.getSnapshot()).toBe(preSnap);
    expect(view.cells.has('c')).toBe(false);

    graph.stopBatch('tx', { [DEFER_COMMIT_BATCH_OPTION]: true });
    await flush();

    expect(listener).toHaveBeenCalledTimes(1);
    expect(view.cells.has('c')).toBe(true);
    expect(view.cells.has('a')).toBe(false);
    expect(view.cells.get('c')?.position).toEqual({ x: 7, y: 8 });
    view.destroy();
  });

  it('keeps frozen snapshot intact when destroyed mid-transaction', async () => {
    const { graph, view } = setup();
    addElement(graph, 'a', 1, 2);
    await flush();

    const preSnap = view.cells.getSnapshot();
    graph.startBatch('tx', { [DEFER_COMMIT_BATCH_OPTION]: true });
    (graph.getCell('a') as dia.Element).position(500, 500);
    view.destroy();

    expect(view.cells.getSnapshot()).toBe(preSnap);
    expect(view.cells.get('a')?.position).toEqual({ x: 1, y: 2 });
    graph.stopBatch('tx', { [DEFER_COMMIT_BATCH_OPTION]: true });
  });

  it('treats moveCellBetweenLayers as a change (not remove+add) and preserves structural sharing', async () => {
    const { graph, onIncrementalCellsChange, view } = setup();
    graph.addLayer({ id: 'overlay' });
    graph.addCell({
      id: 'a',
      type: ELEMENT_MODEL_TYPE,
      position: { x: 10, y: 20 },
      size: { width: 100, height: 50 },
      data: { label: 'keep-me' },
    });
    await flush();

    const before = view.cells.get('a') as ElementRecord;
    expect(before.layer).toBeUndefined();
    onIncrementalCellsChange.mockClear();

    graph.getCell('a')!.layer('overlay');
    await flush();

    const after = view.cells.get('a') as ElementRecord;
    expect(after.layer).toBe('overlay');
    // Preserved sub-references via recordCache + mergeCellRecord
    expect(after.position).toBe(before.position);
    expect(after.size).toBe(before.size);
    expect(after.data).toBe(before.data);

    expect(onIncrementalCellsChange).toHaveBeenCalledTimes(1);
    const [[{ added, changed, removed }]] = onIncrementalCellsChange.mock.calls;
    expect(added.size).toBe(0);
    expect(removed.size).toBe(0);
    expect(changed.has('a')).toBe(true);
    view.destroy();
  });

  it('handles changeId by migrating cache, notifying both ids, and reporting remove+add', async () => {
    const { graph, onIncrementalCellsChange, view } = setup();
    addElement(graph, 'old-id', 10, 20);
    await flush();
    expect(view.cells.get('old-id')).toBeDefined();
    const onOld = jest.fn();
    const onNew = jest.fn();
    view.cells.subscribeById('old-id', onOld);
    view.cells.subscribeById('new-id', onNew);
    onIncrementalCellsChange.mockClear();

    graph.getCell('old-id')!.set('id', 'new-id');
    await flush();

    expect(view.cells.has('old-id')).toBe(false);
    expect(view.cells.has('new-id')).toBe(true);
    expect(view.cells.getIds()).toEqual(['new-id']);
    expect(onOld).toHaveBeenCalledTimes(1);
    expect(onNew).toHaveBeenCalledTimes(1);
    const [[{ added, removed }]] = onIncrementalCellsChange.mock.calls;
    expect(removed.has('old-id')).toBe(true);
    expect(added.has('new-id')).toBe(true);
    view.destroy();
  });

  it('invalidates getIds() and getSnapshot() order on sort and layers:sort', async () => {
    const { graph, view } = setup();
    graph.addLayer({ id: 'top' });
    graph.addCell({
      id: 'a',
      type: ELEMENT_MODEL_TYPE,
      position: { x: 0, y: 0 },
      size: { width: 10, height: 10 },
      z: 2,
    });
    graph.addCell({
      id: 'b',
      type: ELEMENT_MODEL_TYPE,
      position: { x: 0, y: 0 },
      size: { width: 10, height: 10 },
      z: 1,
    });
    graph.addCell({
      id: 'c',
      type: ELEMENT_MODEL_TYPE,
      position: { x: 0, y: 0 },
      size: { width: 10, height: 10 },
      layer: 'top',
    });
    await flush();

    const idsBefore = view.cells.getIds();
    expect(idsBefore).toEqual(['b', 'a', 'c']);

    // Reorder within layer via z-index change (`sort` event)
    graph.getCell('b')!.set('z', 10);
    await flush();
    const idsAfterSort = view.cells.getIds();
    expect(idsAfterSort).not.toBe(idsBefore);
    expect(idsAfterSort).toEqual(['a', 'b', 'c']);
    expect(view.cells.getSnapshot().map((cell) => cell.id)).toEqual(['a', 'b', 'c']);

    // Reorder layers (`layers:sort`)
    graph.moveLayer('top', { before: 'cells' });
    await flush();
    expect(view.cells.getIds()).toEqual(['c', 'a', 'b']);
    expect(view.cells.getSnapshot().map((cell) => cell.id)).toEqual(['c', 'a', 'b']);
    view.destroy();
  });

  it('preserves outer reconcileCapture across re-entrant updateGraph calls', () => {
    const { graph, view } = setup();
    let didReenter = false;
    graph.on('add', (cell: dia.Cell) => {
      if (cell.id === 'outer' && !didReenter) {
        didReenter = true;
        view.updateGraph({
          cells: [
            {
              id: 'outer',
              type: ELEMENT_MODEL_TYPE,
              position: { x: 0, y: 0 },
              size: { width: 10, height: 10 },
            } as ElementRecord,
            {
              id: 'inner',
              type: ELEMENT_MODEL_TYPE,
              position: { x: 20, y: 20 },
              size: { width: 10, height: 10 },
            } as ElementRecord,
          ],
          flag: 'updateFromReact',
        });
      }
    });

    const onAfter = jest.fn();
    view.cells.subscribeById('after', onAfter);

    view.updateGraph({
      cells: [
        {
          id: 'outer',
          type: ELEMENT_MODEL_TYPE,
          position: { x: 0, y: 0 },
          size: { width: 10, height: 10 },
        } as ElementRecord,
        {
          id: 'after',
          type: ELEMENT_MODEL_TYPE,
          position: { x: 40, y: 40 },
          size: { width: 10, height: 10 },
        } as ElementRecord,
      ],
      flag: 'updateFromReact',
    });

    // The outer capture remained active after the re-entrant call returned, so 'after' notified.
    expect(onAfter).toHaveBeenCalledTimes(1);
    expect(view.cells.has('after')).toBe(true);
    view.destroy();
  });

  it('toggles incremental tracking dynamically via setIncrementalTracking without stale deltas', async () => {
    const { graph, onIncrementalCellsChange, view } = setup(false);
    addElement(graph, 'a', 1, 2);
    await flush();
    expect(onIncrementalCellsChange).not.toHaveBeenCalled();

    view.setIncrementalTracking(true);
    addElement(graph, 'b', 3, 4);
    await flush();
    expect(onIncrementalCellsChange).toHaveBeenCalledTimes(1);
    expect(onIncrementalCellsChange.mock.calls[0][0].added.has('b')).toBe(true);
    expect(onIncrementalCellsChange.mock.calls[0][0].added.has('a')).toBe(false);

    onIncrementalCellsChange.mockClear();
    view.setIncrementalTracking(false);
    addElement(graph, 'c', 5, 6);
    await flush();
    expect(onIncrementalCellsChange).not.toHaveBeenCalled();
    view.destroy();
  });

  it('handles LAYOUT_UPDATE_EVENT without spurious incremental deltas for already-live cells', async () => {
    const { graph, onIncrementalCellsChange, view } = setup();
    addElement(graph, 'a', 0, 0);
    addElement(graph, 'b', 50, 0);
    await flush();
    expect(view.cells.get('a')).toBeDefined();
    const onCellA = jest.fn();
    view.cells.subscribeById('a', onCellA);
    onIncrementalCellsChange.mockClear();

    const cellA = graph.getCell('a') as dia.Element;
    // Viewport uncull (`layout:update` add for an already-live cell) must NOT emit incremental deltas.
    graph.trigger('layout:update', {
      changes: new Map([['a', { type: 'add', data: cellA }]]),
    });
    await flush();
    expect(onIncrementalCellsChange).not.toHaveBeenCalled();
    expect(onCellA).not.toHaveBeenCalled();

    // Viewport culling (`layout:update` remove while cell is still in dia.Graph) must NOT evict.
    graph.trigger('layout:update', {
      changes: new Map([['a', { type: 'remove', data: cellA }]]),
    });
    await flush();
    expect(view.cells.has('a')).toBe(true);
    expect(onIncrementalCellsChange).not.toHaveBeenCalled();

    // Silent position update followed by layout:update refreshes cached record & subscribers only.
    cellA.set('position', { x: 123, y: 456 }, { silent: true });
    graph.trigger('layout:update', {
      changes: new Map([['a', { type: 'change', data: cellA }]]),
    });
    await flush();
    expect(view.cells.get('a')?.position).toEqual({ x: 123, y: 456 });
    expect(onCellA).toHaveBeenCalledTimes(1);
    expect(onIncrementalCellsChange).not.toHaveBeenCalled();

    // Missing cell arriving in layout:update evicts cached record cleanly.
    const cellB = graph.getCell('b') as dia.Element;
    expect(view.cells.get('b')).toBeDefined();
    cellB.remove({ silent: true });
    graph.trigger('layout:update', {
      changes: new Map([
        ['b', { type: 'change', data: cellB }],
        ['ghost', { type: 'remove', data: cellA }],
      ]),
    });
    await flush();
    expect(view.cells.has('b')).toBe(false);
    view.destroy();
  });

  it('flushes live cell subscribers when a deferred batch closes inside an outer plain batch', async () => {
    const { graph, onIncrementalCellsChange, view } = setup();
    addElement(graph, 'a', 0, 0);
    await flush();
    onIncrementalCellsChange.mockClear();

    const listener = jest.fn();
    view.cells.subscribeById('a', listener);

    graph.startBatch('outer');
    graph.startBatch('inner-tx', { [DEFER_COMMIT_BATCH_OPTION]: true });
    (graph.getCell('a') as dia.Element).position(77, 88);
    await flush();
    expect(listener).not.toHaveBeenCalled();

    // Closing the inner deferred batch flushes cell subscribers live, while incremental waits for outer.
    graph.stopBatch('inner-tx', { [DEFER_COMMIT_BATCH_OPTION]: true });
    await flush();
    expect(listener).toHaveBeenCalledTimes(1);
    expect(view.cells.get('a')?.position).toEqual({ x: 77, y: 88 });
    expect(onIncrementalCellsChange).not.toHaveBeenCalled();

    graph.stopBatch('outer');
    await flush();
    expect(onIncrementalCellsChange).toHaveBeenCalledTimes(1);
    view.destroy();
  });

  it('updates existing cached cells in-place on controlled updateGraph and notifies subscribers', () => {
    const { graph, view } = setup();
    addElement(graph, 'a', 10, 20);
    expect(view.cells.get('a')?.position).toEqual({ x: 10, y: 20 });

    const listener = jest.fn();
    view.cells.subscribeById('a', listener);

    view.updateGraph({
      cells: [
        {
          id: 'a',
          type: ELEMENT_MODEL_TYPE,
          position: { x: 99, y: 100 },
          size: { width: 100, height: 50 },
        } as ElementRecord,
      ],
      flag: 'updateFromReact',
    });

    expect(listener).toHaveBeenCalledTimes(1);
    expect(view.cells.get('a')?.position).toEqual({ x: 99, y: 100 });
    view.destroy();
    // Second destroy() is a safe no-op.
    expect(() => view.destroy()).not.toThrow();
  });

  it('handles nested deferred batches, React-tagged reset/changeId, and graph.set("id") safely', async () => {
    const { graph, onIncrementalCellsChange, view } = setup();
    addElement(graph, 'a', 1, 2);
    await flush();
    const preSnap = view.cells.getSnapshot();
    onIncrementalCellsChange.mockClear();

    // Nested deferred batches stay frozen until the outermost deferred batch stops.
    graph.startBatch('outer-tx', { [DEFER_COMMIT_BATCH_OPTION]: true });
    graph.startBatch('inner-tx', { [DEFER_COMMIT_BATCH_OPTION]: true });
    (graph.getCell('a') as dia.Element).position(50, 60);
    graph.stopBatch('inner-tx', { [DEFER_COMMIT_BATCH_OPTION]: true });
    expect(view.cells.getSnapshot()).toBe(preSnap);
    graph.stopBatch('outer-tx', { [DEFER_COMMIT_BATCH_OPTION]: true });
    await flush();
    expect(view.cells.get('a')?.position).toEqual({ x: 50, y: 60 });

    // React-tagged reset and changeId outside updateGraph are ignored; graph.set('id') is ignored.
    onIncrementalCellsChange.mockClear();
    graph.set('id', 'graph-new-id');
    graph.getCell('a')!.set('id', 'a-renamed', { isUpdateFromReact: true });
    graph.resetCells([], { isUpdateFromReact: true });
    await flush();
    expect(onIncrementalCellsChange).not.toHaveBeenCalled();

    // Unbalanced deferred batch:stop is a safe no-op.
    graph.stopBatch('nonexistent', { [DEFER_COMMIT_BATCH_OPTION]: true });

    // Reordering layers via React-origin updateGraph invalidates cell snapshot & id order.
    graph.addLayer({ id: 'top' });
    graph.addCell({
      id: 'c-base',
      type: ELEMENT_MODEL_TYPE,
      position: { x: 0, y: 0 },
      size: { width: 10, height: 10 },
    });
    graph.addCell({
      id: 'c-top',
      type: ELEMENT_MODEL_TYPE,
      position: { x: 0, y: 0 },
      size: { width: 10, height: 10 },
      layer: 'top',
    });
    await flush();
    const idsBeforeReorder = view.cells.getIds();
    expect(idsBeforeReorder).toEqual(['c-base', 'c-top']);

    view.updateGraph({
      layers: [{ id: 'top' }, { id: 'cells', isDefault: true }],
      flag: 'updateFromReact',
      isControlledSync: true,
    });
    expect(view.cells.getIds()).toEqual(['c-top', 'c-base']);

    // Silent removal of an added/changed cell before microtask flush omits missing records cleanly.
    onIncrementalCellsChange.mockClear();
    addElement(graph, 'ephemeral', 1, 2);
    graph.getCell('ephemeral')!.remove({ silent: true });
    await flush();
    expect(onIncrementalCellsChange).not.toHaveBeenCalled();

    view.destroy();
  });

  it('patches materialized snapshot in O(K) for small edits and invalidates order on controlled z/layer changes', async () => {
    const { graph, view } = setup();
    graph.addLayer({ id: 'overlay' });
    graph.addCells([
      { id: 'a', type: ELEMENT_MODEL_TYPE, position: { x: 0, y: 0 }, size: { width: 10, height: 10 }, z: 1 },
      { id: 'b', type: ELEMENT_MODEL_TYPE, position: { x: 10, y: 0 }, size: { width: 10, height: 10 }, z: 2 },
      { id: 'c', type: ELEMENT_MODEL_TYPE, position: { x: 20, y: 0 }, size: { width: 10, height: 10 }, z: 3 },
      { id: 'd', type: ELEMENT_MODEL_TYPE, position: { x: 30, y: 0 }, size: { width: 10, height: 10 }, z: 4 },
    ]);
    await flush();

    const snap1 = view.cells.getSnapshot();
    expect(snap1.map((cell) => cell.id)).toEqual(['a', 'b', 'c', 'd']);

    // Single-cell position change uses O(K) patchBaseSnapshot without mutating snap1.
    (graph.getCell('a') as dia.Element).position(99, 88);
    await flush();
    const snap2 = view.cells.getSnapshot();
    expect(snap2).not.toBe(snap1);
    expect(snap1[0].position).toEqual({ x: 0, y: 0 });
    expect(snap2[0].position).toEqual({ x: 99, y: 88 });

    // Second single-cell patch reuses existing snapshotIndex without rebuilding it.
    (graph.getCell('b') as dia.Element).position(77, 66);
    await flush();
    const snap3 = view.cells.getSnapshot();
    expect(snap3).not.toBe(snap2);
    expect(snap3[1].position).toEqual({ x: 77, y: 66 });

    // Controlled updateGraph changing z-index must invalidate baseSnapshot & idsSnapshot order.
    view.updateGraph({
      cells: [
        { id: 'a', type: ELEMENT_MODEL_TYPE, position: { x: 99, y: 88 }, size: { width: 10, height: 10 }, z: 10 } as ElementRecord,
        { id: 'b', type: ELEMENT_MODEL_TYPE, position: { x: 10, y: 0 }, size: { width: 10, height: 10 }, z: 2 } as ElementRecord,
        { id: 'c', type: ELEMENT_MODEL_TYPE, position: { x: 20, y: 0 }, size: { width: 10, height: 10 }, z: 3 } as ElementRecord,
        { id: 'd', type: ELEMENT_MODEL_TYPE, position: { x: 30, y: 0 }, size: { width: 10, height: 10 }, z: 4 } as ElementRecord,
      ],
      flag: 'updateFromReact',
    });
    expect(view.cells.getIds()).toEqual(['b', 'c', 'd', 'a']);
    expect(view.cells.getSnapshot().map((cell) => cell.id)).toEqual(['b', 'c', 'd', 'a']);

    // Bulk edits exceeding patch threshold (>= length/2) rebuild snapshot cleanly.
    (graph.getCell('a') as dia.Element).position(1, 1);
    (graph.getCell('b') as dia.Element).position(2, 2);
    (graph.getCell('c') as dia.Element).position(3, 3);
    await flush();
    expect(view.cells.getSnapshot().find((cell) => cell.id === 'c')?.position).toEqual({ x: 3, y: 3 });
    view.destroy();
  });

  it('never emits a surviving cell in both added and removed after remove + reset in one batch', async () => {
    const { graph, onIncrementalCellsChange, view } = setup();
    addElement(graph, 'a', 1, 2);
    await flush();
    onIncrementalCellsChange.mockClear();

    graph.startBatch('tx');
    graph.getCell('a')!.remove();
    graph.resetCells([
      { id: 'a', type: ELEMENT_MODEL_TYPE, position: { x: 1, y: 2 }, size: { width: 10, height: 10 } },
    ]);
    graph.stopBatch('tx');
    await flush();

    expect(onIncrementalCellsChange).toHaveBeenCalledTimes(1);
    const [[{ added, removed }]] = onIncrementalCellsChange.mock.calls;
    expect(added.has('a')).toBe(true);
    expect(removed.has('a')).toBe(false);
    view.destroy();
  });

  it('keeps subsequent notifications working even if a subscriber throws once', async () => {
    const { graph, view } = setup();
    addElement(graph, 'a', 1, 2);
    addElement(graph, 'b', 10, 20);
    await flush();

    const flaky = jest.fn(() => {
      throw new Error('subscriber failed');
    });
    const healthy = jest.fn();
    view.cells.subscribeById('a', flaky);
    view.cells.subscribeById('b', healthy);

    // A synchronous throw inside flush() must not wedge future notifications for other cells.
    expect(() => graph.getCell('a')!.set('data', { step: 1 })).toThrow('subscriber failed');
    expect(flaky).toHaveBeenCalledTimes(1);

    (graph.getCell('b') as dia.Element).position(50, 60);
    await flush();
    expect(healthy).toHaveBeenCalledTimes(1);
    view.destroy();

    // Unsubscribed projection with no materialized snapshot skips O(N) capture on destroy.
    const unusedGraph = createGraph();
    addElement(unusedGraph, 'unused', 1, 2);
    const unusedView = graphProjection({ graph: unusedGraph });
    unusedView.destroy();
    expect(unusedView.cells.getSnapshot()).toEqual([]);
  });
});
