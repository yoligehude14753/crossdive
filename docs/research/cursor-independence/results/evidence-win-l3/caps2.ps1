[Console]::OutputEncoding=[Text.Encoding]::UTF8
function S($t){ "`n=== $t ===" }
S "optional-features-specific"
foreach($f in @("Microsoft-Hyper-V-All","Microsoft-Hyper-V","Containers-DisposableClientVM","VirtualMachinePlatform","Microsoft-Windows-Subsystem-Linux","RemoteDesktopServices-RemoteFX")){
  $o = Get-WindowsOptionalFeature -Online -FeatureName $f -ErrorAction SilentlyContinue
  if($o){ "$f = $($o.State)" } else { "$f = <NOT PRESENT>" }
}
S "all-features-matching"
(Get-WindowsOptionalFeature -Online | Where-Object { $_.FeatureName -match "Hyper|Sandbox|Containers|Remote" } | Select-Object FeatureName,State | Format-Table -AutoSize | Out-String)
S "rdp-binaries"
foreach($p in @("$env:SystemRoot\System32\termsrv.dll","$env:SystemRoot\System32\mstsc.exe","$env:SystemRoot\System32\rdpclip.exe","$env:SystemRoot\System32\WindowsSandbox.exe","$env:SystemRoot\System32\vmcompute.exe")){ "$p = " + (Test-Path $p) }
S "rdp-registry"
$ts = Get-ItemProperty "HKLM:\SYSTEM\CurrentControlSet\Control\Terminal Server" -ErrorAction SilentlyContinue
$ts.PSObject.Properties | Where-Object { $_.Name -match "Deny|RDP|TSApp" } | ForEach-Object { "$($_.Name)=$($_.Value)" }
"WinStations\RDP-Tcp exists=" + (Test-Path "HKLM:\SYSTEM\CurrentControlSet\Control\Terminal Server\WinStations\RDP-Tcp")
(Get-ItemProperty "HKLM:\SYSTEM\CurrentControlSet\Control\Terminal Server\WinStations\RDP-Tcp" -ErrorAction SilentlyContinue).PSObject.Properties | Where-Object { $_.Name -match "PortNumber|UserAuthentication|SecurityLayer" } | ForEach-Object { "RDP-Tcp.$($_.Name)=$($_.Value)" }
S "firewall-rdp-rules"
(Get-NetFirewallRule -DisplayGroup "远程桌面" -ErrorAction SilentlyContinue | Select-Object Name,Enabled,Direction | Format-Table -AutoSize | Out-String)
S "pnp-display"
(Get-PnpDevice -Class Display -ErrorAction SilentlyContinue | Select-Object Status,Class,FriendlyName,InstanceId | Format-List | Out-String)
S "pnp-gameviewer"
(Get-PnpDevice -ErrorAction SilentlyContinue | Where-Object { $_.FriendlyName -match "GameViewer|UU|Virtual Display|Idd|Parsec|Sunshine" } | Select-Object Status,Class,FriendlyName,InstanceId | Format-List | Out-String)
S "idd-driver-files"
(Get-ChildItem "$env:SystemRoot\System32\drivers" -Filter "*idd*" -ErrorAction SilentlyContinue | Select-Object Name,Length | Format-Table -AutoSize | Out-String)
S "vbs-hvci"
(Get-CimInstance -ClassName Win32_DeviceGuard -Namespace root\Microsoft\Windows\DeviceGuard -ErrorAction SilentlyContinue | Select-Object VirtualizationBasedSecurityStatus,SecurityServicesRunning,SecurityServicesConfigured | Format-List | Out-String)
S "license"
(cscript //nologo $env:SystemRoot\System32\slmgr.vbs /dlv 2>&1 | Select-Object -First 12 | Out-String)
S "session1-remote-stack"
(Get-Process -IncludeUserName -ErrorAction SilentlyContinue | Where-Object { $_.SessionId -eq 1 -and ($_.ProcessName -match "GameViewer|uu|tailscale|ToDesk|Sunlogin|RustDesk|mstsc") } | Select-Object Id,ProcessName,SessionId,UserName | Format-Table -AutoSize | Out-String)
S "cpu-virt"
(Get-CimInstance Win32_Processor | Select-Object Name,VirtualizationFirmwareEnabled,VMMonitorModeExtensions,SecondLevelAddressTranslationExtensions | Format-List | Out-String)
"hypervisorlaunchtype:"; (bcdedit /enum "{current}" | Select-String "hypervisor")
S "memory"
"{0:N1} GB RAM, {1} logical CPUs" -f ((Get-CimInstance Win32_ComputerSystem).TotalPhysicalMemory/1GB), (Get-CimInstance Win32_Processor).NumberOfLogicalProcessors
