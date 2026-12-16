// Shared setup for the BiBoost demo recording: Xvfb, Chrome with the shipped extension, B站 login cookies, extension config.
import { createRequire } from "node:module";
const { chromium } = createRequire(import.meta.url)("playwright");
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export const SCRATCH = "/tmp/claude-0/s/460514373540/scratchpad";
export const EXT_DIR = path.join(SCRATCH, "ext/chrome");
export const COOKIE_FILE = path.join(SCRATCH, "bili/cookies.txt");
// capture / browser size (env REC_W, REC_H); B站 still streams 4K regardless
export const W = Number(process.env.REC_W || 1920), H = Number(process.env.REC_H || 1080);
// codec forced for the B站 player: "avc" (default) or "av1"
export const CODEC = process.env.REC_CODEC || "avc";
export const DISPLAY = ":99";

// initial node = cosov (fast, stable here); the mock "kills" it. Rescue candidates after it: two slow/unresponsive
// mainland nodes, then the fast Akamai node. The demo copy of the extension carries one fix (speed test sends a Range
// header; without it Akamai answers 403 and can never be picked) — see ext/chrome/main-hook.js measureHost.
// env REC_NODES: comma-separated list, first = initial node (the one the mock kills), rest = rescue candidates in order
export const CANDIDATES = (process.env.REC_NODES || "upos-sz-mirrorcosov.bilivideo.com,upos-sz-mirrorcos.bilivideo.com,upos-sz-mirrorali.bilivideo.com,upos-hz-mirrorakam.akamaized.net").split(",");
export const NODE_A = CANDIDATES[0];
export const VIDEO_URL = process.env.REC_VIDEO || "https://www.bilibili.com/video/BV1hdCRzvEzQ/";

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function startXvfb() {
  const x = spawn("Xvfb", [DISPLAY, "-screen", "0", `${W}x${H}x24`, "-nolisten", "tcp"], { stdio: "ignore" });
  await sleep(1000);
  return x;
}

function readCookies() {
  return fs.readFileSync(COOKIE_FILE, "utf8").split("\n")
    .filter((l) => l.trim() && (!l.startsWith("#") || l.startsWith("#HttpOnly_")))
    .map((l) => {
      const httpOnly = l.startsWith("#HttpOnly_");
      const [domain, , p, secure, expires, name, value] = (httpOnly ? l.slice(10) : l).split("\t");
      return { name, value, domain, path: p, secure: secure === "TRUE", httpOnly, expires: Number(expires) || -1 };
    });
}

export async function launch(userDataDir, extraArgs = []) {
  fs.rmSync(userDataDir, { recursive: true, force: true });
  // no Translate bubble over the Chinese page (the feature flag alone does not hide it in fullscreen)
  fs.mkdirSync(path.join(userDataDir, "Default"), { recursive: true });
  fs.writeFileSync(path.join(userDataDir, "Default", "Preferences"), JSON.stringify({ translate: { enabled: false }, intl: { accept_languages: "zh-CN,zh,en-US,en" }, translate_blocked_languages: ["zh-CN", "zh", "en"] }));
  const ctx = await chromium.launchPersistentContext(userDataDir, {
    headless: false,
    viewport: null,
    env: { ...process.env, DISPLAY },
    ignoreDefaultArgs: ["--enable-automation", "--mute-audio"],
    args: [
      `--disable-extensions-except=${EXT_DIR}`,
      `--load-extension=${EXT_DIR}`,
      `--window-size=${W},${H}`, "--window-position=0,0", "--kiosk",
      "--autoplay-policy=no-user-gesture-required",
      "--disable-infobars", "--no-first-run", "--no-default-browser-check",
      "--lang=en-US", "--disable-features=Translate,TranslateUI",
      ...extraArgs,
    ],
  });
  // extension service worker
  let sw = ctx.serviceWorkers()[0];
  if (!sw) sw = await ctx.waitForEvent("serviceworker", { timeout: 15000 });
  await sleep(2500); // let onInstalled finish before we overwrite its defaults
  await sw.evaluate(async (c) => {
    await chrome.storage.local.set({
      enabled: true, videoEnabled: true, autoFallback: c.fb, showDebug: false,
      cdnMode: "custom", customHosts: c.hosts, cdnHost: c.a, autoSpeedHosts: c.hosts,
      installTestPending: false, countryAutoDone: true,
      // no server-delivered node list here (api.biboost.app not reachable): mark a list as present so the extension activates
      cdnListMeta: { v: 0, defaultHost: c.a, checkedAt: Date.now() },
    });
  }, { hosts: CANDIDATES, a: NODE_A, fb: !process.env.REC_FB_LATE });
  await ctx.addCookies([...readCookies(), { name: "CURRENT_QUALITY", value: "120", domain: ".bilibili.com", path: "/" }]);
  // close the welcome / onboarding tabs the extension may have opened
  for (const p of ctx.pages()) if (!p.url().startsWith("about:blank")) await p.close().catch(() => {});
  // recording machine has no GPU: make the B站 player pick H.264 (AV1/HEVC 4K60 software decode cannot keep up here)
  await ctx.addInitScript((codec) => {
    const no = (t) => (codec === "av1" ? /codecs="?(hev1|hvc1)/i : /codecs="?(av01|hev1|hvc1)/i).test(t || "");
    if (window.MediaSource) { const o = MediaSource.isTypeSupported.bind(MediaSource); MediaSource.isTypeSupported = (t) => (no(t) ? false : o(t)); }
    if (window.ManagedMediaSource) { const o2 = ManagedMediaSource.isTypeSupported.bind(ManagedMediaSource); ManagedMediaSource.isTypeSupported = (t) => (no(t) ? false : o2(t)); }
    const oc = HTMLMediaElement.prototype.canPlayType; HTMLMediaElement.prototype.canPlayType = function (t) { return no(t) ? "" : oc.call(this, t); };
  }, CODEC);
  // main-hook's unit-test seam: hands its internals to __BCS_TEST__.register if that exists before it runs
  await ctx.addInitScript(() => { if (window.top === window) globalThis.__BCS_TEST__ = { register: (name, api) => { if (name === "main-hook") window.__bbSeam = api; } }; });
  const page = ctx.pages()[0] || (await ctx.newPage());
  return { ctx, sw, page };
}
