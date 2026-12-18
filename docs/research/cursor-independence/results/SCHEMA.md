# 实验记录 schema v1

每个实验用例产出一行 JSON，按平台分文件：
`results/macos-L1L2.json`、`results/macos-L3.json`、`results/windows-L1L2.json`、`results/windows-L3.json`

```json
{
  "id": "mac-L1-calculator-press",
  "platform": "macos",
  "layer": "L1",
  "target": "calculator",
  "target_class": "appkit|swiftui|webkit|chromium|electron|java|custom-drawn|win32|winui3|uwp|wpf|explorer|notepad",
  "op": "press|set_value|type|select|menu|scroll|drag|hover",
  "method": "ax_press|ax_value|ax_selected|key_pid|bg_pixel_skylight|postmessage|uia_invoke|uia_value|sendinput|touch_inject|foreground_warp",
  "preconditions": "background|occluded|off_space|minimized|fullscreen|foreground",
  "pointer_delta_px": 0.0,
  "pointer_samples": 1200,
  "focus_changes": 0,
  "zorder_changed": false,
  "action_effective": true,
  "readback_ok": true,
  "readback_evidence": "display=49",
  "latency_ms": 42,
  "cleanup_ok": true,
  "notes": ""
}
```

判据（写结论时必须对齐）：
- `pointer_delta_px <= 2` 才算「不碰用户指针」。
- `focus_changes == 0` 且 `zorder_changed == false` 才算「不抢屏幕」。
- `action_effective && readback_ok` 才算「真的点到了」。
- 任一为 false 必须在 `notes` 写清失败原因与边界条件。
