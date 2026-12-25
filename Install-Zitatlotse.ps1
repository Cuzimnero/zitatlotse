param([string]$Python = "")

$ErrorActionPreference = 'Stop'
$powerShell = (Get-Command powershell.exe -ErrorAction Stop).Source
$sourceRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
$sourceBackend = Join-Path $sourceRoot 'backend'
$backendPackages = @('providers', 'retrieval', 'search')
$backendFiles = @('server.py', 'launcher.py', 'settings.py', 'diagnostics.py', 'requirements.txt')
foreach ($file in ($backendFiles + ($backendPackages | ForEach-Object { "$_\__init__.py" }))) {
    if (-not (Test-Path -LiteralPath (Join-Path $sourceBackend $file))) {
        throw 'Backend-Dateien fehlen. Bitte das gesamte Quellcode-Archiv entpacken.'
    }
}
# AppData writes from packaged desktop apps can be virtualized into their private
# LocalCache. A profile-root folder stays visible to Zotero and Task Scheduler.
if (-not $env:USERPROFILE) { throw 'USERPROFILE ist nicht verfügbar.' }
$installRoot = Join-Path $env:USERPROFILE '.zitatlotse'
$legacyRoot = Join-Path $env:LOCALAPPDATA 'Zitatlotse'
$legacyBackend = Join-Path $legacyRoot 'backend'
$legacyPython = Join-Path $legacyBackend '.venv\Scripts\python.exe'
$ownedRoots = @($installRoot, $legacyRoot)
if (Test-Path -LiteralPath $legacyPython) {
    $physicalLegacy = & $legacyPython -c 'import sys; from pathlib import Path; print(Path(sys.prefix).resolve().parent.parent)'
    if ($LASTEXITCODE -eq 0 -and $physicalLegacy) { $ownedRoots += "$physicalLegacy" }
}
$targetBackend = Join-Path $installRoot 'backend'
$targetData = Join-Path $targetBackend 'data'
$taskName = 'Zitatlotse Search Service'
$backgroundPython = Join-Path $targetBackend '.venv\Scripts\pythonw.exe'
$existingTask = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
if ($existingTask) {
    $knownExecutables = @($backgroundPython, $legacyPython.Replace('python.exe','pythonw.exe'))
    $foreignActions = @($existingTask.Actions | Where-Object {
        $_.Execute -notin $knownExecutables -or $_.Arguments -notmatch 'launcher\.py.*--supervise'
    })
    if ($existingTask.Actions -and -not $foreignActions.Count) {
        Stop-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
        Unregister-ScheduledTask -TaskName $taskName -Confirm:$false
    }
}
$runKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'
$oldRun = (Get-ItemProperty -LiteralPath $runKey -Name 'Zitatlotse' -ErrorAction SilentlyContinue).Zitatlotse
if ($oldRun -and $oldRun -match 'launcher\.py.*--supervise' -and ($ownedRoots | Where-Object {
    $oldRun.IndexOf($_, [StringComparison]::OrdinalIgnoreCase) -ge 0
})) {
    Remove-ItemProperty -LiteralPath $runKey -Name 'Zitatlotse'
}
# Stop only installed Zitatlotse Python processes, supervisors before workers.
$ownedProcesses = Get-CimInstance Win32_Process | Where-Object {
    $_.Name -in @('python.exe','pythonw.exe') -and $_.CommandLine -and
    ($commandLine = $_.CommandLine) -and ($ownedRoots | Where-Object {
        $commandLine.IndexOf($_, [StringComparison]::OrdinalIgnoreCase) -ge 0
    }) -and
    $_.CommandLine -match '(launcher|server)\.py'
}
$ownedProcesses | Sort-Object @{Expression={ if ($_.CommandLine -match '--worker|server\.py') { 1 } else { 0 } }} |
    ForEach-Object { Stop-Process -Id $_.ProcessId -ErrorAction SilentlyContinue }
New-Item -ItemType Directory -Path $targetBackend, $targetData -Force | Out-Null
# Retain the previous installation as a backup; copy its environment, models and
# index once. A moved venv still uses the existing, stable base Python runtime.
if (Test-Path -LiteralPath $legacyBackend) {
    foreach ($name in @('.venv', 'data')) {
        $legacyPart = Join-Path $legacyBackend $name
        $targetPart = Join-Path $targetBackend $name
        if ($name -eq 'data') {
            foreach ($file in (Get-ChildItem -LiteralPath $legacyPart -ErrorAction SilentlyContinue)) {
                $destination = Join-Path $targetPart $file.Name
                if (-not (Test-Path -LiteralPath $destination)) {
                    Copy-Item -LiteralPath $file.FullName -Destination $destination -Recurse
                }
            }
        } elseif ((Test-Path -LiteralPath $legacyPart) -and -not (Test-Path -LiteralPath $targetPart)) {
            Copy-Item -LiteralPath $legacyPart -Destination $targetPart -Recurse
        }
    }
}
foreach ($name in $backendFiles) {
    Copy-Item -LiteralPath (Join-Path $sourceBackend $name) -Destination $targetBackend -Force
}
foreach ($package in $backendPackages) {
    $targetPackage = Join-Path $targetBackend $package
    New-Item -ItemType Directory -Path $targetPackage -Force | Out-Null
    Get-ChildItem -LiteralPath (Join-Path $sourceBackend $package) -File -Filter '*.py' |
        ForEach-Object { Copy-Item -LiteralPath $_.FullName -Destination $targetPackage -Force }
}
Copy-Item -LiteralPath (Join-Path $sourceRoot 'Start-Zitatlotse.ps1') -Destination (Join-Path $installRoot 'Start-Zitatlotse.ps1') -Force

# Existing indexes and downloaded model weights are migrated once. Updates keep the installed data.
$oldData = Join-Path $sourceBackend 'data'
if ((Test-Path -LiteralPath $oldData) -and
    ([IO.Path]::GetFullPath($oldData) -ne [IO.Path]::GetFullPath($targetData))) {
    foreach ($name in @('quotes.sqlite', 'settings.json')) {
        $from = Join-Path $oldData $name
        $to = Join-Path $targetData $name
        if ((Test-Path -LiteralPath $from) -and -not (Test-Path -LiteralPath $to)) {
            Copy-Item -LiteralPath $from -Destination $to
        }
    }
    $oldModels = Join-Path $oldData 'models'
    $newModels = Join-Path $targetData 'models'
    if ((Test-Path -LiteralPath $oldModels) -and -not (Test-Path -LiteralPath $newModels)) {
        Write-Host 'Übernehme bereits geladene Modelle. Dies kann einige Minuten dauern.'
        Copy-Item -LiteralPath $oldModels -Destination $newModels -Recurse
    }
}

$prepareArgs = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File',
    (Join-Path $installRoot 'Start-Zitatlotse.ps1'), '-PrepareOnly')
if ($Python) { $prepareArgs += @('-Python', $Python) }
& $powerShell @prepareArgs
if ($LASTEXITCODE -ne 0) { throw 'Python-Umgebung konnte nicht vorbereitet werden. Details: backend\data\setup.log' }

Write-Host "Zitatlotse ist fest installiert unter: $installRoot"
Write-Host 'Zotero startet den Suchdienst bei Bedarf. Beim ersten Suchlauf können Modelle geladen werden.'
