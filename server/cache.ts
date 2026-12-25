import { createHash } from "node:crypto";
import { mkdir, readdir, stat, unlink, utimes } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export function getDefaultCacheDir(): string {
  const paseoHome = process.env.PASEO_HOME?.trim() || path.join(os.homedir(), ".paseo");
  return path.join(paseoHome, "cache", "video-preview");
}

export interface CacheDirs {
  root: string;
  streams: string;
  thumbs: string;
}

export async function ensureCacheDirs(root: string): Promise<CacheDirs> {
  const streams = path.join(root, "streams");
  const thumbs = path.join(root, "thumbs");
  await Promise.all([
    mkdir(streams, { recursive: true }),
    mkdir(thumbs, { recursive: true }),
  ]);
  return { root, streams, thumbs };
}

export function computeCacheKey(
  resolvedPath: string,
  mtimeMs: number,
  sizeBytes: number,
  variant: string,
): string {
  const normalized =
    process.platform === "win32" ? resolvedPath.toLowerCase() : resolvedPath;
  return createHash("sha256")
    .update(`${normalized}|${Math.floor(mtimeMs)}|${sizeBytes}|${variant}`)
    .digest("hex")
    .slice(0, 32);
}

export async function touchCacheFile(filePath: string): Promise<void> {
  const now = new Date();
  try {
    await utimes(filePath, now, now);
  } catch {
    // Non-fatal LRU touch failure.
  }
}

interface CacheEntry {
  filePath: string;
  sizeBytes: number;
  mtimeMs: number;
}

async function listCacheEntries(root: string): Promise<CacheEntry[]> {
  const entries: CacheEntry[] = [];
  for (const sub of ["streams", "thumbs"]) {
    const dir = path.join(root, sub);
    let names: string[];
    try {
      names = await readdir(dir);
    } catch {
      continue;
    }
    for (const name of names) {
      if (name.endsWith(".tmp")) continue;
      const fullPath = path.join(dir, name);
      try {
        const info = await stat(fullPath);
        if (info.isFile()) {
          entries.push({
            filePath: fullPath,
            sizeBytes: info.size,
            mtimeMs: info.mtimeMs,
          });
        }
      } catch {
        // File vanished between readdir and stat.
      }
    }
  }
  return entries;
}

export async function pruneCacheLru(
  cacheDir: string,
  limitBytes: number,
): Promise<{ removedFiles: number; freedBytes: number }> {
  const safeLimit = Math.max(0, limitBytes);
  const entries = await listCacheEntries(cacheDir);
  let totalBytes = entries.reduce((sum, entry) => sum + entry.sizeBytes, 0);
  if (totalBytes <= safeLimit) {
    return { removedFiles: 0, freedBytes: 0 };
  }
  // Oldest mtime first.
  entries.sort((a, b) => a.mtimeMs - b.mtimeMs);
  let removedFiles = 0;
  let freedBytes = 0;
  for (const entry of entries) {
    if (totalBytes <= safeLimit) break;
    try {
      await unlink(entry.filePath);
      totalBytes -= entry.sizeBytes;
      freedBytes += entry.sizeBytes;
      removedFiles += 1;
    } catch {
      // File may already be deleted or in use on Windows.
    }
  }
  return { removedFiles, freedBytes };
}

export async function getCacheStats(
  cacheDir: string,
  limitBytes: number,
): Promise<{ cacheDir: string; totalBytes: number; fileCount: number; limitBytes: number }> {
  const entries = await listCacheEntries(cacheDir);
  const totalBytes = entries.reduce((sum, entry) => sum + entry.sizeBytes, 0);
  return {
    cacheDir,
    totalBytes,
    fileCount: entries.length,
    limitBytes,
  };
}

export async function clearCache(
  cacheDir: string,
): Promise<{ removedFiles: number; freedBytes: number }> {
  const entries = await listCacheEntries(cacheDir);
  let removedFiles = 0;
  let freedBytes = 0;
  for (const entry of entries) {
    try {
      await unlink(entry.filePath);
      removedFiles += 1;
      freedBytes += entry.sizeBytes;
    } catch {
      // Ignore locked/missing files.
    }
  }
  return { removedFiles, freedBytes };
}
