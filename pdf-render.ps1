param(
    [Parameter(Mandatory = $true)][string]$InputPath,
    [Parameter(Mandatory = $true)][string]$OutputPath,
    [int]$Page = 1,
    [int]$Width = 1200
)
$ErrorActionPreference = 'Stop'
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

$file = Await-Operation ([Windows.Storage.StorageFile]::GetFileFromPathAsync($InputPath)) ([Windows.Storage.StorageFile])
$document = Await-Operation ([Windows.Data.Pdf.PdfDocument]::LoadFromFileAsync($file)) ([Windows.Data.Pdf.PdfDocument])
try {
    if ($Page -lt 1 -or $Page -gt [int]$document.PageCount) {
        throw "page out of range: $Page (document has $($document.PageCount) pages)"
    }
    $pdfPage = $document.GetPage($Page - 1)
    try {
        $options = New-Object Windows.Data.Pdf.PdfPageRenderOptions
        $options.DestinationWidth = [uint32]$Width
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
Write-Output ("OK " + $Page + " " + $Width)
