// 登記視窗（register.html?survey=<問卷 id>）的外框：頁首、視窗大小，內容交給選用模組 private/registration.js（BBRegistration.mount）。
// 登入在同一個視窗換頁（cloud-ui 的 back），登入完 auth.html 換回這一頁（auth.js 的 BACK_RE 收 register.html?survey=…）。
// 沒有選用模組（公開原始碼）時顯示「找不到這個頁面」
"use strict";
var SURVEY_ID = (function () {
  var id = new URLSearchParams(location.search).get("survey") || "";
  return /^[a-z0-9][a-z0-9-]{1,47}$/.test(id) ? id : "";
})();
document.documentElement.lang = uiLanguage();
(function () {
  var name = t("extName"), cut = name.indexOf(" - ");
  $("brand").textContent = t("brandName");
  $("tagline").textContent = cut > 0 ? name.slice(cut + 3) : "";
})();
// 寬度跟登入小視窗、auth.html 一樣（登入時同一個視窗換頁，不會忽寬忽窄）；高度跟著內容
bbFitWindow({ width: 440, minHeight: 560 });

function notFound() {
  var nf = BBFeatures.NOT_FOUND[uiLangCode()] || BBFeatures.NOT_FOUND.en;
  document.title = nf.title;
  var box = $("regMain");
  box.textContent = "";
  var h = document.createElement("h1"), p = document.createElement("p");
  h.textContent = nf.title;
  p.textContent = nf.body;
  h.style.cssText = "margin:40px 0 4px;font-size:20px;text-align:center";
  p.style.cssText = "margin:0;color:var(--muted);text-align:center";
  box.appendChild(h);
  box.appendChild(p);
}
BBFeatures.loadOptionalScript("private/registration.js").then(function (ok) {
  if (!ok || !window.BBRegistration) return notFound();
  window.BBRegistration.mount($("regMain"), { surveyId: SURVEY_ID, back: "register.html" + (SURVEY_ID ? "?survey=" + SURVEY_ID : "") });
});
