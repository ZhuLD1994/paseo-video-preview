import {
  openExternalUrl,
  useActionHandler,
  useActionScope,
  useRpc,
  useTranslation,
  type PluginClientContext,
  type PluginFilePanelProps,
} from "@getpaseo/plugin/client";
import {
  HtmlFrame,
  Icon,
  Loading,
  Shortcut,
  useToast,
  type HtmlFrameErrorEvent,
  type HtmlFrameHandle,
} from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import { buildAudioPlayerHtml } from "../shared/audio-player-html";
import {
  VIDEO_CHUNK_BYTES,
  audioPrepareRpc,
  audioProbeRpc,
  formatBytes,
  formatDurationPrecise,
  mediaDirectUrlRpc,
  videoChunkRpc,
  videoExternalAccessRpc,
  type AudioCardData,
} from "../shared/video";
import { uint8ArrayToBase64 } from "./base64";
import { messages } from "./messages";
import {
  WebDirectAudio,
  isWebDirectSupported,
  probeDirectReachable,
  type WebAudioHandle,
  type WebAudioPlaybackState,
} from "./web";

const SPEED_OPTIONS = [0.75, 1, 1.25, 1.5, 2] as const;

export interface AudioFilePanelDeps {
  subscribe?: PluginClientContext["subscribe"];
  revealInFiles: (workspaceId: string, revealPath: string) => void;
}

type ProbeState =
  | { status: "loading" }
  | { status: "ready"; data: AudioCardData }
  | { status: "error"; message: string };

interface ActiveAudioTransfer {
  runId: number;
  sessionId: string;
  totalBytes: number;
  mimeType: string;
}

function AudioHtmlStage({
  path,
  platform,
  theme,
  autoPlay,
  onError,
  onStatus,
}: {
  path: string;
  platform: "ios" | "android" | "web";
  theme: PluginFilePanelProps["theme"];
  autoPlay: boolean;
  onError: (message: string) => void;
  onStatus: (text: string | null) => void;
}) {
  const { t, locale } = useTranslation(messages);
  const prepareAudio = useRpc(audioPrepareRpc);
  const fetchChunk = useRpc(videoChunkRpc);
  const frameRef = useRef<HtmlFrameHandle | null>(null);
  const runIdRef = useRef(0);
  const activeRef = useRef<ActiveAudioTransfer | null>(null);
  const callbacksRef = useRef({ onError, onStatus });
  callbacksRef.current = { onError, onStatus };

  const html = useMemo(
    () =>
      buildAudioPlayerHtml({
        accentColor: theme.colors.accent,
        surfaceColor: theme.colors.surface2,
        borderColor: theme.colors.border,
        textColor: theme.colors.foreground,
        mutedColor: theme.colors.foregroundMuted,
        locale,
      }),
    [locale, theme],
  );

  const startPrepare = useCallback(async () => {
    const runId = ++runIdRef.current;
    activeRef.current = null;
    callbacksRef.current.onStatus(t("audio.preparing"));
    try {
      const prepared = await prepareAudio({ path, platform });
      if (runIdRef.current !== runId) return;
      activeRef.current = {
        runId,
        sessionId: prepared.sessionId,
        totalBytes: prepared.totalBytes,
        mimeType: prepared.mimeType,
      };
      callbacksRef.current.onStatus(null);
      frameRef.current?.postMessage({
        type: "init",
        totalBytes: prepared.totalBytes,
        mimeType: prepared.mimeType,
        autoPlay,
      });
    } catch (err) {
      if (runIdRef.current !== runId) return;
      callbacksRef.current.onStatus(null);
      callbacksRef.current.onError(err instanceof Error ? err.message : String(err));
    }
  }, [autoPlay, path, platform, prepareAudio, t]);

  useEffect(() => {
    return () => {
      runIdRef.current += 1;
      activeRef.current = null;
      frameRef.current?.postMessage({ type: "dispose" });
    };
  }, []);

  const sendChunkAt = useCallback(
    async (offset: number) => {
      const transfer = activeRef.current;
      if (!transfer || offset >= transfer.totalBytes) return;
      const runId = transfer.runId;
      const length = Math.min(VIDEO_CHUNK_BYTES, transfer.totalBytes - offset);
      let bytes: Uint8Array;
      try {
        bytes = await fetchChunk({ sessionId: transfer.sessionId, offset, length });
      } catch (err) {
        if (runIdRef.current !== runId) return;
        callbacksRef.current.onError(err instanceof Error ? err.message : String(err));
        return;
      }
      if (runIdRef.current !== runId || activeRef.current !== transfer) return;
      const done = offset + bytes.byteLength >= transfer.totalBytes;
      frameRef.current?.postMessage({
        type: "chunk",
        offset,
        b64: uint8ArrayToBase64(bytes),
        done,
      });
    },
    [fetchChunk],
  );

  const handleMessage = useCallback(
    (raw: unknown) => {
      if (!raw || typeof raw !== "object") return;
      const msg = raw as Record<string, unknown>;
      if (msg.type === "player-ready") {
        void startPrepare();
      } else if (msg.type === "want-chunk") {
        const offset = typeof msg.offset === "number" && msg.offset >= 0 ? Math.floor(msg.offset) : 0;
        void sendChunkAt(offset);
      } else if (msg.type === "player-error") {
        callbacksRef.current.onError(
          typeof msg.message === "string" ? msg.message : t("audio.playbackFailed"),
        );
      }
    },
    [sendChunkAt, startPrepare, t],
  );

  const handleError = useCallback((event: HtmlFrameErrorEvent) => {
    if (event.type === "load" || event.type === "script") {
      callbacksRef.current.onError(event.message);
    }
  }, []);

  return (
    <HtmlFrame
      ref={frameRef}
      html={html}
      autoHeight={false}
      height={158}
      scrollEnabled={false}
      onMessage={handleMessage}
      onError={handleError}
      testID="audio-preview-html-frame"
    />
  );
}

/**
 * File panel for mp3/wav/m4a/aac/ogg/opus/flac.
 * Desktop plays immediately via localhost HTTP Range stream with zero transcoding and precise
 * 0.1s timestamp readout; Mobile stays lazy (0 bytes until Play) and falls back to HtmlFrame.
 */
export function AudioFilePanel({
  file,
  workspaceId,
  theme,
  layout,
  revealInFiles,
}: PluginFilePanelProps & AudioFilePanelDeps) {
  const { t } = useTranslation(messages);
  const toast = useToast();
  const probe = useRpc(audioProbeRpc);
  const requestDirectUrl = useRpc(mediaDirectUrlRpc);
  const requestExternal = useRpc(videoExternalAccessRpc);
  const audioRef = useRef<WebAudioHandle | null>(null);

  const [state, setState] = useState<ProbeState>({ status: "loading" });
  const [reloadKey, setReloadKey] = useState(0);
  const [directUrl, setDirectUrl] = useState<string | null>(null);
  const [directFailed, setDirectFailed] = useState(false);
  const [directLoading, setDirectLoading] = useState(false);
  const [mobilePlaying, setMobilePlaying] = useState(false);
  const [fallbackStatus, setFallbackStatus] = useState<string | null>(null);
  const [playerError, setPlayerError] = useState<string | null>(null);
  const [externalBusy, setExternalBusy] = useState(false);
  const [rate, setRate] = useState<number>(1);
  const [loop, setLoop] = useState(false);
  const [playback, setPlayback] = useState<WebAudioPlaybackState>({
    currentTime: 0,
    duration: null,
    playing: false,
  });

  const isDesktop = layout.platform === "web" && isWebDirectSupported();

  const handleExternalAccess = useCallback(
    async (action: "open" | "download") => {
      if (externalBusy) return;
      setExternalBusy(true);
      try {
        const result = await requestExternal({
          path: file.path,
          platform: layout.platform,
          action,
        });
        if (result.mode === "opened") {
          toast.show(result.message, { variant: "success" });
        } else {
          await openExternalUrl(result.url);
          toast.show(t("common.tempLinkOpened", { host: result.hostHint }), {
            variant: "info",
          });
        }
      } catch (err) {
        toast.error(err instanceof Error ? err.message : String(err));
      } finally {
        setExternalBusy(false);
      }
    },
    [externalBusy, file.path, layout.platform, requestExternal, t, toast],
  );

  useActionScope("media-preview");
  useActionHandler("media.open-default", () => {
    void handleExternalAccess("open");
  });

  const runProbe = useCallback(
    async (isActive: () => boolean) => {
      setState({ status: "loading" });
      setDirectUrl(null);
      setDirectFailed(false);
      setPlayerError(null);
      setFallbackStatus(null);
      setMobilePlaying(false);
      setPlayback({ currentTime: 0, duration: null, playing: false });
      try {
        const data = await probe({ path: file.path });
        if (isActive()) {
          setState({ status: "ready", data });
        }
      } catch (err) {
        if (isActive()) {
          setState({
            status: "error",
            message: err instanceof Error ? err.message : String(err),
          });
        }
      }
    },
    [file.path, probe],
  );

  useEffect(() => {
    let active = true;
    const isActive = () => active;
    void runProbe(isActive);
    const unwatch = file.watch((event) => {
      if (event.type === "changed") {
        void runProbe(isActive);
      } else {
        setState({ status: "error", message: t("common.fileDeleted") });
      }
    });
    return () => {
      active = false;
      unwatch();
    };
  }, [file, reloadKey, runProbe, t]);

  // Desktop: fetch localhost Range stream immediately once metadata is ready.
  useEffect(() => {
    if (!isDesktop || state.status !== "ready" || directUrl || directFailed) return;
    let active = true;
    setDirectLoading(true);
    void requestDirectUrl({ path: file.path })
      .then(async (res) => {
        if (!active) return;
        const reachable = await probeDirectReachable(res.pingUrl);
        if (!active) return;
        if (reachable) {
          setDirectUrl(res.url);
        } else {
          setDirectFailed(true);
        }
      })
      .catch(() => {
        if (!active) return;
        setDirectFailed(true);
      })
      .finally(() => {
        if (active) setDirectLoading(false);
      });
    return () => {
      active = false;
    };
  }, [directFailed, directUrl, file.path, isDesktop, requestDirectUrl, state.status]);

  const handleDirectFallback = useCallback(() => {
    if (directFailed) return;
    setDirectFailed(true);
    setPlayerError(null);
    toast.show(t("audio.directFallbackToast"), { variant: "info" });
  }, [directFailed, t, toast]);

  const handleRevealInFiles = useCallback(() => {
    if (!workspaceId || state.status !== "ready" || !state.data.relativeWorkspacePath) return;
    try {
      revealInFiles(workspaceId, state.data.relativeWorkspacePath);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  }, [revealInFiles, state, toast, workspaceId]);

  const styles = useStyles(theme, layout.compact);

  if (state.status === "loading") {
    return <Loading />;
  }

  if (state.status === "error") {
    return (
      <View style={styles.center}>
        <Icon name="AlertTriangle" size={28} color={theme.colors.statusDanger} />
        <Text style={styles.errorText}>{state.message}</Text>
        <Pressable
          accessibilityRole="button"
          onPress={() => setReloadKey((k) => k + 1)}
          style={styles.secondaryBtn}
        >
          <Text style={styles.secondaryBtnText}>{t("common.retryProbe")}</Text>
        </Pressable>
      </View>
    );
  }

  const meta = state.data;
  const metaLine = [
    formatBytes(meta.sizeBytes),
    formatDurationPrecise(meta.durationSec),
    meta.audioCodec ? meta.audioCodec.toUpperCase() : null,
    meta.bitrateKbps ? `${meta.bitrateKbps} kbps` : null,
    meta.sampleRate ? `${meta.sampleRate} Hz` : null,
    meta.channels
      ? meta.channels === 1
        ? t("audio.mono")
        : meta.channels === 2
          ? t("audio.stereo")
          : t("audio.channels", { count: meta.channels })
      : null,
  ]
    .filter(Boolean)
    .join(" · ");

  const externalLabel =
    layout.platform === "web" ? t("common.openDefault") : t("common.openOrDownload");
  const showDesktopDirect = isDesktop && !directFailed;
  const showHtmlFallback = (!isDesktop && mobilePlaying) || (isDesktop && directFailed);

  return (
    <ScrollView style={styles.container} contentContainerStyle={styles.content}>
      <View style={styles.card}>
        <View style={styles.header}>
          <View style={styles.iconCircle}>
            <Icon name="Volume2" size={22} color={theme.colors.accent} />
          </View>
          <View style={styles.headerText}>
            <Text style={styles.fileName} numberOfLines={2}>
              {meta.fileName}
            </Text>
            <Text style={styles.metaText}>{metaLine}</Text>
          </View>
          <View style={styles.modeBadge}>
            <Text style={styles.modeBadgeText}>
              {isDesktop
                ? directFailed
                  ? t("audio.badgeCompat")
                  : t("audio.badgeDirect")
                : meta.canDirectPlayMobile
                  ? t("audio.badgeLazyDirect")
                  : t("audio.badgeLazyTranscode")}
            </Text>
          </View>
        </View>

        {showDesktopDirect ? (
          <View style={styles.playerSection}>
            <View style={styles.timeRow}>
              <Text style={styles.timeReadout}>
                {formatDurationPrecise(playback.currentTime)}
                {" / "}
                {formatDurationPrecise(playback.duration ?? meta.durationSec)}
              </Text>
              <Text style={styles.metaText}>
                {directLoading
                  ? t("audio.connecting")
                  : playback.playing
                    ? t("audio.playing")
                    : t("audio.ready")}
              </Text>
            </View>

            {directUrl ? (
              <View style={styles.audioElementBox}>
                <WebDirectAudio
                  ref={audioRef}
                  url={directUrl}
                  autoPlay
                  playbackRate={rate}
                  loop={loop}
                  errorMessage={t("web.audioDirectFailed")}
                  onError={handleDirectFallback}
                  onStateChange={setPlayback}
                />
              </View>
            ) : (
              <View style={styles.loadingBox}>
                <ActivityIndicator size="small" color={theme.colors.accent} />
                <Text style={styles.metaText}>{t("audio.preparing")}</Text>
              </View>
            )}

            <View style={styles.controlsRow}>
              <Pressable
                accessibilityRole="button"
                onPress={() => audioRef.current?.seekBy(-5)}
                style={styles.secondaryBtn}
              >
                <Text style={styles.secondaryBtnText}>-5s</Text>
              </Pressable>
              <Pressable
                accessibilityRole="button"
                onPress={() => audioRef.current?.seekBy(-2)}
                style={styles.secondaryBtn}
              >
                <Text style={styles.secondaryBtnText}>-2s</Text>
              </Pressable>
              <Pressable
                accessibilityRole="button"
                onPress={() => audioRef.current?.togglePlay()}
                style={styles.primaryBtn}
              >
                <Icon
                  name={playback.playing ? "Pause" : "Play"}
                  size={14}
                  color={theme.colors.accentForeground}
                />
                <Text style={styles.primaryBtnText}>
                  {playback.playing ? t("audio.pause") : t("audio.play")}
                </Text>
              </Pressable>
              <Pressable
                accessibilityRole="button"
                onPress={() => audioRef.current?.seekBy(2)}
                style={styles.secondaryBtn}
              >
                <Text style={styles.secondaryBtnText}>+2s</Text>
              </Pressable>
              <Pressable
                accessibilityRole="button"
                onPress={() => audioRef.current?.seekBy(5)}
                style={styles.secondaryBtn}
              >
                <Text style={styles.secondaryBtnText}>+5s</Text>
              </Pressable>
            </View>

            <View style={styles.controlsRow}>
              {SPEED_OPTIONS.map((opt) => {
                const active = rate === opt;
                return (
                  <Pressable
                    key={opt}
                    accessibilityRole="button"
                    onPress={() => setRate(opt)}
                    style={active ? styles.pillActive : styles.pill}
                  >
                    <Text style={active ? styles.pillActiveText : styles.pillText}>{opt}x</Text>
                  </Pressable>
                );
              })}
              <Pressable
                accessibilityRole="button"
                onPress={() => setLoop((v) => !v)}
                style={loop ? styles.pillActive : styles.pill}
              >
                <Text style={loop ? styles.pillActiveText : styles.pillText}>{t("audio.loop")}</Text>
              </Pressable>
            </View>
          </View>
        ) : null}

        {!isDesktop && !mobilePlaying ? (
          <View style={styles.mobileIdleBox}>
            <Pressable
              accessibilityRole="button"
              onPress={() => {
                setPlayerError(null);
                setMobilePlaying(true);
              }}
              style={styles.primaryBtn}
            >
              <Icon name="Play" size={14} color={theme.colors.accentForeground} />
              <Text style={styles.primaryBtnText}>{t("audio.playAudio")}</Text>
            </Pressable>
            <Text style={styles.metaText}>{t("audio.lazyHint")}</Text>
          </View>
        ) : null}

        {showHtmlFallback ? (
          <View style={styles.playerSection}>
            {fallbackStatus ? (
              <View style={styles.loadingBox}>
                <ActivityIndicator size="small" color={theme.colors.accent} />
                <Text style={styles.metaText}>{fallbackStatus}</Text>
              </View>
            ) : null}
            <AudioHtmlStage
              path={meta.path}
              platform={layout.platform}
              theme={theme}
              autoPlay
              onStatus={setFallbackStatus}
              onError={setPlayerError}
            />
          </View>
        ) : null}

        {playerError ? <Text style={styles.errorInline}>{playerError}</Text> : null}

        <View style={styles.actionsRow}>
          <Pressable
            accessibilityRole="button"
            disabled={externalBusy}
            onPress={() => void handleExternalAccess("open")}
            style={styles.secondaryBtn}
          >
            <Icon name="ExternalLink" size={13} color={theme.colors.foreground} />
            <Text style={styles.secondaryBtnText}>{externalLabel}</Text>
            {layout.platform === "web" ? <Shortcut action="media.open-default" /> : null}
          </Pressable>

          {layout.platform === "web" ? (
            <Pressable
              accessibilityRole="button"
              disabled={externalBusy}
              onPress={() => void handleExternalAccess("download")}
              style={styles.secondaryBtn}
            >
              <Icon name="Download" size={13} color={theme.colors.foreground} />
              <Text style={styles.secondaryBtnText}>{t("common.download")}</Text>
            </Pressable>
          ) : null}

          {meta.relativeWorkspacePath && workspaceId ? (
            <Pressable
              accessibilityRole="button"
              onPress={handleRevealInFiles}
              style={styles.secondaryBtn}
            >
              <Icon name="FolderOpen" size={13} color={theme.colors.foreground} />
              <Text style={styles.secondaryBtnText}>{t("common.revealInFiles")}</Text>
            </Pressable>
          ) : null}
        </View>
      </View>
    </ScrollView>
  );
}

function useStyles(theme: PluginFilePanelProps["theme"], compact: boolean) {
  const baseFont = theme.fontSize?.base ?? 14;
  const smFont = theme.fontSize?.sm ?? 12;
  const codeFont = theme.fontSize?.code ?? 14;
  return useMemo(
    () =>
      StyleSheet.create({
        container: {
          flex: 1,
          backgroundColor: theme.colors.surface0,
        },
        content: {
          padding: compact ? 12 : 24,
          alignItems: "center",
        },
        center: {
          flex: 1,
          alignItems: "center",
          justifyContent: "center",
          gap: 12,
          padding: 24,
          backgroundColor: theme.colors.surface0,
        },
        card: {
          width: "100%",
          maxWidth: 720,
          borderRadius: 12,
          borderWidth: StyleSheet.hairlineWidth,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface1,
          padding: compact ? 14 : 18,
          gap: 14,
        },
        header: {
          flexDirection: "row",
          alignItems: "center",
          gap: 12,
          flexWrap: "wrap",
        },
        iconCircle: {
          width: 44,
          height: 44,
          borderRadius: 22,
          backgroundColor: theme.colors.surface2,
          alignItems: "center",
          justifyContent: "center",
        },
        headerText: {
          flex: 1,
          minWidth: 160,
          gap: 4,
        },
        fileName: {
          color: theme.colors.foreground,
          fontSize: baseFont + 1,
          fontWeight: "600",
        },
        metaText: {
          color: theme.colors.foregroundMuted,
          fontSize: smFont,
        },
        modeBadge: {
          paddingHorizontal: 8,
          paddingVertical: 3,
          borderRadius: 999,
          backgroundColor: theme.colors.surface2,
          borderWidth: StyleSheet.hairlineWidth,
          borderColor: theme.colors.border,
        },
        modeBadgeText: {
          color: theme.colors.foregroundMuted,
          fontSize: Math.max(11, smFont - 1),
          fontWeight: "500",
        },
        playerSection: {
          gap: 10,
        },
        timeRow: {
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
        },
        timeReadout: {
          color: theme.colors.foreground,
          fontSize: codeFont + 1,
          fontWeight: "600",
          fontFamily: "monospace",
        },
        audioElementBox: {
          borderRadius: 8,
          padding: 8,
          backgroundColor: theme.colors.surface2,
          borderWidth: StyleSheet.hairlineWidth,
          borderColor: theme.colors.border,
        },
        loadingBox: {
          flexDirection: "row",
          alignItems: "center",
          gap: 8,
          padding: 12,
          borderRadius: 8,
          backgroundColor: theme.colors.surface2,
        },
        mobileIdleBox: {
          flexDirection: "row",
          alignItems: "center",
          flexWrap: "wrap",
          gap: 10,
          padding: 12,
          borderRadius: 8,
          backgroundColor: theme.colors.surface2,
        },
        controlsRow: {
          flexDirection: "row",
          flexWrap: "wrap",
          gap: 6,
          alignItems: "center",
        },
        actionsRow: {
          flexDirection: "row",
          flexWrap: "wrap",
          gap: 8,
          paddingTop: 6,
          borderTopWidth: StyleSheet.hairlineWidth,
          borderTopColor: theme.colors.border,
        },
        primaryBtn: {
          flexDirection: "row",
          alignItems: "center",
          gap: 6,
          paddingHorizontal: 14,
          paddingVertical: 7,
          borderRadius: 8,
          backgroundColor: theme.colors.accent,
        },
        primaryBtnText: {
          color: theme.colors.accentForeground,
          fontSize: smFont,
          fontWeight: "600",
        },
        secondaryBtn: {
          flexDirection: "row",
          alignItems: "center",
          gap: 6,
          paddingHorizontal: 11,
          paddingVertical: 6,
          borderRadius: 8,
          backgroundColor: theme.colors.surface2,
          borderWidth: StyleSheet.hairlineWidth,
          borderColor: theme.colors.border,
        },
        secondaryBtnText: {
          color: theme.colors.foreground,
          fontSize: smFont,
          fontWeight: "500",
        },
        pill: {
          paddingHorizontal: 10,
          paddingVertical: 5,
          borderRadius: 999,
          backgroundColor: theme.colors.surface2,
          borderWidth: StyleSheet.hairlineWidth,
          borderColor: theme.colors.border,
        },
        pillText: {
          color: theme.colors.foregroundMuted,
          fontSize: smFont,
          fontWeight: "500",
        },
        pillActive: {
          paddingHorizontal: 10,
          paddingVertical: 5,
          borderRadius: 999,
          backgroundColor: theme.colors.accent,
          borderWidth: StyleSheet.hairlineWidth,
          borderColor: theme.colors.accent,
        },
        pillActiveText: {
          color: theme.colors.accentForeground,
          fontSize: smFont,
          fontWeight: "600",
        },
        errorText: {
          color: theme.colors.statusDanger,
          fontSize: baseFont,
          textAlign: "center",
        },
        errorInline: {
          color: theme.colors.statusDanger,
          fontSize: smFont,
        },
      }),
    [baseFont, codeFont, compact, smFont, theme],
  );
}
