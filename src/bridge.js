/*
 * B 站 CDN 线路 —— ISOLATED world 桥接脚本
 *
 * 职责：
 *  1) 读取 chrome.storage.local 设定，写进同源 localStorage（供 MAIN 同步读取），
 *     并用 postMessage 推给 MAIN world。
 *  2) 监听 chrome.storage 变更 → 即时同步给 MAIN。
 *  3) 收集 MAIN 回报的 debug 快照，回应 popup 的查询。
 *  4) 問題回報：把 MAIN 的事件日誌／採樣轉給 background 存起來、每 5 秒存一份快照；
 *     回報頁（獨立視窗）開啟時回應「此刻」的快照（CDN_SWITCHER_GET_DEBUG_FRESH）。
 *  5) 節點清單（伺服器下發，見 cdn-list.js）：還沒拿到清單時推給 MAIN 的 enabled 一律是 false（擴充不啟用、不改寫任何網址）；
 *     使用者沒選過節點時用清單的全域預設（cdnListMeta.defaultHost＝OTHER 的第一個）。頁面打開時請 background 檢查新版本。
 */
(function () {
  "use strict";
  var CFG_KEY = "__CDN_SWITCHER_CFG__";
  var DEFAULTS = {
    enabled: true,
    cdnHost: "", // 沒選過＝節點清單的全域預設（cdnListMeta.defaultHost）
    autoFallback: true,
    showDebug: false,
    videoEnabled: true,
    liveEnabled: true,
    liveRoute: "ov",
    autoSpeedHosts: [],
    installTestPending: false,
    stVideoMb: 8,
    stVideoSec: 5
  };

  var latestDebug = null;
  var openStAt = 0; // 最近一次请 background 打开 popup 测速的时间
  // 使用者刚刚真的点了擴充自己的提示按钮（终态提示、换节点提示）：ISOLATED world 在 capture 阶段记下 isTrusted 的点击，
  // 页面脚本造不出 isTrusted 的事件，也碰不到这个变数。只看 userActivation 不够：使用者点了播放器任何地方，5 秒内页面脚本都能冒用
  var ownClickAt = 0;
  try {
    document.addEventListener("click", function (ev) {
      var t = ev && ev.target;
      if (ev.isTrusted && t && t.closest && t.closest("#cdn-switcher-terminal button,#cdn-switcher-toast button")) ownClickAt = Date.now();
    }, true);
  } catch (e) {}
  function userGesture() {
    try { return document.visibilityState === "visible" && Date.now() - ownClickAt < 1500; } catch (e) { return false; }
  }

  var isTopFrame = window.top === window;

  // ---- 問題回報：日誌／採樣／快照 → background（單一寫入者，寫進 storage.session）----
  function toBackground(msg) { try { chrome.runtime.sendMessage(msg, function () { void chrome.runtime.lastError; }); } catch (e) {} }
  function journal(k, d) { toBackground({ type: "CDN_SWITCHER_JOURNAL", entry: { t: Date.now(), k: k, d: d || {} } }); }
  var lastSnapAt = 0;
  function maybeStoreSnapshot(payload) {
    var now = Date.now();
    if (now - lastSnapAt < 5000) return;
    lastSnapAt = now;
    toBackground({ type: "CDN_SWITCHER_SNAPSHOT", payload: payload, url: location.href.split(/[?#]/)[0] });
  }

  var latestAutoTest = null; // 自动优化节点的进度（autotest-start/progress/end；安装后那次或卡顿时）
  // 「优化中」最长显示多久：MAIN 依节点数算好送来（maxMs）；送来的值不合理就用这个上限，免得 bug 让遮罩一直关不掉
  var AUTOTEST_MAX_MS = 10 * 60 * 1000;
  var speedTest = { running: false, results: [], total: 0, error: null, title: "", qn: "", avail: null };
  var speedTestHosts = []; // hosts of the current video run (from the popup); live runs have none
  var LIVE_ROUTES = ["ov", "ovb", "cn", "cnb"];
  // Same shape main-hook.js derives live hosts from (LIVE_HOST_RE there): any domain suffix is allowed
  var LIVE_HOST_RE = /^((?:[a-z0-9]+--)?)(ov|cn)-gotcha(\d+)(b?)(\.[a-z0-9.-]+)$/i;
  function isOwnSpeedtestRow(row) {
    if (typeof row.host !== "string") return false;
    if (row.route) return LIVE_ROUTES.indexOf(row.route) >= 0 && LIVE_HOST_RE.test(row.host);
    return speedTestHosts.indexOf(row.host) >= 0;
  }
  // "install" auto test: armed only when storage (which the page cannot write) says one is pending
  // at the time autotest-start arrives; a forged autotest-done with reason "install" is otherwise ignored.
  var installTestArmed = false;
  var installArmedHost = null; // armed 那一刻的节点设定（installSig）
  var INSTALL_SIG_KEYS = { installTestPending: false, cdnHost: "", cdnMode: "", videoEnabled: true };
  function installSig(items) { return [items.cdnHost || "", items.cdnMode || "", items.videoEnabled === false ? 0 : 1].join("|"); }
  // 开测（autotest-start）要先读 storage 才知道该不该 armed；读回来之前这一轮就结束了（刚开测就切到背景）：
  // 不 armed、也不清 storage 的旗标（等于没开测过，之后照常由前景分页来测）
  var installStartSeq = 0, installEndSeq = 0;
  // 分页在背景（或影片在子母画面，一律算背景）：isolated world 读到的 DOM 状态，页面脚本改不了
  function pageHidden() {
    try {
      if (document.visibilityState === "hidden" || document.pictureInPictureElement) return true;
      if (window.documentPictureInPicture && window.documentPictureInPicture.window) return true;
      var vs = document.getElementsByTagName("video");
      for (var i = 0; i < vs.length; i++) if (vs[i].webkitPresentationMode === "picture-in-picture") return true;
    } catch (e) {}
    return false;
  }
  // 安装后那次测速期间，分页曾经进过背景：autotest-end 可能晚几秒才到（卡住的连线 abort 后不一定马上结束），
  // 那时分页可能已经切回前景 —— 只看「讯息到的那一刻」会把该补测的那次漏掉，安装后的优化就再也不会跑
  var installSawHidden = false;
  function noteInstallHidden() { if (installStartSeq > installEndSeq && pageHidden()) installSawHidden = true; }
  try {
    document.addEventListener("visibilitychange", noteInstallHidden, true);
    ["enterpictureinpicture", "webkitpresentationmodechanged"].forEach(function (ev) { document.addEventListener(ev, noteInstallHidden, true); });
  } catch (e) {}

  function pushConfig(cfg) {
    try { window.localStorage.setItem(CFG_KEY, JSON.stringify(cfg)); } catch (e) {}
    try { window.postMessage({ __cdnSwitcher: 1, dir: "config", payload: cfg }, "*"); } catch (e) {}
  }

  var configSeq = 0;
  function loadAndPush() {
    try {
      var seq = ++configSeq;
      var keys = {}; for (var k0 in DEFAULTS) keys[k0] = DEFAULTS[k0];
      keys.cdnListMeta = null;
      chrome.storage.local.get(keys, function (items) {
        var cfg = {};
        for (var k in DEFAULTS) cfg[k] = items[k] === undefined ? DEFAULTS[k] : items[k];
        var meta = items.cdnListMeta;
        if (!cfg.cdnHost) cfg.cdnHost = (meta && meta.defaultHost) || "";
        // 沒有節點清單（第一次安裝還沒拿到、或更新後還沒拿到）＝擴充不啟用
        if (!meta || !meta.defaultHost || !cfg.cdnHost) cfg.enabled = false;
        if (!cfg.cdnHost) delete cfg.cdnHost; // main-hook 不收空的節點（會整份設定都不收），不送就沿用它的佔位值，反正 enabled 是 false
        function push(allowed) {
          if (seq !== configSeq) return;
          if (allowed !== true) cfg.enabled = false;
          pushConfig(cfg);
        }
        if (!cfg.enabled) push(false);
        else {
          try {
            chrome.runtime.sendMessage({ type: "CDN_SWITCHER_INTERVENTION_ALLOWED" }, function (allowed) {
              void chrome.runtime.lastError;
              push(allowed);
            });
          } catch (e) { push(false); }
        }
      });
    } catch (e) {}
  }

  // MAIN world 拿不到 chrome.i18n（页面 context 无扩充 API），toast / debug 叠层要用的
  // 语系文案由这里（ISOLATED world）代查後推过去，作法与 cfg 相同（localStorage + postMessage）。
  // 开局推一次；使用者在 popup 切换语言（uiMsgs 变更）时会再推一次。
  var MSGS_KEY = "__CDN_SWITCHER_MSGS__";
  var MSG_KEYS = [
    "mhTermText", "mhTermContinue", "mhTermDisable", "mhTermRetest",
    "mhCdnTargetOriginal", "mhCdnTargetBackup", "mhToastLiveFallback", "mhToastSwitched",
    "mhToastAutoSwitched", "mhToastTooFrequent", "mhToastDisableAuto",
    "liveRouteOv", "liveRouteOvB", "liveRouteCn", "liveRouteCnB", "nodeUnlisted"
  ];
  // 使用者在 popup 進階設定選了語言時，popup 會把該語系的整份文案存在 storage 的 uiMsgs，優先用它
  function localMsg(uiMsgs, k) { return (uiMsgs && uiMsgs[k]) || chrome.i18n.getMessage(k); }
  function pushMessages() {
    function push(uiMsgs) {
      var msgs = {};
      try { MSG_KEYS.forEach(function (k) { msgs[k] = localMsg(uiMsgs, k); }); } catch (e) {}
      try { window.localStorage.setItem(MSGS_KEY, JSON.stringify(msgs)); } catch (e) {}
      try { window.postMessage({ __cdnSwitcher: 1, dir: "messages", payload: msgs }, "*"); } catch (e) {}
    }
    try { chrome.storage.local.get({ uiMsgs: null }, function (items) { push(items.uiMsgs); }); } catch (e) { push(null); }
  }

  // 節點名稱對照（host → 名稱）：toast 與 debug 疊層只顯示名稱、不顯示伺服器網址。
  // 清單節點用清單的名稱（沒有名稱用「節點 N」）；使用者的自訂節點不在清單裡的，照他輸入的內容。
  // 只是顯示用：直接讀清單簽章裡的內容、不驗章（改寫網址用的設定照舊走 cdnListMeta 與 background）
  var NAMES_KEY = "__CDN_SWITCHER_NAMES__";
  function listOptions(stored) {
    try {
      var part = stored && typeof stored.jws === "string" ? stored.jws.split(".")[1] : "";
      if (!part) return [];
      var json = decodeURIComponent(escape(atob(part.replace(/-/g, "+").replace(/_/g, "/"))));
      var p = JSON.parse(json);
      return p && p.data && Array.isArray(p.data.options) ? p.data.options : [];
    } catch (e) { return []; }
  }
  function pushNames() {
    try {
      chrome.storage.local.get({ cdnList: null, customHosts: [], customNodeList: null, uiMsgs: null }, function (items) {
        var names = {};
        listOptions(items.cdnList).forEach(function (o, i) {
          if (!o || typeof o.value !== "string" || o.value === "backup") return;
          names[o.value] = typeof o.name === "string" && o.name ? o.name : localMsg(items.uiMsgs, "nodeFallbackName").replace("{n}", i + 1);
        });
        // 自訂節點：本機的列表與各帳號在帳號清單選的那一份（account_login 開著時用後者，見 cloud.js 的 customNodeList）都列進去，只是顯示用
        var listHosts = [], picks = items.customNodeList;
        if (picks && typeof picks === "object") Object.keys(picks).forEach(function (k) { if (picks[k] && Array.isArray(picks[k].hosts)) listHosts = listHosts.concat(picks[k].hosts); });
        (Array.isArray(items.customHosts) ? items.customHosts : []).concat(listHosts).forEach(function (h) { if (typeof h === "string" && !names[h]) names[h] = h; });
        try { window.localStorage.setItem(NAMES_KEY, JSON.stringify(names)); } catch (e) {}
        try { window.postMessage({ __cdnSwitcher: 1, dir: "names", payload: names }, "*"); } catch (e) {}
      });
    } catch (e) {}
  }

  // 启动即同步一次
  loadAndPush();
  pushMessages();
  pushNames();

  // 安装时没查到 IP（国家还没选、安装后的优化还没跑）：请 background 再查一次，第一支影片的优化就能用所在国家的清单
  // （查不到的话 background 安装时已经先放了「其他地区」的清单）
  if (isTopFrame) {
    try {
      chrome.storage.local.get({ countryAutoDone: false, installTestPending: false }, function (items) {
        if (!items.countryAutoDone && items.installTestPending) toBackground({ type: "CDN_SWITCHER_SELECT_COUNTRY" });
      });
    } catch (e) {}
    // 節點清單有沒有新版本（background 6 小時內不重問；還沒有清單時會馬上再試）
    toBackground({ type: "CDN_SWITCHER_CDN_LIST" });
  }

  // 測速工具（CDNSpeedTest.exe）測完後會用瀏覽器開 https://www.bilibili.com/#cdnsw-import=1.<host>,<host>…，
  // 這裡把節點交給 background 接到「自訂節點列表」後面（background 只收節點清單裡有的節點），
  // 拿掉網址上的 hash 免得重新整理又匯入一次，再在頁面上提示結果。
  // 功能開關 account_login 開著時 background 不收這種網址（reason: "account"），提示改用新版測速工具。
  // 新版測速工具把清單存進帳號，開的是只帶清單編號的 #cdnsw-import=2.<32 碼小寫 hex>：交給 background 套用帳號裡的那一份（importList）
  var IMPORT_RE = /^#cdnsw-import=1\.([a-z0-9.,-]+)$/i;
  var IMPORT_LIST_RE = /^#cdnsw-import=2\.([0-9a-f]{32})$/;
  var IMPORT_LIST_TOAST = { "signed-out": "importListToastSignedOut", "not-found": "importListToastNotFound", "no-access": "importListToastNoAccess", empty: "importListToastEmpty" };
  function importToast(key, n, name) {
    try {
      chrome.storage.local.get({ uiMsgs: null }, function (items) {
        showImportToast(localMsg(items.uiMsgs, key).replace("{n}", n).replace("{name}", function () { return name || ""; }));
      });
    } catch (e) {}
  }
  // 功能開關關著時 background 回 off：什麼都不做（hash 也留著，跟以前不認得這種網址時一樣）
  function importList(id) {
    try {
      chrome.runtime.sendMessage({ type: "CDN_SWITCHER_IMPORT_LIST", id: id }, function (r) {
        void chrome.runtime.lastError;
        if (r && r.off) return;
        try { history.replaceState(null, "", location.pathname + location.search); } catch (e) {}
        // 成功：已經在用自訂節點列表就是「現在就會使用」，否則提示去擴充選單選它
        importToast(r && r.ok ? (r.active ? "importListToastInUse" : "importListToastOk") : (r && IMPORT_LIST_TOAST[r.reason]) || "importToastFail", r && r.total, r && r.name);
      });
    } catch (e) {}
  }
  function importFromHash() {
    if (window.top !== window) return;
    var list = IMPORT_LIST_RE.exec(location.hash || "");
    if (list) { importList(list[1]); return; }
    var m = IMPORT_RE.exec(location.hash || "");
    if (!m) return;
    try { history.replaceState(null, "", location.pathname + location.search); } catch (e) {}
    var hosts = m[1].toLowerCase().split(",").filter(Boolean).slice(0, 50);
    try {
      chrome.runtime.sendMessage({ type: "CDN_SWITCHER_IMPORT_CUSTOM", hosts: hosts }, function (r) {
        void chrome.runtime.lastError;
        var key = r && r.reason === "account" ? "importToastAccount" : !r || !r.ok ? "importToastFail" : r.added ? "importToastOk" : "importToastNone";
        importToast(key, r && r.added);
      });
    } catch (e) {}
  }
  function showImportToast(text) {
    function show() {
      var el = document.createElement("div");
      el.textContent = text;
      el.style.cssText = "position:fixed;left:50%;top:24px;transform:translateX(-50%);z-index:2147483647;" +
        "max-width:min(560px,90vw);padding:14px 20px;border-radius:10px;background:#00AEEC;color:#fff;" +
        "font:600 15px/1.5 -apple-system,'Segoe UI','Microsoft JhengHei',sans-serif;box-shadow:0 6px 24px rgba(0,0,0,.25);cursor:pointer";
      el.addEventListener("click", function () { el.remove(); });
      document.documentElement.appendChild(el);
      setTimeout(function () { el.remove(); }, 15000);
    }
    if (document.body) show(); else document.addEventListener("DOMContentLoaded", show);
  }
  importFromHash();
  // 已經停在 B 站頁面時再開匯入網址（例如 iPad 掃 QR code 開在同一個分頁），只換 hash、頁面不會重新載入，靠 hashchange 接
  window.addEventListener("hashchange", importFromHash);

  // chrome.storage 变更 → 重新推送
  try {
    chrome.storage.onChanged.addListener(function (changes, area) {
      if (area !== "local") return;
      loadAndPush();
      if (changes.uiMsgs) pushMessages();
      if (changes.cdnList || changes.customHosts || changes.customNodeList || changes.uiMsgs) pushNames();
    });
  } catch (e) {}

  // 收 MAIN 的 debug 回报（自动回退是 MAIN world 内部的静默行为，不写回 storage）
  window.addEventListener("message", function (ev) {
    if (ev.source !== window) return;
    var d = ev.data;
    if (!d || d.__cdnSwitcher !== 1) return;
    if (d.dir === "debug") { latestDebug = d.payload || null; if (isTopFrame && latestDebug) maybeStoreSnapshot(latestDebug); return; }
    if (d.dir === "journal" && d.payload && isTopFrame) { toBackground({ type: "CDN_SWITCHER_JOURNAL", entry: d.payload }); return; }
    if (d.dir === "sample" && d.payload && isTopFrame) { toBackground({ type: "CDN_SWITCHER_SAMPLE", row: d.payload }); return; }
    // 安装后那次自动优化节点（main-hook 的 reason "install"）：进度给 popup 显示「当前节点速度不佳，优化中」（卡顿救援没有任何 UI，不送这些讯息）；
    // 安装后那次一开始就把旗标清掉，之后不论结果都不再测
    if (d.dir === "autotest-start" && d.payload) {
      var maxMs = Number(d.payload.maxMs);
      latestAutoTest = { running: true, reason: d.payload.reason || "", total: d.payload.total || 0, done: 0,
        startedAt: Date.now(), maxMs: maxMs > 0 && maxMs < AUTOTEST_MAX_MS ? maxMs : AUTOTEST_MAX_MS };
      if (d.payload.reason === "install") {
        try {
          var seq = ++installStartSeq;
          installSawHidden = pageHidden();
          chrome.storage.local.get(INSTALL_SIG_KEYS, function (items) {
            if (installEndSeq >= seq) return;
            installTestArmed = !!items.installTestPending;
            installArmedHost = installSig(items); // 补测（rerun）前要确认使用者没有自己改过节点设定
            if (items.installTestPending) chrome.storage.local.set({ installTestPending: false });
          });
        } catch (e) {}
      }
      return;
    }
    if (d.dir === "autotest-progress" && d.payload) { if (latestAutoTest) latestAutoTest.done = d.payload.done || 0; return; }
    if (d.dir === "autotest-end") {
      if (latestAutoTest) latestAutoTest.running = false;
      // 安装后那一次结束（不论有没有选到节点、是不是作废）：这个 frame 一律解除 armed，
      // 不然测完没换节点时 armed 会一直悬着（main-hook 先送 autotest-done 再送 autotest-end，不影响正常写入）。
      // 因为分页切到背景而作废（rerun）：把旗标还回 storage，让之后任何一个前景分页接手补测。只在这些条件都成立时才还：
      //  - 真的 armed（开测时 storage 确实有 installTestPending），页面伪造这个讯息造不出原本没有的测速；
      //  - 分页真的在背景（见下方）；
      //  - 使用者在测的期间没有自己改节点设定（节点、清单／自订模式、开关跟开测时一样，installTestPending 还是 false）——popup 选节点会取消安装后的优化
      if (d.payload && d.payload.reason === "install") {
        var sawHidden = installSawHidden || pageHidden();
        var wasArmed = installTestArmed, armedHost = installArmedHost;
        installTestArmed = false; installArmedHost = null; installEndSeq = installStartSeq; installSawHidden = false;
        // 分页真的进过背景才补（测的期间曾经 hidden／子母画面，或现在就是）：isolated world 读到的状态页面脚本改不了，
        // 分页从头到尾都在前景时的 rerun（伪造的）一律不理
        if (d.payload.rerun && wasArmed && sawHidden) {
          try {
            chrome.storage.local.get(INSTALL_SIG_KEYS, function (items) {
              if (items.installTestPending || installSig(items) !== armedHost) return;
              chrome.storage.local.set({ installTestPending: true });
            });
          } catch (e) {}
        }
      }
      return;
    }
    // 换节点后的提示按了「关闭优化」：把「速度不佳时自动优化节点」关掉（全域，所有分页都生效；跟 popup 的开关同一个设定）。
    // 页面脚本也能送这两则讯息：要真的是使用者刚刚点了（userGesture），而且分页在前景
    if (d.dir === "auto-fallback-off" && isTopFrame) {
      if (!userGesture()) { journal("ui.autoOff", { rejected: 1 }); return; }
      try { chrome.storage.local.set({ autoFallback: false }); } catch (e) {}
      return;
    }
    // 终态提示按了「重新测速选节点」：请 background 打开 popup 并自动开始手动测速。10 秒内只理一次
    if (d.dir === "open-speedtest" && isTopFrame) {
      if (!userGesture()) { journal("ui.term", { retest: 1, rejected: 1 }); return; }
      if (Date.now() - openStAt < 10000) return;
      openStAt = Date.now();
      try {
        chrome.runtime.sendMessage({ type: "CDN_SWITCHER_OPEN_SPEEDTEST" }, function (r) {
          void chrome.runtime.lastError;
          journal("ui.term", { retest: 1, popup: r && r.popup ? 1 : 0, why: (r && r.why) || (r ? "" : "no-response"), tries: (r && r.tries) || 1 });
        });
      } catch (e) {}
      return;
    }
    if (d.dir === "speedtest-meta" && d.payload) {
      speedTest.title = d.payload.title || "";
      speedTest.qn = d.payload.qn || "";
      return;
    }
    if (d.dir === "speedtest-avail" && d.payload) { speedTest.avail = d.payload.avail || null; return; }
    if (d.dir === "speedtest-progress" && d.payload) {
      // Page-forgeable as well; results only feed the popup's list, but still refuse rows that
      // are not part of the run we started (video: the host list from the popup; live: a known route on a CDN host).
      if (!isOwnSpeedtestRow(d.payload)) return;
      // 直播测速一条线路会分几次回报（起播 → 持续），以 route 合并成同一笔；点播测速没有 route，照旧依序追加
      var idx = -1;
      if (d.payload.route) for (var i = 0; i < speedTest.results.length; i++) if (speedTest.results[i].route === d.payload.route) { idx = i; break; }
      if (idx >= 0) { for (var k in d.payload) speedTest.results[idx][k] = d.payload[k]; }
      else speedTest.results.push(d.payload);
      return;
    }
    // 安装后那一次测完：把选到的节点存成使用者选的节点（storage 变更会再推回 MAIN，由它做播放器内重载）。
    // 存之前再确认一次设定：期间使用者自己换了节点（cdnHost 已不是开测时的 from），就不覆盖。不看开关，但要先经过上面的 installTestArmed。
    // 卡顿时那次（"stall"）只在发生的分页覆写、不写设定（main-hook 的 applyRescuePick），这里一律不收
    // Security: any script running in the page context (bilibili's own, third-party SDKs, other
    // extensions) can post a forged "autotest-done", and whatever host we store here is applied to
    // every segment request in every tab from then on. Every condition below reads storage, which
    // the page cannot write: the host must be in autoSpeedHosts (the list the test was asked to
    // measure), only "install" is accepted and it needs a real pending test, and videoEnabled
    // is never touched from here (auto tests only run while video override is on anyway).
    if (d.dir === "autotest-done" && d.payload && typeof d.payload.host === "string") {
      var p = d.payload;
      journal("ui.speedtest", { phase: "apply", kind: "auto-" + (p.reason || ""), host: p.host, from: p.from });
      if (p.reason !== "install") return;
      var armed = installTestArmed;
      installTestArmed = false;
      if (!armed) return;
      try {
        chrome.storage.local.get({ cdnHost: DEFAULTS.cdnHost, autoSpeedHosts: [], cdnListMeta: null }, function (items) {
          if (!Array.isArray(items.autoSpeedHosts) || items.autoSpeedHosts.indexOf(p.host) < 0) return;
          if ((items.cdnHost || (items.cdnListMeta && items.cdnListMeta.defaultHost) || "") !== p.from) return;
          chrome.storage.local.set({ cdnHost: p.host });
        });
      } catch (e) {}
      return;
    }
    if (d.dir === "speedtest-done") {
      speedTest.running = false;
      speedTest.error = (d.payload && d.payload.error) || null;
      // 手動測速結束：記前三名（影片：bps；直播：起播毫秒）與錯誤，回報頁用來判斷「節點是測速選錯的」還是「選對了但現在壞了」
      var rs = speedTest.results.slice().filter(function (r) { return r && !r.error; });
      rs.sort(function (a, b) { return (b.bps || 0) - (a.bps || 0) || ((a.startup && a.startup.avg) || 9e9) - ((b.startup && b.startup.avg) || 9e9); });
      journal("ui.speedtest", { phase: "done", kind: speedTest.total === 4 && rs.length && rs[0].route ? "live" : "video", tested: speedTest.results.length, total: speedTest.total, error: speedTest.error || "",
        top: rs.slice(0, 3).map(function (r) { return (r.route || (r.host || "").replace(/\.bilivideo\.(com|cn)$/i, "")) + ":" + (r.bps != null ? Math.round(r.bps / 1024) + "k" : Math.round((r.startup && r.startup.avg) || 0) + "ms"); }) });
      return;
    }
  });

  // popup 的测速页开着（按过手动测速）：MAIN 暂停这个分页的自动优化，测速页关掉时要通知它（speedtest-closed）。
  // 正常靠长连线断线（见下方 onConnect）；Safari 关 popup 时不一定送 onDisconnect、或测速指令比断线晚到，
  // 所以另外看心跳：测速页每秒会来问进度（CDN_SWITCHER_GET_SPEEDTEST），超过 5 秒没来就当成关了
  var ST_POPUP_TIMEOUT_MS = 5000;
  var stPopupSeenAt = 0, stPopupTimer = null;
  function stPopupAlive() {
    stPopupSeenAt = Date.now();
    if (stPopupTimer) return;
    stPopupTimer = setInterval(function () { if (Date.now() - stPopupSeenAt > ST_POPUP_TIMEOUT_MS) stPopupGone(); }, 1000);
  }
  // 测速页关了（心跳逾时或长连线断线）：跟 onDisconnect 一样中止手动测速，再通知 MAIN 恢复自动优化
  function stPopupGone() {
    speedTest.running = false;
    try { window.postMessage({ __cdnSwitcher: 1, dir: "speedtest-stop" }, "*"); } catch (e) {}
    stPopupClosed();
  }
  function stPopupClosed() {
    if (stPopupTimer) { clearInterval(stPopupTimer); stPopupTimer = null; }
    try { window.postMessage({ __cdnSwitcher: 1, dir: "speedtest-closed" }, "*"); } catch (e) {}
  }

  // 回应 popup 查询 / 测速指令。只由最上层 frame 回应：iPad Safari 送讯息时不能指定 frameId: 0（见 popup.js 的 sendToTop），
  // 会送到所有 frame，iframe 里的 bridge 不能抢着回应
  try {
    chrome.runtime.onMessage.addListener(function (msg, sender, sendResponse) {
      if (!isTopFrame) return;
      if (msg && msg.type === "CDN_SWITCHER_GET_DEBUG") {
        // 顺便通知 MAIN：popup 开着了，直播间可以开始探测各线路是否存在（懒探测，见 main-hook.js）
        try { window.postMessage({ __cdnSwitcher: 1, dir: "debug-poll" }, "*"); } catch (e) {}
        // 超过最长时间还没收到 autotest-end（MAIN 卡住或讯息掉了）：当作已结束，popup 的遮罩就会关掉
        if (latestAutoTest && latestAutoTest.running && Date.now() - latestAutoTest.startedAt > latestAutoTest.maxMs) latestAutoTest.running = false;
        sendResponse({ debug: latestDebug, autoTest: latestAutoTest });
        return true;
      }
      if (msg && msg.type === "CDN_SWITCHER_RUN_SPEEDTEST") {
        // 一律直接开新一轮：MAIN world 若前一轮还在跑，runSpeedTest 自己会中断旧的再开始
        // （用 generation 计数器隔开新旧两轮的 continuation，见 main-hook.js）
        var hosts = Array.isArray(msg.hosts) ? msg.hosts : [];
        speedTestHosts = hosts.slice();
        speedTest = { running: true, results: [], total: hosts.length, error: null, title: speedTest.title, qn: speedTest.qn, avail: null };
        stPopupAlive();
        journal("ui.speedtest", { phase: "start", kind: "video", hosts: hosts.length });
        try { window.postMessage({ __cdnSwitcher: 1, dir: "speedtest-run", payload: { hosts: hosts, limits: msg.limits || null } }, "*"); } catch (e) {}
        sendResponse({ ok: true });
        return true;
      }
      if (msg && msg.type === "CDN_SWITCHER_RUN_LIVE_SPEEDTEST") {
        speedTestHosts = [];
        speedTest = { running: true, results: [], total: 4, error: null, title: speedTest.title, qn: speedTest.qn, avail: null };
        journal("ui.speedtest", { phase: "start", kind: "live" });
        try { window.postMessage({ __cdnSwitcher: 1, dir: "livetest-run", payload: { limits: msg.limits || null } }, "*"); } catch (e) {}
        sendResponse({ ok: true });
        return true;
      }
      if (msg && msg.type === "CDN_SWITCHER_CLEAR_AUTO") {
        try { window.postMessage({ __cdnSwitcher: 1, dir: "auto-clear" }, "*"); } catch (e) {}
        sendResponse({ ok: true });
        return true;
      }
      if (msg && msg.type === "CDN_SWITCHER_STOP_SPEEDTEST") {
        if (speedTest.running) journal("ui.speedtest", { phase: "stop" });
        speedTest.running = false;
        try { window.postMessage({ __cdnSwitcher: 1, dir: "speedtest-stop" }, "*"); } catch (e) {}
        sendResponse({ ok: true });
        return true;
      }
      if (msg && msg.type === "CDN_SWITCHER_GET_SPEEDTEST") {
        if (stPopupTimer) stPopupAlive();
        sendResponse({ speedTest: speedTest });
        return true;
      }
      if (msg && msg.type === "CDN_SWITCHER_GET_DEBUG_FRESH") {
        // 回報頁要「此刻」的快照：先叫 MAIN flush，再把最新的一份回去（flush 經 postMessage 要下一個 tick 才到，稍等）
        try { window.postMessage({ __cdnSwitcher: 1, dir: "debug-flush" }, "*"); } catch (e) {}
        setTimeout(function () { sendResponse({ debug: latestDebug, url: location.href.split(/[?#]/)[0] }); }, 150);
        return true;
      }
    });
  } catch (e) {}

  // popup 开一条 "cdn-switcher-speedtest" 长连线来标记「测速页开着」；不论是按返回主动断线、
  // 还是直接关掉 popup（浏览器自动断线），content script 都会收到 onDisconnect → 立刻中止测速，
  // 并通知 MAIN 测速页关了（speedtest-closed）：按下手动测速后暂停的自动优化从这时恢复
  try {
    chrome.runtime.onConnect.addListener(function (port) {
      if (!isTopFrame || !port || port.name !== "cdn-switcher-speedtest") return;
      port.onDisconnect.addListener(stPopupGone);
    });
  } catch (e) {}

  // Test seam: only the unit-test harness (test/helpers/load.mjs) defines __BCS_TEST__.
  if (globalThis.__BCS_TEST__ && typeof globalThis.__BCS_TEST__.register === "function") {
    globalThis.__BCS_TEST__.register("bridge", {
      IMPORT_RE: IMPORT_RE, IMPORT_LIST_RE: IMPORT_LIST_RE, importFromHash: importFromHash, DEFAULTS: DEFAULTS,
      speedTest: function () { return speedTest; }, latestDebug: function () { return latestDebug; }, latestAutoTest: function () { return latestAutoTest; },
      markOwnClick: function () { ownClickAt = Date.now(); } // jsdom 造不出 isTrusted 的点击
    });
  }
})();
