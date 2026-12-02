import { describe, expect, test } from "vitest";
import {
  filterPickerProfiles,
  filterProviderGroups,
  listAvailableProviders,
  loadProviderModels,
  type ProviderModelGroup,
} from "../client/radar";

describe("filterPickerProfiles", () => {
  const profiles = [
    { name: "Fast Claude", provider: "claude" },
    { name: "Model router", provider: "codex", model: "gpt-5" },
  ];

  test("returns every profile for a blank query", () => {
    expect(filterPickerProfiles(profiles, "  ")).toHaveLength(2);
  });

  test("matches on the profile name, provider, or model", () => {
    expect(filterPickerProfiles(profiles, "fast")).toEqual([profiles[0]]);
    expect(filterPickerProfiles(profiles, "codex")).toEqual([profiles[1]]);
    expect(filterPickerProfiles(profiles, "GPT-5")).toEqual([profiles[1]]);
  });
});

describe("filterProviderGroups", () => {
  const groups: ProviderModelGroup[] = [
    {
      provider: "claude",
      models: [
        { id: "claude-opus-5-5", label: "Opus 5.5" },
        { id: "claude-sonnet-5-5", label: "Sonnet 5.5" },
      ],
    },
    { provider: "codex", models: [{ id: "gpt-5", label: "GPT-5" }] },
  ];

  test("returns every group untouched for a blank query", () => {
    expect(filterProviderGroups(groups, "")).toEqual(groups);
  });

  test("keeps only the matching models and drops groups without matches", () => {
    expect(filterProviderGroups(groups, "opus")).toEqual([
      { provider: "claude", models: [{ id: "claude-opus-5-5", label: "Opus 5.5" }] },
    ]);
  });

  test("matches on the model label and id", () => {
    expect(filterProviderGroups(groups, "sonnet-5-5")).toEqual([
      { provider: "claude", models: [{ id: "claude-sonnet-5-5", label: "Sonnet 5.5" }] },
    ]);
    expect(filterProviderGroups(groups, "GPT-5")).toEqual([groups[1]]);
  });

  test("a provider name match keeps the whole group", () => {
    expect(filterProviderGroups(groups, "claude")).toEqual([groups[0]]);
  });
});

describe("provider models", () => {
  const providersApi = (listModels: (provider: string) => Promise<unknown>) =>
    ({
      listAvailable: async () => ({
        providers: [
          { provider: "claude", available: true },
          { provider: "codex", available: false },
          { provider: "opencode", available: true },
        ],
      }),
      listModels,
    }) as unknown as Parameters<typeof loadProviderModels>[0];

  test("lists only available providers, in the host's order", async () => {
    const api = providersApi(async () => ({ models: [] }));
    expect(await listAvailableProviders(api)).toEqual(["claude", "opencode"]);
  });

  test("keeps selectable models only", async () => {
    const api = providersApi(async () => ({
      models: [
        { id: "claude-opus-5-5", label: "Opus 5.5" },
        { id: "hidden", label: "Hidden", isSelectable: false },
      ],
    }));
    expect(await loadProviderModels(api, "claude")).toEqual([
      { id: "claude-opus-5-5", label: "Opus 5.5" },
    ]);
  });

  test("a provider that reports an error fails on its own", async () => {
    const api = providersApi(async () => ({ models: [], error: "Timed out refreshing" }));
    await expect(loadProviderModels(api, "opencode")).rejects.toThrow("Timed out refreshing");
  });
});
