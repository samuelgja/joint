import type { ReactNode } from 'react';
import type { dia } from '@joint/core';
import type { GraphStore } from '../store/graph-store';
import type { RenderElement, RenderLink } from '../components/paper/paper.types';
import type { PortalSelector } from '../mvc/paper.types';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type AnyGraphStore = GraphStore<any, any>;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type AnyRenderer = RenderElement<any> | RenderLink<any>;

export interface ServerPaperRenderOptions {
  readonly graph: dia.Graph;
  readonly graphStore: AnyGraphStore;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  readonly renderElement?: RenderElement<any>;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  readonly renderLink?: RenderLink<any>;
  readonly portalSelector?: PortalSelector;
  readonly paperId: string;
  readonly width?: number;
  readonly height?: number;
  readonly paperOptions?: Partial<dia.Paper.Options>;
}

export interface ServerPaperRenderResult {
  readonly tree: ReactNode;
  readonly width: number;
  readonly height: number;
}

export type ServerPaperRenderer = (options: ServerPaperRenderOptions) => ServerPaperRenderResult;

const SERVER_PAPER_RENDERER_KEY = Symbol.for('joint.react.serverPaperRenderer');

/** Registers the server paper renderer on `globalThis` so separate bundler chunks share it. */
export function registerServerPaperRenderer(renderer: ServerPaperRenderer): void {
  (globalThis as Record<symbol, unknown>)[SERVER_PAPER_RENDERER_KEY] = renderer;
}

/** Returns the registered server paper renderer, or `undefined` when not registered. */
export function getServerPaperRenderer(): ServerPaperRenderer | undefined {
  return (globalThis as Record<symbol, unknown>)[SERVER_PAPER_RENDERER_KEY] as
    | ServerPaperRenderer
    | undefined;
}
