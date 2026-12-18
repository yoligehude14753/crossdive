# CuaDriver 逆向侦察：「后台驱动窗口、不抢鼠标指针」是怎么做到的

- **侦察对象**：`/Applications/CuaDriver.app`，`CFBundleIdentifier=com.trycua.driver`，版本 **0.36.0**
- **侦察方式**：只读静态分析（`plutil` / `otool` / `nm -u` / `strings` / `codesign` / `objc` 选择器提取）+ 只读 CLI（`--help` / `status` / `permissions status` / `describe <tool>` / `cursor-theme list`）+ 进程与 `~/Library/LaunchAgents` 清点。**全程未执行任何 click / type / drag / move_cursor，未移动真实指针、未抢焦点。**
- **二进制**：`Contents/MacOS/cua-driver`（79 MB，x86_64 + arm64 universal，Rust，含大量 `crates/platform-macos/src/*.rs` 源码路径泄漏）、`Contents/MacOS/cua-cursor-theme`（5.3 MB，品牌指针主题编译器 sidecar）
- **签名**：`Developer ID Application: Cua AI, Inc. (YCK386LBJ7)`，Runtime 26.5.0（Hardened），已公证（Notarization Ticket=stapled），带 `embedded.provisionprofile`

---

## 0. 一句话结论

**它确实做到了「不抢指针」——但不是靠某一个魔法 API，而是三条投递通道 + 一个焦点守卫 + 一层自绘指针覆盖窗组成的体系**：

1. **AX 通道**（首选）：`AXUIElementPerformAction` / `AXUIElementSetAttributeValue` —— 纯 RPC，不产生任何鼠标事件，窗口最小化/不在当前 Space 也能用。
2. **SkyLight 私有按 pid 投递**（像素坐标路径的默认）：`SLPSPostEventRecordTo`（focus-without-raise 事件记录）+ `SLEventPostToPid`，绕过 HID 事件流，指针原地不动、窗口不抬升。
3. **HID 前景通道**（最后手段）：`CGEventPost` + `CGWarpMouseCursorPosition` —— **这条会真的移动用户指针**，所以默认关闭，要显式 `delivery_mode:"foreground"`。
4. **`key_focus_guard` 模块**：投递后轮询 WindowServer 前台进程，若目标 app 自己抢了焦点，几十毫秒内把焦点还给用户窗口。
5. **品牌指针**是一层 **真实 AppKit 窗口**（`NSWindow` borderless + `setIgnoresMouseEvents:` 点击穿透 + `setCollectionBehavior:` 全空间可见），由 `.cua-theme`（dotLottie 编译产物）驱动 12 种动作状态动画，与系统光标完全无关——**系统光标既没被隐藏也没被替换**。

---

## 1. 输入注入路径（Q1）

### 1.1 链接符号总账

```bash
nm -u /Applications/CuaDriver.app/Contents/MacOS/cua-driver | grep -iE "CGEventPost|AXUIElement|IOHID|SCStream"
```

| 命中符号 | 说明 | 归属 |
|---|---|---|
| `_CGEventPost` | 投递到 HID tap（**会走系统事件流**，前景路径） | CoreGraphics（`otool -L` 已链接） |
| `_CGEventPostToPid` | 按 pid 投递（不经过 HID） | CoreGraphics |
| `_CGEventCreateMouseEvent` / `_CGEventCreateKeyboardEvent` / `_CGEventSourceCreate` / `_CGEventSetFlags` / `_CGEventSetIntegerValueField` / `_CGEventSetLocation` | 合成鼠标/键盘事件 | CoreGraphics |
| `_CGWarpMouseCursorPosition` | **真实指针瞬移**（仅前景/desktop scope） | CoreGraphics |
| `_CGAssociateMouseAndMouseCursorPosition` | 解绑/重绑指针与鼠标硬件关联（配合 warp 防抖动） | CoreGraphics |
| `_CGEventTapCreateForPid` / `_CGEventTapEnable` | 按 pid 建事件 tap —— `key_focus_guard` 的观测端 | CoreGraphics |
| `_CGEventSourceSecondsSinceLastEventType` | 判断「用户是否正在操作」，用于放开守卫 | CoreGraphics |
| `_AXUIElementPerformAction` | **AX 动作通道**（press / show_menu / pick …） | ApplicationServices |
| `_AXUIElementSetAttributeValue` | **AX 属性写通道**（`kAXSelectedText` / `kAXValue`） | ApplicationServices |
| `_AXUIElementCopyAttributeValue` / `_AXUIElementCopyElementAtPosition` / `_AXUIElementCreateApplication` / `_AXUIElementIsAttributeSettable` / `_AXUIElementSetMessagingTimeout` | AX 读/定位/超时 | ApplicationServices |
| `__AXUIElementCreateWithRemoteToken` / `__AXUIElementGetWindow` | **私有 AX 符号**：CGWindowID ↔ AXWindow 元素互认 | HIServices 私有 |
| `IOHIDUserDevice` / `InjectSyntheticPointerInput` / `NSEvent` / `CGEventTapCreate`（非 ForPid） | **零命中** | — |

> 关键否证：**没有** `IOHIDUserDevice`、**没有** `InjectSyntheticPointerInput`、**没有** 基于 `NSEvent` 的 `NSApp postEvent`、**没有** 全局 `CGEventTapCreate`。也就是说它不是「造一个虚拟 HID 设备」（那会污染整条硬件事件流），也不是「往自己的 NSApplication 事件队列塞事件」（那只会进自己）。

### 1.2 SkyLight 私有框架：dlopen + 三个符号

```bash
nm -u cua-driver | grep -iE "dlopen|dlsym|objc_getClass"
# _dlopen   _dlsym   _objc_getClass     ← 全部存在
strings -a cua-driver | grep SkyLight
# /System/Library/PrivateFrameworks/SkyLight.framework/SkyLight
strings -a cua-driver | grep -oE "SL(Event|PS)[A-Za-z]+" | sort -u
# SLEventPostToPid
# SLPSPostEventRecordTo
# SLPSSetFrontProcessWithOptions
```

因为走 `dlopen`/`dlsym` 动态解析，这三个私有符号**不会**出现在 `nm -u` 里，只在字符串常量区。

二进制内嵌的 `MACOS.md` 文档把算法写得很直白（`strings` 原文）：

> **Pixel-click dispatch (macOS)**
> The pixel click is routed through SkyLight's per-pid event path (`SLEventPostToPid`), not the system HID stream. The dispatch recipe is the backgrounded "noraise" sequence: a focus-without-raise SLPS event record to the target window, followed by an off-screen user-activation primer and the real click. The target window becomes AppKit-key for event routing, but it does **not** rise to the front of the z-stack, macOS's "switch to Space with windows for app" follow is suppressed, and the user's front window keeps key status, so their typing keeps landing there.

注意这里承认了一个**重要让步**：后台像素点击会让目标窗口变成 **AppKit-key**（否则事件路由不到控件）——但用 `SLPSSetFrontProcessWithOptions` 的「no-raise」标志位阻止了 z-order 抬升和 Space 切换，所以用户看到的画面不变、键盘输入继续落在自己窗口。

### 1.3 投递通道枚举（来自 `ActionRoute` 契约）

`strings` 提取到的 `cua_driver_contract::outputs::ActionRoute` 取值，即驱动内部的完整路由清单：

| 平台 | 路由标识 | 载体 |
|---|---|---|
| macOS | `macos_ax_action` | `AXUIElementPerformAction` |
| macOS | `macos_ax_value` | `AXUIElementSetAttributeValue` |
| macOS | `macos_ax_window_frame` | AX 窗口几何写（`AXPosition`/`AXSize`） |
| macOS | **`macos_cg_event_pid`** | **按 pid 事件投递（CGEventPostToPid / SkyLight 按 pid）** |
| macOS | **`macos_cg_event_hid`** | **HID 事件流（CGEventPost @ cghidEventTap）＝会动真实指针** |
| macOS | `macos_apple_event` | NSAppleEventDescriptor（浏览器地址栏等特殊情况） |
| macOS | **`agent_cursor_overlay`** | 自绘覆盖窗（纯视觉） |
| Windows | `windows_uia_*` / `windows_post_message` / `windows_send_input` / `windows_set_cursor_pos` | UIA、PostMessage、SendInput、SetCursorPos |
| Linux | `linux_at_spi_*` / `linux_x_test` / `linux_x11_mpx_uinput` / `linux_wayland_virtual_pointer` / `linux_cua_compositor_inject` / `linux_hyprland_isolated_input` | AT-SPI、XTEST、XInput2、Wayland 虚拟指针、自家 compositor 注入、Hyprland 隔离输入 |
| 浏览器 | `browser_cdp_input_mouse` / `browser_cdp_input_key` | CDP `Input.dispatchMouseEvent` / `Input.dispatchKeyEvent` |

`ActionRoute` 的语义分组：`accessibility | synthetic_events | global_input | system_api | dom | trusted_input`。**`global_input` 就是「动真实指针」那一类**，默认路径不碰它。

### 1.4 `delivery_mode` 契约（三档升级）

`cua-driver describe click` 原文：

> `delivery_mode`: Default `"background"` (no fronting). `"foreground"` briefly fronts the window, acts, then restores the prior app; needs `window_id` and is required for modified clicks. Escalate in order: **AX element_token → background pixel → foreground**, checking state between rungs.

`cua-driver describe type_text` 原文：

> Insert text via `AXSetAttribute(kAXSelectedText)` into the element given by `element_token`, or the pid's focused element. Does not press keys… If AX insertion is unsupported (Chromium/Electron), it falls back to **CGEvent typing** when the route fits the transport budget.
> `delivery_mode` 默认 `"background"`: AX insert, then CGEvent keys, **no focus steal**.

### 1.5 Q1 结论表

| 结论 | 证据命令与输出片段 | 文件路径 / 符号 |
|---|---|---|
| 主注入是 AX RPC，不是鼠标事件 | `describe click`：「Prefer `element_token`… works on backgrounded, minimized or off-Space windows, and moves no cursor or focus」 | `_AXUIElementPerformAction`, `_AXUIElementSetAttributeValue` |
| 像素路径默认走 SkyLight 按 pid，不是 HID | `strings` 内嵌 MACOS.md：「routed through SkyLight's per-pid event path (`SLEventPostToPid`), not the system HID stream」 | `/System/Library/PrivateFrameworks/SkyLight.framework/SkyLight` + `SLEventPostToPid` / `SLPSPostEventRecordTo` / `SLPSSetFrontProcessWithOptions`（dlopen/dlsym） |
| 真指针移动只在前景/desktop scope | `_CGWarpMouseCursorPosition` + `_CGAssociateMouseAndMouseCursorPosition` 存在；`move_cursor` 文档：「"window" (default) moves only the agent cursor overlay; "desktop" moves the real OS pointer」 | CoreGraphics |
| 没有虚拟 HID 设备、没有全局事件 tap | `nm -u \| grep IOHID` → 空；`grep CGEventTapCreate$` → 空（只有 `CGEventTapCreateForPid`） | — |
| 键盘文本优先 AX 写入，兜底 CGEvent | `describe type_text`：「Insert text via `AXSetAttribute(kAXSelectedText)`… falls back to CGEvent typing」 | `kAXSelectedText` |
| 快捷键走 post 到 pid 的 focused window | Windows 侧文档同构：`PostMessage(WM_KEYDOWN/UP)`；macOS 侧 `hotkey` 用 `delivery_mode` 控制，`press_key`/`hotkey` 均带 `delivery_mode` | `PressKeyInput` / `HotkeyInput` 契约含 `delivery_mode` |

---

## 2. 屏幕采集（Q2）

### 2.1 框架与 API

```bash
otool -L cua-driver | grep -i ScreenCaptureKit
# /System/Library/Frameworks/ScreenCaptureKit.framework/Versions/A/ScreenCaptureKit
nm -u cua-driver | grep -E "SCContentFilter|SCStream|CGWindowListCreateImage"
```

| 命中 | 含义 |
|---|---|
| `_OBJC_CLASS_$_SCContentFilter`, `_OBJC_CLASS_$_SCStream`, `_OBJC_CLASS_$_SCStreamConfiguration`, `_OBJC_CLASS_$_SCShareableContent`, `_OBJC_CLASS_$_SCContentSharingPicker` | 完整 ScreenCaptureKit 栈 |
| **`initWithDesktopIndependentWindow:`** | **按单个窗口建 filter**（窗口级采集，与其它窗口在屏与否无关） |
| `initWithDisplay:excludingApplications:exceptingWindows:` / `initWithDisplay:excludingWindows:` / `initWithDisplay:includingApplications:exceptingWindows:` / `initWithDisplay:includingWindows:` | 显示器级 filter，可**排除指定窗口** |
| `showsCursor` / `setShowsCursor:` | 采集时是否把系统光标烤进像素 |
| `sourceRect` / `contentRect` / `pointPixelScale` / `captureResolution` | 裁剪与缩放 |
| `_CGWindowListCopyWindowInfo` | 窗口枚举 / bounds / z-order / layer / space_ids（不用于抓屏） |
| `CGWindowListCreateImage` / `CGDisplayCreateImage` | **零命中**（不走已废弃的老接口） |
| `_SCStreamFrameInfo*` 系列（DirtyRects / ContentRect / ScaleFactor / BoundingRect …） | 帧级元数据，说明真的在消费 SCStream 帧回调 |

### 2.2 两种采集范围

| 工具 | 范围 | 证据 |
|---|---|---|
| `get_window_state` | **单窗口**：AX 树 + 该窗口截图 | `describe get_window_state`：「Snapshot a window: the accessibility tree plus a screenshot」；实现依赖 `initWithDesktopIndependentWindow:` |
| `get_desktop_state` | **整块显示器** | `describe get_desktop_state`：「Capture the full display. The long edge is capped at `max_image_dimension`… Vision-only: no AX tree walk.」 |
| 录制 | SCStream 视频流 | `crates/platform-macos/src/video_sckit.rs`，`SCRecordingOutput::new_with_delegate`，「macOS 15.0+ is required for native ScreenCaptureKit video」 |

响应里带 `capture_scope` / `effective_scope`（`window` | `desktop`）、`desktop_capture_authorized`、`agent_overlay_capture`，说明采集范围是**逐次声明并被记录**的，不是隐式全屏。

### 2.3 自绘覆盖窗被主动排除出像素（关键设计）

`AgentOverlayCapture` 契约（`status` / `method` / `reason`）三态描述原文：

> - **excluded**：*Overlay windows were on screen and were kept out of the pixels.*
> - **not_present**：*No Driver overlay pixels were on screen, so there was nothing to keep out.*
> - **not_excluded**：*Overlay pixels may be in the capture; `reason` says why.*
>
> `method`：*Native mechanism that kept the overlay out, when `status` is `excluded`.*

对应错误串证明它走的是「让 ScreenCaptureKit 不带覆盖窗抓显示器」这条路，失败才退化：

```text
ScreenCaptureKit could not capture the display without the overlay window (
);
 the screencapture fallback includes every on-screen window
ScreenCaptureKit does not list the overlay window
```

> 这对我们是**重要警示**：桌面级截图时，覆盖窗要么被原生机制排除（`excluded`），要么退化到 `screencapture` —— 而 `screencapture` 会把覆盖窗**一起拍进去**，导致「AI 指针出现在自己的输入截图里」形成反馈环。这条必须在我们自己的实现里显式处理。

### 2.4 Q2 结论表

| 结论 | 证据命令与输出片段 | 路径 / 符号 |
|---|---|---|
| 窗口级采集用 ScreenCaptureKit 单窗口 filter | selector 字符串 `initWithDesktopIndependentWindow:`；`SCContentFilter` 类引用 | ScreenCaptureKit |
| 桌面级采集用 display filter，并可排除指定窗口 | `initWithDisplay:excludingApplications:exceptingWindows:` 等 4 个变体 | ScreenCaptureKit |
| 不使用已废弃的 `CGWindowListCreateImage` | `nm -u \| grep CGWindowListCreateImage` → 空 | — |
| 自己的覆盖窗被主动排除，失败才退 `screencapture` | 错误串「could not capture the display without the overlay window」+「screencapture fallback includes every on-screen window」 | `crates/platform-macos/src/capture.rs` |
| 系统光标可选择性烤入/排除 | `showsCursor` / `setShowsCursor:` | SCStreamConfiguration |

---

## 3. 「AI 指针」的视觉呈现（Q3）

**有，而且是产品级的一等公民**：独立 sidecar 二进制 + 主题格式 + 12 种动作状态 + 6 种运动风格 + 5 种特效。

### 3.1 双二进制结构

```bash
ls -la /Applications/CuaDriver.app/Contents/MacOS/
# cua-driver          79,071,296   ← 驱动主体
# cua-cursor-theme     5,363,552   ← 品牌指针主题编译器
ls /Applications/CuaDriver.app/Contents/Resources/
# AppIcon.icns                    ← 只有 App 图标，主题资源内嵌在二进制里
```

`cua-cursor-theme` 是**编译期工具**，不是运行时渲染器（默认主题 `cua.default` 内嵌在主二进制）。运行时若需要编译/预览主题，会去 `~/.local/bin/cua-cursor-theme` 找它：

```bash
cua-driver cursor-theme list
# cua-driver: cursor-theme compiler is unavailable at
# /Users/me/.local/bin/cua-cursor-theme: No such file or directory (os error 2)
# Reinstall Cua Driver so the matching authoring sidecar is present.
```

> 本机只装了 `.app`，没建 sidecar 符号链接，所以 `cursor-theme list` 不可用 —— 但**渲染不受影响**（默认主题在主二进制内）。

### 3.2 主题格式：`.cua-theme` = dotLottie + 自定义 manifest

`strings` 提取的 `cua-cursor-theme` 结构体与字段：

```text
struct ThemeManifest    // schema id version author license compatibility canvas hotspot actions
struct Canvas           // width height fps
struct Hotspot          // x y
struct AnimationRef     // animation still_frame
struct DotLottieManifest / struct DotLottieAnimation
```

- 容器：**dotLottie 归档**（zip），必须含 `cua/theme.json` + `manifest.json`
- 契约版本：`cua.cursor.theme/2`（v1 已退役：`cursor-theme source targets the retired v1 contract; remove \`modifiers\` and rebuild as cua.cursor.theme/2`）
- 完整性：`source_hash`、`source hash does not match its header`、`decoded length does not match its header`、压缩/解码体积上限、`not a Cua cursor-theme artifact`
- 画布：`128 canvas at 30 fps`（内嵌默认主题的参数）

**12 种动作状态**（`actions` 键，括号内为中文含义）：

| # | action | 用途 |
|---|---|---|
| 1 | `idle` | 空闲悬停 |
| 2 | `observe` | 正在读屏 / 观察 |
| 3 | `click` | 点击（含 ripple） |
| 4 | `drag` | 拖拽 |
| 5 | `scroll` | 滚动 |
| 6 | `text` | 文本输入（I-beam 形态） |
| 7 | `key` | 按键 |
| 8 | `navigate` | 页面跳转 |
| 9 | `app` | 切 app / 启动 app |
| 10 | `transfer` | 跨设备/跨窗口搬运 |
| 11 | `record` | 录制中 |
| 12 | `system` | 系统级状态 |

### 3.3 运动与特效（`set_agent_cursor_motion` 契约）

| 维度 | 取值 |
|---|---|
| `style` | `signature_arc`（默认）、`spring_settle`、`magnetic`、`comet_swoop`、`adaptive`、`classic`（旧的 Dubins 滑行） |
| `timing` | `native`（风格自带）、`fitts`（按距离与目标尺寸缩放）、`fixed` |
| `effects` | `trail`、`glow`、`magnet`、`ripple`、`squish`（各 `on` / `off` / `default`） |
| 参数 | `glide_duration_ms`、`dwell_after_click_ms`、`idle_hide_ms`、`turn_radius`、`start_handle`、`end_handle`、`arc_size`、`arc_flow`、`spring` |
| 无障碍 | `--cursor-reduced-motion <auto\|on\|off>`；`reduced_motion` 永远优先 |

### 3.4 覆盖窗是真 AppKit 窗口（点击穿透）

```bash
strings -a cua-driver | grep -E "initWithContentRect|orderFrontRegardless|setIgnoresMouseEvents|setCollectionBehavior|setLevel:|setHasShadow:|setOpaque:|contentView|setContentsScale:"
# initWithContentRect:styleMask:backing:defer:
# orderFrontRegardless
# setIgnoresMouseEvents:      ← 点击穿透，不抢任何鼠标事件
# setCollectionBehavior:      ← 跨 Space / 全屏辅助显示
# setLevel:  setHasShadow:  setOpaque:  setFrame:display:  contentView  setContentsScale:
```

`CAMetalLayer` / `CALayer` / `CATransaction` / `CVDisplayLink` **零命中** → 说明不是 Metal/CoreAnimation 合成，而是普通 `NSView` 内 CoreGraphics 重绘（轻量、可控）。绘制代码在漏出的源码路径 `crates/platform-macos/src/cursor/overlay.rs`（含行号 473 / 523 / 830 的 tracing 点）。

另有 `crates/platform-macos/src/pip/mod.rs` + `--experimental-pip-geometry WxH+X+Y`（默认 480x360，主屏右上）—— **画中画预览窗**，显示最近一次动作后的截图 + 一行标签，是第二种「AI 在场感」UI 表面。

### 3.5 系统光标：既没隐藏也没替换

```bash
nm -u cua-driver | grep -iE "CGDisplayHideCursor|CGDisplayShowCursor|CGSCursorSetHidden|NSCursor|setHiddenUntilMouseMoves"
# （零命中）
strings -a cua-driver | grep -i "showsCursor"
# showsCursor   setShowsCursor:     ← 这是 SCStreamConfiguration 的采集属性，不是系统光标 API
```

**结论：不存在全局隐藏/替换系统光标的代码路径。** 品牌指针是**叠加的第二根指针**，真实指针仍在原地（可能被 `showsCursor=false` 从截图里排除，但屏幕上依然可见）。

### 3.6 会话级隔离与自动清理

`strings` 内嵌文档原文：

> **agent cursor overlay (serve only — needs the daemon UI runloop)**：The overlay is ON by default: every MCP session automatically gets its own cursor (keyed by session id) that shows where the agent acts without moving the real pointer. **It is removed when the session ends.** A pure accessibility (AX) action snaps the cursor with a brief pulse on its first action instead of a long glide, so it can be easy to miss — do a pixel click or `move_cursor` first for a visibly gliding demo.

| 开关 | 作用 |
|---|---|
| `--no-overlay` | 整个 daemon 禁用覆盖层 |
| `--cursor-theme <id>` | 选主题（默认 `cua.default`） |
| `--cursor-reduced-motion <auto\|on\|off>` | 服从系统 / 强制静止帧 / 允许动效 |
| `--glide-ms` / `--dwell-ms` / `--idle-hide-ms` | 滑行时长 / 点击后停留 / 空闲后隐藏 |
| `set_agent_cursor_enabled` | 控制 idle 可见性 |
| `cursor.badges` | `minimal`（默认）/ `verbose` / `off` —— 徽标（显示投递/目标） |

`CursorVisualOutput` 字段：`requested_action`、`resolved_action`、`modifiers`、`phase`、`frame`、`preempted_count` —— 说明有**帧级动画状态机**，还有「被更高优先级动作抢占」计数。

### 3.7 Q3 结论表

| 结论 | 证据 | 路径 / 符号 |
|---|---|---|
| 有完整的品牌指针系统 | 独立 5.3 MB `cua-cursor-theme` 二进制 + `.cua-theme` dotLottie 格式 + `cua.default` 内嵌主题 | `Contents/MacOS/cua-cursor-theme` |
| 12 种动作状态动画 | `strings` 提取 `idle observe click drag scroll text key navigate app transfer record system` | `ThemeManifest.actions` |
| 6 风格 × 3 timing × 5 effects | `describe set_agent_cursor_motion` / `cua-driver cursor --help` | `CursorMotionEffects` |
| 覆盖窗是点击穿透的 NSWindow | `setIgnoresMouseEvents:`、`orderFrontRegardless`、`setCollectionBehavior:`、`initWithContentRect:styleMask:backing:defer:` | `crates/platform-macos/src/cursor/overlay.rs` |
| 不是 Metal/CA 合成 | `CAMetalLayer`/`CALayer`/`CVDisplayLink` 零命中 | — |
| 系统光标未隐藏/未替换 | `CGDisplayHideCursor`/`CGSCursorSetHidden`/`NSCursor` 类符号零命中 | — |
| 会话结束自动移除 | 文档「It is removed when the session ends」 | 会话生命周期 |

---

## 4. 进程 / 权限模型（Q4）

### 4.1 Bundle 属性

```bash
plutil -p /Applications/CuaDriver.app/Contents/Info.plist
```

| 键 | 值 | 含义 |
|---|---|---|
| `CFBundleIdentifier` | `com.trycua.driver` | — |
| `CFBundleShortVersionString` | `0.36.0` | — |
| **`LSUIElement`** | **`true`** | **无 Dock 图标的后台 agent（UIElement）** |
| `LSMinimumSystemVersion` | `13.0` | — |
| `NSScreenCaptureUsageDescription` | `Cua Driver captures the screen so agents can see and interact with the interface you ask them to control.` | 录屏 TCC 文案 |
| `NSAppleEventsUsageDescription` | `…uses Automation only when a requested action needs to communicate with another app.` | 自动化 TCC 文案 |
| `NSSupportsAutomaticTermination` | `true` | 可被系统回收 |

> 注意：**没有** `NSAccessibilityUsageDescription` —— macOS 的辅助功能（Accessibility）TCC **不需要** usage description 键，靠 `AXIsProcessTrustedWithOptions` 触发。

### 4.2 Entitlements

```bash
codesign -d --entitlements :- /Applications/CuaDriver.app
```

```xml
<key>com.apple.application-identifier</key>       <string>YCK386LBJ7.com.trycua.driver</string>
<key>com.apple.security.automation.apple-events</key>   <true/>
<key>com.apple.security.device.screen-capture</key>    <true/>
<key>keychain-access-groups</key>                  <array><string>YCK386LBJ7.com.trycua.driver</string></array>
```

| entitlement | 用途 |
|---|---|
| `com.apple.security.device.screen-capture` | 录屏（ScreenCaptureKit 前提） |
| `com.apple.security.automation.apple-events` | AppleScript / AppleEvent（浏览器地址栏等少量点） |
| `keychain-access-groups` | 「Computer History」加密块的密钥存放在原生凭据库 |

**辅助功能没有 entitlement** —— 它纯粹是 TCC 数据库授权，运行时用 `AXIsProcessTrustedWithOptions` 探测。

### 4.3 权限实测

```bash
cua-driver permissions status
# Accessibility:    ✅ granted
# Screen Recording: ✅ granted
# Direct Capture:     ❓ not checked (status is read-only; run `cua-driver permissions grant`)
# Source: driver-daemon
```

三档权限：

| 权限 | 必需性 | 缺了会怎样（文档原文摘要） |
|---|---|---|
| **Accessibility** | **硬必需** | 「If Accessibility is `false`, stop. AX reads and actions cannot work.」 |
| **Screen Recording** | 像素级操作必需 | 缺了只能走纯 AX：`get_window_state({include_screenshot:false})` + `element_token`，禁止截图/像素坐标/像素验证 |
| **Direct Capture**（Tahoe 新增） | 像素级采集必需 | 「deliberately triggers the additional private-window-picker bypass dialog before verifying live capture」 |

### 4.4 守护进程 / helper：**没有常驻 LaunchAgent，没有特权 helper**

```bash
ls ~/Library/LaunchAgents/ | grep -i cua        # 空
ls /Library/LaunchDaemons/ /Library/LaunchAgents/ | grep -i cua   # 空
ls /Library/PrivilegedHelperTools/ | grep -i cua                 # 空
ps -o pid,ppid,command -p 43291
# 43291  1  /Applications/CuaDriver.app/Contents/MacOS/cua-driver serve
```

| 结论 | 证据 |
|---|---|
| **无 SMJobBless / privileged helper** | `/Library/PrivilegedHelperTools/` 无 cua 条目；entitlements 无 `com.apple.security.sm-job-*` |
| **无 LaunchAgent/LaunchDaemon** | 两个目录 grep 皆空 |
| daemon 是**按需拉起**，PPID=1（被 launchd 收养，父进程已退出） | `ps -o ppid` → `1` |
| 启动方式**必须**经 LaunchServices，否则 TCC 归错主体 | 文档：「Start the daemon with `open -n -g -a CuaDriver --args serve` (the recommended form: goes through LaunchServices so TCC attributes the process to CuaDriver.app)。`cua-driver serve &` also works; the CLI auto-relaunches through `open -n -g -a CuaDriver` when it detects a wrong-TCC context (any IDE-spawned shell…)」 |
| socket + pidfile 在 cache 目录 | `~/Library/Caches/cua-driver/cua-driver.sock`（`srw-------`, 0600）、`cua-driver.pid` |
| Windows-only 的自启 | `cua-driver autostart enable/disable/status/kick` —— 「Register a logon Scheduled Task」；macOS **没有**对应路径 |

**启动链**：MCP 客户端 → `cua-driver mcp`（stdio 代理）→ 检测/拉起 → `open -n -g -a CuaDriver --args serve` → daemon 持有 TCC 身份 `com.trycua.driver` → 所有工具调用经 unix socket 走 daemon。

还有一条 **embedded 模式**：`CUA_DRIVER_EMBEDDED=1` + `CUA_DRIVER_HOST_BUNDLE_ID`，让驱动**继承宿主 app 的 TCC 授权**，完全不弹自己的权限框（`Run embedded inside a host app: inherit the host's TCC grants, never prompt or relaunch`）。

### 4.5 授权模型（`serve` 三档）

| `--permission-mode` | 语义 |
|---|---|
| `standard`（当前实际值，`built_in_default`） | 常规；敏感操作用「操作系统权限提示」或需可信宿主确认 |
| `bounded` | 必须配 `--capability-manifest <path>` + `--approve-capability-manifest`（narrow-only 能力上限） |
| `unrestricted` | 配 `--dangerously-bypass-approvals`，模式在 daemon 生命周期内**不可改** |

实测 `cua-driver status`：

```
Cua Driver daemon is running
  socket: /Users/me/Library/Caches/cua-driver/cua-driver.sock
  pid: 43291
  permission mode: standard (built_in_default)
  user policy: configured=false, active=false, valid=true
  managed policy: configured=false, active=false, valid=true
  authorization host: unavailable (unavailable)
  capability manifest: configured=false, approved_at_startup=false, valid=true
```

还有「Computer History」（加密、仅元数据的活动记录，需 `serve --experimental-history` 显式准入）：

```
cua-driver history enable|disable|pause|resume|status|flush|list|show|delete --yes
# Encrypted, metadata-only Computer History early preview
# Delete the encrypted chunks and their native credential-store key. Needs --yes.
```

### 4.6 Q4 结论表

| 结论 | 证据 | 路径 / 符号 |
|---|---|---|
| 是 `LSUIElement` 后台 app，无 Dock 图标 | `plutil -p Info.plist` → `LSUIElement => true` | `Contents/Info.plist` |
| 需要辅助功能 + 录屏（+ Tahoe Direct Capture） | `permissions status` 三项；文档「if Accessibility is false, stop」 | — |
| entitlement 仅 4 项，无特权 helper | `codesign -d --entitlements` 输出 4 键 | `com.apple.security.device.screen-capture` 等 |
| **无 LaunchAgent / LaunchDaemon / SMJobBless** | 三个目录 grep 皆空 | — |
| daemon = `cua-driver serve`，PPID=1，unix socket 0600 | `ps -o ppid,command -p 43291`；`ls -la ~/Library/Caches/cua-driver/` | `cua-driver.sock` |
| 必须经 LaunchServices 拉起，否则 TCC 归错 | 文档「goes through LaunchServices so TCC attributes the process to CuaDriver.app」 | — |
| 开发者签名 + 公证 + hardened runtime | `codesign -dv` → `Developer ID Application: Cua AI, Inc. (YCK386LBJ7)`、`flags=0x10000(runtime)`、`Notarization Ticket=stapled` | — |
| 支持 embedded 继承宿主 TCC | `CUA_DRIVER_EMBEDDED` / `CUA_DRIVER_HOST_BUNDLE_ID` | — |

---

## 5. 并发语义：它到底怎么保证「不抢焦点」（Q5）

### 5.1 官方契约：**The no-foreground contract**

`strings` 内嵌 `MACOS.md` 原文（`crates` 文档随二进制分发）：

> **Background window actions must preserve the user's frontmost app.**
> This is the whole reason cua-driver exists. Users pay for the right to keep typing in their editor while an agent drives another app in the background. Violate this rule and every other nice property the driver gives you (**no cursor warp, no Space switch, no window raise**) stops mattering: you just shipped the Accessibility Inspector with extra steps.
>
> Before running any shell command, ask: **"does this raise, activate, foreground, or make-key any app?"**

配套的**禁止清单**（文档明确列为 forbidden，因为会破坏契约）：

| 禁止 | 原因（原文摘要） |
|---|---|
| 任何形式的 `open`（`-a`/`-b`/file/url/bundle path） | 「always activates… even when the only intent was 'start the process'」 |
| `osascript -e 'tell app X to activate'` | 「activates by design」 |
| `cliclick` | 「moves the user's real cursor to the target coords before clicking: a focus-steal-equivalent」 |
| `CGEventPost` at `cghidEventTap` over another app's window | 「moves the user's real cursor… any handler in the topmost window at those coordinates fires」 |
| Chromium `Ctrl+L` / Explorer `Ctrl+L` / `F6` | 「aren't pure key events: the receiving app interprets 'user wants to type here' as activation intent and raises its window」 |
| 浏览器 `Ctrl+1..9` / `Ctrl+Tab` | 「the window re-renders the new tab's content, the user sees their tabs flipping」 |
| Windows `AttachThreadInput` + `SetForegroundWindow` | 「the classic Windows focus-bypass hack… a visible focus pop and a UIPI/UIAccess violation」 |

### 5.2 三层防御机制（代码级）

| 机制 | 实现模块（泄漏的源码路径） | 关键串 |
|---|---|---|
| **① 投递层不做抬升** | SkyLight `SLPSSetFrontProcessWithOptions`（no-raise 标志） | 「a focus-without-raise SLPS event record to the target window」 |
| **② 焦点守卫**（事后纠正） | `crates/platform-macos/src/key_focus_guard.rs`（行 132 / 187 / 505 / 630 / 633 / 657） | `reverted a background target's self-activation`、`restored the user's window above a background target`、`released a background key-focus theft`、`could not release a background key-focus theft`、`thief_pid`、`front_pid`、`target`、`elapsed_ms`、`CUA_DRIVER_DISABLE_KEY_FOCUS_GUARD`、`key-focus guard: target event tap unavailable` |
| **③ 窗口变化检测** | `WindowChangeDetector.snapshot` / `WindowChangeDetector.snapshot_allowing_activation` | 这两个方法名即语义：默认快照是「**不允许激活**」语义，`_allowing_activation` 是显式放开 |

守卫工作方式（文档原文）：

> **Apps that activate themselves**：Some apps activate themselves in answer to input, even in the background: Chrome when `cmd+L` focuses its address bar, GnuCash on a double-click in its account tree. **No client can stop that.** After a background action Cua Driver **checks WindowServer's front process** and, if the target made itself frontmost, **re-activates the user's app and hands its window key focus back within a few tens of milliseconds.**

> **Menus opened in the background keep the user's keyboard**：A popup button… takes key focus from the user's front window for as long as the menu is open (AppKit's menu tracking steals it). While a background action runs, Cua Driver watches for that and **hands key focus straight back**.

### 5.3 「窗口没变化」的校验

`get_window_state` 的 snapshot/token 体系 + `verify_state` 谓词体系构成两层校验：

| 层 | 机制 | 证据 |
|---|---|---|
| 元素句柄绑定 | `element_token` = `<snapshot_id>:<row>`（如 `s0000002a:11`），作用域是 `(pid, window_id)`；同一窗口新快照会让旧 token 全部失效 | `describe click` → `"pattern": "^s[0-9a-f]{8}:[0-9]+$"`；`invalidated_snapshot_ids` |
| 目标窗口漂移 | `window_id_not_found`、`window_owner_pid_mismatch`（并返回真实 `owner_pid`）、`px_frame_mismatch`、`capture_generation_mismatch`、`capture_frame_mismatch` | `describe get_window_state` 的 Refusals 段 |
| 语义断言 | `verify_state`：1–8 个谓词 AND 组合，`window`（`exists` / `bounds`）、`element`（`selector` / `value_equals` / `enabled` / `selected`）；三值 `satisfied` / `unsatisfied` / `unknown`，**`unknown` 永不等于成功** | `describe verify_state`；`WindowPredicate` / `ElementPredicate` / `BoundsExpectation` |
| 前台漂移提示 | 「🔀 After the previous action returned, a different app became frontmost.」 | 二进制内嵌提示串 |
| 动作效果证级 | `ActionEffect` = `confirmed` / `partial` / `unverifiable` / `suspected_noop` / `refused` | `cua_driver_contract::outputs::ActionEffect` |

**注意 `unverifiable` 是常态**：`type_text` 在 Chromium/Electron 里 AXValue 写成功 ≠ DOM 收到，「the result is `effect:"unverifiable"` and Electron web content refuses background delivery」。

### 5.4 失败即明说（拒绝而非降级）

拒绝码是显式的，且**拒绝发生在动手之前**：

| 拒绝码 | 触发条件 |
|---|---|
| `background_unavailable` | 桌面 scope 的点落在非前台 app 窗口上 —— 「refuses, before moving anything, when the point is over a window of an app that is not in front, since that would move the user's pointer」 |
| `background_unavailable` + `reason:"drag_and_drop_session"` | 后台拖拽触发了 macOS 原生 DnD 会话 —— 「macOS tracks drag-and-drop with the real pointer, so the drop did not land… the driver released at once」 |
| `background_delivery_failed` / `foreground_ineffective` / `ax_tree_pixel_mismatch` | 升级原因枚举 `escalation_reason` |
| 工具自带拒绝 | LibreOffice（忽略 AX 写 + 丢后台指针）、Tk（读硬件指针位置）、Screen Sharing（转发物理键码）、Chromium 地址栏（AX 插入不提交） |

**这条设计哲学值得抄**：能力边界写进 schema 的 `enum` 与拒绝码里，模型读到的是「此路不通 + 唯一替代路」，而不是「我试了但失败了」。

### 5.5 `run_steps` 的批处理语义

| 属性 | 语义 |
|---|---|
| 上限 | 64 步 |
| 失败处理 | 到第一个 failure 停；**已执行的步骤不回滚**；后续步骤不执行 |
| 前置校验 | 「All steps are validated before the first one runs, so a malformed step 4 changes nothing」 |
| 观测 | `observe:{}` → 末尾一次 `get_window_state`（默认 `since:"latest"` 增量 diff，`include_screenshot:false`，`max_elements:250`） |
| 焦点回退 | `foreground_fallback:true` 只对该类步骤**重试一次**（窗口会被激活） |
| 会话 | 整批共享一个 session；每步仍走独立的权限/审批检查（「a batch grants nothing extra」） |

### 5.6 Q5 结论表

| 结论 | 证据 | 位置 |
|---|---|---|
| 明确以「不动指针/不抢焦点」为**核心存在理由** | 「This is the whole reason cua-driver exists. Users pay for the right to keep typing in their editor while an agent drives another app in the background.」 | 内嵌 `MACOS.md`「The no-foreground contract」 |
| 投递层用 no-raise 私有标志阻止 z-order 抬升 | `SLPSSetFrontProcessWithOptions`；「focus-without-raise SLPS event record」 | SkyLight（dlopen） |
| 事后有焦点守卫，几十 ms 内归还 | `key_focus_guard.rs`；`reverted a background target's self-activation`、`restored the user's window above a background target` | `crates/platform-macos/src/key_focus_guard.rs` |
| 检测手段是查 WindowServer 前台进程 | 「checks WindowServer's front process and, if the target made itself frontmost, re-activates the user's app」 | 同上 |
| 承认「没人能阻止 app 自己激活」，只做事后纠正 | 「No client can stop that.」 | 同上 |
| 窗口漂移有 token + 谓词双层校验 | `element_token` 绑定 `(pid, window_id)`；`verify_state` 三值逻辑；`window_owner_pid_mismatch` | `describe click` / `describe verify_state` |
| 前台漂移有显式提示 | 「🔀 After the previous action returned, a different app became frontmost.」 | 内嵌提示串 |
| 失败显式拒绝而非静默降级 | `background_unavailable`、`drag_and_drop_session`、`escalation_reason` 枚举 | `ActionError` / `ActionEscalationReason` |
| 有 `CUA_DRIVER_DISABLE_KEY_FOCUS_GUARD` 逃生阀 | 环境变量串 | `key_focus_guard.rs` |

---

## 6. Orca（`/Applications/Orca.app`，CLI `orca`）旁证（Q6）

### 6.1 能力声明

```bash
orca computer capabilities
# orca-computer-use-macos (darwin, protocol 1)
#   Apps: list=true bundleIds=true pids=true launch=true
#   Windows: list=true targetById=true targetByIndex=true
#   Observation: screenshot=true elementFrames=true annotatedScreenshot=false
#   Actions: scroll, performAction, typeTextElement, pressKey, drag, pasteText,
#            click, hotkey, setValue, typeText
#   Input: background=true          ← 后台输入是被声明的能力
```

> `annotatedScreenshot=false` —— **Orca 明确不做「带标注的截图 / SoM 覆盖」**，与 Cua 的品牌指针路线不同：Cua 是「屏幕上叠一根会动的指针」，Orca 是「不出现在屏幕上，纯 AX + 截图」。

### 6.2 后台 vs 前景的开关

```bash
orca computer click --help
#   --restore-window     Bring the target window forward and use foreground input;
#                        takes over the user's screen, so ask the user first
```

**默认后台**，`--restore-window` 是唯一的显式前景逃逸口，且文案直接写明「takes over the user's screen」。

### 6.3 只读能力面

```bash
orca computer list-apps / list-windows / get-app-state / wait / capabilities
```

`launch-app` 的描述是 **`Start a closed app without taking the foreground`** —— 与 Cua 的 `launch_app`（hidden-launch primitive）同构。

### 6.4 声明 vs 自我克制（`orca skills get computer-use` 原文）

> description: Drives the GUI of a local app window **in the background** through `orca computer`, **without bringing it forward or taking the user's keyboard and pointer where the platform allows**…
>
> 「Prefer a programmatic path (shell, filesystem, git, HTTP, existing CLIs) whenever it can complete the task. **Use only when an app window needs GUI control those cannot reach.**」
>
> 「Do not use for Orca's embedded browser (`orca-cli`).」

注意那句 **"where the platform allows"** —— 这是比 Cua 更保守的措辞：Cua 直接说「Apple 有 `SLEventPostToPid`，我们能做」，Orca 只说「平台允许的范围内」。

`wait` 的选择器（`--text` / `--enabled` / `--window-title`）与 Cua 的 `verify_state` 谓词思路一致，但更偏文本；且 `wait` 明确「only reads the app; it never acts, raises or restores a window」。

### 6.5 两者对照

| 维度 | CuaDriver 0.36.0 | Orca（`orca-computer-use-macos`, protocol 1） |
|---|---|---|
| 后台输入 | ✅ 声明 `Input: background=true` | ✅ 声明 `Input: background=true` |
| 注入实现 | AX + SkyLight 私有按 pid + HID（仅前景） | 未在本轮静态分析（纯 CLI 面），但同样具备 `performAction` / `setValue` / `typeTextElement` 等 AX 原语 |
| 品牌指针 / 覆盖层 | ✅ **完整产品**（12 状态 + 6 风格 + 5 特效 + 独立二进制） | ❌ **没有**（`annotatedScreenshot=false`，`capabilities` 无任何 cursor 字段） |
| 截图标注 | 有（SoM 别名已被弃用，改为「元素树 + 像素双基座」） | 无 |
| 前景逃逸 | 每调 `delivery_mode`（默认 background） | 每调 `--restore-window`（默认后台） |
| 焦点守卫 | ✅ `key_focus_guard` 主动归还 | 未声明（`wait` 只读不恢复） |
| 措辞基调 | 「我们能，因为 Apple 有 `SLEventPostToPid`」 | 「平台允许的范围内」 |

---

## 7. 对我们（crossdive）的可复用结论

### 7.1 必须抄的三件事

1. **投递分层 + 默认最安全档**：`AX → SkyLight 按 pid → HID`，每层都有显式名字（`macos_ax_action` / `macos_cg_event_pid` / `macos_cg_event_hid`），并且在响应里回显用了哪一层（`ActionRoute`）。用户和模型都能看见「这次有没有动指针」。
2. **拒绝码而非降级**：`background_unavailable` 在「动手前」返回，附带唯一替代路径。比「试了、可能成功了、你自己看截图」可靠一个数量级。
3. **`element_token` 快照绑定**：`<snapshot_id>:<row>` + 新快照作废旧 token（`invalidated_snapshot_ids`）。这是并发/漂移环境下唯一靠谱的元素寻址方式。

### 7.2 必须避开的三个坑

| 坑 | Cua 的实际情况 | 我们的对策 |
|---|---|---|
| **覆盖窗污染自己的截图** | 桌面抓屏要显式排除覆盖窗（`AgentOverlayCapture.status=excluded`），失败退 `screencapture` 就会把覆盖窗拍进去 | 覆盖窗必须在**采集层**被排除，不能靠「抓完再裁」；并在响应里回显 `excluded`/`not_excluded` |
| **后台像素点击仍会让窗口 AppKit-key** | 文档承认：「The target window becomes AppKit-key for event routing」 | 别承诺「绝对不改变任何 key 状态」；承诺「不抬升 z-order、不切 Space、用户键盘不丢」 |
| **`macos_ax_value` 写成功 ≠ 目标收到** | `effect: "unverifiable"`，Chromium/Electron 里 AXValue 与 DOM 脱钩 | 效果证级必须三值（confirmed / unverifiable / refused），不能把「调用了」当「成功了」 |

### 7.3 一个反直觉的发现

**品牌指针的「准入门槛」不在渲染，而在语义**。Cua 的 `cua-cursor-theme` 编译工具在本机甚至没装好（`cursor-theme compiler is unavailable`），但覆盖层照常工作——因为**默认主题 `cua.default` 内嵌在主二进制里**，运行时零依赖。

真正花功夫的是那 12 个动作状态（`idle`/`observe`/`click`/`drag`/`scroll`/`text`/`key`/`navigate`/`app`/`transfer`/`record`/`system`）—— 这套状态机和 `CursorVisualOutput` 的 `requested_action` / `resolved_action` / `phase` / `preempted_count` 字段说明：**它把「agent 正在做什么」编码成了可见的视觉语言**，而不是画一个跟着鼠标跑的箭头。任何想做「AI 指针」的产品，真正的设计工作量在这里，不在画图。

---

## 附录 A：证据命令速查

```bash
# bundle / plist
plutil -p /Applications/CuaDriver.app/Contents/Info.plist
ls -la /Applications/CuaDriver.app/Contents/MacOS/

# 链接与符号
otool -L /Applications/CuaDriver.app/Contents/MacOS/cua-driver
nm -u  /Applications/CuaDriver.app/Contents/MacOS/cua-driver | grep -iE "CGEventPost|AXUIElement|IOHID|SCStream"
nm -u  /Applications/CuaDriver.app/Contents/MacOS/cua-driver | grep -iE "CGWarp|CGAssociate|CGEventTap"
strings -a -n 5 /Applications/CuaDriver.app/Contents/MacOS/cua-driver | grep -oE "SL(Event|PS)[A-Za-z]+"

# 签名 / 权限
codesign -dv --verbose=4 /Applications/CuaDriver.app
codesign -d --entitlements :- /Applications/CuaDriver.app

# 只读 CLI
cua-driver --help
cua-driver status
cua-driver permissions status
cua-driver describe click
cua-driver describe type_text
cua-driver describe move_cursor
cua-driver describe get_window_state
cua-driver describe get_desktop_state
cua-driver describe verify_state
cua-driver cursor --help
cua-driver cursor-theme list

# 进程 / 自启
ps -o pid,ppid,command -p 43291
ls ~/Library/LaunchAgents/ | grep -i cua
ls /Library/LaunchDaemons/ /Library/PrivilegedHelperTools/ | grep -i cua
ls -la ~/Library/Caches/cua-driver/

# Orca
orca computer capabilities
orca computer click --help
orca skills get computer-use
```

## 附录 B：泄漏的 `platform-macos` 源码模块清单

从 tracing / panic 路径字符串还原出的完整模块树（可直接对照上游 `trycua/cua` 仓库）：

```
crates/platform-macos/src/apps/nsworkspace.rs
crates/platform-macos/src/browser/browser_js.rs
crates/platform-macos/src/capture.rs
crates/platform-macos/src/cursor/overlay.rs        ← 覆盖窗渲染（行 473 / 523 / 830）
crates/platform-macos/src/input/ax_actions.rs
crates/platform-macos/src/key_focus_guard.rs       ← 焦点守卫（行 132 / 187 / 505 / 630 / 633 / 657）
crates/platform-macos/src/permissions/gate.rs
crates/platform-macos/src/pip/mod.rs               ← 画中画预览窗（行 418）
crates/platform-macos/src/tools/check_permissions.rs
crates/platform-macos/src/tools/double_click.rs
crates/platform-macos/src/tools/get_window_state.rs
crates/platform-macos/src/tools/launch_app.rs
crates/platform-macos/src/tools/right_click.rs
crates/platform-macos/src/tools/set_config.rs
crates/platform-macos/src/tools/set_value.rs       ← 行 935
crates/platform-macos/src/tools/type_text.rs       ← 行 1556 / 1678 / 1683
crates/platform-macos/src/video_sckit.rs           ← SCStream 录制（行 228 / 253 / 268）
```

契约 crate：`cua_driver_contract::{cursor, inputs, outputs, verification, visual, windows}`

---

*本文档为只读逆向分析，未执行任何会移动用户真实指针或抢占焦点的操作。*
