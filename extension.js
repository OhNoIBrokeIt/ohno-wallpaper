import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GDesktopEnums from 'gi://GDesktopEnums';
import Meta from 'gi://Meta';
import Soup from 'gi://Soup?version=3.0';

import {Extension as ExtensionBase} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

// Directory scans and prunes run async so a large or slow (network) tree can
// never stall the compositor's main loop.
Gio._promisify(Gio.File.prototype, 'enumerate_children_async');
Gio._promisify(Gio.File.prototype, 'delete_async');
Gio._promisify(Gio.FileEnumerator.prototype, 'next_files_async');
Gio._promisify(Gio.FileEnumerator.prototype, 'close_async');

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
// Settings keys that only affect what Wallhaven downloads, never the rendered
// backgrounds, so changing them must not trigger a re-render.
const DOWNLOAD_ONLY_KEYS = new Set([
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
]);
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
        this._lastSelections = new Map();
        this._backgroundActors = [];
        this._obsoleteActors = new Set();
        this._refreshDeferFullscreen = false;
        this._fullscreenDeferredRefresh = false;
        this._monitorStateKey = null;
        this._displayConfigProxy = new DisplayConfigProxy(
            Gio.DBus.session,
            'org.gnome.Mutter.DisplayConfig',
            '/org/gnome/Mutter/DisplayConfig'
        );
        this._wallhavenDownloadInProgress = false;

        this._displayConfigSignalId = this._displayConfigProxy.connectSignal('MonitorsChanged', () => {
            this._updateMonitorConnectors();
        });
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

            // Editing a download-only Wallhaven preference (query, purity,
            // API key, etc.) does not change what is rendered, so skip the
            // re-render those edits used to trigger on every keystroke.
            if (DOWNLOAD_ONLY_KEYS.has(key))
                return;

            // These change what a scan returns, so drop the cached listings.
            if (key === 'recursive' || key === 'image-extensions')
                this._clearImageCache();

            this._queueRefresh();
        });

        this._scheduleTimers();
        this._updateMonitorConnectors();
        this._fetchWallhavenIfDue();
    }

    disable() {
        this._cancellable?.cancel();

        for (const id of this._timeoutIds)
            GLib.source_remove(id);

        if (this._refreshTimeoutId) {
            GLib.source_remove(this._refreshTimeoutId);
            this._refreshTimeoutId = 0;
        }
        this._refreshQueued = false;

        for (const [object, id] of this._signals)
            object.disconnect(id);

        this._timeoutIds = [];
        this._signals = [];
        this._clearBackgroundActors();
        this._backgroundActors = null;
        if (this._obsoleteActors) {
            for (const actor of this._obsoleteActors)
                actor.destroy();
            this._obsoleteActors.clear();
        }
        this._obsoleteActors = null;
        this._clearImageCache();
        this._imageCache = null;
        this._lastSelections = null;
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

                    this._queueRefresh(true);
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

    _queueRefresh(deferFullscreen = false) {
        if (this._refreshQueued) {
            this._refreshDeferFullscreen = this._refreshDeferFullscreen && deferFullscreen;
            return;
        }

        this._refreshQueued = true;
        this._refreshDeferFullscreen = deferFullscreen;
        this._refreshTimeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, REFRESH_DEBOUNCE_MS, () => {
            this._refreshTimeoutId = 0;
            this._refreshQueued = false;
            if (!this._settings)
                return GLib.SOURCE_REMOVE;

            const shouldDeferFullscreen = this._refreshDeferFullscreen;
            this._refreshDeferFullscreen = false;
            this._render(shouldDeferFullscreen).catch(error => {
                if (this._settings)
                    logError(error, 'Oh No Wallpaper render failed');
            });
            return GLib.SOURCE_REMOVE;
        });
    }

    async _render(deferFullscreen = false) {
        if (!this._settings || !this._settings.get_boolean('enabled')) {
            this._clearBackgroundActors();
            return;
        }

        const monitors = Main.layoutManager.monitors;
        if (!monitors?.length)
            return;

        if (deferFullscreen && this._hasFullscreenMonitor(monitors.length)) {
            this._fullscreenDeferredRefresh = true;
            return;
        }

        let paths;
        try {
            paths = await Promise.all(monitors.map((_monitor, index) => this._selectWallpaper(index)));
        } catch (error) {
            if (this._settings && !this._cancellable?.is_cancelled())
                logError(error, 'Oh No Wallpaper failed to pick wallpapers');
            return;
        }

        // The scans above yielded to the main loop; re-check the world before
        // touching actors. A monitor change mid-scan gets a fresh refresh
        // instead of stale paths. Reading _backgroundActors only after the
        // awaits keeps overlapping renders from retiring the same set twice.
        if (!this._settings)
            return;

        if (Main.layoutManager.monitors !== monitors) {
            this._queueRefresh();
            return;
        }

        const group = Main.layoutManager._backgroundGroup;
        if (!group) {
            logError(new Error('background group unavailable'), 'Oh No Wallpaper cannot render');
            return;
        }

        const previous = this._backgroundActors ?? [];
        const created = [];
        let primaryPath = null;

        for (let index = 0; index < monitors.length; index++) {
            const path = paths[index];
            if (!path) {
                console.log(`Oh No Wallpaper: no source image for monitor ${index}; leaving it on the previous background`);
                continue;
            }

            if (index === Main.layoutManager.primaryIndex)
                primaryPath = path;

            try {
                created.push(this._createMonitorBackground(index, monitors[index], path, group));
            } catch (error) {
                logError(error, `Oh No Wallpaper failed to render monitor ${index}`);
            }
        }

        if (created.length === 0) {
            console.log('Oh No Wallpaper: no source images found for any monitor; backgrounds left unchanged (check directory settings)');
            return;
        }

        // New actors start transparent, stacked above the old ones. Fade them
        // in, then retire the old layer once this swap's crossfade completes.
        // Each render retires only its own `previous` set (tracked in
        // _obsoleteActors so disable can also clean up an in-flight fade), which
        // keeps rapid re-renders from destroying each other's actors early.
        this._backgroundActors = created;
        const toRetire = previous;
        for (const actor of toRetire)
            this._obsoleteActors.add(actor);

        const retire = () => {
            for (const actor of toRetire) {
                if (this._obsoleteActors?.delete(actor))
                    actor.destroy();
            }
        };

        if (typeof created[0].ease !== 'function') {
            for (const actor of created)
                actor.opacity = 255;
            retire();
        } else {
            let remaining = created.length;
            for (const actor of created) {
                actor.ease({
                    opacity: 255,
                    duration: CROSSFADE_MS,
                    mode: Clutter.AnimationMode.EASE_OUT_QUAD,
                    onComplete: () => {
                        if (--remaining === 0)
                            retire();
                    },
                });
            }
        }

        // Keep the session wallpaper (overview, lock screen, any monitor we did
        // not cover) pointed at a real image instead of leaving a stale value.
        if (primaryPath)
            this._applyPrimaryBackground(primaryPath);
    }

    _createMonitorBackground(index, monitor, path, group) {
        const background = new Meta.Background({meta_display: global.display});
        background.set_file(Gio.File.new_for_path(path), BACKGROUND_STYLE);

        const actor = new Meta.BackgroundActor({
            meta_display: global.display,
            monitor: index,
            request_mode: Clutter.RequestMode.CONTENT_SIZE,
        });
        actor.content.set({background});
        actor.opacity = 0; // faded in by _render's crossfade

        group.add_child(actor);
        actor.set_position(monitor.x, monitor.y);
        group.set_child_above_sibling(actor, null);

        return actor;
    }

    _clearBackgroundActors() {
        if (!this._backgroundActors)
            return;

        for (const actor of this._backgroundActors)
            actor.destroy();

        this._backgroundActors = [];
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
        this._queueRefresh();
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

    async _selectWallpaper(monitorIndex) {
        const directory = this._directoryForMonitor(monitorIndex);
        if (!directory)
            return null;

        const images = await this._listImagesCached(directory);
        if (images.length === 0) {
            console.log(`Oh No Wallpaper: directory for monitor ${monitorIndex} contains no matching images: ${directory}`);
            return null;
        }

        // Avoid handing out the image already showing — or just picked for a
        // sibling monitor sharing this directory — when alternatives exist.
        const last = this._lastSelections?.get(directory);
        const candidates = images.length > 1 ? images.filter(image => image !== last) : images;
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
        return true;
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

    async _listImages(directory, depth, visited = null) {
        const path = this._expandPath(directory);
        const file = Gio.File.new_for_path(path);
        const recursive = this._settings.get_boolean('recursive');
        const extensions = this._settings.get_strv('image-extensions').map(item => item.toLowerCase());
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
                        if (recursive && depth < MAX_SCAN_DEPTH)
                            images.push(...await this._listImages(childPath, depth + 1, visited));
                        continue;
                    }

                    if (info.get_file_type() !== Gio.FileType.REGULAR)
                        continue;

                    const lowerName = name.toLowerCase();
                    if (extensions.some(extension => lowerName.endsWith(extension)))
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

        const visited = new Set();
        const images = await this._listImages(expanded, 0, visited);

        // Don't cache a missing/unreadable root (nothing was visited): re-probe
        // it next refresh instead of getting stuck on an empty listing.
        if (visited.size === 0 || !this._imageCache)
            return images;

        // Two overlapping renders can race to scan the same directory; keep
        // the listing that won and don't stack a second set of watches.
        const raced = this._imageCache.get(expanded);
        if (raced)
            return raced.images;

        const monitors = this._watchDirectories(expanded, visited);
        this._imageCache.set(expanded, {images, monitors});
        return images;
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
        for (const monitor of cached.monitors)
            monitor.cancel();
    }

    _clearImageCache() {
        if (!this._imageCache)
            return;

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

        let pending = jobs.length;
        const finish = () => {
            pending--;
            if (pending > 0)
                return;

            this._wallhavenDownloadInProgress = false;
            if (this._settings && !this._cancellable?.is_cancelled())
                this._queueRefresh(deferRefresh);
        };

        this._wallhavenDownloadInProgress = true;
        this._settings.set_int64('wallhaven-last-fetch', Math.floor(GLib.get_real_time() / 1e6));
        for (const job of jobs)
            this._fetchWallhavenJob(job, finish);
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
            finish();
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

                            finish();
                            return;
                        }

                        const item = items[Math.floor(Math.random() * items.length)];
                        if (item?.path)
                            this._downloadWallhavenImage(item.path, job.directory, finish);
                        else
                            finish();
                    } catch (error) {
                        if (this._settings && !this._cancellable?.is_cancelled())
                            logError(error, 'Oh No Wallpaper failed to query Wallhaven');
                        finish();
                    }
                }
            );
        } catch (error) {
            logError(error, 'Oh No Wallpaper failed to query Wallhaven');
            finish();
        }
    }

    _downloadWallhavenImage(url, directory, finish) {
        const message = Soup.Message.new('GET', url);

        if (!message) {
            logError(new Error(`invalid image URL: ${url}`), 'Oh No Wallpaper failed to download');
            finish();
            return;
        }

        try {
            this._sendDownloadRequest(message, url, directory, finish);
        } catch (error) {
            logError(error, `Oh No Wallpaper failed to download ${url}`);
            finish();
        }
    }

    _sendDownloadRequest(message, url, directory, finish) {
        this._session.send_and_read_async(
            message,
            GLib.PRIORITY_DEFAULT,
            this._cancellable,
            (session, result) => {
                try {
                    const bytes = session.send_and_read_finish(result);
                    const basename = url.split('/').pop() || `${Date.now()}.jpg`;
                    const targetPath = GLib.build_filenamev([directory, `${Date.now()}-${basename}`]);
                    const file = Gio.File.new_for_path(targetPath);

                    GLib.mkdir_with_parents(directory, 0o755);
                    file.replace_contents_bytes_async(
                        bytes,
                        null,
                        false,
                        Gio.FileCreateFlags.REPLACE_DESTINATION,
                        this._cancellable,
                        (targetFile, replaceResult) => {
                            try {
                                targetFile.replace_contents_finish(replaceResult);
                                this._pruneDownloadDirectory(directory);
                            } catch (error) {
                                if (this._settings && !this._cancellable?.is_cancelled())
                                    logError(error, `Oh No Wallpaper failed to save ${targetPath}`);
                            } finally {
                                finish();
                            }
                        }
                    );
                } catch (error) {
                    if (this._settings && !this._cancellable?.is_cancelled())
                        logError(error, `Oh No Wallpaper failed to download ${url}`);
                    finish();
                }
            }
        );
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
