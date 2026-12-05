# Privacy Policy

**BiBoost (Bilibili CDN Switcher)**

Last updated: 2026-12-05

---

## What this extension does

This extension intercepts and rewrites the video-CDN network requests your browser sends to `bilibili.com`, replacing the default node with a faster one for regions such as Taiwan/Singapore, to improve playback on the bilibili web player. All rewriting happens **entirely inside your own browser** and never passes through any third-party server.

## What data we collect

**No personal data is collected or uploaded in normal use. Data is sent to the author only when you explicitly press "Send" in "Report a problem"** (see "Problem reports" below). All statistics are at country level, with no IP and no way to identify an individual: a daily per-country count of announcement downloads (see "Announcements"), the sampled playback heartbeat and "region-locked" counts (see "Anonymous usage statistics"), and how surveys are used (see "Surveys"). In addition, surveys you choose to fill in are sent to the author (see "Surveys"). Specifically:

- We do not read, log, or upload your account information or cookie contents, with two exceptions. (1) When you use the "Old / new homepage" switch in Advanced settings, the extension reads and writes two site-preference cookies of bilibili (`user_site` and `default_sites`, which only record whether you want the old or the new homepage) inside your browser; these two values never leave your computer. (2) When the extension gets playback data from the BiBoost server, it reads your bilibili `SESSDATA` cookie and forwards it as described under "Playback data from the BiBoost server" below. No other cookie is read
- No analytics, tracking, or advertising SDKs are used (no Google Analytics), and individual users are never tracked
- Apart from problem reports and survey answers you choose to send, the playback-data requests described under "Playback data from the BiBoost server", the content-free count requests described under "Anonymous usage statistics", and the survey usage described under "Surveys", no data is ever sent to the extension author or any third party (the extension **downloads** announcements, the node list, feature settings and survey questions from the author's server, and the requests themselves carry no data, except that the node list request carries your sign-in token when you are signed in to a BiBoost account — see "Announcements", "Node list and feature settings" and "Surveys" below)
- Your settings in the popup (e.g., selected CDN node, toggle states) are stored only via the browser's built-in `chrome.storage.local`, on **your own device**. They are never synced to any cloud service and never leave your computer
- So that a problem report can show what happened before the problem, the extension keeps the last 10 minutes of its own activity (node switches, auto-switches, failed segment requests, download speed, etc.) **inside your browser** in `chrome.storage.session`, which is cleared when the browser closes. It never leaves your computer unless you send a report

## Anonymous usage statistics

To know roughly how many people use the extension at the same time (this affects server bandwidth and capacity) and how many people run into content that is not available in their region, the extension sends two kinds of requests with **no content at all** to the author's server (Cloudflare Workers, `https://api.biboost.app/v1/telemetry/*`):

- **Sampled playback heartbeat**: only about 10% of installs send it (decided by a random draw on your device the first time one would be sent; only "picked or not" is stored). While a video is playing, one request is sent at each whole 5-minute mark; each tab counts separately.
- **Region-locked count**: one request when bilibili reports that a video is "not available in your region".

Both are plain POST requests with **no body and no cookies**. The server only works out your **country** from the connection IP and adds one to "this 5-minute slot, this country" or "this day, this country". It does **not** store your IP or User-Agent, which videos you watch or what type they are, and there is no identifier that could link a count back to you. The aggregated numbers are kept long-term; failed requests are not retried. In Firefox they are only sent if you grant the "technical and interaction data" permission (Firefox treats anonymous usage statistics as an optional permission); you can grant it with the checkbox on the last page of a survey and revoke it at any time under "Permissions and data" on the add-on management page. The same applies to survey usage (see below).

## Surveys

The extension sometimes shows a short survey on bilibili pages; each survey says what it is about and what it is for. Surveys are **entirely voluntary** — close one any time with the × or Esc. To avoid getting in your way:

- A survey only appears when you are not watching a video (when you open the home page, or after a video finishes) — never while a video is playing, paused or in full screen.
- A survey you closed or finished does not appear again automatically; after you close or finish one, the next one waits at least 3 days; if one appeared today and you left it without closing or finishing it, no other survey appears that day. Nothing appears in the first 3 days after installing.
- Some surveys relate to a specific situation (for example, a video that is not available in your region) and may appear right then.
- You can also open a survey from a link in an announcement; a survey you already finished can be filled in again from there, and the new answers replace your previous ones.

Data:

- The list of surveys is downloaded from the author's server (`https://api.biboost.app/v2/surveys`, a plain GET carrying only your UI language and the extension version, with no cookies). Users whose IP is in mainland China do not see surveys.
- After each question, your answers so far are sent to the server, so a partly finished survey is kept. Each response is identified by a random ID generated for that survey only — not a device identifier and not used to track you; filling a survey in again reuses the same ID and replaces the previous answers.
- To prevent mass duplicate submissions, the server keeps a cryptographically hashed form of your IP with each response (it cannot be turned back into the original IP). It is used only to detect duplicate submissions, is never displayed or exported, and is not used for anything else.
- Sent with the answers automatically: your **country** (worked out from the connection IP), browser type, extension version, which entry point opened the survey, UI language, a bracket for how long it has been installed (under 7, 7–30, 30–90, over 90 days), and whether you use custom nodes (yes/no).
- Usage: when a survey appears, page changes (how long each page was open), the page where it was closed, completion, and a daily per-country count of whether a survey appeared or was held back (for example by the cooldown). This is used to improve surveys and avoid getting in your way; again only the country is recorded, never the IP. In Firefox it is only sent if you grant the "technical and interaction data" permission.
- If a survey asks for your email: **a response that includes your email is linked to it and is no longer anonymous**; the email is used only for the purpose stated in the survey and is never given to third parties. Email fields are always optional. In Firefox, entering an email makes Firefox ask whether to allow the "personally identifiable information" permission.
- Responses and statistics are kept long-term.
- Locally (`chrome.storage.local`), only when each survey appeared, was closed or was finished, any answers in progress, and a cache of the survey list are kept.
- The browser's `chrome.storage.sync` keeps which surveys you have finished: the time each was finished and the response ID above (no answers). It is shared by devices signed in to the same browser account with sync on, so a survey you finished does not appear automatically on another computer or after reinstalling; if sync is unavailable it is stored locally only.

## Playback data from the BiBoost server

When the bilibili player cannot get playback data for a video, you can have the extension get it from the BiBoost server instead (an item in the popup's Advanced settings, which you can turn off at any time). In that case:

- The extension sends the player's request parameters for that episode, a signed token identifying your BiBoost account, and your bilibili `SESSDATA` cookie (if you are signed in to bilibili) over HTTPS to `https://api.biboost.app/unlock/playurl`. The server forwards the request and your `SESSDATA` to bilibili through one of our relays, so that bilibili can answer whether you may watch that video, and passes bilibili's answer back unchanged. The video itself never goes through our servers.
- Your `SESSDATA` is only forwarded. We do not store it, log it, or use it for anything else, and it never appears in any log, error message or statistic. The only thing derived from it is a one-way hash, used together with a hash of the request as a short-lived cache key (kept for at most 2 hours) so the same request is not sent to bilibili twice; the hash cannot be turned back into your `SESSDATA`.
- To limit abuse, the server counts requests per BiBoost account over the last hour. It also keeps per-relay success and failure counts, with no account, `SESSDATA` or video ID.
- When the option is off, or not available to you, none of this happens and no request is sent.

## Permissions used

| Permission | Purpose |
|---|---|
| `storage` | Save your popup settings locally so they persist across browser restarts |
| `cookies` | When you use the "Old / new homepage" switch in Advanced settings: reads and writes two site-preference cookies of bilibili.com (`user_site`, `default_sites`). When the extension gets playback data from the BiBoost server: reads bilibili's `SESSDATA` cookie for that request only (see "Playback data from the BiBoost server"). No other cookie is read |
| `scripting` | Registers, at runtime, a script that is packaged in the extension on bilibili episode pages, only when "Playback data from the BiBoost server" is available to you. No code is downloaded |
| `alarms` | When downloading the node list fails (for example right after boot, before the network is up), retry periodically in the background until the list is obtained |
| `*://*.bilibili.com/*` (host permission) | Read and rewrite the host of video-CDN network requests to bilibili.com — the extension's sole core function |

No other permissions are requested (no tab content, no full browsing history, no access to other sites).

## Automatic country selection by IP

When the extension is installed or updated (in the background), or when you open a bilibili page or the popup before a country has been chosen, the extension asks bilibili's own `https://api.bilibili.com/x/web-interface/zone` which country your IP is in, to pick the country of the node list automatically (the automatic choice happens only once — after you change the country yourself it is never changed automatically again).

- The request goes only to bilibili.com (a site the extension already has permission for and that you connect to anyway when watching bilibili), **without cookies**, and never to the author or any third party.
- The result (country, province, ISP, IP) is stored locally in `chrome.storage.local` for choosing the country and for the diagnostics attached to problem reports; it is refreshed when older than 24 hours the next time you open the popup or the report form. Apart from problem reports you choose to send, it is never uploaded anywhere.

## Announcements

The announcement bar on the popup's main screen, and the announcement window it opens, download announcements (data about ongoing prize draws, and general announcements written by the author) from an endpoint run by the author (Cloudflare Workers, `https://api.biboost.app/v2/announcements`) when you open the popup, at most once every 15 minutes (this continues while the bar is closed, so it knows when a new announcement appears).

- It is a plain download (GET) **with no cookies and no data attached**.
- The endpoint keeps an aggregate count of downloads per day, per country (as determined from the connecting IP) and per browser (Chrome / Edge / Firefox / Safari), to understand how usage is spread across countries. **Your IP is not recorded**, nor is your User-Agent or anything else that could identify you. The counts are stored in Cloudflare Workers Analytics Engine for 3 months. No other access logs are kept.
- Some announcements are limited to certain countries. Which ones to show is decided **by the extension itself** from the country already stored on your device (the result of "Automatic country selection by IP" above); the extension never sends that stored country.
- Only data is downloaded and no downloaded code is ever run: prize-draw text is composed by the extension itself; general announcements keep only layout tags such as headings, paragraphs, lists, tables and links, and never load images or other external resources.
- The downloaded list and your close record are stored locally in `chrome.storage.local`.

## Node list and feature settings

The recommended node list for each country, and the setting for which features are currently available, are served by the author's server so they can be updated without a new release:

- The node list is downloaded from `https://api.biboost.app/me/cdn-list`, checked at most once every 6 hours; if the download fails, `alarms` retries every minute until it succeeds (every 6 hours when the server declines to provide it). Feature settings are downloaded from `https://api.biboost.app/v1/features` when you open the popup or the welcome page, and hourly in the background.
- Both are plain downloads (GET) **with no cookies**. Feature settings requests carry no data; node list requests carry your sign-in token when you are signed in to a BiBoost account, so the server can tell which account is asking, and carry no data when you are not.
- Everything downloaded is signed by the author; the extension verifies it with a built-in public key and ignores anything that fails, and the node list only accepts the CDN domains bilibili videos use. No code is ever downloaded or run.
- The downloaded content is stored locally in `chrome.storage.local`.

## Problem reports

"Report a problem / Request a feature" opens a separate report window. **Only when you press "Send"** is the following sent over HTTPS to an endpoint run by the author (Cloudflare Workers), which stores it in the author's **private** GitHub repository and opens an issue in the public project repository so you can track progress:

- The problem type, description and (optional) contact you entered. If the contact is an email address, a confirmation email with the issue link is sent to you from the author's Gmail; replying to it reaches the author's inbox. It is not used for anything else
- For problem reports (not feature requests), attached diagnostics: extension version and settings, browser and OS, time zone and connection type, your **IP address, ISP and province** (from the bilibili zone API above), the IDs of the bilibili videos / live rooms viewed now and within the last 10 minutes, the CDN node in use, download speed, buffering and stall state, auto-switch history, and your actions in the extension during those 10 minutes (node, country and toggle changes, speed tests)

The full diagnostics are shown on the form before sending so you can review them word by word; feature requests carry no diagnostics. On Firefox, the first time you send a problem report Firefox will additionally ask whether to allow the extension to collect the data above; you can revoke this at any time under "Permissions and data" in the Add-ons Manager. The public issue contains only your description and a de-identified summary (version, browser, country, node) — **never** your IP, ISP, contact or video IDs. The full diagnostics are visible to the author only, used solely to investigate that report, and deleted once it is resolved. Apart from the country-level announcement download counts described above, the endpoint keeps no access logs.

## Tips and the supporter leaderboard

The tip button in the popup opens the support page on the website, `https://biboost.app/donate`, in a new tab (not available in the Safari version); the address carries only your interface language (e.g. `?lang=en`). The extension itself collects, stores and sends no tip-related data at all. Supporter IDs and board details saved in the browser by older versions of the extension are never read or sent by the current version.

## The support page on the website

What follows describes the website `biboost.app/donate`, not the extension; it applies only when you go to that website and tip yourself.

- When opened, it downloads the leaderboard from the author's endpoint (`https://api.biboost.app/v1/donors`). This is a plain download (GET) **with no cookies and no data attached**.
- The support page creates a random supporter ID and keeps it, together with the name and avatar you choose for the board, in the website's localStorage (in the browser you use only).
- **Only when you press pay** are your supporter ID, display name, avatar (the number of a preset avatar, or the image you upload, resized to 128×128), amount, currency, interface language and browser type sent over HTTPS to the endpoint above, which creates a Stripe payment page and records it in the author's database (Neon), together with the **country** derived from your connection's IP (the IP itself is not stored). Payment is completed on Stripe's page; the website and the author **never see your card or account details**. Stripe notifies the author of the result (amount, fees, payment method, payment time, billing-address country and the email you entered at Stripe), which is recorded for the leaderboard and bookkeeping. Tips paid with the same email from different devices are combined under one supporter (the email is never shown).
- The leaderboard **publicly** shows your display name, avatar, and total amount (in USD) and number of tips; the supporter ID itself is never shown (only a hash of it). A blank name is shown as anonymous. The author may remove inappropriate names or avatars.

## Changes to this policy

Any material change to this policy will be reflected by updating the "Last updated" date at the top of this file, and mirrored in the privacy sections of the relevant stores (Chrome Web Store / Firefox Add-ons / Edge Add-ons / Safari App Store).

## Contact

For any privacy-related questions, please reach out via [GitHub Issues](https://github.com/a0972199950/biboost/issues) or the problem-report form inside the extension.
