#Requires -Version 5.1
#Requires -RunAsAdministrator
[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'
$state = Join-Path $env:LOCALAPPDATA 'Dama\setup'
$wsl = Join-Path $env:SystemRoot 'System32\wsl.exe'
$taskName = 'Dama-WSL'

function Invoke-Wsl {
    param([string] $Step, [string[]] $Arguments)
    & $wsl @Arguments
    if ($LASTEXITCODE -ne 0) { throw "$Step failed (WSL exit code $LASTEXITCODE)." }
}

function Get-DamaStorage {
    $entry = Get-ChildItem 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Lxss' |
        Where-Object { $_.GetValue('DistributionName') -eq 'Dama' }
    if (-not $entry -or $entry.GetValue('Version') -ne 2) {
        throw 'The Dama WSL 2 distribution was not found for this Windows account.'
    }
    return $entry.GetValue('BasePath').Replace('\\?\', '').TrimEnd('\')
}

function Test-DamaRunning {
    $running = Invoke-Wsl 'Checking running distributions' @('--list', '--running', '--quiet')
    return @(($running -join "`n" -replace "`0", '') -split '\r?\n' | ForEach-Object { $_.Trim() }) -contains 'Dama'
}

function Wait-DamaReady {
    param([datetime] $StartedAt)
    $statusFile = Join-Path $state 'runtime-status.json'
    $deadline = [datetime]::UtcNow.AddSeconds(90)
    do {
        try {
            $status = Get-Content -LiteralPath $statusFile -Raw | ConvertFrom-Json
            if ($status.Ready -and ([datetime]$status.UpdatedAt).ToUniversalTime() -ge $StartedAt) {
                $health = Invoke-RestMethod -Uri 'http://127.0.0.1:3100/api/health' -TimeoutSec 2
                if ($health.ok -eq $true) { return }
            }
        } catch { Write-Verbose 'Waiting for the Dama dashboard and HTTPS.' }
        Start-Sleep -Seconds 2
    } while ([datetime]::UtcNow -lt $deadline)
    throw 'Dama was restarted, but its dashboard and HTTPS did not become ready. Check the setup logs.'
}

$settingsPath = Join-Path $state 'settings.json'
if (-not (Test-Path -LiteralPath (Join-Path $state 'installed'))) { throw 'Finish installing Dama first.' }

# WSL can return -1 after printing valid help. Check the advertised option directly.
$helpOutput = & $wsl --help
$helpExitCode = $LASTEXITCODE
$helpText = $helpOutput -join "`n" -replace "`0", ''
if ($helpExitCode -notin @(0, -1) -or
    ($helpExitCode -eq -1 -and $helpText -notmatch '(?m)^[ \t]*--(?:list|move)\b')) {
    throw "Checking WSL move support failed (WSL exit code $helpExitCode)."
}
if ($helpText -notmatch '(?m)^[ \t]*--move\b') { throw 'This WSL version cannot move distributions. Update WSL and try again.' }

$task = Get-ScheduledTask -TaskName $taskName

$source = Get-DamaStorage
Write-Host "Current Dama WSL folder: $source"
$destination = (Read-Host 'New Dama WSL folder (example: F:\Docker\wsl\Dama, Enter to cancel)').Trim().Trim('"')
if (-not $destination) { return }
if ($destination -notmatch '^[A-Za-z]:\\' -or $destination.Substring(2) -match '[<>:"|?*]') {
    throw 'Enter a full path on a Windows drive.'
}
$destination = [IO.Path]::GetFullPath($destination).TrimEnd('\')
if ($destination.Length -le 2 -or $destination -eq $source -or
    $destination.StartsWith("$source\", [StringComparison]::OrdinalIgnoreCase) -or
    (Test-Path -LiteralPath $destination)) {
    throw 'Choose a new folder outside the current Dama WSL folder.'
}

$lock = [IO.File]::Open((Join-Path $state 'wsl-move.lock'), 'OpenOrCreate', 'ReadWrite', 'None')
try {
    if ((Get-DamaStorage) -ne $source) { throw 'The current storage folder changed. Open the move menu again.' }
    $task = Get-ScheduledTask -TaskName $taskName
    $diskFile = Get-Item -LiteralPath (Join-Path $source 'ext4.vhdx')
    $drive = [IO.DriveInfo]::new([IO.Path]::GetPathRoot($destination))
    $copyCount = if ([IO.Path]::GetPathRoot($source) -eq $drive.Name) { 1 } else { 2 }
    if ($drive.AvailableFreeSpace -lt $copyCount * $diskFile.Length) {
        throw 'Free up space on the destination drive for the Dama disk and its backup.'
    }

    $backupDirectory = Join-Path (Split-Path $destination -Parent) ('Dama-backup-' + [guid]::NewGuid().ToString('N'))
    [IO.Directory]::CreateDirectory($backupDirectory) | Out-Null
    $userSid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    & icacls.exe $backupDirectory /inheritance:r /grant:r "*${userSid}:(OI)(CI)F" '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-544:(OI)(CI)F' | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'Could not protect the Dama backup folder.' }
    $backup = Join-Path $backupDirectory 'Dama.vhdx'
    $restart = $task.State -ne 'Disabled'

    try {
        if ($restart) {
            Disable-ScheduledTask -TaskName $taskName | Out-Null
            if ($task.State -eq 'Running') { Stop-ScheduledTask -TaskName $taskName }
        }
        if (Test-DamaRunning) {
            Invoke-Wsl 'Stopping Dama services' @('-d', 'Dama', '-u', 'root', '--exec', 'systemctl', 'stop',
                'nginx.service', 'dama-worker.service', 'dama.service', 'docker.socket', 'docker.service')
            Invoke-Wsl 'Stopping the Dama distribution' @('--terminate', 'Dama')
        }

        Write-Host "[Dama] Backing up the WSL disk to $backup"
        Invoke-Wsl 'Backing up the Dama distribution' @('--export', 'Dama', $backup, '--vhd')
        if ((Get-Item -LiteralPath $backup).Length -le 0) { throw 'The backup file is empty.' }

        Write-Host "[Dama] Moving the WSL disk to $destination"
        Invoke-Wsl 'Moving the Dama distribution' @('--manage', 'Dama', '--move', $destination)
        if ((Get-DamaStorage) -ne $destination -or
            -not (Test-Path -LiteralPath (Join-Path $destination 'ext4.vhdx') -PathType Leaf)) {
            throw "WSL did not verify the new disk location. The backup is at $backup"
        }
        $settings = Get-Content -LiteralPath $settingsPath -Raw | ConvertFrom-Json
        $settings | Add-Member -NotePropertyName WslDirectory -NotePropertyValue $destination -Force
        $settings | ConvertTo-Json | Set-Content -LiteralPath "$settingsPath.next" -Encoding UTF8
        [IO.File]::Replace("$settingsPath.next", $settingsPath, [NullString]::Value)
    } finally {
        if ($restart) {
            try {
                $startedAt = [datetime]::UtcNow
                Enable-ScheduledTask -TaskName $taskName | Out-Null
                Start-ScheduledTask -TaskName $taskName
            } catch {
                Write-Warning "Could not restart Dama: $($_.Exception.Message)"
                $startedAt = $null
            }
        }
    }

    Write-Host "[Dama] Storage moved to $destination"
    Write-Host "[Dama] Backup retained at $backup"
    if ($startedAt) {
        Write-Host '[Dama] Checking the dashboard and HTTPS'
        Wait-DamaReady $startedAt
        Write-Host '[Dama] Dashboard and HTTPS are ready.'
    }
} finally {
    $lock.Dispose()
}
