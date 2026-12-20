#!/usr/bin/env node
/**
 * v0.51.0 C1 offline gate: cad_preview window/extents contract (F-01).
 *
 * No AutoCAD is started. Pure mapping/cache-key rules run directly against the
 * exported host functions; tool-level cases go through runTool('cad_preview')
 * against a fake PowerShell worker (same JSON protocol, daemon + one-shot).
 * The real AutoCAD 2026 gate lives in scripts/test-preview-real.mjs and its
 * raw evidence in 中间/v0.51.0-c1/.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { decodePng, encodePng } from '../png-tools.js'

const root = path.resolve(import.meta.dirname, '..')
let failures = 0
function check(label, actual, expected) {
  const ok = actual === expected
  if (!ok) failures += 1
  console.log(`${ok ? 'ok' : 'FAIL'} - ${label}${ok ? '' : ` (expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)})`}`)
}
function checkTrue(label, value) {
  check(label, Boolean(value), true)
}
function checkClose(label, actual, expected, tolerance = 1e-9) {
  const ok = Number.isFinite(Number(actual)) && Math.abs(Number(actual) - expected) <= tolerance
  if (!ok) failures += 1
  console.log(`${ok ? 'ok' : 'FAIL'} - ${label}${ok ? '' : ` (expected ${expected} +/- ${tolerance}, got ${actual})`}`)
}
function checkMatch(label, text, pattern) {
  const ok = pattern.test(String(text ?? ''))
  if (!ok) failures += 1
  console.log(`${ok ? 'ok' : 'FAIL'} - ${label}${ok ? '' : ` (${JSON.stringify(String(text ?? '').slice(0, 500))} did not match ${pattern})`}`)
}
function checkNotMatch(label, text, pattern) {
  check(label, pattern.test(String(text ?? '')), false)
}

if (process.platform !== 'win32') {
  console.log('SKIP - C1 preview tests require Windows PowerShell')
  process.exit(0)
}

const tempDir = mkdtempSync(path.join(os.tmpdir(), 'dsh-cad-c1-offline-'))
const imageDir = path.join(tempDir, 'images')
const outDir = path.join(tempDir, 'out')
mkdirSync(imageDir, { recursive: true })
mkdirSync(outDir, { recursive: true })
const fakeWorker = path.join(tempDir, 'fake-c1-worker.ps1')
const configPath = path.join(tempDir, 'c1-config.json')
const logPath = path.join(tempDir, 'c1-requests.ndjson')
const imageSpecs = new Map()

function imageSpec(width, height) {
  const key = `${width}x${height}`
  const file = `img-${key}.png`
  if (!imageSpecs.has(key)) {
    const data = Buffer.alloc(width * height * 3, 248)
    // A real, valid PNG of the requested dimensions; dark pixels make crops
    // identifiable without depending on AutoCAD's renderer.
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        const index = (y * width + x) * 3
        if (x === 0 || y === 0 || x === width - 1 || y === height - 1 || (x % 11 === 0 && y % 13 === 0)) {
          data[index] = 20
          data[index + 1] = 40
          data[index + 2] = 70
        }
      }
    }
    writeFileSync(path.join(imageDir, file), encodePng({ width, height, data }))
    imageSpecs.set(key, { width, height, file })
  }
  return { ...imageSpecs.get(key) }
}

writeFileSync(fakeWorker, String.raw`param([switch]$Server, [string]$RequestFile)
$ErrorActionPreference = 'Stop'
$utf8 = New-Object System.Text.UTF8Encoding($false)
function Write-Out([object]$payload) {
  $json = $payload | ConvertTo-Json -Depth 12 -Compress
  $bytes = $utf8.GetBytes($json + [string][char]10)
  $stream = [Console]::OpenStandardOutput()
  $stream.Write($bytes, 0, $bytes.Length)
  $stream.Flush()
}
function Read-Config {
  $raw = [System.IO.File]::ReadAllText([string]$env:DSH_C1_CFG, $utf8)
  $parsed = $raw | ConvertFrom-Json
  # PowerShell 7's ConvertFrom-Json turns ISO strings into DateTime objects;
  # keep the literal string from the JSON so the fake echoes extentsAt exactly.
  $match = [regex]::Match($raw, '"extentsAt"\s*:\s*"([^"]+)"')
  $parsed | Add-Member -NotePropertyName literalExtentsAt -NotePropertyValue $(if ($match.Success) { $match.Groups[1].Value } else { $null }) -Force
  return $parsed
}
function Add-Log($req) {
  $log = [string]$env:DSH_C1_LOG
  if ($log) {
    [System.IO.File]::AppendAllText($log, (($req | ConvertTo-Json -Compress -Depth 12) + [string][char]10), $utf8)
  }
}
function Handle-Request($req) {
  Add-Log $req
  $cfg = Read-Config
  $op = [string]$req.op
  $a = $req.args
  if ($null -eq $a) { $a = [pscustomobject]@{} }
  if ($op -eq 'fingerprint') {
    $d = [ordered]@{
      name = [string]$cfg.name
      path = [string]$cfg.path
      saved = $true
      readOnly = $false
      activeLayout = 'Model'
      modelSpaceCount = 1
      paperSpaceCount = 0
      dbmod = 0
      fileSize = 0
      fileMtime = 0
    }
    if ($null -ne $cfg.extents) {
      $d.extmin = @([double]$cfg.extents.min[0], [double]$cfg.extents.min[1])
      $d.extmax = @([double]$cfg.extents.max[0], [double]$cfg.extents.max[1])
    }
    if ($cfg.routedTo) { $d.routedTo = [string]$cfg.routedTo }
    if ($cfg.activeDrawing) { $d.activeDrawing = [string]$cfg.activeDrawing }
    return [ordered]@{ ok = $true; data = $d; warnings = @() }
  }
  if ($op -eq 'preview') {
    if ($null -ne $cfg.fail) {
      $when = [string]$cfg.fail.when
      $apply = $true
      if ($when -eq 'worker-window') { $apply = ([string]$a.windowMode -eq 'worker-window') }
      elseif ($when -eq 'pixel-crop') { $apply = ([string]$a.windowMode -eq 'pixel-crop') }
      elseif ($when -eq 'window') { $apply = ($null -ne $a.window) }
      elseif ($when -eq 'no-window') { $apply = ($null -eq $a.window) }
      if ($apply) {
        $fw = @()
        if ($null -ne $cfg.fail.warnings) { $fw = @($cfg.fail.warnings) }
        $p = [ordered]@{ ok = $false; error = [string]$cfg.fail.error; warnings = $fw }
        if ($null -ne $cfg.fail.errorDetails) { $p.errorDetails = $cfg.fail.errorDetails }
        return $p
      }
    }
    $key = 'hd'
    $hasMedia = ($null -ne $a.media -and ([string]$a.media).Trim())
    if ($hasMedia) {
      if ($cfg.mediaKey) { $key = [string]$cfg.mediaKey } else { $key = 'custom' }
    } elseif ($null -ne $a.size -and ([string]$a.size).Trim() -and ([string]$a.size).Trim().ToLowerInvariant() -ne 'auto') {
      $key = ([string]$a.size).Trim().ToLowerInvariant()
    } elseif ($cfg.autoSize) {
      $key = [string]$cfg.autoSize
    }
    $prop = $cfg.sizes.PSObject.Properties[$key]
    if ($null -eq $prop) { throw ("fake c1: no image fixture for size key '" + $key + "'") }
    $spec = $prop.Value
    $imgPath = Join-Path ([string]$env:DSH_C1_IMG_DIR) ([string]$spec.file)
    $target = [string]$a.path
    $dir = [System.IO.Path]::GetDirectoryName($target)
    if ($dir -and -not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Force -Path $dir | Out-Null }
    Copy-Item -LiteralPath $imgPath -Destination $target -Force
    $extObj = $null
    if ($null -ne $cfg.extents) {
      $extObj = [ordered]@{
        min = @([double]$cfg.extents.min[0], [double]$cfg.extents.min[1])
        max = @([double]$cfg.extents.max[0], [double]$cfg.extents.max[1])
        widthMm = [math]::Round(([double]$cfg.extents.max[0] - [double]$cfg.extents.min[0]), 3)
        heightMm = [math]::Round(([double]$cfg.extents.max[1] - [double]$cfg.extents.min[1]), 3)
      }
    }
    $d = [ordered]@{
      path = $target
      bytes = (Get-Item -LiteralPath $target).Length
      width = [int]$spec.width
      height = [int]$spec.height
      validPng = $true
      media = $(if ($hasMedia) { [string]$a.media } else { 'fake-media' })
      size = $key
      extents = $extObj
      extentsAt = $(if ($null -ne $extObj -and $cfg.literalExtentsAt) { [string]$cfg.literalExtentsAt } else { $null })
      layout = 'Model'
      view = $(if ($a.view) { [string]$a.view } else { 'extents' })
      rotation = $(if ($null -ne $a.rotation) { [int]$a.rotation } else { 0 })
      plotWithLineweights = $a.plotWithLineweights
      plotAnswersVersion = 2
      drawingModified = $false
      elapsedMs = 1
    }
    if ($null -ne $a.window -and $null -ne $a.windowMode -and -not $cfg.omitWindowMode) {
      $d.windowMode = [string]$a.windowMode
      $d.window = @($a.window)
    }
    if ($cfg.routedTo) { $d.routedTo = [string]$cfg.routedTo }
    if ($cfg.activeDrawing) { $d.activeDrawing = [string]$cfg.activeDrawing }
    $warnings = @()
    if ($null -ne $cfg.warnings) { $warnings = @($cfg.warnings) }
    return [ordered]@{ ok = $true; data = $d; warnings = $warnings }
  }
  return [ordered]@{ ok = $true; data = [ordered]@{ op = $op }; warnings = @() }
}
if ($RequestFile) {
  $request = ([System.IO.File]::ReadAllText($RequestFile, $utf8) | ConvertFrom-Json)
  Write-Out (Handle-Request $request)
} else {
  $reader = New-Object System.IO.StreamReader([Console]::OpenStandardInput(), $utf8)
  while ($true) {
    $line = $reader.ReadLine()
    if ($null -eq $line) { break }
    if (-not $line.Trim()) { continue }
    $request = $line | ConvertFrom-Json
    $payload = Handle-Request $request
    if ($null -ne $request.id) { $payload.id = [int]$request.id }
    Write-Out $payload
  }
}
`, 'ascii')

process.env.DSH_AUTO_CAD_WORKER = fakeWorker
process.env.DSH_AUTO_CAD_OUTPUT_DIR = outDir
process.env.LOCALAPPDATA = path.join(tempDir, 'localappdata')
process.env.DSH_C1_CFG = configPath
process.env.DSH_C1_LOG = logPath
process.env.DSH_C1_IMG_DIR = imageDir
process.env.DSH_AUTO_CAD_NO_PWSH7_NOTICE = '1'
process.env.DSH_AUTO_CAD_NO_DIAGNOSTICS = '1'
delete process.env.DSH_AUTO_CAD_NO_DAEMON
delete process.env.DSH_AUTO_CAD_PREVIEW_WINDOW
delete process.env.DSH_AUTO_CAD_NO_BACKUP

const { __test } = await import(pathToFileURL(path.join(root, 'index.js')).href)
const exec = { signal: undefined }
const runTool = (name, args) => __test.runTool(__test.findTool(name), args, exec)
const readText = rel => readFileSync(path.join(root, ...rel.split('/')), 'utf8')
const workerText = readText('cad-worker.ps1')
const indexText = readText('index.js')
const guideText = readText('docs/guide.md')
const limitsText = readText('docs/limits.md')
const changelogText = readText('CHANGELOG.md')
const pkg = JSON.parse(readText('package.json'))
const T1 = '2026-12-19T05:00:00.001Z'
const T2 = '2026-12-19T05:01:00.002Z'
const T3 = '2026-12-19T05:02:00.003Z'
const defaultSizes = {
  hd: imageSpec(80, 80),
  fhd: imageSpec(120, 80),
  qhd: imageSpec(160, 120),
  '4k': imageSpec(200, 160),
  '8k': imageSpec(240, 200),
  preview: imageSpec(30, 30),
  custom: imageSpec(40, 40),
}
let config = null
function configure(overrides = {}) {
  config = {
    name: '目标图.dwg',
    path: 'C:\\fake\\target.dwg',
    activeDrawing: '目标图.dwg',
    extents: { min: [0, 0], max: [100, 100] },
    extentsAt: T1,
    sizes: defaultSizes,
    autoSize: 'hd',
    warnings: [],
    fail: null,
    omitWindowMode: false,
    ...overrides,
  }
  writeFileSync(configPath, JSON.stringify(config), 'utf8')
}
function updateConfig(patch) {
  Object.assign(config, patch)
  writeFileSync(configPath, JSON.stringify(config), 'utf8')
}
function setMode(mode) {
  if (mode === 'auto') delete process.env.DSH_AUTO_CAD_PREVIEW_WINDOW
  else process.env.DSH_AUTO_CAD_PREVIEW_WINDOW = mode
}
function clearLog() { try { rmSync(logPath, { force: true }) } catch { /* absent */ } }
function logEntries() {
  if (!existsSync(logPath)) return []
  return readFileSync(logPath, 'utf8').split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line))
}
function previewRequests() { return logEntries().filter(item => item.op === 'preview') }
function fingerprintRequests() { return logEntries().filter(item => item.op === 'fingerprint') }
async function expectError(label, fn) {
  try {
    const value = await fn()
    failures += 1
    console.log(`FAIL - ${label} (expected an error, got ok=${value?.ok})`)
    return null
  } catch (error) {
    return error
  }
}

try {
  // --------------------------------------------------- wiring + static gates
  checkTrue('C1 offline suite is wired into test:offline', String(pkg.scripts?.['test:offline'] ?? '').includes('node scripts/test-preview-c1.mjs'))
  checkTrue('C1 real gate script exists and is opt-in (flag required)', readText('scripts/test-preview-real.mjs').includes("DSH_AUTO_CAD_PREVIEW_REAL !== '1'"))
  const previewBody = /function Op-Preview \{[\s\S]*?\n\}/.exec(workerText)?.[0] ?? ''
  const refreshIdx = previewBody.indexOf('$refresh = ($null -ne $a.refresh')
  const regenIdx = previewBody.indexOf('$doc.Regen(0)')
  const extentsReadIdx = previewBody.indexOf('$extentsInfo = Get-DocumentExtents -Document $doc')
  checkTrue('C1 worker: refresh -> Regen -> read extents ordering is explicit', refreshIdx > 0 && regenIdx > refreshIdx && extentsReadIdx > regenIdx)
  checkTrue('C1 worker: extentsAt uses ISO-8601 UTC with millisecond precision', previewBody.includes('UtcNow.ToString("yyyy-MM-dd\'T\'HH:mm:ss.fff\'Z\'"'))
  checkTrue('C1 worker: true window path plots _W with the two parsed window corners', previewBody.includes("$plotArea = '_W'") && previewBody.includes('$areaPoints = @($windowInfo.points[0], $windowInfo.points[1])') && workerText.includes('areaAnswer -ieq \'_W\''))
  const hereStart = previewBody.indexOf('$code = @"')
  const enterSlot = previewBody.indexOf('$ucsWorldEnter', hereStart)
  const plotSlot = previewBody.indexOf('(setq *dsh-p-r*', hereStart)
  const leaveSlot = previewBody.indexOf('$ucsWorldLeave', hereStart)
  checkTrue('C1 worker: _W temporarily enters World UCS and restores Previous UCS around the plot', previewBody.includes('(command "_.UCS" "_World")') && previewBody.includes('(command "_.UCS" "_Previous")') && enterSlot > hereStart && plotSlot > enterSlot && leaveSlot > plotSlot)
  checkTrue('C1 worker: no-extents and outside-extents codes exist with structured details', previewBody.includes("kind = 'no-extents'") && previewBody.includes("kind     = 'window-outside-extents'") && previewBody.includes('PREVIEW_WINDOW_OUTSIDE_EXTENTS') && previewBody.includes('PREVIEW_NO_EXTENTS'))
  checkTrue('C1 host: old reload-plugin advice is gone from source', !indexText.includes('请先重载插件'))
  checkTrue('C1 host: new codes are in classifyCadError', indexText.includes("['PREVIEW_WINDOW_OUTSIDE_EXTENTS',") && indexText.includes("['PREVIEW_NO_EXTENTS',") && indexText.includes("['PREVIEW_REFRESH_FAILED',"))
  checkTrue('C1 host: both transports use workerPayloadError', (indexText.match(/workerPayloadError\(/g) ?? []).length >= 3)
  checkTrue('C1 docs: guide describes both window paths, mapping none, errors and refresh/cache', ['windowMode', 'window-plot', 'window-crop', 'PREVIEW_WINDOW_FALLBACK_CROP', 'PREVIEW_WINDOW_SIZE_UPGRADED', 'PREVIEW_WINDOW_LOW_RESOLUTION', 'PREVIEW_MAPPING_UNAVAILABLE', 'PREVIEW_WINDOW_OUTSIDE_EXTENTS', 'PREVIEW_NO_EXTENTS', 'extentsAt', 'ageMs'].every(token => guideText.includes(token)))
  checkTrue('C1 docs: limits records C1 boundaries and 2027 not verified for C1', limitsText.includes('## v0.51.0 C1') && /2027 未跑 C1 真机门/.test(limitsText))
  checkTrue('C1 changelog: default behavior change is bold and names rollback', /### C1 预览 window \/ extents 一致性[\s\S]*\*\*默认行为变化（真机门已通过）\*\*[\s\S]*DSH_AUTO_CAD_PREVIEW_WINDOW=crop/.test(changelogText))

  // ------------------------------------------------------------ pure mapping
  const base = __test.buildPreviewMapping({ width: 1600, height: 1200, extents: { min: [0, 0], max: [200, 100], widthMm: 200, heightMm: 100 } })
  checkTrue('C1 pure: extents-fit mapping exists', base)
  checkClose('C1 pure: extents-fit scale', base?.scale, 8)
  checkClose('C1 pure: extents-fit origin y keeps letterbox', base?.origin?.[1], 125)
  check('C1 pure: extents-fit basis', base?.basis, 'extents-fit')
  check('C1 pure: no mapping without extents', __test.buildPreviewMapping({ width: 10, height: 10 }), null)
  const wideMap = __test.buildPreviewMapping({ width: 1280, height: 1080, extents: { min: [0, 0], max: [400, 300] } })
  const fullCrop = wideMap.windowToPixels([0, 0, 400, 300])
  check('C1 pure: full-extents crop is bounded, not 1x1', `${fullCrop.x},${fullCrop.y},${fullCrop.width},${fullCrop.height}`, '0,60,1280,960')
  let clampError = null
  try { wideMap.windowToPixels([0, 0, 400.01, 300]) } catch (error) { clampError = error }
  check('C1 pure: windowToPixels refuses out-of-range input', clampError?.code, 'PREVIEW_WINDOW_OUTSIDE_EXTENTS')
  check('C1 pure: out-of-range is not clamped into a width-1 crop', clampError?.message?.includes('outside'), true)
  check('C1 pure: containment exact boundary is inside', __test.previewWindowWithinExtents([0, 0, 100, 100], { min: [0, 0], max: [100, 100] }), true)
  check('C1 pure: containment accepts 1e-6 mm tolerance', __test.previewWindowWithinExtents([-1e-6, 0, 100, 100], { min: [0, 0], max: [100, 100] }), true)
  check('C1 pure: containment rejects 1e-5 mm outside', __test.previewWindowWithinExtents([-1e-5, 0, 100, 100], { min: [0, 0], max: [100, 100] }), false)
  check('C1 pure: containment rejects right overflow', __test.previewWindowWithinExtents([0, 0, 100.00001, 100], { min: [0, 0], max: [100, 100] }), false)
  check('C1 pure: containment rejects top overflow', __test.previewWindowWithinExtents([0, 0, 100, 100.00001], { min: [0, 0], max: [100, 100] }), false)
  check('C1 pure: containment rejects bottom overflow', __test.previewWindowWithinExtents([0, -0.00001, 100, 100], { min: [0, 0], max: [100, 100] }), false)
  check('C1 pure: stale +/-1e20 fingerprint extents are unusable', __test.previewFingerprintExtents({ extmin: [1e20, 1e20], extmax: [-1e20, -1e20] }), null)
  check('C1 pure: extents key changes with min/max', __test.previewExtentsKey({ min: [0, 0], max: [10, 10] }) !== __test.previewExtentsKey({ min: [0, 0], max: [10, 10.001] }), true)
  check('C1 pure: extents key stable for same extents', __test.previewExtentsKey({ min: [0, 0], max: [10, 10] }), __test.previewExtentsKey({ min: [0, 0], max: [10, 10] }))
  check('C1 pure: extents key tolerates sub-1e-9 mm JSON round-trip noise', __test.previewExtentsKey({ min: [-0.021434961403429043, 0], max: [600.0425025504053, 420.0128183607162] }), __test.previewExtentsKey({ min: [-0.021434961403429, 0], max: [600.042502550405, 420.012818360716] }))
  check('C1 pure: extents key rejects a real 4e-7 mm extents change (reviewer counterexample)', __test.previewExtentsKey({ min: [0, 0], max: [10, 10] }) !== __test.previewExtentsKey({ min: [0, 0], max: [10, 10.0000004] }), true)
  check('C1 pure: extents key still changes for a 1e-4 mm real change', __test.previewExtentsKey({ min: [0, 0], max: [10, 10] }) !== __test.previewExtentsKey({ min: [0, 0], max: [10, 10.0001] }), true)
  const rawScaleMap = __test.buildPreviewMapping({ width: 4000, height: 1080, extents: { min: [0, 0], max: [1000.0004, 100], widthMm: 1000, heightMm: 100 } })
  const rawScale = __test.previewRawMappingScale({ width: 4000, height: 1080, extents: { min: [0, 0], max: [1000.0004, 100], widthMm: 1000, heightMm: 100 } })
  checkTrue('C1 pure: raw threshold density is <4 while legacy display scale stays 4', rawScale < 4 && rawScale > 3.99999 && rawScaleMap?.scale === 4)
  checkClose('C1 pure: raw extents threshold density value', rawScale, 4000 / 1000.0004, 1e-12)
  const legacyMapping = __test.buildPreviewMapping({ width: 3840, height: 2160, extents: { min: [-0.021434961403429043, -0.01281640493868963], max: [600.0425025504053, 420.0128183607162], widthMm: 600.064, heightMm: 420.026 } })
  checkClose('C1 pure: non-window extents-fit keeps legacy rounded-width scale', legacyMapping?.scale, 5.142538795217439, 1e-12)
  check('C1 pure: non-window extents-fit keeps legacy origin', JSON.stringify(legacyMapping?.origin), JSON.stringify([-73.345879, 420.012818]))
  const windowMap = __test.buildPreviewWindowMapping({ width: 1280, height: 1080 }, [50, 50, 350, 150])
  check('C1 pure: window-plot basis', windowMap?.basis, 'window-plot')
  checkClose('C1 pure: window-plot scale fits the requested window', windowMap?.scale, 1280 / 300)
  checkClose('C1 pure: window-plot px maps a known marker', (100 - windowMap.origin[0]) * windowMap.scale, 213.3333333333, 1e-6)
  checkClose('C1 pure: window-plot py maps a known marker', (windowMap.origin[1] - 140) * windowMap.scale, 369.3333333333, 1e-6)
  check('C1 pure: crop ladder hd->fhd', __test.nextPreviewCropSize('hd'), 'fhd')
  check('C1 pure: crop ladder fhd->qhd', __test.nextPreviewCropSize('fhd'), 'qhd')
  check('C1 pure: crop ladder qhd->4k', __test.nextPreviewCropSize('qhd'), '4k')
  check('C1 pure: crop ladder 4k->8k', __test.nextPreviewCropSize('4k'), '8k')
  check('C1 pure: crop ladder stops at 8k', __test.nextPreviewCropSize('8k'), null)
  check('C1 pure: legacy preview alias starts at hd', __test.nextPreviewCropSize('preview'), 'hd')
  check('C1 pure: built-in auto gate is verified true', __test.previewWindowAutoVerified(), true)
  setMode('auto'); check('C1 pure: env unset/auto uses worker-window after gate', __test.previewWindowModeFor(), 'worker-window')
  setMode('worker'); check('C1 pure: env worker forces worker-window', __test.previewWindowModeFor(), 'worker-window')
  setMode('crop'); check('C1 pure: env crop forces pixel-crop', __test.previewWindowModeFor(), 'pixel-crop')
  setMode('nonsense'); check('C1 pure: unknown env falls back to auto/default', __test.previewWindowModeFor(), 'worker-window')
  setMode('auto')
  check('C1 pure: target name priority routedTo', __test.previewTargetDrawingName({ routedTo: 'R', activeDrawing: 'A', name: 'N' }, { drawing: 'D' }), 'R')
  check('C1 pure: target name falls back activeDrawing -> name -> args -> generic',
    [__test.previewTargetDrawingName({ activeDrawing: 'A', name: 'N' }, { drawing: 'D' }), __test.previewTargetDrawingName({ name: 'N' }, { drawing: 'D' }), __test.previewTargetDrawingName(null, { drawing: 'D' }), __test.previewTargetDrawingName(null, {})].join('|'),
    'A|N|D|当前活动图纸')
  const transportError = __test.workerPayloadError({ error: 'boom', warnings: ['w1', 'w2'], errorDetails: { kind: 'no-extents' }, code: 'X_CODE' })
  check('C1 pure: workerPayloadError preserves warnings', JSON.stringify(transportError.workerWarnings), JSON.stringify(['w1', 'w2']))
  check('C1 pure: workerPayloadError preserves details/code', `${transportError.code}|${transportError.details?.kind}`, 'X_CODE|no-extents')

  // ------------------------------------------ tool level: extents mapping
  configure()
  setMode('crop')
  __test.invalidateDrawingCaches()
  clearLog()
  const normalTarget = path.join(outDir, 'normal.png')
  const normal = await runTool('cad_preview', { path: normalTarget })
  check('C1 tool: extents view ok', normal.ok, true)
  check('C1 tool: extents view mappingBasis extents-fit', normal.mappingBasis, 'extents-fit')
  checkClose('C1 tool: extents view scale', normal.scale, 0.8)
  check('C1 tool: extents view origin', JSON.stringify(normal.origin), '[0,100]')
  check('C1 tool: extents view carries pixelsPerMm/sourceExtents', normal.pixelsPerMm === normal.scale && JSON.stringify(normal.sourceExtents) === JSON.stringify(normal.extents), true)
  check('C1 tool: extents view returns extentsAt', normal.extentsAt, T1)
  check('C1 tool: non-window has no windowMode/crop', `${Object.hasOwn(normal, 'windowMode')}|${Object.hasOwn(normal, 'crop')}`, 'false|false')
  check('C1 tool: first render cache hit=false ageMs=0', `${normal.cache.hit}|${normal.cache.ageMs}`, 'false|0')
  check('C1 tool: normal preview accepts only png output', existsSync(normalTarget), true)
  check('C1 tool: extents request did not forward window/windowMode', previewRequests()[0]?.args?.window === undefined && previewRequests()[0]?.args?.windowMode === undefined, true)

  // -------------------------------------------- tool level: mapping honesty
  configure({ extents: { min: [10, 20], max: [110, 120] }, warnings: ['worker upstream note'] })
  __test.invalidateDrawingCaches(); clearLog(); setMode('auto')
  const display = await runTool('cad_preview', { path: path.join(outDir, 'display.png'), view: 'display' })
  check('C1 display: succeeds', display.ok, true)
  check('C1 display: mappingBasis none', display.mappingBasis, 'none')
  check('C1 display: all mapping fields absent', ['scale', 'pixelsPerMm', 'origin', 'sourceExtents'].every(key => !Object.hasOwn(display, key)), true)
  check('C1 display: extents facts may remain', Array.isArray(display.extents?.min) && display.extentsAt === T1, true)
  check('C1 display: has mandatory warning', Array.isArray(display.warnings) && display.warnings.length === 2, true)
  check('C1 display: every warning starts with target drawing', (display.warnings ?? []).every(text => text.startsWith('图纸「目标图.dwg」：')), true)
  check('C1 display: warning keeps worker original text', (display.warnings ?? []).some(text => text.includes('worker upstream note')), true)
  checkMatch('C1 display: warning explains unavailable mapping and extents recommendation', (display.warnings ?? []).join('\n'), /PREVIEW_MAPPING_UNAVAILABLE[\s\S]*view="display"[\s\S]*view="extents"/)
  check('C1 display: cache still reports numeric ageMs=0 on miss', display.cache?.ageMs, 0)
  check('C1 display: not cached', __test.previewCacheSize() >= 0 && previewRequests().length === 1, true)

  configure({ warnings: [] }); __test.invalidateDrawingCaches(); clearLog()
  const limits = await runTool('cad_preview', { path: path.join(outDir, 'limits.png'), view: 'limits' })
  check('C1 limits: mappingBasis none', limits.mappingBasis, 'none')
  check('C1 limits: mapping keys absent', ['scale', 'pixelsPerMm', 'origin', 'sourceExtents'].every(key => !Object.hasOwn(limits, key)), true)
  check('C1 limits: mandatory warning prefixed with drawing', (limits.warnings ?? []).length === 1 && limits.warnings[0].startsWith('图纸「目标图.dwg」：') && limits.warnings[0].includes('PREVIEW_MAPPING_UNAVAILABLE') && limits.warnings[0].includes('view="limits"'), true)
  check('C1 limits: extents/extentsAt still factual', limits.extentsAt === T1 && limits.extents?.min?.[0] === 0, true)

  configure(); __test.invalidateDrawingCaches(); clearLog()
  const rotated = await runTool('cad_preview', { path: path.join(outDir, 'rotated.png'), view: 'extents', rotation: 90 })
  check('C1 rotated: succeeds', rotated.ok, true)
  check('C1 rotated: mappingBasis none', rotated.mappingBasis, 'none')
  check('C1 rotated: mapping keys absent', ['scale', 'pixelsPerMm', 'origin', 'sourceExtents'].every(key => !Object.hasOwn(rotated, key)), true)
  check('C1 rotated: warning prefixed and explains rotation', (rotated.warnings ?? []).length === 1 && rotated.warnings[0].startsWith('图纸「目标图.dwg」：') && rotated.warnings[0].includes('rotation=90'), true)
  check('C1 rotated: worker saw rotation=90', previewRequests()[0]?.args?.rotation, 90)

  configure(); setMode('auto'); __test.invalidateDrawingCaches(); clearLog()
  const badView = await expectError('C1 params: window with view=display is rejected', () => runTool('cad_preview', { path: path.join(outDir, 'bad-view.png'), view: 'display', window: [0, 0, 5, 5] }))
  check('C1 params: window+display error explains window 仅配合 view="extents"', badView?.message?.includes('window 仅配合 view="extents"'), true)
  const badRot = await expectError('C1 params: window with rotation=90 is rejected', () => runTool('cad_preview', { path: path.join(outDir, 'bad-rot.png'), rotation: 90, window: [0, 0, 5, 5] }))
  check('C1 params: window+rotation error names rotation', badRot?.message?.includes('rotation=0') && badRot?.message?.includes('rotation=90'), true)
  let badType = null
  try { await runTool('cad_preview', { path: path.join(outDir, 'bad-type.png'), window: [0, 0, '10', 5] }) } catch (error) { badType = error }
  checkTrue('C1 params: numeric-string window value is rejected', Boolean(badType))

  configure({ extents: { min: [0, 0], max: [0, 100] }, warnings: ['degenerate extents warning'] }); __test.invalidateDrawingCaches(); clearLog()
  const invalidExt = await expectError('C1 invalid extents: zero-width extents is an explicit error', () => runTool('cad_preview', { path: path.join(outDir, 'invalid-extents.png') }))
  checkTrue('C1 invalid extents: code + target + upstream warnings, no fake mapping', invalidExt?.code === 'PREVIEW_INVALID_EXTENTS' && invalidExt?.message?.startsWith('[PREVIEW_INVALID_EXTENTS] ') && invalidExt?.message?.includes('目标图.dwg') && invalidExt?.message?.includes('degenerate extents warning'))

  configure(); __test.invalidateDrawingCaches(); clearLog()
  const warned = await runTool('cad_preview', { path: path.join(outDir, 'warned.png') })
  check('C1 success warnings: raw worker warnings are preserved after drawing prefix', (warned.warnings ?? []).length === 0, true)
  updateConfig({ warnings: ['first worker warning', 'second worker warning'] }); __test.invalidateDrawingCaches()
  const warned2 = await runTool('cad_preview', { path: path.join(outDir, 'warned2.png') })
  check('C1 success warnings: both listed', (warned2.warnings ?? []).length === 2, true)
  check('C1 success warnings: each starts with target name and keeps original', (warned2.warnings ?? []).every(text => text.startsWith('图纸「目标图.dwg」：') && /first worker warning|second worker warning/.test(text)), true)

  // ----------------------------------------- tool level: window routes
  configure({ extents: { min: [0, 0], max: [10, 10] }, sizes: { ...defaultSizes, hd: imageSpec(120, 80) } })
  setMode('auto'); __test.invalidateDrawingCaches(); clearLog()
  const autoWorkerTarget = path.join(outDir, 'auto-worker.png')
  const autoWorker = await runTool('cad_preview', { path: autoWorkerTarget, window: [2, 2, 8, 8] })
  check('C1 worker-window: auto resolves to worker-window after gate', autoWorker.windowMode, 'worker-window')
  check('C1 worker-window: mappingBasis window-plot', autoWorker.mappingBasis, 'window-plot')
  check('C1 worker-window: no crop field', Object.hasOwn(autoWorker, 'crop'), false)
  check('C1 worker-window: echoes requested window', JSON.stringify(autoWorker.window), '[2,2,8,8]')
  checkClose('C1 worker-window: scale from returned image/window', autoWorker.scale, Math.min(120 / 6, 80 / 6))
  checkClose('C1 worker-window: origin from fit box', autoWorker.origin?.[1], 8 + ((80 - 6 * Math.min(120 / 6, 80 / 6)) / 2) / Math.min(120 / 6, 80 / 6), 2e-6)
  check('C1 worker-window: cache miss with ageMs numeric', `${autoWorker.cache?.hit}|${autoWorker.cache?.ageMs}`, 'false|0')
  check('C1 worker-window: extentsAt preserved', autoWorker.extentsAt, T1)
  check('C1 worker-window: worker got window + worker-window mode', JSON.stringify(previewRequests()[0]?.args?.window) + '|' + previewRequests()[0]?.args?.windowMode, '[2,2,8,8]|worker-window')
  check('C1 worker-window: only one worker preview call', previewRequests().length, 1)
  check('C1 worker-window: published worker PNG bytes unchanged', readFileSync(autoWorkerTarget).equals(readFileSync(path.join(imageDir, imageSpec(120, 80).file))), true)
  const panelAfterWorker = __test.panelStateForTest()
  checkTrue('C1 panel: worker-window recorded once at the final target, no ephemeral temp plot entries',
    (panelAfterWorker.plots ?? []).filter(item => String(item.path ?? '').includes('auto-worker.png')).length === 1
    && !(panelAfterWorker.plots ?? []).some(item => /dsh-cad-preview-/i.test(String(item.path ?? ''))))

  configure({ extents: { min: [0, 0], max: [10, 10] } })
  setMode('crop'); __test.invalidateDrawingCaches(); clearLog()
  const cropTarget = path.join(outDir, 'crop.png')
  const cropped = await runTool('cad_preview', { path: cropTarget, window: [2, 2, 8, 8] })
  check('C1 pixel-crop: windowMode pixel-crop', cropped.windowMode, 'pixel-crop')
  check('C1 pixel-crop: mappingBasis window-crop', cropped.mappingBasis, 'window-crop')
  checkClose('C1 pixel-crop: scale is full-fit density', cropped.scale, 8)
  check('C1 pixel-crop: origin is crop top-left drawing coordinate', JSON.stringify(cropped.origin), '[2,8]')
  check('C1 pixel-crop: crop rect', JSON.stringify(cropped.crop), JSON.stringify({ x: 16, y: 16, width: 48, height: 48 }))
  check('C1 pixel-crop: result width/height equal crop', `${cropped.width}x${cropped.height}`, '48x48')
  check('C1 pixel-crop: actual PNG dimensions match', decodePng(readFileSync(cropTarget)).width + 'x' + decodePng(readFileSync(cropTarget)).height, '48x48')
  check('C1 pixel-crop: size not upgraded at 8 px/mm', `${cropped.size}|${cropped.sizeUpgraded}`, 'hd|false')
  check('C1 pixel-crop: no size or low-res warnings', (cropped.warnings ?? []).length, 0)
  check('C1 pixel-crop: worker got pixel-crop mode with window for validation', JSON.stringify(previewRequests()[0]?.args?.window) + '|' + previewRequests()[0]?.args?.windowMode, '[2,2,8,8]|pixel-crop')

  // --------------------------------------------------- tool level: cache key
  __test.invalidateDrawingCaches(); clearLog(); configure({ extents: { min: [0, 0], max: [10, 10] }, extentsAt: T1 }); setMode('crop')
  const c1 = await runTool('cad_preview', { path: path.join(outDir, 'cache-1.png'), window: [2, 2, 8, 8] })
  const previewsAfterFirst = previewRequests().length
  const c2 = await runTool('cad_preview', { path: path.join(outDir, 'cache-2.png'), window: [2, 2, 8, 8] })
  check('C1 cache: same extents hits', c2.cache?.hit, true)
  checkTrue('C1 cache: hit ageMs is numeric >= 0', typeof c2.cache?.ageMs === 'number' && c2.cache.ageMs >= 0)
  check('C1 cache: hit keeps original extentsAt', c2.extentsAt, T1)
  check('C1 cache: hit served without another preview call', previewRequests().length, previewsAfterFirst)
  check('C1 cache: cached bytes written to the new target', readFileSync(path.join(outDir, 'cache-1.png')).equals(readFileSync(path.join(outDir, 'cache-2.png'))), true)
  check('C1 cache: hit keeps window mapping fields', c2.windowMode === 'pixel-crop' && c2.mappingBasis === 'window-crop' && JSON.stringify(c2.origin) === JSON.stringify(c1.origin), true)

  updateConfig({ extents: { min: [0, 0], max: [12, 12] }, extentsAt: T2 })
  clearLog()
  const c3 = await runTool('cad_preview', { path: path.join(outDir, 'cache-3.png'), window: [2, 2, 8, 8] })
  check('C1 cache: same fingerprint + changed extents MUST miss', c3.cache?.hit, false)
  check('C1 cache: miss ageMs=0', c3.cache?.ageMs, 0)
  check('C1 cache: new extentsAt returned after extents change', c3.extentsAt, T2)
  checkClose('C1 cache: mapping uses changed extents', c3.scale, 80 / 12)
  check('C1 cache: changed extents did call worker once', previewRequests().length, 1)
  const c4 = await runTool('cad_preview', { path: path.join(outDir, 'cache-4.png'), window: [2, 2, 8, 8] })
  check('C1 cache: stable changed extents then hit with new extentsAt', `${c4.cache?.hit}|${c4.extentsAt}`, 'true|' + T2)
  check('C1 cache: second stable request reused worker result', previewRequests().length, 1)

  updateConfig({ extents: { min: [1, 1], max: [13, 13] }, extentsAt: T3 })
  clearLog()
  const r1 = await runTool('cad_preview', { path: path.join(outDir, 'refresh-1.png'), window: [2, 2, 8, 8], refresh: true })
  check('C1 refresh: skips cache (hit false ageMs 0)', `${r1.cache?.hit}|${r1.cache?.ageMs}`, 'false|0')
  check('C1 refresh: worker got refresh:true', previewRequests()[0]?.args?.refresh, true)
  check('C1 refresh: returns freshly read extentsAt', r1.extentsAt, T3)
  checkClose('C1 refresh: mapping uses refreshed extents', r1.scale, 80 / 12)
  const r2 = await runTool('cad_preview', { path: path.join(outDir, 'refresh-2.png'), window: [2, 2, 8, 8] })
  check('C1 refresh: immediately following non-refresh hits cache', r2.cache?.hit, true)
  check('C1 refresh: cache hit preserves the refreshed extentsAt', r2.extentsAt, T3)
  check('C1 refresh: no extra worker preview on hit', previewRequests().length, 1)

  configure({ extents: null, warnings: [] }); __test.invalidateDrawingCaches(); clearLog(); setMode('crop')
  const lim1 = await runTool('cad_preview', { path: path.join(outDir, 'noext-limits-1.png'), view: 'limits' })
  const lim2 = await runTool('cad_preview', { path: path.join(outDir, 'noext-limits-2.png'), view: 'limits' })
  check('C1 cache: no usable extents => no cache entry with bare key', `${lim1.cache?.hit}|${lim2.cache?.hit}|${previewRequests().length}`, 'false|false|2')
  check('C1 cache: extentsAt null when extents unavailable (limits still renders)', `${lim1.mappingBasis}|${lim1.extentsAt}`, 'none|null')
  check('C1 cache: preview cache stays empty for extents-less results', __test.previewCacheSize(), 0)

  // mode is part of the cache key
  configure({ extents: { min: [0, 0], max: [10, 10] }, extentsAt: T1 }); __test.invalidateDrawingCaches(); clearLog()
  setMode('crop'); await runTool('cad_preview', { path: path.join(outDir, 'mode-crop.png'), window: [2, 2, 8, 8] })
  setMode('worker'); clearLog()
  const modeSwitch = await runTool('cad_preview', { path: path.join(outDir, 'mode-worker.png'), window: [2, 2, 8, 8] })
  check('C1 cache: switching crop->worker does not reuse crop cache', modeSwitch.cache?.hit === false && modeSwitch.windowMode === 'worker-window' && previewRequests().length === 1, true)

  // ----------------------------------------- tool level: bounds + no-extents
  const outsideWindow = [8, 0, 11, 5]
  configure({
    extents: { min: [0, 0], max: [10, 10] },
    fail: {
      when: 'worker-window',
      error: 'PREVIEW_WINDOW_OUTSIDE_EXTENTS: window=[8,0,11,5]; extents=min[0,0] max[10,10]',
      warnings: ['upstream warning alpha', 'upstream warning beta'],
      errorDetails: { kind: 'window-outside-extents', window: outsideWindow, extents: { min: [0, 0], max: [10, 10] } },
    },
  })
  setMode('worker'); __test.invalidateDrawingCaches(); clearLog()
  const outsideSentinel = path.join(outDir, 'outside-worker.png')
  writeFileSync(outsideSentinel, 'OLD-PNG-PLACEHOLDER', 'ascii')
  const outsideError = await expectError('C1 outside(worker): errors', () => runTool('cad_preview', { path: outsideSentinel, window: outsideWindow }))
  check('C1 outside(worker): code', outsideError?.code, 'PREVIEW_WINDOW_OUTSIDE_EXTENTS')
  checkTrue('C1 outside(worker): message starts with [code]', outsideError?.message?.startsWith('[PREVIEW_WINDOW_OUTSIDE_EXTENTS] '))
  check('C1 outside(worker): message has target drawing', outsideError?.message?.includes('目标图.dwg'), true)
  check('C1 outside(worker): message has requested window', outsideError?.message?.includes('[8,0,11,5]'), true)
  check('C1 outside(worker): message has current extents min/max', outsideError?.message?.includes('min=[0,0]') && outsideError?.message?.includes('max=[10,10]'), true)
  check('C1 outside(worker): message lists both upstream warnings', outsideError?.message?.includes('1) upstream warning alpha') && outsideError?.message?.includes('2) upstream warning beta'), true)
  check('C1 outside(worker): existing target PNG unchanged', readFileSync(outsideSentinel, 'ascii'), 'OLD-PNG-PLACEHOLDER')

  // auto semantic failure must not be masked as fallback
  setMode('auto'); clearLog()
  const autoOutside = await expectError('C1 outside(auto): semantic error rethrown', () => runTool('cad_preview', { path: path.join(outDir, 'outside-auto.png'), window: outsideWindow }))
  check('C1 outside(auto): same PREVIEW_WINDOW_OUTSIDE_EXTENTS', autoOutside?.code, 'PREVIEW_WINDOW_OUTSIDE_EXTENTS')
  check('C1 outside(auto): no pixel-crop fallback attempted', previewRequests().every(item => item.args?.windowMode === 'worker-window'), true)

  configure({ extents: { min: [0, 0], max: [10, 10] }, fail: { when: 'worker-window', error: 'PREVIEW_NO_EXTENTS: empty', warnings: ['no extents upstream'] } })
  setMode('auto'); __test.invalidateDrawingCaches(); clearLog()
  const autoNoExt = await expectError('C1 no-extents(auto): semantic error rethrown', () => runTool('cad_preview', { path: path.join(outDir, 'no-extents-auto.png'), window: [2, 2, 8, 8] }))
  check('C1 no-extents(auto): same PREVIEW_NO_EXTENTS with upstream warning, no fallback', autoNoExt?.code === 'PREVIEW_NO_EXTENTS' && autoNoExt?.message?.includes('no extents upstream') && previewRequests().every(item => item.args?.windowMode === 'worker-window'), true)

  // host must also reject when the worker ignores window validation (pixel-crop path)
  configure({ extents: { min: [0, 0], max: [10, 10] }, warnings: ['crop upstream warning'] })
  setMode('crop'); __test.invalidateDrawingCaches(); clearLog()
  const outsideCropTarget = path.join(outDir, 'outside-crop.png')
  writeFileSync(outsideCropTarget, 'OLD-CROP-TARGET', 'ascii')
  const outsideCrop = await expectError('C1 outside(crop): host errors even if worker ignores validation', () => runTool('cad_preview', { path: outsideCropTarget, window: outsideWindow }))
  check('C1 outside(crop): code', outsideCrop?.code, 'PREVIEW_WINDOW_OUTSIDE_EXTENTS')
  check('C1 outside(crop): message target/window/extents', outsideCrop?.message?.includes('目标图.dwg') && outsideCrop?.message?.includes('[8,0,11,5]') && outsideCrop?.message?.includes('min=[0,0]') && outsideCrop?.message?.includes('max=[10,10]'), true)
  check('C1 outside(crop): message lists upstream warning', outsideCrop?.message?.includes('1) crop upstream warning'), true)
  check('C1 outside(crop): existing target unchanged', readFileSync(outsideCropTarget, 'ascii'), 'OLD-CROP-TARGET')

  for (const [name, win] of [
    ['left', [-1e-5, 0, 10, 10]],
    ['bottom', [0, -1e-5, 10, 10]],
    ['right', [0, 0, 10.00001, 10]],
    ['top', [0, 0, 10, 10.00001]],
  ]) {
    const target = path.join(outDir, `outside-${name}.png`)
    const err = await expectError(`C1 outside(crop ${name}): errors`, () => runTool('cad_preview', { path: target, window: win }))
    check(`C1 outside(crop ${name}): code and no target written`, `${err?.code}|${existsSync(target)}`, 'PREVIEW_WINDOW_OUTSIDE_EXTENTS|false')
  }
  const boundaryTarget = path.join(outDir, 'boundary.png')
  const boundary = await runTool('cad_preview', { path: boundaryTarget, window: [0, 0, 10, 10] })
  check('C1 boundary: window equal to full extents succeeds', boundary.ok === true && boundary.windowMode === 'pixel-crop' && existsSync(boundaryTarget), true)
  const toleranceTarget = path.join(outDir, 'tolerance.png')
  const tolerance = await runTool('cad_preview', { path: toleranceTarget, window: [-5e-7, 0, 10, 10] })
  check('C1 boundary: 5e-7 mm tolerance inside succeeds without 1x1', tolerance.ok === true && tolerance.width > 1 && tolerance.height > 1, true)

  // no-extents code, target + upstream warnings, both transports
  configure({
    extents: null,
    fail: {
      when: 'any',
      error: 'PREVIEW_NO_EXTENTS: the drawing has no usable model-space extents',
      warnings: ['extents read failed: simulated empty drawing', 'worker second warning'],
    },
  })
  setMode('crop'); __test.invalidateDrawingCaches(); clearLog()
  const noExtTarget = path.join(outDir, 'no-extents.png')
  writeFileSync(noExtTarget, 'KEEP-ME', 'ascii')
  const noExt = await expectError('C1 no-extents(daemon): errors', () => runTool('cad_preview', { path: noExtTarget }))
  check('C1 no-extents(daemon): code/prefix', `${noExt?.code}|${String(noExt?.message).startsWith('[PREVIEW_NO_EXTENTS] ')}`, 'PREVIEW_NO_EXTENTS|true')
  check('C1 no-extents(daemon): target drawing present', noExt?.message?.includes('目标图.dwg'), true)
  check('C1 no-extents(daemon): lists both upstream warnings', noExt?.message?.includes('1) extents read failed: simulated empty drawing') && noExt?.message?.includes('2) worker second warning'), true)
  check('C1 no-extents(daemon): actionable wording, no reload advice', /模型空间/.test(noExt?.message ?? '') && !/重载插件/.test(noExt?.message ?? ''), true)
  check('C1 no-extents(daemon): target PNG untouched', readFileSync(noExtTarget, 'ascii'), 'KEEP-ME')

  process.env.DSH_AUTO_CAD_NO_DAEMON = '1'
  clearLog()
  const noExtOnce = await expectError('C1 no-extents(one-shot): errors', () => runTool('cad_preview', { path: path.join(outDir, 'no-extents-oneshot.png') }))
  check('C1 no-extents(one-shot): same code/target/warnings/no reload', noExtOnce?.code === 'PREVIEW_NO_EXTENTS' && noExtOnce?.message?.includes('目标图.dwg') && noExtOnce?.message?.includes('1) extents read failed: simulated empty drawing') && noExtOnce?.message?.includes('2) worker second warning') && !/重载插件/.test(noExtOnce?.message ?? ''), true)
  delete process.env.DSH_AUTO_CAD_NO_DAEMON

  // generic worker failure (ok:false) top-level warnings must survive both transports
  configure({ extents: { min: [0, 0], max: [10, 10] }, fail: { when: 'any', error: 'simulated plot engine failure', warnings: ['transport warning one', 'transport warning two'] } })
  __test.invalidateDrawingCaches()
  const genericDaemon = await expectError('C1 failure transport(daemon): errors', () => runTool('cad_preview', { path: path.join(outDir, 'generic-daemon.png') }))
  check('C1 failure transport(daemon): code/prefix unchanged', `${genericDaemon?.code}|${String(genericDaemon?.message).startsWith('[CAD_ERROR] ')}`, 'CAD_ERROR|true')
  check('C1 failure transport(daemon): target + both warnings present', genericDaemon?.message?.includes('目标图.dwg') && genericDaemon?.message?.includes('1) transport warning one') && genericDaemon?.message?.includes('2) transport warning two') && genericDaemon?.message?.includes('simulated plot engine failure'), true)
  process.env.DSH_AUTO_CAD_NO_DAEMON = '1'
  const genericOnce = await expectError('C1 failure transport(one-shot): errors', () => runTool('cad_preview', { path: path.join(outDir, 'generic-oneshot.png') }))
  check('C1 failure transport(one-shot): code/target + both warnings preserved', genericOnce?.code === 'CAD_ERROR' && genericOnce?.message?.startsWith('[CAD_ERROR] ') && genericOnce?.message?.includes('目标图.dwg') && genericOnce?.message?.includes('1) transport warning one') && genericOnce?.message?.includes('2) transport warning two') && genericOnce?.message?.includes('simulated plot engine failure'), true)
  delete process.env.DSH_AUTO_CAD_NO_DAEMON

  // host defensive no-extents when a nonconforming worker returns ok:true without extents
  configure({ extents: null, warnings: ['missing extents success warning'], fail: null })
  __test.invalidateDrawingCaches(); clearLog()
  const defensive = await expectError('C1 defensive: ok:true with no extents is rejected', () => runTool('cad_preview', { path: path.join(outDir, 'defensive-no-extents.png') }))
  check('C1 defensive: PREVIEW_NO_EXTENTS + target + upstream warning', defensive?.code === 'PREVIEW_NO_EXTENTS' && defensive?.message?.includes('目标图.dwg') && defensive?.message?.includes('1) missing extents success warning'), true)

  // ------------------------------------------- tool level: auto fallback
  configure({
    extents: { min: [0, 0], max: [10, 10] },
    fail: { when: 'worker-window', error: 'simulated -PLOT window failure', warnings: ['failed true-window upstream warning'] },
  })
  setMode('auto'); __test.invalidateDrawingCaches(); clearLog()
  const fallbackTarget = path.join(outDir, 'auto-fallback.png')
  const fallback = await runTool('cad_preview', { path: fallbackTarget, window: [2, 2, 8, 8] })
  check('C1 auto fallback: final windowMode pixel-crop', fallback.windowMode, 'pixel-crop')
  check('C1 auto fallback: mappingBasis window-crop', fallback.mappingBasis, 'window-crop')
  check('C1 auto fallback: warning PREVIEW_WINDOW_FALLBACK_CROP prefixed', (fallback.warnings ?? []).some(text => text.startsWith('图纸「目标图.dwg」：') && text.includes('PREVIEW_WINDOW_FALLBACK_CROP') && text.includes('simulated -PLOT window failure')), true)
  check('C1 auto fallback: failed true-window upstream warning preserved', (fallback.warnings ?? []).some(text => text.includes('failed true-window upstream warning')), true)
  check('C1 auto fallback: calls worker-window first then pixel-crop', previewRequests().map(item => item.args?.windowMode).join('>'), 'worker-window>pixel-crop')
  check('C1 auto fallback: valid cropped output', existsSync(fallbackTarget) && decodePng(readFileSync(fallbackTarget)).width === fallback.width, true)
  // Do NOT clear the host cache here: an auto-fallback result must not be
  // replayed when the caller switches to forced worker mode.
  setMode('worker'); clearLog()
  const forcedAfterFallbackTarget = path.join(outDir, 'forced-after-auto-fallback.png')
  const forcedAfterFallback = await expectError('C1 auto fallback: forced worker does not reuse fallback cache', () => runTool('cad_preview', { path: forcedAfterFallbackTarget, window: [2, 2, 8, 8] }))
  checkTrue('C1 auto fallback: forced worker retries real path and fails without crop', forcedAfterFallback?.code === 'CAD_ERROR' && forcedAfterFallback?.message?.includes('simulated -PLOT window failure') && previewRequests().length === 1 && previewRequests()[0]?.args?.windowMode === 'worker-window' && !existsSync(forcedAfterFallbackTarget))

  configure({
    extents: { min: [0, 0], max: [10, 10] },
    fail: { when: 'worker-window', error: 'simulated -PLOT window failure', warnings: ['forced worker upstream warning'] },
  })
  setMode('worker'); __test.invalidateDrawingCaches(); clearLog()
  const forcedTarget = path.join(outDir, 'forced-worker-fail.png')
  writeFileSync(forcedTarget, 'OLD-FORCED', 'ascii')
  const forcedFail = await expectError('C1 worker forced: failure does not fall back', () => runTool('cad_preview', { path: forcedTarget, window: [2, 2, 8, 8] }))
  check('C1 worker forced: error keeps target + reason + upstream warning', forcedFail?.message?.includes('目标图.dwg') && forcedFail?.message?.includes('simulated -PLOT window failure') && forcedFail?.message?.includes('1) forced worker upstream warning'), true)
  check('C1 worker forced: only worker-window attempted, no crop call', previewRequests().length === 1 && previewRequests()[0]?.args?.windowMode === 'worker-window', true)
  check('C1 worker forced: target PNG untouched', readFileSync(forcedTarget, 'ascii'), 'OLD-FORCED')

  configure({ extents: { min: [0, 0], max: [10, 10] }, omitWindowMode: true })
  setMode('auto'); __test.invalidateDrawingCaches(); clearLog()
  const oldWorkerTarget = path.join(outDir, 'old-worker.png')
  const oldWorker = await runTool('cad_preview', { path: oldWorkerTarget, window: [2, 2, 8, 8] })
  check('C1 auto fallback: old worker missing windowMode falls back to crop', oldWorker.windowMode === 'pixel-crop' && (oldWorker.warnings ?? []).some(text => text.includes('PREVIEW_WINDOW_FALLBACK_CROP') && text.includes('windowMode')), true)
  setMode('worker'); __test.invalidateDrawingCaches(); clearLog()
  const oldForced = await expectError('C1 worker forced: old worker missing windowMode is an explicit error', () => runTool('cad_preview', { path: path.join(outDir, 'old-worker-forced.png'), window: [2, 2, 8, 8] }))
  check('C1 worker forced: unsupported path error names target', oldForced?.code === 'PREVIEW_WINDOW_UNSUPPORTED' && oldForced?.message?.includes('目标图.dwg'), true)

  // ------------------------------------- tool level: pixel-crop size ladder
  const fullWin = [0, 0, 10, 10]
  configure({ extents: { min: [0, 0], max: [10, 10] }, sizes: { ...defaultSizes, hd: imageSpec(40, 40) }, warnings: [] })
  setMode('crop'); __test.invalidateDrawingCaches(); clearLog()
  const exact = await runTool('cad_preview', { path: path.join(outDir, 'exact4.png'), window: fullWin })
  check('C1 size: exactly 4 px/mm does not upgrade', `${exact.scale}|${exact.size}|${exact.sizeUpgraded}|${previewRequests().length}`, '4|hd|false|1')
  check('C1 size: exactly 4 has no size warnings', (exact.warnings ?? []).some(text => /PREVIEW_WINDOW_(SIZE_UPGRADED|LOW_RESOLUTION)/.test(text)), false)

  configure({
    extents: { min: [0, 0], max: [10, 10] },
    sizes: { ...defaultSizes, hd: imageSpec(39, 39), fhd: imageSpec(40, 40) },
  })
  __test.invalidateDrawingCaches(); clearLog()
  const justBelow = await runTool('cad_preview', { path: path.join(outDir, 'justbelow.png'), window: fullWin })
  check('C1 size: 3.9 px/mm upgrades to the next sufficient tier', `${justBelow.size}|${justBelow.sizeUpgraded}|${justBelow.scale}|${previewRequests().map(item => item.args?.size).join('>')}`, 'fhd|true|4|auto>fhd')

  // Reviewer counterexample: raw width 4.0004 mm (worker's display widthMm
  // rounds to 4.000) at 16 px is 3.9996 px/mm, so it MUST upgrade; the old
  // rounded display field would have reported exactly 4 and skipped.
  configure({
    extents: { min: [0, 0], max: [4.0004, 2] },
    sizes: { ...defaultSizes, hd: imageSpec(16, 10), fhd: imageSpec(40, 20) },
    autoSize: 'hd',
  })
  __test.invalidateDrawingCaches(); clearLog()
  const rawThreshold = await runTool('cad_preview', { path: path.join(outDir, 'raw-threshold.png'), window: [0, 0, 4.0004, 2] })
  check('C1 size: threshold uses raw extents, not rounded widthMm (3.9996 <4 upgrades)', `${rawThreshold.size}|${rawThreshold.sizeUpgraded}|${previewRequests().map(item => item.args?.size).join('>')}`, 'fhd|true|auto>fhd')
  checkClose('C1 size: returned legacy scale after upgrade stays on the existing rounded-width formula', rawThreshold.scale, 10, 1e-12)
  checkTrue('C1 size: raw density of the upgraded fhd frame is >4', __test.previewRawMappingScale({ width: 40, height: 20, extents: { min: [0, 0], max: [4.0004, 2], widthMm: 4, heightMm: 2 } }) > 4)
  check('C1 size: raw-threshold upgrade warning present', (rawThreshold.warnings ?? []).some(text => text.includes('PREVIEW_WINDOW_SIZE_UPGRADED') && text.includes('hd → fhd')), true)

  configure({
    extents: { min: [0, 0], max: [10, 10] },
    sizes: { ...defaultSizes, hd: imageSpec(20, 20), fhd: imageSpec(30, 20), qhd: imageSpec(40, 30), '4k': imageSpec(45, 40) },
    autoSize: 'hd',
  })
  __test.invalidateDrawingCaches(); clearLog()
  const grid = await runTool('cad_preview', { path: path.join(outDir, 'grid-upgrade.png'), window: fullWin })
  check('C1 size: auto starts at hd auto tier and climbs through insufficient tiers to 4k', `${grid.size}|${grid.sizeUpgraded}|${grid.scale}`, '4k|true|4')
  check('C1 size: climbed auto>fhd>qhd>4k, skipping no tiers', previewRequests().map(item => item.args?.size).join('>'), 'auto>fhd>qhd>4k')
  check('C1 size: upgrade warning prefixed and names before/after', (grid.warnings ?? []).some(text => text.startsWith('图纸「目标图.dwg」：') && text.includes('PREVIEW_WINDOW_SIZE_UPGRADED') && text.includes('hd → 4k') && text.includes('4 px/mm')), true)
  check('C1 size: no low-resolution warning once 4 px/mm met', (grid.warnings ?? []).some(text => text.includes('PREVIEW_WINDOW_LOW_RESOLUTION')), false)
  check('C1 size: upgraded effective size written back to result', `${grid.size}|${grid.width >= 1 && grid.height >= 1}`, '4k|true')

  configure({
    extents: { min: [0, 0], max: [10, 10] },
    sizes: Object.fromEntries(['hd', 'fhd', 'qhd', '4k', '8k'].map(key => [key, imageSpec(20, 20)])),
  })
  __test.invalidateDrawingCaches(); clearLog()
  const low = await runTool('cad_preview', { path: path.join(outDir, 'low8k.png'), window: fullWin })
  check('C1 size: 8k ceiling reached still below 4 => size 8k / scale 2', `${low.size}|${low.sizeUpgraded}|${low.scale}`, '8k|true|2')
  check('C1 size: climbed auto>fhd>qhd>4k>8k', previewRequests().map(item => item.args?.size).join('>'), 'auto>fhd>qhd>4k>8k')
  check('C1 size: keeps max tier and emits LOW_RESOLUTION with actual value', (low.warnings ?? []).some(text => text.startsWith('图纸「目标图.dwg」：') && text.includes('PREVIEW_WINDOW_LOW_RESOLUTION') && text.includes('2 px/mm') && text.includes('8k')), true)
  check('C1 size: upgraded warning also present when tiers were raised', (low.warnings ?? []).some(text => text.includes('PREVIEW_WINDOW_SIZE_UPGRADED')), true)

  configure({
    extents: { min: [0, 0], max: [10, 10] },
    sizes: { ...defaultSizes, custom: imageSpec(20, 20) },
  })
  __test.invalidateDrawingCaches(); clearLog()
  const mediaLow = await runTool('cad_preview', { path: path.join(outDir, 'media-low.png'), window: fullWin, media: 'MY_CUSTOM_MEDIA' })
  check('C1 size: explicit media is respected, no auto upgrade', `${mediaLow.size}|${mediaLow.sizeUpgraded}|${previewRequests().length}`, 'custom|false|1')
  check('C1 size: explicit media <4 emits LOW_RESOLUTION explaining media', (mediaLow.warnings ?? []).some(text => text.startsWith('图纸「目标图.dwg」：') && text.includes('PREVIEW_WINDOW_LOW_RESOLUTION') && text.includes('2 px/mm') && text.includes('显式 media')), true)
  check('C1 size: explicit media does not emit SIZE_UPGRADED', (mediaLow.warnings ?? []).some(text => text.includes('PREVIEW_WINDOW_SIZE_UPGRADED')), false)

  configure({ extents: { min: [0, 0], max: [10, 10] }, sizes: { ...defaultSizes, hd: imageSpec(20, 20) } })
  __test.invalidateDrawingCaches(); clearLog()
  const nonWindowSmall = await runTool('cad_preview', { path: path.join(outDir, 'non-window-small.png') })
  check('C1 size: non-window canvas keeps old size behavior (no upgrade fields/warnings)', nonWindowSmall.size === 'hd' && !Object.hasOwn(nonWindowSmall, 'sizeUpgraded') && previewRequests().length === 1 && !(nonWindowSmall.warnings ?? []).some(text => text.includes('PREVIEW_WINDOW_')), true)

  console.log(`C1 offline checks done: failures=${failures}`)
} catch (error) {
  failures += 1
  console.error('C1 offline test crashed:', error?.stack ?? error)
} finally {
  try { __test.stopDaemon() } catch { /* best effort */ }
  try { rmSync(tempDir, { recursive: true, force: true }) } catch { /* best effort */ }
}
if (failures > 0) {
  console.error(`${failures} test(s) failed`)
  process.exit(1)
}
console.log('ALL TESTS PASSED')
