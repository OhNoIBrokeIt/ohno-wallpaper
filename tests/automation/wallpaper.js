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
    let scans = 0;

    extension._listImages = async (_path, _depth, visited) => {
        scans++;
        visited.add(directory);
        await Scripting.sleep(100);
        return [`${directory}/one.jpg`];
    };
    extension._watchDirectories = () => [];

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

    try {
        const path = await extension._sendDownloadRequest(
            responseMessage(200, 'image/jpeg', payload.length),
            'https://w.wallhaven.cc/full/ab/wallhaven-ab12cd.jpg?token=test',
            directory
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
                directory
            );
        } catch (_error) {
            rejected = true;
        }
        check(rejected, 'non-image Wallhaven response was accepted', failures);
        check(!directoryEntries(directory).some(name => name.endsWith('.part')),
            'rejected Wallhaven response left a partial file behind', failures);
    } finally {
        extension._session = oldSession;
        try {
            for (const name of directoryEntries(directory))
                Gio.File.new_for_path(`${directory}/${name}`).delete(null);
            Gio.File.new_for_path(directory).delete(null);
        } catch (_error) {
            // A failure before directory creation leaves nothing to clean up.
        }
    }
}

export async function run() {
    const failures = [];
    const extension = await extensionInstance();

    await verifySingleFlightScan(extension, failures);
    verifyActorReuseAndIdentity(extension, failures);
    await verifyStreamingDownload(extension, failures);

    if (failures.length > 0)
        throw new Error(`Oh No Wallpaper regression failures:\n- ${failures.join('\n- ')}`);
}
