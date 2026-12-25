import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

export const videoSettings = defineSettings({
  id: "video-preview",
  scope: "host",
  version: 1,
  schema: z.object({
    cacheLimitMb: z.number().int().min(100).max(51200).default(2048),
    directPlayMaxMb: z.number().int().min(1).max(50).default(8),
    maxDurationMinutes: z.number().int().min(1).max(120).default(10),
    autoDetectInReplies: z.boolean().default(true),
    enableAgentTool: z.boolean().default(true),
    desktopDirectPlay: z.boolean().default(true),
    externalStreamHost: z.string().trim().default(""),
    externalStreamPort: z.number().int().min(0).max(65535).default(0),
  }),
});

export type VideoSettingsValues = z.output<typeof videoSettings.schema>;

export const DEFAULT_VIDEO_SETTINGS: VideoSettingsValues = videoSettings.schema.parse({});
