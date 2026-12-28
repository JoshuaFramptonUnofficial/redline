import type {
  KeptVersion,
  OpenRhBridge,
  OpenRhChange,
  OpenRhSettingsFile,
  OpenRhStatus,
  VersionJob,
  VersionResult,
  VersionsBridge,
  VersionsSnapshot,
} from "./openrh";

export interface MockOpenRhOptions {
  /**
   * `missing`: not in the game folder. `off`, `conflict`, `twoLoaders`: as they say.
   * `unchecked`: the game is newer than OpenRH knows. `running`: the game runs and the log grows.
   */
  state?: "on" | "off" | "missing" | "conflict" | "twoLoaders" | "unchecked" | "running" | "fresh";
}

const BUILD = 27696340;

const LOG = `[21:18:15.232] [MelonLoader.Bootstrap] Using UnityPlayer: 'C:\\Games\\The War of the Worlds Red Horizon\\UnityPlayer.dll'
[21:18:15.447] [MelonLoader.Bootstrap] Using HostFXR Path: C:\\Games\\The War of the Worlds Red Horizon\\MelonLoader\\Dependencies\\dotnet\\host\\fxr\\6.0.36\\hostfxr.dll

[21:18:15.720] ------------------------------
[21:18:15.722] MelonLoader v0.7.5 Open-Beta
[21:18:15.723] OS: Windows 11
[21:18:15.723] ------------------------------
[21:18:15.723] Game Type: Il2cpp
[21:18:16.421] Preferences Loaded!
[21:18:16.436] Loading UserLibs...
[21:18:16.455] Melon Assembly loaded: '.\\UserLibs\\OpenRH.API.dll'
[21:18:16.503] OpenRH.Core v0.3.0
[21:18:18.391] [Il2CppAssemblyGenerator] Contacting RemoteAPI...
[21:18:18.968] [Il2CppAssemblyGenerator] Assembly is up to date. No Generation Needed.
[21:18:18.990] [OpenRH] OpenRH v0.3.0 initialized — Steam build: 27696340, Unity: 6000.7.0f1, active .wotwmod count: 1
[21:18:22.023] [WARNING] [Il2CppInterop] Class::Init signatures have been exhausted, using a substitute!
[21:18:22.283] [Example] Example pack ready on build 27696340.
[21:18:22.520] [WARNING] [OpenRH] [SafePatch] example.pack.turret -> DisabledMissingMethod — Method 'Update' was not found on 'Il2Cpp.ExampleTurret'.
[21:18:22.617] [OpenRH] Loaded OpenRH module 'Example pack' (example.pack v1.0.0) by Redline.
[21:18:22.644] [OpenRH] Loaded OpenRH module 'OpenRH Overlay' (openrh.overlay v0.3.0) by OpenRH Contributors.
[21:18:22.645] [OpenRH] Module 'example.enhanced' dormant: Base data mod not active.
[21:19:05.901] [ERROR] [Example] The picture "night.png" could not be read.
System.IO.FileNotFoundException: Could not find file 'night.png'.
   at Example.Pictures.Load(String name)`.split("\n");

const SETTINGS: OpenRhSettingsFile[] = [
  {
    id: "core",
    settings: [
      {
        section: "OpenRH",
        key: "AllowUncheckedBuildPatches",
        description: "Safe patches may run on newer game builds.",
        value: { type: "bool", value: true },
      },
    ],
  },
  {
    id: "loader",
    settings: [
      {
        section: "loader",
        key: "debug_mode",
        description: "Equivalent to the '--melonloader.debug' launch option",
        value: { type: "bool", value: false },
      },
      {
        section: "loader",
        key: "capture_player_logs",
        description: "Capture all Unity player logs into MelonLoader's logs.",
        value: { type: "bool", value: false },
      },
      {
        section: "logs",
        key: "max_logs",
        description: "Sets the maximum amount of log files in the Logs folder (Default: 10).",
        value: { type: "int", value: 10 },
      },
    ],
  },
  {
    id: "example.pack",
    settings: [
      {
        section: "OpenRH-example_pack",
        key: "ParkAtBase",
        description: "One stands at the military base when you get near it.",
        value: { type: "bool", value: true },
      },
      {
        section: "OpenRH-example_pack",
        key: "F18_TopSpeed",
        description: "F-18: top speed in metres per second.",
        value: { type: "float", value: 175 },
      },
      {
        section: "OpenRH-example_pack",
        key: "SniperViewKey",
        description: "Sniper view on and off. The mouse wheel zooms.",
        value: { type: "text", value: "Backquote" },
      },
    ],
  },
  {
    id: "openrh.overlay",
    settings: [
      {
        section: "OpenRH-openrh_overlay",
        key: "OverlayKey",
        description: "Opens and closes the overlay.",
        value: { type: "text", value: "Insert" },
      },
      {
        section: "OpenRH-openrh_overlay",
        key: "TextSize",
        description: "Makes the whole overlay larger or smaller.",
        value: { type: "float", value: 1 },
      },
    ],
  },
];

/** A stand-in for the Rust side, with made-up modules. */
export function createMockOpenRh(options: MockOpenRhOptions = {}): OpenRhBridge {
  const state = options.state ?? "on";
  const running = state === "running";
  let settings = structuredClone(SETTINGS);
  const lines = [...LOG];
  let status: OpenRhStatus = {
    found: state !== "missing",
    switch:
      state === "missing"
        ? "missing"
        : state === "conflict"
          ? "conflict"
          : state === "off" || state === "twoLoaders"
            ? "off"
            : "on",
    otherLoaders: state === "twoLoaders" ? ["version.dll"] : [],
    version: state === "missing" ? null : "0.3.0",
    checkedBuilds: state === "unchecked" ? [27655002] : [27655002, BUILD],
    gameBuild: BUILD,
    versionName: null,
    gameRunning: running,
    consoleWindow: true,
    disabledPatches: [],
    lastRun:
      state === "missing" || state === "fresh"
        ? null
        : {
            startedAtUtc: "2026-12-26T21:18:18.9711021Z",
            steamBuildId: BUILD,
            legacyMelonMods: [],
            modules: [
              {
                id: "example.pack",
                name: "Example pack",
                version: "1.0.0",
                author: "Redline",
                status: "Active",
                note: null,
              },
              {
                id: "openrh.overlay",
                name: "OpenRH Overlay",
                version: "0.3.0",
                author: "OpenRH Contributors",
                status: "Active",
                note: null,
              },
              {
                id: "example.enhanced",
                name: "Example Enhanced",
                version: "0.2.1",
                author: "Redline",
                status: "Dormant",
                note: "Base data mod not active.",
              },
            ],
            patches: [
              {
                id: "openrh.core.event.probe-built",
                moduleId: "openrh.core",
                state: "Applied",
                reason: null,
              },
              {
                id: "openrh.overlay.loading-picture",
                moduleId: "openrh.overlay",
                state: "Applied",
                reason: null,
              },
              {
                id: "example.pack.engine",
                moduleId: "example.pack",
                state: "AppliedUncheckedBuild",
                reason: "Applied on unchecked game build 27696340 (tested: 27655002).",
              },
              {
                id: "example.pack.turret",
                moduleId: "example.pack",
                state: "DisabledMissingMethod",
                reason: "Method 'Update' was not found on 'Il2Cpp.ExampleTurret'.",
              },
            ],
          },
    runs:
      state === "missing" || state === "fresh"
        ? []
        : [
            { id: "2026-12-26_21-13-23.log", sizeBytes: 11632 },
            { id: "2026-12-25_23-53-59.log", sizeBytes: 48211 },
          ],
  };

  function change(next: Partial<OpenRhStatus>): OpenRhChange {
    if (running) return { error: "Close the game first.", status };
    status = { ...status, ...next };
    return { error: null, status };
  }

  return {
    status: async () => status,
    async setEnabled(enabled) {
      if (enabled && status.otherLoaders.length > 0) {
        return {
          error: `Another MelonLoader is in the game folder (${status.otherLoaders[0]}). Switch it off or remove it first, or the game loads two.`,
          status,
        };
      }
      return change({ switch: enabled ? "on" : "off" });
    },
    async readLog(run, offset, head) {
      if (state === "missing" || state === "fresh") return null;
      const text = run === "latest" ? lines : LOG.slice(0, 12);
      if (running && run === "latest" && head === run) {
        lines.push(`[21:20:${String(lines.length % 60).padStart(2, "0")}.000] [Example] Tick ${lines.length}.`);
      }
      const fresh = head !== run;
      return {
        head: run,
        offset: text.length,
        fresh,
        cut: false,
        lines: text.slice(fresh ? 0 : offset),
      };
    },
    settings: async () => (state === "missing" ? [] : structuredClone(settings)),
    async setSetting(file, section, key, value) {
      const answer = change({});
      const entry = settings
        .find((candidate) => candidate.id === file)
        ?.settings.find((candidate) => candidate.section === section && candidate.key === key);
      if (answer.error === null && entry) entry.value = value;
      return answer;
    },
    async resetSettings(file) {
      const answer = change({});
      if (answer.error === null) settings = settings.filter((candidate) => candidate.id !== file);
      return answer;
    },
    // Works during play too, like the real one.
    async setConsoleWindow(consoleWindow) {
      status = { ...status, consoleWindow };
      return { error: null, status };
    },
    setPatchEnabled: async (patchId, enabled) =>
      change({
        disabledPatches: enabled
          ? status.disabledPatches.filter((id) => id !== patchId)
          : [...status.disabledPatches, patchId],
      }),
    openFolder: async () => {},
  };
}

export interface MockVersionsOptions {
  kept?: KeptVersion[];
  updateWaiting?: boolean;
  supported?: boolean;
  /** Milliseconds between two steps of a copy; 0 finishes at once. */
  stepMs?: number;
}

export const MOCK_KEPT_VERSIONS: KeptVersion[] = [
  {
    id: "v-1",
    build: 27655002,
    name: null,
    folderDisplay: "D:\\Game versions\\War of the Worlds 27655002",
    available: true,
    sizeBytes: 44_120_000_000,
    keptAt: "2026-12-24T20:50:00Z",
    copied: true,
  },
  {
    id: "v-2",
    build: null,
    name: "Old 2005 build",
    folderDisplay: "E:\\Old War of the Worlds",
    available: false,
    sizeBytes: 21_400_000_000,
    keptAt: "2026-12-20T10:00:00Z",
    copied: false,
  },
];

export function createMockVersions(options: MockVersionsOptions = {}): VersionsBridge {
  const total = 44_220_377_676;
  const listeners = new Set<(job: VersionJob) => void>();
  let cancelled = false;
  let counter = 0;
  let snapshot: VersionsSnapshot = {
    supported: options.supported ?? true,
    installedBuild: BUILD,
    updateWaiting: options.updateWaiting ?? false,
    kept: [...(options.kept ?? [])],
    playTarget: "steam",
    job: null,
  };

  const done = (next: Partial<VersionsSnapshot> = {}): VersionResult => {
    snapshot = { ...snapshot, ...next };
    return { outcome: "done", snapshot };
  };

  /** Runs one phase in ten steps. False when it was cancelled. */
  async function run(phase: VersionJob["phase"], id: string | null): Promise<boolean> {
    for (let step = 0; step <= 10; step += 1) {
      const job = { phase, id, doneBytes: (total * step) / 10, totalBytes: total };
      snapshot = { ...snapshot, job };
      for (const listener of listeners) listener(job);
      if (options.stepMs) await new Promise((resolve) => setTimeout(resolve, options.stepMs));
      if (cancelled) break;
    }
    snapshot = { ...snapshot, job: null };
    return !cancelled;
  }

  return {
    list: async () => snapshot,
    pickPlace: async () => ({
      outcome: "ready",
      folderDisplay: "D:\\Game versions",
      neededBytes: total + 1_073_741_824,
      freeBytes: 302_000_000_000,
      enough: true,
    }),
    async keep() {
      cancelled = false;
      if (!((await run("copying", null)) && (await run("checking", null)))) {
        return { outcome: "cancelled", snapshot };
      }
      counter += 1;
      return done({
        kept: [
          ...snapshot.kept,
          {
            id: `v-new-${counter}`,
            build: BUILD,
            name: null,
            folderDisplay: `D:\\Game versions\\War of the Worlds ${BUILD}`,
            available: true,
            sizeBytes: total,
            keptAt: "2026-12-26T22:30:00Z",
            copied: true,
          },
        ],
      });
    },
    async cancel() {
      cancelled = true;
    },
    addExisting: async () => ({ outcome: "cancelled", snapshot }),
    async check(id) {
      cancelled = false;
      return (await run("checking", id)) ? { outcome: "fine", files: 214 } : { outcome: "cancelled" };
    },
    remove: async (id) =>
      done({
        kept: snapshot.kept.filter((kept) => kept.id !== id),
        playTarget: snapshot.playTarget === id ? "steam" : snapshot.playTarget,
      }),
    rename: async (id, name) =>
      done({
        kept: snapshot.kept.map((kept) =>
          kept.id === id ? { ...kept, name: name.trim() || null } : kept,
        ),
      }),
    find: async (id) =>
      done({
        kept: snapshot.kept.map((kept) => (kept.id === id ? { ...kept, available: true } : kept)),
      }),
    select: async (playTarget) => done({ playTarget }),
    openFolder: async () => {},
    openSaveCopies: async () => {},
    onProgress(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
