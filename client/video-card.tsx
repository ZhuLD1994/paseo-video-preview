import {
  type PluginClientContext,
  type PluginHostProps,
  openExternalUrl,
  useActionHandler,
  useActionScope,
  useRpc,
  useTranslation,
} from "@getpaseo/plugin/client";
import { Icon, Modal, Shortcut, useToast } from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  Image,
  Pressable,
  StyleSheet,
  Text,
  View,
  useWindowDimensions,
} from "react-native";
import {
  computePlayerHeight,
  formatBytes,
  formatDuration,
  formatResolution,
  mediaDirectUrlRpc,
  videoExternalAccessRpc,
  type VideoCardData,
  type VideoQuality,
} from "../shared/video";
import { messages } from "./messages";
import { VideoPlayerStage } from "./video-player-stage";
import { WebDirectVideo, isWebDirectSupported, probeDirectReachable } from "./web";

const DEFAULT_DIRECT_PLAY_HINT_BYTES = 8 * 1024 * 1024;

export interface VideoCardProps {
  meta: VideoCardData;
  theme: PluginHostProps["theme"];
  layout: PluginHostProps["layout"];
  workspaceId?: string | null;
  variant?: "timeline" | "panel";
  autoPlayOnDesktop?: boolean;
  enableOpenShortcut?: boolean;
  subscribe: PluginClientContext["subscribe"];
  revealInFiles?: (workspaceId: string, revealPath: string) => void;
}

export function VideoCard({
  meta,
  theme,
  layout,
  workspaceId,
  variant = "timeline",
  autoPlayOnDesktop = false,
  enableOpenShortcut = false,
  subscribe,
  revealInFiles,
}: VideoCardProps) {
  const { t } = useTranslation(messages);
  const toast = useToast();
  const requestExternal = useRpc(videoExternalAccessRpc);
  const requestDirectUrl = useRpc(mediaDirectUrlRpc);
  const { width: windowWidth } = useWindowDimensions();

  const isDesktop = layout.platform === "web" && isWebDirectSupported();

  const [playing, setPlaying] = useState(() => Boolean(autoPlayOnDesktop && isDesktop));
  const [expanded, setExpanded] = useState(false);
  const [quality, setQuality] = useState<VideoQuality>("preview");
  const [progressText, setProgressText] = useState<string | null>(null);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [warningText, setWarningText] = useState<string | null>(null);
  const [externalBusy, setExternalBusy] = useState(false);
  const [directUrl, setDirectUrl] = useState<string | null>(null);
  const [directFailed, setDirectFailed] = useState(false);
  const [directDisabled, setDirectDisabled] = useState(false);
  const [directLoading, setDirectLoading] = useState(false);
  const lastTimeRef = useRef(0);

  const useDirectVideo = isDesktop && playing && !directFailed && !directDisabled;

  useEffect(() => {
    setDirectUrl(null);
    setDirectFailed(false);
    setDirectDisabled(false);
    setDirectLoading(false);
    lastTimeRef.current = 0;
  }, [meta.path]);

  useEffect(() => {
    if (!useDirectVideo || directUrl) return;
    let active = true;
    setDirectLoading(true);
    void requestDirectUrl({
      path: meta.path,
      ...(meta.cwd ? { cwd: meta.cwd } : {}),
    })
      .then(async (res) => {
        if (!active) return;
        if (!res.desktopDirectPlay) {
          setDirectDisabled(true);
          return;
        }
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
  }, [directUrl, meta.cwd, meta.path, requestDirectUrl, useDirectVideo]);

  const canSwitchQuality =
    meta.canDirectPlayOriginal && meta.sizeBytes > DEFAULT_DIRECT_PLAY_HINT_BYTES;
  const needsTranscodeHint =
    !meta.canDirectPlayOriginal || meta.sizeBytes > DEFAULT_DIRECT_PLAY_HINT_BYTES;
  const resolution = formatResolution(meta.width, meta.height);

  const targetWidth = useMemo(() => {
    if (variant === "panel") {
      return Math.min(960, Math.max(260, windowWidth - (layout.compact ? 32 : 80)));
    }
    return Math.min(560, Math.max(240, windowWidth - (layout.compact ? 48 : 220)));
  }, [layout.compact, variant, windowWidth]);

  const stageHeight = useMemo(
    () =>
      computePlayerHeight(
        meta.width,
        meta.height,
        targetWidth,
        180,
        variant === "panel" ? 560 : layout.compact ? 300 : 380,
      ),
    [layout.compact, meta.height, meta.width, targetWidth, variant],
  );

  const styles = useStyles(theme, layout.compact, variant);

  const handlePlay = useCallback(() => {
    setErrorText(null);
    setProgressText(null);
    setPlaying(true);
  }, []);

  const handleDirectFallback = useCallback(() => {
    if (directFailed) return;
    setDirectFailed(true);
    setErrorText(null);
    setProgressText(null);
    toast.show(t("video.directFallbackToast"), { variant: "info" });
  }, [directFailed, t, toast]);

  const handleClose = useCallback(() => {
    setPlaying(false);
    setExpanded(false);
    setProgressText(null);
    setErrorText(null);
    lastTimeRef.current = 0;
  }, []);

  const handleToggleQuality = useCallback(() => {
    setErrorText(null);
    setProgressText(null);
    setQuality((current) => (current === "preview" ? "original" : "preview"));
  }, []);

  const handleExternalAccess = useCallback(
    async (action: "open" | "download") => {
      if (externalBusy) return;
      setExternalBusy(true);
      try {
        const result = await requestExternal({
          path: meta.path,
          ...(meta.cwd ? { cwd: meta.cwd } : {}),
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
    [externalBusy, layout.platform, meta.cwd, meta.path, requestExternal, t, toast],
  );

  const shortcutActive = Boolean(enableOpenShortcut || expanded);
  useActionScope("media-preview", { active: shortcutActive });
  useActionHandler(
    "media.open-default",
    () => {
      void handleExternalAccess("open");
    },
    { enabled: shortcutActive },
  );

  const handleRevealInFiles = useCallback(() => {
    if (!workspaceId || !meta.relativeWorkspacePath || !revealInFiles) return;
    try {
      revealInFiles(workspaceId, meta.relativeWorkspacePath);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  }, [meta.relativeWorkspacePath, revealInFiles, toast, workspaceId]);

  const handleReady = useCallback(
    (info: { usedOriginal: boolean; isFragmented: boolean; warning?: string }) => {
      setErrorText(null);
      setWarningText(info.warning ?? null);
    },
    [],
  );

  const handleError = useCallback((message: string) => {
    setErrorText(message);
  }, []);

  const handleTimeUpdate = useCallback((seconds: number) => {
    lastTimeRef.current = seconds;
  }, []);

  const metaLine = [
    formatBytes(meta.sizeBytes),
    formatDuration(meta.durationSec),
    resolution,
    meta.videoCodec ? meta.videoCodec.toUpperCase() : null,
  ]
    .filter(Boolean)
    .join(" · ");

  const playLabel = isDesktop
    ? t("video.playDirect")
    : needsTranscodeHint
      ? t("video.playPreview")
      : t("video.playDirect");
  const externalLabel =
    layout.platform === "web" ? t("common.openDefault") : t("common.openOrDownload");

  return (
    <View style={styles.card}>
      {/* Media area: idle poster (0 bytes) OR mounted HtmlFrame player */}
      {!playing ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t("video.playAria", { name: meta.fileName })}
          onPress={handlePlay}
          style={[styles.posterBox, { height: stageHeight }]}
        >
          {meta.thumbnailDataUrl ? (
            <Image
              source={{ uri: meta.thumbnailDataUrl }}
              style={styles.posterImage}
              resizeMode="cover"
            />
          ) : (
            <View style={styles.posterPlaceholder}>
              <Icon name="Film" size={40} color={theme.colors.foregroundMuted} />
            </View>
          )}
          <View style={styles.posterScrim} />
          <View style={styles.playCircle}>
            <Icon name="Play" size={26} color="#ffffff" />
          </View>
          {meta.exceedsMaxDuration ? (
            <View style={styles.durationWarnBadge}>
              <Text style={styles.badgeText}>{t("video.durationWarnBadge", { minutes: 10 })}</Text>
            </View>
          ) : null}
          <View style={styles.durationBadge}>
            <Text style={styles.badgeText}>{formatDuration(meta.durationSec)}</Text>
          </View>
        </Pressable>
      ) : (
        <View style={[styles.playerBox, { height: stageHeight }]}>
          {!expanded ? (
            useDirectVideo ? (
              directUrl ? (
                <WebDirectVideo
                  url={directUrl}
                  autoPlay
                  startTimeSec={lastTimeRef.current}
                  messages={{
                    unsupported: t("web.videoCodecUnsupported"),
                    failed: t("web.videoDirectFailed"),
                  }}
                  onError={handleDirectFallback}
                  onTimeUpdate={handleTimeUpdate}
                />
              ) : (
                <View style={styles.progressOverlay}>
                  <ActivityIndicator size="small" color="#ffffff" />
                  <Text style={styles.progressText}>
                    {directLoading ? t("video.connectingOriginal") : t("video.preparing")}
                  </Text>
                </View>
              )
            ) : (
              <VideoPlayerStage
                path={meta.path}
                cwd={meta.cwd}
                sizeBytes={meta.sizeBytes}
                quality={quality}
                platform={layout.platform}
                accentColor={theme.colors.accent}
                heightPx={stageHeight}
                startTimeSec={lastTimeRef.current}
                subscribe={subscribe}
                onProgress={setProgressText}
                onError={handleError}
                onReady={handleReady}
                onTimeUpdate={handleTimeUpdate}
              />
            )
          ) : (
            <View style={styles.posterPlaceholder}>
              <Icon name="Maximize2" size={28} color={theme.colors.foregroundMuted} />
              <Text style={styles.mutedText}>{t("video.modalPlayingHint")}</Text>
            </View>
          )}

          {progressText && !errorText ? (
            <View style={styles.progressOverlay}>
              <ActivityIndicator size="small" color="#ffffff" />
              <Text style={styles.progressText}>{progressText}</Text>
            </View>
          ) : null}

          {errorText ? (
            <View style={styles.errorOverlay}>
              <Icon name="AlertTriangle" size={20} color={theme.colors.statusDanger} />
              <Text style={styles.errorOverlayText}>{errorText}</Text>
              <View style={styles.errorActions}>
                <Pressable
                  accessibilityRole="button"
                  onPress={() => void handleExternalAccess("open")}
                  style={styles.overlayActionBtn}
                >
                  <Text style={styles.overlayActionText}>{externalLabel}</Text>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  onPress={handleClose}
                  style={styles.overlayGhostBtn}
                >
                  <Text style={styles.overlayActionText}>{t("common.close")}</Text>
                </Pressable>
              </View>
            </View>
          ) : null}
        </View>
      )}

      {/* Meta info */}
      <View style={styles.footer}>
        <View style={styles.metaRow}>
          <Icon name="Film" size={14} color={theme.colors.foregroundMuted} />
          <Text style={styles.fileName} numberOfLines={1}>
            {meta.fileName}
          </Text>
          {playing && isDesktop ? (
            <View style={styles.modePill}>
              <Text style={styles.modePillText}>
                {useDirectVideo ? t("video.desktopModeDirect") : t("video.desktopModeCompat")}
              </Text>
            </View>
          ) : null}
        </View>
        <Text style={styles.metaText} numberOfLines={1}>
          {metaLine}
        </Text>
        {meta.caption ? <Text style={styles.caption}>{meta.caption}</Text> : null}
        {warningText && playing ? <Text style={styles.warningText}>{warningText}</Text> : null}

        {/* Action buttons */}
        <View style={styles.actionsRow}>
          {!playing ? (
            <Pressable
              accessibilityRole="button"
              onPress={handlePlay}
              style={styles.primaryBtn}
            >
              <Icon name="Play" size={13} color={theme.colors.accentForeground} />
              <Text style={styles.primaryBtnText}>{playLabel}</Text>
            </Pressable>
          ) : (
            <>
              {!useDirectVideo && canSwitchQuality ? (
                <Pressable
                  accessibilityRole="button"
                  onPress={handleToggleQuality}
                  style={styles.secondaryBtn}
                >
                  <Icon name="SlidersHorizontal" size={13} color={theme.colors.foreground} />
                  <Text style={styles.secondaryBtnText}>
                    {quality === "preview" ? t("video.switchToOriginal") : t("video.switchToPreview")}
                  </Text>
                </Pressable>
              ) : null}
              <Pressable
                accessibilityRole="button"
                onPress={() => setExpanded(true)}
                style={styles.secondaryBtn}
              >
                <Icon name="Maximize2" size={13} color={theme.colors.foreground} />
                <Text style={styles.secondaryBtnText}>{t("common.expand")}</Text>
              </Pressable>
              <Pressable
                accessibilityRole="button"
                onPress={handleClose}
                style={styles.secondaryBtn}
              >
                <Icon name="X" size={13} color={theme.colors.foreground} />
                <Text style={styles.secondaryBtnText}>{t("common.close")}</Text>
              </Pressable>
            </>
          )}

          <Pressable
            accessibilityRole="button"
            disabled={externalBusy}
            onPress={() => void handleExternalAccess("open")}
            style={styles.secondaryBtn}
          >
            <Icon name="ExternalLink" size={13} color={theme.colors.foreground} />
            <Text style={styles.secondaryBtnText}>{externalLabel}</Text>
            {shortcutActive && layout.platform === "web" ? (
              <Shortcut action="media.open-default" />
            ) : null}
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

          {meta.relativeWorkspacePath && workspaceId && revealInFiles ? (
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

      {/* Zoomed Modal Player */}
      <Modal
        title={meta.fileName}
        open={expanded}
        onOpenChange={(next) => setExpanded(next)}
      >
        <Modal.Content scrollable={false} style={styles.modalBody}>
          <View style={styles.modalStage}>
            {expanded ? (
              useDirectVideo ? (
                directUrl ? (
                  <WebDirectVideo
                    url={directUrl}
                    autoPlay
                    startTimeSec={lastTimeRef.current}
                    messages={{
                      unsupported: t("web.videoCodecUnsupported"),
                      failed: t("web.videoDirectFailed"),
                    }}
                    onError={handleDirectFallback}
                    onTimeUpdate={handleTimeUpdate}
                  />
                ) : (
                  <View style={styles.progressOverlay}>
                    <ActivityIndicator size="small" color="#ffffff" />
                    <Text style={styles.progressText}>{t("video.connectingOriginal")}</Text>
                  </View>
                )
              ) : (
                <VideoPlayerStage
                  path={meta.path}
                  cwd={meta.cwd}
                  sizeBytes={meta.sizeBytes}
                  quality={quality}
                  platform={layout.platform}
                  accentColor={theme.colors.accent}
                  fill
                  startTimeSec={lastTimeRef.current}
                  subscribe={subscribe}
                  onProgress={setProgressText}
                  onError={handleError}
                  onReady={handleReady}
                  onTimeUpdate={handleTimeUpdate}
                />
              )
            ) : null}
            {progressText && !errorText && !useDirectVideo ? (
              <View style={styles.progressOverlay}>
                <ActivityIndicator size="small" color="#ffffff" />
                <Text style={styles.progressText}>{progressText}</Text>
              </View>
            ) : null}
          </View>
          <View style={styles.modalToolbar}>
            {!useDirectVideo && canSwitchQuality ? (
              <Pressable
                accessibilityRole="button"
                onPress={handleToggleQuality}
                style={styles.secondaryBtn}
              >
                <Text style={styles.secondaryBtnText}>
                  {quality === "preview" ? t("video.currentPreviewSwitch") : t("video.currentOriginalSwitch")}
                </Text>
              </Pressable>
            ) : null}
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
          </View>
        </Modal.Content>
      </Modal>
    </View>
  );
}

function useStyles(
  theme: PluginHostProps["theme"],
  compact: boolean,
  variant: "timeline" | "panel",
) {
  const baseFont = theme.fontSize?.base ?? 14;
  const smFont = theme.fontSize?.sm ?? 12;

  return useMemo(
    () =>
      StyleSheet.create({
        card: {
          width: "100%",
          maxWidth: variant === "panel" ? 960 : 560,
          borderRadius: 12,
          overflow: "hidden",
          borderWidth: StyleSheet.hairlineWidth,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface1,
          marginVertical: variant === "timeline" ? 6 : 0,
        },
        posterBox: {
          position: "relative",
          width: "100%",
          backgroundColor: theme.colors.surface2,
          alignItems: "center",
          justifyContent: "center",
          overflow: "hidden",
        },
        posterImage: {
          width: "100%",
          height: "100%",
        },
        posterPlaceholder: {
          flex: 1,
          width: "100%",
          alignItems: "center",
          justifyContent: "center",
          gap: 8,
          backgroundColor: theme.colors.surface2,
        },
        posterScrim: {
          position: "absolute",
          top: 0,
          right: 0,
          bottom: 0,
          left: 0,
          backgroundColor: "rgba(0,0,0,0.22)",
        },
        playCircle: {
          position: "absolute",
          width: 56,
          height: 56,
          borderRadius: 28,
          backgroundColor: "rgba(0,0,0,0.62)",
          borderWidth: 1.5,
          borderColor: "rgba(255,255,255,0.65)",
          alignItems: "center",
          justifyContent: "center",
          paddingLeft: 3,
        },
        durationBadge: {
          position: "absolute",
          right: 8,
          bottom: 8,
          paddingHorizontal: 8,
          paddingVertical: 3,
          borderRadius: 6,
          backgroundColor: "rgba(0,0,0,0.72)",
        },
        durationWarnBadge: {
          position: "absolute",
          left: 8,
          top: 8,
          paddingHorizontal: 8,
          paddingVertical: 3,
          borderRadius: 6,
          backgroundColor: "rgba(180,83,9,0.88)",
        },
        badgeText: {
          color: "#ffffff",
          fontSize: Math.max(11, smFont - 1),
          fontWeight: "600",
        },
        playerBox: {
          position: "relative",
          width: "100%",
          backgroundColor: "#000000",
          overflow: "hidden",
        },
        progressOverlay: {
          position: "absolute",
          top: 0,
          right: 0,
          bottom: 0,
          left: 0,
          backgroundColor: "rgba(0,0,0,0.58)",
          alignItems: "center",
          justifyContent: "center",
          gap: 8,
          paddingHorizontal: 16,
        },
        progressText: {
          color: "#ffffff",
          fontSize: smFont,
          fontWeight: "600",
          textAlign: "center",
        },
        errorOverlay: {
          position: "absolute",
          top: 0,
          right: 0,
          bottom: 0,
          left: 0,
          backgroundColor: "rgba(0,0,0,0.82)",
          alignItems: "center",
          justifyContent: "center",
          gap: 10,
          paddingHorizontal: 16,
        },
        errorOverlayText: {
          color: "#ffffff",
          fontSize: smFont,
          textAlign: "center",
        },
        errorActions: {
          flexDirection: "row",
          flexWrap: "wrap",
          gap: 8,
          justifyContent: "center",
        },
        overlayActionBtn: {
          paddingHorizontal: 12,
          paddingVertical: 6,
          borderRadius: 8,
          backgroundColor: theme.colors.accent,
        },
        overlayGhostBtn: {
          paddingHorizontal: 12,
          paddingVertical: 6,
          borderRadius: 8,
          borderWidth: 1,
          borderColor: "rgba(255,255,255,0.4)",
        },
        overlayActionText: {
          color: "#ffffff",
          fontSize: smFont,
          fontWeight: "600",
        },
        footer: {
          padding: compact ? 10 : 12,
          gap: 6,
        },
        metaRow: {
          flexDirection: "row",
          alignItems: "center",
          gap: 6,
        },
        fileName: {
          flex: 1,
          color: theme.colors.foreground,
          fontSize: baseFont,
          fontWeight: "600",
        },
        modePill: {
          paddingHorizontal: 7,
          paddingVertical: 2,
          borderRadius: 999,
          backgroundColor: theme.colors.surface2,
          borderWidth: StyleSheet.hairlineWidth,
          borderColor: theme.colors.border,
        },
        modePillText: {
          color: theme.colors.foregroundMuted,
          fontSize: Math.max(10, smFont - 1),
          fontWeight: "500",
        },
        metaText: {
          color: theme.colors.foregroundMuted,
          fontSize: smFont,
        },
        caption: {
          color: theme.colors.foreground,
          fontSize: smFont,
        },
        warningText: {
          color: theme.colors.statusWarning,
          fontSize: smFont,
        },
        mutedText: {
          color: theme.colors.foregroundMuted,
          fontSize: smFont,
        },
        actionsRow: {
          flexDirection: "row",
          flexWrap: "wrap",
          gap: 6,
          marginTop: 2,
        },
        primaryBtn: {
          flexDirection: "row",
          alignItems: "center",
          gap: 5,
          paddingHorizontal: 12,
          paddingVertical: 6,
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
          gap: 5,
          paddingHorizontal: 10,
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
        modalBody: {
          flex: 1,
          backgroundColor: theme.colors.surface0,
        },
        modalStage: {
          flex: 1,
          minHeight: 260,
          position: "relative",
          backgroundColor: "#000000",
        },
        modalToolbar: {
          flexDirection: "row",
          flexWrap: "wrap",
          gap: 8,
          padding: 12,
          borderTopWidth: StyleSheet.hairlineWidth,
          borderTopColor: theme.colors.border,
          backgroundColor: theme.colors.surface1,
        },
      }),
    [compact, smFont, baseFont, theme, variant],
  );
}
