import {
    DRAG_TEST,
    ENGINES,
    ENGINE_ORDER,
    Session,
    nextFrame,
    type BuiltinRouter,
    type DragResult,
    type EngineId,
    type KnobName,
    type RunConfig,
    type StartupResult
} from './bench';
import type { GraphKind } from './graph';
import type { TransitionEasing } from './bench';
import { MAX_PORTS_PER_SIDE } from './shapes';
import type { RouteQuality } from './metrics';

// The page: reads the controls, runs a `Session` for the selected engine,
// and shows what it measured, for this run and next to the other engines
// measured on the same graph.

/**
 * Above this many nodes libavoid can take seconds for a single route. Its
 * cost depends on the diagram far more than on its size, and most of all on
 * links that attach to ports: measured in this demo with one port on the
 * left and one on the right, 40 scattered nodes route in 0.25 s, 100 layered
 * ones in 17 s and 100 scattered ones not within two minutes, while 40
 * scattered nodes without ports take 0.03 s. Both libavoid builds behave
 * alike, so it is libavoid's own search, not how it is compiled or driven.
 */
const LIBAVOID_NODE_LIMIT: Record<GraphKind, number> = {
    grid: 120,
    scattered: 20,
    layered: 20,
    hubs: 20
};
/** A link needs two nodes. */
const MIN_NODES = 2;
/** "Run all engines" leaves out the drag test of an engine whose first route took this long. */
const SLOW_FIRST_ROUTE_MS = 1000;
const RERUN_DELAY_MS = 250;
const NBSP = ' ';

interface Settings {
    engine: EngineId;
    worker: boolean;
    debounce: number;
    kind: GraphKind;
    nodes: number;
    links: number;
    seed: number;
    usePorts: boolean;
    portsLeft: number;
    portsRight: number;
    portsTop: number;
    portsBottom: number;
    buffer: number;
    nudging: number;
    penalty: number;
    nudgeShapes: boolean;
    nudgeShared: boolean;
    nudgeTouching: boolean;
    router: BuiltinRouter;
    transition: boolean;
    transitionDebounce: number;
    transitionDuration: number;
    easing: TransitionEasing;
}

interface LedgerRow {
    key: string;
    name: string;
    worker: boolean;
    startup: StartupResult | null;
    drag: DragResult | null;
    /** Why the engine was not run, when "Run all engines" skipped it. */
    skipped: string | null;
    /** Why there is no drag test, when "Run all engines" left it out. */
    dragNote: string | null;
}

type Busy = 'idle' | 'starting' | 'dragging';

function element<T extends HTMLElement>(id: string): T {
    const found = document.getElementById(id);
    if (!found) throw new Error(`Missing element #${id}`);
    return found as T;
}

const form = element<HTMLFormElement>('controls');
const paperHost = element<HTMLDivElement>('paper');
const statusLine = element<HTMLParagraphElement>('status');
const notice = element<HTMLDivElement>('notice');
const noticeText = element<HTMLParagraphElement>('notice-text');
const noticeAction = element<HTMLButtonElement>('notice-action');
const graphSummary = element<HTMLParagraphElement>('graph-summary');
const runDragButton = element<HTMLButtonElement>('run-drag');
const runAllButton = element<HTMLButtonElement>('run-all');
const newGraphButton = element<HTMLButtonElement>('new-graph');
const settingsButton = element<HTMLButtonElement>('toggle-settings');
const clearLedgerButton = element<HTMLButtonElement>('clear-ledger');
const ledgerRows = element<HTMLTableSectionElement>('ledger-rows');
const ledgerEmpty = element<HTMLParagraphElement>('ledger-empty');
const ledgerNote = element<HTMLParagraphElement>('ledger-note');
const headlineValue = element<HTMLParagraphElement>('headline-value');
const headlineCaption = element<HTMLParagraphElement>('headline-caption');

const inputs = {
    worker: element<HTMLInputElement>('worker'),
    debounce: element<HTMLInputElement>('debounce'),
    nodes: element<HTMLInputElement>('nodes'),
    nodesRange: element<HTMLInputElement>('nodes-range'),
    links: element<HTMLInputElement>('links'),
    linksRange: element<HTMLInputElement>('links-range'),
    seed: element<HTMLInputElement>('seed'),
    usePorts: element<HTMLInputElement>('use-ports'),
    portsLeft: element<HTMLInputElement>('ports-left'),
    portsRight: element<HTMLInputElement>('ports-right'),
    portsTop: element<HTMLInputElement>('ports-top'),
    portsBottom: element<HTMLInputElement>('ports-bottom'),
    buffer: element<HTMLInputElement>('buffer'),
    nudging: element<HTMLInputElement>('nudging'),
    penalty: element<HTMLInputElement>('penalty'),
    nudgeShapes: element<HTMLInputElement>('nudge-shapes'),
    nudgeShared: element<HTMLInputElement>('nudge-shared'),
    nudgeTouching: element<HTMLInputElement>('nudge-touching'),
    router: element<HTMLSelectElement>('router'),
    transition: element<HTMLInputElement>('transition'),
    transitionDebounce: element<HTMLInputElement>('transition-debounce'),
    transitionDuration: element<HTMLInputElement>('transition-duration'),
    easing: element<HTMLSelectElement>('easing')
};

let session: Session | null = null;
/** The session of a run that has not finished its first route yet. */
let startingSession: Session | null = null;
let busy: Busy = 'idle';
/** Counts runs, so a run that finishes after a newer one started can tell and step aside. */
let runCounter = 0;
let runningAll = false;
let stopRequested = false;
let rerunTimer: ReturnType<typeof setTimeout> | undefined;
let ledgerGraphKey = '';
let currentRowKey = '';
const ledger = new Map<string, LedgerRow>();

// ---------- Formatting ----------

/**
 * A cross-origin isolated page reads the clock to 5 microseconds; any other
 * page gets it rounded to 100. Figures are printed no finer than they were read.
 */
const HAS_FINE_TIMER = globalThis.crossOriginIsolated === true;

function formatMs(value: number): string {
    if (!Number.isFinite(value)) return 'n/a';
    if (value >= 10_000) return `${(value / 1000).toFixed(1)}${NBSP}s`;
    if (value >= 100) return `${Math.round(value)}${NBSP}ms`;
    if (value >= 10 || !HAS_FINE_TIMER) return `${value.toFixed(1)}${NBSP}ms`;
    return `${value.toFixed(2)}${NBSP}ms`;
}

function formatCount(value: number): string {
    return Math.round(value).toLocaleString('en-US');
}

function span(className: string, text: string): HTMLSpanElement {
    const node = document.createElement('span');
    node.className = className;
    node.textContent = text;
    return node;
}

function setReading(id: string, value: string | null, aside?: string): void {
    const target = element(id);
    target.replaceChildren();
    if (value === null) {
        target.append(span('none', aside ?? 'not run'));
        return;
    }
    target.append(value);
    if (aside) target.append(span('aside', aside));
}

function setReadingLoading(id: string): void {
    element(id).replaceChildren(span('skeleton', ''));
}

// ---------- Settings: the form, and the URL that mirrors it ----------

function clamp(value: number, min: number, max: number, fallback: number): number {
    if (!Number.isFinite(value)) return fallback;
    return Math.min(max, Math.max(min, value));
}

function radioValue(name: string): string {
    return (form.elements.namedItem(name) as RadioNodeList).value;
}

function setRadio(name: string, value: string): void {
    const radio = form.querySelector<HTMLInputElement>(`input[name="${name}"][value="${value}"]`);
    if (radio && !radio.disabled) radio.checked = true;
}

function readSettings(): Settings {
    return {
        engine: radioValue('engine') as EngineId,
        worker: inputs.worker.checked,
        debounce: clamp(inputs.debounce.valueAsNumber, 0, 500, 0),
        kind: radioValue('kind') as GraphKind,
        // No upper limit: how large a diagram to try is the visitor's call.
        nodes: Math.round(clamp(inputs.nodes.valueAsNumber, MIN_NODES, Number.MAX_SAFE_INTEGER, 40)),
        links: clamp(inputs.links.valueAsNumber, 0, Number.MAX_SAFE_INTEGER, 1.75),
        seed: Math.round(clamp(inputs.seed.valueAsNumber, 1, 9999, 1)),
        usePorts: inputs.usePorts.checked,
        portsLeft: Math.round(clamp(inputs.portsLeft.valueAsNumber, 0, MAX_PORTS_PER_SIDE, 1)),
        portsRight: Math.round(clamp(inputs.portsRight.valueAsNumber, 0, MAX_PORTS_PER_SIDE, 1)),
        portsTop: Math.round(clamp(inputs.portsTop.valueAsNumber, 0, MAX_PORTS_PER_SIDE, 0)),
        portsBottom: Math.round(clamp(inputs.portsBottom.valueAsNumber, 0, MAX_PORTS_PER_SIDE, 0)),
        buffer: clamp(inputs.buffer.valueAsNumber, 0, 30, 10),
        nudging: clamp(inputs.nudging.valueAsNumber, 0, 20, 5),
        penalty: clamp(inputs.penalty.valueAsNumber, 0, 200, 10),
        nudgeShapes: inputs.nudgeShapes.checked,
        nudgeShared: inputs.nudgeShared.checked,
        nudgeTouching: inputs.nudgeTouching.checked,
        router: inputs.router.value as BuiltinRouter,
        transition: inputs.transition.checked,
        transitionDebounce: Math.round(clamp(inputs.transitionDebounce.valueAsNumber, 0, 1000, 100)),
        transitionDuration: Math.round(clamp(inputs.transitionDuration.valueAsNumber, 0, 2000, 150)),
        easing: inputs.easing.value as TransitionEasing
    };
}

function writeSettingsToUrl(settings: Settings): void {
    const params = new URLSearchParams();
    Object.entries(settings).forEach(([key, value]) => {
        params.set(key, typeof value === 'boolean' ? (value ? '1' : '0') : String(value));
    });
    history.replaceState(null, '', `${location.pathname}?${params}`);
}

function applySettingsFromUrl(): void {
    const params = new URLSearchParams(location.search);
    const number = (key: string, input: HTMLInputElement) => {
        const value = params.get(key);
        if (value !== null && value !== '' && Number.isFinite(Number(value))) input.value = value;
    };
    const flag = (key: string, input: HTMLInputElement) => {
        const value = params.get(key);
        if (value !== null) input.checked = value === '1';
    };
    const engine = params.get('engine');
    if (engine) setRadio('engine', engine);
    const kind = params.get('kind');
    if (kind) setRadio('kind', kind);
    flag('worker', inputs.worker);
    number('debounce', inputs.debounce);
    number('nodes', inputs.nodes);
    number('links', inputs.links);
    number('seed', inputs.seed);
    flag('usePorts', inputs.usePorts);
    number('portsLeft', inputs.portsLeft);
    number('portsRight', inputs.portsRight);
    number('portsTop', inputs.portsTop);
    number('portsBottom', inputs.portsBottom);
    number('buffer', inputs.buffer);
    number('nudging', inputs.nudging);
    number('penalty', inputs.penalty);
    flag('nudgeShapes', inputs.nudgeShapes);
    flag('nudgeShared', inputs.nudgeShared);
    flag('nudgeTouching', inputs.nudgeTouching);
    const router = params.get('router');
    if (router === 'manhattan' || router === 'rightAngle') inputs.router.value = router;
    flag('transition', inputs.transition);
    number('transitionDebounce', inputs.transitionDebounce);
    number('transitionDuration', inputs.transitionDuration);
    const easing = params.get('easing');
    if (easing === 'linear' || easing === 'easeOut' || easing === 'easeInOut') inputs.easing.value = easing;
}

function toRunConfig(settings: Settings): RunConfig {
    const engine = ENGINES[settings.engine];
    return {
        engine: settings.engine,
        worker: settings.worker && engine.knobs.has('worker'),
        debounceTime: settings.debounce,
        knobs: {
            shapeBufferDistance: settings.buffer,
            idealNudgingDistance: settings.nudging,
            segmentPenalty: settings.penalty,
            nudgeOrthogonalSegmentsConnectedToShapes: settings.nudgeShapes,
            nudgeSharedPathsWithCommonEndPoint: settings.nudgeShared,
            nudgeOrthogonalTouchingColinearSegments: settings.nudgeTouching,
            builtinRouter: settings.router
        },
        transition: settings.transition && engine.knobs.has('transition')
            ? { debounce: settings.transitionDebounce, duration: settings.transitionDuration, easing: settings.easing }
            : null,
        ports: settings.usePorts
            ? { left: settings.portsLeft, right: settings.portsRight, top: settings.portsTop, bottom: settings.portsBottom }
            : null,
        graph: {
            kind: settings.kind,
            nodes: settings.nodes,
            linksPerNode: settings.links,
            seed: settings.seed
        }
    };
}

function engineLabel(config: RunConfig): string {
    if (config.engine !== 'jointjs') return ENGINES[config.engine].name;
    return `JointJS ${config.knobs.builtinRouter}`;
}

function rowKeyOf(config: RunConfig): string {
    const variant = config.engine === 'jointjs' ? config.knobs.builtinRouter : '';
    return `${config.engine}|${variant}|${config.worker ? 'worker' : 'main'}`;
}

/** Enables the options the selected engine takes and says why the others are off. */
function syncControls(settings: Settings): void {
    const engine = ENGINES[settings.engine];
    form.querySelectorAll<HTMLElement>('[data-knob]').forEach((wrapper) => {
        const supported = engine.knobs.has(wrapper.dataset.knob as KnobName);
        wrapper.querySelectorAll<HTMLInputElement | HTMLSelectElement>('input, select').forEach((control) => {
            control.disabled = !supported;
        });
    });

    const isAnimating = settings.transition && engine.knobs.has('transition');
    [inputs.transitionDebounce, inputs.transitionDuration, inputs.easing].forEach((control) => {
        control.disabled = !isAnimating;
    });
    [inputs.portsLeft, inputs.portsRight, inputs.portsTop, inputs.portsBottom].forEach((control) => {
        control.disabled = !settings.usePorts;
    });
    const supportsWorker = engine.knobs.has('worker');
    inputs.worker.disabled = !supportsWorker;
    inputs.debounce.disabled = !supportsWorker || !settings.worker;
    element('worker-hint').textContent = supportsWorker
        ? 'Routes are computed off the main thread and arrive a moment later.'
        : 'The built-in routers run while the paper renders, on the main thread.';

    element('nodes-hint').textContent = engine.isLibavoid && isHeavyForLibavoid(settings)
        ? `libavoid can take seconds per move ${heavyGraphPhrase(settings)}.`
        : 'Any number. The slider stops at 300.';

    // A range input shows a value beyond its ends at the nearest end.
    inputs.linksRange.value = String(settings.links);
    inputs.nodesRange.value = String(settings.nodes);
}

/** Whether libavoid is likely to need seconds per move on this graph. */
function isHeavyForLibavoid(settings: Settings): boolean {
    return settings.nodes > LIBAVOID_NODE_LIMIT[settings.kind];
}

function heavyGraphPhrase(settings: Settings): string {
    return `on a ${settings.kind} graph above ${LIBAVOID_NODE_LIMIT[settings.kind]} nodes`;
}

// ---------- This run ----------

const STARTUP_READINGS = ['m-load', 'm-block', 'm-drawn', 'm-fallback', 'm-bends', 'm-length', 'm-crossings', 'm-through'];
const DRAG_READINGS = ['m-move-median', 'm-move-p95', 'm-frame', 'm-move-block', 'm-rerouted'];

function showReadingsLoading(): void {
    headlineValue.replaceChildren(span('skeleton skeleton--reading', ''));
    [...STARTUP_READINGS, ...DRAG_READINGS].forEach(setReadingLoading);
}

function showReadingsIdle(reason: string): void {
    headlineValue.replaceChildren(span('none', 'not run'));
    headlineCaption.textContent = reason;
    [...STARTUP_READINGS, ...DRAG_READINGS].forEach((id) => setReading(id, null));
}

function showQuality(quality: RouteQuality): void {
    setReading('m-bends', formatCount(quality.bends));
    setReading('m-length', formatCount(quality.length));
    if (quality.crossings === null) {
        setReading('m-crossings', null, 'too many to count');
    } else {
        setReading('m-crossings', formatCount(quality.crossings));
    }
    setReading('m-through', formatCount(quality.linksThroughShapes));
}

function showStartup(config: RunConfig, startup: StartupResult): void {
    headlineValue.textContent = formatMs(startup.firstRouteMs);
    headlineCaption.textContent = `First route: ${startup.links} links between ${startup.nodes} nodes, routed once by ${engineLabel(config)}.`;
    if (startup.loadMs === null) {
        setReading('m-load', null, 'nothing to load');
    } else if (startup.loadIsFirst || startup.firstLoadMs === null) {
        setReading('m-load', formatMs(startup.loadMs), 'first load');
    } else {
        setReading('m-load', formatMs(startup.loadMs), `first load ${formatMs(startup.firstLoadMs)}`);
    }
    setReading('m-block', formatMs(startup.firstBlockMs));
    setReading('m-drawn', formatMs(startup.drawnMs), `render ${formatMs(startup.renderMs)}`);
    if (startup.fallbackLinks === null) {
        setReading('m-fallback', null, 'not reported');
    } else {
        setReading('m-fallback', `${startup.fallbackLinks} of ${startup.links}`);
    }
    showQuality(startup.quality);
}

function showDrag(drag: DragResult | null): void {
    if (!drag) {
        DRAG_READINGS.forEach((id) => setReading(id, null));
        return;
    }
    const moves = drag.stoppedEarly ? `${drag.moves} of ${drag.plannedMoves} steps` : `${drag.moves} steps`;
    setReading('m-move-median', formatMs(drag.routeMedianMs), moves);
    setReading('m-move-p95', formatMs(drag.routeP95Ms));
    setReading('m-frame', formatMs(drag.frameMedianMs), `p95 ${formatMs(drag.frameP95Ms)}`);
    setReading('m-move-block', formatMs(drag.blockMedianMs));
    setReading('m-rerouted', drag.reroutedMean.toFixed(1));
    showQuality(drag.quality);
}

// ---------- The ledger ----------

interface Column {
    read: (row: LedgerRow) => number | null;
    format: (value: number) => string;
}

const COLUMNS: Column[] = [
    { read: (row) => row.startup?.firstLoadMs ?? null, format: formatMs },
    { read: (row) => row.startup?.firstRouteMs ?? null, format: formatMs },
    { read: (row) => row.drag?.routeMedianMs ?? null, format: formatMs },
    { read: (row) => row.drag?.routeP95Ms ?? null, format: formatMs },
    { read: (row) => (row.drag ?? row.startup)?.quality.bends ?? null, format: formatCount },
    { read: (row) => (row.drag ?? row.startup)?.quality.linksThroughShapes ?? null, format: formatCount }
];
const BAR_COLUMN = 2;

function cell(className: string, ...children: Array<Node | string>): HTMLTableCellElement {
    const td = document.createElement('td');
    td.className = className;
    td.append(...children);
    return td;
}

function renderLedger(): void {
    const rows = [...ledger.values()];
    ledgerEmpty.hidden = rows.length > 0;
    clearLedgerButton.disabled = rows.length === 0;

    // The lowest value of a column is set heavier, once the rows differ in it.
    const best = COLUMNS.map((column) => {
        const values = rows.map(column.read).filter((value): value is number => value !== null && Number.isFinite(value));
        const lowest = Math.min(...values);
        return values.length > 1 && lowest < Math.max(...values) ? lowest : null;
    });
    const barValues = rows.map(COLUMNS[BAR_COLUMN].read).filter((value): value is number => value !== null && Number.isFinite(value));
    const slowest = barValues.length > 0 ? Math.max(...barValues) : 0;
    const fastest = barValues.length > 0 ? Math.min(...barValues) : 0;

    ledgerRows.replaceChildren(...rows.map((row) => {
        const tr = document.createElement('tr');
        const isCurrent = row.key === currentRowKey;
        tr.classList.toggle('is-current', isCurrent);

        if (isCurrent) tr.setAttribute('aria-current', 'true');

        const name = cell('', span('ledger__name', row.name));
        if (row.worker) name.append(span('chip chip--instrument', 'Worker'));
        tr.append(name);

        if (row.skipped) {
            const reason = cell('', span('none', row.skipped));
            reason.colSpan = COLUMNS.length;
            tr.append(reason);
            return tr;
        }

        COLUMNS.forEach((column, index) => {
            const value = column.read(row);
            if (index === BAR_COLUMN) {
                tr.append(barCell(value, slowest, fastest, best[index], row.dragNote));
                return;
            }
            if (value === null) {
                const text = index === 0 && row.startup ? 'none' : 'not run';
                tr.append(cell('num', span('none', text)));
                return;
            }
            const td = cell('num', column.format(value));
            td.classList.toggle('is-best', best[index] !== null && value === best[index]);
            tr.append(td);
        });
        return tr;
    }));
}

function barCell(value: number | null, slowest: number, fastest: number, best: number | null, note: string | null): HTMLTableCellElement {
    if (value === null) return cell('ledger__bar', span('none', note ?? 'drag test not run'));
    const track = span('ledger__track', '');
    const mark = span('ledger__mark', '');
    mark.style.setProperty('--share', slowest > 0 ? (value / slowest).toFixed(4) : '0');
    track.append(mark);
    const wrapper = span('ledger__bar-cell', '');
    const ratio = fastest > 0 && best !== null && value !== best ? `${(value / fastest).toFixed(1)}x` : '';
    wrapper.append(track, span('ledger__value', formatMs(value)), span('ledger__ratio', ratio));
    const td = cell('ledger__bar', wrapper);
    td.classList.toggle('is-best', best !== null && value === best);
    return td;
}

function describeGraph(settings: Settings, links?: number): string {
    const linkText = links === undefined ? `${settings.links.toFixed(2)} links per node` : `${links} links`;
    const portCount = settings.portsLeft + settings.portsRight + settings.portsTop + settings.portsBottom;
    const portText = settings.usePorts ? `${portCount} ports per node` : 'no ports';
    return `${settings.kind} graph, ${settings.nodes} nodes, ${linkText}, ${portText}, seed ${settings.seed}`;
}

/** Rows compare engines on one graph: a different graph starts a new ledger. */
function syncLedgerToGraph(settings: Settings): void {
    const portKey = settings.usePorts
        ? `${settings.portsLeft}+${settings.portsRight}+${settings.portsTop}+${settings.portsBottom}`
        : 'none';
    const graphKey = `${settings.kind}|${settings.nodes}|${settings.links}|${settings.seed}|${portKey}`;
    if (graphKey !== ledgerGraphKey) {
        ledger.clear();
        ledgerGraphKey = graphKey;
    }
    const timer = HAS_FINE_TIMER ? 'Timer read to 0.005 ms.' : 'Timer rounded to 0.1 ms by the browser.';
    ledgerNote.textContent = `Measured on the ${describeGraph(settings)}; changing it clears the rows. The shaded row is the one on the paper. ${timer}`;
}

// ---------- Running ----------

function setStatus(text: string): void {
    statusLine.textContent = text;
}

function showNotice(text: string, action: string | null, isError = false): void {
    noticeText.textContent = text;
    noticeAction.hidden = action === null;
    if (action !== null) noticeAction.textContent = action;
    notice.classList.toggle('is-error', isError);
    notice.hidden = false;
}

function setBusy(next: Busy): void {
    busy = next;
    const testing = busy === 'dragging';
    runDragButton.textContent = testing || runningAll ? 'Stop' : 'Run drag test';
    runDragButton.disabled = !testing && !runningAll && (busy !== 'idle' || !session);
    runAllButton.disabled = runningAll || busy !== 'idle';
    newGraphButton.disabled = runningAll;
    form.querySelectorAll('fieldset').forEach((fieldset) => {
        fieldset.disabled = runningAll;
    });
}

function disposeSession(): void {
    session?.dispose();
    session = null;
    // Ends a run still loading or routing: its Worker is terminated at once.
    startingSession?.dispose();
    startingSession = null;
    paperHost.replaceChildren();
}

/**
 * Builds the diagram and routes it with the selected engine.
 *
 * @param force - Run even where the page would first warn that the run can freeze the tab.
 * @returns Whether the run finished and its session is on the paper.
 */
async function startRun(force = false): Promise<boolean> {
    clearTimeout(rerunTimer);
    const run = ++runCounter;
    const settings = readSettings();
    const config = toRunConfig(settings);
    disposeSession();
    writeSettingsToUrl(settings);
    syncControls(settings);
    syncLedgerToGraph(settings);
    currentRowKey = '';
    notice.hidden = true;
    graphSummary.textContent = describeGraph(settings);

    if (!force && ENGINES[config.engine].isLibavoid && !config.worker && isHeavyForLibavoid(settings)) {
        setStatus('Waiting for your go-ahead');
        showReadingsIdle('Not run yet.');
        showNotice(
            `${engineLabel(config)} on the main thread can freeze this tab for seconds at a time ${heavyGraphPhrase(settings)}. Route in a Web Worker to keep the page responsive, or run it as it is.`,
            'Run anyway'
        );
        renderLedger();
        setBusy('idle');
        return false;
    }

    setBusy('starting');
    showReadingsLoading();
    headlineCaption.textContent = 'First route: every link routed once.';
    renderLedger();

    const created = new Session(config, paperHost);
    startingSession = created;
    try {
        await created.run((text) => {
            if (run === runCounter) setStatus(`${engineLabel(config)}: ${text.toLowerCase()}`);
        });
    } catch (error) {
        created.dispose();
        if (run !== runCounter) return false;
        startingSession = null;
        const message = error instanceof Error ? error.message : String(error);
        setStatus(`${engineLabel(config)} failed`);
        showReadingsIdle('The run failed.');
        showNotice(`${engineLabel(config)} could not route this graph: ${message}`, 'Try again', true);
        setBusy('idle');
        return false;
    }
    if (run !== runCounter || created.isDisposed) {
        created.dispose();
        return false;
    }

    startingSession = null;
    session = created;
    const { startup } = created;
    const key = rowKeyOf(config);
    currentRowKey = key;
    ledger.set(key, { key, name: engineLabel(config), worker: config.worker, startup, drag: null, skipped: null, dragNote: null });

    graphSummary.textContent = describeGraph(settings, startup.links);
    setStatus(`${engineLabel(config)}, ${config.worker ? 'Web Worker' : 'main thread'}: ${startup.links} links routed in ${formatMs(startup.firstRouteMs)}`);
    showStartup(config, startup);
    showDrag(null);
    renderLedger();

    created.onRoutesChanged = () => {
        if (session !== created || busy !== 'idle') return;
        showQuality(created.measureQuality());
    };
    setBusy('idle');
    return true;
}

/** Drops the run that is starting: its engine is destroyed and nothing of it is shown. */
function cancelRun(): void {
    runCounter++;
    disposeSession();
    setStatus('Stopped');
    showReadingsIdle('Stopped before the first route finished.');
    setBusy('idle');
}

async function runDragTest(): Promise<void> {
    const active = session;
    if (!active || busy !== 'idle') return;
    stopRequested = false;
    setBusy('dragging');
    const label = engineLabel(active.config);
    try {
        const drag = await active.runDragTest(
            (done, planned) => setStatus(`${label}: drag test, step ${done} of ${planned}`),
            () => stopRequested
        );
        if (session !== active) return;
        const row = ledger.get(currentRowKey);
        if (row && drag.moves > 0) row.drag = drag;
        showDrag(drag.moves > 0 ? drag : null);
        const ending = drag.stoppedEarly ? `stopped after ${drag.moves} of ${drag.plannedMoves} steps` : `${drag.moves} steps`;
        setStatus(`${label}: reroute median ${formatMs(drag.routeMedianMs)}, ${ending}`);
        renderLedger();
    } catch (error) {
        if (session !== active) return;
        const message = error instanceof Error ? error.message : String(error);
        setStatus(`${label}: the drag test failed`);
        showNotice(`The drag test stopped: ${message}`, 'Try again', true);
    } finally {
        // A newer run that replaced this session owns the busy state now.
        if (session === active) setBusy('idle');
    }
}

/** Runs every engine on the current graph, the selected one last so it is the one left on the paper. */
async function runAll(): Promise<void> {
    if (runningAll || busy !== 'idle') return;
    const selected = readSettings().engine;
    const order = [...ENGINE_ORDER.filter((engine) => engine !== selected), selected];
    runningAll = true;
    stopRequested = false;
    setBusy('idle');
    try {
        for (const engineId of order) {
            if (stopRequested) break;
            const settings = { ...readSettings(), engine: engineId };
            const config = toRunConfig(settings);
            const skipped = (ENGINES[engineId].isLibavoid && isHeavyForLibavoid(settings))
                ? `skipped: libavoid can take seconds per move ${heavyGraphPhrase(settings)}`
                : null;
            if (skipped) {
                syncLedgerToGraph(settings);
                const key = rowKeyOf(config);
                ledger.set(key, { key, name: engineLabel(config), worker: config.worker, startup: null, drag: null, skipped, dragNote: null });
                renderLedger();
                continue;
            }
            // The radios are disabled while this runs, so set the state directly.
            const radio = form.querySelector<HTMLInputElement>(`input[name="engine"][value="${engineId}"]`);
            if (radio) radio.checked = true;
            const started = await startRun(true);
            if (!started) break;
            await nextFrame();
            if (stopRequested) break;
            const firstRouteMs = session?.startup.firstRouteMs ?? 0;
            if (firstRouteMs > SLOW_FIRST_ROUTE_MS) {
                // A drag test would take about this long again, step after step.
                const row = ledger.get(currentRowKey);
                if (row) row.dragNote = `left out: first route took ${formatMs(firstRouteMs)}`;
                renderLedger();
                continue;
            }
            await runDragTest();
            await nextFrame();
        }
    } finally {
        runningAll = false;
        setBusy('idle');
    }
}

function scheduleRun(): void {
    const settings = readSettings();
    syncControls(settings);
    clearTimeout(rerunTimer);
    rerunTimer = setTimeout(() => {
        void startRun();
    }, RERUN_DELAY_MS);
}

// ---------- Wiring ----------

function init(): void {
    applySettingsFromUrl();
    syncControls(readSettings());

    form.addEventListener('submit', (event) => event.preventDefault());
    form.addEventListener('input', (event) => {
        if (event.target === inputs.nodesRange) inputs.nodes.value = inputs.nodesRange.value;
        if (event.target === inputs.linksRange) inputs.links.value = inputs.linksRange.value;
        scheduleRun();
    });

    newGraphButton.addEventListener('click', () => {
        const seed = readSettings().seed;
        inputs.seed.value = String(seed >= 9999 ? 1 : seed + 1);
        void startRun();
    });
    runDragButton.addEventListener('click', () => {
        if (busy === 'dragging' || runningAll) {
            stopRequested = true;
            // An engine still loading or routing in its Worker is dropped;
            // the run notices that it has been replaced and steps aside.
            if (busy === 'starting') cancelRun();
            return;
        }
        void runDragTest();
    });
    runAllButton.addEventListener('click', () => {
        void runAll();
    });
    noticeAction.addEventListener('click', () => {
        void startRun(true);
    });
    clearLedgerButton.addEventListener('click', () => {
        const current = ledger.get(currentRowKey);
        ledger.clear();
        if (current) ledger.set(current.key, current);
        renderLedger();
    });
    settingsButton.addEventListener('click', () => {
        const isOpen = form.classList.toggle('is-open');
        settingsButton.setAttribute('aria-expanded', String(isOpen));
    });

    void startRun();
}

init();

// What the drag test does, for the button's description.
runDragButton.title = `Moves ${DRAG_TEST.nodes} nodes ${DRAG_TEST.stepsOut} steps out and back, ${DRAG_TEST.stepSize} px a step, the same for every engine.`;
