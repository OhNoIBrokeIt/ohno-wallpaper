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
back through its recent history, and Super+Alt+B bans the current image
(never selected again; Wallhaven downloads are also deleted from disk,
curated local files are only blocklisted). Wallhaven fetches skip
results that are already on disk or banned, so a fetch always yields
something new.

Timed Wallhaven downloads are rate-limited across enables via the
`wallhaven-last-fetch` timestamp: GNOME re-enables extensions on every screen
unlock, and without the gate each unlock would trigger a download. The
"Download now" button bypasses the gate. Downloads stream to a temporary file
and are atomically renamed only after a successful image response; the
`wallhaven-keep` preference bounds retained images per destination directory.

## Development

Run the pure async/HTTP tests and the isolated GNOME Shell 50 integration
suite (it never touches the live session):

```bash
make test
```
