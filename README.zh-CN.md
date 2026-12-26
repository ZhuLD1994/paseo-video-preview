# 音视频预览（Paseo 插件）

<img src="assets/icon.png" width="96" height="96" alt="Video Preview 图标">

[English](README.md) | **简体中文**

[![CI](https://github.com/ZhuLD1994/paseo-video-preview/actions/workflows/ci.yml/badge.svg)](https://github.com/ZhuLD1994/paseo-video-preview/actions/workflows/ci.yml)
![Paseo >=0.22.0](https://img.shields.io/badge/Paseo-%3E%3D0.22.0-4f46e5)
![License: MIT](https://img.shields.io/badge/License-MIT-7c3aed)

一个 [Paseo](https://paseo.sh) 插件，为聊天时间线提供**懒加载视频预览卡片**，并为本地视频与音频文件提供**专属播放器**，支持桌面端无转码原画直播与移动端 720p fMP4 流式播放。

## 界面预览

<p align="center">
  <img src="assets/screenshot-card-zh-CN.png" width="520" alt="聊天内懒加载视频预览卡片">
</p>

<p align="center">
  <img src="assets/screenshot-audio-zh-CN.png" width="600" alt="专属音频播放器面板">
</p>

<p align="center">
  <img src="assets/screenshot-settings-zh-CN.png" width="680" alt="音视频预览设置">
</p>

## 功能亮点

- **未点击播放 0 流量**：聊天卡片与移动端文件面板仅探测元信息并提取不超过 `16 KB` 的 JPEG 缩略图，点击播放前不传输视频正文。
- **桌面端原画无转码直播**：通过仅限本机 `127.0.0.1` 的 HTTP Range 服务直出原文件，遇到不兼容编码时自动回退至兼容转码。
- **移动端 720p fMP4 流式管线**：采用拉取背压分片（`<= 512 KB`），依次兼容 `ManagedMediaSource`（iOS 17.1+）、`MediaSource`（Android/Chromium）与 Blob 回退，并附带 LRU 磁盘缓存。
- **专属音频播放器**：提供精确到 `0.1s` 的时间戳、`-5s / -2s / +2s / +5s` 快退快进、`0.75x–2x` 倍速、循环播放；iOS 播放 OGG/Opus/FLAC 时自动按需转码为 AAC `.m4a` 并缓存。
- **`show_video` 工具 + 回复自动识别**：Agent 可主动附加带说明的视频卡片，回复结束时也会自动扫描本地视频路径（每轮最多 5 张）。
- **移动端 `/watch/` 落地页**：Android 支持 `intent://` 唤起系统本地播放器，并提供内联回退、拖动进度条、`?download=1` 下载与浏览器语言自适应。
- **中英文实时切换**：基于 Paseo 原生 i18n API，跟随应用语言自动更新（`en` / `zh-CN`）。

## 安装

需要 Paseo `>=0.22.0` 以及 FFmpeg（`ffmpeg` + `ffprobe`）。

```bash
paseo plugin add git:ZhuLD1994/paseo-video-preview
```

如需固定到发布版本：

```bash
paseo plugin add git:ZhuLD1994/paseo-video-preview --ref v1.0.1
```

### 安装 FFmpeg

- **macOS**：`brew install ffmpeg`
- **Windows**：`winget install Gyan.FFmpeg` 或 `choco install ffmpeg`
- **Ubuntu / Debian**：`sudo apt-get install -y ffmpeg`

也可通过环境变量 `FFMPEG_PATH` 与 `FFPROBE_PATH` 手动指定路径。

## 支持格式

| 类型 | 扩展名 | 桌面端 | iOS / Android |
| --- | --- | --- | --- |
| 视频 | `.mp4`、`.mov`、`.webm`、`.mkv`、`.m4v` | HTTP Range 原画直播（不兼容时回退 720p fMP4） | `<= 8 MB` 兼容 H.264 MP4 按需直出，其余缓存转码 720p fMP4 |
| 音频 | `.mp3`、`.wav`、`.m4a`、`.aac`、`.ogg`、`.opus`、`.flac` | HTTP Range 直出，支持倍速/跳转/循环 | `.mp3`/`.wav`/`.m4a`/`.aac` 按需直出；其余在 iOS 上缓存转码为 AAC `.m4a` |

## 设置项

| 设置 | 默认值 | 说明 |
| --- | --- | --- |
| 自动识别回复中的视频路径 | `true` | 扫描结束的回复并附加懒加载视频卡片 |
| 注册 `show_video` 工具 | `true` | 向会话注入 `show_video` 工具与提示词说明 |
| 桌面端原画无转码直播 | `true` | 通过 `127.0.0.1` 直接流式播放原文件 |
| 直出原片体积上限 | `8` MB | 兼容 H.264 MP4 免转码直出阈值 |
| 建议内联播放最长时长 | `10` 分钟 | 超过时在卡片上提示建议系统打开 |
| 缓存上限 | `2048` MB | `~/.paseo/cache/video-preview` 下的 LRU 上限 |
| 外部主机覆写 / 端口 | 自动 / `0` | 移动端外链优先探测 Tailscale IP，端口默认自动分配 |

## 安全与隐私

- 桌面直连令牌严格校验回环来源与 `Host` 请求头，防止 DNS 重绑定。
- 所有流式、探活与 `/watch/` 链接均使用 24 字节随机十六进制令牌，30 分钟后失效，服务闲置 30 分钟自动关闭。
- `/watch/` 落地页启用严格 CSP、`X-Content-Type-Options: nosniff`、`Referrer-Policy: no-referrer` 与 `Cache-Control: no-store`。
- 清理缓存仅删除转码预览与缩略图，绝不触碰原视频文件。

## 本地开发

```bash
npm install
npm run typecheck
npm test
```

## 许可证

[MIT](LICENSE) © 2026 ZhuLD1994
