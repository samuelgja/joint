/**
 * Pure SVG geometry primitives — 2D affine matrix, point, transform, and a
 * `transform` attribute parser. No DOM access.
 */

export interface SvgMatrixLike {
    readonly [Symbol.toStringTag]?: string;
    a: number;
    b: number;
    c: number;
    d: number;
    e: number;
    f: number;
    multiply: (other: SvgMatrixLike) => SvgMatrixLike;
    inverse: () => SvgMatrixLike;
    translate: (x: number, y: number) => SvgMatrixLike;
    scale: (factor: number) => SvgMatrixLike;
    scaleNonUniform: (scaleX: number, scaleY: number) => SvgMatrixLike;
    rotate: (degrees: number) => SvgMatrixLike;
    rotateFromVector: (x: number, y: number) => SvgMatrixLike;
    flipX: () => SvgMatrixLike;
    flipY: () => SvgMatrixLike;
    skewX: (degrees: number) => SvgMatrixLike;
    skewY: (degrees: number) => SvgMatrixLike;
}

export interface SvgPointLike {
    x: number;
    y: number;
    matrixTransform: (matrix: SvgMatrixLike) => SvgPointLike;
}

export interface SvgTransformLike {
    matrix: SvgMatrixLike;
    angle: number;
    type: number;
    setMatrix: (matrix: SvgMatrixLike) => void;
    setTranslate: (tx: number, ty: number) => void;
    setScale: (sx: number, sy: number) => void;
    setRotate: (angle: number, cx?: number, cy?: number) => void;
    setSkewX: (angle: number) => void;
    setSkewY: (angle: number) => void;
}

const DEGREES_TO_RADIANS = Math.PI / 180;
const RADIANS_TO_DEGREES = 180 / Math.PI;

export function createMatrix(
    a: number,
    b: number,
    c: number,
    d: number,
    e: number,
    f: number
): SvgMatrixLike {
    return {
        [Symbol.toStringTag]: 'SVGMatrix',
        a,
        b,
        c,
        d,
        e,
        f,
        multiply(other) {
            return createMatrix(
                this.a * other.a + this.c * other.b,
                this.b * other.a + this.d * other.b,
                this.a * other.c + this.c * other.d,
                this.b * other.c + this.d * other.d,
                this.a * other.e + this.c * other.f + this.e,
                this.b * other.e + this.d * other.f + this.f
            );
        },
        inverse() {
            const determinant = this.a * this.d - this.b * this.c;
            if (determinant === 0) {
                throw new Error('Cannot invert a singular matrix.');
            }
            const inverseA = this.d / determinant;
            const inverseB = -this.b / determinant;
            const inverseC = -this.c / determinant;
            const inverseD = this.a / determinant;
            return createMatrix(
                inverseA,
                inverseB,
                inverseC,
                inverseD,
                -(inverseA * this.e + inverseC * this.f),
                -(inverseB * this.e + inverseD * this.f)
            );
        },
        translate(x, y) {
            return this.multiply(createMatrix(1, 0, 0, 1, x, y));
        },
        scale(factor) {
            return this.multiply(createMatrix(factor, 0, 0, factor, 0, 0));
        },
        scaleNonUniform(scaleX, scaleY) {
            return this.multiply(createMatrix(scaleX, 0, 0, scaleY, 0, 0));
        },
        rotate(degrees) {
            const radians = degrees * DEGREES_TO_RADIANS;
            const cos = Math.cos(radians);
            const sin = Math.sin(radians);
            return this.multiply(createMatrix(cos, sin, -sin, cos, 0, 0));
        },
        rotateFromVector(x, y) {
            if (x === 0 && y === 0) {
                throw new Error('Cannot rotate from a zero vector.');
            }
            return this.rotate(Math.atan2(y, x) * RADIANS_TO_DEGREES);
        },
        flipX() {
            return this.multiply(createMatrix(-1, 0, 0, 1, 0, 0));
        },
        flipY() {
            return this.multiply(createMatrix(1, 0, 0, -1, 0, 0));
        },
        skewX(degrees) {
            return this.multiply(createMatrix(1, 0, Math.tan(degrees * DEGREES_TO_RADIANS), 1, 0, 0));
        },
        skewY(degrees) {
            return this.multiply(createMatrix(1, Math.tan(degrees * DEGREES_TO_RADIANS), 0, 1, 0, 0));
        },
    };
}

export function createIdentityMatrix(): SvgMatrixLike {
    return createMatrix(1, 0, 0, 1, 0, 0);
}

export function createPoint(x: number, y: number): SvgPointLike {
    return {
        x,
        y,
        matrixTransform(matrix) {
            return createPoint(
                matrix.a * this.x + matrix.c * this.y + matrix.e,
                matrix.b * this.x + matrix.d * this.y + matrix.f
            );
        },
    };
}

export function createTransform(): SvgTransformLike {
    return {
        matrix: createIdentityMatrix(),
        angle: 0,
        type: 0,
        setMatrix(matrix) {
            this.matrix = matrix;
            this.type = 1;
            this.angle = 0;
        },
        setTranslate(tx, ty) {
            this.matrix = createMatrix(1, 0, 0, 1, tx, ty);
            this.type = 2;
            this.angle = 0;
        },
        setScale(sx, sy) {
            this.matrix = createMatrix(sx, 0, 0, sy, 0, 0);
            this.type = 3;
            this.angle = 0;
        },
        setRotate(angle, cx = 0, cy = 0) {
            this.matrix =
                cx !== 0 || cy !== 0
                    ? createIdentityMatrix().translate(cx, cy).rotate(angle).translate(-cx, -cy)
                    : createIdentityMatrix().rotate(angle);
            this.type = 4;
            this.angle = angle;
        },
        setSkewX(angle) {
            this.matrix = createIdentityMatrix().skewX(angle);
            this.type = 5;
            this.angle = angle;
        },
        setSkewY(angle) {
            this.matrix = createIdentityMatrix().skewY(angle);
            this.type = 6;
            this.angle = angle;
        },
    };
}

export function createTransformFromMatrix(matrix: SvgMatrixLike): SvgTransformLike {
    const transform = createTransform();
    transform.setMatrix(matrix);
    return transform;
}

export function matrixToTransformString(matrix: SvgMatrixLike): string {
    return `matrix(${matrix.a},${matrix.b},${matrix.c},${matrix.d},${matrix.e},${matrix.f})`;
}

const TRANSFORM_FUNCTION = /\b([a-z]+)\(([^()]*)\)/gi;

export function parseTransformString(value: string): SvgMatrixLike {
    let matrix = createIdentityMatrix();
    for (const [, name, rawArguments] of value.matchAll(TRANSFORM_FUNCTION)) {
        const values = rawArguments
            .trim()
            .split(/[\s,]+/)
            .filter((part) => part !== '')
            .map(Number)
            .filter((part) => !Number.isNaN(part));
        switch (name) {
            case 'matrix': {
                const [a = 1, b = 0, c = 0, d = 1, e = 0, f = 0] = values;
                matrix = matrix.multiply(createMatrix(a, b, c, d, e, f));
                break;
            }
            case 'translate': {
                matrix = matrix.translate(values[0] ?? 0, values[1] ?? 0);
                break;
            }
            case 'scale': {
                matrix = matrix.scaleNonUniform(values[0] ?? 1, values[1] ?? values[0] ?? 1);
                break;
            }
            case 'rotate': {
                const angle = values[0] ?? 0;
                const cx = values[1] ?? 0;
                const cy = values[2] ?? 0;
                if (cx !== 0 || cy !== 0) {
                    matrix = matrix.translate(cx, cy).rotate(angle).translate(-cx, -cy);
                } else {
                    matrix = matrix.rotate(angle);
                }
                break;
            }
            case 'skewX': {
                matrix = matrix.skewX(values[0] ?? 0);
                break;
            }
            case 'skewY': {
                matrix = matrix.skewY(values[0] ?? 0);
                break;
            }
            default: {
                break;
            }
        }
    }
    return matrix;
}
