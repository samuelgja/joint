# Glossary

**Record**
The plain data of one cell (id, type, position, attrs, …). A record is immutable: a change
produces a new record, and two records are the same only when they are the same reference.
_Avoid_: model data, attributes snapshot

**Cell**
The stable object (`dia.Cell`, `dia.Element`, `dia.Link`) through which views, plugins and
application code read and update one record. A cell holds the current record; it is not the data.
_Avoid_: model (when the data is meant)

**Updater**
A function given to a setter instead of a value. It receives the current value and returns the
next one, as with React's `setState(prev => next)`.

**Graph-owned container**
The default: the graph keeps the array of cells itself and may change that array in place.
The records in it are still immutable.

**App-owned container**
The application keeps the array of records and supplies it through `getCells`. The array is
immutable: a new array means a change, the same array means no change. The graph keeps only
indexes over it and hands every edit back as a new array.
_Avoid_: controlled graph (overloaded with React's controlled components)

**Defaults**
The values a cell type supplies for keys its record does not set. Defaults are shared by every
cell of the type and never copied into each record.
