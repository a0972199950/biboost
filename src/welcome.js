// 歡迎頁（welcome.html）：全新安裝時 background 開成小視窗。開場動畫（welcome-hero.js：探頭→一直開心跳跳＋彩帶）、歡迎詞、主要賣點。
// 功能開關 account_login 關著：完全照舊（歡迎詞＋「開始使用」）。
// account_login 開著（只看開關本身，不經過 check 的其他判斷：那些判斷可能要先登入）：最下面的「開始使用」換成登入卡片（cloud-ui.js 的 fresh 模式）：
//   未登入：「登入或註冊」＋Google／Apple／LINE 登入＋灰色的「取消」（關掉視窗、以未登入的狀態打開 popup）
//   登入後（同一個視窗換頁回來）：歡迎詞與賣點不再顯示（開場動畫照播），同一張卡片裡動畫下面是「登入成功／已登入：email」，卡片外是「開始使用」；
//     雲端有備份（cloud_sync 開著才問）才多一顆主色的「恢復備份」，這時「開始使用」是灰色的。
//     cloud_sync 開著但 BBFeatures.check 回「不能用」時「恢復備份」照樣出現，由 BBFeatures.mark 畫上鎖頭（登入按鈕不畫）。
// welcome.html?login=1：popup 的「登入／註冊」開的小視窗，只有登入卡片（沒有開場動畫與賣點）；登入完不問恢復，直接關視窗、打開 popup。
// 「開始使用」：background 關掉這個視窗、打開擴充的 popup 一次（打不開就只關視窗）。從雲端恢復完也一樣
"use strict";
var LOGIN_ONLY = new URLSearchParams(location.search).get("login") === "1";
var BACK = LOGIN_ONLY ? BBCloud.LOGIN_PAGE : "welcome.html";
document.title = t(LOGIN_ONLY ? "authTitle" : "welcomeTitle");
document.documentElement.lang = uiLanguage();
(function () {
  // 品牌名用 brandName（中文是「嗶速 | BiBoost」），副標是擴充名稱「 - 」後面那段
  var name = t("extName"), cut = name.indexOf(" - ");
  $("brand").textContent = t("brandName");
  $("tagline").textContent = cut > 0 ? name.slice(cut + 3) : "";
})();
$("welcomeTitle").textContent = t("welcomeTitle");
// 賣點一句一行（自動換行會切在句子中間，例如「…裝／好就能用」）
t("welcomeBody").split(/(?<=[。！？.!?])\s*/).filter(Boolean).forEach(function (line) {
  var span = document.createElement("span");
  span.textContent = line;
  $("welcomeBody").appendChild(span);
});
$("startBtn").textContent = t("cloudStart");
$("startBtn").hidden = LOGIN_ONLY;
if (!LOGIN_ONLY) BBWelcomeHero.render($("hero"));

function closeSelf() {
  try { chrome.tabs.getCurrent(function (tab) { if (tab) chrome.tabs.remove(tab.id); else window.close(); }); }
  catch (e) { window.close(); }
}
// 開始使用：交給 background（關視窗之後才能在一般視窗打開 popup）；background 沒回應就自己關
var started = false;
function start() {
  if (started) return;
  started = true;
  $("startBtn").disabled = true;
  try {
    chrome.runtime.sendMessage({ type: "CDN_SWITCHER_WELCOME_DONE" }, function (r) {
      void chrome.runtime.lastError;
      if (!r || !r.ok) closeSelf();
    });
  } catch (e) { closeSelf(); }
}
$("startBtn").addEventListener("click", start);

// 已登入（登入完換回這頁）：歡迎詞與賣點收起來，只留開場動畫的圖示，「登入成功／已登入」搬進同一張卡片（未登入時登入卡片在下面另一張）。
// 登入小視窗整塊不顯示
function showWelcome(signedIn) {
  var hero = $("welcomeHero"), box = $("cloudPanel"), inHero = !LOGIN_ONLY && !!signedIn;
  hero.hidden = LOGIN_ONLY;
  $("welcomeTitle").hidden = $("welcomeBody").hidden = !!signedIn;
  if (inHero !== (box.parentNode === hero)) {
    if (inHero) hero.appendChild(box);
    else hero.after(box);
  }
}
showWelcome(false);
BBCloud.status().then(function (st) { showWelcome(st.account); });
chrome.storage.onChanged.addListener(function (ch, area) { if (area === "local" && ch.cloudAccount) showWelcome(ch.cloudAccount.newValue); });

var cloudPanel = null, cloudPanelSync = false, cloudAccess = { ok: true, reason: "" };
// 面板每次畫完：沒登入時收起「開始使用」（卡片裡有「取消」）；登入後換樣式；不能用就把恢復按鈕鎖起來
function onCloudState(state, card) {
  // 登入小視窗：登入完直接關視窗、打開 popup
  if (LOGIN_ONLY && state.signedIn) { start(); return; }
  // 恢復成功：打勾動畫播完會自動關視窗、開 popup，這時不需要「開始使用」
  $("startBtn").hidden = !!state.done || !state.signedIn;
  if (state.done) return;
  $("startBtn").classList.toggle("skip", !!(state.signedIn && state.canRestore));
  card.querySelectorAll(".bbcBtn.primary").forEach(function (b) { BBFeatures.mark(b, cloudAccess); });
}
// sync：能不能雲端同步（不能就只有登入）；開關變了要重新掛上面板
function setCloud(on, sync) {
  var box = $("cloudPanel");
  box.hidden = !on;
  if (cloudPanel && (!on || cloudPanelSync !== sync)) { cloudPanel.destroy(); box.textContent = ""; cloudPanel = null; }
  if (!on) { $("startBtn").hidden = false; $("startBtn").classList.remove("skip"); }
  if (on && !cloudPanel) {
    cloudPanelSync = sync;
    cloudPanel = BBCloudUI.mount(box, { fresh: true, noSync: !sync || LOGIN_ONLY, back: BACK, onDone: start, onState: onCloudState, onLater: start, laterText: t("cloudCancel") });
  }
}
// 視窗大小跟著內容（common.js 的 bbFitWindow）：background 先開 500×700，但瀏覽器的預設縮放（例如 110%）、語言的字數、
// 雲端備份那塊有沒有出現都會改變內容高度，裝不下就要捲動才看得到「開始使用」（使用者的 Chrome 預設 110% 就發生過）。
// 以前這裡自己調高度：縮放倍率用前後兩次的變化量猜，內容一變（ResizeObserver）就把次數歸零重來；視窗變高 → 捲軸消失 →
// 內容變寬、重新換行 → 高度又變 → 再調，登入成功畫面會一直慢慢變寬。現在寬度只定一次、縮放倍率直接讀，調完就停。
// 登入小視窗（?login=1）會在同一個視窗換到 Google 等登入頁，所以不要太矮；寬度跟登入回來的 auth.html、帳號視窗一樣，換頁時不會忽寬忽窄
bbFitWindow({ width: LOGIN_ONLY ? 440 : 472, minHeight: LOGIN_ONLY ? 560 : 0 });

BBFeatures.watch(function (flags) {
  var login = !!(flags && flags.account_login && flags.account_login.enabled === true); // enabled 是 true 才算開著（同 background.js 的 accountLoginOn）
  BBFeatures.check(flags, "cloud_sync").then(function (r) {
    var sync = login && r.reason !== "off";
    var access = sync ? r : { ok: true, reason: "" };
    var changed = access.ok !== cloudAccess.ok || access.reason !== cloudAccess.reason;
    cloudAccess = access;
    setCloud(login, sync);
    if (changed && cloudPanel) cloudPanel.render();
  });
});
