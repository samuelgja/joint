/* eslint-disable no-console */
import { Bench } from 'tinybench';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { dia } from '@joint/core';
import { DEFAULT_CELL_NAMESPACE } from '../src/store/graph-store';
import { graphProjection, type ReadonlyContainer } from '../src/store/graph-projection';
import { ELEMENT_MODEL_TYPE } from '../src/mvc/element-model';
import type { CellRecord, ElementRecord } from '../src/types/cell.types';
import { saveBenchResults } from './save-baseline';

const benchDirectory = path.dirname(fileURLToPath(import.meta.url));
const baselinePath = path.join(benchDirectory, 'baseline-post-refactor.json');

interface NodeData {
  readonly label: string;
}

type NodeRecord = ElementRecord<NodeData>;

function selectItemData(item: CellRecord): NodeData {
  return (item as NodeRecord).data as NodeData;
}

function selectOptionalItemData(item: CellRecord | undefined): NodeData | undefined {
  return item ? ((item as NodeRecord).data as NodeData) : undefined;
}

function populateContainer(count: number): {
  readonly container: ReadonlyContainer<CellRecord>;
  readonly destroy: () => void;
} {
  const graph = new dia.Graph({}, { cellNamespace: DEFAULT_CELL_NAMESPACE });
  const jsons: dia.Graph.CellInit[] = [];
  for (let index = 0; index < count; index++) {
    jsons.push({
      id: `node-${index}`,
      type: ELEMENT_MODEL_TYPE,
      data: { label: `Node ${index}` },
      position: { x: index * 10, y: index * 10 },
      size: { width: 100, height: 50 },
    });
  }
  graph.resetCells(jsons);
  const view = graphProjection({ graph });
  return { container: view.cells, destroy: view.destroy };
}

function areMapsShallowEqual<K, V>(a: Map<K, V>, b: Map<K, V>): boolean {
  if (a.size !== b.size) return false;
  for (const [key, value] of a) {
    if (!b.has(key) || b.get(key) !== value) return false;
  }
  return true;
}

function logResults(bench: Bench): void {
  for (const task of bench.tasks) {
    const { result } = task;
    if (result.state === 'completed') {
      console.log(
        `  ${task.name}: ${Math.round(result.throughput.mean).toLocaleString()} ops/sec (avg ${(result.latency.mean * 1e6).toFixed(0)}ns)`
      );
    }
  }
}

describe('hooks-benchmark: projection container operations that hooks delegate to', () => {
  const sizes = [10, 100, 1000] as const;

  for (const size of sizes) {
    it(`${size} items — container key derivation (useContainerKeys hot path)`, async () => {
      const { container, destroy } = populateContainer(size);
      let previousKeys: string[] = [];

      const bench = new Bench({ time: 1000 });

      bench.add(`key derivation (${size})`, () => {
        const items = container.getSnapshot();
        const keys: string[] = [];
        for (const item of items) keys.push(String(item.id));
        if (keys.length === previousKeys.length) {
          for (const [index, key] of keys.entries()) {
            if (key !== previousKeys[index]) break;
          }
        }
        previousKeys = keys;
      });

      await bench.run();
      console.log(`\n--- ${size} items — container key derivation ---`);
      logResults(bench);
      saveBenchResults(bench, `hooks/key-derivation/n=${size}`, baselinePath);
      destroy();
      expect(bench.tasks).toHaveLength(1);
    }, 30_000);

    it(`${size} items — container items full iteration + selector (useContainerItems hot path)`, async () => {
      const { container, destroy } = populateContainer(size);
      const bench = new Bench({ time: 1000 });

      bench.add(`full iteration + selector (${size})`, () => {
        const result = new Map<string, NodeData>();
        for (const item of container.getSnapshot()) {
          result.set(String(item.id), selectItemData(item));
        }
        return result;
      });

      await bench.run();
      console.log(`\n--- ${size} items — full iteration + selector ---`);
      logResults(bench);
      saveBenchResults(bench, `hooks/full-iteration-selector/n=${size}`, baselinePath);
      destroy();
      expect(bench.tasks).toHaveLength(1);
    }, 30_000);

    it(`${size} items — single-ID get + selector (useContainerItem hot path)`, async () => {
      const { container, destroy } = populateContainer(size);
      let tick = 0;
      const bench = new Bench({ time: 1000 });

      bench.add(`single-ID get + selector (${size})`, () => {
        const index = tick % size;
        tick++;
        const item = container.get(`node-${index}`);
        return selectOptionalItemData(item);
      });

      await bench.run();
      console.log(`\n--- ${size} items — single-ID get + selector ---`);
      logResults(bench);
      saveBenchResults(bench, `hooks/single-id-get-selector/n=${size}`, baselinePath);
      destroy();
      expect(bench.tasks).toHaveLength(1);
    }, 30_000);

    it(`${size} items — shallow Map comparison (useContainerItems optimization)`, async () => {
      const { container, destroy } = populateContainer(size);
      const mapA = new Map<string, NodeData>();
      const mapB = new Map<string, NodeData>();

      for (const item of container.getSnapshot()) {
        const reference = selectItemData(item);
        mapA.set(String(item.id), reference);
        mapB.set(String(item.id), reference);
      }

      const bench = new Bench({ time: 1000 });

      bench
        .add(`shallow Map equal (${size})`, () => {
          areMapsShallowEqual(mapA, mapB);
        })
        .add(`shallow Map unequal (${size})`, () => {
          const diffMap = new Map(mapB);
          diffMap.set(`node-${size - 1}`, { label: 'Different' });
          areMapsShallowEqual(mapA, diffMap);
        });

      await bench.run();
      console.log(`\n--- ${size} items — shallow Map comparison ---`);
      logResults(bench);
      saveBenchResults(bench, `hooks/shallow-map-comparison/n=${size}`, baselinePath);
      destroy();
      expect(bench.tasks).toHaveLength(2);
    }, 30_000);
  }
});
