import type { PluginClientContext } from "@getpaseo/plugin/client";
import {
  AUDIO_EXTENSIONS,
  VIDEO_CARD_KIND,
  VIDEO_CARD_VERSION,
  VIDEO_EXTENSIONS,
  videoCardDataSchema,
} from "./shared/video";
import { AudioFilePanel } from "./client/audio-file-panel";
import { messages } from "./client/messages";
import { VideoSettingsScreen } from "./client/settings-screen";
import { VideoFilePanel } from "./client/video-file-panel";
import { VideoTimelineItem } from "./client/video-timeline-item";

export default function contribute(client: PluginClientContext) {
  const subscribe = client.subscribe.bind(client);
  const revealInFiles = (workspaceId: string, revealPath: string) => {
    client.workspaceLayout(workspaceId).open({
      panelId: "paseo/files",
      params: { reveal: revealPath },
    });
  };

  const stopAction = client.addAction({
    id: "media.open-default",
    title: messages.message("plugin.openDefaultAction"),
    icon: "ExternalLink",
    context: "workspace",
  });

  const stopKeybinding = client.addKeybinding({
    action: "media.open-default",
    combo: "Mod+Shift+O",
    when: { scope: "media-preview" },
  });

  const stopCommand = client.addCommandCenterItem({
    id: "open-media-default",
    action: "media.open-default",
    keywords: ["video", "audio", "mp3", "mp4", "default", "open", "默认应用"],
  });

  const stopTimeline = client.addTimelineRenderer({
    kind: VIDEO_CARD_KIND,
    version: VIDEO_CARD_VERSION,
    schema: videoCardDataSchema,
    Component: (props) => (
      <VideoTimelineItem
        {...props}
        subscribe={subscribe}
        revealInFiles={revealInFiles}
      />
    ),
  });

  const stopFilePanel = client.addFilePanel({
    id: "video-player",
    title: messages.message("plugin.videoTab"),
    icon: "Film",
    files: { extensions: [...VIDEO_EXTENSIONS] },
    Component: (props) => (
      <VideoFilePanel
        {...props}
        subscribe={subscribe}
        revealInFiles={revealInFiles}
      />
    ),
  });

  const stopAudioPanel = client.addFilePanel({
    id: "audio-player",
    title: messages.message("plugin.audioTab"),
    icon: "Volume2",
    files: { extensions: [...AUDIO_EXTENSIONS] },
    Component: (props) => (
      <AudioFilePanel
        {...props}
        subscribe={subscribe}
        revealInFiles={revealInFiles}
      />
    ),
  });

  const stopSettings = client.addSettingsScreen({
    id: "video-preview",
    title: messages.message("plugin.name"),
    icon: "Film",
    Component: VideoSettingsScreen,
  });

  return () => {
    stopSettings();
    stopAudioPanel();
    stopFilePanel();
    stopTimeline();
    stopCommand();
    stopKeybinding();
    stopAction();
  };
}
