import {
  useRpc,
  useTranslation,
  type PluginClientContext,
  type PluginFilePanelProps,
} from "@getpaseo/plugin/client";
import { Icon, Loading } from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import { videoProbeRpc, type VideoCardData } from "../shared/video";
import { messages } from "./messages";
import { VideoCard } from "./video-card";

export interface VideoFilePanelDeps {
  subscribe: PluginClientContext["subscribe"];
  revealInFiles: (workspaceId: string, revealPath: string) => void;
}

type ProbeState =
  | { status: "loading" }
  | { status: "ready"; data: VideoCardData }
  | { status: "error"; message: string };

/**
 * File panel for mp4/mov/webm/mkv/m4v.
 * Intentionally probes metadata only via videoProbeRpc (never calls file.readBytes() or
 * file.url() eagerly) so opening a video tab downloads 0 video bytes until Play is tapped.
 */
export function VideoFilePanel({
  file,
  workspaceId,
  theme,
  layout,
  subscribe,
  revealInFiles,
}: PluginFilePanelProps & VideoFilePanelDeps) {
  const { t } = useTranslation(messages);
  const probe = useRpc(videoProbeRpc);
  const [state, setState] = useState<ProbeState>({ status: "loading" });
  const [reloadKey, setReloadKey] = useState(0);

  const runProbe = useCallback(
    async (isActive: () => boolean) => {
      setState({ status: "loading" });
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
          style={styles.retryBtn}
        >
          <Text style={styles.retryText}>{t("common.retryProbe")}</Text>
        </Pressable>
      </View>
    );
  }

  return (
    <ScrollView
      style={styles.container}
      contentContainerStyle={styles.content}
    >
      <VideoCard
        meta={state.data}
        theme={theme}
        layout={layout}
        workspaceId={workspaceId}
        variant="panel"
        autoPlayOnDesktop
        enableOpenShortcut
        subscribe={subscribe}
        revealInFiles={revealInFiles}
      />
    </ScrollView>
  );
}

function useStyles(theme: PluginFilePanelProps["theme"], compact: boolean) {
  const baseFont = theme.fontSize?.base ?? 14;
  return useMemo(
    () =>
      StyleSheet.create({
        container: {
          flex: 1,
          backgroundColor: theme.colors.surface0,
        },
        content: {
          padding: compact ? 12 : 20,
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
        errorText: {
          color: theme.colors.statusDanger,
          fontSize: baseFont,
          textAlign: "center",
        },
        retryBtn: {
          paddingHorizontal: 14,
          paddingVertical: 8,
          borderRadius: 8,
          backgroundColor: theme.colors.surface2,
          borderWidth: StyleSheet.hairlineWidth,
          borderColor: theme.colors.border,
        },
        retryText: {
          color: theme.colors.foreground,
          fontSize: baseFont,
        },
      }),
    [baseFont, compact, theme],
  );
}
