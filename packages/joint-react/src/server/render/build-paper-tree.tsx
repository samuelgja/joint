import { setupServerPaper, collectCellContents } from './build-paper';
import { hostChildrenToReact } from './dom-to-react';
import type {
  ServerPaperRenderOptions,
  ServerPaperRenderResult,
} from '../../utils/server-paper-renderer';

export function buildPaperReactTree(options: ServerPaperRenderOptions): ServerPaperRenderResult {
  const setup = setupServerPaper(options);
  try {
    const contents = collectCellContents(setup, options);
    const tree = hostChildrenToReact(setup.host, contents);
    return { tree, width: setup.width, height: setup.height };
  } finally {
    // Full teardown: clears mvc.views, disconnects MutationObserver, detaches
    // CellView/LayerView listeners on external graphs, and removes the host DOM.
    setup.paper.remove();
    setup.host.remove();
  }
}
