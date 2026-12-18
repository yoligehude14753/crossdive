# Windows 10/11：AI 鼠标操作与用户真实鼠标互不干扰的机制对比

调研范围：仅微软官方文档（learn.microsoft.com）+ 权威开源实现（RustDesk / FlaUI / pywinauto）。
本机无 Windows，所有结论均为文档级推导，**未做实机验证** —— 标注 `[文档]` 的依据可直接引用，标 `[经验]` 的需在 Windows 机上复核。
抓取时间：2026-12-18。

## 0. 一句话结论表

| 机制 | 动真实光标？ | 抢用户输入？ | 需要什么权限 | 能覆盖什么 |
|---|---|---|---|---|
| SendInput / mouse_event | **是** | **是** | 进程 IL ≥ 目标 IL | 全部（含游戏/自绘） |
| PostMessage WM_MOUSE* | 否 | 否（但目标窗口可能被激活/捕获） | 同/低 IL 的 HWND | 只覆盖「读消息的」控件 |
| UI Automation | 否 | 否 | 低 IL 即可，高 IL 目标要 uiAccess | 标准控件 + 部分浏览器 DOM |
| InjectSyntheticPointerInput | 否（PT_TOUCH/PT_PEN），被降级模拟时会 | 否 | 普通用户 | 触点/笔；无 PT_MOUSE |
| 独立桌面 / 会话 / 沙盒 | 各自有光标 | 否 | 见第 5 节 | 真隔离，但要用户让出屏幕或装驱动 |

## 1. SendInput / mouse_event —— 会移动系统光标，会抢输入

- `SendInput` 把事件「串行插入键盘或鼠标输入流」，且「不会与用户真实的键鼠事件交错」——即与用户共用一个光标、一个输入流，必然互相抢。 `[文档]`
- 受 UIPI 约束：只能向**同等或更低完整性级别**的进程注入；被 UIPI 拦截时返回 0 且 `GetLastError` 不报告原因（难诊断）。 `[文档]`
- `mouse_event` 是同一路径的老 API（`MOUSEEVENTF_ABSOLUTE` 0–65535 归一化屏幕坐标），`SendInput` 是其超集；两者都改真实光标位置，`SetCursorPos` 同理。
- 权威开源实现：[RustDesk](https://github.com/rustdesk/rustdesk) 的远程控制输入走 `enigo` → `SendInput`，因此必须有「隐私模式/虚拟显示器」或独占会话才能不打扰本机用户；FlaUI、pywinauto 的 `mouse` 后端同样落在这里。
- 参考：<https://learn.microsoft.com/en-us/windows/win32/api/winuser/nf-winuser-sendinput>、<https://learn.microsoft.com/en-us/windows/win32/api/winuser/nf-winuser-mouse_event>

```c
// 绝对坐标移动 + 左键单击：真实光标会被搬走，用户正在拖动的东西会中断
INPUT in[3] = {0};
in[0].type = INPUT_MOUSE;
in[0].mi.dwFlags = MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK;
in[0].mi.dx = (LONG)(x * 65535.0 / (GetSystemMetrics(SM_CXVIRTUALSCREEN) - 1));
in[0].mi.dy = (LONG)(y * 65535.0 / (GetSystemMetrics(SM_CYVIRTUALSCREEN) - 1));
in[1].type = INPUT_MOUSE; in[1].mi.dwFlags = MOUSEEVENTF_LEFTDOWN;
in[2].type = INPUT_MOUSE; in[2].mi.dwFlags = MOUSEEVENTF_LEFTUP;
SendInput(3, in, sizeof(INPUT));   // 与用户输入争用同一流
```

## 2. PostMessage / SendMessage 投递 WM_MOUSEMOVE / WM_LBUTTON* / WM_MOUSEWHEEL

**谁认（实践共识，需实机复核）：**
- Win32 原生控件、MFC：认。`WM_MOUSEMOVE` 的 lParam 是**客户区坐标**，wParam 是键/键位标志（`MK_LBUTTON`）。
- WinForms：基本认（`Control.WndProc` 转发，`OnMouseMove` 由 lParam 得出）；但 hover/`TrackMouseEvent`、拖拽、`Capture` 逻辑会失效。
- WPF：认度中等——WPF 的 HwndMouseInputProvider 处理 `WM_MOUSE*` 并用 lParam 做命中测试，但 `Mouse.DirectlyOver`、拖拽、`IsMouseOver` 依赖真实光标位置与 capture，容易出现「视觉不跟手」。
- Chromium/Electron/浏览器：**经常不认**。Chromium 的 `HWNDMessageHandler` 依赖真实 capture、`GetCursorPos`、以及 pointer 事件路径；PostMessage 造的 `WM_LBUTTONDOWN` 常被吞掉或只触发 hover。`[经验]`
- WinUI 3 / UWP(XAML)：**基本不认**。输入主路径是 `WM_POINTER`（`PointerPressed/Moved`），`WM_MOUSE*` 只在指针未命中时作兼容回落，Post 的消息缺 `POINTER_INFO` 上下文，通常被丢弃。`[经验]`

**硬要求与常见坑：**
- `WM_MOUSEWHEEL` 的 lParam 是**屏幕坐标**（不是客户区），delta 在 `HIWORD(wParam)`；滚轮还要 `SetFocus` 到目标窗口，否则滚动的是焦点窗口。
- 键盘类消息必须目标窗口有焦点（`SetForegroundWindow` 受限，前台锁）。
- 跨进程受 UIPI：只能向**同等或更低 IL** 的队列投递，高 IL 目标返回 0 / `ERROR_ACCESS_DENIED(5)`；`ChangeWindowMessageFilterEx` 只对白名单消息（如 `WM_COPYDATA`）有效且通常要管理员。 `[文档]`
- 浏览器的真正输入目标是子 HWND（渲染进程窗口），要投到正确的子窗口；Per-Monitor DPI 下 lParam 是**物理客户区像素**，与 DPI 感知不一致会点偏。
- 拖拽必须自己发 DOWN → 若干 MOVE → UP，且目标内部 `SetCapture` 绑定的是真实光标所在窗口，跨窗口拖拽几乎必然失败。`[经验]`

```cpp
// 客户区坐标点击：不动光标，但目标若不读消息就完全无效
LPARAM pt = MAKELPARAM(cx, cy);                 // 客户区像素
PostMessage(hwnd, WM_MOUSEMOVE,   0,        pt);
PostMessage(hwnd, WM_LBUTTONDOWN, MK_LBUTTON, pt);
PostMessage(hwnd, WM_LBUTTONUP,   0,        pt);
// 滚轮：屏幕坐标 + 焦点
PostMessage(hwnd, WM_MOUSEWHEEL, MAKEWPARAM(0, -WHEEL_DELTA),
            MAKELPARAM(screenX, screenY));
```

参考：<https://learn.microsoft.com/en-us/windows/win32/api/winuser/nf-winuser-postmessagew>、<https://learn.microsoft.com/en-us/windows/win32/inputdev/wm-mousemove>

## 3. UI Automation（语义操作，最省事的「不抢鼠标」层）

- 用 `InvokePattern`（按钮，语义=「单次无歧义动作」）、`ValuePattern`、`SelectionItemPattern`、`TogglePattern`、`ExpandCollapsePattern` + `SetFocus` 组合，完全不产生鼠标事件，光标不动。 `[文档]`
- 覆盖率：系统标准控件（Win32/WinForms/UIA 代理）、WPF、Office、Chromium/Edge/Electron（按需开启无障碍树后暴露 DOM 语义，Node 级 Invoke 可用）、Firefox 较好。 [FlaUI](https://github.com/FlaUI/FlaUI) 与 [pywinauto](https://github.com/pywinauto/pywinauto)（uia 后端）就是这条路的成熟封装。
- **失效场景**：自绘/Canvas/游戏/DirectX 表面无 UIA 树；`Invoke` 只对声明了该模式的控件有效，很多自定义列表项只有 `LegacyIAccessible`；UIA 客户端是低 IL，操作**高 IL（管理员）窗口**被 UIPI 挡住（需 `uiAccess="true"` + 签名 + Program Files 安装）；跨进程浏览器要求目标窗口已激活无障碍，冷启动时有延迟/超时；无法表达 hover、右键菜单、按住拖拽、坐标级物理操作。`[经验]`
- 参考：<https://learn.microsoft.com/en-us/windows/win32/api/uiautomationclient/nn-uiautomationclient-iuiautomationinvokepattern>、<https://learn.microsoft.com/en-us/windows/win32/winauto/entry-uiauto-win32>

```csharp
// FlaUI：语义点击，不动光标
using var app = FlaUI.Core.Application.Attach(pid);
using var automation = new FlaUI.UIA3.UIA3Automation();
var win = app.GetMainWindow(automation);
var btn = win.FindFirstDescendant(cf => cf.ByAutomationId("submit"));
btn.Patterns.Invoke.Pattern.Invoke();          // 无鼠标事件
var edit = win.FindFirstDescendant(cf => cf.ByControlType(FlaUI.Core.Definitions.ControlType.Edit));
edit.Patterns.Value.Pattern.SetValue("hello"); // 免键入
edit.Focus();                                  // UIA SetFocus
```

## 4. InjectSyntheticPointerInput —— 只有 TOUCH / PEN，没有 PT_MOUSE

- `CreateSyntheticPointerDevice` 的 `pointerType` **必须是 `PT_TOUCH` 或 `PT_PEN`**；`InjectSyntheticPointerInput` 的 `count` 上限 `MAX_TOUCH_COUNT`（触控可多点），笔只能是 1 个接触点。**API 层面不存在「合成鼠标设备」**，想造鼠标只能回到 `SendInput`（动真实光标）。 `[文档]`
- 权限：`user32.dll` 的普通用户态 API，**不需要 UIAccess、不需要驱动签名、不需要管理员**；Win10 1809+ 起可用。 `[文档]`
- 触点注入产生 `WM_POINTER`/`WM_TOUCH` 消息，坐标是**虚拟屏幕**绝对像素；对支持多点的应用，这确实算「第二个接触点」，可与用户真实手指/鼠标并存，光标不动 —— 这是 Windows 上唯一「原生支持的第二个输入指针」。
- **关键坑**：对不处理 `WM_POINTER` 的传统应用，系统会把 touch/pen **提升（promotion）为鼠标消息**，此时光标会被移动、用户指针被抢。所以「用 touch 注入替代鼠标」只在指针感知（pointer-aware）目标里安全。`[经验]`
- 为什么没有独立光标：Windows 的鼠标是**单一系统光标**——`SendInput` 文档明确事件进入「the keyboard or mouse input stream」（全系统一条流），而指针注入 API 又排除了 `PT_MOUSE`；`GetCursorPos/SetCursorPos` 全局只有一个位置。多点能力被限定在 touch/pen 的 `POINTER_INFO.pointerId` 上。 `[文档]`

```c
HSYNTHETICPOINTERDEVICE dev =
    CreateSyntheticPointerDevice(PT_TOUCH, 2, POINTER_FEEDBACK_DEFAULT); // 不能传 PT_MOUSE
POINTER_TYPE_INFO ti = {0};
ti.type = PT_TOUCH;
ti.touchInfo.pointerInfo.pointerType = PT_TOUCH;
ti.touchInfo.pointerInfo.pointerFlags = POINTER_FLAG_DOWN | POINTER_FLAG_INRANGE | POINTER_FLAG_INCONTACT;
ti.touchInfo.pointerInfo.ptPixelLocation.x = x;   // 虚拟屏幕坐标
ti.touchInfo.pointerInfo.ptPixelLocation.y = y;
InjectSyntheticPointerInput(dev, &ti, 1);         // 光标不动；传统应用会被降级成鼠标
```

参考：<https://learn.microsoft.com/en-us/windows/win32/api/winuser/nf-winuser-createsyntheticpointerdevice>、<https://learn.microsoft.com/en-us/windows/win32/api/winuser/nf-winuser-injectsyntheticpointerinput>、<https://learn.microsoft.com/en-us/windows/win32/api/winuser/ns-winuser-pointer_info>

## 5. 隔离路径：谁能让 agent 有自己的指针和桌面

| 路径 | 是否独立指针 | 用户能否同时用自己桌面 | 代价 |
|---|---|---|---|
| `CreateDesktop` 新桌面 | 否（同输入流，且注入仍打到活动桌面） | 是，但 agent 窗口不在用户桌面可见 | 免费；要 `SwitchDesktop` 才能真交互，等于把用户踢出屏幕；跨桌面窗口无法被用户看见 |
| RDP 会话（独立 session） | **是** | **是**（用户本地继续用） | 需另一客户端/机器或本机 loopback RDP（不受支持）、Pro/Enterprise 授权、会话数限制；本机自连会锁本地会话 |
| IddCx 虚拟显示器 | 否（共享同一光标/输入流） | 是 | **需签名的 UMDF 驱动安装**（管理员 + 测试签名或 EV 证书/WHQL）；只加一块屏，不给独立指针；常与 RDP/隐私模式配合（RustDesk 隐私模式思路） |
| Windows Sandbox | **是**（独立 Windows 实例） | 是 | Pro/Enterprise/Education、需启用虚拟化；完全隔离=看不到也碰不到用户的真实应用与数据，只能靠映射文件夹交换文件 |
| 微软 Agent Workspace（Insider 实验特性，2025-11 起在 Dev/Beta 通道测试） | **是**（独立 Windows 会话 + 独立桌面 + 独立用户账户，agent 后台跑） | 是 | 仅 Insider 预览、非 GA、无稳定 API 承诺、隐私面（可读用户个人文件夹）仍有争议 |

- `CreateDesktop` 文档只保证「创建桌面并绑定线程」，桌面堆默认每桌面 3072 KB（`SharedSection`），并且 input 只发给**活动桌面** → 想真隔离必须切换桌面。 `[文档]`
- IDD：`IddCx` 是 UMDF 用户态驱动、跑在 Session 0，只负责「报显示器+收桌面图像」，**不提供第二套输入**。 `[文档]`
- Agent Workspace 目前只有 Microsoft Events 的 BRK344 与 Insider 发布说明级信息，微软 learn.microsoft.com 尚无开发者文档页（这也是它现在不能作为产品依赖的原因）：<https://www.youtube.com/watch?v=KNA-o3oSxnA>、<https://blogs.windows.com/windows-insider/feed/>

参考：<https://learn.microsoft.com/en-us/windows/win32/api/winuser/nf-winuser-createdesktopw>、<https://learn.microsoft.com/en-us/windows-hardware/drivers/display/indirect-display-driver-model-overview>、<https://learn.microsoft.com/en-us/windows/security/application-security/application-isolation/windows-sandbox/windows-sandbox-overview>

## 6. 结论（≤200 字）

Windows 上「不抢用户鼠标」现实可分三层：

1. **语义层（推荐默认）**：UIA + 窗口消息。零安装、零权限、光标不动；代价是覆盖不全（自绘/游戏/Canvas/部分浏览器失败），且只能做「语义动作」，做不了坐标级拖拽与 hover。
2. **后台消息层**：PostMessage 到 HWND。仍是零成本，但目标程序选择性忽略，浏览器/Electron/WinUI3 大多不认，只适合自家或纯 Win32 目标。
3. **独立会话层（真隔离）**：RDP 会话 > Windows Sandbox > IddCx+隐私模式 > CreateDesktop。只有会话级隔离能给 agent 自己的指针；代价是额外授权/驱动签名/管理员，或让用户放弃「同一个桌面」这件事（Agent Workspace 将来最理想，但仍是 Insider 实验特性）。

对产品：默认走 UIA，失败回落 SendInput 并**显式接管光标**（提示用户），隔离能力作为企业/Pro 版增值项。
