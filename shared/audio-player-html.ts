export interface AudioPlayerHtmlOptions {
  accentColor: string;
  surfaceColor: string;
  borderColor: string;
  textColor: string;
  mutedColor: string;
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
 * sandboxed HtmlFrame for mobile / fallback audio playback over binary RPC chunks.
 */
export function buildAudioPlayerHtml(options: AudioPlayerHtmlOptions): string {
  const accent = safeCssColor(options.accentColor, "#3b82f6");
  const surface = safeCssColor(options.surfaceColor, "#18181b");
  const border = safeCssColor(options.borderColor, "#3f3f46");
  const text = safeCssColor(options.textColor, "#f4f4f5");
  const muted = safeCssColor(options.mutedColor, "#a1a1aa");
  const isZh = Boolean(options.locale && options.locale.toLowerCase().startsWith("zh"));
  const txtPreparing = isZh ? "\u51C6\u5907\u4E2D..." : "Preparing...";
  const txtLoop = isZh ? "\u5FAA\u73AF" : "Loop";
  const txtLoading = isZh ? "\u52A0\u8F7D\u4E2D" : "Loading";
  const txtReady = isZh ? "\u5DF2\u5C31\u7EEA" : "Ready";
  const txtPlaying = isZh ? "\u64AD\u653E\u4E2D" : "Playing";
  const txtTapPlay = isZh ? "\u70B9\u51FB\u64AD\u653E" : "Tap to play";
  const txtPaused = isZh ? "\u5DF2\u6682\u505C" : "Paused";
  const txtEnded = isZh ? "\u64AD\u653E\u5B8C\u6210" : "Ended";

  return `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<style>
  html, body {
    margin: 0;
    padding: 0;
    width: 100%;
    background: transparent;
    color: ${text};
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    user-select: none;
    -webkit-user-select: none;
  }
  #wrap {
    box-sizing: border-box;
    padding: 12px;
    border-radius: 10px;
    background: ${surface};
    border: 1px solid ${border};
    display: flex;
    flex-direction: column;
    gap: 10px;
  }
  #top {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }
  #time {
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    font-size: 14px;
    font-weight: 600;
    color: ${text};
  }
  #status {
    font-size: 12px;
    color: ${muted};
  }
  #a {
    width: 100%;
    display: block;
    height: 40px;
  }
  #controls {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
    align-items: center;
  }
  .btn {
    border: 1px solid ${border};
    background: transparent;
    color: ${text};
    border-radius: 7px;
    padding: 5px 9px;
    font-size: 12px;
    font-weight: 500;
    cursor: pointer;
  }
  .btn.active {
    background: ${accent};
    border-color: ${accent};
    color: #fff;
  }
  .sep {
    flex: 1;
  }
</style>
</head>
<body>
<div id="wrap">
  <div id="top">
    <div id="time">00:00.0 / --:--.-</div>
    <div id="status">${txtPreparing}</div>
  </div>
  <audio id="a" controls preload="auto"></audio>
  <div id="controls">
    <button class="btn" type="button" data-skip="-5">-5s</button>
    <button class="btn" type="button" data-skip="-2">-2s</button>
    <button class="btn" type="button" data-skip="2">+2s</button>
    <button class="btn" type="button" data-skip="5">+5s</button>
    <span class="sep"></span>
    <button class="btn" type="button" data-rate="0.75">0.75x</button>
    <button class="btn active" type="button" data-rate="1">1x</button>
    <button class="btn" type="button" data-rate="1.25">1.25x</button>
    <button class="btn" type="button" data-rate="1.5">1.5x</button>
    <button class="btn" type="button" data-rate="2">2x</button>
    <button class="btn" type="button" id="loopBtn">${txtLoop}</button>
  </div>
</div>
<script>
(function () {
  var audio = document.getElementById("a");
  var timeEl = document.getElementById("time");
  var statusEl = document.getElementById("status");
  var loopBtn = document.getElementById("loopBtn");
  var controlsEl = document.getElementById("controls");

  var state = {
    totalBytes: 0,
    loadedBytes: 0,
    mimeType: "audio/mpeg",
    blobParts: [],
    objectUrl: null,
    active: false,
    autoPlay: false
  };

  function post(msg) {
    try {
      window.parent.postMessage(msg, "*");
    } catch (e) {}
  }

  function pad(n) {
    return n < 10 ? "0" + n : String(n);
  }

  function fmt(sec) {
    if (sec === null || sec === undefined || !isFinite(sec) || sec < 0) return "--:--.-";
    var tenthsTotal = Math.floor(sec * 10 + 1e-6);
    var tenths = tenthsTotal % 10;
    var totalSec = Math.floor(tenthsTotal / 10);
    var h = Math.floor(totalSec / 3600);
    var m = Math.floor((totalSec % 3600) / 60);
    var s = totalSec % 60;
    if (h > 0) return h + ":" + pad(m) + ":" + pad(s) + "." + tenths;
    return pad(m) + ":" + pad(s) + "." + tenths;
  }

  function updateTime() {
    var dur = isFinite(audio.duration) ? audio.duration : null;
    timeEl.textContent = fmt(audio.currentTime || 0) + " / " + fmt(dur);
  }

  function setStatus(text) {
    statusEl.textContent = text || "";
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
    state.active = false;
    state.blobParts = [];
    try { audio.pause(); } catch (e) {}
    try {
      audio.removeAttribute("src");
      audio.load();
    } catch (e) {}
    revokeUrl();
  }

  function handleInit(msg) {
    disposeCurrent();
    state.active = true;
    state.totalBytes = Number(msg.totalBytes) || 0;
    state.loadedBytes = 0;
    state.mimeType = msg.mimeType || "audio/mpeg";
    state.autoPlay = Boolean(msg.autoPlay);
    state.blobParts = [];
    setStatus(${JSON.stringify(txtLoading + " 0%")});
    post({ type: "want-chunk", offset: 0 });
  }

  function handleChunk(msg) {
    if (!state.active) return;
    var bytes;
    try {
      bytes = decodeBase64(msg.b64 || "");
    } catch (e) {
      post({ type: "player-error", message: "Failed to decode audio chunk" });
      return;
    }
    var offset = Number(msg.offset) || 0;
    var nextOffset = offset + bytes.byteLength;
    var done = Boolean(msg.done) || (state.totalBytes > 0 && nextOffset >= state.totalBytes);
    state.loadedBytes = Math.max(state.loadedBytes, nextOffset);
    state.blobParts.push(bytes);

    if (!done) {
      if (state.totalBytes > 0) {
        var pct = Math.min(99, Math.round((state.loadedBytes / state.totalBytes) * 100));
        setStatus(${JSON.stringify(txtLoading + " ")} + pct + "%");
      }
      post({ type: "want-chunk", offset: nextOffset });
      return;
    }

    var blob = new Blob(state.blobParts, { type: state.mimeType });
    state.blobParts = [];
    revokeUrl();
    state.objectUrl = URL.createObjectURL(blob);
    audio.src = state.objectUrl;
    setStatus(${JSON.stringify(txtReady)});
    if (state.autoPlay) {
      try {
        var res = audio.play();
        if (res && typeof res.then === "function") {
          res.then(function () { setStatus(${JSON.stringify(txtPlaying)}); }, function () { setStatus(${JSON.stringify(txtTapPlay)}); });
        }
      } catch (e) {}
    }
  }

  controlsEl.addEventListener("click", function (event) {
    var target = event.target;
    if (!target || !target.getAttribute) return;
    var skip = target.getAttribute("data-skip");
    if (skip !== null) {
      var delta = Number(skip);
      if (isFinite(delta)) {
        var next = Math.max(0, (audio.currentTime || 0) + delta);
        if (isFinite(audio.duration) && audio.duration > 0) {
          next = Math.min(audio.duration, next);
        }
        try { audio.currentTime = next; } catch (e) {}
        updateTime();
      }
      return;
    }
    var rate = target.getAttribute("data-rate");
    if (rate !== null) {
      var r = Number(rate);
      if (isFinite(r) && r > 0) {
        audio.playbackRate = r;
        var buttons = controlsEl.querySelectorAll("[data-rate]");
        for (var i = 0; i < buttons.length; i += 1) {
          buttons[i].classList.remove("active");
        }
        target.classList.add("active");
      }
      return;
    }
    if (target.id === "loopBtn") {
      audio.loop = !audio.loop;
      if (audio.loop) loopBtn.classList.add("active");
      else loopBtn.classList.remove("active");
    }
  });

  audio.addEventListener("loadedmetadata", updateTime);
  audio.addEventListener("timeupdate", updateTime);
  audio.addEventListener("play", function () { setStatus(${JSON.stringify(txtPlaying)}); });
  audio.addEventListener("pause", function () {
    if (state.active) setStatus(${JSON.stringify(txtPaused)});
  });
  audio.addEventListener("ended", function () {
    if (state.active) setStatus(${JSON.stringify(txtEnded)});
  });
  audio.addEventListener("error", function () {
    var code = audio.error ? audio.error.code : 0;
    post({ type: "player-error", message: "Audio playback error (code " + code + ")" });
  });

  window.addEventListener("message", function (event) {
    var msg = event && event.data;
    if (!msg || typeof msg !== "object") return;
    if (msg.type === "init") handleInit(msg);
    else if (msg.type === "chunk") handleChunk(msg);
    else if (msg.type === "dispose") disposeCurrent();
  });

  post({ type: "player-ready" });
})();
</script>
</body>
</html>`;
}
