import { describe, expect, it } from "vitest";
import type { InstalledModsSnapshot } from "@/bridge/types";
import type { CatalogueListing } from "@/catalogue/types";
import { updateRememberedNames } from "./remembered-names";

const snapshot = (...ids: string[]) =>
  ({ tools: [], overlays: ids.map((id) => ({ id })) }) as unknown as InstalledModsSnapshot;
const listing = (id: string, title: string) =>
  ({ id, title, creator: "Ann", coOwners: [] as string[] }) as unknown as CatalogueListing;

describe("updateRememberedNames", () => {
  it("keeps the name of an add-on that left the list, while it is installed", () => {
    const listed = updateRememberedNames({}, snapshot("a.loader"), [listing("a.loader", "Loader")]);
    expect(listed).toEqual({ "a.loader": { title: "Loader", creator: "Ann" } });
    expect(updateRememberedNames(listed, snapshot("a.loader"), [])).toBe(listed);
    expect(updateRememberedNames(listed, snapshot(), [])).toEqual({});
  });

  it("takes a new name from the list and says nothing of an unknown one", () => {
    const old = { "a.loader": { title: "Loader", creator: "Ann" } };
    expect(
      updateRememberedNames(old, snapshot("a.loader", "b.other"), [listing("a.loader", "Loader 2")]),
    ).toEqual({ "a.loader": { title: "Loader 2", creator: "Ann" } });
  });
});
