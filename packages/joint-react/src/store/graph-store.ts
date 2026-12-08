import { dia, shapes } from '@joint/core';
import type { ElementJSONInit, LinkJSONInit, CellId } from '../types/cell.types';
import type { AddPaperOptions } from './paper-store';

import { PaperStore, getDefaultPaperState } from './paper-store';
import type { LayerPatch, LayerRecord } from '../types/layer.types';
import { assertLayerRecords, reconcileLayers, withLayerPatch } from './layers';
import { isUpdater } from '../utils/is';
import type { ArrayUpdate } from './state-container';
import { createMeasurement, type AutoSizeOrigin, type Measurement } from './measurement';
import { ELEMENT_MODEL_TYPE, ElementModel } from '../mvc/element-model';
import { LINK_MODEL_TYPE, LinkModel } from '../mvc/link-model';
import { isElementType, isLinkType } from '../utils/cell-type';
import { clearConnectedLinkViews } from './clear-view';
import { createAtom, type Atom } from './state-container';
import type { IncrementalChange } from '../state/incremental.types';
import type { Feature } from '../types/feature.types';
import {
  LAYOUT_UPDATE_EVENT,
  REACT_ORIGIN,
  graphProjection,
  type GraphProjection,
  type OnIncrementalCellsChange,
} from './graph-projection';
import { simpleScheduler } from '../utils/scheduler';
import { cellInputToModel } from '../utils/normalize-cell-input';
import type { CellInput } from '../types/cell.types';
import { warnDuplicatePapers } from '../utils/dev-warnings';

/**
 * The `initialCells` an external graph was seeded with by a store that has not
 * connected yet. A store built after that connect seeds again.
 */
const seedByExternalGraph = new WeakMap<dia.Graph, unknown>();

export const DEFAULT_CELL_NAMESPACE: Record<string, unknown> = {
  ...shapes,
  [ELEMENT_MODEL_TYPE]: ElementModel,
  [LINK_MODEL_TYPE]: LinkModel,
};

/**
 * Paper snapshot is a simple version counter.
 * Incremented on every view mount/unmount change to trigger React re-renders.
 * @group Types
 */
export interface PaperStoreState {
  readonly version: number;
  readonly featuresState?: Record<string, unknown>;
}

/**
 * Full internal snapshot of the graph store.
 * @group Types
 */
export interface GraphStoreInternalSnapshot {
  readonly papers: Record<string, PaperStoreState>;
  readonly resetVersion: number;
  readonly graphFeaturesVersion: number;
}

/**
 * Options for constructing a {@link GraphStore}: an optional existing `dia.Graph`,
 * cell namespace/model overrides, the auto-size origin, and `initialCells` used to
 * seed the graph once on creation.
 * @group Types
 */
export interface GraphStoreOptions<
  Element extends ElementJSONInit = ElementJSONInit,
  Link extends LinkJSONInit = LinkJSONInit,
> {
  readonly graph?: dia.Graph;
  readonly cellNamespace?: unknown;
  readonly cellModel?: typeof dia.Cell;
  /** Layer classes by `type`, merged on top of the JointJS built-ins. */
  readonly layerNamespace?: unknown;
  /**
   * Reference point that stays fixed when an auto-sized element's measured size
   * changes. See {@link AutoSizeOrigin}.
   * @default 'top-left'
   */
  readonly autoSizeOrigin?: AutoSizeOrigin;
  readonly initialCells?: ReadonlyArray<CellInput<Element, Link>>;
  /** Layers to declare once at construction, in paint order. See {@link LayerRecord}. */
  readonly initialLayers?: readonly LayerRecord[];
}

/**
 * What `<GraphProvider>` hands a connected {@link GraphStore}: the controlled
 * arrays and the change handlers of its latest render.
 */
export interface GraphStoreProps<
  Element extends ElementJSONInit = ElementJSONInit,
  Link extends LinkJSONInit = LinkJSONInit,
> {
  readonly cells?: ReadonlyArray<Element | Link>;
  readonly layers?: readonly LayerRecord[];
  readonly onCellsChange?: (cells: ReadonlyArray<Element | Link>) => void;
  readonly onIncrementalCellsChange?: OnIncrementalCellsChange<Element, Link>;
  readonly onLayersChange?: (layers: readonly LayerRecord[]) => void;
}

/**
 * Central store for managing graph state, synchronization, and paper instances.
 */
export class GraphStore<
  Element extends ElementJSONInit = ElementJSONInit,
  Link extends LinkJSONInit = LinkJSONInit,
> {
  public readonly graphProjection: GraphProjection<Element, Link>;
  public readonly internalState: Atom<GraphStoreInternalSnapshot>;
  /** Element measuring and its "sizes are settled" signal. See {@link createMeasurement}. */
  public readonly measurement: Measurement;
  public readonly graph: dia.Graph;
  public paperStores = new Map<string, PaperStore>();
  public features: Record<string, Feature> = {};

  /** The controlled arrays written last, so the same array is not written twice. */
  private appliedCells: unknown;
  private appliedLayers: unknown;

  constructor(public readonly config: GraphStoreOptions<Element, Link>) {
    const {
      cellModel,
      cellNamespace = DEFAULT_CELL_NAMESPACE,
      layerNamespace,
      graph,
      autoSizeOrigin = 'top-left',
      initialCells,
      initialLayers,
    } = config;

    this.graph =
      graph ??
      new dia.Graph(
        {},
        {
          cellNamespace: {
            ...DEFAULT_CELL_NAMESPACE,
            ...(cellNamespace as Record<string, unknown>),
          },
          layerNamespace,
          cellModel,
        }
      );

    this.internalState = createAtom<GraphStoreInternalSnapshot>({
      papers: {},
      resetVersion: 0,
      graphFeaturesVersion: 1,
    });

    // Seeded before anything reads the graph, so the seed is the starting
    // point, not a change. Layers before cells: a seed cell may name a
    // layer declared here, and joint-core throws on a cell whose layer does
    // not exist yet.
    if (initialLayers && initialLayers.length > 0) {
      assertLayerRecords(this.graph, initialLayers);
      reconcileLayers(this.graph, initialLayers, REACT_ORIGIN);
    }
    // A store built again for the same mount (a StrictMode replay, a render
    // React threw away) must not reset the user's graph a second time.
    const isSeeded = graph !== undefined && seedByExternalGraph.get(graph) === initialCells;
    const hasSeed = initialCells !== undefined && initialCells.length > 0;
    if (hasSeed && !isSeeded) {
      // Tagged: a store this one replaces on the same graph (a remount with a
      // new `key`) is still connected, and must not take the seed for an
      // outside change to revert.
      this.graph.resetCells(
        initialCells.map((cell) => cellInputToModel(cell, this.graph)),
        REACT_ORIGIN
      );
      if (graph) seedByExternalGraph.set(graph, initialCells);
    }
    // What the provider seeds with is what it controls: applied already. An
    // empty array seeds nothing, so the first sync still has to write it.
    // Layers are only added here: the first sync still removes the undeclared.
    if (hasSeed) this.appliedCells = initialCells;

    this.graphProjection = graphProjection<Element, Link>({ graph: this.graph });
    this.measurement = createMeasurement({
      graph: this.graph,
      autoSizeOrigin,
      paperStores: this.paperStores,
    });
  }

  /**
   * Starts following the graph: from now on its changes reach the records, the
   * measuring and the handlers in `props`, after one catch-up with what
   * changed while nothing listened. `<GraphProvider>` connects its store from
   * a layout effect, so a store hidden by `<Suspense>` or `<Activity>` stops
   * listening and catches up when it is shown again.
   *
   * A change of the graph is handed to the handler of the latest render. A
   * controlled array without a handler wins over the change instead: it is
   * written again, like the value of a controlled input.
   * @param props - Holds the provider's latest props. Omitted by a store used
   *   without a provider: nothing is controlled and nobody is told.
   * @param props.current - The latest props, read whenever the graph changes.
   * @returns Stops following the graph: removes everything `connect()` added.
   */
  public connect = (props?: { readonly current: GraphStoreProps<Element, Link> }): (() => void) => {
    const latestProps = props ?? { current: {} };
    // The mount is committed: a store built from now on is another mount.
    seedByExternalGraph.delete(this.graph);
    let isConnected = true;
    // One identity per connection, so the scheduler dedupes a burst.
    const revertLayers = () => {
      // A queued revert must never write to an external graph after disconnect.
      if (!isConnected) return;
      this.syncControlled(latestProps.current.cells, latestProps.current.layers);
    };
    const disconnectProjection = this.graphProjection.connect({
      onIncrementalCellsChange: (changes) => {
        const { onIncrementalCellsChange, onCellsChange, cells, layers } = latestProps.current;
        onIncrementalCellsChange?.(changes);
        if (onCellsChange) {
          onCellsChange(this.graphProjection.cells.getSnapshot());
          return;
        }
        if (!cells) return;
        this.appliedCells = undefined;
        this.syncControlled(cells, layers);
      },
      onLayersChange: (nextLayers) => {
        const { onLayersChange, layers } = latestProps.current;
        // A parent that ignores the change gets its array written again with
        // its next controlled sync.
        this.appliedLayers = undefined;
        if (onLayersChange) {
          onLayersChange(nextLayers);
          return;
        }
        // Deferred: the change may come from the middle of the caller's own
        // graph edits, which a synchronous revert would pull apart.
        if (layers) simpleScheduler(revertLayers);
      },
    });
    const disconnectMeasurement = this.measurement.connect();
    return () => {
      isConnected = false;
      disconnectMeasurement();
      disconnectProjection();
    };
  };

  /**
   * Writes a cells snapshot from an imperative setter into the graph.
   * @param cells - the cells the graph should hold
   * @param metadata - extra options forwarded to the underlying `graph.syncCells` opt
   */
  public applyControlled = (
    cells: ReadonlyArray<Element | Link>,
    metadata?: Record<string, unknown>
  ) => {
    this.graphProjection.updateGraph({ cells, metadata });
  };

  /**
   * Writes GraphProvider's controlled `cells` and `layers` into the graph, in
   * one batch. An array is written only when its reference changed: the same
   * array again, or the very snapshot the store reported, is skipped in O(1) —
   * so `onCellsChange={setCells}` costs no write per drag frame, and showing a
   * hidden provider again does not undo what the graph got meanwhile.
   * @param cells - controlled cells, or `undefined` when the cells are uncontrolled
   * @param layers - controlled layers, or `undefined` when the layers are uncontrolled
   */
  public syncControlled = (
    cells?: ReadonlyArray<Element | Link>,
    layers?: readonly LayerRecord[]
  ) => {
    const { graphProjection: projection } = this;
    let nextCells = cells;
    if (cells === this.appliedCells || cells === projection.cells.getSnapshot()) {
      nextCells = undefined;
    }
    let nextLayers = layers;
    if (layers === this.appliedLayers || layers === projection.layers.getSnapshot()) {
      nextLayers = undefined;
    }
    if (nextCells || nextLayers) {
      projection.updateGraph({ cells: nextCells, layers: nextLayers, isControlledSync: true });
    }
    // Uncontrolled cells are forgotten: the graph may drift, so the same array
    // passed again later is written in full.
    this.appliedCells = cells;
    this.appliedLayers = layers;
  };

  /**
   * Writes a layers snapshot from an imperative setter into the graph. Adds,
   * reorders, updates, and removes now-empty layers.
   * @param layers - declared layers in paint order, or an updater of the current ones
   */
  public applyLayers = (layers: ArrayUpdate<LayerRecord>) => {
    let nextLayers = layers;
    if (isUpdater(nextLayers)) nextLayers = nextLayers(this.graphProjection.layers.getSnapshot());
    this.graphProjection.updateGraph({ layers: nextLayers });
  };

  /**
   * Merge attributes into one layer, adding it on top when it does not exist.
   * @param id - the layer to patch
   * @param patch - attributes to merge
   */
  public applyLayer = (id: string, patch: LayerPatch) => {
    this.applyLayers(withLayerPatch(this.graphProjection.layers.getSnapshot(), id, patch));
  };

  /**
   * Type guard: does this cell record resolve to an element?
   *
   * Reads `cell.type` and classifies it via the graph's type registry. Falls
   * back to `graph.getTypeConstructor(type).prototype.isElement()` when the
   * type is not our default {@link ElementModel}, so any `dia.Element` subclass
   * registered in the cell namespace (`standard.Rectangle`, custom shapes,
   * etc.) is correctly recognised.
   * @param cell - the cell record to classify
   * @returns `true` when the resolved type extends `dia.Element`
   */
  public isElement = (cell: Element | Link): cell is Element => {
    const cellType = (cell as { readonly type?: string }).type;
    return cellType !== undefined && isElementType(cellType, this.graph);
  };

  /**
   * Type guard: does this cell record resolve to a link?
   *
   * Reads `cell.type` and classifies it via the graph's type registry. Falls
   * back to `graph.getTypeConstructor(type).prototype.isLink()` when the type
   * is not our default {@link LinkModel}, so any `dia.Link` subclass registered in
   * the cell namespace is correctly recognised.
   * @param cell - the cell record to classify
   * @returns `true` when the resolved type extends `dia.Link`
   */
  public isLink = (cell: Element | Link): cell is Link => {
    const cellType = (cell as { readonly type?: string }).type;
    return cellType !== undefined && isLinkType(cellType, this.graph);
  };

  // --- Public API ---

  public destroy = (isGraphExternal: boolean) => {
    seedByExternalGraph.delete(this.graph);
    for (const feature of Object.values(this.features)) {
      feature.clean?.();
    }
    this.features = {};

    for (const paperStore of this.paperStores.values()) {
      paperStore.destroy();
    }
    this.paperStores.clear();
    this.graphProjection.destroy();
    this.internalState.clean();
    this.measurement.destroy();
    if (!isGraphExternal) {
      this.graph.clear();
    }
  };

  public updatePaperSnapshot(
    paperId: string,
    updater: (previous: PaperStoreState) => PaperStoreState,
    sync = false
  ) {
    this.internalState.setState((previous) => {
      const currentPaper = previous.papers[paperId];
      const nextPaper = updater(currentPaper);
      if (currentPaper === nextPaper) return previous;
      return { ...previous, papers: { ...previous.papers, [paperId]: nextPaper } };
    }, sync);
  }

  private bumpPaperVersion(paperId: string, sync = false) {
    this.updatePaperSnapshot(
      paperId,
      (previous) => {
        const nextVersion = (previous?.version ?? 0) + 1;
        return { ...previous, version: nextVersion };
      },
      sync
    );
  }

  private bumpGraphFeaturesVersion(sync = false) {
    this.internalState.setState(
      (previous) => ({
        ...previous,
        graphFeaturesVersion: (previous.graphFeaturesVersion ?? 0) + 1,
      }),
      sync
    );
  }

  public setGraphFeature(feature: Feature, sync = false) {
    if (this.features[feature.id] === feature) return;
    this.features[feature.id] = feature;
    this.bumpGraphFeaturesVersion(sync);
  }

  public removeGraphFeature(featureId: string, sync = false) {
    const feature = this.features[featureId];
    if (!feature) return;
    feature.clean?.();
    Reflect.deleteProperty(this.features, featureId);
    this.bumpGraphFeaturesVersion(sync);
  }

  public setPaperFeature(paperId: string, feature: Feature, sync = false) {
    const paperStore = this.paperStores.get(paperId);
    if (!paperStore) {
      throw new Error(`Paper with id ${paperId} not found`);
    }
    if (paperStore.features[feature.id] === feature) return;
    paperStore.features[feature.id] = feature;
    this.bumpPaperVersion(paperId, sync);
  }

  public removePaperFeature(paperId: string, featureId: string, sync = false) {
    const paperStore = this.paperStores.get(paperId);
    if (!paperStore) {
      return;
    }

    const feature = paperStore.features[featureId];
    if (!feature) {
      return;
    }
    feature.clean?.();
    // Self-heal the cellVisibility latch: if the removed feature owned the
    // option, drop ownership so the Paper component resumes managing it
    // (no-op when it wasn't the owner).
    paperStore.releaseCellVisibility(featureId);
    Reflect.deleteProperty(paperStore.features, featureId);
    this.bumpPaperVersion(paperId, sync);
  }

  public setPaperViews(paperId: string, changes: Map<CellId, IncrementalChange<dia.Cell>>) {
    this.bumpPaperVersion(paperId);
    this.graph.trigger(LAYOUT_UPDATE_EVENT, { changes });
  }

  private removePaper = (id: string) => {
    const paperStore = this.paperStores.get(id);
    paperStore?.destroy();
    this.paperStores.delete(id);
    this.measurement.onPaperRemoved();
    this.internalState.setState((previous) => {
      const newPapers: Record<string, PaperStoreState> = {};
      for (const [key, value] of Object.entries(previous.papers)) {
        if (key !== id) newPapers[key] = value;
      }
      return { ...previous, papers: newPapers };
    });
  };

  public addPaper = (id: string, paperOptions: AddPaperOptions) => {
    if (process.env.NODE_ENV !== 'production') {
      warnDuplicatePapers(id, this.paperStores.keys());
    }
    const paperStore = new PaperStore({ ...paperOptions, graphStore: this, id });
    this.paperStores.set(id, paperStore);
    this.updatePaperSnapshot(id, () => getDefaultPaperState());
    return { paperStore, remove: () => this.removePaper(id) };
  };

  public getPaperStore = (id: string) => {
    return this.paperStores.get(id);
  };

  /**
   * Clear the cached view for an element and its connected links on a paper.
   * Forces re-rendering after layout might have changed.
   * @param options - element id, optional link filter, target paper
   * @param options.cellId - id of the element whose view to clear
   * @param options.onValidateLink - optional filter for which connected links to clear
   * @param options.paper - target paper instance
   */
  public clearViewForElementAndLinks = (options: {
    readonly cellId: CellId;
    readonly onValidateLink?: (link: dia.Link) => boolean;
    readonly paper: dia.Paper;
  }) => {
    const { cellId, onValidateLink, paper } = options;
    const elementView = paper.getCellView(cellId);
    if (!elementView) {
      return;
    }

    elementView.cleanNodesCache();
    const linkChanges = clearConnectedLinkViews(paper, this.graph, String(cellId), onValidateLink);
    if (linkChanges?.size) {
      for (const [, store] of this.paperStores) {
        if (store.paper == paper) {
          store.addPendingLinkChanges(linkChanges);
          break;
        }
      }
    }
  };
}
