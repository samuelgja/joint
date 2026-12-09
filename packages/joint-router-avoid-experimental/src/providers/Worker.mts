// The routing Worker: owns an engine router and answers the requests a
// `WorkerProvider` posts to it. The messages are the ones the Worker of
// `@joint/router-avoid` understands, so `WorkerProvider` is shared as is.
//
// Nothing here is imported from `@joint/core` at runtime, which keeps the
// compiled module loadable as a module Worker without a bundler.
import type { dia } from '@joint/core';
import type { Connector, Shape } from '../generated/shared/providers/Provider.mjs';
import type { WorkerProviderOptions } from '../generated/shared/providers/WorkerProvider.mjs';
import { createEngineRouter, type EngineSelection } from '../engine/createEngineRouter.mjs';
import { checksDelay, EngineSession, type EngineOptions } from '../engine/EngineSession.mjs';

/**
 * What the `init` request carries: the options of the `WorkerProvider`, and
 * those of the engine it forwards with them. With `isUpdateWindowFixed`,
 * `updateDebounceTime` is a window that opens with the first request and
 * is not extended by later ones, instead of a delay after the last one.
 */
type WorkerInitOptions = WorkerProviderOptions & EngineOptions & EngineSelection & { isUpdateWindowFixed?: boolean };

/** Request sent once, right after the Worker is spawned, to load the engine and configure its router. */
export interface WorkerInitRequest {
    type: 'init';
    /** Configuration for the router. */
    options: WorkerInitOptions;
}

/** Request to create or update the engine shape for a JointJS element. */
export interface WorkerUpdateShapeRequest {
    type: 'updateShape';
    /** The shape to create or update. */
    shape: Shape;
}

/** Request to create or update the engine connector for a JointJS link. */
export interface WorkerUpdateConnectorRequest {
    type: 'updateConnector';
    /** The connector to create or update. */
    connector: Connector;
}

/** Request to remove the engine shape for a JointJS element. */
export interface WorkerDeleteShapeRequest {
    type: 'deleteShape';
    /** Id of the shape to remove. */
    shapeId: dia.Cell.ID;
}

/** Request to remove the engine connector for a JointJS link. */
export interface WorkerDeleteConnectorRequest {
    type: 'deleteConnector';
    /** Id of the connector to remove. */
    connectorId: dia.Cell.ID;
}

/** Request to replace the entire set of shapes and connectors known to the engine. */
export interface WorkerSyncRequest {
    type: 'sync';
    /** The full set of shapes that should exist after the sync. */
    shapes: Shape[];
    /** The full set of connectors that should exist after the sync. */
    connectors: Connector[];
}

/** Any request a {@link WorkerProvider} may post to this Worker. */
export type WorkerRequest =
    | WorkerInitRequest
    | WorkerUpdateShapeRequest
    | WorkerUpdateConnectorRequest
    | WorkerDeleteShapeRequest
    | WorkerDeleteConnectorRequest
    | WorkerSyncRequest;

/** Any {@link WorkerRequest} other than `init`, i.e. one that may be queued and debounced. */
type QueueableWorkerRequest = Exclude<WorkerRequest, WorkerInitRequest>;

/** Response posted once the Worker has finished handling an `init` request and is ready for further messages. */
export interface WorkerReadyResponse {
    type: 'ready';
}

/** Response posted whenever the engine recomputes the route of a connector. */
export interface WorkerConnectorChangedResponse {
    type: 'connectorChanged';
    /** Id of the link whose route changed. */
    connectorId: dia.Cell.ID;
    /** The new route, including the source and target points. */
    points: dia.Point[];
    /** `false` if the engine found no route and fell back to a straight line between the ends. */
    isValid: boolean;
}

/** Response posted once the Worker has routed a batch of requests. */
export interface WorkerProcessedResponse {
    type: 'processed';
}

/** Response posted when the Worker fails to initialize (e.g. the engine's WASM module cannot be loaded). */
export interface WorkerErrorResponse {
    type: 'error';
    /** Description of the failure. */
    message: string;
}

/** Any response this Worker may post back to its {@link WorkerProvider}. */
export type WorkerResponse = WorkerReadyResponse | WorkerConnectorChangedResponse | WorkerProcessedResponse | WorkerErrorResponse;

const defaultUpdateDebounceTime = 100;

let session: EngineSession;
let updateDebounceTime = defaultUpdateDebounceTime;
let isUpdateWindowFixed = false;
/** Requests received since the last routing pass, in arrival order. */
const messageQueue: QueueableWorkerRequest[] = [];
/** Timer of the pending {@link flushMessageQueue} call, if one is scheduled. */
let flushTimer: ReturnType<typeof setTimeout> | undefined;
/** Timer of the pending pass that improves the routes the engine left for later. */
let checksTimer: ReturnType<typeof setTimeout> | undefined;

/**
 * Posts a response back to the {@link WorkerProvider} that owns this Worker.
 *
 * @param response - The response to send.
 */
function postResponse(response: WorkerResponse): void {
    postMessage(response);
}

/** Routes every change made since the last call and posts the routes, then `processed`. */
function processTransaction(): void {
    session.route((connectorId, points, isValid) => {
        postResponse({ type: 'connectorChanged', connectorId, points, isValid });
    });
    postResponse({ type: 'processed' });
    // The routes the engine left to improve are caught up on once no pass
    // has run for a moment, so that the passes of a drag come first.
    clearTimeout(checksTimer);
    checksTimer = session.hasChecksDue() ? setTimeout(processTransaction, checksDelay) : undefined;
}

/**
 * Drops every `updateConnector` request that is followed by a
 * `deleteConnector` for the same connector later in the batch: the whole
 * batch is routed once, afterwards, so such an update is dead work. Common
 * while dragging a link end: every pointermove queues an update or a
 * delete for the same connector.
 *
 * @param messages - The batch to compact, in arrival order.
 * @returns The batch without the superseded updates.
 */
function compactMessages(messages: QueueableWorkerRequest[]): QueueableWorkerRequest[] {
    const lastDeleteIndex = new Map<dia.Cell.ID, number>();
    messages.forEach((message, index) => {
        if (message.type === 'deleteConnector') {
            lastDeleteIndex.set(message.connectorId, index);
        }
    });
    if (lastDeleteIndex.size === 0) return messages;

    return messages.filter((message, index) => {
        if (message.type !== 'updateConnector') return true;
        const deleteIndex = lastDeleteIndex.get(message.connector.id);
        return deleteIndex === undefined || index > deleteIndex;
    });
}

/**
 * Applies a single queued request to the engine, without routing.
 *
 * @param message - The request to apply.
 */
function handleQueuedMessage(message: QueueableWorkerRequest): void {
    switch (message.type) {
        case 'updateShape': {
            session.setShape(message.shape);
            break;
        }
        case 'updateConnector': {
            session.setConnector(message.connector);
            break;
        }
        case 'deleteShape': {
            session.deleteShape(message.shapeId);
            break;
        }
        case 'deleteConnector': {
            session.deleteConnector(message.connectorId);
            break;
        }
        case 'sync': {
            session.replaceAll(message.shapes, message.connectors);
            break;
        }
    }
}

/** Applies every currently queued request, then routes the whole batch in a single pass. */
function flushMessageQueue(): void {
    flushTimer = undefined;
    const messages = messageQueue.splice(0, messageQueue.length);
    if (messages.length === 0) return;

    compactMessages(messages).forEach(handleQueuedMessage);
    processTransaction();
}

/**
 * Queues a request and (re)starts the debounce timer, so that a burst of
 * requests (e.g. shape updates while dragging an element) is routed once,
 * `updateDebounceTime` after its last request. With a fixed window the
 * timer is only started by the first request of a batch, so a long burst
 * is routed every `updateDebounceTime`.
 *
 * @param message - The request to queue.
 */
function enqueueMessage(message: QueueableWorkerRequest): void {
    messageQueue.push(message);
    if (isUpdateWindowFixed && flushTimer !== undefined) return;
    clearTimeout(flushTimer);
    flushTimer = setTimeout(flushMessageQueue, updateDebounceTime);
}

/**
 * Loads the selected engine and creates the router used for the lifetime
 * of this Worker, then posts a `ready` response.
 *
 * @param options - Configuration for the router, and the engine to run it on.
 */
async function handleInit(options: WorkerInitOptions): Promise<void> {
    const router = await createEngineRouter(options.engine, options.libavoidFilePath);
    session = new EngineSession(router, options);
    updateDebounceTime = options.updateDebounceTime ?? defaultUpdateDebounceTime;
    isUpdateWindowFixed = options.isUpdateWindowFixed ?? false;

    postResponse({ type: 'ready' });
}

/**
 * Entry point for every message posted to this Worker by its
 * {@link WorkerProvider}. `init` is handled immediately; every other
 * request is queued and routed in a debounced batch, unless
 * `updateDebounceTime` is `0`, in which case it is routed immediately.
 *
 * @param evt - The message event carrying a {@link WorkerRequest}.
 */
onmessage = (evt: MessageEvent<WorkerRequest>) => {
    const message = evt.data;

    if (message.type === 'init') {
        handleInit(message.options).catch((error: unknown) => {
            postResponse({
                type: 'error',
                message: error instanceof Error ? error.message : String(error)
            });
        });
        return;
    }

    if (updateDebounceTime === 0) {
        handleQueuedMessage(message);
        processTransaction();
    } else {
        enqueueMessage(message);
    }
};
