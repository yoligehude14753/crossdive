// lxtest — two synthetic targets for the L1/L2 matrix
//   lxtest web     : WKWebView loading a local DOM test page (webkit target)
//   lxtest canvas  : pure NSView custom-drawn surface, no AX elements (custom-drawn target)
#import <Cocoa/Cocoa.h>
#import <WebKit/WebKit.h>

@interface CanvasView : NSView
@property int clicks;
@end
@implementation CanvasView
- (BOOL)isFlipped { return YES; }
- (void)drawRect:(NSRect)d {
  [[NSColor colorWithSRGBRed:0.07 green:0.07 blue:0.09 alpha:1] setFill];
  NSRectFill(d);
  [[NSColor colorWithSRGBRed:1 green:0.3 blue:0.18 alpha:1] setFill];
  [[NSBezierPath bezierPathWithOvalInRect:NSMakeRect(40,40,120,120)] fill];
  NSDictionary *a=@{NSFontAttributeName:[NSFont systemFontOfSize:18],NSForegroundColorAttributeName:[NSColor whiteColor]};
  [[NSString stringWithFormat:@"clicks = %d",_clicks] drawAtPoint:NSMakePoint(200,80) withAttributes:a];
  [[NSColor darkGrayColor] setStroke];
  for(int i=0;i<10;i++){ NSBezierPath *p=[NSBezierPath bezierPath]; [p moveToPoint:NSMakePoint(i*60,0)]; [p lineToPoint:NSMakePoint(i*60,400)]; [p stroke]; }
}
- (void)mouseDown:(NSEvent *)e {
  self.clicks++;
  NSPoint p=[self convertPoint:e.locationInWindow fromView:nil];
  NSString *line=[NSString stringWithFormat:@"%.3f\t%d\t%.0f\t%.0f\n",[[NSDate date] timeIntervalSince1970],_clicks,p.x,p.y];
  NSFileHandle *fh=[NSFileHandle fileHandleForWritingAtPath:@"/tmp/cmx/canvas-clicks.log"];
  if(!fh){ [[NSFileManager defaultManager] createFileAtPath:@"/tmp/cmx/canvas-clicks.log" contents:nil attributes:nil];
           fh=[NSFileHandle fileHandleForWritingAtPath:@"/tmp/cmx/canvas-clicks.log"]; }
  [fh seekToEndOfFile]; [fh writeData:[line dataUsingEncoding:NSUTF8StringEncoding]]; [fh closeFile];
  [self setNeedsDisplay:YES];
}
- (BOOL)acceptsFirstMouse:(NSEvent *)e { return YES; }
@end

@interface AppDelegate : NSObject <NSApplicationDelegate, WKNavigationDelegate>
@property NSWindow *win;
@property CanvasView *canvas;
@property WKWebView *web;
@property NSString *mode;
@property NSString *page;
@end
@implementation AppDelegate
- (void)applicationDidFinishLaunching:(NSNotification *)n {
  NSRunningApplication *prev=[[NSWorkspace sharedWorkspace] frontmostApplication];
  dispatch_after(dispatch_time(DISPATCH_TIME_NOW,200*NSEC_PER_MSEC),dispatch_get_main_queue(),^{
    NSRect f=NSMakeRect(0,0,760,620);
    self->_win=[[NSWindow alloc] initWithContentRect:f styleMask:(NSWindowStyleMaskTitled|NSWindowStyleMaskClosable|NSWindowStyleMaskResizable) backing:NSBackingStoreBuffered defer:NO];
    [self->_win setTitle:[NSString stringWithFormat:@"LxTest-%@",self->_mode]];
    [self->_win setFrameOrigin:NSMakePoint(120,120)];
    [self->_win setHidesOnDeactivate:NO];
    if([self->_mode isEqualToString:@"canvas"]){
      self->_canvas=[[CanvasView alloc] initWithFrame:f];
      [self->_win setContentView:self->_canvas];
    } else {
      WKWebViewConfiguration *cfg=[[WKWebViewConfiguration alloc] init];
      self->_web=[[WKWebView alloc] initWithFrame:f configuration:cfg];
      [self->_web setNavigationDelegate:self];
      [self->_win setContentView:self->_web];
      NSURL *u=[NSURL fileURLWithPath:self->_page];
      [self->_web loadFileURL:u allowingReadAccessToURL:[u URLByDeletingLastPathComponent]];
    }
    [self->_win makeKeyAndOrderFront:nil];
    [self->_win orderFrontRegardless];
    NSLog(@"lxtest %@ ready win=%ld prev=%@",self->_mode,(long)self->_win.windowNumber,prev.bundleIdentifier);
  });
  (void)n;
}
- (void)webView:(WKWebView *)w didFinishNavigation:(WKNavigation *)nav {
  [w evaluateJavaScript:@"document.title" completionHandler:^(id r,NSError *e){ NSLog(@"page title=%@ err=%@",r,e); }];
}
@end

int main(int argc,const char**argv){ @autoreleasepool {
  NSString *mode=argc>1?[NSString stringWithUTF8String:argv[1]]:@"web";
  NSString *page=argc>2?[NSString stringWithUTF8String:argv[2]]:@"/tmp/cmx/testpage.html";
  [NSApplication sharedApplication];
  NSString *pol=NSProcessInfo.processInfo.environment[@"LXTEST_POLICY"];
  if([pol isEqualToString:@"regular"]) [NSApp setActivationPolicy:NSApplicationActivationPolicyRegular];
  else [NSApp setActivationPolicy:NSApplicationActivationPolicyAccessory];
  AppDelegate *d=[AppDelegate new]; d.mode=mode; d.page=page;
  [NSApp setDelegate:d];
  [NSApp run];
  return 0;
}}
