# 05 · 「独立指针」的行业先例：七类实现套路与各自代价

> 范围：AI 电脑操作、远程桌面、多指针软件、光标视觉层、隔离运行时。
> 本篇只做**品类横向对比**；CuaDriver 的二进制级细节见 [01-cua-driver-recon.md](./01-cua-driver-recon.md)，CrossDive 内部改造见 [04-codebase-integration.md](./04-codebase-integration.md)，品牌与动效见 [06-brand-cursor-spec.md](./06-brand-cursor-spec.md)。
> 取证方式：厂商文档 / 官方仓库 / issue 原文，逐条附 URL。未取到一手来源的说法不写。

## 0. 结论先行

1. **今天没有任何主流产品真的做到「两个独立鼠标指针，在同一个用户桌面里同时各自点击」。** 能做到并发的地方只有三处：整机/会话隔离（VM、独立 Windows session、Wayland 双 seat）、X11 MPX 的虚拟 master 指针、以及 MouseMux 这种抓住全部输入再分发的用户态中间层。macOS 上没有任何一等公民方案。
2. **其余全部是「一个真指针 + 若干画上去的光标」。** 关键在于输入怎么投递：按窗口/按元素投递（AX、UIA、SkyLight per-pid、PostMessage）时用户指针是真的不动；一旦退到 SendInput/CGEventPost/XTest，用户指针就被抢走。
3. **「画一个光标」和「输入落在哪」是两件事，行业里普遍用一句话把它们混起来卖。** Cua 自己的文档承认光标只是给旁观者看的视觉辅助、不是动作成功的证据；Wayland 上他们把 overlay 画在目标位置，同时直接拒绝后台输入。CrossDive 如果要立「独立指针」这个卖点，必须把这两层拆开承诺。

判定口径（后文统一用）：

| 档位 | 含义 |
| --- | --- |
| **真独立** | 两个指针可同时各自移动、各自点击，互不阻塞 |
| **准独立** | 用户指针全程不动，但系统里仍然只有一个真指针；动作走按目标投递 |
| **伪独立** | 只是显示层多画了一个光标，输入仍占同一指针或根本不经指针 |
| **不独立** | 直接占用/移动用户唯一指针 |

---

## 1. 分类表

| # | 套路 | 代表产品 / 机制 | 是否真独立 | 代价 | 链接 |
| --- | --- | --- | --- | --- | --- |
| A | **整机虚拟化**：给 agent 一台自己的机器 | cua + Lume（Apple Virtualization.framework）、UTM/Parallels/Tart、Cua Spaces 里"人一个光标、agent 一个光标" | **真独立**（整机级） | 一套 OS 的磁盘/内存/启动成本；agent 看不到用户当前桌面与会话；跨机搬数据要专门通道 | [lume quickstart](https://cua.ai/docs/lume/quickstart) · [cua README](https://github.com/trycua/cua) |
| B | **独立会话 / 独立账户** | Windows「Agent Workspace」（Copilot Actions 跑在隔离 session，agent 有自己的账户）、Windows MultiPoint Services 多工位、Wayland 每 seat 一套指针 | **真独立** | 需要系统级权限与会话管理；剪贴板/文件要桥接；Wayland 需 compositor 侧插件 | [heise: Agent Workspace](https://www.heise.de/en/news/Agent-Workspace-Windows-becomes-a-Copilot-automation-tool-11084862.html) · [MultiPoint Services](https://learn.microsoft.com/en-us/windows-server/remote/multipoint-services/multipoint-services) |
| C | **按目标投递 + overlay 光标**（本篇重点） | Cua Driver：AX invoke / SkyLight per-pid / Windows 窗口消息，叠加 AppKit 点击穿透覆盖窗自绘光标 | **准独立**（默认档）；扛不住 canvas/游戏/Wayland | 只覆盖"可寻址"的 UI；要三档降级；Wayland 直接拒；overlay 位置 ≠ 输入落点 | [how-cua-driver-works](https://cua.ai/docs/cua-driver/concepts/how-cua-driver-works) · [cursor-themes](https://github.com/trycua/cua/blob/main/libs/cua-driver/docs/cursor-themes.md) |
| D | **真多指针** | X11 MPX（master/slave 设备）、Cua 的 `parallel_mouse_drag`（Linux MPX/XI2 虚拟 master 指针）、MouseMux（Windows 用户态多光标） | **真独立，但受限** | 抓取语义崩坏（core grab 会冻结其它设备）、单窗口点击要仲裁、程序兼容性参差；macOS/Windows 无系统级对应物 | [X.org MPX](https://www.x.org/wiki/Development/Documentation/MPX/) · [cua pointer tools](https://cua.ai/docs/cua-driver/reference/mcp-tools/pointer-cursor-and-browser) · [MouseMux 手册](https://www.mousemux.com/pages/manual/) |
| E | **远程桌面** | RustDesk（View Only + Show My Cursor）、AnyDesk、Parsec、Sunshine/Moonlight | **不独立**（同一指针）；"多光标"是显示层 | 想"不抢"只有两条路：剥夺远端输入（view only）或剥夺本地输入（block remote user input）；双光标错位是常态 | [RustDesk #15214](https://github.com/rustdesk/rustdesk/issues/15214) · [AnyDesk Session settings](https://support.anydesk.com/docs/session-settings) · [Sunshine #5293](https://github.com/LizardByte/Sunshine/issues/5293) |
| F | **视觉层：改外观 / 画准星** | YoloMouse、系统光标包（`SetSystemCursor`）、游戏准星覆盖、KeyCastr 键鼠可视化 | **不独立**，也不假装独立 | 最低成本；改的是外观或在屏幕上叠图，不产生第二个输入通道 | [YoloMouse (Steam)](https://store.steampowered.com/search/?term=YoloMouse) · [SetSystemCursor](https://learn.microsoft.com/en-us/windows/win32/api/winuser/nf-winuser-setsystemcursor) · [KeyCastr](https://github.com/keycastr/keycastr) |
| G | **虚拟显示器 / 虚拟 HID** | Parsec VDD（IddCx 1.5）、Windows IddCx、macOS CGVirtualDisplay（DeskPad 用它做虚拟屏） | **不独立**：显示器不带指针，指针是全局的 | 内核/驱动签名、管理员权限；无硬件光标时远控会**出现两个光标**；与隐私模式互斥 | [parsec-vdd](https://github.com/nomi-san/parsec-vdd) · [IddCx 概述](https://learn.microsoft.com/en-us/windows-hardware/drivers/display/indirect-display-driver-model-overview) · [DeskPad](https://github.com/Stengo/DeskPad) |
| H | **云端隔离浏览器** | OpenAI Operator / ChatGPT agent、Gemini 2.5 Computer Use、Anthropic computer-use 参考实现（Docker + X11 + VNC） | **真独立**（隔离在容器/云里） | 拿不到本地登录态与本地应用；takeover 交接摩擦；演示里看到的"AI 光标"是隔离环境自己的指针 | [Operator](https://openai.com/index/introducing-operator/) · [Gemini 2.5 CU](https://blog.google/technology/google-deepmind/gemini-computer-use-model/) · [anthropic-quickstarts](https://github.com/anthropics/anthropic-quickstarts/tree/main/computer-use-demo) |

---

## 2. 逐类展开

### A. 整机虚拟化：cua / Lume 的"独立"其实是"另一台机器"

cua 这一套是三层，各自解决不同问题：

- **Lume**：在 Apple Silicon 上用 Apple 的 Virtualization.framework 起 macOS/Linux 虚拟机，`lume create macos-tahoe --ipsw latest --unattended tahoe` 一条命令从 Apple 恢复镜像建机并跑无人值守安装（预置 `lume/lume` 账户、开 SSH、自动登录、不锁屏）。见 [Lume Quickstart](https://cua.ai/docs/lume/quickstart)。虚拟机里有一个**自己的 WindowServer、自己的光标**——这才是"独立指针"在 macOS 上唯一干净的来源。
- **Cua SDK 的 sandbox**：不是 VM，是 gVisor 容器（`cua sb create ubuntu` → "a gVisor container"），另外还有 Docker container computer 的路线。见 [cua README](https://github.com/trycua/cua)。
- **Cua Spaces**：把上面两类打成一个桌面 App，卖点写得很直白——"Multiplayer. You and your agents work on the same desktop, each with your own cursor."（[cua README](https://github.com/trycua/cua)）。注意这句话成立的前提是**那个 desktop 是 Space 里的虚拟桌面**，不是你 Mac 的桌面。

**为什么说它靠"整机隔离"而不是"指针独立"**：因为它把"冲突"从指针层移到了机器层。用户在自己的机器上用自己的指针，agent 在另一台（虚拟）机器上用它自己的指针，两边唯一的共享物是网络和图像流。代价是：agent 拿不到你当前桌面的窗口状态（要么 teleport 应用、要么重新登录），以及每会话一套 OS 的开销。

**cua.ai/docs/cua-driver 的定位**——这一段必须和 Spaces 分开看，因为它是反向选择：

> "Cua Driver is a product of its own. It needs no Cua Spaces, no VM and no sandbox, and it works on your real desktop."（[cua-driver 文档](https://cua.ai/docs/cua-driver)）

能力上它确实声明"不动用户指针"：

> "Background delivery means the driver does not raise the window, move the real pointer, or switch the frontmost app. The agent gets its own cursor overlay."（[How Cua Driver works](https://cua.ai/docs/cua-driver/concepts/how-cua-driver-works)）

并且把它做成了可验证的验收条件："…for background cells, when focus, z-order, the real cursor, and the foreground app stayed untouched."（同一页）。也就是说：**同一台机器上它给的是"准独立"（C 类），不是"真独立"**；"真独立"要靠 Lume/Spaces（A 类）。

它自己承认的边界也很具体：canvas 应用、Blender、游戏要退到 `delivery_mode: "foreground"`；Wayland 上"knowing where a window is does not change which window the compositor's seat sends input to, so the driver refuses"——**拒绝而不是偷偷抢**。

### B. 独立会话：比 VM 便宜一档的隔离

微软 2025 年 11 月给 Copilot Actions 做的 **Agent Workspace** 是这条路的当代样本：

> "the AI agent interacts with the desktop and web apps in an isolated environment, separate from the interactive user session"；"Each agent works with its account, which differs from the user account"；"The initial preview version runs in a separate Windows session… In general, this is a more efficient solution than full virtual machines like Windows Sandbox"（[heise, 2025-11-19](https://www.heise.de/en/news/Agent-Workspace-Windows-becomes-a-Copilot-automation-tool-11084862.html)）

这就是"真独立但不用整机"的现实答案：**独立 session + 独立账户**。代价是必须动系统（会话创建、账户、权限），而且两个会话之间的窗口不可见、剪贴板要桥接。

Windows MultiPoint Services 是同一思路的旧样本："multiple users, each with their own independent and familiar Windows experience, to simultaneously share one computer"，工位由 USB/视频线直连主机（[MS Learn](https://learn.microsoft.com/en-us/windows-server/remote/multipoint-services/multipoint-services)）。它是"多用户各一套会话"，不是"一个桌面两个指针"——这个区别很多宣传会含混掉。

Linux 侧的对应物是 seat：Cua 的 Hyprland 插件会加两个独立 agent seat（`Cua-Agent`、`Cua-Agent-2`）来做隔离后台输入，且明确写了"Chromium and Electron bind only the user's seat"（[Platform support](https://cua.ai/docs/cua-driver/concepts/platform-support)）。**seat 级隔离能做到，但要求 compositor 侧改代码**。

### C. 按目标投递 + overlay：CrossDive 真正的对标物

Cua Driver 的动作阶梯是这套路的教科书：

1. **Element / background**：Windows 用 UI Automation `Invoke`，macOS 用 `AXPerformAction`，Linux 用 AT-SPI。**完全不动指针**，而且这是唯一能自我验证的一档（读回控件状态）。
2. **Pixel / background**：按同一张截图里的 `x, y` 投递，但走 scoped CoreGraphics/SkyLight 或窗口消息，仍不动真指针。
3. **Page**：浏览器走 CDP，连焦点都不需要。
4. **Foreground**：`delivery_mode: "foreground"`，抬窗、投递、再把前台还给原应用——**这一档才短暂占用真实输入**。

配套的是每档的诚实回报：`confirmed / unverifiable / suspected_noop / partial / refused`，以及 `{recommended: "px" | "page" | "foreground"}`。原文："A delivered event is not an applied change: Electron, Catalyst, and web content can echo a write they did not apply"（[How Cua Driver works](https://cua.ai/docs/cua-driver/concepts/how-cua-driver-works)）。

光标那侧是纯视觉：`cua.default` 主题、dotLottie 12 个语义动画、session 配色、badge、float/halo/ripple，且"click-through overlay never captures pointer input to fake this capability"（[cursor-themes.md](https://github.com/trycua/cua/blob/main/libs/cua-driver/docs/cursor-themes.md)）。**跨 Space、全屏、点击穿透**是 AppKit 覆盖窗的三个硬要求（01 篇已实测 `setIgnoresMouseEvents:` / `setCollectionBehavior:`）。

### D. 真多指针：唯一能在同一桌面并发的地方

**X11 MPX**（XI2）是唯一被操作系统正式设计出来的多指针机制：

- 两层设备树：物理设备是 slave（没有光标），虚拟 master 才"represented by a cursor and a keyboard focus"；master 成对出现（一指针一键盘）；默认有 Virtual Core Pointer / Keyboard。
- 每客户端一个 ClientPointer，`XQueryPointer()` 返回的是**这个指针**的坐标。
- 代价写得很清楚："If a client core-grabs the device, the ClientPointer will be grabbed. Until the core grab is removed, no other client can grab this device"；以及 grab ownership——"each time you get a popup, all other devices are deactivated until the popup is gone"。见 [X.org MPX](https://www.x.org/wiki/Development/Documentation/MPX/)。

Cua 在这上面做了一个非常说明问题的工具：`parallel_mouse_drag` —— **"Run multiple mouse drag gestures concurrently via Linux MPX/XI2 virtual master pointers."** 仅 Linux（[Pointer, cursor and browser](https://cua.ai/docs/cua-driver/reference/mcp-tools/pointer-cursor-and-browser)）。换句话说：连最激进的厂商，**真并发指针也只敢在 X11 上开**，macOS/Windows 一律退回"准独立"。

**MouseMux** 是 Windows 的工程化折中，也是这一行最诚实的文档：

- 卖点："each one gets its own independent cursor, with its own color, speed and behavior"。
- 但默认模式叫 **Switched**："when one user holds down a mouse button, others are blocked from clicking (they can still drag windows and type). The user holding the button is the root user."
- 想真并发要切 **Multiplex**："each user's pointer is routed to a specific program window for full concurrency… it works with most programs, though not every single one."
- 实现是纯用户态："no drivers, no permanent changes"，Ctrl-Alt-F12 强退。

（[MouseMux Manual](https://www.mousemux.com/pages/manual/)）**结论**：Windows 上没有"两个指针各点各的"这种系统能力；MouseMux 是"接管所有设备 → 仲裁 → 分发到窗口"，这就是它的代价。

### E. 远程桌面：三个人共用一个指针，然后把它画成三个

- **RustDesk**：View Only + "Show My Cursor" 让观察者的光标显示在远端的画面上。这个功能是**纯显示层**，并且被控制权保护逻辑挡住过：`_checkPeerControlProtected()` 会阻掉观察者光标更新，表现是"对方一动鼠标，我的光标就冻住"（[issue #15214](https://github.com/rustdesk/rustdesk/issues/15214)，2026-06 报、2026-08 关闭）。这正好说明"多光标显示"和"多指针输入"是两套完全独立的代码路径，前者随时会被后者的仲裁逻辑牺牲掉。
- **AnyDesk**：Permissions 里能关的是"Control the remote client's mouse and keyboard"和"Block the Remote User's input"（[Session settings](https://support.anydesk.com/docs/session-settings)）。所谓"不抢鼠标"在这个品类里只有两种落地：**要么我不投输入（view only），要么本地用户被挡（block remote input）**——不存在两边同时自由操作。
- **Parsec / Sunshine + Moonlight**：它们捕获的是宿主机那一个指针。Sunshine 的 issue 展示了真实世界的脆弱性：Moonlight 通过虚拟 HID 控制鼠标时，串流里光标消失，而宿主物理鼠标一动光标就出现（[Sunshine #5293](https://github.com/LizardByte/Sunshine/issues/5293)，2026-06 至今 open）。报告者自己指出 Steam Link 不受影响，因为"Steam Link injects cursor client-side rather than relying on DXGI capture"——**客户端自绘光标**是远控行业早就用过的补丁，但它只是补丁。

### F. 视觉类：怎么在不动指针的前提下"画一个指针"

- **YoloMouse**（Steam 上叫 *YoloMouse - Universal Cursor Changer*，2020 起售）解决的是"游戏里光标太小/看不见"，它换的是**游戏自己的光标**，不是在屏幕上另画一个（[Steam 搜索页](https://store.steampowered.com/search/?term=YoloMouse)）。
- **系统光标包**在 Windows 上是 `SetSystemCursor`："replaces the contents of the system cursor specified by the id parameter"（[MS Learn](https://learn.microsoft.com/en-us/windows/win32/api/winuser/nf-winuser-setsystemcursor)）。它是**全局替换**，会改掉用户自己的光标——CrossDive 明确不能走这条。
- **游戏准星覆盖层**：一个 topmost、点击穿透、不参与输入的分层窗口，在固定屏幕坐标画十字。技术上等价于 Cua 的 AppKit 覆盖窗。
- **macOS 开源参考**：KeyCastr 是同一类技术的最小实现——一个常驻覆盖窗，把键鼠事件画在屏幕上，需要 Input Monitoring 权限，纯可视化、不产生输入（[KeyCastr](https://github.com/keycastr/keycastr)）。要做"AI 光标"，覆盖窗的形态、层级、点击穿透、跨 Space 行为可以直接照它的做法，剩下的只是渲染。

**这一类没有独立性问题，因为它不参与输入。** 它能教 CrossDive 的只有渲染与权限，不解决"谁在点"。

### G. 虚拟显示器：最容易骗自己也最容易翻车的一类

核心事实：**显示器不携带指针。** 指针是 session 级全局对象，多插一块屏不会多出一个光标。所以"给 agent 一个虚拟屏"只解决画面隔离，不解决输入隔离。

- Windows 的正规做法是 IddCx（用户态间接显示驱动），官方明确它要"support other display functionality, such as hardware mouse cursor, gamma, I2C…"（[IddCx 概述](https://learn.microsoft.com/en-us/windows-hardware/drivers/display/indirect-display-driver-model-overview)）。**硬件光标是可选能力**，这直接导致行业里的双光标问题：parsec-vdd 的对比表里有一列就叫 **H-Cursor**，注释是"without it, some remote desktop apps show two cursors"（[parsec-vdd](https://github.com/nomi-san/parsec-vdd)）。
- macOS 侧对应物是私有的 CGVirtualDisplay。开源的 DeskPad 用它造一块"可共享的虚拟屏"，并且明确写了交互真相："Whenever you move your mouse cursor to the virtual display, DeskPad will highlight its title bar in blue and move the application window to the front"（[DeskPad](https://github.com/Stengo/DeskPad)）——**光标是"移进"虚拟屏的，还是同一个指针**。
- 虚拟 HID（Moonlight 的鼠标通道、各种 "virtual mouse" 驱动）同理：它伪造的是一台设备，事件仍然进同一个 seat，移动的是同一个可见光标（Sunshine #5293 就是这套机制的副作用现场）。

### H. 云端 / 容器里的 AI：三家的"AI 光标"到底是什么

| 产品 | "AI 光标"的真身 | 一手证据 |
| --- | --- | --- |
| Anthropic computer use 参考实现 | **容器里那台 Linux 桌面的 X11 光标**。Docker + X11 + VNC，浏览器看的是容器桌面；工具调用就是这张桌面上的鼠标键盘动作 | "it shows the essential agent loop running against a Linux desktop in Docker with X11 + VNC"；"the agent loop runs in the container being controlled by Claude, can only be used by one session at a time"（[README](https://github.com/anthropics/anthropic-quickstarts/tree/main/computer-use-demo)） |
| OpenAI Operator / ChatGPT agent | **云里那台浏览器的指针**。用户看的是实时画面；需要登录/支付时进 takeover，Operator 不采集用户输入 | "Using its own browser…"；"Users can choose to take over control of the remote browser at any point"；takeover mode 下"Operator does not collect or screenshot information entered by the user"（[Introducing Operator](https://openai.com/index/introducing-operator/)） |
| Gemini 2.5 Computer Use | **根本没有光标**：模型输出的是函数调用，谁执行谁画。官方说模型"is not yet optimized for desktop OS-level control" | "Inputs to the tool are the user request, screenshot of the environment, and a history of recent actions… typically a function call representing one of the UI actions"（[Google DeepMind blog](https://blog.google/technology/google-deepmind/gemini-computer-use-model/)） |

三家的共同点：**"AI 光标"是宿主侧渲染的装饰，不是输入通道。** 区别只在宿主是容器、云浏览器，还是你的真实桌面。

---

## 3. 反面证据：声称"同一个鼠标、互不干扰"的，多半是 overlay 表演

不存在"某产品被证明造假"的单一判决书，但有五组硬证据可以拼出结论：

1. **厂商自己写清楚了光标不是证据。** Cua 的 cursor-themes 文档原文："The cursor is a visual aid for people watching an agent. It is not a security indicator, an authorization prompt, or evidence that a tool call succeeded. Authorization is enforced separately."（[cursor-themes.md](https://github.com/trycua/cua/blob/main/libs/cua-driver/docs/cursor-themes.md)）——也就是说，你看到箭头停在那个按钮上，不代表任何输入真的到过那里；走 AX `Invoke` 时指针**一步都没动**。
2. **overlay 位置与输入落点会分叉，而且厂商选择拒绝而不是假装。** Wayland 上"knowing where a window is does not change which window the compositor's seat sends input to, so the driver refuses rather than risk typing into the wrong app"（[How Cua Driver works](https://cua.ai/docs/cua-driver/concepts/how-cua-driver-works)）；同一厂商在验收矩阵里承认 Wayland 的"exact cursor preservation remains unproven"（[action-support.md](https://github.com/trycua/cua/blob/main/libs/cua-driver/docs/action-support.md)，跟踪 issue #2194）。**能画出光标 ≠ 能证明没抢用户指针。**
3. **"多人光标"在远控里是显示功能，随时被输入仲裁牺牲。** RustDesk 的观察者光标被控制权保护逻辑阻断，表现为"对方动鼠标我的光标就冻结"（[#15214](https://github.com/rustdesk/rustdesk/issues/15214)）。
4. **连专门做多光标的商业产品，也不敢承诺无仲裁并发。** MouseMux 默认 Switched 模式必须"谁按住按钮谁独占点击"，切到 Multiplex 才有并发，且"works with most programs, though not every single one"（[手册](https://www.mousemux.com/pages/manual/)）。**如果真有系统级多指针，"root user"这个概念根本不需要存在。**
5. **"两个光标"在行业里长期是 bug，不是特性。** 虚拟显示器缺硬件光标时"some remote desktop apps show two cursors"（[parsec-vdd](https://github.com/nomi-san/parsec-vdd)）；Moonlight 走虚拟 HID 时光标直接在串流里消失（[Sunshine #5293](https://github.com/LizardByte/Sunshine/issues/5293)）。

演示层面的旁证：Google 2023 年 12 月的 Gemini 演示视频被官方承认为剪辑合成——"Google admits it fudged a Gemini AI demo video"，批评者认为其误导观众（[Ars Technica, 2023-12-08](https://arstechnica.com/information-technology/2023/12/google-admits-it-fudged-a-gemini-ai-demo-video-which-critics-say-misled-viewers/)）。**凡是用"看它自己动"来证明架构的，都会被这样审计。**

---

## 4. 对 CrossDive 可借鉴的 5 条

1. **把承诺拆成两句，别合成一句。** 可承诺："AI 动作不移动你的指针"（C 类，按目标投递 + 覆盖窗）。不可承诺："两个指针各点各的"（除 Linux/X11 外做不到）。文案与 SKILL 描述统一用这个二分法，能力表按平台逐项标注（macOS 准独立 / Windows 准独立 / Linux X11 有真并发 / Wayland 视 compositor）。
2. **照抄 Cua 的动作阶梯与"拒绝码"。** AX/UIA/AT-SPI → 后台像素 → 浏览器 DOM → 显式 `foreground`，每档带 `confirmed / unverifiable / refused(reason, recommended_next)`。CrossDive 现在只有"点一下 + 0.42s 波纹"，缺的正是"这一下到底落到哪、我凭什么知道"。**把 `readStatus` 式的回读证据作为成功唯一凭据，光标只做旁白。**
3. **覆盖窗的工程约束直接沿用成熟做法。** 点击穿透（macOS `setIgnoresMouseEvents:`、Windows `WS_EX_TRANSPARENT|WS_EX_LAYERED`+`WS_EX_NOACTIVATE`）、跨 Space/全屏、按会话配色与 badge、可一键关、减少动态模式。参照 Cua 的 12 个语义动画枚举与 KeyCastr 的覆盖窗形态，但**不要把覆盖窗当输入通道**——它在采集里必须被排除掉（01 篇已验证 Cua 会主动把自绘窗排除出像素）。
4. **只在真有 MPX 的地方提供"并发指针"，并把它做成显式实验特性。** Cua 的 `parallel_mouse_drag` 就是模板：Linux/XI2 虚拟 master 指针、单独工具名、单独文档、其它平台直接 `unsupported`。这样"真独立"是可验证的加分项，而不是全平台都要背的谎。
5. **给重活留一条会话级隔离的后路，但默认不开。** 参照 Agent Workspace 的"独立 session + 独立账户，比整机 VM 便宜"，以及 Cua Spaces 的"每人一个光标"。CrossDive 已有"零提权 + 只读优先"的基调，隔离应作为可选 runtime（VM/session）暴露，用于长任务、游戏/canvas、以及用户明确要求"别碰我的桌面"的场景。

## 5. 明确不该学的 3 条

1. **不要学"把光标画到目标坐标就等于动作发生"。** 这是 Wayland 分叉与 RustDesk #15214 的共同教训；也是 CrossDive 现有 0.42s 波纹的隐患：波纹在屏幕坐标上闪，而输入可能走的是 AX `Invoke`（指针没动）或前台档（指针被抢过又还回来）。**没有回读证据的"看起来点到了"，迟早被当造假。**
2. **不要学用虚拟显示器/虚拟 HID 去"制造"第二个指针。** 显示器不带指针、虚拟 HID 进的是同一个 seat：结果是 Parsec VDD 那种"两个光标"、或 Sunshine #5293 那种"光标消失"。这类方案还要背驱动签名、管理员权限、与隐私模式互斥的成本，与 CrossDive "零提权"的定位直接冲突。
3. **不要学 MouseMux 式"全系统接管 + 点击仲裁"，也不要用"AI 和你同时用一个鼠标互不干扰"这种文案。** 它的默认模式必须靠"root user 独占点击"来维持稳定；把这种受限并发包装成无条件承诺，一旦用户在 Photoshop 画布或游戏里翻车，就会变成 Ars 那篇 Gemini 演示报道的同款叙事。

---

## 附：一句话索引

- 要"真独立"：VM（[Lume](https://cua.ai/docs/lume/quickstart)）/ 独立 session（[Agent Workspace](https://www.heise.de/en/news/Agent-Workspace-Windows-becomes-a-Copilot-automation-tool-11084862.html)）/ X11 MPX（[x.org](https://www.x.org/wiki/Development/Documentation/MPX/)）。
- 要"不碰用户指针"：按目标投递 + overlay（[Cua Driver](https://cua.ai/docs/cua-driver/concepts/how-cua-driver-works)），并接受"位置 ≠ 落点"的诚实边界。
- 要"多个光标画面上并存"：远控行业的显示层做法（[RustDesk](https://github.com/rustdesk/rustdesk/issues/15214)），随时会被仲裁逻辑牺牲。
- 要"只改外观"：[SetSystemCursor](https://learn.microsoft.com/en-us/windows/win32/api/winuser/nf-winuser-setsystemcursor) / YoloMouse——**全局生效，不适用**。
