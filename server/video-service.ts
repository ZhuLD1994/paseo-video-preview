import { createHash } from "node:crypto";
import { stat } from "node:fs/promises";
import path from "node:path";
import { DEFAULT_VIDEO_SETTINGS, type VideoSettingsValues } from "../shared/settings.js";
import {
  audioCardDataSchema,
  videoCardDataSchema,
  type AudioCardData,
  type VideoCardData,
  type VideoPrepareEvent,
  type VideoQuality,
} from "../shared/video.js";
import {
  clearCache,
  computeCacheKey,
  ensureCacheDirs,
  getCacheStats,
  getDefaultCacheDir,
  pruneCacheLru,
  touchCacheFile,
} from "./cache.js";
import { ExternalStreamServer, openInDesktopPlayer } from "./external-stream.js";
import {
  extractThumbnailDataUrl,
  getPreviewMimeCodec,
  mimeTypeForPath,
  prepareFmp4File,
  probeAudioFile,
  probeVideoFile,
  transcodeAudioToM4a,
  type AudioProbeInfo,
  type PrepareFmp4Result,
  type VideoProbeInfo,
} from "./ffmpeg.js";
import { normalizePathKey, resolveAudioPath, resolveMediaPath, resolveVideoPath } from "./paths.js";
import { PlaybackSessionStore } from "./sessions.js";

interface InFlightJob {
  controller: AbortController;
  promise: Promise<PrepareFmp4Result>;
  listeners: Set<(percent: number) => void>;
  subscribers: number;
  lastPercent: number;
}

const TOOL_DEDUPE_TTL_MS = 5 * 60 * 1000;

export function makeVideoTimelineItemId(resolvedPath: string, turnId?: string | null): string {
  const hash = createHash("sha1")
    .update(`${turnId ?? "manual"}|${normalizePathKey(resolvedPath)}`)
    .digest("hex")
    .slice(0, 12);
  return `video-${hash}`;
}

export class VideoService {
  private readonly cacheDir: string;
  private readonly sessions = new PlaybackSessionStore();
  private readonly externalServer = new ExternalStreamServer();
  private readonly probeCache = new Map<string, VideoProbeInfo>();
  private readonly audioProbeCache = new Map<string, AudioProbeInfo>();
  private readonly inFlightJobs = new Map<string, InFlightJob>();
  private readonly recentToolVideos = new Map<string, number>();
  private settings: VideoSettingsValues = DEFAULT_VIDEO_SETTINGS;

  constructor(options?: { cacheDir?: string }) {
    this.cacheDir = options?.cacheDir ?? getDefaultCacheDir();
  }

  getSettings(): VideoSettingsValues {
    return this.settings;
  }

  updateSettings(next: VideoSettingsValues): void {
    this.settings = next;
  }

  markToolVideoPosted(agentId: string, resolvedPath: string): void {
    const key = `${agentId}|${normalizePathKey(resolvedPath)}`;
    this.recentToolVideos.set(key, Date.now() + TOOL_DEDUPE_TTL_MS);
    this.sweepRecentToolVideos();
  }

  wasToolVideoPostedRecently(agentId: string, resolvedPath: string): boolean {
    this.sweepRecentToolVideos();
    const key = `${agentId}|${normalizePathKey(resolvedPath)}`;
    const expiresAt = this.recentToolVideos.get(key);
    return expiresAt !== undefined && Date.now() < expiresAt;
  }

  private sweepRecentToolVideos(): void {
    const now = Date.now();
    for (const [key, expiresAt] of this.recentToolVideos) {
      if (now >= expiresAt) {
        this.recentToolVideos.delete(key);
      }
    }
  }

  private async getProbe(resolvedPath: string): Promise<VideoProbeInfo> {
    const info = await stat(resolvedPath);
    const cacheKey = `${normalizePathKey(resolvedPath)}|${Math.floor(info.mtimeMs)}|${info.size}|${this.settings.maxDurationMinutes}`;
    const cached = this.probeCache.get(cacheKey);
    if (cached) return cached;

    const probed = await probeVideoFile(resolvedPath, this.settings.maxDurationMinutes);
    if (this.probeCache.size > 256) {
      const oldest = this.probeCache.keys().next().value;
      if (oldest !== undefined) this.probeCache.delete(oldest);
    }
    this.probeCache.set(cacheKey, probed);
    return probed;
  }

  async buildCardData(input: {
    path: string;
    cwd?: string;
    caption?: string;
    source: "tool" | "auto" | "file";
  }): Promise<VideoCardData> {
    const resolved = resolveVideoPath(input.path, input.cwd);
    const probe = await this.getProbe(resolved.resolvedPath);
    const dirs = await ensureCacheDirs(this.cacheDir);
    const thumbKey = computeCacheKey(
      resolved.resolvedPath,
      probe.mtimeMs,
      probe.sizeBytes,
      "thumb-v1",
    );
    const thumbnailDataUrl = await extractThumbnailDataUrl(
      resolved.resolvedPath,
      dirs.thumbs,
      thumbKey,
      probe.durationSec,
    );

    const raw: VideoCardData = {
      path: resolved.resolvedPath,
      displayPath: resolved.displayPath,
      fileName: resolved.fileName,
      ...(input.cwd ? { cwd: input.cwd } : {}),
      ...(resolved.relativeWorkspacePath
        ? { relativeWorkspacePath: resolved.relativeWorkspacePath }
        : {}),
      sizeBytes: probe.sizeBytes,
      durationSec: probe.durationSec,
      width: probe.width,
      height: probe.height,
      videoCodec: probe.videoCodec,
      audioCodec: probe.audioCodec,
      canDirectPlayOriginal: probe.canDirectPlayOriginal,
      exceedsMaxDuration: probe.exceedsMaxDuration,
      thumbnailDataUrl,
      ...(input.caption?.trim() ? { caption: input.caption.trim() } : {}),
      source: input.source,
    };

    return videoCardDataSchema.parse(raw);
  }

  private async runOrJoinTranscode(input: {
    cacheKey: string;
    outPath: string;
    sourcePath: string;
    mode: "preview" | "remux-original";
    probe: VideoProbeInfo;
    onProgress: (percent: number) => void;
    signal?: AbortSignal;
  }): Promise<PrepareFmp4Result> {
    let job = this.inFlightJobs.get(input.cacheKey);
    if (!job) {
      const controller = new AbortController();
      const listeners = new Set<(percent: number) => void>();
      const createdJob: InFlightJob = {
        controller,
        listeners,
        subscribers: 0,
        lastPercent: 0,
        promise: Promise.resolve({
          outPath: input.outPath,
          totalBytes: 0,
          mimeType: "video/mp4",
          mimeCodec: "",
        }),
      };
      createdJob.promise = prepareFmp4File({
        sourcePath: input.sourcePath,
        outPath: input.outPath,
        mode: input.mode,
        probe: input.probe,
        signal: controller.signal,
        onProgress: (pct) => {
          createdJob.lastPercent = pct;
          for (const listener of createdJob.listeners) {
            listener(pct);
          }
        },
      }).finally(() => {
        this.inFlightJobs.delete(input.cacheKey);
        const limitBytes = this.settings.cacheLimitMb * 1024 * 1024;
        void pruneCacheLru(this.cacheDir, limitBytes).catch(() => undefined);
      });
      this.inFlightJobs.set(input.cacheKey, createdJob);
      job = createdJob;
    }

    job.subscribers += 1;
    job.listeners.add(input.onProgress);
    if (job.lastPercent > 0) {
      input.onProgress(job.lastPercent);
    }

    let decremented = false;
    const releaseSubscriber = () => {
      if (decremented || !job) return;
      decremented = true;
      job.listeners.delete(input.onProgress);
      job.subscribers = Math.max(0, job.subscribers - 1);
    };

    const onAbort = () => {
      if (!job) return;
      releaseSubscriber();
      if (job.subscribers <= 0) {
        job.controller.abort();
      }
    };

    input.signal?.addEventListener("abort", onAbort, { once: true });
    try {
      return await job.promise;
    } finally {
      input.signal?.removeEventListener("abort", onAbort);
      releaseSubscriber();
    }
  }

  async prepareStream(
    input: {
      path: string;
      cwd?: string;
      quality: VideoQuality;
      preferFmp4: boolean;
    },
    pushEvent: (event: VideoPrepareEvent) => Promise<void>,
    signal?: AbortSignal,
  ): Promise<void> {
    try {
      await pushEvent({
        type: "progress",
        stage: "probing",
        percent: 0,
        message: "Reading media info…",
      });

      const resolved = resolveVideoPath(input.path, input.cwd);
      const probe = await this.getProbe(resolved.resolvedPath);
      const directMaxBytes = this.settings.directPlayMaxMb * 1024 * 1024;
      const warning = probe.exceedsMaxDuration
        ? `Video exceeds ${this.settings.maxDurationMinutes} minutes; consider Open / Download if loading is slow.`
        : undefined;

      // Case 1: Original quality requested.
      if (input.quality === "original") {
        if (!probe.canDirectPlayOriginal) {
          await pushEvent({
            type: "error",
            message:
              "This container/codec (e.g. MKV/HEVC) cannot play natively at original quality. Use 720p preview or Open / Download.",
          });
          return;
        }
        if (input.preferFmp4 && probe.sizeBytes > directMaxBytes) {
          const dirs = await ensureCacheDirs(this.cacheDir);
          const cacheKey = computeCacheKey(
            resolved.resolvedPath,
            probe.mtimeMs,
            probe.sizeBytes,
            "orig-remux-fmp4-v1",
          );
          const outPath = path.join(dirs.streams, `${cacheKey}.mp4`);
          let cachedSize: number | null = null;
          try {
            const existing = await stat(outPath);
            if (existing.isFile() && existing.size > 0) cachedSize = existing.size;
          } catch {
            // Cache miss.
          }

          let result: PrepareFmp4Result;
          if (cachedSize !== null) {
            await touchCacheFile(outPath);
            result = {
              outPath,
              totalBytes: cachedSize,
              mimeType: "video/mp4",
              mimeCodec: probe.originalMimeCodec,
            };
          } else {
            await pushEvent({
              type: "progress",
              stage: "remuxing",
              percent: 0,
              message: "Remuxing lossless stream…",
            });
            result = await this.runOrJoinTranscode({
              cacheKey,
              outPath,
              sourcePath: resolved.resolvedPath,
              mode: "remux-original",
              probe,
              signal,
              onProgress: (percent) => {
                void pushEvent({
                  type: "progress",
                  stage: "remuxing",
                  percent,
                  message: `Remuxing original ${percent}%`,
                });
              },
            });
          }

          const sessionId = this.sessions.createSession(result.outPath, result.totalBytes);
          await pushEvent({
            type: "ready",
            sessionId,
            totalBytes: result.totalBytes,
            mimeType: result.mimeType,
            mimeCodec: result.mimeCodec,
            isFragmented: true,
            quality: "original",
            usedOriginal: true,
            durationSec: probe.durationSec,
            width: probe.width,
            height: probe.height,
            ...(warning ? { warning } : {}),
          });
          return;
        }

        const sessionId = this.sessions.createSession(resolved.resolvedPath, probe.sizeBytes);
        await pushEvent({
          type: "ready",
          sessionId,
          totalBytes: probe.sizeBytes,
          mimeType: probe.mimeType,
          mimeCodec: probe.originalMimeCodec,
          isFragmented: false,
          quality: "original",
          usedOriginal: true,
          durationSec: probe.durationSec,
          width: probe.width,
          height: probe.height,
          ...(warning ? { warning } : {}),
        });
        return;
      }

      // Case 2: Preview quality — direct serve small compatible MP4 without transcoding.
      if (probe.sizeBytes <= directMaxBytes && probe.canDirectPlayOriginal) {
        const sessionId = this.sessions.createSession(resolved.resolvedPath, probe.sizeBytes);
        await pushEvent({
          type: "ready",
          sessionId,
          totalBytes: probe.sizeBytes,
          mimeType: probe.mimeType,
          mimeCodec: probe.originalMimeCodec,
          isFragmented: false,
          quality: "preview",
          usedOriginal: true,
          durationSec: probe.durationSec,
          width: probe.width,
          height: probe.height,
          ...(warning ? { warning } : {}),
        });
        return;
      }

      // Case 3: Transcode / serve cached 720p fMP4 preview.
      const dirs = await ensureCacheDirs(this.cacheDir);
      const cacheKey = computeCacheKey(
        resolved.resolvedPath,
        probe.mtimeMs,
        probe.sizeBytes,
        "preview-720p-fmp4-v1",
      );
      const outPath = path.join(dirs.streams, `${cacheKey}.mp4`);
      const previewMimeCodec = getPreviewMimeCodec(probe.audioCodec !== null);
      let cachedSize: number | null = null;
      try {
        const existing = await stat(outPath);
        if (existing.isFile() && existing.size > 0) cachedSize = existing.size;
      } catch {
        // Cache miss.
      }

      let result: PrepareFmp4Result;
      if (cachedSize !== null) {
        await touchCacheFile(outPath);
        result = {
          outPath,
          totalBytes: cachedSize,
          mimeType: "video/mp4",
          mimeCodec: previewMimeCodec,
        };
      } else {
        await pushEvent({
          type: "progress",
          stage: "transcoding",
          percent: 0,
          message: "Preparing 720p stream preview…",
        });
        result = await this.runOrJoinTranscode({
          cacheKey,
          outPath,
          sourcePath: resolved.resolvedPath,
          mode: "preview",
          probe,
          signal,
          onProgress: (percent) => {
            void pushEvent({
              type: "progress",
              stage: "transcoding",
              percent,
              message: `Transcoding 720p preview ${percent}%`,
            });
          },
        });
      }

      const sessionId = this.sessions.createSession(result.outPath, result.totalBytes);
      await pushEvent({
        type: "ready",
        sessionId,
        totalBytes: result.totalBytes,
        mimeType: result.mimeType,
        mimeCodec: result.mimeCodec,
        isFragmented: true,
        quality: "preview",
        usedOriginal: false,
        durationSec: probe.durationSec,
        width: probe.width,
        height: probe.height,
        ...(warning ? { warning } : {}),
      });
    } catch (error) {
      if (signal?.aborted) return;
      const message = error instanceof Error ? error.message : String(error);
      await pushEvent({ type: "error", message });
    }
  }

  async readChunk(sessionId: string, offset: number, length: number): Promise<Uint8Array> {
    return this.sessions.readChunk(sessionId, offset, length);
  }

  async externalAccess(input: {
    path: string;
    cwd?: string;
    platform: "web" | "ios" | "android";
    action: "open" | "download";
  }): Promise<
    | { mode: "opened"; message: string }
    | { mode: "url"; url: string; hostHint: string; expiresAtMs: number }
  > {
    const resolved = resolveMediaPath(input.path, input.cwd);
    const info = await stat(resolved.resolvedPath);
    if (!info.isFile()) {
      throw new Error(`Not a regular file: ${resolved.resolvedPath}`);
    }

    if (input.platform === "web" && input.action === "open") {
      openInDesktopPlayer(resolved.resolvedPath);
      return {
        mode: "opened",
        message: `Opened ${resolved.fileName} in default player`,
      };
    }

    const issued = await this.externalServer.issueUrl({
      filePath: resolved.resolvedPath,
      fileName: resolved.fileName,
      mimeType: mimeTypeForPath(resolved.resolvedPath),
      platform: input.platform,
      action: input.action,
      configuredHost: this.settings.externalStreamHost,
      configuredPort: this.settings.externalStreamPort,
      useWatchPage: input.platform !== "web" && input.action === "open",
      localhostOnly: input.platform === "web",
    });
    return {
      mode: "url",
      url: issued.url,
      hostHint: issued.hostHint,
      expiresAtMs: issued.expiresAtMs,
    };
  }

  async issueDirectStreamUrl(input: {
    path: string;
    cwd?: string;
  }): Promise<{
    url: string;
    pingUrl: string;
    mimeType: string;
    fileName: string;
    expiresAtMs: number;
    desktopDirectPlay: boolean;
  }> {
    const resolved = resolveMediaPath(input.path, input.cwd);
    const info = await stat(resolved.resolvedPath);
    if (!info.isFile()) {
      throw new Error(`Not a regular file: ${resolved.resolvedPath}`);
    }
    const mimeType = mimeTypeForPath(resolved.resolvedPath);
    const issued = await this.externalServer.issueUrl({
      filePath: resolved.resolvedPath,
      fileName: resolved.fileName,
      mimeType,
      platform: "web",
      action: "open",
      configuredHost: "",
      configuredPort: this.settings.externalStreamPort,
      localhostOnly: true,
    });
    return {
      url: issued.url,
      pingUrl: issued.pingUrl,
      mimeType,
      fileName: resolved.fileName,
      expiresAtMs: issued.expiresAtMs,
      desktopDirectPlay: this.settings.desktopDirectPlay,
    };
  }

  private async getAudioProbe(resolvedPath: string): Promise<AudioProbeInfo> {
    const info = await stat(resolvedPath);
    const cacheKey = `${normalizePathKey(resolvedPath)}|${Math.floor(info.mtimeMs)}|${info.size}`;
    const cached = this.audioProbeCache.get(cacheKey);
    if (cached) return cached;

    const probed = await probeAudioFile(resolvedPath);
    if (this.audioProbeCache.size > 256) {
      const oldest = this.audioProbeCache.keys().next().value;
      if (oldest !== undefined) this.audioProbeCache.delete(oldest);
    }
    this.audioProbeCache.set(cacheKey, probed);
    return probed;
  }

  async probeAudio(input: { path: string; cwd?: string }): Promise<AudioCardData> {
    const resolved = resolveAudioPath(input.path, input.cwd);
    const probe = await this.getAudioProbe(resolved.resolvedPath);
    return audioCardDataSchema.parse({
      path: resolved.resolvedPath,
      displayPath: resolved.displayPath,
      fileName: resolved.fileName,
      ...(input.cwd ? { cwd: input.cwd } : {}),
      ...(resolved.relativeWorkspacePath
        ? { relativeWorkspacePath: resolved.relativeWorkspacePath }
        : {}),
      sizeBytes: probe.sizeBytes,
      durationSec: probe.durationSec,
      audioCodec: probe.audioCodec,
      sampleRate: probe.sampleRate,
      channels: probe.channels,
      bitrateKbps: probe.bitrateKbps,
      mimeType: probe.mimeType,
      canDirectPlayMobile: probe.canDirectPlayMobile,
    });
  }

  async prepareAudio(input: {
    path: string;
    cwd?: string;
    platform: "web" | "ios" | "android";
  }): Promise<{
    sessionId: string;
    totalBytes: number;
    mimeType: string;
    durationSec: number | null;
    transcoded: boolean;
  }> {
    const resolved = resolveAudioPath(input.path, input.cwd);
    const probe = await this.getAudioProbe(resolved.resolvedPath);

    if (input.platform === "ios" && !probe.canDirectPlayMobile) {
      const dirs = await ensureCacheDirs(this.cacheDir);
      const cacheKey = computeCacheKey(
        resolved.resolvedPath,
        probe.mtimeMs,
        probe.sizeBytes,
        "audio-aac-192k-v1",
      );
      const outPath = path.join(dirs.streams, `${cacheKey}.m4a`);
      let cachedSize: number | null = null;
      try {
        const existing = await stat(outPath);
        if (existing.isFile() && existing.size > 0) cachedSize = existing.size;
      } catch {
        // Cache miss.
      }
      let totalBytes: number;
      let mimeType = "audio/mp4";
      if (cachedSize !== null) {
        await touchCacheFile(outPath);
        totalBytes = cachedSize;
      } else {
        const converted = await transcodeAudioToM4a({
          sourcePath: resolved.resolvedPath,
          outPath,
        });
        totalBytes = converted.totalBytes;
        mimeType = converted.mimeType;
        const limitBytes = this.settings.cacheLimitMb * 1024 * 1024;
        void pruneCacheLru(this.cacheDir, limitBytes).catch(() => undefined);
      }
      const sessionId = this.sessions.createSession(outPath, totalBytes);
      return {
        sessionId,
        totalBytes,
        mimeType,
        durationSec: probe.durationSec,
        transcoded: true,
      };
    }

    const sessionId = this.sessions.createSession(resolved.resolvedPath, probe.sizeBytes);
    return {
      sessionId,
      totalBytes: probe.sizeBytes,
      mimeType: probe.mimeType,
      durationSec: probe.durationSec,
      transcoded: false,
    };
  }

  async getCacheStats() {
    await ensureCacheDirs(this.cacheDir);
    return getCacheStats(this.cacheDir, this.settings.cacheLimitMb * 1024 * 1024);
  }

  async clearCache() {
    await ensureCacheDirs(this.cacheDir);
    return clearCache(this.cacheDir);
  }

  async dispose(): Promise<void> {
    for (const job of this.inFlightJobs.values()) {
      job.controller.abort();
    }
    this.inFlightJobs.clear();
    this.sessions.dispose();
    await this.externalServer.dispose();
  }
}
