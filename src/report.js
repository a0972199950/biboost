"use strict";
/*
 * 問題回報頁（report.html）：
 *  - 由 background 開成獨立視窗（chrome.windows.create type=popup；沒有視窗 API 的環境退回新分頁）；?tab=<id> 是按下回報時的 B 站分頁
 *  - 讀 storage.session 裡 background 累積的事件日誌（journal）／採樣（samples）／各分頁快照（snaps），
 *    加上目前設定、版本、瀏覽器、IP／ISP（B 站 zone API），組成一份可讀的純文字診斷資料
 *  - bug 類一律附上診斷資料（不可取消）；「功能許願」不附
 *  - 送到哪裡看功能開關 account_login（features.js 的快取，不另外問 API；頁面沒載入 features.js 就當關著）：
 *      關著：POST /v1/report（同以前，一律送正式環境，開發版也是）：伺服器開 GitHub issue，回 { ok, issueNumber, issueUrl, emailed }，本機記 { n, url, t, type }
 *      開著：POST <API>/v2/reports，API 照 common.js 的 bbApiBase（上架版正式環境、開發版測試環境），body 跟 v1 一樣，帶 Authorization，回報直接掛到帳號。
 *        一定要登入：有這個 API 的登入（cloudAccount.api＝這次送的 API）才送。沒有的話一打開就在標題下面顯示登入警告（reportLoginRequired：
 *        沒辦法登入的人用進階設定的「聯絡客服」），整個表單停用（fieldset disabled，關閉照常）；登入或開關變了（storage.onChanged）就重新判斷。
 *        送出時再檢查一次（第二道防線）：沒登入不送任何請求、不退回 v1。伺服器不收這個登入（401）也一樣顯示警告、停用表單，不會不帶登入再送。
 *        X-BCS-Token 照樣帶。回 { id, url }，本機記 { id, url, t, type, v: 2 }。不寄確認信
 *        成功視窗的連結用 id＋介面語言自己組（common.js 的 bbReportPageUrl：開發版連本機網站），API 回的 url 一律是正式網站、只拿來判斷有沒有連到帳號
 *      v2 是 JSON 請求（同 cloud.js）；v1 照舊 text/plain（X-BCS-Token 本來就會觸發 preflight，兩版伺服器都要允許這些標頭）
 *  - 失敗時提供「複製診斷資料」當退路。v1 另外附 GitHub 開 issue 的連結；v2 的回報不在 GitHub，失敗與不同意附上診斷資料的說明都不提 GitHub
 */
var REPORT_ENDPOINT = BB_API_PROD + "/v1/report"; // v1 一律送正式環境（開發版也是），網址在 common.js
var REPORT_PATH_V2 = "/v2/reports"; // v2 接 bbApiBase()
var REPORT_TOKEN = "bcs-f302715d682c1c7864032e45"; // 與 Worker 的 REPORT_TOKEN 相同：弱驗證，只擋無差別掃描
var PRIVACY_URL = "https://github.com/a0972199950/biboost/blob/master/PRIVACY.md";
var ISSUES_URL = "https://github.com/a0972199950/biboost/issues/new";
var DIAG_STORE = chrome.storage.session || chrome.storage.local;
var DIAG_KEEP_MS = 10 * 60 * 1000;
var TYPES = ["bug", "feature"];
var TYPE_KEYS = { bug: "reportTypeBug", feature: "reportTypeFeature" };
bbFitWindow({ width: 744 });

var params = new URLSearchParams(location.search);
var TAB_ID = /^\d+$/.test(params.get("tab") || "") ? Number(params.get("tab")) : null;

// t / uiLanguage / $ / detectBrowser / shortHost / fetchZone come from common.js
document.title = t("reportTitle");
document.documentElement.lang = uiLanguage();
$("title").textContent = t("reportTitle");
$("typeLabel").textContent = t("reportTypeLabel");
$("descLabel").textContent = t("reportDescLabel");
$("descNote").textContent = t("reportDescNote");
$("contactLabel").textContent = t("reportContactLabel");
$("contactNote").textContent = t("reportContactNote");
$("diagToggle").textContent = t("reportDiagView");
$("submitBtn").textContent = t("reportSubmit");
$("resultClose").textContent = t("reportClose");
$("copyBtn").textContent = t("reportCopy");
$("copied").textContent = t("reportCopied");
$("closeBtn").setAttribute("aria-label", t("reportClose"));
(function renderNote() {
  var box = $("diagNote");
  box.textContent = t("reportDiagNote") + " ";
  var a = document.createElement("a");
  a.href = PRIVACY_URL; a.target = "_blank"; a.rel = "noopener"; a.textContent = t("reportPrivacyLink");
  box.appendChild(a);
})();

// -------- 類型（chip 單選）：bug 類一律附診斷；功能許願不附、整個診斷區塊隱藏 --------
var curType = "bug";
var typesBox = $("types");
TYPES.forEach(function (code) {
  var lab = document.createElement("label");
  var inp = document.createElement("input");
  inp.type = "radio"; inp.name = "type"; inp.value = code; inp.checked = code === curType;
  lab.appendChild(inp);
  lab.appendChild(document.createTextNode(t(TYPE_KEYS[code])));
  if (inp.checked) lab.className = "on";
  inp.addEventListener("change", function () {
    curType = code;
    Array.prototype.forEach.call(typesBox.children, function (el) { el.className = el.firstChild.checked ? "on" : ""; });
    syncDiagBox();
  });
  typesBox.appendChild(lab);
});
function includeDiag() { return curType !== "feature"; }
function syncDiagBox() { $("diagBox").style.display = includeDiag() ? "" : "none"; }

$("desc").addEventListener("input", function () { $("counter").textContent = this.value.length + " / 4000"; $("descErr").textContent = ""; });
$("contact").addEventListener("input", function () { $("contactErr").textContent = ""; });
$("diagToggle").addEventListener("click", function () {
  var pre = $("diagPre"), open = pre.style.display === "block";
  pre.style.display = open ? "none" : "block";
  this.textContent = t(open ? "reportDiagView" : "reportDiagHide");
});

// -------- 關閉 --------
function doClose() { try { window.close(); } catch (e) {} }
function tryClose() {
  var dirty = $("form").style.display !== "none" && $("desc").value.trim();
  if (dirty && !window.confirm(t("reportDiscardConfirm"))) return;
  doClose();
}
$("closeBtn").addEventListener("click", tryClose);
$("resultClose").addEventListener("click", doClose);
document.addEventListener("keydown", function (e) { if (e.key === "Escape") tryClose(); });

// -------- 收集資料 --------
function storageGet(area, keys) { return new Promise(function (res) { try { area.get(keys, function (items) { res(items || {}); }); } catch (e) { res({}); } }); }
function browserVersion() {
  var m = navigator.userAgent.match(/(Firefox|Edg|Chrome|Version)\/([\d.]+)/);
  return detectBrowser() + (m ? " " + m[2] : "");
}
function osName() { return (navigator.userAgentData && navigator.userAgentData.platform) || navigator.platform || "-"; }

// 目前分頁是 B 站：向它要「此刻」的快照；不是（或聯絡不上）：拿 storage 裡最近更新的那一份
function freshSnapshot() {
  return new Promise(function (res) {
    if (TAB_ID == null) { res(null); return; }
    var done = false;
    function finish(v) { if (!done) { done = true; res(v); } }
    setTimeout(function () { finish(null); }, 900);
    function plain() { try { chrome.tabs.sendMessage(TAB_ID, { type: "CDN_SWITCHER_GET_DEBUG_FRESH" }, function (r) { void chrome.runtime.lastError; finish(r && r.debug ? { t: Date.now(), tab: TAB_ID, url: r.url, payload: r.debug, fresh: true } : null); }); } catch (e) { finish(null); }
    }
    try {
      chrome.tabs.sendMessage(TAB_ID, { type: "CDN_SWITCHER_GET_DEBUG_FRESH" }, { frameId: 0 }, function (r) {
        if (chrome.runtime.lastError) { plain(); return; }
        finish(r && r.debug ? { t: Date.now(), tab: TAB_ID, url: r.url, payload: r.debug, fresh: true } : null);
      });
    } catch (e) { plain(); }
  });
}
function newestSnapshot(snaps) {
  var best = null, now = Date.now();
  for (var k in snaps || {}) { var s = snaps[k]; if (s && now - s.t < DIAG_KEEP_MS && (!best || s.t > best.t)) best = s; }
  return best;
}
// IP／ISP：超過 24 小時或沒有就重查（fetchZone 會順手存回 storage 給 popup 用）
function zoneInfo(cfg) {
  var cached = { ip: cfg.detectedIp, isp: cfg.detectedIsp, province: cfg.detectedProvince, countryName: cfg.detectedCountryName, dial: cfg.detectedDial, at: cfg.zoneCheckedAt };
  if (cached.at && Date.now() - cached.at < ZONE_MAX_AGE_MS && cached.ip) return Promise.resolve(cached);
  return fetchZone().then(function (d) {
    if (!d) return cached;
    return { ip: d.addr || "", isp: d.isp || "", province: d.province || "", countryName: d.country || "", dial: Number(d.country_code) || null, at: Date.now() };
  });
}

function kv(obj) {
  var out = [];
  for (var k in obj) {
    var v = obj[k];
    if (v == null || v === "") v = "-";
    else if (Array.isArray(v)) v = v.join(",") || "-";
    else if (typeof v === "object") v = JSON.stringify(v);
    out.push(k + "=" + v);
  }
  return out.join("  ");
}
var JOURNAL_NODE_FIELDS = new Set(["host", "orig", "to", "from", "pick", "best", "backups", "rejected"]);
function fmtDetail(d, nodeName) {
  var parts = [];
  for (var k in d) {
    var v = d[k];
    if (v == null || v === "") continue;
    if (nodeName && JOURNAL_NODE_FIELDS.has(k)) {
      var label = function (value) {
        return typeof value === "string" && /[-.@]/.test(value) ? nodeName(value) : value;
      };
      v = Array.isArray(v) ? v.map(label) : label(v);
    }
    parts.push(k + "=" + (Array.isArray(v) ? v.join("|") : v));
  }
  return parts.join(" ");
}
// 診斷預覽只顯示名稱；送出和失敗時複製的原始診斷資料照舊。
function previewNodeNames(cfg, list) {
  var names = new Map();
  function add(host, name) {
    names.set(host, name);
    names.set(shortHost(host).replace(/\.akamaized\.net$/i, "@akam"), name);
  }
  (Array.isArray(cfg.customHosts) ? cfg.customHosts : []).forEach(function (host) { add(host, host); });
  (list && list.options || []).forEach(function (o, i) {
    add(o.value, o.nameKey ? t(o.nameKey) : o.name || t("nodeFallbackName").replace("{n}", i + 1));
  });
  names.set("backup", t("mhCdnTargetBackup"));
  names.set("base", t("mhCdnTargetOriginal"));
  return function (host) {
    if (!host || host === "off" || host === "-") return host;
    return names.get(host) || t("nodeUnlisted");
  };
}
function rel(t, now) { return "-" + Math.max(0, Math.round((now - t) / 1000)) + "s"; }
// Compact speed for the diagnostics text ("2.0M" / "350k"); not the UI's spdText from common.js
function spdShort(bps) { if (!bps) return "0"; return bps >= 1048576 ? (bps / 1048576).toFixed(1) + "M" : Math.round(bps / 1024) + "k"; }

// 擴充自己先算一個初判，AI 讀的時候少繞路（判錯沒關係，有原始資料可以推翻）
function detectPattern(snap, journal, samples, zone, cfg) {
  var d = (snap && snap.payload && snap.payload.diag) || {};
  var p = snap && snap.payload;
  if (zone && zone.vpnSuspect) return "vpn";
  if (d.playurlBeforeHook) return "hook-too-late";
  var http = journal.filter(function (e) { return e.k === "net.http" && e.d && (e.d.status === 403 || e.d.status === 404 || e.d.status >= 500) && !e.d.expired; });
  var httpN = http.reduce(function (a, e) { return a + (e.n || 1); }, 0);
  if (httpN >= 3) return "hard-" + http[http.length - 1].d.status;
  if (p && d.active && p.rewriteCount > 0 && p.segRewriteCount === 0 && d.lastSegReqAgo == null) return "player-no-request";
  // 救援觸發：點播是 fb.hit（卡頓救援 v2），直播與點播的後備判斷是 fb.stall phase=hit
  var hits = journal.filter(function (e) { return e.k === "fb.hit" || (e.k === "fb.stall" && e.d && e.d.phase === "hit"); }).length;
  var switches = journal.filter(function (e) { return e.k === "fb.switch"; }).length;
  if (journal.some(function (e) { return e.k === "ui.term" && e.d && e.d.phase === "show"; })) return "all-nodes-slow";
  if (hits && !switches) return "stall-no-fallback";
  if (switches >= 2) return "fallback-exhausted";
  var sp = samples.slice(-6).map(function (r) { return r.spd || 0; });
  if (sp.length >= 4) {
    var max = Math.max.apply(null, sp), last = sp[sp.length - 1], dec = true;
    for (var i = 1; i < sp.length; i++) if (sp[i] > sp[i - 1] * 1.15) dec = false;
    if (dec && max > 0 && last < max * 0.3) return "slow-decay";
  }
  var errs = journal.filter(function (e) { return e.k === "play.error"; }).length;
  if (errs) return "media-error";
  return "none";
}

function buildDiag(data, nodeName, now = Date.now()) {
  var cfg = data.cfg, snap = data.snap, p = (snap && snap.payload) || {}, dg = p.diag || {}, zone = data.zone;
  var fullNode = nodeName || function (host) { return host; };
  var compactNode = nodeName || shortHost;
  var manifest = chrome.runtime.getManifest();
  var tz = ""; try { tz = Intl.DateTimeFormat().resolvedOptions().timeZone || ""; } catch (e) {}
  var conn = navigator.connection || {};
  var detectedCode = cfg.detectedCountry || "";
  var vpnSuspect = !!(detectedCode && cfg.cdnCountry && cfg.cdnCountry !== "ALL" && cfg.cdnCountry !== detectedCode);
  zone.vpnSuspect = vpnSuspect;
  var lines = [];
  lines.push("# bilibili-cdn-switcher diagnostics  v" + manifest.version + "  at=" + new Date(now).toISOString());
  lines.push("");
  lines.push("## snapshot");
  lines.push("[ext]  " + kv({ version: manifest.version, installedVersion: cfg.installedVersion, installedAt: cfg.installedAt ? new Date(cfg.installedAt).toISOString() : null, updatedAt: cfg.updatedAt ? new Date(cfg.updatedAt).toISOString() : null }));
  lines.push("[env]  " + kv({ browser: browserVersion(), os: osName(), uiLang: uiLanguage(), tz: tz, connType: conn.effectiveType, downlink: conn.downlink, saveData: conn.saveData }));
  lines.push("[ua]   " + navigator.userAgent);
  lines.push("[cfg]  " + kv({ enabled: cfg.enabled, autoFallback: cfg.autoFallback, sortBySpeed: cfg.sortBySpeed, showDebug: cfg.showDebug,
    country: cfg.cdnCountry, mode: cfg.cdnMode, video: cfg.videoEnabled === false ? "off" : fullNode(cfg.cdnHost), customHosts: (cfg.customHosts || []).length,
    live: cfg.liveEnabled === false ? "off" : cfg.liveRoute, stVideo: (cfg.stVideoMb || 8) + "MB/" + (cfg.stVideoSec || 5) + "s" }));
  lines.push("[net]  " + kv({ ip: zone.ip, isp: zone.isp, province: zone.province, ipCountry: zone.countryName, ipDial: zone.dial, detectedCountry: detectedCode, zoneAge: zone.at ? Math.round((now - zone.at) / 60000) + "m" : null, vpnSuspect: vpnSuspect ? 1 : 0 }));
  lines.push("[node] " + kv({ configured: cfg.videoEnabled === false ? "off" : fullNode(cfg.cdnHost), effective: fullNode(dg.effective), autoHost: fullNode(p.autoHost), playurlGiven: fullNode(dg.playurlGiven), currentCdn: fullNode(p.currentCdn), pickV: fullNode(p.pickVideoHost), pickA: fullNode(p.pickAudioHost), backups: (dg.backups || []).map(compactNode) }));
  if (cfg.speedOrder && cfg.speedOrder.video && cfg.speedOrder.video.length) lines.push("[rank] lastSpeedOrder=" + cfg.speedOrder.video.slice(0, 12).map(compactNode).join(" > "));
  if (snap) {
    lines.push("[page] " + kv({ snapshotAge: Math.round((now - snap.t) / 1000) + "s", fresh: snap.fresh ? 1 : 0, tab: snap.tab, url: snap.url, type: dg.page && dg.page.type, bvid: dg.page && dg.page.bvid, cid: dg.page && dg.page.cid, epid: dg.page && dg.page.epid, room: dg.page && dg.page.room, player: dg.page && dg.page.player, dash: dg.dash ? 1 : 0, spaNav: dg.spaNav, top: dg.page && dg.page.top }));
    lines.push("[play] " + kv({ src: p.lastSource, rw: p.rewriteCount, seg: p.segRewriteCount, qn: p.lastQn, spd: spdShort(p.speedBps) + (p.speedIdle ? "(idle)" : ""), buf: dg.buf, rs: dg.rs, paused: dg.paused, ct: dg.ct, lat: dg.lastSegMs, lastSegReqAgo: dg.lastSegReqAgo, lastSampleAgo: dg.lastSampleAgo }));
    var fb = dg.fb || {}, e2 = fb.e2 || {};
    lines.push("[fb]   " + kv({ stuck: dg.stuck, stalls3m: dg.e1 ? dg.e1.n : null, stallSec3m: dg.e1 ? Math.round(dg.e1.ms / 100) / 10 : null, uiMissing: dg.uiMissing ? 1 : 0,
      legacyStallSince: dg.stallSince ? Math.round((now - dg.stallSince) / 1000) + "s" : null, legacyLimit: dg.stallLimit,
      coolLeft: fb.coolLeft, failed: fb.failed && fb.failed.map(compactNode), testing: fb.testing, noMore: fb.noMore ? 1 : 0, exhausted: fb.exhausted ? 1 : 0, manualPause: fb.manualPause ? 1 : 0, noIntervene: fb.noIntervene ? 1 : 0,
      cont: e2.cont != null ? Math.round(e2.cont / 1000) + "s" : null, e2Locked: e2.locked ? 1 : 0, standby: e2.standby ? compactNode(e2.standby) : null,
      hookAt: dg.hookAt, playurlBeforeHook: dg.playurlBeforeHook ? 1 : 0, active: dg.active ? 1 : 0 }));
    if (p.lastError) lines.push("[err]  " + p.lastError + (dg.lastErrorAt ? "  (" + Math.round((now - dg.lastErrorAt) / 1000) + "s ago)" : ""));
    if (p.live) lines.push("[live] " + kv({ route: p.live.route, eff: p.live.eff, auto: p.live.auto, cluster: p.live.cluster, protocol: p.live.protocol, orig: p.live.origRoute, active: fullNode(p.live.activeHost), avail: p.live.avail, pinned: p.live.pinned }));
  } else {
    lines.push("[page] snapshot=none (no bilibili tab seen in the last 10 min)");
  }
  var pattern = detectPattern(snap, data.journal, data.samples, zone, cfg);
  lines.push("[hint] pattern=" + pattern);
  lines.push("");
  lines.push("## journal (last 10 min, oldest first; -Ns = seconds before report; xN = merged repeats)");
  if (!data.journal.length) lines.push("(empty)");
  data.journal.forEach(function (e) {
    var tag = e.tab != null ? "[t" + e.tab + "] " : "";
    var rep = e.n > 1 ? "  x" + e.n + (e.until ? " over " + Math.round((e.until - e.t) / 1000) + "s" : "") : "";
    lines.push(rel(e.t, now).padStart(6) + "  " + tag + e.k.padEnd(14) + " " + fmtDetail(e.d || {}, nodeName) + rep);
  });
  lines.push("");
  lines.push("## samples (every 10s while media loaded)");
  lines.push("   t   spd    buf    qn  rs p  lat   host");
  if (!data.samples.length) lines.push("(empty)");
  data.samples.forEach(function (r) {
    lines.push([rel(r.t, now).padStart(6), (spdShort(r.spd) + (r.idle ? "*" : "")).padStart(6), (r.buf != null ? r.buf + "s" : "-").padStart(6), String(r.qn == null ? "-" : r.qn).padStart(5), String(r.rs).padStart(3), r.paused ? "P" : "-", String(r.lat || 0).padStart(5), fullNode(r.host) || "-"].join(" "));
  });
  lines.push("");
  var summary = {
    version: manifest.version, browser: browserVersion(), os: osName(), country: (cfg.cdnCountry || "-") + (detectedCode ? "/" + detectedCode : ""), isp: zone.isp || "", vpnSuspect: vpnSuspect,
    configured: cfg.videoEnabled === false ? "off" : shortHost(cfg.cdnHost), effective: shortHost(dg.effective), playurlGiven: shortHost(dg.playurlGiven), currentCdn: shortHost(p.currentCdn),
    qn: p.lastQn, speed: p.speedBps ? spdShort(p.speedBps) + "B/s" : "", pattern: pattern,
    recentKinds: data.journal.slice(-5).map(function (e) { return e.k; })
  };
  var text = lines.join("\n");
  if (nodeName) {
    // 自由格式的事件與錯誤訊息也可能含有完整網址。
    text = text.replace(/[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*\.(?:bilivideo\.com|bilivideo\.cn|akamaized\.net|hdslb\.com)\b/gi,
      function (host) { return nodeName(host.toLowerCase()); });
  }
  return { text: text, summary: summary };
}

var diag = null; // { text, summary }
function collect() {
  return Promise.all([
    storageGet(chrome.storage.local, null),
    storageGet(DIAG_STORE, { journal: [], samples: [], snaps: {} }),
    freshSnapshot(),
    BBCdnList.load().catch(function () { return null; })
  ]).then(function (arr) {
    var cfg = arr[0] || {}, store = arr[1] || {}, fresh = arr[2];
    var now = Date.now();
    var journal = (store.journal || []).filter(function (e) { return e && now - (e.until || e.t) < DIAG_KEEP_MS; });
    var samples = (store.samples || []).filter(function (r) { return r && now - r.t < DIAG_KEEP_MS; });
    var snap = fresh || newestSnapshot(store.snaps);
    return zoneInfo(cfg).then(function (zone) {
      var data = { cfg: cfg, journal: journal, samples: samples, snap: snap, zone: zone || {} };
      var capturedAt = Date.now();
      diag = buildDiag(data, null, capturedAt);
      $("diagPre").textContent = buildDiag(data, previewNodeNames(cfg, arr[3] && arr[3].data), capturedAt).text;
      var kb = Math.max(1, Math.round(new Blob([diag.text]).size / 1024));
      $("diagTitle").textContent = t("reportDiagTitle").replace("{kb}", String(kb));
    });
  });
}
$("diagTitle").textContent = t("reportDiagTitle").replace("{kb}", "…");
try { window.focus(); $("desc").focus(); } catch (e) {} // Focus the window on open so Escape reaches the keydown handler above
collect().catch(function () { diag = diag || { text: "(failed to collect diagnostics)", summary: {} }; });

// -------- 送出 --------
function errText(code) {
  if (code === "rate_limited") return t("reportErrRateLimited");
  if (code === "network") return t("reportErrNetwork");
  return code || "unknown";
}
function showResult(ok, titleText, bodyText, link, allowCopy) {
  $("form").style.display = "none";
  var r = $("result");
  r.className = "result " + (ok ? "ok" : "fail");
  r.style.display = "block";
  $("resultTitle").textContent = titleText;
  $("resultText").textContent = bodyText || "";
  var lk = $("resultLink"); lk.textContent = "";
  if (link) { var a = document.createElement("a"); a.href = link; a.target = "_blank"; a.rel = "noopener"; a.textContent = link; lk.appendChild(a); }
  $("copyBtn").style.display = allowCopy ? "" : "none";
}
$("copyBtn").addEventListener("click", function () {
  var text = buildCopyText();
  function done() { $("copied").style.display = ""; }
  if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(text).then(done, function () { legacyCopy(text); done(); });
  else { legacyCopy(text); done(); }
});
function legacyCopy(text) {
  var ta = document.createElement("textarea"); ta.value = text; document.body.appendChild(ta); ta.select();
  try { document.execCommand("copy"); } catch (e) {}
  document.body.removeChild(ta);
}
function buildCopyText() {
  return "type=" + curType + "\n\n" + $("desc").value.trim() + "\n\n" + (diag ? diag.text : "");
}

// 回報紀錄：存 storage.local（擴充更新不會清掉），popup 底部顯示「#123 ×」，只有使用者按 × 才移除。
// 舊的（v1）以 url 認，v2 的以 id 認（沒登入時 url 是 null）
function historyKey(rec) { return (rec && (rec.v === 2 ? rec.id : rec.url)) || ""; }
function rememberReport(rec) {
  try {
    chrome.storage.local.get({ reportHistory: [] }, function (items) {
      var list = Array.isArray(items.reportHistory) ? items.reportHistory : [];
      var key = historyKey(rec);
      if (!list.some(function (r) { return historyKey(r) === key; })) list.push(rec);
      chrome.storage.local.set({ reportHistory: list });
    });
  } catch (e) {}
}

// 用哪一版：功能開關 account_login 開著＝v2。回傳 Promise<boolean>
function useV2() {
  if (typeof BBFeatures === "undefined") return Promise.resolve(false);
  return BBFeatures.load().then(function (flags) { return !!(flags && flags.account_login && flags.account_login.enabled === true); }, function () { return false; }); // enabled 是 true 才算開著（同 background.js 的 accountLoginOn）
}
// v2 要帶的登入：只認這次要送的 API 的登入（開發版接測試環境、上架版接正式環境）；沒有＝沒登入
function accountFor(stored, api) {
  var acc = stored && stored.cloudAccount;
  return acc && acc.token && api && acc.api === api ? acc : null;
}
// 這一版的網址與標頭（v2：api＝bbApiBase()，token 一定有）
function reportRequest(v2, token, api) {
  if (!v2) return { url: REPORT_ENDPOINT, headers: { "Content-Type": "text/plain", "X-BCS-Token": REPORT_TOKEN } };
  return { url: api + REPORT_PATH_V2, headers: { "Content-Type": "application/json", "X-BCS-Token": REPORT_TOKEN, Authorization: "Bearer " + token } };
}
// v2 的回應 → 本機紀錄（沒有 id 就是失敗，丟伺服器的錯誤代碼）。url 只收 https 網址，其他當作沒有
function v2Record(status, j, type, now) {
  j = j || {};
  if (status < 200 || status >= 300 || j.ok === false || typeof j.id !== "string" || !j.id) throw new Error(j.error || ("http-" + status));
  var url = typeof j.url === "string" && /^https:\/\//.test(j.url) ? j.url : null;
  return { id: j.id, url: url, t: now, type: type, v: 2 };
}

var LOGIN_REQUIRED = "login-required"; // v2 沒登入（或伺服器不收這個登入）：不送
// 登入警告：顯示時整個表單停用。need＝要先登入
function setLoginGate(need) {
  $("loginWarn").textContent = need ? t("reportLoginRequired") : "";
  $("loginWarn").hidden = !need;
  $("fields").disabled = need;
}
// v2（account_login 開著）而且沒有這次要送的 API 的登入 → 要先登入
function syncLoginGate() {
  return Promise.all([useV2(), storageGet(chrome.storage.local, "cloudAccount"), bbApiBase()])
    .then(function (a) { setLoginGate(!!a[0] && !accountFor(a[1], a[2])); }, function () {});
}
syncLoginGate();
// 視窗開著時登入（或開關變了）：重新判斷
try { chrome.storage.onChanged.addListener(function (ch, area) { if (area === "local" && (ch.cloudAccount || ch.featureFlags)) syncLoginGate(); }); } catch (e) {}
$("form").addEventListener("submit", function (ev) {
  ev.preventDefault();
  $("formErr").textContent = "";
  var desc = $("desc").value.trim();
  if (!desc) { $("descErr").textContent = t("reportDescRequired"); $("desc").focus(); return; }
  var contact = $("contact").value.trim();
  if (contact && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(contact)) { $("contactErr").textContent = t("reportContactInvalid"); $("contact").focus(); return; }
  var btn = $("submitBtn");
  btn.disabled = true;
  btn.textContent = ""; var sp = document.createElement("span"); sp.className = "spinner"; btn.appendChild(sp); btn.appendChild(document.createTextNode(t("reportSending")));
  var withDiag = includeDiag();
  // Firefox 140+：manifest 把資料收集權限宣告成 optional，第一次附診斷資料送出時在這裡（使用者手勢內）請求；
  // 已同意過就直接 resolve true 不再跳提示。Chrome 沒有 browser 全域、Safari 不認得 data_collection 會丟錯 → 都當作不需詢問。
  var askDc = Promise.resolve(true);
  if (withDiag && typeof browser !== "undefined" && browser.permissions && browser.permissions.request) {
    try {
      askDc = browser.permissions.request({ data_collection: ["personallyIdentifyingInfo", "locationInfo", "websiteActivity"] })
        .catch(function () { return true; });
    } catch (e) { askDc = Promise.resolve(true); }
  }
  askDc.then(function (granted) {
    if (granted === false) {
      btn.disabled = false; btn.textContent = t("reportSubmit");
      useV2().then(function (v2) { $("formErr").textContent = t(v2 ? "reportErrPermissionAccount" : "reportErrPermission"); });
      return;
    }
    doSend();
  });

  function doSend() {
    var body = {
      v: 1, type: curType, description: desc, contact: $("contact").value.trim() || null, lang: uiLanguage(), includeDiag: withDiag,
      summary: (diag && diag.summary) || {}, diagText: withDiag && diag ? diag.text : "", clientTime: Date.now()
    };
    var ctrl = typeof AbortController === "function" ? new AbortController() : null;
    var timer = setTimeout(function () { if (ctrl) ctrl.abort(); }, 30000);
    function post(req, lenient) {
      return fetch(req.url, { method: "POST", headers: req.headers, body: JSON.stringify(body), signal: ctrl ? ctrl.signal : undefined })
        .then(function (r) {
          // v2：回應不是 JSON（例如還沒部署的 404 頁）也照狀態碼報錯
          var json = lenient ? r.json().catch(function () { return {}; }) : r.json();
          return json.then(function (j) { return { status: r.status, j: j }; });
        });
    }
    function doneV1(res) {
      var j = res.j || {};
      if (!j.ok) throw new Error(j.error || ("http-" + res.status));
      if (j.issueUrl) {
        rememberReport({ n: j.issueNumber, url: j.issueUrl, t: Date.now(), type: curType });
        var doneText = t("reportDoneIssue").replace("{n}", String(j.issueNumber));
        if (j.emailed) doneText += "\n" + t("reportDoneEmailed").replace("{email}", $("contact").value.trim());
        showResult(true, t("reportDoneTitle"), doneText, j.issueUrl, false);
      }
      else showResult(true, t("reportDoneTitle"), t("reportDoneNoIssue") + (j.id ? "  (" + j.id + ")" : ""), null, false);
    }
    // v2：連到帳號頁那一筆（網址自己組，開發版連本機網站）；伺服器沒掛到帳號（url 是 null）只顯示收到與編號
    function doneV2(res, dev) {
      var rec = v2Record(res.status, res.j, curType, Date.now());
      rememberReport(rec);
      if (rec.url) showResult(true, t("reportDoneTitle"), t("reportDoneAccount"), bbReportPageUrl(rec.id, dev), false);
      else showResult(true, t("reportDoneTitle"), t("reportDoneNoIssue") + "  (" + rec.id + ")", null, false);
    }
    var sentV2 = false;
    Promise.all([useV2(), storageGet(chrome.storage.local, "cloudAccount"), bbApiBase(), bbIsDevBuild()])
      .then(function (a) {
        sentV2 = !!a[0];
        if (!a[0]) return post(reportRequest(false)).then(doneV1);
        var api = a[2], dev = a[3], acc = accountFor(a[1], api);
        if (!acc) return LOGIN_REQUIRED;
        return post(reportRequest(true, acc.token, api), true).then(function (res) {
          // 伺服器不收這個登入：當成沒登入，不會不帶登入再送
          return res.status === 401 ? LOGIN_REQUIRED : doneV2(res, dev);
        });
      })
      .then(function (r) {
        clearTimeout(timer);
        // 沒登入：留在表單，顯示登入警告、停用表單（登入之後 storage.onChanged 會解除）
        if (r === LOGIN_REQUIRED) { btn.disabled = false; btn.textContent = t("reportSubmit"); setLoginGate(true); }
      })
      .catch(function (e) {
        clearTimeout(timer);
        var code = (e && e.message) || "";
        if (!code || /Failed to fetch|NetworkError|aborted|network/i.test(code)) code = "network";
        $("form").style.display = "none";
        showResult(false, t("reportFailTitle") + "：" + errText(code), t(sentV2 ? "reportFailHintAccount" : "reportFailHint"), sentV2 ? null : ISSUES_URL, true);
      });
  }
});

// Test seam: only the unit-test harness (test/helpers/load.mjs) defines __BCS_TEST__.
if (globalThis.__BCS_TEST__ && typeof globalThis.__BCS_TEST__.register === "function") {
  globalThis.__BCS_TEST__.register("report", {
    detectPattern: detectPattern, buildDiag: buildDiag, zoneInfo: zoneInfo, newestSnapshot: newestSnapshot, kv: kv, fmtDetail: fmtDetail, spdShort: spdShort,
    detectBrowser: detectBrowser, errText: errText, includeDiag: includeDiag, diag: function () { return diag; },
    historyKey: historyKey, accountFor: accountFor, reportRequest: reportRequest, v2Record: v2Record, useV2: useV2
  });
}
