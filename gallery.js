import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Gdk from 'gi://Gdk?version=4.0';
import GdkPixbuf from 'gi://GdkPixbuf';

export function expandPath(path) {
    return path === '~' ? GLib.get_home_dir() : path.startsWith('~/') ? `${GLib.get_home_dir()}/${path.slice(2)}` : path;
}
export async function listGalleryImages(directory, {recursive = true, limit = 120, cancellable = null} = {}) {
    const paths = [], queue = [{path: expandPath(directory), depth: 0}];
    let visited = 0, truncated = false;
    while (queue.length && visited++ < 64) {
        const {path, depth} = queue.shift();
        const file = Gio.File.new_for_path(path);
        const enumerator = await new Promise((resolve, reject) => file.enumerate_children_async(
            'standard::name,standard::type', Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS,
            GLib.PRIORITY_DEFAULT_IDLE, cancellable, (f, r) => {
                try { resolve(f.enumerate_children_finish(r)); } catch (e) { reject(e); }
            }));
        try {
            let entries;
            do {
                entries = await new Promise((resolve, reject) => enumerator.next_files_async(40,
                    GLib.PRIORITY_DEFAULT_IDLE, cancellable, (e, r) => {
                        try { resolve(e.next_files_finish(r)); } catch (error) { reject(error); }
                    }));
                for (const entry of entries) {
                    const name = entry.get_name();
                    if (entry.get_file_type() === Gio.FileType.DIRECTORY && recursive && depth < 6 && queue.length < 64)
                        queue.push({path: `${path}/${name}`, depth: depth + 1});
                    else if (entry.get_file_type() === Gio.FileType.REGULAR && /\.(png|jpe?g|webp)$/i.test(name)) {
                        paths.push(`${path}/${name}`);
                        if (paths.length >= limit) { truncated = true; break; }
                    }
                }
                if (truncated) break;
            } while (entries.length);
        } finally { enumerator.close_async(GLib.PRIORITY_DEFAULT_IDLE, null, () => {}); }
        if (truncated) break;
    }
    return {paths: paths.sort((a, b) => a.localeCompare(b)), truncated: truncated || queue.length > 0};
}

// Decode at thumbnail size in the preferences process, never in Shell.
export async function imageTexture(path, width, height, cancellable) {
    const file = Gio.File.new_for_path(path);
    const stream = await new Promise((resolve, reject) => file.read_async(GLib.PRIORITY_DEFAULT_IDLE,
        cancellable, (f, r) => { try { resolve(f.read_finish(r)); } catch (e) { reject(e); } }));
    try {
        const pixbuf = await new Promise((resolve, reject) => GdkPixbuf.Pixbuf.new_from_stream_at_scale_async(
            stream, width, height, true, cancellable, (_o, r) => {
                try { resolve(GdkPixbuf.Pixbuf.new_from_stream_finish(r)); } catch (e) { reject(e); }
            }));
        return Gdk.Texture.new_for_pixbuf(pixbuf);
    } finally { stream.close_async(GLib.PRIORITY_DEFAULT_IDLE, null, () => {}); }
}
