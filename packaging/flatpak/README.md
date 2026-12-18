# Redline Flatpak

`download.wotwmods.launcher.yml` builds a Flatpak from the `.deb` that `npm run tauri build` makes on Linux. It is written from the Flatpak and Tauri documentation and has **not been run yet**: a first build on a Linux machine is the first test.

## Build by hand

```bash
npm run tauri build                      # on Linux; makes src-tauri/target/release/bundle/deb/*.deb
cp src-tauri/target/release/bundle/deb/*.deb packaging/flatpak/redline.deb
flatpak remote-add --user --if-not-exists flathub https://dl.flathub.org/repo/flathub.flatpakrepo
flatpak-builder --user --install --force-clean --install-deps-from=flathub \
  build-dir packaging/flatpak/download.wotwmods.launcher.yml
flatpak run download.wotwmods.launcher
```

CI does the same and makes a single-file bundle with `flatpak build-bundle`; install one with `flatpak install --user Redline_<ver>_x86_64.flatpak`.

## What to test first

1. **Window opens**, on Wayland and on X11. The web view needs `libwebkit2gtk-4.1`, which the GNOME runtime must provide (the manifest's `runtime-version` has to be one that does; if the build fails to find the library, try another GNOME version).
2. **Steam libraries on another drive.** This is the main risk. Inside the sandbox Redline sees only `~/.local/share/Steam`, `~/.steam`, the Flatpak and Snap Steam folders. A game library on `/mnt/...` or a removable drive is invisible, so "Find my game" will say it found nothing. Grant it per player, for example: `flatpak override --user --filesystem=/mnt/games download.wotwmods.launcher` (or the same from Flatseal). If this turns out to be common, the answer is a clear message in the app, not a wider default.
3. The Proton prefix is writable: install a `.wotwmod` and see it appear under `compatdata/5266200/pfx/...` on the host.
4. `wotwmods://` links open the running app (click one in a browser). Redline registers the scheme itself on first run; the desktop file also declares it.
5. Opening links and folders: "open Mods folder" and the Steam launch (`steam://rungameid/5266200`) go through `xdg-open` and the portals. If either does nothing, check what the log says before adding `--talk-name=org.freedesktop.Flatpak` (host command access; avoid it if possible).
6. Known limits to expect: the sandbox has its own process list, so a check for "is the game running" that reads `/proc` will not see the game, and the launcher cannot update itself (Flatpak owns the files; it only reports a new version).

## Flathub is a later, separate step

This manifest wraps a prebuilt binary, which Flathub does not accept for open-source apps: a Flathub submission needs the app built from source inside the manifest (with vendored Cargo and npm dependencies, for example through `flatpak-cargo-generator` and `flatpak-node-generator`), screenshots and an appstream file that passes `flatpak-builder-lint`, and a pull request to `github.com/flathub/flathub`. Do that only after the bundle works on real machines. Until then the `.flatpak` file on the release page is the distribution.
