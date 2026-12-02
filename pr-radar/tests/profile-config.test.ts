import { describe, expect, test } from "vitest";
import {
  agentStartLabel,
  defaultAgentProfile,
  filterPickerProfiles,
  filterProviderGroups,
  loadProviderModelGroups,
  modelAgentConfig,
  type ProviderModelGroup,
  profileAgentConfig,
  resolveAgentStart,
} from "../client/radar";

describe("profileAgentConfig", () => {
  test("carries the provider options a Paseo 0.16 profile stores as options", () => {
    expect(
      profileAgentConfig({
        provider: "codex",
        model: "gpt-5",
        options: { reasoning_summary: "auto" },
      }),
    ).toEqual({
      provider: "codex/gpt-5",
      options: { reasoning_summary: "auto" },
    });
  });

  test("keeps featureValues as featureValues for a profile a pre-0.16 host handed over", () => {
    // A pre-0.16 client does not fold featureValues into options, and its daemon reads feature
    // values only from featureValues, so moving them would silently drop them.
    expect(
      profileAgentConfig({
        provider: "codex",
        modeId: "auto",
        thinkingOptionId: "high",
        featureValues: { fast_mode: true },
      }),
    ).toEqual({
      provider: "codex",
      modeId: "auto",
      thinkingOptionId: "high",
      featureValues: { fast_mode: true },
    });
  });

  test("forwards both fields untouched and leaves merging to the SDK", () => {
    expect(
      profileAgentConfig({
        provider: "codex",
        featureValues: { fast_mode: true, service_tier: "flex" },
        options: { service_tier: "fast" },
      }),
    ).toEqual({
      provider: "codex",
      featureValues: { fast_mode: true, service_tier: "flex" },
      options: { service_tier: "fast" },
    });
  });

  test("never sends a providerOptions key, which the SDK agent config does not define", () => {
    const config = profileAgentConfig({
      provider: "codex",
      featureValues: { fast_mode: true },
      options: { service_tier: "fast" },
    });

    expect(config).not.toHaveProperty("providerOptions");
  });

  test("sends no options when the profile has none or only empty ones", () => {
    expect(profileAgentConfig({ provider: "claude" })).toEqual({ provider: "claude" });
    expect(profileAgentConfig({ provider: "claude", options: {}, featureValues: {} })).toEqual({
      provider: "claude",
    });
  });
});

describe("defaultAgentProfile", () => {
  const profiles = [
    { name: "Fast Claude", provider: "claude" },
    { name: "Model router", provider: "codex", model: "gpt-5" },
    { name: "Slow Reviewer", provider: "claude" },
  ];

  test("prefers the remembered pick when it is still configured", () => {
    expect(defaultAgentProfile(profiles, "Slow Reviewer")?.name).toBe("Slow Reviewer");
  });

  test("matches the remembered pick case-insensitively", () => {
    expect(defaultAgentProfile(profiles, "slow reviewer")?.name).toBe("Slow Reviewer");
  });

  test("falls back to the profile named Model router when nothing is remembered", () => {
    expect(defaultAgentProfile(profiles, null)?.name).toBe("Model router");
  });

  test("falls back to Model router when the remembered profile is gone", () => {
    expect(defaultAgentProfile(profiles, "Deleted profile")?.name).toBe("Model router");
  });

  test("falls back to the first profile when there is no Model router", () => {
    const withoutRouter = profiles.filter((profile) => profile.name !== "Model router");
    expect(defaultAgentProfile(withoutRouter, null)?.name).toBe("Fast Claude");
  });

  test("returns null when no profiles are configured", () => {
    expect(defaultAgentProfile([], null)).toBeNull();
  });
});

describe("modelAgentConfig", () => {
  test("sends only the provider/model pair so provider defaults apply", () => {
    expect(modelAgentConfig("claude", "claude-opus-5-5")).toEqual({
      provider: "claude/claude-opus-5-5",
    });
  });
});

describe("resolveAgentStart", () => {
  const profiles = [
    { name: "Fast Claude", provider: "claude" },
    { name: "Model router", provider: "codex", model: "gpt-5" },
  ];

  test("a remembered model always wins, even over configured profiles", () => {
    expect(
      resolveAgentStart(profiles, { kind: "model", provider: "claude", model: "claude-opus-5-5" }),
    ).toEqual({ kind: "model", provider: "claude", model: "claude-opus-5-5" });
  });

  test("a remembered profile resolves through the profile fallback", () => {
    const start = resolveAgentStart(profiles, { kind: "profile", name: "Fast Claude" });
    expect(start).toEqual({ kind: "profile", profile: profiles[0] });
  });

  test("no memory falls back to the default profile", () => {
    const start = resolveAgentStart(profiles, null);
    expect(start).toEqual({ kind: "profile", profile: profiles[1] });
  });

  test("returns null when nothing is configured and no model is remembered", () => {
    expect(resolveAgentStart([], null)).toBeNull();
    expect(resolveAgentStart([], { kind: "profile", name: "Gone" })).toBeNull();
  });
});

describe("agentStartLabel", () => {
  test("names a model pick as provider/model", () => {
    expect(agentStartLabel({ kind: "model", provider: "claude", model: "claude-opus-5-5" })).toBe(
      "claude/claude-opus-5-5",
    );
  });

  test("names a profile pick by its profile name", () => {
    expect(agentStartLabel({ kind: "profile", profile: { name: "Model router" } })).toBe(
      "Model router",
    );
  });
});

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

describe("loadProviderModelGroups", () => {
  function providersApi(
    models: Record<string, { id: string; label: string; isSelectable?: boolean }[] | Error>,
  ) {
    return {
      listAvailable: async () => ({
        providers: [
          { provider: "claude", available: true },
          { provider: "codex", available: false },
          ...Object.keys(models)
            .filter((provider) => provider !== "claude" && provider !== "codex")
            .map((provider) => ({ provider, available: true })),
        ],
        fetchedAt: "now",
        requestId: "1",
      }),
      listModels: async (provider: string) => {
        const entry = models[provider];
        if (entry instanceof Error) throw entry;
        if (!entry) throw new Error(`unexpected provider ${provider}`);
        return {
          provider,
          models: entry.map((model) => ({ provider, ...model })),
          fetchedAt: "now",
          requestId: "1",
        };
      },
    };
  }

  test("groups the models of every available provider and skips unavailable ones", async () => {
    const groups = await loadProviderModelGroups(
      providersApi({
        claude: [{ id: "claude-opus-5-5", label: "Opus 5.5" }],
        codex: [{ id: "gpt-5", label: "GPT-5" }],
      }),
    );
    expect(groups).toEqual([
      { provider: "claude", models: [{ id: "claude-opus-5-5", label: "Opus 5.5" }] },
    ]);
  });

  test("a provider whose model listing fails is skipped, not fatal", async () => {
    const groups = await loadProviderModelGroups(
      providersApi({
        claude: [{ id: "claude-opus-5-5", label: "Opus 5.5" }],
        flaky: new Error("provider offline"),
      }),
    );
    expect(groups).toEqual([
      { provider: "claude", models: [{ id: "claude-opus-5-5", label: "Opus 5.5" }] },
    ]);
  });

  test("drops models the provider marks as not selectable and empty groups", async () => {
    const groups = await loadProviderModelGroups(
      providersApi({
        claude: [{ id: "claude-opus-5-5", label: "Opus 5.5", isSelectable: false }],
        empty: [],
      }),
    );
    expect(groups).toEqual([]);
  });
});
