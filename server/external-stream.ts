import { randomBytes } from "node:crypto";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import type { AddressInfo } from "node:net";
import { pipeline } from "node:stream";
import { spawnProcess } from "@getpaseo/plugin/server";

interface StreamTokenEntry {
  filePath: string;
  fileName: string;
  mimeType: string;
  hostHint: string;
  localhostOnly: boolean;
  expiresAtMs: number;
}

const TOKEN_TTL_MS = 30 * 60 * 1000;
const IDLE_SHUTDOWN_MS = 30 * 60 * 1000;
const WATCH_PAGE_CSP =
  "default-src 'none'; media-src 'self'; style-src 'unsafe-inline'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'";

function isLoopbackAddress(address: string | undefined): boolean {
  return address === "127.0.0.1" || address === "::1" || address === "::ffff:127.0.0.1";
}

function isTailscaleIpv4(ip: string): boolean {
  const parts = ip.split(".").map((p) => Number(p));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return false;
  }
  return parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127;
}

function isPrivateLanIpv4(ip: string): boolean {
  const parts = ip.split(".").map((p) => Number(p));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return false;
  }
  if (parts[0] === 10) return true;
  if (parts[0] === 192 && parts[1] === 168) return true;
  if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true;
  return false;
}

export function detectReachableHost(
  configuredHost: string,
  platform: "web" | "ios" | "android",
): string {
  if (platform === "web") return "127.0.0.1";
  const trimmed = configuredHost.trim();
  if (trimmed) return trimmed;

  const interfaces = os.networkInterfaces();
  let lanFallback: string | null = null;
  for (const list of Object.values(interfaces)) {
    if (!list) continue;
    for (const iface of list) {
      if (iface.internal || iface.family !== "IPv4") continue;
      if (isTailscaleIpv4(iface.address)) {
        return iface.address;
      }
      if (!lanFallback && isPrivateLanIpv4(iface.address)) {
        lanFallback = iface.address;
      }
    }
  }
  return lanFallback ?? "127.0.0.1";
}

function parseByteRange(
  rangeHeader: string | undefined,
  totalSize: number,
): { start: number; end: number } | "invalid" | null {
  if (!rangeHeader) return null;
  if (totalSize <= 0) return "invalid";
  const match = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader.trim());
  if (!match) return "invalid";
  const [, rawStart, rawEnd] = match;
  if (rawStart === "" && rawEnd === "") return "invalid";

  if (rawStart === "") {
    const suffix = Number(rawEnd);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return "invalid";
    const start = Math.max(0, totalSize - suffix);
    return { start, end: totalSize - 1 };
  }

  const start = Number(rawStart);
  if (!Number.isSafeInteger(start) || start < 0 || start >= totalSize) return "invalid";
  if (rawEnd === "") {
    return { start, end: totalSize - 1 };
  }
  const end = Number(rawEnd);
  if (!Number.isSafeInteger(end) || end < start) return "invalid";
  return { start, end: Math.min(end, totalSize - 1) };
}

function encodeContentDispositionFilename(fileName: string): string {
  return encodeURIComponent(fileName).replace(/['()*]/g, (ch) =>
    `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function formatHumanBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = bytes / 1024;
  let index = 0;
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024;
    index += 1;
  }
  return `${value >= 100 ? value.toFixed(0) : value.toFixed(value >= 10 ? 1 : 2)} ${units[index]}`;
}

function sanitizeHostHeader(
  rawHost: string | undefined,
  fallbackHost: string,
  port: number,
): string {
  const candidate = (rawHost ?? "").trim();
  if (candidate && /^[a-zA-Z0-9.\[\]:-]+$/.test(candidate)) {
    return candidate;
  }
  return `${fallbackHost}:${port}`;
}

function isZhAcceptLanguage(header: string | string[] | undefined): boolean {
  const raw = Array.isArray(header) ? header.join(",") : (header ?? "");
  return /(?:^|[,\s;])zh(?:-(?:cn|hans|sg))?\b/i.test(raw);
}

function buildWatchPageHtml(input: {
  fileName: string;
  fileSize: number;
  mimeType: string;
  streamPath: string;
  downloadPath: string;
  intentUrl: string;
  isAndroid: boolean;
  isFallback: boolean;
  isZh: boolean;
}): string {
  const isAudio = input.mimeType.startsWith("audio/");
  const safeName = escapeHtml(input.fileName);
  const safeMime = escapeHtml(input.mimeType);
  const safeStreamPath = escapeHtml(input.streamPath);
  const safeDownloadPath = escapeHtml(input.downloadPath);
  const safeIntentUrl = escapeHtml(input.intentUrl);
  const sizeLabel = escapeHtml(formatHumanBytes(input.fileSize));
  const typeLabel = input.isZh ? (isAudio ? "音频" : "视频") : isAudio ? "Audio" : "Video";
  const lang = input.isZh ? "zh-CN" : "en";

  const playerMarkup = isAudio
    ? `<audio controls preload="metadata" src="${safeStreamPath}"></audio>`
    : `<video controls playsinline webkit-playsinline preload="metadata" src="${safeStreamPath}"></video>`;

  const primaryButton = input.isAndroid
    ? `<a class="btn primary" href="${safeIntentUrl}">&#9654; ${input.isZh ? "用手机本地播放器打开（无全屏提示）" : "Open in native player"}</a>`
    : "";

  const fallbackNote =
    input.isAndroid && input.isFallback
      ? `<div class="notice">${input.isZh ? "未检测到可用的本机播放器，可直接使用下方页内播放或先下载后打开。" : "No compatible native player detected. Play inline below or download first."}</div>`
      : "";

  const downloadLabel = input.isZh ? "下载保存到手机" : "Download file";
  const tipText = input.isZh
    ? "该临时链接 30 分钟内有效，走本机 / Tailscale 直连流式传输（支持拖动进度条，无需先完整下载）。"
    : "This temporary link expires in 30 minutes and streams directly over LAN / Tailscale with HTTP range seeking.";

  return `<!doctype html>
<html lang="${lang}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>${safeName}</title>
<style>
  *, *::before, *::after { box-sizing: border-box; }
  html, body {
    margin: 0;
    padding: 0;
    background: #0b0d12;
    color: #f3f4f6;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "PingFang SC", sans-serif;
    min-height: 100vh;
  }
  .wrap {
    max-width: 720px;
    margin: 0 auto;
    padding: 16px 14px 28px;
    display: flex;
    flex-direction: column;
    gap: 14px;
  }
  .header {
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .title {
    margin: 0;
    font-size: 17px;
    font-weight: 600;
    line-height: 1.35;
    word-break: break-all;
  }
  .meta {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
    align-items: center;
    font-size: 12px;
    color: #9ca3af;
  }
  .badge {
    display: inline-block;
    padding: 2px 8px;
    border-radius: 999px;
    background: #1f2937;
    color: #e5e7eb;
    border: 1px solid #374151;
    font-size: 11px;
    font-weight: 500;
  }
  .actions {
    display: flex;
    flex-direction: column;
    gap: 10px;
  }
  .btn {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 8px;
    text-decoration: none;
    border-radius: 10px;
    padding: 13px 16px;
    font-size: 15px;
    font-weight: 600;
    text-align: center;
    -webkit-tap-highlight-color: transparent;
  }
  .btn.primary {
    background: #2563eb;
    color: #ffffff;
  }
  .btn.secondary {
    background: #181c24;
    color: #f3f4f6;
    border: 1px solid #303744;
  }
  .notice {
    padding: 10px 12px;
    border-radius: 10px;
    background: rgba(180, 83, 9, 0.22);
    border: 1px solid rgba(245, 158, 11, 0.5);
    color: #fde68a;
    font-size: 13px;
    line-height: 1.45;
  }
  .player-box {
    border-radius: 12px;
    overflow: hidden;
    background: #000000;
    border: 1px solid #262c38;
  }
  video {
    display: block;
    width: 100%;
    max-height: 62vh;
    background: #000000;
  }
  audio {
    display: block;
    width: 100%;
    padding: 12px;
    background: #11151d;
  }
  .tip {
    margin: 0;
    font-size: 12px;
    color: #9ca3af;
    line-height: 1.5;
  }
</style>
</head>
<body>
<main class="wrap">
  <header class="header">
    <h1 class="title">${safeName}</h1>
    <div class="meta">
      <span class="badge">${typeLabel} · ${safeMime}</span>
      <span>${sizeLabel}</span>
    </div>
  </header>
  ${fallbackNote}
  <section class="actions">
    ${primaryButton}
    <a class="btn secondary" href="${safeDownloadPath}">&#11015; ${downloadLabel}</a>
  </section>
  <section class="player-box">
    ${playerMarkup}
  </section>
  <p class="tip">${tipText}</p>
</main>
</body>
</html>`;
}

export function openInDesktopPlayer(filePath: string): void {
  if (process.platform === "win32") {
    const child = spawnProcess("explorer.exe", [filePath], {
      detached: true,
      stdio: "ignore",
      shell: false,
    });
    child.unref();
    return;
  }
  if (process.platform === "darwin") {
    const child = spawnProcess("open", [filePath], {
      detached: true,
      stdio: "ignore",
      shell: false,
    });
    child.unref();
    return;
  }
  const child = spawnProcess("xdg-open", [filePath], {
    detached: true,
    stdio: "ignore",
    shell: false,
  });
  child.unref();
}

export class ExternalStreamServer {
  private server: http.Server | null = null;
  private listeningPort: number | null = null;
  private configuredPort = 0;
  private readonly tokens = new Map<string, StreamTokenEntry>();
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private starting: Promise<number> | null = null;

  private resetIdleTimer(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      this.sweepTokens();
      if (this.tokens.size === 0) {
        void this.stopServer();
      } else {
        this.resetIdleTimer();
      }
    }, IDLE_SHUTDOWN_MS);
    this.idleTimer.unref?.();
  }

  private sweepTokens(nowMs = Date.now()): void {
    for (const [token, entry] of this.tokens) {
      if (nowMs >= entry.expiresAtMs) {
        this.tokens.delete(token);
      }
    }
  }

  private async ensureServer(port: number): Promise<number> {
    if (this.server && this.listeningPort !== null && this.configuredPort === port) {
      return this.listeningPort;
    }
    if (this.server && this.configuredPort !== port) {
      await this.stopServer();
    }
    if (this.starting) {
      return this.starting;
    }

    this.starting = new Promise<number>((resolve, reject) => {
      const server = http.createServer((req, res) => {
        void this.handleRequest(req, res);
      });
      server.once("error", (err) => {
        this.starting = null;
        reject(err);
      });
      server.listen(port, "0.0.0.0", () => {
        this.server = server;
        this.configuredPort = port;
        const address = server.address() as AddressInfo | null;
        const boundPort = address?.port ?? port;
        this.listeningPort = boundPort;
        this.starting = null;
        this.resetIdleTimer();
        resolve(boundPort);
      });
    });

    return this.starting;
  }

  private async handleRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    this.resetIdleTimer();
    this.sweepTokens();

    const baseHeaders: Record<string, string> = {
      "Access-Control-Allow-Origin": "*",
      "Cross-Origin-Resource-Policy": "cross-origin",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
      "Cache-Control": "no-store",
    };

    const method = (req.method ?? "GET").toUpperCase();
    if (method === "OPTIONS") {
      res.writeHead(204, {
        ...baseHeaders,
        "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
        "Access-Control-Allow-Headers": "Range",
      });
      res.end();
      return;
    }
    if (method !== "GET" && method !== "HEAD") {
      res.writeHead(405, { ...baseHeaders, "Content-Type": "text/plain; charset=utf-8" });
      res.end("Method Not Allowed");
      return;
    }

    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const pingMatch = /^\/ping\/([a-f0-9]+)$/.exec(url.pathname);
    const mediaMatch = /^\/(stream|watch)\/([a-f0-9]+)\/[^/]*$/.exec(url.pathname);
    if (!pingMatch && !mediaMatch) {
      res.writeHead(404, { ...baseHeaders, "Content-Type": "text/plain; charset=utf-8" });
      res.end("Not Found");
      return;
    }

    const routeKind = pingMatch ? "ping" : mediaMatch![1];
    const token = pingMatch ? pingMatch[1] : mediaMatch![2];
    const entry = this.tokens.get(token);
    if (!entry || Date.now() >= entry.expiresAtMs) {
      this.tokens.delete(token);
      res.writeHead(404, { ...baseHeaders, "Content-Type": "text/plain; charset=utf-8" });
      res.end("Link Expired");
      return;
    }

    // Enforce Host + loopback check on localhost-only tokens to prevent DNS rebinding.
    if (entry.localhostOnly) {
      const expectedHost = `127.0.0.1:${this.listeningPort ?? 0}`;
      if (req.headers.host !== expectedHost || !isLoopbackAddress(req.socket.remoteAddress)) {
        res.writeHead(403, { ...baseHeaders, "Content-Type": "text/plain; charset=utf-8" });
        res.end("Forbidden");
        return;
      }
    }

    if (routeKind === "ping") {
      res.writeHead(204, baseHeaders);
      res.end();
      return;
    }

    let fileSize: number;
    try {
      const info = await stat(entry.filePath);
      if (!info.isFile()) {
        res.writeHead(404, { ...baseHeaders, "Content-Type": "text/plain; charset=utf-8" });
        res.end("File Unavailable");
        return;
      }
      fileSize = info.size;
    } catch {
      res.writeHead(404, { ...baseHeaders, "Content-Type": "text/plain; charset=utf-8" });
      res.end("File Not Found");
      return;
    }

    if (routeKind === "watch") {
      const host = sanitizeHostHeader(
        req.headers.host,
        entry.hostHint,
        this.listeningPort ?? 0,
      );
      const encodedName = encodeURIComponent(entry.fileName);
      const streamPath = `/stream/${token}/${encodedName}`;
      const downloadPath = `${streamPath}?download=1`;
      const safeMime = /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/i.test(entry.mimeType)
        ? entry.mimeType
        : "video/mp4";
      const fallbackWatchUrl = `http://${host}/watch/${token}/${encodedName}?fallback=1`;
      const intentUrl =
        `intent://${host}${streamPath}#Intent;scheme=http;action=android.intent.action.VIEW;` +
        `type=${safeMime};S.title=${encodeURIComponent(entry.fileName)};` +
        `S.browser_fallback_url=${encodeURIComponent(fallbackWatchUrl)};end`;
      const isAndroid = /android/i.test(String(req.headers["user-agent"] ?? ""));
      const isFallback = url.searchParams.get("fallback") === "1";

      const html = buildWatchPageHtml({
        fileName: entry.fileName,
        fileSize,
        mimeType: safeMime,
        streamPath,
        downloadPath,
        intentUrl,
        isAndroid,
        isFallback,
        isZh: isZhAcceptLanguage(req.headers["accept-language"]),
      });
      const htmlBytes = Buffer.from(html, "utf8");
      res.writeHead(200, {
        ...baseHeaders,
        "Content-Type": "text/html; charset=utf-8",
        "Content-Security-Policy": WATCH_PAGE_CSP,
        "Content-Length": htmlBytes.byteLength,
      });
      if (method === "HEAD") {
        res.end();
        return;
      }
      res.end(htmlBytes);
      return;
    }

    const headers: Record<string, string | number> = {
      ...baseHeaders,
      "Content-Type": entry.mimeType,
      "Accept-Ranges": "bytes",
    };
    if (url.searchParams.get("download") === "1") {
      headers["Content-Disposition"] =
        `attachment; filename*=UTF-8''${encodeContentDispositionFilename(entry.fileName)}`;
    }

    const range = parseByteRange(req.headers.range, fileSize);
    if (range === "invalid") {
      res.writeHead(416, { ...baseHeaders, "Content-Range": `bytes */${fileSize}` });
      res.end();
      return;
    }

    if (range) {
      const chunkLength = range.end - range.start + 1;
      res.writeHead(206, {
        ...headers,
        "Content-Range": `bytes ${range.start}-${range.end}/${fileSize}`,
        "Content-Length": chunkLength,
      });
      if (method === "HEAD") {
        res.end();
        return;
      }
      // pipeline destroys the ReadStream immediately when the client aborts during scrubbing.
      pipeline(createReadStream(entry.filePath, { start: range.start, end: range.end }), res, () => {});
      return;
    }

    res.writeHead(200, {
      ...headers,
      "Content-Length": fileSize,
    });
    if (method === "HEAD" || fileSize === 0) {
      res.end();
      return;
    }
    pipeline(createReadStream(entry.filePath), res, () => {});
  }

  async issueUrl(input: {
    filePath: string;
    fileName: string;
    mimeType: string;
    platform: "web" | "ios" | "android";
    action: "open" | "download";
    configuredHost: string;
    configuredPort: number;
    useWatchPage?: boolean;
    localhostOnly?: boolean;
  }): Promise<{ url: string; pingUrl: string; hostHint: string; expiresAtMs: number }> {
    this.sweepTokens();
    const port = await this.ensureServer(input.configuredPort);
    const token = randomBytes(24).toString("hex");
    const expiresAtMs = Date.now() + TOKEN_TTL_MS;
    const host = detectReachableHost(input.configuredHost, input.platform);
    this.tokens.set(token, {
      filePath: input.filePath,
      fileName: input.fileName,
      mimeType: input.mimeType,
      hostHint: host,
      localhostOnly: Boolean(input.localhostOnly),
      expiresAtMs,
    });
    this.resetIdleTimer();

    const pingUrl = `http://${host}:${port}/ping/${token}`;
    const encodedName = encodeURIComponent(input.fileName);
    if (input.useWatchPage) {
      const url = `http://${host}:${port}/watch/${token}/${encodedName}`;
      return { url, pingUrl, hostHint: host, expiresAtMs };
    }
    const query = input.action === "download" ? "?download=1" : "";
    const url = `http://${host}:${port}/stream/${token}/${encodedName}${query}`;
    return { url, pingUrl, hostHint: host, expiresAtMs };
  }

  async stopServer(): Promise<void> {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    const server = this.server;
    this.server = null;
    this.listeningPort = null;
    if (!server) return;
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections?.();
    });
  }

  async dispose(): Promise<void> {
    this.tokens.clear();
    await this.stopServer();
  }
}
