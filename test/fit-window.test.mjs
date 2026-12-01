// common.js 的 bbFitWindow：獨立視窗（popup 型）依內容調整大小
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createEnv, closeAll, plain, readSrc } from "./helpers/load.mjs";

after(closeAll);

// 視窗 365×540（外框寬 13、高 35），內容區 352×505 CSS px；縮放 100%
function boot({ shadowScreen = false, screenSize = { availWidth: 1920, availHeight: 1044 }, win = {} } = {}) {
  const html = `<!doctype html><html><body><main id="m" style="height:10px"></main></body></html>`;
  const env = createEnv({ html });
  const w = { id: 5, type: "popup", state: "normal", width: 365, height: 540, top: 0, left: 0, ...win };
  env.updates = [];
  env.chrome.windows = {
    getCurrent: (cb) => cb({ ...w }),
    update: (id, p, cb) => { env.updates.push(plain(p)); Object.assign(w, p); cb && cb(); }
  };
  env.chrome.tabs.getCurrent = (cb) => cb({ id: 9 });
  env.chrome.tabs.getZoom = (id, cb) => cb(1);
  Object.defineProperty(env.window, "innerWidth", { configurable: true, get: () => w.width - 13 });
  Object.defineProperty(env.window, "innerHeight", { configurable: true, get: () => w.height - 35 });
  // 頁面的全域 function screen() 會變成 window 自己的 screen 屬性
  if (shadowScreen) Object.defineProperty(env.window, "screen", { configurable: true, writable: true, value: function screen() {} });
  else Object.defineProperty(env.window, "screen", { configurable: true, value: { availTop: 0, availLeft: 0, ...screenSize } });
  env.load("common.js");
  return env;
}

test("grows a popup window to the content width and minimum height (window size in the same units as CSS px at 100% zoom)", async () => {
  const env = boot();
  env.window.bbFitWindow({ width: 440, minHeight: 560 });
  await env.settle(150);
  assert.deepEqual(env.updates[0], { width: 453, height: 595 });
  env.close();
});

test("a page whose global `screen` hides window.screen still grows the window (it used to be capped at its current size)", async () => {
  const env = boot({ shadowScreen: true });
  assert.equal(typeof env.window.screen, "function");
  env.window.bbFitWindow({ width: 440, minHeight: 560 });
  await env.settle(150);
  assert.deepEqual(env.updates[0], { width: 453, height: 595 });
  env.close();
});

test("never larger than the screen's available area; moved up when it would run off the bottom", async () => {
  const env = boot({ screenSize: { availWidth: 1920, availHeight: 500 }, win: { top: 300 } });
  env.window.bbFitWindow({ width: 440, minHeight: 560 });
  await env.settle(150);
  assert.deepEqual(env.updates[0], { width: 453, height: 500, top: 0 });
  env.close();
});

test("normal (non-popup) or maximized windows are left alone", async () => {
  for (const win of [{ type: "normal" }, { state: "maximized" }]) {
    const env = boot({ win });
    env.window.bbFitWindow({ width: 440, minHeight: 560 });
    await env.settle(150);
    assert.deepEqual(env.updates, [], JSON.stringify(win));
    env.close();
  }
});

test("auth.js must not declare a global named screen (it hides window.screen from bbFitWindow)", () => {
  assert.doesNotMatch(readSrc("auth.js"), /^\s*(function|var|let|const)\s+screen\b/m);
});
