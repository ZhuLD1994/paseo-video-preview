import { defineRpc, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";

export const VIDEO_EXTENSIONS = ["mp4", "mov", "webm", "mkv", "m4v"] as const;
export const AUDIO_EXTENSIONS = ["mp3", "wav", "m4a", "aac", "ogg", "opus", "flac"] as const;
export const MEDIA_EXTENSIONS = [...VIDEO_EXTENSIONS, ...AUDIO_EXTENSIONS] as const;
export const VIDEO_CARD_KIND = "video-card";
export const VIDEO_CARD_VERSION = 1;
export const MAX_THUMBNAIL_DATA_URL_BYTES = 16 * 1024;
export const VIDEO_CHUNK_BYTES = 512 * 1024;
export const NON_MSE_BLOB_MAX_BYTES = 35 * 1024 * 1024;

export const videoCardDataSchema = z.object({
  path: z.string().min(1),
  displayPath: z.string().min(1),
  fileName: z.string().min(1),
  cwd: z.string().optional(),
  relativeWorkspacePath: z.string().optional(),
  sizeBytes: z.number().int().min(0),
  durationSec: z.number().min(0).nullable(),
  width: z.number().int().positive().nullable(),
  height: z.number().int().positive().nullable(),
  videoCodec: z.string().nullable(),
  audioCodec: z.string().nullable(),
  canDirectPlayOriginal: z.boolean(),
  exceedsMaxDuration: z.boolean(),
  thumbnailDataUrl: z.string().nullable(),
  caption: z.string().optional(),
  source: z.enum(["tool", "auto", "file"]).default("auto"),
});

export type VideoCardData = z.output<typeof videoCardDataSchema>;

export const audioCardDataSchema = z.object({
  path: z.string().min(1),
  displayPath: z.string().min(1),
  fileName: z.string().min(1),
  cwd: z.string().optional(),
  relativeWorkspacePath: z.string().optional(),
  sizeBytes: z.number().int().min(0),
  durationSec: z.number().min(0).nullable(),
  audioCodec: z.string().nullable(),
  sampleRate: z.number().int().positive().nullable(),
  channels: z.number().int().positive().nullable(),
  bitrateKbps: z.number().int().positive().nullable(),
  mimeType: z.string().min(1),
  canDirectPlayMobile: z.boolean(),
});

export type AudioCardData = z.output<typeof audioCardDataSchema>;

export const mediaDirectUrlRpc = defineRpc({
  name: "media.direct_url",
  input: z.object({
    path: z.string().min(1),
    cwd: z.string().optional(),
  }),
  output: z.object({
    url: z.string(),
    pingUrl: z.string(),
    mimeType: z.string(),
    fileName: z.string(),
    expiresAtMs: z.number(),
    desktopDirectPlay: z.boolean(),
  }),
});

export const audioProbeRpc = defineRpc({
  name: "audio.probe",
  input: z.object({
    path: z.string().min(1),
    cwd: z.string().optional(),
  }),
  output: audioCardDataSchema,
});

export const audioPrepareRpc = defineRpc({
  name: "audio.prepare",
  input: z.object({
    path: z.string().min(1),
    cwd: z.string().optional(),
    platform: z.enum(["web", "ios", "android"]),
  }),
  output: z.object({
    sessionId: z.string().min(1),
    totalBytes: z.number().int().min(0),
    mimeType: z.string(),
    durationSec: z.number().min(0).nullable(),
    transcoded: z.boolean(),
  }),
});

export const videoQualitySchema = z.enum(["preview", "original"]);
export type VideoQuality = z.output<typeof videoQualitySchema>;

export const videoProbeRpc = defineRpc({
  name: "video.probe",
  input: z.object({
    path: z.string().min(1),
    cwd: z.string().optional(),
  }),
  output: videoCardDataSchema,
});

export const videoPrepareEventSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("progress"),
    stage: z.enum(["probing", "transcoding", "remuxing"]),
    percent: z.number().min(0).max(100),
    message: z.string(),
  }),
  z.object({
    type: z.literal("ready"),
    sessionId: z.string().min(1),
    totalBytes: z.number().int().min(0),
    mimeType: z.string(),
    mimeCodec: z.string(),
    isFragmented: z.boolean(),
    quality: videoQualitySchema,
    usedOriginal: z.boolean(),
    durationSec: z.number().min(0).nullable(),
    width: z.number().int().positive().nullable(),
    height: z.number().int().positive().nullable(),
    warning: z.string().optional(),
  }),
  z.object({
    type: z.literal("error"),
    message: z.string(),
  }),
]);

export type VideoPrepareEvent = z.output<typeof videoPrepareEventSchema>;

export const videoPrepareSubscription = defineSubscription({
  name: "video.prepare",
  input: z.object({
    path: z.string().min(1),
    cwd: z.string().optional(),
    quality: videoQualitySchema,
    preferFmp4: z.boolean(),
  }),
  event: videoPrepareEventSchema,
});

/** Top-level Uint8Array crosses Paseo's binary frame transport directly. */
export const videoChunkRpc = defineRpc({
  name: "video.chunk",
  input: z.object({
    sessionId: z.string().min(1),
    offset: z.number().int().min(0),
    length: z.number().int().min(1).max(1024 * 1024),
  }),
  output: z.instanceof(Uint8Array),
});

export const videoExternalAccessRpc = defineRpc({
  name: "video.external_access",
  input: z.object({
    path: z.string().min(1),
    cwd: z.string().optional(),
    platform: z.enum(["web", "ios", "android"]),
    action: z.enum(["open", "download"]),
  }),
  output: z.discriminatedUnion("mode", [
    z.object({
      mode: z.literal("opened"),
      message: z.string(),
    }),
    z.object({
      mode: z.literal("url"),
      url: z.string(),
      hostHint: z.string(),
      expiresAtMs: z.number(),
    }),
  ]),
});

export const videoCacheStatsRpc = defineRpc({
  name: "video.cache_stats",
  input: z.object({}),
  output: z.object({
    cacheDir: z.string(),
    totalBytes: z.number().int().min(0),
    fileCount: z.number().int().min(0),
    limitBytes: z.number().int().min(0),
  }),
});

export const videoClearCacheRpc = defineRpc({
  name: "video.clear_cache",
  input: z.object({}),
  output: z.object({
    removedFiles: z.number().int().min(0),
    freedBytes: z.number().int().min(0),
  }),
});

export function formatDuration(seconds: number | null): string {
  if (seconds === null || !Number.isFinite(seconds) || seconds < 0) return "--:--";
  const rounded = Math.floor(seconds);
  const hours = Math.floor(rounded / 3600);
  const minutes = Math.floor((rounded % 3600) / 60);
  const secs = rounded % 60;
  const pad = (n: number) => (n < 10 ? `0${n}` : `${n}`);
  if (hours > 0) return `${hours}:${pad(minutes)}:${pad(secs)}`;
  return `${pad(minutes)}:${pad(secs)}`;
}

export function formatDurationPrecise(seconds: number | null): string {
  if (seconds === null || !Number.isFinite(seconds) || seconds < 0) return "--:--.-";
  const tenthsTotal = Math.floor(seconds * 10 + 1e-6);
  const tenths = tenthsTotal % 10;
  const totalSec = Math.floor(tenthsTotal / 10);
  const hours = Math.floor(totalSec / 3600);
  const minutes = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  const pad = (n: number) => (n < 10 ? `0${n}` : `${n}`);
  if (hours > 0) return `${hours}:${pad(minutes)}:${pad(secs)}.${tenths}`;
  return `${pad(minutes)}:${pad(secs)}.${tenths}`;
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = bytes / 1024;
  let index = 0;
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024;
    index += 1;
  }
  return `${value >= 100 ? value.toFixed(0) : value.toFixed(value >= 10 ? 1 : 2)} ${units[index]}`;
}

export function formatResolution(width: number | null, height: number | null): string | null {
  if (!width || !height || width <= 0 || height <= 0) return null;
  return `${width}×${height}`;
}

export function computePlayerHeight(
  width: number | null,
  height: number | null,
  maxWidth: number,
  minH: number,
  maxH: number,
): number {
  const safeWidth = Math.max(160, maxWidth);
  const ratio = width && height && width > 0 && height > 0 ? height / width : 9 / 16;
  const raw = Math.round(safeWidth * ratio);
  return Math.max(minH, Math.min(maxH, raw));
}
