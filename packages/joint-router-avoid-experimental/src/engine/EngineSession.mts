import type { dia } from '@joint/core';
import type { Connector, ProviderOptions, Shape } from '../generated/shared/providers/Provider.mjs';
import type { EngineRouter } from './EngineRouter.mjs';
import { connectorLength, pinLength, routeHeaderLength, shapeLength } from './EngineRouter.mjs';
import { IdPool } from './IdPool.mjs';

/** Spacing kept between routes and shapes when the caller sets none. */
export const defaultShapeBufferDistance = 10;
/** Spacing between routes that share a stretch when the caller sets none. */
const defaultIdealNudgingDistance = 5;
/** What a bend costs, in units of route length, when the caller sets none. The value libavoid uses. */
const defaultSegmentPenalty = 10;
const defaultNudgeOrthogonalSegmentsConnectedToShapes = true;
const defaultNudgeSharedPathsWithCommonEndPoint = true;
const defaultNudgeOrthogonalTouchingColinearSegments = false;

/**
 * Configuration for an engine's router, whichever engine it is. The
 * options are named after the libavoid routing parameters and options
 * `@joint/router-avoid` accepts, and mean the same.
 */
export interface EngineOptions extends ProviderOptions {
    /**
     * What a bend costs, in units of route length: a route takes a bend
     * only to save more length than this. libavoid's `segmentPenalty`
     * routing parameter. Defaults to `10`.
     */
    segmentPenalty?: number;
    /**
     * Whether the final segments of links connected to an element may be
     * nudged apart, moving the link ends off their ports along the element's
     * side. Defaults to `true`.
     */
    nudgeOrthogonalSegmentsConnectedToShapes?: boolean;
    /**
     * Whether links sharing an end are nudged apart along the path they
     * share. With `false` they leave the shared end as one line that
     * branches where their routes diverge. Defaults to `true`.
     */
    nudgeSharedPathsWithCommonEndPoint?: boolean;
    /**
     * Whether collinear link segments that only touch at their ends are
     * nudged apart. Defaults to `false`.
     */
    nudgeOrthogonalTouchingColinearSegments?: boolean;
}

/**
 * Receives the route of a connector the engine has just (re)computed.
 *
 * @param connectorId - Id of the JointJS link the connector belongs to.
 * @param points - The route, including the source and target points.
 * @param isValid - `false` if the engine found no route and fell back to a straight line between the centers of the two shapes.
 */
export type RouteCallback = (connectorId: dia.Cell.ID, points: dia.Point[], isValid: boolean) => void;

/** What the session remembers about a shape it handed to the engine. */
interface ShapeEntry {
    /** The integer the engine knows the shape by. */
    readonly engineId: number;
    /** Number of connector ends attached to the shape. */
    attachedEnds: number;
    /** Set once the shape is deleted, possibly while connectors still name it. */
    isDeleted: boolean;
}

/** What the session remembers about a connector it handed to the engine. */
interface ConnectorEntry {
    /** Id of the JointJS link, as the caller gave it. */
    readonly id: dia.Cell.ID;
    /** The integer the engine knows the connector by. */
    readonly engineId: number;
    source: ShapeEntry;
    target: ShapeEntry;
}

/** A route read from the engine's memory, waiting to be handed to the caller. */
interface DecodedRoute {
    connector: ConnectorEntry;
    points: dia.Point[];
    isValid: boolean;
}

/**
 * Milliseconds without a routing pass after which the routes the engine
 * left to improve later are caught up on (see {@link EngineSession.hasChecksDue}).
 * Long enough for the next move of a drag to come first, short enough for
 * the routes to settle as soon as the pointer rests.
 */
export const checksDelay = 50;

/**
 * One engine router and the bookkeeping that turns JointJS cell ids into
 * the integers the engine works with, and the engine's numbers back into
 * routes. Everything a provider needs, on whichever thread it runs and
 * whichever engine it runs on: `MainThreadProvider` and the Worker both
 * drive the engine through this class only.
 *
 * Shapes, pins and connectors are written straight into the engine's
 * memory and routes are read straight out of it (see
 * {@link EngineRouter.input}), so nothing is serialized on the way and a
 * whole diagram goes in with two calls.
 */
export class EngineSession {
    /** Shapes by JointJS element id. */
    private readonly shapes = new Map<string, ShapeEntry>();
    /** Connectors by JointJS link id. */
    private readonly connectors = new Map<string, ConnectorEntry>();
    /** Connectors by engine id, to name the routes the engine reports. */
    private readonly connectorsByEngineId: (ConnectorEntry | undefined)[] = [];
    private readonly shapeIds = new IdPool();
    private readonly connectorIds = new IdPool();
    private readonly router: EngineRouter;

    /**
     * Configures an empty engine router (see `createEngineRouter()`) and
     * takes it over: the session frees it, see {@link dispose}.
     *
     * @param router - The router to drive.
     * @param options - Configuration for the router.
     * @throws If a distance or the segment penalty is negative or not finite. The router is then freed.
     */
    constructor(router: EngineRouter, options: EngineOptions) {
        try {
            router.setOptions({
                shapeBufferDistance: options.shapeBufferDistance ?? defaultShapeBufferDistance,
                idealNudgingDistance: options.idealNudgingDistance ?? defaultIdealNudgingDistance,
                segmentPenalty: options.segmentPenalty ?? defaultSegmentPenalty,
                nudgeOrthogonalSegmentsConnectedToShapes: options.nudgeOrthogonalSegmentsConnectedToShapes ?? defaultNudgeOrthogonalSegmentsConnectedToShapes,
                nudgeSharedPathsWithCommonEndPoint: options.nudgeSharedPathsWithCommonEndPoint ?? defaultNudgeSharedPathsWithCommonEndPoint,
                nudgeOrthogonalTouchingColinearSegments: options.nudgeOrthogonalTouchingColinearSegments ?? defaultNudgeOrthogonalTouchingColinearSegments
            });
        } catch (error) {
            // The router lives in WebAssembly memory, which is not garbage
            // collected: one that is not kept must be freed here.
            router.free();
            throw error;
        }
        this.router = router;
    }

    /**
     * Creates the shape for a JointJS element or, if it exists, moves and
     * resizes it. An existing shape keeps the pins it was created with.
     *
     * @param shape - The shape to create or update.
     */
    setShape(shape: Shape): void {
        this.setShapes([shape]);
    }

    /**
     * Removes the shape for a JointJS element, if it exists.
     *
     * @param shapeId - Id of the shape to remove.
     */
    deleteShape(shapeId: dia.Cell.ID): void {
        const key = String(shapeId);
        const shape = this.shapes.get(key);
        if (!shape) return;
        this.shapes.delete(key);
        this.router.deleteShape(shape.engineId);
        shape.isDeleted = true;
        this.releaseShapeId(shape);
    }

    /**
     * Creates or updates the connector for a JointJS link. A connector
     * that is not attached to an existing shape and a pin on both ends
     * cannot be routed, so it is deleted instead.
     *
     * @param connector - The connector to create or update.
     */
    setConnector(connector: Connector): void {
        this.setConnectors([connector]);
    }

    /**
     * Removes the connector for a JointJS link, if it exists.
     *
     * @param connectorId - Id of the connector to remove.
     */
    deleteConnector(connectorId: dia.Cell.ID): void {
        const key = String(connectorId);
        const entry = this.connectors.get(key);
        if (!entry) return;
        this.connectors.delete(key);
        this.connectorsByEngineId[entry.engineId] = undefined;
        this.router.deleteConnector(entry.engineId);
        this.connectorIds.release(entry.engineId);
        this.detach(entry);
    }

    /**
     * Checks whether a shape with the given id currently exists.
     *
     * @param shapeId - Id of the shape to look up.
     * @returns `true` if the shape exists.
     */
    hasShape(shapeId: dia.Cell.ID): boolean {
        return this.shapes.has(String(shapeId));
    }

    /**
     * Checks whether a connector with the given id currently exists.
     *
     * @param connectorId - Id of the connector to look up.
     * @returns `true` if the connector exists.
     */
    hasConnector(connectorId: dia.Cell.ID): boolean {
        return this.connectors.has(String(connectorId));
    }

    /**
     * Replaces everything the engine knows with `shapes` and `connectors`.
     * Nothing is routed until {@link route} runs.
     *
     * @param shapes - The full set of shapes that should exist afterwards.
     * @param connectors - The full set of connectors that should exist afterwards.
     */
    replaceAll(shapes: Shape[], connectors: Connector[]): void {
        this.router.clear();
        this.shapes.clear();
        this.connectors.clear();
        this.connectorsByEngineId.length = 0;
        this.shapeIds.reset();
        this.connectorIds.reset();

        this.setShapes(shapes);
        this.setConnectors(connectors);
    }

    /**
     * Routes every change made since the last call and hands each route
     * that has to be redrawn to `onRoute`. The engine has finished, and
     * its memory has been read, by the time the first route is handed
     * over, so `onRoute` may change the session; whatever it changes is
     * routed by the next call.
     *
     * @param onRoute - Receives the routes, one connector at a time.
     */
    route(onRoute: RouteCallback): void {
        for (const route of this.readRoutes()) {
            // A route handed over earlier in this loop may have made the
            // caller delete this connector.
            if (this.connectorsByEngineId[route.connector.engineId] !== route.connector) continue;
            onRoute(route.connector.id, route.points, route.isValid);
        }
    }

    /**
     * Whether another {@link route} call would improve routes although
     * nothing changed: the engine left checking them for later.
     *
     * @returns `true` while such routes are left.
     */
    hasChecksDue(): boolean {
        return this.router.hasChecksDue();
    }

    /**
     * Frees the engine's router. WebAssembly memory is not garbage
     * collected, so a session that is dropped without this leaks it. The
     * session must not be used afterwards.
     */
    dispose(): void {
        this.router.free();
    }

    /**
     * Creates the shapes that do not exist yet, with a single call into
     * the engine, and moves the ones that do.
     *
     * @param shapes - The shapes to create or update.
     */
    private setShapes(shapes: Shape[]): void {
        const created: [shape: Shape, engineId: number][] = [];
        const moved: [shape: Shape, engineId: number][] = [];
        let inputLength = 0;
        for (const shape of shapes) {
            const key = String(shape.id);
            const existing = this.shapes.get(key);
            if (existing) {
                moved.push([shape, existing.engineId]);
                continue;
            }
            const engineId = this.shapeIds.acquire();
            this.shapes.set(key, { engineId, attachedEnds: 0, isDeleted: false });
            created.push([shape, engineId]);
            inputLength += shapeLength + pinLength * shape.pins.length;
        }

        if (created.length > 0) {
            const input = this.router.input(inputLength);
            let offset = 0;
            for (const [shape, engineId] of created) {
                const { x, y, width, height } = shape.bbox;
                input[offset++] = engineId;
                input[offset++] = x;
                input[offset++] = y;
                input[offset++] = width;
                input[offset++] = height;
                input[offset++] = shape.pins.length;
                for (const pin of shape.pins) {
                    input[offset++] = pin.id;
                    // `x` and `y` are proportional to the shape's size.
                    input[offset++] = pin.x;
                    input[offset++] = pin.y;
                    input[offset++] = pin.connectionDirection;
                }
            }
            this.router.setShapes(created.length);
        }

        // After the creation, for a shape that is listed twice.
        for (const [shape, engineId] of moved) {
            const { x, y, width, height } = shape.bbox;
            this.router.moveShape(engineId, x, y, width, height);
        }
    }

    /**
     * Creates or updates the connectors that can be routed, with a single
     * call into the engine, and deletes the ones that cannot.
     *
     * @param connectors - The connectors to create or update.
     */
    private setConnectors(connectors: Connector[]): void {
        const routable: [entry: ConnectorEntry, sourcePinId: number, targetPinId: number][] = [];
        for (const connector of connectors) {
            const { sourcePinId, targetPinId } = connector;
            const source = connector.sourceId === undefined ? undefined : this.shapes.get(String(connector.sourceId));
            const target = connector.targetId === undefined ? undefined : this.shapes.get(String(connector.targetId));
            if (!source || !target || sourcePinId === undefined || targetPinId === undefined) {
                this.deleteConnector(connector.id);
                continue;
            }
            routable.push([this.attach(connector.id, source, target), sourcePinId, targetPinId]);
        }
        if (routable.length === 0) return;

        const inputLength = connectorLength * routable.length;
        const input = this.router.input(inputLength);
        let offset = 0;
        for (const [entry, sourcePinId, targetPinId] of routable) {
            input[offset++] = entry.engineId;
            input[offset++] = entry.source.engineId;
            input[offset++] = sourcePinId;
            input[offset++] = entry.target.engineId;
            input[offset++] = targetPinId;
        }
        this.router.setConnectors(routable.length);
    }

    /**
     * Runs the engine over the pending changes and reads the routes it
     * reports out of its memory.
     *
     * @returns The routes to redraw.
     */
    private readRoutes(): DecodedRoute[] {
        const output = this.router.processTransaction();
        const outputLength = output.length;
        const routes: DecodedRoute[] = [];
        let offset = 0;
        while (offset < outputLength) {
            const connector = this.connectorsByEngineId[output[offset]!];
            const isValid = output[offset + 1] === 1;
            const pointCount = output[offset + 2]!;
            const points: dia.Point[] = [];
            for (let index = 0; index < pointCount; index++) {
                const pointOffset = offset + routeHeaderLength + 2 * index;
                points.push({ x: output[pointOffset]!, y: output[pointOffset + 1]! });
            }
            offset += routeHeaderLength + 2 * pointCount;
            if (connector) routes.push({ connector, points, isValid });
        }
        return routes;
    }

    /**
     * Notes that the connector `id` runs between `source` and `target`,
     * creating its entry if it has none.
     *
     * @param id - Id of the JointJS link.
     * @param source - The shape the connector starts at.
     * @param target - The shape the connector ends at.
     * @returns The connector's entry.
     */
    private attach(id: dia.Cell.ID, source: ShapeEntry, target: ShapeEntry): ConnectorEntry {
        const key = String(id);
        let entry = this.connectors.get(key);
        if (entry) {
            this.detach(entry);
            entry.source = source;
            entry.target = target;
        } else {
            entry = { id, engineId: this.connectorIds.acquire(), source, target };
            this.connectors.set(key, entry);
            this.connectorsByEngineId[entry.engineId] = entry;
        }
        source.attachedEnds++;
        target.attachedEnds++;
        return entry;
    }

    /**
     * Notes that `connector` no longer uses its two shapes.
     *
     * @param connector - The connector being deleted or attached elsewhere.
     */
    private detach(connector: ConnectorEntry): void {
        connector.source.attachedEnds--;
        connector.target.attachedEnds--;
        this.releaseShapeId(connector.source);
        this.releaseShapeId(connector.target);
    }

    /**
     * Returns the engine id of a deleted shape to the pool once no
     * connector names it any more. Handing it out earlier would silently
     * attach those connectors to whichever shape got the id next.
     *
     * @param shape - The shape whose id may be free.
     */
    private releaseShapeId(shape: ShapeEntry): void {
        if (!shape.isDeleted || shape.attachedEnds > 0) return;
        // A connector with both ends on the shape gets here twice.
        shape.isDeleted = false;
        this.shapeIds.release(shape.engineId);
    }
}
