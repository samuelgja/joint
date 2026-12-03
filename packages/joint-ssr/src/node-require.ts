import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';

/**
 * Resolves a synchronous `require` for loading optional Node-only peer
 * dependencies (`jsdom`, `happy-dom`, `@napi-rs/canvas`).
 *
 * Tries the consuming application's working directory first, then falls back
 * to the module filename (CJS) or entry script (`process.argv[1]`, ESM/Node)
 * without using `import.meta` so CJS/Jest transforms remain compatible.
 */
export function loadNodeModule<T>(moduleName: string): T {
    const anchors: string[] = [join(process.cwd(), 'noop.js')];
    if (typeof __filename === 'string') {
        anchors.push(__filename);
    }
    if (typeof process !== 'undefined' && typeof process.argv?.[1] === 'string' && process.argv[1] !== '') {
        anchors.push(resolve(process.argv[1]));
    }
    for (const anchor of anchors) {
        try {
            return createRequire(anchor)(moduleName) as T;
        } catch {
            // Try next resolution anchor.
        }
    }
    throw new Error(`Cannot resolve optional module "${moduleName}".`);
}
