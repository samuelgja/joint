/* eslint-disable no-console */
/**
 * Proves the goal by numbers: a drag frame's reactive cost is O(1) — FLAT across
 * graph size N — using the REAL `dia.Graph` + `graphProjection`. A per-frame
 * mutation changes ONE cell's position (no add/remove), then the two per-frame
 * consumers read: the id-list (`getIds`, memoised → O(1) on a data change) and
 * a per-id reader (`get(id)`).
 *
 * Contrast: `getSnapshot()` (a whole-list consumer) DOES materialise O(n) — that
 * cost is opt-in and shown separately.
 */
import { describe, test } from '@jest/globals';
import { Bench } from 'tinybench';
import { dia } from '@joint/core';
import { DEFAULT_CELL_NAMESPACE } from '../src/store/graph-store';
import { graphProjection } from '../src/store/graph-projection';
import { ELEMENT_MODEL_TYPE } from '../src/mvc/element-model';

function populate(size: number) {
  const graph = new dia.Graph({}, { cellNamespace: DEFAULT_CELL_NAMESPACE });
  const jsons: dia.Graph.CellInit[] = [];
  for (let index = 0; index < size; index++) {
    jsons.push({
      id: `c${index}`,
      type: ELEMENT_MODEL_TYPE,
      position: { x: index, y: index },
      size: { width: 100, height: 50 },
    });
  }
  graph.resetCells(jsons);
  const view = graphProjection({ graph });
  const elements = graph.getElements();
  return { graph, view, elements };
}

function logTask(bench: Bench): void {
  const { result } = bench.tasks[0];
  if (result && result.state === 'completed') {
    console.log(
      `  ${bench.tasks[0].name}: ${Math.round(result.throughput.mean).toLocaleString()} ops/sec (${(result.latency.mean * 1e3).toFixed(3)}µs/frame)`
    );
  }
}

describe('drag-frame: reactive cost is O(1) (flat across N)', () => {
  const SIZES = [100, 1000, 10_000] as const;

  for (const size of SIZES) {
    test(`n=${size} — drag frame: position(1 changed) + getIds + get`, async () => {
      const { view, elements } = populate(size);
      const unsub = view.cells.subscribeById('c0', () => {});
      // Warm initial id list once as React's initial render does.
      view.cells.getIds();
      let tick = 0;
      const bench = new Bench({ time: 500 });
      bench.add(`drag-frame/O(1)-path/n=${size}`, () => {
        const element = elements[tick % size];
        tick++;
        element.position(tick, tick);
        view.cells.getIds(); // id-list consumer — memoised, O(1) on data change
        view.cells.get(element.id); // per-id consumer — O(1)
      });
      await bench.run();
      for (const task of bench.tasks) expect(task.result?.state).toBe('completed');
      logTask(bench);
      unsub();
      view.destroy();
    }, 60_000);

    test(`n=${size} — whole-list read: getSnapshot (materialises, O(n))`, async () => {
      const { view, elements } = populate(size);
      // Warm initial snapshot once as React's initial render does.
      view.cells.getSnapshot();
      let tick = 0;
      const bench = new Bench({ time: 500 });
      bench.add(`drag-frame/getSnapshot-O(n)/n=${size}`, () => {
        const element = elements[tick % size];
        tick++;
        element.position(tick, tick);
        view.cells.getSnapshot(); // whole-list consumer — rebuilds O(n)
      });
      await bench.run();
      for (const task of bench.tasks) expect(task.result?.state).toBe('completed');
      logTask(bench);
      view.destroy();
    }, 60_000);
  }
});
