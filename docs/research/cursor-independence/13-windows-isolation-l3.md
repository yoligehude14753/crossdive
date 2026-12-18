# 13 · Windows 隔离 L3 实测：CreateDesktop / 跨会话 UIA / 家庭版上限 / 最短路径

实验机：`ssh ll-far` → `LL`（Windows 11 **家庭版** 中文版，10.0.26200，UBR 9974，25H2，EditionID `CoreCountrySpecific`，OEM_DM）。
SSH 身份：`LL\macsmb`，管理员（High Mandatory Level），落在 **session 0**，窗口站 `Service-0x0-62cc21f$`，桌面 `Default`。
控制台用户 `LL\24183` 在 **session 1**（121–131 个进程）。实验时间 2026-12-18 11:57–12:08。
硬件：Lenovo 83DJ / Core Ultra 7 155H（22 线程）/ 32 GB / Intel Arc + GameViewer 虚拟显示。

工具：单个 C# 程序 `WinL3Lab.exe`（源码 `WinL3Lab.cs`，用系统自带 `csc.exe 4.0.30319` 编译，纯 P/Invoke + 托管 UIA），
产物与原始日志全部在 `results/evidence-win-l3/`。

约束遵守情况：**未调用 `SwitchDesktop`**、未改 RDP 注册表、未装驱动、未注销用户、未在 session 1 起任何进程、未碰 session 1 的窗口/鼠标/焦点。
结束已核验：子进程 `TerminateProcess`、`CloseDesktop` 后 `OpenDesktop` 复查 `err=2`、`Get-Process WinL3Lab` 计数 0、远端临时目录已删除。

---

## 1. CreateDesktop 隔离到底给了什么

### 1.1 做了什么

`CreateDesktopW("cd-lab", …, DESKTOP_ALL)` → `CreateProcessW` 带 `STARTUPINFO.lpDesktop="cd-lab"` 起子进程 →
子进程用 `RegisterClassW` + `CreateWindowExW(WS_OVERLAPPEDWINDOW|WS_VISIBLE)` 建**自绘 Win32 计数器窗口**（WM_PAINT 画背景/色块/`CLICKS=N`，WM_LBUTTONDOWN 自增并改标题、写文件）→
父进程分别调 `EnumDesktopWindows(cd-lab)` 与 `EnumWindows(自己的 Default 桌面)` 对比。

### 1.2 原始输出（`run-cdlab.txt` / `child-cdlab.log`）

```
parent winsta=Service-0x0-62cc21f$ desktop=Default session=0
CreateDesktopW=cd-lab -> OK 408
CreateProcessW on cd-lab=True err=2 pid=22036
child_start pid=22036 requested_desktop=cd-lab actual_desktop=cd-lab winsta=Service-0x0-62cc21f$

EnumDesktopWindows(cd-lab)=True count=2
  [cd-lab] hwnd=0xCA500AE pid=22036 title="cdlab-counter clicks=0"
  [cd-lab] hwnd=0x8700210 pid=22036 title="C:\...\WinL3Lab.exe"
EnumWindows(thread's desktop)=True titled=1
  [current] hwnd=0x453009E pid=4836 title="管理员: c:\windows\system32\windowspowershell\v1.0\powershell.exe"
```

子进程自报 `actual_desktop=cd-lab`，证明它确实运行在新桌面上；父进程在 `Default` 上 `EnumWindows` 看不到它。

**结论**：`CreateDesktopW` 给的是**真实的桌面对象**——独立的窗口命名空间、独立的消息队列、独立的焦点/捕获域。
隔离是硬隔离（不是 z-order 打补丁），且同一窗口站内跨桌面仍可用 `EnumDesktopWindows(hDesk)` 精确点名，不需要「用户桌面」的权限。

### 1.3 独立光标：**在 session 0 根本不存在光标**

```
[current] GetCursorPos=False (0,0) err=1459
[cd-lab] SetCursorPos(100,100)=False err=1459; GetCursorPos=False (0,0) err=1459
[cd-lab] SM_CXSCREEN=1024 SM_CYSCREEN=768 SM_CMONITORS=1
[cd-lab] DwmIsCompositionEnabled hr=0x00000000 enabled=False
[cd-lab] OpenInputDesktop=FAIL err=1
[cd-lab] GetForegroundWindow=0x0
[current] SetCursorPos(640,360)=False err=1459
[cd-lab] GetCursorPos after current-desktop SetCursorPos (0,0)
```

`1459 = ERROR_REQUIRES_INTERACTIVE_WINDOWSTATION`；`err=1 = ERROR_INVALID_FUNCTION`（该窗口站没有输入桌面）。
`probe.txt` 补充：`EnumDisplayDevices=0`（这个窗口站里一台显示器都没有）、`EnumDisplayMonitors=1`（桩对象）、`GetForegroundWindow=0x0`。

**结论**：session 0 的服务窗口站里**没有光标、没有输入桌面、没有前台窗口**。所以「cd-lab 有独立光标、互不影响」在这台机器的这个上下文里是**空洞成立**——两边都没有光标，谈不上隔离。
`pointer_delta_px=0` 在这里不代表「技术好」，只代表「没有指针可动」。真正的光标隔离必须在**交互会话（session 1 的 WinSta0）**里才可测，见 §5 的待做实验。

### 1.4 PostMessage 点击：**跨桌面可用，且不碰前台**

```
PostMessage #0 move=True down=True up=True err=0
PostMessage #1 move=True down=True up=True err=0
PostMessage #2 move=True down=True up=True err=0
title_after_post=cdlab-counter clicks=3
child log after posts: ... mouse_down clicks=1/2/3 lparam=7864380
fg_current_after_posts=0x0
```

三个 `WM_MOUSEMOVE/WM_LBUTTONDOWN/WM_LBUTTONUP` 全部投递成功：窗口标题从 `clicks=0` 变 `clicks=3`，子进程日志逐条落盘，父进程所在桌面前台窗口始终 `0x0`（没有被抢，也没得抢）。
对照组：`SendInput` 在同桌面/隐藏桌面都返回 `0` 且 `err=5 (ACCESS_DENIED)`，子进程日志增量为 0 —— **消息级输入可用，硬件级输入栈不可用**。

**结论**：隐藏桌面上的窗口**能被消息驱动**，而且这不需要前台、不需要焦点、不需要可见。
边界同 03 号文档：`WM_POINTER`（WinUI3/UWP）与 Chromium 的真实输入路径不认 `WM_MOUSE*`，PostMessage 只在「读窗口消息」的控件上有效。

### 1.5 像素：**抓不到，且与隐藏桌面无关**

```
IsWindowVisible(cross-desktop query)=False style=0x14CF0000    ← WS_VISIBLE 已置位
PrintWindow(flags=0)=True err=6
  printwindow0-cdlab.bmp: 420x320 uniqueColors=1 nonBlackPx=0/134400
PrintWindow(flags=1/PW_RENDERFULLCONTENT)=False err=1400
GetWindowDC=0
BitBlt(windowDC)=False err=1400
screen 1024x768 bpp=32 tech=1  → BitBlt(screen)=False, screen-cdlab.bmp 全 0
```

关键对照：**在同一个窗口站的 `Default` 桌面上重跑同样流程，结果一模一样全 0**（`run-def.txt`）：

```
PrintWindow(flags=0)=True err=6
  printwindow0-def.bmp: 420x320 uniqueColors=1 nonBlackPx=0/134400
GetWindowDC=0 ; BitBlt(windowDC)=False err=1400 ; BitBlt(screen)=False
```

**结论**：像素拿不到的原因不是「桌面被隐藏」，而是**这个窗口站没有显示表面、没有 DWM**（`DwmIsCompositionEnabled=FALSE`）。
证据文件 `printwindow0-cdlab.bmp` / `screen-cdlab.bmp` 都是纯黑 PNG/BMP，可直接打开核对。

### 1.6 切桌面（只评估，未执行）

- 官方文档（`SwitchDesktop`）：「The SwitchDesktop function fails if the desktop belongs to an invisible window station」，且它只对 `WinLogon`/`ScreenSaver` 这类安全桌面调用会 `access denied`；成功时「Makes the specified desktop visible and activates it. This enables the desktop to receive input from the user.」(<https://learn.microsoft.com/en-us/windows/win32/api/winuser/nf-winuser-switchdesktop>)
- 本机这里 `OpenInputDesktop` 直接 `err=1`，`SwitchDesktop` 连「切到哪个」都没有对象；在**交互会话**里切到 cd-lab 等价于把用户可见桌面换掉——用户屏幕被顶掉（锁屏感），这正是本次禁止的动作。
- 因此：`SwitchDesktop` 既不该用（会抢屏幕），在本上下文里也用不了（无输入桌面）。

### 1.7 结论：隐藏桌面是不是「agent 自己的桌面」？

**部分成立。** 它给了：

| 维度 | cd-lab 上实测 |
|---|---|
| 窗口命名空间 | 独立（`EnumWindows` 互不可见，`EnumDesktopWindows` 可点） |
| 消息队列/焦点/捕获 | 独立（PostMessage 生效，前台不受影响） |
| 生命周期 | 干净（Terminate + CloseDesktop 后 `OpenDesktop` → `err=2`） |

**缺的是四样，且缺一不可**：

1. **显示输出**：`EnumDisplayDevices=0`、`SM_CXSCREEN=1024x768` 是桩、屏幕 BitBlt 全 0 —— 没有可读的帧。
2. **GPU/DWM 合成**：`DwmIsCompositionEnabled=FALSE`，`PW_RENDERFULLCONTENT` 直接 `err=1400`；任何走 DirectComposition/DXGI 的应用（Edge、Electron、WinUI3）在这条路上连绘制都无从验证。
3. **输入桌面**：`OpenInputDesktop` 失败 + `SendInput` `err=5` + 光标 API `err=1459`；agent 只能 PostMessage，点不到自绘/游戏/浏览器真实输入路径。
4. **UIA 跨桌面/跨会话**：UIA 树为空（`uia_all_elements=0`），跨会话直接 `0x80040201`（§2）。

一句话：session 0 的隐藏桌面是**无头桌面（headless desktop）**——能算、能收消息、看不见、点不实。
它适合当「进程沙盒」，不适合当「agent 的工作台」。

补充一个细节（v1 WinForms 版本 `desktop-run3.txt`）：当窗口自带 UIA provider（WinForms）时，
从**另一个桌面**调 `FromHandle(hwnd)` 能成功（`FromHandle OK name=cdlab-counter clicks=3 offscreen=True`），
但 `RootElement` 的树枚举仍然是 0。也就是说：**UIA 的「树」绑定在调用进程的桌面上，`FromHandle` 只按 HWND 解析**——
这条差异对自研 actor 有用（拿得到元素，但做不了全桌面扫描）。

---

## 2. 跨会话 UIA 是否可行（实测 HRESULT）

输入：session 1 真实窗口 `SystemSettings pid 17788 hwnd 0x40764`、`explorer pid 15456 hwnd 0x65956`（由 lead 提供，只读、未触碰）。

原文（`uiacross-40764.txt`，两次运行一致）：

```
winsta=Service-0x0-62cc21f$ desktop=Default session=0
session1_process_count=131
EnumWindows(session0)count=1
  hwnd=0x8680210 pid=27592 title="管理员: ...powershell.exe"
root.name= class=#32769
uia_window_count=0 session1_hits=0
-- probe hwnd 0x40764 --
GetWindowThreadProcessId tid=0x0 pid=0 err=1400
FromHandle EX ElementNotAvailableException HResult=0x80040201 msg=无法识别的错误
FromPoint OK name=
FocusedElement name= pid=1640
OpenProcess(session1 pid=4428)=OK
GetProcessById session=1 MainWindowHandle=0x0
```

`0x65956` 完全同构（`uiacross-65956.txt`）。

| 观测 | session 0 结果 | 含义 |
|---|---|---|
| `GetWindowThreadProcessId(0x40764)` | `tid=0 pid=0 err=1400 (ERROR_INVALID_WINDOW_HANDLE)` | **HWND 是会话内命名空间**，session 1 的句柄在 session 0 不存在 |
| `IUIAutomation::ElementFromHandle` | `ElementNotAvailableException 0x80040201 (UIA_E_ELEMENTNOTAVAILABLE)` | UIA 连元素都解析不出来 |
| `RootElement.FindAll(Window)` | `0` 个，`session1_hits=0`（而 session 1 有 131 个进程） | 树只覆盖调用者自己的会话 |
| `AutomationElement.FromPoint`（x=300,y=300） | OK，返回自己的桌面元素 | UIA 客户端本身工作正常，只是范围被限死 |
| `OpenProcess(session1 pid)` | **OK** | 不是权限问题：内核对象跨会话可见 |
| `Process.MainWindowHandle`（session 1 进程） | `0x0` | 同上，USER 侧看不见 |

**结论（实证，不是文档推导）**：UIA **必须同会话**。判据链是会话级的 USER 句柄表 —— HWND 换了会话就是非法句柄（`1400`），
UIA 拿不到窗口就返回 `UIA_E_ELEMENTNOTAVAILABLE`（`0x80040201`）。管理员/高完整性救不了，因为这不是 ACL 问题（`OpenProcess` 成功即证）。

---

## 3. 家庭版的能力上限

原文（`caps1.txt` / `caps2.txt` / `caps3.txt`）：

| 项 | 实测 | 官方依据 |
|---|---|---|
| 版本 | `EditionID=CoreCountrySpecific`（家庭中文版），`OEM_DM` 渠道，`10.0.26200.9974` | — |
| RDP 主机 | `fDenyTSConnections=1`；`TermService=Stopped/Manual`；3389 无监听、无连接；`Get-NetFirewallRule -DisplayGroup "远程桌面"` 空；`RDP-Tcp` 键存在但没人监听 | 「The PC you want to connect to (the remote PC) must be running Windows **Pro** edition」(<https://support.microsoft.com/en-us/windows/how-to-use-remote-desktop-5fe128d5-8fb1-7a23-3b8a-41e636865e8c>) |
| Windows Sandbox | `WindowsSandbox.exe=False`；`Containers-DisposableClientVM = <NOT PRESENT>` | 「included in the supported Windows editions like **Pro, Enterprise, and Education**」(<https://learn.microsoft.com/en-us/windows/security/application-security/application-isolation/windows-sandbox/>) |
| Hyper-V | `Microsoft-Hyper-V-All = <NOT PRESENT>`、`Microsoft-Hyper-V = <NOT PRESENT>`；`VirtualMachinePlatform=Enabled`、`HypervisorPlatform=Disabled`、`hypervisorlaunchtype=Auto`、`HypervisorPresent=True` | Home 不提供 Hyper-V 可选组件（`Get-WindowsOptionalFeature` 里根本没有该特性） |
| 那个 `HypervisorPresent=True` 是什么 | VBS/HVCI 在跑：`VirtualizationBasedSecurityStatus=2`，`SecurityServicesRunning={2}`，`SecurityServicesConfigured={2}` | 是 Device Guard 的虚拟化安全，不是 Hyper-V 管理程序；`vmcompute=Stopped`，无 VM 管理能力 |
| 既有虚拟显示 | `GameViewer Virtual Display Adapter`，`ROOT\DISPLAY\0000`，`Service=WUDFRd`，`oem143.inf`，`15.6.5.199`，Status=OK；session 1 有 `GameViewer`(24352) + `GameViewerHealthd`(SYSTEM) | 这台机器**已经装了第三方（UMDF/IddCx 类）虚拟显示器**，并带一套远程串流栈 |
| 硬件余量 | 22 逻辑核 / 32 GB / C: 106 GB 空闲 / D: 89 GB 空闲 | 跑一台 VM 或第二个会话绰绰有余 |

### 「agent 有自己桌面 + 用户照常用」缺什么

缺的不是「桌面」，是**第二个可交互会话**。家庭版这台机器上：

- 没有 RDP 主机 → 无法远程登录产生新会话；
- 没有 Sandbox / Hyper-V → 无法本机起隔离 OS；
- 隐藏桌面（§1）不提供显示与真实输入；
- **即使换成 Pro，Windows 客户端 SKU 仍是单交互会话**：RDP 登录会接管/踢掉 console 用户（客户端版不具备 RDS 多会话能力）。这条属于 Windows 客户端长期一致的工程共识（微软 Q&A 里同类提问的一贯结论），本次未在 Pro 机器上复验，按「需实测确认」处理 —— 但即便成立与否，**Pro + RDP 最多做到「agent 用、用户让位」，做不到「用户照常用」**。

---

## 4. 一条最短可行路径

按「成本 / 风险 / 是否能同时满足『agent 有自己桌面』和『用户照常用』」排序：

### A. 另一台 Windows 机器（或云主机）+ RDP/远程会话 —— **最短、最稳**

- 依据：RDP 主机只要 Pro（官方文档见上）；本机已有 `mstsc` 与 Tailscale（session 1 `pid 20464`），组网现成。
- 成本：已有机器 = ¥0；云 Windows 主机 ≈ ¥50–¥300/月（按规格）；配置 10 分钟。
- 风险：最低。与本机完全隔离，本机用户不受任何影响；缺点是「不是这台机器」。
- 结论：**如果目标只是「AI 有独立桌面、用户照常用」，这是唯一不用改本机 SKU、不用装驱动的路径。**

### B. 本机升 Pro + 开 RDP —— **不解决并发，只解决「能远程」**

- 依据：RDP 主机需 Pro（官方文档）；客户端 SKU 单会话（工程共识，待 Pro 机复验）→ RDP 登录会接管 console。
- 成本：¥1,430 零售（HP 中国商城 Windows 11 专业版 8R1Z8AA）；商店升级通常更低，以商店页面为准。加上重启与重新激活。
- 风险：中。用户被踢下线；若用不同账号登录，同样会把 console 用户注销。
- 结论：**做了也不满足「用户照常用」**（客户端单会话），除非「用户不在场」是可接受前提。

### C. 本机 Pro + Hyper-V 虚拟机 + VMConnect 增强会话 —— 本机内真隔离

- 依据：Hyper-V 需要 Pro/Enterprise（Home 连特性都不存在，实测 `<NOT PRESENT>`）；增强会话本质是走 VMBus 的 RDP。
- 成本：Pro ¥1,430 + 一台 Win11 VM 的授权/磁盘（D: 89 GB 可用，建议再扩）；配置 1–2 小时。
- 风险：中高。HVCI/VBS 已在跑，第三方 hypervisor 与 Hyper-V 平台共存有坑；装 Pro 要重启；VM 里的输入/显示是「另一台机器」，与主机零冲突。
- 结论：**本机内唯一能做到「agent 独立桌面 + 用户照常用」的路径**，但代价是重装级改动。

### D. 自研 IddCx 虚拟显示驱动 —— 只补「显示」，不补「会话/输入」

- 依据：本机已有一个可用的第三方虚拟显示（`GameViewer Virtual Display Adapter`，`oem143.inf`，`WUDFRd`），说明这条路在本机驱动层是通的。
- 成本：WDK + UMDF/IddCx 驱动 + 用户态控制程序 + 驱动签名（EV 证书/attestation 提交），人周级；签名与分发是主要成本。
- 风险：高。驱动崩溃影响整机；签名策略、HVCI 兼容、每次系统升级的回归。
- 结论：**单独做没有意义**——多一块屏不会给出第二个光标、第二个会话。它只能作为 B/C 的补充（给远程会话一块「假屏」）。

### 最短路径结论

1. **要立刻可用且零打扰**：走 A（另一台机器/云主机 + RDP）。
2. **必须落在这一台**：走 C（Pro + Hyper-V + 增强会话），预算 ≈ ¥1.4k 起 + 2 小时；B 不达标，D 不解决核心问题。
3. 在这台 Home 机器上，「agent 有自己桌面 + 用户照常用」**当前无解**——缺的是会话，不是桌面。

---

## 5. 边界：什么没测、为什么、下一步

| 未测项 | 原因 | 补测方式 |
|---|---|---|
| 交互会话（WinSta0）里隐藏桌面的光标/像素/UIA | 需要 session 1 进程上下文；本次被明确禁止起 session 1 进程 | 已备好 `evidence-win-l3/session1-handoff.md` + `WinL3Lab.exe desktop s1-lab`：不 SwitchDesktop，只 CreateDesktop + 建窗 + 读回，跑完自毁 |
| `SwitchDesktop` 的真实效果 | 会顶掉用户可见桌面 | 不测；用官方文档 + `OpenInputDesktop` 行为评估 |
| Pro 升级后的实际行为 | 会改本机 SKU、要重启 | 决策后再做，不在实验范围 |
| Home 上第三方 RDP 包装（RDPWrap 之类） | 改 termsrv、破坏签名、每次更新失效 | 不建议；风险远大于收益 |

---

## 6. 清理核验（原文）

```
-- cleanup --
EnumDesktopWindows(cd-lab) after terminate=0
CloseDesktop=True
OpenDesktopW after close=FAIL err=2 (destroyed)
child pid gone
```

plus：`Get-Process WinL3Lab` → 0；远端 `C:\Users\macsmb\AppData\Local\Temp\winl3` 已删除（`Test-Path` → `False`）。

---

## 7. 证据索引（`results/evidence-win-l3/`）

| 文件 | 内容 |
|---|---|
| `WinL3Lab.cs` / `WinL3Lab.exe` / `build.ps1` | 实验程序源码、二进制、编译脚本（csc 4.0.30319） |
| `run-cdlab.txt` / `child-cdlab.log` | §1 隐藏桌面主实验原始输出 |
| `run-def.txt` / `child-def.log` | §1.5 同窗口站 Default 桌面对照 |
| `printwindow0-cdlab.bmp` / `printwindow1-cdlab.bmp` / `bitblt-windowdc-cdlab.bmp` / `screen-cdlab.bmp` | 全黑像素证据 |
| `printwindow0-def.bmp` / `bitblt-windowdc-def.bmp` / `screen-current-def.bmp` | 同窗口站 Default 桌面对照（同样全黑） |
| `uia-cdlab.txt` / `uia-def.txt` | UIA 在隐藏桌面/Default 上的树枚举（0 元素） |
| `uiacross-40764.txt` / `uiacross-65956.txt` | §2 跨会话 UIA 的 HRESULT |
| `probe.txt` | 窗口站/光标/显示器/DWM 基线 |
| `caps1.txt` / `caps2.txt` / `caps3.txt` | §3 家庭版能力与 GameViewer 虚拟显示明细 |
| `desktop-run3.txt` | v1 WinForms 变体（`FromHandle` 跨桌面成功、树仍为 0） |
| `session1-handoff.md` | 待做的 session-1 决定性实验（已备好、未执行） |
