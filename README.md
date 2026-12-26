# Video Preview for Paseo

<img src="assets/icon.png" width="96" height="96" alt="Video Preview icon">

**English** | [简体中文](README.zh-CN.md)

[![CI](https://github.com/ZhuLD1994/paseo-video-preview/actions/workflows/ci.yml/badge.svg)](https://github.com/ZhuLD1994/paseo-video-preview/actions/workflows/ci.yml)
![Paseo >=0.22.0](https://img.shields.io/badge/Paseo-%3E%3D0.22.0-4f46e5)
![License: MIT](https://img.shields.io/badge/License-MIT-7c3aed)

A [Paseo](https://paseo.sh) plugin providing **lazy inline video preview cards** in chat timelines and **native video & audio file-panel players** with desktop zero-transcode streaming and mobile 720p fMP4 playback.

## Screenshots

<p align="center">
  <img src="assets/screenshot-card-en.png" width="520" alt="Inline lazy video preview card">
</p>

<p align="center">
  <img src="assets/screenshot-audio-en.png" width="600" alt="Native audio player panel">
</p>

<p align="center">
  <img src="assets/screenshot-settings-en.png" width="680" alt="Video Preview settings">
</p>

## Highlights

- **Zero bytes until Play**: timeline cards and mobile file tabs probe metadata and extract a compact `<= 16 KB` JPEG thumbnail without downloading video bytes until tapped.
- **Desktop direct streaming**: streams original media over a loopback-only `127.0.0.1` HTTP Range server with zero transcoding and automatic fallback on unsupported codecs.
- **Mobile 720p fMP4 pipeline**: pull-based backpressured chunks (`<= 512 KB`) into `ManagedMediaSource` (iOS 17.1+), `MediaSource` (Android/Chromium), or Blob fallback, plus LRU disk caching.
- **Native audio panel**: precise `0.1s` readout, `-5s / -2s / +2s / +5s` skip controls, `0.75x–2x` playback speed, loop toggle, and automatic iOS AAC `.m4a` transcode for OGG/Opus/FLAC.
- **`show_video` tool + auto-detection**: agents can proactively attach preview cards with captions, and finished replies mentioning local video paths are scanned automatically (up to 5 per turn).
- **Mobile `/watch/` landing page**: Android `intent://` handoff to native players with inline fallback, HTTP Range seeking, `?download=1`, and browser-language detection.
- **Bilingual UI (live-switching)**: follows Paseo's app language (`en` and `zh-CN`).

## Install

Requires Paseo `>=0.22.0` and FFmpeg (`ffmpeg` + `ffprobe`).

```bash
paseo plugin add git:ZhuLD1994/paseo-video-preview
```

Or pin to a release tag:

```bash
paseo plugin add git:ZhuLD1994/paseo-video-preview --ref v1.0.1
```

### Install FFmpeg

- **macOS**: `brew install ffmpeg`
- **Windows**: `winget install Gyan.FFmpeg` or `choco install ffmpeg`
- **Ubuntu / Debian**: `sudo apt-get install -y ffmpeg`

You can also override binary locations with `FFMPEG_PATH` and `FFPROBE_PATH`.

## Supported formats

| Type | Extensions | Desktop | iOS / Android |
| --- | --- | --- | --- |
| Video | `.mp4`, `.mov`, `.webm`, `.mkv`, `.m4v` | Direct HTTP Range stream (fallback to 720p fMP4) | Lazy direct H.264 MP4 (`<= 8 MB`) or cached 720p fMP4 |
| Audio | `.mp3`, `.wav`, `.m4a`, `.aac`, `.ogg`, `.opus`, `.flac` | Direct HTTP Range stream with speed/skip/loop | Native direct (`.mp3`/`.wav`/`.m4a`/`.aac`); cached AAC `.m4a` on iOS for others |

## Settings

| Setting | Default | Description |
| --- | --- | --- |
| Auto-detect local video paths | `true` | Scans finished replies for local video paths |
| Register `show_video` tool | `true` | Attaches the `show_video` agent tool and prompt hint |
| Desktop direct local streaming | `true` | Streams original files over `127.0.0.1` without transcoding |
| Direct-play size limit | `8` MB | Max H.264 MP4 size served directly before 720p preview |
| Recommended max inline duration | `10` min | Displays a system-player badge above this duration |
| Cache limit | `2048` MB | LRU limit under `~/.paseo/cache/video-preview` |
| External host override / port | auto / `0` | Tailscale-first host override and ephemeral port for mobile links |

## Security and privacy

- Desktop direct streams bind strictly to loopback semantics with `Host` header and loopback remote-address checks to mitigate DNS rebinding.
- All stream, ping, and `/watch/` URLs require unguessable 24-byte hex tokens that expire after 30 minutes and auto-stop after 30 minutes of inactivity.
- Watch pages set strict Content-Security-Policy, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, and `Cache-Control: no-store`.
- Clearing cache deletes only transcoded previews and thumbnails, never original media files.

## Development

```bash
npm install
npm run typecheck
npm test
```

## License

[MIT](LICENSE) © 2026 ZhuLD1994
