import type { dia } from '@joint/core';
import type { ElementJSONInit, LinkJSONInit } from '../../types/cell.types';
import { mapAttributesToElement } from './element-mapper';
import { mapAttributesToLink } from './link-mapper';

/**
 * Records built by a mapper, keyed by the cell attributes they were built
 * from. Cell attributes are immutable records — a change always produces a new
 * attributes object — so a cached record stays valid for as long as its key
 * is the cell's current attributes, and is collected with it.
 */
const mappedRecordByAttributes = new WeakMap<object, ElementJSONInit | LinkJSONInit>();

/**
 * Whether an element's attributes differ from its React record: a `portMap`
 * generates the native `ports`, which the record hides.
 * @param attributes - the element's attributes
 * @returns `true` when the attributes must be mapped
 */
function isElementMapped(attributes: dia.Element.Attributes): boolean {
  return attributes.portMap !== undefined;
}

/**
 * Whether a link's attributes differ from its React record: a `style`
 * generates `attrs`, a `labelMap` generates `labels`, and non-array `labels`
 * are dropped.
 * @param attributes - the link's attributes
 * @returns `true` when the attributes must be mapped
 */
function isLinkMapped(attributes: dia.Link.Attributes): boolean {
  const { style, labelMap, labels } = attributes;
  return (
    style !== undefined || labelMap !== undefined || (labels !== undefined && !Array.isArray(labels))
  );
}

/**
 * Convert a JointJS cell to its React record.
 *
 * The record IS the cell's attributes object whenever the two agree, so the
 * graph and React share one immutable record and nothing is copied. Cells
 * using the React-only `portMap` / `labelMap` / `style` formats are mapped,
 * once per attributes object.
 * @param cell - graph cell
 * @returns the cell's React record; the same reference until the cell changes
 */
export function toCellRecord<Element extends ElementJSONInit, Link extends LinkJSONInit>(
  cell: dia.Cell
): Element | Link {
  const { attributes } = cell;
  const isElement = cell.isElement();
  const isMapped = isElement
    ? isElementMapped(attributes as dia.Element.Attributes)
    : isLinkMapped(attributes as dia.Link.Attributes);
  if (!isMapped) return attributes as Element | Link;

  const cached = mappedRecordByAttributes.get(attributes);
  if (cached !== undefined) return cached as Element | Link;
  const record = isElement
    ? (mapAttributesToElement(attributes) as Element)
    : (mapAttributesToLink(attributes) as Link);
  mappedRecordByAttributes.set(attributes, record);
  return record;
}
