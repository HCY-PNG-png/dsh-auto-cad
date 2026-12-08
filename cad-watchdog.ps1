#requires -Version 5.1
# dsh-auto-cad dialog watchdog.
# Every 2 s (default) it looks for an AutoCAD message box whose text says a
# print/publish job is already processing and presses its OK button through
# Windows UI Automation. It never sends Esc to the command line, so normal user
# commands are not interrupted.
param(
    [int]$IntervalMs = 2000,
    [switch]$Once,
    [string]$ProcessName = 'acad',
    [string]$LogFile = '',
    [int]$ParentPid = 0,
    [switch]$DebugWindows
)

$ErrorActionPreference = 'SilentlyContinue'
if (-not $LogFile) { $LogFile = Join-Path $env:TEMP 'dsh-cad-watchdog.log' }

try {
    Add-Type -AssemblyName UIAutomationClient -ErrorAction Stop
    Add-Type -AssemblyName UIAutomationTypes -ErrorAction Stop
} catch {
    exit 0
}

# Build localized phrases from code points so this script stays ASCII-only.
# A dialog is only dismissed when its text mentions BOTH a print/publish job and
# that it is being processed. Matching a processing phrase alone used to dismiss
# unrelated prompts the user was reading (for example an "already processing"
# message without any print/publish wording).
$cjkAlreadyProcessing = [string]([char]0x5DF2 + [char]0x7ECF + [char]0x5728 + [char]0x5904 + [char]0x7406)
$cjkProcessing = [string]([char]0x6B63 + [char]0x5728 + [char]0x5904 + [char]0x7406)
$cjkPrint = [string]([char]0x6253 + [char]0x5370)
$cjkPublish = [string]([char]0x53D1 + [char]0x5E03)
$printPattern = '(?i)print|plot|publish|' + [regex]::Escape($cjkPrint) + '|' + [regex]::Escape($cjkPublish)
$busyPattern = '(?i)already\s+processing|' + [regex]::Escape($cjkAlreadyProcessing) + '|' + [regex]::Escape($cjkProcessing)
$cjkOk = [string]([char]0x786E + [char]0x5B9A)
$cjkYes = [string]([char]0x662F)
$okPattern = '(?i)^(ok|' + [regex]::Escape($cjkOk) + '|' + [regex]::Escape($cjkYes) + ')$'

function Get-ElementName($element) {
    try { return [string]$element.Current.Name } catch { return '' }
}

function Test-Once {
    $targets = @(Get-Process -Name $ProcessName -ErrorAction SilentlyContinue | ForEach-Object { [int]$_.Id })
    if ($DebugWindows) { Write-Host ("watch targets=" + ($targets -join ',')) }
    if ($targets.Count -eq 0) { return 0 }
    $root = [System.Windows.Automation.AutomationElement]::RootElement
    if ($null -eq $root) { return 0 }
    $dismissed = 0
    $windows = $root.FindAll([System.Windows.Automation.TreeScope]::Children, [System.Windows.Automation.Condition]::TrueCondition)
    if ($DebugWindows) { Write-Host ("watch root windows=" + $windows.Count) }
    foreach ($window in $windows) {
        try {
            $processId = [int]$window.Current.ProcessId
            if ($DebugWindows) { Write-Host ("watch window pid=$processId class=$($window.Current.ClassName) name=$($window.Current.Name)") }
            if ($processId -notin $targets) { continue }
            $className = [string]$window.Current.ClassName
            if ($className -ne '#32770') { continue }
            if ($DebugWindows) { Write-Host ("watch dialog pid=$processId class=$className name=$(Get-ElementName $window)") }
            $texts = New-Object System.Collections.Generic.List[string]
            $texts.Add((Get-ElementName $window))
            $descendants = $window.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
            $actionable = New-Object System.Collections.Generic.List[object]
            foreach ($item in $descendants) {
                $name = Get-ElementName $item
                if ($name) { $texts.Add($name) }
                if ($name -match $okPattern) { $actionable.Add($item) }
            }
            $joined = $texts -join ' '
            if ($DebugWindows) { Write-Host ("pid=$processId class=$className text=$joined") }
            # Both parts are required: a print/publish word and a processing word.
            if ($joined -notmatch $printPattern) { continue }
            if ($joined -notmatch $busyPattern) { continue }
            $clicked = $false
            foreach ($element in $actionable) {
                try {
                    $pattern = $element.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern)
                    $pattern.Invoke()
                    $clicked = $true
                    break
                } catch { }
                try {
                    $pattern = $element.GetCurrentPattern([System.Windows.Automation.LegacyIAccessiblePattern]::Pattern)
                    $pattern.DoDefaultAction()
                    $clicked = $true
                    break
                } catch { }
            }
            if (-not $clicked) {
                # No explicit OK/Yes button was found. Closing the window through
                # WindowPattern is deliberately NOT attempted: it also dismisses
                # dialogs this watchdog does not understand (possibly discarding
                # the user's choice), so only log and leave the dialog alone.
                Add-Content -LiteralPath $LogFile -Value "$(Get-Date -Format o) skipped AutoCAD dialog pid=$processId (no explicit OK button) text=$joined" -Encoding UTF8
            }
            if ($clicked) {
                $dismissed += 1
                $line = "$(Get-Date -Format o) dismissed AutoCAD dialog pid=$processId text=$joined"
                Add-Content -LiteralPath $LogFile -Value $line -Encoding UTF8
            }
        } catch {
            if ($DebugWindows) { Write-Host ("watch error: " + $_.Exception.Message) }
        }
    }
    return $dismissed
}

if ($Once) {
    $null = Test-Once
    exit 0
}
while ($true) {
    $null = Test-Once
    if ($ParentPid -gt 0 -and $null -eq (Get-Process -Id $ParentPid -ErrorAction SilentlyContinue)) { break }
    Start-Sleep -Milliseconds ([math]::Max(200, $IntervalMs))
}
