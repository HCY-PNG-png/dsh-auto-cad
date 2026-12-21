#!/usr/bin/env node
/**
 * Host-side safety regressions for the P0 audit fixes (offline, Windows only).
 *
 * Uses a fake PowerShell worker (same protocol as cad-worker.ps1) so the real
 * host code paths run without AutoCAD:
 *   - C1: a failed batch plot / package step must never send a bare
 *         `{action:"close"}` that would close the user's active drawing;
 *   - H14: same-named drawings get distinct output names and real counts;
 *   - H15: commands hidden behind CR/LF or a second command word never skip the
 *          pre-write backup;
 *   - H17: cad_preview only ever writes .png files (never a .dwg passed as path);
 *   - dwgVersion is validated before it reaches output paths.
 *
 * The fake worker logs every request it receives; assertions inspect that log.
 */
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { inflateRawSync } from 'node:zlib'
import { createTextPdfPage, readPdfPageBox } from '../pdf-tools.js'

let failures = 0
function check(label, actual, expected) {
  const ok = actual === expected
  if (!ok) failures += 1
  console.log(`${ok ? 'ok' : 'FAIL'} - ${label}${ok ? '' : ` (expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)})`}`)
}
function checkTrue(label, value) {
  check(label, value, true)
}

if (process.platform !== 'win32') {
  console.log('SKIP - host safety test requires Windows PowerShell')
  process.exit(0)
}

const root = path.resolve(import.meta.dirname, '..')
const tempDir = mkdtempSync(path.join(os.tmpdir(), 'dsh-cad-host-safety-'))
const fakeWorker = path.join(tempDir, 'fake-cad-worker.ps1')
const logPath = path.join(tempDir, 'requests.ndjson')
const pngSource = path.join(root, 'scripts', 'fixtures', 'sample.png')

writeFileSync(fakeWorker, String.raw`param([switch]$Server, [string]$RequestFile)
$ErrorActionPreference = 'Stop'
$utf8 = New-Object System.Text.UTF8Encoding($false)
$log = [string]$env:DSH_FAKE_LOG
$failMarker = [string]$env:DSH_FAKE_FAIL_OPEN
$gearTargetFile = [string]$env:DSH_FAKE_GEAR_TARGET_FILE
$script:gearDrawSeq = 0
$script:gearTableSeq = 0

function Write-Out([object]$payload) {
  $json = $payload | ConvertTo-Json -Compress -Depth 10
  $bytes = $utf8.GetBytes($json + [string][char]10)
  $stream = [Console]::OpenStandardOutput()
  $stream.Write($bytes, 0, $bytes.Length)
  $stream.Flush()
}

# A2 change summary: a JSON fixture the test rewrites between calls holds the
# drawing counters the fake fingerprint returns. A simulated write op below
# mutates it, so the host's before/after probes see different numbers.
function Read-CountFixture([string]$Path) {
  $result = [ordered]@{
    name = 'test.dwg'; path = 'C:\fake\test.dwg'
    entities = 100; text = 10; layers = 5; blocks = 2
    writeDelta = -1; switchOnWrite = $false; fail = $false; failWrite = $false; failAfter = $false; calls = 0
  }
  if (-not $Path -or -not [System.IO.File]::Exists($Path)) { return $result }
  try {
    $parsed = ([System.IO.File]::ReadAllText($Path, $utf8)) | ConvertFrom-Json
    foreach ($key in @('name', 'path')) { if ($null -ne $parsed.$key) { $result[$key] = [string]$parsed.$key } }
    foreach ($key in @('entities', 'text', 'layers', 'blocks', 'writeDelta', 'calls')) { if ($null -ne $parsed.$key) { $result[$key] = [int]$parsed.$key } }
    foreach ($key in @('switchOnWrite', 'fail', 'failWrite', 'failAfter')) { if ($null -ne $parsed.$key) { $result[$key] = [bool]$parsed.$key } }
  } catch { }
  return $result
}

function Save-CountFixture([string]$Path, $Fixture) {
  if (-not $Path) { return }
  try {
    $json = $Fixture | ConvertTo-Json -Compress -Depth 6
    [System.IO.File]::WriteAllText($Path, $json, $utf8)
  } catch { }
}

function Read-Gear-Target {
  if ($gearTargetFile -and [System.IO.File]::Exists($gearTargetFile)) {
    try { return ([System.IO.File]::ReadAllText($gearTargetFile, $utf8)).Trim() } catch { }
  }
  return ''
}

function Handle-Request($req) {
  if ($log) { [System.IO.File]::AppendAllText($log, (($req | ConvertTo-Json -Compress -Depth 10) + [string][char]10), $utf8) }
  $op = [string]$req.op
  $a = $req.args
  if ($null -eq $a) { $a = [pscustomobject]@{} }
  $data = [ordered]@{ op = $op }
  # v0.45.1 B4 review M1: simulate "AutoCAD does not answer while routing" (the
  # real worker's attach window can time out). A routed call must surface
  # AUTOCAD_BUSY, never DRAWING_NOT_FOUND. Marker file so the test can toggle it.
  $routeBusyFile = [string]$env:DSH_FAKE_ROUTE_BUSY_FILE
  if ($a.drawing -and $routeBusyFile -and [System.IO.File]::Exists($routeBusyFile)) {
    return [ordered]@{ ok = $false; error = 'AutoCAD is not accepting automation calls right now (simulated attach timeout), so drawing routing could not start.' }
  }
  # v0.45.1 B2 ops. The fixtures are files (not env vars) because the warm daemon
  # keeps the environment it was spawned with while a file can be toggled per case.
  if ($op -eq 'abort') {
    $data.needed = $true
    $data.attempted = $true
    $data.cmdactive = 0
    $data.lastPrompt = 'command: *cancel*'
    $data.entities = [ordered]@{ model = 2; paper = 0 }
    $data.blocks = 14
    $data.elapsedMs = 9
    $abortFixture = [string]$env:DSH_FAKE_ABORT_FILE
    if ($abortFixture -and [System.IO.File]::Exists($abortFixture)) {
      try {
        $fixture = ([System.IO.File]::ReadAllText($abortFixture, $utf8)) | ConvertFrom-Json
        if ($fixture.fail -eq $true) { return [ordered]@{ ok = $false; error = 'simulated abort failure' } }
        if ($null -ne $fixture.cmdactive) {
          if ($fixture.cmdactive -is [string] -and $fixture.cmdactive -eq 'null') { $data.cmdactive = $null }
          else { $data.cmdactive = [int]$fixture.cmdactive }
        }
        if ($null -ne $fixture.needed) { $data.needed = [bool]$fixture.needed }
      } catch { }
    }
  } elseif ($op -eq 'connect') {
    $data.connected = $true
    $data.document = [ordered]@{ name = 'test.dwg'; saved = $true; path = '' }
    $data.documents = @([ordered]@{ name = 'test.dwg'; saved = $true; path = '' })
    $data.variables = [ordered]@{ CMDACTIVE = 0 }
    if ($a.recover -eq $true) {
      $data.recovered = $true
      $data.needed = $false
      $data.cmdActive = 0
      $data.before = $null
      $data.preOp = $null
      $data.after = [ordered]@{ document = 'test.dwg'; model = 2; paper = 0; namedObjects = 14; saved = $true }
      $data.delta = [ordered]@{ model = 0; paper = 0; namedObjects = 0 }
      $data.documentDirty = $false
      $data.countsCompared = $true
      $data.documentVisible = $true
      $data.baselineSource = 'live'
      $data.attempts = @()
      $recoverFixture = [string]$env:DSH_FAKE_RECOVER_FILE
      if ($recoverFixture -and [System.IO.File]::Exists($recoverFixture)) {
        try { $fixture = ([System.IO.File]::ReadAllText($recoverFixture, $utf8)) | ConvertFrom-Json } catch { $fixture = $null }
        if ($null -ne $fixture) {
          foreach ($key in @('recovered', 'cmdActive', 'needed', 'documentDirty', 'countsCompared', 'documentVisible')) {
            if ($null -ne $fixture.$key) { $data[$key] = [bool]$fixture.$key }
          }
          foreach ($key in @('baselineSource')) {
            if ($null -ne $fixture.$key) { $data[$key] = [string]$fixture.$key }
          }
          foreach ($key in @('before', 'preOp', 'after', 'delta', 'attempts')) {
            if ($null -ne $fixture.$key) { $data[$key] = $fixture.$key }
          }
        }
      }
    }
  } elseif ($op -eq 'query') {
    $busyFixture = [string]$env:DSH_FAKE_BUSY_FILE
    if ($busyFixture -and [System.IO.File]::Exists($busyFixture)) {
      $remaining = 0
      try {
        $fixture = ([System.IO.File]::ReadAllText($busyFixture, $utf8)) | ConvertFrom-Json
        $remaining = [int]$fixture.remaining
        if ($remaining -gt 0) {
          $fixture.remaining = $remaining - 1
          [System.IO.File]::WriteAllText($busyFixture, ($fixture | ConvertTo-Json -Compress), $utf8)
          return [ordered]@{ ok = $false; error = 'AutoCAD is busy with an active command (CMDACTIVE=1). Call cad_connect with recover=true, then retry.' }
        }
      } catch { }
    }
    $hangFixture = [string]$env:DSH_FAKE_HANG_FILE
    if ($hangFixture -and [System.IO.File]::Exists($hangFixture)) { Start-Sleep -Milliseconds 4000 }
    $data.what = 'query'
    $data.total = 0
    $data.byType = [ordered]@{}
  } elseif ($op -eq 'template_dir') {
    $data.source = 'none'
    $data.paths = @()
    $data.primary = ''
  } elseif ($op -eq 'file') {
    $action = ([string]$a.action).ToLowerInvariant()
    $target = [string]$a.path
    if ($action -eq 'open') {
      if ($failMarker -and $target -and $target.Contains($failMarker)) {
        return [ordered]@{ ok = $false; error = ('simulated open failure: ' + $target) }
      }
      $data.opened = $true
      $data.name = [System.IO.Path]::GetFileName($target)
    } elseif ($action -eq 'save_as') {
      $dir = [System.IO.Path]::GetDirectoryName($target)
      if ($dir -and -not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Force -Path $dir | Out-Null }
      [System.IO.File]::WriteAllText($target, 'FAKEDWG', $utf8)
      $data.path = $target
      $data.bytes = 7
    } elseif ($action -eq 'export_dxf') {
      $dir = [System.IO.Path]::GetDirectoryName($target)
      if ($dir -and -not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Force -Path $dir | Out-Null }
      [System.IO.File]::WriteAllText($target, ('0' + [string][char]10 + 'EOF'), $utf8)
      $data.path = $target
      $data.bytes = 5
      $data.validDxf = $true
    } elseif ($action -eq 'export_pdf') {
      $dir = [System.IO.Path]::GetDirectoryName($target)
      if ($dir -and -not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Force -Path $dir | Out-Null }
      # A2: write a REAL PDF fixture (generated by pdf-tools.js in the test) so
      # the host read-back/crop path runs offline. The paperSize and the
      # fake-only testFixture argument pick which page the device "produced".
      $media = [string]$a.paperSize
      $fixtureChoice = [string]$a.testFixture
      $requested = $null
      $sizeMatch = [regex]::Match($media, '\(([0-9.]+)_x_([0-9.]+)_MM\)')
      if ($sizeMatch.Success) { $requested = @([double]$sizeMatch.Groups[1].Value, [double]$sizeMatch.Groups[2].Value) }
      if ($fixtureChoice -eq 'clip') {
        return [ordered]@{ ok = $false; error = 'PLOT_CONTENT_CLIPPED: simulated overflow for the host error mapping' }
      }
      $fixture = 'a3-page'
      if ($fixtureChoice) { $fixture = $fixtureChoice }
      elseif ($a.autoFitPaper -eq $true) { $fixture = 'a1-centered-a2' }
      elseif ($media -match '594\.00_x_420\.00') { $fixture = 'a2-full' }
      Copy-Item -LiteralPath (Join-Path ([string]$env:DSH_FAKE_PDF_DIR) ($fixture + '.pdf')) -Destination $target -Force
      $data.path = $target
      $data.validPdf = $true
      $data.media = $media
      $data.mediaRequested = $media
      $data.requestedPageSizeMm = $requested
      $data.plotPageSizeMm = $requested
      $data.engine = 'command-line'
      if ($a.autoFitPaper -eq $true) {
        $data.autoFitPaper = [ordered]@{
          applied            = $true
          requestedMedia     = $media
          plotMedia          = 'ISO_A1_(841.00_x_594.00_MM)'
          requestedPageSizeMm = $requested
          plotPageSizeMm     = @(841, 594)
          cropTargetMm       = $requested
          marginMm           = 0
        }
      }
      # A1: echo the plot-answer values back the way the real worker does, so the
      # host's return-field mapping can be asserted end to end.
      $data.plotWithLineweights = $a.plotWithLineweights
      $data.plotWithPlotStyles = $a.plotWithPlotStyles
      $data.styleSheet = $a.plotStyle
      $data.plotAnswersVersion = 2
      # A3: the real worker plots a raster preview next to the PDF when asked; the
      # host must then replace it with a render of the delivered page.
      if ($a.previewPng -eq $true) {
        $pngTarget = [System.IO.Path]::ChangeExtension($target, '.png')
        Copy-Item -LiteralPath ([string]$env:DSH_FAKE_PNG_SRC) -Destination $pngTarget -Force
        $data.previewPng = $pngTarget
        $data.previewBytes = (Get-Item -LiteralPath $pngTarget).Length
      }
    } elseif ($action -eq 'close') {
      $data.name = $target
      $data.discarded = [bool]$a.discard
    } elseif ($action -eq 'list') {
      $data.documents = @()
    }
  } elseif ($op -eq 'layouts') {
    $data.layouts = @([ordered]@{ name = 'Sheet'; isModel = $false })
    $data.activeLayout = 'Model'
  } elseif ($op -eq 'batch_plot') {
    # A3: the model-mode batch plot. Every "plot" is a real PDF fixture so the
    # host's crop + preview-from-PDF path runs for real; the raster preview is
    # produced only when asked, exactly like the real worker.
    $outDir = [string]$a.outputDir
    if ($outDir -and -not (Test-Path -LiteralPath $outDir)) { New-Item -ItemType Directory -Force -Path $outDir | Out-Null }
    $names = @()
    if ($null -ne $a.drawings) { $names = @($a.drawings) }
    elseif ($null -ne $a.paths) { $names = @($a.paths) }
    $results = @()
    $index = 0
    foreach ($name in $names) {
      $index += 1
      $text = [string]$name
      if (-not $text) { continue }
      $base = [System.IO.Path]::GetFileNameWithoutExtension($text)
      if (-not $base) { $base = 'drawing' + $index }
      $pdfPath = Join-Path $outDir ($base + '.pdf')
      Copy-Item -LiteralPath (Join-Path ([string]$env:DSH_FAKE_PDF_DIR) 'a3-page.pdf') -Destination $pdfPath -Force
      $entry = [ordered]@{
        name = [System.IO.Path]::GetFileName($text)
        path = $text
        pdfPath = $pdfPath
        bytes = (Get-Item -LiteralPath $pdfPath).Length
        widthMm = 380
        heightMm = 250
        drawingWidthMm = 380
        drawingHeightMm = 250
        units = 'mm'
        sheet = 'A3'
        plotSheet = 'A3'
        media = 'ISO_A3_(420.00_x_297.00_MM)'
        devicePageSizeMm = @(420, 297)
        orientation = 'landscape'
        scale = '1:1'
        plotWithLineweights = $a.plotWithLineweights
        plotWithPlotStyles = $a.plotWithPlotStyles
        styleSheet = $a.plotStyle
        plotAnswersVersion = 2
        temporaryCopy = $false
        sourceUntouched = $false
        title = ''
        titleSource = ''
      }
      if ($a.previewPng -eq $true) {
        $previewDir = Join-Path $outDir ([string][char]0x9884 + [string][char]0x89C8)
        if (-not (Test-Path -LiteralPath $previewDir)) { New-Item -ItemType Directory -Force -Path $previewDir | Out-Null }
        $pngPath = Join-Path $previewDir ($base + '.png')
        Copy-Item -LiteralPath ([string]$env:DSH_FAKE_PNG_SRC) -Destination $pngPath -Force
        $entry['pngPath'] = $pngPath
        $entry['pngBytes'] = (Get-Item -LiteralPath $pngPath).Length
        $entry['pngSize'] = 'fhd'
      }
      $results += $entry
    }
    $data.results = $results
    $data.failures = @()
    $data.total = $results.Count
    $data.done = $results.Count
    $data.plotAnswersVersion = 2
  } elseif ($op -eq 'plot_style') {
    # A4 (N9): per-layout paper facts. DSH_FAKE_PLOT_REJECT=1 simulates a layout
    # whose device ("OneNote (Desktop)") rejects ISO media; switchDevice=true then
    # switches it to DWG To PDF.pc3 and the same sheet applies.
    $action = ([string]$a.action).ToLowerInvariant()
    $styleText = [string]$a.style
    $layoutName = 'Model'
    if ($null -ne $a.layouts) { $layoutName = [string]@($a.layouts)[0] }
    $media = ''
    if ($a.paper) {
      $paperText = ([string]$a.paper).ToUpperInvariant()
      if ($paperText -eq 'A2') { $media = 'ISO_A2_(594.00_x_420.00_MM)' }
      elseif ($paperText -eq 'A3') { $media = 'ISO_A3_(420.00_x_297.00_MM)' }
      elseif ($paperText -eq 'A4') { $media = 'ISO_A4_(297.00_x_210.00_MM)' }
      else { $media = 'ISO_' + $paperText + '_(594.00_x_420.00_MM)' }
    }
    $forceReject = ([string]$env:DSH_FAKE_PLOT_REJECT_FILE) -and [System.IO.File]::Exists([string]$env:DSH_FAKE_PLOT_REJECT_FILE)
    $mediaRejected = $false
    $paperApplied = $null
    $deviceName = 'DWG To PDF.pc3'
    $deviceSwitched = $false
    if ($media) {
      if (-not $forceReject) {
        $paperApplied = $true
      } elseif ($a.switchDevice -eq $true) {
        $paperApplied = $true
        $deviceSwitched = $true
      } else {
        $paperApplied = $false
        $mediaRejected = $true
        $deviceName = 'OneNote (Desktop)'
      }
    }
    $savedValue = $false
    if ($null -ne $a.save) { $savedValue = [bool]$a.save }
    $layoutResult = [ordered]@{
      name                = $layoutName
      style               = $styleText
      plotWithPlotStyles  = $a.plotWithPlotStyles
      plotWithLineweights = $a.plotWithLineweights
      scaleLineweights    = $a.scaleLineweights
      showPlotStyles      = $a.showPlotStyles
      canonicalMediaName  = $(if ($paperApplied -eq $true) { $media } elseif ($media) { 'Letter' } else { '' })
      plotRotation        = 0
      paperRequested      = $(if ($media) { $media } else { $null })
      paperApplied        = $paperApplied
      mediaRejected       = $mediaRejected
      deviceName          = $deviceName
      deviceSwitched      = $deviceSwitched
    }
    $data.action     = 'apply'
    $data.style      = $styleText
    $data.files      = @([ordered]@{
        path = 'C:\fake\test.dwg'; name = 'test.dwg'; openedByTool = $false
        saved = $savedValue; saveError = $null; changed = $true
        layouts = @($layoutResult); backup = $null; saveSkipped = $null
      })
    $data.paperRequested = $(if ($media) { $media } else { $null })
    $data.paperApplied   = $paperApplied
    $data.mediaRejected  = $mediaRejected
    $data.deviceName     = $deviceName
    $data.switchDevice   = ($a.switchDevice -eq $true)
    $data.saved      = $savedValue
    $data.save       = $(if ($null -ne $a.save) { [bool]$a.save } else { $false })
    $data.dryRun     = ($a.dryRun -eq $true)
    $data.failures   = @()
    $data.saveErrors = @()
    $data.closed     = @()
    $data.leftOpen   = @()
    $data.styles     = [ordered]@{ dirs = @(); ctb = @('monochrome.ctb'); stb = @() }
  } elseif ($op -eq 'preview') {
    $target = [string]$a.path
    $dir = [System.IO.Path]::GetDirectoryName($target)
    if ($dir -and -not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Force -Path $dir | Out-Null }
    Copy-Item -LiteralPath ([string]$env:DSH_FAKE_PNG_SRC) -Destination $target -Force
    $data.path = $target
    $data.width = 8
    $data.height = 8
    $data.validPng = $true
    $data.extents = [ordered]@{ min = @(0, 0); max = @(8, 8); widthMm = 8; heightMm = 8 }
    $data.plotWithLineweights = $a.plotWithLineweights
    $data.plotAnswersVersion = 2
  } elseif ($op -eq 'fonts') {
    $data.missingCount = 0
    $data.styles = @()
  } elseif ($op -eq 'fingerprint') {
    $data.path = ''
    $data.name = 'test'
    $data.saved = $true
    $data.dbmod = 0
    $data.modelSpaceCount = 0
    $data.paperSpaceCount = 0
    $data.fileSize = 0
    $data.fileMtime = 0
    $data.activeLayout = 'Model'
    if ($a.counts -eq $true) {
      # A2: only an explicit counts:true pays for the counters (the read-cache
      # fingerprint stays the cheap shape).
      $countPath = [string]$env:DSH_FAKE_COUNTS
      $fixture = Read-CountFixture $countPath
      if ($fixture.fail) { return [ordered]@{ ok = $false; error = 'simulated counts failure' } }
      $fixture.calls = [int]$fixture.calls + 1
      Save-CountFixture $countPath $fixture
      if ($fixture.failAfter -and $fixture.calls -ge 2) { return [ordered]@{ ok = $false; error = 'simulated counts failure' } }
      $data.name = [string]$fixture.name
      $data.path = [string]$fixture.path
      $data.counts = [ordered]@{
        entities = [int]$fixture.entities
        text = [int]$fixture.text
        layers = [int]$fixture.layers
        blocks = [int]$fixture.blocks
      }
    }
    if ($a.counts -ne $true) {
      # v0.49.0 G3 R7: the new gear path reads the real target path + saved flag
      # through this read-only op. The marker is written only around gear cases.
      $gearTarget = Read-Gear-Target
      if ($gearTarget) {
        $data.path = $gearTarget
        $data.name = [System.IO.Path]::GetFileName($gearTarget)
        $data.saved = $true
      }
    }
  } elseif ($op -eq 'transaction') {
    # P2-A2: transaction begin/commit/rollback for the orphan/retry tests.
    # The marker file (not an env var) is used because the warm daemon keeps the
    # environment it was spawned with, while a file read per request can be
    # toggled by the test between calls.
    $failMarkerFile = [string]$env:DSH_FAKE_FAIL_TX_FILE
    if (($failMarkerFile -and [System.IO.File]::Exists($failMarkerFile)) -or [string]$env:DSH_FAKE_FAIL_TX -eq '1') {
      return [ordered]@{ ok = $false; error = 'simulated transaction failure' }
    }
    $action = ([string]$a.action).ToLowerInvariant()
    if ($action -eq 'begin') {
      $data.document = 'test.dwg'
      $data.path = ''
      $data.backup = $null
    }
    $data.action = $action
  } elseif ($op -eq 'status') {
    $data.connected = $true
    $data.document = [ordered]@{ name = 'test'; saved = $true; path = '' }
  } elseif ($op -eq 'bom_table') {
    # v0.49.0 G3: native gear parameter table. Only the new gear path calls this
    # op in this suite; rows are echoed as a real 3-column TEXT table response.
    $rowsIn = @($a.rows)
    $rowCount = $rowsIn.Count
    $cols = 0
    foreach ($r in $rowsIn) { $c = @($r).Count; if ($c -gt $cols) { $cols = $c } }
    $script:gearTableSeq = [int]$script:gearTableSeq + 1
    $data.handle = ('SHGT' + $script:gearTableSeq)
    $data.rows = $rowCount
    $data.columns = $cols
    $data.rowsCompleted = $rowCount
    $data.cellsWritten = $rowCount * $cols
    $data.layer = 'TEXT'
    $data.insertion = @($a.insertion)
    $data.backup = $null
  } elseif ($op -eq 'draw' -and ([string](Read-Gear-Target)) -ne '' -and $null -ne $a.entities) {
    # v0.49.0 G3: the new gear path validates created handles strictly; return
    # one uppercase handle per requested entity. Only active while the target
    # marker exists (the gear cases), so other draw-tool tests keep old behavior.
    $entityCount = @($a.entities).Count
    $script:gearDrawSeq = [int]$script:gearDrawSeq + 1
    $items = @()
    for ($i = 0; $i -lt $entityCount; $i++) {
      $items += [ordered]@{ handle = ('SHGD{0}H{1}' -f $script:gearDrawSeq, $i); type = [string]$a.entities[$i].type }
    }
    $data.created = $items
    $data.failed = @()
    $data.count = $entityCount
    $data.action = 'draw'
    $data.backup = $null
  } elseif ($op -eq 'edit' -and ([string](Read-Gear-Target)) -ne '') {
    # v0.49.0 G3 cleanup path: the new gear path deletes only the handles it
    # created via edit {action:'delete'}; report every one deleted.
    $handles = @($a.handles)
    $data.action = [string]$a.action
    $data.matched = $handles.Count
    $data.okCount = $handles.Count
    $data.failedCount = 0
    $data.results = @()
    $data.backup = $null
  } elseif ($op -eq 'edit' -or $op -eq 'clean' -or $op -eq 'draw' -or $op -eq 'text') {
    # A2: a simulated drawing write. It mutates the counter fixture so the host's
    # after-probe differs from its before-probe; a dry run touches nothing.
    $countPath = [string]$env:DSH_FAKE_COUNTS
    $fixture = Read-CountFixture $countPath
    if ($fixture.failWrite) { return [ordered]@{ ok = $false; error = 'simulated write failure' } }
    if ($a.dryRun -ne $true) {
      $fixture.entities = [int]$fixture.entities + [int]$fixture.writeDelta
      if ($fixture.switchOnWrite) {
        $fixture.name = 'switched.dwg'
        $fixture.path = 'C:\fake\switched.dwg'
      }
      Save-CountFixture $countPath $fixture
    }
    $data.action = [string]$a.action
    $data.written = ($a.dryRun -ne $true)
    # A3: echo whether the worker was asked to preview (the host's timeline chip
    # and the dry-run assertions read this).
    $data.dryRun = ($a.dryRun -eq $true)
  }
  # v0.45.1 B4: mimic the real worker's drawing-routing facts. A request that names
  # an open drawing reports which drawing was activated (routedTo) and which one is
  # active again when the call ends (activeDrawing). The legacy marker file turns
  # this off, simulating an older worker that sends neither field.
  $legacyRouting = [string]$env:DSH_FAKE_LEGACY_ROUTING_FILE
  if ($a.drawing -and -not ($legacyRouting -and [System.IO.File]::Exists($legacyRouting))) {
    $data.routedTo = [string]$a.drawing
    $data.activeDrawing = 'test.dwg'
  }
  return [ordered]@{ ok = $true; data = $data }
}

if ($RequestFile) {
  $req = [System.IO.File]::ReadAllText($RequestFile, $utf8) | ConvertFrom-Json
  Write-Out (Handle-Request $req)
  exit 0
}
$script:Reader = New-Object System.IO.StreamReader([Console]::OpenStandardInput(), $utf8)
while ($true) {
  $line = $script:Reader.ReadLine()
  if ($null -eq $line) { break }
  if (-not $line.Trim()) { continue }
  $req = $line | ConvertFrom-Json
  $payload = Handle-Request $req
  if ($null -ne $req.id) { $payload.id = [int]$req.id }
  Write-Out $payload
}
`, 'ascii')

process.env.DSH_AUTO_CAD_WORKER = fakeWorker
process.env.DSH_FAKE_LOG = logPath
process.env.DSH_FAKE_PNG_SRC = pngSource
process.env.DSH_FAKE_FAIL_OPEN = 'FAIL_OPEN'
// The warm daemon inherits this env at spawn; the *file* it points at is toggled
// per call by the transaction-state tests (see the fake worker's transaction op).
const txFailMarker = path.join(tempDir, 'fail-transaction.flag')
process.env.DSH_FAKE_FAIL_TX_FILE = txFailMarker
// A2: the JSON fixture behind the fake fingerprint counts:true. Written per case.
const countFixturePath = path.join(tempDir, 'counts.json')
process.env.DSH_FAKE_COUNTS = countFixturePath
// A4 (N9): while this file exists, the fake plot device rejects ISO media; the
// test toggles it per case (a file, not an env var, because the warm daemon keeps
// the environment it was spawned with).
const plotRejectMarker = path.join(tempDir, 'plot-media-rejected.flag')
process.env.DSH_FAKE_PLOT_REJECT_FILE = plotRejectMarker
// v0.49.0 G3: while this marker exists the fake worker answers the new gear
// path's fingerprint (real target path + saved:true), bom_table and draw with
// strict created handles. It is written only around the two gear cases below.
const gearTargetMarker = path.join(tempDir, 'gear-target.flag')
process.env.DSH_FAKE_GEAR_TARGET_FILE = gearTargetMarker
// v0.45.1 B2: fixtures for the abort / recover / busy-retry cases. The paths are
// fixed here (the daemon inherits them); the files are written per case.
const abortFixturePath = path.join(tempDir, 'abort-fixture.json')
const recoverFixturePath = path.join(tempDir, 'recover-fixture.json')
const busyFixturePath = path.join(tempDir, 'busy-fixture.json')
const hangMarkerPath = path.join(tempDir, 'hang.flag')
process.env.DSH_FAKE_ABORT_FILE = abortFixturePath
process.env.DSH_FAKE_RECOVER_FILE = recoverFixturePath
process.env.DSH_FAKE_BUSY_FILE = busyFixturePath
process.env.DSH_FAKE_HANG_FILE = hangMarkerPath
// v0.45.1 B4: while this file exists the fake worker behaves like an OLD worker
// that does not send routedTo/activeDrawing (compatibility case).
const legacyRoutingMarker = path.join(tempDir, 'legacy-routing.flag')
process.env.DSH_FAKE_LEGACY_ROUTING_FILE = legacyRoutingMarker
// v0.45.1 B4 review M1: while this file exists, any routed request fails like an
// AutoCAD that does not answer automation (host must report AUTOCAD_BUSY).
const routeBusyMarker = path.join(tempDir, 'route-busy.flag')
process.env.DSH_FAKE_ROUTE_BUSY_FILE = routeBusyMarker
process.env.DSH_AUTO_CAD_NO_PWSH7_NOTICE = '1'
process.env.DSH_AUTO_CAD_NO_DIAGNOSTICS = '1'
process.env.LOCALAPPDATA = path.join(tempDir, 'localappdata')
delete process.env.DSH_AUTO_CAD_NO_DAEMON
delete process.env.DSH_AUTO_CAD_NO_BACKUP

// A2: real PDF fixtures for the fake export_pdf. The fake worker copies one to
// the target so the host's analyzePdfContent/cropPdf read-back runs for real.
const pdfFixtureDir = path.join(tempDir, 'pdf-fixtures')
mkdirSync(pdfFixtureDir, { recursive: true })
const mmToPt = 72 / 25.4
function pageFixture(widthMm, heightMm, items) {
  return createTextPdfPage(items, { widthPt: widthMm * mmToPt, heightPt: heightMm * mmToPt })
}
const fullDiagonal = (widthMm, heightMm) => ([{
  type: 'rule',
  x1: 0,
  y1: 0,
  x2: widthMm * mmToPt,
  y2: heightMm * mmToPt,
  width: 1,
}])
const pdfFixtures = {
  // The real device pages are a few 0.1 mm larger than the nominal name; the
  // host tolerance is 0.5 mm, so nominal pages exercise the same path.
  'a2-full.pdf': pageFixture(594, 420, fullDiagonal(594, 420)),
  'a3-page.pdf': pageFixture(420, 297, fullDiagonal(420, 297)),
  // Content that only covers ~8% of an A2 page: N1's "looks normal but empty" signal.
  'a2-small.pdf': pageFixture(594, 420, [{ type: 'rule', x1: 100 * mmToPt, y1: 100 * mmToPt, x2: 300 * mmToPt, y2: 200 * mmToPt, width: 1 }]),
  // The autoFitPaper plot: an A1 page with the 594x420 drawing centered on it.
  'a1-centered-a2.pdf': pageFixture(841, 594, [{
    type: 'rule',
    x1: (841 - 594) / 2 * mmToPt,
    y1: (594 - 420) / 2 * mmToPt,
    x2: (841 + 594) / 2 * mmToPt,
    y2: (594 + 420) / 2 * mmToPt,
    width: 1,
  }]),
  'garbage.pdf': Buffer.from('%PDF-1.4 fake', 'ascii'),
}
for (const [name, buffer] of Object.entries(pdfFixtures)) writeFileSync(path.join(pdfFixtureDir, name), buffer)
process.env.DSH_FAKE_PDF_DIR = pdfFixtureDir

const originalCwd = process.cwd()
process.chdir(tempDir)

function clearLog() {
  try { rmSync(logPath, { force: true }) } catch { /* first run */ }
}
function readLog() {
  if (!existsSync(logPath)) return []
  return readFileSync(logPath, 'utf8').split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line))
}
function requestsOf(log, op, action) {
  return log.filter(item => item.op === op && (!action || String(item.args?.action ?? '').toLowerCase() === action))
}

let internals
try {
  internals = (await import('../index.js')).__test
} catch (error) {
  console.error(`cannot load index.js: ${error.message}`)
  rmSync(tempDir, { recursive: true, force: true })
  process.exit(1)
}

const exec = { signal: undefined }
// Long-lived helper processes started by tests (e.g. a "live other session" pid).
const liveProbes = []
async function runTool(name, args) {
  return internals.runTool(internals.findTool(name), args, exec)
}
/**
 * v0.45.1 B4 test hygiene: the host writes %TEMP%/dsh-cad-recover-needed-<tag>.json
 * when it kills a worker or a call times out. The watchdog / user-cancel cases in
 * this suite simulate exactly that, and a leftover marker whose host process has
 * exited is treated as "recoverable" by the NEXT real-machine session (it will
 * press Esc and may report a phantom stuck AutoCAD). Remove only OUR markers.
 */
function clearOwnRecoverMarkers() {
  let own = ''
  try { own = internals.sessionId() } catch { own = '' }
  if (!own) return
  try {
    for (const name of readdirSync(os.tmpdir())) {
      if (!/^dsh-cad-recover-needed.*\.json$/.test(name)) continue
      const file = path.join(os.tmpdir(), name)
      try {
        const record = JSON.parse(readFileSync(file, 'utf8'))
        if (String(record.sessionId ?? '') !== own) continue
        rmSync(file, { force: true })
      } catch { /* unreadable/legacy marker: leave it alone */ }
    }
  } catch { /* best effort */ }
}
function makeDwg(relative, content = 'FAKEDWG') {
  const full = path.join(tempDir, relative)
  mkdirSync(path.dirname(full), { recursive: true })
  writeFileSync(full, content, 'ascii')
  return full
}

try {
  // ---------------------------------------------------------- C1: batch plot
  // 1) A directory passed as a DWG path must be rejected on the host, before
  //    any close request could reach the worker.
  clearLog()
  const directoryInput = path.join(tempDir, 'input-dir')
  mkdirSync(directoryInput, { recursive: true })
  let directoryRejected = ''
  try {
    await runTool('cad_batch_plot', { paths: [directoryInput], layouts: ['all'], merge: false })
  } catch (error) {
    directoryRejected = String(error?.message ?? error)
  }
  checkTrue('batch plot rejects a directory path', /不是 DWG 文件/.test(directoryRejected))
  check('batch plot: no close request for rejected directory', requestsOf(readLog(), 'file', 'close').length, 0)

  // 2) The original bug trigger: open fails after the copy. The host must not
  //    send a bare close (worker would close ActiveDocument and discard it).
  clearLog()
  const failingDwg = makeDwg('FAIL_OPEN.dwg')
  let openFailure = ''
  try {
    await runTool('cad_batch_plot', { paths: [failingDwg], layouts: ['all'], merge: false })
  } catch (error) {
    openFailure = String(error?.message ?? error)
  }
  checkTrue('batch plot reports the simulated open failure', /simulated open failure/.test(openFailure))
  const failedOpenCloses = requestsOf(readLog(), 'file', 'close')
  check('batch plot: no close after a failed open', failedOpenCloses.length, 0)

  // 3) Normal layouts flow: every close is path-scoped (never a bare close).
  clearLog()
  const okDwg = makeDwg('ok.dwg')
  const layoutsResult = await runTool('cad_batch_plot', {
    paths: [okDwg],
    layouts: ['Sheet'],
    merge: false,
    previewPng: false,
  })
  checkTrue('layouts batch plot succeeds with the fake worker', layoutsResult.ok === true)
  const closeRequests = requestsOf(readLog(), 'file', 'close')
  checkTrue('layouts batch plot sends at least one close', closeRequests.length >= 1)
  checkTrue('every close request carries a path', closeRequests.every(item => typeof item.args?.path === 'string' && item.args.path.length > 0))
  check('layouts batch plot leaves the source DWG untouched', readFileSync(okDwg, 'ascii'), 'FAKEDWG')

  // ------------------------------------------------------- C1/H14: package
  clearLog()
  const packageOk = await runTool('cad_package', {
    name: 'pkg-ok',
    paths: [okDwg],
    pdf: false,
    dxf: false,
    zip: false,
    fontsCheck: false,
  })
  checkTrue('package succeeds with the fake worker', packageOk.ok === true)
  checkTrue('package close requests are all path-scoped', requestsOf(readLog(), 'file', 'close').every(item => typeof item.args?.path === 'string' && item.args.path.length > 0))

  clearLog()
  const sameA = makeDwg(path.join('A', '同名.dwg'), 'AAAA')
  const sameB = makeDwg(path.join('B', '同名.dwg'), 'BBBB')
  const sameNamePackage = await runTool('cad_package', {
    name: 'pkg-same',
    paths: [sameA, sameB],
    pdf: false,
    dxf: false,
    zip: false,
    fontsCheck: false,
  })
  check('same-name package counts both DWGs', sameNamePackage.counts?.dwg, 2)
  const stems = (sameNamePackage.nameMap ?? []).map(item => item.stem)
  check('same-name package uses distinct stems', new Set(stems.map(stem => stem.toLowerCase())).size, 2)
  const dwgDir = path.join(sameNamePackage.folder, 'DWG-2013')
  let dwgFiles = []
  try { dwgFiles = readdirSync(dwgDir) } catch { dwgFiles = [] }
  check('same-name package wrote two DWG files', dwgFiles.filter(name => name.toLowerCase().endsWith('.dwg')).length, 2)
  check('same-name package keeps source A intact', readFileSync(sameA, 'ascii'), 'AAAA')
  check('same-name package keeps source B intact', readFileSync(sameB, 'ascii'), 'BBBB')

  // H14: dwgVersion never reaches output paths.
  let badVersion = ''
  try {
    await runTool('cad_package', { paths: [okDwg], dwgVersion: '2013/../../x', pdf: false })
  } catch (error) {
    badVersion = String(error?.message ?? error)
  }
  checkTrue('package rejects a path-like dwgVersion', /dwgVersion/.test(badVersion))

  // ------------------------------------------------------- H17: preview path
  clearLog()
  const sentinel = path.join(tempDir, 'evil.dwg')
  writeFileSync(sentinel, 'ORIGINAL', 'ascii')
  const previewResult = await runTool('cad_preview', { path: sentinel, view: 'extents', refresh: true })
  checkTrue('preview returns ok', previewResult.ok === true)
  check('preview never overwrites the .dwg path', readFileSync(sentinel, 'ascii'), 'ORIGINAL')
  checkTrue('preview wrote a .png file instead', existsSync(`${sentinel}.png`))
  const previewRequests = requestsOf(readLog(), 'preview')
  checkTrue('preview request path ends with .png', previewRequests.length > 0 && previewRequests.every(item => /\.png$/i.test(String(item.args?.path ?? ''))))

  // Window crop writes back to the PNG target, not to the caller path.
  const sentinel2 = path.join(tempDir, 'evil2.dwg')
  writeFileSync(sentinel2, 'ORIGINAL2', 'ascii')
  await runTool('cad_preview', { path: sentinel2, window: [0, 0, 4, 4], refresh: true })
  check('window preview never overwrites the .dwg path', readFileSync(sentinel2, 'ascii'), 'ORIGINAL2')
  checkTrue('window preview wrote a .png file', existsSync(`${sentinel2}.png`))

  // ----------------------------------------- H15: command backup decision
  // v0.45.1 B1 tightened the host pre-check: every element must be a complete
  // command, so the old "_.REDRAW\r_ERASE\r_ALL" fixture is now refused (its
  // bare _ERASE line still needs input). The backup decision must still see the
  // mutating ERASE hidden behind a complete line and skip the read-only path.
  clearLog()
  await runTool('cad_command', { commands: ['_.REDRAW\r_ERASE _ALL'] })
  const hiddenCommand = requestsOf(readLog(), 'command').pop()
  checkTrue('hidden ERASE command is not classified read-only', hiddenCommand?.args?.readOnly === false)
  checkTrue('hidden ERASE command gets a backup dir', typeof hiddenCommand?.args?.backupDir === 'string' && hiddenCommand.args.backupDir.length > 0)

  clearLog()
  await runTool('cad_command', { commands: ['_.ZOOM _E'] })
  const readOnlyCommand = requestsOf(readLog(), 'command').pop()
  checkTrue('ZOOM is classified read-only', readOnlyCommand?.args?.readOnly === true)
  check(('ZOOM skips the backup dir'), readOnlyCommand?.args?.backupDir === undefined, true)

  // --------------------------------------- B3: backup matrix (fake worker)
  // v0.45.1 B3.1: the host must send backupDir for exactly the calls the policy
  // marks as writes, and never for dry runs / memory-only saves. The fake worker
  // logs every request, so these assertions read the host-side decision directly.
  clearLog()
  await runTool('cad_lisp', { code: '(princ 1)' })
  const defaultLisp = requestsOf(readLog(), 'lisp').pop()
  checkTrue('B3.2: cad_lisp sends a backup dir by default',
    typeof defaultLisp?.args?.backupDir === 'string' && defaultLisp.args.backupDir.length > 0)
  clearLog()
  await runTool('cad_lisp', { code: '(princ 1)', noBackup: true })
  check('B3.2: cad_lisp noBackup sends no backup dir', requestsOf(readLog(), 'lisp').pop()?.args?.backupDir, undefined)

  clearLog()
  const saveResult = await runTool('cad_file', { action: 'save' })
  const saveRequest = requestsOf(readLog(), 'file', 'save').pop()
  checkTrue('B3.3: cad_file save sends a backup dir', typeof saveRequest?.args?.backupDir === 'string')
  check('B3.3: cad_file save always reports a backup slot', saveResult.backup, null)
  checkTrue('B3.3: cad_file save explains there was no backup', /备份/.test(String(saveResult.hint ?? '')))
  clearLog()
  await runTool('cad_file', { action: 'save_as', path: path.join(tempDir, 'b3-new.dwg') })
  check('B3.3: save_as sends no backup dir', requestsOf(readLog(), 'file', 'save_as').pop()?.args?.backupDir, undefined)
  clearLog()
  await runTool('cad_file', { action: 'clear' })
  checkTrue('B3.1: file clear keeps its backup dir', typeof requestsOf(readLog(), 'file', 'clear').pop()?.args?.backupDir === 'string')

  // B3.4: memory-only applies must not copy a DWG.
  clearLog()
  await runTool('cad_plot_style', { action: 'apply', style: 'none', save: false })
  check('B3.4: plot_style save:false sends no backup dir', requestsOf(readLog(), 'plot_style').pop()?.args?.backupDir, undefined)
  clearLog()
  await runTool('cad_plot_style', { action: 'apply', style: 'none', save: true })
  checkTrue('B3.4: plot_style save:true sends a backup dir', typeof requestsOf(readLog(), 'plot_style').pop()?.args?.backupDir === 'string')
  clearLog()
  await runTool('cad_plot_style', { action: 'apply', style: 'none' })
  check('B3.4: the active drawing defaults to memory-only (no backup)', requestsOf(readLog(), 'plot_style').pop()?.args?.backupDir, undefined)
  clearLog()
  await runTool('cad_plot_style', { action: 'apply', style: 'none', paths: [makeDwg('b3-plot-a.dwg')] })
  checkTrue('B3.4: batch paths default to save -> backup dir', typeof requestsOf(readLog(), 'plot_style').pop()?.args?.backupDir === 'string')
  clearLog()
  await runTool('cad_plot_style', { action: 'apply', style: 'none', paths: [makeDwg('b3-plot-b.dwg')], save: false })
  check('B3.4: batch with explicit save:false sends no backup dir', requestsOf(readLog(), 'plot_style').pop()?.args?.backupDir, undefined)
  clearLog()
  await runTool('cad_plot_style', { action: 'apply', style: 'none', dryRun: true })
  check('B3.4: a plot_style dry run sends no backup dir', requestsOf(readLog(), 'plot_style').pop()?.args?.backupDir, undefined)

  clearLog()
  await runTool('cad_standard', { action: 'apply', save: false })
  check('B3.4: standard save:false sends no backup dir', requestsOf(readLog(), 'standard').pop()?.args?.backupDir, undefined)
  clearLog()
  await runTool('cad_standard', { action: 'apply' })
  checkTrue('B3.4: standard apply (save default) sends a backup dir', typeof requestsOf(readLog(), 'standard').pop()?.args?.backupDir === 'string')

  // Dry runs stay backup-free; a real write still gets one.
  clearLog()
  await runTool('cad_clean', { dryRun: true })
  check('B3.1: clean dry run sends no backup dir', requestsOf(readLog(), 'clean').pop()?.args?.backupDir, undefined)
  clearLog()
  await runTool('cad_clean', {})
  checkTrue('B3.1: clean sends a backup dir', typeof requestsOf(readLog(), 'clean').pop()?.args?.backupDir === 'string')

  // B3.5: the new capture force flag reaches the worker; default stays omitted.
  clearLog()
  await runTool('cad_snapshot', { action: 'capture', force: true })
  check('B3.5: capture force reaches the worker', requestsOf(readLog(), 'snapshot_capture').pop()?.args?.force, true)
  clearLog()
  await runTool('cad_snapshot', { action: 'capture' })
  check('B3.5: capture without force omits it', requestsOf(readLog(), 'snapshot_capture').pop()?.args?.force, undefined)

  // Global off switch beats every policy row.
  process.env.DSH_AUTO_CAD_NO_BACKUP = '1'
  try {
    clearLog()
    await runTool('cad_lisp', { code: '(princ 1)' })
    check('B3 global NO_BACKUP: cad_lisp sends no backup dir', requestsOf(readLog(), 'lisp').pop()?.args?.backupDir, undefined)
    clearLog()
    await runTool('cad_file', { action: 'save' })
    check('B3 global NO_BACKUP: cad_file save sends no backup dir', requestsOf(readLog(), 'file', 'save').pop()?.args?.backupDir, undefined)
  } finally {
    delete process.env.DSH_AUTO_CAD_NO_BACKUP
  }

  // =====================================================================
  // P2 audit regressions (host, fake worker): A1-2/#94 defaults, A1-3
  // extension forcing and "acadPath fails before PowerShell starts".
  // =====================================================================
  // K1: every worker request must carry the session identity so two sessions
  // cannot share %TEMP% journals. The ZOOM request above is still in the log.
  const loggedRequests = readLog()
  checkTrue('K1: every worker request carries a sessionTag', loggedRequests.length > 0
    && loggedRequests.every(item => item.sessionTag === internals.sessionTag()))
  checkTrue('K1: every worker request carries a sessionId', loggedRequests.every(item => item.sessionId === internals.sessionId()))
  check('K1: the session tag is 12 hex chars', /^[0-9a-f]{12}$/.test(internals.sessionTag()), true)

  // ------------------------- B1: prompt commands are refused on the host (fake)
  // v0.45.1 B1: a command that would wedge AutoCAD must never reach the worker and
  // must never cost a backup copy. The fake worker logs everything, so both facts
  // are read directly: zero `command` requests and zero new files under 备份.
  const backupFilesUnder = () => {
    try {
      return readdirSync(tempDir, { recursive: true }).filter(name => String(name).split(path.sep).includes('备份'))
    } catch { return [] }
  }
  const b1BackupsBefore = backupFilesUnder().length
  clearLog()
  let b1PlotError = ''
  let b1PlotCode = ''
  try {
    await runTool('cad_command', { commands: ['_.-PLOT _Y'], timeoutSeconds: 5 })
  } catch (error) {
    b1PlotError = String(error?.message ?? error)
    b1PlotCode = String(error?.code ?? '')
  }
  checkTrue('B1: -PLOT is refused on the host', /拒绝发送/.test(b1PlotError))
  checkTrue('B1: the refusal names cad_file export_pdf', /export_pdf/.test(b1PlotError))
  check('B1: the refusal carries INVALID_ARGUMENT', b1PlotCode, 'INVALID_ARGUMENT')
  check('B1: the refused command never reaches the worker', requestsOf(readLog(), 'command').length, 0)
  check('B1: the refusal creates no DWG backup', backupFilesUnder().length, b1BackupsBefore)

  clearLog()
  let b1SplitError = ''
  try {
    await runTool('cad_command', { commands: ['_.ZOOM', '_E'] })
  } catch (error) {
    b1SplitError = String(error?.message ?? error)
  }
  checkTrue('B1.2: a split multi-element sequence is refused', /拒绝发送/.test(b1SplitError))
  check('B1.2: the split sequence never reaches the worker', requestsOf(readLog(), 'command').length, 0)

  // ---------------------------------------------- v0.45.1 B2: abort / recover
  // (a) cad_connect {recover:true} must surface the worker's evidence and add the
  // Chinese verdict instead of the old unconditional recovered:true.
  const clearB2Fixtures = () => {
    for (const file of [abortFixturePath, recoverFixturePath, busyFixturePath, hangMarkerPath]) {
      try { rmSync(file, { force: true }) } catch { /* first run */ }
    }
  }
  clearB2Fixtures()
  clearLog()
  const recoverClean = await runTool('cad_connect', { recover: true })
  check('B2.2: a clean recovery reports recovered=true', recoverClean.recovered, true)
  check('B2.2: the live before snapshot is passed through', recoverClean.before, null)
  check('B2.2: the after snapshot is passed through', recoverClean.after?.model, 2)
  check('B2.2: the delta is passed through', JSON.stringify(recoverClean.delta), JSON.stringify({ model: 0, paper: 0, namedObjects: 0 }))
  check('B2.2: documentDirty=false is passed through', recoverClean.documentDirty, false)
  check('B2.2: countsCompared is passed through', recoverClean.countsCompared, true)
  check('B2.2: the verdict is exposed on the result', recoverClean.recoveryLevel, 'ok')
  checkTrue('B2.2: the verdict says the counters matched', /已解卡/.test(String(recoverClean.recoveryVerdict ?? '')))
  check('B2.2: a clean recovery adds no warning',
    (recoverClean.warnings ?? []).filter(text => /未判定|无法证明|仍未解卡/.test(String(text))).length, 0)
  const recoverRequest = requestsOf(readLog(), 'connect').pop()
  check('B2.2: recover=true reaches the worker', recoverRequest?.args?.recover, true)

  // (b) A recovery that cannot prove the drawing is unchanged must warn and set
  // documentDirty; it is still a successful tool call (the connection worked).
  writeFileSync(recoverFixturePath, JSON.stringify({
    recovered: false,
    documentDirty: true,
    countsCompared: true,
    baselineSource: 'pre-op',
    before: null,
    preOp: { document: 'test.dwg', model: 1, paper: 0, namedObjects: 14, saved: true, op: 'lisp', at: '2026-12-12T06:00:00Z', ageSeconds: 8 },
    after: { document: 'test.dwg', model: 2, paper: 0, namedObjects: 14, saved: false },
    delta: { model: 1, paper: 0, namedObjects: 0 },
    attempts: [{ attempt: 1, cmdactive: 0, needed: true, attempted: true, lastPrompt: 'command: *cancel*', elapsedMs: 30 }],
  }), 'utf8')
  clearLog()
  const recoverDirty = await runTool('cad_connect', { recover: true })
  check('B2.2: a dirty recovery keeps ok=true', recoverDirty.ok, true)
  check('B2.2: a dirty recovery reports recovered=false', recoverDirty.recovered, false)
  check('B2.2: a dirty recovery reports documentDirty=true', recoverDirty.documentDirty, true)
  check('B2.2: a dirty recovery reports the pre-op baseline', recoverDirty.preOp?.op, 'lisp')
  check('B2.2: a dirty recovery reports the pre-op delta', recoverDirty.delta?.model, 1)
  check('B2.2: a dirty recovery warning is added', recoverDirty.recoveryLevel, 'warn')
  checkTrue('B2.2: the dirty warning names the changed counters',
    (recoverDirty.warnings ?? []).some(text => /计数变了|documentDirty|图元/.test(String(text))))
  clearB2Fixtures()

  // (c) AUTOCAD_BUSY on a read-only call: the host presses Esc through the abort
  // op, checks CMDACTIVE and only then retries (one abort, exactly one retry).
  writeFileSync(busyFixturePath, JSON.stringify({ remaining: 1 }), 'utf8')
  clearLog()
  const busyRecovered = await runTool('cad_query', { what: 'count', refresh: true })
  const busyLog = readLog()
  const busyOps = busyLog.filter(item => ['query', 'abort'].includes(item.op)).map(item => item.op)
  check('B2.3: a busy read-only call recovers and retries', busyRecovered.ok, true)
  check('B2.3: the abort op runs before the retry', busyOps.join(','), 'query,abort,query')
  checkTrue('B2.3: the caller is told the retry happened',
    (busyRecovered.warnings ?? []).some(text => /按 Esc\/Enter 解卡并重试成功/.test(String(text))))
  clearB2Fixtures()

  // (d) Still busy after the Esc: report the original busy error with the abort
  // evidence and do NOT fire the retry (it would fail the same way).
  writeFileSync(busyFixturePath, JSON.stringify({ remaining: 5 }), 'utf8')
  writeFileSync(abortFixturePath, JSON.stringify({ cmdactive: 1 }), 'utf8')
  clearLog()
  let stillBusyError = null
  try {
    await runTool('cad_query', { what: 'count', refresh: true })
  } catch (error) {
    stillBusyError = error
  }
  const stillBusyLog = readLog()
  check('B2.3: a still-busy AutoCAD keeps the AUTOCAD_BUSY code', stillBusyError?.code, 'AUTOCAD_BUSY')
  checkTrue('B2.3: the error reports the abort attempt',
    /已按 Esc 尝试解卡/.test(String(stillBusyError?.message ?? '')))
  check('B2.3: a still-busy AutoCAD is not retried', stillBusyLog.filter(item => item.op === 'query').length, 1)
  check('B2.3: exactly one abort was attempted', stillBusyLog.filter(item => item.op === 'abort').length, 1)
  clearB2Fixtures()

  // (d2) Unreadable CMDACTIVE after the Esc counts as "not confirmed": the classic
  // stuck shape hides the document, so a null reading must not trigger a retry.
  writeFileSync(busyFixturePath, JSON.stringify({ remaining: 5 }), 'utf8')
  writeFileSync(abortFixturePath, JSON.stringify({ cmdactive: 'null' }), 'utf8')
  clearLog()
  let unconfirmedError = null
  try {
    await runTool('cad_query', { what: 'count', refresh: true })
  } catch (error) {
    unconfirmedError = error
  }
  const unconfirmedLog = readLog()
  check('B2.3: an unreadable CMDACTIVE keeps the AUTOCAD_BUSY code', unconfirmedError?.code, 'AUTOCAD_BUSY')
  checkTrue('B2.3: the error says the idle state could not be confirmed',
    /仍未确认空闲/.test(String(unconfirmedError?.message ?? '')))
  check('B2.3: an unconfirmed idle state is not retried', unconfirmedLog.filter(item => item.op === 'query').length, 1)
  clearB2Fixtures()

  // (d3) A failing abort must keep the original busy verdict and must not claim a
  // retry happened.
  writeFileSync(busyFixturePath, JSON.stringify({ remaining: 5 }), 'utf8')
  writeFileSync(abortFixturePath, JSON.stringify({ fail: true }), 'utf8')
  clearLog()
  let abortFailedError = null
  try {
    await runTool('cad_query', { what: 'count', refresh: true })
  } catch (error) {
    abortFailedError = error
  }
  const abortFailedLog = readLog()
  check('B2.3: an abort failure keeps the AUTOCAD_BUSY code', abortFailedError?.code, 'AUTOCAD_BUSY')
  checkTrue('B2.3: an abort failure is named in the error',
    /自动按 Esc 解卡失败/.test(String(abortFailedError?.message ?? '')))
  check('B2.3: an abort failure does not retry', abortFailedLog.filter(item => item.op === 'query').length, 1)
  check('B2.3: an abort failure does not claim a retry',
    /已尝试自动恢复并重试一次/.test(String(abortFailedError?.message ?? '')), false)
  clearB2Fixtures()

  // (e) The host watchdog kills a wedged worker and then aborts once, so the next
  // call does not have to. The fake query sleeps 4 s; the real limit is 600 ms.
  writeFileSync(hangMarkerPath, 'hang', 'utf8')
  clearLog()
  let watchDogError = null
  try {
    await internals.runWorker('query', {}, undefined, 600, true, Date.now())
  } catch (error) {
    watchDogError = error
  }
  await new Promise(resolve => setTimeout(resolve, 1500))
  const watchDogLog = readLog()
  check('B2.3: the killed call reports TIMEOUT', watchDogError?.code, 'TIMEOUT')
  check('B2.3: the watchdog kill is followed by one abort',
    watchDogLog.filter(item => item.op === 'abort').length, 1)
  checkTrue('B2.3: the abort is requested after the killed query',
    watchDogLog.findIndex(item => item.op === 'abort') > watchDogLog.findIndex(item => item.op === 'query'))
  clearB2Fixtures()

  // (e2) A user cancel also releases AutoCAD (not only the watchdog).
  writeFileSync(hangMarkerPath, 'hang', 'utf8')
  clearLog()
  const cancelController = new AbortController()
  const cancelledCall = internals.runWorker('query', {}, cancelController.signal, 15000)
  setTimeout(() => cancelController.abort(), 150)
  let cancelledError = null
  try { await cancelledCall } catch (error) { cancelledError = error }
  await new Promise(resolve => setTimeout(resolve, 1500))
  const cancelledLog = readLog()
  checkTrue(`B2.3: a cancelled call rejects with 已取消（got ${JSON.stringify(cancelledError?.message ?? '')}）`,
    /已取消/.test(String(cancelledError?.message ?? '')))
  check('B2.3: a user cancel releases AutoCAD with one abort',
    cancelledLog.filter(item => item.op === 'abort').length, 1)
  clearB2Fixtures()

  // (e3) The one-shot transport must release AutoCAD too (no warm daemon there).
  process.env.DSH_AUTO_CAD_NO_DAEMON = '1'
  try {
    writeFileSync(hangMarkerPath, 'hang', 'utf8')
    clearLog()
    let oneShotError = null
    try {
      await internals.runWorker('query', {}, undefined, 600, true, Date.now())
    } catch (error) {
      oneShotError = error
    }
    await new Promise(resolve => setTimeout(resolve, 1500))
    const oneShotLog = readLog()
    check('B2.3: the one-shot watchdog reports TIMEOUT', oneShotError?.code, 'TIMEOUT')
    check('B2.3: the one-shot watchdog also releases AutoCAD once',
      oneShotLog.filter(item => item.op === 'abort').length, 1)
  } finally {
    delete process.env.DSH_AUTO_CAD_NO_DAEMON
    clearB2Fixtures()
  }

  // (f) No remaining Host timeout: skip the abort with a warning instead of
  // pushing the next call past its limit. Called directly so it is deterministic.
  clearLog()
  const noBudgetAbort = await internals.abortAfterKilledCall('status', Date.now() - 56 * 1000, 'test')
  check('B2.3: an exhausted Host timeout skips the abort', noBudgetAbort.attempted, false)
  check('B2.3: the skip reason is the budget', noBudgetAbort.reason, 'budget')
  check('B2.3: a skipped abort sends no request', requestsOf(readLog(), 'abort').length, 0)

  // cad_layer createMissing must reach the worker (B's update semantics).
  clearLog()
  await runTool('cad_layer', { action: 'update', layers: [{ name: '不存在的层', color: 1 }], createMissing: true })
  const createMissingRequest = requestsOf(readLog(), 'layer').pop()
  check('P2: createMissing=true reaches the worker', createMissingRequest?.args?.createMissing, true)
  clearLog()
  await runTool('cad_layer', { action: 'update', layers: [{ name: '不存在的层', color: 1 }] })
  check('P2: createMissing defaults to false for the worker', requestsOf(readLog(), 'layer').pop()?.args?.createMissing, false)

  // #94: cad_symbol defaults are per type. centerHole used to inherit the
  // roughness value, writing "Ra 6.3" as the center-hole note.
  clearLog()
  await runTool('cad_symbol', { type: 'centerHole', position: [10, 10] })
  const centerHoleDraw = requestsOf(readLog(), 'draw').pop()
  const centerHoleTexts = (centerHoleDraw?.args?.entities ?? []).filter(entity => entity.type === 'text').map(entity => entity.text)
  checkTrue('P2: centerHole default note is the GB/T 4459.5 text', centerHoleTexts.includes('中心孔 B2/6.3 GB/T 4459.5'))
  check('P2: centerHole does not inherit the roughness value', centerHoleTexts.includes('Ra 6.3'), false)

  clearLog()
  await runTool('cad_symbol', { type: 'roughness', position: [0, 0] })
  const roughnessTexts = (requestsOf(readLog(), 'draw').pop()?.args?.entities ?? []).filter(entity => entity.type === 'text').map(entity => entity.text)
  checkTrue('P2: roughness keeps the "Ra 6.3" default', roughnessTexts.includes('Ra 6.3'))

  clearLog()
  await runTool('cad_symbol', { type: 'datum', position: [0, 0] })
  const datumTexts = (requestsOf(readLog(), 'draw').pop()?.args?.entities ?? []).filter(entity => entity.type === 'text').map(entity => entity.text)
  check('P2: datum has no roughness default text', datumTexts.some(text => /Ra\s/.test(String(text))), false)

  // A1-3: export_pdf/save_as force their file extension before the worker sees
  // a path (a bare name used to create an extensionless file).
  clearLog()
  const barePdf = await runTool('cad_file', { action: 'export_pdf', path: '裸文件名' })
  const pdfRequest = requestsOf(readLog(), 'file', 'export_pdf').pop()
  checkTrue('P2: export_pdf bare name reaches the worker as .pdf', /裸文件名\.pdf$/.test(String(pdfRequest?.args?.path ?? '')))
  checkTrue('P2: export_pdf result path ends with .pdf', /\.pdf$/i.test(String(barePdf?.path ?? '')))

  clearLog()
  const bareDwg = await runTool('cad_file', { action: 'save_as', path: '另存无扩展名' })
  const saveAsRequest = requestsOf(readLog(), 'file', 'save_as').pop()
  checkTrue('P2: save_as bare name reaches the worker as .dwg', /另存无扩展名\.dwg$/.test(String(saveAsRequest?.args?.path ?? '')))
  checkTrue('P2: save_as result path ends with .dwg', /\.dwg$/i.test(String(bareDwg?.path ?? '')))
  checkTrue('P2: save_as file is written inside the task folder', String(saveAsRequest?.args?.path ?? '').includes('交付'))

  // =====================================================================
  // A2: export_pdf reads the DELIVERED PDF back (page box / content box),
  // crops an autoFitPaper page back to the requested size, reports
  // mediaApplied / media (X5) and warns on shrink or a device fallback.
  // =====================================================================
  const A2_MEDIA = 'ISO_A2_(594.00_x_420.00_MM)'
  clearLog()
  const readback = await runTool('cad_file', {
    action: 'export_pdf', path: 'a2-readback.pdf', paperSize: A2_MEDIA, scale: '1:1', plotArea: 'extents',
  })
  check('A2: pageSizeMm is read back from the delivered PDF', JSON.stringify(readback.pageSizeMm), JSON.stringify([594, 420]))
  check('A2: requestedPageSizeMm comes from the requested media', JSON.stringify(readback.requestedPageSizeMm), JSON.stringify([594, 420]))
  check('A2: a matching page reports mediaApplied=true', readback.mediaApplied, true)
  check('A2: media is the applied canonical name', readback.media, A2_MEDIA)
  check('A2: contentCoverage is read back', readback.contentCoverage >= 0.99, true)
  check('A2: contentBBoxMm is page-relative', JSON.stringify(readback.contentBBoxMm), JSON.stringify([0, 0, 594, 420]))
  check('A2: a good plot has no media/shrink warning',
    (readback.warnings ?? []).filter(text => /PLOT_MEDIA_MISMATCH|PLOT_CONTENT_SHRUNK/.test(text)).length, 0)

  clearLog()
  const fallbackReadback = await runTool('cad_file', {
    action: 'export_pdf', path: 'a2-fallback.pdf', paperSize: A2_MEDIA, scale: '1:1', testFixture: 'a3-page',
  })
  check('A2: a device fallback reports mediaApplied=false', fallbackReadback.mediaApplied, false)
  check('A2: a device fallback reports the actual page as media', fallbackReadback.media, '420x297 mm')
  checkTrue('A2: a device fallback warns PLOT_MEDIA_MISMATCH',
    (fallbackReadback.warnings ?? []).some(text => text.includes('PLOT_MEDIA_MISMATCH')))

  clearLog()
  const autoFitResult = await runTool('cad_file', {
    action: 'export_pdf', path: 'a2-autofit.pdf', paperSize: A2_MEDIA, scale: '1:1', autoFitPaper: true, marginMm: 10,
  })
  const autoFitRequest = requestsOf(readLog(), 'file', 'export_pdf').pop()
  check('A2: autoFitPaper reaches the worker', autoFitRequest?.args?.autoFitPaper, true)
  check('A2: marginMm reaches the worker', autoFitRequest?.args?.marginMm, 10)
  const croppedBox = readPdfPageBox(readFileSync(autoFitResult.path))
  check('A2: the autoFit page is cropped to requested + 2*margin',
    `${Math.round(croppedBox.widthMm)}x${Math.round(croppedBox.heightMm)}`, '614x440')
  check('A2: the cropped page is reported as applied (padding ignored)', autoFitResult.mediaApplied, true)
  check('A2: the crop is reported on autoFitPaper', autoFitResult.autoFitPaper?.cropped, true)
  check('A2: the crop reports the delivered page', JSON.stringify(autoFitResult.pageSizeMm), JSON.stringify([614, 440]))
  check('A2: a deliberate autoFit crop is not a shrink warning',
    (autoFitResult.warnings ?? []).some(text => text.includes('PLOT_CONTENT_SHRUNK')), false)

  clearLog()
  const smallResult = await runTool('cad_file', {
    action: 'export_pdf', path: 'a2-small.pdf', paperSize: A2_MEDIA, scale: '1:1', testFixture: 'a2-small',
  })
  checkTrue('A2: content below 85% warns PLOT_CONTENT_SHRUNK',
    (smallResult.warnings ?? []).some(text => text.includes('PLOT_CONTENT_SHRUNK')))
  check('A2: the shrink warning does not fail the export', smallResult.validPdf, true)

  clearLog()
  const unreadable = await runTool('cad_file', {
    action: 'export_pdf', path: 'a2-garbage.pdf', paperSize: A2_MEDIA, scale: '1:1', testFixture: 'garbage',
  })
  checkTrue('A2: an unreadable PDF only warns PLOT_VERIFY_FAILED',
    (unreadable.warnings ?? []).some(text => text.includes('PLOT_VERIFY_FAILED')))
  check('A2: an unreadable PDF still returns the exported file', unreadable.validPdf, true)

  clearLog()
  let clippedError = null
  try {
    await runTool('cad_file', { action: 'export_pdf', path: 'a2-clipped.pdf', paperSize: A2_MEDIA, scale: '1:1', testFixture: 'clip' })
  } catch (error) {
    clippedError = error
  }
  check('A2: PLOT_CONTENT_CLIPPED keeps its structured code', clippedError?.code, 'PLOT_CONTENT_CLIPPED')
  checkTrue('A2: the clipped error is prefixed with its code', /^\[PLOT_CONTENT_CLIPPED\]/.test(String(clippedError?.message ?? '')))

  // A2.5: cad_layout export goes through the same read-back (same callCad branch).
  clearLog()
  const layoutReadback = await runTool('cad_layout', {
    action: 'export', layout: 'Sheet', path: 'layout-export.pdf', paperSize: A2_MEDIA,
  })
  check('A2: cad_layout export shares the page read-back', JSON.stringify(layoutReadback.pageSizeMm), JSON.stringify([594, 420]))
  check('A2: cad_layout export shares mediaApplied', layoutReadback.mediaApplied, true)

  // A1-3: a bad acadPath must fail on the host, before any PowerShell/COM wait.
  clearLog()
  let badAcadPath = ''
  try {
    await runTool('cad_connect', { start: true, acadPath: path.join(tempDir, 'evil.bat') })
  } catch (error) {
    badAcadPath = String(error?.message ?? error)
  }
  checkTrue('P2: cad_connect rejects a .bat acadPath', /不能是可执行脚本/.test(badAcadPath))
  check('P2: rejected acadPath never reaches the worker', requestsOf(readLog(), 'connect').length, 0)

  // =====================================================================
  // P2-A2 host resources / state / lifecycle (fake worker, offline).
  // =====================================================================
  /** Minimal ZIP reader shared by the streaming/package checks below. */
  function readLocalZip(buffer) {
    let eocd = -1
    for (let offset = buffer.length - 22; offset >= 0; offset -= 1) {
      if (buffer.readUInt32LE(offset) === 0x06054b50) { eocd = offset; break }
    }
    if (eocd < 0) throw new Error('zip: no end-of-central-directory record')
    const count = buffer.readUInt16LE(eocd + 10)
    const entries = new Map()
    let pointer = buffer.readUInt32LE(eocd + 16)
    for (let index = 0; index < count; index += 1) {
      if (buffer.readUInt32LE(pointer) !== 0x02014b50) throw new Error('zip: bad central directory signature')
      const method = buffer.readUInt16LE(pointer + 10)
      const compressedSize = buffer.readUInt32LE(pointer + 20)
      const nameLength = buffer.readUInt16LE(pointer + 28)
      const extraLength = buffer.readUInt16LE(pointer + 30)
      const commentLength = buffer.readUInt16LE(pointer + 32)
      const localOffset = buffer.readUInt32LE(pointer + 42)
      const name = buffer.toString('utf8', pointer + 46, pointer + 46 + nameLength)
      const dataStart = localOffset + 30 + buffer.readUInt16LE(localOffset + 26) + buffer.readUInt16LE(localOffset + 28)
      const raw = buffer.subarray(dataStart, dataStart + compressedSize)
      entries.set(name, method === 8 ? inflateRawSync(raw) : Buffer.from(raw))
      pointer += 46 + nameLength + extraLength + commentLength
    }
    return entries
  }

  // ------------------------------------- failed one-shot worker temp cleanup
  // Only the BARE `dsh-cad-<6 random chars>` directories are one-shot worker
  // request folders (`mkdtempSync(path.join(tmpdir(), 'dsh-cad-'))`). Other test
  // suites use longer, dash-suffixed prefixes (`dsh-cad-host-safety-…`,
  // `dsh-cad-package-…`, …); scanning every `dsh-cad-*` entry made this assertion
  // fail when the suites ran in parallel (directory created by another suite looked
  // like a leak from this one).
  const oneShotTempDirPattern = /^dsh-cad-[A-Za-z0-9]{6}$/
  const oneShotTempDirs = () => readdirSync(os.tmpdir()).filter(name => oneShotTempDirPattern.test(name))
  const tmpBefore = new Set(oneShotTempDirs())
  process.env.DSH_AUTO_CAD_NO_DAEMON = '1'
  try {
    clearLog()
    const failingOneShotDwg = makeDwg('FAIL_OPEN-TEMP.dwg')
    let oneShotFailure = ''
    try {
      await runTool('cad_batch_plot', { paths: [failingOneShotDwg], layouts: ['all'], merge: false })
    } catch (error) {
      oneShotFailure = String(error?.message ?? error)
    }
    checkTrue('A2: one-shot worker failure is reported', /simulated open failure/.test(oneShotFailure))
  } finally {
    delete process.env.DSH_AUTO_CAD_NO_DAEMON
  }
  await new Promise(resolve => setTimeout(resolve, 200))
  const newTempEntries = oneShotTempDirs().filter(name => !tmpBefore.has(name))
  check('A2: failed one-shot worker leaves no %TEMP% request dir', newTempEntries.join(','), '')

  // ------------------------------ cad_package: zip streaming + tempRoot cleanup
  const packageTempsBefore = new Set(readdirSync(os.tmpdir()).filter(name => name.startsWith('dsh-cad-package-')))
  clearLog()
  const zipDwgA = makeDwg('zip-a.dwg', 'AAAA')
  const zipDwgB = makeDwg('zip-b.dwg', 'BBBB')
  const zipped = await runTool('cad_package', {
    name: 'p2-zip-package',
    paths: [zipDwgA, zipDwgB],
    pdf: false,
    dxf: false,
    fontsCheck: false,
  })
  checkTrue('A2: cad_package writes the zip', Boolean(zipped.zip?.path) && existsSync(zipped.zip.path))
  checkTrue('A2: cad_package zip bytes come from statSync', Number.isFinite(zipped.zip.bytes) && zipped.zip.bytes === readFileSync(zipped.zip.path).length)
  const packageZip = readLocalZip(readFileSync(zipped.zip.path))
  checkTrue('A2: package zip contains the manifest', packageZip.has('清单.txt'))
  checkTrue('A2: package zip contains both DWGs', [...packageZip.keys()].filter(name => /^DWG-2013\/.*\.dwg$/i.test(name)).length === 2)
  checkTrue('A2: package zip entry inflates back to the manifest text', packageZip.get('清单.txt').toString('utf8').includes('交付包'))
  // C3: delivery.json is written before the archive, embedded in it, and never
  // lists either itself or the zip that contains it (self-hash is impossible).
  const c3PkgManifestPath = path.join(path.dirname(zipped.folder), 'delivery.json')
  checkTrue('C3: cad_package writes 交付/delivery.json', existsSync(c3PkgManifestPath))
  checkTrue('C3: package zip contains delivery.json', packageZip.has('delivery.json'))
  const c3PkgManifestRaw = readFileSync(c3PkgManifestPath, 'utf8')
  const c3PkgManifest = JSON.parse(c3PkgManifestRaw)
  const c3Digest = value => createHash('sha256').update(value).digest('hex')
  check('C3: the zip embeds the exact on-disk manifest bytes', packageZip.get('delivery.json').toString('utf8'), c3PkgManifestRaw)
  check('C3/D6: package manifest schema/verdict (rewrite drops stale readback)', `${c3PkgManifest.schema}|${c3PkgManifest.verdict}|${Object.hasOwn(c3PkgManifest, 'readback')}`, '2|pass|false')
  check('C3: package manifest excludes itself and its target zip from files[]',
    c3PkgManifest.files.some(file => file.path === '交付/delivery.json' || file.path === '交付/p2-zip-package.zip'), false)
  const c3PackageDwgEntry = c3PkgManifest.files.find(file => file.path === '交付/p2-zip-package/DWG-2013/zip-a-2013.dwg')
  check('C3: package manifest fingerprints a produced DWG', c3PackageDwgEntry?.sha256, c3Digest(readFileSync(path.join(path.dirname(zipped.folder), 'p2-zip-package', 'DWG-2013', 'zip-a-2013.dwg'))))
  check('C3: package receipt.sha256 matches the manifest file', zipped.deliveryManifest?.sha256, c3Digest(Buffer.from(c3PkgManifestRaw, 'utf8')))
  checkTrue('C3: cad_package reports the manifest receipt', zipped.deliveryManifest?.ok === true && zipped.deliveryManifest?.path === '交付/delivery.json')

  // C3: cad_file export_pdf writes the same task manifest, while exports to
  // 中间/ or an absolute path outside the current task do not touch it.
  const c3TaskNow = await internals.currentTask(tempDir, {})
  const c3TaskDeliver = c3TaskNow.deliverableDir
  const c3TaskRoot = c3TaskNow.taskDir
  const c3ManifestPath = path.join(c3TaskDeliver, 'delivery.json')
  const c3Export = await runTool('cad_file', { action: 'export_pdf', path: 'c3-export.pdf' })
  const c3ExportRaw = readFileSync(c3ManifestPath, 'utf8')
  const c3ExportManifest = JSON.parse(c3ExportRaw)
  check('C3/D6: export_pdf writes and reports the schema 2 manifest without readback',
    `${c3Export.deliveryManifest?.ok}|${c3Export.deliveryManifest?.verdict}|${c3ExportManifest.schema}|${Object.hasOwn(c3ExportManifest, 'readback')}`, 'true|pass|2|false')
  const c3ExportedFile = c3ExportManifest.files.find(file => file.path === '交付/c3-export.pdf')
  check('C3: export manifest fingerprints the real exported PDF',
    `${c3ExportedFile?.bytes}|${c3ExportedFile?.sha256}`, `${readFileSync(path.join(c3TaskRoot, '交付', 'c3-export.pdf')).length}|${c3Digest(readFileSync(path.join(c3TaskRoot, '交付', 'c3-export.pdf')))}`)
  check('C3: export_pdf check is ok', c3ExportManifest.checks.find(row => row.id === 'export.pdf')?.status, 'ok')
  check('C3: export manifest excludes itself', c3ExportManifest.files.some(file => file.path === '交付/delivery.json'), false)
  check('C3: export receipt.sha256 matches the manifest file', c3Export.deliveryManifest?.sha256, c3Digest(Buffer.from(c3ExportRaw, 'utf8')))
  const c3ManifestBeforeStray = readFileSync(c3ManifestPath, 'utf8')
  const c3TestExport = await runTool('cad_file', { action: 'export_pdf', path: 'c3-test-export.pdf', kind: 'test' })
  check('C3: a 中间/ test export leaves delivery.json untouched', readFileSync(c3ManifestPath, 'utf8'), c3ManifestBeforeStray)
  check('C3: a 中间/ test export gets no manifest receipt', Object.hasOwn(c3TestExport, 'deliveryManifest'), false)
  const c3OutsidePdf = path.join(tempDir, 'c3-outside.pdf')
  const c3OutsideExport = await runTool('cad_file', { action: 'export_pdf', path: c3OutsidePdf })
  check('C3: an absolute export outside 交付 leaves delivery.json untouched', readFileSync(c3ManifestPath, 'utf8'), c3ManifestBeforeStray)
  check('C3: an export outside 交付 gets no manifest receipt', Object.hasOwn(c3OutsideExport, 'deliveryManifest'), false)
  // v0.48.0 D8.2: the env=0 rollback is due and removed. With the old value set,
  // export_pdf must still rewrite delivery.json and report a normal receipt.
  const c3ExpiredEnvBefore = process.env.DSH_AUTO_CAD_DELIVERY_JSON
  process.env.DSH_AUTO_CAD_DELIVERY_JSON = '0'
  let c3ExpiredExport = null
  let c3ExpiredExportRaw = ''
  try {
    c3ExpiredExport = await runTool('cad_file', { action: 'export_pdf', path: 'c3-rollback.pdf' })
    c3ExpiredExportRaw = readFileSync(c3ManifestPath, 'utf8')
  } finally {
    if (c3ExpiredEnvBefore === undefined) delete process.env.DSH_AUTO_CAD_DELIVERY_JSON
    else process.env.DSH_AUTO_CAD_DELIVERY_JSON = c3ExpiredEnvBefore
  }
  const c3ExpiredExportManifest = JSON.parse(c3ExpiredExportRaw)
  check('C3 到期: env=0 no longer disables the export manifest',
    `${c3ExpiredExport?.deliveryManifest?.ok}|${c3ExpiredExport?.deliveryManifest?.verdict}|${c3ExpiredExport?.deliveryManifest?.skipped}`,
    'true|pass|undefined')
  check('C3 到期: env=0 export rewrites delivery.json with the new PDF fingerprint',
    c3ExpiredExportRaw !== c3ManifestBeforeStray
      && c3ExpiredExportManifest.files.some(file => file.path === '交付/c3-rollback.pdf'
        && file.sha256 === c3Digest(readFileSync(path.join(c3TaskRoot, '交付', 'c3-rollback.pdf')))), true)
  check('C3 到期: env=0 export receipt sha256 matches the rewritten manifest',
    c3ExpiredExport?.deliveryManifest?.sha256, c3Digest(Buffer.from(c3ExpiredExportRaw, 'utf8')))
  checkTrue('C3 到期: the env=0 export file exists', existsSync(path.join(c3TaskRoot, '交付', 'c3-rollback.pdf')))
  // cad_package must also keep writing and embedding the manifest under the old env=0.
  process.env.DSH_AUTO_CAD_DELIVERY_JSON = '0'
  let c3ExpiredPackage = null
  let c3ExpiredPackageRaw = ''
  let c3ExpiredPackageZip = null
  try {
    c3ExpiredPackage = await runTool('cad_package', {
      name: 'c3-env0-package',
      paths: [zipDwgA, zipDwgB],
      pdf: false,
      dxf: false,
      fontsCheck: false,
    })
    c3ExpiredPackageRaw = readFileSync(c3ManifestPath, 'utf8')
    c3ExpiredPackageZip = readLocalZip(readFileSync(c3ExpiredPackage.zip.path))
  } finally {
    if (c3ExpiredEnvBefore === undefined) delete process.env.DSH_AUTO_CAD_DELIVERY_JSON
    else process.env.DSH_AUTO_CAD_DELIVERY_JSON = c3ExpiredEnvBefore
  }
  const c3ExpiredPackageManifest = JSON.parse(c3ExpiredPackageRaw)
  check('C3 到期: env=0 no longer disables the cad_package manifest',
    `${c3ExpiredPackage?.deliveryManifest?.ok}|${c3ExpiredPackage?.deliveryManifest?.verdict}|${c3ExpiredPackage?.deliveryManifest?.skipped}|${c3ExpiredPackage?.deliveryManifest?.path}`,
    'true|pass|undefined|交付/delivery.json')
  check('C3 到期: env=0 package embeds the exact rewritten manifest bytes',
    `${c3ExpiredPackageZip?.has('delivery.json')}|${c3ExpiredPackageZip?.get('delivery.json')?.toString('utf8') === c3ExpiredPackageRaw}`,
    'true|true')
  check('C3 到期: env=0 package manifest lists the packaged DWG',
    c3ExpiredPackageManifest.files.some(file => file.path === '交付/c3-env0-package/DWG-2013/zip-a-2013.dwg'), true)
  check('C3 到期: env=0 package receipt sha256 matches the manifest',
    c3ExpiredPackage?.deliveryManifest?.sha256, c3Digest(Buffer.from(c3ExpiredPackageRaw, 'utf8')))
  // Re-running a package with the same name overwrites its old zip; the new
  // manifest must exclude that zip (its hash would become stale immediately)
  // and the rewritten zip must carry the newest manifest.
  const c3Repackage = await runTool('cad_package', {
    name: 'p2-zip-package',
    paths: [zipDwgA, zipDwgB],
    pdf: false,
    dxf: false,
    fontsCheck: false,
  })
  const c3RepackageRaw = readFileSync(c3ManifestPath, 'utf8')
  const c3RepackageManifest = JSON.parse(c3RepackageRaw)
  const c3RepackageZip = readLocalZip(readFileSync(c3Repackage.zip.path))
  check('C3: a same-name package excludes its own zip from files[]',
    c3RepackageManifest.files.some(file => file.path === '交付/p2-zip-package.zip'), false)
  check('C3: the rewritten zip contains the exact latest manifest bytes',
    c3RepackageZip.get('delivery.json')?.toString('utf8'), c3RepackageRaw)
  check('C3: repackage receipt matches the rewritten manifest',
    c3Repackage.deliveryManifest?.sha256, c3Digest(Buffer.from(c3RepackageRaw, 'utf8')))
  const packageTempsAfter = readdirSync(os.tmpdir()).filter(name => name.startsWith('dsh-cad-package-') && !packageTempsBefore.has(name))
  check('A2: cad_package removes its tempRoot in finally', packageTempsAfter.join(','), '')

  // ------------------------------------- timeout budget skips template install
  clearLog()
  const skippedInstall = await internals.ensureGbTemplatesWithinBudget(exec, 'cad_connect', Date.now() - 10 * 60 * 1000)
  check('A2: spent connect budget skips GB template installation', skippedInstall.skipped, true)
  check('A2: skipped GB template installation never calls the worker', readLog().length, 0)

  // ------------------------------------------- panel-state lock/merge/atomic
  const panelPaths = internals.panelPaths()
  mkdirSync(panelPaths.dir, { recursive: true })
  const localPanel = internals.panelStateForTest()
  localPanel.operations = []
  localPanel.plots = []
  localPanel.currentTask = null
  localPanel.currentWorkspace = null
  writeFileSync(panelPaths.state, JSON.stringify({
    version: 1,
    operations: [{ id: 'remote-op', at: '2026-01-01T00:00:00.000Z', tool: 'cad_query' }],
    plots: [],
    currentTask: '远端任务',
    currentWorkspace: tempDir,
  }), 'utf8')
  localPanel.operations = [{ id: 'local-op', at: '2026-01-01T00:00:01.000Z', tool: 'cad_draw' }]
  localPanel.currentTask = '本地任务'
  localPanel.currentWorkspace = tempDir
  check('A2: savePanelState writes under the lock', internals.savePanelState(), true)
  const panelOnDisk = JSON.parse(readFileSync(panelPaths.state, 'utf8'))
  check('A2: savePanelState merges the other session records', panelOnDisk.operations.map(record => record.id).join(','), 'local-op,remote-op')
  check('A2: merged currentTask is owned by the local session', panelOnDisk.currentTask, '本地任务')
  check('A2: savePanelState removes the lock file', existsSync(panelPaths.lock), false)
  check('A2: savePanelState leaves no temp file behind', readdirSync(panelPaths.dir).filter(name => name.endsWith('.tmp')).join(','), '')
  // Lock held by a live writer: skip the write, warn, never block/fail a CAD call.
  writeFileSync(panelPaths.lock, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }), 'utf8')
  const panelDiskBefore = readFileSync(panelPaths.state, 'utf8')
  const originalWarn = console.warn
  let lockWarnings = ''
  console.warn = (...args) => { lockWarnings += `${args.join(' ')}\n` }
  let contendedSave = null
  try {
    contendedSave = internals.savePanelState({ lockRetries: 1, lockRetryMs: 5 })
  } finally {
    console.warn = originalWarn
  }
  check('A2: savePanelState gives up while the lock is held', contendedSave, false)
  check('A2: contended save leaves the state file untouched', readFileSync(panelPaths.state, 'utf8'), panelDiskBefore)
  checkTrue('A2: lock contention warns instead of failing the CAD call', /面板状态文件被其他进程占用/.test(lockWarnings))
  rmSync(panelPaths.lock, { force: true })
  // Expired lock (crashed writer) is taken over instead of blocking forever.
  writeFileSync(panelPaths.lock, JSON.stringify({ pid: 1 }), 'utf8')
  const staleStamp = new Date(Date.now() - 10000)
  utimesSync(panelPaths.lock, staleStamp, staleStamp)
  const takeoverLocal = internals.panelStateForTest()
  takeoverLocal.operations = [{ id: 'takeover-op', at: '2026-01-01T00:00:02.000Z', tool: 'cad_edit' }]
  check('A2: an expired lock is taken over', internals.savePanelState(), true)
  check('A2: takeover removes the stale lock', existsSync(panelPaths.lock), false)
  const takeoverDisk = JSON.parse(readFileSync(panelPaths.state, 'utf8'))
  checkTrue('A2: takeover keeps both sessions records', ['takeover-op', 'remote-op'].every(id => takeoverDisk.operations.some(record => record.id === id)))
  // Review fix 1: a full local history must not squeeze out the other session's
  // newest records when the state file is merged and rewritten.
  const capAtBase = Date.parse('2026-02-01T00:00:00.000Z')
  const capLocalOps = Array.from({ length: 100 }, (_, index) => ({
    id: `cap-local-${index}`,
    at: new Date(capAtBase + index * 1000).toISOString(),
    tool: 'cad_query',
  }))
  const capRemoteOps = Array.from({ length: 5 }, (_, index) => ({
    id: `cap-remote-${index}`,
    at: new Date(capAtBase + 200000 + index * 1000).toISOString(),
    tool: 'cad_query',
  }))
  writeFileSync(panelPaths.state, JSON.stringify({
    version: 1,
    operations: [...capLocalOps.slice(0, 95), ...capRemoteOps],
    plots: [],
    currentTask: null,
    currentWorkspace: null,
  }), 'utf8')
  const capPanel = internals.panelStateForTest()
  capPanel.operations = capLocalOps.slice()
  capPanel.plots = []
  check('A2(1): a full-history save succeeds', internals.savePanelState(), true)
  const capDisk = JSON.parse(readFileSync(panelPaths.state, 'utf8'))
  check('A2(1): merged save keeps the 100-record cap', capDisk.operations.length, 100)
  check('A2(1): merged save keeps all 5 newest foreign records', capRemoteOps.every(record => capDisk.operations.some(item => item.id === record.id)), true)
  check('A2(1): newest record is written first', capDisk.operations[0].id, 'cap-remote-4')
  // Forgetting the current task must still clear it despite the disk fallback.
  internals.setPanelCurrentTask('要忘记的任务', tempDir)
  internals.setPanelCurrentTask(null)
  const forgotDisk = JSON.parse(readFileSync(panelPaths.state, 'utf8'))
  check('A2(1): forgetting the current task persists null', forgotDisk.currentTask, null)
  // pruneMissingPanelPlots only drops plots whose file is really gone.
  const prunedFile = path.join(tempDir, 'plot-prune-exists.png')
  writeFileSync(prunedFile, 'png', 'ascii')
  const pruneLocal = internals.panelStateForTest()
  pruneLocal.plots = [{ id: 'plot-exists', path: prunedFile }, { id: 'plot-gone', path: path.join(tempDir, 'no-such-plot.png') }]
  internals.pruneMissingPanelPlots()
  const pruneDisk = JSON.parse(readFileSync(panelPaths.state, 'utf8'))
  checkTrue('A2: prune keeps a plot file that exists', pruneDisk.plots.some(record => record.id === 'plot-exists'))
  check('A2: prune removes only the missing plot record', pruneDisk.plots.some(record => record.id === 'plot-gone'), false)
  // Deleting a task must also purge the other session's copy on disk: a plain
  // savePanelState() would merge those records back in.
  const deleteDisk = {
    version: 1,
    operations: [
      { id: 'del-op', task: '待删任务', at: '2026-01-01T00:00:00.000Z', tool: 'cad_draw' },
      { id: 'keep-op', task: '保留任务', at: '2026-01-01T00:00:01.000Z', tool: 'cad_query' },
    ],
    plots: [{ id: 'del-plot', task: '待删任务', path: prunedFile }],
    currentTask: null,
    currentWorkspace: null,
  }
  writeFileSync(panelPaths.state, JSON.stringify(deleteDisk), 'utf8')
  const deleteLocal = internals.panelStateForTest()
  deleteLocal.operations = deleteDisk.operations.slice()
  deleteLocal.plots = deleteDisk.plots.slice()
  deleteLocal.currentTask = null
  deleteLocal.currentWorkspace = null
  const deleteResult = await internals.panelTaskDeleteResponse('待删任务', false)
  check('A2: task delete reports success', deleteResult.status, 200)
  const deleteOnDisk = JSON.parse(readFileSync(panelPaths.state, 'utf8'))
  check('A2: task delete removes the task operations from disk', deleteOnDisk.operations.some(record => record.task === '待删任务'), false)
  check('A2: task delete keeps the other task records', deleteOnDisk.operations.some(record => record.task === '保留任务'), true)
  check('A2: task delete removes the task plot records', deleteOnDisk.plots.some(record => record.task === '待删任务'), false)

  // ------------------------------------- transaction state: orphan (#56)
  const txPath = internals.sessionStatePaths().transaction
  internals.setActiveTransactionForTest(null)
  writeFileSync(txPath, JSON.stringify({ id: 'tx-orphan', document: 'old.dwg', startedAt: '2026-01-01T00:00:00.000Z' }), 'utf8')
  const orphan = internals.readOrphanTransactionState()
  check('A2: orphan transaction marker is read at load', orphan?.id, 'tx-orphan')
  checkTrue('A2: orphan warning is Chinese and actionable', /上次会话遗留的未结束事务/.test(internals.orphanTransactionWarning(orphan)))
  clearLog()
  let orphanWarnings = ''
  const warnBeforeOrphan = console.warn
  console.warn = (...args) => { orphanWarnings += `${args.join(' ')}\n` }
  let orphanRecovery = null
  try {
    orphanRecovery = await internals.recoverOrphanedTransaction(exec)
  } finally {
    console.warn = warnBeforeOrphan
  }
  check('A2: orphan transaction is detected on recovery', orphanRecovery.found, true)
  checkTrue('A2: orphan warning is logged', /上次会话遗留的未结束事务/.test(orphanWarnings))
  if (!orphanRecovery.recovered) {
    check('A2: no rollback without a confirmed AutoCAD', orphanRecovery.reason, 'acad-not-confirmed')
    check('A2: no transaction request without a confirmed AutoCAD', requestsOf(readLog(), 'transaction').length, 0)
    checkTrue('A2: unrecovered orphan marker stays for a later load', existsSync(txPath))
  }
  rmSync(txPath, { force: true })
  internals.setActiveTransactionForTest(null)

  // --------------------- transaction rollback: failure keeps state, success clears
  const keepTx = { id: 'tx-keep', document: 'test.dwg', backup: null, startedAt: '2026-01-01T00:00:00.000Z' }
  internals.setActiveTransactionForTest(keepTx)
  internals.persistTransaction(keepTx)
  checkTrue('A2: transaction marker is persisted', existsSync(txPath))
  writeFileSync(txFailMarker, 'fail', 'ascii')
  let failedRollback = null
  try {
    failedRollback = await internals.rollbackActiveTransaction(exec)
  } finally {
    rmSync(txFailMarker, { force: true })
  }
  check('A2: failed rollback reports failure', failedRollback.rolledBack, false)
  check('A2: failed rollback is retryable', failedRollback.retryable, true)
  checkTrue('A2: failed rollback keeps the active transaction', internals.transactionStateForTest().active?.id === 'tx-keep')
  checkTrue('A2: failed rollback keeps the state file', existsSync(txPath))
  const retriedRollback = await internals.rollbackActiveTransaction(exec)
  check('A2: retried rollback succeeds', retriedRollback.rolledBack, true)
  check('A2: successful rollback clears the active transaction', internals.transactionStateForTest().active, null)
  check('A2: successful rollback deletes the state file', existsSync(txPath), false)

  // ------------------------ cad_transaction commit: failure keeps, success clears
  process.env.DSH_AUTO_CAD_NO_BACKUP = '1'
  try {
    internals.setActiveTransactionForTest(null)
    const beginTx = await runTool('cad_transaction', { action: 'begin' })
    checkTrue('A2: transaction begin returns an id', typeof beginTx.transaction === 'string' && beginTx.transaction.length > 0)
    checkTrue('A2: transaction begin persists the marker', existsSync(txPath))
    writeFileSync(txFailMarker, 'fail', 'ascii')
    let failedCommit = ''
    try {
      await runTool('cad_transaction', { action: 'commit' })
    } catch (error) {
      failedCommit = String(error?.message ?? error)
    } finally {
      rmSync(txFailMarker, { force: true })
    }
    checkTrue('A2: failed commit reports the worker error', /simulated transaction failure/.test(failedCommit))
    checkTrue('A2: failed commit keeps the transaction open', internals.transactionStateForTest().active?.id === beginTx.transaction)
    checkTrue('A2: failed commit keeps the state file', existsSync(txPath))
    clearLog()
    const committed = await runTool('cad_transaction', { action: 'commit' })
    check('A2: retried commit succeeds', committed.transaction, beginTx.transaction)
    check('A2: successful commit deletes the state file', existsSync(txPath), false)
    check('A2: successful commit clears the active transaction', internals.transactionStateForTest().active, null)
  } finally {
    delete process.env.DSH_AUTO_CAD_NO_BACKUP
  }

  // ------------------- cross-restart transaction orphan scan (audit #56 host)
  const ownProbe = { id: 'tx-own-probe', document: 'probe.dwg' }
  internals.setActiveTransactionForTest(ownProbe)
  internals.persistTransaction(ownProbe)
  const persistedOwn = JSON.parse(readFileSync(txPath, 'utf8'))
  check('A2(2): persisted marker records the host pid', persistedOwn.hostPid, process.pid)
  check('A2(2): persisted marker records the session tag', persistedOwn.sessionTag, internals.sessionTag())
  checkTrue('A2(2): persisted marker records a timestamp', Number.isFinite(Date.parse(String(persistedOwn.at ?? ''))))
  internals.setActiveTransactionForTest(null)
  internals.persistTransaction(null)
  // A dead owner's marker is loaded for cad_transaction; a live owner's marker is
  // only reported (never auto-rolled back).
  const orphanRoot = path.join(tempDir, 'transaction-orphans')
  mkdirSync(orphanRoot, { recursive: true })
  const deadPid = spawnSync(process.execPath, ['-e', ''], {}).pid
  check('A2(2): the probe pid is really gone', internals.isProcessAlive(deadPid), false)
  const deadMarker = path.join(orphanRoot, 'dsh-cad-transaction-dead00dead00.json')
  writeFileSync(deadMarker, JSON.stringify({
    id: 'tx-dead',
    document: '上次崩溃.dwg',
    hostPid: deadPid,
    sessionTag: 'dead00dead00',
    at: '2026-01-02T00:00:00.000Z',
  }), 'utf8')
  const liveMarker = path.join(orphanRoot, 'dsh-cad-transaction-1ive0011ve00.json')
  // A genuinely different, still-running process plays "another DSH session".
  const liveChild = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore' })
  liveProbes.push(liveChild)
  await new Promise(resolve => setTimeout(resolve, 300))
  check('A2(2): the live probe process is alive', internals.isProcessAlive(liveChild.pid), true)
  writeFileSync(liveMarker, JSON.stringify({
    id: 'tx-live',
    document: '另一会话.dwg',
    hostPid: liveChild.pid,
    sessionTag: '1ive0011ve00',
    at: '2026-01-03T00:00:00.000Z',
  }), 'utf8')
  const warnBeforeScan = console.warn
  let scanWarnings = ''
  console.warn = (...args) => { scanWarnings += `${args.join(' ')}\n` }
  let foreignScan = null
  try {
    foreignScan = await internals.recoverOrphanedTransactions(exec, { root: orphanRoot })
  } finally {
    console.warn = warnBeforeScan
  }
  check('A2(2): dead-session transaction is loaded', foreignScan.loaded?.transaction?.id, 'tx-dead')
  check('A2(2): loaded transaction becomes the active transaction', internals.transactionStateForTest().active?.id, 'tx-dead')
  checkTrue('A2(2): dead-owner warning is Chinese and actionable', /发现上一次会话未提交的事务（图纸 上次崩溃\.dwg）/.test(scanWarnings) && /cad_transaction rollback 或 commit/.test(scanWarnings))
  checkTrue('A2(2): live-owner transaction is only warned about', new RegExp(`另一个 DSH 会话（pid ${liveChild.pid}）有未提交事务`).test(scanWarnings))
  check('A2(2): live-owner transaction is not loaded', internals.transactionStateForTest().active?.id !== 'tx-live', true)
  const cleanedOrphan = await runTool('cad_transaction', { action: 'commit' })
  check('A2(2): cad_transaction commits the loaded orphan', cleanedOrphan.transaction, 'tx-dead')
  check('A2(2): cleaning the orphan deletes its marker file', existsSync(deadMarker), false)
  check('A2(2): active transaction is cleared after cleanup', internals.transactionStateForTest().active, null)
  checkTrue('A2(2): live-owner marker is left for its own session', existsSync(liveMarker))
  rmSync(orphanRoot, { recursive: true, force: true })
  // Same Host pid but a different tag = a module reload inside this process; that
  // marker is ours and is loaded instead of being reported as another session.
  const reloadRoot = path.join(tempDir, 'transaction-reload')
  mkdirSync(reloadRoot, { recursive: true })
  const reloadMarker = path.join(reloadRoot, 'dsh-cad-transaction-0ld0reload0.json')
  writeFileSync(reloadMarker, JSON.stringify({
    id: 'tx-reload',
    document: 'reload.dwg',
    hostPid: process.pid,
    sessionTag: '0ld0reload0',
    at: '2026-01-04T00:00:00.000Z',
  }), 'utf8')
  let reloadWarnings = ''
  console.warn = (...args) => { reloadWarnings += `${args.join(' ')}\n` }
  let reloadScan = null
  try {
    reloadScan = await internals.recoverOrphanedTransactions(exec, { root: reloadRoot })
  } finally {
    console.warn = warnBeforeScan
  }
  check('A2(2): same-process reload marker is loaded', reloadScan.loaded?.transaction?.id, 'tx-reload')
  checkTrue('A2(2): reload warning names the previous plugin load', /上一次插件加载未提交的事务/.test(reloadWarnings))
  // A loaded foreign transaction must not be auto-rolled-back by an unrelated
  // failing write tool; only an explicit cad_transaction may clean it up.
  clearLog()
  const foreignFailDwg = makeDwg('FAIL_OPEN-FOREIGN.dwg')
  let foreignFailure = ''
  try {
    await runTool('cad_file', { action: 'open', path: foreignFailDwg })
  } catch (error) {
    foreignFailure = String(error?.message ?? error)
  }
  checkTrue('A2(2): failing write tool still reports its own error', /simulated open failure/.test(foreignFailure))
  check('A2(2): foreign transaction is not auto-rolled back', requestsOf(readLog(), 'transaction').length, 0)
  check('A2(2): error does not claim an automatic rollback', /事务已自动回滚/.test(foreignFailure), false)
  internals.setActiveTransactionForTest(null)
  internals.persistTransaction(null)
  rmSync(reloadRoot, { recursive: true, force: true })

  // ------------------------------------- A2 change summary (delta), end to end
  // The host must probe the drawing before and after a write call, keep the two
  // readings on the timeline record and never let a probe failure fail the CAD
  // call. The fake fingerprint returns the JSON fixture below, and the fake write
  // op mutates it, so the two probes really see different numbers.
  {
    const writeFixture = (values = {}) => {
      writeFileSync(countFixturePath, JSON.stringify({
        name: 'test.dwg',
        path: 'C:\\fake\\test.dwg',
        entities: 100,
        text: 10,
        layers: 5,
        blocks: 2,
        writeDelta: -1,
        ...values,
      }), 'utf8')
    }
    const liveOperations = () => internals.panelStateForTest().operations
    const latestOperation = () => liveOperations()[0]
    const deltaRequests = () => readLog().filter(item => item.op === 'fingerprint' && item.args?.counts === true)

    writeFixture()
    clearLog()
    const operationCountBefore = liveOperations().length
    const editResult = await runTool('cad_edit', { action: 'delete', handles: ['A2'] })
    checkTrue('A2 变更摘要: the measured write call still succeeds', editResult.ok === true)
    const editLog = readLog()
    check('A2 变更摘要: one write call sends two probes', deltaRequests().length, 2)
    const probeOrder = editLog.map(item => item.op)
    check('A2 变更摘要: the probes bracket the worker call',
      `${probeOrder.indexOf('fingerprint')}|${probeOrder.indexOf('edit')}|${probeOrder.lastIndexOf('fingerprint')}`, '0|1|2')
    const editDelta = latestOperation().delta
    check('A2 变更摘要: the record keeps both readings', `${editDelta?.before?.entities}->${editDelta?.after?.entities}`, '100->99')
    check('A2 变更摘要: the record keeps the signed change', JSON.stringify(editDelta?.change), JSON.stringify({ entities: -1, text: 0, layers: 0, blocks: 0 }))
    check('A2 变更摘要: the record keeps the untouched counters', `${editDelta?.before?.text}/${editDelta?.after?.text}`, '10/10')
    check('A2 变更摘要: one write call adds exactly one timeline row', liveOperations().length - operationCountBefore, 1)
    check('A2 变更摘要: a probe never becomes its own timeline row', liveOperations().some(item => item.tool === 'cad_fingerprint'), false)

    // The probes are panel bookkeeping, not the tool's own worker work: they must
    // not bump workerCallSeq, or a write that never reached the worker would look
    // like it touched AutoCAD and could auto-rollback an open transaction.
    writeFixture()
    const seqBeforeProbe = internals.workerCallSeqForTest()
    await internals.readPanelDeltaSummary({}, 5000)
    check('A2 变更摘要: a probe does not count as tool work', internals.workerCallSeqForTest(), seqBeforeProbe)
    const seqBeforeTool = internals.workerCallSeqForTest()
    await runTool('cad_edit', { action: 'delete', handles: ['A2'] })
    check('A2 变更摘要: only the write call counts as tool work', internals.workerCallSeqForTest(), seqBeforeTool + 1)

    // A read-only call must not pay for the probes.
    clearLog()
    await runTool('cad_query', { what: 'count' })
    check('A2 变更摘要: a read-only call sends no probe', deltaRequests().length, 0)
    check('A2 变更摘要: a read-only call keeps no delta', latestOperation().delta, undefined)

    // A dry run changes nothing, so it is not measured and does not touch the
    // fixture either (the fake worker honours dryRun).
    writeFixture()
    clearLog()
    await runTool('cad_clean', { dryRun: true, steps: ['purge'] })
    check('A2 变更摘要: a dry run sends no probe', deltaRequests().length, 0)
    check('A2 变更摘要: a dry run keeps no delta', latestOperation().delta, undefined)
    check('A2 变更摘要: a dry run leaves the drawing untouched', JSON.parse(readFileSync(countFixturePath, 'utf8')).entities, 100)

    // A routed write (args.drawing) is never sampled: the worker's document-switch
    // path is its flakiest, and two more switches per call are not worth a delta.
    writeFixture()
    clearLog()
    const routedResult = await runTool('cad_edit', { drawing: 'B.dwg', action: 'delete', handles: ['A2'] })
    check('A2 变更摘要: a routed write still succeeds', routedResult.ok, true)
    check('A2 变更摘要: a routed write sends no probe', deltaRequests().length, 0)
    check('A2 变更摘要: a routed write keeps no delta', latestOperation().delta, undefined)

    // A probe failure (worker busy, no drawing, a LISP error) must never fail the
    // write itself, and must not be retried. When the before probe fails there is
    // nothing to compare, so the after probe is skipped entirely.
    writeFixture({ fail: true })
    clearLog()
    const probeFailureResult = await runTool('cad_edit', { action: 'delete', handles: ['A2'] })
    check('A2 变更摘要: a failed probe does not fail the write', probeFailureResult.ok, true)
    check('A2 变更摘要: a failed probe leaves no delta', latestOperation().delta, undefined)
    check('A2 变更摘要: a failed before probe skips the after probe', deltaRequests().length, 1)

    // ... while a failure of the after probe keeps the successful before probe and
    // still leaves no delta.
    writeFixture({ failAfter: true })
    clearLog()
    const afterProbeFailure = await runTool('cad_edit', { action: 'delete', handles: ['A2'] })
    check('A2 变更摘要: a failed after probe does not fail the write', afterProbeFailure.ok, true)
    check('A2 变更摘要: a failed after probe leaves no delta', latestOperation().delta, undefined)
    check('A2 变更摘要: a failed after probe was attempted', deltaRequests().length, 2)

    // The active drawing changed underneath the call (another document): the two
    // readings describe different drawings, so no delta may be recorded.
    writeFixture({ switchOnWrite: true })
    clearLog()
    const swappedResult = await runTool('cad_edit', { action: 'delete', handles: ['A2'] })
    check('A2 变更摘要: a document swap produces no delta', latestOperation().delta, undefined)
    check('A2 变更摘要: the swapped call still succeeds', swappedResult.ok, true)

    // A failed write keeps its error code and no delta; only the before probe ran.
    writeFixture({ failWrite: true })
    clearLog()
    let failedWriteMessage = ''
    try {
      await runTool('cad_edit', { action: 'delete', handles: ['A2'] })
    } catch (error) {
      failedWriteMessage = String(error?.message ?? error)
    }
    checkTrue('A2 变更摘要: a failed write reports its error', /simulated write failure/.test(failedWriteMessage))
    check('A2 变更摘要: a failed write keeps no delta', latestOperation().delta, undefined)
    check('A2 变更摘要: a failed write is recorded as failed', latestOperation().ok, false)
    check('A2 变更摘要: a failed write only probes the before side', deltaRequests().length, 1)

    // The escape hatch for large drawings: no probes at all.
    writeFixture()
    clearLog()
    process.env.DSH_AUTO_CAD_NO_PANEL_DELTA = '1'
    try {
      await runTool('cad_edit', { action: 'delete', handles: ['A2'] })
    } finally {
      delete process.env.DSH_AUTO_CAD_NO_PANEL_DELTA
    }
    check('A2 变更摘要: the env switch skips both probes', deltaRequests().length, 0)
    check('A2 变更摘要: the env switch keeps no delta', latestOperation().delta, undefined)
    try { rmSync(countFixturePath, { force: true }) } catch { /* already gone */ }
  }

  // ------------------------------------------- A3 预演模式（dry run by default）
  // The panel switch must reach the tool layer through the real runTool chain and
  // land on the worker request, while an explicit dryRun always wins. The suite
  // runs with a redirected LOCALAPPDATA, so the switch's persistence is safe to
  // test here as well.
  {
    const statePath = path.join(process.env.LOCALAPPDATA, 'dsh-auto-cad', 'panel-state.json')
    const stateFileValue = () => {
      try { return JSON.parse(readFileSync(statePath, 'utf8')).dryRunDefault } catch { return 'missing' }
    }
    const cleanRequests = () => readLog().filter(item => item.op === 'clean')
    const latest = () => internals.panelStateForTest().operations[0]
    // Same counter fixture the A2 block uses; it lives in its own block scope there.
    const writeCountFixture = (values = {}) => writeFileSync(countFixturePath, JSON.stringify({
      name: 'test.dwg',
      path: 'C:\\fake\\test.dwg',
      entities: 100,
      text: 10,
      layers: 5,
      blocks: 2,
      writeDelta: -1,
      ...values,
    }), 'utf8')

    // Switch OFF: the tool's own default decides (clean writes by default).
    internals.setDryRunDefaultForTest(false)
    clearLog()
    await runTool('cad_clean', { steps: ['purge'], save: false })
    check('A3 预演模式: switch off sends the caller default', cleanRequests()[0]?.args?.dryRun, false)
    check('A3 预演模式: switch off adds no dry-run flag', latest().dryRun, undefined)

    // Switch ON: an omitted dryRun is injected and the result says so.
    clearLog()
    const enabledResponse = await internals.panelDryRunResponse({ enabled: true })
    check('A3 预演模式: enabling the switch answers with the new value', enabledResponse.payload.enabled, true)
    check('A3 预演模式: the switch is persisted for the next load', stateFileValue(), true)
    const previewViaSwitch = await runTool('cad_clean', { steps: ['purge'], save: false })
    check('A3 预演模式: the switch injects dryRun into the worker request', cleanRequests()[0]?.args?.dryRun, true)
    check('A3 预演模式: the worker echoed the injected preview flag', previewViaSwitch.dryRun, true)
    check('A3 预演模式: a previewed call is marked on the timeline', latest().dryRun, true)

    // An explicit dryRun always wins over the switch (both directions).
    clearLog()
    const explicitWrite = await runTool('cad_clean', { steps: ['purge'], save: false, dryRun: false })
    check('A3 预演模式: an explicit dryRun:false overrides the switch', cleanRequests()[0]?.args?.dryRun, false)
    check('A3 预演模式: an explicit write is not annotated', explicitWrite.dryRunDefaultApplied, undefined)
    check('A3 预演模式: an explicit write is not marked as a preview', latest().dryRun, undefined)
    clearLog()
    const explicitPreview = await runTool('cad_clean', { steps: ['purge'], save: false, dryRun: true })
    check('A3 预演模式: an explicit dryRun:true is kept', cleanRequests()[0]?.args?.dryRun, true)
    check('A3 预演模式: an explicit preview is not annotated as injected', explicitPreview.dryRunDefaultApplied, undefined)

    // The injected preview is unmistakable in the result the agent reads.
    const injected = await runTool('cad_clean', { steps: ['purge'], save: false })
    check('A3 预演模式: the injected result is flagged', injected.dryRunDefaultApplied, true)
    check('A3 预演模式: the injected result carries a warning', (injected.warnings ?? []).some(text => /预演模式已开启/.test(text)), true)
    check('A3 预演模式: the injected result keeps its own hint', typeof injected.hint, 'string')

    // Tools outside the whitelist never get a stray dryRun argument.
    clearLog()
    await runTool('cad_draw', { entities: [{ type: 'line', start: [0, 0], end: [1, 1] }] })
    check('A3 预演模式: cad_draw is never injected', readLog()[0]?.args?.dryRun, undefined)

    // The panel preflight's read-only probes keep their own arguments.
    clearLog()
    await internals.runTool(internals.findTool('cad_clean'), { steps: ['purge'], save: false }, { readOnlyProbe: true })
    check('A3 预演模式: a read-only probe is never injected', cleanRequests()[0]?.args?.dryRun, false)

    // Invalid bodies are refused and leave the switch untouched.
    check('A3 预演模式: a missing enabled value is refused', (await internals.panelDryRunResponse({})).status, 400)
    check('A3 预演模式: a non-boolean enabled value is refused', (await internals.panelDryRunResponse({ enabled: 'yes' })).status, 400)
    check('A3 预演模式: an array body is refused', (await internals.panelDryRunResponse([])).status, 400)
    check('A3 预演模式: a refused body keeps the switch on', internals.panelDryRunPayload().enabled, true)

    // A preview cannot have changed the drawing, so a FAILING preview must not
    // auto-rollback the user's open transaction (that would throw away edits the
    // preview never touched). Since A3 makes previews the default path for
    // cad_clean / cad_layer / cad_plot_style, this used to be a real data-loss path.
    {
      const previewTx = { id: 'tx-preview', document: 'test.dwg', backup: null, startedAt: new Date().toISOString() }
      internals.setActiveTransactionForTest(previewTx)
      internals.persistTransaction(previewTx)
      writeCountFixture({ failWrite: true })
      clearLog()
      let previewFailure = ''
      try {
        await runTool('cad_clean', { steps: ['purge'], save: false })
      } catch (error) {
        previewFailure = String(error?.message ?? error)
      }
      checkTrue('A3 预演模式: a failed preview reports the worker error', /simulated write failure/.test(previewFailure))
      check('A3 预演模式: a failed preview does not roll the transaction back', requestsOf(readLog(), 'transaction').length, 0)
      checkTrue('A3 预演模式: a failed preview keeps the transaction open', /事务仍打开/.test(previewFailure))
      checkTrue('A3 预演模式: a failed preview says nothing was written', /没有落盘/.test(previewFailure))
      internals.setActiveTransactionForTest(null)
      internals.persistTransaction(null)
      writeCountFixture()
    }

    // Switch OFF again: the previous behaviour comes back, and the file follows.
    const disabledResponse = await internals.panelDryRunResponse({ enabled: false })
    check('A3 预演模式: disabling the switch answers with the new value', disabledResponse.payload.enabled, false)
    check('A3 预演模式: the disabled state is persisted', stateFileValue(), false)
    clearLog()
    await runTool('cad_clean', { steps: ['purge'], save: false })
    check('A3 预演模式: after disabling, the tool default is back', cleanRequests()[0]?.args?.dryRun, false)
    check('A3 预演模式: the /panel slice reports the switch off', internals.panelDryRunPayload().enabled, false)
  }

  // =====================================================================
  // C1 面板命令队列（假 worker 端到端）
  // ---------------------------------------------------------------------
  // 规划 §C1 的验收场景：3 个 cad_preview + 1 个 cad_batch_plot 在长任务占住
  // AutoCAD 时不再 409，而是进入进程级 FIFO；长任务结束后按入队顺序真实执行。
  // 全部走真实 host 代码（panelRerunResponse → runPanelCommand → runTool →
  // runWorker），假 worker 的请求日志证明"一次只跑一条"与取消/删除/重载语义。
  // =====================================================================
  {
    // panelState is REPLACED by every savePanelState() (merge under the lock), so
    // this block must never hold a captured state object: always ask for the live
    // one. A stale reference silently loses the seeded operations.
    const panelStateNow = () => internals.panelStateForTest()
    const savedOperations = panelStateNow().operations.slice()
    const savedCurrentTask = panelStateNow().currentTask
    const savedCurrentWorkspace = panelStateNow().currentWorkspace
    const queuePayload = () => internals.panelCommandsPayload()
    const queueInternal = () => internals.panelCommandsForTest()
    const pendingPositions = () => queuePayload().pending.map(item => item.position)
    const pendingIds = () => queuePayload().pending.map(item => item.id)
    const workspaceA = path.join(tempDir, 'c1-workspace-a')
    const workspaceB = path.join(tempDir, 'c1-workspace-b')
    mkdirSync(workspaceA, { recursive: true })
    mkdirSync(workspaceB, { recursive: true })
    let recordSeq = 0
    /** Deterministic replayable panel record: the queue replays exactly these args. */
    const panelRecord = (tool, args, extra = {}) => {
      recordSeq += 1
      return {
        id: `c1-op-${recordSeq}`,
        at: new Date().toISOString(),
        tool,
        task: extra.task ?? 'C1验收',
        workspaceDir: extra.workspaceDir ?? workspaceA,
        ok: true,
        ms: 1,
        summary: `C1 ${tool}`,
        action: args.action ?? null,
        rerunable: true,
        args,
      }
    }
    // Seeded records go in front of the existing history (the panel reads
    // operations[0] first); the finally block below restores the original list.
    const seedRecords = (records) => {
      const state = panelStateNow()
      state.operations = [...records, ...state.operations]
    }
    const resetC1 = () => {
      internals.resetPanelCommandQueue()
      internals.finishActiveJob()
    }
    const realDwg = makeDwg('c1-real.dwg')
    try {
      resetC1()
      checkTrue('C1 队列: the command queue is enabled in the test environment', internals.panelCommandQueueEnabled())

      // ------------------------------ 1) 验收场景：3 预览 + 1 批图依次排队执行
      const previewRecords = [1, 2, 3].map(index => panelRecord('cad_preview', {
        path: path.join(tempDir, `c1-preview-${index}.png`),
        view: 'extents',
        refresh: true,
      }))
      const batchRecord = panelRecord('cad_batch_plot', {
        paths: [realDwg],
        layouts: ['all'],
        merge: false,
      })
      seedRecords([...previewRecords, batchRecord])
      const c1Job = internals.startActiveJob('c1-hold', 4, 'c1')
      clearLog()
      const c1Queued = []
      for (const record of [...previewRecords, batchRecord]) c1Queued.push(await internals.panelRerunResponse(record.id))
      check('C1 验收: busy reruns answer 200 instead of 409', c1Queued.every(response => response.status === 200), true)
      check('C1 验收: every busy rerun reports queued:true', c1Queued.every(response => response.payload?.queued === true), true)
      check('C1 验收: command positions are 1..4 in enqueue order', c1Queued.map(response => response.payload?.command?.position).join(','), '1,2,3,4')
      checkTrue('C1 验收: waitingFor names the long job holding the slot', c1Queued.every(response => /长任务/.test(String(response.payload?.command?.waitingFor ?? ''))))
      check('C1 验收: /panel lists 4 pending commands', queuePayload().pending.length, 4)
      check('C1 验收: pending positions climb 1/2/3/4', pendingPositions().join(','), '1,2,3,4')
      check('C1 验收: a waiting queue sends no worker request', readLog().length, 0)
      internals.finishActiveJob(c1Job)
      const preexistingIds = new Set(internals.panelStateForTest().operations.map(record => record.id))
      const c1Drained = await internals.waitPanelCommandQueueIdleForTest(20000)
      check('C1 验收: the queue drains once the long job ends', c1Drained, true)
      check('C1 验收: pending is empty after draining', queuePayload().pending.length, 0)
      const c1Last = queueInternal().last
      checkTrue('C1 验收: last records the final command as succeeded', c1Last?.ok === true)
      const c1Log = readLog()
      check('C1 验收: the fake worker received exactly 3 preview requests', requestsOf(c1Log, 'preview').length, 3)
      check('C1 验收: previews run in enqueue order', requestsOf(c1Log, 'preview').map(item => item.args?.path).join('|'), previewRecords.map(record => record.args.path).join('|'))
      // 布局模式的 cad_batch_plot 由 host 展开为 file/layouts/export_pdf 调用，
      // worker 不会收到名为 batch_plot 的 op（假 worker 从未实现它）；只有批图
      // 会发出的 layouts 请求因此是"批图开始执行"的时间线标记。
      check('C1 验收: the layout batch plot sends exactly one layouts request', requestsOf(c1Log, 'layouts').length, 1)
      const previewLogIndexes = c1Log.map((item, index) => (item.op === 'preview' ? index : -1)).filter(index => index >= 0)
      const batchStartIndex = c1Log.findIndex(item => item.op === 'layouts')
      checkTrue('C1 验收: the batch plot starts only after every preview finished', previewLogIndexes.length === 3 && batchStartIndex > previewLogIndexes[previewLogIndexes.length - 1])
      const c1Fresh = internals.panelStateForTest().operations.filter(record => !preexistingIds.has(record.id))
      checkTrue('C1 时间线: queued executions append new panel records', c1Fresh.length >= 4)
      checkTrue('C1 时间线: the preview executions are recorded ok:true', c1Fresh.filter(record => record.tool === 'cad_preview').length >= 3 && c1Fresh.filter(record => record.tool === 'cad_preview').every(record => record.ok === true))
      checkTrue('C1 时间线: the batch plot execution is recorded ok:true', c1Fresh.some(record => record.tool === 'cad_batch_plot' && record.ok === true))
      checkTrue('C1 时间线: new records keep an absolute workspaceDir', c1Fresh.every(record => typeof record.workspaceDir === 'string' && path.isAbsolute(record.workspaceDir)))
      checkTrue('C1 时间线: the panel history respects its 100-record cap', internals.panelStateForTest().operations.length <= 100)

      // ----------------------- 2) 取消队首不影响后续；被取消的命令不发任何请求
      resetC1()
      const pngCancelled = path.join(tempDir, 'c1-cancelled.png')
      const cancelHeadRecord = panelRecord('cad_preview', { path: pngCancelled, view: 'display' })
      const cancelQueryOne = panelRecord('cad_query', { what: 'count', refresh: true })
      const cancelQueryTwo = panelRecord('cad_query', { what: 'count', refresh: true, layer: '*' })
      seedRecords([cancelHeadRecord, cancelQueryOne, cancelQueryTwo])
      const cancelJob = internals.startActiveJob('c1-cancel-hold', 3, 'c1')
      const cancelQueued = []
      for (const record of [cancelHeadRecord, cancelQueryOne, cancelQueryTwo]) cancelQueued.push(await internals.panelRerunResponse(record.id))
      const cancelIds = cancelQueued.map(response => response.payload?.command?.id)
      check('C1 取消: all three commands are queued', cancelQueued.every(response => response.payload?.queued === true), true)
      const notHead = internals.panelQueueCancelResponse({ commandId: cancelIds[1] })
      check('C1 取消: cancelling a non-head command is refused', notHead.status, 409)
      check('C1 取消: the refusal code is QUEUE_HEAD_ONLY', notHead.payload?.code, 'QUEUE_HEAD_ONLY')
      check('C1 取消: the refused cancel leaves the queue intact', queuePayload().pending.length, 3)
      check('C1 取消: a missing commandId answers 400', internals.panelQueueCancelResponse({}).status, 400)
      const headCancel = internals.panelQueueCancelResponse({ commandId: cancelIds[0] })
      check('C1 取消: cancelling the head succeeds', headCancel.status, 200)
      check('C1 取消: the response names the cancelled command', headCancel.payload?.cancelled?.id, cancelIds[0])
      check('C1 取消: the remaining commands are renumbered 1/2', pendingPositions().join(','), '1,2')
      check('C1 取消: the remaining ids keep their queue order', pendingIds().join(','), `${cancelIds[1]},${cancelIds[2]}`)
      clearLog()
      internals.finishActiveJob(cancelJob)
      const cancelDrained = await internals.waitPanelCommandQueueIdleForTest(20000)
      check('C1 取消: the remaining commands still drain', cancelDrained, true)
      const cancelLog = readLog()
      check('C1 取消: the cancelled head never reached the worker', requestsOf(cancelLog, 'preview').length, 0)
      check('C1 取消: both remaining queries ran', requestsOf(cancelLog, 'query').length, 2)
      check('C1 取消: the cancelled preview wrote no PNG', existsSync(pngCancelled), false)

      // ------------------------- 3) 删除任务只清空该任务的排队项，不误删别的任务
      resetC1()
      const pngTaskA = path.join(tempDir, 'c1-task-a.png')
      const taskARecord = panelRecord('cad_preview', { path: pngTaskA, view: 'display' }, { task: 'C1任务A', workspaceDir: workspaceA })
      const taskBRecord = panelRecord('cad_query', { what: 'count', refresh: true }, { task: 'C1任务B', workspaceDir: workspaceB })
      seedRecords([taskARecord, taskBRecord])
      panelStateNow().currentTask = 'C1任务B'
      panelStateNow().currentWorkspace = workspaceB
      const deleteJob = internals.startActiveJob('c1-delete-hold', 2, 'c1')
      const enqueueA = await internals.panelRerunResponse(taskARecord.id)
      const enqueueB = await internals.panelRerunResponse(taskBRecord.id)
      check('C1 删任务: one command per task is queued', enqueueA.payload?.queued === true && enqueueB.payload?.queued === true, true)
      const deleteWhileJob = await internals.panelTaskDeleteResponse('C1任务B', false, panelStateNow())
      check('C1 删任务: a running long job still refuses the delete', deleteWhileJob.status, 409)
      check('C1 删任务: the refusal names the long job', /长任务/.test(String(deleteWhileJob.payload?.error ?? '')), true)
      check('C1 删任务: the refused delete keeps both queued commands', queuePayload().pending.length, 2)
      clearLog()
      internals.finishActiveJob(deleteJob)
      const deleteTaskB = await internals.panelTaskDeleteResponse('C1任务B', false, panelStateNow())
      check('C1 删任务: deleting task B succeeds', deleteTaskB.status, 200)
      check('C1 删任务: the response counts exactly 1 cleared command', deleteTaskB.payload?.queueCleared, 1)
      check('C1 删任务: only the task A command stays queued', queuePayload().pending.length, 1)
      check('C1 删任务: the remaining command belongs to task A', queuePayload().pending[0]?.task, 'C1任务A')
      check('C1 删任务: task B history rows are gone', internals.panelStateForTest().operations.some(record => record.task === 'C1任务B'), false)
      const deleteDrained = await internals.waitPanelCommandQueueIdleForTest(20000)
      check('C1 删任务: the remaining command drains', deleteDrained, true)
      const deleteLog = readLog()
      check('C1 删任务: task A preview ran once', requestsOf(deleteLog, 'preview').length, 1)
      check('C1 删任务: task B query never ran', requestsOf(deleteLog, 'query').length, 0)

      // ----------------------------------- 4) 命令排队期间重载插件被拒绝（409）
      // panelReloadResponse() 没有 __test 导出；这里用假的 web carrier 走真实的
      // reload 路由 handler（与面板按钮完全同一条路径），既覆盖队列守卫也不改宿主。
      const panelRouteHandlers = new Map()
      internals.registerPanelRoutes({
        inject: (deps, callback) => callback({
          get: name => (name === 'webServer'
            ? {
              register: (spec) => {
                panelRouteHandlers.set(spec.path, spec.handler ?? spec.resource)
                return () => { panelRouteHandlers.delete(spec.path) }
              },
            }
            : undefined),
          effect: () => () => {},
        }),
      })
      const reloadRoute = panelRouteHandlers.get('/dsh-auto-cad/reload')
      checkTrue('C1 重载: the reload route handler is registered', typeof reloadRoute === 'function')
      /** Call the real reload route with a loopback POST (the guard the panel passes). */
      const callReloadRoute = async () => {
        const captured = { status: null, body: null }
        const response = {
          writeHead(status) { captured.status = status },
          end(body) { captured.body = String(body ?? '') },
        }
        await reloadRoute({
          method: 'POST',
          url: '/dsh-auto-cad/reload',
          headers: {
            host: '127.0.0.1:5173',
            origin: 'http://127.0.0.1:5173',
            'sec-fetch-site': 'same-origin',
            'x-dsh-cad-token': internals.panelToken(),
          },
        }, response)
        let body = null
        try { body = JSON.parse(captured.body) } catch { body = null }
        return { status: captured.status, body }
      }
      resetC1()
      const reloadRecord = panelRecord('cad_preview', { path: path.join(tempDir, 'c1-reload.png'), view: 'display' })
      seedRecords([reloadRecord])
      const reloadJob = internals.startActiveJob('c1-reload-hold', 1, 'c1')
      const reloadEnqueue = await internals.panelRerunResponse(reloadRecord.id)
      check('C1 重载: the command is queued', reloadEnqueue.payload?.queued, true)
      const reloadBusy = await callReloadRoute()
      internals.finishActiveJob(reloadJob)
      // 同步调用：finish 与 reload 之间没有 macrotask，400ms 的队列泵来不及启动命令。
      const reloadPending = await callReloadRoute()
      check('C1 重载: a long job refuses the reload first', reloadBusy.status, 409)
      check('C1 重载: pending commands refuse the reload', reloadPending.status, 409)
      check('C1 重载: the refusal names the command queue', /命令队列/.test(String(reloadPending.body?.error ?? '')), true)
      check('C1 重载: the refused reload keeps the command queued', queuePayload().pending.length, 1)
      const generationBeforeReset = queueInternal().generation
      internals.resetPanelCommandQueue()
      check('C1 重载: reset drops the queued command', queuePayload().pending.length, 0)
      check('C1 重载: reset clears the last outcome', queueInternal().last, null)
      const reloadCleared = await callReloadRoute()
      check('C1 重载: without queued commands the queue guard no longer fires', reloadCleared.status, 501)
      check('C1 重载: the 501 is the missing pluginManager service', /pluginManager/.test(String(reloadCleared.body?.error ?? '')), true)
      check('C1 重载: reset bumps the queue generation', queueInternal().generation > generationBeforeReset, true)

      // ------- 5) 执行中的命令：删除/重载/取消都拒绝，排空与 reset 幂等（真实工具）
      resetC1()
      const runningRecord = panelRecord('cad_preview', { path: path.join(tempDir, 'c1-running.png'), view: 'display' }, { task: 'C1运行任务' })
      seedRecords([runningRecord])
      panelStateNow().currentTask = 'C1运行任务'
      panelStateNow().currentWorkspace = workspaceA
      const runJob = internals.startActiveJob('c1-run-hold', 1, 'c1')
      const runEnqueue = await internals.panelRerunResponse(runningRecord.id)
      check('C1 执行中: the command is queued first', runEnqueue.payload?.queued, true)
      clearLog()
      internals.finishActiveJob(runJob)
      // 同步 pump：返回时队首命令已经进入 runTool()，因此"工具执行窗口"是确定性
      // 的，不依赖 sleep 猜时机（这也是删除任务真正会看到的并发窗口）。
      const pumpPromise = internals.pumpPanelCommandQueue()
      const runningSnapshot = queueInternal()
      checkTrue('C1 执行中: the head command really started', runningSnapshot.running?.tool === 'cad_preview')
      const deleteDuringRun = await internals.panelTaskDeleteResponse('C1运行任务', false, panelStateNow())
      check('C1 执行中: deleting the task mid-execution is refused', deleteDuringRun.status, 409)
      check('C1 执行中: the refusal names the executing tool window', /正在执行/.test(String(deleteDuringRun.payload?.error ?? '')), true)
      const reloadDuringRun = await callReloadRoute()
      check('C1 执行中: reloading mid-execution is refused', reloadDuringRun.status, 409)
      const cancelDuringRun = internals.panelQueueCancelResponse({ commandId: runningSnapshot.running?.id ?? '' })
      check('C1 执行中: a running command cannot be cancelled from the queue', cancelDuringRun.status, 409)
      check('C1 执行中: cancelling a running command reports an empty queue', cancelDuringRun.payload?.code, 'QUEUE_EMPTY')
      await pumpPromise
      const runDrained = await internals.waitPanelCommandQueueIdleForTest(5000)
      check('C1 执行中: the queue is empty and idle afterwards', runDrained, true)
      check('C1 执行中: last records the run as succeeded', queueInternal().last?.ok, true)
      check('C1 执行中: draining an empty queue is idempotent', await internals.waitPanelCommandQueueIdleForTest(5000), true)
      internals.resetPanelCommandQueue()
      check('C1 执行中: reset clears pending commands', queuePayload().pending.length, 0)
      check('C1 执行中: reset clears the last outcome', queueInternal().last, null)
      check('C1 执行中: reset clears the queue timer', queueInternal().timerArmed, false)
      const emptyCancel = internals.panelQueueCancelResponse({ commandId: 'cmd-anything' })
      check('C1 执行中: cancelling on an empty queue answers QUEUE_EMPTY', emptyCancel.payload?.code, 'QUEUE_EMPTY')
    } finally {
      internals.resetPanelCommandQueue()
      internals.finishActiveJob()
      const state = panelStateNow()
      state.operations = savedOperations
      state.currentTask = savedCurrentTask
      state.currentWorkspace = savedCurrentWorkspace
      clearLog()
    }
  }

  // -------------------------------------- A1 plot answers reach the worker
  // The new plot parameters must travel from the tool call to the worker
  // request unchanged (the worker then resolves them against the layout).
  clearLog()
  const previewWithLineweights = await runTool('cad_preview', { path: 'a1-preview.png', plotWithLineweights: false })
  checkTrue('A1: preview with plotWithLineweights succeeds', previewWithLineweights.ok === true)
  const previewRequest = requestsOf(readLog(), 'preview')[0]
  check('A1: preview forwards plotWithLineweights', previewRequest?.args?.plotWithLineweights, false)

  clearLog()
  const exportWithPlotAnswers = await runTool('cad_file', {
    action: 'export_pdf',
    path: 'a1-export.pdf',
    plotWithLineweights: false,
    plotWithPlotStyles: true,
    plotStyle: 'monochrome.ctb',
  })
  checkTrue('A1: export_pdf with plot answers succeeds', exportWithPlotAnswers.ok === true)
  const exportRequest = requestsOf(readLog(), 'file', 'export_pdf')[0]
  check('A1: export_pdf forwards plotWithLineweights', exportRequest?.args?.plotWithLineweights, false)
  check('A1: export_pdf forwards plotWithPlotStyles', exportRequest?.args?.plotWithPlotStyles, true)
  check('A1: export_pdf forwards plotStyle', exportRequest?.args?.plotStyle, 'monochrome.ctb')

  clearLog()
  try {
    await runTool('cad_batch_plot', {
      paths: [makeDwg('a1-batch.dwg')],
      merge: false,
      previewPng: false,
      plotWithLineweights: false,
      plotWithPlotStyles: true,
      plotStyle: 'monochrome.ctb',
    })
  } catch { /* the fake worker's %PDF stub is not croppable; the request is what matters */ }
  const batchRequest = requestsOf(readLog(), 'batch_plot')[0]
  check('A1: batch plot forwards plotWithLineweights', batchRequest?.args?.plotWithLineweights, false)
  check('A1: batch plot forwards plotWithPlotStyles', batchRequest?.args?.plotWithPlotStyles, true)
  check('A1: batch plot forwards plotStyle', batchRequest?.args?.plotStyle, 'monochrome.ctb')

  // A contradictory combination is rejected on the host before any worker call.
  clearLog()
  let conflictRejected = ''
  try {
    await runTool('cad_file', { action: 'export_pdf', path: 'a1-conflict.pdf', plotWithPlotStyles: false, plotStyle: 'monochrome.ctb' })
  } catch (error) {
    conflictRejected = String(error?.message ?? error)
  }
  checkTrue('A1: a style table with plotWithPlotStyles=false is rejected', /冲突/.test(conflictRejected))
  check('A1: the rejected call never reaches the worker', readLog().length, 0)

  // The preview result cache must not serve a PNG across plotWithLineweights
  // values: the cached response also carries the old effective value.
  clearLog()
  await runTool('cad_preview', { path: 'a1-cache-a.png', view: 'extents' })
  clearLog()
  const cacheMissPreview = await runTool('cad_preview', { path: 'a1-cache-b.png', view: 'extents', plotWithLineweights: false })
  const secondPreviewRequests = requestsOf(readLog(), 'preview')
  checkTrue('A1: changing plotWithLineweights is a preview cache miss', secondPreviewRequests.length >= 1)
  check('A1: the cache-miss preview forwards the new value', secondPreviewRequests[0]?.args?.plotWithLineweights, false)
  check('A1: the cache-miss preview reports the new value', cacheMissPreview.plotWithLineweights, false)

  // Layouts-mode batch plotting forwards the plot answers to every per-layout
  // export_pdf and reports the effective values on each item.
  clearLog()
  const layoutPlot = await runTool('cad_batch_plot', {
    paths: [makeDwg('a1-layouts.dwg')],
    layouts: ['Sheet'],
    merge: false,
    plotWithLineweights: false,
    plotWithPlotStyles: true,
    plotStyle: 'monochrome.ctb',
  })
  const layoutExport = requestsOf(readLog(), 'file', 'export_pdf')[0]
  check('A1: layouts mode forwards plotWithLineweights', layoutExport?.args?.plotWithLineweights, false)
  check('A1: layouts mode forwards plotWithPlotStyles', layoutExport?.args?.plotWithPlotStyles, true)
  check('A1: layouts mode forwards plotStyle', layoutExport?.args?.plotStyle, 'monochrome.ctb')
  check('A1: layouts items report the lineweight answer', layoutPlot.items?.[0]?.plotWithLineweights, false)
  check('A1: layouts items report the style table', layoutPlot.items?.[0]?.styleSheet, 'monochrome.ctb')
  check('A1: layouts items report the answers version', layoutPlot.items?.[0]?.plotAnswersVersion, 2)
  check('A1: the layouts result carries the answers version', layoutPlot.plotAnswersVersion, 2)

  // =====================================================================
  // A3: the delivered PDF is the fact source. `cad_pdf info` reports what the
  // file really contains, `cad_pdf render` renders one page to PNG, and the
  // plot previews are rendered FROM the finished (cropped) PDF — with the old
  // -PLOT raster only as the fallback.
  // =====================================================================
  const A3_PNG = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.from('a3-rendered-page', 'ascii'),
  ])
  const workerPngBytes = readFileSync(pngSource)
  // 1) export_pdf: the preview next to the PDF is the rendered delivered page.
  clearLog()
  const previewCalls = []
  internals.setPdfPageRendererForTest(async (input, output, options) => {
    previewCalls.push({ input, output, ...options })
    writeFileSync(output, A3_PNG)
  })
  const previewed = await runTool('cad_file', {
    action: 'export_pdf', path: 'a3-preview.pdf', paperSize: A2_MEDIA, scale: '1:1', previewPng: true,
  })
  check('A3: export_pdf reports a PDF-rendered preview', previewed.previewSource, 'pdf')
  check('A3: the preview path is next to the delivered PDF', previewed.previewPng, `${previewed.path.slice(0, -4)}.png`)
  check('A3: the preview bytes are the rendered page', previewed.previewBytes, A3_PNG.length)
  check('A3: the renderer is asked for page 1', previewCalls[0]?.page, 1)
  check('A3: the preview is rendered from the delivered PDF', previewCalls[0]?.input, previewed.path)
  check('A3: the renderer gets the default fhd width', previewCalls[0]?.width, 1920)
  check('A3: the worker raster is still requested as the fallback', requestsOf(readLog(), 'file', 'export_pdf')[0]?.args?.previewPng, true)
  checkTrue('A3: the final PNG is the rendered page', readFileSync(previewed.previewPng).equals(A3_PNG))
  checkTrue('A3: the rendered PNG replaces the worker raster', readFileSync(previewed.previewPng).equals(workerPngBytes) === false)

  // 2) A renderer failure keeps the old raster and says so.
  clearLog()
  internals.setPdfPageRendererForTest(async () => { throw new Error('simulated renderer outage') })
  const fallbackPreview = await runTool('cad_file', {
    action: 'export_pdf', path: 'a3-preview-fallback.pdf', paperSize: A2_MEDIA, scale: '1:1', previewPng: true,
  })
  check('A3: a renderer failure keeps the old raster', fallbackPreview.previewSource, 'raster')
  checkTrue('A3: the fallback warns PREVIEW_FALLBACK_RASTER with the dependency',
    (fallbackPreview.warnings ?? []).some(text => text.includes('PREVIEW_FALLBACK_RASTER') && /Windows PowerShell 5\.1/.test(text)))
  checkTrue('A3: the fallback PNG is the worker raster', readFileSync(fallbackPreview.previewPng).equals(workerPngBytes))

  // 3) The rollback switch never renders and reports the raster source.
  clearLog()
  let switchCalls = 0
  internals.setPdfPageRendererForTest(async (input, output) => { switchCalls += 1; writeFileSync(output, A3_PNG) })
  const previewEnvBefore = process.env.DSH_AUTO_CAD_PREVIEW_FROM_PDF
  try {
    process.env.DSH_AUTO_CAD_PREVIEW_FROM_PDF = '0'
    const oldChain = await runTool('cad_file', {
      action: 'export_pdf', path: 'a3-old-chain.pdf', paperSize: A2_MEDIA, scale: '1:1', previewPng: true,
    })
    check('A3: the rollback switch never renders', switchCalls, 0)
    check('A3: the rollback switch reports the raster source', oldChain.previewSource, 'raster')
    check('A3: the rollback switch adds no fallback warning', (oldChain.warnings ?? []).some(text => text.includes('PREVIEW_FALLBACK_RASTER')), false)
    checkTrue('A3: the rollback switch keeps the worker PNG', readFileSync(oldChain.previewPng).equals(workerPngBytes))
  } finally {
    if (previewEnvBefore === undefined) delete process.env.DSH_AUTO_CAD_PREVIEW_FROM_PDF
    else process.env.DSH_AUTO_CAD_PREVIEW_FROM_PDF = previewEnvBefore
  }

  // 4) Model-mode batch plot: every preview comes from that drawing's cropped page.
  clearLog()
  const batchPreviewCalls = []
  internals.setPdfPageRendererForTest(async (input, output, options) => {
    batchPreviewCalls.push({ input, output, ...options })
    writeFileSync(output, A3_PNG)
  })
  const batchPreviewed = await runTool('cad_batch_plot', {
    paths: [makeDwg('a3-batch-1.dwg'), makeDwg('a3-batch-2.dwg')],
    previewPng: true,
  })
  check('A3 batch: both drawings are plotted', batchPreviewed.count, 2)
  check('A3 batch: every item preview comes from the PDF', batchPreviewed.items.map(item => item.previewSource).join(','), 'pdf,pdf')
  check('A3 batch: each item got its own render', batchPreviewCalls.length, 2)
  checkTrue('A3 batch: the renderer got the cropped page', batchPreviewCalls.every(call => /裁切/.test(String(call.input))))
  checkTrue('A3 batch: the preview lives in the preview folder', batchPreviewed.items.every(item => /预览/.test(String(item.previewPng))))
  check('A3 batch: the previews list carries the source', batchPreviewed.previews.map(item => item.source).join(','), 'pdf,pdf')
  check('A3 batch: the merged PDF still has both pages', batchPreviewed.merged?.pages, 2)
  checkTrue('A3 batch: the preview file is the rendered page', readFileSync(batchPreviewed.items[0].previewPng).equals(A3_PNG))

  // 5) cad_pdf render / info on the delivered PDF.
  clearLog()
  internals.setPdfPageRendererForTest(async (input, output) => { writeFileSync(output, A3_PNG) })
  const renderedPdf = await runTool('cad_pdf', { action: 'render', path: previewed.path, page: 1, width: 800 })
  check('A3: cad_pdf render reports a PNG', renderedPdf.validPng, true)
  check('A3: cad_pdf render reports the width', renderedPdf.width, 800)
  check('A3: cad_pdf render defaults to 中间/', /中间/.test(String(renderedPdf.path)), true)
  checkTrue('A3: cad_pdf render writes the rendered bytes', readFileSync(renderedPdf.path).equals(A3_PNG))
  let renderBadPage = ''
  try {
    await runTool('cad_pdf', { action: 'render', path: previewed.path, page: 5 })
  } catch (error) {
    renderBadPage = String(error?.message ?? error)
  }
  checkTrue('A3: cad_pdf render rejects an out-of-range page', /只有 1 页/.test(renderBadPage))
  const infoOnDelivered = await runTool('cad_pdf', { action: 'info', paths: [previewed.path] })
  check('A3: info reports the delivered page size', JSON.stringify(infoOnDelivered.files[0].pageSizesMm), JSON.stringify([[594, 420]]))
  check('A3: info reports the drawn line widths', JSON.stringify(infoOnDelivered.files[0].lineWidths.map(item => item.widthMm)), JSON.stringify([0.35]))
  check('A3: info reports the content box', infoOnDelivered.files[0].contentBBoxMm.length, 1)
  check('A3: info keeps the pre-A3 fields', `${infoOnDelivered.files[0].pages}/${JSON.stringify(infoOnDelivered.files[0].firstPageSizeMm)}`, `1/${JSON.stringify([594, 420])}`)
  internals.setPdfPageRendererForTest(null)

  // =====================================================================
  // A4: batch-plot semantics (finalPdf / pageSizeBasis / devicePageSizeMm,
  // singular drawing alias, model scale gate) and the cad_plot_style paper
  // verdict (N9: a device that rejects ISO media must not look like success).
  // =====================================================================
  clearLog()
  const a4Batch = await runTool('cad_batch_plot', { drawing: 'a4-one.dwg', merge: false })
  check('A4: the singular drawing alias plots one drawing', a4Batch.count, 1)
  const a4Requests = requestsOf(readLog(), 'batch_plot')
  check('A4: the alias reaches the worker as drawings', JSON.stringify(a4Requests[0]?.args?.drawings), JSON.stringify(['a4-one.dwg']))
  check('A4: the alias itself is not forwarded', a4Requests[0]?.args?.drawing, undefined)
  checkTrue('A4: finalPdf names the deliverable', typeof a4Batch.finalPdf === 'string' && a4Batch.finalPdf.endsWith('.pdf'))
  check('A4: pageSizeMm is the cropped content page', JSON.stringify(a4Batch.items[0].pageSizeMm), JSON.stringify([380, 250]))
  check('A4: pageSizeBasis names the crop', a4Batch.items[0].pageSizeBasis, 'cropped-content')
  check('A4: devicePageSizeMm is the device page', JSON.stringify(a4Batch.items[0].devicePageSizeMm), JSON.stringify([420, 297]))
  check('A4: a 1:1 model plot reports the effective scale', `${a4Batch.scaleApplied}|${a4Batch.effectiveScale}`, 'true|1:1')

  // A4.3: a non-1:1 model scale fails before any worker call.
  clearLog()
  let a4ScaleError = ''
  try {
    await runTool('cad_batch_plot', { paths: [makeDwg('a4-scale.dwg')], scale: '1:2', merge: false })
  } catch (error) {
    a4ScaleError = `${String(error?.code ?? '')} ${String(error?.message ?? error)}`
  }
  checkTrue('A4: a non-1:1 model scale is rejected', /BATCH_PLOT_SCALE_UNSUPPORTED/.test(a4ScaleError))
  checkTrue('A4: the scale error offers cad_file export_pdf', /cad_file/.test(a4ScaleError) && /export_pdf/.test(a4ScaleError))
  check('A4: the rejected scale never reaches the worker', requestsOf(readLog(), 'batch_plot').length, 0)

  // The rollback switch keeps the old behavior, but reports it structurally.
  const scaleEnvBefore = process.env.DSH_AUTO_CAD_BATCH_SCALE
  try {
    process.env.DSH_AUTO_CAD_BATCH_SCALE = 'warn'
    clearLog()
    const warnedScale = await runTool('cad_batch_plot', { drawing: 'a4-scale-warn.dwg', scale: '1:2', merge: false })
    check('A4: warn mode still plots 1:1', `${warnedScale.scaleApplied}|${warnedScale.effectiveScale}`, 'false|1:1')
    check('A4: warn mode reports the requested scale', warnedScale.scaleRequested, '1:2')
    check('A4: the item carries the same scale verdict', `${warnedScale.items[0].scaleApplied}|${warnedScale.items[0].effectiveScale}`, 'false|1:1')
    checkTrue('A4: warn mode explains itself without the stale v0.51 promise',
      (warnedScale.warnings ?? []).some(text => /BATCH_PLOT_SCALE_IGNORED/.test(text)
        && /尚未实现/.test(text) && /backlog/.test(text) && !/排在 v0\.51/.test(text)))
  } finally {
    if (scaleEnvBefore === undefined) delete process.env.DSH_AUTO_CAD_BATCH_SCALE
    else process.env.DSH_AUTO_CAD_BATCH_SCALE = scaleEnvBefore
  }

  // A4.2: both drawing forms at once is an argument error.
  clearLog()
  let a4AliasError = ''
  try {
    await runTool('cad_batch_plot', { drawing: 'A.dwg', drawings: ['B.dwg'] })
  } catch (error) {
    a4AliasError = String(error?.message ?? error)
  }
  checkTrue('A4: drawing + drawings is rejected', /不能同时传/.test(a4AliasError))
  check('A4: the alias conflict never reaches the worker', requestsOf(readLog(), 'batch_plot').length, 0)

  // A4.4 (N9): a layout device that rejects ISO media. Default = warned
  // (ok:true with paperApplied:false); strict = ok:false; switchDevice switches
  // the layout to DWG To PDF.pc3 and then the same sheet applies.
  writeFileSync(plotRejectMarker, '1')
  try {
    clearLog()
    const rejected = await runTool('cad_plot_style', {
      action: 'apply', style: 'monochrome.ctb', paper: 'A2', layouts: ['Model'], save: true,
    })
    check('A4 N9: the rejected sheet keeps ok:true by default', rejected.ok, true)
    check('A4 N9: the rejected sheet reports paperApplied=false', rejected.paperApplied, false)
    check('A4 N9: the rejected sheet reports mediaRejected', rejected.mediaRejected, true)
    check('A4 N9: the rejecting device is named', rejected.deviceName, 'OneNote (Desktop)')
    check('A4 N9: the per-layout facts are reported',
      `${rejected.files[0].layouts[0].paperApplied}/${rejected.files[0].layouts[0].mediaRejected}`, 'false/true')
    checkTrue('A4 N9: the rejection gets a hint', /switchDevice/.test(String(rejected.hint)))
    check('A4 N9: saved is not the only verdict', rejected.savedWithRejectedPaper, true)
    checkTrue('A4 N9: saving with a rejected sheet is called out', /保存不等于/.test((rejected.warnings ?? []).join('')))
    check('A4 N9: switchDevice is not sent unless requested', requestsOf(readLog(), 'plot_style')[0]?.args?.switchDevice, undefined)

    clearLog()
    const strictRejected = await runTool('cad_plot_style', {
      action: 'apply', style: 'monochrome.ctb', paper: 'A2', layouts: ['Model'], save: false, strict: true,
    })
    check('A4 N9: strict turns the rejection into ok:false', strictRejected.ok, false)
    check('A4 N9: strict keeps the facts', `${strictRejected.paperApplied}/${strictRejected.mediaRejected}`, 'false/true')

    clearLog()
    const switched = await runTool('cad_plot_style', {
      action: 'apply', style: 'monochrome.ctb', paper: 'A2', layouts: ['Model'], save: false, switchDevice: true,
    })
    check('A4 N9: switchDevice applies the sheet', `${switched.paperApplied}|${switched.mediaRejected}`, 'true|false')
    check('A4 N9: switchDevice reports the new device', switched.deviceName, 'DWG To PDF.pc3')
    check('A4 N9: the layout records the device switch', switched.files[0].layouts[0].deviceSwitched, true)
    check('A4 N9: the worker was asked to switch', requestsOf(readLog(), 'plot_style')[0]?.args?.switchDevice, true)
  } finally {
    rmSync(plotRejectMarker, { force: true })
  }

  // ------------------------------------------------- v0.45.1 B4: drawing routing
  // Each of the seven tools forwards `drawing` to its worker request, and the host
  // backfills the worker-reported routedTo/activeDrawing at the tool boundary —
  // including tools that build their own result object (cad_symbol/cad_part/
  // cad_bom). The legacy marker simulates an old worker: the fields stay absent.
  // v0.49.0 G3: the cad_part route case takes the new gear path, which needs a
  // begun task with a saved 交付/ target (R7) and fake fingerprint/bom_table.
  // The marker is set only for that one case so other draw-tool tests keep their
  // original fake behavior.
  const routeGearWsDir = mkdtempSync(path.join(tempDir, 'b4-gear-route-'))
  exec.workspaceDir = routeGearWsDir
  let routeGearBegin
  try {
    routeGearBegin = await runTool('cad_workspace', { action: 'begin', task: 'B4齿轮路由' })
  } finally {
    delete exec.workspaceDir
  }
  check('B4 setup: gear route workspace task begun', routeGearBegin?.action, 'begin')
  const routeGearTarget = path.join(routeGearBegin.deliverableDir, 'route-gear.dwg')
  mkdirSync(path.dirname(routeGearTarget), { recursive: true })
  writeFileSync(routeGearTarget, 'fake B4 gear target', 'utf8')
  const routedCases = [
    ['cad_frame', 'frame', { paper: 'A3', drawing: 'B.dwg' }],
    ['cad_clean', 'clean', { dryRun: true, drawing: 'B.dwg' }],
    ['cad_hatch', 'hatch', { point: [0, 0], drawing: 'B.dwg' }],
    ['cad_symbol', 'draw', { type: 'roughness', drawing: 'B.dwg' }],
    ['cad_part', 'draw', { type: 'gear', process: 'machining', params: { module: 2, teeth: 20 }, drawing: 'B.dwg' }],
    ['cad_fonts', 'fonts', { drawing: 'B.dwg' }],
    ['cad_plot_style', 'plot_style', { action: 'check', drawing: 'B.dwg' }],
  ]
  for (const [toolName, workerOp, args] of routedCases) {
    clearLog()
    const isGearRoute = toolName === 'cad_part'
    if (isGearRoute) {
      exec.workspaceDir = routeGearWsDir
      writeFileSync(gearTargetMarker, routeGearTarget, 'utf8')
    }
    let value
    try {
      value = await runTool(toolName, args)
    } finally {
      if (isGearRoute) {
        delete exec.workspaceDir
        rmSync(gearTargetMarker, { force: true })
      }
    }
    const request = requestsOf(readLog(), workerOp)[0]
    check(`B4.1 ${toolName}: drawing reaches the worker as ${workerOp}`, request?.args?.drawing, 'B.dwg')
    check(`B4.2 ${toolName}: result reports routedTo`, value.routedTo, 'B.dwg')
    check(`B4.2 ${toolName}: result reports activeDrawing`, value.activeDrawing, 'test.dwg')
    if (isGearRoute) {
      check('B4.2 cad_part gear route uses the G3 new path (recorded true)', value.recorded, true)
      check('B4.2 cad_part gear route calls bom_table once', requestsOf(readLog(), 'bom_table').length, 1)
      check('B4.2 cad_part gear route bom_table writes layer TEXT', requestsOf(readLog(), 'bom_table')[0]?.args?.layer, 'TEXT')
      const routeState = JSON.parse(readFileSync(path.join(routeGearWsDir, 'CAD输出', '.dsh-cad-workspace.json'), 'utf8'))
      const routeTask = routeState?.tasks?.[routeGearBegin.task]
      const routePart = routeTask?.drawings?.['交付/route-gear.dwg']?.parts?.[0]
      check('B4.2 cad_part gear route records one real part', routeTask?.drawings?.['交付/route-gear.dwg']?.parts?.length, 1)
      check('B4.2 cad_part gear route part points at machining/user', `${routePart?.process}/${routePart?.source}`, 'machining/user')
      check('B4.2 cad_part gear route does not fabricate a task default', routeTask?.process, undefined)
      check('B4.2 cad_part gear route result partId matches record', routePart?.id, value.partId)
    }
  }
  // cad_plot_style single-drawing mode must not also send the batch lists (the
  // worker would route twice / take the batch branch).
  clearLog()
  await runTool('cad_plot_style', { action: 'check', drawing: 'B.dwg' })
  const singleStyleRequest = requestsOf(readLog(), 'plot_style')[0]
  check('B4.1 plot_style: drawing is the only target', `${singleStyleRequest?.args?.drawings}|${singleStyleRequest?.args?.paths}`, 'undefined|undefined')
  // A custom result object still gets the routing facts (the worker result is not
  // the value the caller receives, so the tool-boundary backfill is the only path).
  clearLog()
  const bomRouted = await runTool('cad_bom', { action: 'extract', format: 'csv', drawing: 'B.dwg' })
  check('B4.2 cad_bom: the hand-built result reports routedTo', bomRouted.routedTo, 'B.dwg')
  check('B4.2 cad_bom: the hand-built result reports activeDrawing', bomRouted.activeDrawing, 'test.dwg')
  // mixing a single drawing with paths/drawings is rejected before the worker.
  clearLog()
  let mixedError = ''
  try { await runTool('cad_plot_style', { action: 'check', drawing: 'A.dwg', drawings: ['B.dwg'] }) } catch (error) { mixedError = String(error?.message ?? error) }
  checkTrue('B4.1 plot_style: drawing + drawings is rejected', /不能同时传/.test(mixedError))
  check('B4.1 plot_style: the rejected mix never reaches the worker', requestsOf(readLog(), 'plot_style').length, 0)
  // Legacy worker: the request still carries `drawing`, but the host must not
  // invent routedTo/activeDrawing when the reply has no such fields.
  writeFileSync(legacyRoutingMarker, 'legacy', 'ascii')
  try {
    clearLog()
    const legacy = await runTool('cad_frame', { paper: 'A4', drawing: 'B.dwg' })
    check('B4.2 legacy worker: drawing still reaches the worker', requestsOf(readLog(), 'frame')[0]?.args?.drawing, 'B.dwg')
    check('B4.2 legacy worker: routedTo is not fabricated', Object.hasOwn(legacy, 'routedTo'), false)
    check('B4.2 legacy worker: activeDrawing is not fabricated', Object.hasOwn(legacy, 'activeDrawing'), false)
  } finally {
    rmSync(legacyRoutingMarker, { force: true })
  }
  // A wrong-typed drawing is rejected before any worker request (silently falling
  // back to the active drawing would run the op on the wrong sheet).
  clearLog()
  let nonStringDrawing = ''
  try { await runTool('cad_frame', { paper: 'A4', drawing: { name: 'B.dwg' } }) } catch (error) { nonStringDrawing = String(error?.message ?? error) }
  checkTrue('B4: a non-string drawing is rejected', /\[INVALID_ARGUMENT\].*drawing 必须是已打开图纸名/.test(nonStringDrawing))
  check('B4: the rejected drawing never reaches the worker', requestsOf(readLog(), 'frame').length, 0)
  // plot_style list only lists style tables; a drawing target is a caller mistake.
  clearLog()
  let listDrawingError = ''
  try { await runTool('cad_plot_style', { action: 'list', drawing: 'B.dwg' }) } catch (error) { listDrawingError = String(error?.message ?? error) }
  checkTrue('B4.1 plot_style list rejects a drawing target', /不接受 drawing/.test(listDrawingError))
  check('B4.1 plot_style list+drawing never reaches the worker', requestsOf(readLog(), 'plot_style').length, 0)
  // Review M1: an AutoCAD that does not answer must surface AUTOCAD_BUSY with an
  // honest message — never DRAWING_NOT_FOUND (which would send the caller to
  // re-open/rename a drawing that is actually open).
  writeFileSync(routeBusyMarker, 'busy', 'ascii')
  try {
    clearLog()
    let busyError = null
    try { await runTool('cad_frame', { paper: 'A3', drawing: 'B.dwg' }) } catch (error) { busyError = error }
    check('B4.3: a routing call with no AutoCAD answer is AUTOCAD_BUSY', busyError?.code, 'AUTOCAD_BUSY')
    check('B4.3: it is not reported as DRAWING_NOT_FOUND', /DRAWING_NOT_FOUND|no open drawing matches/.test(String(busyError?.message ?? '')), false)
    checkTrue('B4.3: the message says AutoCAD did not answer', /not accepting automation/.test(String(busyError?.message ?? '')))
    check('B4.3: the routed request still carried drawing', requestsOf(readLog(), 'frame')[0]?.args?.drawing, 'B.dwg')
  } finally {
    rmSync(routeBusyMarker, { force: true })
  }

  // ============================================ v0.47.0 C4 负能力测试矩阵
  // "判不了" must never become "pass". This block exercises the eight matrix
  // rows from the task list at the seams the product really uses:
  //   - 9 checklist rows with two unknown -> verdict unknown (never ready)
  //   - panel preflight without AutoCAD -> AUTOCAD_UNAVAILABLE + verdict unknown
  //   - cad_finalize: no AutoCAD / empty dir / PNG-only / missing fonts /
  //     require drawing with only a PDF / unannotated wireframe
  //   - delivery.json: an exclusively locked DXF is unreadable -> verdict unknown
  // The drawing tools are stubbed; the delivery directory, file locks and the
  // manifest writer are real filesystem operations.
  const __test = internals
  {
    const c4Summary = __test.preflightVerdict([
      { status: 'ok' }, { status: 'ok' }, { status: 'ok' }, { status: 'ok' }, { status: 'ok' },
      { status: 'warn' }, { status: 'warn' },
      { status: 'unknown' }, { status: 'unknown' },
    ])
    check('C4 panel: 9 rows with 2 unknown -> verdict unknown', c4Summary.verdict, 'unknown')
    check('C4 panel: the two unknown rows are counted', c4Summary.unknown, 2)
    check('C4 panel: unknown is not folded into warn', c4Summary.warn, 2)
    check('C4 panel: an unknown verdict never claims ready', c4Summary.verdict !== 'ready', true)
  }

  const c4Ws = mkdtempSync(path.join(tempDir, 'c4-workspace-'))
  const c4Live = __test.panelStateForTest()
  const c4SavedPanel = {
    currentTask: c4Live.currentTask,
    currentWorkspace: c4Live.currentWorkspace,
    operations: c4Live.operations,
    plots: c4Live.plots,
  }
  try {
    const c4PanelTask = __test.ensureTask(c4Ws, 'C4体检')
    Object.assign(c4Live, {
      currentTask: c4PanelTask.task,
      currentWorkspace: c4Ws,
      operations: [{ id: 'c4-panel-op', task: c4PanelTask.task, tool: 'cad_package', workspaceDir: c4Ws }],
      plots: [],
    })
    __test.setPanelPreflightStatusProbeForTest(async () => {
      throw new Error('AutoCAD is not running (C4 simulated disconnect)')
    })
    const c4PanelNoAcad = await __test.panelPreflightResponse({ task: c4PanelTask.task })
    check('C4 panel no AutoCAD: HTTP 409', c4PanelNoAcad.status, 409)
    check('C4 panel no AutoCAD: code AUTOCAD_UNAVAILABLE', c4PanelNoAcad.payload?.code, 'AUTOCAD_UNAVAILABLE')
    check('C4 panel no AutoCAD: refusal carries verdict unknown', c4PanelNoAcad.payload?.verdict, 'unknown')
    check('C4 panel no AutoCAD: refusal is never ready', c4PanelNoAcad.payload?.verdict !== 'ready', true)
    __test.setPanelPreflightStatusProbeForTest(null)

    const c4Nested = ['cad_inspect', 'cad_title', 'cad_fonts', 'cad_standard', 'cad_layer', 'cad_xref', 'cad_query', 'cad_file']
    const c4Original = new Map(c4Nested.map(name => [name, __test.findTool(name).execute]))
    const c4Exec = { signal: undefined, workspaceDir: c4Ws }
    const c4Task = __test.ensureTask(c4Ws, 'C4闸门')
    const c4Deliver = c4Task.deliverableDir
    const c4Dwg = path.join(c4Deliver, 'C4图纸.dwg')
    const c4Pdf = path.join(c4Deliver, 'C4图纸.pdf')
    const c4Dxf = path.join(c4Deliver, '坏图.dxf')
    const c4DwgBytes = Buffer.concat([Buffer.from('AC1032'), Buffer.alloc(32)])
    const c4PdfBytes = pdfFixtures['a3-page.pdf']
    const c4Clean = {
      cad_inspect: args => ({ ok: true, layout: args.layout, summary: { dimensions: 2, entities: 20 }, byLayer: { OUTLINE: 18, DIM: 2 } }),
      cad_title: () => ({ ok: true, title: 'C4 验收图', titleSource: 'block-attr', titleCandidates: [] }),
      cad_fonts: () => ({ ok: true, fix: false, styles: [{ name: 'GB', missing: false }], missingCount: 0 }),
      cad_standard: () => ({ ok: true, action: 'check', scale: '1:1', overallOk: true, layers: [{ name: 'OUTLINE', ok: true }], dimStyle: { name: 'GB', ok: true, mismatches: [] }, textStyles: [{ name: 'GB', ok: true }] }),
      cad_layer: () => ({ ok: true, action: 'list', count: 2, layers: [{ name: 'OUTLINE', lineweight: 50 }, { name: 'DIM', lineweight: 25 }] }),
      cad_xref: () => ({ ok: true, action: 'list', count: 0, xrefs: [] }),
      cad_query: () => ({ ok: true, matches: [{ text: '比例 1:1' }], count: 1, truncated: false }),
      cad_file: args => ({ ok: true, action: args.action, backup: null }),
    }
    const c4Overrides = {}
    for (const name of c4Nested) {
      __test.findTool(name).execute = async args => (c4Overrides[name] ?? c4Clean[name])(args)
    }
    const c4Probe = async op => {
      if (op === 'status') return { connected: true, document: { name: 'C4图纸.dwg', path: c4Dwg, saved: true, activeLayout: 'Model', modelSpaceCount: 20, paperSpaceCount: 0 }, variables: { INSUNITS: 4, MEASUREMENT: 1 } }
      if (op === 'layouts') return { layouts: [{ name: 'Model', media: 'ISO_A3_(420.00_x_297.00_MM)', isModel: true }], count: 1, active: 'Model' }
      if (op === 'query') return { variables: { INSUNITS: 4, MEASUREMENT: 1 } }
      if (op === 'fingerprint') return { name: 'C4图纸.dwg', path: c4Dwg, saved: true, activeLayout: 'Model', modelSpaceCount: 20, paperSpaceCount: 0 }
      throw new Error(`unexpected C4 probe op ${op}`)
    }
    const c4Reset = files => {
      rmSync(c4Deliver, { recursive: true, force: true })
      mkdirSync(c4Deliver, { recursive: true })
      for (const [name, content] of Object.entries(files)) writeFileSync(path.join(c4Deliver, name), content)
    }
    const c4Attempt = async args => {
      try { return { ok: true, value: await __test.runFinalize(args, c4Exec) } }
      catch (error) { return { ok: false, error } }
    }
    const c4Row = (outcome, id) => outcome.ok
      ? outcome.value?.checks?.find(row => row.id === id)
      : outcome.error?.details?.checks?.find(row => row.id === id)

    const c4LockScript = path.join(tempDir, 'c4-hold-dxf-lock.ps1')
    const c4Ready = path.join(tempDir, 'c4-dxf-lock.ready')
    const c4Release = path.join(tempDir, 'c4-dxf-lock.release')
    writeFileSync(c4LockScript, [
      'param([string]$Path,[string]$Ready,[string]$Release)',
      '$fs = [System.IO.File]::Open($Path, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::None)',
      'try {',
      '  [System.IO.File]::WriteAllText($Ready, "locked")',
      '  while (-not [System.IO.File]::Exists($Release)) { Start-Sleep -Milliseconds 50 }',
      '} finally { $fs.Close() }',
    ].join('\n'), 'utf8')

    try {
      __test.setFinalizeProbeForTest(c4Probe)
      c4Reset({ 'C4图纸.dwg': c4DwgBytes, 'C4图纸.pdf': c4PdfBytes })
      const c4CleanRun = await c4Attempt({ require: ['drawing', 'pdf'] })
      check('C4 control: the clean fixture passes cad_finalize', c4CleanRun.ok && c4CleanRun.value?.verdict === 'pass', true)

      // 1. AutoCAD unavailable: the gate must report unknown, never pass.
      __test.setFinalizeProbeForTest(async () => { throw new Error('[AUTOCAD_UNAVAILABLE] AutoCAD is not running (C4)') })
      const c4NoAcad = await c4Attempt({ require: ['drawing', 'pdf'] })
      check('C4 finalize no AutoCAD: throws DELIVERY_BLOCKED', c4NoAcad.error?.code, 'DELIVERY_BLOCKED')
      check('C4 finalize no AutoCAD: verdict is unknown', c4NoAcad.error?.details?.verdict, 'unknown')
      check('C4 finalize no AutoCAD: every drawing row is unknown',
        (c4NoAcad.error?.details?.checks ?? []).filter(row => row.id.startsWith('drawing.') && row.status === 'unknown').length >= 9, true)
      check('C4 finalize no AutoCAD: never returns ok:true', c4NoAcad.ok, false)
      __test.setFinalizeProbeForTest(c4Probe)

      // 2. Empty 交付/: fail, with the "nothing produced" reason.
      c4Reset({})
      const c4Empty = await c4Attempt({})
      check('C4 empty dir: throws DELIVERY_BLOCKED', c4Empty.error?.code, 'DELIVERY_BLOCKED')
      check('C4 empty dir: verdict is blocked', c4Empty.error?.details?.verdict, 'blocked')
      check('C4 empty dir: deliverables row is fail', c4Row(c4Empty, 'deliverables')?.status, 'fail')
      checkTrue('C4 empty dir: detail says nothing was produced', /还没有产物/.test(c4Row(c4Empty, 'deliverables')?.detail ?? ''))

      // 3. PNG-only 交付/: fail, never treated as a real deliverable.
      c4Reset({ '预览.png': pngSource ? readFileSync(pngSource) : Buffer.from([0x89, 0x50, 0x4e, 0x47]) })
      const c4Png = await c4Attempt({})
      check('C4 only PNG: throws DELIVERY_BLOCKED', c4Png.error?.code, 'DELIVERY_BLOCKED')
      check('C4 only PNG: verdict is blocked', c4Png.error?.details?.verdict, 'blocked')
      check('C4 only PNG: deliverables row is fail', c4Row(c4Png, 'deliverables')?.status, 'fail')
      checkTrue('C4 only PNG: detail says there is no DWG/PDF', /没有 DWG 或 PDF/.test(c4Row(c4Png, 'deliverables')?.detail ?? ''))

      // 4. A title-block font is missing: readable facts, genuine fail.
      c4Reset({ 'C4图纸.dwg': c4DwgBytes, 'C4图纸.pdf': c4PdfBytes })
      c4Overrides.cad_fonts = () => ({ ok: true, fix: false, styles: [{ name: 'GB', missing: true, missingFiles: ['hztxt.shx'] }], missingCount: 1 })
      const c4Fonts = await c4Attempt({ require: ['drawing', 'pdf'] })
      delete c4Overrides.cad_fonts
      check('C4 missing font: throws DELIVERY_BLOCKED', c4Fonts.error?.code, 'DELIVERY_BLOCKED')
      check('C4 missing font: verdict is blocked, not unknown', c4Fonts.error?.details?.verdict, 'blocked')
      check('C4 missing font: drawing.fonts row is fail', c4Row(c4Fonts, 'drawing.fonts')?.status, 'fail')
      checkTrue('C4 missing font: detail names the missing file', /hztxt\.shx/.test(c4Row(c4Fonts, 'drawing.fonts')?.detail ?? ''))

      // 5. --require drawing but only a PDF exists: fail + missing:["drawing"].
      c4Reset({ 'C4图纸.pdf': c4PdfBytes })
      const c4Missing = await c4Attempt({ require: ['drawing'] })
      check('C4 require drawing: throws DELIVERY_BLOCKED', c4Missing.error?.code, 'DELIVERY_BLOCKED')
      check('C4 require drawing: details.missing is ["drawing"]', JSON.stringify(c4Missing.error?.details?.missing), '["drawing"]')
      check('C4 require drawing: verdict is blocked', c4Missing.error?.details?.verdict, 'blocked')
      checkTrue('C4 require drawing: the error text carries missing:["drawing"]', /missing:\["drawing"\]/.test(String(c4Missing.error?.message ?? '')))

      // 6. Unannotated wireframe: the content is readable, so fail (not unknown).
      c4Reset({ 'C4图纸.dwg': c4DwgBytes, 'C4图纸.pdf': c4PdfBytes })
      c4Overrides.cad_inspect = args => ({ ok: true, layout: args.layout, summary: { dimensions: 0, entities: 20 }, byLayer: { OUTLINE: 20 } })
      const c4Wire = await c4Attempt({ require: ['drawing', 'pdf'] })
      delete c4Overrides.cad_inspect
      check('C4 wireframe: throws DELIVERY_BLOCKED', c4Wire.error?.code, 'DELIVERY_BLOCKED')
      check('C4 wireframe: verdict is blocked', c4Wire.error?.details?.verdict, 'blocked')
      check('C4 wireframe: drawing.dimensions row is fail', c4Row(c4Wire, 'drawing.dimensions')?.status, 'fail')
      checkTrue('C4 wireframe: the error text names the missing dimension check', /标注/.test(String(c4Wire.error?.message ?? '')))

      // 7. DXF exists but cannot be read: manifest fingerprint is unknown, not pass.
      c4Reset({
        'C4图纸.dwg': c4DwgBytes,
        'C4图纸.pdf': c4PdfBytes,
        '坏图.dxf': '0\nSECTION\n2\nHEADER\n0\nENDSEC\n0\nEOF\n',
      })
      const c4TaskPaths = { taskDir: c4Task.taskDir, deliverableDir: c4Deliver, task: c4Task.task }
      const c4Holder = spawn('powershell.exe', [
        '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', c4LockScript,
        '-Path', c4Dxf, '-Ready', c4Ready, '-Release', c4Release,
      ], { stdio: 'ignore' })
      try {
        let c4Locked = false
        for (let i = 0; i < 100 && !c4Locked; i += 1) {
          if (existsSync(c4Ready)) c4Locked = true
          else await new Promise(resolve => setTimeout(resolve, 50))
        }
        check('C4 unreadable DXF: the exclusive lock helper is ready', c4Locked, true)
        const c4LockedManifest = await __test.writeDeliveryManifest({
          taskPaths: c4TaskPaths,
          checks: [__test.deliveryCheck('package.outputs', 'ok', 'C4 locked-DXF control')],
        })
        check('C4 unreadable DXF: manifest verdict is unknown', c4LockedManifest.verdict, 'unknown')
        check('C4 unreadable DXF: files.fingerprint row is unknown',
          c4LockedManifest.manifest.checks.find(row => row.id === 'files.fingerprint')?.status, 'unknown')
        checkTrue('C4 unreadable DXF: DXF is absent from files[]',
          !c4LockedManifest.manifest.files.some(file => file.path === '交付/坏图.dxf'))
        checkTrue('C4 unreadable DXF: not_checked records the unreadable file',
          c4LockedManifest.manifest.not_checked.some(item => item.id === 'files.sha256' && /坏图\.dxf/.test(item.reason)))
        check('C4 unreadable DXF: the on-disk manifest is unknown',
          JSON.parse(readFileSync(path.join(c4Deliver, 'delivery.json'), 'utf8')).verdict, 'unknown')
      } finally {
        writeFileSync(c4Release, 'release', 'ascii')
        await new Promise(resolve => {
          const timer = setTimeout(() => { try { c4Holder.kill() } catch { /* best effort */ } resolve() }, 3000)
          c4Holder.once('exit', () => { clearTimeout(timer); resolve() })
        })
      }
      const c4Unlocked = await __test.collectDeliveryManifestFiles(c4TaskPaths)
      check('C4 unreadable DXF: once unlocked the DXF is fingerprinted again',
        c4Unlocked.unreadable === 0 && c4Unlocked.files.some(file => file.path === '交付/坏图.dxf' && file.kind === 'dxf'), true)
    } finally {
      __test.setFinalizeProbeForTest(null)
      for (const name of c4Nested) __test.findTool(name).execute = c4Original.get(name)
    }
  } finally {
    __test.setPanelPreflightStatusProbeForTest(null)
    Object.assign(c4Live, c4SavedPanel)
    try { rmSync(c4Ws, { recursive: true, force: true }) } catch { /* best effort */ }
  }

  // ------------------------------------------- v0.49.0 G1 anchor (full G1 gate: test-gear-g1-*)
  {
    const g1AnchorWs = mkdtempSync(path.join(tempDir, 'g1-anchor-'))
    const g1Exec = { workspaceDir: g1AnchorWs, signal: undefined }
    try {
      const g1Run = (name, args) => internals.runTool(internals.findTool(name), args, g1Exec)
      let g1Conflict = ''
      try {
        await g1Run('cad_part', { type: 'gear', defaultProcess: true, process: 'machining', params: {} })
      } catch (error) { g1Conflict = error?.reason ?? '' }
      check('G1 anchor: defaultProcess conflict rejected before draw', g1Conflict, 'CONFLICTING_PROCESS_SIGNAL')
      const g1Begin = await g1Run('cad_workspace', { action: 'begin', task: 'G1锚点', process: ' cutting ', processNote: '线切割' })
      check('G1 anchor: cad_workspace stores normalized process and note', `${g1Begin.process?.value}/${g1Begin.process?.note}`, 'cutting/线切割')
      const g1StatePath = path.join(g1AnchorWs, 'CAD输出', '.dsh-cad-workspace.json')
      const g1BytesAfterBegin = readFileSync(g1StatePath, 'utf8')
      // G3 safety anchor: the current task has no saved 交付/ target yet, so R7
      // rejects read-only before draw/table/cleanup/state writes.
      clearLog()
      let g1Unresolved = null
      try {
        await g1Run('cad_part', { type: 'gear', params: { module: 2, teeth: 20 } })
      } catch (error) { g1Unresolved = error }
      check('G1 anchor: missing saved target rejected by GEAR_RECORD_TARGET_UNRESOLVED', g1Unresolved?.code, 'GEAR_RECORD_TARGET_UNRESOLVED')
      checkTrue('G1 anchor: R7 message has the frozen prefix', String(g1Unresolved?.message ?? '').startsWith('[GEAR_RECORD_TARGET_UNRESOLVED] '))
      check('G1 anchor: R7 failure performs no draw/edit/bom_table', ['draw', 'edit', 'bom_table'].reduce((sum, op) => sum + requestsOf(readLog(), op).length, 0), 0)
      checkTrue('G1 anchor: R7 failure only performed read-only fingerprint requests', readLog().every(item => item.op === 'fingerprint'))
      check('G1 anchor: R7 failure keeps state bytes unchanged', readFileSync(g1StatePath, 'utf8'), g1BytesAfterBegin)
      // Now provide a real saved target under the current task's 交付/ and retry.
      const g1TargetAbs = path.join(g1Begin.deliverableDir, 'G1-锚点.dwg')
      mkdirSync(g1Begin.deliverableDir, { recursive: true })
      writeFileSync(g1TargetAbs, 'fake G1 anchor dwg', 'utf8')
      writeFileSync(gearTargetMarker, g1TargetAbs, 'utf8')
      clearLog()
      const g1Inherited = await g1Run('cad_part', { type: 'gear', params: { module: 2, teeth: 20 } })
      check('G1 anchor: task default inherited with source task',
        `${g1Inherited.process?.value}/${g1Inherited.process?.source}/${g1Inherited.process?.inherited}`, 'cutting/task/true')
      check('G1 anchor: inherited gear call reaches fake worker draw once', requestsOf(readLog(), 'draw').length, 1)
      check('G1 anchor: inherited gear call calls bom_table once', requestsOf(readLog(), 'bom_table').length, 1)
      check('G1 anchor: bom_table targets the TEXT layer', requestsOf(readLog(), 'bom_table')[0]?.args?.layer, 'TEXT')
      check('G1 anchor: only the draw request carries backupDir',
        readLog().filter(item => item.args && Object.hasOwn(item.args, 'backupDir') && item.args.backupDir).map(item => item.op).join(','), 'draw')
      check('G1 anchor: draw request excludes the native TABLE (entities - 1)', requestsOf(readLog(), 'draw')[0]?.args?.entities?.length, g1Inherited.entities - 1)
      const g1State = internals.readWorkspaceState(path.join(g1AnchorWs, 'CAD输出'))
      check('G1 anchor: task default survives the generated drawing', g1State?.tasks?.[g1Begin.task]?.process?.value, 'cutting')
      check('G1 anchor: inherited call never rewrites the stored task default setAt', g1State?.tasks?.[g1Begin.task]?.process?.setAt, g1Begin.process?.setAt)
      const g1Drawing = g1State?.tasks?.[g1Begin.task]?.drawings?.['交付/G1-锚点.dwg']
      check('G1 anchor: G3 new path writes a real parts record', g1Drawing?.parts?.length, 1)
      check('G1 anchor: recorded part process/source/mode/rootStyle',
        `${g1Drawing?.parts?.[0]?.process}/${g1Drawing?.parts?.[0]?.source}/${g1Drawing?.parts?.[0]?.mode}/${g1Drawing?.parts?.[0]?.rootStyle}`, 'cutting/task/profile/fillet')
      check('G1 anchor: recorded part id matches return partId', g1Drawing?.parts?.[0]?.id, g1Inherited.partId)
      check('G1 anchor: recorded geometry handles match return', JSON.stringify(g1Drawing?.parts?.[0]?.handles), JSON.stringify(g1Inherited.geometryHandles))
      check('G1 anchor: single-active drawing.process summary present', g1Drawing?.process?.partId, g1Inherited.partId)
    } finally {
      try { rmSync(gearTargetMarker, { force: true }) } catch { /* best effort */ }
      try { rmSync(g1AnchorWs, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) } catch { /* best effort */ }
    }
  }
} catch (error) {
  failures += 1
  console.error(`FAIL - unexpected error: ${error?.stack ?? error}`)
} finally {
  process.chdir(originalCwd)
  for (const child of liveProbes) { try { child.kill() } catch { /* best effort */ } }
  try { clearOwnRecoverMarkers() } catch { /* best effort */ }
  try { internals?.stopDaemon() } catch { /* best effort */ }
  // Never leave a transaction marker behind for the next test run / session.
  try { internals?.setActiveTransactionForTest(null) } catch { /* best effort */ }
  try { internals?.persistTransaction(null) } catch { /* best effort */ }
  await new Promise(resolve => setTimeout(resolve, 400))
  delete process.env.DSH_AUTO_CAD_WORKER
  delete process.env.DSH_FAKE_LOG
  delete process.env.DSH_FAKE_PNG_SRC
  delete process.env.DSH_FAKE_FAIL_OPEN
  delete process.env.DSH_FAKE_FAIL_TX
  delete process.env.DSH_FAKE_FAIL_TX_FILE
  delete process.env.DSH_FAKE_PLOT_REJECT_FILE
  delete process.env.DSH_FAKE_GEAR_TARGET_FILE
  delete process.env.DSH_FAKE_LEGACY_ROUTING_FILE
  delete process.env.DSH_FAKE_ROUTE_BUSY_FILE
  delete process.env.DSH_AUTO_CAD_NO_DAEMON
  delete process.env.DSH_AUTO_CAD_NO_BACKUP
  delete process.env.LOCALAPPDATA
  try { rmSync(tempDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 }) } catch { /* worker may still hold the folder */ }
}

if (failures > 0) {
  console.error(`${failures} test(s) failed`)
  process.exit(1)
}
console.log('ALL TESTS PASSED')
