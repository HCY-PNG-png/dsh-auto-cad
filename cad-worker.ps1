#requires -Version 5.1
# AutoCAD COM worker for the DeepSeek Harness "AutoCAD Bridge" plugin.
# ASCII-only on purpose: Windows PowerShell 5.1 reads BOM-less scripts as ANSI.
# Protocol: -RequestFile <utf8-json>  ->  one utf8-json line on stdout.
param(
    [Parameter(Mandatory = $false)][string]$RequestFile,
    [switch]$Server
)

$ErrorActionPreference = 'Stop'
$script:Utf8 = New-Object System.Text.UTF8Encoding($false)
$script:Warnings = New-Object System.Collections.Generic.List[string]
$script:AutoRecovered = $false
# v0.51.0 C1: structured preview failure details (kind/window/extents) for the
# host's error wording. Reset per request so an old failure never leaks.
$script:PreviewErrorDetails = $null
# Name of the op currently running; snapshot sidecars record it when no explicit
# label is given.
$script:CurrentOp = ''
# Server-mode progress frames: the id of the request being executed and the
# stdout writer the frames go to. Both stay at their empty values in one-shot
# mode, where the last stdout line must remain the single result the host reads.
$script:CurrentRequestId = 0
$script:ProgressOut = $null
# Entity dump cache: query/edit/layer/dim read paths work on one LISP pass over
# the space (dump.lsp) instead of per-entity COM round-trips. Entries are keyed
# by drawing fingerprint + layout; any edit changes DBMOD and misses the cache.
$script:EntityDumpCache = New-Object System.Collections.Specialized.OrderedDictionary
$script:EntityDumpCacheLimit = 4
$script:EntityDumpCacheTtlMs = 600000
# Journal of the SECURELOAD value that Invoke-LispCode lowered to 0. It is
# removed on success and used by the next request to restore the variable when
# an Esc/timeout interrupted the LISP before its own restore ran. The name is
# re-derived per request in Set-CadSessionState (session-tagged, K1).
$script:SecureLoadJournalPath = Join-Path $env:TEMP 'dsh-cad-secureload-default.json'
# Ops that never modify a drawing. Any other op drops the dump cache once it is
# about to run: DBMOD is only a modified/not-modified flag (it does not count
# edits), so a second edit while the flag is already set would otherwise leave a
# stale dump behind. Read-only ops keep the cache warm across consecutive reads.
$script:ReadOnlyOps = @(
    'ping', 'status', 'fingerprint', 'template_dir', 'environment', 'connect', 'recover', 'abort',
    'query', 'review', 'bench', 'preview', 'thumb', 'bom', 'layouts', 'title_scan', 'diff',
    'deliver_readback'
)

# ------------------------------------------------------- session and lock (K1)
# Every request from the host carries a sessionTag. Per-session state files under
# %TEMP% are suffixed with it, so two DSH sessions (or two plugin instances)
# cannot read or restore each other's interrupted-call state. A request from an
# older host, or from a test script, falls back to 'default' (the old behaviour).
$script:SessionTag = 'default'
$script:SessionId = ''
$script:SessionTagPattern = '^[A-Za-z0-9]{1,32}$'
# Cross-process lock: only one session may drive this AutoCAD instance at a
# time. The lock file names the holder; pid liveness plus a heartbeat tell a
# live holder apart from a crashed one. The environment variable below bypasses
# the guard for users who deliberately run several sessions against AutoCAD.
$script:CadLockPath = Join-Path $env:TEMP 'dsh-cad-acad.lock'
$script:CadLockOwned = $false
$script:CadLockCreatedUtc = [DateTime]::MinValue
$script:CadLockLastWriteUtc = [DateTime]::MinValue
$script:AllowMultiInstance = ($env:DSH_AUTO_CAD_ALLOW_MULTI_INSTANCE -eq '1')
$script:CadLockStaleSeconds = 90
$script:CadLockHeartbeatSeconds = 20
# Lineweight is an ACI index with a fixed set of legal values; anything else is
# rejected before it reaches COM.
$script:ValidLineweights = @(-3, -2, -1, 0, 5, 9, 13, 15, 18, 20, 25, 30, 35, 40, 50, 53, 60, 70, 80, 90, 100, 106, 120, 140, 158, 200, 211)
# AutoCAD releases this worker supports: 2026 = R25.1, 2027 = R26.0.
# Autodesk uses the same release number in the versioned COM ProgIDs
# (AutoCAD.Application.26.0 for 2027, AutoCAD.Application.25.1 for 2026).
$script:SupportedAcadReleases = @('R26.0', 'R25.1')

function Get-SessionStatePath([string]$BaseName) {
    return (Join-Path $env:TEMP ($BaseName + '-' + $script:SessionTag + '.json'))
}

function Resolve-StateReadPath([string]$OwnPath, [string]$BaseName) {
    # This session's own state file is preferred. When it does not exist (the host
    # restarted and got a new sessionTag, or an older plugin version wrote the
    # file) fall back to the newest file of that base name across sessions, so an
    # interrupted SECURELOAD/FILEDIA/variable journal is still restored instead of
    # being silently orphaned in %TEMP%.
    if (Test-Path -LiteralPath $OwnPath) { return $OwnPath }
    # Versions before the session tag wrote one fixed file per journal
    # (dsh-cad-secureload.json, dsh-cad-pending-vars.json, ...): an upgrade must
    # still restore the value that interrupted call left behind.
    $legacyPath = Join-Path $env:TEMP ($BaseName + '.json')
    if (Test-Path -LiteralPath $legacyPath) { return $legacyPath }
    $candidates = @()
    try {
        $candidates = @(Get-ChildItem -LiteralPath $env:TEMP -Filter ($BaseName + '-*.json') -File -ErrorAction SilentlyContinue |
            Sort-Object LastWriteTimeUtc -Descending)
    } catch { $candidates = @() }
    if ($candidates.Count -gt 0) { return $candidates[0].FullName }
    return ''
}

function Remove-StateFile([string]$Path) {
    if (-not $Path) { return }
    try {
        if (Test-Path -LiteralPath $Path) { Remove-Item -LiteralPath $Path -Force -ErrorAction SilentlyContinue }
    } catch { }
}

function Set-CadSessionState($Request) {
    $tag = ''
    if ($null -ne $Request) { try { $tag = [string]$Request.sessionTag } catch { $tag = '' } }
    if ($tag -and ($tag -match $script:SessionTagPattern)) { $script:SessionTag = $tag } else { $script:SessionTag = 'default' }
    $sid = ''
    if ($null -ne $Request) { try { $sid = [string]$Request.sessionId } catch { $sid = '' } }
    if ($sid.Length -gt 200) { $sid = $sid.Substring(0, 200) }
    $script:SessionId = $sid
    $script:SecureLoadJournalPath = Get-SessionStatePath 'dsh-cad-secureload'
    $script:JournalPath = Get-SessionStatePath 'dsh-cad-pending-vars'
    $script:PlotVarJournalPath = Get-SessionStatePath 'dsh-cad-plot-vars'
    $script:RecoverMarkerPath = Get-SessionStatePath 'dsh-cad-recover-needed'
    $script:PreOpCountsPath = Get-SessionStatePath 'dsh-cad-preop-counts'
}

function Read-CadLockRecord {
    try {
        if (-not (Test-Path -LiteralPath $script:CadLockPath)) { return $null }
        $text = [System.IO.File]::ReadAllText($script:CadLockPath, $script:Utf8)
        if (-not $text.Trim()) { return $null }
        return ($text | ConvertFrom-Json)
    } catch {
        # A half-written or corrupt lock is treated as free and taken over: it
        # must never block every later request.
        return $null
    }
}

function Test-CadLockOwnerAlive($Record) {
    $holderPid = 0
    try { $holderPid = [int]$Record.pid } catch { $holderPid = 0 }
    if ($holderPid -le 0) { return $false }
    if ($holderPid -eq $PID) { return $true }
    try { return ($null -ne (Get-Process -Id $holderPid -ErrorAction SilentlyContinue)) } catch { return $false }
}

function Get-CadLockHeartbeatAgeSeconds($Record) {
    $raw = $null
    try { $raw = $Record.heartbeat } catch { $raw = $null }
    if ($null -eq $raw) { return [double]::MaxValue }
    # ConvertFrom-Json turns an ISO-8601 string into [DateTime] in both PowerShell
    # editions, so handle both shapes.
    if ($raw -is [DateTime]) {
        try { return ([DateTime]::UtcNow - $raw.ToUniversalTime()).TotalSeconds } catch { return [double]::MaxValue }
    }
    $stamp = [string]$raw
    if (-not $stamp) { return [double]::MaxValue }
    try {
        $when = [DateTime]::Parse($stamp, [System.Globalization.CultureInfo]::InvariantCulture, [System.Globalization.DateTimeStyles]::RoundtripKind)
        return ([DateTime]::UtcNow - $when.ToUniversalTime()).TotalSeconds
    } catch {
        return [double]::MaxValue
    }
}

function Get-AcadProcessIdForLock {
    try {
        $procs = @(Get-Process -Name 'acad' -ErrorAction SilentlyContinue)
        if ($procs.Count -eq 1) { return [int]$procs[0].Id }
    } catch { }
    return 0
}

function Write-CadLock([int]$AcadPid) {
    $now = [DateTime]::UtcNow
    if ($script:CadLockCreatedUtc -eq [DateTime]::MinValue) { $script:CadLockCreatedUtc = $now }
    $payload = [ordered]@{
        sessionTag = $script:SessionTag
        sessionId  = $script:SessionId
        pid        = $PID
        acadPid    = $AcadPid
        at         = $script:CadLockCreatedUtc.ToString('o')
        heartbeat  = $now.ToString('o')
    }
    [System.IO.File]::WriteAllText($script:CadLockPath, ($payload | ConvertTo-Json -Compress), $script:Utf8)
    $script:CadLockOwned = $true
    $script:CadLockLastWriteUtc = $now
}

function Enter-AcadLock {
    if ($script:AllowMultiInstance) {
        $script:CadLockOwned = $false
        Warn 'AUTOCAD_LOCK_BYPASSED: DSH_AUTO_CAD_ALLOW_MULTI_INSTANCE=1 skips the cross-session AutoCAD lock; two sessions can now interleave COM calls against the same AutoCAD'
        return
    }
    try {
        $existing = Read-CadLockRecord
        if ($null -ne $existing) {
            $holderTag = ''
            try { $holderTag = [string]$existing.sessionTag } catch { $holderTag = '' }
            $holderPid = 0
            try { $holderPid = [int]$existing.pid } catch { $holderPid = 0 }
            if ($holderTag -and ($holderTag -eq $script:SessionTag)) {
                # Same session: refresh this request's heartbeat and keep the lock.
                Write-CadLock -AcadPid ([int]$existing.acadPid)
                return
            }
            if (Test-CadLockOwnerAlive $existing) {
                $age = Get-CadLockHeartbeatAgeSeconds $existing
                if ($age -lt $script:CadLockStaleSeconds) {
                    $ownerText = 'another DSH session'
                    if ($holderTag) { $ownerText = "another DSH session ('" + $holderTag + "')" }
                    throw ('AUTOCAD_LOCKED_BY_OTHER_SESSION: ' + $ownerText + ' is using AutoCAD right now (holder pid ' + $holderPid + ', last heartbeat ' + [int]$age + ' s ago). Wait for that session to finish, close it, or set DSH_AUTO_CAD_ALLOW_MULTI_INSTANCE=1 to bypass this guard.')
                }
            }
            # The holder is gone or its heartbeat is stale: take the lock over.
        }
        Write-CadLock -AcadPid (Get-AcadProcessIdForLock)
    } catch {
        $message = $_.Exception.Message
        if ($message -like 'AUTOCAD_LOCKED_BY_OTHER_SESSION*') { throw }
        # An unreadable lock file, an unwritable TEMP folder or a failed process
        # query must never fail the request itself.
        $script:CadLockOwned = $false
        Warn ('the cross-session AutoCAD lock could not be used: ' + $message)
    }
}

function Exit-AcadLock {
    # Release the lock when the request ends, so an idle daemon does not stay
    # "holder" until its heartbeat expires (which used to make a second session
    # take the lock over and then reject the original session's next request).
    if ($script:AllowMultiInstance) { return }
    if (-not $script:CadLockOwned) { return }
    try {
        $existing = Read-CadLockRecord
        if ($null -ne $existing) {
            $holderTag = ''
            try { $holderTag = [string]$existing.sessionTag } catch { $holderTag = '' }
            $holderPid = 0
            try { $holderPid = [int]$existing.pid } catch { $holderPid = 0 }
            # Only delete the file this request owns; another session may have
            # taken a stale lock over while this request was running.
            if ($holderTag -eq $script:SessionTag -and $holderPid -eq $PID) {
                Remove-StateFile $script:CadLockPath
            }
        }
    } catch { }
    $script:CadLockOwned = $false
}

function Update-CadLockHeartbeat {
    # Called from long-running code paths; the throttle keeps the cost negligible.
    if (-not $script:CadLockOwned) { return }
    $now = [DateTime]::UtcNow
    if (($now - $script:CadLockLastWriteUtc).TotalSeconds -lt $script:CadLockHeartbeatSeconds) { return }
    try {
        $existing = Read-CadLockRecord
        if ($null -ne $existing) {
            $holderTag = ''
            try { $holderTag = [string]$existing.sessionTag } catch { $holderTag = '' }
            $holderPid = 0
            try { $holderPid = [int]$existing.pid } catch { $holderPid = 0 }
            if ($holderTag -ne $script:SessionTag -or $holderPid -ne $PID) {
                # Another session took the stale lock over; stop refreshing it.
                $script:CadLockOwned = $false
                Warn 'the cross-session AutoCAD lock is now held by another session; this request may race with it'
                return
            }
        }
        $acadPid = 0
        if ($null -ne $existing) { try { $acadPid = [int]$existing.acadPid } catch { $acadPid = 0 } }
        Write-CadLock -AcadPid $acadPid
    } catch { }
}

function Write-Result([object]$payload) {
    $json = $payload | ConvertTo-Json -Depth 10 -Compress
    $bytes = $script:Utf8.GetBytes($json)
    $stdout = [Console]::OpenStandardOutput()
    $stdout.Write($bytes, 0, $bytes.Length)
    $stdout.Flush()
}

# One stdout line per progress event: {"id":<id>,"event":"progress","data":{...}}.
# The host matches them to the running request by id and keeps waiting for the
# real response. Only server mode has a request id and a persistent stdout writer;
# in one-shot mode this is a no-op so the host's last-line-is-the-result rule holds.
function Write-ProgressFrame([object]$Data) {
    if ($script:CurrentRequestId -le 0) { return }
    $out = $script:ProgressOut
    if ($null -eq $out) { return }
    try {
        $frame = [ordered]@{
            id    = [int]$script:CurrentRequestId
            event = 'progress'
            data  = $Data
        }
        $json = $frame | ConvertTo-Json -Depth 5 -Compress
        $bytes = $script:Utf8.GetBytes($json + [string][char]10)
        $out.Write($bytes, 0, $bytes.Length)
        $out.Flush()
    } catch {
        # A broken progress channel must never fail the operation itself.
        $script:ProgressOut = $null
    }
}

function Warn([string]$message) { $script:Warnings.Add($message) }

# ---------------------------------------------------------------- COM helpers

# COM error codes worth retrying: the server was busy / the call was rejected.
$script:TransientHResults = @(0x80010001, 0x8001010A, 0x8001010D)
# Permanent disconnect codes (0x80010108 RPC_E_DISCONNECTED, 0x80010007
# RPC_E_SERVER_DIED, 0x800401FD CO_E_OBJNOTCONNECTED): the drawing was closed or
# AutoCAD is exiting. Retrying them only burns the whole timeout and hides the
# real cause, so they fail immediately with an actionable message.
$script:PermanentHResults = @(0x80010108, 0x80010007, 0x800401FD)

function Com {
    param([scriptblock]$Block, [int]$TimeoutMs = 20000)
    # Long operations call COM repeatedly; the throttled heartbeat keeps the
    # cross-session lock fresh without one file write per COM call.
    Update-CadLockHeartbeat
    $sw = [System.Diagnostics.Stopwatch]::StartNew()
    $delay = 30
    while ($true) {
        try {
            $value = & $Block
            return [pscustomobject]@{ Ok = $true; Value = $value }
        } catch {
            $ex = $_.Exception
            $guard = 0
            while ($null -ne $ex.InnerException -and $guard -lt 6) {
                if ($ex -is [System.Runtime.InteropServices.COMException]) { break }
                $ex = $ex.InnerException
                $guard++
            }
            $hr = 0
            if ($ex -is [System.Runtime.InteropServices.COMException]) { $hr = [int]$ex.HResult }
            # The tables are written as Int32 hex literals, which PowerShell
            # parses as signed values; converting to UInt32 here would throw
            # before the decision and hide the real state. Mask with a positive
            # 64-bit value: `-band 0xFFFFFFFF` would sign-extend -1 and print a
            # 16-digit negative HRESULT.
            $unsigned = [long]$hr -band [long]4294967295
            $hex = $unsigned.ToString('X8')
            if ($script:PermanentHResults -contains $hr) {
                throw ("AutoCAD is no longer accepting automation calls (0x{0}): the drawing was closed or AutoCAD is shutting down. Call cad_connect to reconnect, then retry." -f $hex)
            }
            $retry = $script:TransientHResults -contains $hr
            if (-not $retry) { throw }
            if ($sw.ElapsedMilliseconds -ge $TimeoutMs) {
                throw ("AutoCAD kept rejecting the call for {0} ms (0x{1}). It is probably showing a dialog or still busy: close the dialog and retry." -f $TimeoutMs, $hex)
            }
            Start-Sleep -Milliseconds $delay
            if ($delay -lt 500) { $delay += 50 }
        }
    }
}

# ------------------------------------------------------- running-object table
# Marshal.GetActiveObject() was removed from .NET Core, so PowerShell 7 cannot
# attach to a running AutoCAD out of the box. The shim below calls oleaut32
# directly; it is compiled once and cached, and Windows PowerShell 5.1 never
# pays for it because the built-in call works there.

$script:HasMarshalGetActive = $null
$script:RotHelperReady = $null

function Test-MarshalGetActive {
    if ($null -eq $script:HasMarshalGetActive) {
        $found = $false
        try {
            $found = [bool](([System.Runtime.InteropServices.Marshal]).GetMethods() | Where-Object { $_.Name -eq 'GetActiveObject' })
        } catch { $found = $false }
        $script:HasMarshalGetActive = $found
    }
    return $script:HasMarshalGetActive
}

function Ensure-RotHelper {
    if ($null -ne $script:RotHelperReady) { return $script:RotHelperReady }
    if ('DshCadRot' -as [type]) { $script:RotHelperReady = $true; return $true }
    $source = @"
using System;
using System.Runtime.InteropServices;

public static class DshCadRot
{
    [DllImport("oleaut32.dll", PreserveSig = false)]
    private static extern void GetActiveObject(ref Guid rclsid, IntPtr pvReserved, [MarshalAs(UnmanagedType.IUnknown)] out object ppunk);

    [DllImport("ole32.dll")]
    private static extern int CLSIDFromProgID([MarshalAs(UnmanagedType.LPWStr)] string progId, out Guid clsid);

    public static object GetActive(string progId)
    {
        Guid clsid;
        int hr = CLSIDFromProgID(progId, out clsid);
        if (hr != 0) { Marshal.ThrowExceptionForHR(hr); }
        object result;
        GetActiveObject(ref clsid, IntPtr.Zero, out result);
        return result;
    }
}
"@
    # A cached assembly per PowerShell major version (a .NET Core build cannot be
    # loaded by 5.1 and vice versa). The cache lives in the plugin's own private
    # folder under LOCALAPPDATA, its name carries the source hash, and every load
    # is verified against a .sha256 sidecar. A DLL that does not match is deleted
    # and rebuilt; any failure falls back to an in-memory compile for this call.
    $major = $PSVersionTable.PSVersion.Major
    $sourceHash = ''
    try {
        $sha = [System.Security.Cryptography.SHA256]::Create()
        try { $sourceHash = ([System.BitConverter]::ToString($sha.ComputeHash([System.Text.Encoding]::UTF8.GetBytes($source)))).Replace('-', '').ToLowerInvariant() } finally { $sha.Dispose() }
    } catch { $sourceHash = '' }
    $cacheDir = ''
    try {
        $baseDir = $env:LOCALAPPDATA
        if (-not $baseDir) { $baseDir = $env:TEMP }
        $cacheDir = Join-Path (Join-Path $baseDir 'dsh-auto-cad') 'rot-helper'
        if (-not (Test-Path -LiteralPath $cacheDir)) { New-Item -ItemType Directory -Force -Path $cacheDir -ErrorAction Stop | Out-Null }
    } catch { $cacheDir = '' }
    if ($cacheDir) {
        $hashPrefix = 'srchash'
        if ($sourceHash) { $hashPrefix = $sourceHash.Substring(0, 16) }
        $dll = Join-Path $cacheDir ('dsh-cad-rot-' + $hashPrefix + '-ps' + $major + '.dll')
        $hashFile = $dll + '.sha256'
        if (Test-Path -LiteralPath $dll) {
            $expected = ''
            try { $expected = ([System.IO.File]::ReadAllText($hashFile, $script:Utf8)).Trim().ToLowerInvariant() } catch { $expected = '' }
            $actual = ''
            try { $actual = (Get-FileHash -LiteralPath $dll -Algorithm SHA256 -ErrorAction Stop).Hash.ToLowerInvariant() } catch { $actual = '' }
            if ($expected -and $actual -and ($expected -eq $actual)) {
                try { Add-Type -Path $dll -ErrorAction Stop; $script:RotHelperReady = $true; return $true } catch { }
            }
            # Missing sidecar or a hash mismatch: never load it, rebuild instead.
            try { Remove-Item -LiteralPath $dll -Force -ErrorAction SilentlyContinue } catch { }
            try { Remove-Item -LiteralPath $hashFile -Force -ErrorAction SilentlyContinue } catch { }
        }
        try {
            Add-Type -TypeDefinition $source -OutputAssembly $dll -ErrorAction Stop
            $actual = (Get-FileHash -LiteralPath $dll -Algorithm SHA256 -ErrorAction Stop).Hash.ToLowerInvariant()
            [System.IO.File]::WriteAllText($hashFile, $actual, $script:Utf8)
            Add-Type -Path $dll -ErrorAction Stop
            $script:RotHelperReady = $true
            return $true
        } catch {
            try { Remove-Item -LiteralPath $dll -Force -ErrorAction SilentlyContinue } catch { }
            try { Remove-Item -LiteralPath $hashFile -Force -ErrorAction SilentlyContinue } catch { }
        }
    }
    # A private compile folder can still be unavailable; an in-memory compile only
    # costs time on this one call.
    try { Add-Type -TypeDefinition $source -ErrorAction Stop; $script:RotHelperReady = $true; return $true } catch { }
    $script:RotHelperReady = $false
    return $false
}

function Get-ActiveComObject {
    param([string]$ProgId)
    if (Test-MarshalGetActive) {
        return [Runtime.InteropServices.Marshal]::GetActiveObject($ProgId)
    }
    if (-not (Ensure-RotHelper)) {
        throw 'cannot reach the running-object table: this PowerShell lacks Marshal.GetActiveObject and the P/Invoke shim could not be compiled'
    }
    return [DshCadRot]::GetActive($ProgId)
}

function Get-AcadApp {
    param([string[]]$ProgIds, [int]$TimeoutMs = 3000)
    # Record why an attach attempt failed. "AutoCAD is not running" and "AutoCAD
    # is running but refuses automation" need different user actions (starting a
    # second instance is wrong for the latter), so one record per ProgID is kept
    # for the caller instead of swallowing every COM error in an empty catch.
    $script:AcadAttachErrors.Clear()
    foreach ($progId in $ProgIds) {
        try {
            $r = Com -TimeoutMs $TimeoutMs -Block { Get-ActiveComObject -ProgId $progId }
            if ($null -ne $r.Value) { $script:AcadAttachErrors.Clear(); return $r.Value }
        } catch { Add-AcadAttachError -ProgId $progId -ErrorRecord $_ }
    }
    return $null
}

# Most recent attach failures (one per ProgID); see Get-AcadApp.
$script:AcadAttachErrors = New-Object System.Collections.Generic.List[object]

function Add-AcadAttachError {
    param([string]$ProgId, $ErrorRecord)
    $message = ''
    try { $message = [string]$ErrorRecord.Exception.Message } catch { $message = 'unknown COM error' }
    $hr = 0
    try {
        $ex = $ErrorRecord.Exception
        $guard = 0
        while ($null -ne $ex.InnerException -and $guard -lt 6) {
            if ($ex -is [System.Runtime.InteropServices.COMException]) { break }
            $ex = $ex.InnerException
            $guard++
        }
        if ($ex -is [System.Runtime.InteropServices.COMException]) { $hr = [int]$ex.HResult }
    } catch { $hr = 0 }
    $hex = ''
    $category = 'unknown'
    if ($hr -ne 0) {
        # `-band 0xFFFFFFFF` sign-extends the Int32 -1 literal and would print a
        # 16-digit negative HRESULT; mask with a positive 64-bit value instead.
        $unsigned = [long]$hr -band [long]4294967295
        $hex = '0x' + $unsigned.ToString('X8')
        # MK_E_UNAVAILABLE / REGDB_E_CLASSNOTREG mean no instance is registered in
        # the running-object table, i.e. AutoCAD really is not running.
        if ($hr -eq 0x800401E3 -or $hr -eq 0x80040154) { $category = 'not-running' }
        elseif ($hr -eq 0x80070005) { $category = 'access-denied' }
        elseif ($hr -eq 0x80080005) { $category = 'server-busy' }
        elseif (($script:TransientHResults -contains $hr) -or $hr -eq 0x80004005) { $category = 'busy' }
        else { $category = 'com-error' }
    } elseif ($message -like '*running-object table*') {
        $category = 'rot-unavailable'
    } elseif ($message -like '*did not finish within*' -or $message -like '*kept rejecting*') {
        $category = 'busy'
    }
    $script:AcadAttachErrors.Add([ordered]@{
            progId   = $ProgId
            hresult  = $hex
            category = $category
            message  = $message
        })
}

# Summarises "is an AutoCAD process running, and why did attaching fail": the
# caller passes the Op-Environment probe when it already has one (it reports
# processId without an extra process query).
function Get-AcadAttachFailure {
    param([object]$Probe)
    $running = $false
    $processId = 0
    if ($null -ne $Probe) {
        try { $running = [bool]$Probe.autocad.running } catch { $running = $false }
        try { $processId = [int]$Probe.autocad.processId } catch { $processId = 0 }
    } else {
        try {
            $proc = @(Get-Process -Name acad -ErrorAction SilentlyContinue | Select-Object -First 1)
            if ($proc.Count -gt 0 -and $null -ne $proc[0]) {
                $running = $true
                $processId = [int]$proc[0].Id
            }
        } catch { }
    }
    $lastError = ''
    $hresult = ''
    $category = ''
    foreach ($entry in $script:AcadAttachErrors) {
        if (-not $lastError) { $lastError = [string]$entry.message }
        if (-not $hresult) { $hresult = [string]$entry.hresult }
        if (-not $category) { $category = [string]$entry.category }
        # A specific reason (denied/busy/ROT) explains the failure better than the
        # generic "not registered" of the last fallback ProgID.
        if ([string]$entry.category -and [string]$entry.category -ne 'not-running') {
            $lastError = [string]$entry.message
            $hresult = [string]$entry.hresult
            $category = [string]$entry.category
            break
        }
    }
    return [ordered]@{
        running   = $running
        processId = $processId
        lastError = $lastError
        hresult   = $hresult
        category  = $category
    }
}

function Get-AcadAttachFailureMessage {
    param($Failure)
    $pidText = ''
    if ($null -ne $Failure -and [int]$Failure.processId -gt 0) { $pidText = ' (pid ' + [int]$Failure.processId + ')' }
    $detailText = ''
    if ($null -ne $Failure) {
        if ([string]$Failure.hresult) { $detailText = ' [' + [string]$Failure.hresult + ']' }
        if ([string]$Failure.lastError) { $detailText += ' ' + [string]$Failure.lastError }
    }
    $text = 'AUTOCAD_BUSY: AutoCAD is running' + $pidText + ' but is not accepting automation calls from this process' + $detailText + '. '
    $category = ''
    if ($null -ne $Failure) { $category = [string]$Failure.category }
    switch ($category) {
        'access-denied' {
            $text += 'The usual cause is a privilege mismatch: AutoCAD was started as administrator while DSH runs normally (or the other way round). Restart AutoCAD with the same privileges as DSH, then retry; if a dialog is open, call cad_connect with recover=true. Do not call cad_connect with start=true: it would open a second AutoCAD instance.'
        }
        'rot-unavailable' {
            $text += 'This PowerShell cannot reach the running-object table (Marshal.GetActiveObject is unavailable and the P/Invoke shim could not be compiled). Use the 64-bit Windows PowerShell 5.1 or PowerShell 7 with Add-Type allowed, then retry. Do not start a second instance.'
        }
        'server-busy' {
            $text += 'AutoCAD is probably still starting up. Wait until its window has finished loading and retry. Do not start a second instance.'
        }
        'busy' {
            $text += 'It is probably still starting or busy with a dialog or an active command. Wait a few seconds and retry; if a dialog is open, call cad_connect with recover=true (it presses Esc), then retry. Do not start a second instance.'
        }
        default {
            $text += 'Wait a few seconds and retry; if a dialog is open, call cad_connect with recover=true. If the acad.exe process is a crashed remnant that no longer responds, end it in Task Manager and retry with cad_connect start=true (that is the only case where starting a new instance is correct).'
        }
    }
    return $text
}

function Start-AcadApp {
    param([string]$ProgId, [string]$AcadPath, [int]$TimeoutMs = 180000)
    if ($AcadPath) {
        $fullPath = ''
        try { $fullPath = [System.IO.Path]::GetFullPath($AcadPath) } catch { throw ("invalid acadPath: $AcadPath") }
        if (-not (Test-Path -LiteralPath $fullPath -PathType Leaf)) { throw "AutoCAD executable not found: $fullPath" }
        $leaf = [System.IO.Path]::GetFileName($fullPath)
        if (-not $leaf.Equals('acad.exe', [System.StringComparison]::OrdinalIgnoreCase)) {
            throw ("acadPath must be the full path to acad.exe (got '" + $leaf + "'); script files such as .bat/.cmd/.ps1 and any other executable are refused")
        }
        # Verify against the registered install location (or Program Files) when a
        # registry record exists; without one, the acad.exe basename check above
        # is the only thing that can be verified.
        $acadLocations = New-Object System.Collections.Generic.List[string]
        try {
            foreach ($item in @(Get-ItemProperty -Path 'HKLM:\SOFTWARE\Autodesk\AutoCAD\*\*' -Name 'AcadLocation' -ErrorAction SilentlyContinue)) {
                $location = ''
                try { $location = [string]$item.AcadLocation } catch { $location = '' }
                if ($location -and (Test-Path -LiteralPath $location -PathType Container)) {
                    try { $acadLocations.Add([System.IO.Path]::GetFullPath($location)) } catch { }
                }
            }
        } catch { }
        $allowed = ($acadLocations.Count -eq 0)
        if (-not $allowed) {
            foreach ($location in $acadLocations) {
                $prefix = $location.TrimEnd('\') + '\'
                if ($fullPath.StartsWith($prefix, [System.StringComparison]::OrdinalIgnoreCase)) { $allowed = $true; break }
            }
        }
        if (-not $allowed) {
            foreach ($programRoot in @($env:ProgramFiles, ${env:ProgramFiles(x86)})) {
                if (-not $programRoot) { continue }
                $prefix = $programRoot.TrimEnd('\') + '\'
                if ($fullPath.StartsWith($prefix, [System.StringComparison]::OrdinalIgnoreCase)) { $allowed = $true; break }
            }
        }
        if (-not $allowed) {
            throw ("acadPath is outside the registered AutoCAD install folders and Program Files: $fullPath; refusing to start an arbitrary executable")
        }
        Start-Process -FilePath $fullPath -ErrorAction Stop | Out-Null
    } else {
        try {
            $created = New-Object -ComObject $ProgId
            if ($null -ne $created) { return $created }
        } catch {
            Warn ("COM start via {0} failed: {1}" -f $ProgId, $_.Exception.Message)
        }
    }
    $sw = [System.Diagnostics.Stopwatch]::StartNew()
    while ($sw.ElapsedMilliseconds -lt $TimeoutMs) {
        $app = Get-AcadApp -ProgIds @($ProgId, 'AutoCAD.Application') -TimeoutMs 1500
        if ($null -ne $app) { return $app }
        Start-Sleep -Milliseconds 500
    }
    throw ("AutoCAD did not register its automation interface within {0} s." -f [int]($TimeoutMs / 1000))
}

function Wait-ModelSpace {
    param($Document, [int]$TimeoutMs = 15000)
    $sw = [System.Diagnostics.Stopwatch]::StartNew()
    while ($sw.ElapsedMilliseconds -lt $TimeoutMs) {
        try {
            $ms = $Document.ModelSpace
            # The unary comma matters: returning the COM collection directly lets
            # PowerShell enumerate it, so an EMPTY model space comes back as $null
            # and every call on a blank drawing waited the full timeout.
            if ($null -ne $ms) { return ,$ms }
        } catch { }
        Start-Sleep -Milliseconds 120
    }
    return $null
}

function New-AcadDocument {
    param($App, [string]$Template, [int]$TimeoutMs = 30000)
    $before = [int](Com { $App.Documents.Count }).Value
    $sw = [System.Diagnostics.Stopwatch]::StartNew()
    if ($Template) {
        $doc = (Com { $App.Documents.Add($Template) }).Value
    } else {
        $null = Com { $App.Documents.Add() }
        $doc = $null
    }
    while ($sw.ElapsedMilliseconds -lt $TimeoutMs) {
        if ($null -eq $doc) { try { $doc = $App.ActiveDocument } catch { } }
        if ($null -ne $doc -and $null -ne (Wait-ModelSpace -Document $doc -TimeoutMs 600)) { return $doc }
        if ([int](Com { $App.Documents.Count }).Value -gt $before -and $null -eq $doc) {
            try { $doc = $App.ActiveDocument } catch { }
        }
        Start-Sleep -Milliseconds 150
    }
    if ($null -ne $doc) { return $doc }
    throw 'AutoCAD created no document (a start tab or an open dialog may be blocking it).'
}

function Get-AcadDocument {
    param($App, [int]$TimeoutMs = 15000)
    $sw = [System.Diagnostics.Stopwatch]::StartNew()
    while ($sw.ElapsedMilliseconds -lt $TimeoutMs) {
        try { $doc = $App.ActiveDocument } catch { $doc = $null }
        if ($null -ne $doc -and $null -ne (Wait-ModelSpace -Document $doc -TimeoutMs 500)) { return $doc }
        Start-Sleep -Milliseconds 150
    }
    if ($null -eq $doc) { throw 'AutoCAD has no active document. Open or create a drawing first.' }
    return $doc
}

function Get-ProgIdCandidates([string]$Preferred) {
    $list = New-Object System.Collections.Generic.List[string]
    if ($Preferred) { $list.Add($Preferred) }
    $list.Add('AutoCAD.Application.26.0')
    $list.Add('AutoCAD.Application.26')
    $list.Add('AutoCAD.Application.25.1')
    $list.Add('AutoCAD.Application.25')
    $list.Add('AutoCAD.Application.25.0')
    $list.Add('AutoCAD.Application.24.3')
    $list.Add('AutoCAD.Application.24.2')
    $list.Add('AutoCAD.Application.24.1')
    $list.Add('AutoCAD.Application.24.0')
    $list.Add('AutoCAD.Application')
    return $list.ToArray()
}

function Connect-Acad {
    param([bool]$Start = $false, [bool]$Visible = $true, [string]$AcadPath, [string]$ProgId, [int]$TimeoutMs = 180000)
    $candidates = @(Get-ProgIdCandidates $ProgId)
    $app = $null
    # The dispatch probe already tried once and recorded why it failed. When an
    # AutoCAD process exists, starting another instance would be wrong: retry the
    # attach with a longer window and press Esc once (a dialog blocks COM) before
    # reporting AUTOCAD_BUSY.
    $failureBefore = Get-AcadAttachFailure
    if ([bool]$failureBefore.running) {
        $app = Get-AcadApp -ProgIds $candidates -TimeoutMs 6000
        if ($null -eq $app) {
            $failure = Get-AcadAttachFailure
            if ([string]$failure.category -ne 'access-denied' -and [string]$failure.category -ne 'rot-unavailable') {
                $esc = Invoke-AcadEsc -Presses 2 -Enter
                if ($esc.attempted) {
                    Start-Sleep -Milliseconds 800
                    $app = Get-AcadApp -ProgIds $candidates -TimeoutMs 6000
                }
            }
            if ($null -eq $app) { throw (Get-AcadAttachFailureMessage -Failure (Get-AcadAttachFailure)) }
        }
    } else {
        $app = Get-AcadApp -ProgIds $candidates -TimeoutMs 2500
    }
    $started = $false
    if ($null -eq $app) {
        if (-not $Start) {
            throw 'No running AutoCAD automation instance was found. Call cad_connect with start=true to launch AutoCAD 2026 or 2027.'
        }
        $effectiveProgId = 'AutoCAD.Application'
        if ($ProgId) { $effectiveProgId = $ProgId }
        $app = Start-AcadApp -ProgId $effectiveProgId -AcadPath $AcadPath -TimeoutMs $TimeoutMs
        $started = $true
    }
    # The visible flag is honored in both directions for an instance this call
    # started; an already running instance is only forced visible when asked, so
    # connecting never hides a window the user is working in.
    if ($started) {
        try { $app.Visible = [bool]$Visible } catch { }
    } elseif ($Visible) {
        try { $app.Visible = $true } catch { }
    }
    $doc = $null
    if ([int](Com { $app.Documents.Count }).Value -eq 0) { $doc = New-AcadDocument -App $app }
    else { $doc = Get-AcadDocument -App $app }
    return [pscustomobject]@{ App = $app; Document = $doc; Started = $started }
}

# --------------------------------------------------------- UI recovery helpers
# While AutoCAD sits at a command prompt it rejects EVERY COM call, including
# SendCommand, so the only way out is a real Esc keypress in its window.

$script:UiHelpersLoaded = $false

function Ensure-UiHelpers {
    if ($script:UiHelpersLoaded) { return $true }
    try { Add-Type -AssemblyName System.Windows.Forms -ErrorAction Stop | Out-Null } catch { }
    $src = @"
using System;
using System.Text;
using System.Runtime.InteropServices;
public class DshCadFocus {
  public delegate bool EnumProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr lp);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetClassNameW(IntPtr hWnd, StringBuilder sb, int max);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int cmd);
  [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint a, uint b, bool f);
  [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
  [DllImport("user32.dll")] public static extern IntPtr SetFocus(IntPtr hWnd);
  public static IntPtr FindFrame(uint pid) {
    IntPtr found = IntPtr.Zero;
    EnumWindows((h, l) => {
      uint p; GetWindowThreadProcessId(h, out p);
      if (p == pid) {
        var c = new StringBuilder(256); GetClassNameW(h, c, 256);
        if (c.ToString().StartsWith("AfxMDIFrame")) { found = h; return false; }
      }
      return true;
    }, IntPtr.Zero);
    return found;
  }
  public static bool Focus(IntPtr hWnd) {
    IntPtr fg = GetForegroundWindow();
    uint fgPid; uint fgThread = GetWindowThreadProcessId(fg, out fgPid);
    uint me = GetCurrentThreadId();
    bool attached = false;
    try {
      if (fgThread != me) { attached = AttachThreadInput(me, fgThread, true); }
      ShowWindow(hWnd, 9);
      BringWindowToTop(hWnd);
      SetForegroundWindow(hWnd);
      SetFocus(hWnd);
    } finally {
      if (attached) { AttachThreadInput(me, fgThread, false); }
    }
    return GetForegroundWindow() == hWnd;
  }
  public static uint GetWindowPid(IntPtr hWnd) {
    uint pid; GetWindowThreadProcessId(hWnd, out pid); return pid;
  }
  public static bool IsForeground(IntPtr hWnd) {
    return GetForegroundWindow() == hWnd;
  }
  // A modal message box uses the dialog class #32770; Enter must only be
  // pressed when one is really open (Enter on an idle command line repeats the
  // last command).
  public static bool HasDialog(uint pid) {
    bool found = false;
    EnumWindows((h, l) => {
      uint p; GetWindowThreadProcessId(h, out p);
      if (p == pid) {
        var c = new StringBuilder(64); GetClassNameW(h, c, 64);
        if (c.ToString() == "#32770") { found = true; return false; }
      }
      return true;
    }, IntPtr.Zero);
    return found;
  }
  [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam);
  // v0.45.1 B2: SendKeys cannot dismiss a modal dialog once the AutoCAD frame is
  // disabled by it (the keys go to a disabled window and are dropped). Post
  // WM_CLOSE straight to every #32770 dialog owned by this AutoCAD process; that
  // is the same as clicking the dialog's close box (it never presses a "save"
  // default button), and report how many windows were hit.
  public static int CloseDialogs(uint pid) {
    int closed = 0;
    EnumWindows((h, l) => {
      uint p; GetWindowThreadProcessId(h, out p);
      if (p == pid) {
        var c = new StringBuilder(64); GetClassNameW(h, c, 64);
        if (c.ToString() == "#32770") {
          PostMessage(h, 0x0010, IntPtr.Zero, IntPtr.Zero); // WM_CLOSE
          closed++;
        }
      }
      return true;
    }, IntPtr.Zero);
    return closed;
  }
}
"@
    try { Add-Type -TypeDefinition $src -ErrorAction Stop } catch { return $false }
    $script:UiHelpersLoaded = $true
    return $true
}

# Resolve the acad.exe process the attached automation object belongs to. Using
# the first acad.exe process is wrong when several instances or AutoCAD versions
# run at the same time: the keys then land in another instance, or in whatever
# window happens to be in the foreground.
function Get-AcadAutomationProcess {
    param($App)
    if (-not (Ensure-UiHelpers)) {
        return [ordered]@{ Proc = $null; Frame = [IntPtr]::Zero; Pid = 0; Reason = 'UI automation helpers are unavailable on this system' }
    }
    $hwndValue = 0
    if ($null -ne $App) {
        try { $hwndValue = [int64](Com -TimeoutMs 3000 -Block { $App.HWND }).Value } catch { $hwndValue = 0 }
    }
    if ($hwndValue -ne 0) {
        $hwnd = [IntPtr]$hwndValue
        $targetPid = 0
        try { $targetPid = [int][DshCadFocus]::GetWindowPid($hwnd) } catch { $targetPid = 0 }
        if ($targetPid -gt 0) {
            $proc = Get-Process -Id $targetPid -ErrorAction SilentlyContinue
            if ($null -ne $proc) {
                $frame = [DshCadFocus]::FindFrame([uint32]$targetPid)
                if ($frame -eq [IntPtr]::Zero) { $frame = $hwnd }
                return [ordered]@{ Proc = $proc; Frame = $frame; Pid = $targetPid; Reason = '' }
            }
        }
    }
    # Fallback for cleanup paths that only have a Document object: act only when
    # a single acad.exe is running, otherwise stay out of the way.
    $procs = @(Get-Process -Name acad -ErrorAction SilentlyContinue)
    if ($procs.Count -eq 0) {
        return [ordered]@{ Proc = $null; Frame = [IntPtr]::Zero; Pid = 0; Reason = 'acad.exe is not running' }
    }
    if ($procs.Count -gt 1) {
        return [ordered]@{ Proc = $null; Frame = [IntPtr]::Zero; Pid = 0; Reason = ('several acad.exe instances are running (' + $procs.Count + ') and the automation instance could not be identified; press Esc in the right AutoCAD window manually') }
    }
    $frame = [DshCadFocus]::FindFrame([uint32]$procs[0].Id)
    if ($frame -eq [IntPtr]::Zero) {
        return [ordered]@{ Proc = $null; Frame = [IntPtr]::Zero; Pid = [int]$procs[0].Id; Reason = 'the AutoCAD main window was not found' }
    }
    return [ordered]@{ Proc = $procs[0]; Frame = $frame; Pid = [int]$procs[0].Id; Reason = '' }
}

function Invoke-AcadEsc {
    param([int]$Presses = 2, [switch]$Enter, $App)
    $target = Get-AcadAutomationProcess -App $App
    if ($null -eq $target.Proc) {
        return [ordered]@{ attempted = $false; focused = $false; enter = $false; dialog = $false; reason = $target.Reason }
    }
    $frame = $target.Frame
    if ($frame -eq [IntPtr]::Zero) {
        return [ordered]@{ attempted = $false; focused = $false; enter = $false; dialog = $false; pid = $target.Pid; reason = 'the AutoCAD main window was not found' }
    }
    $focused = $false
    try { $focused = [DshCadFocus]::Focus($frame) } catch { $focused = $false }
    if (-not $focused) {
        # Sending keys without the target window in the foreground would type
        # into whatever application currently has focus.
        return [ordered]@{ attempted = $false; focused = $false; enter = $false; dialog = $false; pid = $target.Pid; reason = 'could not bring the AutoCAD window to the foreground, so no keys were pressed (a locked desktop, a minimized window or a different privilege level can cause this)' }
    }
    Start-Sleep -Milliseconds 400
    $foreground = [IntPtr]::Zero
    try { $foreground = [DshCadFocus]::GetForegroundWindow() } catch { }
    if ($foreground -ne $frame) {
        return [ordered]@{ attempted = $false; focused = $false; enter = $false; dialog = $false; pid = $target.Pid; reason = 'the AutoCAD window did not keep the foreground, so no keys were pressed' }
    }
    $dialogBefore = $false
    try { $dialogBefore = [bool][DshCadFocus]::HasDialog([uint32]$target.Pid) } catch { $dialogBefore = $false }
    for ($i = 0; $i -lt $Presses; $i++) {
        try { [System.Windows.Forms.SendKeys]::SendWait('{ESC}') } catch { }
        Start-Sleep -Milliseconds 350
    }
    # Enter is only sent when a modal #32770 dialog is still open: on an idle
    # command line Enter repeats the last command and can enter a new prompt
    # instead of clearing the old one.
    $dialogAfter = $false
    try { $dialogAfter = [bool][DshCadFocus]::HasDialog([uint32]$target.Pid) } catch { $dialogAfter = $false }
    $enterSent = $false
    if ($Enter -and $dialogAfter) {
        try { [System.Windows.Forms.SendKeys]::SendWait('{ENTER}'); $enterSent = $true } catch { }
        Start-Sleep -Milliseconds 350
    }
    return [ordered]@{
        attempted = $true
        focused   = $true
        enter     = $enterSent
        dialog    = ($dialogBefore -or $dialogAfter)
        pid       = $target.Pid
        presses   = $Presses
    }
}

# ------------------------------------------------------- abort / recover (B2)
# v0.45.1 B2: while AutoCAD is parked at a command prompt it exposes NO document
# to COM on this build (Documents.Count answers 0 and ActiveDocument is null), so
# the counters can only be sampled on a side that is still readable. `recover`
# therefore says exactly what it could prove instead of reporting a bare success:
#   1. snapshot the entity / named-object counters (the same ones cad_query count
#      reports);
#   2. abort (Esc; Enter only for a real #32770 dialog) until CMDACTIVE is 0, at
#      most three times with 1 s / 2 s backoff and a 5 s poll each;
#   3. snapshot again and compare. CMDACTIVE=0 plus unchanged counters is the only
#      "recovered and not dirty" answer; when the counters were hidden by the
#      stuck prompt the result reports countsCompared=false instead of guessing.
# `abort` is the primitive behind it (internal op, no tool): idempotent, no
# backup, no snapshot, and it touches nothing but the Esc that cancels the
# interrupted command.

function Get-CadCommandState {
    # CMDACTIVE, or $null when it cannot be read (stuck prompt that hides the
    # document, modal dialog, no drawing open). $null is NOT "idle".
    param($App)
    try {
        $doc = $App.ActiveDocument
        if ($null -eq $doc) { return $null }
        return [int](Com -TimeoutMs 1500 -Block { $doc.GetVariable('CMDACTIVE') }).Value
    } catch { return $null }
}

function Get-CadLastPrompt {
    # LASTPROMPT of the active document, '' when unreadable. The interrupted
    # command's last prompt is the evidence a caller can show to a user.
    param($App)
    try {
        $doc = $App.ActiveDocument
        if ($null -eq $doc) { return '' }
        $value = (Com -TimeoutMs 1500 -Block { $doc.GetVariable('LASTPROMPT') }).Value
        if ($null -eq $value) { return '' }
        return ([string]$value).Trim()
    } catch { return '' }
}

function Get-DrawingCountSnapshot {
    # Entity counts of model + paper space and the named-object total (layers,
    # blocks, linetypes, text styles, dim styles, layouts): the same units that
    # cad_query count and the A2 change summary use. $null when no document is
    # exposed to COM, which is the normal shape of a stuck prompt.
    #
    # Every value must be read successfully AND the document must have a name: a
    # parked AutoCAD can hand back a document object whose properties all fail or
    # read as empty. Accepting that as a real snapshot made the before/after
    # comparison report a fake change (all zeros -> real counts), which then looked
    # like documentDirty=true on a drawing that was never touched.
    param($App)
    try { $doc = $App.ActiveDocument } catch { $doc = $null }
    if ($null -eq $doc) { return $null }
    $name = ''
    try { $name = [string](Com -TimeoutMs 1200 -Block { $doc.Name }).Value } catch { return $null }
    if (-not $name) { return $null }
    $read = $null
    try {
        $read = (Com -TimeoutMs 6000 -Block {
            $named = 0
            $named += [int]$doc.Layers.Count
            $named += [int]$doc.Blocks.Count
            $named += [int]$doc.Linetypes.Count
            $named += [int]$doc.TextStyles.Count
            $named += [int]$doc.DimStyles.Count
            $named += [int]$doc.Layouts.Count
            [ordered]@{
                fullName     = [string]$doc.FullName
                model        = [int]$doc.ModelSpace.Count
                paper        = [int]$doc.PaperSpace.Count
                namedObjects = $named
                saved        = [bool]$doc.Saved
            }
        }).Value
    } catch { return $null }
    if ($null -eq $read) { return $null }
    return [ordered]@{
        document     = $name
        fullName     = [string]$read.fullName
        model        = [int]$read.model
        paper        = [int]$read.paper
        namedObjects = [int]$read.namedObjects
        saved        = [bool]$read.saved
    }
}

function Get-CountDelta {
    # Field-by-field difference of two snapshots; $null when one side is missing.
    param($Before, $After)
    if ($null -eq $Before -or $null -eq $After) { return $null }
    return [ordered]@{
        model        = [int]$After.model - [int]$Before.model
        paper        = [int]$After.paper - [int]$Before.paper
        namedObjects = [int]$After.namedObjects - [int]$Before.namedObjects
    }
}

function Get-CountDeltaChanged {
    # $null when there is nothing to compare, otherwise did anything change?
    param($Delta)
    if ($null -eq $Delta) { return $null }
    return ([int]$Delta.model -ne 0 -or [int]$Delta.paper -ne 0 -or [int]$Delta.namedObjects -ne 0)
}

function Test-AcadDialogOpen {
    # Is a modal #32770 dialog owned by the automation instance? Such a dialog is
    # a "needed" state even when CMDACTIVE still reads 0.
    param($App)
    try {
        $target = Get-AcadAutomationProcess -App $App
        if ($null -eq $target.Proc) { return $false }
        return [bool][DshCadFocus]::HasDialog([uint32]$target.Pid)
    } catch { return $false }
}

# The pre-op counter record (v0.45.1 B2). A command/LISP can hang, or the host
# watchdog can kill the worker, AFTER AutoCAD has already modified the drawing; a
# parked AutoCAD then hides the document from COM, so recover cannot sample a
# "before" state any more. cad_command / cad_lisp therefore write the counters down
# before handing work to AutoCAD and clear them when the op completes normally. A
# record that survives means "that op never reported back", and recover compares
# the live counters against it.
function Write-PreOpCountSnapshot {
    param($App, [string]$Op)
    $snapshot = Get-DrawingCountSnapshot -App $App
    if ($null -eq $snapshot) { return $false }
    $payload = [ordered]@{
        op           = $Op
        document     = [string]$snapshot.document
        fullName     = [string]$snapshot.fullName
        model        = [int]$snapshot.model
        paper        = [int]$snapshot.paper
        namedObjects = [int]$snapshot.namedObjects
        saved        = $snapshot.saved
        at           = (Get-Date).ToString('o')
    }
    try {
        [System.IO.File]::WriteAllText($script:PreOpCountsPath, ($payload | ConvertTo-Json -Compress -Depth 5), $script:Utf8)
        return $true
    } catch { return $false }
}

function Clear-PreOpCountSnapshot {
    # Delete the file actually read (another session tag / legacy name after a
    # host restart) as well as this session's own path, so a consumed record does
    # not keep reporting the same finding forever.
    if ($script:PreOpCountsLoadedPath) { Remove-StateFile $script:PreOpCountsLoadedPath }
    $script:PreOpCountsLoadedPath = ''
    Remove-StateFile $script:PreOpCountsPath
}

function Read-PreOpCountSnapshot {
    # The recorded pre-op counters for the active drawing, or $null when there is
    # no record, it is older than ten minutes, it is damaged, or it describes a
    # different drawing (full path first, file name as the fallback). A stale or
    # foreign record is ignored instead of becoming a fake "the drawing changed".
    #
    # Freshness comes from the file's LastWriteTimeUtc: re-parsing the "at" string
    # goes through JSON/culture coercion and can shift an ISO instant by the UTC
    # offset (the same trap the recover marker had), while the file time is exact.
    param([string]$Document, [string]$FullName)
    $path = Resolve-StateReadPath -OwnPath $script:PreOpCountsPath -BaseName 'dsh-cad-preop-counts'
    $script:PreOpCountsLoadedPath = ''
    if (-not $path) { return $null }
    $record = $null
    try { $record = Get-Content -LiteralPath $path -Raw -Encoding UTF8 | ConvertFrom-Json } catch { return $null }
    if ($null -eq $record) { return $null }
    $writtenAt = $null
    try { $writtenAt = (Get-Item -LiteralPath $path -ErrorAction Stop).LastWriteTimeUtc } catch { return $null }
    if ($null -eq $writtenAt) { return $null }
    $ageSeconds = ([DateTime]::UtcNow - $writtenAt).TotalSeconds
    if ($ageSeconds -lt -5 -or $ageSeconds -gt 600) { return $null }
    # A damaged record must not be read as "all counters are 0": every counter has
    # to be a real non-negative number, otherwise recover would report a fake delta.
    $model = -1
    $paper = -1
    $named = -1
    try {
        $model = [int]$record.model
        $paper = [int]$record.paper
        $named = [int]$record.namedObjects
    } catch { return $null }
    if ($model -lt 0 -or $paper -lt 0 -or $named -lt 0) { return $null }
    $recordDocument = [string]$record.document
    $recordFullName = ''
    try { $recordFullName = [string]$record.fullName } catch { $recordFullName = '' }
    if ($Document -or $FullName) {
        $matched = $false
        if ($recordFullName -and $FullName) {
            $matched = $recordFullName.Equals($FullName, [System.StringComparison]::OrdinalIgnoreCase)
        } else {
            $matched = (-not $Document) -or (-not $recordDocument) -or $recordDocument.Equals($Document, [System.StringComparison]::OrdinalIgnoreCase)
        }
        if (-not $matched) { return $null }
    }
    $script:PreOpCountsLoadedPath = $path
    return [ordered]@{
        document     = $recordDocument
        model        = $model
        paper        = $paper
        namedObjects = $named
        saved        = $record.saved
        op           = [string]$record.op
        at           = [string]$record.at
        ageSeconds   = [int][Math]::Round($ageSeconds)
    }
}

function Op-Abort {
    # Clear a command prompt / dialog and report what could be verified. Idempotent:
    # an idle AutoCAD returns needed=false without pressing anything. Never writes
    # a backup or a snapshot and never edits the drawing.
    param($App, [int]$TimeoutMs = 5000)
    $sw = [System.Diagnostics.Stopwatch]::StartNew()
    $stateBefore = Get-CadCommandState -App $App
    $promptBefore = Get-CadLastPrompt -App $App
    # A modal #32770 dialog is a "needed" state even when CMDACTIVE reads 0 (a
    # message box is not a command). Detect it up front so the idle fast path does
    # not skip it.
    $targetInfo = $null
    $dialogOpen = $false
    try {
        $targetInfo = Get-AcadAutomationProcess -App $App
        if ($null -ne $targetInfo.Proc) { $dialogOpen = [bool][DshCadFocus]::HasDialog([uint32]$targetInfo.Pid) }
    } catch { $dialogOpen = $false }
    if (-not $dialogOpen -and $null -ne $stateBefore -and $stateBefore -eq 0) {
        # Idle and no dialog: a pending "a call was killed" marker is stale now.
        Clear-RecoverMarker
        $idle = [ordered]@{
            cmdactive    = 0
            needed       = $false
            attempted    = $false
            document     = ''
            lastPrompt   = $promptBefore
            entities     = $null
            blocks       = $null
            dialog       = $false
            dialogClosed = 0
            elapsedMs    = [int]$sw.ElapsedMilliseconds
            note         = 'AutoCAD was already idle (CMDACTIVE=0); no keys were pressed.'
        }
        $idleCounts = Get-DrawingCountSnapshot -App $App
        if ($null -ne $idleCounts) {
            $idle['document'] = [string]$idleCounts.document
            $idle['entities'] = [ordered]@{ model = [int]$idleCounts.model; paper = [int]$idleCounts.paper }
            $idle['blocks'] = [int]$idleCounts.namedObjects
        }
        return $idle
    }
    # Esc clears a command prompt. Enter is only pressed for a real modal dialog
    # (the helper checks the #32770 dialog class): Enter on an idle command line
    # repeats the last command and can enter a new prompt instead of clearing it.
    $esc = Invoke-AcadEsc -Presses 2 -Enter -App $App
    $state = $null
    if ($esc.attempted) {
        $deadline = [int]$sw.ElapsedMilliseconds + $TimeoutMs
        while ([int]$sw.ElapsedMilliseconds -lt $deadline) {
            $active = Get-CadCommandState -App $App
            if ($null -ne $active -and $active -eq 0) { $state = 0; break }
            Start-Sleep -Milliseconds 150
        }
        if ($null -eq $state) { $state = Get-CadCommandState -App $App }
    } else {
        $state = Get-CadCommandState -App $App
    }
    # SendKeys cannot reach a modal dialog whose owner window is disabled by it
    # (verified on AutoCAD 2026: an AutoLISP (alert ...) message box stayed open
    # through Esc+Enter). Close #32770 dialogs of this AutoCAD process with
    # WM_CLOSE (the dialog's close box, never a "save" default button) and give
    # AutoCAD a moment to come back.
    $dialogClosed = 0
    $dialogStillOpen = $false
    if ($null -ne $targetInfo -and $null -ne $targetInfo.Proc) {
        $dialogNow = $false
        try { $dialogNow = [bool][DshCadFocus]::HasDialog([uint32]$targetInfo.Pid) } catch { $dialogNow = $false }
        if ($dialogNow) {
            try { $dialogClosed = [int][DshCadFocus]::CloseDialogs([uint32]$targetInfo.Pid) } catch { $dialogClosed = 0 }
            if ($dialogClosed -gt 0) {
                $reopenDeadline = [int]$sw.ElapsedMilliseconds + 3000
                while ([int]$sw.ElapsedMilliseconds -lt $reopenDeadline) {
                    Start-Sleep -Milliseconds 200
                    $active = Get-CadCommandState -App $App
                    if ($null -ne $active -and $active -eq 0) { $state = 0; break }
                }
            }
            try { $dialogStillOpen = [bool][DshCadFocus]::HasDialog([uint32]$targetInfo.Pid) } catch { $dialogStillOpen = $false }
        }
    }
    $result = [ordered]@{
        cmdactive       = $state
        needed          = $true
        attempted       = [bool]$esc.attempted
        document        = ''
        lastPrompt      = ''
        entities        = $null
        blocks          = $null
        dialog          = ($dialogOpen -or $dialogClosed -gt 0)
        dialogClosed    = $dialogClosed
        dialogStillOpen = $dialogStillOpen
        elapsedMs       = [int]$sw.ElapsedMilliseconds
        focus           = $esc
    }
    $counts = Get-DrawingCountSnapshot -App $App
    if ($null -ne $counts) {
        $result['document'] = [string]$counts.document
        $result['entities'] = [ordered]@{ model = [int]$counts.model; paper = [int]$counts.paper }
        $result['blocks'] = [int]$counts.namedObjects
    }
    $promptAfter = Get-CadLastPrompt -App $App
    if ($promptBefore) { $result['lastPrompt'] = $promptBefore }
    elseif ($promptAfter) { $result['lastPrompt'] = $promptAfter }
    if ($null -ne $state -and $state -eq 0) {
        $result['note'] = 'AutoCAD is idle again (CMDACTIVE=0).'
        # The "a call was killed while AutoCAD was busy" marker is resolved now;
        # leaving it would make the next drawing op press Esc a second time.
        Clear-RecoverMarker
    } elseif (-not $esc.attempted) {
        $result['hint'] = 'could not send Esc to AutoCAD: ' + [string]$esc.reason + '. Press Esc in the AutoCAD window manually, then retry.'
    } elseif ($dialogStillOpen) {
        $result['hint'] = 'a modal dialog is still open after pressing Esc/Enter and sending WM_CLOSE. Close it in the AutoCAD window manually, then retry.'
    } elseif ($null -eq $state) {
        $result['note'] = 'no command state could be read after Esc: AutoCAD either has no drawing open or still hides it while busy.'
    } else {
        $result['hint'] = 'AutoCAD is still busy (CMDACTIVE=' + [int]$state + '). Close any dialog, or press Esc in the AutoCAD window manually, then retry.'
    }
    return $result
}

function Op-Recover {
    # Three-step recovery with an honest verdict (see the block comment above).
    # The baseline for "did the interrupted work change the drawing?" is the
    # pre-op record every write op leaves behind (the live counters only exist when
    # AutoCAD was already idle, because a parked prompt hides the drawing). The
    # result says explicitly when there was nothing to compare.
    param($App)
    $sw = [System.Diagnostics.Stopwatch]::StartNew()
    $interruptedCallPending = [bool](Test-RecoverMarker)
    $liveBefore = Get-DrawingCountSnapshot -App $App
    $stateBefore = Get-CadCommandState -App $App
    $alreadyIdle = ($null -ne $stateBefore -and $stateBefore -eq 0)
    if ($alreadyIdle) { $alreadyIdle = -not (Test-AcadDialogOpen -App $App) }
    if ($alreadyIdle) {
        Clear-RecoverMarker
        # The host auto-abort already pressed Esc after a killed call, so AutoCAD
        # can be idle while the drawing still differs from before that call: the
        # pre-op record is the only baseline left, and it must still be reported.
        # Without a record nothing comparable exists - the counters are NOT
        # compared against themselves, that would be a fake "clean".
        $preOp = $null
        if ($null -ne $liveBefore) {
            $preOp = Read-PreOpCountSnapshot -Document ([string]$liveBefore.document) -FullName ([string]$liveBefore.fullName)
        }
        $baseline = $null
        $baselineSource = 'none'
        $delta = $null
        $countsCompared = $false
        $documentDirty = $false
        if ($null -ne $preOp) {
            $baseline = $preOp
            $baselineSource = 'pre-op'
            $delta = Get-CountDelta -Before $preOp -After $liveBefore
            $countsCompared = ($null -ne $delta)
            $documentDirty = Get-CountDeltaChanged -Delta $delta
            Clear-PreOpCountSnapshot
        } elseif ($interruptedCallPending) {
            # A call was killed and no write op left a record (read-only op, or the
            # record was already consumed): the drawing cannot be proven unchanged.
            $documentDirty = $null
        }
        $recovered = ($documentDirty -ne $true)
        $result = [ordered]@{
            recovered             = $recovered
            needed                = $false
            cmdActive             = 0
            document              = $(if ($null -ne $liveBefore) { [string]$liveBefore.document } else { '' })
            before                = $liveBefore
            preOp                 = $preOp
            baselineSource        = $baselineSource
            after                 = $liveBefore
            delta                 = $delta
            attempts              = @()
            documentDirty         = $documentDirty
            countsCompared        = $countsCompared
            documentVisible       = ($null -ne $liveBefore)
            interruptedCallPending = $interruptedCallPending
            elapsedMs             = [int]$sw.ElapsedMilliseconds
            note                  = 'AutoCAD was already idle; nothing was pressed.'
        }
        if ($documentDirty -eq $true) {
            $result['hint'] = 'AutoCAD was idle, but the drawing counters differ from the state before the interrupted write call (see delta): that call may have modified the drawing. Check it with cad_status / cad_query, or restore a snapshot / close without saving (cad_file action=close discard=true).'
        } elseif ($documentDirty -eq $null) {
            $result['note'] = 'AutoCAD was already idle, but a call had been killed and no pre-op counter record survived, so the drawing cannot be proven unchanged (documentDirty unknown).'
        } elseif (-not $countsCompared) {
            $result['note'] = 'AutoCAD was already idle and no interrupted write call was pending, so there was nothing to compare.'
        }
        return $result
    }
    # 1 s then 2 s backoff between attempts. The loop stops as soon as CMDACTIVE is
    # readable and 0, and also stops when the state stays unreadable: that means
    # Esc cannot be confirmed (no drawing open, or a dialog swallowed the keys),
    # so pressing again would only steal focus over and over.
    $backoffMs = @(0, 1000, 2000)
    $attempts = New-Object System.Collections.Generic.List[object]
    $lastAbort = $null
    for ($index = 0; $index -lt 3; $index++) {
        if ($index -gt 0) { Start-Sleep -Milliseconds $backoffMs[$index] }
        $lastAbort = Op-Abort -App $App -TimeoutMs 5000
        $attempts.Add([ordered]@{
            attempt    = $index + 1
            cmdactive  = $lastAbort.cmdactive
            needed     = [bool]$lastAbort.needed
            attempted  = [bool]$lastAbort.attempted
            lastPrompt = [string]$lastAbort.lastPrompt
            elapsedMs  = [int]$lastAbort.elapsedMs
        })
        if ($null -ne $lastAbort.cmdactive -and [int]$lastAbort.cmdactive -eq 0) { break }
        if ($null -eq $lastAbort.cmdactive) { break }
    }
    $after = Get-DrawingCountSnapshot -App $App
    $cmdactiveAfter = $null
    if ($null -ne $lastAbort) { $cmdactiveAfter = $lastAbort.cmdactive }
    $documentVisible = ($null -ne $after)
    # Baseline: the pre-op record of the interrupted write call. A live "before"
    # sample only exists when the drawing was readable before the abort, which the
    # classic stuck shape prevents; it is used as the fallback, not the other way.
    $documentName = ''
    $documentFullName = ''
    if ($null -ne $after) { $documentName = [string]$after.document; $documentFullName = [string]$after.fullName }
    elseif ($null -ne $liveBefore) { $documentName = [string]$liveBefore.document; $documentFullName = [string]$liveBefore.fullName }
    $preOp = Read-PreOpCountSnapshot -Document $documentName -FullName $documentFullName
    $baseline = $preOp
    $baselineSource = 'pre-op'
    if ($null -eq $baseline) {
        $baseline = $liveBefore
        $baselineSource = 'live'
    }
    if ($null -eq $baseline) { $baselineSource = 'none' }
    $delta = Get-CountDelta -Before $baseline -After $after
    $countsCompared = ($null -ne $delta)
    $documentDirty = Get-CountDeltaChanged -Delta $delta
    # The record is consumed once it has been reported; otherwise a later recover
    # would repeat the same finding forever. Kept when nothing could be compared,
    # so the next attempt can still use it.
    if ($null -ne $preOp -and $countsCompared) { Clear-PreOpCountSnapshot }
    $recovered = $false
    $noDocumentObserved = $false
    $note = ''
    $hint = ''
    if ($null -ne $cmdactiveAfter -and [int]$cmdactiveAfter -eq 0) {
        if ($documentDirty -eq $true) {
            # AutoCAD is usable again, but the drawing changed while it was parked:
            # that is exactly what X2 used to hide behind a bare "recovered".
            $hint = 'AutoCAD is idle again, but the drawing counters changed while it was parked (see delta): the interrupted command may have modified the drawing. Check it with cad_status / cad_query, or restore a snapshot / close without saving (cad_file action=close discard=true).'
        } else {
            $recovered = $true
            if ($countsCompared) {
                $note = 'AutoCAD is idle again and the entity / named-object counters are unchanged.'
            } else {
                $note = 'AutoCAD is idle again, but no pre-op counter record existed, so the counters could not be compared.'
            }
        }
    } elseif ($null -eq $cmdactiveAfter) {
        if (-not $documentVisible) {
            # Two shapes look identical from here: an AutoCAD that simply has no
            # drawing open, and one that is still parked (a stuck prompt hides the
            # document from COM). Claiming success for both is exactly the lie B2
            # exists to remove, so this stays unverified.
            $noDocumentObserved = $true
            $hint = 'no command state could be read after Esc and no drawing is visible: either AutoCAD has no drawing open (nothing to recover), or it is still parked/hiding the drawing. Press Esc in the AutoCAD window, then check cad_status; retry cad_connect with recover=true.'
        } else {
            $hint = 'AutoCAD still rejects command-state reads after Esc. Press Esc in the AutoCAD window, or call cad_status to check the state.'
        }
    } else {
        $hint = 'AutoCAD is still busy (CMDACTIVE=' + [int]$cmdactiveAfter + '). Close any dialog, press Esc in the AutoCAD window, or restart AutoCAD.'
    }
    $result = [ordered]@{
        recovered              = $recovered
        needed                 = $true
        cmdActive              = $cmdactiveAfter
        document               = $documentName
        before                 = $liveBefore
        preOp                  = $preOp
        baselineSource         = $baselineSource
        after                  = $after
        delta                  = $delta
        attempts               = $attempts.ToArray()
        documentDirty          = $documentDirty
        countsCompared         = $countsCompared
        documentVisible        = $documentVisible
        noDocumentObserved     = $noDocumentObserved
        interruptedCallPending = $interruptedCallPending
        elapsedMs              = [int]$sw.ElapsedMilliseconds
        focus                  = $(if ($null -ne $lastAbort) { $lastAbort.focus } else { $null })
        lastPrompt             = $(if ($null -ne $lastAbort) { [string]$lastAbort.lastPrompt } else { '' })
    }
    if ($note) { $result['note'] = $note }
    if ($hint) { $result['hint'] = $hint }
    return $result
}

# --------------------------------------------------- AutoLISP channel charset
# AutoLISP source files and the result/dump files the LISP writes back are plain
# ANSI text: AutoCAD interprets them with the process ANSI code page. Earlier
# builds hard-coded CP936 (Chinese Windows), so on a Japanese/Korean/Western
# Windows, or with the UTF-8 beta system option, every non-ASCII path or text on
# this channel was silently mangled. The code page is resolved from the system
# (registry ACP first, then the culture's ANSI code page) with the historical
# CP936 as the fallback, so behaviour on a Chinese system is unchanged.
function Get-CadAnsiEncoding {
    $acp = 0
    try { $acp = [int](Get-ItemProperty -LiteralPath 'HKLM:\SYSTEM\CurrentControlSet\Control\Nls\CodePage' -Name 'ACP' -ErrorAction Stop).ACP } catch { $acp = 0 }
    if ($acp -le 0) {
        try { $acp = [int][System.Globalization.CultureInfo]::CurrentCulture.TextInfo.ANSICodePage } catch { $acp = 0 }
    }
    if ($acp -gt 0) {
        try {
            # CP 65001: write UTF-8 without a BOM; AutoCAD's LISP loader treats a
            # UTF-8 BOM as source text and fails on it.
            if ($acp -eq 65001) { return (New-Object System.Text.UTF8Encoding($false)) }
            return [System.Text.Encoding]::GetEncoding($acp)
        } catch {
            # The code-page provider may be unavailable in a locked-down .NET
            # host; fall through to the defaults below.
        }
    }
    try { return [System.Text.Encoding]::Default } catch { }
    try { return [System.Text.Encoding]::GetEncoding(936) } catch { }
    return (New-Object System.Text.UTF8Encoding($false))
}

# ------------------------------------------------------------- state journal
# A call killed by the host watchdog never runs its finally block, so system
# variables set by cad_command are journaled first and restored by the next call.

$script:JournalPath = Join-Path $env:TEMP 'dsh-cad-pending-vars-default.json'
# Pre-op drawing counters (v0.45.1 B2): written before cad_command / cad_lisp hand
# work to AutoCAD, consumed by recover when the drawing is hidden by a stuck
# prompt. Re-derived per request in Set-CadSessionState.
$script:PreOpCountsPath = Join-Path $env:TEMP 'dsh-cad-preop-counts-default.json'
# The record actually read by Read-PreOpCountSnapshot; Clear-PreOpCountSnapshot
# must remove exactly that file (it can be another session's or a legacy name).
$script:PreOpCountsLoadedPath = ''
# The file actually read by Read-Journal: it may be another session's leftover
# after a host restart, and Clear-Journal must remove exactly that file.
$script:JournalLoadedPath = ''
$script:AnsiEncoding = Get-CadAnsiEncoding

function Read-Journal {
    $readPath = Resolve-StateReadPath -OwnPath $script:JournalPath -BaseName 'dsh-cad-pending-vars'
    $script:JournalLoadedPath = ''
    if (-not $readPath) { return $null }
    try {
        $journal = Get-Content -LiteralPath $readPath -Raw -Encoding UTF8 | ConvertFrom-Json
        if ($null -eq $journal -or $null -eq $journal.vars) {
            # A damaged record means "a variable was changed and cannot be
            # restored". Removing it stops every later call from replaying it,
            # but the warning must stay visible.
            Warn ('the pending system-variable journal has no variables and was removed: ' + $readPath)
            Remove-StateFile $readPath
            return $null
        }
        $script:JournalLoadedPath = $readPath
        return $journal
    } catch {
        Warn ('the pending system-variable journal is unreadable; it was removed: ' + $readPath)
        Remove-StateFile $readPath
        return $null
    }
}

function Write-Journal {
    param([string]$DocumentName, [string]$DocumentFullName, $Vars)
    # The FullName identifies the drawing even when another open drawing has the
    # same file name; the bare name is kept as a fallback for unsaved drawings.
    $owner = $DocumentName
    if ($DocumentFullName) { $owner = $DocumentFullName }
    $payload = [ordered]@{
        document     = $owner
        documentName = $DocumentName
        savedAt      = (Get-Date).ToString('o')
        vars         = $Vars
    }
    # Write to a temporary file and move it into place: a watchdog kill in the
    # middle of Set-Content used to leave a truncated journal that could never be
    # restored. A failed journal write throws, which aborts the caller BEFORE any
    # variable is changed (fail-closed).
    $tempPath = $script:JournalPath + '.tmp'
    try {
        $payload | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath $tempPath -Encoding UTF8 -ErrorAction Stop
        Move-Item -LiteralPath $tempPath -Destination $script:JournalPath -Force -ErrorAction Stop
    } catch {
        try { Remove-Item -LiteralPath $tempPath -Force -ErrorAction SilentlyContinue } catch { }
        throw ('could not write the system-variable journal (' + $script:JournalPath + '): ' + $_.Exception.Message)
    }
}

function Clear-Journal {
    $paths = @()
    if ($script:JournalLoadedPath) { $paths += $script:JournalLoadedPath }
    if ($script:JournalPath -ne $script:JournalLoadedPath) { $paths += $script:JournalPath }
    foreach ($path in $paths) { Remove-StateFile $path }
    $script:JournalLoadedPath = ''
}

function Restore-Journal {
    param($App)
    $journal = Read-Journal
    if ($null -eq $journal) { return $null }
    try {
        $doc = $App.ActiveDocument
        $name = [string]$doc.Name
        $fullName = ''
        try { $fullName = [string](Com -TimeoutMs 4000 -Block { $doc.FullName }).Value } catch { $fullName = '' }
        $recorded = ''
        try { $recorded = [string]$journal.document } catch { $recorded = '' }
        $recordedName = ''
        try { $recordedName = [string]$journal.documentName } catch { $recordedName = '' }
        $sameDocument = $false
        if (-not $recorded) {
            $sameDocument = $true
        } elseif ($fullName -and $recorded.Equals($fullName, [System.StringComparison]::OrdinalIgnoreCase)) {
            $sameDocument = $true
        } elseif (-not $fullName -and $recorded.Equals($name, [System.StringComparison]::OrdinalIgnoreCase)) {
            # An unsaved drawing has no FullName; only then does the name match.
            $sameDocument = $true
        } elseif (-not $fullName -and $recordedName -and $recordedName.Equals($name, [System.StringComparison]::OrdinalIgnoreCase)) {
            # Current drawing has no FullName (never saved): fall back to the name,
            # but only there, so two saved drawings with the same file name are
            # never treated as the same document.
            $sameDocument = $true
        }
        if (-not $sameDocument) {
            $ownerText = $recorded
            if (-not $ownerText) { $ownerText = $recordedName }
            return [ordered]@{ skipped = $true; reason = "pending values belong to '$ownerText', active drawing is '$name'" }
        }
        $restored = @()
        $failed = @()
        foreach ($prop in $journal.vars.PSObject.Properties) {
            try { $null = $doc.SetVariable($prop.Name, $prop.Value); $restored += $prop.Name } catch { $failed += $prop.Name }
        }
        if ($failed.Count -eq 0) { Clear-Journal }
        return [ordered]@{ skipped = $false; restored = $restored; failed = $failed }
    } catch {
        return [ordered]@{ skipped = $true; reason = $_.Exception.Message }
    }
}

# ------------------------------------------------------- plot variable journal
# FILEDIA and BACKGROUNDPLOT are session variables stored in the registry. The
# plot LISP restores them at the end of the same expression, but an Esc/timeout
# or a killed worker never reaches those lines. Their original values are
# journaled before every plot and restored by the next cad_* call (the same
# journal/restore pattern as the cad_command variables; a separate file because
# these values are application-wide, not per drawing).

$script:PlotVarJournalPath = Join-Path $env:TEMP 'dsh-cad-plot-vars-default.json'
# The file actually read by Read-PlotVarJournal (may be a previous session's).
$script:PlotVarJournalLoadedPath = ''
$script:PlotVarNames = @('FILEDIA', 'BACKGROUNDPLOT')

function Read-PlotVars {
    param($Document)
    $values = [ordered]@{}
    foreach ($name in $script:PlotVarNames) {
        $value = $null
        try { $value = [int](Com -TimeoutMs 5000 -Block { $Document.GetVariable($name) }).Value } catch { $value = $null }
        $values[$name] = $value
    }
    return $values
}

function Read-PlotVarJournal {
    $readPath = Resolve-StateReadPath -OwnPath $script:PlotVarJournalPath -BaseName 'dsh-cad-plot-vars'
    $script:PlotVarJournalLoadedPath = ''
    if (-not $readPath) { return $null }
    try {
        $journal = Get-Content -LiteralPath $readPath -Raw -Encoding UTF8 | ConvertFrom-Json
        $script:PlotVarJournalLoadedPath = $readPath
        return $journal
    } catch {
        Warn 'the pending plot-settings journal is unreadable; it was removed'
        Remove-StateFile $readPath
        return $null
    }
}

function Write-PlotVarJournal {
    param($Vars)
    if ($null -eq $Vars) { return }
    # Never overwrite an older journal with values that were read after an
    # interruption: the existing record holds the original values.
    if ($null -ne (Read-PlotVarJournal)) { return }
    $payload = [ordered]@{ savedAt = (Get-Date).ToString('o'); vars = $Vars }
    try { $payload | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath $script:PlotVarJournalPath -Encoding UTF8 }
    catch { Warn ('could not journal FILEDIA/BACKGROUNDPLOT: ' + $_.Exception.Message) }
}

function Clear-PlotVarJournal {
    $paths = @()
    if ($script:PlotVarJournalLoadedPath) { $paths += $script:PlotVarJournalLoadedPath }
    if ($script:PlotVarJournalPath -ne $script:PlotVarJournalLoadedPath) { $paths += $script:PlotVarJournalPath }
    foreach ($path in $paths) { Remove-StateFile $path }
    $script:PlotVarJournalLoadedPath = ''
}

function Restore-PlotVarJournal {
    param($App)
    $journal = Read-PlotVarJournal
    if ($null -eq $journal) { return $null }
    if ($null -eq $journal.vars) {
        # A corrupt/half-written journal must not fail every later call.
        Warn 'the pending plot-settings journal is unreadable; it was removed'
        Clear-PlotVarJournal
        return [ordered]@{ skipped = $true; reason = 'the journal has no vars' }
    }
    $doc = $null
    try { $doc = $App.ActiveDocument } catch { return [ordered]@{ skipped = $true; reason = 'no active drawing' } }
    $restored = @()
    $failed = @()
    foreach ($name in $script:PlotVarNames) {
        $property = $journal.vars.PSObject.Properties[$name]
        if ($null -eq $property) { continue }
        $original = $property.Value
        if ($null -eq $original) { continue }
        $current = $null
        try { $current = [int](Com -TimeoutMs 5000 -Block { $doc.GetVariable($name) }).Value } catch { $current = $null }
        if ($null -ne $current -and $current -eq [int]$original) { continue }
        try { $null = (Com -TimeoutMs 5000 -Block { $doc.SetVariable($name, [int]$original) }).Value; $restored += $name }
        catch { $failed += $name }
    }
    if ($failed.Count -eq 0) { Clear-PlotVarJournal }
    return [ordered]@{ skipped = $false; restored = $restored; failed = $failed }
}

function Complete-PlotVarJournal {
    # Called after the plot LISP returned (normally or with an error). Verifies
    # FILEDIA/BACKGROUNDPLOT are back, restores them when the LISP was
    # interrupted, and clears the journal. Returns $true when the journal is clear.
    param($Document, $Expected)
    if ($null -eq $Expected) { return $true }
    $targets = $Expected
    $journal = Read-PlotVarJournal
    if ($null -ne $journal -and $null -ne $journal.vars) {
        # A journal left by an earlier interrupted plot holds the values from
        # before that interruption. Restore those instead of the values read at
        # the start of this call (which may already be 0).
        $targets = [ordered]@{}
        foreach ($name in $script:PlotVarNames) {
            $property = $journal.vars.PSObject.Properties[$name]
            if ($null -ne $property -and $null -ne $property.Value) { $targets[$name] = [int]$property.Value }
            elseif ($null -ne $Expected[$name]) { $targets[$name] = [int]$Expected[$name] }
        }
    }
    $failed = @()
    foreach ($name in $script:PlotVarNames) {
        $original = $targets[$name]
        if ($null -eq $original) { continue }
        $current = $null
        try { $current = [int](Com -TimeoutMs 5000 -Block { $Document.GetVariable($name) }).Value } catch { $current = $null }
        if ($null -ne $current -and $current -eq [int]$original) { continue }
        try { $null = (Com -TimeoutMs 5000 -Block { $Document.SetVariable($name, [int]$original) }).Value }
        catch { $failed += $name }
    }
    if ($failed.Count -gt 0) {
        Warn ('could not restore ' + ($failed -join ', ') + ' after plotting; the next cad_* call will retry')
        return $false
    }
    Clear-PlotVarJournal
    return $true
}

# ---------------------------------------------------------- safety helpers
# The Host writes this marker when a call had to be killed (AutoCAD stuck at a
# prompt). The next drawing operation checks it, presses Esc once and retries.
$script:RecoverMarkerPath = Join-Path $env:TEMP 'dsh-cad-recover-needed-default.json'

function Get-RecoverMarkerFiles {
    # Markers this request may act on. A marker written by another LIVE host process
    # must not be consumed: two DSH sessions share one AutoCAD, and clearing (or
    # pressing Esc for) the other session's evidence would hide it from the session
    # that owns it. A marker whose host process is gone (plugin reload/crash) stays
    # recoverable, which is what the old "any marker" rule was really for.
    $candidates = @()
    try {
        # The pattern also matches the legacy untagged name of older host versions.
        $candidates = @(Get-ChildItem -LiteralPath $env:TEMP -Filter 'dsh-cad-recover-needed*.json' -File -ErrorAction SilentlyContinue)
    } catch { $candidates = @() }
    $ownPid = 0
    try { $ownPid = [int](([string]$script:SessionId).Split('-')[0]) } catch { $ownPid = 0 }
    $accepted = @()
    foreach ($file in $candidates) {
        $ownerPid = 0
        try {
            $record = Get-Content -LiteralPath $file.FullName -Raw -Encoding UTF8 | ConvertFrom-Json
            $sid = ''
            try { $sid = [string]$record.sessionId } catch { $sid = '' }
            if ($sid) { $ownerPid = [int]($sid.Split('-')[0]) }
        } catch { $ownerPid = 0 }
        if ($ownerPid -le 0) {
            # Legacy marker (no owner recorded) or an unreadable one: keep the old
            # behaviour and treat it as ours.
            $accepted += $file
            continue
        }
        if ($ownerPid -eq $ownPid) { $accepted += $file; continue }
        $alive = $false
        try { $alive = ($null -ne (Get-Process -Id $ownerPid -ErrorAction SilentlyContinue)) } catch { $alive = $false }
        if (-not $alive) { $accepted += $file }
    }
    return $accepted
}

function Test-RecoverMarker {
    # A marker this session may act on means an earlier call was aborted while
    # AutoCAD was busy. Markers owned by another live host are skipped (see
    # Get-RecoverMarkerFiles), while one left by a dead host is recovered so a
    # plugin reload/crash does not silently skip the Esc.
    if (@(Get-RecoverMarkerFiles).Count -gt 0) { return $true }
    return (Test-Path -LiteralPath $script:RecoverMarkerPath)
}

function Clear-RecoverMarker {
    foreach ($file in @(Get-RecoverMarkerFiles)) { Remove-StateFile $file.FullName }
    Remove-StateFile $script:RecoverMarkerPath
}

function Get-StaleRecoverMarkerReason {
    # A marker only describes the AutoCAD instance that was running when the call
    # was killed. After an AutoCAD restart (or when the marker is older than ten
    # minutes) it no longer proves that today's prompt belongs to that call, and
    # blind Esc presses would land in a fresh session and could cancel the user's
    # own command. Returns '' when the marker is still trustworthy.
    #
    # Age and the restart check use the marker FILE's LastWriteTimeUtc, not the
    # "at" string inside it: the file time is an unambiguous UTC instant, while
    # re-parsing an ISO string goes through the host culture/JSON coercion (a "Z"
    # timestamp written by another process can come back as local time, which
    # made every fresh marker look 8 hours old on a UTC+8 machine).
    param($App)
    $files = @(Get-RecoverMarkerFiles)
    if ($files.Count -eq 0) { return '' }
    $newest = $null
    foreach ($file in $files) {
        if ($null -eq $newest -or $file.LastWriteTimeUtc -gt $newest.LastWriteTimeUtc) { $newest = $file }
    }
    if ($null -eq $newest) { return '' }
    $writtenAt = $newest.LastWriteTimeUtc
    $ageMinutes = ([DateTime]::UtcNow - $writtenAt).TotalMinutes
    if ($ageMinutes -gt 10) { return ('the recover marker is ' + [int]$ageMinutes + ' minutes old') }
    $processInfo = Get-AcadAutomationProcess -App $App
    $startedAt = $null
    if ($null -ne $processInfo.Proc) {
        try { $startedAt = $processInfo.Proc.StartTime.ToUniversalTime() } catch { $startedAt = $null }
    }
    if ($null -ne $startedAt -and $startedAt -gt $writtenAt.AddSeconds(5)) {
        return ('AutoCAD was restarted after the marker was written (process started ' + $startedAt.ToString('o') + ', marker written ' + $writtenAt.ToString('o') + ')')
    }
    return ''
}

function Invoke-AutoRecovery {
    param($App)
    if (-not (Test-RecoverMarker)) { return $null }
    $state = $null
    try { $state = (Com -TimeoutMs 2500 -Block { $App.ActiveDocument.GetVariable('CMDACTIVE') }).Value } catch { $state = $null }
    if ($null -ne $state -and [int]$state -eq 0) {
        Clear-RecoverMarker
        return [ordered]@{ attempted = $false; recovered = $true; note = 'AutoCAD was already idle; recover marker cleared.' }
    }
    # A marker written by a previous AutoCAD session must not make this call
    # press Esc into a fresh session (see Get-StaleRecoverMarkerReason). Checked
    # after the cheap idle probe so a healthy instance pays no extra cost.
    $staleReason = Get-StaleRecoverMarkerReason -App $App
    if ($staleReason) {
        Clear-RecoverMarker
        Warn ('a stale recover marker was cleared without pressing any key: ' + $staleReason + '. If AutoCAD is really waiting at a prompt, call cad_connect with recover=true.')
        return [ordered]@{
            attempted = $false
            recovered = $true
            stale     = $true
            note      = ('stale recover marker cleared without pressing keys: ' + $staleReason)
        }
    }
    # Esc clears a command prompt; Enter is only added for a real modal dialog
    # (the helper detects the #32770 dialog class itself).
    $esc = Invoke-AcadEsc -Presses 2 -Enter -App $App
    if (-not $esc.attempted) {
        $activeNow = $null
        try { $activeNow = [int](Com -TimeoutMs 1500 -Block { $App.ActiveDocument.GetVariable('CMDACTIVE') }).Value } catch { $activeNow = $null }
        if ($null -ne $activeNow -and $activeNow -eq 0) {
            Clear-RecoverMarker
            return [ordered]@{ attempted = $false; recovered = $true; focus = $esc; note = 'AutoCAD was already idle; recover marker cleared.' }
        }
        return [ordered]@{
            attempted = $false
            recovered = $false
            focus     = $esc
            hint      = ('could not send Esc to AutoCAD: ' + [string]$esc.reason + '. Press Esc in the AutoCAD window manually, or restart AutoCAD.')
        }
    }
    $sw = [System.Diagnostics.Stopwatch]::StartNew()
    while ($sw.ElapsedMilliseconds -lt 12000) {
        try {
            $doc = $App.ActiveDocument
            $active = [int]$doc.GetVariable('CMDACTIVE')
            if ($active -eq 0) {
                Clear-RecoverMarker
                return [ordered]@{ attempted = $true; recovered = $true; focus = $esc; elapsedMs = [int]$sw.ElapsedMilliseconds }
            }
        } catch { }
        Start-Sleep -Milliseconds 350
    }
    return [ordered]@{
        attempted = $true
        recovered = $false
        focus     = $esc
        hint      = 'AutoCAD is still at a prompt after pressing Esc; call cad_connect with recover=true or press Esc in AutoCAD manually.'
    }
}

# ---------------------------------------------------------- version snapshots
# A snapshot is a full copy of the last saved DWG plus a sidecar .json that
# records where it came from, when it was taken and which op made it. The
# sidecar is what makes a snapshot restorable later, and it is also the dedupe
# key for the frequent one-entity ops: the same saved file is never copied
# twice, so draw/hatch sequences leave exactly one snapshot per saved state.

function Find-SnapshotMatch {
    # Returns the snapshot whose sidecar records the SAME source state as
    # (Source, SourceSize, SourceMtimeUtc), or $null. This is the dedupe key: a
    # write op whose pre-change disk state already has a snapshot must not copy it
    # again, but the caller can still point the user at that existing copy
    # (v0.45.1 B3.3: cad_file save reports it instead of "no backup").
    param([string]$BackupDir, [string]$Source, [long]$SourceSize, [string]$SourceMtimeUtc)
    if (-not $BackupDir) { return $null }
    if (-not (Test-Path -LiteralPath $BackupDir -PathType Container)) { return $null }
    $sidecars = @()
    try { $sidecars = @(Get-ChildItem -LiteralPath $BackupDir -Filter '*.json' -File -ErrorAction SilentlyContinue) } catch { return $null }
    foreach ($sidecar in $sidecars) {
        $meta = $null
        try { $meta = [System.IO.File]::ReadAllText($sidecar.FullName, $script:Utf8) | ConvertFrom-Json } catch { continue }
        if ($null -eq $meta) { continue }
        $metaSource = [string]$meta.source
        if (-not $metaSource) { continue }
        if (-not $metaSource.Equals($Source, [System.StringComparison]::OrdinalIgnoreCase)) { continue }
        $metaSize = $null
        try { $metaSize = [long]$meta.sourceSize } catch { continue }
        if ($metaSize -ne $SourceSize) { continue }
        if ([string]$meta.sourceMtimeUtc -ne $SourceMtimeUtc) { continue }
        # A sidecar whose DWG is gone is not a usable snapshot.
        $dwgPath = [System.IO.Path]::ChangeExtension($sidecar.FullName, '.dwg')
        if (-not (Test-Path -LiteralPath $dwgPath -PathType Leaf)) { continue }
        $dirty = $null
        try { if ($null -ne $meta.dirty) { $dirty = [bool]$meta.dirty } } catch { $dirty = $null }
        return [pscustomobject]@{
            Path    = $dwgPath
            Sidecar = $sidecar.FullName
            Dirty   = $dirty
            Label   = [string]$meta.label
        }
    }
    return $null
}

function New-FileSnapshot {
    # Fail-closed: "nothing to back up" (unsaved drawing, dedup) returns $null,
    # but an unusable backup dir or a failed copy throws so the write op aborts.
    param([string]$Source, [string]$BackupDir, [string]$Label, [bool]$Dirty, [switch]$Force)
    if (-not $BackupDir) { return $null }
    if (-not $Source) { return $null }
    $full = ''
    try { $full = [System.IO.Path]::GetFullPath($Source) } catch { throw ('backup failed: invalid source path: ' + $_.Exception.Message) }
    if (-not (Test-Path -LiteralPath $full -PathType Leaf)) { return $null }
    # v0.45.1 B3: snapshots are .dwg copies and restore only accepts .dwg
    # targets, so a document saved as .dxf/.dwt must not be copied into a .dwg
    # name (that file could never be restored). Skip it with a warning instead of
    # producing a fake restore point.
    if ([System.IO.Path]::GetExtension($full).ToLowerInvariant() -ne '.dwg') {
        Warn ('skipping the backup because the drawing file is not a DWG: ' + $full)
        return $null
    }
    $item = Get-Item -LiteralPath $full -ErrorAction SilentlyContinue
    if ($null -eq $item) { return $null }
    $size = [long]$item.Length
    $ticks = [string]$item.LastWriteTimeUtc.Ticks
    $labelValue = $Label
    if (-not $labelValue) { $labelValue = $script:CurrentOp }
    if (-not $labelValue) { $labelValue = 'backup' }

    if (-not $Force) {
        $existing = Find-SnapshotMatch -BackupDir $BackupDir -Source $full -SourceSize $size -SourceMtimeUtc $ticks
        if ($null -ne $existing) { return $null }
    }
    if (Test-Path -LiteralPath $BackupDir) {
        if (-not (Test-Path -LiteralPath $BackupDir -PathType Container)) {
            throw ('backup failed: the backup path is not a folder: ' + $BackupDir)
        }
    } else {
        try { New-Item -ItemType Directory -Force -Path $BackupDir | Out-Null }
        catch { throw ('backup failed: could not create the backup folder ' + $BackupDir + ': ' + $_.Exception.Message) }
    }
    $base = [System.IO.Path]::GetFileNameWithoutExtension($full)
    if (-not $base) { $base = 'drawing' }
    # v0.45.1 B3.5: name snapshots <dwg>-<stamp>-<op>.dwg so a restore point says
    # WHICH tool produced it. Older names without the op segment still list and
    # restore (the sidecar is the source of truth; the host name fallback tolerates
    # both shapes). A free-form label is sanitized into a legal file name.
    $opSegment = [string]$labelValue
    foreach ($badChar in [System.IO.Path]::GetInvalidFileNameChars()) {
        $opSegment = $opSegment.Replace([string]$badChar, '-')
    }
    $opSegment = $opSegment.Trim().TrimEnd('.')
    if (-not $opSegment) { $opSegment = 'backup' }
    if ($opSegment.Length -gt 40) { $opSegment = $opSegment.Substring(0, 40) }
    $stamp = (Get-Date).ToString('yyyyMMdd-HHmmss')
    $target = Join-Path $BackupDir ($base + '-' + $stamp + '-' + $opSegment + '.dwg')
    $index = 2
    while (Test-Path -LiteralPath $target) {
        $target = Join-Path $BackupDir ($base + '-' + $stamp + '-' + $opSegment + '-' + $index + '.dwg')
        $index += 1
    }
    Copy-Item -LiteralPath $full -Destination $target -Force -ErrorAction Stop
    $savedAt = (Get-Date).ToString('yyyy-MM-ddTHH:mm:ss')
    $sidecar = [System.IO.Path]::ChangeExtension($target, '.json')
    $drawingName = [System.IO.Path]::GetFileName($full)
    $meta = [ordered]@{
        version        = 1
        source         = $full
        drawing        = $drawingName
        savedAt        = $savedAt
        sourceSize     = $size
        sourceMtimeUtc = $ticks
        dirty          = [bool]$Dirty
        label          = [string]$labelValue
        op             = [string]$labelValue
    }
    try {
        [System.IO.File]::WriteAllText($sidecar, ($meta | ConvertTo-Json -Depth 6 -Compress), $script:Utf8)
    } catch {
        Warn ('could not write the snapshot metadata ' + $sidecar + ': ' + $_.Exception.Message)
    }
    return [pscustomobject]@{
        Path           = $target
        Sidecar        = $sidecar
        Source         = $full
        Drawing        = $drawingName
        SavedAt        = $savedAt
        SourceSize     = $size
        SourceMtimeUtc = $ticks
        Dirty          = [bool]$Dirty
        Label          = [string]$labelValue
    }
}

function New-BackupSnapshot {
    param($Document, [string]$BackupDir, [string]$Label, [switch]$Force)
    if (-not $BackupDir) { return $null }
    # Fail-closed: only a drawing that was never saved has nothing to back up.
    # A COM failure while reading the path, or a path that no longer resolves
    # (deleted file, disconnected network drive, missing permissions), throws so
    # the write op aborts with BACKUP_FAILED instead of silently changing the
    # drawing without a restore point.
    $source = ''
    try { $source = [string](Com { $Document.FullName }).Value } catch {
        throw ('backup failed: could not read the drawing path from AutoCAD: ' + $_.Exception.Message)
    }
    $source = $source.Trim()
    if (-not $source) {
        Warn 'the drawing has never been saved, so there is no file to back up; this change relies on the AutoCAD undo stack'
        return $null
    }
    $sourceExists = $false
    try {
        $sourceExists = Test-Path -LiteralPath $source -PathType Leaf
    } catch {
        throw ('backup failed: source file is missing or unreachable: ' + $source + ' (' + $_.Exception.Message + ')')
    }
    if (-not $sourceExists) {
        # Test-Path also returns false for a permission or network failure, not
        # only for a missing file; File.Exists is the last fallback before the
        # backup is declared impossible.
        try { $sourceExists = [System.IO.File]::Exists($source) } catch { $sourceExists = $false }
    }
    if (-not $sourceExists) {
        throw ('backup failed: source file is missing or unreachable: ' + $source)
    }
    $dirty = $false
    try { $dirty = -not [bool](Com { $Document.Saved }).Value } catch { }
    $info = New-FileSnapshot -Source $source -BackupDir $BackupDir -Label $Label -Dirty $dirty -Force:$Force
    if ($null -ne $info -and $dirty) {
        Warn ('the backup contains the last saved version; unsaved changes are not included: ' + $info.Path)
    }
    return $info
}

# Backups are fail-closed: every write op aborts when its backup cannot be
# created, so a full disk or a bad backup dir can never leave a modified drawing
# without a restore point. DSH_AUTO_CAD_NO_BACKUP=1 (host side) is the explicit
# opt-out: the host then passes no backupDir at all.
function Backup-Document {
    param($Document, [string]$BackupDir, [string]$Label = $script:CurrentOp, [switch]$Force)
    $info = New-BackupSnapshot -Document $Document -BackupDir $BackupDir -Label $Label -Force:$Force
    if ($null -eq $info) { return $null }
    return $info.Path
}

function Assert-CommandSafe {
    param([string]$Command)
    if (-not $Command) { return }
    # One command element can hide extra commands behind CR/LF (SendCommand turns
    # every CR/LF into Enter), for example "_.REDRAW`r_ERASE`r_ALL". Every line is
    # therefore checked on its own.
    $lines = @($Command -split "`r`n|`r|`n")
    # v0.45.1 B1.1: commands that must never be sent through the command line,
    # even with a complete argument list. Each one stops at a localized prompt or
    # opens a modal dialog, and several can change the in-memory drawing. The value
    # names the supported tool so the refusal is actionable.
    $neverViaCommand = @{
        'PLOT'        = 'cad_file export_pdf / cad_batch_plot / cad_layout'
        'PUBLISH'     = 'cad_file export_pdf / cad_batch_plot / cad_layout'
        'EXPORT'      = 'cad_file export_pdf / cad_batch_plot / cad_layout'
        'PAGESETUP'   = 'cad_file export_pdf / cad_batch_plot / cad_layout'
        'OPTIONS'     = 'cad_command with variables / cad_status'
        'UNITS'       = 'cad_command with variables'
        'OSNAP'       = 'cad_command with variables'
        'QNEW'        = 'cad_file new'
        'NEW'         = 'cad_file new'
        'OPEN'        = 'cad_file open'
        'SAVEAS'      = 'cad_file save_as'
        'RECOVER'     = 'cad_connect recover / cad_file open'
        'XATTACH'     = 'cad_xref'
        'IMAGEATTACH' = 'cad_xref'
        'BHATCH'      = 'cad_hatch'
        'HATCH'       = 'cad_hatch'
    }
    # Names that open a dialog; their '-NAME' form with a complete argument list is
    # still allowed for the scriptable ones (-LAYER, -DIMSTYLE, -STYLE, ...).
    $dialog = @('IMPORT', 'STYLE', 'DIMSTYLE', 'LAYER', 'LINETYPE', 'XREF', 'IMAGE', 'WBLOCK', 'BLOCK', 'INSERT', 'ATTEDIT', 'DDEDIT', 'QSELECT', 'FILTER', 'BOUNDARY')
    $needsArgs = @('ZOOM', 'PAN', 'PLINE', 'SPLINE', 'TRIM', 'EXTEND', 'FILLET', 'CHAMFER', 'OFFSET', 'ARRAY', 'MIRROR', 'MOVE', 'COPY', 'ROTATE', 'SCALE', 'STRETCH', 'DIVIDE', 'MEASURE', 'TEXT', 'MTEXT', 'POLYGON', 'RECTANG', 'ELLIPSE', 'CIRCLE', 'ARC', 'DONUT', 'BREAK', 'LENGTHEN', 'ERASE', 'XLINE', 'XPLODE')
    # One-letter command aliases: "E" alone still prompts for objects, so the
    # alias must resolve to its command before the no-argument checks run.
    $alias = @{
        'L' = 'PLINE'; 'PL' = 'PLINE'; 'M' = 'MOVE'; 'C' = 'CIRCLE'; 'A' = 'ARC'
        'TR' = 'TRIM'; 'EX' = 'EXTEND'; 'F' = 'FILLET'; 'CO' = 'COPY'; 'CP' = 'COPY'
        'RO' = 'ROTATE'; 'SC' = 'SCALE'; 'O' = 'OFFSET'; 'MI' = 'MIRROR'
        'S' = 'STRETCH'; 'E' = 'ERASE'; 'B' = 'BLOCK'; 'I' = 'INSERT'; 'H' = 'HATCH'
        'DT' = 'TEXT'; 'T' = 'MTEXT'; 'XL' = 'XLINE'; 'AR' = 'ARRAY'; 'BR' = 'BREAK'
        'X' = 'XPLODE'
    }
    foreach ($line in $lines) {
        $trimmed = $line.Trim()
        if (-not $trimmed) { continue }
        $tokens = @($trimmed -split '\s+')
        $raw = $tokens[0]
        # The standard command-line spelling puts an underscore/dot in front of the
        # dash ("_.-LAYER", "_.-PLOT"); strip those before deciding whether this is
        # the '-COMMAND' form, otherwise the dialog check below rejects it.
        $commandForm = $raw.TrimStart('.', '_')
        $minusForm = $commandForm.StartsWith('-')
        $name = $commandForm.TrimStart('-').ToUpperInvariant()
        $canonical = $name
        if ($alias.ContainsKey($name)) { $canonical = $alias[$name] }
        $argCount = $tokens.Count - 1
        # v0.45.1 B1.1: this check must come BEFORE the '-NAME' form below. The old
        # order let a complete argument list ("_.-PLOT _Y") walk past the dialog
        # check and hang AutoCAD at a localized prompt with the backup already made.
        if ($neverViaCommand.ContainsKey($canonical)) {
            throw ("command '$raw' is never sent through the command line: it stops at a localized prompt, opens a dialog, or changes the drawing; use " + $neverViaCommand[$canonical] + " instead, or cad_lisp for a scripted equivalent")
        }
        if ($minusForm) {
            if ($argCount -eq 0) {
                throw ("command '$raw' needs arguments; a bare '-$name' still stops at a prompt. Supply the full argument list, or use cad_lisp/cad_draw")
            }
            continue
        }
        if ($dialog -contains $canonical) {
            throw ("command '$raw' opens a dialog (or a palette) and blocks COM automation; use the command-line form '-$name' with arguments, or cad_lisp/cad_edit")
        }
        if ($needsArgs -contains $canonical -and $argCount -eq 0) {
            throw ("command '$raw' needs user input; provide its options/coordinates (e.g. '_.ZOOM _E'), send one complete command per element, or use cad_lisp/cad_command with a complete sequence")
        }
        # A command word after the first token ("_.REDRAW ERASE") can start a
        # second command on the same command line; refuse known interactive names.
        if ($argCount -gt 0) {
            for ($i = 1; $i -lt $tokens.Count; $i++) {
                $other = $tokens[$i].TrimStart('.', '_', '-').ToUpperInvariant()
                if (($neverViaCommand.ContainsKey($other)) -or ($dialog -contains $other) -or ($needsArgs -contains $other)) {
                    throw ("command '$raw' contains another command name ('" + $tokens[$i] + "') after its first token; send one complete command per element, or use cad_lisp")
                }
            }
        }
    }
}

# ------------------------------------------------------------ save versions
# AutoCAD's SaveAs version enum is not the documented acSaveAsType ordering on
# this build: 64 is the 2018 DWG, 60 the 2013 DWG, 12 the 2000 DWG, and the DXF
# values are 65 (2018), 61 (2013), 13 (2000). Verified by reading the file header.
function Get-SaveVersionInfo {
    param([string]$Version, [string]$Extension)
    $text = ([string]$Version).Trim().ToLowerInvariant()
    if (-not $text -or $text -eq 'native' -or $text -eq 'current') {
        return [ordered]@{ Label = 'native'; Enum = $null }
    }
    $match = [regex]::Match($text, '(\d{4})')
    if (-not $match.Success) { throw "unrecognised version '$Version' (use 2018, 2013, 2000 or native)" }
    $year = $match.Groups[1].Value
    $isDxf = ([string]$Extension).ToLowerInvariant() -eq '.dxf'
    if ($isDxf) {
        $table = @{ '2018' = 65; '2013' = 61; '2000' = 13 }
    } else {
        $table = @{ '2018' = 64; '2013' = 60; '2000' = 12 }
    }
    if (-not $table.ContainsKey($year)) { throw "version $year is not supported for $Extension (use 2018, 2013 or 2000)" }
    return [ordered]@{ Label = $year; Enum = [int]$table[$year] }
}

# AutoCAD can finish writing a DWG a moment after SaveAs returns; the host
# fingerprint includes size+mtime, so a second query right after save_as could
# miss the entity-dump cache. Wait until both are stable before reporting success.
function Wait-FileStable {
    param([string]$Path, [int]$TimeoutMs = 3000)
    $sw = [System.Diagnostics.Stopwatch]::StartNew()
    $lastSignature = ''
    while ($sw.ElapsedMilliseconds -lt $TimeoutMs) {
        try {
            $item = Get-Item -LiteralPath $Path -ErrorAction Stop
            $signature = [string]$item.Length + '|' + [string]$item.LastWriteTimeUtc.Ticks
            if ($item.Length -gt 0 -and $signature -eq $lastSignature) { return $item }
            $lastSignature = $signature
        } catch { }
        Start-Sleep -Milliseconds 120
    }
    try { return (Get-Item -LiteralPath $Path -ErrorAction Stop) } catch { return $null }
}

function Read-SavedCadVersion {
    param([string]$Path)
    try {
        $fs = [System.IO.File]::Open($Path, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::ReadWrite)
        try {
            $buf = New-Object byte[] 6
            $n = $fs.Read($buf, 0, 6)
            if ($n -lt 6) { return '' }
            return (-join ($buf | ForEach-Object { [char]$_ }))
        } finally { $fs.Close() }
    } catch { return '' }
}

function Read-DxfVersion {
    param([string]$Path)
    try {
        $fs = [System.IO.File]::Open($Path, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::ReadWrite)
        try {
            $buf = New-Object byte[] 8192
            $n = $fs.Read($buf, 0, 8192)
            $text = $script:AnsiEncoding.GetString($buf, 0, [Math]::Max(0, $n))
        } finally { $fs.Close() }
        $match = [regex]::Match($text, '\$ACADVER\s*\r?\n\s*1\s*\r?\n\s*(AC\d+)')
        if ($match.Success) { return $match.Groups[1].Value }
        $fallback = [regex]::Match($text, 'AC10\d\d')
        return $(if ($fallback.Success) { $fallback.Value } else { '' })
    } catch { return '' }
}

function Test-DxfComplete {
    param([string]$Path)
    try {
        $length = (Get-Item -LiteralPath $Path).Length
        if ($length -le 0) { return $false }
        $take = [int][Math]::Min(2048, $length)
        $fs = [System.IO.File]::Open($Path, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::ReadWrite)
        try {
            $fs.Seek(-$take, [System.IO.SeekOrigin]::End) | Out-Null
            $buf = New-Object byte[] $take
            $n = $fs.Read($buf, 0, $take)
        } finally { $fs.Close() }
        $text = $script:AnsiEncoding.GetString($buf, 0, [Math]::Max(0, $n))
        return $text.Contains('EOF')
    } catch { return $false }
}


# AutoCAD's own `load` is gated by SECURELOAD, and Document.SetVariable cannot
# change that variable. LISP `setvar` can, so the loader lowers SECURELOAD for
# exactly one load and restores it inside the same expression. If Esc or a
# timeout interrupts that expression the restore never runs, so the original
# value is journaled first and re-applied at the start of the next request.

function Restore-SecureLoadJournal {
    param($App)
    $ownPath = $script:SecureLoadJournalPath
    # Prefer this session's file; fall back to a journal left by an earlier DSH
    # session (host restart gives every session a new sessionTag).
    $journal = Resolve-StateReadPath -OwnPath $ownPath -BaseName 'dsh-cad-secureload'
    if (-not $journal) { return }
    try {
        $record = Get-Content -LiteralPath $journal -Raw | ConvertFrom-Json
        $value = [int]$record.value
        # SECURELOAD only accepts 0..2; a tampered/corrupt record must not be
        # echoed into SetVariable, and it must not be retried forever either.
        if ($value -lt 0 -or $value -gt 2) {
            Warn ('the pending SECURELOAD journal holds an invalid value (' + $value + ') and was removed without changing SECURELOAD: ' + $journal)
            Remove-StateFile $journal
            return
        }
        $doc = $null
        try { $doc = $App.ActiveDocument } catch { $doc = $null }
        if ($null -eq $doc) { return }
        $null = $doc.SendCommand('(setvar "SECURELOAD" ' + $value + ')' + [string][char]13)
        $sw = [System.Diagnostics.Stopwatch]::StartNew()
        $restored = $false
        while ($sw.ElapsedMilliseconds -lt 3000) {
            Start-Sleep -Milliseconds 50
            try {
                $now = [int](Com -TimeoutMs 2000 -Block { $doc.GetVariable('SECURELOAD') }).Value
                if ($now -eq $value) { $restored = $true; break }
            } catch { }
        }
        if ($restored) {
            Remove-StateFile $journal
            if ($journal -ne $ownPath) {
                Warn ('restored SECURELOAD=' + $value + ' from a journal left by an earlier session')
            } else {
                Warn ('restored SECURELOAD=' + $value + ' after an interrupted LISP call')
            }
        } else {
            Warn ('could not confirm the SECURELOAD restore; run (setvar "SECURELOAD" ' + $value + ') in AutoCAD')
        }
    } catch {
        Warn ('SECURELOAD restore failed: ' + $_.Exception.Message)
    }
}

function Invoke-LispCode {
    param($Document, [string]$Code, [int]$TimeoutMs = 30000)
    if (-not $Code -or -not $Code.Trim()) { throw 'code must contain at least one LISP form' }

    $dir = Join-Path $env:TEMP ('dsh-cad-lisp-' + [guid]::NewGuid().ToString('N').Substring(0, 8))
    New-Item -ItemType Directory -Force -Path $dir | Out-Null
    $srcPath = Join-Path $dir 'code.lsp'
    $outPath = Join-Path $dir 'result.txt'
    # AutoCAD reads LISP source as ANSI text: encode it with the system code page.
    [System.IO.File]::WriteAllText($srcPath, $Code, $script:AnsiEncoding)
    $srcLisp = $srcPath -replace '\\', '/'
    $outLisp = $outPath -replace '\\', '/'

    # MILLISECS around the load measures the real LISP execution time; the time
    # the worker spends waiting for the result file is reported separately.
    $expression = '(progn (setq *dsh-sl* (getvar "SECURELOAD")) (setvar "SECURELOAD" 0) '
    $expression += '(setq *dsh-t0* (getvar "MILLISECS")) '
    $expression += '(setq *dsh-r* (vl-catch-all-apply (quote load) (list "' + $srcLisp + '"))) '
    $expression += '(setq *dsh-t1* (getvar "MILLISECS")) '
    $expression += '(setvar "SECURELOAD" *dsh-sl*) '
    $expression += '(setq *dsh-f* (open "' + $outLisp + '" "w")) '
    $expression += '(write-line (strcat "ACAD " (itoa (- *dsh-t1* *dsh-t0*))) *dsh-f*) '
    $expression += '(write-line (if (vl-catch-all-error-p *dsh-r*) (strcat "ERR " (vl-catch-all-error-message *dsh-r*)) (strcat "OK " (vl-princ-to-string *dsh-r*))) *dsh-f*) '
    $expression += '(close *dsh-f*) (princ))'

    # Journal the original SECURELOAD before lowering it; if this call is
    # interrupted (Esc/timeout/kill) the next request restores it.
    try {
        $currentSecureLoad = [int](Com -TimeoutMs 3000 -Block { $Document.GetVariable('SECURELOAD') }).Value
        $journalRecord = [ordered]@{ value = $currentSecureLoad; at = (Get-Date).ToUniversalTime().ToString('o') }
        [System.IO.File]::WriteAllText($script:SecureLoadJournalPath, (ConvertTo-Json $journalRecord -Compress), $script:Utf8)
    } catch {
        # The call still lowers SECURELOAD (the LISP restores it on the normal
        # path), but an interruption would leave it at 0 with no record. Say so
        # instead of hiding the gap behind an empty catch.
        Warn ('could not journal SECURELOAD before lowering it; if this call is interrupted SECURELOAD may stay 0: ' + $_.Exception.Message)
    }

    try {
        $null = Com -TimeoutMs 5000 -Block { $Document.SendCommand($expression + [string][char]13) }
        $sw = [System.Diagnostics.Stopwatch]::StartNew()
        # Fast first polls keep overheadMs small for quick LISP calls; the interval
        # grows so long jobs do not spin on the file system.
        $pollDelay = 20
        while ($sw.ElapsedMilliseconds -lt $TimeoutMs) {
            # Keep the cross-session lock heartbeat fresh during long LISP calls
            # (throttled inside the helper).
            Update-CadLockHeartbeat
            if (Test-Path -LiteralPath $outPath) { break }
            Start-Sleep -Milliseconds $pollDelay
            if ($pollDelay -lt 150) { $pollDelay += 10 }
        }
        if (-not (Test-Path -LiteralPath $outPath)) {
            # Break the stuck command before failing; the SECURELOAD journal is
            # intentionally kept for the next request to re-apply.
            try { $null = Com -TimeoutMs 3000 -Block { $Document.SendCommand([string][char]27 + [string][char]13) } } catch { }
            # SendCommand blocks while AutoCAD executes the LISP, so this branch
            # cannot interrupt a long computation; the host watchdog may kill this
            # worker first. Say so, so the caller knows the LISP may still run.
            throw ("the LISP did not finish within {0} ms; it may still be running inside AutoCAD. Wait for it to finish and retry, or call cad_connect with recover=true only if AutoCAD stays stuck at a prompt (sending keys while the LISP runs can cancel it)" -f $TimeoutMs)
        }
        $allText = ([System.IO.File]::ReadAllText($outPath, $script:AnsiEncoding)).Trim()
        $acadMs = $null
        $raw = $allText
        # First line is the LISP execution time; everything after it is the payload.
        $textLines = [System.IO.File]::ReadAllLines($outPath, $script:AnsiEncoding)
        if ($textLines.Count -gt 0) {
            $acadMatch = [regex]::Match(([string]$textLines[0]).Trim(), '^ACAD\s+(-?\d+)$')
            if ($acadMatch.Success) {
                $acadMs = [int]$acadMatch.Groups[1].Value
                if ($acadMs -lt 0) { $acadMs = $null }
                $raw = (($textLines | Select-Object -Skip 1) -join "`n").Trim()
            }
        }
        $overheadMs = [int]$sw.ElapsedMilliseconds
        # The LISP expression restored SECURELOAD itself; the journal is no
        # longer needed once its result file has been read.
        Remove-Item -LiteralPath $script:SecureLoadJournalPath -Force -ErrorAction SilentlyContinue
        if ($raw.StartsWith('ERR ')) {
            $timingText = ''
            if ($null -ne $acadMs) { $timingText = ' after ' + $acadMs + ' ms' }
            throw ('LISP error' + $timingText + ': ' + $raw.Substring(4).Trim())
        }
        $value = ''
        if ($raw.StartsWith('OK ')) { $value = $raw.Substring(3).Trim() }
        return [ordered]@{
            result     = $value
            acadMs     = $acadMs
            overheadMs = $overheadMs
            elapsedMs  = $(if ($null -ne $acadMs) { [int]$acadMs } else { $overheadMs })
            # Deprecated since v0.51.0 C4 (kept for compatibility): this is the
            # length of the code handed to AutoCAD, not the source file size.
            sourceLen  = $Code.Length
        }
    } finally {
        Remove-Item -LiteralPath $dir -Recurse -Force -ErrorAction SilentlyContinue
    }
}

# v0.51.0 C4: line-count rule shared by code and file mode. A line break is one
# CRLF, CR or LF sequence; a trailing line break does not add an extra empty
# line. Empty text has zero lines; a whitespace-only single line is 1.
function Get-LispLineCount {
    param([string]$Text)
    if ([string]::IsNullOrEmpty($Text)) { return 0 }
    $breaks = [regex]::Matches($Text, '\r\n|\r|\n').Count
    $lastCode = [int]$Text[$Text.Length - 1]
    if ($lastCode -ne 13 -and $lastCode -ne 10) { $breaks += 1 }
    return $breaks
}

# v0.51.0 C4: whole-drawing entity count via (sslength (ssget "_X")) as frozen
# in F-05. Returns $null when the count cannot be read, so the caller can report
# entityDelta:null + LISP_ENTITY_COUNT_UNAVAILABLE instead of faking zero.
function Get-LispEntityTotal {
    param($Document, [int]$TimeoutMs = 4000)
    $probe = '(if (setq *dsh-c4-ss* (ssget "_X")) (itoa (sslength *dsh-c4-ss*)) "0")'
    try {
        $invoke = Invoke-LispCode -Document $Document -Code $probe -TimeoutMs $TimeoutMs
    } catch { return $null }
    $text = ([string]$invoke.result).Trim()
    $count = 0
    if (-not [int]::TryParse($text, [ref]$count)) { return $null }
    if ($count -lt 0) { return $null }
    return $count
}

function Op-Lisp {
    param($App, $a)
    $doc = Get-AcadDocument -App $App
    $timeout = 30000
    if ($null -ne $a.timeoutMs) { $timeout = ConvertTo-IntStrict -Value $a.timeoutMs -Label 'timeoutMs' }
    $filePath = ''
    if ($null -ne $a.file -and ([string]$a.file).Trim()) { $filePath = ([string]$a.file).Trim() }
    $code = ''
    $loadedFile = ''
    $fileBytes = $null
    $sourceLineCount = 0
    if ($filePath) {
        $inline = [string]$a.code
        if ($inline -and $inline.Trim()) { Warn 'both code and file were passed; the file is used' }
        $full = ''
        try { $full = [System.IO.Path]::GetFullPath($filePath) } catch { throw ('invalid LISP file path: ' + $filePath) }
        if (-not (Test-Path -LiteralPath $full -PathType Leaf)) { throw ('LISP file not found: ' + $full) }
        $extension = [System.IO.Path]::GetExtension($full).ToLowerInvariant()
        if ($extension -ne '.lsp' -and $extension -ne '.lisp') {
            throw ("the LISP file must end with .lsp or .lisp (got '" + $extension + "')")
        }
        # v0.51.0 C4: file metadata is read here, BEFORE the backup and the
        # load. An unreadable or empty/whitespace-only file must fail without
        # creating a restore point or executing anything.
        try {
            $fileBytes = [long](Get-Item -LiteralPath $full -ErrorAction Stop).Length
            $sourceText = [System.IO.File]::ReadAllText($full, $script:AnsiEncoding)
        } catch {
            throw ('cannot read LISP file: ' + $full + ': ' + $_.Exception.Message)
        }
        if ([string]::IsNullOrEmpty($sourceText) -or -not $sourceText.Trim()) {
            throw ('LISP_FILE_EMPTY: the LISP file is empty or contains only whitespace: ' + $full)
        }
        $sourceLineCount = Get-LispLineCount -Text $sourceText
        # Invoke-LispCode lowers SECURELOAD for exactly this load, so the same
        # sandbox escape hatch used for inline code also allows (load ...).
        $code = '(load ' + (Format-LispString $full) + ')'
        $loadedFile = $full
    } else {
        $code = [string]$a.code
        if (-not $code -or -not $code.Trim()) { throw 'code must contain at least one LISP form (or pass file)' }
        $sourceLineCount = Get-LispLineCount -Text $code
    }
    # v0.45.1 B3.2: LISP can write arbitrary drawing content and the host can
    # never predict it, so the backup happens BEFORE the code runs (a broken
    # LISP must still leave a restore point). Fail-closed like every other write
    # op: no backup -> do not run. A never-saved drawing has no file to copy and
    # keeps relying on the AutoCAD undo stack (New-BackupSnapshot warns).
    $backupPath = $null
    if ($a.backupDir) {
        try { $backupPath = Backup-Document -Document $doc -BackupDir ([string]$a.backupDir) }
        catch { throw ('backup failed, write aborted: ' + $_.Exception.Message) }
    }
    # B2: the pre-op counter record is written centrally by the dispatcher (it
    # covers every write op); nothing extra is needed here.
    # v0.51.0 C4: entityDelta is measured around the user code only.
    $beforeEntities = Get-LispEntityTotal -Document $doc
    try {
        $result = Invoke-LispCode -Document $doc -Code $code -TimeoutMs $timeout
    } catch {
        # The backup already exists: keep the restore point visible in the error,
        # otherwise a failed LISP looks like "nothing was recorded" (B3.2).
        if ($backupPath) {
            throw ($_.Exception.Message + ' (restore point: ' + $backupPath + ')')
        }
        throw
    }
    $afterEntities = Get-LispEntityTotal -Document $doc
    $entityDelta = $null
    if ($null -ne $beforeEntities -and $null -ne $afterEntities) {
        $entityDelta = [int]($afterEntities - $beforeEntities)
    } else {
        Warn 'LISP_ENTITY_COUNT_UNAVAILABLE: could not read the whole-drawing entity count before/after the LISP; entityDelta is null'
    }
    if ($loadedFile) {
        # v0.51.0 C4: file mode returns a metadata summary instead of the load
        # return value (which used to be just the last entmake table).
        $summary = [ordered]@{
            loaded      = $true
            file        = $loadedFile
            fileBytes   = $fileBytes
            lineCount   = [int]$sourceLineCount
            elapsedMs   = $result['elapsedMs']
            acadMs      = $result['acadMs']
            overheadMs  = $result['overheadMs']
            entityDelta = $entityDelta
            sourceLen   = $result['sourceLen']
        }
        if ($backupPath) { $summary['backup'] = $backupPath }
        return $summary
    }
    $result['lineCount'] = [int]$sourceLineCount
    $result['entityDelta'] = $entityDelta
    if ($backupPath) { $result['backup'] = $backupPath }
    return $result
}

# ------------------------------------------------------------ geometry helpers

# Coordinates arrive as JSON arrays. Validate them strictly before use so a
# string, a scalar, a hashtable or an array with missing components can never be
# turned into a wrong coordinate silently ("10,20" used to become (49,48,44)).
function Convert-CoordinateNumber {
    param([object]$Value, [string]$Label)
    if ($null -eq $Value) {
        throw ($Label + ' must contain only finite numbers (found an empty value)')
    }
    if (($Value -is [string]) -or ($Value -is [char]) -or ($Value -is [bool])) {
        throw ($Label + ' must contain only finite numbers (found ' + $Value.GetType().Name + " '" + [string]$Value + "')")
    }
    if (($Value -is [System.Collections.IList]) -or ($Value -is [System.Collections.IDictionary])) {
        throw ($Label + ' must contain only finite numbers (found a nested ' + $Value.GetType().Name + ')')
    }
    $text = ''
    try { $text = [System.Convert]::ToString($Value, [System.Globalization.CultureInfo]::InvariantCulture) } catch { $text = [string]$Value }
    $number = 0.0
    if (-not [double]::TryParse($text, [System.Globalization.NumberStyles]::Float, [System.Globalization.CultureInfo]::InvariantCulture, [ref]$number)) {
        throw ($Label + ' must contain only finite numbers (found ' + $Value.GetType().Name + " '" + $text + "')")
    }
    if ([double]::IsNaN($number) -or [double]::IsInfinity($number)) {
        throw ($Label + ' must contain only finite numbers (found NaN or Infinity)')
    }
    return $number
}

function Test-CoordinateArray {
    param([object]$Value, [string]$Label)
    if ($null -eq $Value) {
        throw ($Label + ' is required: an array of at least two finite numbers')
    }
    if (($Value -is [string]) -or ($Value -is [char]) -or ($Value -is [bool]) -or ($Value -is [System.Collections.IDictionary])) {
        throw ($Label + ' must be an array of at least two finite numbers (got ' + $Value.GetType().Name + ')')
    }
    if (-not (($Value -is [System.Collections.IList]) -or ($Value -is [System.Array]))) {
        throw ($Label + ' must be an array of at least two finite numbers (got ' + $Value.GetType().Name + ')')
    }
}

# --------------------------------------------------------- strict conversions
# User parameters arrive as JSON values whose PowerShell type must not be trusted:
# the string "false" is truthy, "10" can become 10 or 49 depending on the cast,
# and a missing array element silently becomes 0. Every user parameter goes
# through one of these helpers so a wrong type becomes a readable error instead
# of silently wrong data in the drawing (K4).
function Get-JsonTypeLabel($Value) {
    if ($null -eq $Value) { return 'null' }
    return $Value.GetType().Name
}

function ConvertTo-BoolStrict {
    param([object]$Value, [string]$Label)
    if ($null -eq $Value) { return $null }
    if ($Value -is [bool]) { return $Value }
    throw ($Label + ' must be true or false (got ' + (Get-JsonTypeLabel $Value) + " '" + [string]$Value + "')")
}

function Format-StrictNumber([double]$Value) {
    return $Value.ToString('0.##########', [System.Globalization.CultureInfo]::InvariantCulture)
}

function ConvertTo-NumberStrict {
    param(
        [object]$Value,
        [string]$Label,
        [double]$Min = [double]::MinValue,
        [double]$Max = [double]::MaxValue
    )
    if ($null -eq $Value) { throw ($Label + ' must be a number (got null)') }
    if (($Value -is [string]) -or ($Value -is [char]) -or ($Value -is [bool])) {
        throw ($Label + ' must be a number (got ' + (Get-JsonTypeLabel $Value) + " '" + [string]$Value + "')")
    }
    if (($Value -is [System.Collections.IList]) -or ($Value -is [System.Collections.IDictionary])) {
        throw ($Label + ' must be a number (got a nested ' + (Get-JsonTypeLabel $Value) + ')')
    }
    $number = 0.0
    try { $number = [System.Convert]::ToDouble($Value, [System.Globalization.CultureInfo]::InvariantCulture) }
    catch { throw ($Label + ' must be a number (got ' + (Get-JsonTypeLabel $Value) + " '" + [string]$Value + "')") }
    if ([double]::IsNaN($number) -or [double]::IsInfinity($number)) {
        throw ($Label + ' must be a finite number (got NaN or Infinity)')
    }
    if ($number -lt $Min -or $number -gt $Max) {
        throw ($Label + ' is out of range (got ' + (Format-StrictNumber $number) + '; allowed ' + (Format-StrictNumber $Min) + ' to ' + (Format-StrictNumber $Max) + ')')
    }
    return $number
}

function ConvertTo-IntStrict {
    param(
        [object]$Value,
        [string]$Label,
        [double]$Min = -2147483648.0,
        [double]$Max = 2147483647.0
    )
    $number = ConvertTo-NumberStrict -Value $Value -Label $Label -Min $Min -Max $Max
    if ([math]::Floor($number) -ne $number) {
        throw ($Label + ' must be an integer (got ' + (Format-StrictNumber $number) + ')')
    }
    if ($number -lt -2147483648.0 -or $number -gt 2147483647.0) {
        throw ($Label + ' is out of the integer range (got ' + (Format-StrictNumber $number) + ')')
    }
    return [int]$number
}

function ConvertTo-PointStrict {
    param([object]$Value, [string]$Label, [int]$Count = 0)
    if ($null -eq $Value) { throw ($Label + ' is required: an array of numbers') }
    if (($Value -is [string]) -or ($Value -is [char]) -or ($Value -is [bool]) -or ($Value -is [System.Collections.IDictionary])) {
        throw ($Label + ' must be an array of numbers (got ' + (Get-JsonTypeLabel $Value) + ')')
    }
    if (-not (($Value -is [System.Collections.IList]) -or ($Value -is [System.Array]))) {
        throw ($Label + ' must be an array of numbers (got ' + (Get-JsonTypeLabel $Value) + ')')
    }
    $items = @($Value)
    if ($Count -gt 0) {
        if ($items.Count -ne $Count) {
            throw ($Label + ' needs exactly ' + $Count + ' numbers (got ' + $items.Count + ')')
        }
    } else {
        if ($items.Count -lt 2) { throw ($Label + ' needs at least two numbers (got ' + $items.Count + ')') }
        if ($items.Count -gt 3) { throw ($Label + ' accepts at most three numbers (got ' + $items.Count + ')') }
    }
    $result = New-Object System.Collections.Generic.List[double]
    for ($i = 0; $i -lt $items.Count; $i++) {
        $result.Add((ConvertTo-NumberStrict -Value $items[$i] -Label ($Label + '[' + $i + ']')))
    }
    return [double[]]$result.ToArray()
}

function ConvertTo-ComPointStrict {
    # COM methods take a 3-element point; a user-facing coordinate is exactly [x, y].
    param([object]$Value, [string]$Label)
    $point = ConvertTo-PointStrict -Value $Value -Label $Label -Count 2
    return [double[]]@($point[0], $point[1], 0.0)
}

function ConvertTo-LineweightStrict {
    param([object]$Value, [string]$Label)
    $lineweight = ConvertTo-IntStrict -Value $Value -Label $Label
    if ($script:ValidLineweights -notcontains $lineweight) {
        throw ($Label + ' must be a legal lineweight value (' + ($script:ValidLineweights -join ', ') + '); got ' + $lineweight)
    }
    return $lineweight
}

function Pt {
    param([object]$Value, [string]$Label = 'a coordinate')
    $point = ConvertTo-PointStrict -Value $Value -Label $Label
    $z = 0.0
    if ($point.Count -ge 3) { $z = [double]$point[2] }
    return @([double]$point[0], [double]$point[1], $z)
}

function Ensure-Layer {
    param($Document, [string]$Name, [object]$Color)
    if (-not $Name) { return }
    $existing = $null
    try { $existing = $Document.Layers.Item($Name) } catch { $existing = $null }
    if ($null -eq $existing) {
        $existing = (Com { $Document.Layers.Add($Name) }).Value
        if ($null -ne $Color) { try { $existing.color = [int]$Color } catch { Warn ("layer color: " + $_.Exception.Message) } }
    }
}

function Set-Num($Object, [string]$Property, [object]$Value) {
    if ($null -eq $Value) { return }
    try { $Object.$Property = [double]$Value } catch { Warn ("$Property=" + $_.Exception.Message) }
}

function Set-EntityLinetype {
    param($Entity, $Document, [string]$Name)
    if (-not $Name) { return 'ok' }
    try { $Entity.Linetype = $Name; return 'ok' }
    catch {
        # A fresh drawing only has ByBlock/ByLayer/Continuous loaded, so load the
        # requested linetype from the standard .lin files once, then retry.
        $loaded = $false
        foreach ($file in @('acadiso.lin', 'acad.lin', 'acadISO.lin')) {
            try { $null = (Com -TimeoutMs 5000 -Block { $Document.Linetypes.Load($Name, $file) }).Value; $loaded = $true; break } catch { }
        }
        if ($loaded) {
            try { $Entity.Linetype = $Name; return 'ok' }
            catch { return ("linetype '$Name' was loaded but could not be applied: " + $_.Exception.Message) }
        }
        return ("linetype '$Name' is not loaded and not found in acadiso.lin/acad.lin; the entity keeps ByLayer")
    }
}

function Apply-Common {
    param($Entity, [object]$Spec, $Document)
    if ($null -ne $Spec.layer -and ([string]$Spec.layer).Trim()) {
        $layerName = [string]$Spec.layer
        $layerColor = $null
        if ($null -ne $Spec.layerColor) { $layerColor = ConvertTo-IntStrict $Spec.layerColor 'layerColor' 1 255 }
        Ensure-Layer -Document $Document -Name $layerName -Color $layerColor
        try { $Entity.Layer = $layerName } catch { Warn ('layer: ' + $_.Exception.Message) }
    }
    if ($null -ne $Spec.color) {
        $colorValue = ConvertTo-IntStrict $Spec.color 'color' 0 256
        try { $Entity.color = $colorValue } catch { Warn ('color: ' + $_.Exception.Message) }
    }
    if ($null -ne $Spec.linetype -and ([string]$Spec.linetype).Trim()) {
        $result = Set-EntityLinetype -Entity $Entity -Document $Document -Name ([string]$Spec.linetype)
        if ($result -ne 'ok') { Warn $result }
    }
    if ($null -ne $Spec.lineweight) {
        $lineweightValue = ConvertTo-LineweightStrict $Spec.lineweight 'lineweight'
        try { $Entity.Lineweight = $lineweightValue } catch { Warn ('lineweight: ' + $_.Exception.Message) }
    }
}

# --------------------------------------------------- v0.52.0-06 draw primitives
# solid / donut / leader are validated in full before Op-Draw takes its backup
# or creates its undo mark. The same validator runs again when an entity is
# built, so a direct New-Entity caller can never construct a malformed one.
function Format-LispDouble([double]$Value) {
    $text = $Value.ToString('R', [System.Globalization.CultureInfo]::InvariantCulture)
    if ($text.IndexOf('.') -lt 0 -and $text.IndexOf('E') -lt 0 -and $text.IndexOf('e') -lt 0) { $text += '.0' }
    return $text
}

function Read-NewPrimitivePointPair {
    param([object]$Value, [string]$Label)
    if ($null -eq $Value) { throw ($Label + ' is required: an array [x, y]') }
    if (($Value -is [string]) -or ($Value -is [char]) -or ($Value -is [bool]) -or ($Value -is [System.Collections.IDictionary])) {
        throw ($Label + ' must be [x, y] (got ' + (Get-JsonTypeLabel $Value) + ')')
    }
    if (-not (($Value -is [System.Collections.IList]) -or ($Value -is [System.Array]))) {
        throw ($Label + ' must be [x, y] (got ' + (Get-JsonTypeLabel $Value) + ')')
    }
    $items = @($Value)
    if ($items.Count -ne 2) { throw ($Label + ' needs exactly 2 finite numbers (got ' + $items.Count + ')') }
    $x = ConvertTo-NumberStrict -Value $items[0] -Label ($Label + '[0]')
    $y = ConvertTo-NumberStrict -Value $items[1] -Label ($Label + '[1]')
    return ,([double[]]@($x, $y))
}

function Get-NewPrimitiveGeometry {
    param([object]$Spec)
    if ($null -eq $Spec) { return $null }
    $typeValue = $null
    try { $typeValue = $Spec.type } catch { return $null }
    if ($null -eq $typeValue) { return $null }
    $type = ([string]$typeValue).ToLowerInvariant()
    if (@('solid', 'donut', 'leader') -notcontains $type) { return $null }

    $allowed = @('type', 'layer', 'layerColor', 'color', 'linetype', 'lineweight')
    if ($type -eq 'solid' -or $type -eq 'leader') { $allowed += 'points' }
    if ($type -eq 'donut') { $allowed += @('center', 'innerDiameter', 'outerDiameter') }
    if ($type -eq 'leader') { $allowed += 'text' }
    foreach ($property in $Spec.PSObject.Properties) {
        if ($allowed -notcontains $property.Name) {
            throw ($type + " does not accept field '" + $property.Name + "' (allowed: " + ($allowed -join ', ') + ')')
        }
    }
    if ($null -ne $Spec.layer) {
        if (-not ($Spec.layer -is [string]) -or -not ([string]$Spec.layer).Trim()) { throw ($type + ' layer must be a non-empty string') }
    }
    if ($null -ne $Spec.layerColor) { $null = ConvertTo-IntStrict -Value $Spec.layerColor -Label ($type + ' layerColor') -Min 1 -Max 255 }
    if ($null -ne $Spec.color) { $null = ConvertTo-IntStrict -Value $Spec.color -Label ($type + ' color') -Min 0 -Max 256 }
    if ($null -ne $Spec.linetype) {
        if (-not ($Spec.linetype -is [string]) -or -not ([string]$Spec.linetype).Trim()) { throw ($type + ' linetype must be a non-empty string') }
    }
    if ($null -ne $Spec.lineweight) { $null = ConvertTo-LineweightStrict -Value $Spec.lineweight -Label ($type + ' lineweight') }

    if ($type -eq 'solid' -or $type -eq 'leader') {
        $rawPoints = $Spec.points
        if ($null -eq $rawPoints) { throw ($type + ' needs points (an array of [x, y] coordinates)') }
        if (($rawPoints -is [string]) -or ($rawPoints -is [char]) -or ($rawPoints -is [bool]) -or ($rawPoints -is [System.Collections.IDictionary])) { throw ($type + ' points must be an array of [x, y] coordinates') }
        if (-not (($rawPoints -is [System.Collections.IList]) -or ($rawPoints -is [System.Array]))) { throw ($type + ' points must be an array of [x, y] coordinates') }
        $items = @($rawPoints)
        if ($type -eq 'solid' -and $items.Count -ne 4) { throw ('solid points needs exactly 4 vertices (got ' + $items.Count + ')') }
        if ($type -eq 'leader' -and $items.Count -lt 2) { throw ('leader points needs at least 2 vertices (got ' + $items.Count + ')') }
        $points = New-Object System.Collections.Generic.List[object]
        for ($i = 0; $i -lt $items.Count; $i += 1) {
            $points.Add((Read-NewPrimitivePointPair -Value $items[$i] -Label ($type + ' points[' + $i + ']')))
        }
        if ($type -eq 'solid') {
            $twiceArea = 0.0
            for ($i = 0; $i -lt 4; $i += 1) {
                $pa = $points[$i]; $pb = $points[($i + 1) % 4]
                $twiceArea += ([double]$pa[0] * [double]$pb[1]) - ([double]$pb[0] * [double]$pa[1])
            }
            if (-not ([math]::Abs($twiceArea) -gt 1e-9)) { throw 'solid points form a zero-area quadrilateral (collinear or coincident vertices)' }
            return [pscustomobject]@{ Type = 'solid'; Points = $points.ToArray(); Center = $null; InnerDiameter = $null; OuterDiameter = $null; Text = $null }
        }
        $distinct = $false
        for ($i = 1; $i -lt $points.Count; $i += 1) {
            if (([double]$points[$i][0] -ne [double]$points[0][0]) -or ([double]$points[$i][1] -ne [double]$points[0][1])) { $distinct = $true; break }
        }
        if (-not $distinct) { throw 'leader points are all coincident; at least two distinct points are required' }
        $textValue = $null
        if ($null -ne $Spec.text) {
            if (-not ($Spec.text -is [string]) -or -not ([string]$Spec.text).Trim()) { throw 'leader text must be a non-empty string when provided' }
            $textValue = [string]$Spec.text
        }
        return [pscustomobject]@{ Type = 'leader'; Points = $points.ToArray(); Center = $null; InnerDiameter = $null; OuterDiameter = $null; Text = $textValue }
    }

    $center = Read-NewPrimitivePointPair -Value $Spec.center -Label 'donut center'
    if ($null -eq $Spec.innerDiameter) { throw 'donut needs innerDiameter' }
    if ($null -eq $Spec.outerDiameter) { throw 'donut needs outerDiameter' }
    $inner = ConvertTo-NumberStrict -Value $Spec.innerDiameter -Label 'donut innerDiameter'
    $outer = ConvertTo-NumberStrict -Value $Spec.outerDiameter -Label 'donut outerDiameter'
    if (-not ($inner -gt 0.0)) { throw 'donut innerDiameter must be greater than 0' }
    if (-not ($outer -gt 0.0)) { throw 'donut outerDiameter must be greater than 0' }
    if (-not ($outer -gt $inner)) { throw 'donut outerDiameter must be greater than innerDiameter' }
    return [pscustomobject]@{ Type = 'donut'; Points = $null; Center = $center; InnerDiameter = $inner; OuterDiameter = $outer; Text = $null }
}

function Get-SpaceLispExpression {
    param([string]$LayoutName, [string]$DocSymbol = '*dsh-p-doc*')
    if (-not $LayoutName -or $LayoutName -ieq 'Model') { return '(vla-get-modelspace ' + $DocSymbol + ')' }
    return '(vla-get-block (vla-item (vla-get-layouts ' + $DocSymbol + ') ' + (Format-LispString $LayoutName) + '))'
}

function Get-NewPrimitiveLispCode {
    param([object]$Geometry, [string]$SpaceExpr)
    $type = [string]$Geometry.Type
    if ($type -eq 'solid') {
        # AddSolid: Point3 is the corner diagonally opposite Point2, so the
        # semantic boundary order p0,p1,p2,p3 is passed as p0,p1,p3,p2. The DXF
        # stores (10,11,12,13) = p0,p1,p3,p2; AutoCAD draws the SOLID boundary
        # in the order 10,11,13,12 = p0,p1,p2,p3.
        $pts = @()
        foreach ($index in @(0, 1, 3, 2)) {
            $pts += '(vlax-3d-point ' + (Format-LispDouble ([double]$Geometry.Points[$index][0])) + ' ' + (Format-LispDouble ([double]$Geometry.Points[$index][1])) + ' 0.0)'
        }
        $code = @'
(progn
  (setq *dsh-p-doc* (vla-get-activedocument (vlax-get-acad-object)))
  (setq *dsh-p-r* (vl-catch-all-apply 'vla-AddSolid (list __SPACE__ __P1__ __P2__ __P3__ __P4__)))
  (if (vl-catch-all-error-p *dsh-p-r*)
    (strcat "ERR " (vl-catch-all-error-message *dsh-p-r*))
    (strcat "OK " (vla-get-Handle *dsh-p-r*)))
)
'@
        $code = $code.Replace('__SPACE__', $SpaceExpr)
        $code = $code.Replace('__P1__', $pts[0]).Replace('__P2__', $pts[1]).Replace('__P3__', $pts[2]).Replace('__P4__', $pts[3])
        return $code
    }
    if ($type -eq 'donut') {
        $cx = [double]$Geometry.Center[0]
        $cy = [double]$Geometry.Center[1]
        $outerRadius = [double]$Geometry.OuterDiameter / 2.0
        $innerRadius = [double]$Geometry.InnerDiameter / 2.0
        $midRadius = ($outerRadius + $innerRadius) / 2.0
        $ringWidth = $outerRadius - $innerRadius
        $code = @'
(progn
  (setq *dsh-p-doc* (vla-get-activedocument (vlax-get-acad-object)))
  (setq *dsh-p-sa* (vlax-make-safearray vlax-vbDouble '(0 . 3)))
  (vlax-safearray-fill *dsh-p-sa* (list __X1__ __Y__ __X2__ __Y__))
  (setq *dsh-p-r* (vl-catch-all-apply 'vla-AddLightWeightPolyline (list __SPACE__ (vlax-make-variant *dsh-p-sa*))))
  (if (vl-catch-all-error-p *dsh-p-r*)
    (strcat "ERR " (vl-catch-all-error-message *dsh-p-r*))
    (progn
      (setq *dsh-p-e* *dsh-p-r* *dsh-p-ok* T)
      (if (vl-catch-all-error-p (vl-catch-all-apply 'vla-put-Closed (list *dsh-p-e* :vlax-true))) (setq *dsh-p-ok* nil))
      (if (vl-catch-all-error-p (vl-catch-all-apply 'vla-SetBulge (list *dsh-p-e* 0 1.0))) (setq *dsh-p-ok* nil))
      (if (vl-catch-all-error-p (vl-catch-all-apply 'vla-SetBulge (list *dsh-p-e* 1 1.0))) (setq *dsh-p-ok* nil))
      (if (vl-catch-all-error-p (vl-catch-all-apply 'vla-put-ConstantWidth (list *dsh-p-e* __WIDTH__))) (setq *dsh-p-ok* nil))
      (if *dsh-p-ok*
        (strcat "OK " (vla-get-Handle *dsh-p-e*))
        (progn
          (vl-catch-all-apply 'vla-delete (list *dsh-p-e*))
          "ERR donut polyline could not be configured; it was removed"))))
)
'@
        $code = $code.Replace('__SPACE__', $SpaceExpr)
        $code = $code.Replace('__X1__', (Format-LispDouble ($cx - $midRadius)))
        $code = $code.Replace('__X2__', (Format-LispDouble ($cx + $midRadius)))
        $code = $code.Replace('__Y__', (Format-LispDouble $cy))
        $code = $code.Replace('__WIDTH__', (Format-LispDouble $ringWidth))
        return $code
    }
    # leader: AddLeader(annotation) moves the last vertex to make room for the
    # annotation. The input vertices are restored with entmod right after the
    # native LEADER exists, keeping the MTEXT annotation association intact.
    # Without text a temporary MTEXT is used only to reach the target space via
    # AddLeader, then deleted and the leader's 340 pointer/73 flag are cleared
    # so the result is a normal annotation-less native LEADER.
    $points = @($Geometry.Points)
    $flat = @()
    $plistItems = @()
    foreach ($p in $points) {
        $xs = Format-LispDouble ([double]$p[0])
        $ys = Format-LispDouble ([double]$p[1])
        $flat += @($xs, $ys, '0.0')
        $plistItems += '(' + $xs + ' ' + $ys + ' 0.0)'
    }
    $flatList = '(list ' + ($flat -join ' ') + ')'
    $pointList = "(list " + (($plistItems | ForEach-Object { "'" + $_ }) -join ' ') + ")"
    $lastPoint = $points[$points.Count - 1]
    $lastX = Format-LispDouble ([double]$lastPoint[0])
    $lastY = Format-LispDouble ([double]$lastPoint[1])
    $maxIndex = ($points.Count * 3) - 1
    $hasText = $null -ne $Geometry.Text
    $textLiteral = if ($hasText) { Format-LispString ([string]$Geometry.Text) } else { '"dsh-leader-no-annotation"' }
    if ($hasText) {
        $code = @'
(progn
  (setq *dsh-p-doc* (vla-get-activedocument (vlax-get-acad-object)))
  (setq *dsh-p-mt* (vl-catch-all-apply 'vla-AddMText (list __SPACE__ (vlax-3d-point __LASTX__ __LASTY__ 0.0) 40.0 __TEXT__)))
  (if (vl-catch-all-error-p *dsh-p-mt*)
    (strcat "ERR " (vl-catch-all-error-message *dsh-p-mt*))
    (progn
      (setq *dsh-p-sa* (vlax-make-safearray vlax-vbDouble '(0 . __MAXINDEX__)))
      (vlax-safearray-fill *dsh-p-sa* __FLAT__)
      (setq *dsh-p-r* (vl-catch-all-apply 'vla-AddLeader (list __SPACE__ (vlax-make-variant *dsh-p-sa*) *dsh-p-mt* 3)))
      (if (vl-catch-all-error-p *dsh-p-r*)
        (progn
          (vl-catch-all-apply 'vla-delete (list *dsh-p-mt*))
          (strcat "ERR " (vl-catch-all-error-message *dsh-p-r*)))
        (progn
          ;; Capture the handles before entmod/entupd: on a cold AutoCAD start the
          ;; post-entmod VLA handle read was observed intermittently empty even
          ;; though the LEADER existed. The handles assigned at creation are stable.
          (setq *dsh-p-rh* (vla-get-Handle *dsh-p-r*) *dsh-p-mh* (vla-get-Handle *dsh-p-mt*))
          (setq *dsh-p-new* __PLIST__ *dsh-p-i* 0 *dsh-p-out* nil)
          (setq *dsh-p-ed* (entget (handent *dsh-p-rh*)))
          (foreach *dsh-p-it* *dsh-p-ed*
            (if (= (car *dsh-p-it*) 10)
              (progn
                (setq *dsh-p-out* (cons (cons 10 (nth *dsh-p-i* *dsh-p-new*)) *dsh-p-out*))
                (setq *dsh-p-i* (1+ *dsh-p-i*)))
              (setq *dsh-p-out* (cons *dsh-p-it* *dsh-p-out*))))
          (setq *dsh-p-r2* (vl-catch-all-apply 'entmod (list (reverse *dsh-p-out*))))
          (if (or (vl-catch-all-error-p *dsh-p-r2*) (null *dsh-p-r2*))
            (progn
              (vl-catch-all-apply 'vla-delete (list *dsh-p-r*))
              (vl-catch-all-apply 'vla-delete (list *dsh-p-mt*))
              (strcat "ERR " (if (vl-catch-all-error-p *dsh-p-r2*) (vl-catch-all-error-message *dsh-p-r2*) "could not restore the leader vertices; the leader was removed")))
            (progn
              (vl-catch-all-apply 'entupd (list (handent *dsh-p-rh*)))
              (strcat "OK " *dsh-p-rh* "|" *dsh-p-mh*))))))))
'@
    } else {
        $code = @'
(progn
  (setq *dsh-p-doc* (vla-get-activedocument (vlax-get-acad-object)))
  (setq *dsh-p-mt* (vl-catch-all-apply 'vla-AddMText (list __SPACE__ (vlax-3d-point __LASTX__ __LASTY__ 0.0) 40.0 __TEXT__)))
  (if (vl-catch-all-error-p *dsh-p-mt*)
    (strcat "ERR " (vl-catch-all-error-message *dsh-p-mt*))
    (progn
      (setq *dsh-p-sa* (vlax-make-safearray vlax-vbDouble '(0 . __MAXINDEX__)))
      (vlax-safearray-fill *dsh-p-sa* __FLAT__)
      (setq *dsh-p-r* (vl-catch-all-apply 'vla-AddLeader (list __SPACE__ (vlax-make-variant *dsh-p-sa*) *dsh-p-mt* 3)))
      (if (vl-catch-all-error-p *dsh-p-r*)
        (progn
          (vl-catch-all-apply 'vla-delete (list *dsh-p-mt*))
          (strcat "ERR " (vl-catch-all-error-message *dsh-p-r*)))
        (progn
          (setq *dsh-p-rh* (vla-get-Handle *dsh-p-r*))
          (vl-catch-all-apply 'vla-delete (list *dsh-p-mt*))
          (setq *dsh-p-new* __PLIST__ *dsh-p-i* 0 *dsh-p-out* nil)
          (setq *dsh-p-ed* (entget (handent *dsh-p-rh*)))
          (foreach *dsh-p-it* *dsh-p-ed*
            (cond
              ((= (car *dsh-p-it*) 10)
                (setq *dsh-p-out* (cons (cons 10 (nth *dsh-p-i* *dsh-p-new*)) *dsh-p-out*))
                (setq *dsh-p-i* (1+ *dsh-p-i*)))
              ((= (car *dsh-p-it*) 340) nil)
              ((= (car *dsh-p-it*) 73) (setq *dsh-p-out* (cons (cons 73 3) *dsh-p-out*)))
              ((= (car *dsh-p-it*) 40) (setq *dsh-p-out* (cons (cons 40 0.0) *dsh-p-out*)))
              ((= (car *dsh-p-it*) 41) (setq *dsh-p-out* (cons (cons 41 0.0) *dsh-p-out*)))
              (T (setq *dsh-p-out* (cons *dsh-p-it* *dsh-p-out*)))))
          (setq *dsh-p-r2* (vl-catch-all-apply 'entmod (list (reverse *dsh-p-out*))))
          (if (or (vl-catch-all-error-p *dsh-p-r2*) (null *dsh-p-r2*))
            (progn
              (vl-catch-all-apply 'vla-delete (list *dsh-p-r*))
              (strcat "ERR " (if (vl-catch-all-error-p *dsh-p-r2*) (vl-catch-all-error-message *dsh-p-r2*) "could not restore the leader vertices; the leader was removed")))
            (progn
              (vl-catch-all-apply 'entupd (list (handent *dsh-p-rh*)))
              (strcat "OK " *dsh-p-rh*))))))))
'@
    }
    $code = $code.Replace('__SPACE__', $SpaceExpr)
    $code = $code.Replace('__LASTX__', $lastX).Replace('__LASTY__', $lastY)
    $code = $code.Replace('__TEXT__', $textLiteral).Replace('__FLAT__', $flatList).Replace('__PLIST__', $pointList)
    $code = $code.Replace('__MAXINDEX__', [string]$maxIndex)
    return $code
}

function New-PrimitiveEntity {
    param($Document, [string]$LayoutName, [object]$Geometry)
    $spaceExpr = Get-SpaceLispExpression -LayoutName $LayoutName -DocSymbol '*dsh-p-doc*'
    $code = Get-NewPrimitiveLispCode -Geometry $Geometry -SpaceExpr $spaceExpr
    $invoke = Invoke-LispCode -Document $Document -Code $code -TimeoutMs 30000
    $resultText = ([string]$invoke.result).Trim()
    if ($resultText -like 'ERR*') {
        throw ('[' + [string]$Geometry.Type + '] ' + $resultText.Substring(3).Trim())
    }
    if (-not ($resultText -like 'OK *')) {
        throw ('[' + [string]$Geometry.Type + '] AutoCAD did not return the new entity handle: ' + $resultText)
    }
    $parts = @($resultText.Substring(3).Trim().Split('|'))
    $newHandle = ''
    if ($parts.Count -gt 0) { $newHandle = ([string]$parts[0]).Trim() }
    if (-not $newHandle) { throw ('[' + [string]$Geometry.Type + '] AutoCAD returned an empty new entity handle: ' + $resultText) }
    $entity = (Com { $Document.HandleToObject($newHandle) }).Value
    if ($null -eq $entity) { throw ('[' + [string]$Geometry.Type + '] the new entity handle was not found in the drawing') }
    $liveHandle = ''
    try { $liveHandle = ([string](Com -TimeoutMs 5000 -Block { $entity.Handle }).Value).Trim() } catch { $liveHandle = '' }
    if (-not $liveHandle) {
        # A cold AutoCAD start was observed to expose an empty COM Handle briefly
        # after LEADER entmod; reacquire the object by the creation handle before
        # reporting success. Never return an empty handle to cad_draw.
        Start-Sleep -Milliseconds 50
        $entity = (Com { $Document.HandleToObject($newHandle) }).Value
        if ($null -eq $entity) { throw ('[' + [string]$Geometry.Type + '] the new entity handle was not found after reacquire') }
        try { $liveHandle = ([string](Com -TimeoutMs 5000 -Block { $entity.Handle }).Value).Trim() } catch { $liveHandle = '' }
        if (-not $liveHandle) { throw ('[' + [string]$Geometry.Type + '] the new entity exists (handle ' + $newHandle + ') but AutoCAD did not expose its Handle') }
    }
    $annotation = $null
    if ($parts.Count -gt 1 -and $parts[1]) {
        $annotation = (Com { $Document.HandleToObject([string]$parts[1]) }).Value
    }
    return [pscustomobject]@{ Entity = $entity; Annotation = $annotation; Handle = $liveHandle }
}

function New-Entity {
    param($Document, $Space, [object]$Spec, [string]$LayoutName = '')
    $script:LastNewPrimitiveHandle = ''
    if ($null -eq $Spec) { throw 'each entity specification must be an object' }
    $type = [string]$Spec.type
    if (-not $type) { throw 'each entity needs a "type"' }
    $extraEntity = $null
    switch ($type.ToLowerInvariant()) {
        'line' {
            $p1 = [double[]](Pt $Spec.start 'line start'); $p2 = [double[]](Pt $Spec.end 'line end')
            $ent = (Com { $Space.AddLine($p1, $p2) }).Value
        }
        'circle' {
            $c = [double[]](Pt $Spec.center 'circle center')
            $radius = ConvertTo-NumberStrict $Spec.radius 'circle radius'
            $ent = (Com { $Space.AddCircle($c, $radius) }).Value
        }
        'arc' {
            $c = [double[]](Pt $Spec.center 'arc center')
            $radius = ConvertTo-NumberStrict $Spec.radius 'arc radius'
            $unitText = ''
            if ($null -ne $Spec.angleUnit) { $unitText = ([string]$Spec.angleUnit).Trim().ToLowerInvariant() }
            if ($unitText -and (@('rad', 'radian', 'deg', 'degree') -notcontains $unitText)) {
                throw ("arc angleUnit must be rad, radian, deg or degree (got '" + [string]$Spec.angleUnit + "')")
            }
            $a1 = ConvertTo-NumberStrict $Spec.startAngle 'arc startAngle'
            $a2 = ConvertTo-NumberStrict $Spec.endAngle 'arc endAngle'
            if ($unitText -eq 'deg' -or $unitText -eq 'degree') {
                $a1 = $a1 * [math]::PI / 180.0
                $a2 = $a2 * [math]::PI / 180.0
            } elseif (-not $unitText -and (([math]::Abs($a1) -gt (2.0 * [math]::PI)) -or ([math]::Abs($a2) -gt (2.0 * [math]::PI)))) {
                # Angles above 2*pi are almost certainly degrees; warn instead of
                # guessing so a wrong unit never silently changes the geometry.
                Warn ('arc startAngle/endAngle look like degrees (|angle| > 2*pi) but angleUnit was not given; they were used as radians. Pass angleUnit="deg" to convert them.')
            }
            $ent = (Com { $Space.AddArc($c, $radius, $a1, $a2) }).Value
        }
        'polyline' {
            if ($null -eq $Spec.points) { throw 'polyline needs points (an array of 2-3 number arrays)' }
            $points = @($Spec.points)
            if ($points.Count -lt 2) { throw ('polyline needs at least two points (got ' + $points.Count + ')') }
            # Every vertex must be an array of 2-3 finite numbers: a flat array such
            # as points:[0,0,100,50] used to index characters/components and built
            # a silently wrong polyline.
            $vertices = New-Object System.Collections.Generic.List[object]
            $use3d = $false
            for ($i = 0; $i -lt $points.Count; $i++) {
                $vertex = ConvertTo-PointStrict -Value $points[$i] -Label ('polyline points[' + $i + ']')
                $vertices.Add($vertex)
                if ([math]::Abs([double]$vertex[2]) -gt 0.0) { $use3d = $true }
            }
            if ($use3d) {
                $flat = New-Object 'double[]' ($vertices.Count * 3)
                for ($i = 0; $i -lt $vertices.Count; $i++) {
                    $p = $vertices[$i]
                    $flat[$i * 3] = $p[0]; $flat[$i * 3 + 1] = $p[1]; $flat[$i * 3 + 2] = $p[2]
                }
                $ent = (Com { $Space.AddPolyline($flat) }).Value
            } else {
                $flat = New-Object 'double[]' ($vertices.Count * 2)
                for ($i = 0; $i -lt $vertices.Count; $i++) {
                    $flat[$i * 2] = [double]$vertices[$i][0]
                    $flat[$i * 2 + 1] = [double]$vertices[$i][1]
                }
                $ent = (Com { $Space.AddLightWeightPolyline($flat) }).Value
            }
            if ($null -ne $Spec.closed) {
                if (ConvertTo-BoolStrict $Spec.closed 'polyline closed') { try { $ent.Closed = $true } catch { Warn ('closed: ' + $_.Exception.Message) } }
            }
            if ($null -ne $Spec.width) {
                $widthValue = ConvertTo-NumberStrict $Spec.width 'polyline width'
                try { $ent.ConstantWidth = $widthValue } catch { }
            }
        }
        'text' {
            if ($null -eq $Spec.text) { throw 'text needs text (a string)' }
            $pos = [double[]](Pt $Spec.position 'text position')
            $heightValue = ConvertTo-NumberStrict $Spec.height 'text height'
            if ($heightValue -le 0) { throw 'text height must be greater than 0' }
            $ent = (Com { $Space.AddText([string]$Spec.text, $pos, $heightValue) }).Value
            if ($null -ne $Spec.rotation) { Set-Num $ent 'Rotation' ((ConvertTo-NumberStrict $Spec.rotation 'text rotation') * [math]::PI / 180.0) }
            if ($null -ne $Spec.style -and ([string]$Spec.style).Trim()) { try { $ent.StyleName = [string]$Spec.style } catch { Warn ('style: ' + $_.Exception.Message) } }
            if ($null -ne $Spec.align -and ([string]$Spec.align).Trim()) {
                $map = @{ left = 0; center = 1; right = 2; middle = 4 }
                $code = $map[([string]$Spec.align).ToLowerInvariant()]
                if ($null -ne $code) {
                    try {
                        $ent.Alignment = $code
                        if ($code -ne 0) { $ent.TextAlignmentPoint = $pos }
                    } catch { Warn ('align: ' + $_.Exception.Message) }
                }
            }
        }
        'mtext' {
            if ($null -eq $Spec.text) { throw 'mtext needs text (a string)' }
            $pos = [double[]](Pt $Spec.position 'mtext position')
            $widthValue = ConvertTo-NumberStrict $Spec.width 'mtext width'
            $ent = (Com { $Space.AddMText($pos, $widthValue, [string]$Spec.text) }).Value
            if ($null -ne $Spec.height) { Set-Num $ent 'Height' (ConvertTo-NumberStrict $Spec.height 'mtext height') }
            if ($null -ne $Spec.rotation) { Set-Num $ent 'Rotation' ((ConvertTo-NumberStrict $Spec.rotation 'mtext rotation') * [math]::PI / 180.0) }
            if ($null -ne $Spec.style -and ([string]$Spec.style).Trim()) { try { $ent.StyleName = [string]$Spec.style } catch { Warn ('style: ' + $_.Exception.Message) } }
        }
        'point' {
            $pos = [double[]](Pt $Spec.position 'point position')
            $ent = (Com { $Space.AddPoint($pos) }).Value
        }
        'block' {
            $pos = [double[]](Pt $Spec.position 'block position')
            $blockName = [string]$Spec.name
            if (-not $blockName) { throw 'block needs name (the block definition name)' }
            $sx = 1.0; $sy = 1.0; $sz = 1.0; $rot = 0.0
            if ($null -ne $Spec.scale) {
                if (($Spec.scale -is [System.Collections.IList]) -or ($Spec.scale -is [System.Array])) {
                    $scaleValues = @($Spec.scale)
                    if ($scaleValues.Count -lt 2 -or $scaleValues.Count -gt 3) {
                        throw ('block scale must contain 2 or 3 numbers (got ' + $scaleValues.Count + ')')
                    }
                    $sx = ConvertTo-NumberStrict $scaleValues[0] 'block scale[0]'
                    $sy = ConvertTo-NumberStrict $scaleValues[1] 'block scale[1]'
                    if ($scaleValues.Count -ge 3) { $sz = ConvertTo-NumberStrict $scaleValues[2] 'block scale[2]' }
                    else { $sz = $sx }
                } else {
                    $sx = ConvertTo-NumberStrict $Spec.scale 'block scale'
                    $sy = $sx; $sz = $sx
                }
            }
            if ($null -ne $Spec.rotation) { $rot = (ConvertTo-NumberStrict $Spec.rotation 'block rotation') * [math]::PI / 180.0 }
            $ent = (Com { $Space.InsertBlock($pos, $blockName, $sx, $sy, $sz, $rot) }).Value
        }
        'dim' {
            $kind = ([string]$Spec.kind).ToLowerInvariant()
            switch ($kind) {
                'aligned' {
                    $e1 = [double[]](Pt $Spec.p1 'dim p1'); $e2 = [double[]](Pt $Spec.p2 'dim p2'); $tp = [double[]](Pt $Spec.textPosition 'dim textPosition')
                    $ent = (Com { $Space.AddDimAligned($e1, $e2, $tp) }).Value
                }
                'linear' {
                    $e1 = [double[]](Pt $Spec.p1 'dim p1'); $e2 = [double[]](Pt $Spec.p2 'dim p2'); $lp = [double[]](Pt $Spec.dimLinePoint 'dim dimLinePoint')
                    $rot = 0.0
                    if ($null -ne $Spec.rotation) { $rot = (ConvertTo-NumberStrict $Spec.rotation 'dim rotation') * [math]::PI / 180.0 }
                    $ent = (Com { $Space.AddDimRotated($e1, $e2, $lp, $rot) }).Value
                }
                'radial' {
                    $c = [double[]](Pt $Spec.center 'dim center'); $cp = [double[]](Pt $Spec.chordPoint 'dim chordPoint')
                    $lead = 0.0
                    if ($null -ne $Spec.leaderLength) { $lead = ConvertTo-NumberStrict $Spec.leaderLength 'dim leaderLength' }
                    $ent = (Com { $Space.AddDimRadial($c, $cp, $lead) }).Value
                }
                'diametric' {
                    $c1 = [double[]](Pt $Spec.chordPoint 'dim chordPoint'); $c2 = [double[]](Pt $Spec.farChordPoint 'dim farChordPoint')
                    $lead = 0.0
                    if ($null -ne $Spec.leaderLength) { $lead = ConvertTo-NumberStrict $Spec.leaderLength 'dim leaderLength' }
                    $ent = (Com { $Space.AddDimDiametric($c1, $c2, $lead) }).Value
                }
                'angular' {
                    $v = [double[]](Pt $Spec.vertex 'dim vertex'); $p1 = [double[]](Pt $Spec.p1 'dim p1'); $p2 = [double[]](Pt $Spec.p2 'dim p2')
                    $tp = [double[]](Pt $Spec.textPosition 'dim textPosition')
                    $ent = (Com { $Space.AddDimAngular($v, $p1, $p2, $tp) }).Value
                }
                'arc' {
                    $v = [double[]](Pt $Spec.center 'dim center'); $p1 = [double[]](Pt $Spec.p1 'dim p1'); $p2 = [double[]](Pt $Spec.p2 'dim p2')
                    $tp = [double[]](Pt $Spec.textPosition 'dim textPosition')
                    $ent = (Com { $Space.AddDimArc($v, $p1, $p2, $tp) }).Value
                }
                default { throw "unknown dimension kind: $kind (aligned|linear|radial|diametric|angular|arc)" }
            }
            if ($null -ne $Spec.dimStyle -and ([string]$Spec.dimStyle).Trim()) { try { $ent.StyleName = [string]$Spec.dimStyle } catch { Warn ('dimStyle: ' + $_.Exception.Message) } }
        }
        'solid' {
            $geometry = Get-NewPrimitiveGeometry -Spec $Spec
            $created = New-PrimitiveEntity -Document $Document -LayoutName $LayoutName -Geometry $geometry
            $ent = $created.Entity
            $script:LastNewPrimitiveHandle = [string]$created.Handle
        }
        'donut' {
            $geometry = Get-NewPrimitiveGeometry -Spec $Spec
            $created = New-PrimitiveEntity -Document $Document -LayoutName $LayoutName -Geometry $geometry
            $ent = $created.Entity
            $script:LastNewPrimitiveHandle = [string]$created.Handle
        }
        'leader' {
            $geometry = Get-NewPrimitiveGeometry -Spec $Spec
            $created = New-PrimitiveEntity -Document $Document -LayoutName $LayoutName -Geometry $geometry
            $ent = $created.Entity
            $script:LastNewPrimitiveHandle = [string]$created.Handle
            if ($null -ne $created.Annotation) { $extraEntity = $created.Annotation }
        }
        default { throw "unknown entity type: $type (line|circle|arc|polyline|text|mtext|point|block|dim|solid|donut|leader)" }
    }
    if ($null -eq $ent) { throw "AutoCAD returned no object for entity type $type" }
    Apply-Common -Entity $ent -Spec $Spec -Document $Document
    if ($null -ne $extraEntity) { Apply-Common -Entity $extraEntity -Spec $Spec -Document $Document }
    return $ent
}

# --------------------------------------------------------------- read helpers

function Read-Point($Value) {
    if ($null -eq $Value) { return $null }
    # Strict validation: this helper feeds extents, preview sizes and hatch
    # points, so a malformed value must fail loudly instead of becoming (0,0,0).
    Test-CoordinateArray -Value $Value -Label 'a coordinate'
    $items = @($Value)
    if ($items.Count -lt 2) {
        throw ('a coordinate needs at least two numbers (got ' + $items.Count + ')')
    }
    $out = New-Object System.Collections.Generic.List[double]
    for ($i = 0; $i -lt $items.Count; $i++) {
        $out.Add((Convert-CoordinateNumber -Value $items[$i] -Label ('coordinate[' + $i + ']')))
    }
    return $out.ToArray()
}

function Match-Type {
    param([string]$ObjectName, [string]$Wanted)
    if (-not $Wanted) { return $true }
    $w = $Wanted.ToLowerInvariant()
    $o = $ObjectName.ToLowerInvariant()
    switch ($w) {
        'line' { return $o -eq 'acdbline' }
        'circle' { return $o -eq 'acdbcircle' }
        'arc' { return $o -eq 'acdbarc' }
        # Exact set: a wildcard match also caught SPLINE/XLINE/MLINE, whose
        # object names all contain "line" (for example AcDbSpline).
        'polyline' { return $o -in @('acdbpolyline', 'acdb2dpolyline', 'acdb3dpolyline') }
        'text' { return $o -eq 'acdbtext' }
        'mtext' { return $o -eq 'acdbmtext' }
        'point' { return $o -eq 'acdbpoint' }
        'block' { return $o -eq 'acdbblockreference' }
        'dimension' { return $o -like '*dimension*' }
        default { return $o -like ('*' + $w + '*') }
    }
}

function Get-SpaceForQuery {
    param($Document, [string]$Layout)
    if (-not $Layout -or $Layout -eq 'Model') {
        # The unary comma stops the pipeline from enumerating a COM block object
        # into its entities; without it a one-entity model space turns into that
        # single entity (and any space turns into an array), which breaks Item().
        return ,$Document.ModelSpace
    }
    $layoutObject = $null
    try { $layoutObject = $Document.Layouts.Item($Layout) } catch { $layoutObject = $null }
    if ($null -eq $layoutObject) { throw ("layout not found: " + $Layout) }
    $block = $layoutObject.Block
    return ,$block
}

# ------------------------------------------------------- entity dump (LISP)
# Reading a drawing one entity at a time costs one COM round-trip per property
# (about 1-3 ms each on a typical machine). dump.lsp collects the whole space in
# a single LISP pass; the worker parses that TSV once and caches the rows per
# drawing state, so query entities/text/count, cad_edit filter, cad_layer move
# and cad_dim list all avoid the per-entity COM loop.
#
# Row layout (0-based; the parser appends objectName, index and an attribute
# marker): 0 type 1 handle 2 layer 3 color 4 linetype 5 lineweight 6 x1 7 y1
# 8 z1 9 x2 10 y2 11 z2 12 radius 13 startAngle 14 endAngle 15 text 16 height
# 17 rotation 18 closed 19 vertexCount 20 area 21 points 22 blockName/tag
# 23 dimKind 24 measurement 25 dimStyle 26 flags 27 objectName 28 index
# 29 attribute marker ('1' = ATTRIB row; such rows are collected after every
# primary entity row and are never enumerated as entities by the tools).

function Get-EntityDumpFingerprint {
    param($Document, [string]$Layout)
    # Every worker request pays one slow first COM call (AutoCAD wake-up), so the
    # fingerprint deliberately reads only what detects a new drawing or an edit:
    # name/path/DBMOD plus the file stamp. Entity counts are redundant (any
    # database change bumps DBMOD) and cost ~90 ms together.
    $parts = New-Object System.Collections.Generic.List[string]
    try { $parts.Add([string](Com -TimeoutMs 5000 -Block { $Document.Name }).Value) } catch { $parts.Add('') }
    $full = ''
    try { $full = [string](Com -TimeoutMs 5000 -Block { $Document.FullName }).Value } catch { }
    $parts.Add($full)
    try { $parts.Add([string](Com -TimeoutMs 5000 -Block { $Document.GetVariable('DBMOD') }).Value) } catch { $parts.Add('') }
    # DBMOD is only a modified flag, so entity counts catch external add/delete
    # operations that happen while the drawing is already marked dirty.
    try { $parts.Add([string][int](Com -TimeoutMs 5000 -Block { $Document.ModelSpace.Count }).Value) } catch { $parts.Add('') }
    try { $parts.Add([string][int](Com -TimeoutMs 5000 -Block { $Document.PaperSpace.Count }).Value) } catch { $parts.Add('') }
    # A saved drawing can sit at DBMOD=0 in two different revisions (e.g. reopened
    # after an external write); file size + mtime keep the key honest.
    if ($full) {
        try {
            $item = Get-Item -LiteralPath $full -ErrorAction Stop
            $parts.Add([string]$item.Length)
            $parts.Add([string]$item.LastWriteTimeUtc.ToFileTimeUtc())
        } catch { }
    }
    $parts.Add($Layout)
    return ($parts -join '|')
}

# AutoLISP source is written to a %TEMP% .lsp file in the system ANSI code page.
# A drawing path containing characters that code page cannot encode (emoji, Korean,
# ...) would reach dump.lsp/review.lsp as '?', the document lookup would fail, and
# every dump-based tool (query/edit filter/layer move/dim list/bench) would stop
# working on that drawing. Fall back to the active drawing in that case by passing
# an empty dsh-docname.
function Get-LispDocName([string]$FullName) {
    $docName = [string]$FullName
    if (-not $docName) { return '' }
    $stable = ''
    try { $stable = $script:AnsiEncoding.GetString($script:AnsiEncoding.GetBytes($docName)) } catch { return '' }
    if ($stable -ne $docName) {
        Warn ('the drawing path contains characters the AutoCAD ANSI code page (' + $script:AnsiEncoding.CodePage + ') cannot represent, so the entity dump uses the active drawing instead: ' + $docName)
        return ''
    }
    return $docName
}

function Invoke-EntityDump {
    param($Document, [string]$Layout)
    $scriptPath = Join-Path $PSScriptRoot 'dump.lsp'
    if (-not (Test-Path -LiteralPath $scriptPath)) {
        throw ('dump.lsp is missing next to cad-worker.ps1: ' + $scriptPath + ' (the plugin folder was moved or files were deleted; reinstall dsh-auto-cad)')
    }
    $dumpPath = Join-Path $env:TEMP ('dsh-cad-dump-' + [guid]::NewGuid().ToString('N').Substring(0, 8) + '.txt')
    $timing = [ordered]@{}
    $clock = [System.Diagnostics.Stopwatch]::StartNew()
    try {
        $body = [System.IO.File]::ReadAllText($scriptPath, [System.Text.Encoding]::ASCII)
        $safeLayout = ([string]$Layout).Replace('\', '\\').Replace('"', '\"')
        $safeOut = $dumpPath.Replace('\', '/').Replace('"', '\"')
        # dump.lsp resolves the drawing by FullName so the dump always describes
        # the document this request targeted (K3); an empty value (unsaved
        # drawing) falls back to ActiveDocument inside dump.lsp.
        $docName = ''
        try { $docName = [string](Com -TimeoutMs 5000 -Block { $Document.FullName }).Value } catch { $docName = '' }
        $docName = Get-LispDocName $docName
        $safeDocName = $docName.Replace('\', '/').Replace('"', '\"')
        $prelude = '(setq dsh-layout "' + $safeLayout + '" dsh-out "' + $safeOut + '" dsh-docname "' + $safeDocName + '")' + [string][char]10
        $invoke = Invoke-LispCode -Document $Document -Code ($prelude + $body) -TimeoutMs 60000
        $timing.lispMs = $invoke.elapsedMs
        if (-not (Test-Path -LiteralPath $dumpPath)) { throw 'the entity dump file was not written by dump.lsp' }
        $clock.Restart()
        $lines = [System.IO.File]::ReadAllLines($dumpPath, $script:AnsiEncoding)
        $rows = New-Object System.Collections.Generic.List[object]
        $count = 0
        $mainCount = 0
        $attributeCount = 0
        foreach ($line in $lines) {
            if (-not $line) { continue }
            if ($line.StartsWith('META')) {
                $meta = $line.Split([char]9)
                if ($meta.Count -ge 3) { $count = [int]$meta[2] }
                continue
            }
            $fields = $line.Split([char]9)
            if ($fields.Count -lt 27) { continue }
            # Precompute the COM ObjectName and the row index once per dump; every
            # query/edit path then reads them instead of calling a mapping helper
            # per entity (PowerShell function calls dominate large row loops).
            $typeName = [string]$fields[0]
            $flags = 0
            if ($fields[26]) { $flags = [int]$fields[26] }
            $dimKind = 0
            if ($typeName -eq 'DIMENSION' -and $fields[23]) { $dimKind = [int]$fields[23] }
            $objectName = $typeName
            switch ($typeName) {
                'LINE' { $objectName = 'AcDbLine' }
                'CIRCLE' { $objectName = 'AcDbCircle' }
                'ARC' { $objectName = 'AcDbArc' }
                'POINT' { $objectName = 'AcDbPoint' }
                'TEXT' { $objectName = 'AcDbText' }
                'MTEXT' { $objectName = 'AcDbMText' }
                'ATTDEF' { $objectName = 'AcDbAttributeDefinition' }
                'ATTRIB' { $objectName = 'AcDbAttribute' }
                'INSERT' { $objectName = 'AcDbBlockReference' }
                'LWPOLYLINE' { $objectName = 'AcDbPolyline' }
                'POLYLINE' {
                    if (($flags -band 8) -ne 0) { $objectName = 'AcDb3dPolyline' }
                    elseif (($flags -band 16) -ne 0) { $objectName = 'AcDbPolygonMesh' }
                    elseif (($flags -band 64) -ne 0) { $objectName = 'AcDbPolyFaceMesh' }
                    else { $objectName = 'AcDb2dPolyline' }
                }
                'DIMENSION' {
                    switch ($dimKind) {
                        0 { $objectName = 'AcDbRotatedDimension' }
                        1 { $objectName = 'AcDbAlignedDimension' }
                        2 { $objectName = 'AcDb2LineAngularDimension' }
                        3 { $objectName = 'AcDbDiametricDimension' }
                        4 { $objectName = 'AcDbRadialDimension' }
                        5 { $objectName = 'AcDb3PointAngularDimension' }
                        6 { $objectName = 'AcDbOrdinateDimension' }
                        default { $objectName = 'AcDbDimension' }
                    }
                }
                'HATCH' { $objectName = 'AcDbHatch' }
                'SOLID' { $objectName = 'AcDbSolid' }
                'TRACE' { $objectName = 'AcDbTrace' }
                'SPLINE' { $objectName = 'AcDbSpline' }
                'ELLIPSE' { $objectName = 'AcDbEllipse' }
                'REGION' { $objectName = 'AcDbRegion' }
                '3DFACE' { $objectName = 'AcDbFace' }
                'RAY' { $objectName = 'AcDbRay' }
                'XLINE' { $objectName = 'AcDbXline' }
                'MLINE' { $objectName = 'AcDbMline' }
                'LEADER' { $objectName = 'AcDbLeader' }
                'MLEADER' { $objectName = 'AcDbMLeader' }
                'TOLERANCE' { $objectName = 'AcDbFcf' }
                'WIPEOUT' { $objectName = 'AcDbWipeout' }
                'IMAGE' { $objectName = 'AcDbRasterImage' }
                'VIEWPORT' { $objectName = 'AcDbViewport' }
                'OLE2FRAME' { $objectName = 'AcDbOle2Frame' }
            }
            # Row[29] marks attribute rows. dump.lsp appends them after every
            # primary row, so the row index of a real entity is unchanged.
            $attributeMarker = '0'
            if ($typeName -eq 'ATTRIB') { $attributeMarker = '1'; $attributeCount += 1 }
            else { $mainCount += 1 }
            $rows.Add(($fields + $objectName + [string]$rows.Count + $attributeMarker))
        }
        $timing.parseMs = [int]$clock.ElapsedMilliseconds
        $timing.rows = $rows.Count
        return [pscustomobject]@{
            Rows           = $rows
            Count          = $count
            MainCount      = $mainCount
            AttributeCount = $attributeCount
            Layout         = $Layout
            LispMs         = $timing.lispMs
            ParseMs        = $timing.parseMs
        }
    } finally {
        Remove-Item -LiteralPath $dumpPath -Force -ErrorAction SilentlyContinue
    }
}

function Get-EntityDump {
    param($Document, [string]$Layout, [switch]$Refresh)
    if (-not $Layout) { $Layout = 'Model' }
    $fingerprintClock = [System.Diagnostics.Stopwatch]::StartNew()
    $key = Get-EntityDumpFingerprint -Document $Document -Layout $Layout
    $fingerprintMs = [int]$fingerprintClock.ElapsedMilliseconds
    $now = [DateTime]::UtcNow
    if (-not $Refresh) {
        $cached = $null
        try { $cached = $script:EntityDumpCache[$key] } catch { $cached = $null }
        if ($null -ne $cached) {
            $age = ($now - $cached.At).TotalMilliseconds
            if ($age -le $script:EntityDumpCacheTtlMs) {
                # Refresh recency so the LRU eviction keeps the active drawing.
                $script:EntityDumpCache.Remove($key)
                $script:EntityDumpCache.Add($key, $cached)
                return [pscustomobject]@{
                    Rows           = $cached.Rows
                    Count          = $cached.Count
                    MainCount      = $cached.MainCount
                    AttributeCount = $cached.AttributeCount
                    Layout         = $Layout
                    CacheHit       = $true
                    AgeMs          = [int]$age
                    LispMs         = $cached.LispMs
                    ParseMs        = $cached.ParseMs
                    FingerprintMs  = $fingerprintMs
                    Fingerprint    = $key
                }
            }
            $script:EntityDumpCache.Remove($key)
        }
    }
    $fresh = Invoke-EntityDump -Document $Document -Layout $Layout
    $entry = [pscustomobject]@{
        At             = $now
        Rows           = $fresh.Rows
        Count          = $fresh.Count
        MainCount      = $fresh.MainCount
        AttributeCount = $fresh.AttributeCount
        LispMs         = $fresh.LispMs
        ParseMs        = $fresh.ParseMs
    }
    try { $script:EntityDumpCache.Remove($key) } catch { }
    while ($script:EntityDumpCache.Count -ge $script:EntityDumpCacheLimit) {
        $oldKey = @($script:EntityDumpCache.Keys)[0]
        $script:EntityDumpCache.Remove($oldKey)
    }
    $script:EntityDumpCache.Add($key, $entry)
    return [pscustomobject]@{
        Rows           = $fresh.Rows
        Count          = $fresh.Count
        MainCount      = $fresh.MainCount
        AttributeCount = $fresh.AttributeCount
        Layout         = $Layout
        CacheHit       = $false
        AgeMs          = 0
        LispMs         = $fresh.LispMs
        ParseMs        = $fresh.ParseMs
        FingerprintMs  = $fingerprintMs
        Fingerprint    = $key
    }
}

# Drops every cached dump; called before a write op runs so the next read for
# that drawing rebuilds from the modified database (DBMOD cannot do this alone).
function Clear-EntityDumpCache {
    if ($script:EntityDumpCache.Count -gt 0) { $script:EntityDumpCache.Clear() }
}

function Convert-DumpDouble {
    param([string]$Value)
    if (-not $Value) { return $null }
    $parsed = 0.0
    if ([double]::TryParse($Value, [System.Globalization.NumberStyles]::Float, [System.Globalization.CultureInfo]::InvariantCulture, [ref]$parsed)) {
        return $parsed
    }
    return $null
}

# Normalizes the layout argument for dump.lsp ("model" -> "Model") and validates
# a paper layout with one COM lookup so an unknown name keeps the old
# "layout not found: X" error instead of a raw LISP error.
function Resolve-EntityDumpLayout {
    param($Document, $Layout)
    $name = ''
    if ($null -ne $Layout) { $name = ([string]$Layout).Trim() }
    if (-not $name -or $name -ieq 'Model') { return 'Model' }
    $null = Get-SpaceForQuery -Document $Document -Layout $name
    return $name
}

function Convert-DumpPoints {
    param([string]$Text)
    $points = New-Object System.Collections.Generic.List[object]
    if (-not $Text) { return $points.ToArray() }
    $values = $Text.Split(',')
    $i = 0
    while ($i + 1 -lt $values.Count) {
        $x = Convert-DumpDouble $values[$i]
        $y = Convert-DumpDouble $values[$i + 1]
        if ($null -ne $x -and $null -ne $y) {
            $points.Add(@([math]::Round($x, 4), [math]::Round($y, 4)))
        }
        $i += 2
    }
    return $points.ToArray()
}

function Convert-DumpPoints3D {
    param([string]$Text)
    $points = New-Object System.Collections.Generic.List[object]
    if (-not $Text) { return $points.ToArray() }
    $values = $Text.Split(',')
    $i = 0
    while ($i + 2 -lt $values.Count) {
        $x = Convert-DumpDouble $values[$i]
        $y = Convert-DumpDouble $values[$i + 1]
        $z = Convert-DumpDouble $values[$i + 2]
        if ($null -ne $x -and $null -ne $y -and $null -ne $z) {
            $points.Add(@([math]::Round($x, 4), [math]::Round($y, 4), [math]::Round($z, 4)))
        }
        $i += 3
    }
    return $points.ToArray()
}

# Builds the same record Describe-Entity returns for query entities, from one
# cached dump row. Field names and rounding match the COM path exactly.
# Builds the same record Describe-Entity returned for query entities, from one
# cached dump row. row[27] carries the precomputed ObjectName, row[28] the index.
function Convert-DumpRowToEntity {
    param($Row, [int]$Index, [object]$Bbox, [bool]$WantBbox)
    $type = [string]$Row[0]
    $objectName = [string]$Row[27]
    $color = 256
    if ([string]$Row[3]) { $color = [int]$Row[3] }
    $linetype = [string]$Row[4]
    if (-not $linetype) { $linetype = 'ByLayer' }
    $record = [ordered]@{
        type     = $objectName
        handle   = [string]$Row[1]
        layer    = [string]$Row[2]
        color    = $color
        linetype = $linetype
    }
    # Numeric cells come from rtos as plain decimals; cast directly instead of one
    # PowerShell function call per field (this loop handles up to 1000 entities).
    $x1 = $null; if ([string]$Row[6]) { $x1 = [double]$Row[6] }
    $y1 = $null; if ([string]$Row[7]) { $y1 = [double]$Row[7] }
    $z1 = $null; if ([string]$Row[8]) { $z1 = [double]$Row[8] }
    $x2 = $null; if ([string]$Row[9]) { $x2 = [double]$Row[9] }
    $y2 = $null; if ([string]$Row[10]) { $y2 = [double]$Row[10] }
    $z2 = $null; if ([string]$Row[11]) { $z2 = [double]$Row[11] }
    switch ($type) {
        'LINE' {
            if ($null -ne $x1 -and $null -ne $y1 -and $null -ne $x2 -and $null -ne $y2) {
                $record.start = @($x1, $y1, $z1)
                $record.end = @($x2, $y2, $z2)
                $dz = 0.0
                if ($null -ne $z1 -and $null -ne $z2) { $dz = $z2 - $z1 }
                $dx = $x2 - $x1
                $dy = $y2 - $y1
                $record.length = [math]::Round([math]::Sqrt($dx * $dx + $dy * $dy + $dz * $dz), 4)
            }
        }
        'CIRCLE' {
            if ($null -ne $x1 -and $null -ne $y1) { $record.center = @($x1, $y1, $z1) }
            if ([string]$Row[12]) { $record.radius = [math]::Round([double]$Row[12], 4) }
        }
        'ARC' {
            if ($null -ne $x1 -and $null -ne $y1) { $record.center = @($x1, $y1, $z1) }
            if ([string]$Row[12]) { $record.radius = [math]::Round([double]$Row[12], 4) }
            if ([string]$Row[13]) { $record.startAngle = [math]::Round([double]$Row[13], 2) }
            if ([string]$Row[14]) { $record.endAngle = [math]::Round([double]$Row[14], 2) }
        }
        'LWPOLYLINE' {
            $record.closed = ([string]$Row[18] -eq '1')
            $record.vertexCount = 0
            if ([string]$Row[19]) { $record.vertexCount = [int]$Row[19] }
            if ([string]$Row[20]) { $record.area = [math]::Round([double]$Row[20], 4) }
            $record.points = Convert-DumpPoints ([string]$Row[21])
        }
        'POLYLINE' {
            # Old-style polyline: DXF type "POLYLINE" covers 2D, 3D and mesh
            # variants; the DXF 70 flags decide how many numbers describe a
            # vertex (dump.lsp writes x,y pairs for 2D and x,y,z triples for
            # 3D/mesh, so this branch must pick the matching parser).
            $flags = 0
            if ([string]$Row[26]) { $flags = [int]$Row[26] }
            $record.closed = ([string]$Row[18] -eq '1')
            $record.vertexCount = 0
            if ([string]$Row[19]) { $record.vertexCount = [int]$Row[19] }
            if ([string]$Row[20]) { $record.area = [math]::Round([double]$Row[20], 4) }
            if ((($flags -band 8) -ne 0) -or (($flags -band 16) -ne 0) -or (($flags -band 64) -ne 0)) {
                $record.points = Convert-DumpPoints3D ([string]$Row[21])
            } else {
                $record.points = Convert-DumpPoints ([string]$Row[21])
            }
        }
        'ATTRIB' {
            $record.text = [string]$Row[15]
            if ($null -ne $x1 -and $null -ne $y1) { $record.position = @($x1, $y1, $z1) }
            if ([string]$Row[16]) { $record.height = [math]::Round([double]$Row[16], 4) }
            if ([string]$Row[17]) { $record.rotation = [math]::Round([double]$Row[17], 2) }
            $record.tag = [string]$Row[22]
        }
        'TEXT' {
            $record.text = [string]$Row[15]
            if ($null -ne $x1 -and $null -ne $y1) { $record.position = @($x1, $y1, $z1) }
            if ([string]$Row[16]) { $record.height = [math]::Round([double]$Row[16], 4) }
            if ([string]$Row[17]) { $record.rotation = [math]::Round([double]$Row[17], 2) }
        }
        'MTEXT' {
            $record.text = [string]$Row[15]
            if ($null -ne $x1 -and $null -ne $y1) { $record.position = @($x1, $y1, $z1) }
        }
        'POINT' {
            if ($null -ne $x1 -and $null -ne $y1) { $record.position = @($x1, $y1, $z1) }
        }
        'INSERT' {
            $record.name = [string]$Row[22]
            if ($null -ne $x1 -and $null -ne $y1) { $record.position = @($x1, $y1, $z1) }
        }
        'DIMENSION' {
            $record.kind = $objectName
            if ([string]$Row[24]) { $record.measurement = [math]::Round([double]$Row[24], 4) }
            $record.text = [string]$Row[15]
        }
    }
    $record.index = $Index
    if ($WantBbox) { $record.bbox = $Bbox }
    return $record
}

# Bulk bounding boxes for a list of handles through one LISP pass per 400
# handles. Used by query entities bbox/window so the window check does not fall
# back to per-entity COM calls.
function Get-HandlesBoundingBoxes {
    param($Document, [string[]]$Handles)
    $map = @{}
    if ($null -eq $Handles -or $Handles.Count -eq 0) { return $map }
    $chunkSize = 400
    $start = 0
    while ($start -lt $Handles.Count) {
        $last = [Math]::Min($start + $chunkSize, $Handles.Count)
        $literals = New-Object System.Collections.Generic.List[string]
        for ($i = $start; $i -lt $last; $i++) {
            $literals.Add((Format-LispString ([string]$Handles[$i])))
        }
        $start = $last
        $code = @'
(progn
  (defun dsh-bb-one (h / e o mn mx r)
    (setq e (handent h))
    (if (null e)
      (strcat "MISSING" "\t" h)
      (progn
        (setq o (vlax-ename->vla-object e))
        (setq mn nil mx nil)
        (setq r (vl-catch-all-apply (quote vla-getboundingbox) (list o (quote mn) (quote mx))))
        (if (vl-catch-all-error-p r)
          (strcat "FAIL" "\t" h)
          (progn
            (if (= (type mn) (quote variant)) (setq mn (vlax-variant-value mn)))
            (if (= (type mx) (quote variant)) (setq mx (vlax-variant-value mx)))
            (if (= (type mn) (quote safearray)) (setq mn (vlax-safearray->list mn)))
            (if (= (type mx) (quote safearray)) (setq mx (vlax-safearray->list mx)))
            (if (or (null mn) (null mx) (/= (type mn) (quote LIST)) (/= (type mx) (quote LIST)))
              (strcat "FAIL" "\t" h)
              (strcat "OK"
                      "\t" h
                      "\t" (rtos (car mn) 2 6)
                      "\t" (rtos (cadr mn) 2 6)
                      "\t" (rtos (car mx) 2 6)
                      "\t" (rtos (cadr mx) 2 6))))))))
  (setq *dsh-bb-out* "")
  (foreach *dsh-bb-h* (list __HANDLES__)
    (setq *dsh-bb-out* (strcat *dsh-bb-out* (dsh-bb-one *dsh-bb-h*) "\n")))
  *dsh-bb-out*)
'@
        $code = $code.Replace('__HANDLES__', ($literals -join ' '))
        $invoke = Invoke-LispCode -Document $Document -Code $code -TimeoutMs 60000
        foreach ($line in ([string]$invoke.result -split "`n")) {
            $entry = $line.TrimEnd("`r")
            if (-not $entry) { continue }
            $parts = $entry.Split("`t")
            if ($parts.Count -lt 6) { continue }
            if ($parts[0] -ne 'OK') { continue }
            $box = @(
                [math]::Round([double]$parts[2], 4),
                [math]::Round([double]$parts[3], 4),
                [math]::Round([double]$parts[4], 4),
                [math]::Round([double]$parts[5], 4)
            )
            $map[[string]$parts[1]] = $box
        }
    }
    return $map
}

# ----------------------------------------------------------------- operations

function Op-Ping($app) {
    $data = [ordered]@{
        connected  = $true
        appVersion = [string](Com { $app.Version }).Value
        document   = $null
    }
    # AutoCAD can be running with no drawing open; the old direct probe threw
    # from this line and made a healthy instance look unreachable. Reading
    # ActiveDocument can also yield an empty name instead of throwing, so the
    # document count decides whether a drawing is really open (the integration
    # test asserts document === null in that case).
    $documentName = ''
    try { $documentName = [string](Com { $app.ActiveDocument.Name }).Value } catch { $documentName = '' }
    $documentCount = 0
    try { $documentCount = [int](Com { $app.Documents.Count }).Value } catch { $documentCount = 0 }
    if ($documentName -and $documentCount -gt 0) { $data.document = $documentName }
    $data.documentCount = $documentCount
    return $data
}

function Op-Environment {
    $report = [ordered]@{}
    $issues = New-Object System.Collections.Generic.List[object]
    $timing = [ordered]@{}
    $clock = [System.Diagnostics.Stopwatch]::StartNew()

    $os = [ordered]@{
        caption   = ''
        version   = [string][System.Environment]::OSVersion.Version
        psVersion = $PSVersionTable.PSVersion.ToString()
        psEdition = [string]$PSVersionTable.PSEdition
        is64Bit   = [System.Environment]::Is64BitProcess
    }
    # Win32_OperatingSystem through CIM costs well over a second; the registry
    # carries the same caption and is instantaneous.
    try {
        $cv = Get-ItemProperty -LiteralPath 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion' -ErrorAction Stop
        $os.caption = [string]$cv.ProductName
        if ($cv.DisplayVersion) { $os.displayVersion = [string]$cv.DisplayVersion }
        if ($cv.CurrentBuild) { $os.build = ([string]$cv.CurrentBuild) + '.' + ([string]$cv.UBR) }
    } catch { }
    $report.os = $os
    if (-not $os.is64Bit) {
        $issues.Add([ordered]@{ level = 'warning'; code = 'powershell-bitness'; message = 'This PowerShell is 32-bit while AutoCAD is 64-bit; if COM calls fail, run the 64-bit PowerShell instead.' })
    }

    # Installed releases, from the per-user and machine registry roots.
    $installs = @()
    $seen = @{}
    foreach ($root in @('HKLM:\SOFTWARE\Autodesk\AutoCAD', 'HKCU:\SOFTWARE\Autodesk\AutoCAD')) {
        if (-not (Test-Path -LiteralPath $root)) { continue }
        foreach ($release in @(Get-ChildItem -LiteralPath $root -ErrorAction SilentlyContinue)) {
            foreach ($product in @(Get-ChildItem -LiteralPath $release.PSPath -ErrorAction SilentlyContinue)) {
                $props = $null
                try { $props = Get-ItemProperty -LiteralPath $product.PSPath -ErrorAction Stop } catch { }
                if ($null -eq $props) { continue }
                $location = ''
                try { $location = [string]$props.AcadLocation } catch { }
                $name = ''
                try { $name = [string]$props.ProductName } catch { }
                # Product subkeys without a location or name are bookkeeping noise.
                if (-not $location -and -not $name) { continue }
                $key = ([string]$release.PSChildName) + '|' + ([string]$product.PSChildName) + '|' + $location
                if ($seen.ContainsKey($key)) { continue }
                $seen[$key] = $true
                $exe = ''
                if ($location) { $exe = Join-Path $location 'acad.exe' }
                $installs += [ordered]@{
                    release   = [string]$release.PSChildName
                    product   = [string]$product.PSChildName
                    name      = $name
                    location  = $location
                    exe       = $exe
                    exeExists = [bool]($exe -and (Test-Path -LiteralPath $exe))
                }
            }
        }
    }

    $progIds = @()
    $timing.registry = $clock.ElapsedMilliseconds
    $clock.Restart()
    # Derive the ProgIDs from the releases we just found instead of probing every
    # known version: each Test-Path on HKCR costs tens of milliseconds.
    $progIdCandidates = New-Object System.Collections.Generic.List[string]
    foreach ($item in $installs) {
        if ($item.release -match '^R(\d+)\.(\d+)$') {
            $progIdCandidates.Add(('AutoCAD.Application.{0}.{1}' -f $matches[1], $matches[2]))
        }
    }
    $progIdCandidates.Add('AutoCAD.Application')
    foreach ($progId in @($progIdCandidates | Select-Object -Unique)) {
        try { if (Test-Path -LiteralPath ("Registry::HKEY_CLASSES_ROOT\$progId")) { $progIds += $progId } } catch { }
    }
    $timing.progIds = $clock.ElapsedMilliseconds
    $clock.Restart()

    $proc = $null
    try { $proc = Get-Process -Name acad -ErrorAction SilentlyContinue | Select-Object -First 1 } catch { }

    $acad = [ordered]@{
        installed = [bool]($installs.Count -gt 0 -or $progIds.Count -gt 0)
        installs  = $installs
        progIds   = $progIds
        running   = [bool]($null -ne $proc)
    }
    if ($null -ne $proc) {
        $acad.processId = $proc.Id
        try { $acad.mainWindowTitle = [string]$proc.MainWindowTitle } catch { }
        try { $acad.version = [string]$proc.MainModule.FileVersionInfo.ProductVersion } catch { }
    }
    $report.autocad = $acad
    $timing.process = $clock.ElapsedMilliseconds
    $report.timings = $timing

    if (-not $acad.installed) {
        $issues.Add([ordered]@{
                level   = 'error'
                code    = 'autocad-missing'
                message = 'No AutoCAD installation found: the registry has neither an AutoCAD install record nor an AutoCAD.Application ProgID. Install AutoCAD 2026 or 2027, or pass acadPath to cad_connect.'
            })
    } elseif ($progIds.Count -eq 0) {
        $issues.Add([ordered]@{
                level   = 'error'
                code    = 'autocad-not-registered'
                message = 'An AutoCAD installation directory exists but its automation interface is not registered (no AutoCAD.Application ProgID). Start AutoCAD once so it registers, or repair the installation.'
            })
    } else {
        $releases = @($installs | ForEach-Object { $_.release } | Sort-Object -Unique)
        $hasSupportedRelease = @($releases | Where-Object { $script:SupportedAcadReleases -contains $_ }).Count -gt 0
        if ($releases.Count -gt 0 -and -not $hasSupportedRelease) {
            $issues.Add([ordered]@{
                    level   = 'warning'
                    code    = 'autocad-version'
                    message = ("AutoCAD release {0} was found; this plugin supports AutoCAD 2026 (R25.1) and AutoCAD 2027 (R26.0). Other releases may miss some properties." -f ($releases -join ','))
                })
        }
    }
    if (-not $acad.running) {
        $issues.Add([ordered]@{ level = 'info'; code = 'autocad-not-running'; message = 'AutoCAD is not running; call cad_connect with start=true to launch it, or open it manually and retry.' })
    }
    $report.issues = $issues.ToArray()
    return $report
}

function Op-Status($app) {
    $data = [ordered]@{}
    $data.connected = $true
    $data.appVersion = [string](Com { $app.Version }).Value
    $data.appName = [string](Com { $app.Name }).Value
    try { $data.visible = [bool](Com { $app.Visible }).Value } catch { }
    $data.processes = @(Get-Process -Name acad -ErrorAction SilentlyContinue | ForEach-Object {
            [ordered]@{ id = $_.Id; title = $_.MainWindowTitle }
        })
    # A running AutoCAD with no drawing open is connected, not offline: the old
    # code waited 15 s inside Get-AcadDocument and then failed the whole call.
    # Only a confirmed zero takes the early path; an unreadable count falls back
    # to the old Get-AcadDocument behaviour (which retries COM errors).
    $documentCount = -1
    try { $documentCount = [int](Com { $app.Documents.Count }).Value } catch { $documentCount = -1 }
    if ($documentCount -eq 0) {
        $data.document = $null
        $data.documents = @()
        $data.variables = [ordered]@{}
        $data.plot = [ordered]@{ config = ''; media = @() }
        $data.note = 'AutoCAD is connected but no drawing is open'
        Warn 'AutoCAD is running but has no drawing open: status reports connected=true with document=null. Run cad_file action=new (or open a drawing) before using the drawing tools.'
        # v0.45.1 B2: a command parked at a prompt hides the document from COM, so
        # "no drawing open" can also be the stuck state. A pending recover marker
        # proves an earlier call was killed, so say that instead of letting the
        # caller believe AutoCAD is simply empty. A stale marker (older than ten
        # minutes, or written before an AutoCAD restart) proves nothing and is
        # ignored here - the next drawing op clears it.
        if (Test-RecoverMarker) {
            $staleReason = Get-StaleRecoverMarkerReason -App $app
            if (-not $staleReason) {
                $data.stuckSuspected = $true
                Warn ('a recover marker is pending, so AutoCAD may be parked at a command prompt (a stuck prompt hides the document from automation, which is why no drawing is listed). Call cad_connect with recover=true to press Esc and compare the counters.')
            }
        }
        return $data
    }
    $doc = Get-AcadDocument -App $app
    $document = [ordered]@{}
    $document.name = [string](Com { $doc.Name }).Value
    $document.path = [string](Com { $doc.FullName }).Value
    $document.saved = [bool](Com { $doc.Saved }).Value
    $document.readOnly = [bool](Com { $doc.ReadOnly }).Value
    $document.activeLayout = [string](Com { $doc.ActiveLayout.Name }).Value
    $document.modelSpaceCount = [int](Com { $doc.ModelSpace.Count }).Value
    $document.paperSpaceCount = [int](Com { $doc.PaperSpace.Count }).Value
    $document.layers = [int](Com { $doc.Layers.Count }).Value
    $document.blocks = [int](Com { $doc.Blocks.Count }).Value
    $document.textStyles = [int](Com { $doc.TextStyles.Count }).Value
    $document.dimStyles = [int](Com { $doc.DimStyles.Count }).Value
    $layouts = @()
    $lc = [int](Com { $doc.Layouts.Count }).Value
    for ($i = 0; $i -lt $lc; $i++) { $layouts += [string](Com { $doc.Layouts.Item($i).Name }).Value }
    $document.layouts = $layouts
    $data.document = $document
    $docs = @()
    $dc = 0
    try { $dc = [int](Com { $app.Documents.Count }).Value } catch { $dc = 0 }
    for ($i = 0; $i -lt $dc; $i++) {
        # Right after a document is closed/opened the Documents collection can be
        # briefly inconsistent: Count still reports the old size while Item(i)
        # throws (or the object is momentarily null). Status is a diagnostic op,
        # so retry briefly and skip an entry instead of failing the whole call
        # with "cannot call a method on a null-valued expression".
        $d = $null
        for ($attempt = 0; $attempt -lt 4 -and $null -eq $d; $attempt++) {
            try { $d = (Com { $app.Documents.Item($i) }).Value } catch { $d = $null }
            if ($null -eq $d) { Start-Sleep -Milliseconds 120 }
        }
        if ($null -eq $d) { continue }
        $entry = [ordered]@{ name = ''; path = ''; saved = $true }
        try { $entry.name = [string](Com { $d.Name }).Value } catch { }
        try { $entry.path = [string](Com { $d.FullName }).Value } catch { }
        try { $entry.saved = [bool](Com { $d.Saved }).Value } catch { }
        $docs += $entry
    }
    $data.documents = $docs
    $vars = [ordered]@{}
    foreach ($name in @('ACADVER', 'DWGCODEPAGE', 'INSUNITS', 'MEASUREMENT', 'CLAYER', 'LTSCALE', 'DIMSCALE', 'LUNITS', 'LUPREC', 'AUNITS', 'AUPREC', 'OSMODE', 'GRIDMODE', 'FILEDIA')) {
        try { $vars[$name] = (Com { $doc.GetVariable($name) }).Value } catch { }
    }
    $data.variables = $vars
    try {
        $min = (Com { $doc.GetVariable('EXTMIN') }).Value
        $max = (Com { $doc.GetVariable('EXTMAX') }).Value
        $data.extents = [ordered]@{ min = (Read-Point $min); max = (Read-Point $max) }
    } catch { }
    # Plot device of the active layout plus the canonical media names it supports;
    # the host uses these to validate paper/media names before exporting.
    $plot = [ordered]@{ config = ''; media = @() }
    try {
        $activeLayout = $doc.ActiveLayout
        try { $plot.config = [string](Com -TimeoutMs 5000 -Block { $activeLayout.ConfigName }).Value } catch { }
        $mediaNames = $null
        try { $mediaNames = (Com -TimeoutMs 10000 -Block { $activeLayout.GetCanonicalMediaNames() }).Value } catch { $mediaNames = $null }
        if ($null -eq $mediaNames) {
            Warn 'the active layout did not expose its canonical media names on this build; plot.media is empty'
        } else {
            $unique = New-Object 'System.Collections.Generic.SortedSet[string]' ([System.StringComparer]::OrdinalIgnoreCase)
            foreach ($value in @($mediaNames)) {
                $text = ([string]$value).Trim()
                if ($text) { $null = $unique.Add($text) }
            }
            $mediaList = New-Object System.Collections.Generic.List[string]
            foreach ($name in $unique) { $mediaList.Add([string]$name) }
            if ($mediaList.Count -gt 200) { $mediaList = $mediaList.GetRange(0, 200) }
            $plot.media = $mediaList.ToArray()
        }
    } catch { Warn ('plot media: ' + $_.Exception.Message) }
    $data.plot = $plot
    return $data
}

function Op-Fingerprint($app, $a) {
    # Cheap identity for host-side caching: a drawing whose DB is unchanged has
    # the same fingerprint, so review/query/preview results can be reused.
    $doc = Get-AcadDocument -App $app
    $data = [ordered]@{}
    $data.name = [string](Com { $doc.Name }).Value
    $path = ''
    try { $path = [string](Com { $doc.FullName }).Value } catch { }
    $data.path = $path
    $data.saved = [bool](Com { $doc.Saved }).Value
    $data.readOnly = [bool](Com { $doc.ReadOnly }).Value
    $data.activeLayout = [string](Com { $doc.ActiveLayout.Name }).Value
    $data.modelSpaceCount = [int](Com { $doc.ModelSpace.Count }).Value
    $data.paperSpaceCount = [int](Com { $doc.PaperSpace.Count }).Value
    $data.dbmod = $null
    try { $data.dbmod = [int](Com { $doc.GetVariable('DBMOD') }).Value } catch { }
    $data.fileSize = $null
    $data.fileMtime = $null
    if ($path) {
        try {
            $item = Get-Item -LiteralPath $path -ErrorAction Stop
            $data.fileSize = [long]$item.Length
            $data.fileMtime = [long]($item.LastWriteTimeUtc - [datetime]'1970-01-01T00:00:00Z').TotalMilliseconds
        } catch { }
    }
    try { $data.extmin = (Read-Point (Com { $doc.GetVariable('EXTMIN') }).Value) } catch { }
    try { $data.extmax = (Read-Point (Com { $doc.GetVariable('EXTMAX') }).Value) } catch { }
    # A2: the panel's change summary needs drawing-wide counts before and after a
    # write call. They ride on this read-only op (the host already asks for a
    # fingerprint around writes) instead of a new op: one LISP pass with native
    # selection-set filters costs about 60 ms on a 50k-entity drawing, while the
    # dump.lsp path behind count/entities took 60 s on the same drawing.
    if ($null -ne $a -and $a.counts -eq $true) {
        $countsCode = @'
(progn
  (defun dsh-sum-count (flt / ss) (if (setq ss (ssget "_X" flt)) (sslength ss) 0))
  (defun dsh-sum-table (tbl / e n) (setq n 0 e (tblnext tbl T)) (while e (setq n (1+ n)) (setq e (tblnext tbl))) n)
  (strcat
    (itoa (dsh-sum-count nil))
    "|" (itoa (dsh-sum-count (quote ((0 . "TEXT,MTEXT,ATTDEF")))))
    "|" (itoa (dsh-sum-table "LAYER"))
    "|" (itoa (dsh-sum-count (quote ((0 . "INSERT")))))))
'@
        # 4 s: shorter than the host's probe timeout (5 s) so a huge drawing is
        # reported by the worker as a clean error instead of leaving a LISP
        # running after the host gave up on the request.
        $invoke = Invoke-LispCode -Document $doc -Code $countsCode -TimeoutMs 4000
        $raw = ([string]$invoke.result).Trim()
        $parts = $raw.Split('|')
        if ($parts.Count -ne 4) { throw ('fingerprint counts: unexpected LISP result: ' + $raw) }
        $countNames = @('entities', 'text', 'layers', 'blocks')
        $counts = [ordered]@{}
        for ($index = 0; $index -lt $countNames.Count; $index++) {
            $parsed = 0
            if (-not [int]::TryParse([string]$parts[$index], [ref]$parsed) -or $parsed -lt 0) {
                throw ('fingerprint counts: bad ' + $countNames[$index] + ' value: ' + [string]$parts[$index])
            }
            $counts[$countNames[$index]] = $parsed
        }
        $data.counts = $counts
        $data.countsMs = [int]$invoke.elapsedMs
    }
    return $data
}

function Op-TemplateDir($app) {
    # Locate AutoCAD's official drawing-template directories. This must work
    # even when no drawing is open, so it only reads the profile registry and
    # the per-user AutoCAD folders.
    $paths = New-Object System.Collections.Generic.List[string]
    $source = 'none'
    foreach ($version in @('R26.0', 'R25.1', 'R25.0')) {
        $base = "HKCU:\Software\Autodesk\AutoCAD\$version"
        if (-not (Test-Path -LiteralPath $base)) { continue }
        foreach ($product in @(Get-ChildItem -LiteralPath $base -ErrorAction SilentlyContinue)) {
            $profiles = Join-Path $product.PSPath 'Profiles'
            if (Test-Path -LiteralPath $profiles) {
                foreach ($profile in @(Get-ChildItem -LiteralPath $profiles -ErrorAction SilentlyContinue)) {
                    try {
                        $value = (Get-ItemProperty -LiteralPath (Join-Path $profile.PSPath 'General') -Name TemplatePath -ErrorAction Stop).TemplatePath
                        if ($value -and (Test-Path -LiteralPath $value)) { $paths.Add([string]$value); $source = 'registry' }
                    } catch { }
                }
            }
            try {
                $fixed = (Get-ItemProperty -LiteralPath (Join-Path $product.PSPath 'FixedProfile\General') -Name TemplatePath -ErrorAction Stop).TemplatePath
                if ($fixed -and (Test-Path -LiteralPath $fixed)) { $paths.Add([string]$fixed); $source = 'registry' }
            } catch { }
        }
    }
    if ($paths.Count -eq 0) {
        foreach ($relativeRoot in @('Autodesk\AutoCAD 2027\R26.0', 'Autodesk\AutoCAD 2026\R25.1')) {
            $root = Join-Path $env:LOCALAPPDATA $relativeRoot
            if (Test-Path -LiteralPath $root) {
                foreach ($lang in @(Get-ChildItem -LiteralPath $root -Directory -ErrorAction SilentlyContinue)) {
                    $candidate = Join-Path $lang.FullName 'Template'
                    if (Test-Path -LiteralPath $candidate) { $paths.Add([string]$candidate); $source = 'filesystem' }
                }
            }
        }
    }
    $unique = New-Object System.Collections.Generic.List[string]
    foreach ($p in $paths) { if (-not $unique.Contains($p)) { $unique.Add($p) } }
    $primary = ''
    if ($unique.Count -gt 0) { $primary = $unique[0] }
    return [ordered]@{
        primary = $primary
        paths   = $unique.ToArray()
        source  = $source
    }
}

function Remove-MTextFormatCodes([string]$Text) {
    # MTEXT stores formatting codes in the raw text. This mirrors the LISP
    # stripper (dsh-c-strip in Get-CleanLispCode) so `cad_query text` and
    # `cad_clean` agree on what the visible text is:
    #   - \P \~ \\ \{ \} consume two characters;
    #   - \f \F \H \h \W \w \Q \q \C \c \T \t \A \a \p \S \s consume up to ';';
    #   - any other \<char> keeps <char>.
    # The earlier regex (`\\[A-Za-z][^;]*;`) treated \P, \~, \\, \{ like a
    # semicolon-terminated code and deleted the following text (a contains
    # search for a phrase after a \P line break missed that text).
    if (-not $Text) { return '' }
    $builder = New-Object System.Text.StringBuilder
    $longCodes = @('f', 'F', 'H', 'h', 'W', 'w', 'Q', 'q', 'C', 'c', 'T', 't', 'A', 'a', 'p', 'S', 's')
    $shortCodes = @('P', '~', '\', '{', '}')
    $index = 0
    $length = $Text.Length
    while ($index -lt $length) {
        $char = $Text[$index]
        if ($char -ne '\') {
            [void]$builder.Append($char)
            $index += 1
            continue
        }
        $next = ''
        if ($index + 1 -lt $length) { $next = [string]$Text[$index + 1] }
        if ($shortCodes -contains $next) {
            $index += 2
            continue
        }
        if ($longCodes -contains $next) {
            $index += 2
            while ($index -lt $length -and $Text[$index] -ne ';') { $index += 1 }
            if ($index -lt $length) { $index += 1 }
            continue
        }
        if ($next) {
            [void]$builder.Append($next)
            $index += 2
        } else {
            $index += 1
        }
    }
    return $builder.ToString().Trim()
}

function Op-Query($app, $a) {
    $doc = Get-AcadDocument -App $app
    $what = ([string]$a.what).ToLowerInvariant()
    # refresh=true bypasses the worker's own entity-dump cache (the host keeps a
    # separate result cache). Without this a dump could keep describing a drawing
    # changed by an external editor or by a raw cad_lisp call.
    $forceRefresh = $false
    if ($null -ne $a.refresh) {
        $refreshValue = ConvertTo-BoolStrict -Value $a.refresh -Label 'refresh'
        if ($null -ne $refreshValue) { $forceRefresh = [bool]$refreshValue }
    }
    $data = [ordered]@{ what = $what }
    switch ($what) {
        'layers' {
            $list = @()
            $count = [int](Com { $doc.Layers.Count }).Value
            for ($i = 0; $i -lt $count; $i++) {
                $l = (Com { $doc.Layers.Item($i) }).Value
                $item = [ordered]@{ name = [string](Com { $l.Name }).Value }
                try { $item.color = [int](Com { $l.color }).Value } catch { }
                try { $item.linetype = [string](Com { $l.Linetype }).Value } catch { }
                try { $item.frozen = [bool](Com { $l.Freeze }).Value } catch { }
                try { $item.locked = [bool](Com { $l.Lock }).Value } catch { }
                try { $item.off = -not [bool](Com { $l.LayerOn }).Value } catch { }
                try { $item.plot = [bool](Com { $l.Plottable }).Value } catch { }
                # Lineweight is an ACI index: -1 ByLayer, -2 ByBlock, -3 Default, else 0.01 mm units.
                try {
                    $lw = [int](Com { $l.Lineweight }).Value
                    $item.lineweight = $lw
                    if ($lw -ge 0) { $item.lineweightMm = [math]::Round($lw / 100.0, 2) }
                    elseif ($lw -eq -1) { $item.lineweightName = 'ByLayer' }
                    elseif ($lw -eq -2) { $item.lineweightName = 'ByBlock' }
                    else { $item.lineweightName = 'Default' }
                } catch { }
                $list += $item
            }
            $data.layers = $list
            $data.total = $count
        }
        'blocks' {
            $list = @()
            $count = [int](Com { $doc.Blocks.Count }).Value
            for ($i = 0; $i -lt $count; $i++) {
                $b = (Com { $doc.Blocks.Item($i) }).Value
                $name = [string](Com { $b.Name }).Value
                $item = [ordered]@{ name = $name }
                try { $item.isLayout = [bool](Com { $b.IsLayout }).Value } catch { }
                try { $item.isXRef = [bool](Com { $b.IsXRef }).Value } catch { }
                try { $item.count = [int](Com { $b.Count }).Value } catch { }
                $list += $item
            }
            $data.blocks = $list
            $data.total = $count
        }
        'styles' {
            $t = @(); $d = @(); $lt = @()
            $tc = [int](Com { $doc.TextStyles.Count }).Value
            for ($i = 0; $i -lt $tc; $i++) {
                $s = (Com { $doc.TextStyles.Item($i) }).Value
                $t += [ordered]@{
                    name     = [string](Com { $s.Name }).Value
                    fontFile = [string](Com { $s.fontFile }).Value
                    height   = [double](Com { $s.Height }).Value
                }
            }
            $dd = [int](Com { $doc.DimStyles.Count }).Value
            for ($i = 0; $i -lt $dd; $i++) { $d += [string](Com { $doc.DimStyles.Item($i).Name }).Value }
            $lc = [int](Com { $doc.Linetypes.Count }).Value
            for ($i = 0; $i -lt $lc; $i++) { $lt += [string](Com { $doc.Linetypes.Item($i).Name }).Value }
            $data.textStyles = $t
            $data.dimStyles = $d
            $data.linetypes = $lt
        }
        'variables' {
            $names = @()
            if ($null -ne $a.names) { $names = @($a.names) }
            else { $names = @('ACADVER', 'DWGCODEPAGE', 'INSUNITS', 'MEASUREMENT', 'CLAYER', 'LTSCALE', 'DIMSCALE', 'LUNITS', 'LUPREC', 'AUNITS', 'AUPREC', 'OSMODE', 'GRIDMODE', 'FILEDIA', 'EXPERT', 'MIRRTEXT', 'DIMASSOC', 'TEXTSIZE', 'PLOTSTYLE') }
            $vars = [ordered]@{}
            foreach ($n in $names) {
                try { $vars[$n] = (Com { $doc.GetVariable($n) }).Value } catch { $vars[$n] = $null }
            }
            $data.variables = $vars
        }
        'extents' {
            try {
                $data.min = Read-Point (Com { $doc.GetVariable('EXTMIN') }).Value
                $data.max = Read-Point (Com { $doc.GetVariable('EXTMAX') }).Value
            } catch { $data.note = 'no extents yet (empty drawing)' }
        }
        'text' {
            $layoutName = Resolve-EntityDumpLayout -Document $doc -Layout $a.layout
            $dump = Get-EntityDump -Document $doc -Layout $layoutName -Refresh:$forceRefresh
            $rows = $dump.Rows
            $needle = ([string]$a.contains).ToLowerInvariant()
            $limit = 50
            if ($null -ne $a.limit) { $limit = ConvertTo-IntStrict -Value $a.limit -Label 'limit' }
            if ($limit -lt 1) { $limit = 1 }
            if ($limit -gt 1000) { $limit = 1000 }
            $offset = 0
            if ($null -ne $a.offset) { $offset = ConvertTo-IntStrict -Value $a.offset -Label 'offset' }
            if ($offset -lt 0) { $offset = 0 }
            $maxChars = 16000
            if ($null -ne $a.maxChars) { $maxChars = ConvertTo-IntStrict -Value $a.maxChars -Label 'maxChars' }
            if ($maxChars -lt 1) { $maxChars = 1 }
            if ($maxChars -gt 40000) { $maxChars = 40000 }
            $hits = New-Object System.Collections.Generic.List[object]
            $total = 0
            $usedChars = 0
            $accepting = $true
            # offset counts matching text entities (not raw space positions).
            # Scan every row so total is exact even when the page fills early;
            # maxChars sums the returned raw text in UTF-16 code units. The page
            # is a prefix: once one item does not fit, later shorter items do
            # not jump ahead of it. The first item of the page is always kept.
            foreach ($row in $rows) {
                $type = [string]$row[0]
                # ATTRIB rows are appended after every primary row; text search is
                # the one consumer that wants them (title blocks, part lists).
                if ($type -ne 'TEXT' -and $type -ne 'MTEXT' -and $type -ne 'ATTDEF' -and $type -ne 'ATTRIB') { continue }
                $text = [string]$row[15]
                if ($needle) {
                    # Only MTEXT carries formatting codes; a plain TEXT value may
                    # legitimately contain a backslash sequence such as
                    # "C:\Program Files" and must be matched verbatim.
                    $matchText = $text
                    if ($type -eq 'MTEXT') { $matchText = Remove-MTextFormatCodes $text }
                    if (-not $matchText.ToLowerInvariant().Contains($needle)) { continue }
                }
                $total += 1
                if ($total -le $offset) { continue }
                if (-not $accepting) { continue }
                if ($hits.Count -ge $limit) { $accepting = $false; continue }
                $textLength = $text.Length
                if ($hits.Count -gt 0 -and ($usedChars + $textLength) -gt $maxChars) {
                    $accepting = $false
                    continue
                }
                $record = [ordered]@{
                    index    = [int]$row[28]
                    type     = [string]$row[27]
                    text     = $text
                    handle   = [string]$row[1]
                    position = @((Convert-DumpDouble ([string]$row[6])), (Convert-DumpDouble ([string]$row[7])), (Convert-DumpDouble ([string]$row[8])))
                }
                $hits.Add($record)
                $usedChars += $textLength
            }
            $returnedCount = $hits.Count
            $hasMore = $total -gt ($offset + $returnedCount)
            $nextOffsetValue = $null
            if ($hasMore) { $nextOffsetValue = $offset + $returnedCount }
            # Keep pagination metadata ahead of matches so a prefix-only reader
            # can decide whether and where to continue.
            # contains is matched against the visible text (MTEXT formatting codes
            # stripped), while the text field returns the stored raw value.
            $data = [ordered]@{
                what                       = $what
                total                      = $total
                truncated                  = $hasMore
                nextOffset                 = $nextOffsetValue
                done                       = (-not $hasMore)
                matches                    = $hits
                count                      = $returnedCount
                offset                     = $offset
                limit                      = $limit
                maxChars                   = $maxChars
                containsMatchesVisibleText = $true
                textIsRaw                  = $true
                dump                       = [ordered]@{ hit = $dump.CacheHit; rows = $rows.Count; lispMs = $dump.LispMs; parseMs = $dump.ParseMs }
            }
        }
        'entities' {
            $queryClock = [System.Diagnostics.Stopwatch]::StartNew()
            $layoutName = Resolve-EntityDumpLayout -Document $doc -Layout $a.layout
            $dump = Get-EntityDump -Document $doc -Layout $layoutName -Refresh:$forceRefresh
            $dumpMs = [int]$queryClock.ElapsedMilliseconds
            $rows = $dump.Rows
            $attributeCount = 0
            try { $attributeCount = [int]$dump.AttributeCount } catch { $attributeCount = 0 }
            $mainTotal = $rows.Count - $attributeCount
            if ($mainTotal -lt 0) { $mainTotal = 0 }
            $limit = 100
            if ($null -ne $a.limit) { $limit = ConvertTo-IntStrict -Value $a.limit -Label 'limit' }
            if ($limit -lt 1) { $limit = 1 }
            if ($limit -gt 1000) { $limit = 1000 }
            $offset = 0
            if ($null -ne $a.offset) { $offset = ConvertTo-IntStrict -Value $a.offset -Label 'offset' }
            if ($offset -lt 0) { $offset = 0 }
            $wantBbox = $false
            if ($null -ne $a.bbox -and (ConvertTo-BoolStrict -Value $a.bbox -Label 'bbox')) { $wantBbox = $true }
            $wantSummary = $false
            if ($null -ne $a.summary) {
                $summaryValue = ConvertTo-BoolStrict -Value $a.summary -Label 'summary'
                if ($null -ne $summaryValue) { $wantSummary = [bool]$summaryValue }
            }
            $window = $null
            if ($null -ne $a.window) {
                # Window is exactly four numbers; a missing component must fail
                # instead of becoming 0 (K5).
                $window = ConvertTo-PointStrict -Value $a.window -Label 'window' -Count 4
                if ($window[2] -lt $window[0]) { $swap = $window[0]; $window[0] = $window[2]; $window[2] = $swap }
                if ($window[3] -lt $window[1]) { $swap = $window[1]; $window[1] = $window[3]; $window[3] = $swap }
                $wantBbox = $true
            }
            $typeWanted = [string]$a.type
            $layerWanted = [string]$a.layer
            $queryClock.Restart()
            $filtered = New-Object System.Collections.Generic.List[object]
            foreach ($row in $rows) {
                # Attribute rows are not entities: enumerating them would change
                # counts, pagination and edit targets (K3).
                if ([string]$row[29] -eq '1') { continue }
                if ($layerWanted -and [string]$row[2] -ne $layerWanted) { continue }
                if ($typeWanted) {
                    $objectName = [string]$row[27]
                    if (-not (Match-Type -ObjectName $objectName -Wanted $typeWanted)) { continue }
                }
                $filtered.Add($row)
            }
            $matchedCount = $filtered.Count
            $summaryRows = $filtered
            $bboxMap = $null
            $page = New-Object System.Collections.Generic.List[object]
            $windowScan = $null
            $nextOffsetValue = $null
            if ($null -ne $window) {
                # Window hits need a bounding box. Scan at most 12000 filtered
                # candidates from the layout start for the full matched count and
                # summary. When the filter leaves more than that, matched and
                # summary are honest lower bounds and carry the existing warning.
                $windowCandidateLimit = 12000
                $windowCountCap = [Math]::Min($filtered.Count, $windowCandidateLimit)
                $bboxMap = @{}
                $windowCountHits = New-Object System.Collections.Generic.List[object]
                $countPos = 0
                while ($countPos -lt $windowCountCap) {
                    $chunkLast = [Math]::Min($countPos + 400, $windowCountCap)
                    $chunkHandles = New-Object System.Collections.Generic.List[string]
                    for ($ci = $countPos; $ci -lt $chunkLast; $ci++) {
                        $handle = [string]$filtered[$ci][1]
                        $chunkHandles.Add($handle)
                        $bboxMap[$handle] = $null
                    }
                    $chunkBoxes = Get-HandlesBoundingBoxes -Document $doc -Handles $chunkHandles.ToArray()
                    for ($ci = $countPos; $ci -lt $chunkLast; $ci++) {
                        $row = $filtered[$ci]
                        $box = $chunkBoxes[[string]$row[1]]
                        if ($null -eq $box) { continue }
                        $bboxMap[[string]$row[1]] = $box
                        if ($box[2] -lt $window[0] -or $box[0] -gt $window[2] -or $box[3] -lt $window[1] -or $box[1] -gt $window[3]) { continue }
                        $windowCountHits.Add($row)
                    }
                    $countPos = $chunkLast
                }
                $summaryRows = $windowCountHits
                $matchedCount = $windowCountHits.Count
                $candidates = New-Object System.Collections.Generic.List[object]
                foreach ($row in $filtered) {
                    if ([int]$row[28] -lt $offset) { continue }
                    $candidates.Add($row)
                }
                $sliceCount = [Math]::Min($candidates.Count, $windowCandidateLimit)
                $sliceLast = $sliceCount
                $windowCountTruncated = $filtered.Count -gt $windowCandidateLimit
                $pageCapHit = $candidates.Count -gt $sliceCount
                if (-not $windowCountTruncated) {
                    # Every filtered row was examined for the count above. Its
                    # hits already are the full page candidate list.
                    foreach ($hitRow in $windowCountHits) {
                        if ([int]$hitRow[28] -lt $offset) { continue }
                        if ($page.Count -lt $limit) { $page.Add($hitRow) }
                        else { $nextOffsetValue = [int]$hitRow[28]; break }
                    }
                } else {
                    # The count pass covered only the first 12000 filtered rows.
                    # Scan the page window from offset separately (at most 12000
                    # candidates) so deep pages stay reachable.
                    $pageSliceHits = New-Object System.Collections.Generic.List[object]
                    if ($sliceCount -gt 0) {
                        $pos = 0
                        while ($pos -lt $sliceCount) {
                            $chunkLast = [Math]::Min($pos + 400, $sliceCount)
                            $missingHandles = New-Object System.Collections.Generic.List[string]
                            for ($ci = $pos; $ci -lt $chunkLast; $ci++) {
                                $handle = [string]$candidates[$ci][1]
                                if (-not $bboxMap.ContainsKey($handle)) {
                                    $missingHandles.Add($handle)
                                    $bboxMap[$handle] = $null
                                }
                            }
                            if ($missingHandles.Count -gt 0) {
                                $moreBoxes = Get-HandlesBoundingBoxes -Document $doc -Handles $missingHandles.ToArray()
                                foreach ($handle in $missingHandles) { $bboxMap[$handle] = $moreBoxes[$handle] }
                            }
                            for ($ci = $pos; $ci -lt $chunkLast; $ci++) {
                                $row = $candidates[$ci]
                                $box = $bboxMap[[string]$row[1]]
                                if ($null -eq $box) { continue }
                                if ($box[2] -lt $window[0] -or $box[0] -gt $window[2] -or $box[3] -lt $window[1] -or $box[1] -gt $window[3]) { continue }
                                $pageSliceHits.Add($row)
                            }
                            $pos = $chunkLast
                        }
                    }
                    # matched/summary are a lower bound here, but they must still
                    # include every hit returned by this page slice. Union the
                    # layout-head count slice with the page slice (dedupe by
                    # handle) so matched >= returned and summary covers it.
                    $unionHits = New-Object System.Collections.Generic.List[object]
                    $seenSummary = @{}
                    foreach ($countRow in $windowCountHits) {
                        $countHandle = [string]$countRow[1]
                        if (-not $seenSummary.ContainsKey($countHandle)) {
                            $seenSummary[$countHandle] = $true
                            $unionHits.Add($countRow)
                        }
                    }
                    foreach ($sliceRow in $pageSliceHits) {
                        $sliceHandle = [string]$sliceRow[1]
                        if (-not $seenSummary.ContainsKey($sliceHandle)) {
                            $seenSummary[$sliceHandle] = $true
                            $unionHits.Add($sliceRow)
                        }
                    }
                    $summaryRows = $unionHits
                    $matchedCount = $unionHits.Count
                    foreach ($hitRow in $pageSliceHits) {
                        if ($page.Count -lt $limit) { $page.Add($hitRow) }
                        else { $nextOffsetValue = [int]$hitRow[28]; break }
                    }
                    if ($null -eq $nextOffsetValue -and $pageCapHit -and $sliceCount -gt 0) {
                        # More candidates remain beyond this page's scan window;
                        # resume right after the last examined candidate.
                        $nextOffsetValue = [int]$candidates[$sliceLast - 1][28] + 1
                    }
                }
                $windowCandidatesTruncated = $windowCountTruncated -or $pageCapHit
                $scannedForWindow = $sliceCount
                if (-not $windowCountTruncated) { $scannedForWindow = $candidates.Count }
                $windowScan = [ordered]@{
                    candidates          = $candidates.Count
                    scanned             = $scannedForWindow
                    limit               = $windowCandidateLimit
                    candidatesTruncated = $windowCandidatesTruncated
                }
                if ($windowCandidatesTruncated) {
                    if ($null -ne $nextOffsetValue) {
                        Warn ('window query scanned the first ' + $windowCandidateLimit + ' matching entities only; pass layer/type to narrow the search or continue with offset=' + [int]$nextOffsetValue)
                    } else {
                        Warn ('window query scanned the first ' + $windowCandidateLimit + ' matching entities only; pass layer/type to narrow the search for a full count.')
                    }
                }
            } else {
                foreach ($row in $filtered) {
                    $rowIndex = [int]$row[28]
                    if ($rowIndex -lt $offset) { continue }
                    if ($page.Count -lt $limit) { $page.Add($row) }
                    else { $nextOffsetValue = $rowIndex; break }
                }
            }
            $truncated = $null -ne $nextOffsetValue
            if ($wantBbox -and $null -eq $bboxMap) {
                $pageHandles = New-Object System.Collections.Generic.List[string]
                foreach ($row in $page) { $pageHandles.Add([string]$row[1]) }
                $bboxMap = Get-HandlesBoundingBoxes -Document $doc -Handles $pageHandles.ToArray()
            }
            $filterMs = [int]$queryClock.ElapsedMilliseconds
            $queryClock.Restart()
            $list = New-Object System.Collections.Generic.List[object]
            foreach ($row in $page) {
                $box = $null
                if ($wantBbox) { $box = $bboxMap[[string]$row[1]] }
                $list.Add((Convert-DumpRowToEntity -Row $row -Index ([int]$row[28]) -Bbox $box -WantBbox $wantBbox))
            }
            $summaryObject = $null
            if ($wantSummary) {
                $byType = @{}
                $byLayer = @{}
                foreach ($summaryRow in $summaryRows) {
                    $summaryType = [string]$summaryRow[27]
                    $summaryLayer = [string]$summaryRow[2]
                    if ($byType.ContainsKey($summaryType)) { $byType[$summaryType]++ } else { $byType[$summaryType] = 1 }
                    if ($byLayer.ContainsKey($summaryLayer)) { $byLayer[$summaryLayer]++ } else { $byLayer[$summaryLayer] = 1 }
                }
                $summaryObject = [ordered]@{ byType = $byType; byLayer = $byLayer }
            }
            $buildMs = [int]$queryClock.ElapsedMilliseconds
            # truncated/nextOffset/done only describe unreturned HITS, never
            # unexamined space positions after the last hit.
            $data = [ordered]@{
                what       = $what
                total      = $mainTotal
                matched    = $matchedCount
                returned   = $list.Count
                truncated  = $truncated
                nextOffset = $nextOffsetValue
                done       = (-not $truncated)
                entities   = $list
                offset     = $offset
                limit      = $limit
            }
            if ($wantSummary) { $data.summary = $summaryObject }
            if ($null -ne $window) { $data.window = $window; $data.windowScan = $windowScan }
            $data.dump = [ordered]@{
                hit            = $dump.CacheHit
                rows           = $rows.Count
                attributeRows  = $attributeCount
                lispMs         = $dump.LispMs
                parseMs        = $dump.ParseMs
                fingerprintMs  = $dump.FingerprintMs
                dumpMs         = $dumpMs
                filterMs       = $filterMs
                buildMs        = $buildMs
            }
        }
        'bbox' {
            $handles = New-Object System.Collections.Generic.List[string]
            if ($null -ne $a.handles) {
                foreach ($value in @($a.handles)) {
                    $text = ([string]$value).Trim()
                    if ($text) { $handles.Add($text) }
                }
            }
            if ($handles.Count -eq 0) { throw 'handles must contain at least one entity handle' }
            if ($handles.Count -gt 500) { throw ('handles accepts at most 500 entries (got ' + $handles.Count + ')') }
            $handleLiterals = New-Object System.Collections.Generic.List[string]
            foreach ($handle in $handles) { $handleLiterals.Add((Format-LispString $handle)) }
            $code = @'
(progn
  (defun dsh-qb-one (h / e o mn mx r)
    (setq e (handent h))
    (if (null e)
      (strcat "MISSING" "\t" h)
      (progn
        (setq o (vlax-ename->vla-object e))
        (setq mn nil mx nil)
        (setq r (vl-catch-all-apply (quote vla-getboundingbox) (list o (quote mn) (quote mx))))
        (if (vl-catch-all-error-p r)
          (strcat "FAIL" "\t" h)
          (progn
            (if (= (type mn) (quote variant)) (setq mn (vlax-variant-value mn)))
            (if (= (type mx) (quote variant)) (setq mx (vlax-variant-value mx)))
            (if (= (type mn) (quote safearray)) (setq mn (vlax-safearray->list mn)))
            (if (= (type mx) (quote safearray)) (setq mx (vlax-safearray->list mx)))
            (if (or (null mn) (null mx) (/= (type mn) (quote LIST)) (/= (type mx) (quote LIST)))
              (strcat "FAIL" "\t" h)
              (strcat "OK"
                      "\t" h
                      "\t" (cdr (assoc 0 (entget e)))
                      "\t" (cdr (assoc 8 (entget e)))
                      "\t" (rtos (car mn) 2 6)
                      "\t" (rtos (cadr mn) 2 6)
                      "\t" (rtos (car mx) 2 6)
                      "\t" (rtos (cadr mx) 2 6))))))))
  (setq *dsh-qb-out* "")
  (foreach *dsh-qb-h* (list __HANDLES__)
    (setq *dsh-qb-out* (strcat *dsh-qb-out* (dsh-qb-one *dsh-qb-h*) "\n")))
  *dsh-qb-out*)
'@
            $code = $code.Replace('__HANDLES__', ($handleLiterals -join ' '))
            $invoke = Invoke-LispCode -Document $doc -Code $code -TimeoutMs 30000
            $bboxes = New-Object System.Collections.Generic.List[object]
            $missing = New-Object System.Collections.Generic.List[string]
            foreach ($line in ([string]$invoke.result -split "`n")) {
                $entry = $line.TrimEnd("`r")
                if (-not $entry) { continue }
                $parts = $entry.Split("`t")
                if ($parts.Count -lt 2) { continue }
                if ($parts[0] -eq 'MISSING') { $missing.Add([string]$parts[1]); continue }
                if ($parts[0] -eq 'FAIL') {
                    $bboxes.Add([ordered]@{ handle = [string]$parts[1]; type = ''; layer = ''; bbox = $null })
                    continue
                }
                if ($parts[0] -eq 'OK' -and $parts.Count -ge 8) {
                    $box = @(
                        (Convert-ToDoubleOrNull $parts[4]),
                        (Convert-ToDoubleOrNull $parts[5]),
                        (Convert-ToDoubleOrNull $parts[6]),
                        (Convert-ToDoubleOrNull $parts[7])
                    )
                    $rounded = New-Object System.Collections.Generic.List[object]
                    foreach ($value in $box) {
                        if ($null -eq $value) { $rounded.Add($null) }
                        else { $rounded.Add([math]::Round([double]$value, 4)) }
                    }
                    $bboxes.Add([ordered]@{
                            handle = [string]$parts[1]
                            type   = [string]$parts[2]
                            layer  = [string]$parts[3]
                            bbox   = $rounded.ToArray()
                        })
                }
            }
            $data.bboxes = $bboxes
            $data.missing = $missing
            $data.count = $bboxes.Count
        }
        'count' {
            $layoutName = Resolve-EntityDumpLayout -Document $doc -Layout $a.layout
            $dump = Get-EntityDump -Document $doc -Layout $layoutName -Refresh:$forceRefresh
            $rows = $dump.Rows
            $attributeCount = 0
            try { $attributeCount = [int]$dump.AttributeCount } catch { $attributeCount = 0 }
            $mainTotal = $rows.Count - $attributeCount
            if ($mainTotal -lt 0) { $mainTotal = 0 }
            $byType = @{}
            $byLayer = @{}
            foreach ($row in $rows) {
                if ([string]$row[29] -eq '1') { continue }
                $objectName = [string]$row[27]
                $ly = [string]$row[2]
                if ($byType.ContainsKey($objectName)) { $byType[$objectName]++ } else { $byType[$objectName] = 1 }
                if ($byLayer.ContainsKey($ly)) { $byLayer[$ly]++ } else { $byLayer[$ly] = 1 }
            }
            $data.total = $mainTotal
            $data.byType = $byType
            $data.byLayer = $byLayer
            $data.attributeCount = $attributeCount
            $data.dump = [ordered]@{ hit = $dump.CacheHit; rows = $rows.Count; lispMs = $dump.LispMs; parseMs = $dump.ParseMs }
        }
        default { throw "unknown query: $what (layers|blocks|styles|variables|extents|text|entities|count|bbox)" }
    }
    return $data
}

# Writable space for drawing. Model space needs no switching; a paper layout is
# addressed through the layout's own Block object. Taking that Block as a plain
# property is safe (wrapping it in Com { } would enumerate it into its entities),
# and it avoids the side effect of making the layout current: activating a paper
# layout for the first time makes AutoCAD add its default viewport(s) to the
# drawing. If a build ever returns no Block, the helper falls back to the
# ActiveLayout + PaperSpace route and reports that the layout/space has to be
# restored afterwards.
function Get-DrawSpace {
    param($Document, [string]$LayoutName)
    $requested = ''
    if ($null -ne $LayoutName) { $requested = $LayoutName.Trim() }
    if (-not $requested -or $requested -ieq 'Model') {
        return [pscustomobject]@{
            Space          = $Document.ModelSpace
            LayoutName     = 'Model'
            PreviousLayout = $null
            PreviousMSpace = $null
            Changed        = $false
            Via            = 'model'
        }
    }
    $layoutObject = Get-DocumentLayoutObject -Document $Document -Name $requested
    if ($null -eq $layoutObject) {
        $knownNames = @(Get-DocumentLayoutNames -Document $Document)
        throw ("layout not found: '" + $requested + "'; available layouts: " + ($knownNames -join ', '))
    }
    $resolvedName = [string](Com { $layoutObject.Name }).Value
    $block = $null
    try { $block = $layoutObject.Block } catch { $block = $null }
    if ($null -ne $block) {
        return [pscustomobject]@{
            Space          = $block
            LayoutName     = $resolvedName
            PreviousLayout = $null
            PreviousMSpace = $null
            Changed        = $false
            Via            = 'block'
        }
    }
    # Fallback: make the layout current, write through PaperSpace, restore after.
    $previousLayout = $null
    try { $previousLayout = $Document.ActiveLayout } catch { }
    $previousSpace = $false
    try { $previousSpace = [bool](Com { $Document.MSpace }).Value } catch { }
    $null = Com { $Document.ActiveLayout = $layoutObject }
    try { $null = Com { $Document.MSpace = $false } } catch { }
    $space = $Document.PaperSpace
    if ($null -eq $space) { throw ('could not open the paper space of layout ' + $resolvedName) }
    return [pscustomobject]@{
        Space          = $space
        LayoutName     = $resolvedName
        PreviousLayout = $previousLayout
        PreviousMSpace = $previousSpace
        Changed        = $true
        Via            = 'paperspace'
    }
}

# AutoCAD 2026 rejects Document.MSpace = $true ("Invalid mode"), so switching
# between model and paper space must go through TILEMODE (1 = model).
function Set-ModelSpace {
    param($Document, [bool]$Model)
    $value = 0
    if ($Model) { $value = 1 }
    try { $null = (Com -TimeoutMs 5000 -Block { $Document.SetVariable('TILEMODE', $value) }).Value } catch { }
}

function Restore-DrawSpace {
    param($Document, $State)
    if ($null -eq $State -or -not $State.Changed) { return }
    if ($null -ne $State.PreviousLayout) {
        try { $null = Com { $Document.ActiveLayout = $State.PreviousLayout } } catch { }
    }
    Set-ModelSpace -Document $Document -Model ([bool]$State.PreviousMSpace)
}

function Op-Draw($app, $a) {
    $doc = Get-AcadDocument -App $app
    $requestedLayout = ''
    if ($null -ne $a.layout -and ([string]$a.layout).Trim()) { $requestedLayout = ([string]$a.layout).Trim() }
    $spaceState = Get-DrawSpace -Document $doc -LayoutName $requestedLayout
    try {
        $space = $spaceState.Space
        if ($null -eq $a.entities) { throw 'entities is required: an array of entity specifications' }
        $specs = @($a.entities)
        if ($specs.Count -eq 0) { throw 'entities was empty; pass at least one entity specification' }
        if ($specs.Count -gt 1000) {
            throw ('entities accepts at most 1000 items in one call (got ' + $specs.Count + '); split the drawing into batches')
        }
        # v0.52.0-06: every solid/donut/leader spec is validated in full before
        # the backup, the undo mark or the first entity. One illegal new
        # primitive rejects the whole batch without a single write; batches of
        # old types keep their per-item failure semantics below.
        foreach ($spec in $specs) {
            $null = Get-NewPrimitiveGeometry -Spec $spec
        }
        # Snapshot the saved DWG before adding anything; the sidecar dedupe keeps a
        # long draw sequence at one snapshot per saved state.
        $backup = $null
        if ($a.backupDir) {
            try { $backup = Backup-Document -Document $doc -BackupDir ([string]$a.backupDir) }
            catch { throw ('backup failed, write aborted: backup before draw: ' + $_.Exception.Message) }
        }
        # One undo mark around the whole batch: if the host watchdog kills the
        # worker mid-call, a single UNDO reverts every entity of the batch.
        $undoMarked = $false
        try { $null = (Com -TimeoutMs 5000 -Block { $doc.StartUndoMark() }).Value; $undoMarked = $true }
        catch { Warn ('undo mark could not be created: ' + $_.Exception.Message) }
        $created = @()
        $failed = @()
        try {
            foreach ($spec in $specs) {
                try {
                    $ent = New-Entity -Document $doc -Space $space -Spec $spec -LayoutName $spaceState.LayoutName
                    $createdHandle = [string]$script:LastNewPrimitiveHandle
                    if (-not $createdHandle) { $createdHandle = [string](Com { $ent.Handle }).Value }
                    if (-not $createdHandle) { throw ('AutoCAD returned an entity without a handle for ' + [string]$spec.type) }
                    $created += [ordered]@{
                        type   = [string]$spec.type
                        handle = $createdHandle
                    }
                } catch {
                    $failed += [ordered]@{
                        type  = [string]$spec.type
                        error = $_.Exception.Message
                    }
                }
            }
        } finally {
            if ($undoMarked) {
                try { $null = (Com -TimeoutMs 5000 -Block { $doc.EndUndoMark() }).Value }
                catch { Warn ('undo mark could not be closed: ' + $_.Exception.Message) }
            }
        }
        return [ordered]@{
            created    = $created
            failed     = $failed
            count      = [int](Com { $space.Count }).Value
            layout     = $spaceState.LayoutName
            backup     = $backup
            undoMarked = $undoMarked
        }
    } finally {
        Restore-DrawSpace -Document $doc -State $spaceState
    }
}

function Op-Command($app, $a) {
    $doc = Get-AcadDocument -App $app
    $commands = @()
    if ($null -ne $a.commands) {
        $commands = @($a.commands)
        if ($commands.Count -eq 0) { throw 'commands was empty; pass at least one command line' }
    } elseif ($null -ne $a.command) {
        $commands = @([string]$a.command)
    }
    if ($commands.Count -eq 0) { throw 'commands must contain at least one command line' }
    # v0.45.1 B1.2: refuse commands that are known to wedge AutoCAD before they can
    # hang it for the whole timeout. Every element is checked on its own: a
    # multi-element array is NOT a licence to send partial commands. The old
    # `allowPartial` shortcut let ["_.ZOOM","_E"] (and ["_.-PLOT","_Y"]) through,
    # then stopped at two prompts; a complete one-line command per element is the
    # supported shape, and scripted multi-step work belongs in cad_lisp.
    foreach ($line in $commands) { Assert-CommandSafe -Command ([string]$line) }
    $timeout = 20000
    if ($null -ne $a.timeoutMs) { $timeout = ConvertTo-IntStrict -Value $a.timeoutMs -Label 'timeoutMs' }

    $restore = @{}
    $sent = @()
    $lastCommandText = ''
    $backup = $null
    $sw = [System.Diagnostics.Stopwatch]::StartNew()

    try {
        # Fail fast: while AutoCAD sits at a command prompt it rejects automation calls,
        # and SendCommand would then block until the caller gives up.
        $pre = $null
        try { $pre = (Com -TimeoutMs 4000 -Block { $doc.GetVariable('CMDACTIVE') }).Value }
        catch {
            throw 'AutoCAD is not accepting automation calls right now (it is probably sitting at a command prompt or showing a dialog). Call cad_connect with recover=true to press Esc, or press Esc in AutoCAD, then retry.'
        }
        if ([int]$pre -ne 0) {
            throw ("AutoCAD is busy with an active command (CMDACTIVE={0}). Call cad_connect with recover=true to press Esc, then retry." -f [int]$pre)
        }
        if ($a.backupDir) {
            try { $backup = Backup-Document -Document $doc -BackupDir ([string]$a.backupDir) } catch { throw ('backup failed, write aborted: backup: ' + $_.Exception.Message) }
        }

        if ($a.variables) {
            # Two passes on purpose: read every original value and journal them
            # BEFORE the first SetVariable. The old single pass changed a variable
            # right after reading it, so a watcher kill in the middle of the loop
            # left already-changed variables with no restore record.
            $pending = [ordered]@{}
            $updates = [ordered]@{}
            foreach ($p in $a.variables.PSObject.Properties) {
                try {
                    $oldValue = (Com -TimeoutMs 4000 -Block { $doc.GetVariable($p.Name) }).Value
                    $restore[$p.Name] = $oldValue
                    $pending[$p.Name] = $oldValue
                    $updates[$p.Name] = $p.Value
                } catch { Warn ("variable $($p.Name): " + $_.Exception.Message) }
            }
            if ($pending.Count -gt 0) {
                $journalName = [string]$doc.Name
                $journalFull = ''
                try { $journalFull = [string](Com -TimeoutMs 4000 -Block { $doc.FullName }).Value } catch { $journalFull = '' }
                Write-Journal -DocumentName $journalName -DocumentFullName $journalFull -Vars $pending
            }
            foreach ($name in $updates.Keys) {
                try { $null = $doc.SetVariable($name, $updates[$name]) } catch { Warn ("variable $($name): " + $_.Exception.Message) }
            }
        }

        foreach ($line in $commands) {
            $text = [string]$line
            if (-not $text.Trim()) { continue }
            $lastCommandText = $text
            $null = Com -TimeoutMs 5000 -Block { $doc.SendCommand($text + [string][char]13) }
            $sent += $text
            $waitSw = [System.Diagnostics.Stopwatch]::StartNew()
            while ($true) {
                $active = $null
                try { $active = (Com -TimeoutMs 2000 -Block { $doc.GetVariable('CMDACTIVE') }).Value } catch { $active = $null }
                if ($null -eq $active) {
                    throw ("'{0}' left AutoCAD in a state that rejects automation calls (it is likely waiting at a prompt). Call cad_connect with recover=true to press Esc, then retry." -f $text)
                }
                if ([int]$active -eq 0) { break }
                if ($waitSw.ElapsedMilliseconds -gt $timeout) {
                    try { $null = Com -TimeoutMs 2000 -Block { $doc.SendCommand([string][char]27) } } catch { }
                    throw ("'{0}' was still running after {1} ms, so Esc was sent to cancel it. Check the AutoCAD command line." -f $text, $timeout)
                }
                Start-Sleep -Milliseconds 120
            }
        }
        # Every command finished on its own: leave the pre-op record in place for
        # the dispatch-level cleanup (a per-command clear here would also delete
        # the record of a later failed command).
    } catch {
        # Keep the journal when the restore below could not run cleanly.
        if ($lastCommandText) { throw ("command '{0}' failed: {1}" -f $lastCommandText, $_.Exception.Message) }
        throw
    } finally {
        $restoreFailed = $false
        foreach ($key in $restore.Keys) {
            try { $null = $doc.SetVariable($key, $restore[$key]) } catch { $restoreFailed = $true; Warn ("restore ${key}: " + $_.Exception.Message) }
        }
        if (-not $restoreFailed) { Clear-Journal }
    }
    $final = 0
    try { $final = [int](Com -TimeoutMs 3000 -Block { $doc.GetVariable('CMDACTIVE') }).Value } catch { }
    return [ordered]@{
        sent      = $sent
        elapsedMs = [int]$sw.ElapsedMilliseconds
        cmdActive = $final
        backup    = $backup
    }
}

function Get-StandardScaleEnum {
    param([string]$Ratio)
    # AcPlotScale enum exposed through Layout.StandardScale. On this build 1:1 is
    # 16 (the DXF PLOTSETTINGS numbering), which is why CustomScale is not used.
    $table = @{
        '1:1' = 16; '1:2' = 17; '1:4' = 18; '1:5' = 19; '1:8' = 20; '1:10' = 21
        '1:16' = 22; '1:20' = 23; '1:30' = 24; '1:40' = 25; '1:50' = 26; '1:100' = 27
        '2:1' = 28; '4:1' = 29; '8:1' = 30; '10:1' = 31; '16:1' = 32; '20:1' = 33
        '30:1' = 34; '40:1' = 35; '50:1' = 36; '100:1' = 37
    }
    $key = ($Ratio -replace '\s', '')
    if ($table.ContainsKey($key)) { return $table[$key] }
    return $null
}

# ---------------------------------------------------------------- plot answers
# New-PlotAnswers is the ONLY place that builds the -PLOT answer sequence. The
# three call sites (export_pdf, cad_preview, cad_batch_plot) pass a spec instead
# of hand-writing the answers. They used to hard-code "_Y" / "." / "_N" (the
# plot-with-styles, style-table and plot-with-lineweights answers), so every
# plotted PDF had w = 0 and the layout's plot style table was never used (N2,
# P10).
#
# The sequences were verified on AutoCAD 2026 (25.1s, Simplified Chinese UI) on
# 2026-12-11 with a full plot to PDF/PNG, not guessed:
#   model  : 17 answers - DWG To PDF.pc3, model space
#   paper  : 19 answers - DWG To PDF.pc3, paper-space layout: after the
#            lineweight question there are three more (scale lineweights with
#            the plot scale, plot paperspace first, hide paperspace objects)
#   raster : 16 answers - PublishToWeb PNG.pc3, model space: this device has no
#            paper-units question, so the units answer is skipped
# The "plot with plot styles?" question was verified separately: answering No
# does NOT remove the "plot style table name" question on this build (the
# sequence length is unchanged; the table name is then answered "." = none).
# The builder therefore never shifts the answers between the two states.
#
# DSH_AUTO_CAD_PLOT_ANSWERS=legacy restores the pre-0.45 answers for one
# release (plot styles yes + table ".", plot-with-lineweights no); every plot
# reports the effective values so the caller can prove which answers ran.
$script:PlotAnswersVersion = 2

function Test-PlotBoolArg {
    param($Value, [string]$Label)
    if ($null -eq $Value) { return $null }
    if ($Value -is [bool]) { return $Value }
    throw ('[INVALID_ARGUMENT] ' + $Label + ' must be true or false (got ' + ($Value.GetType().Name) + ').')
}

# '' / '.' / 'none' / '(none)' all mean "no plot style table" (answered as ".").
function Get-PlotStyleName {
    param([string]$Style)
    $name = ''
    if ($null -ne $Style) { $name = ([string]$Style).Trim() }
    if (-not $name) { return '' }
    if ($name.Length -gt 128) { throw '[INVALID_ARGUMENT] plotStyle is longer than 128 characters.' }
    if ($name -match '["\x00-\x1f]') { throw '[INVALID_ARGUMENT] plotStyle must not contain quotes or control characters.' }
    $lower = $name.ToLowerInvariant()
    if ($lower -eq '.' -or $lower -eq 'none' -or $lower -eq '(none)') { return '' }
    return $name
}

# Resolve the plot-style / lineweight answers. Priority: explicit parameter >
# layout page setup > compatibility default. Pure (no COM): the caller passes
# the layout values it has already read, so the whole matrix is unit-testable
# offline. `Explicit` is the request object (plotWithPlotStyles,
# plotWithLineweights, plotStyle); `LayoutSettings` is Get-LayoutPlotSettings.
function Resolve-PlotToggles {
    param($Explicit, $LayoutSettings, [string]$Profile)
    if (@('model', 'paper', 'raster') -notcontains $Profile) {
        throw ("[INVALID_ARGUMENT] unknown plot profile '" + $Profile + "' (use model, paper or raster).")
    }
    $legacy = ([string]$env:DSH_AUTO_CAD_PLOT_ANSWERS).Trim().ToLowerInvariant() -eq 'legacy'
    if ($legacy) {
        return [ordered]@{
            plotStyles       = $true
            styleSheet       = ''
            lineweights      = $false
            scaleLineweights = $false
            legacy           = $true
            warnings         = @('DSH_AUTO_CAD_PLOT_ANSWERS=legacy is set: this plot uses the pre-0.45 answers (plot styles with no table, plot with lineweights off). Remove the variable to follow the layout again.')
        }
    }

    $layoutStyles = $null
    $layoutSheet = ''
    $layoutLineweights = $null
    $layoutScaleLineweights = $null
    if ($null -ne $LayoutSettings) {
        if ($null -ne $LayoutSettings.plotWithPlotStyles) { $layoutStyles = [bool]$LayoutSettings.plotWithPlotStyles }
        if ($null -ne $LayoutSettings.style) { $layoutSheet = [string]$LayoutSettings.style }
        if ($null -ne $LayoutSettings.plotWithLineweights) { $layoutLineweights = [bool]$LayoutSettings.plotWithLineweights }
        if ($null -ne $LayoutSettings.scaleLineweights) { $layoutScaleLineweights = [bool]$LayoutSettings.scaleLineweights }
    }

    $explicitStyles = $null
    $explicitLineweights = $null
    $explicitSheet = ''
    $sheetProvided = $false
    if ($null -ne $Explicit) {
        $explicitStyles = Test-PlotBoolArg -Value $Explicit.plotWithPlotStyles -Label 'plotWithPlotStyles'
        $explicitLineweights = Test-PlotBoolArg -Value $Explicit.plotWithLineweights -Label 'plotWithLineweights'
        $sheetValue = ''
        if ($null -ne $Explicit.plotStyle) {
            if ($Explicit.plotStyle -isnot [string]) {
                throw ('[INVALID_ARGUMENT] plotStyle must be a string (got ' + ($Explicit.plotStyle.GetType().Name) + ').')
            }
            $sheetValue = [string]$Explicit.plotStyle
            $sheetProvided = $true
        }
        $explicitSheet = Get-PlotStyleName -Style $sheetValue
    }
    # A style table given explicitly means "plot with plot styles" unless the
    # caller said otherwise; a table plus plotWithPlotStyles=false contradicts
    # itself and is rejected instead of silently dropped.
    if ($null -ne $explicitStyles -and -not $explicitStyles -and $explicitSheet) {
        throw ('[INVALID_ARGUMENT] plotStyle "' + $explicitSheet + '" conflicts with plotWithPlotStyles=false; keep only one of them (a style table needs plot styles enabled).')
    }
    if ($null -eq $explicitStyles -and $explicitSheet) { $explicitStyles = $true }

    $plotStyles = $true
    if ($null -ne $explicitStyles) { $plotStyles = $explicitStyles }
    elseif ($null -ne $layoutStyles) { $plotStyles = $layoutStyles }
    $lineweights = $true
    if ($null -ne $explicitLineweights) { $lineweights = $explicitLineweights }
    elseif ($null -ne $layoutLineweights) { $lineweights = $layoutLineweights }
    $scaleLineweights = $false
    if ($Profile -eq 'paper' -and $null -ne $layoutScaleLineweights) { $scaleLineweights = $layoutScaleLineweights }
    $styleSheet = ''
    if ($plotStyles) {
        if ($explicitSheet) { $styleSheet = $explicitSheet }
        elseif ($sheetProvided) { $styleSheet = '' }   # explicit "." / "none" disables the layout's table too
        elseif ($layoutSheet) { $styleSheet = Get-PlotStyleName -Style $layoutSheet }
    }
    if ($Profile -eq 'raster') {
        # The preview keeps the compatibility answers for the style questions
        # (styles on, no table); P10 only needed the lineweight answer fixed.
        $plotStyles = $true
        $styleSheet = ''
    }
    return [ordered]@{
        plotStyles       = [bool]$plotStyles
        styleSheet       = [string]$styleSheet
        lineweights      = [bool]$lineweights
        scaleLineweights = [bool]$scaleLineweights
        legacy           = $false
        warnings         = @()
    }
}

# Build the answer list for one profile. Spec keys: layout, device, media,
# orientation (_L/_P), upsideDown (_Y/_N), area (_E/_D/_L/_W), areaPoints
# (two "x,y" strings for _W, lower-left then upper-right), scale (_F or
# N:M), offset (_C or ''), fileName, plotStyles, styleSheet, lineweights,
# scaleLineweights.
function New-PlotAnswers {
    param($Spec, [string]$Profile)
    if (@('model', 'paper', 'raster') -notcontains $Profile) {
        throw ("[INVALID_ARGUMENT] unknown plot profile '" + $Profile + "' (use model, paper or raster).")
    }
    if ($null -eq $Spec) { throw '[INVALID_ARGUMENT] plot spec is missing.' }
    $answers = New-Object System.Collections.Generic.List[string]
    $answers.Add('_Y')                                  # detailed plot configuration
    $answers.Add([string]$Spec.layout)
    $answers.Add([string]$Spec.device)
    $answers.Add([string]$Spec.media)
    if ($Profile -ne 'raster') { $answers.Add('_M') }    # paper units: millimetres (raster has no such question)
    $answers.Add([string]$Spec.orientation)             # _L / _P
    $answers.Add([string]$Spec.upsideDown)              # _Y / _N
    $areaAnswer = [string]$Spec.area
    $answers.Add($areaAnswer)                           # _E / _D / _L / _W
    # v0.51.0 C1: -PLOT's Window area asks for two opposite corners right after
    # the area option. Keep them in this one builder so every prompt stays in
    # one place; the model/paper call sites do not pass _W or areaPoints.
    if ($areaAnswer -ieq '_W') {
        $points = @()
        if ($null -ne $Spec.areaPoints) { $points = @($Spec.areaPoints) }
        if ($points.Count -ne 2 -or -not ([string]$points[0]).Trim() -or -not ([string]$points[1]).Trim()) {
            throw '[INVALID_ARGUMENT] a _W plot area needs two areaPoints (lower-left, upper-right).'
        }
        $answers.Add([string]$points[0])
        $answers.Add([string]$points[1])
    }
    $answers.Add([string]$Spec.scale)                   # _F or N:M
    $answers.Add([string]$Spec.offset)                  # _C, or '' (a paper layout has no Center option)
    $plotStyles = [bool]$Spec.plotStyles
    $answers.Add($(if ($plotStyles) { '_Y' } else { '_N' }))
    $styleSheetAnswer = '.'
    if ($plotStyles) {
        $name = Get-PlotStyleName -Style ([string]$Spec.styleSheet)
        if ($name) { $styleSheetAnswer = $name }
    }
    $answers.Add($styleSheetAnswer)                     # "." = no plot style table
    $answers.Add($(if ([bool]$Spec.lineweights) { '_Y' } else { '_N' }))
    if ($Profile -eq 'paper') {
        $answers.Add($(if ([bool]$Spec.scaleLineweights) { '_Y' } else { '_N' }))
        $answers.Add('_N')                              # plot paperspace first: no
        $answers.Add('_N')                              # hide paperspace objects: no
    } else {
        $answers.Add('_A')                              # shade plot: as displayed
    }
    $answers.Add([string]$Spec.fileName)
    $answers.Add('_N')                                  # save changes to the page setup: no
    $answers.Add('_Y')                                  # proceed with the plot
    return [ordered]@{
        version          = [int]$script:PlotAnswersVersion
        profile          = $Profile
        answers          = @($answers)
        answerCount      = [int]$answers.Count
        plotStyles       = $plotStyles
        styleSheet       = $(if ($styleSheetAnswer -eq '.') { '' } else { $styleSheetAnswer })
        styleSheetAnswer = $styleSheetAnswer
        lineweights      = [bool]$Spec.lineweights
        scaleLineweights = [bool]$Spec.scaleLineweights
    }
}

# A missing CTB/STB file would leave the plot command waiting at the style-table
# prompt (and every later answer would be typed as a command), so the name is
# resolved against the style tables on this machine first. The RETURN value is
# the canonical file name (the -PLOT prompt wants the full name including the
# extension even though cad_plot_style accepts the short form). Pure: the caller
# passes the catalog it read with Get-PlotStyleCatalog.
function Resolve-PlotStyleTable {
    param([string]$Style, $Catalog)
    $name = Get-PlotStyleName -Style $Style
    if (-not $name) { return '' }
    $available = @()
    if ($null -ne $Catalog -and $null -ne $Catalog.files) { $available = @($Catalog.files.Keys | Sort-Object) }
    if ($available.Length -eq 0) {
        throw ('PLOT_STYLE_NOT_FOUND: the plot style table "' + $name + '" was not found: no CTB/STB file is available on this machine. Use plotStyle:"." (or plotWithPlotStyles:false) for no style table, or install the table.')
    }
    foreach ($candidate in $available) {
        if ([string]::Equals([string]$candidate, $name, [System.StringComparison]::OrdinalIgnoreCase)) { return [string]$candidate }
    }
    # cad_plot_style apply accepts the short form ("monochrome" for
    # monochrome.ctb); accept the same here so both tools agree, but refuse an
    # ambiguous short name instead of guessing between .ctb and .stb.
    if (-not [System.IO.Path]::GetExtension($name)) {
        $derived = New-Object System.Collections.Generic.List[string]
        foreach ($extension in @('.ctb', '.stb')) {
            $wanted = $name + $extension
            foreach ($candidate in $available) {
                if ([string]::Equals([string]$candidate, $wanted, [System.StringComparison]::OrdinalIgnoreCase)) {
                    $derived.Add([string]$candidate)
                    break
                }
            }
        }
        if ($derived.Count -eq 1) { return [string]$derived[0] }
        if ($derived.Count -gt 1) {
            throw ('PLOT_STYLE_NOT_FOUND: the plot style table name "' + $name + '" is ambiguous on this machine (' + (@($derived) -join ', ') + '). Pass the full file name, for example "' + @($derived)[0] + '".')
        }
    }
    $sample = @($available | Select-Object -First 12) -join ', '
    if ($available.Length -gt 12) { $sample = $sample + ', ... (' + $available.Length + ' available in total)' }
    throw ('PLOT_STYLE_NOT_FOUND: the plot style table "' + $name + '" was not found on this machine. Available: ' + $sample + '. Use plotStyle:"." (or plotWithPlotStyles:false) for no style table.')
}

# The catalog is a directory scan (plus one COM read of the printer style path).
# Layouts-mode batch plotting runs one export_pdf per layout, so the same scan
# would repeat for every page; a positive result is reused for a short window.
$script:PlotStyleCatalogCache = $null
$script:PlotStyleCatalogCacheAt = [DateTime]::MinValue
$script:PlotStyleCatalogTtlMs = 120000

function Get-PlotStyleCatalogCached {
    param($App)
    if ($null -ne $script:PlotStyleCatalogCache) {
        if (([DateTime]::UtcNow - $script:PlotStyleCatalogCacheAt).TotalMilliseconds -lt $script:PlotStyleCatalogTtlMs) {
            return $script:PlotStyleCatalogCache
        }
    }
    $catalog = Get-PlotStyleCatalog -App $App
    $script:PlotStyleCatalogCache = $catalog
    $script:PlotStyleCatalogCacheAt = [DateTime]::UtcNow
    return $catalog
}

# The -PLOT command is driven through AutoLISP so the drawing's page setup is
# left untouched (the command answers "No" to saving it), which keeps a saved
# drawing unmodified. A prompt mismatch (unknown paper size, a non-file plot
# device, or an answer this AutoCAD build does not ask for) leaves AutoCAD
# waiting for input, so CMDACTIVE is checked and Esc is pressed before the
# error is reported.
function Invoke-PlotLisp {
    param($Document, [string]$Code, [int]$TimeoutMs = 180000, $App = $null)
    $errorText = $null
    $invoke = $null
    try {
        $invoke = Invoke-LispCode -Document $Document -Code $Code -TimeoutMs $TimeoutMs
        $text = [string]$invoke.result
        if ($text.StartsWith('ERR ')) { $errorText = $text.Substring(4).Trim() }
    } catch {
        $errorText = [string]$_.Exception.Message
    }
    if ($null -ne $errorText) {
        try {
            $state = (Com -TimeoutMs 2000 -Block { $Document.GetVariable('CMDACTIVE') }).Value
            if ($null -ne $state -and [int]$state -ne 0) { $null = Invoke-AcadEsc -Presses 2 -App $App }
        } catch { }
        throw $errorText
    }
    return $invoke
}

function Op-File($app, $a) {
    $action = ([string]$a.action).ToLowerInvariant()
    $doc = $null
    switch ($action) {
        'new' {
            $doc = New-AcadDocument -App $app -Template ([string]$a.path)
            # How many documents would lose changes if AutoCAD asked "save?" now.
            # A freshly created empty drawing reports Saved=true, so a clean session
            # gives 0 even though this one was just created.
            $openUnsaved = 0
            try {
                $docCount = [int](Com { $app.Documents.Count }).Value
                for ($i = 0; $i -lt $docCount; $i++) {
                    $candidate = (Com { $app.Documents.Item($i) }).Value
                    $saved = $true
                    try { $saved = [bool](Com { $candidate.Saved }).Value } catch { }
                    if (-not $saved) { $openUnsaved++ }
                }
            } catch { Warn ('counting unsaved drawings failed: ' + $_.Exception.Message) }
            return [ordered]@{ action = 'new'; name = [string](Com { $doc.Name }).Value; openUnsaved = $openUnsaved }
        }
        'open' {
            $path = [string]$a.path
            if (-not $path) { throw 'path is required for open' }
            if (-not (Test-Path -LiteralPath $path)) { throw "file not found: $path" }
            $full = (Resolve-Path -LiteralPath $path).Path
            $dc = [int](Com { $app.Documents.Count }).Value
            for ($i = 0; $i -lt $dc; $i++) {
                $d = (Com { $app.Documents.Item($i) }).Value
                $existing = [string](Com { $d.FullName }).Value
                if ($existing -and $existing.Equals($full, [System.StringComparison]::OrdinalIgnoreCase)) {
                    $app.ActiveDocument = $d
                    return [ordered]@{ action = 'open'; name = [string](Com { $d.Name }).Value; path = $existing; alreadyOpen = $true }
                }
            }
            $before = $dc
            $null = Com { $app.Documents.Open($full) }
            $sw = [System.Diagnostics.Stopwatch]::StartNew()
            $doc = $null
            while ($sw.ElapsedMilliseconds -lt 60000) {
                if ([int](Com { $app.Documents.Count }).Value -gt $before) {
                    $maybe = (Com { $app.ActiveDocument }).Value
                    if ($null -ne $maybe -and $null -ne (Wait-ModelSpace -Document $maybe -TimeoutMs 500)) { $doc = $maybe; break }
                }
                Start-Sleep -Milliseconds 200
            }
            if ($null -eq $doc) { $doc = Get-AcadDocument -App $app }
            return [ordered]@{ action = 'open'; name = [string](Com { $doc.Name }).Value; path = [string](Com { $doc.FullName }).Value }
        }
        'save' {
            $doc = Get-AcadDocument -App $app
            $full = [string](Com { $doc.FullName }).Value
            # v0.45.1 B3.3: Save() overwrites the last on-disk version, so it gets
            # the same fail-closed backup as every other write op. The backup is
            # the version BEFORE this save; the unsaved edits being saved now are
            # not in it. A dedup skip still has a restore point: report the
            # existing snapshot instead of "no backup".
            $backupInfo = $null
            $backupSkipped = ''
            $backupExisting = ''
            if ($full -and $a.backupDir) {
                try { $backupInfo = New-BackupSnapshot -Document $doc -BackupDir ([string]$a.backupDir) }
                catch { throw ('backup failed, write aborted: ' + $_.Exception.Message) }
                if ($null -eq $backupInfo) {
                    if ([System.IO.Path]::GetExtension($full).ToLowerInvariant() -ne '.dwg') {
                        $backupSkipped = 'not-dwg'
                    } else {
                        # Same saved state already has a snapshot -> dedupe; name it.
                        $backupSkipped = 'dedup'
                        try {
                            $item = Get-Item -LiteralPath $full -ErrorAction SilentlyContinue
                            if ($null -ne $item) {
                                $existing = Find-SnapshotMatch -BackupDir ([string]$a.backupDir) -Source $full -SourceSize ([long]$item.Length) -SourceMtimeUtc ([string]$item.LastWriteTimeUtc.Ticks)
                                if ($null -ne $existing) { $backupExisting = [string]$existing.Path }
                            }
                        } catch { $backupExisting = '' }
                    }
                }
            } elseif ($full) {
                $backupSkipped = 'disabled'
            }
            if (-not $full) {
                if (-not $a.path) { throw 'this drawing has never been saved; pass path' }
                if ($a.backupDir) { Warn 'the drawing has never been saved, so there is no file to back up before this save' }
                $null = $doc.SaveAs([string]$a.path)
                return [ordered]@{
                    action = 'save'
                    path = [string](Com { $doc.FullName }).Value
                    backup = $null
                    backupDirty = $null
                    backupSkipped = 'never-saved'
                    backupExisting = ''
                }
            }
            $null = $doc.Save()
            $backupPath = $null
            $backupDirty = $null
            if ($null -ne $backupInfo) {
                $backupPath = [string]$backupInfo.Path
                $backupDirty = [bool]$backupInfo.Dirty
            }
            return [ordered]@{
                action = 'save'
                path = $full
                backup = $backupPath
                backupDirty = $backupDirty
                backupSkipped = $backupSkipped
                backupExisting = $backupExisting
            }
        }
        'save_as' {
            $doc = Get-AcadDocument -App $app
            $path = [string]$a.path
            if (-not $path) { throw 'path is required for save_as' }
            $path = [System.IO.Path]::GetFullPath($path)
            $ext = [System.IO.Path]::GetExtension($path).ToLowerInvariant()
            if ($ext -ne '.dwg' -and $ext -ne '.dxf' -and $ext -ne '.dwt') { throw "unsupported extension $ext (use .dwg or .dxf)" }
            $dir = [System.IO.Path]::GetDirectoryName($path)
            if ($dir -and -not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Force -Path $dir | Out-Null }

            # AutoCAD refuses to save over a drawing that is already open in this
            # session; name that drawing instead of reporting "error saving".
            $selfPath = [string](Com { $doc.FullName }).Value
            $dc = [int](Com { $app.Documents.Count }).Value
            for ($i = 0; $i -lt $dc; $i++) {
                $other = (Com { $app.Documents.Item($i) }).Value
                $otherPath = [string](Com { $other.FullName }).Value
                if ($otherPath -and $otherPath.Equals($path, [System.StringComparison]::OrdinalIgnoreCase) -and -not $otherPath.Equals($selfPath, [System.StringComparison]::OrdinalIgnoreCase)) {
                    $otherName = [string](Com { $other.Name }).Value
                    throw ("'$path' is already open in AutoCAD as '$otherName', so it cannot be overwritten. Close it first (cad_file close with path='$otherPath', discard=true) and retry.")
                }
            }
            if (Test-Path -LiteralPath $path) {
                $item = Get-Item -LiteralPath $path -ErrorAction SilentlyContinue
                if ($null -ne $item -and $item.IsReadOnly) { throw "'$path' is read-only. Clear the read-only attribute and retry." }
            }
            $versionInfo = Get-SaveVersionInfo -Version ([string]$a.version) -Extension $ext
            if ($null -eq $versionInfo.Enum -and $ext -eq '.dxf') {
                $versionInfo = [ordered]@{ Label = '2018'; Enum = 65 }
            }
            try {
                if ($null -ne $versionInfo.Enum) {
                    $null = $doc.SaveAs($path, [int]$versionInfo.Enum)
                } else {
                    $null = $doc.SaveAs($path)
                }
            } catch {
                throw ("could not save '$path': " + $_.Exception.Message + '. If another program has the file open, close it first.')
            }
            $sw = [System.Diagnostics.Stopwatch]::StartNew()
            while ($sw.ElapsedMilliseconds -lt 15000) {
                if ((Test-Path -LiteralPath $path) -and (Get-Item -LiteralPath $path).Length -gt 0) { break }
                Start-Sleep -Milliseconds 200
            }
            $exists = Test-Path -LiteralPath $path
            if (-not $exists) { throw "AutoCAD reported success but wrote no file at $path" }
            $stable = Wait-FileStable -Path $path
            if ($null -eq $stable) { throw "AutoCAD reported success but $path is empty or unreadable" }
            $bytes = [long]$stable.Length
            $fileVersion = ''
            $validDxf = $null
            if ($ext -eq '.dxf') {
                $fileVersion = Read-DxfVersion $path
                $validDxf = Test-DxfComplete $path
                if (-not $validDxf) { Warn ('DXF may be incomplete: no EOF marker found in ' + $path) }
            } else {
                $fileVersion = Read-SavedCadVersion $path
            }
            return [ordered]@{
                action      = 'save_as'
                path        = $path
                exists      = $exists
                bytes       = $bytes
                version     = $versionInfo.Label
                fileVersion = $fileVersion
                validDxf    = $validDxf
            }
        }
        'export_pdf' {
            $path = [string]$a.path
            if (-not $path) { throw 'path is required for export_pdf' }
            $path = [System.IO.Path]::GetFullPath($path)
            if ([System.IO.Path]::GetExtension($path).ToLowerInvariant() -ne '.pdf') { $path = $path + '.pdf' }
            # Validate the parameters before a temporary copy is opened or the plot
            # engine runs; a bad value must fail while the previous deliverable is
            # still on disk. The target path is never deleted up front: the plot is
            # copied over it only after it has been verified (atomic replace below).
            $rotationValue = 0
            if ($null -ne $a.rotation) { $rotationValue = ConvertTo-IntStrict -Value $a.rotation -Label 'rotation' }
            if (@(0, 90, 180, 270) -notcontains $rotationValue) { throw ("rotation must be 0, 90, 180 or 270 (got " + $rotationValue + ")") }
            # A2 overflow controls. autoFitPaper only changes the SHEET (plot one
            # size up, then the host crops the delivered PDF back to the requested
            # page); marginMm is the extra white border kept by that crop (same
            # name and meaning as cad_batch_plot). Both are validated before the
            # temporary plot copy is opened or the plot engine runs.
            $autoFitPaper = $false
            if ($null -ne $a.autoFitPaper) { $autoFitPaper = ConvertTo-BoolStrict -Value $a.autoFitPaper -Label 'autoFitPaper' }
            $marginMm = 0.0
            if ($null -ne $a.marginMm) { $marginMm = ConvertTo-NumberStrict -Value $a.marginMm -Label 'marginMm' }
            if ($marginMm -lt 0 -or $marginMm -gt 20) { throw ('[INVALID_ARGUMENT] marginMm must be between 0 and 20 millimetres (got ' + $marginMm + ').') }
            $dir = [System.IO.Path]::GetDirectoryName($path)
            if ($dir -and -not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Force -Path $dir | Out-Null }
            # The plot is written to a unique temporary name and then copied to the
            # requested path: AutoCAD hands every plotted PDF to the system PDF
            # handler, which can keep the plotted file open (and locked) for the rest
            # of the session. The copy is a fresh file, so the delivered PDF is not
            # locked and re-exporting to the same path keeps working.
            $plotPath = Join-Path $env:TEMP ('dsh-cad-plot-' + [guid]::NewGuid().ToString('N').Substring(0, 10) + '.pdf')
            $staleSw = [System.Diagnostics.Stopwatch]::StartNew()
            try {
                foreach ($stale in @(Get-ChildItem -LiteralPath $env:TEMP -Filter 'dsh-cad-plot-*.pdf' -File -ErrorAction SilentlyContinue)) {
                    if ($stale.LastWriteTime -lt (Get-Date).AddMinutes(-10)) { Remove-Item -LiteralPath $stale.FullName -Force -ErrorAction SilentlyContinue }
                    if ($staleSw.ElapsedMilliseconds -gt 800) { break }
                }
            } catch { }
            # A killed worker can leave the temporary drawing copy behind; sweep
            # the folders this plugin created in %TEMP% (older than 10 minutes) on
            # every export so aborted exports cannot grow without bound.
            $copySweepSw = [System.Diagnostics.Stopwatch]::StartNew()
            try {
                foreach ($staleDir in @(Get-ChildItem -LiteralPath $env:TEMP -Filter 'dsh-cad-export-*' -Directory -ErrorAction SilentlyContinue)) {
                    if ($staleDir.LastWriteTime -lt (Get-Date).AddMinutes(-10)) { Remove-Item -LiteralPath $staleDir.FullName -Recurse -Force -ErrorAction SilentlyContinue }
                    if ($copySweepSw.ElapsedMilliseconds -gt 800) { break }
                }
            } catch { }
            $wantPreviewPng = $false
            if ($null -ne $a.previewPng) { $wantPreviewPng = ConvertTo-BoolStrict -Value $a.previewPng -Label 'previewPng' }
            $previewSize = ''
            if ($null -ne $a.previewSize -and ([string]$a.previewSize).Trim()) { $previewSize = ([string]$a.previewSize).Trim().ToLowerInvariant() }

            $original = Get-AcadDocument -App $app
            $layoutName = [string]$a.layout
            if ($layoutName) {
                # Explicit layout: fail before a temporary copy is opened when the
                # layout does not exist (the copy would fail the same way).
                try { $null = (Com { $original.Layouts.Item($layoutName) }).Value }
                catch { throw ("layout not found: " + $layoutName) }
            } else {
                $layoutName = [string](Com { $original.ActiveLayout.Name }).Value
            }

            # -PLOT leaves the drawing's "saved" flag false on this build even when
            # the page setup changes are discarded (the database keeps the old page
            # setup, but the flag is not restored and Saved is read-only). A saved,
            # unmodified drawing is therefore plotted from a temporary copy: the
            # open drawing is never touched. A drawing with unsaved changes must be
            # plotted in place so the plot shows the on-screen state; it is already
            # marked modified, so plotting adds no new visible change.
            $plotInPlace = $false
            if ($null -ne $a.noCopy) { $plotInPlace = ConvertTo-BoolStrict -Value $a.noCopy -Label 'noCopy' }
            $sourcePath = ''
            try { $sourcePath = [string](Com { $original.FullName }).Value } catch { }
            $wasSaved = $true
            try { $wasSaved = [bool](Com { $original.Saved }).Value } catch { }
            $previousDoc = $null
            try { $previousDoc = $app.ActiveDocument } catch { }
            $doc = $original
            $usedCopy = $false
            $openedByTool = $false
            $copyPath = ''
            $copyDir = ''
            $copyIsTempDir = $false
            if (-not $plotInPlace -and $wasSaved -and $sourcePath -and (Test-Path -LiteralPath $sourcePath)) {
                $sourceDir = ''
                try { $sourceDir = [System.IO.Path]::GetDirectoryName($sourcePath) } catch { }
                $tempDir = Join-Path $env:TEMP ('dsh-cad-export-' + [guid]::NewGuid().ToString('N').Substring(0, 8))
                $candidate = ''
                $candidateDir = ''
                if ($sourceDir) {
                    # Same folder first: relative xrefs/image paths keep resolving.
                    try {
                        $candidate = Join-Path $sourceDir ('dsh-export-' + [guid]::NewGuid().ToString('N').Substring(0, 8) + '.dwg')
                        Copy-Item -LiteralPath $sourcePath -Destination $candidate -Force -ErrorAction Stop
                        $candidateDir = $sourceDir
                    } catch {
                        Warn ('the drawing folder is not writable, so the temporary plot copy goes to TEMP (relative xrefs may not resolve): ' + $_.Exception.Message)
                        $candidate = ''
                    }
                }
                if (-not $candidate) {
                    try {
                        New-Item -ItemType Directory -Force -Path $tempDir | Out-Null
                        $candidate = Join-Path $tempDir ('dsh-export-' + [guid]::NewGuid().ToString('N').Substring(0, 8) + '.dwg')
                        Copy-Item -LiteralPath $sourcePath -Destination $candidate -Force -ErrorAction Stop
                        $candidateDir = $tempDir
                        $copyIsTempDir = $true
                    } catch {
                        Warn ('could not copy the drawing for plotting; plotting the open drawing instead: ' + $_.Exception.Message)
                        $candidate = ''
                        $candidateDir = ''
                    }
                }
                if ($candidate) {
                    $copyPath = $candidate
                    $copyDir = $candidateDir
                    try {
                        $opened = Open-DocumentByPath -App $App -Path $copyPath
                        $doc = $opened.Document
                        $openedByTool = $opened.Opened
                        $usedCopy = $true
                    } catch {
                        Warn ('could not open the temporary plot copy (' + $_.Exception.Message + '); plotting the open drawing instead')
                        try { Remove-Item -LiteralPath $copyPath -Force -ErrorAction SilentlyContinue } catch { }
                        $copyPath = ''
                        $copyDir = ''
                        $doc = $original
                    }
                }
            }

            try {
                if ($usedCopy) { $null = Com { $App.ActiveDocument = $doc } }
                $layout = $null
                try { $layout = (Com { $doc.Layouts.Item($layoutName) }).Value } catch { throw ("layout not found: " + $layoutName) }
                $layoutNative = [string](Com { $layout.Name }).Value
                $isPaperLayout = $layoutNative -ne 'Model'
                $configName = [string]$a.plotConfig
                if (-not $configName) { $configName = 'DWG To PDF.pc3' }

                # An explicit paperSize is plotted as given; otherwise the prompt
                # default (the layout's current page setup media) is accepted. The
                # layout's stored media is still reported back to the caller.
                $paperSize = ''
                if ($null -ne $a.paperSize) { $paperSize = ([string]$a.paperSize).Trim() }
                $usedMedia = $paperSize
                if (-not $usedMedia) { try { $usedMedia = [string](Com { $layout.CanonicalMediaName }).Value } catch { } }

                # -PLOT only knows Portrait/Landscape plus an upside-down flag, so a
                # rotation maps onto those four combinations.
                $paperIsPortrait = $false
                $dims = [regex]::Match($usedMedia, '([0-9]+(?:\.[0-9]+)?)_x_([0-9]+(?:\.[0-9]+)?)')
                if ($dims.Success) { $paperIsPortrait = ([double]$dims.Groups[1].Value -lt [double]$dims.Groups[2].Value) }
                $orientationValue = '_L'
                $upsideDownValue = '_N'
                switch ($rotationValue) {
                    0 { if ($paperIsPortrait) { $orientationValue = '_P' } }
                    90 { $orientationValue = '_P' }
                    180 { $upsideDownValue = '_Y' }
                    270 { $orientationValue = '_P'; $upsideDownValue = '_Y' }
                }

                # Plot area: model space uses Display/Extents/Limits while a
                # paper-space layout offers Layout (the whole sheet) instead of
                # Limits. A layout is always plotted as a sheet, like before.
                $plotArea = 'extents'
                if ($a.plotArea) { $plotArea = ([string]$a.plotArea).Trim().ToLowerInvariant() }
                $areaArg = '_E'
                if ($isPaperLayout) {
                    $plotArea = 'layout'
                    $areaArg = '_L'
                } elseif ($plotArea -eq 'display') {
                    $areaArg = '_D'
                } elseif ($plotArea -eq 'limits') {
                    $areaArg = '_L'
                } elseif ($plotArea -ne 'extents') {
                    throw ("plotArea must be extents, display, limits or layout (got " + $plotArea + ")")
                }

                # Scale: -PLOT takes a custom ratio or Fit. scaleEnum belonged to the
                # retired COM path and cannot be expressed as a command-line answer.
                if ($null -ne $a.scaleEnum) { throw 'scaleEnum is not supported by the command-line plot engine; pass scale (for example "1:1") instead' }
                $scaleText = ''
                if ($a.scale) { $scaleText = ([string]$a.scale).Trim() }
                $scaleArg = '_F'
                $standardScale = 0
                if ($scaleText -and $scaleText.ToLowerInvariant() -ne 'fit') {
                    $scaleText = ($scaleText -replace '\s', '')
                    if ($scaleText -notmatch '^[0-9]+(?:\.[0-9]+)?:[0-9]+(?:\.[0-9]+)?$') {
                        throw ("unrecognised scale '" + $scaleText + "' (use fit or a ratio such as 1:1, 1:2, 2:1)")
                    }
                    $scaleArg = $scaleText
                    $mapped = Get-StandardScaleEnum -Ratio $scaleText
                    if ($null -ne $mapped) { $standardScale = $mapped }
                } else {
                    $scaleText = 'fit'
                }

                # Offset: only model space offers the [Center] keyword; a paper-space
                # layout centres the sheet itself (its prompt has no such option).
                $centerValue = $true
                if ($null -ne $a.center) { $centerValue = ConvertTo-BoolStrict -Value $a.center -Label 'center' }
                $offsetArg = ''
                if (-not $isPaperLayout -and $centerValue) { $offsetArg = '_C' }

                # --- A2 plot-overflow preflight -------------------------------
                # A 1:N -PLOT bigger than the device printable area is clipped
                # SILENTLY (the page keeps the nominal media size), which is N1.
                # Predict it here. Default: hard PLOT_CONTENT_CLIPPED. Escape
                # hatches: autoFitPaper:true (plot one sheet up; the host crops
                # the delivered PDF back) and DSH_AUTO_CAD_PLOT_OVERFLOW=warn
                # (plot the clipped page with a warning).
                $preflight = $null
                $autoFitInfo = $null
                $plotMediaName = $usedMedia
                $orientationMode = 'landscape'
                if ($orientationValue -eq '_P') { $orientationMode = 'portrait' }
                if ($isPaperLayout) {
                    $preflight = New-PlotPreflight -ExtentsWidth $null -ExtentsHeight $null -ScaleText $scaleText -MediaName $usedMedia -Device $configName -Orientation $orientationMode -PaperLayout
                } else {
                    # Extents are read only when the preflight can actually apply
                    # (explicit ratio + measured device + parseable media): the
                    # default export uses `fit`, which never clips, and reading
                    # them needs a temporary layout switch (EXTMIN is per space).
                    $preflight = New-PlotPreflight -ExtentsWidth $null -ExtentsHeight $null -ScaleText $scaleText -MediaName $usedMedia -Device $configName -Orientation $orientationMode
                    if ($preflight.status -eq 'skipped' -and $preflight.reason -eq 'no-extents') {
                        $extents = $null
                        try { $extents = Get-ModelSpaceExtents -Document $doc } catch { $extents = $null }
                        if ($null -ne $extents) {
                            $preflight = New-PlotPreflight -ExtentsWidth ([double]$extents.widthMm) -ExtentsHeight ([double]$extents.heightMm) -ScaleText $scaleText -MediaName $usedMedia -Device $configName -Orientation $orientationMode
                        }
                    }
                    if ($preflight.status -eq 'overflow') {
                        $contentText = ([string][math]::Round([double]$preflight.contentMm[0], 1)) + 'x' + ([string][math]::Round([double]$preflight.contentMm[1], 1)) + ' mm'
                        $printableText = ([string][math]::Round([double]$preflight.printableMm[0], 1)) + 'x' + ([string][math]::Round([double]$preflight.printableMm[1], 1)) + ' mm'
                        $detail = 'the 1:N plot is ' + $contentText + ' (content at scale ' + $scaleText + ') but the printable area of ' + [string]$usedMedia + ' on ' + $configName + ' is only ' + $printableText
                        $overflowWarn = ([string]$env:DSH_AUTO_CAD_PLOT_OVERFLOW).Trim().ToLowerInvariant() -eq 'warn'
                        $fit = $null
                        $requestedPage = $null
                        if ($autoFitPaper) {
                            $requestedPage = Convert-MediaNameToSizeMm -MediaName $usedMedia
                            $family = 'landscape'
                            if ($null -ne $requestedPage -and [double]$requestedPage[1] -gt [double]$requestedPage[0]) { $family = 'portrait' }
                            $fit = Select-PlotFitMedia -ContentWidthMm ([double]$preflight.contentMm[0]) -ContentHeightMm ([double]$preflight.contentMm[1]) -Family $family -Device $configName
                        }
                        if ($null -ne $fit) {
                            if (-not $centerValue) {
                                throw '[INVALID_ARGUMENT] autoFitPaper requires center:true: the host crops the plotted page around its centre, so an off-centre plot cannot be cropped safely. Remove center:false or use autoFitPaper:false.'
                            }
                            # The delivered page is at least the requested page; when the
                            # content is bigger than the requested media (a drawing that
                            # simply does not fit that paper) it grows to the content size
                            # so nothing is lost.
                            $cropWidth = [double]$preflight.contentMm[0]
                            $cropHeight = [double]$preflight.contentMm[1]
                            if ([double]$requestedPage[0] -gt $cropWidth) { $cropWidth = [double]$requestedPage[0] }
                            if ([double]$requestedPage[1] -gt $cropHeight) { $cropHeight = [double]$requestedPage[1] }
                            $plotMediaName = [string]$fit.media
                            $paperSize = $plotMediaName
                            $autoFitInfo = [ordered]@{
                                applied            = $true
                                requestedMedia     = [string]$usedMedia
                                plotMedia          = $plotMediaName
                                requestedPageSizeMm = @([math]::Round([double]$requestedPage[0], 3), [math]::Round([double]$requestedPage[1], 3))
                                plotPageSizeMm     = @([double]$fit.widthMm, [double]$fit.heightMm)
                                cropTargetMm       = @([math]::Round($cropWidth, 3), [math]::Round($cropHeight, 3))
                                marginMm           = [double]$marginMm
                            }
                            $preflight['status'] = 'auto-fit'
                            $preflight['autoFitMedia'] = $plotMediaName
                        } elseif ($autoFitPaper) {
                            throw ('PLOT_CONTENT_CLIPPED: ' + $detail + '; no standard A-series sheet on this device is large enough (AutoCAD does not scale a 1:N plot), so autoFitPaper cannot keep the content complete. Use a smaller scale (scale:"fit" or e.g. "1:2"), pass a bigger paperSize/plotConfig, or export with autoFitPaper:false and accept a clipped page.')
                        } elseif ($overflowWarn) {
                            $preflight['status'] = 'overflow-warned'
                            Warn ('PLOT_CONTENT_CLIPPED: ' + $detail + '; the plot will be clipped at the printable border while the page keeps the nominal media size (allowed by DSH_AUTO_CAD_PLOT_OVERFLOW=warn).')
                        } else {
                            throw ('PLOT_CONTENT_CLIPPED: ' + $detail + '. Use autoFitPaper:true (plot one sheet up and crop back to the requested page), a bigger paperSize, a smaller plot scale (e.g. "fit" or "1:2"), or DSH_AUTO_CAD_PLOT_OVERFLOW=warn to plot the clipped page anyway.')
                        }
                    }
                }

                $savedBefore = $true
                try { $savedBefore = [bool](Com { $doc.Saved }).Value } catch { }

                $escape = {
                    param([string]$Text)
                    return $Text.Replace('\', '\\').Replace('"', '\"')
                }
                $baseArg = & $escape ($plotPath.Substring(0, $plotPath.Length - 4).Replace('\', '/'))
                # The answers come from New-PlotAnswers (one builder for all three
                # plot call sites). Verified prompt sequences on AutoCAD 2026
                # (Chinese UI): model 17 answers, paper-space layout 19, raster 16.
                $plotProfile = 'model'
                if ($isPaperLayout) { $plotProfile = 'paper' }
                $plotToggles = Resolve-PlotToggles -Explicit $a -LayoutSettings (Get-LayoutPlotSettings -Layout $layout) -Profile $plotProfile
                foreach ($plotWarning in @($plotToggles.warnings)) { if ($plotWarning) { Warn ([string]$plotWarning) } }
                if ($plotToggles.styleSheet) {
                    $plotToggles['styleSheet'] = Resolve-PlotStyleTable -Style $plotToggles.styleSheet -Catalog (Get-PlotStyleCatalogCached -App $app)
                }
                $plot = New-PlotAnswers -Profile $plotProfile -Spec ([ordered]@{
                    layout           = $layoutNative
                    device           = $configName
                    media            = $paperSize
                    orientation      = $orientationValue
                    upsideDown       = $upsideDownValue
                    area             = $areaArg
                    scale            = $scaleArg
                    offset           = $offsetArg
                    fileName         = $baseArg
                    plotStyles       = $plotToggles.plotStyles
                    styleSheet       = $plotToggles.styleSheet
                    lineweights      = $plotToggles.lineweights
                    scaleLineweights = $plotToggles.scaleLineweights
                })
                $plotArgText = ($plot.answers | ForEach-Object { '"' + (& $escape $_) + '"' }) -join ' '
                $hintText = & $escape (" (check the layout name, the plot device '" + $configName + "', the paper size '" + $paperSize + "' and the plot style table '" + [string]$plot.styleSheet + "')")

                $code = @"
(setq *dsh-ep-oldf* (getvar "FILEDIA"))
(setq *dsh-ep-oldb* (getvar "BACKGROUNDPLOT"))
(setvar "FILEDIA" 0)
(setvar "BACKGROUNDPLOT" 0)
(setq *dsh-ep-r* (vl-catch-all-apply '(lambda () (command "_.-PLOT" $plotArgText))))
(setvar "FILEDIA" *dsh-ep-oldf*)
(setvar "BACKGROUNDPLOT" *dsh-ep-oldb*)
(cond
  ((vl-catch-all-error-p *dsh-ep-r*) (strcat "ERR " (vl-catch-all-error-message *dsh-ep-r*)))
  ((/= 0 (getvar "CMDACTIVE")) (strcat "ERR the plot command stopped at a prompt: " (getvar "LASTPROMPT") "$hintText"))
  (t "OK"))
"@
                $plotSw = [System.Diagnostics.Stopwatch]::StartNew()
                # Journal FILEDIA/BACKGROUNDPLOT before the LISP sets them to 0:
                # when this call is interrupted they stay 0, so the next cad_* call
                # restores the originals from the journal.
                $plotVarsBefore = Read-PlotVars -Document $doc
                Write-PlotVarJournal -Vars $plotVarsBefore
                try {
                    $null = Invoke-PlotLisp -Document $doc -Code $code -TimeoutMs 180000 -App $app
                } finally {
                    try { $null = Complete-PlotVarJournal -Document $doc -Expected $plotVarsBefore }
                    catch { Warn ('restoring FILEDIA/BACKGROUNDPLOT failed: ' + $_.Exception.Message) }
                }

                $waitSw = [System.Diagnostics.Stopwatch]::StartNew()
                $prevLength = -1
                $stable = 0
                while ($waitSw.ElapsedMilliseconds -lt 60000) {
                    if (Test-Path -LiteralPath $plotPath) {
                        $len = (Get-Item -LiteralPath $plotPath).Length
                        if ($len -gt 0 -and $len -eq $prevLength) {
                            $stable++
                            if ($stable -ge 2) { break }
                        } else { $stable = 0 }
                        $prevLength = $len
                    }
                    Start-Sleep -Milliseconds 250
                }
                if (-not (Test-Path -LiteralPath $plotPath)) { throw ("the plot command finished but no PDF appeared at " + $plotPath + "; check the paper size '" + $paperSize + "' and the layout '" + $layoutNative + "', and that " + $configName + " is installed") }
                $header = ''
                $fs = [System.IO.File]::OpenRead($plotPath)
                try {
                    $buf = New-Object byte[] 4
                    $n = $fs.Read($buf, 0, 4)
                    if ($n -gt 0) { $header = -join ($buf[0..($n - 1)] | ForEach-Object { [char]$_ }) }
                } finally { $fs.Close() }
                if ($header -ne '%PDF') { throw ("the plot wrote " + $plotPath + " but it is not a PDF (use a PDF plot device such as DWG To PDF.pc3)") }
                # Deliver a fresh copy: the plotted file may still be held open by the
                # system PDF handler that AutoCAD hands each plotted PDF to. Copy-Item
                # replaces the target in one step, so a failed copy (for example while
                # the old PDF is open in a viewer) leaves the previous file untouched.
                try { Copy-Item -LiteralPath $plotPath -Destination $path -Force -ErrorAction Stop }
                catch {
                    throw ("cannot overwrite " + $path + ": the file is being used by another process (close the PDF viewer and retry, or export to another path): " + $_.Exception.Message)
                }
                Remove-Item -LiteralPath $plotPath -Force -ErrorAction SilentlyContinue
                $exists = Test-Path -LiteralPath $path
                if (-not $exists) { throw ("the plot succeeded but the PDF could not be saved to " + $path) }
                $bytes = (Get-Item -LiteralPath $path).Length
                if ($bytes -le 0) { throw ("the plot wrote an empty PDF at " + $path) }

                $savedAfter = $true
                try { $savedAfter = [bool](Com { $doc.Saved }).Value } catch { }
                $previewPngPath = $null
                if ($wantPreviewPng) {
                    if ($layoutNative -ne 'Model') {
                        Warn ('preview PNG skipped: the preview supports the Model layout only (layout ' + $layoutNative + ')')
                    } else {
                        $pngPath = [System.IO.Path]::ChangeExtension($path, '.png')
                        $previousLayout = $null
                        try { $previousLayout = (Com { $doc.ActiveLayout }).Value } catch { }
                        try {
                            $null = Com { $doc.ActiveLayout = $layout }
                            $previewArguments = [ordered]@{ path = $pngPath; view = 'extents'; plotWithLineweights = [bool]$plot.lineweights }
                            if ($previewSize) { $previewArguments['size'] = $previewSize }
                            Start-Sleep -Milliseconds 300
                            $preview = Invoke-PreviewWithRetry -App $app -Arguments ([pscustomobject]$previewArguments)
                            $previewPngPath = [string]$preview.path
                        } catch { Warn ('preview PNG failed: ' + $_.Exception.Message) }
                        finally {
                            if ($null -ne $previousLayout) { try { $null = Com { $doc.ActiveLayout = $previousLayout } } catch { } }
                        }
                    }
                }
                $requestedPageSizeMm = Convert-MediaNameToSizeMm -MediaName $usedMedia
                $plotPageSizeMm = Convert-MediaNameToSizeMm -MediaName $plotMediaName
                $result = [ordered]@{
                    action          = 'export_pdf'
                    path            = $path
                    exists          = $exists
                    bytes           = $bytes
                    validPdf        = $true
                    layout          = $layoutNative
                    plotConfig      = $configName
                    # A2/X5: `media` is the media the device was actually asked
                    # for (the bigger sheet when autoFitPaper changed it), and
                    # `mediaRequested` keeps the caller's request. The host
                    # replaces `media` with the value read back from the final
                    # PDF page.
                    media           = $plotMediaName
                    mediaRequested  = $usedMedia
                    requestedPageSizeMm = $requestedPageSizeMm
                    plotPageSizeMm  = $plotPageSizeMm
                    preflight       = $preflight
                    autoFitPaper    = $autoFitInfo
                    standardScale   = $standardScale
                    scale           = $scaleText
                    rotation        = $rotationValue
                    centered        = $centerValue
                    plotArea        = $plotArea
                    engine          = 'command-line'
                    plotWithLineweights = [bool]$plot.lineweights
                    plotWithPlotStyles  = [bool]$plot.plotStyles
                    styleSheet          = [string]$plot.styleSheet
                    plotAnswersVersion  = [int]$plot.version
                    drawingModified = (-not $usedCopy -and $savedBefore -and -not $savedAfter)
                    temporaryCopy   = $usedCopy
                    sourceUntouched = $usedCopy
                    openedByTool    = $openedByTool
                    elapsedMs       = [int]$plotSw.ElapsedMilliseconds
                }
                if ($wantPreviewPng) { $result['previewPng'] = $previewPngPath }
                return $result
            } finally {
                # The temporary plot is always removed, also when the plot or the
                # copy failed: only %TEMP% may be left behind by a killed worker.
                if ($plotPath -and (Test-Path -LiteralPath $plotPath)) {
                    try { Remove-Item -LiteralPath $plotPath -Force -ErrorAction Stop } catch { }
                }
                if ($usedCopy) {
                    try { $null = (Com -TimeoutMs 20000 -Block { $doc.Close($false) }).Value } catch { Warn ('could not close the temporary plot copy: ' + $_.Exception.Message) }
                    if ($null -ne $previousDoc) { try { $null = Com { $App.ActiveDocument = $previousDoc } } catch { } }
                    if ($copyPath) {
                        $closeSw = [System.Diagnostics.Stopwatch]::StartNew()
                        while ($closeSw.ElapsedMilliseconds -lt 8000 -and (Test-Path -LiteralPath $copyPath)) {
                            try { Remove-Item -LiteralPath $copyPath -Force -ErrorAction Stop } catch { Start-Sleep -Milliseconds 250 }
                        }
                        if (Test-Path -LiteralPath $copyPath) {
                            # Name the leftover file: it may sit next to the user's
                            # own drawings and is safe to delete manually.
                            Warn ('could not remove the temporary plot copy ' + $copyPath + '; it is safe to delete it manually')
                        }
                    }
                    if ($copyIsTempDir -and $copyDir -and (Test-Path -LiteralPath $copyDir)) {
                        try { Remove-Item -LiteralPath $copyDir -Recurse -Force -ErrorAction Stop }
                        catch { Warn ('could not remove the temporary plot folder ' + $copyDir + ': ' + $_.Exception.Message) }
                    }
                }
            }
        }
        'export_dxf' {
            $original = Get-AcadDocument -App $app
            $path = [string]$a.path
            if (-not $path) { throw 'path is required for export_dxf' }
            $path = [System.IO.Path]::GetFullPath($path)
            if ([System.IO.Path]::GetExtension($path).ToLowerInvariant() -ne '.dxf') { $path = $path + '.dxf' }
            # Validate the version before any file or document work happens.
            $versionInfo = Get-SaveVersionInfo -Version ([string]$a.version) -Extension '.dxf'
            if ($null -eq $versionInfo.Enum) { $versionInfo = [ordered]@{ Label = '2018'; Enum = 65 } }
            $sourcePath = ''
            try { $sourcePath = [string](Com { $original.FullName }).Value } catch { $sourcePath = '' }
            $sourcePath = $sourcePath.Trim()
            if (-not $sourcePath) {
                throw 'this drawing has never been saved, so there is no DWG to export to DXF; run cad_file action=save (or save_as) first'
            }
            if (-not (Test-Path -LiteralPath $sourcePath -PathType Leaf)) {
                throw ('the drawing file is missing or unreachable: ' + $sourcePath + '; save the drawing again before exporting DXF')
            }
            $drawingModified = $false
            try { $drawingModified = -not [bool](Com { $original.Saved }).Value } catch { }
            if ($drawingModified) {
                Warn ('the drawing has unsaved changes; the exported DXF contains only the last saved version (' + $sourcePath + ')')
            }
            $previousDoc = $null
            try { $previousDoc = $app.ActiveDocument } catch { }
            $dir = [System.IO.Path]::GetDirectoryName($path)
            if ($dir -and -not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Force -Path $dir | Out-Null }
            # Document.SaveAs re-associates the open drawing with the file it writes,
            # so a DXF export must never run on the user's document: the last saved
            # DWG is copied to %TEMP% and SaveAs runs on that copy only. The open
            # drawing is neither modified nor re-pointed at the DXF (H3).
            $tempDir = Join-Path $env:TEMP ('dsh-cad-dxfexport-' + [guid]::NewGuid().ToString('N').Substring(0, 8))
            $tempDwg = ''
            $tempDxf = ''
            $copyDoc = $null
            try {
                New-Item -ItemType Directory -Force -Path $tempDir | Out-Null
                $baseName = [System.IO.Path]::GetFileNameWithoutExtension($sourcePath)
                if (-not $baseName) { $baseName = 'drawing' }
                $tempDwg = Join-Path $tempDir ($baseName + '.dwg')
                $tempDxf = Join-Path $tempDir ($baseName + '.dxf')
                try { Copy-Item -LiteralPath $sourcePath -Destination $tempDwg -Force -ErrorAction Stop }
                catch { throw ('could not copy the drawing for the DXF export (' + $sourcePath + '): ' + $_.Exception.Message) }
                $opened = Open-DocumentByPath -App $app -Path $tempDwg
                # Only a document that really is the temporary copy may be saved and
                # closed here: a fallback to another open document would defeat the
                # whole point of the copy.
                $copyPath = ''
                try { $copyPath = [string](Com { $opened.Document.FullName }).Value } catch { $copyPath = '' }
                if (-not $copyPath -or -not $copyPath.Equals($tempDwg, [System.StringComparison]::OrdinalIgnoreCase)) {
                    throw ('could not open the temporary DXF copy (' + $tempDwg + '); the open drawing was not changed')
                }
                $copyDoc = $opened.Document
                try { $null = (Com { $app.ActiveDocument = $copyDoc }).Value } catch { }
                try { $null = $copyDoc.SaveAs($tempDxf, [int]$versionInfo.Enum) }
                catch { throw ('could not export the DXF: ' + $_.Exception.Message + ' (the open drawing was not changed)') }
                $sw = [System.Diagnostics.Stopwatch]::StartNew()
                while ($sw.ElapsedMilliseconds -lt 15000) {
                    if ((Test-Path -LiteralPath $tempDxf -PathType Leaf) -and (Get-Item -LiteralPath $tempDxf).Length -gt 0) { break }
                    Start-Sleep -Milliseconds 200
                }
                if (-not (Test-Path -LiteralPath $tempDxf -PathType Leaf)) {
                    throw ('AutoCAD wrote no DXF for the temporary copy (' + $tempDxf + '); the open drawing was not changed')
                }
                $tempBytes = (Get-Item -LiteralPath $tempDxf).Length
                if ($tempBytes -le 0) { throw ('AutoCAD wrote an empty DXF (' + $tempDxf + '); the open drawing was not changed') }
                $validDxf = Test-DxfComplete $tempDxf
                # The copy is done with; close it and switch back to the user's
                # drawing before the requested path is touched. Keep the document
                # reference when Close fails so the finally block retries it.
                $copyClosed = $false
                try { $null = (Com -TimeoutMs 20000 -Block { $copyDoc.Close($false) }).Value; $copyClosed = $true } catch { Warn ('could not close the temporary DXF copy: ' + $_.Exception.Message) }
                if ($copyClosed) { $copyDoc = $null }
                if ($null -ne $previousDoc) { try { $null = (Com { $app.ActiveDocument = $previousDoc }).Value } catch { } }
                # Deliver the verified DXF in one step: a locked target fails here and
                # the previous export stays untouched.
                try { Copy-Item -LiteralPath $tempDxf -Destination $path -Force -ErrorAction Stop }
                catch {
                    throw ("cannot overwrite " + $path + ": the file is being used by another process (close the DXF viewer and retry, or export to another path): " + $_.Exception.Message)
                }
                $bytes = (Get-Item -LiteralPath $path).Length
                if ($bytes -le 0) { throw ('the DXF export produced an empty file at ' + $path) }
                $fileVersion = Read-DxfVersion $path
                if (-not $validDxf) { Warn ('DXF may be incomplete: no EOF marker found in ' + $path) }
                return [ordered]@{
                    action            = 'export_dxf'
                    path              = $path
                    bytes             = $bytes
                    version           = $versionInfo.Label
                    fileVersion       = $fileVersion
                    validDxf          = $validDxf
                    temporaryCopy     = $true
                    sourceUntouched   = $true
                    drawingModified   = $drawingModified
                    documentRepointed = $false
                }
            } finally {
                if ($null -ne $copyDoc) {
                    try { $null = (Com -TimeoutMs 20000 -Block { $copyDoc.Close($false) }).Value } catch { Warn ('could not close the temporary DXF copy: ' + $_.Exception.Message) }
                }
                if ($null -ne $previousDoc) { try { $null = (Com { $app.ActiveDocument = $previousDoc }).Value } catch { } }
                if ($tempDir -and (Test-Path -LiteralPath $tempDir)) {
                    # AutoCAD may release the temporary DWG a moment after Close;
                    # retry briefly so a normal export leaves no folder behind.
                    $removeSw = [System.Diagnostics.Stopwatch]::StartNew()
                    while ($removeSw.ElapsedMilliseconds -lt 8000 -and (Test-Path -LiteralPath $tempDir)) {
                        try { Remove-Item -LiteralPath $tempDir -Recurse -Force -ErrorAction Stop } catch { Start-Sleep -Milliseconds 250 }
                    }
                    if (Test-Path -LiteralPath $tempDir) { Warn ('could not remove the temporary DXF folder ' + $tempDir) }
                }
            }
        }
        'close' {
            $discard = $false
            if ($null -ne $a.discard) { $discard = ConvertTo-BoolStrict -Value $a.discard -Label 'discard' }
            $targetPath = [string]$a.path
            $closeAll = $false
            if ($null -ne $a.all) { $closeAll = ConvertTo-BoolStrict -Value $a.all -Label 'all' }

            # Document.Close(SaveChanges): True saves, False discards - the argument is the
            # opposite of this tool's `discard` flag. Discarding is irreversible, so
            # take a copy of the last saved DWG (when the file exists) first.
            $closeOne = {
                param($Document, [string]$Name)
                $backup = $null
                if ($discard -and $a.backupDir) {
                    try { $backup = Backup-Document -Document $Document -BackupDir ([string]$a.backupDir) } catch { throw ('backup failed, write aborted: backup: ' + $_.Exception.Message) }
                }
                $saved = [bool](Com { $Document.Saved }).Value
                if (-not $saved -and -not $discard) {
                    throw "document $Name has unsaved changes; pass discard=true to close it without saving"
                }
                if ($discard) { $null = $Document.Close($false) } else { $null = $Document.Close($true) }
                return [ordered]@{ name = $Name; backup = $backup }
            }

            if ($targetPath) {
                $wanted = [System.IO.Path]::GetFullPath($targetPath)
                # AutoCAD can need a moment to publish a document that another op
                # just opened (the Documents collection is briefly inconsistent
                # right after Open/activate, which showed up as an intermittent
                # "no open drawing matches" failure in the integration test), so
                # retry briefly and list the open drawings in the error.
                $found = $null
                $foundName = ''
                $foundPath = ''
                $openPaths = @()
                for ($attempt = 0; $attempt -lt 10 -and $null -eq $found; $attempt++) {
                    $openPaths = @()
                    $dc = [int](Com { $app.Documents.Count }).Value
                    for ($i = 0; $i -lt $dc; $i++) {
                        $candidate = (Com { $app.Documents.Item($i) }).Value
                        $candidatePath = ''
                        try { $candidatePath = [string](Com { $candidate.FullName }).Value } catch { $candidatePath = '' }
                        $candidateName = ''
                        try { $candidateName = [string](Com { $candidate.Name }).Value } catch { $candidateName = '' }
                        if ($candidatePath) { $openPaths += $candidatePath }
                        if (($candidatePath -and $candidatePath.Equals($wanted, [System.StringComparison]::OrdinalIgnoreCase)) -or ($candidateName -and $candidateName -eq $targetPath)) {
                            $found = $candidate
                            $foundName = $candidateName
                            $foundPath = $candidatePath
                            break
                        }
                    }
                    if ($null -eq $found) { Start-Sleep -Milliseconds 200 }
                }
                if ($null -ne $found) {
                    $result = & $closeOne $found $foundName
                    return [ordered]@{ action = 'close'; name = $foundName; path = $foundPath; discarded = $discard; backup = $result.backup }
                }
                $openText = 'none'
                if ($openPaths.Count -gt 0) { $openText = ($openPaths -join '; ') }
                throw "no open drawing matches '$targetPath' after retrying for 2 s (open drawings: $openText). Use cad_file action=list to see the open drawings."
            }

            if ($closeAll) {
                $activeDoc = Get-AcadDocument -App $app
                $active = [string](Com { $activeDoc.Name }).Value
                $closed = @()
                $backups = @()
                $dc = [int](Com { $app.Documents.Count }).Value
                for ($i = $dc - 1; $i -ge 0; $i--) {
                    if ([int](Com { $app.Documents.Count }).Value -le 1) { break }
                    $candidate = (Com { $app.Documents.Item($i) }).Value
                    $candidateName = [string](Com { $candidate.Name }).Value
                    if ($candidateName -eq $active) { continue }
                    try {
                        $result = & $closeOne $candidate $candidateName
                        $closed += $candidateName
                        if ($result.backup) { $backups += $result.backup }
                    } catch { Warn ("${candidateName}: " + $_.Exception.Message) }
                }
                return [ordered]@{ action = 'close'; closed = $closed; kept = $active; discarded = $discard; backups = $backups }
            }

            $doc = Get-AcadDocument -App $app
            $name = [string](Com { $doc.Name }).Value
            $result = & $closeOne $doc $name
            return [ordered]@{ action = 'close'; name = $name; discarded = $discard; backup = $result.backup }
        }
        'clear' {
            $doc = Get-AcadDocument -App $app
            $save = $false
            if ($null -ne $a.save) { $save = ConvertTo-BoolStrict -Value $a.save -Label 'save' }
            $requestedLayout = 'Model'
            if ($null -ne $a.layout -and ([string]$a.layout).Trim()) { $requestedLayout = ([string]$a.layout).Trim() }
            $layoutObject = $null
            try { $layoutObject = (Com { $doc.Layouts.Item($requestedLayout) }).Value } catch { $layoutObject = $null }
            if ($null -eq $layoutObject) {
                $knownNames = @()
                $layoutCount = [int](Com { $doc.Layouts.Count }).Value
                for ($i = 0; $i -lt $layoutCount; $i++) { $knownNames += [string](Com { $doc.Layouts.Item($i).Name }).Value }
                throw ("layout not found: '" + $requestedLayout + "'; available layouts: " + ($knownNames -join ', '))
            }
            $layoutName = [string](Com { $layoutObject.Name }).Value
            $previousLayout = $null
            try { $previousLayout = $doc.ActiveLayout } catch { }
            $previousSpace = $false
            try { $previousSpace = [bool](Com { $doc.MSpace }).Value } catch { }
            $backup = $null
            try {
                # The block object is read directly: passing it through Com would
                # enumerate it into its entities.
                if ($layoutName -ieq 'Model') {
                    try { $null = Com { $doc.ActiveLayout = $layoutObject } } catch { }
                    Set-ModelSpace -Document $doc -Model $true
                    $space = $doc.ModelSpace
                } else {
                    try { $null = Com { $doc.ActiveLayout = $layoutObject } } catch { }
                    try { $null = Com { $doc.MSpace = $false } } catch { }
                    $space = $doc.PaperSpace
                }
                if ($null -eq $space) { throw ('could not open the ' + $layoutName + ' space') }
                if ($a.backupDir) {
                    try { $backup = Backup-Document -Document $doc -BackupDir ([string]$a.backupDir) }
                    catch { throw ('backup failed, write aborted: backup before clear: ' + $_.Exception.Message) }
                }
                $erased = 0
                $failed = 0
                $entityCount = [int](Com { $space.Count }).Value
                for ($i = $entityCount - 1; $i -ge 0; $i--) {
                    try {
                        $entity = (Com -TimeoutMs 5000 -Block { $space.Item($i) }).Value
                        if ($null -eq $entity) { throw 'the entity did not resolve' }
                        $null = (Com -TimeoutMs 5000 -Block { $entity.Delete() }).Value
                        $erased++
                    } catch {
                        $failed++
                        Warn ('clear: could not delete entity index ' + $i + ' in ' + $layoutName + ': ' + $_.Exception.Message)
                    }
                }
                $remaining = 0
                try { $remaining = [int](Com { $space.Count }).Value } catch { }
                $saved = $false
                $partial = ($failed -gt 0)
                $saveSkipped = ''
                if ($save -and $partial) {
                    # A half-cleared drawing must never be written to disk: report
                    # the surviving entities instead of a save that looks complete.
                    $saveSkipped = ('save skipped: ' + $failed + ' entit(y/ies) could not be deleted, so the file on disk was left unchanged (partial clear)')
                    Warn ('clear: ' + $saveSkipped)
                } elseif ($save) {
                    $full = ''
                    try { $full = [string](Com { $doc.FullName }).Value } catch { }
                    if (-not $full -or -not (Test-Path -LiteralPath $full)) {
                        Warn 'the drawing has never been saved, so the cleared state stays in memory only'
                    } else {
                        try { $null = (Com -TimeoutMs 120000 -Block { $doc.Save() }).Value; $saved = $true }
                        catch { Warn ('saving after clear failed: ' + $_.Exception.Message) }
                    }
                }
                return [ordered]@{
                    action      = 'clear'
                    layout      = $layoutName
                    erased      = $erased
                    failed      = $failed
                    remaining   = $remaining
                    partial     = $partial
                    saved       = $saved
                    saveSkipped = $saveSkipped
                    backup      = $backup
                }
            } finally {
                if ($null -ne $previousLayout) {
                    try { $null = Com { $doc.ActiveLayout = $previousLayout } } catch { }
                }
                Set-ModelSpace -Document $doc -Model ([bool]$previousSpace)
            }
        }
        'list' {
            $docs = @()
            $dc = [int](Com { $app.Documents.Count }).Value
            for ($i = 0; $i -lt $dc; $i++) {
                $d = (Com { $app.Documents.Item($i) }).Value
                $docs += [ordered]@{
                    name  = [string](Com { $d.Name }).Value
                    path  = [string](Com { $d.FullName }).Value
                    saved = [bool](Com { $d.Saved }).Value
                }
            }
            return [ordered]@{ action = 'list'; documents = $docs; count = $docs.Count }
        }
        default { throw "unknown file action: $action (new|open|save|save_as|export_pdf|export_dxf|clear|close|list)" }
    }
}

# ------------------------------------------------------------- value helpers

function Convert-ToIntOrNull([string]$Value) {
    if ($null -eq $Value -or $Value -eq '') { return $null }
    $number = 0
    if ([int]::TryParse($Value, [ref]$number)) { return $number }
    return $null
}

function Convert-ToDoubleOrNull([string]$Value) {
    if ($null -eq $Value -or $Value -eq '') { return $null }
    $number = 0.0
    if ([double]::TryParse($Value, [System.Globalization.NumberStyles]::Float, [System.Globalization.CultureInfo]::InvariantCulture, [ref]$number)) { return $number }
    return $null
}

# v0.51.0 C3: review.lsp column 20 carries a measured TEXT/MTEXT bounding box
# as "xMin,yMin,xMax,yMax". Return four finite doubles in min/max order, or
# $null for an empty/malformed/reversed cell (the host then treats it as no
# measured box and applies its documented fallback).
function Convert-ReviewBbox([string]$Value) {
    if (-not $Value) { return $null }
    $parts = $Value.Split(',')
    if ($parts.Count -ne 4) { return $null }
    $values = New-Object System.Collections.Generic.List[double]
    foreach ($part in $parts) {
        $number = 0.0
        if (-not [double]::TryParse($part, [System.Globalization.NumberStyles]::Float, [System.Globalization.CultureInfo]::InvariantCulture, [ref]$number)) { return $null }
        if ([double]::IsNaN($number) -or [double]::IsInfinity($number)) { return $null }
        $values.Add($number)
    }
    if ($values[2] -lt $values[0] -or $values[3] -lt $values[1]) { return $null }
    return $values.ToArray()
}

# v0.51.0 C3: read append-only columns 19-22 from one review row with bounds
# guards. Kept as a pure helper so the offline suite can exercise 19/20/21/22/23
# column rows (old workers through current review.lsp) without AutoCAD.
function Convert-ReviewAppendedFields([string[]]$Fields) {
    $rotation = $null
    if ($Fields.Count -gt 19) { $rotation = Convert-ToDoubleOrNull $Fields[19] }
    $bbox = $null
    if ($Fields.Count -gt 20 -and $Fields[20]) { $bbox = Convert-ReviewBbox $Fields[20] }
    $startAngle = $null
    if ($Fields.Count -gt 21) { $startAngle = Convert-ToDoubleOrNull $Fields[21] }
    $endAngle = $null
    if ($Fields.Count -gt 22) { $endAngle = Convert-ToDoubleOrNull $Fields[22] }
    return [ordered]@{
        rotation   = $rotation
        bbox       = $bbox
        startAngle = $startAngle
        endAngle   = $endAngle
    }
}

# --------------------------------------------------------------- PNG preview
# PublishToWeb PNG.pc3 ships with the raster plotter, so a preview needs no
# external tool. The layout's previous plot device and media are restored after
# the plot; only the PNG file is new.

function Format-PlotNumber([double]$Value) {
    return $Value.ToString('R', [System.Globalization.CultureInfo]::InvariantCulture)
}

# v0.51.0 C1: the one parser for cad_preview's optional window. Returns $null
# when the caller did not pass one; otherwise the four doubles plus the two
# "x,y" strings -PLOT's _W prompt expects (lower-left, then upper-right).
function ConvertTo-PreviewWindow {
    param($Value)
    if ($null -eq $Value) { return $null }
    if (-not ($Value -is [System.Collections.IList]) -or ($Value -is [string])) {
        throw '[INVALID_ARGUMENT] window must be [x0,y0,x1,y1].'
    }
    $raw = @($Value)
    if ($raw.Count -ne 4) { throw '[INVALID_ARGUMENT] window must be [x0,y0,x1,y1].' }
    $values = @()
    for ($index = 0; $index -lt 4; $index++) {
        try { $values += [double](ConvertTo-NumberStrict -Value $raw[$index] -Label ('window[' + $index + ']')) }
        catch { throw ('[INVALID_ARGUMENT] ' + $_.Exception.Message) }
    }
    if (-not ($values[2] -gt $values[0] -and $values[3] -gt $values[1])) {
        throw '[INVALID_ARGUMENT] window requires x1>x0 and y1>y0.'
    }
    $lowerLeft = (Format-PlotNumber -Value $values[0]) + ',' + (Format-PlotNumber -Value $values[1])
    $upperRight = (Format-PlotNumber -Value $values[2]) + ',' + (Format-PlotNumber -Value $values[3])
    return [ordered]@{ values = $values; points = @($lowerLeft, $upperRight) }
}

function Op-Preview {
    param($App, $a)
    $doc = Get-AcadDocument -App $App
    $path = [string]$a.path
    if (-not $path) { throw 'path is required for preview' }
    $full = [System.IO.Path]::GetFullPath($path)
    if ([System.IO.Path]::GetExtension($full).ToLowerInvariant() -ne '.png') { $full = $full + '.png' }
    $dir = [System.IO.Path]::GetDirectoryName($full)
    if ($dir -and -not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Force -Path $dir | Out-Null }
    # The plot writes a unique temporary PNG first; the requested path is replaced
    # only after the PNG header and the size were verified, so a failed preview can
    # never delete the previous image (no early Remove-Item of the target).
    $plotBase = Join-Path $env:TEMP ('dsh-cad-preview-' + [guid]::NewGuid().ToString('N').Substring(0, 10))
    $plotPath = $plotBase + '.png'

    # Refuse to run while AutoCAD sits at a prompt: SendCommand and every other
    # COM call are rejected in that state. A print/publish job message box blocks
    # the same way, so name that possibility in the error.
    $active = $null
    try { $active = (Com -TimeoutMs 4000 -Block { $doc.GetVariable('CMDACTIVE') }).Value }
    catch { throw 'AutoCAD is not accepting automation calls right now (it is probably sitting at a command prompt or showing a dialog, for example a print/publish job message box). Call cad_connect with recover=true, then retry.' }
    if ([int]$active -ne 0) {
        throw ("AutoCAD is busy with an active command (CMDACTIVE={0}); a running print/publish job can also cause this. Call cad_connect with recover=true, then retry." -f [int]$active)
    }

    $layoutName = [string]$a.layout
    if (-not $layoutName) { $layoutName = [string](Com { $doc.ActiveLayout.Name }).Value }
    try { $null = (Com { $doc.Layouts.Item($layoutName) }).Value }
    catch { throw ("layout not found: '" + $layoutName + "' (use cad_file action=list or cad_status to see the layouts)") }
    # The -PLOT prompt sequence is only verified for model space; plotting a paper
    # layout through it changes the prompt order and can leave the drawing dirty.
    if ($layoutName -ne 'Model') {
        throw ("preview only supports the Model layout in this version (requested '$layoutName'). Switch AutoCAD to the Model layout and retry, or use cad_file export_pdf for a paper-space layout.")
    }

    $view = 'extents'
    if ($a.view) { $view = ([string]$a.view).ToLowerInvariant() }
    $areaFlag = '_E'
    if ($view -eq 'display') { $areaFlag = '_D' }
    elseif ($view -eq 'limits') { $areaFlag = '_L' }
    elseif ($view -ne 'extents') { throw "unknown preview view '$view' (use extents|display|limits)" }
    $windowInfo = ConvertTo-PreviewWindow -Value $a.window
    $requestedWindowMode = ''
    if ($null -ne $windowInfo) {
        if ($view -ne 'extents') {
            throw '[INVALID_ARGUMENT] window only works with view="extents".'
        }
        if ($null -ne $a.windowMode -and ([string]$a.windowMode).Trim()) {
            $requestedWindowMode = ([string]$a.windowMode).Trim().ToLowerInvariant()
            if (@('worker-window', 'pixel-crop') -notcontains $requestedWindowMode) {
                throw '[INVALID_ARGUMENT] windowMode must be worker-window or pixel-crop.'
            }
        } else {
            # A direct worker caller that passes window means the real _W path.
            $requestedWindowMode = 'worker-window'
        }
    }
    $rotation = 0
    if ($null -ne $a.rotation) { $rotation = ConvertTo-IntStrict -Value $a.rotation -Label 'rotation' }
    if ($null -ne $windowInfo -and $rotation -ne 0) {
        throw '[INVALID_ARGUMENT] window only supports rotation=0.'
    }

    # v0.51.0 C1: refresh:true means a real regeneration BEFORE EXTMIN/EXTMAX are
    # read, so the fresh extents drive window validation, automatic size choice
    # and the mapping returned to the host. Non-refresh keeps the old behaviour.
    $refresh = ($null -ne $a.refresh -and [bool]$a.refresh)
    if ($refresh) {
        try { $null = (Com -TimeoutMs 30000 -Block { $doc.Regen(0) }).Value }
        catch { throw ('PREVIEW_REFRESH_FAILED: AutoCAD Regen failed before reading extents: ' + $_.Exception.Message) }
    }

    # Model-space extents decide the automatic preview size and are handed back to
    # the caller. extentsAt is stamped when this read completes; display/limits
    # may continue without extents (their extentsAt is null).
    $previewExtents = $null
    $extentsAt = $null
    try {
        $extentsInfo = Get-DocumentExtents -Document $doc
        $extentsAt = [DateTime]::UtcNow.ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'", [System.Globalization.CultureInfo]::InvariantCulture)
        $previewExtents = [ordered]@{
            min      = @([double]$extentsInfo.min[0], [double]$extentsInfo.min[1])
            max      = @([double]$extentsInfo.max[0], [double]$extentsInfo.max[1])
            widthMm  = [math]::Round([double]$extentsInfo.widthMm, 3)
            heightMm = [math]::Round([double]$extentsInfo.heightMm, 3)
        }
    } catch {
        $previewExtents = $null
        $extentsAt = $null
        Warn ('preview extents: ' + $_.Exception.Message)
    }
    if ($view -eq 'extents' -and $null -eq $previewExtents) {
        $script:PreviewErrorDetails = [ordered]@{ kind = 'no-extents' }
        throw 'PREVIEW_NO_EXTENTS: the drawing has no usable model-space extents (empty drawing or no geometry). Add geometry in model space or confirm the target drawing/layout, then retry.'
    }
    if ($null -ne $windowInfo) {
        $windowValues = $windowInfo.values
        $extMin = $previewExtents.min
        $extMax = $previewExtents.max
        # v0.51.0 C5 (review C5-L01): 1e-6 mm tolerance plus the same 1e-9 slack
        # used by the host helper, so a mathematically exact boundary stays inside.
        $windowTolerance = 1e-6 + 1e-9
        $outside = ($windowValues[0] -lt ([double]$extMin[0] - $windowTolerance)) -or
            ($windowValues[1] -lt ([double]$extMin[1] - $windowTolerance)) -or
            ($windowValues[2] -gt ([double]$extMax[0] + $windowTolerance)) -or
            ($windowValues[3] -gt ([double]$extMax[1] + $windowTolerance))
        if ($outside) {
            $windowTextParts = @()
            foreach ($entry in $windowValues) { $windowTextParts += (Format-PlotNumber -Value ([double]$entry)) }
            $extentText = 'min[' + (Format-PlotNumber -Value ([double]$extMin[0])) + ',' + (Format-PlotNumber -Value ([double]$extMin[1])) + '] max[' + (Format-PlotNumber -Value ([double]$extMax[0])) + ',' + (Format-PlotNumber -Value ([double]$extMax[1])) + ']'
            $script:PreviewErrorDetails = [ordered]@{
                kind     = 'window-outside-extents'
                window   = @($windowValues)
                extents  = $previewExtents
            }
            throw ('PREVIEW_WINDOW_OUTSIDE_EXTENTS: window=[' + ($windowTextParts -join ',') + ']; extents=' + $extentText + '; the window is not fully inside the current extents (tolerance 1e-6 mm).')
        }
    }

    $sizeMap = @{
        'preview'  = 'Sun_Hi-Res_(1600.00_x_1280.00_Pixels)'
        'standard' = 'Sun_Hi-Res_(1600.00_x_1280.00_Pixels)'
        'hd'       = 'HD_(1280.00_x_1080.00_Pixels)'
        'fhd'      = 'FHD_(1920.00_x_1080.00_Pixels)'
        'qhd'      = 'QHD_(2560.00_x_1440.00_Pixels)'
        '4k'       = '4K_UHD_(3840.00_x_2160.00_Pixels)'
        '8k'       = '8K_UHD_(7680.00_x_4320.00_Pixels)'
    }
    $media = [string]$a.media
    $size = 'custom'
    if (-not $media) {
        $size = 'auto'
        if ($null -ne $a.size -and ([string]$a.size).Trim()) { $size = ([string]$a.size).Trim().ToLowerInvariant() }
        if ($size -eq 'auto') {
            # Pick by the longest model-space edge: small sheets stay cheap, large
            # sheets get enough pixels to stay readable.
            $longest = 0.0
            if ($null -ne $previewExtents) { $longest = [math]::Max([double]$previewExtents.widthMm, [double]$previewExtents.heightMm) }
            if ($longest -gt 0 -and $longest -le 320.0) { $size = 'hd' }
            elseif ($longest -gt 0 -and $longest -le 500.0) { $size = 'fhd' }
            elseif ($longest -gt 0) { $size = '4k' }
            else { $size = 'preview' }
        }
        if ($sizeMap.ContainsKey($size)) { $media = $sizeMap[$size] }
        else { throw "unknown preview size '$size' (use auto|preview|hd|fhd|qhd|4k|8k, or pass media)" }
    } else {
        # Explicit media: report the matching preset name when one matches.
        foreach ($key in $sizeMap.Keys) { if ($sizeMap[$key] -eq $media) { $size = $key; break } }
    }
    $orientation = '_L'
    $upsideDown = '_N'
    switch ($rotation) {
        0 { $orientation = '_L'; $upsideDown = '_N' }
        90 { $orientation = '_P'; $upsideDown = '_N' }
        180 { $orientation = '_L'; $upsideDown = '_Y' }
        270 { $orientation = '_P'; $upsideDown = '_Y' }
        default { throw "rotation must be 0, 90, 180 or 270 (got $rotation)" }
    }

    $wasSaved = $true
    try { $wasSaved = [bool](Com { $doc.Saved }).Value } catch { }

    # The command line is driven through the -PLOT command instead of changing
    # the layout's plot properties: answering "No" to saving the page setup
    # leaves the drawing's database untouched, so a preview of a saved drawing
    # does not mark it as modified (a COM PlotToFile would).
    $escape = {
        param([string]$Text)
        return $Text.Replace('\', '\\').Replace('"', '\"')
    }
    # The raster preview answers come from the same builder as the PDF exports
    # (raster profile: no paper-units question). P10: the plot-with-lineweights
    # answer used to be a hard-coded "_N", which is why 0.25 mm lines vanished
    # from the preview thumbnail.
    $previewLayout = $null
    try { $previewLayout = (Com { $doc.Layouts.Item($layoutName) }).Value } catch { $previewLayout = $null }
    $previewToggles = Resolve-PlotToggles -Explicit $a -LayoutSettings (Get-LayoutPlotSettings -Layout $previewLayout) -Profile 'raster'
    foreach ($plotWarning in @($previewToggles.warnings)) { if ($plotWarning) { Warn ([string]$plotWarning) } }
    $plotArea = $areaFlag
    $areaPoints = @()
    if ($null -ne $windowInfo -and $requestedWindowMode -eq 'worker-window') {
        # v0.51.0 C1 true-window path: -PLOT's Window area takes the lower-left
        # and upper-right corners directly, so the PNG itself only contains the
        # requested window. pixel-crop deliberately keeps the extents area and
        # lets the host crop it.
        $plotArea = '_W'
        $areaPoints = @($windowInfo.points[0], $windowInfo.points[1])
    }
    $previewPlot = New-PlotAnswers -Profile 'raster' -Spec ([ordered]@{
        layout           = $layoutName
        device           = 'PublishToWeb PNG.pc3'
        media            = $media
        orientation      = $orientation
        upsideDown       = $upsideDown
        area             = $plotArea
        areaPoints       = $areaPoints
        scale            = '_F'
        offset           = '_C'
        fileName         = $plotBase.Replace('\', '/')
        plotStyles       = $previewToggles.plotStyles
        styleSheet       = $previewToggles.styleSheet
        lineweights      = $previewToggles.lineweights
        scaleLineweights = $previewToggles.scaleLineweights
    })
    $previewArgText = ($previewPlot.answers | ForEach-Object { '"' + (& $escape $_) + '"' }) -join ' '

    # Journal FILEDIA/BACKGROUNDPLOT before the LISP lowers them; an interrupted
    # plot leaves them at 0 and the next cad_* call restores them.
    $plotVarsBefore = Read-PlotVars -Document $doc
    Write-PlotVarJournal -Vars $plotVarsBefore
    $ucsWorldEnter = ''
    $ucsWorldLeave = ''
    if ($null -ne $windowInfo -and $requestedWindowMode -eq 'worker-window') {
        # -PLOT's _W corners are interpreted in the current UCS, while the host
        # window is always WCS (same system as extents and scale/origin). Switch
        # to World only around the plot command and restore the previous UCS
        # right afterwards, so plotting never depends on or changes the user's
        # current UCS. (The '#' prefix is not accepted by this prompt; verified
        # on AutoCAD 2026 with a translated + rotated UCS.)
        $ucsWorldEnter = '(command "_.UCS" "_World")'
        $ucsWorldLeave = '(command "_.UCS" "_Previous")'
    }
    try {
    $code = @"
(setq *dsh-p-oldf* (getvar "FILEDIA"))
(setq *dsh-p-oldb* (getvar "BACKGROUNDPLOT"))
(setvar "FILEDIA" 0)
(setvar "BACKGROUNDPLOT" 0)
$ucsWorldEnter
(setq *dsh-p-r* (vl-catch-all-apply '(lambda () (command "_.-PLOT" $previewArgText))))
$ucsWorldLeave
(setvar "FILEDIA" *dsh-p-oldf*)
(setvar "BACKGROUNDPLOT" *dsh-p-oldb*)
(if (vl-catch-all-error-p *dsh-p-r*) (strcat "ERR " (vl-catch-all-error-message *dsh-p-r*)) "OK")
"@

    # "already processing a print or publish job" dialogs are localized; match both
    # English and Chinese wording (the Chinese characters are written as \u escapes
    # because this file stays ASCII).
    $printJobPattern = '(?i)(already\s+processing|print\s+job|\u5df2\u7ecf\u5728\u5904\u7406|\u6253\u5370|\u53d1\u5e03)'
    $sw = [System.Diagnostics.Stopwatch]::StartNew()
    $attempt = 0
    $plotError = $null
    while ($true) {
        $attempt += 1
        $plotError = $null
        # A previous attempt may have left a partial file behind; start clean so the
        # stability poll cannot mistake it for this attempt's output.
        if (Test-Path -LiteralPath $plotPath) { Remove-Item -LiteralPath $plotPath -Force -ErrorAction SilentlyContinue }
        try {
            $invoke = Invoke-LispCode -Document $doc -Code $code -TimeoutMs 90000
            if ($invoke.result -and $invoke.result.StartsWith('ERR ')) {
                $detail = $invoke.result.Substring(4).Trim()
                if ($detail -match $printJobPattern) {
                    throw ('AutoCAD is still processing a print/publish job (' + $detail + '). Wait until that job finishes, then retry the preview.')
                }
                throw ('the command-line plot failed: ' + $detail)
            }
        } catch {
            $plotError = $_.Exception
            # Never leave a dialog or a prompt behind: press Esc, and Enter as well
            # when the failure looks like the "already processing" message box.
            $message = [string]$_.Exception.Message
            $wasPrintJob = ($message -match $printJobPattern)
            $busy = $false
            try {
                $state = (Com -TimeoutMs 2000 -Block { $doc.GetVariable('CMDACTIVE') }).Value
                if ($null -ne $state -and [int]$state -ne 0) { $busy = $true }
            } catch { $busy = $true }
            if ($wasPrintJob -or $busy) { $null = Invoke-AcadEsc -Presses 2 -Enter -App $App }
            throw
        }

        # BACKGROUNDPLOT=0 makes the plot synchronous, so the file is normally
        # complete already; poll briefly for slow disks or a delayed flush.
        $prevLength = -1
        $stable = 0
        $attemptSw = [System.Diagnostics.Stopwatch]::StartNew()
        while ($attemptSw.ElapsedMilliseconds -lt 60000) {
            if (Test-Path -LiteralPath $plotPath) {
                $len = (Get-Item -LiteralPath $plotPath).Length
                if ($len -gt 0 -and $len -eq $prevLength) {
                    $stable++
                    if ($stable -ge 2) { break }
                } else { $stable = 0 }
                $prevLength = $len
            }
            Start-Sleep -Milliseconds 250
        }
        if (Test-Path -LiteralPath $plotPath) { break }
        # A raster plot started right after another plot job can be swallowed while
        # AutoCAD is still winding the previous job down; wait and try once more.
        if ($attempt -ge 2) { break }
        Start-Sleep -Milliseconds 1200
    }
    if (-not (Test-Path -LiteralPath $plotPath)) {
        if ($null -ne $plotError) { throw $plotError }
        throw ("the command-line plot produced no PNG at '$full'. Check that PublishToWeb PNG.pc3 and media '$media' exist on this machine; try another size or pass media explicitly. If AutoCAD shows a print/publish dialog, close it and retry.")
    }
    $bytes = (Get-Item -LiteralPath $plotPath).Length
    $width = 0
    $height = 0
    $valid = $false
    $fs = [System.IO.File]::OpenRead($plotPath)
    try {
        $buf = New-Object byte[] 26
        $read = $fs.Read($buf, 0, 26)
        if ($read -ge 8 -and $buf[0] -eq 0x89 -and $buf[1] -eq 0x50 -and $buf[2] -eq 0x4E -and $buf[3] -eq 0x47) { $valid = $true }
        if ($valid -and $read -ge 24) {
            $width = ([int]$buf[16] -shl 24) -bor ([int]$buf[17] -shl 16) -bor ([int]$buf[18] -shl 8) -bor [int]$buf[19]
            $height = ([int]$buf[20] -shl 24) -bor ([int]$buf[21] -shl 16) -bor ([int]$buf[22] -shl 8) -bor [int]$buf[23]
        }
    } finally { $fs.Close() }
    if (-not $valid) { throw "the plot wrote a file but it is not a valid PNG: $plotPath" }
    # Only a verified PNG replaces the requested path, and it replaces it in one
    # step: a locked target fails here and the previous preview stays untouched.
    try { Copy-Item -LiteralPath $plotPath -Destination $full -Force -ErrorAction Stop }
    catch {
        throw ("cannot overwrite " + $full + ": the file is being used by another process (close the image viewer and retry, or use another path): " + $_.Exception.Message)
    }
    $bytes = (Get-Item -LiteralPath $full).Length
    if ($bytes -le 0) { throw ("the plot produced an empty PNG at " + $full) }

    $modified = $false
    try {
        $nowSaved = [bool](Com { $doc.Saved }).Value
        $modified = $wasSaved -and -not $nowSaved
    } catch { }
    if ($modified) { Warn 'the preview was produced, but AutoCAD now reports the drawing as modified; check the plot settings before closing it.' }

    $result = [ordered]@{
        path            = $full
        bytes           = $bytes
        width           = $width
        height          = $height
        validPng        = $valid
        media           = $media
        size            = $size
        extents         = $previewExtents
        extentsAt       = $extentsAt
        layout          = $layoutName
        view            = $view
        rotation        = $rotation
        plotWithLineweights = [bool]$previewPlot.lineweights
        plotWithPlotStyles  = [bool]$previewPlot.plotStyles
        styleSheet          = [string]$previewPlot.styleSheet
        plotAnswersVersion  = [int]$previewPlot.version
        drawingModified = $modified
        elapsedMs       = [int]$sw.ElapsedMilliseconds
    }
    if ($null -ne $windowInfo) {
        $result['windowMode'] = $requestedWindowMode
        $result['window'] = @($windowInfo.values)
    }
    return $result
    } finally {
        # The plot LISP restores the variables itself; verify and repair them when
        # this attempt was interrupted (the journal stays for the next call when
        # AutoCAD is still too busy to accept a SetVariable).
        try { $null = Complete-PlotVarJournal -Document $doc -Expected $plotVarsBefore }
        catch { }
        # The temporary plot is always removed, also when the plot failed or the
        # copy was refused because the target is locked; only a killed worker may
        # leave a %TEMP% file behind.
        if ($plotPath -and (Test-Path -LiteralPath $plotPath)) {
            try { Remove-Item -LiteralPath $plotPath -Force -ErrorAction Stop } catch { }
        }
    }
}

# A raster plot started immediately after another plot job can be swallowed while
# AutoCAD is still winding the previous job down, so previews are retried once.
function Invoke-PreviewWithRetry {
    param($App, $Arguments, [int]$Attempts = 2, [int]$DelayMs = 900)
    $attempt = 0
    while ($true) {
        $attempt += 1
        try { return (Op-Preview -App $App -a $Arguments) }
        catch {
            if ($attempt -ge $Attempts) { throw }
            Start-Sleep -Milliseconds $DelayMs
        }
    }
}

# ------------------------------------------------------------------ editing

function Get-EditTargetEntities {
    param($Document, $a)
    $layoutName = [string]$a.layout
    $space = Get-SpaceForQuery -Document $Document -Layout $layoutName
    $limit = 500
    if ($null -ne $a.filter -and $null -ne $a.filter.limit) { $limit = ConvertTo-IntStrict -Value $a.filter.limit -Label 'filter.limit' }
    if ($limit -lt 1) { $limit = 1 }
    if ($limit -gt 2000) { $limit = 2000 }
    $handles = New-Object System.Collections.Generic.List[string]
    $duplicates = 0
    if ($a.handles) {
        # Handles are hexadecimal and case-insensitive: the same entity listed
        # twice (or as "1a"/"1A") used to run move/copy/scale twice on it.
        $seenHandles = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::OrdinalIgnoreCase)
        foreach ($value in @($a.handles)) {
            $text = ([string]$value).Trim()
            if (-not $text) { continue }
            if (-not $seenHandles.Add($text)) { $duplicates += 1; continue }
            $handles.Add($text)
        }
        if ($handles.Count -gt 2000) { throw ("too many explicit handles ({0}); split the edit into smaller batches" -f $handles.Count) }
        if ($handles.Count -eq 0) { throw 'handles was empty' }
        return [pscustomobject]@{ Handles = $handles.ToArray(); Matched = $handles.Count; Source = 'handles'; Duplicates = $duplicates }
    }
    if ($null -eq $a.filter) { throw 'pass either handles or filter' }
    $wantedLayer = [string]$a.filter.layer
    $wantedType = [string]$a.filter.type
    $dumpLayout = 'Model'
    if ($layoutName -and $layoutName -ine 'Model') { $dumpLayout = $layoutName }
    $dump = Get-EntityDump -Document $Document -Layout $dumpLayout
    $matched = 0
    foreach ($row in $dump.Rows) {
        # Attribute rows are not entities; a filter must never select them (K3).
        if ([string]$row[29] -eq '1') { continue }
        if ($wantedLayer -and [string]$row[2] -ne $wantedLayer) { continue }
        if ($wantedType) {
            $objectName = [string]$row[27]
            if (-not (Match-Type -ObjectName $objectName -Wanted $wantedType)) { continue }
        }
        $matched++
        if ($handles.Count -lt $limit) { $handles.Add([string]$row[1]) }
    }
    if ($matched -gt $limit) {
        throw ("the filter matches {0} entities but the limit is {1}; narrow layer/type or pass explicit handles" -f $matched, $limit)
    }
    if ($handles.Count -eq 0) { throw 'no entity matched the filter (check layer name and type)' }
    return [pscustomobject]@{ Handles = $handles.ToArray(); Matched = $handles.Count; Source = 'filter'; Duplicates = 0 }
}

function Set-EditColor {
    param($Entity, [object]$Value)
    if ($null -eq $Value) { return }
    if ($Value -is [string]) {
        $key = $Value.Trim().ToUpperInvariant()
        if ($key -eq 'BYLAYER') { $Entity.color = 256; return }
        if ($key -eq 'BYBLOCK') { $Entity.color = 0; return }
        throw ("color must be 'ByLayer', 'ByBlock' or an ACI number 0-256 (got '" + $Value + "')")
    }
    $colorValue = ConvertTo-IntStrict -Value $Value -Label 'color' -Min 0 -Max 256
    $Entity.color = $colorValue
}

# Properties accepted by cad_edit action=set. An unknown key is rejected instead
# of being silently dropped (the old code let a typo look like a successful edit).
$script:EditPropertyNames = @('layer', 'layerColor', 'color', 'linetype', 'lineweight', 'text', 'height', 'rotation')

# Editable properties that only some AutoCAD entity types expose. Reading a
# missing COM property returns $null instead of throwing, so "text on a LINE"
# used to look like a successful edit (P4 W4). Check the object name first.
$script:EditPropertyTypeSupport = @{
    'text'     = @('AcDbText', 'AcDbMText', 'AcDbAttribute', 'AcDbAttributeDefinition')
    'height'   = @('AcDbText', 'AcDbMText', 'AcDbAttribute', 'AcDbAttributeDefinition')
    'rotation' = @('AcDbText', 'AcDbMText', 'AcDbAttribute', 'AcDbAttributeDefinition', 'AcDbBlockReference')
}

# Reads one of the editable properties; a property the entity does not support
# (text on a LINE, height on an INSERT, ...) throws here, BEFORE any write.
function Get-EditPropertyValue {
    param($Entity, [string]$Name)
    if ($script:EditPropertyTypeSupport.ContainsKey($Name)) {
        $objectName = ''
        try { $objectName = [string]$Entity.ObjectName } catch { $objectName = '' }
        if ($script:EditPropertyTypeSupport[$Name] -notcontains $objectName) {
            throw ('the entity does not support the property ' + $Name + ' (' + $objectName + ' has no such property)')
        }
    }
    try {
        switch ($Name) {
            'layer' { return [string]$Entity.Layer }
            'color' { return [int]$Entity.color }
            'linetype' { return [string]$Entity.Linetype }
            'lineweight' { return [int]$Entity.Lineweight }
            'text' { return [string]$Entity.TextString }
            'height' { return [double]$Entity.Height }
            'rotation' { return [double]$Entity.Rotation }
        }
    } catch {
        throw ('the entity does not support the property ' + $Name + ' (' + $_.Exception.Message + ')')
    }
    return $null
}

function Apply-EditProperties {
    param($Entity, $Props, $Document)
    $changed = New-Object System.Collections.Generic.List[string]
    if ($null -eq $Props) { return $changed.ToArray() }
    # Every value is parsed and every original is read back BEFORE the first
    # write: a property this entity does not support must fail without leaving a
    # half-edited entity behind.
    $layerName = ''
    if ($null -ne $Props.layer -and ([string]$Props.layer).Trim()) { $layerName = [string]$Props.layer }
    $layerColor = $null
    if ($null -ne $Props.layerColor) { $layerColor = ConvertTo-IntStrict -Value $Props.layerColor -Label 'props.layerColor' -Min 1 -Max 255 }
    $colorValue = $null
    if ($null -ne $Props.color) {
        if ($Props.color -is [string]) {
            $key = ([string]$Props.color).Trim().ToUpperInvariant()
            if ($key -eq 'BYLAYER') { $colorValue = 256 }
            elseif ($key -eq 'BYBLOCK') { $colorValue = 0 }
            else { throw ("color must be 'ByLayer', 'ByBlock' or an ACI number 0-256 (got '" + [string]$Props.color + "')") }
        } else {
            $colorValue = ConvertTo-IntStrict -Value $Props.color -Label 'props.color' -Min 0 -Max 256
        }
    }
    $linetypeName = ''
    if ($null -ne $Props.linetype -and ([string]$Props.linetype).Trim()) { $linetypeName = [string]$Props.linetype }
    $lineweightValue = $null
    if ($null -ne $Props.lineweight) { $lineweightValue = ConvertTo-LineweightStrict -Value $Props.lineweight -Label 'props.lineweight' }
    $textValue = $null
    if ($null -ne $Props.text) { $textValue = [string]$Props.text }
    $heightValue = $null
    if ($null -ne $Props.height) {
        $heightValue = ConvertTo-NumberStrict -Value $Props.height -Label 'props.height'
        if ($heightValue -le 0) { throw 'props.height must be greater than 0' }
    }
    $rotationValue = $null
    if ($null -ne $Props.rotation) { $rotationValue = ConvertTo-NumberStrict -Value $Props.rotation -Label 'props.rotation' }

    $originals = @{}
    foreach ($name in @('layer', 'color', 'linetype', 'lineweight', 'text', 'height', 'rotation')) {
        $wanted = $false
        switch ($name) {
            'layer' { $wanted = [bool]$layerName }
            'color' { $wanted = ($null -ne $colorValue) }
            'linetype' { $wanted = [bool]$linetypeName }
            'lineweight' { $wanted = ($null -ne $lineweightValue) }
            'text' { $wanted = ($null -ne $textValue) }
            'height' { $wanted = ($null -ne $heightValue) }
            'rotation' { $wanted = ($null -ne $rotationValue) }
        }
        if (-not $wanted) { continue }
        $originals[$name] = Get-EditPropertyValue -Entity $Entity -Name $name
    }

    $applied = New-Object System.Collections.Generic.List[string]
    $currentProperty = ''
    try {
        if ($layerName) {
            $currentProperty = 'layer'
            Ensure-Layer -Document $Document -Name $layerName -Color $layerColor
            $Entity.Layer = $layerName
            $applied.Add('layer'); $changed.Add('layer')
        }
        if ($null -ne $colorValue) {
            $currentProperty = 'color'
            Set-EditColor -Entity $Entity -Value $colorValue
            $applied.Add('color'); $changed.Add('color')
        }
        if ($linetypeName) {
            $currentProperty = 'linetype'
            $result = Set-EntityLinetype -Entity $Entity -Document $Document -Name $linetypeName
            if ($result -ne 'ok') { throw $result }
            $applied.Add('linetype'); $changed.Add('linetype')
        }
        if ($null -ne $lineweightValue) {
            $currentProperty = 'lineweight'
            $Entity.Lineweight = [int]$lineweightValue
            $applied.Add('lineweight'); $changed.Add('lineweight')
        }
        if ($null -ne $textValue) {
            $currentProperty = 'text'
            $Entity.TextString = $textValue
            $applied.Add('text'); $changed.Add('text')
        }
        if ($null -ne $heightValue) {
            $currentProperty = 'height'
            $Entity.Height = $heightValue
            $applied.Add('height'); $changed.Add('height')
        }
        if ($null -ne $rotationValue) {
            $currentProperty = 'rotation'
            $Entity.Rotation = $rotationValue * [math]::PI / 180.0
            $applied.Add('rotation'); $changed.Add('rotation')
        }
    } catch {
        $failure = $_.Exception.Message
        # Roll back what this entity already received, newest first, so a failed
        # multi-property set never leaves a silently half-edited entity.
        $rolledBack = New-Object System.Collections.Generic.List[string]
        $rollbackErrors = New-Object System.Collections.Generic.List[string]
        for ($i = $applied.Count - 1; $i -ge 0; $i--) {
            $name = [string]$applied[$i]
            try {
                switch ($name) {
                    'layer' { $Entity.Layer = [string]$originals['layer'] }
                    'color' { $Entity.color = [int]$originals['color'] }
                    'linetype' { $Entity.Linetype = [string]$originals['linetype'] }
                    'lineweight' { $Entity.Lineweight = [int]$originals['lineweight'] }
                    'text' { $Entity.TextString = [string]$originals['text'] }
                    'height' { $Entity.Height = [double]$originals['height'] }
                    'rotation' { $Entity.Rotation = [double]$originals['rotation'] }
                }
                $rolledBack.Add($name)
            } catch {
                $rollbackErrors.Add($name + ': ' + $_.Exception.Message)
            }
        }
        $message = 'could not set ' + $currentProperty + ': ' + $failure
        if ($rolledBack.Count -gt 0) { $message += ' (rolled back: ' + ($rolledBack -join ', ') + ')' }
        if ($rollbackErrors.Count -gt 0) { $message += ' (rollback failed for: ' + ($rollbackErrors -join '; ') + ')' }
        throw $message
    }
    return $changed.ToArray()
}

function Op-Edit {
    param($App, $a)
    $doc = Get-AcadDocument -App $App
    $active = $null
    try { $active = (Com -TimeoutMs 4000 -Block { $doc.GetVariable('CMDACTIVE') }).Value }
    catch { throw 'AutoCAD is not accepting automation calls right now (it is probably sitting at a command prompt or showing a dialog). Call cad_connect with recover=true, then retry.' }
    if ([int]$active -ne 0) {
        throw ("AutoCAD is busy with an active command (CMDACTIVE={0}). Call cad_connect with recover=true, then retry." -f [int]$active)
    }

    $action = ([string]$a.action).ToLowerInvariant()
    $allowed = @('set', 'delete', 'move', 'copy', 'rotate', 'scale', 'mirror')
    if ($allowed -notcontains $action) { throw "unknown edit action '$action' (set|delete|move|copy|rotate|scale|mirror)" }

    $selection = Get-EditTargetEntities -Document $doc -a $a
    $duplicates = 0
    try { $duplicates = [int]$selection.Duplicates } catch { $duplicates = 0 }
    if ($duplicates -gt 0) { Warn ('the same handle was passed ' + $duplicates + ' extra time(s); each entity is edited once') }

    # Validate the action-specific arguments before the backup so a bad request
    # never produces a snapshot. Coordinates are exactly [x, y] (K5).
    $origin = [double[]]@(0.0, 0.0, 0.0)
    $displacement = $null
    if ($null -ne $a.displacement) { $displacement = [double[]](ConvertTo-ComPointStrict -Value $a.displacement -Label 'displacement') }
    if (($action -eq 'move' -or $action -eq 'copy') -and $null -eq $displacement) { throw 'displacement=[dx,dy] is required for move/copy' }
    $base = [double[]]@(0.0, 0.0, 0.0)
    if ($null -ne $a.base) { $base = [double[]](ConvertTo-ComPointStrict -Value $a.base -Label 'base') }
    $angle = 0.0
    if ($null -ne $a.angle) { $angle = ConvertTo-NumberStrict -Value $a.angle -Label 'angle' }
    $factor = 1.0
    if ($null -ne $a.factor) { $factor = ConvertTo-NumberStrict -Value $a.factor -Label 'factor' }
    $p1 = $null
    $p2 = $null
    if ($null -ne $a.p1) { $p1 = [double[]](ConvertTo-ComPointStrict -Value $a.p1 -Label 'p1') }
    if ($null -ne $a.p2) { $p2 = [double[]](ConvertTo-ComPointStrict -Value $a.p2 -Label 'p2') }
    if ($action -eq 'mirror' -and ($null -eq $p1 -or $null -eq $p2)) { throw 'mirror needs p1 and p2 (two points of the mirror line)' }
    if ($action -eq 'rotate' -and $null -eq $a.angle) { throw 'rotate needs angle (degrees)' }
    if ($action -eq 'scale' -and $null -eq $a.factor) { throw 'scale needs factor' }
    if ($action -eq 'scale' -and $factor -le 0) { throw 'factor must be greater than 0' }
    if ($action -eq 'set') {
        if ($null -eq $a.props -or -not ($a.props -is [System.Management.Automation.PSCustomObject])) {
            throw 'set needs props: an object with at least one of layer, layerColor, color, linetype, lineweight, text, height, rotation'
        }
        $propertyCount = 0
        $unknownProperties = @()
        foreach ($property in $a.props.PSObject.Properties) {
            $propertyCount += 1
            $propertyName = [string]$property.Name
            if ($script:EditPropertyNames -notcontains $propertyName) { $unknownProperties += $propertyName }
        }
        if ($propertyCount -eq 0) { throw 'set needs props with at least one property' }
        if ($unknownProperties.Count -gt 0) {
            throw ('unknown props key(s): ' + ($unknownProperties -join ', ') + '; supported keys: ' + ($script:EditPropertyNames -join ', '))
        }
        if ($null -ne $a.props.height) {
            $heightValue = ConvertTo-NumberStrict -Value $a.props.height -Label 'props.height'
            if ($heightValue -le 0) { throw 'props.height must be greater than 0' }
        }
        if ($null -ne $a.props.lineweight) { $null = ConvertTo-LineweightStrict -Value $a.props.lineweight -Label 'props.lineweight' }
        if ($null -ne $a.props.layerColor) { $null = ConvertTo-IntStrict -Value $a.props.layerColor -Label 'props.layerColor' -Min 1 -Max 255 }
        if ($null -ne $a.props.color -and -not ($a.props.color -is [string])) {
            $null = ConvertTo-IntStrict -Value $a.props.color -Label 'props.color' -Min 0 -Max 256
        }
        if ($null -ne $a.props.rotation) { $null = ConvertTo-NumberStrict -Value $a.props.rotation -Label 'props.rotation' }
    }
    $keepSource = $true
    if ($null -ne $a.keepSource) { $keepSource = ConvertTo-BoolStrict -Value $a.keepSource -Label 'keepSource' }

    $backup = $null
    if ($a.backupDir) {
        try { $backup = Backup-Document -Document $doc -BackupDir ([string]$a.backupDir) } catch { throw ('backup failed, write aborted: backup: ' + $_.Exception.Message) }
    }

    $sw = [System.Diagnostics.Stopwatch]::StartNew()
    $undoMarked = $false
    try {
        $null = (Com -TimeoutMs 5000 -Block { $doc.StartUndoMark() }).Value
        $undoMarked = $true
    } catch { Warn ('undo mark could not be created: ' + $_.Exception.Message) }

    $results = New-Object System.Collections.Generic.List[object]
    $created = New-Object System.Collections.Generic.List[object]
    $failed = 0
    try {
        foreach ($handle in $selection.Handles) {
            $record = [ordered]@{ handle = [string]$handle }
            try {
                $entity = (Com -TimeoutMs 5000 -Block { $doc.HandleToObject([string]$handle) }).Value
                if ($null -eq $entity) { throw 'handle did not resolve to an entity' }
                switch ($action) {
                    'set' {
                        $record.changed = @(Apply-EditProperties -Entity $entity -Props $a.props -Document $doc)
                    }
                    'delete' {
                        $entity.Delete()
                        $record.deleted = $true
                    }
                    'move' {
                        $entity.Move($origin, $displacement)
                    }
                    'copy' {
                        $newEntity = $entity.Copy()
                        $newEntity.Move($origin, $displacement)
                        $newHandle = [string](Com { $newEntity.Handle }).Value
                        $record.newHandle = $newHandle
                        $created.Add([ordered]@{ handle = $newHandle; source = [string]$handle })
                    }
                    'rotate' {
                        $entity.Rotate($base, $angle * [math]::PI / 180.0)
                    }
                    'scale' {
                        $entity.ScaleEntity($base, $factor)
                    }
                    'mirror' {
                        $mirrored = $entity.Mirror($p1, $p2)
                        $newHandle = [string](Com { $mirrored.Handle }).Value
                        $record.newHandle = $newHandle
                        $created.Add([ordered]@{ handle = $newHandle; source = [string]$handle })
                        if (-not $keepSource) {
                            $entity.Delete()
                            $record.sourceDeleted = $true
                        }
                    }
                }
                $record.ok = $true
                $results.Add($record)
            } catch {
                $failed++
                $record.ok = $false
                $record.error = $_.Exception.Message
                $results.Add($record)
            }
        }
    } finally {
        if ($undoMarked) {
            try { $null = (Com -TimeoutMs 5000 -Block { $doc.EndUndoMark() }).Value }
            catch { Warn ('undo mark could not be closed: ' + $_.Exception.Message) }
        }
    }

    $returned = $results
    $truncated = $false
    if ($results.Count -gt 100) {
        $returned = $results.GetRange(0, 100)
        $truncated = $true
    }

    return [ordered]@{
        action      = $action
        source      = $selection.Source
        matched     = $selection.Matched
        duplicates  = $duplicates
        okCount     = ($selection.Matched - $failed)
        failedCount = $failed
        results     = $returned
        created     = $created
        truncated   = $truncated
        undoMarked  = $undoMarked
        document    = [string](Com { $doc.Name }).Value
        backup      = $backup
        elapsedMs   = [int]$sw.ElapsedMilliseconds
    }
}

function Op-Layer {
    param($App, $a)
    $doc = Get-AcadDocument -App $App
    $action = ([string]$a.action).ToLowerInvariant()
    if (-not $action) { $action = 'list' }
    if (@('list', 'create', 'update', 'move') -notcontains $action) {
        throw "unknown layer action '$action' (list|create|update|move)"
    }
    $dryRun = $false
    if ($null -ne $a.dryRun) { $dryRun = ConvertTo-BoolStrict -Value $a.dryRun -Label 'dryRun' }
    $createMissing = $false
    if ($null -ne $a.createMissing) { $createMissing = ConvertTo-BoolStrict -Value $a.createMissing -Label 'createMissing' }
    $backup = $null
    if ($action -ne 'list' -and -not $dryRun -and $a.backupDir) {
        try { $backup = Backup-Document -Document $doc -BackupDir ([string]$a.backupDir) } catch { throw ('backup failed, write aborted: backup: ' + $_.Exception.Message) }
    }
    $data = [ordered]@{ action = $action; backup = $backup }

    if ($action -eq 'list') {
        $layers = @()
        $count = [int](Com { $doc.Layers.Count }).Value
        for ($i = 0; $i -lt $count; $i++) {
            $layer = (Com { $doc.Layers.Item($i) }).Value
            $layers += [ordered]@{
                name       = [string](Com { $layer.Name }).Value
                color      = [int](Com { $layer.Color }).Value
                linetype   = [string](Com { $layer.Linetype }).Value
                lineweight = [int](Com { $layer.Lineweight }).Value
                frozen     = [bool](Com { $layer.Freeze }).Value
                locked     = [bool](Com { $layer.Lock }).Value
                off        = -not [bool](Com { $layer.LayerOn }).Value
                plot       = [bool](Com { $layer.Plottable }).Value
                description = [string](Com { $layer.Description }).Value
            }
        }
        $data.layers = $layers
        $data.count = $layers.Count
        return $data
    }

    if ($action -eq 'move') {
        $from = ([string]$a.from).Trim()
        $to = ([string]$a.to).Trim()
        if (-not $from) { $from = '0' }
        if (-not $to) { throw 'layer move needs to (target layer name)' }
        if ($from -eq $to) { return [ordered]@{ action = 'move'; from = $from; to = $to; moved = 0; unchanged = $true; backup = $backup } }
        try { $null = (Com { $doc.Layers.Item($to) }).Value } catch { throw "target layer '$to' does not exist" }
        $handles = $null
        if ($null -ne $a.handles) {
            $handles = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::OrdinalIgnoreCase)
            foreach ($handle in @($a.handles)) {
                $text = ([string]$handle).Trim()
                if ($text) { $null = $handles.Add($text) }
            }
            # An explicitly empty handles array must not silently mean "all
            # entities on the source layer" (K5: an empty array never falls back).
            if ($handles.Count -eq 0) {
                throw 'handles was empty; pass at least one handle, or omit handles to move every entity on the source layer'
            }
        }
        $layoutName = 'Model'
        if ($a.layout -and ([string]$a.layout).Trim()) { $layoutName = ([string]$a.layout).Trim() }
        # Resolve/validate the layout name so an unknown one still fails with the
        # regular "layout not found" message instead of a raw LISP error.
        $dumpLayout = Resolve-EntityDumpLayout -Document $doc -Layout $layoutName
        $dump = Get-EntityDump -Document $doc -Layout $dumpLayout
        $matchedHandles = New-Object System.Collections.Generic.List[string]
        foreach ($row in $dump.Rows) {
            # Attribute rows are not entities and must never be moved (K3).
            if ([string]$row[29] -eq '1') { continue }
            if ([string]$row[2] -ne $from) { continue }
            if ($null -ne $handles -and $handles.Count -gt 0) {
                if (-not $handles.Contains([string]$row[1])) { continue }
            }
            $matchedHandles.Add([string]$row[1])
        }
        $matched = $matchedHandles.Count
        # A layer with tens of thousands of entities cannot be migrated inside the
        # host timeout; cap it (like cad_edit's filter) instead of being killed with
        # a half-applied change and no result.
        $moveLimit = 2000
        if (-not $dryRun -and $matched -gt $moveLimit) {
            throw ("the layer move matches {0} entities but the limit is {1}; pass handles or split the operation" -f $matched, $moveLimit)
        }
        $changed = 0
        $undoMarked = $false
        if (-not $dryRun -and $matched -gt 0) {
            try { $null = (Com -TimeoutMs 5000 -Block { $doc.StartUndoMark() }).Value; $undoMarked = $true }
            catch { Warn ('undo mark could not be created: ' + $_.Exception.Message) }
        }
        try {
            foreach ($handle in $matchedHandles) {
                if ($dryRun) { continue }
                try {
                    $entity = (Com { $doc.HandleToObject([string]$handle) }).Value
                    if ($null -eq $entity) { throw 'handle did not resolve to an entity' }
                    (Com { $entity.Layer = $to }).Value
                    $changed += 1
                } catch { Warn ('could not move an entity: ' + $_.Exception.Message) }
            }
        } finally {
            if ($undoMarked) {
                try { $null = (Com -TimeoutMs 5000 -Block { $doc.EndUndoMark() }).Value }
                catch { Warn ('undo mark could not be closed: ' + $_.Exception.Message) }
            }
        }
        $data.from = $from
        $data.to = $to
        $data.layout = $layoutName
        $data.matched = $matched
        $data.moved = $changed
        $data.failed = $matched - $changed
        $data.limit = $moveLimit
        $data.undoMarked = $undoMarked
        $data.dryRun = $dryRun
        return $data
    }

    $items = @()
    if ($null -ne $a.layers) {
        $items = @($a.layers)
        if ($items.Count -eq 0) { throw 'layers was empty; pass at least one layer item, or omit layers and pass name' }
    } elseif ($null -ne $a.name) {
        $items = @([pscustomobject]@{ name = [string]$a.name; props = $a.props })
    }
    if ($items.Count -eq 0) { throw 'layer create/update needs layers (array) or name' }
    $results = New-Object System.Collections.Generic.List[object]
    $failedCount = 0
    foreach ($item in $items) {
        $name = ([string]$item.name).Trim()
        if (-not $name) { throw 'layer name is empty' }
        $record = [ordered]@{ name = $name; exists = $false; created = $false; changed = @(); errors = @() }
        $errors = New-Object System.Collections.Generic.List[string]
        try {
            $layer = $null
            try { $layer = (Com { $doc.Layers.Item($name) }).Value } catch { $layer = $null }
            $created = $false
            if ($null -eq $layer) {
                # update no longer creates a missing layer silently: the caller has
                # to pass createMissing=true (K/B-1), because a typo used to add a
                # new layer instead of reporting the mistake.
                if ($dryRun) {
                    # A dry run must predict what the real run does: create always
                    # creates, update only with createMissing=true.
                    $record.wouldCreate = (($action -eq 'create') -or $createMissing)
                    if (-not $record.wouldCreate -and $action -eq 'update') { $errors.Add('layer does not exist (pass createMissing=true to create it)') }
                } elseif ($action -eq 'update' -and -not $createMissing) {
                    $errors.Add('layer does not exist (pass createMissing=true to create it)')
                } else {
                    $layer = (Com { $doc.Layers.Add($name) }).Value
                    $created = $true
                    $record.exists = $true
                    $record.created = $true
                }
            } else {
                $record.exists = $true
            }
            if ($null -ne $layer) {
                $props = $item
                if ($null -ne $item.props) { $props = $item.props }
                # Validate the values up front: an illegal color/lineweight/boolean
                # is an error, not a warning followed by a "successful" call.
                $colorValue = $null
                if ($null -ne $props.color) { $colorValue = ConvertTo-IntStrict -Value $props.color -Label ('layer ' + $name + ' color') -Min 1 -Max 255 }
                $lineweightValue = $null
                if ($null -ne $props.lineweight) { $lineweightValue = ConvertTo-LineweightStrict -Value $props.lineweight -Label ('layer ' + $name + ' lineweight') }
                $frozenValue = $null
                if ($null -ne $props.frozen) { $frozenValue = ConvertTo-BoolStrict -Value $props.frozen -Label ('layer ' + $name + ' frozen') }
                $lockedValue = $null
                if ($null -ne $props.locked) { $lockedValue = ConvertTo-BoolStrict -Value $props.locked -Label ('layer ' + $name + ' locked') }
                $offValue = $null
                if ($null -ne $props.off) { $offValue = ConvertTo-BoolStrict -Value $props.off -Label ('layer ' + $name + ' off') }
                $plotValue = $null
                if ($null -ne $props.plot) { $plotValue = ConvertTo-BoolStrict -Value $props.plot -Label ('layer ' + $name + ' plot') }
                $makeCurrentValue = $false
                if ($null -ne $props.makeCurrent) { $makeCurrentValue = ConvertTo-BoolStrict -Value $props.makeCurrent -Label ('layer ' + $name + ' makeCurrent') }
                $set = {
                    param([string]$propertyName, $value, [string]$label)
                    if ($null -eq $value) { return }
                    $old = $null
                    try { $old = (Com { $layer.$propertyName }).Value } catch { }
                    if ($dryRun) {
                        $record.changed += [ordered]@{ property = $label; old = $old; new = $value; dryRun = $true }
                        return
                    }
                    try {
                        (Com { $layer.$propertyName = $value }).Value
                        $record.changed += [ordered]@{ property = $label; old = $old; new = $value }
                    } catch {
                        $errors.Add(($label + ': ' + $_.Exception.Message))
                    }
                }
                & $set 'Color' $colorValue 'color'
                & $set 'Lineweight' $lineweightValue 'lineweight'
                if ($null -ne $props.linetype -and ([string]$props.linetype).Trim()) { & $set 'Linetype' ([string]$props.linetype) 'linetype' }
                & $set 'Freeze' $frozenValue 'frozen'
                & $set 'Lock' $lockedValue 'locked'
                if ($null -ne $offValue) { & $set 'LayerOn' (-not $offValue) 'off' }
                & $set 'Plottable' $plotValue 'plot'
                if ($null -ne $props.description) { & $set 'Description' ([string]$props.description) 'description' }
                if ($makeCurrentValue -and -not $dryRun) {
                    try { $doc.ActiveLayer = $layer; $record.current = $true } catch { $errors.Add('makeCurrent: ' + $_.Exception.Message) }
                }
            }
        } catch {
            $errors.Add($_.Exception.Message)
        }
        $record.errors = $errors.ToArray()
        $record.ok = ($errors.Count -eq 0)
        if (-not $record.ok) { $failedCount += 1 }
        $results.Add($record)
    }
    $data.dryRun = $dryRun
    $data.layers = $results.ToArray()
    $data.created = @($results | Where-Object { $_.created }).Count
    $data.updated = @($results | Where-Object { $_.exists -and -not $_.created }).Count
    $data.failed = $failedCount
    # Additive (P4 W5): one entry per failed layer instead of only a count, and a
    # dry run reports how many layers it WOULD create (created stays 0).
    $data.failures = @($results | Where-Object { -not $_.ok } | ForEach-Object {
            [ordered]@{ name = [string]$_.name; errors = @($_.errors) }
        })
    $data.wouldCreate = @($results | Where-Object { $_.wouldCreate }).Count
    $data.ok = ($failedCount -eq 0)
    return $data
}

function Op-TitleScan {
    param($App, $a)
    $doc = Get-AcadDocument -App $App
    $wanted = ''
    if ($a.tag) { $wanted = ([string]$a.tag).Trim() }
    $info = Get-BatchPlotTitleInfo -Document $doc -WantedTag $wanted
    return $info
}

function Op-Dim {
    param($App, $a)
    $doc = Get-AcadDocument -App $App
    $action = ([string]$a.action).ToLowerInvariant()
    if (-not $action) { $action = 'list' }
    if (@('list', 'text', 'style', 'scale', 'arrow', 'update', 'associate') -notcontains $action) {
        throw "unknown dim action '$action' (list|text|style|scale|arrow|update|associate)"
    }
    $data = [ordered]@{ action = $action }

    if ($action -eq 'list') {
        $layoutName = 'Model'
        if ($a.layout -and ([string]$a.layout).Trim()) { $layoutName = ([string]$a.layout).Trim() }
        # Resolve/validate the layout name the same way the COM path did.
        $layoutName = Resolve-EntityDumpLayout -Document $doc -Layout $a.layout
        $dump = Get-EntityDump -Document $doc -Layout $layoutName
        $items = New-Object System.Collections.Generic.List[object]
        foreach ($row in $dump.Rows) {
            # Attribute rows are not entities (K3).
            if ([string]$row[29] -eq '1') { continue }
            if ([string]$row[0] -ne 'DIMENSION') { continue }
            $measurement = Convert-DumpDouble ([string]$row[24])
            if ($null -eq $measurement) { $measurement = 0.0 }
            $items.Add([ordered]@{
                    handle       = [string]$row[1]
                    objectName   = [string]$row[27]
                    layer        = [string]$row[2]
                    style        = [string]$row[25]
                    textOverride = [string]$row[15]
                    measurement  = $measurement
                })
        }
        $data.layout = $layoutName
        $data.dimensions = $items
        $data.count = $items.Count
        $data.dump = [ordered]@{ hit = $dump.CacheHit; rows = $dump.Rows.Count; lispMs = $dump.LispMs; parseMs = $dump.ParseMs }
        return $data
    }

    $handles = @()
    $dimDuplicates = 0
    $seenDimHandles = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::OrdinalIgnoreCase)
    foreach ($value in @($a.handles)) {
        $handle = ([string]$value).Trim()
        if (-not $handle) { continue }
        if (-not $seenDimHandles.Add($handle)) { $dimDuplicates += 1; continue }
        $handles += $handle
    }
    if ($dimDuplicates -gt 0) { Warn ('the same handle was passed ' + $dimDuplicates + ' extra time(s); each dimension is changed once') }
    if ($handles.Count -eq 0) { throw "dim $action needs handles (one or more DIMENSION handles)" }
    if ($action -eq 'style') {
        $style = ([string]$a.style).Trim()
        if (-not $style) { throw 'dim style needs style' }
        try { $null = (Com { $doc.DimStyles.Item($style) }).Value } catch { throw "dim style '$style' does not exist" }
    }
    $arrow1 = $null
    $arrow2 = $null
    if ($a.arrow1 -ne $null) { $arrow1 = ConvertTo-IntStrict -Value $a.arrow1 -Label 'arrow1' }
    if ($a.arrow2 -ne $null) { $arrow2 = ConvertTo-IntStrict -Value $a.arrow2 -Label 'arrow2' }

    if ($a.backupDir) {
        try { $null = Backup-Document -Document $doc -BackupDir ([string]$a.backupDir) } catch { throw ('backup failed, write aborted: backup: ' + $_.Exception.Message) }
    }

    $results = New-Object System.Collections.Generic.List[object]
    $failed = 0
    foreach ($handle in $handles) {
        $record = [ordered]@{ handle = $handle }
        try {
            $entity = (Com { $doc.HandleToObject($handle) }).Value
            if ($null -eq $entity) { throw 'handle did not resolve to an entity' }
            $objectName = [string](Com { $entity.ObjectName }).Value
            if ($objectName -notmatch 'Dimension$') { throw "entity is $objectName, not a DIMENSION" }
            $record.objectName = $objectName
            $record.measurement = [double](Com { $entity.Measurement }).Value
            switch ($action) {
                'text' {
                    if ($null -eq $a.text) { throw 'dim text needs text (empty string clears the override)' }
                    $record.oldText = [string](Com { $entity.TextOverride }).Value
                    (Com { $entity.TextOverride = [string]$a.text }).Value
                    $record.newText = [string](Com { $entity.TextOverride }).Value
                }
                'style' {
                    $record.oldStyle = [string](Com { $entity.StyleName }).Value
                    (Com { $entity.StyleName = [string]$a.style }).Value
                    $record.newStyle = [string](Com { $entity.StyleName }).Value
                }
                'arrow' {
                    if ($arrow1 -eq $null -and $arrow2 -eq $null) { throw 'dim arrow needs arrow1 and/or arrow2' }
                    $record.oldArrow1 = [int](Com { $entity.Arrowhead1Type }).Value
                    $record.oldArrow2 = [int](Com { $entity.Arrowhead2Type }).Value
                    if ($arrow1 -ne $null) { (Com { $entity.Arrowhead1Type = [int]$arrow1 }).Value }
                    if ($arrow2 -ne $null) { (Com { $entity.Arrowhead2Type = [int]$arrow2 }).Value }
                    $record.newArrow1 = [int](Com { $entity.Arrowhead1Type }).Value
                    $record.newArrow2 = [int](Com { $entity.Arrowhead2Type }).Value
                }
                'scale' {
                    if ($null -eq $a.scale) { throw 'dim scale needs scale (a positive number)' }
                    $scale = ConvertTo-NumberStrict -Value $a.scale -Label 'scale'
                    if ($scale -le 0) { throw 'dim scale must be positive' }
                    (Com { $doc.SetVariable('DIMSCALE', [double]$scale) }).Value
                    (Com { $entity.Update() }).Value
                    $record.scale = $scale
                }
                'associate' {
                    (Com { $doc.SetVariable('DIMASSOC', 2) }).Value
                    (Com { $entity.Update() }).Value
                    $record.dimassoc = 2
                    $record.note = 'DIMASSOC=2 and dimension updated; exact re-association may still require AutoCAD DIMREASSOCIATE.'
                }
                'update' {
                    (Com { $entity.Update() }).Value
                }
            }
            $results.Add($record)
        } catch {
            $failed += 1
            $record.error = $_.Exception.Message
            $results.Add($record)
        }
    }
    $data.dimensions = $results.ToArray()
    $data.failed = $failed
    $data.duplicates = $dimDuplicates
    return $data
}

function Op-Transaction {
    param($App, $a)
    $doc = Get-AcadDocument -App $App
    $action = ([string]$a.action).ToLowerInvariant()
    if (@('begin', 'commit', 'rollback') -notcontains $action) {
        throw "transaction action must be begin, commit or rollback (got '$action')"
    }
    $backup = $null
    if ($action -eq 'begin' -and $a.backupDir) {
        try { $backup = Backup-Document -Document $doc -BackupDir ([string]$a.backupDir) } catch { throw ('backup failed, write aborted: backup: ' + $_.Exception.Message) }
    }
    if ($action -eq 'begin') {
        $code = '(progn (command "_.UNDO" "_Mark") "OK")'
        $scan = Invoke-LispCode -Document $doc -Code $code -TimeoutMs 30000
        if (([string]$scan.result).Trim() -ne 'OK') { throw 'AutoCAD did not create the undo mark' }
        return [ordered]@{
            action    = 'begin'
            document  = [string](Com { $doc.Name }).Value
            path      = [string](Com { $doc.FullName }).Value
            backup    = $backup
            undoMark  = $true
        }
    }
    if ($action -eq 'rollback') {
        $code = '(progn (command "_.UNDO" "_Back") "OK")'
        $scan = Invoke-LispCode -Document $doc -Code $code -TimeoutMs 30000
        if (([string]$scan.result).Trim() -ne 'OK') { throw 'AutoCAD did not roll back the undo mark' }
        return [ordered]@{
            action    = 'rollback'
            document  = [string](Com { $doc.Name }).Value
            path      = [string](Com { $doc.FullName }).Value
            rolledBack = $true
        }
    }
    return [ordered]@{
        action    = 'commit'
        document  = [string](Com { $doc.Name }).Value
        path      = [string](Com { $doc.FullName }).Value
        committed = $true
    }
}

function Op-Undo {
    param($App, $a)
    $doc = Get-AcadDocument -App $App
    $active = $null
    try { $active = (Com -TimeoutMs 4000 -Block { $doc.GetVariable('CMDACTIVE') }).Value }
    catch { throw 'AutoCAD is not accepting automation calls right now (it is probably sitting at a command prompt or showing a dialog). Call cad_connect with recover=true, then retry.' }
    if ([int]$active -ne 0) {
        throw ("AutoCAD is busy with an active command (CMDACTIVE={0}). Call cad_connect with recover=true, then retry." -f [int]$active)
    }
    $steps = 1
    if ($null -ne $a.steps) { $steps = ConvertTo-IntStrict -Value $a.steps -Label 'steps' }
    if ($steps -lt 1) { $steps = 1 }
    if ($steps -gt 20) { $steps = 20 }

    $sw = [System.Diagnostics.Stopwatch]::StartNew()
    $command = '_.UNDO ' + $steps
    try {
        $null = Com -TimeoutMs 5000 -Block { $doc.SendCommand($command + [string][char]13) }
    } catch {
        throw ("undo failed: " + $_.Exception.Message)
    }
    $final = 0
    while ($sw.ElapsedMilliseconds -lt 15000) {
        $state = $null
        try { $state = (Com -TimeoutMs 2000 -Block { $doc.GetVariable('CMDACTIVE') }).Value } catch { $state = $null }
        if ($null -ne $state) {
            $final = [int]$state
            if ($final -eq 0) { break }
        }
        Start-Sleep -Milliseconds 150
    }
    if ($final -ne 0) {
        throw ("UNDO did not finish within 15 s (CMDACTIVE={0}); call cad_connect with recover=true and check the drawing" -f $final)
    }
    return [ordered]@{
        steps     = $steps
        command   = $command
        cmdActive = $final
        document  = [string](Com { $doc.Name }).Value
        elapsedMs = [int]$sw.ElapsedMilliseconds
    }
}

# ------------------------------------------------------------------ review
# review.lsp walks the drawing inside AutoCAD (fast, one pass) and writes a
# tab-separated dump; the review rules and their Chinese wording live in
# index.js so they can change without touching AutoCAD-side code.

function Op-Review {
    param($App, $a)
    $doc = Get-AcadDocument -App $App
    $layoutName = 'Model'
    $requestedLayout = ''
    if ($null -ne $a.layout -and ([string]$a.layout).Trim()) { $requestedLayout = ([string]$a.layout).Trim() }
    if ($requestedLayout -and $requestedLayout -ine 'Model') {
        # Resolve the exact stored name: review.lsp selects entities by the 410
        # (layout) value with a wcmatch pattern, so the case must match.
        $available = @(Get-DocumentLayoutNames -Document $doc)
        $resolved = Find-LayoutName -Requested $requestedLayout -Available $available
        if ($null -eq $resolved) {
            foreach ($candidate in $available) {
                if ([string]$candidate -ieq $requestedLayout) { $resolved = [string]$candidate; break }
            }
        }
        if ($null -eq $resolved) {
            throw ("layout not found: " + $requestedLayout + ' (available layouts: ' + ($available -join ', ') + ')')
        }
        $layoutName = [string]$resolved
    }
    $reviewScript = Join-Path $PSScriptRoot 'review.lsp'
    if (-not (Test-Path -LiteralPath $reviewScript)) {
        throw ("review.lsp is missing next to cad-worker.ps1: " + $reviewScript + ' (the plugin folder was moved or files were deleted; reinstall dsh-auto-cad)')
    }
    $dumpPath = Join-Path $env:TEMP ('dsh-cad-review-' + [guid]::NewGuid().ToString('N').Substring(0, 8) + '.txt')
    $timing = [ordered]@{}
    $clock = [System.Diagnostics.Stopwatch]::StartNew()
    try {
        $body = [System.IO.File]::ReadAllText($reviewScript, [System.Text.Encoding]::ASCII)
        $safeLayout = $layoutName.Replace('\', '\\').Replace('"', '\"')
        $safeOut = $dumpPath.Replace('\', '/').Replace('"', '\"')
        # review.lsp resolves the drawing by FullName (K3); an empty value (unsaved
        # drawing) falls back to ActiveDocument inside review.lsp.
        $docName = ''
        try { $docName = [string](Com -TimeoutMs 5000 -Block { $doc.FullName }).Value } catch { $docName = '' }
        $docName = Get-LispDocName $docName
        $safeDocName = $docName.Replace('\', '/').Replace('"', '\"')
        $prelude = '(setq dsh-layout "' + $safeLayout + '" dsh-out "' + $safeOut + '" dsh-docname "' + $safeDocName + '")' + [string][char]10
        $code = $prelude + $body
        try {
            $invoke = Invoke-LispCode -Document $doc -Code $code -TimeoutMs 60000
        } catch {
            # review.lsp reports an unknown layout as a LISP error; map it to the
            # same "layout not found: X" message the other tools use so the host
            # error classification stays stable.
            $lispMessage = [string]$_.Exception.Message
            $layoutError = [regex]::Match($lispMessage, '(?i)layout not found:\s*(.+)$')
            if ($layoutError.Success) { throw ('layout not found: ' + $layoutError.Groups[1].Value.Trim()) }
            throw
        }
        $timing.lispMs = $invoke.elapsedMs
        if (-not (Test-Path -LiteralPath $dumpPath)) { throw 'the review dump file was not written by review.lsp' }
        $clock.Restart()

        $entities = New-Object System.Collections.Generic.List[object]
        $layers = New-Object System.Collections.Generic.List[object]
        $attributes = New-Object System.Collections.Generic.List[object]
        $attributeCount = 0
        $meta = [ordered]@{ layout = $layoutName; count = 0 }
        $metaSeen = $false
        $hitLimit = $false
        foreach ($line in [System.IO.File]::ReadAllLines($dumpPath, $script:AnsiEncoding)) {
            if (-not $line) { continue }
            $fields = $line.Split([char]9)
            if ($fields.Count -lt 2) { continue }
            switch ($fields[0]) {
                'META' {
                    $meta.layout = $fields[1]
                    if ($fields.Count -gt 2) { $meta.count = [int]$fields[2] }
                    $metaSeen = $true
                }
                'LAYER' {
                    $layers.Add([ordered]@{
                            name       = $fields[1]
                            color      = (Convert-ToIntOrNull $fields[2])
                            linetype   = $fields[3]
                            lineweight = (Convert-ToIntOrNull $fields[4])
                            flags      = (Convert-ToIntOrNull $fields[5])
                        })
                }
                'ATTRIB' {
                    # Attribute values are reported in their own list and never
                    # counted as entities (K3): entities/count keep their old
                    # meaning, totalCount comes from the LISP META line.
                    $attributeCount += 1
                    if ($attributes.Count -lt 200 -and $fields.Count -gt 11) {
                        $attributes.Add([ordered]@{
                                handle = $fields[1]
                                layer  = $fields[2]
                                text   = $fields[11]
                            })
                    }
                }
                default {
                    if ($entities.Count -ge 20000) { $hitLimit = $true; continue }
                    # v0.51.0 C3: columns 20-22 are append-only. Missing columns
                    # (old review.lsp) stay null so the host can degrade safely.
                    $reviewAppended = Convert-ReviewAppendedFields $fields
                    $entities.Add([ordered]@{
                            type        = $fields[0]
                            handle      = $fields[1]
                            layer       = $fields[2]
                            color       = (Convert-ToIntOrNull $fields[3])
                            linetype    = $fields[4]
                            lineweight  = (Convert-ToIntOrNull $fields[5])
                            x1          = (Convert-ToDoubleOrNull $fields[6])
                            y1          = (Convert-ToDoubleOrNull $fields[7])
                            x2          = (Convert-ToDoubleOrNull $fields[8])
                            y2          = (Convert-ToDoubleOrNull $fields[9])
                            radius      = (Convert-ToDoubleOrNull $fields[10])
                            text        = $fields[11]
                            height      = (Convert-ToDoubleOrNull $fields[12])
                            closed      = $fields[13]
                            points      = $fields[14]
                            block       = $fields[15]
                            attrsEmpty  = (Convert-ToIntOrNull $fields[16])
                            attrsTotal  = (Convert-ToIntOrNull $fields[17])
                            measurement = (Convert-ToDoubleOrNull $fields[18])
                            # v0.51.0 C3 (F-03/F-04): measured text box and ARC
                            # sweep angles, plus B6 rotation (column 19). Missing
                            # columns from older review.lsp stay $null so the host
                            # can degrade safely; LEADER vertices already arrive
                            # in points (column 14). Old columns keep their meaning.
                            rotation    = $reviewAppended.rotation
                            bbox        = $reviewAppended.bbox
                            startAngle  = $reviewAppended.startAngle
                            endAngle    = $reviewAppended.endAngle
                        })
                }
            }
        }
        $timing.parseMs = $clock.ElapsedMilliseconds
        $variables = [ordered]@{}
        foreach ($name in @('INSUNITS', 'MEASUREMENT', 'DIMASSOC', 'LTSCALE', 'DIMSCALE', 'CLAYER', 'TEXTSIZE', 'EXTMIN', 'EXTMAX')) {
            try { $variables[$name] = (Com { $doc.GetVariable($name) }).Value } catch { }
        }
        return [ordered]@{
            layout         = $meta.layout
            count          = $entities.Count
            # P4 W6 contract: reportedCount is what this call actually analysed
            # (the capped row list), totalCount is the real number of entities in
            # the layout (null when review.lsp wrote no META line).
            reportedCount  = $entities.Count
            totalCount     = $(if ($metaSeen) { [int]$meta.count } else { $null })
            entityLimit    = 20000
            # Only a row actually dropped by the 20000 entity cap counts as
            # truncated. totalCount may legitimately exceed the row count when
            # review.lsp skips an entity whose entget returned nil, so it must not
            # be used for this decision.
            truncated      = $hitLimit
            entities       = $entities
            attributes     = $attributes
            attributeCount = $attributeCount
            attributeLimit = 200
            layers         = $layers
            variables      = $variables
            timings        = $timing
        }
    } finally {
        if (Test-Path -LiteralPath $dumpPath) { Remove-Item -LiteralPath $dumpPath -Force -ErrorAction SilentlyContinue }
    }
}

# ------------------------------------------------------------- batch plotting
# Plot one page per drawing at 1:1 on a sheet one size larger than the drawing,
# so DWG To PDF's printable margin cannot clip the frame. index.js crops the
# resulting PDFs to the drawing extents and merges them into the deliverable.

function Find-OpenDocument {
    param($App, [string]$Name)
    if (-not $Name) { return $null }
    $wanted = $Name.Trim()
    if (-not $wanted) { return $null }
    $wantedPath = ''
    try { $wantedPath = [System.IO.Path]::GetFullPath($wanted) } catch { $wantedPath = '' }
    $wantedBase = [System.IO.Path]::GetFileNameWithoutExtension($wanted)
    $allowLoose = -not ($wanted.Contains('\') -or $wanted.Contains('/'))
    $dc = [int](Com { $App.Documents.Count }).Value
    # Collect every match: two drawings with the same file name in different
    # folders both match a bare name, and returning the first one silently plots
    # / modifies the wrong drawing.
    $exact = New-Object System.Collections.Generic.List[object]
    $loose = New-Object System.Collections.Generic.List[object]
    for ($i = 0; $i -lt $dc; $i++) {
        $doc = (Com { $App.Documents.Item($i) }).Value
        $docName = [string](Com { $doc.Name }).Value
        $docPath = ''
        try { $docPath = [string](Com { $doc.FullName }).Value } catch { }
        $isMatch = $false
        if ($docName.Equals($wanted, [System.StringComparison]::OrdinalIgnoreCase)) { $isMatch = $true }
        elseif ($docPath) {
            if ($docPath.Equals($wanted, [System.StringComparison]::OrdinalIgnoreCase)) { $isMatch = $true }
            elseif ($wantedPath -and $docPath.Equals($wantedPath, [System.StringComparison]::OrdinalIgnoreCase)) { $isMatch = $true }
        }
        if ($isMatch) { $exact.Add($doc); continue }
        if ($allowLoose) {
            if ($docName.Equals($wanted + '.dwg', [System.StringComparison]::OrdinalIgnoreCase) -or
                ([System.IO.Path]::GetFileNameWithoutExtension($docName).Equals($wantedBase, [System.StringComparison]::OrdinalIgnoreCase))) {
                $loose.Add($doc)
            }
        }
    }
    if ($exact.Count -eq 1) { return $exact[0] }
    if ($exact.Count -gt 1) {
        $paths = @()
        foreach ($candidate in $exact) {
            $candidatePath = ''
            try { $candidatePath = [string](Com { $candidate.FullName }).Value } catch { }
            if (-not $candidatePath) { try { $candidatePath = [string](Com { $candidate.Name }).Value } catch { } }
            $paths += $candidatePath
        }
        throw ("several open drawings match '" + $wanted + "': " + ($paths -join '; ') + '. Pass the full path to choose one.')
    }
    if ($loose.Count -eq 1) { return $loose[0] }
    if ($loose.Count -gt 1) {
        $paths = @()
        foreach ($candidate in $loose) {
            $candidatePath = ''
            try { $candidatePath = [string](Com { $candidate.FullName }).Value } catch { }
            if (-not $candidatePath) { try { $candidatePath = [string](Com { $candidate.Name }).Value } catch { } }
            $paths += $candidatePath
        }
        throw ("several open drawings match '" + $wanted + "': " + ($paths -join '; ') + '. Pass the full path to choose one.')
    }
    return $null
}

# v0.45.1 B4.3: one place that renders the open-drawing names, so EVERY
# "drawing not found" error can tell the caller what is actually open (a typo in
# a drawing name must not leave the caller guessing). Kept ASCII like the rest of
# this file. `Ok` separates "there really is no drawing list" from "AutoCAD did
# not answer the read": a swallowed COM failure must never be printed as
# "Open drawings: (none)" while drawings are open (B4 review M1).
function Get-OpenDrawingNames {
    param($App)
    $info = [pscustomobject]@{ Ok = $false; Names = @() }
    if ($null -eq $App) { return $info }
    try {
        $count = [int](Com { $App.Documents.Count }).Value
        $names = @()
        for ($i = 0; $i -lt $count; $i++) {
            $candidate = [string](Com { $App.Documents.Item($i).Name }).Value
            if ($candidate) { $names += $candidate }
        }
        $info.Ok = $true
        $info.Names = $names
    } catch {
        # Leave Ok=false: the caller says "could not read the list", not "(none)".
    }
    return $info
}

function Format-OpenDrawingNames {
    param($App, $Info)
    # A caller that already read the list can pass it in: reading it twice made the
    # error self-contradictory if COM went bad between the two reads (the "-Info"
    # path is used by the routed no-match branch).
    $info = $Info
    if ($null -eq $info) { $info = Get-OpenDrawingNames -App $App }
    if (-not $info.Ok) { return 'Open drawings: (unknown: could not read the open-drawing list).' }
    $names = @($info.Names)
    if ($names.Count -eq 0) { return 'Open drawings: (none).' }
    return ('Open drawings: ' + ($names -join ', ') + '.')
}

# v0.45.1 B4.2: the drawing that is active after a call (the route is restored
# before this runs). A failed read is omitted, never guessed: an odd COM state
# must not fabricate a drawing name. The read goes through the Com helper: right
# after a document switch/restore AutoCAD transiently rejects calls
# (RPC_E_CALL_REJECTED), and a plain property read would then silently drop the
# field on an otherwise successful operation.
function Get-ActiveDrawingName {
    param($App, [int]$TimeoutMs = 3000)
    if ($null -eq $App) { return '' }
    try {
        $result = Com -TimeoutMs $TimeoutMs -Block {
            $doc = $App.ActiveDocument
            if ($null -eq $doc) { return '' }
            return [string]$doc.Name
        }
        return [string]$result.Value
    } catch {
        return ''
    }
}

function Open-DocumentByPath {
    param($App, [string]$Path, [int]$TimeoutMs = 60000)
    $full = [System.IO.Path]::GetFullPath($Path)
    if (-not (Test-Path -LiteralPath $full)) { throw ("file not found: " + $full) }
    # Only an exact path match counts here: a different drawing with the same
    # base name must not be mistaken for the copy we just created.
    $existing = $null
    $dc = [int](Com { $App.Documents.Count }).Value
    for ($i = 0; $i -lt $dc; $i++) {
        $candidate = (Com { $App.Documents.Item($i) }).Value
        $candidatePath = ''
        try { $candidatePath = [string](Com { $candidate.FullName }).Value } catch { }
        if ($candidatePath -and $candidatePath.Equals($full, [System.StringComparison]::OrdinalIgnoreCase)) { $existing = $candidate; break }
    }
    if ($null -ne $existing) { return [pscustomobject]@{ Document = $existing; Opened = $false } }
    $before = [int](Com { $App.Documents.Count }).Value
    $null = Com { $App.Documents.Open($full) }
    $sw = [System.Diagnostics.Stopwatch]::StartNew()
    $doc = $null
    # G5: Documents.Count grows before ActiveDocument finishes switching on this
    # AutoCAD build. Trusting ActiveDocument here returned the previously active
    # drawing and broke callers (export_dxf, plots) that opened the new copy.
    # Resolve the returned document by its exact FullName in the collection.
    while ($sw.ElapsedMilliseconds -lt $TimeoutMs) {
        $countNow = 0
        try { $countNow = [int](Com { $App.Documents.Count }).Value } catch { $countNow = 0 }
        if ($countNow -gt $before) {
            for ($i = 0; $i -lt $countNow; $i++) {
                $candidate = $null
                try { $candidate = (Com { $App.Documents.Item($i) }).Value } catch { $candidate = $null }
                if ($null -eq $candidate) { continue }
                $candidatePath = ''
                try { $candidatePath = [string](Com { $candidate.FullName }).Value } catch { $candidatePath = '' }
                if ($candidatePath -and $candidatePath.Equals($full, [System.StringComparison]::OrdinalIgnoreCase)) {
                    if ($null -ne (Wait-ModelSpace -Document $candidate -TimeoutMs 600)) { $doc = $candidate; break }
                }
            }
        }
        if ($null -ne $doc) { break }
        Start-Sleep -Milliseconds 200
    }
    if ($null -eq $doc) {
        # Never fall back to "whatever document happens to be active": callers
        # plot/save/close the returned document, so only the exact file is valid.
        throw ("AutoCAD did not open '" + $full + "' within " + [int]($TimeoutMs / 1000) + " s (a dialog may be open or the file is in use); the currently active drawing was NOT used instead")
    }
    return [pscustomobject]@{ Document = $doc; Opened = $true }
}

function Get-DocumentExtents {
    param($Document)
    $min = $null
    $max = $null
    for ($attempt = 0; $attempt -lt 2; $attempt++) {
        try {
            $min = Read-Point (Com { $Document.GetVariable('EXTMIN') }).Value
            $max = Read-Point (Com { $Document.GetVariable('EXTMAX') }).Value
        } catch { $min = $null; $max = $null }
        $valid = ($null -ne $min -and $null -ne $max -and $min.Count -ge 2 -and $max.Count -ge 2)
        if ($valid) {
            foreach ($value in @($min[0], $min[1], $max[0], $max[1])) {
                if ([math]::Abs([double]$value) -gt 1e15) { $valid = $false }
            }
        }
        if ($valid) {
            $width = [double]$max[0] - [double]$min[0]
            $height = [double]$max[1] - [double]$min[1]
            if ($width -gt 0 -and $height -gt 0) {
                return [ordered]@{ min = $min; max = $max; widthMm = $width; heightMm = $height }
            }
        }
        if ($attempt -eq 0) { try { $null = (Com -TimeoutMs 30000 -Block { $Document.Regen(0) }).Value } catch { } }
    }
    throw 'the drawing has no usable extents (it may be empty); batch plot needs model-space geometry'
}

# The A2 preflight needs the MODEL-space extents even when a paper layout is
# currently active: EXTMIN/EXTMAX are per active space (verified on AutoCAD 2026:
# with a paper layout active they report the paper-space extents, after
# activating Model they report the model-space ones). The layout is switched for
# the read and the previous layout/space is restored afterwards - the caller
# usually runs this on the temporary plot copy, but it is safe on the user's
# drawing too.
function Get-ModelSpaceExtents {
    param($Document)
    $previousLayout = $null
    $previousSpace = $null
    try { $previousLayout = (Com { $Document.ActiveLayout }).Value } catch { $previousLayout = $null }
    try { $previousSpace = [bool](Com { $Document.MSpace }).Value } catch { $previousSpace = $null }
    $modelLayout = $null
    try { $modelLayout = (Com { $Document.Layouts.Item('Model') }).Value } catch { $modelLayout = $null }
    $switched = $false
    if ($null -ne $modelLayout) {
        try {
            $null = Com { $Document.ActiveLayout = $modelLayout }
            $null = Wait-ModelSpace -Document $Document -TimeoutMs 5000
            $switched = $true
        } catch { $switched = $false }
    }
    try {
        return Get-DocumentExtents -Document $Document
    } finally {
        if ($switched) {
            if ($null -ne $previousLayout) {
                try { $null = Com { $Document.ActiveLayout = $previousLayout } } catch { }
            }
            # Setting MSpace to the value it already has throws "invalid mode" on
            # this build, so only touch it when the space really differs.
            $currentSpace = $null
            try { $currentSpace = [bool](Com { $Document.MSpace }).Value } catch { $currentSpace = $null }
            if ($null -ne $previousSpace -and $null -ne $currentSpace -and $currentSpace -ne $previousSpace) {
                try { $null = Com { $Document.MSpace = $previousSpace } } catch { }
            }
        }
    }
}

# The ISO sheet table is shared by batch plotting (which detects the sheet from
# the extents) and by the plot style op (which sets an explicit A0-A4 paper).
# INSUNITS describes what one drawing unit means; EXTMIN/EXTMAX are drawing
# units, not millimetres. A 1:1 plot maps one drawing unit to one paper unit, so
# an inch drawing needs the sheet picked from inches*25.4 and a plot scale of
# 25.4:1 to stay physically 1:1.
function Get-DrawingUnitScale {
    param($Document)
    $insunits = -1
    try { $insunits = [int](Com -TimeoutMs 5000 -Block { $Document.GetVariable('INSUNITS') }).Value } catch { $insunits = -1 }
    $scale = 1.0
    $name = 'millimeters'
    $supported = $true
    switch ($insunits) {
        0 { $scale = 1.0; $name = 'unitless' }
        1 { $scale = 25.4; $name = 'inches' }
        2 { $scale = 304.8; $name = 'feet' }
        3 { $scale = 1609344.0; $name = 'miles' }
        4 { $scale = 1.0; $name = 'millimeters' }
        5 { $scale = 10.0; $name = 'centimeters' }
        6 { $scale = 1000.0; $name = 'meters' }
        7 { $scale = 1000000.0; $name = 'kilometers' }
        8 { $scale = 0.0000254; $name = 'microinches' }
        9 { $scale = 0.0254; $name = 'mils' }
        10 { $scale = 914.4; $name = 'yards' }
        11 { $scale = 1.0e-7; $name = 'angstroms' }
        12 { $scale = 1.0e-6; $name = 'nanometers' }
        13 { $scale = 0.001; $name = 'microns' }
        14 { $scale = 100.0; $name = 'decimeters' }
        15 { $scale = 10000.0; $name = 'decameters' }
        16 { $scale = 100000.0; $name = 'hectometers' }
        default { $scale = 1.0; $name = 'unknown'; $supported = $false }
    }
    return [ordered]@{ insunits = $insunits; name = $name; scaleToMm = $scale; supported = $supported }
}

function Get-PlotSheetTable {
    return @(
        [ordered]@{ Name = 'A4'; Long = 297.0; Short = 210.0; Media = 'ISO_A4_(210.00_x_297.00_MM)' },
        [ordered]@{ Name = 'A3'; Long = 420.0; Short = 297.0; Media = 'ISO_A3_(420.00_x_297.00_MM)' },
        [ordered]@{ Name = 'A2'; Long = 594.0; Short = 420.0; Media = 'ISO_A2_(594.00_x_420.00_MM)' },
        [ordered]@{ Name = 'A1'; Long = 841.0; Short = 594.0; Media = 'ISO_A1_(841.00_x_594.00_MM)' },
        [ordered]@{ Name = 'A0'; Long = 1189.0; Short = 841.0; Media = 'ISO_A0_(1189.00_x_841.00_MM)' }
    )
}

function Get-PlotMediaPlan {
    param([double]$WidthMm, [double]$HeightMm, [string]$Override)
    $sheets = Get-PlotSheetTable
    if ($Override) {
        # An explicit media is still validated: a sheet smaller than the drawing
        # silently clips a 1:1 plot, so report it instead of delivering a cut PDF.
        $overrideSize = Convert-MediaNameToSize $Override
        if ($null -eq $overrideSize) {
            return [ordered]@{ Media = $Override; Detected = $null; PlotSheet = $null; TooLarge = $false; TooLargeDetail = '' }
        }
        $mediaLong = [math]::Max([double]$overrideSize[0], [double]$overrideSize[1])
        $mediaShort = [math]::Min([double]$overrideSize[0], [double]$overrideSize[1])
        $neededLong = [math]::Max($WidthMm, $HeightMm)
        $neededShort = [math]::Min($WidthMm, $HeightMm)
        $fits = ($mediaLong -ge $neededLong + 2) -and ($mediaShort -ge $neededShort + 40)
        $detail = ''
        if (-not $fits) {
            $detail = ('the requested media ' + $Override + ' is ' + [math]::Round($mediaLong, 1) + 'x' + [math]::Round($mediaShort, 1) + ' mm but the drawing is ' + [math]::Round($neededLong, 1) + 'x' + [math]::Round($neededShort, 1) + ' mm; a 1:1 plot would be clipped (DWG To PDF also loses about 34 mm on the short edge)')
        }
        return [ordered]@{
            Media          = $Override
            Detected       = $null
            PlotSheet      = $null
            TooLarge       = (-not $fits)
            TooLargeDetail = $detail
            MediaWidthMm   = [double]$overrideSize[0]
            MediaHeightMm  = [double]$overrideSize[1]
        }
    }
    $neededLong = [math]::Max($WidthMm, $HeightMm)
    $neededShort = [math]::Min($WidthMm, $HeightMm)
    $detected = $null
    foreach ($sheet in $sheets) {
        if ([math]::Abs($neededLong - $sheet.Long) -le $sheet.Long * 0.02 -and [math]::Abs($neededShort - $sheet.Short) -le $sheet.Short * 0.02) {
            $detected = $sheet.Name
            break
        }
    }
    foreach ($sheet in $sheets) {
        # DWG To PDF loses roughly 34 mm on the short edge of every sheet. One
        # size up keeps a 1:1 plot of a standard frame entirely inside the
        # printable area, ready for a centered crop.
        if ($sheet.Long -ge $neededLong + 2 -and $sheet.Short -ge $neededShort + 40) {
            return [ordered]@{ Media = $sheet.Media; Detected = $detected; PlotSheet = $sheet.Name; TooLarge = $false; TooLargeDetail = '' }
        }
    }
    return [ordered]@{ Media = ''; Detected = $detected; PlotSheet = $null; TooLarge = $true; TooLargeDetail = '' }
}

# ------------------------------------------------- plot overflow preflight (A2)
# -PLOT does NOT warn when a 1:N plot is bigger than the device printable area:
# the PDF page keeps the nominal media size, the plot is silently clipped at the
# printable border, and the lost border is invisible in a thumbnail (N1). These
# helpers predict that before the -PLOT command runs. They are pure (no COM) so
# the whole matrix is unit-testable offline.
#
# The margins below were measured on AutoCAD 2026 R25.1 (25.1s, Simplified
# Chinese) on 2026-12-11 by plotting a solid fill covering the whole sheet with
# DWG To PDF.pc3 and reading the visible content box back from the PDF:
#   A2 landscape 594x420 -> 584x386 mm
#   A3 landscape 420x297 -> 410x263 mm
#   A3 portrait  297x420 -> 287x386 mm
# i.e. 5 mm on each side of the paper X axis and 17 mm on each side of the Y
# axis, for every media. Other plot devices were not measured, so the preflight
# is SKIPPED for them (a guessed margin would reject valid plots).
function Get-PlotDeviceMarginsTable {
    # Kept as a function (not a script variable) so the offline test harness can
    # copy the pure helpers out of this file without the script scope.
    return @{
        'dwg to pdf.pc3' = @(5.0, 17.0)
    }
}

function Get-PlotPreflightToleranceMm {
    return 0.5
}

function Get-PlotDeviceMarginMm {
    param([string]$Device)
    $name = ([string]$Device).Trim()
    if (-not $name) { return $null }
    $leaf = $name
    try { $leaf = [System.IO.Path]::GetFileName($name) } catch { }
    $key = $leaf.ToLowerInvariant()
    $table = Get-PlotDeviceMarginsTable
    if ($table.ContainsKey($key)) {
        $pair = $table[$key]
        return [ordered]@{ xMm = [double]$pair[0]; yMm = [double]$pair[1]; device = $leaf; source = 'measured' }
    }
    return $null
}

# Media name -> physical size in mm. Handles the metric names DWG To PDF uses
# ("ISO_A2_(594.00_x_420.00_MM)") and inch-based names, but returns $null for
# pixel/device-defined media (there is no physical size to compare against).
# This is deliberately separate from Convert-MediaNameToSize, which drives the
# batch-plot sheet choice and only knows MM (changing that one would change the
# batch matrix; this one is only read by the preflight).
function Convert-MediaNameToSizeMm {
    param([string]$MediaName)
    $name = ([string]$MediaName).Trim()
    if (-not $name) { return $null }
    $match = [regex]::Match($name, '\(([0-9]+(?:\.[0-9]+)?)_x_([0-9]+(?:\.[0-9]+)?)_(MM|Inches)\)')
    if (-not $match.Success) { return $null }
    $factor = 1.0
    if ($match.Groups[3].Value.ToLowerInvariant() -eq 'inches') { $factor = 25.4 }
    $width = [double]$match.Groups[1].Value * $factor
    $height = [double]$match.Groups[2].Value * $factor
    if ($width -le 0 -or $height -le 0) { return $null }
    return @([math]::Round($width, 3), [math]::Round($height, 3))
}

# Will a 1:N plot of the model-space extents be clipped by the printable area?
# Extents are drawing units; a 1:N -PLOT answer maps N drawing units to 1 paper
# millimetre, so the paper size needed is extents * (a/b) for the answer "a:b".
# `Orientation` is the page orientation the answers ask for ('landscape' or
# 'portrait'); a portrait page rotates the content by 90 degrees, which swaps
# the content width/height on the page.
#
# Returns an ordered map with status fits|overflow|skipped. It never throws for
# the "cannot know" cases (fit scale, paper layout, unknown device/media) - the
# caller decides what a skip means.
function New-PlotPreflight {
    param(
        $ExtentsWidth,
        $ExtentsHeight,
        [string]$ScaleText,
        [string]$MediaName,
        [string]$Device,
        [string]$Orientation,
        [switch]$PaperLayout
    )
    $result = [ordered]@{
        status      = 'skipped'
        reason      = ''
        scale       = [string]$ScaleText
        device      = [string]$Device
        media       = [string]$MediaName
        extentsMm   = $null
        contentMm   = $null
        mediaMm     = $null
        printableMm = $null
        marginsMm   = $null
        overflowMm  = $null
    }
    if ($PaperLayout) { $result.reason = 'paper-layout'; return $result }
    if ($null -eq $ExtentsWidth -or $null -eq $ExtentsHeight) { $result.reason = 'no-extents'; return $result }
    $scale = ([string]$ScaleText).Trim().ToLowerInvariant()
    if (-not $scale -or $scale -eq 'fit') { $result.reason = 'fit-scale'; return $result }
    $ratio = [regex]::Match($scale, '^([0-9]+(?:\.[0-9]+)?):([0-9]+(?:\.[0-9]+)?)$')
    if (-not $ratio.Success) { $result.reason = 'unparsable-scale'; return $result }
    $numerator = [double]$ratio.Groups[1].Value
    $denominator = [double]$ratio.Groups[2].Value
    if ($numerator -le 0 -or $denominator -le 0) { $result.reason = 'unparsable-scale'; return $result }
    $margins = Get-PlotDeviceMarginMm -Device $Device
    if ($null -eq $margins) { $result.reason = 'unknown-device'; return $result }
    $media = Convert-MediaNameToSizeMm -MediaName $MediaName
    if ($null -eq $media -or $media.Count -lt 2) { $result.reason = 'unparsable-media'; return $result }
    $printableWidth = [double]$media[0] - 2.0 * [double]$margins.xMm
    $printableHeight = [double]$media[1] - 2.0 * [double]$margins.yMm
    if ($printableWidth -le 0 -or $printableHeight -le 0) { $result.reason = 'media-smaller-than-margins'; return $result }
    $factor = $numerator / $denominator
    $contentWidth = [double]$ExtentsWidth * $factor
    $contentHeight = [double]$ExtentsHeight * $factor
    if (([string]$Orientation).Trim().ToLowerInvariant() -eq 'portrait') {
        $swap = $contentWidth
        $contentWidth = $contentHeight
        $contentHeight = $swap
    }
    $result.extentsMm = @([math]::Round([double]$ExtentsWidth, 3), [math]::Round([double]$ExtentsHeight, 3))
    $result.contentMm = @([math]::Round($contentWidth, 3), [math]::Round($contentHeight, 3))
    $result.mediaMm = @([double]$media[0], [double]$media[1])
    $result.printableMm = @([math]::Round($printableWidth, 3), [math]::Round($printableHeight, 3))
    $result.marginsMm = @([double]$margins.xMm, [double]$margins.yMm)
    $tolerance = [double](Get-PlotPreflightToleranceMm)
    $overflowWidth = [math]::Max(0.0, $contentWidth - $printableWidth)
    $overflowHeight = [math]::Max(0.0, $contentHeight - $printableHeight)
    if ($overflowWidth -le $tolerance -and $overflowHeight -le $tolerance) {
        $result.status = 'fits'
    } else {
        $result.status = 'overflow'
        $result.overflowMm = @([math]::Round($overflowWidth, 3), [math]::Round($overflowHeight, 3))
    }
    return $result
}

# Sheets that the A2 autoFitPaper may propose, verified against the actual
# DWG To PDF.pc3 media list of AutoCAD 2026 (25.1s) on 2026-12-11:
#   ISO A4/A3/A2/A1 exist in BOTH orientations,
#   ISO A0 exists ONLY as 841x1189 mm - there is no "ISO_A0_(1189.00_x_841.00_MM)"
#   on this device (a plot answered with that name writes no PDF at all, which is
#   how the missing landscape A0 was found while testing the A2 auto-fit path).
# `Get-PlotMediaNames` keeps its historical A0 landscape entry for the other
# callers (they have their own limitations); the preflight only proposes names
# from this measured list so it cannot steer a plot into a non-existent media.
# A0 portrait is offered for the portrait family only.
function Get-PlotFitMediaTable {
    return [ordered]@{
        landscape = @(
            [ordered]@{ sheet = 'A4'; media = 'ISO_A4_(297.00_x_210.00_MM)' },
            [ordered]@{ sheet = 'A3'; media = 'ISO_A3_(420.00_x_297.00_MM)' },
            [ordered]@{ sheet = 'A2'; media = 'ISO_A2_(594.00_x_420.00_MM)' },
            [ordered]@{ sheet = 'A1'; media = 'ISO_A1_(841.00_x_594.00_MM)' }
        )
        portrait = @(
            [ordered]@{ sheet = 'A4'; media = 'ISO_A4_(210.00_x_297.00_MM)' },
            [ordered]@{ sheet = 'A3'; media = 'ISO_A3_(297.00_x_420.00_MM)' },
            [ordered]@{ sheet = 'A2'; media = 'ISO_A2_(420.00_x_594.00_MM)' },
            [ordered]@{ sheet = 'A1'; media = 'ISO_A1_(594.00_x_841.00_MM)' },
            [ordered]@{ sheet = 'A0'; media = 'ISO_A0_(841.00_x_1189.00_MM)' }
        )
    }
}

# Pick the smallest standard A-series sheet of the same orientation family whose
# printable area can hold the already-oriented content. $null when no measured
# sheet is large enough (the caller then reports PLOT_CONTENT_CLIPPED instead of
# silently scaling the plot, because -PLOT would not scale it either).
function Select-PlotFitMedia {
    param([double]$ContentWidthMm, [double]$ContentHeightMm, [string]$Family, [string]$Device)
    $margins = Get-PlotDeviceMarginMm -Device $Device
    if ($null -eq $margins) { return $null }
    $familyKey = 'landscape'
    if (([string]$Family).Trim().ToLowerInvariant() -eq 'portrait') { $familyKey = 'portrait' }
    $table = (Get-PlotFitMediaTable)[$familyKey]
    $candidates = New-Object System.Collections.Generic.List[object]
    foreach ($entry in @($table)) {
        $mediaName = [string]$entry.media
        $size = Convert-MediaNameToSizeMm -MediaName $mediaName
        if ($null -eq $size) { continue }
        $candidates.Add([ordered]@{
            sheet              = [string]$entry.sheet
            media              = $mediaName
            widthMm            = [double]$size[0]
            heightMm           = [double]$size[1]
            printableWidthMm   = [double]$size[0] - 2.0 * [double]$margins.xMm
            printableHeightMm  = [double]$size[1] - 2.0 * [double]$margins.yMm
        })
    }
    $ordered = @($candidates | Sort-Object -Property @{ Expression = { [double]$_.widthMm * [double]$_.heightMm } })
    foreach ($candidate in $ordered) {
        if ($ContentWidthMm -le $candidate.printableWidthMm + (Get-PlotPreflightToleranceMm) -and $ContentHeightMm -le $candidate.printableHeightMm + (Get-PlotPreflightToleranceMm)) {
            return [ordered]@{
                media       = [string]$candidate.media
                sheet       = [string]$candidate.sheet
                widthMm     = [math]::Round([double]$candidate.widthMm, 3)
                heightMm    = [math]::Round([double]$candidate.heightMm, 3)
                printableMm = @([math]::Round([double]$candidate.printableWidthMm, 3), [math]::Round([double]$candidate.printableHeightMm, 3))
            }
        }
    }
    return $null
}

function Get-SafeFileBase([string]$Name) {
    $base = [System.IO.Path]::GetFileNameWithoutExtension($Name)
    $base = $base -replace '[\\/:*?"<>|]', '_'
    if (-not $base) { $base = 'drawing' }
    return $base
}

# ------------------------------------------------------- title block reading
# Batch plot can hand the title-block text of every plotted drawing to the host,
# which puts it into the merged PDF bookmarks and cover page. The host opts in
# with readTitle=true, so the default plot path never scans attributes. INSERT
# attributes are read in model space and in every paper layout's block, reusing
# the same ActiveX getattributes path as the BOM / batch-attr ops.

function Get-CjkText {
    # This worker is ASCII-only on purpose (Windows PowerShell 5.1 reads a
    # BOM-less script as ANSI), so Chinese tag names are built from code points
    # instead of being written literally.
    param([int[]]$CodePoints)
    $text = ''
    foreach ($code in $CodePoints) { $text = $text + [string][char]$code }
    return $text
}

function Get-TitleTagPriority {
    # Tag names from most to least title-like. The caller turns the order into
    # weights and accepts an attribute candidate only above a minimum score:
    # zero-score tags such as BOM "name"/"material"/"design" must never win.
    return @(
        'TITLE',
        (Get-CjkText @(0x56FE, 0x6837, 0x540D, 0x79F0)),  # drawing name (GB title block)
        (Get-CjkText @(0x56FE, 0x540D)),                  # drawing title
        (Get-CjkText @(0x56FE, 0x7EB8, 0x540D, 0x79F0)),  # sheet name
        'DWGNAME',
        'DWGNO',
        (Get-CjkText @(0x56FE, 0x6837, 0x4EE3, 0x53F7)),  # drawing number (GB)
        (Get-CjkText @(0x56FE, 0x53F7)),                  # drawing number
        (Get-CjkText @(0x540D, 0x79F0)),                  # name (also used by BOM tables)
        'NAME'
    )
}

function Get-TitleBlockHints {
    # A block whose name looks like a title block / drawing frame is a likelier
    # title carrier. Matching is case-insensitive for the ASCII hints.
    return @(
        'TITLE',
        (Get-CjkText @(0x6807, 0x9898)),                  # title
        (Get-CjkText @(0x6807, 0x9898, 0x680F)),          # title block / title bar
        (Get-CjkText @(0x56FE, 0x6846)),                  # drawing frame
        'FRAME',
        (Get-CjkText @(0x8FB9, 0x6846))                   # border
    )
}

function Get-TitleScanCode {
    return @'
(progn
  (defun dsh-bt-esc (s) (vl-string-translate (strcat (chr 9) (chr 10) (chr 13)) "   " s))
  (defun dsh-bt-num (v) (if (numberp v) (rtos v 2 4) ""))
  (defun dsh-bt-xy (pt / v)
    (setq v (vl-catch-all-apply 'vlax-variant-value (list pt)))
    (if (vl-catch-all-error-p v)
      (list "" "")
      (progn
        (if (= (type v) 'safearray) (setq v (vlax-safearray->list v)))
        (if (and (= (type v) 'list) (>= (length v) 2))
          (list (dsh-bt-num (car v)) (dsh-bt-num (cadr v)))
          (list "" "")))))
  (setq *dsh-bt-d* (vla-get-activedocument (vlax-get-acad-object)))
  (setq *dsh-bt-out* "")
  (defun dsh-bt-scan (blk lname / o on bn at lst a txt hgt ins xy layer handle)
    (vlax-for o blk
      (setq on (vl-catch-all-apply 'vla-get-objectname (list o)))
      (if (not (vl-catch-all-error-p on))
        (cond
          ((or (= (strcase on) "ACDBBLOCKREFERENCE") (= (strcase on) "ACDBMINSERTBLOCK"))
           (setq bn (vl-catch-all-apply 'vla-get-name (list o)))
           (if (not (vl-catch-all-error-p bn))
             (progn
               (setq at (vl-catch-all-apply 'vla-getattributes (list o)))
               (if (not (vl-catch-all-error-p at))
                 (progn
                   (setq lst (vl-catch-all-apply '(lambda () (vlax-safearray->list (vlax-variant-value at)))))
                   (if (not (vl-catch-all-error-p lst))
                     (foreach a lst
                       (setq *dsh-bt-out* (strcat *dsh-bt-out* "A\t" (dsh-bt-esc lname) "\t" (dsh-bt-esc bn) "\t" (dsh-bt-esc (vla-get-tagstring a)) "\t" (dsh-bt-esc (vla-get-textstring a)) "\n"))
                     )
                   )
                 )
               )
             )
           )
          )
          ((or (= (strcase on) "ACDBTEXT") (= (strcase on) "ACDBMTEXT"))
           (setq txt (vl-catch-all-apply 'vla-get-textstring (list o)))
           (if (not (vl-catch-all-error-p txt))
             (progn
               (setq hgt (vl-catch-all-apply 'vla-get-height (list o)))
               (setq ins (vl-catch-all-apply 'vla-get-insertionpoint (list o)))
               (setq xy (if (vl-catch-all-error-p ins) (list "" "") (dsh-bt-xy ins)))
               (setq layer (vl-catch-all-apply 'vla-get-layer (list o)))
               (setq handle (vl-catch-all-apply 'vla-get-handle (list o)))
               (if (> (strlen txt) 0)
                 (setq *dsh-bt-out* (strcat *dsh-bt-out* "T\t" (dsh-bt-esc lname) "\t"
                   (dsh-bt-esc (if (vl-catch-all-error-p layer) "" layer)) "\t"
                   (dsh-bt-esc (if (vl-catch-all-error-p handle) "" handle)) "\t"
                   (dsh-bt-esc txt) "\t" (car xy) "\t" (cadr xy) "\t"
                   (dsh-bt-num (if (vl-catch-all-error-p hgt) 0 hgt)) "\n"))
               )
             )
           )
          )
        )
      )
    )
  )
  (setq *dsh-bt-lays* (vla-get-layouts *dsh-bt-d*))
  (vlax-for *dsh-bt-lay* *dsh-bt-lays*
    (setq *dsh-bt-ln* (vla-get-name *dsh-bt-lay*))
    (setq *dsh-bt-blk* (vl-catch-all-apply 'vla-get-block (list *dsh-bt-lay*)))
    (if (not (vl-catch-all-error-p *dsh-bt-blk*))
      (dsh-bt-scan *dsh-bt-blk* *dsh-bt-ln*)
    )
  )
  *dsh-bt-out*)
'@
}

function Get-BatchPlotTitleInfo {
    # Returns title/titleSource/titleTag/titleBlock/titleCandidates for one open
    # drawing. Block attributes win when present; otherwise TEXT/MTEXT near a
    # Text is scored heuristically near a title label (line+text title block).
    param($Document, [string]$WantedTag)
    $info = [ordered]@{
        title           = ''
        titleSource     = ''
        titleTag        = ''
        titleBlock      = ''
        titleTagMatched = $false
        titleCandidates = @()
    }
    $scan = Invoke-LispCode -Document $Document -Code (Get-TitleScanCode) -TimeoutMs 30000
    $attrRows = New-Object System.Collections.Generic.List[object]
    $textRows = New-Object System.Collections.Generic.List[object]
    foreach ($line in ([string]$scan.result -split "`n")) {
        $entry = $line.TrimEnd("`r")
        if (-not $entry) { continue }
        $parts = $entry.Split("`t")
        if ($parts.Count -ge 5 -and $parts[0] -eq 'A') {
            $value = [string]$parts[4]
            if (-not $value.Trim()) { continue }
            $attrRows.Add([ordered]@{ layout = [string]$parts[1]; block = [string]$parts[2]; tag = [string]$parts[3]; value = $value })
        } elseif ($parts.Count -ge 8 -and $parts[0] -eq 'T') {
            $text = ([string]$parts[4]).Trim()
            if (-not $text) { continue }
            # Strip common MTEXT formatting codes so the candidate is readable.
            $text = [regex]::Replace($text, '\\[A-Za-z][^;]*;', '')
            $text = $text -replace '\\P', ' ' -replace '\\~', ' '
            $text = $text.Trim()
            if (-not $text) { continue }
            $x = 0.0; $y = 0.0; $height = 0.0
            $null = [double]::TryParse([string]$parts[5], [ref]$x)
            $null = [double]::TryParse([string]$parts[6], [ref]$y)
            $null = [double]::TryParse([string]$parts[7], [ref]$height)
            $textRows.Add([ordered]@{
                layout = [string]$parts[1]
                layer  = [string]$parts[2]
                handle = [string]$parts[3]
                value  = $text
                x = $x; y = $y; height = $height
            })
        }
    }

    $priority = Get-TitleTagPriority
    $weightByTag = @{}
    for ($i = 0; $i -lt $priority.Count; $i++) {
        $key = ([string]$priority[$i]).Trim().ToUpperInvariant()
        if (-not $weightByTag.ContainsKey($key)) { $weightByTag[$key] = ($priority.Count - $i) * 10 }
    }
    $hints = @(Get-TitleBlockHints | ForEach-Object { ([string]$_).Trim().ToUpperInvariant() })
    $wanted = ([string]$WantedTag).Trim().ToUpperInvariant()

    $ranked = New-Object System.Collections.Generic.List[object]
    # A zero-score attribute (BOM column "name"/"material"/"design" or a random
    # tag) used to become the title just because some attribute existed. Only
    # title-like tags above a minimum score are accepted unless the caller asks
    # for one explicit tag.
    $minAttrScore = 30
    $bomBlockHints = @(
        (Get-CjkText @(0x660E, 0x7EC6, 0x8868)),   # parts list / BOM table
        (Get-CjkText @(0x8868, 0x683C)),            # table
        'BOM'
    )
    $rankedMatchedTag = $false
    foreach ($row in $attrRows) {
        $tagUpper = ([string]$row.tag).Trim().ToUpperInvariant()
        if ($wanted -and $tagUpper -ne $wanted) { continue }
        if ($wanted) { $rankedMatchedTag = $true }
        $blockUpper = ([string]$row.block).ToUpperInvariant()
        if (-not $wanted) {
            $fromBom = $false
            foreach ($bomHint in $bomBlockHints) {
                if ($blockUpper.Contains($bomHint)) { $fromBom = $true; break }
            }
            if ($fromBom) { continue }
        }
        $score = 0
        if ($weightByTag.ContainsKey($tagUpper)) { $score = [int]$weightByTag[$tagUpper] }
        foreach ($hint in $hints) {
            if ($blockUpper.Contains($hint)) { $score += 20; break }
        }
        if (-not $wanted -and $score -lt $minAttrScore) { continue }
        $ranked.Add([ordered]@{
            block = [string]$row.block; tag = [string]$row.tag; value = [string]$row.value
            score = $score; source = 'block-attr'
        })
    }
    $info['titleTagMatched'] = $rankedMatchedTag
    if ($wanted -and -not $rankedMatchedTag) {
        Warn ("titleTag '" + [string]$WantedTag + "' did not match any block attribute; falling back to the text heuristic")
    }

    # Heuristic TEXT/MTEXT candidates: prefer values near a title label and
    # title-like words; ignore field labels, dimensions and pure numbers.
    # When no acceptable block attribute was found (no attributes at all, only
    # BOM-ish ones, or an unmatched titleTag) the line+text heuristic is used.
    if ($ranked.Count -eq 0) {
    $titleLabelList = @(
        (Get-CjkText @(0x56FE, 0x540D)),
        (Get-CjkText @(0x56FE, 0x7EB8, 0x540D, 0x79F0)),
        (Get-CjkText @(0x56FE, 0x6837, 0x540D, 0x79F0)),
        (Get-CjkText @(0x6807, 0x9898))
    )
    $fieldList = @(
        (Get-CjkText @(0x8BBE, 0x8BA1)), (Get-CjkText @(0x5BA1, 0x6838)),
        (Get-CjkText @(0x5DE5, 0x827A)), (Get-CjkText @(0x6807, 0x51C6, 0x5316)),
        (Get-CjkText @(0x6279, 0x51C6)), (Get-CjkText @(0x6BD4, 0x4F8B)),
        (Get-CjkText @(0x6750, 0x6599)), (Get-CjkText @(0x91CD, 0x91CF)),
        (Get-CjkText @(0x65E5, 0x671F)), (Get-CjkText @(0x5355, 0x4F4D, 0x540D, 0x79F0)),
        (Get-CjkText @(0x56FE, 0x53F7)), (Get-CjkText @(0x56FE, 0x6837, 0x4EE3, 0x53F7)),
        (Get-CjkText @(0x5236, 0x56FE)), (Get-CjkText @(0x6821, 0x6838)),
        (Get-CjkText @(0x6807, 0x8BB0)), (Get-CjkText @(0x5904, 0x6570)),
        (Get-CjkText @(0x5206, 0x533A)), (Get-CjkText @(0x7B7E, 0x540D)),
        (Get-CjkText @(0x540D, 0x79F0)), (Get-CjkText @(0x5E8F, 0x53F7)),
        (Get-CjkText @(0x6570, 0x91CF)), (Get-CjkText @(0x88C5, 0x7F6E, 0x540D, 0x79F0))
    )
    $nameSuffix = (Get-CjkText @(0x540D, 0x79F0))
    $hintList = @(
        (Get-CjkText @(0x88C5, 0x914D, 0x56FE)), (Get-CjkText @(0x96F6, 0x4EF6, 0x56FE)),
        (Get-CjkText @(0x90E8, 0x4EF6, 0x56FE)), (Get-CjkText @(0x51CF, 0x901F, 0x5668)),
        (Get-CjkText @(0x4F20, 0x52A8)), (Get-CjkText @(0x9F7F, 0x8F6E)),
        (Get-CjkText @(0x7BB1, 0x4F53)), (Get-CjkText @(0x673A, 0x6784)),
        (Get-CjkText @(0x603B, 0x88C5)), (Get-CjkText @(0x88C5, 0x914D))
    )
    $labelSet = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::OrdinalIgnoreCase)
    foreach ($label in $titleLabelList) { $null = $labelSet.Add($label) }
    $fieldSet = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::OrdinalIgnoreCase)
    foreach ($field in $fieldList) { $null = $fieldSet.Add($field) }

    foreach ($row in $textRows) {
        $text = ([string]$row.value).Trim()
        if ($text.Length -lt 2) { continue }
        if ($labelSet.Contains($text) -or $fieldSet.Contains($text)) { continue }
        if ($text.EndsWith($nameSuffix)) { continue }
        if ($text -match '^[\s\d.,:+\-/%=()RrXx]+$') { continue }
        $score = 0
        $reason = @()
        foreach ($hint in $hintList) {
            if ($text.Contains($hint)) { $score += 45; $reason += ('keyword:' + $hint); break }
        }
        if ($row.height -ge 5) { $score += 20; $reason += 'height>=5' }
        elseif ($row.height -ge 3.5) { $score += 10; $reason += 'height>=3.5' }
        $score += [int][math]::Round([double]$row.height * 3)
        if (([string]$row.layer) -match '(?i)TEXT|TITLE|FRAME') { $score += 10; $reason += 'layer' }
        if ($text.Length -ge 5) { $score += 8; $reason += 'length' }
        # A title label (drawing name / sheet name / title) defines the
        # title-block neighborhood. Values elsewhere (BOM material/quantity
        # cells) are noise.
        $nearTitle = $false
        $hasTitleLabel = $false
        foreach ($label in $textRows) {
            if ($null -eq $label) { continue }
            if ([string]$label.layout -ne [string]$row.layout) { continue }
            if (-not $labelSet.Contains(([string]$label.value).Trim())) { continue }
            $hasTitleLabel = $true
            $dx = [double]$row.x - [double]$label.x
            $dy = [double]$row.y - [double]$label.y
            if ($dx -gt -80 -and $dx -lt 200 -and $dy -gt -120 -and $dy -lt 120) {
                $nearTitle = $true
                $score += 80
                $reason += ('near-title-label:' + $label.value)
                break
            }
        }
        if ($hasTitleLabel -and -not $nearTitle) { continue }
        if ($score -le 0) { continue }
        $ranked.Add([ordered]@{
            block = ''; tag = ''; value = $text; score = $score; source = 'text-heuristic'
            handle = [string]$row.handle; layer = [string]$row.layer; height = $row.height
            x = $row.x; y = $row.y
            reason = ($reason -join ',')
        })
    }
    }

    if ($ranked.Count -eq 0) { return $info }
    $sorted = @($ranked | Sort-Object -Property @{ Expression = { [int]$_.score }; Descending = $true }, @{ Expression = { [double]$_.height }; Descending = $true }, @{ Expression = { [string]$_.source }; Descending = $false })
    $candidates = New-Object System.Collections.Generic.List[object]
    foreach ($item in $sorted) {
        if ($candidates.Count -ge 8) { break }
        $candidates.Add([ordered]@{
            block = [string]$item.block; tag = [string]$item.tag; value = [string]$item.value
            source = [string]$item.source; score = [int]$item.score
            handle = [string]$item.handle; layer = [string]$item.layer; height = [double]$item.height
            x = if ($null -ne $item.x) { [double]$item.x } else { $null }
            y = if ($null -ne $item.y) { [double]$item.y } else { $null }
            reason = [string]$item.reason
        })
    }
    $best = $sorted[0]
    $info['title'] = [string]$best.value
    $info['titleSource'] = [string]$best.source
    $info['titleTag'] = [string]$best.tag
    $info['titleBlock'] = [string]$best.block
    $info['titleCandidates'] = $candidates.ToArray()
    return $info
}

function Op-BatchPlot {
    param($App, $a)
    $outputDir = [string]$a.outputDir
    if (-not $outputDir) { throw 'outputDir is required for batch plotting' }
    $outputDir = [System.IO.Path]::GetFullPath($outputDir)
    if (-not (Test-Path -LiteralPath $outputDir)) { New-Item -ItemType Directory -Force -Path $outputDir | Out-Null }

    $layoutName = 'Model'
    if ($a.layout) { $layoutName = [string]$a.layout }
    $wantPreviewPng = $false
    if ($null -ne $a.previewPng) { $wantPreviewPng = ConvertTo-BoolStrict -Value $a.previewPng -Label 'previewPng' }
    $previewSize = 'fhd'
    if ($null -ne $a.previewSize -and ([string]$a.previewSize).Trim()) { $previewSize = ([string]$a.previewSize).Trim().ToLowerInvariant() }
    # Title-block text for the merged PDF bookmarks/cover is opt-in: the default
    # batch plot does no attribute scan at all.
    $wantReadTitle = $false
    if ($null -ne $a.readTitle) { $wantReadTitle = ConvertTo-BoolStrict -Value $a.readTitle -Label 'readTitle' }
    $titleTagFilter = ''
    if ($null -ne $a.titleTag) { $titleTagFilter = ([string]$a.titleTag).Trim() }
    # The layouts batch workflow is driven by the host (one export_pdf per paper
    # layout); this worker op only plots Model space, so previewPng cannot apply
    # there. Say so instead of silently ignoring it.
    if ($null -ne $a.layouts -and $wantPreviewPng) {
        Warn 'previewPng is only supported for the Model batch plot; layouts mode ignores it'
    }
    if ($layoutName -ne 'Model') {
        throw ("batch plot only supports the Model layout in this version (requested '$layoutName'); use cad_file export_pdf for a paper-space layout.")
    }

    $requests = New-Object System.Collections.Generic.List[object]
    # An EMPTY array for one of the two inputs is not an error: callers (and the
    # host's cad_package) legitimately name only one side. The input contract is
    # enforced at the tool entry (where an explicitly empty user array is rejected);
    # here the final check below catches "nothing at all was provided".
    if ($null -ne $a.drawings) {
        $drawingValues = @($a.drawings)
        foreach ($value in $drawingValues) {
            $name = ([string]$value).Trim()
            if ($name) { $requests.Add([ordered]@{ Kind = 'drawing'; Name = $name; Path = $null }) }
        }
    }
    if ($null -ne $a.paths) {
        $pathValues = @($a.paths)
        foreach ($value in $pathValues) {
            $name = ([string]$value).Trim()
            if ($name) { $requests.Add([ordered]@{ Kind = 'path'; Name = $name; Path = $name }) }
        }
    }
    if ($requests.Count -eq 0) { throw 'pass drawings (names of open drawings) or paths (DWG files) to plot' }

    # Progress/cancel state for the host panel: one frame before the first item
    # and one after every item, plus an optional cancel flag file that is checked
    # before each item starts. Cancelling never throws, so the cleanup below (the
    # temporary drawings and folder) still runs its normal path.
    $total = $requests.Count
    $done = 0
    $lastOk = 0
    $lastFailed = 0
    $cancelled = $false
    $cancelledBefore = ''
    $cancelFile = ''
    if ($null -ne $a.cancelFile -and ([string]$a.cancelFile).Trim()) { $cancelFile = ([string]$a.cancelFile).Trim() }
    Write-ProgressFrame @{ phase = 'batch_plot'; done = 0; total = $total; label = ''; ok = 0; failed = 0 }

    $previousDoc = $null
    try { $previousDoc = $App.ActiveDocument } catch { }
    $results = New-Object System.Collections.Generic.List[object]
    $failures = New-Object System.Collections.Generic.List[object]
    $openedDocs = New-Object System.Collections.Generic.List[object]
    $tempRoot = Join-Path $env:TEMP ('dsh-cad-batch-' + [guid]::NewGuid().ToString('N').Substring(0, 8))
    # Every temporary plot copy is tracked for cleanup: copies next to the source
    # drawings keep relative xrefs resolvable and must be removed afterwards.
    $plotCopies = New-Object System.Collections.Generic.List[object]
    $usedNames = @{}
    $unitWarnings = @{}
    # Plot answers: the style catalog is scanned at most once per batch, and the
    # legacy-answers warning is reported once instead of once per drawing.
    $styleCatalog = $null
    $batchLegacyWarned = $false
    $clock = [System.Diagnostics.Stopwatch]::StartNew()

    foreach ($request in $requests) {
        if ($cancelFile -and (Test-Path -LiteralPath $cancelFile)) {
            $cancelled = $true
            $cancelledBefore = $request.Name
            break
        }
        $targetName = $request.Name
        $fileOk = 0
        $fileFailed = 0
        $displayName = ''
        try {
            $doc = $null
            $openedByTool = $false
            $temporaryCopy = $false
            $displayName = ''
            $sourcePath = ''
            $requestedPath = ''
            if ($request.Kind -eq 'drawing') {
                $openDoc = Find-OpenDocument -App $App -Name $request.Name
                if ($null -eq $openDoc) {
                    throw ("no open drawing matches '" + $request.Name + "'. " + (Format-OpenDrawingNames -App $App) + ' Open it first or pass it in paths.')
                }
                $displayName = [string](Com { $openDoc.Name }).Value
                $sourcePath = [string](Com { $openDoc.FullName }).Value
                $openSaved = $false
                try { $openSaved = [bool](Com { $openDoc.Saved }).Value } catch { }
                if ($openSaved -and $sourcePath -and (Test-Path -LiteralPath $sourcePath)) {
                    # Saved drawing: plot a temporary copy so the open document is
                    # never marked as modified by the plot command.
                    $requestedPath = $sourcePath
                    $temporaryCopy = $true
                } else {
                    # Unsaved changes exist, so the in-memory drawing is the truth.
                    $doc = $openDoc
                }
            } else {
                $requestedPath = [System.IO.Path]::GetFullPath($request.Path)
                if (-not (Test-Path -LiteralPath $requestedPath)) { throw ("file not found: " + $requestedPath) }
                $displayName = [System.IO.Path]::GetFileName($requestedPath)
                $sourcePath = $requestedPath
                $temporaryCopy = $true
            }
            if ($temporaryCopy) {
                # The copy lives next to the source DWG first: AutoCAD resolves
                # relative xrefs/images against the drawing folder, so a %TEMP%
                # copy silently loses them. TEMP is only the fallback.
                $copyPath = ''
                $copySameDir = $false
                $sourceDir = ''
                try { $sourceDir = [System.IO.Path]::GetDirectoryName($requestedPath) } catch { $sourceDir = '' }
                $copyBase = Get-SafeFileBase $displayName
                $uniqueBase = 'dsh-batch-' + [guid]::NewGuid().ToString('N').Substring(0, 8)
                if ($sourceDir) {
                    try {
                        $candidate = Join-Path $sourceDir ($uniqueBase + '.dwg')
                        Copy-Item -LiteralPath $requestedPath -Destination $candidate -Force -ErrorAction Stop
                        $copyPath = $candidate
                        $copySameDir = $true
                    } catch {
                        Warn ('the drawing folder is not writable, so the temporary plot copy goes to TEMP (relative xrefs may not resolve): ' + $_.Exception.Message)
                        $copyPath = ''
                    }
                }
                if (-not $copyPath) {
                    if (-not (Test-Path -LiteralPath $tempRoot)) { New-Item -ItemType Directory -Force -Path $tempRoot | Out-Null }
                    $copyPath = Join-Path $tempRoot ($copyBase + '.dwg')
                    $copyIndex = 2
                    while (Test-Path -LiteralPath $copyPath) {
                        $copyPath = Join-Path $tempRoot ($copyBase + '-' + $copyIndex + '.dwg')
                        $copyIndex += 1
                    }
                    Copy-Item -LiteralPath $requestedPath -Destination $copyPath -Force
                }
                $plotCopies.Add([ordered]@{ path = $copyPath; sameDir = $copySameDir })
                $opened = Open-DocumentByPath -App $App -Path $copyPath
                $doc = $opened.Document
                $openedByTool = $opened.Opened
                if ($openedByTool) { $openedDocs.Add($doc) }
            }
            $null = Com { $App.ActiveDocument = $doc }
            $null = Wait-ModelSpace -Document $doc -TimeoutMs 5000
            $extents = Get-DocumentExtents -Document $doc
            # EXTMIN/EXTMAX are drawing units. Convert them to millimetres for the
            # sheet choice and plot at scaleToMm:1 so an inch/metre drawing is not
            # delivered 25.4x / 1000x too small.
            $units = Get-DrawingUnitScale -Document $doc
            if (-not $units.supported -and -not $unitWarnings.ContainsKey([string]$units.insunits)) {
                $unitWarnings[[string]$units.insunits] = $true
                Warn ('drawing unit INSUNITS=' + [string]$units.insunits + ' is not a linear unit; the extents are treated as millimetres for the sheet choice')
            }
            $unitScale = [double]$units.scaleToMm
            $widthMm = [double]$extents.widthMm * $unitScale
            $heightMm = [double]$extents.heightMm * $unitScale
            $plotScaleText = '1:1'
            $invariant = [System.Globalization.CultureInfo]::InvariantCulture
            if ([math]::Abs($unitScale - 1.0) -gt 1.0e-9) {
                $plotScaleText = $unitScale.ToString('0.############', $invariant) + ':1'
            }
            $plan = Get-PlotMediaPlan -WidthMm $widthMm -HeightMm $heightMm -Override ([string]$a.media)
            if ($plan.TooLarge) {
                $detail = [string]$plan.TooLargeDetail
                if (-not $detail) {
                    $detail = ('the drawing is larger than an A0 sheet (' + [math]::Round($widthMm, 1) + 'x' + [math]::Round($heightMm, 1) + ' mm at 1:1), so no standard sheet fits')
                }
                throw ($detail + '; use a smaller scale or cad_file export_pdf with an explicit paperSize')
            }
            $orientation = '_L'
            if ($heightMm -gt $widthMm) { $orientation = '_P' }
            $drawingName = $displayName
            if (-not $drawingName) { $drawingName = [string](Com { $doc.Name }).Value }
            $base = Get-SafeFileBase $drawingName
            if ($usedNames.ContainsKey($base)) {
                $usedNames[$base] = $usedNames[$base] + 1
                $base = $base + '-' + $usedNames[$base]
            } else { $usedNames[$base] = 1 }
            $pdfPath = Join-Path $outputDir ($base + '.pdf')
            if (Test-Path -LiteralPath $pdfPath) { Remove-Item -LiteralPath $pdfPath -Force }
            $pdfBase = ($pdfPath.Substring(0, $pdfPath.Length - 4)) -replace '\\', '/'

            # Same answer builder as export_pdf (model profile). The batch plot
            # used to hard-code the lineweight answer, so batch PDFs had no
            # line widths either; now each drawing follows its own Model layout.
            $batchLayout = $null
            try { $batchLayout = (Com { $doc.Layouts.Item($layoutName) }).Value } catch { $batchLayout = $null }
            $batchToggles = Resolve-PlotToggles -Explicit $a -LayoutSettings (Get-LayoutPlotSettings -Layout $batchLayout) -Profile 'model'
            if (-not $batchLegacyWarned) {
                foreach ($plotWarning in @($batchToggles.warnings)) {
                    if ($plotWarning) { Warn ([string]$plotWarning); $batchLegacyWarned = $true }
                }
            }
            if ($batchToggles.styleSheet) {
                if ($null -eq $styleCatalog) { $styleCatalog = Get-PlotStyleCatalogCached -App $App }
                $batchToggles['styleSheet'] = Resolve-PlotStyleTable -Style $batchToggles.styleSheet -Catalog $styleCatalog
            }
            $batchPlot = New-PlotAnswers -Profile 'model' -Spec ([ordered]@{
                layout           = $layoutName
                device           = 'DWG To PDF.pc3'
                media            = [string]$plan.Media
                orientation      = $orientation
                upsideDown       = '_N'
                area             = '_E'
                scale            = $plotScaleText
                offset           = '_C'
                fileName         = $pdfBase
                plotStyles       = $batchToggles.plotStyles
                styleSheet       = $batchToggles.styleSheet
                lineweights      = $batchToggles.lineweights
                scaleLineweights = $batchToggles.scaleLineweights
            })
            $batchArgText = ($batchPlot.answers | ForEach-Object { '"' + $_.Replace('\', '\\').Replace('"', '\"') + '"' }) -join ' '
            $savedBefore = $true
            try { $savedBefore = [bool](Com { $doc.Saved }).Value } catch { }
            $plotSw = [System.Diagnostics.Stopwatch]::StartNew()
            # Journal FILEDIA/BACKGROUNDPLOT before the LISP lowers them; if this
            # drawing is interrupted they stay 0 until the next cad_* call.
            $plotVarsBefore = Read-PlotVars -Document $doc
            Write-PlotVarJournal -Vars $plotVarsBefore
            $code = @"
(setq *dsh-bp-oldf* (getvar "FILEDIA"))
(setq *dsh-bp-oldb* (getvar "BACKGROUNDPLOT"))
(setvar "FILEDIA" 0)
(setvar "BACKGROUNDPLOT" 0)
(setq *dsh-bp-r* (vl-catch-all-apply '(lambda () (command "_.-PLOT" $batchArgText))))
(setvar "FILEDIA" *dsh-bp-oldf*)
(setvar "BACKGROUNDPLOT" *dsh-bp-oldb*)
(if (vl-catch-all-error-p *dsh-bp-r*) (strcat "ERR " (vl-catch-all-error-message *dsh-bp-r*)) "OK")
"@
            try {
                $invoke = Invoke-LispCode -Document $doc -Code $code -TimeoutMs 90000
                if ($invoke.result -and $invoke.result.StartsWith('ERR ')) {
                    throw ('the command-line plot failed: ' + $invoke.result.Substring(4).Trim())
                }
            } catch {
                try {
                    $state = (Com -TimeoutMs 2000 -Block { $doc.GetVariable('CMDACTIVE') }).Value
                    if ($null -ne $state -and [int]$state -ne 0) { $null = Invoke-AcadEsc -Presses 2 -App $App }
                } catch { }
                throw
            } finally {
                # The LISP restores the variables itself when it runs to the end;
                # repair them here when this drawing was interrupted so the next
                # drawing in the batch starts from the original values.
                try { $null = Complete-PlotVarJournal -Document $doc -Expected $plotVarsBefore } catch { }
            }
            $waitSw = [System.Diagnostics.Stopwatch]::StartNew()
            $prevLength = -1
            $stable = 0
            while ($waitSw.ElapsedMilliseconds -lt 60000) {
                if (Test-Path -LiteralPath $pdfPath) {
                    $len = (Get-Item -LiteralPath $pdfPath).Length
                    if ($len -gt 0 -and $len -eq $prevLength) {
                        $stable++
                        if ($stable -ge 2) { break }
                    } else { $stable = 0 }
                    $prevLength = $len
                }
                Start-Sleep -Milliseconds 250
            }
            if (-not (Test-Path -LiteralPath $pdfPath)) {
                throw ("no PDF was produced for '" + $drawingName + "' (media '" + $plan.Media + "'); check that the media name exists in DWG To PDF.pc3")
            }
            $header = ''
            $fs = [System.IO.File]::OpenRead($pdfPath)
            try {
                $buf = New-Object byte[] 4
                $n = $fs.Read($buf, 0, 4)
                if ($n -gt 0) { $header = -join ($buf[0..($n - 1)] | ForEach-Object { [char]$_ }) }
            } finally { $fs.Close() }
            if ($header -ne '%PDF') { throw ("the plot wrote '$pdfPath' but it is not a PDF") }
            # Optional delivery preview: a PNG of the same drawing next to the PDFs
            # (under outputDir\<preview folder>). A failure only warns; the PDF item
            # itself stays successful.
            $pngPath = ''
            $pngBytes = $null
            $pngSize = $null
            if ($wantPreviewPng) {
                # Op-Preview only supports the Model layout, so make sure the temp
                # copy is on the Model tab before asking for the raster.
                try {
                    $modelLayout = (Com { $doc.Layouts.Item('Model') }).Value
                    if ($null -ne $modelLayout) { $null = Com { $doc.ActiveLayout = $modelLayout } }
                } catch { Warn ('preview PNG: could not activate the Model layout: ' + $_.Exception.Message) }
                $previewDir = Join-Path $outputDir ([string][char]0x9884 + [string][char]0x89C8)
                try {
                    if (-not (Test-Path -LiteralPath $previewDir)) { New-Item -ItemType Directory -Force -Path $previewDir | Out-Null }
                    $pngTarget = Join-Path $previewDir ($base + '.png')
                    # The PDFs above are plotted synchronously (BACKGROUNDPLOT=0 in the
                    # LISP); give AutoCAD a short pause before the raster plot and let
                    # the helper retry once so a lingering plot job cannot wedge it.
                    Start-Sleep -Milliseconds 500
                    $previewArguments = [pscustomobject]@{ path = $pngTarget; size = $previewSize; view = 'extents'; plotWithLineweights = [bool]$batchPlot.lineweights }
                    $preview = Invoke-PreviewWithRetry -App $App -Arguments $previewArguments
                    $pngPath = [string]$preview.path
                    $pngBytes = [int]$preview.bytes
                    $pngSize = [string]$preview.size
                } catch {
                    Warn ('preview PNG for ' + $drawingName + ' failed: ' + $_.Exception.Message)
                    $pngPath = ''
                    $pngBytes = $null
                    $pngSize = $null
                }
            }
            # Optional title-block read, after the plot and before the temporary
            # copy is closed. A scan failure only warns: the PDF item is already
            # good and the host falls back to the file name.
            $titleInfo = $null
            if ($wantReadTitle) {
                try {
                    $titleInfo = Get-BatchPlotTitleInfo -Document $doc -WantedTag $titleTagFilter
                } catch {
                    Warn ('reading the title block of ' + $drawingName + ' failed: ' + $_.Exception.Message)
                    $titleInfo = [ordered]@{ title = ''; titleSource = ''; titleTag = ''; titleBlock = ''; titleCandidates = @() }
                }
            }
            $savedAfter = $true
            try { $savedAfter = [bool](Com { $doc.Saved }).Value } catch { }
            # A4: the device page the plot produced (the sheet the media name
            # carries), as opposed to the host's cropped content page. $null for
            # device-defined media that has no physical size in its name.
            $devicePageSizeMm = $null
            $deviceSize = Convert-MediaNameToSizeMm -MediaName ([string]$plan.Media)
            if ($null -ne $deviceSize) { $devicePageSizeMm = @([double]$deviceSize[0], [double]$deviceSize[1]) }
            $resultEntry = [ordered]@{
                    name            = $drawingName
                    path            = $(if ($sourcePath) { $sourcePath } else { [string](Com { $doc.FullName }).Value })
                    pdfPath         = $pdfPath
                    bytes           = (Get-Item -LiteralPath $pdfPath).Length
                    widthMm         = [math]::Round($widthMm, 3)
                    heightMm        = [math]::Round($heightMm, 3)
                    drawingWidthMm  = [math]::Round($extents.widthMm, 3)
                    drawingHeightMm = [math]::Round($extents.heightMm, 3)
                    units           = $units
                    min             = $extents.min
                    max             = $extents.max
                    sheet           = $plan.Detected
                    plotSheet       = $plan.PlotSheet
                    media           = $plan.Media
                    devicePageSizeMm = $devicePageSizeMm
                    orientation     = $orientation
                    scale           = $plotScaleText
                    plotWithLineweights = [bool]$batchPlot.lineweights
                    plotWithPlotStyles  = [bool]$batchPlot.plotStyles
                    styleSheet          = [string]$batchPlot.styleSheet
                    plotAnswersVersion  = [int]$batchPlot.version
                    drawingModified = (-not $temporaryCopy -and $savedBefore -and -not $savedAfter)
                    temporaryCopy   = $temporaryCopy
                    sourceUntouched = $temporaryCopy
                    openedByTool    = $openedByTool
                    elapsedMs       = [int]$plotSw.ElapsedMilliseconds
                }
            if ($wantPreviewPng) {
                $resultEntry['pngPath'] = $pngPath
                $resultEntry['pngBytes'] = $pngBytes
                $resultEntry['pngSize'] = $pngSize
            }
            # The title fields only exist when the host asked for them, so the
            # default batch-plot result keeps its old shape.
            if ($wantReadTitle) {
                $resultEntry['title'] = [string]$titleInfo.title
                $resultEntry['titleSource'] = [string]$titleInfo.titleSource
                $resultEntry['titleTag'] = [string]$titleInfo.titleTag
                $resultEntry['titleBlock'] = [string]$titleInfo.titleBlock
                $resultEntry['titleCandidates'] = @($titleInfo.titleCandidates)
            }
            $results.Add($resultEntry)
            $fileOk = 1
        } catch {
            $failures.Add([ordered]@{ target = $targetName; error = $_.Exception.Message })
            $fileFailed = 1
        }
        $done += 1
        $lastOk += $fileOk
        $lastFailed += $fileFailed
        $label = $targetName
        if ($displayName) { $label = [string]$displayName }
        Write-ProgressFrame @{ phase = 'batch_plot'; done = $done; total = $total; label = $label; ok = $lastOk; failed = $lastFailed }
        # A host may cancel in response to that frame (for example a user clicking
        # Cancel while the item finishes). Poll briefly for the flag so such a
        # cancel is honoured instead of losing the race with the loop.
        if ($cancelFile -and $done -lt $total) {
            $graceSw = [System.Diagnostics.Stopwatch]::StartNew()
            while ($graceSw.ElapsedMilliseconds -lt 250) {
                if (Test-Path -LiteralPath $cancelFile) { break }
                Start-Sleep -Milliseconds 25
            }
        }
    }

    if ($null -ne $previousDoc) {
        try { $null = Com { $App.ActiveDocument = $previousDoc } } catch { }
    }
    $closed = @()
    foreach ($doc in $openedDocs) {
        try {
            $name = [string](Com { $doc.Name }).Value
            $null = (Com -TimeoutMs 15000 -Block { $doc.Close($false) }).Value
            $closed += $name
        } catch {
            Warn ('could not close a drawing opened for plotting: ' + $_.Exception.Message)
        }
        Start-Sleep -Milliseconds 300
    }
    # Remove the temporary plot copies. The same-folder copies are what keeps
    # relative xrefs resolvable; they carry a dsh-batch-<hex> name, so no user
    # file can be hit by this cleanup.
    foreach ($copyInfo in $plotCopies) {
        $copyFile = [string]$copyInfo.path
        if (-not $copyFile) { continue }
        $copySw = [System.Diagnostics.Stopwatch]::StartNew()
        while ($copySw.ElapsedMilliseconds -lt 8000 -and (Test-Path -LiteralPath $copyFile)) {
            try { Remove-Item -LiteralPath $copyFile -Force -ErrorAction Stop } catch { Start-Sleep -Milliseconds 250 }
        }
        if (Test-Path -LiteralPath $copyFile) { Warn ('could not remove the temporary plot copy ' + $copyFile + '; delete it manually') }
    }
    if (Test-Path -LiteralPath $tempRoot) {
        Start-Sleep -Milliseconds 500
        try { Remove-Item -LiteralPath $tempRoot -Recurse -Force -ErrorAction Stop }
        catch { Warn ('could not remove the temporary plot folder ' + $tempRoot + ': ' + $_.Exception.Message) }
    }
    return [ordered]@{
        outputDir       = $outputDir
        count           = $results.Count
        results         = $results
        failures        = $failures
        closed          = $closed
        cancelled       = $cancelled
        cancelledBefore = $cancelledBefore
        plotAnswersVersion = [int]$script:PlotAnswersVersion
        done            = $done
        total           = $total
        elapsedMs       = [int]$clock.ElapsedMilliseconds
    }
}

# ---------------------------------------------------------------- plot styles
# Plot style tables (CTB/STB), lineweights and the page setup are plain ActiveX
# properties on Layout, so this op needs no plotting and never touches the
# drawing geometry. No dialog or command-line prompt is involved.
#
# Style files are looked up in the folders AutoCAD itself searches: the printer
# style sheet path from Preferences, the per-user roaming profile
# (%APPDATA%\Autodesk\AutoCAD 2026\R25.1\chs\Plotters\Plot Styles) and the
# install folders found through the registry and Program Files.

function Add-PlotStyleDir {
    param($List, $Seen, [string]$Path)
    if (-not $Path) { return }
    $dir = $Path.Trim().Trim('"')
    if (-not $dir) { return }
    try {
        if (-not (Test-Path -LiteralPath $dir -PathType Container)) { return }
        $resolved = (Resolve-Path -LiteralPath $dir).Path
    } catch { return }
    if (-not $resolved) { return }
    if (-not $Seen.Add($resolved)) { return }
    $List.Add($resolved)
}

function Get-PlotStyleCatalog {
    param($App)
    $dirs = New-Object System.Collections.Generic.List[string]
    $seenDirs = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::OrdinalIgnoreCase)

    # 1) The search path AutoCAD uses for printer style sheets (semicolon separated).
    if ($null -ne $App) {
        try {
            $searchPath = [string](Com -TimeoutMs 5000 -Block { $App.Preferences.Files.PrinterStyleSheetPath }).Value
            foreach ($part in @($searchPath -split ';')) { Add-PlotStyleDir -List $dirs -Seen $seenDirs -Path $part }
        } catch { }
    }

    # 2) Per-user roaming profile, e.g.
    #    %APPDATA%\Autodesk\AutoCAD 2026\R25.1\chs\Plotters\Plot Styles
    if ($env:APPDATA) {
        $autodeskRoot = Join-Path $env:APPDATA 'Autodesk'
        if (Test-Path -LiteralPath $autodeskRoot) {
            $products = New-Object System.Collections.Generic.List[string]
            foreach ($name in @('AutoCAD 2027', 'AutoCAD 2026', 'AutoCAD 2025', 'AutoCAD 2024')) { $products.Add((Join-Path $autodeskRoot $name)) }
            try {
                foreach ($item in @(Get-ChildItem -LiteralPath $autodeskRoot -Directory -Filter 'AutoCAD*' -ErrorAction SilentlyContinue)) {
                    if ($products -notcontains $item.FullName) { $products.Add($item.FullName) }
                }
            } catch { }
            foreach ($product in $products) {
                if (-not (Test-Path -LiteralPath $product)) { continue }
                try {
                    foreach ($release in @(Get-ChildItem -LiteralPath $product -Directory -Filter 'R*' -ErrorAction SilentlyContinue)) {
                        try {
                            foreach ($language in @(Get-ChildItem -LiteralPath $release.FullName -Directory -ErrorAction SilentlyContinue)) {
                                Add-PlotStyleDir -List $dirs -Seen $seenDirs -Path (Join-Path $language.FullName 'Plotters\Plot Styles')
                            }
                        } catch { }
                    }
                } catch { }
            }
        }
    }

    # 3) Install folders: the registry install locations first (this build lives
    #    in D:\Program Files\AutoCAD 2026), then the usual Program Files layouts.
    foreach ($hive in @('HKLM:\SOFTWARE\Autodesk\AutoCAD', 'HKCU:\SOFTWARE\Autodesk\AutoCAD')) {
        if (-not (Test-Path -LiteralPath $hive)) { continue }
        try {
            foreach ($release in @(Get-ChildItem -LiteralPath $hive -ErrorAction SilentlyContinue)) {
                foreach ($product in @(Get-ChildItem -LiteralPath $release.PSPath -ErrorAction SilentlyContinue)) {
                    $location = ''
                    try { $location = [string](Get-ItemProperty -LiteralPath $product.PSPath -ErrorAction Stop).AcadLocation } catch { }
                    if ($location) { Add-PlotStyleDir -List $dirs -Seen $seenDirs -Path (Join-Path $location 'Plotters\Plot Styles') }
                }
            }
        } catch { }
    }
    $programRoots = New-Object System.Collections.Generic.List[string]
    foreach ($root in @($env:ProgramFiles, ${env:ProgramFiles(x86)}, $env:ProgramW6432)) {
        if (-not $root) { continue }
        if ($programRoots -notcontains $root) { $programRoots.Add($root) }
        try {
            $autodesk = Join-Path $root 'Autodesk'
            if ($programRoots -notcontains $autodesk) { $programRoots.Add($autodesk) }
        } catch { }
    }
    if (Test-Path -LiteralPath 'D:\Program Files\AutoCAD 2026') { $programRoots.Add('D:\Program Files\AutoCAD 2026') }
    if (Test-Path -LiteralPath 'D:\Program Files\AutoCAD 2027') { $programRoots.Add('D:\Program Files\AutoCAD 2027') }
    foreach ($root in $programRoots) {
        if (-not (Test-Path -LiteralPath $root)) { continue }
        try {
            foreach ($item in @(Get-ChildItem -LiteralPath $root -Directory -Filter 'AutoCAD*' -ErrorAction SilentlyContinue)) {
                Add-PlotStyleDir -List $dirs -Seen $seenDirs -Path (Join-Path $item.FullName 'Plotters\Plot Styles')
            }
        } catch { }
    }

    $ctb = New-Object System.Collections.Generic.List[string]
    $stb = New-Object System.Collections.Generic.List[string]
    $files = @{}
    $incomplete = $false
    foreach ($dir in $dirs) {
        try {
            foreach ($file in @(Get-ChildItem -LiteralPath $dir -File -ErrorAction Stop)) {
                $extension = [System.IO.Path]::GetExtension($file.Name).ToLowerInvariant()
                if ($extension -ne '.ctb' -and $extension -ne '.stb') { continue }
                if ($files.ContainsKey($file.Name)) { continue }
                $files[$file.Name] = $file.FullName
                if ($extension -eq '.ctb') { $ctb.Add($file.Name) } else { $stb.Add($file.Name) }
            }
        } catch { $incomplete = $true }
    }
    return [pscustomobject]@{
        dirs       = @($dirs)
        ctb        = @($ctb | Sort-Object)
        stb        = @($stb | Sort-Object)
        files      = $files
        incomplete = $incomplete
    }
}

function Get-LayoutPlotSettings {
    param($Layout)
    $name = ''
    try { $name = [string](Com { $Layout.Name }).Value } catch { }
    $style = ''
    try { $style = [string](Com { $Layout.StyleSheet }).Value } catch { }
    $withPlotStyles = $null
    try { $withPlotStyles = [bool](Com { $Layout.PlotWithPlotStyles }).Value } catch { }
    $withLineweights = $null
    try { $withLineweights = [bool](Com { $Layout.PlotWithLineweights }).Value } catch { }
    $scaledLineweights = $null
    try { $scaledLineweights = [bool](Com { $Layout.ScaleLineweights }).Value } catch { }
    $showPlotStyles = $null
    try { $showPlotStyles = [bool](Com { $Layout.ShowPlotStyles }).Value } catch { }
    $media = ''
    try { $media = [string](Com { $Layout.CanonicalMediaName }).Value } catch { }
    # A4: the plot device decides which canonical media names exist. Reading it
    # with the rest of the page setup lets the caller see which device rejected a
    # sheet (N9: an ISO A2 on "OneNote (Desktop)" fails silently in warnings).
    $device = ''
    try { $device = [string](Com { $Layout.ConfigName }).Value } catch { }
    $rotation = $null
    try { $rotation = [int](Com { $Layout.PlotRotation }).Value } catch { }
    return [ordered]@{
        name                = $name
        style               = $style
        plotWithPlotStyles  = $withPlotStyles
        plotWithLineweights = $withLineweights
        scaleLineweights    = $scaledLineweights
        showPlotStyles      = $showPlotStyles
        canonicalMediaName  = $media
        configName          = $device
        plotRotation        = $rotation
    }
}

function Test-LayoutPlotChanged {
    param($Before, $After)
    # A4: `configName` is included because switchDevice=true really changes the
    # plot device, and that change must be saved with the rest of the page setup.
    foreach ($key in @('style', 'plotWithPlotStyles', 'plotWithLineweights', 'scaleLineweights', 'showPlotStyles', 'canonicalMediaName', 'configName', 'plotRotation')) {
        $old = $Before[$key]
        $new = $After[$key]
        if ($null -eq $old -and $null -eq $new) { continue }
        if ($null -eq $old -or $null -eq $new) { return $true }
        if ([string]$old -ne [string]$new) { return $true }
    }
    return $false
}

function Op-PlotStyle {
    param($App, $a)
    $clock = [System.Diagnostics.Stopwatch]::StartNew()
    $action = 'list'
    if ($null -ne $a.action -and ([string]$a.action).Trim()) { $action = ([string]$a.action).Trim().ToLowerInvariant() }
    if (@('list', 'check', 'apply') -notcontains $action) {
        throw ("action must be list, check or apply (got '" + [string]$a.action + "')")
    }
    $dryRun = $false
    if ($null -ne $a.dryRun) { $dryRun = ConvertTo-BoolStrict -Value $a.dryRun -Label 'dryRun' }

    $styleText = ''
    if ($null -ne $a.style) { $styleText = ([string]$a.style).Trim() }
    $styleValue = $null
    if ($styleText) { $styleValue = $styleText }

    $catalog = $null
    $stylesPayload = $null
    if ($action -ne 'check') {
        $catalog = Get-PlotStyleCatalog -App $App
        $stylesPayload = [ordered]@{ dirs = @($catalog.dirs); ctb = @($catalog.ctb); stb = @($catalog.stb); incomplete = [bool]$catalog.incomplete }
    }
    if ($action -eq 'list') {
        return [ordered]@{
            action    = 'list'
            style     = $styleValue
            files     = @()
            styles    = $stylesPayload
            incomplete = [bool]$catalog.incomplete
            failures  = @()
            closed    = @()
            dryRun    = $dryRun
            elapsedMs = [int]$clock.ElapsedMilliseconds
        }
    }

    # Validate the requested style once, before any drawing is opened: a bad
    # style name must not leave a batch of drawings modified.
    $clearStyle = $false
    $resolvedStyle = ''
    if ($action -eq 'apply') {
        if (-not $styleText) {
            throw 'style is required for apply: pass a .ctb/.stb file name (for example monochrome.ctb), or "none" to clear the layout style sheet'
        }
        if ($styleText -ieq 'none') {
            $clearStyle = $true
        } else {
            $matchName = $null
            $styleHasExtension = $styleText.Contains('.')
            foreach ($list in @($catalog.ctb, $catalog.stb)) {
                foreach ($candidate in @($list)) {
                    if ($matchName) { break }
                    if ($candidate.Equals($styleText, [System.StringComparison]::OrdinalIgnoreCase)) {
                        $matchName = $candidate
                    } elseif (-not $styleHasExtension -and [System.IO.Path]::GetFileNameWithoutExtension($candidate).Equals($styleText, [System.StringComparison]::OrdinalIgnoreCase)) {
                        # "monochrome" is accepted as shorthand for monochrome.ctb.
                        $matchName = $candidate
                    }
                }
                if ($matchName) { break }
            }
            if ($null -eq $matchName) {
                $available = @($catalog.ctb) + @($catalog.stb)
                throw ("plot style '" + $styleText + "' was not found in the plot style folders (" + (@($catalog.dirs) -join '; ') + '). Available styles: ' + ($available -join ', '))
            }
            $resolvedStyle = [string]$matchName
        }
    }

    # Target documents: paths (DWG files), drawings (names of open drawings), or
    # the active drawing when neither is given.
    $requests = New-Object System.Collections.Generic.List[object]
    $seenPaths = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::OrdinalIgnoreCase)
    if ($a.paths) {
        foreach ($value in @($a.paths)) {
            $item = ([string]$value).Trim()
            if (-not $item) { continue }
            $full = $item
            try { $full = [System.IO.Path]::GetFullPath($item) } catch { $full = $item }
            if ($seenPaths.Add($full)) { $requests.Add([ordered]@{ kind = 'path'; name = $full }) }
        }
    }
    if ($a.drawings) {
        foreach ($value in @($a.drawings)) {
            $item = ([string]$value).Trim()
            if ($item) { $requests.Add([ordered]@{ kind = 'drawing'; name = $item }) }
        }
    }
    $currentOnly = ($requests.Count -eq 0)
    if ($currentOnly) { $requests.Add([ordered]@{ kind = 'current'; name = '' }) }

    # Batch targets are saved by default. The active drawing is only saved when
    # asked for, so a plain call cannot rewrite the drawing someone is editing.
    $save = -not $currentOnly
    if ($null -ne $a.save) { $save = ConvertTo-BoolStrict -Value $a.save -Label 'save' }
    # A4 (N9): a layout's canonical media names belong to its plot device. The
    # caller may allow switching the layout to DWG To PDF.pc3 when the current
    # device rejects the requested ISO sheet.
    $switchDevice = $false
    if ($null -ne $a.switchDevice) { $switchDevice = ConvertTo-BoolStrict -Value $a.switchDevice -Label 'switchDevice' }
    $backupDir = ''
    if ($null -ne $a.backupDir -and ([string]$a.backupDir).Trim()) {
        $backupDir = ([string]$a.backupDir).Trim()
        try { $backupDir = [System.IO.Path]::GetFullPath($backupDir) } catch { }
    }

    # layouts: all by default; names are matched case-insensitively and a missing
    # one only warns, so a renamed layout does not abort a whole batch.
    $requestedLayouts = New-Object System.Collections.Generic.List[string]
    $hasAll = $false
    if ($null -ne $a.layouts) {
        foreach ($value in @($a.layouts)) {
            $name = ([string]$value).Trim()
            if (-not $name) { continue }
            if ($name -ieq 'all') { $hasAll = $true } else { $requestedLayouts.Add($name) }
        }
    }
    $wantAll = ($hasAll -or $requestedLayouts.Count -eq 0)

    # paper: A0-A4 maps to the same canonical media names the batch plot uses; a
    # full canonical name is passed through so non-ISO sheets stay usable.
    $mediaName = ''
    if ($null -ne $a.paper -and ([string]$a.paper).Trim()) {
        $paperText = ([string]$a.paper).Trim()
        $sheetTable = Get-PlotSheetTable
        $matchedSheet = $null
        foreach ($sheet in $sheetTable) {
            if ($paperText -eq [string]$sheet.Name) { $matchedSheet = $sheet; break }
        }
        if ($null -eq $matchedSheet) {
            $sheetMatch = [regex]::Match($paperText.ToUpperInvariant(), 'A[0-4]')
            if ($sheetMatch.Success) {
                foreach ($sheet in $sheetTable) {
                    if ([string]$sheet.Name -eq $sheetMatch.Value) { $matchedSheet = $sheet; break }
                }
            }
        }
        if ($null -ne $matchedSheet) {
            $mediaName = [string]$matchedSheet.Media
        } elseif ($paperText.Contains('(') -or $paperText -like '*_MM*') {
            $mediaName = $paperText
        } else {
            throw ("paper must be A0, A1, A2, A3, A4 or an AutoCAD canonical media name (got '" + $paperText + "')")
        }
    }
    # A4: the requested sheet, for the top-level paperApplied/mediaRejected
    # summary. `apply` is the only action that tries to change the page setup.
    $paperRequestedAll = $null
    if ($action -eq 'apply' -and $mediaName) { $paperRequestedAll = $mediaName }

    # PlotRotation enum: 0 = 0 deg, 1 = 90 deg, 2 = 180 deg, 3 = 270 deg.
    $rotationValue = $null
    if ($null -ne $a.orientation -and ([string]$a.orientation).Trim()) {
        $orientationText = ([string]$a.orientation).Trim().ToLowerInvariant()
        if (@('landscape', 'l', 'horizontal') -contains $orientationText) { $rotationValue = 0 }
        elseif (@('portrait', 'p', 'vertical') -contains $orientationText) { $rotationValue = 1 }
        else { throw ("orientation must be landscape or portrait (got '" + [string]$a.orientation + "')") }
    }

    # Null means "leave the current value alone"; false is a real value.
    $withPlotStyles = $null
    if ($null -ne $a.plotWithPlotStyles) { $withPlotStyles = ConvertTo-BoolStrict -Value $a.plotWithPlotStyles -Label 'plotWithPlotStyles' }
    $withLineweights = $null
    if ($null -ne $a.plotWithLineweights) { $withLineweights = ConvertTo-BoolStrict -Value $a.plotWithLineweights -Label 'plotWithLineweights' }
    $scaledLineweights = $null
    if ($null -ne $a.scaleLineweights) { $scaledLineweights = ConvertTo-BoolStrict -Value $a.scaleLineweights -Label 'scaleLineweights' }
    $showPlotStyles = $null
    if ($null -ne $a.showPlotStyles) { $showPlotStyles = ConvertTo-BoolStrict -Value $a.showPlotStyles -Label 'showPlotStyles' }

    $previousDoc = $null
    try { $previousDoc = $App.ActiveDocument } catch { }
    $openedDocs = New-Object System.Collections.Generic.List[object]
    $files = New-Object System.Collections.Generic.List[object]
    $failures = New-Object System.Collections.Generic.List[object]
    $saveErrors = New-Object System.Collections.Generic.List[object]
    $leftOpen = New-Object System.Collections.Generic.List[object]
    $closed = @()

    foreach ($request in $requests) {
        $target = $request.name
        if ($request.kind -eq 'current') { $target = 'the active drawing' }
        try {
            $doc = $null
            $openedByTool = $false
            if ($request.kind -eq 'current') {
                $doc = Get-AcadDocument -App $App
            } elseif ($request.kind -eq 'drawing') {
                $doc = Find-OpenDocument -App $App -Name $request.name
                if ($null -eq $doc) {
                    throw ("no open drawing matches '" + $request.name + "'. " + (Format-OpenDrawingNames -App $App) + ' Open the file first or pass it in paths.')
                }
            } else {
                $fullPath = $request.name
                if (-not (Test-Path -LiteralPath $fullPath)) { throw ('file not found: ' + $fullPath) }
                $existing = Find-OpenDocument -App $App -Name $fullPath
                if ($null -ne $existing) {
                    $doc = $existing
                    Warn ('the drawing is already open in AutoCAD, so the in-memory copy is updated: ' + $fullPath)
                } else {
                    $opened = Open-DocumentByPath -App $App -Path $fullPath
                    $doc = $opened.Document
                    $openedByTool = $opened.Opened
                    if ($null -eq $doc) {
                        Start-Sleep -Milliseconds 400
                        try { $doc = Get-AcadDocument -App $App } catch { $doc = $null }
                    }
                    if ($null -eq $doc) { throw ('could not activate ' + $fullPath) }
                    if ($openedByTool) {
                        # Remember the name at open time: reading .Name from a document
                        # that is no longer active can fail later and used to report
                        # an empty leftOpen entry.
                        $openedDocs.Add([pscustomobject]@{
                                Document = $doc
                                Name     = [System.IO.Path]::GetFileName($fullPath)
                                FullName = $fullPath
                            })
                    }
                }
            }
            if ($null -eq $doc) { throw ('could not resolve a drawing for ' + $target) }
            $null = Com { $App.ActiveDocument = $doc }
            $null = Wait-ModelSpace -Document $doc -TimeoutMs 5000
            # Remember this before the layout changes below: the save warning must
            # only report changes the caller brought in, not our own edit.
            $cleanBeforeEdit = $true
            try { $cleanBeforeEdit = [bool](Com { $doc.Saved }).Value } catch { }
            $fullName = ''
            try { $fullName = [string](Com { $doc.FullName }).Value } catch { }
            $displayName = ''
            try { $displayName = [string](Com { $doc.Name }).Value } catch { }
            if (-not $fullName) { $fullName = $displayName }

            # Layouts are walked in collection order, so Model (index 0) comes first.
            $layoutsCollection = (Com { $doc.Layouts }).Value
            $layoutCount = [int](Com { $layoutsCollection.Count }).Value
            $availableNames = @()
            for ($li = 0; $li -lt $layoutCount; $li++) {
                $probe = (Com { $layoutsCollection.Item($li) }).Value
                $probeName = ''
                try { $probeName = [string](Com { $probe.Name }).Value } catch { }
                $availableNames += $probeName
            }
            $chosenIndices = New-Object System.Collections.Generic.List[int]
            if ($wantAll) {
                for ($li = 0; $li -lt $layoutCount; $li++) { $chosenIndices.Add($li) }
            } else {
                foreach ($wanted in $requestedLayouts) {
                    $foundIndex = -1
                    for ($li = 0; $li -lt $layoutCount; $li++) {
                        if ([string]$availableNames[$li] -eq $wanted) { $foundIndex = $li; break }
                    }
                    if ($foundIndex -lt 0) {
                        Warn ('layout ' + $wanted + ' does not exist in ' + $displayName + '; available layouts: ' + ($availableNames -join ', '))
                    } elseif (-not $chosenIndices.Contains($foundIndex)) {
                        $chosenIndices.Add($foundIndex)
                    }
                }
                if ($chosenIndices.Count -eq 0) {
                    throw ('none of the requested layouts exists in ' + $displayName + ' (available: ' + ($availableNames -join ', ') + ')')
                }
            }

            $backup = $null
            if ($action -eq 'apply' -and -not $dryRun -and $backupDir) {
                try { $backup = Backup-Document -Document $doc -BackupDir $backupDir }
                catch { throw ('backup failed, write aborted: backup before the plot style update: ' + $_.Exception.Message) }
            }

            # A color-dependent style cannot be assigned to a drawing that uses
            # named plot styles (and the other way round). COM cannot change that
            # mode, so warn once here instead of only failing per layout.
            if ($action -eq 'apply' -and -not $dryRun -and $resolvedStyle) {
                $styleExtension = [System.IO.Path]::GetExtension($resolvedStyle).ToLowerInvariant()
                $styleMode = $null
                try { $styleMode = (Com -TimeoutMs 5000 -Block { $doc.GetVariable('PSTYLEMODE') }).Value } catch { }
                if ($null -ne $styleMode) {
                    if ($styleExtension -eq '.ctb' -and [int]$styleMode -ne 1) {
                        Warn ($displayName + ' uses named plot style tables (PSTYLEMODE=0), so assigning ' + $resolvedStyle + ' may be rejected; run CONVERTPSTYLES to make the drawing color-dependent.')
                    } elseif ($styleExtension -eq '.stb' -and [int]$styleMode -ne 0) {
                        Warn ($displayName + ' uses color-dependent plot style tables (PSTYLEMODE=1), so assigning ' + $resolvedStyle + ' may be rejected; run CONVERTPSTYLES to make the drawing use named plot styles.')
                    }
                }
            }

            $layoutResults = New-Object System.Collections.Generic.List[object]
            $anyChange = $false
            foreach ($index in $chosenIndices) {
                $layout = (Com { $layoutsCollection.Item($index) }).Value
                $before = Get-LayoutPlotSettings -Layout $layout
                $layoutErrors = New-Object System.Collections.Generic.List[string]
                # A4: per-layout page-application state. `paperApplied` is only
                # known after a real apply (null for check/dry run); the worker
                # never guesses whether the device took the sheet.
                $mediaRejected = $false
                $deviceSwitched = $false
                $paperRequested = $null
                $paperApplied = $null
                if ($action -eq 'apply' -and $mediaName) { $paperRequested = $mediaName }
                if ($action -eq 'apply' -and -not $dryRun) {
                    $styleTarget = $resolvedStyle
                    if ($clearStyle) { $styleTarget = '' }
                    try { $null = (Com -TimeoutMs 10000 -Block { $layout.StyleSheet = $styleTarget }).Value }
                    catch { $layoutErrors.Add('style: ' + $_.Exception.Message) }
                    if ($null -ne $withPlotStyles) {
                        try { $null = (Com { $layout.PlotWithPlotStyles = [bool]$withPlotStyles }).Value }
                        catch { $layoutErrors.Add('plotWithPlotStyles: ' + $_.Exception.Message) }
                    }
                    if ($null -ne $withLineweights) {
                        try { $null = (Com { $layout.PlotWithLineweights = [bool]$withLineweights }).Value }
                        catch { $layoutErrors.Add('plotWithLineweights: ' + $_.Exception.Message) }
                    }
                    if ($null -ne $scaledLineweights) {
                        try { $null = (Com { $layout.ScaleLineweights = [bool]$scaledLineweights }).Value }
                        catch { $layoutErrors.Add('scaleLineweights: ' + $_.Exception.Message) }
                    }
                    if ($null -ne $showPlotStyles) {
                        try { $null = (Com { $layout.ShowPlotStyles = [bool]$showPlotStyles }).Value }
                        catch { $layoutErrors.Add('showPlotStyles: ' + $_.Exception.Message) }
                    }
                    if ($mediaName) {
                        $mediaError = ''
                        try { $null = (Com -TimeoutMs 10000 -Block { $layout.CanonicalMediaName = $mediaName }).Value }
                        catch {
                            $mediaRejected = $true
                            $mediaError = $_.Exception.Message
                        }
                        if ($mediaRejected -and $switchDevice) {
                            # N9: the layout's device decides which media names it
                            # accepts. Switch to the PDF plotter first -- the same
                            # order Op-Layout create uses for a new sheet -- then
                            # retry the media name (the device may need a moment).
                            try {
                                $null = (Com -TimeoutMs 15000 -Block { $layout.ConfigName = 'DWG To PDF.pc3' }).Value
                                try { $null = (Com -TimeoutMs 10000 -Block { $layout.RefreshPlotDeviceInfo() }).Value } catch { }
                                $switchSw = [System.Diagnostics.Stopwatch]::StartNew()
                                $mediaSet = $false
                                while ($switchSw.ElapsedMilliseconds -lt 3000) {
                                    try {
                                        $null = (Com -TimeoutMs 10000 -Block { $layout.CanonicalMediaName = $mediaName }).Value
                                        $mediaSet = $true
                                        break
                                    } catch { Start-Sleep -Milliseconds 250 }
                                }
                                if ($mediaSet) {
                                    $deviceSwitched = $true
                                    $mediaRejected = $false
                                    $mediaError = ''
                                } else {
                                    $mediaError = $mediaError + '; the media was still rejected after switching the layout to DWG To PDF.pc3'
                                }
                            } catch {
                                $mediaError = $mediaError + '; switching the layout to DWG To PDF.pc3 failed: ' + $_.Exception.Message
                            }
                        }
                        if ($mediaRejected) {
                            # A layout's canonical media names belong to its plot
                            # device: a Windows printer rejects the ISO names of
                            # DWG To PDF.pc3, so name the device in the warning.
                            $deviceName = [string]$before.configName
                            try { $deviceName = [string](Com -TimeoutMs 3000 -Block { $layout.ConfigName }).Value } catch { }
                            $deviceText = 'the current plot device'
                            if ($deviceName) { $deviceText = ("plot device '" + $deviceName + "'") }
                            $switchHint = ' A device that supports ISO sheets (for example DWG To PDF.pc3) is required for an A0-A4 paper setting; pass switchDevice=true to switch the layout device first.'
                            if ($switchDevice) { $switchHint = ' switchDevice=true was requested but the media still did not apply; this device cannot provide the sheet.' }
                            $layoutErrors.Add('paper: ' + $deviceText + ' rejected the canonical media name ' + $mediaName + ' (' + $mediaError + ').' + $switchHint)
                        }
                    }
                    if ($null -ne $rotationValue) {
                        try { $null = (Com { $layout.PlotRotation = [int]$rotationValue }).Value }
                        catch { $layoutErrors.Add('orientation: ' + $_.Exception.Message) }
                    }
                }
                # Read the values back: a rejected assignment keeps the old value,
                # and the caller has to see the state the layout really has.
                $after = $before
                if ($action -eq 'apply' -and -not $dryRun) { $after = Get-LayoutPlotSettings -Layout $layout }
                if ($null -ne $paperRequested -and $action -eq 'apply' -and -not $dryRun) {
                    # A rejected assignment usually throws, but the device may also
                    # keep the old sheet silently. Read the media name back (the
                    # device can need a moment after a ConfigName switch) and treat
                    # a mismatch as "not applied".
                    $rejectedBeforeReadBack = $mediaRejected
                    $readMedia = ''
                    $readSw = [System.Diagnostics.Stopwatch]::StartNew()
                    while ($readSw.ElapsedMilliseconds -lt 2500) {
                        try { $readMedia = [string](Com -TimeoutMs 3000 -Block { $layout.CanonicalMediaName }).Value } catch { $readMedia = '' }
                        # Stop as soon as the read-back matches, or on the first
                        # non-empty value when no device switch happened (a rejected
                        # assignment keeps the old name, no need to wait).
                        if ($readMedia -and ($readMedia -ieq $paperRequested -or -not $deviceSwitched)) { break }
                        try { $null = (Com -TimeoutMs 3000 -Block { $layout.RefreshPlotDeviceInfo() }).Value } catch { }
                        Start-Sleep -Milliseconds 150
                    }
                    if ($readMedia) { $after['canonicalMediaName'] = $readMedia }
                    $paperApplied = [bool]($readMedia -and $readMedia -ieq $paperRequested)
                    if (-not $paperApplied) {
                        $mediaRejected = $true
                        # The assignment error already named the device; only add a
                        # second warning when the setter looked successful.
                        if (-not $rejectedBeforeReadBack) {
                            $layoutErrors.Add('paper: the layout still uses the media name ' + $readMedia + ' instead of ' + $paperRequested + '; the sheet size did not take effect.')
                        }
                    }
                }
                $layoutResults.Add([ordered]@{
                        name                = $after.name
                        style               = $after.style
                        plotWithPlotStyles  = $after.plotWithPlotStyles
                        plotWithLineweights = $after.plotWithLineweights
                        scaleLineweights    = $after.scaleLineweights
                        showPlotStyles      = $after.showPlotStyles
                        canonicalMediaName  = $after.canonicalMediaName
                        plotRotation        = $after.plotRotation
                        paperRequested      = $paperRequested
                        paperApplied        = $paperApplied
                        mediaRejected       = $mediaRejected
                        deviceName          = [string]$after.configName
                        deviceSwitched      = $deviceSwitched
                    })
                foreach ($message in $layoutErrors) {
                    Warn ('layout ' + [string]$after.name + ' in ' + $displayName + ': ' + $message)
                }
                # A rejected assignment keeps its old value, but the assignments
                # that did succeed are real changes and must be saved.
                if ($action -eq 'apply' -and -not $dryRun) {
                    if (Test-LayoutPlotChanged -Before $before -After $after) { $anyChange = $true }
                }
            }

            $saved = $false
            $saveSkipped = $null
            $saveError = $null
            if ($action -eq 'apply' -and -not $dryRun -and $save) {
                if (-not $anyChange) {
                    $saveSkipped = 'nothing to save: every selected layout already has these settings'
                } elseif (-not $fullName -or -not (Test-Path -LiteralPath $fullName)) {
                    $saveSkipped = 'the drawing has never been saved, so the plot style settings stay in memory only'
                    Warn ($displayName + ': ' + $saveSkipped)
                } else {
                    if (-not $cleanBeforeEdit) { Warn ('drawing ' + $fullName + ' had unsaved changes before the plot style update; saving it will also save those changes') }
                    try {
                        $null = (Com -TimeoutMs 60000 -Block { $doc.Save() }).Value
                        $saved = $true
                    } catch {
                        $saveError = $_.Exception.Message
                    }
                    if ($saved) {
                        # Save() can return without the document actually being
                        # clean; verify before reporting the settings as persisted.
                        $stillDirty = $false
                        try { $stillDirty = -not [bool](Com { $doc.Saved }).Value } catch { $stillDirty = $false }
                        if ($stillDirty) {
                            $saved = $false
                            $saveError = 'Save() returned but AutoCAD still reports the drawing as unsaved'
                        }
                    }
                    if ($saveError) {
                        $saveSkipped = 'the plot style changes stay in memory only; the drawing was left open and was not saved'
                        $saveErrors.Add([ordered]@{ target = $fullName; error = 'saving failed: ' + $saveError })
                        $failures.Add([ordered]@{ target = $fullName; stage = 'save'; error = 'saving failed: ' + $saveError })
                        Warn ('saving ' + $fullName + ' failed: ' + $saveError)
                    }
                }
            } elseif ($action -eq 'apply' -and -not $dryRun -and -not $save) {
                $saveSkipped = 'save=false keeps the plot style settings in memory only; they are lost when the drawing closes'
                if ($anyChange) { Warn ($displayName + ': plot style changes are in memory only (save=false); they are lost when the drawing closes') }
            }

            $files.Add([ordered]@{
                    path         = $fullName
                    name         = $displayName
                    openedByTool = $openedByTool
                    saved        = $saved
                    saveError    = $saveError
                    changed      = ($action -eq 'apply' -and -not $dryRun -and $anyChange)
                    layouts      = $layoutResults
                    backup       = $backup
                    saveSkipped  = $saveSkipped
                })
        } catch {
            $detail = [ordered]@{ target = $target; error = $_.Exception.Message }
            try { $detail.line = $_.InvocationInfo.ScriptLineNumber } catch { }
            $failures.Add($detail)
            Warn ('plot style ' + $action + ' failed for ' + $target + ': ' + $_.Exception.Message)
        }
    }

    if ($null -ne $previousDoc) {
        try { $null = Com { $App.ActiveDocument = $previousDoc } } catch { Warn ('could not restore the active drawing: ' + $_.Exception.Message) }
    }
    foreach ($openedRecord in $openedDocs) {
        $openedDoc = $openedRecord.Document
        $openedName = [string]$openedRecord.Name
        # Close($false) over unsaved changes would silently discard the plot
        # style update the caller was told about. Keep such a drawing open and
        # report it in leftOpen instead.
        $stillModified = $true
        try { $stillModified = -not [bool](Com { $openedDoc.Saved }).Value } catch { $stillModified = $true }
        if ($stillModified) {
            $leftOpen.Add([ordered]@{
                    name   = $openedName
                    path   = [string]$openedRecord.FullName
                    reason = 'unsaved plot style changes (save=false or the save failed); save it with cad_file action=save'
                })
            Warn ('drawing ' + $openedName + ' was left open because it has unsaved plot style changes; save it with cad_file action=save')
            continue
        }
        try {
            $null = (Com -TimeoutMs 15000 -Block { $openedDoc.Close($false) }).Value
            $closed += $openedName
        } catch {
            Warn ('could not close a drawing opened for the plot style update: ' + $_.Exception.Message)
        }
        Start-Sleep -Milliseconds 300
    }

    # One failed target is an error (a typo in a drawing name must not look like
    # success); in a batch the other documents are still processed and the
    # failures are reported with the warnings.
    if ($files.Count -eq 0 -and $failures.Count -gt 0) {
        throw ('plot style ' + $action + ' did not touch any drawing. ' + ([string]$failures[0].error))
    }
    # A requested save that did not land used to throw here, which threw away the
    # per-file results, the failure list and leftOpen: in a batch the caller lost
    # the outcome of every drawing that DID work. Report it structurally instead
    # (saved=false + saveErrors + failures[stage=save]) and let the host add the
    # actionable Chinese warning/hint. The one-drawing-had-nothing-to-do case
    # above still throws, so a typo never looks like success.
    if ($saveErrors.Count -gt 0) {
        $saveTargets = @()
        foreach ($entry in $saveErrors) { $saveTargets += [string]$entry.target }
        Warn ('plot style ' + $action + ' changed the layouts but could not save: ' + ($saveTargets -join '; ') + '. The changes are in memory only; fix the save problem (disk space, read-only file, another program holding the drawing) and retry, or pass save=false and save manually.')
    }
    $savedResult = $true
    if ($action -eq 'apply' -and -not $dryRun) {
        foreach ($file in $files) {
            if ([bool]$file.changed -and -not [bool]$file.saved) { $savedResult = $false; break }
        }
    }
    # A4 (N9): "did the requested sheet really become the layout's sheet?" is a
    # per-layout fact; aggregate it once here so the caller does not have to walk
    # every file/layout to notice a rejected media name.
    $paperAppliedResult = $null
    $mediaRejectedResult = $false
    $deviceNameResult = $null
    if ($action -eq 'apply' -and -not $dryRun -and $paperRequestedAll) {
        $allSheetsApplied = $true
        foreach ($file in $files) {
            foreach ($layoutResult in $file.layouts) {
                if ($null -eq $deviceNameResult -and $layoutResult.deviceName) { $deviceNameResult = [string]$layoutResult.deviceName }
                if ($layoutResult.paperRequested -and $layoutResult.paperApplied -ne $true) { $allSheetsApplied = $false }
                if ([bool]$layoutResult.mediaRejected) { $mediaRejectedResult = $true }
            }
        }
        $paperAppliedResult = $allSheetsApplied
    }

    return [ordered]@{
        action     = $action
        style      = $styleValue
        files      = $files
        styles     = $stylesPayload
        failures   = $failures
        # P5: requested saves that did not land, separately from failures so the
        # host can say "saved nothing / partially saved" without parsing text.
        saveErrors = $saveErrors
        closed     = $closed
        leftOpen   = $leftOpen
        # P4 W8 contract: whether every changed layout was written to disk.
        saved      = $savedResult
        # A4: the sheet side of the page setup, kept separate from `saved`
        # ("saved" never implies "the requested sheet is now the layout sheet").
        paperRequested = $paperRequestedAll
        paperApplied   = $paperAppliedResult
        mediaRejected  = $mediaRejectedResult
        deviceName     = $deviceNameResult
        switchDevice   = $switchDevice
        dryRun     = $dryRun
        save       = $save
        elapsedMs  = [int]$clock.ElapsedMilliseconds
    }
}

# ----------------------------------------------------------------- snapshots
# Capture the active drawing as a restorable snapshot, or roll a saved snapshot
# back onto its source drawing. Restoring never runs without a pre-restore copy:
# the open document is snapshotted (label restore-before) and the on-disk target
# is copied again with force before the snapshot overwrites it.

function Op-SnapshotCapture {
    param($App, $a)
    $clock = [System.Diagnostics.Stopwatch]::StartNew()
    $backupDir = ''
    if ($null -ne $a.backupDir -and ([string]$a.backupDir).Trim()) {
        $backupDir = ([string]$a.backupDir).Trim()
        try { $backupDir = [System.IO.Path]::GetFullPath($backupDir) } catch { }
    }
    if (-not $backupDir) { throw 'backupDir is required for snapshot_capture' }
    $label = 'snapshot_capture'
    if ($null -ne $a.label -and ([string]$a.label).Trim()) { $label = ([string]$a.label).Trim() }
    $force = $false
    if ($null -ne $a.force) { $force = ConvertTo-BoolStrict -Value $a.force -Label 'force' }

    $doc = Get-AcadDocument -App $App
    $fullName = ''
    try { $fullName = [string](Com { $doc.FullName }).Value } catch { }
    $drawingName = ''
    try { $drawingName = [string](Com { $doc.Name }).Value } catch { }
    if (-not $fullName -or -not (Test-Path -LiteralPath $fullName)) {
        return [ordered]@{
            action = 'snapshot_capture'
            skipped = $true
            reason = 'drawing has never been saved'
            backup = $null
            sidecar = $null
            source = $null
            drawing = $drawingName
            savedAt = $null
            sourceSize = $null
            sourceMtimeUtc = $null
            dirty = $null
            label = $label
        }
    }
    # v0.45.1 B3: a snapshot is a .dwg copy and restore only accepts .dwg, so a
    # drawing saved as .dxf/.dwt has no snapshot (force would not help either).
    if ([System.IO.Path]::GetExtension($fullName).ToLowerInvariant() -ne '.dwg') {
        return [ordered]@{
            action = 'snapshot_capture'
            skipped = $true
            reason = 'the drawing file is not a DWG; snapshots only support DWG'
            backup = $null
            sidecar = $null
            source = $fullName
            drawing = $drawingName
            savedAt = $null
            sourceSize = $null
            sourceMtimeUtc = $null
            dirty = $null
            label = $label
        }
    }
    $info = New-BackupSnapshot -Document $doc -BackupDir $backupDir -Label $label -Force:$force
    if ($null -eq $info) {
        return [ordered]@{
            action = 'snapshot_capture'
            skipped = $true
            reason = 'the drawing has not changed since the last snapshot; pass force=true to write another copy'
            backup = $null
            sidecar = $null
            source = $fullName
            drawing = $drawingName
            savedAt = $null
            sourceSize = $null
            sourceMtimeUtc = $null
            dirty = $null
            label = $label
        }
    }
    return [ordered]@{
        action = 'snapshot_capture'
        backup = $info.Path
        sidecar = $info.Sidecar
        source = $info.Source
        drawing = $info.Drawing
        savedAt = $info.SavedAt
        sourceSize = $info.SourceSize
        sourceMtimeUtc = $info.SourceMtimeUtc
        dirty = $info.Dirty
        label = $info.Label
        skipped = $false
        elapsedMs = [int]$clock.ElapsedMilliseconds
    }
}

function Op-SnapshotRestore {
    param($App, $a)
    $clock = [System.Diagnostics.Stopwatch]::StartNew()
    $stage = 'validate the request'
    try {
        $snapshotRaw = ''
        if ($null -ne $a.snapshot) { $snapshotRaw = ([string]$a.snapshot).Trim() }
        if (-not $snapshotRaw) { throw 'snapshot is required: the full path of a backup DWG' }
        $snapshot = [System.IO.Path]::GetFullPath($snapshotRaw)
        if (-not (Test-Path -LiteralPath $snapshot -PathType Leaf)) { throw ('snapshot file not found: ' + $snapshot) }
        if ([System.IO.Path]::GetExtension($snapshot).ToLowerInvariant() -ne '.dwg') {
            throw ('snapshot must be a .dwg file (got ' + $snapshot + ')')
        }

        # The sidecar is optional; it tells us which drawing the snapshot came from.
        $sidecarValue = $null
        $meta = $null
        $sidecarPath = [System.IO.Path]::ChangeExtension($snapshot, '.json')
        if (Test-Path -LiteralPath $sidecarPath -PathType Leaf) {
            try {
                $meta = [System.IO.File]::ReadAllText($sidecarPath, $script:Utf8) | ConvertFrom-Json
                $sidecarValue = $sidecarPath
            } catch {
                Warn ('could not read the snapshot metadata ' + $sidecarPath + ': ' + $_.Exception.Message)
                $meta = $null
            }
        }

        $targetRaw = ''
        if ($null -ne $a.target) { $targetRaw = ([string]$a.target).Trim() }
        $target = ''
        if ($targetRaw) {
            $target = [System.IO.Path]::GetFullPath($targetRaw)
        } elseif ($null -ne $meta -and [string]$meta.source) {
            try { $target = [System.IO.Path]::GetFullPath([string]$meta.source) } catch { $target = '' }
        }
        if (-not $target) {
            throw 'snapshot_restore needs to know which drawing to restore: pass target, or use a snapshot whose .json metadata contains source'
        }
        if ([System.IO.Path]::GetExtension($target).ToLowerInvariant() -ne '.dwg') {
            throw ('target must be a .dwg file (got ' + $target + ')')
        }
        if ($target.Equals($snapshot, [System.StringComparison]::OrdinalIgnoreCase)) {
            throw 'target and snapshot are the same file; the snapshot must be a separate copy'
        }
        $targetDir = [System.IO.Path]::GetDirectoryName($target)
        if ($targetDir -and -not (Test-Path -LiteralPath $targetDir)) { New-Item -ItemType Directory -Force -Path $targetDir | Out-Null }
        if (Test-Path -LiteralPath $target) {
            $existingItem = Get-Item -LiteralPath $target -ErrorAction SilentlyContinue
            if ($null -ne $existingItem -and $existingItem.IsReadOnly) { throw ('the target drawing is read-only: ' + $target) }
        }

        $backupDir = ''
        if ($null -ne $a.backupDir -and ([string]$a.backupDir).Trim()) {
            $backupDir = ([string]$a.backupDir).Trim()
            try { $backupDir = [System.IO.Path]::GetFullPath($backupDir) } catch { }
        }
        # Never overwrite a drawing without a pre-restore copy: fall back to the
        # folder that holds the snapshot.
        if (-not $backupDir) { $backupDir = [System.IO.Path]::GetDirectoryName($snapshot) }
        # Fail before anything is closed or overwritten if the backup folder is
        # unusable; the pre-restore copy must not be discovered to be impossible
        # after the open document is gone.
        if (Test-Path -LiteralPath $backupDir) {
            if (-not (Test-Path -LiteralPath $backupDir -PathType Container)) {
                throw ('the backup folder is not a folder: ' + $backupDir + '. Pass a backupDir that is (or can become) a folder; nothing was changed.')
            }
        } elseif (Test-Path -LiteralPath $target) {
            try { New-Item -ItemType Directory -Force -Path $backupDir | Out-Null }
            catch {
                throw ('could not create the backup folder ' + $backupDir + ': ' + $_.Exception.Message + '. Nothing was changed.')
            }
        }

        $closedOpen = $false
        $backupPath = $null
        $openDocBackup = $null
        $fileBackup = $null

        # 1) Close the open copy of the target, after snapshotting it.
        $stage = 'close the open copy of the target'
        $openDoc = Find-OpenDocument -App $App -Name $target
        if ($null -ne $openDoc) {
            $openPath = ''
            try { $openPath = [string](Com { $openDoc.FullName }).Value } catch { }
            if (-not $openPath -or -not $openPath.Equals($target, [System.StringComparison]::OrdinalIgnoreCase)) { $openDoc = $null }
        }
        if ($null -ne $openDoc) {
            $openName = ''
            try { $openName = [string](Com { $openDoc.Name }).Value } catch { }
            $dirty = $false
            try { $dirty = -not [bool](Com { $openDoc.Saved }).Value } catch { }
            if ($dirty) {
                Warn ('the open drawing ' + $openName + ' has unsaved changes; the restore-before snapshot contains only its last saved version, and closing it discards those changes')
            }
            # A dirty drawing gets a forced pre-close snapshot so the sidecar
            # records dirty=true even when the last saved file matches an older
            # snapshot; a clean drawing may reuse the existing one.
            $openBackup = New-BackupSnapshot -Document $openDoc -BackupDir $backupDir -Label 'restore-before' -Force:$dirty
            if ($null -ne $openBackup) {
                $openDocBackup = $openBackup.Path
                $backupPath = $openBackup.Path
            }
            $beforeCount = [int](Com { $App.Documents.Count }).Value
            $null = (Com -TimeoutMs 20000 -Block { $openDoc.Close($false) }).Value
            $closeSw = [System.Diagnostics.Stopwatch]::StartNew()
            while ($closeSw.ElapsedMilliseconds -lt 15000) {
                if ([int](Com { $App.Documents.Count }).Value -lt $beforeCount) { break }
                Start-Sleep -Milliseconds 200
            }
            $closedOpen = $true
        }

        # 2) Snapshot the on-disk target before it is overwritten. This copy is
        # forced: it is the safety net even when the file matches an older
        # snapshot and the dedupe rule would otherwise skip it.
        $stage = 'back up the current target file'
        if (Test-Path -LiteralPath $target) {
            $stateText = 'the target file was not modified'
            if ($closedOpen) { $stateText = 'the open copy of the target was already closed' }
            if ($backupPath) { $stateText += '; the open copy is backed up at ' + $backupPath }
            $fileBackup = $null
            try {
                $fileBackup = New-FileSnapshot -Source $target -BackupDir $backupDir -Label 'restore-before' -Dirty $false -Force
            } catch {
                throw ('could not create the restore-before backup of ' + $target + ' in ' + $backupDir + '; ' + $stateText + ': ' + $_.Exception.Message)
            }
            if ($null -eq $fileBackup) {
                throw ('could not create the restore-before backup of ' + $target + ' in ' + $backupDir + '; ' + $stateText + '. Fix the backup folder and retry: the drawing on disk is unchanged.')
            }
            $backupPath = $fileBackup.Path
        }

        # 3) Overwrite the target with the snapshot.
        $stage = 'copy the snapshot over the target'
        try {
            Copy-Item -LiteralPath $snapshot -Destination $target -Force
        } catch {
            $stateText = 'the target file was not modified'
            if ($closedOpen) { $stateText = 'the open copy of the target was closed and the changes it had are gone except for the backup' }
            if ($backupPath) { $stateText += '; the restore-before backup is at ' + $backupPath }
            throw ($stateText + ': ' + $_.Exception.Message)
        }
        $snapshotItem = Get-Item -LiteralPath $snapshot -ErrorAction SilentlyContinue
        $restoredItem = Get-Item -LiteralPath $target -ErrorAction SilentlyContinue
        $restoredSize = $null
        if ($null -ne $restoredItem) { $restoredSize = [long]$restoredItem.Length }
        if ($null -ne $snapshotItem -and $restoredSize -ne [long]$snapshotItem.Length) {
            throw ('the snapshot was copied to ' + $target + ' but the file size does not match the snapshot (' + $restoredSize + ' vs ' + $snapshotItem.Length + ' bytes); the restore-before backup is at ' + $backupPath)
        }

        # 4) Open the restored drawing, rolling the file back if that fails.
        $stage = 'open the restored drawing'
        $opened = $null
        try {
            $opened = Open-DocumentByPath -App $App -Path $target
            if ($null -eq $opened.Document) { throw 'AutoCAD returned no document for the restored drawing' }
        } catch {
            $openError = $_.Exception.Message
            $rollbackText = 'no restore-before copy was available'
            if ($null -ne $fileBackup -and (Test-Path -LiteralPath $fileBackup.Path) -and (Test-Path -LiteralPath $target)) {
                try {
                    Copy-Item -LiteralPath $fileBackup.Path -Destination $target -Force
                    $rollbackText = 'the previous file was copied back from ' + $fileBackup.Path
                } catch {
                    $rollbackText = 'copying the previous file back from ' + $fileBackup.Path + ' also failed: ' + $_.Exception.Message
                }
            }
            throw ('AutoCAD could not open the restored drawing: ' + $openError + '. ' + $rollbackText)
        }
        $doc = $opened.Document
        $openedName = ''
        try { $openedName = [string](Com { $doc.Name }).Value } catch { }
        $openedSaved = $false
        try { $openedSaved = [bool](Com { $doc.Saved }).Value } catch { }

        return [ordered]@{
            action = 'snapshot_restore'
            snapshot = $snapshot
            sidecar = $sidecarValue
            target = $target
            backup = $backupPath
            closedOpen = $closedOpen
            openedName = $openedName
            opened = $true
            sourceSize = $restoredSize
            openedDocSaved = $openedSaved
            openDocBackup = $openDocBackup
            elapsedMs = [int]$clock.ElapsedMilliseconds
        }
    } catch {
        $message = $_.Exception.Message
        if ($stage -eq 'validate the request') { throw }
        throw ('snapshot_restore failed while trying to ' + $stage + ': ' + $message)
    }
}

# ------------------------------------------------------------------ selftest

function Op-Selftest {
    param($App, $a)
    $tempRoot = Join-Path $env:TEMP ('dsh-cad-selftest-' + [guid]::NewGuid().ToString('N').Substring(0, 8))
    New-Item -ItemType Directory -Force -Path $tempRoot | Out-Null
    $steps = New-Object System.Collections.Generic.List[object]
    $stepClock = [System.Diagnostics.Stopwatch]::StartNew()
    $record = {
        param([string]$Code, [bool]$Ok, [string]$Detail)
        $steps.Add([ordered]@{ code = $Code; ok = $Ok; detail = $Detail; ms = [int]$stepClock.ElapsedMilliseconds })
        $stepClock.Restart()
    }
    $previous = $null
    try { $previous = $App.ActiveDocument } catch { }
    $doc = $null
    $errorMessage = $null
    $clock = [System.Diagnostics.Stopwatch]::StartNew()
    try {
        try {
            $doc = New-AcadDocument -App $App
            $null = Com { $App.ActiveDocument = $doc }
            $null = Wait-ModelSpace -Document $doc -TimeoutMs 5000
            & $record 'create' $true ([string](Com { $doc.Name }).Value)
        } catch {
            & $record 'create' $false $_.Exception.Message
            throw
        }

        $lineHandle = ''
        $circleHandle = ''
        $textHandle = ''
        try {
            $space = $doc.ModelSpace
            $line = New-Entity -Document $doc -Space $space -Spec ([pscustomobject]@{ type = 'line'; start = @(0.0, 0.0); end = @(100.0, 50.0); layer = 'SELFTEST' })
            $circle = New-Entity -Document $doc -Space $space -Spec ([pscustomobject]@{ type = 'circle'; center = @(50.0, 25.0); radius = 10.0; layer = 'SELFTEST' })
            $text = New-Entity -Document $doc -Space $space -Spec ([pscustomobject]@{ type = 'text'; text = 'selftest'; position = @(10.0, 10.0); height = 3.5; layer = 'SELFTEST' })
            $lineHandle = [string](Com { $line.Handle }).Value
            $circleHandle = [string](Com { $circle.Handle }).Value
            $textHandle = [string](Com { $text.Handle }).Value
            & $record 'draw' $true ("line=$lineHandle circle=$circleHandle text=$textHandle")
        } catch {
            & $record 'draw' $false $_.Exception.Message
            throw
        }

        try {
            $count = [int](Com { $doc.ModelSpace.Count }).Value
            $resolved = (Com -TimeoutMs 5000 -Block { $doc.HandleToObject($lineHandle) }).Value
            if ($null -eq $resolved) { throw "HandleToObject('$lineHandle') returned null" }
            & $record 'query' $true ("modelSpaceCount=$count lineResolved=true")
        } catch {
            & $record 'query' $false $_.Exception.Message
            throw
        }

        try {
            $editArgs = [pscustomobject]@{
                action  = 'set'
                handles = @($lineHandle)
                props   = [pscustomobject]@{ layer = 'SELFTEST'; color = 1 }
            }
            $editResult = Op-Edit -App $App -a $editArgs
            if ($editResult.failedCount -ne 0) { throw 'edit reported a failed handle' }
            & $record 'edit' $true ("updated=$($editResult.okCount)")
        } catch {
            & $record 'edit' $false $_.Exception.Message
            throw
        }

        try {
            $undo = Op-Undo -App $App -a ([pscustomobject]@{ steps = 1 })
            & $record 'undo' $true ("cmdActive=$($undo.cmdActive)")
        } catch {
            & $record 'undo' $false $_.Exception.Message
            throw
        }

        try {
            $lisp = Invoke-LispCode -Document $doc -Code '(progn (setq *dsh-selftest* 21) (* *dsh-selftest* 2))' -TimeoutMs 15000
            if ([string]$lisp.result -ne '42') { throw ("LISP result was '" + [string]$lisp.result + "', expected 42") }
            & $record 'lisp' $true 'result=42'
        } catch {
            & $record 'lisp' $false $_.Exception.Message
            throw
        }

        if ($a.includePreview -ne $false) {
            try {
                $png = Join-Path $tempRoot 'preview.png'
                $preview = Op-Preview -App $App -a ([pscustomobject]@{ path = $png; view = 'extents'; size = 'preview' })
                if (-not $preview.validPng) { throw 'preview did not produce a valid PNG' }
                & $record 'preview' $true ("$($preview.width)x$($preview.height) $($preview.bytes) bytes")
            } catch {
                & $record 'preview' $false $_.Exception.Message
                throw
            }
        }

        if ($a.includeSave -eq $true) {
            try {
                $dwgPath = Join-Path $tempRoot 'selftest.dwg'
                $null = Com -TimeoutMs 15000 -Block { $doc.SaveAs($dwgPath) }
                if (-not (Test-Path -LiteralPath $dwgPath)) { throw 'SaveAs wrote no DWG' }
                & $record 'save' $true ((Get-Item -LiteralPath $dwgPath).Length.ToString() + ' bytes')
            } catch {
                & $record 'save' $false $_.Exception.Message
                throw
            }
        }
    } catch {
        $errorMessage = $_.Exception.Message
    } finally {
        if ($null -ne $doc) {
            try { $null = (Com -TimeoutMs 10000 -Block { $doc.Close($false) }).Value } catch { Warn ('selftest: could not close the temporary drawing: ' + $_.Exception.Message) }
        }
        if ($null -ne $previous) {
            try { $null = Com { $App.ActiveDocument = $previous } } catch { }
        }
        if (Test-Path -LiteralPath $tempRoot) {
            try { Remove-Item -LiteralPath $tempRoot -Recurse -Force -ErrorAction SilentlyContinue } catch { }
        }
    }
    $passed = @($steps | Where-Object { $_.ok }).Count
    return [ordered]@{
        ok        = ($null -eq $errorMessage)
        error     = $errorMessage
        steps     = $steps
        passed    = $passed
        failed    = $steps.Count - $passed
        elapsedMs = [int]$clock.ElapsedMilliseconds
    }
}

# --------------------------------------------------------------- frame drawing

# One LISP pass over every layout (attributes + TEXT/MTEXT) decides whether the
# drawing already carries a title block. This replaces a per-entity COM scan that
# only looked at model-space TEXT/MTEXT and therefore missed attribute-block
# title bars and paper-space frames (and cost two COM calls per entity).
function Test-ExistingTitleBlock {
    param($Document)
    $result = [ordered]@{ detected = $false; method = ''; scanned = 0; truncated = $false; scannedOk = $true; reason = '' }
    $scan = $null
    try { $scan = Invoke-LispCode -Document $Document -Code (Get-TitleScanCode) -TimeoutMs 30000 }
    catch {
        $result.scannedOk = $false
        $result.reason = $_.Exception.Message
        return $result
    }
    $attrLabels = @(
        'TITLE',
        (Get-CjkText @(0x56FE, 0x6837, 0x540D, 0x79F0)),
        (Get-CjkText @(0x56FE, 0x7EB8, 0x540D, 0x79F0)),
        (Get-CjkText @(0x56FE, 0x540D)),
        (Get-CjkText @(0x56FE, 0x53F7)),
        (Get-CjkText @(0x56FE, 0x6837, 0x4EE3, 0x53F7)),
        'DWGNO',
        'DWGNAME'
    )
    $labelSet = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::OrdinalIgnoreCase)
    foreach ($label in $attrLabels) { $null = $labelSet.Add($label) }
    $textLabels = @(
        (Get-CjkText @(0x56FE, 0x6837, 0x540D, 0x79F0)),
        (Get-CjkText @(0x56FE, 0x7EB8, 0x540D, 0x79F0))
    )
    $hints = @(Get-TitleBlockHints | ForEach-Object { ([string]$_).Trim().ToUpperInvariant() })
    $blockAttrCounts = @{}
    $blockNames = @{}
    $limit = 20000
    foreach ($line in ([string]$scan.result -split "`n")) {
        $result.scanned += 1
        if ($result.scanned -gt $limit) { $result.truncated = $true; break }
        $entry = $line.TrimEnd("`r")
        if (-not $entry) { continue }
        $parts = $entry.Split("`t")
        if ($parts.Count -ge 5 -and $parts[0] -eq 'A') {
            $block = [string]$parts[2]
            $tag = ([string]$parts[3]).Trim()
            if ($labelSet.Contains($tag)) {
                $result.detected = $true
                $result.method = 'attribute'
                return $result
            }
            $blockNames[$block] = $true
            $blockAttrCounts[$block] = 1 + [int]$blockAttrCounts[$block]
        } elseif ($parts.Count -ge 8 -and $parts[0] -eq 'T') {
            $text = [string]$parts[4]
            foreach ($label in $textLabels) {
                if ($text.Contains($label)) {
                    $result.detected = $true
                    $result.method = 'text'
                    return $result
                }
            }
        }
    }
    # A block whose name looks like a title block/frame and that carries at least
    # three attributes is treated as an existing title block too.
    foreach ($block in @($blockNames.Keys)) {
        $upper = ([string]$block).ToUpperInvariant()
        foreach ($hint in $hints) {
            if ($upper.Contains($hint) -and [int]$blockAttrCounts[[string]$block] -ge 3) {
                $result.detected = $true
                $result.method = 'attribute-block'
                return $result
            }
        }
    }
    return $result
}

function Op-Frame {
    param($App, $a)
    $doc = Get-AcadDocument -App $App
    # The GB text style is created only AFTER the existing-title-block check, so a
    # skipped call does not modify the drawing (it used to add a style and a
    # backup even when it then returned skipped:true).
    $paperKey = ([string]$a.paper).Trim().ToUpperInvariant()
    if (-not $paperKey) { $paperKey = 'A3' }
    $sizes = @{
        'A0' = @(1189.0, 841.0)
        'A1' = @(841.0, 594.0)
        'A2' = @(594.0, 420.0)
        'A3' = @(420.0, 297.0)
        'A4' = @(297.0, 210.0)
    }
    if (-not $sizes.ContainsKey($paperKey)) { throw "unknown paper '$paperKey' (use A0, A1, A2, A3 or A4)" }
    $paperWidth = [double]$sizes[$paperKey][0]
    $paperHeight = [double]$sizes[$paperKey][1]
    $landscape = $true
    if ($null -ne $a.landscape) { $landscape = ConvertTo-BoolStrict -Value $a.landscape -Label 'landscape' }
    if (-not $landscape) {
        $swap = $paperWidth
        $paperWidth = $paperHeight
        $paperHeight = $swap
    }

    $factor = 1.0
    $scaleText = '1:1'
    if ($a.scale) {
        $scaleText = ([string]$a.scale).Trim()
        if ($scaleText -match '^\s*(\d+(?:\.\d+)?)\s*[:/]\s*(\d+(?:\.\d+)?)\s*$') {
            $numerator = [double]$matches[1]
            $denominator = [double]$matches[2]
            if ($numerator -le 0 -or $denominator -le 0) { throw "invalid scale '$scaleText'" }
            $factor = $denominator / $numerator
        } elseif ($scaleText -match '^\d+(?:\.\d+)?$') {
            $factor = [double]$scaleText
        } else {
            throw "invalid scale '$scaleText' (use 1:1, 1:2, 2:1 or a number)"
        }
    }
    if ($factor -le 0) { throw 'scale must be positive' }

    $force = $false
    if ($null -ne $a.force) { $force = ConvertTo-BoolStrict -Value $a.force -Label 'force' }
    $insert = @(0.0, 0.0)
    if ($null -ne $a.insertion) {
        # Frame insertion is exactly [x, y]; a missing component must fail (K5).
        $insert = ConvertTo-PointStrict -Value $a.insertion -Label 'insertion' -Count 2
    }
    $x0 = [double]$insert[0]
    $y0 = [double]$insert[1]

    $marginLeft = 25.0
    $marginRight = 5.0
    $marginTop = 5.0
    $marginBottom = 5.0
    if ($paperKey -eq 'A0' -or $paperKey -eq 'A1') {
        $marginRight = 10.0
        $marginTop = 10.0
        $marginBottom = 10.0
    }
    if ($null -ne $a.marginLeft) { $marginLeft = ConvertTo-NumberStrict -Value $a.marginLeft -Label 'marginLeft' }
    if ($null -ne $a.marginRight) { $marginRight = ConvertTo-NumberStrict -Value $a.marginRight -Label 'marginRight' }
    if ($null -ne $a.marginTop) { $marginTop = ConvertTo-NumberStrict -Value $a.marginTop -Label 'marginTop' }
    if ($null -ne $a.marginBottom) { $marginBottom = ConvertTo-NumberStrict -Value $a.marginBottom -Label 'marginBottom' }
    # Margins are validated before any line is generated: a negative margin used
    # to flip the inner rectangle inside out, and margins wider than the sheet
    # drew the frame outside the paper (or reported a misleading "too narrow").
    foreach ($marginEntry in @(
            [ordered]@{ name = 'marginLeft'; value = $marginLeft }
            [ordered]@{ name = 'marginRight'; value = $marginRight }
            [ordered]@{ name = 'marginTop'; value = $marginTop }
            [ordered]@{ name = 'marginBottom'; value = $marginBottom }
        )) {
        if ($marginEntry.value -lt 0) { throw ($marginEntry.name + ' must not be negative (got ' + $marginEntry.value + ')') }
    }
    $innerWidthMm = $paperWidth - $marginLeft - $marginRight
    $innerHeightMm = $paperHeight - $marginTop - $marginBottom
    if ($innerWidthMm -le 0 -or $innerHeightMm -le 0) {
        throw ('the margins exceed the ' + $paperKey + ' sheet: the inner frame would be ' + [math]::Round($innerWidthMm, 3) + ' x ' + [math]::Round($innerHeightMm, 3) + ' mm; reduce the margins')
    }
    $titleBlock = $true
    if ($null -ne $a.titleBlock) { $titleBlock = ConvertTo-BoolStrict -Value $a.titleBlock -Label 'titleBlock' }
    if ($titleBlock -and $innerWidthMm -lt 180) {
        throw ('the margins leave only ' + [math]::Round($innerWidthMm, 3) + ' mm of inner width on the ' + $paperKey + ' sheet while a 180 mm title block is requested; marginLeft + marginRight must stay below ' + [math]::Round($paperWidth - 180, 3) + ' mm')
    }

    $labels = [ordered]@{
        title = 'TITLE'; drawingNo = 'DWG NO.'; designer = 'DESIGN'; date = 'DATE'
        scale = 'SCALE'; reviewer = 'CHECK'; material = 'MATERIAL'; school = 'SCHOOL'
        sheet = 'SHEET'
    }
    if ($null -ne $a.labels) {
        foreach ($property in $a.labels.PSObject.Properties) { if ($property.Value) { $labels[$property.Name] = [string]$property.Value } }
    }
    $fields = [ordered]@{}
    if ($null -ne $a.fields) {
        foreach ($property in $a.fields.PSObject.Properties) { if ($null -ne $property.Value) { $fields[$property.Name] = [string]$property.Value } }
    }
    $value = {
        param([string]$Key)
        if ($fields.Contains($Key)) { return [string]$fields[$Key] }
        return ''
    }

    $lines = New-Object System.Collections.Generic.List[object]
    $texts = New-Object System.Collections.Generic.List[object]
    $addLine = {
        param([double]$x1, [double]$y1, [double]$x2, [double]$y2, [int]$weight)
        $lines.Add([ordered]@{ x1 = $x1; y1 = $y1; x2 = $x2; y2 = $y2; weight = $weight })
    }
    $addText = {
        param([double]$x, [double]$y, [double]$height, [string]$content)
        $texts.Add([ordered]@{ x = $x; y = $y; height = $height; content = $content })
    }

    $innerLeft = $marginLeft
    $innerRight = $paperWidth - $marginRight
    $innerBottom = $marginBottom
    $innerTop = $paperHeight - $marginTop

    & $addLine 0 0 $paperWidth 0 25
    & $addLine $paperWidth 0 $paperWidth $paperHeight 25
    & $addLine $paperWidth $paperHeight 0 $paperHeight 25
    & $addLine 0 $paperHeight 0 0 25
    & $addLine $innerLeft $innerBottom $innerRight $innerBottom 50
    & $addLine $innerRight $innerBottom $innerRight $innerTop 50
    & $addLine $innerRight $innerTop $innerLeft $innerTop 50
    & $addLine $innerLeft $innerTop $innerLeft $innerBottom 50

    if ($titleBlock) {
        $blockWidth = 180.0
        $blockHeight = 56.0
        $blockX = $innerRight - $blockWidth
        $blockY = $innerBottom
        if ($blockX -lt $innerLeft) { throw ("paper $paperKey is too narrow for a 180 mm title block") }

        # Same grid as the bundled GB-A1..A4 templates (GB/T 10609.1, 180x56).
        & $addLine $blockX $blockY ($blockX + $blockWidth) $blockY 50
        & $addLine ($blockX + $blockWidth) $blockY ($blockX + $blockWidth) ($blockY + $blockHeight) 50
        & $addLine ($blockX + $blockWidth) ($blockY + $blockHeight) $blockX ($blockY + $blockHeight) 50
        & $addLine $blockX ($blockY + $blockHeight) $blockX $blockY 50
        & $addLine ($blockX + 80) $blockY ($blockX + 80) ($blockY + 56) 25
        foreach ($offset in @(8.0, 16.0, 24.0, 32.0, 40.0, 48.0)) {
            & $addLine $blockX ($blockY + $offset) ($blockX + 80) ($blockY + $offset) 25
        }
        foreach ($offset in @(10.0, 20.0, 36.0, 52.0, 64.0)) {
            & $addLine ($blockX + $offset) ($blockY + 48) ($blockX + $offset) ($blockY + 56) 25
        }
        & $addLine ($blockX + 16) $blockY ($blockX + 16) ($blockY + 40) 25
        & $addLine ($blockX + 48) $blockY ($blockX + 48) ($blockY + 40) 25
        foreach ($offset in @(8.0, 16.0, 24.0, 40.0)) {
            & $addLine ($blockX + 80) ($blockY + $offset) ($blockX + 180) ($blockY + $offset) 25
        }
        & $addLine ($blockX + 140) ($blockY + 16) ($blockX + 140) ($blockY + 24) 25
        & $addLine ($blockX + 120) ($blockY + 8) ($blockX + 120) ($blockY + 16) 25
        & $addLine ($blockX + 150) ($blockY + 8) ($blockX + 150) ($blockY + 16) 25
        & $addLine ($blockX + 150) $blockY ($blockX + 150) ($blockY + 8) 25

        # Standard GB title-block labels.
        $lbl = @{
            mark = (Get-CjkText @(0x6807, 0x8BB0)); count = (Get-CjkText @(0x5904, 0x6570))
            zone = (Get-CjkText @(0x5206, 0x533A)); fileNo = (Get-CjkText @(0x66F4, 0x6539, 0x6587, 0x4EF6, 0x53F7))
            sign = (Get-CjkText @(0x7B7E, 0x540D)); ymd = (Get-CjkText @(0x5E74, 0x6708, 0x65E5))
            design = (Get-CjkText @(0x8BBE, 0x8BA1)); review = (Get-CjkText @(0x5BA1, 0x6838))
            process = (Get-CjkText @(0x5DE5, 0x827A)); standard = (Get-CjkText @(0x6807, 0x51C6, 0x5316))
            approve = (Get-CjkText @(0x6279, 0x51C6)); unit = (Get-CjkText @(0x5355, 0x4F4D, 0x540D, 0x79F0))
            title = (Get-CjkText @(0x56FE, 0x6837, 0x540D, 0x79F0)); dwgNo = (Get-CjkText @(0x56FE, 0x6837, 0x4EE3, 0x53F7))
            material = (Get-CjkText @(0x6750, 0x6599, 0x6807, 0x8BB0)); stage = (Get-CjkText @(0x9636, 0x6BB5, 0x6807, 0x8BB0))
            weight = (Get-CjkText @(0x91CD, 0x91CF)); scale = (Get-CjkText @(0x6BD4, 0x4F8B))
            sheets = (Get-CjkText @(0x5171, 0x0020, 0x5F20, 0x0020, 0x7B2C, 0x0020, 0x5F20))
            projection = (Get-CjkText @(0x6295, 0x5F71, 0x7B26, 0x53F7))
        }
        & $addText ($blockX + 5) ($blockY + 52) 2.5 $lbl.mark
        & $addText ($blockX + 15) ($blockY + 52) 2.5 $lbl.count
        & $addText ($blockX + 28) ($blockY + 52) 2.5 $lbl.zone
        & $addText ($blockX + 44) ($blockY + 52) 2.5 $lbl.fileNo
        & $addText ($blockX + 58) ($blockY + 52) 2.5 $lbl.sign
        & $addText ($blockX + 72) ($blockY + 52) 2.5 $lbl.ymd
        & $addText ($blockX + 8) ($blockY + 36) 2.5 $lbl.design
        & $addText ($blockX + 8) ($blockY + 28) 2.5 $lbl.review
        & $addText ($blockX + 8) ($blockY + 20) 2.5 $lbl.process
        & $addText ($blockX + 8) ($blockY + 12) 2.5 $lbl.standard
        & $addText ($blockX + 8) ($blockY + 4) 2.5 $lbl.approve
        & $addText ($blockX + 130) ($blockY + 50) 2.5 $lbl.unit
        & $addText ($blockX + 130) ($blockY + 35) 2.5 $lbl.title
        $vDwgNo = & $value 'drawingNo'
        $vMaterial = & $value 'material'
        $vScale = & $value 'scaleText'
        $vSheets = & $value 'sheetCount'
        if (-not $vDwgNo) { & $addText ($blockX + 110) ($blockY + 20) 2.5 $lbl.dwgNo }
        if (-not $vMaterial) { & $addText ($blockX + 160) ($blockY + 20) 2.5 $lbl.material }
        & $addText ($blockX + 100) ($blockY + 12) 2.5 $lbl.stage
        & $addText ($blockX + 135) ($blockY + 12) 2.5 $lbl.weight
        if (-not $vScale) { & $addText ($blockX + 165) ($blockY + 12) 2.5 $lbl.scale }
        if (-not $vSheets) { & $addText ($blockX + 115) ($blockY + 4) 2.5 $lbl.sheets }
        & $addText ($blockX + 165) ($blockY + 4) 2.5 $lbl.projection

        # Optional field values, positioned inside the standard cells.
        & $addText ($blockX + 130) ($blockY + 44) 4.0 (& $value 'school')
        & $addText ($blockX + 130) ($blockY + 28) 3.5 (& $value 'title')
        & $addText ($blockX + 110) ($blockY + 18.5) 3.5 $vDwgNo
        & $addText ($blockX + 160) ($blockY + 18.5) 3.2 $vMaterial
        & $addText ($blockX + 165) ($blockY + 10.5) 3.5 $vScale
        & $addText ($blockX + 115) ($blockY + 2.5) 3.0 $vSheets
        & $addText ($blockX + 22) ($blockY + 36) 2.5 (& $value 'designer')
        & $addText ($blockX + 54) ($blockY + 36) 2.5 (& $value 'date')
        & $addText ($blockX + 22) ($blockY + 28) 2.5 (& $value 'reviewer')
    }

    $created = 0
    $failed = 0
    $backup = $null
    $styleCreated = $false
    $detection = [ordered]@{ detected = $false; method = ''; scanned = 0; truncated = $false; scannedOk = $true; reason = '' }
    # A drawing created from one of the bundled GB templates already has this
    # frame/title block. Do not stack a second one unless explicitly forced.
    # The check runs BEFORE the GB style and the backup are created: a skipped
    # call used to add a text style and a snapshot while reporting skipped:true.
    if ($titleBlock -and -not $force) {
        $detection = Test-ExistingTitleBlock -Document $doc
        if ($detection.detected) {
            return [ordered]@{
                paper           = $paperKey
                landscape       = $landscape
                widthMm         = [math]::Round($paperWidth * $factor, 3)
                heightMm        = [math]::Round($paperHeight * $factor, 3)
                scale           = $scaleText
                factor          = $factor
                insertion       = @($x0, $y0)
                created         = 0
                failed          = 0
                titleBlock      = $titleBlock
                skipped         = $true
                reason          = 'existing-title-block'
                detection       = $detection.method
                drawingModified = $false
                styleCreated    = $false
                backup          = $null
                hint            = 'an existing title block was detected; the frame was not drawn again. Pass force=true to add another copy.'
            }
        }
        if (-not $detection.scannedOk) {
            Warn ('could not check for an existing title block (' + [string]$detection.reason + '); a frame will be added - pass force=true to acknowledge that')
        } elseif ($detection.truncated) {
            Warn 'the existing-title-block check stopped after 20000 scan rows; a frame will be added'
        }
    }
    # The GB style is created only when a frame is really drawn.
    try {
        $gbStyle = (Com { $doc.TextStyles.Item('GB') }).Value
    } catch {
        $gbStyle = $null
    }
    if ($null -eq $gbStyle) {
        try {
            $gbStyle = (Com { $doc.TextStyles.Add('GB') }).Value
            try { (Com { $gbStyle.FontFile = 'gbenor.shx' }).Value } catch { }
            try { (Com { $gbStyle.BigFontFile = 'gbcbig.shx' }).Value } catch { }
            $styleCreated = $true
        } catch { Warn ('could not create GB text style: ' + $_.Exception.Message) }
    }
    # Snapshot the saved DWG before the frame geometry is added.
    if ($a.backupDir) {
        try { $backup = Backup-Document -Document $doc -BackupDir ([string]$a.backupDir) }
        catch { throw ('backup failed, write aborted: backup before frame: ' + $_.Exception.Message) }
    }
    $space = $doc.ModelSpace
    foreach ($line in $lines) {
        try {
            $lx1 = [double]$line.x1
            $ly1 = [double]$line.y1
            $lx2 = [double]$line.x2
            $ly2 = [double]$line.y2
            $sx1 = [double]$x0 + ($lx1 * [double]$factor)
            $sy1 = [double]$y0 + ($ly1 * [double]$factor)
            $sx2 = [double]$x0 + ($lx2 * [double]$factor)
            $sy2 = [double]$y0 + ($ly2 * [double]$factor)
            $spec = [pscustomobject]@{
                type       = 'line'
                start      = @([double]$sx1, [double]$sy1)
                end        = @([double]$sx2, [double]$sy2)
                layer      = 'FRAME'
                lineweight = [int]$line.weight
            }
            $null = New-Entity -Document $doc -Space $space -Spec $spec
            $created += 1
        } catch {
            $failed += 1
            Warn ('frame line: ' + $_.Exception.Message)
        }
    }
    foreach ($text in $texts) {
        if (-not $text.content) { continue }
        try {
            $tx = [double]$text.x
            $ty = [double]$text.y
            $th = [double]$text.height
            $px = [double]$x0 + ($tx * [double]$factor)
            $py = [double]$y0 + ($ty * [double]$factor)
            $spec = [pscustomobject]@{
                type     = 'text'
                text     = [string]$text.content
                position = @([double]$px, [double]$py)
                height   = [double]($th * [double]$factor)
                layer    = 'TEXT'
                style    = 'GB'
            }
            $null = New-Entity -Document $doc -Space $space -Spec $spec
            $created += 1
        } catch {
            $failed += 1
            Warn ('frame text: ' + $_.Exception.Message)
        }
    }

    $scaleValue = $scaleText
    return [ordered]@{
        paper        = $paperKey
        landscape    = $landscape
        widthMm      = [math]::Round($paperWidth * $factor, 3)
        heightMm     = [math]::Round($paperHeight * $factor, 3)
        scale        = $scaleValue
        factor       = $factor
        insertion    = @($x0, $y0)
        created      = $created
        failed       = $failed
        titleBlock   = $titleBlock
        layers       = @('FRAME', 'TEXT')
        detection    = $detection.method
        styleCreated = $styleCreated
        backup       = $backup
    }
}

# --------------------------------------------------------------- drawing diff

# Drawing-comparison helpers. Switching the active document or touching another
# document's layout collection occasionally fails with a generic COM error on a
# busy AutoCAD, so these helpers retry instead of reporting a false "missing".
function Invoke-CadRetry {
    param([scriptblock]$Block, [int]$Attempts = 5, [int]$DelayMs = 250)
    $attempt = 0
    while ($true) {
        $attempt += 1
        try { return (& $Block) }
        catch {
            if ($attempt -ge $Attempts) { throw }
            Start-Sleep -Milliseconds $DelayMs
        }
    }
}

function Get-DocumentLayoutNames {
    param($Document)
    $names = New-Object System.Collections.Generic.List[string]
    $layouts = (Com { $Document.Layouts }).Value
    $count = [int](Com { $layouts.Count }).Value
    for ($i = 0; $i -lt $count; $i++) {
        $layout = (Com { $layouts.Item($i) }).Value
        $name = ''
        try { $name = [string](Com { $layout.Name }).Value } catch { }
        if ($name) { $names.Add($name) }
    }
    return $names
}

function Find-LayoutName {
    param([string]$Requested, $Available)
    if (-not $Requested) { return $null }
    foreach ($name in $Available) {
        if ([string]$name -eq $Requested) { return [string]$name }
    }
    return $null
}

# Layouts are looked up by walking the collection with numeric indices (that form
# is reliable even while AutoCAD settles after a document switch); Item(name) is
# only a fast path with a retry around it.
function Get-DocumentLayoutObject {
    param($Document, [string]$Name)
    $lookup = {
        try {
            $fast = (Com { $Document.Layouts.Item($Name) }).Value
            $fastName = ''
            try { $fastName = [string](Com { $fast.Name }).Value } catch { }
            if ($fastName -eq $Name) { return $fast }
        } catch { }
        $layouts = (Com { $Document.Layouts }).Value
        $count = [int](Com { $layouts.Count }).Value
        for ($i = 0; $i -lt $count; $i++) {
            $candidate = (Com { $layouts.Item($i) }).Value
            $candidateName = ''
            try { $candidateName = [string](Com { $candidate.Name }).Value } catch { }
            if ($candidateName -eq $Name) { return $candidate }
        }
        return $null
    }
    return (Invoke-CadRetry -Block $lookup)
}

# review.lsp selects entities by their 410 (layout) value, so the layout never has
# to be made active. Activating a paper layout that was never initialized makes
# AutoCAD create its default viewport entities, which would show up as fake diffs
# and would change the drawing being reviewed, so no layout is activated here.
function Get-LayoutReview {
    param($App, $Document, [string]$Name, [string]$SourcePath)
    $null = Invoke-CadRetry -Block { (Com { $App.ActiveDocument = $Document }).Value }
    $null = Wait-ModelSpace -Document $Document -TimeoutMs 5000
    $dump = Op-Review -App $App -a ([pscustomobject]@{ layout = $Name })
    return [ordered]@{
        path          = $SourcePath
        count         = $dump.count
        reportedCount = $dump.reportedCount
        totalCount    = $dump.totalCount
        truncated     = $dump.truncated
        entityLimit   = $dump.entityLimit
        entities      = $dump.entities
        layers        = $dump.layers
        variables     = $dump.variables
    }
}

function Op-Diff {
    param($App, $a)
    $beforePath = [System.IO.Path]::GetFullPath([string]$a.before)
    $afterPath = [System.IO.Path]::GetFullPath([string]$a.after)
    if (-not (Test-Path -LiteralPath $beforePath)) { throw ("before file not found: " + $beforePath) }
    if (-not (Test-Path -LiteralPath $afterPath)) { throw ("after file not found: " + $afterPath) }
    $requestedLayout = 'Model'
    if ($null -ne $a.layout -and ([string]$a.layout).Trim()) { $requestedLayout = ([string]$a.layout).Trim() }
    $allLayouts = ($requestedLayout -ieq 'all')

    $previous = $null
    try { $previous = $App.ActiveDocument } catch { }
    $tempRoot = Join-Path $env:TEMP ('dsh-cad-diff-' + [guid]::NewGuid().ToString('N').Substring(0, 8))
    New-Item -ItemType Directory -Force -Path $tempRoot | Out-Null
    $clock = [System.Diagnostics.Stopwatch]::StartNew()
    $docs = [ordered]@{}
    $sources = [ordered]@{ before = $beforePath; after = $afterPath }
    $available = [ordered]@{ before = @(); after = @() }
    try {
        $items = @(
            [ordered]@{ key = 'before'; path = $beforePath },
            [ordered]@{ key = 'after'; path = $afterPath }
        )
        # Each drawing is copied to TEMP and opened exactly once; every layout of
        # the request is reviewed on that same open copy, then both copies close.
        foreach ($item in $items) {
            $copyName = $item.key + '-' + [System.IO.Path]::GetFileNameWithoutExtension($item.path) + '.dwg'
            $copyPath = Join-Path $tempRoot $copyName
            Copy-Item -LiteralPath $item.path -Destination $copyPath -Force
            $opened = Open-DocumentByPath -App $App -Path $copyPath
            $doc = $opened.Document
            # Register the freshly opened copy before validating it: when the
            # validation below throws, the finally block must still close it or
            # the locked DWG keeps the temp folder from being removed.
            $docs[$item.key] = $doc
            # Only the temporary copy may be reviewed here: any other document
            # (for example the active drawing after an open timeout) would compare
            # two revisions of an unrelated file.
            $openedPath = ''
            try { $openedPath = [string](Com { $doc.FullName }).Value } catch { $openedPath = '' }
            if (-not $openedPath -or -not $openedPath.Equals($copyPath, [System.StringComparison]::OrdinalIgnoreCase)) {
                throw ("could not open the temporary diff copy '" + $copyPath + "' (AutoCAD returned '" + $openedPath + "'); the comparison was aborted")
            }
            $null = Com { $App.ActiveDocument = $doc }
            $null = Wait-ModelSpace -Document $doc -TimeoutMs 5000
            $available[$item.key] = @(Get-DocumentLayoutNames -Document $doc)
        }

        $layoutNames = New-Object System.Collections.Generic.List[string]
        if ($allLayouts) {
            foreach ($name in $available['before']) { if (-not $layoutNames.Contains([string]$name)) { $layoutNames.Add([string]$name) } }
            foreach ($name in $available['after']) { if (-not $layoutNames.Contains([string]$name)) { $layoutNames.Add([string]$name) } }
        } else {
            $resolvedBefore = Find-LayoutName -Requested $requestedLayout -Available $available['before']
            $resolvedAfter = Find-LayoutName -Requested $requestedLayout -Available $available['after']
            if ($null -eq $resolvedBefore -and $null -eq $resolvedAfter) {
                throw ("layout '" + $requestedLayout + "' does not exist in either drawing; before layouts: " + (@($available['before']) -join ', ') + '; after layouts: ' + (@($available['after']) -join ', '))
            }
            if ($null -eq $resolvedBefore) {
                throw ("layout '" + $requestedLayout + "' does not exist in the before drawing; available layouts: " + (@($available['before']) -join ', '))
            }
            if ($null -eq $resolvedAfter) {
                throw ("layout '" + $requestedLayout + "' does not exist in the after drawing; available layouts: " + (@($available['after']) -join ', '))
            }
            $layoutNames.Add([string]$resolvedBefore)
        }

        # Review one drawing at a time (one document activation per side) and keep
        # the per-layout results in a lookup; the per-layout entries are assembled
        # afterwards so both sides stay aligned by name.
        $sideReviews = [ordered]@{ before = @{}; after = @{} }
        foreach ($key in @('before', 'after')) {
            $doc = $docs[$key]
            $sideMap = $sideReviews[$key]
            $null = Invoke-CadRetry -Block { (Com { $App.ActiveDocument = $doc }).Value }
            $null = Wait-ModelSpace -Document $doc -TimeoutMs 5000
            foreach ($layoutName in $layoutNames) {
                $resolved = Find-LayoutName -Requested ([string]$layoutName) -Available $available[$key]
                if ($null -eq $resolved) { $sideMap[[string]$layoutName] = $null; continue }
                $sideMap[[string]$layoutName] = Get-LayoutReview -App $App -Document $doc -Name ([string]$resolved) -SourcePath ([string]$sources[$key])
            }
        }

        $layoutEntries = New-Object System.Collections.Generic.List[object]
        foreach ($layoutName in $layoutNames) {
            $entry = [ordered]@{ name = [string]$layoutName }
            foreach ($key in @('before', 'after')) {
                $review = $sideReviews[$key][[string]$layoutName]
                if ($null -eq $review) {
                    # A layout that only one side has: report it as missing so the
                    # host can tell an added layout from a deleted one. totalCount
                    # stays null: a missing side contributes no real total, and a
                    # literal 0 would make an unknown total look like "0 entities"
                    # when the other side has no META either (P4.1).
                    $entry[$key] = [ordered]@{
                        path          = [string]$sources[$key]
                        missing       = $true
                        count         = 0
                        reportedCount = 0
                        totalCount    = $null
                        truncated     = $false
                        entities      = @()
                        layers        = @()
                    }
                } else {
                    $entry[$key] = $review
                }
            }
            $layoutEntries.Add($entry)
        }

        $availablePayload = [ordered]@{
            before = @($available['before'])
            after  = @($available['after'])
        }
        # A review keeps only the first 20000 entities per layout. When either
        # side is truncated the comparison is incomplete; say so at the top level
        # so the host can warn instead of reporting "no differences".
        $anyTruncated = $false
        $maxReportedCount = 0
        $maxTotalCount = $null
        foreach ($layoutName in $layoutNames) {
            foreach ($key in @('before', 'after')) {
                $review = $sideReviews[$key][[string]$layoutName]
                if ($null -eq $review) { continue }
                if ([bool]$review.truncated) { $anyTruncated = $true }
                if ($null -ne $review.reportedCount -and [int]$review.reportedCount -gt $maxReportedCount) { $maxReportedCount = [int]$review.reportedCount }
                if ($null -ne $review.totalCount) {
                    $reviewTotal = [int]$review.totalCount
                    if ($null -eq $maxTotalCount -or $reviewTotal -gt [int]$maxTotalCount) { $maxTotalCount = $reviewTotal }
                }
            }
        }
        if ($anyTruncated) {
            Warn ('the drawing has more than 20000 entities in some layout, so the comparison only covers the first 20000; differences beyond that limit are not reported')
        }
        if ($allLayouts) {
            return [ordered]@{
                layout           = 'all'
                availableLayouts = $availablePayload
                layouts          = $layoutEntries
                truncated        = $anyTruncated
                reportedCount    = $maxReportedCount
                totalCount       = $maxTotalCount
                elapsedMs        = [int]$clock.ElapsedMilliseconds
            }
        }
        $single = $layoutEntries[0]
        return [ordered]@{
            layout           = [string]$single.name
            before           = $single['before']
            after            = $single['after']
            availableLayouts = $availablePayload
            truncated        = $anyTruncated
            reportedCount    = $maxReportedCount
            totalCount       = $maxTotalCount
            elapsedMs        = [int]$clock.ElapsedMilliseconds
        }
    } finally {
        foreach ($key in @('before', 'after')) {
            if ($docs.Contains($key) -and $null -ne $docs[$key]) {
                try { $null = (Com -TimeoutMs 15000 -Block { $docs[$key].Close($false) }).Value }
                catch { Warn ('diff: could not close the temporary drawing: ' + $_.Exception.Message) }
                Start-Sleep -Milliseconds 300
            }
        }
        if ($null -ne $previous) {
            try { $null = Com { $App.ActiveDocument = $previous } } catch { }
        }
        Start-Sleep -Milliseconds 300
        try { Remove-Item -LiteralPath $tempRoot -Recurse -Force -ErrorAction SilentlyContinue } catch { }
    }
}

# ------------------------------------------------------------ diff markers
# Draw the difference markers onto a copy of the after drawing: 'removed' items
# become red crosses, everything else a red circle, all on the DIF_MARK layer.
# The after DWG itself is only ever read (copied), never opened or saved.

function Op-DiffMark {
    param($App, $a)
    $clock = [System.Diagnostics.Stopwatch]::StartNew()
    $afterPath = ''
    if ($null -ne $a.after -and ([string]$a.after).Trim()) { $afterPath = [System.IO.Path]::GetFullPath(([string]$a.after).Trim()) }
    if (-not $afterPath) { throw 'after is required: the path of the DWG the markers belong to' }
    if (-not (Test-Path -LiteralPath $afterPath)) { throw ("after file not found: " + $afterPath) }
    $outputPath = ''
    if ($null -ne $a.output -and ([string]$a.output).Trim()) { $outputPath = [System.IO.Path]::GetFullPath(([string]$a.output).Trim()) }
    if (-not $outputPath) { throw 'output is required: the full path of the marker DWG to write' }
    if ([System.IO.Path]::GetExtension($outputPath).ToLowerInvariant() -ne '.dwg') { $outputPath = $outputPath + '.dwg' }
    if ($outputPath.Equals($afterPath, [System.StringComparison]::OrdinalIgnoreCase)) {
        throw 'output must be a new file, not the after drawing itself (the after file is never modified)'
    }
    $outDir = [System.IO.Path]::GetDirectoryName($outputPath)
    if ($outDir -and -not (Test-Path -LiteralPath $outDir)) { New-Item -ItemType Directory -Force -Path $outDir | Out-Null }
    $layoutName = 'Model'
    if ($null -ne $a.layout -and ([string]$a.layout).Trim()) { $layoutName = ([string]$a.layout).Trim() }

    $markers = New-Object System.Collections.Generic.List[object]
    if ($null -ne $a.markers) {
        foreach ($value in @($a.markers)) { if ($null -ne $value) { $markers.Add($value) } }
    }
    if ($markers.Count -eq 0) { throw 'markers must contain at least one {x, y} object' }
    if ($markers.Count -gt 500) { throw ('markers accepts at most 500 items (got ' + $markers.Count + ')') }

    $layerName = 'DIF_MARK'
    $previous = $null
    try { $previous = $App.ActiveDocument } catch { }
    $doc = $null
    $created = 0
    $failed = 0
    $saved = $false
    $outputWritten = $false
    try {
        # The file is rebuilt from the after drawing, so a stale in-memory copy of
        # the output path must be closed instead of reused.
        $openOutput = Find-OpenDocument -App $App -Name $outputPath
        if ($null -ne $openOutput) {
            try { $null = (Com -TimeoutMs 15000 -Block { $openOutput.Close($false) }).Value }
            catch { Warn ('diff_mark: could not close the previous copy of the output drawing: ' + $_.Exception.Message) }
            Start-Sleep -Milliseconds 300
        }
        Copy-Item -LiteralPath $afterPath -Destination $outputPath -Force
        $outputWritten = $true
        $opened = Open-DocumentByPath -App $App -Path $outputPath
        $doc = $opened.Document
        if ($null -eq $doc) { throw ('could not activate the marker drawing ' + $outputPath) }
        $null = Com { $App.ActiveDocument = $doc }
        $null = Wait-ModelSpace -Document $doc -TimeoutMs 5000

        $layoutNames = @(Get-DocumentLayoutNames -Document $doc)
        $resolved = Find-LayoutName -Requested $layoutName -Available $layoutNames
        if ($null -eq $resolved) {
            throw ("layout '" + $layoutName + "' does not exist in " + [System.IO.Path]::GetFileName($outputPath) + '; available layouts: ' + ($layoutNames -join ', '))
        }
        $layoutName = [string]$resolved
        # Entities are added through New-Entity (the tested path). The space object
        # is read with plain property access: sending a block object through the Com
        # helper enumerates it into its entity list, which loses the Add* methods.
        $space = $null
        if ($layoutName -ieq 'Model') {
            $space = $doc.ModelSpace
        } else {
            $layout = Get-DocumentLayoutObject -Document $doc -Name $layoutName
            if ($null -eq $layout) { throw ('layout not found: ' + $layoutName) }
            $space = $layout.Block
        }
        if ($null -eq $space) { throw ('could not open the target space of layout ' + $layoutName) }

        # Markers live on a dedicated red 0.50 mm layer; an existing layer is reused.
        $layer = $null
        try { $layer = (Com { $doc.Layers.Item($layerName) }).Value } catch { $layer = $null }
        if ($null -eq $layer) { $layer = (Com { $doc.Layers.Add($layerName) }).Value }
        try { $null = Com { $layer.color = 1 } } catch { Warn ('DIF_MARK color: ' + $_.Exception.Message) }
        try { $null = Com { $layer.Lineweight = 50 } } catch { Warn ('DIF_MARK lineweight: ' + $_.Exception.Message) }

        for ($mi = 0; $mi -lt $markers.Count; $mi++) {
            try {
                $marker = $markers[$mi]
                $x = [double]$marker.x
                $y = [double]$marker.y
                $r = 8.0
                if ($null -ne $marker.r) { $r = [double]$marker.r }
                if ($r -le 0) { throw 'r must be greater than 0' }
                $kind = 'circle'
                if ($null -ne $marker.kind -and ([string]$marker.kind).Trim()) { $kind = ([string]$marker.kind).Trim().ToLowerInvariant() }
                if (@('removed', 'cross', 'x') -contains $kind) {
                    $half = $r / [math]::Sqrt(2.0)
                    $specA = [pscustomobject]@{ type = 'line'; start = @(($x - $half), ($y - $half), 0.0); end = @(($x + $half), ($y + $half), 0.0); layer = $layerName }
                    $specB = [pscustomobject]@{ type = 'line'; start = @(($x - $half), ($y + $half), 0.0); end = @(($x + $half), ($y - $half), 0.0); layer = $layerName }
                    $null = New-Entity -Document $doc -Space $space -Spec $specA
                    $null = New-Entity -Document $doc -Space $space -Spec $specB
                } else {
                    $specC = [pscustomobject]@{ type = 'circle'; center = @($x, $y, 0.0); radius = $r; layer = $layerName }
                    $null = New-Entity -Document $doc -Space $space -Spec $specC
                }
                $created += 1
            } catch {
                $failed += 1
                Warn ('diff marker ' + ($mi + 1) + ' failed: ' + $_.Exception.Message)
            }
        }
        if ($created -eq 0) { throw ('no diff marker could be drawn (' + $failed + ' failed); check the coordinates and the layout') }
        try { $null = (Com -TimeoutMs 60000 -Block { $doc.Save() }).Value; $saved = $true }
        catch { throw ('the marker drawing was built but could not be saved: ' + $_.Exception.Message) }
    } finally {
        if ($null -ne $doc) {
            try { $null = (Com -TimeoutMs 15000 -Block { $doc.Close($false) }).Value }
            catch { Warn ('diff_mark: could not close the marker drawing: ' + $_.Exception.Message) }
            Start-Sleep -Milliseconds 300
        }
        if ($null -ne $previous) {
            try { $null = Com { $App.ActiveDocument = $previous } } catch { }
        }
        # A failed run must not leave a marker DWG that looks like a valid result.
        if (-not $saved -and $outputWritten -and (Test-Path -LiteralPath $outputPath)) {
            try { Remove-Item -LiteralPath $outputPath -Force -ErrorAction Stop } catch { Warn ('diff_mark: could not remove the incomplete output ' + $outputPath + ': ' + $_.Exception.Message) }
        }
    }
    return [ordered]@{
        action    = 'diff_mark'
        output    = $outputPath
        count     = $created
        failed    = $failed
        layer     = $layerName
        layout    = $layoutName
        saved     = $saved
        elapsedMs = [int]$clock.ElapsedMilliseconds
    }
}

# --------------------------------------------------------------- layouts

# ISO media names in both orientations, shared by layout create and viewport.
function Get-PlotMediaNames {
    return [ordered]@{
        landscape = [ordered]@{
            'A0' = 'ISO_A0_(1189.00_x_841.00_MM)'
            'A1' = 'ISO_A1_(841.00_x_594.00_MM)'
            'A2' = 'ISO_A2_(594.00_x_420.00_MM)'
            'A3' = 'ISO_A3_(420.00_x_297.00_MM)'
            'A4' = 'ISO_A4_(297.00_x_210.00_MM)'
        }
        portrait  = [ordered]@{
            'A0' = 'ISO_A0_(841.00_x_1189.00_MM)'
            'A1' = 'ISO_A1_(594.00_x_841.00_MM)'
            'A2' = 'ISO_A2_(420.00_x_594.00_MM)'
            'A3' = 'ISO_A3_(297.00_x_420.00_MM)'
            'A4' = 'ISO_A4_(210.00_x_297.00_MM)'
        }
    }
}

# "ISO_A3_(420.00_x_297.00_MM)" -> @(420.0, 297.0); $null when the name does not
# carry the size (a custom or device-defined media).
function Convert-MediaNameToSize {
    param([string]$MediaName)
    if (-not $MediaName) { return $null }
    $match = [regex]::Match([string]$MediaName, '\(([0-9.]+)_x_([0-9.]+)_(?:MM|Pixels)\)')
    if (-not $match.Success) { return $null }
    return @([double]$match.Groups[1].Value, [double]$match.Groups[2].Value)
}

function Op-Layout {
    param($App, $a)
    $doc = Get-AcadDocument -App $App
    $action = ([string]$a.action).Trim().ToLowerInvariant()
    if (-not $action) { $action = 'list' }

    if ($action -eq 'list') {
        $items = New-Object System.Collections.Generic.List[object]
        $count = [int](Com { $doc.Layouts.Count }).Value
        for ($i = 0; $i -lt $count; $i++) {
            $layout = (Com { $doc.Layouts.Item($i) }).Value
            $name = [string](Com { $layout.Name }).Value
            $media = ''
            $config = ''
            $paperUnits = 0
            $plotType = 0
            $rotation = 0
            try { $media = [string](Com { $layout.CanonicalMediaName }).Value } catch { }
            try { $config = [string](Com { $layout.ConfigName }).Value } catch { }
            try { $paperUnits = [int](Com { $layout.PaperUnits }).Value } catch { }
            try { $plotType = [int](Com { $layout.PlotType }).Value } catch { }
            try { $rotation = [int](Com { $layout.PlotRotation }).Value } catch { }
            $items.Add([ordered]@{
                name       = $name
                media      = $media
                config     = $config
                paperUnits = $paperUnits
                plotType   = $plotType
                rotation   = $rotation
            })
        }
        return [ordered]@{ count = $items.Count; layouts = $items }
    }

    if ($action -eq 'create') {
        $paperKey = ([string]$a.paper).Trim().ToUpperInvariant()
        if (-not $paperKey) { $paperKey = 'A3' }
        # Landscape long/short edges (A4 portrait is the documented default).
        $paperSizes = @{
            'A0' = @(1189.0, 841.0)
            'A1' = @(841.0, 594.0)
            'A2' = @(594.0, 420.0)
            'A3' = @(420.0, 297.0)
            'A4' = @(297.0, 210.0)
        }
        if (-not $paperSizes.ContainsKey($paperKey)) { throw "unknown paper '$paperKey' (use A0, A1, A2, A3 or A4)" }
        $mediaNames = Get-PlotMediaNames
        $landscape = ($paperKey -ne 'A4')
        if ($null -ne $a.landscape) { $landscape = ConvertTo-BoolStrict -Value $a.landscape -Label 'landscape' }
        $mediaName = [string]$mediaNames.landscape[$paperKey]
        if (-not $landscape) { $mediaName = [string]$mediaNames.portrait[$paperKey] }
        $name = [string]$a.name
        if (-not $name) { $name = 'CAD-' + $paperKey }
        $existing = $null
        try { $existing = (Com { $doc.Layouts.Item($name) }).Value } catch { }
        if ($null -ne $existing) { throw "layout '$name' already exists; choose another name" }
        $layout = (Com { $doc.Layouts.Add($name) }).Value
        $null = Com { $layout.ConfigName = 'DWG To PDF.pc3' }
        try { $null = Com { $layout.RefreshPlotDeviceInfo() } } catch { }
        $null = Com { $layout.PaperUnits = 1 }
        # The orientation has to land in the canonical media name itself: swapping
        # the returned numbers only used to make the report claim portrait while
        # the real layout stayed landscape (H8).
        try { $null = Com { $layout.CanonicalMediaName = $mediaName } }
        catch {
            throw ("could not set the paper size of layout '" + $name + "' to '" + $mediaName + "': " + $_.Exception.Message + ' (check that the DWG To PDF.pc3 plotter and that media name exist on this machine)')
        }
        try { $null = Com { $layout.PlotType = 5 } } catch { Warn ('layout plot type: ' + $_.Exception.Message) }
        try { $null = Com { $layout.PlotRotation = 0 } } catch { }
        try { $doc.ActiveLayout = $layout } catch { Warn ('activate layout: ' + $_.Exception.Message) }
        try { $doc.MSpace = $false } catch { }
        # Read the real direction back instead of trusting the request. The plot
        # device may need a moment to publish the canonical media name after
        # ConfigName/media changes, so retry briefly before reporting an empty one.
        $usedMedia = ''
        $mediaSw = [System.Diagnostics.Stopwatch]::StartNew()
        while ($mediaSw.ElapsedMilliseconds -lt 2500) {
            try { $usedMedia = [string](Com { $layout.CanonicalMediaName }).Value } catch { $usedMedia = '' }
            if ($usedMedia) { break }
            try { $null = (Com { $layout.RefreshPlotDeviceInfo() }).Value } catch { }
            Start-Sleep -Milliseconds 150
        }
        if (-not $usedMedia) { throw ("could not read the paper size of layout '" + $name + "' back from AutoCAD (media name is empty); the plot device may not be ready, retry once AutoCAD finished loading") }
        $usedSize = Convert-MediaNameToSize $usedMedia
        $width = 0.0
        $height = 0.0
        if ($null -ne $usedSize) {
            $width = [double]$usedSize[0]
            $height = [double]$usedSize[1]
        } else {
            if ($landscape) { $width = [double]$paperSizes[$paperKey][0]; $height = [double]$paperSizes[$paperKey][1] }
            else { $width = [double]$paperSizes[$paperKey][1]; $height = [double]$paperSizes[$paperKey][0] }
            Warn ('could not read the paper size back from layout ' + $name + ' (media: ' + $usedMedia + '); reporting the requested size')
        }
        $actualLandscape = ($width -ge $height)
        if ($actualLandscape -ne $landscape) {
            Warn ('layout ' + $name + ' uses media ' + $usedMedia + ', which is not the requested direction')
        }
        return [ordered]@{
            action             = 'create'
            name               = $name
            paper              = $paperKey
            media              = $usedMedia
            widthMm            = $width
            heightMm           = $height
            landscape          = $actualLandscape
            orientation        = $(if ($actualLandscape) { 'landscape' } else { 'portrait' })
            requestedLandscape = $landscape
        }
    }

    if ($action -eq 'viewport') {
        $layoutName = [string]$a.layout
        if (-not $layoutName) { $layoutName = [string](Com { $doc.ActiveLayout.Name }).Value }
        $layout = $null
        try { $layout = (Com { $doc.Layouts.Item($layoutName) }).Value } catch { $layout = $null }
        if ($null -eq $layout) { throw ("layout not found: " + $layoutName) }
        $null = Com { $doc.ActiveLayout = $layout }
        $null = Com { $doc.MSpace = $false }
        try { $null = Com { $layout.PaperUnits = 1 } } catch { }
        # The layout's OWN media defines the sheet size. The host no longer injects
        # A3 for a viewport, and the old 420x297 default silently shrank the
        # viewport on A0/A1/A2/A4 layouts (H19).
        $media = ''
        try { $media = [string](Com { $layout.CanonicalMediaName }).Value } catch { $media = '' }
        $paperSize = Convert-MediaNameToSize $media
        if ($null -eq $paperSize) {
            try {
                $plotSettings = Get-LayoutPlotSettings -Layout $layout
                $media = [string]$plotSettings.canonicalMediaName
                $paperSize = Convert-MediaNameToSize $media
            } catch { }
        }
        if ($null -eq $paperSize) {
            throw ("could not determine the paper size of layout '" + $layoutName + "' from its media name ('" + $media + "'); pass paper=A3 (or the real paper size) explicitly")
        }
        $paperWidth = [double]$paperSize[0]
        $paperHeight = [double]$paperSize[1]
        if ($null -ne $a.paper) {
            $paperKey = ([string]$a.paper).Trim().ToUpperInvariant()
            $paperSizes = @{ 'A0' = @(1189.0, 841.0); 'A1' = @(841.0, 594.0); 'A2' = @(594.0, 420.0); 'A3' = @(420.0, 297.0); 'A4' = @(297.0, 210.0) }
            if (-not $paperSizes.ContainsKey($paperKey)) { throw ("unknown paper '" + $paperKey + "' (use A0, A1, A2, A3 or A4)") }
            # Keep the layout's own orientation: a portrait layout must not get
            # landscape bounds from the paper override.
            $wasPortrait = ($paperHeight -gt $paperWidth)
            $paperWidth = [double]$paperSizes[$paperKey][0]
            $paperHeight = [double]$paperSizes[$paperKey][1]
            if ($wasPortrait) { $swap = $paperWidth; $paperWidth = $paperHeight; $paperHeight = $swap }
        }
        $margin = 10.0
        if ($null -ne $a.margin) { $margin = ConvertTo-NumberStrict -Value $a.margin -Label 'margin' }
        if ($margin -lt 0) { throw 'margin must not be negative' }
        $bounds = @($margin, $margin, ($paperWidth - $margin), ($paperHeight - $margin))
        if ($null -ne $a.bounds) {
            # Viewport bounds are exactly four numbers (K5).
            $bounds = ConvertTo-PointStrict -Value $a.bounds -Label 'bounds' -Count 4
        }
        $x0 = [double]$bounds[0]
        $y0 = [double]$bounds[1]
        $x1 = [double]$bounds[2]
        $y1 = [double]$bounds[3]
        $width = [math]::Abs($x1 - $x0)
        $height = [math]::Abs($y1 - $y0)
        if ($width -lt 1 -or $height -lt 1) { throw 'viewport bounds are too small' }
        $centerX = ($x0 + $x1) / 2.0
        $centerY = ($y0 + $y1) / 2.0

        $scaleFactor = 1.0
        $scaleText = '1:1'
        if ($a.scale) {
            $scaleText = ([string]$a.scale).Trim()
            if ($scaleText -match '^\s*(\d+(?:\.\d+)?)\s*[:/]\s*(\d+(?:\.\d+)?)\s*$') {
                $numerator = [double]$matches[1]
                $denominator = [double]$matches[2]
                if ($numerator -le 0 -or $denominator -le 0) { throw "invalid scale '$scaleText'" }
                $scaleFactor = $denominator / $numerator
            } elseif ($scaleText -match '^\d+(?:\.\d+)?$') {
                $scaleFactor = [double]$scaleText
            } else {
                throw "invalid scale '$scaleText' (use 1:1, 1:2, 2:1 or a number)"
            }
        }
        if ($scaleFactor -le 0) { throw 'scale must be positive' }
        $customScale = 1.0 / $scaleFactor

        $viewCenterX = 0.0
        $viewCenterY = 0.0
        try {
            $extMin = (Com { $doc.GetVariable('EXTMIN') }).Value
            $extMax = (Com { $doc.GetVariable('EXTMAX') }).Value
            $viewCenterX = ([double]@($extMin)[0] + [double]@($extMax)[0]) / 2.0
            $viewCenterY = ([double]@($extMin)[1] + [double]@($extMax)[1]) / 2.0
        } catch { }
        if ($null -ne $a.viewCenter) {
            # Viewport centre is exactly [x, y] (K5).
            $viewCenter = ConvertTo-PointStrict -Value $a.viewCenter -Label 'viewCenter' -Count 2
            $viewCenterX = [double]$viewCenter[0]
            $viewCenterY = [double]$viewCenter[1]
        }

        $clearViewports = $true
        if ($null -ne $a.clear) { $clearViewports = ConvertTo-BoolStrict -Value $a.clear -Label 'clear' }
        # Remember the existing viewports instead of deleting them up front: they
        # are removed only after the new viewport was created successfully, and a
        # failed creation removes its own half-built viewport (no empty layout).
        $oldViewportHandles = New-Object System.Collections.Generic.List[string]
        if ($clearViewports) {
            try {
                $psObject = (Com { $doc.PaperSpace }).Value
                $psCount = [int](Com { $psObject.Count }).Value
                for ($i = 0; $i -lt $psCount; $i++) {
                    $candidate = (Com { $psObject.Item($i) }).Value
                    $objectName = ''
                    try { $objectName = [string](Com { $candidate.ObjectName }).Value } catch { $objectName = '' }
                    if ($objectName -ne 'AcDbViewport') { continue }
                    $handle = ''
                    try { $handle = [string](Com { $candidate.Handle }).Value } catch { $handle = '' }
                    if ($handle) { $oldViewportHandles.Add($handle) }
                }
            } catch { Warn ('could not list the existing viewports: ' + $_.Exception.Message) }
        }

        # LISP here-strings interpolate with the current culture; format the
        # numbers with InvariantCulture so a comma decimal separator cannot break
        # the generated code.
        $invariant = [System.Globalization.CultureInfo]::InvariantCulture
        $centerXText = $centerX.ToString('0.######', $invariant)
        $centerYText = $centerY.ToString('0.######', $invariant)
        $widthText = $width.ToString('0.######', $invariant)
        $heightText = $height.ToString('0.######', $invariant)
        $customScaleText = $customScale.ToString('0.##########', $invariant)
        $viewCenterXText = $viewCenterX.ToString('0.######', $invariant)
        $viewCenterYText = $viewCenterY.ToString('0.######', $invariant)
        $safeName = $layoutName.Replace('\', '\\').Replace('"', '\"')
        $code = @"
(progn
  (setq *dsh-d* (vla-get-activedocument (vlax-get-acad-object)))
  (setq *dsh-lay* (vla-item (vla-get-layouts *dsh-d*) "$safeName"))
  (vla-put-activelayout *dsh-d* *dsh-lay*)
  (vla-put-mspace *dsh-d* :vlax-false)
  (setq *dsh-ps* (vla-get-paperspace *dsh-d*))
  (setq *dsh-vp* (vl-catch-all-apply (quote vla-addpviewport) (list *dsh-ps* (vlax-3d-point $centerXText $centerYText 0.0) $widthText $heightText)))
  (if (vl-catch-all-error-p *dsh-vp*)
    (strcat "ERR " (vl-catch-all-error-message *dsh-vp*))
    (progn
      (setq *dsh-hd* (vla-get-handle *dsh-vp*))
      (setq *dsh-on* (vl-catch-all-apply 'vla-put-viewporton (list *dsh-vp* :vlax-true)))
      (setq *dsh-s* (vl-catch-all-apply 'vla-put-customscale (list *dsh-vp* $customScaleText)))
      (setq *dsh-t* (vl-catch-all-apply 'vlax-put-property (list *dsh-vp* 'Target (vlax-3d-point $viewCenterXText $viewCenterYText 0.0))))
      (setq *dsh-l* (vl-catch-all-apply 'vla-put-displaylocked (list *dsh-vp* :vlax-true)))
      (vla-regen *dsh-d* 0)
      (strcat "handle=" *dsh-hd*
              " on=" (if (vl-catch-all-error-p *dsh-on*) "ERR" "ok")
              " target=" (if (vl-catch-all-error-p *dsh-t*) "ERR" "ok")
              " scale=" (if (vl-catch-all-error-p *dsh-s*) "ERR" "ok")
              " locked=" (if (vl-catch-all-error-p *dsh-l*) "ERR" "ok")
              " custom=" (vl-princ-to-string (vl-catch-all-apply 'vla-get-customscale (list *dsh-vp*)))))))
"@
        $invoke = Invoke-LispCode -Document $doc -Code $code -TimeoutMs 30000
        $resultText = [string]$invoke.result
        if ($resultText -match '^ERR ') { throw ('viewport creation failed: ' + $resultText.Substring(4).Trim()) }
        $handleMatch = [regex]::Match($resultText, 'handle=([^\s]+)')
        $newHandle = ''
        if ($handleMatch.Success) { $newHandle = $handleMatch.Groups[1].Value }
        if (-not $newHandle) { throw ('viewport creation failed: unexpected LISP result: ' + $resultText) }
        $failedSettings = @()
        if ($resultText -match 'on=ERR') { $failedSettings += 'viewportOn' }
        if ($resultText -match 'target=ERR') { $failedSettings += 'target' }
        if ($resultText -match 'scale=ERR') { $failedSettings += 'customScale' }
        if ($resultText -match 'locked=ERR') { $failedSettings += 'displayLocked' }
        if ($failedSettings.Count -gt 0) {
            # Roll the half-configured viewport back so the layout keeps its
            # previous state; report the failure instead of returning scale=1:2.
            try {
                $newEntity = (Com -TimeoutMs 10000 -Block { $doc.HandleToObject([string]$newHandle) }).Value
                if ($null -ne $newEntity) { $null = (Com -TimeoutMs 10000 -Block { $newEntity.Delete() }).Value }
            } catch { Warn ('could not remove the half-created viewport: ' + $_.Exception.Message) }
            throw ('viewport creation failed: ' + ($failedSettings -join ', ') + ' could not be set; the new viewport was removed')
        }
        # The new viewport is in place, so the previous ones can go now.
        $cleared = 0
        foreach ($oldHandle in $oldViewportHandles) {
            if ($oldHandle -eq $newHandle) { continue }
            try {
                $oldEntity = (Com -TimeoutMs 10000 -Block { $doc.HandleToObject([string]$oldHandle) }).Value
                if ($null -ne $oldEntity) { $null = (Com -TimeoutMs 10000 -Block { $oldEntity.Delete() }).Value; $cleared += 1 }
            } catch { Warn ('could not delete an old viewport: ' + $_.Exception.Message) }
        }
        return [ordered]@{
            action           = 'viewport'
            layout           = $layoutName
            media            = $media
            bounds           = @($x0, $y0, $x1, $y1)
            center           = @($centerX, $centerY)
            widthMm          = $width
            heightMm         = $height
            scale            = $scaleText
            customScale      = $customScale
            viewCenter       = @($viewCenterX, $viewCenterY)
            clearedViewports = $cleared
            handle           = $newHandle
            lisp             = $resultText
        }
    }

    throw "unknown layout action '$action' (use list|create|viewport)"
}

# --------------------------------------------------------------- batch rename

function Op-Rename {
    param($App, $a)
    $doc = Get-AcadDocument -App $App
    $target = ([string]$a.target).Trim().ToLowerInvariant()
    $kind = @{
        'layer' = 'Layers'; 'layers' = 'Layers'
        'block' = 'Blocks'; 'blocks' = 'Blocks'
        'textstyle' = 'TextStyles'; 'textstyles' = 'TextStyles'
        'dimstyle' = 'DimStyles'; 'dimstyles' = 'DimStyles'
        'layout' = 'Layouts'; 'layouts' = 'Layouts'
    }
    if (-not $kind.ContainsKey($target)) { throw "target must be layers, blocks, textstyles, dimstyles or layouts" }
    $property = $kind[$target]

    $collection = $null
    switch ($property) {
        'Layers' { $collection = (Com { $doc.Layers }).Value }
        'Blocks' { $collection = (Com { $doc.Blocks }).Value }
        'TextStyles' { $collection = (Com { $doc.TextStyles }).Value }
        'DimStyles' { $collection = (Com { $doc.DimStyles }).Value }
        'Layouts' { $collection = (Com { $doc.Layouts }).Value }
    }
    $names = New-Object System.Collections.Generic.List[string]
    if ($property -eq 'Blocks') {
        # The COM Block.Name property returns empty for anonymous blocks on this
        # build; read the block table through LISP instead.
        $code = @'
(progn
  (setq *dsh-rn-d* (vla-get-activedocument (vlax-get-acad-object)))
  (setq *dsh-rn-b* (vla-get-blocks *dsh-rn-d*))
  (setq *dsh-rn-n* (vla-get-count *dsh-rn-b*))
  (setq *dsh-rn-s* "")
  (setq *dsh-rn-i* 0)
  (while (< *dsh-rn-i* *dsh-rn-n*)
    (setq *dsh-rn-o* (vl-catch-all-apply 'vla-item (list *dsh-rn-b* *dsh-rn-i*)))
    (if (not (vl-catch-all-error-p *dsh-rn-o*))
      (setq *dsh-rn-s* (strcat *dsh-rn-s* (vl-princ-to-string (vla-get-name *dsh-rn-o*)) "\n")))
    (setq *dsh-rn-i* (1+ *dsh-rn-i*)))
  *dsh-rn-s*)
'@
        $invoke = Invoke-LispCode -Document $doc -Code $code -TimeoutMs 15000
        foreach ($line in ([string]$invoke.result -split "`n")) {
            $name = $line.TrimEnd("`r")
            if (-not $name -or $name.StartsWith('*')) { continue }
            $names.Add($name)
        }
    } else {
        $count = [int](Com { $collection.Count }).Value
        for ($i = 0; $i -lt $count; $i++) {
            $item = (Com { $collection.Item($i) }).Value
            $name = [string](Com { $item.Name }).Value
            if ($property -eq 'Layouts' -and $name -eq 'Model') { continue }
            $names.Add($name)
        }
    }

    $mapping = @{}
    if ($null -ne $a.mapping -and $a.mapping -is [pscustomobject]) {
        foreach ($entry in $a.mapping.PSObject.Properties) { $mapping[[string]$entry.Name] = [string]$entry.Value }
    }
    $rule = $a.rule
    if ($mapping.Count -gt 0 -and $null -ne $rule) { throw 'use either mapping or rule, not both' }
    if ($mapping.Count -eq 0 -and $null -eq $rule) { throw 'mapping or rule is required' }

    $pairs = New-Object System.Collections.Generic.List[object]
    if ($mapping.Count -gt 0) {
        foreach ($from in $mapping.Keys) {
            $pairs.Add([ordered]@{ from = [string]$from; to = [string]$mapping[$from] })
        }
    } else {
        $find = ''
        $replace = ''
        $prefix = ''
        $suffix = ''
        if ($null -ne $rule.find) { $find = [string]$rule.find }
        if ($null -ne $rule.replace) { $replace = [string]$rule.replace }
        if ($null -ne $rule.prefix) { $prefix = [string]$rule.prefix }
        if ($null -ne $rule.suffix) { $suffix = [string]$rule.suffix }
        if (-not $find -and -not $prefix -and -not $suffix) { throw 'rule needs find, prefix or suffix' }
        foreach ($name in $names) {
            if ($find -and -not $name.Contains($find)) { continue }
            $next = if ($find) { $name.Replace($find, $replace) } else { $name }
            $next = $prefix + $next + $suffix
            if ($next -ceq $name) { continue }
            $pairs.Add([ordered]@{ from = $name; to = $next })
        }
    }

    $sourceSet = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::OrdinalIgnoreCase)
    foreach ($name in $names) { $null = $sourceSet.Add($name) }
    $targetSet = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::OrdinalIgnoreCase)
    $invalidPattern = '[<>/\\":;?*|,=\x00-\x1F]'
    $plans = New-Object System.Collections.Generic.List[object]
    foreach ($pair in $pairs) {
        $from = ([string]$pair.from).Trim()
        $to = ([string]$pair.to).Trim()
        $status = 'ok'
        $detail = ''
        if (-not $from) { $status = 'invalid'; $detail = 'source name is empty' }
        elseif (-not $sourceSet.Contains($from)) { $status = 'missing'; $detail = 'source object is not in the current drawing' }
        elseif ($property -eq 'Layers' -and $from -eq '0') { $status = 'invalid'; $detail = 'layer 0 cannot be renamed' }
        elseif (-not $to) { $status = 'invalid'; $detail = 'new name is empty' }
        elseif ($to -match $invalidPattern) { $status = 'invalid'; $detail = 'new name contains an AutoCAD-invalid character' }
        elseif ($to -ceq $from) { $status = 'same'; $detail = 'unchanged' }
        elseif ($to -ieq $from) {
            # Only the letter case differs. The old -ieq comparison reported this
            # as 'same' and silently skipped the rename; AutoCAD decides whether
            # the case-only rename works, with a temporary-name detour in the LISP
            # below when the direct rename is refused.
            $status = 'ok'
            $detail = 'only the letter case changes'
            $null = $targetSet.Add($to)
        }
        elseif (-not $targetSet.Add($to)) { $status = 'duplicate-target'; $detail = 'another plan already uses this new name' }
        elseif ($sourceSet.Contains($to)) { $status = 'target-exists'; $detail = 'an object with the new name already exists (swaps/chains are not supported)' }
        $plans.Add([ordered]@{ from = $from; to = $to; status = $status; detail = $detail })
    }

    $invalid = @($plans | Where-Object { $_.status -ne 'ok' -and $_.status -ne 'same' })
    $dryRun = $true
    if ($null -ne $a.dryRun) { $dryRun = ConvertTo-BoolStrict -Value $a.dryRun -Label 'dryRun' }
    $validPairs = @($plans | Where-Object { $_.status -eq 'ok' })
    $backup = $null
    $applied = New-Object System.Collections.Generic.List[object]

    if (-not $dryRun) {
        if ($invalid.Count -gt 0) {
            throw ('rename plan has ' + $invalid.Count + ' problem(s); run with dryRun=true to inspect them first')
        }
        if ($validPairs.Count -gt 0) {
            if ($a.backupDir) {
                try { $backup = Backup-Document -Document $doc -BackupDir ([string]$a.backupDir) } catch { throw ('backup failed, write aborted: backup before rename: ' + $_.Exception.Message) }
            }
            $getter = 'vla-get-layers'
            if ($property -eq 'Blocks') { $getter = 'vla-get-blocks' }
            elseif ($property -eq 'TextStyles') { $getter = 'vla-get-textstyles' }
            elseif ($property -eq 'DimStyles') { $getter = 'vla-get-dimstyles' }
            elseif ($property -eq 'Layouts') { $getter = 'vla-get-layouts' }
            $pairText = ($validPairs | ForEach-Object {
                $fromEscaped = ([string]$_.from).Replace('\', '\\').Replace('"', '\"')
                $toEscaped = ([string]$_.to).Replace('\', '\\').Replace('"', '\"')
                # Third element marks a case-only rename: the LISP retries it
                # through a temporary name when AutoCAD refuses the direct rename.
                $caseOnly = 'nil'
                if ([string]$_.detail -eq 'only the letter case changes') { $caseOnly = 'T' }
                '(list "' + $fromEscaped + '" "' + $toEscaped + '" ' + $caseOnly + ')'
            }) -join ' '
            $code = @"
(progn
  (setq *dsh-d* (vla-get-activedocument (vlax-get-acad-object)))
  (setq *dsh-col* ($getter *dsh-d*))
  (setq *dsh-res* "")
  (foreach *dsh-p* (list $pairText)
    (setq *dsh-it* (vl-catch-all-apply 'vla-item (list *dsh-col* (car *dsh-p*))))
    (if (vl-catch-all-error-p *dsh-it*)
      (setq *dsh-res* (strcat *dsh-res* (car *dsh-p*) "\tmissing\n"))
      (progn
        (setq *dsh-err* nil)
        (setq *dsh-rr* (vl-catch-all-apply 'vla-put-name (list *dsh-it* (cadr *dsh-p*))))
        (if (vl-catch-all-error-p *dsh-rr*)
          (progn
            (setq *dsh-err* (vl-catch-all-error-message *dsh-rr*))
            (if (caddr *dsh-p*)
              (progn
                ;; Case-only rename refused because the old name is still taken;
                ;; rename to a temporary name first, then to the requested case.
                (setq *dsh-tmp* (strcat (car *dsh-p*) "_dsh_case_tmp"))
                (setq *dsh-rt* (vl-catch-all-apply 'vla-put-name (list *dsh-it* *dsh-tmp*)))
                (if (vl-catch-all-error-p *dsh-rt*)
                  (setq *dsh-err* (strcat *dsh-err* " (temporary name failed: " (vl-catch-all-error-message *dsh-rt*) ")"))
                  (progn
                    (setq *dsh-rr2* (vl-catch-all-apply 'vla-put-name (list *dsh-it* (cadr *dsh-p*))))
                    (if (vl-catch-all-error-p *dsh-rr2*)
                      (progn
                        ;; Put the original name back: a failed case-only rename
                        ;; must not leave a *_dsh_case_tmp name in the drawing.
                        (setq *dsh-rb* (vl-catch-all-apply 'vla-put-name (list *dsh-it* (car *dsh-p*))))
                        (if (vl-catch-all-error-p *dsh-rb*)
                          (setq *dsh-err* (strcat (vl-catch-all-error-message *dsh-rr2*) "; the temporary name " *dsh-tmp* " could not be rolled back"))
                          (setq *dsh-err* (strcat (vl-catch-all-error-message *dsh-rr2*) "; the original name was restored"))
                        )
                      )
                      (setq *dsh-err* nil)
                    )
                  )
                )
              )
            )
          )
        )
        (setq *dsh-res* (strcat *dsh-res* (car *dsh-p*) "\t"
          (if *dsh-err* (strcat "ERR " *dsh-err*) "ok") "\n"))
      )))
  *dsh-res*)
"@
            $invoke = Invoke-LispCode -Document $doc -Code $code -TimeoutMs 30000
            $resultText = [string]$invoke.result
            foreach ($line in ($resultText -split "`n")) {
                $entry = $line.TrimEnd("`r")
                if (-not $entry) { continue }
                $parts = $entry.Split("`t")
                $from = $parts[0]
                $result = if ($parts.Count -gt 1) { $parts[1] } else { 'unknown' }
                $plan = $validPairs | Where-Object { $_.from -eq $from } | Select-Object -First 1
                $applied.Add([ordered]@{
                    from  = $from
                    to    = if ($plan) { $plan.to } else { '' }
                    ok    = ($result -eq 'ok')
                    error = if ($result -eq 'ok') { $null } else { $result }
                })
            }
            try { $null = Com -TimeoutMs 10000 -Block { $doc.Regen(0) } } catch { }
        }
    }

    return [ordered]@{
        target    = $target
        property  = $property
        dryRun    = $dryRun
        count     = $names.Count
        planned   = $plans.Count
        applied   = $applied
        backup    = $backup
        plans     = $plans
        errors    = $invalid
        changed   = @($applied | Where-Object { $_.ok }).Count
    }
}

# --------------------------------------------------------------------- clean
# Maintenance pass for the active drawing. The LISP below is ASCII-only and
# reports one summary line plus a few sample handles; PURGE and AUDIT run
# afterwards through COM / the command line. The host supplies the backup
# folder before the first change, and the operation only touches model space.

function Get-SpaceEntityCount {
    param($Document)
    $model = 0
    $paper = 0
    try { $model = [int](Com { $Document.ModelSpace.Count }).Value } catch { }
    try { $paper = [int](Com { $Document.PaperSpace.Count }).Value } catch { }
    return [ordered]@{ model = $model; paper = $paper }
}

function Get-NamedObjectCount {
    param($Document)
    $total = 0
    try { $total += [int](Com { $Document.Layers.Count }).Value } catch { }
    try { $total += [int](Com { $Document.Blocks.Count }).Value } catch { }
    try { $total += [int](Com { $Document.Linetypes.Count }).Value } catch { }
    try { $total += [int](Com { $Document.TextStyles.Count }).Value } catch { }
    try { $total += [int](Com { $Document.DimStyles.Count }).Value } catch { }
    try { $total += [int](Com { $Document.Layouts.Count }).Value } catch { }
    return $total
}

function Format-LispString {
    param([string]$Text)
    $value = ''
    if ($null -ne $Text) { $value = [string]$Text }
    $value = $value.Replace('\', '\\').Replace('"', '\"')
    $value = $value.Replace("`r", ' ').Replace("`n", ' ')
    return '"' + $value + '"'
}

# ------------------------------------------------ streamed LISP row output (W17)
# Large scans used to grow one big result string with (strcat ...) per row, which
# is O(n^2) in AutoLISP and turns into a multi-megabyte string sent back through a
# temp file anyway. The generators below write each row with write-line to a
# %TEMP% file and return only a one-line summary; PowerShell reads the file with
# the ANSI encoding afterwards.
function New-LispRowsPath([string]$Prefix) {
    return (Join-Path $env:TEMP ('dsh-cad-' + $Prefix + '-' + [guid]::NewGuid().ToString('N').Substring(0, 8) + '.txt'))
}

function Read-LispRowsFile([string]$Path) {
    if (-not $Path -or -not (Test-Path -LiteralPath $Path)) { return @() }
    try { return [System.IO.File]::ReadAllLines($Path, $script:AnsiEncoding) }
    catch {
        Warn ('could not read the row output file ' + $Path + ': ' + $_.Exception.Message)
        return @()
    }
}

function Remove-LispRowsFile([string]$Path) {
    if ($Path -and (Test-Path -LiteralPath $Path)) { Remove-Item -LiteralPath $Path -Force -ErrorAction SilentlyContinue }
}

# LISP open() takes the path as a string; forward slashes keep the literal short
# and work on every AutoCAD build.
function Format-LispOutputPath([string]$Path) {
    return (Format-LispString (([string]$Path).Replace('\', '/')))
}

# Expand the __NAME__ placeholders of a generated LISP template in ONE pass, so a
# value inserted here is never scanned again by a later replacement. That is what
# keeps caller data (an attribute value, a replacement text, even a pathological
# block definition name) that happens to contain the literal "__OUT__" from being
# rewritten into the row-file path: the original generators inserted the caller
# data first and then kept replacing "__OUT__"/"__BLOCK__"/... over the whole
# string. `BLOCKEF` is listed before `BLOCK` so the longer placeholder wins.
function Expand-LispTemplate {
    param([string]$Template, [hashtable]$Values)
    if (-not $Template) { return $Template }
    $matches = [regex]::Matches($Template, '__(OUT|DRY|BLOCKEF|BLOCK|PAYLOAD)__')
    if ($matches.Count -eq 0) {
        throw 'internal error: the generated LISP template has no __PLACEHOLDER__ to expand (refusing to send it to AutoCAD)'
    }
    $builder = New-Object System.Text.StringBuilder
    $position = 0
    foreach ($match in $matches) {
        [void]$builder.Append($Template.Substring($position, $match.Index - $position))
        $name = $match.Groups[1].Value
        if ($Values.ContainsKey($name)) {
            [void]$builder.Append([string]$Values[$name])
        } else {
            throw ('internal error: the generated LISP template uses __' + $name + '__ but no value was supplied')
        }
        $position = $match.Index + $match.Length
    }
    [void]$builder.Append($Template.Substring($position))
    return $builder.ToString()
}

function Get-CleanLispCode {
    param([bool]$DryRun, [bool]$Duplicates, [bool]$Zero, [bool]$Text)
    $code = @'
(progn
  (defun dsh-c-num (v) (rtos (atof (rtos v 2 6)) 2 4))
  (defun dsh-c-nn (v) (if (null v) "" (dsh-c-num v)))
  (defun dsh-c-ii (v) (if (null v) "" (itoa v)))
  (defun dsh-c-ss (v) (if (null v) "" (vl-princ-to-string v)))
  (defun dsh-c-pt (p) (strcat (dsh-c-num (car p)) "," (dsh-c-num (cadr p)) "," (dsh-c-nn (caddr p))))
  (defun dsh-c-trim (s) (vl-string-trim " \t\r\n" s))
  (defun dsh-c-strip (s / i n c nx out)
    (setq i 1 n (strlen s) out "")
    (while (<= i n)
      (setq c (substr s i 1))
      (if (= c "\\")
        (progn
          (setq nx (if (< i n) (substr s (1+ i) 1) ""))
          (cond
            ((member nx (list "P" "~" "\\" "{" "}"))
             (setq i (+ i 2)))
            ((member nx (list "f" "F" "H" "h" "W" "w" "Q" "q" "C" "c" "T" "t" "A" "a" "p" "S" "s"))
             (setq i (+ i 2))
             (while (and (<= i n) (/= (substr s i 1) ";")) (setq i (1+ i)))
             (setq i (1+ i)))
            (T (setq out (strcat out nx) i (+ i 2)))))
        (progn (setq out (strcat out c) i (1+ i)))))
    (dsh-c-trim out))
  (defun dsh-c-join (parts / out)
    ;; Concatenate a list of strings pairwise (AutoLISP caps strcat at 255
    ;; arguments) so a polyline key no longer copies the whole accumulated string
    ;; per vertex (O(N^2)).
    (while (cdr parts)
      (setq out nil)
      (while parts
        (if (cdr parts)
          (progn (setq out (cons (strcat (car parts) (cadr parts)) out)) (setq parts (cddr parts)))
          (progn (setq out (cons (car parts) out)) (setq parts nil))))
      (setq parts (reverse out)))
    (if parts (car parts) ""))
  (defun dsh-c-key (e / d typ lay pts fl elev p1 p2 parts)
    (setq d (entget e) typ (cdr (assoc 0 d)) lay (strcase (cdr (assoc 8 d))))
    (cond
      ((= typ "LINE")
        (setq p1 (dsh-c-pt (cdr (assoc 10 d))) p2 (dsh-c-pt (cdr (assoc 11 d))))
        (strcat "L|" lay "|" (if (< p1 p2) (strcat p1 ";" p2) (strcat p2 ";" p1))))
      ((= typ "CIRCLE") (strcat "C|" lay "|" (dsh-c-pt (cdr (assoc 10 d))) "|" (dsh-c-num (cdr (assoc 40 d)))))
      ((= typ "ARC") (strcat "A|" lay "|" (dsh-c-pt (cdr (assoc 10 d))) "|" (dsh-c-num (cdr (assoc 40 d))) "|" (dsh-c-num (cdr (assoc 50 d))) "|" (dsh-c-num (cdr (assoc 51 d)))))
      ((= typ "TEXT")
        (strcat "T|" lay "|" (dsh-c-strip (cdr (assoc 1 d))) "|" (dsh-c-pt (cdr (assoc 10 d))) "|"
                (dsh-c-nn (cdr (assoc 40 d))) "|" (dsh-c-nn (cdr (assoc 50 d))) "|" (dsh-c-nn (cdr (assoc 41 d))) "|"
                (dsh-c-ii (cdr (assoc 72 d))) "|" (dsh-c-ii (cdr (assoc 73 d))) "|" (dsh-c-ss (cdr (assoc 7 d)))))
      ((= typ "MTEXT")
        (strcat "M|" lay "|" (dsh-c-strip (cdr (assoc 1 d))) "|" (dsh-c-pt (cdr (assoc 10 d))) "|"
                (dsh-c-nn (cdr (assoc 40 d))) "|" (dsh-c-nn (cdr (assoc 50 d))) "|" (dsh-c-nn (cdr (assoc 41 d))) "|"
                (dsh-c-ii (cdr (assoc 71 d))) "|" (dsh-c-ss (cdr (assoc 7 d)))))
      ((= typ "POINT") (strcat "P|" lay "|" (dsh-c-pt (cdr (assoc 10 d)))))
      ((= typ "LWPOLYLINE")
        (setq fl (cdr (assoc 70 d)) elev (cdr (assoc 38 d)))
        (if (null fl) (setq fl 0))
        ;; Collect the vertex/bulge/width fragments and join them pairwise: the
        ;; old loop copied the whole accumulated string per vertex (O(N^2) on
        ;; polyline-heavy drawings) (P4.1).
        (setq parts nil)
        (foreach pr d
          (cond
            ((= (car pr) 10) (setq parts (cons (strcat (dsh-c-pt (cdr pr)) ";") parts)))
            ((= (car pr) 42) (setq parts (cons (strcat "b" (dsh-c-num (cdr pr)) ";") parts)))
            ((or (= (car pr) 40) (= (car pr) 41)) (setq parts (cons (strcat "w" (itoa (car pr)) "=" (dsh-c-num (cdr pr)) ";") parts)))))
        (setq pts (dsh-c-join (reverse parts)))
        (strcat "W|" lay "|" pts "|" (itoa (if (= 1 (logand 1 fl)) 1 0)) "|" (dsh-c-nn elev)))
      (T nil)))
  (setq *dsh-c-doc* (vla-get-activedocument (vlax-get-acad-object)))
  (defun dsh-c-merge3 (a b c / out take ia)
    (setq out nil)
    (while (or a b c)
      (cond
        ((and a (or (null b) (<= (car (car a)) (car (car b)))) (or (null c) (<= (car (car a)) (car (car c)))))
          (setq take (car a) a (cdr a)))
        ((and b (or (null c) (<= (car (car b)) (car (car c)))))
          (setq take (car b) b (cdr b)))
        (T (setq take (car c) c (cdr c))))
      (setq ia (car take))
      (while (and a (= (car (car a)) ia)) (setq a (cdr a)))
      (while (and b (= (car (car b)) ia)) (setq b (cdr b)))
      (while (and c (= (car (car c)) ia)) (setq c (cdr c)))
      (setq out (cons take out)))
    (reverse out))
  (setq *dsh-c-dry* __FLAG_DRY__)
  (setq *dsh-c-want-dup* __FLAG_DUP__)
  (setq *dsh-c-want-zero* __FLAG_ZERO__)
  (setq *dsh-c-want-text* __FLAG_TEXT__)
  (setq *dsh-c-c1* 0 *dsh-c-c2* 0 *dsh-c-c3* 0 *dsh-c-out* "")
  (setq *dsh-c-ss* (ssget "_X" (quote ((410 . "Model")))))
  (setq *dsh-c-i* 0)
  (setq *dsh-c-n* (if *dsh-c-ss* (sslength *dsh-c-ss*) 0))
  ;; Phase 1: collect duplicate keys / zero-length / empty-text candidates as
  ;; (scan-index . handle) pairs (the duplicate list also carries the key).
  ;; Nothing is deleted in this phase, so an interrupted scan leaves the drawing
  ;; untouched. Handles are recorded so the delete phase never depends on
  ;; selection-set indices, which are not a stable way to fetch entities once the
  ;; drawing is modified.
  (setq *dsh-c-pairs* nil *dsh-c-zero* nil *dsh-c-text* nil *dsh-c-dups* nil)
  (while (< *dsh-c-i* *dsh-c-n*)
    (setq *dsh-c-e* (ssname *dsh-c-ss* *dsh-c-i*))
    (setq *dsh-c-ed* (entget *dsh-c-e*))
    (setq *dsh-c-typ* (cdr (assoc 0 *dsh-c-ed*)))
    (setq *dsh-c-h* (cdr (assoc 5 *dsh-c-ed*)))
    (if *dsh-c-want-dup*
      (progn
        (setq *dsh-c-key* (dsh-c-key *dsh-c-e*))
        (if *dsh-c-key* (setq *dsh-c-pairs* (cons (cons *dsh-c-key* (cons *dsh-c-i* *dsh-c-h*)) *dsh-c-pairs*)))))
    (if *dsh-c-want-zero*
      (cond
        ((= *dsh-c-typ* "LINE")
          (if (<= (distance (cdr (assoc 10 *dsh-c-ed*)) (cdr (assoc 11 *dsh-c-ed*))) 0.001) (setq *dsh-c-zero* (cons (cons *dsh-c-i* *dsh-c-h*) *dsh-c-zero*))))
        ((or (= *dsh-c-typ* "CIRCLE") (= *dsh-c-typ* "ARC"))
          (if (<= (cdr (assoc 40 *dsh-c-ed*)) 0.001) (setq *dsh-c-zero* (cons (cons *dsh-c-i* *dsh-c-h*) *dsh-c-zero*))))))
    (if *dsh-c-want-text*
      (cond
        ((= *dsh-c-typ* "TEXT")
          (if (= (dsh-c-trim (cdr (assoc 1 *dsh-c-ed*))) "") (setq *dsh-c-text* (cons (cons *dsh-c-i* *dsh-c-h*) *dsh-c-text*))))
        ((= *dsh-c-typ* "MTEXT")
          (if (= (dsh-c-strip (cdr (assoc 1 *dsh-c-ed*))) "") (setq *dsh-c-text* (cons (cons *dsh-c-i* *dsh-c-h*) *dsh-c-text*))))))
    (setq *dsh-c-i* (1+ *dsh-c-i*)))
  ;; Phase 2: duplicate detection in O(n log n). The old code searched one growing
  ;; string per entity (O(n^2)); that is what made a large drawing time out.
  (if *dsh-c-want-dup*
    (progn
      (setq *dsh-c-pairs* (vl-sort *dsh-c-pairs* (function (lambda (a b) (if (equal (car a) (car b)) (< (cadr a) (cadr b)) (< (car a) (car b)))))))
      (setq *dsh-c-prev* nil)
      (foreach *dsh-c-p* *dsh-c-pairs*
        (if (and *dsh-c-prev* (equal (car *dsh-c-p*) *dsh-c-prev*))
          (setq *dsh-c-dups* (cons (cons (cadr *dsh-c-p*) (cddr *dsh-c-p*)) *dsh-c-dups*))
          (setq *dsh-c-prev* (car *dsh-c-p*))))
      (setq *dsh-c-dups* (reverse *dsh-c-dups*))
      (setq *dsh-c-pairs* nil)))
  (setq *dsh-c-zero* (reverse *dsh-c-zero*))
  (setq *dsh-c-text* (reverse *dsh-c-text*))
  ;; Phase 3: delete only after the scan finished; a duplicate that is also a
  ;; zero-length/empty-text entity keeps the duplicate classification (the same
  ;; precedence as before), so the three sorted (index . handle) lists are
  ;; merged on the fly. Each entity is resolved through handent: the scan index is
  ;; only used for ordering, never to fetch the entity once deletions start.
  (setq *dsh-c-kills* (dsh-c-merge3 *dsh-c-dups* *dsh-c-zero* *dsh-c-text*))
  (setq *dsh-c-dlist* *dsh-c-dups* *dsh-c-zlist* *dsh-c-zero* *dsh-c-tlist* *dsh-c-text*)
  (foreach *dsh-c-item* *dsh-c-kills*
    (setq *dsh-c-ki* (car *dsh-c-item*))
    (while (and *dsh-c-dlist* (< (car (car *dsh-c-dlist*)) *dsh-c-ki*)) (setq *dsh-c-dlist* (cdr *dsh-c-dlist*)))
    (while (and *dsh-c-zlist* (< (car (car *dsh-c-zlist*)) *dsh-c-ki*)) (setq *dsh-c-zlist* (cdr *dsh-c-zlist*)))
    (while (and *dsh-c-tlist* (< (car (car *dsh-c-tlist*)) *dsh-c-ki*)) (setq *dsh-c-tlist* (cdr *dsh-c-tlist*)))
    (setq *dsh-c-kind* (cond
      ((and *dsh-c-dlist* (= (car (car *dsh-c-dlist*)) *dsh-c-ki*)) "dup")
      ((and *dsh-c-zlist* (= (car (car *dsh-c-zlist*)) *dsh-c-ki*)) "zero")
      (T "text")))
    (setq *dsh-c-e* (handent (cdr *dsh-c-item*)))
    (if *dsh-c-e*
      (progn
        (setq *dsh-c-ed* (entget *dsh-c-e*))
        (if (= *dsh-c-kind* "dup") (setq *dsh-c-c1* (1+ *dsh-c-c1*))
          (if (= *dsh-c-kind* "zero") (setq *dsh-c-c2* (1+ *dsh-c-c2*))
            (setq *dsh-c-c3* (1+ *dsh-c-c3*))))
        (if (< (strlen *dsh-c-out*) 600)
          (setq *dsh-c-out* (strcat *dsh-c-out* (strcase *dsh-c-kind*) "\t" (cdr (assoc 5 *dsh-c-ed*)) "\n")))
        (if (not *dsh-c-dry*) (entdel *dsh-c-e*)))))
  (strcat "dup=" (itoa *dsh-c-c1*) " zero=" (itoa *dsh-c-c2*) " text=" (itoa *dsh-c-c3*) "\n" *dsh-c-out*))
'@
    $code = $code.Replace('__FLAG_DRY__', $(if ($DryRun) { 'T' } else { 'nil' }))
    $code = $code.Replace('__FLAG_DUP__', $(if ($Duplicates) { 'T' } else { 'nil' }))
    $code = $code.Replace('__FLAG_ZERO__', $(if ($Zero) { 'T' } else { 'nil' }))
    $code = $code.Replace('__FLAG_TEXT__', $(if ($Text) { 'T' } else { 'nil' }))
    return $code
}

function Op-Clean {
    param($App, $a)
    $doc = Get-AcadDocument -App $App
    $clock = [System.Diagnostics.Stopwatch]::StartNew()
    $dryRun = $false
    if ($null -ne $a.dryRun) { $dryRun = ConvertTo-BoolStrict -Value $a.dryRun -Label 'dryRun' }
    $save = $true
    if ($null -ne $a.save) { $save = ConvertTo-BoolStrict -Value $a.save -Label 'save' }

    $steps = @('duplicates', 'zero', 'text', 'purge', 'audit')
    if ($null -ne $a.steps) {
        $requested = @()
        foreach ($value in @($a.steps)) {
            $name = ([string]$value).Trim().ToLowerInvariant()
            if ($name) { $requested += $name }
        }
        # An explicitly supplied empty array means "do nothing"; it used to fall
        # back to the full destructive default set and then save the drawing.
        if ($requested.Count -eq 0) {
            throw 'steps was empty; pass at least one of duplicates, zero, text, purge, audit, or omit steps to run them all'
        }
        $steps = $requested
    }
    $known = @('duplicates', 'zero', 'text', 'purge', 'audit')
    foreach ($name in $steps) {
        if ($known -notcontains $name) {
            throw ("unknown clean step '" + $name + "'; use duplicates, zero, text, purge or audit")
        }
    }
    $doDup = $steps -contains 'duplicates'
    $doZero = $steps -contains 'zero'
    $doText = $steps -contains 'text'
    $doPurge = $steps -contains 'purge'
    $doAudit = $steps -contains 'audit'

    $entitiesBefore = Get-SpaceEntityCount -Document $doc
    $namedBefore = Get-NamedObjectCount -Document $doc
    $savedBefore = $false
    try { $savedBefore = [bool](Com { $doc.Saved }).Value } catch { }

    $backup = $null
    if (-not $dryRun -and $a.backupDir) {
        try { $backup = Backup-Document -Document $doc -BackupDir ([string]$a.backupDir) }
        catch { throw ('backup failed, write aborted: backup before clean: ' + $_.Exception.Message) }
    }

    $removed = [ordered]@{ duplicates = 0; zeroLength = 0; emptyText = 0 }
    $samples = [ordered]@{ duplicates = @(); zeroLength = @(); emptyText = @() }
    if ($doDup -or $doZero -or $doText) {
        $code = Get-CleanLispCode -DryRun $dryRun -Duplicates $doDup -Zero $doZero -Text $doText
        try {
            $invoke = Invoke-LispCode -Document $doc -Code $code -TimeoutMs 120000
        } catch {
            # The LISP now deletes only after the complete scan (see
            # Get-CleanLispCode), so an interrupted scan leaves the drawing as it
            # was; say that instead of only reporting a bare timeout.
            $detail = $_.Exception.Message
            if (-not $dryRun) {
                # The LISP deletes only after the complete scan, but the timeout can
            # also hit the delete phase, so the drawing state is unknown here (P4
            # review M1). Never claim it is unchanged.
            throw ('the clean scan did not finish; the scan may have completed and some entities may already have been deleted, so the number removed is unknown: ' + $detail + '. Check the entity count or restore a snapshot; retry with dryRun=true to see the scan result, or split the steps (for example steps without duplicates).')
            }
            throw
        }
        $resultText = [string]$invoke.result
        $summary = [regex]::Match($resultText, 'dup=(\d+) zero=(\d+) text=(\d+)')
        if (-not $summary.Success) { throw ('clean scan returned an unexpected result: ' + $resultText) }
        $removed.duplicates = [int]$summary.Groups[1].Value
        $removed.zeroLength = [int]$summary.Groups[2].Value
        $removed.emptyText = [int]$summary.Groups[3].Value
        foreach ($line in ($resultText -split "`n")) {
            $entry = $line.TrimEnd("`r").Trim()
            if (-not $entry -or $entry.StartsWith('dup=')) { continue }
            $parts = $entry.Split("`t")
            if ($parts.Count -lt 2) { continue }
            $kind = $parts[0].ToLowerInvariant()
            $handle = $parts[1]
            if ($kind -eq 'dup' -and $samples.duplicates.Count -lt 8) { $samples.duplicates += $handle }
            elseif ($kind -eq 'zero' -and $samples.zeroLength.Count -lt 8) { $samples.zeroLength += $handle }
            elseif ($kind -eq 'text' -and $samples.emptyText.Count -lt 8) { $samples.emptyText += $handle }
        }
    }

    $purgeResult = [ordered]@{ ran = $false; removedObjects = 0 }
    if ($doPurge) {
        if ($dryRun) {
            $purgeResult.hint = 'dryRun=true does not purge; run with dryRun=false to remove unused named objects'
        } else {
            try {
                $null = (Com -TimeoutMs 120000 -Block { $doc.PurgeAll() }).Value
                $purgeResult.ran = $true
            } catch {
                Warn ('PurgeAll failed, retrying with the command-line PURGE: ' + $_.Exception.Message)
                $purgeCode = '(progn (setq *dsh-p* (vl-catch-all-apply (quote (lambda () (command "_.-PURGE" "_All" "*" "_N"))))) (if (vl-catch-all-error-p *dsh-p*) (strcat "ERR " (vl-catch-all-error-message *dsh-p*)) "OK"))'
                $purgeInvoke = Invoke-LispCode -Document $doc -Code $purgeCode -TimeoutMs 120000
                if ([string]$purgeInvoke.result -like 'ERR*') {
                    throw ('purge failed: ' + ([string]$purgeInvoke.result).Substring(4).Trim())
                }
                $purgeResult.ran = $true
            }
            if ($purgeResult.ran) {
                $namedAfterPurge = Get-NamedObjectCount -Document $doc
                $purgeResult.removedObjects = [math]::Max(0, $namedBefore - $namedAfterPurge)
            }
        }
    }

    $auditResult = [ordered]@{ ran = $false; ok = $false }
    if ($doAudit) {
        if ($dryRun) {
            $auditResult.hint = 'dryRun=true skips AUDIT'
        } else {
            $auditCode = '(progn (setq *dsh-a* (vl-catch-all-apply (quote (lambda () (command "_.AUDIT" "_Y"))))) (if (vl-catch-all-error-p *dsh-a*) (strcat "ERR " (vl-catch-all-error-message *dsh-a*)) "OK"))'
            $auditInvoke = Invoke-LispCode -Document $doc -Code $auditCode -TimeoutMs 120000
            $auditResult.ran = $true
            if ([string]$auditInvoke.result -like 'ERR*') {
                Warn ('audit: ' + ([string]$auditInvoke.result).Substring(4).Trim())
            } else {
                $auditResult.ok = $true
            }
        }
    }

    $entitiesAfter = Get-SpaceEntityCount -Document $doc
    $namedAfter = Get-NamedObjectCount -Document $doc
    $changed = ($removed.duplicates + $removed.zeroLength + $removed.emptyText) -gt 0
    if ($purgeResult.removedObjects -gt 0) { $changed = $true }

    $saved = $false
    $saveSkipped = ''
    if ($dryRun) {
        $saveSkipped = 'dryRun=true makes no changes'
    } elseif (-not $save) {
        $saveSkipped = 'save=false keeps the changes in memory only'
    } else {
        $fullName = ''
        try { $fullName = [string](Com { $doc.FullName }).Value } catch { }
        if (-not $fullName -or -not (Test-Path -LiteralPath $fullName)) {
            $saveSkipped = 'the drawing has never been saved, so there is no file to overwrite; save it with cad_file action=save first'
        } else {
            try {
                $null = (Com -TimeoutMs 60000 -Block { $doc.Save() }).Value
                $saved = $true
            } catch { Warn ('save after clean: ' + $_.Exception.Message) }
        }
    }
    $savedAfter = $savedBefore
    try { $savedAfter = [bool](Com { $doc.Saved }).Value } catch { }

    return [ordered]@{
        dryRun = $dryRun
        steps = $steps
        backup = $backup
        saved = $saved
        saveSkipped = $saveSkipped
        changed = $changed
        removed = $removed
        samples = $samples
        purge = $purgeResult
        audit = $auditResult
        entitiesBefore = $entitiesBefore
        entitiesAfter = $entitiesAfter
        namedObjectsBefore = $namedBefore
        namedObjectsAfter = $namedAfter
        drawingModified = (-not $savedAfter)
        elapsedMs = [int]$clock.ElapsedMilliseconds
    }
}

# --------------------------------------------------------------------- fonts
# Text-style font audit. Resolution order is the AutoCAD support path (which
# already contains the AutoCAD fonts folder), the Windows Fonts folder and the
# installed-font family table from the registry, so a style that references a
# TrueType family name is resolved too. Read-only unless fix=true.

function Get-FontSearchInfo {
    param($Document)
    $paths = New-Object System.Collections.Generic.List[string]
    $acadPath = ''
    try {
        $invoke = Invoke-LispCode -Document $Document -Code '(getenv "ACAD")' -TimeoutMs 8000
        $acadPath = [string]$invoke.result
    } catch { Warn ('could not read the AutoCAD support path: ' + $_.Exception.Message) }
    $seen = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::OrdinalIgnoreCase)
    foreach ($entry in ($acadPath -split ';')) {
        $clean = $entry.Trim()
        if (-not $clean) { continue }
        if (-not (Test-Path -LiteralPath $clean)) { continue }
        if ($seen.Add($clean)) { $paths.Add($clean) }
    }
    $windowsFonts = Join-Path $env:WINDIR 'Fonts'
    if ((Test-Path -LiteralPath $windowsFonts) -and $seen.Add($windowsFonts)) { $paths.Add($windowsFonts) }
    # Fonts installed for the current user only live here and are registered under
    # HKCU; ignoring both reported perfectly usable fonts as missing and "fixed"
    # them with fallback fonts.
    $userFonts = ''
    if ($env:LOCALAPPDATA) { $userFonts = Join-Path $env:LOCALAPPDATA (Join-Path 'Microsoft\Windows' 'Fonts') }
    if ($userFonts -and (Test-Path -LiteralPath $userFonts) -and $seen.Add($userFonts)) { $paths.Add($userFonts) }
    $families = @{}
    foreach ($registryPath in @('HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Fonts', 'HKCU:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Fonts')) {
        try {
            $registry = Get-ItemProperty -Path $registryPath -ErrorAction Stop
            foreach ($property in $registry.PSObject.Properties) {
                if ($property.Name.StartsWith('PS')) { continue }
                $display = [string]$property.Name
                $family = ($display -replace '\s*\((TrueType|OpenType|Type 1|All res)\)\s*$', '').Trim()
                $file = [string]$property.Value
                if ($family -and -not $families.ContainsKey($family.ToLowerInvariant())) { $families[$family.ToLowerInvariant()] = $file }
                if ($file) {
                    $stem = [System.IO.Path]::GetFileNameWithoutExtension($file).ToLowerInvariant()
                    if ($stem -and -not $families.ContainsKey($stem)) { $families[$stem] = $file }
                }
            }
        } catch {
            # A missing HKCU key just means no per-user fonts; only the machine
            # key failing is worth a warning.
            if ($registryPath.StartsWith('HKLM')) { Warn ('could not read installed fonts from the registry: ' + $_.Exception.Message) }
        }
    }
    return [pscustomobject]@{
        paths        = $paths
        families     = $families
        windowsFonts = $windowsFonts
        userFonts    = $userFonts
        acadPath     = $acadPath
    }
}

function Find-FontPath {
    param([string]$FontFile, $Search)
    $name = ''
    if ($null -ne $FontFile) { $name = ([string]$FontFile).Trim() }
    if (-not $name) { $name = 'txt' }
    # A FontFile may carry a folder (fonts/hztxt.shx, D:/CAD/fonts/hztxt.shx).
    # Check that path first: the old code joined it onto every support directory,
    # which can never match, and the font was then reported as missing.
    if ($name.Contains('\') -or $name.Contains('/')) {
        $direct = ''
        try { $direct = [System.IO.Path]::GetFullPath($name) } catch { $direct = '' }
        if ($direct -and (Test-Path -LiteralPath $direct -PathType Leaf)) { return $direct }
        $previousName = $name
        $name = [System.IO.Path]::GetFileName($name)
        if (-not $name) { $name = $previousName }
        $lower = $name.ToLowerInvariant()
    } else {
        $lower = $name.ToLowerInvariant()
    }
    $extension = [System.IO.Path]::GetExtension($lower)
    $candidates = @()
    if ($extension) {
        $candidates = @($name)
    } else {
        $candidates = @(($name + '.shx'), ($name + '.ttf'), ($name + '.ttc'), ($name + '.otf'), $name)
    }
    foreach ($candidate in $candidates) {
        foreach ($directory in $Search.paths) {
            $full = Join-Path $directory $candidate
            if (Test-Path -LiteralPath $full) { return $full }
        }
    }
    $family = $lower
    if ($extension) { $family = [System.IO.Path]::GetFileNameWithoutExtension($lower) }
    if ($Search.families.ContainsKey($family)) {
        $file = [string]$Search.families[$family]
        $fontDirs = @()
        if ($Search.windowsFonts) { $fontDirs += $Search.windowsFonts }
        if ($Search.userFonts) { $fontDirs += $Search.userFonts }
        foreach ($fontDir in $fontDirs) {
            $full = Join-Path $fontDir $file
            if (Test-Path -LiteralPath $full) { return $full }
        }
        foreach ($directory in $Search.paths) {
            $full = Join-Path $directory $file
            if (Test-Path -LiteralPath $full) { return $full }
        }
    }
    return ''
}

function Get-FontKind {
    param([string]$FontFile, [string]$ResolvedPath)
    $name = ''
    if ($null -ne $FontFile) { $name = ([string]$FontFile).Trim() }
    if (-not $name) { return 'implicit' }
    $lower = $name.ToLowerInvariant()
    if ($lower.EndsWith('.shx')) { return 'shx' }
    if ($lower.EndsWith('.ttf') -or $lower.EndsWith('.ttc') -or $lower.EndsWith('.otf')) { return 'ttf' }
    if ($ResolvedPath) {
        $resolved = ([string]$ResolvedPath).ToLowerInvariant()
        if ($resolved.EndsWith('.shx')) { return 'shx' }
        return 'ttf'
    }
    return 'unknown'
}

function Find-MappedFontReplacement {
    param($Map, [string]$FontFile)
    # Mapping keys are user supplied: "hztxt.shx", "HZTXT", "fonts/hztxt.shx" all
    # name the same font file. The old code compared the key with the stored
    # FontFile string only, so a differently written key was silently ignored.
    if ($null -eq $Map -or $Map.Count -eq 0) { return $null }
    $raw = ''
    if ($null -ne $FontFile) { $raw = ([string]$FontFile).Trim() }
    if (-not $raw) { return $null }
    $variants = New-Object System.Collections.Generic.List[string]
    $variants.Add($raw.ToLowerInvariant())
    $base = [System.IO.Path]::GetFileName($raw)
    if ($base) {
        $lowerBase = $base.ToLowerInvariant()
        if (-not $variants.Contains($lowerBase)) { $variants.Add($lowerBase) }
        $stem = [System.IO.Path]::GetFileNameWithoutExtension($base)
        if ($stem) {
            $lowerStem = $stem.ToLowerInvariant()
            foreach ($candidate in @($lowerStem, ($lowerStem + '.shx'), ($lowerStem + '.ttf'), ($lowerStem + '.ttc'), ($lowerStem + '.otf'))) {
                if (-not $variants.Contains($candidate)) { $variants.Add($candidate) }
            }
        }
    }
    foreach ($variant in $variants) {
        if ($Map.ContainsKey($variant)) {
            $value = [string]$Map[$variant]
            if ($value.Trim()) { return $value.Trim() }
        }
    }
    return $null
}

function Op-Fonts {
    param($App, $a)
    $doc = Get-AcadDocument -App $App
    $clock = [System.Diagnostics.Stopwatch]::StartNew()
    $fix = $false
    if ($null -ne $a.fix) { $fix = ConvertTo-BoolStrict -Value $a.fix -Label 'fix' }
    $save = $true
    if ($null -ne $a.save) { $save = ConvertTo-BoolStrict -Value $a.save -Label 'save' }
    $search = Get-FontSearchInfo -Document $doc

    $styles = New-Object System.Collections.Generic.List[object]
    $collection = (Com { $doc.TextStyles }).Value
    $count = [int](Com { $collection.Count }).Value
    for ($i = 0; $i -lt $count; $i++) {
        $style = (Com { $collection.Item($i) }).Value
        $name = ''
        try { $name = [string](Com { $style.Name }).Value } catch { }
        $fontFile = ''
        try { $fontFile = [string](Com { $style.FontFile }).Value } catch { }
        $bigFont = ''
        try { $bigFont = [string](Com { $style.BigFontFile }).Value } catch { }
        $fontPath = Find-FontPath -FontFile $fontFile -Search $search
        $bigPath = ''
        if ($bigFont.Trim()) { $bigPath = Find-FontPath -FontFile $bigFont -Search $search }
        $missingFiles = @()
        if (-not $fontPath) { $missingFiles += $fontFile }
        if ($bigFont.Trim() -and -not $bigPath) { $missingFiles += $bigFont }
        $styles.Add([ordered]@{
            name         = $name
            fontFile     = $fontFile
            fontKind     = (Get-FontKind -FontFile $fontFile -ResolvedPath $fontPath)
            fontPath     = $fontPath
            bigFontFile  = $bigFont
            bigFontPath  = $bigPath
            missing      = ($missingFiles.Count -gt 0)
            missingFiles = $missingFiles
            usedBy       = 0
        })
    }

    $missingStyles = @($styles | Where-Object { $_.missing })
    $fontAlt = 'simplex.shx'
    try {
        $altInvoke = Invoke-LispCode -Document $doc -Code '(getvar "FONTALT")' -TimeoutMs 5000
        if ($altInvoke.result) { $fontAlt = [string]$altInvoke.result }
    } catch { }
    if ($missingStyles.Count -gt 0) {
        $nameList = @()
        foreach ($entry in $missingStyles) { $nameList += (Format-LispString ([string]$entry.name)) }
        # Only missing styles need a usage count: one ssget per style.
        $usageCode = '(progn (setq *dsh-fu-out* "") (foreach *dsh-fu-name* (list ' + ($nameList -join ' ') + ') (setq *dsh-fu-out* (strcat *dsh-fu-out* *dsh-fu-name* "=" (if (ssget "_X" (list (cons 7 *dsh-fu-name*))) (itoa (sslength (ssget "_X" (list (cons 7 *dsh-fu-name*))))) "0") "\n"))) *dsh-fu-out*)'
        try {
            $usageInvoke = Invoke-LispCode -Document $doc -Code $usageCode -TimeoutMs 20000
            foreach ($line in ([string]$usageInvoke.result -split "`n")) {
                $entryText = $line.TrimEnd("`r")
                $at = $entryText.LastIndexOf('=')
                if ($at -le 0) { continue }
                $styleName = $entryText.Substring(0, $at)
                $value = 0
                try { $value = [int]$entryText.Substring($at + 1) } catch { $value = 0 }
                foreach ($entry in $missingStyles) {
                    if ([string]$entry.name -eq $styleName) { $entry.usedBy = $value }
                }
            }
        } catch { Warn ('could not count entities that use the missing fonts: ' + $_.Exception.Message) }
    }

    $fixed = New-Object System.Collections.Generic.List[object]
    $errors = New-Object System.Collections.Generic.List[object]
    $backup = $null
    $saved = $false
    $saveSkipped = ''
    if ($fix -and $missingStyles.Count -gt 0) {
        if ($a.backupDir) {
            try { $backup = Backup-Document -Document $doc -BackupDir ([string]$a.backupDir) }
            catch { throw ('backup failed, write aborted: backup before font fix: ' + $_.Exception.Message) }
        }
        $userMap = @{}
        if ($null -ne $a.mapping -and $a.mapping -is [pscustomobject]) {
            foreach ($property in $a.mapping.PSObject.Properties) {
                $userMap[([string]$property.Name).ToLowerInvariant()] = [string]$property.Value
            }
        }
        $shxFallbacks = @($fontAlt, 'simplex.shx', 'txt.shx')
        $bigFallbacks = @('gbcbig.shx', 'chineset.shx', 'bigfont.shx', 'txt.shx')
        $ttfFallbacks = @('simsun.ttc', 'arial.ttf', 'simhei.ttf')
        $fallbackShx = $null
        $fallbackBig = $null
        $fallbackTtf = $null
        foreach ($candidate in $shxFallbacks) {
            if (-not $fallbackShx -and (Find-FontPath -FontFile $candidate -Search $search)) { $fallbackShx = $candidate }
        }
        foreach ($candidate in $bigFallbacks) {
            if (-not $fallbackBig -and (Find-FontPath -FontFile $candidate -Search $search)) { $fallbackBig = $candidate }
        }
        foreach ($candidate in $ttfFallbacks) {
            if (-not $fallbackTtf -and (Find-FontPath -FontFile $candidate -Search $search)) { $fallbackTtf = $candidate }
        }

        $operations = New-Object System.Collections.Generic.List[object]
        foreach ($entry in $missingStyles) {
            $fontFile = [string]$entry.fontFile
            $bigFont = [string]$entry.bigFontFile
            $fontMissing = -not (Find-FontPath -FontFile $fontFile -Search $search)
            $bigMissing = $bigFont.Trim() -and (-not (Find-FontPath -FontFile $bigFont -Search $search))
            $newFont = $null
            $fontFromMapping = $false
            if ($fontMissing) {
                $mappedFont = Find-MappedFontReplacement -Map $userMap -FontFile $fontFile
                if ($mappedFont) { $fontFromMapping = $true; $newFont = $mappedFont }
                elseif ([string]$entry.fontKind -eq 'ttf') { $newFont = $fallbackTtf }
                else { $newFont = $fallbackShx }
                if ($newFont -and $fontFromMapping -and -not (Find-FontPath -FontFile $newFont -Search $search)) {
                    # An explicit mapping that names a font this machine does not
                    # have is reported instead of silently replaced by a fallback.
                    $errors.Add([ordered]@{ style = [string]$entry.name; file = $fontFile; reason = ('the mapped replacement font is not installed: ' + $newFont) })
                    $newFont = $null
                }
                if (-not $newFont -and -not $fontFromMapping) {
                    $errors.Add([ordered]@{ style = [string]$entry.name; file = $fontFile; reason = 'no replacement font file is installed' })
                }
            }
            $newBig = $null
            $bigFromMapping = $false
            if ($bigMissing) {
                $mappedBig = Find-MappedFontReplacement -Map $userMap -FontFile $bigFont
                if ($mappedBig) { $bigFromMapping = $true; $newBig = $mappedBig }
                else { $newBig = $fallbackBig }
                if ($newBig -and $bigFromMapping -and -not (Find-FontPath -FontFile $newBig -Search $search)) {
                    $errors.Add([ordered]@{ style = [string]$entry.name; file = $bigFont; reason = ('the mapped replacement big font is not installed: ' + $newBig) })
                    $newBig = $null
                }
                if (-not $newBig -and -not $bigFromMapping) {
                    $errors.Add([ordered]@{ style = [string]$entry.name; file = $bigFont; reason = 'no replacement big font file is installed' })
                }
            }
            if ($newFont -or $newBig) {
                $operations.Add([ordered]@{
                    style   = [string]$entry.name
                    oldFont = $fontFile
                    oldBig  = $bigFont
                    newFont = $newFont
                    newBig  = $newBig
                })
            }
        }

        if ($operations.Count -gt 0) {
            $opsText = @()
            foreach ($operation in $operations) {
                $fontLiteral = 'nil'
                $bigLiteral = 'nil'
                if ($operation.newFont) { $fontLiteral = Format-LispString ([string]$operation.newFont) }
                if ($operation.newBig) { $bigLiteral = Format-LispString ([string]$operation.newBig) }
                $opsText += ('(list ' + (Format-LispString ([string]$operation.style)) + ' ' + $fontLiteral + ' ' + $bigLiteral + ')')
            }
            $fixCode = @'
(progn
  (setq *dsh-fx-d* (vla-get-activedocument (vlax-get-acad-object)))
  (setq *dsh-fx-out* "")
  (setq *dsh-fx-ops* (list __OPERATIONS__))
  (foreach *dsh-fx-op* *dsh-fx-ops*
    (setq *dsh-fx-s* (vl-catch-all-apply (quote vla-item) (list (vla-get-textstyles *dsh-fx-d*) (car *dsh-fx-op*))))
    (if (vl-catch-all-error-p *dsh-fx-s*)
      (setq *dsh-fx-out* (strcat *dsh-fx-out* (car *dsh-fx-op*) "\tstyle-missing\t-\n"))
      (progn
        (setq *dsh-fx-rf* (if (cadr *dsh-fx-op*) (vl-catch-all-apply (quote vla-put-fontfile) (list *dsh-fx-s* (cadr *dsh-fx-op*))) nil))
        (setq *dsh-fx-rb* (if (caddr *dsh-fx-op*) (vl-catch-all-apply (quote vla-put-bigfontfile) (list *dsh-fx-s* (caddr *dsh-fx-op*))) nil))
        (setq *dsh-fx-out* (strcat *dsh-fx-out* (car *dsh-fx-op*) "\t"
          (cond ((null (cadr *dsh-fx-op*)) "-")
                ((vl-catch-all-error-p *dsh-fx-rf*) (strcat "font-err:" (vl-catch-all-error-message *dsh-fx-rf*)))
                (T "font-ok")) "\t"
          (cond ((null (caddr *dsh-fx-op*)) "-")
                ((vl-catch-all-error-p *dsh-fx-rb*) (strcat "big-err:" (vl-catch-all-error-message *dsh-fx-rb*)))
                (T "big-ok")) "\n")))))
  *dsh-fx-out*)
'@
            $fixCode = $fixCode.Replace('__OPERATIONS__', ($opsText -join ' '))
            try {
                $fixInvoke = Invoke-LispCode -Document $doc -Code $fixCode -TimeoutMs 30000
                foreach ($line in ([string]$fixInvoke.result -split "`n")) {
                    $entryText = $line.TrimEnd("`r")
                    if (-not $entryText) { continue }
                    $parts = $entryText.Split("`t")
                    if ($parts.Count -lt 3) { continue }
                    $operation = $null
                    foreach ($candidate in $operations) {
                        if ([string]$candidate.style -eq $parts[0]) { $operation = $candidate; break }
                    }
                    if ($null -eq $operation) { continue }
                    $fontState = $parts[1]
                    $bigState = $parts[2]
                    $fixed.Add([ordered]@{
                        style    = $parts[0]
                        oldFont  = [string]$operation.oldFont
                        newFont  = $(if ($operation.newFont) { [string]$operation.newFont } else { $null })
                        oldBig   = [string]$operation.oldBig
                        newBig   = $(if ($operation.newBig) { [string]$operation.newBig } else { $null })
                        fontOk   = (-not $fontState.StartsWith('font-err') -and $fontState -ne 'style-missing')
                        bigOk    = (-not $bigState.StartsWith('big-err'))
                        detail   = $entryText
                    })
                }
            } catch { Warn ('font replacement failed: ' + $_.Exception.Message) }
        }

        # Re-read the styles so the report shows the fonts that are now stored.
        $byName = @{}
        foreach ($entry in $styles) { $byName[[string]$entry.name] = $entry }
        for ($i = 0; $i -lt $count; $i++) {
            $style = (Com { $collection.Item($i) }).Value
            $name = ''
            try { $name = [string](Com { $style.Name }).Value } catch { continue }
            if (-not $byName.ContainsKey($name)) { continue }
            $entry = $byName[$name]
            try { $entry.fontFile = [string](Com { $style.FontFile }).Value } catch { }
            try { $entry.bigFontFile = [string](Com { $style.BigFontFile }).Value } catch { }
            $resolved = Find-FontPath -FontFile ([string]$entry.fontFile) -Search $search
            $bigNow = [string]$entry.bigFontFile
            $bigResolved = ''
            if ($bigNow.Trim()) { $bigResolved = Find-FontPath -FontFile $bigNow -Search $search }
            $still = @()
            if (-not $resolved) { $still += [string]$entry.fontFile }
            if ($bigNow.Trim() -and -not $bigResolved) { $still += $bigNow }
            $entry.fontPath = $resolved
            $entry.bigFontPath = $bigResolved
            $entry.missing = ($still.Count -gt 0)
            $entry.missingFiles = $still
        }

        if ($fixed.Count -gt 0) {
            if (-not $save) {
                $saveSkipped = 'save=false keeps the font changes in memory only'
            } else {
                $fullName = ''
                try { $fullName = [string](Com { $doc.FullName }).Value } catch { }
                if (-not $fullName -or -not (Test-Path -LiteralPath $fullName)) {
                    $saveSkipped = 'the drawing has never been saved, so there is no file to overwrite; save it with cad_file action=save first'
                } else {
                    try {
                        $null = (Com -TimeoutMs 60000 -Block { $doc.Save() }).Value
                        $saved = $true
                    } catch { Warn ('save after font fix: ' + $_.Exception.Message) }
                }
            }
        }
    }

    return [ordered]@{
        fix           = $fix
        styles        = $styles
        missingCount  = $missingStyles.Count
        fixed         = $fixed
        errors        = $errors
        fontAlt       = $fontAlt
        supportPaths  = @($search.paths)
        acadPath      = $search.acadPath
        backup        = $backup
        saved         = $saved
        saveSkipped   = $saveSkipped
        elapsedMs     = [int]$clock.ElapsedMilliseconds
    }
}

# ----------------------------------------------------------------- batch attr
# Title-block / attribute-table batch update. Each DWG is opened, scanned for
# INSERT attributes, updated and saved; files opened by this operation are
# closed again, the previously active drawing is restored at the end. The host
# supplies a backup folder for the source DWGs before the first write.

function Expand-AttrValue {
    param([string]$Value, [string]$Path, [int]$Index)
    $full = [string]$Path
    try { $full = [System.IO.Path]::GetFullPath([string]$Path) } catch { }
    $fileName = [System.IO.Path]::GetFileName($full)
    $stem = [System.IO.Path]::GetFileNameWithoutExtension($full)
    $parent = Split-Path -Parent $full
    $directoryName = ''
    if ($parent) { $directoryName = Split-Path -Leaf $parent }
    $now = Get-Date
    $result = [string]$Value
    $result = $result.Replace('{filename}', $fileName)
    $result = $result.Replace('{name}', $fileName)
    $result = $result.Replace('{stem}', $stem)
    $result = $result.Replace('{index}', [string]$Index)
    $result = $result.Replace('{date}', $now.ToString('yyyy-MM-dd'))
    $result = $result.Replace('{time}', $now.ToString('HHmmss'))
    $result = $result.Replace('{datetime}', $now.ToString('yyyyMMdd-HHmmss'))
    $result = $result.Replace('{dir}', $directoryName)
    return $result
}

function Get-BatchAttrScanCode {
    param([string]$OutPath)
    $outLiteral = Format-LispOutputPath $OutPath
    $code = @'
(progn
  (defun dsh-ba-esc (s) (vl-string-translate (strcat (chr 9) (chr 10) (chr 13)) "   " s))
  (defun dsh-bs-run ()
    (setq *dsh-bs-d* (vla-get-activedocument (vlax-get-acad-object)))
    (setq *dsh-bs-f* (open __OUT__ "w"))
    (if (null *dsh-bs-f*)
      "ERR cannot open the attribute row output file"
      (progn
        (setq *dsh-bs-cnt* 0)
        (setq *dsh-bs-ss* (ssget "_X" (quote ((0 . "INSERT") (410 . "Model")))))
        (setq *dsh-bs-i* 0)
        (setq *dsh-bs-n* (if *dsh-bs-ss* (sslength *dsh-bs-ss*) 0))
        (while (< *dsh-bs-i* *dsh-bs-n*)
          (setq *dsh-bs-e* (ssname *dsh-bs-ss* *dsh-bs-i*))
          (setq *dsh-bs-o* (vlax-ename->vla-object *dsh-bs-e*))
          (setq *dsh-bs-bn* (vla-get-name *dsh-bs-o*))
          (setq *dsh-bs-en* (vl-catch-all-apply (quote vla-get-effectivename) (list *dsh-bs-o*)))
          (if (vl-catch-all-error-p *dsh-bs-en*) (setq *dsh-bs-en* *dsh-bs-bn*))
          (setq *dsh-bs-at* (vl-catch-all-apply (quote vla-getattributes) (list *dsh-bs-o*)))
          (if (not (vl-catch-all-error-p *dsh-bs-at*))
            (progn
              ;; An INSERT without attributes returns an EMPTY safearray, and
              ;; (vlax-safearray->list ...) raises "invalid index" on it: treat
              ;; that as "no attributes" (the EMPTY row branch) instead of
              ;; aborting the whole scan because one block has no attributes.
              (setq *dsh-bs-l* (vl-catch-all-apply (quote (lambda () (vlax-safearray->list (vlax-variant-value *dsh-bs-at*))))))
              (if (vl-catch-all-error-p *dsh-bs-l*) (setq *dsh-bs-l* nil))
              (if (and *dsh-bs-l* (> (length *dsh-bs-l*) 0))
                (progn
                  (write-line (strcat "INS" (chr 9) *dsh-bs-bn* (chr 9) *dsh-bs-en*) *dsh-bs-f*)
                  (setq *dsh-bs-cnt* (1+ *dsh-bs-cnt*))
                  (foreach *dsh-bs-a* *dsh-bs-l*
                    (write-line (strcat "ATTR" (chr 9) *dsh-bs-bn* (chr 9) *dsh-bs-en* (chr 9) (vla-get-tagstring *dsh-bs-a*) (chr 9) (dsh-ba-esc (vla-get-textstring *dsh-bs-a*))) *dsh-bs-f*)
                    (setq *dsh-bs-cnt* (1+ *dsh-bs-cnt*))
                  )
                )
                (progn
                  (write-line (strcat "EMPTY" (chr 9) *dsh-bs-bn* (chr 9) *dsh-bs-en*) *dsh-bs-f*)
                  (setq *dsh-bs-cnt* (1+ *dsh-bs-cnt*))
                )
              )
            )
          )
          (setq *dsh-bs-i* (1+ *dsh-bs-i*))
        )
        (strcat "OK " (itoa *dsh-bs-cnt*)))))
  ;; P5: the body runs through vl-catch-all-apply and the row file is closed on
  ;; every path. A mid-scan error used to skip (close ...) and leak the file
  ;; handle; the caller now gets a plain "ERR <msg>" string instead. A failed
  ;; close is reported as an error too: the bare (close ...) used to fail loudly,
  ;; and a swallowed close error would hand PowerShell a truncated row file that
  ;; looks like a successful scan.
  (setq *dsh-bs-f* nil)
  (setq *dsh-bs-c* nil)
  (setq *dsh-bs-result* (vl-catch-all-apply (quote dsh-bs-run) (list)))
  (if (vl-catch-all-error-p *dsh-bs-result*)
    (progn
      (setq *dsh-bs-msg* (vl-catch-all-error-message *dsh-bs-result*))
      (setq *dsh-bs-result* (strcat "ERR " (if *dsh-bs-msg* *dsh-bs-msg* "unknown LISP error")))))
  (if *dsh-bs-f*
    (progn
      (setq *dsh-bs-c* (vl-catch-all-apply (quote close) (list *dsh-bs-f*)))
      (setq *dsh-bs-f* nil)))
  (if (vl-catch-all-error-p *dsh-bs-c*)
    (progn
      (setq *dsh-bs-cm* (vl-catch-all-error-message *dsh-bs-c*))
      (setq *dsh-bs-result* (strcat "ERR closing the row file failed: " (if *dsh-bs-cm* *dsh-bs-cm* "unknown LISP error")))))
  *dsh-bs-result*)
'@
    $code = Expand-LispTemplate -Template $code -Values @{ OUT = $outLiteral }
    return $code
}

function Get-BatchAttrApplyCode {
    param([string]$BlockName, [string]$BlockEffectiveName, [object[]]$Pairs, [bool]$DryRun, [string]$OutPath)
    $pairText = @()
    foreach ($pair in $Pairs) {
        $pairText += ('(cons ' + (Format-LispString ([string]$pair.tag)) + ' ' + (Format-LispString ([string]$pair.value)) + ')')
    }
    # One list form built here and spliced in last: an attribute value that is
    # literally "__OUT__" or "nil" must survive the placeholder pass untouched.
    $pairPayload = '(list ' + ($pairText -join ' ') + ')'
    $effectiveName = $BlockEffectiveName
    if (-not $effectiveName) { $effectiveName = $BlockName }
    $outLiteral = Format-LispOutputPath $OutPath
    $code = @'
(progn
  (defun dsh-ba-esc (s) (vl-string-translate (strcat (chr 9) (chr 10) (chr 13)) "   " s))
  (defun dsh-ba-run ()
    (setq *dsh-ba-d* (vla-get-activedocument (vlax-get-acad-object)))
    (setq *dsh-ba-dry* __DRY__)
    (setq *dsh-ba-map* __PAYLOAD__)
    (setq *dsh-ba-inst* 0 *dsh-ba-chg* 0)
    (setq *dsh-ba-f* (open __OUT__ "w"))
    (if (null *dsh-ba-f*)
      "ERR cannot open the attribute result file"
      (progn
        (setq *dsh-ba-ss* (ssget "_X" (quote ((0 . "INSERT") (410 . "Model")))))
        (setq *dsh-ba-i* 0)
        (setq *dsh-ba-n* (if *dsh-ba-ss* (sslength *dsh-ba-ss*) 0))
        (while (< *dsh-ba-i* *dsh-ba-n*)
          (setq *dsh-ba-e* (ssname *dsh-ba-ss* *dsh-ba-i*))
          (setq *dsh-ba-o* (vlax-ename->vla-object *dsh-ba-e*))
          (setq *dsh-ba-bn* (vla-get-name *dsh-ba-o*))
          (setq *dsh-ba-en* (vl-catch-all-apply (quote vla-get-effectivename) (list *dsh-ba-o*)))
          (if (vl-catch-all-error-p *dsh-ba-en*) (setq *dsh-ba-en* *dsh-ba-bn*))
          (if (or (= (strcase *dsh-ba-bn*) __BLOCK__) (= (strcase *dsh-ba-en*) __BLOCKEF__))
            (progn
              (setq *dsh-ba-inst* (1+ *dsh-ba-inst*))
              (setq *dsh-ba-at* (vl-catch-all-apply (quote vla-getattributes) (list *dsh-ba-o*)))
              (if (not (vl-catch-all-error-p *dsh-ba-at*))
                (progn
                  ;; Empty safearray for an INSERT without attributes: see the
                  ;; scan generator. It must not abort the update loop.
                  (setq *dsh-ba-l* (vl-catch-all-apply (quote (lambda () (vlax-safearray->list (vlax-variant-value *dsh-ba-at*))))))
                  (if (vl-catch-all-error-p *dsh-ba-l*) (setq *dsh-ba-l* nil))
                  (foreach *dsh-ba-a* *dsh-ba-l*
                    (setq *dsh-ba-tag* (strcase (vla-get-tagstring *dsh-ba-a*)))
                    (setq *dsh-ba-pair* (assoc *dsh-ba-tag* *dsh-ba-map*))
                    (if *dsh-ba-pair*
                      (progn
                        (setq *dsh-ba-old* (vla-get-textstring *dsh-ba-a*))
                        (setq *dsh-ba-new* (cdr *dsh-ba-pair*))
                        (if *dsh-ba-dry*
                          (write-line (strcat "DRY" (chr 9) *dsh-ba-bn* (chr 9) (vla-get-tagstring *dsh-ba-a*) (chr 9) (dsh-ba-esc *dsh-ba-old*) (chr 9) (dsh-ba-esc *dsh-ba-new*)) *dsh-ba-f*)
                          (progn
                            (setq *dsh-ba-r* (vl-catch-all-apply (quote vla-put-textstring) (list *dsh-ba-a* *dsh-ba-new*)))
                            (setq *dsh-ba-chg* (1+ *dsh-ba-chg*))
                            (write-line (strcat "SET" (chr 9) *dsh-ba-bn* (chr 9) (vla-get-tagstring *dsh-ba-a*) (chr 9) (dsh-ba-esc *dsh-ba-old*) (chr 9) (dsh-ba-esc *dsh-ba-new*) (chr 9) (if (vl-catch-all-error-p *dsh-ba-r*) "ERR" "ok")) *dsh-ba-f*)
                          )
                        )
                      )
                    )
                  )
                )
              )
            )
          )
          (setq *dsh-ba-i* (1+ *dsh-ba-i*))
        )
        (strcat "instances=" (itoa *dsh-ba-inst*) " changes=" (itoa *dsh-ba-chg*)))))
  ;; P5: close the result file on every path (a mid-loop error used to leave it
  ;; open) and turn a LISP error into the same "ERR <msg>" string the caller
  ;; already understands instead of losing the row file PowerShell reads next.
  ;; A failed close stays an error: the bare (close ...) used to fail loudly and
  ;; a swallowed error would report a clean update backed by a truncated file.
  (setq *dsh-ba-f* nil)
  (setq *dsh-ba-c* nil)
  (setq *dsh-ba-result* (vl-catch-all-apply (quote dsh-ba-run) (list)))
  (if (vl-catch-all-error-p *dsh-ba-result*)
    (progn
      (setq *dsh-ba-msg* (vl-catch-all-error-message *dsh-ba-result*))
      (setq *dsh-ba-result* (strcat "ERR " (if *dsh-ba-msg* *dsh-ba-msg* "unknown LISP error")))))
  (if *dsh-ba-f*
    (progn
      (setq *dsh-ba-c* (vl-catch-all-apply (quote close) (list *dsh-ba-f*)))
      (setq *dsh-ba-f* nil)))
  (if (vl-catch-all-error-p *dsh-ba-c*)
    (progn
      (setq *dsh-ba-cm* (vl-catch-all-error-message *dsh-ba-c*))
      (setq *dsh-ba-result* (strcat "ERR closing the result file failed: " (if *dsh-ba-cm* *dsh-ba-cm* "unknown LISP error")))))
  *dsh-ba-result*)
'@
    # One single-pass expansion for the fixed placeholders AND the caller data, so
    # nothing that was inserted (a pair value, a block name) is scanned again by
    # another replacement pass. See Expand-LispTemplate.
    $payloadPlaceholders = ([regex]::Matches($code, '__PAYLOAD__')).Count
    if ($payloadPlaceholders -ne 1) {
        throw ('internal error: the attribute LISP template has ' + $payloadPlaceholders + ' __PAYLOAD__ placeholders (expected exactly 1)')
    }
    $code = Expand-LispTemplate -Template $code -Values @{
        OUT     = $outLiteral
        DRY     = $(if ($DryRun) { 'T' } else { 'nil' })
        BLOCK   = (Format-LispString $BlockName.ToUpperInvariant())
        BLOCKEF = (Format-LispString $effectiveName.ToUpperInvariant())
        PAYLOAD = $pairPayload
    }
    return $code
}

function Op-BatchAttr {
    param($App, $a)
    $clock = [System.Diagnostics.Stopwatch]::StartNew()
    $dryRun = $true
    if ($null -ne $a.dryRun) { $dryRun = ConvertTo-BoolStrict -Value $a.dryRun -Label 'dryRun' }

    $requests = New-Object System.Collections.Generic.List[object]
    $seenPaths = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::OrdinalIgnoreCase)
    if ($a.paths) {
        foreach ($value in @($a.paths)) {
            $item = ([string]$value).Trim()
            if (-not $item) { continue }
            if ($seenPaths.Add($item)) { $requests.Add([ordered]@{ kind = 'path'; name = $item }) }
        }
    }
    if ($a.drawings) {
        foreach ($value in @($a.drawings)) {
            $item = ([string]$value).Trim()
            if ($item) { $requests.Add([ordered]@{ kind = 'drawing'; name = $item }) }
        }
    }
    if ($requests.Count -eq 0) { throw 'pass paths (DWG files) or drawings (names of open drawings) to update' }
    if ($null -eq $a.attributes -or $a.attributes -isnot [pscustomobject]) {
        throw 'attributes is required: an object mapping attribute tags to new values'
    }
    $pairs = New-Object System.Collections.Generic.List[object]
    foreach ($property in $a.attributes.PSObject.Properties) {
        $tag = ([string]$property.Name).Trim()
        if (-not $tag) { continue }
        # Values are written into DWG attributes; an array or nested object would
        # otherwise be flattened to "System.Object[]" without a word.
        $raw = $property.Value
        $value = ''
        if ($null -eq $raw) {
            $value = ''
        } elseif ($raw -is [string]) {
            $value = $raw
        } elseif (($raw -is [System.Collections.IList]) -or ($raw -is [System.Collections.IDictionary]) -or ($raw -is [pscustomobject])) {
            throw ("attribute '" + $tag + "' must be a string or a number (got " + $raw.GetType().Name + ')')
        } elseif ($raw -is [System.IFormattable]) {
            $value = $raw.ToString($null, [System.Globalization.CultureInfo]::InvariantCulture)
        } else {
            $value = [string]$raw
        }
        $pairs.Add([ordered]@{ tag = $tag.ToUpperInvariant(); value = $value })
    }
    if ($pairs.Count -eq 0) { throw 'attributes must contain at least one tag' }
    $blockFilter = ''
    if ($null -ne $a.block) { $blockFilter = ([string]$a.block).Trim() }

    $previousDoc = $null
    try { $previousDoc = $App.ActiveDocument } catch { }
    $openedDocs = New-Object System.Collections.Generic.List[object]
    $files = New-Object System.Collections.Generic.List[object]
    $failures = New-Object System.Collections.Generic.List[object]
    $closed = @()
    $fileIndex = 0

    foreach ($request in $requests) {
        $fileIndex += 1
        $target = $request.name
        try {
            $doc = $null
            $openedByTool = $false
            if ($request.kind -eq 'drawing') {
                $doc = Find-OpenDocument -App $App -Name $request.name
                if ($null -eq $doc) { throw ("no open drawing matches '" + $request.name + "'. " + (Format-OpenDrawingNames -App $App) + ' Open it first or pass it in paths.') }
            } else {
                $fullPath = [System.IO.Path]::GetFullPath($request.name)
                if (-not (Test-Path -LiteralPath $fullPath)) { throw ('file not found: ' + $fullPath) }
                $existing = Find-OpenDocument -App $App -Name $fullPath
                if ($null -ne $existing) {
                    $doc = $existing
                } else {
                    $opened = Open-DocumentByPath -App $App -Path $fullPath
                    $doc = $opened.Document
                    $openedByTool = $opened.Opened
                    if ($null -eq $doc) {
                        # CAD can take a moment to activate a freshly opened
                        # drawing; retry through the active-document helper.
                        Start-Sleep -Milliseconds 600
                        try { $doc = Get-AcadDocument -App $App } catch { $doc = $null }
                    }
                    if ($null -eq $doc) { throw ('could not activate ' + $fullPath) }
                    if ($openedByTool) {
                        # Remember the name at open time: reading .Name from a document
                        # that is no longer active can fail later and used to report
                        # an empty leftOpen entry.
                        $openedDocs.Add([pscustomobject]@{
                                Document = $doc
                                Name     = [System.IO.Path]::GetFileName($fullPath)
                                FullName = $fullPath
                            })
                    }
                }
            }
            $null = Com { $App.ActiveDocument = $doc }
            $null = Wait-ModelSpace -Document $doc -TimeoutMs 5000
            $fullName = ''
            try { $fullName = [string](Com { $doc.FullName }).Value } catch { }
            if (-not $fullName) { $fullName = $target }
            $displayName = [System.IO.Path]::GetFileName($fullName)

            $filePairs = New-Object System.Collections.Generic.List[object]
            foreach ($pair in $pairs) {
                $expanded = Expand-AttrValue -Value ([string]$pair.value) -Path $fullName -Index $fileIndex
                $filePairs.Add([ordered]@{ tag = [string]$pair.tag; value = $expanded })
            }

            $scanPath = New-LispRowsPath 'batchattr-scan'
            try {
                $scanCode = Get-BatchAttrScanCode -OutPath $scanPath
                $scan = Invoke-LispCode -Document $doc -Code $scanCode -TimeoutMs 60000
                if (([string]$scan.result).Trim().StartsWith('ERR ')) {
                    throw ('attribute scan failed: ' + ([string]$scan.result).Trim().Substring(4).Trim())
                }
                $scanLines = @(Read-LispRowsFile $scanPath)
            } finally {
                Remove-LispRowsFile $scanPath
            }
            $attributes = New-Object System.Collections.Generic.List[object]
            $blockNames = New-Object System.Collections.Generic.List[string]
            $effectiveByReal = @{}
            $instanceCounts = @{}
            foreach ($line in $scanLines) {
                $entry = ([string]$line).TrimEnd("`r")
                if (-not $entry) { continue }
                $parts = $entry.Split("`t")
                if ($parts[0] -eq 'INS' -and $parts.Count -ge 3) {
                    $real = [string]$parts[1]
                    $instanceCounts[$real] = 1 + [int]$instanceCounts[$real]
                    $effectiveByReal[$real] = [string]$parts[2]
                } elseif ($parts[0] -eq 'ATTR' -and $parts.Count -ge 5) {
                    $real = [string]$parts[1]
                    $effectiveByReal[$real] = [string]$parts[2]
                    $attributes.Add([ordered]@{ block = $real; effective = [string]$parts[2]; tag = $parts[3]; value = $parts[4] })
                    if (-not ($blockNames -contains $real)) { $blockNames.Add($real) }
                }
            }

            # Candidate blocks are reported by their effective (user visible) name:
            # a dynamic block variant has an anonymous *U definition name but the
            # effective name is the block name the user knows.
            $candidates = @()
            foreach ($blockName in $blockNames) {
                $hit = $false
                foreach ($attribute in $attributes) {
                    if ($attribute.block -ne $blockName) { continue }
                    foreach ($pair in $filePairs) {
                        if (([string]$attribute.tag).ToUpperInvariant() -eq [string]$pair.tag) { $hit = $true; break }
                    }
                    if ($hit) { break }
                }
                if (-not $hit) { continue }
                $display = [string]$effectiveByReal[$blockName]
                if (-not $display) { $display = $blockName }
                if ($candidates -notcontains $display) { $candidates += $display }
            }

            $chosen = $blockFilter
            if (-not $chosen) {
                if ($candidates.Count -eq 1) {
                    $chosen = $candidates[0]
                } elseif ($candidates.Count -eq 0) {
                    $requested = @()
                    foreach ($pair in $filePairs) { $requested += [string]$pair.tag }
                    throw ('no block with attributes matches any requested tag; requested tags: ' + ($requested -join ', '))
                } else {
                    throw ('several blocks match the requested tags (' + ($candidates -join ', ') + '); pass block=... to choose one')
                }
            }
            # Match the requested name against BOTH the definition name and the
            # effective name, so block='<title block name>' also catches modified *U variants.
            $chosenReal = ''
            $chosenEffective = $chosen
            foreach ($real in $blockNames) {
                $effective = [string]$effectiveByReal[$real]
                if ($real -ieq $chosen) { $chosenReal = $real; $chosenEffective = $effective; break }
                if ($effective -and $effective -ieq $chosen) { $chosenReal = $real; $chosenEffective = $effective; break }
            }
            if (-not $chosenReal) {
                $known = @()
                foreach ($real in $blockNames) {
                    $display = [string]$effectiveByReal[$real]
                    if (-not $display) { $display = $real }
                    $known += $display
                }
                throw ("no block named '" + $chosen + "' with attributes was found in model space; blocks with attributes: " + ($known -join ', '))
            }
            $blockAttributes = @($attributes | Where-Object { $_.block -eq $chosenReal -or ([string]$_.effective) -ieq $chosenEffective })
            if ($blockAttributes.Count -eq 0) {
                throw ("no block named '" + $chosen + "' with attributes was found in model space")
            }
            $instances = 0
            foreach ($real in $blockNames) {
                if ($real -eq $chosenReal -or ([string]$effectiveByReal[$real]) -ieq $chosenEffective) {
                    $instances += [int]$instanceCounts[$real]
                }
            }
            if ($instances -lt 1) { $instances = 1 }

            $presentTags = @()
            foreach ($attribute in $blockAttributes) { $presentTags += ([string]$attribute.tag).ToUpperInvariant() }
            $missingTags = @()
            foreach ($pair in $filePairs) {
                if ($presentTags -notcontains [string]$pair.tag) { $missingTags += [string]$pair.tag }
            }

            $changes = New-Object System.Collections.Generic.List[object]
            $applied = New-Object System.Collections.Generic.List[object]
            $backup = $null
            $saved = $false
            $saveSkipped = ''
            if ($dryRun) {
                foreach ($pair in $filePairs) {
                    if ($presentTags -notcontains [string]$pair.tag) { continue }
                    $oldValue = ''
                    foreach ($attribute in $blockAttributes) {
                        if (([string]$attribute.tag).ToUpperInvariant() -eq [string]$pair.tag) { $oldValue = [string]$attribute.value; break }
                    }
                    $changes.Add([ordered]@{
                        tag  = [string]$pair.tag
                        old  = $oldValue
                        new  = [string]$pair.value
                        same = ($oldValue -eq [string]$pair.value)
                    })
                }
            } else {
                $savedBefore = $false
                try { $savedBefore = [bool](Com { $doc.Saved }).Value } catch { }
                if (-not $savedBefore) {
                    Warn ('drawing ' + $fullName + ' had unsaved changes; saving it will also save those changes')
                }
                if ($a.backupDir) {
                    try { $backup = Backup-Document -Document $doc -BackupDir ([string]$a.backupDir) }
                    catch { throw ('backup failed, write aborted: backup before attribute update: ' + $_.Exception.Message) }
                }
                $applyPath = New-LispRowsPath 'batchattr-apply'
                try {
                    $applyCode = Get-BatchAttrApplyCode -BlockName $chosenReal -BlockEffectiveName $chosenEffective -Pairs $filePairs -DryRun $false -OutPath $applyPath
                    $applyInvoke = Invoke-LispCode -Document $doc -Code $applyCode -TimeoutMs 60000
                    $applyText = ([string]$applyInvoke.result).Trim()
                    if ($applyText.StartsWith('ERR ')) { throw ('attribute update failed: ' + $applyText.Substring(4).Trim()) }
                    $applyLines = @(Read-LispRowsFile $applyPath)
                } finally {
                    Remove-LispRowsFile $applyPath
                }
                $applyHeader = [regex]::Match($applyText, 'instances=(\d+) changes=(\d+)')
                if ($applyHeader.Success) {
                    $instances = [int]$applyHeader.Groups[1].Value
                }
                foreach ($line in $applyLines) {
                    $entry = ([string]$line).TrimEnd("`r")
                    if (-not $entry.StartsWith('SET')) { continue }
                    $parts = $entry.Split("`t")
                    if ($parts.Count -lt 6) { continue }
                    $applied.Add([ordered]@{
                        block = $parts[1]
                        tag   = $parts[2]
                        old   = $parts[3]
                        new   = $parts[4]
                        ok    = ($parts[5] -eq 'ok')
                    })
                }
                if ($applied.Count -gt 0) {
                    $targetPath = ''
                    try { $targetPath = [string](Com { $doc.FullName }).Value } catch { }
                    if (-not $targetPath -or -not (Test-Path -LiteralPath $targetPath)) {
                        $saveSkipped = 'the drawing has never been saved, so attribute changes stay in memory'
                    } else {
                        try {
                            $null = (Com -TimeoutMs 60000 -Block { $doc.Save() }).Value
                            $saved = $true
                        } catch { Warn ('saving ' + $fullName + ' failed: ' + $_.Exception.Message) }
                    }
                }
            }

            $files.Add([ordered]@{
                path            = $fullName
                name            = $displayName
                openedByTool    = $openedByTool
                block           = $chosen
                blockDefinition = $chosenReal
                blockEffective  = $chosenEffective
                candidateBlocks = $candidates
                instances       = $instances
                changes         = $changes
                applied         = $applied
                missingTags     = $missingTags
                backup          = $backup
                saved           = $saved
                saveSkipped     = $saveSkipped
            })
        } catch {
            $failureDetail = [ordered]@{ target = $target; error = $_.Exception.Message }
            try {
                $failureDetail.line = $_.InvocationInfo.ScriptLineNumber
                $failureDetail.statement = ("$($_.InvocationInfo.Line)").Trim()
            } catch { }
            $failures.Add($failureDetail)
        }
    }

    if ($null -ne $previousDoc) {
        try { $null = Com { $App.ActiveDocument = $previousDoc } } catch { }
    }
    foreach ($openedRecord in $openedDocs) {
        $openedDoc = $openedRecord.Document
        try {
            $name = [string]$openedRecord.Name
            $null = (Com -TimeoutMs 15000 -Block { $openedDoc.Close($false) }).Value
            $closed += $name
        } catch {
            Warn ('could not close a drawing opened for the attribute update: ' + $_.Exception.Message)
        }
        Start-Sleep -Milliseconds 300
    }

    $backupDirValue = $null
    if ($a.backupDir) { $backupDirValue = [string]$a.backupDir }
    $blockValue = $null
    if ($blockFilter) { $blockValue = $blockFilter }
    return [ordered]@{
        dryRun     = $dryRun
        fileCount  = $requests.Count
        files      = $files
        failures   = $failures
        closed     = $closed
        backupDir  = $backupDirValue
        block      = $blockValue
        elapsedMs  = [int]$clock.ElapsedMilliseconds
    }
}

# --------------------------------------------------------------------- hatch
# v0.52.0-06: boundary mode accepts one or many closed boundary entities and a
# target layout. Every boundary handle, entity type, closure, duplicate use,
# target-space membership and loop topology is validated before the backup,
# the undo mark, Ensure-Layer or any AutoCAD write. Validated loops are
# classified by containment depth (even = outer, odd = inner) and appended
# with AppendOuterLoop / AppendInnerLoop; paper-space hatches are created in
# the layout's own Block. Point mode is unchanged and stays model-space only.

function Get-HatchLoopArcPoints {
    param($Ring, [double[]]$P1, [double[]]$P2, [double]$Bulge)
    $dx = [double]$P2[0] - [double]$P1[0]
    $dy = [double]$P2[1] - [double]$P1[1]
    $chord = [math]::Sqrt($dx * $dx + $dy * $dy)
    if ($chord -le 1e-12) { return }
    $theta = 4.0 * [math]::Atan($Bulge)
    if ([math]::Abs($theta) -le 1e-9) { $Ring.Add([double[]]@([double]$P2[0], [double]$P2[1])); return }
    $mx = ([double]$P1[0] + [double]$P2[0]) / 2.0
    $my = ([double]$P1[1] + [double]$P2[1]) / 2.0
    $nx = -$dy / $chord
    $ny = $dx / $chord
    $h = ($chord / 2.0) / [math]::Tan($theta / 2.0)
    $cx = $mx + $nx * $h
    $cy = $my + $ny * $h
    $radius = [math]::Sqrt(([double]$P1[0] - $cx) * ([double]$P1[0] - $cx) + ([double]$P1[1] - $cy) * ([double]$P1[1] - $cy))
    $a1 = [math]::Atan2(([double]$P1[1] - $cy), ([double]$P1[0] - $cx))
    $steps = [int][math]::Max(2, [math]::Ceiling([math]::Abs($theta) / ([math]::PI / 36.0)))
    for ($k = 1; $k -lt $steps; $k += 1) {
        $a = $a1 + $theta * $k / $steps
        $Ring.Add([double[]]@(($cx + $radius * [math]::Cos($a)), ($cy + $radius * [math]::Sin($a))))
    }
    $Ring.Add([double[]]@([double]$P2[0], [double]$P2[1]))
}

function Get-HatchBoundaryRing {
    param($Entity, [string]$ObjectType, [string]$Handle)
    $ring = New-Object System.Collections.Generic.List[object]
    if ($ObjectType -eq 'AcDbPolyline' -or $ObjectType -eq 'AcDb2dPolyline' -or $ObjectType -eq 'AcDb3dPolyline') {
        $raw = @($Entity.Coordinates)
        $stride = 2
        if ($ObjectType -ne 'AcDbPolyline') { $stride = 3 }
        $count = [int][math]::Floor($raw.Count / $stride)
        if ($count -lt 2) { throw ("boundary entity '" + $Handle + "' has too few vertices") }
        $bulges = @()
        for ($i = 0; $i -lt $count; $i += 1) {
            $bulge = 0.0
            if ($ObjectType -ne 'AcDb3dPolyline') {
                try { $bulge = [double]$Entity.GetBulge($i) } catch { $bulge = 0.0 }
            }
            $bulges += $bulge
        }
        $ring.Add([double[]]@([double]$raw[0], [double]$raw[1]))
        for ($i = 0; $i -lt $count; $i += 1) {
            $j = ($i + 1) % $count
            $p1 = [double[]]@([double]$raw[$i * $stride], [double]$raw[$i * $stride + 1])
            $p2 = [double[]]@([double]$raw[$j * $stride], [double]$raw[$j * $stride + 1])
            Get-HatchLoopArcPoints -Ring $ring -P1 $p1 -P2 $p2 -Bulge ([double]$bulges[$i])
        }
        if ($ring.Count -gt 1) {
            $last = $ring[$ring.Count - 1]; $first = $ring[0]
            if ([math]::Abs([double]$last[0] - [double]$first[0]) -le 1e-9 -and [math]::Abs([double]$last[1] - [double]$first[1]) -le 1e-9) { $ring.RemoveAt($ring.Count - 1) }
        }
        return ,$ring
    }
    if ($ObjectType -eq 'AcDbCircle') {
        $c = @($Entity.Center)
        $r = [double]$Entity.Radius
        $steps = 128
        for ($i = 0; $i -lt $steps; $i += 1) {
            $a = 2.0 * [math]::PI * $i / $steps
            $ring.Add([double[]]@(([double]$c[0] + $r * [math]::Cos($a)), ([double]$c[1] + $r * [math]::Sin($a))))
        }
        return ,$ring
    }
    if ($ObjectType -eq 'AcDbEllipse') {
        $c = @($Entity.Center)
        $major = [double]$Entity.MajorRadius
        $minor = [double]$Entity.MinorRadius
        $rot = [double]$Entity.Rotation
        $steps = 128
        for ($i = 0; $i -lt $steps; $i += 1) {
            $t = 2.0 * [math]::PI * $i / $steps
            $lx = $major * [math]::Cos($t); $ly = $minor * [math]::Sin($t)
            $ring.Add([double[]]@(([double]$c[0] + $lx * [math]::Cos($rot) - $ly * [math]::Sin($rot)), ([double]$c[1] + $lx * [math]::Sin($rot) + $ly * [math]::Cos($rot))))
        }
        return ,$ring
    }
    return $null
}

function Get-HatchSplineRing {
    param($Document, [string]$Handle)
    $handleLiteral = Format-LispString $Handle
    $code = @'
(progn
  (setq *dsh-hs-e* (handent __HANDLE__))
  (if (null *dsh-hs-e*)
    "ERR handle not found"
    (progn
      (setq *dsh-hs-o* (vlax-ename->vla-object *dsh-hs-e*)
            *dsh-hs-p0* (vlax-curve-getStartParam *dsh-hs-o*)
            *dsh-hs-p1* (vlax-curve-getEndParam *dsh-hs-o*)
            *dsh-hs-n* 128
            *dsh-hs-k* 0
            *dsh-hs-out* "")
      (while (< *dsh-hs-k* *dsh-hs-n*)
        (setq *dsh-hs-p* (vlax-curve-getPointAtParam *dsh-hs-o* (+ *dsh-hs-p0* (* (/ (float *dsh-hs-k*) *dsh-hs-n*) (- *dsh-hs-p1* *dsh-hs-p0*)))))
        (setq *dsh-hs-out* (strcat *dsh-hs-out* (rtos (car *dsh-hs-p*) 2 12) "," (rtos (cadr *dsh-hs-p*) 2 12) ";"))
        (setq *dsh-hs-k* (1+ *dsh-hs-k*)))
      *dsh-hs-out*)))
'@
    $code = $code.Replace('__HANDLE__', $handleLiteral)
    $invoke = Invoke-LispCode -Document $Document -Code $code -TimeoutMs 15000
    $text = ([string]$invoke.result).Trim()
    if ($text -like 'ERR*' -or -not $text) { throw ("could not sample the closed spline boundary '" + $Handle + "': " + $text) }
    $ring = New-Object System.Collections.Generic.List[object]
    foreach ($pair in $text.Split(';')) {
        $part = $pair.Trim()
        if (-not $part) { continue }
        $xy = $part.Split(',')
        if ($xy.Count -ne 2) { throw ("could not parse the sampled spline boundary '" + $Handle + "'") }
        $x = 0.0; $y = 0.0
        if (-not [double]::TryParse($xy[0], [System.Globalization.NumberStyles]::Float, [System.Globalization.CultureInfo]::InvariantCulture, [ref]$x)) { throw ("could not parse sampled spline coordinates for '" + $Handle + "'") }
        if (-not [double]::TryParse($xy[1], [System.Globalization.NumberStyles]::Float, [System.Globalization.CultureInfo]::InvariantCulture, [ref]$y)) { throw ("could not parse sampled spline coordinates for '" + $Handle + "'") }
        $ring.Add([double[]]@($x, $y))
    }
    if ($ring.Count -lt 8) { throw ("the closed spline boundary '" + $Handle + "' produced too few sample points") }
    return ,$ring
}

function Get-HatchRingMetrics {
    param($Ring)
    $minX = [double]::PositiveInfinity; $minY = [double]::PositiveInfinity
    $maxX = [double]::NegativeInfinity; $maxY = [double]::NegativeInfinity
    foreach ($p in $Ring) {
        if ([double]$p[0] -lt $minX) { $minX = [double]$p[0] }
        if ([double]$p[0] -gt $maxX) { $maxX = [double]$p[0] }
        if ([double]$p[1] -lt $minY) { $minY = [double]$p[1] }
        if ([double]$p[1] -gt $maxY) { $maxY = [double]$p[1] }
    }
    return [pscustomobject]@{ MinX = $minX; MinY = $minY; MaxX = $maxX; MaxY = $maxY }
}

function Get-HatchOrientation {
    param([double[]]$A, [double[]]$B, [double[]]$C)
    return (([double]$B[0] - [double]$A[0]) * ([double]$C[1] - [double]$A[1])) - (([double]$B[1] - [double]$A[1]) * ([double]$C[0] - [double]$A[0]))
}

function Test-HatchPointOnSegment {
    param([double[]]$A, [double[]]$B, [double[]]$P, [double]$Epsilon)
    $o = Get-HatchOrientation -A $A -B $B -C $P
    if ([math]::Abs($o) -gt $Epsilon) { return $false }
    $minX = [math]::Min([double]$A[0], [double]$B[0]) - $Epsilon
    $maxX = [math]::Max([double]$A[0], [double]$B[0]) + $Epsilon
    $minY = [math]::Min([double]$A[1], [double]$B[1]) - $Epsilon
    $maxY = [math]::Max([double]$A[1], [double]$B[1]) + $Epsilon
    return ([double]$P[0] -ge $minX -and [double]$P[0] -le $maxX -and [double]$P[1] -ge $minY -and [double]$P[1] -le $maxY)
}

function Test-HatchSegmentsIntersect {
    param([double[]]$A, [double[]]$B, [double[]]$C, [double[]]$D)
    $eps = 1e-9
    $o1 = Get-HatchOrientation -A $A -B $B -C $C
    $o2 = Get-HatchOrientation -A $A -B $B -C $D
    $o3 = Get-HatchOrientation -A $C -B $D -C $A
    $o4 = Get-HatchOrientation -A $C -B $D -C $B
    if ((($o1 -gt $eps -and $o2 -lt -$eps) -or ($o1 -lt -$eps -and $o2 -gt $eps)) -and (($o3 -gt $eps -and $o4 -lt -$eps) -or ($o3 -lt -$eps -and $o4 -gt $eps))) { return $true }
    if ([math]::Abs($o1) -le $eps -and (Test-HatchPointOnSegment -A $A -B $B -P $C -Epsilon $eps)) { return $true }
    if ([math]::Abs($o2) -le $eps -and (Test-HatchPointOnSegment -A $A -B $B -P $D -Epsilon $eps)) { return $true }
    if ([math]::Abs($o3) -le $eps -and (Test-HatchPointOnSegment -A $C -B $D -P $A -Epsilon $eps)) { return $true }
    if ([math]::Abs($o4) -le $eps -and (Test-HatchPointOnSegment -A $C -B $D -P $B -Epsilon $eps)) { return $true }
    return $false
}

function Test-HatchPointInRing {
    param([double[]]$Point, $Ring)
    $inside = $false
    $n = $Ring.Count
    $x = [double]$Point[0]; $y = [double]$Point[1]
    for ($i = 0; $i -lt $n; $i += 1) {
        $a = $Ring[$i]; $b = $Ring[($i + 1) % $n]
        $xi = [double]$a[0]; $yi = [double]$a[1]; $xj = [double]$b[0]; $yj = [double]$b[1]
        if ((($yi -gt $y) -ne ($yj -gt $y)) -and ($x -lt (($xj - $xi) * ($y - $yi) / ($yj - $yi) + $xi))) { $inside = -not $inside }
    }
    return $inside
}

function Get-HatchBoundaryPlan {
    param($Document, $Boundary, $SpaceState)
    $handles = New-Object System.Collections.Generic.List[string]
    $seen = @{}
    if ($null -eq $Boundary) { throw 'boundary is missing' }
    if (($Boundary -is [string]) -or ($Boundary -is [char]) -or ($Boundary -is [bool]) -or ($Boundary -is [System.Collections.IDictionary])) { throw 'boundary must be an array of closed entity handles' }
    if (-not (($Boundary -is [System.Collections.IList]) -or ($Boundary -is [System.Array]))) { throw 'boundary must be an array of closed entity handles' }
    $raw = @($Boundary)
    if ($raw.Count -eq 0) { throw 'boundary was empty; pass at least one closed entity handle' }
    if ($raw.Count -gt 500) { throw ('boundary accepts at most 500 handles in one call (got ' + $raw.Count + ')') }
    foreach ($item in $raw) {
        if (-not ($item -is [string])) { throw ('boundary entries must be handle strings (got ' + (Get-JsonTypeLabel $item) + ')') }
        $handle = ([string]$item).Trim()
        if (-not $handle) { throw 'boundary entries must be non-empty handle strings' }
        if ($handle -notmatch '^[0-9A-Fa-f]+$') { throw ("boundary handle '" + $handle + "' is not a valid AutoCAD handle") }
        $key = $handle.ToUpperInvariant()
        if ($seen.ContainsKey($key)) { throw ("boundary handle '" + $handle + "' is repeated (handles are compared case-insensitively)") }
        $seen[$key] = $true
        $handles.Add($handle)
    }
    $targetSpace = $SpaceState.Space
    $targetId = 0
    try { $targetId = [int](Com { $targetSpace.ObjectID }).Value } catch { $targetId = 0 }
    $loops = New-Object System.Collections.Generic.List[object]
    $polylineTypes = @('AcDbPolyline', 'AcDb2dPolyline', 'AcDb3dPolyline')
    foreach ($handle in $handles) {
        $entity = $null
        try { $entity = (Com { $Document.HandleToObject($handle) }).Value } catch { $entity = $null }
        if ($null -eq $entity) { throw ("boundary entity '" + $handle + "' was not found in the current drawing") }
        $objectType = ''
        try { $objectType = [string](Com { $entity.ObjectName }).Value } catch { $objectType = '' }
        $ownerId = 0
        try { $ownerId = [int](Com { $entity.OwnerID }).Value } catch { $ownerId = -1 }
        if ($targetId -gt 0 -and $ownerId -ne $targetId) {
            throw ("boundary entity '" + $handle + "' (" + $objectType + ") is not in the target space '" + $SpaceState.LayoutName + "'; create the boundary entities in that layout first")
        }
        if ($polylineTypes -contains $objectType) {
            $closed = $false
            try { $closed = [bool](Com { $entity.Closed }).Value } catch { $closed = $false }
            if (-not $closed) { throw ("the boundary entity '" + $handle + "' is not closed; close the polyline first, or pass an internal point instead") }
        } elseif ($objectType -eq 'AcDbSpline') {
            $closed = $false
            try { $closed = [bool](Com { $entity.Closed }).Value } catch { $closed = $false }
            if (-not $closed) { throw ("the boundary spline '" + $handle + "' is not closed; close it first, or pass an internal point instead") }
        } elseif (-not (@('AcDbCircle', 'AcDbEllipse', 'AcDbRegion') -contains $objectType)) {
            throw ("boundary must be a closed polyline, circle, ellipse, spline or region (got '" + $objectType + "' for handle '" + $handle + "')")
        }
        $ring = $null
        if ($objectType -eq 'AcDbSpline') { $ring = Get-HatchSplineRing -Document $Document -Handle $handle }
        elseif ($objectType -eq 'AcDbRegion') { $ring = $null }
        else { $ring = Get-HatchBoundaryRing -Entity $entity -ObjectType $objectType -Handle $handle }
        if ($handles.Count -gt 1 -and $null -eq $ring) {
            throw ("boundary entity '" + $handle + "' is a region; a region can only be used as the single boundary (its loops cannot be classified outer/inner before writing)")
        }
        $metrics = $null
        if ($null -ne $ring) { $metrics = Get-HatchRingMetrics -Ring $ring }
        $loops.Add([pscustomobject]@{ Handle = $handle; ObjectType = $objectType; Ring = $ring; Metrics = $metrics })
    }
    $outer = New-Object System.Collections.Generic.List[string]
    $inner = New-Object System.Collections.Generic.List[string]
    if ($loops.Count -eq 1) {
        $outer.Add($loops[0].Handle)
        return [pscustomobject]@{ Outer = $outer; Inner = $inner; Classified = $false }
    }
    $count = $loops.Count
    $depth = New-Object 'int[]' $count
    for ($i = 0; $i -lt $count; $i += 1) {
        for ($j = $i + 1; $j -lt $count; $j += 1) {
            $a = $loops[$i]; $b = $loops[$j]
            $am = $a.Metrics; $bm = $b.Metrics
            $ap = $a.Ring; $bp = $b.Ring
            $bboxOverlap = -not ($am.MaxX -lt $bm.MinX - 1e-9 -or $bm.MaxX -lt $am.MinX - 1e-9 -or $am.MaxY -lt $bm.MinY - 1e-9 -or $bm.MaxY -lt $am.MinY - 1e-9)
            if ($bboxOverlap) {
                $touched = $false
                for ($ia = 0; $ia -lt $ap.Count -and -not $touched; $ia += 1) {
                    $a1 = $ap[$ia]; $a2 = $ap[($ia + 1) % $ap.Count]
                    for ($ib = 0; $ib -lt $bp.Count; $ib += 1) {
                        $b1 = $bp[$ib]; $b2 = $bp[($ib + 1) % $bp.Count]
                        if (Test-HatchSegmentsIntersect -A $a1 -B $a2 -C $b1 -D $b2) { $touched = $true; break }
                    }
                }
                if ($touched) { throw ("hatch boundary loops '" + $a.Handle + "' and '" + $b.Handle + "' overlap or touch; nested loops must lie strictly inside or strictly outside each other") }
            }
            # no boundary intersection: either disjoint or one contains the other
            if (Test-HatchPointInRing -Point $bp[0] -Ring $ap) { $depth[$j] += 1 }
            elseif (Test-HatchPointInRing -Point $ap[0] -Ring $bp) { $depth[$i] += 1 }
        }
    }
    for ($i = 0; $i -lt $count; $i += 1) {
        if (($depth[$i] % 2) -eq 0) { $outer.Add($loops[$i].Handle) } else { $inner.Add($loops[$i].Handle) }
    }
    return [pscustomobject]@{ Outer = $outer; Inner = $inner; Classified = $true }
}

function New-HatchLoopCallCode {
    param([string]$Handle, [string]$AppendFunction)
    $literal = Format-LispString $Handle
    $lines = @(
        '      (if *dsh-h-ok*',
        '        (progn',
        '          (setq *dsh-h-e* (handent ' + $literal + '))',
        '          (setq *dsh-h-arr* (vlax-make-safearray vlax-vbObject ''(0 . 0)))',
        '          (vlax-safearray-put-element *dsh-h-arr* 0 (vlax-ename->vla-object *dsh-h-e*))',
        '          (setq *dsh-h-r* (vl-catch-all-apply (quote ' + $AppendFunction + ') (list *dsh-h-h* (vlax-make-variant *dsh-h-arr*))))',
        '          (if (vl-catch-all-error-p *dsh-h-r*) (setq *dsh-h-ok* nil))))'
    )
    return (($lines -join "`n") + "`n")
}

function Op-Hatch {
    param($App, $a)
    $doc = Get-AcadDocument -App $App
    $clock = [System.Diagnostics.Stopwatch]::StartNew()
    $invariant = [System.Globalization.CultureInfo]::InvariantCulture
    $solid = $false
    if ($null -ne $a.solid) { $solid = ConvertTo-BoolStrict -Value $a.solid -Label 'solid' }
    $pattern = 'ANSI31'
    if ($null -ne $a.pattern) {
        if (-not ($a.pattern -is [string])) { throw 'pattern must be a string' }
        if (([string]$a.pattern).Trim()) { $pattern = ([string]$a.pattern).Trim() }
    }
    if ($solid) { $pattern = 'SOLID' }
    $scale = 1.0
    if ($null -ne $a.scale) { $scale = ConvertTo-NumberStrict -Value $a.scale -Label 'scale' }
    if ($scale -le 0) { throw 'scale must be greater than 0' }
    $angle = 0.0
    if ($null -ne $a.angle) { $angle = ConvertTo-NumberStrict -Value $a.angle -Label 'angle' }
    $layer = 'HATCH'
    if ($null -ne $a.layer) {
        if (-not ($a.layer -is [string])) { throw 'layer must be a string' }
        if (([string]$a.layer).Trim()) { $layer = ([string]$a.layer).Trim() }
    }
    $color = $null
    if ($null -ne $a.color) { $color = ConvertTo-IntStrict -Value $a.color -Label 'color' }
    if ($null -ne $color -and ($color -lt 0 -or $color -gt 256)) {
        throw 'color must be an ACI value between 0 and 256 (256 = ByLayer)'
    }
    $point = $null
    if ($null -ne $a.point) {
        $point = Read-Point $a.point
        if ($point.Count -ne 2) { throw 'point needs exactly [x, y]' }
    }
    $requestedLayout = ''
    if ($null -ne $a.layout) {
        if (-not ($a.layout -is [string]) -or -not ([string]$a.layout).Trim()) { throw 'layout must be a non-empty layout name' }
        $requestedLayout = ([string]$a.layout).Trim()
    }
    $hasBoundary = $false
    if ($null -ne $a.boundary) {
        if (($a.boundary -is [string]) -or ($a.boundary -is [char]) -or ($a.boundary -is [bool]) -or ($a.boundary -is [System.Collections.IDictionary])) { throw 'boundary must be an array of closed entity handles' }
        if (-not (($a.boundary -is [System.Collections.IList]) -or ($a.boundary -is [System.Array]))) { throw 'boundary must be an array of closed entity handles' }
        $hasBoundary = $true
    }
    if (($null -ne $point) -and $hasBoundary) { throw 'pass either point or boundary, not both' }
    if (($null -eq $point) -and -not $hasBoundary) { throw 'pass point (an internal point) or boundary (one or more closed entity handles)' }
    if ($null -ne $point -and $requestedLayout -and $requestedLayout -ine 'Model') {
        throw ("point mode only supports model space; layout '" + $requestedLayout + "' requires boundary handles")
    }

    # Resolve the target layout BEFORE the backup: a missing layout is an
    # invalid argument, never a reason to write a restore point.
    $spaceState = Get-DrawSpace -Document $doc -LayoutName $requestedLayout
    if ($null -ne $point -and $spaceState.LayoutName -ine 'Model') { throw 'point mode only supports model space' }
    $boundaryPlan = $null
    if ($hasBoundary) {
        $boundaryPlan = Get-HatchBoundaryPlan -Document $doc -Boundary $a.boundary -SpaceState $spaceState
    }

    $layerExisted = $true
    try { $null = $doc.Layers.Item($layer) } catch { $layerExisted = $false }

    # Snapshot the saved DWG before the hatch is created (deduplicated).
    $backup = $null
    if ($a.backupDir) {
        try { $backup = Backup-Document -Document $doc -BackupDir ([string]$a.backupDir) }
        catch { throw ('backup failed, write aborted: backup before hatch: ' + $_.Exception.Message) }
    }

    $undoMarked = $false
    try { $null = (Com -TimeoutMs 5000 -Block { $doc.StartUndoMark() }).Value; $undoMarked = $true }
    catch { Warn ('undo mark could not be created: ' + $_.Exception.Message) }

    $scaleText = $scale.ToString('0.######', $invariant)
    $angleText = $angle.ToString('0.######', $invariant)
    $angleRadText = (($angle * [math]::PI) / 180.0).ToString('0.######', $invariant)
    $patternLiteral = Format-LispString $pattern
    $layerLiteral = Format-LispString $layer
    $colorBlock = ''
    if ($null -ne $color) {
        $colorBlock = '(setq *dsh-h-ed* (if (assoc 62 *dsh-h-ed*) (subst (cons 62 ' + $color + ') (assoc 62 *dsh-h-ed*) *dsh-h-ed*) (append *dsh-h-ed* (list (cons 62 ' + $color + ')))))'
    }
    $mode = 'point'
    $handles = @()
    $created = 0

    try {
        Ensure-Layer -Document $doc -Name $layer -Color $null
        if ($null -ne $point) {
        $px = ([double]$point[0]).ToString('0.######', $invariant)
        $py = ([double]$point[1]).ToString('0.######', $invariant)
        $code = @'
(progn
  (setq *dsh-h-doc* (vla-get-activedocument (vlax-get-acad-object)))
  (setq *dsh-h-oldname* (getvar "HPNAME"))
  (setq *dsh-h-oldscl* (getvar "HPSCALE"))
  (setq *dsh-h-oldang* (getvar "HPANG"))
  (setq *dsh-h-oldassoc* (getvar "HPASSOC"))
  ;; The internal point arrives in WCS while -HATCH interprets its point in the
  ;; current UCS, and with a paper layout active the hatch would land on the
  ;; sheet instead of model space. Switch to model space for this command,
  ;; translate the point and restore the previous tab afterwards.
  (setq *dsh-h-oldtile* (getvar "TILEMODE"))
  (setq *dsh-h-oldlay* (vla-get-activelayout *dsh-h-doc*))
  (setq *dsh-h-spaceok* T)
  (if (/= 1 *dsh-h-oldtile*)
    (progn
      (setq *dsh-h-sw* (vl-catch-all-apply (quote (lambda () (setvar "TILEMODE" 1)))))
      (if (vl-catch-all-error-p *dsh-h-sw*)
        (setq *dsh-h-spaceok* nil)
        (progn
          (setq *dsh-h-sw* (vl-catch-all-apply (quote (lambda () (vla-put-activelayout *dsh-h-doc* (vla-item (vla-get-layouts *dsh-h-doc*) "Model"))))))
          (if (vl-catch-all-error-p *dsh-h-sw*) (setq *dsh-h-spaceok* nil))))))
  (setq *dsh-h-pt* (trans (list __PX__ __PY__ 0.0) 0 1))
  (setq *dsh-h-seen* "|")
  (setq *dsh-h-ss0* (ssget "_X" (quote ((0 . "HATCH")))))
  (if *dsh-h-ss0*
    (progn
      (setq *dsh-h-i* 0)
      (while (< *dsh-h-i* (sslength *dsh-h-ss0*))
        (setq *dsh-h-seen* (strcat *dsh-h-seen* (cdr (assoc 5 (entget (ssname *dsh-h-ss0* *dsh-h-i*)))) "|"))
        (setq *dsh-h-i* (1+ *dsh-h-i*)))
    )
  )
  (if *dsh-h-spaceok*
    (progn
      (setvar "HPNAME" __PATTERN__)
      (setvar "HPSCALE" __SCALE__)
      (setvar "HPANG" __ANGLE__)
      (setvar "HPASSOC" 1)
      (setq *dsh-h-r* (vl-catch-all-apply (quote (lambda () (command "_.-HATCH" *dsh-h-pt* ""))))))
    (setq *dsh-h-r* (vl-catch-all-apply (quote (lambda () (error "could not switch AutoCAD to model space for the internal hatch point"))))))
  (setvar "HPNAME" *dsh-h-oldname*)
  (setvar "HPSCALE" *dsh-h-oldscl*)
  (setvar "HPANG" *dsh-h-oldang*)
  (setvar "HPASSOC" *dsh-h-oldassoc*)
  (if (/= 1 *dsh-h-oldtile*)
    (progn
      (vl-catch-all-apply (quote (lambda () (vla-put-activelayout *dsh-h-doc* *dsh-h-oldlay*))))
      (vl-catch-all-apply (quote (lambda () (setvar "TILEMODE" *dsh-h-oldtile*))))))
  (setq *dsh-h-out* "" *dsh-h-news* nil *dsh-h-modok* T)
  (setq *dsh-h-ss1* (ssget "_X" (quote ((0 . "HATCH")))))
  (if *dsh-h-ss1*
    (progn
      (setq *dsh-h-i* 0)
      (while (< *dsh-h-i* (sslength *dsh-h-ss1*))
        (setq *dsh-h-hd* (cdr (assoc 5 (entget (ssname *dsh-h-ss1* *dsh-h-i*)))))
        (if (not (vl-string-search (strcat "|" *dsh-h-hd* "|") *dsh-h-seen*))
          (progn
            (setq *dsh-h-news* (cons *dsh-h-hd* *dsh-h-news*))
            (setq *dsh-h-ed* (entget (handent *dsh-h-hd*)))
            (setq *dsh-h-ed* (subst (cons 8 __LAYER__) (assoc 8 *dsh-h-ed*) *dsh-h-ed*))
            __COLORBLOCK__
            (if (entmod *dsh-h-ed*)
              (progn
                (entupd (handent *dsh-h-hd*))
                (setq *dsh-h-out* (strcat *dsh-h-out* *dsh-h-hd* "\t")))
              (setq *dsh-h-modok* nil))
          )
        )
        (setq *dsh-h-i* (1+ *dsh-h-i*)))
    )
  )
  (if (or (vl-catch-all-error-p *dsh-h-r*) (not *dsh-h-modok*))
    (progn
      (foreach *dsh-h-x* *dsh-h-news*
        (vl-catch-all-apply (quote vla-delete) (list (vlax-ename->vla-object (handent *dsh-h-x*)))))
      (strcat "ERR " (if (vl-catch-all-error-p *dsh-h-r*)
                         (vl-catch-all-error-message *dsh-h-r*)
                         "could not update the layer/colour of the new hatch; it was removed")))
    (strcat "OK\t" *dsh-h-out*))
)
'@
        $code = $code.Replace('__PATTERN__', $patternLiteral)
        $code = $code.Replace('__SCALE__', $scaleText)
        $code = $code.Replace('__ANGLE__', $angleText)
        $code = $code.Replace('__PX__', $px)
        $code = $code.Replace('__PY__', $py)
        $code = $code.Replace('__LAYER__', $layerLiteral)
        $code = $code.Replace('__COLORBLOCK__', $colorBlock)
        $invoke = Invoke-LispCode -Document $doc -Code $code -TimeoutMs 30000
        $resultText = [string]$invoke.result
        if ($resultText -like 'ERR*') {
            throw ('hatch failed: ' + $resultText.Substring(3).Trim())
        }
        $parts = $resultText.Split("`t")
        foreach ($part in $parts) {
            $handle = ([string]$part).Trim()
            if ($handle -and $handle -ne 'OK') { $handles += $handle }
        }
        if ($handles.Count -eq 0) {
            throw ('no hatch was created: the internal point is not inside any closed boundary, or the current pattern/scale produced nothing. Move the point inside a closed area and retry.')
        }
        } else {
            $mode = 'boundary'
            $spaceExpr = Get-SpaceLispExpression -LayoutName $spaceState.LayoutName -DocSymbol '*dsh-h-doc*'
            $loopCalls = ''
            foreach ($loopHandle in @($boundaryPlan.Outer)) {
                $loopCalls += (New-HatchLoopCallCode -Handle ([string]$loopHandle) -AppendFunction 'vla-appendouterloop')
            }
            foreach ($loopHandle in @($boundaryPlan.Inner)) {
                $loopCalls += (New-HatchLoopCallCode -Handle ([string]$loopHandle) -AppendFunction 'vla-appendinnerloop')
            }
            $loopCount = @($boundaryPlan.Outer).Count + @($boundaryPlan.Inner).Count
            $colorCall = ''
            if ($null -ne $color) {
                $colorCall = '(if (vl-catch-all-error-p (vl-catch-all-apply (quote (lambda () (vla-put-color *dsh-h-h* ' + $color + ')))) nil) (setq *dsh-h-ok* nil))'
            }
            $code = @'
(progn
  (setq *dsh-h-doc* (vla-get-activedocument (vlax-get-acad-object)))
  (setq *dsh-h-h* (vl-catch-all-apply (quote vla-addhatch) (list __SPACE__ 1 __PATTERN__ :vlax-true)))
  (if (vl-catch-all-error-p *dsh-h-h*)
    (strcat "ERR " (vl-catch-all-error-message *dsh-h-h*))
    (progn
      (setq *dsh-h-ok* T *dsh-h-r* nil)
      (if (vl-catch-all-error-p (vl-catch-all-apply (quote vla-put-layer) (list *dsh-h-h* __LAYER__))) (setq *dsh-h-ok* nil))
      (if (vl-catch-all-error-p (vl-catch-all-apply (quote vla-put-patternscale) (list *dsh-h-h* __SCALE__))) (setq *dsh-h-ok* nil))
      (if (vl-catch-all-error-p (vl-catch-all-apply (quote vla-put-patternangle) (list *dsh-h-h* __ANGLERAD__))) (setq *dsh-h-ok* nil))
      __COLORCALL__
__LOOPCALLS__      (if *dsh-h-ok*
        (progn
          (setq *dsh-h-r* (vl-catch-all-apply (quote vla-evaluate) (list *dsh-h-h*)))
          (if (vl-catch-all-error-p *dsh-h-r*) (setq *dsh-h-ok* nil))))
      (if *dsh-h-ok*
        (if (or (/= (vla-get-NumberOfLoops *dsh-h-h*) __LOOPCOUNT__) (<= (vla-get-Area *dsh-h-h*) 0.0))
          (setq *dsh-h-ok* nil)))
      (if *dsh-h-ok*
        (strcat "OK " (vla-get-handle *dsh-h-h*))
        (progn
          (vl-catch-all-apply (quote vla-delete) (list *dsh-h-h*))
          (strcat "ERR " (if (vl-catch-all-error-p *dsh-h-r*)
                             (vl-catch-all-error-message *dsh-h-r*)
                             "the hatch could not be created from the given boundaries; it was removed")))))))
'@
            $code = $code.Replace('__SPACE__', $spaceExpr)
            $code = $code.Replace('__PATTERN__', $patternLiteral)
            $code = $code.Replace('__SCALE__', $scaleText)
            $code = $code.Replace('__ANGLERAD__', $angleRadText)
            $code = $code.Replace('__LAYER__', $layerLiteral)
            $code = $code.Replace('__COLORCALL__', $colorCall)
            $code = $code.Replace('__LOOPCALLS__', $loopCalls)
            $code = $code.Replace('__LOOPCOUNT__', [string]$loopCount)
            $invoke = Invoke-LispCode -Document $doc -Code $code -TimeoutMs 30000
            $resultText = [string]$invoke.result
            if ($resultText -like 'ERR*') {
                throw ('hatch failed: ' + $resultText.Substring(3).Trim())
            }
            $createdHandle = ''
            if ($resultText -like 'OK *') { $createdHandle = $resultText.Substring(3).Trim() }
            if (-not $createdHandle) { throw 'no hatch was created from the boundary entities' }
            $handles += $createdHandle
        }
    } catch {
        # A failed creation must not leave the layer it may have just added.
        if (-not $layerExisted) {
            try { $createdLayer = $doc.Layers.Item($layer); $null = $createdLayer.Delete() } catch { }
        }
        throw
    } finally {
        if ($undoMarked) {
            try { $null = (Com -TimeoutMs 5000 -Block { $doc.EndUndoMark() }).Value }
            catch { Warn ('undo mark could not be closed: ' + $_.Exception.Message) }
        }
    }

    $created = $handles.Count
    $modelCount = 0
    try { $modelCount = [int](Com { $doc.ModelSpace.Count }).Value } catch { }
    $spaceName = 'Model'
    if ($mode -eq 'boundary') { $spaceName = [string]$spaceState.LayoutName }
    return [ordered]@{
        mode            = $mode
        # point mode is always Model; boundary mode reports the resolved layout
        # (Model or the real layout name) that received the HATCH.
        space           = $spaceName
        pattern         = $pattern
        solid           = $solid
        scale           = $scale
        angle           = $angle
        layer           = $layer
        color           = $color
        handles         = $handles
        created         = $created
        modelSpaceCount = $modelCount
        backup          = $backup
        undoMarked      = $undoMarked
        elapsedMs       = [int]$clock.ElapsedMilliseconds
    }
}

# ---------------------------------------------------------------------- text
# Find / replace / height / style pass over TEXT, MTEXT and block-attribute
# entities. Matching and replacement happen in PowerShell (literal search is
# compiled to an escaped regex, so case-insensitive replacement still works);
# AutoLISP only reads and rewrites the entities. Works on the active drawing or
# over a list of DWG files like cad_batch_attr.

function Get-TextScanCode {
    param([string]$OutPath)
    $outLiteral = Format-LispOutputPath $OutPath
    $code = @'
(progn
  (defun dsh-t-esc (s) (vl-string-translate (strcat (chr 9) (chr 10) (chr 13)) "   " s))
  (defun dsh-ts-run ()
    (setq *dsh-t-d* (vla-get-activedocument (vlax-get-acad-object)))
    (setq *dsh-t-f* (open __OUT__ "w"))
    (if (null *dsh-t-f*)
      "ERR cannot open the text row output file"
      (progn
        (setq *dsh-t-cnt* 0)
        (setq *dsh-t-ss* (ssget "_X" (quote ((410 . "Model")))))
        (setq *dsh-t-i* 0)
        (setq *dsh-t-n* (if *dsh-t-ss* (sslength *dsh-t-ss*) 0))
        (while (< *dsh-t-i* *dsh-t-n*)
          (setq *dsh-t-e* (ssname *dsh-t-ss* *dsh-t-i*))
          (setq *dsh-t-ed* (entget *dsh-t-e*))
          (setq *dsh-t-typ* (cdr (assoc 0 *dsh-t-ed*)))
          (if (member *dsh-t-typ* (quote ("TEXT" "MTEXT" "ATTRIB")))
            (progn
              (setq *dsh-t-val* (cdr (assoc 1 *dsh-t-ed*)))
              (if (null *dsh-t-val*) (setq *dsh-t-val* ""))
              (setq *dsh-t-h* (cdr (assoc 40 *dsh-t-ed*)))
              (setq *dsh-t-sty* (cdr (assoc 7 *dsh-t-ed*)))
              (write-line (strcat
                (cdr (assoc 5 *dsh-t-ed*)) (chr 9) *dsh-t-typ* (chr 9) (cdr (assoc 8 *dsh-t-ed*)) (chr 9)
                (if *dsh-t-h* (rtos *dsh-t-h* 2 4) "") (chr 9)
                (if *dsh-t-sty* (vl-princ-to-string *dsh-t-sty*) "") (chr 9)
                (dsh-t-esc *dsh-t-val*)) *dsh-t-f*)
              (setq *dsh-t-cnt* (1+ *dsh-t-cnt*))))
          (setq *dsh-t-i* (1+ *dsh-t-i*)))
        ;; Attribute values are sub-entities of an INSERT and are never returned by
        ;; ssget, so walk each INSERT's entnext chain and append them with the same six
        ;; columns as TEXT/MTEXT rows (handle type layer height style text). The first
        ;; loop cannot see sub-entities, so no row is emitted twice.
        (setq *dsh-t-i* 0)
        (while (< *dsh-t-i* *dsh-t-n*)
          (setq *dsh-t-e* (ssname *dsh-t-ss* *dsh-t-i*))
          (setq *dsh-t-ed* (entget *dsh-t-e*))
          (if (and *dsh-t-ed*
                   (= (cdr (assoc 0 *dsh-t-ed*)) "INSERT")
                   (assoc 66 *dsh-t-ed*)
                   (= 1 (cdr (assoc 66 *dsh-t-ed*))))
            (progn
              (setq *dsh-t-at* (entnext *dsh-t-e*))
              (while (and *dsh-t-at*
                          (setq *dsh-t-aed* (entget *dsh-t-at*))
                          (/= (cdr (assoc 0 *dsh-t-aed*)) "SEQEND"))
                (if (= (cdr (assoc 0 *dsh-t-aed*)) "ATTRIB")
                  (progn
                    (setq *dsh-t-val* (cdr (assoc 1 *dsh-t-aed*)))
                    (if (null *dsh-t-val*) (setq *dsh-t-val* ""))
                    (setq *dsh-t-h* (cdr (assoc 40 *dsh-t-aed*)))
                    (setq *dsh-t-sty* (cdr (assoc 7 *dsh-t-aed*)))
                    (write-line (strcat
                      (cdr (assoc 5 *dsh-t-aed*)) (chr 9) "ATTRIB" (chr 9) (cdr (assoc 8 *dsh-t-aed*)) (chr 9)
                      (if *dsh-t-h* (rtos *dsh-t-h* 2 4) "") (chr 9)
                      (if *dsh-t-sty* (vl-princ-to-string *dsh-t-sty*) "") (chr 9)
                      (dsh-t-esc *dsh-t-val*)) *dsh-t-f*)
                    (setq *dsh-t-cnt* (1+ *dsh-t-cnt*))))
                (setq *dsh-t-at* (entnext *dsh-t-at*)))))
          (setq *dsh-t-i* (1+ *dsh-t-i*)))
        (strcat "OK " (itoa *dsh-t-cnt*)))))
  ;; P5: run the body through vl-catch-all-apply and close the row file on every
  ;; path (a mid-scan error used to skip (close ...)). A failed close is an error:
  ;; it used to fail loudly and a swallowed error would hide a truncated file.
  (setq *dsh-t-f* nil)
  (setq *dsh-ts-c* nil)
  (setq *dsh-ts-result* (vl-catch-all-apply (quote dsh-ts-run) (list)))
  (if (vl-catch-all-error-p *dsh-ts-result*)
    (progn
      (setq *dsh-ts-msg* (vl-catch-all-error-message *dsh-ts-result*))
      (setq *dsh-ts-result* (strcat "ERR " (if *dsh-ts-msg* *dsh-ts-msg* "unknown LISP error")))))
  (if *dsh-t-f*
    (progn
      (setq *dsh-ts-c* (vl-catch-all-apply (quote close) (list *dsh-t-f*)))
      (setq *dsh-t-f* nil)))
  (if (vl-catch-all-error-p *dsh-ts-c*)
    (progn
      (setq *dsh-ts-cm* (vl-catch-all-error-message *dsh-ts-c*))
      (setq *dsh-ts-result* (strcat "ERR closing the row file failed: " (if *dsh-ts-cm* *dsh-ts-cm* "unknown LISP error")))))
  *dsh-ts-result*)
'@
    $code = Expand-LispTemplate -Template $code -Values @{ OUT = $outLiteral }
    return $code
}

function Get-TextApplyCode {
    param([object[]]$Ops, [string]$OutPath)
    $invariant = [System.Globalization.CultureInfo]::InvariantCulture
    $items = @()
    foreach ($op in $Ops) {
        $textLiteral = 'nil'
        if ($null -ne $op.text) { $textLiteral = Format-LispString ([string]$op.text) }
        $heightLiteral = 'nil'
        if ($null -ne $op.height) { $heightLiteral = ([double]$op.height).ToString('0.######', $invariant) }
        $styleLiteral = 'nil'
        if ($null -ne $op.style) { $styleLiteral = Format-LispString ([string]$op.style) }
        $items += ('(list ' + (Format-LispString ([string]$op.handle)) + ' ' + $textLiteral + ' ' + $heightLiteral + ' ' + $styleLiteral + ')')
    }
    # Spliced in last: a replacement text that is literally "__OUT__" must be
    # written verbatim, not rewritten into the row-file path.
    $opsPayload = '(list ' + ($items -join ' ') + ')'
    $outLiteral = Format-LispOutputPath $OutPath
    $code = @'
(progn
  (defun dsh-ta-run ()
    (setq *dsh-t-ops* __PAYLOAD__)
    (setq *dsh-t-f* (open __OUT__ "w"))
    (if (null *dsh-t-f*)
      "ERR cannot open the text result file"
      (progn
        (setq *dsh-t-cnt* 0)
        (foreach *dsh-t-p* *dsh-t-ops*
          (setq *dsh-t-e* (handent (car *dsh-t-p*)))
          (if (null *dsh-t-e*)
            (write-line (strcat (car *dsh-t-p*) (chr 9) "missing") *dsh-t-f*)
            (progn
              (setq *dsh-t-o* (vlax-ename->vla-object *dsh-t-e*))
              (setq *dsh-t-ok* T)
              (if (nth 1 *dsh-t-p*)
                (if (vl-catch-all-error-p (vl-catch-all-apply (quote vla-put-textstring) (list *dsh-t-o* (nth 1 *dsh-t-p*)))) (setq *dsh-t-ok* nil)))
              (if (nth 2 *dsh-t-p*)
                (if (vl-catch-all-error-p (vl-catch-all-apply (quote vla-put-height) (list *dsh-t-o* (nth 2 *dsh-t-p*)))) (setq *dsh-t-ok* nil)))
              (if (nth 3 *dsh-t-p*)
                (if (vl-catch-all-error-p (vl-catch-all-apply (quote vla-put-stylename) (list *dsh-t-o* (nth 3 *dsh-t-p*)))) (setq *dsh-t-ok* nil)))
              (write-line (strcat (car *dsh-t-p*) (chr 9) (if *dsh-t-ok* "ok" "ERR")) *dsh-t-f*)))
          (setq *dsh-t-cnt* (1+ *dsh-t-cnt*)))
        (strcat "OK " (itoa *dsh-t-cnt*)))))
  ;; P5: close the result file on every path, and report a LISP error as the
  ;; "ERR <msg>" string the caller already turns into a tool error. A failed
  ;; close is an error too, so a truncated row file is never reported as success.
  (setq *dsh-t-f* nil)
  (setq *dsh-ta-c* nil)
  (setq *dsh-ta-result* (vl-catch-all-apply (quote dsh-ta-run) (list)))
  (if (vl-catch-all-error-p *dsh-ta-result*)
    (progn
      (setq *dsh-ta-msg* (vl-catch-all-error-message *dsh-ta-result*))
      (setq *dsh-ta-result* (strcat "ERR " (if *dsh-ta-msg* *dsh-ta-msg* "unknown LISP error")))))
  (if *dsh-t-f*
    (progn
      (setq *dsh-ta-c* (vl-catch-all-apply (quote close) (list *dsh-t-f*)))
      (setq *dsh-t-f* nil)))
  (if (vl-catch-all-error-p *dsh-ta-c*)
    (progn
      (setq *dsh-ta-cm* (vl-catch-all-error-message *dsh-ta-c*))
      (setq *dsh-ta-result* (strcat "ERR closing the result file failed: " (if *dsh-ta-cm* *dsh-ta-cm* "unknown LISP error")))))
  *dsh-ta-result*)
'@
    # One single-pass expansion for the path AND the caller data: a replacement
    # text that literally contains "__OUT__" must not be rewritten into a path.
    $payloadPlaceholders = ([regex]::Matches($code, '__PAYLOAD__')).Count
    if ($payloadPlaceholders -ne 1) {
        throw ('internal error: the text LISP template has ' + $payloadPlaceholders + ' __PAYLOAD__ placeholders (expected exactly 1)')
    }
    $code = Expand-LispTemplate -Template $code -Values @{
        OUT     = $outLiteral
        PAYLOAD = $opsPayload
    }
    return $code
}

function Op-Text {
    param($App, $a)
    $clock = [System.Diagnostics.Stopwatch]::StartNew()
    $dryRun = $true
    if ($null -ne $a.dryRun) { $dryRun = ConvertTo-BoolStrict -Value $a.dryRun -Label 'dryRun' }
    $save = $true
    if ($null -ne $a.save) { $save = ConvertTo-BoolStrict -Value $a.save -Label 'save' }
    $hasReplace = $null -ne $a.replace
    $replaceValue = ''
    if ($hasReplace) { $replaceValue = [string]$a.replace }
    $find = ''
    if ($null -ne $a.find) { $find = [string]$a.find }
    $useRegex = $false
    if ($null -ne $a.regex) { $useRegex = ConvertTo-BoolStrict -Value $a.regex -Label 'regex' }
    $matchCase = $false
    if ($null -ne $a.matchCase) { $matchCase = ConvertTo-BoolStrict -Value $a.matchCase -Label 'matchCase' }
    $height = $null
    if ($null -ne $a.height) {
        $height = ConvertTo-NumberStrict -Value $a.height -Label 'height'
        if ($height -le 0) { throw 'height must be greater than 0' }
    }
    $style = $null
    if ($null -ne $a.style -and ([string]$a.style).Trim()) { $style = ([string]$a.style).Trim() }
    $layerFilter = ''
    if ($null -ne $a.layer) { $layerFilter = ([string]$a.layer).Trim() }
    if (-not $hasReplace -and $null -eq $height -and $null -eq $style -and -not $dryRun) {
        throw 'nothing to apply: pass replace, height or style (or use dryRun=true to only scan)'
    }
    $typeMap = @{ text = 'TEXT'; mtext = 'MTEXT'; attrib = 'ATTRIB' }
    $wantedTypes = @('TEXT', 'MTEXT', 'ATTRIB')
    if ($null -ne $a.types) {
        $requestedTypes = @()
        foreach ($value in @($a.types)) {
            $key = ([string]$value).Trim().ToLowerInvariant()
            if (-not $key) { continue }
            if (-not $typeMap.ContainsKey($key)) { throw ("unknown text type '" + $key + "' (use text, mtext or attrib)") }
            $requestedTypes += $typeMap[$key]
        }
        if ($requestedTypes.Count -eq 0) { throw 'types was empty; pass at least one of text, mtext or attrib' }
        $wantedTypes = $requestedTypes
    }
    $regexOptions = [System.Text.RegularExpressions.RegexOptions]::CultureInvariant
    if (-not $matchCase) {
        $regexOptions = $regexOptions -bor [System.Text.RegularExpressions.RegexOptions]::IgnoreCase
    }
    $pattern = $find
    $replacement = $replaceValue
    if (-not $useRegex) {
        $pattern = [regex]::Escape($find)
        $replacement = $replacement.Replace('$', '$$')
    }
    $matcher = $null
    if ($find) {
        try { $matcher = New-Object System.Text.RegularExpressions.Regex($pattern, $regexOptions) }
        catch { throw ('invalid regular expression: ' + $_.Exception.Message) }
    }

    $requests = New-Object System.Collections.Generic.List[object]
    $seenPaths = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::OrdinalIgnoreCase)
    if ($a.paths) {
        foreach ($value in @($a.paths)) {
            $item = ([string]$value).Trim()
            if (-not $item) { continue }
            if ($seenPaths.Add($item)) { $requests.Add([ordered]@{ kind = 'path'; name = $item }) }
        }
    }
    if ($a.drawings) {
        foreach ($value in @($a.drawings)) {
            $item = ([string]$value).Trim()
            if ($item) { $requests.Add([ordered]@{ kind = 'drawing'; name = $item }) }
        }
    }
    $currentOnly = ($requests.Count -eq 0)
    if ($currentOnly) {
        $requests.Add([ordered]@{ kind = 'current'; name = 'current' })
    }

    $previousDoc = $null
    try { $previousDoc = $App.ActiveDocument } catch { }
    $openedDocs = New-Object System.Collections.Generic.List[object]
    $files = New-Object System.Collections.Generic.List[object]
    $failures = New-Object System.Collections.Generic.List[object]
    $closed = @()
    $totalScanned = 0
    $totalMatched = 0
    $totalChanged = 0

    foreach ($request in $requests) {
        $target = $request.name
        try {
            $doc = $null
            $openedByTool = $false
            if ($request.kind -eq 'current') {
                $doc = Get-AcadDocument -App $App
            } elseif ($request.kind -eq 'drawing') {
                $doc = Find-OpenDocument -App $App -Name $request.name
                if ($null -eq $doc) { throw ("no open drawing matches '" + $request.name + "'. " + (Format-OpenDrawingNames -App $App) + ' Open it first or pass it in paths.') }
            } else {
                $fullPath = [System.IO.Path]::GetFullPath($request.name)
                if (-not (Test-Path -LiteralPath $fullPath)) { throw ('file not found: ' + $fullPath) }
                $existing = Find-OpenDocument -App $App -Name $fullPath
                if ($null -ne $existing) {
                    $doc = $existing
                } else {
                    $opened = Open-DocumentByPath -App $App -Path $fullPath
                    $doc = $opened.Document
                    $openedByTool = $opened.Opened
                    if ($null -eq $doc) {
                        Start-Sleep -Milliseconds 600
                        try { $doc = Get-AcadDocument -App $App } catch { $doc = $null }
                    }
                    if ($null -eq $doc) { throw ('could not activate ' + $fullPath) }
                    if ($openedByTool) {
                        # Remember the name at open time: reading .Name from a document
                        # that is no longer active can fail later and used to report
                        # an empty leftOpen entry.
                        $openedDocs.Add([pscustomobject]@{
                                Document = $doc
                                Name     = [System.IO.Path]::GetFileName($fullPath)
                                FullName = $fullPath
                            })
                    }
                }
            }
            $null = Com { $App.ActiveDocument = $doc }
            $null = Wait-ModelSpace -Document $doc -TimeoutMs 5000
            $fullName = ''
            try { $fullName = [string](Com { $doc.FullName }).Value } catch { }
            if (-not $fullName) { $fullName = if ($request.kind -eq 'current') { [string](Com { $doc.Name }).Value } else { $target } }
            $displayName = [System.IO.Path]::GetFileName($fullName)

            $scanPath = New-LispRowsPath 'text-scan'
            try {
                $scanCode = Get-TextScanCode -OutPath $scanPath
                $scan = Invoke-LispCode -Document $doc -Code $scanCode -TimeoutMs 60000
                if (([string]$scan.result).Trim().StartsWith('ERR ')) {
                    throw ('text scan failed: ' + ([string]$scan.result).Trim().Substring(4).Trim())
                }
                $scanLines = @(Read-LispRowsFile $scanPath)
            } finally {
                Remove-LispRowsFile $scanPath
            }
            $scanned = 0
            $matched = 0
            $matchedItems = New-Object System.Collections.Generic.List[object]
            $changes = New-Object System.Collections.Generic.List[object]
            foreach ($line in $scanLines) {
                $entry = ([string]$line).TrimEnd("`r")
                if (-not $entry) { continue }
                $parts = $entry.Split("`t")
                if ($parts.Count -lt 6) { continue }
                $entityHandle = $parts[0]
                $entityType = $parts[1]
                $entityLayer = $parts[2]
                $heightText = $parts[3]
                $styleText = $parts[4]
                $textValue = $parts[5]
                if ($wantedTypes -notcontains $entityType) { continue }
                if ($layerFilter -and $entityLayer -ne $layerFilter) { continue }
                $scanned += 1
                if ($null -ne $matcher) {
                    if (-not $matcher.IsMatch($textValue)) { continue }
                }
                $matched += 1
                if ($matchedItems.Count -lt 100) {
                    $matchedItems.Add([ordered]@{
                        handle = $entityHandle
                        type   = $entityType
                        layer  = $entityLayer
                        value  = $textValue
                    })
                }
                $newText = $textValue
                $textChanged = $false
                if ($hasReplace) {
                    if ($null -ne $matcher) {
                        $newText = $matcher.Replace($textValue, $replacement)
                    } else {
                        # find omitted means "match all": the whole text becomes the
                        # replacement. (The old code called a null matcher here.)
                        $newText = $replacement
                    }
                    $textChanged = ($newText -cne $textValue)
                }
                $oldHeight = $null
                if ($heightText) { try { $oldHeight = [double]$heightText } catch { $oldHeight = $null } }
                $heightChanged = $false
                if ($null -ne $height) {
                    $heightChanged = ($null -eq $oldHeight -or [math]::Abs($oldHeight - $height) -gt 0.0001)
                }
                $styleChanged = ($null -ne $style -and $styleText -ne $style)
                if ($textChanged -or $heightChanged -or $styleChanged) {
                    $changes.Add([ordered]@{
                        handle        = $entityHandle
                        type          = $entityType
                        layer         = $entityLayer
                        old           = $textValue
                        new           = $newText
                        textChanged   = $textChanged
                        oldHeight     = $oldHeight
                        newHeight     = $(if ($heightChanged) { $height } else { $null })
                        oldStyle      = $styleText
                        newStyle      = $(if ($styleChanged) { $style } else { $null })
                    })
                }
            }
            $totalScanned += $scanned
            $totalMatched += $matched
            $applied = New-Object System.Collections.Generic.List[object]
            $backup = $null
            $saved = $false
            $saveSkipped = ''
            if (-not $dryRun -and $changes.Count -gt 0) {
                if ($a.backupDir) {
                    try { $backup = Backup-Document -Document $doc -BackupDir ([string]$a.backupDir) }
                    catch { throw ('backup failed, write aborted: backup before text update: ' + $_.Exception.Message) }
                }
                $ops = @()
                foreach ($change in $changes) {
                    $ops += [ordered]@{
                        handle = [string]$change.handle
                        text   = $(if ($change.textChanged) { [string]$change.new } else { $null })
                        height = $(if ($null -ne $change.newHeight) { [double]$change.newHeight } else { $null })
                        style  = $(if ($null -ne $change.newStyle) { [string]$change.newStyle } else { $null })
                    }
                }
                $applyPath = New-LispRowsPath 'text-apply'
                try {
                    $applyCode = Get-TextApplyCode -Ops $ops -OutPath $applyPath
                    $applyInvoke = Invoke-LispCode -Document $doc -Code $applyCode -TimeoutMs 60000
                    if (([string]$applyInvoke.result).Trim().StartsWith('ERR ')) {
                        throw ('text update failed: ' + ([string]$applyInvoke.result).Trim().Substring(4).Trim())
                    }
                    $applyLines = @(Read-LispRowsFile $applyPath)
                } finally {
                    Remove-LispRowsFile $applyPath
                }
                foreach ($line in $applyLines) {
                    $entry = ([string]$line).TrimEnd("`r")
                    if (-not $entry) { continue }
                    $parts = $entry.Split("`t")
                    if ($parts.Count -lt 2) { continue }
                    $applied.Add([ordered]@{ handle = $parts[0]; ok = ($parts[1] -eq 'ok') })
                }
                $totalChanged += @($applied | Where-Object { $_.ok }).Count
                $successCount = @($applied | Where-Object { $_.ok }).Count
                if ($successCount -gt 0) {
                    if (-not $save) {
                        $saveSkipped = 'save=false keeps the text changes in memory; the drawing is left open so they are not discarded'
                    } else {
                        $targetPath = ''
                        try { $targetPath = [string](Com { $doc.FullName }).Value } catch { }
                        if (-not $targetPath -or -not (Test-Path -LiteralPath $targetPath)) {
                            $saveSkipped = 'the drawing has never been saved, so the text changes stay in memory and the drawing is left open'
                        } else {
                            $savedBeforeSave = $true
                            try { $savedBeforeSave = [bool](Com { $doc.Saved }).Value } catch { }
                            if (-not $savedBeforeSave) {
                                Warn ('drawing ' + $fullName + ' had unsaved changes before the text update; saving it also saves those changes')
                            }
                            try {
                                $null = (Com -TimeoutMs 60000 -Block { $doc.Save() }).Value
                                $saved = $true
                            } catch {
                                $saveSkipped = 'saving failed; the text changes are kept in memory and the drawing is left open: ' + $_.Exception.Message
                                $failures.Add([ordered]@{ target = $fullName; error = 'saving failed: ' + $_.Exception.Message })
                                Warn ('saving ' + $fullName + ' failed: ' + $_.Exception.Message)
                            }
                        }
                    }
                }
            }
            $matchList = @()
            if ($changes.Count -gt 0) {
                $matchList = @($changes | Select-Object -First 100)
            } else {
                $matchList = $matchedItems.ToArray()
            }
            $files.Add([ordered]@{
                path         = $fullName
                name         = $displayName
                openedByTool = $openedByTool
                scanned      = $scanned
                matched      = $matched
                changed      = @($applied | Where-Object { $_.ok }).Count
                matches      = $matchList
                findings     = $(if ($dryRun) { $changes.Count } else { 0 })
                backup       = $backup
                saved        = $saved
                saveSkipped  = $saveSkipped
            })
        } catch {
            $failureDetail = [ordered]@{ target = $target; error = $_.Exception.Message }
            try {
                $failureDetail.line = $_.InvocationInfo.ScriptLineNumber
                $failureDetail.statement = ("$($_.InvocationInfo.Line)").Trim()
            } catch { }
            $failures.Add($failureDetail)
        }
    }

    if (-not $currentOnly -and $null -ne $previousDoc) {
        try { $null = Com { $App.ActiveDocument = $previousDoc } } catch { }
    }
    $closed = @()
    $leftOpen = @()
    foreach ($openedRecord in $openedDocs) {
        $openedDoc = $openedRecord.Document
        $openedName = [string]$openedRecord.Name
        # Never Close($false) over unsaved changes: save=false (or a failed save)
        # must leave the drawing open so the edits are not silently discarded.
        $stillModified = $true
        try { $stillModified = -not [bool](Com { $openedDoc.Saved }).Value } catch { $stillModified = $true }
        if ($stillModified) {
            $leftOpen += $openedName
            Warn ('drawing ' + $openedName + ' was left open because it has unsaved text changes; save it with cad_file action=save')
            continue
        }
        try {
            $null = (Com -TimeoutMs 15000 -Block { $openedDoc.Close($false) }).Value
            $closed += $openedName
        } catch {
            Warn ('could not close a drawing opened for the text update: ' + $_.Exception.Message)
        }
        Start-Sleep -Milliseconds 300
    }

    $backupDirValue = $null
    if ($a.backupDir) { $backupDirValue = [string]$a.backupDir }
    return [ordered]@{
        dryRun      = $dryRun
        find        = $find
        replace     = $(if ($hasReplace) { $replaceValue } else { $null })
        regex       = $useRegex
        matchCase   = $matchCase
        types       = $wantedTypes
        layer       = $(if ($layerFilter) { $layerFilter } else { $null })
        height      = $height
        style       = $style
        currentOnly = $currentOnly
        fileCount   = $requests.Count
        scanned     = $totalScanned
        matched     = $totalMatched
        changed     = $totalChanged
        files       = $files
        failures    = $failures
        closed      = $closed
        leftOpen    = $leftOpen
        backupDir   = $backupDirValue
        elapsedMs   = [int]$clock.ElapsedMilliseconds
    }
}

# ---------------------------------------------------------------------- bom
# Dump block attributes and AutoCAD TABLE cells from model space. The host
# turns the rows into CSV; keeping the drawing access here means table cell
# reading uses the stable ActiveX GetText path instead of fragile DXF parsing.

function Get-BomScanCode {
    return @'
(progn
  (defun dsh-b-esc (s) (vl-string-translate (strcat (chr 9) (chr 10) (chr 13)) "   " s))
  (setq *dsh-b-d* (vla-get-activedocument (vlax-get-acad-object)))
  (setq *dsh-b-out* "")
  (setq *dsh-b-ss* (ssget "_X" (quote ((0 . "INSERT") (410 . "Model")))))
  (setq *dsh-b-i* 0 *dsh-b-n* (if *dsh-b-ss* (sslength *dsh-b-ss*) 0))
  (while (< *dsh-b-i* *dsh-b-n*)
    (setq *dsh-b-e* (ssname *dsh-b-ss* *dsh-b-i*))
    (setq *dsh-b-o* (vlax-ename->vla-object *dsh-b-e*))
    (setq *dsh-b-bn* (vla-get-name *dsh-b-o*))
    (setq *dsh-b-at* (vl-catch-all-apply (quote vla-getattributes) (list *dsh-b-o*)))
    (if (not (vl-catch-all-error-p *dsh-b-at*))
      (progn
        ;; Empty safearray for an INSERT without attributes: (vlax-safearray->list
        ;; ...) would raise "invalid index" and fail the whole BOM scan.
        (setq *dsh-b-l* (vl-catch-all-apply (quote (lambda () (vlax-safearray->list (vlax-variant-value *dsh-b-at*))))))
        (if (vl-catch-all-error-p *dsh-b-l*) (setq *dsh-b-l* nil))
        (foreach *dsh-b-a* *dsh-b-l*
          (setq *dsh-b-out* (strcat *dsh-b-out* "B\t" *dsh-b-bn* "\t" (cdr (assoc 5 (entget *dsh-b-e*))) "\t" (vla-get-tagstring *dsh-b-a*) "\t" (dsh-b-esc (vla-get-textstring *dsh-b-a*)) "\n"))
        )
      )
    )
    (setq *dsh-b-i* (1+ *dsh-b-i*))
  )
  (setq *dsh-b-ts* (ssget "_X" (quote ((0 . "ACAD_TABLE") (410 . "Model")))))
  (setq *dsh-b-j* 0 *dsh-b-tn* (if *dsh-b-ts* (sslength *dsh-b-ts*) 0))
  (while (< *dsh-b-j* *dsh-b-tn*)
    (setq *dsh-b-te* (ssname *dsh-b-ts* *dsh-b-j*))
    (setq *dsh-b-to* (vlax-ename->vla-object *dsh-b-te*))
    (setq *dsh-b-th* (cdr (assoc 5 (entget *dsh-b-te*))))
    (setq *dsh-b-rows* (vl-catch-all-apply (quote vla-get-rows) (list *dsh-b-to*)))
    (setq *dsh-b-cols* (vl-catch-all-apply (quote vla-get-columns) (list *dsh-b-to*)))
    (if (and (not (vl-catch-all-error-p *dsh-b-rows*)) (not (vl-catch-all-error-p *dsh-b-cols*)))
      (progn
        (setq *dsh-b-r* 0)
        (while (< *dsh-b-r* *dsh-b-rows*)
          (setq *dsh-b-c* 0)
          (while (< *dsh-b-c* *dsh-b-cols*)
            (setq *dsh-b-val* (vl-catch-all-apply (quote vla-gettext) (list *dsh-b-to* *dsh-b-r* *dsh-b-c*)))
            (if (vl-catch-all-error-p *dsh-b-val*) (setq *dsh-b-val* ""))
            (setq *dsh-b-out* (strcat *dsh-b-out* "T\t" *dsh-b-th* "\t" (itoa *dsh-b-r*) "\t" (itoa *dsh-b-c*) "\t" (dsh-b-esc *dsh-b-val*) "\n"))
            (setq *dsh-b-c* (1+ *dsh-b-c*))
          )
          (setq *dsh-b-r* (1+ *dsh-b-r*))
        )
      )
    )
    (setq *dsh-b-j* (1+ *dsh-b-j*))
  )
  *dsh-b-out*)
'@
}

function Op-Bom {
    param($App, $a)
    $doc = Get-AcadDocument -App $App
    $clock = [System.Diagnostics.Stopwatch]::StartNew()
    $includeTables = $true
    if ($null -ne $a.includeTables) { $includeTables = ConvertTo-BoolStrict -Value $a.includeTables -Label 'includeTables' }
    $blockFilter = ''
    if ($null -ne $a.block -and ([string]$a.block).Trim()) { $blockFilter = ([string]$a.block).Trim() }
    $tagFilter = @()
    if ($null -ne $a.tags) {
        foreach ($value in @($a.tags)) {
            $tag = ([string]$value).Trim()
            if ($tag) { $tagFilter += $tag.ToUpperInvariant() }
        }
    }
    $scan = Invoke-LispCode -Document $doc -Code (Get-BomScanCode) -TimeoutMs 60000
    $blockRows = @{}
    $blockOrder = @()
    $tableRows = @{}
    $tableOrder = @()
    $attributeCount = 0
    foreach ($line in ([string]$scan.result -split "`n")) {
        $entry = $line.TrimEnd("`r")
        if (-not $entry) { continue }
        $parts = $entry.Split("`t")
        if ($parts.Count -lt 5) { continue }
        if ($parts[0] -eq 'B') {
            $blockName = $parts[1]
            $entityHandle = $parts[2]
            $tag = $parts[3]
            $value = $parts[4]
            if ($blockFilter -and $blockName -ne $blockFilter) { continue }
            if ($tagFilter.Count -gt 0 -and $tagFilter -notcontains $tag.ToUpperInvariant()) { continue }
            if (-not $blockRows.ContainsKey($entityHandle)) {
                $blockRows[$entityHandle] = [ordered]@{ block = $blockName; handle = $entityHandle; attributes = [ordered]@{} }
                $blockOrder += $entityHandle
            }
            $blockRows[$entityHandle].attributes[$tag] = $value
            $attributeCount += 1
        } elseif ($parts[0] -eq 'T' -and $includeTables) {
            $tableHandle = $parts[1]
            $row = [int]$parts[2]
            $column = [int]$parts[3]
            $value = $parts[4]
            if (-not $tableRows.ContainsKey($tableHandle)) {
                $tableRows[$tableHandle] = [ordered]@{ handle = $tableHandle; cells = @{}; rows = 0; columns = 0 }
                $tableOrder += $tableHandle
            }
            $tableRows[$tableHandle].cells[($row.ToString() + ':' + $column.ToString())] = $value
            if ($row + 1 -gt $tableRows[$tableHandle].rows) { $tableRows[$tableHandle].rows = $row + 1 }
            if ($column + 1 -gt $tableRows[$tableHandle].columns) { $tableRows[$tableHandle].columns = $column + 1 }
        }
    }
    $blocks = New-Object System.Collections.Generic.List[object]
    foreach ($entityHandle in $blockOrder) { $blocks.Add($blockRows[$entityHandle]) }
    $tables = New-Object System.Collections.Generic.List[object]
    foreach ($tableHandle in $tableOrder) {
        $table = $tableRows[$tableHandle]
        $matrix = New-Object System.Collections.Generic.List[object]
        for ($row = 0; $row -lt $table.rows; $row++) {
            $cells = New-Object System.Collections.Generic.List[string]
            for ($column = 0; $column -lt $table.columns; $column++) {
                $key = $row.ToString() + ':' + $column.ToString()
                if ($table.cells.ContainsKey($key)) { $cells.Add([string]$table.cells[$key]) } else { $cells.Add('') }
            }
            $matrix.Add($cells.ToArray())
        }
        $tables.Add([ordered]@{ handle = $tableHandle; rows = $table.rows; columns = $table.columns; cells = $matrix })
    }
    return [ordered]@{
        blocks          = $blocks
        blockCount      = $blocks.Count
        attributeCount  = $attributeCount
        tables          = $tables
        tableCount      = $tables.Count
        includeTables   = $includeTables
        elapsedMs       = [int]$clock.ElapsedMilliseconds
    }
}

# ----------------------------------------------------------------- standard
# GB layer / linetype / dimension-style / text-style template. check reports
# deviations, apply fixes them. The drawing variables behind the dimension style
# are baked at apply time and saved as the named style, so later dimension calls
# only need to pick that style.

function Ensure-LinetypeLoaded {
    param($Document, [string]$Name)
    if (-not $Name -or $Name -ieq 'Continuous') { return $true }
    try { $null = $Document.Linetypes.Item($Name); return $true } catch { }
    foreach ($file in @('acadiso.lin', 'acad.lin', 'acadISO.lin')) {
        try {
            $null = (Com -TimeoutMs 10000 -Block { $Document.Linetypes.Load($Name, $file) }).Value
            return $true
        } catch { }
    }
    Warn ('could not load linetype ' + $Name + ' from acadiso.lin/acad.lin')
    return $false
}

function Test-TextStyleFontMatch {
    param([string]$Actual, [string]$Expected)
    if ($Actual -ieq $Expected) { return $true }
    if (-not $Actual -or -not $Expected) { return $false }
    $actualBase = [System.IO.Path]::GetFileNameWithoutExtension($Actual)
    $expectedBase = [System.IO.Path]::GetFileNameWithoutExtension($Expected)
    $actualExt = [System.IO.Path]::GetExtension($Actual).ToLowerInvariant()
    $expectedExt = [System.IO.Path]::GetExtension($Expected).ToLowerInvariant()
    if ($actualBase -ieq $expectedBase -and $actualExt -in @('.ttf', '.ttc') -and $expectedExt -in @('.ttf', '.ttc')) { return $true }
    return $false
}

function Get-StandardCheck {
    param($Document, $LayerSpecs, $DimStyleName, $TextStyleSpecs, [string]$ScaleText, $DimSizes)
    $layerResults = New-Object System.Collections.Generic.List[object]
    foreach ($spec in $LayerSpecs) {
        $layer = $null
        try { $layer = $Document.Layers.Item([string]$spec.name) } catch { $layer = $null }
        if ($null -eq $layer) {
            $layerResults.Add([ordered]@{
                name = $spec.name; exists = $false; ok = $false
                color = $null; expectedColor = $spec.color
                linetype = ''; expectedLinetype = $spec.linetype
                lineweight = $null; expectedLineweight = $spec.lineweight
            })
            continue
        }
        $color = $null
        $colorAbs = $null
        $layerOff = $false
        $linetype = ''
        $lineweight = $null
        try { $color = [int](Com { $layer.color }).Value } catch { }
        if ($null -ne $color) {
            # DXF group 62 is negative when a layer is switched off; compare the
            # magnitude so a closed layer is not reported as a wrong colour.
            $colorAbs = [math]::Abs([int]$color)
            $layerOff = ([int]$color -lt 0)
        }
        try { $linetype = [string](Com { $layer.Linetype }).Value } catch { }
        try { $lineweight = [int](Com { $layer.Lineweight }).Value } catch { }
        $ok = ($null -ne $colorAbs -and $colorAbs -eq $spec.color) -and ($linetype -ieq $spec.linetype) -and ($null -ne $lineweight -and $lineweight -eq $spec.lineweight)
        $layerResults.Add([ordered]@{
            name = $spec.name; exists = $true; ok = $ok
            color = $color; colorAbs = $colorAbs; off = $layerOff; expectedColor = $spec.color
            linetype = $linetype; expectedLinetype = $spec.linetype
            lineweight = $lineweight; expectedLineweight = $spec.lineweight
        })
    }
    $dimStyle = $null
    try { $dimStyle = $Document.DimStyles.Item([string]$DimStyleName) } catch { $dimStyle = $null }
    # The ActiveX DimStyle object exposes no DIM* variables, so read the values
    # from the dimension-style table record (DXF codes: 140 DIMTXT, 41 DIMASZ,
    # 44 DIMEXE, 147 DIMGAP). This is a read-only LISP pass: no layout/style is
    # activated and the drawing is not touched. Before this, the check reported
    # the EXPECTED values as if they were the current ones, so a broken style
    # passed.
    $dimActual = $null
    $dimReadError = ''
    if ($null -ne $dimStyle) {
        $dimCode = '(progn (setq *dsh-sd-e* (tblobjname "DIMSTYLE" ' + (Format-LispString ([string]$DimStyleName)) + ')) ' +
            '(if (null *dsh-sd-e*) "MISSING" ' +
            '(progn (setq *dsh-sd-d* (entget *dsh-sd-e*)) ' +
            '(strcat "OK\t" (rtos (cond ((cdr (assoc 140 *dsh-sd-d*))) (0.0)) 2 6) "\t" ' +
            '(rtos (cond ((cdr (assoc 41 *dsh-sd-d*))) (0.0)) 2 6) "\t" ' +
            '(rtos (cond ((cdr (assoc 44 *dsh-sd-d*))) (0.0)) 2 6) "\t" ' +
            '(rtos (cond ((cdr (assoc 147 *dsh-sd-d*))) (0.0)) 2 6)))))'
        try {
            $dimInvoke = Invoke-LispCode -Document $Document -Code $dimCode -TimeoutMs 15000
            $dimParts = ([string]$dimInvoke.result).Split("`t")
            if ($dimParts.Count -ge 5 -and $dimParts[0] -eq 'OK') {
                $dimActual = [ordered]@{
                    textHeight = (Convert-DumpDouble $dimParts[1])
                    arrowSize  = (Convert-DumpDouble $dimParts[2])
                    extension  = (Convert-DumpDouble $dimParts[3])
                    gap        = (Convert-DumpDouble $dimParts[4])
                }
            } elseif (([string]$dimInvoke.result).Trim() -ne 'MISSING') {
                $dimReadError = 'unexpected result while reading the dim style: ' + [string]$dimInvoke.result
            }
        } catch {
            $dimReadError = $_.Exception.Message
        }
    }
    if ($dimReadError) { Warn ('cad_standard could not read the DIM style values: ' + $dimReadError) }
    $dimExpected = [ordered]@{
        textHeight = $DimSizes.textHeight
        arrowSize  = $DimSizes.arrowSize
        extension  = $DimSizes.extension
        gap        = $DimSizes.gap
    }
    $dimMismatches = New-Object System.Collections.Generic.List[string]
    if ($null -ne $dimStyle) {
        if ($null -eq $dimActual) {
            $dimMismatches.Add('the dim style could not be read back')
        } else {
            foreach ($key in @('textHeight', 'arrowSize', 'extension', 'gap')) {
                $expectedValue = [double]$dimExpected[$key]
                $actualValue = $dimActual[$key]
                if ($null -eq $actualValue -or [math]::Abs([double]$actualValue - $expectedValue) -gt 0.0001) {
                    $dimMismatches.Add($key)
                }
            }
        }
    }
    $dimResult = [ordered]@{
        name        = $DimStyleName
        exists      = ($null -ne $dimStyle)
        # Actual values read from the DIMSTYLE table record (null when unreadable).
        textHeight  = $(if ($null -ne $dimActual) { $dimActual.textHeight } else { $null })
        arrowSize   = $(if ($null -ne $dimActual) { $dimActual.arrowSize } else { $null })
        extension   = $(if ($null -ne $dimActual) { $dimActual.extension } else { $null })
        gap         = $(if ($null -ne $dimActual) { $dimActual.gap } else { $null })
        expected    = $dimExpected
        actual      = $dimActual
        mismatches  = $dimMismatches.ToArray()
        scale       = $ScaleText
        ok          = ($null -ne $dimStyle -and $dimMismatches.Count -eq 0)
    }
    $textStyleResults = New-Object System.Collections.Generic.List[object]
    foreach ($spec in $TextStyleSpecs) {
        $style = $null
        try { $style = $Document.TextStyles.Item([string]$spec.name) } catch { $style = $null }
        $fontFile = ''
        $bigFontFile = ''
        if ($null -ne $style) {
            try { $fontFile = [string](Com { $style.FontFile }).Value } catch { }
            try { $bigFontFile = [string](Com { $style.BigFontFile }).Value } catch { }
        }
        $textStyleResults.Add([ordered]@{
            name = $spec.name
            exists = ($null -ne $style)
            fontFile = $fontFile
            expectedFont = $spec.font
            bigFontFile = $bigFontFile
            expectedBigFont = $spec.bigFont
            ok = ($null -ne $style -and (Test-TextStyleFontMatch $fontFile ([string]$spec.font)) -and $bigFontFile -ieq $spec.bigFont)
        })
    }
    $overallOk = (@($layerResults | Where-Object { -not $_.ok }).Count -eq 0) -and $dimResult.ok -and (@($textStyleResults | Where-Object { -not $_.ok }).Count -eq 0)
    return [ordered]@{ layers = $layerResults; dimStyle = $dimResult; textStyles = $textStyleResults; overallOk = $overallOk }
}
function Op-Standard {
    param($App, $a)
    $doc = Get-AcadDocument -App $App
    $clock = [System.Diagnostics.Stopwatch]::StartNew()
    $action = 'check'
    if ($null -ne $a.action -and ([string]$a.action).Trim()) { $action = ([string]$a.action).Trim().ToLowerInvariant() }
    if (@('check', 'apply') -notcontains $action) { throw 'action must be check or apply' }
    $save = $true
    if ($null -ne $a.save) { $save = ConvertTo-BoolStrict -Value $a.save -Label 'save' }
    $scaleText = '1:1'
    if ($null -ne $a.scale -and ([string]$a.scale).Trim()) { $scaleText = ([string]$a.scale).Trim() }
    $ratio = 1.0
    $scaleMatch = [regex]::Match($scaleText, '^\s*(\d+(?:\.\d+)?)\s*:\s*(\d+(?:\.\d+)?)\s*$')
    if (-not $scaleMatch.Success) { throw ("scale must look like 1:1, 1:2 or 2:1 (got '" + $scaleText + "')") }
    $scaleNumerator = [double]$scaleMatch.Groups[1].Value
    $scaleDenominator = [double]$scaleMatch.Groups[2].Value
    if ($scaleNumerator -le 0 -or $scaleDenominator -le 0) {
        throw 'scale numbers must both be greater than 0 (use 1:1, 1:2 or 2:1)'
    }
    $ratio = $scaleDenominator / $scaleNumerator
    if ($ratio -le 0 -or $ratio -gt 1000) {
        throw ("scale ratio " + $ratio + ' is outside the supported range (0 < ratio <= 1000)')
    }
    $dimStyleName = 'GB'
    if ($null -ne $a.dimStyleName -and ([string]$a.dimStyleName).Trim()) { $dimStyleName = ([string]$a.dimStyleName).Trim() }

    $layerSpecs = @(
        [ordered]@{ name = 'FRAME'; color = 7; linetype = 'Continuous'; lineweight = 35 },
        [ordered]@{ name = 'OUTLINE'; color = 7; linetype = 'Continuous'; lineweight = 50 },
        [ordered]@{ name = 'THIN'; color = 3; linetype = 'Continuous'; lineweight = 25 },
        [ordered]@{ name = 'CENTER'; color = 1; linetype = 'CENTER'; lineweight = 25 },
        [ordered]@{ name = 'HIDDEN'; color = 2; linetype = 'DASHED'; lineweight = 35 },
        [ordered]@{ name = 'HATCH'; color = 4; linetype = 'Continuous'; lineweight = 25 },
        [ordered]@{ name = 'DIM'; color = 3; linetype = 'Continuous'; lineweight = 25 },
        [ordered]@{ name = 'TEXT'; color = 7; linetype = 'Continuous'; lineweight = 25 }
    )
    $dimSizes = [ordered]@{
        textHeight = 3.5 * $ratio
        arrowSize  = 3.5 * $ratio
        extension  = 2.0 * $ratio
        gap        = 1.0 * $ratio
    }
    $textStyleSpecs = @(
        [ordered]@{ name = 'GB'; font = 'gbenor.shx'; bigFont = 'gbcbig.shx' },
        [ordered]@{ name = 'SONG'; font = 'simsun.ttc'; bigFont = '' }
    )

    $before = Get-StandardCheck -Document $doc -LayerSpecs $layerSpecs -DimStyleName $dimStyleName -TextStyleSpecs $textStyleSpecs -ScaleText $scaleText -DimSizes $dimSizes
    $layerResults = $before.layers
    $dimResult = $before.dimStyle
    $textStyleResults = $before.textStyles
    $overall = $before.overallOk
    $applied = New-Object System.Collections.Generic.List[object]
    $backup = $null
    $saved = $false
    $saveSkipped = ''
    if ($action -eq 'apply') {
        if ($a.backupDir) {
            try { $backup = Backup-Document -Document $doc -BackupDir ([string]$a.backupDir) }
            catch { throw ('backup failed, write aborted: backup before standard apply: ' + $_.Exception.Message) }
        }
        foreach ($spec in $layerSpecs) {
            try {
                if ($spec.linetype -ne 'Continuous') { $null = Ensure-LinetypeLoaded -Document $doc -Name $spec.linetype }
                $layer = $null
                try { $layer = $doc.Layers.Item([string]$spec.name) } catch { $layer = $null }
                $created = $false
                if ($null -eq $layer) {
                    $layer = (Com { $doc.Layers.Add($spec.name) }).Value
                    $created = $true
                }
                $detail = New-Object System.Collections.Generic.List[string]
                $wasOn = $true
                try { $wasOn = [bool](Com { $layer.LayerOn }).Value } catch { $wasOn = $true }
                try { $layer.color = [int]$spec.color } catch { $detail.Add('color: ' + $_.Exception.Message) }
                # Writing a positive colour can clear the "layer off" flag; put the
                # user's layer state back (check reports it as off separately).
                if (-not $wasOn) {
                    try { $layer.LayerOn = $false } catch { $detail.Add('layerOn: ' + $_.Exception.Message) }
                }
                try { $layer.Linetype = [string]$spec.linetype } catch { $detail.Add('linetype: ' + $_.Exception.Message) }
                try { $layer.Lineweight = [int]$spec.lineweight } catch { $detail.Add('lineweight: ' + $_.Exception.Message) }
                $applied.Add([ordered]@{ kind = 'layer'; name = $spec.name; created = $created; errors = $detail.ToArray() })
            } catch {
                Warn ('layer ' + $spec.name + ': ' + $_.Exception.Message)
            }
        }

        $dimValues = [ordered]@{
            DIMTXT = $dimSizes.textHeight
            DIMASZ = $dimSizes.arrowSize
            DIMEXE = $dimSizes.extension
            DIMEXO = 0.0
            DIMGAP = $dimSizes.gap
            DIMTAD = 1
            DIMTIH = 0
            DIMTOH = 0
            DIMJUST = 0
            DIMCLRD = 256
            DIMCLRE = 256
            DIMCLRT = 256
        }
        $dimErrors = New-Object System.Collections.Generic.List[string]
        $dimStyleObject = $null
        try { $dimStyleObject = $doc.DimStyles.Item([string]$dimStyleName) } catch { $dimStyleObject = $null }
        if ($null -eq $dimStyleObject) {
            try { $dimStyleObject = (Com { $doc.DimStyles.Add([string]$dimStyleName) }).Value }
            catch { $dimErrors.Add('create: ' + $_.Exception.Message) }
        }
        if ($null -ne $dimStyleObject) {
            # Making the style active and setting the DIM* variables writes those
            # values into that style. This is idempotent, unlike the interactive
            # -DIMSTYLE command which prompts when the name already exists.
            try { $doc.ActiveDimStyle = $dimStyleObject } catch { $dimErrors.Add('activate: ' + $_.Exception.Message) }
            foreach ($entry in $dimValues.Keys) {
                try { $null = $doc.SetVariable($entry, $dimValues[$entry]) }
                catch { $dimErrors.Add($entry + ': ' + $_.Exception.Message) }
            }
            # Setting the DIM* system variables updates the active style's runtime
            # values, but AutoCAD does NOT write them back into the DIMSTYLE table
            # record (check reads the record, so apply used to look successful
            # while check still reported the defaults). Write the four checked
            # values into the table record directly with entmod (P4 W12).
            if ($dimErrors.Count -eq 0) {
                $inv = [Globalization.CultureInfo]::InvariantCulture
                $dimWriteCode = @'
(progn
  (setq *dsh-ds-e* (tblobjname "DIMSTYLE" __NAME__))
  (if (null *dsh-ds-e*)
    "ERR dim style not found"
    (progn
      (setq *dsh-ds-d* (entget *dsh-ds-e*))
      (foreach *dsh-ds-pair* (list (cons 140 __TXT__) (cons 41 __ASZ__) (cons 44 __EXE__) (cons 147 __GAP__))
        (if (assoc (car *dsh-ds-pair*) *dsh-ds-d*)
          (setq *dsh-ds-d* (subst *dsh-ds-pair* (assoc (car *dsh-ds-pair*) *dsh-ds-d*) *dsh-ds-d*))
          (setq *dsh-ds-d* (append *dsh-ds-d* (list *dsh-ds-pair*)))))
      (setq *dsh-ds-r* (vl-catch-all-apply (quote entmod) (list *dsh-ds-d*)))
      (if (vl-catch-all-error-p *dsh-ds-r*)
        (strcat "ERR " (vl-catch-all-error-message *dsh-ds-r*))
        "OK"))))
'@
                $dimWriteCode = $dimWriteCode.Replace('__NAME__', (Format-LispString ([string]$dimStyleName)))
                $dimWriteCode = $dimWriteCode.Replace('__TXT__', ([double]$dimSizes.textHeight).ToString('0.######', $inv))
                $dimWriteCode = $dimWriteCode.Replace('__ASZ__', ([double]$dimSizes.arrowSize).ToString('0.######', $inv))
                $dimWriteCode = $dimWriteCode.Replace('__EXE__', ([double]$dimSizes.extension).ToString('0.######', $inv))
                $dimWriteCode = $dimWriteCode.Replace('__GAP__', ([double]$dimSizes.gap).ToString('0.######', $inv))
                try {
                    $dimWrite = Invoke-LispCode -Document $doc -Code $dimWriteCode -TimeoutMs 15000
                    if (([string]$dimWrite.result).Trim() -ne 'OK') { $dimErrors.Add('dimstyle record: ' + [string]$dimWrite.result) }
                } catch {
                    $dimErrors.Add('dimstyle record: ' + $_.Exception.Message)
                }
            }
        }
        $applied.Add([ordered]@{ kind = 'dimstyle'; name = $dimStyleName; scale = $scaleText; errors = $dimErrors.ToArray() })

        foreach ($spec in $textStyleSpecs) {
            $style = $null
            try { $style = $doc.TextStyles.Item([string]$spec.name) } catch { $style = $null }
            $created = $false
            $errors = New-Object System.Collections.Generic.List[string]
            try {
                if ($null -eq $style) {
                    $style = (Com { $doc.TextStyles.Add($spec.name) }).Value
                    $created = $true
                }
                $currentFont = ''
                $currentBig = ''
                try { $currentFont = [string](Com { $style.FontFile }).Value } catch { }
                try { $currentBig = [string](Com { $style.BigFontFile }).Value } catch { }
                $expectedFont = [string]$spec.font
                $isTrueType = $expectedFont -match '\.(ttf|ttc)$'
                if ($isTrueType) {
                    if (-not (Test-TextStyleFontMatch $currentFont $expectedFont)) {
                        $typeface = [System.IO.Path]::GetFileNameWithoutExtension($expectedFont)
                        if ($typeface -ieq 'simsun') { $typeface = 'SimSun' }
                        elseif ($typeface -ieq 'simhei') { $typeface = 'SimHei' }
                        try {
                            (Com { $style.SetFont($typeface, $false, $false, 134, 2) }).Value
                        } catch {
                            $errors.Add('font: ' + $_.Exception.Message)
                        }
                    }
                } elseif ($currentFont -ine $expectedFont) {
                    try { $style.FontFile = $expectedFont } catch { $errors.Add('font: ' + $_.Exception.Message) }
                }
                if ($spec.bigFont) {
                    if ($currentBig -ine [string]$spec.bigFont) {
                        try { $style.BigFontFile = [string]$spec.bigFont } catch { $errors.Add('bigFont: ' + $_.Exception.Message) }
                    }
                } elseif ($currentBig) {
                    # The expected big font is empty, so a leftover big font has to
                    # be cleared: without this, check reports a mismatch forever and
                    # apply can never fix it (not idempotent).
                    try { $style.BigFontFile = '' } catch { $errors.Add('bigFont: ' + $_.Exception.Message) }
                }
                $applied.Add([ordered]@{
                        kind           = 'textstyle'
                        name           = $spec.name
                        created        = $created
                        oldBig         = $currentBig
                        expectedBig    = [string]$spec.bigFont
                        errors         = $errors.ToArray()
                    })
            } catch {
                $applied.Add([ordered]@{ kind = 'textstyle'; name = $spec.name; created = $created; errors = @($_.Exception.Message) })
            }
        }

        if ($save -and $applied.Count -gt 0) {
            $fullName = ''
            try { $fullName = [string](Com { $doc.FullName }).Value } catch { }
            if (-not $fullName -or -not (Test-Path -LiteralPath $fullName)) {
                $saveSkipped = 'the drawing has never been saved, so the template stays in memory'
            } else {
                try {
                    $null = (Com -TimeoutMs 60000 -Block { $doc.Save() }).Value
                    $saved = $true
                } catch { Warn ('save after standard apply: ' + $_.Exception.Message) }
            }
        } elseif (-not $save) {
            $saveSkipped = 'save=false keeps the template changes in memory only'
        }
    }

    $finalState = Get-StandardCheck -Document $doc -LayerSpecs $layerSpecs -DimStyleName $dimStyleName -TextStyleSpecs $textStyleSpecs -ScaleText $scaleText -DimSizes $dimSizes
    $layerResults = $finalState.layers
    $dimResult = $finalState.dimStyle
    $textStyleResults = $finalState.textStyles
    $overall = $finalState.overallOk
    # An assignment that reported an error means the template is only partially
    # applied; the overall result must not claim success just because the final
    # re-check happens to look right.
    $applyErrors = New-Object System.Collections.Generic.List[string]
    if ($action -eq 'apply') {
        foreach ($entry in $applied) {
            foreach ($message in @($entry.errors)) {
                if (-not $message) { continue }
                $applyErrors.Add(([string]$entry.kind + ' ' + [string]$entry.name + ': ' + [string]$message))
            }
        }
        if ($applyErrors.Count -gt 0) {
            $overall = $false
            Warn ('cad_standard apply reported ' + $applyErrors.Count + ' error(s); the template was only partially applied: ' + ($applyErrors -join '; '))
        }
    }
    if ($action -eq 'apply' -and -not $overall) {
        # A repeated apply must converge; when it does not, name the remaining
        # mismatches instead of only returning overallOk=false.
        $unconverged = @()
        foreach ($layer in $layerResults) { if (-not $layer.ok) { $unconverged += ('layer ' + $layer.name) } }
        if (-not $dimResult.ok) { $unconverged += ('dimstyle ' + $dimResult.name) }
        foreach ($style in $textStyleResults) { if (-not $style.ok) { $unconverged += ('textstyle ' + $style.name) } }
        Warn ('cad_standard apply did not converge on: ' + ($unconverged -join ', ') + '. The remaining values may be locked by a read-only object or rejected by this AutoCAD build; the check list above shows the mismatches.')
    }
    return [ordered]@{
        action      = $action
        scale       = $scaleText
        ratio       = $ratio
        layerSpecs  = $layerSpecs
        layers      = $layerResults
        dimStyle    = $dimResult
        textStyles  = $textStyleResults
        overallOk   = $overall
        applied     = $applied
        backup      = $backup
        saved       = $saved
        saveSkipped = $saveSkipped
        elapsedMs   = [int]$clock.ElapsedMilliseconds
    }
}

# ------------------------------------------------------------------ layouts
# Layout inventory for sheet plotting: name, paper size, plot type and tab
# order. Used by the host to expand "all layouts" before plotting each one.

function Op-Layouts {
    param($App, $a)
    $doc = Get-AcadDocument -App $App
    $layouts = (Com { $doc.Layouts }).Value
    $count = [int](Com { $layouts.Count }).Value
    $rows = New-Object System.Collections.Generic.List[object]
    for ($i = 0; $i -lt $count; $i++) {
        $layout = (Com { $layouts.Item($i) }).Value
        $name = ''
        try { $name = [string](Com { $layout.Name }).Value } catch { }
        $media = ''
        try { $media = [string](Com { $layout.CanonicalMediaName }).Value } catch { }
        $plotType = 0
        try { $plotType = [int](Com { $layout.PlotType }).Value } catch { }
        $tabOrder = 0
        try { $tabOrder = [int](Com { $layout.TabOrder }).Value } catch { }
        $rows.Add([ordered]@{
            name = $name
            media = $media
            plotType = $plotType
            tabOrder = $tabOrder
            isModel = ($name -eq 'Model')
        })
    }
    $active = ''
    try { $active = [string](Com { $doc.ActiveLayout.Name }).Value } catch { }
    return [ordered]@{ layouts = $rows; count = $rows.Count; active = $active }
}

# --------------------------------------------------------------- bom apply
# Write attribute values back to block instances addressed by handle. The host
# parses a CSV exported by cad_bom and sends one row per block reference, so a
# re-exported CSV can be edited in Excel and written back exactly.

function Op-BomTable {
    param($App, $a)
    $doc = Get-AcadDocument -App $App
    $clock = [System.Diagnostics.Stopwatch]::StartNew()
    $rows = @()
    foreach ($row in @($a.rows)) { $rows += ,@($row | ForEach-Object { [string]$_ }) }
    if ($rows.Count -eq 0) { throw 'bom table needs rows (array of arrays)' }
    $columns = 0
    foreach ($row in $rows) { if ($row.Count -gt $columns) { $columns = $row.Count } }
    if ($columns -eq 0) { throw 'bom table rows are empty' }
    $insert = [double[]]@(0.0, 0.0, 0.0)
    if ($null -ne $a.insertion) {
        # Table insertion is exactly [x, y] (K5).
        $insert2d = ConvertTo-PointStrict -Value $a.insertion -Label 'insertion' -Count 2
        $insert = [double[]]@($insert2d[0], $insert2d[1], 0.0)
    }
    $rowHeight = 8.0
    if ($null -ne $a.rowHeight) {
        $rowHeight = ConvertTo-NumberStrict -Value $a.rowHeight -Label 'rowHeight'
        if ($rowHeight -le 0) { throw 'rowHeight must be greater than 0' }
    }
    $defaultWidth = 30.0
    if ($null -ne $a.colWidth) {
        $defaultWidth = ConvertTo-NumberStrict -Value $a.colWidth -Label 'colWidth'
        if ($defaultWidth -le 0) { throw 'colWidth must be greater than 0' }
    }
    $backup = $null
    if ($a.backupDir) {
        try { $backup = Backup-Document -Document $doc -BackupDir ([string]$a.backupDir) } catch { throw ('backup failed, write aborted: backup: ' + $_.Exception.Message) }
    }
    $inv = [Globalization.CultureInfo]::InvariantCulture
    $widths = @()
    if ($null -ne $a.columnWidths) {
        $widths = @($a.columnWidths)
        $validatedWidths = @()
        foreach ($entry in $widths) {
            if ($null -eq $entry) { $validatedWidths += $null; continue }
            $candidate = ConvertTo-NumberStrict -Value $entry -Label 'columnWidths'
            if ($candidate -le 0) { throw 'columnWidths entries must be greater than 0' }
            $validatedWidths += $candidate
        }
        $widths = $validatedWidths
    }
    $layerRequested = ''
    if ($null -ne $a.layer -and ([string]$a.layer).Trim()) { $layerRequested = ([string]$a.layer).Trim() }
    $styleRequested = ''
    if ($null -ne $a.style -and ([string]$a.style).Trim()) { $styleRequested = ([string]$a.style).Trim() }

    # The table is created once, then its cells are written in bounded chunks: a
    # single LISP expression with thousands of vla-SetText calls could neither
    # finish reliably within the per-call timeout nor report how far it got.
    $rowsPerChunk = 80
    $handle = ''
    $rowsCompleted = 0
    $cellsWritten = 0
    try {
        for ($startRow = 0; $startRow -lt $rows.Count; $startRow += $rowsPerChunk) {
            $endRow = [Math]::Min($startRow + $rowsPerChunk, $rows.Count)
            $lines = New-Object System.Collections.Generic.List[string]
            if (-not $handle) {
                $lines.Add('(progn')
                $lines.Add('  (setq *dsh-bt-space* (vla-get-modelspace (vla-get-activedocument (vlax-get-acad-object))))')
                $lines.Add(('  (setq *dsh-bt-table* (vla-AddTable *dsh-bt-space* (vlax-3d-point {0} {1} 0.0) {2} {3} {4} {5}))' -f
                        $insert[0].ToString($inv), $insert[1].ToString($inv), $rows.Count, $columns,
                        $rowHeight.ToString($inv), $defaultWidth.ToString($inv)))
                for ($c = 0; $c -lt $columns; $c++) {
                    $width = $defaultWidth
                    if ($c -lt $widths.Count -and $null -ne $widths[$c]) { $width = [double]$widths[$c] }
                    $lines.Add(('  (vla-SetColumnWidth *dsh-bt-table* {0} {1})' -f $c, $width.ToString($inv)))
                }
            } else {
                $lines.Add('(progn')
                $lines.Add(('  (setq *dsh-bt-e* (handent "' + $handle + '"))'))
                $lines.Add('  (if (null *dsh-bt-e*)')
                $lines.Add('    "ERR the TABLE handle no longer resolves"')
                $lines.Add('    (progn')
                $lines.Add('      (setq *dsh-bt-table* (vlax-ename->vla-object *dsh-bt-e*))')
            }
            for ($r = $startRow; $r -lt $endRow; $r++) {
                $lines.Add(('  (vla-SetRowHeight *dsh-bt-table* {0} {1})' -f $r, $rowHeight.ToString($inv)))
                for ($c = 0; $c -lt $columns; $c++) {
                    $value = ''
                    if ($c -lt $rows[$r].Count) { $value = [string]$rows[$r][$c] }
                    $lines.Add(('  (vla-SetText *dsh-bt-table* {0} {1} {2})' -f $r, $c, (Format-LispString $value)))
                }
            }
            $lines.Add('  (strcat "OK " (vla-get-handle *dsh-bt-table*))')
            if ($handle) {
                $lines.Add('    )))')
            } else {
                $lines.Add(')')
            }
            $invoke = Invoke-LispCode -Document $doc -Code ($lines -join "`n") -TimeoutMs 60000
            $text = ([string]$invoke.result).Trim()
            if ($text.StartsWith('ERR ')) { throw ('table chunk failed: ' + $text.Substring(4).Trim()) }
            if (-not $handle) {
                if ($text -like 'OK *') { $handle = $text.Substring(3).Trim() }
                if (-not $handle) { throw ('AutoCAD did not return a TABLE handle (result: ' + $text + ')') }
            }
            $rowsCompleted = $endRow
            $cellsWritten += (($endRow - $startRow) * $columns)
            $elapsed = [int]$clock.ElapsedMilliseconds
            if ($elapsed -gt 150000 -and $endRow -lt $rows.Count) {
                throw ('the TABLE was filled for ' + $rowsCompleted + ' of ' + $rows.Count + ' rows within ' + $elapsed + ' ms and the operation was stopped to stay below the host timeout. The TABLE exists in the drawing memory only and was not saved; the host watchdog would otherwise kill this worker.')
            }
        }
    } catch {
        $message = [string]$_.Exception.Message
        if (-not $message.StartsWith('the TABLE was filled')) {
            # AddTable may already have succeeded before a later SetText/SetColumnWidth
            # failed, so this state is unknown rather than "nothing was created"
            # (P4 review L1).
            $state = 'the TABLE may have been created in the drawing memory and was not saved'
            if ($handle) {
                $state = ('the TABLE (handle ' + $handle + ', ' + $rowsCompleted + ' of ' + $rows.Count + ' rows filled) may already exist in the drawing memory and was not saved')
            }
            $message = $message + ' (' + $state + '; call cad_undo or restore a snapshot to remove a partial TABLE)'
        }
        throw $message
    }

    # Layer/style are assigned only after the cells exist, and the values are read
    # back: an assignment the ActiveX layer silently ignored must never be
    # echoed as if it had been applied. A rejected assignment removes the new
    # table so no half-configured artifact is left behind.
    $layerLiteral = 'nil'
    if ($layerRequested) { $layerLiteral = Format-LispString $layerRequested }
    $styleLiteral = 'nil'
    if ($styleRequested) { $styleLiteral = Format-LispString $styleRequested }
    $finishCode = @'
(progn
  (setq *dsh-bt-e* (handent "__HANDLE__"))
  (if (null *dsh-bt-e*)
    "ERR the TABLE handle no longer resolves"
    (progn
      (setq *dsh-bt-table* (vlax-ename->vla-object *dsh-bt-e*))
      (setq *dsh-bt-err* nil)
      (if __LAYER__
        (progn
          (setq *dsh-bt-r* (vl-catch-all-apply (quote vla-put-Layer) (list *dsh-bt-table* __LAYER__)))
          (if (vl-catch-all-error-p *dsh-bt-r*) (setq *dsh-bt-err* (strcat "layer: " (vl-catch-all-error-message *dsh-bt-r*))))))
      (if (and (null *dsh-bt-err*) __STYLE__)
        (progn
          (setq *dsh-bt-r* (vl-catch-all-apply (quote vla-put-StyleName) (list *dsh-bt-table* __STYLE__)))
          (if (vl-catch-all-error-p *dsh-bt-r*) (setq *dsh-bt-err* (strcat "style: " (vl-catch-all-error-message *dsh-bt-r*))))))
      (if *dsh-bt-err*
        (progn
          (vl-catch-all-apply (quote vla-delete) (list *dsh-bt-table*))
          (strcat "ERR " *dsh-bt-err* " (the new TABLE was removed; nothing else was changed)"))
        (progn
          (setq *dsh-bt-lr* (vl-catch-all-apply (quote vla-get-Layer) (list *dsh-bt-table*)))
          (if (vl-catch-all-error-p *dsh-bt-lr*) (setq *dsh-bt-lr* ""))
          (setq *dsh-bt-sr* (vl-catch-all-apply (quote vla-get-StyleName) (list *dsh-bt-table*)))
          (if (vl-catch-all-error-p *dsh-bt-sr*) (setq *dsh-bt-sr* ""))
          (strcat "layer=" (vl-princ-to-string *dsh-bt-lr*) "\tstyle=" (vl-princ-to-string *dsh-bt-sr*)))))))
'@
    $finishCode = $finishCode.Replace('__HANDLE__', $handle)
    $finishCode = $finishCode.Replace('__LAYER__', $layerLiteral)
    $finishCode = $finishCode.Replace('__STYLE__', $styleLiteral)
    $finish = Invoke-LispCode -Document $doc -Code $finishCode -TimeoutMs 30000
    $finishText = ([string]$finish.result).Trim()
    if ($finishText.StartsWith('ERR ')) { throw ('table layer/style assignment failed: ' + $finishText.Substring(4).Trim() + ' (if the TABLE is still in the drawing it exists in memory only and was not saved; call cad_undo or restore a snapshot to remove it)') }
    $actualLayer = ''
    $actualStyle = ''
    $layerMatch = [regex]::Match($finishText, 'layer=(.*?)\t')
    if ($layerMatch.Success) { $actualLayer = $layerMatch.Groups[1].Value.Trim() }
    $styleMatch = [regex]::Match($finishText, 'style=(.*)$')
    if ($styleMatch.Success) { $actualStyle = $styleMatch.Groups[1].Value.Trim() }
    if ($layerRequested -and $actualLayer -ine $layerRequested) {
        Warn ('the TABLE ended up on layer ' + $actualLayer + ' instead of the requested ' + $layerRequested)
    }
    if ($styleRequested -and -not $actualStyle) {
        Warn ('the TABLE style name could not be read back, so the requested table style may not have been applied: ' + $styleRequested)
    } elseif ($styleRequested -and $actualStyle -ine $styleRequested) {
        Warn ('the TABLE ended up with style ' + $actualStyle + ' instead of the requested ' + $styleRequested)
    }
    return [ordered]@{
        handle         = $handle
        rows           = $rows.Count
        columns        = $columns
        rowHeight      = $rowHeight
        layer          = $(if ($actualLayer) { $actualLayer } else { '0' })
        style          = $actualStyle
        requestedLayer = $(if ($layerRequested) { $layerRequested } else { $null })
        requestedStyle = $(if ($styleRequested) { $styleRequested } else { $null })
        insertion      = [double[]]@($insert[0], $insert[1])
        rowsCompleted  = $rowsCompleted
        cellsWritten   = $cellsWritten
        backup         = $backup
        elapsedMs      = [int]$clock.ElapsedMilliseconds
    }
}
function Op-BomApply {
    param($App, $a)
    $doc = Get-AcadDocument -App $App
    $clock = [System.Diagnostics.Stopwatch]::StartNew()
    $rows = @()
    if ($null -ne $a.rows) {
        foreach ($row in @($a.rows)) {
            if ($null -ne $row) { $rows += $row }
        }
    }
    if ($rows.Count -eq 0) { throw 'rows is required: one {handle|matchTag/matchValue, attributes} object per block reference' }
    $save = $true
    if ($null -ne $a.save) { $save = ConvertTo-BoolStrict -Value $a.save -Label 'save' }
    $items = @()
    foreach ($row in $rows) {
        $handle = ([string]$row.handle).Trim()
        $matchTag = ([string]$row.matchTag).Trim()
        $matchValue = ''
        if ($null -ne $row.matchValue) { $matchValue = [string]$row.matchValue }
        $blockFilter = ([string]$row.block).Trim()
        $pairs = @()
        if ($null -ne $row.attributes -and $row.attributes -is [pscustomobject]) {
            foreach ($property in $row.attributes.PSObject.Properties) {
                $tag = ([string]$property.Name).Trim()
                if (-not $tag) { continue }
                $pairs += ('(cons ' + (Format-LispString $tag) + ' ' + (Format-LispString ([string]$property.Value)) + ')')
            }
        }
        $mode = 'H'
        if (-not $handle) { $mode = 'K' }
        $items += ('(list ' + (Format-LispString $mode) + ' ' + (Format-LispString $handle) + ' ' + (Format-LispString $matchTag) + ' ' + (Format-LispString $matchValue) + ' ' + (Format-LispString $blockFilter) + ' (list ' + ($pairs -join ' ') + '))')
    }
    # One LISP call writes a bounded chunk of rows. The old implementation sent
    # the whole CSV in one expression: a few hundred key-mode rows (each one does
    # an ssget over every INSERT) could neither finish inside the per-call timeout
    # nor report how many rows had already been written. __BASE__ keeps the
    # reported row number global across chunks.
    $lispBody = @'
(progn
  (setq *dsh-bw-out* "" *dsh-bw-idx* __BASE__)
  (foreach *dsh-bw-row* (list __ROWS__)
    (setq *dsh-bw-e* nil *dsh-bw-st* "" *dsh-bw-bn* "")
    (if (= (car *dsh-bw-row*) "H")
      (progn
        (setq *dsh-bw-e* (handent (cadr *dsh-bw-row*)))
        (if (null *dsh-bw-e*)
          (setq *dsh-bw-st* "missing")
          (progn
            (setq *dsh-bw-typ* (cdr (assoc 0 (entget *dsh-bw-e*))))
            (if (/= *dsh-bw-typ* "INSERT")
              (setq *dsh-bw-st* "not-block")
              (progn
                (setq *dsh-bw-bn* (cdr (assoc 2 (entget *dsh-bw-e*))))
                (setq *dsh-bw-en* (vl-catch-all-apply (quote vla-get-effectivename) (list (vlax-ename->vla-object *dsh-bw-e*))))
                (if (vl-catch-all-error-p *dsh-bw-en*) (setq *dsh-bw-en* *dsh-bw-bn*))
                (if (and (/= (nth 4 *dsh-bw-row*) "")
                         (/= (strcase *dsh-bw-bn*) (strcase (nth 4 *dsh-bw-row*)))
                         (/= (strcase *dsh-bw-en*) (strcase (nth 4 *dsh-bw-row*))))
                  (setq *dsh-bw-st* "block-mismatch")))))))
      (progn
        (setq *dsh-bw-ss* (ssget "_X" (quote ((0 . "INSERT") (410 . "Model")))))
        (setq *dsh-bw-i* 0)
        (setq *dsh-bw-n* (if *dsh-bw-ss* (sslength *dsh-bw-ss*) 0))
        (while (and (< *dsh-bw-i* *dsh-bw-n*) (null *dsh-bw-e*))
          (setq *dsh-bw-ei* (ssname *dsh-bw-ss* *dsh-bw-i*))
          (setq *dsh-bw-o* (vlax-ename->vla-object *dsh-bw-ei*))
          (setq *dsh-bw-bn* (vla-get-name *dsh-bw-o*))
          (if (or (= (nth 4 *dsh-bw-row*) "") (= (strcase *dsh-bw-bn*) (strcase (nth 4 *dsh-bw-row*))))
            (progn
              (setq *dsh-bw-at* (vl-catch-all-apply (quote vla-getattributes) (list *dsh-bw-o*)))
              (if (not (vl-catch-all-error-p *dsh-bw-at*))
                (progn
                  ;; An INSERT without attributes returns an EMPTY safearray and
                  ;; (vlax-safearray->list ...) raises "invalid index": it simply
                  ;; cannot match the row, so skip it instead of failing the batch.
                  (setq *dsh-bw-al* (vl-catch-all-apply (quote (lambda () (vlax-safearray->list (vlax-variant-value *dsh-bw-at*))))))
                  (if (vl-catch-all-error-p *dsh-bw-al*) (setq *dsh-bw-al* nil))
                  (foreach *dsh-bw-att* *dsh-bw-al*
                    (if (and (null *dsh-bw-e*)
                             (= (strcase (vla-get-tagstring *dsh-bw-att*)) (strcase (nth 2 *dsh-bw-row*)))
                             (= (vla-get-textstring *dsh-bw-att*) (nth 3 *dsh-bw-row*)))
                      (setq *dsh-bw-e* *dsh-bw-ei*)))))))
          (setq *dsh-bw-i* (1+ *dsh-bw-i*)))
        (if (null *dsh-bw-e*)
          (setq *dsh-bw-st* "missing")
          (setq *dsh-bw-bn* (vla-get-name (vlax-ename->vla-object *dsh-bw-e*))))))
    (if (/= *dsh-bw-st* "")
      (setq *dsh-bw-out* (strcat *dsh-bw-out* (itoa *dsh-bw-idx*) "\t" (if (= (car *dsh-bw-row*) "H") (cadr *dsh-bw-row*) (strcat (nth 2 *dsh-bw-row*) "=" (nth 3 *dsh-bw-row*))) "\t" *dsh-bw-st* "\t" *dsh-bw-bn* "\t0\t\n"))
      (progn
        (setq *dsh-bw-hd* (cdr (assoc 5 (entget *dsh-bw-e*))))
        (setq *dsh-bw-o* (vlax-ename->vla-object *dsh-bw-e*))
        (setq *dsh-bw-at* (vl-catch-all-apply (quote vla-getattributes) (list *dsh-bw-o*)))
        (if (vl-catch-all-error-p *dsh-bw-at*)
          (setq *dsh-bw-out* (strcat *dsh-bw-out* (itoa *dsh-bw-idx*) "\t" *dsh-bw-hd* "\tnot-block\t" *dsh-bw-bn* "\t0\t\n"))
          (progn
            (setq *dsh-bw-l* (vl-catch-all-apply (quote (lambda () (vlax-safearray->list (vlax-variant-value *dsh-bw-at*))))))
            ;; Empty safearray (block instance without attributes): nothing to
            ;; write for this row, which is reported through the missing tags.
            (if (vl-catch-all-error-p *dsh-bw-l*) (setq *dsh-bw-l* nil))
            (setq *dsh-bw-chg* 0 *dsh-bw-miss* "" *dsh-bw-wf* 0)
            (foreach *dsh-bw-pair* (nth 5 *dsh-bw-row*)
              (setq *dsh-bw-found* nil)
              (foreach *dsh-bw-att* *dsh-bw-l*
                (if (= (strcase (vla-get-tagstring *dsh-bw-att*)) (strcase (car *dsh-bw-pair*)))
                  (progn
                    (setq *dsh-bw-found* T)
                    (setq *dsh-bw-old* (vla-get-textstring *dsh-bw-att*))
                    (setq *dsh-bw-r* (vl-catch-all-apply (quote vla-put-textstring) (list *dsh-bw-att* (cdr *dsh-bw-pair*))))
                    (if (vl-catch-all-error-p *dsh-bw-r*)
                      (progn (setq *dsh-bw-miss* (strcat *dsh-bw-miss* "!" (car *dsh-bw-pair*) ",")) (setq *dsh-bw-wf* 1))
                      (if (/= *dsh-bw-old* (cdr *dsh-bw-pair*)) (setq *dsh-bw-chg* (1+ *dsh-bw-chg*)))))))
              (if (not *dsh-bw-found*) (setq *dsh-bw-miss* (strcat *dsh-bw-miss* (car *dsh-bw-pair*) ","))))
            (setq *dsh-bw-out* (strcat *dsh-bw-out* (itoa *dsh-bw-idx*) "\t" *dsh-bw-hd* "\t" (if (= *dsh-bw-wf* 1) "write-failed" "ok") "\t" *dsh-bw-bn* "\t" (itoa *dsh-bw-chg*) "\t" *dsh-bw-miss* "\n"))))))
    (setq *dsh-bw-idx* (1+ *dsh-bw-idx*)))
  *dsh-bw-out*)
'@
    # Backup first: the LISP below writes the attributes, so a failed backup must
    # abort before the in-memory drawing changes (it used to run after the write).
    $backup = $null
    if ($a.backupDir) {
        try { $backup = Backup-Document -Document $doc -BackupDir ([string]$a.backupDir) }
        catch { throw ('backup failed, write aborted: backup before BOM write-back: ' + $_.Exception.Message) }
    }
    # Rows are written in bounded chunks (P4 W14): one slow chunk can no longer
    # swallow the backup/save/row report of the whole batch, and the budget stays
    # below the host watchdog (230 s) so a partial write is reported with the
    # number of rows that were already processed.
    $rowsPerChunk = 15
    $budgetMs = 150000
    $results = New-Object System.Collections.Generic.List[object]
    $changedTotal = 0
    $rowsCompleted = 0
    try {
        for ($start = 0; $start -lt $rows.Count; $start += $rowsPerChunk) {
            $chunkCount = [Math]::Min($rowsPerChunk, $rows.Count - $start)
            $chunkItems = @()
            for ($i = $start; $i -lt $start + $chunkCount; $i++) { $chunkItems += $items[$i] }
            $code = $lispBody.Replace('__ROWS__', ($chunkItems -join ' ')).Replace('__BASE__', [string]$start)
            $invoke = Invoke-LispCode -Document $doc -Code $code -TimeoutMs 60000
            $chunkText = [string]$invoke.result
            foreach ($line in ($chunkText -split "`n")) {
                $entry = $line.TrimEnd("`r")
                if (-not $entry) { continue }
                $parts = $entry.Split("`t")
                # Invoke-LispCode trims the whole result, so the trailing empty
                # missingTags field of an ok row is gone: accept 5 columns and
                # treat the missing 6th as empty (P4 review H1). Dropping the row
                # used to hide the last row of every chunk from results/failures.
                if ($parts.Count -lt 5) { continue }
                $index = 0
                try { $index = [int]$parts[0] } catch { continue }
                $target = [string]$parts[1]
                $status = [string]$parts[2]
                $blockName = [string]$parts[3]
                $changed = 0
                try { $changed = [int]$parts[4] } catch { $changed = 0 }
                $missingTags = $(if ($parts.Count -ge 6) { [string]$parts[5] } else { '' })
                if ($status -eq 'ok') { $changedTotal += $changed }
                $rowData = $null
                if ($index -ge 0 -and $index -lt $rows.Count) { $rowData = $rows[$index] }
                $isKeyRow = ($null -ne $rowData -and ([string]$rowData.handle).Trim() -eq '')
                $handleValue = $null
                if ($status -eq 'ok' -or $status -eq 'write-failed' -or $status -eq 'block-mismatch') { $handleValue = $target }
                $results.Add([ordered]@{
                        row         = $index + 1
                        target      = $target
                        status      = $status
                        block       = $blockName
                        changed     = $changed
                        missingTags = $missingTags
                        handle      = $handleValue
                        matchTag    = $(if ($isKeyRow) { [string]$rowData.matchTag } else { $null })
                        matchValue  = $(if ($isKeyRow) { [string]$rowData.matchValue } else { $null })
                    })
            }
            $rowsCompleted = $start + $chunkCount
            if ($rowsCompleted -lt $rows.Count -and $clock.ElapsedMilliseconds -gt $budgetMs) {
                throw ('the write-back budget of ' + $budgetMs + ' ms was reached after ' + $rowsCompleted + ' of ' + $rows.Count + ' rows')
            }
        }
    } catch {
        $message = [string]$_.Exception.Message
        $state = 'the drawing may already be partially modified in memory and was not saved'
        if ($rowsCompleted -gt 0) {
            $state = ('rows 1-' + $rowsCompleted + ' of ' + $rows.Count + ' were processed; the drawing may already be partially modified in memory and was not saved')
        }
        throw ($message + ' (BOM write-back stopped early: ' + $state + '. Use cad_undo or restore a snapshot, then retry with fewer rows per call)')
    }
    # Per-row failures in the shape the host reports (P4 contract status enum);
    # ok rows stay in results so the report is complete.
    $failures = New-Object System.Collections.Generic.List[object]
    foreach ($record in $results) {
        $status = [string]$record.status
        $failureStatus = ''
        if ($status -eq 'missing') { $failureStatus = 'not-found' }
        elseif ($status -eq 'not-block') { $failureStatus = 'not-block' }
        elseif ($status -eq 'block-mismatch') { $failureStatus = 'block-mismatch' }
        elseif ($status -eq 'write-failed') { $failureStatus = 'write-failed' }
        if (-not $failureStatus) { continue }
        $failureError = ''
        if ($failureStatus -eq 'write-failed' -and [string]$record.missingTags) { $failureError = 'attribute write failed for tags: ' + [string]$record.missingTags }
        $failures.Add([ordered]@{
                row         = $record.row
                handle      = $record.handle
                target      = $record.target
                block       = $record.block
                status      = $failureStatus
                error       = $failureError
                missingTags = $record.missingTags
                matchTag    = $record.matchTag
                matchValue  = $record.matchValue
            })
    }
    $mismatchCount = @($failures | Where-Object { $_.status -eq 'block-mismatch' }).Count
    if ($mismatchCount -gt 0) {
        Warn ('BOM write-back: ' + $mismatchCount + ' row(s) were skipped because the handle points at a different block than the CSV block name (block-mismatch)')
    }
    if ($failures.Count -gt 0) {
        Warn ('BOM write-back: ' + $failures.Count + ' of ' + $rows.Count + ' row(s) were not written (see failures)')
    }
    $rowsWritten = @($results | Where-Object { $_.status -eq 'ok' }).Count
    $saved = $false
    $saveSkipped = ''
    if ($changedTotal -gt 0) {
        if ($save) {
            $fullName = ''
            try { $fullName = [string](Com { $doc.FullName }).Value } catch { }
            if (-not $fullName -or -not (Test-Path -LiteralPath $fullName)) {
                $saveSkipped = 'the drawing has never been saved, so the attribute changes stay in memory'
            } else {
                try {
                    $null = (Com -TimeoutMs 60000 -Block { $doc.Save() }).Value
                    $saved = $true
                } catch { Warn ('save after BOM write-back: ' + $_.Exception.Message) }
            }
        } else {
            $saveSkipped = 'save=false keeps the attribute changes in memory only'
        }
    }
    return [ordered]@{
        rowCount      = $rows.Count
        changed       = $changedTotal
        rowsWritten   = $rowsWritten
        rowsCompleted = $rowsCompleted
        results       = $results
        failures      = $failures
        backup        = $backup
        saved         = $saved
        saveSkipped   = $saveSkipped
        elapsedMs     = [int]$clock.ElapsedMilliseconds
    }
}

# ---------------------------------------------------------------------- xref
# AutoCAD's ActiveX API has no Bind/Path method for external references, so the
# mutating actions drive the command-line -XREF command inside AutoLISP. Listing
# reads the block table directly (block flags bit 4 = external reference).
#
# Probed on AutoCAD 2026 (25.1s): the prompt sequences below run synchronously
# inside (command ...) and finish with CMDACTIVE=0.
#   Attach : handled by AutoCAD itself, not exposed as an action here.
#   Bind   : (command "_.-XREF" "_B" "<name>")     - flags drop to 0 afterwards
#   Path   : (command "_.-XREF" "_P" "<name>" "<new path>")
# The path may be absolute or relative (a relative ".\\<subdir>\\file.dwg" form
# was verified on this build).

function Get-XrefEntries {
    param($Document)
    $code = @'
(progn
  (setq *dsh-x-out* "")
  (setq *dsh-x-b* (tblnext "BLOCK" T))
  (while *dsh-x-b*
    (setq *dsh-x-fl* (cdr (assoc 70 *dsh-x-b*)))
    (if (= 4 (logand 4 *dsh-x-fl*))
      (progn
        (setq *dsh-x-nm* (cdr (assoc 2 *dsh-x-b*)))
        (setq *dsh-x-p* (cdr (assoc 1 *dsh-x-b*)))
        (if (null *dsh-x-p*) (setq *dsh-x-p* ""))
        (setq *dsh-x-ss* (ssget "X" (list (cons 0 "INSERT") (cons 2 *dsh-x-nm*))))
        (setq *dsh-x-out* (strcat *dsh-x-out* *dsh-x-nm* "\t" *dsh-x-p* "\t" (itoa *dsh-x-fl*) "\t" (itoa (if *dsh-x-ss* (sslength *dsh-x-ss*) 0)) "\n"))))
    (setq *dsh-x-b* (tblnext "BLOCK")))
  *dsh-x-out*)
'@
    $invoke = Invoke-LispCode -Document $Document -Code $code -TimeoutMs 30000
    $entries = New-Object System.Collections.Generic.List[object]
    foreach ($line in ([string]$invoke.result -split "`n")) {
        $entry = $line.TrimEnd("`r")
        if (-not $entry) { continue }
        $parts = $entry.Split("`t")
        if ($parts.Count -lt 4) { continue }
        $flags = 0
        try { $flags = [int]$parts[2] } catch { }
        $count = 0
        try { $count = [int]$parts[3] } catch { }
        $entries.Add([ordered]@{
            name  = [string]$parts[0]
            path  = [string]$parts[1]
            flags = $flags
            count = $count
        })
    }
    return $entries.ToArray()
}

# Classifies an xref path WITHOUT touching the network: Test-Path on a UNC path
# makes Windows open an SMB connection (and leak the user's NetNTLM hash) for a
# read-only xref listing, so remote paths are reported but never probed.
function Get-XrefPathKind {
    param([string]$Path)
    if (-not $Path) { return 'empty' }
    $text = ([string]$Path).Replace('/', '\').Trim()
    if (-not $text) { return 'empty' }
    if ($text.StartsWith('\\')) { return 'unc' }
    if ($text -match '^[A-Za-z]:') {
        try {
            $root = [System.IO.Path]::GetPathRoot($text)
            if ($root) {
                $drive = New-Object System.IO.DriveInfo ($root)
                if ($drive.DriveType -eq [System.IO.DriveType]::Network) { return 'network' }
            }
        } catch { }
        return 'local'
    }
    return 'relative'
}

# Turns the stored xref path (absolute, or relative to the drawing folder) into
# an existing absolute file path, or $null when the reference is unresolved.
# With -Detailed it returns a record {path, display, kind, remote, verified,
# source, reason} instead of only the path. UNC and mapped-network paths are
# never checked with Test-Path: they are returned as remote/unverified.
# -SupportFiles maps a stored path / bare file name to the file found through
# AutoCAD's support-file search path (see Find-XrefSupportFiles); a reference
# that AutoCAD itself loads from a support directory must not be reported as
# "not found".
function Resolve-XrefPath {
    param($Document, [string]$Path, [switch]$Detailed, [object]$SupportFiles = $null)
    $record = [ordered]@{
        display  = [string]$Path
        path     = $null
        kind     = 'empty'
        remote   = $false
        verified = $false
        source   = ''
        reason   = ''
    }
    if (-not $Path) {
        $record.reason = 'the reference path is empty'
        if ($Detailed) { return $record }
        return $null
    }
    $candidate = $Path.Replace('/', '\').Trim()
    if (-not $candidate) {
        $record.reason = 'the reference path is empty'
        if ($Detailed) { return $record }
        return $null
    }
    $kind = Get-XrefPathKind $candidate
    $record.kind = $kind
    # Remember how the stored path was written: after GetFullPath the kind is
    # always 'local', so the relative spelling is the only way to report that the
    # file was found next to the drawing (the 'drawing-folder' source).
    $wasRelative = ($kind -eq 'relative')
    if ($kind -eq 'relative') {
        $baseDir = ''
        try { $baseDir = [System.IO.Path]::GetDirectoryName([string](Com { $Document.FullName }).Value) } catch { $baseDir = '' }
        if (-not $baseDir) {
            $record.reason = 'the drawing has never been saved, so a relative xref path cannot be resolved'
            if ($Detailed) { return $record }
            return $null
        }
        $candidate = Join-Path $baseDir $candidate
    }
    try { $candidate = [System.IO.Path]::GetFullPath($candidate) }
    catch {
        $record.reason = 'the stored path is not a valid file path'
        if ($Detailed) { return $record }
        return $null
    }
    $kind = Get-XrefPathKind $candidate
    $record.kind = $kind
    $record.path = $candidate
    if ($kind -eq 'unc' -or $kind -eq 'network') {
        # No Test-Path / Copy-Item from here on: a network probe can hang for
        # seconds and sending credentials to an untrusted host is a security bug.
        $record.remote = $true
        $record.reason = 'network path: existence is not checked (probing it would open an SMB connection)'
        if ($Detailed) { return $record }
        return $null
    }
    if (Test-Path -LiteralPath $candidate -PathType Leaf) {
        $record.verified = $true
        if ($wasRelative) { $record.source = 'drawing-folder' } else { $record.source = 'stored-path' }
        if ($Detailed) { return $record }
        return $candidate
    }
    # Not at the stored path / drawing folder: the xref may still be loaded from
    # one of AutoCAD's support file search paths (project paths, ACAD support
    # path). Use the file findfile() already resolved for this batch.
    if ($null -ne $SupportFiles) {
        # Look the stored spelling up first: findfile() resolved exactly what the
        # drawing stored, so a same-named file in another support path must not win
        # over the one AutoCAD actually loaded (P4.1).
        $original = $Path.Replace('/', '\').Trim()
        $fileName = ''
        try { $fileName = [System.IO.Path]::GetFileName($candidate) } catch { $fileName = '' }
        $supportHit = ''
        foreach ($key in @($original, $candidate, $fileName)) {
            if (-not $key) { continue }
            if ($SupportFiles.ContainsKey($key)) { $supportHit = [string]$SupportFiles[$key]; break }
        }
        if ($supportHit) {
            # findfile() can resolve the reference to a UNC / mapped-network
            # support path. Never Test-Path or copy that here: a network probe
            # opens an SMB connection and leaks the NetNTLM hash (the same rule
            # that skips network inputs above).
            $supportKind = Get-XrefPathKind $supportHit
            if ($supportKind -eq 'unc' -or $supportKind -eq 'network') {
                $record.remote = $true
                $record.reason = 'the reference resolves to a network path through the AutoCAD support file search path; it is not checked or copied (probing it would open an SMB connection)'
                if ($Detailed) { return $record }
                return $null
            }
            $record.path = $supportHit
            $record.verified = $true
            $record.source = 'support-path'
            if ($Detailed) { return $record }
            return $supportHit
        }
    }
    $record.reason = 'the referenced file was not found (searched the stored path, the drawing folder and the AutoCAD support file search paths)'
    if ($Detailed) { return $record }
    return $null
}

# Resolve xref files through AutoCAD's own support-file search path (the search
# the xref loader uses: Preferences support paths / project search paths, exposed
# as findfile). Returns a map of requested spelling -> resolved absolute path for
# the spellings findfile could resolve. One batched LISP call keeps a drawing
# with many references cheap.
function Find-XrefSupportFiles {
    param($Document, [string[]]$Paths)
    $map = @{}
    if ($null -eq $Paths -or $Paths.Count -eq 0) { return $map }
    $names = New-Object System.Collections.Generic.List[string]
    $seen = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::OrdinalIgnoreCase)
    foreach ($path in $Paths) {
        $text = ([string]$path).Replace('/', '\').Trim()
        if (-not $text) { continue }
        # findfile() checks an absolute path directly. For a UNC/mapped-network
        # path that would open an SMB connection and leak the NetNTLM hash, which
        # the xref listing/pack deliberately never does (P1 security fix).
        $kind = Get-XrefPathKind $text
        if ($kind -eq 'unc' -or $kind -eq 'network') { continue }
        $fileName = ''
        try { $fileName = [System.IO.Path]::GetFileName($text) } catch { $fileName = '' }
        foreach ($candidate in @($text, $fileName)) {
            if (-not $candidate) { continue }
            if ($seen.Add($candidate)) { $names.Add($candidate) }
        }
    }
    if ($names.Count -eq 0) { return $map }
    $literals = New-Object System.Collections.Generic.List[string]
    foreach ($name in $names) { $literals.Add((Format-LispString $name)) }
    $code = @'
(progn
  (setq *dsh-xf-out* "")
  (foreach *dsh-xf-n* (list __NAMES__)
    (setq *dsh-xf-r* (vl-catch-all-apply (quote findfile) (list *dsh-xf-n*)))
    (if (vl-catch-all-error-p *dsh-xf-r*) (setq *dsh-xf-r* nil))
    (setq *dsh-xf-out* (strcat *dsh-xf-out* *dsh-xf-n* "\t" (if *dsh-xf-r* *dsh-xf-r* "") "\n")))
  *dsh-xf-out*)
'@
    $code = $code.Replace('__NAMES__', ($literals -join ' '))
    try {
        $invoke = Invoke-LispCode -Document $Document -Code $code -TimeoutMs 20000
        foreach ($line in ([string]$invoke.result -split "`n")) {
            $entry = $line.TrimEnd("`r")
            if (-not $entry) { continue }
            $parts = $entry.Split("`t")
            if ($parts.Count -lt 2) { continue }
            $resolved = [string]$parts[1]
            if (-not $resolved) { continue }
            # A support path may itself live on a UNC / mapped network share. The
            # findfile() call already happened (AutoCAD's own loader does that),
            # but Test-Path here would open a second SMB connection from this
            # process, so skip the result (P4 review H2).
            $resolvedKind = Get-XrefPathKind $resolved
            if ($resolvedKind -eq 'unc' -or $resolvedKind -eq 'network') { continue }
            if (Test-Path -LiteralPath $resolved -PathType Leaf) { $map[[string]$parts[0]] = $resolved }
        }
    } catch {
        Warn ('could not search the AutoCAD support file paths for xrefs: ' + $_.Exception.Message)
    }
    return $map
}

function Get-RelativeSubPath {
    param([string]$BaseDir, [string]$TargetDir)
    if (-not $BaseDir -or -not $TargetDir) { return $null }
    $base = $BaseDir.TrimEnd('\')
    $target = $TargetDir.TrimEnd('\')
    if ($target.Equals($base, [System.StringComparison]::OrdinalIgnoreCase)) { return '.' }
    $prefix = $base + '\'
    if ($target.StartsWith($prefix, [System.StringComparison]::OrdinalIgnoreCase)) {
        return $target.Substring($prefix.Length)
    }
    return $null
}

function Invoke-XrefLisp {
    param($Document, [string]$Code, [int]$TimeoutMs = 120000)
    try {
        $invoke = Invoke-LispCode -Document $Document -Code $Code -TimeoutMs $TimeoutMs
    } catch {
        # A prompt mismatch can leave AutoCAD waiting; press Esc so later calls work.
        try {
            $state = (Com -TimeoutMs 2000 -Block { $Document.GetVariable('CMDACTIVE') }).Value
            if ($null -ne $state -and [int]$state -ne 0) { $null = Invoke-AcadEsc -Presses 2 }
        } catch { }
        throw
    }
    $text = [string]$invoke.result
    if ($text.StartsWith('ERR ')) { throw ($text.Substring(4).Trim()) }
    return $text
}

function Invoke-XrefBind {
    param($Document, [string]$Name, [int]$TimeoutMs = 120000)
    $nameLiteral = Format-LispString $Name
    $code = '(progn (setq *dsh-x-r* (vl-catch-all-apply (quote (lambda () (command "_.-XREF" "_B" ' + $nameLiteral + '))))) (if (vl-catch-all-error-p *dsh-x-r*) (strcat "ERR " (vl-catch-all-error-message *dsh-x-r*)) "OK"))'
    return Invoke-XrefLisp -Document $Document -Code $code -TimeoutMs $TimeoutMs
}

function Invoke-XrefRepair {
    param($Document, [string]$Name, [string]$NewPath, [int]$TimeoutMs = 60000)
    $nameLiteral = Format-LispString $Name
    $pathLiteral = Format-LispString $NewPath
    $code = '(progn (setq *dsh-x-r* (vl-catch-all-apply (quote (lambda () (command "_.-XREF" "_P" ' + $nameLiteral + ' ' + $pathLiteral + '))))) (if (vl-catch-all-error-p *dsh-x-r*) (strcat "ERR " (vl-catch-all-error-message *dsh-x-r*)) "OK"))'
    return Invoke-XrefLisp -Document $Document -Code $code -TimeoutMs $TimeoutMs
}

function Save-XrefDocument {
    param($Document, [bool]$Save)
    if (-not $Save) { return $false }
    $full = ''
    try { $full = [string](Com { $Document.FullName }).Value } catch { $full = '' }
    if (-not $full -or -not (Test-Path -LiteralPath $full)) {
        Warn 'the drawing has never been saved, so the xref changes stay in memory only'
        return $false
    }
    try {
        $null = (Com -TimeoutMs 120000 -Block { $Document.Save() }).Value
        return $true
    } catch {
        Warn ('saving ' + $full + ' failed: ' + $_.Exception.Message)
        return $false
    }
}

function Op-Xref {
    param($App, $a)
    $clock = [System.Diagnostics.Stopwatch]::StartNew()
    $action = 'list'
    if ($null -ne $a.action -and ([string]$a.action).Trim()) { $action = ([string]$a.action).Trim().ToLowerInvariant() }
    if (@('list', 'bind', 'repair', 'pack') -notcontains $action) {
        throw ("unknown xref action '" + [string]$a.action + "' (use list|bind|repair|pack)")
    }
    $doc = Get-AcadDocument -App $App
    $docName = ''
    try { $docName = [string](Com { $doc.Name }).Value } catch { }
    $docPath = ''
    try { $docPath = [string](Com { $doc.FullName }).Value } catch { }

    $xrefs = @(Get-XrefEntries -Document $doc)

    # Resolve references that are not at their stored path / drawing folder
    # through AutoCAD's support-file search path in ONE LISP batch. A drawing
    # whose xrefs are loaded from a project support directory used to report
    # every such reference as missing. The batch only runs when a cheap local
    # check left a reference unresolved: a drawing whose xrefs are all local must
    # not pay a LISP round-trip on every xref operation (P4.1).
    $supportFiles = @{}
    $storedPaths = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::OrdinalIgnoreCase)
    foreach ($xref in $xrefs) {
        $storedPath = ([string]$xref.path).Replace('/', '\').Trim()
        if ($storedPath) { $null = $storedPaths.Add($storedPath) }
    }
    if ($storedPaths.Count -gt 0) {
        $unresolved = New-Object System.Collections.Generic.List[string]
        foreach ($storedPath in $storedPaths) {
            $quick = Resolve-XrefPath -Document $doc -Path $storedPath -Detailed
            if (-not [bool]$quick.verified -and -not [bool]$quick.remote) { $unresolved.Add($storedPath) }
        }
        if ($unresolved.Count -gt 0) {
            $supportFiles = Find-XrefSupportFiles -Document $doc -Paths $unresolved.ToArray()
        }
    }

    if ($action -eq 'list') {
        $items = New-Object System.Collections.Generic.List[object]
        foreach ($xref in $xrefs) {
            $resolution = Resolve-XrefPath -Document $doc -Path ([string]$xref.path) -Detailed -SupportFiles $supportFiles
            $items.Add([ordered]@{
                    name         = [string]$xref.name
                    path         = [string]$xref.path
                    resolved     = [bool]$resolution.verified
                    resolvedPath = $resolution.path
                    remote       = [bool]$resolution.remote
                    pathKind     = [string]$resolution.kind
                    # Where the file was found: stored-path / drawing-folder /
                    # support-path (findfile) / empty.
                    resolvedVia  = [string]$resolution.source
                    # remote / UNC references are reported but never probed, so
                    # their existence is explicitly unverified.
                    unverified   = [bool]($resolution.remote -or ($resolution.kind -ne 'local' -and -not $resolution.verified))
                    reason       = [string]$resolution.reason
                    count        = [int]$xref.count
                })
        }
        $viaSupportPath = @($items | Where-Object { [string]$_.resolvedVia -eq 'support-path' }).Count
        return [ordered]@{
            action        = 'list'
            count         = $items.Count
            xrefs         = $items
            # True when at least one reference had to be resolved through the
            # AutoCAD support-file search path instead of its stored path.
            supportPath   = ($viaSupportPath -gt 0)
            viaSupportPath = $viaSupportPath
            elapsedMs     = [int]$clock.ElapsedMilliseconds
        }
    }

    if ($xrefs.Count -eq 0) {
        throw ('this drawing has no external references: ' + $docName + ' (attach an xref first, then retry)')
    }

    $save = $true
    if ($null -ne $a.save) { $save = ConvertTo-BoolStrict -Value $a.save -Label 'save' }
    $backup = $null
    if ($a.backupDir) {
        try { $backup = Backup-Document -Document $doc -BackupDir ([string]$a.backupDir) }
        catch { throw ('backup failed, write aborted: backup before xref ' + $action + ': ' + $_.Exception.Message) }
    }
    $failures = New-Object System.Collections.Generic.List[object]

    $currentXrefPath = {
        param([string]$Name)
        $now = @(Get-XrefEntries -Document $doc)
        foreach ($entry in $now) {
            if ([string]$entry.name -eq $Name) { return [string]$entry.path }
        }
        return $null
    }

    if ($action -eq 'bind') {
        $requested = New-Object System.Collections.Generic.List[string]
        if ($null -ne $a.names) {
            foreach ($value in @($a.names)) {
                $name = ([string]$value).Trim()
                if ($name) { $requested.Add($name) }
            }
        }
        if ($requested.Count -eq 0) {
            foreach ($xref in $xrefs) { $requested.Add([string]$xref.name) }
        }
        $bound = New-Object System.Collections.Generic.List[string]
        foreach ($name in $requested) {
            $match = $null
            foreach ($xref in $xrefs) { if ([string]$xref.name -eq $name) { $match = $xref; break } }
            if ($null -eq $match) {
                $failures.Add([ordered]@{ name = $name; error = 'no external reference with that name' })
                continue
            }
            try {
                $null = Invoke-XrefBind -Document $doc -Name $name
                $stillXref = $false
                foreach ($entry in @(Get-XrefEntries -Document $doc)) {
                    if ([string]$entry.name -eq $name) { $stillXref = $true; break }
                }
                if ($stillXref) { throw 'AutoCAD accepted the bind command but the reference is still an xref' }
                $bound.Add($name)
            } catch {
                $failures.Add([ordered]@{ name = $name; error = $_.Exception.Message })
            }
        }
        $saved = $false
        if ($bound.Count -gt 0) { $saved = Save-XrefDocument -Document $doc -Save $save }
        $remaining = @(Get-XrefEntries -Document $doc).Count
        return [ordered]@{
            action    = 'bind'
            bound     = $bound
            failures  = $failures
            remaining = $remaining
            saved     = $saved
            backup    = $backup
            elapsedMs = [int]$clock.ElapsedMilliseconds
        }
    }

    if ($action -eq 'repair') {
        if ($null -eq $a.mapping) {
            throw 'mapping is required for repair: an object of { "xref name": "new path" } pairs'
        }
        $pairs = New-Object System.Collections.Generic.List[object]
        if ($a.mapping -is [System.Collections.IDictionary]) {
            foreach ($key in $a.mapping.Keys) {
                $pairs.Add([ordered]@{ name = ([string]$key).Trim(); path = [string]$a.mapping[$key] })
            }
        } else {
            foreach ($property in $a.mapping.PSObject.Properties) {
                $pairs.Add([ordered]@{ name = ([string]$property.Name).Trim(); path = [string]$property.Value })
            }
        }
        if ($pairs.Count -eq 0) { throw 'mapping must contain at least one "xref name": "new path" entry' }
        $repaired = New-Object System.Collections.Generic.List[object]
        foreach ($pair in $pairs) {
            $name = [string]$pair.name
            $newPath = ([string]$pair.path).Trim()
            if (-not $newPath) {
                $failures.Add([ordered]@{ name = $name; error = 'the new path is empty' })
                continue
            }
            $match = $null
            foreach ($xref in $xrefs) { if ([string]$xref.name -eq $name) { $match = $xref; break } }
            if ($null -eq $match) {
                $failures.Add([ordered]@{ name = $name; error = 'no external reference with that name' })
                continue
            }
            $oldPath = [string]$match.path
            try {
                $null = Invoke-XrefRepair -Document $doc -Name $name -NewPath $newPath
                $stored = & $currentXrefPath $name
                # AutoCAD may store the path in its own normalized form (absolute,
                # backslashes, relative or a different case). Compare the resolved
                # absolute paths instead of the raw strings, and keep a textual
                # difference as a warning only.
                $baseDir = ''
                if ($docPath) { try { $baseDir = [System.IO.Path]::GetDirectoryName([string]$docPath) } catch { $baseDir = '' } }
                $wantAbs = $newPath
                if (-not [System.IO.Path]::IsPathRooted($wantAbs) -and $baseDir) { $wantAbs = Join-Path $baseDir $wantAbs }
                try { $wantAbs = [System.IO.Path]::GetFullPath($wantAbs) } catch { $wantAbs = $newPath }
                $storedAbs = [string]$stored
                if ($storedAbs) {
                    if (-not [System.IO.Path]::IsPathRooted($storedAbs) -and $baseDir) { $storedAbs = Join-Path $baseDir $storedAbs }
                    try { $storedAbs = [System.IO.Path]::GetFullPath($storedAbs) } catch { $storedAbs = [string]$stored }
                }
                if ($null -ne $stored -and -not $storedAbs.Equals($wantAbs, [System.StringComparison]::OrdinalIgnoreCase)) {
                    throw ('AutoCAD reported success but the stored path still points at ' + [string]$stored + ' instead of ' + $wantAbs)
                }
                if ($null -ne $stored -and -not ([string]$stored).Replace('/', '\').Equals($newPath.Replace('/', '\'), [System.StringComparison]::OrdinalIgnoreCase)) {
                    Warn ('the xref path was stored in a normalized form: requested ' + $newPath + ', stored ' + [string]$stored)
                }
                $resolution = Resolve-XrefPath -Document $doc -Path $newPath -Detailed -SupportFiles $supportFiles
                $repaired.Add([ordered]@{
                        name        = $name
                        oldPath     = $oldPath
                        newPath     = $newPath
                        resolved    = [bool]$resolution.verified
                        resolvedVia = [string]$resolution.source
                        remote      = [bool]$resolution.remote
                        unverified  = [bool]($resolution.remote -or ($resolution.kind -ne 'local' -and -not $resolution.verified))
                    })
            } catch {
                $failures.Add([ordered]@{ name = $name; error = $_.Exception.Message })
            }
        }
        $saved = $false
        if ($repaired.Count -gt 0) { $saved = Save-XrefDocument -Document $doc -Save $save }
        return [ordered]@{
            action    = 'repair'
            repaired  = $repaired
            failures  = $failures
            saved     = $saved
            backup    = $backup
            elapsedMs = [int]$clock.ElapsedMilliseconds
        }
    }

    # pack: copy every resolved xref file next to the drawing (default folder is
    # <drawing folder>\<reference folder>, whose name is built from char codes so
    # this file stays ASCII) and repoint the reference at the copy.
    $baseDir = ''
    if ($docPath) { try { $baseDir = [System.IO.Path]::GetDirectoryName($docPath) } catch { $baseDir = '' } }
    $targetDir = ''
    if ($null -ne $a.targetDir -and ([string]$a.targetDir).Trim()) {
        $targetDir = ([string]$a.targetDir).Trim()
        try { $targetDir = [System.IO.Path]::GetFullPath($targetDir) } catch { $targetDir = '' }
    }
    if (-not $targetDir) {
        if (-not $baseDir) { throw 'targetDir is required when the drawing has never been saved (there is no drawing folder to pack next to)' }
        $targetDir = Join-Path $baseDir ([string][char]0x53C2 + [string][char]0x7167)
    }
    if (-not (Test-Path -LiteralPath $targetDir)) { New-Item -ItemType Directory -Force -Path $targetDir | Out-Null }
    $packed = New-Object System.Collections.Generic.List[object]
    $usedNames = @{}
    foreach ($xref in $xrefs) {
        $name = [string]$xref.name
        $resolution = Resolve-XrefPath -Document $doc -Path ([string]$xref.path) -Detailed -SupportFiles $supportFiles
        if ($resolution.remote) {
            # Copying from a UNC/network path would contact an untrusted host and
            # could pull a remote file into the deliverable; refuse it explicitly.
            $failures.Add([ordered]@{ name = $name; error = ('refusing to pack a network/UNC reference: ' + [string]$xref.path + ' (' + [string]$resolution.reason + ')') })
            continue
        }
        if (-not $resolution.verified) {
            $reason = [string]$resolution.reason
            if (-not $reason) { $reason = 'the referenced file was not found' }
            $failures.Add([ordered]@{ name = $name; error = ($reason + ': ' + [string]$xref.path) })
            continue
        }
        if ([string]$resolution.source -eq 'support-path') {
            # Only findfile could resolve it; say where the copy came from so a
            # moved/renamed support directory is not mistaken for the drawing's
            # own folder.
            Warn ('xref ' + $name + ' was resolved through the AutoCAD support file search path (' + [string]$resolution.path + '); packing copies that file next to the drawing')
        }
        $fromPath = [string]$resolution.path
        try {
            $fileName = [System.IO.Path]::GetFileName($fromPath)
            if (-not $fileName) { $fileName = $name + '.dwg' }
            if ($usedNames.ContainsKey($fileName.ToLowerInvariant())) {
                $fileName = $name + '-' + $fileName
            }
            $usedNames[$fileName.ToLowerInvariant()] = $true
            $toPath = Join-Path $targetDir $fileName
            $fromFull = ''
            $toFull = ''
            try { $fromFull = [System.IO.Path]::GetFullPath($fromPath) } catch { $fromFull = $fromPath }
            try { $toFull = [System.IO.Path]::GetFullPath($toPath) } catch { $toFull = $toPath }
            if ($fromFull.Equals($toFull, [System.StringComparison]::OrdinalIgnoreCase)) {
                # Packing twice: the reference already points at its packed copy.
                $packed.Add([ordered]@{ name = $name; from = $fromPath; to = $toPath; copySkipped = $true })
                continue
            }
            Copy-Item -LiteralPath $fromPath -Destination $toPath -Force -ErrorAction Stop
            $relativeDir = Get-RelativeSubPath -BaseDir $baseDir -TargetDir $targetDir
            $storedPath = $toPath
            if ($null -ne $relativeDir) {
                if ($relativeDir -eq '.') { $storedPath = '.\' + $fileName }
                else { $storedPath = '.\' + $relativeDir + '\' + $fileName }
            }
            $null = Invoke-XrefRepair -Document $doc -Name $name -NewPath $storedPath
            $packed.Add([ordered]@{
                    name   = $name
                    from   = $fromPath
                    to     = $toPath
                    source = [string]$resolution.source
                })
        } catch {
            $failures.Add([ordered]@{ name = $name; error = $_.Exception.Message })
        }
    }
    $saved = $false
    if ($packed.Count -gt 0) { $saved = Save-XrefDocument -Document $doc -Save $save }
    return [ordered]@{
        action    = 'pack'
        targetDir = $targetDir
        packed    = $packed
        failures  = $failures
        saved     = $saved
        backup    = $backup
        elapsedMs = [int]$clock.ElapsedMilliseconds
    }
}

# --------------------------------------------------------------------- bench
# Read-only timing probe: the per-entity COM cost is what makes whole-drawing
# PowerShell loops slow, so it is measured separately from the bulk queries.

function Op-Bench {
    param($App, $a)
    $clock = [System.Diagnostics.Stopwatch]::StartNew()
    $doc = Get-AcadDocument -App $App
    $sample = 500
    if ($null -ne $a.sample) { $sample = ConvertTo-IntStrict -Value $a.sample -Label 'sample' }
    if ($sample -lt 1) { $sample = 1 }
    if ($sample -gt 20000) { $sample = 20000 }

    $timings = [ordered]@{}
    $name = ''
    try { $name = [string](Com { $doc.Name }).Value } catch { }
    $path = ''
    try { $path = [string](Com { $doc.FullName }).Value } catch { }
    $count = 0
    try { $count = [int](Com { $doc.ModelSpace.Count }).Value } catch { }
    $layers = 0
    try { $layers = [int](Com { $doc.Layers.Count }).Value } catch { }
    $blocks = 0
    try { $blocks = [int](Com { $doc.Blocks.Count }).Value } catch { }
    $layouts = 0
    try { $layouts = [int](Com { $doc.Layouts.Count }).Value } catch { }
    $timings.docInfoMs = [int]$clock.ElapsedMilliseconds

    # Cold LISP dump (the new read path): one ssget+entget pass, then query
    # entities/count reuse this cache until the drawing changes (DBMOD).
    $clock.Restart()
    $dump = Get-EntityDump -Document $doc -Layout 'Model' -Refresh
    $timings.entityDumpMs = [int]$clock.ElapsedMilliseconds
    $timings.entityDumpLispMs = $dump.LispMs
    $timings.entityDumpParseMs = $dump.ParseMs
    # Same counting rule as before the attribute rows existed: only real entities
    # are counted; attribute rows are reported separately (K3).
    $timings.entityDumpRows = $dump.MainCount
    $timings.entityDumpAttributeRows = $dump.AttributeCount

    $clock.Restart()
    $space = $doc.ModelSpace
    $scan = [Math]::Min($count, $sample)
    $scanned = 0
    for ($i = 0; $i -lt $scan; $i++) {
        try {
            $entity = $space.Item($i)
            $null = $entity.ObjectName
            $null = $entity.Handle
            $scanned++
        } catch { }
    }
    $timings.scanSampleMs = [int]$clock.ElapsedMilliseconds
    $per100 = 0.0
    if ($scanned -gt 0) { $per100 = [math]::Round(([double]$timings.scanSampleMs / [double]$scanned) * 100.0, 1) }
    $timings.per100EntityMs = $per100

    $clock.Restart()
    $null = Op-Query -App $App -a ([pscustomobject]@{ what = 'entities'; limit = 100 })
    $timings.query100Ms = [int]$clock.ElapsedMilliseconds
    $clock.Restart()
    $null = Op-Query -App $App -a ([pscustomobject]@{ what = 'entities'; limit = 500 })
    $timings.query500Ms = [int]$clock.ElapsedMilliseconds
    $clock.Restart()
    $null = Op-Query -App $App -a ([pscustomobject]@{ what = 'count' })
    $timings.queryCountMs = [int]$clock.ElapsedMilliseconds

    $hint = 'per-entity COM reads cost ' + $per100 + ' ms per 100 entities on this drawing; query entities/count now share one LISP dump (' + $timings.entityDumpMs + ' ms for ' + $timings.entityDumpRows + ' entities) and reuse it, so whole-drawing reads no longer pay one COM round-trip per property'
    if ($per100 -le 25) {
        $hint = 'per-entity COM reads are fast here (' + $per100 + ' ms per 100 entities); the LISP dump (' + $timings.entityDumpMs + ' ms) is only worth it for repeated/whole-drawing reads'
    }
    return [ordered]@{
        action    = 'bench'
        document  = [ordered]@{
            name            = $name
            path            = $path
            modelSpaceCount = $count
            layers          = $layers
            blocks          = $blocks
            layouts         = $layouts
        }
        sample    = $scan
        timings   = $timings
        hint      = $hint
        elapsedMs = [int]$clock.ElapsedMilliseconds
    }
}

# --------------------------------------------------------------------- thumb
# PNG thumbnail of the active drawing or of any DWG file. A file is copied to a
# temporary drawing first, so a drawing the user has open (or is editing) is
# never opened, saved, or even activated by this op.

function Op-Thumb {
    param($App, $a)
    $clock = [System.Diagnostics.Stopwatch]::StartNew()
    $output = ''
    if ($null -ne $a.output -and ([string]$a.output).Trim()) { $output = ([string]$a.output).Trim() }
    if (-not $output) { throw 'output is required: the full path of the PNG file to write' }
    $output = [System.IO.Path]::GetFullPath($output)
    $outDir = [System.IO.Path]::GetDirectoryName($output)
    if ($outDir -and -not (Test-Path -LiteralPath $outDir)) { New-Item -ItemType Directory -Force -Path $outDir | Out-Null }

    $size = 'hd'
    if ($null -ne $a.size -and ([string]$a.size).Trim()) { $size = ([string]$a.size).Trim().ToLowerInvariant() }

    $sourceKind = 'active'
    $sourcePath = ''
    $sourceName = ''
    $tempRoot = ''
    $openedDoc = $null
    $previous = $null
    try { $previous = $App.ActiveDocument } catch { }

    try {
        $pathArg = ''
        if ($null -ne $a.path -and ([string]$a.path).Trim()) { $pathArg = ([string]$a.path).Trim() }
        if ($pathArg) {
            $sourceFull = [System.IO.Path]::GetFullPath($pathArg)
            if (-not (Test-Path -LiteralPath $sourceFull -PathType Leaf)) { throw ('file not found: ' + $sourceFull) }
            $sourceKind = 'file'
            $sourcePath = $sourceFull
            $sourceName = [System.IO.Path]::GetFileName($sourceFull)
            $tempRoot = Join-Path $env:TEMP ('dsh-cad-thumb-' + [guid]::NewGuid().ToString('N').Substring(0, 8))
            New-Item -ItemType Directory -Force -Path $tempRoot | Out-Null
            $copyPath = Join-Path $tempRoot ([System.IO.Path]::GetFileName($sourceFull))
            Copy-Item -LiteralPath $sourceFull -Destination $copyPath -Force
            $opened = Open-DocumentByPath -App $App -Path $copyPath
            $openedDoc = $opened.Document
            if ($null -eq $openedDoc) { throw ('could not activate the temporary copy of ' + $sourceFull) }
            $null = Com { $App.ActiveDocument = $openedDoc }
            $null = Wait-ModelSpace -Document $openedDoc -TimeoutMs 5000
        } else {
            $doc = Get-AcadDocument -App $App
            try { $sourcePath = [string](Com { $doc.FullName }).Value } catch { }
            try { $sourceName = [string](Com { $doc.Name }).Value } catch { }
        }

        $previewArgs = [ordered]@{
            path = $output
            size = $size
            view = 'extents'
        }
        if ($null -ne $a.media -and ([string]$a.media).Trim()) { $previewArgs['media'] = ([string]$a.media).Trim() }
        $preview = Op-Preview -App $App -a ([pscustomobject]$previewArgs)

        return [ordered]@{
            action    = 'thumb'
            output    = [string]$preview.path
            bytes     = [int]$preview.bytes
            width     = [int]$preview.width
            height    = [int]$preview.height
            source    = $sourceKind
            sourcePath = $sourcePath
            sourceName = $sourceName
            size      = $size
            elapsedMs = [int]$clock.ElapsedMilliseconds
        }
    } finally {
        if ($null -ne $openedDoc) {
            if ($null -ne $previous) {
                try { $null = Com { $App.ActiveDocument = $previous } } catch { }
            }
            Start-Sleep -Milliseconds 200
            try { $null = (Com -TimeoutMs 15000 -Block { $openedDoc.Close($false) }).Value }
            catch { Warn ('thumb: could not close the temporary drawing: ' + $_.Exception.Message) }
            Start-Sleep -Milliseconds 300
        }
        if ($tempRoot -and (Test-Path -LiteralPath $tempRoot)) {
            try { Remove-Item -LiteralPath $tempRoot -Recurse -Force -ErrorAction Stop }
            catch { Warn ('thumb: could not remove the temporary folder ' + $tempRoot + ': ' + $_.Exception.Message) }
        }
    }
}

# ------------------------------------------------------- v0.48.0 D2 readback
# Read-only delivery readback of a TEMPORARY COPY. The host stages the copy under
# %TEMP%\dsh-cad-deliver-*; this op refuses any other path so a deliverable can
# never be opened in place. The copy is opened read-only, read through
# deliver-readback.lsp (model space + every paper layout + every block
# definition) plus COM variables / text styles / layout metadata, then closed
# with Close($false). The user's previously active drawing is restored in every
# exit path. Nothing here saves, edits, purges or plots any document.

function Get-DeliverOpenDocuments {
    param($App)
    # The Documents collection is briefly inconsistent right after Open/Close
    # (Item can be null for a moment and a null-valued expression then escapes
    # the COM retry). Take a consistent snapshot with bounded retries instead of
    # treating such a moment as "the document is not open".
    $lastError = $null
    for ($attempt = 0; $attempt -lt 12; $attempt++) {
        try {
            $list = New-Object System.Collections.Generic.List[object]
            $count = [int](Com -TimeoutMs 5000 -Block { $App.Documents.Count }).Value
            for ($i = 0; $i -lt $count; $i++) {
                $doc = (Com -TimeoutMs 5000 -Block { $App.Documents.Item($i) }).Value
                if ($null -eq $doc) { throw ('Documents.Item(' + $i + ') was temporarily null') }
                $path = ''
                $name = ''
                $pathRead = $false
                $nameRead = $false
                try { $path = [string](Com -TimeoutMs 3000 -Block { $doc.FullName }).Value; $pathRead = $true } catch { $pathRead = $false }
                try { $name = [string](Com -TimeoutMs 3000 -Block { $doc.Name }).Value; $nameRead = $true } catch { $nameRead = $false }
                if (-not $nameRead -and -not $pathRead) { throw ('document ' + $i + ' properties were temporarily unreadable') }
                $list.Add([pscustomobject]@{ Document = $doc; Path = $path; Name = $name })
            }
            return $list.ToArray()
        } catch {
            $lastError = $_
            Start-Sleep -Milliseconds (80 + 40 * $attempt)
        }
    }
    throw ('could not take a consistent AutoCAD document snapshot: ' + [string]$lastError.Exception.Message)
}

function Convert-DeliverReadbackInt {
    param([string]$Text)
    if (-not $Text) { return $null }
    $value = 0
    if ([int]::TryParse($Text, [System.Globalization.NumberStyles]::Integer, [System.Globalization.CultureInfo]::InvariantCulture, [ref]$value)) { return $value }
    return $null
}

function Convert-DeliverReadbackDouble {
    param([string]$Text)
    if (-not $Text) { return $null }
    $value = 0.0
    if ([double]::TryParse($Text, [System.Globalization.NumberStyles]::Float, [System.Globalization.CultureInfo]::InvariantCulture, [ref]$value)) { return $value }
    return $null
}

function Convert-DeliverReadbackScalar {
    param([string]$Text)
    $number = 0.0
    if ($Text -and [double]::TryParse($Text, [System.Globalization.NumberStyles]::Float, [System.Globalization.CultureInfo]::InvariantCulture, [ref]$number)) { return $number }
    return $Text
}

function Convert-DeliverReadbackEntity {
    param([string[]]$Fields)
    if ($Fields.Count -lt 31) { throw ('malformed ENT row in the deliver readback dump: expected 31 tab-separated fields, got ' + $Fields.Count) }
    $closedValue = $null
    if ($Fields[19]) { $closedValue = ($Fields[19] -eq '1') }
    return [ordered]@{
        type           = [string]$Fields[1]
        handle         = [string]$Fields[2]
        layer          = [string]$Fields[3]
        color          = (Convert-DeliverReadbackInt $Fields[4])
        linetype       = [string]$Fields[5]
        lineweight     = (Convert-DeliverReadbackInt $Fields[6])
        x1             = (Convert-DeliverReadbackDouble $Fields[7])
        y1             = (Convert-DeliverReadbackDouble $Fields[8])
        z1             = (Convert-DeliverReadbackDouble $Fields[9])
        x2             = (Convert-DeliverReadbackDouble $Fields[10])
        y2             = (Convert-DeliverReadbackDouble $Fields[11])
        z2             = (Convert-DeliverReadbackDouble $Fields[12])
        radius         = (Convert-DeliverReadbackDouble $Fields[13])
        startAngle     = (Convert-DeliverReadbackDouble $Fields[14])
        endAngle       = (Convert-DeliverReadbackDouble $Fields[15])
        text           = [string]$Fields[16]
        height         = (Convert-DeliverReadbackDouble $Fields[17])
        rotation       = (Convert-DeliverReadbackDouble $Fields[18])
        closed         = $closedValue
        vertexCount    = (Convert-DeliverReadbackInt $Fields[20])
        area           = (Convert-DeliverReadbackDouble $Fields[21])
        points         = [string]$Fields[22]
        blockName      = [string]$Fields[23]
        dimKind        = (Convert-DeliverReadbackInt $Fields[24])
        measurement    = (Convert-DeliverReadbackDouble $Fields[25])
        dimStyleName   = [string]$Fields[26]
        flags          = (Convert-DeliverReadbackInt $Fields[27])
        textStyleName  = [string]$Fields[28]
        effectiveName  = [string]$Fields[29]
    }
}

# Parses deliver-readback.lsp's TSV into raw sections; the caller layers COM
# metadata (dimension variables, styles, layout media) on top.
function ConvertFrom-DeliverReadbackDump {
    param([string]$Path)
    $sections = New-Object System.Collections.Generic.List[object]
    $layers = New-Object System.Collections.Generic.List[object]
    $dimStyles = New-Object System.Collections.Generic.List[object]
    $sectionErrors = New-Object System.Collections.Generic.List[string]
    $pendingAttributes = @{}
    $current = $null
    $summary = $null
    $entRows = 0
    $attrRows = 0
    # G3.5: native ACAD_TABLE rows (TABLE/TCELL/TABLECELLERR) are auxiliary
    # records. They never count as ENT/ATTR rows or in a section's rowCount.
    $tables = New-Object System.Collections.Generic.List[object]
    $tableByHandle = @{}
    $tableReadErrors = New-Object System.Collections.Generic.List[string]
    $tableOrphanRows = 0
    foreach ($line in [System.IO.File]::ReadAllLines($Path, $script:AnsiEncoding)) {
        if (-not $line) { continue }
        $fields = $line.Split([char]9)
        switch ($fields[0]) {
            'SPACE' {
                if ($fields.Count -lt 5) { throw 'malformed SPACE row in the deliver readback dump' }
                $current = [ordered]@{
                    kind          = [string]$fields[1]
                    name          = [string]$fields[2]
                    handle        = [string]$fields[3]
                    declaredCount = (Convert-DeliverReadbackInt $fields[4])
                    rowCount      = 0
                    entities      = (New-Object System.Collections.Generic.List[object])
                }
                $sections.Add($current)
            }
            'ENT' {
                if ($null -eq $current) { throw 'ENT row before any SPACE row in the deliver readback dump' }
                $entity = Convert-DeliverReadbackEntity -Fields $fields
                $current.entities.Add($entity)
                $current.rowCount = [int]$current.rowCount + 1
                $entRows += 1
            }
            'ATTR' {
                if ($fields.Count -lt 13) { throw 'malformed ATTR row in the deliver readback dump' }
                $parent = [string]$fields[3]
                if (-not $pendingAttributes.ContainsKey($parent)) { $pendingAttributes[$parent] = New-Object System.Collections.Generic.List[object] }
                $pendingAttributes[$parent].Add([ordered]@{
                    tag           = [string]$fields[1]
                    handle        = [string]$fields[2]
                    parentHandle  = $parent
                    layer         = [string]$fields[4]
                    value         = [string]$fields[5]
                    flags         = (Convert-DeliverReadbackInt $fields[6])
                    height        = (Convert-DeliverReadbackDouble $fields[7])
                    x             = (Convert-DeliverReadbackDouble $fields[8])
                    y             = (Convert-DeliverReadbackDouble $fields[9])
                    rotation      = (Convert-DeliverReadbackDouble $fields[10])
                    textStyleName = [string]$fields[11]
                })
                $attrRows += 1
            }
            'TABLE' {
                if ($fields.Count -lt 7) { throw ('malformed TABLE row in the deliver readback dump: expected 7 tab-separated fields, got ' + $fields.Count) }
                $tableHandle = [string]$fields[1]
                if (-not $tableHandle) { throw 'malformed TABLE row in the deliver readback dump: empty handle' }
                if ($tableByHandle.ContainsKey($tableHandle)) { throw ('duplicate TABLE row in the deliver readback dump for handle ' + $tableHandle) }
                $tableRows = Convert-DeliverReadbackInt $fields[4]
                $tableCols = Convert-DeliverReadbackInt $fields[5]
                if ($null -eq $tableRows -or $null -eq $tableCols -or [int]$tableRows -lt 0 -or [int]$tableCols -lt 0) {
                    throw ('malformed TABLE row in the deliver readback dump for handle ' + $tableHandle + ': rows/columns must be non-negative integers')
                }
                $tableEntry = [ordered]@{
                    handle        = $tableHandle
                    containerKind = [string]$fields[2]
                    containerName = [string]$fields[3]
                    rows          = [int]$tableRows
                    columns       = [int]$tableCols
                    readError     = [string]$fields[6]
                    _cells        = @{}
                    _cellErrors   = @{}
                    _errorCount   = 0
                }
                $tables.Add($tableEntry)
                $tableByHandle[$tableHandle] = $tableEntry
            }
            'TCELL' {
                $cellHandle = ''
                if ($fields.Count -ge 2) { $cellHandle = [string]$fields[1] }
                $cellTable = $null
                if ($cellHandle -and $tableByHandle.ContainsKey($cellHandle)) { $cellTable = $tableByHandle[$cellHandle] }
                $cellRow = $null
                $cellCol = $null
                $shapeError = ''
                if ($fields.Count -lt 5) {
                    $shapeError = ('malformed TCELL row: expected at least 5 tab-separated fields, got ' + $fields.Count)
                } else {
                    $cellRow = Convert-DeliverReadbackInt $fields[2]
                    $cellCol = Convert-DeliverReadbackInt $fields[3]
                    if ($null -eq $cellRow -or $null -eq $cellCol -or [int]$cellRow -lt 0 -or [int]$cellCol -lt 0) {
                        $shapeError = 'malformed TCELL row: row/column must be non-negative integers'
                    }
                }
                if ($shapeError) {
                    $rawRow = ''
                    $rawCol = ''
                    if ($fields.Count -ge 3) { $rawRow = [string]$fields[2] }
                    if ($fields.Count -ge 4) { $rawCol = [string]$fields[3] }
                    if ($null -eq $cellTable) {
                        $tableOrphanRows += 1
                        $tableReadErrors.Add(('handle ' + $cellHandle + ' row ' + $rawRow + ' col ' + $rawCol + ': ' + $shapeError + ' (no TABLE row)'))
                    } else {
                        $cellTable._errorCount = [int]$cellTable._errorCount + 1
                        $tableReadErrors.Add(('handle ' + [string]$cellTable.handle + ' row ' + $rawRow + ' col ' + $rawCol + ': ' + $shapeError))
                    }
                    continue
                }
                if ($null -eq $cellTable) {
                    $tableOrphanRows += 1
                    $tableReadErrors.Add(('handle ' + $cellHandle + ' row ' + [int]$cellRow + ' col ' + [int]$cellCol + ': TCELL without TABLE row'))
                    continue
                }
                if ([int]$cellRow -ge [int]$cellTable.rows -or [int]$cellCol -ge [int]$cellTable.columns) {
                    $cellTable._errorCount = [int]$cellTable._errorCount + 1
                    $tableReadErrors.Add(('handle ' + [string]$cellTable.handle + ' row ' + [int]$cellRow + ' col ' + [int]$cellCol + ': cell outside declared rows x columns (' + [int]$cellTable.rows + ' x ' + [int]$cellTable.columns + ')'))
                    continue
                }
                $cellKey = ([string][int]$cellRow) + ':' + ([string][int]$cellCol)
                if ($cellTable._cells.ContainsKey($cellKey)) {
                    $cellTable._errorCount = [int]$cellTable._errorCount + 1
                    $tableReadErrors.Add(('handle ' + [string]$cellTable.handle + ' row ' + [int]$cellRow + ' col ' + [int]$cellCol + ': duplicate TCELL'))
                    continue
                }
                $cellText = [string](($fields[4..($fields.Count - 1)] -join ' '))
                $cellText = $cellText.Replace("`t", ' ').Replace("`r", ' ').Replace("`n", ' ')
                $cellTable._cells[$cellKey] = $cellText
            }
            'TABLECELLERR' {
                $cellHandle = ''
                if ($fields.Count -ge 2) { $cellHandle = [string]$fields[1] }
                $cellTable = $null
                if ($cellHandle -and $tableByHandle.ContainsKey($cellHandle)) { $cellTable = $tableByHandle[$cellHandle] }
                $cellMessage = 'GetText failed'
                if ($fields.Count -gt 4) {
                    $cellMessage = [string](($fields[4..($fields.Count - 1)] -join ' '))
                }
                $cellMessage = $cellMessage.Replace("`t", ' ').Replace("`r", ' ').Replace("`n", ' ')
                if (-not $cellMessage.Trim()) { $cellMessage = 'GetText failed' }
                $cellRow = $null
                $cellCol = $null
                $shapeError = ''
                if ($fields.Count -lt 5) {
                    $shapeError = ('malformed TABLECELLERR row: expected at least 5 tab-separated fields, got ' + $fields.Count)
                } else {
                    $cellRow = Convert-DeliverReadbackInt $fields[2]
                    $cellCol = Convert-DeliverReadbackInt $fields[3]
                    if ($null -eq $cellRow -or $null -eq $cellCol -or [int]$cellRow -lt 0 -or [int]$cellCol -lt 0) {
                        $shapeError = 'malformed TABLECELLERR row: row/column must be non-negative integers'
                    }
                }
                $rawRow = ''
                $rawCol = ''
                if ($fields.Count -ge 3) { $rawRow = [string]$fields[2] }
                if ($fields.Count -ge 4) { $rawCol = [string]$fields[3] }
                if ($null -eq $cellTable) {
                    $tableOrphanRows += 1
                    if ($shapeError) {
                        $tableReadErrors.Add(('handle ' + $cellHandle + ' row ' + $rawRow + ' col ' + $rawCol + ': ' + $shapeError + ': ' + $cellMessage + ' (no TABLE row)'))
                    } else {
                        $tableReadErrors.Add(('handle ' + $cellHandle + ' row ' + [int]$cellRow + ' col ' + [int]$cellCol + ': ' + $cellMessage + ' (no TABLE row)'))
                    }
                    continue
                }
                if ($shapeError) {
                    $cellTable._errorCount = [int]$cellTable._errorCount + 1
                    $tableReadErrors.Add(('handle ' + [string]$cellTable.handle + ' row ' + $rawRow + ' col ' + $rawCol + ': ' + $shapeError + ': ' + $cellMessage))
                    continue
                }
                if ([int]$cellRow -ge [int]$cellTable.rows -or [int]$cellCol -ge [int]$cellTable.columns) {
                    $cellTable._errorCount = [int]$cellTable._errorCount + 1
                    $tableReadErrors.Add(('handle ' + [string]$cellTable.handle + ' row ' + [int]$cellRow + ' col ' + [int]$cellCol + ': ' + $cellMessage + '; cell outside declared rows x columns (' + [int]$cellTable.rows + ' x ' + [int]$cellTable.columns + ')'))
                    continue
                }
                $cellKey = ([string][int]$cellRow) + ':' + ([string][int]$cellCol)
                if ($cellTable._cellErrors.ContainsKey($cellKey)) {
                    $cellTable._errorCount = [int]$cellTable._errorCount + 1
                    $tableReadErrors.Add(('handle ' + [string]$cellTable.handle + ' row ' + [int]$cellRow + ' col ' + [int]$cellCol + ': ' + $cellMessage + ' (repeated TABLECELLERR)'))
                    continue
                }
                $cellTable._cellErrors[$cellKey] = $cellMessage
                $cellTable._errorCount = [int]$cellTable._errorCount + 1
                $tableReadErrors.Add(('handle ' + [string]$cellTable.handle + ' row ' + [int]$cellRow + ' col ' + [int]$cellCol + ': ' + $cellMessage))
            }
            'LAYER' {
                if ($fields.Count -lt 7) { throw 'malformed LAYER row in the deliver readback dump' }
                $layers.Add([ordered]@{
                    name       = [string]$fields[1]
                    color      = (Convert-DeliverReadbackInt $fields[2])
                    linetype   = [string]$fields[3]
                    lineweight = (Convert-DeliverReadbackInt $fields[4])
                    flags      = (Convert-DeliverReadbackInt $fields[5])
                    plot       = (Convert-DeliverReadbackInt $fields[6])
                })
            }
            'DIMSTYLE' {
                if ($fields.Count -lt 3) { throw 'malformed DIMSTYLE row in the deliver readback dump' }
                $vars = [ordered]@{}
                for ($i = 3; $i -lt $fields.Count; $i++) {
                    $token = [string]$fields[$i]
                    if (-not $token) { continue }
                    $eq = $token.IndexOf('=')
                    if ($eq -le 0) { continue }
                    $code = $token.Substring(0, $eq)
                    $rawValue = $token.Substring($eq + 1)
                    $vars[$code] = (Convert-DeliverReadbackScalar $rawValue)
                }
                $dimStyles.Add([ordered]@{
                    name   = [string]$fields[1]
                    handle = [string]$fields[2]
                    vars   = $vars
                })
            }
            'SECTIONERR' {
                $message = ''
                if ($fields.Count -gt 2) { $message = [string]$fields[2] }
                $sectionErrors.Add(([string]$fields[1] + ': ' + $message))
            }
            'SUMMARY' {
                if ($fields.Count -lt 5) { throw 'malformed SUMMARY row in the deliver readback dump' }
                $summary = [ordered]@{
                    entCount    = (Convert-DeliverReadbackInt $fields[1])
                    skipped     = (Convert-DeliverReadbackInt $fields[2])
                    truncated   = ([string]$fields[3] -eq '1')
                    attrCount   = (Convert-DeliverReadbackInt $fields[4])
                }
            }
        }
    }
    if ($null -eq $summary) { throw 'the deliver readback dump has no SUMMARY row (the LISP dump did not complete)' }
    # G3.5: finish native ACAD_TABLE cells. A table is complete only when its
    # TABLE row had no readError, every declared cell was read exactly once and
    # no TCELL/TABLECELLERR/duplicate/out-of-range row was left unexplained.
    # Missing cells stay "" in the rows x columns matrix but are tracked and
    # reported, so a missing/failed cell is never mistaken for a clean empty one.
    $finishedTables = New-Object System.Collections.Generic.List[object]
    $maxTableCells = 500000
    $maxTableSide = 100000
    foreach ($table in $tables) {
        $tableHandle = [string]$table.handle
        $tableRows = [int]$table.rows
        $tableCols = [int]$table.columns
        $declaredError = [string]$table.readError
        $issueCount = [int]$table._errorCount
        $totalCells = [long]$tableRows * [long]$tableCols
        $tooLarge = ($tableRows -gt $maxTableSide) -or ($tableCols -gt $maxTableSide) -or ($totalCells -gt $maxTableCells)
        if ($declaredError -ne '') {
            $tableReadErrors.Add(('handle ' + $tableHandle + ': ' + $declaredError))
        }
        $missingCount = 0
        $matrix = New-Object System.Collections.Generic.List[object]
        if ($tooLarge) {
            $issueCount += 1
            $tableReadErrors.Add(('handle ' + $tableHandle + ': declared rows/columns too large to materialize (' + $tableRows + ' x ' + $tableCols + ')'))
        } else {
            $firstMissingRow = -1
            $firstMissingCol = -1
            for ($rowIndex = 0; $rowIndex -lt $tableRows; $rowIndex++) {
                $rowValues = New-Object 'string[]' $tableCols
                for ($colIndex = 0; $colIndex -lt $tableCols; $colIndex++) {
                    $cellKey = ([string]$rowIndex) + ':' + ([string]$colIndex)
                    if ($table._cells.ContainsKey($cellKey)) {
                        $rowValues[$colIndex] = [string]$table._cells[$cellKey]
                    } else {
                        $rowValues[$colIndex] = ''
                        $missingCount += 1
                        if ($firstMissingRow -lt 0) { $firstMissingRow = $rowIndex; $firstMissingCol = $colIndex }
                        # A TABLECELLERR cell was already reported with its own
                        # message; every other absent cell gets a bounded detail.
                        if (-not $table._cellErrors.ContainsKey($cellKey)) {
                            if ($missingCount -le 5) {
                                $tableReadErrors.Add(('handle ' + $tableHandle + ' row ' + $rowIndex + ' col ' + $colIndex + ': missing TCELL'))
                            }
                        }
                    }
                }
                $matrix.Add($rowValues)
            }
            if ($missingCount -gt 0) {
                $tableReadErrors.Add(('handle ' + $tableHandle + ': missing ' + $missingCount + ' of ' + $totalCells + ' cells (first row ' + $firstMissingRow + ' col ' + $firstMissingCol + ')'))
            }
        }
        $isComplete = ($declaredError -eq '') -and ($issueCount -eq 0) -and ($missingCount -eq 0)
        $finalError = $declaredError
        if (-not $isComplete -and $finalError -eq '') {
            if ($tooLarge) {
                $finalError = 'declared rows/columns too large'
            } else {
                $reasons = New-Object System.Collections.Generic.List[string]
                if ($missingCount -gt 0) { $reasons.Add(('missing ' + $missingCount + ' of ' + $totalCells + ' cells')) }
                if ($issueCount -gt 0) { $reasons.Add(('' + $issueCount + ' cell read error(s)')) }
                if ($reasons.Count -gt 0) { $finalError = ($reasons -join '; ') }
            }
            if ($finalError -eq '') { $finalError = 'table readback incomplete' }
        }
        $finishedTables.Add([ordered]@{
            handle        = $tableHandle
            containerKind = [string]$table.containerKind
            containerName = [string]$table.containerName
            rows          = $tableRows
            columns       = $tableCols
            readError     = $finalError
            complete      = $isComplete
            cells         = $matrix.ToArray()
        })
    }
    $allTablesComplete = $true
    foreach ($finishedTable in $finishedTables) {
        if ($finishedTable.complete -ne $true) { $allTablesComplete = $false }
    }
    $tablesComplete = $allTablesComplete -and ($tableReadErrors.Count -eq 0) -and ($tableOrphanRows -eq 0)
    # Attach attribute instances to their owning INSERTs (handles are unique in
    # a drawing database, so one lookup table serves every section).
    foreach ($section in $sections) {
        foreach ($entity in $section.entities) {
            if ($entity.type -eq 'INSERT') {
                $handle = [string]$entity.handle
                if ($pendingAttributes.ContainsKey($handle)) {
                    $entity.attributes = $pendingAttributes[$handle].ToArray()
                } else {
                    $entity.attributes = @()
                }
            }
        }
    }
    return [ordered]@{
        sections      = $sections.ToArray()
        layers        = $layers.ToArray()
        dimStyles     = $dimStyles.ToArray()
        sectionErrors = $sectionErrors.ToArray()
        summary       = $summary
        entRows       = $entRows
        attrRows      = $attrRows
        pendingAttributes = $pendingAttributes
        tables        = $finishedTables.ToArray()
        tableReadErrors = $tableReadErrors.ToArray()
        tablesComplete = $tablesComplete
    }
}

function Op-DeliverReadback {
    param($App, $a)
    $clock = [System.Diagnostics.Stopwatch]::StartNew()
    $copyPathRaw = ''
    if ($null -ne $a.copyPath -and ([string]$a.copyPath).Trim()) { $copyPathRaw = ([string]$a.copyPath).Trim() }
    if (-not $copyPathRaw) { throw 'copyPath is required: the absolute path of the staged temporary copy' }
    $copyFull = [System.IO.Path]::GetFullPath($copyPathRaw)
    $tempRoot = [System.IO.Path]::GetFullPath($env:TEMP).TrimEnd('\', '/') + [System.IO.Path]::DirectorySeparatorChar
    if (-not $copyFull.StartsWith($tempRoot, [System.StringComparison]::OrdinalIgnoreCase)) {
        throw ('deliver readback only opens temporary copies under %TEMP%: ' + $copyFull)
    }
    $ext = [System.IO.Path]::GetExtension($copyFull).ToLowerInvariant()
    if ($ext -ne '.dwg' -and $ext -ne '.dxf') { throw ('deliver readback only accepts .dwg or .dxf copies: ' + $copyFull) }
    $copyDirName = [System.IO.Path]::GetFileName([System.IO.Path]::GetDirectoryName($copyFull))
    if (-not $copyDirName.StartsWith('dsh-cad-deliver-', [System.StringComparison]::OrdinalIgnoreCase)) {
        throw ('deliver readback only opens staged copies inside a dsh-cad-deliver-* folder: ' + $copyFull)
    }
    if (-not [System.IO.File]::Exists($copyFull)) { throw ('the temporary copy does not exist: ' + $copyFull) }
    $lispPath = Join-Path $PSScriptRoot 'deliver-readback.lsp'
    if (-not (Test-Path -LiteralPath $lispPath)) {
        throw ('deliver-readback.lsp is missing next to cad-worker.ps1: ' + $lispPath + ' (the plugin folder was moved or files were deleted; reinstall dsh-auto-cad)')
    }
    $openTimeoutMs = 25000
    $lispTimeoutMs = 30000
    if ($null -ne $a.openTimeoutMs) { $openTimeoutMs = [Math]::Max(1000, [Math]::Min(60000, [int]$a.openTimeoutMs)) }
    if ($null -ne $a.lispTimeoutMs) { $lispTimeoutMs = [Math]::Max(1000, [Math]::Min(60000, [int]$a.lispTimeoutMs)) }
    $rowLimit = 50000
    if ($null -ne $a.rowLimit) { $rowLimit = [Math]::Max(100, [Math]::Min(200000, [int]$a.rowLimit)) }
    # D7 safety: keep the readback dump inside this call's staged copy folder
    # (dsh-cad-deliver-*) instead of directly in %TEMP%. If the host watchdog
    # kills this worker mid-LISP, the host's stage-folder cleanup removes the
    # copy and the dump together; no dsh-cad-deliver-dump-*.txt is orphaned.
    $dumpPath = Join-Path ([System.IO.Path]::GetDirectoryName($copyFull)) ('dsh-cad-deliver-dump-' + [guid]::NewGuid().ToString('N').Substring(0, 8) + '.txt')

    $previous = $null
    $previousName = ''
    $previousPath = ''
    try { $previous = $App.ActiveDocument } catch { $previous = $null }
    if ($null -ne $previous) {
        try { $previousName = [string](Com -TimeoutMs 3000 -Block { $previous.Name }).Value } catch { $previousName = '' }
        try { $previousPath = [string](Com -TimeoutMs 3000 -Block { $previous.FullName }).Value } catch { $previousPath = '' }
    }
    $openedDoc = $null
    $openedByUs = $false
    $openAttempted = $false
    $lateClosed = $false
    $lateSweepMs = 0
    $closed = $false
    $closeError = ''
    $closeNote = ''
    $restoreError = ''
    $activeRestored = $false
    $activeAfter = ''
    $data = $null
    $failure = $null
    $timing = [ordered]@{}
    try {
        $before = @(Get-DeliverOpenDocuments -App $App)
        foreach ($entry in $before) {
            if ($entry.Path -and $entry.Path.Equals($copyFull, [System.StringComparison]::OrdinalIgnoreCase)) {
                throw ('refusing to read a temporary copy that is already open before this call: ' + $copyFull)
            }
        }
        $openClock = [System.Diagnostics.Stopwatch]::StartNew()
        $openError = ''
        $openAttempted = $true
        try {
            # ReadOnly=true: the staged copy is never writable through this handle.
            $null = Com -TimeoutMs $openTimeoutMs -Block { $App.Documents.Open($copyFull, $true) }
        } catch {
            $openError = [string]$_.Exception.Message
        }
        # Find the new document by its exact staged path (never by "whatever is
        # active"): this is the only document this op may later close.
        $found = $null
        while ($true) {
            $now = @(Get-DeliverOpenDocuments -App $App)
            foreach ($entry in $now) {
                if ($entry.Path -and $entry.Path.Equals($copyFull, [System.StringComparison]::OrdinalIgnoreCase)) { $found = $entry; break }
            }
            if ($null -ne $found) { break }
            if ($openError -and $openClock.ElapsedMilliseconds -ge 1200) { break }
            if ($openClock.ElapsedMilliseconds -ge $openTimeoutMs -or (-not $openError -and $openClock.ElapsedMilliseconds -ge ($openTimeoutMs + 5000))) { break }
            Start-Sleep -Milliseconds 150
        }
        $timing.openMs = [int]$openClock.ElapsedMilliseconds
        if ($null -eq $found) {
            if ($openError) { throw ('AutoCAD could not open the temporary copy: ' + $openError) }
            throw ('AutoCAD did not open the temporary copy within ' + [int]($openTimeoutMs / 1000) + ' s (the file may be corrupt, locked, or a dialog is open)')
        }
        $openedDoc = $found.Document
        $openedFull = ''
        try { $openedFull = [string](Com -TimeoutMs 5000 -Block { $openedDoc.FullName }).Value } catch { $openedFull = '' }
        if (-not $openedFull -or -not $openedFull.Equals($copyFull, [System.StringComparison]::OrdinalIgnoreCase)) {
            throw ('AutoCAD opened an unexpected document instead of the temporary copy (got "' + $openedFull + '")')
        }
        $openedByUs = $true
        $null = Wait-ModelSpace -Document $openedDoc -TimeoutMs 5000

        # Header system variables via the opened document (works whether or not
        # it is the active document; read only).
        $variables = [ordered]@{}
        $variablesMissing = New-Object System.Collections.Generic.List[string]
        foreach ($name in @('INSUNITS', 'MEASUREMENT', 'DIMSCALE', 'DIMASSOC', 'DIMSTYLE', 'TEXTSTYLE', 'CLAYER', 'CELWEIGHT', 'LTSCALE', 'TEXTSIZE', 'LWDISPLAY', 'PSLTSCALE', 'MSLTSCALE', 'EXTMIN', 'EXTMAX', 'LIMMIN', 'LIMMAX', 'INSBASE', 'DWGCODEPAGE', 'ACADVER', 'LUNITS', 'LUPREC')) {
            try {
                $v = (Com -TimeoutMs 5000 -Block { $openedDoc.GetVariable($name) }).Value
                $variables[$name] = $v
            } catch {
                $variablesMissing.Add($name)
            }
        }
        $timing.variablesMs = [int]$clock.ElapsedMilliseconds

        # Read-only entity/tables dump through your own LISP program resolved by
        # FullName inside the LISP (no global selection set, so it does not
        # depend on which document is active).
        $body = [System.IO.File]::ReadAllText($lispPath, [System.Text.Encoding]::ASCII)
        $safeOut = $dumpPath.Replace('\', '/').Replace('"', '\"')
        $docName = $openedFull.Replace('\', '/').Replace('"', '\"')
        $prelude = '(setq dsh-rb-out "' + $safeOut + '" dsh-rb-docname "' + $docName + '" dsh-rb-row-limit ' + [string]$rowLimit + ')' + [string][char]10
        $invoke = Invoke-LispCode -Document $openedDoc -Code ($prelude + $body) -TimeoutMs $lispTimeoutMs
        $timing.lispMs = $invoke.elapsedMs
        if (-not (Test-Path -LiteralPath $dumpPath)) { throw 'deliver-readback.lsp did not write its dump file' }

        $parseClock = [System.Diagnostics.Stopwatch]::StartNew()
        $dump = ConvertFrom-DeliverReadbackDump -Path $dumpPath
        $timing.parseMs = [int]$parseClock.ElapsedMilliseconds

        # Text styles: reuse the same font-search helpers cad_fonts uses so the
        # facts carry the resolved primary/big font facts per style.
        $fontSearch = Get-FontSearchInfo -Document $openedDoc
        $textStyles = New-Object System.Collections.Generic.List[object]
        $styleCollection = (Com -TimeoutMs 5000 -Block { $openedDoc.TextStyles }).Value
        $styleCount = [int](Com -TimeoutMs 5000 -Block { $styleCollection.Count }).Value
        for ($i = 0; $i -lt $styleCount; $i++) {
            $style = (Com -TimeoutMs 5000 -Block { $styleCollection.Item($i) }).Value
            $styleName = ''
            $fontFile = ''
            $bigFontFile = ''
            $styleHandle = ''
            $styleFlags = $null
            try { $styleName = [string](Com -TimeoutMs 3000 -Block { $style.Name }).Value } catch { }
            try { $fontFile = [string](Com -TimeoutMs 3000 -Block { $style.FontFile }).Value } catch { }
            try { $bigFontFile = [string](Com -TimeoutMs 3000 -Block { $style.BigFontFile }).Value } catch { }
            try { $styleHandle = [string](Com -TimeoutMs 3000 -Block { $style.Handle }).Value } catch { }
            try { $styleFlags = [int](Com -TimeoutMs 3000 -Block { $style.TextGenerationFlag }).Value } catch { }
            $fontPath = Find-FontPath -FontFile $fontFile -Search $fontSearch
            $bigPath = ''
            if ($bigFontFile.Trim()) { $bigPath = Find-FontPath -FontFile $bigFontFile -Search $fontSearch }
            $missingFiles = New-Object System.Collections.Generic.List[string]
            if (-not $fontPath) { $missingFiles.Add($fontFile) }
            if ($bigFontFile.Trim() -and -not $bigPath) { $missingFiles.Add($bigFontFile) }
            $textStyles.Add([ordered]@{
                name         = $styleName
                handle       = $styleHandle
                fontFile     = $fontFile
                fontKind     = (Get-FontKind -FontFile $fontFile -ResolvedPath $fontPath)
                fontPath     = $fontPath
                bigFontFile  = $bigFontFile
                bigFontPath  = $bigPath
                flags        = $styleFlags
                missing      = ($missingFiles.Count -gt 0)
                missingFiles = $missingFiles.ToArray()
            })
        }

        # Layout metadata (all layouts) and merge with the LISP sections by name.
        $layoutMetaList = New-Object System.Collections.Generic.List[object]
        $layoutMetaError = ''
        try {
            $layoutCollection = (Com -TimeoutMs 5000 -Block { $openedDoc.Layouts }).Value
            $layoutCount = [int](Com -TimeoutMs 5000 -Block { $layoutCollection.Count }).Value
            for ($i = 0; $i -lt $layoutCount; $i++) {
                $lay = (Com -TimeoutMs 5000 -Block { $layoutCollection.Item($i) }).Value
                $meta = [ordered]@{ name = ''; tabOrder = $null; blockName = ''; blockHandle = ''; media = ''; configName = ''; paperUnits = $null; plotRotation = $null; plotType = $null; plotWithLineweights = $null; plotWithPlotStyles = $null; styleSheet = ''; scaleLineweights = $null; useStandardScale = $null; standardScale = $null }
                try { $meta.name = [string](Com -TimeoutMs 3000 -Block { $lay.Name }).Value } catch { }
                try { $meta.tabOrder = [int](Com -TimeoutMs 3000 -Block { $lay.TabOrder }).Value } catch { }
                try { $meta.media = [string](Com -TimeoutMs 3000 -Block { $lay.CanonicalMediaName }).Value } catch { }
                try { $meta.configName = [string](Com -TimeoutMs 3000 -Block { $lay.ConfigName }).Value } catch { }
                try { $meta.paperUnits = [int](Com -TimeoutMs 3000 -Block { $lay.PaperUnits }).Value } catch { }
                try { $meta.plotRotation = [int](Com -TimeoutMs 3000 -Block { $lay.PlotRotation }).Value } catch { }
                try { $meta.plotType = [int](Com -TimeoutMs 3000 -Block { $lay.PlotType }).Value } catch { }
                try { $meta.plotWithLineweights = [bool](Com -TimeoutMs 3000 -Block { $lay.PlotWithLineweights }).Value } catch { }
                try { $meta.plotWithPlotStyles = [bool](Com -TimeoutMs 3000 -Block { $lay.PlotWithPlotStyles }).Value } catch { }
                try { $meta.styleSheet = [string](Com -TimeoutMs 3000 -Block { $lay.StyleSheet }).Value } catch { }
                try { $meta.scaleLineweights = [bool](Com -TimeoutMs 3000 -Block { $lay.ScaleLineweights }).Value } catch { }
                try { $meta.useStandardScale = [bool](Com -TimeoutMs 3000 -Block { $lay.UseStandardScale }).Value } catch { }
                try { $meta.standardScale = [int](Com -TimeoutMs 3000 -Block { $lay.StandardScale }).Value } catch { }
                try {
                    $block = (Com -TimeoutMs 3000 -Block { $lay.Block }).Value
                    $meta.blockName = [string](Com -TimeoutMs 3000 -Block { $block.Name }).Value
                    $meta.blockHandle = [string](Com -TimeoutMs 3000 -Block { $block.Handle }).Value
                } catch { }
                $layoutMetaList.Add($meta)
            }
        } catch {
            $layoutMetaError = [string]$_.Exception.Message
        }
        $layoutMetaByName = @{}
        foreach ($meta in $layoutMetaList) { if ($meta.name) { $layoutMetaByName[$meta.name] = $meta } }
        $layoutSections = @($dump.sections | Where-Object { $_.kind -eq 'layout' })
        $modelSections = @($dump.sections | Where-Object { $_.kind -eq 'model' })
        $blockSections = @($dump.sections | Where-Object { $_.kind -eq 'block' })
        if ($modelSections.Count -ne 1) { throw ('the deliver readback dump must contain exactly one model space section (got ' + $modelSections.Count + ')') }
        $comLayoutsOk = ($layoutMetaError -eq '' -and $layoutMetaList.Count -gt 0)
        $coverageOk = $true
        $coverageNotes = New-Object System.Collections.Generic.List[string]
        if ($comLayoutsOk) {
            $expectedPaper = @($layoutMetaList | Where-Object { $_.name -and $_.name -ne 'Model' })
            if ($expectedPaper.Count -ne $layoutSections.Count) {
                $coverageOk = $false
                $coverageNotes.Add('paper layout count mismatch: COM ' + $expectedPaper.Count + ', dump ' + $layoutSections.Count)
            }
            foreach ($meta in $expectedPaper) {
                $hit = @($layoutSections | Where-Object { $_.name -eq $meta.name })
                if ($hit.Count -ne 1) { $coverageOk = $false; $coverageNotes.Add('layout not covered by dump: ' + $meta.name) }
            }
            $modelMeta = @($layoutMetaList | Where-Object { $_.name -eq 'Model' })
            if ($modelMeta.Count -ne 1) { $coverageOk = $false; $coverageNotes.Add('model layout metadata missing') }
        } else {
            $coverageOk = $false
            if ($layoutMetaError) { $coverageNotes.Add('layout metadata: ' + $layoutMetaError) } else { $coverageNotes.Add('layout metadata is empty') }
        }

        $layouts = New-Object System.Collections.Generic.List[object]
        # Model first, then paper layouts in COM tab order when available;
        # otherwise use the dump order.
        $orderedNames = New-Object System.Collections.Generic.List[string]
        if ($comLayoutsOk) {
            foreach ($meta in @($layoutMetaList | Sort-Object { if ($null -ne $_.tabOrder) { [int]$_.tabOrder } else { 9999 } })) {
                if ($meta.name -and -not $orderedNames.Contains($meta.name)) { $orderedNames.Add($meta.name) }
            }
        }
        foreach ($s in @($modelSections + $layoutSections)) {
            if (-not $orderedNames.Contains([string]$s.name)) { $orderedNames.Add([string]$s.name) }
        }
        foreach ($layoutName in $orderedNames) {
            $section = $null
            if ($layoutName -eq 'Model') { $section = $modelSections[0] } else { $section = @($layoutSections | Where-Object { $_.name -eq $layoutName })[0] }
            if ($null -eq $section) { continue }
            $meta = $layoutMetaByName[$layoutName]
            $row = [ordered]@{
                name          = [string]$layoutName
                isModel       = ($layoutName -eq 'Model')
                kind          = [string]$section.kind
                blockHandle   = [string]$section.handle
                declaredCount = $section.declaredCount
                rowCount      = [int]$section.rowCount
                entities      = $section.entities.ToArray()
            }
            if ($null -ne $meta) {
                $row.blockName = $meta.blockName
                $row.tabOrder = $meta.tabOrder
                $row.media = $meta.media
                $row.configName = $meta.configName
                $row.paperUnits = $meta.paperUnits
                $row.plotRotation = $meta.plotRotation
                $row.plotType = $meta.plotType
                $row.plotWithLineweights = $meta.plotWithLineweights
                $row.plotWithPlotStyles = $meta.plotWithPlotStyles
                $row.styleSheet = $meta.styleSheet
                $row.scaleLineweights = $meta.scaleLineweights
                $row.useStandardScale = $meta.useStandardScale
                $row.standardScale = $meta.standardScale
            }
            $layouts.Add($row)
        }
        $blocks = New-Object System.Collections.Generic.List[object]
        foreach ($section in $blockSections) {
            $name = [string]$section.name
            $blocks.Add([ordered]@{
                name          = $name
                handle        = [string]$section.handle
                isAnonymous   = ($name.StartsWith('*'))
                declaredCount = $section.declaredCount
                rowCount      = [int]$section.rowCount
                entities      = $section.entities.ToArray()
            })
        }

        # Completeness: declared Count vs ENT rows written, skipped rows,
        # truncation, section errors and layout coverage all must be clean.
        $rowMismatches = New-Object System.Collections.Generic.List[string]
        foreach ($section in $dump.sections) {
            if ($null -ne $section.declaredCount) {
                if ([int]$section.declaredCount -ne [int]$section.rowCount) {
                    $rowMismatches.Add(([string]$section.kind + ':' + [string]$section.name + ' declared ' + [int]$section.declaredCount + ' rows ' + [int]$section.rowCount))
                }
            }
        }
        # G3.5: a table read error, missing cell or truncated table also makes
        # the whole readback incomplete (D5 then stays unknown rather than pass).
        $complete = ($dump.sectionErrors.Count -eq 0) -and ($dump.summary.truncated -ne $true) -and ([int]$dump.summary.skipped -eq 0) -and ($rowMismatches.Count -eq 0) -and $coverageOk -and ($dump.tablesComplete -eq $true)

        # Small aggregate counters for the host checks.
        $counts = [ordered]@{
            modelEntities  = [int]$modelSections[0].rowCount
            paperEntities  = 0
            blockDefinitions = $blockSections.Count
            blockEntities  = 0
            attributes     = [int]$dump.summary.attrCount
            dimensions     = 0
            modelDimensions = 0
            paperDimensions = 0
            blockDimensions = 0
            texts          = 0
            tables         = @($dump.tables).Count
        }
        foreach ($section in $dump.sections) {
            foreach ($entity in $section.entities) {
                if ($entity.type -eq 'DIMENSION') {
                    $counts.dimensions = [int]$counts.dimensions + 1
                    if ($section.kind -eq 'model') { $counts.modelDimensions = [int]$counts.modelDimensions + 1 }
                    elseif ($section.kind -eq 'layout') { $counts.paperDimensions = [int]$counts.paperDimensions + 1 }
                    else { $counts.blockDimensions = [int]$counts.blockDimensions + 1 }
                }
                if ($entity.type -eq 'TEXT' -or $entity.type -eq 'MTEXT') { $counts.texts = [int]$counts.texts + 1 }
            }
            if ($section.kind -eq 'layout') { $counts.paperEntities = [int]$counts.paperEntities + [int]$section.rowCount }
            if ($section.kind -eq 'block') { $counts.blockEntities = [int]$counts.blockEntities + [int]$section.rowCount }
        }

        $data = [ordered]@{
            schema            = 'deliver-readback-1'
            format            = $ext.TrimStart('.')
            variables         = $variables
            variablesMissing  = $variablesMissing.ToArray()
            layouts           = $layouts.ToArray()
            blocks            = $blocks.ToArray()
            layers            = $dump.layers
            textStyles        = $textStyles.ToArray()
            dimStyles         = $dump.dimStyles
            summary           = $dump.summary
            counts            = $counts
            complete          = $complete
            coverageNotes     = $coverageNotes.ToArray()
            sectionErrors     = $dump.sectionErrors
            rowMismatches     = $rowMismatches.ToArray()
            layoutMetaError   = $layoutMetaError
            tables            = @($dump.tables)
            tableReadErrors   = @($dump.tableReadErrors)
        }
    } catch {
        $failure = $_
    } finally {
        # Close ONLY the document opened by this call. It is the one whose
        # FullName equals the staged copy path (unique random folder). Close(false)
        # discards any in-memory state: nothing is saved.
        if ($openedByUs -and $null -ne $openedDoc) {
            $closeClock = [System.Diagnostics.Stopwatch]::StartNew()
            try {
                $target = $null
                $now = @(Get-DeliverOpenDocuments -App $App)
                foreach ($entry in $now) {
                    if ($entry.Path -and $entry.Path.Equals($copyFull, [System.StringComparison]::OrdinalIgnoreCase)) { $target = $entry.Document; break }
                }
                if ($null -eq $target) {
                    $closed = $true
                    $closeNote = 'already-closed'
                } else {
                    $null = (Com -TimeoutMs 20000 -Block { $target.Close($false) }).Value
                    # Verify with bounded retries: the collection can still list
                    # the closing document for a moment, and a transient read
                    # failure must not turn a successful Close(false) into an
                    # unconfirmed cleanup.
                    $verifyError = ''
                    for ($attempt = 0; $attempt -lt 8; $attempt++) {
                        Start-Sleep -Milliseconds (120 + 80 * $attempt)
                        try {
                            $afterClose = @(Get-DeliverOpenDocuments -App $App)
                            $still = $null
                            foreach ($entry in $afterClose) {
                                if ($entry.Path -and $entry.Path.Equals($copyFull, [System.StringComparison]::OrdinalIgnoreCase)) { $still = $entry }
                            }
                            if ($null -eq $still) { $closed = $true; $verifyError = ''; break }
                            $verifyError = 'the temporary drawing is still listed after Close(false)'
                        } catch {
                            $verifyError = ('could not verify the close: ' + [string]$_.Exception.Message)
                        }
                    }
                    if (-not $closed -and $verifyError) { $closeError = $verifyError }
                }
            } catch {
                $where = ''
                try { $where = ' (worker line ' + [string]$_.InvocationInfo.ScriptLineNumber + ': ' + ([string]$_.InvocationInfo.Line).Trim() + ')' } catch { }
                $closeError = [string]$_.Exception.Message + $where
            }
            $timing.closeMs = [int]$closeClock.ElapsedMilliseconds
        } elseif ($openAttempted -and ($openError -or $null -eq $found)) {
            # H6-M-01: Open may report a transient COM error (or finish late)
            # while AutoCAD still opens the exact staged copy after the short
            # wait above. Sweep for that exact GUID stage path only, before the
            # previously active document is restored, so a late read-only ghost
            # cannot outlive this call or steal focus afterwards.
            $lateClock = [System.Diagnostics.Stopwatch]::StartNew()
            $lateDeadlineMs = 4000
            $lateTarget = $null
            try {
                while ($true) {
                    $lateSnapshot = @(Get-DeliverOpenDocuments -App $App)
                    foreach ($lateEntry in $lateSnapshot) {
                        if ($lateEntry.Path -and $lateEntry.Path.Equals($copyFull, [System.StringComparison]::OrdinalIgnoreCase)) {
                            $lateTarget = $lateEntry.Document
                            break
                        }
                    }
                    if ($null -ne $lateTarget) { break }
                    if ($lateClock.ElapsedMilliseconds -ge $lateDeadlineMs) { break }
                    Start-Sleep -Milliseconds 150
                }
                if ($null -ne $lateTarget) {
                    $lateFull = ''
                    try { $lateFull = [string](Com -TimeoutMs 5000 -Block { $lateTarget.FullName }).Value } catch { $lateFull = '' }
                    if (-not $lateFull -or -not $lateFull.Equals($copyFull, [System.StringComparison]::OrdinalIgnoreCase)) {
                        $closeError = 'late document path could not be confirmed; refusing to close it'
                    } else {
                        $null = (Com -TimeoutMs 20000 -Block { $lateTarget.Close($false) }).Value
                        $lateVerifyError = ''
                        for ($lateAttempt = 0; $lateAttempt -lt 10; $lateAttempt++) {
                            Start-Sleep -Milliseconds (120 + 80 * $lateAttempt)
                            try {
                                $lateAfter = @(Get-DeliverOpenDocuments -App $App)
                                $lateStill = $null
                                foreach ($lateEntry in $lateAfter) {
                                    if ($lateEntry.Path -and $lateEntry.Path.Equals($copyFull, [System.StringComparison]::OrdinalIgnoreCase)) {
                                        $lateStill = $lateEntry
                                        break
                                    }
                                }
                                if ($null -eq $lateStill) {
                                    $lateClosed = $true
                                    $lateVerifyError = ''
                                    break
                                }
                                $lateVerifyError = 'the late temporary drawing is still listed after Close(false)'
                            } catch {
                                $lateVerifyError = ('could not verify the late close: ' + [string]$_.Exception.Message)
                            }
                        }
                        if (-not $lateClosed) {
                            if ($lateVerifyError) { $closeError = $lateVerifyError } else { $closeError = 'the late temporary drawing could not be closed' }
                        }
                    }
                }
            } catch {
                $closeError = [string]$_.Exception.Message
            }
            $lateSweepMs = [int]$lateClock.ElapsedMilliseconds
            if ($lateClosed) {
                $closed = $true
                $closeNote = 'late-open-cleaned'
            } elseif ($closeError) {
                $closed = $false
            } else {
                $closed = $true
                $closeNote = 'not-opened'
            }
        } else {
            $closed = $true
            $closeNote = 'not-opened'
        }
        $timing.lateSweepMs = [int]$lateSweepMs
        # Always put the previously active drawing back (also when no document
        # was opened, e.g. open failed with a dialog). No other document is
        # activated or closed here.
        if ($null -ne $previous) {
            try {
                $activeNow = Get-ActiveDrawingName -App $App
                if ($activeNow -ne $previousName) {
                    $null = Com -TimeoutMs 5000 -Block { $App.ActiveDocument = $previous }
                    Start-Sleep -Milliseconds 200
                }
                $activeAfter = Get-ActiveDrawingName -App $App
                if ($activeAfter -and $previousName -and $activeAfter -eq $previousName) { $activeRestored = $true }
                elseif ($activeAfter -and $previousPath -and $activeAfter -eq $previousPath) { $activeRestored = $true }
                if (-not $activeRestored) {
                    Start-Sleep -Milliseconds 300
                    $activeAfter = Get-ActiveDrawingName -App $App
                    if ($activeAfter -and $previousName -and $activeAfter -eq $previousName) { $activeRestored = $true }
                }
                if (-not $activeRestored) { $restoreError = 'the previously active drawing could not be confirmed as active again (previous=' + $previousName + ', active=' + $activeAfter + ')' }
            } catch {
                $restoreError = [string]$_.Exception.Message
            }
        } else {
            $activeRestored = $true
            $activeAfter = Get-ActiveDrawingName -App $App
        }
        if ($closeError) { Warn ('deliver readback could not close the temporary drawing cleanly: ' + $closeError) }
        if ($restoreError) { Warn ('deliver readback could not restore the previously active drawing: ' + $restoreError) }
        if (Test-Path -LiteralPath $dumpPath) { Remove-Item -LiteralPath $dumpPath -Force -ErrorAction SilentlyContinue }
        $timing.totalMs = [int]$clock.ElapsedMilliseconds
    }
    if ($null -ne $failure) { throw $failure }
    $data.cleanup = [ordered]@{
        openedByUs     = $openedByUs
        closed         = $closed
        closeNote      = $closeNote
        closeError     = $closeError
        lateOpenCleaned = $lateClosed
        lateSweepMs    = [int]$lateSweepMs
        activeRestored = $activeRestored
        previousActive = $previousName
        activeAfter    = $activeAfter
        restoreError   = $restoreError
    }
    $data.timings = $timing
    return $data
}

# --------------------------------------------------------------------- driver
function Invoke-CadRequest {
    param($request)
    try {
        $op = [string]$request.op
        $script:CurrentOp = $op
        $script:PreviewErrorDetails = $null
        $a = $request.args
        if ($null -eq $a) { $a = [pscustomobject]@{} }
        # K1: derive the per-session state paths and take the cross-process lock
        # before anything reads/writes %TEMP% state or touches AutoCAD.
        Set-CadSessionState -Request $request
        Enter-AcadLock
        # Any write op invalidates the entity dump cache up front; read-only ops
        # keep it warm across consecutive calls.
        if ($script:ReadOnlyOps -notcontains $op) { Clear-EntityDumpCache }

    $progId = [string]$a.progId
    $progIds = @(Get-ProgIdCandidates $progId)
    $app = Get-AcadApp -ProgIds $progIds -TimeoutMs 2500
    # 'abort' is the emergency recovery path: every pre-flight COM write below
    # (SECURELOAD restore, variable/plot journals) would be rejected by a parked
    # AutoCAD and only delay the Esc that is the point of that op.
    if ($null -ne $app -and $op -ne 'abort') { Restore-SecureLoadJournal -App $app }
    if ($op -eq 'recover') {
        if ($null -eq $app) {
            # The attach failed; when an AutoCAD process exists, pressing Esc is
            # the only recovery left. It used to be reported as "not running".
            $probe = $null
            try { $probe = Op-Environment } catch { }
            $failure = Get-AcadAttachFailure -Probe $probe
            if (-not [bool]$failure.running) { throw 'AutoCAD is not running, so there is nothing to recover.' }
            $esc = Invoke-AcadEsc -Presses 2 -Enter
            $attachedAfterEsc = $false
            if ($esc.attempted) {
                Start-Sleep -Milliseconds 800
                $app = Get-AcadApp -ProgIds $progIds -TimeoutMs 6000
                if ($null -ne $app) { $attachedAfterEsc = $true }
            }
            if ($null -ne $app) {
                Restore-SecureLoadJournal -App $app
                $recovered = Op-Recover -App $app
                $recovered['attachedAfterEsc'] = $attachedAfterEsc
                return [ordered]@{ ok = $true; data = $recovered; warnings = $script:Warnings.ToArray() }
            }
            $failureNow = Get-AcadAttachFailure -Probe $probe
            $attachError = ([string]$failureNow.hresult + ' ' + [string]$failureNow.lastError).Trim()
            # Say it at the payload level too: a recover that did not recover must
            # not look like a successful call (P4 review M4).
            Warn ('AutoCAD is running but still not accepting automation after Esc/Enter; nothing was recovered. ' + (Get-AcadAttachFailureMessage -Failure $failureNow))
            return [ordered]@{
                ok    = $true
                data  = [ordered]@{
                    recovered      = $false
                    needed         = $true
                    processRunning = $true
                    focus          = $esc
                    attachError    = $attachError
                    hint           = (Get-AcadAttachFailureMessage -Failure $failureNow)
                }
                warnings = $script:Warnings.ToArray()
            }
        }
        $recovered = Op-Recover -App $app
        return [ordered]@{ ok = $true; data = $recovered; warnings = $script:Warnings.ToArray() }
    }
    if ($op -eq 'connect') {
        $visible = $true
        if ($null -ne $a.visible) { $visible = ConvertTo-BoolStrict -Value $a.visible -Label 'visible' }
        $timeoutSeconds = 180
        if ($null -ne $a.timeoutSeconds) { $timeoutSeconds = ConvertTo-IntStrict -Value $a.timeoutSeconds -Label 'timeoutSeconds' -Min 1 -Max 3600 }
        $recover = $false
        if ($null -ne $a.recover) { $recover = ConvertTo-BoolStrict -Value $a.recover -Label 'recover' }
        $startValue = $false
        if ($null -ne $a.start) { $startValue = ConvertTo-BoolStrict -Value $a.start -Label 'start' }
        # v0.45.1 B2: the recovery verdict is data, not a flag. Capture it before
        # connecting (Connect-Acad also creates a drawing when none is open, which
        # would erase the evidence of what recover found).
        $recovery = $null
        if ($recover -and $null -ne $app) { $recovery = Op-Recover -App $app }
        # Starting by ProgID is pointless when nothing is installed: say so instead
        # of waiting out the start timeout.
        if ($null -eq $app -and $startValue -and -not [string]$a.acadPath) {
            $probe = $null
            try { $probe = Op-Environment } catch { }
            if ($null -ne $probe -and -not $probe.autocad.installed) {
                throw 'AutoCAD is not installed: the registry has neither an install record nor an AutoCAD.Application ProgID. Install AutoCAD 2026 or 2027 first, or pass acadPath with the full path to acad.exe.'
            }
        }
        $connected = Connect-Acad -Start $startValue -Visible $visible -AcadPath ([string]$a.acadPath) -ProgId $progId -TimeoutMs ($timeoutSeconds * 1000)
        # Restore pending values before reading status, so variables shows the truth.
        $journalResult = Restore-Journal -App $connected.App
        if ($null -ne $journalResult -and -not $journalResult.skipped -and $journalResult.restored.Count -gt 0) {
            Warn ('restored system variables from an aborted call: ' + ($journalResult.restored -join ', '))
        }
        $plotJournalResult = Restore-PlotVarJournal -App $connected.App
        if ($null -ne $plotJournalResult) {
            if ($plotJournalResult.failed.Count -gt 0) { Warn ('pending plot settings were not restored: ' + ($plotJournalResult.failed -join ', ')) }
            elseif ($plotJournalResult.restored.Count -gt 0) { Warn ('restored plot settings from an aborted call: ' + ($plotJournalResult.restored -join ', ')) }
        }
        $status = Op-Status $connected.App
        $status.started = $connected.Started
        if ($recover) {
            if ($null -ne $recovery) {
                # Flat fields on the status object: the caller (cad_connect) reads
                # them without reaching into a nested recovery block.
                $status.recovered = [bool]$recovery.recovered
                foreach ($key in @('needed', 'cmdActive', 'before', 'preOp', 'baselineSource', 'after', 'delta', 'attempts', 'documentDirty', 'countsCompared', 'documentVisible', 'noDocumentObserved', 'interruptedCallPending', 'elapsedMs', 'note', 'hint')) {
                    if ($recovery.Contains($key)) { $status[$key] = $recovery[$key] }
                }
            } else {
                # recover was asked for while AutoCAD was not attachable: nothing
                # was parked, so this call's job is the attach/start itself. No
                # counter comparison happened - say that instead of claiming the
                # drawing is clean.
                $status.recovered = $true
                $status.needed = $false
                $status.attempts = @()
                $status.documentDirty = $null
                $status.countsCompared = $false
                $status.attachOnly = $true
                $status.note = 'AutoCAD was not accepting automation before this call, so there was no prompt to clear; the attach/start is the recovery result and no counter comparison was possible.'
            }
        }
        # v0.45.1 B4.2: the same end-of-call active drawing the other ops report.
        $connectedActive = Get-ActiveDrawingName -App $connected.App
        if ($connectedActive) { $status.activeDrawing = $connectedActive }
        return [ordered]@{ ok = $true; data = $status; warnings = $script:Warnings.ToArray() }
    }
    if ($op -eq 'status') {
        # Status doubles as the health check, so it answers even with no AutoCAD.
        $clock = [System.Diagnostics.Stopwatch]::StartNew()
        $environment = $null
        try { $environment = Op-Environment } catch { }
        $environmentMs = $clock.ElapsedMilliseconds
        $clock.Restart()
        if ($null -eq $app) {
            $statusData = [ordered]@{ connected = $false; environment = $environment }
            $failure = Get-AcadAttachFailure -Probe $environment
            if ([bool]$failure.running) {
                # An open-but-unreachable AutoCAD must not look like a closed one:
                # report why the attach failed instead of only connected=false.
                $statusData.attachFailure = [ordered]@{
                    hresult   = [string]$failure.hresult
                    category  = [string]$failure.category
                    error     = [string]$failure.lastError
                    processId = [int]$failure.processId
                }
                Warn ('AutoCAD is running but is not accepting automation calls: ' + (Get-AcadAttachFailureMessage -Failure $failure))
            }
            return [ordered]@{
                    ok       = $true
                    data     = $statusData
                    warnings = $script:Warnings.ToArray()
                }
        }
        $status = Op-Status $app
        $status.timings = [ordered]@{ environmentMs = $environmentMs; statusMs = $clock.ElapsedMilliseconds }
        $status.environment = $environment
        # v0.45.1 B4.2: report the drawing that is active now (absent when none).
        $statusActive = Get-ActiveDrawingName -App $app
        if ($statusActive) { $status.activeDrawing = $statusActive }
        return [ordered]@{ ok = $true; data = $status; warnings = $script:Warnings.ToArray() }
    }
    if ($null -eq $app) {
        # v0.45.1 B2: 'abort' is the emergency path. When COM cannot even attach
        # (AutoCAD running but rejecting automation), pressing Esc in its window is
        # the only thing left - the same fallback the recover op already had.
        if ($op -eq 'abort') {
            $escFallback = Invoke-AcadEsc -Presses 2 -Enter
            $failure = Get-AcadAttachFailure
            if (-not [bool]$failure.running) { throw 'AutoCAD is not running, so there is nothing to abort.' }
            return [ordered]@{
                ok    = $true
                data  = [ordered]@{
                    cmdactive      = $null
                    needed         = $true
                    attempted      = [bool]$escFallback.attempted
                    attachFailed   = $true
                    document       = ''
                    lastPrompt     = ''
                    entities       = $null
                    blocks         = $null
                    dialog         = $false
                    dialogClosed   = 0
                    dialogStillOpen = $false
                    elapsedMs      = 0
                    focus          = $escFallback
                    hint           = 'AutoCAD is running but refuses automation calls (attach failed); pressed Esc through its window instead. Close any dialog or press Esc manually, then retry with cad_connect {recover:true}. ' + (Get-AcadAttachFailureMessage -Failure $failure)
                }
                warnings = $script:Warnings.ToArray()
            }
        }
        $probe = $null
        try { $probe = Op-Environment } catch { }
        if ($null -ne $probe -and -not $probe.autocad.installed) {
            throw 'AutoCAD is not installed: no AutoCAD registry entry and no AutoCAD.Application ProgID. Install AutoCAD 2026 or 2027 first, or point cad_connect at acad.exe with acadPath. Call cad_status for the full environment report.'
        }
        $failure = Get-AcadAttachFailure -Probe $probe
        if ([bool]$failure.running) {
            # AutoCAD is open but cannot be automated right now. Saying "not
            # running" here (and suggesting start=true) used to send the user into
            # starting a second instance.
            throw (Get-AcadAttachFailureMessage -Failure $failure)
        }
        throw 'AutoCAD is installed but not running: call cad_connect with start=true to launch it (about 20-40 s), or open AutoCAD manually and retry. Call cad_status for the full environment report.'
    }
    # A host watchdog writes a marker when it has to kill a call; the drawing is
    # probably parked at a prompt. Press Esc once before doing anything else.
    # 'abort' is exempt: it is the recovery primitive itself and must run even
    # when the automatic path would give up.
    if ($op -notin @('status', 'connect', 'recover', 'abort') -and (Test-RecoverMarker)) {
        $recovery = Invoke-AutoRecovery -App $app
        if ($null -ne $recovery) {
            if (-not $recovery.recovered) {
                throw ('an earlier call was aborted while AutoCAD was busy, and automatic Esc recovery failed. ' + $recovery.hint)
            }
            $script:AutoRecovered = $true
            if ($recovery.attempted) {
                Warn 'an earlier call was aborted while AutoCAD was busy; pressed Esc automatically and recovered (CMDACTIVE=0).'
            } elseif (-not $recovery.stale) {
                Warn 'recover marker cleared: AutoCAD was already idle.'
            }
            # A stale marker was already reported (with its reason) by Invoke-AutoRecovery.
        }
    }
    # 'abort' jumps the usual pre-flight (variable/plot journals): those are COM
    # writes that a parked AutoCAD rejects, and they would delay the Esc that is
    # the whole point of this op.
    if ($op -ne 'abort') {
        # A previous aborted call may have left system variables changed.
        $journalResult = Restore-Journal -App $app
        if ($null -ne $journalResult) {
            if ($journalResult.skipped) { Warn ('pending system variables were not restored: ' + $journalResult.reason) }
            elseif ($journalResult.restored.Count -gt 0) { Warn ('restored system variables from an aborted call: ' + ($journalResult.restored -join ', ')) }
        }
        # An aborted plot may have left FILEDIA/BACKGROUNDPLOT at 0 (plot prompts
        # would then no longer open dialogs, printing would stay synchronous).
        $plotJournalResult = Restore-PlotVarJournal -App $app
        if ($null -ne $plotJournalResult) {
            if ($plotJournalResult.failed.Count -gt 0) { Warn ('pending plot settings were not restored: ' + ($plotJournalResult.failed -join ', ')) }
            elseif ($plotJournalResult.restored.Count -gt 0) { Warn ('restored plot settings from an aborted call: ' + ($plotJournalResult.restored -join ', ')) }
        }
    }
    # Optional per-call drawing routing: activate the requested open drawing,
    # run the operation against it, then restore the previously active drawing.
    $route = $null
    $drawingArg = [string]$a.drawing
    # v0.45.1 B4.1: 'frame' and 'plot_style' join the existing routable ops. The
    # six 2D tools went through 'draw'/'clean'/'hatch'/'fonts' already; their own
    # ops were the two gaps. Adding an op here is not a new worker op (the
    # dispatch table stays at 41): it only enables the shared switch/restore path.
    $routableOps = @('fingerprint', 'query', 'draw', 'command', 'file', 'lisp', 'preview', 'edit', 'layer', 'dim', 'title_scan', 'transaction', 'undo', 'review', 'clean', 'fonts', 'hatch', 'text', 'bom', 'bom_table', 'standard', 'layouts', 'bom_apply', 'xref', 'bench', 'thumb', 'abort', 'frame', 'plot_style')
    $allowRoute = [bool]($drawingArg -and ($routableOps -contains $op))
    if ($allowRoute -and $op -eq 'file') {
        $fileAction = ([string]$a.action).ToLowerInvariant()
        if (@('new', 'open', 'close', 'list') -contains $fileAction) { $allowRoute = $false }
    }
    # v0.45.1 B4.1: plot_style resolves its own targets (paths/drawings) and a
    # single active drawing. Routed, the named drawing IS the active drawing, so
    # Op-PlotStyle's current-drawing branch runs (memory-only unless save:true).
    if ($allowRoute -and $op -eq 'plot_style') {
        if ($a.paths -or $a.drawings) { $allowRoute = $false }
    }
    if ($allowRoute) {
        # A routed call must not read as "that drawing is not open" when the real
        # problem is that AutoCAD did not answer. A transient COM read can hide the
        # document collection for a moment (seen right after a heavy operation), so
        # retry with backoff before declaring the drawing missing; if the list read
        # itself keeps failing, say "AutoCAD did not answer", never DRAWING_NOT_FOUND
        # (B4 review M1: the old single 300 ms retry still misreported >300 ms jitter,
        # and a swallowed read failure printed a fake "Open drawings: (none)").
        $target = $null
        $attempt = 0
        while ($attempt -lt 3 -and $null -eq $target) {
            if ($attempt -gt 0) { Start-Sleep -Milliseconds (300 * $attempt) }
            $target = Find-OpenDocument -App $app -Name $drawingArg
            $attempt += 1
        }
        if ($null -eq $target) {
            $openInfo = Get-OpenDrawingNames -App $app
            if (-not $openInfo.Ok) {
                throw ("AutoCAD is not accepting automation calls right now (the open-drawing list could not be read), so drawing '" + $drawingArg + "' could not be resolved. Nothing was changed; retry when AutoCAD is idle, or call cad_connect {recover:true} if it looks stuck.")
            }
            throw ("no open drawing matches '" + $drawingArg + "'. " + (Format-OpenDrawingNames -App $app -Info $openInfo) + ' Open the file first with cad_file action=open.')
        }
        $previous = $null
        try { $previous = $app.ActiveDocument } catch { }
        $targetName = [string](Com { $target.Name }).Value
        $previousName = ''
        try { $previousName = [string](Com { $previous.Name }).Value } catch { }
        $switched = ($targetName -ne $previousName)
        if ($switched) {
            $null = Com { $app.ActiveDocument = $target }
            $null = Wait-ModelSpace -Document $target -TimeoutMs 5000
        }
        $route = [pscustomobject]@{ Previous = $previous; Switched = $switched; Name = $targetName }
    }
    # v0.45.1 B2: record the counters every write op runs against, right before
    # it hands work to AutoCAD. A killed worker never runs its cleanup, so the
    # record surviving means "that op never reported back" - and recover compares
    # the live counters against it (a stuck prompt hides the drawing from COM, so
    # a later live "before" sample is impossible). Read-only ops change nothing
    # and skip the record. Recording centrally means every write op is covered,
    # not just cad_command/cad_lisp.
    $preOpRecorded = $false
    if ($script:ReadOnlyOps -notcontains $op) {
        $preOpRecorded = Write-PreOpCountSnapshot -App $app -Op $op
    }
    try {
        switch ($op) {
            'ping' { $data = Op-Ping $app }
            'status' { $data = Op-Status $app }
            'abort' { $data = Op-Abort -App $app }
            'fingerprint' { $data = Op-Fingerprint $app $a }
            'template_dir' { $data = Op-TemplateDir $app }
            'query' { $data = Op-Query $app $a }
            'draw' { $data = Op-Draw $app $a }
            'command' { $data = Op-Command $app $a }
            'file' { $data = Op-File $app $a }
            'lisp' { $data = Op-Lisp $app $a }
            'preview' { $data = Op-Preview $app $a }
            'edit' { $data = Op-Edit $app $a }
            'layer' { $data = Op-Layer $app $a }
            'dim' { $data = Op-Dim $app $a }
            'title_scan' { $data = Op-TitleScan $app $a }
            'transaction' { $data = Op-Transaction $app $a }
            'undo' { $data = Op-Undo $app $a }
            'review' { $data = Op-Review $app $a }
            'batch_plot' { $data = Op-BatchPlot $app $a }
            'selftest' { $data = Op-Selftest $app $a }
            'frame' { $data = Op-Frame $app $a }
            'diff' { $data = Op-Diff $app $a }
            'diff_mark' { $data = Op-DiffMark $app $a }
            'layout' { $data = Op-Layout $app $a }
            'rename' { $data = Op-Rename $app $a }
            'clean' { $data = Op-Clean $app $a }
            'fonts' { $data = Op-Fonts $app $a }
            'batch_attr' { $data = Op-BatchAttr $app $a }
            'hatch' { $data = Op-Hatch $app $a }
            'text' { $data = Op-Text $app $a }
            'bom' { $data = Op-Bom $app $a }
            'bom_table' { $data = Op-BomTable $app $a }
            'standard' { $data = Op-Standard $app $a }
            'layouts' { $data = Op-Layouts $app $a }
            'plot_style' { $data = Op-PlotStyle $app $a }
            'xref' { $data = Op-Xref $app $a }
            'bench' { $data = Op-Bench $app $a }
            'thumb' { $data = Op-Thumb $app $a }
            'snapshot_capture' { $data = Op-SnapshotCapture $app $a }
            'snapshot_restore' { $data = Op-SnapshotRestore $app $a }
            'bom_apply' { $data = Op-BomApply $app $a }
            'deliver_readback' { $data = Op-DeliverReadback $app $a }
            default { throw "unknown op: $op" }
        }
        # The op reported back: the pre-op record has done its job.
        if ($preOpRecorded) { Clear-PreOpCountSnapshot }
    } finally {
        if ($null -ne $route -and $route.Switched -and $null -ne $route.Previous) {
            try { $null = Com { $app.ActiveDocument = $route.Previous } } catch { Warn ('could not restore the active drawing: ' + $_.Exception.Message) }
        }
        # A write op may have built a dump entry while it resolved its targets
        # (filter based edit/layer move), which describes the drawing BEFORE the
        # change. Drop the cache again so the next read sees the modified database.
        # A dry run makes no change, so its (valid) dump can stay warm.
        $clearDumpAfter = ($script:ReadOnlyOps -notcontains $op)
        if ($clearDumpAfter -and ($a.dryRun -eq $true)) { $clearDumpAfter = $false }
        if ($clearDumpAfter) { Clear-EntityDumpCache }
    }
    if ($null -ne $route) { $data.routedTo = $route.Name }
    # v0.45.1 B4.2: report the drawing that is active when the call ends. The route
    # above already restored the calling drawing, so this is the caller's context
    # again. The read is best-effort: an op that closed every drawing, a COM hiccup
    # or an old environment simply omits the field (never a guessed name).
    if ($data -is [System.Collections.IDictionary]) {
        $activeDrawingName = Get-ActiveDrawingName -App $app
        if ($activeDrawingName) { $data.activeDrawing = $activeDrawingName }
    }
    $payload = [ordered]@{ ok = $true; data = $data; warnings = $script:Warnings.ToArray() }
    if ($script:AutoRecovered) { $payload.autoRecovered = $true }
    return $payload

    } catch {
        $msg = $_.Exception.Message
        $failurePayload = [ordered]@{
            ok       = $false
            error    = $msg
            line     = $_.InvocationInfo.ScriptLineNumber
            statement = ("$($_.InvocationInfo.Line)").Trim()
            warnings = $script:Warnings.ToArray()
        }
        if ($op -eq 'preview' -and $null -ne $script:PreviewErrorDetails) {
            $failurePayload['errorDetails'] = $script:PreviewErrorDetails
        }
        return $failurePayload
    } finally {
        # Release the cross-session lock for every request (success, error or
        # exception); the bypass mode leaves the lock file untouched.
        Exit-AcadLock
    }
}

# ------------------------------------------------------------ temp hygiene
# A worker killed by the host watchdog never reaches its cleanup code, so entity
# dumps, review scans and LISP scratch folders from an aborted call can stay in
# %TEMP%. Sweep the ones older than ten minutes once per worker start.
function Clear-StaleTempFiles {
    $removed = 0
    $staleBefore = (Get-Date).AddMinutes(-10)
    try {
        $files = @()
        $files += @(Get-ChildItem -LiteralPath $env:TEMP -Filter 'dsh-cad-dump-*.txt' -File -ErrorAction SilentlyContinue)
        $files += @(Get-ChildItem -LiteralPath $env:TEMP -Filter 'dsh-cad-review-*.txt' -File -ErrorAction SilentlyContinue)
        # P4 W17 row files: cad_text / cad_batch_attr write their LISP scan and
        # apply output here; a killed worker never deletes them itself.
        $files += @(Get-ChildItem -LiteralPath $env:TEMP -Filter 'dsh-cad-text-*.txt' -File -ErrorAction SilentlyContinue)
        $files += @(Get-ChildItem -LiteralPath $env:TEMP -Filter 'dsh-cad-batchattr-*.txt' -File -ErrorAction SilentlyContinue)
        # v0.48.0 D2: readback dumps and staged copies of a killed worker.
        $files += @(Get-ChildItem -LiteralPath $env:TEMP -Filter 'dsh-cad-deliver-dump-*.txt' -File -ErrorAction SilentlyContinue)
        foreach ($file in $files) {
            if ($file.LastWriteTime -ge $staleBefore) { continue }
            try { Remove-Item -LiteralPath $file.FullName -Force -ErrorAction Stop; $removed += 1 } catch { }
        }
    } catch { }
    try {
        $staleDirs = @()
        $staleDirs += @(Get-ChildItem -LiteralPath $env:TEMP -Filter 'dsh-cad-lisp-*' -Directory -ErrorAction SilentlyContinue)
        $staleDirs += @(Get-ChildItem -LiteralPath $env:TEMP -Filter 'dsh-cad-deliver-*' -Directory -ErrorAction SilentlyContinue)
        foreach ($dir in $staleDirs) {
            if ($dir.LastWriteTime -ge $staleBefore) { continue }
            try { Remove-Item -LiteralPath $dir.FullName -Recurse -Force -ErrorAction Stop; $removed += 1 } catch { }
        }
    } catch { }
    return $removed
}
$null = Clear-StaleTempFiles

if ($Server) {
    $serverIn = [Console]::OpenStandardInput()
    $serverReader = New-Object System.IO.StreamReader($serverIn, $script:Utf8)
    $serverOut = [Console]::OpenStandardOutput()
    # Progress frames go to the same stdout stream; they are only emitted by ops
    # that call Write-ProgressFrame and only while a request id is active.
    $script:ProgressOut = $serverOut
    while ($true) {
        $line = $serverReader.ReadLine()
        if ($null -eq $line) { break }
        if (-not $line.Trim()) { continue }
        $script:Warnings.Clear()
        $script:AutoRecovered = $false
        $script:CurrentRequestId = 0
        $request = $null
        $payload = $null
        try {
            $request = $line | ConvertFrom-Json
            if ($null -ne $request -and $null -ne $request.id) { $script:CurrentRequestId = [int]$request.id }
            $payload = Invoke-CadRequest -request $request
        } catch {
            $payload = [ordered]@{ ok = $false; error = ('server request failed: ' + $_.Exception.Message); warnings = @() }
        }
        $script:CurrentRequestId = 0
        if ($null -ne $request -and $null -ne $request.id) {
            $payload.id = [int]$request.id
        }
        $json = $payload | ConvertTo-Json -Depth 12 -Compress
        $bytes = $script:Utf8.GetBytes($json + [string][char]10)
        $serverOut.Write($bytes, 0, $bytes.Length)
        $serverOut.Flush()
    }
    exit 0
}

try {
    $requestText = [System.IO.File]::ReadAllText($RequestFile, $script:Utf8)
    $request = $requestText | ConvertFrom-Json
    $payload = Invoke-CadRequest -request $request
    Write-Result $payload
    if ($payload.ok -eq $true) { exit 0 } else { exit 1 }
} catch {
    Write-Result ([ordered]@{ ok = $false; error = $_.Exception.Message; warnings = @() })
    exit 1
}
