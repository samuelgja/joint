/**
 * @jest-environment jsdom
 */
import React, { act } from 'react';
import { renderToString } from 'react-dom/server';
import { hydrateRoot } from 'react-dom/client';
import { describe, it, expect, jest, afterEach } from '@jest/globals';
import { dia, shapes } from '@joint/core';
import { DOM_SHIM_FLAG } from '@joint/ssr/flag';
import { GraphProvider, Paper, HTMLBox, useLayers, usePaper, type CellRecord } from '../../index';
import { hostChildrenToReact } from '../render/dom-to-react';
import { buildPaperReactTree } from '../render/build-paper-tree';
import { registerServerPaperRenderer } from '../../utils/server-paper-renderer';

interface NodeData {
  readonly label: string;
}

const initialCells: ReadonlyArray<CellRecord<NodeData>> = [
  {
    id: 'start',
    type: 'element',
    position: { x: 40, y: 40 },
    size: { width: 140, height: 50 },
    data: { label: 'Server Node A' },
  },
  {
    id: 'end',
    type: 'element',
    position: { x: 280, y: 120 },
    size: { width: 140, height: 50 },
    data: { label: 'Server Node B' },
  },
  {
    id: 'edge-1',
    type: 'link',
    source: { id: 'start' },
    target: { id: 'end' },
  },
];

const PAPER_STYLE = { width: 600, height: 320 } as const;
const renderNode = (data: NodeData) => <HTMLBox>{data.label}</HTMLBox>;

function LayersBadge() {
  const layers = useLayers();
  return <span data-testid="layer-count">{layers.length}</span>;
}

function TestDiagram({ graph }: { readonly graph?: dia.Graph }) {
  return (
    <GraphProvider graph={graph} initialCells={graph ? undefined : initialCells}>
      <LayersBadge />
      <Paper style={PAPER_STYLE} renderElement={renderNode} />
    </GraphProvider>
  );
}

afterEach(() => {
  Reflect.deleteProperty(globalThis, DOM_SHIM_FLAG);
  jest.restoreAllMocks();
});

describe('@joint/react SSR and hydration', () => {
  it('renders full diagram SVG + React cell content with renderToString and hydrates with zero mismatch', async () => {
    registerServerPaperRenderer(buildPaperReactTree);

    // 1. Server render pass (DOM shim flag active)
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    (globalThis as Record<string, unknown>)[DOM_SHIM_FLAG] = true;
    const html = renderToString(<TestDiagram />);
    Reflect.deleteProperty(globalThis, DOM_SHIM_FLAG);

    expect(html).toContain('<svg');
    expect(html).toContain('Server Node A');
    expect(html).toContain('Server Node B');
    expect(errorSpy).not.toHaveBeenCalled();

    // 2. Client hydration pass (browser environment, DOM shim flag absent)
    const container = document.createElement('div');
    container.innerHTML = html;
    document.body.append(container);

    const recoverableErrors: unknown[] = [];
    let root: ReturnType<typeof hydrateRoot> | undefined;

    await act(async () => {
      root = hydrateRoot(container, <TestDiagram />, {
        onRecoverableError(error) {
          recoverableErrors.push(error);
        },
      });
    });
    await act(async () => {
      await new Promise((resolve) => {
        setTimeout(resolve, 50);
      });
    });

    expect(recoverableErrors).toEqual([]);
    expect(errorSpy).not.toHaveBeenCalled();
    expect(container.querySelector('svg')).not.toBeNull();
    expect(container.textContent).toContain('Server Node A');
    expect(container.textContent).toContain('Server Node B');

    await act(async () => {
      root?.unmount();
    });
    container.remove();
  });

  it('cleans up paper listeners on an external graph after SSR render', () => {
    registerServerPaperRenderer(buildPaperReactTree);
    (globalThis as Record<string, unknown>)[DOM_SHIM_FLAG] = true;

    const externalGraph = new dia.Graph({}, { cellNamespace: shapes });
    const rect = new shapes.standard.Rectangle({
      position: { x: 20, y: 20 },
      size: { width: 100, height: 40 },
    });
    externalGraph.addCell(rect);

    const html = renderToString(<TestDiagram graph={externalGraph} />);
    expect(html).toContain('<svg');

    // Mutating the external graph after SSR should not throw on a detached server paper.
    expect(() => {
      rect.position(100, 100);
    }).not.toThrow();
  });

  it('escapes </style sequences and preserves data: URIs in dom-to-react conversion', () => {
    const host = document.createElement('div');
    const styleElement = document.createElement('style');
    styleElement.textContent = 'body { color: red; } </style><script>alert(1)</script>';
    const box = document.createElement('div');
    box.setAttribute(
      'style',
      'background-image: url("data:image/svg+xml;base64,PHN2Zz4="); opacity: 0.5'
    );
    host.append(styleElement, box);

    const html = renderToString(<>{hostChildrenToReact(host, new Map())}</>);
    expect(html).not.toContain('</style><script>');
    expect(html).toContain('data:image/svg+xml;base64,PHN2Zz4=');

    // SVG-namespace <style> must escape </svg><script> (HTML5 foreign-content DATA state)
    const svgHost = document.createElement('div');
    const svgRoot = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    const svgStyle = document.createElementNS('http://www.w3.org/2000/svg', 'style');
    svgStyle.textContent = 'g > rect { fill: red; } </svg><script>alert(1)</script>';
    svgRoot.append(svgStyle);
    svgHost.append(svgRoot);

    const svgHtml = renderToString(<>{hostChildrenToReact(svgHost, new Map())}</>);
    expect(svgHtml).not.toContain('</svg><script>');
    expect(svgHtml).toContain('&lt;/svg>&lt;script>');
  });

  it('provides null from usePaper() inside renderElement during SSR', () => {
    registerServerPaperRenderer(buildPaperReactTree);
    const observedPapers: Array<dia.Paper | null> = [];

    function PaperAwareNode({ label }: NodeData) {
      const { paper } = usePaper();
      observedPapers.push(paper);
      return <HTMLBox>{label}</HTMLBox>;
    }

    (globalThis as Record<string, unknown>)[DOM_SHIM_FLAG] = true;
    const html = renderToString(
      <GraphProvider initialCells={initialCells}>
        <Paper style={PAPER_STYLE} renderElement={PaperAwareNode} />
      </GraphProvider>
    );
    Reflect.deleteProperty(globalThis, DOM_SHIM_FLAG);

    expect(html).toContain('Server Node A');
    expect(observedPapers.length).toBeGreaterThan(0);
    expect(observedPapers.every((paper) => paper === null)).toBe(true);
  });
});
