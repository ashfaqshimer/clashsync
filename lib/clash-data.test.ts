import { describe, expect, it } from "vitest";
import { resolveEntity } from "./clash-data";

describe("resolveEntity", () => {
  it("names TH19 ids from the generated table", () => {
    expect(resolveEntity(1000106, undefined, "buildings")).toEqual({ name: "Squad Barracks", category: "BUILDER" });
    expect(resolveEntity(1000108, undefined, "buildings")).toEqual({ name: "Firecracker Tower", category: "BUILDER" });
    expect(resolveEntity(73000017, undefined, "pets")).toEqual({ name: "Greedy Raven", category: "PET_HOUSE" });
    expect(resolveEntity(12000014, undefined, "traps2")).toEqual({ name: "Mega Mine", category: "BUILDER_BASE" });
  });

  it("marks builder base twins of home items with (BB)", () => {
    expect(resolveEntity(1000044, undefined, "buildings2").name).toBe("Cannon (BB)");
    expect(resolveEntity(1000008, undefined, "buildings").name).toBe("Cannon");
    expect(resolveEntity(1000041, undefined, "buildings2").name).toBe("Double Cannon");
  });

  it("keeps the Builder's Hut id the parser counts builders by", () => {
    expect(resolveEntity(1000015).name).toBe("Builder's Hut");
  });

  it("falls back by section for ids it doesn't know", () => {
    expect(resolveEntity(1999999, undefined, "buildings2")).toEqual({ name: "Structure (#1999999)", category: "BUILDER_BASE" });
    expect(resolveEntity(4999999, undefined, "units")).toEqual({ name: "Research (#4999999)", category: "LABORATORY" });
  });
});
