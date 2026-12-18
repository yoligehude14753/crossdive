using System;
using System.Text;
using System.IO;
using System.Threading;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Drawing;
using System.Windows.Automation;
using System.Diagnostics;

class Lab
{
    delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
    delegate IntPtr WndProc(IntPtr hWnd, uint msg, IntPtr w, IntPtr l);

    [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern IntPtr CreateDesktopW(string name, string device, IntPtr devmode, int flags, uint access, IntPtr sa);
    [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern IntPtr OpenDesktopW(string name, int flags, bool inherit, uint access);
    [DllImport("user32.dll", SetLastError = true)] static extern bool CloseDesktop(IntPtr h);
    [DllImport("user32.dll", SetLastError = true)] static extern bool EnumDesktopWindows(IntPtr hDesk, EnumWindowsProc cb, IntPtr lp);
    [DllImport("user32.dll", SetLastError = true)] static extern bool EnumWindows(EnumWindowsProc cb, IntPtr lp);
    [DllImport("user32.dll", SetLastError = true)] static extern IntPtr OpenInputDesktop(int flags, bool inherit, uint access);
    [DllImport("user32.dll", SetLastError = true)] static extern IntPtr GetProcessWindowStation();
    [DllImport("user32.dll", SetLastError = true)] static extern IntPtr GetThreadDesktop(uint tid);
    [DllImport("user32.dll", SetLastError = true)] static extern bool SetThreadDesktop(IntPtr hDesk);
    [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();
    [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern bool GetUserObjectInformationW(IntPtr h, int idx, StringBuilder buf, int len, out int need);
    [DllImport("user32.dll", SetLastError = true)] static extern bool SetCursorPos(int x, int y);
    [DllImport("user32.dll", SetLastError = true)] static extern bool GetCursorPos(out POINT p);
    [DllImport("user32.dll")] static extern int GetSystemMetrics(int idx);
    [DllImport("user32.dll", SetLastError = true)] static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern int GetWindowTextW(IntPtr h, StringBuilder sb, int max);
    [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern int SetWindowTextW(IntPtr h, string s);
    [DllImport("user32.dll", SetLastError = true)] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
    [DllImport("user32.dll", SetLastError = true)] static extern bool PostMessageW(IntPtr h, uint msg, IntPtr w, IntPtr l);
    [DllImport("user32.dll", SetLastError = true)] static extern IntPtr SendMessageW(IntPtr h, uint msg, IntPtr w, IntPtr l);
    [DllImport("user32.dll", SetLastError = true)] static extern uint SendInput(uint n, INPUT[] inputs, int cb);
    [DllImport("user32.dll", SetLastError = true)] static extern bool IsWindowVisible(IntPtr h);
    [DllImport("user32.dll", SetLastError = true)] static extern bool GetWindowRect(IntPtr h, out RECT r);
    [DllImport("user32.dll", SetLastError = true)] static extern int GetWindowLongW(IntPtr h, int idx);
    [DllImport("user32.dll", SetLastError = true)] static extern IntPtr GetWindowDC(IntPtr h);
    [DllImport("user32.dll", SetLastError = true)] static extern IntPtr GetDC(IntPtr h);
    [DllImport("user32.dll", SetLastError = true)] static extern int ReleaseDC(IntPtr h, IntPtr dc);
    [DllImport("user32.dll", SetLastError = true)] static extern bool PrintWindow(IntPtr h, IntPtr hdc, uint flags);
    [DllImport("user32.dll", SetLastError = true)] static extern bool EnumDisplayMonitors(IntPtr hdc, IntPtr rect, EnumMonProc cb, IntPtr lp);
    [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool EnumDisplayDevicesW(string dev, uint n, ref DISPLAY_DEVICE dd, uint flags);
    [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern IntPtr CreateWindowExW(int exStyle, string cls, string name, int style, int x, int y, int w, int h, IntPtr parent, IntPtr menu, IntPtr inst, IntPtr param);
    [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern ushort RegisterClassW(ref WNDCLASS wc);
    [DllImport("user32.dll", SetLastError = true)] static extern IntPtr DefWindowProcW(IntPtr h, uint msg, IntPtr w, IntPtr l);
    [DllImport("user32.dll", SetLastError = true)] static extern bool GetMessageW(out MSG m, IntPtr h, uint min, uint max);
    [DllImport("user32.dll")] static extern bool TranslateMessage(ref MSG m);
    [DllImport("user32.dll")] static extern IntPtr DispatchMessageW(ref MSG m);
    [DllImport("user32.dll")] static extern bool InvalidateRect(IntPtr h, IntPtr r, bool erase);
    [DllImport("user32.dll")] static extern void PostQuitMessage(int code);
    [DllImport("user32.dll")] static extern IntPtr BeginPaint(IntPtr h, out PAINTSTRUCT ps);
    [DllImport("user32.dll")] static extern bool EndPaint(IntPtr h, ref PAINTSTRUCT ps);
    [DllImport("gdi32.dll")] static extern IntPtr CreateCompatibleDC(IntPtr hdc);
    [DllImport("gdi32.dll")] static extern IntPtr CreateCompatibleBitmap(IntPtr hdc, int w, int h);
    [DllImport("gdi32.dll")] static extern IntPtr SelectObject(IntPtr hdc, IntPtr o);
    [DllImport("gdi32.dll")] static extern bool DeleteObject(IntPtr o);
    [DllImport("gdi32.dll")] static extern bool DeleteDC(IntPtr hdc);
    [DllImport("gdi32.dll")] static extern bool BitBlt(IntPtr d, int x, int y, int w, int h, IntPtr s, int sx, int sy, uint rop);
    [DllImport("gdi32.dll")] static extern int GetDeviceCaps(IntPtr hdc, int idx);
    [DllImport("gdi32.dll")] static extern int GetDIBits(IntPtr hdc, IntPtr hbm, uint start, uint lines, byte[] bits, ref BITMAPINFO bmi, uint usage);
    [DllImport("gdi32.dll")] static extern IntPtr CreateSolidBrush(int color);
    [DllImport("gdi32.dll")] static extern int FillRect(IntPtr hdc, ref RECT r, IntPtr brush);
    [DllImport("gdi32.dll")] static extern int SetTextColor(IntPtr hdc, int color);
    [DllImport("gdi32.dll")] static extern int SetBkMode(IntPtr hdc, int mode);
    [DllImport("gdi32.dll", CharSet = CharSet.Unicode)] static extern int DrawTextW(IntPtr hdc, string s, int n, ref RECT r, uint flags);
    [DllImport("dwmapi.dll")] static extern int DwmIsCompositionEnabled(out bool enabled);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool CreateProcessW(string app, string cmd, IntPtr pa, IntPtr ta, bool inherit, uint flags, IntPtr env, string cwd, ref STARTUPINFO si, out PROCESS_INFORMATION pi);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool TerminateProcess(IntPtr h, uint code);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool CloseHandle(IntPtr h);
    [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
    [DllImport("kernel32.dll")] static extern uint WaitForSingleObject(IntPtr h, uint ms);
    [DllImport("kernel32.dll")] static extern void Sleep(uint ms);
    [DllImport("kernel32.dll")] static extern IntPtr GetModuleHandleW(string n);

    [StructLayout(LayoutKind.Sequential)] struct MOUSEINPUT { public int dx, dy; public uint mouseData, dwFlags, time; public IntPtr dwExtraInfo; }
    [StructLayout(LayoutKind.Sequential)] struct INPUT { public uint type; public MOUSEINPUT mi; }
    [StructLayout(LayoutKind.Sequential)] struct POINT { public int X, Y; }
    [StructLayout(LayoutKind.Sequential)] struct RECT { public int L, T, R, B; }
    [StructLayout(LayoutKind.Sequential)] struct PAINTSTRUCT { public IntPtr hdc; public bool erase; public RECT rc; public bool restore; public bool incUpdate; public int rgb0, rgb1, rgb2; }
    [StructLayout(LayoutKind.Sequential)] struct MSG { public IntPtr hwnd; public uint msg; public IntPtr w, l; public uint time; public POINT pt; }
    [StructLayout(LayoutKind.Sequential)] struct PROCESS_INFORMATION { public IntPtr hProcess, hThread; public uint pid, tid; }
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct WNDCLASS { public uint style; public WndProc lpfnWndProc; public int cbClsExtra, cbWndExtra; public IntPtr hInstance, hIcon, hCursor, hbrBackground; public string lpszMenuName, lpszClassName; }
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct STARTUPINFO
    {
        public int cb; public string lpReserved, lpDesktop, lpTitle;
        public int dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute, dwFlags;
        public short wShowWindow, cbReserved2; public IntPtr lpReserved2, hStdInput, hStdOutput, hStdError;
    }
    [StructLayout(LayoutKind.Sequential)] struct BITMAPINFOHEADER { public uint biSize; public int biWidth, biHeight; public short biPlanes, biBitCount; public uint biCompression, biSizeImage; public int biXPelsPerMeter, biYPelsPerMeter; public uint biClrUsed, biClrImportant; }
    [StructLayout(LayoutKind.Sequential)] struct BITMAPINFO { public BITMAPINFOHEADER h; public uint c1, c2, c3; }
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct DISPLAY_DEVICE { public int cb; public string DeviceName, DeviceString; public int StateFlags; public string DeviceID, DeviceKey; }
    delegate bool EnumMonProc(IntPtr hMon, IntPtr hdc, IntPtr rect, IntPtr lp);

    static readonly StringBuilder report = new StringBuilder();
    static string OUT = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Temp", "winl3");
    static void Log(string s) { Console.WriteLine(s); report.AppendLine(s); }
    static string ObjName(IntPtr h)
    {
        if (h == IntPtr.Zero) return "(null)";
        var sb = new StringBuilder(512); int need;
        if (!GetUserObjectInformationW(h, 2, sb, 1024, out need)) return "(err=" + Marshal.GetLastWin32Error() + ")";
        return sb.ToString();
    }

    static void Main(string[] args)
    {
        Directory.CreateDirectory(OUT);
        string mode = args.Length > 0 ? args[0] : "probe";
        try
        {
            switch (mode)
            {
                case "probe": Probe(); break;
                case "child": Child(args[1], args.Length > 2 ? args[2] : "cd-lab"); break;
                case "uiadesk": UiaDesk(args[1], args.Length > 2 ? args[2] : null); break;
                case "desktop": Desktop(args.Length > 1 ? args[1] : "cd-lab"); break;
                case "uia-cross": UiaCross(args.Length > 1 ? args[1] : null); break;
                default: Log("unknown mode " + mode); break;
            }
        }
        catch (Exception e) { Log("FATAL " + e.GetType().Name + " 0x" + e.HResult.ToString("X8") + " " + e.Message); }
    }

    // ---------------- probe ----------------
    static void Probe()
    {
        Log("== identity ==");
        Log("user=" + Environment.UserName + " session=" + Process.GetCurrentProcess().SessionId + " pid=" + Process.GetCurrentProcess().Id);
        Log("winsta=" + ObjName(GetProcessWindowStation()));
        Log("threaddesktop=" + ObjName(GetThreadDesktop(GetCurrentThreadId())));
        var p = new POINT(); bool ok = GetCursorPos(out p); int e = Marshal.GetLastWin32Error();
        Log("GetCursorPos=" + ok + " (" + p.X + "," + p.Y + ") err=" + e);
        Log("SM_CXSCREEN=" + GetSystemMetrics(0) + " SM_CYSCREEN=" + GetSystemMetrics(1) + " SM_CMONITORS=" + GetSystemMetrics(80));
        bool sp = SetCursorPos(10, 10);
        Log("SetCursorPos(10,10)=" + sp + " err=" + Marshal.GetLastWin32Error());
        IntPtr idh = OpenInputDesktop(0, false, 0x0001);
        Log("OpenInputDesktop=" + (idh == IntPtr.Zero ? "FAIL err=" + Marshal.GetLastWin32Error() : "OK name=" + ObjName(idh)));
        bool comp; int hr = DwmIsCompositionEnabled(out comp);
        Log("DwmIsCompositionEnabled hr=0x" + hr.ToString("X8") + " enabled=" + comp);
        int mons = 0; EnumDisplayMonitors(IntPtr.Zero, IntPtr.Zero, (h, dc, r, l) => { mons++; return true; }, IntPtr.Zero);
        Log("EnumDisplayMonitors=" + mons);
        int devs = 0;
        for (uint i = 0; i < 8; i++)
        {
            var dd = new DISPLAY_DEVICE(); dd.cb = Marshal.SizeOf(dd);
            if (!EnumDisplayDevicesW(null, i, ref dd, 0)) break;
            devs++; Log("display[" + i + "]=" + dd.DeviceName + " | " + dd.DeviceString + " flags=0x" + dd.StateFlags.ToString("X"));
        }
        Log("EnumDisplayDevices=" + devs);
        Log("GetForegroundWindow=0x" + GetForegroundWindow().ToString("X"));
        IntPtr scr = GetDC(IntPtr.Zero);
        if (scr != IntPtr.Zero)
        {
            Log("screenDC HORZRES=" + GetDeviceCaps(scr, 8) + " VERTRES=" + GetDeviceCaps(scr, 10) + " BITSPIXEL=" + GetDeviceCaps(scr, 12) + " TECHNOLOGY=" + GetDeviceCaps(scr, 2));
            ReleaseDC(IntPtr.Zero, scr);
        }
        else Log("GetDC(NULL)=FAIL err=" + Marshal.GetLastWin32Error());
        int winCount = 0; EnumWindows((h, l) => { winCount++; return true; }, IntPtr.Zero);
        Log("EnumWindows(Default desktop)=" + winCount);
    }

    // ---------------- raw win32 counter child ----------------
    static int clicks = 0;
    static string childLogPath = "";
    static IntPtr childHwnd = IntPtr.Zero;
    static WndProc wpRef; // keep alive

    static void Child(string logfile, string desk)
    {
        childLogPath = logfile;
        wpRef = WndProcImpl;
        var wc = new WNDCLASS();
        wc.lpfnWndProc = wpRef;
        wc.hInstance = GetModuleHandleW(null);
        wc.lpszClassName = "CdLabCounter";
        wc.hbrBackground = IntPtr.Zero;
        ushort atom = RegisterClassW(ref wc);
        Append("child_start pid=" + Process.GetCurrentProcess().Id + " requested_desktop=" + desk + " actual_desktop=" + ObjName(GetThreadDesktop(GetCurrentThreadId())) + " winsta=" + ObjName(GetProcessWindowStation()) + "\n");
        Append("RegisterClassW atom=" + atom + " err=" + Marshal.GetLastWin32Error() + "\n");
        childHwnd = CreateWindowExW(0, "CdLabCounter", "cdlab-counter clicks=0", 0x00CF0000 /*WS_OVERLAPPEDWINDOW*/ | 0x10000000 /*WS_VISIBLE*/,
            40, 40, 420, 320, IntPtr.Zero, IntPtr.Zero, wc.hInstance, IntPtr.Zero);
        Append("CreateWindowEx hwnd=" + childHwnd.ToInt64() + " err=" + Marshal.GetLastWin32Error() + "\n");
        if (childHwnd == IntPtr.Zero) return;
        Append("IsWindowVisible=" + IsWindowVisible(childHwnd) + " style=0x" + GetWindowLongW(childHwnd, -16).ToString("X8") + "\n");
        MSG m;
        while (GetMessageW(out m, IntPtr.Zero, 0, 0))
        {
            TranslateMessage(ref m);
            DispatchMessageW(ref m);
        }
    }

    static void Append(string s) { try { File.AppendAllText(childLogPath, s); } catch { } }

    static void PaintIt(IntPtr hdc, int w, int h)
    {
        var full = new RECT(); full.L = 0; full.T = 0; full.R = w; full.B = h;
        IntPtr bg = CreateSolidBrush(0x1E1414);
        FillRect(hdc, ref full, bg);
        DeleteObject(bg);
        var bar = new RECT(); bar.L = 20; bar.T = 20; bar.R = 80 + (clicks % 6) * 40; bar.B = 80;
        IntPtr accent = CreateSolidBrush(0x2E4DFF);
        FillRect(hdc, ref bar, accent);
        DeleteObject(accent);
        SetBkMode(hdc, 1);
        SetTextColor(hdc, 0xFFFFFF);
        var txt = new RECT(); txt.L = 20; txt.T = 120; txt.R = w - 20; txt.B = h - 20;
        DrawTextW(hdc, "CLICKS=" + clicks, -1, ref txt, 0x00000000);
        SetTextColor(hdc, 0x808080);
        var t2 = new RECT(); t2.L = 20; t2.T = 160; t2.R = w - 20; t2.B = h - 10;
        DrawTextW(hdc, "cd-lab hidden desktop probe", -1, ref t2, 0x00000000);
    }

    static IntPtr WndProcImpl(IntPtr h, uint msg, IntPtr w, IntPtr l)
    {
        switch (msg)
        {
            case 0x000F: // WM_PAINT
                {
                    PAINTSTRUCT ps; IntPtr hdc = BeginPaint(h, out ps);
                    RECT r; GetWindowRect(h, out r);
                    PaintIt(hdc, ps.rc.R - ps.rc.L, ps.rc.B - ps.rc.T);
                    EndPaint(h, ref ps);
                    return IntPtr.Zero;
                }
            case 0x0318: // WM_PRINTCLIENT
                {
                    RECT r; GetWindowRect(h, out r);
                    PaintIt(w, r.R - r.L, r.B - r.T);
                    return IntPtr.Zero;
                }
            case 0x0201: // WM_LBUTTONDOWN
                clicks++;
                SetWindowTextW(h, "cdlab-counter clicks=" + clicks);
                InvalidateRect(h, IntPtr.Zero, true);
                Append("mouse_down clicks=" + clicks + " lparam=" + l.ToInt64() + "\n");
                return IntPtr.Zero;
            case 0x0010: // WM_CLOSE
                PostQuitMessage(0);
                return IntPtr.Zero;
            case 0x0083: // WM_NCCALCSIZE handled by default
            default:
                return DefWindowProcW(h, msg, w, l);
        }
    }

    // ---------------- UIA inside a desktop ----------------
    static void UiaDesk(string outfile, string hwndHex)
    {
        var sb = new StringBuilder();
        try
        {
            sb.AppendLine("winsta=" + ObjName(GetProcessWindowStation()));
            sb.AppendLine("desktop=" + ObjName(GetThreadDesktop(GetCurrentThreadId())));
            var root = AutomationElement.RootElement;
            sb.AppendLine("root.name=" + root.Current.Name + " class=" + root.Current.ClassName);
            var cond = new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Window);
            var wins = root.FindAll(TreeScope.Descendants, cond);
            sb.AppendLine("uia_window_count=" + wins.Count);
            var all = root.FindAll(TreeScope.Descendants, Condition.TrueCondition);
            sb.AppendLine("uia_all_elements=" + all.Count);
            int kids = 0;
            var walker = TreeWalker.RawViewWalker;
            var c = walker.GetFirstChild(root);
            while (c != null) { kids++; if (kids <= 10) sb.AppendLine("  rawchild pid=" + c.Current.ProcessId + " class=" + c.Current.ClassName + " name=" + c.Current.Name + " hwnd=" + c.Current.NativeWindowHandle); c = walker.GetNextSibling(c); }
            sb.AppendLine("raw_children=" + kids);
            for (int i = 0; i < wins.Count && i < 10; i++)
            {
                var w = wins[i];
                sb.AppendLine("  uia_win[" + i + "] pid=" + w.Current.ProcessId + " name=" + w.Current.Name + " class=" + w.Current.ClassName + " hwnd=" + w.Current.NativeWindowHandle);
            }
            if (!string.IsNullOrEmpty(hwndHex))
            {
                long hv = Convert.ToInt64(hwndHex, 16);
                try
                {
                    var el = AutomationElement.FromHandle((IntPtr)hv);
                    sb.AppendLine("FromHandle(" + hwndHex + ") OK name=" + el.Current.Name + " pid=" + el.Current.ProcessId + " controlType=" + el.Current.ControlType.ProgrammaticName + " offscreen=" + el.Current.IsOffscreen);
                }
                catch (Exception e) { sb.AppendLine("FromHandle(" + hwndHex + ") EX " + e.GetType().Name + " 0x" + e.HResult.ToString("X8")); }
            }
        }
        catch (Exception e) { sb.AppendLine("UIA-EX " + e.GetType().Name + " HResult=0x" + e.HResult.ToString("X8") + " " + e.Message); }
        File.WriteAllText(outfile, sb.ToString());
    }

    // ---------------- core desktop experiment ----------------
    static void Desktop(string deskName)
    {
        bool createdByUs = deskName == "cd-lab";
        Log("== L3 desktop experiment desk=" + deskName + " " + DateTime.Now.ToString("s") + " ==");
        Log("parent winsta=" + ObjName(GetProcessWindowStation()) + " desktop=" + ObjName(GetThreadDesktop(GetCurrentThreadId())) + " session=" + Process.GetCurrentProcess().SessionId);
        const uint DESKTOP_ALL = 0x000F01FF;
        IntPtr hDesk;
        if (createdByUs) hDesk = CreateDesktopW(deskName, null, IntPtr.Zero, 0, DESKTOP_ALL, IntPtr.Zero);
        else if (deskName == "Default") { hDesk = GetThreadDesktop(GetCurrentThreadId()); Log("using thread desktop handle (own desktop, no OpenDesktop needed)"); }
        else hDesk = OpenDesktopW(deskName, 0, false, DESKTOP_ALL);
        Log((createdByUs ? "CreateDesktopW=" : "OpenDesktopW=") + deskName + " -> " + (hDesk != IntPtr.Zero ? "OK " + hDesk.ToString("X") : "FAIL err=" + Marshal.GetLastWin32Error()));
        if (hDesk == IntPtr.Zero) return;

        string tag = deskName == "Default" ? "def" : "cdlab";
        string childLog = Path.Combine(OUT, "child-" + tag + ".log");
        if (File.Exists(childLog)) File.Delete(childLog);

        var exe = Process.GetCurrentProcess().MainModule.FileName;
        var si = new STARTUPINFO(); si.cb = Marshal.SizeOf(si); si.lpDesktop = deskName;
        PROCESS_INFORMATION pi;
        string cmd = "\"" + exe + "\" child \"" + childLog + "\" " + deskName;
        bool ok = CreateProcessW(exe, cmd, IntPtr.Zero, IntPtr.Zero, false, 0x00000010, IntPtr.Zero, OUT, ref si, out pi);
        Log("CreateProcessW on " + deskName + "=" + ok + " err=" + Marshal.GetLastWin32Error() + " pid=" + pi.pid);
        if (!ok) { if (createdByUs) CloseDesktop(hDesk); return; }
        Sleep(2500);
        Log("child log:\n" + (File.Exists(childLog) ? File.ReadAllText(childLog) : "(missing)"));

        var labWins = new List<string>(); var labHwnds = new List<IntPtr>();
        EnumWindowsProc cbLab = (h, l) =>
        {
            var t = new StringBuilder(256); GetWindowTextW(h, t, 256);
            uint pid; GetWindowThreadProcessId(h, out pid);
            labWins.Add("hwnd=0x" + h.ToString("X") + " pid=" + pid + " title=\"" + t + "\"");
            labHwnds.Add(h); return true;
        };
        bool r1 = EnumDesktopWindows(hDesk, cbLab, IntPtr.Zero); GC.KeepAlive(cbLab);
        Log("EnumDesktopWindows(" + deskName + ")=" + r1 + " count=" + labWins.Count);
        foreach (var s in labWins) Log("  [" + deskName + "] " + s);

        var defWins = new List<string>();
        EnumWindowsProc cbDef = (h, l) =>
        {
            var t = new StringBuilder(256); GetWindowTextW(h, t, 256);
            uint pid; GetWindowThreadProcessId(h, out pid);
            if (t.Length > 0) defWins.Add("hwnd=0x" + h.ToString("X") + " pid=" + pid + " title=\"" + t + "\"");
            return true;
        };
        bool r2 = EnumWindows(cbDef, IntPtr.Zero); GC.KeepAlive(cbDef);
        Log("EnumWindows(thread's desktop)=" + r2 + " titled=" + defWins.Count);
        foreach (var s in defWins) Log("  [current] " + s);

        IntPtr target = IntPtr.Zero;
        foreach (IntPtr h in labHwnds) { uint pid; GetWindowThreadProcessId(h, out pid); if (pid == pi.pid) { target = h; break; } }
        Log("counter_hwnd=" + (target == IntPtr.Zero ? "NOT FOUND" : "0x" + target.ToString("X")));
        if (target == IntPtr.Zero) { TerminateProcess(pi.hProcess, 0); if (createdByUs) CloseDesktop(hDesk); return; }

        // ---- cursor ----
        Log("-- cursor --");
        RunOn(IntPtr.Zero, "cur#read1", () => { POINT p; bool g = GetCursorPos(out p); Log("[current] GetCursorPos=" + g + " (" + p.X + "," + p.Y + ") err=" + Marshal.GetLastWin32Error()); });
        if (createdByUs) RunOn(hDesk, "cd-lab#set", () =>
        {
            bool s = SetCursorPos(100, 100); int e1 = Marshal.GetLastWin32Error();
            POINT p; bool g = GetCursorPos(out p); int e2 = Marshal.GetLastWin32Error();
            Log("[cd-lab] SetCursorPos(100,100)=" + s + " err=" + e1 + "; GetCursorPos=" + g + " (" + p.X + "," + p.Y + ") err=" + e2);
            Log("[cd-lab] SM_CXSCREEN=" + GetSystemMetrics(0) + " SM_CYSCREEN=" + GetSystemMetrics(1) + " SM_CMONITORS=" + GetSystemMetrics(80));
            bool comp; int hr = DwmIsCompositionEnabled(out comp);
            Log("[cd-lab] DwmIsCompositionEnabled hr=0x" + hr.ToString("X8") + " enabled=" + comp);
            IntPtr idh = OpenInputDesktop(0, false, 0x0001);
            Log("[cd-lab] OpenInputDesktop=" + (idh == IntPtr.Zero ? "FAIL err=" + Marshal.GetLastWin32Error() : "OK name=" + ObjName(idh) + " sameAsThis=" + (idh == hDesk)));
            Log("[cd-lab] GetForegroundWindow=0x" + GetForegroundWindow().ToString("X"));
        });
        RunOn(IntPtr.Zero, "cur#read2", () => { POINT p; GetCursorPos(out p); Log("[current] GetCursorPos after cd-lab attempt (" + p.X + "," + p.Y + ")"); });
        RunOn(IntPtr.Zero, "cur#set", () => { bool s = SetCursorPos(640, 360); Log("[current] SetCursorPos(640,360)=" + s + " err=" + Marshal.GetLastWin32Error()); });
        if (createdByUs) RunOn(hDesk, "cd-lab#read2", () => { POINT p; GetCursorPos(out p); Log("[cd-lab] GetCursorPos after current-desktop SetCursorPos (" + p.X + "," + p.Y + ")"); });

        // ---- PostMessage click ----
        Log("-- postmessage click --");
        for (int i = 0; i < 3; i++)
        {
            IntPtr lp = (IntPtr)((120 << 16) | 60);
            bool d = PostMessageW(target, 0x0200, IntPtr.Zero, lp);
            bool dn = PostMessageW(target, 0x0201, (IntPtr)1, lp);
            bool up = PostMessageW(target, 0x0202, IntPtr.Zero, lp);
            Log("PostMessage #" + i + " move=" + d + " down=" + dn + " up=" + up + " err=" + Marshal.GetLastWin32Error());
            Sleep(250);
        }
        Sleep(500);
        var title = new StringBuilder(256); GetWindowTextW(target, title, 256);
        Log("title_after_post=" + title);
        Log("child log after posts:\n" + (File.Exists(childLog) ? File.ReadAllText(childLog) : "(missing)"));
        Log("fg_current_after_posts=0x" + GetForegroundWindow().ToString("X"));

        // ---- SendInput ----
        Log("-- sendinput --");
        int before = File.Exists(childLog) ? File.ReadAllLines(childLog).Length : 0;
        RunOn(createdByUs ? hDesk : IntPtr.Zero, "sendinput", () =>
        {
            var inp = new INPUT[3];
            inp[0].type = 0; inp[0].mi.dx = 30; inp[0].mi.dy = 20; inp[0].mi.dwFlags = 0x0001;
            inp[1].type = 0; inp[1].mi.dwFlags = 0x0002;
            inp[2].type = 0; inp[2].mi.dwFlags = 0x0004;
            uint sent = SendInput(3, inp, Marshal.SizeOf(typeof(INPUT)));
            Log("[sendinput] SendInput(3)=" + sent + " err=" + Marshal.GetLastWin32Error());
        });
        Sleep(600);
        int after = File.Exists(childLog) ? File.ReadAllLines(childLog).Length : 0;
        Log("sendinput_child_log_delta=" + (after - before));
        GetWindowTextW(target, title, 256); Log("title_after_sendinput=" + title);

        // ---- capture ----
        Log("-- capture --");
        RECT wr; GetWindowRect(target, out wr);
        int w = wr.R - wr.L, hgt = wr.B - wr.T;
        Log("window_rect=" + wr.L + "," + wr.T + "," + wr.R + "," + wr.B + " size=" + w + "x" + hgt);
        Log("IsWindowVisible(cross-desktop query)=" + IsWindowVisible(target) + " style=0x" + GetWindowLongW(target, -16).ToString("X8"));
        CaptureA(target, w, hgt, "printwindow0-" + tag + ".bmp", 0);
        CaptureA(target, w, hgt, "printwindow1-" + tag + ".bmp", 1);
        // window DC blit
        {
            IntPtr wdc = GetWindowDC(target); Log("GetWindowDC=" + wdc.ToString("X"));
            IntPtr md = CreateCompatibleDC(IntPtr.Zero), bm = CreateCompatibleBitmap(md, w, hgt);
            IntPtr o = SelectObject(md, bm);
            bool bb = BitBlt(md, 0, 0, w, hgt, wdc, 0, 0, 0x00CC0020);
            Log("BitBlt(windowDC)=" + bb + " err=" + Marshal.GetLastWin32Error());
            DumpAndStat(md, bm, w, hgt, "bitblt-windowdc-" + tag + ".bmp");
            SelectObject(md, o); DeleteObject(bm); DeleteDC(md); ReleaseDC(target, wdc);
        }
        // screen DC blit on both desktops
        RunOn(IntPtr.Zero, "shot#current", () => ScreenShot("screen-current-" + tag + ".bmp"));
        if (createdByUs) RunOn(hDesk, "shot#cdlab", () => ScreenShot("screen-cdlab.bmp"));

        // ---- UIA in the child's desktop ----
        Log("-- uia in desktop " + deskName + " --");
        string uiaOut = Path.Combine(OUT, "uia-" + tag + ".txt");
        var si2 = new STARTUPINFO(); si2.cb = Marshal.SizeOf(si2); si2.lpDesktop = deskName;
        PROCESS_INFORMATION pi2;
        string cmd2 = "\"" + exe + "\" uiadesk \"" + uiaOut + "\" 0x" + target.ToInt64().ToString("X");
        bool ok3 = CreateProcessW(exe, cmd2, IntPtr.Zero, IntPtr.Zero, false, 0x00000010, IntPtr.Zero, OUT, ref si2, out pi2);
        Log("spawn uiadesk on " + deskName + "=" + ok3 + " err=" + Marshal.GetLastWin32Error());
        if (ok3) { WaitForSingleObject(pi2.hProcess, 20000); Sleep(300); }
        Log("uia-" + tag + ".txt:\n" + (File.Exists(uiaOut) ? File.ReadAllText(uiaOut) : "(missing)"));

        // ---- UIA from current desktop seeing the other desktop's window ----
        Log("-- uia from current desktop --");
        try
        {
            var root = AutomationElement.RootElement;
            var cond = new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Window);
            var wins = root.FindAll(TreeScope.Descendants, cond);
            int seen = 0;
            for (int i = 0; i < wins.Count; i++) if (wins[i].Current.NativeWindowHandle == target.ToInt64()) seen++;
            Log("[current-uia] window_count=" + wins.Count + " seesTarget=" + (seen > 0));
            try { var el = AutomationElement.FromHandle(target); Log("[current-uia] FromHandle(target) OK name=" + el.Current.Name + " pid=" + el.Current.ProcessId + " offscreen=" + el.Current.IsOffscreen); }
            catch (Exception ex) { Log("[current-uia] FromHandle(target) EX " + ex.GetType().Name + " 0x" + ex.HResult.ToString("X8")); }
        }
        catch (Exception e) { Log("UIA current EX " + e.GetType().Name + " 0x" + e.HResult.ToString("X8")); }

        // ---- cleanup ----
        Log("-- cleanup --");
        TerminateProcess(pi.hProcess, 0);
        if (ok3) TerminateProcess(pi2.hProcess, 0);
        WaitForSingleObject(pi.hProcess, 5000);
        CloseHandle(pi.hProcess); CloseHandle(pi.hThread);
        if (ok3) { CloseHandle(pi2.hProcess); CloseHandle(pi2.hThread); }
        Sleep(800);
        int afterCount = 0;
        EnumWindowsProc cbAfter = (h, l) => { afterCount++; return true; };
        EnumDesktopWindows(hDesk, cbAfter, IntPtr.Zero); GC.KeepAlive(cbAfter);
        Log("EnumDesktopWindows(" + deskName + ") after terminate=" + afterCount);
        if (createdByUs)
        {
            Log("CloseDesktop=" + CloseDesktop(hDesk));
            IntPtr reopen = OpenDesktopW(deskName, 0, false, DESKTOP_ALL);
            Log("OpenDesktopW after close=" + (reopen == IntPtr.Zero ? "FAIL err=" + Marshal.GetLastWin32Error() + " (destroyed)" : "STILL EXISTS"));
            if (reopen != IntPtr.Zero) CloseDesktop(reopen);
        }
        try { var p2 = Process.GetProcessById((int)pi.pid); Log("child alive=" + (!p2.HasExited)); } catch { Log("child pid gone"); }
        File.WriteAllText(Path.Combine(OUT, "run-" + tag + ".log"), report.ToString());
    }

    static void ScreenShot(string name)
    {
        IntPtr sdc = GetDC(IntPtr.Zero);
        int sw = GetDeviceCaps(sdc, 8), sh = GetDeviceCaps(sdc, 10);
        Log("  screen " + sw + "x" + sh + " bpp=" + GetDeviceCaps(sdc, 12) + " tech=" + GetDeviceCaps(sdc, 2));
        IntPtr md = CreateCompatibleDC(sdc), bm = CreateCompatibleBitmap(sdc, sw, sh);
        IntPtr o = SelectObject(md, bm);
        bool bb = BitBlt(md, 0, 0, sw, sh, sdc, 0, 0, 0x00CC0020);
        Log("  BitBlt(screen)=" + bb + " err=" + Marshal.GetLastWin32Error());
        DumpAndStat(md, bm, sw, sh, name);
        SelectObject(md, o); DeleteObject(bm); DeleteDC(md); ReleaseDC(IntPtr.Zero, sdc);
    }

    static void RunOn(IntPtr hDesk, string tag, Action body)
    {
        Exception ex = null;
        var t = new Thread(() =>
        {
            try
            {
                if (hDesk != IntPtr.Zero && !SetThreadDesktop(hDesk)) Log("[" + tag + "] SetThreadDesktop FAIL err=" + Marshal.GetLastWin32Error());
                body();
            }
            catch (Exception e) { ex = e; }
        });
        t.IsBackground = true; t.Start(); t.Join();
        if (ex != null) Log("[" + tag + "] EX " + ex.GetType().Name + " " + ex.Message);
    }

    static void CaptureA(IntPtr target, int w, int h, string name, uint flags)
    {
        IntPtr md = CreateCompatibleDC(IntPtr.Zero); IntPtr bm = CreateCompatibleBitmap(md, w, h);
        IntPtr o = SelectObject(md, bm);
        bool pw = PrintWindow(target, md, flags);
        Log("  PrintWindow(flags=" + flags + ")=" + pw + " err=" + Marshal.GetLastWin32Error());
        DumpAndStat(md, bm, w, h, name);
        SelectObject(md, o); DeleteObject(bm); DeleteDC(md);
    }

    static void DumpAndStat(IntPtr hdcSrc, IntPtr hbm, int w, int h, string name)
    {
        if (w <= 0 || h <= 0) { Log("  capture " + name + ": bad size"); return; }
        var bi = new BITMAPINFO();
        bi.h.biSize = 40; bi.h.biWidth = w; bi.h.biHeight = -h; bi.h.biPlanes = 1; bi.h.biBitCount = 32;
        int stride = w * 4; byte[] bits = new byte[stride * h];
        int lines = GetDIBits(hdcSrc, hbm, 0, (uint)h, bits, ref bi, 0);
        if (lines <= 0) { Log("  GetDIBits(" + name + ") FAIL err=" + Marshal.GetLastWin32Error()); return; }
        var set = new HashSet<int>(); long nonblack = 0; int minX = int.MaxValue, minY = int.MaxValue, maxX = -1, maxY = -1;
        for (int y = 0; y < h; y++)
            for (int x = 0; x < w; x++)
            {
                int o = y * stride + x * 4;
                int c = (bits[o] << 16) | (bits[o + 1] << 8) | bits[o + 2];
                if (set.Count < 5000) set.Add(c);
                if (c != 0) { nonblack++; if (x < minX) minX = x; if (y < minY) minY = y; if (x > maxX) maxX = x; if (y > maxY) maxY = y; }
            }
        Log("  capture " + name + ": " + w + "x" + h + " uniqueColors=" + set.Count + " nonBlackPx=" + nonblack + "/" + (long)w * h + " bbox=" + minX + "," + minY + "," + maxX + "," + maxY);
        try
        {
            using (var fs = new FileStream(Path.Combine(OUT, name), FileMode.Create))
            using (var bw = new BinaryWriter(fs))
            {
                int rowSize = w * 3; int pad = (4 - rowSize % 4) % 4; int imgSize = (rowSize + pad) * h;
                bw.Write((ushort)0x4D42); bw.Write(14 + 40 + imgSize); bw.Write(0); bw.Write(14 + 40);
                bw.Write(40); bw.Write(w); bw.Write(h); bw.Write((ushort)1); bw.Write((ushort)24); bw.Write(0); bw.Write(imgSize);
                bw.Write(2835); bw.Write(2835); bw.Write(0); bw.Write(0);
                for (int y = h - 1; y >= 0; y--)
                {
                    for (int x = 0; x < w; x++) { int o = y * stride + x * 4; bw.Write(bits[o]); bw.Write(bits[o + 1]); bw.Write(bits[o + 2]); }
                    for (int p = 0; p < pad; p++) bw.Write((byte)0);
                }
            }
        }
        catch (Exception e) { Log("  bmp write fail " + e.Message); }
    }

    // ---------------- cross-session UIA ----------------
    static void UiaCross(string hwndArg)
    {
        Log("== cross-session UIA " + DateTime.Now.ToString("s") + " ==");
        Log("winsta=" + ObjName(GetProcessWindowStation()) + " desktop=" + ObjName(GetThreadDesktop(GetCurrentThreadId())) + " session=" + Process.GetCurrentProcess().SessionId);
        var s1 = new Dictionary<int, string>();
        foreach (var p in Process.GetProcesses()) { try { if (p.SessionId == 1) s1[p.Id] = p.ProcessName; } catch { } }
        Log("session1_process_count=" + s1.Count);
        var mine = new List<string>();
        EnumWindowsProc cb = (h, l) =>
        {
            uint pid; GetWindowThreadProcessId(h, out pid);
            var t = new StringBuilder(200); GetWindowTextW(h, t, 200);
            if (t.Length > 0) mine.Add("hwnd=0x" + h.ToString("X") + " pid=" + pid + " title=\"" + t + "\"");
            return true;
        };
        EnumWindows(cb, IntPtr.Zero); GC.KeepAlive(cb);
        Log("EnumWindows(session0)count=" + mine.Count);
        foreach (var s in mine) Log("  " + s);
        try
        {
            var root = AutomationElement.RootElement;
            Log("root.name=" + root.Current.Name + " class=" + root.Current.ClassName);
            var cond = new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Window);
            var wins = root.FindAll(TreeScope.Descendants, cond);
            int crossHits = 0;
            for (int i = 0; i < wins.Count; i++) if (s1.ContainsKey(wins[i].Current.ProcessId)) crossHits++;
            Log("uia_window_count=" + wins.Count + " session1_hits=" + crossHits);
        }
        catch (Exception e) { Log("RootElement EX " + e.GetType().Name + " 0x" + e.HResult.ToString("X8") + " " + e.Message); }
        if (!string.IsNullOrEmpty(hwndArg))
        {
            long hv = hwndArg.StartsWith("0x") ? Convert.ToInt64(hwndArg.Substring(2), 16) : Convert.ToInt64(hwndArg);
            IntPtr cand = (IntPtr)hv;
            Log("-- probe hwnd " + hwndArg + " --");
            uint pid; uint tid = GetWindowThreadProcessId(cand, out pid);
            Log("GetWindowThreadProcessId tid=0x" + tid.ToString("X") + " pid=" + pid + " err=" + Marshal.GetLastWin32Error());
            try { var el = AutomationElement.FromHandle(cand); Log("FromHandle OK name=" + el.Current.Name + " pid=" + el.Current.ProcessId); }
            catch (Exception e) { Log("FromHandle EX " + e.GetType().Name + " HResult=0x" + e.HResult.ToString("X8") + " msg=" + e.Message); }
            try { var el2 = AutomationElement.FromPoint(new System.Windows.Point(300, 300)); Log("FromPoint OK name=" + el2.Current.Name); }
            catch (Exception e) { Log("FromPoint EX " + e.GetType().Name + " 0x" + e.HResult.ToString("X8")); }
            try
            {
                var fg = AutomationElement.FocusedElement;
                Log("FocusedElement name=" + fg.Current.Name + " pid=" + fg.Current.ProcessId);
            }
            catch (Exception e) { Log("FocusedElement EX " + e.GetType().Name + " 0x" + e.HResult.ToString("X8")); }
        }
        // kernel-level contrast: can we open a session-1 process?
        int anyS1 = 0; foreach (var kv in s1) { anyS1 = kv.Key; break; }
        if (anyS1 != 0)
        {
            IntPtr hp = OpenProcess(0x1000 | 0x0010, false, (uint)anyS1);
            Log("OpenProcess(session1 pid=" + anyS1 + ")=" + (hp != IntPtr.Zero ? "OK" : "FAIL err=" + Marshal.GetLastWin32Error()));
            if (hp != IntPtr.Zero) CloseHandle(hp);
            try { var pr = Process.GetProcessById(anyS1); Log("GetProcessById session=" + pr.SessionId + " MainWindowHandle=0x" + pr.MainWindowHandle.ToString("X")); } catch (Exception e) { Log("GetProcessById EX " + e.Message); }
        }
        File.WriteAllText(Path.Combine(OUT, "uia-cross.log"), report.ToString());
    }
}
