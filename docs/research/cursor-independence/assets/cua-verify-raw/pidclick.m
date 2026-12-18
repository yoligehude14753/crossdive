#import <Foundation/Foundation.h>
#import <CoreGraphics/CoreGraphics.h>
// pidclick <pid> <gx> <gy> [winnum]
int main(int argc,char**argv){ @autoreleasepool{
  pid_t pid=atoi(argv[1]); double x=atof(argv[2]), y=atof(argv[3]);
  int winnum = argc>4 ? atoi(argv[4]) : 0;
  CGEventRef d=CGEventCreateMouseEvent(NULL,kCGEventLeftMouseDown,CGPointMake(x,y),kCGMouseButtonLeft);
  CGEventRef u=CGEventCreateMouseEvent(NULL,kCGEventLeftMouseUp,CGPointMake(x,y),kCGMouseButtonLeft);
  if (winnum) { CGEventSetIntegerValueField(d,kCGMouseEventWindowUnderMousePointer,winnum); CGEventSetIntegerValueField(u,kCGMouseEventWindowUnderMousePointer,winnum); }
  CGEventPostToPid(pid,d); usleep(30000); CGEventPostToPid(pid,u);
  CFRelease(d); CFRelease(u);
  usleep(150000);
  printf("posted to pid=%d at %.0f,%.0f winnum=%d\n",(int)pid,x,y,winnum);
  return 0; }}
