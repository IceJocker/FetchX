# FetchX Windows Installer Script
$ErrorActionPreference = "Stop"

$appDir = (Resolve-Path "$PSScriptRoot\dist\FetchX-win32-x64").Path
$exePath = Join-Path $appDir "FetchX.exe"

if (-not (Test-Path $exePath)) {
    Write-Error "FetchX.exe not found at $exePath. Please build it first."
    exit 1
}

Write-Host "========================================================" -ForegroundColor Cyan
Write-Host "       Installing FetchX Download Accelerator          " -ForegroundColor Yellow
Write-Host "========================================================" -ForegroundColor Cyan

# 1. Register fetchx:// URL protocol in Current User Registry
Write-Host "1. Registering 'fetchx://' protocol in Windows Registry..." -ForegroundColor Green
$protocolKey = "HKCU:\Software\Classes\fetchx"
New-Item -Path $protocolKey -Force | Out-Null
Set-ItemProperty -Path $protocolKey -Name "(Default)" -Value "URL:FetchX Protocol" -Force
Set-ItemProperty -Path $protocolKey -Name "URL Protocol" -Value "" -Force
$cmdKey = "$protocolKey\shell\open\command"
New-Item -Path $cmdKey -Force | Out-Null
Set-ItemProperty -Path $cmdKey -Name "(Default)" -Value "`"$exePath`" `"%1`"" -Force

# 2. Add to Windows Startup (starts silently in background on PC boot)
Write-Host "2. Adding FetchX to Windows Startup (Auto-Run)..." -ForegroundColor Green
$runKey = "HKCU:\Software\Microsoft\Windows\CurrentVersion\Run"
Set-ItemProperty -Path $runKey -Name "FetchX" -Value "`"$exePath`" --hidden" -Force

# 3. Create Windows Shortcuts
Write-Host "3. Creating Desktop and Start Menu Shortcuts..." -ForegroundColor Green
$WshShell = New-Object -ComObject WScript.Shell

# Desktop Shortcut
$desktopPath = [System.Environment]::GetFolderPath('Desktop')
$desktopLnk = Join-Path $desktopPath "FetchX Accelerator.lnk"
$shortcut = $WshShell.CreateShortcut($desktopLnk)
$shortcut.TargetPath = $exePath
$shortcut.WorkingDirectory = $appDir
$shortcut.Description = "FetchX Pro Download Accelerator"
$shortcut.Save()

# Start Menu Shortcut
$startMenuPath = [System.Environment]::GetFolderPath('Programs')
$startMenuLnk = Join-Path $startMenuPath "FetchX Accelerator.lnk"
$shortcut2 = $WshShell.CreateShortcut($startMenuLnk)
$shortcut2.TargetPath = $exePath
$shortcut2.WorkingDirectory = $appDir
$shortcut2.Description = "FetchX Pro Download Accelerator"
$shortcut2.Save()

# 4. Register the FetchX Native Messaging Bridge for the official IDM browser extension.
#    The bridge replaces IDM's native host (same host name "com.tonec.idm") so the genuine
#    IDM extension hands captured links to FetchX. Original registry values are backed up
#    once and restored by uninstall.ps1.
Write-Host "4. Registering FetchX Native Messaging Bridge (IDM extension -> FetchX)..." -ForegroundColor Green
$nativeHostDir = Join-Path $PSScriptRoot "native_host"
$hostBat = Join-Path $nativeHostDir "host.bat"
$hostJson = Join-Path $nativeHostDir "com.tonec.idm.json"
$backupFile = Join-Path $nativeHostDir "registry_backup.json"

if (-not (Test-Path $hostBat)) {
    Write-Host "   native_host\host.bat not found - skipping bridge registration." -ForegroundColor Yellow
} else {
    $manifest = [ordered]@{
        name            = "com.tonec.idm"
        description     = "FetchX Native Messaging Bridge for IDM Extension"
        type            = "stdio"
        path            = $hostBat
        allowed_origins = @(
            "chrome-extension://ngpampappnmepgilojfohadhhmbhlaek/",
            "chrome-extension://llbjbkhnmlidjebalopleeepgdfgcpec/"
        )
    }
    $manifest | ConvertTo-Json -Depth 4 | Set-Content -Path $hostJson -Encoding UTF8

    $browserHosts = [ordered]@{
        "HKCU:\Software\Google\Chrome\NativeMessagingHosts\com.tonec.idm" = "Chrome"
        "HKCU:\Software\Microsoft\Edge\NativeMessagingHosts\com.tonec.idm" = "Edge"
    }
    if (Test-Path "HKCU:\Software\BraveSoftware\Brave-Browser") {
        $browserHosts["HKCU:\Software\BraveSoftware\Brave-Browser\NativeMessagingHosts\com.tonec.idm"] = "Brave"
    }

    # Back up the original registration (e.g. IDM's own IDMMsgHost.json) only once,
    # so reinstalling FetchX never overwrites the original values.
    if (-not (Test-Path $backupFile)) {
        $backup = [ordered]@{ hosts = [ordered]@{} }
        foreach ($key in $browserHosts.Keys) {
            $existed = Test-Path $key
            $default = $null
            if ($existed) {
                $default = (Get-ItemProperty -Path $key -ErrorAction SilentlyContinue).'(default)'
            }
            $backup.hosts[$key] = [ordered]@{ Existed = $existed; Default = $default }
        }
        $backup | ConvertTo-Json -Depth 5 | Set-Content -Path $backupFile -Encoding UTF8
    }

    foreach ($key in $browserHosts.Keys) {
        New-Item -Path $key -Force | Out-Null
        Set-ItemProperty -Path $key -Name "(Default)" -Value $hostJson -Force
    }
    Write-Host "   Bridge registered for: $($browserHosts.Values -join ', ')" -ForegroundColor White
    Write-Host "   Original values backed up to native_host\registry_backup.json (restored by uninstall)." -ForegroundColor DarkGray
}

# 5. Start FetchX right now
Write-Host "5. Starting FetchX resident accelerator..." -ForegroundColor Green
Stop-Process -Name FetchX -Force -ErrorAction SilentlyContinue
Start-Process -FilePath $exePath

Write-Host "========================================================" -ForegroundColor Cyan
Write-Host "  FetchX Successfully Installed!" -ForegroundColor Green
Write-Host "  - Auto-starts on PC boot in background system tray" -ForegroundColor White
Write-Host "  - Automatically catches and pops up on browser downloads" -ForegroundColor White
Write-Host "========================================================" -ForegroundColor Cyan
