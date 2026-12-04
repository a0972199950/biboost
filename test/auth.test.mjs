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
const artShown = (env) => !$(env, "#authArt").hidden;
const buttons = (env) => [...env.document.querySelectorAll("#authPanel button")].map((b) => b.textContent);
const click = (env, text) => [...env.document.querySelectorAll("#authPanel button")].find((b) => b.textContent === text).click();
// 驗證碼的六個格子：在目前有焦點的格子一碼一碼打（焦點會自己跳到下一格）
const codeBoxes = (env) => [...env.document.querySelectorAll("#authPanel .codeBox")];
function typeCode(env, digits) {
  for (const d of digits) {
    const box = env.document.activeElement;
    assert.ok(box.classList.contains("codeBox"), "focus stays in the code boxes");
    box.value = d;
    box.dispatchEvent(new env.window.Event("input", { bubbles: true }));
  }
}
function pasteCode(env, box, text) {
  const e = new env.window.Event("paste", { bubbles: true, cancelable: true });
  Object.defineProperty(e, "clipboardData", { value: { getData: () => text } });
  box.dispatchEvent(e);
}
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
    assert.equal(artShown(env), true, "the picture above the title is shown on this step");
    assert.equal(env.storage.cloudAuthFlow.flow, FLOW);
    assert.equal(env.storage.cloudAuthFlow.back, "welcome.html");
    assert.equal(env.storage.cloudAuthFlow.provider, "apple");
    assert.equal("cloudAccount" in env.storage, false);
    click(env, "Create account");
    await env.settle(20);
    const input = $(env, "#authPanel input");
    assert.equal(input.value, "abc@privaterelay.appleid.com");
    assert.equal(lead(env), "We'll send a code to this address. You can't change the address once the code is sent.");
    assert.equal(artShown(env), false, "and only on that step");
    input.value = "me@example.com";
    click(env, "Send code");
    await env.settle(40);
    assert.deepEqual(env.calls.at(-1).body, { flow: FLOW, email: "me@example.com", locale: "en" });
    assert.equal(head(env), "Enter the code");
    assert.equal(lead(env), "We sent a 6-digit code to me@example.com.");
    assert.equal(artShown(env), false);
    const resend = [...env.document.querySelectorAll("#authPanel .authLink")][0];
    assert.match(resend.textContent, /^Resend in \d+s$/);
    assert.equal(resend.disabled, true);
    assert.equal(codeBoxes(env).length, 6);
    assert.ok(codeBoxes(env).every((b) => b.inputMode === "numeric"));
    assert.equal(codeBoxes(env)[0].autocomplete, "one-time-code");
    assert.equal(env.document.activeElement, codeBoxes(env)[0]);
    assert.deepEqual(buttons(env).filter((b) => b === "Verify"), [], "no verify button");
    typeCode(env, "123456");
    await env.settle(40);
    assert.deepEqual(env.calls.at(-1).body, { flow: FLOW, code: "123456" }, "sent as soon as the sixth digit is in");
    assert.deepEqual(env.storage.cloudAccount, { api: API, token: TOKEN, email: "me@example.com" });
    assert.equal("cloudAuthFlow" in env.storage, false, "done → forgotten");
    env.close();
  });

  for (const [provider, name] of [["google", "Google"], ["line", "LINE"]]) {
    test(`no account for a ${name} sign-in: the same screen with the picture above the title`, async () => {
      const env = bootAuth({ pending: { provider }, exchange: () => emailRequired({ provider, suggestedEmail: null }) });
      await env.settle(40);
      assert.equal(head(env), `This ${name} account doesn’t have a BiBoost account yet`);
      assert.equal(artShown(env), true);
      env.close();
    });
  }

  test("errors that let you try again stay on the step; a used-up flow asks to sign in again", async () => {
    let n = 0;
    const env = bootAuth({
      query: "", pending: null, exchange: () => [500, {}],
      storage: { cloudAuthFlow: { api: API, back: "welcome.html", provider: "apple", flow: FLOW, flowExpiresAt: SOON(), status: "code_sent", email: "me@example.com", resendAvailableAt: 0 } },
      flows: { verify: () => (++n === 1 ? [400, { error: "code_wrong", attemptsLeft: 4 }] : [429, { error: "too_many_attempts" }]) }
    });
    await env.settle(40);
    assert.equal(head(env), "Enter the code");
    typeCode(env, "12");
    codeBoxes(env)[2].dispatchEvent(new env.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await env.settle(20);
    assert.equal(n, 0, "nothing is sent until all six digits are in");
    typeCode(env, "1111");
    await env.settle(30);
    assert.equal(n, 1);
    assert.equal($(env, ".authErr").textContent, "Wrong code. Tries left: 4.");
    assert.equal(head(env), "Enter the code");
    assert.deepEqual(codeBoxes(env).map((b) => b.value), ["", "", "", "", "", ""], "cleared after a wrong code");
    assert.ok(codeBoxes(env).every((b) => !b.disabled));
    assert.equal(env.document.activeElement, codeBoxes(env)[0], "back to the first box");
    typeCode(env, "222222");
    await env.settle(30);
    assert.equal(head(env), "Sign-in failed");
    assert.match(lead(env), /This verification has expired\. Please sign in again\./);
    assert.deepEqual(buttons(env), ["Sign in again"]);
    assert.equal("cloudAuthFlow" in env.storage, false);
    env.close();
  });

  test("code boxes: backspace goes back, pasting all six digits fills every box and sends once, autofill into the first box works", async () => {
    let n = 0;
    const env = bootAuth({
      query: "", pending: null, exchange: () => [500, {}],
      storage: { cloudAuthFlow: { api: API, back: "welcome.html", provider: "apple", flow: FLOW, flowExpiresAt: SOON(), status: "code_sent", email: "me@example.com", resendAvailableAt: 0 } },
      flows: { verify: () => { n++; return [400, { error: "code_wrong", attemptsLeft: 3 }]; } }
    });
    await env.settle(40);
    typeCode(env, "98");
    const third = codeBoxes(env)[2];
    assert.equal(env.document.activeElement, third);
    third.dispatchEvent(new env.window.KeyboardEvent("keydown", { key: "Backspace", bubbles: true, cancelable: true }));
    assert.equal(env.document.activeElement, codeBoxes(env)[1], "backspace on an empty box goes back");
    assert.equal(codeBoxes(env)[1].value, "", "and clears that box");
    pasteCode(env, codeBoxes(env)[1], " 123-456 ");
    assert.deepEqual(codeBoxes(env).map((b) => b.value), ["1", "2", "3", "4", "5", "6"]);
    assert.ok(codeBoxes(env).every((b) => b.disabled), "locked while sending");
    codeBoxes(env)[5].dispatchEvent(new env.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await env.settle(30);
    assert.equal(n, 1, "sent once");
    assert.deepEqual(env.calls.at(-1).body, { flow: FLOW, code: "123456" });
    // 自動填入（one-time-code）把整組放進第一格
    const first = codeBoxes(env)[0];
    first.value = "654321";
    first.dispatchEvent(new env.window.Event("input", { bubbles: true }));
    await env.settle(30);
    assert.equal(n, 2);
    assert.deepEqual(env.calls.at(-1).body, { flow: FLOW, code: "654321" });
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
  test("'Add to this account' (LINE from the welcome page) confirms, signs in and goes back to the welcome page, not the account window", async () => {
    let hookCall;
    const env = bootAuth({ pending: { provider: "line" }, exchange: LINK, flows: { confirm: (b) => (b.accept ? [200, { status: "signed_in", token: TOKEN, account: { email: "me@example.com" } }] : [500, {}]) } });
    env.window.BBAccountHooks = { afterSignIn: (ctx) => { hookCall = plain(ctx); } };
    await env.settle(40);
    assert.equal(head(env), "This email already has a BiBoost account");
    assert.equal(lead(env), "Add this LINE sign-in method to the account for me@example.com?");
    assert.deepEqual(buttons(env), ["Add to this account", "Use a different email", "Use another sign-in method"]);
    click(env, "Add to this account");
    await env.settle(40);
    assert.deepEqual(env.calls.at(-1).body, { flow: FLOW, accept: true });
    assert.equal(env.storage.cloudAccount.token, TOKEN);
    assert.deepEqual(hookCall, { back: "welcome.html", email: "me@example.com", isNewAccount: false }, "a normal sign-in that returns to where it started");
    assert.equal(env.storage.cloudAfter, undefined, "nothing handed to the account window");
    assert.equal("cloudAuthFlow" in env.storage, false);
    env.close();
  });
  test("Apple with a hidden address: email → code → the email already has an account → add → back to the welcome page", async () => {
    let hookCall;
    const env = bootAuth({
      exchange: () => emailRequired(),
      flows: {
        email: (b) => [200, { status: "code_sent", flow: FLOW, flowExpiresAt: SOON(), email: b.email, codeExpiresAt: Date.now() + 600e3, resendAvailableAt: Date.now() + 60e3 }],
        verify: () => [200, { status: "link_confirmation_required", flow: FLOW, flowExpiresAt: SOON(), provider: "apple", email: "me@example.com" }],
        confirm: () => [200, { status: "signed_in", token: TOKEN, account: { email: "me@example.com" } }]
      }
    });
    env.window.BBAccountHooks = { afterSignIn: (ctx) => { hookCall = plain(ctx); } };
    await env.settle(40);
    click(env, "Create account");
    await env.settle(20);
    $(env, "#authPanel input").value = "me@example.com";
    click(env, "Send code");
    await env.settle(40);
    typeCode(env, "123456");
    await env.settle(40);
    assert.equal(head(env), "This email already has a BiBoost account");
    click(env, "Add to this account");
    await env.settle(40);
    assert.deepEqual(hookCall, { back: "welcome.html", email: "me@example.com", isNewAccount: false });
    assert.equal(env.storage.cloudAfter, undefined);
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
  test("isIdentityAdded: a normal sign-in that goes back to the page it started from (welcome page, popup's sign-in window)", async () => {
    for (const back of ["welcome.html", "welcome.html?login=1"]) {
      let hookCall;
      const env = bootAuth({
        pending: { provider: "google", back },
        exchange: () => [200, { status: "signed_in", token: TOKEN, account: { email: "me@example.com" }, isIdentityAdded: true }]
      });
      env.window.BBAccountHooks = { afterSignIn: (ctx) => { hookCall = plain(ctx); } };
      await env.settle(40);
      assert.equal(env.storage.cloudAccount.token, TOKEN);
      assert.deepEqual(hookCall, { back, email: "me@example.com", isNewAccount: false }, back);
      assert.equal(env.storage.cloudAfter, undefined, back);
      env.close();
    }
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
        typeCode(env, "123456");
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
