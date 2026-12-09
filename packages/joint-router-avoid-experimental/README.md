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
- libavoid's sources into `.adaptagrams/`, from the commit of [Adaptagrams](https://github.com/Aksem/adaptagrams) that `libavoid-js` 0.5.0 is built from (`4e6a54e`, its tag `v1.0.9`). They are compiled as they are, without patches.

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

### The libavoid engine against libavoid-js

The three engines on a developer laptop under heavy load, CPU milliseconds, the lowest of two runs (one run at 100 shapes):

| Shapes / links | Engine | First route of the diagram | Moving one shape (median) |
|---|---|---|---|
| 25 / 36 | libavoid-js | 169 | 38.0 |
| | libavoid engine | 121 | 10.4 |
| | Rust engine | 18.0 | 1.21 |
| 50 / 73 | libavoid-js | 437 | 263 |
| | libavoid engine | 204 | 36.1 |
| | Rust engine | 25.2 | 2.04 |
| 100 / 141 | libavoid-js | 619 | 432 |
| | libavoid engine | 375 | 111 |
| | Rust engine | 43.9 | 5.28 |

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

How it grows with the diagram: routing a diagram of short links costs the same per link from 200 to 3200 shapes (0.12 to 0.15 ms each as WebAssembly, on a busy laptop). Links that cross the whole diagram cost more the larger it is, because their search passes more obstacles; no exact algorithm for length and bends is known that avoids that.

Known limits:

- WebAssembly runs single-threaded. The `parallel` feature (rayon) is for native builds.
- Moving a shape on a large diagram re-searches the long links whose route might have become shorter, most of which keep their route. The test that picks them is coarse, so their number grows with the diagram.
- Nudging runs over all routes in every transaction, and the grid is rebuilt in every transaction.
- The visibility graph's bit sets take memory quadratic in the number of grid lines.
- A connector that passes through a shape around one of its ends, or whose pin lies outside its shape's buffer, is searched without the obstacle-hugging limit, which is slower.
