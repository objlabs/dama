#Requires -Version 5.1
#Requires -RunAsAdministrator
param([ValidateSet('Menu','Install','Reuse','Fresh','Remove')][string]$Action = 'Menu')
$ErrorActionPreference = 'Stop'
$state = Join-Path $env:LOCALAPPDATA 'Dama\setup'
$freshLog = Join-Path (Split-Path $state -Parent) 'fresh-install.log'
$settingsPath = Join-Path $state 'settings.json'
$installed = Join-Path $state 'installed'
$sourceInstaller = Join-Path $PSScriptRoot 'payload\scripts\install-windows.ps1'
$storageMover = Join-Path $PSScriptRoot 'payload\scripts\move-windows-storage.ps1'
$wsl = Join-Path $env:SystemRoot 'System32\wsl.exe'
$netsh = Join-Path $env:SystemRoot 'System32\netsh.exe'

function Suspend-DamaTasks {
    if (-not (Test-Path -LiteralPath $settingsPath)) { return }
    foreach ($name in @('Dama-Install-Resume','Dama-WSL')) {
        if (Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue) {
            Disable-ScheduledTask -TaskName $name | Out-Null
            Stop-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue
        }
    }
}

function Stop-Dama {
    Suspend-DamaTasks
    if (Test-Path -LiteralPath (Join-Path $state 'distribution-owned')) {
        & $wsl --terminate Dama
    } elseif (Test-Path -LiteralPath $installed) {
        & $wsl --terminate Dama
    }
}

function Install-Dama {
    if (Test-Path -LiteralPath $installed) {
        & $sourceInstaller -RepairStartup
    } elseif (Test-Path -LiteralPath $settingsPath) {
        & $sourceInstaller -Resume
    } else {
        & $sourceInstaller
    }
}

function Remove-DamaIntegration {
    if (Test-Path -LiteralPath $settingsPath) {
        $settings = Get-Content -LiteralPath $settingsPath -Raw | ConvertFrom-Json
        if ($settings.NetworkReserved -and $settings.ListenAddress) {
            foreach ($port in @(80,443)) {
                $rule = "Dama-WSL-TCP-$port"
                if (Get-NetFirewallRule -Name $rule -ErrorAction SilentlyContinue) {
                    & $netsh interface portproxy delete v4tov4 "listenaddress=$($settings.ListenAddress)" "listenport=$port" | Out-Null
                    Remove-NetFirewallRule -Name $rule
                }
            }
        }
        foreach ($name in @('Dama-Install-Resume','Dama-WSL')) {
            if (Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue) {
                Unregister-ScheduledTask -TaskName $name -Confirm:$false
            }
        }
        $settings | Add-Member -NotePropertyName BootTasksRegistered -NotePropertyValue $false -Force
        $settings | Add-Member -NotePropertyName NetworkReserved -NotePropertyValue $false -Force
        $settings | ConvertTo-Json | Set-Content -LiteralPath $settingsPath -Encoding UTF8
    }
}

function Write-FreshLog {
    param([string] $Message)
    Add-Content -LiteralPath $freshLog -Value "[$([DateTime]::Now.ToString('o'))] $Message" -Encoding UTF8
}

function Invoke-FreshWsl {
    param([string] $Step, [string[]] $Arguments)
    # Windows PowerShell can turn redirected native stderr into a nonterminating error.
    $ErrorActionPreference = 'Continue'
    $output = @(& $wsl @Arguments 2>&1)
    $exitCode = $LASTEXITCODE
    $message = ($output -join "`n" -replace "`0", '').Trim()
    Write-FreshLog "$Step (WSL exit code $exitCode). $message"
    return @{ ExitCode = $exitCode; Message = $message }
}

function Test-FreshDamaRunning {
    $result = Invoke-FreshWsl 'Checking running distributions' @('--list', '--running', '--quiet')
    if ($result.ExitCode -ne 0) { throw "Could not check the Dama WSL state. $($result.Message)" }
    return @(($result.Message -split '\r?\n') | ForEach-Object { $_.Trim() }) -contains 'Dama'
}

function Test-VhdBackup {
    param([string] $Path)
    if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) { return $false }
    $stream = [IO.File]::OpenRead($Path)
    try {
        $signature = [byte[]]::new(8)
        return ($stream.Read($signature, 0, $signature.Length) -eq $signature.Length) -and
            ([Text.Encoding]::ASCII.GetString($signature) -ceq 'vhdxfile')
    } finally {
        $stream.Dispose()
    }
}

function Backup-AndRemoveDamaStorage {
    $backupRecord = Join-Path $state 'fresh-backup.txt'
    $entry = Get-ChildItem 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Lxss' |
        Where-Object { $_.GetValue('DistributionName') -eq 'Dama' }
    if (-not $entry) {
        if (Test-Path -LiteralPath $backupRecord) {
            $disk = (Get-Content -LiteralPath $backupRecord -Raw).Trim()
            if (Test-VhdBackup $disk) { return (Split-Path $disk -Parent) }
        }
        throw 'The existing Dama WSL distribution was not found.'
    }
    if ($entry.GetValue('Version') -ne 2) { throw 'The existing Dama distribution must use WSL 2.' }
    $basePath = $entry.GetValue('BasePath').Replace('\\?\', '').TrimEnd('\')
    $location = (Read-Host "Backup folder (Enter for $env:LOCALAPPDATA\Dama)").Trim().Trim('"')
    if (-not $location) { $location = Split-Path $state -Parent }
    if ($location -notmatch '^[A-Za-z]:\\' -or $location.Substring(2) -match '[<>:"|?*]') {
        throw 'Enter a full Windows drive path for the backup.'
    }
    $location = [IO.Path]::GetFullPath($location)
    foreach ($protectedPath in @($state, $basePath)) {
        if ($location -eq $protectedPath -or $location.StartsWith("$protectedPath\", [StringComparison]::OrdinalIgnoreCase)) {
            throw 'Choose a backup folder outside the existing Dama setup and WSL storage folders.'
        }
    }
    $sourceDisk = Get-Item -LiteralPath (Join-Path $basePath 'ext4.vhdx')
    $drive = [IO.DriveInfo]::new([IO.Path]::GetPathRoot($location))
    if ($drive.AvailableFreeSpace -lt $sourceDisk.Length) { throw 'The backup drive does not have enough free space.' }
    $backup = Join-Path $location ('Dama-backup-' + [guid]::NewGuid().ToString('N'))
    [IO.Directory]::CreateDirectory($backup) | Out-Null
    $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    & icacls.exe $backup /inheritance:r /grant:r "*${sid}:(OI)(CI)F" '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-544:(OI)(CI)F' | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'Could not protect the backup folder.' }
    Copy-Item -LiteralPath $settingsPath -Destination (Join-Path $backup 'settings.json')
    $inputs = Join-Path $state 'inputs'
    if (Test-Path -LiteralPath $inputs) { Copy-Item -LiteralPath $inputs -Recurse -Destination $backup }

    if (Test-FreshDamaRunning) {
        $stop = Invoke-FreshWsl 'Stopping Dama services' @('-d', 'Dama', '-u', 'root', '--exec', 'systemctl', 'stop',
            'nginx.service', 'dama-worker.service', 'dama.service', 'docker.socket', 'docker.service')
        if ($stop.ExitCode -ne 0 -and (Test-FreshDamaRunning)) { throw "Could not stop Dama before backup. $($stop.Message)" }
        if (Test-FreshDamaRunning) {
            $stop = Invoke-FreshWsl 'Terminating Dama' @('--terminate', 'Dama')
            if ($stop.ExitCode -ne 0 -and (Test-FreshDamaRunning)) { throw "Could not shut down Dama. $($stop.Message)" }
        }
    }
    $disk = Join-Path $backup 'Dama.vhdx'
    Write-Host "[Dama] Backing up the existing WSL disk to $disk"
    Write-FreshLog "Backup destination is $disk"
    $export = Invoke-FreshWsl 'Exporting WSL disk' @('--export', 'Dama', $disk, '--vhd')
    if ($export.ExitCode -ne 0 -and $export.Message -match 'ERROR_(SHARING|LOCK)_VIOLATION|0x800700(20|21)') {
        Write-FreshLog 'Retrying export after a temporary disk lock.'
        Start-Sleep -Seconds 3
        $export = Invoke-FreshWsl 'Retrying WSL disk export' @('--export', 'Dama', $disk, '--vhd')
    }
    if ($export.ExitCode -ne 0 -or -not (Test-VhdBackup $disk)) {
        throw "WSL did not create a valid backup at $disk. The existing installation has been kept. $($export.Message)"
    }
    Set-Content -LiteralPath $backupRecord -Value $disk -Encoding UTF8
    $remove = Invoke-FreshWsl 'Removing backed-up Dama distribution' @('--unregister', 'Dama')
    if ($remove.ExitCode -ne 0) { throw "WSL could not remove the old registration. Backup: $disk. $($remove.Message)" }
    return $backup
}

if ($Action -eq 'Install') { Install-Dama; return }
if ($Action -eq 'Reuse' -or $Action -eq 'Fresh') {
    if (-not (Test-Path -LiteralPath $installed) -or -not (Test-Path -LiteralPath (Join-Path $state 'distribution-owned'))) {
        throw 'No completed Dama installation owned by this Windows account was found.'
    }
    $lock = [IO.File]::Open((Join-Path $state 'wsl-move.lock'), 'OpenOrCreate', 'ReadWrite', 'None')
    $task = Get-ScheduledTask -TaskName 'Dama-WSL' -ErrorAction SilentlyContinue
    $restoreTask = $task -and $task.State -ne 'Disabled'
    $phase = 'Suspending Dama startup tasks'
    try {
        if ($Action -eq 'Fresh') { Write-FreshLog 'Starting fresh installation.' }
        Suspend-DamaTasks
        if ($Action -eq 'Reuse') {
            & $sourceInstaller -Resume -Reinstall
        } else {
            $phase = 'Backing up and removing the previous WSL distribution'
            $backup = Backup-AndRemoveDamaStorage
            $restoreTask = $false
            $phase = 'Archiving previous Windows setup'
            Remove-DamaIntegration
            $lock.Dispose()
            $archive = Join-Path (Split-Path $state -Parent) ('setup-backup-' + [guid]::NewGuid().ToString('N'))
            Move-Item -LiteralPath $state -Destination $archive
            Write-Host "[Dama] The previous data is backed up at $backup"
            Write-FreshLog "Previous installation backed up at $backup. Starting a new setup."
            $phase = 'Installing a new WSL distribution'
            & $sourceInstaller
        }
        $restoreTask = $false
    } catch {
        if ($Action -eq 'Fresh') {
            Write-FreshLog "$phase failed. $($_.Exception.Message)"
            Write-Host "[Dama] Fresh installation log: $freshLog"
        }
        throw
    } finally {
        $lock.Dispose()
        if ($restoreTask -and (Get-ScheduledTask -TaskName 'Dama-WSL' -ErrorAction SilentlyContinue)) {
            Enable-ScheduledTask -TaskName 'Dama-WSL' | Out-Null
            Start-ScheduledTask -TaskName 'Dama-WSL'
        }
    }
    return
}
if ($Action -eq 'Remove') {
    Stop-Dama
    Remove-DamaIntegration
    return
}

do {
    $task = Get-ScheduledTask -TaskName 'Dama-WSL' -ErrorAction SilentlyContinue
    $status = if ($task) { $task.State } else { 'Not registered' }
    Write-Host "`nDama boot task: $status"
    try {
        $health = Invoke-RestMethod -Uri 'http://127.0.0.1:3100/api/health' -TimeoutSec 2
        if ($health.ok -eq $true) { Write-Host 'Dashboard is responding.' }
    } catch { Write-Host 'Dashboard is stopped or starting.' }
    $runtime = Join-Path $state 'runtime-status.json'
    if (Test-Path -LiteralPath $runtime) {
        $runtimeStatus = Get-Content -LiteralPath $runtime -Raw | ConvertFrom-Json
        Write-Host "$($runtimeStatus.Message) ($($runtimeStatus.UpdatedAt))"
    }
    Write-Host '1. Open dashboard and settings'
    Write-Host '2. Start Dama and enable startup'
    Write-Host '3. Stop Dama and disable startup'
    Write-Host '4. Repair or resume installation'
    Write-Host '5. Open setup logs'
    Write-Host '6. Move Dama storage to another folder'
    Write-Host '0. Exit'
    $choice = Read-Host 'Choose an option'
    switch ($choice) {
        '1' { Start-Process 'http://127.0.0.1:3100/' }
        '2' {
            if ($task -and (Test-Path -LiteralPath $installed)) {
                Enable-ScheduledTask -TaskName 'Dama-WSL' | Out-Null
                Start-ScheduledTask -TaskName 'Dama-WSL'
            } else { Install-Dama }
        }
        '3' { Stop-Dama }
        '4' { Install-Dama }
        '5' { if (Test-Path -LiteralPath $state) { Invoke-Item -LiteralPath $state } }
        '6' {
            try { & $storageMover }
            catch { Write-Warning $_.Exception.Message }
        }
    }
} while ($choice -ne '0')
