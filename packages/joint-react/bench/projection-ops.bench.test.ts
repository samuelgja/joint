/* eslint-disable no-console */
/**
 * Projection-ops micro-benchmark for the lazy `graphProjection` cells view.
 * Measures the cost of realistic mutation shapes through `dia.Graph`:
 * one changed cell (a drag frame), 100 scattered changed cells (multi-select
 * move / layout), and a mixed batch (50 changed + 25 added + 25 removed).
 */
import { describe, test } from '@jest/globals';
import { Bench } from 'tinybench';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { dia } from '@joint/core';
import { DEFAULT_CELL_NAMESPACE } from '../src/store/graph-store';
import { graphProjection } from '../src/store/graph-projection';
import { ELEMENT_MODEL_TYPE } from '../src/mvc/element-model';
import { saveBenchResults } from './save-baseline';

const BENCH_DIR = fileURLToPath(new URL('.', import.meta.url));
const OUTPUT = path.join(BENCH_DIR, 'baseline-post-refactor.json');

function populate(size: number) {
  const graph = new dia.Graph({}, { cellNamespace: DEFAULT_CELL_NAMESPACE });
  const jsons: dia.Graph.CellInit[] = [];
  for (let index = 0; index < size; index++) {
    jsons.push({
      id: `id-${index}`,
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

/** Scattered indices across the graph so no change set is contiguous. */
function scatter(count: number, size: number): number[] {
  const indices: number[] = [];
  for (let index = 0; index < count; index++) indices.push((index * 7919) % size);
  return indices;
}

function logResults(bench: Bench): void {
  console.log('\n--- container-ops (lazy graphProjection) ---');
  for (const task of bench.tasks) {
    const { result } = task;
    if (result && result.state === 'completed') {
      console.log(
        `  ${task.name}: ${Math.round(result.throughput.mean).toLocaleString()} ops/sec (avg ${(result.latency.mean * 1e3).toFixed(2)}µs)`
      );
    }
  }
}

const SIZES = [100, 1000, 10_000] as const;

describe('container-ops: lazy graphProjection mutation shapes', () => {
  for (const size of SIZES) {
    test(`n=${size} — 1 changed (drag frame)`, async () => {
      const { view, elements } = populate(size);
      let tick = 0;
      const bench = new Bench({ time: 500 });
      bench.add(`container/batchSet-1-changed/n=${size}`, () => {
        const element = elements[tick % size];
        tick++;
        element.position(tick, tick);
      });
      await bench.run();
      for (const task of bench.tasks) expect(task.result?.state).toBe('completed');
      logResults(bench);
      saveBenchResults(bench, `container/batchSet-1-changed/n=${size}`, OUTPUT);
      view.destroy();
    }, 60_000);

    test(`n=${size} — 100 changed (scattered)`, async () => {
      const { graph, view, elements } = populate(size);
      const indices = scatter(Math.min(100, size), size);
      let tick = 0;
      const bench = new Bench({ time: 500 });
      bench.add(`container/batchSet-100-changed/n=${size}`, () => {
        tick++;
        graph.startBatch('move');
        for (const index of indices) elements[index].position(tick, tick);
        graph.stopBatch('move');
      });
      await bench.run();
      for (const task of bench.tasks) expect(task.result?.state).toBe('completed');
      logResults(bench);
      saveBenchResults(bench, `container/batchSet-100-changed/n=${size}`, OUTPUT);
      view.destroy();
    }, 60_000);

    test(`n=${size} — mixed (50 changed + 25 added + 25 removed)`, async () => {
      const { graph, view, elements } = populate(size);
      const changedIndices = scatter(Math.min(50, size), size);
      let tick = 0;
      let addedIds: string[] = [];
      const bench = new Bench({ time: 500 });
      bench.add(`container/batchSet-mixed/n=${size}`, () => {
        tick++;
        graph.startBatch('mixed');
        for (const index of changedIndices) elements[index].position(tick, tick);
        if (addedIds.length > 0) {
          const toRemove: dia.Cell[] = [];
          for (const id of addedIds) {
            const cell = graph.getCell(id);
            if (cell) toRemove.push(cell);
          }
          graph.removeCells(toRemove);
        }
        addedIds = [];
        const toAdd: dia.Graph.CellInit[] = [];
        for (let index = 0; index < 25; index++) {
          const id = `new-${tick}-${index}`;
          addedIds.push(id);
          toAdd.push({
            id,
            type: ELEMENT_MODEL_TYPE,
            position: { x: index, y: tick },
            size: { width: 100, height: 50 },
          });
        }
        graph.addCells(toAdd);
        graph.stopBatch('mixed');
      });
      await bench.run();
      for (const task of bench.tasks) expect(task.result?.state).toBe('completed');
      logResults(bench);
      saveBenchResults(bench, `container/batchSet-mixed/n=${size}`, OUTPUT);
      view.destroy();
    }, 60_000);
  }
});
