/** Structural shape of the DOM window the SVG polyfills patch. */
export interface PolyfillWindow {
    document: Document;
    [key: string]: unknown;
}

export const SVG_NAMESPACE = 'http://www.w3.org/2000/svg';

interface PrototypeHolder {
    prototype: Record<string, unknown>;
}

/**
 * Reads a constructor's prototype from a window object.
 */
export function getPrototype(
    window: PolyfillWindow,
    constructorName: string
): Record<string, unknown> | undefined {
    const ctor = window[constructorName] as PrototypeHolder | undefined;
    return ctor?.prototype;
}
