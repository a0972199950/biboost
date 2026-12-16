// Playback performance check while ffmpeg captures the screen.
import { startXvfb, launch, sleep, VIDEO_URL, SCRATCH, DISPLAY, W, H } from "./common.mjs";
import { spawn, execSync } from "node:child_process";
import path from "node:path";
const extra = process.argv.slice(2);
const xvfb = await startXvfb();
const { ctx, page } = await launch(path.join(SCRATCH, "profile-perf"), extra);
const segs = new Set();
page.on("requestfinished", (r) => { const u = new URL(r.url()); if (/\.m4s$/.test(u.pathname)) segs.add(u.hostname.split(".")[0] + ":" + u.pathname.split("-").pop()); });
await page.goto(VIDEO_URL + "?t=3", { waitUntil: "domcontentloaded" });
if (process.env.PERF_FS) {
  await page.waitForFunction(() => { const v = document.querySelector("video"); return v && v.currentTime > 1 && !v.paused; }, null, { timeout: 60000 }).catch(() => {});
  await page.evaluate(() => { const s = document.querySelector(".bui-danmaku-switch-input"); if (s && s.checked) s.click(); });
  await page.mouse.move(W / 2, H / 2); await page.click(".bpx-player-ctrl-full").catch(() => {});
}
const ff = spawn("ffmpeg", ["-y", "-loglevel", "error", "-f", "x11grab", "-draw_mouse", "0", "-framerate", "30", "-video_size", `${W}x${H}`, "-i", DISPLAY, "-c:v", "libx264", "-preset", "ultrafast", "-crf", "18", "-t", "50", path.join(SCRATCH, "rec/perf.mkv")]);
const t0 = Date.now();
for (let i = 0; i < 10; i++) {
  await sleep(5000);
  const st = await page.evaluate(() => {
    const v = document.querySelector("video"); if (!v) return null;
    let end = 0; for (let i = 0; i < v.buffered.length; i++) if (v.buffered.start(i) <= v.currentTime + 0.5 && v.buffered.end(i) >= v.currentTime) end = v.buffered.end(i);
    const q = v.getVideoPlaybackQuality();
    return { ct: +v.currentTime.toFixed(1), buf: +(end ? end - v.currentTime : 0).toFixed(1), dropped: q.droppedVideoFrames, total: q.totalVideoFrames, w: v.videoWidth };
  });
  console.log(((Date.now() - t0) / 1000).toFixed(0) + "s", JSON.stringify(st));
  if (i === 5) console.log(execSync("top -bn1 | sed -n '3p;8,12p'").toString());
}
console.log("segs", [...segs].join(" "));
ff.kill("SIGINT"); await sleep(1500);
await ctx.close(); xvfb.kill();
