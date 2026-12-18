[Console]::OutputEncoding=[Text.Encoding]::UTF8
"=== gameviewer display driver ==="
Get-PnpDeviceProperty -InstanceId "ROOT\DISPLAY\0000" -ErrorAction SilentlyContinue | Where-Object { $_.KeyName -match "DriverInfPath|Service|DriverVersion|DriverDate|Manufacturer|DeviceDesc" } | Select-Object KeyName,Data | Format-Table -AutoSize | Out-String
"inf:"; (Get-PnpDeviceProperty -InstanceId "ROOT\DISPLAY\0000" -KeyName "DEVPKEY_Device_DriverInfPath" -ErrorAction SilentlyContinue).Data
"service:"; (Get-PnpDeviceProperty -InstanceId "ROOT\DISPLAY\0000" -KeyName "DEVPKEY_Device_Service" -ErrorAction SilentlyContinue).Data
"=== installed inf (oem*.inf) matching gameviewer/idd ==="
Select-String -Path "$env:SystemRoot\INF\oem*.inf" -Pattern "GameViewer|IddCx|Indirect Display" -List -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Path
"=== sessions (quser) ==="
(quser 2>&1 | Out-String)
"=== rdp settings page / licensing hints ==="
"RemoteDesktop settings page key=" + (Test-Path "HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\CapabilityAccessManager\ConsentStore\remote_desktop")
"RDP host licensing: termsrv present, product edition=CoreCountrySpecific"
"=== display monitors (machine-wide, may fail in session0) ==="
(Get-CimInstance Win32_DesktopMonitor -ErrorAction SilentlyContinue | Select-Object Name,ScreenWidth,ScreenHeight,Status | Format-Table -AutoSize | Out-String)
