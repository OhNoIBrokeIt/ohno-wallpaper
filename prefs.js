import Adw from 'gi://Adw';
import Gdk from 'gi://Gdk?version=4.0';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk';

import {ExtensionPreferences} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

function addSwitch(group, settings, key, title, subtitle = null) {
    const row = new Adw.SwitchRow({title, subtitle});
    settings.bind(key, row, 'active', Gio.SettingsBindFlags.DEFAULT);
    group.add(row);
}

// Entries commit on Enter/apply instead of per keystroke: every write lands
// in dconf, and render-affecting keys queue work in the shell each time.
function addEntry(group, settings, key, title, subtitle = null) {
    const row = new Adw.EntryRow({title, show_apply_button: true});
    if (subtitle)
        row.set_tooltip_text(subtitle);

    const refresh = () => {
        if (row.text !== settings.get_string(key))
            row.text = settings.get_string(key);
    };

    row.connect('apply', () => {
        settings.set_string(key, row.text);
    });
    settings.connect(`changed::${key}`, refresh);

    refresh();
    group.add(row);
}

function addMappedEntry(group, settings, mapKey, monitor, title, subtitle = null) {
    const primaryKey = monitor.connector || String(monitor.index);
    const fallbackKey = String(monitor.index);
    const row = new Adw.EntryRow({
        title: `${monitor.label} ${title}`,
        show_apply_button: true,
    });

    if (subtitle)
        row.set_tooltip_text(subtitle);

    const currentValue = () => {
        const values = settings.get_value(mapKey).deep_unpack();
        return values[primaryKey] ?? values[fallbackKey] ?? '';
    };
    const refresh = () => {
        if (row.text !== currentValue())
            row.text = currentValue();
    };

    row.connect('apply', () => {
        const values = settings.get_value(mapKey).deep_unpack();
        const value = row.text.trim();

        if (value)
            values[primaryKey] = value;
        else
            delete values[primaryKey];

        if (primaryKey !== fallbackKey)
            delete values[fallbackKey];

        settings.set_value(mapKey, new GLib.Variant('a{ss}', values));
    });
    settings.connect(`changed::${mapKey}`, refresh);

    refresh();
    group.add(row);
}

function addSpin(group, settings, key, title, lower, upper, step, subtitle = null) {
    const row = new Adw.SpinRow({
        title,
        subtitle,
        adjustment: new Gtk.Adjustment({
            lower,
            upper,
            step_increment: step,
            page_increment: step * 5,
        }),
    });

    settings.bind(key, row, 'value', Gio.SettingsBindFlags.DEFAULT);
    group.add(row);
}

function addCombo(group, settings, key, title, options, subtitle = null) {
    const row = new Adw.ComboRow({
        title,
        subtitle,
        model: Gtk.StringList.new(options),
    });

    const refresh = () => {
        const index = options.indexOf(settings.get_string(key));
        if (index >= 0 && row.selected !== index)
            row.selected = index;
    };

    row.connect('notify::selected', () => {
        const value = options[row.selected];
        if (value && settings.get_string(key) !== value)
            settings.set_string(key, value);
    });
    settings.connect(`changed::${key}`, refresh);

    refresh();
    group.add(row);
}

// Wallhaven bit-field settings ('111' = all three flags on) rendered as a
// linked toggle group so the format can't be mistyped.
function addBitfield(group, settings, key, title, labels, subtitle = null) {
    const row = new Adw.ActionRow({title, subtitle});
    const box = new Gtk.Box({
        valign: Gtk.Align.CENTER,
        css_classes: ['linked'],
    });
    const buttons = labels.map(label => new Gtk.ToggleButton({label}));
    let refreshing = false;

    const refresh = () => {
        const bits = settings.get_string(key).padEnd(labels.length, '0');
        refreshing = true;
        buttons.forEach((button, index) => {
            button.active = bits[index] === '1';
        });
        refreshing = false;
    };
    const write = () => {
        if (refreshing)
            return;

        const bits = buttons.map(button => (button.active ? '1' : '0')).join('');
        if (bits !== settings.get_string(key))
            settings.set_string(key, bits);
    };

    for (const button of buttons) {
        button.connect('toggled', write);
        box.append(button);
    }

    settings.connect(`changed::${key}`, refresh);
    refresh();
    row.add_suffix(box);
    group.add(row);
}

function addButton(group, title, subtitle, iconName, callback) {
    const button = new Gtk.Button({
        icon_name: iconName,
        valign: Gtk.Align.CENTER,
    });
    const row = new Adw.ActionRow({
        title,
        subtitle,
        activatable_widget: button,
    });

    button.connect('clicked', callback);
    row.add_suffix(button);
    group.add(row);
}

function monitorLabel(monitor, index) {
    const connector = monitor.get_connector?.() || String(index);
    const description = monitor.get_description?.();
    const manufacturer = monitor.get_manufacturer?.();
    const model = monitor.get_model?.();
    const name = description || [manufacturer, model].filter(Boolean).join(' ');

    return {
        index,
        connector,
        label: [connector, name].filter(Boolean).join(' - '),
    };
}

function currentMonitors() {
    const monitors = [];

    try {
        const display = Gdk.Display.get_default();
        const model = display?.get_monitors();
        const count = model?.get_n_items?.() ?? 0;

        for (let index = 0; index < count; index++)
            monitors.push(monitorLabel(model.get_item(index), index));
    } catch (error) {
        console.warn(`Oh No Wallpaper failed to read monitor names: ${error}`);
    }

    if (monitors.length > 0)
        return monitors;

    return [0, 1, 2, 3].map(index => ({
        index,
        connector: String(index),
        label: `Monitor ${index}`,
    }));
}

export default class OhNoWallpaperPrefs extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const settings = this.getSettings();
        const monitors = currentMonitors();
        const page = new Adw.PreferencesPage({
            title: 'Wallpaper',
            icon_name: 'preferences-desktop-wallpaper-symbolic',
        });

        const behaviorGroup = new Adw.PreferencesGroup({
            title: 'Behavior',
        });
        page.add(behaviorGroup);
        addSwitch(behaviorGroup, settings, 'enabled', 'Manage wallpaper');
        addSwitch(behaviorGroup, settings, 'recursive', 'Scan directories recursively');
        addSpin(behaviorGroup, settings, 'refresh-minutes', 'Refresh interval', 0, 1440, 5, 'Minutes. Set to 0 to disable automatic refresh.');
        addButton(behaviorGroup, 'Shuffle now', 'Choose a new wallpaper for each configured monitor.', 'view-refresh-symbolic', () => {
            settings.set_int('shuffle-token', settings.get_int('shuffle-token') + 1);
        });

        const actionsGroup = new Adw.PreferencesGroup({
            title: 'Shortcuts',
            description: 'Act on the monitor under the pointer. Change these with gsettings for now.',
        });
        page.add(actionsGroup);
        for (const [title, key] of [
            ['Next wallpaper', 'wallpaper-next'],
            ['Previous wallpaper', 'wallpaper-previous'],
            ['Ban current wallpaper', 'wallpaper-ban'],
        ]) {
            actionsGroup.add(new Adw.ActionRow({
                title,
                subtitle: settings.get_strv(key).join(', '),
            }));
        }

        const bannedRow = new Adw.ActionRow({title: 'Banned images'});
        const clearBannedButton = new Gtk.Button({label: 'Clear', valign: Gtk.Align.CENTER});
        clearBannedButton.connect('clicked', () => settings.set_strv('banned-images', []));
        const refreshBanned = () => {
            const count = settings.get_strv('banned-images').length;
            bannedRow.subtitle = count === 0 ? 'None' : `${count} banned`;
            clearBannedButton.sensitive = count > 0;
        };
        settings.connect('changed::banned-images', refreshBanned);
        refreshBanned();
        bannedRow.add_suffix(clearBannedButton);
        actionsGroup.add(bannedRow);

        const directoriesGroup = new Adw.PreferencesGroup({
            title: 'Directories',
        });
        page.add(directoriesGroup);
        addEntry(directoriesGroup, settings, 'default-directory', 'Default directory', 'Fallback directory for monitors without a dedicated path.');
        for (const monitor of monitors)
            addMappedEntry(directoriesGroup, settings, 'monitor-directories', monitor, 'local directory');

        const wallhavenGroup = new Adw.PreferencesGroup({
            title: 'Wallhaven',
        });
        page.add(wallhavenGroup);
        addSwitch(wallhavenGroup, settings, 'wallhaven-enabled', 'Download from Wallhaven');
        addEntry(wallhavenGroup, settings, 'wallhaven-directory', 'Default download directory', 'Fallback used when no per-monitor Wallhaven directory is set.');
        addEntry(wallhavenGroup, settings, 'wallhaven-query', 'Default search query', 'Fallback used when no per-monitor Wallhaven query is set.');
        addEntry(wallhavenGroup, settings, 'wallhaven-atleast', 'Default minimum resolution', 'Fallback used when no per-monitor Wallhaven minimum is set.');
        for (const monitor of monitors) {
            addMappedEntry(wallhavenGroup, settings, 'wallhaven-directories', monitor, 'Wallhaven directory');
            addMappedEntry(wallhavenGroup, settings, 'wallhaven-queries', monitor, 'Wallhaven query');
            addMappedEntry(wallhavenGroup, settings, 'wallhaven-atleasts', monitor, 'Wallhaven minimum resolution');
        }
        addCombo(wallhavenGroup, settings, 'wallhaven-sorting', 'Sorting',
            ['random', 'date_added', 'relevance', 'views', 'favorites', 'toplist']);
        addBitfield(wallhavenGroup, settings, 'wallhaven-categories', 'Categories',
            ['General', 'Anime', 'People']);
        addBitfield(wallhavenGroup, settings, 'wallhaven-purity', 'Purity',
            ['SFW', 'Sketchy', 'NSFW'], 'NSFW results require an API key.');
        addEntry(wallhavenGroup, settings, 'wallhaven-api-key', 'API key');
        addSpin(wallhavenGroup, settings, 'wallhaven-refresh-minutes', 'Download interval', 0, 1440, 10, 'Minutes. Set to 0 to disable automatic downloads.');
        addSpin(wallhavenGroup, settings, 'wallhaven-keep', 'Downloads to keep', 0, 10000, 10, 'Per directory. Set to 0 to keep every downloaded image.');
        addButton(wallhavenGroup, 'Download now', 'Fetch one image for each configured Wallhaven monitor directory.', 'folder-download-symbolic', () => {
            settings.set_int('wallhaven-fetch-token', settings.get_int('wallhaven-fetch-token') + 1);
        });

        window.add(page);
    }
}
