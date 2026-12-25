import React, { forwardRef, useEffect, useImperativeHandle, useRef } from "react";
import { Platform } from "react-native";

interface WebVideoElement {
  currentTime: number;
  duration: number;
  videoWidth: number;
  videoHeight: number;
  readyState: number;
  paused: boolean;
  muted: boolean;
  pause(): void;
  play(): Promise<void> | undefined;
}

interface WebAudioElement {
  currentTime: number;
  duration: number;
  paused: boolean;
  playbackRate: number;
  loop: boolean;
  pause(): void;
  play(): Promise<void> | undefined;
}

export interface WebAudioHandle {
  seekBy(deltaSec: number): void;
  seekTo(sec: number): void;
  togglePlay(): void;
}

export interface WebAudioPlaybackState {
  currentTime: number;
  duration: number | null;
  playing: boolean;
}

const createHostElement = React.createElement as (
  type: string,
  props: Record<string, unknown>,
) => React.ReactElement;

export function isWebDirectSupported(): boolean {
  return Platform.OS === "web";
}

const reachabilityCache = new Map<string, { ok: boolean; expiresAtMs: number }>();

export async function probeDirectReachable(
  pingUrl: string,
  timeoutMs = 1500,
): Promise<boolean> {
  if (Platform.OS !== "web") {
    return false;
  }
  const originKey = pingUrl.split("/").slice(0, 3).join("/");
  const now = Date.now();
  const cached = reachabilityCache.get(originKey);
  if (cached && now < cached.expiresAtMs) {
    return cached.ok;
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(pingUrl, { method: "GET", signal: controller.signal });
    const ok = res.ok;
    reachabilityCache.set(originKey, {
      ok,
      expiresAtMs: Date.now() + (ok ? 60_000 : 15_000),
    });
    return ok;
  } catch {
    reachabilityCache.set(originKey, {
      ok: false,
      expiresAtMs: Date.now() + 15_000,
    });
    return false;
  } finally {
    clearTimeout(timer);
  }
}

export interface WebDirectVideoProps {
  url: string;
  autoPlay?: boolean;
  startTimeSec?: number;
  messages?: {
    unsupported: string;
    failed: string;
  };
  onError?: (message: string) => void;
  onLoaded?: (info: { width: number; height: number; durationSec: number | null }) => void;
  onTimeUpdate?: (seconds: number) => void;
}

export function WebDirectVideo({
  url,
  autoPlay = true,
  startTimeSec = 0,
  messages: errMessages,
  onError,
  onLoaded,
  onTimeUpdate,
}: WebDirectVideoProps): React.ReactElement | null {
  const videoRef = useRef<WebVideoElement | null>(null);
  const seekAppliedRef = useRef(false);
  const lastReportRef = useRef(0);
  const callbacksRef = useRef({ onError, onLoaded, onTimeUpdate });
  callbacksRef.current = { onError, onLoaded, onTimeUpdate };

  useEffect(() => {
    seekAppliedRef.current = false;
  }, [url]);

  if (Platform.OS !== "web") {
    return null;
  }

  return createHostElement("video", {
    ref: videoRef,
    src: url,
    controls: true,
    playsInline: true,
    autoPlay,
    preload: "metadata",
    style: {
      width: "100%",
      height: "100%",
      display: "block",
      objectFit: "contain",
      backgroundColor: "#000000",
    },
    onLoadedMetadata: () => {
      const el = videoRef.current;
      if (!el) return;
      if (!el.videoWidth || !el.videoHeight) {
        callbacksRef.current.onError?.(
          errMessages?.unsupported ?? "This video codec cannot play directly on desktop; switching to compatibility mode",
        );
        return;
      }
      if (!seekAppliedRef.current && startTimeSec > 0) {
        seekAppliedRef.current = true;
        if (!Number.isFinite(el.duration) || startTimeSec < el.duration - 0.5) {
          try {
            el.currentTime = startTimeSec;
          } catch {
            // Ignore seek failure before range load.
          }
        }
      }
      callbacksRef.current.onLoaded?.({
        width: el.videoWidth,
        height: el.videoHeight,
        durationSec: Number.isFinite(el.duration) ? el.duration : null,
      });
    },
    onTimeUpdate: () => {
      const el = videoRef.current;
      if (!el) return;
      const now = Date.now();
      if (now - lastReportRef.current >= 1000) {
        lastReportRef.current = now;
        callbacksRef.current.onTimeUpdate?.(Number(el.currentTime) || 0);
      }
    },
    onError: () => {
      callbacksRef.current.onError?.(
        errMessages?.failed ?? "Desktop direct video stream failed; switching to compatibility mode",
      );
    },
  });
}

export interface WebDirectAudioProps {
  url: string;
  autoPlay?: boolean;
  playbackRate: number;
  loop: boolean;
  errorMessage?: string;
  onError?: (message: string) => void;
  onStateChange?: (state: WebAudioPlaybackState) => void;
}

export const WebDirectAudio = forwardRef<WebAudioHandle, WebDirectAudioProps>(
  function WebDirectAudio(
    { url, autoPlay = false, playbackRate, loop, errorMessage, onError, onStateChange },
    ref,
  ) {
    const audioRef = useRef<WebAudioElement | null>(null);
    const lastReportRef = useRef(0);
    const callbacksRef = useRef({ onError, onStateChange });
    callbacksRef.current = { onError, onStateChange };

    const emitState = (force = false) => {
      const el = audioRef.current;
      if (!el) return;
      const now = Date.now();
      if (!force && now - lastReportRef.current < 100) return;
      lastReportRef.current = now;
      callbacksRef.current.onStateChange?.({
        currentTime: Number(el.currentTime) || 0,
        duration: Number.isFinite(el.duration) ? el.duration : null,
        playing: !el.paused,
      });
    };

    useImperativeHandle(
      ref,
      () => ({
        seekBy(deltaSec: number) {
          const el = audioRef.current;
          if (!el) return;
          let next = Math.max(0, (Number(el.currentTime) || 0) + deltaSec);
          if (Number.isFinite(el.duration) && el.duration > 0) {
            next = Math.min(el.duration, next);
          }
          try {
            el.currentTime = next;
          } catch {
            // Ignore seek failure before metadata.
          }
          emitState(true);
        },
        seekTo(sec: number) {
          const el = audioRef.current;
          if (!el) return;
          let next = Math.max(0, sec);
          if (Number.isFinite(el.duration) && el.duration > 0) {
            next = Math.min(el.duration, next);
          }
          try {
            el.currentTime = next;
          } catch {
            // Ignore seek failure before metadata.
          }
          emitState(true);
        },
        togglePlay() {
          const el = audioRef.current;
          if (!el) return;
          if (el.paused) {
            try {
              const promise = el.play();
              if (promise && typeof promise.catch === "function") {
                promise.catch(() => undefined);
              }
            } catch {
              // Ignore autoplay/play error.
            }
          } else {
            el.pause();
          }
          emitState(true);
        },
      }),
      [],
    );

    useEffect(() => {
      if (Platform.OS !== "web") return;
      const el = audioRef.current;
      if (el) {
        el.playbackRate = playbackRate;
      }
    }, [playbackRate, url]);

    useEffect(() => {
      if (Platform.OS !== "web") return;
      const el = audioRef.current;
      if (el) {
        el.loop = loop;
      }
    }, [loop, url]);

    if (Platform.OS !== "web") {
      return null;
    }

    return createHostElement("audio", {
      ref: audioRef,
      src: url,
      controls: true,
      autoPlay,
      loop,
      preload: "metadata",
      style: {
        width: "100%",
        display: "block",
      },
      onLoadedMetadata: () => emitState(true),
      onTimeUpdate: () => emitState(false),
      onPlay: () => emitState(true),
      onPause: () => emitState(true),
      onEnded: () => emitState(true),
      onError: () => {
        callbacksRef.current.onError?.(
          errorMessage ?? "Desktop direct audio stream failed; switching to compatibility mode",
        );
      },
    });
  },
);
