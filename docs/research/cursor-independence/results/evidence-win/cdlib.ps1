# cdlib.ps1 - shared native helpers for the cursor-independence matrix (session 1 payload side)
$ErrorActionPreference = 'Continue'
$ProgressPreference    = 'SilentlyContinue'
$script:CdOut = 'C:\cd\out'
New-Item -ItemType Directory -Force -Path $script:CdOut | Out-Null

function CdLog([string]$name, [string]$msg) {
  $line = "[{0}] {1}" -f (Get-Date -Format 'HH:mm:ss.fff'), $msg
  try { Add-Content -LiteralPath (Join-Path $script:CdOut "$name.log") -Value $line -Encoding UTF8 } catch {}
  Write-Host $line
}

$script:CdCs = @'
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

public static class CdNative {
  [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X, Y; }
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
  public delegate bool EnumWindowsProc(IntPtr h, IntPtr l);

  [DllImport("user32.dll", SetLastError=true)] public static extern bool GetCursorPos(out POINT p);
  [DllImport("user32.dll", SetLastError=true)] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern IntPtr GetFocus();
  [DllImport("user32.dll")] public static extern IntPtr GetWindow(IntPtr h, uint cmd);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc cb, IntPtr l);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr h);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetClassName(IntPtr h, StringBuilder sb, int n);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, StringBuilder sb, int n);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern bool GetClientRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern bool ClientToScreen(IntPtr h, ref POINT p);
  [DllImport("user32.dll")] public static extern bool ScreenToClient(IntPtr h, ref POINT p);
  [DllImport("user32.dll", SetLastError=true)] public static extern bool PostMessage(IntPtr h, uint msg, IntPtr w, IntPtr l);
  [DllImport("user32.dll", SetLastError=true, CharSet=CharSet.Unicode)]
  public static extern IntPtr SendMessageTimeout(IntPtr h, uint msg, IntPtr w, IntPtr l, uint flags, uint timeout, out IntPtr result);
  [DllImport("user32.dll")] public static extern IntPtr GetThreadDesktop(uint tid);
  [DllImport("user32.dll")] public static extern uint GetCurrentThreadId();
  [DllImport("user32.dll")] public static extern int GetSystemMetrics(int idx);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int cmd);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);

  // ---- helpers ----
  public static string Cls(IntPtr h) { var sb = new StringBuilder(256); GetClassName(h, sb, 256); return sb.ToString(); }
  public static string Txt(IntPtr h) { var sb = new StringBuilder(512); GetWindowText(h, sb, 512); return sb.ToString(); }
  public static uint Pid(IntPtr h) { uint p; GetWindowThreadProcessId(h, out p); return p; }
  public static string Pname(uint pid) { try { return Process.GetProcessById((int)pid).ProcessName; } catch { return "?"; } }

  public static List<IntPtr> TopLevel(bool visibleOnly) {
    var list = new List<IntPtr>();
    EnumWindows(delegate(IntPtr h, IntPtr l) {
      if (!visibleOnly || IsWindowVisible(h)) list.Add(h);
      return true;
    }, IntPtr.Zero);
    return list;  // EnumWindows order == Z order, top first
  }

  public static string ZSig(int n) {
    var list = TopLevel(true);
    var sb = new StringBuilder();
    for (int i = 0; i < list.Count && i < n; i++) { if (i>0) sb.Append('|'); sb.Append(list[i].ToInt64().ToString("X")); }
    return sb.ToString();
  }

  public static int ZIndex(IntPtr h) {
    var list = TopLevel(true);
    for (int i = 0; i < list.Count; i++) if (list[i] == h) return i;
    return -1;
  }

  public static string WInfo(IntPtr h) {
    RECT r; GetWindowRect(h, out r);
    return string.Format("hwnd=0x{0:X} class={1} title=\"{2}\" pid={3} proc={4} rect={5},{6},{7},{8} visible={9}",
      h.ToInt64(), Cls(h), Txt(h), Pid(h), Pname(Pid(h)), r.Left, r.Top, r.Right, r.Bottom, IsWindowVisible(h));
  }

  // ---- input synthesis ----
  [StructLayout(LayoutKind.Sequential)]
  public struct MOUSEINPUT { public int dx, dy; public uint mouseData, dwFlags, time; public IntPtr dwExtraInfo; }
  [StructLayout(LayoutKind.Sequential)]
  public struct KEYBDINPUT { public ushort wVk, wScan; public uint dwFlags, time; public IntPtr dwExtraInfo; }
  [StructLayout(LayoutKind.Explicit)]
  public struct INPUTUNION {
    [FieldOffset(0)] public MOUSEINPUT mi;
    [FieldOffset(0)] public KEYBDINPUT ki;
  }
  [StructLayout(LayoutKind.Sequential)]
  public struct INPUT { public uint type; public INPUTUNION u; }

  [DllImport("user32.dll", SetLastError=true)] public static extern uint SendInput(uint n, INPUT[] inputs, int size);

  const uint MOUSEEVENTF_LEFTDOWN = 0x0002, MOUSEEVENTF_LEFTUP = 0x0004;
  const uint MOUSEEVENTF_ABSOLUTE = 0x8000, MOUSEEVENTF_MOVE = 0x0001;

  public static string SendInputClick(int screenX, int screenY) {
    int w = GetSystemMetrics(0), h = GetSystemMetrics(1);
    var arr = new INPUT[3];
    for (int i = 0; i < 3; i++) { arr[i].type = 0; }
    arr[0].u.mi.dwFlags = MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE;
    arr[0].u.mi.dx = (int)Math.Round(screenX * 65535.0 / (w - 1));
    arr[0].u.mi.dy = (int)Math.Round(screenY * 65535.0 / (h - 1));
    arr[1].u.mi.dwFlags = MOUSEEVENTF_LEFTDOWN;
    arr[2].u.mi.dwFlags = MOUSEEVENTF_LEFTUP;
    uint r = SendInput(3, arr, Marshal.SizeOf(typeof(INPUT)));
    return "SendInput n=" + r + " err=" + Marshal.GetLastWin32Error() + " size=" + Marshal.SizeOf(typeof(INPUT));
  }

  // ---- synthetic pointer (touch) injection ----
  [StructLayout(LayoutKind.Sequential)]
  public struct POINTER_INFO {
    public uint pointerType, pointerId, frameId, pointerFlags;
    public IntPtr sourceDevice, hwndTarget;
    public POINT ptPixelLocation, ptHimetricLocation, ptPixelLocationRaw, ptHimetricLocationRaw;
    public uint dwTime, historyCount;
    public int InputState;
    public uint dwKeyStates;
    public ulong PerformanceCount;
    public int ButtonChangeType;
  }
  [StructLayout(LayoutKind.Sequential)]
  public struct POINTER_TOUCH_INFO {
    public POINTER_INFO pointerInfo;
    public uint touchFlags, touchMask;
    public RECT rcContact, rcContactRaw;
    public uint orientation, pressure;
  }
  [StructLayout(LayoutKind.Sequential)]
  public struct POINTER_TYPE_INFO {
    public uint type;
    public POINTER_TOUCH_INFO touchInfo;
  }

  [DllImport("user32.dll", SetLastError=true)]
  public static extern IntPtr CreateSyntheticPointerDevice(uint pointerType, uint maxCount, uint feedbackMode);
  [DllImport("user32.dll", SetLastError=true)]
  public static extern bool InjectSyntheticPointerInput(IntPtr device, POINTER_TYPE_INFO[] info, uint count);
  [DllImport("user32.dll", SetLastError=true)]
  public static extern void DestroySyntheticPointerDevice(IntPtr device);

  const uint PT_TOUCH = 0x00000002;
  const uint POINTER_FLAG_INRANGE = 0x00000002;
  const uint POINTER_FLAG_INCONTACT = 0x00000004;
  const uint POINTER_FLAG_DOWN = 0x00010000;
  const uint POINTER_FLAG_UPDATE = 0x00020000;
  const uint POINTER_FLAG_UP = 0x00040000;
  const uint TOUCH_MASK_CONTACTAREA = 0x00000001;

  static POINTER_TYPE_INFO MakeTouch(int x, int y, uint flags, uint pid, IntPtr hwndTarget) {
    POINTER_TYPE_INFO pti = new POINTER_TYPE_INFO();
    pti.type = PT_TOUCH;
    pti.touchInfo.pointerInfo.pointerType = PT_TOUCH;
    pti.touchInfo.pointerInfo.pointerId = 1;
    pti.touchInfo.pointerInfo.frameId = 0;
    pti.touchInfo.pointerInfo.pointerFlags = flags;
    pti.touchInfo.pointerInfo.sourceDevice = IntPtr.Zero;
    pti.touchInfo.pointerInfo.hwndTarget = hwndTarget;
    pti.touchInfo.pointerInfo.ptPixelLocation.X = x;
    pti.touchInfo.pointerInfo.ptPixelLocation.Y = y;
    pti.touchInfo.pointerInfo.ptPixelLocationRaw.X = x;
    pti.touchInfo.pointerInfo.ptPixelLocationRaw.Y = y;
    pti.touchInfo.pointerInfo.ptHimetricLocation.X = x; pti.touchInfo.pointerInfo.ptHimetricLocation.Y = y;
    pti.touchInfo.pointerInfo.ptHimetricLocationRaw.X = x; pti.touchInfo.pointerInfo.ptHimetricLocationRaw.Y = y;
    pti.touchInfo.touchFlags = 0;
    pti.touchInfo.touchMask = TOUCH_MASK_CONTACTAREA;
    pti.touchInfo.rcContact.Left = x - 2; pti.touchInfo.rcContact.Top = y - 2;
    pti.touchInfo.rcContact.Right = x + 2; pti.touchInfo.rcContact.Bottom = y + 2;
    pti.touchInfo.rcContactRaw = pti.touchInfo.rcContact;
    pti.touchInfo.pressure = 32000;
    return pti;
  }

  public static string TouchTap(int x, int y, IntPtr hwndTarget) {
    IntPtr dev = CreateSyntheticPointerDevice(PT_TOUCH, 1, 1);
    if (dev == IntPtr.Zero) {
      int e1 = Marshal.GetLastWin32Error();
      dev = CreateSyntheticPointerDevice(PT_TOUCH, 1, 2);
      if (dev == IntPtr.Zero) { int e2 = Marshal.GetLastWin32Error();
        dev = CreateSyntheticPointerDevice(PT_TOUCH, 1, 3);
        if (dev == IntPtr.Zero) return "FAIL CreateSyntheticPointerDevice err1=" + e1 + " err2=" + e2 + " err3=" + Marshal.GetLastWin32Error();
      }
    }
    string log = "dev=0x" + dev.ToInt64().ToString("X") + "; size=" + Marshal.SizeOf(typeof(POINTER_TYPE_INFO)) + "; ";
    var down = new POINTER_TYPE_INFO[] { MakeTouch(x, y, POINTER_FLAG_INRANGE | POINTER_FLAG_INCONTACT | POINTER_FLAG_DOWN, 1, hwndTarget) };
    bool ok1 = InjectSyntheticPointerInput(dev, down, 1);
    log += "down=" + ok1 + " err=" + Marshal.GetLastWin32Error() + "; ";
    Thread.Sleep(60);
    var up = new POINTER_TYPE_INFO[] { MakeTouch(x, y, POINTER_FLAG_INRANGE | POINTER_FLAG_INCONTACT | POINTER_FLAG_UP, 1, hwndTarget) };
    bool ok2 = InjectSyntheticPointerInput(dev, up, 1);
    log += "up=" + ok2 + " err=" + Marshal.GetLastWin32Error() + "; ";
    DestroySyntheticPointerDevice(dev);
    return log + "done";
  }
}

public class CdSampler {
  public int IntervalMs = 20;
  public int ZCount = 8;
  public List<string> Rows = new List<string>();
  public List<long> T = new List<long>();
  public List<int> X = new List<int>();
  public List<int> Y = new List<int>();
  public List<long> FG = new List<long>();
  public List<string> ZS = new List<string>();
  Thread th;
  volatile bool run;

  public void Start() {
    Rows.Clear(); T.Clear(); X.Clear(); Y.Clear(); FG.Clear(); ZS.Clear();
    run = true;
    th = new Thread(Loop);
    th.IsBackground = true;
    th.Start();
  }
  void Loop() {
    var sw = Stopwatch.StartNew();
    while (run) {
      CdNative.POINT p;
      CdNative.GetCursorPos(out p);
      IntPtr fg = CdNative.GetForegroundWindow();
      string zs = CdNative.ZSig(ZCount);
      long t = sw.ElapsedMilliseconds;
      T.Add(t); X.Add(p.X); Y.Add(p.Y); FG.Add(fg.ToInt64()); ZS.Add(zs);
      Rows.Add(string.Format("{0},{1},{2},0x{3:X},{4}", t, p.X, p.Y, fg.ToInt64(), zs));
      int el = (int)(sw.ElapsedMilliseconds - t);
      int rest = IntervalMs - el; if (rest < 1) rest = 1;
      Thread.Sleep(rest);
    }
  }
  public void Stop() { run = false; if (th != null) th.Join(1000); }
  public int Count { get { return T.Count; } }
  public double MaxDeltaFrom(int sx, int sy) {
    double m = 0;
    for (int i = 0; i < X.Count; i++) {
      double dx = X[i] - sx, dy = Y[i] - sy;
      double d = Math.Sqrt(dx*dx + dy*dy);
      if (d > m) m = d;
    }
    return m;
  }
  public int FocusChanges() {
    int n = 0;
    for (int i = 1; i < FG.Count; i++) if (FG[i] != FG[i-1]) n++;
    return n;
  }
  public bool ZOrderChanged() {
    for (int i = 1; i < ZS.Count; i++) if (ZS[i] != ZS[i-1]) return true;
    return false;
  }
  public string DistinctZ() {
    var set = new List<string>();
    for (int i = 0; i < ZS.Count; i++) if (!set.Contains(ZS[i])) set.Add(ZS[i]);
    return string.Join(" || ", set.ToArray());
  }
  public string DistinctFocus() {
    var set = new List<long>();
    for (int i = 0; i < FG.Count; i++) if (!set.Contains(FG[i])) set.Add(FG[i]);
    var parts = new List<string>();
    foreach (var f in set) parts.Add("0x" + f.ToString("X"));
    return string.Join(",", parts.ToArray());
  }
  public bool PointerMoved() { return MaxDeltaFrom(X.Count>0?X[0]:0, Y.Count>0?Y[0]:0) > 2.0; }
  public string Csv() {
    var sb = new StringBuilder();
    sb.AppendLine("t_ms,cursor_x,cursor_y,foreground_hwnd,zorder_sig");
    foreach (var r in Rows) sb.AppendLine(r);
    return sb.ToString();
  }
}
'@

if (-not ('CdNative' -as [type])) {
  Add-Type -TypeDefinition $script:CdCs -Language CSharp -ErrorAction Stop
}

function Cd-Cursor { $p = New-Object CdNative+POINT; [void][CdNative]::GetCursorPos([ref]$p); return $p }
function Cd-Fg { return [CdNative]::GetForegroundWindow() }
function Cd-Windows([switch]$All) { [CdNative]::TopLevel(-not $All) | ForEach-Object { [CdNative]::WInfo($_) } }
function Cd-FindWindow([string]$ClassLike, [string]$TitleLike) {
  foreach ($h in [CdNative]::TopLevel($true)) {
    $c = [CdNative]::Cls($h); $t = [CdNative]::Txt($h)
    $okc = ($ClassLike -eq '' -or $c -like $ClassLike)
    $okt = ($TitleLike -eq '' -or $t -like $TitleLike)
    if ($okc -and $okt) { return $h }
  }
  return [IntPtr]::Zero
}
function Cd-WriteJsonl([string]$name, $obj) {
  $line = ($obj | ConvertTo-Json -Compress -Depth 6)
  Add-Content -LiteralPath (Join-Path $script:CdOut "$name.jsonl") -Value $line -Encoding UTF8
}

$script:CdXcs = @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;

public static class CdX {
  public delegate bool EnumChildProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] public static extern bool EnumChildWindows(IntPtr parent, EnumChildProc cb, IntPtr l);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetClassName(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern IntPtr GetWindow(IntPtr h, uint cmd);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll", SetLastError=true, CharSet=CharSet.Unicode)]
  public static extern IntPtr SendMessageTimeout(IntPtr h, uint msg, IntPtr w, IntPtr l, uint flags, uint timeout, out IntPtr res);

  public static List<IntPtr> Children(IntPtr h) {
    var o = new List<IntPtr>();
    EnumChildWindows(h, delegate(IntPtr c, IntPtr l) { o.Add(c); return true; }, IntPtr.Zero);
    return o;
  }
  public static string CCls(IntPtr h) { var sb = new StringBuilder(256); GetClassName(h, sb, 256); return sb.ToString(); }
  public static string CTxt(IntPtr h) { var sb = new StringBuilder(256); GetWindowText(h, sb, 256); return sb.ToString(); }
  public static uint Pid(IntPtr h) { uint p; GetWindowThreadProcessId(h, out p); return p; }
  public static IntPtr ChildWindow(IntPtr h) { return GetWindow(h, 5); }
  public static long GetSel(IntPtr h) {
    IntPtr r = IntPtr.Zero;
    IntPtr ret = SendMessageTimeout(h, 0x00B0, IntPtr.Zero, IntPtr.Zero, 0x0002, 500, out r);
    if (ret == IntPtr.Zero) { ret = SendMessageTimeout(h, 0x00B0, IntPtr.Zero, IntPtr.Zero, 0x0000, 500, out r); }
    if (ret == IntPtr.Zero) return -1;
    return (long)(r.ToInt64() & 0xFFFF);
  }
  public static string DumpChildren(IntPtr h) {
    var sb = new StringBuilder();
    foreach (var c in Children(h)) sb.Append(string.Format("[{0} pid={1} '{2}'] ", CCls(c), Pid(c), CTxt(c)));
    return sb.ToString();
  }
}
'@
if (-not ('CdX' -as [type])) { Add-Type -TypeDefinition $script:CdXcs -Language CSharp -ErrorAction Stop }
