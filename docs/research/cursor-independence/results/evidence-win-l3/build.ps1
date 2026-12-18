$d = "C:\Users\macsmb\AppData\Local\Temp\winl3"
Set-Location $d
$csc = "C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe"
$wpf = "C:\Windows\Microsoft.NET\Framework64\v4.0.30319\WPF"
$args = @("/nologo","/target:exe","/platform:x64","/out:WinL3Lab.exe",
  "/r:System.dll","/r:System.Core.dll","/r:System.Windows.Forms.dll","/r:System.Drawing.dll",
  "/r:$wpf\UIAutomationClient.dll","/r:$wpf\UIAutomationTypes.dll","/r:$wpf\WindowsBase.dll","WinL3Lab.cs")
& $csc $args 2>&1 | Out-String
"exit=$LASTEXITCODE exe=" + (Test-Path "$d\WinL3Lab.exe")
