import { dia, routers } from '@joint/core';
import { createRandom, generateGraph, type GraphSpec } from './graph';
import { mean, measureRouteQuality, percentile, type RouteQuality } from './metrics';
import { cellNamespace, inputPortId, outputPortId, portItems, type PortCounts } from './shapes';

// One measured run: a paper, a graph, one routing engine, and the timings
// taken while the engine loads, routes, and reroutes during a drag.
//
// Every figure comes from `performance.now()` around the real work. What
// each one covers is written next to where it is taken.

export type EngineId = 'jointjs' | 'libavoid' | 'libavoidZeroCopy' | 'rust';
export type BuiltinRouter = 'manhattan' | 'rightAngle';

export type KnobName =
    | 'worker'
    | 'shapeBufferDistance'
    | 'idealNudgingDistance'
    | 'segmentPenalty'
    | 'nudgeOrthogonalSegmentsConnectedToShapes'
    | 'nudgeSharedPathsWithCommonEndPoint'
    | 'nudgeOrthogonalTouchingColinearSegments'
    | 'builtinRouter'
    | 'transition';

export interface EngineInfo {
    id: EngineId;
    name: string;
    /** Which options the engine really takes; the page disables the others. */
    knobs: ReadonlySet<KnobName>;
    /** Whether libavoid computes the routes, in either of its builds. Its cost on some diagrams is its own, see `LIBAVOID_NODE_LIMIT` in `index.ts`. */
    isLibavoid: boolean;
}

const AVOID_KNOBS: KnobName[] = ['worker', 'shapeBufferDistance', 'idealNudgingDistance'];
const EXPERIMENTAL_KNOBS: KnobName[] = [
    ...AVOID_KNOBS,
    'segmentPenalty',
    'nudgeOrthogonalSegmentsConnectedToShapes',
    'nudgeSharedPathsWithCommonEndPoint',
    'nudgeOrthogonalTouchingColinearSegments',
    'transition'
];

export const ENGINES: Record<EngineId, EngineInfo> = {
    jointjs: {
        id: 'jointjs',
        name: 'JointJS built-in',
        knobs: new Set<KnobName>(['shapeBufferDistance', 'builtinRouter']),
        isLibavoid: false
    },
    libavoid: {
        id: 'libavoid',
        name: 'libavoid',
        knobs: new Set(AVOID_KNOBS),
        isLibavoid: true
    },
    // The same C++ library as above, built by `@joint/router-avoid-experimental`
    // behind the number buffers of its Rust engine instead of embind objects.
    libavoidZeroCopy: {
        id: 'libavoidZeroCopy',
        name: 'libavoid zero-copy',
        knobs: new Set(EXPERIMENTAL_KNOBS),
        isLibavoid: true
    },
    rust: {
        id: 'rust',
        name: 'Rust experimental',
        knobs: new Set(EXPERIMENTAL_KNOBS),
        isLibavoid: false
    }
};

export const ENGINE_ORDER: EngineId[] = ['jointjs', 'libavoid', 'libavoidZeroCopy', 'rust'];

export interface RoutingKnobs {
    shapeBufferDistance: number;
    idealNudgingDistance: number;
    segmentPenalty: number;
    nudgeOrthogonalSegmentsConnectedToShapes: boolean;
    nudgeSharedPathsWithCommonEndPoint: boolean;
    nudgeOrthogonalTouchingColinearSegments: boolean;
    builtinRouter: BuiltinRouter;
}

export type TransitionEasing = 'linear' | 'easeOut' | 'easeInOut';

/** `transitionConfig` of `@joint/router-avoid-experimental`, with the easing by name. */
export interface TransitionKnobs {
    debounce: number;
    duration: number;
    easing: TransitionEasing;
}

const EASINGS: Record<TransitionEasing, (progress: number) => number> = {
    linear: (progress) => progress,
    easeOut: (progress) => 1 - (1 - progress) ** 3,
    easeInOut: (progress) => (progress < 0.5 ? 4 * progress ** 3 : 1 - (-2 * progress + 2) ** 3 / 2)
};

export interface RunConfig {
    engine: EngineId;
    worker: boolean;
    /** Milliseconds the routing Worker waits to batch changes. */
    debounceTime: number;
    knobs: RoutingKnobs;
    /** Animated routes, or `null` to apply every route at once. */
    transition: TransitionKnobs | null;
    /** The ports links attach to, or `null` for links that attach to the node itself. */
    ports: PortCounts | null;
    graph: GraphSpec;
}

export interface StartupResult {
    nodes: number;
    links: number;
    /** Importing the package, fetching and compiling its engine, starting its Worker. `null` for the built-in routers, which have nothing to load. */
    loadMs: number | null;
    /** Whether this was the first time the page loaded this engine on this thread. Later loads reuse what the browser cached. */
    loadIsFirst: boolean;
    /** What the first load of this engine on this thread took in this page: the figure engines are compared by. */
    firstLoadMs: number | null;
    /** From asking for routes until every link has one. */
    firstRouteMs: number;
    /** The part of the first route during which the page could not respond. */
    firstBlockMs: number;
    /** Building the SVG of every node and link. */
    renderMs: number;
    /** From asking for routes until the frame that shows them. */
    drawnMs: number;
    /** Links left on the fallback route because the engine gave none. `null` for the built-in routers. */
    fallbackLinks: number | null;
    quality: RouteQuality;
}

export interface DragResult {
    moves: number;
    plannedMoves: number;
    /** Set when the test hit its time budget before finishing. */
    stoppedEarly: boolean;
    /** Per move: from moving the node until the new routes are on the links. */
    routeMedianMs: number;
    routeP95Ms: number;
    /** Per move: the above plus redrawing the links. */
    frameMedianMs: number;
    frameP95Ms: number;
    /** Per move: time the page could not respond. */
    blockMedianMs: number;
    /** Links given a new route per move, on average. */
    reroutedMean: number;
    /** Route quality once every node is back where it started. */
    quality: RouteQuality;
}

export const DRAG_TEST = {
    nodes: 6,
    stepsOut: 8,
    stepSize: 12,
    /** The test ends once it has run this long. */
    budgetMs: 10_000,
    /** A step this slow holds the page noticeably; a few of them say all there is to say. */
    slowStepMs: 750,
    maxSlowSteps: 3
} as const;

const IDLE_TIMEOUT_MS = 60_000;
const FRAME_TIMEOUT_MS = 250;
const YIELD_EVERY_MS = 24;
const MIN_SCALE = 0.05;
const MAX_SCALE = 4;
const DIRECTIONS: ReadonlyArray<readonly [number, number]> = [
    [1, 0], [1, 1], [0, 1], [-1, 1], [-1, 0], [-1, -1], [0, -1], [1, -1]
];

/** The part of a `RouterService` this page uses; both avoid packages provide it. */
interface RoutingService {
    readonly isSynchronous: boolean;
    start(): void;
    destroy(): void;
    on(eventName: string, callback: (...args: never[]) => void): unknown;
}

type InitAvoidRouter = (graph: dia.Graph, options: Record<string, unknown>) => Promise<RoutingService>;

type BuiltinRouterFunction = (vertices: dia.Point[], args: Record<string, unknown>, linkView: dia.LinkView) => dia.Point[];

/** What the first load of each engine took, per thread, to tell a first load from a cached one. */
const firstLoads = new Map<string, number>();

/** Resolves once the browser has shown a frame (or straight away in a hidden tab, where frames do not run). */
export function nextFrame(): Promise<void> {
    return new Promise((resolve) => {
        if (document.hidden) {
            setTimeout(resolve, 0);
            return;
        }
        const timeout = setTimeout(resolve, FRAME_TIMEOUT_MS);
        requestAnimationFrame(() => {
            setTimeout(() => {
                clearTimeout(timeout);
                resolve();
            }, 0);
        });
    });
}

async function loadAvoidPackage(engine: EngineId): Promise<InitAvoidRouter> {
    if (engine === 'libavoid') {
        const { initAvoidRouter } = await import('@joint/router-avoid');
        return initAvoidRouter as unknown as InitAvoidRouter;
    }
    const { initAvoidRouter } = await import('@joint/router-avoid-experimental');
    return initAvoidRouter as unknown as InitAvoidRouter;
}

function avoidOptions(config: RunConfig): Record<string, unknown> {
    const { knobs } = config;
    const options: Record<string, unknown> = {
        shapeBufferDistance: knobs.shapeBufferDistance,
        idealNudgingDistance: knobs.idealNudgingDistance,
        worker: config.worker ? { debounceTime: config.debounceTime } : false
    };
    if (config.engine === 'libavoid') return options;
    return {
        ...options,
        // `@joint/router-avoid-experimental` routes with its Rust engine unless told otherwise.
        engine: config.engine === 'libavoidZeroCopy' ? 'libavoid' : 'rust',
        segmentPenalty: knobs.segmentPenalty,
        nudgeOrthogonalSegmentsConnectedToShapes: knobs.nudgeOrthogonalSegmentsConnectedToShapes,
        nudgeSharedPathsWithCommonEndPoint: knobs.nudgeSharedPathsWithCommonEndPoint,
        nudgeOrthogonalTouchingColinearSegments: knobs.nudgeOrthogonalTouchingColinearSegments,
        transitionConfig: config.transition
            ? { debounce: config.transition.debounce, duration: config.transition.duration, easing: EASINGS[config.transition.easing] }
            : undefined
    };
}

function builtinRouterArguments(knobs: RoutingKnobs, hasSidePortsOnly: boolean): Record<string, unknown> {
    if (knobs.builtinRouter === 'rightAngle') {
        return { margin: Math.max(knobs.shapeBufferDistance, 1) };
    }
    const base = { step: 10, padding: knobs.shapeBufferDistance };
    if (!hasSidePortsOnly) return base;
    // Leave through the output port and arrive at the input port, as the avoid engines do.
    return { ...base, startDirections: ['right'], endDirections: ['left'] };
}

export class Session {

    readonly graph: dia.Graph;
    readonly paper: dia.Paper;
    startup!: StartupResult;

    private service: RoutingService | null = null;
    private disposed = false;
    /** Time spent inside the built-in router, and how often it ran. */
    private readonly routerProbe = { ms: 0, calls: 0 };
    /** `link:routed` events since the counter was last reset. */
    private routedEvents = 0;
    /** Where the route each link currently has came from. */
    private readonly routeOrigins = new Map<dia.Cell.ID, string>();
    private idleWaiters: Array<() => void> = [];
    /** Called after routes changed outside a measurement (a node dragged by hand). */
    onRoutesChanged: (() => void) | null = null;
    private measuring = false;

    /**
     * Creates the paper for a run. Nothing is loaded or routed until {@link run}.
     *
     * @param config - What to run.
     * @param host - The element the paper is added to.
     */
    constructor(readonly config: RunConfig, host: HTMLElement) {
        const { knobs } = config;
        this.graph = new dia.Graph({}, { cellNamespace });

        const paperOptions: dia.Paper.Options = {
            model: this.graph,
            cellViewNamespace: cellNamespace,
            width: '100%',
            height: '100%',
            gridSize: 10,
            async: true,
            frozen: true,
            linkPinning: false,
            interactive: { linkMove: false, labelMove: false },
            defaultConnector: {
                name: 'straight',
                args: { cornerType: 'cubic', cornerRadius: 6 }
            }
        };
        if (config.engine === 'jointjs') {
            const route = routers[knobs.builtinRouter] as unknown as BuiltinRouterFunction;
            const routerArguments = builtinRouterArguments(knobs, config.ports !== null && config.ports.top + config.ports.bottom === 0);
            // The built-in routers run while a link view updates. Wrapping
            // the router is the only place their time can be told apart
            // from rendering.
            paperOptions.defaultRouter = (vertices: dia.Point[], _args: unknown, linkView: dia.LinkView) => {
                const startedAt = performance.now();
                try {
                    return route(vertices, routerArguments, linkView);
                } finally {
                    this.routerProbe.ms += performance.now() - startedAt;
                    this.routerProbe.calls++;
                }
            };
        }
        this.paper = new dia.Paper(paperOptions);
        host.appendChild(this.paper.el);
        this.enableZoomAndPan();
    }

    /** Whether {@link dispose} has been called, which also ends a run in progress. */
    get isDisposed(): boolean {
        return this.disposed;
    }

    /**
     * Builds the diagram, loads the engine, routes every link and draws the
     * result, filling in {@link startup}. Ends early, without measurements,
     * if the session is disposed on the way.
     *
     * @param onStatus - Told what the run is doing, before each step that may block.
     */
    async run(onStatus: (text: string) => void): Promise<void> {
        const { config, graph, paper } = this;
        const generated = generateGraph(config.graph);
        const { ports } = config;
        // A side without ports leaves that end of the links on the node itself.
        const inputCount = ports ? ports.left + ports.top : 0;
        const outputCount = ports ? ports.right + ports.bottom : 0;
        // The links of a node take its ports in turn, from the top.
        const linksAt = new Map<string, number>();
        const nextPort = (key: string, count: number) => {
            const taken = linksAt.get(key) ?? 0;
            linksAt.set(key, taken + 1);
            return taken % count;
        };
        graph.resetCells([
            ...generated.nodes.map((node, index) => ({
                id: node.id,
                type: 'demo.Node',
                position: { x: node.x, y: node.y },
                attrs: { label: { text: String(index) }},
                ports: { items: ports ? portItems(ports) : [] }
            })),
            ...generated.links.map((link) => ({
                id: link.id,
                type: 'demo.Link',
                source: outputCount > 0
                    ? { id: link.source, port: outputPortId(nextPort(`out ${link.source}`, outputCount)) }
                    : { id: link.source },
                target: inputCount > 0
                    ? { id: link.target, port: inputPortId(nextPort(`in ${link.target}`, inputCount)) }
                    : { id: link.target }
            }))
        ]);
        paper.transformToFitContent({
            useModelGeometry: true,
            padding: 32,
            minScale: MIN_SCALE,
            maxScale: 1,
            horizontalAlign: 'middle',
            verticalAlign: 'middle'
        });

        let loadMs: number | null = null;
        let firstLoadMs: number | null = null;
        let loadIsFirst = false;
        if (config.engine !== 'jointjs') {
            onStatus('Loading the engine');
            await nextFrame();
            const loadKey = `${config.engine}:${config.worker ? 'worker' : 'main'}`;
            loadIsFirst = !firstLoads.has(loadKey);
            // Load: import the package, fetch and compile its engine, and
            // (with a Worker) start the Worker and wait for it to be ready.
            const loadStartedAt = performance.now();
            const initAvoidRouter = await loadAvoidPackage(config.engine);
            const service = await initAvoidRouter(graph, avoidOptions(config));
            loadMs = performance.now() - loadStartedAt;
            if (loadIsFirst) firstLoads.set(loadKey, loadMs);
            firstLoadMs = firstLoads.get(loadKey) ?? loadMs;
            if (this.disposed) {
                service.destroy();
                return;
            }
            this.service = service;
            this.listenToService(service);
        }

        onStatus('Routing');
        await nextFrame();
        if (this.disposed) return;

        this.measuring = true;
        // First route: every link gets its route. On the main thread
        // `start()` returns with the routes in place; with a Worker they
        // arrive later, and `idle` says when the last one has.
        const routeStartedAt = performance.now();
        let firstRouteMs = 0;
        let firstBlockMs = 0;
        const { service } = this;
        if (service) {
            if (service.isSynchronous) {
                service.start();
                firstRouteMs = firstBlockMs = performance.now() - routeStartedAt;
            } else {
                const idle = this.nextIdle();
                service.start();
                firstBlockMs = performance.now() - routeStartedAt;
                await idle;
                firstRouteMs = performance.now() - routeStartedAt;
            }
        }
        if (this.disposed) return;

        // Render: build the SVG of every cell. The built-in routers do
        // their routing in here, so their route time is what the router
        // probe collected.
        this.routerProbe.ms = 0;
        const renderStartedAt = performance.now();
        paper.unfreeze();
        paper.updateViews();
        const renderMs = performance.now() - renderStartedAt;
        if (!service) {
            firstRouteMs = firstBlockMs = this.routerProbe.ms;
        }
        await nextFrame();
        const drawnMs = performance.now() - routeStartedAt;
        this.measuring = false;
        if (this.disposed) return;

        this.startup = {
            nodes: generated.nodes.length,
            links: generated.links.length,
            loadMs,
            loadIsFirst,
            firstLoadMs,
            firstRouteMs,
            firstBlockMs,
            renderMs,
            drawnMs,
            fallbackLinks: this.countFallbackLinks(),
            quality: this.measureQuality()
        };
    }

    private listenToService(service: RoutingService): void {
        const { paper } = this;
        service.on('link:routing', (link: dia.Link) => {
            link.findView(paper)?.el.classList.add('is-routing');
        });
        service.on('link:routed', (link: dia.Link, opt: { origin: string }) => {
            this.routedEvents++;
            this.routeOrigins.set(link.id, opt.origin);
            link.findView(paper)?.el.classList.remove('is-routing');
        });
        service.on('link:routing:cancelled', (link: dia.Link) => {
            link.findView(paper)?.el.classList.remove('is-routing');
        });
        service.on('idle', () => {
            const waiters = this.idleWaiters;
            this.idleWaiters = [];
            waiters.forEach((resolve) => resolve());
            if (!this.measuring) this.onRoutesChanged?.();
        });
    }

    /** Resolves at the next `idle` of the service: the engine has answered everything it was asked. */
    private nextIdle(): Promise<void> {
        return new Promise((resolve, reject) => {
            const timeout = setTimeout(() => {
                reject(new Error(`The engine did not answer within ${IDLE_TIMEOUT_MS / 1000} seconds.`));
            }, IDLE_TIMEOUT_MS);
            this.idleWaiters.push(() => {
                clearTimeout(timeout);
                resolve();
            });
        });
    }

    private countFallbackLinks(): number | null {
        if (!this.service) return null;
        let fallback = 0;
        this.routeOrigins.forEach((origin) => {
            if (origin === 'fallback') fallback++;
        });
        return fallback;
    }

    /** Measures the routes the paper shows right now. */
    measureQuality(): RouteQuality {
        this.paper.updateViews();
        return measureRouteQuality(this.paper, this.graph);
    }

    /** Links currently on a fallback route; `null` for the built-in routers. */
    get fallbackLinks(): number | null {
        return this.countFallbackLinks();
    }

    /**
     * Moves a handful of nodes step by step and times every step. The nodes
     * and their paths depend only on the graph's seed, so every engine gets
     * the same sequence, and every node ends where it started.
     *
     * @param onProgress - Called with the number of moves done and planned.
     * @param shouldStop - Polled between moves; return `true` to end the test early.
     * @returns The statistics of the measured moves.
     */
    async runDragTest(onProgress: (done: number, planned: number) => void, shouldStop: () => boolean): Promise<DragResult> {
        const { graph, paper, service, config } = this;
        const random = createRandom(config.graph.seed * 104729 + 17);
        const elements = graph.getElements();
        const pool = elements.slice();
        const probes: Array<{ element: dia.Element; direction: readonly [number, number] }> = [];
        while (probes.length < DRAG_TEST.nodes && pool.length > 0) {
            const [element] = pool.splice(Math.floor(random() * pool.length), 1);
            probes.push({ element, direction: DIRECTIONS[Math.floor(random() * DIRECTIONS.length)] });
        }
        const plannedMoves = probes.length * DRAG_TEST.stepsOut * 2;

        const routeSamples: number[] = [];
        const frameSamples: number[] = [];
        const blockSamples: number[] = [];
        const reroutedSamples: number[] = [];
        const testStartedAt = performance.now();
        let lastYieldAt = testStartedAt;
        let stoppedEarly = false;
        let slowSteps = 0;

        paper.setInteractivity(false);
        this.measuring = true;
        try {
            for (const { element, direction } of probes) {
                const view = element.findView(paper);
                view?.el.classList.add('is-probe');
                const origin = element.position();
                // Out along the direction, then back the same way.
                for (let step = 1; step <= DRAG_TEST.stepsOut * 2; step++) {
                    const distance = (step <= DRAG_TEST.stepsOut ? step : DRAG_TEST.stepsOut * 2 - step) * DRAG_TEST.stepSize;
                    const x = origin.x + direction[0] * distance;
                    const y = origin.y + direction[1] * distance;

                    this.routedEvents = 0;
                    this.routerProbe.ms = 0;
                    this.routerProbe.calls = 0;
                    let routeMs: number;
                    let blockMs: number;
                    const movedAt = performance.now();
                    if (service && !service.isSynchronous) {
                        // Worker: the move returns at once (with a placeholder
                        // route); the real routes arrive with `idle`.
                        const idle = this.nextIdle();
                        element.position(x, y);
                        blockMs = performance.now() - movedAt;
                        await idle;
                        if (this.disposed) break;
                        routeMs = performance.now() - movedAt;
                        const redrawAt = performance.now();
                        paper.updateViews();
                        blockMs += performance.now() - redrawAt;
                    } else {
                        // Main thread: the routes are on the links when the
                        // move returns (avoid engines), or are computed while
                        // the links redraw (built-in routers).
                        element.position(x, y);
                        const movedMs = performance.now() - movedAt;
                        paper.updateViews();
                        blockMs = performance.now() - movedAt;
                        routeMs = service ? movedMs : this.routerProbe.ms;
                    }
                    const frameMs = performance.now() - movedAt;

                    routeSamples.push(routeMs);
                    frameSamples.push(frameMs);
                    blockSamples.push(blockMs);
                    reroutedSamples.push(service ? this.routedEvents : this.routerProbe.calls);
                    onProgress(routeSamples.length, plannedMoves);

                    if (this.disposed) break;
                    const now = performance.now();
                    if (frameMs > DRAG_TEST.slowStepMs) slowSteps++;
                    // Stop when the budget is spent, when one more step like
                    // the last would overrun it, or when the steps are so slow
                    // that more of them would only hold the page.
                    const isSpent = now - testStartedAt + frameMs > DRAG_TEST.budgetMs || slowSteps >= DRAG_TEST.maxSlowSteps;
                    if (isSpent || shouldStop()) {
                        stoppedEarly = routeSamples.length < plannedMoves;
                        break;
                    }
                    if (now - lastYieldAt > YIELD_EVERY_MS) {
                        // Let the browser paint, so the test can be watched
                        // and the page stays responsive. Not measured.
                        await nextFrame();
                        lastYieldAt = performance.now();
                    }
                }
                if (stoppedEarly && !this.disposed) {
                    // Put the node back, so the diagram is the one every engine starts from.
                    await this.moveAndSettle(element, origin.x, origin.y);
                }
                view?.el.classList.remove('is-probe');
                if (stoppedEarly || this.disposed) break;
            }
        } finally {
            this.measuring = false;
            if (!this.disposed) paper.setInteractivity({ linkMove: false, labelMove: false });
        }

        return {
            moves: routeSamples.length,
            plannedMoves,
            stoppedEarly,
            routeMedianMs: percentile(routeSamples, 0.5),
            routeP95Ms: percentile(routeSamples, 0.95),
            frameMedianMs: percentile(frameSamples, 0.5),
            frameP95Ms: percentile(frameSamples, 0.95),
            blockMedianMs: percentile(blockSamples, 0.5),
            reroutedMean: mean(reroutedSamples),
            quality: this.disposed ? this.startup.quality : this.measureQuality()
        };
    }

    private async moveAndSettle(element: dia.Element, x: number, y: number): Promise<void> {
        const { service } = this;
        if (service && !service.isSynchronous) {
            const idle = this.nextIdle();
            element.position(x, y);
            await idle;
        } else {
            element.position(x, y);
        }
        if (!this.disposed) this.paper.updateViews();
    }

    private enableZoomAndPan(): void {
        const { paper } = this;
        const zoomAt = (x: number, y: number, factor: number) => {
            const { sx } = paper.scale();
            const scale = Math.min(MAX_SCALE, Math.max(MIN_SCALE, sx * factor));
            paper.scaleUniformAtPoint(scale, { x, y });
        };
        paper.on('paper:pinch', (_evt: dia.Event, x: number, y: number, factor: number) => zoomAt(x, y, factor));

        let panFrom: { x: number; y: number; tx: number; ty: number } | null = null;
        paper.on('blank:pointerdown', (evt: dia.Event) => {
            const { tx, ty } = paper.translate();
            panFrom = { x: evt.clientX ?? 0, y: evt.clientY ?? 0, tx, ty };
        });
        paper.on('blank:pointermove', (evt: dia.Event) => {
            if (!panFrom) return;
            paper.translate(
                panFrom.tx + (evt.clientX ?? 0) - panFrom.x,
                panFrom.ty + (evt.clientY ?? 0) - panFrom.y
            );
        });
        paper.on('blank:pointerup', () => {
            panFrom = null;
        });

        // A node dragged by hand: the avoid engines reroute through their
        // service, the built-in routers while the links redraw.
        paper.on('element:pointerup', () => {
            if (!this.measuring && (!this.service || this.service.isSynchronous)) this.onRoutesChanged?.();
        });
    }

    /** Stops the engine (ending its Worker) and removes the paper. */
    dispose(): void {
        if (this.disposed) return;
        this.disposed = true;
        // Whoever waits for the engine is let go; they check `disposed` next.
        const waiters = this.idleWaiters;
        this.idleWaiters = [];
        waiters.forEach((resolve) => resolve());
        this.onRoutesChanged = null;
        this.service?.destroy();
        this.service = null;
        this.paper.remove();
    }
}
