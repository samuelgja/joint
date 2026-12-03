# 0001 — Immutable cell records compared by reference

Status: accepted (major release, `@joint/core` 5.0; JointJS+ and `@joint/react` migrate together)

## Context

Profiles of dense diagrams (1,000 nodes, 7,496 links) put most of the gap to React Flow in
scripting, not rendering: deep merging of shape defaults into every cell (42–51 ms), deep
equality in `set`, deep copies in `prop`, and `@joint/react` keeping a second copy of the graph
(its projection) in sync. Style, layout and paint cost the same in both libraries.

## Decision

- A cell's data is an immutable **record**. A change creates a new record and changes are
  detected by reference (`Object.is`), as in React. A new object is a change even when equal.
- Writes copy only the path they change; untouched branches are shared. Shape defaults are
  shared (and frozen), never deep-copied into each record.
- Setters accept a value or an **updater** (`prev => next`). Updaters apply to single-target
  setters (`set(key, fn)`, `prop(path, fn)`, `attr(path, fn)`); whole-record inputs
  (`set({…})`, constructors, `syncCells`) store plain values, because records may hold
  functions (e.g. a link router).
- The cells container is graph-owned (mutable array) by default or app-owned through
  `getCells` (immutable array: same reference = no change). The graph produces the next
  array once per outermost batch and hands it to `onChange`.
- `@joint/react` reads graph records directly; there is no projection layer.
- Cells (`dia.Cell` handles) are created lazily, only for cells a view, a plugin or
  `getCell()` needs.

## Consequences

- Breaking: equal-but-new values now fire `change`; in-place writes into records or shared
  defaults throw (frozen) or go unnoticed; `cell.get()` values must be treated as read-only;
  `set(key, fn)` calls `fn`. Plugins relying on deep-equality suppression (CommandManager,
  Inspector, markup guards in record/bpmn2) and in-place writers (shapes-chart) migrate.
- Change detection, defaults and `prop` become O(path) instead of O(record).

## Alternatives rejected

- Keeping deep equality and per-cell default copies behind the old API (compatible, but keeps
  the measured cost).
- Two modes (mutable vs immutable) in one graph: doubles semantics and test surface.
- Records only, no cell objects: would rewrite every view, plugin and custom shape class.
