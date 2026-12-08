import type { dia } from '@joint/core';
import type { ElementJSONInit, LinkJSONInit } from '../../types/cell.types';
import type { LinkLabel } from '../../presets/link-labels';
import { isShallowEqual, isPositionEqual, isSizeEqual } from '../../utils/selector-utils';
import { mapAttributesToElement } from './element-mapper';
import { mapAttributesToLink } from './link-mapper';

/**
 * Whether two `labelMap`s hold the same labels. The mapper rebuilds `labelMap`
 * on every read, so its reference alone never matches.
 * @param a - previous `labelMap`
 * @param b - next `labelMap`
 * @returns true when both have the same ids with shallow-equal labels
 */
function isLabelMapEqual(
  a: Record<string, LinkLabel> | undefined,
  b: Record<string, LinkLabel> | undefined
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  const keysA = Object.keys(a);
  if (keysA.length !== Object.keys(b).length) return false;
  for (const key of keysA) {
    if (!isShallowEqual(a[key], b[key])) return false;
  }
  return true;
}

/* eslint-disable sonarjs/cognitive-complexity -- ref-identity fast paths are
   intentionally inlined here; splitting them would defeat the optimization. */
/**
 * Merge a newly-mapped cell record with the previous one, preserving reference
 * identity wherever possible.
 *
 * - `data` / `position` / `size` / `labelMap` sub-refs are reused when
 *   structurally equal. `position` / `size` are written only when defined, so a
 *   link record never gains keys the next mapping lacks.
 * - **Fast path:** when every top-level key also strict-equals the previous
 *   record, returns `previous` itself. The container then sees
 *   `isStrictEqual(previous, value) === true` and skips the subscriber fire
 *   altogether.
 * @param previous - previous record (may be undefined for the first write)
 * @param next - freshly mapped record from the graph
 * @returns merged record; may be `previous` itself when nothing changed
 */
export function mergeCellRecord<Element extends ElementJSONInit, Link extends LinkJSONInit>(
  previous: Element | Link | undefined,
  next: Element | Link
): Element | Link {
  if (!previous) return next;

  const previousData = previous.data as object | undefined;
  const nextData = next.data as object | undefined;
  const previousPosition = (previous as ElementJSONInit).position;
  const nextPosition = (next as ElementJSONInit).position;
  const previousSize = (previous as ElementJSONInit).size;
  const nextSize = (next as ElementJSONInit).size;

  const mergedData = isShallowEqual(previousData, nextData) ? previousData : nextData;
  const mergedPosition = isPositionEqual(previousPosition, nextPosition)
    ? previousPosition
    : nextPosition;
  const mergedSize = isSizeEqual(previousSize, nextSize) ? previousSize : nextSize;
  const previousLabelMap = (previous as LinkJSONInit).labelMap;
  const nextLabelMap = (next as LinkJSONInit).labelMap;
  const mergedLabelMap = isLabelMapEqual(previousLabelMap, nextLabelMap)
    ? previousLabelMap
    : nextLabelMap;

  if (
    mergedData === previousData &&
    mergedPosition === previousPosition &&
    mergedSize === previousSize &&
    mergedLabelMap === previousLabelMap
  ) {
    const previousKeys = Object.keys(previous);
    const nextKeys = Object.keys(next);
    if (previousKeys.length === nextKeys.length) {
      let allMatch = true;
      for (const key of nextKeys) {
        if (key === 'data' || key === 'position' || key === 'size' || key === 'labelMap') continue;
        if (previous[key] !== next[key]) {
          allMatch = false;
          break;
        }
      }
      if (allMatch) return previous;
    }
  }

  const merged: Record<string, unknown> = { ...next, data: mergedData };
  if (mergedPosition !== undefined) merged.position = mergedPosition;
  if (mergedSize !== undefined) merged.size = mergedSize;
  if (mergedLabelMap !== undefined) merged.labelMap = mergedLabelMap;
  return merged as Element | Link;
}
/* eslint-enable sonarjs/cognitive-complexity */

/**
 * Convert a JointJS cell to its CellRecord representation, routing by type.
 * @param cell - graph cell
 * @returns CellRecord suitable for the cells container
 */
export function toCellRecord<Element extends ElementJSONInit, Link extends LinkJSONInit>(
  cell: dia.Cell
): Element | Link {
  return cell.isElement()
    ? (mapAttributesToElement(cell.attributes) as Element)
    : (mapAttributesToLink(cell.attributes) as Link);
}
