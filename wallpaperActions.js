// Public preferences-to-engine commands. No GUI, file, or Shell dependencies.
const ACTIONS = new Set(['apply', 'next', 'previous', 'exclude', 'restore', 'download', 'shuffle']);
export function parseWallpaperAction(value) {
    const r = typeof value === 'string' ? JSON.parse(value) : value;
    if (!r || typeof r !== 'object' || !/^[a-zA-Z0-9-]{1,80}$/.test(r.id ?? '') || !ACTIONS.has(r.action))
        throw new Error('Invalid wallpaper action');
    if (!['download', 'shuffle', 'restore'].includes(r.action) &&
        (typeof r.monitor !== 'string' || !/^[\w.-]{1,80}$/.test(r.monitor)))
        throw new Error('Choose a connected display');
    if (r.action === 'apply' && (typeof r.path !== 'string' || r.path.length > 4096 ||
        !r.path.startsWith('/') || r.path.includes('\0') || !/\.(png|jpe?g|webp)$/i.test(r.path)))
        throw new Error('Choose a local PNG, JPEG, or WebP image');
    if (r.action === 'restore' && (typeof r.name !== 'string' || !r.name || r.name.length > 255 || r.name.includes('/')))
        throw new Error('Choose an excluded image');
    return Object.freeze({...r});
}

export class WallpaperActions {
    constructor({execute, publish}) {
        this._execute = execute;
        this._publish = publish;
        this._queue = new Map();
        this._latest = new Map();
        this._paused = '';
        this._dead = false;
        this._running = null;
    }
    submit(value) {
        const r = parseWallpaperAction(value);
        if (this._dead) return;
        const key = r.monitor ?? r.action;
        this._latest.set(key, r.id);
        this._queue.set(key, r);
        this._status(r, 'queued', this._paused ? `Waiting: ${this._paused}` : 'Waiting to apply');
        this._drain();
    }
    setPaused(reason) {
        this._paused = reason;
        if (reason) {
            for (const r of this._queue.values()) this._status(r, 'queued', `Waiting: ${reason}`);
        } else this._drain();
    }
    _status(r, state, message) {
        if (!this._dead) this._publish({id: r.id, action: r.action, monitor: r.monitor ?? '', state, message});
    }
    _drain() {
        if (this._running || this._dead || this._paused || !this._queue.size) return;
        this._running = this._run().finally(() => {
            this._running = null;
            if (this._queue.size && !this._paused && !this._dead) this._drain();
        });
    }
    async _run() {
        while (this._queue.size && !this._paused && !this._dead) {
            const [key, r] = this._queue.entries().next().value;
            this._queue.delete(key);
            const isCurrent = () => !this._dead && this._latest.get(key) === r.id;
            const canCommit = () => isCurrent() && !this._paused;
            this._status(r, 'working', 'Working…');
            try {
                const message = await this._execute(r, {isCurrent, canCommit});
                if (!isCurrent()) continue;
                if (message?.deferred) {
                    this._queue.set(key, r);
                    this._status(r, 'queued', `Waiting: ${this._paused || 'desktop ready'}`);
                    break;
                }
                this._status(r, 'done', typeof message === 'string' ? message : 'Completed');
            } catch (e) {
                if (isCurrent()) this._status(r, 'failed', String(e.message).slice(0, 400));
            }
        }
    }
    async idle() {
        while (this._running) await this._running;
    }
    destroy() {
        this._dead = true;
        this._queue.clear();
        this._latest.clear();
    }
}
