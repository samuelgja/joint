import initEngine from '../generated/wasm/engine.js';

let loadPromise: Promise<void> | null = null;
let memory: WebAssembly.Memory | null = null;

/**
 * Turns base64 text into the bytes it encodes.
 *
 * @param text - The base64 text.
 * @returns The decoded bytes.
 */
function decodeBase64(text: string): Uint8Array {
    const binary = atob(text);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index++) {
        bytes[index] = binary.charCodeAt(index);
    }
    return bytes;
}

/**
 * The binary that ships inside the library, as text. Imported on demand, so
 * that an application which serves the `.wasm` file does not download it.
 *
 * @returns The bytes of the engine's WASM binary.
 */
async function embeddedBinary(): Promise<Uint8Array> {
    const { engineBinaryBase64 } = await import('../generated/wasm/engineBinary.js');
    return decodeBase64(engineBinaryBase64);
}

/**
 * Instantiates the engine from the `.wasm` file next to the library's
 * modules, falling back on the embedded binary when that file cannot be
 * fetched (a bundler that did not copy it, a page opened from disk).
 *
 * The file comes first because a fetched response is compiled while it
 * downloads (`WebAssembly.instantiateStreaming`) and browsers cache the
 * compiled code of such modules, while the embedded binary has to be
 * downloaded and parsed as JavaScript, decoded and then compiled in one go.
 *
 * @returns The engine's exports.
 */
async function instantiateShippedBinary(): Promise<Awaited<ReturnType<typeof initEngine>>> {
    try {
        return await initEngine({ module_or_path: new URL('../generated/wasm/engine_bg.wasm', import.meta.url) });
    } catch {
        return initEngine({ module_or_path: embeddedBinary() });
    }
}

/**
 * Loads the engine's WASM module into the current thread. Safe to call
 * multiple times - subsequent calls return the same in-flight/resolved
 * promise. A failed load is not remembered, so it can be retried.
 *
 * @param filePath - Path to the engine's WASM binary. Defaults to the binary that ships with the library.
 * @returns A promise that resolves once the module has loaded.
 */
export function loadEngine(filePath?: string): Promise<void> {
    if (!loadPromise) {
        const loading = filePath === undefined ? instantiateShippedBinary() : initEngine({ module_or_path: filePath });
        loadPromise = loading.then(
            (engine) => {
                memory = engine.memory;
            },
            (error: unknown) => {
                loadPromise = null;
                throw error;
            }
        );
    }
    return loadPromise;
}

/**
 * A view of `length` numbers at `address` in the engine's memory. Data
 * moves between JavaScript and the engine through such views, without
 * being copied or serialized.
 *
 * The view is only good until the next call into the engine: the engine's
 * memory may grow, which detaches every view of it. Create it, use it,
 * drop it. For the same reason the address is taken as an argument: the
 * call that asks the engine for it has returned before the memory is
 * looked at here.
 *
 * @param address - Where the numbers start, as the engine reported it.
 * @param length - How many numbers there are.
 * @returns The view.
 * @throws If the engine has not been loaded (see {@link loadEngine}).
 */
export function viewEngineMemory(address: number, length: number): Float64Array {
    if (!memory) {
        throw new Error('The routing engine is not loaded. Call loadAvoidRouter() first.');
    }
    return new Float64Array(memory.buffer, address, length);
}
