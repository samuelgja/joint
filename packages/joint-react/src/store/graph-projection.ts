import { mvc, type dia } from '@joint/core';
import type { ElementJSONInit, LinkJSONInit, CellId } from '../types/cell.types';
import { asReadonlyContainer, createContainer } from './state-container';
import { mergeCellRecord, toCellRecord } from '../state/data-mapping/cell-record-merge';
import { mapCellToAttributes } from '../state/data-mapping';
import type { LayerRecord } from '../types/layer.types';
import {
  assertLayerRecords,
  assertLayersExist,
  createMissingLayers,
  readLayerRecords,
  reconcileLayers,
  removeEmptiedLayers,
  removeEmptyLayers,
} from './layers';
import { simpleScheduler } from '../utils/scheduler';
import { isRecord } from '../utils/is';

const EMPTY_LAYERS: readonly LayerRecord[] = [];

/**
 * Per-snapshot id index, so `getLayer(id)` is O(1) per read while the list
 * itself stays the reactive unit. Keyed by the snapshot array, so it is built
 * at most once per layer change and never invalidated by hand.
 */
const layerIndexBySnapshot = new WeakMap<readonly LayerRecord[], Map<string, LayerRecord>>();

/**
 * Reactive, ordered view of the graph's layers. The list reference changes only
 * when a layer is added, removed, reordered or has an attribute changed.
 */
interface LayersStore {
  /** Layers bottom → top. Stable reference across unrelated graph commits. */
  readonly getSnapshot: () => readonly LayerRecord[];
  /** One layer by id, O(1). `undefined` when no such layer exists. */
  readonly getLayer: (id: string) => LayerRecord | undefined;
  /** Subscribe to any layer change. */
  readonly subscribe: (listener: () => void) => () => void;
}

/**
 * A batch of cell changes reported after each graph update, delivered to the
 * `onIncrementalCellsChange` callback of {@link GraphProviderProps}. Lets you
 * apply just the delta to an external store instead of diffing the whole graph.
 * @template Element - Shape of the element cells stored in the graph.
 * @template Link - Shape of the link cells stored in the graph.
 * @expand
 * @group Types
 */
export interface IncrementalCellsChange<
  Element extends ElementJSONInit = ElementJSONInit,
  Link extends LinkJSONInit = LinkJSONInit,
> {
  /** Cells added since the last commit, keyed by cell id. */
  readonly added: Map<CellId, Element | Link>;
  /** Cells whose attributes changed since the last commit, keyed by cell id. */
  readonly changed: Map<CellId, Element | Link>;
  /** Ids of cells removed since the last commit (including a removed element's links). */
  readonly removed: Set<CellId>;
}
/**
 * Callback type for incremental cell changes. Emitted after each graph change batch
 * @group Types
 */
export type OnIncrementalCellsChange<Element extends ElementJSONInit, Link extends LinkJSONInit> = (
  changes: IncrementalCellsChange<Element, Link>
) => void;

/** Custom graph event naming cells whose records must be re-read from the graph. */
export const LAYOUT_UPDATE_EVENT = 'layout:update';

/**
 * Batch option flag (passed to `graph.startBatch(name, opt)`) marking a batch
 * whose record commits are **deferred** and flushed once on close — how
 * {@link useGraphTransaction} coalesces many edits into one React update.
 *
 * Deferral is opt-in per batch via this flag, NOT the batch name: plain batches
 * (interactive drags, `auto-size`, layout) still commit live, so reactive
 * readers and overlays follow the element in real time.
 */
export const DEFER_COMMIT_BATCH_OPTION = 'reactDeferCommit';

/** Name of the batch a React-driven update runs in. */
const REACT_UPDATE_BATCH = 'updateFromReact';
/** Tags a graph write as React's own: the listener does not mirror or report it. */
export const REACT_ORIGIN = { isUpdateFromReact: true };

/**
 * A React-driven update of the graph: cell records and layers, written in one
 * batch. Each cell record is routed by its `type` (element, link, or raw
 * attributes for anything else).
 */
export interface UpdateGraphOptions<
  Element extends ElementJSONInit = ElementJSONInit,
  Link extends LinkJSONInit = LinkJSONInit,
> {
  /** Cell records to sync. If omitted, the graph's cells are left untouched. */
  readonly cells?: ReadonlyArray<Element | Link>;
  /** Layers to reconcile, in paint order. If omitted, the layers are left untouched. */
  readonly layers?: readonly LayerRecord[];
  /**
   * Whether this is GraphProvider's controlled sync, whose layers are the
   * parent's own declaration: they are not reported back to `onLayersChange`.
   */
  readonly isControlledSync?: boolean;
  /** Extra options forwarded verbatim into the `graph.syncCells` event opt. */
  readonly metadata?: Record<string, unknown>;
}

/** What a connected {@link graphProjection} reports. */
export interface GraphChangeHandlers<
  Element extends ElementJSONInit = ElementJSONInit,
  Link extends LinkJSONInit = LinkJSONInit,
> {
  /** The cells the graph added, changed and removed since the last report. */
  readonly onIncrementalCellsChange?: OnIncrementalCellsChange<Element, Link>;
  /** The layers after a change the controlled sync did not make. */
  readonly onLayersChange?: (layers: readonly LayerRecord[]) => void;
}

/**
 * Whether a graph event came from a React-driven update. Graph events pass
 * their options last, at differing positions.
 * @param eventOptions - The last argument of a graph event.
 */
function isReactOrigin(eventOptions: unknown): boolean {
  return isRecord(eventOptions) && eventOptions.isUpdateFromReact === true;
}

/**
 * Mirrors a JointJS graph into immutable React records: a cells container and
 * an ordered layers list. The graph is the truth, so the two directions are
 * short:
 *
 * - graph → records: a graph event only marks its cell dirty. The dirty cells
 *   are re-read from the graph once per microtask (or at once for a `data`
 *   edit and a reset), and what changed is reported to the handlers when no
 *   batch is open. `connect()` starts by marking every cell dirty, which
 *   catches up with whatever changed while nothing listened.
 * - records → graph: `updateGraph()` writes cells and layers in one batch
 *   tagged as React's own, and re-reads what it wrote. Tagged events are
 *   ignored, so a React write is never reported back as a change.
 * @param options - The graph to mirror.
 * @param options.graph - The graph to mirror.
 * @returns The records, `updateGraph()` and `connect()`.
 */
export function graphProjection<
  Element extends ElementJSONInit = ElementJSONInit,
  Link extends LinkJSONInit = LinkJSONInit,
>(options: { readonly graph: dia.Graph }) {
  const { graph } = options;
  type CellRecord = Element | Link;

  const cells = createContainer<CellRecord>();
  let layersSnapshot: readonly LayerRecord[] = readLayerRecords(graph, EMPTY_LAYERS);
  const layerListeners = new Set<() => void>();

  /** The handlers of the current connection; `undefined` while disconnected. */
  let handlers: GraphChangeHandlers<Element, Link> | undefined;
  let disconnect: (() => void) | undefined;
  /** The layers the handlers already know: what they declared or were last told. */
  let knownLayers = layersSnapshot;
  /** Layers the last declaration dropped but that still hold cells; removed once they empty. */
  let keptLayerIds = new Set<string>();

  /** Cells whose record may be out of date. */
  const dirtyIds = new Set<CellId>();
  /** Open {@link DEFER_COMMIT_BATCH_OPTION} batches: while there is one, nothing is committed. */
  let deferDepth = 0;

  // Records staged for the next commit of the immutable snapshot. Disjoint: an
  // id is in at most one of them.
  const stagedAdded = new Map<CellId, CellRecord>();
  const stagedChanged = new Map<CellId, CellRecord>();
  const stagedRemoved = new Set<CellId>();

  // What `onIncrementalCellsChange` is told next. Longer-lived than the staged
  // set: the snapshot commits live inside a batch (so readers follow a drag),
  // the report waits for the batch to close.
  const added = new Map<CellId, CellRecord>();
  const changed = new Map<CellId, CellRecord>();
  const removed = new Set<CellId>();

  /**
   * Re-reads the layers from the graph and reports them when they changed.
   * @param isControlledSync - Whether the parent declared them itself, so
   *   there is nothing to tell it.
   */
  function syncLayers(isControlledSync = false): void {
    const next = readLayerRecords(graph, layersSnapshot);
    if (next !== layersSnapshot) {
      layersSnapshot = next;
      for (const listener of layerListeners) listener();
    }
    if (isControlledSync) {
      knownLayers = layersSnapshot;
      return;
    }
    // Disconnected: stays unreported until `connect()`.
    if (!handlers || layersSnapshot === knownLayers) return;
    knownLayers = layersSnapshot;
    handlers.onLayersChange?.(layersSnapshot);
  }

  // One identity, so the scheduler dedupes a burst.
  const removeEmptiedKeptLayers = () => {
    // A queued removal must not write to an external graph after disconnect.
    if (!handlers || graph.hasActiveBatch()) return;
    if (removeEmptiedLayers(graph, keptLayerIds, REACT_ORIGIN)) syncLayers();
  };

  /**
   * Stages the removal of the record of a cell the graph no longer holds.
   * @param id - The cell id.
   * @param shouldTrack - Whether the removal is part of the next report.
   */
  function dropRecord(id: CellId, shouldTrack: boolean): void {
    stagedAdded.delete(id);
    stagedChanged.delete(id);
    if (cells.has(id)) stagedRemoved.add(id);
    changed.delete(id);
    // Added and removed before anyone was told: nothing to report.
    if (!added.delete(id) && shouldTrack) removed.add(id);
  }

  /**
   * Re-reads one cell from the graph into the staged records.
   * @param id - The cell id.
   * @param shouldTrack - Whether the difference is part of the next report.
   */
  function mirrorCell(id: CellId, shouldTrack: boolean): void {
    const cell = graph.getCell(id);
    const previous = stagedChanged.get(id) ?? stagedAdded.get(id) ?? cells.get(id);
    if (!cell) {
      if (previous !== undefined) dropRecord(id, shouldTrack);
      return;
    }
    // Back in the graph: a removal staged meanwhile is undone.
    if (stagedRemoved.delete(id)) removed.delete(id);
    // Every unchanged part is shared with the previous record.
    const record = mergeCellRecord<Element, Link>(previous, toCellRecord<Element, Link>(cell));
    if (record === previous) return;
    if (cells.has(id)) {
      stagedChanged.set(id, record);
    } else {
      stagedAdded.set(id, record);
    }
    // Still waiting to be reported as added: it stays an add, with the latest record.
    if (added.has(id)) {
      added.set(id, record);
      return;
    }
    if (!shouldTrack) {
      removed.delete(id);
      if (changed.has(id)) changed.set(id, record);
      return;
    }
    // Removed and added back before anyone was told: a change, not both.
    if (previous === undefined && !removed.delete(id)) {
      added.set(id, record);
    } else {
      changed.set(id, record);
    }
  }

  /** Re-reads the dirty cells, commits the snapshot and reports what changed. */
  const mirrorDirtyCells = () => {
    // Scheduled before a disconnect: what is tracked is reported on reconnect.
    if (!handlers) return;
    for (const id of dirtyIds) mirrorCell(id, true);
    dirtyIds.clear();
    // A transaction batch commits once, when it closes.
    if (deferDepth > 0) return;
    commitStaged();
    // The commit wakes readers, and one may have unmounted the provider: what
    // is tracked is then reported on reconnect.
    if (!handlers) return;
    // The report waits for the batch to close; `batch:stop` mirrors again.
    if (graph.hasActiveBatch()) return;
    if (added.size > 0 || changed.size > 0 || removed.size > 0) {
      handlers.onIncrementalCellsChange?.({ added, changed, removed });
      added.clear();
      changed.clear();
      removed.clear();
    }
    // The cells of a kept layer may have left it. Deferred: mid-move, a cell
    // is out of its old layer before it is in the new one.
    if (keptLayerIds.size > 0) simpleScheduler(removeEmptiedKeptLayers);
  };

  /** Commits the staged records into the immutable snapshot. */
  function commitStaged(): void {
    if (stagedAdded.size === 0 && stagedChanged.size === 0 && stagedRemoved.size === 0) return;
    cells.batchSet({ added: stagedAdded, changed: stagedChanged, removed: stagedRemoved });
    stagedAdded.clear();
    stagedChanged.clear();
    stagedRemoved.clear();
  }

  /** Marks every cell dirty: the ones the graph holds and the ones only the records hold. */
  function markAllDirty(): void {
    for (const cell of graph.getCells()) dirtyIds.add(cell.id);
    for (const record of cells.getSnapshot()) {
      if (record.id !== undefined) dirtyIds.add(record.id);
    }
    for (const id of stagedAdded.keys()) dirtyIds.add(id);
  }

  /**
   * Re-reads the cells an update just wrote, and drops the records of the
   * cells it removed.
   * @param writtenCells - The cells of the update.
   */
  function mirrorWrittenCells(writtenCells: readonly CellRecord[]): void {
    let writtenIdCount = 0;
    for (const { id } of writtenCells) {
      if (id === undefined) continue;
      writtenIdCount += 1;
      // A dirty cell was also changed from outside React: that part is reported.
      mirrorCell(id, dirtyIds.has(id));
    }
    // A record is stale only when there are more records than written cells:
    // only then pay for the O(n) scan. `getSize()` is O(1), so a controlled
    // drag (nothing added or removed) skips it.
    if (cells.getSize() + stagedAdded.size > writtenIdCount) {
      for (const { id } of cells.getSnapshot()) {
        if (id !== undefined && !graph.getCell(id)) mirrorCell(id, dirtyIds.has(id));
      }
      // Added inside a transaction that has not committed yet.
      for (const id of stagedAdded.keys()) {
        if (!graph.getCell(id)) mirrorCell(id, dirtyIds.has(id));
      }
    }
    commitStaged();
  }

  /** Whether an update is being written into the graph right now. */
  let isWritingUpdate = false;
  /** Updates asked for meanwhile, in order. */
  const queuedUpdates: Array<UpdateGraphOptions<Element, Link>> = [];

  /**
   * Writes one update into the graph, in one tagged batch: layers are added,
   * cells are synced, undeclared empty layers are removed.
   * @param update - The cells and layers to write.
   */
  function writeUpdate(update: UpdateGraphOptions<Element, Link>): void {
    const { cells: nextCells, layers: nextLayers, isControlledSync, metadata } = update;
    // Metadata first, so the React-origin tag always wins.
    const eventOptions = { ...metadata, ...REACT_ORIGIN };

    // Everything that can be rejected is rejected before the batch opens: a
    // throw inside it would leave the graph "inside a batch" for every later
    // change. New layers are constructed here too, so a throwing layer
    // constructor also fails before any write.
    if (nextLayers) assertLayerRecords(graph, nextLayers);
    if (nextCells) assertLayersExist(graph, nextCells, nextLayers);
    const attributes = nextCells?.map((cell) => mapCellToAttributes(cell, graph));
    if (attributes) assertCellTypesExist(graph, attributes);
    let createdLayers: ReadonlyMap<string, dia.GraphLayer> | undefined;
    if (nextLayers) createdLayers = createMissingLayers(graph, nextLayers, eventOptions);

    let hasRemovedKeptLayer = false;
    isWritingUpdate = true;
    graph.startBatch(REACT_UPDATE_BATCH, eventOptions);
    // Layers are added first: a cell may name a layer declared in this update.
    if (nextLayers) reconcileLayers(graph, nextLayers, eventOptions, createdLayers);
    if (attributes) graph.syncCells(attributes, { ...eventOptions, remove: true });
    // Layers are removed last: joint-core refuses to remove a layer that
    // still holds cells, and the cells sync may just have emptied one.
    if (nextLayers) {
      keptLayerIds = removeEmptyLayers(graph, nextLayers, eventOptions);
    } else if (nextCells && keptLayerIds.size > 0) {
      hasRemovedKeptLayer = removeEmptiedLayers(graph, keptLayerIds, eventOptions);
    }
    graph.stopBatch(REACT_UPDATE_BATCH, eventOptions);
    isWritingUpdate = false;

    // The tagged events were ignored, so what was written is re-read here.
    if (nextLayers || hasRemovedKeptLayer) syncLayers(isControlledSync);
    if (nextCells) mirrorWrittenCells(nextCells);
  }

  /**
   * Re-reads everything from the graph and reports what differs: on connect,
   * and after a reset. Layers first: a cell may name a layer added meanwhile,
   * and a controlled provider that writes its arrays again once the cells are
   * reported must already know the layers changed.
   */
  const catchUp = () => {
    if (!handlers) return;
    syncLayers();
    markAllDirty();
    mirrorDirtyCells();
  };

  /**
   * Marks the cell of a graph event dirty, unless React wrote it.
   * @param cell - The cell added, removed or changed.
   * @param eventOptions - The options of the event.
   */
  const onCellEvent = (cell: dia.Cell, eventOptions: unknown) => {
    if (isReactOrigin(eventOptions)) return;
    dirtyIds.add(cell.id);
    // One identity, so a burst of events is mirrored once.
    simpleScheduler(mirrorDirtyCells);
  };

  // The graph may already hold cells: an external graph, or the store's seed.
  // They are the starting point, so nothing of them is reported.
  markAllDirty();
  for (const id of dirtyIds) mirrorCell(id, false);
  dirtyIds.clear();
  commitStaged();

  return {
    cells: asReadonlyContainer(cells),
    layers: {
      getSnapshot: () => layersSnapshot,
      getLayer(id) {
        let index = layerIndexBySnapshot.get(layersSnapshot);
        if (!index) {
          index = new Map();
          for (const record of layersSnapshot) index.set(record.id, record);
          layerIndexBySnapshot.set(layersSnapshot, index);
        }
        return index.get(id);
      },
      subscribe(listener) {
        layerListeners.add(listener);
        return () => {
          layerListeners.delete(listener);
        };
      },
    } satisfies LayersStore,

    /**
     * Wakes every reader of the records and layers. Readers hidden by an
     * `<Activity>` subscribe again only after `connect()` caught up, so they
     * missed that commit.
     */
    notifyReaders(): void {
      cells.notify();
      for (const listener of layerListeners) listener();
    },

    /**
     * Writes a React-driven update into the graph and mirrors it into the
     * records. Nothing of it is reported to `onIncrementalCellsChange`; its
     * layer changes are reported unless it is the controlled sync.
     * @param update - The cells and layers to write.
     */
    updateGraph(update: UpdateGraphOptions<Element, Link>): void {
      // A graph listener may ask for another update while this one is being
      // written. It is written right after, so two updates never interleave.
      if (isWritingUpdate) {
        queuedUpdates.push(update);
        return;
      }
      writeUpdate(update);
      for (let queued = queuedUpdates.shift(); queued; queued = queuedUpdates.shift()) {
        writeUpdate(queued);
      }
    },

    /**
     * Starts following the graph, after catching up with what changed while
     * nothing listened.
     * @param connectedHandlers - Told what changes, from the catch-up on.
     * @returns Stops following the graph.
     */
    connect(connectedHandlers: GraphChangeHandlers<Element, Link> = {}): () => void {
      handlers = connectedHandlers;
      deferDepth = 0;
      const listener = new mvc.Listener();

      listener.listenTo(
        graph,
        'add remove',
        (cell: dia.Cell, _collection: unknown, eventOptions: unknown) =>
          onCellEvent(cell, eventOptions)
      );
      listener.listenTo(graph, 'change', (cell: dia.Cell, eventOptions: unknown) => {
        onCellEvent(cell, eventOptions);
        // A `data` edit is mirrored at once, so a controlled input bound to
        // cell data updates in the same tick as the keystroke — otherwise its
        // caret jumps to the end. Inside a batch it stays coalesced.
        if (cell.hasChanged('data') && dirtyIds.size > 0 && !graph.hasActiveBatch()) {
          mirrorDirtyCells();
        }
      });
      listener.listenTo(graph, 'reset', (_collection: unknown, eventOptions: unknown) => {
        // An update never resets, so a tagged reset is another store's seed.
        // Deferred: when that store replaces this one (a remount with a new
        // `key`), this one is disconnected before it runs.
        if (isReactOrigin(eventOptions)) {
          simpleScheduler(catchUp);
          return;
        }
        // At once: callers expect the cells to be readable as soon as
        // `graph.resetCells(...)` returns. `fromJSON` resets layers too, and
        // the cell `reset` is its only signal.
        catchUp();
      });
      listener.listenTo(
        graph,
        'layer:add layer:remove layer:change layers:sort layer:default',
        (...args: unknown[]) => {
          if (!isReactOrigin(args.at(-1))) syncLayers();
        }
      );
      // Names cells to re-read: a paper after it mounted views, or an app after
      // it wrote to cells silently (a layout pipeline).
      listener.listenTo(
        graph,
        LAYOUT_UPDATE_EVENT,
        ({ changes }: { readonly changes: ReadonlyMap<CellId, unknown> }) => {
          for (const id of changes.keys()) dirtyIds.add(id);
          simpleScheduler(mirrorDirtyCells);
        }
      );
      listener.listenTo(graph, 'batch:start', (batchOptions?: Record<string, unknown>) => {
        if (batchOptions?.[DEFER_COMMIT_BATCH_OPTION]) deferDepth += 1;
      });
      listener.listenTo(graph, 'batch:stop', (batchOptions?: Record<string, unknown>) => {
        if (batchOptions?.[DEFER_COMMIT_BATCH_OPTION] && deferDepth > 0) deferDepth -= 1;
        // The last batch closed: commit and report what it changed.
        if (!graph.hasActiveBatch()) simpleScheduler(mirrorDirtyCells);
      });

      catchUp();

      disconnect = () => {
        listener.stopListening();
        // Changes not mirrored yet are dropped: the next connect catches up.
        dirtyIds.clear();
        handlers = undefined;
        disconnect = undefined;
      };
      return disconnect;
    },

    /** Stops following the graph, if it is followed. */
    destroy() {
      disconnect?.();
      keptLayerIds.clear();
    },
  };
}

/**
 * Throws when the graph would have to construct a cell of a type its
 * `cellNamespace` does not hold: joint-core would throw on it in the middle of
 * the sync. A cell the graph already holds with that type is only updated.
 * @param graph - The target graph.
 * @param attributes - The cell attributes about to be synced.
 */
function assertCellTypesExist(graph: dia.Graph, attributes: readonly dia.Cell.JSONInit[]): void {
  for (const cellAttributes of attributes) {
    const { id, type } = cellAttributes;
    let existingType: unknown;
    if (id !== undefined) existingType = graph.getCell(id)?.get('type');
    // As joint-core decides it: only the presence of `type` matters.
    const isUpdate = !('type' in cellAttributes) || type === existingType;
    if (existingType !== undefined && isUpdate) continue;
    if (graph.getTypeConstructor(type)) continue;
    throw new Error(
      `GraphProvider: no cell constructor for type "${type}". Add it to \`cellNamespace\`.`
    );
  }
}

/**
 * Controller returned by {@link graphProjection}.
 * @group Types
 */
export type GraphProjection<
  Element extends ElementJSONInit = ElementJSONInit,
  Link extends LinkJSONInit = LinkJSONInit,
> = ReturnType<typeof graphProjection<Element, Link>>;
