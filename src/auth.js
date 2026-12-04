// 登入回跳頁（auth.html）：網址上的 code／state（或 error）→ BBCloud.finishLogin 換 token。
// 有 back（cloudAuthPending.back：歡迎頁、popup 開的登入小視窗 welcome.html?login=1、帳號視窗）：整個登入都在那個小視窗裡，完成後換回那一頁。
// 要驗證 email（email_required、link_confirmation_required）：在這一頁換畫面，進度存在 cloudAuthFlow（重新整理也接得上，完成、取消、逾時就刪）：
//   這個登入方式還沒有帳號 → 選「註冊帳號」或「使用其他登入方式」→ 輸入 email（寄出前可以改）→ 輸入驗證碼（重寄、換一個 email＝回登入卡片）；
//   email 已經有帳號 → 加入到這個帳號／改用其他 email（回到輸入 email）／使用其他登入方式。一次只送一個請求。
// 重新登入、加入登入方式完成：換回 back（加入的結果記在 cloudAfter，帳號視窗接著顯示）。
//   「加入到這個帳號」確認後、以及登入回應帶 isIdentityAdded（伺服器這次直接加上了）也走同一條路：換到帳號視窗顯示已加入。
// 其他登入成功後先交給選用模組的掛點（BBAccountHooks.afterSignIn），再換回 back。
// 沒有 back 的舊入口（popup 的小視窗）：請 background 關掉這個視窗、重新打開 popup 並開雲端備份視窗；
//   打不開 popup（Firefox 等）才在這個視窗顯示雲端備份面板，備份、還原完成或按「關閉」就把這個視窗關掉。
// 網址上的 code 用完就從網址列拿掉（重新整理也不會再送一次）
"use strict";
document.title = t("authTitle");
document.documentElement.lang = uiLanguage();
(function () {
  // 品牌名用 brandName（中文是「嗶速 | BiBoost」），副標是擴充名稱「 - 」後面那段
  var name = t("extName"), cut = name.indexOf(" - ");
  $("brand").textContent = t("brandName");
  $("tagline").textContent = cut > 0 ? name.slice(cut + 3) : "";
})();
// 視窗大小跟著內容（common.js 的 bbFitWindow）：驗證碼、選用模組的畫面等高度不同；寬度跟登入小視窗、帳號視窗一樣
var fitter = bbFitWindow({ width: 440, minHeight: 560 });
function closeSelf() {
  try { chrome.tabs.getCurrent(function (tab) { if (tab) chrome.tabs.remove(tab.id); else window.close(); }); }
  catch (e) { window.close(); }
}
var PROVIDER_NAMES = { google: "Google", apple: "Apple", line: "LINE" };
// 換回去的頁面只收擴充根目錄的頁面（登入小視窗多一個 ?login=1）
var BACK_RE = /^(?:[a-z]+\.html|welcome\.html\?login=1)$/;
function backUrlOf(back) { return BACK_RE.test(back || "") ? chrome.runtime.getURL(back) : ""; }
function goBack(back) { var u = backUrlOf(back); if (u) location.replace(u); else closeSelf(); }
function store(obj) { return new Promise(function (r) { chrome.storage.local.set(obj, function () { r(); }); }); }
function drop(keys) { return new Promise(function (r) { chrome.storage.local.remove(keys, function () { r(); }); }); }
function fill(s, map) { for (var k in map) s = s.split("{" + k + "}").join(map[k]); return s; }
function providerName(p) { return PROVIDER_NAMES[p] || PROVIDER_NAMES.google; }

var head = $("authHead"), lead = $("authLead"), panel = $("authPanel"), art = $("authArt");
// 不能叫 screen：全域的 function screen 會蓋掉 window.screen，bbFitWindow 就讀不到螢幕大小（登入小視窗不會長高）
// 標題上方的圖示只有「這個登入方式還沒有帳號」那一步打開（renderAskRegister），換畫面一律先收起來
function showScreen(h, l) { head.textContent = h; lead.textContent = l || ""; panel.textContent = ""; art.hidden = true; }
function el(tag, cls, text) {
  var e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}
function button(cls, text, onClick) {
  var b = el("button", cls, text);
  b.type = "button";
  b.addEventListener("click", onClick);
  return b;
}

// ---- 登入成功、失敗 ----
function signedIn(back, email, isNewAccount) {
  clearTimeout(expiryTimer);
  drop("cloudAuthFlow").then(function () {
    return typeof BBFeatures !== "undefined" && BBFeatures.optional ? BBFeatures.optional().catch(function () {}) : null;
  }).then(function () {
    var hooks = window.BBAccountHooks;
    return hooks && typeof hooks.afterSignIn === "function" ? hooks.afterSignIn({ back: back, email: email, isNewAccount: !!isNewAccount }) : null;
  }).catch(function () {}).then(function () {
    var u = backUrlOf(back);
    if (u) { location.replace(u); return; }
    showScreen(t("authDone"), ""); // 面板裡已經有「已登入：email」
    chrome.runtime.sendMessage({ type: "CDN_SWITCHER_LOGIN_DONE" }, function (r) {
      void chrome.runtime.lastError;
      if (r && r.popup) return; // background 關掉這個視窗、改開 popup 了
      BBCloudUI.mount(panel, { onDone: closeSelf, onCancel: closeSelf, cancelText: t("cloudClose") });
    });
  });
}
function failText(e) {
  var code = (e && e.code) || "error";
  if (code === "merge_not_supported") return fill(t("authMergeNotSupported"), { provider: providerName(e.provider) });
  if (code === "reauth_identity_mismatch") return t("authReauthMismatch");
  if (code === "not_logged_in" || e && e.signedOut) return t("signedOutExpired");
  if (code === "network") return t("cloudErrNetwork");
  return t("authFailHint").replace("{code}", code);
}

// 只有完成 exchange 才交付續作；帶原本的 state 回帳號頁，其他視窗不會誤接。
function accountReturn(r) {
  var c = r.continuation;
  if (!c || r.back !== "account.html") return goBack(r.back);
  var after = r.status === "linked" ? { kind: "linked", provider: r.provider } : c.after;
  if (!after) return goBack(r.back);
  return store({ cloudAfter: Object.assign({}, after, {
    state: c.state, accountProof: c.accountProof,
    expiresAt: r.status === "reauthenticated" ? r.expiresAt : Date.now() + 60 * 1000
  }) }).then(function () {
    location.replace(backUrlOf(r.back) + "?continue=" + encodeURIComponent(c.state));
  });
}
function fail(e, back) {
  showScreen(t("authFail"), failText(e));
  panel.appendChild(button("authBack", t(backUrlOf(back) ? "authBack" : "cloudClose"), function () { goBack(back); }));
}

// ---- email 驗證 ----
// 留在同一步可以再試的錯誤；其他（email_locked、flow_state、too_many_sends、too_many_attempts、bad_flow）這次驗證作廢、要重新登入
var STAY = ["bad_email", "code_wrong", "code_expired", "too_soon", "mail_rate_limited", "mail_not_configured", "mail_failed", "network", "bad_request"];
var GONE = ["email_locked", "flow_state", "too_many_sends", "too_many_attempts", "bad_flow"];
function stepErrText(e) {
  var code = (e && e.code) || "error", body = (e && e.body) || {};
  if (code === "bad_email" || code === "bad_request") return t("authErrBadEmail");
  if (code === "code_wrong") return typeof body.attemptsLeft === "number" ? fill(t("authErrCodeWrong"), { n: body.attemptsLeft }) : t("authErrCodeWrongShort");
  if (code === "code_expired") return t("authErrCodeExpired");
  if (code === "too_soon") return fill(t("authErrTooSoon"), { s: Math.max(1, Math.ceil(Number(body.retryAfter) || 60)) });
  if (code === "mail_rate_limited") return t("authErrMailLimited");
  if (code === "mail_not_configured" || code === "mail_failed") return t("authErrMailFailed");
  if (code === "network") return t("cloudErrNetwork");
  return t("cloudErrGeneric").replace("{code}", code);
}
function saveFlow(f) { return store({ cloudAuthFlow: f }); }
var expiryTimer;
// 伺服器的下一步（exchange、/auth/flows/* 的回應）併進本機的進度
function applyStep(f, j) {
  f.status = j.status;
  if (j.flow) f.flow = j.flow;
  if (j.flowExpiresAt) f.flowExpiresAt = j.flowExpiresAt;
  if (j.provider) f.provider = j.provider;
  if (typeof j.email === "string") f.email = j.email;
  if ("suggestedEmail" in j) f.suggestedEmail = j.suggestedEmail || "";
  if (j.codeExpiresAt) f.codeExpiresAt = j.codeExpiresAt;
  if (j.resendAvailableAt) f.resendAvailableAt = j.resendAvailableAt;
  return f;
}
function cancelFlow(f) { clearTimeout(expiryTimer); drop("cloudAuthFlow").then(function () { goBack(f.back); }); }
function flowGone(f, e) {
  drop("cloudAuthFlow");
  showScreen(t("authFail"), t("authErrFlowGone") + (e && e.code ? "（" + e.code + "）" : ""));
  panel.appendChild(button("authBack", t(backUrlOf(f.back) ? "authRestart" : "cloudClose"), function () { goBack(f.back); }));
}
function showFlow(f, devCode) {
  clearTimeout(expiryTimer);
  if (!f || !f.flow || !(f.flowExpiresAt > Date.now())) return flowGone(f || {});
  expiryTimer = setTimeout(function () { flowGone(f); }, f.flowExpiresAt - Date.now());
  if (f.status === "email_required") return f.step === "email" ? renderEmail(f) : renderAskRegister(f);
  if (f.status === "code_sent") return renderCode(f, devCode);
  if (f.status === "link_confirmation_required") return renderLink(f);
  flowGone(f);
}
// 這個登入方式加進了既有帳號、也登入了：跟在帳號視窗按「綁定」完成後一樣，換到帳號視窗顯示結果
function joined(provider) {
  clearTimeout(expiryTimer);
  var state = Array.from(crypto.getRandomValues(new Uint8Array(16)), function (n) { return (256 + n).toString(16).slice(1); }).join("");
  drop("cloudAuthFlow").then(BBCloud.account).then(function (acc) {
    return BBCloud.challengeOf(acc.token);
  }).then(function (proof) {
    return accountReturn({ status: "linked", provider: provider, back: "account.html", continuation: { state: state, accountProof: proof } });
  }).catch(function (e) { fail(e, "account.html"); });
}
// 送出一步：一次只送一個；完成登入交給 done（沒給＝照一般登入），其他成功交給 next，留在原步驟的錯誤顯示在 errBox（之後呼叫 stay），作廢的錯誤換成「請重新登入」
function sendStep(f, card, errBox, run, next, done, stay) {
  if (card.dataset.busy) return;
  card.dataset.busy = "1";
  card.querySelectorAll("button,input").forEach(function (x) { x.disabled = true; });
  errBox.textContent = "";
  run().then(function (j) {
    if (j && j.status === "signed_in") { if (done) done(); else signedIn(f.back, j.email, j.isNewAccount); return; }
    if (!j || !j.status) throw Object.assign(new Error("bad_response"), { code: "bad_response" });
    applyStep(f, j);
    return saveFlow(f).then(function () { next(j); });
  }).catch(function (e) {
    delete card.dataset.busy;
    card.querySelectorAll("button,input").forEach(function (x) { x.disabled = !!x.dataset.wait; });
    var code = e && e.code;
    if (GONE.indexOf(code) >= 0 || !(f.flowExpiresAt > Date.now())) return flowGone(f, e);
    errBox.textContent = stepErrText(e);
    if (STAY.indexOf(code) < 0) console.warn("[BiBoost] auth flow:", code);
    if (stay) stay();
  });
}
function card() { var c = el("div", "authCard"); panel.appendChild(c); return c; }
// 1. 這個登入方式還沒有帳號：註冊帳號（主）／使用其他登入方式（回登入卡片；流程不用通知伺服器，30 分鐘自己失效）
function renderAskRegister(f) {
  showScreen(fill(t("authNotRegistered"), { provider: providerName(f.provider) }), "");
  art.hidden = false;
  var c = card();
  c.appendChild(el("p", "", t("authRegisterHint")));
  c.appendChild(button("authBtn primary", t("authRegister"), function () { f.step = "email"; saveFlow(f).then(function () { renderEmail(f); }); }));
  c.appendChild(button("authBtn", t("authOtherWay"), function () { cancelFlow(f); }));
}
// 2. 輸入 email：預填登入服務給的（可能是空的、Apple 的隱藏信箱），寄出前可以改
function renderEmail(f) {
  showScreen(t("authEmailHead"), t("authEmailLead"));
  var c = card();
  var input = el("input", "authInput");
  input.type = "email";
  input.autocomplete = "email";
  input.setAttribute("aria-labelledby", "authHead");
  input.setAttribute("aria-describedby", "authLead");
  input.value = f.email || f.suggestedEmail || "";
  c.appendChild(input);
  var err = c.appendChild(el("p", "authErr"));
  function send() {
    var email = input.value.trim();
    if (!email) { err.textContent = t("authErrBadEmail"); return; }
    sendStep(f, c, err, function () { return BBCloud.flowEmail(f.flow, email, f.api); }, function (j) { showFlow(f, j.devCode); });
  }
  c.appendChild(button("authBtn primary", t("authSendCode"), send));
  c.appendChild(button("authBtn", t("authOtherWay"), function () { cancelFlow(f); }));
  input.addEventListener("keydown", function (e) { if (e.key === "Enter") send(); });
  input.focus();
}
// 3. 輸入驗證碼（6 位數字，跟伺服器的 AuthFlowVerifyDto 一致）：六個格子，一格一碼、打完跳下一格、退格回上一格、可以一次貼上（或自動填入）六碼；
//    填滿就送出（沒有「驗證」按鈕），錯了清空、焦點回第一格。
//    重寄＝同一個 email 再寄一次（可以重寄的時間之前倒數）；換一個 email＝回登入卡片重新登入（寄出後不能換）
var CODE_LENGTH = 6;
var resendTimer = 0;
function renderCode(f, devCode) {
  showScreen(t("authCodeHead"), fill(t("authCodeLead"), { email: f.email || "" }));
  var c = card();
  var row = c.appendChild(el("div", "authCode"));
  row.setAttribute("role", "group");
  row.setAttribute("aria-labelledby", "authHead");
  row.setAttribute("aria-describedby", "authLead");
  var boxes = [];
  for (var i = 0; i < CODE_LENGTH; i++) boxes.push(codeBox(i));
  var err = c.appendChild(el("p", "authErr"));
  function codeBox(i) {
    var box = row.appendChild(el("input", "authInput codeBox"));
    box.type = "text";
    box.inputMode = "numeric";
    box.autocomplete = i === 0 ? "one-time-code" : "off";
    box.setAttribute("aria-label", (i + 1) + " / " + CODE_LENGTH);
    box.addEventListener("focus", function () { box.select(); });
    // 不設 maxLength：自動填入與貼上會把整組六碼放進第一格，在這裡分到各格
    box.addEventListener("input", function () {
      var digits = box.value.replace(/\D/g, ""), prev = box.dataset.prev || "";
      // 游標不在選取狀態時，已經有一碼的格子又打一碼：只留新打的
      if (prev && digits.length === 2) digits = digits.replace(prev, "");
      if (digits.length >= CODE_LENGTH) put(0, digits.slice(-CODE_LENGTH));
      else put(i, digits);
    });
    box.addEventListener("paste", function (e) {
      var digits = ((e.clipboardData && e.clipboardData.getData("text")) || "").replace(/\D/g, "");
      if (!digits) return;
      e.preventDefault();
      put(digits.length >= CODE_LENGTH ? 0 : i, digits.slice(0, CODE_LENGTH));
    });
    box.addEventListener("keydown", function (e) {
      if (e.key === "Backspace" && !box.value && i > 0) {
        e.preventDefault();
        setBox(boxes[i - 1], "");
        boxes[i - 1].focus();
      } else if (e.key === "ArrowLeft" && i > 0) { e.preventDefault(); boxes[i - 1].focus(); }
      else if (e.key === "ArrowRight" && i < CODE_LENGTH - 1) { e.preventDefault(); boxes[i + 1].focus(); }
      else if (e.key === "Enter") verify();
    });
    return box;
  }
  function setBox(box, digit) { box.value = digit; box.dataset.prev = digit; }
  // 從第 from 格開始填 digits；填滿就送出，沒填滿焦點移到下一格
  function put(from, digits) {
    if (!digits) { setBox(boxes[from], ""); return; }
    for (var k = 0; k < digits.length && from + k < CODE_LENGTH; k++) setBox(boxes[from + k], digits[k]);
    if (code().length === CODE_LENGTH) verify();
    else boxes[Math.min(from + digits.length, CODE_LENGTH - 1)].focus();
  }
  function code() { return boxes.map(function (b) { return b.value; }).join(""); }
  function clearCode() {
    boxes.forEach(function (b) { setBox(b, ""); });
    boxes[0].focus();
  }
  function verify() {
    var value = code();
    if (!/^\d{6}$/.test(value) || c.dataset.busy) return;
    sendStep(f, c, err, function () { return BBCloud.flowVerify(f.flow, value, f.api); }, function () { showFlow(f); }, null, clearCode);
  }
  var links = c.appendChild(el("div", "authLinks"));
  var resend = links.appendChild(button("authLink", t("authResend"), function () {
    sendStep(f, c, err, function () { return BBCloud.flowEmail(f.flow, f.email, f.api); }, function (j) { showFlow(f, j.devCode); });
  }));
  links.appendChild(button("authLink", t("authChangeEmail"), function () { cancelFlow(f); }));
  clearInterval(resendTimer);
  function tick() {
    if (!resend.isConnected) { clearInterval(resendTimer); return; }
    var left = Math.ceil(((f.resendAvailableAt || 0) - Date.now()) / 1000);
    if (left > 0) { resend.textContent = fill(t("authResendIn"), { s: left }); resend.dataset.wait = "1"; resend.disabled = true; }
    else if (resend.dataset.wait) { delete resend.dataset.wait; resend.textContent = t("authResend"); if (!c.dataset.busy) resend.disabled = false; }
  }
  tick();
  resendTimer = setInterval(tick, 1000);
  // 測試環境回傳的驗證碼只預填、不自動送出（按 Enter 送出），跟以前一樣讓人看得到這一步
  String(devCode || "").replace(/\D/g, "").slice(0, CODE_LENGTH).split("").forEach(function (d, k) { setBox(boxes[k], d); });
  boxes[devCode ? CODE_LENGTH - 1 : 0].focus();
}
// 4. email 已經有帳號：加入到這個帳號（主）／改用其他 email（回到輸入 email）／使用其他登入方式（回登入卡片）。
// 這是登入時用驗證過的 email 證明是同一個人，不是帳號合併
function renderLink(f) {
  showScreen(t("authLinkHead"), fill(t("authLinkLead"), { email: f.email || "", provider: providerName(f.provider) }));
  var c = card();
  var err = el("p", "authErr");
  c.appendChild(button("authBtn primary", t("authLinkAccept"), function () {
    sendStep(f, c, err, function () { return BBCloud.flowConfirm(f.flow, true, f.api); }, function () { showFlow(f); }, function () { joined(f.provider); });
  }));
  c.appendChild(button("authBtn", t("authLinkDecline"), function () {
    sendStep(f, c, err, function () {
      return BBCloud.flowConfirm(f.flow, false, f.api).then(function (j) {
        if (j.status === "email_required") { f.step = "email"; f.email = ""; }
        return j;
      });
    }, function () { showFlow(f); });
  }));
  c.appendChild(button("authBtn", t("authOtherWay"), function () { cancelFlow(f); }));
  c.appendChild(err);
}

// ---- 進入點 ----
(function () {
  var q = new URLSearchParams(location.search);
  var params = { code: q.get("code") || "", state: q.get("state") || "", error: q.get("error") || "" };
  try { history.replaceState(null, "", location.pathname); } catch (e) {}
  showScreen(t("cloudWorking"), "");
  // back 要先拿：失敗時 finishLogin 不會回傳它
  chrome.storage.local.get(["cloudAuthPending", "cloudAuthFlow"], function (s) {
    var back = (s && s.cloudAuthPending && s.cloudAuthPending.back) || "";
    if (back === "welcome.html") fitter.setWidth(472); // 全新安裝的歡迎頁比較寬（welcome.js）
    // 網址沒有 code（重新整理）而 email 驗證做到一半：接著做
    if (!params.code && !params.error && s && s.cloudAuthFlow) { showFlow(s.cloudAuthFlow); return; }
    var optional = back === "account.html" && typeof BBFeatures !== "undefined" && BBFeatures.optional
      ? BBFeatures.optional().catch(function () {}) : null;
    Promise.resolve(optional).then(function () { return BBCloud.finishLogin(params); }).then(function (r) {
      if (r.status === "signed_in") return r.isIdentityAdded ? joined(r.provider) : signedIn(r.back, r.email, r.isNewAccount);
      if (r.status === "email_required" || r.status === "link_confirmation_required") {
        var f = applyStep({ api: r.api, back: r.back, provider: r.provider }, r.flow);
        return saveFlow(f).then(function () { showFlow(f); });
      }
      return accountReturn(r);
    }).catch(function (e) { fail(e, (e && e.back) || back); });
  });
})();
