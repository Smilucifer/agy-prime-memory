# One supervisor per Windows user, independent of host startup order.
$ErrorActionPreference = 'Stop'
$root = $PSScriptRoot
$node = Join-Path $env:ProgramFiles 'nodejs\node.exe'
$launch = Join-Path $root 'runtime\scripts\supervise.mjs'
$pause = Join-Path $root 'paused'
if (Test-Path -LiteralPath $pause) { return }
if (!(Test-Path -LiteralPath $node -PathType Leaf) -or !(Test-Path -LiteralPath $launch -PathType Leaf)) { throw 'Prime Memory runtime unavailable' }
$env:PM_SUPERVISOR_POLL_MS = '3000'
$env:PM_SUPERVISOR_STATUS_TTL_MS = '20000'
$env:HF_HUB_OFFLINE = '1'
$logDir = Join-Path $root 'logs'
[void][IO.Directory]::CreateDirectory($logDir)
$log = Join-Path $logDir 'login.log'
function Write-LoginEvent([string]$reason) {
    if ((Test-Path -LiteralPath $log) -and (Get-Item -LiteralPath $log).Length -gt 131072) {
        [IO.File]::WriteAllText($log, '')
    }
    [IO.File]::AppendAllText($log, ('{0:o} {1}' -f (Get-Date),$reason) + [Environment]::NewLine)
}
$mutex = [Threading.Mutex]::new($false, 'Local\PrimeMemoryLogin-' + [Security.Principal.WindowsIdentity]::GetCurrent().User.Value)
try {
    try { $acquired = $mutex.WaitOne(0) } catch [Threading.AbandonedMutexException] { $acquired = $true }
    if (!$acquired) { return }
    $failures = 0
    while (!(Test-Path -LiteralPath $pause)) {
        if (!(Test-Path -LiteralPath (Join-Path $root 'identities.json') -PathType Leaf)) {
            Write-LoginEvent 'missing_identity_pins'
            break
        }
        $start = Get-Date
        Write-LoginEvent 'launch'
        & $node --no-warnings $launch $root
        $code = $LASTEXITCODE
        Write-LoginEvent "supervisor_exit code=$code"
        if ((Test-Path -LiteralPath $pause) -or $code -eq 0) { break }
        if (((Get-Date)-$start).TotalSeconds -gt 60) { $failures = 0 }
        $failures++
        if ($failures -ge 6) { Write-LoginEvent 'retry_limit'; break }
        Start-Sleep -Seconds ([Math]::Min(60, [Math]::Pow(2, $failures)))
    }
} finally {
    if ($acquired) { $mutex.ReleaseMutex() }
    $mutex.Dispose()
}
