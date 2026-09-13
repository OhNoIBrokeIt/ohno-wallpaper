UUID := ohno-wallpaper@ohnoibrokeit.dev
ZIP := $(UUID).shell-extension.zip
SCHEMA := schemas/dev.ohnoibrokeit.gnome-shell.extensions.ohno-wallpaper.gschema.xml

.PHONY: pack test test-unit test-shell clean

pack:
	gnome-extensions pack --force --schema=$(SCHEMA) \
		--extra-source=asyncCoordinator.js \
		--extra-source=rotationSchedule.js \
		--extra-source=wallpaperActions.js \
		--extra-source=preferencesShell.js \
		--extra-source=wallpaperPreferences.js \
		--extra-source=imagePreview.js \
		--extra-source=displayLayout.js \
		--extra-source=gallery.js \
		--extra-source=wallhavenUtils.js .

test: test-unit test-preferences test-shell

test-unit:
	npm test

test-shell: pack
	dbus-run-session -- gnome-shell-test-tool --headless --extension $(ZIP) tests/automation/wallpaper.js

clean:
	rm -f $(ZIP) schemas/gschemas.compiled

# Native controls and thumbnails run outside GNOME Shell.
test-preferences:
	glib-compile-schemas schemas
	gjs -m tests/gallery.gjs.mjs
	GSETTINGS_BACKEND=memory GDK_BACKEND=x11 xvfb-run -a gjs -m tests/preferences.gjs.mjs
