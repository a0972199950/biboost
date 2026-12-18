/**
 * 背景腳本：
 *  1) 更新時補記「從哪個版本升上來」
 *  2) 收下測速工具（CDNSpeedTest.exe）推薦的節點，接到「自訂節點列表」後面（見 bridge.js 的匯入網址）；
 *     功能開關 account_login 開著時改成套用測速工具存進帳號的那一份清單（只帶清單編號的匯入網址）
 *  3) 問題回報用的診斷日誌：收 bridge / popup 送來的事件、採樣與快照，單一寫入者序列化寫進 storage.session，
 *     回報頁（report.html）送出時讀取。關瀏覽器就清空；只保留最近 10 分鐘。
 *  4) popup 按「問題回報」時開獨立視窗顯示回報頁（沒有視窗 API 的環境退回新分頁）
 *  5) 依 IP 選國家與該國第一個節點：全新安裝時（並標記「第一支影片在背景優化一次」installTestPending，見 main-hook.js）、
 *     安裝時沒查到 IP 而第一次打開 B 站頁面時（bridge.js 要求）、更新時替從沒選過節點的人補選
 *  6) 節點清單（伺服器下發，見 cdn-list.js）：安裝／更新時馬上去拿；拿不到就每分鐘重試，拿到才跑 5)。
 *     沒有清單時擴充不啟用（bridge.js）。之後 B 站頁面或 popup 打開時檢查新版本（6 小時內不重問），
 *     有新版本就替用國家清單的人更新卡頓時要測的節點（autoSpeedHosts）；使用者正在用的節點不動
 *  7) 雲端備份（cloud.js）的自動同步；全新安裝時的歡迎頁（一律開；雲端備份那塊由歡迎頁自己看功能開關）
 *  8) 新舊版首頁（實驗性）：改 B 站的兩個站點偏好 cookie，見下方 HV_*
 *  9) 問卷與匿名統計（survey.js）：頁面端（survey-page.js）要求的心跳／地區限定計數／問卷的開始與送出；公告裡的問卷連結；
 *     測試用的 console 指令 bbSurvey()（在 Service Worker 的 console 叫出問卷）
 * 10) 認領舊的問題回報：登記成功時把本機回報紀錄（reportHistory）裡有 issue 編號的那幾筆送到帳號（POST /me/reports/claim），
 *     伺服器能對上的掛到帳號，帳號頁就看得到。見下方 REPORT_CLAIM_*
 *
 * 1) 1.5.x 以前不會記錄 installedVersion，popup 沒辦法分辨「舊使用者剛更新」與「全新安裝」。
 * 瀏覽器在更新時會把 previousVersion 帶進 onInstalled，不用舊版配合，這裡把它補寫成 installedVersion，
 * popup 的 checkVersionUpdate() 就會把 (previousVersion, 目前版本] 之間的更新內容彈出來。
 * 全新安裝（reason = install）不處理，維持「新使用者不彈」。
 */
// Chrome／Safari 的 background 是 service worker，要自己載入；Firefox 在 manifest 的 background.scripts 裡已經先載入
if (typeof BBCdnList === "undefined" && typeof importScripts === "function") importScripts("common.js", "cdn-list.js", "features.js", "cloud.js", "survey-core.js", "survey.js");
var backgroundAccess;
if (typeof importScripts === "function") {
  try { importScripts("private/membership.js"); } catch (e) {}
  try { importScripts("private/background-extras.js"); } catch (e) {}
  if (globalThis.BBMembership) globalThis.BBMembership.attachBackground(hvAccessChanged);
  backgroundAccess = Promise.resolve(globalThis.BBMembership);
} else if (globalThis.BBMembership) {
  // Firefox 打包版：manifest 的 background.scripts 已經同步載入私人模組，鬧鐘的 listener 要在這裡同步掛上
  globalThis.BBMembership.attachBackground(hvAccessChanged);
  backgroundAccess = Promise.resolve(globalThis.BBMembership);
} else if (typeof document !== "undefined" && !globalThis.__BCS_TEST__) {
  // Firefox 使用背景頁，沒有 importScripts（開發時直接載入 src/ 的情況）。
  backgroundAccess = BBFeatures.loadOptionalScript(chrome.runtime.getURL("private/membership.js"))
    .then(function () {
      var access = globalThis.BBMembership;
      if (access) access.attachBackground(hvAccessChanged);
      if (access) BBFeatures.loadOptionalScript(chrome.runtime.getURL("private/background-extras.js"));
      return access;
    });
} else {
  backgroundAccess = Promise.resolve(globalThis.BBMembership);
}

function interventionAllowed() {
  return accountNodeGate().then(function (ok) {
    if (!ok) return false;
    return backgroundAccess.then(function (access) {
      if (!access) return true;
      return BBFeatures.load().then(access.masterAccess).then(function (result) { return result.ok; });
    });
  });
}

// 功能開關 account_login 開著時，自訂節點列表只用這個瀏覽器在帳號清單裡選的那一份（cloud.js 的 selectedNodeHosts），
// 本機的 customHosts（手動加的、測速工具匯入的、雲端同步來的）一律不生效。頁面每次要設定（bridge.js 的 CDN_SWITCHER_INTERVENTION_ALLOWED）都先檢查：
//   用自訂節點列表、而且選了一份有節點的：目前的節點（cdnHost）要在那一份裡，自動測速（autoSpeedHosts）測的就是那一份；
//   其他情況（沒用自訂節點列表，包括 cdnMode 是空的；或還沒選、選的那一份是空的）：節點要是節點清單裡的（或選的那一份裡的），
//     否則改用目前國家的第一個節點；自動測速只留節點清單裡的（或選的那一份裡的）
//   用自訂節點列表時，接手時保留的那一個節點（cloud.js 的 keptNode：每個帳號各記、只有那一個、要是目前的節點）也放行，但自動測速不測它。
// 不對的就改寫 storage、這一次回「不允許」（頁面這次先不介入），改寫觸發 storage 變動，bridge 再要一次設定時就是對的。
// 用自訂節點列表、還沒選過清單時，先自動接手帳號裡搬過去的那一份（cloud.js 的 autoPickNodeList，保留目前的節點）：
//   等它做完再檢查一次（最多等 AUTO_PICK_WAIT_MS；等不到就這一次不介入、不改節點，選好時 storage 變動會讓頁面再要一次設定），
//   免得在接手之前就把要保留的節點換掉。
// 沒登入時先清掉本機的自訂節點（cloud.js 的 clearSignedOutCustom），有清就這一次不介入（同上，storage 變動後頁面再要一次）。
// 開關關著不檢查、不改任何東西
var AUTO_PICK_WAIT_MS = 5000;
function accountNodeFix(s, data, hosts, kept) {
  var known = { base: true, backup: true };
  (data.options || []).forEach(function (o) { if (o && typeof o.value === "string") known[o.value] = true; });
  var strict = s.cdnMode === "custom" && hosts.length > 0;
  var ok = function (h) { return hosts.indexOf(h) >= 0 || !strict && known[h] === true; };
  var patch = {}, host = s.cdnHost;
  var isKept = strict && !!kept && host === kept;
  if (host && !ok(host) && !isKept) patch.cdnHost = strict ? hosts[0] : BBCdnList.countryHosts(data, s.cdnCountry)[0] || BBCdnList.defaultHost(data);
  var auto = Array.isArray(s.autoSpeedHosts) ? s.autoSpeedHosts : [];
  var want = s.cdnMode === "custom" ? hosts : auto.filter(ok);
  if (auto.join("|") !== want.join("|")) patch.autoSpeedHosts = want;
  return Object.keys(patch).length ? patch : null;
}
function accountNodeGate(picked) {
  return accountLoginOn().then(function (on) {
    if (!on) return true;
    return BBCloud.clearSignedOutCustom().then(function (cleared) { return cleared ? false : accountNodeCheck(picked); });
  });
}
function accountNodeCheck(picked) {
  return Promise.all([storageGet(["cdnMode", "cdnHost", "cdnCountry", "autoSpeedHosts", "cloudAccount", BBCloud.NODE_LIST_KEY]), BBCdnList.load()]).then(function (a) {
    if (!a[1]) return true; // 沒有節點清單時 bridge 本來就不啟用
    var s = a[0], data = a[1].data;
    return Promise.all([BBCloud.selectedNodeListId(s, s.cloudAccount), BBCloud.selectedNodeHosts(s), BBCloud.keptNode(s)]).then(function (r) {
      var fix = function () {
        var patch = accountNodeFix(s, data, r[1], r[2]);
        if (!patch) return true;
        return new Promise(function (done) { chrome.storage.local.set(patch, done); }).then(function () { return false; });
      };
      if (picked || r[0] || s.cdnMode !== "custom" || !s.cloudAccount || !s.cloudAccount.token) return fix();
      var timer;
      var wait = new Promise(function (done) { timer = setTimeout(function () { done("timeout"); }, AUTO_PICK_WAIT_MS); });
      return Promise.race([BBCloud.autoPickNodeList(s), wait]).then(function (tried) {
        clearTimeout(timer);
        if (tried === "timeout") return false;
        return tried ? accountNodeGate(true) : fix(); // 試過了：重新讀選好的清單再檢查一次（不再試）
      });
    });
  });
}
// 目前的節點換了（使用者自己換、自動測速換、上面改掉不能用的）：接手時保留的節點就不再放行
try {
  chrome.storage.onChanged.addListener(function (changes, area) {
    if (area === "local" && changes.cdnHost) BBCloud.dropKeptNodes(changes.cdnHost.newValue).catch(function () {});
    // 登出了：開關開著就清掉本機的自訂節點（不用等下一次播放）
    if (area === "local" && changes.cloudAccount && !(changes.cloudAccount.newValue && changes.cloudAccount.newValue.token)) {
      accountLoginOn().then(function (on) { if (on) return BBCloud.clearSignedOutCustom(); }).catch(function () {});
    }
  });
} catch (e) {}

// 7) 雲端備份（cloud.js）：自動同步在這裡跑（監看設定變動、上傳到雲端）
BBCloud.attachBackground();

// 10) 認領舊的問題回報（跟功能開關 account_login 無關：在登記成功的當下送一次，伺服器當場把舊回報建好、掛到帳號）
//   條件：登入（BBCloud.account，跟著商店版／開發版的環境）、帳號有 email、這個帳號已經登記（freeRegistration 綁的是目前的登入，
//     同 survey.js 的 isRegistered：status 是 claimed、api 與 email〔小寫〕都跟目前的登入一樣）、這台電腦這個帳號還沒成功送過（reportHistoryClaimed）、
//     reportHistory 裡有 issue 編號（n）的舊紀錄。送 { items: [{ n, url, t, type }] }（最多最新的 REPORT_CLAIM_MAX 筆）。
//   只有 2xx 才記 reportHistoryClaimed = { api, email（小寫）, at }（同 freeRegistration 的綁帳號方式），並刪掉 popup 的連結快取（reportLinkCache），
//     下次開 popup 就重問。失敗不影響登記，也不重試（漏掉一些可以接受）。沒有舊紀錄就什麼都不送、也不記。
//   觸發：只有 freeRegistration 寫入（登記成功）。登入、換帳號、瀏覽器啟動、安裝／更新都不送。
//   同一時間只跑一個：觸發後等 REPORT_CLAIM_DELAY_MS 再跑（連續的變動併成一次）；跑的途中又觸發，跑完再跑一次（那時有旗標就不會再送）
var REPORT_CLAIM_FLAG = "reportHistoryClaimed";
var REPORT_CLAIM_MAX = 200; // 伺服器一次最多收 200 筆（超過整批被拒）
var REPORT_CLAIM_DELAY_MS = 1000;
var REPORT_LINK_CACHE = "reportLinkCache"; // popup.js 的連結快取（storage.session）
function claimAccountKey(acc) { return { api: (acc && acc.api) || "", email: String((acc && acc.email) || "").toLowerCase() }; }
function claimedFor(flag, acc) {
  var key = claimAccountKey(acc);
  return !!flag && !!key.email && flag.api === key.api && flag.email === key.email;
}
// 這個帳號已經登記：freeRegistration 綁的是目前的登入（同 survey.js 的 isRegistered）
function registeredFor(reg, acc) { return !!reg && reg.status === "claimed" && claimedFor(reg, acc); }
// reportHistory → 要認領的舊紀錄（有正整數 issue 編號的）
function legacyReportItems(list) {
  return (Array.isArray(list) ? list : []).filter(function (r) {
    // 伺服器的 t 是必填的整數：缺 t 的一筆會讓整批被拒，所以跳過（也對不上 issue 的建立時間）
    return r && r.v !== 2 && Number.isSafeInteger(r.n) && r.n > 0 && Number.isSafeInteger(r.t) && r.t >= 0;
  }).slice(-REPORT_CLAIM_MAX).map(function (r) {
    return { n: r.n, url: typeof r.url === "string" ? r.url : null, t: r.t, type: typeof r.type === "string" ? r.type : null };
  });
}
// 跑一次。回傳結果（測試用）：signed-out、unregistered（這個帳號還沒登記）、done（已經送過）、empty、claimed、failed
function claimReportsOnce() {
  return BBCloud.account().then(function (acc) {
    if (!acc || !acc.email) return "signed-out";
    return storageGet([REPORT_CLAIM_FLAG, "reportHistory", "freeRegistration"]).then(function (s) {
      if (!registeredFor(s.freeRegistration, acc)) return "unregistered";
      if (claimedFor(s[REPORT_CLAIM_FLAG], acc)) return "done";
      var items = legacyReportItems(s.reportHistory);
      if (!items.length) return "empty";
      return BBCloud.authed("POST", "/me/reports/claim", { items: items }, acc.token).then(function () {
        var flag = claimAccountKey(acc);
        flag.at = Date.now();
        var o = {}; o[REPORT_CLAIM_FLAG] = flag;
        var linkStore = chrome.storage.session || chrome.storage.local;
        return Promise.all([
          new Promise(function (r) { chrome.storage.local.set(o, r); }),
          new Promise(function (r) { try { linkStore.remove(REPORT_LINK_CACHE, function () { void chrome.runtime.lastError; r(); }); } catch (e) { r(); } })
        ]).then(function () { return "claimed"; });
      });
    });
  }).catch(function () { return "failed"; });
}
var claimRunning = null, claimAgain = false, claimTimer = null;
function runReportClaim() {
  if (claimRunning) { claimAgain = true; return claimRunning; }
  claimRunning = claimReportsOnce().then(function (result) {
    claimRunning = null;
    if (!claimAgain) return result;
    claimAgain = false;
    return runReportClaim();
  });
  return claimRunning;
}
function scheduleReportClaim() {
  if (claimTimer) clearTimeout(claimTimer);
  claimTimer = setTimeout(function () { claimTimer = null; runReportClaim(); }, REPORT_CLAIM_DELAY_MS);
}
// 觸發的 listener 掛在檔案最後（onInstalled、onStartup 的主要 listener 先掛）
// 全新安裝開歡迎頁（小視窗，跟問題回報一樣）。登入／雲端備份那塊只在功能開關 account_login 開著時出現（welcome.js）
function openWelcome() {
  openExtWindow(chrome.runtime.getURL("welcome.html"), 500, 700);
}
// 歡迎頁按「開始使用」：關掉歡迎視窗，在一般視窗打開擴充的 popup 一次。
// action.openPopup：Chrome 127 起不用政策安裝也能呼叫；Firefox 要使用者手勢、其他環境沒有 → 打不開就算了
// popup 已經開著時不再呼叫 openPopup：Chrome 在 popup 開著時呼叫 openPopup 會失敗（"Failed to open popup."），
// 而且會把開著的那個 popup 關掉（2026-12-01 用 Chrome for Testing 實測）。登入小視窗完成（包括在選用模組的畫面按了任何按鈕）時
// popup 已經開著（例如使用者自己點開、或停在側邊），就只關登入視窗，popup 自己會跟著登入狀態重畫
function popupIsOpen() {
  if (!chrome.runtime.getContexts) return Promise.resolve(false);
  return Promise.resolve().then(function () { return chrome.runtime.getContexts({ contextTypes: ["POPUP"] }); })
    .then(function (c) { return !!(c && c.length); }, function () { return false; });
}
function finishWelcome(tabId) {
  var close = tabId != null
    ? new Promise(function (r) { chrome.tabs.remove(tabId, function () { void chrome.runtime.lastError; r(); }); })
    : Promise.resolve();
  return close.then(popupIsOpen).then(function (open) {
    if (open || !chrome.action || typeof chrome.action.openPopup !== "function" || !chrome.windows) return;
    return new Promise(function (r) {
      chrome.windows.getLastFocused({ windowTypes: ["normal"] }, function (w) {
        void chrome.runtime.lastError;
        if (!w) return r();
        chrome.windows.update(w.id, { focused: true }, function () {
          void chrome.runtime.lastError;
          try { Promise.resolve(chrome.action.openPopup({ windowId: w.id })).catch(function () {}).then(r); } catch (e) { r(); }
        });
      });
    });
  });
}

// 從 popup 登入（cloud.js 的 startLogin 開的小視窗）完成：auth.html 送 CDN_SWITCHER_LOGIN_DONE。
// 關掉登入視窗（分頁），在一般視窗重新打開 popup，popup 看到 cloudOpenOnPopup 就打開雲端備份視窗——只留 popup 這一個。
// popup 本來就開著（例如固定在旁邊）就只關登入分頁，它自己會跟著登入狀態重畫。打不開 popup（Firefox 要使用者手勢等）回 false，
// auth.html 照舊在登入視窗裡顯示雲端備份面板
function loginDone(tabId) {
  function closeLoginTab() { if (tabId != null) chrome.tabs.remove(tabId, function () { void chrome.runtime.lastError; }); }
  if (!chrome.action || typeof chrome.action.openPopup !== "function" || !chrome.windows) return Promise.resolve(false);
  return popupIsOpen().then(function (open) {
    if (open) { closeLoginTab(); return true; }
    return new Promise(function (r) { chrome.storage.local.set({ cloudOpenOnPopup: Date.now() }, r); }).then(function () {
      return new Promise(function (r) {
        chrome.windows.getLastFocused({ windowTypes: ["normal"] }, function (w) {
          void chrome.runtime.lastError;
          if (!w) return r(false);
          chrome.windows.update(w.id, { focused: true }, function () {
            void chrome.runtime.lastError;
            Promise.resolve().then(function () { return chrome.action.openPopup({ windowId: w.id }); })
              .then(function () { closeLoginTab(); r(true); }, function () { r(false); });
          });
        });
      });
    }).then(function (ok) {
      if (!ok) chrome.storage.local.remove("cloudOpenOnPopup");
      return ok;
    });
  });
}

// 影片上的終態提示按了「重新測速選節點」（bridge 轉來，sender 是那個分頁）：留下 speedtestOnPopup，在那個分頁的視窗打開 popup，
// popup 讀到就自動開始手動測速。打不開（Firefox 要使用者在擴充自己的介面上操作、popup 已經開著、其他環境沒有 openPopup）就回傳原因。
// Safari 27.2（macOS 27.2）實測 2026-11-16：使用者點了按鈕後從這裡呼叫可以打開；popup 已經開著時回 "Another popup is already open"
// 打不開時標記照樣留著（popup 那邊只認一分鐘內、而且是這個分頁的）：使用者自己點工具列的圖示打開 popup，也會自動開始測速。
// 分頁不是作用中的（頁面腳本在背景分頁偽造的請求）不理，也不搶視窗焦點
// popup 開著時使用者去點頁面上的按鈕：Chrome 會先把那個 popup 關掉，關閉途中 openPopup 會失敗（"Failed to open popup."，Windows 實測），
// 所以失敗時隔一下再開，最多再試兩次（300、800 毫秒後）。"Another popup is already open"（Safari：popup 還開著）不重試，那個 popup 自己會處理標記。
// 重試前再確認分頁仍是作用中、視窗仍在前景，使用者已經換走就不開。標記帶這次點擊的 id，重試沿用同一個，popup 同一個 id 只處理一次
var OPEN_ST_RETRY_MS = [300, 800];
function openSpeedtestPopup(tab) {
  if (!tab || tab.id == null) return Promise.resolve({ popup: false, why: "no-tab" });
  if (tab.active === false) return Promise.resolve({ popup: false, why: "inactive" });
  var flag = { at: Date.now(), tabId: tab.id, id: Date.now().toString(36) + Math.random().toString(36).slice(2, 8) };
  function setFlag() { flag.at = Date.now(); return new Promise(function (r) { chrome.storage.local.set({ speedtestOnPopup: flag }, r); }); }
  function openOnce() {
    return Promise.resolve().then(function () { return tab.windowId != null ? chrome.action.openPopup({ windowId: tab.windowId }) : chrome.action.openPopup(); })
      .then(function () { return { popup: true, why: "" }; }, function (e) { return { popup: false, why: String((e && e.message) || e || "error").slice(0, 120) }; });
  }
  function stillThere() {
    return new Promise(function (r) {
      if (!chrome.tabs || !chrome.tabs.get) return r(true);
      chrome.tabs.get(tab.id, function (t) {
        void chrome.runtime.lastError;
        if (!t || t.active === false) return r(false);
        if (!chrome.windows || !chrome.windows.get || t.windowId == null) return r(true);
        chrome.windows.get(t.windowId, function (w) { void chrome.runtime.lastError; r(!w || w.focused !== false); });
      });
    });
  }
  function attempt(n) {
    return openOnce().then(function (res) {
      if (n) res.tries = n + 1;
      if (res.popup || n >= OPEN_ST_RETRY_MS.length || /already open/i.test(res.why)) return res;
      return new Promise(function (r) { setTimeout(r, OPEN_ST_RETRY_MS[n]); }).then(stillThere).then(function (ok) {
        if (!ok) { res.why = "tab-left"; return res; }
        return setFlag().then(function () { return attempt(n + 1); });
      });
    });
  }
  if (!chrome.action || typeof chrome.action.openPopup !== "function") return setFlag().then(function () { return { popup: false, why: "no-api" }; });
  var focus = tab.windowId != null && chrome.windows && chrome.windows.update
    ? new Promise(function (r) { chrome.windows.update(tab.windowId, { focused: true }, function () { void chrome.runtime.lastError; r(); }); })
    : Promise.resolve();
  return setFlag().then(function () { return focus; }).then(function () { return attempt(0); });
}

chrome.runtime.onInstalled.addListener(function (details) {
  if (details.reason === "install") {
    chrome.storage.local.set({ installedAt: Date.now(), installTestPending: true });
    whenListReady("install");
    openWelcome();
  }
  if (details.reason === "update") {
    chrome.storage.local.set({ updatedAt: Date.now() });
    // autoTestPending：2.8 以前「切換國家後測一次」的旗標，已由只在安裝時設的 installTestPending 取代
    chrome.storage.local.remove("autoTestPending");
    // autoSpeedSwitch：2.8 以前的「影片自動測速並切換到最快節點」，已併進「速度不佳時自動優化節點」（autoFallback）；開著它的人想要自動換節點
    chrome.storage.local.get({ autoSpeedSwitch: false }, function (items) {
      if (items.autoSpeedSwitch) chrome.storage.local.set({ autoFallback: true });
      chrome.storage.local.remove("autoSpeedSwitch");
    });
    whenListReady("update");
    // 選「全部」的人：舊版寫的是空清單（卡頓時不測），新版改測 OTHER 清單。清單沒有新版本時 syncAutoSpeedHosts 不會跑，
    // 更新時用手上的清單補一次（跟清單一致就不寫）
    BBCdnList.load().then(function (l) { if (l && l.data) return syncAutoSpeedHosts(l.data); }).catch(function () {});
  }
  if (details.reason !== "update" || !details.previousVersion) return;
  chrome.storage.local.get("installedVersion", function (items) {
    // 已經有紀錄（1.6.0 起 popup 自己會寫）就不蓋掉；沒有才補上
    if (items && items.installedVersion) return;
    chrome.storage.local.set({ installedVersion: details.previousVersion });
  });
});

// 5) 以前要等使用者第一次打開 popup 才選國家（popup.js 的 autoSelectCountry），沒打開過的人一直停在全域預設節點。
//    reason：
//    - "install"：全新安裝。查不到 IP 也先放「其他地區」的清單，第一支影片的優化才有節點可測（countryAutoDone 不設，之後還會再查）
//    - "retry"：安裝時沒查到 IP，第一次打開 B 站頁面時 bridge.js 要求再查一次；只在安裝後的優化還沒跑（installTestPending）時做，
//      使用者自己選過節點、測過速就會清掉那個旗標，不會蓋掉使用者的選擇
//    - "update"：更新時替從沒選過節點的人補選。storage 裡沒有 cdnHost = 從來沒人寫過（只有使用者的動作或這裡會寫），用的一直是程式碼裡的預設
//    共同條件：popup 已經選過（countryAutoDone）或用自訂節點列表就不動。
//    B 站 zone API 的查法與存的欄位同 common.js 的 fetchZone（背景腳本沒有載入 common.js）
var ZONE_API = "https://api.bilibili.com/x/web-interface/zone";
var COUNTRY_FALLBACK = "OTHER"; // 同 popup.js：所在國家不在清單內時用「其他地區」
function fetchZoneData() {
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
function selectCountry(reason) {
  return Promise.all([BBCdnList.load(), fetchZoneData()]).then(function (arr) {
    var data = arr[0] && arr[0].data, zone = arr[1];
    if (!data) return; // 還沒有清單：拿到時 whenListReady 會再跑
    if (!zone && reason !== "install") return;
    var countries = data.countries || [], known = {};
    (data.options || []).forEach(function (o) { if (o.value !== "backup") known[o.value] = true; });
    var code = "";
    if (zone) { var dial = Number(zone.country_code); countries.forEach(function (c) { if (c.dial === dial) code = c.code; }); }
    var target = code || COUNTRY_FALLBACK, hosts = [];
    countries.forEach(function (c) { if (c.code === target) hosts = c.nodes.filter(function (h) { return !!known[h]; }); });
    return new Promise(function (resolve) {
      chrome.storage.local.get(["countryAutoDone", "cdnMode", "cdnHost", "installTestPending"], function (items) {
        if (items.countryAutoDone === true || items.cdnMode === "custom" || !hosts.length ||
            (reason === "update" && "cdnHost" in items) || (reason === "retry" && !items.installTestPending)) { resolve(); return; }
        var patch = { cdnCountry: target, cdnMode: "list", cdnHost: hosts[0], autoSpeedHosts: hosts };
        if (zone) { patch.detectedCountry = code; patch.countryAutoDone = true; }
        chrome.storage.local.set(patch, resolve);
      });
    });
  }).catch(function () {});
}

// 6) 節點清單。reason：拿到清單後要跑的 selectCountry（"install"／"update"），記在 storage 的 cdnListPending，
//    service worker 中途被收掉、瀏覽器重開也不會忘
var LIST_RETRY_ALARM = "cdnListRetry";
var LIST_RETRY_MIN = 1; // 還沒拿到清單時每分鐘重試（Chrome 的 alarm 最短 30 秒，Safari／Firefox 保守用 1 分鐘）
var LIST_DENIED_RETRY_MIN = 6 * 60; // 伺服器拒絕給清單時：同平常的檢查間隔（cdn-list.js 的 CHECK_MS）
var retryTimer = null;
function storageGet(keys) { return new Promise(function (r) { chrome.storage.local.get(keys, function (s) { r(s || {}); }); }); }
function whenListReady(reason) {
  return new Promise(function (r) { chrome.storage.local.set({ cdnListPending: reason }, r); })
    .then(function () { return refreshList(true); });
}
function refreshList(force) {
  return BBCdnList.refresh(force).then(function (res) {
    // 伺服器拒絕給（node_access_required）：跟平常的檢查一樣 6 小時再問，不要每分鐘問；登入或憑證變了會馬上再問（下面的 onChanged）
    if (!res.ok) { startListRetry(res.denied ? LIST_DENIED_RETRY_MIN : LIST_RETRY_MIN); return res; }
    stopListRetry();
    return afterList(res).then(function () { return res; });
  }).catch(function () { startListRetry(); return { ok: false, changed: false }; });
}
function afterList(res) {
  return storageGet("cdnListPending").then(function (items) {
    var pending = items.cdnListPending;
    if (!pending) return;
    return new Promise(function (r) { chrome.storage.local.remove("cdnListPending", r); }).then(function () { return selectCountry(pending); });
  }).then(function () { if (res.changed) return syncAutoSpeedHosts(res.data); });
}
// 新清單：用國家清單的人，卡頓時要測的節點換成新清單裡該國的節點（選「全部」的換成 OTHER 清單）。目前使用的節點（cdnHost）不動
function syncAutoSpeedHosts(data) {
  return storageGet(["cdnMode", "cdnCountry", "autoSpeedHosts"]).then(function (items) {
    if (items.cdnMode === "custom" || !items.cdnCountry) return;
    var hosts = BBCdnList.countryHosts(data, items.cdnCountry === "ALL" ? "OTHER" : items.cdnCountry); // 選「全部」：卡頓時測 OTHER 清單
    if (!hosts.length || (items.autoSpeedHosts || []).join("|") === hosts.join("|")) return;
    return new Promise(function (r) { chrome.storage.local.set({ autoSpeedHosts: hosts }, r); });
  });
}
function startListRetry(minutes) {
  minutes = minutes || LIST_RETRY_MIN;
  if (chrome.alarms && chrome.alarms.create) { chrome.alarms.create(LIST_RETRY_ALARM, { delayInMinutes: minutes, periodInMinutes: minutes }); return; }
  if (retryTimer) clearTimeout(retryTimer);
  retryTimer = setTimeout(function () { retryTimer = null; refreshList(true); }, minutes * 60000);
}
// 登入、登出、換帳號、會員憑證更新：還沒有清單就馬上再問一次（被拒絕之後開始試用或訂閱，不用等 6 小時）
if (chrome.storage && chrome.storage.onChanged) {
  chrome.storage.onChanged.addListener(function (ch, area) {
    if (area !== "local" || !(ch.cloudAccount || ch.membership)) return;
    BBCdnList.load().then(function (l) { if (!l) refreshList(true); }).catch(function () {});
  });
}
function stopListRetry() {
  if (chrome.alarms && chrome.alarms.clear) chrome.alarms.clear(LIST_RETRY_ALARM, function () { void chrome.runtime.lastError; });
  if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
}
if (chrome.alarms && chrome.alarms.onAlarm) {
  chrome.alarms.onAlarm.addListener(function (a) { if (a && a.name === LIST_RETRY_ALARM) refreshList(true); });
}
// 瀏覽器重開：還沒有清單（或還有沒跑完的選國家）就馬上再試
if (chrome.runtime.onStartup) {
  chrome.runtime.onStartup.addListener(function () {
    Promise.all([BBCdnList.load(), storageGet("cdnListPending")]).then(function (arr) {
      if (!arr[0] || arr[1].cdnListPending) refreshList(true);
    });
  });
}

// 2) 匯入網址任何網站都能做出來，所以只收節點清單裡有的節點（測速工具測的也就是這份），
//    別人沒辦法藉此把影片導到自己的網域。已經在列表裡的不重複加，新的依序接在後面。
//    功能開關 account_login 開著：自訂節點只從帳號的清單來，帶節點的匯入網址一律不收（reason: "account"，頁面提示改用新版測速工具）
// enabled 是 true 才算開著（沒有這個開關、格式不對都當關著）
function accountLoginOn() {
  return BBFeatures.load().then(function (flags) { return !!(flags && flags.account_login && flags.account_login.enabled === true); }, function () { return false; });
}
function importCustomHosts(hosts) {
  return accountLoginOn().then(function (on) {
    if (on) return { ok: false, reason: "account" };
    return importCustomHostsToList(hosts);
  });
}
function importCustomHostsToList(hosts) {
  return BBCdnList.load()
    .then(function (list) {
      if (!list) throw new Error("no node list");
      var data = list.data, known = {};
      (data.options || []).forEach(function (o) { if (o.value !== "backup") known[o.value] = true; });
      return new Promise(function (resolve) {
        chrome.storage.local.get({ customHosts: [], cdnMode: null, cdnHost: null }, function (items) {
          var list = Array.isArray(items.customHosts) ? items.customHosts.slice() : [];
          var added = 0;
          (Array.isArray(hosts) ? hosts : []).forEach(function (h) {
            if (typeof h !== "string" || !known[h] || list.indexOf(h) >= 0) return;
            list.push(h);
            added++;
          });
          var patch = { customHosts: list };
          // 已經選了自訂節點列表、但列表原本是空的（還在用原本的節點）→ 直接改用列表第一個
          if (items.cdnMode === "custom" && list.length && list.indexOf(items.cdnHost) < 0) patch.cdnHost = list[0];
          chrome.storage.local.set(patch, function () {
            resolve({ ok: true, added: added, total: list.length });
          });
        });
      });
    })
    .catch(function (e) { return { ok: false, err: String(e) }; });
}

// 2) 新版測速工具把清單存進帳號，再開只帶清單編號的匯入網址（bridge.js）：只在功能開關 account_login 開著時處理（關著回 off，頁面什麼都不做）。
//    編號只是挑帳號裡的哪一份，節點一律從 GET /me/node-lists 拿（cloud.js 的 useNodeList：只採用網域白名單內的節點），所以別人做出來的網址最多讓使用者換成自己帳號裡的另一份。
//    沒登入 signed-out；不在這個帳號的清單裡（別的帳號的、刪掉的）not-found；拿不到節點（hosts 是 null）no-access、沒有能用的節點 empty（這兩種照樣記下選擇）；
//    讀不到清單 ok: false。成功時 active＝現在就在用自訂節點列表（頁面的提示不用再叫使用者去選）
function importNodeList(id) {
  return accountLoginOn().then(function (on) {
    if (!on) return { ok: false, off: true };
    return BBCloud.account().then(function (acc) {
      if (!acc) return { ok: false, reason: "signed-out" };
      return BBCloud.nodeLists(acc.token).then(function (lists) {
        var list = lists.filter(function (l) { return l.id === id; })[0];
        if (!list) return { ok: false, reason: "not-found" };
        return BBCloud.useNodeList(list, acc).then(function (hosts) {
          if (hosts === null) return { ok: false, reason: "no-access", name: list.name };
          if (!hosts.length) return { ok: false, reason: "empty", name: list.name };
          return storageGet("cdnMode").then(function (m) { return { ok: true, name: list.name, total: hosts.length, active: m.cdnMode === "custom" }; });
        });
      });
    });
  }).catch(function (e) { return { ok: false, err: String(e) }; });
}

// 3) 診斷日誌（問題回報用）
//    storage.session 關瀏覽器就清空，隱私上剛好；舊版 Safari 沒有 session 就退回 local（一樣只留 10 分鐘）。
//    所有寫入都走這裡的 promise chain 序列化，避免 bridge / popup 同時 read-modify-write 互相蓋掉。
var DIAG_STORE = chrome.storage.session || chrome.storage.local;
var DIAG_KEEP_MS = 10 * 60 * 1000;
var JOURNAL_MAX = 200;
var SAMPLES_MAX = 60;
var MERGE_WINDOW_MS = 30000; // 同類連續事件（如 403 洪水）合併成一筆，免得把前面的紀錄洗掉
var diagChain = Promise.resolve();

function diagGet(keys) { return new Promise(function (res) { DIAG_STORE.get(keys, function (items) { res(items || {}); }); }); }
function diagSet(obj) { return new Promise(function (res) { DIAG_STORE.set(obj, function () { void chrome.runtime.lastError; res(); }); }); }
function pruneOld(list, now) { return (list || []).filter(function (e) { return e && now - (e.until || e.t) < DIAG_KEEP_MS; }); }

function appendJournal(entry) {
  diagChain = diagChain.then(function () {
    return diagGet({ journal: [] }).then(function (items) {
      var now = Date.now();
      var list = pruneOld(items.journal, now);
      var last = list[list.length - 1];
      var sig = JSON.stringify(entry.d || {});
      if (last && last.k === entry.k && last.tab === entry.tab && last.sig === sig && now - (last.until || last.t) < MERGE_WINDOW_MS) {
        last.n = (last.n || 1) + 1; last.until = entry.t;
      } else {
        entry.sig = sig;
        list.push(entry);
      }
      if (list.length > JOURNAL_MAX) list = list.slice(list.length - JOURNAL_MAX);
      return diagSet({ journal: list });
    });
  }).catch(function () {});
  return diagChain;
}
function appendSample(row) {
  diagChain = diagChain.then(function () {
    return diagGet({ samples: [] }).then(function (items) {
      var list = pruneOld(items.samples, Date.now());
      list.push(row);
      if (list.length > SAMPLES_MAX) list = list.slice(list.length - SAMPLES_MAX);
      return diagSet({ samples: list });
    });
  }).catch(function () {});
  return diagChain;
}
// 每個 B 站分頁最近一次的 debug 快照：回報時目前分頁不是 B 站，就拿「最近更新的那一份」
function putSnapshot(tabId, snap) {
  diagChain = diagChain.then(function () {
    return diagGet({ snaps: {} }).then(function (items) {
      var now = Date.now(), snaps = {};
      for (var k in items.snaps || {}) if (now - items.snaps[k].t < DIAG_KEEP_MS) snaps[k] = items.snaps[k];
      snaps[String(tabId)] = snap;
      return diagSet({ snaps: snaps });
    });
  }).catch(function () {});
  return diagChain;
}

// 4) 回報頁一律開成獨立視窗（popup 按「問題回報」時）；?tab= 是按下時的 B 站分頁，沒有就不帶
function openReportWindow(tabId) {
  openExtWindow(chrome.runtime.getURL("report.html") + (tabId != null ? "?tab=" + tabId : ""), 760, 720);
}
// 公告視窗（announcement.html）：popup 的跑馬燈點下去開，?id= 是點到的那則公告（只顯示那一則）
function openAnnouncementWindow(id) {
  openExtWindow(chrome.runtime.getURL("announcement.html") + (/^\d+$/.test(String(id)) ? "?id=" + id : ""), 560, 680);
}
// 問卷視窗（survey-window.html）：popup 跑馬燈點到「問卷公告」時開，?id= 是公告連結的問卷；大小配合問卷卡片（約 480px 寬）
var SURVEY_WINDOW_ID_RE = /^[a-z0-9][a-z0-9-]{1,47}$/;
function openSurveyWindow(surveyId) {
  if (!SURVEY_WINDOW_ID_RE.test(surveyId || "")) return;
  // 高度：7 個選項＋兩行題目的頁面不用在卡片裡捲動；更長的題目照樣可以捲
  openExtWindow(chrome.runtime.getURL("survey-window.html") + "?id=" + surveyId, 500, 880);
}
// 登記視窗（register.html?survey=<問卷 id>）：問卷裡帶 open_registration 的按鈕按下去時開（BB_SURVEY_ACTION）。
// 同時只開一個：已經開著就把它的視窗叫到前面（不重開，裡面可能正在登入）
var registrationWindowQueue = Promise.resolve();
function openRegistrationWindow(surveyId) {
  var page = chrome.runtime.getURL("register.html");
  var url = page + (SURVEY_WINDOW_ID_RE.test(surveyId || "") ? "?survey=" + surveyId : "");
  registrationWindowQueue = registrationWindowQueue.then(function () {
    return new Promise(function (resolve) {
      var timer = setTimeout(resolve, 2000);
      function done() { clearTimeout(timer); resolve(); }
      chrome.tabs.query({}, function (tabs) {
        void chrome.runtime.lastError;
        // 登入時同一個視窗會換到登入服務、auth.html，那段時間找不到它，會再開一個；登入完各自都接得上
        var open = (tabs || []).filter(function (t) { var u = t.url || t.pendingUrl; return typeof u === "string" && u.indexOf(page) === 0; })[0];
        if (!open) return openExtWindow(url, 440, 640, done);
        chrome.windows.update(open.windowId, { focused: true }, function () { void chrome.runtime.lastError; done(); });
      });
    });
  });
  return registrationWindowQueue;
}
// 帳號視窗只留一個：先關掉所有開著的帳號頁（包括結帳頁「查看帳號」開的分頁），再開新的。
// 同時開兩個時，各自的重新驗證會互相蓋掉登入流程的 state。
// 排隊執行：同時來兩個請求時，後一個等前一個的視窗開好再把它關掉，不會各開一個。
var accountWindowQueue = Promise.resolve();
// tab：打開時要顯示的分頁 id（account.html?tab=…）；格式不對就不帶，帳號視窗顯示預設分頁
function openAccountWindow(tab) {
  var url = chrome.runtime.getURL("account.html");
  var target = typeof tab === "string" && /^[a-z]{1,20}$/.test(tab) ? url + "?tab=" + tab : url;
  accountWindowQueue = accountWindowQueue.then(function () {
    return new Promise(function (resolve) {
      var timer = setTimeout(resolve, 2000); // 保底：瀏覽器沒回呼也不要卡住後面的請求
      function done() { clearTimeout(timer); resolve(); }
      chrome.tabs.query({}, function (tabs) {
        void chrome.runtime.lastError;
        // 剛建立還在載入的分頁網址在 pendingUrl
        var ids = (tabs || []).filter(function (t) { var u = t.url || t.pendingUrl; return typeof u === "string" && u.indexOf(url) === 0; })
          .map(function (t) { return t.id; });
        // 寬度照網站 /account 的卡片（約 440px）；高度由帳號頁自己依內容調（common.js 的 bbFitWindow）
        function open() { openExtWindow(target, 480, 680, done); }
        if (!ids.length) return open();
        chrome.tabs.remove(ids, function () { void chrome.runtime.lastError; open(); });
      });
    });
  });
}
function openExtWindow(url, width, height, done) {
  done = done || function () {};
  try {
    if (chrome.windows && chrome.windows.create) {
      chrome.windows.create({ url: url, type: "popup", width: width, height: height, focused: true }, function () {
        if (!chrome.runtime.lastError) return done();
        chrome.tabs.create({ url: url }, function () { void chrome.runtime.lastError; done(); }); // Firefox Android 等沒有視窗的環境
      });
      return;
    }
  } catch (e) {}
  chrome.tabs.create({ url: url }, function () { void chrome.runtime.lastError; done(); });
}

// 8) 公告裡的問卷連結（#bb-survey=<問卷 id>，沒有 id＝任一份還沒填完的）與 console 的 bbSurvey()：
//    目前（最近用過的一般視窗的）分頁是 B 站就請它打開問卷，不是就開新分頁到 B 站首頁帶這個 hash。entry：announcement｜console
var SURVEY_URL = "https://www.bilibili.com/#bb-survey";
var BILIBILI_RE = /^https?:\/\/([a-z0-9-]+\.)*bilibili\.com(\/|$)/i;
var SURVEY_ID_RE = /^[a-z0-9][a-z0-9-]{1,47}$/;
function openSurveyFromAnnouncement(surveyId, entry) {
  var id = SURVEY_ID_RE.test(surveyId || "") ? surveyId : "";
  var how = entry === "console" ? "console" : "announcement";
  function fallback() { chrome.tabs.create({ url: SURVEY_URL + (id ? "=" + id : "") + (how === "console" ? "&console" : "") }); }
  try {
    chrome.windows.getLastFocused({ windowTypes: ["normal"] }, function (w) {
      void chrome.runtime.lastError;
      if (!w) return fallback();
      chrome.tabs.query({ active: true, windowId: w.id }, function (tabs) {
        void chrome.runtime.lastError;
        var tab = tabs && tabs[0];
        if (!tab || !BILIBILI_RE.test(tab.url || "")) return fallback();
        chrome.tabs.sendMessage(tab.id, { type: "BB_SURVEY_SHOW", surveyId: id, entry: how }, { frameId: 0 }, function (r) {
          if (chrome.runtime.lastError || !r) return fallback(); // 頁面還沒載入擴充的程式（擴充剛更新、頁面沒重開）
          chrome.windows.update(w.id, { focused: true }, function () { void chrome.runtime.lastError; });
          chrome.tabs.update(tab.id, { active: true }, function () { void chrome.runtime.lastError; });
        });
      });
    });
  } catch (e) { fallback(); }
}

// 測試用：在擴充的 Service Worker console 輸入 bbSurvey() 叫出問卷，不看任何門檻（冷卻、歡迎視窗、關掉過）；
// 目前分頁是 B 站就在那裡開，不是就開新分頁到 B 站首頁。每次都丟掉清單快取、重拿後台最新的問卷（平常快取 6 小時）。
//   bbSurvey()                         任一份還沒填完的
//   bbSurvey("<問卷 id>")              指定問卷
//   bbSurvey({ reset: true, id })       先清掉本機的問卷紀錄（已填、關掉過、冷卻、草稿）再打開；伺服器上已經送出的作答不會刪
function bbSurvey(arg) {
  var opts = typeof arg === "string" ? { id: arg } : (arg || {});
  return (opts.reset ? BBSurvey.reset() : BBSurvey.dropListCache()).then(function () {
    openSurveyFromAnnouncement(opts.id, "console");
    return (opts.reset ? "已清掉本機的問卷紀錄，" : "") + "打開問卷" + (opts.id ? "「" + opts.id + "」" : "") + (opts.reset ? "" : "（填過的話用 bbSurvey({ reset: true }) 從頭再填）");
  });
}

// 交給其他 App 處理的網址（Mac App Store 的評論頁 macappstore://）：分頁本身不會載入任何東西，
// 系統接手後把留下的空白分頁關掉（popup 的「給我 5 星鼓勵」用）
function openHandoffUrl(url) {
  chrome.tabs.create({ url: url }, function (tab) {
    if (tab) setTimeout(function () { chrome.tabs.remove(tab.id, function () { void chrome.runtime.lastError; }); }, 2000);
  });
}

// 8) 新舊版首頁（實驗性）。
//    B 站把海外用戶的首頁換成「海外版」（沒有分區入口與輪播大圖），舊版是國內站首頁。
//    伺服器與頁面前端都看 B 站的兩個偏好 cookie 決定要不要把 / 導向海外版：
//      user_site     CN | OVERSEAS      使用者所在的站點
//      default_sites ["CN","OVERSEAS"]  帳號可用的站點（URL 編碼的 JSON 陣列）；只有 OVERSEAS 時，已登入的帳號會被導向海外版
//    舊版：user_site=CN、default_sites 含 CN；新版：user_site=OVERSEAS、default_sites 只有 OVERSEAS。
//    使用者選的值存在 storage 的 homeVersion（"old" | "new"），B 站之後把 cookie 改掉（登入、改版）時補回去。
//    沒選過（沒有 homeVersion）就完全不碰這兩個 cookie。
//    跟著總開關（storage 的 enabled）：關著時不補寫、選了也只記下來；關掉的當下清掉兩個 cookie，交回 B 站自己寫
//    （2026-12 實測：已登入時首頁會打 passport 的 cookie/info，回應的 Set-Cookie 寫回帳號的 default_sites，頁面再寫 user_site；
//    訪客只寫 user_site=OVERSEAS）；打開時照使用者的選擇補一次。
var HV_URL = "https://www.bilibili.com/";
var HV_DOMAIN = ".bilibili.com";
var HV_SITES = { old: { user_site: "CN", default_sites: ["CN", "OVERSEAS"] }, "new": { user_site: "OVERSEAS", default_sites: ["OVERSEAS"] } };
var HV_TTL_SEC = { user_site: 365 * 86400, default_sites: 180 * 86400 }; // 同 B 站自己寫的有效期限
var HV_ENFORCE_DELAY_MS = 500;
var HV_QUIET_MS = 1500; // 自己寫入後這段時間內的 cookie 變動不當成「被 B 站改掉」
var hvQuietUntil = 0;
var hvTimer = null;
function hvSupported() { return !!(chrome.cookies && chrome.cookies.get && chrome.cookies.set); }
function hvCookieGet(name) {
  return new Promise(function (resolve) {
    try {
      chrome.cookies.get({ url: HV_URL, name: name }, function (c) { void chrome.runtime.lastError; resolve(c ? c.value : null); });
    } catch (e) { resolve(null); }
  });
}
function hvCookieSet(name, value) {
  return new Promise(function (resolve) {
    try {
      chrome.cookies.set({ url: HV_URL, domain: HV_DOMAIN, path: "/", name: name, value: value, sameSite: "lax", expirationDate: Date.now() / 1000 + HV_TTL_SEC[name] }, function (c) {
        resolve(!chrome.runtime.lastError && !!c);
      });
    } catch (e) { resolve(false); }
  });
}
// cookie 值 → "old" | "new" | null（看不出來）
function hvDerive(userSite, defaultSites) {
  var sites = null;
  try { sites = JSON.parse(decodeURIComponent(defaultSites || "")); } catch (e) {}
  if (Array.isArray(sites) && sites.length) return sites.indexOf("CN") >= 0 ? "old" : "new";
  if (userSite === "CN") return "old";
  if (userSite === "OVERSEAS") return "new";
  return null;
}
function hvState() {
  if (!hvSupported()) return Promise.resolve(null);
  return Promise.all([hvCookieGet("user_site"), hvCookieGet("default_sites")]).then(function (v) { return hvDerive(v[0], v[1]); });
}
function hvApply(version) {
  var want = HV_SITES[version];
  if (!want || !hvSupported()) return Promise.resolve(false);
  hvQuietUntil = Date.now() + HV_QUIET_MS;
  return Promise.all([
    hvCookieSet("user_site", want.user_site),
    hvCookieSet("default_sites", encodeURIComponent(JSON.stringify(want.default_sites)))
  ]).then(function (r) { return r[0] && r[1]; });
}
function hvMasterOn(items) { return items.enabled === false ? Promise.resolve(false) : interventionAllowed(); }
function hvCookieRemove(name) {
  return new Promise(function (resolve) {
    try {
      chrome.cookies.remove({ url: HV_URL, name: name }, function () { void chrome.runtime.lastError; resolve(); });
    } catch (e) { resolve(); }
  });
}
// 總開關關掉：使用者選過才清（沒選過的 cookie 本來就是 B 站自己的）
function hvRelease() {
  return storageGet(["homeVersion", "enabled"]).then(function (items) {
    var pref = items.homeVersion;
    if ((pref !== "old" && pref !== "new") || !hvSupported()) return;
    return hvMasterOn(items).then(function (on) {
      if (!on) return Promise.all([hvCookieRemove("user_site"), hvCookieRemove("default_sites")]);
    });
  });
}
// 會員資格（gate）變了：被鎖住跟總開關關掉一樣不介入，照總開關的規則（第八節第 1 點的實測：清掉後 B 站會寫回帳號原本的值）
// 從能介入變成不能 → 清 cookie；從不能變成能 → 照使用者的選擇補寫；沒變 → 照舊檢查要不要補寫。
// 背景重新啟動後第一次（不知道之前的狀態）：被鎖住就清一次，能介入就檢查補寫
var hvLastOn = null;
function hvAccessChanged() {
  return storageGet(["homeVersion", "enabled"]).then(function (items) {
    return hvMasterOn(items).then(function (on) {
      var was = hvLastOn;
      hvLastOn = on;
      if (!on) return was === false ? undefined : hvRelease();
      return hvEnforce(was === false);
    });
  });
}
// 使用者選過、總開關開著、而 cookie 對不上就補回去
function hvEnforce(reapply) {
  return storageGet(["homeVersion", "enabled"]).then(function (items) {
    var pref = items.homeVersion;
    if (pref !== "old" && pref !== "new") return;
    return hvMasterOn(items).then(function (on) {
      if (!on) return;
      if (reapply === true) return hvApply(pref);
      return hvState().then(function (state) { if (state !== pref) return hvEnforce(true); });
    });
  });
}
function hvInfo() {
  return Promise.all([storageGet(["homeVersion", "enabled"]), hvState()]).then(async function (r) {
    var pref = r[0].homeVersion;
    return { ok: true, supported: hvSupported(), pref: pref === "old" || pref === "new" ? pref : null, state: r[1], off: !await hvMasterOn(r[0]) };
  });
}
function hvSet(version) {
  if (version !== "old" && version !== "new") return Promise.resolve({ ok: false, err: "bad version" });
  if (!hvSupported()) return Promise.resolve({ ok: false, err: "unsupported" });
  function remember() { return new Promise(function (r) { chrome.storage.local.set({ homeVersion: version }, r); }); }
  return storageGet("enabled").then(hvMasterOn).then(function (on) {
    // 總開關關著：只記下選擇，打開時才寫 cookie
    if (!on) return remember().then(hvState).then(function (state) { return { ok: true, pref: version, state: state, off: true }; });
    return hvApply(version).then(function (ok) {
      if (!ok) return { ok: false, err: "cookie" };
      return remember().then(function () { return { ok: true, pref: version, state: version }; });
    });
  });
}
if (hvSupported() && chrome.storage.onChanged) {
  chrome.storage.onChanged.addListener(function (ch, area) {
    if (area !== "local") return;
    if (ch.enabled && (ch.enabled.oldValue !== false) !== (ch.enabled.newValue !== false)) {
      if (ch.enabled.newValue === false) hvRelease();
      else hvEnforce(true);
    }
  });
}
if (hvSupported() && chrome.cookies.onChanged) {
  chrome.cookies.onChanged.addListener(function (info) {
    var c = info && info.cookie;
    if (!c || info.removed || (c.name !== "user_site" && c.name !== "default_sites")) return;
    if (String(c.domain || "").replace(/^\./, "") !== "bilibili.com") return;
    if (Date.now() < hvQuietUntil) return;
    clearTimeout(hvTimer);
    hvTimer = setTimeout(hvEnforce, HV_ENFORCE_DELAY_MS);
  });
}

chrome.runtime.onMessage.addListener(function (msg, sender, sendResponse) {
  if (!msg || !msg.type) return;
  if (msg.type === "CDN_SWITCHER_INTERVENTION_ALLOWED") {
    interventionAllowed().then(sendResponse, function () { sendResponse(false); });
    return true;
  }
  var tabId = sender && sender.tab ? sender.tab.id : (msg.tab != null ? msg.tab : null);
  // popup 進階設定的「切換新舊版頁面」：GET 順便把被 B 站改掉的 cookie 補回去
  if (msg.type === "CDN_SWITCHER_HOME_VERSION_GET") { hvEnforce().then(hvInfo).then(sendResponse, function () { sendResponse({ ok: false }); }); return true; }
  if (msg.type === "CDN_SWITCHER_HOME_VERSION_SET") { hvSet(msg.version).then(sendResponse, function () { sendResponse({ ok: false }); }); return true; }
  if (msg.type === "CDN_SWITCHER_IMPORT_CUSTOM") { importCustomHosts(msg.hosts).then(sendResponse); return true; }
  if (msg.type === "CDN_SWITCHER_IMPORT_LIST") { importNodeList(String(msg.id || "")).then(sendResponse); return true; }
  if (msg.type === "CDN_SWITCHER_SELECT_COUNTRY") { selectCountry("retry").then(function () { sendResponse({ ok: true }); }); return true; }
  // bridge（B 站頁面）、popup 打開時：檢查有沒有新清單（6 小時內不重問）；force＝popup 遮罩的「重試」與每 10 秒的自動重試
  // 雲端備份：popup 的自動同步開關、popup 打開時拉一次（沒開自動同步就什麼都不做）
  if (msg.type === "CDN_SWITCHER_CLOUD_AUTO") { BBCloud.setAuto(!!msg.on).then(function () { sendResponse({ ok: true }); }, function (e) { sendResponse({ error: (e && e.code) || "error" }); }); return true; }
  if (msg.type === "CDN_SWITCHER_CDN_LIST") { refreshList(!!msg.force).then(function (r) { sendResponse({ ok: !!r.ok, changed: !!r.changed }); }); return true; }
  if (msg.type === "CDN_SWITCHER_JOURNAL" && msg.entry && typeof msg.entry.k === "string") {
    var e = { t: Number(msg.entry.t) || Date.now(), tab: tabId, k: msg.entry.k, d: msg.entry.d || {} };
    appendJournal(e).then(function () { sendResponse({ ok: true }); });
    return true;
  }
  if (msg.type === "CDN_SWITCHER_SAMPLE" && msg.row) {
    var row = msg.row; row.tab = tabId; row.t = Number(row.t) || Date.now();
    appendSample(row).then(function () { sendResponse({ ok: true }); });
    return true;
  }
  if (msg.type === "CDN_SWITCHER_SNAPSHOT" && msg.payload && tabId != null) {
    putSnapshot(tabId, { t: Date.now(), tab: tabId, url: msg.url || "", payload: msg.payload }).then(function () { sendResponse({ ok: true }); });
    return true;
  }
  // 8) 問卷與匿名統計（頁面端 survey-page.js）。心跳與計數失敗一律靜默
  if (msg.type === "BB_TELEMETRY_HEARTBEAT") { BBSurvey.heartbeat().then(function () { sendResponse({ ok: true }); }); return true; }
  if (msg.type === "BB_TELEMETRY_BLOCKED") { BBSurvey.blocked().then(function () { sendResponse({ ok: true }); }); return true; }
  if (msg.type === "BB_SURVEY_BEGIN") { BBSurvey.begin({ entry: msg.entry, surveyId: msg.surveyId, lang: msg.lang }).then(sendResponse); return true; }
  if (msg.type === "BB_SURVEY_SUBMIT") { BBSurvey.submit(msg).then(sendResponse); return true; }
  if (msg.type === "BB_SURVEY_PAGE") { BBSurvey.pageEvent(msg).then(sendResponse); return true; }
  if (msg.type === "BB_SURVEY_CLOSED") { BBSurvey.closed(msg).then(sendResponse); return true; }
  // 問卷的按鈕動作：survey.js 確認是這份問卷真的有的按鈕、記下關掉之後才執行（白名單以外的一律不做）
  if (msg.type === "BB_SURVEY_ACTION") {
    BBSurvey.act(msg).then(function (r) {
      if (r.ok && r.action === "open_registration") openRegistrationWindow(msg.surveyId);
      sendResponse(r);
    });
    return true;
  }
  // 登記視窗登記完成：把帶它出來的問卷記成填完（不再自動出現）。只收擴充自己的頁面
  if (msg.type === "BB_REGISTRATION_DONE" && sender && String(sender.url || "").indexOf(chrome.runtime.getURL("")) === 0) {
    BBSurvey.markDone(msg.surveyId).then(sendResponse);
    return true;
  }
  if (msg.type === "BB_SURVEY_FLUSH") { BBSurvey.flushEvents({ keepalive: true }).then(function () { sendResponse({ ok: true }); }); return true; }
  if (msg.type === "BB_SURVEY_OPEN_FROM_ANNOUNCEMENT") { openSurveyFromAnnouncement(msg.surveyId, "announcement"); sendResponse({ ok: true }); return true; }
  if (msg.type === "CDN_SWITCHER_OPEN_ANNOUNCEMENT_WINDOW") { openAnnouncementWindow(msg.id); sendResponse({ ok: true }); return true; }
  if (msg.type === "CDN_SWITCHER_OPEN_SURVEY_WINDOW") { openSurveyWindow(msg.surveyId); sendResponse({ ok: true }); return true; }
  if (msg.type === "CDN_SWITCHER_OPEN_HANDOFF_URL" && /^macappstore:/.test(msg.url || "")) { openHandoffUrl(msg.url); sendResponse({ ok: true }); return true; }
  if (msg.type === "CDN_SWITCHER_LOGIN_DONE") { loginDone(sender && sender.tab ? sender.tab.id : null).then(function (ok) { sendResponse({ popup: ok }); }); return true; }
  // 只收擴充自己的頁面（B 站頁面上的 content script 不行）
  if (msg.type === "CDN_SWITCHER_OPEN_ACCOUNT" && sender && String(sender.url || "").indexOf(chrome.runtime.getURL("")) === 0) {
    openAccountWindow(msg.tab);
    sendResponse({ ok: true });
    return;
  }
  if (msg.type === "CDN_SWITCHER_OPEN_SPEEDTEST") { openSpeedtestPopup(sender && sender.tab).then(sendResponse); return true; }
  if (msg.type === "CDN_SWITCHER_WELCOME_DONE") { finishWelcome(sender.tab && sender.tab.id); sendResponse({ ok: true }); return true; }
  if (msg.type === "CDN_SWITCHER_OPEN_REPORT_WINDOW") { openReportWindow(msg.tab != null ? msg.tab : tabId); sendResponse({ ok: true }); return true; }
});

// 10) 認領舊的問題回報的觸發：只有登記成功（freeRegistration 寫入）。說明在 REPORT_CLAIM_* 那裡
if (chrome.storage && chrome.storage.onChanged) {
  chrome.storage.onChanged.addListener(function (ch, area) {
    if (area === "local" && ch.freeRegistration && ch.freeRegistration.newValue) scheduleReportClaim();
  });
}

// Test seam: only the unit-test harness (test/helpers/load.mjs) defines __BCS_TEST__.
if (globalThis.__BCS_TEST__ && typeof globalThis.__BCS_TEST__.register === "function") {
  globalThis.__BCS_TEST__.register("background", {
    openSurveyFromAnnouncement: openSurveyFromAnnouncement, openRegistrationWindow: openRegistrationWindow, importCustomHosts: importCustomHosts, accountNodeFix: accountNodeFix, interventionAllowed: interventionAllowed, importNodeList: importNodeList, selectCountry: selectCountry, whenListReady: whenListReady, refreshList: refreshList, syncAutoSpeedHosts: syncAutoSpeedHosts, LIST_RETRY_ALARM: LIST_RETRY_ALARM, appendJournal: appendJournal, appendSample: appendSample, putSnapshot: putSnapshot, pruneOld: pruneOld,
    JOURNAL_MAX: JOURNAL_MAX, SAMPLES_MAX: SAMPLES_MAX, MERGE_WINDOW_MS: MERGE_WINDOW_MS, DIAG_KEEP_MS: DIAG_KEEP_MS,
    claimReportsOnce: claimReportsOnce, runReportClaim: runReportClaim, scheduleReportClaim: scheduleReportClaim, legacyReportItems: legacyReportItems,
    REPORT_CLAIM_FLAG: REPORT_CLAIM_FLAG, REPORT_CLAIM_MAX: REPORT_CLAIM_MAX, REPORT_CLAIM_DELAY_MS: REPORT_CLAIM_DELAY_MS,
    hvDerive: hvDerive, hvState: hvState, hvSet: hvSet, hvInfo: hvInfo, hvEnforce: hvEnforce, hvRelease: hvRelease, HV_ENFORCE_DELAY_MS: HV_ENFORCE_DELAY_MS
  });
}
