/**
 * The engine a router runs on:
 *
 * - `'rust'`: the engine written for JointJS in Rust (`engine/`).
 * - `'libavoid'`: libavoid, the C++ library `@joint/router-avoid` routes
 *   with, in this package's own WebAssembly build (`engine-libavoid/`).
 *
 * Both are driven through the same numbers in WebAssembly memory.
 */
export type EngineKind = 'rust' | 'libavoid';

/** The settings of an engine router, none left out. Named as the libavoid options they are, or stand in for. */
export interface EngineRouterSettings {
    shapeBufferDistance: number;
    idealNudgingDistance: number;
    segmentPenalty: number;
    nudgeOrthogonalSegmentsConnectedToShapes: boolean;
    nudgeSharedPathsWithCommonEndPoint: boolean;
    nudgeOrthogonalTouchingColinearSegments: boolean;
}

// The layout of the numbers exchanged with an engine router, see
// `engine/src/wasm.rs`.
/** A shape: id, x, y, width, height, pin count. Its pins follow. */
export const shapeLength = 6;
/** A pin: class id, x, y, directions. */
export const pinLength = 4;
/** A connector: id, source shape, source pin class, target shape, target pin class. */
export const connectorLength = 5;
/** A route starts with: connector id, validity, point count. Its points follow. */
export const routeHeaderLength = 3;

/**
 * A router of one engine, as `EngineSession` drives it. Shapes and
 * connectors are named by small non-negative integers and go in as plain
 * numbers, written to {@link EngineRouter.input}; routes come out the same
 * way. Both are views of the engine's WebAssembly memory, so nothing is
 * copied or serialized on the way.
 */
export interface EngineRouter {
    /**
     * Replaces the settings. Every connector is rerouted by the next transaction.
     *
     * @param settings - The new settings.
     * @throws If a distance or the segment penalty is negative or not finite.
     */
    setOptions(settings: EngineRouterSettings): void;
    /**
     * Makes room for the numbers of the next {@link EngineRouter.setShapes}
     * or {@link EngineRouter.setConnectors} call.
     *
     * @param length - How many numbers will be written.
     * @returns Where to write them. Only good until the next call into the router.
     */
    input(length: number): Float64Array;
    /**
     * Creates the `count` shapes written to the input, each as
     * `id, x, y, width, height, pin count` followed by its pins, each as
     * `class id, x, y, directions`.
     *
     * @param count - Number of shapes written.
     * @throws If the input holds fewer numbers than that, or one of them is not what the layout asks for.
     */
    setShapes(count: number): void;
    /**
     * Creates, or attaches to other ends, the `count` connectors written to
     * the input, each as `id, source shape, source pin class, target shape,
     * target pin class`.
     *
     * @param count - Number of connectors written.
     * @throws If the input holds fewer numbers than that, or one of them is not what the layout asks for.
     */
    setConnectors(count: number): void;
    /**
     * Moves or resizes a shape, which keeps its pins.
     *
     * @returns Whether the shape exists.
     * @throws If a number is not finite.
     */
    moveShape(id: number, x: number, y: number, width: number, height: number): boolean;
    /**
     * Removes a shape. Connectors attached to it stay, without a route.
     *
     * @returns Whether it existed.
     */
    deleteShape(id: number): boolean;
    /**
     * Removes a connector.
     *
     * @returns Whether it existed.
     */
    deleteConnector(id: number): boolean;
    /** Removes every shape and connector. */
    clear(): void;
    /**
     * Applies the changes made since the last transaction.
     *
     * @returns The routes to redraw, one after another, each as `id, valid (1 or 0), point count, x0, y0, x1, y1, ...`: those of the connectors that were set again, are attached to a shape that was, or got another route. Only good until the next call into the router.
     */
    processTransaction(): Float64Array;
    /**
     * Whether routes that are still valid are waiting to be checked for a
     * better one. An engine may leave such checks for later so that a
     * transaction stays short; the transactions that follow work them off,
     * also when nothing changed in between.
     *
     * @returns `true` while another {@link EngineRouter.processTransaction} call has routes left to improve.
     */
    hasChecksDue(): boolean;
    /** Frees the router in the engine's memory, which is not garbage collected. The router must not be used afterwards. */
    free(): void;
}
