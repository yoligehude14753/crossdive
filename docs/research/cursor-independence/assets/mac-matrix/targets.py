#!/usr/bin/env python3
"""Target registry + L1/L2 case definitions for the macOS matrix."""
import json, os, re, subprocess, sys, time
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import matrix as m
from matrix import (mtools, cua, list_windows, target_window, pointer, frontmost, state,
                    run_case, els, find_el, click_token, click_px, EV, RAW, SESSION, sh)

LOG = os.path.join(RAW, "setup.log")


def note(target, pid, wid, extra=""):
    with open(LOG, "a") as f:
        f.write(f"{time.strftime('%H:%M:%S')} {target} pid={pid} wid={wid} {extra}\n")


def wait_window(pid, timeout=12):
    t0 = time.time()
    while time.time() - t0 < timeout:
        w = target_window(pid)
        if w:
            return w
        time.sleep(0.4)
    return None


def activate_once(pid):
    rc, out, err = mtools("activate", pid)
    time.sleep(0.8)
    return rc == 0


def launch_bg(bundle, extra_args=None, new_instance=True, urls=None):
    args = {"bundle_id": bundle, "session": SESSION, "creates_new_application_instance": new_instance}
    if urls:
        args["urls"] = urls
    if extra_args:
        args["additional_arguments"] = extra_args
    r = cua("launch_app", **args)
    return r.get("pid"), r


def shot_crop(pid, wid, path, box):
    """Capture window screenshot without AX walk; box in screenshot px (x1,y1,x2,y2)."""
    r = cua("get_window_state", pid=pid, window_id=wid, include_accessibility_tree=False,
            screenshot_out_file=path, session=SESSION)
    return os.path.exists(path)


def img_hash_diff(a, b):
    try:
        from PIL import Image, ImageChops
        ia, ib = Image.open(a).convert("RGB"), Image.open(b).convert("RGB")
        if ia.size != ib.size:
            return 1.0
        d = ImageChops.difference(ia, ib)
        bbox = d.getbbox()
        n = sum(1 for p in d.getdata() if sum(p) > 12)
        return n / float(ia.size[0] * ia.size[1]), bbox
    except Exception as e:
        return -1.0, str(e)
