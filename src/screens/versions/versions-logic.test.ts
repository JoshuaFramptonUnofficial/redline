import { describe, expect, it } from "vitest";
import { createMockVersions, MOCK_KEPT_VERSIONS } from "@/bridge/mockOpenrh";
import type { VersionsSnapshot } from "@/bridge/openrh";
import {
  buildToKeep,
  describeCheck,
  EMPTY_VERSIONS,
  hasVersionChoice,
  invitesFirstCopy,
  jobPercent,
  pickedLabel,
  playedBuild,
  totalBytes,
  versionChoices,
  versionName,
} from "./versions-logic";

const base: VersionsSnapshot = { ...EMPTY_VERSIONS, supported: true, installedBuild: 27696340 };
const kept: VersionsSnapshot = { ...base, kept: MOCK_KEPT_VERSIONS };

describe("the button beside Play", () => {
  it("shows only when there is something to pick", () => {
    expect(hasVersionChoice(base)).toBe(false);
    expect(hasVersionChoice({ ...base, updateWaiting: true })).toBe(true);
    expect(hasVersionChoice(kept)).toBe(true);
    expect(hasVersionChoice({ ...kept, supported: false })).toBe(false);
  });

  it("is a + until the first copy is kept, but not while an update waits", () => {
    expect(invitesFirstCopy(base)).toBe(true);
    expect(invitesFirstCopy(kept)).toBe(false);
    expect(invitesFirstCopy({ ...base, updateWaiting: true })).toBe(false);
    expect(invitesFirstCopy({ ...base, supported: false })).toBe(false);
  });

  it("offers to skip an update only while one waits", () => {
    expect(versionChoices(kept).map((choice) => choice.label)).toEqual([
      "Steam's version 27696340",
      "27655002",
      "Old 2005 build (drive not there)",
    ]);
    const waiting = versionChoices({ ...base, updateWaiting: true, playTarget: "installed" });
    expect(waiting.map((choice) => [choice.id, choice.chosen])).toEqual([
      ["steam", false],
      ["installed", true],
    ]);
  });

  it("says what is picked, and nothing when Play is as usual", () => {
    expect(pickedLabel(kept)).toBe("");
    expect(pickedLabel({ ...kept, playTarget: "v-1" })).toBe("27655002");
    expect(pickedLabel({ ...base, playTarget: "installed" })).toBe("No update");
  });
});

describe("kept versions", () => {
  it("decide which build a mod has to work on", () => {
    expect(playedBuild(kept, 27696340)).toBe(27696340);
    expect(playedBuild({ ...kept, playTarget: "v-1" }, 27696340)).toBe(27655002);
    expect(playedBuild({ ...kept, playTarget: "v-2" }, 27696340)).toBeNull();
  });

  it("are suggested before an update replaces the only copy", () => {
    expect(buildToKeep(kept)).toBeNull();
    expect(buildToKeep({ ...kept, updateWaiting: true })).toBe(27696340);
    const [first] = MOCK_KEPT_VERSIONS;
    const already = [{ ...first!, build: 27696340 }];
    expect(buildToKeep({ ...base, updateWaiting: true, kept: already })).toBeNull();
    expect(totalBytes(MOCK_KEPT_VERSIONS)).toBe(65_520_000_000);
  });

  it("have a name in any case", () => {
    const [first] = MOCK_KEPT_VERSIONS;
    expect(versionName({ ...first!, build: null })).toBe("War of the Worlds 27655002");
  });

  it("report a check in words", () => {
    expect(describeCheck({ outcome: "damaged", missing: 0, changed: 2 })).toContain("2 changed");
    expect(jobPercent({ phase: "copying", id: null, doneBytes: 0, totalBytes: 0 })).toBe(0);
  });

  it("go through keep, select, cancel and remove in the stand-in", async () => {
    const bridge = createMockVersions();
    const steps: string[] = [];
    bridge.onProgress((job) => steps.push(job.phase));
    const result = await bridge.keep();
    expect(result.outcome).toBe("done");
    const id = result.snapshot.kept[0]!.id;
    expect((await bridge.select(id)).snapshot.playTarget).toBe(id);
    expect((await bridge.remove(id)).snapshot.playTarget).toBe("steam");
    expect(new Set(steps)).toEqual(new Set(["copying", "checking"]));

    bridge.onProgress(() => void bridge.cancel());
    expect((await bridge.keep()).outcome).toBe("cancelled");
  });
});
