import { describe, expect, test } from "vitest";
import { defaultAgentProfile, profileAgentConfig } from "../client/radar";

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
