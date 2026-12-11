/**
 * Plot-overflow preflight tests (offline, Windows only).
 *
 * A 1:N -PLOT that is bigger than the device printable area is silently clipped
 * by AutoCAD (the page keeps the nominal media size, the border disappears) -
 * that is N1. `New-PlotPreflight` predicts it before the command runs and
 * `Select-PlotFitMedia` picks the one-size-up sheet for `autoFitPaper:true`.
 * Both are the REAL PowerShell functions copied out of cad-worker.ps1 (no
 * AutoCAD, no worker process), so this suite pins the printable-area matrix,
 * the page orientation swap, the skip cases and the media choice without a
 * machine dependency.
 *
 * The margins encoded here were measured on AutoCAD 2026 (25.1s, Chinese UI) on
 * 2026-12-11 by plotting solid fills covering a whole sheet with DWG To PDF.pc3:
 * A2 594x420 -> 584x386, A3 420x297 -> 410x263, A3 portrait 297x420 -> 287x386,
 * i.e. 5 mm on each side of the X axis and 17 mm on each side of the Y axis.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)))

let failures = 0
function check(label, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected)
  if (!ok) failures += 1
  console.log(`${ok ? 'ok' : 'FAIL'} - ${label}${ok ? '' : ` (expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)})`}`)
}
function checkTrue(label, value) {
  check(label, value === true, true)
}
function checkClose(label, actual, expected, tolerance = 0.01) {
  const ok = typeof actual === 'number' && Math.abs(actual - expected) <= tolerance
  if (!ok) failures += 1
  console.log(`${ok ? 'ok' : 'FAIL'} - ${label}${ok ? '' : ` (expected ${expected} ±${tolerance}, got ${JSON.stringify(actual)})`}`)
}

if (process.platform !== 'win32') {
  console.log('SKIP - plot overflow tests require Windows PowerShell')
  process.exit(0)
}

const workerPath = path.join(root, 'cad-worker.ps1')
const workerText = readFileSync(workerPath, 'utf8')

/** Copy one top-level function out of cad-worker.ps1 (same helper as test-plot-answers). */
function extractFunction(name) {
  const lines = workerText.split(/\r?\n/)
  const start = lines.findIndex(line => new RegExp(`^function ${name} \\{`).test(line))
  if (start < 0) throw new Error(`function ${name} not found in cad-worker.ps1`)
  for (let index = start + 1; index < lines.length; index += 1) {
    if (lines[index] === '}') return lines.slice(start, index + 1).join('\n')
  }
  throw new Error(`function ${name} has no closing brace`)
}

const functionNames = [
  'Get-PlotDeviceMarginsTable',
  'Get-PlotPreflightToleranceMm',
  'Get-PlotDeviceMarginMm',
  'Convert-MediaNameToSizeMm',
  'New-PlotPreflight',
  'Get-PlotFitMediaTable',
  'Select-PlotFitMedia',
  'Get-PlotMediaNames',
]
const functionSources = functionNames.map(extractFunction)

const tempDir = mkdtempSync(path.join(os.tmpdir(), 'dsh-cad-plot-overflow-'))
const harnessPath = path.join(tempDir, 'plot-overflow-harness.ps1')
const casesPath = path.join(tempDir, 'plot-overflow-cases.json')

const harness = `${functionSources.join('\n\n')}

$cases = Get-Content -LiteralPath $CaseFile -Raw | ConvertFrom-Json
$results = New-Object System.Collections.Generic.List[object]
foreach ($case in $cases) {
    $entry = [ordered]@{ id = [string]$case.id; ok = $true; error = ''; result = $null }
    try {
        if ($case.kind -eq 'preflight') {
            $paperLayout = $false
            if ($null -ne $case.paperLayout) { $paperLayout = [bool]$case.paperLayout }
            $extentsWidth = $null
            $extentsHeight = $null
            if ($null -ne $case.extentsWidth) { $extentsWidth = [double]$case.extentsWidth }
            if ($null -ne $case.extentsHeight) { $extentsHeight = [double]$case.extentsHeight }
            $entry.result = New-PlotPreflight -ExtentsWidth $extentsWidth -ExtentsHeight $extentsHeight -ScaleText ([string]$case.scaleText) -MediaName ([string]$case.media) -Device ([string]$case.device) -Orientation ([string]$case.orientation) -PaperLayout:$paperLayout
        } elseif ($case.kind -eq 'select') {
            $entry.result = Select-PlotFitMedia -ContentWidthMm ([double]$case.contentWidth) -ContentHeightMm ([double]$case.contentHeight) -Family ([string]$case.family) -Device ([string]$case.device)
        } elseif ($case.kind -eq 'media-size') {
            $entry.result = Convert-MediaNameToSizeMm -MediaName ([string]$case.mediaName)
        } elseif ($case.kind -eq 'margins') {
            $entry.result = Get-PlotDeviceMarginMm -Device ([string]$case.device)
        }
    } catch {
        $entry.ok = $false
        $entry.error = [string]$_.Exception.Message
    }
    $results.Add($entry)
}
[Console]::Out.Write(($results | ConvertTo-Json -Depth 8 -Compress))
`.replace(/\$CaseFile/g, `'${casesPath.replace(/'/g, "''")}'`)

// UTF-8 BOM: the harness embeds the temp folder path, which contains non-ASCII
// characters for many Windows users, and Windows PowerShell 5.1 would read a
// BOM-less script as ANSI and mangle it.
writeFileSync(harnessPath, `\uFEFF${harness}`, 'utf8')

const DWG = 'DWG To PDF.pc3'
const A2 = 'ISO_A2_(594.00_x_420.00_MM)'
const A3 = 'ISO_A3_(420.00_x_297.00_MM)'
const A3_PORTRAIT = 'ISO_A3_(297.00_x_420.00_MM)'
const A1 = 'ISO_A1_(841.00_x_594.00_MM)'

const cases = [
  // --- preflight: fits / overflow / rotation / tolerance -------------------
  { id: 'a2-frame-on-a2', kind: 'preflight', extentsWidth: 594, extentsHeight: 420, scaleText: '1:1', media: A2, device: DWG, orientation: 'landscape' },
  { id: 'a2-frame-on-a1', kind: 'preflight', extentsWidth: 594, extentsHeight: 420, scaleText: '1:1', media: A1, device: DWG, orientation: 'landscape' },
  { id: 'a3-frame-on-a2', kind: 'preflight', extentsWidth: 420, extentsHeight: 297, scaleText: '1:1', media: A2, device: DWG, orientation: 'landscape' },
  { id: 'a3-frame-on-a3', kind: 'preflight', extentsWidth: 420, extentsHeight: 297, scaleText: '1:1', media: A3, device: DWG, orientation: 'landscape' },
  { id: 'a2-frame-on-a3-portrait', kind: 'preflight', extentsWidth: 594, extentsHeight: 420, scaleText: '1:1', media: A3_PORTRAIT, device: DWG, orientation: 'portrait' },
  { id: 'portrait-content-fits-a3-portrait', kind: 'preflight', extentsWidth: 380, extentsHeight: 280, scaleText: '1:1', media: A3_PORTRAIT, device: DWG, orientation: 'portrait' },
  { id: 'scale-half-fits-a1', kind: 'preflight', extentsWidth: 1189, extentsHeight: 841, scaleText: '1:2', media: A1, device: DWG, orientation: 'landscape' },
  { id: 'scale-double-overflows-a3', kind: 'preflight', extentsWidth: 200, extentsHeight: 100, scaleText: '2:1', media: A3, device: DWG, orientation: 'landscape' },
  { id: 'tolerance-just-fits', kind: 'preflight', extentsWidth: 410.4, extentsHeight: 263, scaleText: '1:1', media: A3, device: DWG, orientation: 'landscape' },
  { id: 'tolerance-just-overflows', kind: 'preflight', extentsWidth: 410.6, extentsHeight: 263, scaleText: '1:1', media: A3, device: DWG, orientation: 'landscape' },
  { id: 'fit-scale-skipped', kind: 'preflight', extentsWidth: 594, extentsHeight: 420, scaleText: 'fit', media: A2, device: DWG, orientation: 'landscape' },
  { id: 'empty-scale-skipped', kind: 'preflight', extentsWidth: 594, extentsHeight: 420, scaleText: '', media: A2, device: DWG, orientation: 'landscape' },
  { id: 'paper-layout-skipped', kind: 'preflight', extentsWidth: 594, extentsHeight: 420, scaleText: '1:1', media: A2, device: DWG, orientation: 'landscape', paperLayout: true },
  { id: 'unknown-device-skipped', kind: 'preflight', extentsWidth: 594, extentsHeight: 420, scaleText: '1:1', media: A2, device: 'OneNote (Desktop)', orientation: 'landscape' },
  { id: 'no-extents-skipped', kind: 'preflight', scaleText: '1:1', media: A2, device: DWG, orientation: 'landscape' },
  { id: 'pixel-media-skipped', kind: 'preflight', extentsWidth: 594, extentsHeight: 420, scaleText: '1:1', media: 'HD_(1280.00_x_1080.00_Pixels)', device: DWG, orientation: 'landscape' },
  { id: 'no-media-skipped', kind: 'preflight', extentsWidth: 594, extentsHeight: 420, scaleText: '1:1', media: '', device: DWG, orientation: 'landscape' },
  { id: 'inch-media', kind: 'preflight', extentsWidth: 260, extentsHeight: 180, scaleText: '1:1', media: 'ANSI_A_(11.00_x_8.50_Inches)', device: DWG, orientation: 'landscape' },
  { id: 'inch-media-overflow', kind: 'preflight', extentsWidth: 280, extentsHeight: 216, scaleText: '1:1', media: 'ANSI_A_(8.50_x_11.00_Inches)', device: DWG, orientation: 'landscape' },

  // --- media selection for autoFitPaper ------------------------------------
  { id: 'select-a2-frame', kind: 'select', contentWidth: 594, contentHeight: 420, family: 'landscape', device: DWG },
  { id: 'select-700x500', kind: 'select', contentWidth: 700, contentHeight: 500, family: 'landscape', device: DWG },
  { id: 'select-900x600-none', kind: 'select', contentWidth: 900, contentHeight: 600, family: 'landscape', device: DWG },
  { id: 'select-1200x600-none', kind: 'select', contentWidth: 1200, contentHeight: 600, family: 'landscape', device: DWG },
  { id: 'select-portrait-297x420', kind: 'select', contentWidth: 297, contentHeight: 420, family: 'portrait', device: DWG },
  { id: 'select-portrait-280x380', kind: 'select', contentWidth: 280, contentHeight: 380, family: 'portrait', device: DWG },
  { id: 'select-portrait-600x900', kind: 'select', contentWidth: 600, contentHeight: 900, family: 'portrait', device: DWG },
  { id: 'select-unknown-device-none', kind: 'select', contentWidth: 594, contentHeight: 420, family: 'landscape', device: 'OneNote (Desktop)' },

  // --- media name -> physical size / device margins ------------------------
  { id: 'size-iso-a2', kind: 'media-size', mediaName: A2 },
  { id: 'size-iso-a4-portrait', kind: 'media-size', mediaName: 'ISO_A4_(210.00_x_297.00_MM)' },
  { id: 'size-iso-a0-portrait', kind: 'media-size', mediaName: 'ISO_A0_(841.00_x_1189.00_MM)' },
  { id: 'size-ansi-a', kind: 'media-size', mediaName: 'ANSI_A_(11.00_x_8.50_Inches)' },
  { id: 'size-ansi-d', kind: 'media-size', mediaName: 'ANSI_D_(34.00_x_22.00_Inches)' },
  { id: 'size-pixels-null', kind: 'media-size', mediaName: 'HD_(1280.00_x_1080.00_Pixels)' },
  { id: 'size-custom-null', kind: 'media-size', mediaName: 'My Custom Sheet' },
  { id: 'size-empty-null', kind: 'media-size', mediaName: '' },
  { id: 'margins-dwg', kind: 'margins', device: DWG },
  { id: 'margins-case-insensitive', kind: 'margins', device: 'dwg to pdf.pc3' },
  { id: 'margins-full-path', kind: 'margins', device: 'C:\\Plotters\\DWG To PDF.pc3' },
  { id: 'margins-onenote', kind: 'margins', device: 'OneNote (Desktop)' },
  { id: 'margins-empty', kind: 'margins', device: '' },
]
writeFileSync(casesPath, JSON.stringify(cases), 'utf8')

function runHarness() {
  const candidates = process.env.DSH_AUTO_CAD_SHELL === 'powershell'
    ? ['powershell.exe']
    : ['pwsh.exe', 'powershell.exe']
  let last = null
  for (const shell of candidates) {
    const result = spawnSync(shell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', harnessPath], {
      encoding: 'utf8',
      timeout: 120000,
      windowsHide: true,
    })
    last = result
    if (!result.error || result.error.code !== 'ENOENT') return result
  }
  return last
}

try {
  const run = runHarness()
  if (run.error) throw run.error
  if (run.status !== 0) throw new Error(`harness exited ${run.status}: ${run.stderr || run.stdout}`)
  const output = String(run.stdout ?? '').trim()
  const start = output.indexOf('[')
  if (start < 0) throw new Error(`harness printed no JSON: ${output.slice(0, 500)}`)
  const byId = new Map(JSON.parse(output.slice(start)).map(item => [item.id, item]))
  const entry = id => {
    const found = byId.get(id)
    if (!found) throw new Error(`missing case ${id}`)
    return found
  }

  // ---- A2 N1: a full A2 frame at 1:1 does not fit the A2 printable area
  const a2 = entry('a2-frame-on-a2')
  checkTrue('A2 frame on A2: resolves', a2.ok)
  check('A2 frame on A2: status overflow', a2.result.status, 'overflow')
  check('A2 frame on A2: content on the page is 594x420', a2.result.contentMm, [594, 420])
  check('A2 frame on A2: media is 594x420', a2.result.mediaMm, [594, 420])
  check('A2 frame on A2: printable area is 584x386', a2.result.printableMm, [584, 386])
  check('A2 frame on A2: margins are 5/17 mm', a2.result.marginsMm, [5, 17])
  check('A2 frame on A2: overflow is 10x34 mm', a2.result.overflowMm, [10, 34])

  // ---- one sheet up is enough (the autoFitPaper path)
  const a1 = entry('a2-frame-on-a1')
  check('A2 frame on A1: status fits', a1.result.status, 'fits')
  check('A2 frame on A1: printable area is 831x560', a1.result.printableMm, [831, 560])

  // ---- a normal A3 drawing still plots on A2 (no false positives)
  const a3onA2 = entry('a3-frame-on-a2')
  check('A3 frame on A2: fits (no false positive)', a3onA2.result.status, 'fits')
  const a3onA3 = entry('a3-frame-on-a3')
  check('A3 frame on A3 at 1:1: overflow (34 mm short-edge loss)', a3onA3.result.status, 'overflow')
  check('A3 frame on A3: overflow is 10x34 mm', a3onA3.result.overflowMm, [10, 34])

  // ---- portrait page rotates the content: width/height swap
  const portrait = entry('a2-frame-on-a3-portrait')
  check('A2 frame on portrait A3: overflow', portrait.result.status, 'overflow')
  check('A2 frame on portrait A3: content is swapped to 420x594', portrait.result.contentMm, [420, 594])
  check('A2 frame on portrait A3: printable is 287x386', portrait.result.printableMm, [287, 386])
  check('portrait content that fits A3 portrait: fits', entry('portrait-content-fits-a3-portrait').result.status, 'fits')

  // ---- scale factor follows the -PLOT ratio
  const half = entry('scale-half-fits-a1')
  check('1:2 halves the paper size', half.result.contentMm, [594.5, 420.5])
  check('1:2 on A1 fits', half.result.status, 'fits')
  const double = entry('scale-double-overflows-a3')
  check('2:1 doubles the paper size', double.result.contentMm, [400, 200])
  check('2:1 on A3 fits', double.result.status, 'fits')

  // ---- 0.5 mm tolerance around the printable border
  check('content 0.4 mm over the border is tolerated', entry('tolerance-just-fits').result.status, 'fits')
  check('content 0.6 mm over the border is reported', entry('tolerance-just-overflows').result.status, 'overflow')

  // ---- the "cannot know" cases are skips, never errors or false overflow
  const skips = {
    'fit-scale-skipped': 'fit-scale',
    'empty-scale-skipped': 'fit-scale',
    'paper-layout-skipped': 'paper-layout',
    'unknown-device-skipped': 'unknown-device',
    'no-extents-skipped': 'no-extents',
    'pixel-media-skipped': 'unparsable-media',
    'no-media-skipped': 'unparsable-media',
  }
  for (const [id, reason] of Object.entries(skips)) {
    const item = entry(id)
    checkTrue(`${id}: resolves`, item.ok)
    check(`${id}: status skipped`, item.result.status, 'skipped')
    check(`${id}: reason ${reason}`, item.result.reason, reason)
  }

  // ---- inch media are converted to mm before the comparison
  const inch = entry('inch-media')
  check('ANSI A landscape (11x8.5 in): media is 279.4x215.9 mm', inch.result.mediaMm, [279.4, 215.9])
  check('ANSI A landscape: printable is 269.4x181.9 mm', inch.result.printableMm, [269.4, 181.9])
  check('260x180 content fits ANSI A landscape', inch.result.status, 'fits')
  check('280x216 content overflows ANSI A portrait', entry('inch-media-overflow').result.status, 'overflow')

  // ---- autoFitPaper sheet selection: smallest same-orientation sheet that fits
  const selectA2 = entry('select-a2-frame')
  check('A2 frame: the A1 landscape sheet is chosen', selectA2.result.media, 'ISO_A1_(841.00_x_594.00_MM)')
  check('A2 frame: chosen sheet is A1', selectA2.result.sheet, 'A1')
  check('A2 frame: chosen printable is 831x560', selectA2.result.printableMm, [831, 560])
  check('700x500: A1 is still the smallest fit', entry('select-700x500').result.sheet, 'A1')
  // The device's ISO A0 exists only as 841x1189 (portrait), so a landscape
  // family has no A0 to jump to: the preflight must NOT propose the historical
  // (non-existent) "ISO_A0_(1189.00_x_841.00_MM)" name.
  check('900x600 landscape: no measured sheet fits -> null', entry('select-900x600-none').result, null)
  check('1200x600 landscape: no measured sheet fits -> null', entry('select-1200x600-none').result, null)
  check('portrait 297x420: A2 portrait is chosen', entry('select-portrait-297x420').result.media, 'ISO_A2_(420.00_x_594.00_MM)')
  check('portrait 280x380: A3 portrait is chosen', entry('select-portrait-280x380').result.sheet, 'A3')
  check('portrait 600x900: A0 portrait is chosen', entry('select-portrait-600x900').result.media, 'ISO_A0_(841.00_x_1189.00_MM)')
  check('unknown device: no sheet is proposed', entry('select-unknown-device-none').result, null)

  // ---- media name parsing (physical sizes only)
  check('ISO A2 name -> 594x420 mm', entry('size-iso-a2').result, [594, 420])
  check('ISO A4 portrait name -> 210x297 mm', entry('size-iso-a4-portrait').result, [210, 297])
  check('ISO A0 portrait name -> 841x1189 mm', entry('size-iso-a0-portrait').result, [841, 1189])
  check('ANSI A name -> 279.4x215.9 mm', entry('size-ansi-a').result, [279.4, 215.9])
  check('ANSI D name -> 863.6x558.8 mm', entry('size-ansi-d').result, [863.6, 558.8])
  check('a pixel media has no physical size', entry('size-pixels-null').result, null)
  check('a device-defined media has no physical size', entry('size-custom-null').result, null)
  check('an empty media name has no physical size', entry('size-empty-null').result, null)

  // ---- device margins: only DWG To PDF.pc3 is measured; everything else skips
  const margins = entry('margins-dwg')
  check('DWG To PDF margins are 5/17 mm', [margins.result.xMm, margins.result.yMm], [5, 17])
  check('DWG To PDF margins are reported as measured', margins.result.source, 'measured')
  check('the device name is case-insensitive', entry('margins-case-insensitive').result.device, 'dwg to pdf.pc3')
  check('a full path resolves to the same device', entry('margins-full-path').result.device, 'DWG To PDF.pc3')
  check('an unmeasured device has no margins', entry('margins-onenote').result, null)
  check('an empty device has no margins', entry('margins-empty').result, null)

  // ---- static wiring: the preflight must actually be used by export_pdf
  checkTrue('export_pdf calls New-PlotPreflight', /New-PlotPreflight -ExtentsWidth/.test(workerText))
  checkTrue('export_pdf reports PLOT_CONTENT_CLIPPED', workerText.includes('PLOT_CONTENT_CLIPPED'))
  checkTrue('the rollback switch is named DSH_AUTO_CAD_PLOT_OVERFLOW=warn', workerText.includes('DSH_AUTO_CAD_PLOT_OVERFLOW'))
  checkTrue('autoFitPaper selects a bigger sheet', workerText.includes('Select-PlotFitMedia -ContentWidthMm'))
  // EXTMIN/EXTMAX are per active space: a model-layout preflight must switch to
  // Model for the read (and restore the previous layout), otherwise a paper
  // layout that happens to be active silently disables the preflight.
  checkTrue('the preflight reads the MODEL-space extents', workerText.includes('$extents = Get-ModelSpaceExtents -Document $doc'))
  checkTrue('the model-extents helper restores the previous layout',
    workerText.includes('function Get-ModelSpaceExtents') && workerText.includes('previousLayout'))
  checkTrue('the export_pdf result carries the preflight', /preflight\s*=\s*\$preflight/.test(workerText))
  checkTrue('the export_pdf result carries the autoFitPaper plan', /autoFitPaper\s*=\s*\$autoFitInfo/.test(workerText))
  // Keep the constants pinned: the docs and the preflight must agree.
  checkTrue('the measured margins in the worker are 5/17 mm', /'dwg to pdf\.pc3' = @\(5\.0, 17\.0\)/.test(workerText))
  checkClose('the preflight tolerance stays 0.5 mm', Number(/PlotPreflightToleranceMm[^}]*return ([0-9.]+)/.exec(workerText)?.[1]), 0.5)
  // The measured fit-media table must not offer a landscape ISO A0: this device
  // has only ISO_A0_(841.00_x_1189.00_MM) (a plot with the historical landscape
  // name writes no PDF at all). Portrait A0 stays available.
  const fitTableText = /function Get-PlotFitMediaTable \{[\s\S]*?\n\}/.exec(workerText)?.[0] ?? ''
  const landscapePart = /landscape = @\(([\s\S]*?)\)\s*\n\s*portrait/.exec(fitTableText)?.[1] ?? ''
  checkTrue('the fit-media table has a landscape family block', landscapePart.length > 0)
  check('the fit-media table offers no landscape A0', /A0/.test(landscapePart), false)
  check('the fit-media table offers portrait A0', /ISO_A0_\(841\.00_x_1189\.00_MM\)/.test(fitTableText), true)
} finally {
  try { rmSync(tempDir, { recursive: true, force: true }) } catch { /* best effort */ }
}

if (failures > 0) {
  console.error(`${failures} test(s) failed`)
  process.exit(1)
}
console.log('ALL TESTS PASSED')
