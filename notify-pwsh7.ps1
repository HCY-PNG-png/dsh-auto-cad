#requires -Version 5.1
# PowerShell 7 recommendation dialog for the dsh-auto-cad plugin.
# ASCII-only: Windows PowerShell 5.1 reads a BOM-less script as ANSI, so every
# user-facing string arrives through -ContentFile as UTF-8 JSON.
param([string]$ContentFile)

# The launcher passes the payload through the environment, which avoids quoting
# a path that may contain spaces and non-ASCII characters on the command line.
if (-not $ContentFile) { $ContentFile = [string]$env:DSH_CAD_NOTICE_CONTENT }
if (-not $ContentFile) { return }

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

# The Host spawns this script with a hidden window (so no console flashes), and
# Windows applies that startup SW_HIDE to the first ShowWindow call, so the dialog
# would be created but invisible. Force it back after the form is shown.
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class DshNoticeWindow
{
    [DllImport("user32.dll")]
    public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);

    [DllImport("user32.dll")]
    public static extern bool SetForegroundWindow(IntPtr hWnd);
}
"@

$utf8 = New-Object System.Text.UTF8Encoding($false)
$content = [System.IO.File]::ReadAllText($ContentFile, $utf8) | ConvertFrom-Json

$markerPath = [string]$content.markerPath
$link = [string]$content.link
$script:choice = 'later'

function Save-Choice([string]$value) {
    if (-not $markerPath) { return }
    try {
        $dir = Split-Path -Parent $markerPath
        if ($dir -and -not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Force -Path $dir | Out-Null }
        $payload = [ordered]@{ state = $value; shownAt = (Get-Date).ToString('o') }
        # Write without a BOM: the host reads this marker as UTF-8 and a BOM in
        # front of the JSON makes JSON.parse fail.
        $json = $payload | ConvertTo-Json
        [System.IO.File]::WriteAllText($markerPath, $json, $utf8)
    } catch { }
}

$form = New-Object System.Windows.Forms.Form
$form.Text = [string]$content.title
$form.ClientSize = New-Object System.Drawing.Size(600, 348)
$form.StartPosition = 'CenterScreen'
$form.FormBorderStyle = 'FixedDialog'
$form.MaximizeBox = $false
$form.MinimizeBox = $false
$form.TopMost = $true
$form.ShowInTaskbar = $true

$baseFont = $null
try { $baseFont = New-Object System.Drawing.Font('Microsoft YaHei UI', 9.5) } catch { }

# AutoSize must stay off on these labels: with it on, WinForms grows the label to
# one unwrapped line and the text runs off the dialog.
$heading = New-Object System.Windows.Forms.Label
$heading.AutoSize = $false
$heading.Text = [string]$content.heading
$heading.SetBounds(22, 18, 556, 30)
try { $heading.Font = New-Object System.Drawing.Font($baseFont.FontFamily, 12.5, [System.Drawing.FontStyle]::Bold) } catch { }
$form.Controls.Add($heading)

$body = New-Object System.Windows.Forms.Label
$body.AutoSize = $false
$body.Text = [string]$content.message
$body.SetBounds(22, 56, 556, 180)
if ($null -ne $baseFont) { $body.Font = $baseFont }
$form.Controls.Add($body)

$linkText = $link
if ($content.linkText) { $linkText = [string]$content.linkText }
$linkLabel = New-Object System.Windows.Forms.LinkLabel
$linkLabel.AutoSize = $false
$linkLabel.Text = $linkText
$linkLabel.SetBounds(22, 244, 556, 22)
$linkLabel.LinkArea = New-Object System.Windows.Forms.LinkArea(0, $linkText.Length)
if ($null -ne $baseFont) { $linkLabel.Font = $baseFont }
$linkLabel.Add_LinkClicked({ try { Start-Process $link } catch { } })
$form.Controls.Add($linkLabel)

$openButton = New-Object System.Windows.Forms.Button
$openButton.Text = [string]$content.openText
$openButton.SetBounds(120, 284, 140, 34)
$openButton.Add_Click({
        try { Start-Process $link } catch { }
        $script:choice = 'later'
        $form.Close()
    })
$form.Controls.Add($openButton)
$form.AcceptButton = $openButton

$laterButton = New-Object System.Windows.Forms.Button
$laterButton.Text = [string]$content.laterText
$laterButton.SetBounds(270, 284, 110, 34)
$laterButton.Add_Click({ $script:choice = 'later'; $form.Close() })
$form.Controls.Add($laterButton)
$form.CancelButton = $laterButton

$neverButton = New-Object System.Windows.Forms.Button
$neverButton.Text = [string]$content.neverText
$neverButton.SetBounds(390, 284, 110, 34)
$neverButton.Add_Click({ $script:choice = 'never'; $form.Close() })
$form.Controls.Add($neverButton)

$form.Add_Shown({
        try {
            [void][DshNoticeWindow]::ShowWindow($form.Handle, 5)
            [void][DshNoticeWindow]::SetForegroundWindow($form.Handle)
            $form.Activate()
        } catch { }
    })
$form.Add_FormClosed({ Save-Choice $script:choice })

try { [void]$form.ShowDialog() } finally {
    Remove-Item -LiteralPath $ContentFile -Force -ErrorAction SilentlyContinue
}
