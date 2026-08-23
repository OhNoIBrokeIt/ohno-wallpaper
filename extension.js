import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GDesktopEnums from 'gi://GDesktopEnums';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import Soup from 'gi://Soup?version=3.0';

import {Extension as ExtensionBase} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {LatestWinsRunner, SingleFlightMap} from './asyncCoordinator.js';
import {
    isImageContentType,
    isSuccessfulHttpStatus,
    safeDownloadBasename,
    shuffledCopy,
    stableDownloadedNames,
} from './wallhavenUtils.js';

// Directory scans and prunes run async so a large or slow (network) tree can
// never stall the compositor's main loop.
Gio._promisify(Gio.File.prototype, 'enumerate_children_async');
Gio._promisify(Gio.File.prototype, 'delete_async');
Gio._promisify(Gio.FileEnumerator.prototype, 'next_files_async');
Gio._promisify(Gio.FileEnumerator.prototype, 'close_async');
Gio._promisify(Gio.File.prototype, 'replace_async');
Gio._promisify(Gio.File.prototype, 'move_async');
Gio._promisify(Gio.OutputStream.prototype, 'splice_async');
Gio._promisify(Gio.InputStream.prototype, 'close_async');
Gio._promisify(Gio.OutputStream.prototype, 'close_async');
Gio._promisify(Soup.Session.prototype, 'send_async');

const BACKGROUND_SCHEMA = 'org.gnome.desktop.background';
const WALLHAVEN_SEARCH_URL = 'https://wallhaven.cc/api/v1/search';
const MAX_SCAN_DEPTH = 6;
// Upper bound on directories watched for image-cache invalidation, so a deep
// recursive tree cannot exhaust the kernel's inotify watch limit.
const MAX_WATCHED_DIRS = 128;
// How long to coalesce refresh requests before rendering. Multiple settings
// changes (or rapid signals) within this window collapse into a single render.
const REFRESH_DEBOUNCE_MS = 200;
// Crossfade duration when swapping a monitor's wallpaper (the shell's own
// background swap uses 1000ms; this is a touch snappier).
const CROSSFADE_MS = 700;
// Style used for each monitor's background actor and for the session wallpaper.
const BACKGROUND_STYLE = GDesktopEnums.BackgroundStyle.ZOOM;
// Settings keys whose changes never require re-rendering every monitor:
// Wallhaven download parameters, bookkeeping the extension writes itself
// (last-fetch, history, current wallpapers), the ban list (the ban action
// swaps the affected monitor directly), and keybinding accelerators.
const NO_RENDER_KEYS = new Set([
    'wallhaven-query',
    'wallhaven-queries',
    'wallhaven-atleast',
    'wallhaven-atleasts',
    'wallhaven-categories',
    'wallhaven-purity',
    'wallhaven-sorting',
    'wallhaven-api-key',
    'wallhaven-keep',
    'wallhaven-last-fetch',
    'wallpaper-history',
    'current-wallpapers',
    'banned-images',
    'wallpaper-next',
    'wallpaper-previous',
    'wallpaper-ban',
]);
// How many replaced wallpapers "previous" can walk back through, per monitor.
const HISTORY_DEPTH = 8;
const WALLPAPER_KEYBINDINGS = ['wallpaper-next', 'wallpaper-previous', 'wallpaper-ban'];
const DISPLAY_CONFIG_XML = `<node>
    <interface name="org.gnome.Mutter.DisplayConfig">
        <method name="GetCurrentState">
            <arg name="serial" direction="out" type="u" />
            <arg name="monitors" direction="out" type="a((ssss)a(siiddada{sv})a{sv})" />
            <arg name="logical_monitors" direction="out" type="a(iiduba(ssss)a{sv})" />
            <arg name="properties" direction="out" type="a{sv}" />
        </method>
        <signal name="MonitorsChanged" />
    </interface>
</node>`;
const DisplayConfigProxy = Gio.DBusProxy.makeProxyWrapper(DISPLAY_CONFIG_XML);

export default class OhNoWallpaperExtension extends ExtensionBase {
    enable() {
        this._settings = this.getSettings();
        this._backgroundSettings = new Gio.Settings({schema_id: BACKGROUND_SCHEMA});
        this._session = new Soup.Session();
        this._cancellable = new Gio.Cancellable();
        this._signals = [];
        this._timeoutIds = [];
        this._refreshQueued = false;
        this._refreshTimeoutId = 0;
        this._monitorConnectors = new Map();
        this._monitorScales = new Map();
        this._imageCache = new Map();
        this._imageCacheGeneration = 0;
        this._imageLoads = new SingleFlightMap();
        this._lastSelections = new Map();
        this._currentPaths = new Map();
        this._backgroundActors = [];
        this._obsoleteActors = new Set();
        this._refreshDeferFullscreen = false;
        this._fullscreenDeferredRefresh = false;
        this._monitorStateKey = null;
        this._displayConfigProxy = null;
        this._displayConfigSignalId = 0;
        this._wallhavenDownloadInProgress = false;
        this._downloadNameLoads = new SingleFlightMap();
        this._wallhavenReservations = new Map();
        this._refreshRotate = false;
        this._fullscreenDeferredRotate = false;
        this._rotationRunners = new Map();
        this._renderRunner = new LatestWinsRunner(
            ({deferFullscreen, rotate}, context) =>
                this._render(deferFullscreen, rotate, context),
            {
                merge: (previous, next) => ({
                    // Render immediately if any cause is unsafe to defer, and
                    // rotate if any coalesced request asked for a new image.
                    deferFullscreen: previous.deferFullscreen && next.deferFullscreen,
                    rotate: previous.rotate || next.rotate,
                }),
                onError: error => {
                    if (this._settings)
                        logError(error, 'Oh No Wallpaper render failed');
                },
            }
        );

        // The proxy must be initialized asynchronously: DisplayConfig is served
        // by this very gnome-shell process, so a synchronous init can never be
        // answered while the main thread waits on it — the shell freezes until
        // the 25s D-Bus timeout, at login and at every unlock.
        const cancellable = this._cancellable;
        new DisplayConfigProxy(
            Gio.DBus.session,
            'org.gnome.Mutter.DisplayConfig',
            '/org/gnome/Mutter/DisplayConfig',
            (proxy, error) => {
                if (!this._settings || cancellable.is_cancelled())
                    return; // disabled before the proxy came up

                if (error) {
                    // No connector names then; render with index-keyed settings.
                    logError(error, 'Oh No Wallpaper failed to reach DisplayConfig');
                    this._queueRefresh();
                    return;
                }

                this._displayConfigProxy = proxy;
                this._displayConfigSignalId = proxy.connectSignal('MonitorsChanged', () => {
                    this._updateMonitorConnectors();
                });
                this._updateMonitorConnectors();
            },
            cancellable
        );
        this._connect(Main.layoutManager, 'monitors-changed', () => {
            this._updateMonitorConnectors();
        });
        this._connect(global.display, 'in-fullscreen-changed', () => {
            this._refreshAfterFullscreen();
        });
        this._connect(this._settings, 'changed', (_settings, key) => {
            if (!this._settings)
                return;

            if (key === 'wallhaven-fetch-token') {
                this._fetchWallhaven(false);
                return;
            }

            if (key === 'wallhaven-enabled') {
                // Turning Wallhaven on should produce an image now, not
                // after the download timer first fires (default: two hours).
                if (this._settings.get_boolean('wallhaven-enabled'))
                    this._fetchWallhaven(false);
                this._queueRefresh();
                return;
            }

            if (key === 'refresh-minutes' || key === 'wallhaven-refresh-minutes') {
                this._scheduleTimers();
                return;
            }

            if (NO_RENDER_KEYS.has(key))
                return;

            // These change what a scan returns, so drop the cached listings.
            if (key === 'recursive' || key === 'image-extensions')
                this._clearImageCache();

            this._queueRefresh();
        });

        this._addKeybindings();
        this._scheduleTimers();
        // The first render is queued by the DisplayConfig callback above, so
        // it runs with connector names already known.
        this._fetchWallhavenIfDue();
    }

    disable() {
        this._cancellable?.cancel();
        this._renderRunner?.cancel();
        this._cancelRotationRunners();

        for (const name of WALLPAPER_KEYBINDINGS)
            Main.wm.removeKeybinding(name);

        for (const id of this._timeoutIds)
            GLib.source_remove(id);

        if (this._refreshTimeoutId) {
            GLib.source_remove(this._refreshTimeoutId);
            this._refreshTimeoutId = 0;
        }
        this._refreshQueued = false;
        this._refreshRotate = false;

        for (const [object, id] of this._signals)
            object.disconnect(id);

        this._timeoutIds = [];
        this._signals = [];
        this._clearBackgroundActors();
        this._backgroundActors = null;
        this._obsoleteActors = null;
        this._clearImageCache();
        this._imageCache = null;
        this._imageLoads?.clear();
        this._imageLoads = null;
        this._downloadNameLoads?.clear();
        this._downloadNameLoads = null;
        this._wallhavenReservations?.clear();
        this._wallhavenReservations = null;
        this._lastSelections = null;
        this._currentPaths = null;
        this._settings = null;
        this._backgroundSettings = null;
        this._session = null;
        this._cancellable = null;
        if (this._displayConfigProxy && this._displayConfigSignalId)
            this._displayConfigProxy.disconnectSignal(this._displayConfigSignalId);
        this._displayConfigProxy = null;
        this._displayConfigSignalId = 0;
        this._monitorConnectors = null;
        this._monitorScales = null;
        this._monitorStateKey = null;
        this._refreshDeferFullscreen = false;
        this._fullscreenDeferredRefresh = false;
        this._fullscreenDeferredRotate = false;
        this._renderRunner = null;
        this._rotationRunners = null;
    }

    _connect(object, signal, callback) {
        this._signals.push([object, object.connect(signal, callback)]);
    }

    _scheduleTimers() {
        for (const id of this._timeoutIds)
            GLib.source_remove(id);

        this._timeoutIds = [];

        const refreshMinutes = this._settings.get_int('refresh-minutes');
        if (refreshMinutes > 0) {
            this._timeoutIds.push(GLib.timeout_add_seconds(
                GLib.PRIORITY_DEFAULT,
                refreshMinutes * 60,
                () => {
                    if (!this._settings)
                        return GLib.SOURCE_REMOVE;

                    this._queueRefresh(true, true);
                    return GLib.SOURCE_CONTINUE;
                }
            ));
        }

        const wallhavenMinutes = this._settings.get_int('wallhaven-refresh-minutes');
        if (wallhavenMinutes > 0) {
            this._timeoutIds.push(GLib.timeout_add_seconds(
                GLib.PRIORITY_DEFAULT,
                wallhavenMinutes * 60,
                () => {
                    if (!this._settings)
                        return GLib.SOURCE_REMOVE;

                    this._fetchWallhaven(true);
                    return GLib.SOURCE_CONTINUE;
                }
            ));
        }
    }

    _addKeybindings() {
        const handlers = {
            'wallpaper-next': () => this._rotateMonitor(this._pointerMonitor())
                .catch(error => logError(error, 'Oh No Wallpaper: next failed')),
            'wallpaper-previous': () => this._rotateMonitor(this._pointerMonitor(), true)
                .catch(error => logError(error, 'Oh No Wallpaper: previous failed')),
            'wallpaper-ban': () => this._banCurrentWallpaper(this._pointerMonitor())
                .catch(error => logError(error, 'Oh No Wallpaper: ban failed')),
        };

        for (const name of WALLPAPER_KEYBINDINGS) {
            const action = Main.wm.addKeybinding(
                name,
                this._settings,
                Meta.KeyBindingFlags.IGNORE_AUTOREPEAT,
                Shell.ActionMode.NORMAL,
                handlers[name]
            );

            if (action === Meta.KeyBindingAction.NONE)
                console.warn(`Oh No Wallpaper: keybinding '${name}' was not added (accelerator already in use?)`);
        }
    }

    _pointerMonitor() {
        return global.display.get_current_monitor();
    }

    _cancelRotationRunners() {
        if (!this._rotationRunners)
            return;

        for (const runner of this._rotationRunners.values())
            runner.cancel();
        this._rotationRunners.clear();
    }

    // Swap a single monitor: forward picks a fresh random image, backward
    // walks that monitor's history of replaced wallpapers.
    _rotateMonitor(monitorIndex, backward = false) {
        const monitorKey = this._historyKey(monitorIndex);
        let runner = this._rotationRunners?.get(monitorKey);
        if (!runner) {
            runner = new LatestWinsRunner(
                (request, context) => this._performRotateMonitor(request, context),
                {
                    onError: error => {
                        if (this._settings)
                            logError(error, `Oh No Wallpaper failed to rotate ${monitorKey}`);
                    },
                }
            );
            this._rotationRunners?.set(monitorKey, runner);
        }

        // A direct monitor action is newer than an in-flight full render.
        // The full scan may finish, but cannot overwrite this selection.
        this._renderRunner?.invalidate();
        return runner?.request({monitorIndex, monitorKey, backward}) ?? Promise.resolve();
    }

    async _performRotateMonitor({monitorIndex, monitorKey, backward}, context) {
        if (!context.isCurrent() || !this._settings?.get_boolean('enabled'))
            return;

        const monitors = Main.layoutManager.monitors;
        if (!monitors?.[monitorIndex] || this._historyKey(monitorIndex) !== monitorKey)
            return;

        let path = null;

        if (backward) {
            const banned = this._settings.get_strv('banned-images');
            do
                path = this._popHistory(monitorIndex);
            while (path && (!GLib.file_test(path, GLib.FileTest.EXISTS) ||
                this._isBannedName(GLib.path_get_basename(path), banned)));
        } else {
            path = await this._selectWallpaper(monitorIndex);
        }

        if (!path || !this._settings || !context.isCurrent() ||
            this._historyKey(monitorIndex) !== monitorKey)
            return;

        const group = Main.layoutManager._backgroundGroup;
        if (!group)
            return;

        if (backward) {
            // Walking back must not push the abandoned image onto history
            // again, or previous would bounce between two images instead of
            // walking deeper.
            this._currentPaths?.delete(monitorKey);

            const directory = this._directoryForMonitor(monitorIndex);
            if (directory)
                this._lastSelections?.set(directory, path);
        }

        if (this._swapMonitorBackground(monitorIndex, monitors[monitorIndex], path, group)) {
            // Reconcile every monitor after the direct update. This also makes
            // the manual selection the final writer if an older debounced full
            // render began while this monitor was still selecting its image;
            // same-path reuse makes the reconciliation cheap.
            this._queueRefresh(false, false);
        }
    }

    // Ban the wallpaper currently shown on a monitor: never pick it again,
    // delete it if it is a Wallhaven download (never curated local files),
    // then advance that monitor to a fresh image.
    async _banCurrentWallpaper(monitorIndex) {
        if (!this._settings)
            return;

        const path = this._currentPaths?.get(this._historyKey(monitorIndex));
        if (!path) {
            console.log(`Oh No Wallpaper: nothing recorded on monitor ${monitorIndex} to ban`);
            return;
        }

        const basename = GLib.path_get_basename(path);
        const banned = new Set(this._settings.get_strv('banned-images'));
        banned.add(basename);

        // Wallhaven downloads are saved with a timestamp prefix, so also ban
        // the stable suffix or the same image would come back on the next
        // download.
        const suffix = basename.replace(/^\d+-/, '');
        if (suffix !== basename)
            banned.add(suffix);

        this._settings.set_strv('banned-images', [...banned]);
        console.log(`Oh No Wallpaper: banned ${basename}`);

        if (this._isWallhavenDownload(path)) {
            try {
                await Gio.File.new_for_path(path).delete_async(GLib.PRIORITY_DEFAULT, this._cancellable);
            } catch (error) {
                if (this._settings && !this._cancellable?.is_cancelled())
                    logError(error, `Oh No Wallpaper failed to delete banned ${path}`);
            }
        }

        if (this._settings)
            await this._rotateMonitor(monitorIndex);
    }

    _isWallhavenDownload(path) {
        const directories = [this._settings.get_string('wallhaven-directory')];
        const mapped = this._settings.get_value('wallhaven-directories').deep_unpack();
        directories.push(...Object.values(mapped));

        return directories
            .filter(Boolean)
            .map(directory => this._expandPath(directory))
            .some(directory => path.startsWith(`${directory}/`));
    }

    _isBannedName(name, banned) {
        if (banned.includes(name))
            return true;

        return banned.some(entry => name.endsWith(`-${entry}`));
    }

    _historyKey(monitorIndex) {
        return this._monitorConnector(monitorIndex) ?? String(monitorIndex);
    }

    _pushHistory(monitorIndex, path) {
        if (!this._settings)
            return;

        const history = this._settings.get_value('wallpaper-history').recursiveUnpack();
        const key = this._historyKey(monitorIndex);
        const entries = (history[key] ?? []).filter(entry => entry !== path);

        entries.push(path);
        history[key] = entries.slice(-HISTORY_DEPTH);
        this._settings.set_value('wallpaper-history', new GLib.Variant('a{sas}', history));
    }

    _savedWallpaper(monitorIndex) {
        const current = this._settings.get_value('current-wallpapers').deep_unpack();
        return current[this._historyKey(monitorIndex)] ?? null;
    }

    _saveCurrentWallpaper(monitorIndex, path) {
        if (!this._settings)
            return;

        const current = this._settings.get_value('current-wallpapers').deep_unpack();
        const key = this._historyKey(monitorIndex);
        if (current[key] === path)
            return;

        current[key] = path;
        this._settings.set_value('current-wallpapers', new GLib.Variant('a{ss}', current));
    }

    _popHistory(monitorIndex) {
        if (!this._settings)
            return null;

        const history = this._settings.get_value('wallpaper-history').recursiveUnpack();
        const key = this._historyKey(monitorIndex);
        const entries = history[key] ?? [];
        const path = entries.pop() ?? null;

        history[key] = entries;
        this._settings.set_value('wallpaper-history', new GLib.Variant('a{sas}', history));
        return path;
    }

    _queueRefresh(deferFullscreen = false, rotate = false) {
        // A newer request makes any scan already in flight stale immediately;
        // it may finish for cache reuse, but it cannot commit actors.
        this._renderRunner?.invalidate();
        for (const runner of this._rotationRunners?.values() ?? [])
            runner.invalidate();

        if (this._refreshQueued) {
            this._refreshDeferFullscreen = this._refreshDeferFullscreen && deferFullscreen;
            this._refreshRotate = this._refreshRotate || rotate;
            return;
        }

        this._refreshQueued = true;
        this._refreshDeferFullscreen = deferFullscreen;
        this._refreshRotate = rotate;
        this._refreshTimeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, REFRESH_DEBOUNCE_MS, () => {
            this._refreshTimeoutId = 0;
            this._refreshQueued = false;
            if (!this._settings)
                return GLib.SOURCE_REMOVE;

            const shouldDeferFullscreen = this._refreshDeferFullscreen;
            const shouldRotate = this._refreshRotate;
            this._refreshDeferFullscreen = false;
            this._refreshRotate = false;
            this._renderRunner?.request({
                deferFullscreen: shouldDeferFullscreen,
                rotate: shouldRotate,
            });
            return GLib.SOURCE_REMOVE;
        });
    }

    async _render(deferFullscreen = false, rotate = false, context = null) {
        const isCurrent = () => context?.isCurrent?.() ?? true;
        if (!isCurrent())
            return;

        if (!this._settings || !this._settings.get_boolean('enabled')) {
            this._clearBackgroundActors();
            return;
        }

        const monitors = Main.layoutManager.monitors;
        if (!monitors?.length)
            return;
        const monitorSignature = this._monitorRenderSignature(monitors);

        if (deferFullscreen && this._hasFullscreenMonitor(monitors.length)) {
            this._fullscreenDeferredRefresh = true;
            this._fullscreenDeferredRotate = this._fullscreenDeferredRotate || rotate;
            return;
        }

        let paths;
        try {
            paths = await Promise.all(monitors.map((_monitor, index) => this._selectWallpaper(index, !rotate)));
        } catch (error) {
            if (this._settings && !this._cancellable?.is_cancelled())
                logError(error, 'Oh No Wallpaper failed to pick wallpapers');
            return;
        }

        // The scans above yielded to the main loop; re-check the world before
        // touching actors. A monitor change mid-scan gets a fresh refresh
        // instead of stale paths. Reading _backgroundActors only after the
        // awaits keeps overlapping renders from retiring the same set twice.
        if (!this._settings || !isCurrent())
            return;

        if (this._monitorRenderSignature(Main.layoutManager.monitors) !== monitorSignature) {
            this._queueRefresh(false, rotate);
            return;
        }

        const group = Main.layoutManager._backgroundGroup;
        if (!group) {
            logError(new Error('background group unavailable'), 'Oh No Wallpaper cannot render');
            return;
        }

        // Monitors can disappear or reorder between renders. Retire by stable
        // connector identity, not index, so an actor cannot migrate to a
        // different physical display accidentally.
        const liveMonitorKeys = new Set(monitors.map((_monitor, index) => this._historyKey(index)));
        for (const actor of (this._backgroundActors ?? [])
            .filter(item => !liveMonitorKeys.has(item._ohnoMonitorKey))) {
            this._backgroundActors.splice(this._backgroundActors.indexOf(actor), 1);
            actor.destroy();
        }

        let applied = 0;
        for (let index = 0; index < monitors.length; index++) {
            const path = paths[index];
            if (!path) {
                console.log(`Oh No Wallpaper: no source image for monitor ${index}; leaving it on the previous background`);
                continue;
            }

            if (this._swapMonitorBackground(index, monitors[index], path, group))
                applied++;
        }

        if (applied === 0)
            console.log('Oh No Wallpaper: no source images found for any monitor; backgrounds left unchanged (check directory settings)');
    }

    _monitorRenderSignature(monitors = []) {
        return JSON.stringify(monitors.map((monitor, index) => ({
            key: this._historyKey(index),
            x: monitor.x,
            y: monitor.y,
            width: monitor.width,
            height: monitor.height,
            scale: this._monitorScales?.get(index) ?? monitor.geometry_scale ?? 1,
        })));
    }

    // Crossfade one monitor to `path`, retiring only that monitor's previous
    // actor(s) once the fade completes (tracked in _obsoleteActors so disable
    // can clean up an in-flight fade). Also records the replaced image in
    // history and keeps the session wallpaper (overview, lock screen) pointed
    // at the primary monitor's image.
    _swapMonitorBackground(index, monitor, path, group) {
        const monitorKey = this._historyKey(index);
        const scale = this._monitorScales?.get(index) ?? monitor.geometry_scale ?? 1;
        const geometryKey = `${monitor.x},${monitor.y},${monitor.width},${monitor.height},${scale}`;
        const existing = (this._backgroundActors ?? []).find(actor =>
            actor._ohnoMonitorKey === monitorKey &&
            actor._ohnoMonitorIndex === index &&
            actor._ohnoGeometryKey === geometryKey &&
            actor._ohnoPath === path);

        // Settings and monitor signals often request a render without changing
        // the selected image or geometry. Reuse the live actor so those events
        // do not allocate a Meta.Background or start a pointless crossfade.
        if (existing) {
            this._currentPaths?.set(monitorKey, path);
            this._saveCurrentWallpaper(index, path);
            if (index === Main.layoutManager.primaryIndex)
                this._applyPrimaryBackground(path);
            return true;
        }

        let actor;
        try {
            actor = this._createMonitorBackground(
                index,
                monitor,
                path,
                group,
                monitorKey,
                geometryKey
            );
        } catch (error) {
            logError(error, `Oh No Wallpaper failed to render monitor ${index}`);
            return false;
        }

        const previousActors = (this._backgroundActors ?? [])
            .filter(item => item._ohnoMonitorKey === monitorKey);
        this._backgroundActors = (this._backgroundActors ?? [])
            .filter(item => item._ohnoMonitorKey !== monitorKey);
        this._backgroundActors.push(actor);

        for (const previous of previousActors)
            this._obsoleteActors.add(previous);

        const retire = () => {
            for (const previous of previousActors) {
                if (this._obsoleteActors?.delete(previous))
                    previous.destroy();
            }
        };

        if (typeof actor.ease !== 'function') {
            actor.opacity = 255;
            retire();
        } else {
            actor.ease({
                opacity: 255,
                duration: CROSSFADE_MS,
                mode: Clutter.AnimationMode.EASE_OUT_QUAD,
                onComplete: retire,
            });
        }

        const replaced = this._currentPaths?.get(monitorKey);
        if (replaced && replaced !== path)
            this._pushHistory(index, replaced);
        this._currentPaths?.set(monitorKey, path);
        this._saveCurrentWallpaper(index, path);

        if (index === Main.layoutManager.primaryIndex)
            this._applyPrimaryBackground(path);

        return true;
    }

    _createMonitorBackground(index, monitor, path, group, monitorKey, geometryKey) {
        const background = new Meta.Background({meta_display: global.display});
        background.set_file(Gio.File.new_for_path(path), BACKGROUND_STYLE);

        const actor = new Meta.BackgroundActor({
            meta_display: global.display,
            monitor: index,
            request_mode: Clutter.RequestMode.CONTENT_SIZE,
        });
        actor.content.set({background});
        actor.opacity = 0; // faded in by _swapMonitorBackground's crossfade
        actor._ohnoMonitorIndex = index;
        actor._ohnoMonitorKey = monitorKey;
        actor._ohnoGeometryKey = geometryKey;
        actor._ohnoPath = path;

        group.add_child(actor);
        actor.set_position(monitor.x, monitor.y);
        group.set_child_above_sibling(actor, null);

        return actor;
    }

    _clearBackgroundActors() {
        for (const actor of this._backgroundActors ?? [])
            actor.destroy();

        if (this._backgroundActors)
            this._backgroundActors = [];

        for (const actor of this._obsoleteActors ?? [])
            actor.destroy();
        this._obsoleteActors?.clear();
    }

    _applyPrimaryBackground(path) {
        if (!this._backgroundSettings)
            return;

        // Skip identical writes: every write lands in dconf and pokes the
        // shell's own background machinery. (Watchers like gsettings monitor
        // only fire on real changes either way.)
        const uri = Gio.File.new_for_path(path).get_uri();
        if (this._backgroundSettings.get_string('picture-options') !== 'zoom')
            this._backgroundSettings.set_string('picture-options', 'zoom');

        if (this._backgroundSettings.get_string('picture-uri') !== uri)
            this._backgroundSettings.set_string('picture-uri', uri);

        if (this._backgroundSettings.settings_schema.has_key('picture-uri-dark') &&
            this._backgroundSettings.get_string('picture-uri-dark') !== uri)
            this._backgroundSettings.set_string('picture-uri-dark', uri);
    }

    _refreshAfterFullscreen() {
        if (!this._fullscreenDeferredRefresh)
            return;

        const monitors = Main.layoutManager.monitors;
        if (!monitors?.length || this._hasFullscreenMonitor(monitors.length))
            return;

        this._fullscreenDeferredRefresh = false;
        const rotate = this._fullscreenDeferredRotate;
        this._fullscreenDeferredRotate = false;
        this._queueRefresh(false, rotate);
    }

    _hasFullscreenMonitor(monitorCount) {
        try {
            for (let index = 0; index < monitorCount; index++) {
                if (global.display.get_monitor_in_fullscreen(index))
                    return true;
            }
        } catch (error) {
            logError(error, 'Oh No Wallpaper failed to read fullscreen state');
        }

        return false;
    }

    async _selectWallpaper(monitorIndex, restoreCurrent = false) {
        const directory = this._directoryForMonitor(monitorIndex);
        if (!directory)
            return null;

        const images = await this._listImagesCached(directory);
        if (images.length === 0) {
            console.log(`Oh No Wallpaper: directory for monitor ${monitorIndex} contains no matching images: ${directory}`);
            return null;
        }

        // Never pick banned images; if literally everything in the directory
        // is banned, ignore the ban list rather than render nothing.
        const banned = this._settings.get_strv('banned-images');

        // Re-applying the recorded wallpaper (login/unlock re-enable, monitor
        // or settings changes) keeps the desktop stable — and, because the
        // session picture-uri then never changes, spares every downstream
        // wallpaper watcher a spurious retheme. A fresh image is only picked
        // when rotation is requested or the recorded one is gone or banned.
        if (restoreCurrent) {
            const saved = this._savedWallpaper(monitorIndex);
            if (saved && images.includes(saved) &&
                !this._isBannedName(GLib.path_get_basename(saved), banned)) {
                this._lastSelections?.set(directory, saved);
                return saved;
            }
        }
        let candidates = banned.length > 0
            ? images.filter(image => !this._isBannedName(GLib.path_get_basename(image), banned))
            : images;
        if (candidates.length === 0)
            candidates = images;

        // Avoid handing out the image already showing — or just picked for a
        // sibling monitor sharing this directory — when alternatives exist.
        const last = this._lastSelections?.get(directory);
        if (candidates.length > 1)
            candidates = candidates.filter(image => image !== last);

        const pick = candidates[Math.floor(Math.random() * candidates.length)];

        this._lastSelections?.set(directory, pick);
        return pick;
    }

    _directoryForMonitor(monitorIndex) {
        const directory = this._mappedSettingForMonitor('monitor-directories', monitorIndex);
        if (directory)
            return this._expandPath(directory);

        const wallhavenDirectory = this._mappedSettingForMonitor('wallhaven-directories', monitorIndex);
        if (this._settings.get_boolean('wallhaven-enabled') && wallhavenDirectory)
            return this._expandPath(wallhavenDirectory);

        const defaultDirectory = this._settings.get_string('default-directory');
        if (defaultDirectory)
            return this._expandPath(defaultDirectory);

        const defaultWallhavenDirectory = this._settings.get_string('wallhaven-directory');
        if (this._settings.get_boolean('wallhaven-enabled') && defaultWallhavenDirectory)
            return this._expandPath(defaultWallhavenDirectory);

        return null;
    }

    _mappedSettingForMonitor(mapKey, monitorIndex) {
        const values = this._settings.get_value(mapKey).deep_unpack();

        for (const key of this._monitorKeys(monitorIndex, values)) {
            if (values[key])
                return values[key];
        }

        return null;
    }

    _monitorKeys(monitorIndex, values = null) {
        const keys = [];
        const connector = this._monitorConnector(monitorIndex, values);

        if (connector)
            keys.push(connector);

        keys.push(String(monitorIndex));

        return [...new Set(keys)];
    }

    _monitorConnector(monitorIndex, values = null) {
        const mappedConnector = this._monitorConnectors?.get(monitorIndex);
        if (mappedConnector)
            return mappedConnector;

        const configuredConnector = this._configuredConnectorForMonitor(monitorIndex, values);
        if (configuredConnector)
            return configuredConnector;

        try {
            if (global.display.get_monitor_connector)
                return global.display.get_monitor_connector(monitorIndex);
        } catch (error) {
            logError(error, 'Oh No Wallpaper failed to read monitor connector');
        }

        return null;
    }

    _updateMonitorConnectors(refreshAfterUpdate = true) {
        this._displayConfigProxy?.GetCurrentStateRemote((resources, error) => {
            if (!this._settings)
                return;

            if (error) {
                logError(error, 'Oh No Wallpaper failed to read monitor state');
                if (refreshAfterUpdate && this._monitorStateChanged())
                    this._queueRefresh();
                return;
            }

            const [, , logicalMonitors] = resources;
            const connectors = new Map();
            const scales = new Map();

            for (const logicalMonitor of logicalMonitors) {
                const [x, y, scale, , , monitorsSpecs] = logicalMonitor;

                const monitorIndex = Main.layoutManager.monitors.findIndex(monitor =>
                    monitor.x === x && monitor.y === y);

                if (monitorIndex < 0)
                    continue;

                if (scale > 0)
                    scales.set(monitorIndex, scale);

                const connector = monitorsSpecs?.[0]?.[0];
                if (connector)
                    connectors.set(monitorIndex, connector);
            }

            this._monitorConnectors = connectors;
            this._monitorScales = scales;
            if (refreshAfterUpdate && this._monitorStateChanged())
                this._queueRefresh();
        });
    }

    _monitorStateChanged() {
        const key = JSON.stringify((Main.layoutManager.monitors ?? []).map((monitor, index) => ({
            index,
            x: monitor.x,
            y: monitor.y,
            width: monitor.width,
            height: monitor.height,
            connector: this._monitorConnectors?.get(index) ?? null,
            scale: this._monitorScales?.get(index) ?? monitor?.geometry_scale ?? 1,
        })));

        if (key === this._monitorStateKey)
            return false;

        this._monitorStateKey = key;
        this._syncCurrentPathsToMonitorIdentity();
        this._cancelRotationRunners();
        return true;
    }

    _syncCurrentPathsToMonitorIdentity() {
        if (!this._settings || !this._currentPaths)
            return;

        const saved = this._settings.get_value('current-wallpapers').deep_unpack();
        const remapped = new Map();
        const monitors = Main.layoutManager.monitors ?? [];
        for (let index = 0; index < monitors.length; index++) {
            const key = this._historyKey(index);
            const path = this._currentPaths.get(key) ?? saved[key];
            if (path)
                remapped.set(key, path);
        }

        this._currentPaths = remapped;
    }

    _configuredConnectorForMonitor(monitorIndex, values) {
        if (!values)
            return null;

        let monitorManager = null;
        try {
            monitorManager = global.backend.get_monitor_manager?.() ?? Meta.MonitorManager.get?.();
        } catch (error) {
            logError(error, 'Oh No Wallpaper failed to read monitor manager');
            return null;
        }

        if (!monitorManager?.get_monitor_for_connector)
            return null;

        for (const key of Object.keys(values)) {
            if (/^\d+$/.test(key))
                continue;

            try {
                if (monitorManager.get_monitor_for_connector(key) === monitorIndex)
                    return key;
            } catch (error) {
                logError(error, `Oh No Wallpaper failed to resolve monitor connector ${key}`);
            }
        }

        return null;
    }

    _scanConfig() {
        return {
            recursive: this._settings.get_boolean('recursive'),
            extensions: this._settings.get_strv('image-extensions')
                .map(item => item.toLowerCase()),
        };
    }

    async _listImages(directory, depth, visited = null, scanConfig = null) {
        const path = this._expandPath(directory);
        const file = Gio.File.new_for_path(path);
        const config = scanConfig ?? this._scanConfig();
        const images = [];

        let enumerator;
        try {
            enumerator = await file.enumerate_children_async(
                'standard::name,standard::type',
                Gio.FileQueryInfoFlags.NONE,
                GLib.PRIORITY_DEFAULT,
                this._cancellable
            );
        } catch (error) {
            if (error.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                throw error;

            if (error.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.NOT_FOUND))
                console.log(`Oh No Wallpaper: configured directory does not exist: ${path}`);
            else
                logError(error, `Oh No Wallpaper failed to scan ${path}`);

            return images;
        }

        // Record every directory actually scanned so the caller can watch them
        // for changes and invalidate the cached listing.
        if (visited)
            visited.add(path);

        try {
            while (true) {
                const infos = await enumerator.next_files_async(100, GLib.PRIORITY_DEFAULT, this._cancellable);
                if (infos.length === 0)
                    break;

                for (const info of infos) {
                    const name = info.get_name();
                    const childPath = GLib.build_filenamev([path, name]);

                    if (info.get_file_type() === Gio.FileType.DIRECTORY) {
                        if (config.recursive && depth < MAX_SCAN_DEPTH) {
                            const children = await this._listImages(
                                childPath,
                                depth + 1,
                                visited,
                                config
                            );
                            for (const child of children)
                                images.push(child);
                        }
                        continue;
                    }

                    if (info.get_file_type() !== Gio.FileType.REGULAR)
                        continue;

                    const lowerName = name.toLowerCase();
                    if (config.extensions.some(extension => lowerName.endsWith(extension)))
                        images.push(childPath);
                }
            }
        } catch (error) {
            if (error.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                throw error;

            logError(error, `Oh No Wallpaper failed to scan ${path}`);
        } finally {
            enumerator.close_async(GLib.PRIORITY_DEFAULT, null).catch(() => {});
        }

        return images;
    }

    async _listImagesCached(directory) {
        const expanded = this._expandPath(directory);
        const cached = this._imageCache?.get(expanded);
        if (cached)
            return cached.images;

        return this._imageLoads.run(expanded, async () => {
            // The flight begins on a microtask, so another operation may have
            // populated the completed cache after the first check.
            const completed = this._imageCache?.get(expanded);
            if (completed)
                return completed.images;

            const generation = this._imageCacheGeneration;
            const visited = new Set();
            const images = await this._listImages(
                expanded,
                0,
                visited,
                this._scanConfig()
            );

            // Don't cache a missing root, a disabled extension, or a result
            // invalidated while the asynchronous scan was running.
            if (visited.size === 0 || !this._imageCache ||
                generation !== this._imageCacheGeneration)
                return images;

            const raced = this._imageCache.get(expanded);
            if (raced)
                return raced.images;

            const monitors = this._watchDirectories(expanded, visited);
            this._imageCache.set(expanded, {images, monitors});
            return images;
        });
    }

    _watchDirectories(cacheKey, directories) {
        const monitors = [];
        for (const directory of directories) {
            if (monitors.length >= MAX_WATCHED_DIRS) {
                console.log(`Oh No Wallpaper: ${directories.size} directories under ${cacheKey} exceed the ${MAX_WATCHED_DIRS}-watch cap; files added to unwatched subdirectories may need a manual Shuffle to appear`);
                break;
            }

            try {
                const monitor = Gio.File.new_for_path(directory)
                    .monitor_directory(Gio.FileMonitorFlags.NONE, null);
                monitor.connect('changed', () => this._invalidateImageCache(cacheKey));
                monitors.push(monitor);
            } catch (error) {
                logError(error, `Oh No Wallpaper failed to watch ${directory}`);
            }
        }

        return monitors;
    }

    _invalidateImageCache(cacheKey) {
        const cached = this._imageCache?.get(cacheKey);
        if (!cached)
            return;

        this._imageCache.delete(cacheKey);
        this._imageCacheGeneration++;
        this._imageLoads?.delete(cacheKey);
        for (const monitor of cached.monitors)
            monitor.cancel();
    }

    _clearImageCache() {
        if (!this._imageCache)
            return;

        this._imageCacheGeneration++;
        this._imageLoads?.clear();

        for (const {monitors} of this._imageCache.values()) {
            for (const monitor of monitors)
                monitor.cancel();
        }

        this._imageCache.clear();
    }

    // Never rejects: every await is wrapped, so callers may fire-and-forget.
    async _pruneDownloadDirectory(directory) {
        if (!this._settings)
            return;

        const keep = this._settings.get_int('wallhaven-keep');
        if (keep <= 0)
            return; // 0 means keep everything.

        const extensions = this._settings.get_strv('image-extensions').map(item => item.toLowerCase());
        const file = Gio.File.new_for_path(directory);
        const entries = [];

        try {
            const enumerator = await file.enumerate_children_async(
                'standard::name,standard::type,time::modified',
                Gio.FileQueryInfoFlags.NONE,
                GLib.PRIORITY_DEFAULT,
                this._cancellable
            );

            try {
                while (true) {
                    const infos = await enumerator.next_files_async(100, GLib.PRIORITY_DEFAULT, this._cancellable);
                    if (infos.length === 0)
                        break;

                    for (const info of infos) {
                        if (info.get_file_type() !== Gio.FileType.REGULAR)
                            continue;

                        const name = info.get_name().toLowerCase();
                        if (!extensions.some(extension => name.endsWith(extension)))
                            continue;

                        entries.push({
                            path: GLib.build_filenamev([directory, info.get_name()]),
                            modified: info.get_attribute_uint64('time::modified'),
                        });
                    }
                }
            } finally {
                enumerator.close_async(GLib.PRIORITY_DEFAULT, null).catch(() => {});
            }
        } catch (error) {
            if (this._settings && !this._cancellable?.is_cancelled())
                logError(error, `Oh No Wallpaper failed to scan download directory ${directory}`);
            return;
        }

        if (entries.length <= keep)
            return;

        entries.sort((left, right) => right.modified - left.modified);
        let pruned = 0;
        for (const entry of entries.slice(keep)) {
            try {
                await Gio.File.new_for_path(entry.path).delete_async(GLib.PRIORITY_DEFAULT, this._cancellable);
                pruned++;
            } catch (error) {
                if (this._settings && !this._cancellable?.is_cancelled())
                    logError(error, `Oh No Wallpaper failed to prune download ${entry.path}`);
            }
        }

        if (pruned > 0)
            console.log(`Oh No Wallpaper: pruned ${pruned} old download(s) from ${directory} (keeping ${keep})`);
    }

    _fetchWallhavenIfDue() {
        // enable() runs at every login AND every screen unlock, so an
        // unconditional fetch here would hit the network and disk once per
        // unlock. Only fetch when the configured interval has elapsed.
        const intervalMinutes = this._settings.get_int('wallhaven-refresh-minutes');
        if (intervalMinutes <= 0)
            return; // Timed downloads are off; fetch via the manual button.

        const last = this._settings.get_int64('wallhaven-last-fetch');
        const now = Math.floor(GLib.get_real_time() / 1e6);

        if (now - last >= intervalMinutes * 60 || last > now)
            this._fetchWallhaven(true);
    }

    _fetchWallhaven(deferRefresh = true) {
        if (!this._settings?.get_boolean('wallhaven-enabled'))
            return;

        if (this._wallhavenDownloadInProgress)
            return;

        const jobs = this._wallhavenJobs();
        if (jobs.length === 0)
            return;

        const cycle = {
            total: jobs.length,
            pending: jobs.length,
            successful: 0,
            downloadedDirectories: new Set(),
        };
        const finish = result => {
            if (result?.successful)
                cycle.successful++;
            if (result?.downloaded && result.directory)
                cycle.downloadedDirectories.add(result.directory);

            cycle.pending--;
            if (cycle.pending === 0)
                this._completeWallhavenFetch(cycle, deferRefresh);
        };

        this._wallhavenDownloadInProgress = true;
        this._downloadNameLoads.clear();
        this._wallhavenReservations.clear();
        for (const job of jobs) {
            let finished = false;
            this._fetchWallhavenJob(job, result => {
                if (finished)
                    return;
                finished = true;
                finish(result);
            });
        }
    }

    async _completeWallhavenFetch(cycle, deferRefresh) {
        try {
            await Promise.all([...cycle.downloadedDirectories]
                .map(directory => this._pruneDownloadDirectory(directory)));

            for (const directory of cycle.downloadedDirectories)
                this._invalidateImageCache(directory);

            if (this._settings && !this._cancellable?.is_cancelled()) {
                // A failed request remains due and will retry later. A valid
                // response with no unseen result still counts as a successful
                // check and avoids hammering the service every unlock.
                if (cycle.successful === cycle.total) {
                    this._settings.set_int64(
                        'wallhaven-last-fetch',
                        Math.floor(GLib.get_real_time() / 1e6)
                    );
                }

                if (cycle.downloadedDirectories.size > 0)
                    this._queueRefresh(deferRefresh, true);
            }
        } catch (error) {
            if (this._settings && !this._cancellable?.is_cancelled())
                logError(error, 'Oh No Wallpaper failed to finish Wallhaven maintenance');
        } finally {
            this._wallhavenDownloadInProgress = false;
            this._downloadNameLoads?.clear();
            this._wallhavenReservations?.clear();
        }
    }

    _wallhavenJobs() {
        const monitors = Main.layoutManager.monitors ?? [];
        const wallhavenDirectories = this._settings.get_value('wallhaven-directories').deep_unpack();
        const hasMonitorDirectories = Object.keys(wallhavenDirectories).length > 0;

        if (!hasMonitorDirectories) {
            const directory = this._settings.get_string('wallhaven-directory');
            if (!directory)
                return [];

            return [{
                directory: this._expandPath(directory),
                query: this._settings.get_string('wallhaven-query'),
                atleast: this._settings.get_string('wallhaven-atleast'),
            }];
        }

        const jobs = [];
        for (let index = 0; index < monitors.length; index++) {
            const directory = this._mappedSettingForMonitor('wallhaven-directories', index);
            if (!directory)
                continue;

            jobs.push({
                directory: this._expandPath(directory),
                query: this._mappedSettingForMonitor('wallhaven-queries', index) ??
                    this._settings.get_string('wallhaven-query'),
                atleast: this._mappedSettingForMonitor('wallhaven-atleasts', index) ??
                    this._settings.get_string('wallhaven-atleast'),
            });
        }

        return jobs;
    }

    _fetchWallhavenJob(job, finish) {
        // With random sorting Wallhaven already returns a fresh set on page
        // 1; guessing a deep page only risks overshooting narrow queries.
        const sorting = this._settings.get_string('wallhaven-sorting');
        const page = sorting === 'random' ? 1 : Math.floor(Math.random() * 10) + 1;

        this._searchWallhaven(job, page, true, finish);
    }

    // Every exit path calls finish() exactly once — including synchronous
    // dispatch failures — or _wallhavenDownloadInProgress wedges forever.
    _searchWallhaven(job, page, allowPageRetry, finish) {
        const url = this._wallhavenSearchUrl(job, page);
        const message = Soup.Message.new('GET', url);

        if (!message) {
            logError(new Error(`invalid search URL: ${url}`), 'Oh No Wallpaper failed to query Wallhaven');
            finish({successful: false});
            return;
        }

        const apiKey = this._settings.get_string('wallhaven-api-key');
        if (apiKey)
            message.request_headers.append('X-API-Key', apiKey);

        try {
            this._session.send_and_read_async(
                message,
                GLib.PRIORITY_DEFAULT,
                this._cancellable,
                (session, result) => {
                    try {
                        const bytes = session.send_and_read_finish(result);
                        this._assertSuccessfulResponse(message, 'Wallhaven search');
                        const payload = JSON.parse(new TextDecoder().decode(bytes.toArray()));
                        const items = payload.data ?? [];

                        if (items.length === 0) {
                            // A guessed page can overshoot a narrow query;
                            // retry once inside the range the API reports.
                            const lastPage = Number(payload.meta?.last_page ?? 0);
                            if (allowPageRetry && lastPage >= 1 && page > lastPage) {
                                this._searchWallhaven(job, Math.floor(Math.random() * lastPage) + 1, false, finish);
                                return;
                            }

                            finish({successful: true});
                            return;
                        }

                        this._pickFreshWallhavenItem(items, job.directory).then(item => {
                            if (item?.path) {
                                this._downloadWallhavenImage(item.path, job.directory, finish);
                            } else {
                                finish({successful: true});
                            }
                        }).catch(error => {
                            if (this._settings && !this._cancellable?.is_cancelled())
                                logError(error, 'Oh No Wallpaper failed to select a Wallhaven result');
                            finish({successful: false});
                        });
                    } catch (error) {
                        if (this._settings && !this._cancellable?.is_cancelled())
                            logError(error, 'Oh No Wallpaper failed to query Wallhaven');
                        finish({successful: false});
                    }
                }
            );
        } catch (error) {
            logError(error, 'Oh No Wallpaper failed to query Wallhaven');
            finish({successful: false});
        }
    }

    _assertSuccessfulResponse(message, label, requireImage = false) {
        const status = message.get_status();
        if (!isSuccessfulHttpStatus(status))
            throw new Error(`${label} returned HTTP ${status}`);

        if (!requireImage)
            return;

        const contentTypeResult = message.get_response_headers().get_content_type();
        const contentType = Array.isArray(contentTypeResult)
            ? contentTypeResult[0]
            : contentTypeResult;
        if (!isImageContentType(contentType))
            throw new Error(`${label} returned '${contentType ?? 'unknown'}' instead of an image`);
    }

    // Choose a search result that is not already on disk and not banned, so
    // a fetch yields something new instead of a timestamped duplicate.
    // Never rejects.
    async _pickFreshWallhavenItem(items, directory) {
        const existing = await this._downloadNameLoads.run(
            directory,
            () => this._existingDownloadNames(directory)
        );
        const unavailable = stableDownloadedNames(existing);
        let reserved = this._wallhavenReservations.get(directory);
        if (!reserved) {
            reserved = new Set();
            this._wallhavenReservations.set(directory, reserved);
        }
        const banned = this._settings?.get_strv('banned-images') ?? [];
        const shuffled = shuffledCopy(items);

        for (const item of shuffled) {
            const basename = item?.path?.split('/').pop();
            if (!basename)
                continue;

            if (this._isBannedName(basename, banned))
                continue;

            if (unavailable.has(basename) || reserved.has(basename))
                continue;

            reserved.add(basename);
            return item;
        }

        console.log(`Oh No Wallpaper: all ${items.length} Wallhaven results for ${directory} are already downloaded or banned`);
        return null;
    }

    // Never rejects; a missing directory just means nothing to dedupe against.
    async _existingDownloadNames(directory) {
        const names = new Set();

        try {
            const enumerator = await Gio.File.new_for_path(directory).enumerate_children_async(
                'standard::name',
                Gio.FileQueryInfoFlags.NONE,
                GLib.PRIORITY_DEFAULT,
                this._cancellable
            );

            try {
                while (true) {
                    const infos = await enumerator.next_files_async(100, GLib.PRIORITY_DEFAULT, this._cancellable);
                    if (infos.length === 0)
                        break;

                    for (const info of infos)
                        names.add(info.get_name());
                }
            } finally {
                enumerator.close_async(GLib.PRIORITY_DEFAULT, null).catch(() => {});
            }
        } catch (_error) {
            // Missing/unreadable directory: nothing to deduplicate against.
        }

        return names;
    }

    _downloadWallhavenImage(url, directory, finish) {
        const message = Soup.Message.new('GET', url);

        if (!message) {
            logError(new Error(`invalid image URL: ${url}`), 'Oh No Wallpaper failed to download');
            finish({successful: false});
            return;
        }

        this._sendDownloadRequest(message, url, directory)
            .then(() => finish({
                successful: true,
                downloaded: true,
                directory,
            }))
            .catch(error => {
                if (this._settings && !this._cancellable?.is_cancelled())
                    logError(error, `Oh No Wallpaper failed to download ${url}`);
                finish({successful: false});
            });
    }

    async _sendDownloadRequest(message, url, directory) {
        GLib.mkdir_with_parents(directory, 0o755);

        const basename = safeDownloadBasename(url, `${Date.now()}.jpg`);
        const targetPath = GLib.build_filenamev([
            directory,
            `${Date.now()}-${basename}`,
        ]);
        const temporaryPath = GLib.build_filenamev([
            directory,
            `.${basename}.${GLib.uuid_string_random()}.part`,
        ]);
        const temporaryFile = Gio.File.new_for_path(temporaryPath);
        const targetFile = Gio.File.new_for_path(targetPath);
        let input = null;
        let output = null;
        let moved = false;

        try {
            input = await this._session.send_async(
                message,
                GLib.PRIORITY_DEFAULT,
                this._cancellable
            );
            this._assertSuccessfulResponse(message, 'Wallhaven image download', true);

            const contentLength = message.get_response_headers().get_content_length();
            if (contentLength === 0)
                throw new Error('Wallhaven image download returned an empty response');

            output = await temporaryFile.replace_async(
                null,
                false,
                Gio.FileCreateFlags.PRIVATE | Gio.FileCreateFlags.REPLACE_DESTINATION,
                GLib.PRIORITY_DEFAULT,
                this._cancellable
            );
            const bytesWritten = await output.splice_async(
                input,
                Gio.OutputStreamSpliceFlags.CLOSE_SOURCE |
                    Gio.OutputStreamSpliceFlags.CLOSE_TARGET,
                GLib.PRIORITY_DEFAULT,
                this._cancellable
            );
            input = null;
            output = null;

            if (bytesWritten <= 0)
                throw new Error('Wallhaven image download wrote no data');

            // The temporary file lives beside the target, making this final
            // rename atomic on the destination filesystem. Readers can never
            // observe a partial wallpaper.
            await temporaryFile.move_async(
                targetFile,
                Gio.FileCopyFlags.OVERWRITE,
                GLib.PRIORITY_DEFAULT,
                this._cancellable,
                null
            );
            moved = true;
            console.log(`Oh No Wallpaper: downloaded ${targetPath}`);
            return targetPath;
        } finally {
            if (input) {
                try {
                    await input.close_async(GLib.PRIORITY_DEFAULT, null);
                } catch (_error) {
                    // The request may already have been cancelled.
                }
            }
            if (output) {
                try {
                    await output.close_async(GLib.PRIORITY_DEFAULT, null);
                } catch (_error) {
                    // Preserve the original download/write error.
                }
            }
            if (!moved) {
                try {
                    await temporaryFile.delete_async(GLib.PRIORITY_DEFAULT, null);
                } catch (_error) {
                    // A failure before file creation leaves nothing to remove.
                }
            }
        }
    }

    _wallhavenSearchUrl(job, page) {
        const params = {
            q: job.query,
            categories: this._settings.get_string('wallhaven-categories'),
            purity: this._settings.get_string('wallhaven-purity'),
            sorting: this._settings.get_string('wallhaven-sorting'),
            atleast: job.atleast,
            page: String(Math.max(1, page)),
        };

        return `${WALLHAVEN_SEARCH_URL}?${Object.entries(params)
            .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`)
            .join('&')}`;
    }

    _expandPath(path) {
        if (!path)
            return path;

        if (path === '~')
            return GLib.get_home_dir();

        if (path.startsWith('~/'))
            return GLib.build_filenamev([GLib.get_home_dir(), path.slice(2)]);

        return path;
    }
}
