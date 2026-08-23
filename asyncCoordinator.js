const NO_PENDING = Symbol('no-pending');

// Shares one asynchronous operation between every caller using the same key.
// The entry is retired only if it still belongs to that operation, so a clear
// followed by a new request cannot be deleted by the older promise settling.
export class SingleFlightMap {
    constructor() {
        this._inFlight = new Map();
    }

    run(key, factory) {
        const existing = this._inFlight.get(key);
        if (existing)
            return existing;

        let task;
        task = Promise.resolve()
            .then(factory)
            .finally(() => {
                if (this._inFlight.get(key) === task)
                    this._inFlight.delete(key);
            });
        this._inFlight.set(key, task);
        return task;
    }

    clear() {
        this._inFlight.clear();
    }

    delete(key) {
        this._inFlight.delete(key);
    }

    get size() {
        return this._inFlight.size;
    }
}

// Runs at most one task at a time. Requests received while a task is running
// become one pending task (optionally merged), and immediately make the old
// task's context stale so it can stop before committing UI state.
export class LatestWinsRunner {
    constructor(run, {merge = (_previous, next) => next, onError = null} = {}) {
        this._run = run;
        this._merge = merge;
        this._onError = onError;
        this._pending = NO_PENDING;
        this._generation = 0;
        this._drainPromise = null;
        this._cancelled = false;
    }

    request(value) {
        if (this._cancelled)
            return Promise.resolve();

        const generation = ++this._generation;
        if (this._pending === NO_PENDING) {
            this._pending = {value, generation};
        } else {
            this._pending = {
                value: this._merge(this._pending.value, value),
                generation,
            };
        }

        if (!this._drainPromise) {
            this._drainPromise = this._drain().finally(() => {
                this._drainPromise = null;
            });
        }

        return this._drainPromise;
    }

    invalidate() {
        this._generation++;
    }

    cancel() {
        this._cancelled = true;
        this._generation++;
        this._pending = NO_PENDING;
    }

    async whenIdle() {
        await this._drainPromise;
    }

    async _drain() {
        while (!this._cancelled && this._pending !== NO_PENDING) {
            const task = this._pending;
            this._pending = NO_PENDING;
            const context = {
                generation: task.generation,
                isCurrent: () => !this._cancelled && task.generation === this._generation,
            };

            try {
                await this._run(task.value, context);
            } catch (error) {
                if (this._onError)
                    this._onError(error);
                else
                    throw error;
            }
        }
    }
}
