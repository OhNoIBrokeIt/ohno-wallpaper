// Native preferences UI shared by the two independently installable extensions.
// This module runs in the preferences process only.
import Adw from 'gi://Adw';
import Gtk from 'gi://Gtk?version=4.0';
import Gio from 'gi://Gio';
import Gdk from 'gi://Gdk?version=4.0';

export class PreferencesShell {
    constructor(window, title) {
        this.window = window;
        this.cancellable = new Gio.Cancellable();
        this.signals = [];
        this.cleanups = [];
        this.closed = false;
        this.pages = new Map();
        window.title = title;
        window.set_default_size(1120, 900);
        window.search_enabled = false;
        window.add_css_class('ohno-preferences');
        const page = new Adw.PreferencesPage();
        const group = new Adw.PreferencesGroup();
        const body = new Gtk.Box({spacing: 0, height_request: 720, width_request: 1000, hexpand: true, vexpand: true});
        this.stack = new Gtk.Stack({hexpand: true, vexpand: true, transition_type: Gtk.StackTransitionType.NONE});
        this.sidebar = new Gtk.ListBox({selection_mode: Gtk.SelectionMode.SINGLE, width_request: 172, valign: Gtk.Align.FILL});
        this.sidebar.add_css_class('navigation-sidebar');
        this.sidebar.connect('row-selected', (_list, row) => {
            if (row?.pageId) this.stack.set_visible_child_name(row.pageId);
        });
        body.append(this.sidebar);
        body.append(new Gtk.Separator({orientation: Gtk.Orientation.VERTICAL}));
        body.append(this.stack);
        group.add(body); page.add(group); window.add(page);
        const css = new Gtk.CssProvider();
        css.load_from_string(`
            .ohno-preferences .navigation-sidebar {padding: 10px 6px; background: alpha(@window_fg_color, .025);}
            .ohno-preferences .navigation-sidebar row {padding: 10px; border-radius: 9px; margin-bottom: 3px;}
            .ohno-preferences .navigation-sidebar row:selected {background: alpha(@accent_bg_color, .16); color: @accent_color;}
            .ohno-preferences .wallpaper-tile {padding: 4px; border-radius: 10px;}
            .ohno-preferences .wallpaper-tile.selected {outline: 2px solid @accent_bg_color; outline-offset: -2px;}
            .ohno-preferences .desktop-preview {border-radius: 14px; background: alpha(@window_fg_color, .05);}
            .ohno-preferences .display-canvas {background: alpha(@window_fg_color, .025); border-radius: 14px;}
            .ohno-preferences .display-screen {padding: 0; min-width: 0; min-height: 0; border: 2px solid alpha(@window_fg_color, .22); border-radius: 9px; background: @window_bg_color;}
            .ohno-preferences .display-screen.selected {border-color: @accent_bg_color; box-shadow: 0 0 0 2px alpha(@accent_bg_color, .22);}
            .ohno-preferences .display-caption {background: alpha(black, .7); color: white; padding: 7px; font-size: 12px; font-weight: bold;}
            .ohno-preferences .display-card {padding: 12px; border-radius: 10px;}
            .ohno-preferences .display-card.selected {background: alpha(@accent_bg_color, .14);}
            .ohno-preferences .palette-swatch {min-width: 23px; min-height: 23px; border-radius: 24px; margin: 3px;}
            .ohno-preferences .status-success {color: @success_color;}
            .ohno-preferences .status-warning {color: @warning_color;}
            .ohno-preferences .status-error {color: @error_color;}
        `);
        Gtk.StyleContext.add_provider_for_display(Gdk.Display.get_default(), css, Gtk.STYLE_PROVIDER_PRIORITY_APPLICATION);
        this.cleanups.push(() => Gtk.StyleContext.remove_provider_for_display(Gdk.Display.get_default(), css));
        window.connect('close-request', () => { this.destroy(); return false; });
    }
    addPage(id, title, icon, widget) {
        // PreferencesPage defaults to a narrow form. Let galleries use the available width.
        const widen = parent => {
            if (parent instanceof Adw.Clamp) { parent.maximum_size = 1000; parent.tightening_threshold = 900; }
            for (let child = parent.get_first_child(); child; child = child.get_next_sibling()) widen(child);
        };
        widen(widget);
        const row = new Gtk.ListBoxRow();
        row.pageId = id;
        const box = new Gtk.Box({spacing: 10});
        box.append(new Gtk.Image({icon_name: icon, pixel_size: 16}));
        box.append(new Gtk.Label({label: title, xalign: 0, hexpand: true}));
        row.set_child(box); this.sidebar.append(row);
        this.stack.add_named(widget, id); this.pages.set(id, widget);
        if (this.pages.size === 1) this.sidebar.select_row(row);
    }
    select(id) {
        for (let row = this.sidebar.get_first_child(); row; row = row.get_next_sibling())
            if (row.pageId === id) this.sidebar.select_row(row);
    }
    watch(settings, key, callback) {
        this.signals.push([settings, settings.connect(`changed::${key}`, () => { if (!this.closed) callback(); })]);
    }
    connect(object, signal, callback) {
        this.signals.push([object, object.connect(signal, (...args) => { if (!this.closed) callback(...args); })]);
    }
    destroy() {
        if (this.closed) return;
        this.closed = true;
        this.cancellable.cancel();
        for (const [object, id] of this.signals.splice(0)) object.disconnect(id);
        for (const cleanup of this.cleanups.splice(0)) cleanup();
    }
}
export function page(title, description) {
    const p = new Adw.PreferencesPage();
    const group = new Adw.PreferencesGroup({title, description});
    p.add(group);
    return {page: p, group};
}
export function row(title, subtitle = '') {
    return new Adw.ActionRow({title, subtitle, use_markup: false});
}
export function button(label, action, {icon = null, primary = false} = {}) {
    const b = new Gtk.Button(icon ? {icon_name: icon, tooltip_text: label, valign: Gtk.Align.CENTER} : {label, valign: Gtk.Align.CENTER});
    if (primary) b.add_css_class('suggested-action');
    b.connect('clicked', action); return b;
}
export function switchRow(group, settings, key, title, subtitle = '') {
    const r = new Adw.SwitchRow({title, subtitle, use_markup: false});
    settings.bind(key, r, 'active', Gio.SettingsBindFlags.DEFAULT); group.add(r); return r;
}
export function comboRow(shell, group, settings, key, title, options, subtitle = '') {
    const r = new Adw.ComboRow({title, subtitle, use_markup: false, model: Gtk.StringList.new(options.map(x => x[1]))});
    let syncing = false;
    const refresh = () => { syncing = true; r.selected = Math.max(0, options.findIndex(x => x[0] === settings.get_string(key))); syncing = false; };
    r.connect('notify::selected', () => { if (!syncing && options[r.selected]) settings.set_string(key, options[r.selected][0]); });
    shell.watch(settings, key, refresh); refresh(); group.add(r); return r;
}
export function parseState(settings, key, fallback = {}) {
    try { return JSON.parse(settings.get_string(key)); } catch { return fallback; }
}
