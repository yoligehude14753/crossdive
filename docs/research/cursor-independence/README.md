# 独立 AI 指针 · 研究索引

总纲先看 [`00-独立AI指针-调研与规划-20261218.md`](00-独立AI指针-调研与规划-20261218.md)。

| # | 文件 | 一句话 |
|---|---|---|
| 00 | 调研与规划（总纲） | 三层能力、双平面架构、里程碑、风险、待拍板 3 件事 |
| 01 | CuaDriver 逆向 | SkyLight 私有通道 + no-raise + 焦点守卫 + dotLottie 品牌指针 |
| 02 | macOS 输入通道 | PostToPid 鼠标无效/键盘有效；AX 首选；虚拟 HID 与第二光标均不可能 |
| 03 | Windows 输入通道 | UIA 默认、PostMessage 兜底、SendInput 显式接管、真隔离只能会话级 |
| 04 | 代码集成 | 现状 file:line、`CursorActor` 接口、JSONL IPC、14 文件改造清单 |
| 05 | 同类产品先例 | 42 个链接；真独立只有 VM/独立会话/X11 MPX |
| 06 | 品牌指针规格 | #FF4D2E、热点 (58,58)、`t=clamp(120,90+0.35d,700)`、420ms 波纹 |
| 07 | cua 后台点击实测 | 8/8 生效、指针 0px、前台 0 次；foreground 对照必动指针 |
| 08 | actor PoC 报告 | 自建常驻 actor：0px、0 次前台切换、59.4fps |
| 13 | [Windows 隔离 L3 实测](13-windows-isolation-l3.md) | CreateDesktop 只给无头桌面；跨会话 UIA 0x80040201；Home 缺 RDP/Sandbox/Hyper-V |

资产：`assets/`（SVG 指针、按下态、波纹、preview.html、cua-verify-raw）
PoC：`../../internal/cursor-poc/`（源码 + demo.sh + evidence/）