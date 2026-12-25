# Video Preview

Video Preview adds lazy inline video preview cards to Paseo chat timelines and provides dedicated file-panel players for local video (`.mp4`, `.mov`, `.webm`, `.mkv`, `.m4v`) and audio (`.mp3`, `.wav`, `.m4a`, `.aac`, `.ogg`, `.opus`, `.flac`) files.

## How it works

Cards show metadata and a small JPEG thumbnail (up to 16 KB) without downloading media bytes until Play is pressed.

- On desktop and web, the plugin prefers a loopback-only (`127.0.0.1`) HTTP Range stream for lossless playback without transcoding, falling back automatically if a codec is unsupported or the local stream is unreachable.
- On iOS and Android, video plays through a sandboxed streaming player with ManagedMediaSource/MediaSource and Blob fallback, transcoding incompatible or large files on demand into cached 720p fragmented MP4 previews. Non-native audio formats (such as `.ogg`, `.opus`, and `.flac`) transcode to cached AAC `.m4a` on iOS when played.
- Open / Download launches the file in the desktop OS default app or serves a temporary token-authenticated HTTP Range link (and mobile landing page) over Tailscale or private LAN.

Interface text follows Paseo's language setting (English and Simplified Chinese) and updates live.

## Setup and settings

Requires Paseo 0.22.0 or later and `ffmpeg` / `ffprobe` available on `PATH` (or configured via `FFMPEG_PATH` / `FFPROBE_PATH`). Host-scoped settings include:

- Auto-detect local video paths in finished agent replies (default on, up to 5 cards per turn).
- Register the `show_video` agent tool and a matching system prompt hint (default on).
- Prefer lossless local streaming on desktop (default on).
- Direct-play file size limit in MB (default 8 MB), recommended max inline duration in minutes (default 10 min), and desktop LRU cache limit in MB (default 2048 MB).
- Optional host address override and port (default `0`, ephemeral) for mobile Open / Download links.

A keyboard shortcut (`Ctrl+Shift+O` / `Cmd+Shift+O`) opens the focused media item in the default app and can be rebound in Settings.

## Data access, permissions, and limits

The plugin reads only local media paths referenced by the user, file panel, agent tool call, or finished assistant reply. It stores transcoded previews and thumbnails locally under `~/.paseo/cache/video-preview` (or `$PASEO_HOME/cache/video-preview`) and deletes only cache files when pruning or clearing. When enabled, it attaches the `show_video` tool and appends a short instruction reminding agents to use it for local video paths; tool responses return metadata to the active agent provider.

Temporary direct-stream URLs use 24-byte random tokens that expire after 30 minutes; desktop direct-play tokens also enforce loopback origin and `Host` header checks. The HTTP server stops automatically after 30 minutes of inactivity. Mobile Open / Download requires LAN or Tailscale connectivity between the device and the daemon host.
