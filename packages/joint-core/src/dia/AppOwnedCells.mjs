// An app-owned cells container (`new dia.Graph({}, { getCells, onChange })`).
//
// The application keeps the array of cell records. The array is immutable,
// as React state is: a new array means a change, the same array means none.
// The graph keeps its cells and indexes in step with that array, and hands
// every edit made through the graph back as one new array per outermost batch.

import { result } from '../util/util.mjs';
import { mergeShared } from '../util/immutable.mjs';
import { CELL_MARKER } from './symbols.mjs';

const hasOwn = Object.prototype.hasOwnProperty;

/**
 * Reads the id of a record or a cell model passed in the app's array.
 */
function idOf(cellInit) {
    return cellInit.id;
}

export class AppOwnedCells {

    /**
     * @param {dia.Graph} graph
     * @param {() => Array} getCells - Returns the app's current array of records.
     * @param {(nextCells: Array, changes: Object) => void} [onChange] - Receives
     * the next array after edits made through the graph.
     */
    constructor(graph, getCells, onChange) {
        this.graph = graph;
        this.getCells = getCells;
        this.onChange = onChange || null;
        // The last array the graph is in step with.
        this.acceptedCells = null;
        // id -> the record the graph last accepted for that id.
        this.acceptedRecords = new Map();
        // Edits made through the graph, not yet handed to the app.
        this.pending = null;
        this.isFlushScheduled = false;
        this.isReconciling = false;
        this.listenToGraphEdits();
    }

    listenToGraphEdits() {
        const { graph } = this;
        graph.on('change', (cell) => this.recordChange(cell));
        graph.on('add', (cell) => this.recordAdd(cell));
        graph.on('remove', (cell) => this.recordRemove(cell));
        graph.on('batch:stop', () => {
            if (!graph.hasActiveBatch()) this.flush();
        });
    }

    pendingEdits() {
        if (!this.pending) {
            this.pending = { changed: new Map(), added: new Map(), removed: new Set() };
        }
        return this.pending;
    }

    recordChange(cell) {
        if (this.isReconciling || !cell || !cell[CELL_MARKER]) return;
        const { changed, added } = this.pendingEdits();
        if (added.has(cell.id)) {
            this.scheduleFlush();
            return;
        }
        let keys = changed.get(cell.id);
        if (!keys) changed.set(cell.id, keys = new Set());
        for (const key in cell.changed) keys.add(key);
        this.scheduleFlush();
    }

    recordAdd(cell) {
        if (this.isReconciling || !cell || !cell[CELL_MARKER]) return;
        const { added, removed } = this.pendingEdits();
        removed.delete(cell.id);
        added.set(cell.id, cell);
        this.scheduleFlush();
    }

    recordRemove(cell) {
        if (this.isReconciling || !cell || !cell[CELL_MARKER]) return;
        const { added, changed, removed } = this.pendingEdits();
        added.delete(cell.id);
        changed.delete(cell.id);
        if (this.acceptedRecords.has(cell.id)) removed.add(cell.id);
        this.scheduleFlush();
    }

    // Outside a batch, the edits of one task are handed over together.
    scheduleFlush() {
        if (this.graph.hasActiveBatch() || this.isFlushScheduled) return;
        this.isFlushScheduled = true;
        queueMicrotask(() => {
            this.isFlushScheduled = false;
            if (!this.graph.hasActiveBatch()) this.flush();
        });
    }

    /**
     * Builds the next array once from the pending edits and hands it to the
     * app. The graph is already in step with it, so when the app publishes
     * that same array, `sync()` skips it in O(1).
     */
    flush() {
        const { pending } = this;
        if (!pending) return;
        this.pending = null;
        const { changed, added, removed } = pending;
        if (changed.size === 0 && added.size === 0 && removed.size === 0) return;

        const { graph, acceptedRecords } = this;
        const previousCells = this.acceptedCells || [];
        const nextCells = [];
        const changes = { added: [], changed: [], removed: [] };

        for (const record of previousCells) {
            const id = idOf(record);
            if (removed.has(id)) {
                changes.removed.push(id);
                acceptedRecords.delete(id);
                continue;
            }
            const keys = changed.get(id);
            if (!keys) {
                nextCells.push(record);
                continue;
            }
            if (record[CELL_MARKER]) {
                // The app passed a cell model: the instance stands for the cell.
                nextCells.push(record);
                changes.changed.push(id);
                continue;
            }
            const cell = graph.getCell(id);
            const nextRecord = Object.assign({}, record);
            for (const key of keys) {
                if (hasOwn.call(cell.attributes, key)) {
                    nextRecord[key] = cell.attributes[key];
                } else {
                    delete nextRecord[key];
                }
            }
            acceptedRecords.set(id, nextRecord);
            nextCells.push(nextRecord);
            changes.changed.push(id);
        }
        for (const [id, cell] of added) {
            // A new cell's record is its full attributes, defaults included.
            const record = cell.attributes;
            acceptedRecords.set(id, record);
            nextCells.push(record);
            changes.added.push(id);
        }

        this.acceptedCells = nextCells;
        if (this.onChange) this.onChange(nextCells, changes);
    }

    /**
     * Brings the graph in step with the app's current array.
     * The same array as last time is skipped in O(1). Otherwise every record
     * is compared by reference and only records with a new reference touch
     * their cell.
     */
    sync(options = {}) {
        // Hand pending edits to the app first, so none is lost when the app
        // publishes another array in the same task.
        this.flush();
        const cells = this.getCells();
        if (cells === this.acceptedCells) return;
        if (!Array.isArray(cells)) {
            throw new Error('dia.Graph: getCells() must return an array.');
        }
        const { graph, acceptedRecords } = this;
        const batchName = 'sync-cells';
        this.isReconciling = true;
        graph.startBatch(batchName, options);
        const nextIds = new Set();
        for (const cellInit of cells) {
            const id = idOf(cellInit);
            nextIds.add(id);
            const previousRecord = acceptedRecords.get(id);
            if (previousRecord === cellInit) continue;
            this.syncRecord(cellInit, previousRecord, options);
            acceptedRecords.set(id, cellInit);
        }
        // The app's array is authoritative for links and embeds too, so a
        // removal does not cascade (`replace` skips unembedding and removing
        // connected links and embedded cells).
        const removeOptions = Object.assign({}, options, { replace: true });
        for (const id of Array.from(acceptedRecords.keys())) {
            if (nextIds.has(id)) continue;
            acceptedRecords.delete(id);
            const cell = graph.getCell(id);
            if (cell) graph.removeCell(cell, removeOptions);
        }
        this.acceptedCells = cells;
        this.isReconciling = false;
        graph.stopBatch(batchName, options);
    }

    syncRecord(cellInit, previousRecord, options) {
        const { graph } = this;
        const cell = graph.getCell(idOf(cellInit));
        const isModel = Boolean(cellInit[CELL_MARKER]);
        const hasNewType = cell && cellInit.type !== undefined && cellInit.type !== cell.get('type');
        if (!cell || !previousRecord || isModel || hasNewType) {
            graph._syncCell(cellInit, options);
            return;
        }
        // The record is the source of truth: a key whose reference changed is
        // rebuilt from the type's defaults and the record (never merged into
        // the cell's previous value), and keys the record no longer has are
        // removed. Untouched keys are not written at all.
        const defaults = result(cell, 'defaults') || {};
        const update = {};
        let hasUpdate = false;
        for (const key in cellInit) {
            if (!hasOwn.call(cellInit, key)) continue;
            const value = cellInit[key];
            if (value === previousRecord[key]) continue;
            update[key] = (value !== undefined && hasOwn.call(defaults, key))
                ? mergeShared(defaults[key], value)
                : value;
            hasUpdate = true;
        }
        if (hasUpdate) cell.set(update, options);
        for (const key in previousRecord) {
            if (hasOwn.call(previousRecord, key) && !hasOwn.call(cellInit, key)) {
                cell.unset(key, options);
            }
        }
    }
}
