import {
    createIdentityMatrix,
    createPoint,
    createTransform,
    createTransformFromMatrix,
    type SvgMatrixLike,
} from './svg-matrix';
import { getPrototype, SVG_NAMESPACE, type PolyfillWindow } from './svg-prototype';
import { estimateBBox, measureNodeText, type BBoxNode } from './svg-bbox';
import {
    applyClassNamePolyfill,
    applyFontSizeCoercion,
    applyTransformPolyfill,
} from './svg-element-proxies';

export type { PolyfillWindow } from './svg-prototype';

function applyFactoryPolyfills(svgSvgPrototype: Record<string, unknown> | undefined): void {
    if (!svgSvgPrototype) return;
    if (typeof svgSvgPrototype.createSVGMatrix !== 'function') {
        svgSvgPrototype.createSVGMatrix = () => createIdentityMatrix();
    }
    if (typeof svgSvgPrototype.createSVGPoint !== 'function') {
        svgSvgPrototype.createSVGPoint = () => createPoint(0, 0);
    }
    if (typeof svgSvgPrototype.createSVGTransform !== 'function') {
        svgSvgPrototype.createSVGTransform = () => createTransform();
    }
    if (typeof svgSvgPrototype.createSVGTransformFromMatrix !== 'function') {
        svgSvgPrototype.createSVGTransformFromMatrix = (matrix: SvgMatrixLike) =>
            createTransformFromMatrix(matrix);
    }
}

function providerMeasuresText(window: PolyfillWindow): boolean {
    try {
        const probe = window.document.createElementNS(SVG_NAMESPACE, 'text') as unknown as {
            textContent: string;
            getBBox?: () => { width?: number };
        };
        probe.textContent = 'measure';
        const width = probe.getBBox?.().width;
        return typeof width === 'number' && width > 0;
    } catch {
        return false;
    }
}

const MEASUREMENT_PROTOTYPE_NAMES = [
    'SVGElement',
    'SVGGraphicsElement',
    'SVGTextPositioningElement',
    'SVGTextContentElement',
    'SVGTextElement',
] as const;

function applyMeasurementPolyfills(window: PolyfillWindow): void {
    const prototypes = MEASUREMENT_PROTOTYPE_NAMES.map((name) => getPrototype(window, name)).filter(
        (prototype): prototype is Record<string, unknown> => prototype !== undefined
    );

    for (const prototype of prototypes) {
        if (typeof prototype.getScreenCTM !== 'function') {
            prototype.getScreenCTM = () => createIdentityMatrix();
        }
        if (typeof prototype.getCTM !== 'function') {
            prototype.getCTM = () => createIdentityMatrix();
        }
    }

    if (providerMeasuresText(window)) {
        return;
    }

    for (const prototype of prototypes) {
        prototype.getBBox = function getBBox(this: BBoxNode) {
            return estimateBBox(this);
        };
        prototype.getComputedTextLength = function getComputedTextLength(this: BBoxNode) {
            return measureNodeText(this).width;
        };
    }
}

export function applySvgGeometryPolyfills(window: PolyfillWindow): void {
    applyFactoryPolyfills(getPrototype(window, 'SVGSVGElement'));
    applyFontSizeCoercion(window);

    const elementPrototype = getPrototype(window, 'Element');
    if (elementPrototype && typeof elementPrototype.checkVisibility !== 'function') {
        elementPrototype.checkVisibility = () => true;
    }

    applyMeasurementPolyfills(window);

    const svgPrototype = getPrototype(window, 'SVGElement');
    applyClassNamePolyfill(window, svgPrototype);
    applyTransformPolyfill(window, svgPrototype);
}
