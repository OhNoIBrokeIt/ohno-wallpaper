// Preferences process only: sized decoding, cancellation, and stale-result protection.
import Gtk from 'gi://Gtk?version=4.0';
import Gdk from 'gi://Gdk?version=4.0';
import GdkPixbuf from 'gi://GdkPixbuf';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

export class ImagePreview {
    constructor(width, height, description) {
        this.picture = new Gtk.Picture({can_shrink: true, content_fit: Gtk.ContentFit.COVER,
            alternative_text: description, hexpand: true, vexpand: true});
        this.width = width; this.height = height;
        this.path = null; this.generation = 0; this.closed = false;
    }
    async setPath(path) {
        if (this.closed || this.path === path) return;
        this.path = path; const version = ++this.generation;
        this.cancel?.cancel(); this.cancel = new Gio.Cancellable();
        const cancel = this.cancel;
        this.picture.paintable = null;
        this.picture.tooltip_text = path || 'No current wallpaper';
        if (!path) return;
        let stream;
        try {
            const file = Gio.File.new_for_path(path);
            stream = await new Promise((resolve, reject) => file.read_async(GLib.PRIORITY_DEFAULT_IDLE, cancel,
                (f, r) => { try { resolve(f.read_finish(r)); } catch (e) { reject(e); } }));
            const pixbuf = await new Promise((resolve, reject) => GdkPixbuf.Pixbuf.new_from_stream_at_scale_async(
                stream, this.width, this.height, true, cancel, (_o, r) => {
                    try { resolve(GdkPixbuf.Pixbuf.new_from_stream_finish(r)); } catch (e) { reject(e); }
                }));
            if (!this.closed && version === this.generation) this.picture.paintable = Gdk.Texture.new_for_pixbuf(pixbuf);
        } catch {
            if (!this.closed && version === this.generation) this.picture.tooltip_text = 'Wallpaper preview unavailable';
        } finally { stream?.close_async(GLib.PRIORITY_DEFAULT_IDLE, null, () => {}); }
    }
    destroy() {
        this.closed = true; this.generation++; this.cancel?.cancel();
    }
}
