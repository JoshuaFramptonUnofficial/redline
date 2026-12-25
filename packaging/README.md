# Packaging Redline for Linux

| Folder or file | What it is |
| --- | --- |
| `../src-tauri/tauri.linux.conf.json` | Bundle targets (deb, rpm, AppImage), category, package dependencies. Tauri merges it over `tauri.conf.json` on Linux only, so the Windows NSIS build is untouched. |
| `../.github/workflows/linux.yml` | CI: checks, then the packages and their SHA-256 sums, kept as artifacts of the run. Attach them to a release by hand once they were tried on a Linux PC. |
| `arch/PKGBUILD` | AUR package `redline-launcher-bin` (repackages the release `.deb`). |
| `flatpak/` | Flatpak manifest, desktop entry, metainfo and its own README. |

The release file names CI produces (the PKGBUILD depends on them):
`Redline_<ver>_amd64.deb`, `Redline-<ver>-1.x86_64.rpm`, `Redline_<ver>_amd64.AppImage`, `Redline_<ver>_x86_64.flatpak`, `SHA256SUMS`.

## Publishing to the AUR

Nothing here is automatic; publishing is a manual step after a release is public.

1. Make an account at <https://aur.archlinux.org> and add an SSH public key to it (Account, My Account).
2. Clone the empty package: `git clone ssh://aur@aur.archlinux.org/redline-launcher-bin.git` (it is created by the first push).
3. Copy `arch/PKGBUILD` in. Set `pkgver`, run `updpkgsums` (from `pacman-contrib`) so the `sha256sums` placeholders become the real sums, and check them against the release's `SHA256SUMS`.
4. Test in a clean Arch container or VM: `makepkg -si` (and `namcap PKGBUILD *.pkg.tar.zst` if installed).
5. `makepkg --printsrcinfo > .SRCINFO`, commit `PKGBUILD` and `.SRCINFO` only, `git push` to the `master` branch.
6. Each later release: bump `pkgver`, reset `pkgrel=1`, repeat steps 3 to 5.

Players on CachyOS and other Arch derivatives can already install an AUR package with `paru -S redline-launcher-bin` or `yay -S redline-launcher-bin`, so this also covers them until a repository package exists.

## A CachyOS repository package (later, not ours to push)

CachyOS builds the packages of its own repositories from PKGBUILDs kept in its public packaging repositories on GitHub (`github.com/CachyOS`), and a maintainer decides what goes in. I have not verified the current contribution process, so before asking, read the CachyOS wiki and the README of its PKGBUILD repository, then either open an issue or a pull request there that offers the package. Expect them to want a source build (`redline-launcher`, built from the tagged source) rather than the `-bin` repackaging, a license that allows redistribution (GPL-3.0-only does) and a maintainer who answers when it breaks. The AUR package should be in place and tested first.

## What the update manifest needs (server side, outside this repository)

The launcher's signed update manifest (`https://files.wotwmods.download/updater/latest.json`) keeps its shape and gains an optional `platforms` object **inside the signed payload**. The top-level `url`, `sha256` and `sizeBytes` must stay the Windows setup, because Redline 0.1.0 reads only those:

```json
{
  "version": "1.1.0",
  "notes": "...",
  "pubDate": "...",
  "url": "<windows setup url>",
  "sha256": "<windows setup sha256>",
  "sizeBytes": 0,
  "platforms": {
    "windows-x64": { "url": "...", "sha256": "...", "sizeBytes": 0 },
    "linux-appimage-x64": { "url": "<AppImage url>", "sha256": "...", "sizeBytes": 0 }
  }
}
```

- The Ed25519 signature is still over the raw `payload` bytes, so `platforms` is signed with the rest and needs no new key.
- The signing tool and the publishing script must write the Linux entry (the `.AppImage`, hosted on `files.wotwmods.download` or the GitHub release path the launcher already allows) and its SHA-256 and size.
- A release with no `linux-*` entry is invisible to Linux installs. An entry for `linux-appimage-x64` alone makes deb, rpm, AUR and Flatpak installs say "a new version is available" without downloading anything (they never install). Add a second entry, for example `linux-x64`, if you want packaged installs notified without offering the AppImage.
- An invalid entry is ignored by the launcher without hurting the other platforms.
- The same `version` applies to every platform in one manifest.
