// The routing engines under comparison, behind one interface.
//
// libavoid is set up exactly as `@joint/router-avoid` sets it up; every
// engine gets one pin in the center of every shape, open to all directions,
// which is what `RouterService` gives an element without ports.
import { readFileSync } from 'node:fs';

const SHAPE_BUFFER_DISTANCE = 10;
const IDEAL_NUDGING_DISTANCE = 5;
const CENTER_PIN_CLASS = 1;
const ALL_DIRECTIONS = 15;
// A shape with its one pin, a connector and the start of a route, as
// numbers: the layout of `src/engine/EngineRouter.mts`.
const SHAPE_LENGTH = 10;
const CONNECTOR_LENGTH = 5;
const ROUTE_HEADER_LENGTH = 3;
// The settings every engine router is given.
const ENGINE_ROUTER_OPTIONS = {
    shapeBufferDistance: SHAPE_BUFFER_DISTANCE,
    idealNudgingDistance: IDEAL_NUDGING_DISTANCE,
    segmentPenalty: 10,
    nudgeOrthogonalSegmentsConnectedToShapes: true,
    nudgeSharedPathsWithCommonEndPoint: true,
    nudgeOrthogonalTouchingColinearSegments: false,
};

// An engine driver: `load()` resolves to `create(scene)`, which builds the
// diagram and returns
//   route()        routes what changed; resolves nothing, reports through
//                  `routes`, a Map from link index to { points, isValid }
//   moveShape()    moves one shape; routed by the next `route()`
//   dispose()
export const drivers = {
    async libavoid() {
        const { AvoidLib } = await import('libavoid-js');
        await AvoidLib.load();
        const Avoid = AvoidLib.getInstance();
        const { RouterFlag, RoutingParameter, RoutingOption } = Avoid;

        return ({ shapes, links }) => {
            const router = new Avoid.Router(RouterFlag.OrthogonalRouting);
            router.setRoutingParameter(RoutingParameter.idealNudgingDistance, IDEAL_NUDGING_DISTANCE);
            router.setRoutingParameter(RoutingParameter.shapeBufferDistance, SHAPE_BUFFER_DISTANCE);
            router.setRoutingOption(RoutingOption.nudgeOrthogonalTouchingColinearSegments, false);
            router.setRoutingOption(RoutingOption.performUnifyingNudgingPreprocessingStep, true);
            router.setRoutingOption(RoutingOption.nudgeSharedPathsWithCommonEndPoint, true);
            router.setRoutingOption(RoutingOption.nudgeOrthogonalSegmentsConnectedToShapes, true);

            const routes = new Map();
            const shapeRefs = shapes.map((shape) => {
                const shapeRef = router.addShape(shape);
                shapeRef.addPin({ classId: CENTER_PIN_CLASS, x: 0.5, y: 0.5, directions: ALL_DIRECTIONS }).setExclusive(false);
                return shapeRef;
            });
            links.forEach(([source, target], index) => {
                const connRef = router.addConnector(
                    { shape: shapeRefs[source], pin: CENTER_PIN_CLASS },
                    { shape: shapeRefs[target], pin: CENTER_PIN_CLASS }
                );
                connRef.setCallback(() => {
                    routes.set(index, { points: connRef.displayRoute().map(({ x, y }) => ({ x, y })), isValid: connRef.hasValidRoute() });
                });
            });

            return {
                routes,
                route: () => router.processTransaction(),
                moveShape: (index, shape) => router.moveShape(shapeRefs[index], shape),
                dispose: () => router.delete(),
            };
        };
    },

    async experimental() {
        const { default: initEngine, Router } = await import('../src/generated/wasm/engine.js');
        const { memory } = await initEngine({ module_or_path: readFileSync(new URL('../src/generated/wasm/engine_bg.wasm', import.meta.url)) });
        // A view of the engine's memory. The address is an argument on
        // purpose: asking the engine for it may grow the memory, and
        // `memory.buffer` read before that would be detached by it.
        const view = (address, length) => new Float64Array(memory.buffer, address, length);

        return (scene) => {
            const router = new Router();
            return driveEngineRouter(scene, {
                setOptions: (options) => router.setOptions(
                    options.shapeBufferDistance,
                    options.idealNudgingDistance,
                    options.segmentPenalty,
                    options.nudgeOrthogonalSegmentsConnectedToShapes,
                    options.nudgeSharedPathsWithCommonEndPoint,
                    options.nudgeOrthogonalTouchingColinearSegments
                ),
                input: (length) => view(router.inputBuffer(length), length),
                setShapes: (count) => router.setShapes(count),
                setConnectors: (count) => router.setConnectors(count),
                moveShape: (index, x, y, width, height) => router.moveShape(index, x, y, width, height),
                processTransaction: () => {
                    const length = router.processTransaction();
                    return view(router.outputBuffer(), length);
                },
                free: () => router.free(),
            });
        };
    },

    // libavoid again, behind the interface of the engine above instead of
    // embind: this package's `engine: 'libavoid'`. The same sources and
    // optimization as `libavoid-js`, but without Emscripten's runtime
    // assertions, which is where its speed over `libavoid-js` comes from
    // (see the README). Needs `yarn build`.
    async libavoidZeroCopy() {
        const { LibavoidEngineRouter, loadLibavoidEngine } = await import('../dist/esm/engine/LibavoidEngineRouter.mjs');
        await loadLibavoidEngine(readFileSync(new URL('../src/generated/libavoid/libavoid-engine.wasm', import.meta.url)));

        return (scene) => driveEngineRouter(scene, new LibavoidEngineRouter());
    },
};

// Builds the diagram in an engine router (`src/engine/EngineRouter.mts`),
// with the same use of the engine's memory `EngineSession` makes.
function driveEngineRouter({ shapes, links }, router) {
    router.setOptions(ENGINE_ROUTER_OPTIONS);

    const shapeInput = router.input(SHAPE_LENGTH * shapes.length);
    shapes.forEach(({ x, y, width, height }, index) => {
        shapeInput.set([index, x, y, width, height, 1, CENTER_PIN_CLASS, 0.5, 0.5, ALL_DIRECTIONS], SHAPE_LENGTH * index);
    });
    router.setShapes(shapes.length);

    const linkInput = router.input(CONNECTOR_LENGTH * links.length);
    links.forEach(([source, target], index) => {
        linkInput.set([index, source, CENTER_PIN_CLASS, target, CENTER_PIN_CLASS], CONNECTOR_LENGTH * index);
    });
    router.setConnectors(links.length);

    const routes = new Map();
    return {
        routes,
        route: () => {
            const output = router.processTransaction();
            let offset = 0;
            while (offset < output.length) {
                const pointCount = output[offset + 2];
                const points = [];
                for (let index = 0; index < pointCount; index++) {
                    const pointOffset = offset + ROUTE_HEADER_LENGTH + 2 * index;
                    points.push({ x: output[pointOffset], y: output[pointOffset + 1] });
                }
                routes.set(output[offset], { points, isValid: output[offset + 1] === 1 });
                offset += ROUTE_HEADER_LENGTH + 2 * pointCount;
            }
        },
        moveShape: (index, { x, y, width, height }) => router.moveShape(index, x, y, width, height),
        dispose: () => router.free(),
    };
}
