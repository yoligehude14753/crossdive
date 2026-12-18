// mtools — measurement + AX action tool for the macOS L1/L2 capability matrix
// Subcommands:
//   pointer get | pointer warp x y
//   sample <dur_ms> <out.tsv> <target_winid>
//   ax tree <pid> [maxdepth] [outfile]
//   ax count <pid>                  -> node count + role histogram (AX coverage metric)
//   ax press <pid> <query>          -> AXPress on first match
//   ax setval <pid> <query> <value> -> AXValue set + readback
//   ax seltext <pid> <text>         -> AXSelectedText insert on focused element + readback
//   ax selrow <pid> <rowIndex>      -> Finder: set AXSelectedRows on the first AXOutline
//   ax getattr <pid> <query> <attr> -> read attribute
//   ax focused <pid>
//   ax wins <pid>
//   keypid <pid> <text>             -> background unicode keystrokes via CGEventPostToPid
//   space list | space move <spaceid> <winid>... | space restore <winid>...
#import <Foundation/Foundation.h>
#import <AppKit/AppKit.h>
#import <CoreGraphics/CoreGraphics.h>
#import <ApplicationServices/ApplicationServices.h>
#import <dlfcn.h>

static double nowMs(void){ return [[NSDate date] timeIntervalSince1970]*1000.0; }

#pragma mark - AX helpers

static NSString *attrStr(AXUIElementRef e, CFStringRef a){
  CFTypeRef v=NULL;
  if(AXUIElementCopyAttributeValue(e,a,&v)!=kAXErrorSuccess||!v) return @"";
  NSString *s=nil;
  if(CFGetTypeID(v)==CFStringGetTypeID()) s=[NSString stringWithFormat:@"%@",(__bridge NSString*)v];
  else if(CFGetTypeID(v)==CFNumberGetTypeID()) s=[NSString stringWithFormat:@"%@",(__bridge NSNumber*)v];
  else if(CFGetTypeID(v)==CFBooleanGetTypeID()) s=[NSString stringWithFormat:@"%@",(__bridge NSNumber*)v];
  else if(CFGetTypeID(v)==AXValueGetTypeID()){
    AXValueRef av=(AXValueRef)v; AXValueType t=AXValueGetType(av);
    if(t==kAXValueCGPointType){ CGPoint p; AXValueGetValue(av,kAXValueCGPointType,&p); s=[NSString stringWithFormat:@"%.1f,%.1f",p.x,p.y]; }
    else if(t==kAXValueCGSizeType){ CGSize z; AXValueGetValue(av,kAXValueCGSizeType,&z); s=[NSString stringWithFormat:@"%.1f,%.1f",z.width,z.height]; }
    else s=@"<axvalue>";
  } else if(CFGetTypeID(v)==CFArrayGetTypeID()) s=[NSString stringWithFormat:@"<array:%ld>",(long)CFArrayGetCount((CFArrayRef)v)];
  else s=[NSString stringWithFormat:@"<%@>",CFCopyTypeIDDescription(CFGetTypeID(v))];
  CFRelease(v);
  return s;
}

static NSArray *attributeChildren(AXUIElementRef e, CFStringRef a){
  NSMutableArray *out=[NSMutableArray array];
  CFTypeRef v=NULL;
  if(AXUIElementCopyAttributeValue(e,a,&v)==kAXErrorSuccess&&v){
    if(CFGetTypeID(v)==CFArrayGetTypeID()){
      for(CFIndex i=0;i<CFArrayGetCount((CFArrayRef)v);i++){
        AXUIElementRef c=(AXUIElementRef)CFArrayGetValueAtIndex((CFArrayRef)v,i);
        if(c) [out addObject:(__bridge id)c];
      }
    }
    CFRelease(v);
  }
  return out;
}

static NSArray *childrenOf(AXUIElementRef e){
  NSMutableArray *out=[NSMutableArray array];
  AXUIElementRef app=e; // children attribute
  CFTypeRef v=NULL;
  if(AXUIElementCopyAttributeValue(app,CFSTR("AXChildren"),&v)==kAXErrorSuccess&&v){
    if(CFGetTypeID(v)==CFArrayGetTypeID()){
      for(CFIndex i=0;i<CFArrayGetCount((CFArrayRef)v);i++){
        AXUIElementRef c=(AXUIElementRef)CFArrayGetValueAtIndex((CFArrayRef)v,i);
        if(c) [out addObject:(__bridge id)c];
      }
    }
    CFRelease(v);
  }
  return out;
}

static AXUIElementRef appEl(pid_t pid){ return AXUIElementCreateApplication(pid); }

static void walkDump(AXUIElementRef e,int depth,int maxdepth,NSMutableString *out,int *count){
  if(!e||depth>maxdepth) return;
  (*count)++;
  NSString *role=attrStr(e,CFSTR("AXRole")), *sub=attrStr(e,CFSTR("AXSubrole"));
  NSString *title=attrStr(e,CFSTR("AXTitle")), *desc=attrStr(e,CFSTR("AXDescription"));
  NSString *val=attrStr(e,CFSTR("AXValue")), *help=attrStr(e,CFSTR("AXHelp"));
  NSString *pos=attrStr(e,CFSTR("AXPosition")), *size=attrStr(e,CFSTR("AXSize"));
  CFArrayRef acts=NULL; NSMutableString *actstr=[NSMutableString string];
  if(AXUIElementCopyActionNames(e,&acts)==kAXErrorSuccess&&acts){
    for(CFIndex i=0;i<CFArrayGetCount(acts);i++)
      [actstr appendFormat:@"%s%@",i?",":"",(__bridge NSString*)CFArrayGetValueAtIndex(acts,i)];
    CFRelease(acts);
  }
  NSString *ident=attrStr(e,CFSTR("AXIdentifier"));
  [out appendFormat:@"%d|%@|%@|%@|%@|%@|%@|%@|%@|%@|%@\n",depth,role,sub,title,desc,val,pos,size,actstr,help,ident];
  NSArray *kids=childrenOf(e);
  if(depth==0){
    NSMutableArray *extra=[NSMutableArray array];
    [extra addObjectsFromArray:attributeChildren(e,CFSTR("AXWindows"))];
    [extra addObjectsFromArray:attributeChildren(e,CFSTR("AXMenuBar"))];
    kids=extra;
  }
  for(id c in kids){
    if((*count)>20000) return;
    walkDump((__bridge AXUIElementRef)c,depth+1,maxdepth,out,count);
  }
}

static void collectMatches(AXUIElementRef e,int depth,int maxdepth,NSString *q,
                           NSMutableArray *hits,int *visited){
  if(!e||depth>maxdepth||!q) return;
  (*visited)++;
  if((*visited)>20000) return;
  NSString *role=attrStr(e,CFSTR("AXRole"));
  NSString *title=attrStr(e,CFSTR("AXTitle"));
  NSString *desc=attrStr(e,CFSTR("AXDescription"));
  NSString *val=attrStr(e,CFSTR("AXValue"));
  NSString *ident=attrStr(e,CFSTR("AXIdentifier"));
  NSString *hay=[NSString stringWithFormat:@"%@|%@|%@|%@|%@",role,title,desc,val,ident];
  BOOL ok=[hay rangeOfString:q options:NSCaseInsensitiveSearch].location!=NSNotFound;
  if(ok){ CFRetain(e); [hits addObject:@[[NSValue valueWithPointer:(const void *)CFBridgingRetain((__bridge id)e)],role?:@"",title?:@"",desc?:@"",val?:@""]]; }
  NSArray *kids=childrenOf(e);
  if(depth==0){
    NSMutableArray *extra=[NSMutableArray array];
    [extra addObjectsFromArray:attributeChildren(e,CFSTR("AXWindows"))];
    [extra addObjectsFromArray:attributeChildren(e,CFSTR("AXMenuBar"))];
    kids=extra;
  }
  for(id c in kids){
    collectMatches((__bridge AXUIElementRef)c,depth+1,maxdepth,q,hits,visited);
  }
}

static AXUIElementRef firstMatch(pid_t pid,NSString *q){
  AXUIElementRef app=appEl(pid);
  NSMutableArray *hits=[NSMutableArray array]; int v=0;
  collectMatches(app,0,60,q,hits,&v);
  if(hits.count==0) return NULL;
  return (AXUIElementRef)[[hits[0] objectAtIndex:0] pointerValue];
}

static NSString *axErr(AXError e){
  return [NSString stringWithFormat:@"%d",(int)e];
}

#pragma mark - sampler

typedef struct { int winid; } SampleCtx;

static int cmd_sample(double dur, NSString *out, int targetWin){
  [[NSFileManager defaultManager] createFileAtPath:out contents:nil attributes:nil];
  NSMutableString *buf=[NSMutableString stringWithString:
    @"epoch_ms\tcg_x\tcg_y\tfront_bundle\tfront_pid\tfront_win\ttarget_winidx\tzwindows\n"];
  double t0=nowMs(), lastW=-1e9;
  NSString *fb=@"",*fi=@"",*fw=@"",*ts=@"",*zc=@"";
  long n=0;
  while(YES){
    double t=nowMs(); if(t-t0>dur) break;
    CGEventRef ev=CGEventCreate(NULL); CGPoint p=ev?CGEventGetLocation(ev):CGPointZero; if(ev)CFRelease(ev);
    if(t-lastW>=40.0){
      lastW=t;
      NSRunningApplication *fr=[[NSWorkspace sharedWorkspace] frontmostApplication];
      fb=fr.bundleIdentifier.length?fr.bundleIdentifier:(fr.localizedName?:@"?");
      fi=[NSString stringWithFormat:@"%d",fr.processIdentifier];
      CFArrayRef list=CGWindowListCopyWindowInfo(kCGWindowListOptionOnScreenOnly|kCGWindowListExcludeDesktopElements,kCGNullWindowID);
      int order=0,idx=-1; NSString *fwv=@"?"; NSString *zcs=@"0";
      for(NSDictionary *w in (__bridge NSArray*)list){
        if([w[(id)kCGWindowLayer] intValue]!=0) continue;
        if(order==0) fwv=[NSString stringWithFormat:@"%@",w[(id)kCGWindowNumber]?:@"?"];
        if([w[(id)kCGWindowNumber] intValue]==targetWin && idx<0) idx=order;
        order++;
      }
      zcs=[NSString stringWithFormat:@"%d",order];
      if(list)CFRelease(list);
      fw=fwv; ts=[NSString stringWithFormat:@"%d",idx]; zc=zcs;
    }
    [buf appendFormat:@"%.3f\t%.2f\t%.2f\t%@\t%@\t%@\t%@\t%@\n",t,p.x,p.y,fb,fi,fw,ts,zc];
    n++;
    if(buf.length>65536){ NSFileHandle *fh=[NSFileHandle fileHandleForWritingAtPath:out];[fh seekToEndOfFile];[fh writeData:[buf dataUsingEncoding:NSUTF8StringEncoding]];[fh closeFile];[buf setString:@""]; }
    usleep(10000);
  }
  NSFileHandle *fh=[NSFileHandle fileHandleForWritingAtPath:out];[fh seekToEndOfFile];[fh writeData:[buf dataUsingEncoding:NSUTF8StringEncoding]];[fh closeFile];
  printf("samples=%ld\n",n);
  return 0;
}

#pragma mark - keyboard to pid

static void postUnicode(pid_t pid, NSString *s){
  NSUInteger len=[s length];
  unsigned short *chars=malloc(sizeof(unsigned short)*len);
  [s getCharacters:chars range:NSMakeRange(0,len)];
  CGEventRef down=CGEventCreateKeyboardEvent(NULL,0,true);
  CGEventKeyboardSetUnicodeString(down,len,chars);
  CGEventRef up=CGEventCreateKeyboardEvent(NULL,0,false);
  CGEventKeyboardSetUnicodeString(up,len,chars);
  CGEventPostToPid(pid,down); usleep(15000); CGEventPostToPid(pid,up);
  CFRelease(down); CFRelease(up); free(chars);
}

#pragma mark - spaces (SkyLight private)

typedef int (*CGSMainConnectionID_t)(void);
typedef CFArrayRef (*CGSCopyManagedDisplaySpaces_t)(int);
typedef void (*CGSAddWindowsToSpaces_t)(int, CFArrayRef, CFArrayRef);
typedef void (*CGSRemoveWindowsFromSpaces_t)(int, CFArrayRef, CFArrayRef);
typedef int (*CGSGetActiveSpace_t)(int);

static void *sl(void){
  static void *h=NULL;
  if(!h) h=dlopen("/System/Library/PrivateFrameworks/SkyLight.framework/SkyLight",RTLD_LAZY);
  return h;
}

#pragma mark - main

int main(int argc,char **argv){ @autoreleasepool {
  if(argc<2){ fprintf(stderr,"usage\n"); return 2; }
  NSString *cmd=[NSString stringWithUTF8String:argv[1]];

  if([cmd isEqualToString:@"pointer"]){
    NSString *sub=argc>2?[NSString stringWithUTF8String:argv[2]]:@"get";
    if([sub isEqualToString:@"get"]){
      CGEventRef e=CGEventCreate(NULL); CGPoint p=CGEventGetLocation(e); CFRelease(e);
      printf("%.2f\t%.2f\n",p.x,p.y); return 0;
    }
    if([sub isEqualToString:@"warp"]){
      CGPoint p=CGPointMake(atof(argv[3]),atof(argv[4]));
      CGWarpMouseCursorPosition(p); CGAssociateMouseAndMouseCursorPosition(true); usleep(20000);
      CGEventRef e=CGEventCreate(NULL); CGPoint q=CGEventGetLocation(e); CFRelease(e);
      printf("warped\t%.2f\t%.2f\n",q.x,q.y); return 0;
    }
    return 2;
  }

  if([cmd isEqualToString:@"sample"]){
    double dur=atof(argv[2]);
    NSString *out=[NSString stringWithUTF8String:argv[3]];
    int tw=argc>4?atoi(argv[4]):0;
    return cmd_sample(dur,out,tw);
  }

  if([cmd isEqualToString:@"keypid"]){
    pid_t pid=atoi(argv[2]); NSString *s=[NSString stringWithUTF8String:argv[3]];
    postUnicode(pid,s); printf("posted len=%lu\n",(unsigned long)[s length]); return 0;
  }

  if([cmd isEqualToString:@"space"]){
    NSString *sub=[NSString stringWithUTF8String:argv[2]];
    void *h=sl();
    if(!h){ printf("no_skylight\n"); return 1; }
    CGSMainConnectionID_t mc=(CGSMainConnectionID_t)dlsym(h,"CGSMainConnectionID");
    CGSCopyManagedDisplaySpaces_t cd=(CGSCopyManagedDisplaySpaces_t)dlsym(h,"CGSCopyManagedDisplaySpaces");
    CGSAddWindowsToSpaces_t add=(CGSAddWindowsToSpaces_t)dlsym(h,"CGSAddWindowsToSpaces");
    CGSRemoveWindowsFromSpaces_t rem=(CGSRemoveWindowsFromSpaces_t)dlsym(h,"CGSRemoveWindowsFromSpaces");
    if(!mc||!cd){ printf("no_symbols\n"); return 1; }
    int cid=mc();
    if([sub isEqualToString:@"list"]){
      CFArrayRef ds=cd(cid);
      NSData *d=[NSJSONSerialization dataWithJSONObject:(__bridge id)ds options:0 error:nil];
      printf("%s\n",[[[NSString alloc] initWithData:d encoding:NSUTF8StringEncoding] UTF8String]);
      return 0;
    }
    if([sub isEqualToString:@"move"]&&add){
      int sid=atoi(argv[3]);
      CFMutableArrayRef wins=CFArrayCreateMutable(NULL,0,&kCFTypeArrayCallBacks);
      for(int i=4;i<argc;i++){ int w=atoi(argv[i]); CFArrayAppendValue(wins,(const void*)(intptr_t)w); }
      CFMutableArrayRef sps=CFArrayCreateMutable(NULL,0,&kCFTypeArrayCallBacks);
      CFArrayAppendValue(sps,(const void*)(intptr_t)sid);
      add(cid,wins,sps);
      printf("moved\n"); return 0;
    }
    if([sub isEqualToString:@"remove"]&&rem){
      int sid=atoi(argv[3]);
      CFMutableArrayRef wins=CFArrayCreateMutable(NULL,0,&kCFTypeArrayCallBacks);
      for(int i=4;i<argc;i++){ int w=atoi(argv[i]); CFArrayAppendValue(wins,(const void*)(intptr_t)w); }
      CFMutableArrayRef sps=CFArrayCreateMutable(NULL,0,&kCFTypeArrayCallBacks);
      CFArrayAppendValue(sps,(const void*)(intptr_t)sid);
      rem(cid,wins,sps);
      printf("removed\n"); return 0;
    }
    printf("unsupported\n"); return 1;
  }

  if([cmd isEqualToString:@"activate"]){
    pid_t pid=atoi(argv[2]);
    NSRunningApplication *r=[NSRunningApplication runningApplicationWithProcessIdentifier:pid];
    BOOL ok=[r activateWithOptions:NSApplicationActivateIgnoringOtherApps];
    printf("activated=%d bundle=%s\n",ok,[r.bundleIdentifier UTF8String]);
    return ok?0:1;
  }

  if([cmd isEqualToString:@"ax"]){
    NSString *sub=[NSString stringWithUTF8String:argv[2]];
    pid_t pid=atoi(argv[3]);
    if([sub isEqualToString:@"tree"]){
      int maxd=argc>4?atoi(argv[4]):40;
      NSString *outp=argc>5?[NSString stringWithUTF8String:argv[5]]:nil;
      AXUIElementRef app=appEl(pid);
      NSMutableString *s=[NSMutableString string];
      int cnt=0;
      walkDump(app,0,maxd,s,&cnt);
      if(outp){ [s writeToFile:outp atomically:YES encoding:NSUTF8StringEncoding error:nil]; printf("nodes=%d\n",cnt); }
      else printf("%s",[s UTF8String]);
      return 0;
    }
    if([sub isEqualToString:@"count"]){
      AXUIElementRef app=appEl(pid);
      NSMutableString *s=[NSMutableString string];
      int cnt=0;
      walkDump(app,0,60,s,&cnt);
      NSMutableDictionary *hist=[NSMutableDictionary dictionary];
      int maxdepth=0;
      for(NSString *line in [s componentsSeparatedByString:@"\n"]){
        if(line.length==0) continue;
        NSArray *p=[line componentsSeparatedByString:@"|"];
        if(p.count<2) continue;
        int d=[p[0] intValue]; if(d>maxdepth) maxdepth=d;
        NSString *r=p[1]; hist[r]=@([hist[r] intValue]+1);
      }
      printf("nodes=%d maxdepth=%d roles=%s\n",cnt,maxdepth,
        [[[NSString alloc] initWithData:[NSJSONSerialization dataWithJSONObject:hist options:0 error:nil] encoding:NSUTF8StringEncoding] UTF8String]);
      return 0;
    }
    if([sub isEqualToString:@"wins"]){
      AXUIElementRef app=appEl(pid);
      CFTypeRef v=NULL;
      AXError e=AXUIElementCopyAttributeValue(app,CFSTR("AXWindows"),&v);
      printf("err=%s count=%ld\n",[axErr(e) UTF8String], v&&CFGetTypeID(v)==CFArrayGetTypeID()?(long)CFArrayGetCount((CFArrayRef)v):-1L);
      if(v&&CFGetTypeID(v)==CFArrayGetTypeID()){
        for(CFIndex i=0;i<CFArrayGetCount((CFArrayRef)v);i++){
          AXUIElementRef w=(AXUIElementRef)CFArrayGetValueAtIndex((CFArrayRef)v,i);
          printf(" win[%ld] title=%s role=%s\n",(long)i,[attrStr(w,CFSTR("AXTitle")) UTF8String],[attrStr(w,CFSTR("AXRole")) UTF8String]);
        }
      }
      return 0;
    }
    if([sub isEqualToString:@"enable"]){
      AXUIElementRef app=appEl(pid);
      AXError e=AXUIElementSetAttributeValue(app,CFSTR("AXEnhancedUserInterface"),kCFBooleanTrue);
      printf("enhanced=%s\n",[axErr(e) UTF8String]);
      return 0;
    }
    if([sub isEqualToString:@"setattr"]){
      NSString *q=[NSString stringWithUTF8String:argv[4]];
      NSString *a=[NSString stringWithUTF8String:argv[5]];
      NSString *v=[NSString stringWithUTF8String:argv[6]];
      AXUIElementRef m=firstMatch(pid,q);
      if(!m){ printf("ok=false err=nomatch\n"); return 1; }
      CFTypeRef tv=(CFTypeRef)([v isEqualToString:@"true"]?kCFBooleanTrue:([v isEqualToString:@"false"]?kCFBooleanFalse:(__bridge CFTypeRef)v));
      AXError e=AXUIElementSetAttributeValue(m,(__bridge CFStringRef)a,tv);
      printf("ok=%s err=%s\n",e==kAXErrorSuccess?"true":"false",[axErr(e) UTF8String]);
      return e==kAXErrorSuccess?0:1;
    }
    if([sub isEqualToString:@"focused"]){
      AXUIElementRef app=appEl(pid);
      CFTypeRef v=NULL;
      AXError e=AXUIElementCopyAttributeValue(app,CFSTR("AXFocusedUIElement"),&v);
      if(e!=kAXErrorSuccess||!v){ printf("err=%s\n",[axErr(e) UTF8String]); return 0; }
      AXUIElementRef fe=(AXUIElementRef)v;
      printf("role=%s value=%s\n",[attrStr(fe,CFSTR("AXRole")) UTF8String],[attrStr(fe,CFSTR("AXValue")) UTF8String]);
      CFRelease(v); return 0;
    }
    if([sub isEqualToString:@"getattr"]){
      NSString *q=[NSString stringWithUTF8String:argv[4]];
      NSString *a=[NSString stringWithUTF8String:argv[5]];
      AXUIElementRef m=firstMatch(pid,q);
      if(!m){ printf("nomatch\n"); return 1; }
      printf("%s\n",[attrStr(m,(__bridge CFStringRef)a) UTF8String]);
      CFRelease(m); return 0;
    }
    if([sub isEqualToString:@"press"]){
      NSString *q=[NSString stringWithUTF8String:argv[4]];
      AXUIElementRef m=firstMatch(pid,q);
      if(!m){ printf("ok=false err=nomatch\n"); return 1; }
      printf("match role=%s title=%s\n",[attrStr(m,CFSTR("AXRole")) UTF8String],[attrStr(m,CFSTR("AXTitle")) UTF8String]);
      AXError e=AXUIElementPerformAction(m,CFSTR("AXPress"));
      printf("ok=%s err=%s\n",e==kAXErrorSuccess?"true":"false",[axErr(e) UTF8String]);
      CFRelease(m);
      return e==kAXErrorSuccess?0:1;
    }
    if([sub isEqualToString:@"setval"]){
      NSString *q=[NSString stringWithUTF8String:argv[4]];
      NSString *v=[NSString stringWithUTF8String:argv[5]];
      AXUIElementRef m=firstMatch(pid,q);
      if(!m){ printf("ok=false err=nomatch\n"); return 1; }
      NSString *before=attrStr(m,CFSTR("AXValue"));
      AXError e=AXUIElementSetAttributeValue(m,CFSTR("AXValue"),(__bridge CFTypeRef)v);
      usleep(60000);
      AXUIElementRef m2=firstMatch(pid,q);
      NSString *after=m2?attrStr(m2,CFSTR("AXValue")):@"<gone>";
      printf("ok=%s err=%s before=%s after=%s\n",e==kAXErrorSuccess?"true":"false",[axErr(e) UTF8String],
        [before UTF8String],[after UTF8String]);
      CFRelease(m); if(m2)CFRelease(m2);
      return e==kAXErrorSuccess?0:1;
    }
    if([sub isEqualToString:@"seltext"]){
      NSString *t=[NSString stringWithUTF8String:argv[4]];
      AXUIElementRef app=appEl(pid);
      CFTypeRef v=NULL;
      AXError ge=AXUIElementCopyAttributeValue(app,CFSTR("AXFocusedUIElement"),&v);
      if(ge!=kAXErrorSuccess||!v){ printf("ok=false err=focused_%s\n",[axErr(ge) UTF8String]); return 1; }
      AXUIElementRef fe=(AXUIElementRef)v;
      NSString *before=attrStr(fe,CFSTR("AXValue"));
      AXError e=AXUIElementSetAttributeValue(fe,CFSTR("AXSelectedText"),(__bridge CFTypeRef)t);
      usleep(80000);
      NSString *after=attrStr(fe,CFSTR("AXValue"));
      printf("ok=%s err=%s before=%s after=%s\n",e==kAXErrorSuccess?"true":"false",[axErr(e) UTF8String],
        [before UTF8String],[after UTF8String]);
      CFRelease(v);
      return e==kAXErrorSuccess?0:1;
    }
    if([sub isEqualToString:@"selrow"]){
      int row=atoi(argv[4]);
      AXUIElementRef outline=firstMatch(pid,@"AXOutline");
      if(!outline){ printf("ok=false err=no_outline\n"); return 1; }
      CFTypeRef rowsV=NULL;
      AXError e1=AXUIElementCopyAttributeValue(outline,CFSTR("AXRows"),&rowsV);
      if(e1!=kAXErrorSuccess||!rowsV){ printf("ok=false err=no_rows_%s\n",[axErr(e1) UTF8String]); return 1; }
      CFArrayRef rows=(CFArrayRef)rowsV;
      if(row<0||row>=CFArrayGetCount(rows)){ printf("ok=false err=row_oob count=%ld\n",(long)CFArrayGetCount(rows)); return 1; }
      AXUIElementRef r=(AXUIElementRef)CFArrayGetValueAtIndex(rows,row);
      NSString *rt=attrStr(r,CFSTR("AXTitle"));
      CFArrayRef arr=CFArrayCreate(NULL,(const void**)&r,1,&kCFTypeArrayCallBacks);
      AXError e=AXUIElementSetAttributeValue(outline,CFSTR("AXSelectedRows"),arr);
      CFRelease(arr); CFRelease(rowsV);
      usleep(120000);
      CFTypeRef sel=NULL;
      AXUIElementRef outline2=firstMatch(pid,@"AXOutline");
      NSString *selstr=@"?";
      if(outline2&&AXUIElementCopyAttributeValue(outline2,CFSTR("AXSelectedRows"),&sel)==kAXErrorSuccess&&sel){
        selstr=[NSString stringWithFormat:@"%ld",(long)CFArrayGetCount((CFArrayRef)sel)];
        CFRelease(sel);
      }
      printf("ok=%s err=%s row=%d rowtitle=%s selected_count=%s\n",e==kAXErrorSuccess?"true":"false",
        [axErr(e) UTF8String],row,[rt UTF8String],[selstr UTF8String]);
      if(outline)CFRelease(outline); if(outline2)CFRelease(outline2);
      return e==kAXErrorSuccess?0:1;
    }
  }

  if([cmd isEqualToString:@"hit"]){
    pid_t pid=atoi(argv[2]); float x=atof(argv[3]), y=atof(argv[4]);
    AXUIElementRef sys=AXUIElementCreateSystemWide();
    AXUIElementRef el=NULL;
    AXError e=AXUIElementCopyElementAtPosition(sys,x,y,&el);
    if(e!=kAXErrorSuccess||!el){ printf("err=%s\n",[axErr(e) UTF8String]); return 1; }
    pid_t owner=0; AXUIElementGetPid(el,&owner);
    printf("role=%s title=%s pid=%d owner_match=%s\n",[attrStr(el,CFSTR("AXRole")) UTF8String],
      [attrStr(el,CFSTR("AXTitle")) UTF8String],(int)owner,owner==pid?"true":"false");
    return 0;
  }

  fprintf(stderr,"unknown sub\n"); return 2;
}}
