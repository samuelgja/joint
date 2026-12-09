import type { dia } from '@joint/core';

// Route quality, read from what the paper drew, and the statistics of the
// drag test. Nothing here knows which engine produced the routes.

export interface RouteQuality {
    /** Corners across every route. */
    bends: number;
    /** Sum of every route's length, in paper units. */
    length: number;
    /** Places where one link crosses another. `null` when there are too many segments to count cheaply. */
    crossings: number | null;
    /** Links with a segment that cuts across a node. */
    linksThroughShapes: number;
}

interface Point { x: number; y: number }
interface Segment { a: Point; b: Point; link: number }

const EPSILON = 0.01;
// A route may touch the edge of a node (its own port sits there); only a
// segment that enters the node this deep counts as cutting across it.
const SHAPE_INSET = 3;
// Counting crossings compares every pair of segments.
const MAX_SEGMENTS_FOR_CROSSINGS = 6000;

function samePoint(a: Point, b: Point): boolean {
    return Math.abs(a.x - b.x) < EPSILON && Math.abs(a.y - b.y) < EPSILON;
}

function isCollinear(a: Point, b: Point, c: Point): boolean {
    return Math.abs((b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x)) < EPSILON;
}

/** Drops repeated points and the points that lie on a straight stretch, leaving one point per corner. */
function simplify(points: Point[]): Point[] {
    const distinct: Point[] = [];
    points.forEach((point) => {
        if (distinct.length === 0 || !samePoint(distinct[distinct.length - 1], point)) distinct.push(point);
    });
    const corners: Point[] = [];
    distinct.forEach((point, index) => {
        const isEnd = index === 0 || index === distinct.length - 1;
        if (isEnd || !isCollinear(distinct[index - 1], point, distinct[index + 1])) corners.push(point);
    });
    return corners;
}

function orientation(a: Point, b: Point, c: Point): number {
    const cross = (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);
    if (Math.abs(cross) < EPSILON) return 0;
    return cross > 0 ? 1 : -1;
}

/** Whether two segments cross at a single interior point (touching ends and overlaps do not count). */
function segmentsCross(first: Segment, second: Segment): boolean {
    const o1 = orientation(first.a, first.b, second.a);
    const o2 = orientation(first.a, first.b, second.b);
    const o3 = orientation(second.a, second.b, first.a);
    const o4 = orientation(second.a, second.b, first.b);
    return o1 !== 0 && o2 !== 0 && o3 !== 0 && o4 !== 0 && o1 !== o2 && o3 !== o4;
}

interface Box { left: number; top: number; right: number; bottom: number }

/** Whether a segment passes through the inside of a box (Liang-Barsky clipping). */
function segmentEntersBox(segment: Segment, box: Box): boolean {
    const dx = segment.b.x - segment.a.x;
    const dy = segment.b.y - segment.a.y;
    let enter = 0;
    let exit = 1;
    const edges: Array<[number, number]> = [
        [-dx, segment.a.x - box.left],
        [dx, box.right - segment.a.x],
        [-dy, segment.a.y - box.top],
        [dy, box.bottom - segment.a.y]
    ];
    for (const [direction, distance] of edges) {
        if (Math.abs(direction) < EPSILON) {
            if (distance <= 0) return false;
            continue;
        }
        const ratio = distance / direction;
        if (direction < 0) enter = Math.max(enter, ratio);
        else exit = Math.min(exit, ratio);
        if (enter >= exit) return false;
    }
    return true;
}

/**
 * Measures the routes the paper currently shows.
 *
 * @param paper - The paper, with every link view rendered.
 * @param graph - The graph the paper shows.
 * @returns Bends, length, crossings and the number of links that cut across a node.
 */
export function measureRouteQuality(paper: dia.Paper, graph: dia.Graph): RouteQuality {
    const segments: Segment[] = [];
    let bends = 0;
    let length = 0;

    graph.getLinks().forEach((link, linkIndex) => {
        const view = paper.findViewByModel(link) as dia.LinkView | undefined;
        if (!view || !view.sourcePoint || !view.targetPoint) return;
        const corners = simplify([view.sourcePoint, ...view.route, view.targetPoint]);
        bends += Math.max(0, corners.length - 2);
        for (let index = 1; index < corners.length; index++) {
            const a = corners[index - 1];
            const b = corners[index];
            length += Math.hypot(b.x - a.x, b.y - a.y);
            segments.push({ a, b, link: linkIndex });
        }
    });

    const boxes: Box[] = graph.getElements().map((element) => {
        const { x, y, width, height } = element.getBBox();
        return {
            left: x + SHAPE_INSET,
            top: y + SHAPE_INSET,
            right: x + width - SHAPE_INSET,
            bottom: y + height - SHAPE_INSET
        };
    });
    const offending = new Set<number>();
    segments.forEach((segment) => {
        if (offending.has(segment.link)) return;
        if (boxes.some((box) => segmentEntersBox(segment, box))) offending.add(segment.link);
    });

    let crossings: number | null = null;
    if (segments.length <= MAX_SEGMENTS_FOR_CROSSINGS) {
        crossings = 0;
        for (let first = 0; first < segments.length; first++) {
            for (let second = first + 1; second < segments.length; second++) {
                if (segments[first].link === segments[second].link) continue;
                if (segmentsCross(segments[first], segments[second])) crossings++;
            }
        }
    }

    return { bends, length, crossings, linksThroughShapes: offending.size };
}

/**
 * The value below which the given share of the samples falls (nearest rank).
 *
 * @param samples - The measurements.
 * @param share - Between 0 and 1: 0.5 is the median.
 * @returns The percentile, or `NaN` without samples.
 */
export function percentile(samples: number[], share: number): number {
    if (samples.length === 0) return Number.NaN;
    const sorted = samples.slice().sort((a, b) => a - b);
    const rank = Math.max(1, Math.ceil(share * sorted.length));
    return sorted[rank - 1];
}

/**
 * The arithmetic mean.
 *
 * @param samples - The measurements.
 * @returns The mean, or `NaN` without samples.
 */
export function mean(samples: number[]): number {
    if (samples.length === 0) return Number.NaN;
    return samples.reduce((sum, value) => sum + value, 0) / samples.length;
}
