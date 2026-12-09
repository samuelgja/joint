import type { dia } from '@joint/core';
import { RouterService } from './generated/shared/RouterService.mjs';
import type { UnroutableLinkCallback, TrackElementCallback, TrackLinkCallback, SetRouteAttributesCallback, RouterServiceOptions } from './generated/shared/RouterService.mjs';
import { MainThreadProvider, type MainThreadProviderOptions } from './providers/MainThreadProvider.mjs';
import { WorkerProvider } from './generated/shared/providers/WorkerProvider.mjs';
import type { EngineKind } from './engine/EngineRouter.mjs';
import { defaultShapeBufferDistance } from './engine/EngineSession.mjs';
import { loadEngine } from './engine/loadEngine.mjs';
import { RouteTransitions, defaultTransitionDebounce, type TransitionConfig } from './transition/RouteTransitions.mjs';

const defaultUpdateDebounceTime = 100;
/** The `changeFlag` `RouterService` uses when none is given. */
const defaultChangeFlag = 'avoidRouter';

/**
 * Loads the WASM module of the default routing engine, the Rust one, on
 * the main thread. Safe to call multiple times - subsequent calls return
 * the same in-flight/resolved promise. {@link initAvoidRouter} loads the
 * engine it is asked for on its own, so this is only needed to have the
 * default engine loaded ahead of time.
 *
 * @param filePath - Path to the engine's WASM binary. Defaults to the binary that ships with the library.
 * @returns A promise that resolves once the module has loaded.
 */
export function loadAvoidRouter(filePath?: string): Promise<void> {
    return loadEngine(filePath);
}

/** Options for the Worker-based provider, passed as `worker` to {@link initAvoidRouter}. */
export interface WorkerOptions {
    /**
     * Milliseconds the Worker waits after the last received graph change
     * before applying the queued changes to the engine and recomputing
     * routes. Changes arriving within this window are batched into a single
     * routing pass. Set to `0` to apply every change immediately. Defaults
     * to `100`.
     */
    debounceTime?: number;
    /**
     * Overrides how the routing Worker is created. Required with bundlers
     * that do not transform `new Worker(new URL(...))` spawns inside
     * dependencies (e.g. the Angular CLI esbuild builder).
     *
     * Add a worker-entry file to your application's sources whose only
     * content is a side-effect import of the routing Worker's runtime:
     *
     * ```ts
     * // src/my-avoid.worker.ts
     * import '@joint/router-avoid-experimental/worker';
     * ```
     *
     * Then spawn that file - the `new Worker(new URL(...))` call now sits
     * in your own sources, where the bundler's Worker handling applies:
     *
     * ```ts
     * // src/diagram.ts
     * initAvoidRouter(graph, {
     *     worker: {
     *         createWorker: () => new Worker(new URL('./my-avoid.worker', import.meta.url), { type: 'module' })
     *     }
     * });
     * ```
     */
    createWorker?: () => Worker;
}

/** Options used to configure {@link initAvoidRouter}. */
export interface InitAvoidOptions {
    /** Determines which links to track for routing. Defaults to tracking every link. */
    trackLink?: TrackLinkCallback;
    /** Determines which elements to track for routing. Defaults to tracking every element as obstacle. */
    trackElement?: TrackElementCallback;
    /** Gives the consumer first refusal on links the engine cannot route. Defaults to always falling back to the built-in `rightAngle` route. */
    interceptUnroutableLink?: UnroutableLinkCallback;
    /** Overrides how computed route attributes are applied to a link. Defaults to calling `link.set()` directly. */
    setRouteAttributes?: SetRouteAttributesCallback;
    /** Name of the `opt` flag set on `link.set()` calls made by this instance, so its own changes can be told apart from the consumer's. Defaults to `'avoidRouter'`. */
    changeFlag?: string;
    /** Spacing distance added to the sides of each shape when determining obstacle sizes for routing, and used as the {@link RouterService}'s fallback-route margin. Defaults to `10`. */
    shapeBufferDistance?: number;
    /** Spacing distance used for nudging apart overlapping corners and line segments of connectors. Defaults to `5`. */
    idealNudgingDistance?: number;
    /**
     * What a bend costs, in units of route length: a link takes a bend only
     * to save more length than this, so a higher value gives straighter,
     * longer routes. Applies to the whole graph. libavoid's `segmentPenalty`
     * routing parameter. Defaults to `10`.
     */
    segmentPenalty?: number;
    /**
     * Whether the final segments of links connected to an element may be
     * nudged apart, moving the link ends off their ports along the element's
     * side. Set to `false` to keep every link end on its port. Applies to the
     * whole graph. Stands in for libavoid's
     * `nudgeOrthogonalSegmentsConnectedToShapes` routing option. Defaults to
     * `true`.
     */
    nudgeOrthogonalSegmentsConnectedToShapes?: boolean;
    /**
     * Whether links sharing an end are nudged apart along the path they
     * share. Set to `false` to have them leave the shared end as one line
     * that branches where their routes diverge. Applies to the whole graph.
     * Stands in for libavoid's `nudgeSharedPathsWithCommonEndPoint` routing
     * option. Defaults to `true`.
     */
    nudgeSharedPathsWithCommonEndPoint?: boolean;
    /**
     * Whether collinear link segments that only touch at their ends are
     * nudged apart. Applies to the whole graph. Stands in for libavoid's
     * `nudgeOrthogonalTouchingColinearSegments` routing option. Defaults to
     * `false`.
     */
    nudgeOrthogonalTouchingColinearSegments?: boolean;
    /** Runs the engine inside a Worker thread instead of the main thread. Pass `true` for the defaults, or a {@link WorkerOptions} object to configure the Worker. Defaults to `false`. */
    worker?: boolean | WorkerOptions;
    /**
     * The engine that computes the routes: `'rust'`, the engine written for
     * JointJS, or `'libavoid'`, the C++ library `@joint/router-avoid` routes
     * with, in this package's own WebAssembly build. Both take every option
     * above. The libavoid engine is only loaded when it is asked for, and
     * its binary is a file of its own (see {@link libavoidFilePath}).
     * Defaults to `'rust'`.
     */
    engine?: EngineKind;
    /**
     * Path to the WASM binary of the engine. The Rust engine defaults to
     * `engine.wasm` next to the library's ES modules, and falls back on a
     * copy embedded in the library when that file cannot be fetched. The
     * libavoid engine is never embedded: it defaults to
     * `libavoid-engine.wasm` next to the library's ES modules
     * (`@joint/router-avoid-experimental/libavoid-engine.wasm`), which the
     * UMD bundle cannot locate, so set the path there. Named after the
     * option of `@joint/router-avoid`, so that the two packages can be
     * swapped without touching the call.
     */
    libavoidFilePath?: string;
    /**
     * Moves links to their new routes in a short animation instead of at
     * once, and routes the changes of a drag every `debounce` milliseconds
     * rather than on every move. Works the same with every engine, on the
     * main thread and in the Worker. Leave out to apply every route as soon
     * as it is known.
     */
    transitionConfig?: TransitionConfig;
}

/**
 * A {@link RouterService} whose routes are applied through
 * {@link RouteTransitions}, which it disposes of with itself.
 */
class TransitionRouterService extends RouterService {
    constructor(graph: dia.Graph, provider: MainThreadProvider | WorkerProvider, options: RouterServiceOptions, private readonly transitions: RouteTransitions) {
        super(graph, provider, options);
    }

    override destroy(): void {
        this.transitions.dispose();
        super.destroy();
    }
}

/**
 * Loads the routing engine (if needed) and creates a {@link RouterService}
 * for `graph`, using either a main-thread or Worker-based {@link Provider}
 * depending on `options.worker`. The returned `RouterService` is not
 * started - call its `start()` to begin keeping `graph`'s links
 * continuously routed, or use `routeAll()`/`routeSubgraph()` (or, with the
 * main-thread provider, `routeAllSync()`/`routeSubgraphSync()`) for a
 * one-shot routing pass instead.
 *
 * @param graph - The graph to route.
 * @param options - Configuration for the engine and the resulting {@link RouterService}.
 * @returns A promise resolving to the `RouterService` instance for `graph`.
 */
export async function initAvoidRouter(graph: dia.Graph, options: InitAvoidOptions = {}): Promise<RouterService> {
    const shapeBufferDistance = options.shapeBufferDistance ?? defaultShapeBufferDistance;
    // The engine fills in the defaults of whatever is left out.
    const engineOptions: MainThreadProviderOptions = {
        shapeBufferDistance,
        idealNudgingDistance: options.idealNudgingDistance,
        segmentPenalty: options.segmentPenalty,
        nudgeOrthogonalSegmentsConnectedToShapes: options.nudgeOrthogonalSegmentsConnectedToShapes,
        nudgeSharedPathsWithCommonEndPoint: options.nudgeSharedPathsWithCommonEndPoint,
        nudgeOrthogonalTouchingColinearSegments: options.nudgeOrthogonalTouchingColinearSegments,
        engine: options.engine,
        libavoidFilePath: options.libavoidFilePath
    };
    const { transitionConfig } = options;
    const transitionWindow = transitionConfig ? Math.max(0, transitionConfig.debounce ?? defaultTransitionDebounce) : undefined;

    let provider: MainThreadProvider | WorkerProvider;
    if (options.worker) {
        // The Worker loads its own copy of the engine inside the Worker
        // thread; loading it on the main thread too would only waste
        // memory and startup time.
        const workerOptions = typeof options.worker === 'object' ? options.worker : {};
        const workerProvider = new WorkerProvider();
        // Forwarded to the Worker with the engine's options; the shared
        // `WorkerProvider` does not know it, but passes it on as is.
        const workerEngineOptions = { ...engineOptions, isUpdateWindowFixed: transitionWindow !== undefined };
        await workerProvider.init({
            ...workerEngineOptions,
            updateDebounceTime: transitionWindow ?? workerOptions.debounceTime ?? defaultUpdateDebounceTime,
            createWorker: workerOptions.createWorker
        });
        provider = workerProvider;
    } else {
        const mainThreadProvider = new MainThreadProvider();
        await mainThreadProvider.init({ ...engineOptions, updateWindow: transitionWindow });
        provider = mainThreadProvider;
    }

    const routerServiceOptions: RouterServiceOptions = {
        shapeBufferDistance,
        trackLink: options.trackLink,
        trackElement: options.trackElement,
        interceptUnroutableLink: options.interceptUnroutableLink,
        setRouteAttributes: options.setRouteAttributes,
        changeFlag: options.changeFlag,
    };

    if (!transitionConfig) {
        return new RouterService(graph, provider, routerServiceOptions);
    }
    const transitions = new RouteTransitions(transitionConfig, options.changeFlag ?? defaultChangeFlag, options.setRouteAttributes);
    return new TransitionRouterService(graph, provider, { ...routerServiceOptions, setRouteAttributes: transitions.setRouteAttributes }, transitions);
}
