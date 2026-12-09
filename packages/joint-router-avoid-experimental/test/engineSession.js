// `EngineSession` on its own: the bookkeeping between JointJS cell ids and
// the engine, in the states `RouterService` never puts it in but the
// `Provider` contract allows (and a Worker can see, between two messages).
//
// Run against every engine: a session must not be able to tell them apart.

import { createEngineRouter } from '/base/dist/esm/engine/createEngineRouter.mjs';
import { EngineSession } from '/base/dist/esm/engine/EngineSession.mjs';

const ENGINES = ['rust', 'libavoid'];
const SESSION_OPTIONS = { shapeBufferDistance: 10, idealNudgingDistance: 5 };

const CENTER_PIN = { id: 1, x: 0.5, y: 0.5, connectionDirection: 15 };

function shape(id, x, y) {
    return { id, bbox: { x, y, width: 100, height: 60 }, pins: [CENTER_PIN] };
}

function connector(id, sourceId, targetId) {
    return { id, sourceId, sourcePinId: CENTER_PIN.id, targetId, targetPinId: CENTER_PIN.id };
}

// Routes the pending changes and returns what was reported, by connector id.
function route(session) {
    const routes = {};
    session.route((connectorId, points, isValid) => {
        routes[connectorId] = { points, isValid };
    });
    return routes;
}

ENGINES.forEach((engine) => QUnit.module(`EngineSession on the ${engine} engine`, (hooks) => {
    let session;

    hooks.beforeEach(async() => {
        session = new EngineSession(await createEngineRouter(engine), SESSION_OPTIONS);
    });

    hooks.afterEach(() => {
        session.dispose();
    });

    QUnit.test('routes a connector between two shapes', assert => {
        session.setShape(shape('a', 0, 0));
        session.setShape(shape('b', 400, 0));
        session.setConnector(connector('link', 'a', 'b'));

        assert.deepEqual(route(session), {
            link: { points: [{ x: 50, y: 30 }, { x: 450, y: 30 }], isValid: true }
        });
        assert.deepEqual(route(session), {}, 'nothing changed, nothing is reported');
    });

    QUnit.test('reports the connectors of a shape that is set again, even to where it is', assert => {
        session.setShape(shape('a', 0, 0));
        session.setShape(shape('b', 400, 0));
        session.setConnector(connector('link', 'a', 'b'));
        route(session);

        session.setShape(shape('b', 400, 0));

        assert.deepEqual(Object.keys(route(session)), ['link']);
    });

    QUnit.test('keeps the pins of a shape that is set again', assert => {
        session.setShape(shape('a', 0, 0));
        session.setShape(shape('b', 400, 0));
        session.setConnector(connector('link', 'a', 'b'));
        route(session);

        session.setShape({ id: 'b', bbox: { x: 400, y: 200, width: 100, height: 60 }, pins: [] });

        const { link } = route(session);
        assert.ok(link.isValid, 'the connector still finds its pin on the moved shape');
        assert.deepEqual(link.points[link.points.length - 1], { x: 450, y: 230 });
    });

    QUnit.test('a connector that outlives its shape is not attached to the shape created next', assert => {
        session.setShape(shape('a', 0, 0));
        session.setShape(shape('b', 400, 0));
        session.setConnector(connector('link', 'a', 'b'));
        route(session);

        // The engine names shapes by small integers that are handed out
        // again; the one of `b` must stay taken while `link` names it.
        session.deleteShape('b');
        session.setShape(shape('c', 400, 400));

        const { link } = route(session);
        assert.strictEqual(link.isValid, false, 'the connector has no route: its target is gone');
        assert.ok(session.hasConnector('link'));
        assert.notOk(session.hasShape('b'));
    });

    QUnit.test('a connector with a missing end is deleted', assert => {
        session.setShape(shape('a', 0, 0));
        session.setShape(shape('b', 400, 0));
        session.setConnector(connector('link', 'a', 'b'));
        route(session);

        session.setConnector({ id: 'link', sourceId: 'a', sourcePinId: CENTER_PIN.id });
        assert.notOk(session.hasConnector('link'), 'without a target');

        session.setConnector(connector('link', 'a', 'nowhere'));
        assert.notOk(session.hasConnector('link'), 'with a target that is not a shape');
        assert.deepEqual(route(session), {});
    });

    QUnit.test('tells cell ids apart from each other, and numbers from nothing', assert => {
        session.setShape(shape(1, 0, 0));
        session.setShape(shape(2, 400, 0));
        session.setConnector(connector(0, 1, 2));

        const routes = [];
        session.route((connectorId) => routes.push(connectorId));

        assert.deepEqual(routes, [0], 'the id is handed back as it was given');
        assert.ok(session.hasShape(1));
        assert.ok(session.hasConnector(0));
        assert.notOk(session.hasShape(3));
    });

    QUnit.test('replaceAll() replaces everything, and the later of two entries for a shape wins', assert => {
        session.setShape(shape('old', 0, 0));
        session.setShape(shape('older', 400, 0));
        session.setConnector(connector('gone', 'old', 'older'));
        route(session);

        session.replaceAll(
            [shape('a', 0, 0), shape('b', 400, 0), shape('b', 400, 200)],
            [connector('link', 'a', 'b')]
        );

        const routes = route(session);
        assert.deepEqual(Object.keys(routes), ['link']);
        assert.deepEqual(routes.link.points[routes.link.points.length - 1], { x: 450, y: 230 }, 'the route ends on the second position');
        assert.notOk(session.hasShape('old'));
        assert.notOk(session.hasConnector('gone'));
    });

    QUnit.test('a route is not handed over for a connector deleted while routes are handed over', assert => {
        session.setShape(shape('a', 0, 0));
        session.setShape(shape('b', 400, 0));
        session.setShape(shape('c', 400, 400));
        session.setConnector(connector('first', 'a', 'b'));
        session.setConnector(connector('second', 'a', 'c'));

        const reported = [];
        session.route((connectorId) => {
            reported.push(connectorId);
            session.deleteConnector('second');
        });

        assert.deepEqual(reported, ['first']);
    });

    QUnit.test('changes made while routes are handed over are routed by the next pass', assert => {
        session.setShape(shape('a', 0, 0));
        session.setShape(shape('b', 400, 0));
        session.setConnector(connector('link', 'a', 'b'));

        session.route(() => {
            session.setShape(shape('b', 400, 200));
        });

        const { link } = route(session);
        assert.deepEqual(link.points[link.points.length - 1], { x: 450, y: 230 });
    });

    QUnit.test('a shape deleted before it was ever routed around leaves no trace', assert => {
        session.setShape(shape('a', 0, 0));
        session.setShape(shape('b', 400, 0));
        session.setConnector(connector('link', 'a', 'b'));
        // Right across the straight route, and gone again before the engine ran.
        session.setShape({ id: 'wall', bbox: { x: 200, y: -200, width: 100, height: 460 }, pins: [] });
        session.deleteShape('wall');

        assert.deepEqual(route(session), {
            link: { points: [{ x: 50, y: 30 }, { x: 450, y: 30 }], isValid: true }
        });
        assert.notOk(session.hasShape('wall'));
    });

    QUnit.test('a connector is routed again once the shape it outlived is back', assert => {
        session.setShape(shape('a', 0, 0));
        session.setShape(shape('b', 400, 0));
        session.setConnector(connector('link', 'a', 'b'));
        route(session);
        session.deleteShape('b');
        route(session);

        session.setShape(shape('b', 400, 200));
        session.setConnector(connector('link', 'a', 'b'));

        const { link } = route(session);
        assert.ok(link.isValid);
        assert.deepEqual(link.points[link.points.length - 1], { x: 450, y: 230 });
    });

    QUnit.test('a route goes around the shape that is moved onto it, and back once the shape is gone', assert => {
        session.setShape(shape('a', 0, 0));
        session.setShape(shape('b', 400, 0));
        session.setShape({ id: 'wall', bbox: { x: 200, y: 1000, width: 100, height: 460 }, pins: [] });
        session.setConnector(connector('link', 'a', 'b'));
        assert.equal(route(session).link.points.length, 2, 'a straight line at first');

        session.setShape({ id: 'wall', bbox: { x: 200, y: -200, width: 100, height: 460 }, pins: [] });
        const { link: detour } = route(session);
        assert.ok(detour.isValid);
        assert.ok(detour.points.length > 2, 'the route bends around the shape');

        session.deleteShape('wall');
        assert.equal(route(session).link.points.length, 2, 'the straight line again');
    });

    QUnit.test('refuses options that are negative or not finite, and frees the router it was given', async assert => {
        const router = await createEngineRouter(engine);
        let freed = 0;
        const free = router.free.bind(router);
        router.free = () => {
            freed++;
            free();
        };

        assert.throws(() => new EngineSession(router, { segmentPenalty: -1 }));
        assert.equal(freed, 1);

        const other = await createEngineRouter(engine);
        assert.throws(() => new EngineSession(other, { shapeBufferDistance: Number.NaN }));
    });
}));

QUnit.module('libavoid engine: loading', () => {
    QUnit.test('needs its binary, and a failed load can be tried again', async assert => {
        // A copy of the module of its own: in the one the other tests
        // share, the engine may be loaded already, and stays loaded.
        const { LibavoidEngineRouter, loadLibavoidEngine } = await import('/base/dist/esm/engine/LibavoidEngineRouter.mjs?unloaded');
        assert.throws(() => new LibavoidEngineRouter(), 'there is no router before the engine is loaded');

        await assert.rejects(loadLibavoidEngine('/base/dist/esm/generated/libavoid/missing.wasm'));

        // Without a path: the file next to the library's modules.
        await loadLibavoidEngine();
        const router = new LibavoidEngineRouter();
        assert.equal(router.processTransaction().length, 0, 'the engine loaded by the second attempt routes');
        router.free();
    });
});

// The routers themselves, below the session: what crosses the boundary.
ENGINES.forEach((engine) => QUnit.module(`EngineRouter of the ${engine} engine`, (hooks) => {
    let router;

    hooks.beforeEach(async() => {
        router = await createEngineRouter(engine);
    });

    hooks.afterEach(() => {
        router.free();
    });

    // A view of WebAssembly memory dies when that memory grows, and making
    // room for this many numbers has to grow it.
    QUnit.test('input() hands out a live view of the room it made, even when the memory had to grow', assert => {
        const LENGTH = 4 * 1024 * 1024;

        const input = router.input(LENGTH);

        assert.equal(input.length, LENGTH, 'the view is attached');
        input[LENGTH - 1] = 7;
        assert.equal(input[LENGTH - 1], 7);
    });

    QUnit.test('a batch that ends before the data it is said to hold is refused', assert => {
        router.input(10).set([0, 0, 0, 100, 60, 1, 1, 0.5, 0.5, 15]);
        assert.throws(() => router.setShapes(2));

        router.input(5).set([0, 0, 1, 0, 1]);
        assert.throws(() => router.setConnectors(2));
    });

    QUnit.test('reports a route as numbers: id, validity, point count, points', assert => {
        router.setOptions({
            shapeBufferDistance: 10,
            idealNudgingDistance: 5,
            segmentPenalty: 10,
            nudgeOrthogonalSegmentsConnectedToShapes: true,
            nudgeSharedPathsWithCommonEndPoint: true,
            nudgeOrthogonalTouchingColinearSegments: false
        });
        router.input(20).set([
            0, 0, 0, 100, 60, 1, 1, 0.5, 0.5, 15,
            1, 400, 0, 100, 60, 1, 1, 0.5, 0.5, 15
        ]);
        router.setShapes(2);
        router.input(5).set([7, 0, 1, 1, 1]);
        router.setConnectors(1);

        assert.deepEqual(Array.from(router.processTransaction()), [7, 1, 2, 50, 30, 450, 30]);
        assert.equal(router.processTransaction().length, 0, 'nothing changed, nothing is reported');

        assert.strictEqual(router.moveShape(1, 400, 200, 100, 60), true);
        assert.strictEqual(router.moveShape(5, 0, 0, 100, 60), false, 'there is no such shape');
        const moved = Array.from(router.processTransaction());
        assert.deepEqual(moved.slice(0, 2), [7, 1]);
        assert.deepEqual(moved.slice(-2), [450, 230]);

        assert.strictEqual(router.deleteShape(1), true);
        assert.strictEqual(router.deleteShape(1), false);
        assert.deepEqual(Array.from(router.processTransaction()), [7, 0, 0], 'a connector without one of its shapes has no route');

        assert.strictEqual(router.deleteConnector(7), true);
        assert.strictEqual(router.deleteConnector(7), false);
        router.clear();
        assert.equal(router.processTransaction().length, 0);
    });
}));
