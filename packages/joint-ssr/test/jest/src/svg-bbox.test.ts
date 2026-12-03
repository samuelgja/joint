import { describe, it, expect } from '@jest/globals';
import { estimateBBox, type BBoxNode } from '../../../src/svg-bbox';

function makeNode(
    localName: string,
    attrs: Record<string, string> = {},
    extra: Partial<BBoxNode> = {}
): BBoxNode {
    return {
        localName,
        getAttribute: (name: string) => attrs[name] ?? null,
        ...extra,
    };
}

describe('svg-bbox', () => {
    it('computes real bounding boxes for geometric primitives and paths', () => {
        expect(estimateBBox(makeNode('rect', { x: '10', y: '20', width: '100', height: '50' }))).toEqual({
            x: 10,
            y: 20,
            width: 100,
            height: 50,
        });
        expect(estimateBBox(makeNode('circle', { cx: '30', cy: '40', r: '15' }))).toEqual({
            x: 15,
            y: 25,
            width: 30,
            height: 30,
        });
        expect(estimateBBox(makeNode('path', { d: 'M 10 20 L 110 20 L 110 70 Z' }))).toEqual({
            x: 10,
            y: 20,
            width: 100,
            height: 50,
        });
        // Regression: stray number after Z must not infinite-loop, and uppercase scientific notation must parse
        expect(estimateBBox(makeNode('path', { d: 'M 0 0 L 1E2 5E1 Z 5' }))).toEqual({
            x: 0,
            y: 0,
            width: 100,
            height: 50,
        });
    });

    it('computes group bounding boxes from children including child transforms', () => {
        const group = makeNode('g', {}, {
            children: [
                makeNode('rect', { x: '0', y: '0', width: '50', height: '20' }),
                makeNode('rect', { x: '0', y: '0', width: '40', height: '30', transform: 'translate(100, 50)' }),
            ],
        });
        expect(estimateBBox(group)).toEqual({ x: 0, y: 0, width: 140, height: 80 });
    });

    it('measures text with positive width, x/y attributes, and text-anchor offset', () => {
        const textNode = makeNode(
            'text',
            { 'x': '50', 'y': '30', 'font-size': '14', 'text-anchor': 'middle' },
            { textContent: 'Hello JointJS' }
        );
        const box = estimateBBox(textNode);
        expect(box.width).toBeGreaterThan(20);
        expect(box.height).toBeGreaterThan(10);
        expect(box.x).toBeCloseTo(50 - box.width / 2);
    });
});
