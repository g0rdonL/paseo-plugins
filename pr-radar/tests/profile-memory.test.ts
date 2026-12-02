import { describe, expect, test } from "vitest";
import { migrateProfileMemory, profileMemory } from "../shared/profile-memory";

describe("profileMemory settings", () => {
  test("is version 2", () => {
    expect(profileMemory.version).toBe(2);
  });

  test("parses a document holding profile and model picks", () => {
    const parsed = profileMemory.schema.parse({
      "owner/repo": { kind: "profile", name: "Model router" },
      "other/repo": { kind: "model", provider: "claude", model: "claude-opus-5-5" },
    });
    expect(parsed["other/repo"]).toEqual({
      kind: "model",
      provider: "claude",
      model: "claude-opus-5-5",
    });
  });

  test("migrates a version 1 document of plain profile names", () => {
    expect(profileMemory.migrate?.({ "owner/repo": "Slow Reviewer" }, 1)).toEqual({
      "owner/repo": { kind: "profile", name: "Slow Reviewer" },
    });
  });
});

describe("migrateProfileMemory", () => {
  test("turns each remembered profile name into a profile pick", () => {
    expect(
      migrateProfileMemory({
        "owner/repo": "Model router",
        "other/repo": "Slow Reviewer",
      }),
    ).toEqual({
      "owner/repo": { kind: "profile", name: "Model router" },
      "other/repo": { kind: "profile", name: "Slow Reviewer" },
    });
  });

  test("drops entries a version 1 document could never hold", () => {
    expect(migrateProfileMemory({ "owner/repo": "Fine", "bad/repo": 42 })).toEqual({
      "owner/repo": { kind: "profile", name: "Fine" },
    });
  });

  test("returns an empty document for values that are not a record", () => {
    expect(migrateProfileMemory("nope")).toEqual({});
    expect(migrateProfileMemory(null)).toEqual({});
    expect(migrateProfileMemory([])).toEqual({});
  });
});
