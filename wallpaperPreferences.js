// Public preferences API. Never imports the Shell engine.
import Adw from 'gi://Adw';
import Gtk from 'gi://Gtk?version=4.0';
import Gdk from 'gi://Gdk?version=4.0';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import {page, row, button, switchRow, comboRow, parseState} from './preferencesShell.js';
import {ImagePreview} from './imagePreview.js';
import {monitorsFromState, fitDisplays} from './displayLayout.js';
import {listGalleryImages, imageTexture, expandPath} from './gallery.js';

export const PREFERENCES_API_VERSION = 1;
const clear = box => { while (box.get_first_child()) box.remove(box.get_first_child()); };
const mapped = (settings, key, monitor) => {
    const values = settings.get_value(key).deep_unpack();
    return values[monitor.connector] ?? values[String(monitor.index)] ?? '';
};
function writeMapped(settings, key, monitor, value) {
    const values = settings.get_value(key).deep_unpack();
    delete values[String(monitor.index)];
    if (value) values[monitor.connector] = value; else delete values[monitor.connector];
    settings.set_value(key, new GLib.Variant('a{ss}', values));
}
export function galleryDirectory(settings, monitor) {
    return mapped(settings, 'monitor-directories', monitor) ||
        (settings.get_boolean('wallhaven-enabled') && mapped(settings, 'wallhaven-directories', monitor)) ||
        settings.get_string('default-directory') ||
        (settings.get_boolean('wallhaven-enabled') && settings.get_string('wallhaven-directory')) || '';
}
function monitors() {
    const model = Gdk.Display.get_default().get_monitors();
    return Array.from({length: model.get_n_items()}, (_, index) => {
        const m = model.get_item(index);
        return {index, connector: m.get_connector() || String(index), name: m.get_model() || `Display ${index + 1}`, geometry: m.get_geometry()};
    });
}
function entry(shell, group, settings, key, title, monitor = null, password = false) {
    const r = password ? new Adw.PasswordEntryRow({title}) : new Adw.EntryRow({title, show_apply_button: true});
    const read = () => monitor ? mapped(settings, key, monitor) : settings.get_string(key);
    const write = () => monitor ? writeMapped(settings, key, monitor, r.text.trim()) : settings.set_string(key, r.text.trim());
    r.text = read();
    if (password) {
        r.connect('entry-activated', write);
        const focus = new Gtk.EventControllerFocus(); focus.connect('leave', write); r.add_controller(focus);
    } else r.connect('apply', write);
    shell.watch(settings, key, () => { if (r.text !== read()) r.text = read(); });
    group.add(r); return r;
}
function folder(shell, group, settings, key, title, monitor = null) {
    const r = row(title);
    const read = () => monitor ? mapped(settings, key, monitor) : settings.get_string(key);
    const write = value => monitor ? writeMapped(settings, key, monitor, value) : settings.set_string(key, value);
    const refresh = () => r.subtitle = read() || (monitor ? 'Use the default folder' : 'No folder selected');
    r.subtitle_lines = 2;
    r.add_suffix(button('Choose folder', () => {
        const dialog = new Gtk.FileDialog({title});
        if (read()) dialog.initial_folder = Gio.File.new_for_path(expandPath(read()));
        dialog.select_folder(shell.window, shell.cancellable, (d, result) => {
            try { const selected = d.select_folder_finish(result); if (!shell.closed && selected?.get_path()) write(selected.get_path()); }
            catch { /* dismissal leaves the current folder unchanged */ }
        });
    }, {icon: 'folder-open-symbolic'}));
    r.add_suffix(button('Use default / clear folder', () => write(''), {icon: 'edit-clear-symbolic'}));
    shell.watch(settings, key, refresh); refresh(); group.add(r); return r;
}
function spin(group, settings, key, title, maximum, subtitle) {
    const r = new Adw.SpinRow({title, subtitle, use_markup: false,
        adjustment: new Gtk.Adjustment({lower: 0, upper: maximum, step_increment: 5, page_increment: 30})});
    settings.bind(key, r, 'value', Gio.SettingsBindFlags.DEFAULT); group.add(r); return r;
}
function bits(shell, group, settings, key, title, labels) {
    const r = row(title), box = new Gtk.Box({css_classes: ['linked'], valign: Gtk.Align.CENTER});
    let syncing = false;
    const buttons = labels.map(label => new Gtk.ToggleButton({label}));
    const refresh = () => { syncing = true; buttons.forEach((b, i) => b.active = settings.get_string(key)[i] === '1'); syncing = false; };
    for (const b of buttons) {
        box.append(b); b.connect('toggled', () => {
            if (syncing) return;
            if (!buttons.some(x => x.active)) { refresh(); return; }
            settings.set_string(key, buttons.map(x => x.active ? '1' : '0').join(''));
        });
    }
    shell.watch(settings, key, refresh); refresh(); r.add_suffix(box); group.add(r);
}
function shortcut(shell, group, settings, key, title) {
    const r = row(title), label = new Gtk.ShortcutLabel({valign: Gtk.Align.CENTER, disabled_text: 'Disabled'});
    const refresh = () => label.accelerator = settings.get_strv(key)[0] || '';
    shell.watch(settings, key, refresh); refresh(); r.add_suffix(label);
    r.add_suffix(button('Record shortcut', () => {
        const dialog = new Adw.Window({title, transient_for: shell.window, modal: true, default_width: 420, default_height: 220});
        const box = new Gtk.Box({orientation: Gtk.Orientation.VERTICAL, spacing: 18, margin_top: 28, margin_bottom: 28, margin_start: 28, margin_end: 28});
        const hint = new Gtk.Label({label: 'Press a shortcut with Ctrl, Alt, or Super.\nEscape cancels. Backspace disables.', wrap: true});
        box.append(hint); box.append(button('Cancel', () => dialog.close())); dialog.content = box;
        const controller = new Gtk.EventControllerKey();
        controller.connect('key-pressed', (_c, keyval, _keycode, state) => {
            if (keyval === Gdk.KEY_Escape) { dialog.close(); return true; }
            if (keyval === Gdk.KEY_BackSpace) { settings.set_strv(key, []); dialog.close(); return true; }
            const mods = state & Gtk.accelerator_get_default_mod_mask();
            if (!Gtk.accelerator_valid(keyval, mods) || !(mods & (Gdk.ModifierType.CONTROL_MASK | Gdk.ModifierType.ALT_MASK | Gdk.ModifierType.SUPER_MASK))) return true;
            const accelerator = Gtk.accelerator_name(keyval, mods);
            if (['wallpaper-next', 'wallpaper-previous', 'wallpaper-ban'].some(k => k !== key && settings.get_strv(k).includes(accelerator))) {
                hint.label = 'That shortcut is already used by another wallpaper action.'; return true;
            }
            settings.set_strv(key, [accelerator]); dialog.close(); return true;
        });
        dialog.add_controller(controller); dialog.present();
    }, {icon: 'document-edit-symbolic'}));
    group.add(r); return label;
}

export function addWallpaperPages(shell, settings, options = {}) {
    let displays = options.monitors ?? monitors();
    let selectedMonitor = displays[0] ?? null, selectedPath = '', generation = 0, previewGeneration = 0, galleryCancel = null;
    let library = [], shown = 24;
    let refreshDownloadDisplays = () => {};
    const controls = [];
    const request = (action, extra = {}) => {
        if (settings.get_int('ui-api-version') !== 1) return;
        settings.set_string('ui-request', JSON.stringify({id: GLib.uuid_string_random(), action, monitor: selectedMonitor?.connector, ...extra}));
    };
    const gallery = page('Wallpapers', 'Choose a display, then pick the image you want to see.');
    const galleryContent = new Gtk.Box({orientation: Gtk.Orientation.VERTICAL, spacing: 12});
    gallery.group.add(galleryContent);
    const target = new Adw.ComboRow({title: 'Display', use_markup: false}); galleryContent.append(target);
    const preview = new Gtk.Picture({height_request: 210, can_shrink: true, content_fit: Gtk.ContentFit.CONTAIN, alternative_text: 'Current wallpaper'}); galleryContent.append(preview);
    const current = row('Current wallpaper'); current.subtitle_lines = 2; current.title_lines = 1; galleryContent.append(current);
    const actions = new Gtk.Box({spacing: 8, margin_top: 10, margin_bottom: 10});
    for (const [label, action] of [['Previous', 'previous'], ['Next', 'next'], ['Exclude current', 'exclude']]) {
        const b = button(label, () => request(action)); actions.append(b); controls.push(b);
    }
    const apply = button('Apply selected', () => request('apply', {path: selectedPath}), {primary: true});
    apply.sensitive = false; actions.append(apply); galleryContent.append(actions);
    const status = row('Ready'); status.subtitle_lines = 3; galleryContent.append(status);
    const libraryGroup = new Adw.PreferencesGroup({title: 'Your library'}); gallery.page.add(libraryGroup);
    const location = row('Wallpaper folder'); location.subtitle_lines = 2;
    location.add_suffix(button('Refresh library', () => loadGallery(), {icon: 'view-refresh-symbolic'})); libraryGroup.add(location);
    const tiles = new Gtk.FlowBox({selection_mode: Gtk.SelectionMode.NONE, column_spacing: 8, row_spacing: 8, min_children_per_line: 3, max_children_per_line: 3, homogeneous: true}); libraryGroup.add(tiles);
    const more = button('Show more', () => { shown += 24; renderTiles(); }); libraryGroup.add(more);
    const updateApply = () => apply.sensitive = !!selectedMonitor && !!selectedPath && settings.get_int('ui-api-version') === 1;
    const updateStatus = () => {
        const s = parseState(settings, 'ui-status'), reason = settings.get_string('effective-pause-reason'), ready = settings.get_int('ui-api-version') === 1;
        status.title = !ready ? 'Wallpaper engine is not ready' : reason ? 'Wallpaper changes paused' : s.state === 'failed' ? 'Action needs attention' : s.state === 'working' ? 'Working…' : 'Ready';
        status.subtitle = !ready ? 'Enable Oh No Wallpaper. After an update, log out and back in to activate the new engine.' : reason ? `${reason}. Your latest choice will apply when the pause ends.` : s.message || 'Changes apply to the selected display.';
        controls.forEach(b => b.sensitive = ready && !!selectedMonitor); updateApply();
    };
    const updateCurrent = async () => {
        const version = ++previewGeneration, path = selectedMonitor ? mapped(settings, 'current-wallpapers', selectedMonitor) : '';
        current.title = path ? GLib.path_get_basename(path) : 'No wallpaper saved for this display';
        current.subtitle = path ? `${selectedMonitor.name} · ${selectedMonitor.connector}` : 'Choose a wallpaper from your library.';
        preview.paintable = null; preview.visible = !!path;
        if (path) try {
            const texture = await imageTexture(path, 850, 240, shell.cancellable);
            if (!shell.closed && version === previewGeneration) preview.paintable = texture;
        } catch { if (!shell.closed && version === previewGeneration) current.subtitle = 'Preview unavailable. Choose another image or check its folder.'; }
    };
    const renderTiles = async () => {
        const version = ++generation;
        galleryCancel?.cancel(); galleryCancel = new Gio.Cancellable(); const cancellable = galleryCancel;
        clear(tiles); more.visible = shown < library.length;
        const pending = library.slice(0, shown).map(path => {
            const picture = new Gtk.Picture({height_request: 100, width_request: 170, can_shrink: true, content_fit: Gtk.ContentFit.COVER, alternative_text: GLib.path_get_basename(path)});
            const box = new Gtk.Box({orientation: Gtk.Orientation.VERTICAL, spacing: 6}); box.append(picture);
            box.append(new Gtk.Label({label: GLib.path_get_basename(path), ellipsize: 3, max_width_chars: 22, tooltip_text: path}));
            const b = button('', () => {
                selectedPath = path; updateApply();
                for (let child = tiles.get_first_child(); child; child = child.get_next_sibling()) child.get_child().remove_css_class('selected');
                b.add_css_class('selected');
            });
            b.sensitive = false;
            b.set_child(box); b.add_css_class('wallpaper-tile'); if (path === selectedPath) b.add_css_class('selected'); tiles.insert(b, -1);
            return {path, picture, b};
        });
        // At most two thumbnail decoders, with 24 images initially and 120 listed maximum.
        const decode = async () => {
            while (pending.length && !shell.closed && version === generation) {
                const {path, picture, b} = pending.shift();
                try { const texture = await imageTexture(path, 300, 150, cancellable); if (!shell.closed && version === generation) { picture.paintable = texture; b.sensitive = true; } } catch { /* Keep the readable file name on errors. */ }
            }
        };
        await Promise.all([decode(), decode()]);
    };
    const loadGallery = async () => {
        const version = ++generation;
        galleryCancel?.cancel(); galleryCancel = new Gio.Cancellable();
        const directory = selectedMonitor ? galleryDirectory(settings, selectedMonitor) : '';
        selectedPath = ''; updateApply(); clear(tiles); more.visible = false;
        location.subtitle = directory || 'Choose a folder on the Displays page.';
        libraryGroup.description = directory ? 'Loading images…' : 'Your local images stay on your computer.';
        if (!directory) return;
        try {
            const result = await listGalleryImages(directory, {recursive: settings.get_boolean('recursive'), cancellable: galleryCancel});
            if (shell.closed || version !== generation) return;
            library = result.paths; shown = 24;
            libraryGroup.description = library.length ? `${library.length}${result.truncated ? '+' : ''} images · select an image, then Apply selected` : 'No PNG, JPEG, or WebP images found.';
            await renderTiles();
        } catch { if (!shell.closed && version === generation) libraryGroup.description = 'This folder is unavailable. Choose a different folder on the Displays page.'; }
    };
    const displayPage = page('Displays', 'Each display keeps its own folder and wallpaper.');
    const displayMap = new Gtk.Fixed({height_request: 370, halign: Gtk.Align.CENTER, width_request: 720, css_classes: ['display-canvas']}); displayPage.group.add(displayMap);
    const displayPreviews = new Map();
    const disposeDisplays = () => { for (const item of displayPreviews.values()) item.preview.destroy(); displayPreviews.clear(); };
    shell.cleanups.push(disposeDisplays);
    const folders = new Adw.PreferencesGroup({title: 'Folders'}); displayPage.page.add(folders);
    folder(shell, folders, settings, 'default-directory', 'Default wallpaper folder');
    let folderSignals = [];
    const folderScope = Object.create(shell);
    folderScope.watch = (object, key, callback) => folderSignals.push([object, object.connect(`changed::${key}`, callback)]);
    const clearFolderSignals = () => { for (const [object, id] of folderSignals.splice(0)) object.disconnect(id); };
    shell.cleanups.push(clearFolderSignals);
    const perDisplay = new Gtk.Box({orientation: Gtk.Orientation.VERTICAL}); folders.add(perDisplay);
    const updateDisplayImages = () => {
        for (const d of displays) {
            const item = displayPreviews.get(d.connector);
            if (item) item.preview.setPath(mapped(settings, 'current-wallpapers', d));
        }
    };
    const updateDisplaySelection = () => {
        for (const [connector, item] of displayPreviews) {
            if (connector === selectedMonitor?.connector) item.button.add_css_class('selected');
            else item.button.remove_css_class('selected');
        }
    };
    const drawMap = () => {
        disposeDisplays(); clear(displayMap);
        for (const d of fitDisplays(displays)) {
            const primary = d.primary ?? settings.get_string('primary-monitor') === d.connector;
            const title = `${d.name} · ${d.connector}${primary ? ' · Primary' : ''}`;
            const preview = new ImagePreview(720, 400, title);
            const width = Math.max(4, Math.floor(d.rect.width) - 6), height = Math.max(4, Math.floor(d.rect.height) - 6);
            const overlay = new Gtk.Overlay({overflow: Gtk.Overflow.HIDDEN});
            overlay.set_child(new Gtk.Box({width_request: Math.max(1, width - 4), height_request: Math.max(1, height - 4)}));
            overlay.add_overlay(preview.picture);
            const caption = new Gtk.Label({label: `${d.name} · ${d.connector}${primary ? ' · Primary' : ''}`, ellipsize: 3, valign: Gtk.Align.END, css_classes: ['display-caption']});
            overlay.add_overlay(caption);
            const b = button(title, () => {
                target.selected = displays.findIndex(m => m.connector === d.connector);
                updateDisplaySelection();
            });
            b.set_child(overlay); b.set_tooltip_text(`${title} · ${d.resolution || `${Math.round(d.geometry.width)} × ${Math.round(d.geometry.height)}`}`);
            b.add_css_class('display-screen'); b.set_size_request(width, height);
            displayMap.put(b, d.rect.x, d.rect.y);
            displayPreviews.set(d.connector, {preview, button: b, rect: d.rect});
        }
        updateDisplaySelection(); updateDisplayImages();
    };
    const selectDisplay = () => { selectedMonitor = displays[target.selected] ?? null; updateDisplaySelection(); updateCurrent(); loadGallery(); updateStatus(); };
    // Populate after every closure has been initialized.
    target.connect('notify::selected', selectDisplay);
    shell.watch(settings, 'primary-monitor', drawMap);
    const refreshDisplays = () => {
        const connector = selectedMonitor?.connector;
        target.model = Gtk.StringList.new(displays.map(d => `${d.name} · ${d.connector}`)); target.sensitive = displays.length > 0;
        target.selected = Math.max(0, displays.findIndex(d => d.connector === connector));
        clearFolderSignals(); clear(perDisplay);
        for (const d of displays) {
            const g = new Adw.PreferencesGroup({title: `${d.name} · ${d.connector}`});
            folder(folderScope, g, settings, 'monitor-directories', 'Wallpaper folder', d); perDisplay.append(g);
        }
        refreshDownloadDisplays(); drawMap(); selectDisplay();
    };
    if (!options.monitors) {
        let proxy = null, layoutGeneration = 0;
        const readArrangement = () => {
            const generation = ++layoutGeneration;
            if (!proxy) { displays = monitors(); refreshDisplays(); return; }
            proxy.call('GetCurrentState', null, Gio.DBusCallFlags.NONE, 5000, shell.cancellable, (p, result) => {
                try {
                    const state = p.call_finish(result).deepUnpack();
                    if (shell.closed || generation !== layoutGeneration) return;
                    displays = monitorsFromState(state); refreshDisplays();
                } catch { /* Keep the last known arrangement if Mutter is unavailable. */ }
            });
        };
        shell.connect(Gdk.Display.get_default().get_monitors(), 'items-changed', readArrangement);
        Gio.DBusProxy.new_for_bus(Gio.BusType.SESSION, Gio.DBusProxyFlags.DO_NOT_LOAD_PROPERTIES,
            null, 'org.gnome.Mutter.DisplayConfig', '/org/gnome/Mutter/DisplayConfig',
            'org.gnome.Mutter.DisplayConfig', shell.cancellable, (_o, result) => {
                try {
                    const loaded = Gio.DBusProxy.new_for_bus_finish(result);
                    if (shell.closed) return;
                    proxy = loaded;
                    shell.connect(proxy, 'g-signal', (_p, _sender, name) => { if (name === 'MonitorsChanged') readArrangement(); });
                    readArrangement();
                } catch { /* GDK remains a fallback outside GNOME. */ }
            });
    }
    switchRow(folders, settings, 'recursive', 'Include subfolders');
    const rotation = page('Rotation', 'Set the pace and see what is holding a change.');
    switchRow(rotation.group, settings, 'enabled', 'Manage wallpaper');
    switchRow(rotation.group, settings, 'pause-updates', 'Pause wallpaper changes', 'Fullscreen and desktop Performance Mode also pause changes.');
    spin(rotation.group, settings, 'refresh-minutes', 'Rotate every (minutes)', 1440, 'Zero turns automatic rotation off.');
    const schedule = row('Automatic rotation'); rotation.group.add(schedule);
    const refreshSchedule = () => {
        const paused = settings.get_string('effective-pause-reason'), next = Number(settings.get_value('next-rotation-at').deep_unpack());
        schedule.subtitle = !settings.get_boolean('enabled') ? 'Wallpaper management is off.' : paused ? `Paused: ${paused}` : !settings.get_int('refresh-minutes') ? 'Off · change wallpapers manually.' : next ? `Next change: ${GLib.DateTime.new_from_unix_local(next).format('%a %H:%M')}` : 'Waiting for the next rotation to be scheduled.';
    };
    for (const key of ['enabled', 'refresh-minutes', 'next-rotation-at', 'effective-pause-reason']) shell.watch(settings, key, refreshSchedule);
    refreshSchedule();
    const shuffle = button('Shuffle all displays', () => request('shuffle')); controls.push(shuffle); rotation.group.add(shuffle);
    const events = new Adw.PreferencesGroup({title: 'Recent activity'}); rotation.page.add(events);
    const eventBox = new Gtk.Box({orientation: Gtk.Orientation.VERTICAL}); events.add(eventBox);
    const refreshEvents = () => {
        clear(eventBox); const log = parseState(settings, 'activity-log', []);
        for (const event of Array.isArray(log) ? log.slice(0, 12) : []) eventBox.append(row(event.message, GLib.DateTime.new_from_unix_local(event.time)?.format('%a %H:%M') || ''));
        if (!eventBox.get_first_child()) eventBox.append(row('No activity yet', 'Completed actions and errors appear here.'));
    };
    shell.watch(settings, 'activity-log', refreshEvents); refreshEvents();
    const downloads = page('Wallhaven', 'Download new images into your local wallpaper library.');
    switchRow(downloads.group, settings, 'wallhaven-enabled', 'Download from Wallhaven');
    const downloadStatus = row('Download status'); downloads.group.add(downloadStatus);
    const download = button('Download now', () => request('download'), {primary: true}); downloads.group.add(download);
    const downloadConfig = new Adw.PreferencesGroup({title: 'Search and destination'}); downloads.page.add(downloadConfig);
    folder(shell, downloadConfig, settings, 'wallhaven-directory', 'Default download folder');
    entry(shell, downloadConfig, settings, 'wallhaven-query', 'Search query');
    entry(shell, downloadConfig, settings, 'wallhaven-atleast', 'Minimum resolution · e.g. 3840x2160');
    comboRow(shell, downloadConfig, settings, 'wallhaven-sorting', 'Sort by', ['random', 'date_added', 'relevance', 'views', 'favorites', 'toplist'].map(x => [x, x.replace('_', ' ')]));
    bits(shell, downloadConfig, settings, 'wallhaven-categories', 'Categories', ['General', 'Anime', 'People']);
    bits(shell, downloadConfig, settings, 'wallhaven-purity', 'Content', ['SFW', 'Sketchy', 'NSFW']);
    const password = entry(shell, downloadConfig, settings, 'wallhaven-api-key', 'API key · optional', null, true);
    password.set_tooltip_text('Press Enter to save. Stored in your local desktop settings.');
    spin(downloadConfig, settings, 'wallhaven-refresh-minutes', 'Download every (minutes)', 1440, 'Zero turns automatic downloads off. Download now remains available.');
    spin(downloadConfig, settings, 'wallhaven-keep', 'Downloads to keep per folder', 10000, 'Older owned downloads are deleted automatically. Zero keeps every download.');
    const downloadDisplays = new Gtk.Box({orientation: Gtk.Orientation.VERTICAL}); downloadConfig.add(downloadDisplays);
    refreshDownloadDisplays = () => {
        clear(downloadDisplays);
        for (const d of displays) {
        const expander = new Adw.ExpanderRow({title: `${d.name} · ${d.connector}`, subtitle: 'Optional overrides for this display', use_markup: false});
        const g = new Adw.PreferencesGroup();
        folder(folderScope, g, settings, 'wallhaven-directories', 'Download folder', d);
        entry(folderScope, g, settings, 'wallhaven-queries', 'Search query', d);
        entry(folderScope, g, settings, 'wallhaven-atleasts', 'Minimum resolution', d);
        expander.add_row(g); downloadDisplays.append(expander);
    }
    };
    const refreshDownloads = () => {
        const enabled = settings.get_boolean('wallhaven-enabled'), s = parseState(settings, 'download-status');
        downloadConfig.sensitive = enabled; download.sensitive = enabled && settings.get_int('ui-api-version') === 1 && s.state !== 'working';
        downloadStatus.subtitle = !enabled ? 'Off · your existing local images remain available.' : s.message || 'Ready when you are.';
    };
    for (const key of ['wallhaven-enabled', 'download-status', 'ui-api-version']) shell.watch(settings, key, refreshDownloads);
    refreshDownloads();
    const shortcuts = page('Shortcuts', 'These actions affect the display under your pointer.');
    const shortcutLabels = [shortcut(shell, shortcuts.group, settings, 'wallpaper-next', 'Next wallpaper'), shortcut(shell, shortcuts.group, settings, 'wallpaper-previous', 'Previous wallpaper'), shortcut(shell, shortcuts.group, settings, 'wallpaper-ban', 'Exclude current wallpaper')];
    const excluded = new Adw.PreferencesGroup({title: 'Excluded images', description: 'Excluding an image keeps its file. Restore it here to allow it in rotation again.'}); shortcuts.page.add(excluded);
    const exclusions = new Gtk.Box({orientation: Gtk.Orientation.VERTICAL}); excluded.add(exclusions);
    const refreshExcluded = () => {
        clear(exclusions);
        for (const name of settings.get_strv('banned-images')) {
            const r = row(name); r.title_lines = 1; r.add_suffix(button('Restore', () => request('restore', {name}))); exclusions.append(r);
        }
        if (!exclusions.get_first_child()) exclusions.append(row('No excluded images'));
    };
    shell.watch(settings, 'banned-images', refreshExcluded); refreshExcluded();
    for (const [id, title, icon, p] of [
        ['wallpapers', 'Wallpapers', 'preferences-desktop-wallpaper-symbolic', gallery.page],
        ['displays', 'Displays', 'video-display-symbolic', displayPage.page],
        ['rotation', 'Rotation', 'view-refresh-symbolic', rotation.page],
        ['wallhaven', 'Wallhaven', 'folder-download-symbolic', downloads.page],
        ['shortcuts', 'Shortcuts', 'preferences-desktop-keyboard-shortcuts-symbolic', shortcuts.page],
    ]) shell.addPage(id, title, icon, p);
    for (const key of ['ui-status', 'effective-pause-reason', 'ui-api-version']) shell.watch(settings, key, updateStatus);
    shell.watch(settings, 'current-wallpapers', () => { updateCurrent(); updateDisplayImages(); });
    for (const key of ['monitor-directories', 'default-directory', 'wallhaven-directory', 'wallhaven-directories', 'wallhaven-enabled', 'recursive']) shell.watch(settings, key, loadGallery);
    shell.cleanups.push(() => { generation++; previewGeneration++; galleryCancel?.cancel(); });
    refreshDisplays(); updateStatus();
    return {displayPreviews, displayMap, target, preview, apply, status, password, shortcutLabels, downloadConfig, tiles};
}
