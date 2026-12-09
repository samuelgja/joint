import { defineConfig } from 'vite';

const PORT = 8137;

// Cross-origin isolation gives `performance.now()` its full resolution
// (5 microseconds instead of 100), which the per-step timings need.
const ISOLATION_HEADERS = {
    'Cross-Origin-Opener-Policy': 'same-origin',
    'Cross-Origin-Embedder-Policy': 'credentialless'
};

export default defineConfig({
    server: {
        port: PORT,
        strictPort: true,
        headers: ISOLATION_HEADERS
    },
    preview: {
        port: PORT,
        strictPort: true,
        headers: ISOLATION_HEADERS
    },
    optimizeDeps: {
        // libavoid-js finds its `.wasm` file next to its own module
        // (`new URL('libavoid.wasm', import.meta.url)`). Pre-bundling would
        // move the module away from the file.
        exclude: ['libavoid-js']
    },
    worker: {
        // The routing Workers import their engine on demand, which the
        // default `iife` Worker format cannot express.
        format: 'es'
    },
    build: {
        target: 'es2022'
    }
});
