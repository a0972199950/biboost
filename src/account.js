"use strict";

(function () {
  var title = $("accountTitle"), notice = $("accountNotice"), error = $("accountError");
  var details = $("accountDetails"), extras = $("accountExtras"), empty = $("accountEmpty");
  var dialog = $("accountDialog"), dialogBody = $("dialogBody"), dialogError = $("dialogError"), dialogActions = $("dialogActions");
  var names = { google: "Google", apple: "Apple", line: "LINE" };
  var browsers = { chrome: "Chrome", edge: "Edge", firefox: "Firefox", safari: "Safari" };
  var session, busy = false, sessionChanged = false, finished = false;
  var callbackState = new URLSearchParams(location.search).get("continue");
  if (callbackState) {
    try { history.replaceState(null, "", location.pathname); } catch (e) {}
  }

  document.title = title.textContent = t("accountTitle");
  document.documentElement.lang = uiLanguage();
  $("accountBrand").textContent = t("brandName");
  $("identityTitle").textContent = t("accountMethods");
  $("identityHint").textContent = t("accountKeepOne");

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
  function add(parent, tag, label) {
    var node = document.createElement(tag);
    node.textContent = label;
    return parent.appendChild(node);
  }
  function button(parent, label, action, danger, ariaLabel) {
    var node = add(parent, "button", label);
    node.type = "button";
    if (danger) node.className = "danger";
    if (ariaLabel) node.setAttribute("aria-label", ariaLabel);
    node.addEventListener("click", function () {
      if (!busy && !sessionChanged) action();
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
  function run(task, feedback) {
    if (busy || sessionChanged) return;
    busy = true;
    feedback = feedback || error;
    feedback.textContent = "";
    var controls = Array.from(document.querySelectorAll("#accountEmpty button, #identityList button, #accountActions button, #accountDialog button, #accountDialog input"));
    var enabled = controls.filter(function (node) { return !node.disabled; });
    enabled.forEach(function (node) { node.disabled = true; });
    return Promise.resolve().then(task).catch(function (e) {
      (sessionChanged ? error : feedback).textContent = errorText(e);
    }).finally(function () {
      enabled.forEach(function (node) { node.disabled = false; });
      busy = false;
      if (sessionChanged && !finished) signedOut();
    });
  }

  function signedOut() {
    session = null;
    sessionChanged = false;
    if (dialog.open) dialog.close();
    details.hidden = true;
    extras.textContent = "";
    notice.textContent = t("accountNotSignedIn");
    empty.textContent = "";
    button(empty, t("loginOpen"), function () { location.replace(chrome.runtime.getURL(BBCloud.LOGIN_PAGE)); });
    button(empty, t("cloudClose"), closeSelf);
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
  function showDialog(key) {
    $("dialogTitle").textContent = t(key);
    dialogBody.textContent = "";
    dialogError.textContent = "";
    dialogActions.textContent = "";
    if (!dialog.open) dialog.showModal();
  }
  dialog.addEventListener("cancel", function (event) { if (busy) event.preventDefault(); });
  function dismissDialog() {
    button(dialogActions, t("cloudClose"), function () { dialog.close(); });
  }
  function confirmUnlink(provider) {
    showDialog("accountUnlink");
    add(dialogBody, "p", text("accountUnlinkConfirm", { provider: names[provider] }));
    button(dialogActions, t("accountUnlink"), function () {
      run(function () { return startUnlink(provider); }, dialogError);
    }, true);
    button(dialogActions, t("cloudCancel"), function () { dialog.close(); });
  }
  async function unlink(provider, retried) {
    try {
      var result = await call("POST", "/auth/unlink", { provider: provider });
      requireResponse(result && result.account && Array.isArray(result.account.identities) && !result.account.identities.includes(provider));
    } catch (e) {
      if (!retried && e.code === "reauth_required" && e.body && e.body.requiredProvider === provider) {
        return startUnlink(provider, true);
      }
      if (e.code === "last_identity" || e.code === "identity_not_found") {
        await loadAccount().catch(function () {});
      }
      throw e;
    }
    notice.textContent = text("accountUnlinked", { provider: names[provider] });
    await loadAccount();
  }

  async function loadAccount() {
    var account = await call("GET", "/me");
    if (sessionChanged) return;
    requireResponse(account && Array.isArray(account.identities));
    $("accountEmail").textContent = account.email || session.email;
    var limit = $("accountLimit"), summary = account.session;
    limit.hidden = !(summary && Number.isInteger(summary.maxSessions) && summary.maxSessions > 0);
    if (!limit.hidden) limit.textContent = text("accountSessionLimit", { browser: browsers[summary.platform] || browsers[detectBrowser()] || "", n: summary.maxSessions });
    var identities = $("identityList");
    identities.textContent = "";
    var linked = BBCloud.PROVIDERS.filter(function (provider) { return account.identities.includes(provider); });
    $("identityHint").hidden = linked.length !== 1;
    BBCloud.PROVIDERS.forEach(function (provider) {
      var row = add(identities, "div", "");
      row.className = "row";
      var isLinked = linked.includes(provider);
      add(row, "span", names[provider] + (isLinked ? " ✔" : ""));
      if (isLinked && linked.length > 1) button(row, t("accountUnlink"), function () { confirmUnlink(provider); }, false, t("accountUnlink") + " " + names[provider]);
      if (!isLinked) button(row, t("accountAdd"), function () {
        run(function () { return startAuth(provider, "link"); });
      }, false, t("accountAdd") + " " + names[provider]);
    });
    empty.textContent = "";
    details.hidden = false;
    extras.textContent = "";
    // A fresh target keeps a slow previous render from changing the new content.
    hook("renderAccountExtras", add(extras, "div", ""), account);
  }

  function checkbox(labelText) {
    var label = add(dialogBody, "label", "");
    var input = add(label, "input", "");
    input.type = "checkbox";
    add(label, "span", labelText);
    return input;
  }
  function showDeletion() {
    showDialog("accountDelete");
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
      button(dialogActions, t("accountRetry"), function () { run(loadDeletion, dialogError); });
      dismissDialog();
      throw e;
    }
    dialogBody.textContent = "";
    dialogActions.textContent = "";
    add(dialogBody, "p", t("accountDeleteWarning"));
    var deletion = preview.deletionRequest;
    if (deletion && deletion.status === "in_progress") {
      add(dialogBody, "p", t("accountDeletionRunning"));
      button(dialogActions, t("accountRetry"), function () { run(loadDeletion, dialogError); });
    }
    if (deletion && deletion.status === "failed") add(dialogBody, "p", t("accountDeletionFailed"));
    hook("renderDeletionExtras", add(dialogBody, "div", ""), preview);
    if (deletion && deletion.canCancel) button(dialogActions, t("accountCancelDeletion"), function () {
      run(cancelDeletion, dialogError);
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
        button(dialogActions, text("accountVerifyWith", { provider: names[p] }), function () {
          run(function () { return startAuth(p, "reauth", { kind: "delete" }); }, dialogError);
        });
      });
      return;
    }
    var apple = preview.requiredConfirmations.includes("acknowledgeAppleSubscription") ? checkbox(t("accountAppleAck")) : null;
    var confirmed = checkbox(t("accountIrreversible"));
    var submit = button(dialogActions, t("accountDeletePermanent"), function () {
      run(async function () {
        try {
          await deleteAccount(!!apple);
        } catch (e) {
          // 重新驗證過期由伺服器判斷（403 reauth_required）：重畫成要先驗證的畫面
          if (e.code !== "reauth_required") throw e;
          await loadDeletion();
          dialogError.textContent = t("accountReauthAgain");
        }
      }, dialogError);
    }, true);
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
    details.hidden = true;
    extras.textContent = "";
    notice.textContent = t("accountDeleted");
    button(empty, t("cloudClose"), closeSelf);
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
    dialog.close();
    notice.textContent = t("accountCancellationDone");
  }

  async function logout(all) {
    if (all) {
      var result = await call("POST", "/auth/logout-all", {});
      requireResponse(result && result.ok === true);
      await BBCloud.clearLogin("logout", session.token);
    } else {
      await BBCloud.logout(session.token);
    }
    finished = true;
    closeSelf();
  }
  function confirmLogoutAll() {
    showDialog("accountLogoutAll");
    add(dialogBody, "p", t("accountLogoutAllConfirm"));
    button(dialogActions, t("accountLogoutAll"), function () {
      run(function () { return logout(true); }, dialogError);
    }, true);
    button(dialogActions, t("cloudCancel"), function () { dialog.close(); });
  }
  var actions = $("accountActions");
  button(actions, t("cloudLogout"), function () { run(function () { return logout(false); }); });
  button(actions, t("accountLogoutAll"), confirmLogoutAll);
  button(actions, t("accountDelete"), function () { run(showDeletion, dialogError); }, true);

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
      notice.textContent = t("cloudWorking");
      session = await BBCloud.account();
      if (!session) return signedOut();
      await optional;
      try {
        await loadAccount();
      } catch (e) {
        if (!sessionChanged) {
          empty.textContent = "";
          button(empty, t("accountRetry"), start);
        }
        throw e;
      } finally {
        notice.textContent = "";
      }
      var after = await takeContinuation();
      if (!after || sessionChanged) return;
      if (after.kind === "delete") {
        try { await showDeletion(); } catch (e) { dialogError.textContent = errorText(e); }
      } else if (BBCloud.PROVIDERS.includes(after.provider)) {
        // 剛驗證完就接著做；有沒有過期由伺服器判斷（unlink 收到 reauth_required 會自己處理）
        if (after.kind === "linked") notice.textContent = text("accountLinked", { provider: names[after.provider] });
        if (after.kind === "unlink") await unlink(after.provider, after.retry);
      }
    });
  }
  start();
})();
