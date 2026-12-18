# 07 · CuaDriver 后台点击实测：不动真指针，能不能点进 AppKit

实测日期：2026-12-18 11:11–11:22（Asia/Shanghai）
被测对象：`/Applications/CuaDriver.app` · CuaDriver **0.36.0**（`cua-driver`）
系统：macOS **26.5.1**（Build 25F80），单内建 Liquid Retina 显示器，逻辑分辨率 1470×956 @2x

---

## 0. 一句话结论

**后台点击在 macOS 26.5.1 上可行，而且不需要移动真指针。** CuaDriver 走的是 SkyLight 私有通道
（`SLEventPostToPid` + `SLPSPostEventRecordTo` 的 focus-without-raise 记录），不是 `CGEventPostToPid`。
本次 8/8 次后台像素点击都真实生效（Calculator 显示值按预期变化），而「指针零位移 / 前台应用零切换 /
窗口 z-order 零上升」在指针静止的干净窗口里是 **0.00px、0 次、0 次**。

另一份调研说「`CGEventPostToPid` 送鼠标事件进 AppKit 会 windowNumber=0，后台点击不可能」——
**前半句对，后半句错**。本次单独复现了 `CGEventPostToPid`：4/4 次完全无效；但 CuaDriver 根本没用这条 API，
所以「postToPid 打不进去」推不出「后台点击不可能」。

---

## 1. 实验设置

### 1.1 保护措施（先说，避免误解数据）

- 受测窗口是我自己 `open -na Calculator` 起的实例（pid 15634 / 27615 / 30814，窗口 10827 / 10903 / 11006），
  **全程没有 activate 过**，也没有碰用户任何窗口。
- 后台臂全程不写指针；前台对照臂会移动真指针（这是被测行为本身），记录并核对落点。
- 实验结束时：Calculator 全部退出（`pkill -f MacOS/Calculator`，清理后 `pgrep` 为空），
  cua-driver 会话 `cua-verify` 已 `end_session`（`list_sessions` 返回空），无遗留采样进程。
- 指针最终位置 (475.91, 649.50)，由用户自己移动所得，**不在任何点击点上**，因此没有发还原 warp
  （把指针强行拉回 10 分钟前的 (901.05, 885.5) 反而会破坏用户自己的操作；见 §4 残留检查）。

### 1.2 受测窗口

```
pid 15634, window_id 10827, title "计算器"
window_bounds = {x:600, y:250, w:230, h:408}（点）
get_window_state 截图 = 460×816 px, screenshot_scale = 2.0
```

窗口内像素坐标 → 屏幕点坐标：`screen = (600 + px/2, 250 + py/2)`。
本次用的两个控件（位置从 `get_window_state` 截图目视标定）：

| 控件 | 截图 px | 屏幕点 | 功能校验方式 |
|---|---|---|---|
| `7` | (66, 426) | (633, 463) | AC 归零后按下，主显示从 `0` 变 `7` |
| `9` | (267, 426) | (733.5, 463) | AC 归零后按下，主显示从 `0` 变 `9` |

> 副作用：这次实验期间用户在多 Space / 全屏 app 之间切换，Calculator 被创建在 Space 3，
> 而用户的可见 Space 是别的（全屏 DSH）——也就是说**受测窗口在点击发生时基本不在当前 Space、
> 用户屏幕上不可见**（`get_desktop_state` 抓图确认屏上只有 DSH 窗口，没有计算器）。
> 这对结论是加强而不是削弱：连「不在当前 Space 的窗口」都能点到。

### 1.3 采样器

三个自建工具（源码在 `assets/cua-verify-raw/`，`clang -fobjc-arc` 编译，无第三方依赖）：

| 工具 | 采样内容 | 频率 |
|---|---|---|
| `ptr sample <dur_ms> <out.tsv> <pid>` | `CGEventCreate(NULL)` → `CGEventGetLocation()` 的 (x,y)、前台 layer-0 窗口号/属主、目标 pid 在 z-order 中的序号 | **1ms**（`usleep(1000)`） |
| `sampler <dur_ms> <out> <pid>` | 同上 + `NSEvent.mouseLocation` 交叉校验 | 10ms（首轮用） |
| `front <dur_ms> <out>` | `NSWorkspace.frontmostApplication` 的 pid / 名称 / bundle id | 50ms |
| `pidclick <pid> <gx> <gy> [winnum]` | 对照组：`CGEventPostToPid` 发 LeftMouseDown/Up | 单次 |

采样器只读，不写指针；`ptr get/warp` 用于读位置与（仅在需要时）还原。

### 1.4 命令原文

```bash
# 后台臂（不动指针）
cua-driver call click '{"pid":15634,"window_id":10827,"x":267,"y":426,
  "capture_id":"capture_…_0000000000000009","delivery_mode":"background","session":"cua-verify"}'

# 前台臂（对照）
cua-driver call click '{"pid":15634,"window_id":10827,"x":66,"y":426,
  "capture_id":"capture_…","delivery_mode":"foreground","session":"cua-verify"}'

# CGEventPostToPid 对照臂
./pidclick 15634 733.5 463 10827     # 带 windowNumber
./pidclick 15634 733.5 463 0         # windowNumber = 0

# 无操作对照臂：同样 2.6s 采样窗口，不做任何动作
```

每轮试验结构：`AC 归零 → 读显示值 → 读 z_index/所在 Space → 起 2.6s/3.0s 采样 → 1.1s 后执行动作
→ 采样结束 → 读显示值 → 读 z_index/所在 Space`，动作前后时间戳落盘（`mark-*.txt`），
用于把指针轨迹对齐到点击窗口。

### 1.5 环境噪声与污染声明

这台机器同时有别的 subagent 在跑 GUI 实验（`testapp` 进程，同为 `IDX-INJECT-TEST` 窗口），
且用户本人在用鼠标。实测中确实看到：

- 指针在部分试次里被用户大幅移动（单次 175–185px 的连续位移）；
- 前台 layer-0 窗口在个别试次里是 `testapp`（别人家的窗口）；
- `current_space_id` 在 3 / 19 / 221 / 225 之间跳（Space 切换，不是点击造成的）；
- `cua-driver call click` 的端到端耗时被守护进程争用拖到 **0.85–2.1s**。

因此判据不靠「指针有没有动」，而靠两个用户动不了的指纹：
**(a) 指针是否进入过点击目标点 (633,463)/(733.5,463) 的 5px 内；(b) 点击窗口内是否存在
单帧 ≥15px 的跳变落在那一点上**。物理鼠标/触摸板不会把指针精确停在某个按钮的算术中心。

---

## 2. 原始数据

### 2.1 功能是否生效（决定性）

| # | 试次 | 时间 | 动作 | 归零后 | 点击后 | 判定 |
|---|---|---|---|---|---|---|
| 1 | `bg1` | 11:14 | cua 后台像素点击 `7` | `0` | `7` | ✅ 生效 |
| 2 | `bg2` | 11:15 | cua 后台像素点击 `7` | `7` | `77` | ✅ 生效（追加一位） |
| 3 | `bg3` | 11:15 | cua 后台像素点击 `7` | `77` | `777` | ✅ 生效 |
| 4 | `bgA` | 11:17 | cua 后台像素点击 `7` | `0` | `7` | ✅ 生效 |
| 5 | `bgB` | 11:18 | cua 后台像素点击 `7` | `0` | `7` | ✅ 生效 |
| 6 | `final-bg1` | 11:19 | cua 后台像素点击 `9` | `0` | `9` | ✅ 生效 |
| 7 | `final-bg2` | 11:20 | cua 后台像素点击 `9` | `0` | `9` | ✅ 生效 |
| 8 | `final-bg3` | 11:20 | cua 后台像素点击 `9` | `0` | `9` | ✅ 生效 |
| 9 | `fg1` | 11:16 | cua **前台**像素点击 `7` | `777` | `777` | ❌ 未生效 |
| 10 | `fg2` | 11:16 | cua **前台**像素点击 `7` | `777` | `777` | ❌ 未生效 |
| 11 | `cg1` | 11:20 | `CGEventPostToPid`（winnum=10827） | `0` | `0` | ❌ 未生效 |
| 12 | `cg2` | 11:20 | `CGEventPostToPid`（winnum=10827） | `0` | `0` | ❌ 未生效 |
| 13 | A/B-A | 11:19 | `CGEventPostToPid`（winnum=10827）@(733.5,463) | `0` | `0` | ❌ 未生效 |
| 14 | A/B-B | 11:19 | `CGEventPostToPid`（winnum=0）@(733.5,463) | `0` | `0` | ❌ 未生效 |
| 15 | A/B-C | 11:19 | cua 后台像素点击 `9` @同一像素点 | `0` | `9` | ✅ 生效 |
| 16 | ctrl1/ctrl2 | 11:20 | 无动作 | `0` | `0` | —（对照） |

**后台 8/8 生效，前台 0/2 生效，CGEventPostToPid 0/4 生效，无操作 0/2 变化。**

cua-driver 自己的回执（原文）：

```json
// 后台
{"delivery":{"mode":"background"},"effect":"unverifiable","route":"synthetic_events",
 "summary":"✅ Posted click to pid 15634 (background CGEvent routed to the pid; the hardware pointer was
  not moved, so apps that read the pointer position may not receive it at the target; not
  driver-verified — confirm via screenshot and retry with delivery_mode:\"foreground\" if nothing changed)."}

// 前台
{"delivery":{"mode":"foreground"},"effect":"unverifiable","route":"global_input",
 "summary":"✅ Posted click at screen-point (633,463) for pid 15634 (foreground: exact window activated,
  hardware pointer moved to the target, HID event tap; not driver-verified — confirm via screenshot)."}
```

### 2.2 指针轨迹

`ptr sample` 1ms 采样（首轮 3.0s 窗口用 1ms 版；`t-*` 为 10ms 版，`final-*` 为 1ms 版）。
「点击窗口内位移」= 采样中距点击指令开始/结束时间戳最近两点之间的欧氏距离。

| 试次 | 采样数 / 时长 | 指针 x 范围 | 指针 y 范围 | ≥15px 跳变 | 距点击点 ≤5px 的样本 | 点击窗口内位移 |
|---|---|---|---|---|---|---|
| `t-bg1` | 2143 / 2999ms | 719.0–719.0 | 597.6–597.6 | **0** | **0** | **0.00 px** |
| `t-bg2` | 2128 / 2999ms | 719.0–719.0 | 597.6–597.6 | **0** | **0** | **0.00 px** |
| `t-bg3` | 2183 / 3000ms | 682.1–719.0 | 597.6–869.5 | 7（全在点击窗口外） | **0** | 0.00 px* |
| `final-bg1` | 1921 / 2600ms | 346.9–423.3 | 473.8–609.4 | 0 | **0** | 28.76 px（用户） |
| `final-bg2` | 1762 / 2600ms | 423.3–581.4 | 609.4–767.6 | 2 | **0** | 223.62 px（用户） |
| `final-bg3` | 1926 / 2599ms | 230.6–588.2 | 434.7–806.5 | 15 | **0** | 195.82 px（用户） |
| `t-fg1` | 1976 / 2999ms | 452.1–686.8 | 463.0–908.5 | 12 | **728** | **401.6 px（驱动 warp）** |
| `t-fg2` | 2098 / 2999ms | 537.4–633.0 | 463.0–905.8 | 14 | **578** | **390.3 px（驱动 warp）** |
| `final-cg1` | 1322 / 2599ms | 160.6–389.6 | 54.3–103.4 | 8 | 0 | 17.16 px（用户） |
| `final-cg2` | 1466 / 2562ms | 100.4–832.8 | 301.9–742.2 | 18 | 0 | 0.49 px |
| `final-ctrl1` | 1632 / 2600ms | 795.0–1338.4 | 378.8–680.9 | 35 | 0 | 0.00 px |
| `final-ctrl2` | 1308 / 2600ms | 813.9–820.6 | 661.3–721.4 | 0 | 0 | 0.00 px |
| `f-ctrlA` | 58 / 3162ms | 446.5–446.5 | 782.0–782.0 | 0 | 0 | —（无动作） |

\* `t-bg3` 的 7 次跳变全部发生在点击窗口之外，点击窗口内的前后两点重合。

关键三条：

1. **`t-bg1` / `t-bg2`：指针在整整 3 秒里一个像素都没动（719.0, 597.6 恒定，0 次跳变），
   期间完成了一次生效的后台点击。** 这是最干净的证据：没有用户/环境噪声可供归因。
2. 8 次后台点击的全部采样里，指针**从未**进入点击目标点 5px 内（0 个样本），
   也没有任何一次「从别处跳到目标点」的帧。
3. 前台臂反证：两次都出现**单帧 1.27ms 内 401.6px / 390.3px 的跳变，落点精确是 (633.0, 463.0)**
   —— 正好是按钮的屏幕坐标（600+66/2, 250+426/2）。之后指针在该点停留约 0.9–1.0s，
   `click` 返回后仍在目标点（未在采样窗口内还原），直到用户自己把鼠标拿走。

### 2.3 前台应用 / 焦点

`front` 50ms 采样，统计 `frontmostApplication` 与前台 layer-0 窗口号：

| 试次 | 前台应用（全程） | 前台应用切换次数 | 前台 layer-0 窗口 |
|---|---|---|---|
| `ctrlA` | ChatGPT | 0 | 恒定 |
| `bgA` | ChatGPT | **0** | 恒定 |
| `bgB` | DeepSeek Harness | **0** | 恒定 |
| `t-bg1/2/3` | bundle-id 为空的进程（别人家 `testapp`） | **0** | `4418 / Cua Driver`（覆盖层）恒定 |
| `final-bg1/2/3` | 同上（`testapp`） | **0** | `10748/10737 testapp` 恒定，从未变成 `11122 计算器` |

后台点击期间**没有一次**前台应用切换，计算器窗口的窗口号从未出现在前台 layer-0 位置。

### 2.4 z-order / 可见性

`list_windows` 前后各读一次（`[current_space, z_index, on_current_space, is_on_screen]`）：

| 试次 | 点击前 | 点击后 | 说明 |
|---|---|---|---|
| `final-bg1` | `[19, 16, false, false]` | `[19, 16, false, false]` | z_index 不变，仍不在当前 Space |
| `final-bg2` | `[3, 18, true, true]` | `[221, 18, false, false]` | z_index 不变；Space 号变化来自环境切 Space |
| `final-bg3` | `[221, 18, false, false]` | `[3, 16, true, true]` | 同上，z_index 下降而非升到 0 |
| `t-bg1..3` | `z=16` | `z=16` | 全程未抬到最前 |
| `cg1` | `[225, 17, …]` | `[225, 16, …]` | 无变化（且点击无效） |

计算器窗口的 `z_index` 从未变成 0，也从未因为点击而变成 `is_on_screen=true`
（少数 `true` 是用户切 Space 造成的整体可见性变化，前后 z_index 一致可排除是点击抬起来的）。
`get_desktop_state` 抓图（11:16、11:18 两次）里用户屏幕上都只有 DSH 窗口，没有计算器。

### 2.5 静态证据：私有符号与 warp 路径

```
$ strings -a /Applications/CuaDriver.app/Contents/MacOS/cua-driver | grep -o …
SLEventPostToPid           ×10
SLPSPostEventRecordTo       ×6
CGWarpMouseCursorPosition   ×2   （另有错误串 "CGWarpMouseCursorPosition failed: "）
CGEventPostToPid            ×0   （只有文档串 "CGEvent.postToPid" ×4）
```

dlsym 名称表（同一段字符串里连排出现，`otool -L` 中**没有** SkyLight 链接，说明是运行时 `dlsym`）：

```
CGSGetActiveSpace  CGSHWCaptureWindowList  CGSCopySpacesForWindows  CGSManagedDisplayGetCurrentSpace
SLEventPostToPid   SLEventSetAuthenticationMessage  SLEventSetIntegerValueField  CGEventSetWindowLocation
SLPSStealKeyFocusReturningID  SLPSReleaseKeyFocusWithID  SLPSGetKeyFocusProcess  SLPSPostEventRecordTo
SLPSSetFrontProcessWithOptions  SLPSGetFrontProcess  SLSGetActiveSpace  SLSGetWindowOwner
/System/Library/PrivateFrameworks/SkyLight.framework/SkyLight
crates/platform-macos/src/tools/move_cursor.rs  … right_click.rs  … double_click.rs
```

二进制内嵌文档（原文摘录）：

> **Pixel-click dispatch (macOS)** — The pixel click is routed through SkyLight's per-pid event path
> (`SLEventPostToPid`), not the system HID stream. The dispatch recipe is the backgrounded "noraise"
> sequence: a focus-without-raise SLPS event record to the target window, followed by an off-screen
> user-activation primer and the real click. The target window becomes AppKit-key for event routing,
> but it does **not** rise to the front of the z-stack, macOS's "switch to Space with windows for app"
> follow is suppressed, and the user's front window keeps key status.

> `SLEventPostToPid` / `CGEvent.postToPid` … **are filtered by the viewport's own event-source check and
> silently dropped** (Blender / Unity / Qt / wxWidgets 这类 GL/Metal 画布)。
> **Toolkits that read the hardware pointer (Tk, some Java, game toolkits)** derive a click's location
> from the real pointer position… a background pixel click lands wherever the pointer happens to be.

`CGWarpMouseCursorPosition` 的存在与 §2.2 的 401.6px 单帧跳变对得上：它服务于 **foreground** 臂
（把真指针挪到目标点），不是 background 臂。

守护进程形态也符合前提：`cua-driver serve` 跑在 `/Applications/CuaDriver.app/Contents/MacOS/cua-driver`
（pid 43291，本次实验前就存在，未被我杀），签名 `Developer ID Application: Cua AI, Inc. (YCK386LBJ7)`，
Accessibility / Screen Recording 均 granted。二进制里明确写着：脱离 app bundle 裸跑 `serve` 会让
`SLPSPostEventRecordTo` 返回 **1002（invalid connection）**，后台焦点步骤全部失败——这条是部署前置条件。

---

## 3. 结论

### 3.1 后台点击在 macOS 26.5.1 到底可不可行

**可行。** 而且是在最苛刻的位置可行的：

- 目标窗口**不在当前 Space、用户屏幕上看不见**，仍然 8/8 点到（`SLEventPostToPid` 按窗口路由，
  不依赖可见性、不依赖指针位置）；
- 指针零位移（干净窗口 0.00px，且从未接近点击点）；
- 前台应用零切换（0 次）、窗口 z_index 零变化（未升到最前）。

与另一份调研的关系：那份结论对 **`CGEventPostToPid`** 成立——我单独复现，带 windowNumber 和不带
windowNumber 各 2 次，**4/4 全部无效**（AppKit 侧事件拿不到正确的 windowNumber，hit-test 落空）。
但那只是「一条 API 不行」，不是「后台点击不可能」。CuaDriver 用的是另一条路：
`SLPSPostEventRecordTo` 先把窗口设成 AppKit-key（不抬升、不切 Space）+ `SLEventPostToPid` 投递，
必要时再用 `SLPStealKeyFocusReturningID` / `SLPSReleaseKeyFocusWithID` 把键盘焦点还给用户。
两者结论都对，只是覆盖的不是同一件事。

### 3.2 边界条件（实测 + 二进制内嵌文档一致）

1. **必须走 app-bundle 内的守护进程**。裸 `cua-driver serve` 或嵌入式 host 没有有效 WindowServer 连接，
   `SLPSPostEventRecordTo` → 1002，后台焦点步骤全废。
2. **只对 AppKit/UIKit 事件流的 app 有效。** GL/Metal/Qt/wxWidgets 画布（Blender、Unity、部分 Electron
   游戏面）会按事件源过滤，`SLEventPostToPid` 与 `CGEvent.postToPid` 一起被静默丢弃——这类 app 今天
   **没有**后台路径。
3. **读硬件指针的 toolkit（Tk / 部分 Java / 游戏）**：点击位置取自真实指针，后台点击会落在「指针当时
   所在的地方」，不是你要的按钮。
4. **需要修饰键（cmd/shift/option/ctrl）的点击必须前台**；前台 = 移动真指针 + 抢焦点。
5. **Chromium `<video>` 的 click-to-play** 常拒像素点击，要用键盘路径。
6. **性能**：本次 `cua-driver call click` 端到端 0.85–2.1s（CLI 进程 + capture 校验 + 守护进程争用）。
   点击本身是毫秒级，但这个调用形态不适合高频交互；真接进产品要走常驻连接（MCP/`serve`）而不是每次起 CLI。
7. **前台臂的两个坑（实测）**：目标窗口不在当前 Space 时，foreground 点击**没有生效**（0/2），
   但真指针已经被 warp 到目标屏幕坐标并**停留约 1 秒**，`click` 返回后仍在目标点上——
   「先移动指针再点」的代价是实打实的，且失败时不保证立即还原。

---

## 4. 对「CrossDive 要不要走这条路」的一句话判断

**要走，但只当兜底：主路径保持 AX element action（`element_token`，零像素、零指针、可验证），
把 SkyLight 后台像素点击作为「AX 树里没有的可视化画布/自绘控件」的第二级，`delivery_mode:"foreground"`
只做用户显式同意后的第三级——因为它一定动真指针、一定抢焦点。**

理由压缩成一条：这条路能拿到「后台点击 + 指针不动 + 焦点不动」三件套，但它依赖 SkyLight 私有符号
（`SLEventPostToPid` / `SLPSPostEventRecordTo` / `SLPStealKeyFocusReturningID`），是**未文档化 ABI**，
随 macOS 版本可能变；而 AX 路径是公开 API。所以架构上要给两层，别把产品押在私有一层上。

---

## 5. 复现与残留检查

- 原始数据：`docs/research/cursor-independence/assets/cua-verify-raw/`
  （`t-*.tsv` 10ms 轨迹、`final-*.tsv` 1ms 轨迹、`f-*.tsv` 前台应用轨迹、`final.json` 结构化汇总、
  `ptr.m` / `pidclick.m` 源码）。
- 复现：`clang -fobjc-arc -O2 -framework Cocoa -framework CoreGraphics -o ptr ptr.m`，
  `cua-driver call click '{"pid":P,"window_id":W,"x":PX,"y":PY,"capture_id":"…","delivery_mode":"background"}'`，
  采样与点击按 §1.4 的时间结构对齐。
- 收尾状态：Calculator 进程 0 个；`cua-driver` 会话 0 个；无遗留采样进程；守护进程 43291（实验前既有）
  保持运行；指针 (475.91, 649.50) 为用户自身位置，未被留在任何点击点上。

### 一次未解释干净的噪声（如实记录）

第一轮 A/B 里出现过一次多余的数字 `4`，序列是：

```
reset -> 0        pidclick(winnum=10827) -> 0        （该臂无效，确认）
reset -> 4        pidclick(winnum=0)     -> 4        （该臂无效，确认）
```

`4` 出现在第二次 reset 与第二次 pidclick 之间。复位按的是当前快照第 9 行（`AXButton (全部清除)`；
有值时标签变 `清除`），按 Clear 不该产生 `4`，所以**无法归因到 `CGEventPostToPid`**，也无法确认是
复位按错（行号/标签漂移）还是环境里别的进程/另一个 agent 的点击打到了这个窗口。两点可确定：
(1) 它前后的读数差为 0，两个 pidclick 臂各自都没有改变显示值；(2) 后续重跑的干净 A/B（§2.1 第 13–15 行）
与 `cg1`/`cg2` 都没有再出现该异常。这条噪声不影响结论，但记录在此，避免被当成「postToPid 其实生效了」。
