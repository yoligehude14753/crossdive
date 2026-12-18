#import <Foundation/Foundation.h>
#import <AppKit/AppKit.h>
#import <CoreGraphics/CoreGraphics.h>

static double nowMs(void){ return [[NSDate date] timeIntervalSince1970]*1000.0; }

// ptr get | warp x y | sample <dur_ms> <out.tsv> <target_pid>
int main(int argc, char **argv){
  @autoreleasepool {
    NSString *cmd = argc>1 ? [NSString stringWithUTF8String:argv[1]] : @"get";
    if ([cmd isEqualToString:@"get"]) {
      CGEventRef e = CGEventCreate(NULL); CGPoint p = CGEventGetLocation(e); CFRelease(e);
      NSPoint n = [NSEvent mouseLocation];
      printf("%.2f\t%.2f\t%.2f\t%.2f\n", p.x, p.y, n.x, n.y);
      return 0;
    }
    if ([cmd isEqualToString:@"warp"]) {
      double x=atof(argv[2]), y=atof(argv[3]);
      CGWarpMouseCursorPosition(CGPointMake(x,y));
      CGAssociateMouseAndMouseCursorPosition(true);
      usleep(20000);
      CGEventRef e = CGEventCreate(NULL); CGPoint p = CGEventGetLocation(e); CFRelease(e);
      printf("warped_to\t%.2f\t%.2f\n", p.x, p.y);
      return 0;
    }
    if ([cmd isEqualToString:@"sample"]) {
      double dur=atof(argv[2]);
      NSString *out=[NSString stringWithUTF8String:argv[3]];
      int tpid=atoi(argv[4]);
      [[NSFileManager defaultManager] createFileAtPath:out contents:nil attributes:nil];
      NSMutableString *buf=[NSMutableString stringWithString:@"epoch_ms\tcg_x\tcg_y\tfront_win\tfront_winidx\ttarget_winidx\ttarget_winid\tz_count\n"];
      double t0=nowMs(), lastW=-1e9; int lastFrontIdx=-1; NSString *fw=@"",*fi=@"",*ti=@"",*wi=@"",*zc=@"";
      int n=0;
      while(YES){
        double t=nowMs(); if(t-t0>dur) break;
        CGEventRef e=CGEventCreate(NULL); CGPoint p=e?CGEventGetLocation(e):CGPointZero; if(e)CFRelease(e);
        if(t-lastW>=50.0){
          lastW=t;
          CFArrayRef list=CGWindowListCopyWindowInfo(kCGWindowListOptionOnScreenOnly|kCGWindowListExcludeDesktopElements,kCGNullWindowID);
          int order=0,idx=-1; NSString *fwid=@"",*fwidx=@"";
          for(NSDictionary *w in (__bridge NSArray*)list){
            if([w[(id)kCGWindowLayer] intValue]!=0) continue;
            if(order==0){ fwid=w[(id)kCGWindowNumber]?[NSString stringWithFormat:@"%@",w[(id)kCGWindowNumber]]:@"?"; fwidx=w[(id)kCGWindowOwnerName]?:@"?"; }
            if([w[(id)kCGWindowOwnerPID] intValue]==tpid && idx<0){ idx=order; wi=[NSString stringWithFormat:@"%d",[w[(id)kCGWindowNumber] intValue]]; }
            order++;
          }
          if(list)CFRelease(list);
          fw=fwid; fi=fwidx; ti=[NSString stringWithFormat:@"%d",idx]; zc=[NSString stringWithFormat:@"%d",order];
        }
        [buf appendFormat:@"%.3f\t%.2f\t%.2f\t%@\t%@\t%@\t%@\t%@\n",t,p.x,p.y,fw,fi,ti,wi,zc];
        n++;
        if(buf.length>65536){ NSFileHandle *fh=[NSFileHandle fileHandleForWritingAtPath:out];[fh seekToEndOfFile];[fh writeData:[buf dataUsingEncoding:NSUTF8StringEncoding]];[fh closeFile];[buf setString:@""]; }
        usleep(1000);
      }
      NSFileHandle *fh=[NSFileHandle fileHandleForWritingAtPath:out];[fh seekToEndOfFile];[fh writeData:[buf dataUsingEncoding:NSUTF8StringEncoding]];[fh closeFile];
      printf("samples=%d\n",n);
      return 0;
    }
    fprintf(stderr,"unknown\n"); return 2;
  }
}
