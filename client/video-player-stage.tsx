import { type PluginClientContext, useRpc, useTranslation } from "@getpaseo/plugin/client";
import { HtmlFrame, type HtmlFrameErrorEvent, type HtmlFrameHandle } from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { buildVideoPlayerHtml } from "../shared/player-html";
import {
  NON_MSE_BLOB_MAX_BYTES,
  VIDEO_CHUNK_BYTES,
  videoChunkRpc,
  videoPrepareSubscription,
  type VideoPrepareEvent,
  type VideoQuality,
} from "../shared/video";
import { uint8ArrayToBase64 } from "./base64";
import {
  MAX_MEMORY_CACHE_ENTRY_BYTES,
  buildMemoryCacheKey,
  getCachedVideo,
  putCachedVideo,
  type CachedVideoEntry,
} from "./memory-cache";
import { messages } from "./messages";

export interface VideoPlayerStageProps {
  path: string;
  cwd?: string;
  sizeBytes: number;
  quality: VideoQuality;
  platform: "ios" | "android" | "web";
  accentColor: string;
  heightPx?: number;
  fill?: boolean;
  startTimeSec: number;
  subscribe: PluginClientContext["subscribe"];
  onProgress?: (text: string | null) => void;
  onError?: (message: string) => void;
  onReady?: (info: { usedOriginal: boolean; isFragmented: boolean; warning?: string }) => void;
  onTimeUpdate?: (seconds: number) => void;
}

interface ActiveTransfer {
  runId: number;
  sessionId: string | null;
  cached: CachedVideoEntry | null;
  totalBytes: number;
  mimeType: string;
  mimeCodec: string;
  isFragmented: boolean;
  usedOriginal: boolean;
  durationSec: number | null;
  width: number | null;
  height: number | null;
  warning?: string;
  cacheKey: string;
  collectedChunks: Map<number, Uint8Array> | null;
  collectedBytes: number;
}

export function VideoPlayerStage({
  path,
  cwd,
  sizeBytes,
  quality,
  platform,
  accentColor,
  heightPx,
  fill,
  startTimeSec,
  subscribe,
  onProgress,
  onError,
  onReady,
  onTimeUpdate,
}: VideoPlayerStageProps) {
  const { t, locale } = useTranslation(messages);
  const fetchChunk = useRpc(videoChunkRpc);
  const frameRef = useRef<HtmlFrameHandle | null>(null);
  const [forceBlob, setForceBlob] = useState(false);

  const runIdRef = useRef(0);
  const activeRef = useRef<ActiveTransfer | null>(null);
  const subCleanupRef = useRef<(() => void) | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const fallbackTriedRef = useRef(false);
  const playerCapsRef = useRef<{ managedMediaSource: boolean; mediaSource: boolean } | null>(null);
  const startTimeRef = useRef(startTimeSec);
  startTimeRef.current = startTimeSec;

  const callbacksRef = useRef({ onProgress, onError, onReady, onTimeUpdate });
  callbacksRef.current = { onProgress, onError, onReady, onTimeUpdate };

  const playerHtml = useMemo(
    () =>
      buildVideoPlayerHtml({
        accentColor,
        bgColor: "#000000",
        textColor: "#ffffff",
        locale,
      }),
    [accentColor, locale],
  );

  const stopCurrentTransfer = useCallback(() => {
    runIdRef.current += 1;
    activeRef.current = null;
    if (abortRef.current) {
      abortRef.current.abort();
      abortRef.current = null;
    }
    if (subCleanupRef.current) {
      try {
        subCleanupRef.current();
      } catch {
        // Ignore teardown error.
      }
      subCleanupRef.current = null;
    }
  }, []);

  const beginPrepare = useCallback(
    (preferFmp4: boolean) => {
      stopCurrentTransfer();
      const runId = runIdRef.current;
      const cacheKey = buildMemoryCacheKey({ path, sizeBytes, quality, preferFmp4 });
      const cached = getCachedVideo(cacheKey);

      if (cached) {
        activeRef.current = {
          runId,
          sessionId: null,
          cached,
          totalBytes: cached.totalBytes,
          mimeType: cached.mimeType,
          mimeCodec: cached.mimeCodec,
          isFragmented: cached.isFragmented,
          usedOriginal: cached.usedOriginal,
          durationSec: cached.durationSec,
          width: cached.width,
          height: cached.height,
          warning: cached.warning,
          cacheKey,
          collectedChunks: null,
          collectedBytes: cached.totalBytes,
        };
        callbacksRef.current.onProgress?.(null);
        callbacksRef.current.onReady?.({
          usedOriginal: cached.usedOriginal,
          isFragmented: cached.isFragmented,
          warning: cached.warning,
        });
        frameRef.current?.postMessage({
          type: "init",
          totalBytes: cached.totalBytes,
          mimeType: cached.mimeType,
          mimeCodec: cached.mimeCodec,
          isFragmented: cached.isFragmented,
          startTimeSec: startTimeRef.current,
        });
        return;
      }

      const controller = new AbortController();
      abortRef.current = controller;
      callbacksRef.current.onProgress?.(t("video.preparing"));

      const handle = subscribe(
        videoPrepareSubscription,
        {
          path,
          ...(cwd ? { cwd } : {}),
          quality,
          preferFmp4,
        },
        (event: VideoPrepareEvent) => {
          if (runIdRef.current !== runId) return;
          if (event.type === "progress") {
            callbacksRef.current.onProgress?.(event.message);
            return;
          }
          if (event.type === "error") {
            callbacksRef.current.onProgress?.(null);
            callbacksRef.current.onError?.(event.message);
            return;
          }
          // Ready event
          if (
            !event.isFragmented &&
            event.totalBytes > NON_MSE_BLOB_MAX_BYTES &&
            platform !== "web"
          ) {
            callbacksRef.current.onProgress?.(null);
            callbacksRef.current.onError?.(t("video.blobLimitError"));
            return;
          }

          const shouldCache =
            event.totalBytes > 0 && event.totalBytes <= MAX_MEMORY_CACHE_ENTRY_BYTES;
          activeRef.current = {
            runId,
            sessionId: event.sessionId,
            cached: null,
            totalBytes: event.totalBytes,
            mimeType: event.mimeType,
            mimeCodec: event.mimeCodec,
            isFragmented: event.isFragmented,
            usedOriginal: event.usedOriginal,
            durationSec: event.durationSec,
            width: event.width,
            height: event.height,
            warning: event.warning,
            cacheKey,
            collectedChunks: shouldCache ? new Map<number, Uint8Array>() : null,
            collectedBytes: 0,
          };
          callbacksRef.current.onProgress?.(null);
          callbacksRef.current.onReady?.({
            usedOriginal: event.usedOriginal,
            isFragmented: event.isFragmented,
            warning: event.warning,
          });
          frameRef.current?.postMessage({
            type: "init",
            totalBytes: event.totalBytes,
            mimeType: event.mimeType,
            mimeCodec: event.mimeCodec,
            isFragmented: event.isFragmented,
            startTimeSec: startTimeRef.current,
          });
        },
        {
          signal: controller.signal,
          onClosed: ({ error }) => {
            if (runIdRef.current !== runId) return;
            if (error) {
              callbacksRef.current.onProgress?.(null);
              callbacksRef.current.onError?.(error.message);
            }
          },
        },
      );
      subCleanupRef.current = handle;
      void handle.ready.catch((err: unknown) => {
        if (runIdRef.current !== runId) return;
        callbacksRef.current.onProgress?.(null);
        callbacksRef.current.onError?.(err instanceof Error ? err.message : String(err));
      });
    },
    [cwd, path, platform, quality, sizeBytes, stopCurrentTransfer, subscribe, t],
  );

  // Reset fallback state when source or quality changes.
  useEffect(() => {
    fallbackTriedRef.current = false;
    setForceBlob(false);
  }, [path, quality]);

  // Re-prepare when quality/path/forceBlob changes once player has announced capabilities.
  useEffect(() => {
    const caps = playerCapsRef.current;
    if (!caps) return;
    const preferFmp4 = !forceBlob && (caps.managedMediaSource || caps.mediaSource);
    beginPrepare(preferFmp4);
    return () => {
      stopCurrentTransfer();
    };
  }, [beginPrepare, forceBlob, stopCurrentTransfer]);

  useEffect(() => {
    return () => {
      stopCurrentTransfer();
      frameRef.current?.postMessage({ type: "dispose" });
    };
  }, [stopCurrentTransfer]);

  const sendChunkAt = useCallback(
    async (offset: number) => {
      const transfer = activeRef.current;
      if (!transfer) return;
      const runId = transfer.runId;
      if (offset >= transfer.totalBytes) return;

      let bytes: Uint8Array | undefined;
      if (transfer.cached) {
        bytes = transfer.cached.chunks.get(offset);
        if (!bytes) {
          callbacksRef.current.onError?.(t("video.cacheChunkMissing"));
          return;
        }
      } else if (transfer.sessionId) {
        const length = Math.min(VIDEO_CHUNK_BYTES, transfer.totalBytes - offset);
        try {
          bytes = await fetchChunk({ sessionId: transfer.sessionId, offset, length });
        } catch (err) {
          if (runIdRef.current !== runId) return;
          callbacksRef.current.onError?.(err instanceof Error ? err.message : String(err));
          return;
        }
        if (runIdRef.current !== runId || activeRef.current !== transfer) return;
        if (transfer.collectedChunks) {
          transfer.collectedChunks.set(offset, bytes);
          transfer.collectedBytes += bytes.byteLength;
        }
      } else {
        return;
      }

      const done = offset + bytes.byteLength >= transfer.totalBytes;
      if (done && !transfer.cached && transfer.collectedChunks) {
        if (transfer.collectedBytes === transfer.totalBytes) {
          putCachedVideo({
            key: transfer.cacheKey,
            totalBytes: transfer.totalBytes,
            mimeType: transfer.mimeType,
            mimeCodec: transfer.mimeCodec,
            isFragmented: transfer.isFragmented,
            quality,
            usedOriginal: transfer.usedOriginal,
            durationSec: transfer.durationSec,
            width: transfer.width,
            height: transfer.height,
            warning: transfer.warning,
            chunks: transfer.collectedChunks,
          });
        }
        transfer.collectedChunks = null;
      }

      const b64 = uint8ArrayToBase64(bytes);
      frameRef.current?.postMessage({
        type: "chunk",
        offset,
        b64,
        done,
      });
    },
    [fetchChunk, quality, t],
  );

  const handleFrameMessage = useCallback(
    (raw: unknown) => {
      if (!raw || typeof raw !== "object") return;
      const msg = raw as Record<string, unknown>;
      const type = msg.type;
      if (type === "player-ready") {
        const capsObj = msg.caps && typeof msg.caps === "object" ? (msg.caps as Record<string, unknown>) : {};
        const caps = {
          managedMediaSource: Boolean(capsObj.managedMediaSource),
          mediaSource: Boolean(capsObj.mediaSource),
        };
        playerCapsRef.current = caps;
        const preferFmp4 = !forceBlob && (caps.managedMediaSource || caps.mediaSource);
        beginPrepare(preferFmp4);
        return;
      }
      if (type === "want-chunk") {
        const offset = typeof msg.offset === "number" && msg.offset >= 0 ? Math.floor(msg.offset) : 0;
        void sendChunkAt(offset);
        return;
      }
      if (type === "mse-fallback") {
        if (!fallbackTriedRef.current) {
          fallbackTriedRef.current = true;
          setForceBlob(true);
          return;
        }
        callbacksRef.current.onError?.(
          typeof msg.reason === "string"
            ? t("video.mseFallbackError", { reason: msg.reason })
            : t("video.mseGenericError"),
        );
        return;
      }
      if (type === "timeupdate") {
        const t = typeof msg.currentTime === "number" && Number.isFinite(msg.currentTime) ? msg.currentTime : 0;
        callbacksRef.current.onTimeUpdate?.(t);
        return;
      }
      if (type === "player-error") {
        callbacksRef.current.onError?.(
          typeof msg.message === "string" ? msg.message : t("video.playbackFailed"),
        );
      }
    },
    [beginPrepare, forceBlob, sendChunkAt, t],
  );

  const handleFrameError = useCallback((event: HtmlFrameErrorEvent) => {
    if (event.type === "load" || event.type === "script") {
      callbacksRef.current.onError?.(event.message);
    }
  }, []);

  return (
    <HtmlFrame
      ref={frameRef}
      html={playerHtml}
      autoHeight={false}
      height={fill ? undefined : heightPx ?? 240}
      fill={fill}
      scrollEnabled={false}
      onMessage={handleFrameMessage}
      onError={handleFrameError}
      testID="video-preview-html-frame"
    />
  );
}
