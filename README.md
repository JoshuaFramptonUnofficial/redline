# Redline

Redline is the mod launcher for *The War of the Worlds: Red Horizon* (Steam app 5266200). It is a desktop app for Windows x64 and Linux x64 (see Linux below): a [Tauri](https://tauri.app) shell written in Rust, with an interface in React and TypeScript.

This repository holds the launcher's code. It is licensed under GPL-3.0 only (see `LICENSE`). The server side is not part of it.

## What it needs

- Node and npm (built with Node 26)
- Rust with the MSVC toolchain, and the C++ build tools of Visual Studio with the Windows SDK: the [Tauri prerequisites](https://tauri.app/start/prerequisites/)
- WebView2, which Windows 11 already has

## Run it

```bash
npm install
npm run tauri dev   # the real app window
npm run dev         # the interface alone, in a browser, with a stand-in for the Rust side
npm run check       # type-check, lint and tests for the interface; format, lint (also as a release build) and tests for Rust
```

`scripts/capture-window.ps1` saves a picture of the running window (`powershell -File scripts/capture-window.ps1`), for checking a change without a person at the screen. The first time a development server starts, Windows asks a firewall question about Node.js: Cancel is the right answer, as the launcher only needs this PC.

## How the interface is built

- **The look is one file**, `src/index.css`: every colour, size and speed as a named value. A part holds none of its own, so a new look is a new set of values there.
- **Screens are made of parts**, in `src/parts/`: the window frame, the tile, the controls and a few blocks. Only the parts use the component kit in `src/components/ui/`, and only the bridge in `src/bridge/` talks to the Rust side; tests fail if a file elsewhere breaks either rule.
- **The window has no bar of its own**; the title bar draws the three buttons. Windows' own bar is a fallback: set `WINDOWS_BAR` to `true` in `src-tauri/src/window.rs`.

## Pictures

- `scripts/make-icon.ps1` draws the first icon's picture; `npm run tauri icon src-tauri/app-icon.png` then makes every size from it.
- `scripts/make-backdrop.ps1` draws the backdrop behind the pages. It is small and already dark on purpose: a live blur the size of the window would be redrawn on every frame of a resize.
- `scripts/make-site-pictures.ps1` makes the small copies of Project 05 Revive's pictures that developer builds show in Browse (`src/screens/browse/dev-pictures/`).

## The test catalogue

`fixtures/catalogue/` holds a made-up catalogue and the `dev` key that signs it. Developer builds trust that key and nothing else; a release build never does. `npm run catalogue` rebuilds the file. The real keys are made by hand, outside this repository.

## Release builds

- **Embedded keys (public, verify only):** the closed-beta offline master key that authorises the catalogue's server signing keys, in `src-tauri/src/catalogue/trust.rs`; the updater key (id `updater-beta-1`), `EMBEDDED_UPDATER_PUBLIC_KEY_B64` in `src-tauri/src/updater.rs`. A release build trusts these two and nothing else: the `dev` test key and the `REDLINE_*` environment overrides exist in developer builds only.
- **Replacing a key** means putting the new public key in the same place and shipping a new build. A launcher that carries the old key cannot be moved to a new one over the network, so players on the old build install the new one by hand.
- **The installer:** `npm run tauri build` makes one NSIS setup under `<target dir>/release/bundle/nsis/` (set `CARGO_TARGET_DIR` to a folder on a fast local drive for the Rust build, and close any running `tauri dev` window first). It installs for the current user only, with no administrator prompt, in English, and registers `wotwmods://` for that user (removed again on uninstall).
- **SmartScreen:** the setup is not code-signed yet, so Windows SmartScreen warns on the first run: More info, then Run anyway.

## Linux

- **Build prerequisites** (Debian and Ubuntu 22.04 or later; other distros have the same libraries under their own names): `build-essential curl wget file patchelf libssl-dev libxdo-dev libwebkit2gtk-4.1-dev libgtk-3-dev librsvg2-dev libayatana-appindicator3-dev`, plus Node and Rust. `xdg-utils` is needed at run time. See the [Tauri prerequisites](https://tauri.app/start/prerequisites/).
- **Build:** `npm ci && npm run tauri build` makes a deb, an rpm and an AppImage under `src-tauri/target/release/bundle/`. `src-tauri/tauri.linux.conf.json` holds the Linux-only bundle settings and is merged over `tauri.conf.json` by Tauri on Linux, so the Windows build is unchanged. Package dependencies are the system web view (`webkit2gtk-4.1`) and GTK 3; `wotwmods://` is declared in the desktop entry from the deep-link plugin's scheme list.
- **CI:** `.github/workflows/linux.yml` runs on a `v*` tag or by hand on `ubuntu-22.04`: `npm run check`, then the three packages, a Flatpak bundle and `SHA256SUMS`. A tag attaches them to a draft release; nothing is published automatically.
- **Updates:** only the AppImage replaces itself (the signed manifest's `linux-appimage-x64` entry; the file named by `$APPIMAGE` is swapped on restart). deb, rpm, AUR and Flatpak installs are only told that a new version exists.
- **Arch and CachyOS:** `packaging/arch/PKGBUILD` is the AUR package `redline-launcher-bin`, built from the release deb.
- **Flatpak:** `packaging/flatpak/` has the manifest and what to test first (Steam libraries on other drives are hidden by the sandbox until granted).
- How to publish the AUR package, and what the update manifest needs on the server, are in `packaging/README.md`.

## Diagnostics and file scanning

- **Scan a file…** (in Settings): lets any user pick a local `.wotwmod` or `.zip` file via Rust's native file picker and scan it with Microsoft Defender (`MpCmdRun.exe -Scan -ScanType 3 -DisableRemediation`) without installing or removing anything.
- **Launcher log:** Redline writes a privacy-sanitized action log to `%APPDATA%\Redline\logs\redline.log` (1 MiB cap, 1 rotated file `redline.log.1`). Profile paths, URLs, emails, Steam IDs, and IPs are stripped on write, and the report scrubber runs again before the log is attached to a bug report. The log leaves the PC only when the player attaches it to a report (ticked by default for reports about Redline itself).
