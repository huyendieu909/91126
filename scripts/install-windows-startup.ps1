param(
  [switch]$Uninstall
)

$ErrorActionPreference = "Stop"
$TaskName = "FolderSyncDesktopAgent"

if ($Uninstall) {
  Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false -ErrorAction SilentlyContinue
  Write-Host "Removed Windows Scheduled Task: $TaskName"
  exit 0
}

$RepoDir = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$NodeBin = (Get-Command node -ErrorAction Stop).Source
$EntryJs = Join-Path $RepoDir "packages\desktop-agent\dist\index.js"

if (-not (Test-Path $EntryJs)) {
  Write-Host "Building monorepo before registering Scheduled Task..."
  Push-Location $RepoDir
  try {
    pnpm build
  } finally {
    Pop-Location
  }
}

$Action = New-ScheduledTaskAction -Execute $NodeBin -Argument "`"$EntryJs`"" -WorkingDirectory $RepoDir
$Trigger = New-ScheduledTaskTrigger -AtLogOn
$Settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable

Register-ScheduledTask -TaskName $TaskName -Action $Action -Trigger $Trigger -Settings $Settings -Force | Out-Null
Start-ScheduledTask -TaskName $TaskName

Write-Host "Installed and started Windows Scheduled Task: $TaskName"
