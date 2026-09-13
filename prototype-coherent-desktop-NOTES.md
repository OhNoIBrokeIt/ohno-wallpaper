# Oh No Wallpaper UI review and integration proposal

Date: 2026-09-07. Scope: review, interactive render, and design decision.
Production extension code and desktop configuration were not changed.
Historical review: the gallery-first workflow and shared native preferences
were subsequently implemented. See the current README; the proposals and
findings below describe the earlier review, not an outstanding implementation list.

The user selected the coherent desktop direction shown in Oh No Bar's
Refined Ribbon study. That decision is recorded in Oh No Bar ADR-0009.
Wallpaper should share its typography, spacing, palette roles, control
geometry, navigation, and status vocabulary.

## Integration recommendation

Integrate the preferences experience while keeping the engines independently
owned and installable. Oh No Wallpaper already publishes the primary image
through GNOME's `picture-uri` and `picture-uri-dark` settings; Oh No Bar reacts
to that wallpaper to generate its palette. A merged extension is unnecessary
for this existing connection.

A shared desktop settings window should host Wallpapers, Displays, Rotation,
Wallhaven, Shortcuts, Appearance, Application colors, and effective performance
status. If only Wallpaper is installed, its own settings window retains the
same design. Shared navigation must degrade gracefully when Bar is absent.

Use explicit settings/status contracts between components. Do not directly
reach into the other extension's actors or private runtime objects. Keep
wallpaper rotation and image rendering in Wallpaper's ownership; keep palette
and application integration in Bar's worker. Thumbnail generation and gallery
indexing belong outside GNOME Shell, with bounded work and no idle polling.

Both components should expose effective fullscreen/manual pause reasons and
queued changes. The current apps independently guard fullscreen, but this is
not yet a shared pause interface. A shared preferences window is a proposal,
not an existing feature. A selectable palette-source monitor is not assumed:
all current preview flows preserve the existing primary-monitor source.

## Findings

1. **Reproduced bug: shortcut labels disappear.** `prefs.js:239` inserts raw
   `<Super><Alt>n` strings into markup-enabled ActionRow subtitles. Native GTK
   capture produced markup parser warnings for all three shortcuts and blank
   subtitle text. Use plain text or a Gtk shortcut widget and provide a recorder.
2. **Source-confirmed UI privacy issue: API key is unmasked.** `prefs.js:285`
   uses the generic Adw.EntryRow helper. Replace with a password field and
   explicit reveal. No live API key was read during this review.
3. **Observed navigation problem: image management has no image previews.**
   Current preferences is one long page of switches, paths, and entries. Add
   a bounded gallery, current image preview, and explicit display target.
4. **Observed clipping and repetition:** monitor descriptions repeat connector,
   manufacturer and model across local path, remote path, query and minimum
   size rows. Use concise display labels with connector/resolution details and
   a physical monitor map.
5. **Source-confirmed missing action feedback:** Shuffle and Download buttons
   increment tokens but expose no busy/completion/failure/deferred state. Read
   event-driven status to show pending changes and useful recovery actions.
6. **Source-confirmed ambiguous action semantics:** `_banCurrentWallpaper`
   blocklists all selected images and deletes owned Wallhaven downloads. Split
   exclusion from file deletion and allow restoring individual exclusions.
7. **Usability improvement:** provide folder selection, human-readable disabled
   schedules instead of requiring users to know that zero means off, and
   contextual remote settings when downloads are disabled.

The capture uses the actual preferences implementation with a substituted
settings provider backed by memory. It did not read live values or write to
user settings. The monitor labels came from the current display. The screenshot
is a native GTK render, not an HTML reconstruction of the existing UI.

## Preview

Open with one command:

`firefox --new-window prototype-coherent-desktop.html`

- `?variant=A`: gallery first (recommended).
- `?variant=B`: monitor arrangement first.
- `?variant=C`: rotation and activity first.

Switch the host selector to compare shared settings and standalone Wallpaper.
Select a display and image, apply within the preview, inspect fullscreen and
missing-folder states, open Wallhaven, toggle the demo password reveal, and
view readable shortcuts. No file, network, or live desktop mutations occur.

The diagram uses the real arrangement read on 2026-09-07: DP-2 3840×2160 above
DP-1 5120×1440, with DP-1 primary. Thumbnail and wallpaper images are existing
local files. Friendly image titles and activity/status/timing are illustrative.
New features such as a gallery, recorder, event feed and undoable exclusion
need native implementation; simulation is not evidence they exist today.

Validation: all three variants rendered in Chromium; image loading, selected
monitor targeting, fullscreen queuing, standalone title, masked/revealed demo
key, folder recovery, and mobile page overflow checked. No browser errors.

## Next design decision

The shared visual language is accepted. Recommend gallery-first as the
wallpaper entry point, with Displays and Rotation as adjacent pages rather
than discarding those workflows. Implementation of shared navigation/engines
has not been performed as part of this review.
