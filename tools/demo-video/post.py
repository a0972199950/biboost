"""Post-production engine for the BiBoost demo.

Reads raw.mkv frame by frame, follows an edit list (play / speed-up / freeze), applies smooth zooms,
and draws annotations (caption cards, red boxes, red arrows, small badges) with Pillow, then encodes.

Coordinates of boxes / arrows / zoom rects are in SOURCE pixels (1920x1080); the zoom transform is applied to them.
Captions and badges are drawn in OUTPUT (screen) space so they stay readable while zoomed.
"""
import json, math, subprocess, sys
import numpy as np
from PIL import Image, ImageDraw, ImageFont

W, H, FPS = 1920, 1080, 30
FONT_B = "/usr/share/fonts/opentype/inter/Inter-Bold.otf"
FONT_R = "/usr/share/fonts/opentype/inter/Inter-Medium.otf"
RED = (235, 40, 40)


def font(path, size, _c={}):
    k = (path, size)
    if k not in _c:
        _c[k] = ImageFont.truetype(path, size)
    return _c[k]


def ease(x):
    x = max(0.0, min(1.0, x))
    return x * x * (3 - 2 * x)


def lerp(a, b, t):
    return a + (b - a) * t


# ---------------------------------------------------------------- edit list → output frame map
def build_map(edl):
    """edl: list of {"play": [a, b], "speed": s} | {"freeze": t, "dur": d}. Returns list of (src_frame, out_t, item_idx)."""
    out = []
    for i, it in enumerate(edl):
        if "play" in it:
            a, b = it["play"]
            s = it.get("speed", 1)
            n = int(round((b - a) / s * FPS))
            for k in range(n):
                out.append(int(round((a + k * s / FPS) * FPS)))
        else:
            f = int(round(it["freeze"] * FPS))
            out.extend([f] * int(round(it["dur"] * FPS)))
    return out


def src_to_out_time(edl):
    """Function mapping a source time to the first output time showing it (for anchoring annotations to events)."""
    def f(ts):
        t_out = 0.0
        for it in edl:
            if "play" in it:
                a, b = it["play"]
                s = it.get("speed", 1)
                if a <= ts <= b:
                    return t_out + (ts - a) / s
                t_out += (b - a) / s
            else:
                t_out += it["dur"]
        return t_out
    return f


# ---------------------------------------------------------------- zoom
def zoom_rect(zooms, t):
    """zooms: [{"from": t0, "to": t1, "rect": [x, y, w, h], "ramp": 0.6}] in output time. Returns current crop rect."""
    full = (0.0, 0.0, float(W), float(H))
    for z in zooms:
        t0, t1, r = z["from"], z["to"], z.get("ramp", 0.6)
        if t0 - 0 <= t <= t1:
            k = ease((t - t0) / r) if t < t0 + r else (ease((t1 - t) / r) if t > t1 - r else 1.0)
            x, y, w, h = z["rect"]
            return tuple(lerp(a, b, k) for a, b in zip(full, (x, y, w, h)))
    return full


def to_screen(pt, crop):
    cx, cy, cw, ch = crop
    return ((pt[0] - cx) * W / cw, (pt[1] - cy) * H / ch)


# ---------------------------------------------------------------- drawing
def alpha_for(a, t, fade=0.25):
    if t < a["from"] or t > a["to"]:
        return 0.0
    return min(1.0, (t - a["from"]) / fade, (a["to"] - t) / fade)


def draw_caption(d, a, al):
    """Caption card: title line + optional body, anchored at a screen position."""
    pad, maxw = 28, a.get("width", 760)
    title, body = a.get("title", ""), a.get("body", "")
    ft, fb = font(FONT_B, a.get("tsize", 40)), font(FONT_R, a.get("bsize", 30))
    lines = []
    for para in body.split("\n") if body else []:
        cur = ""
        for w in para.split(" "):
            nxt = (cur + " " + w).strip()
            if d.textlength(nxt, font=fb) > maxw - 2 * pad and cur:
                lines.append(cur); cur = w
            else:
                cur = nxt
        lines.append(cur)
    th = ft.size + 14 if title else 0
    lh = fb.size + 12
    hgt = max(pad * 2 + th + lh * len(lines) - (12 if lines else 14), a.get("min_h", 0))
    x, y = a["pos"]
    if a.get("anchor") == "center":
        x -= maxw / 2
    if a.get("anchor") == "bottom":
        y -= hgt
    A = int(255 * al)
    d.rounded_rectangle([x, y, x + maxw, y + hgt], radius=18, fill=(12, 12, 16, int(215 * al)), outline=(*RED, A), width=3)
    d.rectangle([x, y + 18, x + 8, y + hgt - 18], fill=(*RED, A))
    yy = y + pad
    if title:
        d.text((x + pad + 6, yy), title, font=ft, fill=(255, 255, 255, A)); yy += th
    for ln in lines:
        d.text((x + pad + 6, yy), ln, font=fb, fill=(225, 225, 230, A)); yy += lh


def draw_box(d, a, al, crop):
    x, y, w, h = a["rect"]
    p0, p1 = to_screen((x, y), crop), to_screen((x + w, y + h), crop)
    g = a.get("grow", 6)
    d.rounded_rectangle([p0[0] - g, p0[1] - g, p1[0] + g, p1[1] + g], radius=10, outline=(*RED, int(255 * al)), width=a.get("width", 6))


def draw_arrow(d, a, al, crop, screen_space=False):
    p0 = a["from_pt"] if screen_space or a.get("screen") else to_screen(a["from_pt"], crop)
    p1 = to_screen(a["to_pt"], crop) if not a.get("screen") else a["to_pt"]
    A = int(255 * al)
    wdt = a.get("width", 9)
    ang = math.atan2(p1[1] - p0[1], p1[0] - p0[0])
    hl = a.get("head", 34)
    base = (p1[0] - hl * 0.8 * math.cos(ang), p1[1] - hl * 0.8 * math.sin(ang))
    d.line([p0, base], fill=(*RED, A), width=wdt)
    l = (p1[0] - hl * math.cos(ang - 0.45), p1[1] - hl * math.sin(ang - 0.45))
    r = (p1[0] - hl * math.cos(ang + 0.45), p1[1] - hl * math.sin(ang + 0.45))
    d.polygon([p1, l, r], fill=(*RED, A))


def draw_badge(d, a, al):
    f = font(FONT_B, a.get("size", 30))
    txt = a["text"]
    x, y = a["pos"]
    tw = d.textlength(txt, font=f)
    if a.get("align") == "right":
        x = x - tw - 36
    A = int(255 * al)
    bg = tuple(a.get("bg", RED))
    d.rounded_rectangle([x, y, x + tw + 36, y + f.size + 26], radius=(f.size + 26) // 2, fill=(*bg, int(235 * al)))
    d.text((x + 18, y + 11), txt, font=f, fill=(255, 255, 255, A))


def sample_at(samples, ts):
    """samples: [[t, ct, buf], ...] sorted by t → (ct, buf) linearly interpolated at source time ts."""
    if not samples:
        return 0.0, 0.0
    lo, hi = 0, len(samples) - 1
    if ts <= samples[0][0]:
        return samples[0][1], samples[0][2]
    if ts >= samples[-1][0]:
        return samples[-1][1], samples[-1][2]
    while hi - lo > 1:
        mid = (lo + hi) // 2
        if samples[mid][0] <= ts:
            lo = mid
        else:
            hi = mid
    a, b = samples[lo], samples[hi]
    k = (ts - a[0]) / max(b[0] - a[0], 1e-6)
    if b[1] < a[1] - 1:      # player reset between samples: no interpolation
        return a[1], a[2]
    return lerp(a[1], b[1], k), lerp(a[2], b[2], k)


def draw_bufbox(d, a, al, crop, spec, ts):
    ct, buf = sample_at(spec["samples"], ts)
    px, py, pw, ph = spec["progress"]
    dur = spec["duration"]
    x0, x1 = px + pw * ct / dur, px + pw * min(dur, ct + buf) / dur
    p0, p1 = to_screen((x0, py - 4), crop), to_screen((max(x1, x0 + 2), py + ph + 4), crop)
    d.rounded_rectangle([p0[0] - 4, p0[1] - 4, p1[0] + 4, p1[1] + 4], radius=6, outline=(*RED, int(255 * al)), width=a.get("width", 5))
    if a.get("label"):
        f = font(FONT_B, 30)
        txt = f"{buf:.0f} s buffered"
        tw = d.textlength(txt, font=f)
        cx = max(20, min(W - tw - 20, (p0[0] + p1[0]) / 2 - tw / 2))
        d.text((cx, p0[1] - 52), txt, font=f, fill=(*RED, int(255 * al)), stroke_width=3, stroke_fill=(0, 0, 0, int(200 * al)))


def draw_bufmeter(d, a, al, spec, ts):
    _, buf = sample_at(spec["samples"], ts)
    f1, f2 = font(FONT_R, 26), font(FONT_B, 64)
    x, y = a["pos"]
    A = int(255 * al)
    d.rounded_rectangle([x, y, x + 300, y + 128], radius=16, fill=(12, 12, 16, int(215 * al)), outline=(*RED, A), width=3)
    d.text((x + 22, y + 14), "Buffer ahead", font=f1, fill=(220, 220, 225, A))
    col = (255, 80, 80) if buf < 5 else (255, 255, 255)
    d.text((x + 22, y + 46), f"{buf:4.1f} s", font=f2, fill=(*col, A))


def render(raw, spec, out, stills=None):
    edl, zooms, anns = spec["edl"], spec.get("zooms", []), spec.get("annotations", [])
    fmap = build_map(edl)
    # decode whole raw once into memory-mapped frames (raw is short); random access by frame index
    n_src = max(fmap) + 1
    dec = subprocess.Popen(["ffmpeg", "-loglevel", "error", "-i", raw, "-frames:v", str(n_src), "-f", "rawvideo", "-pix_fmt", "rgb24", "-"], stdout=subprocess.PIPE)
    still_idx = {int(round(t * FPS)): t for t in (stills or [])}
    if stills:
        fmap = fmap[: max(still_idx) + 1]
    enc = None if stills else subprocess.Popen(["ffmpeg", "-y", "-loglevel", "error", "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", f"{W}x{H}", "-r", str(FPS), "-i", "-",
                            "-c:v", "libx264", "-preset", "medium", "-crf", "18", "-pix_fmt", "yuv420p", "-movflags", "+faststart", out], stdin=subprocess.PIPE)
    n_src = max(fmap) + 1
    fsz = W * H * 3
    cache, cur_idx = {}, -1
    need = {}
    for f in fmap:
        need[f] = need.get(f, 0) + 1
    last = None
    for oi, sf in enumerate(fmap):
        while cur_idx < sf:
            buf = dec.stdout.read(fsz)
            if len(buf) < fsz:
                break
            cur_idx += 1
            last = buf
        t = oi / FPS
        if stills and oi not in still_idx:
            continue
        frame = Image.frombuffer("RGB", (W, H), last, "raw", "RGB", 0, 1)
        crop = zoom_rect(zooms, t)
        if crop != (0.0, 0.0, float(W), float(H)):
            cx, cy, cw, ch = crop
            frame = frame.resize((W, H), Image.LANCZOS, box=(cx, cy, cx + cw, cy + ch))
        else:
            frame = frame.copy()
        layer = Image.new("RGBA", (W, H), (0, 0, 0, 0))
        d = ImageDraw.Draw(layer)
        for a in anns:
            al = alpha_for(a, t, a.get("fade", 0.25))
            if al <= 0:
                continue
            k = a["kind"]
            if k == "box":
                draw_box(d, a, al, crop)
            elif k == "arrow":
                draw_arrow(d, a, al, crop)
            elif k == "caption":
                draw_caption(d, a, al)
            elif k == "badge":
                draw_badge(d, a, al)
            elif k == "bufbox":
                draw_bufbox(d, a, al, crop, spec, sf / FPS)
            elif k == "bufmeter":
                draw_bufmeter(d, a, al, spec, sf / FPS)
            elif k == "dim":
                d.rectangle([0, 0, W, H], fill=(0, 0, 0, int(a.get("amount", 110) * al)))
        frame = Image.alpha_composite(frame.convert("RGBA"), layer).convert("RGB")
        if stills:
            frame.resize((960, 540), Image.LANCZOS).save(f"{out}-{t:05.1f}.png"); continue
        enc.stdin.write(frame.tobytes())
        if oi % 300 == 0:
            print(f"{oi}/{len(fmap)} frames", flush=True)
    dec.kill()
    if stills:
        return
    enc.stdin.close(); enc.wait()
    print("wrote", out, f"{len(fmap)/FPS:.1f}s")


if __name__ == "__main__":
    spec = json.load(open(sys.argv[2]))
    render(sys.argv[1], spec, sys.argv[3], [float(x) for x in sys.argv[4].split(",")] if len(sys.argv) > 4 else None)
