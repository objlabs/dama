# Run with pwsh -NoProfile -File test/windows-installer.test.ps1.
# Windows commands are substituted so this test never changes host configuration.
$ErrorActionPreference = 'Stop'
$repository = Split-Path $PSScriptRoot -Parent
$fixture = Join-Path ([IO.Path]::GetTempPath()) ('dama-boot-test-' + [guid]::NewGuid())
$originalLocal = $env:LOCALAPPDATA
$originalRoot = $env:SystemRoot
$originalCommands = $env:DAMA_TEST_COMMANDS
$global:DamaTestEvents = [Collections.Generic.List[string]]::new()
$global:DamaTestPendingReboot = $true
$global:DamaTestFailWsl = $false
$global:DamaTestWslHelpExitCode = 0
$global:DamaTestWslHelp = '    --list <Options...>', '            --move <Location>'
$global:DamaTestRegistered = $false
$global:DamaTestDistroStopped = $false
$global:DamaTestTerminateRace = $false
$global:DamaTestKeepRunning = $false
$global:DamaTestSharingViolation = $false
$global:DamaTestMoveSharingViolation = $false
$global:DamaTestInvalidBackup = $false
$global:DamaTestConflict = $false
$global:DamaTestPasswordPrompts = 0
$global:DamaTestSessionId = 0
$global:DamaTestRuntime = $false
$global:DamaTestReadyPolls = 0
$global:DamaTestErrorPolls = 0
$global:DamaTestIpCalls = 0
$global:DamaTestProxyFailure = $true

function Get-CimInstance {
    param($ClassName)
    switch ($ClassName) {
        Win32_OperatingSystem { @{ BuildNumber = '19045'; LastBootUpTime = [DateTime]::Today } }
        Win32_Processor { @{ VirtualizationFirmwareEnabled = $true; Architecture = 9 } }
        Win32_ComputerSystem { @{ HypervisorPresent = $true } }
    }
}
function Get-WindowsOptionalFeature {
    param([switch]$Online, $FeatureName)
    @{ State = $(if ($global:DamaTestPendingReboot) { 'EnablePending' } else { 'Enabled' }) }
}
function New-ScheduledTaskAction { param($Execute,$Argument) @{ Execute=$Execute; Argument=$Argument } }
function New-ScheduledTaskTrigger {
    param([switch]$AtStartup)
    if (-not $AtStartup) { throw 'Boot recovery must use a startup trigger.' }
    @{ Startup=$true }
}
function New-ScheduledTaskPrincipal {
    param($UserId,$LogonType,$RunLevel)
    if ($LogonType -ne 'Password' -or $RunLevel -ne 'Highest') { throw 'Task requires password batch logon and elevation.' }
    @{ User=$UserId; LogonType=$LogonType }
}
function New-ScheduledTaskSettingsSet {
    param([switch]$StartWhenAvailable,[switch]$AllowStartIfOnBatteries,[switch]$DontStopIfGoingOnBatteries,$ExecutionTimeLimit,$RestartCount,$RestartInterval,$MultipleInstances)
    if ($ExecutionTimeLimit -ne [TimeSpan]::Zero -or $MultipleInstances -ne 'IgnoreNew') { throw 'Unexpected runtime lifecycle.' }
    @{}
}
function New-ScheduledTask {
    param($Action,$Trigger,$Principal,$Settings)
    if ($Action.Argument -notmatch '-NonInteractive') { throw 'Boot action must be noninteractive.' }
    @{ Action=$Action; Trigger=$Trigger; Principal=$Principal }
}
function Register-ScheduledTask {
    param($TaskName,$InputObject,$User,$Password,[switch]$Force)
    if ($User -ne 'DamaTest' -or $Password -ne 'synthetic-test-password') { throw 'Credentials were not supplied for batch logon.' }
    $global:DamaTestEvents.Add("register $TaskName")
}
function Start-ScheduledTask {
    param($TaskName)
    $global:DamaTestEvents.Add("start $TaskName")
    if ($TaskName -eq 'Dama-WSL') {
        @{ Ready=$true; SessionId=$global:DamaTestSessionId; UpdatedAt=[DateTime]::UtcNow.ToString('o'); WindowsBootTime=[DateTime]::Today.ToUniversalTime().ToString('o') } | ConvertTo-Json |
            Set-Content (Join-Path $env:LOCALAPPDATA 'Dama/setup/runtime-status.json')
    }
}
function Unregister-ScheduledTask { param($TaskName,[switch]$Confirm) $global:DamaTestEvents.Add("remove $TaskName") }
function Stop-ScheduledTask { param($TaskName,$ErrorAction) $global:DamaTestEvents.Add("stop $TaskName") }
function Get-ScheduledTask { param($TaskName) @{ State = 'Running' } }
function Disable-ScheduledTask { param($TaskName) $global:DamaTestEvents.Add("disable $TaskName") }
function Enable-ScheduledTask { param($TaskName) $global:DamaTestEvents.Add("enable $TaskName") }
function Start-Transcript { param($Path,[switch]$Append) }
function Stop-Transcript {}
function Start-Sleep {
    param($Seconds)
    if ($global:DamaTestRuntime) {
        if ($Seconds -eq 30) {
            $global:DamaTestReadyPolls++
            if ($global:DamaTestReadyPolls -ge 2) { throw 'end-runtime-test' }
        } else {
            $global:DamaTestErrorPolls++
            if ($global:DamaTestErrorPolls -ge 2) { throw 'end-runtime-test' }
        }
    }
}
function Invoke-RestMethod { param($Uri,$TimeoutSec) @{ok=$true} }
function Get-NetTCPConnection {
    param($LocalPort,$State,$ErrorAction)
    if ($global:DamaTestConflict) { @{LocalAddress='0.0.0.0'} }
}
function Get-NetFirewallRule { param($Name,$ErrorAction) }
function Get-ItemProperty { param($Path,$Name,$ErrorAction) }
function icacls.exe { $global:LASTEXITCODE=0 }
function Read-Host {
    param($Prompt,[switch]$AsSecureString)
    if ($Prompt -like 'New Dama WSL folder*') { return $global:DamaTestMoveDestination }
    if (-not $AsSecureString) { throw 'Unexpected interactive prompt during setup.' }
    $global:DamaTestPasswordPrompts++
    ConvertTo-SecureString 'synthetic-test-password' -AsPlainText -Force
}
function Get-ChildItem {
    if ($args[0] -eq 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Lxss') {
        $entry = [pscustomobject]@{}
        $entry | Add-Member ScriptMethod GetValue {
            param($Name)
            switch ($Name) {
                DistributionName { 'Dama' }
                Version { 2 }
                BasePath { $global:DamaTestMoveSource }
            }
        }
        return $entry
    }
    Microsoft.PowerShell.Management\Get-ChildItem @args
}
function Invoke-WebRequest {
    param([switch]$UseBasicParsing,$Uri,$OutFile)
    if ($OutFile) { [IO.File]::WriteAllText($OutFile, 'fake image'); return }
    $sha = [Security.Cryptography.SHA256]::Create()
    try {
        $hash = [BitConverter]::ToString($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes('fake image'))).Replace('-','').ToLowerInvariant()
        # The official endpoint returns bytes, including on PowerShell 7.
        @{ Content = [Text.Encoding]::UTF8.GetBytes("$hash *ubuntu-noble-wsl-amd64-wsl.rootfs.tar.gz`n") }
    } finally { $sha.Dispose() }
}
function wsl.exe {
    $arguments = @($args)
    $global:LASTEXITCODE = 0
    if ($global:DamaTestFailWsl) { $global:LASTEXITCODE=7; return }
    Add-Content $env:DAMA_TEST_COMMANDS ($arguments -join '|')
    if ($arguments -contains 'wslpath') { '/mnt/c/Dama setup' }
    if ($arguments -contains '--help') {
        $global:LASTEXITCODE = $global:DamaTestWslHelpExitCode
        $global:DamaTestWslHelp
        return
    }
    if ($arguments -contains '--running' -and -not $global:DamaTestDistroStopped) { 'Dama' }
    if ($arguments -contains '--terminate' -and $global:DamaTestTerminateRace) {
        $global:DamaTestDistroStopped=$true
        $global:LASTEXITCODE=1
        'WSL distribution is already stopped'
        return
    }
    if ($arguments -contains '--terminate' -and -not $global:DamaTestKeepRunning) { $global:DamaTestDistroStopped=$true }
    if ($global:DamaTestRegistered -and $arguments -contains '--list' -and $arguments -notcontains '--running') { 'Dama' }
    if ($arguments -contains '--export') {
        if ($global:DamaTestExportFailure) {
            $global:LASTEXITCODE=8
            'Wsl/ExportDistro/ERROR_DISK_FULL'
            return
        }
        if ($global:DamaTestSharingViolation) {
            $global:DamaTestSharingViolation=$false
            $global:LASTEXITCODE=8
            'Wsl/ExportDistro/ERROR_SHARING_VIOLATION'
            return
        }
        if ($global:DamaTestInvalidBackup) {
            Set-Content -LiteralPath $arguments[2] -Value 'Incomplete export' -Encoding Ascii
            return
        }
        Copy-Item -LiteralPath (Join-Path $global:DamaTestMoveSource 'ext4.vhdx') -Destination $arguments[2]
    }
    if ($arguments -contains '--move') {
        if ($global:DamaTestMoveSharingViolation) {
            $global:DamaTestMoveSharingViolation=$false
            $global:LASTEXITCODE=8
            '다른 프로세스가 파일을 사용 중이므로 프로세스가 액세스할 수 없습니다.'
            return
        }
        Move-Item -LiteralPath $global:DamaTestMoveSource -Destination $arguments[-1]
        $global:DamaTestMoveSource = $arguments[-1]
    }
    if ($arguments -contains 'eth0') {
        $global:DamaTestIpCalls++
        if ($global:DamaTestIpCalls -le 2) { '2: eth0 inet 172.20.0.2/20' }
        else { '2: eth0 inet 172.20.0.3/20' }
    }
}

function Set-Service { param($Name,$StartupType) }
function Start-Service { param($Name) }
function New-NetFirewallRule { param($Name,$DisplayName,$Direction,$Action,$Protocol,$LocalPort,$LocalAddress) }
function Start-Process { param($FilePath,$ArgumentList,[switch]$PassThru,$WindowStyle,$RedirectStandardOutput,$RedirectStandardError) @{ HasExited=$false; Id=999 } }
function Stop-Process { param($Id,$ErrorAction) }
function netsh.exe {
    $global:DamaTestEvents.Add('proxy ' + ($args -join '|'))
    $global:LASTEXITCODE=0
    if ($global:DamaTestProxyFailure -and $args -contains 'listenport=443') {
        $global:DamaTestProxyFailure=$false
        $global:LASTEXITCODE=1
    }
}
function curl.exe {
    if ($args -notcontains 'apps.example.test:443:127.0.0.1' -or
        $args -notcontains 'https://apps.example.test/_dama/ready') {
        throw 'HTTPS readiness did not use the configured domain.'
    }
    $global:LASTEXITCODE=0
    'dama-nginx-ready'
}

try {
    New-Item -ItemType Directory "$fixture/scripts", "$fixture/cert" -Force > $null
    foreach ($name in @('src','public','test','deploy')) { New-Item -ItemType Directory "$fixture/$name" > $null }
    foreach ($name in @('package.json','package-lock.json','tsconfig.json','tsconfig.base.json','tsconfig.browser.json')) { Set-Content "$fixture/$name" '{}' }
    Set-Content "$fixture/cert/fullchain.pem" 'test certificate'
    Set-Content "$fixture/cert/privkey.pem" 'test key'
    $env:LOCALAPPDATA = "$fixture/local"
    $env:SystemRoot = "$fixture/windows"
    $env:DAMA_TEST_COMMANDS = "$fixture/commands"
    foreach ($file in @('install-windows.ps1','start-windows.ps1','move-windows-storage.ps1','windows-vhd-backup.ps1')) {
        $source = Get-Content "$repository/scripts/$file" -Raw
        $tokens=$null; $parseErrors=$null
        [System.Management.Automation.Language.Parser]::ParseInput($source,[ref]$tokens,[ref]$parseErrors) > $null
        if ($parseErrors.Count) { throw ($parseErrors | Out-String) }
        $source = $source -replace '(?m)^#Requires -RunAsAdministrator\r?\n', ''
        if ($file -eq 'install-windows.ps1') {
            $source = $source.Replace('$identity = [Security.Principal.WindowsIdentity]::GetCurrent().Name', '$identity = "DamaTest"')
            $source = $source.Replace('$userSid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value', '$userSid = "S-1-5-21-123"')
            $source = $source.Replace("Join-Path $" + "env:SystemRoot 'System32\wsl.exe'", "'wsl.exe'")
        }
        if ($file -eq 'move-windows-storage.ps1') {
            $source = $source.Replace('$userSid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value', '$userSid = "S-1-5-21-123"')
        }
        if ($env:OS -ne 'Windows_NT') { $source = $source.Replace("'^[A-Za-z]:\\'", "'^/'") }
        foreach ($name in @('wsl','netsh','curl')) {
            $source = $source.Replace("Join-Path $" + "env:SystemRoot 'System32\$name.exe'", "'$name.exe'")
        }
        [IO.File]::WriteAllText("$fixture/scripts/$file", $source)
    }
    $selectedStorage = [IO.Path]::GetFullPath("$fixture/WSL/Initial location")
    & "$fixture/scripts/install-windows.ps1" -DeploymentDomain 'Apps.Example.Test' -CertDirectory "$fixture/cert" -WslDirectory $selectedStorage
    if (Test-Path $env:DAMA_TEST_COMMANDS) { throw 'WSL launched before the required reboot.' }
    if ($global:DamaTestEvents -notcontains 'register Dama-WSL' -or $global:DamaTestEvents -notcontains 'register Dama-Install-Resume') { throw 'Both boot tasks must be registered before reboot.' }
    $settingsPath = Join-Path $env:LOCALAPPDATA 'Dama/setup/settings.json'
    $settings = Get-Content $settingsPath -Raw | ConvertFrom-Json
    if ($settings.DeploymentDomain -ne 'apps.example.test') { throw 'Deployment domain must be normalized and staged before reboot.' }
    if ($settings.WslDirectory -ne $selectedStorage) { throw 'Storage selection was not staged before reboot.' }
    if (-not (Test-Path (Join-Path $settings.CertDirectory 'privkey.pem'))) { throw 'Certificate must be staged before reboot.' }
    if ((Get-Content $settingsPath -Raw) -match 'synthetic-test-password') { throw 'Windows password leaked into settings.' }
    'PASS boot tasks and local inputs are prepared before the required reboot'

    $global:DamaTestPendingReboot=$false
    & "$fixture/scripts/install-windows.ps1" -Resume
    if ($global:DamaTestPasswordPrompts -ne 1) { throw 'Resume must run without a password prompt.' }
    $commands = Get-Content $env:DAMA_TEST_COMMANDS -Raw
    if ($commands -notmatch '--import\|Dama' -or $commands -notmatch '--version\|2') { throw 'WSL 2 import is missing.' }
    if (-not $commands.Contains("--import|Dama|$selectedStorage|")) { throw 'Resume did not pass the selected storage folder to WSL.' }
    if ($commands -notmatch 'install\|/mnt/c/Dama setup\|apps\.example\.test\|certificate\|/mnt/c/Dama setup') {
        throw 'The deployment domain and spaced paths were not preserved as arguments.'
    }
    if ($global:DamaTestEvents -notcontains 'remove Dama-Install-Resume') { throw 'Setup continuation was not removed after verified completion.' }
    'PASS noninteractive boot resume imports WSL 2 and completes without further credentials'

    $global:DamaTestEvents.Clear()
    $global:DamaTestSessionId=1
    $failed=$false
    try { & "$fixture/scripts/install-windows.ps1" -Resume } catch { $failed=$true }
    if (-not $failed -or $global:DamaTestEvents -contains 'remove Dama-Install-Resume') { throw 'An interactive ready response must not count as verified boot startup.' }
    'PASS interactive-session readiness cannot complete unattended boot installation'
    $global:DamaTestSessionId=0

    $global:DamaTestEvents.Clear()
    $global:DamaTestFailWsl=$true
    $failed=$false
    try { & "$fixture/scripts/install-windows.ps1" -Resume } catch { $failed=$true }
    if (-not $failed -or $global:DamaTestEvents -contains 'remove Dama-Install-Resume') { throw 'WSL failure was ignored.' }
    'PASS WSL errors stop setup and preserve continuation'

    $global:DamaTestFailWsl=$false
    $global:DamaTestConflict=$true
    $settings.NetworkReserved=$false
    $settings | ConvertTo-Json | Set-Content $settingsPath
    $failed=$false
    try { & "$fixture/scripts/install-windows.ps1" -Resume } catch { $failed=$true }
    if (-not $failed) { throw 'Existing Windows HTTP service must cause a port conflict.' }
    'PASS existing Windows HTTP listeners are preserved'

    $global:DamaTestRuntime=$true
    $global:DamaTestConflict=$false
    $settings | ConvertTo-Json | Set-Content "$fixture/settings.json"
    New-Item -ItemType File "$fixture/installed" > $null
    try { & "$fixture/scripts/start-windows.ps1" } catch {
        if ($_.Exception.Message -ne 'end-runtime-test') { throw }
    }
    $proxyCalls = @($global:DamaTestEvents | Where-Object { $_ -like 'proxy *' })
    if ($proxyCalls.Count -ne 6 -or $global:DamaTestReadyPolls -ne 2) { throw 'Supervisor failed to recover forwarding and observe both ready states.' }
    if ($proxyCalls[-1] -notmatch 'connectaddress=172.20.0.3') { throw 'Forwarding did not follow the changed WSL address.' }
    'PASS boot supervisor retries failed forwarding and refreshes it after a WSL IP change'

    $global:DamaTestRuntime=$false
    $global:DamaTestMoveSource=$selectedStorage
    $global:DamaTestMoveDestination=[IO.Path]::GetFullPath("$fixture/WSL/New location")
    $global:DamaTestWslHelpExitCode = -1
    $global:DamaTestWslHelp = '    --list <Options...>'
    Clear-Content $env:DAMA_TEST_COMMANDS
    $global:DamaTestEvents.Clear()
    try {
        & "$fixture/scripts/move-windows-storage.ps1"
        throw 'Expected WSL without move support to be rejected.'
    } catch {
        if ($_.Exception.Message -notlike 'This WSL version cannot move distributions*') { throw }
    }
    if ((Get-Content $env:DAMA_TEST_COMMANDS -Raw).Trim() -ne '--help' -or $global:DamaTestEvents.Count) {
        throw 'Unsupported WSL must leave the distribution and startup task alone.'
    }
    'PASS WSL help without --move stops before any storage or startup changes'

    $global:DamaTestWslHelp = @($global:DamaTestWslHelp, "            -`0-`0m`0o`0v`0e <Location>")
    $global:DamaTestWslHelpExitCode = 0
    $global:DamaTestKeepRunning=$true
    $global:DamaTestDistroStopped=$false
    Set-Content (Join-Path $selectedStorage 'ext4.vhdx') 'vhdxfileDama test disk' -Encoding Ascii
    Clear-Content $env:DAMA_TEST_COMMANDS
    try {
        & "$fixture/scripts/move-windows-storage.ps1"
        throw 'Expected a running WSL distribution to block the move.'
    } catch {
        if ($_.Exception.Message -notlike 'The Dama WSL distribution is still running*') { throw }
    }
    if ((Get-Content $env:DAMA_TEST_COMMANDS -Raw) -match '--export\||--move\|') {
        throw 'No backup or move is allowed while Dama WSL is running.'
    }
    'PASS storage move is blocked if WSL still reports running after termination'
    $global:DamaTestKeepRunning=$false

    $global:DamaTestExportFailure=$true
    Clear-Content $env:DAMA_TEST_COMMANDS
    $global:DamaTestEvents.Clear()
    try {
        & "$fixture/scripts/move-windows-storage.ps1"
        throw 'Expected a backup error.'
    } catch {
        if ($_.Exception.Message -notlike 'Backing up*failed*') { throw }
    }
    if ((Get-Content $env:DAMA_TEST_COMMANDS -Raw) -match '--move\|' -or
        $global:DamaTestEvents -notcontains 'start Dama-WSL' -or
        -not (Test-Path (Join-Path $selectedStorage 'ext4.vhdx'))) { throw 'Backup failure must preserve the old disk and resume Dama.' }
    'PASS backup failure leaves the disk in place and restarts Dama'

    $global:DamaTestExportFailure=$false
    $global:DamaTestInvalidBackup=$true
    Clear-Content $env:DAMA_TEST_COMMANDS
    $global:DamaTestEvents.Clear()
    try {
        & "$fixture/scripts/move-windows-storage.ps1"
        throw 'Expected invalid VHDX backup to be rejected.'
    } catch {
        if ($_.Exception.Message -notlike 'WSL did not create a valid VHDX backup*') { throw }
    }
    if ((Get-Content $env:DAMA_TEST_COMMANDS -Raw) -match '--move\|' -or
        $global:DamaTestEvents -notcontains 'start Dama-WSL' -or
        -not (Test-Path (Join-Path $selectedStorage 'ext4.vhdx'))) { throw 'Invalid backup must preserve the old disk and resume Dama.' }
    'PASS storage move rejects an invalid backup despite a successful WSL exit code'

    $global:DamaTestWslHelpExitCode = -1
    $global:DamaTestInvalidBackup=$false
    $global:DamaTestSharingViolation=$true
    $global:DamaTestMoveSharingViolation=$true
    $global:DamaTestTerminateRace=$true
    $global:DamaTestDistroStopped=$false
    Clear-Content $env:DAMA_TEST_COMMANDS
    $global:DamaTestEvents.Clear()
    & "$fixture/scripts/move-windows-storage.ps1"
    $commands = Get-Content $env:DAMA_TEST_COMMANDS -Raw
    $settings = Get-Content $settingsPath -Raw | ConvertFrom-Json
    if ($commands -notmatch '(?s)--terminate\|Dama.*--export\|Dama.*--manage\|Dama\|--move' -or
        ([regex]::Matches($commands, '(?m)^--export\|Dama\|')).Count -ne 2 -or
        ([regex]::Matches($commands, '(?m)^--manage\|Dama\|--move\|')).Count -ne 2 -or
        $settings.WslDirectory -ne $global:DamaTestMoveDestination -or
        $global:DamaTestEvents -notcontains 'start Dama-WSL') { throw 'Storage move did not verify, persist or restart as expected.' }
    $backups = Get-ChildItem -LiteralPath "$fixture/WSL" -Recurse -Filter Dama.vhdx
    if (@($backups | Where-Object { (Get-Content -LiteralPath $_.FullName) -eq 'vhdxfileDama test disk' }).Count -ne 1) {
        throw 'The valid backup was not retained.'
    }
    'PASS storage move handles an already stopped WSL and retries sharing violations at backup and move'

    $global:DamaTestTerminateRace=$false
    $global:DamaTestDistroStopped=$false
    $global:DamaTestRegistered=$true
    Clear-Content $env:DAMA_TEST_COMMANDS
    & "$fixture/scripts/install-windows.ps1" -Resume -Reinstall
    $commands = Get-Content $env:DAMA_TEST_COMMANDS -Raw
    if ($commands -notmatch 'setup-wsl\.sh\|reinstall\|' -or $commands -match '--import\||--unregister\||--update\|') {
        throw 'Reinstall must replace the release in the existing WSL distribution.'
    }
    'PASS reinstall uses the existing WSL installation'

    $manager = Get-Content "$repository/deploy/installer/windows/manage.ps1" -Raw
    $manager = $manager -replace '(?m)^#Requires.*\r?\n', ''
    if ($env:OS -ne 'Windows_NT') { $manager = $manager.Replace("'^[A-Za-z]:\\'", "'^/'") }
    $manager = $manager.Replace('Join-Path $env:SystemRoot ''System32\wsl.exe''', '''wsl.exe''')
    $manager = $manager.Replace('$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value', '$sid = "S-1-5-21-123"')
    New-Item -ItemType Directory "$fixture/payload/scripts" -Force > $null
    Copy-Item "$fixture/scripts/windows-vhd-backup.ps1" "$fixture/payload/scripts/"
    Set-Content "$fixture/manage.ps1" $manager
    Set-Content "$fixture/payload/scripts/install-windows.ps1" '$global:DamaTestEvents.Add("fresh installer")'
    function Read-Host { return "$fixture/Fresh backup" }
    $global:DamaTestExportFailure=$true
    Clear-Content $env:DAMA_TEST_COMMANDS
    try {
        & "$fixture/manage.ps1" -Action Fresh
        throw 'Expected fresh backup to fail.'
    } catch {
        if ($_.Exception.Message -notlike 'WSL did not create*') { throw }
    }
    if ((Get-Content $env:DAMA_TEST_COMMANDS -Raw) -match '--unregister\|' -or -not (Test-Path $settingsPath)) {
        throw 'A failed fresh backup must leave the installed WSL and settings in place.'
    }
    $freshLog = Join-Path $env:LOCALAPPDATA 'Dama/fresh-install.log'
    if ((Get-Content $freshLog -Raw) -notmatch 'WSL exit code 8.*ERROR_DISK_FULL') {
        throw 'A failed fresh backup must retain the original WSL error in the log.'
    }
    'PASS fresh setup preserves the existing installation and reports the WSL backup error'

    $global:DamaTestExportFailure=$false
    $global:DamaTestInvalidBackup=$true
    Clear-Content $env:DAMA_TEST_COMMANDS
    try {
        & "$fixture/manage.ps1" -Action Fresh
        throw 'Expected an invalid backup to fail.'
    } catch {
        if ($_.Exception.Message -notlike 'WSL did not create*') { throw }
    }
    if ((Get-Content $env:DAMA_TEST_COMMANDS -Raw) -match '--unregister\|') { throw 'An invalid VHDX must not allow removing the distribution.' }
    'PASS fresh setup rejects an invalid backup despite a successful WSL exit code'

    $global:DamaTestInvalidBackup=$false
    $global:DamaTestTerminateRace=$true
    $global:DamaTestDistroStopped=$false
    $global:DamaTestSharingViolation=$true
    Clear-Content $env:DAMA_TEST_COMMANDS
    & "$fixture/manage.ps1" -Action Fresh
    $commands = Get-Content $env:DAMA_TEST_COMMANDS -Raw
    if ($commands -notmatch '(?s)--terminate\|Dama.*--export\|Dama.*--export\|Dama.*--unregister\|Dama' -or
        (Get-Content $freshLog -Raw) -notmatch '(?s)already stopped.*ERROR_SHARING_VIOLATION.*Retrying WSL disk export \(WSL exit code 0\)' -or
        (Test-Path $settingsPath) -or
        $global:DamaTestEvents -notcontains 'fresh installer') {
        throw 'Fresh setup must back up the old data and clear setup state before launching the installer.'
    }
    'PASS fresh setup continues after an already stopped WSL and retries a temporary disk lock'
} finally {
    $env:LOCALAPPDATA=$originalLocal
    $env:SystemRoot=$originalRoot
    $env:DAMA_TEST_COMMANDS=$originalCommands
    Remove-Item -LiteralPath $fixture -Recurse -Force
}
