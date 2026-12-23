#!/usr/bin/env node
/**
 * v0.51.0 C5 closure regressions from the independent C5 review (C5-L01/L02/L03)
 * and the C5 schema-deprecation touch.
 *
 *  - L01: +1e-9 slack at the frozen boundaries (2% sheet fit computed as
 *    420*1.02; 1e-6 mm window tolerance with a non-zero extents base).
 *  - L02: cad_lisp with both code and file forwards both, so the worker's
 *    existing "both code and file were passed; the file is used" warning is
 *    reachable from the public tool (file priority stays).
 *  - L03: cad_preview worker-window success is re-validated on the host
 *    (extents contain the requested window, window echo matches, echo present)
 *    before the target PNG may be overwritten.
 *  - C5: cad_lisp tool description marks sourceLen deprecated at the same
 *    length, keeping the tool face inside 33,500 (33,398 after W0 adds cad_project).
 *
 * Offline only: a fake PowerShell worker on the real host tool path. No AutoCAD.
 */
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const root = path.resolve(import.meta.dirname, '..')
const read = rel => readFileSync(path.join(root, ...rel.split('/')), 'utf8')
let failures = 0
let checks = 0
function check(label, actual, expected) {
  checks += 1
  const ok = actual === expected
  if (!ok) failures += 1
  console.log(`${ok ? 'ok' : 'FAIL'} - ${label}${ok ? '' : ` (expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)})`}`)
}
function checkTrue(label, actual) { check(label, Boolean(actual), true) }
function checkClose(label, actual, expected, tolerance = 1e-9) {
  checks += 1
  const ok = Number.isFinite(actual) && Math.abs(actual - expected) <= tolerance
  if (!ok) failures += 1
  console.log(`${ok ? 'ok' : 'FAIL'} - ${label}${ok ? '' : ` (expected ${expected} +/- ${tolerance}, got ${actual})`}`)
}

if (process.platform !== 'win32') {
  console.log('SKIP - C5 closure regressions require Windows PowerShell')
  process.exit(0)
}

const tempDir = mkdtempSync(path.join(os.tmpdir(), 'dsh-cad-c5-closure-'))
const fakeWorker = path.join(tempDir, 'fake-c5-worker.ps1')
const configPath = path.join(tempDir, 'c5-config.json')
const logPath = path.join(tempDir, 'c5-requests.ndjson')
const fakePng = path.join(tempDir, 'fake.png')
const lspPath = path.join(tempDir, 'both.lsp')
const outDir = path.join(tempDir, 'out')
mkdirSync(outDir, { recursive: true })
writeFileSync(fakePng, Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('c5-closure')]))
writeFileSync(lspPath, '; c5 closure both\r\n(princ "\\nC5-CLOSURE-FILE")\r\n', 'ascii')
writeFileSync(logPath, '', 'utf8')

writeFileSync(fakeWorker, String.raw`param([switch]$Server, [string]$RequestFile)
$ErrorActionPreference = 'Stop'
$utf8 = New-Object System.Text.UTF8Encoding($false)
function Write-Out([object]$payload) {
  $json = $payload | ConvertTo-Json -Depth 20 -Compress
  $bytes = $utf8.GetBytes($json + [string][char]10)
  $stream = [Console]::OpenStandardOutput()
  $stream.Write($bytes, 0, $bytes.Length)
  $stream.Flush()
}
function Handle-Request($req) {
  $log = [string]$env:DSH_C5_LOG
  if ($log) { [System.IO.File]::AppendAllText($log, (($req | ConvertTo-Json -Depth 20 -Compress) + [string][char]10), $utf8) }
  $op = [string]$req.op
  $a = $req.args
  if ($op -eq 'fingerprint') {
    $d = [ordered]@{
      name = 'c5-closure.dwg'; path = 'C:\fake\c5-closure.dwg'; saved = $true; readOnly = $false
      activeLayout = 'Model'; modelSpaceCount = 1; paperSpaceCount = 0; dbmod = 0; fileSize = 0; fileMtime = 0
      extmin = @(0, 0); extmax = @(100, 100)
    }
    return [ordered]@{ ok = $true; data = $d; warnings = @() }
  }
  if ($op -eq 'lisp') {
    $warnings = @()
    if ($a.code -and $a.file) { $warnings = @('both code and file were passed; the file is used') }
    $d = [ordered]@{
      loaded = $true; file = [string]$a.file; fileBytes = 36; lineCount = 2; elapsedMs = 3
      acadMs = 2; overheadMs = 4; entityDelta = 0; sourceLen = 21
    }
    return [ordered]@{ ok = $true; data = $d; warnings = $warnings }
  }
  if ($op -eq 'preview') {
    $d = [ordered]@{
      path = [string]$env:DSH_C5_FAKE_PNG; bytes = 18; width = 400; height = 400; validPng = $true
      media = 'c5-media'; size = 'hd'
      extents = [ordered]@{ min = @(0, 0); max = @(100, 100); widthMm = 100; heightMm = 100 }
      extentsAt = '2026-12-20T00:00:00.000Z'; layout = 'Model'; view = 'extents'; rotation = 0
      plotWithLineweights = $true; plotWithPlotStyles = $false; styleSheet = ''; plotAnswersVersion = 2
      drawingModified = $false; elapsedMs = 1
    }
    if ($a.window) {
      $d.windowMode = 'worker-window'
      if ($env:DSH_C5_NO_ECHO -ne '1') {
        if ($env:DSH_C5_BAD_ECHO -eq '1') { $d.window = @(([double]$a.window[0] + 5), [double]$a.window[1], [double]$a.window[2], [double]$a.window[3]) }
        else { $d.window = @($a.window) }
      }
    }
    return [ordered]@{ ok = $true; data = $d; warnings = @() }
  }
  return [ordered]@{ ok = $true; data = [ordered]@{ op = $op }; warnings = @() }
}
if ($RequestFile) {
  $request = ([System.IO.File]::ReadAllText($RequestFile, $utf8) | ConvertFrom-Json)
  Write-Out (Handle-Request $request)
} else {
  $reader = New-Object System.IO.StreamReader([System.IO.Console]::OpenStandardInput(), $utf8)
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
// The default relative output folder ("CAD输出") must live inside the temp dir,
// never in the real workspace; chdir before the host module resolves it.
delete process.env.DSH_AUTO_CAD_OUTPUT_DIR
process.chdir(tempDir)
process.env.LOCALAPPDATA = path.join(tempDir, 'localappdata')
process.env.DSH_C5_LOG = logPath
process.env.DSH_C5_FAKE_PNG = fakePng
process.env.DSH_AUTO_CAD_NO_PWSH7_NOTICE = '1'
process.env.DSH_AUTO_CAD_NO_DIAGNOSTICS = '1'
process.env.DSH_AUTO_CAD_NO_BACKUP = '1'
process.env.DSH_AUTO_CAD_PREVIEW_WINDOW = 'worker'
delete process.env.DSH_AUTO_CAD_NO_DAEMON
delete process.env.DSH_C5_BAD_ECHO
delete process.env.DSH_C5_NO_ECHO

const { __test } = await import(pathToFileURL(path.join(root, 'index.js')).href)
const exec = { signal: undefined }
const runTool = (name, args) => __test.runTool(__test.findTool(name), args, exec)
function readLog() {
  return readFileSync(logPath, 'utf8').split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line))
}

try {
  // ---------------------------------------------------------- docs / face
  const tools = __test.toolList()
  const face = tools.reduce((sum, tool) => sum + String(tool.description ?? '').length + Number(tool.schemaChars ?? 0), 0)
  const lispTool = tools.find(tool => tool.name === 'cad_lisp')
  check('C5: tool count is now 40 (old 39 + cad_project)', tools.length, 40)
  check('C5: tool face stays 33,398 <= 33,500', face, 33398)
  check('C5: cad_lisp description stays 95 chars (equal-length deprecation rewrite)', String(lispTool.description).length, 95)
  checkTrue('C5: cad_lisp description marks sourceLen deprecated and keeps the acadMs return hint',
    lispTool.description.includes('sourceLen 已弃用') && lispTool.description.includes('acadMs'))

  // ------------------------------------------------------------- L01: 2% sheet
  const exactWidth = 420 * 1.02
  check('L01 frame: 420*1.02 is not a decimal +2% literal', exactWidth > 428.4, true)
  const exactSheet = __test.estimateSheet({ width: exactWidth, height: 297 })
  check('L01 estimateSheet: exact computed +2% A3 frame is accepted', exactSheet?.name ?? null, 'A3')
  const aboveSheet = __test.estimateSheet({ width: 420 * 1.0201, height: 297 })
  check('L01 estimateSheet: clearly beyond +2% is still rejected', aboveSheet, null)
  const frame = width => [
    { handle: 'F1', type: 'LINE', layer: 'FRAME', x1: 0, y1: 0, x2: width, y2: 0 },
    { handle: 'F2', type: 'LINE', layer: 'FRAME', x1: width, y1: 0, x2: width, y2: 297 },
    { handle: 'F3', type: 'LINE', layer: 'FRAME', x1: width, y1: 297, x2: 0, y2: 297 },
    { handle: 'F4', type: 'LINE', layer: 'FRAME', x1: 0, y1: 297, x2: 0, y2: 0 },
  ]
  const outsideLine = { handle: 'OUT', type: 'LINE', layer: '0', x1: -100, y1: 100, x2: -90, y2: 100 }
  const exactAnalysis = __test.analyzeDrawing({ entities: [...frame(exactWidth), outsideLine], layers: [], variables: {} }, { verbose: true })
  check('L01 e2e: exact computed +2% frame still recognizes A3 from frame (not blocked by inflated extents)',
    `${exactAnalysis.summary.sheet?.name}|${exactAnalysis.summary.sheet?.source}`, 'A3|frame')
  check('L01 e2e: outside line beyond the frame is reported once the frame is recognized',
    exactAnalysis.issues.find(item => item.code === 'entity-outside-sheet')?.count ?? null, 1)

  // ------------------------------------------------------- L01: window slack
  const baseExtents = { min: [0.1 + 0.2, 0], max: [100, 100] }
  check('L01 window: mathematically exact 1e-6 lower bound with non-zero base stays inside',
    __test.previewWindowWithinExtents([0.299999, 0, 100, 100], baseExtents), true)
  check('L01 window: clearly outside by >1e-6+1e-9 is still rejected',
    __test.previewWindowWithinExtents([0.2999989, 0, 100, 100], baseExtents), false)
  check('L01 window: upper bound exact tolerance stays inside',
    __test.previewWindowWithinExtents([0.3, 0, 100 + 1e-6, 100 + 1e-6], baseExtents), true)
  checkTrue('L01 worker: Op-Preview uses the same 1e-6 + 1e-9 tolerance',
    read('cad-worker.ps1').includes('$windowTolerance = 1e-6 + 1e-9'))

  // ------------------------------------------------ L02: code + file warning
  const bothResult = await runTool('cad_lisp', {
    code: '(princ "\\nC5-CODE-MUST-NOT-RUN")', file: lspPath, noBackup: true,
  })
  const lispRequests = readLog().filter(item => item.op === 'lisp')
  const sentLisp = lispRequests.at(-1)?.args ?? {}
  check('L02: code+file still prefers the file summary and has no result',
    `${bothResult?.loaded}|${Object.hasOwn(bothResult ?? {}, 'result')}|${bothResult?.fileBytes}`, 'true|false|36')
  checkTrue('L02: worker request carries both file and code', Object.hasOwn(sentLisp, 'file') && Object.hasOwn(sentLisp, 'code'))
  checkTrue('L02: worker both-passed warning is surfaced by the public tool',
    Array.isArray(bothResult?.warnings) && bothResult.warnings.some(item => /both code and file were passed; the file is used/i.test(String(item))))
  const fileOnly = await runTool('cad_lisp', { file: lspPath, noBackup: true })
  check('L02: file-only control stays warning-free', Array.isArray(fileOnly?.warnings) ? fileOnly.warnings.length : 0, 0)
  check('L02: file-only control does not send code', Object.hasOwn(readLog().filter(item => item.op === 'lisp').at(-1)?.args ?? {}, 'code'), false)

  // ------------------------------------------- L03: worker-window host checks
  const badTarget = path.join(outDir, 'bad-window.png')
  writeFileSync(badTarget, 'C5-SENTINEL-MUST-STAY', 'ascii')
  let outsideError = null
  try {
    await runTool('cad_preview', { path: badTarget, kind: 'test', window: [90, 90, 120, 120], size: 'hd' })
  } catch (error) { outsideError = error }
  check('L03: out-of-extents worker-window success is rejected with PREVIEW_WINDOW_OUTSIDE_EXTENTS',
    outsideError?.code ?? null, 'PREVIEW_WINDOW_OUTSIDE_EXTENTS')
  check('L03: rejected worker-window leaves the existing target untouched',
    readFileSync(badTarget, 'ascii'), 'C5-SENTINEL-MUST-STAY')

  process.env.DSH_C5_BAD_ECHO = '1'
  const echoTarget = path.join(outDir, 'bad-echo.png')
  writeFileSync(echoTarget, 'C5-SENTINEL-ECHO', 'ascii')
  let echoError = null
  try { await runTool('cad_preview', { path: echoTarget, kind: 'test', window: [10, 10, 20, 20], size: 'hd' }) } catch (error) { echoError = error }
  delete process.env.DSH_C5_BAD_ECHO
  check('L03: mismatched window echo is rejected as PREVIEW_INVALID_IMAGE', echoError?.code ?? null, 'PREVIEW_INVALID_IMAGE')
  check('L03: mismatched echo leaves the existing target untouched', readFileSync(echoTarget, 'ascii'), 'C5-SENTINEL-ECHO')

  process.env.DSH_C5_NO_ECHO = '1'
  const noEchoTarget = path.join(outDir, 'no-echo.png')
  writeFileSync(noEchoTarget, 'C5-SENTINEL-NOECHO', 'ascii')
  let noEchoError = null
  try { await runTool('cad_preview', { path: noEchoTarget, kind: 'test', window: [10, 10, 20, 20], size: 'hd' }) } catch (error) { noEchoError = error }
  delete process.env.DSH_C5_NO_ECHO
  check('L03: missing window echo is rejected as PREVIEW_INVALID_IMAGE', noEchoError?.code ?? null, 'PREVIEW_INVALID_IMAGE')
  check('L03: missing echo leaves the existing target untouched', readFileSync(noEchoTarget, 'ascii'), 'C5-SENTINEL-NOECHO')

  const goodTarget = path.join(outDir, 'good-window.png')
  const good = await runTool('cad_preview', { path: goodTarget, kind: 'test', window: [10, 10, 20, 20], size: 'hd' })
  check('L03: compliant worker-window still succeeds with window-plot mapping',
    `${good?.ok}|${good?.windowMode}|${good?.mappingBasis}`, 'true|worker-window|window-plot')
  check('L03: compliant worker-window still publishes the worker PNG bytes',
    readFileSync(goodTarget).equals(readFileSync(fakePng)), true)
} catch (error) {
  failures += 1
  console.error('FAIL - C5 closure suite threw:', error?.stack ?? error)
} finally {
  try { __test.stopDaemon() } catch { /* best effort */ }
  try { rmSync(tempDir, { recursive: true, force: true }) } catch { /* best effort */ }
}

if (failures > 0) {
  console.error(`${failures} of ${checks} C5 closure check(s) failed`)
  process.exit(1)
}
console.log(`C5 closure checks: ${checks}, failures: 0`)
console.log('ALL TESTS PASSED')
