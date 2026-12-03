import type { ReactNode } from 'react';
import type { dia } from '@joint/core';
import { PaperView } from '../../mvc/paper';
import { GraphStoreContext, PaperStoreContext, CellIdContext } from '../../context';
import { defaultRenderElement } from '../../components/paper/default-render-element';
import type { CellId, ElementRecord, LinkRecord } from '../../types/cell.types';
import type {
  ServerPaperRenderOptions,
  AnyGraphStore,
  AnyRenderer,
} from '../../utils/server-paper-renderer';

const NOOP_VIEW_MOUNT_CHANGE = (): void => {};

interface ServerCellProvidersProps {
  readonly graphStore: AnyGraphStore;
  readonly cellId: CellId;
  readonly children: ReactNode;
}

function ServerCellProviders(props: Readonly<ServerCellProvidersProps>): ReactNode {
  const { graphStore, cellId, children } = props;
  // Pass `null` for `PaperStoreContext` because the temporary server `PaperView`
  // is torn down before React renders these cell trees; `usePaper()` therefore
  // observes `{ paper: null }` during SSR, matching `PaperBase`'s contract.
  return (
    <GraphStoreContext.Provider value={graphStore}>
      <PaperStoreContext.Provider value={null}>
        <CellIdContext.Provider value={cellId}>{children}</CellIdContext.Provider>
      </PaperStoreContext.Provider>
    </GraphStoreContext.Provider>
  );
}

function resolveSize(
  graph: dia.Graph,
  width: number | undefined,
  height: number | undefined
): readonly [number, number] {
  if (width !== undefined && height !== undefined) {
    return [width, height];
  }
  const contentBox = graph.getBBox();
  const derivedWidth = contentBox ? Math.ceil(contentBox.x + contentBox.width) : 0;
  const derivedHeight = contentBox ? Math.ceil(contentBox.y + contentBox.height) : 0;
  return [width ?? derivedWidth, height ?? derivedHeight];
}

export interface ServerPaperSetup {
  readonly paper: PaperView;
  readonly host: HTMLElement;
  readonly width: number;
  readonly height: number;
}

export function setupServerPaper(options: ServerPaperRenderOptions): ServerPaperSetup {
  const { graph, portalSelector, paperId, width, height, paperOptions } = options;
  const optWidth = typeof paperOptions?.width === 'number' ? paperOptions.width : undefined;
  const optHeight = typeof paperOptions?.height === 'number' ? paperOptions.height : undefined;
  const [resolvedWidth, resolvedHeight] = resolveSize(
    graph,
    width ?? optWidth,
    height ?? optHeight
  );

  const host = document.createElement('div');
  document.body.append(host);

  let paper: PaperView | undefined;
  try {
    paper = new PaperView({
      model: graph,
      id: paperId,
      portalSelector,
      el: host,
      ...paperOptions,
      width: resolvedWidth,
      height: resolvedHeight,
      async: false,
      frozen: true,
      autoFreeze: false,
      viewManagement: { disposeHidden: false, lazyInitialize: false },
    });

    paper.unfreeze();
    paper.updateViews();

    for (const linkCell of graph.getLinks()) {
      const linkView = paper.getLinkView(linkCell.id as CellId);
      if (linkView?.el) {
        linkView.el.style.visibility = '';
      }
    }

    paper.onViewMountChange = NOOP_VIEW_MOUNT_CHANGE;

    return { paper, host, width: resolvedWidth, height: resolvedHeight };
  } catch (error) {
    paper?.remove();
    host.remove();
    throw error;
  }
}

function createCellContentNode(
  renderer: AnyRenderer,
  data: Record<string, unknown>,
  graphStore: AnyGraphStore,
  cellId: CellId
): ReactNode {
  const Renderer = renderer as (data: Record<string, unknown>) => ReactNode;
  return (
    <ServerCellProviders graphStore={graphStore} cellId={cellId}>
      <Renderer {...data} />
    </ServerCellProviders>
  );
}

function getCellData(graphStore: AnyGraphStore, cellId: CellId): Record<string, unknown> {
  const record = graphStore.graphProjection.cells.get(cellId) as
    | ElementRecord
    | LinkRecord
    | undefined;
  return (record?.data as Record<string, unknown> | undefined) ?? {};
}

type CellViewLookup = (cellId: CellId) => dia.CellView | undefined;

function collectCellKindContents(
  setup: ServerPaperSetup,
  graphStore: AnyGraphStore,
  cells: readonly dia.Cell[],
  getView: CellViewLookup,
  renderer: AnyRenderer,
  contents: Map<Element, ReactNode>
): void {
  const { paper } = setup;
  for (const cell of cells) {
    const cellId = cell.id as CellId;
    const view = getView(cellId);
    if (!view) continue;
    const portalNode = paper.getCellViewPortalNode(view);
    if (!portalNode) continue;
    const data = getCellData(graphStore, cellId);
    contents.set(portalNode, createCellContentNode(renderer, data, graphStore, cellId));
  }
}

export function collectCellContents(
  setup: ServerPaperSetup,
  options: ServerPaperRenderOptions
): Map<Element, ReactNode> {
  const { paper } = setup;
  const { graph, graphStore } = options;
  const renderElement = options.renderElement ?? defaultRenderElement;
  const { renderLink } = options;
  const contents = new Map<Element, ReactNode>();

  collectCellKindContents(
    setup,
    graphStore,
    graph.getElements(),
    (cellId) => paper.getElementView(cellId),
    renderElement,
    contents
  );

  if (renderLink) {
    collectCellKindContents(
      setup,
      graphStore,
      graph.getLinks(),
      (cellId) => paper.getLinkView(cellId),
      renderLink,
      contents
    );
  }

  return contents;
}
