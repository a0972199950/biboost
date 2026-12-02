// src/auth.js（登入回跳頁）：換 token 之後的 email 驗證各步驟、先問再綁、重新登入與加入登入方式的回跳。
// 後台用假的回應；jsdom 不會真的換頁（location.replace），所以看 storage 與畫面
import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createEnv, plain, closeAll } from "./helpers/load.mjs";

after(closeAll);
const API = "https://api.biboost.app";
const STATE = "s".repeat(32), FLOW = "f".repeat(64), TOKEN = "a".repeat(64);
const SOON = () => Date.now() + 30 * 60 * 1000;
const proof = createHash("sha256").update(TOKEN).digest("base64url");

// exchange(body, auth) / flows[step](body) → [status, obj]
function bootAuth({ query = `?code=c1&state=${STATE}`, storage = {}, pending = {}, exchange, flows = {}, optional } = {}) {
  const st = { ...storage };
  if (pending) st.cloudAuthPending = { api: API, state: STATE, verifier: "v".repeat(64), t: Date.now(), back: "welcome.html", provider: "apple", ...pending };
  const env = createEnv({ htmlFile: "auth.html", url: "chrome-extension://bcs-test/auth.html" + query, storage: st });
  env.calls = [];
  env.fetchHandler = (url, init = {}) => {
    const u = new URL(url);
    const body = init.body ? JSON.parse(init.body) : undefined;
    env.calls.push({ path: u.pathname, body });
    const reply = (status, obj) => ({ ok: status < 300, status, json: () => Promise.resolve(obj) });
    if (u.pathname === "/auth/oauth/exchange") return reply(...exchange(body, init.headers && init.headers.Authorization));
    const m = u.pathname.match(/^\/auth\/flows\/(\w+)$/);
    if (m && flows[m[1]]) return reply(...flows[m[1]](body));
    return reply(404, { error: "not_found" });
  };
  ["i18n.js", "common.js", "features.js", "cloud.js", "cloud-ui.js"].forEach((f) => env.load(f));
  if (optional) env.window.BBFeatures.optional = () => optional(env.window);
  env.load("auth.js");
  return env;
}
const $ = (env, sel) => env.document.querySelector(sel);
const head = (env) => $(env, "#authHead").textContent;
const lead = (env) => $(env, "#authLead").textContent;
const buttons = (env) => [...env.document.querySelectorAll("#authPanel button")].map((b) => b.textContent);
const click = (env, text) => [...env.document.querySelectorAll("#authPanel button")].find((b) => b.textContent === text).click();
const emailRequired = (extra = {}) => [200, { status: "email_required", flow: FLOW, flowExpiresAt: SOON(), provider: "apple", suggestedEmail: "abc@privaterelay.appleid.com", ...extra }];

describe("sign-in that needs an email", () => {
  test("no account for this sign-in yet: a choice first, then sign up → email (prefilled, editable) → code → signed in", async () => {
    const env = bootAuth({
      exchange: () => emailRequired(),
      flows: {
        email: (b) => [200, { status: "code_sent", flow: FLOW, flowExpiresAt: SOON(), email: b.email, codeExpiresAt: Date.now() + 600e3, resendAvailableAt: Date.now() + 60e3 }],
        verify: () => [200, { status: "signed_in", token: TOKEN, account: { email: "me@example.com" } }]
      }
    });
    await env.settle(40);
    assert.equal(head(env), "This Apple account doesn’t have a BiBoost account yet");
    assert.equal(lead(env), "");
    assert.equal($(env, "#authPanel input"), null, "not straight to the email step");
    assert.deepEqual(buttons(env), ["Create account", "Use another sign-in method"]);
    assert.equal(env.storage.cloudAuthFlow.flow, FLOW);
    assert.equal(env.storage.cloudAuthFlow.back, "welcome.html");
    assert.equal(env.storage.cloudAuthFlow.provider, "apple");
    assert.equal("cloudAccount" in env.storage, false);
    click(env, "Create account");
    await env.settle(20);
    const input = $(env, "#authPanel input");
    assert.equal(input.value, "abc@privaterelay.appleid.com");
    assert.equal(lead(env), "We'll send a code to this address. You can't change the address once the code is sent.");
    input.value = "me@example.com";
    click(env, "Send code");
    await env.settle(40);
    assert.deepEqual(env.calls.at(-1).body, { flow: FLOW, email: "me@example.com", locale: "en" });
    assert.equal(head(env), "Enter the code");
    assert.equal(lead(env), "We sent a 6-digit code to me@example.com.");
    const resend = [...env.document.querySelectorAll("#authPanel .authLink")][0];
    assert.match(resend.textContent, /^Resend in \d+s$/);
    assert.equal(resend.disabled, true);
    $(env, "#authPanel input").value = "123456";
    click(env, "Verify");
    await env.settle(40);
    assert.deepEqual(env.calls.at(-1).body, { flow: FLOW, code: "123456" });
    assert.deepEqual(env.storage.cloudAccount, { api: API, token: TOKEN, email: "me@example.com" });
    assert.equal("cloudAuthFlow" in env.storage, false, "done → forgotten");
    env.close();
  });

  test("errors that let you try again stay on the step; a used-up flow asks to sign in again", async () => {
    let n = 0;
    const env = bootAuth({
      query: "", pending: null, exchange: () => [500, {}],
      storage: { cloudAuthFlow: { api: API, back: "welcome.html", provider: "apple", flow: FLOW, flowExpiresAt: SOON(), status: "code_sent", email: "me@example.com", resendAvailableAt: 0 } },
      flows: { verify: () => (++n === 1 ? [400, { error: "code_wrong", attemptsLeft: 4 }] : [429, { error: "too_many_attempts" }]) }
    });
    await env.settle(40);
    assert.equal(head(env), "Enter the code");
    $(env, "#authPanel input").value = "12";
    click(env, "Verify");
    assert.equal($(env, ".authErr").textContent, "Enter the 6-digit code.", "checked before sending");
    assert.equal(n, 0);
    $(env, "#authPanel input").value = "111111";
    click(env, "Verify");
    await env.settle(30);
    assert.equal($(env, ".authErr").textContent, "Wrong code. Tries left: 4.");
    assert.equal(head(env), "Enter the code");
    $(env, "#authPanel input").value = "222222";
    click(env, "Verify");
    await env.settle(30);
    assert.equal(head(env), "Sign-in failed");
    assert.match(lead(env), /This verification has expired\. Please sign in again\./);
    assert.deepEqual(buttons(env), ["Sign in again"]);
    assert.equal("cloudAuthFlow" in env.storage, false);
    env.close();
  });

  test("'Use another sign-in method' forgets the flow without telling the server", async () => {
    const env = bootAuth({ exchange: () => emailRequired() });
    await env.settle(40);
    click(env, "Use another sign-in method");
    await env.settle(20);
    assert.equal("cloudAuthFlow" in env.storage, false);
    assert.equal(env.calls.filter((c) => c.path.startsWith("/auth/flows/")).length, 0);
    env.close();
  });

  test("reloading the page picks the flow up where it was; an expired one asks to sign in again", async () => {
    const flow = { api: API, back: "welcome.html", provider: "line", flow: FLOW, flowExpiresAt: SOON(), status: "code_sent", email: "me@example.com", resendAvailableAt: 0 };
    const env = bootAuth({ query: "", pending: null, storage: { cloudAuthFlow: flow }, exchange: () => [500, {}] });
    await env.settle(30);
    assert.equal(head(env), "Enter the code");
    assert.equal(env.calls.length, 0);
    env.close();
    const old = bootAuth({ query: "", pending: null, storage: { cloudAuthFlow: { ...flow, flowExpiresAt: Date.now() - 1 } }, exchange: () => [500, {}] });
    await old.settle(30);
    assert.equal(head(old), "Sign-in failed");
    assert.equal("cloudAuthFlow" in old.storage, false);
    old.close();
  });
});

describe("email already belongs to an account", () => {
  const LINK = () => [200, { status: "link_confirmation_required", flow: FLOW, flowExpiresAt: SOON(), provider: "line", email: "me@example.com" }];
  test("'Add to this account' confirms, signs in and hands off to the account window like adding a method there", async () => {
    let hooked = 0;
    const env = bootAuth({ pending: { provider: "line" }, exchange: LINK, flows: { confirm: (b) => (b.accept ? [200, { status: "signed_in", token: TOKEN, account: { email: "me@example.com" } }] : [500, {}]) } });
    env.window.BBAccountHooks = { afterSignIn: () => { hooked++; } };
    await env.settle(40);
    assert.equal(head(env), "This email already has a BiBoost account");
    assert.equal(lead(env), "Add this LINE sign-in method to the account for me@example.com?");
    assert.deepEqual(buttons(env), ["Add to this account", "Use a different email", "Use another sign-in method"]);
    click(env, "Add to this account");
    await env.settle(40);
    assert.deepEqual(env.calls.at(-1).body, { flow: FLOW, accept: true });
    assert.equal(env.storage.cloudAccount.token, TOKEN);
    const { expiresAt, state, ...after } = plain(env.storage.cloudAfter);
    assert.ok(expiresAt > Date.now());
    assert.match(state, /^[\w-]{32}$/);
    assert.deepEqual(after, { kind: "linked", provider: "line", accountProof: proof });
    assert.equal(hooked, 0, "not treated as a brand-new sign-in");
    assert.equal("cloudAuthFlow" in env.storage, false);
    env.close();
  });
  test("'Use a different email' goes back to the email step (empty when nothing was suggested)", async () => {
    const env = bootAuth({ pending: { provider: "line" }, exchange: LINK, flows: { confirm: () => emailRequired({ provider: "line", suggestedEmail: null }) } });
    await env.settle(40);
    click(env, "Use a different email");
    await env.settle(40);
    assert.deepEqual(env.calls.at(-1).body, { flow: FLOW, accept: false });
    assert.equal(head(env), "Enter your email");
    assert.equal($(env, "#authPanel input").value, "");
    assert.equal(env.storage.cloudAuthFlow.step, "email", "a reload stays on the email step");
    env.close();
  });
  test("'Use another sign-in method' leaves this screen without confirming or declining", async () => {
    const env = bootAuth({ pending: { provider: "line" }, exchange: LINK });
    await env.settle(40);
    click(env, "Use another sign-in method");
    await env.settle(20);
    assert.equal("cloudAuthFlow" in env.storage, false);
    assert.equal("cloudAccount" in env.storage, false);
    assert.equal(env.calls.filter((c) => c.path.startsWith("/auth/flows/")).length, 0);
    env.close();
  });
});

describe("sign-in that added the method to an existing account", () => {
  test("isIdentityAdded: hands off to the account window like adding a method there", async () => {
    let hooked = 0;
    const env = bootAuth({
      pending: { provider: "google", back: "welcome.html?login=1" },
      exchange: () => [200, { status: "signed_in", token: TOKEN, account: { email: "me@example.com" }, isIdentityAdded: true }]
    });
    env.window.BBAccountHooks = { afterSignIn: () => { hooked++; } };
    await env.settle(40);
    assert.equal(env.storage.cloudAccount.token, TOKEN);
    const { expiresAt, state, ...after } = plain(env.storage.cloudAfter);
    assert.ok(expiresAt > Date.now());
    assert.match(state, /^[\w-]{32}$/);
    assert.deepEqual(after, { kind: "linked", provider: "google", accountProof: proof });
    assert.equal(hooked, 0);
    env.close();
  });
});

describe("account window sign-ins and failures", () => {
  test("adding a sign-in method that belongs to another account explains how to fix it; nothing is merged", async () => {
    const env = bootAuth({ pending: { provider: "line", purpose: "link", back: "account.html" }, storage: { cloudAccount: { api: API, token: TOKEN, email: "me@example.com" } }, exchange: () => [409, { error: "merge_not_supported" }] });
    await env.settle(40);
    assert.equal(head(env), "Sign-in failed");
    assert.match(lead(env), /^This LINE sign-in is already used by another account\./);
    assert.deepEqual(buttons(env), ["Back"]);
    assert.equal(env.calls.filter((c) => c.path.startsWith("/auth/flows/")).length, 0);
    env.close();
  });
  test("added: the account window is told which method was added", async () => {
    const env = bootAuth({ pending: { provider: "line", purpose: "link", back: "account.html", accountProof: proof }, storage: { cloudAccount: { api: API, token: TOKEN, email: "me@example.com" } }, exchange: () => [200, { status: "linked", merged: false, account: { email: "me@example.com" } }] });
    await env.settle(40);
    const { expiresAt, ...after } = plain(env.storage.cloudAfter);
    assert.ok(expiresAt > Date.now());
    assert.deepEqual(after, { kind: "linked", provider: "line", state: STATE, accountProof: proof });
    env.close();
  });
  test("only successful reauthentication hands off an unlink bound to the original session", async () => {
    const pending = { provider: "apple", purpose: "reauth", back: "account.html", accountProof: proof, after: { kind: "unlink", provider: "apple" } };
    const storage = { cloudAccount: { api: API, token: TOKEN, email: "me@example.com" } };
    const expiresAt = SOON();
    const env = bootAuth({ pending, storage, exchange: () => [200, { status: "reauthenticated", expiresAt }] });
    await env.settle(40);
    assert.deepEqual(plain(env.storage.cloudAfter), { ...pending.after, state: STATE, accountProof: proof, expiresAt });
    env.close();
    const wrong = bootAuth({ pending, storage: { cloudAccount: { ...storage.cloudAccount, token: "new" } } });
    await wrong.settle(40);
    assert.equal(wrong.calls.length, 0);
    assert.equal(wrong.storage.cloudAfter, undefined);
    wrong.close();
  });
  test("normal sign-in waits for the optional loader before taking the post-login hook", async () => {
    let release, hookCall;
    const env = bootAuth({
      pending: { back: "welcome.html?login=1" },
      exchange: () => [200, { status: "signed_in", token: TOKEN, account: { email: "me@example.com" } }],
      optional: (win) => new Promise((resolve) => { release = () => {
        win.BBAccountHooks = { afterSignIn: (ctx) => { hookCall = plain(ctx); } };
        resolve();
      }; })
    });
    await env.settle(40);
    assert.equal(hookCall, undefined);
    assert.equal(env.storage.cloudAccount.token, TOKEN);
    release();
    await env.settle(20);
    assert.deepEqual(hookCall, { back: "welcome.html?login=1", email: "me@example.com", isNewAccount: false });
    env.close();
  });
  test("the post-login hook is told when the account was just created, from the redirect and from the code step", async () => {
    const done = { status: "signed_in", token: TOKEN, account: { email: "me@example.com" }, isNewAccount: true };
    for (const direct of [true, false]) {
      let hookCall;
      const env = bootAuth({
        query: direct ? `?code=c1&state=${STATE}` : "",
        pending: direct ? { back: "welcome.html" } : null,
        storage: direct ? {} : { cloudAuthFlow: { api: API, back: "welcome.html", provider: "line", flow: FLOW, flowExpiresAt: SOON(), status: "code_sent", email: "me@example.com", resendAvailableAt: 0 } },
        exchange: () => [200, done],
        flows: { verify: () => [200, done] }
      });
      env.window.BBAccountHooks = { afterSignIn: (ctx) => { hookCall = plain(ctx); } };
      await env.settle(40);
      if (!direct) {
        $(env, "#authPanel input").value = "123456";
        click(env, "Verify");
        await env.settle(40);
      }
      assert.deepEqual(hookCall, { back: "welcome.html", email: "me@example.com", isNewAccount: true });
      env.close();
    }
  });
  test("re-login with a method this account doesn't have", async () => {
    const env = bootAuth({ pending: { provider: "apple", purpose: "reauth", back: "account.html" }, storage: { cloudAccount: { api: API, token: TOKEN, email: "me@example.com" } }, exchange: () => [403, { error: "reauth_identity_mismatch" }] });
    await env.settle(40);
    assert.equal(lead(env), "Please confirm with a sign-in method already linked to this account");
    env.close();
  });
  test("an error from the sign-in service shows the code with a way back", async () => {
    const env = bootAuth({ query: `?error=access_denied&state=${STATE}`, exchange: () => [500, {}] });
    await env.settle(30);
    assert.equal(head(env), "Sign-in failed");
    assert.match(lead(env), /access_denied/);
    assert.deepEqual(buttons(env), ["Back"]);
    env.close();
  });
});
