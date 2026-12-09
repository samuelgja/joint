/**
 * Hands out the small integers the engine names shapes and connectors by.
 * The engine keeps them in tables indexed by id, so released ids are handed
 * out again before new ones to keep those tables dense.
 */
export class IdPool {
    private readonly released: number[] = [];
    private nextId = 0;

    /**
     * Takes an id out of the pool.
     *
     * @returns An id no other holder has.
     */
    acquire(): number {
        return this.released.pop() ?? this.nextId++;
    }

    /**
     * Returns an id to the pool. The caller must no longer use it.
     *
     * @param id - An id obtained from {@link acquire}.
     */
    release(id: number): void {
        this.released.push(id);
    }

    /** Takes every id back, as if none had been handed out. */
    reset(): void {
        this.released.length = 0;
        this.nextId = 0;
    }
}
