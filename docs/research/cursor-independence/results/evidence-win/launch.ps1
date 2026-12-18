param(
  [int]$SessionId = 1,
  [string]$Payload = 'C:\cd\payload.ps1',
  [string]$LogDir  = 'C:\cd\out'
)
$ErrorActionPreference = 'Continue'
$ProgressPreference    = 'SilentlyContinue'
New-Item -ItemType Directory -Force -Path $LogDir | Out-Null
$Log = Join-Path $LogDir 'launcher.log'
function WLog([string]$m) {
  $line = "[{0}] {1}" -f (Get-Date -Format 'HH:mm:ss.fff'), $m
  try { Add-Content -LiteralPath $Log -Value $line -Encoding UTF8 } catch {}
  Write-Host $line
}
WLog "launcher start pid=$PID user=$([Security.Principal.WindowsIdentity]::GetCurrent().Name) session=$([System.Diagnostics.Process]::GetCurrentProcess().SessionId) payload=$Payload"

$cs = @'
using System;
using System.Runtime.InteropServices;

public static class CdLaunch {
  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)]
  public struct STARTUPINFO {
    public int cb;
    public string lpReserved;
    public string lpDesktop;
    public string lpTitle;
    public int dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute, dwFlags;
    public short wShowWindow, cbReserved2;
    public IntPtr lpReserved2, hStdInput, hStdOutput, hStdError;
  }
  [StructLayout(LayoutKind.Sequential)]
  public struct PROCESS_INFORMATION { public IntPtr hProcess, hThread; public int dwProcessId, dwThreadId; }
  [StructLayout(LayoutKind.Sequential, Pack=1)]
  struct TOKEN_PRIVILEGES { public int PrivilegeCount; public long Luid; public int Attributes; }

  [DllImport("kernel32.dll")] static extern IntPtr GetCurrentProcess();
  [DllImport("kernel32.dll", SetLastError=true)] public static extern bool CloseHandle(IntPtr h);
  [DllImport("advapi32.dll", SetLastError=true, CharSet=CharSet.Unicode)]
  static extern bool OpenProcessToken(IntPtr h, uint acc, out IntPtr tok);
  [DllImport("advapi32.dll", SetLastError=true, CharSet=CharSet.Unicode)]
  static extern bool LookupPrivilegeValue(string host, string name, out long luid);
  [DllImport("advapi32.dll", SetLastError=true)]
  static extern bool AdjustTokenPrivileges(IntPtr tok, bool disableAll, ref TOKEN_PRIVILEGES st, int len, IntPtr prev, IntPtr retLen);

  [DllImport("wtsapi32.dll", SetLastError=true)]
  public static extern bool WTSQueryUserToken(int sessionId, out IntPtr phToken);
  [DllImport("advapi32.dll", SetLastError=true)]
  public static extern bool DuplicateTokenEx(IntPtr existing, uint desiredAccess, IntPtr attrs,
      int impLevel, int tokenType, out IntPtr newToken);
  [DllImport("advapi32.dll", SetLastError=true)]
  public static extern bool SetTokenInformation(IntPtr tok, int cls, ref int info, int len);
  [DllImport("userenv.dll", SetLastError=true)]
  public static extern bool CreateEnvironmentBlock(out IntPtr env, IntPtr tok, bool inherit);
  [DllImport("userenv.dll", SetLastError=true)]
  public static extern bool DestroyEnvironmentBlock(IntPtr env);
  [DllImport("advapi32.dll", SetLastError=true, CharSet=CharSet.Unicode)]
  public static extern bool CreateProcessAsUser(IntPtr tok, string app, string cmdline,
      IntPtr pa, IntPtr ta, bool inheritHandles, uint flags, IntPtr env, string cwd,
      ref STARTUPINFO si, out PROCESS_INFORMATION pi);

  public static string EnablePriv(string name) {
    IntPtr tok;
    if (!OpenProcessToken(GetCurrentProcess(), 0x28, out tok)) return "OpenProcessToken err=" + Marshal.GetLastWin32Error();
    long luid;
    if (!LookupPrivilegeValue(null, name, out luid)) { int e = Marshal.GetLastWin32Error(); CloseHandle(tok); return "LookupPrivilegeValue err=" + e; }
    TOKEN_PRIVILEGES tp = new TOKEN_PRIVILEGES();
    tp.PrivilegeCount = 1; tp.Luid = luid; tp.Attributes = 2; // SE_PRIVILEGE_ENABLED
    bool ok = AdjustTokenPrivileges(tok, false, ref tp, 0, IntPtr.Zero, IntPtr.Zero);
    int err = Marshal.GetLastWin32Error();
    CloseHandle(tok);
    return ok && err == 0 ? "ok" : ("ok=" + ok + " err=" + err);
  }

  public static string Spawn(int sessionId, string payloadExe, string payloadArgs, out int pid) {
    pid = 0;
    string log = "";
    log += "EnableSeTcbPrivilege=" + EnablePriv("SeTcbPrivilege") + "; ";
    log += "EnableSeAssignPrimaryTokenPrivilege=" + EnablePriv("SeAssignPrimaryTokenPrivilege") + "; ";
    log += "EnableSeIncreaseQuotaPrivilege=" + EnablePriv("SeIncreaseQuotaPrivilege") + "; ";

    IntPtr userTok;
    if (!WTSQueryUserToken(sessionId, out userTok)) {
      int e = Marshal.GetLastWin32Error();
      return log + "FAIL WTSQueryUserToken err=" + e;
    }
    log += "WTSQueryUserToken=ok; ";
    IntPtr primary;
    // TOKEN_ALL_ACCESS = 0xF01FF, SecurityImpersonation=2, TokenPrimary=1
    if (!DuplicateTokenEx(userTok, 0xF01FF, IntPtr.Zero, 2, 1, out primary)) {
      int e = Marshal.GetLastWin32Error();
      CloseHandle(userTok);
      return log + "FAIL DuplicateTokenEx err=" + e;
    }
    log += "DuplicateTokenEx=ok; ";
    int sid = sessionId; // TokenSessionId = 12
    if (!SetTokenInformation(primary, 12, ref sid, 4)) {
      int e = Marshal.GetLastWin32Error();
      log += "SetTokenInformation(TokenSessionId) FAIL err=" + e + "; (continuing) ";
    } else { log += "SetTokenInformation(TokenSessionId=" + sid + ")=ok; "; }

    IntPtr env = IntPtr.Zero;
    string envBlob = "";
    if (CreateEnvironmentBlock(out env, primary, false)) {
      envBlob = Marshal.PtrToStringUni(env);
      log += "CreateEnvironmentBlock=ok(" + envBlob.Length + " chars); ";
    } else { log += "CreateEnvironmentBlock FAIL err=" + Marshal.GetLastWin32Error() + "; (continuing) "; }

    STARTUPINFO si = new STARTUPINFO();
    si.cb = Marshal.SizeOf(typeof(STARTUPINFO));
    si.lpDesktop = "winsta0\\default";
    PROCESS_INFORMATION pi;
    // CREATE_UNICODE_ENVIRONMENT 0x400 | CREATE_NEW_PROCESS_GROUP 0x200 | CREATE_NO_WINDOW 0x8000000
    uint flags = 0x00000400 | 0x00000200 | 0x08000000;
    bool ok = CreateProcessAsUser(primary, payloadExe, payloadExe + " " + payloadArgs,
        IntPtr.Zero, IntPtr.Zero, false, flags, env, @"C:\cd", ref si, out pi);
    int err2 = Marshal.GetLastWin32Error();
    if (!ok) {
      CloseHandle(primary); CloseHandle(userTok);
      if (env != IntPtr.Zero) DestroyEnvironmentBlock(env);
      return log + "FAIL CreateProcessAsUser err=" + err2;
    }
    pid = pi.dwProcessId;
    log += "CreateProcessAsUser=ok pid=" + pi.dwProcessId + " tid=" + pi.dwThreadId + "; ";
    CloseHandle(pi.hThread); CloseHandle(pi.hProcess);
    CloseHandle(primary); CloseHandle(userTok);
    if (env != IntPtr.Zero) DestroyEnvironmentBlock(env);
    string head = envBlob; int z = head.IndexOf('\0'); if (z > 0) head = head.Substring(0, z);
    return log + "ENV_HEAD=" + head;
  }
}
'@
try {
  Add-Type -TypeDefinition $cs -Language CSharp -ErrorAction Stop
  WLog "Add-Type ok"
} catch {
  WLog "Add-Type FAILED: $($_.Exception.Message)"
  WLog ($_.Exception.InnerException | Out-String)
  exit 1
}

$psi = New-Object System.Diagnostics.ProcessStartInfo
$psi.FileName = "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe"
$argsLine = "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$Payload`""
WLog "spawning: $($psi.FileName) $argsLine in session $SessionId via winsta0\default"
$pid2 = 0
$res = [CdLaunch]::Spawn($SessionId, $psi.FileName, $argsLine, [ref]$pid2)
WLog "result: $res"
WLog "child_pid=$pid2"
Start-Sleep -Milliseconds 700
if ($pid2 -ne 0) {
  try {
    $p = Get-Process -Id $pid2 -ErrorAction Stop
    WLog "child alive session=$($p.SessionId) name=$($p.ProcessName)"
  } catch {
    WLog "child pid $pid2 not found (may have exited fast) err=$($_.Exception.Message)"
  }
}
WLog "launcher done"
