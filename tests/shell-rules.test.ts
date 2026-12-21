// The shell rules of FIRST-BUILD-SPEC F13, checked on the files that carry them, so that a
// later change which quietly hands the interface a permission fails here and nowhere else.
// The three rules of docs/PLAN-02-THE-PARTS.md D18 are checked the same way: they are what
// keeps a change to the look, or to a layout, cheap later.
import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { HUMAN_CHECK_ORIGIN, HUMAN_CHECK_URL } from "../src/parts/blocks/human-check-logic";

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

/** A content security policy as { directive: [sources] }. */
function parseCsp(policy: string): Record<string, string[]> {
  const directives: Record<string, string[]> = {};
  for (const part of policy.split(";")) {
    const [name, ...sources] = part.trim().split(/\s+/);
    if (name) directives[name] = sources;
  }
  return directives;
}

function capabilityFiles(): { name: string; capability: Record<string, unknown> }[] {
  const folder = "src-tauri/capabilities";
  return readdirSync(resolve(root, folder))
    .filter((name) => name.endsWith(".json"))
    .map((name) => ({ name, capability: JSON.parse(read(`${folder}/${name}`)) }));
}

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
    }
  });

  it("frame nothing but the YouTube player and the human-check page, and change no other rule", () => {
    // The whole policy, directive by directive: the experimental in-Redline player and the
    // human check (the Turnstile page on wotwmods.download, which talks to the launcher by
    // postMessage and runs its own script inside the frame) added the frame-src entries and
    // nothing else, so any other change fails here and is a decision. The launcher itself
    // loads no script from, and connects to, neither host.
    const DIRECTIVES_IN_BOTH: Record<string, string[]> = {
      "default-src": ["'self'"],
      "style-src": ["'self'", "'unsafe-inline'"],
      "img-src": ["'self'", "asset:", "http://asset.localhost", "data:", "https://files.wotwmods.download"],
      "font-src": ["'self'", "data:"],
      "media-src": ["'self'", "blob:"],
      "object-src": ["'none'"],
      "base-uri": ["'self'"],
      "form-action": ["'self'"],
      "frame-src": ["https://www.youtube-nocookie.com", "https://wotwmods.download"],
    };
    const { csp, devCsp } = tauri.app.security;
    expect(parseCsp(csp)).toEqual({
      ...DIRECTIVES_IN_BOTH,
      "script-src": ["'self'"],
      "connect-src": ["ipc:", "http://ipc.localhost"],
    });
    expect(parseCsp(devCsp)).toEqual({
      ...DIRECTIVES_IN_BOTH,
      "script-src": ["'self'", "'unsafe-inline'"],
      "connect-src": ["ipc:", "http://ipc.localhost", "ws://localhost:1420", "http://localhost:1420"],
    });
    for (const policy of [csp, devCsp]) {
      expect(policy.endsWith("frame-src https://www.youtube-nocookie.com https://wotwmods.download")).toBe(true);
      expect(policy).not.toContain("frame-src 'none'");
      expect(policy).not.toMatch(/child-src|worker-src/);
    }
  });

  it("allow media only from self and blob URLs, never remote hosts or data URIs", () => {
    const { csp, devCsp } = tauri.app.security;
    for (const policy of [csp, devCsp]) {
      const directives = parseCsp(policy);
      expect(directives["media-src"]).toEqual(["'self'", "blob:"]);
      expect(directives["media-src"]).not.toContain("data:");
      for (const source of directives["media-src"]) {
        expect(source).not.toMatch(/^https?:/i);
      }
    }
  });

  it("let the launcher frame the human-check page and load no script from it, nor connect to it", () => {
    // The Turnstile script runs inside the frame, under the page's own policy, so the launcher
    // needs frame-src for the page and nothing in script-src or connect-src. The address the
    // part frames must be on exactly the origin the policy lets through.
    const { csp, devCsp } = tauri.app.security;
    expect(HUMAN_CHECK_URL.startsWith(`${HUMAN_CHECK_ORIGIN}/`)).toBe(true);
    for (const policy of [csp, devCsp]) {
      const directives = parseCsp(policy);
      expect(directives["frame-src"]).toContain(HUMAN_CHECK_ORIGIN);
      for (const name of ["script-src", "connect-src", "default-src", "img-src", "style-src"]) {
        expect(directives[name], name).not.toContain(HUMAN_CHECK_ORIGIN);
        expect(directives[name], name).not.toContain("https://challenges.cloudflare.com");
      }
      expect(policy).not.toContain("challenges.cloudflare.com");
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

  it("never let a page from another origin call the launcher's commands (the YouTube frame)", () => {
    // Tauri 2.13.1 refuses a command from a non-local origin unless a capability with a
    // `remote` entry names that origin (tauri/src/webview/mod.rs on_message; tauri/src/ipc/
    // authority.rs resolve_access). The experimental player frames youtube-nocookie.com, so
    // no capability, inline in the config or in a file, may ever carry `remote`.
    const files = capabilityFiles();
    expect(files.length, "a capability file is needed").toBeGreaterThan(0);
    for (const { name, capability } of files) {
      expect(Object.keys(capability), `${name} has a remote entry`).not.toContain("remote");
      expect(JSON.stringify(capability), name).not.toMatch(/remote|https?:\/\//i);
    }
    const inline = (tauri.app.security.capabilities ?? []) as unknown[];
    for (const entry of inline) {
      if (typeof entry === "object" && entry !== null) {
        expect(Object.keys(entry), "an inline capability has a remote entry").not.toContain("remote");
      }
    }
    // The old (Tauri 1) switch for the same thing, and any other spelling of it.
    expect(JSON.stringify(tauri), "dangerousRemoteDomainIpcAccess is set").not.toMatch(
      /dangerousRemoteDomainIpcAccess|dangerous-remote-domain-ipc-access|"remote"/i,
    );
  });

  it("install no plugin the interface could use for files, the network, the shell or the updater", () => {
    // Two official plugins are approved, both for the wotwmods:// link (FIRST-BUILD-SPEC "Deep
    // link"). Rust alone uses them: no capability names either, so the interface cannot call them.
    const APPROVED = ["tauri-plugin-deep-link", "tauri-plugin-single-instance"];
    const declared = [...read("src-tauri/Cargo.toml").matchAll(/^(tauri-plugin-[a-z-]+)\s*=/gm)]
      .map((match) => match[1])
      .sort();
    expect(declared).toEqual(APPROVED);
    // The lock file also lists each plugin's own helper crates, all named after the two.
    const locked = [...read("src-tauri/Cargo.lock").matchAll(/^name = "(tauri-plugin-[a-z-]+)"/gm)]
      .map((match) => match[1])
      .sort();
    expect(locked).toEqual(APPROVED);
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
