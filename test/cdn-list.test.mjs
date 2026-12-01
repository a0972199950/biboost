// src/cdn-list.js（節點清單由伺服器下發）：驗章、白名單、快取與「沒更新就不下載」、API 的回應處理
import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createEnv, plain, closeAll, testKey, CDN_FIXTURE, signCdnList, cdnListStorage } from "./helpers/load.mjs";
import { signJws } from "../scripts/lib/jws.mjs";

after(closeAll);
const clone = (x) => JSON.parse(JSON.stringify(x));
const API = "https://api.biboost.app"; // 測試照上架版跑（helpers：BB_ENV = prod）
const LIST_URL = API + "/me/cdn-list?product=ext";
const ACCOUNT = { api: API, token: "tok-1", email: "someone@example.com" };

const reply = (status, body) => ({ ok: status >= 200 && status < 300, status, json: () => Promise.resolve(body) });
// server：{ v, jws }＝200；{ status, body }＝其他回應；"down"／沒給＝連不上
function boot({ storage = {}, cdnList, server, cloud = false } = {}) {
  const env = createEnv({ storage, cdnList });
  env.fetchHandler = (url) => {
    if (url === LIST_URL && server && server !== "down") return server.status ? reply(server.status, server.body) : reply(200, server);
    throw new TypeError("Failed to fetch");
  };
  env.load("cdn-list.js");
  if (cloud) env.load("cloud.js");
  return { env, L: env.internals("cdn-list") };
}
const listCalls = (env) => env.fetchCalls.filter((c) => /cdn-list/.test(c.url)).map((c) => c.url);
const authOf = (call) => (call.init && call.init.headers && call.init.headers.Authorization) || "";

describe("validate", () => {
  const { env, L } = boot();
  after(() => env.close());
  test("the fixture passes", () => assert.deepEqual(plain(L.validate(CDN_FIXTURE)), []));
  test("a node outside the CDN domains rejects the whole list", () => {
    const d = clone(CDN_FIXTURE);
    d.options.unshift({ value: "evil.example.com", name: "x" });
    d.countries[0].nodes.unshift("evil.example.com");
    const errs = L.validate(d);
    assert.ok(errs.some((e) => e.includes("evil.example.com")));
  });
  test("lookalike domains are rejected", () => {
    for (const h of ["bilivideo.com.evil.net", "x.bilivideo.com.", "xbilivideo.com", "x.bilivideo.com/path", "X.BILIVIDEO.COM"]) assert.equal(L.isHost(h), false, h);
    for (const h of ["upos-sz-mirror08c.bilivideo.com", "upos-hz-mirrorakam.akamaized.net", "d1--cn-gotcha01.bilivideo.cn"]) assert.equal(L.isHost(h), true, h);
  });
  test("country nodes must be in options; OTHER is required", () => {
    const d = clone(CDN_FIXTURE);
    d.countries[0].nodes.push("not-in-options.bilivideo.com");
    assert.ok(L.validate(d).some((e) => e.includes("不在 options")));
    const d2 = clone(CDN_FIXTURE);
    d2.countries = d2.countries.filter((c) => c.code !== "OTHER");
    assert.ok(L.validate(d2).some((e) => e.includes("OTHER")));
    assert.ok(L.validate(null).length);
    assert.ok(L.validate({ countries: [], options: [] }).length);
  });
  test("defaultHost = OTHER's first node; countryHosts keeps known hosts only", () => {
    assert.equal(L.defaultHost(CDN_FIXTURE), CDN_FIXTURE.countries.find((c) => c.code === "OTHER").nodes[0]);
    assert.deepEqual(plain(L.countryHosts(CDN_FIXTURE, "SG")), CDN_FIXTURE.countries.find((c) => c.code === "SG").nodes);
    assert.deepEqual(plain(L.countryHosts(CDN_FIXTURE, "XX")), []);
  });
});

describe("load (local cache, re-verified on every read)", () => {
  test("a stored signed list loads", async () => {
    const { env, L } = boot();
    const r = await L.load();
    assert.equal(r.v, 1);
    assert.equal(r.data.countries.length, CDN_FIXTURE.countries.length);
    env.close();
  });
  test("nothing stored → null", async () => {
    const { env, L } = boot({ cdnList: false });
    assert.equal(await L.load(), null);
    env.close();
  });
  test("tampered payload, wrong key, wrong typ or a version mismatch → null", async () => {
    const good = await signCdnList();
    const [h, p, s] = good.split(".");
    const payload = JSON.parse(Buffer.from(p, "base64url").toString());
    payload.data.countries[0].nodes[0] = "test-extra-01.bilivideo.com";
    const tampered = [h, Buffer.from(JSON.stringify(payload)).toString("base64url"), s].join(".");
    const other = await testKey();
    const foreign = await signJws({ typ: "cdn-list", v: 1, iat: 1, data: CDN_FIXTURE }, other.priv, "t1");
    const featuresJws = await signCdnList(CDN_FIXTURE, 1, { typ: undefined, features: {} });
    for (const [jws, v] of [[tampered, 1], [foreign, 1], [featuresJws, 1], [good, 2]]) {
      const { env, L } = boot({ storage: { cdnList: { v, jws } } });
      assert.equal(await L.load(), null);
      env.close();
    }
  });
  test("a signed list with a domain outside the allowlist is not used either", async () => {
    const d = clone(CDN_FIXTURE);
    d.options.unshift({ value: "evil.example.com", name: "x" });
    const { env, L } = boot({ storage: cdnListStorage({ jws: await signCdnList(d) }) });
    assert.equal(await L.load(), null);
    env.close();
  });
});

describe("refresh", () => {
  test("checked within 6 hours → no request at all", async () => {
    const { env, L } = boot();
    const r = await L.refresh(false);
    assert.equal(r.ok, true);
    assert.equal(r.changed, false);
    assert.deepEqual(listCalls(env), []);
    env.close();
  });
  test("past 6 hours, same version → one API call; cache untouched, checkedAt updated", async () => {
    const before = cdnListStorage({ checkedAt: Date.now() - 7 * 3600e3 });
    const { env, L } = boot({ storage: before, server: { v: 1, jws: "unused" } });
    const r = await L.refresh(false);
    assert.equal(r.ok, true);
    assert.equal(r.changed, false);
    assert.deepEqual(listCalls(env), [LIST_URL]);
    assert.deepEqual(env.storage.cdnList, before.cdnList);
    assert.ok(env.storage.cdnListMeta.checkedAt > before.cdnListMeta.checkedAt);
    env.close();
  });
  test("new version → verifies and replaces the cache; meta carries the new default", async () => {
    const d = clone(CDN_FIXTURE);
    d.countries.find((c) => c.code === "OTHER").nodes.reverse();
    const jws = await signCdnList(d, 2);
    const { env, L } = boot({ storage: cdnListStorage({ checkedAt: 0 }), server: { v: 2, jws } });
    const r = await L.refresh(false);
    assert.equal(r.changed, true);
    assert.deepEqual(env.storage.cdnList, { v: 2, jws });
    assert.equal(env.storage.cdnListMeta.v, 2);
    assert.equal(env.storage.cdnListMeta.defaultHost, d.countries.find((c) => c.code === "OTHER").nodes[0]);
    assert.equal((await L.load()).v, 2);
    env.close();
  });
  test("signed in → Bearer token; signed out (or signed in on another API) → no Authorization", async () => {
    const jws = await signCdnList(CDN_FIXTURE, 3);
    const cases = [
      [{ cloudAccount: ACCOUNT }, "Bearer tok-1"],
      [{}, ""],
      [{ cloudAccount: { ...ACCOUNT, api: "https://api-staging.biboost.app" } }, ""],
    ];
    for (const cloud of [false, true]) {
      for (const [storage, auth] of cases) {
        const { env, L } = boot({ cdnList: false, storage, server: { v: 3, jws }, cloud });
        assert.equal((await L.refresh(true)).ok, true);
        const calls = env.fetchCalls.filter((c) => c.url === LIST_URL);
        assert.equal(calls.length, 1);
        assert.equal(authOf(calls[0]), auth, `cloud.js=${cloud} ${JSON.stringify(storage)}`);
        assert.equal(calls[0].init.credentials, "omit");
        env.close();
      }
    }
  });
  test("200 with a bad signature, wrong version or missing fields → nothing stored", async () => {
    const good = await signCdnList(CDN_FIXTURE, 4);
    for (const server of [{ v: 4, jws: good.slice(0, -4) + "AAAA" }, { v: 5, jws: good }, { v: 4 }, { jws: good }, { status: 200, body: {} }]) {
      const { env, L } = boot({ cdnList: false, server });
      const r = await L.refresh(true);
      assert.equal(r.ok, false, JSON.stringify(server));
      assert.equal("cdnList" in env.storage, false);
      env.close();
    }
  });
  test("an older version from the server never replaces a newer local list", async () => {
    const { env, L } = boot({ storage: cdnListStorage({ jws: await signCdnList(CDN_FIXTURE, 5), v: 5, checkedAt: 0 }), server: { v: 4, jws: await signCdnList(CDN_FIXTURE, 4) } });
    const r = await L.refresh(false);
    assert.equal(r.changed, false);
    assert.equal(env.storage.cdnList.v, 5);
    env.close();
  });
  test("unreachable or 5xx and nothing cached → not ok, nothing written, no static site requested", async () => {
    for (const server of ["down", { status: 500, body: { error: "internal" } }, { status: 503, body: {} }]) {
      const { env, L } = boot({ cdnList: false, server });
      const r = await L.refresh(true);
      assert.equal(r.ok, false);
      assert.equal("cdnList" in env.storage, false);
      assert.equal("cdnListMeta" in env.storage, false);
      assert.deepEqual(env.fetchCalls.map((c) => c.url), [LIST_URL]);
      env.close();
    }
  });
  test("unreachable or 5xx with a cached list → keeps it; retries in 30 minutes; no static site requested", async () => {
    for (const server of ["down", { status: 502, body: {} }]) {
      const before = cdnListStorage({ checkedAt: 0 });
      const { env, L } = boot({ storage: before, server });
      const r = await L.refresh(false);
      assert.equal(r.ok, true);
      assert.deepEqual(env.storage.cdnList, before.cdnList);
      const wait = env.storage.cdnListMeta.checkedAt + L.CHECK_MS - Date.now();
      assert.ok(wait > 29 * 60e3 && wait <= 30 * 60e3, String(wait));
      assert.ok(env.fetchCalls.every((c) => !/static\.biboost\.app|cloudfront\.net/.test(c.url)));
      env.close();
    }
  });
  test("403 node_access_required → local copy removed", async () => {
    for (const cloud of [false, true]) {
      const { env, L } = boot({ storage: { ...cdnListStorage({ checkedAt: 0 }), cloudAccount: ACCOUNT }, server: { status: 403, body: { error: "node_access_required" } }, cloud });
      const r = await L.refresh(false);
      assert.equal(r.ok, false);
      assert.equal("cdnList" in env.storage, false);
      assert.equal("cdnListMeta" in env.storage, false);
      assert.equal(await L.load(), null);
      assert.ok(env.storage.cloudAccount, "sign-in untouched");
      assert.ok(Math.abs(env.storage.cdnListDenied - Date.now()) < 5000, "cdnListDenied records when");
      env.close();
    }
  });
  test("any 200 clears cdnListDenied (new list or same version); failures keep it", async () => {
    const jws = await signCdnList(CDN_FIXTURE, 2);
    const a = boot({ cdnList: false, storage: { cdnListDenied: 1 }, server: { v: 2, jws } });
    assert.equal((await a.L.refresh(true)).ok, true);
    assert.equal("cdnListDenied" in a.env.storage, false);
    a.env.close();
    const b = boot({ storage: { ...cdnListStorage({ checkedAt: 0 }), cdnListDenied: 1 }, server: { v: 1, jws: "unused" } });
    assert.equal((await b.L.refresh(false)).ok, true);
    assert.equal("cdnListDenied" in b.env.storage, false);
    b.env.close();
    const c = boot({ cdnList: false, storage: { cdnListDenied: 1 }, server: "down" });
    assert.equal((await c.L.refresh(true)).ok, false);
    assert.equal(c.env.storage.cdnListDenied, 1);
    c.env.close();
  });
  test("other 403 → treated like a failed request; list kept", async () => {
    const before = cdnListStorage({ checkedAt: 0 });
    const { env, L } = boot({ storage: before, server: { status: 403, body: { error: "forbidden" } } });
    assert.equal((await L.refresh(false)).ok, true);
    assert.deepEqual(env.storage.cdnList, before.cdnList);
    env.close();
  });
  test("401 with a signed-out code → cloud.js clears the sign-in; the list is kept", async () => {
    for (const code of ["account_deleted", "session_displaced", "session_expired", "session_revoked"]) {
      const before = cdnListStorage({ checkedAt: 0 });
      const { env, L } = boot({ storage: { ...before, cloudAccount: ACCOUNT }, server: { status: 401, body: { error: code } }, cloud: true });
      const r = await L.refresh(false);
      assert.equal(r.ok, true);
      assert.deepEqual(env.storage.cdnList, before.cdnList);
      assert.equal("cloudAccount" in env.storage, false, code);
      assert.ok(env.storage.cloudSignedOut, code);
      env.close();
    }
  });
  test("401 with another code keeps the sign-in", async () => {
    const { env, L } = boot({ storage: { ...cdnListStorage({ checkedAt: 0 }), cloudAccount: ACCOUNT }, server: { status: 401, body: { error: "bad_token" } }, cloud: true });
    assert.equal((await L.refresh(false)).ok, true);
    assert.ok(env.storage.cloudAccount);
    env.close();
  });
  test("pages without cloud.js: a 401 does not touch the sign-in; the list is kept", async () => {
    const before = cdnListStorage({ checkedAt: 0 });
    const { env, L } = boot({ storage: { ...before, cloudAccount: ACCOUNT }, server: { status: 401, body: { error: "session_expired" } } });
    assert.equal((await L.refresh(false)).ok, true);
    assert.deepEqual(env.storage.cdnList, before.cdnList);
    assert.ok(env.storage.cloudAccount);
    env.close();
  });
});

describe("publishing tool (scripts/lib/cdn-list.mjs)", async () => {
  const lib = await import("../scripts/lib/cdn-list.mjs");
  test("uses the extension's own validation", () => {
    assert.deepEqual(lib.validate(CDN_FIXTURE), []);
    const d = clone(CDN_FIXTURE);
    d.options.push({ value: "evil.example.com" });
    assert.ok(lib.validate(d).some((e) => e.includes("evil.example.com")));
  });
  test("format round-trips and keeps one node per line", () => {
    const text = lib.format(CDN_FIXTURE);
    assert.deepEqual(JSON.parse(text), CDN_FIXTURE);
    assert.ok(text.includes('\n        "test-tw-01.bilivideo.com",\n'));
  });
  test("diff describes what users would notice", () => {
    const b = clone(CDN_FIXTURE);
    const tw = b.countries.find((c) => c.code === "TW");
    tw.nodes = [tw.nodes[1], tw.nodes[0], "test-extra-01.bilivideo.com"];
    b.countries.find((c) => c.code === "OTHER").nodes.reverse();
    b.countries = b.countries.filter((c) => c.code !== "RU");
    const lines = lib.diff(CDN_FIXTURE, b).join("\n");
    assert.match(lines, /TW（台灣）：預設 upos-sz-mirror08ct\.bilivideo\.com → test-tw-01\.bilivideo\.com；加入 test-extra-01\.bilivideo\.com；移除/);
    assert.match(lines, /－ 移除國家 RU/);
    assert.match(lines, /！ 全域預設/);
    assert.deepEqual(lib.diff(CDN_FIXTURE, clone(CDN_FIXTURE)), []);
  });
  test("writeKv puts the same { v, jws } into the prod and staging keys of the API's KV", () => {
    const calls = [];
    const logs = [];
    lib.writeKv(7, "a.b.c", { log: (m) => logs.push(m), exec: (cmd, args) => { calls.push([cmd, args]); return ""; } });
    assert.deepEqual(calls.map(([cmd, a]) => [cmd, a.slice(0, 6).join(" "), a[6], a.slice(7).join(" ")]), [
      ["npx", "wrangler kv key put --remote --namespace-id=e6adf184d971421581d54c062d13a55a", "snap:cdn-list:prod", "--path " + path.join(".cdn-list", "kv-value.json")],
      ["npx", "wrangler kv key put --remote --namespace-id=e6adf184d971421581d54c062d13a55a", "snap:cdn-list:staging", "--path " + path.join(".cdn-list", "kv-value.json")],
    ]);
    const file = path.join(import.meta.dirname, "..", ".cdn-list", "kv-value.json");
    assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), { v: 7, jws: "a.b.c" });
    assert.equal(logs.length, 2);
  });
  test("writeKv: a failed put fails the whole step with a clear message", () => {
    let n = 0;
    assert.throws(() => lib.writeKv(8, "a.b.c", { log() {}, exec: () => { n++; throw new Error("wrangler: 10000 Authentication error"); } }), (e) => {
      return e instanceof lib.CdnListError && /snap:cdn-list:prod/.test(e.message) && /cdn-list:sync-kv/.test(e.message) && /Authentication error/.test(e.message);
    });
    assert.equal(n, 1, "stops at the first failure");
    assert.throws(() => lib.writeKv(0.5, "a.b.c", { exec() {} }), lib.CdnListError);
    assert.throws(() => lib.writeKv(9, "", { exec() {} }), lib.CdnListError);
  });
  test("syncKv writes the latest published version after checking its signature", async () => {
    const key = await testKey();
    lib.extModule().PUBLIC_KEYS.t9 = key.pub;
    try {
      const jws = await signJws({ typ: "cdn-list", v: 12, iat: 1, data: CDN_FIXTURE }, key.priv, "t9");
      const keys = [];
      const r = await lib.syncKv({ log() {}, exec: (cmd, a) => keys.push(a[6]), latest: async () => ({ version: 12, jws }) });
      assert.equal(r.version, 12);
      assert.deepEqual(keys, ["snap:cdn-list:prod", "snap:cdn-list:staging"]);
      await assert.rejects(lib.syncKv({ log() {}, exec: () => assert.fail("must not write"), latest: async () => ({ version: 13, jws }) }), lib.CdnListError);
      await assert.rejects(lib.syncKv({ log() {}, exec: () => assert.fail("must not write"), latest: async () => null }), lib.CdnListError);
    } finally {
      delete lib.extModule().PUBLIC_KEYS.t9;
    }
  });
});
