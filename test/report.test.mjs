import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { createEnv, closeAll, testKey } from "./helpers/load.mjs";
import { signJws } from "../scripts/lib/jws.mjs";

const ZONE_API = "https://api.bilibili.com/x/web-interface/zone";
async function boot(storage = {}, opts = {}) {
  const env = createEnv({ htmlFile: "report.html", url: "chrome-extension://bcs-test/report.html" + (opts.query || ""), storage: { detectedIp: "1.1.1.1", detectedIsp: "ISP", zoneCheckedAt: Date.now(), ...storage }, ...opts });
  env.fetchHandler = (url) => {
    if (url === ZONE_API && opts.zone) return { json: () => Promise.resolve(opts.zone) };
    throw new TypeError("Failed to fetch");
  };
  ["theme.js", "i18n.js", "common.js", "cdn-list.js", "report.js"].forEach((f) => env.load(f));
  await env.settle(20);
  return env;
}
const base = { cfg: { cdnCountry: "TW", detectedCountry: "TW", cdnHost: "upos-sz-mirror08ct.bilivideo.com" }, journal: [], samples: [], snap: null, zone: {} };

describe("detectPattern", () => {
  let env, r;
  before(async () => { env = await boot(); r = env.internals("report"); });
  after(() => env.close());
  const snap = (diag, payload) => ({ payload: { rewriteCount: 0, segRewriteCount: 0, ...payload, diag: diag || {} } });

  test("vpn suspect wins", () => assert.equal(r.detectPattern(null, [], [], { vpnSuspect: true }, {}), "vpn"));
  test("hook too late", () => assert.equal(r.detectPattern(snap({ playurlBeforeHook: true }), [], [], {}, {}), "hook-too-late"));
  test("hard HTTP errors need 3 hits (merged counter counts)", () => {
    assert.equal(r.detectPattern(null, [{ k: "net.http", n: 3, d: { status: 403 } }], [], {}, {}), "hard-403");
    assert.equal(r.detectPattern(null, [{ k: "net.http", d: { status: 403 } }, { k: "net.http", d: { status: 503 } }], [], {}, {}), "none");
    assert.equal(r.detectPattern(null, [{ k: "net.http", n: 5, d: { status: 403, expired: 1 } }], [], {}, {}), "none", "expired signatures are not CDN failures");
  });
  test("player made no segment request", () => assert.equal(r.detectPattern(snap({ active: true }, { rewriteCount: 2, segRewriteCount: 0 }), [], [], {}, {}), "player-no-request"));
  test("stall without fallback / fallback exhausted", () => {
    assert.equal(r.detectPattern(null, [{ k: "fb.stall", d: { phase: "hit" } }], [], {}, {}), "stall-no-fallback");
    assert.equal(r.detectPattern(null, [{ k: "fb.stall", d: { phase: "hit" } }, { k: "fb.switch" }, { k: "fb.switch" }], [], {}, {}), "fallback-exhausted");
    assert.equal(r.detectPattern(null, [{ k: "fb.stall", d: { phase: "hit" } }, { k: "fb.switch" }], [], {}, {}), "none");
  });
  test("v2: an entry-1 trigger (fb.hit) without a switch, and the all-nodes-slow prompt", () => {
    assert.equal(r.detectPattern(null, [{ k: "fb.hit", d: { entry: 1 } }], [], {}, {}), "stall-no-fallback");
    assert.equal(r.detectPattern(null, [{ k: "fb.hit", d: { entry: 1 } }, { k: "ui.term", d: { phase: "show" } }], [], {}, {}), "all-nodes-slow");
  });
  test("slow decay in the last samples", () => {
    const samples = [100, 90, 80, 70, 20, 10].map((spd) => ({ spd }));
    assert.equal(r.detectPattern(null, [], samples, {}, {}), "slow-decay");
    assert.equal(r.detectPattern(null, [], [100, 10, 100, 10].map((spd) => ({ spd })), {}, {}), "none", "bouncing is not decay");
    assert.equal(r.detectPattern(null, [], [100, 50, 10].map((spd) => ({ spd })), {}, {}), "none", "needs 4 samples");
  });
  test("media error / none", () => {
    assert.equal(r.detectPattern(null, [{ k: "play.error" }], [], {}, {}), "media-error");
    assert.equal(r.detectPattern(null, [], [], {}, {}), "none");
  });
});

describe("buildDiag", () => {
  let env, r;
  before(async () => { env = await boot(); r = env.internals("report"); });
  after(() => env.close());

  test("vpnSuspect when the chosen country differs from the detected one", () => {
    const d = r.buildDiag({ ...base, cfg: { ...base.cfg, cdnCountry: "SG" } });
    assert.equal(d.summary.vpnSuspect, true);
    assert.equal(d.summary.pattern, "vpn");
    assert.ok(d.text.includes("vpnSuspect=1"));
    assert.equal(d.summary.country, "SG/TW");
  });
  test("ALL or matching country is not suspicious", () => {
    assert.equal(r.buildDiag({ ...base, cfg: { ...base.cfg, cdnCountry: "ALL" } }).summary.vpnSuspect, false);
    assert.equal(r.buildDiag(base).summary.vpnSuspect, false);
    assert.equal(r.buildDiag({ ...base, cfg: { ...base.cfg, detectedCountry: "" } }).summary.vpnSuspect, false);
  });
  test("text layout: header, sections, no-snapshot note, journal rows", () => {
    const now = Date.now();
    const d = r.buildDiag({ ...base, journal: [{ t: now - 5000, k: "net.http", n: 3, until: now - 1000, d: { status: 403, host: "x" } }], samples: [{ t: now - 1000, spd: 2048, buf: 3, qn: 80, rs: 4, paused: 0, lat: 50, host: "x" }] });
    assert.ok(d.text.startsWith("# bilibili-cdn-switcher diagnostics  v"));
    assert.ok(d.text.includes("[page] snapshot=none"));
    assert.ok(/net\.http\s+status=403 host=x\s+x3 over 4s/.test(d.text));
    assert.ok(d.text.includes("## samples"));
    assert.equal(d.summary.configured, "upos-sz-mirror08ct");
    assert.deepEqual(d.summary.recentKinds, ["net.http"]);
  });
  test("video off is reported as off", () => {
    const d = r.buildDiag({ ...base, cfg: { ...base.cfg, videoEnabled: false } });
    assert.equal(d.summary.configured, "off");
  });
});

describe("page", () => {
  test("collects diagnostics on open and renders them", async () => {
    const env = await boot();
    const r = env.internals("report");
    assert.ok(r.diag().text.includes("ip=1.1.1.1"));
    assert.equal(env.document.getElementById("diagPre").textContent, r.diag().text);
    assert.equal(r.includeDiag(), true);
    env.close();
  });
  test("stale zone info is refreshed from the API and stored", async () => {
    const env = await boot({ zoneCheckedAt: 0 }, { zone: { code: 0, data: { addr: "9.9.9.9", isp: "New", country: "C", country_code: "65" } } });
    assert.ok(env.internals("report").diag().text.includes("ip=9.9.9.9"));
    assert.equal(env.storage.detectedIp, "9.9.9.9");
    assert.equal(env.storage.detectedDial, 65);
    env.close();
  });
  test("feature requests do not include diagnostics", async () => {
    const env = await boot();
    const r = env.internals("report");
    const radio = env.document.querySelector('#types input[value="feature"]');
    radio.checked = true;
    radio.dispatchEvent(new env.window.Event("change"));
    assert.equal(r.includeDiag(), false);
    assert.equal(env.document.getElementById("diagBox").style.display, "none");
    env.close();
  });
  test("submit validates description and contact before sending", async () => {
    const env = await boot();
    const r = env.internals("report");
    const form = env.document.getElementById("form");
    form.dispatchEvent(new env.window.Event("submit", { cancelable: true }));
    assert.equal(env.document.getElementById("descErr").textContent, r.t ? r.t("reportDescRequired") : env.document.getElementById("descErr").textContent);
    assert.notEqual(env.document.getElementById("descErr").textContent, "");
    env.document.getElementById("desc").value = "it broke";
    env.document.getElementById("contact").value = "not-an-email";
    form.dispatchEvent(new env.window.Event("submit", { cancelable: true }));
    assert.notEqual(env.document.getElementById("contactErr").textContent, "");
    assert.equal(env.fetchCalls.some((c) => c.url.endsWith("/v1/report")), false);
    env.close();
  });
  test("the preview hides the CDN host while the submitted report keeps it", async () => {
    const host = base.cfg.cdnHost;
    const env = await boot({ cdnHost: host }, { session: {
      journal: [{ t: Date.now(), k: "net.http", d: { status: 403, host: "upos-sz-mirror08ct" } }],
    } });
    const preview = env.document.getElementById("diagPre").textContent;
    assert.match(preview, /status=403/);
    assert.doesNotMatch(preview, /upos-sz-mirror08ct/);
    env.fetchHandler = (url, init) => {
      if (url.endsWith("/v1/report")) {
        const body = JSON.parse(init.body);
        assert.equal(body.type, "bug");
        assert.equal(body.includeDiag, true);
        assert.ok(JSON.stringify(body).includes(host));
        assert.equal(init.headers["X-BCS-Token"].length > 0, true);
        return { status: 200, json: () => Promise.resolve({ ok: true, issueUrl: "https://gh/issues/12", issueNumber: 12 }) };
      }
      throw new TypeError("Failed to fetch");
    };
    env.document.getElementById("desc").value = "it broke";
    env.document.getElementById("form").dispatchEvent(new env.window.Event("submit", { cancelable: true }));
    await env.settle(20);
    assert.equal(env.storage.reportHistory.length, 1);
    assert.equal(env.storage.reportHistory[0].n, 12);
    assert.equal(env.document.getElementById("result").style.display, "block");
    assert.equal(env.document.getElementById("resultLink").textContent, "https://gh/issues/12");
    env.close();
  });
  test("network failure shows the copy fallback", async () => {
    const env = await boot();
    env.document.getElementById("desc").value = "it broke";
    env.document.getElementById("form").dispatchEvent(new env.window.Event("submit", { cancelable: true }));
    await env.settle(20);
    assert.equal(env.document.getElementById("result").className, "result fail");
    assert.equal(env.document.getElementById("copyBtn").style.display, "");
    assert.equal(env.internals("report").errText("rate_limited"), env.chrome.i18n.getMessage("reportErrRateLimited"));
    env.close();
  });
  test("detectBrowser from UA", async () => {
    const env = await boot();
    assert.equal(env.internals("report").detectBrowser(), "safari", "jsdom UA has none of the markers");
    env.close();
  });
});

// ---- v2（功能開關 account_login 開著）：POST /v2/reports ----
describe("report v2 (account_login on)", () => {
  const PROD = "https://api.biboost.app";
  const V2 = PROD + "/v2/reports";
  let key;
  before(async () => { key = await testKey(); });
  // features：存進 storage 的已驗章開關（null＝沒有快取＝預設，account_login 關著）。回報頁不問 API，只讀快取
  async function bootV2({ features = { account_login: { enabled: true } }, storage = {}, respond } = {}) {
    const st = { detectedIp: "1.1.1.1", detectedIsp: "ISP", zoneCheckedAt: Date.now(), ...storage };
    if (features) st.featureFlags = { api: PROD, jws: await signJws({ iat: 1, features }, key.priv, "t1") };
    const env = createEnv({ htmlFile: "report.html", url: "chrome-extension://bcs-test/report.html", storage: st });
    const calls = [];
    env.fetchHandler = (url, init) => {
      if (url.startsWith(PROD + "/v1/report") || url.startsWith(V2)) {
        calls.push({ url, headers: { ...init.headers }, body: JSON.parse(init.body) });
        return respond(url, init, calls.length);
      }
      throw new TypeError("Failed to fetch");
    };
    ["theme.js", "i18n.js", "common.js", "features.js"].forEach((f) => env.load(f));
    env.window.BBFeatures.PUBLIC_KEYS.t1 = key.pub;
    ["cdn-list.js", "report.js"].forEach((f) => env.load(f));
    await env.settle(20);
    return { env, calls };
  }
  const json = (status, body) => ({ status, json: () => Promise.resolve(body) });
  async function submit(env, text = "it broke") {
    env.document.getElementById("desc").value = text;
    env.document.getElementById("form").dispatchEvent(new env.window.Event("submit", { cancelable: true }));
    await env.settle(40);
  }
  const msg = (env, k) => env.chrome.i18n.getMessage(k);

  test("signed in to production: sends the token and the report token, stores { id, url, t, type, v: 2 }, links to the account page", async () => {
    const url = "https://biboost.app/en/account/reports?id=r_20261215_abc123";
    const { env, calls } = await bootV2({
      storage: { cloudAccount: { api: PROD, token: "tok", email: "a@b.c" } },
      respond: () => json(200, { ok: true, id: "r_20261215_abc123", url })
    });
    await submit(env);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, V2);
    assert.equal(calls[0].headers.Authorization, "Bearer tok");
    assert.ok(calls[0].headers["X-BCS-Token"]);
    assert.equal(calls[0].headers["Content-Type"], "application/json");
    assert.equal(calls[0].body.type, "bug");
    assert.equal(calls[0].body.description, "it broke");
    assert.equal(calls[0].body.includeDiag, true);
    const rec = env.storage.reportHistory[0];
    assert.deepEqual({ ...rec, t: typeof rec.t }, { id: "r_20261215_abc123", url, t: "number", type: "bug", v: 2 });
    assert.equal(env.document.getElementById("result").className, "result ok");
    assert.equal(env.document.getElementById("resultText").textContent, msg(env, "reportDoneAccount"));
    assert.equal(env.document.getElementById("resultLink").textContent, url);
    env.close();
  });

  test("signed out: no Authorization, url null → shows the id with the 'received' message and no link", async () => {
    const { env, calls } = await bootV2({ respond: () => json(200, { id: "r_20261215_ffff00", url: null }) });
    await submit(env);
    assert.equal(calls[0].url, V2);
    assert.equal("Authorization" in calls[0].headers, false);
    assert.ok(calls[0].headers["X-BCS-Token"]);
    assert.equal(env.storage.reportHistory[0].url, null);
    assert.equal(env.storage.reportHistory[0].id, "r_20261215_ffff00");
    assert.equal(env.document.getElementById("resultText").textContent, msg(env, "reportDoneNoIssue") + "  (r_20261215_ffff00)");
    assert.equal(env.document.getElementById("resultLink").textContent, "");
    env.close();
  });

  test("a staging sign-in (dev build) is not sent to production", async () => {
    const { env, calls } = await bootV2({
      storage: { cloudAccount: { api: "https://api-staging.biboost.app", token: "stg", email: "a@b.c" } },
      respond: () => json(200, { id: "r_1_a", url: null })
    });
    await submit(env);
    assert.equal("Authorization" in calls[0].headers, false);
    env.close();
  });

  test("the server rejects the sign-in (401) → sent once more without the token", async () => {
    const { env, calls } = await bootV2({
      storage: { cloudAccount: { api: PROD, token: "old", email: "a@b.c" } },
      respond: (url, init, n) => n === 1 ? json(401, { error: "bad_token" }) : json(200, { id: "r_1_b", url: null })
    });
    await submit(env);
    assert.equal(calls.length, 2);
    assert.equal(calls[0].headers.Authorization, "Bearer old");
    assert.equal("Authorization" in calls[1].headers, false);
    assert.equal(env.storage.reportHistory[0].id, "r_1_b");
    env.close();
  });

  test("errors (not deployed yet, no id) keep the failure screen with the copy fallback", async () => {
    const { env } = await bootV2({ respond: () => ({ status: 404, json: () => Promise.reject(new SyntaxError("Unexpected token <")) }) });
    await submit(env);
    assert.equal(env.document.getElementById("result").className, "result fail");
    assert.match(env.document.getElementById("resultTitle").textContent, /http-404/);
    assert.equal(env.document.getElementById("copyBtn").style.display, "");
    assert.equal(env.storage.reportHistory, undefined);
    env.close();
  });

  test("account_login off: still v1, exactly as before (text/plain, no Authorization)", async () => {
    const { env, calls } = await bootV2({
      features: null,
      storage: { cloudAccount: { api: PROD, token: "tok", email: "a@b.c" } },
      respond: () => json(200, { ok: true, issueUrl: "https://gh/issues/40", issueNumber: 40 })
    });
    await submit(env);
    assert.equal(calls[0].url, PROD + "/v1/report");
    assert.deepEqual(Object.keys(calls[0].headers).sort(), ["Content-Type", "X-BCS-Token"]);
    assert.equal(calls[0].headers["Content-Type"], "text/plain");
    assert.deepEqual(Object.keys(env.storage.reportHistory[0]).sort(), ["n", "t", "type", "url"]);
    env.close();
  });

  test("helpers: v2Record, historyKey (v2 by id, v1 by url), prodAccount", async () => {
    const { env } = await bootV2({ respond: () => json(500, {}) });
    const r = env.internals("report");
    assert.deepEqual(JSON.parse(JSON.stringify(r.v2Record(201, { id: "r_x", url: "https://biboost.app/x" }, "feature", 5))), { id: "r_x", url: "https://biboost.app/x", t: 5, type: "feature", v: 2 });
    assert.equal(r.v2Record(200, { id: "r_x", url: "javascript:alert(1)" }, "bug", 1).url, null, "only https links are kept");
    assert.throws(() => r.v2Record(200, { url: null }, "bug", 1), /http-200/);
    assert.throws(() => r.v2Record(200, { ok: false, error: "rate_limited", id: "r_x" }, "bug", 1), /rate_limited/);
    assert.throws(() => r.v2Record(409, { error: "bad" }, "bug", 1), /bad/);
    assert.equal(r.historyKey({ v: 2, id: "r_x", url: null }), "r_x");
    assert.equal(r.historyKey({ n: 3, url: "https://gh/3" }), "https://gh/3");
    assert.equal(r.prodAccount({ cloudAccount: { api: "https://api.biboost.app", token: "t" } }).token, "t");
    assert.equal(r.prodAccount({ cloudAccount: { api: "https://api.biboost.app" } }), null);
    assert.equal(r.prodAccount({}), null);
    env.close();
  });

  test("two v2 reports sent while signed out (url null) are both kept", async () => {
    let n = 0;
    const { env } = await bootV2({ respond: () => json(200, { id: "r_1_" + (++n), url: null }) });
    await submit(env);
    env.document.getElementById("form").style.display = "";
    env.document.getElementById("submitBtn").disabled = false;
    await submit(env, "again");
    assert.deepEqual(env.storage.reportHistory.map((r) => r.id), ["r_1_1", "r_1_2"]);
    env.close();
  });
});

after(closeAll);
