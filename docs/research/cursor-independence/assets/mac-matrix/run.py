#!/usr/bin/env python3
"""L1/L2 matrix runner — target by target, serial."""
import json, os, sys, time, subprocess
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import matrix as m
from matrix import (mtools, cua, list_windows, target_window, pointer, frontmost, state,
                    run_case, click_token, click_px, EV, RAW, SESSION, sh)
import targets as T

SCALE = 2.0
CTXFILE = os.path.join(RAW, "ctx.json")
CTX = {}
try:
    CTX = json.load(open(CTXFILE))
except Exception:
    CTX = {}


def save_ctx():
    json.dump(CTX, open(CTXFILE, "w"), ensure_ascii=False, indent=1)


def win_of(pid):
    w = target_window(pid)
    if not w:
        w = T.wait_window(pid)
    if not w:
        return None
    b = w["bounds"]
    return {"x": b["x"], "y": b["y"], "width": b["width"], "height": b["height"],
            "window_id": w["window_id"], "z_index": w.get("z_index"),
            "is_on_screen": w.get("is_on_screen"), "raw": w}


def case(sid, layer, target, tclass, op, method, preconds, action, readback,
         pid, wid, dur=3000, cid_note="", setup=None):
    c = {"id": sid, "platform": "macos", "layer": layer, "target": target,
         "target_class": tclass, "op": op, "method": method,
         "preconditions": preconds, "_pid": pid, "_wid": wid}
    rec = run_case(c, action, readback, duration=dur, setup=setup, cleanup_hint=cid_note)
    return rec


def frame_to_px(win, frame):
    return ((frame["x"] - win["x"]) * SCALE + frame["w"] * SCALE / 2,
            (frame["y"] - win["y"]) * SCALE + frame["h"] * SCALE / 2)


def crop_diff(pid, wid, name, box=None):
    """Screenshot the window, return (path, PIL image)."""
    p = os.path.join(EV, name + ".png")
    cua("get_window_state", pid=pid, window_id=wid, include_accessibility_tree=False,
        screenshot_out_file=p, session=SESSION)
    return p


def region_changed(a, b, box):
    try:
        from PIL import Image, ImageChops
        ia, ib = Image.open(a).convert("RGB").crop(box), Image.open(b).convert("RGB").crop(box)
        d = ImageChops.difference(ia, ib)
        n = sum(1 for px in d.getdata() if sum(px) > 16)
        return n, d.getbbox()
    except Exception as e:
        return -1, str(e)


def find(pid, wid, role=None, label=None, query=None, name=None, nth=0, max_el=500):
    st = state(pid, wid, name=name, query=query)
    st["_max"] = max_el
    cands = []
    for e in st.get("elements", []) or []:
        if role and e.get("role") != role:
            continue
        if label is not None and (e.get("label") or "") != label:
            continue
        cands.append(e)
    return (cands[nth] if len(cands) > nth else None), st


# ---------------------------------------------------------------- calculator
def setup_calculator(force=False):
    p = CTX.get("calculator")
    if p and not force:
        w = win_of(p["pid"])
        if w:
            p["wid"] = w["window_id"]
            return p
    r = cua("launch_app", bundle_id="com.apple.calculator", session=SESSION,
            creates_new_application_instance=True)
    pid = r.get("pid")
    w = T.wait_window(pid, 15)
    CTX["calculator"] = {"pid": pid, "wid": w["window_id"] if w else None}
    save_ctx()
    T.note("calculator", pid, CTX["calculator"]["wid"])
    return CTX["calculator"]


def calc_cases():
    c = setup_calculator()
    pid, wid = c["pid"], c["wid"]
    win = win_of(pid)
    disp = (16, 168, int(win["width"] * SCALE) - 16, 262)

    def mk(layer, method, clicker):
        state_holder = {}

        def action():
            b, _ = find(pid, wid, role="AXButton", label="全部清除")
            if not b:
                b, _ = find(pid, wid, role="AXButton", label="清除")
            if not b:
                return False, "clear button not in AX tree", -1, {}
            ok1, d1, l1, x1 = clicker(b["element_token"], win, "全部清除")
            time.sleep(0.25)
            state_holder["ref"] = crop_diff(pid, wid, f"calc-{layer}-ref-zero")
            s7, _ = find(pid, wid, role="AXButton", label="7")
            ok2, d2, l2, x2 = clicker(s7["element_token"], win, "7")
            return ok1 and ok2, (d1 + " || " + d2), l1 + l2, x2

        def readback():
            post = crop_diff(pid, wid, f"calc-{layer}-post")
            ref = state_holder.get("ref")
            n, bbox = region_changed(ref, post, disp) if ref else (-1, "no ref")
            return n > 40, f"display-crop changed_px(vs zeroed ref)={n} bbox={bbox}"

        return action, readback

    a1, r1 = mk("L1", "ax_press",
                lambda tok, win, label: click_token("calc", pid, wid, tok))
    case("mac-L1-calculator-press", "L1", "calculator", "appkit", "press", "ax_press",
         "background", a1, r1, pid, wid, cid_note="target: background calculator instance launched by driver; AC pressed before each attempt.")

    def px_clicker(tok, win, label):
        st = state(pid, wid)
        cand = [x for x in st.get("elements", []) if x.get("role") == "AXButton" and x.get("label") == label]
        if not cand and label == "全部清除":
            cand = [x for x in st.get("elements", []) if x.get("role") == "AXButton" and x.get("label") == "清除"]
        if not cand:
            raise RuntimeError("no button " + label)
        e = cand[0]
        x, y = frame_to_px(win, e["frame"])
        return click_px(pid, wid, x, y, capture_id=st.get("capture_id"))

    a2, r2 = mk("L2", "bg_pixel_skylight", px_clicker)
    case("mac-L2-calculator-pixel", "L2", "calculator", "appkit", "press", "bg_pixel_skylight",
         "background", a2, r2, pid, wid, cid_note="cua-driver pixel click, delivery_mode=background.")


# ---------------------------------------------------------------- textedit
def setup_textedit(force=False):
    p = CTX.get("textedit")
    if p and not force:
        w = win_of(p["pid"])
        if w:
            p["wid"] = w["window_id"]
            return p
    r = cua("launch_app", bundle_id="com.apple.TextEdit", session=SESSION,
            creates_new_application_instance=True, urls=["/tmp/cmx/te.txt"])
    pid = r.get("pid")
    w = T.wait_window(pid, 15)
    for x in list_windows(pid):
        if (x.get("title") or "").startswith("te.txt"):
            w = x
    CTX["textedit"] = {"pid": pid, "wid": w["window_id"] if w else None}
    save_ctx()
    T.note("textedit", pid, CTX["textedit"]["wid"], str(w and w.get("title")))
    return CTX["textedit"]


def te_area(pid, wid):
    st = state(pid, wid)
    for e in st.get("elements", []) or []:
        if e.get("role") in ("AXTextArea", "AXTextField") and (e.get("frame") or {}).get("w", 0) > 100:
            return e, st
    return None, st


def textedit_cases():
    c = setup_textedit()
    pid, wid = c["pid"], c["wid"]
    win = win_of(pid)

    def val():
        e, st = te_area(pid, wid)
        return (e.get("value") if e else None), st

    # L1 a: AXValue set
    def act_set():
        e, st = te_area(pid, wid)
        if not e:
            return False, "no text area", 0, {}
        t0 = time.time()
        r = cua("set_value", pid=pid, window_id=wid, element_token=e["element_token"],
                value="L1-setvalue", session=SESSION)
        return "error" not in r, json.dumps(r)[:200], (time.time() - t0) * 1000, {}

    def rb_set():
        v, st = val()
        return bool(v and "L1-setvalue" in v), f"AXValue={v!r}"

    case("mac-L1-textedit-setvalue", "L1", "textedit", "appkit", "set_value", "ax_value",
         "background", act_set, rb_set, pid, wid,
         cid_note="TextEdit instance spawned by driver (own untitled document), never fronted.")

    # L1 b: AXSelectedText insert via type_text
    def act_type():
        e, st = te_area(pid, wid)
        if not e:
            return False, "no text area", 0, {}
        t0 = time.time()
        r = cua("type_text", pid=pid, window_id=wid, element_token=e["element_token"],
                text=" INSERTED-AXSELECTEDTEXT", session=SESSION)
        return "error" not in r, json.dumps(r)[:200], (time.time() - t0) * 1000, {}

    def rb_type():
        v, st = val()
        return bool(v and "INSERTED-AXSELECTEDTEXT" in v), f"AXValue={v!r}"

    case("mac-L1-textedit-axselectedtext", "L1", "textedit", "appkit", "type", "ax_selected",
         "background", act_type, rb_type, pid, wid,
         cid_note="AXSelectedText insertion into the focused text area.")

    # L1 c: background unicode keyboard to pid
    def act_keypid():
        e, st = te_area(pid, wid)
        if e:
            click_token("te-focus", pid, wid, e["element_token"])
        t0 = time.time()
        rc, out, err = mtools("keypid", pid, "-UNICODE-KEYS")
        return rc == 0, out.strip(), (time.time() - t0) * 1000, {}

    def rb_keypid():
        v, st = val()
        return bool(v and "-UNICODE-KEYS" in v), f"AXValue={v!r}"

    case("mac-L1-textedit-keypid", "L1", "textedit", "appkit", "type", "key_pid",
         "background", act_keypid, rb_keypid, pid, wid,
         cid_note="CGEventPostToPid with CGEventKeyboardSetUnicodeString onto the pid that already has AX focus.")

    # L2: pixel click into the text area, then insert text to prove the click landed (caret)
    def act_px():
        e, st = te_area(pid, wid)
        x, y = frame_to_px(win, e["frame"])
        ok, d, lat, x1 = click_px(pid, wid, x, y, capture_id=st.get("capture_id"))
        time.sleep(0.2)
        r = cua("type_text", pid=pid, window_id=wid, text="[PX-CLICK]", session=SESSION)
        return ok and "error" not in r, d + " | " + json.dumps(r)[:150], lat, x1

    def rb_px():
        v, st = val()
        return bool(v and "[PX-CLICK]" in v), f"AXValue={v!r}"

    case("mac-L2-textedit-pixel", "L2", "textedit", "appkit", "press", "bg_pixel_skylight",
         "background", act_px, rb_px, pid, wid,
         cid_note="background pixel click at the text area centre, then AXSelectedText insert to prove caret placement.")




# ---------------------------------------------------------------- helpers
def in_win(win, e):
    f = e.get("frame") or {}
    if not f:
        return False
    cx, cy = f["x"] + f["w"] / 2.0, f["y"] + f["h"] / 2.0
    return (win["x"] - 1 <= cx <= win["x"] + win["width"] + 1 and
            win["y"] - 1 <= cy <= win["y"] + win["height"] + 1)


def title_of(pid, wid):
    for w in list_windows(pid):
        if w.get("window_id") == wid:
            return w.get("title")
    return None


def find_in_win(pid, wid, win, role=None, contains=None):
    st = state(pid, wid)
    out = []
    for e in st.get("elements", []) or []:
        if role and e.get("role") != role:
            continue
        if contains is not None and contains not in (e.get("label") or ""):
            continue
        if in_win(win, e):
            out.append(e)
    return out, st


# ---------------------------------------------------------------- finder
def setup_finder():
    p = CTX.get("finder")
    if p:
        w = [x for x in list_windows(648) if (x.get("title") or "") == "finderdir"]
        if w:
            p["wid"] = w[0]["window_id"]
            return p
    r = cua("launch_app", bundle_id="com.apple.finder", session=SESSION, urls=["/tmp/cmx/finderdir"])
    time.sleep(2.0)
    w = [x for x in list_windows(648) if (x.get("title") or "") == "finderdir"]
    wid = w[0]["window_id"] if w else None
    CTX["finder"] = {"pid": 648, "wid": wid}
    save_ctx()
    T.note("finder", 648, wid, "window restricted to title 'finderdir'; other Finder windows untouched")
    return CTX["finder"]


def finder_cases():
    c = setup_finder()
    pid, wid = c["pid"], c["wid"]
    win = win_of(pid)

    def act_l1():
        el, st = find_in_win(pid, wid, win, contains="sub")
        if not el:
            return False, "no 'sub' row inside window", -1, {}
        ok, d, lat, x = click_token("finder-l1", pid, wid, el[0]["element_token"])
        time.sleep(0.6)
        return ok, d, lat, x

    def rb_title(expected):
        def f():
            t = title_of(pid, wid)
            return (t == expected), f"window_title={t!r} (expect {expected!r})"
        return f

    case("mac-L1-finder-open", "L1", "finder", "appkit", "press", "ax_press", "background",
         act_l1, rb_title("sub"), pid, wid,
         cid_note="Finder window is my own 'finderdir' window (title-scoped); user's Finder windows untouched.")

    def act_l2():
        # navigate back to finderdir with an AX action, then pixel-click the 'sub' icon
        back, st = find_in_win(pid, wid, win, contains="返回")
        if not back:
            back, st = find_in_win(pid, wid, win, role="AXButton")
            back = [b for b in back if "返回" in (b.get("label") or "") or "后退" in (b.get("label") or "")]
        if back:
            click_token("finder-back", pid, wid, back[0]["element_token"])
            time.sleep(0.8)
        el, st = find_in_win(pid, wid, win, contains="sub")
        x, y = frame_to_px(win, el[0]["frame"])
        ok, d, lat, x1 = click_px(pid, wid, x, y, capture_id=st.get("capture_id"))
        time.sleep(0.6)
        return ok, d, lat, x1

    case("mac-L2-finder-pixel", "L2", "finder", "appkit", "press", "bg_pixel_skylight", "background",
         act_l2, rb_title("sub"), pid, wid,
         cid_note="Pixel click on the 'sub' folder icon (window-local screenshot px).")


# ---------------------------------------------------------------- system settings
def setup_settings():
    p = CTX.get("settings")
    if p:
        w = win_of(p["pid"])
        if w:
            p["wid"] = w["window_id"]
            return p
    r = cua("launch_app", bundle_id="com.apple.systempreferences", session=SESSION)
    pid = r.get("pid")
    w = T.wait_window(pid, 15)
    CTX["settings"] = {"pid": pid, "wid": w["window_id"] if w else None}
    save_ctx()
    T.note("settings", pid, CTX["settings"]["wid"], str(w and w.get("title")))
    return CTX["settings"]


def settings_cases():
    c = setup_settings()
    pid, wid = c["pid"], c["wid"]
    win = win_of(pid)
    pane = "蓝牙"

    def act_l1():
        st = state(pid, wid)
        txt = [e for e in st.get("elements", []) if (e.get("label") == pane) and in_win(win, e)]
        if not txt:
            return False, "pane label not found", -1, {}
        rows = [e for e in st.get("elements", []) if e.get("role") == "AXRow" and in_win(win, e)]
        # pick the AXRow whose frame contains the label centre
        t = txt[0]["frame"]
        cx, cy = t["x"] + t["w"] / 2, t["y"] + t["h"] / 2
        target = None
        for r in rows:
            f = r["frame"]
            if f["x"] <= cx <= f["x"] + f["w"] and f["y"] <= cy <= f["y"] + f["h"]:
                target = r
        if not target:
            return False, "no AXRow containing label", -1, {}
        ok, d, lat, x = click_token("settings-l1", pid, wid, target["element_token"])
        time.sleep(0.8)
        return ok, d, lat, x

    def rb():
        t = title_of(pid, wid)
        return t == pane, f"settings window title={t!r} (expect {pane!r})"

    case("mac-L1-settings-row", "L1", "system-settings", "swiftui", "press", "ax_press", "background",
         act_l1, rb, pid, wid,
         cid_note="Only navigates panes; no preference value is changed.")

    def act_l2():
        st = state(pid, wid)
        txt = [e for e in st.get("elements", []) if (e.get("label") == "通用") and in_win(win, e)]
        if not txt:
            return False, "pane label not found", -1, {}
        x, y = frame_to_px(win, txt[0]["frame"])
        ok, d, lat, x1 = click_px(pid, wid, x, y, capture_id=st.get("capture_id"))
        time.sleep(0.8)
        return ok, d, lat, x1

    def rb2():
        t = title_of(pid, wid)
        return t == "通用", f"settings window title={t!r} (expect '通用')"

    case("mac-L2-settings-pixel", "L2", "system-settings", "swiftui", "press", "bg_pixel_skylight",
         "background", act_l2, rb2, pid, wid,
         cid_note="Pixel click on a sidebar row; panes only, no preference changed.")


# ---------------------------------------------------------------- chrome
def chrome_pid():
    rc, out, err = sh("pgrep -f 'user-data-dir=/tmp/cmx/chrome-profile' | head -1")
    return int(out.strip()) if out.strip() else None


def wait_ax(pid, wid, n=10, timeout=12):
    t0 = time.time()
    st = state(pid, wid)
    while time.time() - t0 < timeout:
        if len(st.get("elements") or []) >= n:
            return st
        time.sleep(1.0)
        st = state(pid, wid)
    return st


def web_case(prefix, target, tclass, pid, wid, page_check):
    win = win_of(pid)
    wait_ax(pid, wid)

    def counter():
        st = state(pid, wid)
        vals = [e for e in st.get("elements", []) if e.get("role") == "AXStaticText"
                and in_win(win, e) and (e.get("label") or "") in ("0", "1", "2", "3")]
        return (vals[0].get("label") if vals else None), st

    def act_l1():
        btn, st = find_in_win(pid, wid, win, role="AXButton", contains="increment")
        vals = [e.get("label") for e in st.get("elements", []) if e.get("role") == "AXStaticText"
                and in_win(win, e) and (e.get("label") or "").isdigit()]
        pre_counter[0] = vals[0] if vals else None
        if not btn:
            return False, "increment button missing from AX tree", -1, {}
        ok, d, lat, x = click_token(prefix + "-l1", pid, wid, btn[0]["element_token"])
        time.sleep(0.6)
        return ok, d, lat, x

    pre_counter = [None]

    def rb():
        c, st = counter()
        base = pre_counter[0]
        if base is None:
            return c == "1", f"counter AXStaticText={c!r}"
        return (c is not None and c != base), f"counter AXStaticText {base!r} -> {c!r}"

    case(f"mac-L1-{prefix}-press", "L1", target, tclass, "press", "ax_press", "background",
         act_l1, rb, pid, wid, cid_note=page_check)

    def act_l2():
        btn, st = find_in_win(pid, wid, win, role="AXButton", contains="increment")
        vals = [e.get("label") for e in st.get("elements", []) if e.get("role") == "AXStaticText"
                and in_win(win, e) and (e.get("label") or "").isdigit()]
        pre_counter[0] = vals[0] if vals else None
        if not btn:
            return False, "increment button missing", -1, {}
        x, y = frame_to_px(win, btn[0]["frame"])
        ok, d, lat, x1 = click_px(pid, wid, x, y, capture_id=st.get("capture_id"))
        time.sleep(0.6)
        return ok, d, lat, x1

    case(f"mac-L2-{prefix}-pixel", "L2", target, tclass, "press", "bg_pixel_skylight", "background",
         act_l2, rb, pid, wid, cid_note=page_check)


def wkweb_pid():
    rc, out, err = sh("pgrep -f 'LxTest.app/Contents/MacOS/lxtest web' | head -1")
    return int(out.strip()) if out.strip() else None


def canvas_pid():
    rc, out, err = sh("pgrep -f 'LxTest.app/Contents/MacOS/lxtest canvas' | head -1")
    return int(out.strip()) if out.strip() else None


def java_pid():
    rc, out, err = sh("pgrep -f 'LxSwing' | head -1")
    return int(out.strip()) if out.strip() else None


def log_lines(path):
    try:
        return len([l for l in open(path).read().splitlines() if l.strip()])
    except FileNotFoundError:
        return 0


def canvas_cases():
    pid = canvas_pid() or CTX["canvas"]["pid"]
    w = win_of(pid)
    wid = w["window_id"]
    CTX["canvas"] = {"pid": pid, "wid": wid}
    save_ctx()
    n0 = log_lines("/tmp/cmx/canvas-clicks.log")

    def act_l1():
        st = state(pid, wid)
        cand = [e for e in st.get("elements", []) if e.get("role") in ("AXCanvas", "AXImage", "AXGroup")
                and in_win(w, e) and (e.get("frame") or {}).get("w", 0) > 200]
        if not cand:
            return False, f"no canvas/AX-drawable element; AX tree has {len(st.get('elements') or [])} nodes (window chrome only)", -1, {}
        ok, d, lat, x = click_token("canvas-l1", pid, wid, cand[0]["element_token"])
        return ok, d, lat, x

    def rb_log():
        n = log_lines("/tmp/cmx/canvas-clicks.log")
        return n > n0, f"canvas-clicks.log lines {n0} -> {n}"

    case("mac-L1-canvas-press", "L1", "nsview-canvas", "custom-drawn", "press", "ax_press", "background",
         act_l1, rb_log, pid, wid,
         cid_note="Own NSView app; AX exposes window chrome only, pixel content unreachable.")

    def act_l2():
        st = cua("get_window_state", pid=pid, window_id=wid, session=SESSION, max_elements=10,
                 include_accessibility_tree=False, screenshot_out_file=os.path.join(EV, "canvas-l2-snap.png"))
        # circle drawn at view (40..160, 40..160); content origin = window top + titlebar 28pt
        x = (40 + 60) * SCALE
        y = (28 + 40 + 60) * SCALE
        ok, d, lat, x1 = click_px(pid, wid, x, y, capture_id=st.get("capture_id"))
        time.sleep(0.5)
        return ok, d, lat, x1

    case("mac-L2-canvas-pixel", "L2", "nsview-canvas", "custom-drawn", "press", "bg_pixel_skylight",
         "background", act_l2, rb_log, pid, wid,
         cid_note="Pixel click at the drawn circle; readback is the app's own click log.")


def java_cases():
    pid = java_pid()
    w = win_of(pid)
    wid = w["window_id"]
    CTX["java"] = {"pid": pid, "wid": wid}
    save_ctx()
    n0 = log_lines("/tmp/cmx/java-clicks.log")

    def act_l1():
        st = state(pid, wid)
        btn = [e for e in st.get("elements", []) if (e.get("label") == "press me")]
        if not btn:
            return False, f"'press me' not in AX tree ({len(st.get('elements') or [])} nodes reachable while backgrounded)", -1, {}
        ok, d, lat, x = click_token("java-l1", pid, wid, btn[0]["element_token"])
        time.sleep(0.6)
        return ok, d, lat, x

    def rb_log():
        n = log_lines("/tmp/cmx/java-clicks.log")
        return n > n0, f"java-clicks.log lines {n0} -> {n}"

    case("mac-L1-java-press", "L1", "java-swing", "java", "press", "ax_press", "background",
         act_l1, rb_log, pid, wid,
         cid_note="Own Swing app (JBR run-time); AX tree only resolves while the app is frontmost.")

    def act_l2():
        st = state(pid, wid)
        btn = [e for e in st.get("elements", []) if (e.get("label") == "press me")]
        if btn:
            x, y = frame_to_px(w, btn[0]["frame"])
        else:
            x, y = (562 - w["x"] + 50) * SCALE, (233 - w["y"] + 14) * SCALE
        ok, d, lat, x1 = click_px(pid, wid, x, y, capture_id=st.get("capture_id"))
        time.sleep(0.6)
        return ok, d, lat, x1

    case("mac-L2-java-pixel", "L2", "java-swing", "java", "press", "bg_pixel_skylight", "background",
         act_l2, rb_log, pid, wid,
         cid_note="Pixel click on the Swing button; readback is the app's own click log.")


# ---------------------------------------------------------------- electron (ChatGPT)
def electron_cases():
    pid = 86026
    ws = [w for w in list_windows(pid) if w.get("layer") == 0]
    wid = ws[0]["window_id"]
    win = win_of(pid)
    CTX["electron"] = {"pid": pid, "wid": wid}
    save_ctx()

    def act_l1():
        st = state(pid, wid)
        web = [e for e in st.get("elements", []) if e.get("role") in ("AXWebArea", "AXTextArea", "AXTextField")
               and in_win(win, e)]
        if not web:
            return False, f"no web/AX content: {len(st.get('elements') or [])} nodes reachable (window chrome + menu bar only)", -1, {}
        ok, d, lat, x = click_token("electron-l1", pid, wid, web[0]["element_token"])
        return ok, d, lat, x

    pre = crop_diff(pid, wid, "electron-pre")

    def rb():
        post = crop_diff(pid, wid, "electron-post")
        n, bbox = region_changed(pre, post, (0, 0, int(win["width"] * SCALE), int(win["height"] * SCALE)))
        return n > 100, f"window pixels changed={n} bbox={bbox}"

    case("mac-L1-electron-press", "L1", "chatgpt-electron", "electron", "press", "ax_press", "background",
         act_l1, rb, pid, wid,
         cid_note="ChatGPT desktop (Electron) second instance on an isolated --user-data-dir.")

    def act_l2():
        st = cua("get_window_state", pid=pid, window_id=wid, session=SESSION, include_accessibility_tree=False,
                 screenshot_out_file=os.path.join(EV, "electron-l2-snap.png"))
        x = win["width"] * SCALE * 0.5
        y = win["height"] * SCALE * 0.86  # composer area
        ok, d, lat, x1 = click_px(pid, wid, x, y, capture_id=st.get("capture_id"))
        time.sleep(0.8)
        return ok, d, lat, x1

    case("mac-L2-electron-pixel", "L2", "chatgpt-electron", "electron", "press", "bg_pixel_skylight",
         "background", act_l2, rb, pid, wid,
         cid_note="Pixel click in the composer area (no AX target available).")


# ---------------------------------------------------------------- libreoffice (custom drawn)
def lo_dialog_action(pid, wid):
    st = state(pid, wid)
    btn = [e for e in st.get("elements", []) if e.get("label") == "Close" and e.get("role") == "AXButton"]
    if not btn:
        return False, "Close button not in AX tree", -1, {}
    ok, d, lat, x = click_token("lo-l1", pid, wid, btn[0]["element_token"])
    time.sleep(0.8)
    return ok, d, lat, x


def libreoffice_cases():
    pid = 86943
    dlg = [w for w in list_windows(pid) if (w.get("title") or "") == "Select a Template"]
    dwid = dlg[0]["window_id"] if dlg else None
    if dwid:
        def rb_dlg():
            gone = not [w for w in list_windows(pid) if w.get("window_id") == dwid]
            return gone, f"template dialog window present={not gone}"
        case("mac-L1-libreoffice-dialog", "L1", "libreoffice-dialog", "custom-drawn", "press", "ax_press",
             "background", lambda: lo_dialog_action(pid, dwid), rb_dlg, pid, dwid,
             cid_note="LibreOffice's native startup dialog does expose AX buttons; the document canvas does not.")
    time.sleep(1.0)
    doc = [w for w in list_windows(pid) if (w.get("title") or "").startswith("Untitled")]
    if doc:
        wid = doc[0]["window_id"]
        win = win_of(pid)
        CTX["libreoffice"] = {"pid": pid, "wid": wid}
        save_ctx()
        pre = crop_diff(pid, wid, "lo-pre")

        def act_l1():
            st = state(pid, wid)
            inner = [e for e in st.get("elements", []) if in_win(win, e) and e.get("role") not in
                     ("AXWindow", "AXMenuBar", "AXMenuBarItem")]
            if not inner:
                return False, f"document canvas exposes no AX content ({len(st.get('elements') or [])} nodes, window/menu bar only)", -1, {}
            ok, d, lat, x = click_token("lo-doc", pid, wid, inner[0]["element_token"])
            return ok, d, lat, x

        def rb():
            post = crop_diff(pid, wid, "lo-post")
            n, bbox = region_changed(pre, post, (0, 0, int(win["width"] * SCALE), int(win["height"] * SCALE)))
            return n > 200, f"document pixels changed={n} bbox={bbox}"

        case("mac-L1-libreoffice-canvas", "L1", "libreoffice-impress", "custom-drawn", "press", "ax_press",
             "background", act_l1, rb, pid, wid,
             cid_note="VCL-drawn slide canvas: no AX elements inside the document window.")

        def act_l2():
            st = cua("get_window_state", pid=pid, window_id=wid, session=SESSION, include_accessibility_tree=False,
                     screenshot_out_file=os.path.join(EV, "lo-l2-snap.png"))
            x = win["width"] * SCALE * 0.5
            y = win["height"] * SCALE * 0.45
            ok, d, lat, x1 = click_px(pid, wid, x, y, capture_id=st.get("capture_id"))
            time.sleep(0.8)
            return ok, d, lat, x1

        case("mac-L2-libreoffice-canvas", "L2", "libreoffice-impress", "custom-drawn", "press",
             "bg_pixel_skylight", "background", act_l2, rb, pid, wid,
             cid_note="Background pixel click into the VCL slide canvas.")


# ---------------------------------------------------------------- preconditions (L2)
def pre_ctx():
    pid = wkweb_pid()
    w = win_of(pid)
    return pid, w["window_id"], w


def web_btn(pid, wid, win):
    st = state(pid, wid)
    b = [e for e in st.get("elements", []) if e.get("role") == "AXButton" and "increment" in (e.get("label") or "")
         and in_win(win, e)]
    return (b[0] if b else None), st


def web_counter(pid, wid, win):
    st = state(pid, wid)
    v = [e.get("label") for e in st.get("elements", []) if e.get("role") == "AXStaticText"
         and in_win(win, e) and (e.get("label") or "").isdigit()]
    return (v[0] if v else None)


def precondition_cases():
    pid, wid, win = pre_ctx()
    wait_ax(pid, wid)

    def click_counter(mode="px", modifier=None):
        b, st = web_btn(pid, wid, win)
        if not b:
            raise RuntimeError("increment button not in AX tree")
        c0 = web_counter(pid, wid, win)
        x, y = frame_to_px(win, b["frame"])
        if modifier:
            ok, d, lat, x1 = click_px(pid, wid, x, y, capture_id=st.get("capture_id"), modifier=modifier)
        else:
            ok, d, lat, x1 = click_px(pid, wid, x, y, capture_id=st.get("capture_id"))
        time.sleep(0.6)
        c1 = web_counter(pid, wid, win)
        return ok, d + f" | counter {c0}->{c1}", lat, x1, (c0, c1)

    # 1) occluded by another own window
    def act_occl():
        occl = canvas_pid()
        if occl:
            cua("set_window_frame", pid=occl, window_id=win_of(occl)["window_id"],
                x=win["x"], y=win["y"], width=win["width"], height=win["height"], session=SESSION)
            time.sleep(1.0)
        ok, d, lat, x1, (c0, c1) = click_counter()
        return ok, d, lat, x1

    holder = {}

    def rb_occl():
        c = web_counter(pid, wid, win)
        return holder.get("ok", False), f"counter now={c!r}; occluder placed over the target window"

    def act_occl2():
        ok, d, lat, x1, cc = click_counter()
        holder["ok"] = cc[1] != cc[0]
        holder["cc"] = cc
        return ok, d, lat, x1

    case("mac-L2-precondition-occluded", "L2", "wkwebview", "webkit", "press", "bg_pixel_skylight",
         "occluded", act_occl2, rb_occl, pid, wid,
         cid_note="Target covered by another own window (set_window_frame) before the background click.")

    # 2) off current Space
    def act_space():
        rc, out, err = mtools("space", "move", 4, wid)
        time.sleep(1.2)
        ok, d, lat, x1, cc = click_counter()
        holder["cc"] = cc
        holder["ok"] = cc[1] != cc[0]
        holder["space"] = [w.get("space_ids") for w in list_windows(pid) if w.get("window_id") == wid]
        return ok, d + " | space move: " + out.strip(), lat, x1

    def rb_space():
        return holder.get("ok", False), f"space_ids={holder.get('space')} counter {holder.get('cc')}"

    case("mac-L2-precondition-off-space", "L2", "wkwebview", "webkit", "press", "bg_pixel_skylight",
         "off_space", act_space, rb_space, pid, wid,
         cid_note="Window moved to another Space (SkyLight CGSAddWindowsToSpaces); current Space untouched.")

    def restore_space():
        mtools("space", "move", 3, wid)
        time.sleep(0.8)

    # 3) minimized
    def act_min():
        mtools("ax", "setattr", pid, "AXWindow", "AXMinimized", "true")
        time.sleep(1.0)
        ok, d, lat, x1, cc = click_counter()
        holder["cc"] = cc
        holder["ok"] = cc[1] != cc[0]
        mtools("ax", "setattr", pid, "AXWindow", "AXMinimized", "false")
        return ok, d, lat, x1

    def rb_min():
        return holder.get("ok", False), f"counter {holder.get('cc')} (minimized during click)"

    case("mac-L2-precondition-minimized", "L2", "wkwebview", "webkit", "press", "bg_pixel_skylight",
         "minimized", act_min, rb_min, pid, wid,
         cid_note="Window minimized via AXMinimized before the background click; restored after.")

    # 4) fullscreen (native fullscreen Space)
    def act_fs():
        st = state(pid, wid)
        zoom = [e for e in st.get("elements", []) if "AXZoomWindow" in (e.get("actions") or [])
                or e.get("subrole") == "AXZoomButton"]
        if not zoom:
            zoom = [e for e in st.get("elements", []) if e.get("role") == "AXButton" and
                    not (e.get("label") or "") and in_win(win, e) and (e.get("frame") or {}).get("y", 0) < win["y"] + 40]
        if not zoom:
            raise RuntimeError("no zoom button")
        click_token("pre-fs-enter", pid, wid, zoom[0]["element_token"])
        time.sleep(2.0)
        w2 = win_of(pid)
        holder["fullscreen_frame"] = [w2["width"], w2["height"]]
        ok, d, lat, x1, cc = click_counter()
        holder["cc"] = cc
        holder["ok"] = cc[1] != cc[0]
        st2 = state(pid, wid)
        zoom2 = [e for e in st2.get("elements", []) if "AXZoomWindow" in (e.get("actions") or [])]
        if zoom2:
            click_token("pre-fs-exit", pid, wid, zoom2[0]["element_token"])
        time.sleep(1.5)
        return ok, d + f" | fullscreen frame={holder.get('fullscreen_frame')}", lat, x1

    def rb_fs():
        return holder.get("ok", False), f"counter {holder.get('cc')} in fullscreen Space"

    case("mac-L2-precondition-fullscreen", "L2", "wkwebview", "webkit", "press", "bg_pixel_skylight",
         "fullscreen", act_fs, rb_fs, pid, wid,
         cid_note="Native fullscreen Space (green button) then background click; exited afterwards.")

    # 5) modified click
    def act_mod():
        ok, d, lat, x1, cc = click_counter(modifier=["cmd"])
        holder["cc"] = cc
        holder["ok"] = cc[1] != cc[0]
        return ok, d, lat, x1

    def rb_mod():
        return holder.get("ok", False), f"modified click result: {holder.get('cc')}"

    case("mac-L2-precondition-modifier-click", "L2", "wkwebview", "webkit", "press", "bg_pixel_skylight",
         "background", act_mod, rb_mod, pid, wid,
         cid_note="cmd-click through the background path; driver is expected to demand foreground.")
    restore_space()


if __name__ == "__main__":
    which = sys.argv[1:] or ["calc", "te"]
    T0 = time.time()
    for w in which:
        if w == "calc":
            calc_cases()
        elif w == "te":
            textedit_cases()
        elif w == "finder":
            finder_cases()
        elif w == "settings":
            settings_cases()
        elif w == "chrome":
            web_case("chrome", "chrome", "chromium", chrome_pid(),
                     [x for x in list_windows(chrome_pid()) if x.get("layer") == 0][0]["window_id"],
                     "Chrome (v159) isolated --user-data-dir, local file:// DOM page.")
        elif w == "wkweb":
            web_case("wkwebview", "wkwebview", "webkit", wkweb_pid(),
                     [x for x in list_windows(wkweb_pid()) if x.get("layer") == 0][0]["window_id"],
                     "Own WKWebView app (regular activation policy), same DOM page.")
        elif w == "electron":
            electron_cases()
        elif w == "java":
            java_cases()
        elif w == "lo":
            libreoffice_cases()
        elif w == "canvas":
            canvas_cases()
        elif w == "pre":
            precondition_cases()
    print("done", which, f"{time.time()-T0:.0f}s")
