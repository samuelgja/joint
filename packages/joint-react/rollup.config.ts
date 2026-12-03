import { createRollupConfig } from './scripts/create-rollup-config';

export default createRollupConfig({
  entries: ['src/index.ts', 'src/internal.ts', 'src/server.ts'],
  cssEntries: ['src/css/styles.css'],
  external: [
    'react',
    'react-dom',
    'use-sync-external-store',
    '@joint/core',
    '@joint/ssr',
    '@joint/ssr/install',
    '@joint/ssr/flag',
    '@joint/layout-directed-graph',
  ],
});
