import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as Scripting from 'resource:///org/gnome/shell/ui/scripting.js';

const UUID = 'ohno-wallpaper@ohnoibrokeit.dev';

export const METRICS = {};

function check(condition, message, failures) {
    if (!condition)
        failures.push(message);
}

async function extensionInstance() {
    for (let attempt = 0; attempt < 50; attempt++) {
        const instance = Main.extensionManager.lookup(UUID)?.stateObj;
        if (instance)
            return instance;

        await Scripting.sleep(100);
    }

    throw new Error(`${UUID} did not expose an enabled extension instance`);
}

async function verifySingleFlightScan(extension, failures) {
    const directory = `/tmp/ohno-wallpaper-single-flight-${GLib.uuid_string_random()}`;
    const oldListImages = extension._listImages;
    const oldWatchDirectories = extension._watchDirectories;
    const oldActiveRoots = extension._activeImageRoots;
    let scans = 0;

    extension._listImages = async (_path, _depth, visited) => {
        scans++;
        visited.add(directory);
        await Scripting.sleep(100);
        return [`${directory}/one.jpg`];
    };
    extension._watchDirectories = () => [];
    extension._activeImageRoots = () => new Set([directory]);

    try {
        const listings = await Promise.all(Array.from(
            {length: 8},
            () => extension._listImagesCached(directory)
        ));
        check(scans === 1,
            `${listings.length} shared-directory consumers started ${scans} scans`, failures);
        check(listings.every(images => images[0] === `${directory}/one.jpg`),
            'single-flight scan returned inconsistent listings', failures);
    } finally {
        extension._invalidateImageCache(directory);
        extension._imageLoads.delete(directory);
        extension._listImages = oldListImages;
        extension._watchDirectories = oldWatchDirectories;
        extension._activeImageRoots = oldActiveRoots;
    }
}

async function verifyQueuedScanAndRenderOwnership(extension, failures) {
    const directory = `/tmp/ohno-wallpaper-owned-scan-${GLib.uuid_string_random()}`;
    const saved = {
        token: extension._enableToken,
        cancellable: extension._cancellable,
        cache: extension._imageCache,
        roots: extension._imageRootStates,
        loads: extension._imageLoads,
        activeRoots: extension._activeImageRoots,
        list: extension._listImages,
        select: extension._selectWallpaper,
        signature: extension._monitorRenderSignature,
        topology: extension._renderCurrentTopology,
    };
    let scans = 0;
    try {
        extension._cancellable = new Gio.Cancellable();
        extension._activeImageRoots = () => new Set([directory]);
        extension._listImages = async () => {
            scans++;
            return [];
        };
        const queued = extension._listImagesCached(directory);
        extension._cancellable.cancel();
        extension._enableToken = Object.freeze({});
        extension._cancellable = new Gio.Cancellable();
        extension._imageCache = new Map();
        extension._imageRootStates = new Map();
        extension._imageLoads = new (extension._imageLoads.constructor)();
        const outcome = await queued.then(() => 'fulfilled', () => 'rejected');
        check(outcome === 'rejected' && scans === 0,
            'queued scan crossed enable ownership and started filesystem I/O', failures);

        const selection = deferred();
        let current = true;
        extension._selectWallpaper = () => selection.promise;
        extension._monitorRenderSignature = () => 'stable';
        extension._renderCurrentTopology = () => {};
        const oldRender = extension._render(false, false, {
            isCurrent: () => current,
        });
        const successor = {token: extension._enableToken, rotate: true};
        extension._activeRender = successor;
        current = false;
        selection.resolve([]);
        await oldRender;
        check(extension._activeRender === successor,
            'old render cleanup cleared its successor operation', failures);
    } finally {
        extension._cancellable.cancel();
        extension._enableToken = saved.token;
        extension._cancellable = saved.cancellable;
        extension._imageCache = saved.cache;
        extension._imageRootStates = saved.roots;
        extension._imageLoads = saved.loads;
        extension._activeImageRoots = saved.activeRoots;
        extension._listImages = saved.list;
        extension._selectWallpaper = saved.select;
        extension._monitorRenderSignature = saved.signature;
        extension._renderCurrentTopology = saved.topology;
        extension._activeRender = null;
    }
}

function verifyPauseSettlesTransitions(extension, failures) {
    let removed = 0;
    let destroyed = 0;
    const current = {opacity: 0, remove_transition: () => { removed++; }};
    const obsolete = {destroy: () => { destroyed++; }};
    const oldActors = extension._backgroundActors;
    const oldObsolete = extension._obsoleteActors;
    const oldPauseReason = extension._pauseReason;
    const oldCancelScans = extension._cancelImageScans;
    const oldRenderRunner = extension._renderRunner;
    const oldUiActions = extension._uiActions;
    const oldLastPauseReason = extension._lastPauseReason;
    extension._backgroundActors = [current];
    extension._obsoleteActors = new Set([obsolete]);
    extension._pauseReason = () => 'Manual performance pause';
    extension._cancelImageScans = () => {};
    extension._renderRunner = {invalidate() {}};
    extension._uiActions = {setPaused() {}};
    extension._lastPauseReason = '';
    extension._updateUiPause();
    check(removed === 1 && current.opacity === 255 && destroyed === 1 &&
        extension._obsoleteActors.size === 0,
    'performance guard did not settle owned fades and obsolete actors', failures);
    extension._backgroundActors = oldActors;
    extension._obsoleteActors = oldObsolete;
    extension._pauseReason = oldPauseReason;
    extension._cancelImageScans = oldCancelScans;
    extension._renderRunner = oldRenderRunner;
    extension._uiActions = oldUiActions;
    extension._lastPauseReason = oldLastPauseReason;
}

function verifyGlobalWatchBudget(extension, failures) {
    const oldCache = extension._imageCache;
    const oldWatch = extension._watchDirectories;
    let allocated = 0;
    extension._imageCache = new Map([
        ['/active-a', {
            directories: new Set(Array.from({length: 90}, (_, index) =>
                `/active-a/${index}`)),
            monitors: [], watchers: new Map(), rootState: {},
        }],
        ['/active-b', {
            directories: new Set(Array.from({length: 90}, (_, index) =>
                `/active-b/${index}`)),
            monitors: [], watchers: new Map(), rootState: {},
        }],
    ]);
    extension._watchDirectories = (_root, directories, limit) =>
        [...directories].slice(0, limit).map(() => ({
            identity: ++allocated,
            cancel() {},
        }));
    try {
        extension._rebalanceImageWatches();
        const identities = [...extension._imageCache.values()]
            .flatMap(cached => cached.monitors);
        const firstAllocations = allocated;
        extension._rebalanceImageWatches();
        check(identities.length === 128,
            `global watcher assignment retained ${identities.length} instead of 128`, failures);
        check(allocated === firstAllocations &&
            [...extension._imageCache.values()].flatMap(cached => cached.monitors)
                .every((monitor, index) => monitor === identities[index]),
        'unchanged active roots replaced watcher identities', failures);
    } finally {
        extension._imageCache = oldCache;
        extension._watchDirectories = oldWatch;
    }
}

async function verifyShufflePauseEpoch(extension, failures) {
    const oldRender = extension._render;
    const gate = deferred();
    const started = deferred();
    const epoch = extension._pauseEpoch;
    extension._render = async () => {
        started.resolve();
        await gate.promise;
    };
    try {
        const result = extension._executeUiAction(
            {action: 'shuffle'},
            {canCommit: () => true}
        );
        await started.promise;
        extension._pauseEpoch++;
        gate.resolve();
        check((await result)?.deferred === true,
            'Shuffle committed across a pause epoch', failures);
    } finally {
        gate.resolve();
        extension._pauseEpoch = epoch;
        extension._render = oldRender;
    }
}

function deferred() {
    let resolve;
    const promise = new Promise(done => { resolve = done; });
    return {promise, resolve};
}

async function verifyIndependentRootInvalidation(extension, failures) {
    const root = `/tmp/ohno-wallpaper-root-isolation-${GLib.uuid_string_random()}`;
    const a = `${root}/a`, b = `${root}/b`;
    const oldList = extension._listImages, oldWatch = extension._watchDirectories;
    const oldActiveRoots = extension._activeImageRoots;
    const started = deferred(), release = deferred();
    let bScans = 0, pending;
    extension._listImages = async (path, _depth, visited) => {
        visited.add(path);
        if (path === b && ++bScans === 1) {
            started.resolve();
            await release.promise;
        }
        return [`${path}/image.jpg`];
    };
    extension._watchDirectories = () => [];
    extension._activeImageRoots = () => new Set([a, b]);
    try {
        await extension._listImagesCached(a);
        pending = extension._listImagesCached(b);
        await started.promise;
        extension._invalidateImageCache(a);
        release.resolve();
        await pending;
        const again = await extension._listImagesCached(b);
        check(again[0] === `${b}/image.jpg`, 'Unrelated root invalidation lost B images', failures);
        check(bScans === 1,
            `Invalidating root A caused ${bScans} scans of unchanged root B instead of 1`, failures);
    } finally {
        release.resolve();
        await pending?.catch(() => {});
        extension._invalidateImageCache(a);
        extension._invalidateImageCache(b);
        extension._listImages = oldList;
        extension._watchDirectories = oldWatch;
        extension._activeImageRoots = oldActiveRoots;
    }
}

async function verifySameRootLateResultRejected(extension, failures) {
    const root = `/tmp/ohno-wallpaper-root-late-${GLib.uuid_string_random()}`;
    const oldList = extension._listImages;
    const oldWatch = extension._watchDirectories;
    const oldActiveRoots = extension._activeImageRoots;
    const oldDirectory = extension._directoryForMonitor;
    const started = deferred();
    const release = deferred();
    let scans = 0;
    extension._activeImageRoots = () => new Set([root]);
    extension._directoryForMonitor = () => root;
    extension._watchDirectories = () => [];
    extension._listImages = async (path, _depth, visited) => {
        visited.add(path);
        if (++scans === 1) {
            started.resolve();
            await release.promise;
            return [`${path}/removed-old.jpg`];
        }
        return [`${path}/current-new.jpg`];
    };
    let oldSelection;
    try {
        oldSelection = extension._selectWallpaper(0);
        await started.promise;
        extension._invalidateImageCache(root);
        const fresh = await extension._listImagesCached(root);
        release.resolve();
        const oldOutcome = await oldSelection.then(
            () => 'fulfilled', () => 'rejected');
        check(oldOutcome === 'rejected',
            'invalidated same-root scan returned a late stale selection', failures);
        check(fresh[0] === `${root}/current-new.jpg` &&
            extension._imageCache.get(root)?.images[0] === fresh[0],
        'late same-root completion replaced the fresh cache', failures);
        check(extension._lastSelections.get(root) !== `${root}/removed-old.jpg`,
            'late same-root completion mutated selection bookkeeping', failures);
    } finally {
        release.resolve();
        await oldSelection?.catch(() => {});
        extension._invalidateImageCache(root);
        extension._listImages = oldList;
        extension._watchDirectories = oldWatch;
        extension._activeImageRoots = oldActiveRoots;
        extension._directoryForMonitor = oldDirectory;
    }
}

async function verifyFetchLifetimeOwnership(extension, failures) {
    const settings = extension._settings;
    const saved = ['wallhaven-enabled', 'wallhaven-last-fetch', 'download-status', 'activity-log']
        .map(key => [key, settings.get_value(key)]);
    const names = ['_pauseReason', '_wallhavenJobs', '_fetchWallhavenJob', '_pruneDownloadDirectory',
        '_completeWallhavenFetch', '_queueRefresh', '_downloadStatus', '_invalidateImageCache'];
    const original = new Map(names.map(name => [name, extension[name]]));
    const pruneStarted = deferred(), releasePrune = deferred();
    const finishes = [], completions = [];
    let refreshes = 0, statuses = 0, invalidations = 0, pruneCalls = 0;
    extension._pauseReason = () => '';
    extension._wallhavenJobs = () => [{directory: '/tmp/ohno-held-download', query: '', atleast: ''}];
    extension._fetchWallhavenJob = (_job, finish) => finishes.push(finish);
    extension._pruneDownloadDirectory = async () => {
        if (++pruneCalls === 1) {
            pruneStarted.resolve();
            await releasePrune.promise;
        }
    };
    extension._completeWallhavenFetch = function (...args) {
        const result = original.get('_completeWallhavenFetch').apply(this, args);
        completions.push(result);
        return result;
    };
    extension._queueRefresh = () => { refreshes++; };
    extension._downloadStatus = () => { statuses++; };
    extension._invalidateImageCache = () => { invalidations++; };
    try {
        settings.set_boolean('wallhaven-enabled', true);
        if (!finishes.length) extension._fetchWallhaven();
        check(finishes.length === 1, 'Lifetime fixture did not start exactly one original fetch', failures);
        finishes[0]({successful: true, downloaded: true, directory: '/tmp/ohno-held-download'});
        await pruneStarted.promise;

        // Exercise the real lifecycle boundary, not a hand-built imitation of a cycle.
        extension.disable();
        extension.enable();
        if (finishes.length === 1) extension._fetchWallhaven();
        check(finishes.length === 2, 'Re-enable did not permit a new independent fetch', failures);
        extension._settings.set_int64('wallhaven-last-fetch', 123);
        const before = {refreshes, statuses, invalidations};
        releasePrune.resolve();
        await completions[0];

        check(extension._settings.get_int64('wallhaven-last-fetch') === 123,
            'Old fetch completion overwrote the new enable lifetime timestamp', failures);
        check(refreshes === before.refreshes && statuses === before.statuses && invalidations === before.invalidations,
            'Old fetch completion published refresh/status/cache changes into the new lifetime', failures);
        extension._fetchWallhaven();
        check(finishes.length === 2,
            'Old fetch cleanup released the newer fetch lock and allowed an overlapping download', failures);
    } finally {
        releasePrune.resolve();
        await Promise.allSettled(completions);
        // Retire all deliberately held newer jobs before restoring real network dispatch.
        for (const finish of finishes.slice(1)) finish({successful: false});
        await Promise.allSettled(completions);
        for (const [key, value] of saved) extension._settings.set_value(key, value);
        for (const [name, value] of original) extension[name] = value;
        extension._scheduleTimers();
    }
}

async function verifyInactiveRootWatchEviction(extension, failures) {
    const settings = extension._settings;
    const saved = ['default-directory', 'monitor-directories', 'wallhaven-enabled', 'current-wallpapers']
        .map(key => [key, settings.get_value(key)]);
    const root = `/tmp/ohno-wallpaper-root-eviction-${GLib.uuid_string_random()}`;
    const roots = Array.from({length: 4}, (_, index) => `${root}/${index}`);
    const oldWatch = extension._watchDirectories;
    const watched = new Map();
    const png = GLib.base64_decode('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGMInXnmPwAFuwK66/pOFwAAAABJRU5ErkJggg==');
    for (const path of roots) {
        GLib.mkdir_with_parents(path, 0o700);
        GLib.file_set_contents(`${path}/image.png`, png);
    }
    extension._watchDirectories = function (path, ...args) {
        const monitors = oldWatch.call(this, path, ...args);
        if (roots.includes(path))
            watched.set(path, [...(watched.get(path) ?? []), ...monitors]);
        return monitors;
    };
    try {
        settings.set_boolean('wallhaven-enabled', false);
        settings.set_value('monitor-directories', new GLib.Variant('a{ss}', {}));
        for (const [index, path] of roots.entries()) {
            settings.set_string('default-directory', path);
            await extension._listImagesCached(path);
            // Allow the existing 200ms topology/settings refresh to reconcile ownership.
            await Scripting.sleep(300);
            for (const previous of roots.slice(0, index)) {
                const monitors = watched.get(previous) ?? [];
                check(monitors.length > 0 && monitors.every(monitor => monitor.is_cancelled()),
                    `Changing the active source to ${path} retained watchers for ${previous}`, failures);
            }
        }
    } finally {
        extension._watchDirectories = oldWatch;
        for (const [key, value] of saved) settings.set_value(key, value);
        for (const path of roots) {
            extension._invalidateImageCache(path);
            deleteFixture(`${path}/image.png`);
            deleteFixture(path);
        }
        deleteFixture(root);
    }
}

function verifyRotationDeadlinePersistence(extension, failures) {
    const settings = extension._settings;
    const oldRefreshMinutes = settings.get_int('refresh-minutes');
    const oldDeadline = settings.get_int64('next-rotation-at');
    const oldNowSeconds = extension._nowSeconds;
    const oldArmRotationTimer = extension._armRotationTimer;
    const oldQueueRefresh = extension._queueRefresh;
    let nowSeconds = 2_200;
    const delays = [];
    const refreshes = [];

    extension._clearTimer('_rotationTimeoutId');
    extension._nowSeconds = () => nowSeconds;
    extension._armRotationTimer = delaySeconds => delays.push(delaySeconds);
    extension._queueRefresh = (deferFullscreen, rotate) => {
        refreshes.push({deferFullscreen, rotate});
    };

    try {
        settings.set_int('refresh-minutes', 30);
        settings.set_int64('next-rotation-at', 2_800);
        extension._scheduleRotationTimer();

        check(settings.get_int64('next-rotation-at') === 2_800,
            'unlock replaced an unexpired wallpaper rotation deadline', failures);
        check(delays.at(-1) === 600,
            `unlock scheduled rotation after ${delays.at(-1)}s instead of the remaining 600s`, failures);
        check(refreshes.length === 0,
            'unlock rotated before the saved deadline elapsed', failures);

        nowSeconds = 3_000;
        extension._scheduleRotationTimer();
        check(refreshes.some(request => request.deferFullscreen && request.rotate),
            'an elapsed lock-screen deadline did not request a deferred rotation', failures);
        check(settings.get_int64('next-rotation-at') === 4_800,
            'overdue rotation did not persist the following interval deadline', failures);
        check(delays.at(-1) === 1_800,
            'overdue rotation did not arm a complete next interval', failures);
    } finally {
        settings.set_int('refresh-minutes', oldRefreshMinutes);
        settings.set_int64('next-rotation-at', oldDeadline);
        extension._nowSeconds = oldNowSeconds;
        extension._armRotationTimer = oldArmRotationTimer;
        extension._queueRefresh = oldQueueRefresh;
        extension._scheduleTimers();
    }
}

function fakeActor() {
    return {
        opacity: 0,
        destroyed: 0,
        ease(options) {
            this.opacity = options.opacity;
            options.onComplete?.();
        },
        destroy() {
            this.destroyed++;
        },
    };
}

function verifyActorReuseAndIdentity(extension, failures) {
    const oldCreate = extension._createMonitorBackground;
    const oldSave = extension._saveCurrentWallpaper;
    const oldPrimary = extension._applyPrimaryBackground;
    const oldPushHistory = extension._pushHistory;
    const oldActors = extension._backgroundActors;
    const oldObsolete = extension._obsoleteActors;
    const oldPaths = extension._currentPaths;
    const monitor = {x: 0, y: 0, width: 1280, height: 720};
    const created = [];

    extension._backgroundActors = [];
    extension._obsoleteActors = new Set();
    extension._currentPaths = new Map();
    extension._saveCurrentWallpaper = () => {};
    extension._applyPrimaryBackground = () => {};
    extension._pushHistory = () => {};
    extension._createMonitorBackground = (index, geometry, path, _group, key, geometryKey) => {
        const actor = fakeActor();
        actor._ohnoMonitorIndex = index;
        actor._ohnoMonitorKey = key;
        actor._ohnoGeometryKey = geometryKey;
        actor._ohnoPath = path;
        created.push(actor);
        return actor;
    };

    try {
        const key = extension._historyKey(0);
        extension._swapMonitorBackground(0, monitor, '/pictures/a.jpg', {});
        extension._swapMonitorBackground(0, monitor, '/pictures/a.jpg', {});

        check(created.length === 1,
            `same path and geometry allocated ${created.length} background actors`, failures);
        check(extension._currentPaths.has(key) && !extension._currentPaths.has(0),
            'runtime wallpaper state was keyed by monitor index instead of connector identity', failures);

        extension._swapMonitorBackground(
            0,
            {...monitor, width: 1920},
            '/pictures/a.jpg',
            {}
        );
        check(created.length === 2,
            'geometry change incorrectly reused an incompatible background actor', failures);
        check(created[0].destroyed === 1,
            'replaced background actor was not retired', failures);

        const obsolete = fakeActor();
        extension._obsoleteActors.add(obsolete);
        extension._clearBackgroundActors();
        check(created[1].destroyed === 1 && obsolete.destroyed === 1,
            'background cleanup did not destroy current and fading actors', failures);
        check(extension._obsoleteActors.size === 0,
            'background cleanup retained obsolete actor references', failures);
    } finally {
        extension._clearBackgroundActors();
        extension._createMonitorBackground = oldCreate;
        extension._saveCurrentWallpaper = oldSave;
        extension._applyPrimaryBackground = oldPrimary;
        extension._pushHistory = oldPushHistory;
        extension._backgroundActors = oldActors;
        extension._obsoleteActors = oldObsolete;
        extension._currentPaths = oldPaths;
    }
}

function responseMessage(status, contentType, length) {
    return {
        get_status: () => status,
        get_response_headers: () => ({
            get_content_type: () => [contentType, null],
            get_content_length: () => length,
        }),
    };
}

function directoryEntries(directory) {
    const entries = [];
    const enumerator = Gio.File.new_for_path(directory).enumerate_children(
        'standard::name',
        Gio.FileQueryInfoFlags.NONE,
        null
    );
    try {
        let info;
        while ((info = enumerator.next_file(null)) !== null)
            entries.push(info.get_name());
    } finally {
        enumerator.close(null);
    }
    return entries;
}

async function verifyStreamingDownload(extension, failures) {
    const directory = `/tmp/ohno-wallpaper-stream-${GLib.uuid_string_random()}`;
    const oldSession = extension._session;
    const payload = new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);

    extension._session = {
        send_async: async () => Gio.MemoryInputStream.new_from_bytes(new GLib.Bytes(payload)),
    };
    const oldCycle = extension._wallhavenCycle;
    const cycle = {
        token: extension._enableToken,
        settings: extension._settings,
        session: extension._session,
        cancellable: new Gio.Cancellable(),
    };
    extension._wallhavenCycle = cycle;

    try {
        const path = await extension._sendDownloadRequest(
            responseMessage(200, 'image/jpeg', payload.length),
            'https://w.wallhaven.cc/full/ab/wallhaven-ab12cd.jpg?token=test',
            directory,
            cycle
        );
        const [read, contents] = GLib.file_get_contents(path);
        check(read && contents.length === payload.length,
            'streamed Wallhaven download did not reach its atomic target intact', failures);
        check(!directoryEntries(directory).some(name => name.endsWith('.part')),
            'successful Wallhaven download left a partial file behind', failures);

        let rejected = false;
        try {
            await extension._sendDownloadRequest(
                responseMessage(200, 'text/html', payload.length),
                'https://w.wallhaven.cc/error.jpg',
                directory,
                cycle
            );
        } catch (_error) {
            rejected = true;
        }
        check(rejected, 'non-image Wallhaven response was accepted', failures);
        check(!directoryEntries(directory).some(name => name.endsWith('.part')),
            'rejected Wallhaven response left a partial file behind', failures);
    } finally {
        extension._session = oldSession;
        extension._wallhavenCycle = oldCycle;
        try {
            for (const name of directoryEntries(directory))
                Gio.File.new_for_path(`${directory}/${name}`).delete(null);
            Gio.File.new_for_path(directory).delete(null);
        } catch (_error) {
            // A failure before directory creation leaves nothing to clean up.
        }
    }
}

function writeFixture(path) {
    GLib.file_set_contents(path, 'fixture');
}

function deleteFixture(path) {
    try {
        Gio.File.new_for_path(path).delete(null);
    } catch (_error) {
        // The bug under test may already have deleted the file.
    }
}

async function verifyDeletionBoundary(extension, failures) {
    const directory = `/tmp/ohno-wallpaper-deletion-${GLib.uuid_string_random()}`;
    const settings = extension._settings;
    const oldDirectory = settings.get_string('wallhaven-directory');
    const oldMappedDirectories = settings.get_value('wallhaven-directories');
    const oldKeep = settings.get_int('wallhaven-keep');
    const oldBanned = settings.get_strv('banned-images');
    const oldCurrentPaths = extension._currentPaths;
    const oldRotateMonitor = extension._rotateMonitor;
    const curatedOne = `${directory}/family.jpg`;
    const curatedTwo = `${directory}/2024-vacation.jpg`;
    const legacyDownload = `${directory}/1720000000000-wallhaven-legacy.jpg`;
    const managedForBan = `${directory}/ohno-wallpaper-1720000000000-123e4567-e89b-42d3-a456-426614174002-wallhaven-ban.jpg`;
    const managedOne = `${directory}/ohno-wallpaper-1720000000000-123e4567-e89b-42d3-a456-426614174000-wallhaven-one.jpg`;
    const managedTwo = `${directory}/ohno-wallpaper-1720000000001-123e4567-e89b-42d3-a456-426614174001-wallhaven-two.jpg`;

    GLib.mkdir_with_parents(directory, 0o700);
    writeFixture(curatedOne);

    settings.set_string('wallhaven-directory', directory);
    settings.set_value('wallhaven-directories', new GLib.Variant('a{ss}', {}));
    extension._rotateMonitor = async () => {};
    const oldCycle = extension._wallhavenCycle;
    const cycle = {
        token: extension._enableToken,
        settings,
        session: extension._session,
        cancellable: new Gio.Cancellable(),
        keep: 1,
        extensions: settings.get_strv('image-extensions')
            .map(item => item.toLowerCase()),
    };
    extension._wallhavenCycle = cycle;

    try {
        extension._currentPaths = new Map([
            [extension._historyKey(0), curatedOne],
        ]);
        await extension._banCurrentWallpaper(0);
        check(GLib.file_test(curatedOne, GLib.FileTest.EXISTS),
            'ban deleted a curated image merely because it was in a Wallhaven directory', failures);

        writeFixture(managedForBan);
        extension._currentPaths = new Map([
            [extension._historyKey(0), managedForBan],
        ]);
        await extension._banCurrentWallpaper(0);
        check(GLib.file_test(managedForBan, GLib.FileTest.EXISTS),
            'removing a managed wallpaper from rotation deleted its file', failures);
        deleteFixture(managedForBan); // Separate retention-policy fixture below.

        writeFixture(curatedOne);
        writeFixture(curatedTwo);
        writeFixture(legacyDownload);
        writeFixture(managedOne);
        writeFixture(managedTwo);
        settings.set_int('wallhaven-keep', 1);

        await extension._pruneDownloadDirectory(directory, cycle);

        check(GLib.file_test(curatedOne, GLib.FileTest.EXISTS) &&
            GLib.file_test(curatedTwo, GLib.FileTest.EXISTS),
            'pruning deleted curated images from a Wallhaven directory', failures);
        check(GLib.file_test(legacyDownload, GLib.FileTest.EXISTS),
            'pruning deleted a legacy download without strong ownership provenance', failures);

        const remainingManaged = [managedOne, managedTwo]
            .filter(path => GLib.file_test(path, GLib.FileTest.EXISTS));
        check(remainingManaged.length === 1,
            `pruning retained ${remainingManaged.length} managed downloads instead of 1`, failures);
    } finally {
        extension._rotateMonitor = oldRotateMonitor;
        extension._wallhavenCycle = oldCycle;
        extension._currentPaths = oldCurrentPaths;
        settings.set_string('wallhaven-directory', oldDirectory);
        settings.set_value('wallhaven-directories', oldMappedDirectories);
        settings.set_int('wallhaven-keep', oldKeep);
        settings.set_strv('banned-images', oldBanned);
        extension._invalidateImageCache(directory);

        for (const path of [curatedOne, curatedTwo, legacyDownload,
            managedForBan, managedOne, managedTwo])
            deleteFixture(path);
        deleteFixture(directory);
    }
}

async function verifyPreferencesActions(extension, failures) {
    const settings = extension._settings;
    const directory = `/tmp/ohno-wallpaper-ui-${GLib.uuid_string_random()}`;
    GLib.mkdir_with_parents(directory, 0o700);
    const first = `${directory}/first.png`, second = `${directory}/second.png`;
    const png = GLib.base64_decode('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGMInXnmPwAFuwK66/pOFwAAAABJRU5ErkJggg==');
    GLib.file_set_contents(first, png); GLib.file_set_contents(second, png);
    const saved = ['default-directory', 'enabled', 'pause-updates', 'ui-request', 'ui-status', 'current-wallpapers', 'banned-images'].map(key => [key, settings.get_value(key)]);
    const originalListImages = extension._listImages;
    const waitStatus = async (id, state) => {
        for (let i = 0; i < 60; i++) {
            const status = JSON.parse(settings.get_string('ui-status'));
            if (status.id === id && status.state === state) return status;
            await Scripting.sleep(30);
        }
        throw new Error(`Action ${id} did not become ${state}: ${settings.get_string('ui-status')}`);
    };
    const send = value => {
        const id = GLib.uuid_string_random(); settings.set_string('ui-request', JSON.stringify({id, ...value})); return id;
    };
    try {
        settings.set_boolean('enabled', true); settings.set_boolean('pause-updates', false);
        settings.set_string('default-directory', directory);
        await Scripting.sleep(200);
        const monitor = extension._historyKey(0);
        const apply = send({action: 'apply', monitor, path: first}); await waitStatus(apply, 'done');
        check(settings.get_value('current-wallpapers').deep_unpack()[monitor] === first, 'Native Apply did not update the selected display', failures);
        settings.set_boolean('pause-updates', true);
        const queued = send({action: 'apply', monitor, path: second}); await waitStatus(queued, 'queued');
        check(settings.get_value('current-wallpapers').deep_unpack()[monitor] === first, 'Paused native action changed the wallpaper', failures);
        settings.set_boolean('pause-updates', false); await waitStatus(queued, 'done');
        check(settings.get_value('current-wallpapers').deep_unpack()[monitor] === second, 'Queued wallpaper did not apply after resuming', failures);
        const invalid = send({action: 'apply', monitor: 'disconnected-fixture', path: first}); await waitStatus(invalid, 'failed');
        check(settings.get_value('current-wallpapers').deep_unpack()[monitor] === second, 'Disconnected target changed another display', failures);
        const exclude = send({action: 'exclude', monitor}); await waitStatus(exclude, 'done');
        check(Gio.File.new_for_path(second).query_exists(null), 'Native exclusion deleted its image', failures);
        const restore = send({action: 'restore', name: 'second.png'}); await waitStatus(restore, 'done');
        check(!settings.get_strv('banned-images').includes('second.png'), 'Native Restore did not allow the image again', failures);

        const scanStarted = deferred();
        const releaseScan = deferred();
        let scans = 0;
        extension._invalidateImageCache(directory);
        extension._listImages = async (path, _depth, visited, _config, scan) => {
            scans++;
            visited.add(path);
            if (scans === 1) {
                scanStarted.resolve();
                await releaseScan.promise;
                if (scan.cancellable.is_cancelled())
                    throw new Error('cancelled');
            }
            return [first, second];
        };
        const next = send({action: 'next', monitor});
        const beforeNext = extension._currentPaths.get(monitor);
        await scanStarted.promise;
        settings.set_boolean('pause-updates', true);
        settings.set_boolean('pause-updates', false);
        releaseScan.resolve();
        await waitStatus(next, 'done');
        check(scans === 2,
            `Next across pause resumed with ${scans} scans instead of one fresh scan`, failures);
        check(extension._currentPaths.get(monitor) !== beforeNext,
            'Next across pause reported done without committing its fresh selection', failures);
    } finally {
        extension._listImages = originalListImages;
        for (const [key, value] of saved) settings.set_value(key, value);
        deleteFixture(first); deleteFixture(second); deleteFixture(directory);
    }
}

export async function run() {
    const failures = [];
    const extension = await extensionInstance();

    verifyRotationDeadlinePersistence(extension, failures);
    await verifySingleFlightScan(extension, failures);
    await verifyQueuedScanAndRenderOwnership(extension, failures);
    verifyPauseSettlesTransitions(extension, failures);
    verifyGlobalWatchBudget(extension, failures);
    await verifyShufflePauseEpoch(extension, failures);
    verifyActorReuseAndIdentity(extension, failures);
    await verifyStreamingDownload(extension, failures);
    await verifyDeletionBoundary(extension, failures);
    await verifyPreferencesActions(extension, failures);
    await verifyIndependentRootInvalidation(extension, failures);
    await verifySameRootLateResultRejected(extension, failures);
    await verifyFetchLifetimeOwnership(extension, failures);
    await verifyInactiveRootWatchEviction(extension, failures);

    if (failures.length > 0)
        throw new Error(`Oh No Wallpaper regression failures:\n- ${failures.join('\n- ')}`);
}
