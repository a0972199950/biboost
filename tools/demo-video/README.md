# BiBoost demo video: predictive node switch

Scripts used to record and edit the "predict slow node → background test → switch before stall" demo.
No product code is changed. The scripts run against an unpacked copy of `dist/` in a work dir (`SCRATCH` in `common.mjs`), together with a Netscape cookie file there. Never commit the cookie file.

1. `record.mjs <take>`: captures `raw.mkv` plus `events.jsonl` (extension journal, CDN requests, playback samples).
2. `make_spec.py <take>`: builds the edit list, zooms and captions, each anchored to logged events.
3. `post.py raw.mkv spec.json out.mp4`: renders the final cut.

`take6/` holds the timeline and spec of the delivered take. `run_speedtest.py` wraps the CDN speed test for a proxied container.
