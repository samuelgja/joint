// `transitionConfig`: the routes in between two routes, and what a graph
// sees of them while an element is moved.

import { cornersOf, morphRoute, stretchRoute } from '/base/dist/esm/transition/morphRoute.mjs';

const avoidExperimental = joint.routers.avoidExperimental;

const ENGINES = [
    { engine: 'rust', binaryUrl: '/base/dist/esm/generated/wasm/engine_bg.wasm' },
    { engine: 'libavoid', binaryUrl: '/base/dist/esm/generated/libavoid/libavoid-engine.wasm' }
];
const WORKER_URL = '/base/dist/esm/providers/Worker.mjs';
const TOLERANCE = 1e-6;
const DEBOUNCE = 40;
const DURATION = 80;
// Long enough for the window, the transition and a busy machine.
const SETTLE_TIMEOUT = 20000;

function point(x, y) {
    return { x, y };
}

function isOrthogonal(points) {
    return points.every((current, index) => {
        if (index === 0) return true;
        const previous = points[index - 1];
        return Math.abs(previous.x - current.x) <= TOLERANCE || Math.abs(previous.y - current.y) <= TOLERANCE;
    });
}

function rounded(points) {
    return points.map(({ x, y }) => `${Math.round(x * 1000) / 1000},${Math.round(y * 1000) / 1000}`).join(' ');
}

function routePoints(link) {
    return [link.getSourcePoint()].concat(link.vertices(), [link.getTargetPoint()]);
}

function wait(milliseconds) {
    return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

// Resolves once `isDone()` holds, checking every few milliseconds.
async function until(isDone, timeout = SETTLE_TIMEOUT) {
    const startedAt = performance.now();
    while (!isDone()) {
        if (performance.now() - startedAt > timeout) throw new Error('Timed out waiting for the routes to settle.');
        await wait(10);
    }
}

QUnit.module('morphRoute', function() {

    const L_SHAPE = [point(0, 0), point(100, 0), point(100, 100)];
    const Z_SHAPE = [point(0, 0), point(40, 0), point(40, 100), point(100, 100)];
    const STRAIGHT = [point(0, 50), point(200, 50)];
    const DETOUR = [point(0, 50), point(0, 0), point(200, 0), point(200, 50)];

    QUnit.test('should start on the first route and end on the second', function(assert) {
        const routeAt = morphRoute(L_SHAPE, Z_SHAPE);
        assert.equal(rounded(routeAt(0)), rounded(L_SHAPE));
        assert.equal(rounded(routeAt(1)), rounded(Z_SHAPE));
    });

    QUnit.test('should only pass through orthogonal routes', function(assert) {
        const pairs = [[L_SHAPE, Z_SHAPE], [Z_SHAPE, L_SHAPE], [STRAIGHT, DETOUR], [DETOUR, STRAIGHT], [L_SHAPE, DETOUR], [STRAIGHT, Z_SHAPE]];
        pairs.forEach(([from, to]) => {
            const routeAt = morphRoute(from, to);
            for (let step = 0; step <= 20; step++) {
                const route = routeAt(step / 20);
                assert.ok(isOrthogonal(route), `${rounded(from)} to ${rounded(to)} at ${step / 20}: ${rounded(route)}`);
            }
        });
    });

    QUnit.test('should move the ends from where they were to where they are going', function(assert) {
        const from = [point(0, 0), point(100, 0), point(100, 100)];
        const to = [point(20, 40), point(160, 40), point(160, 200)];
        const halfway = morphRoute(from, to)(0.5);
        assert.deepEqual(halfway[0], point(10, 20));
        assert.deepEqual(halfway[halfway.length - 1], point(130, 150));
    });

    QUnit.test('should start in the other direction through a route that is still orthogonal', function(assert) {
        const horizontalFirst = [point(0, 0), point(100, 0), point(100, 100)];
        const verticalFirst = [point(0, 0), point(0, 100), point(100, 100)];
        const routeAt = morphRoute(horizontalFirst, verticalFirst);
        assert.equal(rounded(routeAt(0)), rounded(horizontalFirst));
        assert.ok(isOrthogonal(routeAt(0.3)));
        assert.equal(rounded(routeAt(1)), rounded(verticalFirst));
    });

    QUnit.test('should not repeat corners in what it returns', function(assert) {
        const route = morphRoute(STRAIGHT, DETOUR)(0);
        assert.equal(rounded(route), rounded(STRAIGHT));
    });

    QUnit.test('cornersOf should drop repeated points and points on a straight stretch', function(assert) {
        const corners = cornersOf([point(0, 0), point(50, 0), point(50, 0), point(100, 0), point(100, 30)]);
        assert.equal(rounded(corners), '0,0 100,0 100,30');
    });

    QUnit.test('stretchRoute should follow both ends and stay orthogonal', function(assert) {
        const stretched = stretchRoute(Z_SHAPE, point(-30, 20), point(140, 90));
        assert.deepEqual(stretched[0], point(-30, 20));
        assert.deepEqual(stretched[stretched.length - 1], point(140, 90));
        assert.ok(isOrthogonal(stretched), rounded(stretched));
    });

    QUnit.test('stretchRoute should bend a straight route whose ends move apart sideways', function(assert) {
        const stretched = stretchRoute(STRAIGHT, point(0, 50), point(200, 90));
        assert.deepEqual(stretched[stretched.length - 1], point(200, 90));
        assert.ok(isOrthogonal(stretched), rounded(stretched));
    });
});

ENGINES.forEach(({ engine, binaryUrl }) => {
    [false, true].forEach((inWorker) => {

        QUnit.module(`transitionConfig (${engine}, ${inWorker ? 'Worker' : 'main thread'})`, function(hooks) {

            const services = [];

            hooks.afterEach(function() {
                services.splice(0).forEach((service) => service.destroy());
            });

            function workerOption() {
                if (!inWorker) return false;
                return { debounceTime: 0, createWorker: () => new Worker(WORKER_URL, { type: 'module' }) };
            }

            // A graph of two elements joined by a link, kept routed.
            async function createDiagram(transitionConfig) {
                const graph = new joint.dia.Graph({}, { cellNamespace: joint.shapes });
                const source = new joint.shapes.standard.Rectangle({ position: { x: 0, y: 0 }, size: { width: 100, height: 60 }});
                const target = new joint.shapes.standard.Rectangle({ position: { x: 400, y: 200 }, size: { width: 100, height: 60 }});
                const link = new joint.shapes.standard.Link({ source: { id: source.id }, target: { id: target.id }});
                graph.addCells([source, target, link]);
                const service = await avoidExperimental.initAvoidRouter(graph, {
                    engine,
                    libavoidFilePath: binaryUrl,
                    worker: workerOption(),
                    transitionConfig
                });
                services.push(service);
                let isIdle = false;
                service.on('idle', () => { isIdle = true; });
                service.start();
                await until(() => isIdle);
                return { graph, source, target, link, service, waitForIdle: async() => { isIdle = false; await until(() => isIdle); } };
            }

            QUnit.test('should end on the route the engine gives without transitions', async function(assert) {
                const plain = await createDiagram(undefined);
                const animated = await createDiagram({ debounce: DEBOUNCE, duration: DURATION });

                const plainIdle = plain.waitForIdle();
                plain.target.position(380, 420);
                await plainIdle;

                const animatedIdle = animated.waitForIdle();
                animated.target.position(380, 420);
                await animatedIdle;
                // The route is known; the link takes `duration` to reach it.
                await until(() => rounded(routePoints(animated.link)) === rounded(routePoints(plain.link)));

                assert.equal(rounded(routePoints(animated.link)), rounded(routePoints(plain.link)));
            });

            QUnit.test('should only ever draw orthogonal routes', async function(assert) {
                const { link, target, waitForIdle } = await createDiagram({ debounce: DEBOUNCE, duration: DURATION });
                const drawn = [];
                link.on('change:vertices change:source change:target', () => drawn.push(routePoints(link)));

                const idle = waitForIdle();
                for (let step = 1; step <= 8; step++) {
                    target.position(400 - step * 10, 200 + step * 25);
                    await wait(8);
                }
                await idle;
                await wait(DURATION * 3);

                assert.ok(drawn.length > 2, `the link was redrawn ${drawn.length} times`);
                const slanted = drawn.filter((route) => !isOrthogonal(route));
                assert.equal(slanted.length, 0, slanted.length ? rounded(slanted[0]) : 'every route drawn was orthogonal');
            });

            QUnit.test('should route the changes of a burst once, after the window', async function(assert) {
                const { link, target, service, waitForIdle } = await createDiagram({ debounce: 150, duration: 0 });
                let routed = 0;
                service.on('link:routed', (routedLink) => { if (routedLink === link) routed++; });

                const idle = waitForIdle();
                for (let step = 1; step <= 5; step++) {
                    target.position(400, 200 + step * 20);
                }
                assert.equal(routed, 0, 'nothing is routed inside the window');
                await idle;

                assert.equal(routed, 1, 'the five moves were routed in one pass');
                assert.ok(isOrthogonal(routePoints(link)));
            });

            QUnit.test('should put the link on its route at once with a duration of zero', async function(assert) {
                const plain = await createDiagram(undefined);
                const instant = await createDiagram({ debounce: 0, duration: 0 });

                const plainIdle = plain.waitForIdle();
                plain.target.position(380, 420);
                await plainIdle;
                const instantIdle = instant.waitForIdle();
                instant.target.position(380, 420);
                await instantIdle;

                assert.equal(rounded(routePoints(instant.link)), rounded(routePoints(plain.link)));
            });

            QUnit.test('should stop moving links once the service is destroyed', async function(assert) {
                const { link, target, service, waitForIdle } = await createDiagram({ debounce: 0, duration: 2000 });
                const idle = waitForIdle();
                target.position(380, 420);
                await idle;
                await wait(30);

                service.destroy();
                const atDestroy = rounded(routePoints(link));
                await wait(120);

                assert.equal(rounded(routePoints(link)), atDestroy);
            });
        });
    });
});
