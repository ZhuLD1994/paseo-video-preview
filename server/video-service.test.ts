import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile, utimes } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { promisify } from "node:util";
import {
  MAX_THUMBNAIL_DATA_URL_BYTES,
  formatDurationPrecise,
  type VideoPrepareEvent,
} from "../shared/video.js";
import { pruneCacheLru, getDefaultCacheDir } from "./cache.js";
import { ExternalStreamServer, detectReachableHost } from "./external-stream.js";
import { findBinary } from "./ffmpeg.js";
import { VideoService } from "./video-service.js";

const execFileAsync = promisify(execFile);

describe("video-preview server integration", () => {
  let tempDir: string;
  let cacheDir: string;
  let mp4Path: string;
  let mkvPath: string;
  let mp3Path: string;
  let oggPath: string;
  let service: VideoService;

  before(async () => {
    tempDir = await mkdtemp(path.join(os.tmpdir(), "paseo-video-test-"));
    cacheDir = path.join(tempDir, "cache");
    mp4Path = path.join(tempDir, "sample.mp4");
    mkvPath = path.join(tempDir, "sample.mkv");
    mp3Path = path.join(tempDir, "sample.mp3");
    oggPath = path.join(tempDir, "sample.ogg");

    const ffmpegBin = await findBinary("ffmpeg");
    // Generate a 3-second synthetic H.264+AAC MP4.
    await execFileAsync(ffmpegBin, [
      "-y",
      "-f",
      "lavfi",
      "-i",
      "testsrc=duration=3:size=640x360:rate=24",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=440:duration=3",
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      "-c:a",
      "aac",
      "-shortest",
      mp4Path,
    ]);

    // Generate a 2-second MKV (not directly playable in WKWebView).
    await execFileAsync(ffmpegBin, [
      "-y",
      "-f",
      "lavfi",
      "-i",
      "testsrc=duration=2:size=640x360:rate=24",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=330:duration=2",
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      "-c:a",
      "aac",
      "-shortest",
      mkvPath,
    ]);

    // Generate a 2-second MP3 (native everywhere).
    await execFileAsync(ffmpegBin, [
      "-y",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=520:duration=2",
      "-c:a",
      "libmp3lame",
      "-b:a",
      "128k",
      mp3Path,
    ]);

    // Generate a 2-second OGG (requires AAC .m4a transcode on iOS).
    await execFileAsync(ffmpegBin, [
      "-y",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=660:duration=2",
      "-c:a",
      "libvorbis",
      "-q:a",
      "3",
      oggPath,
    ]);

    service = new VideoService({ cacheDir });
    // Force transcode path on sample.mp4 for preview test by setting directPlayMaxMb = 0? Wait schema min is 1,
    // so test MKV for guaranteed transcode + MP4 for direct play + original fMP4 remux!
  });

  after(async () => {
    await service.dispose();
    await rm(tempDir, { recursive: true, force: true });
  });

  it("probes MP4 and MKV accurately and produces <=16KB JPEG thumbnails", async () => {
    const mp4Card = await service.buildCardData({
      path: mp4Path,
      cwd: tempDir,
      source: "tool",
    });
    assert.equal(mp4Card.fileName, "sample.mp4");
    assert.equal(mp4Card.relativeWorkspacePath, "sample.mp4");
    assert.equal(mp4Card.width, 640);
    assert.equal(mp4Card.height, 360);
    assert.equal(mp4Card.videoCodec, "h264");
    assert.equal(mp4Card.audioCodec, "aac");
    assert.equal(mp4Card.canDirectPlayOriginal, true);
    assert.equal(mp4Card.exceedsMaxDuration, false);
    assert.ok(mp4Card.durationSec !== null && mp4Card.durationSec >= 2.5 && mp4Card.durationSec <= 3.5);
    assert.ok(mp4Card.thumbnailDataUrl?.startsWith("data:image/jpeg;base64,"));
    assert.ok((mp4Card.thumbnailDataUrl?.length ?? 0) <= MAX_THUMBNAIL_DATA_URL_BYTES);

    const mkvCard = await service.buildCardData({
      path: mkvPath,
      cwd: tempDir,
      source: "auto",
    });
    assert.equal(mkvCard.canDirectPlayOriginal, false);
    assert.ok(mkvCard.thumbnailDataUrl?.startsWith("data:image/jpeg;base64,"));
  });

  it("transcodes MKV to fMP4 preview, hits cache on 2nd call, and reads exact bytes via chunks", async () => {
    const events1: VideoPrepareEvent[] = [];
    await service.prepareStream(
      { path: mkvPath, cwd: tempDir, quality: "preview", preferFmp4: true },
      async (ev) => {
        events1.push(ev);
      },
    );
    const ready1 = events1.find((e) => e.type === "ready");
    assert.ok(ready1 && ready1.type === "ready", `Expected ready event, got: ${JSON.stringify(events1)}`);
    assert.equal(ready1.isFragmented, true);
    assert.equal(ready1.usedOriginal, false);
    assert.equal(ready1.mimeType, "video/mp4");
    assert.ok(ready1.mimeCodec.includes("avc1.42E01F"));
    assert.ok(events1.some((e) => e.type === "progress" && e.stage === "transcoding"));

    // Read full stream via 64KB chunks and verify size matches totalBytes.
    const parts: Uint8Array[] = [];
    let offset = 0;
    while (offset < ready1.totalBytes) {
      const chunk = await service.readChunk(ready1.sessionId, offset, 64 * 1024);
      assert.ok(chunk.byteLength > 0);
      parts.push(chunk);
      offset += chunk.byteLength;
    }
    assert.equal(offset, ready1.totalBytes);
    const combined = Buffer.concat(parts);
    assert.ok(combined.includes(Buffer.from("ftyp")));
    assert.ok(combined.includes(Buffer.from("moof")));

    // Second call should hit disk cache without transcoding progress events.
    const events2: VideoPrepareEvent[] = [];
    await service.prepareStream(
      { path: mkvPath, cwd: tempDir, quality: "preview", preferFmp4: true },
      async (ev) => {
        events2.push(ev);
      },
    );
    const ready2 = events2.find((e) => e.type === "ready");
    assert.ok(ready2 && ready2.type === "ready");
    assert.equal(ready2.totalBytes, ready1.totalBytes);
    assert.equal(events2.some((e) => e.type === "progress" && e.stage === "transcoding"), false);
  });

  it("direct-plays small H.264 MP4 without transcoding", async () => {
    const events: VideoPrepareEvent[] = [];
    await service.prepareStream(
      { path: mp4Path, cwd: tempDir, quality: "preview", preferFmp4: true },
      async (ev) => {
        events.push(ev);
      },
    );
    const ready = events.find((e) => e.type === "ready");
    assert.ok(ready && ready.type === "ready");
    assert.equal(ready.usedOriginal, true);
    assert.equal(ready.isFragmented, false);

    const diskBytes = await readFile(mp4Path);
    assert.equal(ready.totalBytes, diskBytes.byteLength);
    const firstChunk = await service.readChunk(ready.sessionId, 0, diskBytes.byteLength);
    assert.deepEqual(Buffer.from(firstChunk), diskBytes);
  });

  it("prunes oldest cache files by LRU limit", async () => {
    const lruDir = path.join(tempDir, "lru");
    const { mkdir } = await import("node:fs/promises");
    await mkdir(path.join(lruDir, "streams"), { recursive: true });
    const oldFile = path.join(lruDir, "streams", "old.mp4");
    const newFile = path.join(lruDir, "streams", "new.mp4");
    await writeFile(oldFile, Buffer.alloc(1024));
    await writeFile(newFile, Buffer.alloc(1024));
    const oldDate = new Date(Date.now() - 60_000);
    await utimes(oldFile, oldDate, oldDate);

    const result = await pruneCacheLru(lruDir, 1500);
    assert.equal(result.removedFiles, 1);
    assert.equal(result.freedBytes, 1024);
  });

  it("serves Range 206, ?download=1 Content-Disposition, and 404 invalid tokens", async () => {
    const server = new ExternalStreamServer();
    try {
      const issued = await server.issueUrl({
        filePath: mp4Path,
        fileName: "sample.mp4",
        mimeType: "video/mp4",
        platform: "web",
        action: "download",
        configuredHost: "",
        configuredPort: 0,
      });

      const rangeRes = await fetch(issued.url, {
        headers: { Range: "bytes=0-99" },
      });
      assert.equal(rangeRes.status, 206);
      assert.equal(rangeRes.headers.get("accept-ranges"), "bytes");
      assert.ok(rangeRes.headers.get("content-range")?.startsWith("bytes 0-99/"));
      assert.ok(rangeRes.headers.get("content-disposition")?.includes("attachment;"));
      const body = new Uint8Array(await rangeRes.arrayBuffer());
      assert.equal(body.byteLength, 100);

      const badUrl = issued.url.replace(/\/stream\/[a-f0-9]+\//, "/stream/deadbeef/");
      const badRes = await fetch(badUrl);
      assert.equal(badRes.status, 404);

      assert.equal(detectReachableHost("100.64.0.1", "ios"), "100.64.0.1");
      assert.equal(detectReachableHost("100.64.0.1", "web"), "127.0.0.1");
      assert.match(detectReachableHost("", "ios"), /^\d{1,3}(?:\.\d{1,3}){3}$/);
    } finally {
      await server.dispose();
    }
  });

  it("issues desktop direct stream URLs with CORS/CORP headers for MP4 and MP3", async () => {
    const mp4Direct = await service.issueDirectStreamUrl({ path: mp4Path, cwd: tempDir });
    assert.ok(mp4Direct.url.startsWith("http://127.0.0.1:"));
    assert.equal(mp4Direct.mimeType, "video/mp4");
    assert.equal(mp4Direct.desktopDirectPlay, true);

    const mp4Res = await fetch(mp4Direct.url, { headers: { Range: "bytes=0-63" } });
    assert.equal(mp4Res.status, 206);
    assert.equal(mp4Res.headers.get("access-control-allow-origin"), "*");
    assert.equal(mp4Res.headers.get("cross-origin-resource-policy"), "cross-origin");
    assert.equal((await mp4Res.arrayBuffer()).byteLength, 64);

    const mp3Direct = await service.issueDirectStreamUrl({ path: mp3Path, cwd: tempDir });
    assert.ok(mp3Direct.url.startsWith("http://127.0.0.1:"));
    assert.equal(mp3Direct.mimeType, "audio/mpeg");

    const mp3Res = await fetch(mp3Direct.url, { headers: { Range: "bytes=0-31" } });
    assert.equal(mp3Res.status, 206);
    assert.equal(mp3Res.headers.get("content-type"), "audio/mpeg");
    assert.equal(mp3Res.headers.get("access-control-allow-origin"), "*");
    assert.equal(mp3Res.headers.get("cross-origin-resource-policy"), "cross-origin");
    assert.equal((await mp3Res.arrayBuffer()).byteLength, 32);

    const mp3Ext = await service.externalAccess({
      path: mp3Path,
      cwd: tempDir,
      platform: "ios",
      action: "download",
    });
    assert.equal(mp3Ext.mode, "url");
    if (mp3Ext.mode === "url") {
      assert.ok(mp3Ext.url.includes("?download=1"));
    }
  });

  it("probes MP3/OGG audio and transcodes OGG to cached AAC M4A on iOS", async () => {
    assert.equal(formatDurationPrecise(6.6), "00:06.6");
    assert.equal(formatDurationPrecise(12.7), "00:12.7");
    assert.equal(formatDurationPrecise(3661.2), "1:01:01.2");

    const mp3Info = await service.probeAudio({ path: mp3Path, cwd: tempDir });
    assert.equal(mp3Info.fileName, "sample.mp3");
    assert.equal(mp3Info.mimeType, "audio/mpeg");
    assert.equal(mp3Info.audioCodec, "mp3");
    assert.equal(mp3Info.canDirectPlayMobile, true);
    assert.ok(mp3Info.durationSec !== null && mp3Info.durationSec >= 1.5 && mp3Info.durationSec <= 2.5);
    assert.ok(mp3Info.sampleRate !== null && mp3Info.sampleRate > 0);
    assert.ok(mp3Info.bitrateKbps !== null && mp3Info.bitrateKbps > 0);

    const mp3Session = await service.prepareAudio({
      path: mp3Path,
      cwd: tempDir,
      platform: "ios",
    });
    assert.equal(mp3Session.transcoded, false);
    assert.equal(mp3Session.mimeType, "audio/mpeg");
    const mp3Disk = await readFile(mp3Path);
    assert.equal(mp3Session.totalBytes, mp3Disk.byteLength);
    const mp3Read = await service.readChunk(mp3Session.sessionId, 0, mp3Disk.byteLength);
    assert.deepEqual(Buffer.from(mp3Read), mp3Disk);

    const oggInfo = await service.probeAudio({ path: oggPath, cwd: tempDir });
    assert.equal(oggInfo.canDirectPlayMobile, false);

    const oggSession1 = await service.prepareAudio({
      path: oggPath,
      cwd: tempDir,
      platform: "ios",
    });
    assert.equal(oggSession1.transcoded, true);
    assert.equal(oggSession1.mimeType, "audio/mp4");
    const oggBytes = await service.readChunk(oggSession1.sessionId, 0, oggSession1.totalBytes);
    assert.equal(oggBytes.byteLength, oggSession1.totalBytes);
    assert.ok(Buffer.from(oggBytes).includes(Buffer.from("ftyp")));

    // Second call hits disk cache.
    const oggSession2 = await service.prepareAudio({
      path: oggPath,
      cwd: tempDir,
      platform: "ios",
    });
    assert.equal(oggSession2.transcoded, true);
    assert.equal(oggSession2.totalBytes, oggSession1.totalBytes);
  });

  it("serves mobile /watch/ landing page with Android intent:// launcher and iOS fallback", async () => {
    // 1. Verify VideoService.externalAccess routes mobile "open" through /watch/
    const mobileOpen = await service.externalAccess({
      path: mp4Path,
      cwd: tempDir,
      platform: "android",
      action: "open",
    });
    assert.equal(mobileOpen.mode, "url");
    if (mobileOpen.mode === "url") {
      assert.ok(mobileOpen.url.includes("/watch/"));
    }

    // 2. Test /watch/ HTML rendering directly on localhost
    const server = new ExternalStreamServer();
    try {
      const mp4Watch = await server.issueUrl({
        filePath: mp4Path,
        fileName: "sample.mp4",
        mimeType: "video/mp4",
        platform: "android",
        action: "open",
        configuredHost: "127.0.0.1",
        configuredPort: 0,
        useWatchPage: true,
      });
      assert.ok(mp4Watch.url.includes("/watch/"));

      const androidRes = await fetch(mp4Watch.url, {
        headers: { "User-Agent": "Mozilla/5.0 (Linux; Android 14; Pixel 8) Chrome/120.0.0.0 Mobile" },
      });
      assert.equal(androidRes.status, 200);
      assert.ok(androidRes.headers.get("content-type")?.includes("text/html"));
      const androidHtml = await androidRes.text();
      assert.ok(
        androidHtml.includes("intent://127.0.0.1:") &&
          androidHtml.includes("#Intent;scheme=http;action=android.intent.action.VIEW;type=video/mp4;") &&
          androidHtml.includes("S.browser_fallback_url=") &&
          androidHtml.includes(";end"),
      );
      assert.ok(androidHtml.includes("/stream/"));
      assert.ok(androidHtml.includes("?download=1"));
      assert.ok(androidHtml.includes("<video "));

      const fallbackEnRes = await fetch(`${mp4Watch.url}?fallback=1`, {
        headers: { "User-Agent": "Mozilla/5.0 (Linux; Android 14)" },
      });
      const fallbackEnHtml = await fallbackEnRes.text();
      assert.ok(fallbackEnHtml.includes("No compatible native player detected"));

      const fallbackZhRes = await fetch(`${mp4Watch.url}?fallback=1`, {
        headers: {
          "User-Agent": "Mozilla/5.0 (Linux; Android 14)",
          "Accept-Language": "zh-CN,zh;q=0.9",
        },
      });
      const fallbackZhHtml = await fallbackZhRes.text();
      assert.ok(fallbackZhHtml.includes("未检测到可用的本机播放器"));

      const iosRes = await fetch(mp4Watch.url, {
        headers: { "User-Agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) Safari/604.1" },
      });
      assert.equal(iosRes.status, 200);
      assert.ok(iosRes.headers.get("content-type")?.includes("text/html"));
      const iosHtml = await iosRes.text();
      assert.equal(iosHtml.includes("intent://"), false);
      assert.ok(iosHtml.includes("<video "));
      assert.ok(iosHtml.includes("?download=1"));

      const badWatchUrl = mp4Watch.url.replace(/\/watch\/[a-f0-9]+\//, "/watch/deadbeef/");
      const badRes = await fetch(badWatchUrl);
      assert.equal(badRes.status, 404);

      const mp3Watch = await server.issueUrl({
        filePath: mp3Path,
        fileName: "sample.mp3",
        mimeType: "audio/mpeg",
        platform: "android",
        action: "open",
        configuredHost: "127.0.0.1",
        configuredPort: 0,
        useWatchPage: true,
      });
      const mp3AndroidRes = await fetch(mp3Watch.url, {
        headers: { "User-Agent": "Mozilla/5.0 (Linux; Android 14)" },
      });
      const mp3Html = await mp3AndroidRes.text();
      assert.ok(mp3Html.includes("<audio "));
      assert.ok(mp3Html.includes("type=audio/mpeg;"));
    } finally {
      await server.dispose();
    }
  });

  it("enforces /ping reachability, localhost Host guard, CSP/nosniff headers, empty-file handling, and closeAllConnections", async () => {
    const emptyPath = path.join(tempDir, "empty.mp4");
    await writeFile(emptyPath, Buffer.alloc(0));

    const requestWithHost = (targetUrl: string, hostHeader: string, range?: string) =>
      new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }>((resolve, reject) => {
        const parsed = new URL(targetUrl);
        const req = http.request(
          {
            hostname: "127.0.0.1",
            port: Number(parsed.port),
            path: parsed.pathname + parsed.search,
            method: "GET",
            headers: {
              Host: hostHeader,
              ...(range ? { Range: range } : {}),
            },
          },
          (res) => {
            const chunks: Buffer[] = [];
            res.on("data", (chunk: Buffer) => chunks.push(chunk));
            res.on("end", () =>
              resolve({
                status: res.statusCode ?? 0,
                headers: res.headers,
                body: Buffer.concat(chunks),
              }),
            );
          },
        );
        req.on("error", reject);
        req.end();
      });

    // 1. Direct URL via VideoService returns pingUrl and enforces localhost Host guard
    const direct = await service.issueDirectStreamUrl({ path: mp4Path, cwd: tempDir });
    assert.ok(direct.pingUrl.includes("/ping/"));
    const pingRes = await fetch(direct.pingUrl);
    assert.equal(pingRes.status, 204);
    assert.equal(pingRes.headers.get("access-control-allow-origin"), "*");
    assert.equal(pingRes.headers.get("x-content-type-options"), "nosniff");
    assert.equal(pingRes.headers.get("referrer-policy"), "no-referrer");

    const badPing = await fetch(direct.pingUrl.replace(/\/ping\/[a-f0-9]+$/, "/ping/deadbeef"));
    assert.equal(badPing.status, 404);

    // Spoofed Host header rejected with 403 on localhost-only /stream/ and /ping/
    const spoofStream = await requestWithHost(direct.url, "evil.test:1234");
    assert.equal(spoofStream.status, 403);
    const spoofPing = await requestWithHost(direct.pingUrl, "evil.test:1234");
    assert.equal(spoofPing.status, 403);

    // Valid /stream/ returns nosniff and no-referrer
    const validStream = await fetch(direct.url, { headers: { Range: "bytes=0-15" } });
    assert.equal(validStream.status, 206);
    assert.equal(validStream.headers.get("x-content-type-options"), "nosniff");
    assert.equal(validStream.headers.get("referrer-policy"), "no-referrer");

    // 2. /watch/ CSP + spoofed Host on localhost-only server + empty file + closeAllConnections
    const server = new ExternalStreamServer();
    try {
      const watchLocal = await server.issueUrl({
        filePath: mp4Path,
        fileName: "sample.mp4",
        mimeType: "video/mp4",
        platform: "web",
        action: "open",
        configuredHost: "127.0.0.1",
        configuredPort: 0,
        useWatchPage: true,
        localhostOnly: true,
      });
      const spoofWatch = await requestWithHost(watchLocal.url, "evil.test:1234");
      assert.equal(spoofWatch.status, 403);

      const watchRes = await fetch(watchLocal.url);
      assert.equal(watchRes.status, 200);
      const csp = watchRes.headers.get("content-security-policy") ?? "";
      assert.ok(csp.includes("default-src 'none'"));
      assert.ok(csp.includes("media-src 'self'"));
      assert.equal(watchRes.headers.get("x-content-type-options"), "nosniff");
      assert.equal(watchRes.headers.get("referrer-policy"), "no-referrer");

      // Empty 0-byte file
      const emptyStream = await server.issueUrl({
        filePath: emptyPath,
        fileName: "empty.mp4",
        mimeType: "video/mp4",
        platform: "web",
        action: "open",
        configuredHost: "127.0.0.1",
        configuredPort: 0,
        localhostOnly: true,
      });
      const emptyOk = await fetch(emptyStream.url);
      assert.equal(emptyOk.status, 200);
      assert.equal(emptyOk.headers.get("content-length"), "0");
      assert.equal((await emptyOk.arrayBuffer()).byteLength, 0);

      const emptyRange = await fetch(emptyStream.url, { headers: { Range: "bytes=0-0" } });
      assert.equal(emptyRange.status, 416);
      assert.equal(emptyRange.headers.get("content-range"), "bytes */0");

      // stopServer resolves promptly even with an open keep-alive agent
      const agent = new http.Agent({ keepAlive: true });
      await new Promise<void>((resolve, reject) => {
        const req = http.get(emptyStream.pingUrl, { agent }, (res) => {
          res.resume();
          res.on("end", resolve);
        });
        req.on("error", reject);
      });
      const stopStart = Date.now();
      await server.stopServer();
      agent.destroy();
      assert.ok(Date.now() - stopStart < 2000, "stopServer should close keep-alive sockets promptly");
    } finally {
      await server.dispose();
    }
  });

  it("honors PASEO_HOME in getDefaultCacheDir", () => {
    const prev = process.env.PASEO_HOME;
    try {
      process.env.PASEO_HOME = path.join(tempDir, "custom-paseo");
      assert.equal(
        getDefaultCacheDir(),
        path.join(tempDir, "custom-paseo", "cache", "video-preview"),
      );
    } finally {
      if (prev === undefined) delete process.env.PASEO_HOME;
      else process.env.PASEO_HOME = prev;
    }
  });
});
