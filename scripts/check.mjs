// Runs every check of the client in order and stops at the first that fails:
// the interface's type-check, lint and tests, then the Rust format, lint and tests.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const tauri = resolve(root, "src-tauri");
const nodeModules = resolve(root, "node_modules");

// Runs one of a package's commands with this Node, so no shell is needed on Windows.
// A package names its commands in `bin`, either as one file or as a table by command name.
function fromPackage(name, command, args) {
  const pkg = JSON.parse(readFileSync(join(nodeModules, name, "package.json"), "utf8"));
  const bin = typeof pkg.bin === "string" ? pkg.bin : (pkg.bin?.[command] ?? Object.values(pkg.bin ?? {})[0]);
  if (!bin) throw new Error(`${name} has no command file for ${command}`);
  return { command: process.execPath, args: [join(nodeModules, name, bin), ...args] };
}

function findCargo() {
  const home = process.env.CARGO_HOME || join(homedir(), ".cargo");
  return process.platform === "win32" ? join(home, "bin", "cargo.exe") : join(home, "bin", "cargo");
}

const steps = [
  ["Interface: type-check", fromPackage("typescript", "tsc", []), root],
  ["Interface: lint", fromPackage("eslint", "eslint", ["."]), root],
  ["Interface: tests", fromPackage("vitest", "vitest", ["run"]), root],
  ...(existsSync(join(root, "dist"))
    ? []
    : [["Interface: build (missing dist for release lint)", fromPackage("vite", "vite", ["build"]), root]]),
  ["Rust: format", { command: findCargo(), args: ["fmt", "--check"] }, tauri],
  ["Rust: lint", { command: findCargo(), args: ["clippy", "--all-targets", "--", "-D", "warnings"] }, tauri],
  // A release build is compiled without the developer flag, so the paths only it has
  // (no test catalogue, no test key) are compiled and linted here as well.
  [
    "Rust: lint as a release build",
    { command: findCargo(), args: ["clippy", "--features", "tauri/custom-protocol", "--", "-D", "warnings"] },
    tauri,
  ],
  ["Rust: tests", { command: findCargo(), args: ["test"] }, tauri],
];

for (const [name, { command, args }, cwd] of steps) {
  console.log(`\n== ${name}`);
  const result = spawnSync(command, args, { cwd, stdio: "inherit" });
  if (result.error) {
    console.error(`${name}: could not start ${command}: ${result.error.message}`);
    process.exit(1);
  }
  if (result.status !== 0) {
    console.error(`${name}: failed (exit code ${result.status})`);
    process.exit(result.status ?? 1);
  }
}
console.log("\nEvery check passed.");
