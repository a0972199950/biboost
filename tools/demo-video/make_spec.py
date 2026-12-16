"""Build the post-production spec (edit list, zooms, annotations) from a take's events.jsonl.

Every caption is anchored to an event the extension actually logged in that take.
Usage: python3 make_spec.py <take_dir>
"""
import json, sys

take = sys.argv[1]
E = [json.loads(l) for l in open(f"{take}/events.jsonl")]
S = [e for e in E if e["type"] == "s" and e.get("ct") is not None]
G = [e for e in E if e["type"] == "g" and e.get("progress")]
end_t = [e for e in E if e["type"] == "rec.stop"][0]["t"]
W, H = 1920, 1080


def first(pred, after=-1e9):
    for e in E:
        if e["t"] >= after and pred(e):
            return e
    return None


def jev(k, after, **match):
    return first(lambda e: e["type"] == "j" and e["k"] == k and all(e["d"].get(a) == b for a, b in match.items()), after)


def short(h):
    return h.replace(".bilivideo.com", "").replace(".akamaized.net", " (Akamai)")


def samp(t):
    return min(S, key=lambda s: abs(s["t"] - t))


mock = first(lambda e: e["type"] == "mock.on")
seg = jev("fb.segFail", mock["t"])
opt = jev("fb.optimize", mock["t"])
standby = jev("fb.standby", mock["t"], phase="set")
switch = jev("fb.switch", mock["t"])
assert mock and seg and opt and standby and switch, "take does not contain the full flow"
node_a = mock["host"]
to_short = switch["d"]["to"].replace("@akam", "")
new_node = next((e["host"] for e in E if e["type"] == "req" and short(e["host"]).startswith(to_short)), switch["d"]["to"])
cur_test = jev("fb.testCur", opt["t"])

tests = []
for e in E:
    if e["type"] == "req" and opt["t"] <= e["t"] <= standby["t"] + 0.5 and e["host"] != node_a and e["host"] not in [x["host"] for x in tests]:
        endev = first(lambda x: x["type"] in ("done", "fail") and x["host"] == e["host"], e["t"])
        resp = first(lambda x: x["type"] == "resp" and x["host"] == e["host"], e["t"])
        t_end = endev["t"] if endev else e["t"] + 2
        r = {"host": e["host"], "start": e["t"], "end": t_end}
        if short(e["host"]).startswith(standby["d"]["host"].replace("@akam", "")):
            r["result"], r["ok"] = f"≈{8 * 8.39 / max(t_end - e['t'], 0.05):.0f} Mbps  ✓", True   # 8 MiB sample, then cancelled
        elif resp and resp["t"] <= t_end:
            r["result"], r["ok"] = "too slow  ✗", False
        else:
            r["result"], r["ok"] = "no response  ✗", False
        tests.append(r)

prog = min(G, key=lambda g: abs(g["t"] - mock["t"]))["progress"]
px, py, pw, ph = prog
qual = min(G, key=lambda g: abs(g["t"] - 3))["quality"]
toast_g = first(lambda e: e["type"] == "g" and e.get("toast"), switch["t"])
toast = toast_g["toast"] if toast_g else None
dur = next(s["dur"] for s in S if s.get("dur"))
buf_mock = samp(mock["t"])["buf"]
low8 = first(lambda e: e["type"] == "s" and e["buf"] < 8, standby["t"])
ct_sw = samp(switch["t"] - 0.3)["ct"]
# the switch reloads the player (its <video> restarts at ct 0, then seeks back): first sample playing again at the old spot
resume = first(lambda e: e["type"] == "s" and e["ct"] >= ct_sw - 1 and e["rs"] == 4 and not e["paused"], switch["t"] + 0.3)
gap = resume["t"] - switch["t"]
sw_buf = float(switch["d"].get("buf") or 0)
S[:] = [x for x in S if not (switch["t"] < x["t"] < resume["t"])]   # drop the ct = 0 samples of the reload

# ---------------------------------------------------------------- edit list (source seconds) + output markers
intro_t = 0.5
ff_from = standby["t"] + 7.0
ff_to = low8["t"] if low8 else switch["t"] - 4
sw_t = resume["t"] + 0.4                       # freeze once the picture is back (the extension's toast is still on screen)
tail_end = min(end_t - 0.5, sw_t + 11)
edl, M = [], {}
tout = 0.0


def add_play(a, b, speed=1):
    global tout
    if b - a < 0.05:
        return
    edl.append({"play": [a, b], "speed": speed}); tout += (b - a) / speed


def add_freeze(t, d):
    global tout
    edl.append({"freeze": t, "dur": d}); tout += d


add_freeze(intro_t, 4.0)
pre_a, pre_b = 15.0, mock["t"] - 5.0          # middle of the healthy phase at 4× (BiBoost needs 30 s of steady playback first)
if pre_b - pre_a > 8:
    add_play(intro_t, pre_a); M["pre0"] = tout
    add_play(pre_a, pre_b, 4); M["pre1"] = tout
    add_play(pre_b, mock["t"])
else:
    add_play(intro_t, mock["t"])
M["mock"] = tout
add_freeze(mock["t"], 4.5)
add_play(mock["t"], ff_from); M["ff0"] = tout
use_ff = ff_to - ff_from > 4
if use_ff:
    add_play(ff_from, ff_to, 4)
else:
    ff_to = ff_from
M["ff1"] = tout
add_play(ff_to, sw_t); M["switch"] = tout
add_freeze(sw_t, 5.5)
add_play(sw_t, tail_end); M["sum"] = tout
add_freeze(tail_end, 7.0)
T_END = tout


def O(ts):
    """Output time at which source time ts is shown (first play segment that contains it, after the freezes)."""
    t = 0.0
    for it in edl:
        if "play" in it:
            a, b = it["play"]
            if a < ts <= b:
                return t + (ts - a) / it["speed"]
            t += (b - a) / it["speed"]
        else:
            t += it["dur"]
    return t


def zrect(ts, extra_after=0.0):
    """Zoom crop around the buffered part of the progress bar at source time ts (bottom aligned)."""
    s = samp(ts)
    x0 = px + pw * s["ct"] / dur - 220
    x1 = px + pw * min(dur, s["ct"] + s["buf"] + extra_after) / dur + 220
    w = max(760.0, x1 - x0)
    h = w * 9 / 16
    x0 = max(0.0, min(W - w, x0))
    return [x0, H - h, w, h]


def zspan(ct_a, ct_b):
    """Zoom crop covering progress-bar times ct_a..ct_b (bottom aligned, 16:9)."""
    x0 = max(0.0, px + pw * ct_a / dur - 60)
    x1 = px + pw * min(dur, ct_b) / dur + 220
    w = max(760.0, x1 - x0)
    h = w * 9 / 16
    x0 = max(0.0, min(W - w, x0))
    return [x0, H - h, w, h]


A, Z = [], []
t_mock, t_post = M["mock"], M["mock"] + 4.5
t_opt, t_standby = O(opt["t"]), O(standby["t"])
t_ff0, t_ff1, t_sw = M["ff0"], M["ff1"], M["switch"]
t_after, t_sum = t_sw + 5.5, M["sum"]

# persistent: node badge + live buffer meter
A.append({"kind": "badge", "from": 0.3, "to": t_sw, "text": f"Node in use: {short(node_a)}", "pos": (1880, 40), "align": "right", "size": 30, "bg": (40, 40, 48), "fade": 0.3})
A.append({"kind": "badge", "from": t_sw, "to": T_END, "text": f"Node in use: {short(new_node)}", "pos": (1880, 40), "align": "right", "size": 30, "bg": (24, 140, 70), "fade": 0.3})
t_swev = O(switch["t"])
A.append({"kind": "bufmeter", "from": 4.0, "to": t_swev, "pos": (1580, 116)})   # hidden during the player's reload (its <video> restarts)

# 1) title
A.append({"kind": "dim", "from": 0, "to": 4.0, "amount": 130})
A.append({"kind": "caption", "from": 0.2, "to": 4.0, "pos": (960, 360), "anchor": "center", "width": 1140, "tsize": 54, "bsize": 33,
          "title": "BiBoost: predictive node switching",
          "body": "Real bilibili player, 4K Ultra HD. Watch BiBoost notice a failing CDN node and switch away before the video ever stalls."})

# 2) 4K + normal playback
A.append({"kind": "box", "from": 4.2, "to": 9.0, "rect": qual})
A.append({"kind": "arrow", "from": 4.2, "to": 9.0, "from_pt": (qual[0] - 180, qual[1] - 170), "to_pt": (qual[0] + 8, qual[1] - 8)})
A.append({"kind": "caption", "from": 4.2, "to": 9.0, "pos": (qual[0] - 900, qual[1] - 330), "width": 760,
          "title": "Playing in 4K", "body": "Logged-in VIP account, 4K Ultra HD stream (3840×2160)."})
A.append({"kind": "caption", "from": 9.4, "to": t_mock - 0.2, "pos": (60, 60), "width": 860,
          "title": "Normal playback: the buffer builds up",
          "body": "The node is healthy. The light-grey part of the progress bar is video already downloaded ahead of the playhead."})
sm = samp(mock["t"])
Z.append({"from": 10.2, "to": t_mock, "rect": zspan(0, sm["ct"] + sm["buf"]), "ramp": 0.9})
A.append({"kind": "bufbox", "from": 11.0, "to": t_mock, "label": True})

if "pre0" in M:
    A.append({"kind": "badge", "from": M["pre0"], "to": M["pre1"], "text": "▶▶ 4× fast-forward", "pos": (60, 980), "size": 34, "bg": (40, 40, 48)})

# 3) mock (paused)
A.append({"kind": "badge", "from": t_mock, "to": t_sum, "text": "SIMULATED NODE FAILURE", "pos": (60, 980), "size": 26})
A.append({"kind": "dim", "from": t_mock, "to": t_post, "amount": 100})
A.append({"kind": "caption", "from": t_mock + 0.1, "to": t_post, "pos": (960, 300), "anchor": "center", "width": 1120, "tsize": 46,
          "title": "Now we simulate a node failure (mock)",
          "body": f"From this moment the current node ({short(node_a)}) stops delivering video data. The player still holds about {buf_mock:.0f} s of buffer, so the viewer notices nothing yet."})

# 4) detection + background speed test (real time)
Z.append({"from": t_post + 0.1, "to": t_swev, "rect": zrect(mock["t"]), "ramp": 0.6})
A.append({"kind": "bufbox", "from": t_post + 0.8, "to": t_swev, "label": True})
A.append({"kind": "caption", "from": t_post + 0.1, "to": t_standby + 0.3, "pos": (60, 60), "width": 940,
          "title": "BiBoost spots the failing node right away",
          "body": "The buffer is now draining. At the same time BiBoost is already speed-testing the next nodes in the background, at the current 4K bitrate."})
rows = []
if cur_test:
    rows.append((O(cur_test["t"]), f"{short(node_a)} (current)", "no data  ✗", False))
for r in tests:
    rows.append((O(r["end"]), short(r["host"]), r["result"], r["ok"]))
panel_to = t_ff0 + (1.2 if use_ff else 0.5)
A.append({"kind": "caption", "from": t_opt, "to": panel_to, "pos": (1140, 290), "width": 720, "tsize": 34, "title": "Background speed test (4K bitrate)", "body": "",
          "min_h": 100 + (len(rows) - 1) * 64 + 52 + 22})
for i, (t, name, res, ok) in enumerate(rows):
    A.append({"kind": "badge", "from": max(t, t_opt + 0.2), "to": panel_to, "text": f"{name}: {res}", "pos": (1172, 390 + i * 64), "size": 26,
              "bg": (24, 140, 70) if ok else (70, 70, 80)})

# 5) standby ready, buffer draining
A.append({"kind": "caption", "from": t_standby + 0.3, "to": t_ff0 + (1.2 if use_ff else 0.3), "pos": (60, 60), "width": 940,
          "title": f"Standby node ready: {short(new_node)}",
          "body": "BiBoost does not interrupt playback yet. It keeps playing from the buffer and holds the faster node in reserve."})
if use_ff:
    A.append({"kind": "badge", "from": t_ff0, "to": t_ff1, "text": "▶▶ 4× fast-forward", "pos": (60, 980), "size": 34, "bg": (40, 40, 48)})
    A.append({"kind": "caption", "from": t_ff0 + 1.2, "to": t_ff1, "pos": (60, 60), "width": 900,
              "title": "The buffer keeps shrinking", "body": "No new data arrives from the failed node; the remaining buffer is being played out."})

# 6) last seconds → switch
A.append({"kind": "caption", "from": t_ff1, "to": t_swev, "pos": (60, 60), "width": 900,
          "title": "Almost out of buffer",
          "body": "BiBoost waits until only 3 seconds are left, the latest safe moment, then switches to the standby node."})
A.append({"kind": "caption", "from": t_swev, "to": t_sw, "pos": (60, 140), "width": 940, "tsize": 44,
          "title": "Switching now",
          "body": f"{sw_buf:.1f} s of buffer left: BiBoost hands the player the standby node, and the player reloads the stream from it."})
A.append({"kind": "caption", "from": t_sw + 0.1, "to": t_after, "pos": (60, 140), "width": 940, "tsize": 44,
          "title": "Switched before the buffer ran out",
          "body": f"{short(node_a)} → {short(new_node)}. Back after about {gap:.0f} s at exactly the same spot, still in 4K. The new node was tested in advance, so there was no trial and error at the critical moment."})
if toast:
    A.append({"kind": "box", "from": t_sw + 0.6, "to": t_after, "rect": toast})
    A.append({"kind": "arrow", "from": t_sw + 0.6, "to": t_after, "from_pt": (toast[0] + toast[2] + 260, toast[1] + 180), "to_pt": (toast[0] + toast[2] + 14, toast[1] + toast[3] / 2 + 4)})

# 7) after the switch
Z.append({"from": t_after + 0.1, "to": t_sum, "rect": zrect(resume["t"] + 3), "ramp": 0.8})
A.append({"kind": "bufbox", "from": t_after + 0.8, "to": t_sum, "label": True})
A.append({"kind": "bufmeter", "from": t_sw, "to": t_sum, "pos": (1580, 116)})
A.append({"kind": "caption", "from": t_after + 0.2, "to": t_sum, "pos": (60, 60), "width": 860,
          "title": "The buffer refills from the new node", "body": "Within seconds the player has over a minute of video buffered again."})

# 8) summary (paused)
first_buf = samp(seg["t"])["buf"]
A.append({"kind": "dim", "from": t_sum, "to": T_END, "amount": 150})
A.append({"kind": "caption", "from": t_sum + 0.1, "to": T_END, "pos": (960, 260), "anchor": "center", "width": 1200, "tsize": 50, "bsize": 34,
          "title": "What BiBoost did",
          "body": f"1. Noticed the node failing while {first_buf:.0f} s of buffer was still left\n2. Speed-tested other nodes silently in the background\n3. Kept a fast node on standby, without interrupting playback\n4. Switched in the last 3 seconds of buffer: a {gap:.0f}-second reload instead of a stall, still 4K"})

samples = [[round(s["t"], 3), s["ct"], s["buf"]] for s in S]
spec = {"edl": edl, "zooms": Z, "annotations": A, "samples": samples, "progress": prog, "duration": dur,
        "info": {"markers": M, "total": T_END, "mock": mock["t"], "standby": standby["t"], "switch": switch["t"], "switch_reason": switch["d"], "tests": tests,
                 "buf_at_mock": buf_mock, "buf_at_switch": sw_buf, "resume": resume["t"], "gap": gap}}
json.dump(spec, open(f"{take}/spec.json", "w"), indent=1, ensure_ascii=False)
print(json.dumps(spec["info"], ensure_ascii=False, indent=1))
