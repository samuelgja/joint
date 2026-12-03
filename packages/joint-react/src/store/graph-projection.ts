import { mvc, type dia } from '@joint/core';
import type { AnyCellRecord, ElementJSONInit, LinkJSONInit, CellId } from '../types/cell.types';
import type { IncrementalChange } from '../state/incremental.types';
import { mapCellToAttributes } from '../state/data-mapping';
import { mergeCellRecord, toCellRecord } from '../state/data-mapping/cell-record-merge';
import type { LayerRecord } from '../types/layer.types';
import {
  assertLayerRecords,
  assertLayersExist,
  createMissingLayers,
  findCellWithMissingLayer,
  readLayerRecords,
  reconcileLayers,
  removeEmptyLayers,
  retryEmptyLayerRemovals,
} from './layers';
import { simpleScheduler } from '../utils/scheduler';
import { isRecord } from '../utils/is';

/** Custom graph event signalling a layout-only update (position/size/angle change). */
export const LAYOUT_UPDATE_EVENT = 'layout:update';

/**
 * Batch option flag (passed to `graph.startBatch(name, opt)`) marking a batch
 * whose subscriber commits should be deferred and flushed once on close.
 */
export const DEFER_COMMIT_BATCH_OPTION = 'reactDeferCommit';

/** Read-only view of projected cells supporting lazy reads, lookups, and subscriptions. */
export interface ReadonlyContainer<Cell extends AnyCellRecord> {
  /** Immutable snapshot array, built lazily and memoised until the next commit. */
  getSnapshot: () => readonly Cell[];
  get: (id: CellId) => Cell | undefined;
  has: (id: CellId) => boolean;
  /** Number of cells. O(L) — does not materialise the snapshot. */
  getSize: () => number;
  /** Memoised id list, stable across data-only commits. */
  getIds: () => readonly CellId[];
  /** Subscribe to changes of a single cell by id (the fast per-cell path). */
  subscribeById: (id: CellId, listener: () => void) => () => void;
  /** Subscribe to every commit. */
  subscribe: (listener: () => void) => () => void;
}

const PENDING_REMOVAL_OPTIONS = { isUpdateFromReact: true };
const EMPTY_LAYERS: readonly LayerRecord[] = [];
/** Internal option key tagging `graph.syncCells` calls initiated by `updateGraph`. */
const REACT_SYNC_KEY = '__reactSync';

interface UpdateGraphOptions<
  Element extends ElementJSONInit = ElementJSONInit,
  Link extends LinkJSONInit = LinkJSONInit,
> {
  readonly cells?: ReadonlyArray<Element | Link>;
  readonly layers?: readonly LayerRecord[];
  readonly flag?: 'updateFromReact';
  readonly isControlledSync?: boolean;
  readonly metadata?: Record<string, unknown>;
}

interface JointJSEventOptions {
  readonly isUpdateFromReact?: boolean;
  readonly [REACT_SYNC_KEY]?: boolean;
  readonly [key: string]: unknown;
}

interface FrozenCellsView<Cell extends ElementJSONInit | LinkJSONInit> {
  readonly ids: readonly CellId[];
  readonly snapshot: readonly Cell[];
  map: Map<CellId, Cell> | null;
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

interface GraphProjectionState<
  Element extends ElementJSONInit = ElementJSONInit,
  Link extends LinkJSONInit = LinkJSONInit,
> {
  readonly graph: dia.Graph;
  readonly onIncrementalCellsChange?: OnIncrementalCellsChange<Element, Link>;
  readonly initialTrackChanges?: boolean;
}

const isReactOrigin = (opt: unknown): boolean => isRecord(opt) && opt.isUpdateFromReact === true;

/** Visits every cell across all layers in paint order without allocating `graph.getCells()`. */
function forEachGraphCell(graph: dia.Graph, visit: (cell: dia.Cell) => void): void {
  for (const layer of graph.layerCollection.models) {
    for (const cell of layer.cellCollection.models) visit(cell);
  }
}

function collectGraphIds(graph: dia.Graph): Set<CellId> {
  const ids = new Set<CellId>();
  forEachGraphCell(graph, (cell) => ids.add(cell.id));
  return ids;
}

function countGraphCells(graph: dia.Graph): number {
  let count = 0;
  for (const layer of graph.layerCollection.models) count += layer.cellCollection.length;
  return count;
}

function getFrozenMap<Cell extends ElementJSONInit | LinkJSONInit>(
  frozen: FrozenCellsView<Cell>
): Map<CellId, Cell> {
  if (!frozen.map) {
    const map = new Map<CellId, Cell>();
    for (const record of frozen.snapshot) map.set(record.id as CellId, record);
    frozen.map = map;
  }
  return frozen.map;
}

function didLayerIdsChange(previousIds: readonly string[] | null, nextLayers: readonly LayerRecord[]): boolean {
  return (
    previousIds !== null &&
    (nextLayers.length !== previousIds.length ||
      nextLayers.some((layer, index) => layer.id !== previousIds[index]))
  );
}

/**
 * Projects a JointJS `dia.Graph` directly into a lazy, referentially stable
 * `ReadonlyContainer` without maintaining a duplicate shadow store.
 * @param options - Graph to project plus optional incremental change callback.
 * @returns Controller exposing `cells`, `layers`, `updateGraph`, `setIncrementalTracking`, `destroy`.
 */
export function graphProjection<
  Element extends ElementJSONInit = ElementJSONInit,
  Link extends LinkJSONInit = LinkJSONInit,
>(options: GraphProjectionState<Element, Link>) {
  const { graph, onIncrementalCellsChange } = options;

  // Lazy per-cell cache (only cells actually read via get/getSnapshot)
  const recordCache = new Map<CellId, Element | Link>();
  let cellsSnapshot: ReadonlyArray<Element | Link> | null = null;
  let baseSnapshot: ReadonlyArray<Element | Link> | null = null;
  let snapshotIndex: Map<CellId, number> | null = null;
  const patchedIds = new Set<CellId>();
  let idsSnapshot: readonly CellId[] | null = null;
  let frozen: FrozenCellsView<Element | Link> | null = null;
  let revision = 0;

  const idListeners = new Map<CellId, Set<() => void>>();
  const allListeners = new Set<() => void>();

  // Layers projection (stable references across unrelated graph commits)
  let layersSnapshot: readonly LayerRecord[] = readLayerRecords(graph, EMPTY_LAYERS);
  let layersIndex: Map<string, LayerRecord> | null = null;
  const layerListeners = new Set<() => void>();
  const outsideLayerListeners = new Set<() => void>();
  let outsideLayerChangeCount = 0;

  const addSetListener = (set: Set<() => void>, listener: () => void): (() => void) => {
    set.add(listener);
    return () => {
      set.delete(listener);
    };
  };

  function syncLayers(isOutsideChange: boolean): void {
    const next = readLayerRecords(graph, layersSnapshot);
    if (next === layersSnapshot) return;
    layersSnapshot = next;
    layersIndex = null;
    for (const listener of layerListeners) listener();
    if (!isOutsideChange) return;
    outsideLayerChangeCount += 1;
    for (const listener of outsideLayerListeners) listener();
  }

  const layers = {
    getSnapshot: (): readonly LayerRecord[] => layersSnapshot,
    getLayer(id: string): LayerRecord | undefined {
      if (!layersIndex) {
        layersIndex = new Map();
        for (const record of layersSnapshot) layersIndex.set(record.id, record);
      }
      return layersIndex.get(id);
    },
    subscribe: (listener: () => void) => addSetListener(layerListeners, listener),
    subscribeToOutsideChanges: (listener: () => void) => addSetListener(outsideLayerListeners, listener),
  };

  // Optional incremental delta tracking (zero cost when disabled)
  let trackChanges =
    (options.initialTrackChanges ?? onIncrementalCellsChange !== undefined) &&
    onIncrementalCellsChange !== undefined;
  let knownIds: Set<CellId> | null = trackChanges ? collectGraphIds(graph) : null;
  const incAdded = new Set<CellId>();
  const incChanged = new Set<CellId>();
  const incRemoved = new Set<CellId>();

  // Deferral & flush state
  let deferDepth = 0;
  let pendingLayerRemovals = new Set<string>();
  const notifyIds = new Set<CellId>();
  let notifyAll = false;
  let isDestroyed = false;

  const bumpRevision = () => {
    if (!frozen) revision += 1;
  };

  const queueNotify = (id: CellId) => {
    if (idListeners.has(id)) notifyIds.add(id);
    notifyAll = true;
    bumpRevision();
  };

  function resolveRecord(cell: dia.Cell): Element | Link {
    const cached = recordCache.get(cell.id);
    if (cached !== undefined) return cached;
    const next = toCellRecord<Element, Link>(cell);
    recordCache.set(cell.id, next);
    return next;
  }

  function readLiveIds(): readonly CellId[] {
    if (idsSnapshot === null) {
      const ids: CellId[] = [];
      forEachGraphCell(graph, (cell) => ids.push(cell.id));
      idsSnapshot = ids;
    }
    return idsSnapshot;
  }

  function patchBaseSnapshot(base: ReadonlyArray<Element | Link>): ReadonlyArray<Element | Link> {
    if (!snapshotIndex) {
      snapshotIndex = new Map();
      let index = 0;
      for (const record of base) {
        snapshotIndex.set(record.id as CellId, index);
        index += 1;
      }
    }
    const next = [...base];
    for (const id of patchedIds) {
      const index = snapshotIndex.get(id);
      if (index === undefined) continue;
      const cell = graph.getCell(id);
      if (cell) next[index] = resolveRecord(cell);
    }
    patchedIds.clear();
    cellsSnapshot = next;
    baseSnapshot = next;
    return next;
  }

  function readLiveSnapshot(): ReadonlyArray<Element | Link> {
    if (cellsSnapshot !== null) return cellsSnapshot;
    if (baseSnapshot !== null && patchedIds.size > 0 && patchedIds.size * 2 < baseSnapshot.length) {
      return patchBaseSnapshot(baseSnapshot);
    }
    const records: Array<Element | Link> = [];
    for (const layer of graph.layerCollection.models) {
      for (const cell of layer.cellCollection.models) records.push(resolveRecord(cell));
    }
    patchedIds.clear();
    snapshotIndex = null;
    cellsSnapshot = records;
    baseSnapshot = records;
    return records;
  }

  /** Captures an isolated snapshot without populating `recordCache` or `baseSnapshot`. */
  function captureFrozenSnapshot(): FrozenCellsView<Element | Link> {
    if (cellsSnapshot !== null && idsSnapshot !== null) {
      return { ids: idsSnapshot, snapshot: cellsSnapshot, map: null };
    }
    const ids: CellId[] = [];
    const snapshot: Array<Element | Link> = [];
    for (const layer of graph.layerCollection.models) {
      for (const cell of layer.cellCollection.models) {
        ids.push(cell.id);
        snapshot.push(recordCache.get(cell.id) ?? toCellRecord<Element, Link>(cell));
      }
    }
    return { ids: idsSnapshot ?? ids, snapshot: cellsSnapshot ?? snapshot, map: null };
  }

  function invalidateStructure(): void {
    cellsSnapshot = null;
    baseSnapshot = null;
    snapshotIndex = null;
    patchedIds.clear();
    idsSnapshot = null;
    bumpRevision();
  }

  function invalidateCellSnapshot(id: CellId): void {
    cellsSnapshot = null;
    if (baseSnapshot === null) return;
    patchedIds.add(id);
    if (patchedIds.size * 2 >= baseSnapshot.length) {
      baseSnapshot = null;
      snapshotIndex = null;
      patchedIds.clear();
    }
  }

  const cells: ReadonlyContainer<Element | Link> = {
    getSnapshot: () => (frozen ? frozen.snapshot : readLiveSnapshot()),
    get(id) {
      if (frozen) return getFrozenMap(frozen).get(id);
      const cell = graph.getCell(id);
      if (!cell) {
        recordCache.delete(id);
        return;
      }
      return resolveRecord(cell);
    },
    has: (id) => (frozen ? getFrozenMap(frozen).has(id) : Boolean(graph.getCell(id))),
    getSize: () => (frozen ? frozen.ids.length : countGraphCells(graph)),
    getIds: () => (frozen ? frozen.ids : readLiveIds()),
    subscribeById(id, listener) {
      let set = idListeners.get(id);
      if (!set) {
        set = new Set();
        idListeners.set(id, set);
      }
      set.add(listener);
      return () => {
        set.delete(listener);
        if (set.size === 0 && idListeners.get(id) === set) idListeners.delete(id);
      };
    },
    subscribe(listener) {
      allListeners.add(listener);
      return () => {
        allListeners.delete(listener);
      };
    },
  };

  function checkObservableChange(cell: dia.Cell, includeTracking = true): boolean {
    const { id } = cell;
    const cached = recordCache.get(id);
    if (cached !== undefined) {
      const merged = mergeCellRecord<Element, Link>(cached, toCellRecord<Element, Link>(cell));
      if (merged === cached) return false;
      recordCache.set(id, merged);
      return true;
    }
    if (!idListeners.has(id) && allListeners.size === 0 && !(includeTracking && trackChanges)) {
      invalidateCellSnapshot(id);
      return false;
    }
    return true;
  }

  function trackAdd(id: CellId): void {
    if (!trackChanges) return;
    knownIds!.add(id);
    incRemoved.delete(id);
    incChanged.delete(id);
    incAdded.add(id);
  }

  function trackRemove(id: CellId): void {
    if (!trackChanges) return;
    knownIds!.delete(id);
    incAdded.delete(id);
    incChanged.delete(id);
    incRemoved.add(id);
  }

  const hasIncrementalPending = () =>
    trackChanges && (incAdded.size > 0 || incChanged.size > 0 || incRemoved.size > 0);

  const schedulePendingLayers = () => {
    if (pendingLayerRemovals.size > 0) simpleScheduler(retryPendingLayers);
  };

  function evictStructural(id: CellId): void {
    recordCache.delete(id);
    invalidateStructure();
    queueNotify(id);
  }

  function recordRemoval(id: CellId): void {
    evictStructural(id);
    trackRemove(id);
  }

  function flushIncremental(): void {
    if (!hasIncrementalPending()) return;
    const addedMap = new Map<CellId, Element | Link>();
    const changedMap = new Map<CellId, Element | Link>();
    const removedSet = new Set<CellId>();
    for (const id of incAdded) {
      const record = cells.get(id);
      if (record) addedMap.set(id, record);
    }
    for (const id of incChanged) {
      const record = cells.get(id);
      if (record) changedMap.set(id, record);
    }
    for (const id of incRemoved) {
      if (!graph.getCell(id)) removedSet.add(id);
    }
    incAdded.clear();
    incChanged.clear();
    incRemoved.clear();
    if (addedMap.size > 0 || changedMap.size > 0 || removedSet.size > 0) {
      onIncrementalCellsChange!({ added: addedMap, changed: changedMap, removed: removedSet });
    }
  }

  function notifyCellSubscribers(ids: readonly CellId[] | null, all: boolean): void {
    if (ids) {
      for (const id of ids) {
        const set = idListeners.get(id);
        if (!set) continue;
        for (const listener of set) listener();
      }
    }
    if (!all) return;
    for (const listener of allListeners) listener();
  }

  function flush(allowIncremental: boolean): void {
    if (isDestroyed || deferDepth > 0) return;
    const idsToNotify = notifyIds.size > 0 ? [...notifyIds] : null;
    const shouldNotifyAll = notifyAll;
    notifyIds.clear();
    notifyAll = false;
    notifyCellSubscribers(idsToNotify, shouldNotifyAll);
    if (allowIncremental && !graph.hasActiveBatch()) flushIncremental();
  }

  const flushScheduled = () => {
    flush(!graph.hasActiveBatch());
  };

  const flushSubscribersOnly = () => {
    flush(false);
  };

  const scheduleIfActive = () => {
    if (deferDepth === 0) simpleScheduler(flushScheduled);
  };

  const retryPendingLayers = () => {
    if (isDestroyed || graph.hasActiveBatch() || pendingLayerRemovals.size === 0) return;
    const pending = pendingLayerRemovals;
    let isBatchStarted = false;
    const removed = retryEmptyLayerRemovals(
      graph,
      pending,
      PENDING_REMOVAL_OPTIONS,
      () => {
        graph.startBatch('updateFromReact', PENDING_REMOVAL_OPTIONS);
        isBatchStarted = true;
      },
      () => !isDestroyed && pendingLayerRemovals === pending
    );
    if (isBatchStarted) graph.stopBatch('updateFromReact', PENDING_REMOVAL_OPTIONS);
    if (removed && !isDestroyed) syncLayers(true);
  };

  /**
   * Processes a single `layout:update` entry from paper view mount / auto-size.
   * Never emits `onIncrementalCellsChange` for already-live cells (view mounts
   * and viewport unculls are visual lifecycle events, not graph mutations).
   */
  function handleLayoutEntry(id: CellId, entry: IncrementalChange<dia.Cell>): boolean {
    const cell = graph.getCell(id);
    if (entry.type === 'remove' || !cell) {
      if (cell || (!recordCache.has(id) && !idListeners.has(id))) return false;
      evictStructural(id);
      return true;
    }
    if (!checkObservableChange(cell, false)) return false;
    invalidateCellSnapshot(id);
    queueNotify(id);
    return true;
  }

  function applyReactCellEvent(
    type: 'add' | 'remove' | 'change',
    cell: dia.Cell,
    eventOptions?: JointJSEventOptions
  ): void {
    if (!eventOptions?.[REACT_SYNC_KEY]) return;
    if (type === 'remove') {
      evictStructural(cell.id);
      knownIds?.delete(cell.id);
      return;
    }
    if (type === 'add') {
      if (!graph.getCell(cell.id)) return;
      evictStructural(cell.id);
      incRemoved.delete(cell.id);
      knownIds?.add(cell.id);
      return;
    }
    if (checkObservableChange(cell)) {
      invalidateCellSnapshot(cell.id);
      queueNotify(cell.id);
    }
  }

  function pruneLayersAfterSync(
    declaredLayers: readonly LayerRecord[] | undefined,
    hasCells: boolean,
    pending: Set<string>,
    isCurrent: (() => boolean) | undefined,
    syncOptions: Record<string, unknown>
  ): boolean {
    if (!isCurrent?.()) return false;
    if (declaredLayers) {
      const retained = removeEmptyLayers(graph, declaredLayers, syncOptions, isCurrent);
      if (isCurrent()) pendingLayerRemovals = retained;
      return false;
    }
    return hasCells && pending.size > 0
      ? retryEmptyLayerRemovals(graph, pending, syncOptions, undefined, isCurrent)
      : false;
  }

  function runGraphSync(
    update: UpdateGraphOptions<Element, Link>,
    mappedCells: dia.Cell.JSONInit[] | undefined,
    syncOptions: Record<string, unknown>,
    createdLayers: ReturnType<typeof createMissingLayers> | undefined,
    pending: Set<string>,
    isCurrent: (() => boolean) | undefined
  ) {
    const { cells: nextCells, layers: nextLayers } = update;
    let areCellsSkipped = false;
    let hasRemovedPendingLayer = false;

    graph.startBatch('updateFromReact', syncOptions);
    if (nextLayers && isCurrent) {
      reconcileLayers(graph, nextLayers, syncOptions, createdLayers, isCurrent);
      if (!isCurrent() && nextCells && findCellWithMissingLayer(graph, nextCells)) {
        areCellsSkipped = true;
      }
    }
    if (!areCellsSkipped) {
      if (mappedCells) {
        const cellSyncOptions = syncOptions.isUpdateFromReact
          ? { ...syncOptions, [REACT_SYNC_KEY]: true, remove: true }
          : { ...syncOptions, remove: true };
        graph.syncCells(mappedCells, cellSyncOptions);
      }
      hasRemovedPendingLayer = pruneLayersAfterSync(
        nextLayers,
        Boolean(nextCells),
        pending,
        isCurrent,
        syncOptions
      );
    }
    graph.stopBatch('updateFromReact', syncOptions);
    return { areCellsSkipped, hasRemovedPendingLayer };
  }

  const controller = new mvc.Listener();
  controller.listenTo(graph, {
    change(cell: dia.Cell, eventOptions?: JointJSEventOptions) {
      if (cell === (graph as unknown)) return;
      if (eventOptions?.isUpdateFromReact) {
        applyReactCellEvent('change', cell, eventOptions);
        return;
      }
      if (!checkObservableChange(cell)) {
        schedulePendingLayers();
        return;
      }
      invalidateCellSnapshot(cell.id);
      queueNotify(cell.id);
      if (trackChanges && !incAdded.has(cell.id)) incChanged.add(cell.id);
      if (cell.hasChanged('data') && !graph.hasActiveBatch() && deferDepth === 0) {
        flush(true);
      } else {
        scheduleIfActive();
      }
      schedulePendingLayers();
    },
    add(cell: dia.Cell, _collection: mvc.Collection<dia.Cell>, eventOptions?: JointJSEventOptions) {
      if (eventOptions?.isUpdateFromReact) {
        applyReactCellEvent('add', cell, eventOptions);
        return;
      }
      evictStructural(cell.id);
      trackAdd(cell.id);
      scheduleIfActive();
      schedulePendingLayers();
    },
    remove(cell: dia.Cell, _collection: mvc.Collection<dia.Cell>, eventOptions?: JointJSEventOptions) {
      if (eventOptions?.isUpdateFromReact) {
        applyReactCellEvent('remove', cell, eventOptions);
        return;
      }
      recordRemoval(cell.id);
      scheduleIfActive();
      schedulePendingLayers();
    },
    changeId(cell: dia.Cell, previousId: CellId, eventOptions?: JointJSEventOptions) {
      if (cell === (graph as unknown)) return;
      if (eventOptions?.isUpdateFromReact && !eventOptions[REACT_SYNC_KEY]) return;
      evictStructural(previousId);
      evictStructural(cell.id);
      if (eventOptions?.isUpdateFromReact) {
        incRemoved.delete(cell.id);
        knownIds?.delete(previousId);
        knownIds?.add(cell.id);
        return;
      }
      trackRemove(previousId);
      trackAdd(cell.id);
      scheduleIfActive();
    },
    'sort move'(...args: unknown[]) {
      const opt = args.at(-1) as JointJSEventOptions | undefined;
      if (isReactOrigin(opt)) {
        if (opt?.[REACT_SYNC_KEY]) {
          invalidateStructure();
          notifyAll = true;
        }
        return;
      }
      invalidateStructure();
      notifyAll = true;
      scheduleIfActive();
    },
    reset(_collection: mvc.Collection<dia.Cell>, eventOptions?: JointJSEventOptions) {
      if (eventOptions?.isUpdateFromReact) return;
      notifyIds.clear();
      incAdded.clear();
      incChanged.clear();
      if (trackChanges) {
        const surviving = collectGraphIds(graph);
        for (const oldId of knownIds!) {
          if (!surviving.has(oldId)) incRemoved.add(oldId);
        }
        for (const newId of surviving) {
          incRemoved.delete(newId);
          incAdded.add(newId);
        }
        knownIds = surviving;
      }
      for (const id of idListeners.keys()) notifyIds.add(id);
      notifyAll = true;
      recordCache.clear();
      invalidateStructure();
      syncLayers(true);
      if (deferDepth === 0) flush(!graph.hasActiveBatch());
      schedulePendingLayers();
    },
    [LAYOUT_UPDATE_EVENT]({ changes }: { readonly changes: Map<CellId, IncrementalChange<dia.Cell>> }) {
      let hasWork = false;
      for (const [id, entry] of changes) {
        if (handleLayoutEntry(id, entry)) hasWork = true;
      }
      if (hasWork && deferDepth === 0) simpleScheduler(flushSubscribersOnly);
    },
    'layer:add layer:remove layer:change layer:default'(...args: unknown[]) {
      if (!isReactOrigin(args.at(-1))) syncLayers(true);
    },
    'layers:sort'(...args: unknown[]) {
      if (isReactOrigin(args.at(-1))) return;
      syncLayers(true);
      invalidateStructure();
      notifyAll = true;
      scheduleIfActive();
    },
    'batch:start'(batchOptions?: JointJSEventOptions) {
      if (!batchOptions?.[DEFER_COMMIT_BATCH_OPTION]) return;
      if (deferDepth === 0) frozen ??= captureFrozenSnapshot();
      deferDepth += 1;
    },
    'batch:stop'(batchOptions?: JointJSEventOptions) {
      const isDeferred = Boolean(batchOptions?.[DEFER_COMMIT_BATCH_OPTION]);
      const didEndDefer = isDeferred && deferDepth === 1;
      if (isDeferred && deferDepth > 0) {
        deferDepth -= 1;
        if (deferDepth === 0) {
          frozen = null;
          revision += 1;
        }
      }
      const hasCellWork = notifyIds.size > 0 || notifyAll;
      if (graph.hasActiveBatch()) {
        if (didEndDefer && hasCellWork) simpleScheduler(flushScheduled);
        return;
      }
      const hasPending = hasCellWork || hasIncrementalPending();
      if (batchOptions?.isUpdateFromReact && !hasPending) return;
      if (deferDepth === 0 && hasPending) simpleScheduler(flushScheduled);
      schedulePendingLayers();
    },
  });

  function finalizeTaggedUpdate(
    update: UpdateGraphOptions<Element, Link>,
    hasRemovedPendingLayer: boolean,
    previousLayerIds: readonly string[] | null
  ): void {
    if (update.layers || hasRemovedPendingLayer) {
      syncLayers(!update.isControlledSync);
      if (didLayerIdsChange(previousLayerIds, layersSnapshot)) {
        invalidateStructure();
        notifyAll = true;
      }
    }
    if (notifyIds.size > 0 || notifyAll) flush(false);
  }

  return {
    cells,
    layers,
    getRevision: () => revision,
    getOutsideLayerChangeCount: () => outsideLayerChangeCount,
    setIncrementalTracking(enabled: boolean): void {
      const active = enabled && onIncrementalCellsChange !== undefined;
      if (active === trackChanges) return;
      trackChanges = active;
      if (trackChanges) {
        knownIds = collectGraphIds(graph);
      } else {
        knownIds = null;
        incAdded.clear();
        incChanged.clear();
        incRemoved.clear();
      }
    },
    updateGraph(update: UpdateGraphOptions<Element, Link>): boolean {
      const { cells: nextCells, layers: nextLayers, flag, metadata } = update;
      const isTagged = flag === 'updateFromReact';
      const syncOptions = { ...metadata, isUpdateFromReact: isTagged };

      if (nextLayers) assertLayerRecords(graph, nextLayers);
      if (nextCells) assertLayersExist(graph, nextCells, nextLayers);
      // Pre-map before startBatch so a mapping throw never leaves an open batch.
      const mappedCells = nextCells
        ? nextCells.map((cell) => mapCellToAttributes(cell, graph))
        : undefined;
      const createdLayers = nextLayers ? createMissingLayers(graph, nextLayers, syncOptions) : undefined;
      const previousLayerIds = nextLayers ? layersSnapshot.map((layer) => layer.id) : null;

      if (nextLayers) pendingLayerRemovals = new Set<string>();
      const pending = pendingLayerRemovals;
      const isCurrent =
        nextLayers || pending.size > 0 ? () => !isDestroyed && pendingLayerRemovals === pending : undefined;

      const { areCellsSkipped, hasRemovedPendingLayer } = runGraphSync(
        update,
        mappedCells,
        syncOptions,
        createdLayers,
        pending,
        isCurrent
      );

      if (isCurrent && !isCurrent()) schedulePendingLayers();
      if (isTagged) finalizeTaggedUpdate(update, hasRemovedPendingLayer, previousLayerIds);
      return areCellsSkipped;
    },
    destroy() {
      if (isDestroyed) return;
      frozen ??=
        cellsSnapshot !== null || idListeners.size > 0 || allListeners.size > 0
          ? captureFrozenSnapshot()
          : { ids: [], snapshot: [], map: null };
      isDestroyed = true;
      recordCache.clear();
      cellsSnapshot = null;
      idsSnapshot = null;
      baseSnapshot = null;
      snapshotIndex = null;
      patchedIds.clear();
      pendingLayerRemovals.clear();
      notifyIds.clear();
      incAdded.clear();
      incChanged.clear();
      incRemoved.clear();
      knownIds = null;
      idListeners.clear();
      allListeners.clear();
      layerListeners.clear();
      outsideLayerListeners.clear();
      controller.stopListening();
    },
  };
}

/**
 * Controller returned by {@link graphProjection}.
 * @group Types
 */
export type GraphProjection<
  Element extends ElementJSONInit = ElementJSONInit,
  Link extends LinkJSONInit = LinkJSONInit,
> = ReturnType<typeof graphProjection<Element, Link>>;
