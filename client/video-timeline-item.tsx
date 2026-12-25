import {
  useAgent,
  type PluginClientContext,
  type PluginTimelineItemProps,
} from "@getpaseo/plugin/client";
import type { VideoCardData } from "../shared/video";
import { VideoCard } from "./video-card";

export interface VideoTimelineItemDeps {
  subscribe: PluginClientContext["subscribe"];
  revealInFiles: (workspaceId: string, revealPath: string) => void;
}

export function VideoTimelineItem({
  agentId,
  item,
  theme,
  layout,
  subscribe,
  revealInFiles,
}: PluginTimelineItemProps<VideoCardData> & VideoTimelineItemDeps) {
  const workspaceId = useAgent(agentId, (agent) => agent?.workspaceId ?? null);
  return (
    <VideoCard
      meta={item.data}
      theme={theme}
      layout={layout}
      workspaceId={workspaceId}
      variant="timeline"
      subscribe={subscribe}
      revealInFiles={revealInFiles}
    />
  );
}
