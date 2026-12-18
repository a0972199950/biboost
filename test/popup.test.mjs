import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
import { createEnv, readSrc, readSrcJson, plain, closeAll, testKey, SRC, CDN_FIXTURE, CDN_DEFAULT_HOST } from "./helpers/load.mjs";
import { signJws } from "../scripts/lib/jws.mjs";

const CDN = CDN_FIXTURE; // 測試用假清單（test/fixtures/cdn-list.json），helpers 預設已經簽章放進 storage
const DEFAULT_HOST = CDN_DEFAULT_HOST; // = 清單 OTHER 的第一個
const ZONE_API = "https://api.bilibili.com/x/web-interface/zone";
function nodesOf(code) { return CDN.countries.find((c) => c.code === code).nodes; }

// Boots popup.html with the given storage; `zone` is what the bilibili zone API answers (null = network error)
async function boot(storage = {}, { zone = null, uiLanguage } = {}) {
  const env = createEnv({ htmlFile: "popup.html", storage: { zoneCheckedAt: Date.now(), countryAutoDone: true, ...storage }, uiLanguage });
  env.fetchHandler = (url) => {
    if (url === ZONE_API && zone) return { ok: true, status: 200, json: () => Promise.resolve(zone) };
    throw new TypeError("Failed to fetch");
  };
  ["theme.js", "i18n.js", "common.js", "lottery-text.js", "features.js", "cdn-list.js", "popup.js"].forEach((f) => env.load(f));
  await env.settle(20);
  return env;
}
function zoneOf(dial) { return { code: 0, data: { addr: "1.2.3.4", isp: "ISP", province: "", country: "X", country_code: String(dial) } }; }

describe("pure helpers", () => {
  let env, p;
  before(async () => {
    env = await boot(); p = env.internals("popup");
    // 節點清單是非同步載入的（驗章）：機器忙的時候 20 ms 不夠，等到清單進來（最多 3 秒），不然下面查國家／節點名稱的會偶發失敗
    for (let i = 0; i < 300 && !p.state().cdnCountries.length; i++) await env.settle(10);
  });
  after(() => env.close());

  test("normHost", () => {
    assert.equal(p.normHost("https://a.b.com/path?x=1#f"), "a.b.com");
    assert.equal(p.normHost("HTTP://A.B.COM:8080/"), "a.b.com:8080");
    assert.equal(p.normHost("  A.B.COM  "), "a.b.com");
    assert.equal(p.normHost("a.b.com/path"), "a.b.com");
    assert.equal(p.normHost("//a.b.com?x"), "a.b.com");
    assert.equal(p.normHost("nodot"), "");
    assert.equal(p.normHost(""), "");
    assert.equal(p.normHost(null), "");
    assert.equal(p.normHost("bad host.com"), "");
    assert.equal(p.normHost("a.b.com:x"), "");
  });
  test("parseVer / cmpVer", () => {
    assert.deepEqual(plain(p.parseVer("1.2.3")), [1, 2, 3]);
    assert.equal(p.parseVer("1.2"), null);
    assert.equal(p.parseVer(undefined), null);
    assert.ok(p.cmpVer("1.2.3", "1.2.10") < 0, "numeric, not lexicographic");
    assert.ok(p.cmpVer("2.0.0", "1.9.9") > 0);
    assert.equal(p.cmpVer("1.2.3", "1.2.3"), 0);
    assert.ok(Number.isNaN(p.cmpVer("x", "1.0.0")));
  });
  test("localized / changelogText fall back to en then zh_TW", () => {
    assert.equal(p.uiLangCode(), "en");
    assert.equal(p.localized({ en: "E", zh_TW: "T" }), "E");
    assert.equal(p.localized({ zh_TW: "T" }), "T");
    assert.equal(p.localized(null), "");
    assert.equal(p.changelogText({ text: { ja: "J", en: "E" } }), "E");
    assert.equal(p.changelogText({}), "");
  });
  test("clampLimit", () => {
    const f = { key: "stVideoMb", min: 1, max: 100 };
    assert.equal(p.clampLimit(f, "abc"), p.DEFAULTS.stVideoMb);
    assert.equal(p.clampLimit(f, 0), p.DEFAULTS.stVideoMb);
    assert.equal(p.clampLimit(f, 500), 100);
    assert.equal(p.clampLimit(f, 0.4), p.DEFAULTS.stVideoMb, "rounds to 0 → default");
    assert.equal(p.clampLimit(f, 3.7), 4);
    assert.equal(p.clampLimit(f, "50"), 50);
  });
  test("inferPreset matches the preset table, otherwise custom", () => {
    p.setState({ limits: { stVideoMb: 4, stVideoSec: 3, stLiveRuns: 3, stLiveSec: 8 } });
    assert.equal(p.inferPreset("video"), "fast");
    assert.equal(p.inferPreset("live"), "medium");
    p.setState({ limits: { stVideoMb: 9, stVideoSec: 5, stLiveRuns: 5, stLiveSec: 15 } });
    assert.equal(p.inferPreset("video"), "custom");
    assert.equal(p.inferPreset("live"), "accurate");
  });
  test("country lookups", () => {
    assert.equal(p.findCountry("TW").dial, 886);
    assert.equal(p.findCountry("ZZ"), null);
    assert.equal(p.validCountry("ALL"), true);
    assert.equal(p.validCountry("TW"), true);
    assert.equal(p.validCountry("XX"), false);
    assert.deepEqual(plain(p.countryHosts("TW")), nodesOf("TW"));
    assert.deepEqual(plain(p.countryHosts("ZZ")), []);
    const all = p.countryHosts("ALL");
    assert.equal(all.length, CDN.options.length - 1);
    assert.equal(all.includes("backup"), false);
  });
  test("visibleCdnOptions: list mode appends backup, custom mode marks unknown hosts", () => {
    p.setState({ cdnMode: "list", countrySel: "SG" });
    const list = p.visibleCdnOptions();
    assert.equal(list[list.length - 1].value, "backup");
    assert.deepEqual(plain(list.slice(0, -1).map((o) => o.value)), nodesOf("SG"));
    p.setState({ cdnMode: "custom", customHosts: [DEFAULT_HOST, "my.own.host"] });
    const custom = p.visibleCdnOptions();
    assert.equal(custom.length, 2);
    assert.equal(custom[0].unknown, undefined);
    assert.equal(custom[1].unknown, true);
    assert.equal(custom[1].name, "my.own.host");
    assert.deepEqual(plain(p.activeHosts()), [DEFAULT_HOST, "my.own.host"]);
    p.setState({ cdnMode: "list", countrySel: "TW", customHosts: [] });
  });
  test("cdnDisplayName", () => {
    assert.equal(p.cdnDisplayName({ name: "08ct", pool: "hw-biliv6" }), "08ct (" + CDN.pools["hw-biliv6"].en + ")");
    assert.equal(p.cdnDisplayName({ name: "x", note: "n" }), "x (n)");
    assert.equal(p.cdnDisplayName({ name: "x" }), "x");
  });
  test("withSaved / sortedKeys", () => {
    p.setState({ sortOn: false, speedOrder: { video: ["b", "a"], live: [] } });
    assert.deepEqual(plain(p.sortedKeys("video", ["a", "b", "c"], () => 1)), ["a", "b", "c"], "sorting off → untouched copy");
    assert.deepEqual(plain(p.withSaved("video", ["a", "b", "c"])), ["b", "a", "c"], "saved order first, new keys appended");
    p.setState({ sortOn: true });
    const score = { a: 10, b: 5, c: null, d: -Infinity, e: 7 };
    assert.deepEqual(plain(p.sortedKeys("video", ["a", "b", "c", "d", "e"], (k) => score[k])), ["a", "e", "b", "c", "d"]);
    p.setState({ sortOn: false, speedOrder: { video: [], live: [] } });
  });
  test("qualityTier thresholds", () => {
    assert.equal(p.qualityTier(13e6).key, "stQuality8k");
    assert.equal(p.qualityTier(100e6 / 8).key, "stQuality8k");
    assert.equal(p.qualityTier(4e6).key, "stQuality4k");
    assert.equal(p.qualityTier(1e6).key, "stQuality1080");
    assert.equal(p.qualityTier(0.5e6).key, "stQuality720");
    assert.equal(p.qualityTier(1e5).key, "stQualityLow");
  });
  test("durationText / withUtm", () => {
    assert.equal(p.durationText(3725), "1 h 2 min 5 s");
    assert.equal(p.withUtm("https://x/", "rate"), "https://x/?utm_source=extension&utm_medium=referral&utm_campaign=rate&utm_content=en");
    assert.equal(p.withUtm("https://x/?a=1", "rate"), "https://x/?a=1&utm_source=extension&utm_medium=referral&utm_campaign=rate&utm_content=en");
  });
  test("setRichText builds <b> nodes without innerHTML", () => {
    const el = env.document.createElement("p");
    p.setRichText(el, "a <b>b</b> c <b>d</b>");
    assert.equal(el.innerHTML, "a <b>b</b> c <b>d</b>");
    p.setRichText(el, "<script>x</script>");
    assert.equal(el.innerHTML, "&lt;script&gt;x&lt;/script&gt;");
  });
  test("countryByDial: shared dial codes resolve to the first listed country (+7 → RU, +1 → US)", () => {
    assert.equal(p.countryByDial(886), "TW");
    assert.equal(p.countryByDial(7), "RU");
    assert.equal(p.countryByDial(1), "US");
    assert.equal(p.countryByDial(999), "");
    assert.equal(p.countryByDial(NaN), "");
  });
  test("shared helpers from common.js", () => {
    assert.equal(p.t("popupTitle"), env.chrome.i18n.getMessage("popupTitle"));
    assert.equal(p.t("no-such-key"), "no-such-key");
    assert.equal(env.window.uiLangTag(), "en");
    assert.equal(env.window.shortHost("upos-sz-mirror08ct.bilivideo.com"), "upos-sz-mirror08ct");
    assert.equal(env.window.shortHost("d1--ov-gotcha07.bilivideo.cn"), "d1--ov-gotcha07");
    assert.equal(env.window.shortHost(undefined), "");
    assert.equal(env.window.spdText(0), "-");
    assert.equal(env.window.spdText(1048576 * 1.5), "1.5 MB/s");
    assert.equal(env.window.spdText(1024 * 300, true), "300 kB/s (idle)");
    assert.equal(env.window.qnText(null), "-");
    assert.equal(env.window.qnText(120), "4K (120)");
    assert.equal(env.window.qnText(7), "7");
    assert.equal(env.window.pickLang({ ja: "j", en: "e" }, "ja"), "j");
    assert.equal(env.window.pickLang({ ja: "j", en: "e" }), "e");
    assert.equal(env.window.pickLang({ "zh-TW": "t" }), "t");
    assert.equal(env.window.pickLang(null), "");
  });
  test("detectCountry maps the zone dial code onto the country list", async () => {
    for (const [dial, code] of [[886, "TW"], [65, "SG"], [1, "US"], [7, "RU"], [999, ""]]) {
      env.fetchHandler = () => ({ json: () => Promise.resolve(zoneOf(dial)) });
      assert.equal(await p.detectCountry(), code, "dial " + dial);
    }
    assert.equal(env.storage.detectedIp, "1.2.3.4");
    assert.equal(env.storage.detectedIsp, "ISP");
    env.fetchHandler = () => ({ json: () => Promise.resolve({ code: -1 }) });
    assert.equal(await p.detectCountry(), null, "API error → null (retry next time)");
    env.fetchHandler = () => { throw new TypeError("Failed to fetch"); };
    assert.equal(await p.detectCountry(), null);
  });
});

describe("uiLangCode", () => {
  for (const [lang, code] of [["zh-TW", "zhtw"], ["zh-HK", "zhhk"], ["zh-MO", "zhhk"], ["zh-CN", "zhcn"], ["zh", "zhtw"], ["ja", "ja"], ["ko-KR", "ko"], ["en-US", "en"], ["fr", "en"]]) {
    test(lang + " → " + code, async () => {
      const env = await boot({}, { uiLanguage: lang });
      assert.equal(env.internals("popup").uiLangCode(), code);
      env.close();
    });
  }
});

describe("Cantonese (zh_HK) auto-detect", () => {
  test("browser UI zh-HK → uiAutoLang zh_HK, data keys fall back to zh_TW", async () => {
    const env = await boot({}, { uiLanguage: "zh-HK" });
    assert.equal(env.window.uiAutoLang, "zh_HK");
    assert.equal(env.window.uiLangTag(), "zh-TW");
    assert.equal(env.internals("popup").localized({ zh_TW: "T", en: "E" }), "T");
    env.close();
  });
  test("non-Chinese UI stays with chrome.i18n", async () => {
    const env = await boot({}, { uiLanguage: "en-US" });
    assert.equal(env.window.uiAutoLang, null);
    env.close();
  });
});

describe("settings migration on load", () => {
  test("legacy cdnHost 'base' becomes videoEnabled=false", async () => {
    const env = await boot({ cdnHost: "base", cdnMode: "list" });
    assert.equal(env.storage.videoEnabled, false);
    assert.equal(env.storage.cdnHost, DEFAULT_HOST);
    assert.equal(env.internals("popup").state().videoOn, false);
    assert.equal(env.internals("popup").els.modeOff.checked, true);
    env.close();
  });
  test("sort by speed is on unless the user turned it off", async () => {
    const env = await boot({ cdnMode: "list", cdnHost: DEFAULT_HOST });
    assert.equal(env.window.document.getElementById("sortBySpeed").checked, true);
    env.close();
    const env2 = await boot({ cdnMode: "list", cdnHost: DEFAULT_HOST, sortBySpeed: false });
    assert.equal(env2.window.document.getElementById("sortBySpeed").checked, false);
    env2.close();
  });
  test("removed hosts fall back to the default", async () => {
    const env = await boot({ cdnHost: "upos-sz-mirrorhwov.bilivideo.com", cdnMode: "list" });
    assert.equal(env.storage.cdnHost, DEFAULT_HOST);
    env.close();
  });
  test("pre-1.6 settings: a hand-typed host moves into the custom list", async () => {
    const env = await boot({ cdnHost: "my.custom.host" });
    assert.equal(env.storage.cdnMode, "custom");
    assert.deepEqual(env.storage.customHosts, ["my.custom.host"]);
    assert.equal(env.internals("popup").state().cdnMode, "custom");
    assert.equal(env.internals("popup").els.modeCustom.checked, true);
    env.close();
  });
  test("pre-1.6 settings: a known host stays in list mode", async () => {
    const env = await boot({ cdnHost: DEFAULT_HOST });
    assert.equal(env.storage.cdnMode, "list");
    assert.deepEqual(env.storage.customHosts, []);
    env.close();
  });
  test("custom mode whose current host is no longer in the list uses the first entry", async () => {
    const env = await boot({ cdnMode: "custom", customHosts: ["x.y.com"], cdnHost: "gone.host" });
    assert.equal(env.storage.cdnHost, "x.y.com");
    env.close();
  });
  test("unknown cdnCountry falls back to Other regions", async () => {
    const env = await boot({ cdnCountry: "XX", cdnMode: "list", cdnHost: DEFAULT_HOST });
    assert.equal(env.internals("popup").state().countrySel, "OTHER");
    env.close();
  });
});

describe("automatic country selection (first run)", () => {
  test("picks the detected country's first node", async () => {
    const env = await boot({ countryAutoDone: false, cdnMode: "list", cdnHost: DEFAULT_HOST }, { zone: zoneOf(65) });
    assert.equal(env.storage.countryAutoDone, true);
    assert.equal(env.storage.cdnCountry, "SG");
    assert.equal(env.storage.detectedCountry, "SG");
    assert.equal(env.storage.cdnHost, nodesOf("SG")[0]);
    assert.deepEqual(env.storage.autoSpeedHosts, nodesOf("SG"));
    assert.equal("installTestPending" in env.storage, false, "only a fresh install (background.js) arms the optimization");
    const s = env.internals("popup").state();
    assert.equal(s.countrySel, "SG");
    assert.equal(s.detectedCountry, "SG");
    assert.equal(s.currentCdnHost, nodesOf("SG")[0]);
    env.close();
  });
  test("unknown dial → Other regions with no 'you are here' country", async () => {
    const env = await boot({ countryAutoDone: false, cdnMode: "list", cdnHost: DEFAULT_HOST }, { zone: zoneOf(999) });
    assert.equal(env.storage.cdnCountry, "OTHER");
    assert.equal(env.storage.cdnHost, nodesOf("OTHER")[0]);
    assert.equal(env.storage.detectedCountry, "");
    assert.equal(env.storage.countryAutoDone, true);
    env.close();
  });
  test("API failure leaves everything untouched so it retries next time", async () => {
    const env = await boot({ countryAutoDone: false, cdnMode: "list", cdnHost: DEFAULT_HOST });
    assert.equal(env.storage.countryAutoDone, false);
    assert.equal("cdnCountry" in env.storage, false);
    env.close();
  });
  test("custom-list users keep their node", async () => {
    const env = await boot({ countryAutoDone: false, cdnMode: "custom", customHosts: ["x.y.com"], cdnHost: "x.y.com" }, { zone: zoneOf(65) });
    assert.equal(env.storage.cdnCountry, "SG");
    assert.equal(env.storage.cdnHost, "x.y.com");
    env.close();
  });
  test("already done → no zone lookup", async () => {
    const env = await boot({ countryAutoDone: true, cdnCountry: "JP", cdnMode: "list", cdnHost: DEFAULT_HOST }, { zone: zoneOf(65) });
    assert.equal(env.storage.cdnCountry, "JP");
    assert.equal(env.fetchCalls.some((c) => c.url === ZONE_API), false);
    env.close();
  });
  test("stale zone info refreshes only the 'you are here' marker", async () => {
    const env = await boot({ countryAutoDone: true, cdnCountry: "JP", detectedCountry: "JP", zoneCheckedAt: 0, cdnMode: "list", cdnHost: DEFAULT_HOST }, { zone: zoneOf(65) });
    assert.equal(env.storage.cdnCountry, "JP");
    assert.equal(env.storage.detectedCountry, "SG");
    assert.equal(env.internals("popup").state().detectedCountry, "SG");
    env.close();
  });
});

describe("user actions", () => {
  test("\"all countries\" makes the rescue test the OTHER list (not an empty list)", async () => {
    const env = await boot({ cdnMode: "list", cdnHost: DEFAULT_HOST, cdnCountry: "TW" });
    const p = env.internals("popup");
    p.els.countrySelect.value = "ALL";
    p.els.countrySelect.dispatchEvent(new env.window.Event("change"));
    assert.equal(env.storage.cdnCountry, "ALL");
    assert.deepEqual(env.storage.autoSpeedHosts, nodesOf("OTHER"));
    env.close();
  });
  test("the optimizing overlay shows only for the install test, never for a stall rescue", async () => {
    const env = await boot({});
    const p = env.internals("popup");
    const el = env.window.document.getElementById("optimizing");
    p.renderOptimizing({ running: true, reason: "stall", total: 5, done: 2 });
    assert.equal(el.classList.contains("show"), false);
    p.renderOptimizing({ running: true, reason: "install", total: 5, done: 2 });
    assert.equal(el.classList.contains("show"), true);
    env.close();
  });
  test("the optimizing overlay has no stop button any more", async () => {
    const env = await boot({});
    assert.equal(env.window.document.getElementById("optStop"), null);
    env.close();
  });
  test("changing the country switches to its first node and resets speed order", async () => {
    const env = await boot({ cdnMode: "list", cdnHost: DEFAULT_HOST, cdnCountry: "TW", sortBySpeed: true, speedOrder: { video: ["a"], live: [] } });
    const p = env.internals("popup");
    p.els.countrySelect.value = "HK";
    p.els.countrySelect.dispatchEvent(new env.window.Event("change"));
    assert.equal(env.storage.cdnCountry, "HK");
    assert.equal(env.storage.cdnHost, nodesOf("HK")[0]);
    assert.equal(env.storage.countryAutoDone, true);
    assert.deepEqual(env.storage.autoSpeedHosts, nodesOf("HK"));
    assert.deepEqual(env.storage.speedOrder, { video: [], live: [] });
    assert.equal(p.state().countrySel, "HK");
    assert.ok(env.runtimeMessages.some((m) => m.type === "CDN_SWITCHER_JOURNAL" && m.entry.k === "ui.country"));
    env.close();
  });
  test("picking a node in the dropdown saves it", async () => {
    const env = await boot({ cdnMode: "list", cdnHost: DEFAULT_HOST, cdnCountry: "TW" });
    const p = env.internals("popup");
    const target = nodesOf("TW")[1];
    const row = Array.from(p.els.cdnSelectList.children).find((r) => r.bbValue === target);
    row.click();
    assert.equal(env.storage.cdnHost, target);
    assert.equal(env.storage.videoEnabled, true);
    assert.equal(p.state().currentCdnHost, target);
    env.close();
  });
  test("adding custom hosts: normalization, duplicates, multi-paste, first one becomes current", async () => {
    const env = await boot({ cdnMode: "custom", customHosts: [], cdnHost: DEFAULT_HOST });
    const p = env.internals("popup");
    // a single-line input swallows newlines, so multi-line text arrives through the paste handler
    const paste = new env.window.Event("paste", { cancelable: true });
    paste.clipboardData = { getData: () => "https://A.example.com/x, b.example.com\nbad, a.example.com" };
    p.els.customHost.dispatchEvent(paste);
    assert.equal(paste.defaultPrevented, true);
    assert.deepEqual(env.storage.customHosts, ["a.example.com", "b.example.com"]);
    assert.equal(env.storage.cdnHost, "a.example.com", "list was empty → first added host is used");
    assert.equal(p.els.customHost.value, "");
    p.els.customHost.value = "a.example.com";
    p.els.customAddBtn.click();
    assert.equal(p.els.customHint.textContent, p.t("customHintDup"));
    p.els.customHost.value = "nodot";
    p.els.customAddBtn.click();
    assert.equal(p.els.customHint.textContent, p.t("customHintInvalid"));
    env.close();
  });
  test("removing the current custom host moves to the next; removing the last one returns to the country list", async () => {
    const env = await boot({ cdnMode: "custom", customHosts: ["a.example.com", "b.example.com"], cdnHost: "a.example.com", cdnCountry: "TW" });
    const p = env.internals("popup");
    const rowOf = (h) => Array.from(p.els.cdnSelectList.children).find((r) => r.bbValue === h);
    // 使用者自己輸入的節點沒有名稱：照輸入的內容顯示
    assert.equal(rowOf("a.example.com").querySelector(".cdnOptName").textContent, "a.example.com");
    rowOf("a.example.com").querySelector(".cdnOptDel").click();
    assert.deepEqual(env.storage.customHosts, ["b.example.com"]);
    assert.equal(env.storage.cdnHost, "b.example.com");
    rowOf("b.example.com").querySelector(".cdnOptDel").click();
    assert.deepEqual(env.storage.customHosts, []);
    assert.equal(env.storage.cdnMode, "list");
    assert.equal(env.storage.cdnHost, nodesOf("TW")[0]);
    assert.equal(p.state().cdnMode, "list");
    env.close();
  });
  test("mode radio: off → videoEnabled false; back to list keeps the node", async () => {
    const env = await boot({ cdnMode: "list", cdnHost: nodesOf("TW")[1], cdnCountry: "TW" });
    const p = env.internals("popup");
    p.els.modeOff.checked = true;
    p.els.modeOff.dispatchEvent(new env.window.Event("change"));
    assert.equal(env.storage.videoEnabled, false);
    assert.equal(p.state().videoOn, false);
    p.els.modeList.checked = true;
    p.els.modeList.dispatchEvent(new env.window.Event("change"));
    assert.equal(env.storage.videoEnabled, true);
    assert.equal(env.storage.cdnHost, nodesOf("TW")[1]);
    env.close();
  });
  test("live route selection", async () => {
    const env = await boot({});
    const p = env.internals("popup");
    p.els.liveSelectList.children[2].click(); // cn
    assert.equal(env.storage.liveRoute, "cn");
    assert.equal(env.storage.liveEnabled, true);
    assert.equal(p.state().liveRouteSel, "cn");
    p.els.liveModeOff.checked = true;
    p.els.liveModeOff.dispatchEvent(new env.window.Event("change"));
    assert.equal(env.storage.liveEnabled, false);
    env.close();
  });
  test("speed-test limits clamp on input and presets fill the numbers", async () => {
    const env = await boot({});
    const p = env.internals("popup");
    const sel = env.document.getElementById("stVideoPreset");
    sel.value = "custom";
    sel.dispatchEvent(new env.window.Event("change"));
    const mb = env.document.getElementById("stVideoMb");
    mb.value = "500";
    mb.dispatchEvent(new env.window.Event("input"));
    assert.equal(env.storage.stVideoMb, 100);
    mb.dispatchEvent(new env.window.Event("change"));
    assert.equal(mb.value, "100");
    sel.value = "accurate";
    sel.dispatchEvent(new env.window.Event("change"));
    assert.equal(env.storage.stVideoMb, 25);
    assert.equal(env.storage.stVideoSec, 10);
    assert.equal(env.storage.stVideoPreset, "accurate");
    assert.equal(mb.disabled, true);
    assert.equal(p.state().presets.video, "accurate");
    env.close();
  });
  test("storage changes from elsewhere (speed test import) update the custom list", async () => {
    const env = await boot({ cdnMode: "custom", customHosts: ["a.example.com"], cdnHost: "a.example.com" });
    const p = env.internals("popup");
    env.chrome.storage.local.set({ customHosts: ["b.example.com", "c.example.com"] });
    assert.deepEqual(plain(p.state().customHosts), ["b.example.com", "c.example.com"]);
    assert.equal(env.storage.cdnHost, "b.example.com", "old current host vanished → first in the new list");
    env.close();
  });
});

describe("announcement bar filtering", () => {
  let env, a, now;
  const lottery = (over) => ({ id: 1, type: "lottery", lottery: { country: "TW", startsAt: now - 1000, endsAt: now + 1e6, title: "T", prize: { amount: 200, currency: "TWD", giftCards: ["A"] }, winners: 1, startDate: "2026-10-01", endDate: "2026-10-30", drawBy: "2026-11-06", ...over } });
  before(async () => { env = await boot(); a = env.internals("popup-announcement"); now = Date.now(); });
  after(() => env.close());

  function ids(state) {
    a.setState({ items: [lottery(), { id: 2, type: "html", title: { en: "Hello" }, countries: ["SG"] }, { id: 3, type: "html", title: { en: "Global" }, prefix: { en: "P" }, countries: [] }, { id: 4, type: "html", title: {}, countries: [] }], country: "", dismissed: {}, showAll: false, ...state });
    return plain(a.visibleAnnouncements().map((x) => x.id));
  }
  test("by country", () => {
    assert.deepEqual(ids({ country: "TW" }), [1, 3]);
    assert.deepEqual(ids({ country: "SG" }), [2, 3]);
    assert.deepEqual(ids({ country: "" }), [3], "unknown country sees only global announcements");
  });
  test("showAll ignores the country", () => {
    assert.deepEqual(ids({ showAll: true }), [1, 2, 3]);
  });
  test("dismissed until a future time hides; expired dismissal shows again", () => {
    assert.deepEqual(ids({ country: "TW", dismissed: { 3: now + 1000 } }), [1]);
    assert.deepEqual(ids({ country: "TW", dismissed: { 3: now - 1000 } }), [1, 3]);
  });
  test("lottery outside its period is hidden", () => {
    a.setState({ items: [lottery({ endsAt: now - 1 })], country: "TW", dismissed: {}, showAll: false });
    assert.equal(a.visibleAnnouncements().length, 0);
    a.setState({ items: [lottery({ startsAt: now + 1e6 })], country: "TW" });
    assert.equal(a.visibleAnnouncements().length, 0);
  });
  test("lottery text comes from LotteryText; html uses prefix + title", () => {
    ids({ country: "TW" });
    const out = a.visibleAnnouncements();
    assert.equal(out[0].label, "NT$200 draw:");
    assert.equal(out[0].text, "T");
    assert.equal(out[1].label, "P");
    assert.equal(out[1].text, "Global");
  });
  // 公告改版（2026-11-21）：後台手動新增的公告有自己的期間、前綴、標題、國家；問卷公告
  test("announcements with their own period: own prefix/title/countries; a finished lottery still shows", () => {
    const own = { startsAt: now - 1000, endsAt: null };
    a.setState({ items: [
      { ...lottery({ endsAt: now - 1 }), id: 11, ...own, prefix: { en: "Draw:" }, title: { en: "Mine" }, countries: ["SG"] },
      { ...lottery(), id: 12, ...own, prefix: null, title: null, countries: null },
      { id: 13, type: "survey", surveyId: "sample-survey", ...own, prefix: { en: "Survey:" }, title: { en: "Tell us" }, countries: null },
      { id: 14, type: "survey", surveyId: "x", ...own, title: { en: "TW only" }, countries: ["TW"] },
      { id: 15, type: "html", title: { en: "Later" }, startsAt: now + 1e6, endsAt: null },
      { id: 16, type: "html", title: { en: "Over" }, startsAt: null, endsAt: now - 1 },
      { id: 17, type: "survey", ...own, title: { en: "no id" } },
      { id: 18, type: "weird", title: { en: "?" } },
    ], country: "SG", dismissed: {}, showAll: false });
    const out = plain(a.visibleAnnouncements());
    assert.deepEqual(out.map((x) => x.id), [11, 12, 13]);
    assert.deepEqual([out[0].label, out[0].text], ["Draw:", "Mine"], "own prefix/title, even after the lottery ended");
    assert.equal(out[1].label, "NT$200 draw:", "no own title → composed from the lottery data");
    assert.deepEqual([out[2].label, out[2].text, out[2].survey], ["Survey:", "Tell us", "sample-survey"]);
  });
  test("clicking a survey announcement opens the survey window; others open the announcement window", async () => {
    a.setState({ items: [{ id: 13, type: "survey", surveyId: "sample-survey", startsAt: now - 1, endsAt: null, title: { en: "Tell us" }, countries: null }], country: "SG", dismissed: {}, showAll: false });
    a.render();
    let closes = 0;
    const realClose = env.window.close;
    env.window.close = () => { closes++; }; // popup 開完視窗就關自己；這裡不讓它真的關（後面還要點），測完還原
    const before = env.runtimeMessages.length;
    env.document.querySelector("#lotteryStack .lotteryCard.front .lotteryMain").click();
    const msgs = plain(env.runtimeMessages.slice(before));
    assert.deepEqual(msgs, [{ type: "CDN_SWITCHER_OPEN_SURVEY_WINDOW", surveyId: "sample-survey" }]);
    a.setState({ items: [{ id: 2, type: "html", title: { en: "Hello" }, countries: null }] });
    a.render();
    const mid = env.runtimeMessages.length;
    env.document.querySelector("#lotteryStack .lotteryCard.front .lotteryMain").click();
    assert.deepEqual(plain(env.runtimeMessages.slice(mid)), [{ type: "CDN_SWITCHER_OPEN_ANNOUNCEMENT_WINDOW", id: 2 }]);
    env.window.close = realClose;
    assert.equal(closes, 2);
  });
  test("storage detectedCountry change re-filters", () => {
    ids({ country: "" });
    a.render();
    assert.equal(a.shown().length, 1);
    env.chrome.storage.local.set({ detectedCountry: "SG" });
    assert.equal(a.shown().length, 2);
  });
});

describe("donate button", () => {
  const CHROME_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/153.0.0.0 Safari/537.36";
  const FEATURES_API = "https://api.biboost.app/v1/features";
  let key;
  before(async () => { key = await testKey(); });
  // jsdom 的 User-Agent 會被 detectBrowser 當成 Safari；這裡先換成指定瀏覽器的再載入 popup。
  // features：GET /v1/features 簽章裡的 features（null＝連不上）；storage：預先放進 storage.local 的東西
  async function bootAs(ua, { features = null, storage = {}, uiLanguage, devBuild = false } = {}) {
    const jws = features && await signJws({ iat: 1, features }, key.priv, "t1");
    const env = createEnv({ htmlFile: "popup.html", uiLanguage, devBuild, storage: { zoneCheckedAt: Date.now(), countryAutoDone: true, ...storage } });
    Object.defineProperty(env.window.navigator, "userAgent", { value: ua, configurable: true });
    env.fetchHandler = (url) => {
      if (url === FEATURES_API && jws) return { ok: true, status: 200, json: () => Promise.resolve({ ok: true, jws }) };
      throw new TypeError("Failed to fetch");
    };
    ["theme.js", "i18n.js", "common.js", "lottery-text.js", "features.js", "cdn-list.js"].forEach((f) => env.load(f));
    env.window.BBFeatures.PUBLIC_KEYS.t1 = key.pub;
    env.load("popup.js");
    await env.settle(40);
    return env;
  }
  test("shown next to the 5-star button in Chrome", async () => {
    const env = await bootAs(CHROME_UA);
    const btn = env.document.getElementById("donateBtn");
    assert.equal(btn.style.display, "");
    assert.notEqual(btn.parentNode.style.display, "none");
    env.close();
  });
  test("hidden once the admin pauses donations, and the signed answer is cached", async () => {
    const env = await bootAs(CHROME_UA, { features: { donate: { enabled: false } } });
    const btn = env.document.getElementById("donateBtn");
    assert.equal(btn.style.display, "none");
    assert.equal(btn.parentNode.style.display, "", "the 5-star button keeps the row");
    assert.equal(env.storage.featureFlags.api, "https://api.biboost.app");
    assert.match(env.storage.featureFlags.jws, /^[\w-]+\.[\w-]+\.[\w-]+$/);
    env.close();
  });
  test("a cached pause hides the button at once, and the popup asks again every time", async () => {
    const first = await bootAs(CHROME_UA, { features: { donate: { enabled: false } } });
    const cached = first.storage.featureFlags;
    first.close();
    const env = await bootAs(CHROME_UA, { storage: { featureFlags: cached } });
    assert.equal(env.document.getElementById("donateBtn").style.display, "none", "API down: the last verified answer stays");
    assert.ok(env.fetchCalls.some((c) => c.url === FEATURES_API));
    env.close();
  });
  test("a tampered cache is ignored (back to the default: shown)", async () => {
    const first = await bootAs(CHROME_UA, { features: { donate: { enabled: true } } });
    const [h, , sig] = first.storage.featureFlags.jws.split(".");
    first.close();
    const forged = Buffer.from(JSON.stringify({ iat: 2, features: { donate: { enabled: false } } })).toString("base64url");
    const env = await bootAs(CHROME_UA, { storage: { featureFlags: { api: "https://api.biboost.app", jws: [h, forged, sig].join(".") } } });
    assert.equal(env.document.getElementById("donateBtn").style.display, "");
    env.close();
  });
  test("stays visible when the API is down (default on), and drops the old 2.9 cache", async () => {
    const env = await bootAs(CHROME_UA, { storage: { donateConfig: { api: "https://api.biboost.app", at: Date.now(), enabled: false } } });
    assert.ok(env.fetchCalls.some((c) => c.url === FEATURES_API));
    assert.equal(env.document.getElementById("donateBtn").style.display, "");
    assert.equal(env.storage.donateConfig, undefined);
    env.close();
  });
  // 按下去：新分頁開網站的贊助頁（擴充裡沒有自己的贊助頁了），帶 popup 的語言，popup 關掉
  async function clickDonate(env) {
    let closes = 0;
    const realClose = env.window.close;
    env.window.close = () => { closes++; }; // popup 開完分頁就關自己；這裡只計次，點完還原（env.close() 要用真的 close，不然 jsdom 的計時器會讓測試不結束）
    const before = env.createdTabs.length;
    env.document.getElementById("donateBtn").click();
    await env.settle(0); // 先問 bbIsDevBuild（Promise）才開分頁
    env.window.close = realClose;
    return { tabs: plain(env.createdTabs.slice(before)), closes };
  }
  test("opens the website's donate page in a new tab, in the popup's language", async () => {
    const env = await bootAs(CHROME_UA);
    assert.deepEqual(await clickDonate(env), { tabs: [{ url: "https://biboost.app/donate?lang=en" }], closes: 1 });
    env.close();
  });
  test("a development build opens the local website instead of the live payments", async () => {
    const env = await bootAs(CHROME_UA, { devBuild: true, uiLanguage: "ja" });
    assert.equal(env.document.getElementById("donateBtn").style.display, "");
    assert.deepEqual(await clickDonate(env), { tabs: [{ url: "http://localhost:3200/donate?lang=ja" }], closes: 1 });
    env.close();
  });
  test("a store build never opens the local website", async () => {
    const env = await bootAs(CHROME_UA, { uiLanguage: "ja" });
    assert.deepEqual(await clickDonate(env), { tabs: [{ url: "https://biboost.app/donate?lang=ja" }], closes: 1 });
    env.close();
  });
  test("the language follows the browser when the popup has no language picked", async () => {
    for (const [ui, lang] of [["zh-TW", "zh-TW"], ["zh-CN", "zh-CN"], ["ja", "ja"], ["ko", "ko"], ["en-GB", "en"], ["fr", "en"]]) {
      const env = await bootAs(CHROME_UA, { uiLanguage: ui });
      assert.deepEqual((await clickDonate(env)).tabs, [{ url: "https://biboost.app/donate?lang=" + lang }], ui);
      env.close();
    }
  });
  test("the language picked in advanced settings wins (Cantonese included)", async () => {
    const env = await bootAs(CHROME_UA, { uiLanguage: "en" });
    for (const [pref, lang] of [["zh_HK", "zh-HK"], ["zh_CN", "zh-CN"], ["ja", "ja"]]) {
      env.window.uiLangPref = pref; // i18n.js 從 localStorage 讀進來的設定（jsdom 的 chrome-extension:// 頁面沒有 localStorage）
      assert.deepEqual((await clickDonate(env)).tabs, [{ url: "https://biboost.app/donate?lang=" + lang }], pref);
    }
    env.close();
  });
  test("the extension no longer ships its own donate page", () => {
    for (const f of ["manifest.json", "manifest.firefox.json"]) {
      const war = readSrcJson(f).web_accessible_resources;
      assert.ok(war.every((w) => !w.resources.includes("donate.html")), f);
    }
    assert.equal(existsSync(path.join(SRC, "donate.html")), false);
    assert.equal(existsSync(path.join(SRC, "donate.js")), false);
  });
  test("hidden in Safari (App Store rules: no external payment)", async () => {
    const env = await bootAs("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15");
    assert.equal(env.document.getElementById("donateBtn").style.display, "none");
    env.close();
  });
});

after(closeAll);

describe("node list overlay", () => {
  async function bootNoList(responder) {
    const env = createEnv({ htmlFile: "popup.html", storage: { zoneCheckedAt: Date.now(), countryAutoDone: true }, cdnList: false });
    env.fetchHandler = () => { throw new TypeError("Failed to fetch"); };
    // background：CDN_SWITCHER_CDN_LIST 的回應（popup 只會在 force 時看結果）
    env.chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => { if (msg.type === "CDN_SWITCHER_CDN_LIST") { sendResponse(responder(msg)); return true; } });
    ["theme.js", "i18n.js", "common.js", "lottery-text.js", "features.js", "cdn-list.js", "popup.js"].forEach((f) => env.load(f));
    await env.settle(30);
    return env;
  }
  test("no list → the overlay covers the popup, retries right away, counts down from 10", async () => {
    let calls = 0;
    const env = await bootNoList(() => { calls++; return { ok: false }; });
    const box = env.document.getElementById("listFail");
    assert.ok(box.classList.contains("show"));
    assert.equal(env.document.getElementById("lfTitle").textContent, "Sorry, the bilibili server list couldn't be loaded");
    assert.equal(calls, 1, "tried once on open");
    assert.equal(env.document.getElementById("lfRetry").textContent, "Retry");
    assert.equal(env.document.getElementById("lfNext").textContent, "Retrying automatically in 10s");
    assert.equal(env.storage.cdnHost, undefined, "nothing written");
    env.document.getElementById("lfRetry").click();
    assert.equal(calls, 2, "manual retry");
    clearInterval(env.internals("popup").showListFail.timer);
    env.close();
  });
  test("a successful retry reloads the popup", async () => {
    let n = 0;
    const env = await bootNoList(() => ({ ok: ++n > 1 }));
    const btn = env.document.getElementById("lfRetry");
    assert.equal(btn.disabled, false, "first try failed");
    btn.click();
    // 成功就 location.reload()（jsdom 不會真的重載）：按鈕停在「重試中」，不會回到可以按的狀態
    assert.equal(btn.disabled, true);
    assert.equal(btn.textContent, "Retrying…");
    clearInterval(env.internals("popup").showListFail.timer);
    env.close();
  });
  // 伺服器回過 node_access_required（cdnListDenied）：responder 同上；account：已登入的 cloudAccount
  async function bootDenied({ account = null, responder = () => ({ ok: false }) } = {}) {
    const storage = { zoneCheckedAt: Date.now(), countryAutoDone: true, cdnListDenied: Date.now() };
    if (account) storage.cloudAccount = account;
    const env = createEnv({ htmlFile: "popup.html", storage, cdnList: false });
    env.fetchHandler = () => { throw new TypeError("Failed to fetch"); };
    const calls = { list: 0, login: 0, decorated: [] };
    env.chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
      if (msg.type === "CDN_SWITCHER_CDN_LIST") { calls.list++; sendResponse(responder(msg)); return true; }
    });
    ["theme.js", "i18n.js", "common.js", "lottery-text.js", "features.js", "cdn-list.js", "cloud.js"].forEach((f) => env.load(f));
    env.window.BBFeatures.optional = () => {
      env.window.BBAccountHooks = { decorateListDenied: (el) => { calls.decorated.push(el.id); el.textContent = "extra"; } };
      return Promise.resolve(env.window.BBAccountHooks);
    };
    env.window.BBCloud.openLogin = () => { calls.login++; return Promise.resolve(); };
    env.load("popup.js");
    await env.settle(40);
    return { env, calls };
  }
  const ACCOUNT = { api: "https://api.biboost.app", token: "tok", email: "someone@example.com" };
  test("declined by the server: neutral wording, no automatic retry, hook decorates the overlay", async () => {
    const { env, calls } = await bootDenied();
    const doc = env.document;
    assert.ok(doc.getElementById("listFail").classList.contains("show"));
    assert.equal(doc.getElementById("lfTitle").textContent, "The bilibili server list isn't available right now");
    assert.match(doc.getElementById("lfBody").textContent, /didn't provide the list/);
    assert.doesNotMatch(doc.getElementById("lfBody").textContent, /connection/);
    assert.equal(doc.getElementById("lfNext").textContent, "");
    assert.equal(calls.list, 0, "no request on open");
    assert.equal(env.internals("popup").showListFail.timer, undefined, "no countdown");
    await env.settle(30);
    assert.equal(calls.list, 0);
    assert.deepEqual(calls.decorated, ["lfExtra"]);
    assert.equal(doc.getElementById("lfExtra").textContent, "extra");
    // 手動重試：沒拿到就停在原畫面
    const retry = doc.getElementById("lfRetry");
    assert.equal(retry.textContent, "Retry");
    retry.click();
    await env.settle(10);
    assert.equal(calls.list, 1);
    assert.equal(retry.disabled, false);
    assert.ok(doc.getElementById("listFail").classList.contains("show"));
    env.close();
  });
  test("declined, signed out: the button opens sign-in", async () => {
    const { env, calls } = await bootDenied();
    const btn = env.document.getElementById("lfAccount");
    assert.equal(btn.style.display, "");
    assert.equal(btn.textContent, "Sign in / Sign up");
    btn.click();
    assert.equal(calls.login, 1);
    env.close();
  });
  test("declined, signed in: the button opens the account window", async () => {
    const { env, calls } = await bootDenied({ account: ACCOUNT });
    const btn = env.document.getElementById("lfAccount");
    assert.equal(btn.textContent, env.window.t("accountTitle"));
    btn.click();
    await env.settle(10);
    assert.equal(calls.login, 0);
    assert.ok(env.runtimeMessages.some((m) => m.type === "CDN_SWITCHER_OPEN_ACCOUNT"));
    env.close();
  });
  test("declined: a successful manual retry reloads", async () => {
    const { env } = await bootDenied({ responder: () => ({ ok: true }) });
    const btn = env.document.getElementById("lfRetry");
    btn.click();
    await env.settle(10);
    assert.equal(btn.disabled, true, "stays busy while reloading");
    env.close();
  });
  test("not declined: the unreachable overlay keeps its wording and auto retry; no account button", async () => {
    let calls = 0;
    const env = await bootNoList(() => { calls++; return { ok: false }; });
    assert.equal(env.document.getElementById("lfTitle").textContent, "Sorry, the bilibili server list couldn't be loaded");
    assert.equal(calls, 1);
    assert.equal(env.document.getElementById("lfAccount").style.display, "none");
    assert.ok(env.internals("popup").showListFail.timer);
    clearInterval(env.internals("popup").showListFail.timer);
    env.close();
  });
  test("with a list: no overlay, never-chosen node shows the list's global default without writing it", async () => {
    const env = await boot({ cdnMode: "list", cdnCountry: "OTHER" });
    assert.equal(env.document.getElementById("listFail").classList.contains("show"), false);
    const s = env.internals("popup").state();
    assert.equal(s.globalDefaultHost, DEFAULT_HOST);
    assert.equal(s.cdnSelectValue, DEFAULT_HOST);
    assert.equal("cdnHost" in env.storage, false);
    assert.ok(env.runtimeMessages.some((m) => m.type === "CDN_SWITCHER_CDN_LIST" && !m.force), "checks for a newer list");
    env.close();
  });
});

describe("cloud backup buttons", () => {
  const FEATURES_API = "https://api.biboost.app/v1/features";
  let key;
  before(async () => { key = await testKey(); });
  async function bootFlags(features, extra) {
    const jws = features && await signJws({ iat: 1, features }, key.priv, "t1");
    const env = createEnv({ htmlFile: "popup.html", storage: { zoneCheckedAt: Date.now(), countryAutoDone: true, ...(extra || {}) } });
    env.fetchHandler = (url) => {
      if (url === FEATURES_API && jws) return { ok: true, status: 200, json: () => Promise.resolve({ ok: true, jws }) };
      throw new TypeError("Failed to fetch");
    };
    ["theme.js", "i18n.js", "common.js", "lottery-text.js", "features.js", "cdn-list.js", "cloud.js", "cloud-ui.js"].forEach((f) => env.load(f));
    env.window.BBFeatures.PUBLIC_KEYS.t1 = key.pub;
    env.load("popup.js");
    await env.settle(40);
    return env;
  }
  // 雲端同步依賴登入：兩個都開才有卡片；只開登入時沒有卡片（登入入口在底部，見下一組）
  const BOTH = { account_login: { enabled: true }, cloud_sync: { enabled: true } };
  for (const [name, features] of [["both switches off (the default)", null], ["only cloud sync on", { cloud_sync: { enabled: true } }], ["only sign-in on", { account_login: { enabled: true } }]]) {
    test(`hidden while ${name}`, async () => {
      const env = await bootFlags(features);
      assert.equal(env.document.getElementById("cloudAdvItem").style.display, "none");
      assert.equal(env.document.getElementById("cloudBtn"), null);
      env.close();
    });
  }
  test("only sign-in on: a pending 'open the cloud dialog after sign-in' does nothing", async () => {
    const env = await bootFlags({ account_login: { enabled: true } }, { cloudOpenOnPopup: Date.now() });
    assert.equal(env.document.querySelector(".bbcMask"), null);
    env.close();
  });
  test("both switches on: only a settings card above the debug overlay (no button on the home screen); Manage opens the dialog", async () => {
    const env = await bootFlags(BOTH);
    const item = env.document.getElementById("cloudAdvItem"), adv = env.document.getElementById("cloudAdvBtn");
    assert.equal(item.style.display, "");
    assert.equal(env.document.getElementById("cloudBtn"), null, "no cloud backup button on the home screen");
    assert.ok(item.nextElementSibling.querySelector("#showDebug"), "card sits right above the debug overlay option");
    assert.equal(adv.textContent, "Manage");
    assert.equal(env.document.getElementById("cloudStateText").textContent, "Auto sync");
    assert.equal(env.document.getElementById("cloudState").classList.contains("on"), false);
    assert.equal(env.document.getElementById("cloudWho").textContent, "Not signed in");
    adv.click();
    assert.ok(env.document.querySelector(".bbcMask"));
    await env.settle(40);
    env.document.querySelector(".bbcClose").click();
    assert.equal(env.document.querySelector(".bbcMask"), null);
    env.close();
  });
  test("after signing in from the popup, the reopened popup goes straight to the cloud backup dialog (once)", async () => {
    const env = await bootFlags(BOTH, { cloudOpenOnPopup: Date.now() });
    assert.ok(env.document.querySelector(".bbcMask"), "dialog opened by itself");
    assert.equal(env.document.getElementById("advancedView").style.display, "block", "on the settings page");
    assert.equal("cloudOpenOnPopup" in env.storage, false, "only once");
    env.close();
  });
  test("a stale request to open the dialog is ignored", async () => {
    const env = await bootFlags(BOTH, { cloudOpenOnPopup: Date.now() - 5 * 60 * 1000 });
    assert.equal(env.document.querySelector(".bbcMask"), null);
    assert.equal("cloudOpenOnPopup" in env.storage, false);
    env.close();
  });
  test("the settings card shows the account on the left and a green check next to 'Auto sync' while it is on", async () => {
    const env = await bootFlags(BOTH);
    env.chrome.storage.local.set({ cloudAccount: { api: "https://api.biboost.app", token: "t", email: "a@b.c" }, cloudSync: { auto: true, rev: {}, snap: {}, dirty: [] } });
    await env.settle(40);
    assert.equal(env.document.getElementById("cloudState").classList.contains("on"), true);
    assert.equal(env.document.getElementById("cloudStateText").textContent, "Auto sync");
    assert.equal(env.document.getElementById("cloudWho").textContent, "a@b.c");
    env.close();
  });
  test("both switches on, signed out: the dialog has no sign-in button of its own, 'Sign in first' opens the login window", async () => {
    const env = await bootFlags(BOTH);
    env.document.getElementById("cloudAdvBtn").click();
    await env.settle(40);
    const btns = [...env.document.querySelectorAll(".bbcMask .bbcBtn")];
    assert.deepEqual(btns.map((b) => b.textContent), ["Sign in first"]);
    btns[0].click();
    await env.settle(20);
    assert.equal(env.createdTabs[0].url, "chrome-extension://bcs-test/welcome.html?login=1");
    env.close();
  });
});

// 登入流程（account_login）：底部固定一列（左邊登入狀態、右邊版號）、被伺服器登出的提示
describe("account footer and signed-out notice", () => {
  const FEATURES_API = "https://api.biboost.app/v1/features";
  const ACC = { cloudAccount: { api: "https://api.biboost.app", token: "t", email: "johnny.h@example.com" } };
  let key;
  before(async () => { key = await testKey(); });
  async function bootFlags(features, extra, optional) {
    const jws = features && await signJws({ iat: 1, features }, key.priv, "t1");
    const env = createEnv({ htmlFile: "popup.html", storage: { zoneCheckedAt: Date.now(), countryAutoDone: true, ...(extra || {}) } });
    env.fetchHandler = (url) => {
      if (url === FEATURES_API && jws) return { ok: true, status: 200, json: () => Promise.resolve({ ok: true, jws }) };
      throw new TypeError("Failed to fetch");
    };
    ["theme.js", "i18n.js", "common.js", "lottery-text.js", "features.js", "cdn-list.js", "cloud.js", "cloud-ui.js"].forEach((f) => env.load(f));
    env.window.BBFeatures.PUBLIC_KEYS.t1 = key.pub;
    if (optional) env.window.BBFeatures.optional = () => optional(env.window);
    env.load("popup.js");
    await env.settle(40);
    return env;
  }
  const $ = (env, id) => env.document.getElementById(id);
  const LOGIN = { account_login: { enabled: true } };

  test("sign-in off: the version row stays as it is and a stored sign-out reason is left alone", async () => {
    const env = await bootFlags(null, { ...ACC, cloudSignedOut: { reason: "deleted", at: 1 } });
    assert.equal($(env, "versionRow").classList.contains("acctOn"), false);
    assert.equal($(env, "acctBox").style.display, "none");
    assert.equal($(env, "signedOutBanner").style.display, "none");
    assert.ok(env.storage.cloudSignedOut);
    env.close();
  });
  test("sign-in on, signed out: 'Sign in / Sign up' on the left opens the login window", async () => {
    const env = await bootFlags(LOGIN);
    assert.equal($(env, "versionRow").classList.contains("acctOn"), true);
    assert.equal($(env, "acctBox").style.display, "");
    assert.equal($(env, "acctLoginBtn").textContent.trim(), "Sign in / Sign up");
    assert.ok($(env, "acctLoginBtn").classList.contains("acctPill"), "the same pill as the signed-in button");
    assert.ok($(env, "acctLoginBtn").querySelector(".acctGuest"), "a person icon instead of initials");
    assert.equal($(env, "acctUser").style.display, "none");
    assert.equal($(env, "acctState").textContent, "", "no status badge while signed out");
    $(env, "acctLoginBtn").click();
    await env.settle(10);
    assert.equal(env.createdTabs[0].url, "chrome-extension://bcs-test/welcome.html?login=1");
    env.close();
  });
  test("sign-in on, signed in: one pill with the avatar, 'Manage membership · status' and a chevron (no email shown, full email on hover); follows sign-in / sign-out", async () => {
    const env = await bootFlags(LOGIN, ACC);
    const user = $(env, "acctUser");
    assert.equal($(env, "acctName").textContent, "Manage membership");
    assert.ok(user.classList.contains("acctPill"));
    assert.ok(user.querySelector(".acctChevron"));
    assert.equal($(env, "acctAvatar").style.display, "");
    assert.equal($(env, "acctAvatar").textContent, Array.from(user.title).slice(0, 2).join(""));
    assert.match($(env, "acctAvatar").style.background, /hsl|rgb/, "the avatar colour comes from the email");
    assert.doesNotMatch($(env, "versionRow").textContent, /johnny/, "the email is not printed in the footer");
    assert.equal(user.title, "johnny.h@example.com");
    assert.equal($(env, "acctEmail"), null);
    // 狀態在膠囊裡、名字後面
    assert.ok(user.contains($(env, "acctState")));
    assert.ok($(env, "acctState").classList.contains("acctBadge"));
    assert.equal($(env, "acctState").previousElementSibling, $(env, "acctName"));
    assert.equal($(env, "acctLoginBtn").style.display, "none");
    $(env, "acctUser").click();
    assert.ok(env.runtimeMessages.some((msg) => msg.type === "CDN_SWITCHER_OPEN_ACCOUNT"));
    env.chrome.storage.local.remove("cloudAccount");
    await env.settle(20);
    assert.equal($(env, "acctLoginBtn").style.display, "");
    assert.equal($(env, "acctUser").style.display, "none");
    env.close();
  });
  test("the first signed-in render waits for the optional footer decoration", async () => {
    let finish;
    const env = await bootFlags(LOGIN, ACC, (win) => new Promise((resolve) => {
      finish = () => {
        win.BBAccountHooks = { decorateFooter: (node) => { node.textContent = "Optional status"; } };
        resolve();
      };
    }));
    assert.equal($(env, "acctState").textContent, "");
    finish();
    await env.settle(20);
    assert.equal($(env, "acctState").textContent, "Optional status");
    env.close();
  });
  for (const [reason, text, relogin] of [
    ["deleted", "This account has been deleted, so you've been signed out here.", false],
    ["displaced", "This account was signed in somewhere else, so you've been signed out here.", true],
    ["expired", "Your sign-in has expired. Please sign in again.", true],
    ["revoked", "Your sign-in has expired. Please sign in again.", true]
  ]) {
    test(`signed out by the server (${reason}): shown once at the top, then forgotten`, async () => {
      const env = await bootFlags(LOGIN, { cloudSignedOut: { reason, at: 1 } });
      assert.equal($(env, "signedOutBanner").style.display, "");
      assert.equal($(env, "signedOutText").textContent, text);
      assert.equal($(env, "signedOutRelogin").style.display, relogin ? "" : "none");
      assert.equal("cloudSignedOut" in env.storage, false, "shown once");
      $(env, "signedOutOk").click();
      assert.equal($(env, "signedOutBanner").style.display, "none");
      env.close();
    });
  }
  test("displaced with a known limit names the browser and the limit; 'Sign in again' opens the login window", async () => {
    const env = await bootFlags(LOGIN, { cloudSignedOut: { reason: "displaced", at: 1, maxSessions: 2 } });
    assert.match($(env, "signedOutText").textContent, /\w+ allows up to 2 active sessions/);
    $(env, "signedOutRelogin").click();
    await env.settle(10);
    assert.equal(env.createdTabs[0].url, "chrome-extension://bcs-test/welcome.html?login=1");
    assert.equal($(env, "signedOutBanner").style.display, "none");
    env.close();
  });
  test("signed out while the popup is open: the notice appears right away", async () => {
    const env = await bootFlags(LOGIN, ACC);
    assert.equal($(env, "signedOutBanner").style.display, "none");
    env.chrome.storage.local.set({ cloudSignedOut: { reason: "expired", at: 2 } });
    await env.settle(20);
    assert.equal($(env, "signedOutBanner").style.display, "");
    env.close();
  });
  test("'Manage membership' is in every language", () => {
    for (const lang of ["zh_TW", "zh_HK", "zh_CN", "en", "ja", "ko"]) {
      assert.ok(readSrcJson(`_locales/${lang}/messages.json`).accountManage?.message, lang);
    }
  });
});

// 總開關被鎖住（選用模組的 masterAccess 回 ok:false）：評分與贊助收起來；有說明區塊（BBLock.renderPanel）時在 #masterBody 的位置顯示
describe("locked master switch", () => {
  const CHROME_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/153.0.0.0 Safari/537.36";
  // access：masterAccess 的結果（可以在測試中途換）；panel：要不要提供 BBLock.renderPanel
  async function bootLocked({ access, panel = true, account, gated = true } = {}) {
    const env = createEnv({ htmlFile: "popup.html", storage: {
      zoneCheckedAt: Date.now(), countryAutoDone: true, ...(account ? { cloudAccount: account } : {}),
    } });
    Object.defineProperty(env.window.navigator, "userAgent", { value: CHROME_UA, configurable: true });
    env.fetchHandler = () => { throw new TypeError("Failed to fetch"); };
    ["theme.js", "i18n.js", "common.js", "lottery-text.js", "features.js", "cdn-list.js", "cloud.js"].forEach((f) => env.load(f));
    const state = { access, panels: [], marks: [] };
    const guard = {
      masterAccess: () => Promise.resolve(state.access),
      gateIsOn: () => gated,
      isAccessChange: (ch) => !!ch.membership,
      check: () => Promise.resolve({ ok: true, reason: "" }),
      mark: (el, r) => state.marks.push([el.id, r && r.reason])
    };
    env.window.BBGuard = guard;
    if (panel) env.window.BBLock = { renderPanel: (el, reason) => { state.panels.push([el.id, reason]); el.textContent = reason ? "panel:" + reason : ""; } };
    env.window.BBFeatures.optional = () => Promise.resolve(guard);
    env.load("popup.js");
    await env.settle(40);
    return { env, state, $: (id) => env.document.getElementById(id) };
  }
  const rateRow = ($) => $("rateBtn").parentNode.style.display;

  test("not locked (gate off, or the check passes): rating and donate show, no panel", async () => {
    const { env, $ } = await bootLocked({ access: null });
    assert.equal($("rateBtn").style.display, "");
    assert.equal($("donateBtn").style.display, "");
    assert.equal(rateRow($), "");
    assert.equal($("lockPanel").style.display, "none");
    assert.equal($("enabled").disabled, false);
    env.close();
  });
  test("locked: rating and donate hide, the panel replaces the switch's section with the reason, the switch is only greyed", async () => {
    const { env, state, $ } = await bootLocked({ access: { ok: false, reason: "anon" } });
    assert.equal(rateRow($), "none");
    assert.equal($("feedbackBtn").style.display, "", "the report button stays");
    assert.equal($("lockPanel").style.display, "");
    assert.equal($("masterBody").style.display, "none");
    assert.equal($("masterOffHint").style.display, "none");
    assert.deepEqual(state.panels.at(-1), ["lockPanelBody", "anon"]);
    assert.equal($("lockPanelBody").textContent, "panel:anon");
    assert.equal($("enabled").checked, false);
    assert.equal($("enabled").disabled, true);
    assert.ok($("masterRow").classList.contains("masterLocked"));
    assert.equal(state.marks.length, 0, "no hover card on the switch: one set of buttons, in the panel");
    env.close();
  });
  test("access comes back: the panel goes away, the switch works, rating and donate return", async () => {
    const { env, state, $ } = await bootLocked({ access: { ok: false, reason: "free" } });
    assert.equal(rateRow($), "none");
    state.access = { ok: true, reason: "" };
    env.chrome.storage.local.set({ membership: { at: 1 } });
    await env.settle(40);
    assert.equal(rateRow($), "");
    assert.equal($("lockPanel").style.display, "none");
    assert.deepEqual(state.panels.at(-1), ["lockPanelBody", null]);
    assert.equal($("enabled").disabled, false);
    assert.equal($("masterRow").classList.contains("masterLocked"), false);
    assert.equal($("masterBody").style.display, "");
    env.close();
  });
  test("account removal locks the open popup even while the access check is pending", async () => {
    const account = { api: "https://api.biboost.app", token: "test-token" };
    const { env, state, $ } = await bootLocked({ access: { ok: true }, account });
    assert.equal($("enabled").checked, true);
    let reply;
    state.access = new Promise(resolve => { reply = resolve; });
    await env.chrome.storage.local.remove("cloudAccount");
    await env.settle();
    assert.equal($("enabled").checked, false);
    assert.equal($("enabled").disabled, true);
    assert.equal($("lockPanelBody").textContent, "panel:anon");
    assert.equal(env.storage.enabled, undefined);
    reply({ ok: false, reason: "anon" });
    await env.settle();
    env.close();
  });
  test("account removal while the lock is not in effect (gateIsOn false, or no module): never shows the sign-in panel", async () => {
    const account = { api: "https://api.biboost.app", token: "test-token" };
    const { env, state, $ } = await bootLocked({ access: { ok: true }, account, gated: false });
    let reply;
    state.access = new Promise(resolve => { reply = resolve; });
    await env.chrome.storage.local.remove("cloudAccount");
    await env.settle();
    assert.equal($("enabled").checked, true);
    assert.equal($("enabled").disabled, false);
    assert.equal($("lockPanel").style.display, "none");
    assert.ok(!state.panels.some(([, reason]) => reason), "no lock reason was drawn");
    reply({ ok: true });
    await env.settle();
    assert.equal($("enabled").disabled, false);
    env.close();
  });
  test("the reason changes (signed in, now no access): the panel is drawn again with the new reason", async () => {
    const { env, state } = await bootLocked({ access: { ok: false, reason: "anon" } });
    state.access = { ok: false, reason: "free" };
    env.chrome.storage.local.set({ membership: { at: 2 } });
    await env.settle(40);
    assert.deepEqual(state.panels.at(-1), ["lockPanelBody", "free"]);
    env.close();
  });
  test("locked without the panel module: rating and donate still hide, the switch keeps the old lock mark", async () => {
    const { env, state, $ } = await bootLocked({ access: { ok: false, reason: "anon" }, panel: false });
    assert.equal(rateRow($), "none");
    assert.equal($("lockPanel").style.display, "none");
    assert.deepEqual(state.marks.at(-1), ["masterRow", "anon"]);
    env.close();
  });
  test("the panel area is neutral in the public popup (text comes from the optional module)", () => {
    const html = readSrc("popup.html");
    const block = html.slice(html.indexOf('id="lockPanel"'), html.indexOf("</div>", html.indexOf('id="lockPanelBody"')));
    assert.doesNotMatch(block, /訂閱|試用|會員|subscri|trial|member/i);
  });
});

// ---- 進階設定：切換新舊版頁面（實驗性）----
describe("advanced settings: old / new homepage switch", () => {
  // `answer(msg)` plays the background: return an object to respond, or undefined for no response (like a background without the feature)
  // `tabs` = what chrome.tabs.query answers (the active tab of the popup's window)
  async function bootHv(answer, tabs) {
    const env = createEnv({ htmlFile: "popup.html", tabs, storage: { zoneCheckedAt: Date.now(), countryAutoDone: true, cdnMode: "list", cdnHost: DEFAULT_HOST } });
    env.fetchHandler = () => { throw new TypeError("Failed to fetch"); };
    env.sent = [];
    env.chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
      if (!msg || !String(msg.type).startsWith("CDN_SWITCHER_HOME_VERSION")) return;
      env.sent.push(msg);
      const r = answer(msg);
      if (r !== undefined) sendResponse(r);
    });
    ["theme.js", "i18n.js", "common.js", "lottery-text.js", "features.js", "cdn-list.js", "popup.js"].forEach((f) => env.load(f));
    await env.settle(20);
    return env;
  }
  const $ = (env, id) => env.document.getElementById(id);
  const change = (env, el) => el.dispatchEvent(new env.window.Event("change"));
  const GET_OK = (pref, state) => ({ ok: true, supported: true, pref, state });

  test("the card is hidden when the browser can't do it (or nothing answers)", async () => {
    const none = await bootHv(() => undefined);
    assert.equal($(none, "hvItem").style.display, "none");
    none.close();
    const unsupported = await bootHv(() => ({ ok: true, supported: false, pref: null, state: null }));
    assert.equal($(unsupported, "hvItem").style.display, "none");
    unsupported.close();
  });

  test("shows the card with the old side on the left and the new side on the right", async () => {
    const env = await bootHv(() => GET_OK(null, null));
    assert.equal($(env, "hvItem").style.display, "");
    const side = env.document.querySelector("#hvItem .lrSwitch");
    const order = [...side.children].map((el) => el.id || el.querySelector("input").id);
    assert.deepEqual(order, ["hvOldLabel", "homeVersion", "hvNewLabel"]);
    assert.equal($(env, "hvOldLabel").textContent, "Old");
    assert.equal($(env, "hvNewLabel").textContent, "New");
    assert.ok($(env, "hvLabel").textContent.length > 0);
    env.close();
  });

  test("explains what bilibili changed and warns that it may stop working", async () => {
    const env = await bootHv(() => GET_OK(null, null));
    for (const id of ["hvHintChange", "hvHintUse", "hvHintWarn"]) assert.ok($(env, id).textContent.length > 20, id + " has text");
    assert.match($(env, "hvHintWarn").textContent, /any time|stop working/i);
    env.close();
  });

  test("which side is selected: the saved choice, else what the cookies mean, else new", async () => {
    const cases = [
      [GET_OK("old", "new"), false],  // the saved choice wins
      [GET_OK("new", "old"), true],
      [GET_OK(null, "old"), false],
      [GET_OK(null, "new"), true],
      [GET_OK(null, null), true]
    ];
    for (const [reply, checked] of cases) {
      const env = await bootHv(() => reply);
      assert.equal($(env, "homeVersion").checked, checked, JSON.stringify(reply));
      assert.equal($(env, "hvNewLabel").classList.contains("on"), checked);
      assert.equal($(env, "hvOldLabel").classList.contains("on"), !checked);
      env.close();
    }
  });

  const HOME = "https://www.bilibili.com/";
  const okReply = (msg) => (msg.type.endsWith("_GET") ? GET_OK("new", "new") : { ok: true, pref: msg.version, state: msg.version });

  test("flipping the switch asks the background to set that version", async () => {
    const env = await bootHv(okReply);
    const box = $(env, "homeVersion");
    assert.equal($(env, "hvNote").style.display, "none");
    box.checked = false;
    change(env, box);
    assert.deepEqual(plain(env.sent.at(-1)), { type: "CDN_SWITCHER_HOME_VERSION_SET", version: "old" });
    assert.equal($(env, "hvOldLabel").classList.contains("on"), true);
    box.checked = true;
    change(env, box);
    assert.equal(env.sent.at(-1).version, "new");
    assert.equal($(env, "hvNewLabel").classList.contains("on"), true);
    env.close();
  });

  test("on a bilibili page, flipping sends that tab to the homepage (the overseas /zh-Hant style paths are the new version themselves)", async () => {
    for (const url of ["https://www.bilibili.com/zh-Hant", "https://www.bilibili.com/en", "https://www.bilibili.com/", "https://www.bilibili.com/video/BV1xx411c7mD", "https://bilibili.com/"]) {
      const env = await bootHv(okReply, [{ id: 7, url, active: true }]);
      const box = $(env, "homeVersion");
      box.checked = false;
      change(env, box);
      assert.deepEqual(plain(env.updatedTabs), [{ tabId: 7, props: { url: HOME } }], url);
      assert.match($(env, "hvNote").textContent, /back to the bilibili homepage/i);
      box.checked = true;
      change(env, box);
      assert.equal(env.updatedTabs.length, 2, "going to the new version also goes through / (the server then redirects)");
      assert.deepEqual(plain(env.updatedTabs[1]), { tabId: 7, props: { url: HOME } });
      env.close();
    }
  });

  test("other sites, other bilibili hosts and no tab: the tab is left alone and the note says when it applies", async () => {
    for (const tabs of [[{ id: 3, url: "https://example.com/" }], [{ id: 4, url: "https://live.bilibili.com/123" }], [{ id: 5, url: "https://m.bilibili.com/" }], [{ id: 6, url: "https://notbilibili.com/" }], [{ id: 8 }], []]) {
      const env = await bootHv(okReply, tabs);
      const box = $(env, "homeVersion");
      box.checked = false;
      change(env, box);
      assert.deepEqual(env.updatedTabs, [], JSON.stringify(tabs));
      assert.match($(env, "hvNote").textContent, /next time you open/i, JSON.stringify(tabs));
      env.close();
    }
  });

  test("a failed switch does not move the tab", async () => {
    const env = await bootHv((msg) => (msg.type.endsWith("_GET") ? GET_OK("new", "new") : { ok: false, err: "cookie" }), [{ id: 7, url: "https://www.bilibili.com/zh-Hant", active: true }]);
    const box = $(env, "homeVersion");
    box.checked = false;
    change(env, box);
    assert.deepEqual(env.updatedTabs, []);
    env.close();
  });

  test("a failed switch puts the toggle back and says so", async () => {
    const env = await bootHv((msg) => (msg.type.endsWith("_GET") ? GET_OK("new", "new") : { ok: false, err: "cookie" }));
    const box = $(env, "homeVersion");
    box.checked = false;
    change(env, box);
    assert.equal(box.checked, true, "still on the new side");
    assert.equal($(env, "hvNewLabel").classList.contains("on"), true);
    assert.notEqual($(env, "hvNote").style.display, "none");
    assert.match($(env, "hvNote").textContent, /couldn't|try again/i);
    env.close();
  });

  test("both sides look the same: the track has no on/off colour", () => {
    const css = readFileSync(new URL("../src/popup.html", import.meta.url), "utf8");
    assert.match(css, /\.switch\.lr input:checked\+\.slider\s*\{\s*background:\s*var\(--slider-off\);?\s*\}/, "checked track keeps the off colour");
    assert.match(css, /<label class="switch lr"><input type="checkbox" id="homeVersion"/);
  });

  test("the card is not part of 'reset all settings'", async () => {
    const env = await bootHv(() => GET_OK("old", "old"));
    const js = readFileSync(new URL("../src/popup.js", import.meta.url), "utf8");
    const reset = js.slice(js.indexOf("function resetAllSettings"), js.indexOf("function resetAllSettings") + 900);
    assert.doesNotMatch(reset, /homeVersion/);
    env.close();
  });
});

// 救援只在卡住的分頁覆寫節點、不改設定：popup 要說明這個分頁暫用哪個節點，點使用者自己的節點可以換回來
describe("a tab using a rescue-picked node (per-tab override)", () => {
  const HW = "upos-sz-mirror08ct.bilivideo.com"; // 清單裡的節點，名稱 08ct
  async function bootWithTab(autoHost) {
    const env = createEnv({ htmlFile: "popup.html", storage: { zoneCheckedAt: Date.now(), countryAutoDone: true, cdnMode: "list", cdnHost: DEFAULT_HOST },
      tabs: [{ id: 7, url: "https://www.bilibili.com/video/BV1xx411c7mD", status: "complete" }],
      tabResponder: (msg) => (msg.type === "CDN_SWITCHER_GET_DEBUG" ? { debug: { enabled: true, cdnHost: DEFAULT_HOST, autoHost }, autoTest: null } : { ok: true }) });
    env.fetchHandler = () => { throw new TypeError("Failed to fetch"); };
    ["theme.js", "i18n.js", "common.js", "lottery-text.js", "features.js", "cdn-list.js", "popup.js"].forEach((f) => env.load(f));
    await env.settle(20);
    return env;
  }
  test("the hint says which node this tab is using; clicking the user's own node switches this tab back without touching the settings", async () => {
    const env = await bootWithTab(HW);
    const hint = env.window.document.getElementById("autoHostHint");
    assert.equal(hint.style.display, "block");
    assert.ok(hint.textContent.includes("08ct"), hint.textContent);
    assert.ok(!hint.textContent.includes("upos-sz-mirror"), "only the node's name, not its address");
    const p = env.internals("popup");
    const own = Array.from(p.els.cdnSelectList.children).find((r) => r.bbValue === DEFAULT_HOST);
    own.click();
    assert.ok(env.tabMessages.some((m) => m.msg.type === "CDN_SWITCHER_CLEAR_AUTO"), "asks the tab to drop its override");
    assert.equal(env.storage.cdnHost, DEFAULT_HOST);
    assert.equal(hint.style.display, "none");
    env.close();
  });
  test("no override: no hint, and clicking the current node does nothing", async () => {
    const env = await bootWithTab(null);
    assert.equal(env.window.document.getElementById("autoHostHint").style.display, "none");
    const p = env.internals("popup");
    Array.from(p.els.cdnSelectList.children).find((r) => r.bbValue === DEFAULT_HOST).click();
    assert.equal(env.tabMessages.some((m) => m.msg.type === "CDN_SWITCHER_CLEAR_AUTO"), false);
    env.close();
  });
  test("a node that isn't in the list (and isn't one the user typed) shows a neutral name, never its address", async () => {
    const env = await bootWithTab("upos-sz-mirrorhw.bilivideo.com");
    const hint = env.window.document.getElementById("autoHostHint");
    assert.match(hint.textContent, /Unlisted server/);
    assert.doesNotMatch(hint.textContent, /mirrorhw/);
    env.close();
  });
});

// 畫面上一律只顯示節點名稱，不顯示伺服器網址（含 title、aria-label、data-* 屬性）；使用者自己輸入的自訂節點照輸入的內容
describe("server addresses never appear on screen", () => {
  const LIST_HOSTS = CDN_FIXTURE.options.map((o) => o.value).filter((v) => v !== "backup");
  const leaks = (env) => LIST_HOSTS.filter((h) => env.window.document.documentElement.outerHTML.includes(h));
  async function bootTab(storage, tabResponder = () => ({ ok: true })) {
    const env = createEnv({ htmlFile: "popup.html", storage: { zoneCheckedAt: Date.now(), countryAutoDone: true, ...storage },
      tabs: [{ id: 7, url: "https://www.bilibili.com/video/BV1xx411c7mD", status: "complete" }], tabResponder });
    env.chrome.tabs.get = (id, cb) => cb({ id, url: "https://www.bilibili.com/video/BV1xx411c7mD", status: "complete" });
    env.fetchHandler = () => { throw new TypeError("Failed to fetch"); };
    ["theme.js", "i18n.js", "common.js", "lottery-text.js", "features.js", "cdn-list.js", "popup.js"].forEach((f) => env.load(f));
    await env.settle(30);
    return env;
  }

  test("main screen: the node dropdown (closed and open) shows names only", async () => {
    for (const country of ["TW", "ALL"]) {
      const env = await bootTab({ cdnMode: "list", cdnCountry: country, cdnHost: "upos-sz-mirror08ct.bilivideo.com" });
      const p = env.internals("popup");
      assert.equal(p.els.cdnSelectName.textContent.startsWith("08ct"), true, p.els.cdnSelectName.textContent);
      p.els.cdnSelectTrigger.click();
      assert.ok(p.els.cdnSelectList.children.length > 1);
      assert.deepEqual(leaks(env), [], country);
      env.close();
    }
  });

  test("custom list: the user's own typed hosts show as typed; list nodes in it show their names", async () => {
    const env = await bootTab({ cdnMode: "custom", customHosts: ["upos-sz-mirror08ct.bilivideo.com", "mine.example.com"], cdnHost: "mine.example.com" });
    const p = env.internals("popup");
    const names = Array.from(p.els.cdnSelectList.querySelectorAll(".cdnOptName")).map((n) => n.textContent);
    assert.ok(names[0].startsWith("08ct"));
    assert.equal(names[1], "mine.example.com");
    assert.equal(p.els.cdnSelectName.textContent, "mine.example.com");
    assert.deepEqual(leaks(env), []);
    env.close();
  });

  test("a list node without a name falls back to 'Server N'; anything else unknown is 'Unlisted server'", async () => {
    const env = await bootTab({ cdnMode: "list", cdnCountry: "TW" });
    const p = env.internals("popup");
    assert.equal(p.cdnDisplayName({ value: "nameless.bilivideo.com" }), "Server ?");
    assert.equal(p.nodeLabel("upos-sz-mirrorhw.bilivideo.com"), "Unlisted server");
    assert.equal(p.nodeLabel("backup"), p.t("mhCdnTargetBackup"));
    assert.equal(p.nodeLabel("ov-gotcha05b.bilivideo.com"), p.t("liveRouteOvB"));
    assert.equal(p.maskHosts("auto-fallback(x): upos-sz-mirror08ct.bilivideo.com -> upos-sz-mirrorhw.bilivideo.com"), "auto-fallback(x): 08ct (" + p.localized(CDN_FIXTURE.pools["hw-biliv6"]) + ") -> Unlisted server");
    env.close();
  });

  test("speed-test results: names only; clicking a row still switches to that node", async () => {
    const env = await bootTab({ cdnMode: "list", cdnCountry: "TW", cdnHost: DEFAULT_HOST, speedtestOnPopup: { at: Date.now(), tabId: 7 } });
    const run = env.tabMessages.find((m) => m.msg.type === "CDN_SWITCHER_RUN_SPEEDTEST");
    const hosts = run.msg.hosts;
    const p = env.internals("popup");
    p.renderSpeedtest({ running: false, results: [{ host: hosts[0], bps: 4e6 }, { host: hosts[1], error: "timeout" }], total: hosts.length });
    const list = env.window.document.getElementById("stList");
    assert.ok(list.querySelectorAll(".stRow").length >= 2);
    assert.equal(list.querySelector(".stRowHost"), null);
    assert.deepEqual(leaks(env), []);
    const row = Array.from(list.querySelectorAll(".stRow")).find((r) => r.bbHost === hosts[1]);
    row.click();
    assert.equal(env.storage.cdnHost, hosts[1]);
    env.close();
  });

  test("debug section and live routes: names, not addresses (errors are masked too)", async () => {
    const env = await bootTab({ cdnMode: "list", cdnCountry: "TW", cdnHost: DEFAULT_HOST, showDebug: true });
    const p = env.internals("popup");
    p.renderDebug({ enabled: true, cdnHost: "upos-sz-mirror08ct.bilivideo.com", autoHost: "test-tw-01.bilivideo.com", currentCdn: "upos-sz-mirror08ct.bilivideo.com",
      pickVideoHost: "upos-sz-mirrorhw.bilivideo.com", pickAudioHost: null, lastError: "auto-fallback(stall): upos-sz-mirror08ct.bilivideo.com -> test-tw-01.bilivideo.com" });
    const text = p.els.debug.textContent;
    assert.match(text, /target=08ct/);
    assert.match(text, /v=Unlisted server/);
    assert.doesNotMatch(text, /bilivideo|mirror08ct|mirrorhw/);
    p.renderDebug({ enabled: true, live: { route: "ov", activeHost: "ov-gotcha05.bilivideo.com", hosts: { ov: "ov-gotcha05.bilivideo.com", cn: "cn-gotcha01.bilivideo.com" } } });
    assert.doesNotMatch(env.window.document.documentElement.outerHTML, /gotcha/);
    assert.match(p.els.debug.textContent, new RegExp("cdn=" + p.t("liveRouteOv").replace(/[()]/g, "\\$&")));
    env.close();
  });
});

// 影片上的終態提示按了「重新測速選節點」：background 留下 speedtestOnPopup 再打開 popup，popup 自動開始手動測速
describe("popup opened by the terminal prompt's 're-test' button", () => {
  async function bootFlag(flag, extra = {}) {
    const env = createEnv({ htmlFile: "popup.html", storage: { zoneCheckedAt: Date.now(), countryAutoDone: true, cdnMode: "list", cdnCountry: "TW", cdnHost: DEFAULT_HOST, speedtestOnPopup: flag, ...extra },
      tabs: [{ id: 7, url: "https://www.bilibili.com/video/BV1xx411c7mD", status: "complete" }],
      tabResponder: () => ({ ok: true }) });
    env.chrome.tabs.get = (id, cb) => cb({ id, url: "https://www.bilibili.com/video/BV1xx411c7mD", status: "complete" });
    env.fetchHandler = () => { throw new TypeError("Failed to fetch"); };
    ["theme.js", "i18n.js", "common.js", "lottery-text.js", "features.js", "cdn-list.js", "popup.js"].forEach((f) => env.load(f));
    await env.settle(30);
    return env;
  }
  const started = (env) => env.tabMessages.filter((m) => m.tabId === 7 && m.msg.type === "CDN_SWITCHER_RUN_SPEEDTEST");
  test("a fresh flag for this tab starts the manual test with the current list and is cleared", async () => {
    const env = await bootFlag({ at: Date.now(), tabId: 7 });
    assert.equal(started(env).length, 1);
    assert.ok(started(env)[0].msg.hosts.length > 0);
    assert.equal("speedtestOnPopup" in env.storage, false);
    env.close();
  });
  test("an old flag is cleared without testing; one for another tab does not start a test", async () => {
    const a = await bootFlag({ at: Date.now() - 120000, tabId: 7 });
    assert.equal(started(a).length, 0);
    assert.equal("speedtestOnPopup" in a.storage, false);
    a.close();
    const b = await bootFlag({ at: Date.now(), tabId: 8 });
    assert.equal(started(b).length, 0);
    assert.equal(b.storage.speedtestOnPopup.tabId, 8, "another tab's flag stays");
    b.close();
  });
  test("'all countries' still shows the long-test warning first; a hidden test button is never pressed", async () => {
    const a = await bootFlag({ at: Date.now(), tabId: 7 }, { cdnCountry: "ALL" });
    assert.equal(started(a).length, 0, "waits for the warning");
    assert.notEqual(a.window.document.getElementById("allWarn").style.display, "none");
    a.close();
    const b = await bootFlag({ at: Date.now(), tabId: 7 }, { videoEnabled: false });
    assert.equal(started(b).length, 0);
    b.close();
  });
  test("a popup that is already open starts when a new flag arrives (Safari: 'another popup is already open'); the same click id only once", async () => {
    const env = await bootFlag(null);
    assert.equal(started(env).length, 0);
    const flag = { at: Date.now(), tabId: 7, id: "c1" };
    env.chrome.storage.local.set({ speedtestOnPopup: flag });
    await env.settle(500);
    assert.equal(started(env).length, 1);
    assert.equal("speedtestOnPopup" in env.storage, false);
    // background 重试会用同一个 id 再写两次：不能再测
    env.chrome.storage.local.set({ speedtestOnPopup: { ...flag, at: Date.now() } });
    env.chrome.storage.local.set({ speedtestOnPopup: { ...flag, at: Date.now() } });
    await env.settle(500);
    assert.equal(started(env).length, 1);
    env.close();
  });
  test("already on this tab's test page: a new click does not wipe the results; a closing popup (hidden) does not take the flag", async () => {
    const env = await bootFlag({ at: Date.now(), tabId: 7, id: "c1" });
    assert.equal(started(env).length, 1);
    env.chrome.storage.local.set({ speedtestOnPopup: { at: Date.now(), tabId: 7, id: "c2" } });
    await env.settle(500);
    assert.equal(started(env).length, 1);
    env.close();
    const c = await bootFlag(null);
    Object.defineProperty(c.window.document, "visibilityState", { configurable: true, get: () => "hidden" });
    c.chrome.storage.local.set({ speedtestOnPopup: { at: Date.now(), tabId: 7, id: "c3" } });
    await c.settle(500);
    assert.equal(started(c).length, 0);
    assert.equal(c.storage.speedtestOnPopup.id, "c3", "left for the new popup");
    c.close();
  });
  test("a flag for another window's tab is left alone (that popup, or one opened by hand, takes it)", async () => {
    const env = await bootFlag({ at: Date.now(), tabId: 8, id: "c1" });
    assert.equal(started(env).length, 0);
    assert.equal(env.storage.speedtestOnPopup.tabId, 8);
    env.close();
  });
});

// ---- 回報紀錄列：功能開關 account_login 開著而且登入時，每筆連到帳號頁 ----
describe("report history links", () => {
  const PROD = "https://api.biboost.app";
  const FEATURES_API = PROD + "/v1/features";
  const ME_REPORTS = PROD + "/me/reports";
  const ACC = { api: PROD, token: "tok", email: "A@B.c" };
  const legacy = (n) => ({ n, url: "https://github.com/a0972199950/biboost/issues/" + n, t: 1, type: "bug" });
  const HISTORY = [legacy(30), legacy(31), { id: "r_20261215_8936b4", url: "https://biboost.app/en/account/reports?id=r_20261215_8936b4", t: 2, type: "bug", v: 2 }, { id: "r_20261215_00aa11", url: null, t: 3, type: "feature", v: 2 }];
  let key;
  before(async () => { key = await testKey(); });
  // login：account_login 開關；reports：GET /me/reports 的回應（函式；丟錯＝連不上）
  async function bootHistory({ login = true, storage = {}, session, reports, uiLanguage = "en" } = {}) {
    const jws = await signJws({ iat: 1, features: { account_login: { enabled: login } } }, key.priv, "t1");
    const env = createEnv({ htmlFile: "popup.html", uiLanguage, session, storage: { zoneCheckedAt: Date.now(), countryAutoDone: true, reportHistory: HISTORY, ...storage } });
    const calls = [];
    env.fetchHandler = (url, init) => {
      if (url === FEATURES_API) return { ok: true, status: 200, json: () => Promise.resolve({ ok: true, jws }) };
      if (url === ME_REPORTS) {
        calls.push({ url, auth: init.headers.Authorization });
        const body = reports();
        return { ok: true, status: 200, json: () => Promise.resolve(body) };
      }
      throw new TypeError("Failed to fetch");
    };
    ["theme.js", "i18n.js", "common.js", "lottery-text.js", "features.js", "cdn-list.js", "cloud.js"].forEach((f) => env.load(f));
    env.window.BBFeatures.PUBLIC_KEYS.t1 = key.pub;
    env.load("popup.js");
    await env.settle(60);
    return { env, calls };
  }
  const chips = (env) => [...env.document.querySelectorAll("#reportHistory .rhChip")].map((c) => ({ label: c.firstChild.textContent, href: c.firstChild.tagName === "A" ? c.firstChild.getAttribute("href") : null }));

  test("pure helpers", async () => {
    const { env } = await bootHistory({ login: false });
    const p = env.internals("popup");
    assert.equal(p.shortReportId("r_20261215_8936b4"), "8936b4");
    assert.equal(p.shortReportId("abcdefghij"), "efghij");
    assert.equal(p.reportLabel({ n: 7, url: "x" }), "#7");
    assert.equal(p.reportLabel({ v: 2, id: "r_1_abc" }), "abc");
    assert.equal(p.reportKey({ v: 2, id: "r_1_abc", url: null }), "r_1_abc");
    assert.equal(p.reportKey(legacy(3)), legacy(3).url);
    assert.equal(p.reportAccountUrl("r_1_a", false), "https://biboost.app/en/account/reports?id=r_1_a");
    assert.equal(p.reportAccountUrl("r_1_a", true), "http://localhost:3202/en/account/reports?id=r_1_a", "dev build: local site");
    assert.deepEqual(plain(p.reportIdsOf({ reports: [{ id: "r_1_a", legacyIssueNumber: 30 }, { id: "r_1_b", legacyIssueNumber: null }, { id: "r_1_c", legacyIssueNumber: "31", url: "https://biboost.app/ja/account/reports?id=r_1_c" }, { legacyIssueNumber: 32 }, { id: "r_1_d", legacyIssueNumber: 33, url: "http://evil" }] })),
      { 30: { id: "r_1_a" }, 31: { id: "r_1_c" }, 33: { id: "r_1_d" } }, "the API's url is not kept: links are built from the id");
    assert.deepEqual(plain(p.reportIdsOf([{ id: "r_1_a", legacyIssueNumber: 30 }])), { 30: { id: "r_1_a" } });
    assert.deepEqual(plain(p.reportIdsOf({ items: [{ id: "r_1_a", legacyIssueNumber: 30 }] })), { 30: { id: "r_1_a" } });
    assert.deepEqual(plain(p.reportIdsOf(null)), {});
    assert.equal(p.reportHref(legacy(30), { 30: "https://biboost.app/x" }), "https://biboost.app/x");
    assert.equal(p.reportHref(legacy(31), { 30: "https://biboost.app/x" }), legacy(31).url, "unmapped keeps GitHub");
    assert.equal(p.reportHref(legacy(31), null), legacy(31).url);
    assert.equal(p.reportHref({ v: 2, id: "r", url: null }, {}), null);
    assert.equal(p.reportHref({ v: 2, id: "r", url: "https://biboost.app/ja/account/reports?id=r" }, null, true), "http://localhost:3202/en/account/reports?id=r", "v2: built from the id (dev build: local site)");
    assert.equal(p.reportLinksOf({ 30: { id: "r_1_a" } }, true)[30], "http://localhost:3202/en/account/reports?id=r_1_a");
    env.close();
  });

  test("the account URL follows the popup language (Cantonese → zh-HK)", async () => {
    const { env } = await bootHistory({ login: false, uiLanguage: "zh-HK" });
    assert.equal(env.internals("popup").reportAccountUrl("r_1_a"), "https://biboost.app/zh-HK/account/reports?id=r_1_a");
    env.close();
  });

  test("switch off: GitHub links as before, v2 entries link their own url, no /me/reports call", async () => {
    const { env, calls } = await bootHistory({ login: false, storage: { cloudAccount: ACC } });
    assert.equal(calls.length, 0);
    assert.deepEqual(chips(env), [
      { label: "00aa11", href: null },
      { label: "8936b4", href: HISTORY[2].url },
      { label: "#31", href: legacy(31).url },
      { label: "#30", href: legacy(30).url }
    ]);
    env.close();
  });

  test("switch on but signed out: no API call, GitHub links stay", async () => {
    const { env, calls } = await bootHistory({ reports: () => ({ reports: [] }) });
    assert.equal(calls.length, 0);
    assert.equal(chips(env)[3].href, legacy(30).url);
    env.close();
  });

  test("switch on and signed in: the mapping is cached for 10 minutes, per account", async () => {
    const reports = () => ({ reports: [{ id: "r_20261101_aaaaaa", legacyIssueNumber: 30 }, { id: "r_20261215_8936b4", legacyIssueNumber: null }] });
    const { env, calls } = await bootHistory({ storage: { cloudAccount: ACC }, reports });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].auth, "Bearer tok");
    const cache = env.sessionStorage.reportLinkCache;
    assert.equal(cache.api, PROD);
    assert.equal(cache.session, createHash("sha256").update("tok").digest("hex"), "bound to the login (token hash), not the email");
    assert.equal(cache.email, undefined);
    assert.deepEqual(cache.ids, { 30: { id: "r_20261101_aaaaaa" } });
    env.close();
    // 10 分鐘內再開 popup：用快取，不再問
    const again = await bootHistory({ storage: { cloudAccount: ACC }, session: { reportLinkCache: cache }, reports });
    assert.equal(again.calls.length, 0);
    assert.equal(chips(again.env).at(-1).href, "https://biboost.app/en/account/reports?id=r_20261101_aaaaaa");
    again.env.close();
    // 過期、或是別的登入的快取（email 一樣、或是空的也一樣）：重問
    const stale = await bootHistory({ storage: { cloudAccount: ACC }, session: { reportLinkCache: { ...cache, at: Date.now() - 11 * 60 * 1000 } }, reports });
    assert.equal(stale.calls.length, 1);
    stale.env.close();
    for (const email of [ACC.email, ""]) {
      const other = await bootHistory({ storage: { cloudAccount: { ...ACC, token: "tok2", email } }, session: { reportLinkCache: cache }, reports });
      assert.equal(other.calls.length, 1, email);
      other.env.close();
    }
  });

  test("a failed lookup keeps GitHub links and is not cached (asked again next time)", async () => {
    const { env, calls } = await bootHistory({ storage: { cloudAccount: ACC }, reports: () => { throw new TypeError("Failed to fetch"); } });
    assert.equal(calls.length, 1);
    assert.equal(chips(env)[3].href, legacy(30).url);
    assert.equal(env.sessionStorage.reportLinkCache, undefined);
    env.close();
  });

  // 舊的紀錄對不到這個帳號的回報就從本機刪掉：刪了補不回來，所以只有全部條件成立才刪
  test("legacy entries the account doesn't have are dropped, only with a complete list in hand", async () => {
    const ok = () => ({ reports: [{ id: "r_20261101_aaaaaa", legacyIssueNumber: 30 }, { id: "r_20261215_8936b4", legacyIssueNumber: null }] });
    const kept = (env) => env.storage.reportHistory.map((r) => r.id || r.n);
    const { env } = await bootHistory({ storage: { cloudAccount: ACC }, reports: ok });
    await env.settle(20);
    assert.deepEqual(kept(env), [30, "r_20261215_8936b4", "r_20261215_00aa11"], "#31 is gone; v2 entries are never touched");
    assert.deepEqual(chips(env), [
      { label: "00aa11", href: null },
      { label: "8936b4", href: HISTORY[2].url },
      { label: "#30", href: "https://biboost.app/en/account/reports?id=r_20261101_aaaaaa" }
    ]);
    env.close();
    const all = [30, 31, "r_20261215_8936b4", "r_20261215_00aa11"];
    const cases = [
      ["switch off", { login: false, storage: { cloudAccount: ACC }, reports: ok }],
      ["signed out", { storage: {}, reports: ok }],
      ["the lookup failed", { storage: { cloudAccount: ACC }, reports: () => { throw new TypeError("Failed to fetch"); } }],
      ["a response shape we don't know", { storage: { cloudAccount: ACC }, reports: () => ({ items: [{ id: "r_1_a", legacyIssueNumber: 30 }] }) }],
      ["an entry we can't read", { storage: { cloudAccount: ACC }, reports: () => ({ reports: [{ id: "r_1_a", legacyIssueNumber: 30 }, { id: "r_1_b", legacyIssueNumber: "31" }] }) }],
      ["the list may be cut off at the server's limit", { storage: { cloudAccount: ACC }, reports: () => ({ reports: Array.from({ length: 200 }, (_, i) => ({ id: "r_1_" + i, legacyIssueNumber: null })) }) }]
    ];
    for (const [why, opts] of cases) {
      const t = await bootHistory(opts);
      await t.env.settle(20);
      assert.deepEqual(kept(t.env), all, why);
      t.env.close();
    }
  });

  test("× removes a v2 entry by its id (entries without a url too)", async () => {
    const { env } = await bootHistory({ login: false });
    const first = env.document.querySelector("#reportHistory .rhChip button");
    first.click();
    await env.settle(20);
    assert.deepEqual(env.storage.reportHistory.map((r) => r.id || r.n), [30, 31, "r_20261215_8936b4"]);
    env.close();
  });
});

// 功能開關 account_login 開著：自訂節點列表改成從帳號的清單選，不能手動加入、移除
describe("custom list from the account (account_login on)", () => {
  const PROD = "https://api.biboost.app";
  const ACC = { api: PROD, token: "tok", email: "A@B.c" };
  const SESSION = createHash("sha256").update("tok").digest("hex");
  const KEY = PROD + "|session:" + SESSION;
  // customNodeList（每個帳號一份）：pick 做出 storage 的值，entry 讀出這個帳號的那一份（不含時間）
  const pick = (id, hosts) => ({ [KEY]: { id, hosts, at: 1 } });
  const entry = (env) => { const e = env.storage.customNodeList && env.storage.customNodeList[KEY]; if (!e) return null; const { at, ...rest } = plain(e); return rest; };
  const ID = "a".repeat(32), NO_HOSTS = "b".repeat(32);
  const H1 = "upos-sz-mirror08ct.bilivideo.com", H2 = "upos-sz-estgcos.bilivideo.com";
  const LISTS = { lists: [{ id: ID, name: "Home", hosts: [H1, "evil.example", H2] }, { id: NO_HOSTS, name: "Other", hosts: null, hostCount: 4 }] };
  let key;
  before(async () => { key = await testKey(); });
  async function bootOn(storage, lists = () => LISTS, session) {
    const jws = await signJws({ iat: 1, features: { account_login: { enabled: true } } }, key.priv, "t1");
    const env = createEnv({ htmlFile: "popup.html", session, storage: { zoneCheckedAt: Date.now(), countryAutoDone: true, featureFlags: { api: PROD, jws }, ...storage } });
    const calls = [];
    env.fetchHandler = (url) => {
      if (url === PROD + "/v1/features") return { ok: true, status: 200, json: () => Promise.resolve({ ok: true, jws }) };
      if (url === PROD + "/me/node-lists?product=ext") { calls.push(url); const body = lists(); return { ok: true, status: 200, json: () => Promise.resolve(body) }; }
      throw new TypeError("Failed to fetch");
    };
    ["theme.js", "i18n.js", "common.js", "lottery-text.js", "features.js", "cdn-list.js", "cloud.js"].forEach((f) => env.load(f));
    env.window.BBFeatures.PUBLIC_KEYS.t1 = key.pub;
    env.load("popup.js");
    await env.settle(60);
    return { env, calls, p: env.internals("popup") };
  }
  const shown = (el) => el.style.display !== "none";

  test("no manual add or remove; only the picked list's whitelisted hosts are used, the local list is never touched", async () => {
    const { env, calls, p } = await bootOn({ cloudAccount: ACC, cdnMode: "custom", customHosts: ["x.custom.host"], cdnHost: "x.custom.host" });
    assert.equal(calls.length, 1);
    assert.deepEqual(plain(p.state().customHosts), [], "nothing picked yet: the local list does not count");
    assert.deepEqual(plain(p.activeHosts()), []);
    assert.equal(shown(p.els.customAddRow), false);
    assert.equal(shown(p.els.nodeListBox), true);
    assert.equal(p.els.cdnSelectList.querySelector(".cdnOptDel"), null);
    const sel = p.els.nodeListSelect;
    assert.deepEqual([...sel.options].map((o) => o.value), ["", ID, NO_HOSTS], "nothing picked yet: placeholder first");
    sel.value = ID;
    sel.dispatchEvent(new env.window.Event("change"));
    await env.settle(40);
    assert.deepEqual(env.storage.customHosts, ["x.custom.host"], "the local list stays (it comes back when the switch is off)");
    assert.equal(env.storage.cdnHost, H1);
    assert.deepEqual(entry(env), { id: ID, hosts: [H1, H2] });
    assert.deepEqual(plain(p.state().customHosts), [H1, H2]);
    assert.equal(p.els.cdnSelectList.querySelector(".cdnOptDel"), null);
    sel.value = NO_HOSTS;
    sel.dispatchEvent(new env.window.Event("change"));
    await env.settle(40);
    assert.deepEqual(entry(env).hosts, [], "hosts not available: an empty list");
    assert.deepEqual(plain(p.state().customHosts), []);
    assert.deepEqual(env.storage.customHosts, ["x.custom.host"]);
    assert.equal(p.els.nodeListHint.textContent, p.t("nodeListNoAccess"));
    env.close();
  });

  test("nothing picked yet: the list moved over at sign-up is picked automatically", async () => {
    const MIGRATED = "c".repeat(32);
    const lists = () => ({ lists: [LISTS.lists[0], { id: MIGRATED, name: "Moved", source: "migrated", hosts: [H2] }] });
    const { env, p } = await bootOn({ cloudAccount: ACC, cdnMode: "custom", customHosts: ["x.custom.host"], cdnHost: "x.custom.host" }, lists);
    assert.deepEqual(entry(env), { id: MIGRATED, hosts: [H2] });
    assert.equal(env.storage.cdnHost, H2);
    assert.deepEqual(plain(p.state().customHosts), [H2]);
    assert.equal(p.els.nodeListSelect.value, MIGRATED);
    env.close();
    // 已經選了別的：不換成搬過去的那一份
    const picked = await bootOn({ cloudAccount: ACC, cdnMode: "custom", customNodeList: pick(ID, [H1, H2]), cdnHost: H1 }, lists);
    assert.equal(entry(picked.env).id, ID);
    picked.env.close();
  });

  test("the picked list was deleted from the account: forget it, then pick the moved-over one if there is one", async () => {
    const GONE = "d".repeat(32), MIGRATED = "c".repeat(32);
    const base = { cloudAccount: ACC, cdnMode: "custom", customNodeList: pick(GONE, [H1]), cdnHost: H1 };
    const none = await bootOn(base);
    assert.equal(entry(none.env), null);
    assert.deepEqual(plain(none.p.state().customHosts), []);
    assert.equal(none.p.els.nodeListHint.textContent, none.p.t("nodeListChoose"));
    none.env.close();
    const moved = await bootOn(base, () => ({ lists: [...LISTS.lists, { id: MIGRATED, name: "Moved", source: "migrated", hosts: [H2] }] }));
    assert.deepEqual(entry(moved.env), { id: MIGRATED, hosts: [H2] });
    moved.env.close();
    // 拿不到清單：選擇不動
    const failed = await bootOn(base, () => { throw new Error("down"); });
    assert.deepEqual(entry(failed.env), { id: GONE, hosts: [H1] });
    failed.env.close();
  });

  test("the switch is read before the custom list is worked out: the picked node is not replaced by the local list's", async () => {
    const { env, p } = await bootOn({ cloudAccount: ACC, cdnMode: "custom", customHosts: ["x.custom.host"], customNodeList: pick(ID, [H1, H2]), cdnHost: H2, autoSpeedHosts: [H1, H2] });
    assert.equal(env.storage.cdnHost, H2);
    assert.deepEqual(plain(env.storage.autoSpeedHosts), [H1, H2]);
    assert.deepEqual(plain(p.state().customHosts), [H1, H2]);
    env.close();
  });

  test("the pick changed elsewhere (import from a page) while the popup is open: the list menu follows", async () => {
    const NEW = "e".repeat(32);
    let lists = LISTS;
    const { env, calls, p } = await bootOn({ cloudAccount: ACC, cdnMode: "custom", customNodeList: pick(ID, [H1, H2]), cdnHost: H1 }, () => lists);
    assert.equal(p.els.nodeListSelect.value, ID);
    env.chrome.storage.local.set({ customNodeList: pick(NO_HOSTS, []) });
    await env.settle(30);
    assert.equal(p.els.nodeListSelect.value, NO_HOSTS);
    assert.equal(p.els.nodeListHint.textContent, p.t("nodeListNoAccess"));
    // 剛建的清單（畫面上的清單裡沒有）：重新拿清單（套用時 useNodeList 刪了清單的快取）
    lists = { lists: [...LISTS.lists, { id: NEW, name: "New", hosts: [H2] }] };
    await new Promise((r) => env.chrome.storage.session.remove("nodeListCache", r));
    env.chrome.storage.local.set({ customNodeList: pick(NEW, [H2]) });
    await env.settle(40);
    assert.equal(calls.length, 2);
    assert.equal(p.els.nodeListSelect.value, NEW);
    env.close();
  });

  test("the account's lists are cached for 10 minutes, per account; picking a list drops the cache", async () => {
    const cache = (at, session = SESSION) => ({ nodeListCache: { api: PROD, session, at, lists: LISTS.lists } });
    const base = { cloudAccount: ACC, cdnMode: "custom", customNodeList: pick(ID, [H1, H2]), cdnHost: H1 };
    const fresh = await bootOn(base, undefined, cache(Date.now() - 60000));
    assert.equal(fresh.calls.length, 0, "fresh cache: no request");
    assert.equal(fresh.p.els.nodeListSelect.value, ID);
    fresh.p.els.nodeListSelect.value = NO_HOSTS;
    fresh.p.els.nodeListSelect.dispatchEvent(new fresh.env.window.Event("change"));
    await fresh.env.settle(40);
    assert.equal(fresh.env.sessionStorage.nodeListCache, undefined, "picked: asked again next time");
    fresh.env.close();
    const stale = await bootOn(base, undefined, cache(Date.now() - 11 * 60000));
    assert.equal(stale.calls.length, 1, "older than 10 minutes");
    assert.ok(stale.env.sessionStorage.nodeListCache.at > Date.now() - 60000);
    stale.env.close();
    const other = await bootOn(base, undefined, cache(Date.now(), "0".repeat(64)));
    assert.equal(other.calls.length, 1, "another login's cache");
    other.env.close();
    const failed = await bootOn(base, () => { throw new Error("down"); });
    assert.equal(failed.env.sessionStorage.nodeListCache, undefined, "failures are not cached");
    failed.env.close();
  });

  // 背景接手時保留的節點剛好是已經從清單拿掉的舊節點（hwov）：popup 打開時不可以把它當成舊設定換掉
  test("the node kept at takeover stays when the popup opens, even a node removed from the list", async () => {
    const HWOV = "upos-sz-mirrorhwov.bilivideo.com";
    const { env, p } = await bootOn({ cloudAccount: ACC, cdnMode: "custom", cdnHost: HWOV, customHosts: [HWOV], autoSpeedHosts: [H1, H2], customNodeList: { [KEY]: { id: ID, hosts: [H1, H2], at: 1, kept: HWOV } } });
    await env.settle(60);
    assert.equal(env.storage.cdnHost, HWOV);
    assert.equal(env.storage.customNodeList[KEY].kept, HWOV);
    assert.equal(p.state().cdnSelectValue, HWOV);
    assert.equal(shown(p.els.nodeKeptBadge), true);
    assert.equal(p.els.cdnSelectName.textContent, "hwov", "the kept node shows its short name, not 'Unlisted server'");
    env.close();
  });
  test("signed out: the local custom nodes are cleared on open; failed, empty: a hint and the local list untouched; the tool button opens the website", async () => {
    const out = await bootOn({ cdnMode: "custom", customHosts: ["x.custom.host"], cdnHost: "x.custom.host", autoSpeedHosts: ["x.custom.host"] });
    assert.equal(out.calls.length, 0);
    assert.deepEqual(plain(out.env.storage.customHosts), []);
    assert.equal(out.env.storage.cdnHost, DEFAULT_HOST);
    assert.deepEqual(plain(out.env.storage.autoSpeedHosts), []);
    assert.equal(out.p.state().cdnSelectValue, DEFAULT_HOST, "the popup shows the cleared setting");
    assert.equal(shown(out.p.els.nodeListLogin), true);
    assert.equal(out.p.els.nodeListHint.textContent, out.p.t("nodeListSignedOut"));
    out.env.document.getElementById("autoDetectBtn").click();
    await out.env.settle(20);
    assert.equal(out.env.createdTabs.at(-1).url.split("?")[0], "https://biboost.app/en/speedtest");
    out.env.close();
    const failed = await bootOn({ cloudAccount: ACC, cdnMode: "custom", customHosts: ["x.custom.host"], cdnHost: "x.custom.host" }, () => ({ lists: [{ id: "not-an-id", name: "x", hosts: [] }] }));
    assert.equal(failed.p.els.nodeListHint.textContent, failed.p.t("nodeListFail"));
    assert.deepEqual(failed.env.storage.customHosts, ["x.custom.host"]);
    failed.env.close();
    const empty = await bootOn({ cloudAccount: ACC, cdnMode: "custom", customHosts: [], cdnHost: DEFAULT_HOST }, () => ({ lists: [] }));
    assert.equal(empty.p.els.nodeListHint.textContent, empty.p.t("nodeListNone"));
    assert.equal(shown(empty.p.els.nodeListSelect), false);
    empty.env.close();
  });
});
