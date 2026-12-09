// Routes the same diagrams with libavoid-js and with this package's engine,
// and prints how long each took and what the routes look like.
//
//     yarn build && yarn bench
//     yarn bench 50,100,250                    # shapes per diagram
//     BENCH_ENGINES=experimental yarn bench 500
//     BENCH_ENGINES=libavoid,libavoidZeroCopy yarn bench 25,50,100    # libavoid behind embind and behind number buffers
//     BENCH_TIMEOUT_SECONDS=600 yarn bench 500
//     BENCH_RUNS=5 yarn bench                  # default 3
//
// Each measurement runs in a process of its own, so that one engine cannot
// warm up or fragment memory for the other, and so that a run which takes
// too long can be given up on; what it measured until then still counts.
//
// The whole measurement is repeated, engine after engine, and the tables
// hold, for every number, the lowest value of the runs: the scenes and the
// moves are the same in every run, so what differs between runs is the
// machine, not the engine. A move that is slow in every run is the engine's.
//
// Two clocks are read. "cpu" is the processor time the process used, which
// a busy machine does not stretch, and is what the engines are compared by;
// "wall" is the time that passed, which is what a user waits for on an idle
// machine and anything up to many times more on a busy one.
//
// The engines and how they are set up: `drivers.mjs`. The diagrams: `scenes.mjs`.
import { fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { drivers } from './drivers.mjs';
import { createRandom, createScene } from './scenes.mjs';

const DEFAULT_SIZES = [25, 50, 100, 250];
const DEFAULT_TIMEOUT_SECONDS = 120;
const DEFAULT_RUNS = 3;
const MOVE_SEED = 7;
const MOVE_COUNT = 20;
const BASELINE_ENGINE = 'libavoid';
const DEFAULT_ENGINES = [BASELINE_ENGINE, 'experimental'];

function quantile(sortedValues, fraction) {
    return sortedValues[Math.min(sortedValues.length - 1, Math.floor(sortedValues.length * fraction))];
}

// Runs `work` and returns how long it took on both clocks, in milliseconds.
function time(work) {
    const cpuStart = process.cpuUsage();
    const wallStart = performance.now();
    work();
    const wall = performance.now() - wallStart;
    const cpu = process.cpuUsage(cpuStart);
    return { wall, cpu: (cpu.user + cpu.system) / 1000 };
}

// Whether the segment runs through the inside of the shape.
function crosses(shape, from, to) {
    return Math.min(from.x, to.x) < shape.x + shape.width && Math.max(from.x, to.x) > shape.x
        && Math.min(from.y, to.y) < shape.y + shape.height && Math.max(from.y, to.y) > shape.y;
}

function describeRoutes(scene, routes) {
    let length = 0;
    let bends = 0;
    let invalid = 0;
    let throughShapes = 0;
    scene.links.forEach(([source, target], index) => {
        const route = routes.get(index);
        if (!route || !route.isValid) {
            invalid++;
            return;
        }
        const { points } = route;
        bends += Math.max(0, points.length - 2);
        let isThroughShape = false;
        for (let pointIndex = 1; pointIndex < points.length; pointIndex++) {
            const from = points[pointIndex - 1];
            const to = points[pointIndex];
            length += Math.abs(to.x - from.x) + Math.abs(to.y - from.y);
            isThroughShape ||= scene.shapes.some((shape, shapeIndex) => shapeIndex !== source && shapeIndex !== target && crosses(shape, from, to));
        }
        if (isThroughShape) throughShapes++;
    });
    return { length: Math.round(length), bends, invalid, throughShapes };
}

// Routes one diagram with one engine: all of it in a process that has just
// started, twenty times after a shape moved, then all of it once more.
// `report` gets what is known so far after every step.
async function measure(engineName, shapeCount, report) {
    const scene = createScene(shapeCount);
    const create = await drivers[engineName]();

    let diagram;
    const full = time(() => {
        diagram = create(scene);
        diagram.route();
    });
    const result = {
        links: scene.links.length,
        full,
        ...describeRoutes(scene, diagram.routes),
        moves: [],
        reported: 0,
        fullAgain: null,
    };
    report(result);

    // A drag: one shape moves a few pixels, the diagram is routed again.
    const random = createRandom(MOVE_SEED);
    for (let move = 0; move < MOVE_COUNT; move++) {
        const index = Math.floor(random() * shapeCount);
        const shape = scene.shapes[index];
        shape.x += 7;
        shape.y += 3;
        diagram.routes.clear();
        result.moves.push(time(() => {
            diagram.moveShape(index, shape);
            diagram.route();
        }));
        result.reported += diagram.routes.size;
        report(result);
    }
    diagram.dispose();

    // The whole diagram again, now that the engine's code is compiled.
    const sceneAgain = createScene(shapeCount);
    result.fullAgain = time(() => {
        const diagramAgain = create(sceneAgain);
        diagramAgain.route();
        diagramAgain.dispose();
    });
    report(result);
}

// Resolves to the last report of the measurement, which is a partial one
// if the time ran out, or to `null` if there is none.
function measureInChild(engineName, shapeCount, timeoutSeconds) {
    return new Promise((resolve) => {
        const child = fork(fileURLToPath(import.meta.url), ['--measure', engineName, String(shapeCount)], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
        let lastReport = null;
        const timer = setTimeout(() => child.kill('SIGKILL'), timeoutSeconds * 1000);
        child.on('message', (result) => {
            lastReport = result;
        });
        child.on('exit', () => {
            clearTimeout(timer);
            resolve(lastReport);
        });
    });
}

// The lowest of the values the runs measured, `null` when none did.
function lowest(values) {
    const measured = values.filter((value) => value !== null && value !== undefined);
    return measured.length > 0 ? Math.min(...measured) : null;
}

// Per clock, the lowest time the runs measured for the same piece of work.
function lowestTime(times) {
    return { wall: lowest(times.map((sample) => sample?.wall)), cpu: lowest(times.map((sample) => sample?.cpu)) };
}

// What the runs of one engine on one diagram say together.
function summarize(runs) {
    const [first] = runs;
    const longest = runs.reduce((a, b) => (b.moves.length > a.moves.length ? b : a));
    const moveCount = longest.moves.length;
    // Per move, the fastest run: the same move is the same work in every run.
    const moves = Array.from({ length: moveCount }, (_, move) => lowestTime(runs.map((run) => run.moves[move])));
    const sorted = (clock) => moves.map((move) => move[clock]).sort((a, b) => a - b);
    const moveQuantile = (clock, fraction) => (moveCount > 0 ? quantile(sorted(clock), fraction) : null);
    return {
        ...first,
        full: lowestTime(runs.map((run) => run.full)),
        fullAgain: lowestTime(runs.map((run) => run.fullAgain)),
        moveCount,
        moveMedian: { wall: moveQuantile('wall', 0.5), cpu: moveQuantile('cpu', 0.5) },
        moveP95: { wall: moveQuantile('wall', 0.95), cpu: moveQuantile('cpu', 0.95) },
        reportedPerMove: moveCount > 0 ? longest.reported / moveCount : null,
    };
}

function formatMs(value) {
    if (value === null) return '';
    return value >= 100 ? value.toFixed(0) : value.toFixed(2);
}

// How many times faster than the baseline, when both were measured.
function timesFaster(baseline, value) {
    if (!baseline || !value) return '';
    const ratio = baseline / value;
    return `${ratio >= 10 ? ratio.toFixed(0) : ratio.toFixed(1)}x`;
}

async function main() {
    const sizes = process.argv[2] ? process.argv[2].split(',').map(Number) : DEFAULT_SIZES;
    const engines = process.env.BENCH_ENGINES ? process.env.BENCH_ENGINES.split(',') : DEFAULT_ENGINES;
    const timeoutSeconds = Number(process.env.BENCH_TIMEOUT_SECONDS ?? DEFAULT_TIMEOUT_SECONDS);
    const runCount = Number(process.env.BENCH_RUNS ?? DEFAULT_RUNS);
    const unknownEngine = engines.find((engineName) => !(engineName in drivers));
    if (unknownEngine) {
        throw new Error(`Unknown engine "${unknownEngine}". Known: ${Object.keys(drivers).join(', ')}.`);
    }

    const times = [];
    const routes = [];
    for (const shapeCount of sizes) {
        const runs = Object.fromEntries(engines.map((engineName) => [engineName, []]));
        for (let run = 0; run < runCount; run++) {
            // Engine after engine within a run, so that a busy minute of the
            // machine hits all of them.
            for (const engineName of engines) {
                const result = await measureInChild(engineName, shapeCount, timeoutSeconds);
                if (result) runs[engineName].push(result);
            }
        }
        const baseline = runs[BASELINE_ENGINE]?.length ? summarize(runs[BASELINE_ENGINE]) : null;
        for (const engineName of engines) {
            if (runs[engineName].length === 0) {
                times.push({ shapes: shapeCount, engine: engineName, 'full cpu ms': `nothing routed in ${timeoutSeconds} s, or failed` });
                continue;
            }
            const result = summarize(runs[engineName]);
            const isBaseline = engineName === BASELINE_ENGINE;
            times.push({
                shapes: shapeCount,
                links: result.links,
                engine: engineName,
                'full cpu ms': formatMs(result.full.cpu),
                'full again cpu ms': formatMs(result.fullAgain.cpu),
                'move median cpu ms': formatMs(result.moveMedian.cpu),
                'move p95 cpu ms': formatMs(result.moveP95.cpu),
                [`full vs ${BASELINE_ENGINE}`]: isBaseline ? '' : timesFaster(baseline?.full.cpu, result.full.cpu),
                [`move vs ${BASELINE_ENGINE}`]: isBaseline ? '' : timesFaster(baseline?.moveMedian.cpu, result.moveMedian.cpu),
                'full wall ms': formatMs(result.full.wall),
                'move median wall ms': formatMs(result.moveMedian.wall),
                'move p95 wall ms': formatMs(result.moveP95.wall),
                'moves timed': `${result.moveCount}/${MOVE_COUNT}`,
            });
            routes.push({
                shapes: shapeCount,
                links: result.links,
                engine: engineName,
                'routes per move': result.reportedPerMove === null ? '' : result.reportedPerMove.toFixed(1),
                'no route': result.invalid,
                'through a shape': result.throughShapes,
                bends: result.bends,
                length: result.length,
            });
        }
    }
    console.log(`Lowest of ${runCount} run(s), ${MOVE_COUNT} moves each.`);
    console.table(times);
    console.table(routes);
}

if (process.argv[2] === '--measure') {
    await measure(process.argv[3], Number(process.argv[4]), (result) => process.send(result));
    process.disconnect();
} else {
    await main();
}
