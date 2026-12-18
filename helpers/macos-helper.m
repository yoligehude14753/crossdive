/*
 * CrossDive macOS helper — single-file Objective-C, zero external dependencies.
 *
 * Compiled by src/drivers/macos.ts with:
 *   clang -fobjc-arc -O2 -framework AppKit -framework ApplicationServices \
 *         -framework CoreGraphics -framework Foundation \
 *         -framework AVFoundation -framework Speech \
 *         -sectcreate __TEXT __info_plist helpers/macos-info.plist \
 *         -o ~/.cache/crossdive/macos-helper-<hash>
 *
 * Runs as a long-lived child process speaking JSON-lines on stdin/stdout:
 *   request  {"id":"1","cmd":"screen","params":{}}
 *   response {"id":"1","ok":true,"result":{...}}
 *   event    {"event":"emergency_stop","reason":"esc_double_tap"}
 *   event    {"event":"voice_partial","text":"..."}          (voice_listen)
 *
 * Why Objective-C and not Swift: on this toolchain (CommandLineTools only) any
 * `import AppKit` fails with `redefinition of module 'SwiftBridging'` because the
 * CLT ships both `module.modulemap` and `bridging.modulemap` defining the same
 * module. clang/ObjC compiles cleanly, so the helper is .m.
 */

#import <AppKit/AppKit.h>
#import <ApplicationServices/ApplicationServices.h>
#import <AVFoundation/AVFoundation.h>
#import <Foundation/Foundation.h>
#import <CoreGraphics/CoreGraphics.h>
#import <Speech/Speech.h>
#include <mach-o/dyld.h>
#include <math.h>
#include <pthread.h>
#include <stdatomic.h>
#include <string.h>

static const int64_t kSelfMarker = 0x43524F5353444956LL; /* "CROSSDIV" */
static NSString *const kVersion = @"0.1.1";

#pragma mark - JSON helpers

static void EmitLine(NSDictionary *obj) {
  NSError *err = nil;
  NSData *data = [NSJSONSerialization dataWithJSONObject:obj options:0 error:&err];
  /* Voice responses and voice_partial events are emitted from the main thread
     while the stdin reader thread may answer a different request at the same
     moment; without this lock two JSON lines can interleave and the host
     parser drops both. */
  static pthread_mutex_t emitLock = PTHREAD_MUTEX_INITIALIZER;
  if (!data) {
    NSString *fallback = [NSString stringWithFormat:
        @"{\"id\":\"?\",\"ok\":false,\"error\":\"json encode failed: %@\"}",
        err.localizedDescription ?: @"unknown"];
    pthread_mutex_lock(&emitLock);
    fputs([fallback UTF8String], stdout);
    fputc('\n', stdout);
    fflush(stdout);
    pthread_mutex_unlock(&emitLock);
    return;
  }
  pthread_mutex_lock(&emitLock);
  fwrite(data.bytes, 1, data.length, stdout);
  fputc('\n', stdout);
  fflush(stdout);
  pthread_mutex_unlock(&emitLock);
}

static void Respond(NSString *reqId, id result) {
  EmitLine(@{@"id": reqId ?: @"?", @"ok": @YES, @"result": result ?: @{}});
}

static void RespondError(NSString *reqId, NSString *message, NSString *code) {
  NSMutableDictionary *d = [NSMutableDictionary dictionary];
  d[@"id"] = reqId ?: @"?";
  d[@"ok"] = @NO;
  d[@"error"] = message ?: @"unknown error";
  if (code) d[@"code"] = code;
  EmitLine(d);
}

static void EmitEvent(NSString *name, NSString *reason) {
  NSMutableDictionary *d = [NSMutableDictionary dictionary];
  d[@"event"] = name ?: @"log";
  if (reason) d[@"reason"] = reason;
  EmitLine(d);
}

/* Streaming ASR partial: {"event":"voice_partial","text":"..."} */
static void EmitVoicePartial(NSString *text) {
  EmitLine(@{@"event": @"voice_partial", @"text": text ?: @""});
}

#pragma mark - Accessibility helpers

static id AxValue(AXUIElementRef el, CFStringRef attr) {
  CFTypeRef out = NULL;
  if (AXUIElementCopyAttributeValue(el, attr, &out) != kAXErrorSuccess || out == NULL) return nil;
  id obj = (__bridge_transfer id)out;
  return obj;
}

static NSString *AxString(AXUIElementRef el, CFStringRef attr) {
  id v = AxValue(el, attr);
  if ([v isKindOfClass:[NSString class]]) return (NSString *)v;
  if ([v isKindOfClass:[NSNumber class]]) return [(NSNumber *)v stringValue];
  return nil;
}

static BOOL AxPoint(AXUIElementRef el, CFStringRef attr, CGPoint *out) {
  id v = AxValue(el, attr);
  if (!v || CFGetTypeID((__bridge CFTypeRef)v) != AXValueGetTypeID()) return NO;
  AXValueType t = AXValueGetType((__bridge AXValueRef)v);
  if (t != kAXValueCGPointType) return NO;
  return AXValueGetValue((__bridge AXValueRef)v, kAXValueCGPointType, out);
}

static BOOL AxSize(AXUIElementRef el, CFStringRef attr, CGSize *out) {
  id v = AxValue(el, attr);
  if (!v || CFGetTypeID((__bridge CFTypeRef)v) != AXValueGetTypeID()) return NO;
  AXValueType t = AXValueGetType((__bridge AXValueRef)v);
  if (t != kAXValueCGSizeType) return NO;
  return AXValueGetValue((__bridge AXValueRef)v, kAXValueCGSizeType, out);
}

static int NormFromPixels(double v, double size) {
  if (size <= 0) return 0;
  double n = (v / size) * 1000.0;
  if (n < 0) n = 0;
  if (n > 1000) n = 1000;
  return (int)llround(n);
}

static BOOL AxClickable(AXUIElementRef el) {
  CFArrayRef names = NULL;
  if (AXUIElementCopyActionNames(el, &names) != kAXErrorSuccess || !names) return NO;
  BOOL found = NO;
  for (CFIndex i = 0; i < CFArrayGetCount(names); i++) {
    CFStringRef s = CFArrayGetValueAtIndex(names, i);
    if (CFEqual(s, kAXPressAction) || CFEqual(s, kAXPickAction)) {
      found = YES;
      break;
    }
  }
  CFRelease(names);
  if (!found) return NO;
  id enabled = AxValue(el, kAXEnabledAttribute);
  return ![enabled isKindOfClass:[NSNumber class]] || [enabled boolValue];
}

typedef struct {
  int maxNodes;
  int maxDepth;
  CFTimeInterval deadline;
  BOOL truncated;
  BOOL shallowWeb;
  CFMutableSetRef visited;
} WalkBudget;

static BOOL WalkDone(WalkBudget *budget, int count) {
  if (count >= budget->maxNodes || CFSetGetCount(budget->visited) >= 1200 ||
      NSProcessInfo.processInfo.systemUptime >= budget->deadline) {
    budget->truncated = YES;
    return YES;
  }
  return NO;
}

/* ---------------------------------------------------------------- *
 * Secure text fields (P1-2)
 *
 * A password box must never be read into this process. Two facts forced the
 * shape below:
 *   1. AppKit reports NSSecureTextField either as role `AXSecureTextField`
 *      or as role `AXTextField` + subrole `AXSecureTextField`, depending on the
 *      macOS version — checking only the role silently leaked passwords.
 *   2. Reading the value first and overwriting it afterwards throws the secret
 *      away only in the JSON output; it already sits in our heap. So the
 *      decision happens BEFORE any attribute read, and the read itself is a
 *      block that is simply not called for secure elements.
 * ---------------------------------------------------------------- */

/* Placeholder emitted instead of a password field's contents. */
static NSString *const kSecureMask = @"••••••";

static BOOL IsSecureField(NSString *role, NSString *subrole) {
  return [role isEqualToString:@"AXSecureTextField"] || [subrole isEqualToString:@"AXSecureTextField"];
}

/* -> { secure: BOOL, valueRead: BOOL, value: NSString }
 * `readValue` runs at most once, and never when the element is secure. */
static NSDictionary *SecureFieldValue(NSString *role, NSString *subrole, NSString * (^readValue)(void)) {
  if (IsSecureField(role, subrole)) {
    return @{@"secure": @YES, @"valueRead": @NO, @"value": kSecureMask};
  }
  NSString *v = readValue ? readValue() : nil;
  return @{@"secure": @NO, @"valueRead": @YES, @"value": v ?: @""};
}

static void WalkElement(AXUIElementRef el,
                        int depth,
                        CGSize screen,
                        NSMutableArray *out,
                        WalkBudget *budget,
                        int *counter) {
  if (!el || CFGetTypeID(el) != AXUIElementGetTypeID() || CFSetContainsValue(budget->visited, el)) return;
  if (WalkDone(budget, *counter)) return;
  if (depth > budget->maxDepth) { budget->truncated = YES; return; }
  CFSetAddValue(budget->visited, el);
  AXUIElementSetMessagingTimeout(el, 0.12f);

  CGPoint pos = CGPointZero;
  CGSize size = CGSizeZero;
  BOOL hasPos = AxPoint(el, kAXPositionAttribute, &pos);
  BOOL hasSize = AxSize(el, kAXSizeAttribute, &size);

  NSString *role = AxString(el, kAXRoleAttribute) ?: @"unknown";
  NSString *subrole = AxString(el, kAXSubroleAttribute);
  if (WalkDone(budget, *counter)) return;
  NSString *title = AxString(el, kAXTitleAttribute);
  NSString *desc = AxString(el, kAXDescriptionAttribute);
  /* Decide first, read second — see the SecureFieldValue comment above. */
  NSDictionary *valueInfo = SecureFieldValue(role, subrole, ^NSString *{
    return AxString(el, kAXValueAttribute);
  });
  BOOL secure = [valueInfo[@"secure"] boolValue];
  NSString *value = valueInfo[@"value"];

  NSString *label = title.length ? title : (desc.length ? desc : (secure ? @"(secure field)" : @""));
  if (!label.length && value.length) label = value;
  BOOL web = [role isEqualToString:@"AXWebArea"];
  CGRect visible = CGRectIntersection(CGRectMake(pos.x, pos.y, size.width, size.height),
                                      CGRectMake(0, 0, screen.width, screen.height));
  BOOL onScreen = hasPos && hasSize && visible.size.width >= 2 && visible.size.height >= 2;
  BOOL clickable = onScreen && AxClickable(el);
  BOOL interesting = web || clickable || label.length > 0 || [role hasSuffix:@"Button"] || [role hasSuffix:@"Field"] ||
                     [role hasSuffix:@"MenuItem"] || [role hasSuffix:@"Link"] ||
                     [role hasSuffix:@"CheckBox"] || [role hasSuffix:@"RadioButton"] ||
                     [role hasSuffix:@"Tab"] || [role hasSuffix:@"Cell"] || [role hasSuffix:@"Row"];

  if (onScreen && interesting) {
    double l = CGRectGetMinX(visible), t = CGRectGetMinY(visible);
    double r = CGRectGetMaxX(visible), b = CGRectGetMaxY(visible);
    NSNumber *focused = AxValue(el, kAXFocusedAttribute);
    NSMutableDictionary *item = [NSMutableDictionary dictionary];
    item[@"id"] = @(++(*counter));
    item[@"role"] = role.length > 48 ? [role substringToIndex:48] : role;
    item[@"label"] = label.length > 120 ? [[label substringToIndex:120] stringByAppendingString:@"…"] : label;
    if (value.length && ![value isEqualToString:label]) {
      item[@"value"] = value.length > 80 ? [[value substringToIndex:80] stringByAppendingString:@"…"] : value;
    }
    item[@"x"] = @(NormFromPixels((l + r) / 2.0, screen.width));
    item[@"y"] = @(NormFromPixels((t + b) / 2.0, screen.height));
    item[@"bounds"] = @[@(NormFromPixels(l, screen.width)),
                        @(NormFromPixels(t, screen.height)),
                        @(NormFromPixels(r, screen.width)),
                        @(NormFromPixels(b, screen.height))];
    item[@"clickable"] = @(clickable);
    if ([focused isKindOfClass:[NSNumber class]]) item[@"focused"] = @([focused boolValue]);
    [out addObject:item];
  }

  if (secure || WalkDone(budget, *counter)) return;
  // Renderers can expose visible descendants and scroll contents separately.
  // The three relationships overlap and can contain cycles.
  BOOL container = web || [role isEqualToString:@"AXGroup"] || [role isEqualToString:@"AXScrollArea"] ||
                   [role isEqualToString:@"AXList"] || [role isEqualToString:@"AXTable"];
  CFStringRef links[] = { kAXVisibleChildrenAttribute, kAXChildrenAttribute, kAXContentsAttribute };
  int start = *counter;
  for (int i = container ? 0 : 1; i < (container ? 3 : 2); i++) {
    if (WalkDone(budget, *counter)) return;
    CFArrayRef children = NULL;
    if (AXUIElementCopyAttributeValues(el, links[i], 0, 1200, &children) != kAXErrorSuccess || !children) continue;
    for (id child in CFBridgingRelease(children)) {
      if (WalkDone(budget, *counter)) return;
      WalkElement((__bridge AXUIElementRef)child, depth + 1, screen, out, budget, counter);
    }
  }
  if (web && *counter == start) budget->shallowWeb = YES;
}

// Match the focused AX window to one on-screen window of the same owner. Never
// select a window by title or by the order of the process's window list.
static NSString *WindowIdentity(pid_t pid, AXUIElementRef win) {
  CGPoint pos; CGSize size;
  if (!win || !AxPoint(win, kAXPositionAttribute, &pos) || !AxSize(win, kAXSizeAttribute, &size)) return nil;
  NSArray *windows = CFBridgingRelease(CGWindowListCopyWindowInfo(
      kCGWindowListOptionOnScreenOnly | kCGWindowListExcludeDesktopElements, kCGNullWindowID));
  NSNumber *match = nil;
  for (NSDictionary *row in windows) {
    if ([row[(id)kCGWindowOwnerPID] intValue] != pid || [row[(id)kCGWindowLayer] intValue] != 0) continue;
    CGRect rect;
    NSDictionary *bounds = row[(id)kCGWindowBounds];
    if (!bounds || !CGRectMakeWithDictionaryRepresentation((__bridge CFDictionaryRef)bounds, &rect)) continue;
    if (fabs(rect.origin.x - pos.x) > 1 || fabs(rect.origin.y - pos.y) > 1 ||
        fabs(rect.size.width - size.width) > 1 || fabs(rect.size.height - size.height) > 1) continue;
    if (match) return nil;
    match = row[(id)kCGWindowNumber];
  }
  return match.unsignedIntValue ? [NSString stringWithFormat:@"%d:%@", pid, match] : nil;
}

// NSWorkspace observes activation changes on the main run loop. During a
// multi-chunk input request ask AX directly before posting the next event.
static pid_t FocusedPid(void) {
  AXUIElementRef system = AXUIElementCreateSystemWide();
  if (!system) return 0;
  id focused = AxValue(system, kAXFocusedApplicationAttribute);
  CFRelease(system);
  pid_t pid = 0;
  if (focused) AXUIElementGetPid((__bridge AXUIElementRef)focused, &pid);
  return pid;
}

static BOOL MatchesTarget(NSDictionary *params) {
  if (!AXIsProcessTrusted()) return NO;
  NSString *expected = params[@"expectedWindowId"];
  if (!expected) return NO;
  pid_t pid = FocusedPid();
  if (pid <= 0 || ![expected hasPrefix:[NSString stringWithFormat:@"%d:", pid]]) return NO;
  AXUIElementRef app = AXUIElementCreateApplication(pid);
  if (!app) return NO;
  AXUIElementSetMessagingTimeout(app, 0.25f);
  __attribute__((objc_precise_lifetime)) id window = AxValue(app, kAXFocusedWindowAttribute);
  CFRelease(app);
  AXUIElementRef win = (__bridge AXUIElementRef)window;
  if (!win) return NO;
  AXUIElementSetMessagingTimeout(win, 0.15f);
  NSString *title = params[@"expectedWindowTitle"];
  return [expected isEqualToString:WindowIdentity(pid, win)] &&
         (!title || [title isEqualToString:AxString(win, kAXTitleAttribute) ?: @""]);
}

static NSDictionary *FocusedWindowInfo(pid_t pid, CGSize screen, NSMutableArray *elements) {
  // A system panel can own AX focus while NSWorkspace still names the app
  // behind it. Never walk that app's tree or request renderer access in this case.
  pid_t before = FocusedPid();
  if (before <= 0) return @{@"note": @"unavailable: [focus-missing] 无法确认辅助功能焦点，请聚焦目标窗口后重新读屏"};
  if (before != pid) return @{@"note": @"unavailable: [focus-conflict] 前台应用与辅助功能焦点不一致，请检查系统弹窗，聚焦目标窗口后重新读屏"};
  AXUIElementRef app = AXUIElementCreateApplication(pid);
  if (!app) return @{@"note": @"unavailable: no foreground application"};
  AXUIElementSetMessagingTimeout(app, 0.25f);
  // Request the renderer accessibility tree only when the provider explicitly
  // supports this runtime accessibility attribute. Never change system settings.
  Boolean writable = false;
  if (AXUIElementIsAttributeSettable(app, CFSTR("AXManualAccessibility"), &writable) == kAXErrorSuccess && writable &&
      ![AxValue(app, CFSTR("AXManualAccessibility")) boolValue]) {
    AXUIElementSetAttributeValue(app, CFSTR("AXManualAccessibility"), kCFBooleanTrue);
  }
  NSMutableDictionary *info = [NSMutableDictionary dictionary];
  NSString *appName = AxString(app, kAXTitleAttribute);
  if (appName.length) info[@"activeApp"] = appName;
  __attribute__((objc_precise_lifetime)) id window = AxValue(app, kAXFocusedWindowAttribute);
  AXUIElementRef win = (__bridge AXUIElementRef)window;
  if (!win) {
    CFRelease(app);
    return @{@"note": @"unavailable: no focused window"};
  }
  AXUIElementSetMessagingTimeout(win, 0.15f);
  NSString *title = AxString(win, kAXTitleAttribute);
  if (title.length) info[@"windowTitle"] = title;
  NSString *identity = WindowIdentity(pid, win);
  if (identity) info[@"windowId"] = identity;
  WalkBudget budget = {.maxNodes = 240, .maxDepth = 48, .deadline = NSProcessInfo.processInfo.systemUptime + 2.0,
                       .visited = CFSetCreateMutable(NULL, 0, &kCFTypeSetCallBacks)};
  int counter = 0;
  WalkElement(win, 0, screen, elements, &budget, &counter);
  CFRelease(budget.visited);
  id current = AxValue(app, kAXFocusedWindowAttribute);
  CFRelease(app);
  pid_t after = FocusedPid();
  if (!current || after <= 0 || after != before || !CFEqual((__bridge CFTypeRef)current, win)) {
    [elements removeAllObjects];
    if (!current || after <= 0) return @{@"note": @"unavailable: [focus-lost] 读屏结束时无法确认焦点窗口，请重新聚焦后读屏"};
    return @{@"note": @"unavailable: foreground window changed during accessibility read"};
  }
  NSMutableArray *notes = [NSMutableArray array];
  if (budget.shallowWeb) [notes addObject:@"AXWebArea 未提供可见下级控件，无法确认网页内的按钮"];
  if (budget.truncated) [notes addObject:@"已达到辅助功能遍历上限，控件列表不完整"];
  if (!identity) [notes addObject:@"无法唯一确认前台窗口，禁止使用这次快照输入"];
  if (notes.count) info[@"note"] = [notes componentsJoinedByString:@"。"];
  return info;
}

#pragma mark - Input synthesis

static CGEventRef MakeMouse(CGEventType type, CGPoint p, CGMouseButton button) {
  CGEventRef ev = CGEventCreateMouseEvent(NULL, type, p, button);
  CGEventSetIntegerValueField(ev, kCGEventSourceUserData, kSelfMarker);
  return ev;
}

static void PostMouse(CGEventType type, CGPoint p, CGMouseButton button, BOOL leftDown) {
  CGEventRef ev = MakeMouse(type, p, button);
  CGEventPost(kCGHIDEventTap, ev);
  CFRelease(ev);
  (void)leftDown;
}

static BOOL TypeUnicodeChunk(NSString *chunk) {
  NSUInteger len = chunk.length;
  if (len == 0) return YES;
  unichar *buf = malloc(sizeof(unichar) * len);
  if (!buf) return NO;
  [chunk getCharacters:buf range:NSMakeRange(0, len)];
  CGEventRef down = CGEventCreateKeyboardEvent(NULL, 0, true);
  CGEventSetIntegerValueField(down, kCGEventSourceUserData, kSelfMarker);
  CGEventKeyboardSetUnicodeString(down, len, buf);
  CGEventPost(kCGHIDEventTap, down);
  CFRelease(down);
  usleep(4000);
  CGEventRef up = CGEventCreateKeyboardEvent(NULL, 0, false);
  CGEventSetIntegerValueField(up, kCGEventSourceUserData, kSelfMarker);
  CGEventKeyboardSetUnicodeString(up, len, buf);
  CGEventPost(kCGHIDEventTap, up);
  CFRelease(up);
  free(buf);
  usleep(9000);
  return YES;
}

static BOOL TypeString(NSString *text, NSDictionary *params) {
  /* 20 UTF-16 units per event (AppKit/CG limit is 20 unichars) */
  NSUInteger index = 0;
  NSMutableString *chunk = [NSMutableString string];
  while (index < text.length) {
    NSRange range = [text rangeOfComposedCharacterSequenceAtIndex:index];
    NSString *piece = [text substringWithRange:range];
    if (chunk.length + piece.length > 20) {
      if (!MatchesTarget(params) || !TypeUnicodeChunk(chunk)) return NO;
      [chunk setString:@""];
    }
    [chunk appendString:piece];
    index = range.location + range.length;
  }
  if (chunk.length) return MatchesTarget(params) && TypeUnicodeChunk(chunk);
  return YES;
}

static CGKeyCode KeyCodeFor(NSString *name) {
  static NSDictionary<NSString *, NSNumber *> *map;
  static dispatch_once_t once;
  dispatch_once(&once, ^{
    map = @{
      @"a": @0, @"s": @1, @"d": @2, @"f": @3, @"h": @4, @"g": @5, @"z": @6, @"x": @7,
      @"c": @8, @"v": @9, @"b": @11, @"q": @12, @"w": @13, @"e": @14, @"r": @15,
      @"y": @16, @"t": @17, @"1": @18, @"2": @19, @"3": @20, @"4": @21, @"6": @22,
      @"5": @23, @"9": @25, @"7": @26, @"8": @28, @"0": @29, @"o": @31, @"u": @32,
      @"i": @34, @"p": @35, @"l": @37, @"j": @38, @"k": @40, @"n": @45, @"m": @46,
      @"enter": @36, @"return": @36, @"tab": @48, @"space": @49, @"backspace": @51,
      @"escape": @53, @"esc": @53, @"delete": @117, @"home": @115, @"end": @119,
      @"pageup": @116, @"pagedown": @121, @"left": @123, @"right": @124,
      @"down": @125, @"up": @126, @"f1": @122, @"f2": @120, @"f3": @99, @"f4": @118,
      @"f5": @96, @"f6": @97, @"f7": @98, @"f8": @100, @"f9": @101, @"f10": @109,
      @"f11": @103, @"f12": @111,
      @"minus": @27, @"equal": @24, @"[": @33, @"]": @30, @"\\": @42, @";": @41,
      @"'": @39, @",": @43, @".": @47, @"/": @44, @"`": @50,
    };
  });
  NSNumber *n = map[name.lowercaseString];
  return n ? (CGKeyCode)n.unsignedShortValue : 0xFF;
}

static BOOL SendKey(NSString *keys) {
  NSArray<NSString *> *parts = [[keys lowercaseString] componentsSeparatedByString:@"+"];
  CGEventFlags flags = 0;
  NSString *base = nil;
  for (NSString *raw in parts) {
    NSString *p = [raw stringByTrimmingCharactersInSet:[NSCharacterSet whitespaceCharacterSet]];
    if (!p.length) continue;
    if ([p isEqualToString:@"ctrl"] || [p isEqualToString:@"control"]) flags |= kCGEventFlagMaskControl;
    else if ([p isEqualToString:@"alt"] || [p isEqualToString:@"option"]) flags |= kCGEventFlagMaskAlternate;
    else if ([p isEqualToString:@"shift"]) flags |= kCGEventFlagMaskShift;
    else if ([p isEqualToString:@"cmd"] || [p isEqualToString:@"command"] || [p isEqualToString:@"super"] || [p isEqualToString:@"meta"])
      flags |= kCGEventFlagMaskCommand;
    else base = p;
  }
  if (!base.length) return NO;
  CGKeyCode code = KeyCodeFor(base);
  if (code == 0xFF) return NO;
  CGEventRef down = CGEventCreateKeyboardEvent(NULL, code, true);
  CGEventSetIntegerValueField(down, kCGEventSourceUserData, kSelfMarker);
  CGEventSetFlags(down, flags);
  CGEventPost(kCGHIDEventTap, down);
  CFRelease(down);
  usleep(12000);
  CGEventRef up = CGEventCreateKeyboardEvent(NULL, code, false);
  CGEventSetIntegerValueField(up, kCGEventSourceUserData, kSelfMarker);
  CGEventSetFlags(up, flags);
  CGEventPost(kCGHIDEventTap, up);
  CFRelease(up);
  return YES;
}

#pragma mark - Overlay

@interface CDOverlayView : NSView
@property(nonatomic, strong) NSColor *fill;
@property(nonatomic) CGFloat radius;
@end

@implementation CDOverlayView
- (void)drawRect:(NSRect)dirtyRect {
  [super drawRect:dirtyRect];
  NSBezierPath *path = [NSBezierPath bezierPathWithRoundedRect:self.bounds
                                                      xRadius:self.radius
                                                      yRadius:self.radius];
  [(self.fill ?: [NSColor colorWithCalibratedWhite:0.08 alpha:0.74]) setFill];
  [path fill];
}
@end

@interface CDFlashView : NSView
@property(nonatomic) CGFloat progress;
@property(nonatomic, strong) NSColor *tint;
@end

@implementation CDFlashView
- (void)drawRect:(NSRect)dirtyRect {
  [super drawRect:dirtyRect];
  CGFloat p = self.progress;
  CGFloat maxR = MIN(self.bounds.size.width, self.bounds.size.height) / 2.0 - 4;
  CGFloat r = MAX(6.0, maxR * p);
  CGFloat alpha = (1.0 - p) * 0.9;
  NSRect ring = NSMakeRect(self.bounds.size.width / 2 - r, self.bounds.size.height / 2 - r, r * 2, r * 2);
  NSBezierPath *p2 = [NSBezierPath bezierPathWithOvalInRect:ring];
  p2.lineWidth = MAX(2.0, 4.0 * (1.0 - p));
  NSColor *c = [(self.tint ?: [NSColor systemRedColor]) colorWithAlphaComponent:alpha];
  [c setStroke];
  [p2 stroke];
}
@end

@interface CDOverlay : NSObject
@property(nonatomic, strong) NSWindow *statusWindow;
@property(nonatomic, strong) NSTextField *statusLabel;
@property(nonatomic, strong) NSMutableArray<NSWindow *> *flashWindows;
- (void)statusWithText:(NSString *)text visible:(BOOL)visible;
/* Same pill, no "🖥 Desktop · … · Esc×2 Stop" wrapper: voice owns its wording
   ("🎤 Listening… · Esc×2 Stop", "🎤 \"…\"", "CrossDive · done"). */
- (void)rawStatusWithText:(NSString *)text visible:(BOOL)visible;
- (void)layoutStatusLine:(NSString *)line visible:(BOOL)visible;
- (void)flashAt:(NSPoint)point label:(NSString *)label;
- (void)hideAll;
@end

@implementation CDOverlay

- (instancetype)init {
  if ((self = [super init])) {
    _flashWindows = [NSMutableArray array];
  }
  return self;
}

- (NSWindow *)makeWindowWithFrame:(NSRect)frame {
  NSWindow *w = [[NSWindow alloc] initWithContentRect:frame
                                            styleMask:NSWindowStyleMaskBorderless
                                              backing:NSBackingStoreBuffered
                                                defer:NO];
  w.opaque = NO;
  w.backgroundColor = [NSColor clearColor];
  w.hasShadow = NO;
  w.ignoresMouseEvents = YES;
  w.level = NSScreenSaverWindowLevel;
  w.collectionBehavior = NSWindowCollectionBehaviorCanJoinAllSpaces |
                         NSWindowCollectionBehaviorStationary |
                         NSWindowCollectionBehaviorFullScreenAuxiliary |
                         NSWindowCollectionBehaviorIgnoresCycle;
  w.releasedWhenClosed = NO;
  return w;
}

- (NSScreen *)primaryScreen {
  return [NSScreen screens].firstObject ?: [NSScreen mainScreen];
}

- (void)statusWithText:(NSString *)text visible:(BOOL)visible {
  NSString *line = [NSString stringWithFormat:@"🖥 Desktop · %@ · Esc×2 Stop", text.length ? text : @"ready"];
  [self layoutStatusLine:line visible:visible];
}

- (void)rawStatusWithText:(NSString *)text visible:(BOOL)visible {
  [self layoutStatusLine:(text.length ? text : @"CrossDive") visible:visible];
}

- (void)layoutStatusLine:(NSString *)line visible:(BOOL)visible {
  dispatch_async(dispatch_get_main_queue(), ^{
    if (!visible) {
      [self.statusWindow orderOut:nil];
      return;
    }
    NSScreen *screen = [self primaryScreen];
    NSRect sf = screen.frame;
    NSDictionary *attrs = @{NSFontAttributeName: [NSFont monospacedSystemFontOfSize:11 weight:NSFontWeightMedium]};
    NSSize textSize = [line sizeWithAttributes:attrs];
    CGFloat w = MIN(sf.size.width - 40, MAX(260, textSize.width + 34));
    CGFloat h = 24;
    NSRect frame = NSMakeRect(sf.origin.x + (sf.size.width - w) / 2, NSMaxY(sf) - h - 10, w, h);
    if (!self.statusWindow) {
      self.statusWindow = [self makeWindowWithFrame:frame];
      CDOverlayView *bg = [[CDOverlayView alloc] initWithFrame:NSMakeRect(0, 0, w, h)];
      bg.fill = [NSColor colorWithCalibratedWhite:0.07 alpha:0.78];
      bg.radius = 12;
      self.statusWindow.contentView = bg;
      NSTextField *label = [[NSTextField alloc] initWithFrame:NSMakeRect(14, 4, w - 28, 16)];
      label.editable = NO;
      label.bezeled = NO;
      label.drawsBackground = NO;
      label.selectable = NO;
      label.textColor = [NSColor colorWithCalibratedWhite:0.96 alpha:0.96];
      label.font = [NSFont monospacedSystemFontOfSize:11 weight:NSFontWeightMedium];
      [bg addSubview:label];
      self.statusLabel = label;
    } else {
      [self.statusWindow setFrame:frame display:YES];
      self.statusWindow.contentView.frame = NSMakeRect(0, 0, w, h);
      self.statusLabel.frame = NSMakeRect(14, 4, w - 28, 16);
    }
    self.statusLabel.stringValue = line;
    [self.statusWindow orderFrontRegardless];
  });
}

- (void)flashAt:(NSPoint)point label:(NSString *)label {
  dispatch_async(dispatch_get_main_queue(), ^{
    NSScreen *screen = [self primaryScreen];
    NSRect sf = screen.frame;
    /* AX/CGEvent use top-left origin; AppKit uses bottom-left origin. */
    CGFloat appkitY = NSMaxY(sf) - point.y;
    CGFloat size = 148;
    NSRect frame = NSMakeRect(point.x - size / 2, appkitY - size / 2, size, size);
    NSWindow *w = [self makeWindowWithFrame:frame];
    CDFlashView *view = [[CDFlashView alloc] initWithFrame:NSMakeRect(0, 0, size, size)];
    view.progress = 0.0;
    view.tint = [NSColor systemRedColor];
    w.contentView = view;
    [w orderFrontRegardless];
    [self.flashWindows addObject:w];

    if (label.length) {
      CGFloat lw = MIN(240, MAX(70, label.length * 7.2 + 18));
      NSWindow *lw2 = [self makeWindowWithFrame:NSMakeRect(point.x + size / 2 + 4, appkitY + 6, lw, 22)];
      CDOverlayView *bg = [[CDOverlayView alloc] initWithFrame:NSMakeRect(0, 0, lw, 22)];
      bg.fill = [NSColor colorWithCalibratedRed:0.86 green:0.16 blue:0.16 alpha:0.88];
      bg.radius = 8;
      lw2.contentView = bg;
      NSTextField *t = [[NSTextField alloc] initWithFrame:NSMakeRect(8, 3, lw - 16, 16)];
      t.editable = NO;
      t.bezeled = NO;
      t.drawsBackground = NO;
      t.selectable = NO;
      t.textColor = [NSColor whiteColor];
      t.font = [NSFont systemFontOfSize:11 weight:NSFontWeightSemibold];
      t.stringValue = label.length > 28 ? [[label substringToIndex:28] stringByAppendingString:@"…"] : label;
      [bg addSubview:t];
      [lw2 orderFrontRegardless];
      [self.flashWindows addObject:lw2];
      dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(0.75 * NSEC_PER_SEC)), dispatch_get_main_queue(), ^{
        [lw2 orderOut:nil];
        [self.flashWindows removeObject:lw2];
      });
    }

    NSTimeInterval duration = 0.42;
    NSInteger steps = 26;
    for (NSInteger i = 1; i <= steps; i++) {
      dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(duration * i / steps * NSEC_PER_SEC)),
                     dispatch_get_main_queue(), ^{
                       view.progress = (CGFloat)i / (CGFloat)steps;
                       [view setNeedsDisplay:YES];
                     });
    }
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)((duration + 0.06) * NSEC_PER_SEC)),
                   dispatch_get_main_queue(), ^{
                     [w orderOut:nil];
                     [self.flashWindows removeObject:w];
                   });
  });
}

- (void)hideAll {
  dispatch_async(dispatch_get_main_queue(), ^{
    [self.statusWindow orderOut:nil];
    for (NSWindow *w in [self.flashWindows copy]) [w orderOut:nil];
    [self.flashWindows removeAllObjects];
  });
}

@end

#pragma mark - Screenshot

static NSDictionary *CaptureScreenJPEG(int maxWidth, double quality) {
  /* CGDisplayCreateImage is obsoleted in macOS 15; the system screencapture tool
     is always present and honours the same TCC screen-recording permission. */
  /* Unique per capture: two screenshots inside the same millisecond used to
     share one temp path and unlink each other's file (the loser then read
     nothing and reported a bogus permission failure). */
  static _Atomic(int64_t) shotSeq = 0;
  int64_t seq = atomic_fetch_add(&shotSeq, 1);
  NSString *name = [NSString stringWithFormat:@"crossdive-shot-%d-%lld-%@.jpg",
                                              getpid(), seq, [[NSUUID UUID] UUIDString]];
  NSString *tmp = [NSTemporaryDirectory() stringByAppendingPathComponent:name];
  [[NSFileManager defaultManager] removeItemAtPath:tmp error:nil];
  NSTask *task = [[NSTask alloc] init];
  task.launchPath = @"/usr/sbin/screencapture";
  task.arguments = @[ @"-x", @"-t", @"jpg", tmp ];
  @try {
    [task launch];
    [task waitUntilExit];
  } @catch (NSException *e) {
    return nil;
  }
  NSData *data = [NSData dataWithContentsOfFile:tmp];
  [[NSFileManager defaultManager] removeItemAtPath:tmp error:nil];
  if (!data.length) return nil;

  NSImage *img = [[NSImage alloc] initWithData:data];
  if (!img) return nil;
  NSSize size = img.size;
  NSInteger outW = (NSInteger)llround(size.width);
  NSInteger outH = (NSInteger)llround(size.height);
  if (maxWidth > 0 && outW > maxWidth) {
    double scale = (double)maxWidth / (double)outW;
    outW = maxWidth;
    outH = (NSInteger)llround((double)outH * scale);
    NSImage *resized = [[NSImage alloc] initWithSize:NSMakeSize(outW, outH)];
    [resized lockFocus];
    [img drawInRect:NSMakeRect(0, 0, outW, outH) fromRect:NSZeroRect
           operation:NSCompositingOperationCopy fraction:1.0];
    [resized unlockFocus];
    NSBitmapImageRep *rep = [[NSBitmapImageRep alloc] initWithData:[resized TIFFRepresentation]];
    NSData *jpeg = [rep representationUsingType:NSBitmapImageFileTypeJPEG
                                     properties:@{NSImageCompressionFactor: @(quality)}];
    if (jpeg.length) data = jpeg;
  }
  return @{
    @"base64": [data base64EncodedStringWithOptions:0],
    @"mimeType": @"image/jpeg",
    @"width": @(outW),
    @"height": @(outH),
    @"logicalWidth": @((NSInteger)llround(size.width)),
    @"logicalHeight": @((NSInteger)llround(size.height)),
  };
}

#pragma mark - Voice (AVFoundation capture + Speech on-device recognition)

/* Two hard rules this section exists to satisfy:
 *   1. Never SIGABRT. The helper is a bare Mach-O, so TCC reads usage strings
 *      from the embedded __TEXT,__info_plist section (see macos-info.plist,
 *      linked by macos.ts with -sectcreate). Even then, authorization is read
 *      BEFORE the device is touched and every requestAccess is raced against a
 *      2 s watchdog: on a headless run nobody clicks the dialog, and a blocked
 *      request would eat the whole command budget. Every failure path answers
 *      with a structured { ok:false, code, message }.
 *   2. Never block the run loop. voice_* commands are intercepted in main()
 *      before the dispatch_sync(main) that normal commands go through, because
 *      they need the main run loop for their timers and for the overlay.
 */

static const double kVoiceNoSpeechTimeout = 6.0;   /* never spoke -> give up */
static const double kVoiceOverlayRefresh = 0.1;    /* ticker cadence */
static const float kVoiceSpeechRms = 0.02f;        /* ~ -34 dBFS floor */
static const uint32_t kVoiceSampleRate = 16000;

/* Set by the Esc×2 monitor; every voice session resets it when it starts. */
static BOOL gVoiceEscHit = NO;

/* Sessions are kept alive here until they answer (the start block returns long
   before a recording finishes). Mutated on the main thread only. */
static NSMutableArray *gVoiceSessions = nil;

static void HoldVoiceSession(id session) {
  if (!gVoiceSessions) gVoiceSessions = [NSMutableArray array];
  [gVoiceSessions addObject:session];
}

static void ReleaseVoiceSession(id session) {
  if (session && gVoiceSessions) [gVoiceSessions removeObjectIdenticalTo:session];
}

static NSString *VoiceOutputDirectory(void) {
  NSString *tmp = @"/tmp";
  if ([[NSFileManager defaultManager] isWritableFileAtPath:tmp]) return tmp;
  return NSTemporaryDirectory() ?: tmp;
}

static NSString *VoiceLast28(NSString *text) {
  if (!text) return @"";
  if (text.length <= 28) return text;
  return [text substringFromIndex:text.length - 28];
}

/* "zh-Hans-CN" from NSLocale is not a recognizer locale id; language + region
   ("zh-CN", "en-US") is. */
static NSString *SystemSpeechLocaleID(void) {
  NSLocale *cur = [NSLocale currentLocale];
  NSString *code = [cur objectForKey:NSLocaleLanguageCode] ?: @"en";
  NSString *region = [cur objectForKey:NSLocaleCountryCode];
  if (region.length) return [NSString stringWithFormat:@"%@-%@", code, region];
  return code;
}

/* ---------------------------------------------------------------- *
 * WAV (canonical 44-byte RIFF header, PCM16 / 16 kHz / mono)
 * ---------------------------------------------------------------- */

static void AppendLE16(NSMutableData *d, uint16_t v) {
  uint8_t b[2] = {(uint8_t)(v & 0xFFu), (uint8_t)((v >> 8) & 0xFFu)};
  [d appendBytes:b length:2];
}

static void AppendLE32(NSMutableData *d, uint32_t v) {
  uint8_t b[4] = {(uint8_t)(v & 0xFFu), (uint8_t)((v >> 8) & 0xFFu),
                  (uint8_t)((v >> 16) & 0xFFu), (uint8_t)((v >> 24) & 0xFFu)};
  [d appendBytes:b length:4];
}

static void AppendTag(NSMutableData *d, const char *tag) {
  [d appendBytes:tag length:4];
}

static NSData *MakeWav16kMono(NSData *pcm16) {
  if (!pcm16 || pcm16.length == 0 || (pcm16.length % 2) != 0) return nil;
  uint32_t dataLen = (uint32_t)pcm16.length;
  if (dataLen > 0xFFFFFFFFu - 44u) return nil;
  const uint16_t channels = 1;
  const uint16_t bitsPerSample = 16;
  const uint16_t blockAlign = (uint16_t)(channels * bitsPerSample / 8);
  const uint32_t byteRate = kVoiceSampleRate * (uint32_t)blockAlign;

  NSMutableData *out = [NSMutableData dataWithCapacity:44 + pcm16.length];
  AppendTag(out, "RIFF");
  AppendLE32(out, 36u + dataLen);
  AppendTag(out, "WAVE");
  AppendTag(out, "fmt ");
  AppendLE32(out, 16u);              /* PCM fmt chunk size */
  AppendLE16(out, 1u);               /* format = PCM */
  AppendLE16(out, channels);
  AppendLE32(out, kVoiceSampleRate);
  AppendLE32(out, byteRate);
  AppendLE16(out, blockAlign);
  AppendLE16(out, bitsPerSample);
  AppendTag(out, "data");
  AppendLE32(out, dataLen);
  [out appendData:pcm16];
  return out;
}

/* ---------------------------------------------------------------- *
 * PCM conversion: anything the input node hands us -> 16 kHz mono int16
 * ---------------------------------------------------------------- */

static AVAudioFormat *VoiceFormat16k(void) {
  static AVAudioFormat *fmt;
  static dispatch_once_t once;
  dispatch_once(&once, ^{
    fmt = [[AVAudioFormat alloc] initWithCommonFormat:AVAudioPCMFormatFloat32
                                           sampleRate:(double)kVoiceSampleRate
                                             channels:1
                                          interleaved:NO];
  });
  return fmt;
}

/* Returns PCM16 little-endian at 16 kHz mono; reports the block RMS in [0,1]. */
static NSData *PCM16At16k(AVAudioPCMBuffer *inBuf, float *outRms) {
  if (outRms) *outRms = 0.f;
  if (!inBuf || inBuf.frameLength == 0) return [NSData data];

  AVAudioFormat *target = VoiceFormat16k();
  const float *samples = NULL;
  AVAudioFrameCount frameCount = 0;
  NSMutableData *fallback = nil;

  if (target && inBuf.format && inBuf.format.sampleRate > 0) {
    AVAudioConverter *conv = [[AVAudioConverter alloc] initFromFormat:inBuf.format toFormat:target];
    if (conv) {
      double ratio = (double)kVoiceSampleRate / inBuf.format.sampleRate;
      AVAudioFrameCount cap = (AVAudioFrameCount)ceil((double)inBuf.frameLength * ratio) + 256;
      AVAudioPCMBuffer *out = [[AVAudioPCMBuffer alloc] initWithPCMFormat:target frameCapacity:cap];
      __block BOOL fed = NO;
      NSError *convErr = nil;
      [conv convertToBuffer:out
                      error:&convErr
          withInputFromBlock:^AVAudioBuffer *(AVAudioPacketCount inPackets, AVAudioConverterInputStatus *outStatus) {
            (void)inPackets;
            if (fed) {
              if (outStatus) *outStatus = AVAudioConverterInputStatus_NoDataNow;
              return nil;
            }
            fed = YES;
            if (outStatus) *outStatus = AVAudioConverterInputStatus_HaveData;
            return inBuf;
          }];
      if (out.frameLength > 0 && out.floatChannelData) {
        samples = out.floatChannelData[0];
        frameCount = out.frameLength;
      }
    }
  }

  /* Hardware format refused by AVAudioConverter: mix channels by hand and
     nearest-neighbour resample. Worse audio, never a dead recorder. */
  if (!samples) {
    AVAudioFrameCount n = inBuf.frameLength;
    AVAudioChannelCount ch = inBuf.format.channelCount ? inBuf.format.channelCount : 1;
    double srcRate = inBuf.format.sampleRate > 0 ? inBuf.format.sampleRate : (double)kVoiceSampleRate;
    BOOL interleaved = inBuf.format.isInterleaved;
    float *const *fch = inBuf.floatChannelData;
    int16_t *const *ich = inBuf.int16ChannelData;
    AVAudioFrameCount outN = (AVAudioFrameCount)MAX(1.0, ceil((double)n * (double)kVoiceSampleRate / srcRate));
    fallback = [NSMutableData dataWithLength:sizeof(float) * (NSUInteger)outN];
    float *dst = (float *)fallback.mutableBytes;
    for (AVAudioFrameCount j = 0; j < outN; j++) {
      double srcPos = (double)j * srcRate / (double)kVoiceSampleRate;
      NSUInteger si = (NSUInteger)MIN((double)(n > 1 ? n - 1 : 0), floor(srcPos));
      float acc = 0.f;
      for (AVAudioChannelCount c = 0; c < ch; c++) {
        CGFloat v = 0.f;
        if (fch) {
          v = interleaved ? fch[0][si * ch + c] : (fch[c] ? fch[c][si] : 0.f);
        } else if (ich) {
          v = (CGFloat)(interleaved ? ich[0][si * ch + c] : (ich[c] ? ich[c][si] : 0)) / 32768.0f;
        }
        acc += (float)v;
      }
      dst[j] = acc / (float)ch;
    }
    samples = dst;
    frameCount = outN;
  }

  NSUInteger count = (NSUInteger)frameCount;
  if (count == 0) return [NSData data];
  int16_t *pcm = (int16_t *)malloc(sizeof(int16_t) * count);
  if (!pcm) return [NSData data];
  double sumSq = 0.0;
  for (NSUInteger i = 0; i < count; i++) {
    float v = samples[i];
    if (v > 1.f) v = 1.f;
    if (v < -1.f) v = -1.f;
    pcm[i] = (int16_t)lrintf(v * 32767.0f);
    sumSq += (double)v * (double)v;
  }
  if (outRms) *outRms = (float)sqrt(sumSq / (double)count);
  NSData *out = [NSData dataWithBytes:pcm length:sizeof(int16_t) * count];
  free(pcm);
  return out;
}

/* ---------------------------------------------------------------- *
 * TCC helpers (watchdog, never blocks)
 * ---------------------------------------------------------------- */

typedef void (^VoiceAuthBlock)(BOOL granted);

/* Why the TCC *prompt* runs in a child process of ourselves:
 *
 * The helper is spawned by the agent host, so tccd attributes the request to
 * the responsible application (the host bundle) and needs the usage string
 * there — our embedded __info_plist is only consulted when we are the
 * responsible process. When the host has no NSSpeechRecognitionUsageDescription
 * (most terminals do not), tccd answers "Refusing authorization request ...
 * without NSSpeechRecognitionUsageDescription key" and SFSpeechRecognizer turns
 * that refusal into SIGABRT inside the caller.
 *
 * Observed on this machine (macOS 14, helper launched from a bundled host):
 *   voice_listen  -> tccd refusal -> Abort trap: 6, exit 134
 *   voice_record  -> mic prompt raised, nobody answered, 2 s watchdog -> denied
 *
 * So the prompt is delegated to `self --voice-auth mic|speech`: if the child
 * aborts it is the child that dies, and the parent simply re-reads the TCC
 * status, which is the only thing it trusts anyway. A voice command can then
 * never take the helper down, and a real grant (user clicks Allow, or enables
 * the service in System Settings) is picked up on the next call.
 */
static NSString *SelfExecutablePath(void) {
  char raw[PATH_MAX];
  uint32_t size = (uint32_t)sizeof(raw);
  if (_NSGetExecutablePath(raw, &size) != 0) return nil;
  char resolved[PATH_MAX];
  if (realpath(raw, resolved) == NULL) return nil;
  return [NSString stringWithUTF8String:resolved];
}

/* Runs in the throwaway child only. Kicked from main() before NSApp exists. */
static int RunVoiceAuthProbe(const char *kind) {
  BOOL speech = (kind && strcmp(kind, "speech") == 0);
  __block BOOL answered = NO;
  if (speech) {
    [SFSpeechRecognizer requestAuthorization:^(SFSpeechRecognizerAuthorizationStatus next) {
      answered = YES;
      exit(next == SFSpeechRecognizerAuthorizationStatusAuthorized ? 0 : 1);
    }];
  } else {
    [AVCaptureDevice requestAccessForMediaType:AVMediaTypeAudio
                            completionHandler:^(BOOL granted) {
                              answered = YES;
                              exit(granted ? 0 : 1);
                            }];
  }
  /* Keep a run loop alive so the TCC callback can land; the user may need a
     moment to answer the dialog. */
  for (int i = 0; i < 40 && !answered; i++) {
    CFRunLoopRunInMode(kCFRunLoopDefaultMode, 0.1, true);
  }
  return 1;
}

/* Kicks the prompt out-of-process, then re-reads the authoritative TCC status.
   Never blocks the caller's run loop: the resolution arrives on the main queue. */
static void PromptOutOfProcess(NSString *kind, double budgetSec, VoiceAuthBlock done) {
  NSString *exe = SelfExecutablePath();
  if (!exe) {
    done(NO);
    return;
  }
  NSTask *task = [[NSTask alloc] init];
  task.executableURL = [NSURL fileURLWithPath:exe];
  task.arguments = @[ @"--voice-auth", kind ?: @"mic" ];
  NSFileHandle *sink = [NSFileHandle fileHandleWithNullDevice];
  task.standardInput = sink;
  task.standardOutput = sink;
  task.standardError = sink;
  __block BOOL settled = NO;
  void (^finish)(void) = ^{
    if (settled) return;
    settled = YES;
    done(NO); /* caller re-reads the status; the value here is only a fallback */
  };
  task.terminationHandler = ^(NSTask *t) {
    (void)t;
    dispatch_async(dispatch_get_main_queue(), finish);
  };
  @try {
    [task launch];
  } @catch (NSException *e) {
    finish();
    return;
  }
  dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(budgetSec * NSEC_PER_SEC)),
                 dispatch_get_main_queue(), ^{
                   if (!settled && task.isRunning) {
                     @try {
                       [task terminate];
                     } @catch (NSException *e) {
                       /* already gone */
                     }
                   }
                   finish();
                 });
}

static void RequestMicAccess(VoiceAuthBlock done) {
  if (!done) return;
  if ([AVCaptureDevice authorizationStatusForMediaType:AVMediaTypeAudio] ==
      AVAuthorizationStatusAuthorized) {
    done(YES);
    return;
  }
  if ([AVCaptureDevice authorizationStatusForMediaType:AVMediaTypeAudio] !=
      AVAuthorizationStatusNotDetermined) {
    done(NO);
    return;
  }
  PromptOutOfProcess(@"mic", 2.5, ^(BOOL granted) {
    (void)granted;
    done([AVCaptureDevice authorizationStatusForMediaType:AVMediaTypeAudio] ==
         AVAuthorizationStatusAuthorized);
  });
}

static void RequestSpeechAccess(VoiceAuthBlock done) {
  if (!done) return;
  if ([SFSpeechRecognizer authorizationStatus] == SFSpeechRecognizerAuthorizationStatusAuthorized) {
    done(YES);
    return;
  }
  if ([SFSpeechRecognizer authorizationStatus] != SFSpeechRecognizerAuthorizationStatusNotDetermined) {
    done(NO);
    return;
  }
  PromptOutOfProcess(@"speech", 2.5, ^(BOOL granted) {
    (void)granted;
    done([SFSpeechRecognizer authorizationStatus] == SFSpeechRecognizerAuthorizationStatusAuthorized);
  });
}

/* ---------------------------------------------------------------- *
 * voice_record
 * ---------------------------------------------------------------- */

@interface CDVoiceRecorder : NSObject
@property(nonatomic, copy) NSString *reqId;
@property(nonatomic, strong) CDOverlay *overlay;
@property(nonatomic, strong) AVAudioEngine *engine;
@property(nonatomic, strong) NSMutableData *pcm;
@property(nonatomic, copy) NSString *outPath;
@property(nonatomic) double maxSec;
@property(nonatomic) double silenceMs;
@property(nonatomic) double started;
@property(nonatomic) double lastVoice;
@property(nonatomic) BOOL spoke;
@property(nonatomic) BOOL finished;
@property(nonatomic) float rmsPeak;
@property(nonatomic, strong) dispatch_source_t ticker;
- (void)startWithId:(NSString *)reqId params:(NSDictionary *)params overlay:(CDOverlay *)overlay;
@end

@implementation CDVoiceRecorder

- (void)startWithId:(NSString *)reqId params:(NSDictionary *)params overlay:(CDOverlay *)overlay {
  self.reqId = reqId ?: @"?";
  self.overlay = overlay;
  self.pcm = [NSMutableData data];
  self.spoke = NO;
  self.finished = NO;
  self.rmsPeak = 0.f;

  double maxSec = [params[@"maxSec"] doubleValue];
  self.maxSec = maxSec > 0 ? MIN(maxSec, 120.0) : 20.0;
  double silenceMs = [params[@"silenceMs"] doubleValue];
  self.silenceMs = silenceMs > 0 ? MAX(200.0, MIN(silenceMs, 10000.0)) : 1500.0;

  NSString *requested = [params[@"outPath"] isKindOfClass:[NSString class]] ? params[@"outPath"] : nil;
  if (requested.length) {
    self.outPath = requested;
  } else {
    NSString *name = [NSString stringWithFormat:@"crossdive-voice-%d-%.0f.wav",
                                                getpid(), CFAbsoluteTimeGetCurrent() * 1000.0];
    self.outPath = [VoiceOutputDirectory() stringByAppendingPathComponent:name];
  }

  gVoiceEscHit = NO;
  __weak CDVoiceRecorder *weak = self;
  RequestMicAccess(^(BOOL granted) {
    CDVoiceRecorder *strong = weak;
    if (!strong || strong.finished) return;
    if (granted) {
      [strong beginCapture];
    } else {
      [strong failWithCode:@"permission_denied"
                   message:@"microphone access not granted — allow CrossDive in System Settings > Privacy & Security > Microphone (a pending prompt that nobody answered counts as denied)"];
    }
  });
}

- (void)beginCapture {
  if (self.finished) return;
  AVAudioEngine *engine = [[AVAudioEngine alloc] init];
  AVAudioFormat *inFormat = nil;
  @try {
    inFormat = [engine.inputNode outputFormatForBus:0];
  } @catch (NSException *e) {
    inFormat = nil;
  }
  if (!inFormat || inFormat.sampleRate <= 0 || inFormat.channelCount == 0) {
    [self failWithCode:@"no_microphone" message:@"no audio input device is available"];
    return;
  }

  __weak CDVoiceRecorder *weak = self;
  @try {
    [engine.inputNode installTapOnBus:0
                           bufferSize:2048
                               format:inFormat
                                block:^(AVAudioPCMBuffer *buf, AVAudioTime *when) {
                                  (void)when;
                                  [weak appendBuffer:buf];
                                }];
  } @catch (NSException *e) {
    [self failWithCode:@"no_microphone"
               message:[NSString stringWithFormat:@"could not tap the input device: %@", e.reason ?: @"unknown"]];
    return;
  }

  NSError *startErr = nil;
  self.engine = engine;
  if (![engine startAndReturnError:&startErr]) {
    [self failWithCode:@"no_microphone"
               message:[NSString stringWithFormat:@"audio engine would not start: %@",
                                                  startErr.localizedDescription ?: @"unknown"]];
    return;
  }

  self.started = CFAbsoluteTimeGetCurrent();
  self.lastVoice = self.started;
  [self.overlay rawStatusWithText:@"🎤 Listening… · Esc×2 Stop" visible:YES];
  [self startTicker];
}

- (void)appendBuffer:(AVAudioPCMBuffer *)buf {
  if (self.finished || !buf || buf.frameLength == 0) return;
  float rms = 0.f;
  NSData *pcm = PCM16At16k(buf, &rms);
  if (pcm.length) [self.pcm appendData:pcm];
  if (rms > self.rmsPeak) self.rmsPeak = rms;
  if (rms >= kVoiceSpeechRms) {
    self.spoke = YES;
    self.lastVoice = CFAbsoluteTimeGetCurrent();
  }
}

- (void)startTicker {
  if (self.ticker) return;
  dispatch_source_t t = dispatch_source_create(DISPATCH_SOURCE_TYPE_TIMER, 0, 0, dispatch_get_main_queue());
  dispatch_source_set_timer(t,
                            dispatch_time(DISPATCH_TIME_NOW, (int64_t)(kVoiceOverlayRefresh * NSEC_PER_SEC)),
                            (uint64_t)(kVoiceOverlayRefresh * NSEC_PER_SEC),
                            (uint64_t)(0.02 * NSEC_PER_SEC));
  __weak CDVoiceRecorder *weak = self;
  dispatch_source_set_event_handler(t, ^{
    [weak tick];
  });
  self.ticker = t;
  dispatch_resume(t);
}

- (void)stopTicker {
  if (!self.ticker) return;
  dispatch_source_cancel(self.ticker);
  self.ticker = nil;
}

- (void)tick {
  if (self.finished) return;
  if (gVoiceEscHit) {
    [self stopWithReason:@"esc"];
    return;
  }
  double now = CFAbsoluteTimeGetCurrent();
  double elapsed = now - self.started;
  if (!self.spoke) {
    if (elapsed >= kVoiceNoSpeechTimeout) {
      [self stopWithReason:@"no_speech"];
      return;
    }
  } else if ((now - self.lastVoice) * 1000.0 >= self.silenceMs) {
    [self stopWithReason:@"silence"];
    return;
  }
  if (elapsed >= self.maxSec) [self stopWithReason:@"max_duration"];
}

- (void)teardown {
  [self stopTicker];
  AVAudioEngine *engine = self.engine;
  if (engine) {
    @try {
      [engine.inputNode removeTapOnBus:0];
    } @catch (NSException *e) {
      /* tap was never installed */
    }
    @try {
      [engine stop];
    } @catch (NSException *e) {
      /* already stopped */
    }
  }
  self.engine = nil;
}

- (void)respond:(NSDictionary *)result {
  Respond(self.reqId, result);
  ReleaseVoiceSession(self);
}

- (void)failWithCode:(NSString *)code message:(NSString *)message {
  if (self.finished) return;
  self.finished = YES;
  [self teardown];
  [self.overlay rawStatusWithText:@"CrossDive · done" visible:YES];
  NSString *reason = @"error";
  if ([code isEqualToString:@"permission_denied"]) reason = @"permission_denied";
  else if ([code isEqualToString:@"no_microphone"]) reason = @"no_microphone";
  [self respond:@{
    @"ok": @NO,
    @"code": code ?: @"error",
    @"reason": reason,
    @"message": message ?: @"voice capture failed",
    @"rmsPeak": @(self.rmsPeak),
  }];
}

- (void)stopWithReason:(NSString *)reason {
  if (self.finished) return;
  self.finished = YES;
  [self teardown];
  [self.overlay rawStatusWithText:@"CrossDive · done" visible:YES];

  double durMs = (CFAbsoluteTimeGetCurrent() - self.started) * 1000.0;
  if (durMs < 0) durMs = 0;

  if ([reason isEqualToString:@"no_speech"]) {
    [self respond:@{
      @"ok": @NO,
      @"code": @"silence_timeout",
      @"reason": @"silence_timeout",
      @"message": [NSString stringWithFormat:@"no speech detected in the first %.0fs", kVoiceNoSpeechTimeout],
      @"durationMs": @((long long)llround(durMs)),
      @"rmsPeak": @(self.rmsPeak),
    }];
    return;
  }

  NSData *wav = MakeWav16kMono(self.pcm);
  BOOL wrote = wav && [wav writeToFile:self.outPath atomically:YES];
  if (!wrote) {
    [self respond:@{
      @"ok": @NO,
      @"code": @"error",
      @"reason": @"error",
      @"message": @"could not write the recorded WAV file",
      @"durationMs": @((long long)llround(durMs)),
      @"rmsPeak": @(self.rmsPeak),
    }];
    return;
  }

  NSMutableDictionary *out = [NSMutableDictionary dictionary];
  out[@"ok"] = @YES;
  out[@"path"] = self.outPath;
  out[@"durationMs"] = @((long long)llround(durMs));
  out[@"rmsPeak"] = @(self.rmsPeak);
  out[@"spoke"] = @(self.spoke);
  out[@"sampleRate"] = @(kVoiceSampleRate);
  out[@"channels"] = @1;
  out[@"bitsPerSample"] = @16;
  if ([reason isEqualToString:@"max_duration"]) out[@"reason"] = @"max_duration";
  else if ([reason isEqualToString:@"esc"]) out[@"reason"] = @"esc";
  [self respond:out];
}

@end

/* ---------------------------------------------------------------- *
 * voice_listen
 * ---------------------------------------------------------------- */

@interface CDVoiceListener : NSObject
@property(nonatomic, copy) NSString *reqId;
@property(nonatomic, copy) NSString *lang;
@property(nonatomic, strong) CDOverlay *overlay;
@property(nonatomic, strong) AVAudioEngine *engine;
@property(nonatomic, strong) SFSpeechRecognizer *recognizer;
@property(nonatomic, strong) SFSpeechAudioBufferRecognitionRequest *request;
@property(nonatomic, strong) SFSpeechRecognitionTask *task;
@property(nonatomic, copy) NSString *text;
@property(nonatomic) BOOL onDevice;
@property(nonatomic) BOOL finished;
@property(nonatomic) double started;
@property(nonatomic) double maxSec;
@property(nonatomic, strong) dispatch_source_t ticker;
- (void)startWithId:(NSString *)reqId params:(NSDictionary *)params overlay:(CDOverlay *)overlay;
@end

@implementation CDVoiceListener

- (void)startWithId:(NSString *)reqId params:(NSDictionary *)params overlay:(CDOverlay *)overlay {
  self.reqId = reqId ?: @"?";
  self.overlay = overlay;
  self.text = @"";
  self.finished = NO;
  self.onDevice = NO;
  self.lang = nil;
  NSString *lang = [params[@"lang"] isKindOfClass:[NSString class]] ? params[@"lang"] : nil;

  double maxSec = [params[@"maxSec"] doubleValue];
  self.maxSec = maxSec > 0 ? MIN(maxSec, 120.0) : 20.0;
  gVoiceEscHit = NO;

  __weak CDVoiceListener *weak = self;
  RequestMicAccess(^(BOOL micGranted) {
    CDVoiceListener *strong = weak;
    if (!strong || strong.finished) return;
    if (!micGranted) {
      [strong failWithCode:@"permission_denied"
                   message:@"microphone access not granted — allow CrossDive in System Settings > Privacy & Security > Microphone"];
      return;
    }
    RequestSpeechAccess(^(BOOL speechGranted) {
      CDVoiceListener *inner = weak;
      if (!inner || inner.finished) return;
      if (!speechGranted) {
        [inner failWithCode:@"permission_denied"
                    message:@"speech recognition access not granted — allow CrossDive in System Settings > Privacy & Security > Speech Recognition"];
        return;
      }
      inner.lang = lang;
      [inner beginListening];
    });
  });
}

- (void)failWithCode:(NSString *)code message:(NSString *)message {
  [self finishWithReason:nil code:code message:message];
}

- (void)finishWithReason:(NSString *)reason code:(NSString *)code message:(NSString *)message {
  if (self.finished) return;
  self.finished = YES;
  [self teardown];
  [self.overlay rawStatusWithText:@"CrossDive · done" visible:YES];

  NSMutableDictionary *out = [NSMutableDictionary dictionary];
  out[@"text"] = self.text ?: @"";
  out[@"onDevice"] = @(self.onDevice);
  if (code) {
    out[@"ok"] = @NO;
    out[@"code"] = code;
    out[@"message"] = message ?: @"speech recognition failed";
  } else {
    out[@"ok"] = @YES;
  }
  if (reason.length) out[@"reason"] = reason;
  Respond(self.reqId, out);
  ReleaseVoiceSession(self);
}

- (void)beginListening {
  if (self.finished) return;
  if (@available(macOS 10.15, *)) {
    /* ok: SFSpeechRecognizer exists */
  } else {
    [self failWithCode:@"speech_unavailable" message:@"SFSpeechRecognizer requires macOS 10.15 or newer"];
    return;
  }

  NSString *langID = self.lang.length ? self.lang : SystemSpeechLocaleID();
  self.lang = langID;
  SFSpeechRecognizer *recognizer =
      [[SFSpeechRecognizer alloc] initWithLocale:[NSLocale localeWithLocaleIdentifier:langID]];
  if (!recognizer) {
    [self failWithCode:@"speech_unavailable"
               message:[NSString stringWithFormat:@"no speech recognizer exists for locale \"%@\"", langID]];
    return;
  }
  if (!recognizer.isAvailable) {
    [self failWithCode:@"speech_unavailable"
               message:[NSString stringWithFormat:@"the speech recognizer for \"%@\" is unavailable "
                                                  @"(on-device language pack missing, or Siri/dictation disabled)", langID]];
    return;
  }

  AVAudioEngine *engine = [[AVAudioEngine alloc] init];
  AVAudioFormat *inFormat = nil;
  @try {
    inFormat = [engine.inputNode outputFormatForBus:0];
  } @catch (NSException *e) {
    inFormat = nil;
  }
  if (!inFormat || inFormat.sampleRate <= 0 || inFormat.channelCount == 0) {
    [self failWithCode:@"error" message:@"no audio input device is available"];
    return;
  }

  SFSpeechAudioBufferRecognitionRequest *req = [[SFSpeechAudioBufferRecognitionRequest alloc] init];
  req.shouldReportPartialResults = YES;
  req.taskHint = SFSpeechRecognitionTaskHintDictation;
  BOOL onDevice = NO;
  if (@available(macOS 10.15, *)) {
    onDevice = recognizer.supportsOnDeviceRecognition;
    if (onDevice) req.requiresOnDeviceRecognition = YES; /* fully offline */
  }
  self.onDevice = onDevice;
  self.recognizer = recognizer;
  self.request = req;
  self.engine = engine;

  __weak CDVoiceListener *weak = self;
  SFSpeechRecognitionTask *task = [recognizer recognitionTaskWithRequest:req
                                                          resultHandler:^(SFSpeechRecognitionResult *result,
                                                                          NSError *error) {
                                                            dispatch_async(dispatch_get_main_queue(), ^{
                                                              [weak handleResult:result error:error];
                                                            });
                                                          }];
  if (!task) {
    self.engine = nil;
    [self failWithCode:@"speech_unavailable" message:@"the speech recognizer refused to start a task"];
    return;
  }
  self.task = task;

  @try {
    [engine.inputNode installTapOnBus:0
                           bufferSize:2048
                               format:inFormat
                                block:^(AVAudioPCMBuffer *buf, AVAudioTime *when) {
                                  (void)when;
                                  CDVoiceListener *strong = weak;
                                  if (!strong || strong.finished) return;
                                  @try {
                                    [strong.request appendAudioPCMBuffer:buf];
                                  } @catch (NSException *e) {
                                    /* request already ended */
                                  }
                                }];
  } @catch (NSException *e) {
    [self failWithCode:@"error"
               message:[NSString stringWithFormat:@"could not tap the input device: %@", e.reason ?: @"unknown"]];
    return;
  }

  NSError *startErr = nil;
  if (![engine startAndReturnError:&startErr]) {
    [self failWithCode:@"error"
               message:[NSString stringWithFormat:@"audio engine would not start: %@",
                                                  startErr.localizedDescription ?: @"unknown"]];
    return;
  }

  self.started = CFAbsoluteTimeGetCurrent();
  [self.overlay rawStatusWithText:@"🎤 Listening… · Esc×2 Stop" visible:YES];
  [self startTicker];
}

- (void)handleResult:(SFSpeechRecognitionResult *)result error:(NSError *)error {
  if (self.finished) return;
  if (result) {
    NSString *text = result.bestTranscription.formattedString ?: @"";
    if (![text isEqualToString:(self.text ?: @"")]) {
      self.text = text;
      if (text.length) {
        EmitVoicePartial(text);
        NSString *pill = [NSString stringWithFormat:@"🎤 \"%@\"", VoiceLast28(text)];
        [self.overlay rawStatusWithText:pill visible:YES];
      }
    }
    if (result.isFinal) [self finishWithReason:nil code:nil message:nil];
    return;
  }
  if (!error) return;
  if (self.text.length) {
    /* We already have words on screen; an error after that is not a failure. */
    [self finishWithReason:nil code:nil message:nil];
    return;
  }
  long code = (long)error.code;
  BOOL nothingHeard = ([error.domain isEqualToString:@"kAFAssistantErrorDomain"] && (code == 1110 || code == 203));
  if (nothingHeard) {
    [self finishWithReason:nil code:nil message:nil]; /* ok:true, text:"" */
    return;
  }
  [self failWithCode:@"speech_unavailable"
             message:[NSString stringWithFormat:@"recognizer error %@/%ld: %@",
                                                error.domain ?: @"?",
                                                code,
                                                error.localizedDescription ?: @"unknown"]];
}

- (void)startTicker {
  if (self.ticker) return;
  dispatch_source_t t = dispatch_source_create(DISPATCH_SOURCE_TYPE_TIMER, 0, 0, dispatch_get_main_queue());
  dispatch_source_set_timer(t,
                            dispatch_time(DISPATCH_TIME_NOW, (int64_t)(kVoiceOverlayRefresh * NSEC_PER_SEC)),
                            (uint64_t)(kVoiceOverlayRefresh * NSEC_PER_SEC),
                            (uint64_t)(0.02 * NSEC_PER_SEC));
  __weak CDVoiceListener *weak = self;
  dispatch_source_set_event_handler(t, ^{
    CDVoiceListener *strong = weak;
    if (!strong || strong.finished) return;
    if (gVoiceEscHit) {
      [strong finishWithReason:@"esc" code:nil message:nil];
      return;
    }
    if ((CFAbsoluteTimeGetCurrent() - strong.started) >= strong.maxSec) {
      [strong finishWithReason:@"max_duration" code:nil message:nil];
    }
  });
  self.ticker = t;
  dispatch_resume(t);
}

- (void)stopTicker {
  if (!self.ticker) return;
  dispatch_source_cancel(self.ticker);
  self.ticker = nil;
}

- (void)teardown {
  [self stopTicker];
  SFSpeechAudioBufferRecognitionRequest *req = self.request;
  AVAudioEngine *engine = self.engine;
  SFSpeechRecognitionTask *task = self.task;
  self.request = nil;
  self.engine = nil;
  self.task = nil;
  @try {
    [req endAudio];
  } @catch (NSException *e) {
    /* already ended */
  }
  if (engine) {
    @try {
      [engine.inputNode removeTapOnBus:0];
    } @catch (NSException *e) {
      /* tap was never installed */
    }
    @try {
      [engine stop];
    } @catch (NSException *e) {
      /* already stopped */
    }
  }
  @try {
    [task cancel];
  } @catch (NSException *e) {
    /* already finished */
  }
}

@end

#pragma mark - Command handling

static NSDictionary *HandleCommand(NSString *cmd, NSDictionary *params, CDOverlay *overlay, BOOL *shouldExit) {
  NSScreen *screen = [NSScreen screens].firstObject ?: [NSScreen mainScreen];
  NSRect sf = screen.frame;
  CGSize screenSize = CGSizeMake(sf.size.width, sf.size.height);

  if ([cmd isEqualToString:@"ping"]) {
    return @{@"pong": @YES, @"version": kVersion, @"pid": @(getpid()),
             @"platform": @"macos", @"screenWidth": @(screenSize.width), @"screenHeight": @(screenSize.height)};
  }

  if ([cmd isEqualToString:@"permissions"]) {
    BOOL ax = AXIsProcessTrusted();
    BOOL rec = CGPreflightScreenCaptureAccess();
    NSMutableArray *hints = [NSMutableArray array];
    if (!ax) {
      [hints addObject:@"open \"x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility\""];
    }
    if (!rec) {
      [hints addObject:@"open \"x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture\""];
    }
    /* Optional voice fields: additive only, `accessibility`/`screenRecording`
       keep their exact meaning so `crossdive doctor` stays compatible. */
    BOOL mic = [AVCaptureDevice authorizationStatusForMediaType:AVMediaTypeAudio] ==
               AVAuthorizationStatusAuthorized;
    BOOL speech = [SFSpeechRecognizer authorizationStatus] ==
                  SFSpeechRecognizerAuthorizationStatusAuthorized;
    if (!mic) {
      [hints addObject:@"open \"x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone\""];
    }
    if (!speech) {
      [hints addObject:@"open \"x-apple.systempreferences:com.apple.preference.security?Privacy_SpeechRecognition\""];
    }
    return @{@"accessibility": @(ax),
             @"screenRecording": @(rec),
             @"microphone": @(mic),
             @"speechRecognition": @(speech),
             @"hints": hints};
  }

  if ([cmd isEqualToString:@"screen"]) {
    NSWorkspace *ws = [NSWorkspace sharedWorkspace];
    NSRunningApplication *front = ws.frontmostApplication;
    NSString *appName = front.localizedName ?: @"unknown";
    NSMutableArray *elements = [NSMutableArray array];
    NSDictionary *info = @{@"note": @"unavailable: no foreground application"};
    if (front && AXIsProcessTrusted()) {
      info = FocusedWindowInfo(front.processIdentifier, screenSize, elements) ?: @{};
    } else if (front && !AXIsProcessTrusted()) {
      info = @{@"activeApp": appName, @"note": @"accessibility permission not granted"};
    }
    NSMutableDictionary *result = [NSMutableDictionary dictionary];
    result[@"activeApp"] = info[@"activeApp"] ?: appName;
    if (info[@"windowTitle"]) result[@"windowTitle"] = info[@"windowTitle"];
    if (info[@"windowId"]) result[@"windowId"] = info[@"windowId"];
    result[@"width"] = @(screenSize.width);
    result[@"height"] = @(screenSize.height);
    result[@"elements"] = elements;
    if (info[@"note"]) result[@"note"] = info[@"note"];
    if ([info[@"note"] hasPrefix:@"unavailable:"] || !AXIsProcessTrusted()) return result;
    NSNumber *includeImage = params[@"includeImage"];
    if ([includeImage boolValue] && CGPreflightScreenCaptureAccess()) {
      int maxWidth = [params[@"maxWidth"] intValue] ?: 1280;
      NSDictionary *shot = CaptureScreenJPEG(maxWidth, 0.72);
      if (shot) {
        result[@"screenshotBase64"] = shot[@"base64"];
        result[@"screenshotMime"] = shot[@"mimeType"];
        result[@"screenshotWidth"] = shot[@"width"];
        result[@"screenshotHeight"] = shot[@"height"];
      }
    } else if ([includeImage boolValue]) {
      result[@"note"] = @"screen recording permission not granted";
    }
    return result;
  }

  if ([cmd isEqualToString:@"screenshot"]) {
    if (!CGPreflightScreenCaptureAccess()) return @{@"error": @"screen recording permission not granted"};
    int maxWidth = [params[@"maxWidth"] intValue] ?: 1280;
    NSDictionary *shot = CaptureScreenJPEG(maxWidth, 0.72);
    return shot ?: @{};
  }

  if ([@[@"click", @"move", @"drag", @"scroll", @"type", @"key"] containsObject:cmd]) {
    if (!AXIsProcessTrusted()) return @{@"error": @"accessibility permission not granted"};
    if (!MatchesTarget(params)) return @{@"error": @"unavailable: 前台窗口已变更或无法确认，请重新读屏，勿自动重试输入"};
  }

  if ([cmd isEqualToString:@"click"] || [cmd isEqualToString:@"move"] || [cmd isEqualToString:@"drag"]) {
    double px = [params[@"px"] doubleValue];
    double py = [params[@"py"] doubleValue];
    NSString *button = params[@"button"] ?: @"left";
    CGMouseButton btn = kCGMouseButtonLeft;
    if ([button isEqualToString:@"right"]) btn = kCGMouseButtonRight;
    else if ([button isEqualToString:@"middle"]) btn = kCGMouseButtonCenter;
    CGPoint p = CGPointMake(px, py);

    if ([cmd isEqualToString:@"move"]) {
      PostMouse(kCGEventMouseMoved, p, btn, NO);
      return @{@"ok": @YES, @"px": @(px), @"py": @(py)};
    }

    if ([cmd isEqualToString:@"drag"]) {
      CGPoint from = CGPointMake([params[@"fromPx"] doubleValue], [params[@"fromPy"] doubleValue]);
      PostMouse(kCGEventMouseMoved, from, btn, NO);
      PostMouse(kCGEventLeftMouseDown, from, btn, YES);
      usleep(20000);
      PostMouse(kCGEventLeftMouseDragged, p, btn, YES);
      usleep(30000);
      PostMouse(kCGEventLeftMouseUp, p, btn, NO);
      return @{@"ok": @YES, @"fromPx": @(from.x), @"fromPy": @(from.y), @"px": @(px), @"py": @(py)};
    }

    int clicks = [params[@"double"] boolValue] ? 2 : 1;
    CGEventType downType = (btn == kCGMouseButtonRight) ? kCGEventRightMouseDown : kCGEventLeftMouseDown;
    CGEventType upType = (btn == kCGMouseButtonRight) ? kCGEventRightMouseUp : kCGEventLeftMouseUp;
    PostMouse(kCGEventMouseMoved, p, btn, NO);
    usleep(10000);
    for (int i = 0; i < clicks; i++) {
      if (!MatchesTarget(params)) return @{@"error": @"点击中断，窗口已变化。请核对且勿重试"};
      CGEventRef down = MakeMouse(downType, p, btn);
      CGEventSetIntegerValueField(down, kCGMouseEventClickState, clicks);
      CGEventPost(kCGHIDEventTap, down);
      CFRelease(down);
      usleep(12000);
      CGEventRef up = MakeMouse(upType, p, btn);
      CGEventSetIntegerValueField(up, kCGMouseEventClickState, clicks);
      CGEventPost(kCGHIDEventTap, up);
      CFRelease(up);
      if (i + 1 < clicks) usleep(70000);
    }
    return @{@"ok": @YES, @"px": @(px), @"py": @(py), @"clicks": @(clicks)};
  }

  if ([cmd isEqualToString:@"scroll"]) {
    NSString *dir = params[@"direction"] ?: @"down";
    int amount = [params[@"amount"] intValue] ?: 3;
    if (params[@"px"]) PostMouse(kCGEventMouseMoved, CGPointMake([params[@"px"] doubleValue], [params[@"py"] doubleValue]), kCGMouseButtonLeft, NO);
    int32_t dy = 0, dx = 0;
    if ([dir isEqualToString:@"up"]) dy = amount;
    else if ([dir isEqualToString:@"down"]) dy = -amount;
    else if ([dir isEqualToString:@"left"]) dx = amount;
    else if ([dir isEqualToString:@"right"]) dx = -amount;
    CGEventRef ev = CGEventCreateScrollWheelEvent(NULL, kCGScrollEventUnitLine, 2, dy, dx);
    CGEventSetIntegerValueField(ev, kCGEventSourceUserData, kSelfMarker);
    CGEventPost(kCGHIDEventTap, ev);
    CFRelease(ev);
    return @{@"ok": @YES, @"direction": dir, @"amount": @(amount)};
  }

  if ([cmd isEqualToString:@"type"]) {
    NSString *text = params[@"text"] ?: @"";
    if (!text.length) return @{@"ok": @YES, @"chars": @0};
    BOOL ok = TypeString(text, params);
    if (!ok) return @{@"error": @"输入中断，文字可能已部分输入。请重新读屏，勿自动重试"};
    if (ok && [params[@"pressEnter"] boolValue]) {
      if (!MatchesTarget(params)) return @{@"error": @"已输入文字，窗口已变化，未发送 Enter，请核对且勿重试"};
      ok = SendKey(@"enter");
    }
    return @{@"ok": @(ok), @"chars": @(text.length)};
  }

  if ([cmd isEqualToString:@"key"]) {
    NSString *keys = params[@"keys"] ?: @"";
    BOOL ok = SendKey(keys);
    if (!ok) return @{@"error": [NSString stringWithFormat:@"unsupported key combo: %@", keys]};
    return @{@"ok": @YES, @"keys": keys};
  }

  if ([cmd isEqualToString:@"windows"]) {
    NSMutableArray *out = [NSMutableArray array];
    CFArrayRef list = CGWindowListCopyWindowInfo(kCGWindowListOptionOnScreenOnly | kCGWindowListExcludeDesktopElements, kCGNullWindowID);
    if (list) {
      NSRunningApplication *front = [NSWorkspace sharedWorkspace].frontmostApplication;
      for (NSDictionary *w in (__bridge_transfer NSArray *)list) {
        NSDictionary *b = w[(id)kCGWindowBounds];
        if (!b) continue;
        NSNumber *layer = w[(id)kCGWindowLayer];
        if (layer && layer.intValue != 0) continue;
        pid_t owner = [w[(id)kCGWindowOwnerPID] intValue];
        [out addObject:@{
          @"id": w[(id)kCGWindowNumber] ?: @0,
          @"title": w[(id)kCGWindowName] ?: @"",
          @"app": w[(id)kCGWindowOwnerName] ?: @"",
          @"pid": @(owner),
          @"x": b[@"X"] ?: @0,
          @"y": b[@"Y"] ?: @0,
          @"width": b[@"Width"] ?: @0,
          @"height": b[@"Height"] ?: @0,
          @"focused": @(front && front.processIdentifier == owner),
        }];
        if (out.count >= 40) break;
      }
    }
    return @{@"windows": out};
  }

  if ([cmd isEqualToString:@"focus"]) {
    pid_t pid = [params[@"pid"] intValue];
    if (pid > 0) {
      NSRunningApplication *app = [NSRunningApplication runningApplicationWithProcessIdentifier:pid];
      BOOL ok = app ? [app activateWithOptions:NSApplicationActivateIgnoringOtherApps] : NO;
      return @{@"ok": @(ok), @"pid": @(pid)};
    }
    NSString *name = params[@"app"] ?: @"";
    for (NSRunningApplication *app in [NSWorkspace sharedWorkspace].runningApplications) {
      if (name.length && [app.localizedName localizedCaseInsensitiveContainsString:name]) {
        BOOL ok = [app activateWithOptions:NSApplicationActivateIgnoringOtherApps];
        return @{@"ok": @(ok), @"pid": @(app.processIdentifier), @"app": app.localizedName ?: @""};
      }
    }
    return @{@"error": @"no matching application"};
  }

  if ([cmd isEqualToString:@"overlay_status"]) {
    NSString *text = params[@"text"] ?: @"";
    BOOL visible = params[@"visible"] == nil ? YES : [params[@"visible"] boolValue];
    [overlay statusWithText:text visible:visible];
    return @{@"ok": @YES, @"visible": @(visible), @"text": text};
  }

  if ([cmd isEqualToString:@"overlay_flash"]) {
    double px = [params[@"px"] doubleValue];
    double py = [params[@"py"] doubleValue];
    [overlay flashAt:CGPointMake(px, py) label:params[@"label"]];
    return @{@"ok": @YES, @"px": @(px), @"py": @(py)};
  }

  if ([cmd isEqualToString:@"overlay_hide"]) {
    [overlay hideAll];
    return @{@"ok": @YES};
  }

  if ([cmd isEqualToString:@"shutdown"]) {
    *shouldExit = YES;
    [overlay hideAll];
    return @{@"ok": @YES};
  }

  return @{@"error": [NSString stringWithFormat:@"unknown cmd: %@", cmd]};
}

#pragma mark - Esc×2

static CFAbsoluteTime gLastEsc = 0;
static CDOverlay *gOverlay = nil;

static void InstallEscMonitor(void) {
  [NSEvent addGlobalMonitorForEventsMatchingMask:NSEventMaskKeyDown
                                         handler:^(NSEvent *event) {
    if (event.keyCode != 53) return;
    /* Ignore our own synthesized events. */
    CGEventRef cg = event.CGEvent;
    if (cg && CGEventGetIntegerValueField(cg, kCGEventSourceUserData) == kSelfMarker) return;
    CFAbsoluteTime now = CFAbsoluteTimeGetCurrent();
    if (gLastEsc > 0 && (now - gLastEsc) <= 0.5) {
      gLastEsc = 0;
      /* Voice sessions poll this on their next tick and stop immediately with
         reason "esc" instead of waiting for silence/maxSec. */
      gVoiceEscHit = YES;
      [gOverlay hideAll];
      EmitEvent(@"emergency_stop", @"esc_double_tap");
    } else {
      gLastEsc = now;
    }
  }];
}

#pragma mark - main

/* Secure-field regression proof (P1-2) — no password dialog required:
 *   /tmp/helper --self-test-secure
 * Feeds role/subrole/value triples through the exact SecureFieldValue the AX
 * walk uses and reports whether the value attribute was read. Exit 0 only when
 * every secure case reports valueRead:false / reads:0 and no plaintext leaks. */
static int RunSecureSelfTest(void) {
  NSArray<NSArray<NSString *> *> *inputs = @[
    @[ @"AXTextField", @"AXSecureTextField", @"hunter2" ], /* NSSecureTextField: subrole only */
    @[ @"AXSecureTextField", @"", @"hunter2" ],            /* role-based password field */
    @[ @"AXTextField", @"AXSearchField", @"hello" ],       /* plain: value MUST be read */
    @[ @"AXTextArea", @"", @"body text" ],                 /* plain: value MUST be read */
  ];

  NSMutableArray *cases = [NSMutableArray array];
  BOOL verified = YES;
  for (NSArray<NSString *> *input in inputs) {
    NSString *role = input[0];
    NSString *subrole = input[1];
    NSString *secret = input[2];
    __block int reads = 0;
    NSDictionary *out = SecureFieldValue(role, subrole, ^NSString *{
      reads += 1;
      return secret;
    });
    BOOL secure = [out[@"secure"] boolValue];
    BOOL valueRead = [out[@"valueRead"] boolValue];
    NSString *value = out[@"value"] ?: @"";
    BOOL leaked = secure && [value isEqualToString:secret];
    if (secure && (valueRead || reads > 0 || leaked)) verified = NO;
    if (!secure && (!valueRead || reads != 1)) verified = NO;
    [cases addObject:@{
      @"role": role ?: @"",
      @"subrole": subrole ?: @"",
      @"secure": @(secure),
      @"valueRead": @(valueRead),
      @"reads": @(reads),
      @"value": value,
    }];
  }

  NSDictionary *payload = @{@"ok": @(verified), @"cmd": @"self-test-secure", @"cases": cases};
  NSError *err = nil;
  NSData *json = [NSJSONSerialization dataWithJSONObject:payload options:0 error:&err];
  if (!json) return 2;
  fwrite(json.bytes, 1, json.length, stdout);
  fputc('\n', stdout);
  fflush(stdout);
  return verified ? 0 : 1;
}

/* WAV-encoder self proof — no microphone, no TCC:
 *   /tmp/helper --self-test-wav /tmp/x.wav
 * Feeds a synthesized 48 kHz stereo tone through the exact PCM16At16k +
 * MakeWav16kMono pair voice_record uses, writes the file, and prints the size,
 * RMS and the first 44 header bytes so the layout can be checked byte by byte.
 * Exit 0 only when the header is a real 16 kHz / 16-bit / mono PCM RIFF. */
static int RunWavSelfTest(const char *outFile) {
  AVAudioFormat *inFormat = [[AVAudioFormat alloc] initWithCommonFormat:AVAudioPCMFormatFloat32
                                                            sampleRate:48000.0
                                                              channels:2
                                                           interleaved:NO];
  AVAudioFrameCount frames = 48000; /* 1.0 s */
  AVAudioPCMBuffer *buf = [[AVAudioPCMBuffer alloc] initWithPCMFormat:inFormat frameCapacity:frames];
  if (!buf || !buf.floatChannelData) return 3;
  buf.frameLength = frames;
  for (AVAudioFrameCount i = 0; i < frames; i++) {
    float v = 0.4f * sinf(2.0f * (float)M_PI * 400.0f * (float)i / 48000.0f);
    buf.floatChannelData[0][i] = v;
    buf.floatChannelData[1][i] = v;
  }

  float rms = 0.f;
  NSData *pcm = PCM16At16k(buf, &rms);
  NSData *wav = MakeWav16kMono(pcm);
  NSString *path = outFile ? [NSString stringWithUTF8String:outFile] : @"/tmp/crossdive-selftest.wav";
  BOOL wrote = wav && [wav writeToFile:path atomically:YES];

  const uint8_t *b = (const uint8_t *)wav.bytes;
  BOOL headerOK = wav.length >= 44 && memcmp(b, "RIFF", 4) == 0 && memcmp(b + 8, "WAVE", 4) == 0 &&
                  memcmp(b + 12, "fmt ", 4) == 0 && memcmp(b + 36, "data", 4) == 0 &&
                  b[20] == 1 && b[21] == 0 &&                  /* PCM */
                  b[22] == 1 && b[23] == 0 &&                  /* mono */
                  b[24] == 0x80 && b[25] == 0x3E &&            /* 16000 LE */
                  b[34] == 16 && b[35] == 0;                   /* 16-bit */

  NSMutableString *hex = [NSMutableString string];
  for (NSUInteger i = 0; i < 44 && i < wav.length; i++) [hex appendFormat:@"%02x", b[i]];

  NSDictionary *payload = @{
    @"ok": @((BOOL)(wrote && headerOK)),
    @"cmd": @"self-test-wav",
    @"path": path,
    @"bytes": @(wav.length),
    @"pcmBytes": @(pcm.length),
    @"rms": @(rms),
    @"headerHex": hex,
  };
  NSError *err = nil;
  NSData *json = [NSJSONSerialization dataWithJSONObject:payload options:0 error:&err];
  if (!json) return 2;
  fwrite(json.bytes, 1, json.length, stdout);
  fputc('\n', stdout);
  fflush(stdout);
  return (wrote && headerOK) ? 0 : 1;
}

int main(int argc, const char *argv[]) {
  @autoreleasepool {
    /* A scoped TCC preflight must not start AppKit, the Esc monitor or audio. */
    if (argc == 3 && strcmp(argv[1], "--check-permission") == 0) {
      NSString *key = [NSString stringWithUTF8String:argv[2]];
      BOOL granted;
      if ([key isEqualToString:@"accessibility"]) {
        granted = AXIsProcessTrusted();
      } else if ([key isEqualToString:@"screen-recording"]) {
        granted = CGPreflightScreenCaptureAccess();
      } else if ([key isEqualToString:@"input-monitoring"]) {
        granted = CGPreflightListenEventAccess();
      } else if ([key isEqualToString:@"microphone"]) {
        granted = [AVCaptureDevice authorizationStatusForMediaType:AVMediaTypeAudio] ==
                  AVAuthorizationStatusAuthorized;
      } else if ([key isEqualToString:@"speech"]) {
        granted = [SFSpeechRecognizer authorizationStatus] == SFSpeechRecognizerAuthorizationStatusAuthorized;
      } else {
        return 1;
      }
      EmitLine(@{@"id": key, @"granted": @(granted)});
      return 0;
    }
    if (argc > 1 && strcmp(argv[1], "--self-test-secure") == 0) {
      return RunSecureSelfTest();
    }
    if (argc > 2 && strcmp(argv[1], "--self-test-wav") == 0) {
      return RunWavSelfTest(argv[2]);
    }
    /* Throwaway TCC prober spawned by PromptOutOfProcess; never speaks JSON. */
    if (argc > 2 && strcmp(argv[1], "--voice-auth") == 0) {
      return RunVoiceAuthProbe(argv[2]);
    }

    [NSApplication sharedApplication];
    [NSApp setActivationPolicy:NSApplicationActivationPolicyAccessory];

    CDOverlay *overlay = [[CDOverlay alloc] init];
    gOverlay = overlay;
    InstallEscMonitor();

    EmitEvent(@"ready", nil);

    dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
      char *line = NULL;
      size_t cap = 0;
      ssize_t len;
      while ((len = getline(&line, &cap, stdin)) > 0) {
        if (len > 0 && line[len - 1] == '\n') line[len - 1] = '\0';
        if (len <= 1) continue;
        @autoreleasepool {
          NSData *data = [NSData dataWithBytes:line length:strlen(line)];
          NSError *err = nil;
          id parsed = [NSJSONSerialization JSONObjectWithData:data options:0 error:&err];
          if (![parsed isKindOfClass:[NSDictionary class]]) {
            RespondError(@"?", @"malformed JSON request", @"bad_request");
            continue;
          }
          NSDictionary *req = (NSDictionary *)parsed;
          NSString *reqId = req[@"id"] ?: @"?";
          NSString *cmd = req[@"cmd"] ?: @"";
          NSDictionary *params = [req[@"params"] isKindOfClass:[NSDictionary class]] ? req[@"params"] : @{};

          /* Voice commands run for seconds and need the main run loop (timers,
             overlay, TCC callbacks). Routing them through dispatch_sync(main)
             like the rest would deadlock the reader thread, so they are started
             asynchronously and answer later from the main queue. */
          if ([cmd isEqualToString:@"voice_record"] || [cmd isEqualToString:@"voice_listen"]) {
            NSString *voiceId = reqId;
            NSDictionary *voiceParams = params;
            BOOL record = [cmd isEqualToString:@"voice_record"];
            dispatch_async(dispatch_get_main_queue(), ^{
              @autoreleasepool {
                if (record) {
                  CDVoiceRecorder *session = [[CDVoiceRecorder alloc] init];
                  HoldVoiceSession(session);
                  [session startWithId:voiceId params:voiceParams overlay:overlay];
                } else {
                  CDVoiceListener *session = [[CDVoiceListener alloc] init];
                  HoldVoiceSession(session);
                  [session startWithId:voiceId params:voiceParams overlay:overlay];
                }
              }
            });
            continue;
          }

          __block NSDictionary *result = nil;
          __block BOOL exitNow = NO;
          if ([NSThread isMainThread]) {
            result = HandleCommand(cmd, params, overlay, &exitNow);
          } else {
            dispatch_sync(dispatch_get_main_queue(), ^{
              result = HandleCommand(cmd, params, overlay, &exitNow);
            });
          }
          if (result[@"error"]) {
            RespondError(reqId, result[@"error"], @"cmd_failed");
          } else {
            Respond(reqId, result);
          }
          if (exitNow) {
            free(line);
            dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(0.15 * NSEC_PER_SEC)),
                           dispatch_get_main_queue(), ^{ exit(0); });
            return;
          }
        }
      }
      free(line);
      /* stdin closed while a recording/transcription is still running (a shell
         one-liner piping a single request does exactly that): let it finish and
         answer instead of killing the process mid-session. */
      for (int i = 0; i < 2600; i++) {
        __block BOOL busy = NO;
        dispatch_sync(dispatch_get_main_queue(), ^{
          busy = gVoiceSessions.count > 0;
        });
        if (!busy) break;
        usleep(50000);
      }
      exit(0);
    });

    [NSApp run];
  }
  return 0;
}
