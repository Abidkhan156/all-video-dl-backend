// All Video Downloader — minimal backend (Node.js + yt-dlp)
// -----------------------------------------------------------
// This is the small server the web tool needs for YouTube /
// Instagram / Facebook / TikTok links. Blogger cannot do this
// on its own: those sites do not give a web page a direct MP4
// link, and browsers block cross-site fetching (CORS).
//
// What it does:
//   POST /api/info     {url} -> title, thumbnail, platform,
//                              isPlaylist, videos[{title, thumbnail,
//                              url, directUrl, formats[]}]
//   GET  /api/download?url=...&quality=720p
//                      -> streams the video file back with
//                         Content-Disposition: attachment, so the
//                         browser downloads it directly.
//   GET  /api/health  -> {ok:true, ytdlp:true/false}
//   GET  /api/proxy?url=... -> fetches a page server-side and
//                              returns it (v2.1 in-browser proxy,
//                              Auto mode — not a VPN).
//
// Requirements: Node.js 20+, yt-dlp and ffmpeg installed.
//   macOS:   brew install yt-dlp ffmpeg
//   Ubuntu:  sudo apt install yt-dlp ffmpeg
//   Windows: winget install yt-dlp ffmpeg
//
// Run:
//   npm install
//   npm start          # listens on PORT (default 3001)
//
// Deploy (simplest free/low-cost route — see README.md):
//   Render.com free web service from this folder, with
//   yt-dlp installed via the Dockerfile, or Railway (~$5/mo).
//   Then paste that public URL into BACKEND_URL in index.html.
//
// Legal: only download videos you own or have permission to
// download. This server must not be used to bypass DRM or to
// download copyrighted material without permission.

const express = require("express");
const cors = require("cors");
const { spawn } = require("child_process");

const app = express();
app.use(cors());
app.use(express.json({ limit: "100kb" }));

const PORT = process.env.PORT || 3001;
const MAX_VIDEOS = 50;

function detectPlatform(url) {
  const u = (url || "").toLowerCase();
  if (/youtu\.be|youtube\.com/.test(u)) return "youtube";
  if (/instagram\.com/.test(u)) return "instagram";
  if (/facebook\.com|fb\.watch/.test(u)) return "facebook";
  if (/tiktok\.com/.test(u)) return "tiktok";
  if (/\.(mp4|webm|mov)(\?|$)/.test(u)) return "direct";
  return "unknown";
}
function isPlaylistUrl(url) {
  const u = (url || "").toLowerCase();
  return u.includes("list=") || u.includes("/playlist") || u.includes("/collection");
}

function runYtDlp(args, timeoutMs = 60000) {
  return new Promise((resolve, reject) => {
    const p = spawn("yt-dlp", args, { timeout: timeoutMs });
    let out = "", err = "";
    p.stdout.on("data", (d) => { out += d; });
    p.stderr.on("data", (d) => { err += d; });
    p.on("error", () => reject(new Error("yt-dlp is not installed on this server. Install it and restart.")));
    p.on("close", (code) => (code === 0 ? resolve(out) : reject(new Error(err.trim().split("\n").pop() || ("yt-dlp exited with code " + code)))));
  });
}

function formatSelector(quality) {
  if (quality === "audio") return "bestaudio/best";
  const h = parseInt(String(quality || "").replace("p", ""), 10);
  if (!h) return "bestvideo[ext=mp4][height<=1080]+bestaudio[ext=m4a]/best[ext=mp4]/best";
  return `bestvideo[ext=mp4][height<=${h}]+bestaudio[ext=m4a]/best[ext=mp4][height<=${h}]/best`;
}

app.get("/api/health", async (req, res) => {
  try { await runYtDlp(["--version"], 10000); res.json({ ok: true, ytdlp: true }); }
  catch (e) { res.json({ ok: true, ytdlp: false, error: e.message }); }
});

app.get("/api/proxy", async (req, res) => {
  const url = String(req.query.url || "").trim();
  if (!/^https?:\/\//i.test(url)) return res.status(400).send("A valid https:// url is required.");
  let host = "";
  try { host = new URL(url).hostname.toLowerCase(); } catch { return res.status(400).send("Invalid url."); }
  const blocked = host === "localhost" || host.endsWith(".local") ||
    /^127\./.test(host) || /^10\./.test(host) || /^192\.168\./.test(host) ||
    /^172\.(1[6-9]|2[0-9]|3[0-1])\./.test(host) || host === "169.254.169.254" ||
    host === "[::1]" || host === "metadata.google.internal";
  if (blocked) return res.status(403).send("That target is not allowed through the proxy.");
  try {
    const upstream = await fetch(url, {
      headers: {
        "User-Agent": "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36",
        Accept: req.headers.accept || "*/*",
        "Accept-Language": "en-US,en;q=0.9",
      },
      redirect: "follow",
    });
    res.status(upstream.status);
    const ct = upstream.headers.get("content-type");
    if (ct) res.setHeader("Content-Type", ct);
    const body = await upstream.arrayBuffer();
    res.send(Buffer.from(body));
  } catch (e) {
    res.status(502).send("Proxy could not fetch that page: " + e.message);
  }
});

app.post("/api/info", async (req, res) => {
  const url = String(req.body && req.body.url || "").trim();
  if (!/^https?:\/\//i.test(url)) return res.status(400).json({ error: "Please send a valid https:// link." });
  if (/\.(mp4|webm|mov)(\?|$)/i.test(url.split("?")[0])) {
    const name = decodeURIComponent(url.split("/").pop().split("?")[0]) || "video.mp4";
    return res.json({ platform: "direct", isPlaylist: false, title: name, thumbnail: null,
      videos: [{ title: name, thumbnail: null, url, directUrl: url, formats: [{ quality: "Original", url }] }] });
  }
  try {
    const flat = isPlaylistUrl(url);
    const args = flat
      ? ["--flat-playlist", "--dump-json", "--no-warnings", url]
      : ["--dump-json", "--no-warnings", "--no-playlist", url];
    const out = await runYtDlp(args);
    const entries = out.trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
    const videos = entries.slice(0, MAX_VIDEOS).map((e) => {
      const formats = (e.formats || [])
        .filter((f) => f.url && f.ext === "mp4" && f.height)
        .map((f) => ({ quality: f.height + "p", url: f.url }))
        .filter((f, i, a) => a.findIndex((x) => x.quality === f.quality) === i)
        .sort((a, b) => parseInt(b.quality) - parseInt(a.quality));
      return {
        title: e.title || "Video",
        thumbnail: e.thumbnail || null,
        url: e.webpage_url || e.url || url,
        directUrl: formats[0] ? formats[0].url : (e.url || null),
        formats,
      };
    });
    res.json({
      platform: detectPlatform(url),
      isPlaylist: flat,
      title: flat ? (entries[0] && entries[0].playlist_title) || "Playlist" : (videos[0] && videos[0].title) || "Video",
      thumbnail: videos[0] ? videos[0].thumbnail : null,
      videos,
    });
  } catch (e) {
    res.status(502).json({ error: "Could not read that link: " + e.message });
  }
});

app.get("/api/download", (req, res) => {
  const url = String(req.query.url || "").trim();
  const quality = String(req.query.quality || "720p");
  if (!/^https?:\/\//i.test(url)) return res.status(400).send("A valid url is required.");
  const ext = quality === "audio" ? "mp3" : "mp4";
  const name = "video." + ext;
  res.setHeader("Content-Disposition", `attachment; filename="${name}"`);
  res.setHeader("Content-Type", quality === "audio" ? "audio/mpeg" : "video/mp4");
  const args = ["-f", formatSelector(quality), "-o", "-", "--no-warnings"];
  if (quality === "audio") args.push("--extract-audio", "--audio-format", "mp3");
  args.push(url);
  const p = spawn("yt-dlp", args);
  p.stdout.pipe(res);
  p.stderr.on("data", () => {});
  p.on("error", () => { if (!res.headersSent) res.status(500).send("yt-dlp is not installed on this server."); else res.end(); });
  p.on("close", (code) => { if (code !== 0 && !res.writableEnded) res.end(); });
});

app.listen(PORT, () => console.log("All Video Downloader backend on port " + PORT));
