// Raw take of the "predict slow node → background test → switch before stall" flow.
// Output (per take dir): raw.mkv (screen capture), events.jsonl (timeline, t = seconds since first captured frame).
import { startXvfb, launch, sleep, VIDEO_URL, SCRATCH, DISPLAY, W, H, NODE_A } from "./common.mjs";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const take = process.argv[2] || "take1";
const OUT = path.join(SCRATCH, "rec", take);
fs.rmSync(OUT, { recursive: true, force: true }); fs.mkdirSync(OUT, { recursive: true });
const ev = fs.createWriteStream(path.join(OUT, "events.jsonl"));
let t0 = 0; // wallclock of first captured frame
const T = () => (t0 ? (Date.now() - t0) / 1000 : -1);
const log = (type, data = {}) => { const e = { t: +T().toFixed(3), type, ...data }; ev.write(JSON.stringify(e) + "\n"); if (type !== "s") console.log(e.t.toFixed(1), type, JSON.stringify(data)); };

const xvfb = await startXvfb();
const { ctx, sw, page } = await launch(path.join(SCRATCH, "profile-" + take));

// extension journal → timeline
let switchedFlag = false;
const heldPlayurl = [];
await page.exposeBinding("__rec", (_s, e) => { log("j", { k: e.k, d: e.d }); if (e.k === "fb.switch" && !switchedFlag) { switchedFlag = true; for (const r of heldPlayurl.splice(0)) r.continue().catch(() => {}); log("release.playurl", {}); } });
await ctx.addInitScript(() => window.addEventListener("message", (m) => { const d = m.data; if (d && d.__cdnSwitcher && d.dir === "journal" && window.__rec) window.__rec(d.payload); }));
// CDN requests → timeline (shows the background speed test hitting each node)
const cdn = (u) => /bilivideo|akamaized/.test(u.hostname);
page.on("request", (r) => { const u = new URL(r.url()); if (cdn(u)) log("req", { host: u.hostname, f: u.pathname.split("-").pop(), range: r.headers().range || "" }); });
page.on("requestfinished", async (r) => { const u = new URL(r.url()); if (!cdn(u)) return; let s = 0; try { s = (await r.sizes()).responseBodySize; } catch {} const tm = r.timing(); log("done", { host: u.hostname, f: u.pathname.split("-").pop(), mb: +(s / 1e6).toFixed(2), ms: Math.round(tm.responseEnd - tm.requestStart) }); });
page.on("response", (r) => { const u = new URL(r.url()); if (cdn(u)) log("resp", { host: u.hostname, status: r.status() }); });
page.on("requestfailed", (r) => { const u = new URL(r.url()); if (cdn(u)) log("fail", { host: u.hostname, err: r.failure()?.errorText }); });

// healthy phase: cap the page at THROTTLE_MBPS so the buffer builds to ~30 s instead of B站's 70 s ceiling (keeps the
// drain inside the extension's 60 s standby lifetime → one clean test round); lifted the moment the mock starts
// (startup unthrottled: a slow first load would trip the extension's own stall rescue). A small controller keeps the
// buffer in [BUF_LO, BUF_HI] until the mock: HI_MBPS above the stream's bitrate, LO_MBPS a bit below it.
const BUF_LO = 22, BUF_HI = 30, HI_MBPS = Number(process.env.HI_MBPS || 9), LO_MBPS = Number(process.env.LO_MBPS || 3);
const cdp = await ctx.newCDPSession(page);
await cdp.send("Network.enable");
let thr = 0;
const setThrottle = async (mbps) => { if (thr === mbps) return; thr = mbps; await cdp.send("Network.emulateNetworkConditions", { offline: false, latency: 0, downloadThroughput: mbps > 0 ? mbps * 1e6 / 8 : -1, uploadThroughput: -1 }).catch(() => {}); log("throttle", { mbps }); };
await page.goto(VIDEO_URL + "?t=3", { waitUntil: "domcontentloaded" });
await page.waitForSelector(".bpx-player-video-area video", { timeout: 30000 });
await page.waitForFunction(() => { const v = document.querySelector("video"); return v && v.currentTime > 1 && !v.paused; }, null, { timeout: 60000 });
// danmaku off for a clean frame, then real fullscreen (player controls + progress bar fill the 1920x1080 frame)
await setThrottle(HI_MBPS);
await page.evaluate(() => { const s = document.querySelector(".bui-danmaku-switch-input"); if (s && s.checked) s.click(); });
await page.mouse.move(W / 2, H / 2);
await page.click(".bpx-player-ctrl-full");
await sleep(1500);

// autoFallback starts off (REC_FB_LATE=1) so the first page load over the high-TTFB HK nodes is not counted as a stall;
// switched on here, once 4K playback is running fullscreen. The extension's 30 s continuous-play clock starts from this moment.
let fbOnAt = 0;
if (process.env.REC_FB_LATE) { await sw.evaluate(() => chrome.storage.local.set({ autoFallback: true })); fbOnAt = Date.now(); }
// mouse jiggle keeps the control bar (progress + buffer) on screen; stays over the picture, away from the progress bar
let jig = true;
(async () => { let k = 0; while (jig) { await page.mouse.move(W / 2 + (k++ % 2 ? 6 : -6), H * 0.45).catch(() => {}); await sleep(600); } })();

const ff = spawn("ffmpeg", ["-y", "-loglevel", "info", "-f", "x11grab", "-draw_mouse", "0", "-framerate", "30", "-video_size", `${W}x${H}`, "-i", DISPLAY,
  "-c:v", "libx264", "-preset", "ultrafast", "-crf", "16", "-pix_fmt", "yuv420p", path.join(OUT, "raw.mkv")], { stdio: ["pipe", "ignore", "pipe"] });
const spawnAt = Date.now();
await new Promise((res) => ff.stderr.on("data", (b) => { if (!t0 && /frame=\s*\d+/.test(b.toString())) { t0 = spawnAt + 300; res(); } }));
log("rec.start", { note: "t0 ≈ first frame" });

// geometry of the bits post-production points at
const geom = () => page.evaluate(() => {
  const r = (s) => { const e = document.querySelector(s); if (!e) return null; const b = e.getBoundingClientRect(); return b.width ? [Math.round(b.x), Math.round(b.y), Math.round(b.width), Math.round(b.height)] : null; };
  return { progress: r(".bpx-player-progress-wrap"), buffer: r(".bpx-player-progress-buffer"), played: r(".bpx-player-progress-played"), toast: r("#cdn-switcher-toast"), time: r(".bpx-player-ctrl-time"), quality: r(".bpx-player-ctrl-quality") };
});
const sample = () => page.evaluate(() => {
  const v = document.querySelector("video"); if (!v) return null;
  let end = 0; for (let i = 0; i < v.buffered.length; i++) if (v.buffered.start(i) <= v.currentTime + 0.3 && v.buffered.end(i) >= v.currentTime) end = v.buffered.end(i);
  const q = v.getVideoPlaybackQuality();
  return { ct: +v.currentTime.toFixed(2), buf: +(end ? end - v.currentTime : 0).toFixed(2), paused: v.paused, rs: v.readyState, dropped: q.droppedVideoFrames, frames: q.totalVideoFrames, dur: v.duration };
});

const held = [];
let mockAt = 0, switchAt = 0, invalid = "", playSince = 0, lastCt = -1, maxBuf = 0;
page.on("console", () => {});
const tStart = Date.now();
while (true) {
  const s = await sample().catch(() => null);
  if (s) {
    log("s", s);
    if (Math.floor(T() * 4) % 8 === 0) log("g", await geom().catch(() => ({})));
    const playing = !s.paused && s.ct > lastCt; lastCt = s.ct;
    if (playing) { if (!playSince) playSince = Date.now(); } else if (!mockAt) playSince = 0;
    if (!mockAt) maxBuf = Math.max(maxBuf, s.buf);
    if (!mockAt) { if (s.buf > BUF_HI) await setThrottle(LO_MBPS); else if (s.buf < BUF_LO) await setThrottle(HI_MBPS); }
  }
  if (!mockAt && switchedFlag) { invalid = "switched before mock"; break; }
  const played = playSince ? (Date.now() - Math.max(playSince, fbOnAt)) / 1000 : 0;
  // mock when: ≥35 s continuous playback (extension needs 30 s) and buffer near its recent high (≥ 10 s), or give up waiting at 100 s
  if (!mockAt && s && played >= 35 && ((s.buf >= 20 && s.buf <= 34) || (Date.now() - tStart > 100000 && s.buf >= 8))) {
    mockAt = Date.now();
    log("mock.on", { host: NODE_A, buf: s.buf, ct: s.ct });
    await setThrottle(0);
    // node A stops delivering: its requests hang with no data (buffer drains, player keeps playing what it has) …
    await ctx.route(`https://${NODE_A}/**`, (route) => { held.push(route); });
    // … and the B站 player's own playurl refresh is held while the node is "dead" (otherwise the player resets the <video> after ~20 s and
    // throws the remaining buffer away); released the moment BiBoost switches, since its switch reloads the player with a fresh playurl
    await ctx.route(/\/x\/player\/(wbi\/)?playurl/, (route) => { if (switchedFlag) return route.continue(); heldPlayurl.push(route); log("hold.playurl", {}); });
    // … and the extension sees its segment requests failing (main-hook's own onSegFailure, every 2 s while A is in use)
    await page.evaluate((a) => { window.__bbMock = setInterval(() => { const s = window.__bbSeam; if (s && s.effHost() === a) s.onSegFailure("network-error"); }, 2000); window.__bbSeam && window.__bbSeam.onSegFailure("network-error"); }, NODE_A);
  }
  if (mockAt && switchedFlag && !switchAt) { switchAt = Date.now(); }
  if (switchAt && Date.now() - switchAt > 14000) break;
  if (mockAt && !switchAt && Date.now() - mockAt > 90000) { invalid = "no switch within 90 s after mock"; break; }
  if (Date.now() - tStart > 240000) { invalid = "timeout"; break; }
  await sleep(250);
}
jig = false;
log("rec.stop", { invalid });
for (const r of held) r.abort().catch(() => {});
ff.stdin.write("q"); await new Promise((r) => ff.on("close", r));
ev.end();
await ctx.close(); xvfb.kill();
console.log(invalid ? "TAKE INVALID: " + invalid : "TAKE OK", OUT);
