import {
    createTransform,
    createTransformFromMatrix,
    matrixToTransformString,
    parseTransformString,
    type SvgMatrixLike,
    type SvgTransformLike,
} from './svg-matrix';
import { getPrototype, SVG_NAMESPACE, type PolyfillWindow } from './svg-prototype';

const BARE_NUMBER = /^-?(?:\d+(?:\.\d+)?|\.\d+)$/;

export interface AttributeHost {
    getAttribute: (name: string) => string | null;
    setAttribute: (name: string, value: string) => void;
    removeAttribute?: (name: string) => void;
}

export function createClassNameProxy(node: AttributeHost) {
    return {
        get baseVal(): string {
            return node.getAttribute('class') ?? '';
        },
        set baseVal(value: string) {
            node.setAttribute('class', value);
        },
        get animVal(): string {
            return node.getAttribute('class') ?? '';
        },
    };
}

export function applyClassNamePolyfill(
    window: PolyfillWindow,
    svgPrototype: Record<string, unknown> | undefined
): void {
    if (!svgPrototype) return;
    let current: unknown;
    try {
        const probe = window.document.createElementNS(SVG_NAMESPACE, 'g') as unknown as { className: unknown };
        current = probe.className;
    } catch {
        return;
    }
    const isCompliant = current !== null && typeof current === 'object' && 'baseVal' in (current as object);
    if (isCompliant) return;

    try {
        Object.defineProperty(svgPrototype, 'className', {
            configurable: true,
            get(this: AttributeHost) {
                return createClassNameProxy(this);
            },
        });
    } catch {
        // Provider's `className` is non-configurable — leave as-is.
    }
}

export function createTransformList(node: AttributeHost) {
    return {
        get numberOfItems(): number {
            return node.getAttribute('transform') ? 1 : 0;
        },
        get length(): number {
            return node.getAttribute('transform') ? 1 : 0;
        },
        consolidate(): SvgTransformLike | null {
            const value = node.getAttribute('transform');
            if (!value) return null;
            const transform = createTransform();
            transform.setMatrix(parseTransformString(value));
            return transform;
        },
        getItem(): SvgTransformLike {
            const transform = createTransform();
            transform.setMatrix(parseTransformString(node.getAttribute('transform') ?? ''));
            return transform;
        },
        appendItem(item: SvgTransformLike): SvgTransformLike {
            const current = parseTransformString(node.getAttribute('transform') ?? '');
            node.setAttribute('transform', matrixToTransformString(current.multiply(item.matrix)));
            return item;
        },
        initialize(item: SvgTransformLike): SvgTransformLike {
            node.setAttribute('transform', matrixToTransformString(item.matrix));
            return item;
        },
        insertItemBefore(item: SvgTransformLike, index = 0): SvgTransformLike {
            const current = parseTransformString(node.getAttribute('transform') ?? '');
            const combined =
                index >= this.numberOfItems
                    ? current.multiply(item.matrix)
                    : item.matrix.multiply(current);
            node.setAttribute('transform', matrixToTransformString(combined));
            return item;
        },
        replaceItem(item: SvgTransformLike): SvgTransformLike {
            node.setAttribute('transform', matrixToTransformString(item.matrix));
            return item;
        },
        removeItem(): SvgTransformLike {
            const removed = createTransform();
            removed.setMatrix(parseTransformString(node.getAttribute('transform') ?? ''));
            if (typeof node.removeAttribute === 'function') {
                node.removeAttribute('transform');
            } else {
                node.setAttribute('transform', '');
            }
            return removed;
        },
        clear(): void {
            if (typeof node.removeAttribute === 'function') {
                node.removeAttribute('transform');
            } else {
                node.setAttribute('transform', '');
            }
        },
        createSVGTransformFromMatrix(matrix: SvgMatrixLike): SvgTransformLike {
            return createTransformFromMatrix(matrix);
        },
    };
}

export function applyTransformPolyfill(
    window: PolyfillWindow,
    svgPrototype: Record<string, unknown> | undefined
): void {
    if (!svgPrototype) return;
    let hasTransformList = false;
    try {
        const probe = window.document.createElementNS(SVG_NAMESPACE, 'g') as unknown as {
            transform?: { baseVal?: { consolidate?: unknown } };
        };
        hasTransformList = typeof probe.transform?.baseVal?.consolidate === 'function';
    } catch {
        return;
    }
    if (hasTransformList) return;

    try {
        Object.defineProperty(svgPrototype, 'transform', {
            configurable: true,
            get(this: AttributeHost) {
                const list = createTransformList(this);
                return { baseVal: list, animVal: list };
            },
        });
    } catch {
        // Provider's `transform` is non-configurable — leave as-is.
    }
}

const patchedStylePrototypes = new WeakSet<object>();

export function applyFontSizeCoercion(window: PolyfillWindow): void {
    const stylePrototype = getPrototype(window, 'CSSStyleDeclaration');
    if (!stylePrototype || patchedStylePrototypes.has(stylePrototype)) {
        return;
    }
    const descriptor = Object.getOwnPropertyDescriptor(stylePrototype, 'fontSize');
    if (!descriptor || typeof descriptor.get !== 'function' || typeof descriptor.set !== 'function') {
        return;
    }
    const originalSet = descriptor.set;
    try {
        Object.defineProperty(stylePrototype, 'fontSize', {
            configurable: true,
            enumerable: descriptor.enumerable,
            get: descriptor.get,
            set(value: unknown) {
                if (typeof value === 'number') {
                    originalSet.call(this, `${value}px`);
                    return;
                }
                if (typeof value === 'string') {
                    const trimmed = value.trim();
                    if (BARE_NUMBER.test(trimmed)) {
                        originalSet.call(this, `${trimmed}px`);
                        return;
                    }
                }
                originalSet.call(this, value);
            },
        });
        patchedStylePrototypes.add(stylePrototype);
    } catch {
        // Provider's `fontSize` is non-configurable — leave as-is.
    }
}
