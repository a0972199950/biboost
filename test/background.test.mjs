import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createEnv, plain, closeAll, testKey, CDN_FIXTURE, cdnNodesOf, signCdnList, cdnListStorage } from "./helpers/load.mjs";
import { signJws } from "../scripts/lib/jws.mjs";

const A = "upos-sz-mirror08ct.bilivideo.com";
const C = "upos-sz-estgcos.bilivideo.com";
function boot(storage, extra) {
  const env = createEnv({ url: "chrome-extension://bcs-test/background.js", storage, ...extra });
  env.load("cdn-list.js").load("features.js").load("cloud.js").load("background.js");
  return env;
}

test("the extension popup opens an account window, with a tab fallback, closing every open account page first", async () => {
  const env = createEnv({ url: "chrome-extension://bcs-test/background.js" });
  let onMessage;
  env.chrome.runtime.onMessage.addListener = (fn) => { onMessage = fn; };
  env.load("cdn-list.js").load("features.js").load("cloud.js").load("background.js");
  const message = { type: "CDN_SWITCHER_OPEN_ACCOUNT" };
  const popup = { url: env.chrome.runtime.getURL("popup.html") };
  const url = env.chrome.runtime.getURL("account.html");
  let open = [];
  const removed = [];
  env.chrome.tabs.query = (q, cb) => cb(open);
  env.chrome.tabs.remove = (ids, cb) => { removed.push(...ids); cb(); };
  onMessage(message, { url: "https://www.bilibili.com/" }, () => assert.fail("unexpected reply"));
  await env.settle();
  assert.equal(env.createdTabs.length, 0);
  onMessage(message, popup, (reply) => assert.equal(reply.ok, true));
  await env.settle();
  assert.equal(env.createdTabs[0].url, url);
  assert.deepEqual(removed, []);
  env.chrome.windows = { create: (opts, cb) => {
    assert.deepEqual(plain(opts), { url, type: "popup", width: 480, height: 680, focused: true });
    cb();
  } };
  open = [{ id: 7, url }, { id: 8, url: url + "#x" }, { id: 9, url: env.chrome.runtime.getURL("popup.html") }, { id: 10 }];
  onMessage(message, popup, (reply) => assert.equal(reply.ok, true));
  await env.settle();
  assert.deepEqual(removed, [7, 8], "only account pages are closed");
  assert.equal(env.createdTabs.length, 1);
  env.close();
});

test("other extension pages can ask for a tab of the account window; a malformed tab id is dropped", async () => {
  const env = createEnv({ url: "chrome-extension://bcs-test/background.js" });
  let onMessage;
  env.chrome.runtime.onMessage.addListener = (fn) => { onMessage = fn; };
  env.load("cdn-list.js").load("features.js").load("cloud.js").load("background.js");
  const url = env.chrome.runtime.getURL("account.html");
  const from = { url: env.chrome.runtime.getURL("auth.html") };
  onMessage({ type: "CDN_SWITCHER_OPEN_ACCOUNT", tab: "links" }, from, () => {});
  await env.settle();
  onMessage({ type: "CDN_SWITCHER_OPEN_ACCOUNT", tab: "a&continue=x" }, from, () => {});
  await env.settle();
  assert.deepEqual(env.createdTabs.map((t) => t.url), [url + "?tab=links", url]);
  env.close();
});

test("two account-window requests at once leave one window: the second waits and closes the first", async () => {
  const env = createEnv({ url: "chrome-extension://bcs-test/background.js" });
  let onMessage;
  env.chrome.runtime.onMessage.addListener = (fn) => { onMessage = fn; };
  env.load("cdn-list.js").load("features.js").load("cloud.js").load("background.js");
  const url = env.chrome.runtime.getURL("account.html");
  const open = [];
  let next = 100;
  env.chrome.tabs.query = (q, cb) => setTimeout(() => cb(open.slice()), 5);
  env.chrome.tabs.remove = (ids, cb) => { ids.forEach((id) => open.splice(open.findIndex((t) => t.id === id), 1)); cb(); };
  // 剛建立的分頁還在載入：url 是空的、網址在 pendingUrl
  env.chrome.windows = { create: (opts, cb) => setTimeout(() => { open.push({ id: next++, url: "", pendingUrl: opts.url }); cb(); }, 5) };
  const popup = { url: env.chrome.runtime.getURL("popup.html") };
  onMessage({ type: "CDN_SWITCHER_OPEN_ACCOUNT" }, popup, () => {});
  onMessage({ type: "CDN_SWITCHER_OPEN_ACCOUNT" }, popup, () => {});
  await env.settle(80);
  assert.deepEqual(open.map((t) => t.id), [101]);
  env.close();
});

describe("closing the sign-in / welcome window and opening the popup", () => {
  // Chrome 在 popup 已經開著時呼叫 openPopup 會失敗並把它關掉：popup 開著就只關視窗
  function setup(popupOpen) {
    const env = boot({}, { senderTab: { id: 9, windowId: 4 } });
    const opened = [], removed = [];
    env.chrome.runtime.getContexts = () => Promise.resolve(popupOpen ? [{ contextType: "POPUP" }] : []);
    env.chrome.action = { openPopup: (o) => { opened.push(o); return Promise.resolve(); } };
    env.chrome.windows = { getLastFocused: (q, cb) => cb({ id: 3 }), update: (id, p, cb) => cb && cb({ id }) };
    env.chrome.tabs.remove = (id, cb) => { removed.push(id); cb && cb(); };
    return { env, opened, removed };
  }
  for (const type of ["CDN_SWITCHER_WELCOME_DONE", "CDN_SWITCHER_LOGIN_DONE"]) {
    test(`${type}: the popup is not open → close the window and open the popup once`, async () => {
      const { env, opened, removed } = setup(false);
      env.chrome.runtime.sendMessage({ type });
      await env.settle(30);
      assert.deepEqual(removed, [9]);
      assert.deepEqual(plain(opened), [{ windowId: 3 }]);
      env.close();
    });
    test(`${type}: the popup is already open → only close the window, never call openPopup (it would close the popup)`, async () => {
      const { env, opened, removed } = setup(true);
      env.chrome.runtime.sendMessage({ type });
      await env.settle(30);
      assert.deepEqual(removed, [9]);
      assert.equal(opened.length, 0);
      env.close();
    });
  }
});

describe("onInstalled", () => {
  test("update: \"all countries\" users with the old empty test list get the OTHER list even when the node list did not change", async () => {
    const env = boot({ cdnMode: "list", cdnCountry: "ALL", autoSpeedHosts: [] });
    env.onInstalledListeners[0]({ reason: "update", previousVersion: "2.10.0" });
    await env.settle(80);
    assert.deepEqual(env.storage.autoSpeedHosts, cdnNodesOf("OTHER"));
    env.close();
  });
  test("update without a recorded version backfills installedVersion from previousVersion", () => {
    const env = boot({});
    env.onInstalledListeners[0]({ reason: "update", previousVersion: "1.4.0" });
    assert.equal(env.storage.installedVersion, "1.4.0");
    assert.ok(env.storage.updatedAt > 0);
    assert.equal("installedAt" in env.storage, false);
    env.close();
  });
  test("existing installedVersion is kept", () => {
    const env = boot({ installedVersion: "2.0.0" });
    env.onInstalledListeners[0]({ reason: "update", previousVersion: "1.4.0" });
    assert.equal(env.storage.installedVersion, "2.0.0");
    env.close();
  });
  test("fresh install records installedAt and arms the first-video optimization", () => {
    const env = boot({});
    env.onInstalledListeners[0]({ reason: "install" });
    assert.ok(env.storage.installedAt > 0);
    assert.equal(env.storage.installTestPending, true);
    assert.equal("installedVersion" in env.storage, false);
    env.close();
  });
  test("update: the old per-video auto test folds into autoFallback", () => {
    const env = boot({ autoSpeedSwitch: true, autoFallback: false });
    env.onInstalledListeners[0]({ reason: "update", previousVersion: "2.8.0" });
    assert.equal(env.storage.autoFallback, true, "they wanted automatic switching");
    assert.equal("autoSpeedSwitch" in env.storage, false);
    env.close();
    const env2 = boot({ autoFallback: false });
    env2.onInstalledListeners[0]({ reason: "update", previousVersion: "2.8.0" });
    assert.equal(env2.storage.autoFallback, false, "a user who turned it off stays off");
    env2.close();
  });
  test("update never arms it and drops the old per-country flag", () => {
    const env = boot({ autoTestPending: true });
    env.onInstalledListeners[0]({ reason: "update", previousVersion: "2.8.0" });
    assert.equal("installTestPending" in env.storage, false);
    assert.equal("autoTestPending" in env.storage, false);
    env.close();
  });
});

describe("country selection in the background", () => {
  const LIST = CDN_FIXTURE;
  const nodesOf = (code) => LIST.countries.find((c) => c.code === code).nodes;
  const ZONE_API = "https://api.bilibili.com/x/web-interface/zone";
  function withZone(storage, dial) {
    const env = boot(storage);
    env.fetchHandler = (url) => {
      if (url === ZONE_API && dial) return { ok: true, status: 200, json: () => Promise.resolve({ code: 0, data: { addr: "1.2.3.4", isp: "ISP", country: "X", country_code: String(dial) } }) };
      throw new TypeError("Failed to fetch");
    };
    return env;
  }
  const select = (env, reason) => env.internals("background").selectCountry(reason);
  test("install: detected country → its first node and its list, same as the popup's first run", async () => {
    const env = withZone({}, 65);
    await select(env, "install");
    assert.equal(env.storage.cdnCountry, "SG");
    assert.equal(env.storage.detectedCountry, "SG");
    assert.equal(env.storage.countryAutoDone, true);
    assert.equal(env.storage.cdnMode, "list");
    assert.equal(env.storage.cdnHost, nodesOf("SG")[0]);
    assert.deepEqual(env.storage.autoSpeedHosts, nodesOf("SG"));
    assert.equal(env.storage.detectedDial, 65, "zone fields stored like fetchZone");
    env.close();
  });
  test("install: country without a list → Other regions, no 'you are here' country", async () => {
    const env = withZone({}, 999);
    await select(env, "install");
    assert.equal(env.storage.cdnCountry, "OTHER");
    assert.equal(env.storage.detectedCountry, "");
    assert.equal(env.storage.cdnHost, nodesOf("OTHER")[0]);
    env.close();
  });
  test("install: zone lookup failed → Other regions so the first video has a list, but still undecided", async () => {
    const env = withZone({}, null);
    await select(env, "install");
    assert.equal(env.storage.cdnCountry, "OTHER");
    assert.deepEqual(env.storage.autoSpeedHosts, nodesOf("OTHER"));
    assert.equal("countryAutoDone" in env.storage, false, "retried later (bridge / popup)");
    env.close();
  });
  test("popup already chose (countryAutoDone) or custom list → untouched", async () => {
    const env = withZone({ countryAutoDone: true, cdnCountry: "JP", cdnHost: A }, 65);
    await select(env, "install");
    assert.equal(env.storage.cdnCountry, "JP");
    assert.equal(env.storage.cdnHost, A);
    env.close();
    const env2 = withZone({ cdnMode: "custom", cdnHost: C }, 65);
    await select(env2, "update");
    assert.equal(env2.storage.cdnHost, C);
    env2.close();
  });
  test("retry: only while the install optimization is still pending", async () => {
    const env = withZone({ installTestPending: true, cdnCountry: "OTHER", cdnHost: nodesOf("OTHER")[0] }, 886);
    await select(env, "retry");
    assert.equal(env.storage.cdnCountry, "TW");
    assert.equal(env.storage.cdnHost, nodesOf("TW")[0]);
    env.close();
    const env2 = withZone({ installTestPending: false, cdnHost: C }, 886);
    await select(env2, "retry");
    assert.equal(env2.storage.cdnHost, C, "the user picked a node meanwhile (flag cleared)");
    env2.close();
  });
  test("retry / update with the lookup failing again → nothing written", async () => {
    const env = withZone({ installTestPending: true }, null);
    await select(env, "retry");
    await select(env, "update");
    assert.equal("cdnHost" in env.storage, false);
    env.close();
  });
  test("update: never-chosen user (no cdnHost in storage) gets the country's default", async () => {
    const env = withZone({ cdnMode: "list" }, 81);
    await select(env, "update");
    assert.equal(env.storage.cdnCountry, "JP");
    assert.equal(env.storage.cdnHost, nodesOf("JP")[0]);
    assert.equal(env.storage.countryAutoDone, true);
    env.close();
  });
  test("update: a stored cdnHost was chosen by the user → untouched, even if it is the old default", async () => {
    const env = withZone({ cdnHost: A }, 81);
    await select(env, "update");
    assert.equal(env.storage.cdnHost, A);
    assert.equal("cdnCountry" in env.storage, false);
    env.close();
  });
  test("SELECT_COUNTRY message from bridge runs a retry", async () => {
    const env = withZone({ installTestPending: true }, 65);
    env.chrome.runtime.sendMessage({ type: "CDN_SWITCHER_SELECT_COUNTRY" });
    // 機器忙的時候固定等 50 ms 不夠（偶發失敗）：等到寫進去為止，最多 3 秒
    for (let i = 0; i < 300 && env.storage.cdnCountry === undefined; i++) await env.settle(10);
    assert.equal(env.storage.cdnCountry, "SG");
    env.close();
  });
});

describe("importCustomHosts", () => {
  test("only known cdn-list hosts, deduplicated, appended in order", async () => {
    const env = boot({ customHosts: ["x.custom.host"], cdnMode: "list", cdnHost: "x.custom.host" });
    const r = await env.internals("background").importCustomHosts([A, "evil.example", A, "backup", C, 42, "x.custom.host"]);
    assert.deepEqual(plain(r), { ok: true, added: 2, total: 3 });
    assert.deepEqual(env.storage.customHosts, ["x.custom.host", A, C]);
    assert.equal(env.storage.cdnHost, "x.custom.host", "list mode: current node untouched");
    env.close();
  });
  test("custom mode with an empty list switches to the first imported host", async () => {
    const env = boot({ customHosts: [], cdnMode: "custom", cdnHost: A });
    await env.internals("background").importCustomHosts([C]);
    assert.equal(env.storage.cdnHost, C);
    env.close();
  });
  test("custom mode with the current host still in the list keeps it", async () => {
    const env = boot({ customHosts: [A], cdnMode: "custom", cdnHost: A });
    await env.internals("background").importCustomHosts([C]);
    assert.equal(env.storage.cdnHost, A);
    env.close();
  });
  test("non-array input adds nothing", async () => {
    const env = boot({});
    const r = await env.internals("background").importCustomHosts("nope");
    assert.deepEqual(plain(r), { ok: true, added: 0, total: 0 });
    env.close();
  });
  test("reachable through the runtime message", async () => {
    const env = boot({});
    let resp;
    env.chrome.runtime.sendMessage({ type: "CDN_SWITCHER_IMPORT_CUSTOM", hosts: [A] }, (r) => { resp = r; });
    for (let i = 0; i < 300 && resp === undefined; i++) await env.settle(10); // 機器忙的時候固定等 10 ms 不夠（偶發失敗）
    assert.equal(env.storage.customHosts.length, 1);
    env.close();
  });
});

describe("diagnostic journal (storage.session)", () => {
  test("identical consecutive events merge into one row with a counter", async () => {
    const env = boot({});
    const bg = env.internals("background");
    const t = Date.now();
    await bg.appendJournal({ t, k: "net.http", tab: 1, d: { status: 403 } });
    await bg.appendJournal({ t: t + 10, k: "net.http", tab: 1, d: { status: 403 } });
    await bg.appendJournal({ t: t + 20, k: "net.http", tab: 2, d: { status: 403 } });
    await bg.appendJournal({ t: t + 30, k: "net.http", tab: 2, d: { status: 404 } });
    const j = env.sessionStorage.journal;
    assert.equal(j.length, 3);
    assert.equal(j[0].n, 2);
    assert.equal(j[0].until, t + 10);
    assert.equal(j[1].tab, 2);
    assert.equal(j[2].d.status, 404);
    env.close();
  });
  test("same event outside the merge window is a new row", async () => {
    const env = boot({});
    const bg = env.internals("background");
    const t = Date.now();
    await bg.appendJournal({ t: t - bg.MERGE_WINDOW_MS - 1000, k: "x", tab: 1, d: {} });
    await bg.appendJournal({ t, k: "x", tab: 1, d: {} });
    assert.equal(env.sessionStorage.journal.length, 2);
    env.close();
  });
  test("journal is capped and old rows pruned", async () => {
    const env = boot({});
    const bg = env.internals("background");
    const now = Date.now();
    await bg.appendJournal({ t: now - bg.DIAG_KEEP_MS - 1, k: "old", tab: 1, d: {} });
    for (let i = 0; i < bg.JOURNAL_MAX + 5; i++) await bg.appendJournal({ t: now + i, k: "k" + i, tab: 1, d: {} });
    const j = env.sessionStorage.journal;
    assert.equal(j.length, bg.JOURNAL_MAX);
    assert.equal(j.some((e) => e.k === "old"), false);
    assert.equal(j[j.length - 1].k, "k" + (bg.JOURNAL_MAX + 4));
    env.close();
  });
  test("samples are capped", async () => {
    const env = boot({});
    const bg = env.internals("background");
    for (let i = 0; i < bg.SAMPLES_MAX + 3; i++) await bg.appendSample({ t: Date.now(), spd: i });
    assert.equal(env.sessionStorage.samples.length, bg.SAMPLES_MAX);
    env.close();
  });
  test("snapshots are keyed by tab and expired ones dropped", async () => {
    const env = boot({});
    const bg = env.internals("background");
    await bg.putSnapshot(1, { t: Date.now() - bg.DIAG_KEEP_MS - 1, payload: {} });
    await bg.putSnapshot(2, { t: Date.now(), payload: {} });
    await bg.putSnapshot(3, { t: Date.now(), payload: {} });
    assert.deepEqual(Object.keys(env.sessionStorage.snaps).sort(), ["2", "3"]);
    env.close();
  });
  test("pruneOld uses `until` for merged rows", () => {
    const env = boot({});
    const bg = env.internals("background");
    const now = Date.now();
    const kept = bg.pruneOld([{ t: now - bg.DIAG_KEEP_MS - 5, until: now }, { t: now - bg.DIAG_KEEP_MS - 5 }, null], now);
    assert.equal(kept.length, 1);
    env.close();
  });
  test("runtime messages from a tab carry the sender's tab id", async () => {
    const env = boot({}, { senderTab: { id: 7 } });
    env.chrome.runtime.sendMessage({ type: "CDN_SWITCHER_JOURNAL", entry: { t: 1, k: "x", d: {} } }, () => {});
    env.chrome.runtime.sendMessage({ type: "CDN_SWITCHER_SAMPLE", row: { t: 1, spd: 1 } }, () => {});
    env.chrome.runtime.sendMessage({ type: "CDN_SWITCHER_SNAPSHOT", payload: { a: 1 }, url: "u" }, () => {});
    env.chrome.runtime.sendMessage({ type: "CDN_SWITCHER_JOURNAL", entry: { t: 1 } }, () => {}); // no k → ignored
    await env.settle();
    assert.equal(env.sessionStorage.journal.length, 1);
    assert.equal(env.sessionStorage.journal[0].tab, 7);
    assert.equal(env.sessionStorage.samples[0].tab, 7);
    assert.equal(env.sessionStorage.snaps["7"].url, "u");
    env.close();
  });
  test("opening windows falls back to tabs.create when chrome.windows is missing", () => {
    const env = boot({});
    env.chrome.runtime.sendMessage({ type: "CDN_SWITCHER_OPEN_ANNOUNCEMENT_WINDOW", id: 12 }, () => {});
    env.chrome.runtime.sendMessage({ type: "CDN_SWITCHER_OPEN_ANNOUNCEMENT_WINDOW", id: "x<script>" }, () => {});
    env.chrome.runtime.sendMessage({ type: "CDN_SWITCHER_OPEN_REPORT_WINDOW", tab: 3 }, () => {});
    assert.deepEqual(env.createdTabs.map((t) => t.url), [
      "chrome-extension://bcs-test/announcement.html?id=12",
      "chrome-extension://bcs-test/announcement.html",
      "chrome-extension://bcs-test/report.html?tab=3"
    ]);
    env.close();
  });
});

after(closeAll);

describe("node list from the server", () => {
  const ZONE_API = "https://api.bilibili.com/x/web-interface/zone";
  const LIST_API = "https://api.biboost.app/me/cdn-list?product=ext";
  const listReply = (v, jws) => ({ ok: true, status: 200, json: () => Promise.resolve({ v, jws }) });
  // listJws：伺服器上的清單（null＝連不上）；listStatus：非 200 的回應 { status, body }
  function bootList(storage, { listJws = null, v = 1, dial = 65, cdnList = false, listStatus = null } = {}) {
    const env = createEnv({ url: "chrome-extension://bcs-test/background.js", storage, cdnList });
    env.fetchHandler = (url) => {
      if (url === ZONE_API && dial) return { ok: true, status: 200, json: () => Promise.resolve({ code: 0, data: { addr: "1.2.3.4", isp: "ISP", country: "X", country_code: String(dial) } }) };
      if (listStatus && url === LIST_API) return { ok: false, status: listStatus.status, json: () => Promise.resolve(listStatus.body) };
      if (listJws && url === LIST_API) return listReply(v, listJws);
      throw new TypeError("Failed to fetch");
    };
    env.load("cdn-list.js").load("features.js").load("cloud.js").load("background.js");
    return env;
  }
  test("install while offline: nothing selected, retry alarm armed; the alarm later gets the list and selects the country", async () => {
    const env = bootList({});
    env.onInstalledListeners[0]({ reason: "install" });
    await env.settle(50);
    assert.equal("cdnHost" in env.storage, false);
    assert.equal(env.storage.cdnListPending, "install");
    assert.ok(env.alarms.cdnListRetry, "retry alarm");
    assert.equal(env.alarms.cdnListRetry.periodInMinutes, 1);
    // 網路恢復
    const jws = await signCdnList();
    env.fetchHandler = ((orig) => (url) => {
      if (url === LIST_API) return listReply(1, jws);
      return orig(url);
    })(env.fetchHandler);
    env.onAlarmListeners.forEach((fn) => fn({ name: "cdnListRetry" }));
    await env.settle(80);
    assert.equal(env.storage.cdnCountry, "SG");
    assert.equal(env.storage.cdnHost, cdnNodesOf("SG")[0]);
    assert.equal("cdnListPending" in env.storage, false);
    assert.equal("cdnListRetry" in env.alarms, false, "alarm cleared");
    env.close();
  });
  test("install online: list first, then the country", async () => {
    const env = bootList({}, { listJws: await signCdnList() });
    env.onInstalledListeners[0]({ reason: "install" });
    await env.settle(80);
    assert.equal(env.storage.cdnList.v, 1);
    assert.equal(env.storage.cdnHost, cdnNodesOf("SG")[0]);
    assert.equal("cdnListRetry" in env.alarms, false);
    env.close();
  });
  test("update without a list yet keeps the user's node and waits", async () => {
    const env = bootList({ cdnHost: "test-tw-02.bilivideo.com", cdnCountry: "TW", cdnMode: "list" });
    env.onInstalledListeners[0]({ reason: "update", previousVersion: "2.9.0" });
    await env.settle(50);
    assert.equal(env.storage.cdnHost, "test-tw-02.bilivideo.com");
    assert.equal(env.storage.cdnListPending, "update");
    assert.ok(env.alarms.cdnListRetry);
    env.close();
  });
  test("a new list refreshes autoSpeedHosts for country-list users (\"all countries\" gets the OTHER list); the current node stays", async () => {
    const d = JSON.parse(JSON.stringify(CDN_FIXTURE));
    d.countries.find((c) => c.code === "TW").nodes = ["test-tw-03.bilivideo.com", "test-tw-01.bilivideo.com"];
    const jws = await signCdnList(d, 2);
    const cases = [
      [{ cdnMode: "list", cdnCountry: "TW", cdnHost: "test-tw-02.bilivideo.com", autoSpeedHosts: ["old"] }, ["test-tw-03.bilivideo.com", "test-tw-01.bilivideo.com"]],
      [{ cdnMode: "list", cdnCountry: "ALL", autoSpeedHosts: [] }, d.countries.find((c) => c.code === "OTHER").nodes],
      [{ cdnMode: "custom", cdnCountry: "TW", autoSpeedHosts: ["mine.bilivideo.com"] }, ["mine.bilivideo.com"]],
    ];
    for (const [storage, expected] of cases) {
      const env = bootList({ ...cdnListStorage({ checkedAt: 0 }), ...storage }, { listJws: jws, v: 2 });
      env.chrome.runtime.sendMessage({ type: "CDN_SWITCHER_CDN_LIST" });
      await env.settle(80);
      assert.equal(env.storage.cdnList.v, 2);
      assert.deepEqual(env.storage.autoSpeedHosts, expected, JSON.stringify(storage));
      if (storage.cdnHost) assert.equal(env.storage.cdnHost, storage.cdnHost);
      env.close();
    }
  });
  test("no list: refresh fails and arms the retry; importCustomHosts refuses", async () => {
    const env = bootList({});
    const resp = await env.internals("background").refreshList(true);
    assert.equal(resp.ok, false);
    assert.ok(env.alarms.cdnListRetry);
    const r = await env.internals("background").importCustomHosts(["upos-sz-mirror08ct.bilivideo.com"]);
    assert.equal(r.ok, false);
    env.close();
  });
  test("browser startup without a list retries right away", async () => {
    const env = bootList({}, { listJws: await signCdnList() });
    env.onStartupListeners[0]();
    await env.settle(80);
    assert.equal(env.storage.cdnList.v, 1);
    env.close();
  });
  test("signed in: the background asks with the account token", async () => {
    const env = bootList({ cloudAccount: { api: "https://api.biboost.app", token: "tok-bg", email: "someone@example.com" } }, { listJws: await signCdnList() });
    await env.internals("background").refreshList(true);
    const call = env.fetchCalls.find((c) => c.url === LIST_API);
    assert.equal(call.init.headers.Authorization, "Bearer tok-bg");
    assert.equal(env.storage.cdnList.v, 1);
    env.close();
  });
  test("403 node_access_required removes the local list and asks again only every 6 hours, not every minute", async () => {
    const env = bootList(cdnListStorage({ checkedAt: 0 }), { listStatus: { status: 403, body: { error: "node_access_required" } } });
    const r = await env.internals("background").refreshList(true);
    assert.equal(r.ok, false);
    assert.equal("cdnList" in env.storage, false);
    assert.equal("cdnListMeta" in env.storage, false);
    assert.equal(env.alarms.cdnListRetry.periodInMinutes, 360);
    env.close();
  });
  test("without a list, signing in or a new access token asks for the list right away", async () => {
    const env = bootList({}, { listStatus: { status: 403, body: { error: "node_access_required" } } });
    await env.internals("background").refreshList(true);
    const asked = () => env.fetchCalls.filter((c) => c.url === LIST_API).length;
    assert.equal(asked(), 1);
    const jws = await signCdnList();
    env.fetchHandler = (url) => { if (url === LIST_API) return listReply(1, jws); throw new TypeError("Failed to fetch"); };
    await new Promise((r) => env.chrome.storage.local.set({ cloudAccount: { api: "https://api.biboost.app", token: "tok-new", email: "a@example.com" } }, r));
    await env.settle(80);
    assert.equal(asked(), 2);
    assert.equal(env.storage.cdnList.v, 1);
    assert.equal("cdnListRetry" in env.alarms, false);
    // 有清單之後，憑證再變也不會多問
    await new Promise((r) => env.chrome.storage.local.set({ membership: { api: "https://api.biboost.app", token: "x" } }, r));
    await env.settle(50);
    assert.equal(asked(), 2);
    env.close();
  });
  test("401 without a token (not signed in) removes the local list like 403 and marks it denied", async () => {
    const env = bootList(cdnListStorage({ checkedAt: 0 }), { listStatus: { status: 401, body: { error: "no_token" } } });
    const r = await env.internals("background").refreshList(true);
    const call = env.fetchCalls.find((c) => c.url === LIST_API);
    assert.equal(call.init.headers.Authorization, undefined);
    assert.equal(r.ok, false);
    assert.equal(r.denied, true);
    assert.equal("cdnList" in env.storage, false);
    assert.equal("cdnListMeta" in env.storage, false);
    assert.ok(env.storage.cdnListDenied);
    assert.equal(env.alarms.cdnListRetry.periodInMinutes, 360);
    env.close();
  });
  test("401 with a token keeps the list whatever the error code says", async () => {
    const before = cdnListStorage({ checkedAt: 0 });
    const env = bootList({ ...before, cloudAccount: { api: "https://api.biboost.app", token: "tok-bg", email: "someone@example.com" } }, { listStatus: { status: 401, body: { error: "no_token" } } });
    const r = await env.internals("background").refreshList(true);
    assert.equal(r.ok, true);
    assert.deepEqual(env.storage.cdnList, before.cdnList);
    assert.equal("cdnListDenied" in env.storage, false);
    env.close();
  });
  test("401 session_expired clears the sign-in but keeps the list", async () => {
    const before = cdnListStorage({ checkedAt: 0 });
    const env = bootList({ ...before, cloudAccount: { api: "https://api.biboost.app", token: "tok-bg", email: "someone@example.com" } }, { listStatus: { status: 401, body: { error: "session_expired" } } });
    const r = await env.internals("background").refreshList(true);
    assert.equal(r.ok, true);
    assert.deepEqual(env.storage.cdnList, before.cdnList);
    assert.equal("cloudAccount" in env.storage, false);
    assert.equal(env.storage.cloudSignedOut.reason, "expired");
    env.close();
  });
});

describe("cloud backup in the background", () => {
  const FEATURES_API = "https://api.biboost.app/v1/features";
  async function bootWith(features) {
    const key = await testKey();
    const jws = features && await signJws({ iat: 1, features }, key.priv, "t1");
    const env = createEnv({ url: "chrome-extension://bcs-test/background.js", storage: {} });
    env.fetchHandler = (url) => {
      if (url === FEATURES_API && jws) return { ok: true, status: 200, json: () => Promise.resolve({ ok: true, jws }) };
      throw new TypeError("Failed to fetch");
    };
    env.load("cdn-list.js").load("features.js");
    env.window.BBFeatures.PUBLIC_KEYS.t1 = key.pub;
    env.load("cloud.js").load("background.js");
    return env;
  }
  test("fresh install always opens the welcome page (the sign-in / cloud part checks the switches itself)", async () => {
    const off = await bootWith(null);
    off.onInstalledListeners[0]({ reason: "install" });
    await off.settle(60);
    assert.ok(off.createdTabs.some((t) => t.url === "chrome-extension://bcs-test/welcome.html"));
    off.close();
    const on = await bootWith({ account_login: { enabled: true }, cloud_sync: { enabled: true } });
    on.onInstalledListeners[0]({ reason: "install" });
    await on.settle(60);
    assert.ok(on.createdTabs.some((t) => t.url === "chrome-extension://bcs-test/welcome.html"));
    on.close();
  });
  test("updates never open the welcome page", async () => {
    const env = await bootWith({ cloud_sync: { enabled: true } });
    env.onInstalledListeners[0]({ reason: "update", previousVersion: "2.9.0" });
    await env.settle(60);
    assert.equal(env.createdTabs.length, 0);
    env.close();
  });
});

// ---- 新舊版首頁（實驗性）：改 B 站的 user_site／default_sites cookie ----
describe("home version switch (cookies)", () => {
  const DS_OLD = "%5B%22CN%22%2C%22OVERSEAS%22%5D";
  const DS_NEW = "%5B%22OVERSEAS%22%5D";
  function bootHv(storage, extra) {
    const env = createEnv({ url: "chrome-extension://bcs-test/background.js", storage, ...extra });
    // the harness's sendMessage only answers synchronously; keep the listener so ask() can wait for sendResponse
    env.msgListeners = [];
    const add = env.chrome.runtime.onMessage.addListener;
    env.chrome.runtime.onMessage.addListener = (fn) => { env.msgListeners.push(fn); add(fn); };
    env.load("cdn-list.js").load("features.js").load("cloud.js").load("background.js");
    return env;
  }
  const ask = (env, msg) => new Promise((resolve) => {
    for (const fn of env.msgListeners) if (fn(msg, {}, resolve) === true) return;
    resolve(undefined);
  });
  const GET = { type: "CDN_SWITCHER_HOME_VERSION_GET" };
  const SET = (version) => ({ type: "CDN_SWITCHER_HOME_VERSION_SET", version });

  test("hvDerive: which cookie combination means old or new", () => {
    const env = bootHv({});
    const { hvDerive } = env.internals("background");
    assert.equal(hvDerive("CN", DS_OLD), "old");
    assert.equal(hvDerive("OVERSEAS", DS_OLD), "old", "an account that may use CN stays on the old site");
    assert.equal(hvDerive("CN", DS_NEW), "new", "the account list wins over user_site");
    assert.equal(hvDerive("OVERSEAS", DS_NEW), "new");
    assert.equal(hvDerive("CN", null), "old");
    assert.equal(hvDerive("OVERSEAS", null), "new");
    assert.equal(hvDerive(null, null), null);
    assert.equal(hvDerive("CN", "not json"), "old", "unreadable list falls back to user_site");
    assert.equal(hvDerive("CN", "%5B%5D"), "old", "empty list falls back to user_site");
    assert.equal(hvDerive("XX", null), null);
    env.close();
  });

  test("GET with nothing chosen and no cookies: supported, no preference, state unknown", async () => {
    const env = bootHv({}, { cookies: {} });
    assert.deepEqual(plain(await ask(env, GET)), { ok: true, supported: true, pref: null, state: null, off: false });
    assert.deepEqual(env.cookieSets, [], "never touches the cookies on its own");
    env.close();
  });

  test("GET reports the state the current cookies mean", async () => {
    const env = bootHv({}, { cookies: { user_site: "CN", default_sites: DS_OLD } });
    const r = await ask(env, GET);
    assert.equal(r.state, "old");
    assert.equal(r.pref, null);
    env.close();
  });

  test("SET old writes exactly the two cookies and remembers the choice", async () => {
    const env = bootHv({}, { cookies: { user_site: "OVERSEAS", default_sites: DS_NEW } });
    const before = Date.now() / 1000;
    const r = await ask(env, SET("old"));
    assert.deepEqual(plain(r), { ok: true, pref: "old", state: "old" });
    assert.equal(env.cookieJar.user_site, "CN");
    assert.equal(env.cookieJar.default_sites, DS_OLD);
    assert.equal(env.storage.homeVersion, "old");
    assert.equal(env.cookieSets.length, 2);
    for (const c of env.cookieSets) {
      assert.equal(c.url, "https://www.bilibili.com/");
      assert.equal(c.domain, ".bilibili.com");
      assert.equal(c.path, "/");
      assert.equal(c.sameSite, "lax");
    }
    const us = env.cookieSets.find((c) => c.name === "user_site");
    const ds = env.cookieSets.find((c) => c.name === "default_sites");
    assert.ok(Math.abs(us.expirationDate - (before + 365 * 86400)) < 5, "user_site lives a year, like the one bilibili writes");
    assert.ok(Math.abs(ds.expirationDate - (before + 180 * 86400)) < 5, "default_sites lives 180 days, like the one bilibili writes");
    env.close();
  });

  test("SET new writes the overseas pair", async () => {
    const env = bootHv({}, { cookies: { user_site: "CN", default_sites: DS_OLD } });
    const r = await ask(env, SET("new"));
    assert.deepEqual(plain(r), { ok: true, pref: "new", state: "new" });
    assert.equal(env.cookieJar.user_site, "OVERSEAS");
    assert.equal(env.cookieJar.default_sites, DS_NEW);
    assert.equal(env.storage.homeVersion, "new");
    env.close();
  });

  test("SET with a bad value changes nothing", async () => {
    const env = bootHv({}, { cookies: { user_site: "CN" } });
    for (const v of ["", "OLD", "both", null, undefined, 1]) {
      const r = await ask(env, SET(v));
      assert.equal(r.ok, false);
    }
    assert.deepEqual(env.cookieSets, []);
    assert.equal("homeVersion" in env.storage, false);
    env.close();
  });

  test("browser without the cookies API: GET says unsupported, SET fails cleanly", async () => {
    const env = bootHv({});
    assert.equal(env.chrome.cookies, undefined);
    const g = await ask(env, GET);
    assert.equal(g.ok, true);
    assert.equal(g.supported, false);
    const s = await ask(env, SET("old"));
    assert.equal(s.ok, false);
    assert.equal("homeVersion" in env.storage, false);
    env.close();
  });

  test("a cookie write that fails is reported and the choice is not remembered", async () => {
    const env = bootHv({}, { cookies: {}, cookieSetFails: true });
    const r = await ask(env, SET("old"));
    assert.equal(r.ok, false);
    assert.equal("homeVersion" in env.storage, false);
    env.close();
  });

  test("bilibili rewriting the cookies is put back once the user has chosen", async () => {
    const env = bootHv({ homeVersion: "old" }, { cookies: { user_site: "CN", default_sites: DS_OLD } });
    const { HV_ENFORCE_DELAY_MS } = env.internals("background");
    env.cookieJar.default_sites = DS_NEW; // e.g. the account got moved to the overseas site
    env.cookieChangedListeners.forEach((fn) => fn({ cookie: { name: "default_sites", domain: ".bilibili.com", value: DS_NEW }, removed: false, cause: "explicit" }));
    await env.settle(HV_ENFORCE_DELAY_MS + 150);
    assert.equal(env.cookieJar.default_sites, DS_OLD);
    assert.equal(env.cookieJar.user_site, "CN");
    env.close();
  });

  test("without a choice the cookies are never touched, whatever bilibili does", async () => {
    const env = bootHv({}, { cookies: { user_site: "OVERSEAS", default_sites: DS_NEW } });
    const { HV_ENFORCE_DELAY_MS } = env.internals("background");
    env.cookieChangedListeners.forEach((fn) => fn({ cookie: { name: "user_site", domain: ".bilibili.com", value: "OVERSEAS" }, removed: false }));
    await env.settle(HV_ENFORCE_DELAY_MS + 150);
    assert.deepEqual(env.cookieSets, []);
    env.close();
  });

  test("unrelated cookies, removals and other domains are ignored", async () => {
    const env = bootHv({ homeVersion: "old" }, { cookies: { user_site: "OVERSEAS", default_sites: DS_NEW } });
    const { HV_ENFORCE_DELAY_MS } = env.internals("background");
    const fire = (e) => env.cookieChangedListeners.forEach((fn) => fn(e));
    fire({ cookie: { name: "SESSDATA", domain: ".bilibili.com" }, removed: false });
    fire({ cookie: { name: "user_site", domain: ".bilibili.com" }, removed: true });
    fire({ cookie: { name: "user_site", domain: ".example.com" }, removed: false });
    await env.settle(HV_ENFORCE_DELAY_MS + 150);
    assert.deepEqual(env.cookieSets, []);
    env.close();
  });

  test("its own writes do not trigger another round (no loop)", async () => {
    const env = bootHv({}, { cookies: {} });
    const { HV_ENFORCE_DELAY_MS } = env.internals("background");
    await ask(env, SET("old"));
    await env.settle(HV_ENFORCE_DELAY_MS + 250);
    assert.equal(env.cookieSets.length, 2, "exactly the two writes of the switch itself");
    env.close();
  });

  test("opening the popup (GET) repairs cookies that no longer match the choice", async () => {
    const env = bootHv({ homeVersion: "new" }, { cookies: { user_site: "CN", default_sites: DS_OLD } });
    const r = await ask(env, GET);
    assert.equal(r.pref, "new");
    assert.equal(r.state, "new");
    assert.equal(env.cookieJar.default_sites, DS_NEW);
    env.close();
  });

  // ---- 總開關（storage 的 enabled）關著：不補寫；關掉的當下清掉兩個 cookie；打開時補一次 ----
  const setEnabled = (env, on) => new Promise((r) => env.chrome.storage.local.set({ enabled: on }, r));

  test("master off: bilibili rewriting the cookies is left alone", async () => {
    const env = bootHv({ homeVersion: "old", enabled: false }, { cookies: { user_site: "CN", default_sites: DS_OLD } });
    const { HV_ENFORCE_DELAY_MS } = env.internals("background");
    env.cookieJar.default_sites = DS_NEW;
    env.cookieChangedListeners.forEach((fn) => fn({ cookie: { name: "default_sites", domain: ".bilibili.com", value: DS_NEW }, removed: false }));
    await env.settle(HV_ENFORCE_DELAY_MS + 150);
    assert.deepEqual(env.cookieSets, []);
    env.close();
  });

  test("master off: opening the popup (GET) does not repair, and says it is off", async () => {
    const env = bootHv({ homeVersion: "new", enabled: false }, { cookies: { user_site: "CN", default_sites: DS_OLD } });
    const r = await ask(env, GET);
    assert.deepEqual(plain(r), { ok: true, supported: true, pref: "new", state: "old", off: true });
    assert.deepEqual(env.cookieSets, []);
    env.close();
  });

  test("master off: SET only remembers the choice", async () => {
    const env = bootHv({ enabled: false }, { cookies: { user_site: "OVERSEAS", default_sites: DS_NEW } });
    const r = await ask(env, SET("old"));
    assert.deepEqual(plain(r), { ok: true, pref: "old", state: "new", off: true });
    assert.equal(env.storage.homeVersion, "old");
    assert.deepEqual(env.cookieSets, []);
    env.close();
  });

  test("turning the master switch off clears both cookies when a version was chosen", async () => {
    const env = bootHv({ homeVersion: "old", enabled: true }, { cookies: { user_site: "CN", default_sites: DS_OLD, SESSDATA: "x" } });
    await setEnabled(env, false);
    await env.settle(50);
    assert.deepEqual(env.cookieRemoves.map((c) => c.name).sort(), ["default_sites", "user_site"]);
    for (const c of env.cookieRemoves) assert.equal(c.url, "https://www.bilibili.com/");
    assert.equal(env.cookieJar.SESSDATA, "x");
    assert.equal(env.storage.homeVersion, "old", "the choice is kept for when it is turned back on");
    assert.deepEqual(env.cookieSets, []);
    env.close();
  });

  test("membership lock behaves like the master switch: losing access clears the chosen version once, regaining it writes it back", async () => {
    let ok = true, onAccess;
    const env = createEnv({ url: "chrome-extension://bcs-test/background.js", storage: { homeVersion: "old", enabled: true },
      cookies: { user_site: "CN", default_sites: DS_OLD, SESSDATA: "x" } });
    env.window.BBMembership = { attachBackground: (fn) => { onAccess = fn; }, masterAccess: async () => ({ ok }) };
    env.load("cdn-list.js").load("features.js").load("cloud.js").load("background.js");
    await onAccess();
    assert.deepEqual(env.cookieRemoves, [], "allowed: nothing is cleared");
    ok = false;
    await onAccess();
    await env.settle(30);
    assert.deepEqual(env.cookieRemoves.map((c) => c.name).sort(), ["default_sites", "user_site"]);
    assert.equal(env.cookieJar.SESSDATA, "x");
    await onAccess();
    await env.settle(30);
    assert.equal(env.cookieRemoves.length, 2, "still locked: not cleared again on every access update");
    const sets = env.cookieSets.length;
    ok = true;
    await onAccess();
    await env.settle(30);
    assert.equal(env.cookieJar.user_site, "CN");
    assert.equal(env.cookieJar.default_sites, DS_OLD);
    assert.equal(env.cookieSets.length, sets + 2, "access back: the choice is written once");
    assert.equal(env.storage.homeVersion, "old");
    env.close();
  });

  test("turning the master switch off without a chosen version touches nothing", async () => {
    const env = bootHv({ enabled: true }, { cookies: { user_site: "CN", default_sites: DS_OLD } });
    await setEnabled(env, false);
    await env.settle(50);
    assert.deepEqual(env.cookieRemoves, []);
    env.close();
  });

  test("turning the master switch back on applies the choice once", async () => {
    const env = bootHv({ homeVersion: "new", enabled: false }, { cookies: { user_site: "OVERSEAS" } });
    await setEnabled(env, true);
    await env.settle(50);
    assert.equal(env.cookieJar.user_site, "OVERSEAS");
    assert.equal(env.cookieJar.default_sites, DS_NEW);
    assert.equal(env.cookieSets.length, 2);
    env.close();
  });

  test("other storage changes do not touch the cookies", async () => {
    const env = bootHv({ homeVersion: "new", enabled: true }, { cookies: { user_site: "CN", default_sites: DS_OLD } });
    await new Promise((r) => env.chrome.storage.local.set({ cdnHost: "x.bilivideo.com" }, r));
    await setEnabled(env, true);
    await env.settle(50);
    assert.deepEqual(env.cookieSets, []);
    assert.deepEqual(env.cookieRemoves, []);
    env.close();
  });
});

describe("terminal prompt 're-test' → popup", () => {
  function withAction(env, openPopup) {
    const calls = [];
    env.chrome.action = { openPopup: (o) => { calls.push(o); return openPopup(o); } };
    env.chrome.windows = { update: (id, p, cb) => cb && cb({ id }) };
    return calls;
  }
  test("opens the popup in the tab's window and leaves the flag for the popup", async () => {
    const env = boot({}, { senderTab: { id: 7, windowId: 3 } });
    const calls = withAction(env, () => Promise.resolve());
    env.chrome.runtime.sendMessage({ type: "CDN_SWITCHER_OPEN_SPEEDTEST" });
    await env.settle(20);
    assert.deepEqual(plain(calls), [{ windowId: 3 }]);
    assert.equal(env.storage.speedtestOnPopup.tabId, 7);
    env.close();
  });
  test("the popup cannot be opened (e.g. Firefox needs a user gesture): the flag stays for a popup opened by hand", async () => {
    const env = boot({}, { senderTab: { id: 7, windowId: 3 } });
    const calls = withAction(env, () => Promise.reject(new Error("openPopup requires a user gesture")));
    env.chrome.runtime.sendMessage({ type: "CDN_SWITCHER_OPEN_SPEEDTEST" });
    await env.settle(30);
    assert.equal(calls.length, 1);
    assert.equal(env.storage.speedtestOnPopup.tabId, 7, "kept: opening the popup by hand within a minute still starts the test");
    env.close();
  });
  test("a request from a tab that is not active (forged by a background page) is ignored and does not grab focus", async () => {
    const env = boot({}, { senderTab: { id: 7, windowId: 3, active: false } });
    const calls = withAction(env, () => Promise.resolve());
    env.chrome.runtime.sendMessage({ type: "CDN_SWITCHER_OPEN_SPEEDTEST" });
    await env.settle(20);
    assert.equal(calls.length, 0);
    assert.equal("speedtestOnPopup" in env.storage, false);
    env.close();
  });
  test("an open popup still closing (Chrome: 'Failed to open popup.') is retried, and the flag is written again for the new popup", async () => {
    const env = boot({}, { senderTab: { id: 7, windowId: 3 } });
    let n = 0;
    const calls = withAction(env, () => (++n === 1 ? Promise.reject(new Error("Failed to open popup.")) : Promise.resolve()));
    env.chrome.runtime.sendMessage({ type: "CDN_SWITCHER_OPEN_SPEEDTEST" });
    await env.settle(20);
    delete env.storage.speedtestOnPopup; // 关闭中的 popup 读走了标记
    await env.settle(400);
    assert.equal(calls.length, 2);
    assert.equal(env.storage.speedtestOnPopup.tabId, 7, "written again before the retry");
    env.close();
  });
  test("'another popup is already open' is not retried (that popup handles the flag); the flag carries one click id", async () => {
    const env = boot({}, { senderTab: { id: 7, windowId: 3 } });
    const calls = withAction(env, () => Promise.reject(new Error("Invalid call to action.openPopup(). Another popup is already open.")));
    env.chrome.runtime.sendMessage({ type: "CDN_SWITCHER_OPEN_SPEEDTEST" });
    await env.settle(1300);
    assert.equal(calls.length, 1);
    assert.ok(env.storage.speedtestOnPopup.id);
    env.close();
  });
  test("the user switched away during the retries: the popup is not opened", async () => {
    const env = boot({}, { senderTab: { id: 7, windowId: 3 } });
    const calls = withAction(env, () => Promise.reject(new Error("Failed to open popup.")));
    env.chrome.tabs.get = (id, cb) => cb({ id, windowId: 3, active: false });
    env.chrome.runtime.sendMessage({ type: "CDN_SWITCHER_OPEN_SPEEDTEST" });
    await env.settle(500);
    assert.equal(calls.length, 1);
    env.close();
  });
  test("all three tries fail: three calls, the flag stays for a popup opened by hand", async () => {
    const env = boot({}, { senderTab: { id: 7, windowId: 3 } });
    const calls = withAction(env, () => Promise.reject(new Error("Failed to open popup.")));
    env.chrome.tabs.get = (id, cb) => cb({ id, windowId: 3, active: true });
    const id0 = await new Promise((r) => { env.chrome.runtime.sendMessage({ type: "CDN_SWITCHER_OPEN_SPEEDTEST" }); setTimeout(() => r(env.storage.speedtestOnPopup.id), 20); });
    await env.settle(1400);
    assert.equal(calls.length, 3);
    assert.equal(env.storage.speedtestOnPopup.id, id0, "same click id on every retry");
    env.close();
  });
});

// ---- 10) 認領舊的問題回報：POST /me/reports/claim ----
describe("claiming legacy reports", () => {
  const PROD = "https://api.biboost.app";
  const CLAIM = PROD + "/me/reports/claim";
  const ACC = { api: PROD, token: "tok", email: "A@B.c" };
  const REG = { status: "claimed", at: 1, api: PROD, email: "a@b.c" };
  const legacy = (n, t = 1000 + n) => ({ n, url: "https://github.com/a0972199950/biboost/issues/" + n, t, type: "bug" });
  // respond：POST /me/reports/claim 的回應 → { status, body }
  function bootClaim(storage, respond = () => ({ status: 200, body: { claimed: [], pending: 0 } }), extra = {}) {
    const env = boot({ cloudAccount: ACC, freeRegistration: REG, reportHistory: [legacy(30), legacy(31)], ...storage }, extra);
    const calls = [];
    env.fetchHandler = (url, init) => {
      if (url === CLAIM) {
        calls.push({ auth: init.headers.Authorization, body: JSON.parse(init.body), method: init.method });
        const r = respond(calls.length);
        return { ok: r.status >= 200 && r.status < 300, status: r.status, json: () => Promise.resolve(r.body || {}) };
      }
      throw new TypeError("Failed to fetch");
    };
    return { env, calls, bg: env.internals("background") };
  }

  test("sends the legacy entries once and records the account (api + lower-case email); clears the popup's link cache", async () => {
    const { env, calls, bg } = bootClaim({
      reportHistory: [legacy(30), { id: "r_20261215_aaaaaa", url: null, t: 5, type: "bug", v: 2 }, legacy(31), { n: "x", url: "u" }, null]
    }, undefined, { session: { reportLinkCache: { api: PROD, email: "a@b.c", at: Date.now(), ids: {} } } });
    assert.equal(await bg.claimReportsOnce(), "claimed");
    assert.equal(calls.length, 1);
    assert.equal(calls[0].method, "POST");
    assert.equal(calls[0].auth, "Bearer tok");
    assert.deepEqual(calls[0].body, { items: [legacy(30), legacy(31)] });
    assert.equal(env.storage.reportHistoryClaimed.api, PROD);
    assert.equal(env.storage.reportHistoryClaimed.email, "a@b.c");
    assert.equal(typeof env.storage.reportHistoryClaimed.at, "number");
    assert.equal(env.sessionStorage.reportLinkCache, undefined);
    assert.equal(await bg.claimReportsOnce(), "done", "this account on this machine is done");
    assert.equal(calls.length, 1);
    env.close();
  });

  test("errors (404 not deployed, 409 email_unverified, network) leave no flag; nothing retries on its own", async () => {
    let status = 404;
    const { env, calls, bg } = bootClaim({}, () => ({ status, body: { error: status === 409 ? "email_unverified" : "not_found" } }));
    assert.equal(await bg.claimReportsOnce(), "failed");
    status = 409;
    assert.equal(await bg.claimReportsOnce(), "failed");
    assert.equal(env.storage.reportHistoryClaimed, undefined);
    env.fetchHandler = () => { throw new TypeError("Failed to fetch"); };
    assert.equal(await bg.claimReportsOnce(), "failed");
    assert.equal(calls.length, 2);
    assert.equal(env.storage.reportHistoryClaimed, undefined);
    assert.equal(env.storage.cloudAccount.token, "tok", "a non-401 error keeps the sign-in");
    env.close();
  });

  test("nothing to send: signed out, no email, not registered (or registered for another account), no legacy entries, or a flag for this account → no request", async () => {
    const out = bootClaim({ cloudAccount: undefined });
    assert.equal(await out.bg.claimReportsOnce(), "signed-out");
    out.env.close();
    const noEmail = bootClaim({ cloudAccount: { api: PROD, token: "tok", email: "" } });
    assert.equal(await noEmail.bg.claimReportsOnce(), "signed-out");
    noEmail.env.close();
    const unregistered = bootClaim({ freeRegistration: undefined });
    assert.equal(await unregistered.bg.claimReportsOnce(), "unregistered");
    unregistered.env.close();
    const otherRegistration = bootClaim({ freeRegistration: { ...REG, email: "x@y.z" } });
    assert.equal(await otherRegistration.bg.claimReportsOnce(), "unregistered");
    otherRegistration.env.close();
    const empty = bootClaim({ reportHistory: [{ id: "r_1_a", url: null, t: 1, type: "bug", v: 2 }] });
    assert.equal(await empty.bg.claimReportsOnce(), "empty");
    assert.equal(empty.env.storage.reportHistoryClaimed, undefined, "no flag: entries restored from the cloud later can still be sent");
    empty.env.close();
    const done = bootClaim({ reportHistoryClaimed: { api: PROD, email: "a@b.c", at: 1 } });
    assert.equal(await done.bg.claimReportsOnce(), "done");
    done.env.close();
    // 別的帳號（或別的環境）的旗標不算
    const other = bootClaim({ reportHistoryClaimed: { api: PROD, email: "x@y.z", at: 1 } });
    assert.equal(await other.bg.claimReportsOnce(), "claimed");
    assert.equal(other.env.storage.reportHistoryClaimed.email, "a@b.c");
    other.env.close();
    for (const e of [out, noEmail, unregistered, otherRegistration, empty, done]) assert.equal(e.calls.length, 0);
  });

  test("only the newest REPORT_CLAIM_MAX entries are sent", async () => {
    const { env, calls, bg } = bootClaim({ reportHistory: Array.from({ length: 505 }, (_, i) => legacy(i + 1)) });
    await bg.claimReportsOnce();
    assert.equal(calls[0].body.items.length, bg.REPORT_CLAIM_MAX);
    assert.equal(calls[0].body.items[0].n, 505 - bg.REPORT_CLAIM_MAX + 1);
    assert.equal(bg.REPORT_CLAIM_MAX, 200, "the server takes at most 200 items (ISSUE_REPORT_CLAIM_MAX_ITEMS); more and the whole batch is rejected");
    env.close();
  });

  test("entries without an integer time are skipped (the server requires t; one bad entry would reject the whole batch)", async () => {
    const { env, calls, bg } = bootClaim({ reportHistory: [legacy(1), { n: 2, url: null, type: "bug" }, { n: 3, url: null, t: "x", type: "bug" }, legacy(4)] });
    assert.equal(await bg.claimReportsOnce(), "claimed");
    assert.deepEqual(calls[0].body.items.map((i) => i.n), [1, 4]);
    env.close();
  });

  test("never runs twice at once: a trigger during a run waits, and then finds the flag", async () => {
    let release;
    const { env, calls, bg } = bootClaim({});
    env.fetchHandler = (url, init) => {
      calls.push(JSON.parse(init.body));
      return new Promise((r) => { release = () => r({ ok: true, status: 200, json: () => Promise.resolve({}) }); });
    };
    const a = bg.runReportClaim();
    const b = bg.runReportClaim();
    await env.settle(20);
    assert.equal(calls.length, 1);
    release();
    assert.equal(await a, "done", "the second run sees the flag the first one wrote");
    await b;
    assert.equal(calls.length, 1);
    env.close();
  });

  test("only a registration (freeRegistration written) sends it; signing in, browser start and update do not", async () => {
    const { env, calls, bg } = bootClaim({ cloudAccount: undefined, freeRegistration: undefined });
    env.chrome.storage.local.set({ cloudAccount: ACC });
    env.onStartupListeners.forEach((fn) => fn());
    env.onInstalledListeners.forEach((fn) => fn({ reason: "update", previousVersion: "2.12.0" }));
    await env.settle(bg.REPORT_CLAIM_DELAY_MS + 100);
    assert.equal(calls.length, 0);
    env.chrome.storage.local.set({ freeRegistration: REG });
    env.chrome.storage.local.set({ freeRegistration: { ...REG, at: 2 } });
    await env.settle(bg.REPORT_CLAIM_DELAY_MS + 100);
    assert.equal(calls.length, 1, "debounced into one run");
    env.chrome.storage.local.set({ freeRegistration: { ...REG, at: 3 } });
    await env.settle(bg.REPORT_CLAIM_DELAY_MS + 100);
    assert.equal(calls.length, 1, "sent once: the flag stops it");
    env.close();
  });
});

// ---- 2) 功能開關 account_login 開著：自訂節點只從帳號的清單來 ----
describe("speed test import with account_login on", () => {
  const PROD = "https://api.biboost.app";
  const ACC = { api: PROD, token: "tok", email: "A@B.c" };
  const ID = "a".repeat(32), NO_HOSTS = "b".repeat(32), MIGRATED = "c".repeat(32);
  const SESSION = createHash("sha256").update("tok").digest("hex");
  const KEY = PROD + "|session:" + SESSION;
  // customNodeList（每個帳號一份）：pick 做出 storage 的值，entry 讀出某個帳號的那一份（不含時間）
  const pick = (id, hosts, key = KEY, at = 1) => ({ [key]: { id, hosts, at } });
  const entry = (env, key = KEY) => { const e = env.storage.customNodeList && env.storage.customNodeList[key]; if (!e) return null; const { at, ...rest } = plain(e); return rest; };
  const LISTS = { lists: [{ id: ID, name: "L", hosts: [A, "evil.example", "UPOS-SZ-ESTGCOS.bilivideo.com", A, "a.bilivideo.com.evil.example"] }, { id: NO_HOSTS, name: "M", hosts: null, hostCount: 3 }] };
  // login：account_login 開關（true／false，或整個開關物件）；lists：GET /me/node-lists 的回應（函式；丟錯＝連不上）
  async function bootOn(storage, login = true, { lists = () => LISTS, session } = {}) {
    const key = await testKey();
    const flag = typeof login === "boolean" ? { enabled: login } : login;
    const jws = await signJws({ iat: 1, features: { account_login: flag } }, key.priv, "t1");
    const env = createEnv({ url: "chrome-extension://bcs-test/background.js", session, storage: { featureFlags: { api: PROD, jws }, ...storage } });
    env.nodeListCalls = 0;
    env.fetchHandler = (url) => {
      if (url === PROD + "/me/node-lists?product=ext") { env.nodeListCalls++; const body = lists(); return { ok: true, status: 200, json: () => Promise.resolve(body) }; }
      throw new TypeError("Failed to fetch");
    };
    env.load("cdn-list.js").load("features.js");
    env.window.BBFeatures.PUBLIC_KEYS.t1 = key.pub;
    env.load("cloud.js").load("background.js");
    return env;
  }
  test("hosts in the URL are refused; a list id applies that account list, whitelisted hosts only", async () => {
    const env = await bootOn({ cloudAccount: ACC, customHosts: ["x.custom.host"], cdnMode: "custom", cdnHost: "x.custom.host" });
    const bg = env.internals("background");
    assert.deepEqual(plain(await bg.importCustomHosts([A])), { ok: false, reason: "account" });
    assert.deepEqual(env.storage.customHosts, ["x.custom.host"]);
    assert.deepEqual(plain(await bg.importNodeList(ID)), { ok: true, name: "L", total: 2, active: true });
    assert.deepEqual(entry(env), { id: ID, hosts: [A, C] });
    assert.deepEqual(env.storage.customHosts, ["x.custom.host"], "the local list is never touched (it comes back when the switch is off)");
    assert.equal(env.storage.cdnHost, A);
    assert.deepEqual(env.storage.autoSpeedHosts, [A, C]);
    assert.deepEqual(plain(await bg.importNodeList("c".repeat(32))), { ok: false, reason: "not-found" }, "not this account's list");
    assert.deepEqual(plain(await bg.importNodeList(NO_HOSTS)), { ok: false, reason: "no-access", name: "M" });
    assert.deepEqual(entry(env), { id: NO_HOSTS, hosts: [] }, "no hosts: an empty list");
    env.close();
  });
  test("signed out → nothing applied; switch off → the id URL is ignored and the old import works as before", async () => {
    const out = await bootOn({ customHosts: [] });
    assert.deepEqual(plain(await out.internals("background").importNodeList(ID)), { ok: false, reason: "signed-out" });
    assert.deepEqual(out.storage.customHosts, []);
    out.close();
    const off = await bootOn({ cloudAccount: ACC, customHosts: [] }, false);
    assert.deepEqual(plain(await off.internals("background").importNodeList(ID)), { ok: false, off: true });
    assert.deepEqual(off.storage.customHosts, []);
    assert.equal((await off.internals("background").importCustomHosts([A])).ok, true);
    off.close();
  });

  // 開關打開而沒有登入：本機的自訂節點清掉，不管原本用哪個節點結果都一樣；登出的當下也清；開關關著不清（登入的人不清見下一個測試）
  test("switch on and signed out: local custom nodes are cleared to the same result every time", async () => {
    const DEFAULT = cdnListStorage().cdnListMeta.defaultHost;
    const LOCAL = { cdnMode: "custom", customHosts: ["x.custom.host", C], autoSpeedHosts: ["x.custom.host", C], speedOrder: { video: ["x.custom.host", C], live: ["ov"] } };
    for (const cdnHost of ["x.custom.host", C]) {
      const env = await bootOn({ ...LOCAL, cdnHost });
      const bg = env.internals("background");
      assert.equal(await bg.interventionAllowed(), false);
      assert.deepEqual(plain(env.storage.customHosts), []);
      assert.equal(env.storage.cdnHost, DEFAULT, cdnHost);
      assert.deepEqual(plain(env.storage.autoSpeedHosts), []);
      assert.deepEqual(plain(env.storage.speedOrder), { video: [C], live: ["ov"] }, "only list nodes stay in the speed order");
      assert.equal(await bg.interventionAllowed(), true);
      env.close();
    }
    const out = await bootOn({ cloudAccount: ACC, ...LOCAL, cdnHost: "x.custom.host" });
    await new Promise((r) => out.chrome.storage.local.remove("cloudAccount", r));
    await out.settle(50);
    assert.deepEqual(plain(out.storage.customHosts), [], "cleared when signing out");
    assert.equal(out.storage.cdnHost, DEFAULT);
    out.close();
    // 清掉之後再登入：照舊自動接手搬過去的那一份、用它的節點，不保留任何東西
    const back = await bootOn({ cdnMode: "custom", customHosts: [], cdnHost: DEFAULT, autoSpeedHosts: [] }, true, { lists: () => ({ lists: [...LISTS.lists, { id: MIGRATED, name: "Moved", source: "migrated", hosts: [C] }] }) });
    await new Promise((r) => back.chrome.storage.local.set({ cloudAccount: ACC }, r));
    await back.internals("background").interventionAllowed();
    await back.settle(30);
    assert.deepEqual(entry(back), { id: MIGRATED, hosts: [C] }, "no kept node");
    assert.equal(back.storage.cdnHost, C);
    back.close();
    const off = await bootOn({ ...LOCAL, cdnHost: "x.custom.host" }, false);
    assert.equal(await off.internals("background").interventionAllowed(), true);
    assert.deepEqual(plain(off.storage.customHosts), ["x.custom.host", C]);
    assert.equal(off.storage.cdnHost, "x.custom.host");
    off.close();
  });

  // 開關打開時本機的舊節點（customHosts）一律不能生效：頁面要設定前 background 先把節點換成選的那一份（或節點清單裡的），這一次不介入
  test("switch on: local custom hosts never take effect; only the list picked from the account does", async () => {
    const DEFAULT = cdnListStorage().cdnListMeta.defaultHost;
    const LOCAL = { cdnMode: "custom", customHosts: ["x.custom.host", C], cdnHost: "x.custom.host", autoSpeedHosts: ["x.custom.host", C] };
    // 還沒選：手動加的節點換成國家的第一個節點，自動測速不測本機的列表
    const none = await bootOn({ cloudAccount: ACC, ...LOCAL });
    const bg = none.internals("background");
    assert.equal(await bg.interventionAllowed(), false, "this request does not intervene");
    assert.equal(none.storage.cdnHost, DEFAULT);
    assert.deepEqual(none.storage.autoSpeedHosts, []);
    assert.equal(await bg.interventionAllowed(), true);
    assert.deepEqual(none.storage.customHosts, ["x.custom.host", C], "local list kept as is");
    none.close();
    // 選了一份：節點與自動測速只能是那一份，連本機列表裡的清單節點（C）也不行
    const picked = { customNodeList: pick(ID, [A, "evil.example"]) };
    for (const cdnHost of ["x.custom.host", C]) {
      const env = await bootOn({ cloudAccount: ACC, ...LOCAL, cdnHost, ...picked });
      assert.equal(await env.internals("background").interventionAllowed(), false);
      assert.equal(env.storage.cdnHost, A, cdnHost);
      assert.deepEqual(env.storage.autoSpeedHosts, [A], "a host outside the whitelist in storage is dropped too");
      env.close();
    }
    // 登入時存了帳號 id：選擇綁帳號 id，同一個帳號重新登入（換了 token）還在，別的帳號不算
    const byId = { customNodeList: pick(ID, [A], PROD + "|account:acct-1") };
    for (const [id, kept] of [["acct-1", true], ["acct-2", false]]) {
      const env = await bootOn({ cloudAccount: { ...ACC, token: "tok2", id }, ...LOCAL, ...byId });
      assert.equal(await env.internals("background").interventionAllowed(), false);
      assert.equal(env.storage.cdnHost, kept ? A : DEFAULT, id);
      env.close();
    }
    // 沒有帳號 id（這一版以前就登入的）：綁這次的登入；選的是別的登入的（email 一樣也不算；email 可能是空的）：當成沒選
    for (const email of [ACC.email, ""]) {
      const other = await bootOn({ cloudAccount: { ...ACC, token: "tok2", email }, ...LOCAL, ...picked });
      assert.equal(await other.internals("background").interventionAllowed(), false);
      assert.equal(other.storage.cdnHost, DEFAULT, email);
      other.close();
    }
    // 沒用自訂節點列表（list、或 1.6 以前沒有 cdnMode）也一樣：節點要是節點清單裡的（或選的那一份裡的），自動測速只留這些
    for (const cdnMode of ["list", undefined]) {
      const env = await bootOn({ cloudAccount: ACC, ...LOCAL, cdnMode });
      assert.equal(await env.internals("background").interventionAllowed(), false, String(cdnMode));
      assert.equal(env.storage.cdnHost, DEFAULT);
      assert.deepEqual(env.storage.autoSpeedHosts, [C]);
      assert.equal(env.nodeListCalls, 0, "not using the custom list: the account's lists are not fetched");
      env.close();
    }
    for (const cdnHost of [C, "backup", A]) {
      const env = await bootOn({ cloudAccount: ACC, cdnMode: "list", cdnHost, autoSpeedHosts: [C], customNodeList: pick(ID, [A]) });
      assert.equal(await env.internals("background").interventionAllowed(), true, cdnHost);
      assert.equal(env.storage.cdnHost, cdnHost);
      env.close();
    }
    // 開關關著（enabled 不是 true 都算關著）：照舊用本機的列表，什麼都不改
    for (const flag of [false, { enabled: 1 }, { enabled: null }]) {
      const off = await bootOn({ cloudAccount: ACC, ...LOCAL, ...picked }, flag);
      assert.equal(await off.internals("background").interventionAllowed(), true, JSON.stringify(flag));
      assert.equal(off.storage.cdnHost, "x.custom.host");
      assert.deepEqual(off.storage.autoSpeedHosts, ["x.custom.host", C]);
      assert.equal((await off.internals("background").importCustomHosts([A])).ok, true);
      off.close();
    }
  });

  test("nothing picked yet: the background picks the list moved over at sign-up; tries once per 10 minutes", async () => {
    const LOCAL = { cloudAccount: ACC, cdnMode: "custom", customHosts: ["x.custom.host"], cdnHost: "x.custom.host" };
    const moved = () => ({ lists: [...LISTS.lists, { id: MIGRATED, name: "Moved", source: "migrated", hosts: [C] }] });
    const env = await bootOn(LOCAL, true, { lists: moved });
    const bg = env.internals("background");
    assert.equal(await bg.interventionAllowed(), true, "waits for the takeover, then checks once more");
    assert.deepEqual(entry(env), { id: MIGRATED, hosts: [C] });
    assert.equal(env.storage.cdnHost, C);
    assert.deepEqual(env.storage.autoSpeedHosts, [C]);
    assert.equal(await bg.interventionAllowed(), true);
    assert.equal(env.nodeListCalls, 1);
    assert.deepEqual(env.storage.customHosts, ["x.custom.host"]);
    env.close();
    // 拿不到清單、或帳號裡沒有搬過去的那一份：10 分鐘內不再試
    for (const lists of [() => { throw new Error("down"); }, () => LISTS]) {
      const e = await bootOn(LOCAL, true, { lists });
      for (let i = 0; i < 3; i++) { await e.internals("background").interventionAllowed(); await e.settle(20); }
      assert.equal(e.nodeListCalls, 1);
      assert.equal(entry(e), null);
      e.close();
    }
    // 10 分鐘以前試過的：再試（沿用清單的快取，快取也過期了才打 API）
    const stale = await bootOn(LOCAL, true, { lists: moved, session: { nodeListAutoPick: { api: PROD, session: SESSION, at: Date.now() - 11 * 60 * 1000 } } });
    await stale.internals("background").interventionAllowed();
    await stale.settle(30);
    assert.equal(entry(stale).id, MIGRATED);
    stale.close();
  });

  test("each account keeps its own pick: A, then B, then A again still has A's list; only the last 10 accounts are kept", async () => {
    const accA = { api: PROD, token: "tok-a", email: "a@x.y", id: "acct-a" }, accB = { api: PROD, token: "tok-b", email: "b@x.y", id: "acct-b" };
    const env = await bootOn({ cloudAccount: accA, cdnMode: "custom" });
    const bg = env.internals("background"), C2 = env.window.BBCloud;
    const signIn = async (acc) => { await new Promise((r) => env.chrome.storage.local.set({ cloudAccount: acc }, r)); };
    assert.equal((await bg.importNodeList(ID)).ok, true);
    await signIn(accB);
    await bg.importNodeList(NO_HOSTS);
    await signIn(accA);
    assert.equal(await C2.selectedNodeListId(env.storage, accA), ID);
    assert.equal(await C2.selectedNodeListId(env.storage, accB), NO_HOSTS);
    assert.deepEqual(plain(await C2.selectedNodeHosts(env.storage)), [A, C]);
    env.close();
    // 最多 10 個帳號：選的時候把最久沒選的那個擠掉
    let old = {};
    for (let i = 0; i < 10; i++) old = { ...old, ...pick(ID, [A], PROD + "|account:old-" + i, 100 + i) };
    const full = await bootOn({ cloudAccount: accA, cdnMode: "custom", customNodeList: old });
    await full.internals("background").importNodeList(ID);
    const keys = Object.keys(full.storage.customNodeList);
    assert.equal(keys.length, 10);
    assert.ok(keys.includes(PROD + "|account:acct-a"));
    assert.ok(!keys.includes(PROD + "|account:old-0"), "the oldest one goes");
    full.close();
  });

  // 接手時保留的節點：只有記下的那一個、是目前的節點、用自訂節點列表、過白名單時才放行；使用者一修改就不再放行
  const K = "upos-sz-mirrorali.bilivideo.com", Z = "upos-sz-mirrorcos.bilivideo.com";
  const keptPick = (kept, key = KEY) => ({ [key]: { id: MIGRATED, hosts: [C], at: 1, kept } });
  const moved = () => ({ lists: [...LISTS.lists, { id: MIGRATED, name: "Moved", source: "migrated", hosts: [C] }] });
  test("takeover keeps the current node only as that one exception, never as a pass for any other node", async () => {
    const DEFAULT = cdnListStorage().cdnListMeta.defaultHost;
    const env = await bootOn({ cloudAccount: ACC, cdnMode: "custom", cdnHost: K, customHosts: [K] }, true, { lists: moved });
    assert.equal(await env.internals("background").interventionAllowed(), true);
    assert.equal(env.storage.cdnHost, K, "the node in use stays");
    assert.equal(env.storage.customNodeList[KEY].kept, K);
    assert.deepEqual(env.storage.autoSpeedHosts, [C], "not tested by the auto speed test");
    env.close();
    const cases = [
      ["another node than the kept one", { cdnMode: "custom", cdnHost: Z, customNodeList: keptPick(K) }, C],
      ["a kept node outside the whitelist", { cdnMode: "custom", cdnHost: "evil.example", customNodeList: keptPick("evil.example") }, C],
      ["another account's kept node", { cdnMode: "custom", cdnHost: K, customNodeList: { ...pick(MIGRATED, [C]), ...keptPick(K, PROD + "|account:someone") } }, C],
      ["not using the custom list", { cdnMode: "list", cdnHost: K, customNodeList: keptPick(K) }, DEFAULT]
    ];
    for (const [name, storage, want] of cases) {
      const e = await bootOn({ cloudAccount: ACC, ...storage }, true, { lists: moved });
      assert.equal(await e.internals("background").interventionAllowed(), false, name);
      assert.equal(e.storage.cdnHost, want, name);
      e.close();
    }
    // 沒有資格（拿不到節點）：不保留，照舊換掉
    const none = await bootOn({ cloudAccount: ACC, cdnMode: "custom", cdnHost: K }, true, { lists: () => ({ lists: [{ id: MIGRATED, name: "Moved", source: "migrated", hosts: null, hostCount: 2 }] }) });
    assert.equal(await none.internals("background").interventionAllowed(), false);
    assert.equal(none.storage.cdnHost, DEFAULT);
    assert.equal(none.storage.customNodeList[KEY].kept, undefined);
    none.close();
  });

  test("once the user changes the node or the list, the kept node no longer applies", async () => {
    // 換了伺服器之後再換回來：不再放行
    const env = await bootOn({ cloudAccount: ACC, cdnMode: "custom", cdnHost: K, autoSpeedHosts: [C], customNodeList: keptPick(K) });
    const bg = env.internals("background");
    assert.equal(await bg.interventionAllowed(), true);
    env.chrome.storage.local.set({ cdnHost: C });
    await env.settle(20);
    assert.equal(env.storage.customNodeList[KEY].kept, undefined);
    env.chrome.storage.local.set({ cdnHost: K });
    await env.settle(20);
    assert.equal(await bg.interventionAllowed(), false);
    assert.equal(env.storage.cdnHost, C);
    env.close();
    // 從網頁匯入（或換）清單：那一份不帶保留的節點，目前的節點換成清單的第一個
    const imp = await bootOn({ cloudAccount: ACC, cdnMode: "custom", cdnHost: K, customNodeList: keptPick(K) });
    assert.equal((await imp.internals("background").importNodeList(ID)).ok, true);
    assert.equal(imp.storage.customNodeList[KEY].kept, undefined);
    assert.equal(imp.storage.cdnHost, A);
    assert.equal(await imp.internals("background").interventionAllowed(), true);
    imp.close();
  });
});
