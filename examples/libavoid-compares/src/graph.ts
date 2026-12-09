// Seeded graph generators. The same spec gives the same nodes and links on
// every run, so every engine is measured on an identical diagram.

export type GraphKind = 'grid' | 'scattered' | 'layered' | 'hubs';

export interface GraphSpec {
    kind: GraphKind;
    nodes: number;
    linksPerNode: number;
    seed: number;
}

export interface NodeSpec {
    id: string;
    x: number;
    y: number;
}

export interface LinkSpec {
    id: string;
    source: string;
    target: string;
}

export interface GeneratedGraph {
    nodes: NodeSpec[];
    links: LinkSpec[];
}

export const NODE_WIDTH = 96;
export const NODE_HEIGHT = 44;

const SNAP = 10;
// Room left between neighbours, so that a route (and its buffer) fits through.
const COLUMN_PITCH = 230;
const ROW_PITCH = 120;
const MIN_GAP_X = 70;
const MIN_GAP_Y = 56;
const NEAREST_NEIGHBOURS = 6;
const PLACEMENT_TRIES = 200;
const TARGET_TRIES = 24;

export type Random = () => number;

/** A small seeded generator (mulberry32): the same seed gives the same sequence. */
export function createRandom(seed: number): Random {
    let state = (seed >>> 0) + 0x6D2B79F5;
    return () => {
        state = (state + 0x6D2B79F5) >>> 0;
        let mixed = state;
        mixed = Math.imul(mixed ^ (mixed >>> 15), mixed | 1);
        mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
        return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
    };
}

function randomInt(random: Random, below: number): number {
    return Math.floor(random() * below);
}

function snap(value: number): number {
    return Math.round(value / SNAP) * SNAP;
}

function shuffled<T>(items: T[], random: Random): T[] {
    const result = items.slice();
    for (let index = result.length - 1; index > 0; index--) {
        const other = randomInt(random, index + 1);
        [result[index], result[other]] = [result[other], result[index]];
    }
    return result;
}

interface Point { x: number; y: number }

function overlapsAny(candidate: Point, placed: Point[]): boolean {
    return placed.some((other) => (
        Math.abs(other.x - candidate.x) < NODE_WIDTH + MIN_GAP_X &&
        Math.abs(other.y - candidate.y) < NODE_HEIGHT + MIN_GAP_Y
    ));
}

function gridPositions(count: number, random: Random): Point[] {
    const columns = Math.max(2, Math.ceil(Math.sqrt(count * 1.6)));
    const positions: Point[] = [];
    for (let index = 0; index < count; index++) {
        const column = index % columns;
        const row = Math.floor(index / columns);
        positions.push({
            x: snap(column * COLUMN_PITCH + (random() - 0.5) * 40),
            y: snap(row * ROW_PITCH + (random() - 0.5) * 30)
        });
    }
    return positions;
}

function scatteredPositions(count: number, random: Random): Point[] {
    let width = Math.sqrt(count) * 270;
    let height = Math.sqrt(count) * 170;
    const positions: Point[] = [];
    while (positions.length < count) {
        let placed = false;
        for (let attempt = 0; attempt < PLACEMENT_TRIES && !placed; attempt++) {
            const candidate = { x: snap(random() * width), y: snap(random() * height) };
            if (overlapsAny(candidate, positions)) continue;
            positions.push(candidate);
            placed = true;
        }
        if (!placed) {
            // The area is full: grow it rather than let two nodes overlap.
            width *= 1.1;
            height *= 1.1;
        }
    }
    return positions;
}

interface Layering {
    positions: Point[];
    layerOf: number[];
    layers: number[][];
}

function layeredPositions(count: number, random: Random): Layering {
    const layerCount = Math.max(2, Math.round(Math.sqrt(count / 1.5)));
    const layers: number[][] = Array.from({ length: layerCount }, () => []);
    const layerOf: number[] = [];
    for (let index = 0; index < count; index++) {
        // The first nodes fill every layer once, the rest land at random.
        const layer = index < layerCount ? index : randomInt(random, layerCount);
        layers[layer].push(index);
        layerOf.push(layer);
    }
    const tallest = Math.max(...layers.map((layer) => layer.length));
    const positions: Point[] = new Array(count);
    layers.forEach((members, layer) => {
        const offset = (tallest - members.length) * ROW_PITCH * 0.5;
        members.forEach((nodeIndex, row) => {
            positions[nodeIndex] = {
                x: snap(layer * (COLUMN_PITCH + 60)),
                y: snap(offset + row * (ROW_PITCH - 20))
            };
        });
    });
    return { positions, layerOf, layers };
}

function nearestNeighbours(positions: Point[]): number[][] {
    return positions.map((from, index) => positions
        .map((to, other) => ({ other, distance: Math.hypot(to.x - from.x, to.y - from.y) }))
        .filter(({ other }) => other !== index)
        .sort((a, b) => a.distance - b.distance)
        .slice(0, NEAREST_NEIGHBOURS)
        .map(({ other }) => other));
}

type EndsPicker = (linkIndex: number) => [number, number] | null;

function buildLinks(count: number, linkCount: number, pickEnds: EndsPicker): LinkSpec[] {
    const links: LinkSpec[] = [];
    const taken = new Set<number>();
    for (let linkIndex = 0; links.length < linkCount && linkIndex < linkCount * TARGET_TRIES; linkIndex++) {
        const ends = pickEnds(linkIndex);
        if (!ends) continue;
        const [source, target] = ends;
        if (source === target) continue;
        const key = source * count + target;
        if (taken.has(key)) continue;
        taken.add(key);
        links.push({ id: `l${links.length}`, source: `n${source}`, target: `n${target}` });
    }
    return links;
}

/**
 * Generates the nodes and links of a diagram.
 *
 * @param spec - The kind of diagram, its size and its seed.
 * @returns Node positions (top-left corners) and the links between them.
 */
export function generateGraph(spec: GraphSpec): GeneratedGraph {
    const count = Math.max(2, Math.round(spec.nodes));
    const linkCount = Math.max(1, Math.round(count * spec.linksPerNode));
    const random = createRandom(spec.seed * 7919 + count * 31 + Math.round(spec.linksPerNode * 100));
    const anyNode = () => randomInt(random, count);

    let positions: Point[];
    let pickEnds: EndsPicker;

    switch (spec.kind) {
        case 'grid': {
            positions = gridPositions(count, random);
            const neighbours = nearestNeighbours(positions);
            const order = shuffled(positions.map((_, index) => index), random);
            pickEnds = (linkIndex) => {
                const source = order[linkIndex % count];
                const near = neighbours[source];
                return [source, near[randomInt(random, near.length)]];
            };
            break;
        }
        case 'layered': {
            const layering = layeredPositions(count, random);
            positions = layering.positions;
            const lastLayer = layering.layers.length - 1;
            const sources = shuffled(
                positions.map((_, index) => index).filter((index) => layering.layerOf[index] < lastLayer),
                random
            );
            pickEnds = (linkIndex) => {
                const source = sources[linkIndex % sources.length];
                const skip = random() < 0.2 ? 2 : 1;
                const layer = Math.min(lastLayer, layering.layerOf[source] + skip);
                const members = layering.layers[layer];
                return [source, members[randomInt(random, members.length)]];
            };
            break;
        }
        case 'hubs': {
            positions = scatteredPositions(count, random);
            const hubCount = Math.max(2, Math.round(count / 12));
            const hubs = shuffled(positions.map((_, index) => index), random).slice(0, hubCount);
            pickEnds = (linkIndex) => {
                if (random() < 0.7) {
                    const hub = hubs[linkIndex % hubCount];
                    return random() < 0.5 ? [hub, anyNode()] : [anyNode(), hub];
                }
                return [anyNode(), anyNode()];
            };
            break;
        }
        default: {
            positions = scatteredPositions(count, random);
            const neighbours = nearestNeighbours(positions);
            const order = shuffled(positions.map((_, index) => index), random);
            pickEnds = (linkIndex) => {
                const source = order[linkIndex % count];
                if (random() < 0.75) {
                    const near = neighbours[source];
                    return [source, near[randomInt(random, near.length)]];
                }
                return [source, anyNode()];
            };
        }
    }

    return {
        nodes: positions.map((position, index) => ({ id: `n${index}`, x: position.x, y: position.y })),
        links: buildLinks(count, linkCount, pickEnds)
    };
}
