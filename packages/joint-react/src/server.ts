/**
 * `@joint/react/server` — enables server-side rendering of `<GraphProvider>` and
 * `<Paper>` in Node (Next.js, React Router SSR, Vite SSR, Express, etc.).
 *
 * Import once at the top of your server entry before anything that evaluates
 * `@joint/core`:
 *
 * ```ts
 * import '@joint/react/server';
 * ```
 */
import '@joint/ssr/install';
import { registerServerPaperRenderer } from './utils/server-paper-renderer';
import { buildPaperReactTree } from './server/render/build-paper-tree';

registerServerPaperRenderer(buildPaperReactTree);

export { installDomShim, isDomShimInstalled, setTextStyleResolver } from '@joint/ssr';
export type {
  DomShimOptions,
  DomProvider,
  ShimWindow,
  ShimWindowFactory,
  TextStyle,
  TextStyleResolver,
} from '@joint/ssr';
