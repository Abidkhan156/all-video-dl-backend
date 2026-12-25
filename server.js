// All Video Downloader — minimal backend (Node.js + yt-dlp)
// POST /api/info, GET /api/download, GET /api/health, GET /api/proxy (v1.4 Full Cloud streaming + Range), GET /api/lite (v1.2/v1.3 Lite exclusions + blank guard)
const express = require("express");
const cors = require("cors");
const net = require("net");
const { spawn } = require("child_process");
const { Readable } = require("stream");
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
function blockedHost(host) {
  return host === "localhost" || host.endsWith(".local") ||
    /^127\./.test(host) || /^10\./.test(host) || /^192\.168\./.test(host) ||
    /^172\.(1[6-9]|2[0-9]|3[0-1])\./.test(host) || host === "169.254.169.254" ||
    host === "[::1]" || host === "metadata.google.internal";
}
function parseTargetUrl(req, res) {
  const url = String(req.query.url || "").trim();
  if (!/^https?:\/\//i.test(url)) { res.status(400).send("A valid https:// url is required."); return null; }
  let host = "";
  try { host = new URL(url).hostname.toLowerCase(); } catch { res.status(400).send("Invalid url."); return null; }
  if (blockedHost(host)) { res.status(403).send("That target is not allowed."); return null; }
  return url;
}
const LITE_PLACEHOLDER =
  "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='320' height='180'%3E%3Crect width='100%25' height='100%25' fill='%23e8eaed'/%3E%3Ctext x='50%25' y='50%25' font-size='16' fill='%235f6368' text-anchor='middle'%3ETap to load image%3C/text%3E%3C/svg%3E";
const LITE_EXCLUDED_HOSTS = [
  "google.com", "youtube.com", "youtu.be",
  "instagram.com", "facebook.com", "fb.com", "fb.watch",
  "tiktok.com",
];
const LITE_INTERACTIVE_PATHS = [
  "login", "signin", "sign-in", "signup", "sign-up",
  "auth", "account", "checkout", "payment", "pay", "settings",
];
function liteExcludedUrl(pageUrl) {
  let host = "";
  try { host = new URL(pageUrl).hostname.toLowerCase(); } catch { return true; }
  if (LITE_EXCLUDED_HOSTS.some((h) => host === h || host.endsWith("." + h))) return true;
  let path = "";
  try { path = new URL(pageUrl).pathname.toLowerCase(); } catch { return false; }
  return path.split("/").filter(Boolean).some((s) => LITE_INTERACTIVE_PATHS.includes(s));
}
function liteVisibleTextLength(html) {
  let text = String(html);
  text = text.replace(/<(script|style|noscript)[^>]*>[\s\S]*?<\/\1\s*>/gi, " ");
  text = text.replace(/<[^>]+>/g, " ");
  text = text.replace(/&nbsp;/g, " ").replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&apos;/g, "'");
  return text.replace(/\s+/g, " ").trim().length;
}
const LITE_BLANK_MIN_VISIBLE_CHARS = 200;
function liteHtml(html, pageUrl, imagesMode) {
  let out = String(html);
  out = out.replace(/<!--[\s\S]*?-->/g, "");
  out = out.replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, "");
  out = out.replace(/<script\b[^>]*\/>/gi, "");
  out = out.replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript\s*>/gi, "");
  out = out.replace(/<iframe\b[^>]*>[\s\S]*?<\/iframe\s*>/gi, "");
  out = out.replace(/<iframe\b[^>]*\/?>/gi, "");
  out = out.replace(/<video\b[^>]*>[\s\S]*?<\/video\s*>/gi, "");
  out = out.replace(/<audio\b[^>]*>[\s\S]*?<\/audio\s*>/gi, "");
  out = out.replace(/<(object|embed|canvas)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, "");
  out = out.replace(/<(object|embed)\b[^>]*\/?>/gi, "");
  out = out.replace(/<ins\b[^>]*>[\s\S]*?<\/ins\s*>/gi, "");
  out = out.replace(/<[^>]*\b(class|id)\s*=\s*["'][^"']*\badsbygoogle\b[^"']*["'][^>]*>[\s\S]*?<\/\w+\s*>/gi, "");
  out = out.replace(/<svg\b[^>]*>[\s\S]*?<\/svg\s*>/gi, "");
  out = out.replace(/\sdata-(?!lite-)[a-zA-Z0-9\-]+\s*=\s*("[^"]*"|'[^']*')/gi, "");
  out = out.replace(/\sstyle\s*=\s*("[^"]*"|'[^']*')/gi, "");
  out = out.replace(/<meta\b[^>]*http-equiv\s*=\s*["']refresh["'][^>]*>/gi, "");
  out = out.replace(/<link\b[^>]*\brel\s*=\s*["']preload["'][^>]*>/gi, "");
  if (imagesMode === "off") {
    out = out.replace(/<img\b[^>]*>/gi, (tag) => {
      const alt = (tag.match(/\balt\s*=\s*["']([^"']*)["']/i) || [])[1] || "image";
      const safe = alt.replace(/</g, "&lt;").slice(0, 80);
      return `<span style="display:inline-block;background:#e8eaed;color:#5f6368;border:1px solid #dadce0;border-radius:8px;padding:10px 14px;font-size:13px;">[image: ${safe}]</span>`;
    });
  } else if (imagesMode === "lazy") {
    out = out.replace(/<img\b[^>]*>/gi, (tag) => {
      let t = tag;
      if (!/\bloading\s*=/.test(t)) t = t.replace(/<img/i, '<img loading="lazy" decoding="async"');
      const src = t.match(/\bsrc\s*=\s*["']([^"']+)["']/i);
      if (src && !src[1].startsWith("data:")) {
        t = t.replace(/\bsrc\s*=\s*["'][^"']*["']/i, `src="${LITE_PLACEHOLDER}" data-lite-src="${src[1]}"`);
        t = t.replace(/\bsrcset\s*=\s*["'][^"']*["']/i, (m) => m.replace("srcset=", "data-lite-srcset="));
        if (!/\bonclick\s*=/.test(t)) {
          t = t.replace(/<img/i, `<img onclick="if(this.dataset.liteSrc){this.src=this.dataset.liteSrc;if(this.dataset.liteSrcset)this.srcset=this.dataset.liteSrcset;this.removeAttribute('onclick');}return false;"`);
        }
      }
      return t;
    });
  }
  if (!/<base\b/i.test(out)) {
    const safeUrl = pageUrl.replace(/"/g, "%22");
    out = out.replace(/<head\b[^>]*>/i, (m) => `${m}<base href="${safeUrl}">`);
  }
  if (!/name\s*=\s*["']viewport["']/i.test(out)) {
    out = out.replace(/<head\b[^>]*>/i, (m) => `${m}<meta name="viewport" content="width=device-width,initial-scale=1">`);
  }
  if (imagesMode !== "full") {
    const banner = `<div onclick="this.remove()" style="background:#1a73e8;color:#fff;font:14px sans-serif;padding:8px 12px;cursor:pointer;">Lite mode — cloud speed: images load on tap. Tap this bar to hide it. ✕</div>`;
    out = out.replace(/<body\b[^>]*>/i, (m) => `${m}${banner}`);
  }
  out = out.replace(/>\s+</g, "><");
  out = out.replace(/[ \t]+\n/g, "\n").trim();
  return out;
}
app.get("/api/lite", async (req, res) => {
  const url = parseTargetUrl(req, res);
  if (!url) return;
  const imagesMode = ["lazy", "off", "full"].includes(String(req.query.images || "").toLowerCase())
    ? String(req.query.images).toLowerCase() : "lazy";
  try {
    const upstream = await fetch(url, {
      headers: {
        "User-Agent": "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36",
        Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "Accept-Language": "en-US,en;q=0.9",
      },
      redirect: "follow",
    });
    const buf = Buffer.from(await upstream.arrayBuffer());
    if (buf.length > 5_000_000) return res.status(502).send("Page too large for Lite mode (over 5 MB).");
    const ct = (upstream.headers.get("content-type") || "").toLowerCase();
    res.setHeader("X-Lite-Original-Bytes", String(buf.length));
    if (!ct.includes("text/html")) {
      if (upstream.headers.get("content-type")) res.setHeader("Content-Type", upstream.headers.get("content-type"));
      res.setHeader("X-Lite-Bytes", String(buf.length));
      res.setHeader("X-Lite-Saved-Bytes", "0");
      res.setHeader("X-Lite-Saved-Percent", "0");
      return res.status(upstream.status).send(buf);
    }
    if (liteExcludedUrl(url)) {
      res.setHeader("Content-Type", upstream.headers.get("content-type") || "text/html; charset=utf-8");
      res.setHeader("X-Lite-Bytes", String(buf.length));
      res.setHeader("X-Lite-Saved-Bytes", "0");
      res.setHeader("X-Lite-Saved-Percent", "0");
      res.setHeader("X-Lite-Excluded", "1");
      return res.status(upstream.status).send(buf);
    }
    const lite = liteHtml(buf.toString("utf-8"), url, imagesMode);
    const liteBuf = Buffer.from(lite, "utf-8");
    let useBuf = liteBuf;
    if (liteVisibleTextLength(lite) < LITE_BLANK_MIN_VISIBLE_CHARS) useBuf = buf;
    if (useBuf.length >= buf.length) useBuf = buf;
    const saved = Math.max(0, buf.length - useBuf.length);
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.setHeader("X-Lite-Bytes", String(useBuf.length));
    res.setHeader("X-Lite-Saved-Bytes", String(saved));
    res.setHeader("X-Lite-Saved-Percent", String(buf.length ? Math.round((saved / buf.length) * 100) : 0));
    res.status(upstream.status).send(useBuf);
  } catch (e) {
    res.status(502).send("Lite could not fetch that page: " + e.message);
  }
});
app.get("/api/proxy", async (req, res) => {
  const url = parseTargetUrl(req, res);
  if (!url) return;
  try {
    const upstream = await fetch(url, {
      headers: {
        "User-Agent": "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36",
        Accept: req.headers.accept || "*/*",
        "Accept-Language": "en-US,en;q=0.9",
        ...(req.headers.range ? { Range: req.headers.range } : {}),
        ...(req.headers.referer ? { Referer: req.headers.referer } : {}),
      },
      redirect: "follow",
    });
    res.status(upstream.status);
    const ct = upstream.headers.get("content-type");
    if (ct) res.setHeader("Content-Type", ct);
    const cl = upstream.headers.get("content-length");
    if (cl) res.setHeader("Content-Length", cl);
    const cr = upstream.headers.get("content-range");
    if (cr) res.setHeader("Content-Range", cr);
    const ar = upstream.headers.get("accept-ranges");
    if (ar) res.setHeader("Accept-Ranges", ar);
    if (upstream.body) {
      Readable.fromWeb(upstream.body).pipe(res);
    } else {
      res.end();
    }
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

// --- CONNECT tunnel for the USA Proxy app ---
const server = app.listen(PORT, () => console.log("All Video Downloader backend on port " + PORT));
server.on("connect", (req, cltSocket, head) => {
  const target = String(req.url || "");
  const colon = target.lastIndexOf(":");
  const host = (colon > 0 ? target.slice(0, colon) : target).toLowerCase();
  const port = parseInt(colon > 0 ? target.slice(colon + 1) : "", 10);
  const fail = (code, msg) => {
    try { cltSocket.write(`HTTP/1.1 ${code} ${msg}\r\n\r\n`); } catch {}
    cltSocket.end();
  };
  if (!host || (port !== 443 && port !== 80)) return fail(400, "Bad Request");
  if (blockedHost(host)) return fail(403, "Forbidden");
  const upstream = net.connect(port, host, () => {
    cltSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    if (head && head.length) upstream.write(head);
    cltSocket.pipe(upstream);
    upstream.pipe(cltSocket);
  });
  upstream.setTimeout(10 * 60 * 1000, () => { upstream.destroy(); cltSocket.destroy(); });
  upstream.on("error", () => fail(502, "Bad Gateway"));
  cltSocket.on("error", () => upstream.destroy());
});
