import path from "node:path";
import { AUDIO_EXTENSIONS, MEDIA_EXTENSIONS, VIDEO_EXTENSIONS } from "../shared/video.js";

const VIDEO_EXT_SET = new Set<string>(VIDEO_EXTENSIONS);
const AUDIO_EXT_SET = new Set<string>(AUDIO_EXTENSIONS);
const MEDIA_EXT_SET = new Set<string>(MEDIA_EXTENSIONS);
const WINDOWS_FILE_URL_RE = /^file:\/\/\/([A-Za-z]:[\\/].*)$/i;
const POSIX_FILE_URL_RE = /^file:\/\/(\/.*)$/i;
const WINDOWS_ABS_RE = /^[A-Za-z]:[\\/]/;

export interface ResolvedVideoPath {
  resolvedPath: string;
  fileName: string;
  extension: string;
  displayPath: string;
  relativeWorkspacePath?: string;
}

function safeDecode(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

function stripQuotesAndUrl(raw: string): string {
  let value = raw.trim();
  if (
    (value.startsWith('"') && value.endsWith('"')) ||
    (value.startsWith("'") && value.endsWith("'"))
  ) {
    value = value.slice(1, -1).trim();
  }
  const winMatch = WINDOWS_FILE_URL_RE.exec(value);
  if (winMatch) {
    value = safeDecode(winMatch[1].split(/[?#]/)[0]);
  } else {
    const posixMatch = POSIX_FILE_URL_RE.exec(value);
    if (posixMatch) {
      value = safeDecode(posixMatch[1].split(/[?#]/)[0]);
    }
  }
  return value;
}

export function normalizePathKey(resolvedPath: string): string {
  const normalized = path.normalize(resolvedPath);
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

export function computeRelativeWorkspacePath(
  resolvedPath: string,
  cwd?: string,
): string | undefined {
  if (!cwd) return undefined;
  const resolvedCwd = path.resolve(cwd);
  const resolvedTarget = path.resolve(resolvedPath);
  const rel = path.relative(resolvedCwd, resolvedTarget);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return undefined;
  return rel.split(path.sep).join("/");
}

function resolveWithExtensions(
  rawPath: string,
  cwd: string | undefined,
  allowedExtensions: Set<string>,
  kindLabel: string,
): ResolvedVideoPath {
  const cleaned = stripQuotesAndUrl(rawPath);
  if (!cleaned) {
    throw new Error(`${kindLabel} path is empty.`);
  }
  if (/^(?:https?|data|blob|paseo):/i.test(cleaned)) {
    throw new Error(`Only local ${kindLabel.toLowerCase()} file paths are supported.`);
  }

  let resolvedPath: string;
  if (WINDOWS_ABS_RE.test(cleaned) || path.isAbsolute(cleaned)) {
    resolvedPath = path.normalize(cleaned);
  } else if (cwd && cwd.trim()) {
    resolvedPath = path.resolve(cwd.trim(), cleaned);
  } else {
    throw new Error(`Relative ${kindLabel.toLowerCase()} path "${cleaned}" requires a workspace cwd.`);
  }

  const fileName = path.basename(resolvedPath);
  const dot = fileName.lastIndexOf(".");
  const extension = dot >= 0 ? fileName.slice(dot + 1).toLowerCase() : "";
  if (!allowedExtensions.has(extension)) {
    throw new Error(
      `Unsupported ${kindLabel.toLowerCase()} extension ".${extension || "(none)"}" for "${fileName}".`,
    );
  }

  const relativeWorkspacePath = computeRelativeWorkspacePath(resolvedPath, cwd);
  const displayPath = relativeWorkspacePath ?? fileName;

  return {
    resolvedPath,
    fileName,
    extension,
    displayPath,
    ...(relativeWorkspacePath ? { relativeWorkspacePath } : {}),
  };
}

export function resolveVideoPath(rawPath: string, cwd?: string): ResolvedVideoPath {
  return resolveWithExtensions(rawPath, cwd, VIDEO_EXT_SET, "Video");
}

export function resolveAudioPath(rawPath: string, cwd?: string): ResolvedVideoPath {
  return resolveWithExtensions(rawPath, cwd, AUDIO_EXT_SET, "Audio");
}

export function resolveMediaPath(rawPath: string, cwd?: string): ResolvedVideoPath {
  return resolveWithExtensions(rawPath, cwd, MEDIA_EXT_SET, "Media");
}
