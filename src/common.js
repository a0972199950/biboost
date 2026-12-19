// Helpers shared by the extension pages (popup.html, report.html, announcement.html, …) and the background
// (background.js importScripts it first; Firefox lists it first in manifest.firefox.json), so keep top-level code free of DOM access.
// Pages load it after i18n.js (the i18n helpers need `uiMessages` / `uiLangPref`) and before the page's own script.
// The API base URLs live only here (BB_API_PROD / BB_API_STAGING); features.js, cloud.js, donate.js, report.js use them.
// Not used by the content scripts: main-hook.js runs in the page's MAIN world as a single file.
"use strict";

// ---- 環境設定（開發版／上架版）----
// src/ 裡的是開發用的設定：直接「載入未封裝項目」或 Xcode 用 Debug 建置時接測試環境，popup 版號標「開發版」。
// 打包上架時（scripts/build.mjs、build-site.mjs，以及 Safari 上架前的 scripts/prod-env.mjs）整段換成只有正式環境的版本
// （scripts/lib/prod-env.mjs），manifest 裡的測試環境網址也一起拿掉：上架版裡不會出現測試環境的網址。
// 標記那兩行不要改，打包靠它們找到這一段。
// @env-begin
var BB_ENV = "dev";
var BB_API_PROD = "https://api.biboost.app";
var BB_API_STAGING = "https://api-staging.biboost.app";
// @env-end
function bbIsDevBuild() { return Promise.resolve(BB_ENV === "dev" && !!BB_API_STAGING); }
function bbApiBase() { return bbIsDevBuild().then(function (dev) { return dev ? BB_API_STAGING : BB_API_PROD; }); }
// 網站：上架版連正式網站，開發版連本機網站（localhost:3202；跟 API 一樣分開發版／上架版）。
// 網站的頁面一律是 /<語言><path>，語言跟著目前的介面語言。
// 帳號頁的一筆回報 /<語言>/account/reports?id=<id>：API 回的網址一律是正式網站，所以擴充自己用 id＋目前的介面語言組（report.js、popup.js）
var BB_SITE_URLS = { prod: "https://biboost.app", dev: "http://localhost:3202" };
// uiLangCode() → 網站認得的語言（贊助頁的 ?lang= 也用這張）
var BB_SITE_LANGS = { zhtw: "zh-TW", zhhk: "zh-HK", zhcn: "zh-CN", en: "en", ja: "ja", ko: "ko" };
function bbSitePageUrl(path, dev) {
  return BB_SITE_URLS[dev ? "dev" : "prod"] + "/" + BB_SITE_LANGS[uiLangCode()] + path;
}
function bbReportPageUrl(id, dev) {
  return bbSitePageUrl("/account/reports?id=" + encodeURIComponent(id), dev);
}

// ---- i18n ----
// Prefer the language the user picked in advanced settings (i18n.js); otherwise chrome.i18n follows the browser.
// 背景（service worker）也載入這個檔案，但沒有 i18n.js 也沒有 window：這兩種情況照瀏覽器語言
function t(key) { return (typeof uiMessages !== "undefined" && uiMessages && uiMessages[key]) || chrome.i18n.getMessage(key) || key; }
function uiLanguage() {
  if (typeof uiLangPref !== "undefined" && uiLangPref !== "auto") return uiLangPref.replace("_", "-");
  return typeof window !== "undefined" && window.uiAutoLang ? window.uiAutoLang.replace("_", "-") : chrome.i18n.getUILanguage();
}
// Short UI language code used for feedback forms and utm_content (see promotions/campaigns.md)
function uiLangCode() {
  var lang = (uiLanguage() || "").toLowerCase();
  if (lang.indexOf("ja") === 0) return "ja";
  if (lang.indexOf("ko") === 0) return "ko";
  if (lang.indexOf("zh") !== 0) return "en";
  if (lang.indexOf("cn") !== -1) return "zhcn";
  return lang.indexOf("hk") !== -1 ? "zhhk" : "zhtw";
}
// uiLangCode() → key of the { zh_TW, zh_CN, en, ja, ko } objects in cdn-list.json / changelog.json
// Cantonese (zh_HK) only has the UI strings in _locales; data such as changelog / announcements uses zh_TW.
var LOCALIZED_KEYS = { zhtw: "zh_TW", zhhk: "zh_TW", zhcn: "zh_CN", en: "en", ja: "ja", ko: "ko" };
// uiLangCode() → "zh-TW"-style tag used by the announcement API and lottery-text.js
function uiLangTag() { return LOCALIZED_KEYS[uiLangCode()].replace("_", "-"); }
// { zh_TW: ..., en: ... } → the UI language, falling back to en, then zh_TW
function localized(obj) {
  if (!obj) return "";
  var key = LOCALIZED_KEYS[uiLangCode()];
  return obj[key] || obj.en || obj.zh_TW || "";
}
// { "zh-TW": ..., en: ... } → `lang` (default: the UI language), then en, zh-TW, then any
function pickLang(map, lang) {
  if (!map) return "";
  var keys = [lang || uiLangTag(), "en", "zh-TW"].concat(Object.keys(map));
  for (var i = 0; i < keys.length; i++) if (map[keys[i]]) return map[keys[i]];
  return "";
}

// ---- DOM / browser ----
function $(id) { return document.getElementById(id); }
// Chrome / Edge share the same popup.js, so the browser can only be told apart from the UA
function detectBrowser() {
  var ua = navigator.userAgent;
  if (ua.indexOf("Firefox/") !== -1) return "firefox";
  if (ua.indexOf("Edg/") !== -1) return "edge";
  if (ua.indexOf("Chrome/") !== -1) return "chrome";
  return "safari";
}
// iPhone / iPad Safari: neither can run the speed test tool. iPadOS Safari reports a Mac UA, so touch support tells them apart
function isIosSafari() {
  return detectBrowser() === "safari" && (/iPhone|iPad|iPod/.test(navigator.userAgent) || navigator.maxTouchPoints > 1);
}
// Builds <b>…</b> in a localized string as DOM nodes instead of innerHTML (addons-linter rejects dynamic innerHTML)
function setRichText(el, str) {
  el.textContent = "";
  var re = /<b>(.*?)<\/b>/g;
  var lastIndex = 0, m;
  while ((m = re.exec(str)) !== null) {
    if (m.index > lastIndex) el.appendChild(document.createTextNode(str.slice(lastIndex, m.index)));
    var b = document.createElement("b");
    b.textContent = m[1];
    el.appendChild(b);
    lastIndex = re.lastIndex;
  }
  if (lastIndex < str.length) el.appendChild(document.createTextNode(str.slice(lastIndex)));
}
// 圓形頭像裡的字：email 的前兩個字元，大小寫照原樣
function bbInitials(email) { return Array.from(String(email || "")).slice(0, 2).join(""); }
// 帳號頭像的底色（popup 底部、帳號視窗共用）：email 轉小寫後算雜湊、取 0～359 的色相，飽和度 55%、亮度 48% 固定，
// 同一個帳號在每台電腦、每個頁面都是同一個顏色；白字在淺色與深色主題都讀得清楚
function bbAvatarColor(email) {
  var h = 0, str = String(email || "").toLowerCase();
  for (var i = 0; i < str.length; i++) h = (h * 31 + str.charCodeAt(i)) >>> 0;
  return "hsl(" + (h % 360) + " 55% 48%)";
}
function openTab(url) { try { chrome.tabs.create({ url: url }); } catch (e) { window.open(url, "_blank"); } }

// ---- 獨立視窗（chrome.windows.create 的 popup 型）跟著內容調整大小 ----
// background 開獨立視窗時只能猜大小，
// 瀏覽器的預設縮放、語言的字數、畫面換了（驗證碼、選用模組的畫面、對話框）都會改變內容高度，裝不下就被擠壓或要捲動。
// opts.width：內容要的寬度（CSS px，不含捲軸），第一次（或 setWidth 之後）調一次寬度，之後只調高度——
// 寬度固定，調高度就不會讓文字重新換行，不會「量尺寸 → 調視窗 → 換行改變 → 再量」一直循環
// （高度量的是內容本身、縮放倍率直接讀，算一次就對；內容比螢幕高時夾在螢幕高度，再量也是同一個值）。
// opts.minHeight：最少的內容高度（CSS px）。登入會在同一個視窗換到 Google 等登入頁，太矮會擠到那些頁面。
// 視窗的單位是螢幕像素、內容是 CSS 像素，差頁面縮放（chrome.tabs.getZoom）；不超過螢幕可用範圍，超出就把視窗往上、往左移。
// 只調 type popup 而且是一般狀態（不是最大化、全螢幕）的視窗；一般分頁、沒有 chrome.windows（Safari 等）什麼都不做。
// 調過之後只再量一次，使用者自己拉大小不會被拉回來，除非內容又變了。最多調 40 次
function bbFitWindow(opts) {
  opts = opts || {};
  var api = { refit: function () {}, setWidth: function () {} };
  if (typeof window === "undefined" || typeof document === "undefined" || typeof chrome === "undefined" ||
      !chrome.windows || typeof chrome.windows.getCurrent !== "function" || typeof chrome.windows.update !== "function") return api;
  var width = opts.width || 0, widthDone = !width, count = 0, timer = 0, busy = false, again = false;
  function needHeight() {
    var bottom = 0;
    Array.prototype.forEach.call(document.body ? document.body.children : [], function (el) {
      if (/^(SCRIPT|STYLE|TEMPLATE|DIALOG)$/.test(el.tagName)) return;
      var cs = getComputedStyle(el);
      if (cs.display === "none" || cs.position === "fixed" || cs.position === "absolute") return;
      bottom = Math.max(bottom, el.getBoundingClientRect().bottom + window.scrollY + (parseFloat(cs.marginBottom) || 0));
    });
    // 開著的對話框：內容比視窗高時讓視窗長高（對話框上下各留一點空間）
    var dialog = document.querySelector("dialog[open]");
    if (dialog) bottom = Math.max(bottom, dialog.scrollHeight + 48);
    return Math.ceil(bottom);
  }
  function zoom(cb) {
    try {
      chrome.tabs.getCurrent(function (tab) {
        void chrome.runtime.lastError;
        if (!tab || typeof chrome.tabs.getZoom !== "function") return cb(1);
        chrome.tabs.getZoom(tab.id, function (z) { void chrome.runtime.lastError; cb(z > 0 ? z : 1); });
      });
    } catch (e) { cb(1); }
  }
  // changed：剛調過視窗，等大小生效、重新排版後再量一次；那一次再量就不再自己接著量（內容變了才會再量）
  var followUp = false;
  function finish(changed) {
    busy = false;
    var next = changed && !followUp;
    followUp = next;
    if (again || next) { again = false; schedule(next ? 200 : 60); }
  }
  function fit() {
    if (busy) { again = true; return; }
    if (count >= 40) return;
    busy = true;
    try {
      chrome.windows.getCurrent(function (w) {
        void chrome.runtime.lastError;
        if (!w || w.type !== "popup" || (w.state && w.state !== "normal") || !(w.width > 0) || !(w.height > 0)) return finish(false);
        zoom(function (z) {
          var frameW = w.width - window.innerWidth * z, frameH = w.height - window.innerHeight * z;
          // 頁面若有全域的 screen 變數或函式會蓋掉 window.screen：讀不到就不設上限（瀏覽器自己會把視窗限制在螢幕裡），
          // 不能退回目前的視窗大小，那樣會把視窗夾在原本的大小、永遠不會長高（auth.js 以前就這樣）
          var scr = window.screen && typeof window.screen === "object" ? window.screen : {};
          var availW = scr.availWidth > 0 ? scr.availWidth : Infinity, availH = scr.availHeight > 0 ? scr.availHeight : Infinity;
          var upd = {};
          if (!widthDone) {
            var tw = Math.min(Math.max(Math.round(width * z + frameW), 320), availW);
            if (Math.abs(tw - w.width) >= 4) upd.width = tw;
            widthDone = true;
          }
          var th = Math.min(Math.max(Math.round(Math.max(needHeight(), opts.minHeight || 0) * z + frameH), 240), availH);
          if (Math.abs(th - w.height) >= 4) upd.height = th;
          if (upd.width == null && upd.height == null) return finish(false);
          var sTop = scr.availTop || 0, sLeft = scr.availLeft || 0;
          var nh = upd.height || w.height, nw = upd.width || w.width;
          if (w.top != null && isFinite(availH) && w.top + nh > sTop + availH) upd.top = Math.max(sTop, sTop + availH - nh);
          if (w.left != null && isFinite(availW) && w.left + nw > sLeft + availW) upd.left = Math.max(sLeft, sLeft + availW - nw);
          count++;
          chrome.windows.update(w.id, upd, function () { void chrome.runtime.lastError; finish(true); });
        });
      });
    } catch (e) { finish(false); }
  }
  function schedule(ms) {
    clearTimeout(timer);
    timer = setTimeout(fit, ms == null ? 80 : ms);
  }
  // 內容變了（大小、換畫面、對話框開關）就重新量；不監聽視窗的 resize（使用者自己拉的大小不拉回來）
  function changed() { followUp = false; schedule(); }
  try {
    var ro = typeof ResizeObserver === "function" ? new ResizeObserver(changed) : null;
    var watch = function (el) { if (ro && el.nodeType === 1 && !/^(SCRIPT|STYLE)$/.test(el.tagName)) ro.observe(el); };
    Array.prototype.forEach.call(document.body.children, watch);
    new MutationObserver(function (list) {
      list.forEach(function (m) {
        Array.prototype.forEach.call(m.addedNodes || [], function (n) { if (n.parentNode === document.body) watch(n); });
      });
      changed();
    }).observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["open", "hidden"] });
  } catch (e) {}
  schedule(0);
  api.refit = changed;
  api.setWidth = function (n) { width = n; widthDone = !n; changed(); };
  return api;
}

// ---- formatting ----
var QN_LABELS = {
  6: "240P", 16: "360P", 32: "480P", 64: "720P", 74: "720P60",
  80: "1080P", 100: "1080P AI", 112: "1080P+", 116: "1080P60",
  120: "4K", 125: "HDR", 126: "Dolby Vision", 127: "8K"
};
function qnText(q) {
  if (q == null) return "-";
  var name = QN_LABELS[q];
  return name ? name + " (" + q + ")" : String(q);
}
// bytes/s → "1.5 MB/s" / "320 kB/s"; idle = no traffic in the window, last value kept
function spdText(bps, idle) {
  if (!bps) return "-";
  var s = bps >= 1048576 ? (bps / 1048576).toFixed(1) + " MB/s" : Math.round(bps / 1024) + " kB/s";
  return idle ? s + " (idle)" : s;
}
// Drop the bilivideo domain suffix for compact display / logs; non-strings become ""
function shortHost(h) { return typeof h === "string" ? h.replace(/\.bilivideo\.(com|cn)$/i, "") : ""; }

// ---- bilibili zone API (IP / ISP / country) ----
// The extension already has bilibili.com host permission; the request is sent without cookies.
// Node quality mostly depends on the ISP, so the result is also stored for bug reports.
var ZONE_API = "https://api.bilibili.com/x/web-interface/zone";
var ZONE_MAX_AGE_MS = 24 * 60 * 60 * 1000;
// Resolves to the API's `data` (or null on failure) and stores ip / isp / province / country / dial
function fetchZone() {
  return fetch(ZONE_API, { credentials: "omit", cache: "no-store" })
    .then(function (r) { return r.json(); })
    .then(function (j) {
      if (!j || j.code !== 0 || !j.data) return null;
      var d = j.data;
      chrome.storage.local.set({ detectedIp: d.addr || "", detectedIsp: d.isp || "", detectedProvince: d.province || "", detectedCountryName: d.country || "", detectedDial: Number(d.country_code) || null, zoneCheckedAt: Date.now() });
      return d;
    })
    .catch(function () { return null; });
}
