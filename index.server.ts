import { stat } from "node:fs/promises";
import { defineAgentTool, type PluginServerContext } from "@getpaseo/plugin/server";
import { z } from "zod";
import { extractVideoPathsFromText } from "./shared/path-extract.js";
import { videoSettings } from "./shared/settings.js";
import {
  VIDEO_CARD_KIND,
  VIDEO_CARD_VERSION,
  audioPrepareRpc,
  audioProbeRpc,
  mediaDirectUrlRpc,
  videoCacheStatsRpc,
  videoChunkRpc,
  videoClearCacheRpc,
  videoExternalAccessRpc,
  videoProbeRpc,
  videoPrepareSubscription,
} from "./shared/video.js";
import { normalizePathKey, resolveVideoPath } from "./server/paths.js";
import { VideoService, makeVideoTimelineItemId } from "./server/video-service.js";

const MAX_AUTO_VIDEOS_PER_TURN = 5;

const SYSTEM_PROMPT_HINT =
  "When sharing or referencing a local video file (.mp4, .mov, .webm, .mkv, .m4v) with the user, call the show_video tool so Paseo displays a lazy thumbnail preview card in chat without downloading the video until clicked.";

export default function contribute(server: PluginServerContext) {
  const settingsHandle = server.registerSettings(videoSettings);
  const service = new VideoService();

  const stopSettingsSync = settingsHandle.subscribe((state) => {
    if (state.status === "ready") {
      service.updateSettings(state.values);
    }
  });

  void settingsHandle.read().then((state) => {
    if (state.status === "ready") {
      service.updateSettings(state.values);
    }
  });

  const showVideoTool = defineAgentTool({
    name: "show_video",
    title: "Show Video Preview",
    description:
      "Attach a lazy inline video preview card (thumbnail, duration, file size, resolution, on-demand streaming playback) to the conversation timeline for a local video file.",
    input: z.object({
      path: z.string().min(1).describe("Absolute or workspace-relative path to the local video file"),
      caption: z.string().max(300).optional().describe("Optional short caption shown below the video card"),
    }),
    async execute({ path, caption }, { agent, paseo }) {
      const data = await service.buildCardData({
        path,
        cwd: agent.cwd,
        caption,
        source: "tool",
      });
      await paseo.agents.ref(agent.id).timeline.append({
        type: "plugin",
        id: makeVideoTimelineItemId(data.path),
        kind: VIDEO_CARD_KIND,
        version: VIDEO_CARD_VERSION,
        data,
      });
      service.markToolVideoPosted(agent.id, data.path);
      return {
        text: `Attached video preview card for ${data.displayPath}`,
        structuredContent: {
          path: data.path,
          displayPath: data.displayPath,
          sizeBytes: data.sizeBytes,
          durationSec: data.durationSec,
        },
      };
    },
  });

  server.handle(videoProbeRpc, async (input) => {
    return service.buildCardData({
      path: input.path,
      cwd: input.cwd,
      source: "file",
    });
  });

  server.handle(videoPrepareSubscription, async (input, { push, signal }) => {
    await service.prepareStream(input, (event) => push(event), signal);
  });

  server.handle(videoChunkRpc, async (input) => {
    return service.readChunk(input.sessionId, input.offset, input.length);
  });

  server.handle(videoExternalAccessRpc, async (input) => {
    return service.externalAccess(input);
  });

  server.handle(videoCacheStatsRpc, async () => {
    return service.getCacheStats();
  });

  server.handle(videoClearCacheRpc, async () => {
    return service.clearCache();
  });

  server.handle(mediaDirectUrlRpc, async (input) => {
    return service.issueDirectStreamUrl(input);
  });

  server.handle(audioProbeRpc, async (input) => {
    return service.probeAudio(input);
  });

  server.handle(audioPrepareRpc, async (input) => {
    return service.prepareAudio(input);
  });

  server.addHook("agent.open.before", async ({ request }) => {
    if (request.background) return;
    if (!service.getSettings().enableAgentTool) return;
    const nextTools = request.capabilities.tools
      ? [...request.tools, showVideoTool]
      : request.tools;
    const nextPrompt = request.capabilities.appendSystemPrompt
      ? [...(request.appendSystemPrompt ?? []), SYSTEM_PROMPT_HINT]
      : request.appendSystemPrompt;
    return {
      ...request,
      tools: nextTools,
      ...(nextPrompt !== undefined ? { appendSystemPrompt: nextPrompt } : {}),
    };
  });

  server.addHook("agent.turn.after", async (event, { paseo }) => {
    if (event.agent.background) return;
    if (event.outcome.kind === "canceled") return;
    if (!event.turnId) return;
    if (!service.getSettings().autoDetectInReplies) return;

    const agent = paseo.agents.ref(event.agent.id);
    const page = await agent.timeline.refetch({
      direction: "tail",
      limit: 1,
      wholeTurns: true,
    });
    const turnEntries = page.entries.filter((entry) => entry.turnId === event.turnId);
    if (turnEntries.length === 0) return;

    const existingVideoKeys = new Set<string>();
    const assistantTexts: string[] = [];

    for (const entry of turnEntries) {
      const item = entry.item;
      if (item.type === "plugin" && item.kind === VIDEO_CARD_KIND && item.data && typeof item.data === "object") {
        const existingPath = Reflect.get(item.data, "path");
        if (typeof existingPath === "string" && existingPath) {
          existingVideoKeys.add(normalizePathKey(existingPath));
        }
      } else if (item.type === "assistant_message" && typeof item.text === "string") {
        assistantTexts.push(item.text);
      }
    }

    if (assistantTexts.length === 0) return;
    const candidates = extractVideoPathsFromText(assistantTexts.join("\n\n"));
    if (candidates.length === 0) return;

    let attachedCount = 0;
    for (const candidate of candidates) {
      if (attachedCount >= MAX_AUTO_VIDEOS_PER_TURN) break;
      let resolved;
      try {
        resolved = resolveVideoPath(candidate, event.agent.cwd);
      } catch {
        continue;
      }
      const key = normalizePathKey(resolved.resolvedPath);
      if (existingVideoKeys.has(key)) continue;
      if (service.wasToolVideoPostedRecently(event.agent.id, resolved.resolvedPath)) continue;

      try {
        const fileStat = await stat(resolved.resolvedPath);
        if (!fileStat.isFile()) continue;
      } catch {
        continue;
      }

      try {
        const data = await service.buildCardData({
          path: resolved.resolvedPath,
          cwd: event.agent.cwd,
          source: "auto",
        });
        await agent.timeline.append({
          type: "plugin",
          id: makeVideoTimelineItemId(data.path, event.turnId),
          kind: VIDEO_CARD_KIND,
          version: VIDEO_CARD_VERSION,
          data,
        });
        existingVideoKeys.add(key);
        attachedCount += 1;
      } catch (err) {
        console.warn("[video-preview] Failed to attach auto video card", resolved.resolvedPath, err);
      }
    }
  });

  return async () => {
    stopSettingsSync();
    await service.dispose();
  };
}
