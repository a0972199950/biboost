import { after, test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createEnv, closeAll, fakeResponse, plain } from "./helpers/load.mjs";

after(closeAll);
const account = { api: "https://api.biboost.app", token: "t".repeat(64), email: "me@example.com" };
const state = "s".repeat(32);
const future = () => Date.now() + 600_000;
const preview = (reauth = {}) => ({
  reauth: { isRequired: false, expiresAt: future(), providers: ["google", "line"], ...reauth },
  requiredConfirmations: ["confirm"], deletionRequest: null
});
const me = { email: account.email, identities: ["google", "line"], session: { platform: "edge", maxSessions: 5 } };
const $ = (env, selector) => env.document.querySelector(selector);
const byText = (env, label) => [...env.document.querySelectorAll("button")].find((b) => b.textContent === label);
const click = (env, label) => byText(env, label).click();
const proof = createHash("sha256").update(account.token).digest("base64url");

function boot({ routes = {}, storage = {}, next, query, optional } = {}) {
  const cloudAfter = next && { state, accountProof: proof, expiresAt: future(), ...next };
  const suffix = query ?? (next ? `?continue=${state}` : "");
  const env = createEnv({ htmlFile: "account.html", url: `chrome-extension://bcs-test/account.html${suffix}`, storage: { cloudAccount: account, cloudAfter, ...storage } });
  env.calls = [];
  env.fetchHandler = (url, init) => {
    const path = new URL(url).pathname;
    const body = init.body && JSON.parse(init.body);
    env.calls.push({ method: init.method, path, body, auth: init.headers.Authorization });
    const route = routes[`${init.method} ${path}`];
    const [status, data] = route ? route(body) : path === "/me" ? [200, me] : [404, { error: "not_found" }];
    return fakeResponse({ status, body: data });
  };
  env.closedTabs = [];
  env.chrome.tabs.getCurrent = (cb) => cb({ id: 7 });
  env.chrome.tabs.remove = (id) => env.closedTabs.push(id);
  // jsdom lacks the modal methods but supports the element and the open property.
  const dialog = $(env, "dialog");
  dialog.showModal = () => { dialog.open = true; };
  dialog.close = () => { dialog.open = false; };
  ["i18n.js", "common.js", "features.js", "cloud.js"].forEach((file) => env.load(file));
  if (optional) env.window.BBFeatures.optional = () => optional(env.window);
  env.load("account.js");
  return env;
}

test("opening requests /me; renders limits and linked providers and passes the unmodified account to the hook", async () => {
  const data = { ...me, identities: ["google"], extra: { key: "value" } };
  let result;
  const env = boot({
    routes: { "GET /me": () => [200, data] },
    optional: async (win) => {
      win.BBAccountHooks = { renderAccountExtras: (node, account) => { result = plain(account); node.textContent = "extra content"; } };
    }
  });
  await env.settle(35);
  assert.deepEqual(env.calls.map((call) => [call.path, call.auth]), [["/me", `Bearer ${account.token}`]]);
  assert.equal($(env, "#accountEmail").textContent, "me@example.com");
  assert.match($(env, "#accountLimit").textContent, /Edge.*5/);
  // 每一列：logo＋名稱，已綁定的多一個「Linked」標籤；沒綁的按鈕是「Link」
  const rows = [...env.document.querySelectorAll("#identityList li")];
  assert.deepEqual(rows.map((row) => row.querySelector(".acctIdentityName").textContent), ["GoogleLinked", "Apple", "LINE"]);
  assert.deepEqual(rows.map((row) => !!row.querySelector("svg")), [true, true, true]);
  assert.deepEqual(rows.map((row) => row.querySelector("button")?.textContent ?? null), [null, "Link", "Link"]);
  assert.match($(env, "#identityHint").textContent, /at least one/);
  assert.equal(byText(env, "Unlink"), undefined);
  assert.deepEqual(result, data);
  assert.equal($(env, "#accountExtras").textContent, "extra content");
  $(env, "[aria-label='Link LINE']").click();
  await env.settle(30);
  assert.equal(env.storage.cloudAuthPending.back, "account.html");
  assert.equal(env.storage.cloudAuthPending.purpose, "link");
  assert.equal(env.storage.cloudAuthPending.provider, "line");
  assert.equal(env.storage.cloudAuthPending.accountProof, proof);
  env.close();
});

test("unlink requires confirming with the exact provider, and the verified return unlinks once", async () => {
  const env = boot();
  await env.settle(30);
  $(env, "[aria-label='Unlink LINE']").click();
  assert.equal($(env, "#dialogTitle").textContent, "Unlink a sign-in method");
  assert.match($(env, "#dialogBody").textContent, /sign in once with this LINE account/);
  $(env, "#dialogActions button.dangerSolid").click();
  assert.equal($(env, "[aria-label='Unlink LINE']").disabled, true);
  assert.equal($(env, "#dialogActions button.dangerSolid").getAttribute("aria-busy"), "true");
  await env.settle(40);
  assert.equal(env.storage.cloudAuthPending.purpose, "reauth");
  assert.equal(env.storage.cloudAuthPending.provider, "line");
  assert.deepEqual(env.calls.map((call) => call.path), ["/me"]);
  env.close();

  let unlinked = false;
  const after = boot({
    next: { kind: "unlink", provider: "line" },
    routes: {
      "GET /me": () => [200, unlinked ? { ...me, identities: ["google"] } : me],
      "POST /auth/unlink": () => { unlinked = true; return [200, { account: { identities: ["google"] } }]; }
    }
  });
  await after.settle(45);
  assert.deepEqual(after.calls.map(({ method, path, body }) => [method, path, body]), [
    ["GET", "/me", undefined], ["POST", "/auth/unlink", { provider: "line" }], ["GET", "/me", undefined]
  ]);
  assert.equal(after.storage.cloudAfter, undefined);
  // 結果用對話框（打勾＋標題＋關閉），不是頂端一行字
  assert.equal($(after, "dialog").open, true);
  assert.equal($(after, "#dialogTitle").textContent, "LINE was unlinked.");
  assert.ok($(after, "#dialogIcon svg.ok"));
  click(after, "Close");
  assert.equal($(after, "dialog").open, false);
  after.close();
});

test("unlink succeeds when another account with the same provider stays linked", async () => {
  const env = boot({
    next: { kind: "unlink", provider: "google" },
    routes: {
      "POST /auth/unlink": () => [200, { account: { identities: me.identities } }]
    }
  });
  await env.settle(45);
  assert.deepEqual(env.calls.map(({ path }) => path), ["/me", "/auth/unlink", "/me"]);
  assert.ok($(env, "#dialogIcon svg.ok"));
  assert.ok($(env, "[aria-label='Unlink Google']"));
  env.close();
});

test("a linked sign-in method coming back is announced in a dialog", async () => {
  const env = boot({ next: { kind: "linked", provider: "apple" } });
  await env.settle(35);
  assert.equal($(env, "dialog").open, true);
  assert.equal($(env, "#dialogTitle").textContent, "Apple was linked as a sign-in method.");
  env.close();
});

test("a failed link start is shown in a dialog instead of a line of text", async () => {
  const env = boot();
  await env.settle(30);
  env.window.BBCloud.startLogin = () => Promise.reject(Object.assign(new Error("network"), { code: "network" }));
  $(env, "[aria-label='Link Apple']").click();
  await env.settle(20);
  assert.equal($(env, "dialog").open, true);
  assert.equal($(env, "#dialogTitle").textContent, "Couldn't complete that");
  assert.ok($(env, "#dialogIcon svg.fail"));
  env.close();
});

test("opening another account window cannot consume an unlink continuation", async () => {
  for (const params of [{ query: "" }, { query: `?continue=${"z".repeat(32)}` }, { next: { accountProof: "wrong" } }]) {
    const env = boot({ ...params, next: { kind: "unlink", provider: "line", ...params.next } });
    await env.settle(25);
    assert.deepEqual(env.calls.map((call) => call.path), ["/me"]);
    assert.equal(env.storage.cloudAfter.kind, "unlink");
    env.close();
  }
});

test("deletion first loads preview and only offers the server's reauthentication providers", async () => {
  const data = preview({ providers: ["line"], isRequired: true, expiresAt: null });
  let got;
  const env = boot({
    routes: { "GET /me/deletion": () => [200, data] },
    optional: async (win) => { win.BBAccountHooks = { renderDeletionExtras: (_el, details) => { got = plain(details); } }; }
  });
  await env.settle(25);
  click(env, "I want to delete my account");
  await env.settle(25);
  assert.deepEqual(got, data);
  assert.equal(byText(env, "Permanently delete"), undefined);
  assert.equal(byText(env, "Verify with Google"), undefined);
  click(env, "Verify with LINE");
  await env.settle(35);
  assert.deepEqual(env.storage.cloudAuthPending.after, { kind: "delete" });
  assert.equal(env.storage.cloudAuthPending.provider, "line");
  env.close();
});

test("deletion needs explicit confirmations after reauthentication and clears session data on success", async () => {
  const env = boot({
    next: { kind: "delete" },
    storage: { cloudAuthPending: { back: "welcome" }, cloudAuthFlow: {}, cloudOpenOnPopup: 1, cloudSignedOut: { reason: "expired" },
      cloudSync: { auto: true, rev: { extension: 1 }, snap: { x: "1" }, dirty: ["x"] }, customHosts: ["keep.example.com"] },
    routes: {
      "GET /me/deletion": () => [200, { ...preview(), requiredConfirmations: ["confirm", "acknowledgeAppleSubscription"] }],
      "POST /me/deletion": () => [200, { status: "deleted" }]
    }
  });
  await env.settle(40);
  const submit = byText(env, "Permanently delete");
  assert.equal(submit.disabled, true);
  const [apple, confirm] = env.document.querySelectorAll("dialog input");
  confirm.click();
  assert.equal(submit.disabled, true);
  apple.click();
  assert.equal(submit.disabled, false);
  submit.click();
  submit.click();
  await env.settle(40);
  assert.deepEqual(env.calls.filter((call) => call.method === "POST").map((call) => [call.path, call.body]), [
    ["/me/deletion", { confirm: true, locale: "en", acknowledgeAppleSubscription: true }]
  ]);
  assert.equal($(env, "#accountNotice").textContent, "Account deleted.");
  for (const key of ["cloudAccount", "cloudAfter", "cloudAuthPending", "cloudAuthFlow", "cloudOpenOnPopup", "cloudSignedOut"]) {
    assert.equal(env.storage[key], undefined, key);
  }
  assert.deepEqual(env.storage.cloudSync, { auto: false, rev: {}, snap: {}, dirty: [], lastUp: 0, lastDown: 0 });
  assert.deepEqual(env.storage.customHosts, ["keep.example.com"]);
  click(env, "Close");
  assert.deepEqual(env.closedTabs, [7]);
  env.close();
});

test("reauthentication expiry is the server's call: a fast local clock does not block, and reauth_required redraws the verify step", async () => {
  let expired = false;
  const env = boot({
    routes: {
      // 本機時鐘快：伺服器說不用重新驗證，但 expiresAt 在本機看起來已經過了
      "GET /me/deletion": () => [200, preview(expired ? { isRequired: true, expiresAt: null } : { expiresAt: Date.now() - 60_000 })],
      "POST /me/deletion": () => { expired = true; return [403, { error: "reauth_required" }]; }
    }
  });
  await env.settle(25);
  click(env, "I want to delete my account");
  await env.settle(25);
  assert.ok(byText(env, "Permanently delete"), "the server said no reauthentication is needed");
  $(env, "dialog input").click();
  click(env, "Permanently delete");
  await env.settle(40);
  assert.deepEqual(env.calls.filter((call) => call.method === "POST").map((call) => call.path), ["/me/deletion"]);
  assert.equal(byText(env, "Permanently delete"), undefined);
  assert.ok(byText(env, "Verify with LINE"));
  assert.notEqual($(env, "#dialogError").textContent, "");
  assert.equal(env.storage.cloudAccount.token, account.token);
  env.close();
});

test("a deletion failure rereads the preview and allows cancelling the failed request", async () => {
  let failed = false;
  const env = boot({
    routes: {
      "GET /me/deletion": () => [200, { ...preview(), deletionRequest: failed ? { status: "failed", canCancel: true } : null }],
      "POST /me/deletion": () => { failed = true; return [503, { error: "deletion_failed" }]; },
      "POST /me/deletion/cancel": () => [200, { status: "cancelled" }]
    }
  });
  await env.settle(25);
  click(env, "I want to delete my account");
  await env.settle(25);
  $(env, "dialog input").click();
  click(env, "Permanently delete");
  await env.settle(25);
  assert.match($(env, "#dialogError").textContent, /couldn't delete/);
  click(env, "Cancel this deletion request");
  await env.settle(25);
  // 確認的內容換成結果的對話框
  assert.equal($(env, "dialog").open, true);
  assert.equal($(env, "#dialogTitle").textContent, "Deletion request cancelled.");
  assert.equal(byText(env, "Permanently delete"), undefined);
  assert.equal(env.storage.cloudAccount.token, account.token);
  env.close();
});

test("sign out of all devices waits for a successful server response; local sign-out works offline", async () => {
  let all = false;
  const env = boot({
    routes: {
      "POST /auth/logout-all": () => all ? [200, { ok: true, revoked: 3 }] : [503, { error: "unavailable" }]
    }
  });
  await env.settle(25);
  click(env, "Sign out of all devices");
  $(env, "#dialogActions button.dangerSolid").click();
  await env.settle(25);
  assert.match($(env, "#dialogError").textContent, /unavailable/);
  assert.equal(env.storage.cloudAccount.token, account.token);
  all = true;
  $(env, "#dialogActions button.dangerSolid").click();
  await env.settle(25);
  assert.equal(env.storage.cloudAccount, undefined);
  assert.deepEqual(env.closedTabs, [7]);
  env.close();

  const offline = boot({ routes: { "POST /auth/logout": () => { throw new TypeError("offline"); } } });
  await offline.settle(25);
  click(offline, "Sign out");
  await offline.settle(25);
  assert.equal(offline.storage.cloudAccount, undefined);
  assert.deepEqual(offline.closedTabs, [7]);
  offline.close();
});
