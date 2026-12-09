// Reproducible random diagrams, shared by everything in this folder.
//
// The generator of `engine/tests/support/scenes.rs`, number for number, so
// the native benchmark (`engine/examples/bench.rs`) measures the very same
// diagrams.
const LINKS_PER_SHAPE = 1.5;
const SCENE_SEED = 42;

export function createRandom(seed) {
    let state = seed >>> 0;
    return () => (state = (state * 1664525 + 1013904223) >>> 0) / 4294967296;
}

export function createScene(shapeCount) {
    const random = createRandom(SCENE_SEED);
    const columns = Math.ceil(Math.sqrt(shapeCount));
    const shapes = [];
    for (let index = 0; index < shapeCount; index++) {
        const jitterX = Math.floor(random() * 60) - 30;
        const jitterY = Math.floor(random() * 40) - 20;
        shapes.push({
            x: (index % columns) * 220 + jitterX,
            y: Math.floor(index / columns) * 160 + jitterY,
            width: 100,
            height: 60,
        });
    }
    const links = [];
    const attempts = Math.ceil(shapeCount * LINKS_PER_SHAPE);
    for (let attempt = 0; attempt < attempts; attempt++) {
        const source = Math.floor(random() * shapeCount);
        // Mostly links between neighbors, as in real diagrams, and some long ones.
        const target = random() < 0.8
            ? source + Math.floor(random() * 7) - 3 + (Math.floor(random() * 3) - 1) * columns
            : Math.floor(random() * shapeCount);
        const clampedTarget = Math.max(0, Math.min(shapeCount - 1, target));
        if (source !== clampedTarget) links.push([source, clampedTarget]);
    }
    return { shapes, links };
}
