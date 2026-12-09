import type { dia } from '@joint/core';
import { g } from '@joint/core';
import type { Avoid as AvoidInstance } from 'libavoid-js';
import type { Connector, Shape } from '../generated/shared/providers/Provider.mjs';
import { Provider } from '../generated/shared/providers/Provider.mjs';
import { createEngineRouter, type EngineSelection } from '../engine/createEngineRouter.mjs';
import { checksDelay, EngineSession, type EngineOptions } from '../engine/EngineSession.mjs';

/**
 * Options used to initialize a {@link MainThreadProvider}: the router's
 * configuration, the engine it runs on, and how long changes are collected
 * before they are routed (see {@link MainThreadProvider.updateWindow}).
 */
export type MainThreadProviderOptions = EngineOptions & EngineSelection & { updateWindow?: number };

/**
 * A {@link Provider} that runs the routing engine directly on the main
 * thread. Simpler than {@link WorkerProvider} and every route is in place
 * by the time the change that asked for it returns, but the UI thread is
 * blocked while routes are being computed.
 */
export class MainThreadProvider extends Provider {
    override readonly isSynchronous = true;

    /** The engine router that owns all shapes and connectors created by this provider. */
    protected session!: EngineSession;
    /**
     * The first error a `connector:changed` listener threw during a routing
     * pass. It is held back until every route of the pass has been
     * announced, so one failing listener cannot leave the other links on
     * stale routes, and rethrown afterwards (see {@link processTransaction}).
     */
    protected deferredListenerError: { error: unknown } | null = null;
    /** Set by {@link destroy}; once the engine router is freed, further changes are ignored. */
    protected destroyed = false;
    /** Whether a routing pass is announcing its routes. */
    protected processing = false;
    /** Whether a listener changed something during the pass that is announcing its routes. */
    protected passRequested = false;
    /**
     * Milliseconds changes are collected before they are routed in one
     * pass, counted from the first of them. `0` routes every change at
     * once. A full {@link sync} is always routed at once.
     */
    protected updateWindow = 0;
    /** The pending routing pass of the open window. */
    protected windowTimer: ReturnType<typeof setTimeout> | undefined;
    /** The pending pass that improves the routes the engine left for later. */
    protected checksTimer: ReturnType<typeof setTimeout> | undefined;

    /**
     * Creates the engine router on the main thread, loading the selected
     * engine first if nothing has loaded it yet.
     *
     * @param options - Configuration for the router, and the engine to run it on.
     */
    override async init(options: MainThreadProviderOptions): Promise<void> {
        const router = await createEngineRouter(options.engine, options.libavoidFilePath);
        this.session = new EngineSession(router, options);
        this.updateWindow = Math.max(0, options.updateWindow ?? 0);
    }

    /**
     * Routes the changes made so far: at once, or when the open window
     * closes. The window opens with the first change and later changes do
     * not extend it, so a continuous stream of changes, such as a drag, is
     * routed every {@link updateWindow} milliseconds.
     */
    protected routeChanges(): void {
        if (this.updateWindow === 0) {
            this.processTransaction();
            return;
        }
        if (this.windowTimer !== undefined) return;
        this.windowTimer = setTimeout(() => {
            this.windowTimer = undefined;
            if (!this.destroyed) this.processTransaction();
        }, this.updateWindow);
    }

    /**
     * Announces a route the engine computed for the JointJS link it belongs to.
     *
     * @param connectorId - Id of the JointJS link the route belongs to.
     * @param points - The route, including the source and target points.
     * @param isValid - `false` if the engine found no route.
     */
    protected onConnectorChanged(connectorId: dia.Cell.ID, points: dia.Point[], isValid: boolean): void {
        try {
            this.trigger('connector:changed', connectorId, points.map(({ x, y }) => new g.Point(x, y)), isValid);
        } catch (error) {
            if (!this.deferredListenerError) this.deferredListenerError = { error };
        }
    }

    /**
     * Plans a pass for the routes the engine left to improve later, once
     * no pass has run for {@link checksDelay}: during a drag the passes of
     * the moves come first, and the rest is caught up on when it pauses.
     */
    protected scheduleChecks(): void {
        clearTimeout(this.checksTimer);
        this.checksTimer = undefined;
        if (this.destroyed || !this.session.hasChecksDue()) return;
        this.checksTimer = setTimeout(() => {
            this.checksTimer = undefined;
            if (!this.destroyed) this.processTransaction();
        }, checksDelay);
    }

    /**
     * Runs a routing pass over the pending changes and announces its
     * routes. Every processing path must go through here.
     *
     * A listener may change the diagram while the routes are being
     * announced. Routing that change right away would announce its routes
     * in the middle of the older ones, which could then overwrite them; it
     * is routed by another pass once this one has been announced in full.
     */
    protected processTransaction(): void {
        if (this.processing) {
            this.passRequested = true;
            return;
        }

        this.processing = true;
        do {
            this.passRequested = false;
            this.session.route((connectorId, points, isValid) => this.onConnectorChanged(connectorId, points, isValid));
        } while (this.passRequested && !this.destroyed);
        this.processing = false;

        if (this.destroyed) {
            // `destroy()` was called from a listener during the pass.
            this.session.dispose();
        }
        this.scheduleChecks();
        const deferred = this.deferredListenerError;
        if (deferred) {
            this.deferredListenerError = null;
            throw deferred.error;
        }
        this.trigger('processed');
    }

    /**
     * Not supported: neither engine is libavoid-js, so there is no `Avoid`
     * WASM module instance to hand out.
     *
     * @throws Always.
     */
    override getAvoidInstance(): AvoidInstance {
        throw new Error('The experimental engines do not run on libavoid-js, so there is no Avoid instance to expose.');
    }

    /**
     * Creates or updates the engine shape for a JointJS element, then routes
     * (see {@link routeChanges}).
     *
     * @param shape - The shape to create or update.
     */
    override setShape(shape: Shape): void {
        if (this.destroyed) return;
        this.session.setShape(shape);
        this.routeChanges();
    }

    /**
     * Creates or updates the engine connector for a JointJS link, then
     * routes. If either end is missing its shape/pin ids, the connector is
     * deleted instead, since a connector that isn't fully connected cannot
     * be routed.
     *
     * @param connector - The connector to create or update.
     */
    override setConnector(connector: Connector): void {
        if (this.destroyed) return;
        this.session.setConnector(connector);
        this.routeChanges();
    }

    /**
     * Removes the engine shape for a JointJS element, if it exists, then routes.
     *
     * @param shapeId - Id of the shape to remove.
     */
    override deleteShape(shapeId: dia.Cell.ID): void {
        if (this.destroyed || !this.session.hasShape(shapeId)) return;
        this.session.deleteShape(shapeId);
        this.routeChanges();
    }

    /**
     * Removes the engine connector for a JointJS link, if it exists, then routes.
     *
     * @param connectorId - Id of the connector to remove.
     */
    override deleteConnector(connectorId: dia.Cell.ID): void {
        if (this.destroyed || !this.session.hasConnector(connectorId)) return;
        this.session.deleteConnector(connectorId);
        this.routeChanges();
    }

    /**
     * Checks whether a connector with the given id currently exists.
     *
     * @param connectorId - Id of the connector to look up.
     * @returns `true` if the connector exists.
     */
    override hasConnector(connectorId: dia.Cell.ID): boolean {
        return !this.destroyed && this.session.hasConnector(connectorId);
    }

    /**
     * Checks whether a shape with the given id currently exists.
     *
     * @param shapeId - Id of the shape to look up.
     * @returns `true` if the shape exists.
     */
    override hasShape(shapeId: dia.Cell.ID): boolean {
        return !this.destroyed && this.session.hasShape(shapeId);
    }

    /**
     * Replaces the entire set of shapes and connectors known to the engine
     * and routes them in a single pass. The returned promise is already
     * resolved: the pass has run by the time this method returns. Throws
     * if the provider has been destroyed.
     *
     * @param shapes - The full set of shapes that should exist after the sync.
     * @param connectors - The full set of connectors that should exist after the sync.
     */
    // NOT `async` - see `RouterService.routeSync()`. The resolved promise
    // only satisfies the provider-agnostic signature.
    override sync(shapes: Shape[], connectors: Connector[]): Promise<void> {
        if (this.destroyed) {
            throw new Error('MainThreadProvider was destroyed before the sync completed.');
        }

        // Routed now, together with whatever a window still holds.
        clearTimeout(this.windowTimer);
        this.windowTimer = undefined;
        this.session.replaceAll(shapes, connectors);
        this.processTransaction();
        return Promise.resolve();
    }

    /**
     * Frees the engine router and every shape and connector added to it.
     * The WASM memory they hold is not garbage collected, so without this
     * every discarded provider would leak it. Later changes are ignored.
     */
    override destroy(): void {
        if (this.destroyed) return;
        this.destroyed = true;
        clearTimeout(this.windowTimer);
        this.windowTimer = undefined;
        clearTimeout(this.checksTimer);
        this.checksTimer = undefined;
        // Called from a listener during a pass, the routes of that pass are
        // still being announced - {@link processTransaction} frees the
        // router afterwards.
        if (this.processing) return;
        this.session.dispose();
    }
}
