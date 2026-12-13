// The shell rules of FIRST-BUILD-SPEC F13, checked on the files that carry them, so that a
// later change which quietly hands the interface a permission fails here and nowhere else.
import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const root = resolve(import.meta.dirname, "..");
const read = (path: string) => readFileSync(resolve(root, path), "utf8");
const tauri = JSON.parse(read("src-tauri/tauri.conf.json"));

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

  it("build the window in code, locked to its own pages, and define none in the config", () => {
    expect(tauri.app.windows ?? []).toHaveLength(0);
    const window = read("src-tauri/src/window.rs");
    expect(window).toContain(".on_navigation(");
    expect(window).toContain("fn is_own_page");
  });

  it("keep the settled names of the launcher", () => {
    expect(tauri.productName).toBe("Redline");
    expect(tauri.identifier).toBe("download.wotwmods.launcher");
  });
});
