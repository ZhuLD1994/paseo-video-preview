import type { VideoQuality } from "../shared/video";

export interface CachedVideoEntry {
  key: string;
  totalBytes: number;
  mimeType: string;
  mimeCodec: string;
  isFragmented: boolean;
  quality: VideoQuality;
  usedOriginal: boolean;
  durationSec: number | null;
  width: number | null;
  height: number | null;
  warning?: string;
  chunks: Map<number, Uint8Array>;
}

export const MAX_MEMORY_CACHE_TOTAL_BYTES = 32 * 1024 * 1024;
export const MAX_MEMORY_CACHE_ENTRY_BYTES = 24 * 1024 * 1024;

const cache = new Map<string, CachedVideoEntry>();
let totalCachedBytes = 0;

export function buildMemoryCacheKey(input: {
  path: string;
  sizeBytes: number;
  quality: VideoQuality;
  preferFmp4: boolean;
}): string {
  return `${input.path}|${input.sizeBytes}|${input.quality}|${input.preferFmp4 ? "fmp4" : "blob"}`;
}

export function getCachedVideo(key: string): CachedVideoEntry | undefined {
  const entry = cache.get(key);
  if (!entry) return undefined;
  // Refresh LRU order.
  cache.delete(key);
  cache.set(key, entry);
  return entry;
}

export function putCachedVideo(entry: CachedVideoEntry): void {
  if (entry.totalBytes <= 0 || entry.totalBytes > MAX_MEMORY_CACHE_ENTRY_BYTES) {
    return;
  }
  const existing = cache.get(entry.key);
  if (existing) {
    totalCachedBytes -= existing.totalBytes;
    cache.delete(entry.key);
  }
  while (
    cache.size > 0 &&
    totalCachedBytes + entry.totalBytes > MAX_MEMORY_CACHE_TOTAL_BYTES
  ) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey === undefined) break;
    const oldest = cache.get(oldestKey);
    if (oldest) totalCachedBytes -= oldest.totalBytes;
    cache.delete(oldestKey);
  }
  cache.set(entry.key, entry);
  totalCachedBytes += entry.totalBytes;
}
