import { measureText } from './text-metrics';
import { resolveTextStyle } from './text-style-resolver';
import { createPoint, parseTransformString } from './svg-matrix';

const DEFAULT_FONT_SIZE = 16;
const BOLD_WEIGHT_THRESHOLD = 600;
const TEXT_TAGS = new Set(['text', 'tspan', 'textPath']);
const CONTAINER_TAGS = new Set(['g', 'svg', 'a', 'switch']);
const ZERO_BOX = { x: 0, y: 0, width: 0, height: 0 };
const DY_UNIT = /[\d.]\s*([a-z%]+)\s*$/i;
const PATH_NUMBER_PAIR = /-?(?:\d+(?:\.\d+)?|\.\d+)(?:e[+-]?\d+)?/gi;

export interface SvgBBox {
    x: number;
    y: number;
    width: number;
    height: number;
}

export interface BBoxNode {
    readonly localName?: string;
    readonly textContent?: string | null;
    readonly getAttribute?: (name: string) => string | null;
    readonly style?: { fontSize?: string; fontFamily?: string; textAnchor?: string; fontWeight?: string };
    readonly firstElementChild?: BBoxNode | null;
    readonly children?: ArrayLike<BBoxNode>;
}

function readNumberAttr(node: BBoxNode, name: string, fallback = 0): number {
    const raw = node.getAttribute?.(name);
    if (raw == null || raw === '') return fallback;
    const parsed = Number.parseFloat(raw);
    return Number.isFinite(parsed) ? parsed : fallback;
}

function inlineStyle(node: BBoxNode, property: 'fontSize' | 'fontFamily' | 'fontWeight'): string {
    const value = node.style?.[property];
    return typeof value === 'string' ? value : '';
}

function resolveFontSize(node: BBoxNode, themeValue: string | undefined): number {
    const attribute = node.getAttribute?.('font-size') ?? '';
    const parsed = Number.parseFloat(inlineStyle(node, 'fontSize') || (themeValue ?? '') || attribute);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_FONT_SIZE;
}

function resolveFontFamily(node: BBoxNode, themeValue: string | undefined): string | undefined {
    const family = (
        inlineStyle(node, 'fontFamily') ||
        (themeValue ?? '') ||
        node.getAttribute?.('font-family') ||
        ''
    ).trim();
    return family || undefined;
}

function resolveBold(node: BBoxNode, themeValue: string | undefined): boolean {
    const weight =
        inlineStyle(node, 'fontWeight') || (themeValue ?? '') || node.getAttribute?.('font-weight') || '';
    if (weight === 'bold' || weight === 'bolder') {
        return true;
    }
    const numeric = Number.parseInt(weight, 10);
    return Number.isFinite(numeric) && numeric >= BOLD_WEIGHT_THRESHOLD;
}

function readTextAnchor(node: BBoxNode): string {
    const fromStyle = typeof node.style?.textAnchor === 'string' ? node.style.textAnchor : '';
    return fromStyle || node.getAttribute?.('text-anchor') || 'start';
}

function anchorOffset(anchor: string, width: number): number {
    if (anchor === 'middle') return -width / 2;
    if (anchor === 'end') return -width;
    return 0;
}

function readBaselineShift(node: BBoxNode, fontSize: number): number {
    const dy = (node.firstElementChild?.getAttribute?.('dy') ?? '').trim();
    if (dy === '') return 0;
    const value = Number.parseFloat(dy);
    if (!Number.isFinite(value)) return 0;
    if (dy.endsWith('em')) return value * fontSize;
    const unit = DY_UNIT.exec(dy)?.[1] ?? '';
    if (unit !== '' && unit !== 'px') return 0;
    return value;
}

export function measureNodeText(node: BBoxNode): {
    width: number;
    ascent: number;
    descent: number;
    fontSize: number;
} {
    const theme = resolveTextStyle(node.getAttribute?.('class') ?? '');
    const fontSize = resolveFontSize(node, theme.fontSize);
    const box = measureText(node.textContent ?? '', {
        fontSize,
        bold: resolveBold(node, theme.fontWeight),
        fontFamily: resolveFontFamily(node, theme.fontFamily),
    });
    return { ...box, fontSize };
}

function pointsBBox(raw: string): SvgBBox {
    const nums = (raw.match(PATH_NUMBER_PAIR) ?? []).map(Number).filter(Number.isFinite);
    if (nums.length < 2) return { ...ZERO_BOX };
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (let i = 0; i + 1 < nums.length; i += 2) {
        const x = nums[i];
        const y = nums[i + 1];
        if (x < minX) minX = x;
        if (y < minY) minY = y;
        if (x > maxX) maxX = x;
        if (y > maxY) maxY = y;
    }
    return { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
}

function pathBBox(d: string): SvgBBox {
    if (!d) return { ...ZERO_BOX };
    const tokens = d.match(/[a-zA-Z]|-?(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?/g);
    if (!tokens) return { ...ZERO_BOX };
    let x = 0;
    let y = 0;
    let startX = 0;
    let startY = 0;
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    const include = (px: number, py: number) => {
        if (!Number.isFinite(px) || !Number.isFinite(py)) return;
        if (px < minX) minX = px;
        if (py < minY) minY = py;
        if (px > maxX) maxX = px;
        if (py > maxY) maxY = py;
    };
    let i = 0;
    let cmd = '';
    const nextNum = () => Number(tokens[i++]);
    const hasNum = () => i < tokens.length && !/^[a-zA-Z]$/.test(tokens[i]);

    while (i < tokens.length) {
        const startIndex = i;
        if (/^[a-zA-Z]$/.test(tokens[i])) {
            cmd = tokens[i++];
        }
        switch (cmd) {
            case 'M':
                x = nextNum();
                y = nextNum();
                startX = x;
                startY = y;
                include(x, y);
                cmd = 'L';
                break;
            case 'm':
                x += nextNum();
                y += nextNum();
                startX = x;
                startY = y;
                include(x, y);
                cmd = 'l';
                break;
            case 'L':
                x = nextNum();
                y = nextNum();
                include(x, y);
                break;
            case 'l':
                x += nextNum();
                y += nextNum();
                include(x, y);
                break;
            case 'H':
                x = nextNum();
                include(x, y);
                break;
            case 'h':
                x += nextNum();
                include(x, y);
                break;
            case 'V':
                y = nextNum();
                include(x, y);
                break;
            case 'v':
                y += nextNum();
                include(x, y);
                break;
            case 'C': {
                const x1 = nextNum(), y1 = nextNum(), x2 = nextNum(), y2 = nextNum();
                x = nextNum();
                y = nextNum();
                include(x1, y1);
                include(x2, y2);
                include(x, y);
                break;
            }
            case 'c': {
                const x1 = x + nextNum(), y1 = y + nextNum(), x2 = x + nextNum(), y2 = y + nextNum();
                x += nextNum();
                y += nextNum();
                include(x1, y1);
                include(x2, y2);
                include(x, y);
                break;
            }
            case 'S':
            case 'Q': {
                const x1 = nextNum(), y1 = nextNum();
                x = nextNum();
                y = nextNum();
                include(x1, y1);
                include(x, y);
                break;
            }
            case 's':
            case 'q': {
                const x1 = x + nextNum(), y1 = y + nextNum();
                x += nextNum();
                y += nextNum();
                include(x1, y1);
                include(x, y);
                break;
            }
            case 'T':
                x = nextNum();
                y = nextNum();
                include(x, y);
                break;
            case 't':
                x += nextNum();
                y += nextNum();
                include(x, y);
                break;
            case 'A': {
                nextNum(); nextNum(); nextNum(); nextNum(); nextNum();
                x = nextNum();
                y = nextNum();
                include(x, y);
                break;
            }
            case 'a': {
                nextNum(); nextNum(); nextNum(); nextNum(); nextNum();
                x += nextNum();
                y += nextNum();
                include(x, y);
                break;
            }
            case 'Z':
            case 'z':
                x = startX;
                y = startY;
                cmd = '';
                break;
            default:
                if (hasNum()) i++;
                break;
        }
        if (i === startIndex) {
            i++;
        }
    }
    if (!Number.isFinite(minX)) return { ...ZERO_BOX };
    return { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
}

/**
 * Computes a bounding box for SVG text, geometric primitives, paths, and groups.
 */
export function estimateBBox(node: BBoxNode): SvgBBox {
    const tag = node.localName;
    if (!tag) return { ...ZERO_BOX };

    if (TEXT_TAGS.has(tag)) {
        const { width, ascent, descent, fontSize } = measureNodeText(node);
        const baseline = readBaselineShift(node, fontSize);
        const xOffset = readNumberAttr(node, 'x');
        const yOffset = readNumberAttr(node, 'y');
        return {
            x: xOffset + anchorOffset(readTextAnchor(node), width),
            y: yOffset + baseline - ascent,
            width,
            height: ascent + descent,
        };
    }

    switch (tag) {
        case 'rect':
        case 'image':
        case 'foreignObject': {
            const width = readNumberAttr(node, 'width');
            const height = readNumberAttr(node, 'height');
            if (width <= 0 && height <= 0) return { ...ZERO_BOX };
            return { x: readNumberAttr(node, 'x'), y: readNumberAttr(node, 'y'), width, height };
        }
        case 'circle': {
            const r = readNumberAttr(node, 'r');
            if (r <= 0) return { ...ZERO_BOX };
            const cx = readNumberAttr(node, 'cx');
            const cy = readNumberAttr(node, 'cy');
            return { x: cx - r, y: cy - r, width: r * 2, height: r * 2 };
        }
        case 'ellipse': {
            const rx = readNumberAttr(node, 'rx');
            const ry = readNumberAttr(node, 'ry');
            if (rx <= 0 && ry <= 0) return { ...ZERO_BOX };
            const cx = readNumberAttr(node, 'cx');
            const cy = readNumberAttr(node, 'cy');
            return { x: cx - rx, y: cy - ry, width: rx * 2, height: ry * 2 };
        }
        case 'line': {
            const x1 = readNumberAttr(node, 'x1');
            const y1 = readNumberAttr(node, 'y1');
            const x2 = readNumberAttr(node, 'x2');
            const y2 = readNumberAttr(node, 'y2');
            return {
                x: Math.min(x1, x2),
                y: Math.min(y1, y2),
                width: Math.abs(x2 - x1),
                height: Math.abs(y2 - y1),
            };
        }
        case 'polygon':
        case 'polyline':
            return pointsBBox(node.getAttribute?.('points') ?? '');
        case 'path':
            return pathBBox(node.getAttribute?.('d') ?? '');
        default:
            break;
    }

    if (CONTAINER_TAGS.has(tag) && node.children && node.children.length > 0) {
        let minX = Infinity;
        let minY = Infinity;
        let maxX = -Infinity;
        let maxY = -Infinity;
        for (let i = 0; i < node.children.length; i++) {
            const child = node.children[i];
            const childBox = estimateBBox(child);
            if (childBox.width === 0 && childBox.height === 0) continue;
            const transformAttr = child.getAttribute?.('transform');
            if (transformAttr) {
                const matrix = parseTransformString(transformAttr);
                const corners = [
                    createPoint(childBox.x, childBox.y).matrixTransform(matrix),
                    createPoint(childBox.x + childBox.width, childBox.y).matrixTransform(matrix),
                    createPoint(childBox.x, childBox.y + childBox.height).matrixTransform(matrix),
                    createPoint(childBox.x + childBox.width, childBox.y + childBox.height).matrixTransform(matrix),
                ];
                for (const pt of corners) {
                    if (pt.x < minX) minX = pt.x;
                    if (pt.y < minY) minY = pt.y;
                    if (pt.x > maxX) maxX = pt.x;
                    if (pt.y > maxY) maxY = pt.y;
                }
            } else {
                if (childBox.x < minX) minX = childBox.x;
                if (childBox.y < minY) minY = childBox.y;
                if (childBox.x + childBox.width > maxX) maxX = childBox.x + childBox.width;
                if (childBox.y + childBox.height > maxY) maxY = childBox.y + childBox.height;
            }
        }
        if (Number.isFinite(minX)) {
            return { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
        }
    }

    return { ...ZERO_BOX };
}
