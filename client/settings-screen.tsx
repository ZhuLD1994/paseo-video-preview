import {
  useRpc,
  useSettings,
  useTranslation,
  type PluginSurfaceProps,
  type SettingsState,
} from "@getpaseo/plugin/client";
import {
  SettingsAction,
  SettingsCard,
  SettingsInput,
  SettingsRow,
  SettingsSection,
  SettingsSwitch,
  useToast,
} from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useMemo, useState } from "react";
import { ScrollView, Text, View } from "react-native";
import { videoSettings } from "../shared/settings";
import {
  formatBytes,
  videoCacheStatsRpc,
  videoClearCacheRpc,
} from "../shared/video";
import { messages } from "./messages";

type ReadySettings = Extract<SettingsState<typeof videoSettings.schema>, { status: "ready" }>;

interface CacheStats {
  cacheDir: string;
  totalBytes: number;
  fileCount: number;
  limitBytes: number;
}

function VideoSettingsBody({
  settings,
  theme,
}: {
  settings: ReadySettings;
  theme: PluginSurfaceProps["theme"];
}) {
  const { t } = useTranslation(messages);
  const toast = useToast();
  const fetchStats = useRpc(videoCacheStatsRpc);
  const clearCache = useRpc(videoClearCacheRpc);

  const [cacheStats, setCacheStats] = useState<CacheStats | null>(null);
  const [cacheBusy, setCacheBusy] = useState(false);

  const [draft, setDraft] = useState(() => ({
    cacheLimitMb: String(settings.values.cacheLimitMb),
    directPlayMaxMb: String(settings.values.directPlayMaxMb),
    maxDurationMinutes: String(settings.values.maxDurationMinutes),
    externalStreamHost: settings.values.externalStreamHost,
    externalStreamPort: String(settings.values.externalStreamPort),
  }));
  const [formError, setFormError] = useState<string | null>(null);

  const mutedStyle = useMemo(
    () => ({ color: theme.colors.foregroundMuted, fontSize: theme.fontSize?.sm ?? 12 }),
    [theme],
  );
  const textStyle = useMemo(
    () => ({ color: theme.colors.foreground, fontSize: theme.fontSize?.base ?? 14 }),
    [theme],
  );

  const refreshStats = useCallback(async () => {
    try {
      const next = await fetchStats({});
      setCacheStats(next);
    } catch {
      // Non-fatal in settings view.
    }
  }, [fetchStats]);

  useEffect(() => {
    void refreshStats();
  }, [refreshStats]);

  const handleToggleAutoDetect = useCallback(
    (autoDetectInReplies: boolean) => {
      void settings.save(
        { ...settings.values, autoDetectInReplies },
        settings.revision,
      );
    },
    [settings],
  );

  const handleToggleAgentTool = useCallback(
    (enableAgentTool: boolean) => {
      void settings.save(
        { ...settings.values, enableAgentTool },
        settings.revision,
      );
    },
    [settings],
  );

  const handleToggleDesktopDirect = useCallback(
    (desktopDirectPlay: boolean) => {
      void settings.save(
        { ...settings.values, desktopDirectPlay },
        settings.revision,
      );
    },
    [settings],
  );

  const handleSaveNumericAndNetwork = useCallback(async () => {
    setFormError(null);
    const cacheLimitMb = Number(draft.cacheLimitMb.trim());
    const directPlayMaxMb = Number(draft.directPlayMaxMb.trim());
    const maxDurationMinutes = Number(draft.maxDurationMinutes.trim());
    const externalStreamPort = Number(draft.externalStreamPort.trim() || "0");

    const parsed = videoSettings.schema.safeParse({
      ...settings.values,
      cacheLimitMb,
      directPlayMaxMb,
      maxDurationMinutes,
      externalStreamHost: draft.externalStreamHost.trim(),
      externalStreamPort,
    });
    if (!parsed.success) {
      setFormError(parsed.error.issues.map((i) => i.message).join("; "));
      return;
    }
    const ok = await settings.save(parsed.data, settings.revision);
    if (ok) {
      toast.show(t("settings.saveSuccess"), { variant: "success" });
      void refreshStats();
    }
  }, [draft, refreshStats, settings, t, toast]);

  const handleClearCache = useCallback(async () => {
    if (cacheBusy) return;
    setCacheBusy(true);
    try {
      const result = await clearCache({});
      toast.show(
        t("settings.clearCacheSuccess", {
          count: result.removedFiles,
          bytes: formatBytes(result.freedBytes),
        }),
        { variant: "success" },
      );
      await refreshStats();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setCacheBusy(false);
    }
  }, [cacheBusy, clearCache, refreshStats, t, toast]);

  return (
    <ScrollView style={{ flex: 1, backgroundColor: theme.colors.surface0 }}>
      <View style={{ padding: 16, gap: 16 }}>
        <SettingsSection title={t("settings.triggersSection")}>
          <SettingsCard>
            <SettingsSwitch
              label={t("settings.autoDetectLabel")}
              hint={t("settings.autoDetectHint")}
              value={settings.values.autoDetectInReplies}
              disabled={settings.saving}
              onValueChange={handleToggleAutoDetect}
            />
            <SettingsSwitch
              label={t("settings.enableToolLabel")}
              hint={t("settings.enableToolHint")}
              value={settings.values.enableAgentTool}
              disabled={settings.saving}
              onValueChange={handleToggleAgentTool}
            />
          </SettingsCard>
        </SettingsSection>

        <SettingsSection title={t("settings.playbackSection")}>
          <SettingsCard>
            <SettingsSwitch
              label={t("settings.desktopDirectLabel")}
              hint={t("settings.desktopDirectHint")}
              value={settings.values.desktopDirectPlay}
              disabled={settings.saving}
              onValueChange={handleToggleDesktopDirect}
            />
            <SettingsRow
              label={t("settings.shortcutLabel")}
              hint={t("settings.shortcutHint")}
            >
              <Text style={textStyle}>Ctrl+Shift+O / Cmd+Shift+O</Text>
            </SettingsRow>
            <SettingsInput
              label={t("settings.directMaxMbLabel")}
              hint={t("settings.directMaxMbHint")}
              initialValue={draft.directPlayMaxMb}
              onChangeText={(directPlayMaxMb) =>
                setDraft((cur) => ({ ...cur, directPlayMaxMb }))
              }
              disabled={settings.saving}
            />
            <SettingsInput
              label={t("settings.maxDurationLabel")}
              hint={t("settings.maxDurationHint")}
              initialValue={draft.maxDurationMinutes}
              onChangeText={(maxDurationMinutes) =>
                setDraft((cur) => ({ ...cur, maxDurationMinutes }))
              }
              disabled={settings.saving}
            />
            <SettingsInput
              label={t("settings.cacheLimitLabel")}
              hint={t("settings.cacheLimitHint")}
              initialValue={draft.cacheLimitMb}
              onChangeText={(cacheLimitMb) =>
                setDraft((cur) => ({ ...cur, cacheLimitMb }))
              }
              disabled={settings.saving}
            />
          </SettingsCard>
        </SettingsSection>

        <SettingsSection title={t("settings.networkSection")}>
          <SettingsCard>
            <SettingsInput
              label={t("settings.hostOverrideLabel")}
              hint={t("settings.hostOverrideHint")}
              placeholder={t("settings.hostPlaceholder")}
              initialValue={draft.externalStreamHost}
              onChangeText={(externalStreamHost) =>
                setDraft((cur) => ({ ...cur, externalStreamHost }))
              }
              disabled={settings.saving}
            />
            <SettingsInput
              label={t("settings.portLabel")}
              hint={t("settings.portHint")}
              placeholder="0"
              initialValue={draft.externalStreamPort}
              onChangeText={(externalStreamPort) =>
                setDraft((cur) => ({ ...cur, externalStreamPort }))
              }
              disabled={settings.saving}
            />
            <SettingsAction
              label={t("settings.saveParamsLabel")}
              actionLabel={settings.saving ? t("common.saving") : t("common.save")}
              disabled={settings.saving}
              onPress={() => void handleSaveNumericAndNetwork()}
            />
          </SettingsCard>
          {formError ? (
            <Text style={{ color: theme.colors.statusDanger, fontSize: theme.fontSize?.sm ?? 12 }}>
              {formError}
            </Text>
          ) : null}
          {settings.saveError ? (
            <Text style={{ color: theme.colors.statusDanger, fontSize: theme.fontSize?.sm ?? 12 }}>
              {settings.saveError}
            </Text>
          ) : null}
        </SettingsSection>

        <SettingsSection title={t("settings.cacheSection")}>
          <SettingsCard>
            <SettingsRow
              label={t("settings.cacheUsageLabel")}
              hint={cacheStats ? cacheStats.cacheDir : t("settings.cacheCalculating")}
            >
              <Text style={textStyle}>
                {cacheStats
                  ? t("settings.cacheStatsValue", {
                      used: formatBytes(cacheStats.totalBytes),
                      limit: formatBytes(cacheStats.limitBytes),
                      count: cacheStats.fileCount,
                    })
                  : "—"}
              </Text>
            </SettingsRow>
            <SettingsAction
              label={t("settings.clearCacheLabel")}
              hint={t("settings.clearCacheHint")}
              actionLabel={cacheBusy ? t("settings.clearingCacheAction") : t("settings.clearCacheAction")}
              disabled={cacheBusy}
              onPress={() => void handleClearCache()}
            />
          </SettingsCard>
          <Text style={mutedStyle}>{t("settings.mobileFootnote")}</Text>
        </SettingsSection>
      </View>
    </ScrollView>
  );
}

export function VideoSettingsScreen({ theme }: PluginSurfaceProps) {
  const { t } = useTranslation(messages);
  const settings = useSettings(videoSettings);
  const textStyle = useMemo(
    () => ({ color: theme.colors.foreground, fontSize: theme.fontSize?.base ?? 14 }),
    [theme],
  );
  if (settings.status === "loading") {
    return (
      <View style={{ padding: 20, backgroundColor: theme.colors.surface0, flex: 1 }}>
        <Text style={textStyle}>{t("settings.loading")}</Text>
      </View>
    );
  }
  if (settings.status !== "ready") {
    return (
      <View style={{ padding: 20, backgroundColor: theme.colors.surface0, flex: 1 }}>
        <SettingsSection title={t("plugin.name")}>
          <Text style={textStyle}>{settings.error}</Text>
          <SettingsAction label={t("settings.retry")} actionLabel={t("settings.reload")} onPress={settings.reload} />
          {settings.status === "invalid" ? (
            <SettingsAction label={t("settings.restoreDefaults")} actionLabel={t("settings.reset")} onPress={settings.reset} />
          ) : null}
        </SettingsSection>
      </View>
    );
  }
  return <VideoSettingsBody settings={settings} theme={theme} />;
}
