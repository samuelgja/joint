import { DOM_SHIM_FLAG } from './flag';
import { loadNodeModule } from './node-require';
import { applySvgGeometryPolyfills, type PolyfillWindow } from './svg-polyfills';

export interface ShimWindow extends PolyfillWindow {
    navigator: Navigator;
}

export type ShimWindowFactory = () => ShimWindow;

export type DomProvider = 'jsdom' | 'happy-dom' | ShimWindowFactory;

export interface DomShimOptions {
    readonly provider?: DomProvider;
}

export const DEFAULT_DOM_PROVIDER = 'jsdom';

const GLOBAL_BRIDGE_KEYS = [
    'SVGElement',
    'SVGSVGElement',
    'SVGGraphicsElement',
    'SVGPathElement',
    'SVGGElement',
    'SVGTextElement',
    'SVGTextContentElement',
    'Element',
    'Node',
    'HTMLElement',
    'HTMLImageElement',
    'Image',
    'DocumentFragment',
    'Event',
    'CustomEvent',
    'MutationObserver',
    'DOMParser',
    'XMLSerializer',
    'NodeFilter',
    'getComputedStyle',
    'requestAnimationFrame',
    'cancelAnimationFrame',
] as const;

function loadOptionalPeer<T>(moduleName: string): T {
    try {
        return loadNodeModule<T>(moduleName);
    } catch {
        throw new Error(
            `@joint/ssr requires the "${moduleName}" package for server-side rendering ` +
                `but it is not installed. Install it with \`yarn add ${moduleName}\`, ` +
                'or pass a custom DOM provider factory.'
        );
    }
}

interface JsdomModule {
    JSDOM: new (
        html: string,
        options?: { pretendToBeVisual?: boolean }
    ) => { window: ShimWindow };
}

function createJsdomWindow(): ShimWindow {
    const { JSDOM } = loadOptionalPeer<JsdomModule>('jsdom');
    const { window } = new JSDOM('<!DOCTYPE html><html><body></body></html>', {
        pretendToBeVisual: true,
    });
    return window;
}

interface HappyDomWindowOptions {
    settings?: {
        disableJavaScriptEvaluation?: boolean;
        disableJavaScriptFileLoading?: boolean;
        disableCSSFileLoading?: boolean;
        disableIframePageLoading?: boolean;
    };
}

interface HappyDomModule {
    Window: new (options?: HappyDomWindowOptions) => ShimWindow;
}

function createHappyDomWindow(): ShimWindow {
    const { Window } = loadOptionalPeer<HappyDomModule>('happy-dom');
    return new Window({
        settings: {
            disableJavaScriptEvaluation: true,
            disableJavaScriptFileLoading: true,
            disableCSSFileLoading: true,
            disableIframePageLoading: true,
        },
    }) as unknown as ShimWindow;
}

function resolveWindowFactory(provider: DomProvider): ShimWindowFactory {
    if (typeof provider === 'function') {
        return provider;
    }
    if (provider === 'happy-dom') {
        return createHappyDomWindow;
    }
    return createJsdomWindow;
}

function finalizeShim(window: ShimWindow, globalScope: ShimWindow & Record<string, unknown>): void {
    if (window.SVGAngle === undefined) {
        window.SVGAngle = function SVGAngle() {};
    }
    if (globalScope.SVGAngle === undefined) {
        globalScope.SVGAngle = window.SVGAngle;
    }
    for (const key of GLOBAL_BRIDGE_KEYS) {
        const value = window[key];
        if (value !== undefined && globalScope[key] === undefined) {
            globalScope[key] = value;
        }
    }
    if (globalScope.ResizeObserver === undefined) {
        globalScope.ResizeObserver = class ResizeObserver {
            observe(): void {}
            unobserve(): void {}
            disconnect(): void {}
        };
    }
    applySvgGeometryPolyfills(window);
    globalScope[DOM_SHIM_FLAG] = true;
}

/**
 * Installs a headless DOM and real SVG geometry polyfills on `globalThis` so
 * `@joint/core` and `@joint/react` can render diagrams in Node. Idempotent.
 */
export function installDomShim(options: DomShimOptions = {}): Document {
    const globalScope = globalThis as ShimWindow & Record<string, unknown>;
    const existingDocument = globalScope.document as Document | undefined;
    if (globalScope[DOM_SHIM_FLAG] === true && existingDocument !== undefined) {
        return existingDocument;
    }

    if (existingDocument !== undefined) {
        const existingWindow = (globalScope.window ?? globalScope) as ShimWindow;
        finalizeShim(existingWindow, globalScope);
        return existingWindow.document;
    }

    const window = resolveWindowFactory(options.provider ?? DEFAULT_DOM_PROVIDER)();
    globalScope.window = window;
    globalScope.document = window.document;
    if ((globalScope as { navigator?: unknown }).navigator === undefined) {
        globalScope.navigator = window.navigator;
    }
    finalizeShim(window, globalScope);
    return window.document;
}

export function isDomShimInstalled(): boolean {
    return (globalThis as Record<string, unknown>)[DOM_SHIM_FLAG] === true;
}
