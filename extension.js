import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Soup from 'gi://Soup?version=3.0';

import {Extension as ExtensionBase} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

const BACKGROUND_SCHEMA = 'org.gnome.desktop.background';
const WALLHAVEN_SEARCH_URL = 'https://wallhaven.cc/api/v1/search';
const MAX_SCAN_DEPTH = 6;
const MAX_CACHE_FILES = 8;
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
        this._monitorConnectors = new Map();
        this._composeProcess = null;
        this._composeSerial = 0;
        this._refreshPending = false;
        this._refreshDeferFullscreen = false;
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
            this._queueRefresh();
        });
        this._connect(this._settings, 'changed', (_settings, key) => {
            this._scheduleTimers();
            if (key === 'wallhaven-fetch-token')
                this._fetchWallhaven();
            this._queueRefresh();
        });

        this._scheduleTimers();
        this._updateMonitorConnectors();
        this._fetchWallhaven();
        this._queueRefresh();
    }

    disable() {
        this._cancellable?.cancel();

        for (const id of this._timeoutIds)
            GLib.source_remove(id);

        for (const [object, id] of this._signals)
            object.disconnect(id);

        this._timeoutIds = [];
        this._signals = [];
        this._settings = null;
        this._backgroundSettings = null;
        this._session = null;
        this._cancellable = null;
        if (this._displayConfigProxy && this._displayConfigSignalId)
            this._displayConfigProxy.disconnectSignal(this._displayConfigSignalId);
        this._displayConfigProxy = null;
        this._displayConfigSignalId = 0;
        this._monitorConnectors = null;
        this._composeProcess?.force_exit();
        this._composeProcess = null;
        this._refreshPending = false;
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
                    this._fetchWallhaven();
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
        Promise.resolve().then(() => {
            this._refreshQueued = false;
            const shouldDeferFullscreen = this._refreshDeferFullscreen;
            this._refreshDeferFullscreen = false;
            this._refresh(shouldDeferFullscreen);
        });
    }

    _refresh(deferFullscreen = false) {
        if (!this._settings.get_boolean('enabled'))
            return;

        const monitors = Main.layoutManager.monitors;
        if (!monitors?.length)
            return;

        if (deferFullscreen && this._hasFullscreenMonitor(monitors.length))
            return;

        try {
            if (this._composeProcess) {
                this._refreshPending = true;
                return;
            }

            const job = this._composeJob(monitors);
            if (job)
                this._runComposeWorker(job);
        } catch (error) {
            logError(error, 'Oh No Wallpaper failed to compose wallpaper');
        }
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

    _composeJob(monitors) {
        const selected = [];
        for (let index = 0; index < monitors.length; index++) {
            const monitor = monitors[index];
            const sourcePath = this._selectWallpaper(index);

            if (!sourcePath)
                continue;

            selected.push({
                sourcePath,
                monitor: {
                    x: monitor.x,
                    y: monitor.y,
                    width: monitor.width,
                    height: monitor.height,
                },
            });
        }

        if (selected.length === 0)
            return null;

        const cacheDir = this._cacheDirectory();
        GLib.mkdir_with_parents(cacheDir, 0o755);

        return {
            cacheDir,
            maxCacheFiles: MAX_CACHE_FILES,
            monitors: selected,
        };
    }

    _runComposeWorker(job) {
        const workerPath = GLib.build_filenamev([this.path, 'compose-worker.js']);
        const jobPath = GLib.build_filenamev([
            job.cacheDir,
            `job-${Date.now()}-${Math.floor(Math.random() * 1000000)}.json`,
        ]);

        GLib.file_set_contents(jobPath, JSON.stringify(job));

        let process;
        try {
            process = Gio.Subprocess.new(
                ['gjs', workerPath, jobPath],
                Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE
            );
        } catch (error) {
            Gio.File.new_for_path(jobPath).delete(null);
            throw error;
        }

        const serial = ++this._composeSerial;
        this._composeProcess = process;
        process.communicate_utf8_async(null, this._cancellable, (subprocess, result) => {
            try {
                const [, stdout, stderr] = subprocess.communicate_utf8_finish(result);
                if (!this._settings || this._composeSerial !== serial)
                    return;

                if (!subprocess.get_successful()) {
                    logError(new Error(stderr?.trim() || 'compose worker failed'), 'Oh No Wallpaper failed to compose wallpaper');
                    return;
                }

                const outputPath = stdout.trim().split(/\r?\n/).pop();
                if (outputPath)
                    this._applyWallpaper(outputPath);
            } catch (error) {
                if (this._settings && !this._cancellable?.is_cancelled())
                    logError(error, 'Oh No Wallpaper failed to compose wallpaper');
            } finally {
                try {
                    Gio.File.new_for_path(jobPath).delete(null);
                } catch (error) {
                    logError(error, `Oh No Wallpaper failed to delete ${jobPath}`);
                }

                if (this._composeSerial === serial)
                    this._composeProcess = null;

                if (this._settings && this._refreshPending) {
                    this._refreshPending = false;
                    this._queueRefresh();
                }
            }
        });
    }

    _applyWallpaper(outputPath) {
        const uri = Gio.File.new_for_path(outputPath).get_uri();
        this._backgroundSettings.set_string('picture-options', 'spanned');
        this._backgroundSettings.set_string('picture-uri', uri);

        if (this._backgroundSettings.settings_schema.has_key('picture-uri-dark'))
            this._backgroundSettings.set_string('picture-uri-dark', uri);
    }

    _selectWallpaper(monitorIndex) {
        const directory = this._directoryForMonitor(monitorIndex);
        if (!directory)
            return null;

        const images = this._listImages(directory, 0);
        if (images.length === 0)
            return null;

        return images[Math.floor(Math.random() * images.length)];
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

    _updateMonitorConnectors() {
        this._displayConfigProxy?.GetCurrentStateRemote((resources, error) => {
            if (!this._settings)
                return;

            if (error) {
                logError(error, 'Oh No Wallpaper failed to read monitor state');
                return;
            }

            const [, , logicalMonitors] = resources;
            const connectors = new Map();

            for (const logicalMonitor of logicalMonitors) {
                const [x, y, , , , monitorsSpecs] = logicalMonitor;
                const connector = monitorsSpecs?.[0]?.[0];
                if (!connector)
                    continue;

                const monitorIndex = Main.layoutManager.monitors.findIndex(monitor =>
                    monitor.x === x && monitor.y === y);

                if (monitorIndex >= 0)
                    connectors.set(monitorIndex, connector);
            }

            this._monitorConnectors = connectors;
            this._queueRefresh();
        });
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

    _listImages(directory, depth) {
        const path = this._expandPath(directory);
        const file = Gio.File.new_for_path(path);

        if (!file.query_exists(null))
            return [];

        const recursive = this._settings.get_boolean('recursive');
        const extensions = new Set(this._settings.get_strv('image-extensions').map(item => item.toLowerCase()));
        const images = [];

        try {
            const enumerator = file.enumerate_children(
                'standard::name,standard::type',
                Gio.FileQueryInfoFlags.NONE,
                null
            );

            let info;
            while ((info = enumerator.next_file(null)) !== null) {
                const name = info.get_name();
                const childPath = GLib.build_filenamev([path, name]);

                if (info.get_file_type() === Gio.FileType.DIRECTORY) {
                    if (recursive && depth < MAX_SCAN_DEPTH)
                        images.push(...this._listImages(childPath, depth + 1));
                    continue;
                }

                if (info.get_file_type() !== Gio.FileType.REGULAR)
                    continue;

                const lowerName = name.toLowerCase();
                if ([...extensions].some(extension => lowerName.endsWith(extension)))
                    images.push(childPath);
            }

            enumerator.close(null);
        } catch (error) {
            logError(error, `Oh No Wallpaper failed to scan ${path}`);
        }

        return images;
    }

    _cacheDirectory() {
        const configured = this._settings.get_string('cache-directory');
        if (configured)
            return this._expandPath(configured);

        return GLib.build_filenamev([GLib.get_user_cache_dir(), 'ohno-wallpaper']);
    }

    _pruneCache(cacheDir) {
        const file = Gio.File.new_for_path(cacheDir);
        const entries = [];

        try {
            const enumerator = file.enumerate_children(
                'standard::name,time::modified',
                Gio.FileQueryInfoFlags.NONE,
                null
            );

            let info;
            while ((info = enumerator.next_file(null)) !== null) {
                const name = info.get_name();
                if (name.startsWith('current-') && name.endsWith('.png')) {
                    entries.push({
                        path: GLib.build_filenamev([cacheDir, name]),
                        modified: info.get_attribute_uint64('time::modified'),
                    });
                }
            }

            enumerator.close(null);
        } catch (error) {
            logError(error, `Oh No Wallpaper failed to scan cache ${cacheDir}`);
            return;
        }

        entries.sort((left, right) => right.modified - left.modified);
        for (const entry of entries.slice(MAX_CACHE_FILES)) {
            try {
                Gio.File.new_for_path(entry.path).delete(null);
            } catch (error) {
                logError(error, `Oh No Wallpaper failed to prune ${entry.path}`);
            }
        }
    }

    _fetchWallhaven() {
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
                this._queueRefresh();
        };

        this._wallhavenDownloadInProgress = true;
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
        const message = Soup.Message.new('GET', this._wallhavenSearchUrl(job));
        const apiKey = this._settings.get_string('wallhaven-api-key');

        if (apiKey)
            message.request_headers.append('X-API-Key', apiKey);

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
    }

    _downloadWallhavenImage(url, directory, finish) {
        const message = Soup.Message.new('GET', url);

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

    _wallhavenSearchUrl(job) {
        const params = {
            q: job.query,
            categories: this._settings.get_string('wallhaven-categories'),
            purity: this._settings.get_string('wallhaven-purity'),
            sorting: this._settings.get_string('wallhaven-sorting'),
            atleast: job.atleast,
            page: String(Math.max(1, Math.floor(Math.random() * 10) + 1)),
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
