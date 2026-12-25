param(
    [Parameter(Mandatory=$true)][string]$AddonPath,
    [Parameter(Mandatory=$true)][string]$InstallRoot,
    [Parameter(Mandatory=$true)][string]$StatusPath,
    [int]$Port = 8765,
    [int]$OwnerPid = 0,
    [switch]$PrepareOnly,
    [switch]$DownloadRuntime,
    [string]$RuntimeArchive
)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression.FileSystem
$root = [IO.Path]::GetFullPath($InstallRoot).TrimEnd('\')
New-Item -ItemType Directory -Path $root -Force | Out-Null
$status = [IO.Path]::GetFullPath($StatusPath)
if (-not $status.StartsWith($root + '\', [StringComparison]::OrdinalIgnoreCase)) {
    throw 'Status path must stay inside the installation.'
}

function Write-State([string]$Phase, [int]$Percent, [string]$ErrorText = '') {
    $value = @{phase=$Phase; percent=$Percent; error=$ErrorText; updated_at=[DateTime]::UtcNow.ToString('o')}
    $temporary = $status + '.tmp'
    [IO.File]::WriteAllText($temporary, ($value | ConvertTo-Json), (New-Object Text.UTF8Encoding($false)))
    for ($attempt=0; ; $attempt++) {
        try {
            # Keep the old complete JSON readable until its replacement is ready.
            if ([IO.File]::Exists($status)) {
                [IO.File]::Replace($temporary, $status, [NullString]::Value, $true)
            } else {
                [IO.File]::Move($temporary, $status)
            }
            return
        } catch [IO.IOException] {
            if ($attempt -ge 9) { throw }
            Start-Sleep -Milliseconds 80
        }
    }
}

function Get-ArchiveSha256([string]$Path) {
    # Zotero may inherit PowerShell 7's module path while launching Windows
    # PowerShell. Use .NET directly so validation doesn't depend on a cmdlet.
    $stream = [IO.File]::OpenRead($Path)
    try {
        $sha256 = [Security.Cryptography.SHA256]::Create()
        try { return [BitConverter]::ToString($sha256.ComputeHash($stream)).Replace('-', '').ToLowerInvariant() }
        finally { $sha256.Dispose() }
    } finally { $stream.Dispose() }
}

function Receive-Runtime([uri]$Uri, [string]$Path, [long]$ExpectedBytes) {
    # Follow only HTTPS redirects to GitHub's release asset hosts.
    [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
    for ($hop = 0; $hop -lt 5; $hop++) {
        if ($Uri.Scheme -ne 'https' -or $Uri.UserInfo -or -not $Uri.IsDefaultPort -or
            $Uri.Host -notin @('github.com', 'release-assets.githubusercontent.com', 'objects.githubusercontent.com')) {
            throw 'Unexpected runtime download address.'
        }
        $request = [Net.WebRequest]::CreateHttp($Uri)
        $request.AllowAutoRedirect = $false
        $request.Timeout = 30000
        $request.ReadWriteTimeout = 30000
        $request.UserAgent = 'Zitatlotse-Runtime-Installer'
        try {
            $response = $request.GetResponse()
        } catch [Net.WebException] {
            # Avoid logging GitHub's signed redirect URL.
            if ($_.Exception.Response) { $_.Exception.Response.Dispose() }
            throw 'Could not download the runtime from GitHub. Retry or select the runtime ZIP.'
        }
        try {
            $code = [int]$response.StatusCode
            if ($code -in @(301, 302, 303, 307, 308) -and $response.Headers['Location']) {
                $Uri = [uri]::new($Uri, $response.Headers['Location'])
                continue
            }
            if ($code -ne 200 -or ($response.ContentLength -ge 0 -and $response.ContentLength -ne $ExpectedBytes)) {
                throw 'Unexpected runtime download size or response.'
            }
            $source = $response.GetResponseStream()
            try {
                $destination = [IO.File]::Create($Path)
                try {
                    $buffer = New-Object byte[] 262144
                    $received = 0L
                    $percent = 2
                    while (($count = $source.Read($buffer, 0, $buffer.Length)) -gt 0) {
                        $received += $count
                        if ($received -gt $ExpectedBytes) { throw 'Runtime download exceeds the expected size.' }
                        $destination.Write($buffer, 0, $count)
                        $next = 2 + [int](55 * $received / $ExpectedBytes)
                        if ($next -gt $percent) {
                            $percent = $next
                            Write-State 'downloading' $percent
                        }
                    }
                    if ($received -ne $ExpectedBytes) { throw 'The runtime download is incomplete.' }
                } finally { $destination.Dispose() }
            } finally { $source.Dispose() }
            return
        } finally { $response.Dispose() }
    }
    throw 'Too many runtime download redirects.'
}

function Expand-SafeZip([string]$Archive, [string]$Destination, [int]$Start, [int]$End) {
    $destinationRoot = [IO.Path]::GetFullPath($Destination).TrimEnd('\')
    New-Item -ItemType Directory -Path $destinationRoot -Force | Out-Null
    $zip = [IO.Compression.ZipFile]::OpenRead($Archive)
    try {
        $index = 0
        foreach ($entry in $zip.Entries) {
            $target = [IO.Path]::GetFullPath((Join-Path $destinationRoot $entry.FullName))
            if (-not $target.StartsWith($destinationRoot + '\', [StringComparison]::OrdinalIgnoreCase)) {
                throw 'Archive contains a path outside the installation.'
            }
            if ($entry.FullName.EndsWith('/')) { New-Item -ItemType Directory -Path $target -Force | Out-Null }
            else {
                New-Item -ItemType Directory -Path (Split-Path -Parent $target) -Force | Out-Null
                [IO.Compression.ZipFileExtensions]::ExtractToFile($entry, $target, $true)
            }
            $index++
            if ($index % 80 -eq 0) { Write-State 'extracting' ($Start + [int](($End-$Start)*$index/$zip.Entries.Count)) }
        }
    } finally { $zip.Dispose() }
}

function Stop-InstalledService([string]$Backend) {
    # Use our own process record; WMI/CIM access can be disabled on a normal PC.
    $stateFile = Join-Path $Backend 'data\supervisor.json'
    if (-not (Test-Path -LiteralPath $stateFile)) { return }
    $state = Get-Content -LiteralPath $stateFile -Raw | ConvertFrom-Json
    foreach ($processId in @($state.pid, $state.worker_pid)) {
        if (-not $processId -or "$processId" -notmatch '^\d+$') { continue }
        $ownedProcess = Get-Process -Id $processId -ErrorAction SilentlyContinue
        if (-not $ownedProcess -or -not $ownedProcess.Path) { continue }
        $path = [IO.Path]::GetFullPath($ownedProcess.Path)
        if (($path.StartsWith($root + '\runtime\', [StringComparison]::OrdinalIgnoreCase) -or
             $path.StartsWith($Backend + '\.venv\', [StringComparison]::OrdinalIgnoreCase)) -and
            $ownedProcess.ProcessName -in @('python','pythonw') -and
            $ownedProcess.StartTime.ToUniversalTime() -le ([DateTime]::Parse($state.updated_at).ToUniversalTime().AddSeconds(2))) {
            Stop-Process -Id $processId -ErrorAction Stop
        }
    }
}

$package = $null
$lock = $null
try {
    # Cross-process lock: two Zotero windows or profiles share one installation.
    $lock = [IO.File]::Open((Join-Path $root 'setup.lock'), 'OpenOrCreate', 'ReadWrite', 'None')
    Write-State 'checking' 2
    $addon = [IO.Path]::GetFullPath($AddonPath)
    if (Test-Path -LiteralPath $addon -PathType Leaf) {
        $package = [IO.Compression.ZipFile]::OpenRead($addon)
        $metaEntry = $package.GetEntry('runtime/manifest.json')
        if (-not $metaEntry) { throw 'The XPI does not contain a runtime manifest.' }
        $reader = New-Object IO.StreamReader($metaEntry.Open())
        try { $metadata = $reader.ReadToEnd() | ConvertFrom-Json } finally { $reader.Dispose() }
    } else {
        $metadata = Get-Content -LiteralPath (Join-Path $addon 'runtime\manifest.json') -Raw | ConvertFrom-Json
    }
    if ($metadata.platform -ne 'win-x64' -or -not [Environment]::Is64BitOperatingSystem) {
        throw 'This release requires Windows x64.'
    }
    foreach ($hash in @($metadata.runtime_sha256, $metadata.backend_sha256)) {
        if ($hash -notmatch '^[a-f0-9]{64}$') { throw 'Invalid runtime manifest checksum.' }
    }
    if ($metadata.version -notmatch '^\d+\.\d+\.\d+$') { throw 'Invalid release version.' }
    $runtimeUrl = "https://github.com/Cuzimnero/zitatlotse/releases/download/v$($metadata.version)/windows-x64-runtime.zip"
    if ($metadata.runtime_url -cne $runtimeUrl -or $metadata.runtime_size -le 0) {
        throw 'Invalid runtime download manifest.'
    }
    if ($DownloadRuntime -and $RuntimeArchive) { throw 'Choose one source for the runtime.' }
    $runtimeId = $metadata.runtime_sha256.Substring(0,16)
    $runtimePath = Join-Path $root ('runtime\' + $runtimeId)
    $backend = Join-Path $root 'backend'
    $markerPath = Join-Path $root 'installation.json'
    $marker = $null
    if (Test-Path -LiteralPath $markerPath) { $marker = Get-Content -LiteralPath $markerPath -Raw | ConvertFrom-Json }
    $completePath = Join-Path $runtimePath '.complete'
    $runtimeReady = (Test-Path -LiteralPath $completePath -PathType Leaf) -and
        ([IO.File]::ReadAllText($completePath) -eq $metadata.runtime_sha256) -and
        (Test-Path -LiteralPath (Join-Path $runtimePath 'python.exe') -PathType Leaf) -and
        (Test-Path -LiteralPath (Join-Path $runtimePath 'pythonw.exe') -PathType Leaf)
    $backendReady = $marker -and $marker.backend_sha256 -eq $metadata.backend_sha256 -and
        (Test-Path -LiteralPath (Join-Path $backend 'launcher.py')) -and
        (Test-Path -LiteralPath (Join-Path $backend 'server.py')) -and
        (Test-Path -LiteralPath (Join-Path $backend 'retrieval\engine.py')) -and
        (Test-Path -LiteralPath (Join-Path $backend 'search\agent_search.py')) -and
        (Test-Path -LiteralPath (Join-Path $backend 'providers\provider_models.py'))

    $staging = Join-Path $root ('staging\' + $metadata.version)
    New-Item -ItemType Directory -Path $staging -Force | Out-Null
    if (-not $runtimeReady) {
        $zipPath = Join-Path $staging 'runtime-download.zip'
        try {
            if ($RuntimeArchive) {
                $localArchive = Get-Item -LiteralPath $RuntimeArchive
                if ($localArchive.PSIsContainer -or $localArchive.Length -ne $metadata.runtime_size) {
                    throw 'The selected runtime ZIP has an unexpected size.'
                }
                Copy-Item -LiteralPath $localArchive.FullName -Destination $zipPath -Force
            } elseif ($DownloadRuntime) {
                Write-State 'downloading' 2
                Receive-Runtime $runtimeUrl $zipPath $metadata.runtime_size
            } else {
                throw 'The runtime needs an approved download or a local ZIP.'
            }
            Write-State 'verifying' 58
            if ((Get-ArchiveSha256 $zipPath) -ne $metadata.runtime_sha256) {
                throw 'Checksum mismatch: runtime. The archive was rejected.'
            }
            Write-State 'extracting' 60
            Expand-SafeZip $zipPath $runtimePath 60 72
            foreach ($exe in @('python.exe', 'pythonw.exe')) {
                if (-not (Test-Path -LiteralPath (Join-Path $runtimePath $exe) -PathType Leaf)) {
                    throw 'The Python runtime is incomplete.'
                }
            }
        } finally {
            if (Test-Path -LiteralPath $zipPath) { Remove-Item -LiteralPath $zipPath -Force }
        }
    }
    if (-not $backendReady) {
        $entryName = 'runtime/backend.zip'
        $zipPath = Join-Path $staging 'backend.zip'
        if ($package) {
            $entry = $package.GetEntry($entryName)
            if (-not $entry) { throw "Missing bundled component: $entryName" }
            [IO.Compression.ZipFileExtensions]::ExtractToFile($entry, $zipPath, $true)
        } else { Copy-Item -LiteralPath (Join-Path $addon $entryName) -Destination $zipPath -Force }
        if ((Get-ArchiveSha256 $zipPath) -ne $metadata.backend_sha256) {
            throw 'Checksum mismatch: backend'
        }
        # Update only code files; the existing database/cache stays in backend/data.
        $newBackend = Join-Path $staging 'backend'
        Expand-SafeZip $zipPath $newBackend 73 80
        Stop-InstalledService $backend
        New-Item -ItemType Directory -Path $backend -Force | Out-Null
        foreach ($file in (Get-ChildItem -LiteralPath $newBackend -File -Recurse)) {
            $relative = $file.FullName.Substring($newBackend.Length + 1)
            $destination = Join-Path $backend $relative
            New-Item -ItemType Directory -Path (Split-Path -Parent $destination) -Force | Out-Null
            Copy-Item -LiteralPath $file.FullName -Destination $destination -Force
        }
    }
    $python = Join-Path $runtimePath 'python.exe'
    Write-State 'verifying' 83
    # This does not download a model or make a cloud request.
    $checkArguments = '-c "import pymupdf, torch, sentence_transformers, bert_score, keyring; print(1)"'
    $check = Start-Process -FilePath $python -ArgumentList $checkArguments -Wait -PassThru -WindowStyle Hidden -RedirectStandardOutput (Join-Path $root 'runtime-check.log') -RedirectStandardError (Join-Path $root 'runtime-error.log')
    if ($check.ExitCode -ne 0) { throw 'Runtime verification failed. See runtime-error.log.' }
    if (-not $runtimeReady) { [IO.File]::WriteAllText($completePath, $metadata.runtime_sha256) }
    $markerData = @{version=$metadata.version; backend_sha256=$metadata.backend_sha256; runtime_sha256=$metadata.runtime_sha256;
      executable=(Join-Path $runtimePath 'pythonw.exe'); launcher=(Join-Path $backend 'launcher.py')} | ConvertTo-Json
    [IO.File]::WriteAllText($markerPath, $markerData, (New-Object Text.UTF8Encoding($false)))
    if ($PrepareOnly) { Write-State 'ready' 100; exit 0 }
    if ($OwnerPid -le 0 -or -not (Get-Process -Id $OwnerPid -ErrorAction SilentlyContinue)) {
        throw 'A running Zotero process is required to start the search service.'
    }
    Write-State 'starting' 90
    $env:ZQS_PORT = "$Port"
    $launchArguments = '"' + (Join-Path $backend 'launcher.py') + '" --supervise --owner-pid ' + $OwnerPid
    Start-Process -FilePath (Join-Path $runtimePath 'pythonw.exe') -ArgumentList $launchArguments -WorkingDirectory $backend -WindowStyle Hidden
    for ($attempt=0; $attempt -lt 120; $attempt++) {
        try {
            $health = Invoke-RestMethod "http://127.0.0.1:$Port/health" -TimeoutSec 2
            if ($health.ok -and $health.service -eq 'zitatlotse' -and $health.version -eq $metadata.version) {
                Write-State 'ready' 100
                exit 0
            }
        } catch { }
        Start-Sleep -Milliseconds 500
    }
    throw 'The service did not become ready. See backend\data\service.log.'
} catch {
    if ($lock) { Write-State 'failed' 0 $_.Exception.Message }
    throw
} finally {
    if ($package) { $package.Dispose() }
    if ($lock) { $lock.Dispose() }
}
