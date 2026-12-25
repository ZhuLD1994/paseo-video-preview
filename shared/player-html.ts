export interface VideoPlayerHtmlOptions {
  accentColor: string;
  bgColor: string;
  textColor: string;
  locale?: string;
}

function safeCssColor(value: string, fallback: string): string {
  const trimmed = value.trim();
  if (/^[#a-zA-Z0-9(),.%\s-]+$/.test(trimmed) && trimmed.length <= 64) {
    return trimmed;
  }
  return fallback;
}

/**
 * Generates the self-contained ES5-compatible HTML document rendered inside Paseo's
 * sandboxed HtmlFrame. Supports three playback tiers:
 *   1. ManagedMediaSource (iOS 17.1+ Safari/WKWebView — requires disableRemotePlayback=true)
 *   2. MediaSource (Android WebView, Chromium, Electron, Desktop browsers)
 *   3. Blob URL fallback (older WebViews without MSE)
 *
 * Uses pull-based backpressure (`want-chunk` -> `chunk`) so chunks stay <= 512 KB and never
 * overflow HtmlFrame's 4 MB postMessage cap or 50-message outbox queue.
 */
export function buildVideoPlayerHtml(options: VideoPlayerHtmlOptions): string {
  const accent = safeCssColor(options.accentColor, "#3b82f6");
  const bg = safeCssColor(options.bgColor, "#000000");
  const fg = safeCssColor(options.textColor, "#ffffff");
  const isZh = Boolean(options.locale && options.locale.toLowerCase().startsWith("zh"));
  const unmuteText = isZh ? "\uD83D\uDD07 \u70B9\u6B64\u5F00\u542F\u58F0\u97F3" : "\uD83D\uDD07 Tap to unmute";
  const tapPlayText = isZh ? "\u25B6 \u70B9\u51FB\u64AD\u653E" : "\u25B6 Tap to play";
  const bufferingText = isZh ? "\u7F13\u51B2\u4E2D" : "Buffering";
  const bufferingDotsText = isZh ? "\u7F13\u51B2\u4E2D..." : "Buffering...";

  return `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<style>
  html, body {
    margin: 0;
    padding: 0;
    width: 100%;
    height: 100vh;
    overflow: hidden;
    background: ${bg};
    color: ${fg};
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    user-select: none;
    -webkit-user-select: none;
  }
  #stage {
    position: relative;
    width: 100%;
    height: 100%;
    display: flex;
    align-items: center;
    justify-content: center;
    background: #000;
  }
  #v {
    width: 100%;
    height: 100%;
    display: block;
    object-fit: contain;
    background: #000;
  }
  #status {
    position: absolute;
    top: 10px;
    left: 10px;
    padding: 4px 10px;
    border-radius: 999px;
    background: rgba(0, 0, 0, 0.65);
    color: #fff;
    font-size: 12px;
    line-height: 16px;
    pointer-events: none;
    display: none;
    z-index: 4;
  }
  #unmute {
    position: absolute;
    top: 10px;
    right: 10px;
    padding: 6px 12px;
    border-radius: 999px;
    border: 0;
    background: ${accent};
    color: #fff;
    font-size: 12px;
    font-weight: 600;
    line-height: 16px;
    cursor: pointer;
    box-shadow: 0 2px 8px rgba(0, 0, 0, 0.45);
    display: none;
    z-index: 5;
  }
  #tapPlay {
    position: absolute;
    left: 50%;
    top: 50%;
    transform: translate(-50%, -50%);
    padding: 10px 20px;
    border-radius: 999px;
    border: 1px solid rgba(255, 255, 255, 0.35);
    background: rgba(0, 0, 0, 0.72);
    color: #fff;
    font-size: 14px;
    font-weight: 600;
    cursor: pointer;
    display: none;
    z-index: 6;
  }
</style>
</head>
<body>
<div id="stage">
  <video id="v" controls playsinline webkit-playsinline muted preload="auto"></video>
  <div id="status"></div>
  <button id="unmute" type="button">${unmuteText}</button>
  <button id="tapPlay" type="button">${tapPlayText}</button>
</div>
<script>
(function () {
  var video = document.getElementById("v");
  var statusEl = document.getElementById("status");
  var unmuteBtn = document.getElementById("unmute");
  var tapPlayBtn = document.getElementById("tapPlay");

  var state = {
    mode: "idle",
    runId: 0,
    totalBytes: 0,
    loadedBytes: 0,
    mimeType: "video/mp4",
    mimeCodec: "",
    ms: null,
    sb: null,
    objectUrl: null,
    blobParts: [],
    pendingChunk: null,
    pendingDone: false,
    pendingNextOffset: 0,
    allChunksSent: false,
    autoPlayAttempted: false,
    hasAppendedFirst: false,
    hasStartedPlayback: false,
    pendingSeekSec: 0,
    waitingQuota: false,
    lastTimeReport: 0
  };

  function post(msg) {
    try {
      window.parent.postMessage(msg, "*");
    } catch (e) {}
  }

  function setStatus(text) {
    if (!text) {
      statusEl.style.display = "none";
      statusEl.textContent = "";
      return;
    }
    statusEl.textContent = text;
    statusEl.style.display = "block";
  }

  function syncUnmuteButton() {
    if (video.muted && (state.hasStartedPlayback || !video.paused || video.readyState >= 2)) {
      unmuteBtn.style.display = "block";
    } else {
      unmuteBtn.style.display = "none";
    }
  }

  function showTapPlay() {
    tapPlayBtn.style.display = "block";
  }

  function hideTapPlay() {
    tapPlayBtn.style.display = "none";
  }

  function decodeBase64(b64) {
    var bin = atob(b64);
    var len = bin.length;
    var out = new Uint8Array(len);
    for (var i = 0; i < len; i += 1) {
      out[i] = bin.charCodeAt(i);
    }
    return out;
  }

  function revokeUrl() {
    if (state.objectUrl) {
      try { URL.revokeObjectURL(state.objectUrl); } catch (e) {}
      state.objectUrl = null;
    }
  }

  function disposeCurrent() {
    state.runId += 1;
    state.mode = "idle";
    state.pendingChunk = null;
    state.pendingDone = false;
    state.blobParts = [];
    state.sb = null;
    state.ms = null;
    state.waitingQuota = false;
    state.allChunksSent = false;
    state.autoPlayAttempted = false;
    state.hasAppendedFirst = false;
    state.hasStartedPlayback = false;
    state.pendingSeekSec = 0;
    hideTapPlay();
    unmuteBtn.style.display = "none";
    setStatus("");
    try { video.pause(); } catch (e) {}
    try {
      video.removeAttribute("src");
      video.load();
    } catch (e) {}
    revokeUrl();
  }

  function tryMutedAutoplay() {
    if (state.autoPlayAttempted) return;
    state.autoPlayAttempted = true;
    video.muted = true;
    try {
      var result = video.play();
      if (result && typeof result.then === "function") {
        result.then(function () {
          state.hasStartedPlayback = true;
          hideTapPlay();
          syncUnmuteButton();
        }, function () {
          showTapPlay();
          syncUnmuteButton();
        });
      }
    } catch (e) {
      showTapPlay();
      syncUnmuteButton();
    }
  }

  function applyPendingSeek() {
    if (state.pendingSeekSec > 0) {
      var target = state.pendingSeekSec;
      state.pendingSeekSec = 0;
      try {
        if (!isFinite(video.duration) || target < video.duration - 0.5) {
          video.currentTime = target;
        }
      } catch (e) {}
    }
  }

  function updateBufferStatus() {
    if (state.allChunksSent) {
      setStatus("");
      return;
    }
    if (state.totalBytes > 0) {
      var pct = Math.min(99, Math.round((state.loadedBytes / state.totalBytes) * 100));
      setStatus(${JSON.stringify(bufferingText + " ")} + pct + "%");
    } else {
      setStatus(${JSON.stringify(bufferingDotsText)});
    }
  }

  function triggerMseFallback(reason) {
    if (state.mode === "idle" || state.mode === "blob") return;
    disposeCurrent();
    post({ type: "mse-fallback", reason: String(reason || "MSE unsupported") });
  }

  function finishMseIfDone() {
    if (state.allChunksSent && state.ms && state.ms.readyState === "open") {
      try { state.ms.endOfStream(); } catch (e) {}
      setStatus("");
    }
  }

  function appendNextChunkToSourceBuffer() {
    var sb = state.sb;
    if (!sb || sb.updating || !state.pendingChunk) return;
    var chunk = state.pendingChunk;
    try {
      sb.appendBuffer(chunk);
      state.pendingChunk = null;
      state.waitingQuota = false;
    } catch (err) {
      if (err && err.name === "QuotaExceededError") {
        var pruneEnd = Math.max(0, (video.currentTime || 0) - 15);
        if (pruneEnd > 1 && sb.buffered && sb.buffered.length > 0 && sb.buffered.start(0) < pruneEnd) {
          try {
            state.waitingQuota = true;
            sb.remove(0, pruneEnd);
            return;
          } catch (removeErr) {}
        }
        state.waitingQuota = true;
        return;
      }
      if (!state.hasAppendedFirst) {
        triggerMseFallback(err && err.message ? err.message : "appendBuffer failed");
      } else {
        post({ type: "player-error", message: "MSE append failed: " + (err && err.message ? err.message : String(err)) });
      }
    }
  }

  function startInit(msg) {
    disposeCurrent();
    var runId = state.runId;
    state.totalBytes = Number(msg.totalBytes) || 0;
    state.loadedBytes = 0;
    state.mimeType = msg.mimeType || "video/mp4";
    state.mimeCodec = msg.mimeCodec || state.mimeType;
    state.pendingSeekSec = Number(msg.startTimeSec) > 0 ? Number(msg.startTimeSec) : 0;
    var isFragmented = Boolean(msg.isFragmented);

    var hasManaged = typeof window.ManagedMediaSource === "function";
    var hasStandard = typeof window.MediaSource === "function";
    var useManaged = false;
    var useStandard = false;

    if (isFragmented && hasManaged) {
      try {
        useManaged = window.ManagedMediaSource.isTypeSupported(state.mimeCodec);
      } catch (e) { useManaged = false; }
    }
    if (!useManaged && isFragmented && hasStandard) {
      try {
        useStandard = window.MediaSource.isTypeSupported(state.mimeCodec);
      } catch (e) { useStandard = false; }
    }

    if (useManaged || useStandard) {
      state.mode = useManaged ? "managed-mse" : "mse";
      var MsCtor = useManaged ? window.ManagedMediaSource : window.MediaSource;
      if (useManaged) {
        // Required on iOS Safari / WKWebView for ManagedMediaSource playback.
        try { video.disableRemotePlayback = true; } catch (e) {}
      }
      var ms;
      try {
        ms = new MsCtor();
      } catch (e) {
        triggerMseFallback(e && e.message ? e.message : "MediaSource constructor failed");
        return;
      }
      state.ms = ms;
      var url = URL.createObjectURL(ms);
      state.objectUrl = url;
      var opened = false;
      ms.addEventListener("sourceopen", function () {
        if (state.runId !== runId || opened) return;
        opened = true;
        var sb;
        try {
          sb = ms.addSourceBuffer(state.mimeCodec);
        } catch (err) {
          triggerMseFallback(err && err.message ? err.message : "addSourceBuffer failed");
          return;
        }
        try { sb.mode = "segments"; } catch (e) {}
        state.sb = sb;
        sb.addEventListener("error", function () {
          if (state.runId !== runId) return;
          if (!state.hasAppendedFirst) {
            triggerMseFallback("SourceBuffer error");
          }
        });
        sb.addEventListener("updateend", function () {
          if (state.runId !== runId) return;
          if (state.pendingChunk) {
            appendNextChunkToSourceBuffer();
            return;
          }
          if (!state.hasAppendedFirst) {
            state.hasAppendedFirst = true;
            tryMutedAutoplay();
          }
          if (state.pendingDone) {
            state.allChunksSent = true;
            finishMseIfDone();
          } else if (state.pendingNextOffset > 0 && state.pendingNextOffset < state.totalBytes) {
            var next = state.pendingNextOffset;
            state.pendingNextOffset = 0;
            post({ type: "want-chunk", offset: next });
          } else if (state.pendingNextOffset >= state.totalBytes) {
            state.allChunksSent = true;
            finishMseIfDone();
          }
        });
        updateBufferStatus();
        post({ type: "want-chunk", offset: 0 });
      });
      video.src = url;
      return;
    }

    // Tier 3: Blob fallback
    state.mode = "blob";
    state.blobParts = [];
    updateBufferStatus();
    post({ type: "want-chunk", offset: 0 });
  }

  function handleChunk(msg) {
    if (state.mode === "idle") return;
    var bytes;
    try {
      bytes = decodeBase64(msg.b64 || "");
    } catch (e) {
      post({ type: "player-error", message: "Failed to decode video chunk" });
      return;
    }
    var offset = Number(msg.offset) || 0;
    var nextOffset = offset + bytes.byteLength;
    var done = Boolean(msg.done) || (state.totalBytes > 0 && nextOffset >= state.totalBytes);
    state.loadedBytes = Math.max(state.loadedBytes, nextOffset);
    updateBufferStatus();

    if (state.mode === "managed-mse" || state.mode === "mse") {
      state.pendingChunk = bytes;
      state.pendingDone = done;
      state.pendingNextOffset = done ? 0 : nextOffset;
      appendNextChunkToSourceBuffer();
      return;
    }

    // Blob mode
    state.blobParts.push(bytes);
    if (!done) {
      post({ type: "want-chunk", offset: nextOffset });
      return;
    }
    state.allChunksSent = true;
    var blob = new Blob(state.blobParts, { type: state.mimeType });
    state.blobParts = [];
    revokeUrl();
    state.objectUrl = URL.createObjectURL(blob);
    setStatus("");
    video.src = state.objectUrl;
    tryMutedAutoplay();
  }

  unmuteBtn.addEventListener("click", function () {
    video.muted = false;
    video.volume = 1;
    unmuteBtn.style.display = "none";
    if (video.paused) {
      try {
        var res = video.play();
        if (res && typeof res.then === "function") {
          res.then(hideTapPlay, showTapPlay);
        }
      } catch (e) {}
    }
  });

  tapPlayBtn.addEventListener("click", function () {
    hideTapPlay();
    try {
      var res = video.play();
      if (res && typeof res.then === "function") {
        res.then(function () {
          state.hasStartedPlayback = true;
          hideTapPlay();
          syncUnmuteButton();
        }, function () {
          showTapPlay();
        });
      }
    } catch (e) {
      showTapPlay();
    }
  });

  video.addEventListener("loadedmetadata", function () {
    applyPendingSeek();
    syncUnmuteButton();
  });

  video.addEventListener("play", function () {
    state.hasStartedPlayback = true;
    hideTapPlay();
    syncUnmuteButton();
  });

  video.addEventListener("playing", function () {
    state.hasStartedPlayback = true;
    hideTapPlay();
    syncUnmuteButton();
  });

  video.addEventListener("volumechange", syncUnmuteButton);

  video.addEventListener("timeupdate", function () {
    if (state.waitingQuota && state.pendingChunk && state.sb && !state.sb.updating) {
      var pruneEnd = Math.max(0, (video.currentTime || 0) - 15);
      if (pruneEnd > 1 && state.sb.buffered && state.sb.buffered.length > 0 && state.sb.buffered.start(0) < pruneEnd) {
        try {
          state.sb.remove(0, pruneEnd);
        } catch (e) {}
      } else {
        appendNextChunkToSourceBuffer();
      }
    }
    var now = Date.now();
    if (now - state.lastTimeReport >= 1000) {
      state.lastTimeReport = now;
      post({ type: "timeupdate", currentTime: Number(video.currentTime) || 0 });
    }
  });

  video.addEventListener("error", function () {
    var code = video.error ? video.error.code : 0;
    if ((state.mode === "managed-mse" || state.mode === "mse") && !state.hasStartedPlayback) {
      triggerMseFallback("Video element error code " + code);
      return;
    }
    post({ type: "player-error", message: "Video playback error (code " + code + ")" });
  });

  window.addEventListener("message", function (event) {
    var msg = event && event.data;
    if (!msg || typeof msg !== "object") return;
    if (msg.type === "init") {
      startInit(msg);
    } else if (msg.type === "chunk") {
      handleChunk(msg);
    } else if (msg.type === "dispose") {
      disposeCurrent();
    }
  });

  function announceReady() {
    post({
      type: "player-ready",
      caps: {
        managedMediaSource: typeof window.ManagedMediaSource === "function",
        mediaSource: typeof window.MediaSource === "function"
      }
    });
  }

  announceReady();
})();
</script>
</body>
</html>`;
}
