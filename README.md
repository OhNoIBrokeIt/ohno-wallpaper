# Oh No Wallpaper

Experimental GNOME wallpaper manager for multi-monitor setups.

The extension renders one native background actor (`Meta.BackgroundActor` +
`Meta.Background`) per monitor, each pointed at an image picked from that
monitor's source directory, layered into GNOME Shell's background group. Each
monitor is scaled on the GPU, so rotating wallpapers costs no image compositing
or re-encoding. It also keeps the session wallpaper (overview, lock screen)
pointed at the primary monitor's current image.

> Note: this drives GNOME Shell's background actors directly, which are private
> internals. Re-verify after each GNOME Shell upgrade. An earlier version
> composited a single spanned PNG to avoid this; that approach was dropped
> because applying the large image on every rotation was the main source of lag.

Configure it with `gsettings`:

```bash
gnome-extensions prefs ohno-wallpaper@ohnoibrokeit.dev
```

Or configure it directly with `gsettings`:

```bash
gsettings set dev.ohnoibrokeit.gnome-shell.extensions.ohno-wallpaper default-directory "$HOME/Pictures/Wallpapers/default"
gsettings set dev.ohnoibrokeit.gnome-shell.extensions.ohno-wallpaper monitor-directories "{'DP-1': '$HOME/Pictures/Wallpapers/ultrawide', 'HDMI-1': '$HOME/Pictures/Wallpapers/vertical'}"
gsettings set dev.ohnoibrokeit.gnome-shell.extensions.ohno-wallpaper refresh-minutes 30
```

The next rotation deadline is persisted, so locking the screen or restarting
GNOME Shell does not restart the interval. If the deadline passes while the
extension is disabled, it rotates once after the session resumes (or after a
fullscreen window exits) and starts the next interval from there.

Wallhaven can be enabled as a per-monitor feeder. `wallhaven-directory`,
`wallhaven-query`, and `wallhaven-atleast` are defaults. The map settings
override those defaults for specific monitor connectors:

```bash
gsettings set dev.ohnoibrokeit.gnome-shell.extensions.ohno-wallpaper wallhaven-enabled true
gsettings set dev.ohnoibrokeit.gnome-shell.extensions.ohno-wallpaper wallhaven-directories "{'DP-1': '$HOME/Pictures/Wallpapers/wallhaven/ultrawide', 'HDMI-1': '$HOME/Pictures/Wallpapers/wallhaven/vertical'}"
gsettings set dev.ohnoibrokeit.gnome-shell.extensions.ohno-wallpaper wallhaven-queries "{'DP-1': 'mountains 5120x1440', 'HDMI-1': 'forest portrait'}"
gsettings set dev.ohnoibrokeit.gnome-shell.extensions.ohno-wallpaper wallhaven-atleasts "{'DP-1': '5120x1440', 'HDMI-1': '2160x3840'}"
```

Monitor keys prefer connector names from Mutter, such as `DP-1` or `HDMI-1`.
Numeric keys like `0` and `1` work as fallbacks.

Keyboard actions operate on the monitor under the pointer:
Super+Alt+N picks a fresh wallpaper for that monitor, Super+Alt+P walks
back through its recent history, and Super+Alt+B excludes the current image
from rotation. Exclusion preserves every file, including owned downloads.
Restore individual images from the Shortcuts page. Wallhaven fetches skip
results that are already on disk or banned, so a fetch always yields
something new.

Timed Wallhaven downloads are rate-limited across enables via the
`wallhaven-last-fetch` timestamp: GNOME re-enables extensions on every screen
unlock, and without the gate each unlock would trigger a download. The
"Download now" button bypasses the gate. Downloads stream to a temporary file
and are atomically renamed only after a successful image response; the
`wallhaven-keep` preference bounds extension-managed images per destination
directory without pruning curated files. Legacy timestamp-only downloads are
still available for rotation and deduplication, but are not automatically
deleted because their filenames do not provide strong ownership provenance.

## Development

Run the pure async/HTTP tests and the isolated GNOME Shell 50 integration
suite (it never touches the live session):

```bash
make test
```

## Native desktop preferences

Open Oh No Wallpaper preferences for Wallpapers, Displays, Rotation,
Wallhaven, and Shortcuts. A gallery lists up to 120 local images, initially
showing 24, with two thumbnail decoders in the preferences process. Choose
a display by connector, select an image, and Apply selected. Folder pickers
support both defaults and display overrides. Unreadable images cannot be
selected. Display unplugging refreshes targets and cancels stale previews.

Oh No Bar hosts these same pages in its Oh No Desktop window when both
extensions are installed. The engines remain independently installable.
The primary display remains the source of Bar's wallpaper palette.

Wallpaper commands wait during fullscreen, Wallpaper's manual pause, or
Bar's Performance Mode. The latest queued command per display wins. Recent
activity, action errors, next rotation time, and download results update on
events; the preferences window does not poll. Download retention is a
separate, explicit policy that may delete older owned downloads; exclusion
never deletes a file. API keys are masked with an explicit reveal control
and remain stored in the existing local GSettings setting.

After installing this update, log out and back in to load the new Shell
engine. Preferences disables direct actions until the engine advertises the
matching API. Existing settings and wallpapers are preserved.

### Preferences API v1

`wallpaperPreferences.js` exports `PREFERENCES_API_VERSION = 1` and
`addWallpaperPages(host, settings)`. The host supplies its window, page
navigation, managed settings signals, cancellation, and cleanup callbacks.
No cross-extension actor or private runtime access is used.

The engine publishes `ui-api-version`, `primary-monitor`,
`effective-pause-reason`, `ui-status`, `download-status`, and a bounded
`activity-log`. `ui-request` carries JSON with a unique `id`, an `action`,
and a stable `monitor` connector for display actions. Supported actions:
`apply` (absolute local image `path`), `next`, `previous`, `exclude`,
`restore` (excluded basename `name`), `shuffle`, and `download`.
Status states are queued, working, done, and failed. Downloads publish their
completion separately. The engine validates requests and rechecks the
connector and latest-request guard after asynchronous work.

`make test` includes native GTK preferences and gallery checks in addition
to pure behavior and isolated Shell integration tests.

Display cards show each connector's saved wallpaper and use Mutter's logical
coordinates, rotation, and fractional scale. The map preserves offsets and
shared edges, centers the complete arrangement, and refreshes on display or
wallpaper changes. Thumbnail loads are cancelled on replacement and close.
