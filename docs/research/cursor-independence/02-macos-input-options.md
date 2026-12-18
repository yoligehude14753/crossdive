# 02 · macOS 输入通道全景：AI 的指针操作怎样与用户的鼠标互不干扰

> 实测环境：**macOS 26.5.1 (25F80) / Darwin 25.5.0 / arm64 (T8132)**，单显示器 1470×956@2x，Command Line Tools 16.0.0（SDK `MacOSX15.2`，**未装 Xcode**）。
> TCC 状态：`post=1 listen=1 axTrusted=1 screenCapture=1`（继承自父进程的 responsible-process 授权）。
> 实验边界：所有注入目标都是**自己编译、自己启动**的 `/tmp/idx/testapp`（AppKit，`NSApplicationActivationPolicyAccessory`，`orderFrontRegardless` 显示、**从不 activate**）；全程未移动用户真实指针、未抢焦点、未点击任何用户 app。用户当时正在用 Chrome/Finder，前台进程在我们每次注入后都保持不变。

---

## 0. 结论先行

| # | 机制 | 一句话结论 |
|---|---|---|
| 1 | `CGEventPostToPid` 鼠标 | **macOS 26 上彻底无效**。事件确实进入目标进程事件流（按 pid tap 看得到），AppKit 也确实把它 dequeue 出来了，但 `NSEvent.windowNumber == 0`，`-[NSWindow sendEvent:]` 0 次调用 → 点击/悬停/拖拽全部丢弃。不是"坐标问题"，不是"激活问题"，是**窗口归属无法伪造**。 |
| 1b | `CGEventPostToPid` 键盘 | **完全可用**。字符直接落到**非激活** app 的第一响应者（实测把 `hello-from-posttopid` 打进后台 app 的 `NSTextField`），前台 app 不变。 |
| 2 | AX（Accessibility） | **首选通道**。`AXPress` / `AXSetValue` / `AXFocused` 全部成功且零焦点影响；盲区是**没有 AX 元素的视图**（自绘/canvas/裸 `NSView`：实测 `AXUIElementCopyElementAtPosition` 只能返回到 `AXWindow`）。 |
| 3 | 虚拟 HID 指针 | **不可用，且方向本身错**。`IOHIDUserDeviceCreateWithProperties` 无 entitlement 返回 `NULL`；自签塞入 `com.apple.developer.hid.virtual.device` 后进程被 AMFI **`Killed: 9`**。即使拿到 entitlement，虚拟鼠标也是**同一个系统指针**，不是第二个指针。 |
| 4 | 视觉层"第二光标" | **完全可行，且零权限**。`NSWindow.level=1000` 的覆盖层在 `CGWindowList` 里排 index 1（最前）；窗口自己移动 4 个位置，真实指针纹丝不动。**不污染自家截图**：`sharingType = NSWindowSharingNone` 让 ScreenCaptureKit 抓到的像素里覆盖层消失（红通道 234 → 15），`screencapture -l` 也直接失败。 |
| 5 | 隔离层 | `CGVirtualDisplay` 只有私有 ObjC 类、无公开头文件/符号 → SPI；即便造出虚拟显示器，**光标仍然只有一个**。第二个 WindowServer 会话无公开 API（`SLSNewConnection` 存在但属私有且需登录级权限）。 |
| 6 | 冲突仲裁 | 只要走"真实指针"路线就必须有仲裁；`CGEventPostToPid` 路线的好处是**天然不进入全局事件流**（打了 tag 的注入事件在全局 tap 里 0 命中），对用户完全隐形。 |
| ★ | **"真正独立指针"可不可能** | **不可能**。macOS 只有一个由 WindowServer 拥有的硬件光标；没有任何公开/私有 API 能创建第二指针、按 app 分配指针或让指针"分身"。可行的只有两种语义替代：**绕过指针（AX）** 或 **视觉模拟指针（overlay）**。详见 §4。 |

---

## a) 机制对比矩阵

### a.1 总表

| 机制 | 抢指针? | 抢焦点? | 覆盖率 | 权限 / entitlement | 公证 & 上架风险 | 实现成本 | 本机实测 |
|---|---|---|---|---|---|---|---|
| `CGEventPostToPid` **鼠标** | 否 | 否 | **0%**（AppKit 全丢） | Accessibility（post events） | 低（公开 API） | 极低 | ✅ 失败，见 b.1 |
| `CGEventPostToPid` **键盘** | 否 | 否 | 高（需目标有第一响应者） | Accessibility | 低 | 极低 | ✅ 成功，见 b.2 |
| `SLEventPostToPid`（SkyLight 私有） | 否 | 否 | **0%**（单独用无效，window 归属仍为 0） | Accessibility + 私有符号 | 中（CuaDriver 已公证在用，但 App Store 必拒、随版本漂移） | 中 | ✅ 失败，见 b.3 |
| `SLPSPostEventRecordTo` + no-raise | 否（z-order 不抬升） | **是**（目标窗口变 AppKit-key） | 未知（需完整 EventRecord） | Accessibility + 私有符号 | 同上，更高 | 高 | ⛔ 未做（见 §5.3 后续实验） |
| AX 动作/属性（`AXPress`/`AXValue`/`AXSelected`） | 否 | 否 | 中高（原生控件 ~高；自绘/canvas 0） | Accessibility | 低-中（App Store 对"操控其他 app"审查严格） | 低 | ✅ 成功，见 b.4 |
| AX 聚焦元素 + 键盘 unicode | 否 | 否 | 中（需 AX 可聚焦元素） | Accessibility | 同上 | 低 | ✅ 成功，见 b.2 |
| `CGWarpMouseCursorPosition` + `CGEventPost`（HID tap） | **是** | 视情况 | 100%（像素级） | Accessibility | 低 | 低 | ⛔ 未做（会动用户指针，禁止） |
| `IOHIDUserDevice` 虚拟鼠标 | **是**（同一指针） | 否 | 100%（像素级） | `com.apple.developer.hid.virtual.device`（Apple 审批） | **极高**（受限 entitlement + 需 DriverKit/审批） | 高 | ✅ 被拒 + `Killed: 9`，见 b.5 |
| DriverKit HID 虚拟设备 | **是**（同一指针） | 否 | 100% | `com.apple.developer.driverkit.family.hid.device` + `hid.virtual.device`，需 Xcode + 系统扩展 | **极高**（App Store 基本无望，需用户批准系统扩展） | 很高 | ⛔ 无法（本机无 Xcode/DriverKit SDK） |
| 覆盖层窗口（"第二光标"） | 否 | 否 | 视觉 100%，操作 0% | 无 | 低（自家窗口） | 低 | ✅ 成功，见 b.6 |
| `CGVirtualDisplay` | 否 | 否 | — | 私有 SPI | 高 | 高 | ✅ 仅符号存在，见 b.7 |

### a.2 代码片段（全部为本机编译通过并跑过的版本，源码在 `/tmp/idx/src/`）

**① `CGEventPostToPid` 投递（鼠标 + 键盘）**

```objc
CGEventSourceRef src = CGEventSourceCreate(kCGEventSourceStateHIDSystemState);

// 鼠标：坐标是【全局显示坐标】，原点在左上、y 向下；与 AppKit 的 bottom-left 坐标系相反
CGPoint p = CGPointMake(240, 691);                        // 全局屏幕点
CGEventRef mv = CGEventCreateMouseEvent(src, kCGEventMouseMoved, p, kCGMouseButtonLeft);
CGEventSetIntegerValueField(mv, kCGMouseEventWindowUnderMousePointer, winNum);              // 91
CGEventSetIntegerValueField(mv, kCGMouseEventWindowUnderMousePointerThatCanHandleThisEvent, winNum); // 92
CGEventPostToPid(targetPid, mv);                          // ← AppKit 侧 windowNumber 仍为 0，被丢弃
CFRelease(mv);

// 键盘：不设 keycode 也能靠 unicode string 走通
unichar c = 'h';
CGEventRef kd = CGEventCreateKeyboardEvent(src, 0, true);
CGEventKeyboardSetUnicodeString(kd, 1, &c);
CGEventPostToPid(targetPid, kd);                          // ← 成功落到非激活 app 的第一响应者
CFRelease(kd);
```

**② 观测器：确认事件到没到（按 pid 的事件 tap）**

```objc
CFMachPortRef tap = CGEventTapCreateForPid(pid, kCGHeadInsertEventTap, kCGEventTapOptionListenOnly,
        CGEventMaskBit(kCGEventMouseMoved)|CGEventMaskBit(kCGEventLeftMouseDown)|CGEventMaskBit(kCGEventLeftMouseUp),
        cb, NULL);   // 需要 Accessibility 权限；返回 NULL = 无权限
```
> 原文注释也印证了它的定位：*"Events routed to individual applications may be tapped using another function."*

**③ 观测器：AppKit 到底丢在哪一步（swizzle 自己的取事件入口）**

```objc
Method m = class_getInstanceMethod([NSApplication class],
             @selector(nextEventMatchingMask:untilDate:inMode:dequeue:));
IMP orig = method_getImplementation(m);
method_setImplementation(m, imp_implementationWithBlock(^NSEvent *(id self, NSEventMask mask, NSDate *u,
                                                                  NSRunLoopMode mode, BOOL deq) {
    NSEvent *e = ((id(*)(id,SEL,NSEventMask,NSDate*,NSRunLoopMode,BOOL))orig)(
                    self, @selector(nextEventMatchingMask:untilDate:inMode:dequeue:), mask, u, mode, deq);
    if (e) L(@"[DEQUEUE] type=%ld winNum=%ld", (long)e.type, (long)e.windowNumber);  // ← 关键字段
    return e;
}));
```

**④ AX 通道**

```objc
AXUIElementRef app = AXUIElementCreateApplication(pid);

// 动作
AXUIElementRef btn = /* 从 kAXChildrenAttribute 递归找 kAXButtonRole + title */;
AXUIElementPerformAction(btn, kAXPressAction);                    // → 目标 app 的 action 触发

// 属性写（文本类有效，开关类无效，见 b.4）
AXUIElementSetAttributeValue(textField, kAXValueAttribute, CFSTR("AX-SET-VALUE"));
AXUIElementSetAttributeValue(textField, kAXFocusedAttribute, kCFBooleanTrue);

// 命中测试：拿坐标处的元素（自绘区域只会返回到 AXWindow）
AXUIElementRef hit = NULL;
AXUIElementCopyElementAtPosition(app, 240, 691, &hit);
```

**⑤ 覆盖层"第二光标"（零权限、不进自家截图）**

```objc
NSWindow *w = [[NSWindow alloc] initWithContentRect:rect styleMask:NSWindowStyleMaskBorderless
                                           backing:NSBackingStoreBuffered defer:NO];
w.opaque = YES;
w.backgroundColor = [NSColor redColor];
w.ignoresMouseEvents = YES;                                   // 点击穿透，事件交给下层 app
w.level = CGWindowLevelForKey(kCGScreenSaverWindowLevelKey);  // =1000，压过普通窗口/全屏
w.collectionBehavior = NSWindowCollectionBehaviorCanJoinAllSpaces      // 跨 Space
                     | NSWindowCollectionBehaviorFullScreenAuxiliary   // 全屏 app 之上
                     | NSWindowCollectionBehaviorStationary            // 切 Space 不跟着动
                     | NSWindowCollectionBehaviorIgnoresCycle
                     | NSWindowCollectionBehaviorTransient;
w.sharingType = NSWindowSharingNone;   // ← 让 ScreenCaptureKit / screencapture 拍不到它
[w orderFrontRegardless];              // 不用 activate，不抢焦点
```

**⑥ 虚拟 HID（无 entitlement 时的真实返回）**

```objc
NSDictionary *props = @{
  [NSString stringWithUTF8String:kIOHIDReportDescriptorKey] : mouseReportDescriptor,  // 必填
  [NSString stringWithUTF8String:kIOHIDProductKey] : @"IDX virtual mouse probe",
};
IOHIDUserDeviceRef dev = IOHIDUserDeviceCreateWithProperties(kCFAllocatorDefault,
                            (__bridge CFDictionaryRef)props, 0);
// → NULL。头文件注释写得很清楚：
//   "In order to create the device, the entitlement
//    "com.apple.developer.hid.virtual.device" is required to validate the source of the device."
```

---

## b) 实测记录（命令 / 代码 / 真实输出 / 失败原因）

### b.0 受测目标

`/tmp/idx/testapp`（源码 `src/mousepad_test.m`，`clang -fobjc-arc -fmodules -framework Cocoa -framework ApplicationServices`）：

- 窗口 360×288 @ (60,90)，`level=0`，`NSApplicationActivationPolicyAccessory`，`orderFrontRegardless`（**不 activate**）；
- 内容：`Pad`（自绘 `NSView`，装 `NSTrackingArea` = mouseEntered/Exited + mouseMoved + `ActiveAlways` + `InVisibleRect`，options=`0x283`）+ `NSButton`(AXButton) + `NSButton`(AXCheck, switch) + `NSTextField`；
- 三套观测器：`[NSEvent addLocalMonitorForEventsMatchingMask:]`、`NSWindow sendEvent:` 覆写、`nextEventMatchingMask:` swizzle；
- 信号钩子：`SIGHUP` = `makeKeyWindow`，`SIGUSR1` = `makeFirstResponder:textfield`，`SIGUSR2` = dump 文本框内容。

启动日志：

```
--- v2 start pid=5042 ---
[SWIZZLE] nextEventMatchingMask instrumented
[WIN] number=10748 frame={{60, 90}, {360, 288}} active=0
[TA] installed 0x283
```

### b.1 `CGEventPostToPid` 鼠标：进了进程，死在窗口归属

投递（`./poster2 5042 click 1`，wf=1 表示设置 field 91/92 = 10748）：

```
[post] mouseMoved        cursorBefore=(613.0,556.0) cursorAfter=(613.0,556.0) cursorMoved=NO
[post] leftMouseDown     cursorBefore=(613.0,556.0) cursorAfter=(679.4,386.7) cursorMoved=yes(USER)
[post] leftMouseUp       cursorBefore=(679.4,386.7) cursorAfter=(679.4,386.7) cursorMoved=NO
```
> 唯一一次位移是用户自己动鼠标（前后两点不连续、也不等于注入点）。**注入本身从未移动系统指针。**

同一步骤，按 pid 的 tap（`./tappid 5042 3`）：

```
[TAP-PID] type=5   loc=(240.0,691.0) win=10748 flags=0x0 userData=0x0
[TAP-PID] type=1   loc=(240.0,691.0) win=10748 flags=0x0 userData=0x0
[TAP-PID] type=2   loc=(240.0,691.0) win=10748 flags=0x0 userData=0x0
```
→ **事件确实被投递进目标进程的事件流**，坐标和窗口号都在。

而目标 app 内部的观测链：

```
[DEQUEUE] type=5 winNum=0 loc=(240.0,265.0)     ← 被 AppKit 取出来了
[DEQUEUE] type=1 winNum=0 loc=(240.0,265.0)     ← 但 windowNumber = 0
[DEQUEUE] type=2 winNum=0 loc=(240.0,265.0)
（[WIN-SEND] type=1 出现 0 次；[PAD] down/up/moved/entered 出现 0 次）
```

**失败原因（定位到具体一步）**：WindowServer 给真实鼠标事件打上的"窗口归属"无法由 CGEvent 字段伪造。`kCGMouseEventWindowUnderMousePointer`(91) / `…ThatCanHandleThisEvent`(92) 在 tap 里读得到，但 AppKit 构造 `NSEvent` 时 windowNumber 仍是 0，于是 `-[NSApplication sendEvent:]` 找不到目标窗口，静默丢弃。

五个变体逐一验证（`./postvar <pid> <winnum> <variant>`）：

| variant | source state | 额外字段 | 结果 |
|---|---|---|---|
| 0 | HIDSystem | 91+92 | `winNum=0` |
| 1 | Private | 91+92 | `winNum=0` |
| 2 | Combined | 91+92 | `winNum=0` |
| 3 | — | 91+92 + `kCGEventSourceUnixProcessID` | `winNum=0` |
| 4 | — | 91+92 + pid + `kCGMouseEventNumber` | `winNum=0` |
| — | 改走 `SLEventPostToPid` | 91+92 | `winNum=0` |

> 顺带否掉一个常见猜测：**不是"app 没激活"**。同一次注入里，键盘事件的 windowNumber 是 10748（AppKit 自己填的、指向 key/main window），鼠标事件是 0——同一个非激活 app，键盘能进窗口、鼠标进不了。也就是说问题在"鼠标窗口归属"这一层，而不是激活状态。
> 外部独立复现：[browser-use/macos-harness#6](https://github.com/browser-use/macos-harness/issues/6)（macOS 26.6.1）——`mac.click()` 发 `CGEventPostToPid`，原生 app 点击全部无效，**即使目标 app 已经是 frontmost**；同一元素 `AXPress` 正常；`CGWarpMouseCursorPosition` 挪到目标点再点也无效。

**连带结论**：hover 不触发（tracking area 从未收到 `entered/moved`）、拖拽不可行（`down` 都到不了 `sendEvent`）、"与用户同时操作同一 app"无从谈起（连单方面操作都不成立）。

### b.2 `CGEventPostToPid` 键盘 + AX 聚焦：后台 app 完整打字链

```
[SIGUSR1] → [FOCUS] makeFirstResponder:textfield ok=1 isKey=0 active=0 frontmost=648(访达)
./poster2 5042 key-unicode 0
[TEXTFIELD] value='hello-from-posttopid'
```
- `[WIN-SEND] type=10/11 winNum=10748` 逐字符出现，`[LOCAL-MON] chars='h'…` 正常；
- **app 全程 `active=0`，前台一直是用户自己的 app**；
- `makeFirstResponder:` 在**非 key 窗口、非激活 app**里也能成功（这点很关键：不需要激活就能指定接收者）。

再加 AX 兜底（`AXUIElementSetAttributeValue(kAXValueAttribute)`）同样把 `AX-SET-VALUE` 直接写进了后台 app 的文本框。

### b.3 私有 SkyLight 单发通道

```
dlopen SkyLight -> OK
dlsym SLEventPostToPid -> FOUND
dlsym SLPSPostEventRecordTo -> FOUND ; SLPSSetFrontProcessWithOptions -> FOUND
real cursor after = (906.4,863.4)     ← 指针没动，符合预期
```
但目标 app 侧仍是 `winNum=0`、`[WIN-SEND]` 0 次。**单独用 `SLEventPostToPid` 不解决问题**——与 01 号侦察文档里 CuaDriver 的做法对照，它必须配 `SLPSPostEventRecordTo` 的 "focus-without-raise" 事件记录（让目标窗口变成 **AppKit-key**）才有窗口归属可路由。见 §5.3 的后续实验计划。

### b.4 AX 覆盖率实测

```
--- AX tree of pid 80938 ---
 role=AXApplication
   role=AXWindow title=IDX-INJECT-TEST
     role=AXButton title=AXButton
     role=AXCheckBox title=AXCheck value=0
     role=AXTextField title=- value=
     role=AXButton title=- …

### 动作
button actions = ( AXPress )
AXUIElementPerformAction(kAXPressAction) -> 0 (success)
[AX] BUTTON action fired

### 属性写：开关类无效，动作有效
set kAXValueAttribute=true -> 0            ← API 返回成功，但值没变
read back value = 0
AXPress on checkbox -> 0
value after press = 1                      ← 点击才真的翻转
[AX] CHECK action fired state=1

### 文本类：属性写有效
set AXFocused=true on textfield -> 0
set AXValue on textfield -> 0
[TEXTFIELD] value='AX-SET-VALUE'

### 命中测试：自绘视图不可见
AXUIElementCopyElementAtPosition(240,691) -> 0
  role=AXWindow title=IDX-INJECT-TEST     ← 期望是 Pad，实际只能返回到窗口
```

汇总：**AX 覆盖面 = "有没有 AX 元素 + 有没有可用的 AXAction"**。原生控件（`NSButton`/`NSTextField`/`NSSlider`/`NSOutlineView`/菜单栏）几乎全覆盖；裸 `NSView`/`CALayer` 自绘、`canvas`、游戏画面、远程桌面画面为 0；`AXValue` 写入对 `NSButton` 开关是 no-op（必须 `AXPress`）。

### b.5 虚拟 HID / 受限 entitlement

```
IOHIDUserDeviceCreateWithProperties(mouse) -> NULL (refused)

# 自签塞入 com.apple.developer.hid.virtual.device 后：
codesign -f -s - --entitlements ent.plist iohid_signed   # 签名成功，entitlements 校验可见
./iohid_signed → Killed: 9   (exit 137)
```
系统日志同刻出现 `[com.apple.iohid:userdevice] 0x0: Destroy: <IOHIDUserDeviceRef ref:0/0 …>` —— 即 AMFI 在执行前就把带受限 entitlement 的自签二进制杀掉了。该 entitlement 属 **Apple 审批制**（Apple 文档 [com.apple.developer.hid.virtual.device](https://developer.apple.com/documentation/bundleresources/entitlements/com.apple.developer.hid.virtual.device)，DriverKit HID 另需 `com.apple.developer.driverkit.family.hid.device`），同时需要完整 Xcode + DriverKit SDK（本机无 Xcode，SDK 里也没有 DriverKit 目录）。

### b.6 覆盖层"第二光标" + 不污染自家截图

**覆盖层自身行为**（`./overlay`）：

```
[win] number=10445 level=1000 (=1000 key) alpha=0.95 ignoresMouse=1 collectionBehavior=0x159 sharingType=1
[default sharingType (readonly)] onscreen windows=8; scanning for wid=10445
  -> FOUND at index 1 layer=1000 onscreen=1 alpha=0.95 owner='overlay'
     bounds={ X = 1360; Y = 736; Width = 80; Height = 80; }
```
`index 1`（0 是 WindowServer 自家），说明 `kCGScreenSaverWindowLevel` 的窗口压在全部普通窗口之上。

**指针独立性**（`./overlay2`，把窗口依次挪到 4 个位置）：

```
[cursor-follow] window origin -> (1340,160) realCursor 182.5,413.6 -> 182.5,413.6 (realMoved=NO)
[cursor-follow] window origin -> (200,300)  realCursor 182.5,413.6 -> 182.5,413.6 (realMoved=NO)
[cursor-follow] window origin -> (700,500)  realCursor 182.5,413.6 -> 182.5,413.6 (realMoved=NO)
[cursor-follow] window origin -> (1340,160) realCursor 182.5,413.6 -> 182.5,413.6 (realMoved=NO)
```
→ 视觉指针可任意移动，系统指针不动。

**不进自家截屏**（ScreenCaptureKit，`./overlay4`，采样覆盖层正中心的红通道）：

| 状态 | `SCShareableContent` 里有我们的窗口 | SCK 纯显示器截图 red@(100,60) | `screencapture -l <wid>` |
|---|---|---|---|
| `NSWindowSharingReadOnly`（默认） | YES | **234**（拍到了红块） | exit=0（成功） |
| `NSWindowSharingNone` | **YES**（仍被列出） | **15**（拍不到，= 桌面背景） | `could not create image from window`，exit=1 |

另一种等价手段（显式排除）：

```
[plain display (sharingType=readonly)]  BGRA=(35,51,234,255) redChannel=234
[display excluding our overlay]         BGRA=(20,16,15,255)  redChannel=15
```

结论：**两条路都能让 agent 自己的截图/录屏里不出现覆盖层**——`sharingType=none`（零代码、全局生效）或 `SCContentFilter(display:excludingWindows:)`。注意 `sharingType=none` **不能**把它从 `CGWindowListCopyWindowInfo` 里藏掉（仍在 index 1），所以在做"窗口枚举/布局推断"时要按 owner pid 过滤自己的窗口。

**附带：窗口级采集可用性**（`./sckwin`，目标为 testapp 的真实窗口 10333）：

```
[shareable] windows=256 targetAppWindow=YES
[includingWindows] img=yes  size=400x300
[initWithDesktopIndependentWindow] img=yes
[includingApplications] img=nil err=音频/视频捕捉失败，无法开始流播放
```
→ `display + includingWindows:@[SCWindow]` 是"只抓目标 app 窗口"的稳定做法；对 **borderless + screenSaver level** 的覆盖层调用 `initWithDesktopIndependentWindow:` 会报"参数无效"（它只适合普通 app 窗口），这也侧面说明覆盖层与采集层是两套语义。

### b.7 CGVirtualDisplay / 独立会话

```
dlopen CoreGraphics: OK
  CGVirtualDisplayClass            absent
  CGVirtualDisplayCreate           absent
  class CGVirtualDisplay           PRESENT
  class CGVirtualDisplayDescriptor PRESENT
  class CGVirtualDisplaySettings   PRESENT
  class CGVirtualDisplayMode       PRESENT
dlopen SkyLight: OK
  SLSNewConnection        PRESENT
  _CGSDefaultConnection   PRESENT
  CGSSetConnectionProperty PRESENT
  SLSGetConnectionID      absent
```
- `CGVirtualDisplay*` 只有**私有 ObjC 类**，SDK 里没有任何公开头文件，C 函数符号也不导出 → 纯 SPI（BetterDisplay 一类工具的路径），公证勉强可行、App Store 不可行、随系统升级随时碎。
- 关键点：**虚拟显示器加的是"屏幕"，不是"光标"**。macOS 的光标全局唯一（`CGEventCreate(NULL)` 永远只有一个坐标），把指针"放进虚拟显示器"等于把用户真实指针搬走——和 `CGWarpMouseCursorPosition` 同性质。
- 第二个 WindowServer 会话：`SLSNewConnection` 存在，但要建独立 aqua 会话需要在 `loginwindow`/`WindowServer` 权限域（本机 `launchctl managername` = `Aqua`，普通用户进程无此能力），**没有任何受支持 API**；Fast User Switching 是系统级多会话，不是 app 能开的。

### b.8 仲裁所需的可观测原语

```
postAccess=1 listenAccess=1
global CGEventTapCreate(listenOnly) -> OK
posted tagged keyDown(q) to own pid=94602 with userData=0x1d3c0de
tap saw 69 global events in 3s
（arb.log 里 0 条 tag 命中 → 注入事件不进入全局事件流）
```
- 全局 listen-only tap 可用（3 秒看到 69 个真实事件）→ **Esc 急停**、用户是否正在动鼠标（`CGEventSourceSecondsSinceLastEventType`）都能拿到；
- 注入事件带 `kCGEventSourceUserData` tag 后：在**目标 pid 的事件流里 tag 保留**（`type=1 win=10382 userData=0x1d3c0de`），在**全局流里 0 命中** → 天然隔离，不需要"给自己事件打标记再过滤"的复杂度（但也意味着无法从全局流判断某事件是不是自己发的）；
- `NSWorkspaceDidActivateApplicationNotification` 可订阅前台切换，`frontmostApplication.processIdentifier` 可即时校验所有权。

---

## c) 按 app 类型推荐的主路线与降级路线

| app 类型 | 主路线 | 降级 1 | 降级 2（最后手段） | 判据 / 说明 |
|---|---|---|---|---|
| **原生 AppKit**（Finder/System Settings/原生工具） | **AX**：`AXPress` / `AXValue` / `AXSelected` / `AXScroll*`，坐标只用于 `AXUIElementCopyElementAtPosition` 定位元素 | AX 聚焦元素 + `CGEventPostToPid` 键入（b.2 已验证） | 真实指针独占（warp + `CGEventPost`）+ 仲裁租约 | 原生控件 AX 覆盖率高；`AXValue` 对开关无效时改用 `AXPress` |
| **Electron / Chromium 系**（Slack/VSCode/自家 Electron） | **AX**（Chromium 会导出 AX 树，DOM 节点通常带 `AXPress`） | 应用内协议（CDP / DevTools / 自家 IPC）——比任何 UI 注入都稳 | 真实指针独占 | Chromium 在 macOS 上从 `NSApplication` 取 `NSEvent`，所以同样吃 b.1 的"windowNumber=0"亏，`PostToPid` 鼠标一样死 |
| **浏览器 web 内容**（Safari/Chrome 页面） | **CDP / WebDriver / Safari Web Extension**（语义级，不碰指针） | AX（Safari 的 AX 树较完整；Chrome 需开启辅助功能） | 真实指针独占 | 页面内 canvas/WebGL 内容 AX 为空，只能靠 JS 或像素 |
| **游戏 / 自绘 / canvas / 远程桌面 / 虚拟机画面** | **真实指针独占 + 输入所有权租约**（warp + 全局 `CGEventPost`，Esc 急停） | 目标进程内注入（仅限自家/被测进程） | 独立机器 / VM（真正的物理隔离） | AX 覆盖 0%，`PostToPid` 0%，虚拟 HID 受 entitlement 限制 |
| **自家 CrossDive 宿主 + 品牌指针** | 覆盖层窗口（`level=1000` + `ignoresMouseEvents` + `sharingType=none`）+ AX 执行 | — | — | 视觉层与执行层解耦：品牌指针只做"注入坐标的影子"，见 06 号文档 |

**跨类型通用建议**：把"指针"与"操作"彻底解耦——品牌指针是覆盖层（永远不碰系统指针），操作用 AX（原生/Electron/浏览器）落到语义层；只有 canvas/游戏这一类才升级到"真实指针租约"模式，并强制仲裁（§6）。

---

## 4. "真正独立的指针"在 macOS 上到底可不可能

**不可能。** 依据分四层，全部可在本机复现：

1. **系统层面只有一个光标对象**。`CGEventCreate(NULL)` + `CGEventGetLocation` 在任何进程里读到的都是同一个全局坐标；`CGWarpMouseCursorPosition` 移动的也是这一个。实测：覆盖层窗口在 4 个位置间移动，真实指针坐标恒定 `(182.5,413.6)`（b.6）——说明"指针位置"是 WindowServer 的单一状态，不随窗口/进程分配。
2. **所有 HID 指针设备都汇入同一个指针**。`IOHIDUserDevice`/DriverKit 造出来的是**系统级 HID 设备**（会出现在"系统设置 → 鼠标"里），和物理鼠标同权：它驱动的是那唯一一个光标，不是并行第二个。这也解释了为什么这条路即使拿到 entitlement 也不解决"互不干扰"，只会变成"两个设备抢一个指针"。
3. **按进程投递鼠标事件无法伪造窗口归属**。`CGEventPostToPid` 的事件能进目标进程流（tap 可见）、能被 AppKit 取到（dequeue 可见），但 `NSEvent.windowNumber` 恒为 0（5 种字段/来源组合 + `SLEventPostToPid` 全部为 0），`sendEvent:` 无窗口可路由 → 丢弃。要拿到窗口归属，只能让事件**真的经过 WindowServer 的路由**，那等于让目标成为前台/AppKit-key 窗口。
4. **没有任何 API 提供"第二指针"抽象**：没有 per-display cursor、没有 per-app cursor、没有多指针窗口系统（macOS 没有 multi-seat）。唯一"看起来像第二指针"的东西就是 §b.6 的覆盖层——**它只能看、不能点**，点击仍必须由 AX 或真实指针完成。

**因此产品上应该表述为**：CrossDive 的 AI 指针是 **"语义操作 + 视觉影子"** 架构——

- 视觉：覆盖层窗口（跨 Space、全屏之上、点击穿透、不进自家截图）；
- 操作：AX 语义动作优先，键盘注入（`PostToPid` 可用）次之；
- 只有"AX 无解"的目标（canvas/游戏/远程桌面）才用**真实指针独占租约**，且必须满足 §6 的仲裁条件；
- "AI 和用户各有一只鼠标、同时各干各的" 在 macOS 上**无法做到**，能做到的最好情况是"用户的指针一秒都没被动过，而 AI 在语义层完成了同样的操作"。

---

## 5. 未验证项与后续实验（明确的坑位，别当成结论用）

### 5.1 `SLPSPostEventRecordTo` no-raise 路径（最高优先级）

CuaDriver 0.36.0 的做法是：`SLPSPostEventRecordTo`（focus-without-raise 事件记录，让目标窗口变 AppKit-key 但不抬升 z-order、不切 Space）+ `SLEventPostToPid`（真正点击），见 01 号文档 §0/§1。本机确认三个符号都存在（b.3）。

**风险点**：该文档也承认目标窗口会变 **AppKit-key**。AppKit-key 意味着**键盘输入会落到目标窗口**——"用户打字仍落在自己窗口"这个说法需要用实测打脸或证实，不能直接采信。要做这个实验必须先解决"如何构造 1KB 的 SLPS EventRecord"，并且**实验期间会短暂改变键盘归属**，属于"抢焦点"的灰区，因此本轮没做。

**建议的验证方案**：在自己的两个测试 app（A 目标、B "用户"）之间做——先让 B 成为 AppKit-key 并在 B 里持续打字，再从 A 的第三方进程发 SLPS no-raise 记录 + `SLEventPostToPid`，观察 (1) 目标 app 的鼠标事件是否真的 dispatch、(2) B 的键盘输入是否被打断、(3) `frontmostApplication` 是否变化。全程不涉及用户 app。

### 5.2 Electron/Chromium 与 Safari 的 AX 覆盖

本轮没向用户浏览器发任何事件。需要的实验：起一个自家 Electron/Chromium 测试 app（本地 HTML + canvas + `<button>` + 输入框），分别用 AX 与 `PostToPid` 键盘测覆盖率；canvas 预期 0。

### 5.3 覆盖层在真全屏 Space 上的表现

`NSWindowCollectionBehaviorFullScreenAuxiliary` 的语义来自文档，本轮只验证了"level 1000 的窗口在普通 Space 里排最前"。需要一台可控的全屏 app 实测（尤其：原生全屏 Space、Safari 视频全屏、游戏独占全屏三种情况的差异）。

### 5.4 全屏/多显示器下的坐标与 capture

`SCStreamConfiguration.sourceRect` 在多显示器、混合缩放（1x + 2x）下的换算本轮没测；`captureImageInRect` 在 200pt 区域返回 380×400 的输出尺寸，缩放比不是整数，**做像素级坐标映射时必须用实测比例，不能假设 2x**。

---

## 6. 若必须走"真实指针"路线：仲裁清单（可落地的最小集）

1. **实时性守卫**：注入前 `CGEventSourceSecondsSinceLastEventType(kCGEventSourceStateHIDSystemState, kCGEventMouseMoved)`——用户 400ms 内有鼠标动作就拒绝或延后。
2. **所有者租约**：一次操作 = `acquire(targetPid, ttl=2s)` → 记录启动时 `NSWorkspace.frontmostApplication` 与目标窗口 → `esac`（急停键 = 全局 tap 里的 Esc keydown）→ `release()` 时把指针 warp 回租约前坐标（`CGWarpMouseCursorPosition`）并把焦点还原给原前台 app。
3. **焦点漂移检测**：订阅 `NSWorkspaceDidActivateApplicationNotification`；`frontmostApplication.processIdentifier != targetPid` 超过 150ms 立即中止剩余步骤（避免"点进了用户正在用的另一个 app"）。
4. **窗口校验**：每次点击前用 `AXUIElementCopyElementAtPosition` + `CGWindowListCopyWindowInfo` 双重确认"目标点仍在目标窗口内且窗口未被移动/关闭"。
5. **事件自标记**：所有合成事件写 `kCGEventSourceUserData = <magic>`（本机验证：该字段在目标 pid 流里保留、在全局流里不出现），便于对账"这条反馈是不是我造成的"。
6. **对外可见状态**：租约生效期间品牌指针切换为"接手中"样式并在 UI 上明示，用户随时可夺回（任何真实鼠标事件 > 阈值即视为夺回请求）。

---

## 附：复现命令（工具源码 `/tmp/idx/src/`，编译产物 `/tmp/idx/`）

```bash
SDK=$(xcrun --show-sdk-path)
cd /tmp/idx
for f in mousepad_test poster2 tappid axtest iohid dlprobe overlay overlay2 overlay4 sckwin slevent postvar arb; do
  clang -fobjc-arc -fmodules -isysroot "$SDK" -framework Cocoa -framework ApplicationServices \
        -framework ScreenCaptureKit -framework IOKit "src/$f.m" -o "$f"
done

./testapp &                       # 只显示、不激活的测试目标
# ---- 观测注入是否到达进程
./tappid <pid> 7 &
./poster2 <pid> click 1           # 公共 API 鼠标（结果：AppKit 丢弃）
./poster2 <pid> key-unicode 0     # 公共 API 键盘（结果：送达）
./slevent <pid> click <winnum>    # 私有 SkyLight 单发（结果：仍 winNum=0）
./postvar <pid> <winnum> 0..4     # 字段变体矩阵
# ---- AX
./axtest <pid> dump | press | check | hit-test 240 691 | focus-type
# ---- 视觉层
./overlay     # level/sharingType/CGWindowList/screencapture -l
./overlay2    # 窗口移动 vs 真实指针
./overlay4    # SCK 截图是否含覆盖层（readonly vs none）
./sckwin      # 窗口级 SCContentFilter 三种构造
# ---- 设备与显示
./iohid ; ./dlprobe
```

> 覆盖层类探针进程退出时偶发 `Trace/BPT trap: 5 (exit 133)`（在 CoreAnimation 事务里直接 `exit()`），**所有断言在此之前已完成打印**，不影响结论。
