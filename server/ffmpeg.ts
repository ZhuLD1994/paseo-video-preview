import { existsSync } from "node:fs";
import { readFile, rename, stat, unlink } from "node:fs/promises";
import path from "node:path";
import { execCommand, spawnProcess, terminateProcess } from "@getpaseo/plugin/server";
import { MAX_THUMBNAIL_DATA_URL_BYTES } from "../shared/video.js";

export interface VideoProbeInfo {
  resolvedPath: string;
  sizeBytes: number;
  mtimeMs: number;
  durationSec: number | null;
  width: number | null;
  height: number | null;
  videoCodec: string | null;
  audioCodec: string | null;
  videoProfile: string | null;
  videoLevel: number | null;
  mimeType: string;
  canDirectPlayOriginal: boolean;
  exceedsMaxDuration: boolean;
  originalMimeCodec: string;
}

const binaryCache = new Map<string, string>();

const MIME_BY_EXT: Record<string, string> = {
  mp4: "video/mp4",
  m4v: "video/mp4",
  mov: "video/quicktime",
  webm: "video/webm",
  mkv: "video/x-matroska",
  mp3: "audio/mpeg",
  wav: "audio/wav",
  m4a: "audio/mp4",
  aac: "audio/aac",
  ogg: "audio/ogg",
  opus: "audio/ogg",
  flac: "audio/flac",
};

const MOBILE_NATIVE_AUDIO_EXTS = new Set(["mp3", "wav", "m4a", "aac"]);

export interface AudioProbeInfo {
  resolvedPath: string;
  sizeBytes: number;
  mtimeMs: number;
  durationSec: number | null;
  audioCodec: string | null;
  sampleRate: number | null;
  channels: number | null;
  bitrateKbps: number | null;
  mimeType: string;
  canDirectPlayMobile: boolean;
}

export function mimeTypeForPath(filePath: string): string {
  const ext = path.extname(filePath).slice(1).toLowerCase();
  return MIME_BY_EXT[ext] ?? "application/octet-stream";
}

export async function findBinary(name: "ffmpeg" | "ffprobe"): Promise<string> {
  const cached = binaryCache.get(name);
  if (cached) return cached;

  const envVar = name === "ffmpeg" ? process.env.FFMPEG_PATH : process.env.FFPROBE_PATH;
  const envOverride = envVar?.trim();
  if (envOverride && existsSync(envOverride)) {
    binaryCache.set(name, envOverride);
    return envOverride;
  }

  try {
    await execCommand(name, ["-version"], { timeout: 5000 });
    binaryCache.set(name, name);
    return name;
  } catch {
    const candidates =
      process.platform === "win32"
        ? [
            `C:\\ffmpeg\\bin\\${name}.exe`,
            `C:\\ProgramData\\chocolatey\\bin\\${name}.exe`,
            `C:\\Tools\\ffmpeg\\bin\\${name}.exe`,
          ]
        : process.platform === "darwin"
          ? [`/opt/homebrew/bin/${name}`, `/usr/local/bin/${name}`]
          : [`/usr/bin/${name}`, `/usr/local/bin/${name}`];
    for (const candidate of candidates) {
      if (existsSync(candidate)) {
        binaryCache.set(name, candidate);
        return candidate;
      }
    }
    throw new Error(`Could not find "${name}". Ensure FFmpeg is installed and available on PATH.`);
  }
}

function parseRotationDegrees(stream: Record<string, unknown>): number {
  const tags = stream.tags as Record<string, unknown> | undefined;
  if (tags && tags.rotate !== undefined) {
    const parsed = Number(tags.rotate);
    if (Number.isFinite(parsed)) return parsed;
  }
  const sideDataList = stream.side_data_list;
  if (Array.isArray(sideDataList)) {
    for (const item of sideDataList) {
      if (item && typeof item === "object" && "rotation" in item) {
        const parsed = Number((item as { rotation?: unknown }).rotation);
        if (Number.isFinite(parsed)) return parsed;
      }
    }
  }
  return 0;
}

export function buildAvcMimeCodec(
  profile: string | null,
  level: number | null,
  audioCodec: string | null,
): string {
  const normalizedProfile = (profile ?? "").toLowerCase();
  let prefix = "42E0";
  if (normalizedProfile.includes("high")) {
    prefix = "6400";
  } else if (normalizedProfile.includes("main")) {
    prefix = "4D40";
  } else if (normalizedProfile.includes("constrained baseline")) {
    prefix = "42E0";
  } else if (normalizedProfile.includes("baseline")) {
    prefix = "4200";
  }
  const validLevel = level && Number.isInteger(level) && level > 0 && level <= 255 ? level : 31;
  const levelHex = validLevel.toString(16).toUpperCase().padStart(2, "0");
  const avc = `avc1.${prefix}${levelHex}`;
  if (audioCodec === "aac") {
    return `video/mp4; codecs="${avc}, mp4a.40.2"`;
  }
  if (audioCodec === "mp3") {
    return `video/mp4; codecs="${avc}, mp4a.40.34"`;
  }
  return `video/mp4; codecs="${avc}"`;
}

export async function probeVideoFile(
  resolvedPath: string,
  maxDurationMinutes: number,
): Promise<VideoProbeInfo> {
  const fileStat = await stat(resolvedPath);
  if (!fileStat.isFile()) {
    throw new Error(`Not a regular file: ${resolvedPath}`);
  }
  const ffprobe = await findBinary("ffprobe");
  const { stdout } = await execCommand(
    ffprobe,
    [
      "-v",
      "error",
      "-print_format",
      "json",
      "-show_format",
      "-show_streams",
      resolvedPath,
    ],
    { timeout: 15000, maxBuffer: 4 * 1024 * 1024 },
  );

  const parsed = JSON.parse(stdout) as {
    format?: { duration?: string | number };
    streams?: Array<Record<string, unknown>>;
  };
  const streams = Array.isArray(parsed.streams) ? parsed.streams : [];
  const videoStream = streams.find((s) => s.codec_type === "video");
  const audioStream = streams.find((s) => s.codec_type === "audio");

  let durationSec: number | null = null;
  const formatDuration = Number(parsed.format?.duration);
  if (Number.isFinite(formatDuration) && formatDuration >= 0) {
    durationSec = formatDuration;
  } else if (videoStream?.duration !== undefined) {
    const streamDuration = Number(videoStream.duration);
    if (Number.isFinite(streamDuration) && streamDuration >= 0) {
      durationSec = streamDuration;
    }
  }

  let width: number | null =
    videoStream && Number.isFinite(Number(videoStream.width)) && Number(videoStream.width) > 0
      ? Math.round(Number(videoStream.width))
      : null;
  let height: number | null =
    videoStream && Number.isFinite(Number(videoStream.height)) && Number(videoStream.height) > 0
      ? Math.round(Number(videoStream.height))
      : null;

  if (videoStream && width && height) {
    const rotation = Math.abs(Math.round(parseRotationDegrees(videoStream))) % 180;
    if (rotation === 90) {
      const tmp = width;
      width = height;
      height = tmp;
    }
  }

  const videoCodec =
    typeof videoStream?.codec_name === "string" ? videoStream.codec_name.toLowerCase() : null;
  const audioCodec =
    typeof audioStream?.codec_name === "string" ? audioStream.codec_name.toLowerCase() : null;
  const videoProfile =
    typeof videoStream?.profile === "string" ? videoStream.profile : null;
  const rawLevel = Number(videoStream?.level);
  const videoLevel = Number.isInteger(rawLevel) && rawLevel > 0 ? rawLevel : null;

  const ext = path.extname(resolvedPath).slice(1).toLowerCase();
  const canDirectPlayOriginal =
    (ext === "mp4" || ext === "m4v") &&
    videoCodec === "h264" &&
    (audioCodec === null || audioCodec === "aac" || audioCodec === "mp3");

  const exceedsMaxDuration =
    durationSec !== null && durationSec > maxDurationMinutes * 60;

  return {
    resolvedPath,
    sizeBytes: fileStat.size,
    mtimeMs: fileStat.mtimeMs,
    durationSec,
    width,
    height,
    videoCodec,
    audioCodec,
    videoProfile,
    videoLevel,
    mimeType: mimeTypeForPath(resolvedPath),
    canDirectPlayOriginal,
    exceedsMaxDuration,
    originalMimeCodec:
      videoCodec === "h264"
        ? buildAvcMimeCodec(videoProfile, videoLevel, audioCodec)
        : mimeTypeForPath(resolvedPath),
  };
}

async function runThumbnailPass(
  ffmpeg: string,
  resolvedPath: string,
  outTmp: string,
  seekSec: number,
  maxWidth: number,
  quality: number,
): Promise<boolean> {
  try {
    await unlink(outTmp);
  } catch {
    // Ignore missing tmp.
  }
  const args = [
    "-y",
    ...(seekSec > 0 ? ["-ss", seekSec.toFixed(2)] : []),
    "-i",
    resolvedPath,
    "-frames:v",
    "1",
    "-vf",
    `scale='min(${maxWidth},iw)':-2`,
    "-q:v",
    String(quality),
    "-f",
    "image2",
    "-update",
    "1",
    outTmp,
  ];
  try {
    await execCommand(ffmpeg, args, { timeout: 15000 });
    const info = await stat(outTmp);
    return info.isFile() && info.size > 0;
  } catch {
    return false;
  }
}

function bufferToJpegDataUrl(bytes: Buffer): string {
  return `data:image/jpeg;base64,${bytes.toString("base64")}`;
}

export async function extractThumbnailDataUrl(
  resolvedPath: string,
  thumbsDir: string,
  cacheKey: string,
  durationSec: number | null,
): Promise<string | null> {
  const thumbPath = path.join(thumbsDir, `${cacheKey}.jpg`);
  try {
    const existing = await readFile(thumbPath);
    const dataUrl = bufferToJpegDataUrl(existing);
    if (existing.length > 0 && dataUrl.length <= MAX_THUMBNAIL_DATA_URL_BYTES) {
      return dataUrl;
    }
  } catch {
    // Cache miss.
  }

  let ffmpeg: string;
  try {
    ffmpeg = await findBinary("ffmpeg");
  } catch {
    return null;
  }

  const tmpPath = path.join(thumbsDir, `${cacheKey}.${process.pid}.${Date.now()}.tmp.jpg`);
  const seekSec =
    durationSec !== null && durationSec > 2 ? Math.min(1.5, durationSec * 0.1) : 0;

  try {
    let ok = await runThumbnailPass(ffmpeg, resolvedPath, tmpPath, seekSec, 320, 8);
    if (!ok && seekSec > 0) {
      ok = await runThumbnailPass(ffmpeg, resolvedPath, tmpPath, 0, 320, 8);
    }
    if (!ok) return null;

    let bytes = await readFile(tmpPath);
    let dataUrl = bufferToJpegDataUrl(bytes);
    if (dataUrl.length > MAX_THUMBNAIL_DATA_URL_BYTES) {
      const okSmall = await runThumbnailPass(ffmpeg, resolvedPath, tmpPath, seekSec, 240, 14);
      if (!okSmall && seekSec > 0) {
        await runThumbnailPass(ffmpeg, resolvedPath, tmpPath, 0, 240, 14);
      }
      bytes = await readFile(tmpPath);
      dataUrl = bufferToJpegDataUrl(bytes);
    }
    if (dataUrl.length > MAX_THUMBNAIL_DATA_URL_BYTES) {
      await unlink(tmpPath).catch(() => undefined);
      return null;
    }

    await rename(tmpPath, thumbPath);
    return dataUrl;
  } catch {
    await unlink(tmpPath).catch(() => undefined);
    return null;
  }
}

export interface PrepareFmp4Options {
  sourcePath: string;
  outPath: string;
  mode: "preview" | "remux-original";
  probe: VideoProbeInfo;
  onProgress?: (percent: number) => void;
  signal?: AbortSignal;
}

export interface PrepareFmp4Result {
  outPath: string;
  totalBytes: number;
  mimeType: string;
  mimeCodec: string;
}

function choosePreviewRates(durationSec: number | null): {
  crf: string;
  maxrate: string;
  bufsize: string;
} {
  if (durationSec !== null && durationSec > 360) {
    return { crf: "28", maxrate: "600k", bufsize: "1200k" };
  }
  if (durationSec !== null && durationSec > 120) {
    return { crf: "26", maxrate: "850k", bufsize: "1700k" };
  }
  return { crf: "24", maxrate: "1200k", bufsize: "2400k" };
}

export function getPreviewMimeCodec(hasAudio: boolean): string {
  return hasAudio
    ? 'video/mp4; codecs="avc1.42E01F, mp4a.40.2"'
    : 'video/mp4; codecs="avc1.42E01F"';
}

export async function prepareFmp4File(
  options: PrepareFmp4Options,
): Promise<PrepareFmp4Result> {
  const ffmpeg = await findBinary("ffmpeg");
  const hasAudio = options.probe.audioCodec !== null;
  const tmpOutPath = `${options.outPath}.${process.pid}.${Date.now()}.tmp`;

  const args = ["-y", "-i", options.sourcePath, "-map", "0:v:0"];
  if (hasAudio) {
    args.push("-map", "0:a:0?");
  } else {
    args.push("-an");
  }

  let mimeCodec: string;
  if (options.mode === "preview") {
    const rates = choosePreviewRates(options.probe.durationSec);
    args.push(
      "-vf",
      "scale='min(1280,iw)':'min(720,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2",
      "-c:v",
      "libx264",
      "-preset",
      "veryfast",
      "-profile:v",
      "baseline",
      "-level",
      "3.1",
      "-pix_fmt",
      "yuv420p",
      "-crf",
      rates.crf,
      "-maxrate",
      rates.maxrate,
      "-bufsize",
      rates.bufsize,
      "-g",
      "48",
      "-keyint_min",
      "48",
      "-sc_threshold",
      "0",
    );
    if (hasAudio) {
      args.push("-c:a", "aac", "-b:a", "64k", "-ac", "2");
    }
    mimeCodec = getPreviewMimeCodec(hasAudio);
  } else {
    args.push("-c", "copy");
    mimeCodec = options.probe.originalMimeCodec;
  }

  // NOTE: Do NOT add +faststart here — it conflicts with +empty_moov in ffmpeg.
  args.push(
    "-f",
    "mp4",
    "-movflags",
    "frag_keyframe+empty_moov+default_base_moof",
    "-progress",
    "pipe:1",
    "-nostats",
    tmpOutPath,
  );

  if (options.signal?.aborted) {
    throw new Error("Video preparation aborted.");
  }

  await new Promise<void>((resolve, reject) => {
    const child = spawnProcess(ffmpeg, args, { stdio: "pipe" });
    let stderrTail = "";
    let stdoutBuf = "";
    let settled = false;

    const cleanupTmp = () => {
      void unlink(tmpOutPath).catch(() => undefined);
    };

    const finishError = (err: Error) => {
      if (settled) return;
      settled = true;
      options.signal?.removeEventListener("abort", onAbort);
      cleanupTmp();
      reject(err);
    };

    const onAbort = () => {
      void terminateProcess(child).catch(() => undefined);
      finishError(new Error("Video preparation aborted."));
    };
    options.signal?.addEventListener("abort", onAbort, { once: true });

    const totalUs =
      options.probe.durationSec && options.probe.durationSec > 0
        ? options.probe.durationSec * 1_000_000
        : 0;

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdoutBuf += chunk;
      const lines = stdoutBuf.split(/\r?\n/);
      stdoutBuf = lines.pop() ?? "";
      if (!totalUs || !options.onProgress) return;
      const reportProgress = options.onProgress;
      for (const line of lines) {
        if (line.startsWith("out_time_us=")) {
          const val = Number(line.slice("out_time_us=".length));
          if (Number.isFinite(val) && val >= 0) {
            const pct = Math.min(99, Math.max(0, Math.round((val / totalUs) * 100)));
            reportProgress(pct);
          }
        }
      }
    });

    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      stderrTail += chunk;
      if (stderrTail.length > 2000) {
        stderrTail = stderrTail.slice(-2000);
      }
    });

    child.once("error", (err) => {
      finishError(new Error(`Failed to run ffmpeg: ${err.message}`));
    });

    child.once("close", (code) => {
      if (settled) return;
      settled = true;
      options.signal?.removeEventListener("abort", onAbort);
      if (code === 0) {
        resolve();
      } else {
        cleanupTmp();
        const detail = stderrTail.trim().split(/\r?\n/).slice(-3).join(" | ");
        reject(
          new Error(`ffmpeg exited with code ${code ?? "null"}${detail ? `: ${detail}` : ""}`),
        );
      }
    });
  });

  await rename(tmpOutPath, options.outPath);
  const outStat = await stat(options.outPath);
  options.onProgress?.(100);

  return {
    outPath: options.outPath,
    totalBytes: outStat.size,
    mimeType: "video/mp4",
    mimeCodec,
  };
}

export async function probeAudioFile(resolvedPath: string): Promise<AudioProbeInfo> {
  const fileStat = await stat(resolvedPath);
  if (!fileStat.isFile()) {
    throw new Error(`Not a regular file: ${resolvedPath}`);
  }
  const ffprobe = await findBinary("ffprobe");
  const { stdout } = await execCommand(
    ffprobe,
    [
      "-v",
      "error",
      "-print_format",
      "json",
      "-show_format",
      "-show_streams",
      resolvedPath,
    ],
    { timeout: 15000, maxBuffer: 2 * 1024 * 1024 },
  );

  const parsed = JSON.parse(stdout) as {
    format?: { duration?: string | number; bit_rate?: string | number };
    streams?: Array<Record<string, unknown>>;
  };
  const streams = Array.isArray(parsed.streams) ? parsed.streams : [];
  const audioStream = streams.find((s) => s.codec_type === "audio");

  let durationSec: number | null = null;
  const formatDuration = Number(parsed.format?.duration);
  if (Number.isFinite(formatDuration) && formatDuration >= 0) {
    durationSec = formatDuration;
  } else if (audioStream?.duration !== undefined) {
    const streamDuration = Number(audioStream.duration);
    if (Number.isFinite(streamDuration) && streamDuration >= 0) {
      durationSec = streamDuration;
    }
  }

  const audioCodec =
    typeof audioStream?.codec_name === "string" ? audioStream.codec_name.toLowerCase() : null;
  const rawSampleRate = Number(audioStream?.sample_rate);
  const sampleRate =
    Number.isInteger(rawSampleRate) && rawSampleRate > 0 ? rawSampleRate : null;
  const rawChannels = Number(audioStream?.channels);
  const channels = Number.isInteger(rawChannels) && rawChannels > 0 ? rawChannels : null;

  const rawBitrate = Number(audioStream?.bit_rate ?? parsed.format?.bit_rate);
  let bitrateKbps: number | null = null;
  if (Number.isFinite(rawBitrate) && rawBitrate > 0) {
    bitrateKbps = Math.max(1, Math.round(rawBitrate / 1000));
  } else if (durationSec && durationSec > 0 && fileStat.size > 0) {
    bitrateKbps = Math.max(1, Math.round((fileStat.size * 8) / durationSec / 1000));
  }

  const ext = path.extname(resolvedPath).slice(1).toLowerCase();
  return {
    resolvedPath,
    sizeBytes: fileStat.size,
    mtimeMs: fileStat.mtimeMs,
    durationSec,
    audioCodec,
    sampleRate,
    channels,
    bitrateKbps,
    mimeType: mimeTypeForPath(resolvedPath),
    canDirectPlayMobile: MOBILE_NATIVE_AUDIO_EXTS.has(ext),
  };
}

export async function transcodeAudioToM4a(options: {
  sourcePath: string;
  outPath: string;
  signal?: AbortSignal;
}): Promise<{ outPath: string; totalBytes: number; mimeType: string }> {
  const ffmpeg = await findBinary("ffmpeg");
  const tmpOutPath = `${options.outPath}.${process.pid}.${Date.now()}.tmp.m4a`;
  const args = [
    "-y",
    "-i",
    options.sourcePath,
    "-vn",
    "-c:a",
    "aac",
    "-b:a",
    "192k",
    "-movflags",
    "+faststart",
    "-f",
    "ipod",
    tmpOutPath,
  ];
  try {
    await execCommand(ffmpeg, args, { timeout: 120000, signal: options.signal });
    await rename(tmpOutPath, options.outPath);
  } catch (err) {
    await unlink(tmpOutPath).catch(() => undefined);
    throw err;
  }
  const outStat = await stat(options.outPath);
  return {
    outPath: options.outPath,
    totalBytes: outStat.size,
    mimeType: "audio/mp4",
  };
}
