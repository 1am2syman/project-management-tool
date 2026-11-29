# Runs from a private copy outside the app tree, using Windows PowerShell.
$ErrorActionPreference = 'Stop'
$job = $PSScriptRoot
$lease = $null
$updated = $false
function Write-Result($status, $message) {
    @{status=$status; message=$message} | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $job 'result.json') -Encoding UTF8
}
try {
    $config = Get-Content -LiteralPath (Join-Path $job 'config.json') -Raw | ConvertFrom-Json
    # Sharing.None serializes helpers from different Plan processes for this checkout.
    $lease = [IO.File]::Open((Join-Path (Split-Path $job) 'update.lock'), 'OpenOrCreate', 'ReadWrite', 'None')
    $parentProcess = [Diagnostics.Process]::GetProcessById([int]$config.parent)
    $null = $parentProcess.Handle
    Set-Content -LiteralPath (Join-Path $job 'ready') -Value $PID
    if (-not $parentProcess.WaitForExit(45000)) {
        throw 'Plan did not close within 45 seconds. Close Plan and run update.bat to try again.'
    }
    $env:PLAN_UPDATE_ROOT = $config.repo
    $env:PLAN_UPDATE_TARGET = $config.target
    $env:PLAN_UPDATE_HEAD = $config.head
    $env:PLAN_UPDATE_BACKUP = if ($config.backup) { '1' } else { '' }
    $env:PLAN_UPDATE_RESULT = Join-Path $job 'installed'
    $batch = Start-Process -FilePath $env:ComSpec -ArgumentList '/d /c call update.bat --automatic' -WorkingDirectory $job -PassThru -WindowStyle Hidden -RedirectStandardOutput (Join-Path $job 'update.log') -RedirectStandardError (Join-Path $job 'update-errors.log')
    # WinPS 5.1 loses ExitCode for redirected children unless the handle is
    # retained before waiting (a successful batch can otherwise look failed).
    $null = $batch.Handle
    if (-not $batch.WaitForExit(120000)) {
        # Do not kill Git mid-write. Leave the log and report the uncertain result.
        throw 'The update is taking longer than expected. Check the update log before trying again.'
    }
    if ($batch.ExitCode -ne 0 -or -not (Test-Path -LiteralPath $env:PLAN_UPDATE_RESULT)) {
        throw 'The update did not finish. Close programs using the Plan folder, then run update.bat again.'
    }
    $updated = $true
    Write-Result 'installed' 'Update installed. Reopening Plan...'
    # Do not pass the updater control environment to the reopened app.
    Get-ChildItem Env:PLAN_UPDATE_* | Remove-Item
    $pythonw = Join-Path $config.repo 'runtime\windows-x64\pythonw.exe'
    Start-Process -FilePath $pythonw -ArgumentList $config.commandLine -WorkingDirectory $config.repo | Out-Null
    $deadline = [DateTime]::UtcNow.AddSeconds(40)
    while ([DateTime]::UtcNow -lt $deadline) {
        try {
            $health = Invoke-RestMethod -Uri ('http://127.0.0.1:' + $config.port + '/api/health') -TimeoutSec 2
            if ($health.app -eq 'plan-local' -and $health.build -eq $config.target -and $health.instance -ne $config.instance -and $health.dataFile -eq $config.dataFile -and (-not $config.desktop -or $health.desktopReady)) {
                Write-Result 'success' 'Plan updated and restarted successfully.'
                exit 0
            }
        } catch { # Startup can briefly refuse connections.
        }
        Start-Sleep -Milliseconds 250
    }
    throw 'The update was installed, but Plan did not confirm a successful restart. Open Plan from the Start Menu or run start.bat.'
} catch {
    $message = $_.Exception.Message
    Write-Result 'failed' $message
    # The old UI is closed, so errors must remain visible independently of Plan.
    if ([Environment]::UserInteractive) {
        Add-Type -AssemblyName System.Windows.Forms
        $title = if ($updated) { 'Plan restart needs attention' } else { 'Plan update needs attention' }
        [Windows.Forms.MessageBox]::Show(($message + "`n`nUpdate logs: " + $job), $title, 'OK', 'Warning') | Out-Null
    }
    exit 1
} finally {
    # If a timed-out Git command is still running, retain the checkout lease
    # until it exits. A second helper must not race its unfinished writes.
    if ($batch -and -not $batch.HasExited) { $batch.WaitForExit() }
    if ($lease) { $lease.Dispose() }
}
