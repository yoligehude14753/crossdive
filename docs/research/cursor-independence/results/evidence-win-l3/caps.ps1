[Console]::OutputEncoding=[Text.Encoding]::UTF8
function S($t){ "`n=== $t ===" }
S "edition"
Get-ItemProperty "HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion" | Select-Object ProductName,EditionID,DisplayVersion,CurrentBuild,UBR | Format-List
S "rdp-host"
$k = Get-ItemProperty "HKLM:\SYSTEM\CurrentControlSet\Control\Terminal Server" -ErrorAction SilentlyContinue
"fDenyTSConnections=" + $k.fDenyTSConnections
"TermService=" + (Get-Service TermService -ErrorAction SilentlyContinue).Status
"TermService startType=" + (Get-Service TermService -ErrorAction SilentlyContinue).StartType
"rdp-tcp listener: " + ((Get-NetTCPConnection -LocalPort 3389 -ErrorAction SilentlyContinue | Measure-Object).Count) + " conns"
"netstat 3389:"; (netstat -ano | Select-String ":3389") -join "`n"
"RDP listener keys:"; (Get-ChildItem "HKLM:\SYSTEM\CurrentControlSet\Control\Terminal Server\WinStations" -ErrorAction SilentlyContinue | Select-Object -ExpandProperty PSChildName) -join ", "
S "rdp-host-optional-features"
$feat = Get-WindowsOptionalFeature -Online -ErrorAction SilentlyContinue
if($feat){
  "total features=" + $feat.Count
  $feat | Where-Object { $_.FeatureName -match "RemoteDesktop|Hyper-V|Containers|Sandbox|VirtualMachine|WindowsSandbox" } | Select-Object FeatureName,State | Format-Table -AutoSize | Out-String
} else { "Get-WindowsOptionalFeature unavailable" }
S "sandbox"
"WindowsSandbox.exe=" + (Test-Path "$env:SystemRoot\System32\WindowsSandbox.exe")
"Containers-DisposableClientVM feature=" + ((Get-WindowsOptionalFeature -Online -FeatureName Containers-DisposableClientVM -ErrorAction SilentlyContinue).State)
S "hyperv"
(Get-CimInstance Win32_ComputerSystem | Select-Object Manufacturer,Model,HypervisorPresent,NumberOfLogicalProcessors,TotalPhysicalMemory | Format-List | Out-String)
Get-CimInstance Win32_Processor | Select-Object Name,VirtualizationFirmwareEnabled,SecondLevelAddressTranslationExtensions,VMMonitorModeExtensions | Format-List
"bcdedit hypervisorlaunchtype:"; (bcdedit /enum "{current}" 2>&1 | Select-String "hypervisorlaunchtype") -join "`n"
"vmcompute service=" + (Get-Service vmcompute -ErrorAction SilentlyContinue).Status
"VBox/Disk: (Get-CimInstance Win32_LogicalDisk)"; Get-CimInstance Win32_LogicalDisk | Select-Object DeviceID,@{n="FreeGB";e={[math]::Round($_.FreeSpace/1GB,1)}},@{n="SizeGB";e={[math]::Round($_.Size/1GB,1)}} | Format-Table -AutoSize | Out-String
"cpu cores=" + (Get-CimInstance Win32_Processor).NumberOfLogicalProcessors
S "rdp-client"
"mstsc=" + (Test-Path "$env:SystemRoot\System32\mstsc.exe")
S "session1-user"
(Get-CimInstance Win32_ComputerSystem | Select-Object UserName).UserName
S "vm-platform-features(registry)"
(Get-ChildItem "HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Virtualization" -ErrorAction SilentlyContinue | Select-Object -ExpandProperty PSChildName) -join ", "
S "gpu"
Get-CimInstance Win32_VideoController | Select-Object Name,DriverVersion,VideoModeDescription | Format-List
