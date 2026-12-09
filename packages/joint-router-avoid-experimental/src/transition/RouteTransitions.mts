import type { anchors, dia } from '@joint/core';
import type { RouteAttributes, SetRouteAttributesCallback, SetRouteAttributesCallbackParameters } from '../generated/shared/RouterService.mjs';
import { morphRoute, stretchRoute, type RoutePoint } from './morphRoute.mjs';

/** Default of {@link TransitionConfig.debounce}, in milliseconds. */
export const defaultTransitionDebounce = 100;
/** Default of {@link TransitionConfig.duration}, in milliseconds. */
const defaultTransitionDuration = 150;
/** A frame every 16 ms where the environment has no `requestAnimationFrame`. */
const FALLBACK_FRAME_MS = 16;

/**
 * The default easing: fast at first, settling softly.
 *
 * @param progress - The share of the duration that has passed, from `0` to `1`.
 * @returns The share of the way the route has moved.
 */
function easeOutCubic(progress: number): number {
    return 1 - (1 - progress) ** 3;
}

/** How links move from the route they have to the one the engine found. */
export interface TransitionConfig {
    /**
     * Milliseconds changes are collected before the routes are computed
     * once for all of them. The window starts with the first change and is
     * not extended by the next ones, so while an element is dragged its
     * links are routed every `debounce` milliseconds. Until then a link
     * keeps its route, its end segments bent to follow the moving elements.
     * Used on the main thread and in the Worker alike, in place of the
     * Worker's `debounceTime`. Defaults to `100`.
     */
    debounce?: number;
    /** Milliseconds a link takes to move to its new route. `0` puts it there at once. Defaults to `150`. */
    duration?: number;
    /**
     * Maps the share of the duration that has passed, from `0` to `1`, to
     * the share of the way the link has moved. Defaults to an ease-out
     * cubic curve.
     */
    easing?: (progress: number) => number;
}

/** A link on its way to a new route. */
interface Transition {
    link: dia.Link;
    routeAt: (progress: number) => RoutePoint[];
    startedAt: number;
    /** The route's attributes, applied as they are once the link arrives. */
    attributes: RouteAttributes;
}

/**
 * Where a link end is anchored before any offset: on the port it is
 * connected to, or else in the middle of the element. The same reference
 * `RouterService` measures the anchors it writes from.
 *
 * @param element - The element the end is connected to.
 * @param portId - The port, if any.
 * @returns The reference point.
 */
function anchorReference(element: dia.Element, portId: string | undefined): RoutePoint {
    const port = portId ? element.getPort(portId) : undefined;
    if (portId && port) {
        const position = element.getPortsPositions(port.group as string)[portId];
        if (position) {
            const { x, y } = element.position();
            return { x: x + position.x, y: y + position.y };
        }
    }
    const center = element.getBBox().center();
    return { x: center.x, y: center.y };
}

/**
 * Where a link end is drawn, for an end connected to an element with a
 * `modelCenter` anchor, which is how every routed end is anchored.
 *
 * @param link - The link.
 * @param end - Which end.
 * @param endJson - The end, if not the link's current one.
 * @returns The point, or `null` when the end is not connected to an element.
 */
function endPoint(link: dia.Link, end: 'source' | 'target', endJson: dia.Link.EndJSON = link.prop(end)): RoutePoint | null {
    const element = end === 'source' ? link.getSourceElement() : link.getTargetElement();
    if (!element) return null;
    const reference = anchorReference(element, endJson.port);
    const args = (endJson.anchor?.args ?? {}) as { dx?: unknown, dy?: unknown };
    const dx = typeof args.dx === 'number' ? args.dx : 0;
    const dy = typeof args.dy === 'number' ? args.dy : 0;
    return { x: reference.x + dx, y: reference.y + dy };
}

/**
 * The `modelCenter` anchor that puts a link end at `point`.
 *
 * @param link - The link.
 * @param end - Which end.
 * @param point - Where the end is drawn.
 * @returns The anchor.
 */
function anchorAt(link: dia.Link, end: 'source' | 'target', point: RoutePoint): anchors.AnchorJSON {
    const element = (end === 'source' ? link.getSourceElement() : link.getTargetElement()) as dia.Element;
    const reference = anchorReference(element, link.prop(end).port);
    return { name: 'modelCenter', args: { dx: point.x - reference.x, dy: point.y - reference.y }};
}

/**
 * Applies the routes `RouterService` computes as transitions: a new route
 * is reached in a series of frames, every one of them orthogonal, and a
 * link waiting for its route follows its moving elements by bending its
 * end segments instead of falling back to a `rightAngle` route.
 */
export class RouteTransitions {
    private readonly duration: number;
    private readonly easing: (progress: number) => number;
    /** The route each link is drawn with, both ends included, as far as known. */
    private readonly drawn = new Map<dia.Cell.ID, RoutePoint[]>();
    private readonly running = new Map<dia.Cell.ID, Transition>();
    private frame: ReturnType<typeof setTimeout> | number | null = null;
    private disposed = false;

    /**
     * @param config - The transition settings.
     * @param changeFlag - The `opt` flag `RouterService` recognizes its own writes by.
     * @param applyRoute - How a route is applied once a link has arrived; defaults to `link.set()`.
     */
    constructor(
        config: TransitionConfig,
        private readonly changeFlag: string,
        private readonly applyRoute?: SetRouteAttributesCallback
    ) {
        this.duration = Math.max(0, config.duration ?? defaultTransitionDuration);
        this.easing = config.easing ?? easeOutCubic;
    }

    /**
     * The `setRouteAttributes` callback that sends every route through a transition.
     *
     * @returns The callback.
     */
    get setRouteAttributes(): SetRouteAttributesCallback {
        return (params) => this.receive(params);
    }

    /** Stops every transition, leaving the links where they are, and forgets them. */
    dispose(): void {
        this.disposed = true;
        this.cancelFrame();
        this.running.clear();
        this.drawn.clear();
    }

    private receive(params: SetRouteAttributesCallbackParameters): void {
        const { link, attributes, origin, routing } = params;
        if (this.disposed) {
            this.apply(params);
            return;
        }
        if (routing && origin === 'fallback') {
            this.follow(params);
            return;
        }
        const target = this.routeOf(link, attributes);
        const from = this.currentRoute(link);
        this.running.delete(link.id);
        if (!target || !from || this.duration === 0 || origin !== 'avoid') {
            this.apply(params);
            if (target) this.drawn.set(link.id, target);
            else this.drawn.delete(link.id);
            return;
        }
        this.running.set(link.id, { link, routeAt: morphRoute(from, target), startedAt: now(), attributes });
        this.drawn.set(link.id, target);
        this.requestFrame();
    }

    /**
     * Bends the end segments of the link's route to its ends' current
     * places, while its new route is being computed.
     *
     * @param params - The interim route `RouterService` would apply.
     */
    private follow(params: SetRouteAttributesCallbackParameters): void {
        const { link } = params;
        const current = this.currentRoute(link);
        this.running.delete(link.id);
        const start = endPoint(link, 'source');
        const end = endPoint(link, 'target');
        if (!current || !start || !end) {
            this.apply(params);
            this.drawn.delete(link.id);
            return;
        }
        const route = stretchRoute(current, start, end);
        link.set('vertices', route.slice(1, -1), { [this.changeFlag]: true });
        this.drawn.set(link.id, route);
    }

    /**
     * Where the link is drawn now: in the middle of its transition, or on
     * the route it was last given.
     *
     * @param link - The link.
     * @returns The route, or `null` when it is not known.
     */
    private currentRoute(link: dia.Link): RoutePoint[] | null {
        const transition = this.running.get(link.id);
        if (transition) return transition.routeAt(this.progressOf(transition));
        return this.drawn.get(link.id) ?? null;
    }

    /**
     * The whole route the attributes describe, both ends included.
     *
     * @param link - The link.
     * @param attributes - The route's attributes.
     * @returns The route, or `null` when an end is not connected to an element.
     */
    private routeOf(link: dia.Link, attributes: RouteAttributes): RoutePoint[] | null {
        const start = endPoint(link, 'source', attributes.source);
        const end = endPoint(link, 'target', attributes.target);
        if (!start || !end) return null;
        return [start, ...attributes.vertices.map(({ x, y }) => ({ x, y })), end];
    }

    private apply(params: SetRouteAttributesCallbackParameters): void {
        if (this.applyRoute) {
            this.applyRoute(params);
        } else {
            params.link.set(params.attributes, { [this.changeFlag]: true });
        }
    }

    private progressOf(transition: Transition): number {
        return Math.min(1, (now() - transition.startedAt) / this.duration);
    }

    private requestFrame(): void {
        if (this.frame !== null) return;
        if (typeof requestAnimationFrame === 'function') {
            this.frame = requestAnimationFrame(() => this.step());
        } else {
            this.frame = setTimeout(() => this.step(), FALLBACK_FRAME_MS);
        }
    }

    private cancelFrame(): void {
        if (this.frame === null) return;
        if (typeof cancelAnimationFrame === 'function' && typeof this.frame === 'number') {
            cancelAnimationFrame(this.frame);
        } else {
            clearTimeout(this.frame);
        }
        this.frame = null;
    }

    /** Draws the next frame of every running transition. */
    private step(): void {
        this.frame = null;
        if (this.disposed) return;
        for (const [id, transition] of this.running) {
            const { link } = transition;
            const progress = this.progressOf(transition);
            if (!link.graph) {
                this.running.delete(id);
                this.drawn.delete(id);
                continue;
            }
            if (progress >= 1) {
                this.running.delete(id);
                this.apply({ link, attributes: transition.attributes, origin: 'avoid', routing: false });
                continue;
            }
            const route = transition.routeAt(this.easing(progress));
            const first = route[0]!;
            const last = route[route.length - 1]!;
            link.set({
                source: { ...link.source(), anchor: anchorAt(link, 'source', first) },
                target: { ...link.target(), anchor: anchorAt(link, 'target', last) },
                vertices: route.slice(1, -1)
            }, { [this.changeFlag]: true });
        }
        if (this.running.size > 0) this.requestFrame();
    }
}

function now(): number {
    return typeof performance === 'undefined' ? Date.now() : performance.now();
}
