# Session-1 隐藏桌面决定性实验（已备好，未执行）

`WinL3Lab.exe desktop <deskName>` 现在会自动「先 OpenDesktop，失败则 CreateDesktop」，结束时销毁桌面。
在 **session 1**（交互会话，winsta = WinSta0）里跑一次，就能回答 session 0 无法回答的三件事：
独立光标是否存在、隐藏桌面能否被 DWM 合成/截图、UIA 是否能看到隐藏桌面的窗口。

## 前置
- 该 exe 已存在于 `C:\Users\macsmb\AppData\Local\Temp\winl3\WinL3Lab.exe`（或把它和 .cs 一起拷到别处重编译）。
- 必须在 session 1 的进程上下文里运行（例如 win-matrix 的 UIA 客户端同会话 shell）。
  **不要在 session 0 的 SSH 里跑**（那里是 Service-0x0-* winsta，结果已记录在 13 号文档）。

## 命令
```powershell
C:\Users\macsmb\AppData\Local\Temp\winl3\WinL3Lab.exe desktop s1-lab
# 产物: %LOCALAPPDATA%\Temp\winl3\run-s1-lab.log, child-s1-lab.log,
#       printwindow0-s1-lab.bmp, screen-s1-lab.bmp, uia-s1-lab.txt
```

## 安全边界（脚本本身已满足）
- 全程 **不调用 SwitchDesktop**：新桌面永远不是输入桌面，用户可见桌面不变、不锁屏。
- 子进程窗口建在 s1-lab 上，`CreateWindowEx` 之后只做 PostMessage / PrintWindow，不做 SetForegroundWindow。
- 结束：`TerminateProcess` + `CloseDesktop`（销毁桌面），脚本已核验 `OpenDesktop` 复查返回 err=2。
- 唯一副作用：在 WinSta0 里多出一个临时桌面对象（约 1 个 USER 对象 + 一个短命进程）。

## 预期判读
| 观测点 | 若 session 0 的结论可外推到交互会话 | 若交互会话另有行为（更可能） |
|---|---|---|
| `GetCursorPos` on s1-lab | err=1459 | 成功，返回独立坐标 |
| `PrintWindow(flags=0)` 像素 | 全 0 | 有真实像素（窗口自绘 20,20,30 背景） |
| `uia_window_count` | 0 | ≥1（本窗口） |
| `GetForegroundWindow` | 0x0 | 仍是用户前台窗口（不抢焦点） |
