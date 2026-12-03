# @joint/ssr

Headless DOM and real SVG geometry shim for running `@joint/core` and `@joint/react` in Node (server-side rendering).

## Usage (vanilla `@joint/core`)

Install an optional DOM peer (`jsdom` or `happy-dom`), and optionally `@napi-rs/canvas` for font-accurate text metrics:

```sh
yarn add @joint/ssr jsdom
# optional: font-exact text measurement
yarn add @napi-rs/canvas
```

Import `@joint/ssr/install` before `@joint/core`:

```ts
import '@joint/ssr/install';
import { dia, shapes } from '@joint/core';

const graph = new dia.Graph({}, { cellNamespace: shapes });
const host = document.createElement('div');
const paper = new dia.Paper({
    el: host,
    model: graph,
    width: 600,
    height: 300,
    async: false,
    cellViewNamespace: shapes,
});

// Add cells, then serialize:
const svgMarkup = paper.svg.outerHTML;
paper.remove();
```

## License

MPL-2.0 — Copyright © 2013-2026 client IO
