# @joint/router-avoid-experimental

An experimental replacement for the engine behind [`@joint/router-avoid`](../joint-router-avoid): the same `RouterService`, the same API, with the routes computed by an engine written for JointJS in Rust and compiled to WebAssembly instead of by `libavoid-js`.

A second engine can be chosen in its place: libavoid itself, the C++ library `@joint/router-avoid` routes with, in a WebAssembly build of this package's own that is driven through the same number buffers as the Rust engine (see [The libavoid engine](#the-libavoid-engine)).

It is a proof of concept. It is private, not published, and not part of the release tooling.

## Usage

The API is the one of `@joint/router-avoid`; swap the import.

```ts
import { initAvoidRouter } from '@joint/router-avoid-experimental';

const routerService = await initAvoidRouter(graph, {
    shapeBufferDistance: 10,
    idealNudgingDistance: 5,
    // worker: true, to route off the main thread
});
routerService.start();
```

Options beyond the ones of `@joint/router-avoid` at its current release:

| Option | Default | What it does |
|---|---|---|
| `segmentPenalty` | `10` | Cost of a bend, in the units of route length. |
| `nudgeOrthogonalSegmentsConnectedToShapes` | `true` | Spreads the segments that end at a shape, moving link ends along its side; `false` keeps every link end on its port. |
| `nudgeSharedPathsWithCommonEndPoint` | `true` | Spreads routes that share an end; `false` draws them as one line. |
| `nudgeOrthogonalTouchingColinearSegments` | `false` | Also separates segments that only touch end to end. |

| `engine` | `'rust'` | The engine that computes the routes: `'rust'` or `'libavoid'`. |

The three nudging options carry the names of the libavoid settings they stand in for. Every option reaches the routing Worker, and both engines take all of them.

Differences from `@joint/router-avoid`:

- The WASM binary of the Rust engine is fetched from next to the library's ES modules (`@joint/router-avoid-experimental/engine.wasm`, which bundlers such as Vite and webpack copy on their own), so the browser compiles it while it downloads and caches the compiled code. When that file cannot be fetched the library falls back on a copy embedded as text, which is slower to load. Pass `libavoidFilePath` (the option keeps its name so the two packages can be swapped) to load the binary of the engine in use from a URL of your choice. The libavoid engine's binary is never embedded (see [License of the libavoid binary](#license-of-the-libavoid-binary)).
- The routing Worker imports nothing from `@joint/core`, so `dist/esm/providers/Worker.mjs` loads as a module Worker without a bundler.
- `Provider.getAvoidInstance()` throws with either engine: neither runs on `libavoid-js`, so there is no instance of it to hand out.
- The UMD global is `joint.routers.avoidExperimental`, so both packages can be loaded on one page.

### Animated route changes

`transitionConfig` moves links to their new routes in a short animation and routes the changes of a drag at a steady rate. It is applied where routes are written to the graph, so it works the same with either engine, on the main thread and in the Worker.

```ts
initAvoidRouter(graph, {
    transitionConfig: { debounce: 100, duration: 150, easing: (progress) => progress }
});
```

- `debounce` (default `100`): milliseconds changes are collected before they are routed in one pass. The window opens with the first change and is not extended, so a drag is routed every `debounce` milliseconds. Replaces the Worker's `debounceTime`.
- `duration` (default `150`): milliseconds a link takes to reach its new route. `0` puts it there at once.
- `easing` (default ease-out cubic): maps elapsed share to travelled share, both `0` to `1`.

While a link waits for its route it keeps the one it has, with its end segments bent to follow the moving elements, instead of the `rightAngle` placeholder. Every frame of a transition is an orthogonal route: both routes are written as the coordinate each segment runs to, padded with segments of no length to the same shape, and those coordinates are interpolated. Without `transitionConfig` nothing changes: every route is applied as soon as it is known.

## Layout

```
engine/            the Rust crate: the routing engine, its tests and a native benchmark
engine-libavoid/   the libavoid engine: a C++ wrapper around libavoid's public API
  .emsdk/          the Emscripten SDK, downloaded by the build, not in git
  .adaptagrams/    libavoid's sources, downloaded by the build, not in git
src/               the TypeScript library
  engine/          the two engines behind one interface, and the session that drives them
  providers/       main-thread provider and the routing Worker
  generated/       build output, not in git
    wasm/          the Rust engine compiled to WebAssembly, with its bindings and their declarations
    libavoid/      the libavoid engine compiled to WebAssembly, with its license and what it was built from
    shared/        RouterService, Provider and WorkerProvider, copied from @joint/router-avoid
test/              browser tests (QUnit/Karma)
bench/             the engines against libavoid-js, on the same diagrams
scripts/           build steps
```

`RouterService` and the provider contract do not depend on the engine underneath, so they are not forked: `scripts/copy-shared.mjs` copies them from `@joint/router-avoid` at build time. Whatever that package's service does, this one does.

### How JavaScript and the engine talk

Only numbers cross the boundary, and bulk data does not cross it at all. `EngineSession` writes shapes, pins and connector ends straight into the engine's memory through a `Float64Array` view, and reads routes back the same way; a whole diagram goes in with two calls. The layout of those numbers is documented in `engine/src/wasm.rs`.

`EngineSession` does not know which engine it drives. It talks to an `EngineRouter` (`src/engine/EngineRouter.mts`), which `RustEngineRouter` and `LibavoidEngineRouter` implement over their binaries; `createEngineRouter()` loads the one that was asked for.

A view of WebAssembly memory dies when that memory grows. Each engine router creates its views after the call that produced the address has returned (`viewEngineMemory()` in `src/engine/loadEngine.mts` for the Rust engine, `viewMemory()` in `src/engine/LibavoidEngineRouter.mts` for libavoid), and none is kept between calls.

### The libavoid engine

```ts
const routerService = await initAvoidRouter(graph, { engine: 'libavoid' });
```

`engine-libavoid/wrapper.cpp` exposes libavoid as a dozen plain C functions that mirror the methods of the Rust engine's `Router`, with the same layout of numbers in and out. There is no embind and no JavaScript glue: the build is a standalone WebAssembly module, instantiated by `LibavoidEngineRouter.mts`, which runs on the main thread, in a module Worker and in Node. libavoid is configured as `@joint/router-avoid` configures it, and this package's options are set on the libavoid parameters and options of the same names.

The engine reports routes as the Rust engine does: a connector is reported when it or one of its shapes was set again, as well as when libavoid gave it another route, and a connector whose shape is missing is reported without a route. The two engines do not route alike: libavoid routes more of the diagram again after a change, and a tie between routes of equal cost can fall the other way.

The engine is loaded on demand. Its loader is a module of its own behind a dynamic `import()`, and its binary is a separate file, fetched only when `engine: 'libavoid'` is asked for; a page that stays on the Rust engine downloads neither.

#### License of the libavoid binary

libavoid is licensed under the LGPL, version 2.1 or later, and `libavoid-engine.wasm` contains it: the binary is built from libavoid's unmodified sources and `wrapper.cpp`, and is distributed under that license. That is why it is never embedded in this package's bundles, which are under the MPL-2.0: it stays a file of its own that can be replaced with another build of the library. What to serve, and how:

- The files are `dist/esm/generated/libavoid/libavoid-engine.wasm` (exported as `@joint/router-avoid-experimental/libavoid-engine.wasm`) and `LICENSE.LGPL` next to it. Ship the license text with the binary. `libavoid-engine.json` records the sources, the compiler and the flags the binary was built from.
- The ES modules look for the binary next to themselves, which bundlers such as Vite and webpack resolve and copy on their own.
- The UMD bundle cannot locate it. Pass its URL as `libavoidFilePath`, which is also how to serve it from anywhere else. Unlike the Rust engine, there is no embedded copy to fall back on: when the file cannot be fetched, `initAvoidRouter()` rejects.

### How routes are spread apart

Routes that share a stretch are ordered so that they do not cross and then placed side by side, `idealNudgingDistance` apart:

- The free middle segment of a Z shape is centered in its corridor. Segments that run down the same corridor are gathered on one line first, so that they form one ordered bundle instead of each taking its own middle and crossing the others.
- Where a corridor is too narrow for every gap, the gaps on the chain that does not fit are cut down, the widest first, to one common width: the routes squeezed through it stay evenly spaced, and no other bundle loses its spacing.
- `nudgeOrthogonalTouchingColinearSegments` moves apart segments that meet end to end on one line, and only those.

## Building

Requires the Rust toolchain pinned in `engine/rust-toolchain.toml` (installed by `rustup` on first use), the `wasm32-unknown-unknown` target, and `wasm-bindgen-cli` in the version pinned in `engine/Cargo.toml`:

```sh
rustup target add wasm32-unknown-unknown
cargo install wasm-bindgen-cli --version 0.2.130 --locked
```

```sh
yarn build          # everything below, in order
yarn build:wasm     # engine/ -> src/generated/wasm
yarn build:libavoid # engine-libavoid/ -> src/generated/libavoid
yarn build:shared   # @joint/router-avoid -> src/generated/shared
yarn build:esm      # src/ -> dist/esm
yarn build:umd      # dist/esm -> dist/umd
```

The libavoid engine needs nothing installed beyond `git` and, for its first build, Python 3.10 or newer. `scripts/build-libavoid.mjs` downloads what it compiles with into `engine-libavoid/`, and touches nothing outside it:

- the Emscripten SDK 7.0.0 into `.emsdk/` (about 2 GB on disk, several minutes), which from then on brings its own Python;
- libavoid's sources into `.adaptagrams/`, from the commit of [Adaptagrams](https://github.com/Aksem/adaptagrams) that the master branch of `libavoid-js` is built from (`bfc4a8d`, its tag `v2.0.0`; `libavoid-js` 0.5.0 was built from `v1.0.9`). They are compiled as they are, without patches.

Both versions are constants at the top of the script. The first build also compiles Emscripten's system libraries and takes a few minutes; after that the step is skipped while `wrapper.cpp`, the pinned versions and the compiler flags are the ones the binary on disk was built from.

## Testing

```sh
yarn test           # both of the below
yarn test:engine    # cargo test: unit tests, scenes recorded from libavoid, invariants on random diagrams
yarn test:service   # builds, then runs the browser tests
yarn lint           # eslint, cargo fmt --check, cargo clippy
```

The browser run executes the test suite of `@joint/router-avoid`, unchanged, against this package (see `karma.conf.js` and `test/routerAvoidSuite.js`), followed by this package's own tests: the routes, the routing Worker, the session's bookkeeping. This package's own tests run against both engines in one go. The suite of `@joint/router-avoid` runs on one engine per run, the Rust engine unless `TEST_ENGINE=libavoid` is set; `yarn test:service` does both runs.

`engine/tests/libavoid_parity.rs` holds scenes with the routes libavoid gave for them. Two of them differ from libavoid by a tie between routes of equal cost; they are marked in the file.

## Benchmark

```sh
yarn bench                  # libavoid-js and the Rust engine
yarn bench 50,100,250       # shapes per diagram
BENCH_ENGINES=libavoid,libavoidZeroCopy,experimental yarn bench 25,50,100    # with the libavoid engine
cd engine && cargo run --release --example bench -- 50,100,250    # the engine natively
```

Every measurement runs in its own process, on diagrams from one seeded generator shared by the JavaScript and the Rust benchmarks. The times are CPU time of the process, not wall-clock time, so that a busy machine does not skew them. `BENCH_ENGINES` picks the engines (`libavoid` is `libavoid-js`, `libavoidZeroCopy` this package's libavoid engine, `experimental` the Rust engine), `BENCH_RUNS` the repetitions and `BENCH_TIMEOUT_SECONDS` the limit per measurement; libavoid needs minutes above 250 shapes, so leave it out of larger runs.

One run on a developer laptop under load, 250 shapes and 354 links, CPU milliseconds:

| | First route of the diagram | Moving one shape (median) |
|---|---|---|
| libavoid-js | 3842 | 4932 |
| this engine | 215 | 28.5 |

libavoid reroutes all 354 links on every move; this engine rerouted 12.8 on average. The routes are as good: 820 bends against libavoid's 823, with 0.2% more length. Those numbers are from before the search was limited to obstacle-hugging routes, which made this engine faster again; rerun the benchmark for current ones.

### Moving a shape, with and without ports

The drag test of the demo (`examples/libavoid-compares`): the Rust engine in Chrome on the main thread, a scattered diagram with two links per node, one node dragged in 96 steps, median time of a step in milliseconds. "Ports" has every link leave the right side of a node and enter the left side of another.

| Nodes / links | Without ports | With ports | With ports, before the changes listed under [The engine](#the-engine) |
|---|---|---|---|
| 40 / 80 | 0.49 | 0.70 | 0.88 |
| 150 / 300 | 1.77 | 1.90 | 6.25 |
| 600 / 1200 | 10.8 | 13.9 | not measured in the demo |

The engine alone, compiled natively, on the 600-node diagram with ports: 181 to 196 ms per step before, 36 to 40 ms after, on a busy laptop.

### The libavoid engine against libavoid-js

The three engines on a developer laptop under heavy load, CPU milliseconds, the lowest of two runs (one run at 100 shapes):

| Shapes / links | Engine | First route of the diagram | Moving one shape (median) |
|---|---|---|---|
| 25 / 36 | libavoid-js 0.5.0 | 155 | 34.7 |
| | libavoid-js with the fix of [#51](https://github.com/Aksem/libavoid-js/issues/51) | 116 | 8.15 |
| | libavoid engine | 84.3 | 9.28 |
| | Rust engine | 9.83 | 1.40 |
| 50 / 73 | libavoid-js 0.5.0 | 391 | 246 |
| | libavoid-js with the fix of #51 | 248 | 25.2 |
| | libavoid engine | 185 | 30.7 |
| | Rust engine | 14.4 | 1.52 |
| 100 / 141 | libavoid-js 0.5.0 | 540 | 377 |
| | libavoid-js with the fix of #51 | 186 | 47.7 |
| | libavoid engine | 294 | 80.5 |
| | Rust engine | 40.7 | 3.31 |

`libavoid-js` 0.5.0 throws C++ exceptions with a JavaScript stack trace each, which makes it 2 to 7 times slower than 0.4.5 ([libavoid-js#51](https://github.com/Aksem/libavoid-js/issues/51)). The fix is on its master branch and not released yet, so this repository installs a build of that branch (commit `f9f8f8d`) in place of 0.5.0: `vendor/libavoid-js-f9f8f8d.tgz`, through `resolutions` in the root `package.json`. Remove both once a release has the fix. The rows of 0.5.0 above were measured before that, the rows of the fix after. The rows of the libavoid engine were measured while it was built from libavoid of Adaptagrams `v1.0.9`, which is older than what the fixed `libavoid-js` is built from and why that one is ahead at 100 shapes; the engine is now built from the same `v2.0.0` and has not been measured again.

The two libavoid builds give the same routes, to the bend and to the pixel of length (93 bends at 25 shapes, 169 at 50, 320 at 100), and both report every link on every move, where the Rust engine reported 6 to 9.

The gain over `libavoid-js` does not come from the number buffers. `libavoid-js` 0.5.0 is compiled with Emscripten's runtime assertions on (`-sASSERTIONS=1`), and this package's build leaves them off; everything else is the same: the sources, the compiler, `-O3 -flto`, and libavoid's own assertions, which stay on in both. Measured with the wrapper of this package compiled three more ways, moving one shape on the 25-shape diagram:

| Build of `wrapper.cpp` and libavoid | Median, CPU ms |
|---|---|
| this package's binary: standalone, no assertions of Emscripten's | 11 to 12 |
| with Emscripten's JavaScript runtime, no assertions of Emscripten's | 11 to 12 |
| with Emscripten's JavaScript runtime and `-sASSERTIONS=1` | 42 to 44 |
| `libavoid-js`: embind, `-sASSERTIONS=1` | 38 |

At these sizes the time goes into routing, and how the diagram and the routes cross the boundary does not show in it. What the buffers do give is one interface for both engines, a binary without JavaScript glue, and no per-object calls or handles to release on the JavaScript side.

The binary is 400 kB, 152 kB gzipped, with a loader of 2.5 kB; `libavoid-js` 0.5.0 ships 476 kB of WebAssembly and about 60 kB of JavaScript glue.

`examples/libavoid-compares` shows the same comparison in the browser, with the built-in JointJS routers alongside.

## The engine

`engine/src/lib.rs` describes the stages; each module names the papers it implements. In short:

1. `grid`: the orthogonal visibility graph of the obstacles, kept implicitly as bit sets.
2. `search`: A* over that graph for the cheapest route by length and bends. It looks for obstacle-hugging routes only (Marriott, Stuckey, Wybrow, ["Seeing Around Corners"](https://doi.org/10.1007/978-3-662-44043-8_4), Diagrams 2014), of which there is one per way of passing the obstacles, and its heuristic counts the bends still needed with a flood from both ends.
3. `nudge`: ordering and spacing of routes that share a stretch.
4. `router`: keeps routes between transactions and reroutes only the connectors a change can affect.

What a transaction does with a connector none of whose shapes changed:

- Its route is kept when no new obstacle lies across it and no place an obstacle left could hold a cheaper one.
- When a place an obstacle left could hold a cheaper route, the search only looks for a route that is cheaper than the kept one and passes through such a place, and gives up on every state that cannot lead to one. The kept route stays unless one is found, so a route never changes to another of the same cost.
- The search of a connector starts in a window as wide as the one its last search needed, instead of growing it again from the smallest.
- The heuristic knows that a route cannot cross the shapes at its own ends: with a pin on the far side of a shape, it counts the way around the shape. Without that, the search of a link between ports spent most of its time on routes that had to turn back.
- Nudging remembers the free channel around every segment, and measures again only the channels a changed shape lies along.

How it grows with the diagram: routing a diagram of short links costs the same per link from 200 to 3200 shapes (0.12 to 0.15 ms each as WebAssembly, on a busy laptop). Links that cross the whole diagram cost more the larger it is, because their search passes more obstacles; no exact algorithm for length and bends is known that avoids that.

Known limits:

- WebAssembly runs single-threaded. The `parallel` feature (rayon) is for native builds.
- Moving a shape on a large diagram can shorten long links all over it, and each of those has to be checked with a search that nearly always keeps the route. A transaction in which shapes changed checks 4 of them and leaves the rest for the following transactions; 50 ms after the last routing pass the providers run passes of 16 checks until none is left. Until then a link far from the moved shape may be a valid route that is not the cheapest one. New links, links of the moved shape and blocked links never wait.
- Nudging orders and places all routes in every transaction, and the grid is rebuilt in every transaction. Both grow with the diagram.
- The visibility graph's bit sets take memory quadratic in the number of grid lines.
- A connector that passes through a shape around one of its ends, or whose pin lies outside its shape's buffer, is searched without the obstacle-hugging limit, which is slower.
