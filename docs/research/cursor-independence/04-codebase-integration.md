# 04 · 现有指针 / overlay 实现摸底与 cursor actor 集成点

只读分析，对象为仓库当前工作树（`src/` + `helpers/`，CrossDive 0.1.1，无 git 元数据）。
所有结论都带 `file:line`。文中 `[0,1000]` 指归一化坐标空间（`src/contracts.ts:5-7`）。

---

## 0. 三句话结论

1. **AI 之所以必须抢系统鼠标**：三条平台的输入路径只提供「把真实光标挪到 (px,py)，再在光标位置按下/抬起」这一个原语 —— macOS `CGEventPost(kCGHIDEventTap)`（`helpers/macos-helper.m:390-395, 1732`）、Windows `SendInput(MOUSEEVENTF_MOVE|ABSOLUTE|VIRTUALDESK)`（`helpers/win-helper.ps1:488-500`）、Linux `xdotool mousemove --sync`（`src/drivers/linux.ts:327-328`）。点击落点由系统光标位置决定，Windows 甚至用 `GuardPoint()` 硬校验 `GetCursorPos()==(px,py)`（`helpers/win-helper.ps1:2602-2609`），所以「不抢指针的点击」在当前实现里不存在。
2. **overlay 不能当指针**：它是一个**无状态的一次性绘制窗口** —— macOS 每次 `flashAt` new 一个 `NSWindow`（`helpers/macos-helper.m:630, 636`），0.42s 内 26 帧、+0.06s 后 `orderOut` 并释放（`helpers/macos-helper.m:662-675`）；Windows 每次 `Flash()` new 一个 `FlashForm`（`helpers/win-helper.ps1:1701-1709`），400ms 后 `Close()`（`helpers/win-helper.ps1:1525-1536`）。缺的是**持久实体**（状态机 + 常驻窗口 + 自己的动画时钟 + 坐标跟随），不是缺画法。
3. **改造落点**：新增常驻 native 进程 `cursor-actor`，独占「指针呈现 + overlay + Esc 监听」，helper 退回纯注入。TS 侧通过 `CursorActor` 接口 + JSONL IPC 接入，driver.click 变成「actor.press(at) → 注入」，overlay 三件套（status/flash/hide）改为 actor 的降级实现而不是并行实现（否则双闪，`src/mcp/server.ts:140-148` 已经在处理这个坑）。

---

## 1. 现状调用链（逐条 file:line）

### 1.1 click / type / scroll 如何调 helper

| 平台 | TS 入口 | helper 命令 | native 实现 | 注入 API |
|---|---|---|---|---|
| macOS | `MacOsDriver.click` `src/drivers/macos.ts:475-522` | `request("click", {expectedWindowId, expectedWindowTitle, px, py, button, double})` `src/drivers/macos.ts:507-513` | `HandleCommand` 的 click 分支 `helpers/macos-helper.m:1704-1748` | `CGEventPost(kCGHIDEventTap, …)` `helpers/macos-helper.m:390-395, 1732-1744` |
| Windows | `WindowsDriver.click` `src/drivers/windows.ts:615-672` | `request("click", {...target, px, py, button, double, label})` `src/drivers/windows.ts:651-658` | `ClickResult` `helpers/win-helper.ps1:2624-2671` | `Input.Absolute` → `SendInput(MOUSEEVENTF_MOVE\|ABSOLUTE\|VIRTUALDESK)` `helpers/win-helper.ps1:488-500`，down/up 在 `:507-517` |
| Linux | `LinuxDriver.click` `src/drivers/linux.ts:316-336` | 无 helper，直接 spawn | — | `xdotool mousemove --sync X Y click N` 或 `ydotool mousemove --absolute` + `ydotool click` `src/drivers/linux.ts:326-329` |

补充事实：

- **driver 层不缓存像素坐标**，每次点击先把 `[0,1000]` 翻成像素：`toPoints()` `src/drivers/macos.ts:315-317`、`toPixels()` `src/drivers/windows.ts:1197-1203`。
- **window guard 是 click 的一部分**：TS 侧 `inputTarget()` 强制要求先读屏，否则抛 `Read the foreground window before issuing input.`（`src/drivers/macos.ts:412-415`，`getScreenState` 会清空 `expected`，`:418-420`）。native 侧 `MatchesTarget()` 每次点击前用 AX 复核 pid + window identity（`helpers/macos-helper.m:312-329`），点击循环里再复核一次（`:1735`）。Windows 对应 `InputWindow()` + 发送前后 `GetForegroundWindow()` 比对（`helpers/win-helper.ps1:2646-2649`）。
- **type 是逐块注入**：macOS 每 20 UTF-16 单元一个 CGEvent（`helpers/macos-helper.m:419-435`），块间 `MatchesTarget` 复核（`:427`）；Windows 用 `SendInput KEYEVENTF_UNICODE` 并回读 UIA 值校验（`helpers/win-helper.ps1:2801-2815`）。
- **scroll 也会移动光标**：macOS 若带 `px/py` 先 `PostMouse(kCGEventMouseMoved)`（`helpers/macos-helper.m:1753`），然后 `CGEventCreateScrollWheelEvent`（`:1759-1761`）；Windows 同样先 `Absolute()` 再 `MOUSEEVENTF_WHEEL`（`helpers/win-helper.ps1:538-560`）。

### 1.2 坐标归一化与翻转约定

- 归一化定义：`clampNorm / normToPixel / pixelToNorm`（`src/contracts.ts:175-188`），`normToPixel` 用 `round(norm/1000*size)` 且夹到 `size-1`（`src/contracts.ts:180-183`）。
- **macOS 的归一化基准是主屏逻辑点**：`refreshScreenPoints()` 取 `ping` 返回的 `screenWidth/screenHeight`，缺省回落 `1470x956`（`src/drivers/macos.ts:305-313`）；helper 的 `ping` 只报 `[NSScreen screens].firstObject` 的 frame（`helpers/macos-helper.m:1618-1625`）。→ **辅助显示器根本无法被寻址**，且主屏分辨率变了要重启 driver 才刷新（`screenPoints` 只在 `refreshScreenPoints` 里惰性填一次）。
- **Windows 的归一化基准是虚拟桌面并集**：`screenRect{left,top,width,height}`（`src/drivers/windows.ts:389, 1192`）来自 helper 的 `Geo.Virtual()`，`toPixels` 加了原点偏移（`:1199-1202`）。→ 与 macOS 语义不同：`(500,500)` 在 Mac 是主屏中心，在 Win 是**多屏包围盒**中心。
- **Y 轴翻转只在 macOS 存在**：CGEvent/AX 用左上原点，AppKit 用左下原点，`CGFloat appkitY = NSMaxY(sf) - point.y`（`helpers/macos-helper.m:626-628`，同一换算也用于 status pill `:596`）。翻转基准是**主屏**的 `NSMaxY`，副屏在主屏上方/下方时定位错误（见 §4）。
- **DPI**：macOS 全程逻辑点，Retina 由 WindowServer 处理，注入与绘制同空间无需换算；Windows 由 helper 启动时设 Per-Monitor-V2（`helpers/win-helper.ps1:744-755`，`Dpi.Acquire()` 在 `:1987`），因此 `toPixels` 得到的都是**物理像素**，绘制层也是物理像素。

### 1.3 overlay flash 何时触发 + 0.42s hold

**触发顺序（关键）**：ripple 在注入**之前**画。

- macOS：`flashOverlayClick(normX, normY, label)` → `showOverlayStatus({text: "Clicking …"})` → `request("click")`（`src/drivers/macos.ts:503-507`）。
- Windows：`overlay_flash` → `overlay_status` → `click`（`src/drivers/windows.ts:643-651`），测试把顺序写死了：`assert.deepEqual(order, ["overlay_flash","overlay_status","click"])`（`tests/windows-protocol.test.ts:669`）。
- MCP 侧去重：只有当 driver **没有**自己 flash 时才补一次（`src/mcp/server.ts:140-148`，开关 `CROSSDIVE_MCP_FLASH` `:105-110`）。

**0.42s 的两处含义**：

- native 动画时长 `NSTimeInterval duration = 0.42; steps = 26;`，每帧 `dispatch_after`，`duration + 0.06` 后 `orderOut` 并移出 `flashWindows`（`helpers/macos-helper.m:662-675`）；label 小胶囊额外 0.75s 后消失（`:656-659`）。≈62fps，但是**一次性 26 个定时块**，不是时钟。
- CLI 进程活不到动画结束，于是**用 sleep 续命**：点击后 `holdOverlay(flagStr(p,"hold"), 0.55)`（`src/cli.ts:666-670`），`holdOverlay` 就是 `setTimeout`（`src/cli.ts:739-745`）；`overlay status` 默认 2.5s、`overlay flash` 默认 0.8s（`src/cli.ts:778, 790`）。
- Windows 对应常量 `DurationMs = 400`、`LingerMs`（`helpers/win-helper.ps1:1476, 1703`），16ms `Timer` 驱动重绘（`:1501-1503`），`WaitFlashes()` 轮询存活（`:1723-1744`）。

### 1.4 macOS overlay 窗口本身

`CDOverlay` / `CDOverlayView` / `CDFlashView`（`helpers/macos-helper.m:494-687`）：

- 纯 `NSView` 子类，`drawRect` 画圆角矩形 / 圆环（`:499-508, 515-529`），`CDFlashView` 用 `progress` 算半径与 alpha（`:518-527`）。
- 窗口属性：`styleMask Borderless`、`opaque=NO`、`clearColor`、`hasShadow=NO`、**`ignoresMouseEvents=YES`**、`level = NSScreenSaverWindowLevel`、`collectionBehavior = CanJoinAllSpaces | Stationary | FullScreenAuxiliary | IgnoresCycle`、`releasedWhenClosed=NO`（`:553-569`）。→ 点击穿透是**窗口级**的，不是 hit-test 级；窗口永远不吃事件，所以它天然无法承载「可交互指针」，只能做视觉层。
- 生命周期：status pill 复用单窗口（`:597-619`）；每个 ripple **新建 2 个窗口**（环 + label），存入 `flashWindows` 数组后按时移除（`:630-659`）。`hideAll` 遍历 `orderOut` 并清空（`:679-685`）。
- **不是每次调用新进程**：helper 自身是长驻的（`stdin` `getline` 循环 `helpers/macos-helper.m:2035-2114`，`ping` 在 `ensureStarted` 里等一次 `:233`），`overlay_flash` 只是一条 JSONL 请求（`:1837-1842`）。**短命的是 CLI 进程**（`holdOverlay` 续命）+ **ripple 窗口**（0.42s）。这个区分对改造很重要：常驻能力已经存在，缺的是「持久可视对象」和「跨进程存活」。
- 所有命令都被 `dispatch_sync(main)` 拉到主线程执行（`:2081-2087`），动画帧也是主队列块 —— 所以 overlay 绘制和命令处理共用主线程，长动画不会阻塞（`dispatch_after` 立即返回），但**高频动画会挤占注入命令的调度**。

### 1.5 Esc×2 急停

- macOS：`InstallEscMonitor()` 注册 `NSEvent addGlobalMonitorForEventsMatchingMask(NSEventMaskKeyDown)`（`helpers/macos-helper.m:1863-1882`），`keyCode != 53` 直接返回，**用 `kCGEventSourceUserData == kSelfMarker` 过滤自己合成的事件**（`:1869`，marker 定义 `:35`）。两次间隔 ≤0.5s 命中 → `gOverlay hideAll` + `EmitEvent("emergency_stop","esc_double_tap")`（`:1871-1877`）。
- TS 侧：`handleEvent` 收到后 `this.opts.stop?.trigger(reason)`（`src/drivers/macos.ts:270-276`），落到 `EmergencyStop` 总线（`src/runtime/stop.ts:12-45`）。
- Windows：低层键盘钩子 `EscWatch`（`helpers/win-helper.ps1:1850-1945`），同样区分注入事件（`escSeenInjected`），事件行 `{"event":"emergency_stop"}`（`:1945`），诊断字段在 `:2240-2245`。
- 权限差异：macOS 这个全局键盘监听需要 **输入监控**（TCC `Input Monitoring`），`--check-permission input-monitoring` 用 `CGPreflightListenEventAccess()`（`helpers/macos-helper.m:2002-2003`），与注入用的 Accessibility 是**两个不同授权**。

### 1.6 进程与服务模型

- macOS：`spawn(helper, [])` 一次（`src/drivers/macos.ts:216`），stdio JSONL，`pending` map + 每请求 timeout（`:287-299`），`exit` 时批量 reject（`:224-232`）；二进制按源码+plist 哈希缓存到 `~/.cache/crossdive/macos-helper-<hash16>`（`:122-139`），**哈希参与文件名**（这点直接决定 §4 的权限提示风险）。`dispose()` 先发 `shutdown`，1.5s 后 SIGKILL（`:662-681`）。
- Windows：`powershell -NoProfile -ExecutionPolicy Bypass -File win-helper.ps1`（`src/drivers/windows.ts:973-980`），同样 stdio JSONL；overlay 跑在自建 STA 线程 + `Application.Run()`（`helpers/win-helper.ps1:1600-1640`），主循环 `Io.ReadLine()`（`:2010`）。
- Linux：无 helper、无 overlay，`LinuxDriver` 根本没实现 `showOverlayStatus/flashOverlayClick/hideOverlay`（`src/drivers/linux.ts` 全文无 overlay 符号）。
- 仓库内**没有** Unix socket / Named Pipe 先例；唯一的本地服务是 adb 转发用的 `net.createServer` 监听 127.0.0.1（`src/runtime/adb-connector.ts:168-176`），Android helper 用固定端口 27190（`src/contracts.ts:282-283`）。

---

## 2. 为什么 overlay 现在不能当指针用

先把「可用的指针」拆成 6 个必要条件，逐条对现状：

| 条件 | 现状 | 证据 |
|---|---|---|
| 1. 持久存在（跨命令、跨 CLI 进程） | ripple 是 0.42s 后自毁的窗口；CLI 进程退出即全灭 | `helpers/macos-helper.m:662-675`；`src/cli.ts:666-670` |
| 2. 有状态机（idle/move/press/drag/ripple） | 无状态。`flashAt(point,label)` 只有一个入参点，没有「当前在哪」 | `helpers/macos-helper.m:622-677`；`helpers/win-helper.ps1:1692-1721` |
| 3. 坐标跟随（自己知道自己指向哪，能跟随/插值） | 无。坐标只作为绘制入参，落点信息不回流 TS（`flashOverlayClick` 返回 `void`） | `src/contracts.ts:157`；`src/drivers/macos.ts:633-638` |
| 4. 独立动画时钟 | 26 个 `dispatch_after` 一次性块（mac）/ 16ms WinForms Timer（win），没有可暂停/可取消/可变速的时间轴 | `helpers/macos-helper.m:663-670`；`helpers/win-helper.ps1:1501-1536` |
| 5. 与注入解耦（视觉先行、注入可延后） | 反向解耦：ripple 在注入**之前**同步画，注入才是主体；而且注入会顺带移动真光标，视觉与指针立刻分叉 | `src/drivers/macos.ts:504-507`；`helpers/macos-helper.m:1732` |
| 6. 可被寻址/可被订阅 | 没有事件回流，只有 `ok:true` 回执 | `helpers/macos-helper.m:1837-1842` |

另外两个结构性障碍：

- **窗口 `ignoresMouseEvents=YES` / `WS_EX_TRANSPARENT`**（`helpers/macos-helper.m:561`，`helpers/win-helper.ps1:1361, 1513`）是刻意的穿透设计，正确但不能承载「点击自己」。cursor actor 若要做 user plane 的悬停/拖拽，必须**另开一个非穿透 surface**，或干脆只做纯视觉（推荐后者，见 §3.4）。
- **overlay 现实里是"事件驱动的一次性演员"**：`status` 只有一行文本（`OverlayStatus` 结构 `src/contracts.ts:126-130`），`flash` 只有一个点 + label，两者都没有「谁在指哪」的语义。agent 的意图（"我要点这个按钮"）和画面（"红圈在这儿闪一下"）之间没有中间层，因此模型无法通过 overlay 表达"移动过程"，用户也无法区分"AI 正在移动"和"AI 已经点完"。

---

## 3. 改造方案：常驻 cursor actor

### 3.1 双平面模型（user plane / agent plane）

```
user plane   : 真实系统光标。由 OS 绘制，actor 只在「ghost click 窗口期」临时接管呈现。
agent plane  : actor 绘制的虚拟指针。位移/悬停/按压/波纹全部在 actor 内部完成，不碰真光标。
injection    : helper 的 SendInput/CGEventPost。只在「落点确认」时使用，默认用 ghost click
               （移动→按下→抬起→复位，整体 <40ms），用户看到的是 agent plane，看不到跳变。
```

三种可选接法，推荐 **B'**：

| 方案 | driver.click 行为 | 优点 | 代价 |
|---|---|---|---|
| A·呈现叠加 | 保留现状（真光标跳到目标 + overlay ripple），actor 额外画一个指针 | 改动最小 | 两个指针同屏，比现在更乱 |
| B·actor 先行 | `actor.glideTo → actor.press → 注入` | 有过程动画 | 用户仍会看到真光标瞬移 |
| **B'·ghost click（推荐）** | `actor.glideTo → actor.press`（视觉闭包），注入前把真光标移到 (px,py)、`down/up`、**立即复位**到注入前位置；Windows 的 `GuardPoint()` 校验窗口内保持真光标在 (px,py)，语义不变 | 用户指针"几乎没动"；保持现有 guard/校验/回读逻辑 | 需要在 helper 增加 `cursorBefore/after` 保存复位；`<40ms` 内若用户自己动鼠标会打架（需 compare-and-swap 式复位判断） |
| C·直接投递 | macOS `CGEventPostToPid(pid, ev)`，Windows `PostMessage(WM_LBUTTONDOWN/UP)` 到 hwnd | 真光标完全不动 | 大量 app 忽略合成投递；hover/hit-test 不成立；Windows 上 UIA 焦点校验（`focusId`）会失配 |

B' 的判定规则（写进 driver）：

```ts
// src/drivers/macos.ts (click)
const target = this.inputTarget();            // 已含 pid:windowId
if (this.actor?.enabled) {
  await this.actor.glideTo({x: gx, y: gy}, {durationMs: 260});
  await this.actor.press({x: gx, y: gy}, {label});   // 视觉闭环，等待动画结束
}
const raw = await this.request("click", {...target, px, py, ghost: this.actor?.enabled === true});
```

`press()` 必须在注入**之前** resolve（否则视觉落后于事实），`release()` 由 actor 在 `raw.ok` 后自动播放（`driver.click` 里 `finally` 调用 `actor.release()`）。

### 3.2 TypeScript 侧接口

```ts
// ---- 建议加入 src/contracts.ts（纯增量，不改现有定义） ----

export type CursorSpace = "display" | "virtual";   // 归一化基准，必须显式
export interface DisplayRef {
  id: string;          // mac: CGDirectDisplayID 十进制; win: "\\.\DISPLAY1"; linux: "x11:0"
  primary: boolean;
  originPx: { x: number; y: number };  // 虚拟桌面绝对像素原点（可负）
  widthPx: number;
  heightPx: number;
  scale: number;       // dpi/96（win）/ backingScaleFactor（mac）
}
export interface CursorPoint {
  x: number;           // [0,1000]
  y: number;           // [0,1000]
  displayId?: string;  // 缺省 = primary
  space?: CursorSpace; // 缺省 = "display"（与旧 driver 语义保持"主屏"一致）
}
export type CursorPhase = "hidden" | "idle" | "glide" | "hover" | "press" | "drag" | "ripple";
export interface CursorActorState {
  visible: boolean;
  phase: CursorPhase;
  pos: Required<Pick<CursorPoint, "x" | "y">> & { displayId: string; px: number; py: number };
  label: string | null;
  animId: number | null;      // 当前动画序号，0/缺省 = 无动画
  fps: number;
  degradedReason?: string;    // actor 掉线/权限缺失时用于 CLI 提示
}
export type CursorActorEvent =
  | { type: "state"; state: CursorActorState }
  | { type: "anim_done"; animId: number; phase: CursorPhase }
  | { type: "emergency_stop"; reason: "esc_double_tap" }
  | { type: "degraded"; reason: string; code: "spawn_failed" | "permission" | "crashed" | "timeout" }
  | { type: "hello"; pid: number; version: string; displays: DisplayRef[]; permissions: { accessibility: boolean; inputMonitoring: boolean } };

export interface CursorActor {
  /** 建链/显示；幂等。displayId 缺省 = 当前主屏。 */
  show(displayId?: string): Promise<void>;
  /** 瞬时定位（无动画）。用于把指针"放"到读屏结果上。 */
  moveTo(p: CursorPoint): Promise<void>;
  /** 插值移动；resolve 于动画结束（含 anim_done 关联）。 */
  glideTo(p: CursorPoint, opts?: { durationMs?: number; ease?: "linear" | "easeOutCubic" | "spring" }): Promise<void>;
  /** 按下视觉（缩放 + 高亮），不等真注入。 */
  press(p?: CursorPoint, opts?: { button?: "left" | "right" | "middle"; label?: string }): Promise<void>;
  release(opts?: { button?: "left" | "right" | "middle" }): Promise<void>;
  /** 一次性波纹（替代现 overlay_flash），可与 press 并行。 */
  ripple(p?: CursorPoint, opts?: { label?: string; color?: string; durationMs?: number }): Promise<void>;
  /** 回到 parked 位置（右下角）并可选自动隐藏。 */
  idle(opts?: { label?: string; hideAfterMs?: number }): Promise<void>;
  hide(): Promise<void>;
  setLabel(label: string | null): Promise<void>;
  /** 订阅 native 推送（state 节流 ≤30Hz；anim_done/emergency_stop 不丢）。 */
  subscribe(fn: (e: CursorActorEvent) => void): () => void;
  /** 同步快照，IPC 未就绪时返回最后已知值。 */
  readonly state: CursorActorState;
  /** 录屏/截图前冻结（见 §4.6）。 */
  pauseForCapture(): Promise<void>;
  dispose(): Promise<void>;
}
```

约定：

- **归一化**：`space:"display"`（默认）表示相对该 `displayId` 的 bounds；`space:"virtual"` 表示相对多屏并集（Windows 旧语义）。**旧 driver 的 `toPixels` 保持不动**（mac = 主屏，win = virtual），actor 通过 `space` 显式区分，避免破坏现有 341 项回归。
- **DPI**：输入永远是 `[0,1000]` + `scale`，像素换算只在 actor 内部做一次（`px = originPx.x + round(x/1000*widthPx)`），TS 侧不重复换算；`state.pos.px/py` 只作诊断回传。
- **多显示器**：`show(displayId)` 与 `CursorPoint.displayId` 决定搬运哪个 surface；跨屏 glide 时 actor 自己决定是「跨越」还是「淡出→淡入」（`ease` 之外再加 `crossDisplay: "fade" | "travel"`，默认 fade）。
- **动画**：`glideTo` 的 `durationMs` 上限 2000，下限 80；同一 actor 上只有**一条**在飞的位移动画，新请求取消旧的并 resolve 旧的 `anim_done{cancelled:true}`（避免 driver await 悬挂）。

### 3.3 TS ↔ native IPC 草案

两个候选，建议**双模**：常驻 daemon 用 **Unix domain socket / Named Pipe**；没有 daemon 时退回 **stdio JSONL 子进程**（与现有 helper 完全同构，`src/drivers/macos.ts:287-299` 可直接复用）。

**端点**

| 平台 | 地址 |
|---|---|
| macOS | `~/Library/Application Support/CrossDive/cursor.sock`（目录 0700，套接字 0600） |
| Windows | `\\.\pipe\crossdive-cursor-<sid>`（当前用户 SID，避免跨会话） |
| Linux | `$XDG_RUNTIME_DIR/crossdive-cursor.sock`（回落 `/tmp/crossdive-cursor-<uid>.sock`） |

**帧**：一行一个 JSON，UTF-8，`\n` 结尾，`v:1` 版本协商（与 `DesktopHelperRequest` 同风格，`src/contracts.ts:245-257`）。

```jsonc
// 请求（client → daemon）
{"v":1,"id":"42","op":"glideTo","args":{"x":500,"y":500,"displayId":"1","space":"display","durationMs":260,"ease":"easeOutCubic"},"deadlineMs":1500}
// 成功
{"v":1,"id":"42","ok":true,"result":{"animId":7,"phase":"glide"}}
// 失败（结构化码，对齐现有 WindowsHelperError 的 code 风格）
{"v":1,"id":"42","ok":false,"code":"no_display","error":"display 2 not attached"}
// 推送（无 id）
{"v":1,"event":"state","state":{"visible":true,"phase":"glide","pos":{"x":412,"y":503,"displayId":"1","px":824,"py":1006},"label":"Clicking \"Save\"","animId":7,"fps":60}}
{"v":1,"event":"anim_done","animId":7,"phase":"idle"}
{"v":1,"event":"emergency_stop","reason":"esc_double_tap"}
{"v":1,"event":"degraded","code":"permission","reason":"input monitoring not granted (Esc monitor off)"}
```

**op 表**：`hello`（握手，回 displays/permissions/pid/version）、`show`、`moveTo`、`glideTo`、`press`、`release`、`ripple`、`idle`、`hide`、`setLabel`、`pauseForCapture`、`probe`（真光标位置 + 顶层窗口 + 光标下 hwnd/pid）、`panic`（立刻隐藏并冻结）、`shutdown`。

**背压**

- 位移类 op 是 **latest-wins 状态覆盖**：`moveTo/glideTo/press` 只保留最新一条，daemon 直接 ack（`ok:true, superseded:true`），不做队列堆积。
- `ripple` 允许并发但上限 8 个，超限丢最旧（与现在 `flashWindows` 无上限不同，`helpers/macos-helper.m:636` 会无限增长到动画结束）。
- 出站 `state` 事件**节流 30Hz**（不是每帧 60 次 JSONL）；`anim_done`/`emergency_stop`/`degraded` 绝不节流、绝不丢。
- 写端水位：单条连接未 flush 字节 >256KB 时丢弃 `state`，保留控制帧；>1MB 直接判连接坏，主动断开（防止 TS 侧卡住拖死 daemon）。

**超时**

- 请求 ack 默认 500ms（`press/glideTo` 的 ack 只表示"已受理"，不是"动画结束"）；`probe` 2s；`hello` 3s。
- 动画完成靠 `anim_done` 事件 + `animId` 关联，`glideTo` 的 Promise 在 `anim_done` 或 `deadlineMs` 到期时 resolve（超时 resolve 而不是 reject，driver 不应因动画慢而失败点击）。
- 客户端 3 次连续 ack 超时 → 判定 daemon 僵死 → `degraded{code:"timeout"}` → 走重启。

**崩溃重启**

- `CursorActorClient` 内置 supervisor：`spawn → hello → 就绪`；`exit`/socket reset 时 `degraded{crashed}`，退避 `100,200,400,800,1600,3200ms`，60s 内 5 次上限后进入 hex 模式（`actor.enabled=false`，driver 回落到 overlay-only 旧路径）。
- **不丢用户意图**：重启后不自动重放上一次 `press`；只把 `state` 复位为 `hidden` 并推 `degraded`。这与仓库现有原则一致（"操作未确认时停止，不自动重放"，`docs/ARCHITECTURE_FEATURE_LEDGER.md:10`）。
- 单实例：socket 文件存在但 connect 失败 → 判定 stale，`unlink` 后重启（Windows Named Pipe 天然单实例，靠 `ERROR_PIPE_BUSY` 区分）。

**Esc 急停联动**

- **唯一所有者原则**：daemon 之前，Esc 监听在 helper（`helpers/macos-helper.m:1863-1882`）/ win helper（`helpers/win-helper.ps1:1850-1945`）。改造后由 actor 独占，否则同一次双击会推两条 `emergency_stop` 并且两边都 `hideAll`。
- 迁移期双写：helper 仍保留监听但只做 `EmitEvent`，TS 侧 `handleEvent` 把 reason 转给 `globalStop.trigger("esc_double_tap")`（现状即如此，`src/drivers/macos.ts:270-276`）；actor 的 `emergency_stop` 走**同一个总线**（`src/runtime/stop.ts:12-45`），并额外 `panic`（隐藏指针、取消所有动画、清空 ripple）。
- 过滤自合成事件必须沿用 `kSelfMarker` 约定（`helpers/macos-helper.m:35, 386, 1869`）：actor 自己注入的任何按键都不得触发急停，否则 ghost click 的合成输入可能造成"自己按停自己"。
- `Esc` 监听的 TCC 是 **Input Monitoring**，与注入的 **Accessibility** 是两次授权（见 §4）。

### 3.4 与现有 driver 的关系

| 现有成员 | 改造后归属 |
|---|---|
| `showOverlayStatus` `src/contracts.ts:156` | actor 的 `setLabel` + status pill；driver 方法保留为 thin wrapper，`CURSOR_ACTOR=off` 时走旧 helper 命令 |
| `flashOverlayClick` `src/contracts.ts:157` | actor 的 `ripple`；driver 内部不再先 flash 再 click，而是 `press→inject→release` |
| `hideOverlay` `src/contracts.ts:158` | `actor.hide()` + `helper overlay_hide`（两者都发，保证旧客户端干净） |
| `MacOsDriver.click` `src/drivers/macos.ts:475-522` | 前置 `glideTo/press`；`flashOverlayClick` 调用（`:504`）改为 `actor.ripple`（若 actor 关闭则保持原样） |
| `WindowsDriver.click` `src/drivers/windows.ts:615-672` | 同上；`autoFlash/updateStatusOnClick`（`:316-333`）改为 actor 的 `animateOnClick` 开关 |
| MCP `flash()` 去重 `src/mcp/server.ts:140-148` | 判定条件从 `driver.flashOverlayClick` 改为 `actor?.ownsVisuals`，避免三方双闪 |
| `holdOverlay` `src/cli.ts:739-745` | actor 常驻后**不再需要 sleep 续命**；`--hold` 仅对 actor=off 生效（否则 CLI 白等 0.55s） |

---

## 4. 风险清单

1. **跨平台一致性**：归一化基准三套（mac 主屏逻辑点 `src/drivers/macos.ts:305-313` / win 虚拟桌面物理像素 `src/drivers/windows.ts:1197-1203` / linux X11 root 像素 `src/drivers/linux.ts:327-328`）。同一个 `(500,500)` 语义不同。actor 引入 `space` 字段后必须**先测旧语义不变**（回归里 `tests/windows-protocol.test.ts:758` 断言 `overlay-click-through` 能力位、`tests/cli-commands.test.ts:450-454` 断言无驱动时的中文提示，别顺手改文字）。
2. **权限**：
   - macOS 注入 = Accessibility（`AXIsProcessTrusted()` `helpers/macos-helper.m:1700, 312`）；Esc 监听 = **Input Monitoring**（`CGPreflightListenEventAccess()` `:2003`）；截屏 = Screen Recording（`:1693`）。actor 只画窗口严格来说**一个都不需要**，但一旦它接管 Esc 与 ghost click，立刻变成 2-3 个权限面。
   - Windows：UIPI —— 非提权进程无法向提权窗口注入，`SendInput` 会静默失败（现在靠 `verification:"unavailable"` 暴露，`helpers/win-helper.ps1:2649-2666`）。actor 自己不需要提权，但**它画的窗口会被提权前台窗口遮住**（topmost 在 UIPI 边界内有效，跨完整性级别会被 UAC secure desktop 完全挡住）。
   - Linux：X11 需要 `xdotool`；Wayland 下 `ydotool` 需要 `uinput` 权限（root/udev 规则），actor 的 overlay 在 Wayland 要 `wlr-layer-shell`，纯 GNOME Wayland 无该协议 → 只能普通 `xdg_toplevel`，会带阴影/被抢焦点。
3. **常驻进程带来的权限提示**：TCC 按**二进制身份**（路径 + 签名）记授权。现在 helper 的缓存文件名含源码哈希（`src/drivers/macos.ts:122-139`），每次改 `.m` 都是新二进制 → 新授权提示。actor 必须反其道：
   - 固定路径（`~/Library/Application Support/CrossDive/bin/cursor-actor`），**路径不变**；
   - 固定 ad-hoc 签名 `codesign --force --sign - --identifier com.crossdive.cursor-actor`，避免每次重建都让 TCC 视为新主体；
   - 版本号走 sidecar（`cursor-actor.version`），重建**原地覆盖**，先 `launchctl`/`kill` 旧实例；
   - 后果不可完全消除：**升级一次 = 一次提示**；`NSAppleEventsUsageDescription`/`NSInputMonitoringUsageDescription` 之类描述串要嵌进 Mach-O（现成做法：`-sectcreate __TEXT __info_plist`，`src/drivers/macos.ts:145-149`）。缺描述串不是"不提示"，是 `SIGABRT`（该文件 `:126-139` 的注释已踩过这个坑）。
4. **多显示器 / 缩放**：
   - `flashAt` 的 Y 翻转基准是主屏 `NSMaxY(sf)`（`helpers/macos-helper.m:626-628`），副屏在主屏上方时 `point.y<0` → `appkitY>NSMaxY(主屏)`，circle 画到主屏之外；副屏在左侧（负 x）时 `point.x - size/2` 恰好还成立，纯属巧合。
   - status pill 固定主屏顶部居中（`:584-596`），多屏下永远出现在主屏。
   - macOS `ping` **不返回显示器列表**（`:1622-1625` 只有主屏 w/h），Windows 返回 `monitors[]`（`helpers/win-helper.ps1:2202-2214`）+ `cursor`（`:2218-2226`）。actor 的 `hello` 必须补 `displays[]`，且 mac 用 `CGGetActiveDisplayList` + `CGDisplayBounds`（左上原点）而不是 `NSScreen` frame（左下原点）——两者混用就是上面那个 bug 的根因。
   - 混合 DPI：Windows helper 是 PMv2（`helpers/win-helper.ps1:744-755`），跨 100%/200% 屏时同一 `NSTextField` 尺寸换屏要按 `scale` 重算；macOS 只需跟 `backingScaleFactor` 无关的逻辑点，但 actor 想在 Retina 上清晰就得按 `contentsScale` 画。
5. **全屏 app**：
   - macOS 靠 `NSScreenSaverWindowLevel` + `CanJoinAllSpaces|FullScreenAuxiliary`（`helpers/macos-helper.m:562-566`）能盖住菜单栏与普通全屏窗口；但**独占全屏（Metal/OpenGL 接管显示）不经过 WindowServer 合成** → 指针完全不可见。部分游戏还会拒绝任何 CGEvent 合成输入。
   - Windows topmost + layered 能盖"无边框全屏"，**独占 DX 全屏下 DWM 关闭、layered 窗口不合成**（指针消失），且 raw input 相对坐标模式让 ghost click 无效。
   - 结论：actor 需要 `capabilities: cursor-over-fullscreen: false` 之类的**诚实降级位**，并在 `probe` 里识别前台窗口是否 exclusive fullscreen。
6. **录屏污染**：现在 ripple 会被 `screencapture` 拍进去（`helpers/macos-helper.m:691-719` 调 `/usr/sbin/screencapture -x`），既污染 agent 自己的截图（`getScreenState(includeImage)` `src/drivers/macos.ts:423-427`），也污染官网演示素材（`docs/ARCHITECTURE_FEATURE_LEDGER.md:15` 明确提到"系统指针和 0.42 秒红色点击波纹"入镜）。actor 必须：
   - macOS：`NSWindow.sharingType = NSWindowSharingNone`（对 `CGWindowListCreateImage` 有效，SCK 需显式排除该 window）；
   - Windows：`SetWindowDisplayAffinity(hwnd, WDA_EXCLUDEFROMCAPTURE=0x11)`（Win10 2004+，旧系统退回 `WDA_MONITOR=1` 会变黑块）；
   - 兜底：截图前 `actor.pauseForCapture()`，截完恢复（driver 的 screenshot 是显式调用，插得进去）。
7. **性能（60fps 动画开销）**：
   - 现 macOS 每帧一次 `setNeedsDisplay` + 透明窗口重绘（`helpers/macos-helper.m:664-669`），148pt 窗口实测可接受；但**持续 60Hz + 常驻窗口**是另一回事，主要成本在窗口合成（大面积半透明）而不是 `NSBezierPath`。
   - 建议：窗口**紧贴 sprite**（64–96pt），移动窗口而不是重绘；mac 用 `CVDisplayLink`、win 保留 16ms Timer（`helpers/win-helper.ps1:1501-1503`）；空闲时降到 15Hz（"呼吸"动画用低频即可），`idle` 后完全停钟。
   - IPC 面：60Hz 全量 `state` 推送 ≈ 6–10KB/s JSONL，可接受但没必要；节流 30Hz + 只在 `phase/pos` 变化超阈值时推。
   - 主线程争用：mac helper 所有命令走 `dispatch_sync(main)`（`helpers/macos-helper.m:2084-2086`），actor 独立进程后这条耦合消失——**这是把它拆出去的额外收益**，注入延迟不再受动画帧影响。

---

## 5. 最小改造文件清单

| 文件 | 改什么 |
|---|---|
| `src/contracts.ts` | **纯增量**：`CursorSpace/CursorPoint/DisplayRef/CursorPhase/CursorActorState/CursorActorEvent/CursorActor`。`DeviceDriver` 加可选 `cursorActor?: CursorActor`（不放进 `DeviceDriver` 也行，走 registry 暴露）。不动 `clampNorm/normToPixel`（`src/contracts.ts:175-188`）和 `DesktopHelperCommand`（`:227-243`）。 |
| `src/drivers/actor/ipc.ts` | **新建**：JSONL 客户端（分帧、`pending` map、ack 超时、`state` 节流合并、`anim_done` 关联表）。可直接借鉴 `src/drivers/macos.ts:104-108, 243-299` 的 `Pending`/`onStdout`/`request` 结构。 |
| `src/drivers/actor/supervisor.ts` | **新建**：socket 路径解析（三平台）、spawn 与退避重启、stale socket 清理、`degraded` 状态机、`CROSSDIVE_CURSOR_ACTOR=off` 开关。 |
| `src/drivers/actor/macos-actor.ts` / `win-actor.ts` / `null-actor.ts` | **新建**：各自连接与 `hello` 解析（displays/permissions），`null-actor` 给 linux/无权限场景，方法全 no-op 但 `state.degradedReason` 有值。 |
| `src/drivers/registry.ts` | 构造 actor（`createDriverSet` `:111-127`），`registry.actor` getter；`dispose()`（`:71-83`）顺序改为 **先 driver 后 actor**（先停注入再收指针）。 |
| `src/drivers/macos.ts` | `click`（`:475-522`）：`:504-505` 的 flash/status 换成 `actor.ripple/setLabel`，注入前 `glideTo+press`，`finally` 里 `release`；`typeText`（`:524-535`）用 `setLabel`；`scroll`（`:543-560`）可选 `glideTo`；`showOverlayStatus/flashOverlayClick/hideOverlay`（`:628-643`）改为 delegate（actor off 时保持旧请求）。`refreshScreenPoints`（`:305-313`）补 `displays[]`。 |
| `src/drivers/windows.ts` | `click`（`:615-672`）：`:643-649` 的 `overlay_flash/overlay_status` 交给 actor，`autoFlash/updateStatusOnClick`（`:316-333`）重命名为 actor 侧开关；`showOverlayStatus/flashOverlayClick/hideOverlay`（`:756-772`）delegate；`CAPABILITIES`（`:336-...`）加 `cursor-actor` / `cursor-plane`。 |
| `src/drivers/linux.ts` | `capabilities`（`:183` 附近）标注 `cursor-actor:false`；`click/scroll`（`:316-336, 387-395`）在 actor 可用时走 actor（当前一律 null-actor）。 |
| `src/cli.ts` | 新增 `cursor <show|move|glide|press|ripple|idle|hide|status>` 子命令（照 `cmdOverlay` `:747-800` 的形状）；`holdOverlay`（`:739-745`）在 actor 启用时跳过；`:666-670` 的 0.55s 等待同样短路。 |
| `src/mcp/server.ts` | `click` 工具（`:227-240`）加 `visual?: "actor"|"overlay"`；`flash()`（`:140-148`）去重条件改为 `actor.ownsVisuals`；新增 `cursor_*` 工具（可选，先只暴露 `cursor_state`）。 |
| `helpers/macos-helper.m` | **不加 actor**。只做三件小事：`ping` 回 `displays[]` + 真光标位置（`:1622-1625`）；`click` 接受 `ghost:true` 时保存/复位光标（`:1704-1748`）；保留 `overlay_*` 作为降级路径。Esc 监听的"唯一所有者"迁移到 actor 后再删（`:1863-1882` 先留着）。 |
| `helpers/cursor-actor.m` | **新建**：常驻 AppKit accessory 进程。窗口 = 紧贴 sprite 的 borderless `NSWindow`（`ignoresMouseEvents=YES`、`level=NSScreenSaverWindowLevel`、`collectionBehavior` 同 `:562-566`、`sharingType=NSWindowSharingNone`）、`CVDisplayLink` 动画时钟、`StateMachine`（idle/glide/press/ripple/hidden）、Esc 监听（沿用 `kSelfMarker` 过滤，`:1869`）、accept loop（unix socket + stdio 双模）、`hello` 帧。 |
| `helpers/cursor-actor.ps1` | **新建**：`Add-Type` C# 同构（Layered + `WS_EX_TRANSPARENT` + `WDA_EXCLUDEFROMCAPTURE` + 16ms Timer），通道用 `NamedPipeServerStream`（`\\.\pipe\crossdive-cursor-<sid>`）。可复用 `win-helper.ps1:1330-1760` 的 StatusForm/FlashForm 骨架。 |
| `src/commands/demo.ts` | `SAFE_POINTS`（`:44-47`）的两个 ripple 改为 `actor.glideTo+ripple+press/release` 演示（只视觉、不注入），`holdMs`（`:51, 134-139`）语义改为 actor 自持。 |
| `CONTRACT-CLI.md` | `:27` overlay 行旁加 `cursor` 子命令一行（`--hold` 语义变化要写清）。 |
| `docs/ARCHITECTURE_FEATURE_LEDGER.md` | 新增一行「AI 指针 / 双平面」：状态、缺口（全屏降级、录屏排除、权限面）、证据链接。**该文件是产品现状唯一入口（25 行，`:1-25`），必须同步**。 |
| `tests/macos-protocol.test.ts` / `tests/windows-protocol.test.ts` | fake helper（`tests/macos-protocol.test.ts:35-41`）加 `displays`/`ghost` 字段；`tests/windows-protocol.test.ts:653-692` 的顺序断言（`:669`）必须随「actor 接管 ripple」更新，否则回归会红。 |
| `tests/cursor-actor-ipc.test.ts` | **新建**：用 `process.execPath` 假 daemon 覆盖 ack 超时、latest-wins、`state` 节流、崩溃退避、`emergency_stop` 转发。 |

---

## 6. 待决问题（需要 lead 拍板）

1. **归一化基准**：actor 默认 `space:"display"` 后，是否顺手把 `MacOsDriver` 也改成能寻址副屏？改动会触碰 `screenPoints`（`src/drivers/macos.ts:305-313`）与 `ScreenState.width/height` 语义，属于破坏性变更，建议放到 0.2。
2. **ghost click 的复位判定**：注入窗口 <40ms 内用户手动动鼠标怎么办？建议「只在自己是最后一个置位者时复位」（比较 `GetCursorPos`/`CGEventGetLocation` 与预期值，不匹配则留给用户），并把这个分支写成测试。
3. **Esc 归属期限**：actor 独占 Esc 后，helper 的监听何时删？建议与 actor 同版本发布，但保留一个 `CROSSDIVE_ESC_OWNER=helper|actor` 的环境变量用于灰度。
4. **overlay 是否保留**：长期看 actor 就是 overlay 的超集（status pill 也在里面）。短期必须保留旧命令（`src/contracts.ts:156-158`、`src/cli.ts:747-800`）以免破坏 `crossdive overlay` 文档化行为（`CONTRACT-CLI.md:27`）。
