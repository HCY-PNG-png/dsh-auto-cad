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

$files = @()
foreach ($install in @($data.installs)) {
    foreach ($file in @($install.files)) {
        if ($file -and $file.path -and (Test-Path -LiteralPath $file.path)) { $files += $file }
    }
}
if ($files.Count -eq 0) { exit 0 }

$delete = $false
if ($TestResponse -eq 'Keep') {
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
        $current = (Get-FileHash -LiteralPath $file.path -Algorithm SHA256).Hash
        if ($current -and $current -eq $file.sha256) {
            Remove-Item -LiteralPath $file.path -Force
            $removed += 1
        } else {
            $kept += 1
        }
    }
}

# Keep manifest records for files that still exist; remove the manifest when
# nothing installed by the plugin remains.
$remainingInstalls = @()
foreach ($install in @($data.installs)) {
    $remainingFiles = @()
    foreach ($file in @($install.files)) {
        if ($file -and $file.path -and (Test-Path -LiteralPath $file.path)) { $remainingFiles += $file }
    }
    if ($remainingFiles.Count -gt 0) {
        $install.files = $remainingFiles
        $remainingInstalls += $install
    }
}
if ($remainingInstalls.Count -gt 0) {
    $data.installs = $remainingInstalls
    $data | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath $Manifest -Encoding UTF8
} else {
    Remove-Item -LiteralPath $Manifest -Force
}

$log = Join-Path $env:TEMP 'dsh-auto-cad-gb-uninstall.log'
"$(Get-Date -Format o) delete=$delete removed=$removed kept=$kept" | Add-Content -LiteralPath $log -Encoding UTF8
