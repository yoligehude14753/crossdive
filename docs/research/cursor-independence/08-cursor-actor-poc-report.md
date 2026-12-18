# 08 · 独立品牌 AI 指针（cursor actor）PoC 实测报告

> 交付物：`internal/cursor-poc/`（ObjC 单文件实现 + `demo.sh` + `README.md` + `evidence/`）
> 环境：macOS 26.5.1 (25F80) · arm64 · 主屏 1470×956 pt @2x · 辅助功能已授权（`AXIsProcessTrusted()==1`）
> 受测对象：Calculator（`com.apple.calculator`），由 demo 自己启动、自己摆位、不激活自身
> 目标尺寸：32 pt 品牌指针（资产几何取自 `docs/research/cursor-independence/assets/`）

---

## 1. 结论（先说可行性）

**核心机制可行，且在本机以真实 GUI 全链路跑通。** 一个常驻 accessory 进程可以同时做到：

1. 用 `level=1000`（`kCGScreenSaverWindowLevel`）的无边框 overlay 把品牌指针画在**普通窗口之上**，跨 Space、不吃焦点、不响应鼠标；
2. 指针自己按贝塞尔滑行、自己按下压缩 0.9 + 420ms 双圈波纹、自己淡出，全程 60 fps；
3. 点击走 `AXUIElementPerformAction(kAXPressAction)`，**真实指针坐标零位移**、**前台 app 零切换**；
4. overlay 对未来自家截屏（`screencapture`）**像素级不可见**（`NSWindowSharingNone`），进程退出后 `CGWindowList` 无残留。

产品化还差三件事（都不阻塞可行性，属工程量）：
**(a) 多显示器 / 混合 scale 的坐标换算**（当前只按主屏 y 翻转）；
**(b) 全屏 Space、Stage Manager、Mission Control 的边界收敛**（level 策略 + 是否跟随）；
**(c) 与现有 `helpers/macos-helper.m` 合并**（同一 bundle 的 TCC 授权、同一主 run loop、同一 JSONL 命令通道）。

---

## 2. 验收判据实测结果

| 判据 | 实测值 | 结论 | 证据 |
| --- | --- | --- | --- |
| 真实指针位移 ≤2px | **0.00px / 0.00px**（12 334 次 10ms 采样，跨 145.6s；8 条 actor 命令前后各采样一次也全 0） | PASS | `evidence/results.json` → `pointer_sampler` / `command_pointer_deltas` |
| 前台 app 未变化 | 基线 `计算器 (pid 88043)`，全程 9 次采样 `frontmost_changes: []` | PASS | `evidence/results.json` → `frontmost_samples` |
| 品牌指针可见 | overlay 32pt 渲染，橙红 `#FF4D2E` 填充 + 1.5 白描边 + X 字标，合成图见下 | PASS | `evidence/30-composite-final.png`、`evidence/10-composite-idle.png` |
| 点击真的生效 | `7 × 7 =` 四次 `AXPress ok=1`（`AXButton` 48×48），显示区从 `0` → `7×7` / **`49`** | PASS | `evidence/40-window-result.png`、`results.json` → `display_after_clear` / `display_after` |
| 进程退出无残留 | `cursor-poc --check-window 12357` → `absent`；两张全屏截图 overlay 区域差 0 px | PASS | `results.json` → `residue` |
| overlay 不进自家截屏 | 同一 overlay 窗口区域两帧差 **0/25 600 px（max_channel_diff 0）**；若强行把 overlay 合成进去会改 1 583 px（max 255） | PASS | `results.json` → `exclusion_diff_overlay_box` / `if_captured_diff`；`evidence/30-full-overlay-shown.png`、`evidence/40-full-overlay-hidden.png` |
| 窗口固定位 | `AXPosition` 设到 `(560,200)`，`AXWindow` 回报 `{x:560,y:200,w:230,h:408, identifier:"main"}` | PASS | `results.json` → `ax_window` |

关键截图（绝对路径）：

- 品牌指针压在 `=` 键上、计算器显示 `7×7 = 49`（overlay 由 PoC 自己离屏渲染后合成到 screencapture 上）：
  `/Users/me/Projects/crossdive/internal/cursor-poc/evidence/30-composite-final.png`
- 同一时刻的**原始 screencapture**（overlay 已被 `NSWindowSharingNone` 排除，画面上没有 AI 指针）：
  `/Users/me/Projects/crossdive/internal/cursor-poc/evidence/30-full-overlay-shown.png`
- 隐藏 overlay 之后的对照帧（像素级一致）：
  `/Users/me/Projects/crossdive/internal/cursor-poc/evidence/40-full-overlay-hidden.png`
- 结果窗口裁切：`/Users/me/Projects/crossdive/internal/cursor-poc/evidence/40-window-result.png`
- 指针停在真实指针位置（未动）时的品牌指针：`evidence/10-composite-idle.png`、`evidence/10-overlay-idle.png`
- 滑行动画：`evidence/glide.gif`（11 帧去重 / 首段 520ms 滑行）；按下波纹：`evidence/press-ripple.gif`（7 帧 / 420ms）

---

## 3. 60 fps 的开销（实测）

| 指标 | 数值 | 说明 |
| --- | --- | --- |
| 帧率 | **59.4 fps** | `NSTimer 1/60` 挂 `NSRunLoopCommonModes`，只在动画期间标脏 |
| 帧间隔 | avg **16.83 ms**，worst **246 ms** | worst 出现在 demo 连续 8 次 `screencapture`/PNG 合成期间（外部进程抢占 + 主线程同步等待），空载滑行时稳定 16.7ms |
| CPU | **1.27 %**（累计 CPU 1.85s / 墙钟 145.6s，含 145 次离屏 PNG 渲染） | 单核百分比 |
| 内存 | **36.5 MB** RSS | 与窗口数无关（单窗口复用） |
| 窗口尺寸 | 80×80 pt（`2*size+16`），热点恒在正中 | 波纹半径 0.52×size + 阴影全部落在窗口内，动画期间不改窗口尺寸 |

结论：**开销可以忽略**。真正的成本不在绘制，而在「每帧改窗口位置」：`setFrameOrigin` 每帧一次在小窗口上没问题，但产品里若要 40pt + 多显示器 + 4 层效果，建议改成 `CALayer.position` / 窗口只建一次、用 `CGSSetWindowTransform` 或 layer 位移，避免每帧走 WindowServer 的 warp 路径。

---

## 4. 关键实现决定（与规格一致的部分）

- **窗口**：`NSWindow` 子类（`canBecomeKey/Main = NO`）+ borderless + `ignoresMouseEvents=YES` + `level = CGWindowLevelForKey(kCGScreenSaverWindowLevelKey)`（=1000）+ `collectionBehavior = canJoinAllSpaces | stationary | ignoresCycle | fullScreenAuxiliary` + `sharingType = NSWindowSharingNone` + `hasShadow=NO` + `opaque=NO` + `hidesOnDeactivate=NO`；进程 `NSApplicationActivationPolicyAccessory`，从不 `activate`。
- **几何**：直接用 `crossdive-cursor.svg` 的 24 单位几何（热点偏移 1.4,1.4、箭头多边形、X 字标 3.0 白晕 + 2.0 橙条、`0/0.6/0.7` 阴影），`k = size/24`；波纹/按下圈用 `ripple.svg` 的 r=0.40×size / 0.52×size、stroke 1.4/2.2/1.5 单位、420ms、间隔 90ms、opacity 0.55→0.26→0。
- **动画**：`glideTo` 时长 `clamp(120, 90+0.35*d, 700)` ms，三次贝塞尔 `(0.22,1,0.36,1)`；`press` 90ms 压到 0.9 + 波纹 + 按下外圈 0.62；`release` 120ms 回弹；`hide` 220ms 淡出后 `orderOut`。
- **点击**：`AXUIElementCopyElementAtPosition`（system-wide）+ `AXUIElementPerformAction(kAXPressAction)`；**没有** `CGWarpMouseCursorPosition`，**没有** `CGEventPost` 鼠标/键盘事件，全程不动指针。
- **目标发现**：`CGWindowListCopyWindowInfo(kCGOnScreenOnly|kCGExcludeDesktopElements)`（owner 名 + layer + bounds）→ pid → `AXUIElementCreateApplication` → 遍历 `AXChildren` **和** `AXWindows`（很多 App 只在 `AXWindows` 暴露窗口，Calculator 就是）。

---

## 5. 踩到的真实坑（都已在 PoC 里兜住，产品里同样会遇到）

1. **Calculator 的 AXButton 没有 title / description / identifier**。想按 `AXTitle=="7"` 派发是做不到的，只能用几何网格：从 AX 树取 48×48 的 `AXButton` 矩形，按 x/y 去重排序得到 4×5 键盘矩阵，行 2 列 1 = `7`、行 2 列 4 = `×`、行 5 列 4 = `=`。**产品里必须有「无标签控件靠几何/视觉定位」的兜底**，这也是 CUA 类产品的通用问题。
2. **system-wide 命中测试会命中别人的窗口**。当受测窗口被别的窗口盖住时，`AXUIElementCopyElementAtPosition` 返回的是遮挡者的 element（实测拿到 `AXCell`/`AXStaticText`，`kAXPressAction` 直接失败 `-25204`）。PoC 里加了 `AXUIElementGetPid(hit) != pid` 时回落到「目标 App 自己的 AX 树里包含该点的最小 element」。这条回落在语义上是「点到该 App 在该坐标的控件」，与「像素级点击最上层」不同，产品里要显式定义。
3. **AX 树对「不在当前 Space 的窗口」不可见**（本机 macOS 26 实测：App 在别的 Space 时 `AXWindows` 为空、`CGWindowList` 也拿不到该窗口）。多 Space/多显示器场景必须先把目标窗口拉到当前 Space，或改成对窗口 id 直接操作（`AXUIElement` 的 window 引用在切 Space 后会失效，需要重建）。
4. **`NSWindowSharingNone` 也让自家截屏拍不到**：这对「AI 指针自身不该出现在截图/录屏里」是优点，但如果产品要让用户录制演示视频，需要一个开关（截图前临时 `NSWindowSharingReadWrite`）。
5. **本机 `screencapture` 单张耗时 ~50s**（受其他屏幕录制流影响），所以 demo 只拍 3 张全屏图，动画帧全部用 PoC 自己的离屏渲染（`CGContext` + `NSBitmapImageRep`）合成；这不是 PoC 的开销（PoC CPU 1.27%）。

---

## 6. 60fps 之外：多显示器 / 全屏 / Stage Manager 的限制

| 场景 | 现状 | 结论 |
| --- | --- | --- |
| 单显示器 | 全局左上原点 ↔ 主屏 `frame.height` 翻转，`setFrameOrigin` 取整 | 稳定，无抖动（热点落在整点网格） |
| 多显示器 / 混合 scale | 只按 `NSScreen.screens[0]` 换算；副屏上热点会偏 | **必须改**：按热点所在 `NSScreen` 的 `frame`/`backingScaleFactor` 分段换算；跨屏滑行要按屏边界切段，否则中途 y 翻转会跳 |
| 全屏 App（自建 Space） | `canJoinAllSpaces + fullScreenAuxiliary + stationary`，level 1000 | 实测能盖住普通全屏窗口；但全屏 App 若用 `NSWindowLevel` 私有层（如视频播放器/游戏）可能被压，需要按 owner 检测后动态升 level |
| Stage Manager | 未实测 | 预期：overlay 属于「当前 stage」的层级，切 stage 时窗口组整体移动，overlay 因为 `stationary` 不跟随，可能出现指针悬空。需实测后再决定是否加 `NSWindowCollectionBehaviorAuxiliary`（macOS 26 新增） |
| Mission Control / 调度中心 | 未实测 | level 1000 会出现在 Mission Control 之上，观感需产品决定（或监听 `NSWorkspaceActiveSpaceDidChangeNotification` 临时隐藏） |
| 锁屏 / 息屏 | 未测 | 建议监听 `com.apple.screenIsLocked` 隐藏，避免"锁屏上飘着一个 AI 指针" |
| 录屏/共享 | `NSWindowSharingNone` 让 overlay 不进 screencapture | 需要产品策略开关 |

---

## 7. 与现有常驻 helper 的合并方案

现状：`helpers/macos-helper.m`（2 119 行）已经是「单文件 ObjC + JSONL stdin/stdout + accessory policy + 主 run loop + `CDOverlay`（状态胶囊 + flash 环）+ AX 工具 + ESC×2 急停 + 权限子命令」，并且 `AXIsProcessTrusted()` 已授权。它已经在做 `client`/`screen`/`click`/`overlay_flash` 这类事。

合并（工程量约 1 天，风险低）：

1. **新增类 `CDCursorActor`**：把本 PoC 的 `CDActor` / `CDCursorView` / `DrawBrandCursor` / `BezierEase` 原样搬进 `macos-helper.m`（无外部依赖，纯 AppKit + CG）。
2. **复用现有基础设施**：`NSApplicationActivationPolicyAccessory` 已在 `main` 里设好；主 run loop 已在跑；`EmitLine`/`Respond` 已有 stdio 锁；直接用同一套 `{"id","cmd","params"}` → `{"id","ok","result"}` 协议，**不要**再起第二个进程（否则多一份 TCC 授权、多一份 36MB 常驻）。
3. **新增命令**（在 `RunCommand` 的 if 链里）：`cursor_show {x,y,size?}`、`cursor_glide {x,y,duration?}`、`cursor_press`、`cursor_release`、`cursor_ripple`、`cursor_hide`、`cursor_state`；并把现有 `overlay_flash`（现在只画环）改为「画环 + 品牌指针 press 效果」，`click` 命令的 AX 分支在点击后触发 `cursor_press`/`cursor_release`，让"像素点击"和"品牌指针"共用一条视觉路径。
4. **急停联动**：ESC×2 的 handler 里加 `[cursorActor hide]`，与 `overlay hideAll` 一起收。
5. **驱动层**：`src/drivers/macos.ts` 加 `cursorGlide/cursorPress/...` 薄封装（照现有 `overlay_status` 的写法，5s 超时），并在 `CONTRACT-CLI.md` 里登记这组命令；`src/commands/permissions.ts` 不用动（AX 权限已覆盖）。
6. **一个 run loop 一个 timer**：helper 现在没有 60fps 常驻 timer，合并后只有「有动画时」才开 `NSTimer`，空闲时 `invalidate`，避免常驻唤醒（笔记本续航）。

如果不合并、单独起进程：可行（本 PoC 就是独立进程），代价是第二份常驻内存 + 第二套 TCC 权限对象（用户要在辅助功能里授权两个二进制）+ 两套生命周期管理。**建议合并。**

---

## 8. 复现方式

```bash
cd ~/Projects/crossdive/internal/cursor-poc
./build.sh            # clang -fobjc-arc -O2 -framework Cocoa/ApplicationServices/CoreGraphics/QuartzCore
./demo.sh             # 全流程：启动 Calculator → 摆位 → 清屏 → glide/press/AXPress 7 × 7 = → 3 张截图 → 退出校验
POC_TARGET=TextEdit ./demo.sh
```

无 AX 权限时：`./cursor-poc --axtrust` 输出 `0`，先跑
`crossdive permissions --open accessibility`（由人点系统弹窗），动画/指针/截图部分不受影响，只跳过 `AXPress`（`clicks` 会记 `ok:false`）。本次实测该二进制 `AXIsProcessTrusted()==1`，AX 部分已跑通，无待授权项。

原始产物：`evidence/results.json`（结论数据）、`evidence/replies.jsonl`（每条命令回执）、`evidence/demo.log`（时序日志）、`evidence/frames/`（逐帧 overlay 位图）。

---

## 9. 还没做的（后续验证清单）

- 多显示器 / 副屏 + 混合 scale 的坐标与滑行分段（当前单屏验证）。
- Stage Manager、Mission Control、全屏 App（Safari 全屏、Keynote 演示）、锁屏。
- 40pt 档在浅色/深色桌面上的描边对比（本次只跑了 32pt，深色桌面）。
- TextEdit「出现光标」路径：本次用 Calculator 的数字变化做点击证明（更客观）；TextEdit 的插入点需要窗口成为 key window，与「前台不切换」天然冲突，产品里要明确点：**AI 指针点击后台文本域只能用 AX 设值/选区，不会出现闪烁光标**。
- 与 CUA driver 的对照：见 `07-cua-background-click-verification.md`（cua 的 background 模式 8/8 生效、指针 0 位移；foreground 模式会把真指针 warp 到点击点）。**本 PoC 与 cua background 路线结论一致，且额外验证了「品牌指针可视化 + 不进自家截屏」。**
