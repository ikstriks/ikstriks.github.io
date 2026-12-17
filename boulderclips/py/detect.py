"""Find climbing attempts in extracted poses and auto-tag them.

Static camera => ground plane: a standing person's feet sit at  y = A*scale + B,
where scale is their apparent body-segment length. Any pose whose feet are clearly above
that line is off the ground. Off-ground poses are linked into climbs, split on rests,
merged across tracking gaps, deduplicated, then grouped into persons (shirt colour) and problems (start spot).
"""
import json
import numpy as np
from scipy.ndimage import median_filter


def detect(pose_npz, OUT):
    z = np.load(pose_npz, allow_pickle=True)
    keep = z["fg"] > 0.3 if "fg" in z else np.ones(len(z["t"]), bool)     # drop phantoms in hold patterns
    t, lm, ct, cl = z["t"][keep], z["lm"][keep], z["torso_lab"][keep], z["legs_lab"][keep]
    W, H, DUR = int(z["W"]), int(z["H"]), float(z["duration"])
    # camera position id per pose (web version: the camera may be moved during a session); absent = one scene
    scene = z["scene"][keep].astype(int) if "scene" in z.files else np.zeros(len(t), int)
    if len(t) < 5:                        # nobody (or almost nobody) in the picture: no attempts, nothing to fit
        json.dump(dict(video=str(z["video"]), ground=[0.0, 0.0], grounds=[], persons=[], attempts=[]),
                  open(OUT, "w", encoding="utf-8"), ensure_ascii=False, indent=1)
        return []

    P = lambda i: lm[:, i, :2]
    seg = lambda a, b: np.hypot(*(P(a) - P(b)).T)
    sh, hp = (P(11) + P(12)) / 2, (P(23) + P(24)) / 2
    cen = (sh + hp) / 2
    torso = np.hypot(*(sh - hp).T)
    scale = np.maximum.reduce([torso, (seg(23, 25) + seg(24, 26)) / 2, (seg(25, 27) + seg(26, 28)) / 2, np.full(len(t), 25.0)])
    fv = lm[:, 27:33, 2] > 0.4
    feet_y = np.where(fv.any(1), np.where(fv, lm[:, 27:33, 1], -1).max(1), np.nan)
    hands_up = np.minimum(lm[:, 15, 1], lm[:, 16, 1]) < sh[:, 1]
    upright = (sh[:, 1] < hp[:, 1]) & (np.abs(sh[:, 0] - hp[:, 0]) < 0.35 * torso) & (feet_y - hp[:, 1] > 1.3 * torso)
    ang = np.degrees(np.arctan2(np.abs(sh[:, 0] - hp[:, 0]), hp[:, 1] - sh[:, 1]))

    # ---------- ground-plane model from standing people (robust line fit), one per camera position
    exp_feet = np.zeros(len(t)); grounds = []
    for sc in np.unique(scene):
        S_ = scene == sc
        m = upright & ~hands_up & S_
        x, y = scale[m], feet_y[m]
        if m.sum() < 20:                      # too few standing people to learn the floor
            fy = feet_y[S_]
            x = np.r_[x, scale[S_]]; y = np.r_[y, np.nan_to_num(fy, nan=np.nanmax(fy) if np.isfinite(fy).any() else H)]
        X = np.c_[x, np.ones_like(x)]; w = np.ones(len(x), bool)
        for _ in range(6):
            (A, B), *_ = np.linalg.lstsq(X[w], y[w], rcond=None)
            r = y - X @ [A, B]; w = np.abs(r) < 2.5 * np.median(np.abs(r[w])) * 1.5 + 5
        exp_feet[S_] = A * scale[S_] + B; grounds.append([float(A), float(B)])
    A, B = grounds[0]
    elev = np.where(np.isnan(feet_y), (exp_feet - 1.9 * scale - hp[:, 1]) / scale, (exp_feet - feet_y) / scale)

    # ---------- link off-ground poses into climbs (allow tracking gaps on overhangs)
    LOW, HIGH, GAP = 0.35, 0.8, 4.0
    cand = np.where(elev > LOW)[0]; cand = cand[np.argsort(t[cand])]
    climbs = []                                     # list of index lists
    for i in cand:
        best, bd = None, 1e9
        for c in climbs[-6:]:
            j = c[-1]; gap = t[i] - t[j]
            if gap <= 0 or gap > GAP or scene[i] != scene[j]: continue
            d = np.hypot(*(cen[i] - cen[j])) / max(scale[j], 40)
            dc = np.nansum(np.abs(ct[i] - ct[j])) / 40
            if d < 3 + 2.5 * gap and dc < 1.5 and d + dc < bd: best, bd = c, d + dc
        (best.append(i) if best is not None else climbs.append([i]))

    def lab_torso(ix): return np.nanmedian(ct[ix], 0)
    # split a climb where the person stands upright with hands down for >= 1.5 s (resting on the mat)
    rest = upright & ~hands_up & (elev < 1.2)
    pieces = []
    for c in climbs:
        c = np.array(c); cur = [c[0]]; rs = None
        for i in c[1:]:
            if rest[i]:
                rs = t[i] if rs is None else rs
                if t[i] - rs >= 1.5:
                    if len(cur) > 1: pieces.append(cur)
                    cur = []; continue
            else: rs = None
            cur.append(i)
        if len(cur) > 1: pieces.append(cur)
    climbs = pieces
    atts = []
    for c in climbs:
        c = np.array(c); e = median_filter(elev[c], size=3, mode="nearest")
        if t[c[-1]] - t[c[0]] < 4 or (e > HIGH).sum() < 6 or e.max() < 1.2: continue
        if np.mean(hands_up[c] | (ang[c] > 45)) < 0.6: continue          # walking/jumping on the mat, not climbing
        atts.append(c)

    # merge pieces of one attempt: overlapping/adjacent in time, same torso colour, near in space
    atts.sort(key=lambda c: t[c[0]]); merged = []
    for c in atts:
        for b in reversed(merged[-3:]):
            same = np.nansum(np.abs(lab_torso(c) - lab_torso(b))) < 45 and scene[c[0]] == scene[b[0]]
            ov = (min(t[c[-1]], t[b[-1]]) - max(t[c[0]], t[b[0]])) / max(1e-3, t[c[-1]] - t[c[0]])
            if same and (ov > 0.5 or (t[c[0]] <= t[b[-1]] + GAP and np.hypot(*(cen[c[0]] - cen[b[-1]])) < 8 * scale[c[0]])):
                u = np.union1d(b, c); b[:] = []; b.extend(u[np.argsort(t[u])]); break
        else: merged.append(list(c))
    atts = [np.array(c) for c in merged]

    # one body can't be in one place twice: overlapping attempts that are at the same spot = same person
    def same_spot(a, b):
        common = []
        for i in a:
            j = b[np.argmin(np.abs(t[b] - t[i]))]
            if abs(t[j] - t[i]) <= 0.5: common.append(np.hypot(*(cen[i] - cen[j])) / scale[i])
        return len(common) >= 3 and np.median(common) < 3
    atts.sort(key=lambda c: -len(c)); final = []
    for c in atts:
        hk = next((k for k, f in enumerate(final) if scene[c[0]] == scene[f[0]] and same_spot(c, f)), None)
        if hk is None: final.append(c)
        else:
            u = np.union1d(final[hk], c); final[hk] = u[np.argsort(t[u])]
    atts = sorted(final, key=lambda c: t[c[0]])

    # ---------- identity: cluster attempts by clothing colour -> Osoba 1, 2, ...
    def standing_colour(c):
        near = np.where(upright & (np.abs(t - t[c[0]]) < 20) & (np.hypot(*(cen - cen[c[0]]).T) < 6 * scale[c[0]]))[0]
        tor = np.nanmedian(ct[c], 0)
        near = near[np.nansum(np.abs(ct[near] - tor), 1) < 40] if len(near) else near
        legs = np.nanmedian(cl[near], 0) if len(near) >= 2 else np.nanmedian(cl[c], 0)
        return tor, legs
    cols = [standing_colour(c) for c in atts]
    persons = []
    for k, (tor, _) in enumerate(cols):
        for p in persons:
            if np.nansum(np.abs(p["tor"] - tor)) < 40: p["m"].append(k); break
        else: persons.append(dict(tor=tor, m=[k]))

    def colour_name(lab):
        if np.isnan(lab).any(): return "?"
        Lc, a, b = lab[0] * 100 / 255, lab[1] - 128, lab[2] - 128
        if np.hypot(a, b) < 12:
            return "czarn" if Lc < 30 else "ciemnoszar" if Lc < 45 else "szar" if Lc < 72 else "biał"
        hue = (np.degrees(np.arctan2(b, a)) + 360) % 360
        for lim, n in [(20, "różow"), (42, "czerwon"), (78, "pomarańczow"), (105, "żółt"), (165, "zielon"),
                       (250, "niebiesk"), (320, "fioletow"), (361, "różow")]:
            if hue < lim: return n
    adj = lambda s, g: s + ("a" if g == "f" else ("ie" if s.endswith("k") else "e"))

    # describe each person once, from all of their attempts (single-shot leg colour is noisy)
    for p in persons:
        p["tor"] = np.nanmedian([cols[k][0] for k in p["m"]], 0)
        p["legs"] = np.nanmedian([cols[k][1] for k in p["m"]], 0)
        # legs often overlap the dark wall: prefer the darkest/least saturated consistent estimate
        p["desc"] = f"{adj(colour_name(p['tor']), 'f')} koszulka"   # shorts colour is unreliable (shirt overhangs hips)

    # ---------- tags
    res = []
    for n, c in enumerate(atts):
        ts = t[c]; e = median_filter(elev[c], size=3, mode="nearest")
        t0, t1 = float(ts[0]), float(ts[-1]); dur = t1 - t0
        peak = c[np.argmax(e)]; mx = float(e.max())
        vy = -np.diff(cen[c, 1]) / np.maximum(np.diff(ts), 0.25) / scale[c[1:]]
        pid = next(i for i, p in enumerate(persons) if n in p["m"])
        tor, legs = cols[n]
        tags = [f"osoba {pid + 1}"]
        tags.append("krótka" if dur < 12 else "długa" if dur > 35 else "średnia")
        tags.append("wysoko" if mx > 4 else "średnio wysoko" if mx > 2.2 else "nisko")
        if np.mean(ang[c] > 50) > 0.3: tags.append("przewieszenie")
        if np.mean(ang[c] > 120) > 0.2: tags.append("głową w dół")
        if len(vy) and np.percentile(vy, 98) > 2.5: tags.append("dynamiczny ruch")
        tail = e[-min(5, len(e)):]
        tags.append("zeskok/odpadnięcie" if tail.max() > 2.0 and len(vy) and (-vy[-4:]).max() > 1.5 else "zejście")
        x0 = cen[c[0], 0] / W
        tags.append("lewa część ściany" if x0 < 0.38 else "prawa część ściany" if x0 > 0.62 else "środek ściany")
        res.append(dict(id=n + 1, person=pid + 1,
                        who=persons[pid]["desc"],
                        start=round(max(0.0, t0 - 2), 2), end=round(min(DUR, t1 + 2), 2),
                        climb_start=round(t0, 2), climb_end=round(t1, 2), duration=round(dur, 1),
                        max_height=round(mx, 2), peak_time=round(float(t[peak]), 2), peak_xy=[round(float(v), 1) for v in cen[peak]],
                        start_xy=[round(float(v), 1) for v in cen[c[0]]], scene=int(scene[c[0]]), tags=tags))

    # same problem (similar start position) -> "bald X, próba k/n"
    groups = []
    for r in res:
        p = np.array(r["start_xy"])
        g = next((g for g in groups if g["s"] == r["scene"] and np.hypot(*(p - g["p"])) < 0.1 * W), None)
        if g is None: groups.append(dict(p=p, s=r["scene"], m=[r]))
        else: g["m"].append(r)
    for gi, g in enumerate(groups):
        for k, r in enumerate(g["m"]):
            r["problem"] = chr(65 + gi); r["tags"].insert(1, f"bald {chr(65 + gi)} · próba {k + 1}/{len(g['m'])}")

    json.dump(dict(video=str(z["video"]), ground=[float(A), float(B)], grounds=grounds,
                   persons=[dict(id=i + 1, desc=p["desc"], attempts=len(p["m"])) for i, p in enumerate(persons)], attempts=res),
              open(OUT, "w", encoding="utf-8"), ensure_ascii=False, indent=1)
    return res
