// @ts-expect-error -- @types/node is not installed; Vitest runs in Node
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { validateCatalogue } from "@/catalogue/validate";
import { type CreatorBridge, CreatorError, toCreatorError } from "./creator";
import { type MockCreatorOptions, MOCK_CODE, MOCK_UNLOCK_CODE, createMockCreator } from "./mockCreator";

const envelope = JSON.parse(
  readFileSync(new URL("../../fixtures/catalogue/catalogue.json", import.meta.url), "utf8"),
) as { payload: unknown };
const catalogue = validateCatalogue(envelope.payload);
const MOD = "ironclad.tripod";

function make(options: Partial<MockCreatorOptions> = {}): CreatorBridge {
  return createMockCreator(async () => catalogue, {
    displayName: "Bramwell Harker",
    delay: 0,
    ...options,
  });
}

async function failure(work: Promise<unknown>): Promise<CreatorError> {
  const cause = await work.then(
    () => null,
    (error: unknown) => error,
  );
  expect(cause).toBeInstanceOf(CreatorError);
  return cause as CreatorError;
}

async function unlocked(options: Partial<MockCreatorOptions> = {}): Promise<CreatorBridge> {
  const creator = make(options);
  await creator.unlockWithCode(MOCK_CODE);
  return creator;
}

describe("toCreatorError", () => {
  it("reads what Rust sends and hides anything else", () => {
    const newer = { mod: { id: "x" }, revision: "2" };
    const error = toCreatorError({ code: "EDIT_CONFLICT", message: "Changed.", conflict: newer });
    expect([error.code, error.message, error.conflict]).toEqual(["EDIT_CONFLICT", "Changed.", newer]);
    expect(toCreatorError("raw text").code).toBe("UNEXPECTED");
  });
});

describe("createMockCreator", () => {
  it("knows who is a creator and whether the tools are open", async () => {
    expect((await make({ displayName: null }).status()).creator).toBeNull();
    const creator = make();
    expect((await creator.status()).unlocked).toBeNull();
    expect((await failure(creator.listMods())).code).toBe("CREATOR_LOCKED");
    await creator.unlockWithCode(MOCK_CODE);
    expect((await creator.status()).unlocked).not.toBeNull();
    expect((await creator.listMods()).map((mod) => mod.id)).toEqual([MOD]);
  });

  it("refuses the ways in that do not fit", async () => {
    expect((await failure(make().unlockWithCode("000000"))).code).toBe("INVALID_CODE");
    expect((await failure(make({ twoFactor: false }).unlockWithCode(MOCK_CODE))).code).toBe(
      "CODE_NOT_SET_UP",
    );
    expect((await failure(make().startDiscordUnlock())).code).toBe("CODE_REQUIRED");
    expect((await failure(make({ off: true }).unlockWithCode(MOCK_CODE))).code).toBe("CREATOR_TOOLS_OFF");
    expect((await failure(make({ termsMissing: true }).unlockWithCode(MOCK_CODE))).code).toBe(
      "TERMS_REQUIRED",
    );
    const creator = make();
    for (let i = 0; i < 5; i += 1) await failure(creator.unlockWithCode("000000"));
    expect((await failure(creator.unlockWithCode(MOCK_CODE))).code).toBe("MFA_LOCKED");
  });

  it("unlocks with Discord only when it was started", async () => {
    const creator = make({ twoFactor: false });
    await failure(creator.finishDiscordUnlock(MOCK_UNLOCK_CODE));
    const code = new Promise<string>((resolve) => creator.onUnlockCode(resolve));
    await creator.startDiscordUnlock();
    await creator.finishDiscordUnlock(await code);
    expect((await creator.status()).unlocked).not.toBeNull();
  });

  it("puts a reviewed change in the queue and a Trusted one live", async () => {
    for (const trusted of [false, true]) {
      const creator = await unlocked({ trusted });
      const { mod, revision } = await creator.openMod(MOD);
      const saved = await creator.saveMod(MOD, {
        revision,
        direct: { labels: ["testing"] },
        review: { title: "New name" },
      });
      expect(saved.mod.title).toBe(trusted ? "New name" : mod.title);
      expect(saved.submission?.state).toBe(trusted ? "approved" : "queued");
      expect(saved.mod.labels.map((label) => label.label)).toContain("testing");
      expect((await creator.openMod(MOD)).waitingEdit === null).toBe(trusted);
    }
  });

  it("answers a save on an old copy with the newer one", async () => {
    const creator = await unlocked({ conflict: true });
    const { revision } = await creator.openMod(MOD);
    const error = await failure(creator.saveMod(MOD, { revision, review: { title: "Mine" } }));
    expect(error.code).toBe("EDIT_CONFLICT");
    const newer = error.conflict?.revision ?? "";
    await creator.saveMod(MOD, { revision: newer, review: { title: "Mine" } });
  });

  it("locks in the middle of a save and says so once", async () => {
    const creator = await unlocked({ lockOnSave: true });
    const onLocked = vi.fn();
    creator.onLocked(onLocked);
    const { revision } = await creator.openMod(MOD);
    expect((await failure(creator.saveMod(MOD, { revision }))).code).toBe("CREATOR_LOCKED");
    expect(onLocked).toHaveBeenCalledTimes(1);
  });

  it("sends a file, then a version, and checks it", async () => {
    for (const failCheck of [false, true]) {
      const creator = await unlocked({ trusted: true, failCheck });
      const file = await creator.pickModFile("mod");
      if (!file) throw new Error("no file");
      const steps: number[] = [];
      creator.onUploadProgress((step) => steps.push(step.sentBytes));
      expect((await creator.uploadModFile(file.handle)).outcome).toBe("done");
      expect(steps[steps.length - 1]).toBe(file.sizeBytes);
      const version = { handle: file.handle, version: "9.0.0", gameBuild: 1, rightsConfirmed: true };
      expect((await failure(creator.sendVersion(MOD, version))).code).toBe("TOTP_REQUIRED");
      await creator.sendVersion(MOD, { ...version, code: MOCK_CODE });
      await vi.waitFor(async () => {
        const [sent] = await creator.listSubmissions();
        expect(sent?.state).toBe(failCheck ? "rejected" : "hold");
      });
    }
  });
});
