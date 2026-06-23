UUID := ohno-wallpaper@ohnoibrokeit.dev

.PHONY: pack clean

pack:
	gnome-extensions pack --force --schema=schemas/dev.ohnoibrokeit.gnome-shell.extensions.ohno-wallpaper.gschema.xml --extra-source=compose-worker.js .

clean:
	rm -f $(UUID).shell-extension.zip schemas/gschemas.compiled
