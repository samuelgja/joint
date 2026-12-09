// What the suite of `@joint/router-avoid` (see `karma.conf.js`) does not
// cover: the routes themselves, the real routing Worker, and the
// bookkeeping between JointJS cell ids and the engine.

const avoidExperimental = joint.routers.avoidExperimental;

const ELEMENT_SIZE = { width: 100, height: 60 };
const WORKER_URL = '/base/dist/esm/providers/Worker.mjs';
// The engines `initAvoidRouter()` can be asked for, and where the binary of each is served from.
const ENGINES = [
    { engine: 'rust', binaryUrl: '/base/dist/esm/generated/wasm/engine_bg.wasm' },
    { engine: 'libavoid', binaryUrl: '/base/dist/esm/generated/libavoid/libavoid-engine.wasm' }
];
// Long enough for a Worker to spawn and load the engine on a busy machine.
const WORKER_TIMEOUT = 20000;

function createElement(x, y, size = ELEMENT_SIZE) {
    return new joint.shapes.standard.Rectangle({ position: { x, y }, size });
}

function createLink(source, target) {
    return new joint.shapes.standard.Link({ source: { id: source.id }, target: { id: target.id }});
}

function routePoints(link) {
    return [link.getSourcePoint()].concat(link.vertices(), [link.getTargetPoint()]);
}

function isOrthogonal(points) {
    return points.every((point, index) => {
        if (index === 0) return true;
        const previous = points[index - 1];
        return previous.x === point.x || previous.y === point.y;
    });
}

// Whether a segment of the route runs through the inside of the element.
function crossesElement(points, element) {
    const { x, y, width, height } = element.getBBox();
    return points.some((point, index) => {
        if (index === 0) return false;
        const previous = points[index - 1];
        const left = Math.min(previous.x, point.x);
        const right = Math.max(previous.x, point.x);
        const top = Math.min(previous.y, point.y);
        const bottom = Math.max(previous.y, point.y);
        return left < x + width && right > x && top < y + height && bottom > y;
    });
}

function createWorker() {
    return new Worker(WORKER_URL, { type: 'module' });
}

// Resolves once the router has no more changes to route.
function nextIdle(routerService) {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('The router did not become idle in time.')), WORKER_TIMEOUT);
        routerService.once('idle', () => {
            clearTimeout(timer);
            resolve();
        });
    });
}

const PORT_GROUPS = { out: { position: 'right' }, in: { position: 'left' }};
const FAN_SIZE = { width: 100, height: 100 };

// Three links leave one port on the right of the source for three
// targets stacked on the right: the top and bottom links share the
// first segment with the middle (straight) one, then turn away from it.
function createPortFan() {
    const graph = new joint.dia.Graph();
    const source = new joint.shapes.standard.Rectangle({
        position: { x: 0, y: 200 },
        size: FAN_SIZE,
        ports: { groups: PORT_GROUPS, items: [{ id: 'out', group: 'out' }] }
    });
    const targets = [0, 200, 400].map((y) => new joint.shapes.standard.Rectangle({
        position: { x: 400, y },
        size: FAN_SIZE,
        ports: { groups: PORT_GROUPS, items: [{ id: 'in', group: 'in' }] }
    }));
    const links = targets.map((target) => new joint.shapes.standard.Link({
        source: { id: source.id, port: 'out' },
        target: { id: target.id, port: 'in' }
    }));
    graph.resetCells([source, ...targets, ...links]);
    return { graph, links };
}

QUnit.module('experimental engine: library', () => {
    QUnit.test('exposes the API of @joint/router-avoid under its own global', assert => {
        assert.equal(typeof avoidExperimental.initAvoidRouter, 'function');
        assert.equal(typeof avoidExperimental.loadAvoidRouter, 'function');
    });

    QUnit.test('loadAvoidRouter() loads the engine once', async assert => {
        const first = avoidExperimental.loadAvoidRouter();
        const second = avoidExperimental.loadAvoidRouter();

        assert.strictEqual(first, second, 'the same load is shared by every call');
        await first;
    });

    QUnit.test('an engine that does not exist is refused', async assert => {
        assert.timeout(WORKER_TIMEOUT);
        const graph = new joint.dia.Graph();

        await assert.rejects(avoidExperimental.initAvoidRouter(graph, { engine: 'typescript' }), /Unknown routing engine/);
        await assert.rejects(
            avoidExperimental.initAvoidRouter(graph, { engine: 'typescript', worker: { createWorker }}),
            /Unknown routing engine/,
            'also when the engine would run in a Worker'
        );
    });
});

// Everything below runs once per engine: `RouterService` and its callers
// must not be able to tell which one routes.
ENGINES.forEach(({ engine, binaryUrl }) => {
    function initRouter(graph, options = {}) {
        return avoidExperimental.initAvoidRouter(graph, {
            engine,
            // The UMD bundle under test has no modules to find the libavoid
            // engine's binary next to. The Worker, an ES module, does.
            libavoidFilePath: (engine === 'libavoid' && !options.worker) ? binaryUrl : undefined,
            ...options
        });
    }

    QUnit.module(`${engine} engine: routes`, () => {
        async function initScene() {
            const graph = new joint.dia.Graph();
            const source = createElement(0, 0);
            const target = createElement(500, 0);
            const obstacle = createElement(250, -200, { width: 100, height: 460 });
            const link = createLink(source, target);
            graph.resetCells([source, target, obstacle, link]);

            const routerService = await initRouter(graph);
            return { graph, routerService, source, target, obstacle, link };
        }

        QUnit.test('a link goes around the element that stands between its ends', async assert => {
            const { routerService, obstacle, link } = await initScene();
            const routedEvents = [];
            routerService.on('link:routed', (routedLink, opt) => routedEvents.push(opt.origin));

            routerService.start();

            const points = routePoints(link);
            assert.deepEqual(routedEvents, ['avoid'], 'the engine found a route');
            assert.ok(isOrthogonal(points), 'the route only bends at right angles');
            assert.ok(points.length > 2, 'the route is not the straight line through the obstacle');
            assert.notOk(crossesElement(points, obstacle), 'the route stays out of the obstacle');

            routerService.destroy();
        });

        QUnit.test('a link is rerouted when an element is moved onto its route', async assert => {
            const { routerService, obstacle, link } = await initScene();
            obstacle.position(250, 1000);
            routerService.start();
            assert.equal(link.vertices().length, 0, 'with nothing in between, the route is a straight line');

            obstacle.position(250, -200);

            const points = routePoints(link);
            assert.ok(isOrthogonal(points));
            assert.notOk(crossesElement(points, obstacle), 'the route moved out of the obstacle');

            routerService.destroy();
        });

        QUnit.test('a link takes the straight route back once the element in between is removed', async assert => {
            const { routerService, obstacle, link } = await initScene();
            routerService.start();
            assert.ok(link.vertices().length > 0, 'the route goes around the obstacle');

            obstacle.remove();

            assert.equal(link.vertices().length, 0, 'the detour is gone with the obstacle');

            routerService.destroy();
        });

        QUnit.test('links between the same two elements are drawn apart', async assert => {
            const graph = new joint.dia.Graph();
            const source = createElement(0, 0);
            const target = createElement(400, 300);
            const links = [createLink(source, target), createLink(source, target), createLink(source, target)];
            graph.resetCells([source, target, ...links]);

            const routerService = await initRouter(graph);
            routerService.start();

            const routes = links.map((link) => JSON.stringify(routePoints(link)));
            assert.equal(new Set(routes).size, links.length, 'no two links share a route');

            routerService.destroy();
        });
    });

    QUnit.module(`${engine} engine: cell bookkeeping`, () => {
        QUnit.test('elements and links that come and go keep being routed', async assert => {
            const graph = new joint.dia.Graph();
            const source = createElement(0, 0);
            graph.resetCells([source]);

            const routerService = await initRouter(graph);
            routerService.start();

            // Every round removes the cells of the round before, so the engine
            // ids they held are handed out again, in a different order.
            const ROUNDS = 50;
            let previousCells = [];
            let failures = 0;
            for (let round = 0; round < ROUNDS; round++) {
                previousCells.reverse().forEach((cell) => cell.remove());
                const target = createElement(400, 200 * (round % 5));
                const obstacle = createElement(200, 200 * (round % 5) - 400, { width: 60, height: 500 });
                const link = createLink(source, target);
                graph.addCells([target, obstacle, link]);
                previousCells = [target, obstacle, link];

                const points = routePoints(link);
                const end = points[points.length - 1];
                const isAttached = target.getBBox().containsPoint(end);
                if (!isOrthogonal(points) || crossesElement(points, obstacle) || !isAttached) failures++;
            }

            assert.equal(failures, 0, `every one of the ${ROUNDS} rounds routed its link to its own target, around its own obstacle`);

            routerService.destroy();
        });
    });

    QUnit.module(`${engine} engine: memory`, () => {
        // Shapes and routes are exchanged through views of the engine's memory,
        // and a view dies when that memory grows. A diagram this size does not
        // fit in the memory the engine starts with, so handing it over makes it
        // grow while the views are in use.
        QUnit.test('a diagram that makes the engine grow its memory is routed', async assert => {
            const COLUMNS = 60;
            const ELEMENT_COUNT = COLUMNS * 50;
            const graph = new joint.dia.Graph();
            const elements = [];
            for (let index = 0; index < ELEMENT_COUNT; index++) {
                elements.push(createElement((index % COLUMNS) * 220, Math.floor(index / COLUMNS) * 160));
            }
            // Short links only: this test is about memory, not about search time.
            const links = [];
            for (let index = 0; index + 1 < ELEMENT_COUNT; index += 25) {
                links.push(createLink(elements[index], elements[index + 1]));
            }
            graph.resetCells([...elements, ...links]);

            const routerService = await initRouter(graph);
            const routedOrigins = [];
            routerService.on('link:routed', (routedLink, opt) => routedOrigins.push(opt.origin));
            routerService.start();

            assert.equal(routedOrigins.length, links.length, 'every link was routed');
            assert.ok(routedOrigins.every((origin) => origin === 'avoid'), 'every route came from the engine');
            assert.ok(links.every((link) => isOrthogonal(routePoints(link))), 'every route only bends at right angles');

            routerService.destroy();
        });
    });

    // The options `@joint/router-avoid` takes from libavoid (clientIO/joint#3644),
    // and the scene and the expectations of its tests for them.
    QUnit.module(`${engine} engine: nudging options`, () => {
        async function routePortFan(options) {
            const { graph, links } = createPortFan();
            const routerService = await initRouter(graph, options);
            routerService.routeAllSync();
            routerService.destroy();
            return links;
        }

        // The offset of a link end from its port, as applied by the router.
        function endOffset(end) {
            const { dx, dy } = end.anchor.args;
            return Math.hypot(dx, dy);
        }

        function areAllEndsOnPorts(links) {
            return links.every((link) => endOffset(link.source()) < 1e-6 && endOffset(link.target()) < 1e-6);
        }

        QUnit.test('by default, links sharing a port are moved off it', async assert => {
            const links = await routePortFan({});

            assert.notOk(areAllEndsOnPorts(links));
            assert.ok(links.some((link) => endOffset(link.source()) > 1));
        });

        QUnit.test('nudgeOrthogonalSegmentsConnectedToShapes: false keeps every link end on its port', async assert => {
            const links = await routePortFan({ nudgeOrthogonalSegmentsConnectedToShapes: false });

            assert.ok(areAllEndsOnPorts(links));
            // The turning links leave the port along the middle link's line.
            assert.equal(Math.round(links[0].vertices()[0].y), 250);
            assert.equal(Math.round(links[2].vertices()[0].y), 250);
        });

        QUnit.test('nudgeSharedPathsWithCommonEndPoint: false keeps every link end on its port', async assert => {
            const links = await routePortFan({ nudgeSharedPathsWithCommonEndPoint: false });

            assert.ok(areAllEndsOnPorts(links));
            // The turning links leave the port along the middle link's line.
            assert.equal(Math.round(links[0].vertices()[0].y), 250);
            assert.equal(Math.round(links[2].vertices()[0].y), 250);
        });

        QUnit.test('nudgeOrthogonalTouchingColinearSegments: true moves apart the turns of links sharing a port', async assert => {
            const [defaultTop, , defaultBottom] = await routePortFan({ nudgeOrthogonalSegmentsConnectedToShapes: false });
            assert.equal(defaultTop.vertices()[0].x, defaultBottom.vertices()[0].x);

            const [top, , bottom] = await routePortFan({
                nudgeOrthogonalSegmentsConnectedToShapes: false,
                nudgeOrthogonalTouchingColinearSegments: true
            });
            assert.ok(areAllEndsOnPorts([top, bottom]));
            assert.notEqual(top.vertices()[0].x, bottom.vertices()[0].x);
        });

        QUnit.test('the options reach the engine in the Worker', async assert => {
            assert.timeout(WORKER_TIMEOUT);
            const { graph, links } = createPortFan();
            const routerService = await initRouter(graph, {
                nudgeOrthogonalSegmentsConnectedToShapes: false,
                worker: { createWorker }
            });
            const idle = nextIdle(routerService);
            routerService.start();
            await idle;

            assert.ok(links[0].vertices().length > 0 && links[2].vertices().length > 0, 'the engine in the Worker routed the links');
            assert.ok(areAllEndsOnPorts(links), 'no link end was moved off its port');

            routerService.destroy();
        });
    });

    QUnit.module(`${engine} engine: segmentPenalty`, () => {
        // A wall stands between two elements of one row. Under it the way is
        // 20 shorter than over it, but an element right below the source costs
        // that way a third bend.
        async function routePastWall(options) {
            const graph = new joint.dia.Graph();
            const source = createElement(0, 0);
            const target = createElement(400, 0);
            const wall = createElement(200, -20, { width: 100, height: 90 });
            const blocker = createElement(0, 75, { width: 100, height: 40 });
            const link = createLink(source, target);
            graph.resetCells([source, target, wall, blocker, link]);

            const routerService = await initRouter(graph, options);
            routerService.routeAllSync();
            routerService.destroy();
            return { points: routePoints(link), wall, blocker };
        }

        QUnit.test('by default, a bend is worth less than a detour of 20', async assert => {
            const { points, wall, blocker } = await routePastWall({});

            assert.notOk(crossesElement(points, wall) || crossesElement(points, blocker));
            assert.ok(points.some((point) => point.y > wall.getBBox().bottomLeft().y), 'the link passes under the wall');
            assert.equal(points.length - 2, 3, 'with three bends');
        });

        QUnit.test('a segmentPenalty above the detour makes the link take the way with fewer bends', async assert => {
            const { points, wall, blocker } = await routePastWall({ segmentPenalty: 50 });

            assert.notOk(crossesElement(points, wall) || crossesElement(points, blocker));
            assert.ok(points.some((point) => point.y < wall.getBBox().y), 'the link passes over the wall');
            assert.equal(points.length - 2, 2, 'with two bends');
        });

        QUnit.test('a negative segmentPenalty is refused', async assert => {
            await assert.rejects(initRouter(new joint.dia.Graph(), { segmentPenalty: -1 }));
            await assert.rejects(
                initRouter(new joint.dia.Graph(), { segmentPenalty: -1, worker: { createWorker }}),
                'also when the engine runs in a Worker'
            );
        });
    });

    QUnit.module(`${engine} engine: Worker`, (hooks) => {
        hooks.beforeEach((assert) => {
            assert.timeout(WORKER_TIMEOUT);
        });

        async function initWorkerScene(workerOptions = {}, options = {}) {
            const graph = new joint.dia.Graph();
            const source = createElement(0, 0);
            const target = createElement(500, 0);
            const obstacle = createElement(250, -200, { width: 100, height: 460 });
            const link = createLink(source, target);
            graph.resetCells([source, target, obstacle, link]);

            const routerService = await initRouter(graph, {
                ...options,
                worker: { createWorker, ...workerOptions }
            });
            return { graph, routerService, source, target, obstacle, link };
        }

        QUnit.test('routes the graph off the main thread', async assert => {
            const { routerService, obstacle, link } = await initWorkerScene();
            assert.strictEqual(routerService.isSynchronous, false);

            const routedOrigins = [];
            routerService.on('link:routed', (routedLink, opt) => routedOrigins.push(opt.origin));
            const idle = nextIdle(routerService);
            routerService.start();
            await idle;

            const points = routePoints(link);
            assert.deepEqual(routedOrigins, ['avoid'], 'the route came from the engine in the Worker');
            assert.ok(isOrthogonal(points));
            assert.notOk(crossesElement(points, obstacle), 'the route stays out of the obstacle');

            routerService.destroy();
        });

        QUnit.test('reroutes after a change, one pass for a burst of changes', async assert => {
            const { routerService, target, obstacle, link } = await initWorkerScene({ debounceTime: 20 });
            const started = nextIdle(routerService);
            routerService.start();
            await started;

            let idleCount = 0;
            routerService.on('idle', () => idleCount++);
            const idle = nextIdle(routerService);
            for (let step = 1; step <= 10; step++) {
                target.position(500, 30 * step);
            }
            await idle;

            const points = routePoints(link);
            assert.equal(idleCount, 1, 'the ten moves were routed together');
            assert.ok(target.getBBox().containsPoint(points[points.length - 1]), 'the route ends on the moved element');
            assert.notOk(crossesElement(points, obstacle));

            routerService.destroy();
        });

        QUnit.test('routes every change immediately with debounceTime: 0', async assert => {
            const { routerService, target, link } = await initWorkerScene({ debounceTime: 0 });
            const started = nextIdle(routerService);
            routerService.start();
            await started;

            const idle = nextIdle(routerService);
            target.position(500, 300);
            await idle;

            const points = routePoints(link);
            assert.ok(target.getBBox().containsPoint(points[points.length - 1]), 'the route ends on the moved element');

            routerService.destroy();
        });

        QUnit.test('loads the engine from the given path', async assert => {
            const { routerService, link } = await initWorkerScene({}, { libavoidFilePath: binaryUrl });
            const idle = nextIdle(routerService);
            routerService.start();
            await idle;

            assert.ok(link.vertices().length > 0, 'the engine loaded from the file routed the link');

            routerService.destroy();
        });

        QUnit.test('rejects when the engine cannot be loaded', async assert => {
            const graph = new joint.dia.Graph();

            await assert.rejects(
                initRouter(graph, {
                    worker: { createWorker },
                    libavoidFilePath: '/base/dist/esm/generated/wasm/missing.wasm'
                }),
                'the failure inside the Worker reaches the caller'
            );
        });
    });
});
