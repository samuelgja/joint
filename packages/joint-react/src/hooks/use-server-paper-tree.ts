import { useMemo, type CSSProperties, type ReactNode } from 'react';
import type { dia } from '@joint/core';
import { useGraphStore } from './use-graph-store';
import { isServerEnvironment } from '../utils/ssr';
import { getServerPaperRenderer } from '../utils/server-paper-renderer';
import type { PaperProps } from '../components/paper/paper.types';

function toNumber(value: CSSProperties['width']): number | undefined {
  return typeof value === 'number' ? value : undefined;
}

export interface ServerPaperTreeOptions {
  readonly paperId: string;
  readonly isExternalPaper: boolean;
  readonly props: Readonly<PaperProps>;
}

/**
 * Synchronously builds the diagram React tree for `<Paper>` during SSR when
 * `@joint/react/server` has been imported. Returns `undefined` on the client.
 */
export function useServerPaperTree(options: ServerPaperTreeOptions): ReactNode {
  const { paperId, isExternalPaper, props } = options;
  const graphStore = useGraphStore();

  return useMemo(() => {
    if (isExternalPaper || !isServerEnvironment()) {
      return;
    }
    const renderer = getServerPaperRenderer();
    if (!renderer) {
      return;
    }

    const paperOptions: Partial<dia.Paper.Options> = { ...props.options, ...props.linkRouting };
    if (props.drawGrid !== undefined) {
      paperOptions.drawGrid = props.drawGrid;
    }
    if (props.gridSize !== undefined) {
      paperOptions.gridSize = props.gridSize;
    }
    if (props.background !== undefined) {
      paperOptions.background = props.background;
    }

    try {
      const { tree } = renderer({
        graph: graphStore.graph,
        graphStore,
        renderElement: props.renderElement,
        renderLink: props.renderLink,
        portalSelector: props.portalSelector,
        paperId,
        width: toNumber(props.style?.width),
        height: toNumber(props.style?.height),
        paperOptions,
      });
      return tree;
    } catch {
      return;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
}
