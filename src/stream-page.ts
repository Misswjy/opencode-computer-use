export const PREVIEW_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>opencode-computer-use 实时视频流</title>
<style>
  :root { color-scheme: dark; }
  body { margin: 0; background: #111; color: #eee; font: 14px/1.5 -apple-system, BlinkMacSystemFont, sans-serif; }
  main { max-width: 1120px; margin: 0 auto; padding: 16px; }
  #status { padding: 6px 0 4px; color: #9bd; }
  #metrics { padding: 0 0 10px; color: #aaa; font-variant-numeric: tabular-nums; }
  .controls { display: flex; gap: 8px; align-items: center; padding: 0 0 12px; }
  button { background: #234; color: #eee; border: 1px solid #456; border-radius: 5px; padding: 5px 10px; cursor: pointer; }
  button:disabled { opacity: .45; cursor: default; }
  video { width: 100%; max-height: 72vh; background: #000; border-radius: 6px; display: block; }
</style>
</head>
<body>
<main>
  <div id="status">正在连接信令…</div>
  <div id="metrics">等待视频流…</div>
  <div class="controls">
    <button id="keyframe" disabled>请求关键帧</button>
  </div>
  <video id="video" autoplay playsinline muted></video>
</main>
<script>
const token = new URLSearchParams(location.search).get("token") || "";
const video = document.getElementById("video");
const statusEl = document.getElementById("status");
const metricsEl = document.getElementById("metrics");
const keyframeButton = document.getElementById("keyframe");
let pc = null;
let control = null;
let readyInfo = null;
let lastFrame = null;
let frames = 0;
let keyframes = 0;
let pending = [];
function setStatus(text) { statusEl.textContent = text; }
function send(ws, message) {
  if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(message));
}
function sendControl(message) {
  if (control && control.readyState === "open") control.send(JSON.stringify(message));
}
function renderMetrics() {
  const width = readyInfo?.width || video.videoWidth || 0;
  const height = readyInfo?.height || video.videoHeight || 0;
  const parts = [width + "×" + height, (readyInfo?.fps || 0) + " fps", "码率 " + (readyInfo?.bitrateKbps || 0) + " kbps"];
  parts.push("已收帧 " + frames + "（关键帧 " + keyframes + "）");
  if (lastFrame) parts.push("最新 " + (lastFrame.keyframe ? "关键帧" : "帧") + " #" + lastFrame.seq + " · " + lastFrame.bytes + " B");
  parts.push("控制通道 " + (control && control.readyState === "open" ? "已打开" : "未打开"));
  metricsEl.textContent = parts.join(" · ");
}
keyframeButton.onclick = () => {
  sendControl({ type: "request_keyframe" });
  setStatus("已请求关键帧");
};
function start() {
  if (!token) { setStatus("缺少访问令牌"); return; }
  const scheme = location.protocol === "https:" ? "wss" : "ws";
  const ws = new WebSocket(scheme + "://" + location.host + "/signal?token=" + encodeURIComponent(token));
  ws.onopen = () => setStatus("等待视频流 offer…");
  ws.onerror = () => setStatus("信令连接失败");
  ws.onclose = () => setStatus("信令连接已关闭");
  ws.onmessage = async (event) => {
    let message;
    try { message = JSON.parse(event.data); } catch { return; }
    if (message.type === "offer") {
      try {
        if (pc) pc.close();
        pending = [];
        control = null;
        readyInfo = null;
        lastFrame = null;
        frames = 0;
        keyframes = 0;
        keyframeButton.disabled = true;
        renderMetrics();
        pc = new RTCPeerConnection({ iceServers: [] });
        pc.ontrack = (trackEvent) => {
          video.srcObject = trackEvent.streams[0] || new MediaStream([trackEvent.track]);
          setStatus("已连接，正在接收实时视频（无音频）");
          renderMetrics();
        };
        pc.ondatachannel = (channelEvent) => {
          if (channelEvent.channel.label !== "control") return;
          control = channelEvent.channel;
          control.onopen = () => {
            keyframeButton.disabled = false;
            sendControl({ type: "get_stats" });
            renderMetrics();
          };
          control.onclose = () => {
            keyframeButton.disabled = true;
            if (control === channelEvent.channel) control = null;
            renderMetrics();
          };
          control.onmessage = (messageEvent) => {
            let data;
            try { data = JSON.parse(messageEvent.data); } catch { return; }
            if (data.type === "ready") {
              readyInfo = data;
            } else if (data.type === "frame") {
              frames += 1;
              if (data.keyframe) keyframes += 1;
              lastFrame = data;
            } else if (data.type === "stats" && data.status) {
              readyInfo = {
                width: data.status.width,
                height: data.status.height,
                fps: data.status.fps,
                bitrateKbps: data.status.bitrateKbps,
              };
            } else if (data.type === "bitrate") {
              if (readyInfo) readyInfo.bitrateKbps = data.bitrateKbps;
              setStatus("码率已设为 " + data.bitrateKbps + " kbps");
            } else if (data.type === "keyframe_requested") {
              setStatus("已请求关键帧");
            } else if (data.type === "error") {
              setStatus("控制错误：" + (data.reason || data.code || "未知错误"));
            }
            renderMetrics();
          };
        };
        pc.onicecandidate = (candidateEvent) => {
          send(ws, { type: "candidate", candidate: candidateEvent.candidate ? candidateEvent.candidate.toJSON() : null });
        };
        pc.onconnectionstatechange = () => {
          if (!pc) return;
          if (pc.connectionState === "connected") setStatus("已连接，正在接收实时视频（无音频）");
          else if (pc.connectionState === "failed") setStatus("WebRTC 连接失败");
          else setStatus("WebRTC 状态：" + pc.connectionState);
        };
        await pc.setRemoteDescription({ type: "offer", sdp: message.sdp });
        for (const candidate of pending) {
          await pc.addIceCandidate(candidate).catch(() => {});
        }
        pending = [];
        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);
        send(ws, { type: "answer", sdp: answer.sdp });
      } catch (error) {
        setStatus("协商失败：" + (error && error.message ? error.message : error));
      }
    } else if (message.type === "candidate") {
      const candidate = message.candidate ? new RTCIceCandidate(message.candidate) : null;
      if (pc && pc.remoteDescription) await pc.addIceCandidate(candidate).catch(() => {});
      else pending.push(candidate);
    } else if (message.type === "error") {
      setStatus("错误：" + (message.reason || message.code || "未知错误"));
    }
  };
}
start();
</script>
</body>
</html>
`
