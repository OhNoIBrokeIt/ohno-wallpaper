#!/usr/bin/env gjs

const {GdkPixbuf, Gio, GLib} = imports.gi;
const ByteArray = imports.byteArray;

function monitorBounds(monitors) {
    const rectangles = monitors.map(item => item.monitor);
    const minX = Math.min(...rectangles.map(monitor => monitor.x));
    const minY = Math.min(...rectangles.map(monitor => monitor.y));
    const maxX = Math.max(...rectangles.map(monitor => monitor.x + monitor.width));
    const maxY = Math.max(...rectangles.map(monitor => monitor.y + monitor.height));

    return {
        x: minX,
        y: minY,
        width: maxX - minX,
        height: maxY - minY,
    };
}

function paintMonitor(canvas, sourcePath, monitor, bounds) {
    const source = GdkPixbuf.Pixbuf.new_from_file(sourcePath);
    const scale = Math.max(
        monitor.width / source.get_width(),
        monitor.height / source.get_height()
    );
    const scaledWidth = Math.max(1, Math.ceil(source.get_width() * scale));
    const scaledHeight = Math.max(1, Math.ceil(source.get_height() * scale));
    const scaled = source.scale_simple(scaledWidth, scaledHeight, GdkPixbuf.InterpType.HYPER);
    const cropX = Math.max(0, Math.floor((scaledWidth - monitor.width) / 2));
    const cropY = Math.max(0, Math.floor((scaledHeight - monitor.height) / 2));
    const targetX = monitor.x - bounds.x;
    const targetY = monitor.y - bounds.y;

    scaled.copy_area(
        cropX,
        cropY,
        monitor.width,
        monitor.height,
        canvas,
        targetX,
        targetY
    );
}

function pruneCache(cacheDir, maxCacheFiles) {
    const file = Gio.File.new_for_path(cacheDir);
    const entries = [];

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

    entries.sort((left, right) => right.modified - left.modified);
    for (const entry of entries.slice(maxCacheFiles))
        Gio.File.new_for_path(entry.path).delete(null);
}

function readJob(path) {
    const [, contents] = GLib.file_get_contents(path);
    return JSON.parse(ByteArray.toString(contents));
}

function compose(job) {
    const bounds = monitorBounds(job.monitors);
    const canvas = GdkPixbuf.Pixbuf.new(
        GdkPixbuf.Colorspace.RGB,
        true,
        8,
        bounds.width,
        bounds.height
    );

    canvas.fill(0x000000ff);

    for (const item of job.monitors)
        paintMonitor(canvas, item.sourcePath, item.monitor, bounds);

    GLib.mkdir_with_parents(job.cacheDir, 0o755);

    const outputPath = GLib.build_filenamev([
        job.cacheDir,
        `current-${Date.now()}.png`,
    ]);

    canvas.savev(outputPath, 'png', [], []);
    pruneCache(job.cacheDir, job.maxCacheFiles);

    return outputPath;
}

try {
    if (ARGV.length !== 1)
        throw new Error('Usage: compose-worker.js JOB_JSON_PATH');

    print(compose(readJob(ARGV[0])));
} catch (error) {
    printerr(`Oh No Wallpaper compose worker failed: ${error}`);
    imports.system.exit(1);
}
