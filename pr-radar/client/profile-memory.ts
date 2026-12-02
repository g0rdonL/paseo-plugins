import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

// Last picked agent profile per repository, host scoped because agent profiles are host config.
export const profileMemory = defineSettings({
  id: "pr-radar-profile-memory",
  scope: "host",
  version: 1,
  schema: z.record(z.string(), z.string()).default({}),
});
