// Lets the test suite of `@joint/router-avoid` run, unchanged, against this
// package: the suite reaches the library through `joint.routers.avoid`.
(function() {
    const experimental = joint.routers.avoidExperimental;
    // The engine the suite runs on: `TEST_ENGINE` of the run (see
    // `karma.conf.js`), or the library's default engine.
    const { engine } = window.__karma__.config;
    const LIBAVOID_ENGINE_BINARY_URL = '/base/dist/esm/generated/libavoid/libavoid-engine.wasm';

    function withEngine(options = {}) {
        if (!engine) return options;
        // The UMD bundle under test has no modules to find the libavoid
        // engine's binary next to. The Worker, an ES module, does.
        const needsBinaryPath = engine === 'libavoid' && !options.worker;
        return Object.assign({ engine, libavoidFilePath: needsBinaryPath ? LIBAVOID_ENGINE_BINARY_URL : undefined }, options);
    }

    // Two tests of that suite prove that `destroy()` frees the engine by
    // spying on libavoid's router object, `routerService.provider.avoidRouter`,
    // and its `delete()`. Here the engine router is freed by the provider's
    // session; hand the suite a handle of the shape it looks for, with the
    // freeing routed through it.
    function exposeAvoidRouter(routerService) {
        const { provider } = routerService;
        const { session } = provider;
        // The Worker-based provider has no router on this thread.
        if (!session) return;
        const freeRouter = session.dispose.bind(session);
        provider.avoidRouter = Object.create({ delete: freeRouter });
        session.dispose = () => provider.avoidRouter.delete();
    }

    joint.routers.avoid = Object.assign({}, experimental, {
        initAvoidRouter: async function(graph, options) {
            const routerService = await experimental.initAvoidRouter(graph, withEngine(options));
            exposeAvoidRouter(routerService);
            return routerService;
        }
    });
})();
