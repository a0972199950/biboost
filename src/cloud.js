// 帳號與雲端備份：後台在 api.biboost.app 的 /auth/*、/me、/me/settings（另一個私人 Worker）。
// background、popup、歡迎頁、登入回跳頁（auth.html）共用。規格：spec/cloud-sync.md。
//
// 登入（Google、Apple、LINE，看 GET /auth/providers；讀不到只給 Google）：
//   <API>/auth/oauth/<provider>/start?state&return=<本擴充的 auth.html>&code_challenge（PKCE, S256）[&purpose=reauth]
//   → 登入服務 → 伺服器 callback → 導回 auth.html?code&state → POST /auth/oauth/exchange 換 token
//   （{ code, state, code_verifier, apiVersion: 2, client, locale }；重新登入多帶 reauth、加入登入方式多帶 link，兩者都帶 Authorization）。
//   回應可能要下一步（email_required、link_confirmation_required）：auth.html 在同一個視窗做 email 驗證（/auth/flows/*）。
//   在哪裡開：歡迎頁（小視窗）直接在同一個視窗換頁，登入完 auth.html 再換回歡迎頁，整個過程只有一個視窗（使用者回饋：登入完出現兩個歡迎頁）；
//   popup 開一個小視窗顯示同一張登入卡片（welcome.html?login=1，openLogin），登入完關掉視窗、打開 popup。
//   不用瀏覽器的 identity API（要多一個權限、Safari 沒有）；auth.html 在 manifest 的 web_accessible_resources 開給 api.biboost.app。
//   PKCE：只有發起登入的這個擴充知道 code_verifier，別人攔到 code 也換不到 token。
// 401：只有伺服器確定撤銷登入的四種代碼（SIGNED_OUT）才清掉本機的登入並記下原因（cloudSignedOut），其他 401 不清登入，但記下伺服器不接受目前的登入（cloudSessionRejected）；連不上、5xx 都不算。
// 備份內容（命名空間）：
//   shared：customHosts（自訂節點列表）
//   extension：EXT_FIELDS（設定、目前節點與國家、問題回報紀錄）
//   上傳時保留雲端上這份裡本擴充不認得的欄位（新版本或 App 加的），只蓋掉自己的欄位。
// 兩種用法（使用者在雲端備份視窗自選）：
//   手動：「備份到雲端」「從雲端恢復設定」兩顆按鈕。
//   自動同步（單向）：打開時先整份備份一次，之後 background 監看設定變動，2 秒後把改了的欄位上傳。不會從雲端拉回來，
//     別台的設定要靠「從雲端恢復設定」拿（使用者決定：自動同步＝本機改動即時同步到雲端，不是定時雙向同步）。
//     目前節點與國家也一起上傳（使用者決定：自動備份就是隨時備份一切）。兩台同時改不同欄位都保留（rev 樂觀鎖＋欄位層級合併）。
// storage.local：
//   cloudAccount = { api, token, email, id }：登入狀態（token 沒有到期日，登出時作廢；id 是帳號 id，登入時伺服器有給才存）
//   cloudAuthPending = { api, state, verifier, t, back, provider, purpose }：登入進行中（auth.html 驗 state、拿 verifier 換 token；
//     back＝登入完要換回去的擴充頁面，例如 welcome.html；purpose：沒有＝登入、reauth、link）
//   cloudAuthFlow：email 驗證進行中（auth.js 寫）；cloudAfter：回到帳號視窗後要接著做的事
//   cloudSignedOut = { reason, at }：被伺服器登出的原因（deleted、displaced、expired、revoked），popup 顯示一次就刪
//   cloudSessionRejected = { api, session, code, at }：伺服器用其他 401（bad_token、no_token、沒見過的）拒絕了目前的登入；session 是 token 的 SHA-256，換了登入就不算
//   cloudSync = { auto, rev: { ns: n }, snap: { 欄位: JSON }, dirty: [欄位], lastUp, lastDown, lastErr }
//   cloudAppliedAt：還原（從雲端恢復設定）寫進本機的時間；popup 開著時看到它變了就重新載入，畫面才會是新的設定
//   customNodeList = { "<api>|account:<帳號 id>"（沒有帳號 id 時是 "<api>|session:<token 的 SHA-256>"）: { id, hosts, at, kept? } }：每個帳號各記一份（最近的 10 個），這個瀏覽器選用的帳號節點清單與它能用的節點（功能開關 account_login 開著時，useNodeList 寫）。
//     開關開著時自訂節點列表只用這裡的 hosts（selectedNodeHosts），登入時本機的 customHosts 不生效也不改（開關關回去時原本的節點還在）；
//     沒登入時本機的自訂節點清掉（clearSignedOutCustom）。
//     同一個帳號重新登入、換別的帳號再換回來選擇都還在。email 可能是空的，不拿來當 key；不在雲端備份的欄位裡（每個瀏覽器各自選，選的節點不會經由雲端帶到別台）
// storage.session（沒有就 local）：
//   nodeListCache = { api, session, at, lists }：GET /me/node-lists 的結果，10 分鐘內不再問（cachedNodeLists）；選了清單（useNodeList）就刪掉
//   nodeListAutoPick = { api, session, at }：background 替還沒選過清單的人自動選的上一次（autoPickNodeList），10 分鐘內不再試
var BBCloud = (function () {
  var EXT_FIELDS = ["enabled", "cdnMode", "cdnCountry", "cdnHost", "videoEnabled", "liveEnabled", "liveRoute", "autoFallback", "showDebug", "sortBySpeed",
    "stVideoMb", "stVideoSec", "stLiveRuns", "stLiveSec", "stVideoPreset", "stLivePreset", "uiLang", "uiTheme", "reportHistory"];
  var SHARED_FIELDS = ["customHosts"];
  var NS_OF = {};
  EXT_FIELDS.forEach(function (k) { NS_OF[k] = "extension"; });
  SHARED_FIELDS.forEach(function (k) { NS_OF[k] = "shared"; });
  var CLIENT = "extension";
  var PUSH_DELAY_MS = 2000;
  var PENDING_MAX_MS = 30 * 60 * 1000;
  var API_VERSION = 2;
  var PROVIDERS = ["google", "apple", "line"];
  // 伺服器確定撤銷登入的 401 代碼 → cloudSignedOut.reason。其他 401（no_token、bad_token、沒見過的）不清登入
  var SIGNED_OUT = { account_deleted: "deleted", session_displaced: "displaced", session_expired: "expired", session_revoked: "revoked" };
  // 清掉登入時一起刪的 key（雲端同步的狀態另外重設）
  var LOGIN_KEYS = ["cloudAccount", "cloudAuthPending", "cloudAuthFlow", "cloudAfter", "cloudOpenOnPopup", "cloudSessionRejected"];

  function get(keys) { return new Promise(function (r) { chrome.storage.local.get(keys, function (s) { r(s || {}); }); }); }
  function set(obj) { return new Promise(function (r) { chrome.storage.local.set(obj, function () { r(); }); }); }
  function remove(keys) { return new Promise(function (r) { chrome.storage.local.remove(keys, function () { r(); }); }); }
  var J = function (v) { return JSON.stringify(v === undefined ? null : v); };

  // 商店版／開發版各接哪個環境：common.js 的 bbApiBase（網址只寫在那裡）
  function apiBase() { return bbApiBase(); }

  function CloudError(code, status) { var e = new Error(code); e.code = code; e.status = status || 0; return e; }

  // ---- 帳號 ----
  function account() {
    return Promise.all([apiBase(), get("cloudAccount")]).then(function (a) {
      var acc = a[1].cloudAccount;
      return acc && acc.token && acc.api === a[0] ? acc : null;
    });
  }
  // signal：給選用模組逾時中止；signingOut：登出請求本身的 401 不再清登入
  function request(method, path, body, token, extraHeaders, signal, signingOut) {
    return apiBase().then(function (api) {
      var headers = {};
      if (token) headers.Authorization = "Bearer " + token;
      if (body !== undefined) headers["Content-Type"] = "application/json";
      for (var h in extraHeaders || {}) headers[h] = extraHeaders[h];
      return fetch(api + path, { method: method, headers: headers, body: body === undefined ? undefined : JSON.stringify(body), credentials: "omit", cache: "no-store", signal: signal })
        .catch(function () { throw CloudError("network"); })
        .then(function (r) {
          return r.json().catch(function () { return {}; }).then(function (j) {
            if (r.ok) return j;
            var code = (j && j.error) || "http_" + r.status;
            var err = CloudError(code, r.status);
            err.body = j;
            if (signingOut || r.status !== 401 || !token) throw err;
            if (!Object.prototype.hasOwnProperty.call(SIGNED_OUT, code)) return markRejected(api, token, code).then(function () { throw err; });
            // 只在這個 token 還是目前的登入時才清（登出再登入之後，舊 token 的請求晚回來不能把新的登入清掉）
            return clearLogin(SIGNED_OUT[code], token).then(function (cleared) {
              if (!cleared) throw err;
              var e = CloudError("unauthorized", 401);
              e.signedOut = SIGNED_OUT[code];
              throw e;
            });
          });
        });
    });
  }
  // 其他 401 不清登入，但這個 token 是目前的登入時記下「伺服器不接受這個登入」（cloudSessionRejected），popup 改請使用者重新登入。
  // 別的 token（例如帶權益憑證問 /ext/state）的 401 不算。只存 token 的雜湊，格式跟私人模組的 session 指紋一樣
  function fingerprint(token) {
    return crypto.subtle.digest("SHA-256", new TextEncoder().encode(token)).then(function (hash) {
      return Array.from(new Uint8Array(hash), function (byte) { return byte.toString(16).padStart(2, "0"); }).join("");
    });
  }
  function markRejected(api, token, code) {
    return get(["cloudAccount", "cloudSessionRejected"]).then(function (s) {
      var acc = s.cloudAccount;
      if (!acc || acc.api !== api || acc.token !== token) return;
      return fingerprint(token).then(function (session) {
        var old = s.cloudSessionRejected;
        // 已經記過就不再寫，免得 storage 變動又觸發一輪更新
        if (old && old.api === api && old.session === session) return;
        return set({ cloudSessionRejected: { api: api, session: session, code: code, at: Date.now() } });
      });
    }).catch(function () {});
  }
  function sessionRejected() {
    return Promise.all([apiBase(), get(["cloudAccount", "cloudSessionRejected"])]).then(function (a) {
      var acc = a[1].cloudAccount, mark = a[1].cloudSessionRejected;
      if (!acc || !acc.token || acc.api !== a[0] || !mark || mark.api !== a[0]) return false;
      return fingerprint(acc.token).then(function (session) { return mark.session === session; });
    });
  }
  // 「重新登入」：跟登出一樣先清掉本機的登入（伺服器那邊不等），再打開登入視窗
  function relogin() {
    return account().then(function (acc) {
      if (!acc) return;
      request("POST", "/auth/logout", {}, acc.token, undefined, undefined, true).catch(function () {});
      return clearLogin("logout", acc.token);
    }).then(function () { return openLogin(); });
  }
  // 登出的通知：私人模組在這裡清自己的 key。fn(reason)，reason 是 logout 或 cloudSignedOut 的原因；
  // 回傳的物件（可以是 Promise）會併進 cloudSignedOut（例如同時登入的上限）
  var signedOutFns = [];
  function onSignedOut(fn) { if (typeof fn === "function") signedOutFns.push(fn); }
  // 清掉本機的登入：登出（reason "logout"，不記原因）或伺服器撤銷（記 cloudSignedOut）
  function clearLogin(reason, expectedToken) {
    var extra = {};
    function canClear() {
      return get("cloudAccount").then(function (s) {
        return expectedToken === undefined || !!s.cloudAccount && s.cloudAccount.token === expectedToken;
      });
    }
    return canClear().then(function (ok) {
      if (!ok) return false;
      return Promise.all(signedOutFns.map(function (fn) {
        return Promise.resolve().then(function () { return fn(reason); }).then(function (x) {
          if (x && typeof x === "object") for (var k in x) extra[k] = x[k];
        }, function () {});
      })).then(canClear);
    }).then(function (ok) {
      if (!ok) return false;
      if (pushTimer) clearTimeout(pushTimer);
      pushTimer = null;
      return Promise.all([remove(LOGIN_KEYS), get("cloudSync").then(function (s) {
        var c = s.cloudSync || {};
        return set({ cloudSync: { auto: false, rev: {}, snap: {}, dirty: [], lastUp: c.lastUp || 0, lastDown: c.lastDown || 0 } });
      })]).then(function () {
        if (reason === "logout") return remove("cloudSignedOut").then(function () { return true; });
        var so = { reason: reason, at: Date.now() };
        for (var k in extra) if (!(k in so)) so[k] = extra[k];
        return set({ cloudSignedOut: so }).then(function () { return true; });
      });
    });
  }
  function authed(method, path, body, expectedToken) {
    return account().then(function (acc) {
      if (!acc || (expectedToken !== undefined && acc.token !== expectedToken)) throw CloudError("not_logged_in");
      return request(method, path, body, acc.token);
    });
  }

  function b64url(bytes) {
    var s = "";
    for (var i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
    return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  }
  function randomString(n) { var a = new Uint8Array(n); crypto.getRandomValues(a); return b64url(a); }
  function challengeOf(verifier) {
    return crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)).then(function (h) { return b64url(new Uint8Array(h)); });
  }
  // 登入網址：state 與 PKCE verifier 先存起來，auth.html 回來時用。
  // opts：{ back, provider（google／apple／line，預設 google）, purpose（沒有＝登入、reauth、link）}
  function loginUrl(opts) {
    opts = opts || {};
    var provider = PROVIDERS.indexOf(opts.provider) >= 0 ? opts.provider : "google";
    var purpose = opts.purpose === "reauth" || opts.purpose === "link" ? opts.purpose : "";
    var state = randomString(24), verifier = randomString(48);
    var proof = opts.expectedToken ? account().then(function (acc) {
      if (!acc || acc.token !== opts.expectedToken) throw CloudError("not_logged_in");
      return challengeOf(acc.token);
    }) : null;
    return Promise.all([apiBase(), challengeOf(verifier), proof]).then(function (a) {
      var api = a[0], pending = { api: api, state: state, verifier: verifier, t: Date.now(), provider: provider };
      if (opts.back) pending.back = opts.back;
      if (purpose) pending.purpose = purpose;
      if (a[2]) {
        pending.accountProof = a[2];
        if (opts.after) pending.after = opts.after;
      }
      return Promise.all([set({ cloudAuthPending: pending }), remove("cloudAuthFlow")]).then(function () {
        var q = "state=" + encodeURIComponent(state) + "&return=" + encodeURIComponent(chrome.runtime.getURL("auth.html")) +
          "&code_challenge=" + encodeURIComponent(a[1]) + "&code_challenge_method=S256";
        // 加入登入方式不帶 purpose（回來 exchange 才帶 link）
        if (purpose === "reauth") q += "&purpose=reauth";
        return api + "/auth/oauth/" + provider + "/start?" + q;
      });
    });
  }
  // 開一個小視窗（沒有視窗 API 的環境開新分頁）
  var LOGIN_W = 500, LOGIN_H = 720;
  function openWindow(url) {
    return new Promise(function (r) {
      function tab() { chrome.tabs.create({ url: url }, function () { void chrome.runtime.lastError; r(url); }); }
      try {
        if (chrome.windows && chrome.windows.create) {
          chrome.windows.create({ url: url, type: "popup", width: LOGIN_W, height: LOGIN_H, focused: true }, function () {
            if (chrome.runtime.lastError) tab(); else r(url);
          });
          return;
        }
      } catch (e) {}
      tab();
    });
  }
  // opts.back：在目前這一頁換頁登入，登入完 auth.html 換回這個擴充頁面（歡迎頁用）。沒有 back 就開一個小視窗
  function startLogin(opts) {
    var back = opts && opts.back;
    return loginUrl(opts).then(function (url) {
      if (back) { location.href = url; return url; }
      return openWindow(url);
    });
  }
  // popup 等處的「登入／註冊」：開一個小視窗顯示跟歡迎頁同一張登入卡片
  var LOGIN_PAGE = "welcome.html?login=1";
  function openLogin() { return openWindow(chrome.runtime.getURL(LOGIN_PAGE)); }
  // 登入卡片要顯示哪幾種登入方式：{ google, apple, line }。讀不到才只給 Google
  function providers() {
    return request("GET", "/auth/providers").then(function (j) {
      return j && PROVIDERS.every(function (p) { return typeof j[p] === "boolean"; }) ? j : null;
    }, function () { return null; }).then(function (p) { return p || { google: true, apple: false, line: false }; });
  }
  // 這個 session 的用戶端：platform（瀏覽器；Chrome、Edge 的商店版伺服器看 Origin）、deviceLabel（例如「Chrome · Windows」）
  var BROWSER_NAMES = { chrome: "Chrome", edge: "Edge", firefox: "Firefox", safari: "Safari" };
  function osName() {
    var ua = (typeof navigator !== "undefined" && navigator.userAgent) || "";
    if (/iPhone|iPad|iPod/.test(ua)) return "iOS";
    if (/Android/.test(ua)) return "Android";
    if (/CrOS/.test(ua)) return "ChromeOS";
    if (/Windows/.test(ua)) return "Windows";
    if (/Mac OS X|Macintosh/.test(ua)) return typeof navigator !== "undefined" && navigator.maxTouchPoints > 1 ? "iPadOS" : "macOS";
    if (/Linux/.test(ua)) return "Linux";
    return "";
  }
  function clientInfo() {
    var b = typeof detectBrowser === "function" ? detectBrowser() : "chrome";
    var os = osName();
    return { platform: b, deviceLabel: (BROWSER_NAMES[b] || b) + (os ? " · " + os : "") };
  }
  function locale() { try { return typeof uiLanguage === "function" ? String(uiLanguage() || "").slice(0, 16) : undefined; } catch (e) { return undefined; } }
  // 登入成功（exchange 或 email 驗證完成）：存帳號、清掉上次被登出的原因
  // 已經登入別的 session 時（另一個視窗先完成了登入）：舊 token 送登出，不佔同時登入的名額；
  // 換成不同帳號時，照登出重設自動同步、通知私人模組清資料，免得把本機設定自動上傳到新帳號
  function replaceOldLogin(token, email) {
    return get("cloudAccount").then(function (s) {
      var old = s.cloudAccount;
      if (!old || !old.token || old.token === token) return;
      request("POST", "/auth/logout", {}, old.token, undefined, undefined, true).catch(function () {});
      if (email && old.email && old.email.toLowerCase() === email.toLowerCase()) return;
      return Promise.all(signedOutFns.map(function (fn) {
        return Promise.resolve().then(function () { return fn("logout"); }).catch(function () {});
      })).then(function () {
        if (pushTimer) clearTimeout(pushTimer);
        pushTimer = null;
        return get("cloudSync").then(function (s2) {
          var c = s2.cloudSync || {};
          return set({ cloudSync: { auto: false, rev: {}, snap: {}, dirty: [], lastUp: c.lastUp || 0, lastDown: c.lastDown || 0 } });
        });
      });
    });
  }
  // 帳號 id（登入回應的 account.id、/me 的 id）；沒有＝""
  function accountIdOf(a) { return a && typeof a.id === "string" ? a.id : ""; }
  function saveSignedIn(api, j) {
    if (!j || !j.token) throw CloudError("bad_response");
    var email = (j.account && j.account.email) || j.email || "";
    var id = accountIdOf(j.account);
    var saved = function (email, id) { var a = { api: api, token: j.token, email: email }; if (id) a.id = id; return a; };
    return replaceOldLogin(j.token, email).then(function () {
      return Promise.all([set({ cloudAccount: saved(email, id) }), remove("cloudSignedOut")]);
    }).then(function () {
      if (email) return email;
      return authed("GET", "/me").then(function (me) {
        return set({ cloudAccount: saved(me.email || "", id || accountIdOf(me)) }).then(function () { return me.email || ""; });
      }).catch(function () { return ""; });
    });
  }
  // auth.html：網址上的 { code, state, error } → 換 token。回傳 { status, back, purpose, provider, ... }：
  //   signed_in（email、isIdentityAdded＝這次剛把登入方式加進既有帳號、isNewAccount＝這次剛建的帳號）：已存好帳號
  //   email_required、link_confirmation_required（flow＝伺服器的回應）：要做 email 驗證
  //   reauthenticated（expiresAt）、linked（account）：重新登入、加入登入方式完成
  // 錯誤：伺服器的代碼（bad_code、reauth_identity_mismatch…）；登入方式已被別的帳號使用一律 merge_not_supported（不做合併）
  function finishLogin(params) {
    return get("cloudAuthPending").then(function (s) {
      var p = s.cloudAuthPending;
      if (params.error) throw CloudError(params.error);
      if (!p || !params.code || params.state !== p.state || Date.now() - p.t > PENDING_MAX_MS) throw CloudError("bad_state");
      var base = { back: p.back || "", purpose: p.purpose || "", provider: p.provider || "google" };
      var body = { code: params.code, state: params.state, code_verifier: p.verifier, apiVersion: API_VERSION, client: clientInfo() };
      var loc = locale();
      if (loc) body.locale = loc;
      var needToken = p.purpose === "reauth" || p.purpose === "link";
      if (p.purpose === "reauth") body.reauth = true;
      if (p.purpose === "link") body.link = true;
      return remove("cloudAuthPending")
        .then(function () { return needToken ? account() : null; })
        .then(function (acc) {
          if (needToken && !acc) throw CloudError("not_logged_in");
          return Promise.resolve(p.accountProof ? challengeOf(acc.token) : null).then(function (proof) {
            if (proof !== (p.accountProof || null)) throw CloudError("not_logged_in");
            return request("POST", "/auth/oauth/exchange", body, acc ? acc.token : undefined);
          });
        })
        .then(function (j) {
          var st = (j && j.status) || (j && j.token ? "signed_in" : "");
          var out = Object.assign({}, base, { status: st });
          if ((p.purpose === "link" && st !== "linked" && st !== "merge_confirmation_required") ||
              (p.purpose === "reauth" && st !== "reauthenticated")) throw CloudError("bad_response");
          if (p.accountProof) {
            out.continuation = { state: p.state, accountProof: p.accountProof, after: p.after };
          }
          if (st === "signed_in") return saveSignedIn(p.api, j).then(function (email) { out.email = email; out.isIdentityAdded = j.isIdentityAdded === true; out.isNewAccount = j.isNewAccount === true; return out; });
          if (st === "email_required" || st === "link_confirmation_required") { out.flow = j; out.api = p.api; return out; }
          if (st === "reauthenticated") { out.expiresAt = j.expiresAt || 0; return out; }
          if (st === "linked") { out.account = j.account || null; return out; }
          if (st === "merge_confirmation_required") throw CloudError("merge_not_supported");
          throw CloudError("bad_response");
        })
        .catch(function (e) {
          if (e.code === "merge_not_supported" || e.code === "web_merge_not_supported") e.code = "merge_not_supported";
          e.provider = base.provider;
          e.back = base.back;
          throw e;
        });
    });
  }
  // email 驗證（auth.html）：POST /auth/flows/<step>。一次只送一個（同一步送兩次伺服器回 409 flow_state）。
  // 完成登入（signed_in）就存帳號，回傳 { status: "signed_in", email, isNewAccount }；其他回傳伺服器的回應
  function flowStep(step, body, api) {
    return Promise.all([bbIsDevBuild(), get("devCodeSecret")]).then(function (a) {
      // 測試環境的驗證碼：只有開發版、而且本機設了 devCodeSecret 才帶（正式建置一律不帶）
      var headers = a[0] && a[1].devCodeSecret ? { "X-BB-Dev-Code-Secret": String(a[1].devCodeSecret) } : undefined;
      return request("POST", "/auth/flows/" + step, body, undefined, headers);
    }).then(function (j) {
      if (j && j.status === "signed_in") return apiBase().then(function (cur) { return saveSignedIn(api || cur, j); }).then(function (email) { return { status: "signed_in", email: email, isNewAccount: j.isNewAccount === true }; });
      return j || {};
    });
  }
  function flowEmail(flow, email, api) { var b = { flow: flow, email: email }, loc = locale(); if (loc) b.locale = loc; return flowStep("email", b, api); }
  function flowVerify(flow, code, api) { return flowStep("verify", { flow: flow, code: code }, api); }
  function flowConfirm(flow, accept, api) { return flowStep("confirm", { flow: flow, accept: !!accept }, api); }
  function logout(expectedToken) {
    return account().then(function (acc) {
      if (expectedToken !== undefined && (!acc || acc.token !== expectedToken)) throw CloudError("not_logged_in");
      // 本機立刻失去登入資格；伺服器撤銷舊 session 可以等網路。
      var local = clearLogin("logout", acc ? acc.token : undefined);
      var posted = acc ? request("POST", "/auth/logout", {}, acc.token, undefined, undefined, true).catch(function () {}) : Promise.resolve();
      return Promise.all([local, posted]).then(function (results) { return results[0]; });
    });
  }

  // ---- 備份內容 ----
  function syncState() {
    return get("cloudSync").then(function (s) {
      var c = s.cloudSync || {};
      return { auto: !!c.auto, rev: c.rev || {}, snap: c.snap || {}, dirty: c.dirty || [], lastUp: c.lastUp || 0, lastDown: c.lastDown || 0, lastErr: c.lastErr || "" };
    });
  }
  function saveSync(c) { return set({ cloudSync: c }); }
  // 本機設定 → { shared, extension }（只放 storage 裡有的欄位）
  function collect(fields) {
    fields = fields || EXT_FIELDS.concat(SHARED_FIELDS);
    return get(fields).then(function (items) {
      var out = { shared: {}, extension: {} };
      fields.forEach(function (k) { if (items[k] !== undefined) out[NS_OF[k]][k] = items[k]; });
      return out;
    });
  }
  function docs(expectedToken) { return authed("GET", "/me/settings", undefined, expectedToken); }
  function docOf(all, ns) { var d = all && all[ns]; return d && typeof d === "object" ? { data: d.data || {}, rev: d.rev || 0, updatedAt: d.updatedAt || 0, updatedBy: d.updatedBy || "" } : { data: {}, rev: 0, updatedAt: 0, updatedBy: "" }; }
  // 把 fields 寫進雲端的 ns、drop 裡的欄位從雲端刪掉（本機沒存值＝預設值，不刪的話之前備份的舊值會一直留著、還原時又被拿回來）。
  // 以雲端目前那份為底（保留不認得的欄位），409 就拿最新的再蓋一次（最多 3 次）
  function putMerged(ns, base, fields, drop, expectedToken) {
    var tries = 0;
    function attempt(cur) {
      var data = {};
      for (var k in cur.data) data[k] = cur.data[k];
      (drop || []).forEach(function (d) { delete data[d]; });
      for (var k2 in fields) data[k2] = fields[k2];
      return authed("PUT", "/me/settings/" + ns, { data: data, baseRev: cur.rev, client: CLIENT }, expectedToken).catch(function (e) {
        if (e.code === "conflict" && e.body && ++tries < 3) return attempt(docOf({ x: e.body.current }, "x"));
        throw e;
      });
    }
    return attempt(base);
  }
  // 雲端上次備份的摘要（視窗顯示「上次備份：時間、哪個用戶端」）
  function lastBackup(all) {
    var e = docOf(all, "extension"), s = docOf(all, "shared");
    var newest = e.updatedAt >= s.updatedAt ? e : s;
    // 被清空（data 是空的）也算沒有備份：還原時會是 no_backup
    var any = Object.keys(e.data).length || Object.keys(s.data).length;
    return newest.rev && any ? { at: newest.updatedAt, by: newest.updatedBy } : null;
  }
  function status() {
    return Promise.all([account(), syncState()]).then(function (a) { return { account: a[0], sync: a[1] }; });
  }
  function remoteInfo() { return docs().then(function (all) { return { last: lastBackup(all) }; }); }

  // 本擴充認得、但這次沒有值的欄位（ns 裡）
  function missing(ns, have) { return (ns === "shared" ? SHARED_FIELDS : EXT_FIELDS).filter(function (k) { return have[k] === undefined; }); }
  // 手動「備份到雲端」：本機的全部欄位蓋掉雲端（本機是預設值、沒存的欄位從雲端刪掉）
  function backup() {
    return Promise.all([docs(), collect(), syncState()]).then(function (a) {
      var all = a[0], local = a[1], c = a[2];
      return putMerged("shared", docOf(all, "shared"), local.shared, missing("shared", local.shared))
        .then(function (sh) { return putMerged("extension", docOf(all, "extension"), local.extension, missing("extension", local.extension)).then(function (ex) { return [sh, ex]; }); })
        .then(function (r) {
          c.rev = { shared: r[0].rev, extension: r[1].rev };
          c.snap = snapOf(local);
          c.dirty = [];
          c.lastUp = Date.now();
          c.lastErr = "";
          return saveSync(c).then(function () { return { at: c.lastUp }; });
        });
    });
  }
  function snapOf(local) {
    var snap = {};
    ["shared", "extension"].forEach(function (ns) { for (var k in local[ns]) snap[k] = J(local[ns][k]); });
    return snap;
  }
  // 雲端的欄位 → storage 的 patch（只收本擴充認得、型別合理的欄位）
  function patchFrom(all, skip) {
    var patch = {};
    [["shared", SHARED_FIELDS], ["extension", EXT_FIELDS]].forEach(function (p) {
      var data = docOf(all, p[0]).data;
      p[1].forEach(function (k) {
        if (skip && skip.indexOf(k) >= 0) return;
        if (data[k] === undefined || data[k] === null && k !== "cdnCountry") return;
        if ((k === "customHosts" || k === "reportHistory") && !Array.isArray(data[k])) return;
        patch[k] = data[k];
      });
    });
    return patch;
  }
  // 手動「從雲端恢復設定」：雲端的欄位整份蓋掉本機；雲端那份有備份、但沒有的欄位＝備份那台是預設值，本機也刪掉回到預設。
  // 還原＝不是新使用者：不再依 IP 選國家（countryAutoDone）、安裝後的自動優化取消（installTestPending）
  function restore() {
    return Promise.all([docs(), syncState()]).then(function (a) {
      var all = a[0], c = a[1];
      var patch = patchFrom(all);
      if (!Object.keys(patch).length) throw CloudError("no_backup");
      var clear = [];
      // 看雲端的資料、不看 patch：格式不對而沒收的欄位（雲端有值）不算
      ["shared", "extension"].forEach(function (ns) { var d = docOf(all, ns); if (d.rev) clear = clear.concat(missing(ns, d.data)); });
      applyUiPrefs(patch, clear);
      patch.countryAutoDone = true;
      patch.installTestPending = false;
      patch.cloudAppliedAt = Date.now();
      if (typeof patch.cdnMode === "string" && patch.cdnMode !== "custom" && patch.cdnMode !== "list") delete patch.cdnMode;
      var snap = {};
      for (var k in patch) if (NS_OF[k]) snap[k] = J(patch[k]);
      c.snap = snap;
      c.rev = { shared: docOf(all, "shared").rev, extension: docOf(all, "extension").rev };
      c.dirty = [];
      c.lastDown = Date.now();
      c.lastErr = "";
      // 先存同步狀態（snap＝還原後的值）再寫設定：自動同步開著時，background 看到的變動跟 snap 一樣，不會再傳回去
      clear.forEach(function (k) { c.snap[k] = J(undefined); });
      return remove("cdnListPending").then(function () { return saveSync(c); }).then(function () { return remove(clear); }).then(function () { return set(patch); }).then(function () { return { fields: Object.keys(patch).length }; });
    });
  }
  // 語言、主題：popup／歡迎頁有 i18n.js、theme.js 時順便寫進它們的 localStorage 與 uiMsgs（bridge 頁內提示用）；
  // 背景（自動同步）只寫 storage，popup 下次打開時以 storage 為準（popup.js 的比對）
  // clear：要回到預設的欄位（語言＝跟隨瀏覽器、主題＝跟隨系統）
  function applyUiPrefs(patch, clear) {
    clear = clear || [];
    if (clear.indexOf("uiLang") >= 0) { patch.uiMsgs = null; if (typeof window !== "undefined" && typeof window.setUiLangPref === "function") try { window.setUiLangPref("auto"); } catch (e) {} }
    if (clear.indexOf("uiTheme") >= 0 && typeof window !== "undefined" && typeof window.setUiTheme === "function") try { window.setUiTheme("system"); } catch (e) {}
    if (typeof patch.uiLang === "string") {
      if (typeof window !== "undefined" && typeof window.uiMessagesFor === "function") {
        try { patch.uiMsgs = window.uiMessagesFor(patch.uiLang); window.setUiLangPref(patch.uiLang); } catch (e) {}
      }
    }
    if (typeof patch.uiTheme === "string" && typeof window !== "undefined" && typeof window.setUiTheme === "function") {
      try { window.setUiTheme(patch.uiTheme); } catch (e) {}
    }
  }

  // ---- 自動同步（background）：單向，本機一改就上傳到雲端 ----
  // 不會從雲端拉回來（使用者決定：自動同步＝把本機的改動即時同步到雲端）。要拿雲端的設定用「從雲端恢復設定」（restore）。
  var AUTO_FIELDS = EXT_FIELDS.concat(SHARED_FIELDS);
  var pushTimer = null;
  var chain = Promise.resolve(); // 上傳一律排隊，不同時進行
  function queue(fn) { var p = chain.then(fn, fn); chain = p.catch(function () {}); return p; }

  // 打開自動同步：先把本機目前的設定整份備份上去（之後只送改了的欄位）；備份失敗就維持關閉
  function setAuto(on) {
    return syncState().then(function (c) {
      c.auto = !!on;
      c.dirty = [];
      return saveSync(c);
    }).then(function () {
      if (!on) return;
      return queue(backup).catch(function (e) {
        return syncState().then(function (c) { c.auto = false; return saveSync(c); }).then(function () { throw e; });
      });
    });
  }
  // storage 變動（background 的 onChanged）→ 跟上次上傳的值不同的欄位記成 dirty，2 秒後上傳
  function onLocalChange(changes) {
    var keys = Object.keys(changes).filter(function (k) { return AUTO_FIELDS.indexOf(k) >= 0; });
    if (!keys.length) return Promise.resolve(false);
    return Promise.all([syncState(), account()]).then(function (a) {
      var c = a[0];
      if (!c.auto || !a[1]) return false;
      var changed = keys.filter(function (k) { return J(changes[k].newValue) !== c.snap[k]; });
      if (!changed.length) return false;
      changed.forEach(function (k) { if (c.dirty.indexOf(k) < 0) c.dirty.push(k); });
      return account().then(function (current) {
        if (!current || current.token !== a[1].token) return false;
        return saveSync(c).then(function () {
          if (pushTimer) clearTimeout(pushTimer);
          pushTimer = setTimeout(function () { pushTimer = null; push(); }, PUSH_DELAY_MS);
          return true;
        });
      });
    });
  }
  // 上傳 dirty 欄位：以雲端目前那份為底（保留別台、App 的欄位），只蓋掉改了的欄位
  function push() {
    return queue(function () {
      return Promise.all([syncState(), account()]).then(function (a) {
        var c = a[0];
        if (!c.auto || !a[1] || !c.dirty.length) return;
        var token = a[1].token;
        // 登出可能發生在請求進行中：完成後不能寫回舊登入的同步進度。
        function updateIfCurrent(update) {
          return Promise.all([syncState(), account()]).then(function (state) {
            if (state[0].auto && state[1] && state[1].token === token) return update(state[0]);
          });
        }
        var dirty = c.dirty.slice();
        return Promise.all([docs(token), get(dirty)]).then(function (b) {
          // 被刪掉的欄位（例如「恢復原始設置」）也要從雲端刪掉
          var all = b[0], items = b[1], byNs = { shared: {}, extension: {} }, gone = { shared: [], extension: [] };
          dirty.forEach(function (k) { if (items[k] !== undefined) byNs[NS_OF[k]][k] = items[k]; else gone[NS_OF[k]].push(k); });
          var jobs = ["shared", "extension"].filter(function (ns) { return Object.keys(byNs[ns]).length || gone[ns].length; });
          return jobs.reduce(function (p, ns) {
            return p.then(function () {
              return putMerged(ns, docOf(all, ns), byNs[ns], gone[ns], token).then(function (d) {
                c.rev[ns] = d.rev;
                for (var k in byNs[ns]) c.snap[k] = J(byNs[ns][k]);
                gone[ns].forEach(function (g) { c.snap[g] = J(undefined); });
              });
            });
          }, Promise.resolve()).then(function () {
            return updateIfCurrent(function (now) {
              // 上傳期間又改了的欄位留著，下一輪再送
              now.dirty = now.dirty.filter(function (k) { return dirty.indexOf(k) < 0 || J(items[k]) !== c.snap[k]; });
              now.rev = c.rev; for (var k in c.snap) now.snap[k] = c.snap[k];
              now.lastUp = Date.now(); now.lastErr = "";
              return saveSync(now).then(function () { if (now.dirty.length) setTimeout(push, PUSH_DELAY_MS); });
            });
          });
        }).catch(function (e) { return updateIfCurrent(function (now) { now.lastErr = e.code || "error"; return saveSync(now); }); });
      });
    });
  }
  // ---- 帳號底下的節點清單（GET /me/node-lists?product=ext）----
  // 回 lists（建立得早的在前）。形狀看不懂就當成失敗（bad_response），不拿來用
  var NODE_LIST_KEY = "customNodeList";
  var NODE_LIST_MAX_HOSTS = 50;
  function isNodeList(l) {
    return !!l && typeof l.id === "string" && /^[0-9a-f]{32}$/.test(l.id) && typeof l.name === "string" && (l.hosts === null || Array.isArray(l.hosts));
  }
  function nodeLists(expectedToken) {
    return authed("GET", "/me/node-lists?product=ext", undefined, expectedToken).then(function (j) {
      var lists = j && Array.isArray(j.lists) ? j.lists : null;
      if (!lists || !lists.every(isNodeList)) throw CloudError("bad_response");
      return lists;
    });
  }
  // 一份清單能用的節點：只留過得了節點清單網域白名單（cdn-list.js 的 isHost）的，去重、最多 50 個。拿不到節點（hosts 是 null）→ null
  function nodeListHosts(list) {
    if (!list || !Array.isArray(list.hosts)) return null;
    var out = [];
    list.hosts.forEach(function (h) {
      h = typeof h === "string" ? h.trim().toLowerCase() : "";
      if (out.length < NODE_LIST_MAX_HOSTS && BBCdnList.isHost(h) && out.indexOf(h) < 0) out.push(h);
    });
    return out;
  }
  // 綁目前的登入用的記號：{ api, session（token 的 SHA-256） }；沒有 token → null。email 可能是空字串，不拿來綁
  function accountKey(acc) {
    if (!acc || !acc.token) return Promise.resolve(null);
    return fingerprint(acc.token).then(function (session) { return { api: acc.api, session: session }; });
  }
  function sameAccount(rec, key) { return !!rec && !!key && rec.api === key.api && rec.session === key.session; }
  // 選的清單（customNodeList）每個帳號各記一份，key 是帳號 id（cloudAccount.id，登入時存的）：同一個帳號重新登入、換帳號再換回來選擇都還在。
  // 沒有 id（這一版以前就登入的）才退回用這次的登入（token 的 SHA-256）當 key。回 Promise<key | null（沒登入）>
  var NODE_LIST_MAX_PICKS = 10; // 最多記最近選過的 10 個帳號
  function selectionKey(acc) {
    if (acc && acc.token && accountIdOf(acc)) return Promise.resolve(acc.api + "|account:" + acc.id);
    return accountKey(acc).then(function (key) { return key && key.api + "|session:" + key.session; });
  }
  // storage 的 customNodeList → { key: { id, hosts, at } }（格式不對的筆不算）
  function nodeListPicks(stored) {
    var m = stored && stored[NODE_LIST_KEY], out = {};
    if (!m || typeof m !== "object" || Array.isArray(m)) return out;
    Object.keys(m).forEach(function (k) {
      var e = m[k];
      if (e && typeof e === "object" && typeof e.id === "string") out[k] = e;
    });
    return out;
  }
  function pickOf(stored, key) {
    var picks = nodeListPicks(stored);
    return key && Object.prototype.hasOwnProperty.call(picks, key) ? picks[key] : null;
  }
  // 改目前的選擇（讀最新的 storage 再寫），只留最近的 NODE_LIST_MAX_PICKS 個帳號
  function updatePicks(key, entry, extra) {
    return get(NODE_LIST_KEY).then(function (stored) {
      var picks = nodeListPicks(stored), patch = extra || {};
      if (entry) picks[key] = entry; else delete picks[key];
      var keep = {};
      Object.keys(picks).sort(function (x, y) { return (Number(picks[y].at) || 0) - (Number(picks[x].at) || 0); })
        .slice(0, NODE_LIST_MAX_PICKS).forEach(function (k) { keep[k] = picks[k]; });
      patch[NODE_LIST_KEY] = keep;
      return set(patch);
    });
  }
  // GET /me/node-lists 的 10 分鐘快取（綁登入）：開 popup 不用每次都查。快取壞掉或是別的登入的就重問；失敗不快取
  var NODE_LIST_CACHE = "nodeListCache";
  var NODE_LIST_PICK = "nodeListAutoPick";
  var NODE_LIST_TTL_MS = 10 * 60 * 1000;
  var SESSION = chrome.storage.session || chrome.storage.local;
  function sessionGet(key) { return new Promise(function (r) { SESSION.get(key, function (s) { r((s || {})[key]); }); }); }
  function sessionSet(o) { return new Promise(function (r) { SESSION.set(o, function () { void chrome.runtime.lastError; r(); }); }); }
  function cachedNodeLists(acc) {
    return Promise.all([accountKey(acc), sessionGet(NODE_LIST_CACHE)]).then(function (a) {
      var key = a[0], c = a[1];
      if (!key) throw CloudError("no_token");
      if (sameAccount(c, key) && Date.now() - c.at < NODE_LIST_TTL_MS && Array.isArray(c.lists) && c.lists.every(isNodeList)) return c.lists;
      var at = Date.now();
      return nodeLists(acc.token).then(function (lists) {
        var o = {}; o[NODE_LIST_CACHE] = { api: key.api, session: key.session, at: at, lists: lists };
        return sessionSet(o).then(function () { return lists; });
      });
    });
  }
  function forgetNodeLists() {
    return new Promise(function (r) { SESSION.remove(NODE_LIST_CACHE, function () { void chrome.runtime.lastError; r(); }); });
  }
  // 目前的登入的帳號在這個瀏覽器選的是哪一份（沒有＝""）。回 Promise
  function selectedNodeListId(stored, acc) {
    return selectionKey(acc).then(function (key) { var e = pickOf(stored, key); return e ? e.id : ""; });
  }
  // 開關開著時的自訂節點列表：目前的登入（storage 的 cloudAccount）的帳號在這個瀏覽器選的那一份能用的節點；沒登入、沒選 → []。
  // stored：{ cloudAccount, customNodeList }。節點再過一次白名單（storage 的內容不當成可信）。回 Promise
  function selectedNodeHosts(stored) {
    return selectionKey(stored && stored.cloudAccount).then(function (key) { return nodeListHosts(pickOf(stored, key)) || []; });
  }
  // 接手時保留的節點（那個帳號那一筆的 kept）：開關打開後第一次自動選清單時，原本用自訂節點列表、目前的節點不在選的那一份裡，
  // 而且它是本機自訂節點列表（customHosts）裡的，就不改目前的節點、記在這裡（useNodeList 的 keep）。只有這一個節點、而且是目前的節點時才放行（background 的 accountNodeFix），
  // 不放進可選的節點、也不測。選的那一份要有節點、這個節點要過網域白名單（cdn-list.js 的 isHost）、不在那一份裡，否則不算（""）。
  // 使用者自己修改（換伺服器、換清單、從網頁匯入清單）之後就不算：換清單與匯入重寫那一筆、不帶 kept；目前的節點換了由 dropKeptNodes 清掉
  function keptOf(entry) {
    var hosts = nodeListHosts(entry) || [], k = entry && entry.kept;
    return typeof k === "string" && hosts.length > 0 && hosts.indexOf(k) < 0 && BBCdnList.isHost(k) ? k : "";
  }
  function keptNode(stored) {
    return selectionKey(stored && stored.cloudAccount).then(function (key) { return keptOf(pickOf(stored, key)); });
  }
  // 目前的節點（cdnHost）換了：每個帳號保留的節點只要不是新的節點就清掉（換回來也不再放行）
  function dropKeptNodes(cdnHost) {
    return get(NODE_LIST_KEY).then(function (stored) {
      var m = stored[NODE_LIST_KEY], next = {}, changed = false;
      if (!m || typeof m !== "object" || Array.isArray(m)) return;
      Object.keys(m).forEach(function (k) {
        var e = m[k];
        if (e && typeof e === "object" && "kept" in e && e.kept !== cdnHost) {
          e = Object.assign({}, e);
          delete e.kept;
          changed = true;
        }
        next[k] = e;
      });
      if (!changed) return;
      var o = {}; o[NODE_LIST_KEY] = next;
      return set(o);
    });
  }
  // 選用一份清單：記下這個帳號的選擇與它能用的節點（customNodeList，不寫 customHosts）。拿不到節點（null）或一個都不能用：列表是空的。
  // 正在用自訂節點列表、列表不是空的時，目前的節點不在新的列表裡就改用第一個，自動測速也改測新的列表
  // （其他情況由 background 的 accountNodeFix 換掉不能用的節點）。keep（接手時自動選的）：目前的節點過得了白名單就不改，記成保留的節點（keptOf）。
  // 清單的快取刪掉，下次重新拿。回能用的節點（null＝拿不到）
  function useNodeList(list, acc, keep) {
    var hosts = nodeListHosts(list);
    return Promise.all([selectionKey(acc), get(["cdnMode", "cdnHost", "customHosts"])]).then(function (a) {
      var key = a[0], items = a[1], patch = {};
      if (!key) throw CloudError("no_token");
      var entry = { id: list.id, hosts: hosts || [], at: Date.now() };
      if (hosts && hosts.length && items.cdnMode === "custom") {
        if (hosts.indexOf(items.cdnHost) < 0) {
          // 只保留使用者自己的自訂節點（還在本機的 customHosts 裡）；沒登入時清掉之後的節點是國家清單的，不保留
          var own = Array.isArray(items.customHosts) && items.customHosts.indexOf(items.cdnHost) >= 0;
          if (keep && own && typeof items.cdnHost === "string" && BBCdnList.isHost(items.cdnHost)) entry.kept = items.cdnHost;
          else patch.cdnHost = hosts[0];
        }
        patch.autoSpeedHosts = hosts;
      }
      return Promise.all([updatePicks(key, entry, patch), forgetNodeLists()]).then(function () { return hosts; });
    });
  }
  // 拿到帳號的清單（lists，成功的才傳進來）之後決定用哪一份，回選的編號（""＝沒選）：
  //   選的那一份還在：節點跟記下的不一樣（例如測速工具重新存過）就換成新的；
  //   還沒選、或選的那一份在帳號裡被刪掉了：有 source 是 "migrated" 的那一份就選它，沒有就清掉選擇（列表是空的）
  // keep：這是開關打開後自動接手（不是使用者自己切到自訂節點列表）；這個帳號還沒選過時才保留目前的節點（useNodeList 的 keep）
  function settleNodeList(lists, acc, stored, keep) {
    return selectionKey(acc).then(function (key) {
      var pick = pickOf(stored, key), cur = null;
      lists.forEach(function (l) { if (!cur && pick && l.id === pick.id) cur = l; });
      if (cur) {
        var hosts = nodeListHosts(cur) || [];
        if (Array.isArray(pick.hosts) && hosts.join("|") === pick.hosts.join("|")) return cur.id;
      } else {
        lists.forEach(function (l) { if (!cur && l.source === "migrated") cur = l; });
      }
      if (cur) return useNodeList(cur, acc, !!keep && !pick).then(function () { return cur.id; });
      return (pick ? updatePicks(key, null) : Promise.resolve()).then(function () { return ""; });
    });
  }
  // 功能開關 account_login 開著而沒有登入：本機的自訂節點全部清掉，結果只看設定、不看當下用的是哪個節點：
  //   customHosts 清空；用自訂節點列表時目前的節點（cdnHost）改成所在國家的第一個（沒有就全域預設）、自動測速（autoSpeedHosts）不測任何節點。
  //   上次測速的排序（speedOrder.video）只留節點清單裡的節點。
  //   沒用自訂節點列表時自動測速裡的自訂節點由 background 的 accountNodeFix 拿掉。customNodeList（依帳號記）不動。
  // background（頁面要設定前）與 popup（打開時、開關打開、登出）都呼叫這一個，開關要由呼叫端先確認是開著的。
  // 回 Promise<寫進 storage 的 patch | null（登入中、沒有節點清單、本來就是乾淨的）>
  function signedOutCustomPatch(s, data) {
    var patch = {};
    if (!Array.isArray(s.customHosts) || s.customHosts.length) patch.customHosts = [];
    if (s.cdnMode === "custom") {
      var host = BBCdnList.countryHosts(data, s.cdnCountry)[0] || BBCdnList.defaultHost(data);
      if (host && s.cdnHost !== host) patch.cdnHost = host;
      if (!Array.isArray(s.autoSpeedHosts) || s.autoSpeedHosts.length) patch.autoSpeedHosts = [];
    }
    var order = s.speedOrder;
    if (order && Array.isArray(order.video)) {
      var known = {};
      (data.options || []).forEach(function (o) { if (o && typeof o.value === "string") known[o.value] = true; });
      var video = order.video.filter(function (h) { return known[h] === true; });
      if (video.length !== order.video.length) patch.speedOrder = Object.assign({}, order, { video: video });
    }
    return Object.keys(patch).length ? patch : null;
  }
  function clearSignedOutCustom() {
    return Promise.all([get({ cloudAccount: null, cdnMode: null, cdnHost: null, cdnCountry: null, customHosts: [], autoSpeedHosts: [], speedOrder: null }), BBCdnList.load()]).then(function (a) {
      var s = a[0];
      if (s.cloudAccount && s.cloudAccount.token || !a[1]) return null;
      var patch = signedOutCustomPatch(s, a[1].data);
      return patch ? set(patch).then(function () { return patch; }) : null;
    });
  }
  // background：開關開著、用自訂節點列表、目前的登入還沒選過清單時，自動接手搬過去的那一份（settleNodeList，保留目前的節點）。
  // 同一個登入 10 分鐘內只試一次（不管成功失敗，免得拿不到清單時每次頁面要設定都重打）；同時只跑一個。回 Promise<這次有沒有試>
  var autoPicking = null;
  function autoPickNodeList(stored) {
    if (autoPicking) return autoPicking;
    var acc = stored && stored.cloudAccount;
    autoPicking = Promise.all([accountKey(acc), sessionGet(NODE_LIST_PICK)]).then(function (a) {
      var key = a[0], last = a[1];
      if (!key || sameAccount(last, key) && Date.now() - last.at < NODE_LIST_TTL_MS) return false;
      var o = {}; o[NODE_LIST_PICK] = { api: key.api, session: key.session, at: Date.now() };
      return sessionSet(o).then(function () { return cachedNodeLists(acc); }).then(function (lists) { return settleNodeList(lists, acc, stored, true); })
        .then(function () { return true; }, function () { return true; });
    }).catch(function () { return false; }).then(function (tried) { autoPicking = null; return tried; });
    return autoPicking;
  }

  // background 呼叫一次：接上 storage 變動；service worker 被收掉前還沒送出的改動，醒來時補送
  function attachBackground() {
    chrome.storage.onChanged.addListener(function (changes, area) { if (area === "local") onLocalChange(changes); });
    push();
  }

  var api = {
    requestWithToken: request,
    apiBase: apiBase, account: account, status: status, loginUrl: loginUrl, startLogin: startLogin, finishLogin: finishLogin, logout: logout,
    authed: authed, clearLogin: clearLogin, sessionRejected: sessionRejected, relogin: relogin,
    openLogin: openLogin, providers: providers, flowEmail: flowEmail, flowVerify: flowVerify, flowConfirm: flowConfirm, onSignedOut: onSignedOut,
    clientInfo: clientInfo, LOGIN_PAGE: LOGIN_PAGE, PROVIDERS: PROVIDERS,
    remoteInfo: remoteInfo, backup: backup, restore: restore, setAuto: setAuto, push: push, onLocalChange: onLocalChange, attachBackground: attachBackground,
    collect: collect, patchFrom: patchFrom, lastBackup: lastBackup, challengeOf: challengeOf,
    nodeLists: nodeLists, cachedNodeLists: cachedNodeLists, forgetNodeLists: forgetNodeLists, nodeListHosts: nodeListHosts, selectedNodeListId: selectedNodeListId,
    selectedNodeHosts: selectedNodeHosts, keptNode: keptNode, dropKeptNodes: dropKeptNodes, useNodeList: useNodeList, settleNodeList: settleNodeList, autoPickNodeList: autoPickNodeList,
    clearSignedOutCustom: clearSignedOutCustom,
    accountKey: accountKey, sameAccount: sameAccount, NODE_LIST_KEY: NODE_LIST_KEY, NODE_LIST_CACHE: NODE_LIST_CACHE, NODE_LIST_PICK: NODE_LIST_PICK,
    EXT_FIELDS: EXT_FIELDS, SHARED_FIELDS: SHARED_FIELDS, PUSH_DELAY_MS: PUSH_DELAY_MS
  };
  // Test seam: only the unit-test harness (test/helpers/load.mjs) defines __BCS_TEST__.
  if (globalThis.__BCS_TEST__ && typeof globalThis.__BCS_TEST__.register === "function") globalThis.__BCS_TEST__.register("cloud", api);
  return api;
})();
