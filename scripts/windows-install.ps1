param([string]$Mode)
$ErrorActionPreference = 'Stop'
$exe = (Get-ChildItem release/*Setup*.exe).FullName
Get-FileHash $exe | Format-List
$dest = "$env:LOCALAPPDATA\Programs\TK Replica Studio"
if ($Mode -eq 'original') { $dest = "$env:RUNNER_TEMP\TKStudio" }
if ($Mode -eq 'custom') { $dest = 'D:\TKStudio' }
$binary = "$dest\TK Replica Studio.exe"
$flags = '/S'
if ($Mode -in 'original','custom') { $flags += " /D=$dest" }

function Install-Interactive {
  Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class Wizard {
  [DllImport("user32.dll")] public static extern IntPtr GetDlgItem(IntPtr h, int id);
  [DllImport("user32.dll")] public static extern bool IsWindowEnabled(IntPtr h);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr h, int msg, IntPtr w, IntPtr l);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, System.Text.StringBuilder s, int max);
}
'@
  $p = Start-Process $exe -PassThru
  for ($i=0; $i -lt 90; $i++) {
    Start-Sleep -Seconds 1
    $p.Refresh()
    if ($p.HasExited) { break }
    $btn = [Wizard]::GetDlgItem($p.MainWindowHandle, 1)
    if ([Wizard]::IsWindowEnabled($btn) -and [Wizard]::IsWindowVisible($btn)) {
      $text = [Text.StringBuilder]::new(128)
      [void][Wizard]::GetWindowText($btn,$text,128)
      Write-Host "Wizard: $text"
      [void][Wizard]::PostMessage($btn,0xF5,0,0)
    }
  }
  if (!$p.HasExited -or $p.ExitCode -ne 0) { throw "Wizard failed: $($p.ExitCode)" }
  Start-Sleep -Seconds 4
  Get-Process 'TK Replica Studio' -ErrorAction SilentlyContinue | Stop-Process -Force
  Start-Sleep -Seconds 2
}

for ($round=1; $round -le 2; $round++) {
  if ($Mode -like 'gui*' -and $round -eq 1) {
    Install-Interactive
  } else {
    $p = Start-Process $exe -ArgumentList $flags -Wait -PassThru
    if ($p.ExitCode -ne 0) { throw "Setup failed: $($p.ExitCode)" }
  }
  if (!(Test-Path $binary)) { throw "App missing from $dest" }
  Write-Host "Installed $Mode round $round at $dest"
  $app = Start-Process $binary -ArgumentList '--remote-debugging-port=19515 --disable-gpu' -PassThru -WorkingDirectory $dest
  try {
    Start-Sleep -Seconds 9
    node scripts/windows-smoke.mjs
    if ($LASTEXITCODE) { throw 'Application smoke test failed' }
  } finally {
    Stop-Process -Id $app.Id -ErrorAction SilentlyContinue
    Start-Sleep -Seconds 2
  }
  $uninstaller = (Get-ChildItem "$dest\Uninstall*.exe").FullName
  $u = Start-Process $uninstaller -ArgumentList '/S' -PassThru -Wait
  if ($u.ExitCode -ne 0 -or (Test-Path $binary)) { throw "Uninstall failed: $($u.ExitCode)" }
  Write-Host "Uninstalled $Mode round $round"
}
