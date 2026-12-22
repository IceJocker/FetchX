$ErrorActionPreference = 'Stop'
$root = Join-Path $env:LOCALAPPDATA 'FetchX\media'
$python = Join-Path $root 'Scripts\python.exe'
if (!(Test-Path $python)) {
    py -3 -m venv $root
    if ($LASTEXITCODE) { throw 'Python 3.10+ is required for video downloads.' }
}
& $python -I -m pip install yt-dlp==2026.12.12 imageio-ffmpeg==0.8.2
if ($LASTEXITCODE) { throw 'Could not install media dependencies.' }
$ffmpeg = Get-ChildItem "$root\Lib\site-packages\imageio_ffmpeg\binaries\ffmpeg*.exe" | Select-Object -First 1
Copy-Item $ffmpeg.FullName "$root\Scripts\ffmpeg.exe" -Force
