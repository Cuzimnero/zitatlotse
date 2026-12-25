param(
    [Parameter(Mandatory=$true)][string]$Xpi,
    [string]$RuntimeArchive,
    [Parameter(Mandatory=$true)][string]$TestRoot,
    [int]$Port = 18765,
    [switch]$KeepRuntime
)
# Run only in a disposable directory, never against a user's installed backend.
$ErrorActionPreference = 'Stop'
if (-not $RuntimeArchive) { $RuntimeArchive = Join-Path (Split-Path -Parent ([IO.Path]::GetFullPath($Xpi))) 'windows-x64-runtime.zip' }
$RuntimeArchive = [IO.Path]::GetFullPath($RuntimeArchive)
$root = [IO.Path]::GetFullPath($TestRoot).TrimEnd('\')
if ($root -eq [IO.Path]::GetPathRoot($root) -or $root -eq $env:USERPROFILE -or
    $root -eq (Join-Path $env:USERPROFILE '.zitatlotse')) { throw 'A disposable test directory is required.' }
New-Item -ItemType Directory -Path $root -Force | Out-Null
$status = Join-Path $root 'setup-state.json'
$script = Join-Path $root 'setup-from-xpi.ps1'
$savedPath = $env:PATH
$savedOffline = $env:HF_HUB_OFFLINE
$savedModulePath = $env:PSModulePath
$savedIdle = $env:ZQS_IDLE_SECONDS
$savedPort = $env:ZQS_PORT
$simulatedZotero = $null
Add-Type -AssemblyName System.IO.Compression.FileSystem
$testArchive = [IO.Compression.ZipFile]::OpenRead([IO.Path]::GetFullPath($Xpi))
try {
    # A Python/Core PowerShell caller can inherit a module path without the
    # built-in Windows PowerShell modules (including Get-FileHash).
    $windowsModules = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\Modules'
    $env:PSModulePath = $windowsModules + ';' + $savedModulePath
    $reader = New-Object IO.StreamReader($testArchive.GetEntry('runtime/manifest.json').Open())
    try { $metadata = $reader.ReadToEnd() | ConvertFrom-Json }
    finally { $reader.Dispose() }
    # Exercise the script shipped in the candidate, not the working-tree copy.
    [IO.Compression.ZipFileExtensions]::ExtractToFile($testArchive.GetEntry('runtime/setup.ps1'), $script, $true)
    if ($testArchive.GetEntry('runtime/python.zip')) { throw 'Python must be distributed separately.' }
} finally { $testArchive.Dispose() }
$expectedVersion = $metadata.version
$report = @{version=$expectedVersion; external_python=$false; model_downloads=$false; cloud_calls=0}
$testSucceeded = $false
function Check-Health {
    $health = Invoke-RestMethod "http://127.0.0.1:$Port/health" -TimeoutSec 1
    if (-not $health.ok -or $health.version -ne $expectedVersion) { throw 'Unexpected service health.' }
}
function Wait-TestHealth([string]$Failure) {
    for ($attempt=0; $attempt -lt 100; $attempt++) {
        try { Check-Health; return } catch { Start-Sleep -Milliseconds 250 }
    }
    throw $Failure
}
function Stop-TestService {
    $stateFile = Join-Path $root 'backend\data\supervisor.json'
    if (-not (Test-Path -LiteralPath $stateFile)) { return }
    $state = Get-Content -LiteralPath $stateFile -Raw | ConvertFrom-Json
    foreach ($processId in @($state.pid, $state.worker_pid)) {
        if (-not $processId) { continue }
        $ownedProcess = Get-Process -Id $processId -ErrorAction SilentlyContinue
        if ($ownedProcess -and $ownedProcess.Path -and $ownedProcess.Path.StartsWith($root + '\', [StringComparison]::OrdinalIgnoreCase)) {
            Stop-Process -Id $processId -ErrorAction SilentlyContinue
            if (-not $ownedProcess.WaitForExit(5000)) { throw 'Test process did not exit; runtime retained.' }
        }
    }
}
try {
    # Simulate a machine without Python on PATH and without model connectivity.
    $env:PATH = "$env:SystemRoot\System32;$env:SystemRoot\System32\WindowsPowerShell\v1.0"
    $env:HF_HUB_OFFLINE = '1'
    $env:ZQS_IDLE_SECONDS = $null
    $powershell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
    $setupArgs = @('-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', $script,
        '-AddonPath', $Xpi, '-InstallRoot', $root, '-StatusPath', $status)
    foreach ($case in @('no-consent', 'wrong-size', 'wrong-checksum')) {
        $arguments = @()
        $invalid = Join-Path $root 'invalid-runtime.zip'
        if ($case -ne 'no-consent') {
            $stream = [IO.File]::Create($invalid)
            try { if ($case -eq 'wrong-checksum') { $stream.SetLength($metadata.runtime_size) } }
            finally { $stream.Dispose() }
            $arguments = @('-RuntimeArchive', $invalid)
        }
        try {
            $ErrorActionPreference = 'Continue'
            try { $failure = & $powershell @setupArgs -PrepareOnly @arguments 2>&1 }
            finally { $ErrorActionPreference = 'Stop' }
            $state = Get-Content -LiteralPath $status -Raw | ConvertFrom-Json
            $expectedError = @{ 'no-consent' = 'approved download'; 'wrong-size' = 'unexpected size'; 'wrong-checksum' = 'Checksum mismatch' }[$case]
            if ($LASTEXITCODE -eq 0 -or $state.phase -ne 'failed' -or $state.error -notlike "*$expectedError*" -or
                (Test-Path -LiteralPath (Join-Path $root 'installation.json')) -or
                (Test-Path -LiteralPath (Join-Path $root 'runtime'))) {
                throw "Unexpected setup result for ${case}: $failure"
            }
        } finally {
            if (Test-Path -LiteralPath $invalid) { Remove-Item -LiteralPath $invalid -Force }
        }
    }
    $report.runtime_consent_size_and_checksum = 'passed'
    & $powershell @setupArgs -RuntimeArchive $RuntimeArchive -Port $Port -OwnerPid $PID
    if ($LASTEXITCODE -ne 0) { throw 'Fresh XPI setup failed.' }
    Check-Health
    $report.fresh_xpi_setup = 'passed'
    $startupEvents = @(Get-Content -LiteralPath (Join-Path $root 'backend\data\diagnostics.jsonl') |
        ForEach-Object { $_ | ConvertFrom-Json })
    $loaded = $startupEvents | Where-Object { $_.event -eq 'stage_end' -and $_.stage -eq 'load_search_runtime' } |
        Select-Object -First 1
    $ready = $startupEvents | Where-Object { $_.event -eq 'service_ready' } | Select-Object -First 1
    if (-not $loaded -or -not $ready -or $loaded.pid -ne $ready.pid -or
        [DateTimeOffset]$loaded.time -gt [DateTimeOffset]$ready.time) {
        throw 'Search libraries must load before the worker accepts requests.'
    }
    $report.native_libraries_loaded_before_health = 'passed'
    $state = Get-Content -LiteralPath $status -Raw | ConvertFrom-Json
    if ($state.phase -ne 'ready' -or $state.percent -ne 100) { throw 'Progress did not finish.' }
    $marker = Get-Content -LiteralPath (Join-Path $root 'installation.json') -Raw | ConvertFrom-Json
    if (-not $marker.executable.StartsWith($root + '\') -or $marker.executable.Contains('.venv')) { throw 'Runtime escaped the package installation.' }
    $report.separate_runtime = 'passed'
    $stats = Invoke-RestMethod "http://127.0.0.1:$Port/status?library_id=1" -TimeoutSec 5
    $report.empty_library = $stats
    Stop-TestService
    Start-Sleep -Seconds 2
    $database = Join-Path $root 'backend\data\quotes.sqlite'
    $hashBefore = (Get-FileHash -LiteralPath $database).Hash
    $sentinel = Join-Path $root 'backend\data\retained-test-note.txt'
    [IO.File]::WriteAllText($sentinel, 'saved data must survive setup')
    $simulatedZotero = Start-Process -FilePath $powershell -ArgumentList '-NoProfile -NonInteractive -Command "Start-Sleep -Seconds 180"' -WindowStyle Hidden -PassThru
    & $powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $script -AddonPath $Xpi -InstallRoot $root -StatusPath $status -Port $Port -OwnerPid $simulatedZotero.Id
    if ($LASTEXITCODE -ne 0) { throw 'Post-reboot setup failed.' }
    Check-Health
    $serviceState = Get-Content -LiteralPath (Join-Path $root 'backend\data\supervisor.json') -Raw | ConvertFrom-Json
    if ($serviceState.owner_pid -ne $simulatedZotero.Id) { throw 'The worker has no matching Zotero owner.' }
    $supervisor = Get-Process -Id $serviceState.pid
    $worker = Get-Process -Id $serviceState.worker_pid
    # Keep Windows handles open so exit codes remain readable after PID release.
    $null = $supervisor.Handle
    $null = $worker.Handle
    $cpuBefore = $supervisor.TotalProcessorTime + $worker.TotalProcessorTime
    Start-Sleep -Seconds 2
    $supervisor.Refresh()
    $worker.Refresh()
    $report.idle_cpu_ms_over_two_seconds = ($supervisor.TotalProcessorTime + $worker.TotalProcessorTime - $cpuBefore).TotalMilliseconds
    Stop-Process -InputObject $simulatedZotero -ErrorAction Stop
    foreach ($process in @($worker, $supervisor)) {
        if (-not $process.WaitForExit(6000)) { throw "Zotero-owned process $($process.Id) is still running." }
        if ($process.ExitCode -ne 0) { throw "Zotero-owned process $($process.Id) exited with code $($process.ExitCode)." }
    }
    $report.owner_exit_stops_worker_and_supervisor = 'passed'
    if ((Get-FileHash -LiteralPath $database).Hash -ne $hashBefore -or -not (Test-Path -LiteralPath $sentinel)) { throw 'Existing data was replaced.' }
    $env:ZQS_PORT = "$Port"
    $idleTestSeconds = 12
    $env:ZQS_IDLE_SECONDS = "$idleTestSeconds"
    $launchArguments = '"' + $marker.launcher + '" --supervise --owner-pid ' + $PID
    $idleSupervisor = Start-Process -FilePath $marker.executable -ArgumentList $launchArguments -WindowStyle Hidden -PassThru
    Wait-TestHealth 'The cached worker never started for the idle test.'
    $idleState = Get-Content -LiteralPath (Join-Path $root 'backend\data\supervisor.json') -Raw | ConvertFrom-Json
    $idleWorker = Get-Process -Id $idleState.worker_pid
    $null = $idleWorker.Handle
    foreach ($process in @($idleWorker, $idleSupervisor)) {
        if (-not $process.WaitForExit(($idleTestSeconds + 8) * 1000) -or $process.ExitCode -ne 0) { throw 'The idle service did not exit cleanly.' }
    }
    $report.idle_returns_worker_and_supervisor_memory = 'passed'
    # Reproduce a new search arriving while the previous supervisor still owns
    # the instance lock. The old launcher exited without starting a worker.
    $env:ZQS_IDLE_SECONDS = "$idleTestSeconds"
    $lockPath = Join-Path $root 'backend\data\service.lock'
    $handoffLock = [IO.File]::Open($lockPath, [IO.FileMode]::Open, [IO.FileAccess]::ReadWrite, [IO.FileShare]::ReadWrite)
    try {
        $handoffLock.Lock(0, 1)
        $restartSupervisor = Start-Process -FilePath $marker.executable -ArgumentList $launchArguments -WindowStyle Hidden -PassThru
        Start-Sleep -Milliseconds 1600
        if ($restartSupervisor.HasExited) { throw 'The launcher gave up before the previous instance released its lock.' }
    } finally { $handoffLock.Dispose() }
    Wait-TestHealth 'The worker never restarted after the idle exit.'
    $restartState = Get-Content -LiteralPath (Join-Path $root 'backend\data\supervisor.json') -Raw | ConvertFrom-Json
    if ($restartState.pid -ne $restartSupervisor.Id -or $restartState.worker_pid -eq $idleState.worker_pid) {
        throw 'Search did not start a new worker in the same Zotero session.'
    }
    $search = Invoke-RestMethod "http://127.0.0.1:$Port/search" -Method Post -ContentType 'application/json' `
        -Headers @{'X-Zitatlotse-Client'='1'} -Body '{"library_id":1,"query":"restart regression"}' -TimeoutSec 10
    if (-not $search.search_id -or $search.results.Count -ne 0) { throw 'The restarted service did not complete the search.' }
    $report.search_after_idle_exit_and_lock_handoff = 'passed'

    # Keep a search connection open past the idle deadline, then terminate
    # only the isolated worker. The supervisor may replace it once.
    $job = Invoke-RestMethod "http://127.0.0.1:$Port/chat/start" -Method Post -ContentType 'application/json' `
        -Headers @{'X-Zitatlotse-Client'='1'} -Body '{"library_id":1,"message":"crash regression"}' -TimeoutSec 10
    if (-not $job.job_id) { throw 'The test search job was not created.' }
    $crashedWorker = Get-Process -Id $restartState.worker_pid
    if (-not $crashedWorker.Path.StartsWith($root + '\', [StringComparison]::OrdinalIgnoreCase)) {
        throw 'Crash simulation is restricted to the isolated worker.'
    }
    $crashConnection = New-Object Net.Sockets.TcpClient
    try {
        $crashConnection.Connect('127.0.0.1', $Port)
        $partialBody = [Text.Encoding]::ASCII.GetBytes(
            "POST /search HTTP/1.1`r`nHost: 127.0.0.1`r`nX-Zitatlotse-Client: 1`r`nContent-Type: application/json`r`nContent-Length: 42`r`n`r`n{")
        $crashConnection.GetStream().Write($partialBody, 0, $partialBody.Length)
        Start-Sleep -Seconds ($idleTestSeconds + 1)
        if ($crashedWorker.HasExited) { throw 'The worker went idle during an open search request.' }
        $report.active_search_survives_idle_deadline = 'passed'
        $null = $crashedWorker.Handle
        Stop-Process -InputObject $crashedWorker
        if (-not $crashedWorker.WaitForExit(6000)) { throw 'The interrupted worker did not exit.' }
    } finally { $crashConnection.Dispose() }
    Wait-TestHealth 'The supervisor did not replace the crashed worker.'
    $recoveredState = Get-Content -LiteralPath (Join-Path $root 'backend\data\supervisor.json') -Raw | ConvertFrom-Json
    if ($recoveredState.pid -ne $restartSupervisor.Id -or $recoveredState.worker_pid -eq $restartState.worker_pid) {
        throw 'The original supervisor did not start a new isolated worker.'
    }
    try {
        $jobScope = @{library_id=1; job_id=$job.job_id} | ConvertTo-Json -Compress
        Invoke-RestMethod "http://127.0.0.1:$Port/chat/status" -Method Post -ContentType 'application/json' `
            -Headers @{'X-Zitatlotse-Client'='1'} -Body $jobScope -TimeoutSec 5 | Out-Null
        throw 'The restarted worker unexpectedly accepted an old job ID.'
    } catch {
        if (-not $_.ErrorDetails.Message -or
            ($_.ErrorDetails.Message | ConvertFrom-Json).error_code -ne 'search_expired') { throw }
    }
    $recoveredSearch = Invoke-RestMethod "http://127.0.0.1:$Port/search" -Method Post -ContentType 'application/json' `
        -Headers @{'X-Zitatlotse-Client'='1'} -Body '{"library_id":1,"query":"search after crash"}' -TimeoutSec 10
    if (-not $recoveredSearch.search_id) { throw 'The replacement worker did not complete a new search.' }
    $report.search_after_worker_crash = 'passed'
    $queryWorker = Get-Process -Id $recoveredState.worker_pid
    $null = $queryWorker.Handle
    $stopped = Invoke-RestMethod "http://127.0.0.1:$Port/service/stop" -Method Post -ContentType 'application/json' `
        -Headers @{'X-Zitatlotse-Client'='1'} -Body '{}' -TimeoutSec 5
    if (-not $stopped.ok -or -not $queryWorker.WaitForExit(6000) -or -not $restartSupervisor.WaitForExit(6000) -or
        $queryWorker.ExitCode -ne 0 -or $restartSupervisor.ExitCode -ne 0) { throw 'Manual stop failed.' }
    $report.manual_stop_exits_both_processes = 'passed'
    $report.complete_process_loss_then_restart = 'passed'
    $report.runtime_reused_without_download = 'passed'
    $report.database_preserved = 'passed'
    $report.progress = 'passed'
    $report.windows_reboot = 'simulated by process loss; no OS reboot performed'
    $report.extracted_runtime_retained = [bool]$KeepRuntime
    $report | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath (Join-Path $root 'report.json') -Encoding UTF8
    $report | ConvertTo-Json -Depth 5
    $testSucceeded = $true
} finally {
    Stop-TestService
    if ($simulatedZotero -and -not $simulatedZotero.HasExited) { Stop-Process -InputObject $simulatedZotero }
    $env:ZQS_IDLE_SECONDS = $savedIdle
    $env:ZQS_PORT = $savedPort
    $env:PATH = $savedPath
    $env:HF_HUB_OFFLINE = $savedOffline
    $env:PSModulePath = $savedModulePath
    if ($testSucceeded -and -not $KeepRuntime) {
        # These are disposable copies extracted by this test. Keep reports,
        # backend diagnostics and the preservation-test database for review.
        foreach ($directoryName in @('runtime', 'staging')) {
            $target = [IO.Path]::GetFullPath((Join-Path $root $directoryName))
            if (-not $target.StartsWith($root + '\', [StringComparison]::OrdinalIgnoreCase)) {
                throw 'Test cleanup escaped its disposable directory.'
            }
            if (Test-Path -LiteralPath $target) {
                $targetItem = Get-Item -LiteralPath $target -Force
                if ($targetItem.Attributes -band [IO.FileAttributes]::ReparsePoint) {
                    throw 'Test cleanup refuses directory links.'
                }
                Remove-Item -LiteralPath $target -Recurse -Force
            }
        }
    }
}
