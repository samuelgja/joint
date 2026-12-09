import type { EngineKind, EngineRouter } from './EngineRouter.mjs';
import { loadEngine } from './loadEngine.mjs';
import { RustEngineRouter } from './RustEngineRouter.mjs';

/** Which engine a provider routes with, and where the engine's binary is. */
export interface EngineSelection {
    /** The engine. Defaults to `'rust'`. */
    engine?: EngineKind;
    /**
     * Path to the WASM binary of the selected engine. The Rust engine
     * defaults to the binary embedded in the library, the libavoid engine
     * to the `libavoid-engine.wasm` file next to the library's modules.
     */
    libavoidFilePath?: string;
}

/**
 * Loads an engine into the current thread, if nothing has yet, and creates
 * an empty router of it. The libavoid engine is imported on demand, so
 * that an application which routes with the Rust engine does not load it.
 *
 * @param kind - The engine. Defaults to the Rust one.
 * @param filePath - Path to the engine's WASM binary. Defaults to the binary that ships with the library.
 * @returns A promise resolving to the router.
 * @throws If `kind` names no engine.
 */
export async function createEngineRouter(kind: EngineKind = 'rust', filePath?: string): Promise<EngineRouter> {
    switch (kind) {
        case 'rust': {
            await loadEngine(filePath);
            return new RustEngineRouter();
        }
        case 'libavoid': {
            const { LibavoidEngineRouter, loadLibavoidEngine } = await import('./LibavoidEngineRouter.mjs');
            await loadLibavoidEngine(filePath);
            return new LibavoidEngineRouter();
        }
        default: {
            // Reached from JavaScript, or with an option that crossed a
            // Worker boundary untyped.
            throw new Error(`Unknown routing engine "${String(kind)}". Expected "rust" or "libavoid".`);
        }
    }
}
