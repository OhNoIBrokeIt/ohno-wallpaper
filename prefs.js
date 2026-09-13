import {ExtensionPreferences} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';
import {PreferencesShell} from './preferencesShell.js';
import {addWallpaperPages} from './wallpaperPreferences.js';
export default class OhNoWallpaperPreferences extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const shell = new PreferencesShell(window, 'Oh No Wallpaper');
        addWallpaperPages(shell, this.getSettings());
    }
}
