// Moving an orthogonal route into another one without ever drawing a
// slanted segment.
//
// A route is written as its start point and, segment by segment, the one
// coordinate each segment changes: the x a horizontal segment runs to, the
// y a vertical one runs to. Any two routes can be brought to the same form
// by adding segments of no length, and the routes in between are then the
// ones whose start and coordinates are in between, each of them orthogonal.

/** A point of a route. */
export interface RoutePoint {
    x: number;
    y: number;
}

/** A route as its start and the coordinate every segment runs to. */
interface SegmentForm {
    start: RoutePoint;
    /** Whether the first segment is horizontal; the segments alternate after it. */
    startsHorizontal: boolean;
    coordinates: number[];
}

/** Coordinates closer than this are taken to be equal. */
const TOLERANCE = 1e-6;

/**
 * Drops repeated points and points in the middle of a straight stretch.
 *
 * @param points - The route.
 * @returns The corners of the route, with its two ends.
 */
export function cornersOf(points: readonly RoutePoint[]): RoutePoint[] {
    const corners: RoutePoint[] = [];
    for (const point of points) {
        const last = corners[corners.length - 1];
        if (last && Math.abs(last.x - point.x) <= TOLERANCE && Math.abs(last.y - point.y) <= TOLERANCE) continue;
        const beforeLast = corners[corners.length - 2];
        if (last && beforeLast) {
            const isStraightOn = (Math.abs(beforeLast.x - last.x) <= TOLERANCE && Math.abs(last.x - point.x) <= TOLERANCE)
                || (Math.abs(beforeLast.y - last.y) <= TOLERANCE && Math.abs(last.y - point.y) <= TOLERANCE);
            if (isStraightOn) corners.pop();
        }
        corners.push({ x: point.x, y: point.y });
    }
    return corners;
}

/**
 * Writes an orthogonal route in segment form. A segment that is not
 * orthogonal is split at a corner, so any route can be written.
 *
 * @param points - The route, with at least one point.
 * @returns The route in segment form.
 */
function toSegmentForm(points: readonly RoutePoint[]): SegmentForm {
    const corners = cornersOf(points);
    const start = corners[0] ?? { x: 0, y: 0 };
    const second = corners[1];
    const startsHorizontal = !second || Math.abs(second.y - start.y) <= TOLERANCE;
    const coordinates: number[] = [];
    let isHorizontal = startsHorizontal;
    let here = start;
    for (const corner of corners.slice(1)) {
        // A slanted stretch becomes two segments, the first along the
        // current direction.
        for (let step = 0; step < 2; step++) {
            const target = isHorizontal ? corner.x : corner.y;
            coordinates.push(target);
            here = isHorizontal ? { x: target, y: here.y } : { x: here.x, y: target };
            isHorizontal = !isHorizontal;
            if (Math.abs(here.x - corner.x) <= TOLERANCE && Math.abs(here.y - corner.y) <= TOLERANCE) break;
        }
    }
    return { start, startsHorizontal, coordinates };
}

/**
 * Gives the route a first segment of no length, so that it starts in the
 * other direction.
 *
 * @param form - The route.
 * @returns The same route, starting in the other direction.
 */
function turnedAtStart(form: SegmentForm): SegmentForm {
    const coordinate = form.startsHorizontal ? form.start.y : form.start.x;
    return { start: form.start, startsHorizontal: !form.startsHorizontal, coordinates: [coordinate, ...form.coordinates] };
}

/**
 * Adds segments of no length at the end until the route has `count`
 * segments.
 *
 * @param form - The route.
 * @param count - The number of segments it should have.
 * @returns The same route with `count` segments.
 */
function lengthened(form: SegmentForm, count: number): SegmentForm {
    const coordinates = [...form.coordinates];
    // The end coordinate on each axis is the last one written for it.
    const lastOnAxis = (isHorizontal: boolean): number => {
        for (let index = coordinates.length - 1; index >= 0; index--) {
            if ((index % 2 === 0) === (form.startsHorizontal === isHorizontal)) return coordinates[index]!;
        }
        return isHorizontal ? form.start.x : form.start.y;
    };
    while (coordinates.length < count) {
        const isHorizontal = (coordinates.length % 2 === 0) === form.startsHorizontal;
        coordinates.push(lastOnAxis(isHorizontal));
    }
    return { ...form, coordinates };
}

/**
 * Brings two routes to segment forms of the same shape: the same first
 * direction and the same number of segments.
 *
 * @param from - The route the transition starts from.
 * @param to - The route it ends in.
 * @returns The two routes in matching segment form.
 */
function matched(from: readonly RoutePoint[], to: readonly RoutePoint[]): [SegmentForm, SegmentForm] {
    let fromForm = toSegmentForm(from);
    const toForm = toSegmentForm(to);
    if (fromForm.startsHorizontal !== toForm.startsHorizontal) {
        fromForm = turnedAtStart(fromForm);
    }
    const count = Math.max(fromForm.coordinates.length, toForm.coordinates.length);
    return [lengthened(fromForm, count), lengthened(toForm, count)];
}

/**
 * The points of a route in segment form.
 *
 * @param form - The route.
 * @returns Its points, the start included.
 */
function pointsOf(form: SegmentForm): RoutePoint[] {
    const points = [form.start];
    let here = form.start;
    let isHorizontal = form.startsHorizontal;
    for (const coordinate of form.coordinates) {
        here = isHorizontal ? { x: coordinate, y: here.y } : { x: here.x, y: coordinate };
        points.push(here);
        isHorizontal = !isHorizontal;
    }
    return points;
}

/**
 * Prepares the routes in between two orthogonal routes.
 *
 * @param from - The route the transition starts from, both ends included.
 * @param to - The route it ends in, both ends included.
 * @returns The route at `progress`, from `0` (`from`) to `1` (`to`); every
 * one of them is orthogonal, and its corners are given without repeats.
 */
export function morphRoute(from: readonly RoutePoint[], to: readonly RoutePoint[]): (progress: number) => RoutePoint[] {
    const [fromForm, toForm] = matched(from, to);
    const between = (a: number, b: number, progress: number): number => a + (b - a) * progress;
    return (progress) => {
        if (progress >= 1) return cornersOf(to);
        const form: SegmentForm = {
            start: { x: between(fromForm.start.x, toForm.start.x, progress), y: between(fromForm.start.y, toForm.start.y, progress) },
            startsHorizontal: toForm.startsHorizontal,
            coordinates: fromForm.coordinates.map((coordinate, index) => between(coordinate, toForm.coordinates[index]!, progress))
        };
        return cornersOf(pointsOf(form));
    };
}

/**
 * Moves the ends of an orthogonal route to new places and bends its end
 * segments to keep every segment orthogonal: what a route does while the
 * shapes it joins are dragged and its new route is not known yet.
 *
 * @param points - The route, both ends included.
 * @param start - The new start.
 * @param end - The new end.
 * @returns The stretched route.
 */
export function stretchRoute(points: readonly RoutePoint[], start: RoutePoint, end: RoutePoint): RoutePoint[] {
    const corners = cornersOf(points);
    if (corners.length < 2) return cornersOf([start, end]);
    const form = toSegmentForm(corners);
    // Two segments at least, so that the end can move on both axes
    // independently of the start.
    let stretched = form.coordinates.length < 2 ? lengthened(form, 2) : form;
    stretched = { ...stretched, start };
    // The first segment keeps its direction: the corner after it moves with
    // the start, across that direction.
    const coordinates = [...stretched.coordinates];
    const last = coordinates.length - 1;
    const lastIsHorizontal = (last % 2 === 0) === stretched.startsHorizontal;
    coordinates[last] = lastIsHorizontal ? end.x : end.y;
    coordinates[last - 1] = lastIsHorizontal ? end.y : end.x;
    return cornersOf(pointsOf({ ...stretched, coordinates }));
}
