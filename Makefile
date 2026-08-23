UUID := ohno-wallpaper@ohnoibrokeit.dev
ZIP := $(UUID).shell-extension.zip
SCHEMA := schemas/dev.ohnoibrokeit.gnome-shell.extensions.ohno-wallpaper.gschema.xml

.PHONY: pack test test-unit test-shell clean

pack:
	gnome-extensions pack --force --schema=$(SCHEMA) \
		--extra-source=asyncCoordinator.js \
		--extra-source=wallhavenUtils.js .

test: test-unit test-shell

test-unit:
	npm test

test-shell: pack
	dbus-run-session -- gnome-shell-test-tool --headless --extension $(ZIP) tests/automation/wallpaper.js

clean:
	rm -f $(ZIP) schemas/gschemas.compiled
