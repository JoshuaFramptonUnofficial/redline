// The shell rules of FIRST-BUILD-SPEC F13, checked on the files that carry them, so that a
// later change which quietly hands the interface a permission fails here and nowhere else.
// The three rules of docs/PLAN-02-THE-PARTS.md D18 are checked the same way: they are what
// keeps a change to the look, or to a layout, cheap later.
import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const root = resolve(import.meta.dirname, "..");
const read = (path: string) => readFileSync(resolve(root, path), "utf8");
const tauri = JSON.parse(read("src-tauri/tauri.conf.json"));

/** Every interface file under `folder`, as a path from the repository's root with forward slashes. */
function sourceFilesUnder(folder: string): string[] {
  return readdirSync(resolve(root, folder), { recursive: true })
    .map(String)
    .filter((path) => /\.(ts|tsx)$/.test(path) && !/\.test\.tsx?$/.test(path))
    .map((path) => `${folder}/${path.split("\\").join("/")}`);
}

// Permission groups that would let the interface touch files, the network, other programs
// or the updater by itself.
const FORBIDDEN_GROUPS = [
  "fs:",
  "http:",
  "shell:",
  "opener:",
  "updater:",
  "process:",
  "os:",
  "dialog:",
  "store:",
  "upload:",
  "download:",
  "localhost:",
  "log:",
  "notification:",
  "deep-link:",
  "global-shortcut:",
  "positioner:",
  "sqlite:",
  "barcode-scanner:",
  "biometric:",
  "clipboard-manager:",
  "single-instance:",
];

function capabilityPermissions(): string[] {
  const folder = "src-tauri/capabilities";
  const files = readdirSync(resolve(root, folder)).filter((name) => name.endsWith(".json"));
  expect(files.length, "a capability file is needed").toBeGreaterThan(0);
  return files.flatMap((name) => {
    const capability = JSON.parse(read(`${folder}/${name}`)) as {
      permissions: (string | { identifier: string })[];
    };
    return capability.permissions.map((permission) =>
      typeof permission === "string" ? permission : permission.identifier,
    );
  });
}

describe("the shell rules (FIRST-BUILD-SPEC F13)", () => {
  it("set a content security policy for release and for development", () => {
    const { csp, devCsp } = tauri.app.security;
    for (const policy of [csp, devCsp]) {
      expect(policy, "the policy is switched off").toEqual(expect.any(String));
      expect(policy).toContain("default-src 'self'");
      expect(policy).toContain("object-src 'none'");
      expect(policy).toContain("base-uri 'self'");
      expect(policy).toContain("frame-src 'none'");
    }
  });

  it("keep the development server out of the release policy", () => {
    const { csp, devCsp } = tauri.app.security;
    expect(csp).toContain("connect-src ipc: http://ipc.localhost;");
    expect(csp).not.toMatch(/localhost:1420|ws:/);
    expect(devCsp).toContain("ws://localhost:1420");
  });

  it("allow remote pictures only from the approved files host over HTTPS", () => {
    const { csp, devCsp } = tauri.app.security;
    for (const policy of [csp, devCsp]) {
      const match = policy.match(/(?:^|;\s*)img-src\s+([^;]+)/);
      expect(match, "img-src directive is missing").not.toBeNull();
      const sources = (match?.[1] ?? "").trim().split(/\s+/).sort();
      expect(sources).toEqual([
        "'self'",
        "asset:",
        "data:",
        "http://asset.localhost",
        "https://files.wotwmods.download",
      ]);
    }
  });

  it("give the interface nothing beyond Tauri's core permissions", () => {
    for (const permission of capabilityPermissions()) {
      expect(permission.startsWith("core:"), `${permission} is not a core permission`).toBe(true);
      for (const group of FORBIDDEN_GROUPS) {
        expect(permission.startsWith(group), `${permission} belongs to ${group}`).toBe(false);
      }
    }
  });

  it("install no plugin the interface could use for files, the network, the shell or the updater", () => {
    expect(read("src-tauri/Cargo.toml")).not.toMatch(/^tauri-plugin-/m);
    expect(read("src-tauri/Cargo.lock")).not.toMatch(/^name = "tauri-plugin-/m);
    const pkg = JSON.parse(read("package.json")) as Record<string, Record<string, string>>;
    const names = [...Object.keys(pkg.dependencies ?? {}), ...Object.keys(pkg.devDependencies ?? {})];
    for (const name of names) {
      expect(name.startsWith("@tauri-apps/plugin-"), `${name} is a Tauri plugin`).toBe(false);
    }
  });

  it("build the window in code, locked to its own pages, with browser shortcuts disabled, and define none in the config", () => {
    expect(tauri.app.windows ?? []).toHaveLength(0);
    const window = read("src-tauri/src/window.rs");
    expect(window).toContain(".on_navigation(");
    expect(window).toContain("fn is_own_page");
    expect(window).toContain(".browser_accelerator_keys(false)");
  });

  it("let the interface move, resize and close its own window, and nothing more", () => {
    // The window has no bar of its own (PLAN-02 D1), so these four do what Windows' bar would.
    expect(capabilityPermissions().sort()).toEqual([
      "core:default",
      "core:window:allow-close",
      "core:window:allow-minimize",
      "core:window:allow-start-dragging",
      "core:window:allow-toggle-maximize",
    ]);
  });

  it("keep every call to Tauri inside the bridge", () => {
    const files = sourceFilesUnder("src");
    expect(files.some((path) => path.startsWith("src/bridge/")), "the bridge is gone").toBe(true);
    for (const path of files) {
      if (path.startsWith("src/bridge/")) continue;
      expect(read(path), path).not.toMatch(/@tauri-apps\/|__TAURI/);
    }
  });

  it("keep the component kit inside the parts", () => {
    const files = sourceFilesUnder("src");
    expect(files.some((path) => path.startsWith("src/parts/")), "the parts are gone").toBe(true);
    for (const path of files) {
      // The kit's own files are allowed to use the kit.
      if (path.startsWith("src/parts/") || path.startsWith("src/components/")) continue;
      expect(read(path), path).not.toMatch(/@base-ui\/|components\/ui\//);
    }
  });

  it("keep the settled names of the launcher", () => {
    expect(tauri.productName).toBe("Redline");
    expect(tauri.identifier).toBe("download.wotwmods.launcher");
  });

  it("take no path or web address in any Rust command", () => {
    const rustFiles = readdirSync(resolve(root, "src-tauri/src"), { recursive: true })
      .map(String)
      .filter((path) => path.endsWith(".rs"))
      .map((path) => `src-tauri/src/${path.split("\\").join("/")}`);

    const commandPattern = /#\[tauri::command\][\s\S]*?fn\s+([a-zA-Z0-9_]+)\s*\(([\s\S]*?)\)/g;
    let foundCommands = 0;

    for (const file of rustFiles) {
      const source = read(file);
      for (const match of source.matchAll(commandPattern)) {
        foundCommands += 1;
        const name = match[1];
        const params = match[2];
        expect(params, `${file}::${name} takes a Path or PathBuf`).not.toMatch(/\bPath(?:Buf)?\b/);
        expect(params, `${file}::${name} takes a path or URL parameter`).not.toMatch(
          /\b(?:path|folder|dir|directory|file_path|url|uri)\s*:/i,
        );
      }
    }

    expect(foundCommands, "no Tauri commands were found").toBeGreaterThan(0);
  });
});
