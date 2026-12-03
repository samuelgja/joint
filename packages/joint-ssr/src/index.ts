export {
    installDomShim,
    isDomShimInstalled,
    DEFAULT_DOM_PROVIDER,
} from './install-dom-shim';
export type {
    DomShimOptions,
    DomProvider,
    ShimWindow,
    ShimWindowFactory,
} from './install-dom-shim';

export { setTextStyleResolver, resolveTextStyle } from './text-style-resolver';
export type { TextStyle, TextStyleResolver } from './text-style-resolver';

export { measureText } from './text-metrics';
export type { TextBox, TextMeasureOptions } from './text-metrics';

export { DOM_SHIM_FLAG } from './flag';

export { applySvgGeometryPolyfills } from './svg-polyfills';
export type { PolyfillWindow } from './svg-polyfills';
