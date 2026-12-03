// Structural-sharing helpers for immutable cell records.
//
// None of these functions mutate their inputs. Each returns the original
// reference when the update produces no new value, so callers can detect
// changes with a reference comparison instead of a deep equality check.

const hasOwn = Object.prototype.hasOwnProperty;

/**
 * A plain object or an object created with a `null` prototype.
 * Arrays, class instances, DOM nodes and functions are treated as values.
 */
export function isPlainRecord(value) {
    if (value === null || typeof value !== 'object') return false;
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
}

function shallowCopy(value) {
    return Array.isArray(value) ? value.slice() : Object.assign({}, value);
}

/** Keys that would write to an object's prototype (prototype pollution). */
function isUnsafeKey(key) {
    return String(key) === '__proto__';
}

// Only numeric keys create arrays; callers turn numeric segments of string
// paths into numbers first (see `cell.prop()`).
function isArrayIndexKey(key) {
    return typeof key === 'number' && Number.isFinite(key);
}

/**
 * Merges `source` into `target` the way `util.merge` does (plain objects and
 * arrays are merged key by key, `undefined` source values are skipped), but
 * shares every branch the source does not touch and never copies the source.
 *
 * `customizer(targetValue, sourceValue, key)` is called for every property,
 * like the `customizer` of `util.merge` and the `cellMergeStrategy` config
 * hooks; a return value other than `undefined` replaces the default merge.
 */
export function mergeShared(target, source, customizer) {
    if (source === undefined) return target;
    const isSourceArray = Array.isArray(source);
    if (!isSourceArray && !isPlainRecord(source)) return source;
    const isTargetMergeable = isSourceArray
        ? Array.isArray(target)
        : isPlainRecord(target);
    if (!isTargetMergeable) {
        // Nothing to merge into: the source becomes the value. It is shared,
        // not copied, because records are immutable.
        return source;
    }
    let result = target;
    for (const key in source) {
        if (!hasOwn.call(source, key) || isUnsafeKey(key)) continue;
        const sourceValue = source[key];
        if (sourceValue === undefined) continue;
        const targetValue = target[key];
        const merged = mergeProperty(targetValue, sourceValue, key, target, customizer);
        if (merged === targetValue && (merged !== undefined || hasOwn.call(target, key))) continue;
        if (result === target) result = shallowCopy(target);
        result[key] = merged;
    }
    return result;
}

/**
 * Merges one property value: the customizer decides first, then the default
 * `mergeShared` rules apply.
 */
export function mergeProperty(targetValue, sourceValue, key, parent, customizer) {
    if (customizer) {
        const customized = customizer(targetValue, sourceValue, key, parent);
        if (customized !== undefined) return customized;
    }
    return mergeShared(targetValue, sourceValue, customizer);
}

/**
 * Returns a copy of `target` with `value` stored at `path`, copying only the
 * containers along the path. Missing containers are created as arrays when
 * the next key is an array index and as objects otherwise.
 * Returns `target` unchanged when the stored value is already identical.
 */
export function setIn(target, path, value, startIndex = 0) {
    if (startIndex >= path.length) return value;
    const key = path[startIndex];
    if (isUnsafeKey(key)) return target;
    const container = (target !== null && typeof target === 'object')
        ? target
        : (isArrayIndexKey(key) ? [] : {});
    const current = container[key];
    const next = setIn(current, path, value, startIndex + 1);
    if (next === current && container === target && hasOwn.call(container, key)) return target;
    const copy = container === target ? shallowCopy(container) : container;
    copy[key] = next;
    return copy;
}

/**
 * Like `setIn`, but merges `value` into the existing value at `path` with
 * `mergeShared` instead of replacing it (the `cell.prop(path, value)` rules).
 */
export function mergeIn(target, path, value, customizer, startIndex = 0) {
    if (startIndex >= path.length) return mergeShared(target, value, customizer);
    const key = path[startIndex];
    if (isUnsafeKey(key)) return target;
    const container = (target !== null && typeof target === 'object')
        ? target
        : (isArrayIndexKey(key) ? [] : {});
    const current = container[key];
    const next = (startIndex === path.length - 1)
        ? (value === undefined ? current : mergeProperty(current, value, key, container, customizer))
        : mergeIn(current, path, value, customizer, startIndex + 1);
    if (next === current && container === target && (next !== undefined || hasOwn.call(container, key))) return target;
    const copy = container === target ? shallowCopy(container) : container;
    copy[key] = next;
    return copy;
}

/**
 * Returns a copy of `target` without the value at `path`, copying only the
 * containers along the path. Array items are deleted (leaving a hole), as
 * `util.unsetByPath` does. Returns `target` when there is nothing to remove.
 */
export function unsetIn(target, path, startIndex = 0) {
    if (target === null || typeof target !== 'object') return target;
    const key = path[startIndex];
    if (isUnsafeKey(key) || !hasOwn.call(target, key)) return target;
    if (startIndex === path.length - 1) {
        const copy = shallowCopy(target);
        delete copy[key];
        return copy;
    }
    const current = target[key];
    const next = unsetIn(current, path, startIndex + 1);
    if (next === current) return target;
    const copy = shallowCopy(target);
    copy[key] = next;
    return copy;
}

const frozenRecords = new WeakSet();

/**
 * Deep-freezes a shared record (e.g. a shape's `defaults`) once, so cells that
 * share its branches cannot change it in place by accident.
 */
export function deepFreeze(record) {
    if (record === null || typeof record !== 'object' || frozenRecords.has(record)) return record;
    if (!Array.isArray(record) && !isPlainRecord(record)) return record;
    frozenRecords.add(record);
    for (const key in record) {
        if (hasOwn.call(record, key)) deepFreeze(record[key]);
    }
    return Object.freeze(record);
}
