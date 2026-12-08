param(
    [Parameter(Mandatory = $true)][string]$PluginDir,
    [Parameter(Mandatory = $true)][string]$Manifest,
    [int]$WaitMs = 2500,
    [ValidateSet('', 'Keep', 'Delete')][string]$TestResponse = ''
)

# dsh-auto-cad uninstall prompt.
# The plugin dispose hook starts this detached script. It waits briefly, then
# only prompts when the plugin directory is really gone (a normal reload or a
# disable keeps the directory, so no prompt appears). The user can keep the
# installed GB templates or delete only files that are still byte-identical to
# what this plugin copied.

$ErrorActionPreference = 'SilentlyContinue'
Start-Sleep -Milliseconds $WaitMs

if (Test-Path -LiteralPath $PluginDir) { exit 0 }
if (-not (Test-Path -LiteralPath $Manifest)) { exit 0 }

try {
    $data = Get-Content -LiteralPath $Manifest -Raw -Encoding UTF8 | ConvertFrom-Json
} catch {
    exit 0
}

# Only files recorded in the manifest may be deleted, and only when the path is
# still inside a template folder this plugin installed into AND the content is
# byte-identical to what was copied. The manifest lives in a user-writable
# folder, so path containment, the template file name and the hash are all
# verified here: a tampered or rolled-back manifest must never make this script
# delete a file outside the template folders.
function Get-NormalizedDirectory([string]$Path) {
    try { return ([System.IO.Path]::GetFullPath($Path).TrimEnd('\') + '\') } catch { return '' }
}

$allowedRoots = New-Object System.Collections.Generic.List[string]
foreach ($install in @($data.installs)) {
    $root = ''
    try { $root = [string]$install.templateDir } catch { $root = '' }
    if ($root) {
        $normalized = Get-NormalizedDirectory $root
        if ($normalized) { $allowedRoots.Add($normalized) }
    }
}
$legacyRoot = ''
try { $legacyRoot = [string]$data.templateDir } catch { $legacyRoot = '' }
if ($legacyRoot) {
    $normalized = Get-NormalizedDirectory $legacyRoot
    if ($normalized) { $allowedRoots.Add($normalized) }
}

function Test-AllowedTemplatePath([string]$FilePath) {
    if (-not $FilePath) { return $false }
    $full = ''
    try { $full = [System.IO.Path]::GetFullPath($FilePath) } catch { return $false }
    if (-not [System.IO.Path]::IsPathRooted($full)) { return $false }
    # The plugin only installs GB standard sheet templates; never delete anything
    # else even if the manifest names it.
    $leaf = [System.IO.Path]::GetFileName($full)
    if ($leaf -notmatch '^GB-A[0-9]+\.dwt$') { return $false }
    if ($allowedRoots.Count -gt 0) {
        foreach ($root in $allowedRoots) {
            if ($full.StartsWith($root, [System.StringComparison]::OrdinalIgnoreCase)) { return $true }
        }
        return $false
    }
    # No templateDir recorded (old or damaged manifest): fall back to requiring
    # an absolute path that really lives in a folder named "templates".
    return (($full.Replace('/', '\')) -match '(?i)\\templates\\')
}

$files = @()
$refused = 0
foreach ($install in @($data.installs)) {
    foreach ($file in @($install.files)) {
        if (-not $file) { continue }
        $filePath = ''
        try { $filePath = [string]$file.path } catch { $filePath = '' }
        if (-not $filePath) { continue }
        if (-not (Test-AllowedTemplatePath $filePath)) { $refused += 1; continue }
        if (Test-Path -LiteralPath $filePath) { $files += $file }
    }
}
if ($files.Count -eq 0 -and $refused -eq 0) { exit 0 }

$delete = $false
if ($files.Count -eq 0) {
    $delete = $false
} elseif ($TestResponse -eq 'Keep') {
    $delete = $false
} elseif ($TestResponse -eq 'Delete') {
    $delete = $true
} else {
    Add-Type -AssemblyName System.Windows.Forms
    $list = (($files | Select-Object -First 6 | ForEach-Object { '  ' + $_.path }) -join "`n")
    $message = "dsh-auto-cad 已从 DSH 卸载。`n`n插件安装的 GB 标准图纸模板仍留在 AutoCAD 官方模板目录：`n$list`n`n删除模板不会删除已经画好的 DWG 内容，但以后新建图纸或复用这些模板时可能找不到它们。`n`n是：保留模板（推荐）`n否：删除插件安装的模板（只删除未被修改过的文件）"
    $answer = [System.Windows.Forms.MessageBox]::Show(
        $message,
        'dsh-auto-cad 卸载提醒',
        [System.Windows.Forms.MessageBoxButtons]::YesNo,
        [System.Windows.Forms.MessageBoxIcon]::Warning)
    $delete = ($answer -eq [System.Windows.Forms.DialogResult]::No)
}

$removed = 0
$kept = 0
if ($delete) {
    foreach ($file in $files) {
        $filePath = [string]$file.path
        $current = ''
        try { $current = (Get-FileHash -LiteralPath $filePath -Algorithm SHA256 -ErrorAction Stop).Hash } catch { $current = '' }
        if ($current -and $file.sha256 -and $current -eq [string]$file.sha256) {
            try {
                Remove-Item -LiteralPath $filePath -Force -ErrorAction Stop
                $removed += 1
            } catch {
                # A failed delete must not count as removed (the old version
                # reported success under $ErrorActionPreference='SilentlyContinue').
                $kept += 1
            }
        } else {
            $kept += 1
        }
    }
}

# Keep manifest records for files that still exist inside a recorded template
# folder; drop anything else (including entries a corrupted manifest pointed
# outside). Remove the manifest when nothing installed by the plugin remains.
$remainingInstalls = @()
foreach ($install in @($data.installs)) {
    $remainingFiles = @()
    foreach ($file in @($install.files)) {
        if (-not $file) { continue }
        $filePath = ''
        try { $filePath = [string]$file.path } catch { $filePath = '' }
        if (-not $filePath) { continue }
        if (-not (Test-AllowedTemplatePath $filePath)) { continue }
        if (Test-Path -LiteralPath $filePath) { $remainingFiles += $file }
    }
    if ($remainingFiles.Count -gt 0) {
        $install.files = $remainingFiles
        $remainingInstalls += $install
    }
}
$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
if ($remainingInstalls.Count -gt 0) {
    $data.installs = $remainingInstalls
    $json = $data | ConvertTo-Json -Depth 8
    [System.IO.File]::WriteAllText($Manifest, $json, $utf8NoBom)
} else {
    Remove-Item -LiteralPath $Manifest -Force -ErrorAction SilentlyContinue
}

$log = Join-Path $env:TEMP 'dsh-auto-cad-gb-uninstall.log'
$logLine = "$(Get-Date -Format o) delete=$delete removed=$removed kept=$kept refused=$refused" + [Environment]::NewLine
try { [System.IO.File]::AppendAllText($log, $logLine, $utf8NoBom) } catch { }
