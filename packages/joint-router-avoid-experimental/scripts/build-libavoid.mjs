// Builds this package's own WebAssembly build of libavoid, the C++ library
// `@joint/router-avoid` routes with: libavoid's sources and the wrapper in
// `engine-libavoid/wrapper.cpp`, which gives libavoid the interface of the
// Rust engine. Generates, into `src/generated/libavoid`:
//
// - `libavoid-engine.wasm`, the binary. A standalone module: no JavaScript
//   is generated with it, `src/engine/LibavoidEngineRouter.mts` instantiates
//   it. It is licensed LGPL-2.1-or-later, as libavoid is, and so stays a
//   file of its own; it is never embedded in the library,
// - `LICENSE.LGPL`, libavoid's license,
// - `libavoid-engine.json`, what the binary was built from. The build is
//   skipped when it would repeat the one recorded there.
//
// Everything the build needs is downloaded into `engine-libavoid`, into
// folders that are not in git, and nothing is installed outside of them:
//
// - `.emsdk`: the Emscripten SDK in the version below (about 2 GB),
// - `.adaptagrams`: libavoid's sources at the commit below, which is the one
//   the master branch of `libavoid-js` is built from (0.5.0 was built from
//   the tag `v1.0.9`). They are compiled as they are.
//
// Requires `git`, and for installing the SDK a `python3` of version 3.10 or
// newer on the PATH.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';

const EMSCRIPTEN_VERSION = '7.0.0';
const EMSDK_REPOSITORY = 'https://github.com/emscripten-core/emsdk.git';
// The fork `libavoid-js` builds from, at its tag `v2.0.0`.
const ADAPTAGRAMS_REPOSITORY = 'https://github.com/Aksem/adaptagrams.git';
const ADAPTAGRAMS_COMMIT = 'bfc4a8dbbaad20c37cdd3ec85e85892f505fac4a';
const LIBAVOID_PATH = 'cola/libavoid';
// Every source of libavoid but `timer.cpp`, as `libavoid-js` compiles it.
const LIBAVOID_SOURCES = [
    'actioninfo', 'connectionpin', 'connector', 'connend', 'geometry', 'geomtypes', 'graph', 'hyperedge',
    'hyperedgeimprover', 'hyperedgetree', 'junction', 'makepath', 'mtst', 'obstacle', 'orthogonal', 'router',
    'scanline', 'shape', 'uniqueid', 'vertices', 'viscluster', 'visibility', 'vpsc',
];
const MINIMUM_PYTHON = [3, 10];
const PYTHON_COMMANDS = ['python3', 'python3.13', 'python3.12', 'python3.11', 'python3.10'];
const OUTPUT_NAME = 'libavoid-engine';

// The optimization and exception settings are the ones `libavoid-js` is
// built with, assertions of libavoid included. Emscripten's own runtime
// assertions (`-sASSERTIONS=1`), which `libavoid-js` 0.5.0 turned on, are
// left off: they make routing several times slower (see the README).
const COMPILER_FLAGS = [
    '-O3',
    '-flto',
    '-fwasm-exceptions',
    '-std=c++17',
    // libavoid's own warnings are not this package's to fix.
    '-w',
    // No JavaScript around the module, and no `main()`: it is a library.
    '-sSTANDALONE_WASM=1',
    '--no-entry',
    '-sALLOW_MEMORY_GROWTH=1',
    '-sFILESYSTEM=0',
];

const packageDirectory = dirname(dirname(fileURLToPath(import.meta.url)));
const engineDirectory = join(packageDirectory, 'engine-libavoid');
const emsdkDirectory = join(engineDirectory, '.emsdk');
const adaptagramsDirectory = join(engineDirectory, '.adaptagrams');
const wrapperPath = join(engineDirectory, 'wrapper.cpp');
const outputDirectory = join(packageDirectory, 'src', 'generated', 'libavoid');
const binaryPath = join(outputDirectory, `${OUTPUT_NAME}.wasm`);
const recordPath = join(outputDirectory, `${OUTPUT_NAME}.json`);

function run(command, args, options = {}) {
    try {
        return execFileSync(command, args, { stdio: ['ignore', 'pipe', 'inherit'], encoding: 'utf8', ...options });
    } catch (error) {
        if (error.code === 'ENOENT') {
            throw new Error(`\`${command}\` was not found. See the requirements at the top of scripts/build-libavoid.mjs.`, { cause: error });
        }
        throw error;
    }
}

function isPythonRecentEnough(command) {
    const check = `import sys; sys.exit(0 if sys.version_info >= (${MINIMUM_PYTHON.join(', ')}) else 1)`;
    try {
        execFileSync(command, ['-c', check], { stdio: 'ignore' });
        return true;
    } catch {
        return false;
    }
}

// The Python the SDK runs on: the one it brought along (it does on macOS and
// Windows), or one from the PATH.
function findPython() {
    const bundledDirectory = join(emsdkDirectory, 'python');
    const bundled = existsSync(bundledDirectory)
        ? readdirSync(bundledDirectory).map((version) => join(bundledDirectory, version, 'bin', 'python3')).find(existsSync)
        : undefined;
    const python = bundled ?? PYTHON_COMMANDS.find(isPythonRecentEnough);
    if (!python) {
        throw new Error(`The Emscripten SDK needs Python ${MINIMUM_PYTHON.join('.')} or newer; none of ${PYTHON_COMMANDS.join(', ')} is one.`);
    }
    return python;
}

// Installs the Emscripten SDK into `.emsdk`, unless it is there, and returns
// the compiler and the environment it runs in.
function prepareCompiler() {
    const compiler = join(emsdkDirectory, 'upstream', 'emscripten', 'em++');
    const configuration = join(emsdkDirectory, '.emscripten');
    if (!existsSync(compiler) || !existsSync(configuration)) {
        console.log(`Installing the Emscripten SDK ${EMSCRIPTEN_VERSION} into engine-libavoid/.emsdk`);
        rmSync(emsdkDirectory, { recursive: true, force: true });
        run('git', ['clone', '--quiet', '--depth', '1', '--branch', EMSCRIPTEN_VERSION, EMSDK_REPOSITORY, emsdkDirectory]);
        const manager = join(emsdkDirectory, 'emsdk');
        const environment = { ...process.env, EMSDK_PYTHON: findPython() };
        run(manager, ['install', EMSCRIPTEN_VERSION], { env: environment, stdio: ['ignore', 'ignore', 'inherit'] });
        // Writes `.emsdk/.emscripten`, the configuration of this copy only.
        run(manager, ['activate', EMSCRIPTEN_VERSION], { env: environment, stdio: ['ignore', 'ignore', 'inherit'] });
        // The archives the SDK was unpacked from.
        rmSync(join(emsdkDirectory, 'downloads'), { recursive: true, force: true });
    }
    return { compiler, environment: { ...process.env, EM_CONFIG: configuration, EMSDK_PYTHON: findPython() }};
}

// Fetches libavoid's sources into `.adaptagrams`, unless the pinned commit
// is there.
function prepareSources() {
    const git = (...args) => run('git', args, { cwd: adaptagramsDirectory }).trim();
    const isFetched = existsSync(join(adaptagramsDirectory, '.git')) && git('rev-parse', 'HEAD') === ADAPTAGRAMS_COMMIT;
    if (!isFetched) {
        console.log(`Fetching libavoid at ${ADAPTAGRAMS_COMMIT} into engine-libavoid/.adaptagrams`);
        rmSync(adaptagramsDirectory, { recursive: true, force: true });
        mkdirSync(adaptagramsDirectory, { recursive: true });
        git('init', '--quiet');
        git('remote', 'add', 'origin', ADAPTAGRAMS_REPOSITORY);
        git('sparse-checkout', 'set', LIBAVOID_PATH);
        git('fetch', '--quiet', '--depth', '1', '--filter=blob:none', 'origin', ADAPTAGRAMS_COMMIT);
        git('-c', 'advice.detachedHead=false', 'checkout', '--quiet', 'FETCH_HEAD');
    }
    return join(adaptagramsDirectory, LIBAVOID_PATH);
}

// What the binary is built from. Another build of the same is the same binary.
function describeBuild() {
    return {
        emscripten: EMSCRIPTEN_VERSION,
        adaptagrams: { repository: ADAPTAGRAMS_REPOSITORY, commit: ADAPTAGRAMS_COMMIT },
        sources: LIBAVOID_SOURCES,
        flags: COMPILER_FLAGS,
        wrapperSha256: createHash('sha256').update(readFileSync(wrapperPath)).digest('hex'),
    };
}

function isBuilt(build) {
    if (!existsSync(binaryPath) || !existsSync(recordPath)) return false;
    return readFileSync(recordPath, 'utf8') === `${JSON.stringify(build, null, 4)}\n`;
}

function reportBinary(prefix) {
    const binary = readFileSync(binaryPath);
    const kilobytes = (bytes) => `${(bytes / 1024).toFixed(1)} kB`;
    console.log(`${prefix} ${OUTPUT_NAME}.wasm (${kilobytes(binary.length)}, ${kilobytes(gzipSync(binary).length)} gzipped) in src/generated/libavoid`);
}

const build = describeBuild();
if (isBuilt(build)) {
    reportBinary('Up to date:');
} else {
    const { compiler, environment } = prepareCompiler();
    const libavoidDirectory = prepareSources();

    rmSync(outputDirectory, { recursive: true, force: true });
    mkdirSync(outputDirectory, { recursive: true });
    run(compiler, [
        ...COMPILER_FLAGS,
        // libavoid includes its headers as `libavoid/...`.
        `-I${dirname(libavoidDirectory)}`,
        wrapperPath,
        ...LIBAVOID_SOURCES.map((source) => join(libavoidDirectory, `${source}.cpp`)),
        '-o', binaryPath,
    ], { env: environment });
    // The compiler marks a standalone module as executable. It is a file to serve.
    chmodSync(binaryPath, 0o644);

    copyFileSync(join(libavoidDirectory, 'LICENSE.LGPL'), join(outputDirectory, 'LICENSE.LGPL'));
    writeFileSync(recordPath, `${JSON.stringify(build, null, 4)}\n`);
    reportBinary('Built');
}
