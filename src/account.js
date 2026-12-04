"use strict";

// 帳號視窗（account.html）。版面照網站 /account：帳號資訊卡（頭像、email、狀態標籤、登出）、分頁（帳號綁定＋選用模組註冊的分頁）、
// 最下面的刪除帳號。確認（解除綁定、刪除帳號）與結果（已綁定、已解除綁定、已取消刪除、失敗）都用置中的對話框。
(function () {
  var notice = $("accountNotice"), error = $("accountError");
  var details = $("accountDetails"), empty = $("accountEmpty");
  var dialog = $("accountDialog"), dialogBody = $("dialogBody"), dialogError = $("dialogError"), dialogActions = $("dialogActions");
  var names = { google: "Google", apple: "Apple", line: "LINE" };
  var browsers = { chrome: "Chrome", edge: "Edge", firefox: "Firefox", safari: "Safari" };
  // 登入方式的 logo（照網站 packages/ui 的 ProviderLogo：Google 四色 G、Apple 蘋果〔跟著文字顏色〕、LINE 綠色對話框）
  var LOGOS = {
    google: '<svg viewBox="0 0 18 18" aria-hidden="true"><path fill="#4285F4" d="M17.64 9.2c0-.64-.06-1.25-.16-1.84H9v3.48h4.84a4.14 4.14 0 0 1-1.8 2.72v2.26h2.92c1.7-1.57 2.68-3.88 2.68-6.62z"/><path fill="#34A853" d="M9 18c2.43 0 4.47-.8 5.96-2.18l-2.92-2.26c-.8.54-1.84.86-3.04.86-2.34 0-4.32-1.58-5.03-3.7H.96v2.33A9 9 0 0 0 9 18z"/><path fill="#FBBC05" d="M3.97 10.72A5.41 5.41 0 0 1 3.68 9c0-.6.1-1.18.29-1.72V4.95H.96A9 9 0 0 0 0 9c0 1.45.35 2.83.96 4.05l3.01-2.33z"/><path fill="#EA4335" d="M9 3.58c1.32 0 2.5.45 3.44 1.35l2.58-2.58C13.46.89 11.43 0 9 0A9 9 0 0 0 .96 4.95l3.01 2.33C4.68 5.16 6.66 3.58 9 3.58z"/></svg>',
    apple: '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M12.152 6.896c-.948 0-2.415-1.078-3.96-1.04-2.04.027-3.91 1.183-4.961 3.014-2.117 3.675-.546 9.103 1.519 12.09 1.013 1.454 2.208 3.09 3.792 3.039 1.52-.065 2.09-.987 3.935-.987 1.831 0 2.35.987 3.96.948 1.637-.026 2.676-1.48 3.676-2.948 1.156-1.688 1.636-3.325 1.662-3.415-.039-.013-3.182-1.221-3.22-4.857-.026-3.04 2.48-4.494 2.597-4.559-1.429-2.09-3.623-2.324-4.39-2.376-2-.156-3.675 1.09-4.61 1.09zM15.53 3.83c.843-1.012 1.4-2.427 1.245-3.83-1.207.052-2.662.805-3.532 1.818-.78.896-1.454 2.338-1.273 3.714 1.338.104 2.715-.688 3.559-1.701"/></svg>',
    line: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect width="24" height="24" rx="5" fill="#06C755"/><path fill="#fff" d="M12 5C8 5 4.8 7.6 4.8 10.8c0 2.8 2.5 5.2 5.9 5.7.2 0 .5.2.6.4.1.2 0 .6 0 .8l-.1.6c0 .2-.2.8.7.4s4.7-2.8 6.4-4.8c1.2-1.3 1.7-2.6 1.7-3.9C20.2 7.6 16.5 5 12 5z"/></svg>'
  };
  var ICONS = {
    ok: '<svg class="acctResultIcon ok" viewBox="0 0 52 52" aria-hidden="true"><circle cx="26" cy="26" r="23"/><path d="M15 27l8 8 15-17"/></svg>',
    fail: '<svg class="acctResultIcon fail" viewBox="0 0 52 52" aria-hidden="true"><circle cx="26" cy="26" r="23"/><path d="M26 14v15M26 37v.5"/></svg>'
  };
  var session, busy = false, sessionChanged = false, finished = false;
  var query = new URLSearchParams(location.search);
  var callbackState = query.get("continue");
  var wantedTab = query.get("tab") || "links"; // 想打開的分頁；還沒註冊（或沒有）就先顯示內建分頁
  if (callbackState) {
    try { history.replaceState(null, "", location.pathname); } catch (e) {}
  }

  document.title = t("accountTitle");
  $("accountInfo").setAttribute("aria-label", t("accountTitle"));
  document.documentElement.lang = uiLanguage();
  (function () {
    // 品牌名用 brandName（中文是「嗶速 | BiBoost」），副標是擴充名稱「 - 」後面那段（同 auth.html）
    var name = t("extName"), cut = name.indexOf(" - ");
    $("accountBrand").textContent = t("brandName");
    $("accountTagline").textContent = cut > 0 ? name.slice(cut + 3) : "";
  })();
  $("accountBusyText").textContent = t("cloudWorking");
  $("identityHint").textContent = t("accountKeepOne");
  $("dialogClose").setAttribute("aria-label", t("cloudClose"));
  // 視窗大小跟著內容（寬度照網站卡片；登入方式的綁定、解除會在這個視窗換到登入頁，所以不要太矮）
  bbFitWindow({ width: 440, minHeight: 560 });

  // ---- 分頁 ----
  // 內建一個分頁；選用模組在 renderAccountExtras 拿到的 view 註冊其他分頁。每次重讀帳號都重建，舊的 view 就此作廢
  var tabList = [], tabRound = 0;
  function showTabs() {
    var shown = tabList.some(function (tab) { return tab.id === wantedTab; }) ? wantedTab : "links";
    tabList.forEach(function (tab) {
      var on = tab.id === shown;
      tab.button.setAttribute("aria-selected", String(on));
      tab.panel.hidden = !on;
    });
  }
  function selectTab(id) {
    wantedTab = id;
    showTabs();
  }
  function addTab(id, title, panel) {
    var node = $("accountTabs").appendChild(document.createElement("button"));
    node.type = "button";
    node.id = "tab-" + id;
    node.className = "acctTab";
    node.textContent = title;
    node.setAttribute("role", "tab");
    node.setAttribute("aria-controls", panel.id);
    node.addEventListener("click", function () { selectTab(id); });
    tabList.push({ id: id, button: node, panel: panel });
    showTabs();
  }
  addTab("links", t("accountTabLinks"), $("panel-links"));
  function setState(label, tone) {
    var badge = $("accountState");
    badge.textContent = label || "";
    if (tone) badge.setAttribute("data-tone", tone);
    else badge.removeAttribute("data-tone");
  }
  function resetTabs() {
    tabRound++;
    tabList.splice(1).forEach(function (tab) { tab.button.remove(); tab.panel.remove(); });
    setState("");
    showTabs();
  }
  // tab(id, title)：註冊分頁、回傳放內容的元素；status(文字, 顏色)：資訊卡的狀態標籤
  function accountView() {
    var round = tabRound;
    return {
      get isConnected() { return round === tabRound; },
      tab: function (id, title) {
        var panel = document.createElement("div");
        if (round !== tabRound) return panel;
        var found = tabList.filter(function (tab) { return tab.id === id; })[0];
        if (found) return found.panel;
        panel.id = "panel-" + id;
        panel.setAttribute("role", "tabpanel");
        panel.setAttribute("aria-labelledby", "tab-" + id);
        $("accountExtras").appendChild(panel);
        addTab(id, title, panel);
        return panel;
      },
      status: function (label, tone) { if (round === tabRound) setState(label, tone); }
    };
  }

  // Wait for the existing optional loader before using any page hooks.
  var optional = Promise.resolve().then(function () {
    if (BBFeatures.optional) return BBFeatures.optional();
    return BBFeatures.check({}, "account_login");
  }).catch(function () {});

  function hook(name, target, data) {
    return optional.then(function () {
      var hooks = window.BBAccountHooks;
      if (target.isConnected && hooks && typeof hooks[name] === "function") return hooks[name](target, data);
    }).catch(function () {});
  }

  function text(key, values) {
    return t(key).replace(/\{(\w+)\}/g, function (match, k) {
      return Object.prototype.hasOwnProperty.call(values, k) ? values[k] : match;
    });
  }
  function add(parent, tag, label, cls) {
    var node = document.createElement(tag);
    node.textContent = label;
    if (cls) node.className = cls;
    return parent.appendChild(node);
  }
  // cls：按鈕樣式（slim、primary、danger、dangerSolid），一律加上 acctBtn
  function button(parent, label, action, cls, ariaLabel) {
    var node = add(parent, "button", label, "acctBtn" + (cls ? " " + cls : ""));
    node.type = "button";
    if (ariaLabel) node.setAttribute("aria-label", ariaLabel);
    node.addEventListener("click", function () {
      if (!busy && !sessionChanged) action(node);
    });
    return node;
  }
  function closeSelf() {
    try { chrome.tabs.getCurrent(function (tab) { if (tab) chrome.tabs.remove(tab.id); else window.close(); }); }
    catch (e) { window.close(); }
  }
  function call(method, path, body) {
    return BBCloud.authed(method, path, body, session.token);
  }
  function requireResponse(ok) {
    if (!ok) throw Object.assign(new Error("bad_response"), { code: "bad_response" });
  }
  function errorText(e) {
    var code = e && e.code;
    var messages = {
      last_identity: "accountKeepOne", identity_not_found: "accountMethodMissing",
      reauth_required: "accountReauthAgain", deletion_confirmation_required: "accountConfirmRequired",
      deletion_in_progress: "accountDeletionRunning", deletion_failed: "accountDeletionFailed",
      deletion_not_cancellable: "accountCannotCancel", not_logged_in: "signedOutExpired", network: "cloudErrNetwork"
    };
    if (e && e.signedOut) return t(e.signedOut === "deleted" ? "signedOutDeleted" : "signedOutExpired");
    return Object.prototype.hasOwnProperty.call(messages, code) ? t(messages[code]) : text("cloudErrGeneric", { code: code || "error" });
  }
  // feedback：錯誤要寫在哪（對話框裡的 dialogError）；沒給＝用「沒有完成」的對話框告訴使用者
  function run(task, feedback) {
    if (busy || sessionChanged) return;
    busy = true;
    if (feedback) feedback.textContent = "";
    error.textContent = "";
    var controls = Array.from(document.querySelectorAll("#accountEmpty button, #identityList button, #accountActions button, #deleteActions button, #accountDialog button, #accountDialog input"));
    var enabled = controls.filter(function (node) { return !node.disabled; });
    enabled.forEach(function (node) { node.disabled = true; });
    return Promise.resolve().then(task).catch(function (e) {
      if (e && e.shown) return; // 已經畫在畫面上（讀不到帳號的「重試」卡片）
      if (sessionChanged) error.textContent = errorText(e);
      else if (feedback) feedback.textContent = errorText(e);
      else showResult(false, t("accountFailTitle"), errorText(e));
    }).finally(function () {
      enabled.forEach(function (node) { node.disabled = false; });
      busy = false;
      if (sessionChanged && !finished) signedOut();
    });
  }

  function showOnly(view) {
    $("accountBusy").hidden = view !== "busy";
    $("accountEmptyCard").hidden = view !== "empty";
    details.hidden = view !== "details";
  }
  function signedOut() {
    session = null;
    sessionChanged = false;
    if (dialog.open) dialog.close();
    resetTabs();
    notice.textContent = t("accountNotSignedIn");
    empty.textContent = "";
    button(empty, t("loginOpen"), function () { location.replace(chrome.runtime.getURL(BBCloud.LOGIN_PAGE)); }, "primary");
    button(empty, t("cloudClose"), closeSelf);
    showOnly("empty");
  }
  chrome.storage.onChanged.addListener(function (changes, area) {
    if (area !== "local" || !changes.cloudAccount || !session) return;
    var next = changes.cloudAccount.newValue;
    if (next && next.token === session.token && next.api === session.api) return;
    sessionChanged = true;
    if (!busy && !finished) signedOut();
  });

  function startAuth(provider, purpose, after) {
    return BBCloud.startLogin({ provider: provider, purpose: purpose, back: "account.html", after: after, expectedToken: session.token });
  }
  function startUnlink(provider, retry) {
    return startAuth(provider, "reauth", { kind: "unlink", provider: provider, retry: !!retry });
  }

  // ---- 對話框 ----
  // showDialog：確認用（標題＋內容＋按鈕）；showResult：結果（打勾或驚嘆號、標題、一句說明、「關閉」）
  function showDialog(title) {
    dialog.classList.remove("result");
    $("dialogIcon").textContent = "";
    $("dialogTitle").textContent = title;
    dialogBody.textContent = "";
    dialogError.textContent = "";
    dialogActions.textContent = "";
    if (!dialog.open) dialog.showModal();
  }
  function showResult(ok, title, body) {
    showDialog(title);
    dialog.classList.add("result");
    $("dialogIcon").insertAdjacentHTML("beforeend", ICONS[ok ? "ok" : "fail"]);
    if (body) add(dialogBody, "p", body);
    button(dialogActions, t("cloudClose"), function () { dialog.close(); }, ok ? "primary" : "").focus();
  }
  dialog.addEventListener("cancel", function (event) { if (busy) event.preventDefault(); });
  $("dialogClose").addEventListener("click", function () { if (!busy) dialog.close(); });
  // 點遮罩（對話框外面）也關掉，處理中不關
  dialog.addEventListener("mousedown", function (event) {
    if (event.target !== dialog || busy) return;
    var r = dialog.getBoundingClientRect();
    if (event.clientX < r.left || event.clientX > r.right || event.clientY < r.top || event.clientY > r.bottom) dialog.close();
  });
  function dismissDialog() {
    button(dialogActions, t("cloudClose"), function () { dialog.close(); });
  }
  // 按下的按鈕在 pending 結束前轉圈（.acctBtn[aria-busy]）並停用；run 因為正在處理而沒有執行時 pending 是 undefined
  function progress(control, pending) {
    if (!control || !pending) return pending;
    control.disabled = true;
    control.setAttribute("aria-busy", "true");
    return pending.finally(function () {
      control.disabled = false;
      control.removeAttribute("aria-busy");
    });
  }
  function confirmUnlink(provider, rowButton) {
    showDialog(t("accountUnlinkTitle"));
    add(dialogBody, "p", text("accountUnlinkConfirm", { provider: names[provider] }));
    button(dialogActions, t("accountUnlinkYes"), function (confirmButton) {
      var pending = run(function () { return startUnlink(provider); }, dialogError);
      progress(rowButton, progress(confirmButton, pending));
    }, "dangerSolid");
    button(dialogActions, t("cloudCancel"), function () { dialog.close(); });
  }
  async function unlink(provider, retried) {
    try {
      var result = await call("POST", "/auth/unlink", { provider: provider });
      // Reauthentication proves one account; other accounts from this provider can stay linked.
      requireResponse(result && result.account && Array.isArray(result.account.identities));
    } catch (e) {
      if (!retried && e.code === "reauth_required" && e.body && e.body.requiredProvider === provider) {
        return startUnlink(provider, true);
      }
      if (e.code === "last_identity" || e.code === "identity_not_found") {
        await loadAccount().catch(function () {});
      }
      throw e;
    }
    await loadAccount();
    showResult(true, text("accountUnlinked", { provider: names[provider] }));
  }

  function identityRow(list, provider, isLinked, canUnlink) {
    var row = add(list, "li", "", isLinked ? "acctIdentity" : "acctIdentity off");
    var label = add(row, "span", "", "acctIdentityName");
    label.insertAdjacentHTML("beforeend", LOGOS[provider]);
    add(label, "span", names[provider]);
    if (isLinked) add(label, "span", t("accountBound"), "acctBadge linked");
    if (isLinked && canUnlink) {
      var unlinkButton = button(row, t("accountUnlink"), function (control) {
        confirmUnlink(provider, control);
      }, "danger slim", t("accountUnlink") + " " + names[provider]);
      unlinkButton.dataset.unlinkProvider = provider;
    }
    if (!isLinked) button(row, t("accountAdd"), function (control) {
      progress(control, run(function () { return startAuth(provider, "link"); }));
    }, "slim", t("accountAdd") + " " + names[provider]);
  }
  // email 放不下一行時只在 @ 前面換行；單一段還是太長就用省略號（滑過看完整的）
  function showEmail(email) {
    var box = $("accountEmail"), at = String(email || "").lastIndexOf("@");
    box.textContent = "";
    box.title = email || "";
    (at > 0 ? [email.slice(0, at), email.slice(at)] : [email || ""]).forEach(function (part) { add(box, "span", part); });
  }
  async function loadAccount() {
    var account = await call("GET", "/me");
    if (sessionChanged) return;
    requireResponse(account && Array.isArray(account.identities));
    showEmail(account.email || session.email);
    $("accountAvatar").textContent = bbInitials(account.email || session.email);
    $("accountAvatar").style.background = bbAvatarColor(account.email || session.email);
    var limit = $("accountLimit"), summary = account.session;
    limit.hidden = !(summary && Number.isInteger(summary.maxSessions) && summary.maxSessions > 0);
    if (!limit.hidden) limit.textContent = text("accountSessionLimit", { browser: browsers[summary.platform] || browsers[detectBrowser()] || "", n: summary.maxSessions });
    var identities = $("identityList");
    identities.textContent = "";
    var linked = BBCloud.PROVIDERS.filter(function (provider) { return account.identities.includes(provider); });
    $("identityHint").hidden = linked.length !== 1;
    BBCloud.PROVIDERS.forEach(function (provider) { identityRow(identities, provider, linked.includes(provider), linked.length > 1); });
    empty.textContent = "";
    showOnly("details");
    resetTabs();
    // A fresh view keeps a slow previous render from changing the new content.
    hook("renderAccountExtras", accountView(), account);
  }

  function checkbox(labelText) {
    var label = add(dialogBody, "label", "", "acctCheck");
    var input = add(label, "input", "");
    input.type = "checkbox";
    add(label, "span", labelText);
    return input;
  }
  function showDeletion() {
    showDialog(t("accountDelete"));
    add(dialogBody, "p", t("cloudWorking"));
    return loadDeletion();
  }
  async function loadDeletion() {
    var preview;
    try {
      preview = await call("GET", "/me/deletion");
      requireResponse(preview && preview.reauth && typeof preview.reauth.isRequired === "boolean" &&
        Array.isArray(preview.reauth.providers) && Array.isArray(preview.requiredConfirmations));
      if (sessionChanged) return;
    } catch (e) {
      dialogBody.textContent = "";
      dialogActions.textContent = "";
      button(dialogActions, t("accountRetry"), function (control) { progress(control, run(loadDeletion, dialogError)); });
      dismissDialog();
      throw e;
    }
    dialogBody.textContent = "";
    dialogActions.textContent = "";
    add(dialogBody, "p", t("accountDeleteWarning"));
    var deletion = preview.deletionRequest;
    if (deletion && deletion.status === "in_progress") {
      add(dialogBody, "p", t("accountDeletionRunning"));
      button(dialogActions, t("accountRetry"), function (control) { progress(control, run(loadDeletion, dialogError)); });
    }
    if (deletion && deletion.status === "failed") add(dialogBody, "p", t("accountDeletionFailed"));
    hook("renderDeletionExtras", add(dialogBody, "div", ""), preview);
    if (deletion && deletion.canCancel) button(dialogActions, t("accountCancelDeletion"), function (control) {
      progress(control, run(cancelDeletion, dialogError));
    });
    if (!deletion || deletion.status === "failed") renderDeleteConfirmation(preview);
    dismissDialog();
  }
  function renderDeleteConfirmation(preview) {
    var reauth = preview.reauth;
    // 以伺服器算的 isRequired 為準：本機時鐘不準時，拿它比 expiresAt 會一直要求重新驗證
    if (reauth.isRequired) {
      add(dialogBody, "p", t("accountReauthPrompt"));
      reauth.providers.filter(function (p) { return BBCloud.PROVIDERS.includes(p); }).forEach(function (p) {
        var b = button(dialogActions, text("accountVerifyWith", { provider: names[p] }), function (control) {
          progress(control, run(function () { return startAuth(p, "reauth", { kind: "delete" }); }, dialogError));
        });
        b.insertAdjacentHTML("afterbegin", LOGOS[p]);
        b.firstChild.setAttribute("width", "18");
        b.firstChild.setAttribute("height", "18");
      });
      return;
    }
    var apple = preview.requiredConfirmations.includes("acknowledgeAppleSubscription") ? checkbox(t("accountAppleAck")) : null;
    var confirmed = checkbox(t("accountIrreversible"));
    var submit = button(dialogActions, t("accountDeletePermanent"), function (control) {
      progress(control, run(async function () {
        try {
          await deleteAccount(!!apple);
        } catch (e) {
          // 重新驗證過期由伺服器判斷（403 reauth_required）：重畫成要先驗證的畫面
          if (e.code !== "reauth_required") throw e;
          await loadDeletion();
          dialogError.textContent = t("accountReauthAgain");
        }
      }, dialogError));
    }, "dangerSolid");
    function syncConfirmation() { submit.disabled = !confirmed.checked || !!apple && !apple.checked; }
    confirmed.addEventListener("change", syncConfirmation);
    if (apple) apple.addEventListener("change", syncConfirmation);
    syncConfirmation();
  }
  async function deleteAccount(acknowledgeApple) {
    try {
      var body = { confirm: true, locale: uiLanguage() };
      if (acknowledgeApple) body.acknowledgeAppleSubscription = true;
      var result = await call("POST", "/me/deletion", body);
      requireResponse(result && result.status === "deleted");
    } catch (e) {
      if (!sessionChanged) await loadDeletion().catch(function () {});
      throw e;
    }
    await BBCloud.clearLogin("logout", session.token);
    finished = true;
    sessionChanged = false;
    dialog.close();
    resetTabs();
    notice.textContent = t("accountDeleted");
    empty.textContent = "";
    $("accountEmptyCard").insertAdjacentHTML("afterbegin", ICONS.ok);
    button(empty, t("cloudClose"), closeSelf);
    showOnly("empty");
    setTimeout(closeSelf, 1800);
  }
  async function cancelDeletion() {
    try {
      var result = await call("POST", "/me/deletion/cancel", {});
      requireResponse(result && result.status === "cancelled");
    } catch (e) {
      if (!sessionChanged) await loadDeletion().catch(function () {});
      throw e;
    }
    showResult(true, t("accountCancellationDone"));
  }

  async function logout() {
    await BBCloud.logout(session.token);
    finished = true;
    closeSelf();
  }
  button($("accountActions"), t("cloudLogout"), function (control) { progress(control, run(logout)); }, "slim");
  button($("deleteActions"), t("accountDeleteOpen"), function () { run(showDeletion, dialogError); }).className = "acctDeleteLink";

  async function takeContinuation() {
    if (!/^[\w-]{32}$/.test(callbackState || "")) return;
    var proof = await BBCloud.challengeOf(session.token);
    return new Promise(function (resolve) {
      chrome.storage.local.get("cloudAfter", function (s) {
        var after = s && s.cloudAfter;
        if (!after || after.state !== callbackState || after.accountProof !== proof || sessionChanged) return resolve();
        chrome.storage.local.remove("cloudAfter", function () { resolve(after); });
      });
    });
  }
  function start() {
    return run(async function () {
      showOnly("busy");
      session = await BBCloud.account();
      if (!session) return signedOut();
      await optional;
      try {
        await loadAccount();
      } catch (e) {
        if (!sessionChanged) {
          notice.textContent = errorText(e);
          empty.textContent = "";
          button(empty, t("accountRetry"), start, "primary");
          // 伺服器不認這個登入（bad_token、no_token、沒見過的 401）時刻意不自動登出（cloud.js 的 SIGNED_OUT），
          // 但要讓使用者自己登出，不然會卡在這裡。只清本機，伺服器的登出失敗也照清；清完由 storage 的變動換成未登入的畫面
          if (e && e.status === 401 && !e.signedOut) {
            button(empty, t("cloudLogout"), function (control) {
              progress(control, run(function () { return BBCloud.logout(session.token); }));
            });
          }
          button(empty, t("cloudClose"), closeSelf);
          showOnly("empty");
          if (e && typeof e === "object") e.shown = true;
        }
        throw e;
      }
      var after = await takeContinuation();
      if (!after || sessionChanged) return;
      if (after.kind === "delete") {
        try { await showDeletion(); } catch (e) { dialogError.textContent = errorText(e); }
      } else if (BBCloud.PROVIDERS.includes(after.provider)) {
        // 剛驗證完就接著做；有沒有過期由伺服器判斷（unlink 收到 reauth_required 會自己處理）
        if (after.kind === "linked") showResult(true, text("accountLinked", { provider: names[after.provider] }));
        if (after.kind === "unlink") {
          var control = $("identityList").querySelector('[data-unlink-provider="' + after.provider + '"]');
          await progress(control, unlink(after.provider, after.retry));
        }
      }
    });
  }
  start();
})();
