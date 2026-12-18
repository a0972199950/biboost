// src/cloud.js（雲端備份）＋ cloud-ui.js（視窗）。後台用記憶體裡的假伺服器，行為照後台的 /me/settings（rev 樂觀鎖、整份取代）
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { createEnv, plain, closeAll, testKey } from "./helpers/load.mjs";
import { signJws } from "../scripts/lib/jws.mjs";

after(closeAll);
const API = "https://api.biboost.app";
const TOKEN = "a".repeat(64);
const ACCOUNT = { cloudAccount: { api: API, token: TOKEN, email: "me@example.com" } };

// 假後台：docs = { ns: { data, rev, updatedAt, updatedBy } }
// exchangeReply(body, auth) / flowReply(step, body, headers) / authReply(path) → [status, obj]：換掉預設的回應
function fakeServer(docs = {}) {
  const srv = { docs, calls: [], exchange: null, down: false, conflictOnce: null, exchangeReply: null, flowReply: null, authReply: null, providers: null };
  srv.handle = (url, init = {}) => {
    const u = new URL(url);
    const method = (init.method || "GET").toUpperCase();
    const body = init.body ? JSON.parse(init.body) : undefined;
    srv.calls.push({ method, path: u.pathname, body, auth: init.headers && init.headers.Authorization, headers: init.headers || {} });
    if (srv.down) throw new TypeError("Failed to fetch");
    const reply = (status, obj) => ({ ok: status < 300, status, json: () => Promise.resolve(obj) });
    if (u.pathname === "/auth/providers") return srv.providers ? reply(...srv.providers) : reply(404, { error: "not_found" });
    if (u.pathname === "/auth/oauth/exchange") {
      srv.exchange = body;
      if (srv.exchangeReply) return reply(...srv.exchangeReply(body, init.headers && init.headers.Authorization));
      return reply(200, { status: "signed_in", token: TOKEN, account: { id: "acct-1", email: "me@example.com" } });
    }
    const flow = u.pathname.match(/^\/auth\/flows\/(\w+)$/);
    if (flow && srv.flowReply) return reply(...srv.flowReply(flow[1], body, init.headers || {}));
    if (u.pathname === "/auth/logout") return reply(200, { ok: true });
    if (srv.authReply) { const r = srv.authReply(u.pathname); if (r) return reply(...r); }
    if (init.headers?.Authorization !== "Bearer " + TOKEN) return reply(401, { error: "bad_token" });
    if (method === "GET" && u.pathname === "/me/settings") return reply(200, JSON.parse(JSON.stringify(srv.docs)));
    const m = u.pathname.match(/^\/me\/settings\/(\w+)$/);
    if (method === "PUT" && m) {
      const ns = m[1], cur = srv.docs[ns] || { data: {}, rev: 0 };
      if (srv.conflictOnce === ns) {
        srv.conflictOnce = null;
        srv.docs[ns] = { data: { ...cur.data, fromOther: 1 }, rev: cur.rev + 1, updatedAt: 2, updatedBy: "android" };
        return reply(409, { error: "conflict", current: srv.docs[ns] });
      }
      if (body.baseRev !== cur.rev) return reply(409, { error: "conflict", current: cur });
      srv.docs[ns] = { data: body.data, rev: cur.rev + 1, updatedAt: Date.now(), updatedBy: body.client };
      return reply(200, srv.docs[ns]);
    }
    return reply(404, { error: "not_found" });
  };
  return srv;
}
function boot({ storage = {}, docs, html } = {}) {
  const env = createEnv({ storage, html });
  const srv = fakeServer(docs);
  env.fetchHandler = srv.handle;
  env.load("cloud.js");
  return { env, C: env.internals("cloud"), srv };
}

describe("login (PKCE)", () => {
  test("loginUrl carries state, our auth.html and the S256 challenge of the stored verifier", async () => {
    const { env, C } = boot();
    const url = new URL(await C.loginUrl());
    assert.equal(url.origin + url.pathname, API + "/auth/oauth/google/start");
    assert.equal(url.searchParams.get("return"), "chrome-extension://bcs-test/auth.html");
    assert.equal(url.searchParams.get("code_challenge_method"), "S256");
    const p = env.storage.cloudAuthPending;
    assert.equal(url.searchParams.get("state"), p.state);
    assert.equal(url.searchParams.get("code_challenge"), await C.challengeOf(p.verifier));
    assert.ok(p.verifier.length >= 43);
    env.close();
  });
  test("Apple / LINE go to their own start; re-login adds purpose=reauth, adding a sign-in method does not", async () => {
    const { env, C } = boot();
    assert.equal(new URL(await C.loginUrl({ provider: "apple" })).pathname, "/auth/oauth/apple/start");
    assert.equal(env.storage.cloudAuthPending.provider, "apple");
    assert.equal(new URL(await C.loginUrl({ provider: "line" })).pathname, "/auth/oauth/line/start");
    assert.equal(new URL(await C.loginUrl({ provider: "evil" })).pathname, "/auth/oauth/google/start", "unknown provider falls back to Google");
    const re = new URL(await C.loginUrl({ provider: "line", purpose: "reauth", back: "account.html" }));
    assert.equal(re.searchParams.get("purpose"), "reauth");
    assert.equal(env.storage.cloudAuthPending.purpose, "reauth");
    const link = new URL(await C.loginUrl({ provider: "line", purpose: "link" }));
    assert.equal(link.searchParams.get("purpose"), null);
    assert.equal(env.storage.cloudAuthPending.purpose, "link");
    env.close();
  });
  test("finishLogin exchanges with the verifier (apiVersion 2, client, locale) and stores the account; the pending login is used up", async () => {
    const { env, C, srv } = boot({ storage: { cloudSignedOut: { reason: "expired", at: 1 } } });
    await C.loginUrl();
    const { state, verifier } = env.storage.cloudAuthPending;
    const r = await C.finishLogin({ code: "c1", state });
    assert.equal(r.status, "signed_in");
    assert.equal(r.email, "me@example.com");
    assert.equal(srv.exchange.code, "c1");
    assert.equal(srv.exchange.state, state);
    assert.equal(srv.exchange.code_verifier, verifier);
    assert.equal(srv.exchange.apiVersion, 2);
    assert.equal(typeof srv.exchange.client.platform, "string");
    assert.match(srv.exchange.client.deviceLabel, /^\w+/);
    assert.equal(srv.exchange.locale, "en");
    assert.equal("reauth" in srv.exchange || "link" in srv.exchange, false);
    assert.equal(srv.calls.find((c) => c.path === "/auth/oauth/exchange").auth, undefined, "a plain sign-in sends no token");
    assert.deepEqual(env.storage.cloudAccount, { api: API, token: TOKEN, email: "me@example.com", id: "acct-1" }, "the account id is kept (the picked node list is bound to it)");
    assert.equal("cloudAuthPending" in env.storage, false);
    assert.equal("cloudSignedOut" in env.storage, false, "the old sign-out reason is gone");
    await assert.rejects(C.finishLogin({ code: "c1", state }), { code: "bad_state" });
    env.close();
  });
  test("login from the welcome page remembers where to go back to; finishLogin hands it to auth.html", async () => {
    const { env, C } = boot();
    await C.loginUrl({ back: "welcome.html" });
    const { state } = env.storage.cloudAuthPending;
    assert.equal(env.storage.cloudAuthPending.back, "welcome.html");
    const r = await C.finishLogin({ code: "c1", state });
    assert.equal(r.back, "welcome.html");
    env.close();
  });
  test("a sign-in that needs an email step hands the flow to auth.html without storing an account", async () => {
    const { env, C, srv } = boot();
    const step = { status: "email_required", flow: "f".repeat(64), flowExpiresAt: Date.now() + 1800e3, provider: "apple", suggestedEmail: "x@privaterelay.appleid.com" };
    srv.exchangeReply = () => [200, step];
    await C.loginUrl({ provider: "apple", back: "welcome.html" });
    const r = await C.finishLogin({ code: "c1", state: env.storage.cloudAuthPending.state });
    assert.equal(r.status, "email_required");
    assert.equal(r.provider, "apple");
    assert.equal(r.api, API);
    assert.deepEqual(plain(r.flow), step);
    assert.equal("cloudAccount" in env.storage, false);
    env.close();
  });
  test("re-login and adding a sign-in method send the current token with reauth / link", async () => {
    const { env, C, srv } = boot({ storage: ACCOUNT });
    srv.exchangeReply = (body) => [200, body.reauth ? { status: "reauthenticated", expiresAt: 123 } : { status: "linked", merged: false, account: { email: "me@example.com", identities: ["google", "line"] } }];
    await C.loginUrl({ provider: "google", purpose: "reauth", back: "account.html" });
    const re = await C.finishLogin({ code: "c1", state: env.storage.cloudAuthPending.state });
    assert.equal(re.status, "reauthenticated");
    assert.equal(re.expiresAt, 123);
    assert.equal(srv.exchange.reauth, true);
    assert.equal(srv.calls.at(-1).auth, "Bearer " + TOKEN);
    await C.loginUrl({ provider: "line", purpose: "link", back: "account.html" });
    const li = await C.finishLogin({ code: "c2", state: env.storage.cloudAuthPending.state });
    assert.equal(li.status, "linked");
    assert.equal(li.provider, "line");
    assert.deepEqual(plain(li.account.identities), ["google", "line"]);
    assert.equal(srv.exchange.link, true);
    assert.equal(srv.calls.at(-1).auth, "Bearer " + TOKEN);
    assert.equal(env.storage.cloudAccount.token, TOKEN, "the account is untouched");
    env.close();
  });
  test("a sign-in method already used by another account is never merged (409 merge_not_supported, or the old 200 merge question)", async () => {
    for (const reply of [[409, { error: "merge_not_supported" }], [200, { status: "merge_confirmation_required", flow: "f".repeat(64), flowExpiresAt: 1, provider: "line", otherAccountEmail: "o@x.com" }]]) {
      const { env, C, srv } = boot({ storage: ACCOUNT });
      srv.exchangeReply = () => reply;
      await C.loginUrl({ provider: "line", purpose: "link", back: "account.html" });
      await assert.rejects(C.finishLogin({ code: "c1", state: env.storage.cloudAuthPending.state }), (e) => e.code === "merge_not_supported" && e.provider === "line" && e.back === "account.html");
      assert.equal(srv.calls.some((c) => c.path.startsWith("/auth/flows/")), false, "no confirm");
      env.close();
    }
  });
  test("re-login with a method this account doesn't have: reauth_identity_mismatch, still signed in", async () => {
    const { env, C, srv } = boot({ storage: ACCOUNT });
    srv.exchangeReply = () => [403, { error: "reauth_identity_mismatch" }];
    await C.loginUrl({ provider: "apple", purpose: "reauth" });
    await assert.rejects(C.finishLogin({ code: "c1", state: env.storage.cloudAuthPending.state }), { code: "reauth_identity_mismatch" });
    assert.ok(env.storage.cloudAccount);
    env.close();
  });
  test("which sign-in buttons to show comes from /auth/providers; only an unreadable response falls back to Google", async () => {
    const { env, C, srv } = boot();
    assert.deepEqual(plain(await C.providers()), { google: true, apple: false, line: false }, "404 before the server allows it");
    srv.providers = [200, { google: true, apple: true, line: true }];
    assert.deepEqual(plain(await C.providers()), { google: true, apple: true, line: true });
    srv.providers = [200, { google: false, apple: false, line: true }];
    assert.deepEqual(plain(await C.providers()), { google: false, apple: false, line: true });
    srv.providers = [200, { google: false, apple: false, line: false }];
    assert.deepEqual(plain(await C.providers()), { google: false, apple: false, line: false });
    srv.down = true;
    assert.deepEqual(plain(await C.providers()), { google: true, apple: false, line: false });
    env.close();
  });
  test("openLogin opens the login card page in a small window", async () => {
    const { env, C } = boot();
    const wins = [];
    env.chrome.windows = { create: (o, cb) => { wins.push(o); cb && cb({ id: 1 }); } };
    await C.openLogin();
    assert.equal(wins[0].url, "chrome-extension://bcs-test/welcome.html?login=1");
    assert.equal(wins[0].type, "popup");
    env.close();
  });
  test("login from the popup opens a small window (not a tab) when the browser has windows", async () => {
    const { env, C } = boot();
    const wins = [];
    env.chrome.windows = { create: (o, cb) => { wins.push(o); cb && cb({ id: 1 }); } };
    await C.startLogin();
    assert.equal(wins.length, 1);
    assert.equal(wins[0].type, "popup");
    assert.match(wins[0].url, /\/auth\/oauth\/google\/start\?/);
    assert.equal(env.createdTabs.length, 0);
    assert.equal(env.storage.cloudAuthPending.back, undefined);
    env.close();
  });
  test("a wrong state or an error from the server never exchanges", async () => {
    const { env, C, srv } = boot();
    await C.loginUrl();
    await assert.rejects(C.finishLogin({ code: "c1", state: "forged" }), { code: "bad_state" });
    await assert.rejects(C.finishLogin({ error: "access_denied", state: "x" }), { code: "access_denied" });
    assert.equal(srv.exchange, null);
    assert.equal("cloudAccount" in env.storage, false);
    env.close();
  });
  test("logout calls the server, forgets the token and the login steps, turns auto sync off; no sign-out notice", async () => {
    const { env, C, srv } = boot({ storage: { ...ACCOUNT, cloudAuthFlow: { flow: "x" }, cloudAfter: { kind: "delete" }, cloudSync: { auto: true, rev: { extension: 3 }, snap: {}, dirty: ["x"], lastUp: 5 } } });
    const seen = [];
    C.onSignedOut((r) => { seen.push(r); });
    await C.logout();
    assert.ok(srv.calls.some((c) => c.path === "/auth/logout"));
    assert.equal("cloudAccount" in env.storage, false);
    assert.equal("cloudAuthFlow" in env.storage, false);
    assert.equal("cloudAfter" in env.storage, false);
    assert.equal(env.storage.cloudSync.auto, false);
    assert.equal(env.storage.cloudSync.lastUp, 5);
    assert.equal("cloudSignedOut" in env.storage, false);
    assert.deepEqual(seen, ["logout"]);
    env.close();
  });

  test("clears the local session while the server logout is still pending", async () => {
    const { env, C } = boot({ storage: ACCOUNT });
    let serverReply;
    env.fetchHandler = () => new Promise(resolve => { serverReply = resolve; });
    const logout = C.logout(TOKEN);
    await env.settle();
    assert.equal(typeof serverReply, "function");
    assert.equal(await C.account(), null);
    serverReply({ ok: true, json: async () => ({ ok: true }) });
    await logout;
    env.close();
  });
});

// 401：只有伺服器確定撤銷的四種代碼清掉登入（記 cloudSignedOut），其他當成這次連不上
describe("401 handling", () => {
  const SETTINGS = { cloudSync: { auto: true, rev: { extension: 2 }, snap: { a: "1" }, dirty: [], lastUp: 7 } };
  test("an expected token pins the request to the account the user acted on", async () => {
    const { env, C, srv } = boot({ storage: ACCOUNT });
    await C.authed("GET", "/me/settings", undefined, TOKEN);
    env.chrome.storage.local.set({ cloudAccount: { ...ACCOUNT.cloudAccount, token: "new-token" } });
    await assert.rejects(C.authed("POST", "/auth/logout", {}, TOKEN), { code: "not_logged_in" });
    assert.equal(srv.calls.length, 1);
    srv.authReply = () => [200, {}];
    await C.authed("GET", "/me/settings");
    assert.equal(srv.calls.at(-1).auth, "Bearer new-token");
    env.close();
  });
  for (const [code, reason] of [["account_deleted", "deleted"], ["session_displaced", "displaced"], ["session_expired", "expired"], ["session_revoked", "revoked"]]) {
    test(`${code}: signs out here, remembers why (${reason}), tells the listeners`, async () => {
      const { env, C, srv } = boot({ storage: { ...ACCOUNT, ...SETTINGS, cloudAuthFlow: { flow: "x" }, cloudAfter: { kind: "delete" }, customHosts: ["a.bilivideo.com"] } });
      srv.authReply = (p) => p === "/me/settings" ? [401, { error: code }] : null;
      const seen = [];
      C.onSignedOut((r) => { seen.push(r); return { maxSessions: 2 }; });
      await assert.rejects(C.backup(), (e) => e.code === "unauthorized" && e.signedOut === reason);
      assert.equal("cloudAccount" in env.storage, false);
      assert.equal("cloudAuthFlow" in env.storage, false);
      assert.equal("cloudAfter" in env.storage, false);
      assert.equal(env.storage.cloudSync.auto, false);
      assert.equal(env.storage.cloudSignedOut.reason, reason);
      assert.equal(typeof env.storage.cloudSignedOut.at, "number");
      assert.equal(env.storage.cloudSignedOut.maxSessions, 2, "listeners can add details");
      assert.deepEqual(seen, [reason]);
      assert.deepEqual(env.storage.customHosts, ["a.bilivideo.com"], "settings are kept");
      env.close();
    });
  }
  for (const code of ["bad_token", "no_token", "something_new"]) {
    test(`${code}: stays signed in (counts as 'couldn't update this time')`, async () => {
      const { env, C, srv } = boot({ storage: { ...ACCOUNT, ...SETTINGS } });
      srv.authReply = (p) => p === "/me/settings" ? [401, { error: code }] : null;
      await assert.rejects(C.backup(), (e) => e.code === code && e.status === 401 && !e.signedOut);
      assert.ok(env.storage.cloudAccount);
      assert.equal(env.storage.cloudSync.auto, true);
      assert.equal("cloudSignedOut" in env.storage, false);
      env.close();
    });
    test(`${code}: remembers that the server rejected this login, and only once`, async () => {
      const { env, C, srv } = boot({ storage: { ...ACCOUNT, ...SETTINGS } });
      srv.authReply = (p) => p === "/me/settings" ? [401, { error: code }] : null;
      assert.equal(await C.sessionRejected(), false);
      await assert.rejects(C.backup());
      const mark = env.storage.cloudSessionRejected;
      assert.equal(mark.api, API);
      assert.equal(mark.code, code);
      assert.match(mark.session, /^[0-9a-f]{64}$/);
      assert.notEqual(mark.session, TOKEN, "only the hash is stored");
      assert.equal(await C.sessionRejected(), true);
      let writes = 0;
      env.window.chrome.storage.onChanged.addListener((ch) => { if (ch.cloudSessionRejected) writes++; });
      await assert.rejects(C.backup());
      await env.settle(10);
      assert.equal(writes, 0, "an existing mark is not rewritten");
      env.close();
    });
  }
  test("a 401 for a token that isn't the current login is not a rejected login", async () => {
    const { env, C } = boot({ storage: ACCOUNT });
    await assert.rejects(C.requestWithToken("GET", "/ext/state", undefined, "x.y.z"), { code: "bad_token" });
    assert.equal("cloudSessionRejected" in env.storage, false);
    assert.equal(await C.sessionRejected(), false);
    env.close();
  });
  test("5xx and network errors don't count as a rejected login", async () => {
    const { env, C, srv } = boot({ storage: ACCOUNT });
    srv.authReply = (p) => p === "/me" ? [503, { error: "unavailable" }] : null;
    await assert.rejects(C.authed("GET", "/me"), { code: "unavailable" });
    srv.down = true;
    await assert.rejects(C.authed("GET", "/me"), { code: "network" });
    assert.equal("cloudSessionRejected" in env.storage, false);
    env.close();
  });
  test("a new login no longer counts as rejected; logging out clears the mark", async () => {
    const { env, C, srv } = boot({ storage: ACCOUNT });
    srv.authReply = (p) => p === "/me" ? [401, { error: "bad_token" }] : null;
    await assert.rejects(C.authed("GET", "/me"));
    assert.equal(await C.sessionRejected(), true);
    env.storage.cloudAccount = { api: API, token: "c".repeat(64), email: "me@example.com" };
    assert.equal(await C.sessionRejected(), false);
    await C.logout();
    assert.equal("cloudSessionRejected" in env.storage, false);
    env.close();
  });
  test("relogin clears the local login without waiting for the server, then opens the sign-in window", async () => {
    const { env, C, srv } = boot({ storage: { ...ACCOUNT, cloudSessionRejected: { api: API, session: "x", code: "bad_token", at: 1 } } });
    let release, logoutCalls = 0;
    const handle = srv.handle;
    env.fetchHandler = (url, init) => new URL(url).pathname === "/auth/logout" ? (logoutCalls++, new Promise((r) => { release = () => r(handle(url, init)); })) : handle(url, init);
    const opened = [];
    env.window.chrome.windows = { create: (o, cb) => { opened.push(o.url); cb && cb({ id: 1 }); } };
    assert.match(await C.relogin(), /welcome\.html\?login=1$/);
    assert.equal("cloudAccount" in env.storage, false);
    assert.equal("cloudSessionRejected" in env.storage, false);
    await env.settle(10);
    assert.equal(logoutCalls, 1, "the server is still told to revoke the session");
    assert.ok(opened.some((u) => /welcome\.html\?login=1/.test(u)), JSON.stringify(opened));
    release();
    env.close();
  });
  test("a late answer for an old token doesn't sign out the new login", async () => {
    const { env, C, srv } = boot({ storage: ACCOUNT });
    srv.authReply = (p) => {
      if (p !== "/me/settings") return null;
      env.storage.cloudAccount = { api: API, token: "c".repeat(64), email: "new@example.com" };
      return [401, { error: "session_revoked" }];
    };
    await assert.rejects(C.backup(), { code: "session_revoked" });
    assert.equal(env.storage.cloudAccount.email, "new@example.com");
    assert.equal("cloudSignedOut" in env.storage, false);
    env.close();
  });
  test("5xx and network errors never sign out", async () => {
    const { env, C, srv } = boot({ storage: ACCOUNT });
    srv.authReply = (p) => p === "/me/settings" ? [503, { error: "unavailable" }] : null;
    await assert.rejects(C.backup(), { code: "unavailable" });
    srv.down = true;
    await assert.rejects(C.backup(), { code: "network" });
    assert.ok(env.storage.cloudAccount);
    env.close();
  });
});

// email 驗證（auth.html 呼叫）：/auth/flows/*
describe("email verification steps", () => {
  const FLOW = "f".repeat(64);
  test("send / verify / confirm post to the flow endpoints; signed_in stores the account", async () => {
    const { env, C, srv } = boot();
    srv.flowReply = (step, body) => step === "email" ? [200, { status: "code_sent", flow: FLOW, flowExpiresAt: 1, email: body.email, codeExpiresAt: 2, resendAvailableAt: 3 }]
      : step === "verify" ? [200, { status: "signed_in", token: TOKEN, account: { email: "me@example.com" } }] : [200, { status: "email_required", flow: FLOW, flowExpiresAt: 1, provider: "line", suggestedEmail: null }];
    const sent = await C.flowEmail(FLOW, "me@example.com", API);
    assert.equal(sent.status, "code_sent");
    assert.deepEqual(srv.calls.at(-1).body, { flow: FLOW, email: "me@example.com", locale: "en" });
    assert.equal(srv.calls.at(-1).headers["X-BB-Dev-Code-Secret"], undefined, "store builds never send the test code secret");
    const no = await C.flowConfirm(FLOW, false, API);
    assert.equal(no.status, "email_required");
    assert.deepEqual(srv.calls.at(-1).body, { flow: FLOW, accept: false });
    const done = await C.flowVerify(FLOW, "123456", API);
    assert.deepEqual(plain(done), { status: "signed_in", email: "me@example.com", isNewAccount: false });
    assert.deepEqual(srv.calls.at(-1).body, { flow: FLOW, code: "123456" });
    assert.deepEqual(env.storage.cloudAccount, { api: API, token: TOKEN, email: "me@example.com" });
    env.close();
  });
  test("signing in over another account logs the old session out, resets auto sync and notifies the private modules", async () => {
    const OLD = "o".repeat(64);
    const { env, C, srv } = boot({ storage: {
      cloudAccount: { api: API, token: OLD, email: "old@example.com" },
      cloudSync: { auto: true, rev: { extension: 3 }, snap: { x: "1" }, dirty: ["x"], lastUp: 5, lastDown: 6 }
    } });
    const reasons = [];
    C.onSignedOut((r) => { reasons.push(r); });
    srv.flowReply = () => [200, { status: "signed_in", token: TOKEN, account: { email: "me@example.com" } }];
    await C.flowVerify(FLOW, "123456", API);
    await env.settle();
    assert.deepEqual(srv.calls.filter((c) => c.path === "/auth/logout").map((c) => c.auth), ["Bearer " + OLD]);
    assert.deepEqual(env.storage.cloudSync, { auto: false, rev: {}, snap: {}, dirty: [], lastUp: 5, lastDown: 6 });
    assert.deepEqual(reasons, ["logout"]);
    assert.equal(env.storage.cloudAccount.token, TOKEN);
    env.close();
  });
  test("signing in again to the same account only logs the old session out and keeps sync settings", async () => {
    const OLD = "o".repeat(64);
    const sync = { auto: true, rev: { extension: 3 }, snap: { x: "1" }, dirty: [], lastUp: 5, lastDown: 6 };
    const { env, C, srv } = boot({ storage: { cloudAccount: { api: API, token: OLD, email: "Me@Example.com" }, cloudSync: sync } });
    const reasons = [];
    C.onSignedOut((r) => { reasons.push(r); });
    srv.flowReply = () => [200, { status: "signed_in", token: TOKEN, account: { email: "me@example.com" } }];
    await C.flowVerify(FLOW, "123456", API);
    await env.settle();
    assert.equal(srv.calls.filter((c) => c.path === "/auth/logout").length, 1);
    assert.deepEqual(plain(env.storage.cloudSync), sync);
    assert.deepEqual(reasons, []);
    env.close();
  });
  test("errors come back with the server's code and details", async () => {
    const { env, C, srv } = boot();
    srv.flowReply = () => [400, { error: "code_wrong", attemptsLeft: 3 }];
    await assert.rejects(C.flowVerify(FLOW, "000000", API), (e) => e.code === "code_wrong" && e.body.attemptsLeft === 3);
    env.close();
  });
  test("the development build sends the test code secret only when one is set", async () => {
    const env = createEnv({ devBuild: true, storage: { devCodeSecret: "s".repeat(40) } });
    const srv = fakeServer();
    env.fetchHandler = srv.handle;
    env.load("cloud.js");
    const C = env.internals("cloud");
    srv.flowReply = () => [200, { status: "code_sent", flow: FLOW, flowExpiresAt: 1, email: "a@b.c", codeExpiresAt: 2, resendAvailableAt: 3, devCode: "123456" }];
    const r = await C.flowEmail(FLOW, "a@b.c");
    assert.equal(r.devCode, "123456");
    assert.equal(srv.calls.at(-1).headers["X-BB-Dev-Code-Secret"], "s".repeat(40));
    env.chrome.storage.local.remove("devCodeSecret");
    await C.flowEmail(FLOW, "a@b.c");
    assert.equal(srv.calls.at(-1).headers["X-BB-Dev-Code-Secret"], undefined);
    env.close();
  });
});

describe("manual backup / restore", () => {
  const LOCAL = { cdnMode: "list", cdnCountry: "JP", cdnHost: "a.bilivideo.com", customHosts: ["c.bilivideo.com"], uiLang: "ja", uiTheme: "dark", stVideoMb: 4, reportHistory: [{ n: 1, url: "u", t: 1, type: "bug" }], detectedIp: "1.2.3.4", installedAt: 9 };
  test("backup writes shared + extension, keeps fields it doesn't know, leaves device-only data out", async () => {
    const { env, C, srv } = boot({ storage: { ...ACCOUNT, ...LOCAL }, docs: { extension: { data: { futureField: 1, cdnHost: "old" }, rev: 4, updatedAt: 1, updatedBy: "extension" } } });
    await C.backup();
    assert.deepEqual(srv.docs.shared.data, { customHosts: ["c.bilivideo.com"] });
    const ext = srv.docs.extension.data;
    assert.equal(ext.futureField, 1, "unknown field kept");
    assert.equal(ext.cdnHost, "a.bilivideo.com");
    assert.equal(ext.cdnCountry, "JP");
    assert.equal(ext.uiLang, "ja");
    assert.equal(ext.reportHistory.length, 1);
    assert.equal("detectedIp" in ext, false);
    assert.equal("installedAt" in ext, false);
    assert.equal(srv.docs.extension.updatedBy, "extension");
    assert.deepEqual(env.storage.cloudSync.rev, { shared: 1, extension: 5 });
    assert.ok(env.storage.cloudSync.lastUp > 0);
    env.close();
  });
  test("a conflict while backing up retries on top of the newer copy", async () => {
    const { env, C, srv } = boot({ storage: { ...ACCOUNT, ...LOCAL } });
    srv.conflictOnce = "extension";
    await C.backup();
    assert.equal(srv.docs.extension.data.fromOther, 1);
    assert.equal(srv.docs.extension.data.cdnHost, "a.bilivideo.com");
    env.close();
  });
  test("backup removes from the cloud what this computer has at its default (stale values from an older backup don't come back)", async () => {
    const docs = { extension: { data: { uiTheme: "light", showDebug: true, cdnHost: "old", futureField: 1 }, rev: 4, updatedAt: 1, updatedBy: "extension" } };
    const { env, C, srv } = boot({ storage: { ...ACCOUNT, cdnHost: "a.bilivideo.com" }, docs });
    await C.backup();
    const d = srv.docs.extension.data;
    assert.equal(d.cdnHost, "a.bilivideo.com");
    assert.equal("uiTheme" in d, false);
    assert.equal("showDebug" in d, false);
    assert.equal(d.futureField, 1, "fields this extension doesn't know are kept");
    env.close();
  });
  test("restore overwrites the backed-up fields, marks the user as not new, leaves other fields alone", async () => {
    const docs = {
      shared: { data: { customHosts: ["z.bilivideo.com"] }, rev: 2, updatedAt: 1, updatedBy: "extension" },
      extension: { data: { cdnMode: "custom", cdnCountry: "TW", cdnHost: "z.bilivideo.com", uiTheme: "light", stVideoMb: 9, unknown: 1, reportHistory: "bad" }, rev: 7, updatedAt: 1, updatedBy: "extension" }
    };
    const { env, C } = boot({ storage: { ...ACCOUNT, ...LOCAL, installTestPending: true, cdnListPending: "install" }, docs });
    await C.restore();
    const s = env.storage;
    assert.deepEqual(s.customHosts, ["z.bilivideo.com"]);
    assert.equal(s.cdnMode, "custom");
    assert.equal(s.cdnCountry, "TW");
    assert.equal(s.cdnHost, "z.bilivideo.com");
    assert.equal(s.uiTheme, "light");
    assert.equal(s.stVideoMb, 9);
    assert.equal("uiLang" in s, false, "not in the backup → the backed-up machine had the default, so back to the default");
    assert.equal(s.uiMsgs, null);
    assert.equal(s.reportHistory.length, 1, "malformed field ignored");
    assert.equal("unknown" in s, false);
    assert.equal(s.countryAutoDone, true);
    assert.equal(s.installTestPending, false, "install optimization cancelled");
    assert.equal("cdnListPending" in s, false);
    assert.equal(typeof s.cloudAppliedAt, "number", "an open popup reloads to show the restored settings");
    assert.deepEqual(s.cloudSync.rev, { shared: 2, extension: 7 });
    env.close();
  });
  test("restore with nothing in the cloud fails without touching anything", async () => {
    const { env, C } = boot({ storage: { ...ACCOUNT, ...LOCAL, installTestPending: true } });
    await assert.rejects(C.restore(), { code: "no_backup" });
    assert.equal(env.storage.installTestPending, true);
    env.close();
  });
  test("not logged in / offline errors", async () => {
    const { env, C, srv } = boot();
    await assert.rejects(C.backup(), { code: "not_logged_in" });
    env.chrome.storage.local.set(ACCOUNT);
    srv.down = true;
    await assert.rejects(C.backup(), { code: "network" });
    env.close();
  });
  test("lastBackup picks the newest namespace", () => {
    const { env, C } = boot();
    assert.equal(C.lastBackup({}), null);
    assert.deepEqual(plain(C.lastBackup({ shared: { data: { customHosts: [] }, rev: 1, updatedAt: 5, updatedBy: "android" }, extension: { data: { a: 1 }, rev: 2, updatedAt: 9, updatedBy: "extension" } })), { at: 9, by: "extension" });
    assert.equal(C.lastBackup({ extension: { data: {}, rev: 3, updatedAt: 9, updatedBy: "extension" } }), null, "emptied backup counts as none");
    env.close();
  });
});

describe("auto sync", () => {
  const settle = (env) => env.settle(30);
  test("turning it on uploads everything local once (one-way: the cloud never overwrites this computer)", async () => {
    const docs = { extension: { data: { stVideoMb: 9, cdnHost: "cloud.bilivideo.com", fromApp: 1 }, rev: 3, updatedAt: 1, updatedBy: "extension" } };
    const { env, C, srv } = boot({ storage: { ...ACCOUNT, stVideoMb: 4, autoFallback: false, cdnHost: "mine.bilivideo.com" }, docs });
    await C.setAuto(true);
    assert.equal(env.storage.cloudSync.auto, true);
    assert.equal(env.storage.stVideoMb, 4, "local stays as it is");
    assert.equal(env.storage.cdnHost, "mine.bilivideo.com");
    assert.equal(srv.docs.extension.data.stVideoMb, 4, "local wins in the cloud");
    assert.equal(srv.docs.extension.data.cdnHost, "mine.bilivideo.com", "current node is backed up too");
    assert.equal(srv.docs.extension.data.autoFallback, false);
    assert.equal(srv.docs.extension.data.fromApp, 1, "fields this extension doesn't know are kept");
    assert.deepEqual(Object.keys(env.alarms || {}), [], "no periodic pull");
    env.close();
  });
  test("turning it on stays off when the first upload fails", async () => {
    const { env, C, srv } = boot({ storage: { ...ACCOUNT, stVideoMb: 4 } });
    srv.down = true;
    await assert.rejects(C.setAuto(true));
    assert.equal(env.storage.cloudSync.auto, false);
    env.close();
  });
  test("a local change is pushed after a short delay; unchanged values and unrelated keys are ignored", async () => {
    const { env, C, srv } = boot({ storage: { ...ACCOUNT, cloudSync: { auto: true, rev: {}, snap: { stVideoMb: "4" }, dirty: [] } } });
    assert.equal(await C.onLocalChange({ stVideoMb: { newValue: 4 } }), false, "same as last synced");
    assert.equal(await C.onLocalChange({ detectedIp: { newValue: "1.1.1.1" } }), false, "not a backed-up field");
    env.chrome.storage.local.set({ stVideoMb: 6 });
    assert.equal(await C.onLocalChange({ stVideoMb: { newValue: 6 } }), true);
    assert.deepEqual(env.storage.cloudSync.dirty, ["stVideoMb"]);
    await C.push();
    assert.equal(srv.docs.extension.data.stVideoMb, 6);
    assert.deepEqual(env.storage.cloudSync.dirty, []);
    assert.equal(env.storage.cloudSync.snap.stVideoMb, "6");
    env.chrome.storage.local.set({ cdnHost: "x.bilivideo.com" });
    assert.equal(await C.onLocalChange({ cdnHost: { newValue: "x.bilivideo.com" } }), true, "switching node is backed up too");
    await C.push();
    assert.equal(srv.docs.extension.data.cdnHost, "x.bilivideo.com");
    env.close();
  });
  test("a setting put back to its default (removed from storage) is removed from the cloud too, and isn't re-sent forever", async () => {
    const docs = { extension: { data: { uiTheme: "light", stVideoMb: 6, fromApp: 1 }, rev: 2, updatedAt: 1, updatedBy: "extension" } };
    const { env, C, srv } = boot({ storage: { ...ACCOUNT, cloudSync: { auto: true, rev: { extension: 2 }, snap: { uiTheme: "\"light\"", stVideoMb: "6" }, dirty: [] } }, docs });
    assert.equal(await C.onLocalChange({ uiTheme: { oldValue: "light" } }), true);
    await C.push();
    assert.equal("uiTheme" in srv.docs.extension.data, false);
    assert.equal(srv.docs.extension.data.stVideoMb, 6);
    assert.equal(srv.docs.extension.data.fromApp, 1);
    assert.deepEqual(env.storage.cloudSync.dirty, [], "nothing left to send");
    assert.equal(await C.onLocalChange({ uiTheme: { oldValue: "light" } }), false, "already in sync");
    env.close();
  });
  test("another computer's change in the cloud is not pulled in automatically", async () => {
    const docs = { extension: { data: { stVideoMb: 9 }, rev: 5, updatedAt: 1, updatedBy: "extension" } };
    const { env, C } = boot({ storage: { ...ACCOUNT, stVideoMb: 6, cloudSync: { auto: true, rev: { extension: 4 }, snap: { stVideoMb: "6" }, dirty: [] } }, docs });
    assert.equal(C.pull, undefined, "no pull at all");
    await C.push();
    assert.equal(env.storage.stVideoMb, 6);
    assert.equal(env.storage.cloudAppliedAt, undefined);
    env.close();
  });
  test("restoring while auto sync is on doesn't send the restored values straight back", async () => {
    const docs = { extension: { data: { stVideoMb: 9, cdnCountry: "TW" }, rev: 5, updatedAt: 1, updatedBy: "extension" } };
    const { env, C } = boot({ storage: { ...ACCOUNT, stVideoMb: 6, cdnCountry: "JP", cloudSync: { auto: true, rev: { extension: 4 }, snap: {}, dirty: [] } }, docs });
    await C.restore();
    assert.equal(await C.onLocalChange({ stVideoMb: { newValue: 9 }, cdnCountry: { newValue: "TW" } }), false, "same as the snapshot saved before the write");
    assert.deepEqual(env.storage.cloudSync.dirty, []);
    env.close();
  });
  test("turning it off forgets pending changes", async () => {
    const { env, C } = boot({ storage: { ...ACCOUNT, cloudSync: { auto: true, rev: {}, snap: {}, dirty: ["x"] } } });
    await C.setAuto(false);
    assert.equal(env.storage.cloudSync.auto, false);
    assert.deepEqual(env.storage.cloudSync.dirty, []);
    env.close();
  });
  test("an upload finishing after sign-out cannot restore the cleared sync state", async () => {
    const { env, C } = boot({ storage: { ...ACCOUNT, stVideoMb: 6, cloudSync: { auto: true, rev: {}, snap: {}, dirty: ["stVideoMb"] } } });
    const handle = env.fetchHandler;
    let release, started;
    const uploading = new Promise((resolve) => { started = resolve; });
    env.fetchHandler = (url, init) => {
      if (init.method !== "PUT") return handle(url, init);
      return new Promise((resolve) => {
        release = () => resolve(handle(url, init));
        started();
      });
    };
    const push = C.push();
    await uploading;
    await C.logout();
    release();
    await push;
    assert.deepEqual(env.storage.cloudSync, { auto: false, rev: {}, snap: {}, dirty: [], lastUp: 0, lastDown: 0 });
    env.close();
  });
});

describe("cloud dialog", () => {
  function bootUi(storage, docs) {
    const env = createEnv({ storage });
    const srv = fakeServer(docs);
    env.fetchHandler = srv.handle;
    ["i18n.js", "common.js", "cloud.js", "cloud-ui.js"].forEach((f) => env.load(f));
    return { env, UI: env.internals("cloud-ui"), srv };
  }
  test("signed out: no sign-in button of its own, just 'Sign in first' that opens the login card window", async () => {
    const { env, UI } = bootUi({});
    UI.open();
    await env.settle(30);
    const card = env.document.querySelector(".bbcCard");
    assert.doesNotMatch(card.textContent, /Sign in with Google/);
    assert.deepEqual([...card.querySelectorAll(".bbcBtn")].map((b) => b.textContent), ["Sign in first"]);
    card.querySelector(".bbcBtn").click();
    await env.settle(30);
    assert.equal(env.createdTabs[0].url, "chrome-extension://bcs-test/welcome.html?login=1");
    env.close();
  });
  test("signed in: email, both buttons, last backup, auto sync, sign out; backup plays the success animation then closes", async () => {
    const { env, UI, srv } = bootUi({ ...ACCOUNT, stVideoMb: 4 }, { extension: { data: { a: 1 }, rev: 1, updatedAt: Date.UTC(2026, 10, 1), updatedBy: "extension" } });
    UI.open();
    await env.settle(40);
    const card = env.document.querySelector(".bbcCard");
    assert.match(card.textContent, /Signed in as me@example\.com/);
    assert.match(card.textContent, /Back up to cloud/);
    assert.match(card.textContent, /Restore settings from cloud/);
    assert.equal(card.querySelectorAll(".bbcBtn.alt").length, 0, "no primary/secondary: every button looks the same");
    assert.doesNotMatch(card.textContent, /whenever a setting changes/, "no hint under auto sync");
    assert.match(card.querySelector(".bbcMeta").textContent, /^Last backup: [^()（）]+$/, "time only, no source");
    assert.ok(card.querySelector(".bbcAuto input"));
    assert.ok(card.querySelector(".bbcLogout"));
    card.querySelector(".bbcBtn").click();
    await env.settle(40);
    assert.equal(srv.docs.extension.data.stVideoMb, 4);
    assert.ok(env.document.querySelector(".bbcDone"), "success animation");
    await env.settle(UI.DONE_MS + 100);
    assert.equal(env.document.querySelector(".bbcMask"), null, "closed by itself");
    env.close();
  });
  test("login card (welcome page), signed out: 'Sign in or sign up', Google first, then what /auth/providers allows, gray Cancel last", async () => {
    const { env, UI, srv } = bootUi({});
    srv.providers = [200, { google: true, apple: true, line: true }];
    let later = 0;
    UI.mount(env.document.body, { fresh: true, back: "welcome.html", onLater: () => later++, laterText: "Cancel" });
    const texts = () => [...env.document.querySelectorAll(".bbcBtn")].map((b) => b.textContent);
    assert.deepEqual(texts(), [], "drawn after the account check");
    await env.settle(40);
    assert.deepEqual(texts(), ["Sign in with Google", "Sign in with Apple", "Sign in with LINE", "Cancel"]);
    assert.equal(env.document.querySelector(".bbcTitle").textContent, "Sign in or sign up");
    assert.match(env.document.body.textContent, /use the same account across browsers/);
    assert.doesNotMatch(env.document.body.textContent, /cloud/i, "no cloud backup wording on the login card");
    assert.ok(env.document.querySelector(".bbcBtn.bbcLater").classList.contains("gray"));
    env.document.querySelector(".bbcBtn.bbcLater").click();
    assert.equal(later, 1);
    env.close();
  });
  test("login card: providers unreadable → Google only; clicking Apple starts Apple sign-in and remembers the way back", async () => {
    const { env, UI, srv } = bootUi({});
    UI.mount(env.document.body, { fresh: true, back: "welcome.html?login=1", onLater: () => {} });
    await env.settle(40);
    assert.deepEqual([...env.document.querySelectorAll(".bbcBtn.provider")].map((b) => b.textContent), ["Sign in with Google"]);
    env.close();
    const b = bootUi({});
    b.srv.providers = [200, { google: false, apple: true, line: false }];
    b.UI.mount(b.env.document.body, { fresh: true, back: "welcome.html?login=1", onLater: () => {} });
    await b.env.settle(40);
    const apple = b.env.document.querySelector(".bbcBtn.provider.apple");
    assert.deepEqual([...b.env.document.querySelectorAll(".bbcBtn.provider")].map((x) => x.textContent), ["Sign in with Apple"]);
    apple.click();
    await b.env.settle(20);
    assert.equal(b.env.storage.cloudAuthPending.provider, "apple");
    assert.equal(b.env.storage.cloudAuthPending.back, "welcome.html?login=1");
    assert.equal(apple.disabled, true, "page is navigating away");
    b.env.close();
    void srv;
  });
  test("login card, signed in with a backup: 'You're signed in', one main-color 'Restore backup (last backup …)', no cancel or sign out; done → onDone", async () => {
    const { env, UI } = bootUi({ ...ACCOUNT, stVideoMb: 4 }, { extension: { data: { stVideoMb: 9 }, rev: 1, updatedAt: Date.UTC(2026, 10, 1), updatedBy: "extension" } });
    let done = 0;
    UI.mount(env.document.body, { fresh: true, onDone: () => done++ });
    await env.settle(40);
    assert.equal(env.document.querySelector(".bbcTitle").textContent, "You're signed in");
    assert.match(env.document.querySelector(".bbcEmail").textContent, /Signed in as me@example\.com/);
    const btns = [...env.document.querySelectorAll(".bbcBtn")];
    assert.equal(btns.length, 1, "no backup button, no cancel");
    assert.match(btns[0].textContent, /^Restore backup \(last backup .+\)$/);
    assert.ok(btns[0].classList.contains("primary"));
    assert.equal(env.document.querySelector(".bbcAsk"), null, "no question");
    assert.equal(env.document.querySelector(".bbcLogout"), null, "sign out only lives in the popup dialog");
    assert.equal(env.document.querySelector(".bbcAuto"), null, "no auto sync switch (it would upload the fresh defaults)");
    btns[0].click();
    await env.settle(40);
    assert.equal(env.storage.stVideoMb, 9);
    assert.ok(env.document.querySelector(".bbcDone"));
    await env.settle(UI.DONE_MS + 100);
    assert.equal(done, 1);
    env.close();
  });
  test("login card, signed in, nothing in the cloud: no restore button and no 'no backup' text", async () => {
    const { env, UI } = bootUi({ ...ACCOUNT });
    UI.mount(env.document.body, { fresh: true });
    await env.settle(40);
    assert.equal(env.document.querySelectorAll(".bbcBtn").length, 0);
    assert.equal(env.document.querySelector(".bbcMeta"), null);
    env.close();
  });
  test("restore with no backup shows the error and keeps the dialog open", async () => {
    const { env, UI } = bootUi({ ...ACCOUNT });
    UI.open();
    await env.settle(40);
    env.document.querySelectorAll(".bbcBtn")[1].click();
    await env.settle(40);
    assert.match(env.document.querySelector(".bbcErr").textContent, /No backup in the cloud yet/);
    assert.ok(env.document.querySelector(".bbcMask"));
    env.close();
  });
});

// 歡迎頁的登入卡片：account_login（登入）× cloud_sync（雲端同步）。雲端同步依賴登入
describe("welcome page: sign-in and cloud sync switches", () => {
  const FEATURES_API = API + "/v1/features";
  const BACKUP = { extension: { data: { stVideoMb: 9 }, rev: 1, updatedAt: Date.UTC(2026, 10, 1), updatedBy: "extension" } };
  let key;
  before(async () => { key = await testKey(); });
  // features：API 回的開關（null＝連不上、用預設值）；cached：storage 裡上次驗過章的開關；
  // locked：cloud_sync 開著時 check 回「不能用」（模擬 check 的結果），mark 把結果寫在按鈕的 data-locked；
  // url：welcome.html 或 welcome.html?login=1。background 回「開始使用」ok（記在 runtimeMessages）
  async function bootWelcome({ features = null, cached = null, storage = {}, docs = {}, locked = false, url = "welcome.html" } = {}) {
    const jws = features && await signJws({ iat: 2, features }, key.priv, "t1");
    const st = { ...storage };
    if (cached) st.featureFlags = { api: API, jws: await signJws({ iat: 1, features: cached }, key.priv, "t1") };
    const env = createEnv({ htmlFile: "welcome.html", url: "chrome-extension://bcs-test/" + url, storage: st });
    const srv = fakeServer(docs);
    env.fetchHandler = (u, init) => {
      if (u === FEATURES_API) {
        if (!jws) throw new TypeError("Failed to fetch");
        return { ok: true, status: 200, json: () => Promise.resolve({ ok: true, jws }) };
      }
      return srv.handle(u, init);
    };
    env.chrome.windows = { getCurrent: (cb) => cb({ id: 7, type: "normal" }) };
    env.chrome.runtime.onMessage.addListener((msg, sender, send) => { if (msg.type === "CDN_SWITCHER_WELCOME_DONE") { send({ ok: true }); return true; } });
    ["i18n.js", "common.js", "features.js", "cloud.js", "cloud-ui.js", "welcome-hero.js"].forEach((f) => env.load(f));
    const F = env.window.BBFeatures;
    F.PUBLIC_KEYS.t1 = key.pub;
    const checked = [];
    const check = F.check;
    F.check = (flags, k) => {
      checked.push(k);
      return locked && k === "cloud_sync" && F.enabled(flags, k) ? Promise.resolve({ ok: false, reason: "locked" }) : check(flags, k);
    };
    F.mark = (el, r) => { el.dataset.locked = r.ok ? "" : r.reason; };
    env.load("welcome.js");
    await env.settle(60);
    return { env, srv, checked };
  }
  const $ = (env, sel) => env.document.querySelector(sel);
  const btnTexts = (env) => [...env.document.querySelectorAll("#cloudPanel .bbcBtn")].filter((b) => !b.closest("[hidden]")).map((b) => b.textContent);
  const settingsCalls = (srv) => srv.calls.filter((c) => c.path === "/me/settings").length;
  const started = (env) => env.runtimeMessages.filter((m) => m.type === "CDN_SWITCHER_WELCOME_DONE").length;

  for (const [name, features] of [["both off (the default)", null], ["only cloud sync on", { cloud_sync: { enabled: true } }]]) {
    test(`${name}: no panel, just the welcome text and 'Get started'`, async () => {
      const { env } = await bootWelcome({ features, storage: ACCOUNT });
      assert.equal($(env, "#cloudPanel").hidden, true);
      assert.equal($(env, ".bbcCard"), null);
      assert.equal($(env, "#startBtn").hidden, false);
      assert.equal($(env, "#startBtn").textContent, "Get started");
      env.close();
    });
  }

  test("sign-in on, signed out: the welcome text stays, 'Get started' is replaced by the login card with Cancel; never locked", async () => {
    const { env, checked } = await bootWelcome({ features: { account_login: { enabled: true } } });
    assert.equal($(env, "#welcomeHero").hidden, false);
    assert.equal($(env, "#cloudPanel").hidden, false);
    assert.deepEqual(btnTexts(env), ["Sign in with Google", "Cancel"]);
    assert.equal($(env, ".bbcBtn.google").dataset.locked, undefined, "the sign-in button is never marked");
    assert.equal(checked.includes("account_login"), false, "the sign-in switch never goes through check");
    assert.equal($(env, "#startBtn").hidden, true);
    $(env, ".bbcBtn.bbcLater").click();
    assert.equal(started(env), 1, "Cancel closes the window and opens the popup, signed out");
    env.close();
  });

  test("sign-in on, signed in: 'You're signed in' and 'Get started'; never asks the cloud", async () => {
    const { env, srv } = await bootWelcome({ features: { account_login: { enabled: true } }, storage: ACCOUNT, docs: BACKUP });
    assert.equal($(env, "#welcomeHero").hidden, false);
    assert.ok($(env, "#hero svg.wh"), "the opening animation also plays on the 'Get started' step");
    assert.equal($(env, "#welcomeTitle").hidden, true);
    assert.equal($(env, "#welcomeBody").hidden, true);
    assert.equal($(env, "#cloudPanel .bbcTitle").textContent, "You're signed in");
    assert.match($(env, "#cloudPanel").textContent, /Signed in as me@example\.com/);
    assert.deepEqual(btnTexts(env), []);
    assert.equal($(env, "#startBtn").hidden, false);
    assert.equal($(env, "#startBtn").textContent, "Get started");
    assert.equal($(env, "#startBtn").classList.contains("skip"), false);
    assert.equal(settingsCalls(srv), 0);
    env.close();
  });

  test("both on, signed in with a backup: 'Restore backup (…)' in the main color, 'Get started' turns gray", async () => {
    const { env } = await bootWelcome({ features: { account_login: { enabled: true }, cloud_sync: { enabled: true } }, storage: ACCOUNT, docs: BACKUP });
    const b = btnTexts(env);
    assert.equal(b.length, 1);
    assert.match(b[0], /^Restore backup \(last backup .+\)$/);
    assert.equal($(env, "#startBtn").textContent, "Get started");
    assert.equal($(env, "#startBtn").classList.contains("skip"), true);
    env.close();
  });

  test("both on, signed in without a backup: just 'Get started' in the main color", async () => {
    const { env, srv } = await bootWelcome({ features: { account_login: { enabled: true }, cloud_sync: { enabled: true } }, storage: ACCOUNT });
    assert.deepEqual(btnTexts(env), []);
    assert.equal($(env, "#startBtn").classList.contains("skip"), false);
    assert.equal(settingsCalls(srv), 1);
    env.close();
  });

  test("both on but check says cloud sync is not allowed: the sign-in buttons are not locked, the restore button is", async () => {
    const out = await bootWelcome({ features: { account_login: { enabled: true }, cloud_sync: { enabled: true } }, locked: true });
    assert.deepEqual(btnTexts(out.env), ["Sign in with Google", "Cancel"]);
    assert.equal($(out.env, ".bbcBtn.google").dataset.locked, undefined);
    out.env.close();
    const { env } = await bootWelcome({ features: { account_login: { enabled: true }, cloud_sync: { enabled: true } }, locked: true, storage: ACCOUNT, docs: BACKUP });
    assert.equal($(env, "#cloudPanel .bbcBtn.primary").dataset.locked, "locked");
    env.close();
  });

  test("login window (welcome.html?login=1): only the login card, no welcome text; sign-in comes back to the same window", async () => {
    const { env } = await bootWelcome({ features: { account_login: { enabled: true }, cloud_sync: { enabled: true } }, url: "welcome.html?login=1" });
    assert.equal($(env, "#welcomeHero").hidden, true);
    assert.equal($(env, "#startBtn").hidden, true);
    assert.deepEqual(btnTexts(env), ["Sign in with Google", "Cancel"]);
    $(env, ".bbcBtn.google").click();
    await env.settle(20);
    assert.equal(env.storage.cloudAuthPending.back, "welcome.html?login=1");
    env.close();
  });

  test("login window, signed in: closes and opens the popup right away, without asking to restore", async () => {
    const { env, srv } = await bootWelcome({ features: { account_login: { enabled: true }, cloud_sync: { enabled: true } }, url: "welcome.html?login=1", storage: ACCOUNT, docs: BACKUP });
    assert.equal(started(env), 1);
    assert.equal(settingsCalls(srv), 0, "no restore question");
    env.close();
  });

  test("switches change after loading: the panel follows (sign-in only → both on → sign-in off)", async () => {
    const { env } = await bootWelcome({ cached: { account_login: { enabled: true } }, features: { account_login: { enabled: true }, cloud_sync: { enabled: true } }, storage: ACCOUNT, docs: BACKUP });
    await env.settle(200); // 快取的開關先畫一次，API 的新開關驗完章再畫一次
    assert.match(btnTexts(env)[0] || "", /^Restore backup/, "remounted with cloud sync after the fresh answer");
    assert.equal(env.document.querySelectorAll("#cloudPanel .bbcCard").length, 1);
    assert.equal($(env, "#startBtn").classList.contains("skip"), true);
    env.close();
    const { env: off } = await bootWelcome({ cached: { account_login: { enabled: true }, cloud_sync: { enabled: true } }, features: { cloud_sync: { enabled: true } }, storage: ACCOUNT, docs: BACKUP });
    await off.settle(200);
    assert.equal($(off, "#cloudPanel").hidden, true);
    assert.equal($(off, ".bbcCard"), null);
    assert.equal($(off, "#startBtn").hidden, false);
    assert.equal($(off, "#startBtn").textContent, "Get started");
    assert.equal($(off, "#startBtn").classList.contains("skip"), false);
    off.close();
  });
});
