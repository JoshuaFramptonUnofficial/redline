# Redline

Redline is the mod launcher for *The War of the Worlds: Red Horizon* (Steam app 5266200). It is a desktop app for Windows x64: a [Tauri](https://tauri.app) shell written in Rust, with an interface in React and TypeScript.

This repository holds the launcher's code. It is licensed under GPL-3.0 (see `LICENSE`). The server side is not part of it.

## What it needs

- Node and npm (built with Node 26)
- Rust with the MSVC toolchain, and the C++ build tools of Visual Studio with the Windows SDK: the [Tauri prerequisites](https://tauri.app/start/prerequisites/)
- WebView2, which Windows 11 already has

## Run it

```bash
npm install
npm run tauri dev   # the real app window
npm run dev         # the interface alone, in a browser, with a stand-in for the Rust side
npm run check       # type-check, lint and tests for the interface; format, lint and tests for Rust
```

## The test catalogue

`fixtures/catalogue/` holds a made-up catalogue and the `dev` key that signs it. Developer builds trust that key and nothing else; a release build never does. `npm run catalogue` rebuilds the file. The real keys are made by hand, outside this repository.
