# JointJS Link Routing Engines Compared

One generated diagram, routed by four engines, with the time each one takes measured in your browser:

- **JointJS built-in** - the `manhattan` (or `rightAngle`) router of `@joint/core`, no extra package.
- **libavoid** - `@joint/router-avoid`: libavoid (C++) compiled to WebAssembly by `libavoid-js`, which drives it through embind objects.
- **libavoid zero-copy** - `@joint/router-avoid-experimental` with `engine: 'libavoid'`: the same C++ library at the same commit, in that package's own WebAssembly build. Shapes and routes are exchanged as numbers in WebAssembly memory, the interface of the Rust engine, and it takes the same options. It routes several times faster than the `libavoid-js` build; that comes from leaving Emscripten's runtime assertions off, not from the buffers (see the package's README).
- **Rust experimental** - `@joint/router-avoid-experimental`: an engine written in Rust, compiled to WebAssembly.

Pick an engine, a graph (grid, scattered, layered or hubs; node count, links per node, seed) and the routing options, and the page routes the graph and reports what it measured. **Run drag test** moves 6 nodes 8 steps out and back and times every step. **Run all engines** does both for each engine and lists them side by side. Nodes can be dragged by hand too.

The settings live in the URL, so a configuration can be shared or reloaded.

## What is measured

Every figure is taken with `performance.now()` around the real work; `src/bench.ts` says next to each one what it covers.

| Figure | Covers |
| --- | --- |
| Engine load | Importing the package, fetching and compiling its engine, starting its Worker. The first load in the page; later ones reuse what the browser cached |
| First route | From asking for routes until every link has one. For the built-in routers, which route while the paper renders: the time spent inside the router |
| Page blocked | The part of that during which the main thread could not respond |
| Routes drawn | First route, render, and the frame that shows the result |
| Reroute (median, p95) | One drag step, from moving the node until the new routes are on the links |
| Reroute and redraw | The above plus repainting the links |
| Links rerouted | Links given a new route per step |
| Bends, length, crossings, links through nodes | Read from the routes the paper drew |

Things to keep in mind when reading them:

- The dev server (`yarn dev`) serves unbundled modules, which inflates **Engine load**. For load times closer to a deployed page run `yarn build && yarn preview`.
- The dev and preview servers send cross-origin isolation headers, which lets the browser read the clock to 0.005 ms. Without them it is rounded to 0.1 ms, and the page prints one decimal less.
- The built-in routers reroute only the links of the node that moved. The avoid engines also reroute the links that the move pushed aside.
- Every node has one input port and one output port, so the links of a node share their ends. libavoid's cost depends on the diagram far more than on its size: measured here, it routes a 60-node grid in under 0.1 s, but needs 1 to 3.5 s for 30 to 40 nodes of the scattered, layered and hub layouts. Which property of those diagrams causes it was not isolated; their links run longer than the grid's.
- So the page asks before running libavoid, in either build, on the main thread above 120 nodes (grid) or 20 nodes (other layouts), and **Run all engines** skips it there. The drag test ends after 10 seconds, or after three steps slower than 0.75 s.

## Setup

Use Yarn to run this demo.

You need the packages it compares to be built. Navigate to the root folder and run:
```bash
yarn install
yarn workspace @joint/router-avoid run build
yarn workspace @joint/router-avoid-experimental run build
```

Building `@joint/router-avoid-experimental` needs the Rust toolchain, and downloads the Emscripten SDK for its libavoid engine; see its `README.md`.

Navigate to this directory, then run:
```bash
yarn dev
```

and open http://localhost:8137/.

## License

The *JointJS* library is licensed under the [Mozilla Public License 2.0](https://github.com/clientIO/joint/blob/master/LICENSE).

Copyright © 2013-2026 client IO

The *Libavoid-js* library is licensed under the [LGPL-2.1 license](https://github.com/Aksem/libavoid-js?tab=LGPL-2.1-1-ov-file#readme). So is *libavoid* itself, which the build of this demo includes a second time, as the `libavoid-engine.wasm` file of `@joint/router-avoid-experimental`.
