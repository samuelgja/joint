import { Router } from '../generated/wasm/engine.js';
import type { EngineRouter, EngineRouterSettings } from './EngineRouter.mjs';
import { viewEngineMemory } from './loadEngine.mjs';

/**
 * A router of the Rust engine. The engine must be loaded (see
 * `loadEngine()`) before a router is created.
 */
export class RustEngineRouter implements EngineRouter {
    private readonly router = new Router();

    setOptions(settings: EngineRouterSettings): void {
        this.router.setOptions(
            settings.shapeBufferDistance,
            settings.idealNudgingDistance,
            settings.segmentPenalty,
            settings.nudgeOrthogonalSegmentsConnectedToShapes,
            settings.nudgeSharedPathsWithCommonEndPoint,
            settings.nudgeOrthogonalTouchingColinearSegments
        );
    }

    input(length: number): Float64Array {
        // The view is created after the call that makes room for it, which
        // may grow the engine's memory.
        return viewEngineMemory(this.router.inputBuffer(length), length);
    }

    setShapes(count: number): void {
        this.router.setShapes(count);
    }

    setConnectors(count: number): void {
        this.router.setConnectors(count);
    }

    moveShape(id: number, x: number, y: number, width: number, height: number): boolean {
        return this.router.moveShape(id, x, y, width, height);
    }

    deleteShape(id: number): boolean {
        return this.router.deleteShape(id);
    }

    deleteConnector(id: number): boolean {
        return this.router.deleteConnector(id);
    }

    clear(): void {
        this.router.clear();
    }

    processTransaction(): Float64Array {
        const outputLength = this.router.processTransaction();
        return viewEngineMemory(this.router.outputBuffer(), outputLength);
    }

    hasChecksDue(): boolean {
        return this.router.hasChecksDue();
    }

    free(): void {
        this.router.free();
    }
}
