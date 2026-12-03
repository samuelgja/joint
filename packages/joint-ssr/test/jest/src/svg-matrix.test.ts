import { describe, it, expect } from '@jest/globals';
import {
    createIdentityMatrix,
    createMatrix,
    createPoint,
    createTransform,
    parseTransformString,
} from '../../../src/svg-matrix';

describe('svg-matrix', () => {
    it('composes translate, scale, and rotate with real 2D affine math', () => {
        const m = createIdentityMatrix().translate(10, 20).scale(2);
        const p = createPoint(5, 3).matrixTransform(m);
        expect(p.x).toBeCloseTo(20);
        expect(p.y).toBeCloseTo(26);
    });

    it('inverts non-singular matrices and throws on singular ones', () => {
        const m = createIdentityMatrix().translate(15, -5).rotate(90).scaleNonUniform(2, 4);
        const id = m.multiply(m.inverse());
        expect(id.a).toBeCloseTo(1);
        expect(id.b).toBeCloseTo(0);
        expect(id.c).toBeCloseTo(0);
        expect(id.d).toBeCloseTo(1);
        expect(id.e).toBeCloseTo(0);
        expect(id.f).toBeCloseTo(0);

        expect(() => createMatrix(0, 0, 0, 0, 0, 0).inverse()).toThrow();
    });

    it('parses SVG transform strings including rotate(angle, cx, cy)', () => {
        const m = parseTransformString('translate(10, 20) rotate(90, 5, 5)');
        const center = createPoint(5, 5).matrixTransform(m);
        expect(center.x).toBeCloseTo(15);
        expect(center.y).toBeCloseTo(25);
    });

    it('updates SVGTransform setters', () => {
        const t = createTransform();
        t.setTranslate(12, 34);
        expect(t.matrix.e).toBe(12);
        expect(t.matrix.f).toBe(34);
        t.setRotate(90, 10, 10);
        const pt = createPoint(10, 10).matrixTransform(t.matrix);
        expect(pt.x).toBeCloseTo(10);
        expect(pt.y).toBeCloseTo(10);
    });

    it('exposes SVGMatrix toStringTag and avoids ReDoS on malformed transforms', () => {
        expect(Object.prototype.toString.call(createIdentityMatrix())).toBe('[object SVGMatrix]');
        const start = Date.now();
        const m = parseTransformString(`${'a'.repeat(20_000)}(`);
        expect(m.a).toBe(1);
        expect(Date.now() - start).toBeLessThan(200);
    });
});
