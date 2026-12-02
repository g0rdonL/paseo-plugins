import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

const rememberedPickSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("profile"), name: z.string() }),
  z.object({ kind: z.literal("model"), provider: z.string(), model: z.string() }),
]);

export type RememberedPick = z.infer<typeof rememberedPickSchema>;

// Version 1 stored the profile name as a plain string per repository.
export function migrateProfileMemory(values: unknown): Record<string, RememberedPick> {
  if (typeof values !== "object" || values === null || Array.isArray(values)) return {};
  const picks: Record<string, RememberedPick> = {};
  for (const [repository, name] of Object.entries(values)) {
    if (typeof name === "string") picks[repository] = { kind: "profile", name };
  }
  return picks;
}

// Last picked agent profile or model per repository, host scoped because both are host config.
export const profileMemory = defineSettings({
  id: "pr-radar-profile-memory",
  scope: "host",
  version: 2,
  schema: z.record(z.string(), rememberedPickSchema).default({}),
  migrate: (values, fromVersion) => (fromVersion === 1 ? migrateProfileMemory(values) : values),
});
