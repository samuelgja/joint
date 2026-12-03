import { defineConfig } from 'vite';

// https://vitejs.dev/config/
export default defineConfig({
    build: {
        lib: {
            entry: {
                index: './src/index.ts',
                install: './src/install.ts',
                flag: './src/flag.ts',
            },
        },
        minify: false,
        rollupOptions: {
            external: ['node:module', 'node:path', 'jsdom', 'happy-dom', '@napi-rs/canvas'],
            output: [
                {
                    esModule: true,
                    exports: 'named',
                    format: 'es',
                },
                {
                    exports: 'named',
                    format: 'cjs',
                    interop: 'auto',
                },
            ],
        },
        sourcemap: true,
        target: 'esnext',
    },
});
