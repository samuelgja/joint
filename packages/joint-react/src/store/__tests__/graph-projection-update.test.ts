import { dia } from '@joint/core';
import { DEFAULT_CELL_NAMESPACE } from '../graph-store';
import {
  DEFER_COMMIT_BATCH_OPTION,
  LAYOUT_UPDATE_EVENT,
  graphProjection,
} from '../graph-projection';
import type { CellRecord } from '../../types/cell.types';
import { ELEMENT_MODEL_TYPE } from '../../mvc/element-model';
import { LINK_MODEL_TYPE } from '../../mvc/link-model';

function setup() {
  const graph = new dia.Graph({}, { cellNamespace: DEFAULT_CELL_NAMESPACE });
  const onIncrementalCellsChange = jest.fn();
  const projection = graphProjection({ graph });
  projection.connect({ onIncrementalCellsChange });
  return { graph, projection, onIncrementalCellsChange };
}

const element = (id: string, x = 0): CellRecord =>
  ({
    id,
    type: ELEMENT_MODEL_TYPE,
    position: { x, y: 0 },
    size: { width: 10, height: 10 },
  }) as CellRecord;

/** Flush pending microtasks so scheduled callbacks execute. */
const flush = () => new Promise<void>((resolve) => queueMicrotask(resolve));

describe('graphProjection.updateGraph', () => {
  // Regression: a cell naming an undeclared layer made joint-core throw inside
  // the React-origin batch, so every later change counted as inside a batch.
  it('throws before any batch opens on a cell naming an undeclared layer', async () => {
    const { graph, projection, onIncrementalCellsChange } = setup();
    const onBatchStart = jest.fn();
    graph.on('batch:start', onBatchStart);

    expect(() =>
      projection.updateGraph({
        cells: [{ id: 'orphan', type: ELEMENT_MODEL_TYPE, layer: 'missing' } as CellRecord],
      })
    ).toThrow(/cell "orphan" names layer "missing"/);

    expect(onBatchStart).not.toHaveBeenCalled();
    expect(graph.hasActiveBatch()).toBe(false);

    // A later graph change is still reported.
    graph.addCell({ id: 'later', type: 'element' });
    await flush();
    expect(onIncrementalCellsChange).toHaveBeenCalledTimes(1);
  });

  it('throws before any batch opens on an invalid layer record', () => {
    const { graph, projection } = setup();
    const onBatchStart = jest.fn();
    graph.on('batch:start', onBatchStart);

    expect(() => projection.updateGraph({ layers: [{ id: '' }] })).toThrow(/empty layer id/);
    expect(() => projection.updateGraph({ layers: [{ id: 'a', type: 'Nope' }] })).toThrow(
      /type "Nope"/
    );
    expect(() => projection.updateGraph({ layers: [{ id: 'a' }, { id: 'a' }] })).toThrow(
      /declared twice/
    );

    expect(onBatchStart).not.toHaveBeenCalled();
    expect(graph.getLayers().map((layer) => layer.id)).toEqual(['cells']);
  });

  it('accepts a layer declared in the same update', () => {
    const { graph, projection } = setup();
    projection.updateGraph({
      layers: [{ id: 'fresh' }],
      cells: [{ id: 'x', type: ELEMENT_MODEL_TYPE, layer: 'fresh' } as CellRecord],
    });
    expect(graph.getCell('x').layer()).toBe('fresh');
  });

  it('writes elements and links, removes what is missing and mirrors the records', () => {
    const { graph, projection } = setup();
    graph.addCell({ id: 'old', type: 'element' });

    projection.updateGraph({
      cells: [
        element('a'),
        element('b', 50),
        { id: 'l1', type: LINK_MODEL_TYPE, source: { id: 'a' }, target: { id: 'b' } } as CellRecord,
      ],
    });

    expect(graph.getCell('old')).toBeUndefined();
    expect((graph.getCell('b') as dia.Element).position().x).toBe(50);
    expect((graph.getCell('l1') as dia.Link).source()).toEqual({ id: 'a' });
    expect(projection.cells.getSnapshot().map((cell) => cell.id)).toEqual(
      expect.arrayContaining(['a', 'b', 'l1'])
    );
    expect(projection.cells.has('old')).toBe(false);
  });

  it('does not report its own write as a change', async () => {
    const { projection, onIncrementalCellsChange } = setup();
    projection.updateGraph({ cells: [element('a')] });
    await flush();
    expect(onIncrementalCellsChange).not.toHaveBeenCalled();
  });
});

describe('graphProjection.connect', () => {
  it('mirrors a burst of changes once', async () => {
    const { graph, projection, onIncrementalCellsChange } = setup();
    graph.addCell({ id: 'a', type: 'element' });
    (graph.getCell('a') as dia.Element).position(5, 5);
    (graph.getCell('a') as dia.Element).position(9, 9);
    await flush();

    expect(onIncrementalCellsChange).toHaveBeenCalledTimes(1);
    expect(projection.cells.get('a')?.position).toEqual({ x: 9, y: 9 });
  });

  it('follows a batch live and reports it once, when it closes', async () => {
    const { graph, projection, onIncrementalCellsChange } = setup();
    graph.addCell({ id: 'a', type: 'element' });
    await flush();
    onIncrementalCellsChange.mockClear();

    graph.startBatch('drag');
    (graph.getCell('a') as dia.Element).position(5, 5);
    await flush();
    expect(projection.cells.get('a')?.position).toEqual({ x: 5, y: 5 });
    expect(onIncrementalCellsChange).not.toHaveBeenCalled();

    graph.stopBatch('drag');
    await flush();
    expect(onIncrementalCellsChange).toHaveBeenCalledTimes(1);
  });

  it('stops mirroring after disconnect', async () => {
    const graph = new dia.Graph({}, { cellNamespace: DEFAULT_CELL_NAMESPACE });
    const projection = graphProjection({ graph });
    const disconnect = projection.connect();
    disconnect();

    graph.addCell({ id: 'a', type: 'element' });
    await flush();

    expect(projection.cells.has('a')).toBe(false);
  });
});

/** Like `setup`, recording the ids of each report: its maps are cleared after the callback. */
function setupRecordingIds() {
  const graph = new dia.Graph({}, { cellNamespace: DEFAULT_CELL_NAMESPACE });
  const reportedIds: Array<Record<'added' | 'changed' | 'removed', unknown[]>> = [];
  const projection = graphProjection({ graph });
  projection.connect({
    onIncrementalCellsChange: ({ added, changed, removed }) => {
      reportedIds.push({
        added: [...added.keys()],
        changed: [...changed.keys()],
        removed: [...removed],
      });
    },
  });
  return { graph, projection, reportedIds };
}

describe('graphProjection: regressions', () => {
  // A cell of an unknown type made joint-core throw inside the batch, which
  // left the "write in progress" state set: every later write was dropped.
  it('throws before any batch opens on an unknown cell type, and keeps writing', () => {
    const { graph, projection } = setup();

    expect(() =>
      projection.updateGraph({ cells: [{ id: 'bad', type: 'Nope' } as CellRecord] })
    ).toThrow(/no cell constructor for type "Nope"/);
    expect(graph.hasActiveBatch()).toBe(false);

    projection.updateGraph({ cells: [element('later')] });
    expect(graph.getCells().map((cell) => cell.id)).toEqual(['later']);
    expect(projection.cells.has('later')).toBe(true);
  });

  it('reports an outside change a graph listener made during a React write', async () => {
    const { graph, projection, reportedIds } = setupRecordingIds();
    projection.updateGraph({ cells: [element('a'), element('b')] });
    graph.on('change:position', (cell: dia.Cell) => {
      if (cell.id === 'b') graph.getCell('a').set('size', { width: 99, height: 99 });
    });

    projection.updateGraph({ cells: [element('a'), element('b', 50)] });
    await flush();

    expect(reportedIds).toEqual([{ added: [], changed: ['a'], removed: [] }]);
  });

  it('drops the record of a removed cell when the update holds a cell without an id', () => {
    const { projection } = setup();
    projection.updateGraph({ cells: [element('a'), element('c')] });

    const withoutId = { type: ELEMENT_MODEL_TYPE } as CellRecord;
    projection.updateGraph({ cells: [element('a'), withoutId] });

    expect(projection.cells.has('c')).toBe(false);
  });

  it('reports a cell removed and added back inside one batch as changed', async () => {
    const { graph, projection, reportedIds } = setupRecordingIds();
    projection.updateGraph({ cells: [element('a')] });
    const json = graph.getCell('a').toJSON();

    graph.startBatch('swap');
    graph.getCell('a').remove();
    await flush();
    graph.addCell(json);
    graph.stopBatch('swap');
    await flush();

    expect(projection.cells.has('a')).toBe(true);
    expect(reportedIds).toEqual([{ added: [], changed: ['a'], removed: [] }]);
  });

  it('does not report a cell added and removed inside one batch', async () => {
    const { graph, onIncrementalCellsChange } = setup();

    graph.startBatch('draft');
    graph.addCell({ id: 'draft', type: 'element' });
    await flush();
    graph.getCell('draft').remove();
    graph.stopBatch('draft');
    await flush();

    expect(onIncrementalCellsChange).not.toHaveBeenCalled();
  });

  it('updates a cell the graph holds whose type is not in the namespace', () => {
    const { graph, projection } = setup();
    class Custom extends dia.Element {
      defaults() {
        return { ...super.defaults, type: 'my.Custom' };
      }
    }
    graph.addCell(new Custom({ id: 'custom', position: { x: 0, y: 0 } }));

    projection.updateGraph({
      cells: [{ id: 'custom', type: 'my.Custom', position: { x: 7, y: 0 } } as CellRecord],
    });

    expect(graph.getCell('custom').get('position')).toEqual({ x: 7, y: 0 });
  });

  it('does not report an outside add that a React write removed before the batch closed', async () => {
    const { graph, projection, reportedIds } = setupRecordingIds();

    graph.startBatch('drag');
    graph.addCell({ id: 'x', type: 'element' });
    await flush();
    projection.updateGraph({ cells: [] });
    graph.stopBatch('drag');
    await flush();

    expect(reportedIds).toEqual([]);
  });

  it('does not report an outside removal that a React write undid before the batch closed', async () => {
    const { graph, projection, reportedIds } = setupRecordingIds();
    projection.updateGraph({ cells: [element('seed')] });

    graph.startBatch('drag');
    graph.getCell('seed').remove();
    await flush();
    projection.updateGraph({ cells: [element('seed')] });
    graph.stopBatch('drag');
    await flush();

    expect(reportedIds).toEqual([]);
  });

  it('writes updates asked for during a write after it, in order', () => {
    const { graph, projection } = setup();
    graph.once('add', () => {
      projection.updateGraph({ cells: [element('first')] });
      projection.updateGraph({ cells: [element('second')] });
    });

    projection.updateGraph({ cells: [element('outer')] });

    expect(graph.getCells().map((cell) => cell.id)).toEqual(['second']);
    expect(projection.cells.has('second')).toBe(true);
  });

  it('drops a cell added inside a transaction when a React write leaves it out', () => {
    const { graph, projection } = setup();
    const transaction = { [DEFER_COMMIT_BATCH_OPTION]: true };

    graph.startBatch('transaction', transaction);
    graph.resetCells([
      { id: 'x', type: 'element' },
      { id: 'y', type: 'element' },
    ]);
    projection.updateGraph({ cells: [element('y')] });
    graph.stopBatch('transaction', transaction);

    expect(projection.cells.getSnapshot().map((record) => record.id)).toEqual(['y']);
  });

  it('rejects an explicit undefined type on an existing cell before any batch opens', () => {
    const { graph, projection } = setup();
    projection.updateGraph({ cells: [element('a')] });

    expect(() =>
      projection.updateGraph({ cells: [{ id: 'a', type: undefined } as unknown as CellRecord] })
    ).toThrow(/no cell constructor/);
    expect(graph.hasActiveBatch()).toBe(false);

    projection.updateGraph({ cells: [element('z')] });
    expect(graph.getCells().map((cell) => cell.id)).toEqual(['z']);
  });

  it('does not report cells mirrored before connect as added', async () => {
    const graph = new dia.Graph({}, { cellNamespace: DEFAULT_CELL_NAMESPACE });
    graph.addCell({ id: 'pre', type: 'element' });
    graph.startBatch('open');
    const projection = graphProjection({ graph });
    const onIncrementalCellsChange = jest.fn();
    projection.connect({ onIncrementalCellsChange });
    graph.stopBatch('open');
    await flush();

    expect(onIncrementalCellsChange).not.toHaveBeenCalled();
  });

  it('follows and reports a seed another store wrote into the same graph', async () => {
    const { graph, projection, reportedIds } = setupRecordingIds();
    graph.addCell({ id: 'mine', type: 'element' });
    await flush();

    graph.resetCells([{ id: 'theirs', type: 'element' }], { isUpdateFromReact: true });
    await flush();

    expect(projection.cells.getSnapshot().map((record) => record.id)).toEqual(['theirs']);
    expect(reportedIds.at(-1)).toEqual({ added: ['theirs'], changed: [], removed: ['mine'] });
  });

  it('reports after a reconnect a change whose mirror was scheduled before the disconnect', () => {
    const graph = new dia.Graph({}, { cellNamespace: DEFAULT_CELL_NAMESPACE });
    graph.addCell({ id: 'a', type: 'element', position: { x: 0, y: 0 } });
    const projection = graphProjection({ graph });
    const disconnect = projection.connect({});

    graph.getCell('a').set('position', { x: 50, y: 0 });
    disconnect();

    const reportedIds: unknown[][] = [];
    projection.connect({
      onIncrementalCellsChange: ({ changed }) => reportedIds.push([...changed.keys()]),
    });

    expect(reportedIds).toEqual([['a']]);
  });

  it('reports after a reconnect what changed in a batch still open at disconnect', async () => {
    const graph = new dia.Graph({}, { cellNamespace: DEFAULT_CELL_NAMESPACE });
    graph.addCell({ id: 'a', type: 'element', position: { x: 0, y: 0 } });
    const projection = graphProjection({ graph });
    const disconnect = projection.connect({});

    graph.startBatch('pointer');
    graph.getCell('a').set('position', { x: 77, y: 0 });
    await flush();
    disconnect();
    graph.stopBatch('pointer');

    const reportedIds: unknown[][] = [];
    projection.connect({
      onIncrementalCellsChange: ({ changed }) => reportedIds.push([...changed.keys()]),
    });

    expect(reportedIds).toEqual([['a']]);
  });
});

const addElement = (graph: dia.Graph, id: string) =>
  graph.addCell({
    id,
    type: 'element',
    position: { x: 10, y: 20 },
    size: { width: 100, height: 50 },
  });

// What the graph-changes suite covered before its module was folded into the
// projection: one case per graph event and per origin.
describe('graphProjection: graph events', () => {
  const NOTHING = { added: [], changed: [], removed: [] };

  it('reports an added element', async () => {
    const { graph, reportedIds } = setupRecordingIds();
    addElement(graph, 'el-1');
    await flush();
    expect(reportedIds).toEqual([{ ...NOTHING, added: ['el-1'] }]);
  });

  it('reports a moved element as changed', async () => {
    const { graph, reportedIds } = setupRecordingIds();
    addElement(graph, 'el-1');
    await flush();
    (graph.getCell('el-1') as dia.Element).position(50, 60);
    await flush();
    expect(reportedIds.at(-1)).toEqual({ ...NOTHING, changed: ['el-1'] });
  });

  it('reports a removed element', async () => {
    const { graph, reportedIds } = setupRecordingIds();
    addElement(graph, 'el-1');
    await flush();
    graph.getCell('el-1').remove();
    await flush();
    expect(reportedIds.at(-1)).toEqual({ ...NOTHING, removed: ['el-1'] });
  });

  it('reports an added link', async () => {
    const { graph, reportedIds } = setupRecordingIds();
    addElement(graph, 'el-1');
    addElement(graph, 'el-2');
    await flush();
    graph.addCell({
      id: 'link-1',
      type: 'standard.Link',
      source: { id: 'el-1' },
      target: { id: 'el-2' },
    });
    await flush();
    expect(reportedIds.at(-1)).toEqual({ ...NOTHING, added: ['link-1'] });
  });

  it('removes the records of the links connected to a removed element', async () => {
    const { graph, projection, reportedIds } = setupRecordingIds();
    addElement(graph, 'el-1');
    addElement(graph, 'el-2');
    graph.addCell({
      id: 'link-1',
      type: 'standard.Link',
      source: { id: 'el-1' },
      target: { id: 'el-2' },
    });
    await flush();

    graph.getCell('el-1').remove();
    await flush();

    expect(projection.cells.getSnapshot().map((record) => record.id)).toEqual(['el-2']);
    expect(reportedIds.at(-1)?.removed).toEqual(expect.arrayContaining(['el-1', 'link-1']));
  });

  // Callers rely on the records being readable as soon as `resetCells` returns.
  it('mirrors and reports a graph reset in the same tick', () => {
    const { graph, projection, reportedIds } = setupRecordingIds();
    addElement(graph, 'el-1');

    graph.resetCells([{ id: 'reset-el', type: 'element' }]);

    expect(projection.cells.has('reset-el')).toBe(true);
    expect(projection.cells.has('el-1')).toBe(false);
    expect(reportedIds).toHaveLength(1);
    expect(reportedIds[0].added).toEqual(['reset-el']);
  });

  it('reports a graph reset as what it added and removed', async () => {
    const { graph, reportedIds } = setupRecordingIds();
    addElement(graph, 'el-1');
    await flush();

    graph.resetCells([{ id: 'el-2', type: 'element' }]);
    await flush();

    expect(reportedIds.at(-1)).toEqual({ added: ['el-2'], changed: [], removed: ['el-1'] });
  });

  it('ignores an add, a change and a remove tagged as a React write', async () => {
    const { graph, reportedIds } = setupRecordingIds();
    const reactOrigin = { isUpdateFromReact: true };

    graph.addCell({ id: 'el-1', type: 'element' }, reactOrigin);
    await flush();
    (graph.getCell('el-1') as dia.Element).position(50, 60, reactOrigin);
    await flush();
    graph.getCell('el-1').remove(reactOrigin);
    await flush();

    expect(reportedIds).toEqual([]);
  });

  it('reports nothing for a batch that changed nothing', async () => {
    const { graph, reportedIds } = setupRecordingIds();
    graph.startBatch('update');
    graph.stopBatch('update');
    await flush();
    expect(reportedIds).toEqual([]);
  });

  it('reports nested batches once, when the outermost one closes', async () => {
    const { graph, reportedIds } = setupRecordingIds();

    graph.startBatch('outer');
    graph.startBatch('inner');
    addElement(graph, 'el-1');
    await flush();
    graph.stopBatch('inner');
    await flush();
    expect(reportedIds).toEqual([]);

    graph.stopBatch('outer');
    await flush();
    expect(reportedIds).toEqual([{ ...NOTHING, added: ['el-1'] }]);
  });

  it('writes an update through syncCells tagged as a React write', () => {
    const { graph, projection } = setup();
    const syncCells = jest.spyOn(graph, 'syncCells');

    projection.updateGraph({ cells: [element('el-1')] });

    expect(syncCells).toHaveBeenCalledWith(
      expect.any(Array),
      expect.objectContaining({ isUpdateFromReact: true, remove: true })
    );
  });

  it('re-reads the cells a layout:update names, after a silent write', async () => {
    const { graph, projection, reportedIds } = setupRecordingIds();
    addElement(graph, 'el-1');
    await flush();

    const cell = graph.getCell('el-1') as dia.Element;
    cell.set('position', { x: 300, y: 0 }, { silent: true });
    graph.trigger(LAYOUT_UPDATE_EVENT, {
      changes: new Map([['el-1', { type: 'change', data: cell }]]),
    });
    await flush();

    expect(projection.cells.get('el-1')?.position).toEqual({ x: 300, y: 0 });
    expect(reportedIds.at(-1)).toEqual({ ...NOTHING, changed: ['el-1'] });
  });
});

describe('graphProjection: disconnect while committing', () => {
  // Regression: committing the snapshot wakes its readers, and one of them may
  // unmount the provider (an error boundary above it, on a legacy root). The
  // report that follows the commit must then wait for the reconnect: a throw
  // stalls the scheduler every store shares.
  it('reports on reconnect and keeps the scheduler running', async () => {
    const graph = new dia.Graph({}, { cellNamespace: DEFAULT_CELL_NAMESPACE });
    const projection = graphProjection({ graph });
    const onIncrementalCellsChange = jest.fn();
    const reconnect = () => projection.connect({ onIncrementalCellsChange });
    let disconnect = reconnect();
    const unsubscribe = projection.cells.subscribe(() => disconnect());

    addElement(graph, 'a');
    await flush();
    expect(onIncrementalCellsChange).not.toHaveBeenCalled();

    unsubscribe();
    disconnect = reconnect();
    expect(onIncrementalCellsChange).toHaveBeenCalledTimes(1);

    addElement(graph, 'b');
    await flush();
    expect(onIncrementalCellsChange).toHaveBeenCalledTimes(2);
    disconnect();
  });
});

describe('graphProjection: one report per cell', () => {
  // Regression: a cell added inside a batch and changed before the batch closed
  // was reported as added (with its first record) and as changed.
  it('reports a cell added and then changed inside a batch as added, once', async () => {
    const { graph, reportedIds } = setupRecordingIds();
    graph.startBatch('outside');
    addElement(graph, 'a');
    await flush();
    graph.getCell('a').set('position', { x: 77, y: 0 });
    graph.stopBatch('outside');
    await flush();

    expect(reportedIds).toEqual([{ added: ['a'], changed: [], removed: [] }]);
  });

  // Regression: a React write over a cell not reported yet left its first
  // record in the report.
  it('reports the latest record of a pending cell a React write updated', async () => {
    const { graph, projection, onIncrementalCellsChange } = setup();
    let reportedX: number | undefined;
    onIncrementalCellsChange.mockImplementation(({ added }) => {
      reportedX = added.get('a')?.position?.x;
    });
    graph.startBatch('outside');
    addElement(graph, 'a');
    await flush();
    projection.updateGraph({ cells: [element('a', 55)] });
    graph.stopBatch('outside');
    await flush();

    expect(reportedX).toBe(55);
  });

  it('reports the latest record of a pending change a React write updated', async () => {
    const { graph, projection, onIncrementalCellsChange } = setup();
    addElement(graph, 'a');
    await flush();
    let reportedX: number | undefined;
    onIncrementalCellsChange.mockImplementation(({ changed }) => {
      reportedX = changed.get('a')?.position?.x;
    });
    graph.startBatch('outside');
    graph.getCell('a').set('position', { x: 33, y: 0 });
    await flush();
    projection.updateGraph({ cells: [element('a', 55)] });
    graph.stopBatch('outside');
    await flush();

    expect(reportedX).toBe(55);
  });
});
