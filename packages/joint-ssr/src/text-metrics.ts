import { loadNodeModule } from './node-require';

const AVERAGE_GLYPH_WIDTH_RATIO = 0.6;
const FALLBACK_ASCENT_RATIO = 0.92;
const FALLBACK_DESCENT_RATIO = 0.28;
const DEFAULT_FONT_FAMILY = 'sans-serif';

interface CanvasTextMetrics {
    width: number;
    fontBoundingBoxAscent?: number;
    fontBoundingBoxDescent?: number;
}

interface MeasuringContext {
    font: string;
    measureText: (text: string) => CanvasTextMetrics;
}

interface CanvasModule {
    createCanvas: (width: number, height: number) => { getContext: (id: '2d') => MeasuringContext | null };
}

let measuringContext: MeasuringContext | null | undefined;

function getMeasuringContext(): MeasuringContext | null {
    if (measuringContext !== undefined) {
        return measuringContext;
    }
    measuringContext = null;
    try {
        const canvas = loadNodeModule<CanvasModule>('@napi-rs/canvas');
        const context = canvas.createCanvas(1, 1).getContext('2d');
        if (context && typeof context.measureText === 'function') {
            measuringContext = context;
        }
    } catch {
        measuringContext = null;
    }
    return measuringContext;
}

export interface TextMeasureOptions {
    readonly fontSize: number;
    readonly bold?: boolean;
    readonly fontFamily?: string;
}

export interface TextBox {
    readonly width: number;
    readonly ascent: number;
    readonly descent: number;
}

/**
 * Measures a string's rendered box using optional `@napi-rs/canvas` when
 * installed, falling back to a deterministic font-ratio estimate otherwise.
 */
export function measureText(text: string, options: TextMeasureOptions): TextBox {
    const { fontSize, bold = false, fontFamily = DEFAULT_FONT_FAMILY } = options;
    const fallbackAscent = fontSize * FALLBACK_ASCENT_RATIO;
    const fallbackDescent = fontSize * FALLBACK_DESCENT_RATIO;
    if (text.length === 0) {
        return { width: 0, ascent: 0, descent: 0 };
    }
    const context = getMeasuringContext();
    if (context) {
        context.font = `${bold ? 'bold ' : ''}${fontSize}px ${fontFamily}`;
        const metrics = context.measureText(text);
        if (metrics.width > 0) {
            return {
                width: metrics.width,
                ascent: metrics.fontBoundingBoxAscent ?? fallbackAscent,
                descent: metrics.fontBoundingBoxDescent ?? fallbackDescent,
            };
        }
    }
    return {
        width: text.length * fontSize * AVERAGE_GLYPH_WIDTH_RATIO,
        ascent: fallbackAscent,
        descent: fallbackDescent,
    };
}
