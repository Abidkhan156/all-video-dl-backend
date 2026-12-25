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
//   GET  /api/lite?url=...&images=lazy|off|full
//                      -> Cloud / Lite speed mode (v1.2): the fast
//                         Railway server fetches the page, strips
//                         scripts / trackers / ads, lazy-loads or
//                         drops images, minifies the HTML and returns
//                         a much smaller page for slow internet.
//                         X-Lite-*-Bytes headers report the saving.
//                         v1.3: Google / YouTube / social / login
//                         pages are NEVER lite-processed (they would
//                         render blank), and a lite page with almost
//                         no visible text is returned un-lite instead.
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
const net = require("net");
const dns = require("dns");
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
  if (/pornhub\.com/.test(u)) return "pornhub";
  if (/xhamster\.com|xhamp\.net/.test(u)) return "xhamster";
  if (/xnxx\.com/.test(u)) return "xnxx";
  if (/xvideos\.com/.test(u)) return "xvideos";
  if (/redtube\.com/.test(u)) return "redtube";
  if (/\.(mp4|webm|mov)(\?|$)/.test(u)) return "direct";
  return "unknown";
}
function isPlaylistUrl(url) {
  const u = (url || "").toLowerCase();
  // Category / search / tag / channel pages are lists of videos, not
  // one video — yt-dlp must list them with --flat-playlist.
  // (v1.2 Abid Bot: /categories/lesbian, /search/, /tags/, /channels/.)
  return u.includes("list=") || u.includes("/playlist") ||
    u.includes("/collection") || u.includes("/categories/") ||
    u.includes("/category/") || u.includes("/search") ||
    u.includes("/tags/") || u.includes("/tag/") ||
    u.includes("/channels/") || u.includes("/channel/") ||
    u.includes("search=");
}

// --- v1.2 Abid Bot: scrape fallback for list pages yt-dlp rejects ---
// yt-dlp says "Unsupported URL" for some category pages (e.g.
// xhamster.com/categories/lesbian) and some sites block the server IP
// (Pornhub search: HTTP 410 from Railway). When yt-dlp fails on a
// LIST page, fetch the page HTML and pull its video-page links out of
// <a href="..."> tags instead — title from the link text / slug.
// Sites behind an age-verification wall (xhamster serves a wall, not
// video links, to a server fetch) return no links here: the app then
// honestly tells the user to open the page in the Surf tab and tap a
// video there. Nothing is invented — an empty list stays empty.
function scrapeVideoList(html, pageUrl) {
  const base = (() => { try { return new URL(pageUrl); } catch { return null; } })();
  if (!base) return [];
  const host = base.hostname.toLowerCase();
  const seen = new Set();
  const videos = [];
  const anchorRe = /<a\b[^>]*href\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  let m;
  while ((m = anchorRe.exec(html)) && videos.length < MAX_VIDEOS) {
    let href = (m[1] || "").trim();
    if (!href || href.startsWith("#") || href.startsWith("javascript:")) continue;
    href = href.replace(/&amp;/g, "&");
    let abs;
    try { abs = new URL(href, base).toString(); } catch { continue; }
    const low = abs.toLowerCase();
    if (!low.startsWith("http")) continue;
    let absHost = "";
    try { absHost = new URL(abs).hostname.toLowerCase(); } catch { continue; }
    if (absHost !== host && !absHost.endsWith("." + host)) continue;
    // Video-page shapes per host; generic "/video" fallback last.
    const isVideoLink =
      (/xnxx\.com/.test(host) && /\/video-[a-z0-9]+\//.test(low)) ||
      (/xhamster\.com|xhamp\.net/.test(host) && /\/videos\/[a-z0-9_-]+/.test(low)) ||
      (/pornhub\.com/.test(host) && /view_video\.php\?viewkey=/.test(low)) ||
      (/xvideos\.com/.test(host) && /\/video[0-9]+\//.test(low)) ||
      (/redtube\.com/.test(host) && /\/watch\//.test(low)) ||
      (/\/videos\/[^/\s]{3,}/.test(low) && !/search/.test(low));
    if (!isVideoLink) continue;
    const key = abs.split("#")[0].split("?")[0];
    if (seen.has(key)) continue;
    seen.add(key);
    const rawText = (m[2] || "").replace(/<[^>]+>/g, " ")
      .replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#39;/g, "'")
      .replace(/\s+/g, " ").trim();
    const slug = decodeURIComponent(abs.split("/").filter(Boolean).pop() || "")
      .replace(/[-_]+/g, " ").replace(/\.[a-z0-9]+$/i, "").trim();
    const title = (rawText.length >= 3 ? rawText : slug).slice(0, 120) || "Video";
    videos.push({ title, thumbnail: null, url: abs, directUrl: null, formats: [] });
  }
  return videos;
}

async function scrapeListPage(url) {
  const resp = await fetch(url, {
    headers: {
      "User-Agent": "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36",
      Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
      "Accept-Language": "en-US,en;q=0.9",
    },
    redirect: "follow",
  });
  const html = await resp.text();
  return scrapeVideoList(html, url);
}

// Run yt-dlp and return stdout as text. Rejects on non-zero exit.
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

// Pick the format yt-dlp should return for one quality choice.
// "best" = best mp4 <=1080p; a height = best mp4 at/below that height.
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

// Shared SSRF blocklist for /api/proxy and /api/lite: only public
// http(s) URLs are allowed — localhost / private-network / cloud-
// metadata targets are rejected, and nothing is stored on disk.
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

// --- Lite mode: make an HTML page much smaller --------------------
// Strips <script> (external trackers + heavy site JS), iframes,
// video/audio embeds, ad slots and HTML comments, then minifies
// whitespace between tags. Stylesheets are KEPT (removing them
// makes pages render unstyled, with sections piled on top of each
// other — the v1.1 rendering bug). A <base> tag is injected so
// relative CSS / image URLs still resolve, and a viewport meta is
// added if the page has none. Images:
//   lazy (default) — src moved to data-lite-src behind a tiny
//     placeholder; tapping the image loads the real one (inline
//     onclick, no <script> needed), plus loading="lazy".
//   off  — images replaced by a small "[image: alt]" placeholder.
//   full — images left as they are.
// Trade-off, stated plainly: stripping scripts breaks interactive
// pages (search boxes, menus, login forms, YouTube playback).
// Lite mode is for reading / slow internet, not for logged-in
// or interactive sites — the user can turn it off per page.
const LITE_PLACEHOLDER =
  "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='320' height='180'%3E%3Crect width='100%25' height='100%25' fill='%23e8eaed'/%3E%3Ctext x='50%25' y='50%25' font-size='16' fill='%235f6368' text-anchor='middle'%3ETap to load image%3C/text%3E%3C/svg%3E";

// v1.3 — Lite exclusions (the Google blank-page bug, 2026-12-25).
// Lite strips every <script>, and some pages ARE their scripts:
// Google's homepage builds its logo/search box with JavaScript,
// YouTube/Instagram/Facebook/TikTok are JS apps, and login pages
// need their scripts to work at all. Lite-ing one of those returns
// a page that renders blank white (only the Lite banner shows).
// Those pages must NEVER be lite-processed: the backend returns
// them unchanged, and the app never asks for them lite at all.
// Lite is only for reading / news / article pages.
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

// Visible text of an HTML page (scripts/styles/tags stripped).
// NOTE: raw text alone does NOT catch Google — its lite HTML still
// holds ~375 chars of hidden menu/footer text while rendering
// blank, because its logo/search box are injected by JavaScript.
// That is why the host exclusion above is the primary fix and
// this length check is only the safety net for other JS-shell
// pages, where the stripped page really has almost no text.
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
  // Inline SVGs are icons only in lite mode; data-* attributes and
  // inline style attributes are mostly framework bookkeeping that
  // bloats the page. Stripping inline styles can change some
  // spacing, which is an accepted lite-mode trade-off.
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
  // <base> so relative CSS / image URLs resolve; viewport if missing.
  if (!/<base\b/i.test(out)) {
    const safeUrl = pageUrl.replace(/"/g, "%22");
    out = out.replace(/<head\b[^>]*>/i, (m) => `${m}<base href="${safeUrl}">`);
  }
  if (!/name\s*=\s*["']viewport["']/i.test(out)) {
    out = out.replace(/<head\b[^>]*>/i, (m) => `${m}<meta name="viewport" content="width=device-width,initial-scale=1">`);
  }
  // Small Lite banner at the top of the page (dismissible, no script).
  if (imagesMode !== "full") {
    const banner = `<div onclick="this.remove()" style="background:#1a73e8;color:#fff;font:14px sans-serif;padding:8px 12px;cursor:pointer;">Lite mode — cloud speed: images load on tap. Tap this bar to hide it. ✕</div>`;
    out = out.replace(/<body\b[^>]*>/i, (m) => `${m}${banner}`);
  }
  // Minify: collapse whitespace between tags, trim lines.
  out = out.replace(/>\s+</g, "><");
  out = out.replace(/[ \t]+\n/g, "\n").trim();
  return out;
}

// GET /api/lite?url=...&images=lazy|off|full — Cloud / Lite speed mode.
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
      // Not a page (CSS/JS/image/file): pass through unchanged.
      if (upstream.headers.get("content-type")) res.setHeader("Content-Type", upstream.headers.get("content-type"));
      res.setHeader("X-Lite-Bytes", String(buf.length));
      res.setHeader("X-Lite-Saved-Bytes", "0");
      res.setHeader("X-Lite-Saved-Percent", "0");
      return res.status(upstream.status).send(buf);
    }
    if (liteExcludedUrl(url)) {
      // v1.3: Google / YouTube / social / login pages are never
      // lite-processed — return the original page unchanged.
      res.setHeader("Content-Type", upstream.headers.get("content-type") || "text/html; charset=utf-8");
      res.setHeader("X-Lite-Bytes", String(buf.length));
      res.setHeader("X-Lite-Saved-Bytes", "0");
      res.setHeader("X-Lite-Saved-Percent", "0");
      res.setHeader("X-Lite-Excluded", "1");
      return res.status(upstream.status).send(buf);
    }
    const lite = liteHtml(buf.toString("utf-8"), url, imagesMode);
    const liteBuf = Buffer.from(lite, "utf-8");
    // v1.3 safety net: if the lite page has almost no visible text
    // it would render as a blank white page (banner aside) — send
    // the original instead, with zero saving claimed.
    let useBuf = liteBuf;
    if (liteVisibleTextLength(lite) < LITE_BLANK_MIN_VISIBLE_CHARS) useBuf = buf;
    // If liteing made the page bigger (tiny pages: the <base> tag
    // and banner outweigh the saving), send the original instead.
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
// The app's WebView asks the backend (a USA server) to fetch a page
// and return it, so the phone can open sites without a VPN. This is
// NOT a full VPN: it proxies one page/resource at a time, it does
// not carry the browser's login cookies, and login-gated / DRM /
// banking sites may still refuse it. Only public http(s) URLs are
// allowed — localhost / private-network / cloud-metadata targets
// are rejected, and nothing is stored on disk.
// v1.4 — Full Cloud mode: the app now routes EVERY GET (main page
// + CSS/JS/images/fonts/video) through /api/proxy, so the backend
// must stream instead of buffering the whole file in memory, and
// must forward Range so video/audio streaming (206) works through
// it. Range / Accept / Referer are forwarded; Content-Type,
// Content-Length, Content-Range and Accept-Ranges are passed back.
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
    // Stream the body straight through — no arrayBuffer(), so a big
    // image / video does not sit in backend memory.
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
    // --dump-json gives title/thumbnail/formats; --flat-playlist lists
    // playlist entries without downloading anything.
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
    // v1.2: yt-dlp rejected this URL (often a category/search page
    // it does not support, or an IP block). Try the HTML scrape
    // fallback for list pages; a single video that yt-dlp rejects
    // has no fallback, so its error stands.
    if (isPlaylistUrl(url)) {
      try {
        const scraped = await scrapeListPage(url);
        if (scraped.length > 0) {
          return res.json({
            platform: detectPlatform(url),
            isPlaylist: true,
            title: "Videos on this page",
            thumbnail: null,
            videos: scraped,
          });
        }
      } catch (_) { /* fall through to the honest error below */ }
    }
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
  // Stream yt-dlp straight to the browser; nothing is stored on disk.
  const args = ["-f", formatSelector(quality), "-o", "-", "--no-warnings"];
  if (quality === "audio") args.push("--extract-audio", "--audio-format", "mp3");
  args.push(url);
  const p = spawn("yt-dlp", args);
  p.stdout.pipe(res);
  p.stderr.on("data", () => {}); // progress goes to stderr; not forwarded
  p.on("error", () => { if (!res.headersSent) res.status(500).send("yt-dlp is not installed on this server."); else res.end(); });
  p.on("close", (code) => { if (code !== 0 && !res.writableEnded) res.end(); });
});

// --- CONNECT tunnel (prepared for the USA Proxy app, NOT yet deployed) --
// The proxy app needs this because Chrome does its own TLS to the
// site it opens: a GET fetch proxy (/api/proxy) cannot carry that.
// A CONNECT tunnel is the standard way: the phone opens one TLS
// connection to this backend, sends "CONNECT example.com:443", this
// server dials example.com:443 and pipes raw bytes both ways, and
// the phone then does its TLS handshake with example.com THROUGH
// the tunnel. The backend never sees the plaintext and stores
// nothing — it is a dumb byte pipe.
// Safety: same SSRF blocklist as /api/proxy (localhost / private /
// cloud-metadata are rejected), only ports 443 and 80 are allowed,
// one tunnel = one target, 10-minute idle timeout, errors close
// both sockets. No MITM, no certificate, no logging of traffic.
// HONEST LIMIT, verified in this VM (2026-12-25): this handler is
// proven on loopback below, but the LIVE Railway edge (which
// terminates TLS in front of this server) may or may not forward a
// CONNECT request to the container. The proxy app therefore
// pre-flights a CONNECT to the live backend BEFORE it ever shows
// "Connected": if Railway rejects it, the app shows "Not connected"
// instead of faking it. Do NOT deploy this file until that
// pre-flight has been run on a real phone.
const server = app.listen(PORT, () => console.log("All Video Downloader backend on port " + PORT));

server.on("connect", (req, cltSocket, head) => {
  const target = String(req.url || "");
  const colon = target.lastIndexOf(":");
  const host = (colon > 0 ? target.slice(0, colon) : target).toLowerCase();
  const port = parseInt(colon > 0 ? target.slice(colon + 1) : "", 10);
  // v1.3 (2026-12-25) — ERR_CONNECTION_CLOSED on google.com:
  // (a) the old handler called fail(502) — write("HTTP/1.1 502…")
  // + end() — on ANY upstream error, even AFTER the 200 was sent
  // and the TLS handshake was in flight. Those 502 bytes landed
  // inside the client's TLS stream and the socket was closed, so
  // Chrome saw the connection close mid-handshake. After 200, an
  // upstream error must NEVER write HTTP — just destroy both
  // sockets silently. fail() is only valid before 200.
  // (b) net.connect(host) lets Node pick IPv6 first for hosts like
  // google.com; if the container has no IPv6 egress that dial
  // hangs/fails. Resolve IPv4 explicitly (dns.lookup family 4)
  // and dial the literal IPv4 address.
  // (c) head (bytes the client sent optimistically with CONNECT,
  // e.g. a TLS ClientHello) is forwarded exactly once, after 200.
  let established = false;
  const fail = (code, msg) => {
    if (established) { cltSocket.destroy(); return; }
    try { cltSocket.write(`HTTP/1.1 ${code} ${msg}\r\n\r\n`); } catch {}
    cltSocket.end();
  };
  if (!host || (port !== 443 && port !== 80)) return fail(400, "Bad Request");
  if (blockedHost(host)) return fail(403, "Forbidden");
  // If the host is already a literal IPv4 address, dial it directly.
  const literalIpv4 = /^(?:\d{1,3}\.){3}\d{1,3}$/.test(host);
  const dial = (ip) => {
    const upstream = net.connect(port, ip, () => {
      established = true;
      try { cltSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n"); } catch { upstream.destroy(); cltSocket.destroy(); return; }
      if (head && head.length) upstream.write(head);
      cltSocket.pipe(upstream);
      upstream.pipe(cltSocket);
    });
    upstream.setTimeout(10 * 60 * 1000, () => { upstream.destroy(); cltSocket.destroy(); });
    cltSocket.setTimeout(10 * 60 * 1000, () => { upstream.destroy(); cltSocket.destroy(); });
    upstream.on("error", () => fail(502, "Bad Gateway"));
    upstream.on("close", () => { if (established) cltSocket.destroy(); });
    cltSocket.on("error", () => upstream.destroy());
    cltSocket.on("close", () => { if (established) upstream.destroy(); });
  };
  if (literalIpv4) return dial(host);
  dns.lookup(host, { family: 4 }, (err, address) => {
    if (err || !address) return fail(502, "Bad Gateway");
    dial(address);
  });
});
