// 功能開關（feature toggle）：後台「功能管理」可以隨時開關的功能，不用發版。popup、擴充內頁共用（在頁面的 script 之前載入）。
//   GET <API>/v1/features → { ok, jws }（report worker，邊緣快取 1 分鐘）。jws 是 ES256 簽章的 compact JWS，
//   payload = { iat（秒）, features: { <key>: { enabled, ...其他屬性 } } }，只列後台存過的功能，沒列的用 DEFAULTS。
//   擴充用內建的公鑰（PUBLIC_KEYS）驗章：storage 或 API 回應被改過、驗不過，就當作沒有這份資料。
// storage.local.featureFlags = { api, jws }：只存簽章原文，每次讀出來都重新驗章。
// 讀不到時（離線、API 故障、驗章失敗）沿用上次驗過章的快取；完全沒有快取就用 DEFAULTS（現有功能＝開啟）。
// 商店版問正式的 api.biboost.app，本機載入的開發版問測試環境（同 donate.js）。management.getSelf 不需要 management 權限。
// 開關關閉＝所有人都不能用。關閉時：入口收起來；有專屬內頁的用 guardPage 整頁換成「找不到這個頁面」（擴充內頁是本機檔案，回不了 HTTP 404）。
// 入口：check(flags, key) → { ok, reason }（reason "off"＝收起來）；mark(el, result) 依結果標示入口。
//   有選用模組就由它判斷與標示；沒有就只看開關。
var BBFeatures = (function () {
  // kid → 公鑰（P-256）。換金鑰時先在這裡加新的 kid、發版，再換 report worker 的 FEATURES_SIGNING_KEY
  var PUBLIC_KEYS = {
    f1: { kty: "EC", crv: "P-256", x: "UQMcBk_Bck5s3VFGPLBnNBnEg_dzz6q0Pm2k3RKcN0I", y: "YPwo2Nlyf1gp1vRwzYt3UjQ2iyjN1zoY7gkISL1MWt0" }
  };
  // 預設值（同 scripts/lib/features.mjs 的 FEATURES，測試會比對）
  var DEFAULTS = {
    donate: { enabled: true },
    // 雲端同步（cloud.js 的備份、恢復、自動同步）：popup 的雲端備份卡片、歡迎頁登入後的「從雲端恢復」。
    // 依賴登入：account_login 關著時就算這個開著也收起來。照舊經過 check（鎖頭）
    cloud_sync: { enabled: false },
    // 登入流程（歡迎頁的 Google 登入）：只看 enabled，不經過 check 的其他判斷（那些判斷可能要先登入，登入不能被它們擋住）
    account_login: { enabled: false }
  };
  var STORE_KEY = "featureFlags";
  // guardPage 的預設文字，key 是 common.js 的 uiLangCode()
  var NOT_FOUND = {
    zhtw: { title: "找不到這個頁面", body: "這個功能目前沒有開放。" },
    zhhk: { title: "搵唔到呢個頁面", body: "呢個功能暫時未開放。" },
    zhcn: { title: "找不到这个页面", body: "这个功能目前没有开放。" },
    en: { title: "Page not found", body: "This feature is not available right now." },
    ja: { title: "ページが見つかりません", body: "この機能は現在ご利用いただけません。" },
    ko: { title: "페이지를 찾을 수 없습니다", body: "이 기능은 현재 이용할 수 없습니다." }
  };

  function b64urlBytes(s) {
    var bin = atob(String(s).replace(/-/g, "+").replace(/_/g, "/") + "===".slice((String(s).length + 3) % 4));
    var out = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }
  function b64urlJson(s) {
    return JSON.parse(new TextDecoder().decode(b64urlBytes(s)));
  }
  var keyCache = {};
  function importKey(jwk) {
    var id = jwk.x + "." + jwk.y;
    keyCache[id] = keyCache[id] || crypto.subtle.importKey("jwk", { kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y }, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
    return keyCache[id];
  }
  // compact JWS（ES256）→ 驗過的 payload，或 null。keys：{ kid: jwk }
  function verifyJws(jws, keys) {
    return Promise.resolve().then(function () {
      var parts = typeof jws === "string" ? jws.split(".") : [];
      if (parts.length !== 3) return null;
      var header = b64urlJson(parts[0]);
      var jwk = header && header.alg === "ES256" && Object.prototype.hasOwnProperty.call(keys, header.kid) ? keys[header.kid] : null;
      if (!jwk) return null;
      var sig = b64urlBytes(parts[2]);
      if (sig.length !== 64) return null;
      return importKey(jwk).then(function (key) {
        return crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, sig, new TextEncoder().encode(parts[0] + "." + parts[1]));
      }).then(function (ok) {
        if (!ok) return null;
        var payload = b64urlJson(parts[1]);
        return payload && typeof payload === "object" ? payload : null;
      });
    }).catch(function () { return null; });
  }

  // 商店版／開發版各接哪個環境：common.js 的 bbApiBase（網址只寫在那裡）
  function apiBase() { return bbApiBase(); }

  // 驗過章的 payload.features → 每個功能的值（預設值＋後台存過的）
  function resolve(features) {
    var out = {}, k;
    for (k in DEFAULTS) out[k] = Object.assign({}, DEFAULTS[k]);
    if (features && typeof features === "object") {
      for (k in features) {
        if (features[k] && typeof features[k] === "object") out[k] = Object.assign({ enabled: true }, out[k] || {}, features[k]);
      }
    }
    return out;
  }
  function validPayload(p) {
    return p && typeof p.iat === "number" && p.features && typeof p.features === "object" ? p : null;
  }

  // storage 裡的快取（重新驗章）→ payload 或 null
  function stored(api) {
    return new Promise(function (r) { chrome.storage.local.get(STORE_KEY, function (s) { r(s && s[STORE_KEY]); }); })
      .then(function (c) { return c && c.api === api ? verifyJws(c.jws, PUBLIC_KEYS).then(validPayload) : null; });
  }

  // 目前的開關：先看驗過章的快取，沒有就用預設值
  function load() {
    return apiBase().then(stored).then(function (p) { return resolve(p && p.features); });
  }

  function signedAt() {
    return apiBase().then(stored).then(function (p) { return p && Number.isSafeInteger(p.iat) ? p.iat * 1000 : 0; });
  }

  // 問 API；驗章通過才存。回傳新的開關，失敗回 null
  function refresh() {
    return apiBase().then(function (api) {
      return fetch(api + "/v1/features", { credentials: "omit", cache: "no-store" })
        .then(function (r) { return r.json(); })
        .then(function (j) { return j && j.ok ? verifyJws(j.jws, PUBLIC_KEYS).then(validPayload).then(function (p) { return p && { p: p, jws: j.jws }; }) : null; })
        .then(function (v) {
          if (!v) return null;
          // 伺服器每次回應都用當下時間簽 iat：比手上這份舊的就是被回放的舊回應（例如本機代理換掉回應），不存、照用手上的
          return stored(api).then(function (cur) { return cur && v.p.iat < cur.iat ? null : v; });
        })
        .then(function (v) {
          if (!v) return null;
          return new Promise(function (r) {
            var o = {}; o[STORE_KEY] = { api: api, jws: v.jws };
            chrome.storage.local.set(o, r);
          }).then(function () { return resolve(v.p.features); });
        })
        .catch(function () { return null; });
    });
  }

  // popup 用：先用快取（或預設值）呼叫 cb，再問 API，結果不一樣就再呼叫一次
  function watch(cb) {
    return load().then(function (cur) {
      cb(cur);
      return refresh().then(function (next) {
        if (next && JSON.stringify(next) !== JSON.stringify(cur)) cb(next);
        return next || cur;
      });
    });
  }

  function enabled(flags, key) {
    var f = flags && flags[key];
    return !f || f.enabled !== false;
  }

  // 擴充內頁用：功能關閉時整頁換成「找不到這個頁面」。text：{ title, body }（省略＝NOT_FOUND 依介面語言），回傳 Promise<是否開啟>
  function guardPage(key, text) {
    return watch(function () {}).then(function (flags) {
      if (enabled(flags, key)) return true;
      var lang = typeof uiLangCode === "function" ? uiLangCode() : "en";
      var t = text || NOT_FOUND[lang] || NOT_FOUND.en;
      document.title = t.title || "404";
      var body = document.body || document.documentElement.appendChild(document.createElement("body"));
      body.textContent = "";
      var box = document.createElement("main");
      box.className = "bb-not-found";
      box.style.cssText = "max-width:480px;margin:80px auto;padding:0 16px;text-align:center;font:15px/1.6 system-ui,sans-serif";
      var h = document.createElement("h1");
      h.textContent = t.title || "404";
      var p = document.createElement("p");
      p.textContent = t.body || "";
      box.appendChild(h);
      box.appendChild(p);
      body.appendChild(box);
      return false;
    });
  }

  // 選用模組按順序載入；頁面額外的帳號掛點不存在時，仍可使用前面載入的模組。
  var OPTIONAL = { scripts: ["private/membership.js", "private/lock.js", "private/guard.js", "private/account-extras.js", "private/advanced-extras.js"], styles: ["private/lock.css"] };
  function loadOptionalScript(src) {
    return new Promise(function (resolve) {
      var script = document.createElement("script");
      function finish(ok) {
        clearTimeout(timer);
        if (!ok) script.remove();
        resolve(ok);
      }
      var timer = setTimeout(function () { finish(false); }, 3000);
      script.src = src;
      script.onload = function () { finish(true); };
      script.onerror = function () { finish(false); };
      (document.head || document.documentElement).appendChild(script);
    });
  }
  var optionalPromise = null;
  function optional() {
    // 單元測試（__BCS_TEST__）不載入：jsdom 不會載外部 script，也不會回 onload／onerror
    if (typeof document === "undefined" || globalThis.__BCS_TEST__) return Promise.resolve(null);
    optionalPromise = optionalPromise || OPTIONAL.scripts.reduce(function (p, src) {
      return p.then(function (ok) {
        return ok && loadOptionalScript(src);
      });
    }, Promise.resolve(true)).then(function () {
      if (!window.BBGuard) return null;
      OPTIONAL.styles.forEach(function (href) {
        var l = document.createElement("link");
        l.rel = "stylesheet";
        l.href = href;
        (document.head || document.documentElement).appendChild(l);
      });
      return window.BBGuard;
    });
    return optionalPromise;
  }
  function check(flags, key) {
    return optional().then(function (g) {
      if (g) return g.check(flags, key);
      var on = enabled(flags, key);
      return { ok: on, reason: on ? "" : "off" };
    });
  }
  function mark(el, result) {
    if (el && window.BBGuard) window.BBGuard.mark(el, result);
  }

  var api = { apiBase: apiBase, load: load, signedAt: signedAt, refresh: refresh, watch: watch, enabled: enabled, guardPage: guardPage, check: check, mark: mark, optional: optional, loadOptionalScript: loadOptionalScript, verifyJws: verifyJws, DEFAULTS: DEFAULTS, PUBLIC_KEYS: PUBLIC_KEYS, STORE_KEY: STORE_KEY, NOT_FOUND: NOT_FOUND };
  // Test seam: only the unit-test harness (test/helpers/load.mjs) defines __BCS_TEST__.
  if (globalThis.__BCS_TEST__ && typeof globalThis.__BCS_TEST__.register === "function") globalThis.__BCS_TEST__.register("features", api);
  return api;
})();
