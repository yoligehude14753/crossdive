# CrossDive Windows helper - single-file PowerShell + inline C# (no external deps).
#
# Contract: this file speaks the frozen DesktopHelperProtocol (src/contracts.ts)
# as JSON lines on stdin/stdout:
#   request   {"id":"1","cmd":"ping","params":{...}}
#   response  {"id":"1","ok":true,"result":{...}} / {"id":"1","ok":false,"error":"...","code":"..."}
#   event     {"event":"emergency_stop","reason":"esc_double_tap"}          (no "id")
#
# Usage
#   powershell -NoProfile -ExecutionPolicy Bypass -File win-helper.ps1
#   powershell -NoProfile -ExecutionPolicy Bypass -File win-helper.ps1 -Once
#   echo {"id":"1","cmd":"ping"} | powershell -NoProfile -ExecutionPolicy Bypass -File win-helper.ps1 -Once
#
# Switches
#   -Once         read stdin line by line, answer every line, then exit (batch / remote check)
#   -NoHook       do not install the WH_KEYBOARD_LL Esc x2 hook
#   -CheckAccessibility  test only the current foreground UIA root, then exit
#   -HideConsole  hide the console window (interactive launches only)
#
# Notes
#   * Coordinates crossing the protocol are PHYSICAL PIXELS of the virtual
#     desktop. Normalising to [0,1000] is the TypeScript driver's job.
#   * This source file is deliberately pure ASCII: Windows PowerShell 5.1 reads
#     .ps1 files with the ANSI code page unless a BOM is present, so non-ASCII
#     literals would be mangled. Glyphs such as the U+00B7 middle dot and the
#     U+00D7 multiplication sign are emitted through C# escape sequences.
#   * Nothing is installed, nothing is signed, nothing is downloaded: the C# is
#     compiled in memory by Add-Type against assemblies that ship with Windows.

[CmdletBinding()]
param(
  [switch]$Once,
  [switch]$NoHook,
  [switch]$CheckAccessibility,
  [switch]$HideConsole
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

# Load the framework assemblies once; Add-Type then only has to compile our own
# source and can resolve every reference from these already-loaded images.
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type -AssemblyName WindowsBase
Add-Type -AssemblyName System.Web.Extensions

if (-not ('CrossDive.WinHelper' -as [type])) {
  $refs = @(
    'System.dll',
    'System.Core.dll',
    [System.Drawing.Bitmap].Assembly.Location,
    [System.Windows.Forms.Form].Assembly.Location,
    [System.Windows.Automation.AutomationElement].Assembly.Location,
    [System.Windows.Automation.AutomationElementIdentifiers].Assembly.Location,
    [System.Windows.Rect].Assembly.Location,
    [System.Web.Script.Serialization.JavaScriptSerializer].Assembly.Location
  )

  $source = @'
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.Principal;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Automation;
using System.Windows.Automation.Text;
using System.Windows.Forms;

namespace CrossDive
{
    // ------------------------------------------------------------------ //
    // Win32 surface
    // ------------------------------------------------------------------ //
    [StructLayout(LayoutKind.Sequential)]
    internal struct RECT { public int Left, Top, Right, Bottom; }

    [StructLayout(LayoutKind.Sequential)]
    internal struct POINT { public int X, Y; }

    [StructLayout(LayoutKind.Sequential)]
    internal struct MOUSEINPUT
    {
        public int dx;
        public int dy;
        public uint mouseData;
        public uint dwFlags;
        public uint time;
        public IntPtr dwExtraInfo;
    }

    [StructLayout(LayoutKind.Sequential)]
    internal struct KEYBDINPUT
    {
        public ushort wVk;
        public ushort wScan;
        public uint dwFlags;
        public uint time;
        public IntPtr dwExtraInfo;
    }

    [StructLayout(LayoutKind.Explicit)]
    internal struct INPUTUNION
    {
        [FieldOffset(0)] public MOUSEINPUT mi;
        [FieldOffset(0)] public KEYBDINPUT ki;
    }

    [StructLayout(LayoutKind.Sequential)]
    internal struct INPUT
    {
        public uint type;
        public INPUTUNION u;
    }

    [StructLayout(LayoutKind.Sequential)]
    internal struct KBDLLHOOKSTRUCT
    {
        public int vkCode;
        public int scanCode;
        public int flags;
        public int time;
        public IntPtr dwExtraInfo;
    }

    internal delegate IntPtr HookProc(int nCode, IntPtr wParam, IntPtr lParam);
    internal delegate bool EnumProc(IntPtr hwnd, IntPtr lParam);

    // waveIn (winmm.dll) interop: 16 kHz / 16-bit / mono PCM capture.
    [StructLayout(LayoutKind.Sequential)]
    internal struct WAVEFORMATEX
    {
        public ushort wFormatTag;
        public ushort nChannels;
        public uint nSamplesPerSec;
        public uint nAvgBytesPerSec;
        public ushort nBlockAlign;
        public ushort wBitsPerSample;
        public ushort cbSize;
    }

    [StructLayout(LayoutKind.Sequential)]
    internal struct WAVEHDR
    {
        public IntPtr lpData;
        public uint dwBufferLength;
        public uint dwBytesRecorded;
        public IntPtr dwUser;
        public uint dwFlags;
        public uint dwLoops;
        public IntPtr lpNext;
        public IntPtr lpReserved;
    }

    internal static class Native
    {
        public const int SM_CXSCREEN = 0;
        public const int SM_CYSCREEN = 1;
        public const int SM_XVIRTUALSCREEN = 76;
        public const int SM_YVIRTUALSCREEN = 77;
        public const int SM_CXVIRTUALSCREEN = 78;
        public const int SM_CYVIRTUALSCREEN = 79;

        public const int GWL_STYLE = -16;
        public const int GWL_EXSTYLE = -20;

        public const int WS_EX_TOPMOST = 0x00000008;
        public const int WS_EX_TRANSPARENT = 0x00000020;
        public const int WS_EX_TOOLWINDOW = 0x00000080;
        public const int WS_EX_LAYERED = 0x00080000;
        public const int WS_EX_NOACTIVATE = 0x08000000;

        public const uint INPUT_MOUSE = 0;
        public const uint INPUT_KEYBOARD = 1;

        public const uint MOUSEEVENTF_MOVE = 0x0001;
        public const uint MOUSEEVENTF_LEFTDOWN = 0x0002;
        public const uint MOUSEEVENTF_LEFTUP = 0x0004;
        public const uint MOUSEEVENTF_RIGHTDOWN = 0x0008;
        public const uint MOUSEEVENTF_RIGHTUP = 0x0010;
        public const uint MOUSEEVENTF_MIDDLEDOWN = 0x0020;
        public const uint MOUSEEVENTF_MIDDLEUP = 0x0040;
        public const uint MOUSEEVENTF_WHEEL = 0x0800;
        public const uint MOUSEEVENTF_HWHEEL = 0x1000;
        public const uint MOUSEEVENTF_ABSOLUTE = 0x8000;
        public const uint MOUSEEVENTF_VIRTUALDESK = 0x4000;

        public const uint KEYEVENTF_EXTENDEDKEY = 0x0001;
        public const uint KEYEVENTF_KEYUP = 0x0002;
        public const uint KEYEVENTF_UNICODE = 0x0004;

        public const int LLKHF_INJECTED = 0x10;
        public const int WH_KEYBOARD_LL = 13;
        public const int WM_KEYDOWN = 0x0100;
        public const int WM_SYSKEYDOWN = 0x0104;
        public const int VK_ESCAPE = 0x1B;

        public const int SW_RESTORE = 9;
        public const int SW_HIDE = 0;
        public static readonly IntPtr HWND_TOPMOST = (IntPtr)(-1);
        public const uint SWP_NOACTIVATE = 0x0010;
        public const uint SWP_SHOWWINDOW = 0x0040;
        public const int SW_SHOWNOACTIVATE = 4;
        public const uint DWMWA_CLOAKED = 14;

        [DllImport("user32.dll")] public static extern int GetSystemMetrics(int index);
        [DllImport("user32.dll", SetLastError = true)] public static extern bool SetProcessDpiAwarenessContext(IntPtr value);
        [DllImport("user32.dll", SetLastError = true)] public static extern IntPtr SetThreadDpiAwarenessContext(IntPtr value);
        [DllImport("shcore.dll")] public static extern int SetProcessDpiAwareness(int value);
        [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
        [DllImport("user32.dll")] public static extern IntPtr GetAncestor(IntPtr h, uint flag);
        [DllImport("wtsapi32.dll", CharSet = CharSet.Unicode)]
        public static extern bool WTSQuerySessionInformationW(IntPtr server, int session, int field, out IntPtr buffer, out int size);
        [DllImport("wtsapi32.dll")] public static extern void WTSFreeMemory(IntPtr buffer);
        [DllImport("user32.dll")] public static extern IntPtr GetDesktopWindow();
        [DllImport("user32.dll")] public static extern IntPtr GetShellWindow();
        [DllImport("user32.dll", SetLastError = true)] public static extern IntPtr OpenInputDesktop(uint flags, bool inherit, uint access);
        [DllImport("user32.dll")] public static extern bool CloseDesktop(IntPtr desktop);
        [DllImport("user32.dll")] public static extern IntPtr GetThreadDesktop(uint threadId);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern bool GetUserObjectInformationW(IntPtr obj, int index, StringBuilder name, uint bytes, out uint needed);
        [DllImport("kernel32.dll")] public static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
        [DllImport("kernel32.dll")] public static extern bool CloseHandle(IntPtr handle);
        [DllImport("advapi32.dll")] public static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);
        [DllImport("advapi32.dll")] public static extern bool GetTokenInformation(IntPtr token, int info, IntPtr buffer, int size, out int needed);
        [DllImport("advapi32.dll")] public static extern IntPtr GetSidSubAuthorityCount(IntPtr sid);
        [DllImport("advapi32.dll")] public static extern IntPtr GetSidSubAuthority(IntPtr sid, uint index);
        [DllImport("user32.dll")] public static extern int GetWindowLong(IntPtr h, int index);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowTextW(IntPtr h, StringBuilder sb, int max);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassNameW(IntPtr h, StringBuilder sb, int max);
        [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
        [DllImport("user32.dll")] public static extern bool IsWindowEnabled(IntPtr h);
        [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr h);
        [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
        [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
        [DllImport("user32.dll")] public static extern bool GetClientRect(IntPtr h, out RECT r);
        [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int cmd);
        [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int cx, int cy, uint flags);
        [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
        [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr h);
        [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
        [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint attach, uint attachTo, bool ok);
        [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
        [DllImport("user32.dll")] public static extern bool GetCursorPos(out POINT p);
        [DllImport("user32.dll")] public static extern IntPtr WindowFromPoint(POINT p);
        [DllImport("user32.dll")] public static extern IntPtr GetConsoleWindow();
        [DllImport("user32.dll")] public static extern uint GetDpiForWindow(IntPtr h);
        [DllImport("user32.dll")] public static extern uint GetDpiForSystem();
        [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc proc, IntPtr lp);
        [DllImport("user32.dll", SetLastError = true)] public static extern IntPtr SetWindowsHookExW(int id, HookProc proc, IntPtr mod, uint tid);
        [DllImport("user32.dll")] public static extern bool UnhookWindowsHookEx(IntPtr hook);
        [DllImport("user32.dll")] public static extern IntPtr CallNextHookEx(IntPtr hook, int code, IntPtr w, IntPtr l);
        [DllImport("user32.dll", SetLastError = true)] public static extern uint SendInput(uint count, INPUT[] inputs, int size);
        [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr GetModuleHandleW(string name);
        [DllImport("dwmapi.dll")] public static extern int DwmGetWindowAttribute(IntPtr h, uint attr, out int value, int size);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr SendMessageTimeoutW(
            IntPtr h, uint msg, IntPtr w, IntPtr l, uint flags, uint timeout, out IntPtr result);

        // ---- winmm waveIn (audio capture) ----
        public const uint WAVE_MAPPER = 0xFFFFFFFF;
        public const uint CALLBACK_NULL = 0x00000000;
        public const uint WHDR_DONE = 0x00000001;
        public const uint WHDR_PREPARED = 0x00000002;
        public const int MMSYSERR_NOERROR = 0;
        public const int MMSYSERR_ALLOCATED = 4;
        public const int WAVERR_BADFORMAT = 32;

        [DllImport("winmm.dll")] public static extern uint waveInGetNumDevs();
        [DllImport("winmm.dll")] public static extern int waveInOpen(out IntPtr hwi, uint device, ref WAVEFORMATEX fmt, IntPtr callback, IntPtr instance, uint flags);
        [DllImport("winmm.dll")] public static extern int waveInPrepareHeader(IntPtr hwi, IntPtr header, int size);
        [DllImport("winmm.dll")] public static extern int waveInUnprepareHeader(IntPtr hwi, IntPtr header, int size);
        [DllImport("winmm.dll")] public static extern int waveInAddBuffer(IntPtr hwi, IntPtr header, int size);
        [DllImport("winmm.dll")] public static extern int waveInStart(IntPtr hwi);
        [DllImport("winmm.dll")] public static extern int waveInStop(IntPtr hwi);
        [DllImport("winmm.dll")] public static extern int waveInReset(IntPtr hwi);
        [DllImport("winmm.dll")] public static extern int waveInClose(IntPtr hwi);
        [DllImport("winmm.dll", CharSet = CharSet.Unicode)] public static extern int waveInGetErrorTextW(int code, StringBuilder text, int cchText);
    }

    // ------------------------------------------------------------------ //
    // JSON in / JSON out (System.Web.Script.Serialization, no external deps)
    // ------------------------------------------------------------------ //
    internal static class Json
    {
        static readonly JavaScriptSerializer Ser = new JavaScriptSerializer();
        static readonly object Gate = new object();

        static Json()
        {
            Ser.MaxJsonLength = 64 * 1024 * 1024;
            Ser.RecursionLimit = 64;
        }

        public static string Write(object value)
        {
            lock (Gate) { return Ser.Serialize(value); }
        }

        public static Dictionary<string, object> ReadObject(string line)
        {
            lock (Gate)
            {
                object parsed = Ser.DeserializeObject(line);
                Dictionary<string, object> d = parsed as Dictionary<string, object>;
                return d;
            }
        }

        public static string Str(Dictionary<string, object> d, string key, string fallback)
        {
            if (d == null || !d.ContainsKey(key) || d[key] == null) return fallback;
            return Convert.ToString(d[key], CultureInfo.InvariantCulture);
        }

        public static double Num(Dictionary<string, object> d, string key, double fallback)
        {
            if (d == null || !d.ContainsKey(key) || d[key] == null) return fallback;
            try { return Convert.ToDouble(d[key], CultureInfo.InvariantCulture); }
            catch { return fallback; }
        }

        public static bool Bool(Dictionary<string, object> d, string key, bool fallback)
        {
            if (d == null || !d.ContainsKey(key) || d[key] == null) return fallback;
            object v = d[key];
            if (v is bool) return (bool)v;
            string s = Convert.ToString(v, CultureInfo.InvariantCulture);
            if (s == null) return fallback;
            s = s.Trim().ToLowerInvariant();
            return s == "true" || s == "1" || s == "yes";
        }
    }

    // ------------------------------------------------------------------ //
    // stdio line pump - raw UTF-8 on the process handles, never the console
    // ------------------------------------------------------------------ //
    internal static class Io
    {
        static readonly object Gate = new object();
        static StreamWriter Out;
        static StreamReader In;

        public static void Init()
        {
            UTF8Encoding utf8 = new UTF8Encoding(false);
            Out = new StreamWriter(Console.OpenStandardOutput(), utf8, 16384);
            Out.AutoFlush = true;
            Out.NewLine = "\n";
            In = new StreamReader(Console.OpenStandardInput(), utf8, false, 16384);
        }

        public static string ReadLine()
        {
            try { return In.ReadLine(); }
            catch { return null; }
        }

        public static void Emit(string line)
        {
            if (line == null) return;
            lock (Gate)
            {
                try { Out.WriteLine(line); Out.Flush(); }
                catch { }
            }
        }

        public static void EmitObject(object payload)
        {
            Emit(Json.Write(payload));
        }
    }

    // ------------------------------------------------------------------ //
    // Geometry: one global space = the virtual desktop in physical pixels
    // ------------------------------------------------------------------ //
    internal struct VRect
    {
        public int Left, Top, Width, Height;
        public int Right { get { return Left + Width; } }
        public int Bottom { get { return Top + Height; } }
    }

    internal static class Geo
    {
        public static VRect Virtual()
        {
            VRect r = new VRect();
            r.Width = Native.GetSystemMetrics(Native.SM_CXVIRTUALSCREEN);
            r.Height = Native.GetSystemMetrics(Native.SM_CYVIRTUALSCREEN);
            r.Left = Native.GetSystemMetrics(Native.SM_XVIRTUALSCREEN);
            r.Top = Native.GetSystemMetrics(Native.SM_YVIRTUALSCREEN);
            if (r.Width <= 0 || r.Height <= 0)
            {
                r.Left = 0;
                r.Top = 0;
                r.Width = Math.Max(1, Native.GetSystemMetrics(Native.SM_CXSCREEN));
                r.Height = Math.Max(1, Native.GetSystemMetrics(Native.SM_CYSCREEN));
            }
            return r;
        }

        public static int PixelX(int norm, VRect v)
        {
            int n = Math.Max(0, Math.Min(1000, norm));
            return v.Left + (int)Math.Round((double)n / 1000.0 * v.Width, MidpointRounding.AwayFromZero);
        }

        public static int PixelY(int norm, VRect v)
        {
            int n = Math.Max(0, Math.Min(1000, norm));
            return v.Top + (int)Math.Round((double)n / 1000.0 * v.Height, MidpointRounding.AwayFromZero);
        }

        public static int NormX(int px, VRect v)
        {
            if (v.Width <= 0) return 0;
            double n = (double)(px - v.Left) * 1000.0 / v.Width;
            return Clamp(n);
        }

        public static int NormY(int py, VRect v)
        {
            if (v.Height <= 0) return 0;
            double n = (double)(py - v.Top) * 1000.0 / v.Height;
            return Clamp(n);
        }

        public static int Clamp(double n)
        {
            if (double.IsNaN(n) || double.IsInfinity(n)) return 500;
            return (int)Math.Max(0, Math.Min(1000, Math.Round(n, MidpointRounding.AwayFromZero)));
        }
    }

    // ------------------------------------------------------------------ //
    // Input injection via SendInput
    // ------------------------------------------------------------------ //
    internal static class Input
    {
        public static readonly IntPtr Tag = (IntPtr)0x43584456; // 'CXDV' - marks our own events

        static INPUT Mouse(uint flags, int dx, int dy, uint data)
        {
            INPUT i = new INPUT();
            i.type = Native.INPUT_MOUSE;
            i.u.mi.dx = dx;
            i.u.mi.dy = dy;
            i.u.mi.mouseData = data;
            i.u.mi.dwFlags = flags;
            i.u.mi.time = 0;
            i.u.mi.dwExtraInfo = Tag;
            return i;
        }

        static INPUT Key(uint flags, ushort vk, ushort scan)
        {
            INPUT i = new INPUT();
            i.type = Native.INPUT_KEYBOARD;
            i.u.ki.wVk = vk;
            i.u.ki.wScan = scan;
            i.u.ki.dwFlags = flags;
            i.u.ki.time = 0;
            i.u.ki.dwExtraInfo = Tag;
            return i;
        }

        public static uint Send(INPUT[] inputs)
        {
            if (inputs == null || inputs.Length == 0) return 0;
            uint sent = Native.SendInput((uint)inputs.Length, inputs, Marshal.SizeOf(typeof(INPUT)));
            if (sent != (uint)inputs.Length)
                throw new HelperError("input_incomplete", "SendInput accepted " + sent + "/" + inputs.Length
                    + " events. Check the foreground window and UIPI. Do not repeat the action automatically.");
            return sent;
        }

        public static void Absolute(int px, int py, VRect v)
        {
            // Normalized 0..65535 across the virtual desktop.
            uint nx = (uint)Math.Max(0, Math.Min(65535,
                Math.Round((double)(px - v.Left) * 65535.0 / Math.Max(1, v.Width - 1))));
            uint ny = (uint)Math.Max(0, Math.Min(65535,
                Math.Round((double)(py - v.Top) * 65535.0 / Math.Max(1, v.Height - 1))));
            INPUT[] batch = new INPUT[] { Mouse(Native.MOUSEEVENTF_MOVE | Native.MOUSEEVENTF_ABSOLUTE | Native.MOUSEEVENTF_VIRTUALDESK, (int)nx, (int)ny, 0) };
            Send(batch);
        }

        public static void MoveTo(int px, int py, VRect v)
        {
            Absolute(px, py, v);
        }

        static uint ButtonFlags(string button, bool down)
        {
            string b = (button ?? "left").ToLowerInvariant();
            if (b.StartsWith("right")) return down ? Native.MOUSEEVENTF_RIGHTDOWN : Native.MOUSEEVENTF_RIGHTUP;
            if (b.StartsWith("middle")) return down ? Native.MOUSEEVENTF_MIDDLEDOWN : Native.MOUSEEVENTF_MIDDLEUP;
            return down ? Native.MOUSEEVENTF_LEFTDOWN : Native.MOUSEEVENTF_LEFTUP;
        }

        public static void Click(int px, int py, string button, bool dbl, VRect v, Action guard)
        {
            int reps = dbl ? 2 : 1;
            for (int k = 0; k < reps; k++)
            {
                Absolute(px, py, v);
                Thread.Sleep(16);
                guard();
                Send(new INPUT[] { Mouse(ButtonFlags(button, true), 0, 0, 0),
                                   Mouse(ButtonFlags(button, false), 0, 0, 0) });
                if (reps > 1) Thread.Sleep(40);
            }
        }

        public static void Drag(int x1, int y1, int x2, int y2, int steps, VRect v)
        {
            int n = Math.Max(4, Math.Min(120, steps));
            Absolute(x1, y1, v);
            Thread.Sleep(24);
            Send(new INPUT[] { Mouse(Native.MOUSEEVENTF_LEFTDOWN, 0, 0, 0) });
            Thread.Sleep(24);
            for (int k = 1; k <= n; k++)
            {
                double t = (double)k / n;
                int px = (int)Math.Round(x1 + (x2 - x1) * t);
                int py = (int)Math.Round(y1 + (y2 - y1) * t);
                Absolute(px, py, v);
                Thread.Sleep(8);
            }
            Thread.Sleep(24);
            Send(new INPUT[] { Mouse(Native.MOUSEEVENTF_LEFTUP, 0, 0, 0) });
        }

        public static void Scroll(string direction, int amount, int px, int py, VRect v, Action guard)
        {
            Absolute(px, py, v);
            Thread.Sleep(12);
            guard();
            int notches = Math.Max(1, Math.Min(50, amount)) * 120;
            string dir = (direction ?? "down").ToLowerInvariant();
            if (dir == "up") send_wheel(notches);
            else if (dir == "down") send_wheel(-notches);
            else if (dir == "left") send_hwheel(-notches);
            else send_hwheel(notches);
        }

        static void send_wheel(int delta)
        {
            INPUT[] b = new INPUT[] { Mouse(Native.MOUSEEVENTF_WHEEL, 0, 0, (uint)delta) };
            Send(b);
        }

        static void send_hwheel(int delta)
        {
            INPUT[] b = new INPUT[] { Mouse(Native.MOUSEEVENTF_HWHEEL, 0, 0, (uint)delta) };
            Send(b);
        }

        public static int TypeText(string text, IntPtr expectedWindow = default(IntPtr))
        {
            if (text == null) return 0;
            int sent = 0;
            foreach (char c in text)
            {
                if (expectedWindow != IntPtr.Zero && Native.GetForegroundWindow() != expectedWindow)
                    throw new HelperError("foreground-changed", "Foreground changed during text entry. Some characters may have been entered. Check the target before continuing.");
                if (c == '\r') continue;
                if (c == '\n')
                {
                    TapVk(0x0D, false);
                    sent++;
                    continue;
                }
                if (c == '\t')
                {
                    TapVk(0x09, false);
                    sent++;
                    continue;
                }
                INPUT[] pair = new INPUT[]
                {
                    Key(Native.KEYEVENTF_UNICODE, 0, (ushort)c),
                    Key(Native.KEYEVENTF_UNICODE | Native.KEYEVENTF_KEYUP, 0, (ushort)c)
                };
                Send(pair);
                sent++;
                if (sent % 64 == 0) Thread.Sleep(6);
            }
            return sent;
        }

        // Use Unicode packets even for line breaks. A virtual Enter could submit
        // a dialog before readback. Keep both halves of a surrogate pair together.
        public static int TypeTextVerified(string text, Action guard)
        {
            for (int i = 0; i < text.Length; )
            {
                guard();
                int count = char.IsHighSurrogate(text[i]) ? 2 : 1;
                INPUT[] events = new INPUT[count * 2];
                for (int j = 0; j < count; j++)
                {
                    ushort unit = (ushort)(text[i + j] == '\n' ? '\r' : text[i + j]);
                    events[2 * j] = Key(Native.KEYEVENTF_UNICODE, 0, unit);
                    events[2 * j + 1] = Key(Native.KEYEVENTF_UNICODE | Native.KEYEVENTF_KEYUP, 0, unit);
                }
                Send(events);
                i += count;
            }
            return text.Length;
        }

        static void TapVk(int vk, bool extended)
        {
            uint down = Native.KEYEVENTF_EXTENDEDKEY * (extended ? 1u : 0u);
            INPUT[] pair = new INPUT[]
            {
                Key(down, (ushort)vk, 0),
                Key(down | Native.KEYEVENTF_KEYUP, (ushort)vk, 0)
            };
            Send(pair);
        }

        static readonly Dictionary<string, ushort> KeyMap;

        static Input()
        {
            KeyMap = new Dictionary<string, ushort>();
            KeyMap["ctrl"] = 0x11; KeyMap["control"] = 0x11; KeyMap["ctl"] = 0x11;
            KeyMap["shift"] = 0x10; KeyMap["alt"] = 0x12; KeyMap["menu"] = 0x12;
            KeyMap["win"] = 0x5B; KeyMap["windows"] = 0x5B; KeyMap["meta"] = 0x5B;
            KeyMap["cmd"] = 0x5B; KeyMap["super"] = 0x5B;
            KeyMap["enter"] = 0x0D; KeyMap["return"] = 0x0D; KeyMap["cr"] = 0x0D;
            KeyMap["esc"] = 0x1B; KeyMap["escape"] = 0x1B;
            KeyMap["tab"] = 0x09; KeyMap["space"] = 0x20;
            KeyMap["backspace"] = 0x08; KeyMap["back"] = 0x08; KeyMap["bs"] = 0x08;
            KeyMap["delete"] = 0x2E; KeyMap["del"] = 0x2E;
            KeyMap["insert"] = 0x2D; KeyMap["ins"] = 0x2D;
            KeyMap["home"] = 0x24; KeyMap["end"] = 0x23;
            KeyMap["pageup"] = 0x21; KeyMap["pgup"] = 0x21;
            KeyMap["pagedown"] = 0x22; KeyMap["pgdn"] = 0x22;
            KeyMap["up"] = 0x26; KeyMap["down"] = 0x28; KeyMap["left"] = 0x25; KeyMap["right"] = 0x27;
            KeyMap["arrowup"] = 0x26; KeyMap["arrowdown"] = 0x28; KeyMap["arrowleft"] = 0x25; KeyMap["arrowright"] = 0x27;
            KeyMap["capslock"] = 0x14; KeyMap["numlock"] = 0x90; KeyMap["scrolllock"] = 0x91;
            KeyMap["printscreen"] = 0x2C; KeyMap["prtsc"] = 0x2C; KeyMap["snapshot"] = 0x2C;
            KeyMap["pause"] = 0x13; KeyMap["apps"] = 0x5D;
            KeyMap["minus"] = 0xBD; KeyMap["plus"] = 0xBB; KeyMap["equal"] = 0xBB;
            KeyMap["comma"] = 0xBC; KeyMap["period"] = 0xBE; KeyMap["slash"] = 0xBF;
            KeyMap["backslash"] = 0xDC; KeyMap["semicolon"] = 0xBA; KeyMap["quote"] = 0xDE;
            KeyMap["grave"] = 0xC0; KeyMap["tilde"] = 0xC0;
            KeyMap["[[]"] = 0xDB; KeyMap["[]]"] = 0xDD;
            for (int f = 1; f <= 24; f++) KeyMap["f" + f.ToString(CultureInfo.InvariantCulture)] = (ushort)(0x6F + f);
        }

        public static List<string> ParseChord(string keys, out ushort vk)
        {
            vk = 0;
            List<string> unknown = new List<string>();
            if (keys == null) return unknown;
            string s = keys.Trim();
            if (s.Length == 0) return unknown;
            string[] parts = s.Split('+');
            List<ushort> mods = new List<ushort>();
            string lastRaw = null;
            foreach (string raw in parts)
            {
                string part = raw.Trim();
                if (part.Length == 0) continue;
                string low = part.ToLowerInvariant();
                if (KeyMap.ContainsKey(low) && IsModifier(low)) { mods.Add(KeyMap[low]); continue; }
                lastRaw = part;
            }
            if (lastRaw == null)
            {
                if (mods.Count > 0) { vk = mods[mods.Count - 1]; mods.RemoveAt(mods.Count - 1); }
                else unknown.Add(s);
                PressCombo(mods, vk);
                return unknown;
            }
            string lastLow = lastRaw.ToLowerInvariant();
            ushort found;
            if (KeyMap.TryGetValue(lastLow, out found)) vk = found;
            else if (lastRaw.Length == 1)
            {
                char c = lastRaw[0];
                if (char.IsLetterOrDigit(c)) vk = (ushort)char.ToUpperInvariant(c);
                else
                {
                    short vkScan = VkKeyScan(c);
                    if (vkScan == -1) { unknown.Add(lastRaw); return unknown; }
                    vk = (ushort)(vkScan & 0xFF);
                    byte shiftState = (byte)((vkScan >> 8) & 0xFF);
                    if ((shiftState & 1) != 0 && !mods.Contains((ushort)0x10)) mods.Add(0x10);
                }
            }
            else { unknown.Add(lastRaw); return unknown; }
            PressCombo(mods, vk);
            return unknown;
        }

        static bool IsModifier(string low)
        {
            return low == "ctrl" || low == "control" || low == "ctl" || low == "shift" || low == "alt"
                || low == "menu" || low == "win" || low == "windows" || low == "meta" || low == "cmd" || low == "super";
        }

        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        static extern short VkKeyScan(char ch);

        static void PressCombo(List<ushort> mods, ushort vk)
        {
            List<INPUT> seq = new List<INPUT>();
            foreach (ushort m in mods) seq.Add(Key(m == 0x5B ? Native.KEYEVENTF_EXTENDEDKEY : 0u, m, 0));
            if (vk != 0) seq.Add(Key(vk == 0x5B || vk == 0x5D ? Native.KEYEVENTF_EXTENDEDKEY : 0u, vk, 0));
            if (vk != 0) seq.Add(Key((vk == 0x5B || vk == 0x5D ? Native.KEYEVENTF_EXTENDEDKEY : 0u) | Native.KEYEVENTF_KEYUP, vk, 0));
            for (int k = mods.Count - 1; k >= 0; k--) seq.Add(Key(Native.KEYEVENTF_KEYUP, mods[k], 0));
            if (seq.Count > 0) Send(seq.ToArray());
        }
    }

    // ------------------------------------------------------------------ //
    // DPI awareness
    // ------------------------------------------------------------------ //
    internal static class Dpi
    {
        public static bool Set;
        public static int Error;
        public static string Mode = "unknown";
        public static int SystemDpi = 96;

        public static void Acquire()
        {
            // -4 = DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2
            Set = Native.SetProcessDpiAwarenessContext((IntPtr)(-4));
            Error = Marshal.GetLastWin32Error();
            if (Set) Mode = "per_monitor_aware_v2";
            else
            {
                // A host manifest may already have pinned the awareness for this
                // process (PowerShell.exe does). Report the inherited state and
                // pin our own UI thread as well where possible.
                try
                {
                    if (Native.SetProcessDpiAwareness(2) == 0) Mode = "per_monitor_aware";
                }
                catch { }
                if (Mode == "unknown") Mode = "inherited_from_host";
            }
            try { Native.SetThreadDpiAwarenessContext((IntPtr)(-4)); }
            catch { }
            try { SystemDpi = (int)Native.GetDpiForSystem(); }
            catch { SystemDpi = 96; }
            if (SystemDpi <= 0) SystemDpi = 96;
        }
    }

    // ------------------------------------------------------------------ //
    // Screen capture + JPEG
    // ------------------------------------------------------------------ //
    internal static class Capture
    {
        static ImageCodecInfo JpegCodec()
        {
            ImageCodecInfo[] all = ImageCodecInfo.GetImageEncoders();
            foreach (ImageCodecInfo c in all)
            {
                if (c.FormatID == ImageFormat.Jpeg.Guid) return c;
            }
            return all[0];
        }

        public static Bitmap Grab(VRect v)
        {
            Bitmap bmp = new Bitmap(Math.Max(1, v.Width), Math.Max(1, v.Height), PixelFormat.Format32bppArgb);
            using (Graphics g = Graphics.FromImage(bmp))
            {
                g.CopyFromScreen(v.Left, v.Top, 0, 0, new Size(bmp.Width, bmp.Height), CopyPixelOperation.SourceCopy);
            }
            return bmp;
        }

        public static bool LooksBlank(Bitmap bmp)
        {
            // Sample a 10x10 grid; true when every sample is the same solid colour
            // (session-0 capture or a locked desktop both look like this).
            int first = 0;
            bool firstSet = false;
            for (int gy = 0; gy < 10; gy++)
            {
                for (int gx = 0; gx < 10; gx++)
                {
                    int px = Math.Min(bmp.Width - 1, bmp.Width * gx / 10 + bmp.Width / 20);
                    int py = Math.Min(bmp.Height - 1, bmp.Height * gy / 10 + bmp.Height / 20);
                    Color c = bmp.GetPixel(px, py);
                    int v = c.ToArgb();
                    if (!firstSet) { first = v; firstSet = true; }
                    else if (v != first) return false;
                }
            }
            return true;
        }

        public static Bitmap Scale(Bitmap src, int maxWidth, out int outW, out int outH)
        {
            outW = src.Width;
            outH = src.Height;
            if (maxWidth <= 0 || src.Width <= maxWidth) return null;
            outW = maxWidth;
            outH = (int)Math.Round((double)src.Height * maxWidth / src.Width);
            Bitmap dst = new Bitmap(outW, outH, PixelFormat.Format24bppRgb);
            using (Graphics g = Graphics.FromImage(dst))
            {
                g.InterpolationMode = InterpolationMode.HighQualityBicubic;
                g.PixelOffsetMode = PixelOffsetMode.HighQuality;
                g.SmoothingMode = SmoothingMode.HighQuality;
                g.DrawImage(src, new Rectangle(0, 0, outW, outH));
            }
            return dst;
        }

        public static string ToJpegBase64(Bitmap bmp, int quality)
        {
            ImageCodecInfo codec = JpegCodec();
            EncoderParameters ps = new EncoderParameters(1);
            ps.Param[0] = new EncoderParameter(System.Drawing.Imaging.Encoder.Quality, (long)Math.Max(20, Math.Min(100, quality)));
            using (MemoryStream ms = new MemoryStream())
            {
                bmp.Save(ms, codec, ps);
                return Convert.ToBase64String(ms.ToArray());
            }
        }
    }

    // ------------------------------------------------------------------ //
    // UIA control tree (bounded depth + node count, password fields skipped)
    // ------------------------------------------------------------------ //
    internal static class UiTree
    {
        public const int MaxNodes = 120;
        public const int MaxDepth = 12;

        static bool IsInteractive(string role)
        {
            switch (role)
            {
                case "Button":
                case "Hyperlink":
                case "MenuItem":
                case "ListItem":
                case "TabItem":
                case "CheckBox":
                case "RadioButton":
                case "TreeItem":
                case "SplitButton":
                case "ComboBox":
                case "Edit":
                case "Slider":
                case "Spinner":
                case "DataItem":
                    return true;
            }
            return false;
        }

        public static List<Dictionary<string, object>> Walk(AutomationElement root, VRect v, out string walker)
        {
            walker = "control";
            List<Dictionary<string, object>> list = new List<Dictionary<string, object>>();
            if (root == null) return list;
            WalkWith(TreeWalker.ControlViewWalker, root, v, list);
            if (list.Count < 3)
            {
                list.Clear();
                walker = "raw";
                WalkWith(TreeWalker.RawViewWalker, root, v, list);
            }
            return list;
        }

        static void WalkWith(TreeWalker walker, AutomationElement root, VRect v, List<Dictionary<string, object>> list)
        {
            // Breadth-first so that the top of the tree (what a model needs) wins
            // the node budget.
            Queue<object[]> queue = new Queue<object[]>();
            queue.Enqueue(new object[] { root, 0 });
            int guard = 0;
            while (queue.Count > 0 && list.Count < MaxNodes && guard++ < 4000)
            {
                object[] item = queue.Dequeue();
                AutomationElement el = (AutomationElement)item[0];
                int depth = (int)item[1];
                if (el == null) continue;
                AutomationElement.AutomationElementInformation cur;
                try { cur = el.Current; }
                catch { continue; }
                bool isPassword = false;
                try { isPassword = cur.IsPassword; }
                catch { }
                if (isPassword) continue; // never read secret fields, never descend
                string role = "Unknown";
                try
                {
                    string pn = cur.ControlType.ProgrammaticName;
                    if (pn != null)
                    {
                        int dot = pn.IndexOf('.');
                        role = dot >= 0 ? pn.Substring(dot + 1) : pn;
                    }
                }
                catch { }
                string label = "";
                try { label = cur.Name ?? ""; }
                catch { }
                string value = null;
                try
                {
                    object vp = null;
                    if (el.TryGetCurrentPattern(ValuePattern.Pattern, out vp))
                    {
                        ValuePattern pattern = (ValuePattern)vp;
                        string s = pattern.Current.Value;
                        if (!string.IsNullOrEmpty(s)) value = s;
                    }
                }
                catch { }
                bool focused = false;
                try { focused = cur.HasKeyboardFocus; }
                catch { }
                System.Windows.Rect rect = System.Windows.Rect.Empty;
                try { rect = cur.BoundingRectangle; }
                catch { }
                bool offscreen = false;
                try { offscreen = cur.IsOffscreen; }
                catch { }

                bool boxed = !rect.IsEmpty && rect.Width > 0 && rect.Height > 0;
                bool interactive = IsInteractive(role);
                bool keep = boxed && !string.IsNullOrEmpty(label);
                if (!keep && boxed && interactive) keep = true;
                if (keep && !offscreen && list.Count < MaxNodes)
                {
                    int left = (int)Math.Round(rect.Left);
                    int top = (int)Math.Round(rect.Top);
                    int right = (int)Math.Round(rect.Right);
                    int bottom = (int)Math.Round(rect.Bottom);
                    int nx1 = Geo.NormX(left, v);
                    int ny1 = Geo.NormY(top, v);
                    int nx2 = Geo.NormX(right, v);
                    int ny2 = Geo.NormY(bottom, v);
                    Dictionary<string, object> e = new Dictionary<string, object>();
                    e["id"] = list.Count;
                    e["role"] = role;
                    e["label"] = label;
                    if (value != null) e["value"] = value;
                    e["x"] = Geo.Clamp((nx1 + nx2) / 2.0);
                    e["y"] = Geo.Clamp((ny1 + ny2) / 2.0);
                    e["bounds"] = new int[] { nx1, ny1, nx2, ny2 };
                    e["clickable"] = interactive;
                    e["focused"] = focused;
                    if (offscreen) e["offscreen"] = true;
                    list.Add(e);
                }
                if (depth >= MaxDepth) continue;
                AutomationElement child = null;
                try { child = walker.GetFirstChild(el); }
                catch { child = null; }
                int safety = 0;
                while (child != null && safety++ < 400)
                {
                    queue.Enqueue(new object[] { child, depth + 1 });
                    try { child = walker.GetNextSibling(child); }
                    catch { child = null; }
                }
            }
        }

        public static string Summary(List<Dictionary<string, object>> elements)
        {
            if (elements == null || elements.Count == 0)
                return "(no accessibility elements detected - use screenshot coordinates)";
            StringBuilder sb = new StringBuilder();
            int max = Math.Min(80, elements.Count);
            for (int k = 0; k < max; k++)
            {
                Dictionary<string, object> e = elements[k];
                object label = e["label"];
                string ls = label == null ? "" : Convert.ToString(label, CultureInfo.InvariantCulture);
                if (ls.Length > 60) ls = ls.Substring(0, 60);
                string extra = "";
                object val = e.ContainsKey("value") ? e["value"] : null;
                string vs = val == null ? null : Convert.ToString(val, CultureInfo.InvariantCulture);
                if (!string.IsNullOrEmpty(vs) && vs != ls)
                {
                    if (vs.Length > 40) vs = vs.Substring(0, 40);
                    extra = " val=\"" + vs + "\"";
                }
                if (k > 0) sb.Append("\n");
                sb.Append("[");
                sb.Append(Convert.ToString(e["id"], CultureInfo.InvariantCulture));
                sb.Append("] ");
                sb.Append(Convert.ToString(e["role"], CultureInfo.InvariantCulture));
                sb.Append(" \"");
                sb.Append(ls);
                sb.Append("\"");
                sb.Append(extra);
                sb.Append(" @(");
                sb.Append(Convert.ToString(e["x"], CultureInfo.InvariantCulture));
                sb.Append(",");
                sb.Append(Convert.ToString(e["y"], CultureInfo.InvariantCulture));
                sb.Append(")");
            }
            return sb.ToString();
        }
    }

    // ------------------------------------------------------------------ //
    // Focus identity + typing verification (UIA only; values stay in memory)
    // ------------------------------------------------------------------ //
    internal static class UiaFocus
    {
        public const string FocusChangedMessage = "Keyboard focus changed during text entry. Some characters may have been entered; do not replay automatically. Read the target again.";
        public const string ForegroundChangedMessage = "Foreground changed during text entry. Some characters may have been entered; do not replay automatically. Read the target window again.";

        public static string RuntimeId(AutomationElement el)
        {
            if (el == null) return null;
            try
            {
                int[] parts = el.GetRuntimeId();
                if (parts == null || parts.Length == 0) return null;
                StringBuilder sb = new StringBuilder();
                for (int i = 0; i < parts.Length; i++)
                {
                    if (i > 0) sb.Append('.');
                    sb.Append(parts[i].ToString(CultureInfo.InvariantCulture));
                }
                return sb.ToString();
            }
            catch { return null; }
        }

        public static bool TryCurrent(out AutomationElement el, out string id)
        {
            el = null;
            id = null;
            try
            {
                el = AutomationElement.FocusedElement;
                if (el == null) return false;
                if (el.Current.IsPassword) return false;
                string rid = RuntimeId(el);
                if (rid == null) return false;
                id = rid;
                return true;
            }
            catch { el = null; id = null; return false; }
        }

        // Read-only ancestry check. Never walks the whole tree.
        public static bool InWindow(AutomationElement el, IntPtr hwnd, uint pid, AutomationElement root)
        {
            if (el == null) return false;
            try
            {
                if (el.Current.ProcessId != (int)pid) return false;
                string rootId = RuntimeId(root);
                if (rootId != null && RuntimeId(el) == rootId) return true;
                AutomationElement cur = el;
                for (int depth = 0; depth < 64 && cur != null; depth++)
                {
                    if (rootId != null && RuntimeId(cur) == rootId) return true;
                    long native = 0;
                    try { native = cur.Current.NativeWindowHandle; }
                    catch { return false; }
                    if (native != 0 && new IntPtr(native) == hwnd) return true;
                    AutomationElement parent = null;
                    try { parent = TreeWalker.ControlViewWalker.GetParent(cur); }
                    catch { parent = null; }
                    if (parent == null)
                    {
                        try { parent = TreeWalker.RawViewWalker.GetParent(cur); }
                        catch { parent = null; }
                    }
                    cur = parent;
                }
            }
            catch { }
            return false;
        }

        public static string WindowFocus(IntPtr hwnd, uint pid, AutomationElement root)
        {
            AutomationElement el;
            string id;
            if (!TryCurrent(out el, out id)) return null;
            if (!InWindow(el, hwnd, pid, root)) return null;
            if (Native.GetForegroundWindow() != hwnd) return null;
            return id;
        }

        public static AutomationElement Require(string expectedFocusId, IntPtr hwnd, uint pid, AutomationElement root)
        {
            if (string.IsNullOrEmpty(expectedFocusId))
                throw new HelperError("focus-required", "expectedFocusId is required; nothing was sent. Read the screen again and pass the focusId of the intended text field.");
            if (Native.GetForegroundWindow() != hwnd)
                throw new HelperError("foreground-changed", "The foreground window changed before text entry; nothing was sent. Read the target window again.");
            AutomationElement el;
            string id;
            if (!TryCurrent(out el, out id))
            {
                bool password = false;
                try
                {
                    AutomationElement focused = AutomationElement.FocusedElement;
                    password = focused != null && focused.Current.IsPassword;
                }
                catch { }
                if (password)
                    throw new HelperError("password-field", "The focused element is a password field; nothing was sent.");
                throw new HelperError("focus-changed", "No focused UI Automation element was available; nothing was sent. Read the target and click the text field again.");
            }
            if (id != expectedFocusId)
                throw new HelperError("focus-changed", "The focused UI Automation element does not match expectedFocusId; nothing was sent. Read the target window again.");
            if (!InWindow(el, hwnd, pid, root))
                throw new HelperError("focus-changed", "The focused UI Automation element is not inside the verified foreground window; nothing was sent. Read the target window again.");
            return el;
        }

        // Lightweight guard for the injection path: no tree walk, only the
        // foreground handle and the focused element's runtime ID.
        public static AutomationElement Live(IntPtr hwnd, string expectedFocusId)
        {
            if (Native.GetForegroundWindow() != hwnd)
                throw new HelperError("foreground-changed", ForegroundChangedMessage);
            AutomationElement el;
            string id;
            if (!TryCurrent(out el, out id) || id != expectedFocusId)
                throw new HelperError("focus-changed", FocusChangedMessage);
            return el;
        }
    }

    internal static class Typing
    {
        public static void Validate(string text)
        {
            if (string.IsNullOrEmpty(text))
                throw new HelperError("bad_request", "type: text must not be empty; nothing was sent.");
            for (int i = 0; i < text.Length; i++)
            {
                char c = text[i];
                if (char.IsHighSurrogate(c))
                {
                    if (i + 1 >= text.Length || !char.IsLowSurrogate(text[i + 1]))
                        throw new HelperError("unsafe-text", "type: text contains an unpaired UTF-16 surrogate; nothing was sent.");
                    i++;
                    continue;
                }
                if (char.IsLowSurrogate(c))
                    throw new HelperError("unsafe-text", "type: text contains an unpaired UTF-16 surrogate; nothing was sent.");
                if (c == '\r' && (i + 1 >= text.Length || text[i + 1] != '\n'))
                    throw new HelperError("unsafe-text", "A standalone carriage return cannot be entered safely; nothing was sent.");
                if (c == '\r' || c == '\n') continue;
                if (char.IsControl(c))
                    throw new HelperError("unsafe-text", "type: text contains a control character that can move focus or edit the field; nothing was sent. Remove tabs, escapes and other control characters and retry.");
            }
        }

        public static string Canonical(string text)
        {
            string canonical;
            CanonicalMap(text, out canonical);
            return canonical;
        }

        // Map canonical UTF-16 offsets back to the exact original string while
        // treating CRLF, CR and LF as one line break for comparison only.
        static int[] CanonicalMap(string text, out string canonical)
        {
            string s = text ?? "";
            List<int> map = new List<int>();
            StringBuilder b = new StringBuilder(s.Length);
            int i = 0;
            while (i < s.Length)
            {
                char c = s[i];
                map.Add(i);
                if (c == '\r')
                {
                    if (i + 1 < s.Length && s[i + 1] == '\n') i += 2;
                    else i++;
                    b.Append('\n');
                }
                else if (c == '\n')
                {
                    i++;
                    b.Append('\n');
                }
                else
                {
                    b.Append(c);
                    i++;
                }
            }
            map.Add(s.Length);
            canonical = b.ToString();
            return map.ToArray();
        }

        // Existing wire semantics: CR is skipped and not counted; LF is a line
        // break. Other control characters are refused before injection.
        public static string ForInput(string text)
        {
            if (text == null) return "";
            if (text.IndexOf('\r') < 0) return text;
            StringBuilder b = new StringBuilder(text.Length);
            for (int i = 0; i < text.Length; i++)
            {
                if (text[i] != '\r') b.Append(text[i]);
            }
            return b.ToString();
        }

        public static ValuePattern Writable(AutomationElement el)
        {
            try
            {
                if (el.Current.IsPassword)
                    throw new HelperError("password-field", "The focused element is a password field; nothing was sent.");
                if (!el.Current.IsEnabled)
                    throw new HelperError("not-editable", "The focused element is disabled; nothing was sent. Choose an enabled text field.");
                object pattern;
                if (!el.TryGetCurrentPattern(ValuePattern.Pattern, out pattern))
                    throw new HelperError("not-editable", "The focused element exposes no readable UIA ValuePattern; nothing was sent. Choose an editable text field.");
                ValuePattern vp = pattern as ValuePattern;
                if (vp == null)
                    throw new HelperError("not-editable", "The focused element exposes no readable UIA ValuePattern; nothing was sent. Choose an editable text field.");
                if (vp.Current.IsReadOnly)
                    throw new HelperError("read-only", "The focused element is read-only; nothing was sent. Choose an editable text field.");
                return vp;
            }
            catch (HelperError) { throw; }
            catch
            {
                throw new HelperError("value-unavailable", "The focused field could not be verified as editable through UIA; nothing was sent. Read the target and click the field again.");
            }
        }

        public static string Read(ValuePattern vp)
        {
            try { return vp.Current.Value ?? ""; }
            catch
            {
                throw new HelperError("value-unavailable", "The focused field's value is not readable through UIA; nothing was sent. Read the target and click the field again.");
            }
        }

        public static bool TryRead(AutomationElement el, out string value)
        {
            value = null;
            try
            {
                if (el.Current.IsPassword) return false;
                object pattern;
                if (!el.TryGetCurrentPattern(ValuePattern.Pattern, out pattern)) return false;
                ValuePattern vp = pattern as ValuePattern;
                if (vp == null) return false;
                value = vp.Current.Value ?? "";
                return true;
            }
            catch { value = null; return false; }
        }

        public static void Selection(AutomationElement el, string original, out int start, out int end)
        {
            start = 0;
            end = 0;
            // An empty field has exactly one possible caret and selection.
            if (original.Length == 0) return;
            try
            {
                object pattern;
                if (!el.TryGetCurrentPattern(TextPattern.Pattern, out pattern))
                    throw new HelperError("selection-unavailable", "The focused field's selection/caret is not readable through UIA TextPattern; nothing was sent. Click the field and read the target again.");
                TextPattern tp = pattern as TextPattern;
                if (tp == null)
                    throw new HelperError("selection-unavailable", "The focused field's selection/caret is not readable through UIA TextPattern; nothing was sent. Click the field and read the target again.");
                TextPatternRange[] ranges = tp.GetSelection();
                if (ranges == null || ranges.Length != 1)
                    throw new HelperError("selection-unavailable", "The focused field has no single readable text selection; nothing was sent. Click the field and read the target again.");
                TextPatternRange doc = tp.DocumentRange;
                TextPatternRange sel = ranges[0];
                string docText = doc.GetText(-1) ?? "";
                string selected = sel.GetText(-1) ?? "";
                TextPatternRange prefix = sel.Clone();
                prefix.MoveEndpointByRange(TextPatternRangeEndpoint.End, sel, TextPatternRangeEndpoint.Start);
                prefix.MoveEndpointByRange(TextPatternRangeEndpoint.Start, doc, TextPatternRangeEndpoint.Start);
                string prefixText = prefix.GetText(-1) ?? "";
                int startAt = Canonical(prefixText).Length;
                int selectedLength = Canonical(selected).Length;
                string originalCanonical;
                int[] map = CanonicalMap(original, out originalCanonical);
                string selectedCanonical = Canonical(selected);
                if (Canonical(docText) != originalCanonical || startAt + selectedLength > originalCanonical.Length ||
                    originalCanonical.Substring(startAt, selectedLength) != selectedCanonical)
                    throw new HelperError("selection-unavailable", "The focused field's selection/caret does not match its current value; nothing was sent. Click the field and read the target again.");
                start = map[startAt];
                end = map[startAt + selectedLength];
            }
            catch (HelperError) { throw; }
            catch
            {
                throw new HelperError("selection-unavailable", "The focused field's selection/caret could not be verified through UIA; nothing was sent. Click the field and read the target again.");
            }
        }
    }

    // ------------------------------------------------------------------ //
    // Overlay: own STA thread running WinForms, layered click-through windows
    // ------------------------------------------------------------------ //
    internal sealed class StatusForm : Form
    {
        public string Head = "CrossDive";
        public string Detail = "";
        const int PadX = 22;
        const int PadY = 9;

        public StatusForm()
        {
            FormBorderStyle = FormBorderStyle.None;
            ShowInTaskbar = false;
            StartPosition = FormStartPosition.Manual;
            TopMost = true;
            BackColor = Color.FromArgb(20, 22, 30);
            Opacity = 0.92;
            DoubleBuffered = true;
            SetStyle(ControlStyles.OptimizedDoubleBuffer | ControlStyles.AllPaintingInWmPaint | ControlStyles.UserPaint, true);
            try { Font = new Font("Segoe UI", 9.75f, FontStyle.Regular, GraphicsUnit.Point); }
            catch { }
            Visible = false;
        }

        protected override bool ShowWithoutActivation { get { return true; } }

        protected override CreateParams CreateParams
        {
            get
            {
                CreateParams cp = base.CreateParams;
                cp.ExStyle |= Native.WS_EX_LAYERED | Native.WS_EX_TRANSPARENT | Native.WS_EX_TOPMOST
                            | Native.WS_EX_NOACTIVATE | Native.WS_EX_TOOLWINDOW;
                return cp;
            }
        }

        public void SetText(string text, string subtext)
        {
            Head = string.IsNullOrEmpty(text) ? "CrossDive" : text;
            Detail = subtext ?? "";
            ResizeToContent();
            Invalidate();
        }

        public void BringToTopNoActivate()
        {
            try
            {
                IntPtr h = Handle;
                Native.ShowWindow(h, Native.SW_SHOWNOACTIVATE);
                Native.SetWindowPos(h, Native.HWND_TOPMOST, Left, Top, Width, Height,
                    Native.SWP_NOACTIVATE | Native.SWP_SHOWWINDOW);
            }
            catch { }
        }

        void ApplyRegion()
        {
            try
            {
                using (GraphicsPath path = Round(new Rectangle(0, 0, Width, Height), 10))
                {
                    Region old = Region;
                    Region = new Region(path);
                    if (old != null) old.Dispose();
                }
            }
            catch { }
        }

        public void ResizeToContent()
        {
            using (Bitmap probe = new Bitmap(1, 1))
            using (Graphics g = Graphics.FromImage(probe))
            {
                SizeF a = g.MeasureString(Head, Font);
                SizeF b = string.IsNullOrEmpty(Detail) ? SizeF.Empty : g.MeasureString(Detail, SmallFont);
                int w = (int)Math.Ceiling(Math.Max(a.Width, b.Width)) + PadX * 2;
                int h = (int)Math.Ceiling(a.Height) + PadY * 2 + (string.IsNullOrEmpty(Detail) ? 0 : (int)Math.Ceiling(b.Height) + 2);
                Width = Math.Max(180, w);
                Height = Math.Max(34, h);
            }
            Rectangle wa;
            try { wa = Screen.PrimaryScreen.WorkingArea; }
            catch { wa = new Rectangle(0, 0, 1280, 800); }
            Left = wa.X + (wa.Width - Width) / 2;
            Top = wa.Y + 14;
            ApplyRegion();
        }

        Font _small;
        Font SmallFont
        {
            get
            {
                if (_small == null)
                {
                    try { _small = new Font("Segoe UI", 8.25f, FontStyle.Regular, GraphicsUnit.Point); }
                    catch { _small = Font; }
                }
                return _small;
            }
        }

        protected override void OnPaint(PaintEventArgs e)
        {
            Graphics g = e.Graphics;
            g.SmoothingMode = SmoothingMode.AntiAlias;
            Rectangle r = new Rectangle(0, 0, Width, Height);
            using (GraphicsPath path = Round(r, 10))
            using (SolidBrush bg = new SolidBrush(BackColor))
            {
                g.FillPath(bg, path);
                using (Pen border = new Pen(Color.FromArgb(90, 120, 140, 170), 1f))
                    g.DrawPath(border, path);
            }
            using (SolidBrush dot = new SolidBrush(Color.FromArgb(0, 229, 176)))
                g.FillEllipse(dot, PadX - 10, Height / 2 - 3, 6, 6);
            using (SolidBrush fg = new SolidBrush(Color.FromArgb(236, 241, 248)))
                g.DrawString(Head, Font, fg, PadX, PadY - 1);
            if (!string.IsNullOrEmpty(Detail))
            {
                using (SolidBrush fg2 = new SolidBrush(Color.FromArgb(150, 200, 214, 232)))
                    g.DrawString(Detail, SmallFont, fg2, PadX, PadY + Font.Height + 1);
            }
        }

        public static GraphicsPath Round(Rectangle r, int radius)
        {
            GraphicsPath p = new GraphicsPath();
            int d = radius * 2;
            p.AddArc(r.X, r.Y, d, d, 180, 90);
            p.AddArc(r.Right - d, r.Y, d, d, 270, 90);
            p.AddArc(r.Right - d, r.Bottom - d, d, d, 0, 90);
            p.AddArc(r.X, r.Bottom - d, d, d, 90, 90);
            p.CloseFigure();
            return p;
        }
    }

    internal sealed class FlashForm : Form
    {
        public string Caption = "";
        public Color Accent = Color.FromArgb(0, 229, 255);
        public int LingerMs = 0;
        public int DurationMs = 400;
        readonly Stopwatch Clock = Stopwatch.StartNew();
        System.Windows.Forms.Timer Ticker;
        public bool Finished;

        const int BoxW = 360;
        const int BoxH = 220;

        public FlashForm(int cx, int cy)
        {
            FormBorderStyle = FormBorderStyle.None;
            ShowInTaskbar = false;
            StartPosition = FormStartPosition.Manual;
            TopMost = true;
            BackColor = Color.Fuchsia;
            TransparencyKey = Color.Fuchsia;
            DoubleBuffered = true;
            SetStyle(ControlStyles.OptimizedDoubleBuffer | ControlStyles.AllPaintingInWmPaint | ControlStyles.UserPaint, true);
            try { Font = new Font("Segoe UI", 9.75f, FontStyle.Regular, GraphicsUnit.Point); }
            catch { }
            Width = BoxW;
            Height = BoxH;
            Left = cx - BoxW / 2;
            Top = cy - BoxH / 2;
            Visible = false;
            Ticker = new System.Windows.Forms.Timer();
            Ticker.Interval = 16;
            Ticker.Tick += new EventHandler(OnTick);
        }

        protected override bool ShowWithoutActivation { get { return true; } }

        protected override CreateParams CreateParams
        {
            get
            {
                CreateParams cp = base.CreateParams;
                cp.ExStyle |= Native.WS_EX_LAYERED | Native.WS_EX_TRANSPARENT | Native.WS_EX_TOPMOST
                            | Native.WS_EX_NOACTIVATE | Native.WS_EX_TOOLWINDOW;
                return cp;
            }
        }

        public void Begin()
        {
            Clock.Restart();
            Ticker.Start();
        }

        void OnTick(object sender, EventArgs e)
        {
            long ms = Clock.ElapsedMilliseconds;
            if (ms > DurationMs + LingerMs)
            {
                Ticker.Stop();
                Finished = true;
                Close();
                return;
            }
            Invalidate();
        }

        protected override void OnPaint(PaintEventArgs e)
        {
            Graphics g = e.Graphics;
            g.SmoothingMode = SmoothingMode.AntiAlias;
            float cx = Width / 2f;
            float cy = Height / 2f;
            double total = Math.Max(1, DurationMs);
            double p = Math.Min(1.0, Clock.ElapsedMilliseconds / total);
            double eased = 1.0 - Math.Pow(1.0 - p, 2.2);
            float radius = (float)(10 + eased * 56);
            float pen = (float)Math.Max(1.4, 5.0 * (1.0 - eased));
            using (Pen ring = new Pen(Accent, pen))
                g.DrawEllipse(ring, cx - radius, cy - radius, radius * 2, radius * 2);
            using (Pen ring2 = new Pen(Color.FromArgb(0, 170, 210), Math.Max(1.2f, pen * 0.6f)))
            {
                float r2 = radius * 0.55f;
                g.DrawEllipse(ring2, cx - r2, cy - r2, r2 * 2, r2 * 2);
            }
            using (SolidBrush core = new SolidBrush(Accent))
                g.FillEllipse(core, cx - 4, cy - 4, 8, 8);
            if (!string.IsNullOrEmpty(Caption))
            {
                SizeF ts = g.MeasureString(Caption, Font);
                float tx = cx + radius + 10;
                float ty = cy - ts.Height / 2;
                RectangleF chip = new RectangleF(tx - 8, ty - 3, Math.Min(ts.Width + 16, Width - tx), ts.Height + 6);
                using (GraphicsPath path = StatusForm.Round(Rectangle.Round(chip), 6))
                using (SolidBrush bg = new SolidBrush(Color.FromArgb(18, 20, 26)))
                    g.FillPath(bg, path);
                using (SolidBrush fg = new SolidBrush(Color.FromArgb(255, 240, 246)))
                    g.DrawString(Caption, Font, fg, tx, ty);
            }
        }

        protected override void Dispose(bool disposing)
        {
            if (disposing && Ticker != null) { Ticker.Dispose(); Ticker = null; }
            base.Dispose(disposing);
        }
    }

    // ------------------------------------------------------------------ //
    // Overlay manager (STA UI thread owner)
    // ------------------------------------------------------------------ //
    internal static class Overlay
    {
        static Thread Worker;
        static SynchronizationContext Ctx;
        static StatusForm Status;
        static readonly List<FlashForm> Flashes = new List<FlashForm>();
        public static volatile bool Ready;
        public static volatile string Error;
        public static volatile bool HookWanted = true;
        public static int UiThreadId;
        static bool Started;

        public static long StatusHwnd;
        public static int StatusExStyle;
        public static long LastFlashHwnd;
        public static int LastFlashExStyle;

        public static void Start(bool installHook)
        {
            HookWanted = installHook;
            if (Started) return;
            Started = true;
            Worker = new Thread(new ThreadStart(ThreadMain));
            Worker.SetApartmentState(ApartmentState.STA);
            Worker.IsBackground = true;
            Worker.Start();
            Stopwatch sw = Stopwatch.StartNew();
            while (!Ready && Error == null && sw.ElapsedMilliseconds < 8000) Thread.Sleep(25);
        }

        static void ThreadMain()
        {
            try
            {
                UiThreadId = (int)Native.GetCurrentThreadId();
                Application.EnableVisualStyles();
                Application.SetCompatibleTextRenderingDefault(false);
                Ctx = new System.Windows.Forms.WindowsFormsSynchronizationContext();
                SynchronizationContext.SetSynchronizationContext(Ctx);
                Status = new StatusForm();
                IntPtr handle = Status.Handle;
                StatusHwnd = handle.ToInt64();
                StatusExStyle = Native.GetWindowLong(handle, Native.GWL_EXSTYLE);
                if (HookWanted) EscWatch.Install();
                Ready = true;
                Application.Run();
            }
            catch (Exception ex)
            {
                Error = ex.GetType().Name + ": " + ex.Message;
            }
        }

        public static void Invoke(Action action)
        {
            if (!Ready) throw new InvalidOperationException("overlay_unavailable: " + (Error == null ? "ui thread not ready" : Error));
            if (Native.GetCurrentThreadId() == (uint)UiThreadId)
            {
                action();
                return;
            }
            Exception captured = null;
            Ctx.Send(delegate(object state)
            {
                try { action(); }
                catch (Exception ex) { captured = ex; }
            }, null);
            if (captured != null) throw captured;
        }

        public static Dictionary<string, object> ShowStatus(string head, string subtext)
        {
            Dictionary<string, object> res = null;
            Invoke(delegate
            {
                long before = Native.GetForegroundWindow().ToInt64();
                string line = "CrossDive \u00B7 " + (head == null ? "" : head) + " \u00B7 Esc\u00D72 Stop";
                Status.SetText(line, subtext);
                Status.Show();
                Status.BringToTopNoActivate();
                IntPtr h = Status.Handle;
                StatusHwnd = h.ToInt64();
                StatusExStyle = Native.GetWindowLong(h, Native.GWL_EXSTYLE);
                POINT mid = new POINT();
                mid.X = Status.Left + Status.Width / 2;
                mid.Y = Status.Top + Status.Height / 2;
                long under = Native.WindowFromPoint(mid).ToInt64();
                long after = Native.GetForegroundWindow().ToInt64();
                res = new Dictionary<string, object>();
                res["visible"] = true;
                res["text"] = line;
                res["subtext"] = subtext == null ? "" : subtext;
                res["hwnd"] = StatusHwnd;
                res["exStyle"] = StatusExStyle;
                res["styleFlags"] = FlagBreakdown(StatusExStyle);
                res["bounds"] = new int[] { Status.Left, Status.Top, Status.Width, Status.Height };
                res["foregroundBefore"] = before;
                res["foregroundAfter"] = after;
                res["focusStolen"] = before != after;
                res["clickThroughProof"] = new Dictionary<string, object>
                {
                    { "probePoint", new int[] { mid.X, mid.Y } },
                    { "windowUnderPoint", under },
                    { "isOverlayWindow", under == StatusHwnd },
                    { "clickThrough", under != StatusHwnd }
                };
            });
            return res;
        }

        public static Dictionary<string, object> Flash(int x, int y, string label, int lingerMs)
        {
            Dictionary<string, object> res = null;
            Invoke(delegate
            {
                for (int k = Flashes.Count - 1; k >= 0; k--)
                {
                    if (Flashes[k].Finished || Flashes[k].IsDisposed) Flashes.RemoveAt(k);
                }
                FlashForm f = new FlashForm(x, y);
                f.Caption = label == null ? "" : label;
                f.LingerMs = Math.Max(0, Math.Min(20000, lingerMs));
                f.Show();
                IntPtr h = f.Handle;
                LastFlashHwnd = h.ToInt64();
                LastFlashExStyle = Native.GetWindowLong(h, Native.GWL_EXSTYLE);
                Flashes.Add(f);
                f.Begin();
                res = new Dictionary<string, object>();
                res["hwnd"] = LastFlashHwnd;
                res["exStyle"] = LastFlashExStyle;
                res["styleFlags"] = FlagBreakdown(LastFlashExStyle);
                res["bounds"] = new int[] { f.Left, f.Top, f.Width, f.Height };
                res["point"] = new int[] { x, y };
                res["label"] = f.Caption;
                res["durationMs"] = f.DurationMs;
                res["lingerMs"] = f.LingerMs;
            });
            return res;
        }

        public static void WaitFlashes(int timeoutMs)
        {
            Stopwatch sw = Stopwatch.StartNew();
            while (sw.ElapsedMilliseconds < Math.Max(100, timeoutMs))
            {
                bool alive = false;
                Invoke(delegate
                {
                    for (int k = Flashes.Count - 1; k >= 0; k--)
                    {
                        if (Flashes[k].Finished || Flashes[k].IsDisposed) Flashes.RemoveAt(k);
                    }
                    alive = Flashes.Count > 0;
                });
                if (!alive) return;
                Thread.Sleep(20);
            }
        }

        public static int ActiveFlashes()
        {
            int n = 0;
            Invoke(delegate
            {
                for (int k = Flashes.Count - 1; k >= 0; k--)
                {
                    if (Flashes[k].Finished || Flashes[k].IsDisposed) Flashes.RemoveAt(k);
                }
                n = Flashes.Count;
            });
            return n;
        }

        public static void HideAll()
        {
            if (!Ready) return;
            Invoke(delegate
            {
                if (Status != null && Status.Visible) Status.Hide();
                for (int k = Flashes.Count - 1; k >= 0; k--)
                {
                    try { Flashes[k].Close(); Flashes[k].Dispose(); }
                    catch { }
                }
                Flashes.Clear();
            });
        }

        // Snapshot / restore the raw status line so voice_record can show
        // "Listening..." and put the previous text back afterwards.
        public static string[] StatusSnapshot()
        {
            string[] snap = new string[] { "", "", "0" };
            if (!Ready) return snap;
            try
            {
                Invoke(delegate
                {
                    snap[0] = Status == null ? "" : Status.Head;
                    snap[1] = Status == null ? "" : Status.Detail;
                    snap[2] = (Status != null && Status.Visible) ? "1" : "0";
                });
            }
            catch { }
            return snap;
        }

        public static void StatusRestore(string[] snap)
        {
            if (snap == null || snap.Length < 3) return;
            try
            {
                if (snap[2] != "1")
                {
                    Invoke(delegate { if (Status != null && Status.Visible) Status.Hide(); });
                    return;
                }
                Invoke(delegate
                {
                    Status.SetText(snap[0], snap[1]);
                    Status.Show();
                    Status.BringToTopNoActivate();
                });
            }
            catch { }
        }

        // Voice overlay helper: raw text, no "CrossDive / Esc x2 Stop" wrapper.
        public static void ShowRaw(string head, string subtext)
        {
            Invoke(delegate
            {
                Status.SetText(head, subtext);
                Status.Show();
                Status.BringToTopNoActivate();
            });
        }

        public static void Shutdown()
        {
            if (!Ready) return;
            try
            {
                Invoke(delegate
                {
                    try { EscWatch.Uninstall(); } catch { }
                    try { Application.ExitThread(); } catch { }
                });
            }
            catch { }
        }

        public static Dictionary<string, bool> FlagBreakdown(int exStyle)
        {
            Dictionary<string, bool> d = new Dictionary<string, bool>();
            d["WS_EX_LAYERED"] = (exStyle & Native.WS_EX_LAYERED) != 0;
            d["WS_EX_TRANSPARENT"] = (exStyle & Native.WS_EX_TRANSPARENT) != 0;
            d["WS_EX_TOPMOST"] = (exStyle & Native.WS_EX_TOPMOST) != 0;
            d["WS_EX_NOACTIVATE"] = (exStyle & Native.WS_EX_NOACTIVATE) != 0;
            d["WS_EX_TOOLWINDOW"] = (exStyle & Native.WS_EX_TOOLWINDOW) != 0;
            return d;
        }
    }

    // ------------------------------------------------------------------ //
    // WH_KEYBOARD_LL Esc x2 detector
    // ------------------------------------------------------------------ //
    internal static class EscWatch
    {
        const int WindowMs = 500;
        static HookProc Proc;
        static IntPtr Hook;
        static readonly object Gate = new object();
        static int LastTap = -100000;
        public static volatile bool Installed;
        public static volatile string Error;
        public static int DoubleTaps;
        public static int SeenTotal;
        public static int SeenInjected;
        public static int SeenPhysical;
        // Set by Fire(): lets a running voice_record stop and report reason "esc".
        public static volatile bool VoiceAbort;

        public static void Install()
        {
            try
            {
                Proc = new HookProc(Callback);
                IntPtr mod = IntPtr.Zero;
                try { mod = Native.GetModuleHandleW(null); }
                catch { }
                Hook = Native.SetWindowsHookExW(Native.WH_KEYBOARD_LL, Proc, mod, 0);
                if (Hook == IntPtr.Zero)
                {
                    Error = "SetWindowsHookExW failed: " + Marshal.GetLastWin32Error();
                    return;
                }
                Installed = true;
            }
            catch (Exception ex)
            {
                Error = ex.GetType().Name + ": " + ex.Message;
            }
        }

        public static void Uninstall()
        {
            if (Hook != IntPtr.Zero)
            {
                try { Native.UnhookWindowsHookEx(Hook); } catch { }
                Hook = IntPtr.Zero;
                Installed = false;
            }
        }

        public static IntPtr HookHandle { get { return Hook; } }

        static IntPtr Callback(int nCode, IntPtr wParam, IntPtr lParam)
        {
            try
            {
                if (nCode >= 0)
                {
                    int msg = wParam.ToInt32();
                    if (msg == Native.WM_KEYDOWN || msg == Native.WM_SYSKEYDOWN)
                    {
                        KBDLLHOOKSTRUCT info = (KBDLLHOOKSTRUCT)Marshal.PtrToStructure(lParam, typeof(KBDLLHOOKSTRUCT));
                        bool injected = (info.flags & Native.LLKHF_INJECTED) != 0;
                        if (info.vkCode == Native.VK_ESCAPE)
                        {
                            Interlocked.Increment(ref SeenTotal);
                            if (injected) Interlocked.Increment(ref SeenInjected);
                            else Interlocked.Increment(ref SeenPhysical);
                            if (!injected && Tap(Environment.TickCount)) Fire();
                        }
                    }
                }
            }
            catch { }
            return Native.CallNextHookEx(Hook, nCode, wParam, lParam);
        }

        // Single judgement function: real hook taps and debug_esc both use it.
        public static bool Tap(int tick)
        {
            lock (Gate)
            {
                int delta = unchecked(tick - LastTap);
                if (delta >= 0 && delta <= WindowMs)
                {
                    LastTap = -100000;
                    DoubleTaps++;
                    return true;
                }
                LastTap = tick;
                return false;
            }
        }

        public static void Fire()
        {
            Dictionary<string, object> ev = new Dictionary<string, object>();
            ev["event"] = "emergency_stop";
            ev["reason"] = "esc_double_tap";
            ev["detail"] = "two Esc keydown within " + WindowMs + "ms (non-injected)";
            Io.EmitObject(ev);
            VoiceAbort = true;
            try { Overlay.HideAll(); }
            catch { }
        }

        public static bool DebugTap()
        {
            bool first = Tap(Environment.TickCount);
            Thread.Sleep(70);
            bool second = Tap(Environment.TickCount);
            bool fired = first || second;
            if (fired) Fire();
            return fired;
        }
    }

    // ------------------------------------------------------------------ //
    // Typed error so the protocol can carry a machine-readable code
    // ------------------------------------------------------------------ //
    internal sealed class HelperError : Exception
    {
        public readonly string Code;
        public HelperError(string code, string message) : base(message) { Code = code; }
    }

    // ------------------------------------------------------------------ //
    // Command engine
    // ------------------------------------------------------------------ //
    internal static class Engine
    {
        static bool OnceMode;
        static int StartedAt;

        public static int Run(bool once, bool hideConsole, bool noHook)
        {
            OnceMode = once;
            StartedAt = Environment.TickCount;
            Io.Init();
            Dpi.Acquire();
            if (hideConsole)
            {
                try
                {
                    IntPtr con = Native.GetConsoleWindow();
                    if (con != IntPtr.Zero) Native.ShowWindow(con, 0);
                }
                catch { }
            }
            Overlay.Start(!noHook);
            Dictionary<string, object> ready = new Dictionary<string, object>();
            ready["event"] = "ready";
            ready["detail"] = "pid=" + Process.GetCurrentProcess().Id
                + " session=" + SafeSessionId()
                + " overlay=" + (Overlay.Ready ? "on" : "off")
                + " eschook=" + (EscWatch.Installed ? "on" : "off")
                + " once=" + (once ? "1" : "0");
            Io.EmitObject(ready);

            bool stop = false;
            while (!stop)
            {
                string line = Io.ReadLine();
                if (line == null) break;
                line = line.Trim();
                if (line.Length == 0) continue;
                stop = Dispatch(line);
            }
            try { Overlay.Shutdown(); } catch { }
            return 0;
        }

        static bool Dispatch(string line)
        {
            string id = "0";
            string cmd = "";
            try
            {
                Dictionary<string, object> req = Json.ReadObject(line);
                if (req == null) throw new HelperError("bad_request", "request line must be a JSON object");
                id = Json.Str(req, "id", "0");
                cmd = Json.Str(req, "cmd", "");
                Dictionary<string, object> p = new Dictionary<string, object>();
                object raw;
                if (req.TryGetValue("params", out raw))
                {
                    Dictionary<string, object> asDict = raw as Dictionary<string, object>;
                    if (asDict != null) p = asDict;
                }
                object result = Execute(cmd, p);
                Dictionary<string, object> resp = new Dictionary<string, object>();
                resp["id"] = id;
                resp["ok"] = true;
                resp["result"] = result;
                Io.EmitObject(resp);
                return cmd == "shutdown";
            }
            catch (HelperError he)
            {
                EmitError(id, he.Message, he.Code);
            }
            catch (Exception ex)
            {
                EmitError(id, ex.GetType().Name + ": " + ex.Message, "exception");
            }
            return cmd == "shutdown";
        }

        static void EmitError(string id, string message, string code)
        {
            Dictionary<string, object> resp = new Dictionary<string, object>();
            resp["id"] = id;
            resp["ok"] = false;
            resp["error"] = message;
            resp["code"] = code;
            Io.EmitObject(resp);
        }

        static object Execute(string cmd, Dictionary<string, object> p)
        {
            switch (cmd)
            {
                case "ping": return PingResult();
                case "permissions": return PermissionsResult();
                case "screen": return ScreenResult(p);
                case "screenshot": return ScreenshotResult(p);
                case "click": return ClickResult(p);
                case "move": return MoveResult(p);
                case "drag": return DragResult(p);
                case "scroll": return ScrollResult(p);
                case "type": return TypeResult(p);
                case "key": return KeyResult(p);
                case "windows": return WindowsResult();
                case "focus": return FocusResult(p);
                case "overlay_status": return OverlayStatusResult(p);
                case "overlay_flash": return OverlayFlashResult(p);
                case "overlay_hide": return OverlayHideResult();
                case "debug_esc": return DebugEscResult(p);
                case "debug_type_probe": return TypeProbeResult(p);
                case "voice_record": return Voice.Record(p);
                case "shutdown": return ShutdownResult();
            }
            throw new HelperError("unknown_command", "unknown cmd: " + cmd);
        }

        // ------------------------------------------------------------- //
        static int SafeSessionId()
        {
            try { return Process.GetCurrentProcess().SessionId; }
            catch { return -1; }
        }

        static string SafeUser()
        {
            try { return WindowsIdentity.GetCurrent().Name; }
            catch { return ""; }
        }

        static bool IsElevated()
        {
            try
            {
                WindowsIdentity id = WindowsIdentity.GetCurrent();
                WindowsPrincipal principal = new WindowsPrincipal(id);
                return principal.IsInRole(WindowsBuiltInRole.Administrator);
            }
            catch { return false; }
        }

        static Dictionary<string, object> RectDict(VRect v)
        {
            Dictionary<string, object> d = new Dictionary<string, object>();
            d["left"] = v.Left;
            d["top"] = v.Top;
            d["width"] = v.Width;
            d["height"] = v.Height;
            return d;
        }

        static string WindowTitle(IntPtr h)
        {
            try
            {
                StringBuilder sb = new StringBuilder(512);
                Native.GetWindowTextW(h, sb, sb.Capacity);
                return sb.ToString();
            }
            catch { return ""; }
        }

        static string WindowClass(IntPtr h)
        {
            try
            {
                StringBuilder sb = new StringBuilder(256);
                Native.GetClassNameW(h, sb, sb.Capacity);
                return sb.ToString();
            }
            catch { return ""; }
        }

        static string ProcessName(uint pid)
        {
            try { return Process.GetProcessById((int)pid).ProcessName; }
            catch { return ""; }
        }

        static Dictionary<string, object> ForegroundInfo()
        {
            IntPtr h = Native.GetForegroundWindow();
            Dictionary<string, object> d = new Dictionary<string, object>();
            d["hwnd"] = h.ToInt64();
            d["title"] = WindowTitle(h);
            d["class"] = WindowClass(h);
            uint pid;
            Native.GetWindowThreadProcessId(h, out pid);
            d["pid"] = (int)pid;
            d["process"] = ProcessName(pid);
            return d;
        }

        // ------------------------------------------------------------- //
        static Dictionary<string, object> PingResult()
        {
            VRect v = Geo.Virtual();
            Dictionary<string, object> r = new Dictionary<string, object>();
            r["name"] = "crossdive-win-helper";
            r["version"] = "0.1.1";
            r["os"] = "windows";
            r["osVersion"] = Environment.OSVersion.VersionString;
            r["pid"] = Process.GetCurrentProcess().Id;
            r["sessionId"] = SafeSessionId();
            r["interactive"] = Environment.UserInteractive;
            r["user"] = SafeUser();
            r["elevated"] = IsElevated();
            r["clr"] = Environment.Version.ToString();
            r["once"] = OnceMode;
            r["uptimeMs"] = Environment.TickCount - StartedAt;

            Dictionary<string, object> dpi = new Dictionary<string, object>();
            dpi["setByHelper"] = Dpi.Set;
            dpi["setError"] = Dpi.Error;
            dpi["mode"] = Dpi.Mode;
            dpi["systemDpi"] = Dpi.SystemDpi;
            dpi["scalePercent"] = (int)Math.Round(Dpi.SystemDpi * 100.0 / 96.0);
            r["dpi"] = dpi;

            Dictionary<string, object> screen = RectDict(v);
            screen["primaryWidth"] = Native.GetSystemMetrics(Native.SM_CXSCREEN);
            screen["primaryHeight"] = Native.GetSystemMetrics(Native.SM_CYSCREEN);
            r["screen"] = screen;

            try
            {
                List<object> monitors = new List<object>();
                foreach (Screen s in Screen.AllScreens)
                {
                    Dictionary<string, object> m = new Dictionary<string, object>();
                    m["device"] = s.DeviceName;
                    m["primary"] = s.Primary;
                    m["x"] = s.Bounds.X;
                    m["y"] = s.Bounds.Y;
                    m["width"] = s.Bounds.Width;
                    m["height"] = s.Bounds.Height;
                    monitors.Add(m);
                }
                r["monitors"] = monitors;
            }
            catch { }

            POINT cur;
            if (Native.GetCursorPos(out cur))
            {
                Dictionary<string, object> c = new Dictionary<string, object>();
                c["px"] = cur.X;
                c["py"] = cur.Y;
                c["x"] = Geo.NormX(cur.X, v);
                c["y"] = Geo.NormY(cur.Y, v);
                r["cursor"] = c;
            }
            r["foreground"] = ForegroundInfo();

            Dictionary<string, object> ov = new Dictionary<string, object>();
            ov["available"] = Overlay.Ready;
            ov["error"] = Overlay.Error;
            ov["uiThreadId"] = Overlay.UiThreadId;
            ov["statusHwnd"] = Overlay.StatusHwnd;
            ov["statusExStyle"] = Overlay.StatusExStyle;
            ov["statusFlags"] = Overlay.FlagBreakdown(Overlay.StatusExStyle);
            r["overlay"] = ov;

            Dictionary<string, object> hook = new Dictionary<string, object>();
            hook["installed"] = EscWatch.Installed;
            hook["error"] = EscWatch.Error;
            hook["handle"] = EscWatch.HookHandle.ToInt64();
            hook["doubleTaps"] = EscWatch.DoubleTaps;
            hook["escSeenTotal"] = EscWatch.SeenTotal;
            hook["escSeenInjected"] = EscWatch.SeenInjected;
            hook["windowMs"] = 500;
            r["escHook"] = hook;
            return r;
        }

        static string DesktopName(IntPtr desktop)
        {
            StringBuilder name = new StringBuilder(256);
            uint needed;
            return desktop != IntPtr.Zero && Native.GetUserObjectInformationW(desktop, 2 /* UOI_NAME */, name, (uint)name.Capacity * 2, out needed)
                ? name.ToString() : null;
        }

        // Query only. An unreadable process token alone does not prove UIA was denied.
        static int? IntegrityLevel(uint pid)
        {
            IntPtr process = Native.OpenProcess(0x1000 /* PROCESS_QUERY_LIMITED_INFORMATION */, false, pid);
            if (process == IntPtr.Zero) return null;
            IntPtr token = IntPtr.Zero;
            IntPtr buffer = IntPtr.Zero;
            try
            {
                if (!Native.OpenProcessToken(process, 8 /* TOKEN_QUERY */, out token)) return null;
                int size;
                Native.GetTokenInformation(token, 25 /* TokenIntegrityLevel */, IntPtr.Zero, 0, out size);
                if (size < IntPtr.Size) return null;
                buffer = Marshal.AllocHGlobal(size);
                if (!Native.GetTokenInformation(token, 25, buffer, size, out size)) return null;
                IntPtr sid = Marshal.ReadIntPtr(buffer);
                byte count = Marshal.ReadByte(Native.GetSidSubAuthorityCount(sid));
                if (count == 0) return null;
                return Marshal.ReadInt32(Native.GetSidSubAuthority(sid, (uint)(count - 1)));
            }
            finally
            {
                if (buffer != IntPtr.Zero) Marshal.FreeHGlobal(buffer);
                if (token != IntPtr.Zero) Native.CloseHandle(token);
                Native.CloseHandle(process);
            }
        }

        static bool SessionHasNoUser(int session)
        {
            IntPtr buffer = IntPtr.Zero;
            int size;
            try
            {
                // Failure or a missing buffer is inconclusive, not proof of a logged-out user.
                return Native.WTSQuerySessionInformationW(IntPtr.Zero, session, 5 /* WTSUserName */, out buffer, out size)
                    && size >= 2 && buffer != IntPtr.Zero && Marshal.ReadInt16(buffer) == 0;
            }
            finally { if (buffer != IntPtr.Zero) Native.WTSFreeMemory(buffer); }
        }

        const string Changed = "unavailable: [foreground-changed] foreground window changed during UI Automation. Bring the intended window forward and read it again.";

        // Never change desktops, elevate, or fall back to the entire desktop tree.
        static string ForegroundAccess(out IntPtr hwnd, out uint pid, out AutomationElement root)
        {
            hwnd = IntPtr.Zero;
            pid = 0;
            root = null;
            int session = SafeSessionId();
            if (session == 0)
                return "unavailable: [session-zero] Session 0 (SSH/service) cannot access the user's desktop. Run the agent directly on the target Windows desktop.";
            if (session > 0 && SessionHasNoUser(session))
                return "unavailable: [no-user] no user is signed in to this session. Sign in on the target Windows desktop and run the agent there.";
            if (!Environment.UserInteractive || session < 0)
                return "unavailable: [non-interactive] no interactive agent session. Run the agent directly on the target Windows desktop.";
            IntPtr input = Native.OpenInputDesktop(0, false, 1 /* DESKTOP_READOBJECTS */);
            if (input == IntPtr.Zero)
                return "unavailable: [secure-desktop] cannot open the input desktop (Win32 " + Marshal.GetLastWin32Error()
                    + "). Wake or unlock Windows, or complete a secure prompt yourself, then retry.";
            try
            {
                string active = DesktopName(input);
                string current = DesktopName(Native.GetThreadDesktop(Native.GetCurrentThreadId()));
                if (!String.Equals(active, "Default", StringComparison.OrdinalIgnoreCase)
                    || !String.Equals(active, current, StringComparison.OrdinalIgnoreCase))
                    return "unavailable: [secure-desktop] the normal input desktop is not confirmed active. Unlock Windows or handle any secure prompt yourself.";
            }
            finally { Native.CloseDesktop(input); }
            hwnd = Native.GetForegroundWindow();
            if (hwnd == IntPtr.Zero || hwnd == Native.GetDesktopWindow() || hwnd == Native.GetShellWindow()
                || !Native.IsWindowVisible(hwnd) || Native.IsIconic(hwnd) || Native.GetWindowThreadProcessId(hwnd, out pid) == 0)
                return "unavailable: [no-window] bring a normal application window to the foreground and retry.";
            int? target = IntegrityLevel(pid);
            int? helper = IntegrityLevel((uint)Process.GetCurrentProcess().Id);
            if (target.HasValue && helper.HasValue && target.Value > helper.Value)
                return "permission-denied: the foreground window has a higher integrity level (UIPI). Use a normal window or complete this step manually.";
            try
            {
                root = AutomationElement.FromHandle(hwnd);
                if (hwnd != Native.GetForegroundWindow()) return Changed;
                if (root == null || root.Current.ProcessId != (int)pid)
                    return "unavailable: [uia-unavailable] cannot verify the foreground UI Automation window. Bring the target window forward and retry.";
            }
            catch (Exception ex)
            {
                if (hwnd != Native.GetForegroundWindow()) return Changed;
                if (ex is UnauthorizedAccessException || ex.HResult == unchecked((int)0x80070005))
                    return "permission-denied: Windows denied access to the foreground UI Automation window. Use a normal window or complete this step manually.";
                return "unavailable: foreground UI Automation failed. " + ex.GetType().Name + ": " + ex.Message;
            }
            return null;
        }

        public static void CheckAccessibility()
        {
            Io.Init();
            IntPtr hwnd;
            uint pid;
            AutomationElement root;
            string note = ForegroundAccess(out hwnd, out pid, out root);
            if (note == Changed)
            {
                Thread.Sleep(80);
                note = ForegroundAccess(out hwnd, out pid, out root);
            }
            Dictionary<string, object> result = new Dictionary<string, object>();
            result["status"] = note == null ? "available" : note.StartsWith("permission-denied:") ? "permission-denied" : "unavailable";
            if (note != null)
            {
                result["note"] = note;
                int open = note.IndexOf('['), close = note.IndexOf(']');
                result["reason"] = note.StartsWith("permission-denied:") ? "access-denied"
                    : note.StartsWith("unavailable: [") && close > open ? note.Substring(open + 1, close - open - 1) : "uia-unavailable";
            }
            Io.EmitObject(result);
        }

        static Dictionary<string, object> PermissionsResult()
        {
            IntPtr hwnd;
            uint pid;
            AutomationElement root;
            string uiaError = ForegroundAccess(out hwnd, out pid, out root);
            bool accessibility = uiaError == null;

            bool capture = false;
            string captureError = null;
            bool blank = true;
            try
            {
                using (Bitmap bmp = Capture.Grab(Geo.Virtual()))
                {
                    capture = bmp != null && bmp.Width > 0 && bmp.Height > 0;
                    blank = Capture.LooksBlank(bmp);
                }
            }
            catch (Exception ex) { captureError = ex.GetType().Name + ": " + ex.Message; }

            int session = SafeSessionId();
            bool interactive = Environment.UserInteractive;
            List<string> hints = new List<string>();
            if (!interactive)
                hints.Add("helper is running in a non-interactive session (" + session + "); launch it from the logged-on desktop or through a Task Scheduler job with an interactive token");
            if (session == 0)
                hints.Add("session 0 has no visible desktop: UIA trees, screenshots and overlay windows are not representative");
            if (uiaError != null) hints.Add(uiaError);
            if (!Overlay.Ready)
                hints.Add("overlay unavailable: " + (Overlay.Error == null ? "ui thread not ready" : Overlay.Error));
            if (!EscWatch.Installed && Overlay.HookWanted)
                hints.Add("global Esc hook not installed: " + EscWatch.Error);

            Dictionary<string, object> details = new Dictionary<string, object>();
            details["uiaError"] = uiaError;
            details["screenCaptureError"] = captureError;
            details["screenLooksBlank"] = blank;
            details["sessionId"] = session;
            details["interactive"] = interactive;
            details["elevated"] = IsElevated();
            details["overlayAvailable"] = Overlay.Ready;
            details["escHookInstalled"] = EscWatch.Installed;
            details["note"] = "Windows has no TCC-style consent dialog; these are runtime capabilities, not OS permissions.";

            Dictionary<string, object> r = new Dictionary<string, object>();
            r["accessibility"] = accessibility;
            r["screenRecording"] = capture && !blank;
            r["hints"] = hints;
            r["details"] = details;
            return r;
        }

        // ------------------------------------------------------------- //
        static Dictionary<string, object> Shot(int maxWidth, int quality)
        {
            VRect v = Geo.Virtual();
            Bitmap full = null;
            Bitmap scaled = null;
            try
            {
                full = Capture.Grab(v);
            }
            catch (Exception ex)
            {
                throw new HelperError("screenshot_failed", ex.GetType().Name + ": " + ex.Message);
            }
            try
            {
                bool blank = Capture.LooksBlank(full);
                int sw, sh;
                scaled = Capture.Scale(full, maxWidth, out sw, out sh);
                Bitmap target = scaled == null ? full : scaled;
                string b64 = Capture.ToJpegBase64(target, quality);
                Dictionary<string, object> d = new Dictionary<string, object>();
                d["base64"] = b64;
                d["mimeType"] = "image/jpeg";
                d["width"] = target.Width;
                d["height"] = target.Height;
                d["logicalWidth"] = v.Width;
                d["logicalHeight"] = v.Height;
                d["blank"] = blank;
                d["bytes"] = (int)(b64.Length * 3 / 4);
                return d;
            }
            finally
            {
                if (scaled != null) scaled.Dispose();
                if (full != null) full.Dispose();
            }
        }

        static Dictionary<string, object> ScreenshotResult(Dictionary<string, object> p)
        {
            int maxWidth = (int)Json.Num(p, "maxWidth", 1280);
            int quality = (int)Json.Num(p, "quality", 72);
            Dictionary<string, object> shot = Shot(maxWidth, quality);
            Dictionary<string, object> r = new Dictionary<string, object>();
            r["base64"] = shot["base64"];
            r["mimeType"] = shot["mimeType"];
            r["width"] = shot["width"];
            r["height"] = shot["height"];
            r["logicalWidth"] = shot["logicalWidth"];
            r["logicalHeight"] = shot["logicalHeight"];
            r["blank"] = shot["blank"];
            r["bytes"] = shot["bytes"];
            r["sessionId"] = SafeSessionId();
            r["foreground"] = ForegroundInfo();
            return r;
        }

        static Dictionary<string, object> ScreenResult(Dictionary<string, object> p)
        {
            VRect v = Geo.Virtual();
            IntPtr hwnd;
            uint pid;
            AutomationElement root;
            string note = ForegroundAccess(out hwnd, out pid, out root);
            Dictionary<string, object> r = new Dictionary<string, object>();
            r["width"] = v.Width;
            r["height"] = v.Height;
            r["virtualLeft"] = v.Left;
            r["virtualTop"] = v.Top;
            r["sessionId"] = SafeSessionId();
            if (note != null)
            {
                r["note"] = note;
                r["elements"] = new object[0];
                r["elementCount"] = 0;
                return r;
            }
            if (Native.GetForegroundWindow() != hwnd)
            {
                r["note"] = Changed;
                r["elements"] = new object[0];
                r["elementCount"] = 0;
                return r;
            }
            string title = WindowTitle(hwnd);
            string focusBefore = UiaFocus.WindowFocus(hwnd, pid, root);
            string walker;
            List<Dictionary<string, object>> elements = UiTree.Walk(root, v, out walker);
            if (Native.GetForegroundWindow() != hwnd || WindowTitle(hwnd) != title)
            {
                r["note"] = Changed;
                r["elements"] = new object[0];
                r["elementCount"] = 0;
                return r;
            }
            string focusAfter = UiaFocus.WindowFocus(hwnd, pid, root);
            r["app"] = ProcessName(pid);
            r["windowTitle"] = title;
            r["windowClass"] = WindowClass(hwnd);
            r["hwnd"] = hwnd.ToInt64();
            r["pid"] = (int)pid;
            r["dpi"] = Dpi.SystemDpi;
            r["walker"] = walker;
            r["elementCount"] = elements.Count;
            r["elements"] = elements;
            if (focusBefore != null && focusAfter != null && focusBefore == focusAfter)
                r["focusId"] = focusAfter;
            r["elementSummary"] = UiTree.Summary(elements);

            bool includeImage = Json.Bool(p, "includeImage", false);
            if (includeImage)
            {
                Dictionary<string, object> shot = Shot((int)Json.Num(p, "maxWidth", 1280), (int)Json.Num(p, "quality", 72));
                r["imageBase64"] = shot["base64"];
                r["imageMimeType"] = shot["mimeType"];
                r["imageWidth"] = shot["width"];
                r["imageHeight"] = shot["height"];
                r["imageBlank"] = shot["blank"];
            }
            return r;
        }

        // ------------------------------------------------------------- //
        static void ResolvePoint(Dictionary<string, object> p, VRect v, out int px, out int py)
        {
            bool hasPx = p.ContainsKey("px") && p.ContainsKey("py");
            if (hasPx)
            {
                px = (int)Json.Num(p, "px", 0);
                py = (int)Json.Num(p, "py", 0);
                return;
            }
            if (p.ContainsKey("xNorm") && p.ContainsKey("yNorm"))
            {
                px = Geo.PixelX((int)Json.Num(p, "xNorm", 500), v);
                py = Geo.PixelY((int)Json.Num(p, "yNorm", 500), v);
                return;
            }
            if (p.ContainsKey("x") && p.ContainsKey("y"))
            {
                px = (int)Json.Num(p, "x", 0);
                py = (int)Json.Num(p, "y", 0);
                return;
            }
            px = Geo.PixelX(500, v);
            py = Geo.PixelY(500, v);
        }

        static Dictionary<string, object> PointInfo(int px, int py, VRect v)
        {
            Dictionary<string, object> d = new Dictionary<string, object>();
            d["px"] = px;
            d["py"] = py;
            d["x"] = Geo.NormX(px, v);
            d["y"] = Geo.NormY(py, v);
            return d;
        }

        static IntPtr InputWindow(Dictionary<string, object> p, out AutomationElement root)
        {
            IntPtr hwnd;
            uint pid;
            string note = ForegroundAccess(out hwnd, out pid, out root);
            if (note != null) throw new HelperError("input_blocked", note);
            string id = pid.ToString(CultureInfo.InvariantCulture) + ":" + hwnd.ToInt64().ToString(CultureInfo.InvariantCulture);
            if (Json.Str(p, "expectedWindowId", id) != id ||
                (p.ContainsKey("expectedWindowTitle") && Json.Str(p, "expectedWindowTitle", "") != WindowTitle(hwnd)) ||
                Native.GetForegroundWindow() != hwnd)
                throw new HelperError("foreground-changed", Changed);
            return hwnd;
        }

        static void GuardPoint(IntPtr hwnd, int px, int py, string title)
        {
            POINT point;
            if (!Native.GetCursorPos(out point) || Math.Abs(point.X - px) > 2 || Math.Abs(point.Y - py) > 2 ||
                Native.GetAncestor(Native.WindowFromPoint(point), 2 /* GA_ROOT */) != hwnd ||
                WindowTitle(hwnd) != title || Native.GetForegroundWindow() != hwnd)
                throw new HelperError("foreground-changed", "The pointer or target window changed. Read the intended window again before continuing.");
        }

        // UIA only. Keep field values inside this process, never log or return them.
        static string FocusId()
        {
            try
            {
                AutomationElement el = AutomationElement.FocusedElement;
                if (el != null && !el.Current.IsPassword) return Json.Write(el.GetRuntimeId());
            }
            catch { }
            return null;
        }

        static Dictionary<string, object> ClickResult(Dictionary<string, object> p)
        {
            VRect v = Geo.Virtual();
            int px, py;
            ResolvePoint(p, v, out px, out py);
            string button = Json.Str(p, "button", "left");
            bool dbl = Json.Bool(p, "double", false);
            AutomationElement root;
            IntPtr hwnd = InputWindow(p, out root);
            string title = WindowTitle(hwnd);
            string walker;
            List<Dictionary<string, object>> before = UiTree.Walk(root, v, out walker);
            if (p.ContainsKey("elementId"))
            {
                int id = (int)Json.Num(p, "elementId", -1);
                if (id < 0 || id >= before.Count || Json.Str(before[id], "role", "") != Json.Str(p, "elementRole", "") ||
                    Json.Str(before[id], "label", "") != Json.Str(p, "elementLabel", "") ||
                    Json.Num(before[id], "x", -1) != Json.Num(p, "elementX", -2) ||
                    Json.Num(before[id], "y", -1) != Json.Num(p, "elementY", -2))
                    throw new HelperError("stale_element", "The numbered control changed. Read the window again.");
            }
            string focus = FocusId();
            if (Native.GetForegroundWindow() != hwnd || WindowTitle(hwnd) != title)
                throw new HelperError("foreground-changed", Changed);
            Input.Click(px, py, button, dbl, v, delegate { GuardPoint(hwnd, px, py, title); });
            string verification = "unavailable";
            Thread.Sleep(120);
            try
            {
                if (Native.GetForegroundWindow() == hwnd)
                {
                    string nextFocus = FocusId();
                    if (focus != null && nextFocus != null && focus != nextFocus) verification = "focus-changed";
                    else
                    {
                        List<Dictionary<string, object>> after = UiTree.Walk(root, v, out walker);
                        if (before.Count > 0 && after.Count > 0)
                            verification = Json.Write(before) == Json.Write(after) ? "unchanged" : "content-changed";
                    }
                    if (Native.GetForegroundWindow() != hwnd) verification = "unavailable";
                }
            }
            catch { verification = "unavailable"; }
            Dictionary<string, object> r = new Dictionary<string, object>();
            r["verification"] = verification;
            r["action"] = "click";
            r["px"] = px;
            r["py"] = py;
            r["x"] = Geo.NormX(px, v);
            r["y"] = Geo.NormY(py, v);
            r["button"] = button;
            r["double"] = dbl;
            r["label"] = Json.Str(p, "label", "");
            r["foreground"] = ForegroundInfo();
            return r;
        }

        static Dictionary<string, object> MoveResult(Dictionary<string, object> p)
        {
            VRect v = Geo.Virtual();
            int px, py;
            ResolvePoint(p, v, out px, out py);
            Input.MoveTo(px, py, v);
            Dictionary<string, object> r = new Dictionary<string, object>();
            r["action"] = "move";
            r["px"] = px;
            r["py"] = py;
            r["x"] = Geo.NormX(px, v);
            r["y"] = Geo.NormY(py, v);
            POINT cur;
            if (Native.GetCursorPos(out cur)) { r["cursorPx"] = cur.X; r["cursorPy"] = cur.Y; }
            return r;
        }

        static Dictionary<string, object> DragResult(Dictionary<string, object> p)
        {
            VRect v = Geo.Virtual();
            int x1 = (int)Json.Num(p, "x1", 0);
            int y1 = (int)Json.Num(p, "y1", 0);
            int x2 = (int)Json.Num(p, "x2", 0);
            int y2 = (int)Json.Num(p, "y2", 0);
            int steps = (int)Json.Num(p, "steps", 24);
            if (p.ContainsKey("x1Norm") && p.ContainsKey("y1Norm") && p.ContainsKey("x2Norm") && p.ContainsKey("y2Norm"))
            {
                x1 = Geo.PixelX((int)Json.Num(p, "x1Norm", 0), v);
                y1 = Geo.PixelY((int)Json.Num(p, "y1Norm", 0), v);
                x2 = Geo.PixelX((int)Json.Num(p, "x2Norm", 0), v);
                y2 = Geo.PixelY((int)Json.Num(p, "y2Norm", 0), v);
            }
            Input.Drag(x1, y1, x2, y2, steps, v);
            Dictionary<string, object> r = new Dictionary<string, object>();
            r["action"] = "drag";
            r["from"] = PointInfo(x1, y1, v);
            r["to"] = PointInfo(x2, y2, v);
            r["steps"] = steps;
            return r;
        }

        static Dictionary<string, object> ScrollResult(Dictionary<string, object> p)
        {
            VRect v = Geo.Virtual();
            string direction = Json.Str(p, "direction", "down");
            int amount = (int)Json.Num(p, "amount", 3);
            int px = -1;
            int py = -1;
            if (p.ContainsKey("px") && p.ContainsKey("py"))
            {
                px = (int)Json.Num(p, "px", 0);
                py = (int)Json.Num(p, "py", 0);
            }
            AutomationElement root;
            IntPtr hwnd = InputWindow(p, out root);
            string title = WindowTitle(hwnd);
            Input.Scroll(direction, amount, px, py, v, delegate { GuardPoint(hwnd, px, py, title); });
            Dictionary<string, object> r = new Dictionary<string, object>();
            r["action"] = "scroll";
            r["direction"] = direction;
            r["amount"] = amount;
            if (px >= 0) r["point"] = PointInfo(px, py, v);
            return r;
        }

        static Dictionary<string, object> TypeResult(Dictionary<string, object> p)
        {
            string text = Json.Str(p, "text", "");
            bool pressEnter = Json.Bool(p, "pressEnter", false);
            Typing.Validate(text);
            string expectedFocusId = Json.Str(p, "expectedFocusId", "");
            if (string.IsNullOrEmpty(expectedFocusId))
                throw new HelperError("focus-required", "type: expectedFocusId is required; nothing was sent. Read the screen again and pass the focusId of the intended text field.");

            AutomationElement root;
            IntPtr hwnd = InputWindow(p, out root);
            uint pid;
            Native.GetWindowThreadProcessId(hwnd, out pid);

            AutomationElement field = UiaFocus.Require(expectedFocusId, hwnd, pid, root);
            ValuePattern vp = Typing.Writable(field);
            string original = Typing.Read(vp);
            int start, end;
            Typing.Selection(field, original, out start, out end);
            string injected = Typing.ForInput(text);
            string expected = original.Substring(0, start) + injected + original.Substring(end);
            string wanted = Typing.Canonical(expected);
            string before = Typing.Canonical(original);
            if (wanted == before)
                throw new HelperError("verification-failed", "The requested text would leave the field unchanged; nothing was sent. Change the text or the selection and retry.");

            // Last read-only check before the first injected event: same window,
            // same focused runtime ID, same original value and selection.
            AutomationElement live = UiaFocus.Live(hwnd, expectedFocusId);
            ValuePattern liveVp = Typing.Writable(live);
            if (Typing.Read(liveVp) != original)
                throw new HelperError("field-changed", "The focused field changed before text entry; nothing was sent. Read the target window again.");
            int startNow, endNow;
            Typing.Selection(live, original, out startNow, out endNow);
            if (startNow != start || endNow != end)
                throw new HelperError("field-changed", "The focused field's selection changed before text entry; nothing was sent. Read the target window again.");

            Action guard = delegate { UiaFocus.Live(hwnd, expectedFocusId); };
            int sent = Input.TypeTextVerified(injected, guard);

            // Bounded, read-only wait for the control to publish the change.
            bool matched = false;
            string after = null;
            Stopwatch wait = Stopwatch.StartNew();
            while (wait.ElapsedMilliseconds < 1000)
            {
                AutomationElement current = UiaFocus.Live(hwnd, expectedFocusId);
                if (Typing.TryRead(current, out after) && Typing.Canonical(after) == wanted && Typing.Canonical(after) != before)
                {
                    matched = true;
                    break;
                }
                Thread.Sleep(35);
            }
            if (!matched)
                throw new HelperError("verification-failed", "Text was sent, but the field did not read back the exact requested text; do not replay automatically. Read the field and decide the next step manually.");

            if (pressEnter)
            {
                UiaFocus.Live(hwnd, expectedFocusId);
                ushort dummy;
                Input.ParseChord("enter", out dummy);
            }

            Dictionary<string, object> r = new Dictionary<string, object>();
            r["action"] = "type";
            r["chars"] = sent;
            r["length"] = text == null ? 0 : text.Length;
            r["pressEnter"] = pressEnter;
            r["verification"] = "content-changed";
            r["unicode"] = true;
            r["clipboardTouched"] = false;
            r["foreground"] = ForegroundInfo();
            return r;
        }

        static Dictionary<string, object> KeyResult(Dictionary<string, object> p)
        {
            string keys = Json.Str(p, "keys", "");
            if (keys.Length == 0) throw new HelperError("bad_request", "key: 'keys' is required");
            AutomationElement root;
            InputWindow(p, out root);
            ushort vk;
            List<string> unknown = Input.ParseChord(keys, out vk);
            if (unknown.Count > 0)
                throw new HelperError("unknown_key", "unrecognised key token(s): " + string.Join(",", unknown.ToArray()));
            Dictionary<string, object> r = new Dictionary<string, object>();
            r["action"] = "key";
            r["keys"] = keys;
            r["vk"] = (int)vk;
            r["foreground"] = ForegroundInfo();
            return r;
        }

        // ------------------------------------------------------------- //
        static Dictionary<string, object> WindowsResult()
        {
            VRect v = Geo.Virtual();
            long fg = Native.GetForegroundWindow().ToInt64();
            long statusHwnd = Overlay.StatusHwnd;
            List<Dictionary<string, object>> found = new List<Dictionary<string, object>>();
            Native.EnumWindows(delegate(IntPtr h, IntPtr lp)
            {
                if (found.Count >= 80) return false;
                if (!Native.IsWindowVisible(h)) return true;
                long hv = h.ToInt64();
                if (hv == statusHwnd) return true;
                int ex = Native.GetWindowLong(h, Native.GWL_EXSTYLE);
                bool tool = (ex & Native.WS_EX_TOOLWINDOW) != 0;
                int cloaked = 0;
                try { Native.DwmGetWindowAttribute(h, Native.DWMWA_CLOAKED, out cloaked, 4); }
                catch { cloaked = 0; }
                if (cloaked != 0) return true;
                string title = WindowTitle(h);
                if (title.Length == 0 && tool) return true;
                if (title.Length == 0) return true;
                RECT wrect;
                if (!Native.GetWindowRect(h, out wrect)) return true;
                int w = wrect.Right - wrect.Left;
                int hgt = wrect.Bottom - wrect.Top;
                if (w <= 0 || hgt <= 0) return true;
                uint pid;
                Native.GetWindowThreadProcessId(h, out pid);
                Dictionary<string, object> item = new Dictionary<string, object>();
                item["hwnd"] = hv;
                item["title"] = title;
                item["class"] = WindowClass(h);
                item["pid"] = (int)pid;
                item["process"] = ProcessName(pid);
                item["rectPx"] = new int[] { wrect.Left, wrect.Top, w, hgt };
                item["center"] = new int[] { Geo.NormX(wrect.Left + w / 2, v), Geo.NormY(wrect.Top + hgt / 2, v) };
                item["minimized"] = Native.IsIconic(h);
                item["enabled"] = Native.IsWindowEnabled(h);
                item["foreground"] = hv == fg;
                found.Add(item);
                return true;
            }, IntPtr.Zero);

            Dictionary<string, object> r = new Dictionary<string, object>();
            r["sessionId"] = SafeSessionId();
            r["count"] = found.Count;
            r["foregroundHwnd"] = fg;
            r["windows"] = found;
            return r;
        }

        static bool FocusWindow(IntPtr target)
        {
            if (Native.IsIconic(target)) Native.ShowWindow(target, Native.SW_RESTORE);
            if (Native.SetForegroundWindow(target)) return true;
            uint pid;
            uint tid = Native.GetWindowThreadProcessId(target, out pid);
            uint mine = Native.GetCurrentThreadId();
            bool attached = false;
            if (tid != 0 && tid != mine) attached = Native.AttachThreadInput(mine, tid, true);
            bool ok = false;
            try
            {
                Native.BringWindowToTop(target);
                ok = Native.SetForegroundWindow(target);
            }
            finally
            {
                if (attached) Native.AttachThreadInput(mine, tid, false);
            }
            return ok;
        }

        static Dictionary<string, object> FocusResult(Dictionary<string, object> p)
        {
            IntPtr target = IntPtr.Zero;
            if (p.ContainsKey("hwnd")) target = new IntPtr((long)Json.Num(p, "hwnd", 0));
            if (target == IntPtr.Zero)
            {
                string want = Json.Str(p, "title", "");
                if (want.Length == 0) throw new HelperError("bad_request", "focus: either 'hwnd' or 'title' is required");
                string needle = want.ToLowerInvariant();
                Native.EnumWindows(delegate(IntPtr h, IntPtr lp)
                {
                    if (!Native.IsWindowVisible(h)) return true;
                    string t = WindowTitle(h);
                    if (t.Length == 0) return true;
                    if (t.ToLowerInvariant().IndexOf(needle, StringComparison.Ordinal) >= 0)
                    {
                        target = h;
                        return false;
                    }
                    return true;
                }, IntPtr.Zero);
            }
            if (target == IntPtr.Zero) throw new HelperError("not_found", "focus: no matching window");
            bool ok = FocusWindow(target);
            Thread.Sleep(60);
            Dictionary<string, object> r = new Dictionary<string, object>();
            r["action"] = "focus";
            r["hwnd"] = target.ToInt64();
            r["title"] = WindowTitle(target);
            r["foregroundNow"] = Native.GetForegroundWindow().ToInt64();
            r["verified"] = Native.GetForegroundWindow() == target;
            r["setForegroundReturned"] = ok;
            return r;
        }

        // ------------------------------------------------------------- //
        static Dictionary<string, object> OverlayStatusResult(Dictionary<string, object> p)
        {
            string text = Json.Str(p, "text", "");
            string subtext = Json.Str(p, "subtext", "");
            Dictionary<string, object> res = Overlay.ShowStatus(text, subtext);
            bool capture = Json.Bool(p, "capture", false);
            if (capture)
            {
                Thread.Sleep(160);
                int[] bounds = (int[])res["bounds"];
                try
                {
                    res["captureBase64"] = CaptureRegion(bounds[0] - 8, bounds[1] - 8, bounds[2] + 16, bounds[3] + 16,
                        (int)Json.Num(p, "captureMaxWidth", 900), 80);
                    res["captureMimeType"] = "image/jpeg";
                }
                catch (Exception ex)
                {
                    res["captureError"] = ex.GetType().Name + ": " + ex.Message;
                }
            }
            return res;
        }

        static Dictionary<string, object> OverlayFlashResult(Dictionary<string, object> p)
        {
            VRect v = Geo.Virtual();
            int px, py;
            ResolvePoint(p, v, out px, out py);
            string label = Json.Str(p, "label", "");
            int linger = (int)Json.Num(p, "lingerMs", 0);
            Dictionary<string, object> res = Overlay.Flash(px, py, label, linger);
            res["x"] = Geo.NormX(px, v);
            res["y"] = Geo.NormY(py, v);
            bool capture = Json.Bool(p, "capture", false);
            if (capture)
            {
                Thread.Sleep(110);
                try
                {
                    res["captureBase64"] = CaptureRegion(px - 120, py - 90, 340, 210, (int)Json.Num(p, "captureMaxWidth", 680), 82);
                    res["captureMimeType"] = "image/jpeg";
                }
                catch (Exception ex)
                {
                    res["captureError"] = ex.GetType().Name + ": " + ex.Message;
                }
            }
            bool wait = Json.Bool(p, "wait", false);
            if (wait) Overlay.WaitFlashes(6000);
            res["activeFlashes"] = Overlay.ActiveFlashes();
            return res;
        }

        static Dictionary<string, object> OverlayHideResult()
        {
            Overlay.HideAll();
            Dictionary<string, object> r = new Dictionary<string, object>();
            r["visible"] = false;
            r["activeFlashes"] = Overlay.ActiveFlashes();
            return r;
        }

        static Dictionary<string, object> DebugEscResult(Dictionary<string, object> p)
        {
            int before = EscWatch.SeenTotal;
            int beforeInjected = EscWatch.SeenInjected;
            bool inject = Json.Bool(p, "injectEsc", false);
            if (inject)
            {
                ushort vkEsc;
                Input.ParseChord("esc", out vkEsc);
                Thread.Sleep(180);
            }
            bool fired = EscWatch.DebugTap();
            Dictionary<string, object> r = new Dictionary<string, object>();
            r["fired"] = fired;
            r["reason"] = "esc_double_tap";
            r["doubleTaps"] = EscWatch.DoubleTaps;
            r["hookInstalled"] = EscWatch.Installed;
            r["escSeenTotal"] = EscWatch.SeenTotal;
            r["escSeenInjected"] = EscWatch.SeenInjected;
            r["escSeenPhysical"] = EscWatch.SeenPhysical;
            if (inject)
            {
                r["injectedEscSent"] = true;
                r["hookObservedInjectedEsc"] = EscWatch.SeenTotal > before && EscWatch.SeenInjected > beforeInjected;
            }
            r["note"] = "debug path uses the same judgement function as the WH_KEYBOARD_LL callback; "
                       + "an injected Esc is counted by the hook but never triggers a stop (LLKHF_INJECTED filter)";
            return r;
        }

        static Dictionary<string, object> ShutdownResult()
        {
            Dictionary<string, object> r = new Dictionary<string, object>();
            r["bye"] = true;
            r["uptimeMs"] = Environment.TickCount - StartedAt;
            return r;
        }

        static Dictionary<string, object> TypeProbeResult(Dictionary<string, object> p)
        {
            string text = Json.Str(p, "text", "CrossDive \u4E2D\u6587 OK");
            return TypeProbe.Run(text, (int)Json.Num(p, "captureMaxWidth", 720));
        }

        public static string CaptureRegionPublic(int x, int y, int w, int h, int maxWidth, int quality)
        {
            return CaptureRegion(x, y, w, h, maxWidth, quality);
        }

        static string CaptureRegion(int x, int y, int w, int h, int maxWidth, int quality)
        {
            VRect v = Geo.Virtual();
            int cx = Math.Max(v.Left, Math.Min(v.Right - 1, x));
            int cy = Math.Max(v.Top, Math.Min(v.Bottom - 1, y));
            int cw = Math.Max(8, Math.Min(v.Right - cx, w));
            int ch = Math.Max(8, Math.Min(v.Bottom - cy, h));
            using (Bitmap bmp = new Bitmap(cw, ch, PixelFormat.Format32bppArgb))
            {
                using (Graphics g = Graphics.FromImage(bmp))
                    g.CopyFromScreen(cx, cy, 0, 0, new Size(cw, ch), CopyPixelOperation.SourceCopy);
                int sw, sh;
                Bitmap scaled = Capture.Scale(bmp, maxWidth, out sw, out sh);
                try { return Capture.ToJpegBase64(scaled == null ? bmp : scaled, quality); }
                finally { if (scaled != null) scaled.Dispose(); }
            }
        }
    }

    internal static class TypeProbe
    {
        public static Dictionary<string, object> Run(string text, int maxWidth)
        {
            Form host = null;
            TextBox box = null;
            Dictionary<string, object> res = new Dictionary<string, object>();
            Overlay.Invoke(delegate
            {
                host = new Form();
                host.Text = "CrossDive type probe";
                host.FormBorderStyle = FormBorderStyle.FixedSingle;
                host.StartPosition = FormStartPosition.CenterScreen;
                host.Width = 660;
                host.Height = 230;
                host.TopMost = true;
                host.BackColor = Color.FromArgb(250, 250, 252);
                box = new TextBox();
                box.Multiline = true;
                box.Dock = DockStyle.Fill;
                try { box.Font = new Font("Segoe UI", 13f, FontStyle.Regular, GraphicsUnit.Point); }
                catch { }
                box.BackColor = Color.White;
                box.ForeColor = Color.FromArgb(16, 18, 24);
                host.Controls.Add(box);
                host.Show();
                host.Activate();
                box.Focus();
                res["hwnd"] = host.Handle.ToInt64();
                res["bounds"] = new int[] { host.Left, host.Top, host.Width, host.Height };
            });
            Thread.Sleep(280);
            int sent = Input.TypeText(text);
            Thread.Sleep(320);
            string received = "";
            Overlay.Invoke(delegate { received = box.Text; });
            res["sent"] = sent;
            res["length"] = text == null ? 0 : text.Length;
            res["expected"] = text;
            res["received"] = received;
            res["matches"] = received == text;
            res["clipboardTouched"] = false;
            res["method"] = "SendInput KEYEVENTF_UNICODE into a real WinForms EDIT control";
            try
            {
                int[] b = (int[])res["bounds"];
                res["captureBase64"] = Engine.CaptureRegionPublic(b[0] + 6, b[1] + 30, b[2] - 12, b[3] - 36, maxWidth, 82);
                res["captureMimeType"] = "image/jpeg";
            }
            catch (Exception ex) { res["captureError"] = ex.GetType().Name + ": " + ex.Message; }
            Overlay.Invoke(delegate
            {
                try { host.Close(); }
                catch { }
                try { host.Dispose(); }
                catch { }
            });
            return res;
        }
    }

    // ------------------------------------------------------------------ //
    // winmm voice recorder
    //   16 kHz / 16-bit / mono PCM -> standard 44-byte RIFF WAV.
    //   RMS silence auto-stop, hard maxSec cap, Esc x2 abort, "Listening..."
    //   overlay while capturing. Never throws: every failure is a result dict.
    // ------------------------------------------------------------------ //
    internal static class Voice
    {
        public const int SampleRate = 16000;
        public const int Channels = 1;
        public const int BitsPerSample = 16;
        public const int BytesPerSecond = SampleRate * Channels * BitsPerSample / 8; // 32000
        const int FrameBytes = Channels * BitsPerSample / 8;                        // 2
        const int ChunkBytes = 3200;   // 100 ms of PCM per waveIn buffer
        const int BufferCount = 12;    // 1.2 s of queue slack
        const double SpeechRms = 0.015; // normalized RMS that counts as "speech"

        public static Dictionary<string, object> Record(Dictionary<string, object> p)
        {
            int maxSec = (int)Json.Num(p, "maxSec", 20);
            int silenceMs = (int)Json.Num(p, "silenceMs", 1500);
            int leadInMs = (int)Json.Num(p, "leadInMs", 6000);
            if (maxSec < 1) maxSec = 1;
            if (maxSec > 300) maxSec = 300;
            if (silenceMs < 200) silenceMs = 200;
            if (leadInMs < 500) leadInMs = 500;

            string outPath = Json.Str(p, "outPath", "");
            if (outPath == null || outPath.Trim().Length == 0)
            {
                outPath = Path.Combine(Path.GetTempPath(),
                    "crossdive-voice-" + Process.GetCurrentProcess().Id + "-"
                    + DateTime.Now.ToString("yyyyMMddHHmmssfff", CultureInfo.InvariantCulture) + ".wav");
            }

            IntPtr hwi = IntPtr.Zero;
            List<IntPtr> dataPtrs = new List<IntPtr>();
            List<IntPtr> hdrPtrs = new List<IntPtr>();
            string[] snap = null;
            bool voiceOverlay = false;
            MemoryStream pcm = new MemoryStream();
            int hdrSize = Marshal.SizeOf(typeof(WAVEHDR));
            double peak = 0;

            try
            {
                try
                {
                    if (Native.waveInGetNumDevs() == 0)
                        return Fail("no_microphone", "waveInGetNumDevs()=0: no capture device; connect a microphone and retry");
                }
                catch (Exception ex)
                {
                    return Fail("no_microphone", "winmm waveIn unavailable: " + ex.GetType().Name + ": " + ex.Message);
                }

                WAVEFORMATEX fmt = new WAVEFORMATEX();
                fmt.wFormatTag = 1; // WAVE_FORMAT_PCM
                fmt.nChannels = (ushort)Channels;
                fmt.nSamplesPerSec = (uint)SampleRate;
                fmt.nAvgBytesPerSec = (uint)BytesPerSecond;
                fmt.nBlockAlign = (ushort)FrameBytes;
                fmt.wBitsPerSample = (ushort)BitsPerSample;
                fmt.cbSize = 0;

                IntPtr h = IntPtr.Zero;
                int open = Native.waveInOpen(out h, Native.WAVE_MAPPER, ref fmt, IntPtr.Zero, IntPtr.Zero, Native.CALLBACK_NULL);
                if (open != Native.MMSYSERR_NOERROR || h == IntPtr.Zero)
                    return Fail("no_microphone", "waveInOpen failed: " + MmText(open)
                        + " (device missing, already in exclusive use, or blocked by privacy settings)");
                hwi = h;

                snap = Overlay.StatusSnapshot();
                try
                {
                    Overlay.ShowRaw("Listening...", "16 kHz mono - pause to finish - Esc x2 to stop");
                    voiceOverlay = true;
                }
                catch { }

                EscWatch.VoiceAbort = false;

                for (int i = 0; i < BufferCount; i++)
                {
                    IntPtr dp = Marshal.AllocHGlobal(ChunkBytes);
                    IntPtr hp = Marshal.AllocHGlobal(hdrSize);
                    dataPtrs.Add(dp);
                    hdrPtrs.Add(hp);
                    Arm(hwi, hp, dp, hdrSize, true);
                }

                int started = Native.waveInStart(hwi);
                if (started != Native.MMSYSERR_NOERROR)
                    return Fail("error", "waveInStart failed: " + MmText(started));

                int startTick = Environment.TickCount;
                int lastVoice = startTick;
                bool spoke = false;
                string reason = null;
                byte[] chunk = new byte[ChunkBytes];

                while (true)
                {
                    int now = Environment.TickCount;
                    int elapsed = unchecked(now - startTick);
                    if (EscWatch.VoiceAbort) { reason = "esc"; break; }

                    for (int i = 0; i < hdrPtrs.Count; i++)
                    {
                        WAVEHDR hdr = (WAVEHDR)Marshal.PtrToStructure(hdrPtrs[i], typeof(WAVEHDR));
                        if ((hdr.dwFlags & Native.WHDR_DONE) == 0) continue;
                        int n = (int)hdr.dwBytesRecorded;
                        if (n > 0)
                        {
                            if (n > ChunkBytes) n = ChunkBytes;
                            Marshal.Copy(dataPtrs[i], chunk, 0, n);
                            pcm.Write(chunk, 0, n);
                            double rms = Rms(chunk, n);
                            if (rms > peak) peak = rms;
                            if (rms >= SpeechRms) { spoke = true; lastVoice = now; }
                        }
                        Arm(hwi, hdrPtrs[i], dataPtrs[i], hdrSize, true);
                    }

                    if (elapsed >= maxSec * 1000) { reason = "max_duration"; break; }
                    if (spoke && unchecked(now - lastVoice) >= silenceMs) { reason = "silence_timeout"; break; }
                    if (!spoke && elapsed >= leadInMs) { reason = "silence_timeout"; break; }
                    Thread.Sleep(10);
                }

                try { Native.waveInStop(hwi); } catch { }
                try { Native.waveInReset(hwi); } catch { }

                // Drain whatever the driver finished after the last poll.
                for (int i = 0; i < hdrPtrs.Count; i++)
                {
                    WAVEHDR hdr = (WAVEHDR)Marshal.PtrToStructure(hdrPtrs[i], typeof(WAVEHDR));
                    if ((hdr.dwFlags & Native.WHDR_DONE) == 0) continue;
                    int n = (int)hdr.dwBytesRecorded;
                    if (n <= 0) continue;
                    if (n > ChunkBytes) n = ChunkBytes;
                    Marshal.Copy(dataPtrs[i], chunk, 0, n);
                    pcm.Write(chunk, 0, n);
                    double rms = Rms(chunk, n);
                    if (rms > peak) peak = rms;
                }

                for (int i = 0; i < hdrPtrs.Count; i++)
                {
                    try { Native.waveInUnprepareHeader(hwi, hdrPtrs[i], hdrSize); } catch { }
                }
                try { Native.waveInClose(hwi); } catch { }
                hwi = IntPtr.Zero;

                byte[] pcmBytes = pcm.ToArray();
                byte[] wav = BuildWav(pcmBytes);
                string dir = Path.GetDirectoryName(outPath);
                if (dir != null && dir.Length > 0) Directory.CreateDirectory(dir);
                File.WriteAllBytes(outPath, wav);

                Dictionary<string, object> res = new Dictionary<string, object>();
                res["ok"] = true;
                res["path"] = outPath;
                res["durationMs"] = (int)(pcmBytes.Length * 1000L / BytesPerSecond);
                res["rmsPeak"] = Math.Round(peak, 4);
                res["reason"] = reason;
                res["bytes"] = wav.Length;
                res["sampleRate"] = SampleRate;
                res["channels"] = Channels;
                res["bitsPerSample"] = BitsPerSample;
                res["format"] = "wav/pcm16";
                res["spoke"] = spoke;
                return res;
            }
            catch (Exception ex)
            {
                return Fail("error", ex.GetType().Name + ": " + ex.Message);
            }
            finally
            {
                if (hwi != IntPtr.Zero)
                {
                    try { Native.waveInStop(hwi); } catch { }
                    try { Native.waveInReset(hwi); } catch { }
                    for (int i = 0; i < hdrPtrs.Count; i++)
                    {
                        try { Native.waveInUnprepareHeader(hwi, hdrPtrs[i], hdrSize); } catch { }
                    }
                    try { Native.waveInClose(hwi); } catch { }
                }
                for (int i = 0; i < hdrPtrs.Count; i++)
                {
                    try { Marshal.FreeHGlobal(hdrPtrs[i]); } catch { }
                    try { Marshal.FreeHGlobal(dataPtrs[i]); } catch { }
                }
                try { pcm.Dispose(); } catch { }
                if (voiceOverlay) { try { Overlay.StatusRestore(snap); } catch { } }
            }
        }

        static void Arm(IntPtr hwi, IntPtr hdrPtr, IntPtr dataPtr, int hdrSize, bool prepare)
        {
            try { Native.waveInUnprepareHeader(hwi, hdrPtr, hdrSize); } catch { }
            WAVEHDR h = new WAVEHDR();
            h.lpData = dataPtr;
            h.dwBufferLength = (uint)ChunkBytes;
            h.dwBytesRecorded = 0;
            h.dwUser = IntPtr.Zero;
            h.dwFlags = 0;
            h.dwLoops = 0;
            h.lpNext = IntPtr.Zero;
            h.lpReserved = IntPtr.Zero;
            Marshal.StructureToPtr(h, hdrPtr, false);
            if (prepare) Native.waveInPrepareHeader(hwi, hdrPtr, hdrSize);
            Native.waveInAddBuffer(hwi, hdrPtr, hdrSize);
        }

        static byte[] BuildWav(byte[] pcm)
        {
            MemoryStream ms = new MemoryStream(44 + pcm.Length);
            BinaryWriter w = new BinaryWriter(ms);
            w.Write(new char[] { 'R', 'I', 'F', 'F' });
            w.Write((int)(36 + pcm.Length));
            w.Write(new char[] { 'W', 'A', 'V', 'E' });
            w.Write(new char[] { 'f', 'm', 't', ' ' });
            w.Write((int)16);
            w.Write((short)1);              // PCM
            w.Write((short)Channels);
            w.Write((int)SampleRate);
            w.Write((int)BytesPerSecond);
            w.Write((short)FrameBytes);
            w.Write((short)BitsPerSample);
            w.Write(new char[] { 'd', 'a', 't', 'a' });
            w.Write((int)pcm.Length);
            w.Write(pcm);
            w.Flush();
            byte[] bytes = ms.ToArray();
            w.Dispose();
            ms.Dispose();
            return bytes;
        }

        static double Rms(byte[] buf, int count)
        {
            int samples = count / 2;
            if (samples <= 0) return 0;
            double sum = 0;
            for (int i = 0; i < samples; i++)
            {
                short s = (short)(buf[i * 2] | (buf[i * 2 + 1] << 8));
                double v = s / 32768.0;
                sum += v * v;
            }
            return Math.Sqrt(sum / samples);
        }

        static string MmText(int code)
        {
            try
            {
                StringBuilder sb = new StringBuilder(256);
                if (Native.waveInGetErrorTextW(code, sb, sb.Capacity) == 0 && sb.Length > 0)
                    return sb.ToString() + " (mmresult=" + code + ")";
            }
            catch { }
            return "mmresult=" + code;
        }

        static Dictionary<string, object> Fail(string code, string message)
        {
            Dictionary<string, object> r = new Dictionary<string, object>();
            r["ok"] = false;
            r["code"] = code;
            r["message"] = message;
            return r;
        }
    }

    public static class WinHelper
    {
        public static void CheckAccessibility() { Engine.CheckAccessibility(); }
        public static int Run(bool once, bool hideConsole, bool noHook)
        {
            return Engine.Run(once, hideConsole, noHook);
        }
    }
}
'@

  Add-Type -TypeDefinition $source -ReferencedAssemblies $refs -Language CSharp -ErrorAction Stop
}

if ($CheckAccessibility) {
  [CrossDive.WinHelper]::CheckAccessibility()
  exit 0
}
$exitCode = [CrossDive.WinHelper]::Run($Once.IsPresent, $HideConsole.IsPresent, $NoHook.IsPresent)
exit $exitCode
