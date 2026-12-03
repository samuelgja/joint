export interface TextStyle {
    readonly fontSize?: string;
    readonly fontFamily?: string;
    readonly fontWeight?: string;
}

export type TextStyleResolver = (classAttribute: string) => TextStyle;

const EMPTY_TEXT_STYLE: TextStyle = {};
const TEXT_STYLE_RESOLVER_KEY = Symbol.for('joint.ssr.textStyleResolver');

export function setTextStyleResolver(resolver: TextStyleResolver): void {
    (globalThis as Record<symbol, unknown>)[TEXT_STYLE_RESOLVER_KEY] = resolver;
}

export function resolveTextStyle(classAttribute: string): TextStyle {
    const resolver = (globalThis as Record<symbol, unknown>)[TEXT_STYLE_RESOLVER_KEY] as
        | TextStyleResolver
        | undefined;
    return resolver ? resolver(classAttribute) : EMPTY_TEXT_STYLE;
}
