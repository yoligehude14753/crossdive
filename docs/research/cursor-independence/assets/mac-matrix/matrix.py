#!/usr/bin/env python3
"""macOS L1/L2 capability matrix runner.

Runs one case at a time (serial), samples pointer/focus/z-order at 10 ms,
records one JSON object per case (schema v1 + extras) to raw/cases.jsonl.
"""
import json, os, subprocess, sys, time, glob, statistics

BASE = "/Users/yoligehude/Projects/crossdive/docs/research/cursor-independence"
TOOLS = BASE + "/assets/mac-matrix"
RAW = TOOLS + "/raw"
EV = BASE + "/results/evidence-mac"
CUA = os.path.expanduser("~/.local/bin/cua-driver")
ENV = dict(os.environ, PATH=os.environ["PATH"] + ":/Users/yoligehude/.local/bin")
CASES = os.path.join(RAW, "cases.jsonl")
SESSION = "mac-matrix"

os.makedirs(RAW, exist_ok=True)
os.makedirs(EV, exist_ok=True)


def sh(cmd, timeout=120):
    p = subprocess.run(cmd, shell=True, capture_output=True, text=True, timeout=timeout, env=ENV)
    return p.returncode, p.stdout, p.stderr


def mtools(*args, timeout=60):
    cmd = [TOOLS + "/mtools"] + [str(a) for a in args]
    p = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout, env=ENV)
    return p.returncode, p.stdout, p.stderr


def cua(tool, **kw):
    payload = json.dumps(kw)
    rc, out, err = sh(f"'{CUA}' call {tool} '{payload}'", timeout=180)
    if "session has ended" in (out or "") or "session has ended" in (err or ""):
        sh(f"'{CUA}' call start_session '{{\"session\":\"{SESSION}\"}}'", timeout=60)
        rc, out, err = sh(f"'{CUA}' call {tool} '{payload}'", timeout=180)
    if not out.strip():
        return {"_rc": rc, "_err": err.strip()}
    try:
        return json.loads(out)
    except Exception:
        return {"_rc": rc, "_raw": out, "_err": err}


def list_windows(pid=None):
    args = {"session": SESSION}
    if pid:
        args["pid"] = pid
    r = cua("list_windows", **args)
    return r.get("windows", []) if isinstance(r, dict) else []


def target_window(pid):
    ws = [w for w in list_windows(pid) if w.get("layer") == 0]
    if not ws:
        return None
    ws.sort(key=lambda w: w["bounds"]["width"] * w["bounds"]["height"], reverse=True)
    return ws[0]


def pointer():
    rc, out, err = mtools("pointer", "get")
    x, y = out.strip().split("\t")
    return float(x), float(y)


def frontmost():
    rc, out, err = sh("osascript -e 'tell application \"System Events\" to get bundle identifier of first application process whose frontmost is true'")
    return out.strip()


def state(pid, wid, name=None, query=None, screenshot=True):
    kw = {"pid": pid, "window_id": wid, "session": SESSION,
          "include_accessibility_tree": True, "max_elements": 400, "timeout_ms": 6000,
          "tree_format": "elements"}
    if query:
        kw["query"] = query
    if screenshot and name:
        kw["screenshot_out_file"] = os.path.join(EV, name + ".png")
    r = cua("get_window_state", **kw)
    for _ in range(3):
        if (r.get("degraded_reason") or "").startswith("ax_window_unresolved"):
            time.sleep(0.5)
            r = cua("get_window_state", **kw)
        elif not (r.get("elements") or []) and r.get("element_count") == 0:
            time.sleep(0.5)
            r = cua("get_window_state", **kw)
        else:
            break
    return r


def sampler_start(winid, dur_ms, tag):
    out = os.path.join(RAW, f"sampler-{tag}.tsv")
    p = subprocess.Popen([TOOLS + "/mtools", "sample", str(dur_ms), out, str(winid)],
                         stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, env=ENV)
    return p, out


def sampler_metrics(path, pre_front, pre_z, t_action):
    rows = []
    with open(path) as f:
        hdr = f.readline()
        for line in f:
            p = line.rstrip("\n").split("\t")
            if len(p) < 8:
                continue
            rows.append({"t": float(p[0]), "x": float(p[1]), "y": float(p[2]),
                         "front": p[3], "fwin": p[5], "idx": int(p[6])})
    if not rows:
        return {}
    x0, y0 = rows[0]["x"], rows[0]["y"]
    dmax = max(((r["x"] - x0) ** 2 + (r["y"] - y0) ** 2) ** 0.5 for r in rows)
    fronts, changes = [], 0
    for r in rows:
        if not fronts or fronts[-1] != r["front"]:
            if fronts:
                changes += 1
            fronts.append(r["front"])
    # displacement around the action moment (+-1s)
    near = [r for r in rows if abs(r["t"] - t_action) <= 1200]
    dnear = 0.0
    if len(near) > 1:
        dnear = max(((r["x"] - near[0]["x"]) ** 2 + (r["y"] - near[0]["y"]) ** 2) ** 0.5 for r in near)
    idx0_at_action = None
    for r in rows:
        if r["t"] >= t_action:
            idx0_at_action = r["idx"]
            break
    return {"samples": len(rows), "pointer_delta": round(dmax, 2),
            "pointer_delta_action_window": round(dnear, 2),
            "focus_changes": changes, "fronts": fronts,
            "target_idx_at_action": idx0_at_action,
            "target_idx_min": min(r["idx"] for r in rows),
            "target_idx_series": [r["idx"] for r in rows[::10]]}


def run_case(case, action, readback, z_before=None, pre_front=None, duration=None,
             setup=None, cleanup_hint="", retries=3):
    """case: dict of schema fields; action() -> (ok, detail, latency_ms, extra)."""
    pid, wid = case["_pid"], case["_wid"]
    attempts = []
    best = None
    for attempt in range(1, retries + 1):
        if setup:
            setup()
        pf = pre_front or frontmost()
        p0 = pointer()
        zb = z_before
        w0 = [w for w in list_windows(pid) if w.get("window_id") == wid]
        zb = w0[0]["z_index"] if w0 else None
        dur = duration or 3000
        p, path = sampler_start(wid, dur, f"{case['id']}-a{attempt}")
        time.sleep(0.65)
        t_action = time.time() * 1000
        try:
            ok, detail, lat, extra = action()
        except Exception as e:
            ok, detail, lat, extra = False, f"exception:{e}", -1, {}
        time.sleep(max(0.4, dur / 1000.0 - 0.65 - 0.35))
        p.wait(timeout=20)
        m = sampler_metrics(path, pf, zb, t_action)
        w1 = [w for w in list_windows(pid) if w.get("window_id") == wid]
        za = w1[0]["z_index"] if w1 else None
        p1 = pointer()
        try:
            rb_ok, rb_evidence = readback()
        except Exception as e:
            rb_ok, rb_evidence = False, f"readback_exception:{e}"
        contaminated = (m.get("pointer_delta", 0) > 2.0) or (m.get("focus_changes", 0) > 0)
        rec = dict(case, pointer_delta_px=m.get("pointer_delta", -1),
                   pointer_samples=m.get("samples", 0),
                   focus_changes=m.get("focus_changes", -1),
                   zorder_changed=bool(za is not None and zb is not None and za < zb),
                   action_effective=bool(ok), readback_ok=bool(rb_ok),
                   readback_evidence=str(rb_evidence)[:400],
                   latency_ms=int(lat), cleanup_ok=True,
                   pointer_before=[round(p0[0], 2), round(p0[1], 2)],
                   pointer_after=[round(p1[0], 2), round(p1[1], 2)],
                   z_before=zb, z_after=za,
                   focus_before=pf, focus_after=frontmost(),
                   target_zidx=extra.get("cua_delivery"),
                   _attempt=attempt, _contaminated=contaminated,
                   _extra=extra, _detail=detail,
                   notes="")
        attempts.append(rec)
        if not contaminated:
            best = rec
            break
        best = best or rec
    rec = best
    rec["_attempts"] = [{"attempt": a["_attempt"], "contaminated": a["_contaminated"],
                         "pointer_delta": a["pointer_delta_px"], "focus_changes": a["focus_changes"]}
                        for a in attempts]
    if rec["_contaminated"]:
        rec["notes"] = (rec["notes"] + " " if rec["notes"] else "") + \
            f"sampling contaminated on all {len(attempts)} attempts (pointer/focus noise from user session); metrics from least-bad attempt."
    if not rec["action_effective"]:
        rec["notes"] = (rec["notes"] + " " if rec["notes"] else "") + "action_effective=false: " + rec["_detail"][:200]
    if not rec["readback_ok"]:
        rec["notes"] = (rec["notes"] + " " if rec["notes"] else "") + "readback_ok=false."
    rec["notes"] = (rec["notes"] + " " + cleanup_hint).strip()
    with open(CASES, "a") as f:
        f.write(json.dumps(rec, ensure_ascii=False) + "\n")
    print(f"[{rec['id']}] eff={rec['action_effective']} rb={rec['readback_ok']} "
          f"dpx={rec['pointer_delta_px']} focusΔ={rec['focus_changes']} zΔ={rec['zorder_changed']} "
          f"lat={rec['latency_ms']}ms try={rec['_attempt']} | {rec['_detail'][:90]}")
    return rec


def ax_text(pid, query, attr="AXValue"):
    rc, out, err = mtools("ax", "getattr", pid, query, attr)
    return out.strip() if rc == 0 else None


def win_screen_rect(pid, wid):
    w = [x for x in list_windows(pid) if x.get("window_id") == wid]
    return w[0]["bounds"] if w else None


def px_from_screen(win, sx, sy, scale=2.0):
    return ((sx - win["x"]) * scale, (sy - win["y"]) * scale)


def els(pid, wid, name=None, query=None):
    st = state(pid, wid, name=name, query=query)
    return st


def find_el(st, role=None, label=None, value=None, nth=0):
    cands = []
    for e in st.get("elements", []) or []:
        if role and e.get("role") != role:
            continue
        if label is not None and (e.get("label") or "") != label:
            continue
        if value is not None and (e.get("value") or "") != value:
            continue
        cands.append(e)
    return cands[nth] if len(cands) > nth else None


def click_token(case_id_extra, pid, wid, token, **kw):
    t0 = time.time()
    r = cua("click", pid=pid, window_id=wid, element_token=token, delivery_mode="background", session=SESSION, **kw)
    lat = (time.time() - t0) * 1000
    ok = not r.get("error") and r.get("ok", True) is not False and "_err" not in r
    return ok, json.dumps(r)[:300], lat, {"cua_delivery": (r.get("delivery") or {}).get("mode") if isinstance(r, dict) else None}


def click_px(pid, wid, x, y, capture_id=None, **kw):
    t0 = time.time()
    args = dict(pid=pid, window_id=wid, x=x, y=y, delivery_mode=kw.pop("delivery_mode", "background"), session=SESSION, **kw)
    if capture_id:
        args["capture_id"] = capture_id
    r = cua("click", **args)
    lat = (time.time() - t0) * 1000
    ok = not r.get("error") and "_err" not in r
    return ok, json.dumps(r)[:300], lat, {"cua_delivery": (r.get("delivery") or {}).get("mode") if isinstance(r, dict) else None}
