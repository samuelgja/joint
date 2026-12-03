import React, { useEffect, useState } from 'react';
import { GraphProvider, Paper, HTMLBox, type CellRecord } from '@joint/react';

interface NodeData {
  readonly label: string;
  readonly role: string;
}

const INITIAL_CELLS: ReadonlyArray<CellRecord<NodeData>> = [
  {
    id: 'ssr',
    type: 'element',
    position: { x: 40, y: 90 },
    size: { width: 180, height: 74 },
    data: { label: 'Server Render', role: 'renderToString' },
  },
  {
    id: 'hydrate',
    type: 'element',
    position: { x: 300, y: 90 },
    size: { width: 180, height: 74 },
    data: { label: 'Client Hydration', role: 'hydrateRoot' },
  },
  {
    id: 'live',
    type: 'element',
    position: { x: 560, y: 90 },
    size: { width: 180, height: 74 },
    data: { label: 'Live JointJS Paper', role: 'Drag nodes!' },
  },
  { id: 'link-1', type: 'link', source: { id: 'ssr' }, target: { id: 'hydrate' } },
  { id: 'link-2', type: 'link', source: { id: 'hydrate' }, target: { id: 'live' } },
];

export function App() {
  const [hydrated, setHydrated] = useState(false);
  const [cells, setCells] = useState<ReadonlyArray<CellRecord<NodeData>>>(INITIAL_CELLS);

  useEffect(() => {
    setHydrated(true);
  }, []);

  const addNode = () => {
    const index = cells.filter((c) => c.type === 'element').length + 1;
    const id = `node-${index}`;
    setCells((prev) => [
      ...prev,
      {
        id,
        type: 'element',
        position: { x: 120 + (index % 4) * 160, y: 210 },
        size: { width: 160, height: 64 },
        data: { label: `Node ${index}`, role: 'Added on client' },
      },
      { id: `link-${id}`, type: 'link', source: { id: 'hydrate' }, target: { id } },
    ]);
  };

  return (
    <main className="demo-shell">
      <header className="demo-header">
        <div>
          <h1>@joint/react + @joint/react/server SSR Demo</h1>
          <p>
            Server-rendered SVG on first paint (works with JS disabled), then automatically hydrated
            into a live interactive JointJS paper.
          </p>
        </div>
        <div className="demo-actions">
          <span className={hydrated ? 'demo-badge is-live' : 'demo-badge'}>
            {hydrated ? 'Hydrated & Interactive' : 'Server HTML'}
          </span>
          <button type="button" className="demo-btn" onClick={addNode}>
            + Add Node
          </button>
        </div>
      </header>
      <div className="demo-canvas">
        <GraphProvider cells={cells} onCellsChange={setCells}>
          <Paper
            style={{ width: 780, height: 320 }}
            background={{ color: '#f8fafc' }}
            renderElement={(data: NodeData) => (
              <HTMLBox useModelGeometry className="demo-node">
                <strong>{data.label}</strong>
                <span>{data.role}</span>
              </HTMLBox>
            )}
          />
        </GraphProvider>
      </div>
    </main>
  );
}
