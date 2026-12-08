param(
    [Parameter(Mandatory = $true)][string]$InputPath,
    [Parameter(Mandatory = $true)][string]$OutputPath,
    [int]$Page = 1,
    [int]$Width = 1200
)
$ErrorActionPreference = 'Stop'
# Bounds are enforced here as well as in the host: an extreme width makes the
# WinRT renderer allocate a huge bitmap and get killed by the caller's timeout.
if ($Page -lt 1) { throw "Page must be 1 or greater (got $Page)" }
if ($Width -lt 200 -or $Width -gt 4000) { throw "Width must be between 200 and 4000 pixels (got $Width)" }
# A failed render must not leave a half-written PNG (or a stale one) behind.
trap {
    try { Remove-Item -LiteralPath $OutputPath -Force -ErrorAction SilentlyContinue } catch { }
    # Re-throw the original error record: a bare "throw" here would replace the
    # message with "ScriptHalted" and hide the real reason from the caller.
    throw $_
}
Add-Type -AssemblyName System.Runtime.WindowsRuntime
[Windows.Storage.StorageFile, Windows.Storage, ContentType = WindowsRuntime] | Out-Null
[Windows.Data.Pdf.PdfDocument, Windows.Data.Pdf, ContentType = WindowsRuntime] | Out-Null
[Windows.Data.Pdf.PdfPageRenderOptions, Windows.Data.Pdf, ContentType = WindowsRuntime] | Out-Null
[Windows.Storage.Streams.InMemoryRandomAccessStream, Windows.Storage.Streams, ContentType = WindowsRuntime] | Out-Null

$asyncOperationTask = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
    $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'
})[0]
$asyncActionTask = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
    $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncAction'
})[0]

function Await-Operation($winRtTask, $resultType) {
    $netTask = $asyncOperationTask.MakeGenericMethod($resultType).Invoke($null, @($winRtTask))
    $netTask.Wait(-1) | Out-Null
    return $netTask.Result
}

function Await-Action($winRtAction) {
    $netTask = $asyncActionTask.Invoke($null, @($winRtAction))
    $netTask.Wait(-1) | Out-Null
}

try {
    $file = Await-Operation ([Windows.Storage.StorageFile]::GetFileFromPathAsync($InputPath)) ([Windows.Storage.StorageFile])
} catch {
    throw ("cannot open the PDF for rendering (" + $InputPath + "): " + $_.Exception.Message + " (the file may be missing, locked or not a PDF)")
}
try {
    $document = Await-Operation ([Windows.Data.Pdf.PdfDocument]::LoadFromFileAsync($file)) ([Windows.Data.Pdf.PdfDocument])
} catch {
    throw ("Windows could not load the PDF (" + $InputPath + "): " + $_.Exception.Message + " (encrypted or password-protected PDFs cannot be rendered as a preview)")
}
try {
    if ($Page -lt 1 -or $Page -gt [int]$document.PageCount) {
        throw "page out of range: $Page (document has $($document.PageCount) pages)"
    }
    $pdfPage = $document.GetPage($Page - 1)
    try {
        # Cap the rendered pixel count: a very tall page (a long plot, a big sheet
        # saved as PDF) at the requested width can allocate hundreds of megabytes
        # and get the process killed by the caller's 30 s timeout. Estimate the
        # height from the page size and shrink the width to stay under 24 MP.
        $renderWidth = $Width
        $pageSizeWarning = ''
        try {
            $pageSize = $pdfPage.Size
            $pageWidthPt = [double]$pageSize.Width
            $pageHeightPt = [double]$pageSize.Height
            if ($pageWidthPt -gt 0 -and $pageHeightPt -gt 0) {
                $estimatedHeight = [double]$Width * ($pageHeightPt / $pageWidthPt)
                $maxPixels = 24000000
                if (([double]$Width * $estimatedHeight) -gt $maxPixels) {
                    $renderWidth = [int][math]::Floor($maxPixels / $estimatedHeight)
                    if ($renderWidth -lt 200) { $renderWidth = 200 }
                    $pageSizeWarning = ('WARN the PDF page is very tall, so the preview width was reduced from ' + $Width + ' to ' + $renderWidth + ' pixels to stay under 24 MP')
                }
            }
        } catch {
            # An unreadable page size is not fatal: keep the requested width.
            $renderWidth = $Width
        }
        $options = New-Object Windows.Data.Pdf.PdfPageRenderOptions
        $options.DestinationWidth = [uint32]$renderWidth
        $stream = New-Object Windows.Storage.Streams.InMemoryRandomAccessStream
        try {
            Await-Action ($pdfPage.RenderToStreamAsync($stream, $options))
            $stream.Seek(0)
            $netStream = [System.IO.WindowsRuntimeStreamExtensions]::AsStreamForRead($stream)
            try {
                $outStream = [System.IO.File]::Create($OutputPath)
                try { $netStream.CopyTo($outStream) } finally { $outStream.Dispose() }
            } finally { $netStream.Dispose() }
        } finally { $stream.Dispose() }
    } finally { $pdfPage.Dispose() }
} finally {
    $document = $null
}
# Verify what was rendered before the host renames it into the preview cache: a
# failed/partial render must never become the cached PNG.
$maxBytes = 64 * 1024 * 1024
$rendered = $null
try { $rendered = Get-Item -LiteralPath $OutputPath -ErrorAction Stop } catch { throw "the rendered PNG was not written: $OutputPath" }
if ($rendered.Length -le 0) { throw "the rendered PNG is empty: $OutputPath" }
if ($rendered.Length -gt $maxBytes) { throw ("the rendered PNG is larger than the 64 MiB limit (" + $rendered.Length + " bytes); request a smaller width") }
$signature = New-Object byte[] 8
$signatureRead = 0
$stream = $null
try {
    $stream = [System.IO.File]::OpenRead($OutputPath)
    $signatureRead = $stream.Read($signature, 0, $signature.Length)
} finally {
    if ($null -ne $stream) { $stream.Dispose() }
}
$expected = [byte[]](0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A)
$isPng = ($signatureRead -eq 8)
if ($isPng) {
    for ($i = 0; $i -lt 8; $i++) {
        if ($signature[$i] -ne $expected[$i]) { $isPng = $false; break }
    }
}
if (-not $isPng) { throw "the rendered file is not a PNG (bad signature): $OutputPath" }
if ($pageSizeWarning) { Write-Output $pageSizeWarning }
Write-Output ("OK " + $Page + " " + $renderWidth)
