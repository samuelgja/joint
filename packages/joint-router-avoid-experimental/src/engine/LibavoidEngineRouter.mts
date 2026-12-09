import type { EngineRouter, EngineRouterSettings } from './EngineRouter.mjs';

/**
 * What the libavoid engine's WASM module exports: the functions of
 * `engine-libavoid/wrapper.cpp`, which mirror the methods of the Rust
 * engine's router. A router is named by its address.
 */
interface LibavoidEngineExports {
    readonly memory: WebAssembly.Memory;
    /** Runs the module's static initializers. Called once, right after instantiation. */
    _initialize(): void;
    router_new(): number;
    router_free(router: number): void;
    router_set_options(
        router: number,
        shapeBufferDistance: number,
        idealNudgingDistance: number,
        segmentPenalty: number,
        nudgeOrthogonalSegmentsConnectedToShapes: number,
        nudgeSharedPathsWithCommonEndPoint: number,
        nudgeOrthogonalTouchingColinearSegments: number
    ): number;
    router_input_buffer(router: number, length: number): number;
    router_set_shapes(router: number, count: number): number;
    router_set_connectors(router: number, count: number): number;
    router_move_shape(router: number, id: number, x: number, y: number, width: number, height: number): number;
    router_delete_shape(router: number, id: number): number;
    router_delete_connector(router: number, id: number): number;
    router_clear(router: number): void;
    router_process_transaction(router: number): number;
    router_output_buffer(router: number): number;
}

/** Why a call was refused, by the status the wrapper returned for it. See `Status` in `engine-libavoid/wrapper.cpp`. */
const refusals: readonly string[] = [
    '',
    'the input buffer ends before the data it is said to hold',
    'an id, a count or a bit mask is not an integer in its range',
    'a coordinate, a size or a pin position is not finite',
    'the distances and the segment penalty must be finite and not negative',
    'a pin class id must be an integer from 1 to 2147483645'
];

/** The status of a call that was not refused. */
const accepted = 0;
/** What `router_move_shape()` returns for numbers that are not finite. */
const moveRefused = -1;

/** WASI's error number for a function the host does not have. */
const notSupported = 52;

/**
 * What the module asks of its host. It is built without a file system, so
 * there is little, and nothing libavoid's routes depend on: every call is
 * answered with "not supported", which the C library takes as there being
 * no environment variables, no clock and nowhere to print to.
 */
const imports: WebAssembly.Imports = {
    env: {
        emscripten_notify_memory_growth: () => {
            // Nothing to update: views are created per call, see `viewMemory()`.
        }
    },
    wasi_snapshot_preview1: {
        // libavoid times its transactions, to no effect here.
        clock_time_get: () => notSupported,
        environ_get: () => notSupported,
        environ_sizes_get: () => notSupported,
        // Where a failed assertion of libavoid would be printed, before the module traps.
        fd_close: () => notSupported,
        fd_seek: () => notSupported,
        fd_write: () => notSupported
    }
};

let loadPromise: Promise<void> | null = null;
let engine: LibavoidEngineExports | null = null;

/**
 * The bytes of the engine's WASM binary.
 *
 * @param filePath - Path to the binary. Defaults to the file next to the library's modules.
 * @returns A promise resolving to the bytes.
 * @throws If the file cannot be fetched.
 */
async function fetchBinary(filePath?: string): Promise<ArrayBuffer> {
    // The binary is LGPL-licensed and stays a file of its own: it is never
    // embedded in this library. Bundlers that understand this pattern emit
    // the file; the UMD bundle has no modules to be next to and needs the path.
    const url = filePath ?? new URL('../generated/libavoid/libavoid-engine.wasm', import.meta.url);
    const response = await fetch(url);
    if (!response.ok) {
        throw new Error(`The libavoid engine could not be loaded from ${String(url)}: ${response.status} ${response.statusText}`);
    }
    return response.arrayBuffer();
}

/**
 * Loads the libavoid engine's WASM module into the current thread. Safe
 * to call multiple times - subsequent calls return the same
 * in-flight/resolved promise. A failed load is not remembered, so it can
 * be retried.
 *
 * @param source - Path to the engine's WASM binary, or its bytes. Defaults to `libavoid-engine.wasm` next to the library's modules.
 * @returns A promise that resolves once the module has loaded.
 */
export function loadLibavoidEngine(source?: string | BufferSource): Promise<void> {
    if (!loadPromise) {
        const binary = typeof source === 'object' ? Promise.resolve(source) : fetchBinary(source);
        loadPromise = binary
            .then((bytes) => WebAssembly.instantiate(bytes, imports))
            .then(({ instance }) => {
                // The exports are the ones `scripts/build-libavoid.mjs` builds.
                const loaded = instance.exports as unknown as LibavoidEngineExports;
                loaded._initialize();
                engine = loaded;
            })
            .catch((error: unknown) => {
                loadPromise = null;
                throw error;
            });
    }
    return loadPromise;
}

/**
 * The loaded engine.
 *
 * @returns The exports of the engine's WASM module.
 * @throws If the engine has not been loaded (see {@link loadLibavoidEngine}).
 */
function loadedEngine(): LibavoidEngineExports {
    if (!engine) {
        throw new Error('The libavoid engine is not loaded. Call loadLibavoidEngine() first.');
    }
    return engine;
}

/**
 * A view of `length` numbers at `address` in the engine's memory.
 *
 * The view is only good until the next call into the engine: the engine's
 * memory may grow, which detaches every view of it. For the same reason
 * the address is taken as an argument: the call that asks the engine for
 * it has returned before the memory is looked at here.
 *
 * @param address - Where the numbers start, as the engine reported it.
 * @param length - How many numbers there are.
 * @returns The view.
 */
function viewMemory(address: number, length: number): Float64Array {
    return new Float64Array(loadedEngine().memory.buffer, address, length);
}

/**
 * Throws if the engine refused a call.
 *
 * @param status - What the call returned.
 * @throws If `status` is not the one of an accepted call.
 */
function assertAccepted(status: number): void {
    if (status !== accepted) {
        throw new Error(`The libavoid engine refused its input: ${refusals[status] ?? `status ${status}`}.`);
    }
}

/**
 * A router of the libavoid engine: libavoid behind the interface of the
 * Rust engine's router. The engine must be loaded (see
 * {@link loadLibavoidEngine}) before a router is created.
 */
export class LibavoidEngineRouter implements EngineRouter {
    private readonly engine = loadedEngine();
    /** Where the router is in the engine's memory. */
    private readonly router = this.engine.router_new();

    setOptions(settings: EngineRouterSettings): void {
        assertAccepted(this.engine.router_set_options(
            this.router,
            settings.shapeBufferDistance,
            settings.idealNudgingDistance,
            settings.segmentPenalty,
            Number(settings.nudgeOrthogonalSegmentsConnectedToShapes),
            Number(settings.nudgeSharedPathsWithCommonEndPoint),
            Number(settings.nudgeOrthogonalTouchingColinearSegments)
        ));
    }

    input(length: number): Float64Array {
        // The view is created after the call that makes room for it, which
        // may grow the engine's memory.
        return viewMemory(this.engine.router_input_buffer(this.router, length), length);
    }

    setShapes(count: number): void {
        assertAccepted(this.engine.router_set_shapes(this.router, count));
    }

    setConnectors(count: number): void {
        assertAccepted(this.engine.router_set_connectors(this.router, count));
    }

    moveShape(id: number, x: number, y: number, width: number, height: number): boolean {
        const result = this.engine.router_move_shape(this.router, id, x, y, width, height);
        if (result === moveRefused) {
            throw new Error('The libavoid engine refused its input: the position and size of a shape must be finite.');
        }
        return result === 1;
    }

    deleteShape(id: number): boolean {
        return this.engine.router_delete_shape(this.router, id) === 1;
    }

    deleteConnector(id: number): boolean {
        return this.engine.router_delete_connector(this.router, id) === 1;
    }

    clear(): void {
        this.engine.router_clear(this.router);
    }

    processTransaction(): Float64Array {
        const outputLength = this.engine.router_process_transaction(this.router);
        return viewMemory(this.engine.router_output_buffer(this.router), outputLength);
    }

    hasChecksDue(): boolean {
        // libavoid routes everything a change affects in the transaction itself.
        return false;
    }

    free(): void {
        this.engine.router_free(this.router);
    }
}
