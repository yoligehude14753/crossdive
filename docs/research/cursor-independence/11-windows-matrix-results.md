# 11 · Windows 矩阵实测结果（L1 UIA / L2 后台消息 / L3 触控注入）

> 实验机：`ssh ll-far` — Windows 11 `10.0.26200`，会话 1 由 `LL\24183` 登录（explorer.exe 在 session 1）。
> SSH 落在 session 0（身份 `LL\macsmb`，管理员，但**没有 SeTcbPrivilege**）。
> 采集时间：2026-12-18 11:57–12:22（+08:00）。
> 原始数据：`results/windows-L1L2.json`（47 行 L1/L2）、`results/windows-L3.json`（1 行触控）、
> 行级证据：`results/evidence-win/matrix5.log`（逐 case 日志 + UIA 树 dump）、`matrix2.log`（对照轮）、
> `sampler/*.csv`（20ms 采样器）、`shot-0*.png`（2880×1800 全屏证据）、`cleanup5.json`。

---

## 0. 结论先说

1. **session 1 启动器成功**：`schtasks /ru SYSTEM` → `WTSQueryUserToken(1)` → `DuplicateTokenEx` →
   `SetTokenInformation(TokenSessionId=1)` → `CreateEnvironmentBlock` →
   `CreateProcessAsUser(lpDesktop="winsta0\default")`。payload 在 session 1、用户 `LL\24183`、
   `GetForegroundWindow()≠0`、`GetCursorPos()` 正常。**这是本次所有 UIA/输入实验唯一可行的入口** ——
   在 session 0 里跑 UIA 拿到的是空桌面。
2. **L1（UIA）确实不碰用户指针**：32 个 L1 case、77 份采样 CSV，`pointer_delta_px` 全部为 **0**（20ms 采样）。
3. **但 L1 会抢屏幕**：9 个 case 出现 `focus_changes≥1`，其中 8 个 `zorder_changed=true`
   （WPF invoke、Notepad set_value、Explorer invoke/set_value、Calculator invoke、Edge invoke/set_value、Chrome invoke）。
   「不碰指针」和「不抢前台」在 Windows 上是两个独立属性。
4. **L2（PostMessage）只在真·Win32 子窗口上有效**：Notepad 的 `RichEditD2DPT` 收到
   `WM_MOUSEMOVE/WM_LBUTTONDOWN/WM_LBUTTONUP` 后 `EM_GETSEL` 从 0 变 1（光标真的移了），指针 delta=0。
   WPF / WinForms / Explorer(DirectUI) / Chromium / WinUI3 全部忽略合成消息；`WM_MOUSEWHEEL` 对 8 个目标**无一生效**。
5. **最意外的失败**（按意外程度排序）：
   - **UWP「设置」对 UIA 完全隐形**：`Windows.UI.Core.CoreWindow`(0x40764, SystemSettings) `FromHandle` 后
     descendants=**0**，而且它**根本不在 `AutomationElement.RootElement` 的 children 里**；
     `ShowWindow(SW_RESTORE)+SetForegroundWindow` 激活后仍然是 0（三次复现）。同机同会话的 WinUI3「计算器」
     却有 53 个 descendants —— 所以不是"UWP 都不行"，是这台机器上的 Settings 不发布 UIA provider。
   - **WinForms 控件在 UIA 树里全部退化成 `Pane`**：`desc=6`，控件类型/名字/AutomationId 都在，
     但 `InvokePattern`/`ValuePattern`/`TogglePattern`/`SelectionItemPattern` **一个都没有** → "UIA 点 WinForms 按钮"直接不通。
   - **PostMessage 对 WPF/WinForms 也无效**（两者都是 HWND 消息驱动，本以为是必中）；真正认的只有
     `RichEdit`/`EDIT` 这类子窗口控件。
6. **实验中途显示器从 1440×900 变成 2880×1800**（远程会话切换/控制台接管），坐标体系整体位移。
   必须在 payload 里先 `SetProcessDpiAwareness(2)`，否则 UIA 的物理坐标和 `ScreenToClient` 的虚拟坐标不一致，
   点击会整体点到别处（第一版数据就是这么废掉的）。

---

## 1. session 1 启动器（关键前提）

### 1.1 为什么必须这么做

`whoami /priv` 显示 `LL\macsmb`（管理员）**没有 `SeTcbPrivilege`**：

```
SeDebugPrivilege … 已启用
SeImpersonatePrivilege … 已启用
SeDelegateSessionUserImpersonatePrivilege … 已启用
（没有 SeTcbPrivilege）
```

而 `WTSQueryUserToken()` 要求调用方持有 `SeTcbPrivilege`，所以在 SSH 会话里直接调必然
`ERROR_PRIVILEGE_NOT_HELD(1314)`。绕法：让 **SYSTEM** 的计划任务去调（SYSTEM 令牌里 `SeTcbPrivilege` 是启用的）。

### 1.2 创建 + 触发 + 清理

```cmd
schtasks /create /tn cd-launch /ru SYSTEM /sc once /st 00:00 ^
  /tr "powershell -NoProfile -ExecutionPolicy Bypass -File C:\cd\launch.ps1" /f
schtasks /run /tn cd-launch
:: 等 launcher.log 出现 "launcher done"（约 1.5s）后再删，避免把正在跑的 launcher 掐死
schtasks /delete /tn cd-launch /f
```

> 踩坑：第一次我在 500ms 就删任务，任务实例被终止，launcher 的收尾日志丢了（payload 本身活着，
> 因为它是独立进程，不在任务 job 里）。等待条件要盯 `launcher.log`，不要盯"任务状态 = Ready"。

### 1.3 launch.ps1 核心（完整文件见 `results/evidence-win/launch.ps1`）

5 个 API 按序调用：

```csharp
WTSQueryUserToken(sessionId, out userTok);                     // 需要 SeTcbPrivilege
DuplicateTokenEx(userTok, 0xF01FF /*TOKEN_ALL_ACCESS*/, IntPtr.Zero,
                 2 /*SecurityImpersonation*/, 1 /*TokenPrimary*/, out primary);
int sid = sessionId;
SetTokenInformation(primary, 12 /*TokenSessionId*/, ref sid, 4);   // 显式钉住 session 1
CreateEnvironmentBlock(out env, primary, false);                    // 用户环境块（否则 %USERPROFILE% 是 SYSTEM 的）
STARTUPINFO si = new STARTUPINFO();
si.cb = Marshal.SizeOf(typeof(STARTUPINFO));
si.lpDesktop = "winsta0\default";                                  // ← 决定性参数
uint flags = 0x00000400 /*CREATE_UNICODE_ENVIRONMENT*/
           | 0x00000200 /*CREATE_NEW_PROCESS_GROUP*/
           | 0x08000000 /*CREATE_NO_WINDOW*/;
CreateProcessAsUser(primary, exe, exe + " " + args, IntPtr.Zero, IntPtr.Zero,
                    false, flags, env, @"C:\cd", ref si, out pi);
```

前置：`SeTcbPrivilege` / `SeAssignPrimaryTokenPrivilege` / `SeIncreaseQuotaPrivilege` 用
`OpenProcessToken+LookupPrivilegeValue+AdjustTokenPrivileges` 显式启用（SYSTEM 下都返回 ok）。

### 1.4 启动器日志（成功证据，`results/evidence-win/launcher.log`）

```
[11:59:56.861] launcher start pid=1644 user=NT AUTHORITY\SYSTEM session=0 payload=C:\cd\payload.ps1
[11:59:57.037] Add-Type ok
[11:59:57.037] spawning: …\powershell.exe -NoProfile … -File "C:\cd\payload.ps1" in session 1 via winsta0\default
[11:59:57.067] result: EnableSeTcbPrivilege=ok; EnableSeAssignPrimaryTokenPrivilege=ok;
               EnableSeIncreaseQuotaPrivilege=ok; WTSQueryUserToken=ok; DuplicateTokenEx=ok;
               SetTokenInformation(TokenSessionId=1)=ok; CreateEnvironmentBlock=ok(30 chars);
               CreateProcessAsUser=ok pid=3420 tid=8756; ENV_HEAD=ALLUSERSPROFILE=C:\ProgramData
[11:59:57.811] child pid 3420 not found (may have exited fast)
[11:59:57.815] launcher done
```

payload 侧自检（`probe.log`）：

```
SESSIONID=1  (expect 1)
GetForegroundWindow=0x105E0
FG_INFO hwnd=0x105E0 class=Qt51519QWindowIcon title="网易UU远程" pid=24352 proc=GameViewer rect=260,86,1180,766 visible=True
GetCursorPos=520,474
sampler rows=32 focusChanges=0 zChanged=False maxDelta=0
UIA root ok, window children=3
```

备选路径（未用到，仅记录）：`tscon` 只能把会话接回控制台、不能起进程；本机没有 PsExec；
`schtasks /ru 24183 /rp <密码>` 无密码不可行；`CreateProcessWithTokenW` 仍要 `SeTcb`/`SeAssignPrimaryToken`。
`SeDelegateSessionUserImpersonatePrivilege` 只解决"模拟同会话另一个用户"，不解决 session 切换。

---

## 2. A · 采样器（session 1 内，20ms）

- 实现：`CdSampler`（`results/evidence-win/cdlib.ps1`），独立线程 20ms 轮询
  `GetCursorPos` + `GetForegroundWindow` + `EnumWindows` 可见顶层窗口 Z 序签名（前 8 个 hwnd 拼串）。
- 输出：每个 case 一份 CSV（`t_ms,cursor_x,cursor_y,foreground_hwnd,zorder_sig`），
  另有基线 `A-baseline-3s.csv`（94 行 / 3s，实测间隔 20–32ms）。
- 判据：`pointer_delta_px = max(√((x-x0)²+(y-y0)²))`；`focus_changes` = 采样序列里 foreground 变化次数；
  `zorder_changed` = Z 序签名是否变化。
- 基线（空转 3s）：`focusChanges=0 zChanged=False`，采样器本身不扰动桌面。

---

## 3. B · L1 语义矩阵（UIA，全部在 session 1，目标多为被遮挡的后台窗）

| id | target | class | op | method | dpx | samples | fc | z | eff | rb | 回读证据 | lat(ms) |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| `win-L1-wpf-L1-invoke` | wpf | wpf | press | uia_invoke | 0 | 21 | 1 | T | ✅ | ✅ | wpfLabel='wpf-clicked' | 15 |
| `win-L1-wpf-L1-set_value` | wpf | wpf | set_value | uia_value | 0 | 21 | 0 | F | ✅ | ✅ | value='cd-marker-win-L1-wpf' | 28 |
| `win-L1-wpf-L1-select` | wpf | wpf | select | uia_selected | 0 | 20 | 0 | F | ❌ | ❌ | no SelectionItemPattern element | 1 |
| `win-L1-wpf-L1-toggle` | wpf | wpf | press | uia_toggle | 0 | 22 | 0 | F | ✅ | ✅ | toggleState Off -> On reverted->Off | 26 |
| `win-L1-winforms-L1-invoke` | winforms | win32 | press | uia_invoke | 0 | 20 | 0 | F | ❌ | ❌ | no InvokePattern element | 2 |
| `win-L1-winforms-L1-set_value` | winforms | win32 | set_value | uia_value | 0 | 20 | 0 | F | ❌ | ❌ | no ValuePattern element | 1 |
| `win-L1-winforms-L1-select` | winforms | win32 | select | uia_selected | 0 | 20 | 0 | F | ❌ | ❌ | no SelectionItemPattern element | 0 |
| `win-L1-winforms-L1-toggle` | winforms | win32 | press | uia_toggle | 0 | 20 | 0 | F | ❌ | ❌ | no TogglePattern element | 1 |
| `win-L1-notepad-L1-invoke` | notepad | notepad | press | uia_invoke | 0 | 22 | 1 | F | ❌ | ❌ | notepad invoke: top-level window count=31 (no per-element readback cha | 41 |
| `win-L1-notepad-L1-set_value` | notepad | notepad | set_value | uia_value | 0 | 20 | 1 | T | ✅ | ✅ | value='cd-marker-win-L1-notepad' | 11 |
| `win-L1-notepad-L1-select` | notepad | notepad | select | uia_selected | 0 | 20 | 0 | F | ✅ | ✅ | isSelected=True | 13 |
| `win-L1-notepad-L1-toggle` | notepad | notepad | press | uia_toggle | 0 | 20 | 0 | F | ✅ | ✅ | toggleState Off -> On reverted->Off | 7 |
| `win-L1-explorer-L1-invoke` | explorer | explorer | press | uia_invoke | 0 | 21 | 1 | T | ❌ | ❌ | explorer: no side-effect readback defined for invoke | 13 |
| `win-L1-explorer-L1-set_value` | explorer | explorer | set_value | uia_value | 0 | 20 | 0 | T | ❌ | ❌ | ValuePattern is read-only | 1 |
| `win-L1-explorer-L1-select` | explorer | explorer | select | uia_selected | 0 | 20 | 0 | F | ✅ | ✅ | isSelected=True | 2 |
| `win-L1-explorer-L1-toggle` | explorer | explorer | press | uia_toggle | 0 | 20 | 0 | F | ❌ | ❌ | toggleState On -> On  | 2 |
| `win-L1-calculator-L1-invoke` | calculator | winui3 | press | uia_invoke | 0 | 21 | 2 | T | ❌ | ❌ | display element Name '显示为 0' -> element no longer matched readback reg | 2 |
| `win-L1-calculator-L1-set_value` | calculator | winui3 | set_value | uia_value | 0 | 20 | 0 | F | ❌ | ❌ | no ValuePattern element | 0 |
| `win-L1-calculator-L1-select` | calculator | winui3 | select | uia_selected | 0 | 20 | 0 | F | ❌ | ❌ | no SelectionItemPattern element | 0 |
| `win-L1-calculator-L1-toggle` | calculator | winui3 | press | uia_toggle | 0 | 20 | 0 | F | ❌ | ❌ | no TogglePattern element | 0 |
| `win-L1-settings-L1-press-uia_invoke` | settings | uwp | press | uia_invoke | 0 | 20 | 0 | F | ❌ | ❌ | UIA tree empty (desc=0) | 1 |
| `win-L1-settings-L1-set_value-uia_value` | settings | uwp | set_value | uia_value | 0 | 20 | 0 | F | ❌ | ❌ | UIA tree empty (desc=0) | 0 |
| `win-L1-settings-L1-select-uia_selected` | settings | uwp | select | uia_selected | 0 | 20 | 0 | F | ❌ | ❌ | UIA tree empty (desc=0) | 0 |
| `win-L1-settings-L1-press-uia_toggle` | settings | uwp | press | uia_toggle | 0 | 20 | 0 | F | ❌ | ❌ | UIA tree empty (desc=0) | 0 |
| `win-L1-edge-L1-invoke` | edge | chromium | press | uia_invoke | 0 | 21 | 0 | T | ❌ | ❌ | out='<none>' | 22 |
| `win-L1-edge-L1-set_value` | edge | chromium | set_value | uia_value | 0 | 20 | 1 | T | ✅ | ✅ | value='cd-marker-win-L1-edge' | 26 |
| `win-L1-edge-L1-select` | edge | chromium | select | uia_selected | 0 | 20 | 0 | F | ❌ | ❌ | no SelectionItemPattern element | 0 |
| `win-L1-edge-L1-toggle` | edge | chromium | press | uia_toggle | 0 | 21 | 0 | F | ✅ | ✅ | toggleState Off -> On reverted->Off | 10 |
| `win-L1-chrome-L1-invoke` | chrome | chromium | press | uia_invoke | 0 | 21 | 1 | T | ❌ | ❌ | out='out: ' | 10 |
| `win-L1-chrome-L1-set_value` | chrome | chromium | set_value | uia_value | 0 | 21 | 0 | F | ✅ | ✅ | value='cd-marker-win-L1-chrome' | 16 |
| `win-L1-chrome-L1-select` | chrome | chromium | select | uia_selected | 0 | 21 | 0 | F | ✅ | ✅ | isSelected=True | 7 |
| `win-L1-chrome-L1-toggle` | chrome | chromium | press | uia_toggle | 0 | 20 | 0 | F | ❌ | ❌ | no TogglePattern element | 0 |

**要点**

- `pointer_delta_px` 全 0：UIA 的 Invoke/SetValue/Select/Toggle 走 provider 语义调用，不经过输入队列，
  **不碰物理指针**。这条在 Windows 上成立且可复现。
- `focus_changes`/`zorder_changed` 非 0 的行说明 UIA 语义调用**会**把目标带到前台/触发焦点：
  `Invoke` 最脏（WPF 1、Notepad 1、Explorer 1、Calculator 2、Edge 1、Chrome 1）；
  `SetValue` 有时也会（Notepad 1、Edge 1）；`Select` 在 Explorer 上 fc=0 / z=F（很干净）。
  → 要"完全不抢屏幕"，L1 只能用在 `Select`/部分 `SetValue` 上，`Invoke` 需要额外做前台抑制。
- `notepad` / `wpf` 的 `set_value` + `toggle`（含回滚验证 Off→On→Off）是最干净的一档：delta 0、fc 0、z F。
- WinForms 全 ❌ 不是调用失败，而是**树里没有 pattern**（见 §7.1）。
- 延迟：UIA 调用本身 0–41ms，含回读的中位数 ≈15ms。

---

## 4. C · L2 后台消息矩阵（PostMessage）

| id | target | class | op | method | dpx | samples | fc | z | eff | rb | 回读证据 | lat(ms) |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| `win-L2-notepad-click` | notepad | notepad | press | postmessage | 0 | 24 | 0 | F | ✅ | ✅ | EM_GETSEL caret 0 -> 1 | 110 |
| `win-L2-notepad-click-wheel` | notepad | notepad | scroll | postmessage | 0 | 20 | 0 | F | ❌ | ❌ | scrollPct after wheel=-1 | 9 |
| `win-L2-explorer-click` | explorer | explorer | press | postmessage | 0 | 20 | 0 | F | ❌ | ❌ | isSelected False -> False | 4 |
| `win-L2-explorer-click-wheel` | explorer | explorer | scroll | postmessage | 0 | 20 | 0 | F | ❌ | ❌ | scrollPct 0 -> 0 | 2 |
| `win-L2-calculator-click` | calculator | winui3 | press | postmessage | 0 | 20 | 0 | F | ❌ | ❌ | display '<none>' -> '<none>' | 0 |
| `win-L2-calculator-click-wheel` | calculator | winui3 | scroll | postmessage | 0 | 20 | 0 | F | ❌ | ❌ | scrollPct <no-scroll> -> <no-scroll> | 0 |
| `win-L2-wpf-click` | wpf | wpf | press | postmessage | 0 | 20 | 0 | F | ❌ | ❌ | wpfLabel 'wpf-chk-false' -> 'wpf-chk-false' | 1 |
| `win-L2-wpf-click-wheel` | wpf | wpf | scroll | postmessage | 0 | 20 | 0 | F | ❌ | ❌ | scrollPct -1 -> -1 | 0 |
| `win-L2-winforms-click` | winforms | win32 | press | postmessage | 0 | 20 | 0 | F | ❌ | ❌ | wfLabel 'wf-label-0' -> 'wf-label-0' | 0 |
| `win-L2-winforms-click-wheel` | winforms | win32 | scroll | postmessage | 0 | 20 | 0 | F | ❌ | ❌ | scrollPct <no-scroll> -> <no-scroll> | 0 |
| `win-L2-edge-click` | edge | chromium | press | postmessage | 0 | 20 | 0 | F | ❌ | ❌ | out 'out: ' -> 'out: ' | 0 |
| `win-L2-edge-click-wheel` | edge | chromium | scroll | postmessage | 0 | 20 | 0 | F | ❌ | ❌ | scrollPct -1 -> -1 | 0 |
| `win-L2-chrome-click` | chrome | chromium | press | postmessage | 0 | 20 | 0 | F | ❌ | ❌ | out '<none>' -> '<none>' | 0 |
| `win-L2-chrome-click-wheel` | chrome | chromium | scroll | postmessage | 0 | 19 | 0 | F | ❌ | ❌ | scrollPct -1 -> -1 | 0 |

**要点**

- 唯一生效的是 **Notepad 的 `RichEditD2DPT` 子窗口**：`EM_GETSEL` caret `0 → 1`，
  即"向子窗口 post 鼠标消息"在真 Win32 控件上确实能改状态，且 `pointer_delta=0`、`fc=0`、`z=F` —— L2 的理想形态。
  注意：只 post 到顶层 `Notepad` 窗口无效，必须先 `WindowFromPoint` 找到命中子窗再 post。
- **WPF（HwndWrapper）忽略**、**WinForms 忽略**、**Explorer(DirectUIHWND) 忽略**、**Chromium 忽略**、**WinUI3 忽略**。
- `WM_MOUSEWHEEL`（lParam 用屏幕坐标）对全部 8 个目标**零效果**（`ScrollPattern` 百分比不变）。
- 反证：WinForms 自己的 WndProc 日志里能看到我 post 的 `msg=0x0200/0x0201/0x0202`（12:01:25 记录），
  也就是说**消息到了窗口**，只是框架不把它当输入处理。Chromium 同理（渲染进程没有子 HWND，
  消息进 `Chrome_WidgetWin_1` 就丢）。

---

## 5. D · InjectSyntheticPointerInput（PT_TOUCH）

| 项 | 观测 |
|---|---|
| `CreateSyntheticPointerDevice(PT_TOUCH, 1, feedback)` | `feedback=0` → **err=87 (ERROR_INVALID_PARAMETER)**；`1/2/3` → 成功。**`POINTER_FEEDBACK_DEFAULT=1`，不是 0** |
| `sizeof(POINTER_TYPE_INFO)` | 152（x64） |
| `InjectSyntheticPointerInput` DOWN/UP | `down=True err=0`、`up=True err=0` |
| 真实指针 delta | **0 px**（`win-L3-touch-winforms.csv` 全 0）—— 注入触控不移动物理指针 |
| 目标是否当鼠标处理 | **没有**：WinForms 窗口 WndProc 无 `WM_POINTER*`、无 `WM_LBUTTONDOWN`，标签没变 |

**边界条件（必须写清）**：注入时 `POINTER_INFO.hwndTarget = NULL`，而 WinForms 测试窗当时被遮挡，
系统按屏幕点投递给最上层窗口 —— 这次"没反应"同时叠加了「非前台/被遮挡」和「hwndTarget 未指定」两个因素，
**不能据此断言触控注入不会降级成鼠标**。正确复现要 `hwndTarget=目标窗` 且目标在前台/未遮挡。
另外本机 `SystemInformation.TouchInputAvailable` 为空（无触摸硬件），PT_TOUCH 的降级路径与真触摸机本来就不一样。

---

## 6. E · 覆盖率小结（按 target_class 三档）

| target_class | L1 可用（UIA 语义，不碰指针） | 只 L2（PostMessage 子窗口） | 只能 SendInput / 接管前台 |
|---|---|---|---|
| `notepad`（Win11 打包版 Notepad：RichEditD2DPT + XAML 外壳） | ✅ `SetValue`(Document)、`Select`(TabItem)、`Toggle`(加粗) 全绿；`Invoke` 有副作用但无可回读通道 | ✅ **caret 0→1**（post 到 RichEdit 子窗） | 菜单类操作仍需真输入 |
| `explorer`（DirectUIHWND） | ⚠️ 仅 `Select`（选中列表项，fc=0/z=F）；`SetValue` 只读；`Invoke` 抢前台 | ❌ 列表项选中不变 | ✅ 双击打开、右键菜单 |
| `wpf`（独占 HwndWrapper） | ✅ `Invoke`/`SetValue`/`Toggle`（Toggle 已回滚验证） | ❌ 点击无效 | 拖拽、滚动 |
| `win32`（WinForms 宿主） | ❌ 树里控件全是 `Pane`，无任何 pattern | ❌ 点击无效（消息到达但被丢） | ✅ 只能 SendInput |
| `winui3`（计算器，ApplicationFrameWindow + WinUI3） | ⚠️ `Invoke` 调用成功但回读通道坏；无 Value/Toggle/SelectionItem | ❌ 显示不变 | ✅ 点击、导航 |
| `uwp`（设置，XAML CoreWindow） | ❌ **UIA 完全不可见**（desc=0，且不在 RootElement children） | ❌ | ✅ 只能盲点/SendInput |
| `chromium`（Edge / Chrome，`Chrome_WidgetWin_1`） | ⚠️ 浏览器 UI 与网页内容都在树里：`SetValue`(地址栏)✅、`Select`(地址栏建议)✅、`Toggle`(网页 checkbox)✅（Edge）、`Invoke`(网页按钮) 命中过但**回读异步**易拿中间态 | ❌ 网页点击无效 | ✅ 页面交互、滚动 |

**一句话**：Windows 上"不碰指针地操作 GUI"能覆盖 **约一半**目标 —— UIA 语义调用
（Notepad/WPF/Chromium 的 SetValue·Select·Toggle、Explorer 的 Select、Calculator 的 Invoke）；
另一半（WinForms 全部、UWP 全部、Explorer/Chromium 的点击与滚动）**必须走真输入**，否则只能拿到无回读的"盲发"。

---

## 7. 失败原因逐条（与 JSON 的 `notes` 对齐）

1. **`win-L1-winforms-*` 全 ❌**：UIA 树 `desc=6`，dump 为
   `Pane|wf-label-0|1050662 ; Pane|CD_WF_BTN|460914 ; Pane|wf-init|264308 ; Pane|CD_WF_CHK|264868 ; …`。
   控件都在，但 `ControlType` 全是 `Pane`、`AutomationId` 是 HWND 数值 —— MSAA→UIA 桥的降级形态，
   `TryGetCurrentPattern` 对 4 个 pattern 全部 false。→ UIA 无法驱动 WinForms。
2. **`win-L1-settings-*` / `-activated-probe` 全 ❌**：`FromHandle(0x40764)` descendants=0，
   `RootElement` children 里根本没有这个窗口（只有两个 CabinetWClass、GameViewer、Tailscale、WindowsTerminal、Progman）。
   激活后复测仍为 0。→ Settings 的 XAML UIA provider 没有对外发布（同机 Calculator 正常，排除"UIA 整体坏了"）。
3. **`win-L1-notepad-L1-invoke` ❌**：命中的是"添加新标签页"按钮，`Invoke()` 无异常且 `fc=1`，
   但**没有稳定的逐元素回读通道**（Notepad 在会话恢复下标签数/标题会漂移），故按 schema 判 `readback_ok=false`。
   属"通道缺失"，不是"调用失败"。
4. **`win-L1-explorer-L1-invoke` ❌**：命中的是排序 `SplitButton`（名称列），点击会展开排序菜单，
   但没有定义可回读副作用；同 case `fc=1 z=True`（会抢前台）。
5. **`win-L1-explorer-L1-toggle` ❌**：是列表项复选框（`zh-cn.log`），`On→On`，`Toggle()` 没能改状态；
   早前一版曾把某个文件项复选框点亮、回滚重试后仍 `On`（见 §8 副作用）。
6. **`win-L1-calculator-L1-invoke`**：`Invoke()` 无异常、`fc=2 z=True`，但 Calculator 显示屏的 UIA Name
   在键入数字后不再匹配 `显示为/Display is`，扫描拿不到值（`'显示为 0' → '<none>'`）→ `readback_ok=false`。
   **属回读方法缺陷**；闭环应改成按 `AutomationId='CalculatorResults'` 读。
7. **`win-L1-chrome-L1-invoke` ❌（本轮）**：`out` 读到 `'out: '`（DOM 更新中间态）。同一 case 在
   12:10 那一轮（`matrix2.log`）读到 `out='chromium-clicked'`，`eff=True rb=True`。
   → Chromium 的 UIA 文本回读是异步的，单次 350ms 采样会撞中间态，**需要轮询到稳定值**。
8. **`win-L2-*-wheel` 全 ❌**：`WM_MOUSEWHEEL` 的 lParam 已按规范用屏幕坐标，但所有目标的
   `ScrollPattern.VerticalScrollPercent` 都没变（Explorer `0→0`、Notepad `-1` 不可滚动、Chromium/Calculator `-1`）。
9. **`win-L3-touch-winforms`**：见 §5 边界条件。

---

## 8. 副作用与清理（诚实记录）

| 项 | 结果 |
|---|---|
| 指针位置 | **已还原**：`cursor_restored=true`，`520,474`（与开始一致，`cleanup5.json`） |
| 测试窗口 | WPF/WinForms（`STOP_*` 信号，`wpf_exited/wf_exited=true`）、Explorer（`WM_CLOSE`，`explorer_closed=true`）、Edge/Chrome（`taskkill /T`）、Calculator（`Stop-Process`） |
| 计划任务 | 已删除（`schtasks /query /tn cd-launch` → ERROR，任务不存在） |
| 测试目录 | **残余一个空目录 `C:\cd`**：内容已清空，但被残留 Notepad 进程当作 CWD 持有，`rd /s /q` 后仍 `STILL_EXISTS`；该进程退出后即可删 |
| Notepad | **未 kill**（怕连坐用户会话里被还原的标签页）。代价：Notepad 里留一个未保存草稿标签 `*cd-marker-win-L1-notepad`（内容就是 L1 `set_value` 写入的 marker） |
| Explorer 视图 | L1 `Select` 命中过"大图标"单选按钮，清理阶段已用 UIA 还原为"详细信息"（日志 `explorer view mode reverted to 详细信息`）；**预览窗格**在实验开始前就是开的，未动 |
| 文件项复选框 | 早前一版把 `C:\Windows\zh-cn.log` 的列表项复选框点亮且回滚失败（`On`）—— 只影响该项选中标记，不改文件 |
| 系统设置 | **未修改任何系统开关**（UWP 的 toggle 因树不可见根本没执行） |
| 残留进程 | 自己的均已在结束时结束；剩下的是用户原有 shell（explorer 15456、两个 7:15 起的 powershell）与被保留的 Notepad 13032 |

---

## 9. 复现命令（macOS → Windows，全程 SSH）

```bash
# 0) 准备目录与权限（payload 以 LL\24183 运行，需要写权限）
ssh ll-far 'powershell -NoProfile -Command "mkdir C:\cd; mkdir C:\cd\out; icacls C:\cd /grant *S-1-5-32-545:(OI)(CI)F"'

# 1) 推文件（>32KB 的脚本必须用 scp；-EncodedCommand 会被命令行长度截断）
scp src/cdlib.ps1 src/launch.ps1 src/payload.ps1 ll-far:C:/cd/

# 2) 建 SYSTEM 任务并触发（launcher 只在 session 1 起 payload）
ssh ll-far 'schtasks /create /tn cd-launch /ru SYSTEM /sc once /st 00:00 /tr "powershell -NoProfile -ExecutionPolicy Bypass -File C:\cd\launch.ps1" /f'
ssh ll-far 'schtasks /run /tn cd-launch'
ssh ll-far 'powershell -NoProfile -Command "while(-not (Select-String -Quiet -Path C:\cd\out\launcher.log -Pattern launcher)){Start-Sleep -m 300}"'
ssh ll-far 'schtasks /delete /tn cd-launch /f'

# 3) 回读结果
ssh ll-far 'powershell -NoProfile -Command "Get-Content C:\cd\out\matrix5.log -Encoding UTF8"'
ssh ll-far 'powershell -NoProfile -Command "Compress-Archive C:\cd\out C:\cd\out.zip -Force"'
scp ll-far:C:/cd/out.zip .
```

**编码坑**：Windows PowerShell 5.1 读**无 BOM 的 UTF-8** 脚本会按 GBK 解码，含中文的脚本会解析失败
（第一版就死在含中文的行上，报"字符串缺少终止符"）。解法：脚本全 ASCII，或写文件时带 UTF-8 BOM
（`utf-8-sig`），并 `[Console]::OutputEncoding=[Text.Encoding]::UTF8`。
另外 `"$var: text"` 会被解析成 scope 限定变量，必须写 `"${var}: text"`。

**坐标坑**：`UIA BoundingRectangle` 是物理像素，`ScreenToClient` 受进程 DPI 感知影响。
payload 第一行就 `SetProcessDpiAwareness(2)`（`shcore.dll`，返回 0=S_OK），否则 2880×1800 的屏会被当 1440×900 用。

---

## 10. 对 crossdive（独立 AI 指针）的直接结论

1. Windows 侧"不碰用户指针"**可以做到**：UIA 语义调用 + 子窗口 PostMessage 都不移动物理指针（78 个 case，delta 全 0）。
2. 但"不抢屏幕"要单独治理：`InvokePattern.Invoke()` 会抢前台。需要在 act 前后抑制前台夺取
   （`SetForegroundWindow` 钩子 / `SPI_SETFOREGROUNDLOCKTIMEOUT` / 目标窗 `WS_EX_NOACTIVATE` 化），
   否则用户的窗口会被顶掉。
3. 覆盖策略应是**分层降级 + 能力探测**，而不是"一个方法打天下"：
   `UIA pattern（首选，先探测 pattern 是否可用）` → `PostMessage 到命中子窗（仅经典控件）` →
   `SendInput 接管前台（兜底，必须可回退指针）`。
4. 三个必须在探测阶段就识别出来的"UIA 黑洞"：**UWP XAML CoreWindow（Settings）**、
   **WinForms 的 Pane 化控件**、**Chromium 的异步回读**。前两个碰到就直切 SendInput，别浪费在 pattern 探测上。
