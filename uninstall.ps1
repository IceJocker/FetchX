# FetchX Uninstaller Script
$nativeHostDir = Join-Path $PSScriptRoot "native_host"
$backupFile = Join-Path $nativeHostDir "registry_backup.json"
$hostKeys = @(
    "HKCU:\Software\Google\Chrome\NativeMessagingHosts\com.tonec.idm",
    "HKCU:\Software\Microsoft\Edge\NativeMessagingHosts\com.tonec.idm",
    "HKCU:\Software\BraveSoftware\Brave-Browser\NativeMessagingHosts\com.tonec.idm"
)

Write-Host "Restoring browser native-messaging registration..." -ForegroundColor Yellow
if (Test-Path $backupFile) {
    try {
        $backup = Get-Content $backupFile -Raw | ConvertFrom-Json
        foreach ($prop in $backup.hosts.PSObject.Properties) {
            $key = $prop.Name
            $entry = $prop.Value
            if ($entry.Existed -and $entry.Default) {
                New-Item -Path $key -Force | Out-Null
                Set-ItemProperty -Path $key -Name "(Default)" -Value $entry.Default -Force
                Write-Host "   Restored: $key -> $($entry.Default)" -ForegroundColor Gray
            } else {
                Remove-Item -Path $key -Force -ErrorAction SilentlyContinue
            }
        }
        Remove-Item -Path $backupFile -Force -ErrorAction SilentlyContinue
    } catch {
        Write-Host "   Could not restore backup: $($_.Exception.Message)" -ForegroundColor Red
    }
} else {
    # No backup: only remove registrations that currently point at FetchX
    foreach ($key in $hostKeys) {
        if (Test-Path $key) {
            $current = (Get-ItemProperty -Path $key -ErrorAction SilentlyContinue).'(default)'
            if ($current -and ($current -like "*FetchX*")) {
                Remove-Item -Path $key -Force -ErrorAction SilentlyContinue
                Write-Host "   Removed FetchX bridge key: $key" -ForegroundColor Gray
            }
        }
    }
}

Write-Host "Removing FetchX from Windows Startup..." -ForegroundColor Yellow
Remove-ItemProperty -Path "HKCU:\Software\Microsoft\Windows\CurrentVersion\Run" -Name "FetchX" -ErrorAction SilentlyContinue

Write-Host "Removing 'fetchx://' protocol..." -ForegroundColor Yellow
Remove-Item -Path "HKCU:\Software\Classes\fetchx" -Recurse -Force -ErrorAction SilentlyContinue

Write-Host "Removing Desktop and Start Menu Shortcuts..." -ForegroundColor Yellow
$desktopPath = [System.Environment]::GetFolderPath('Desktop')
Remove-Item -Path (Join-Path $desktopPath "FetchX Accelerator.lnk") -Force -ErrorAction SilentlyContinue
$startMenuPath = [System.Environment]::GetFolderPath('Programs')
Remove-Item -Path (Join-Path $startMenuPath "FetchX Accelerator.lnk") -Force -ErrorAction SilentlyContinue

Write-Host "Stopping FetchX..." -ForegroundColor Yellow
Stop-Process -Name FetchX -Force -ErrorAction SilentlyContinue

Write-Host "FetchX uninstalled from system." -ForegroundColor Green
