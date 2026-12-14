// 發版用的完整打包：先跑一次 npm run build（dist/ 帶版本號的商店上傳 zip），
// 再打包 GitHub Release 的附件到 release/（不進版控）。Release 只放測速工具，不放擴充的離線安裝包：
//   CDNSpeedTest.exe                    CDN 測速工具（Windows）
//   CDNSpeedTest.json                   exe 的版本與 sha256（已安裝的 exe 讀 Latest 的這個檔自我更新）
// Mac 版（CDNSpeedTest-mac.zip）由 GitHub Actions 打包，/release 另外放進 release/。
// 檔名不帶版本號：教學文件用 releases/latest/download/<檔名> 下載，換版也不會失效。
//
// 用法：
//   npm run package   # 只能在 Windows 跑（要打包 exe）；只要商店用的 zip 就跑 npm run build
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const OUT = path.join(ROOT, "release");

function run(cmd, args) {
  const r = spawnSync(cmd, args, { cwd: ROOT, stdio: "inherit" });
  if (r.status !== 0) {
    console.error(`\n✘ 失敗：${cmd} ${args.join(" ")}`);
    process.exit(r.status || 1);
  }
}

if (process.platform !== "win32") {
  console.error("CDNSpeedTest.exe 只能在 Windows 打包；只要擴充的商店上傳 zip 請跑 npm run build。");
  process.exit(1);
}

// 1. 商店上傳用（dist/，檔名帶版本）
run(process.execPath, [path.join(ROOT, "scripts", "build.mjs")]);

// 2. release/：先清空，避免上一版留下的檔案被一起上傳
fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(OUT, { recursive: true });
run("powershell", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File",
                   path.join(ROOT, "tools", "cdn-speedtest-app", "build.ps1")]);

console.log("\nrelease/");
for (const f of fs.readdirSync(OUT).sort()) {
  const size = fs.statSync(path.join(OUT, f)).size;
  console.log(`  ${f.padEnd(36)} ${(size / 1024).toFixed(0).padStart(7)} KB`);
}
