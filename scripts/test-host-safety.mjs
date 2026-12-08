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
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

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
const pngSource = path.join(root, 'docs', 'architecture.png')

writeFileSync(fakeWorker, String.raw`param([switch]$Server, [string]$RequestFile)
$ErrorActionPreference = 'Stop'
$utf8 = New-Object System.Text.UTF8Encoding($false)
$log = [string]$env:DSH_FAKE_LOG
$failMarker = [string]$env:DSH_FAKE_FAIL_OPEN

function Write-Out([object]$payload) {
  $json = $payload | ConvertTo-Json -Compress -Depth 10
  $bytes = $utf8.GetBytes($json + [string][char]10)
  $stream = [Console]::OpenStandardOutput()
  $stream.Write($bytes, 0, $bytes.Length)
  $stream.Flush()
}

function Handle-Request($req) {
  if ($log) { [System.IO.File]::AppendAllText($log, (($req | ConvertTo-Json -Compress -Depth 10) + [string][char]10), $utf8) }
  $op = [string]$req.op
  $a = $req.args
  if ($null -eq $a) { $a = [pscustomobject]@{} }
  $data = [ordered]@{ op = $op }
  if ($op -eq 'file') {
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
      [System.IO.File]::WriteAllText($target, '%PDF-1.4 fake', $utf8)
      $data.path = $target
      $data.validPdf = $true
      $data.media = 'ISO_A3'
      $data.engine = 'command-line'
    } elseif ($action -eq 'close') {
      $data.name = $target
      $data.discarded = [bool]$a.discard
    } elseif ($action -eq 'list') {
      $data.documents = @()
    }
  } elseif ($op -eq 'layouts') {
    $data.layouts = @([ordered]@{ name = 'Sheet'; isModel = $false })
    $data.activeLayout = 'Model'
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
  } elseif ($op -eq 'status') {
    $data.connected = $true
    $data.document = [ordered]@{ name = 'test'; saved = $true; path = '' }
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
process.env.DSH_AUTO_CAD_NO_PWSH7_NOTICE = '1'
process.env.DSH_AUTO_CAD_NO_DIAGNOSTICS = '1'
process.env.LOCALAPPDATA = path.join(tempDir, 'localappdata')
delete process.env.DSH_AUTO_CAD_NO_DAEMON
delete process.env.DSH_AUTO_CAD_NO_BACKUP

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
async function runTool(name, args) {
  return internals.runTool(internals.findTool(name), args, exec)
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
  clearLog()
  await runTool('cad_command', { commands: ['_.REDRAW\r_ERASE\r_ALL'] })
  const hiddenCommand = requestsOf(readLog(), 'command').pop()
  checkTrue('hidden ERASE command is not classified read-only', hiddenCommand?.args?.readOnly === false)
  checkTrue('hidden ERASE command gets a backup dir', typeof hiddenCommand?.args?.backupDir === 'string' && hiddenCommand.args.backupDir.length > 0)

  clearLog()
  await runTool('cad_command', { commands: ['_.ZOOM _E'] })
  const readOnlyCommand = requestsOf(readLog(), 'command').pop()
  checkTrue('ZOOM is classified read-only', readOnlyCommand?.args?.readOnly === true)
  check(('ZOOM skips the backup dir'), readOnlyCommand?.args?.backupDir === undefined, true)
} catch (error) {
  failures += 1
  console.error(`FAIL - unexpected error: ${error?.stack ?? error}`)
} finally {
  process.chdir(originalCwd)
  try { internals?.stopDaemon() } catch { /* best effort */ }
  await new Promise(resolve => setTimeout(resolve, 400))
  delete process.env.DSH_AUTO_CAD_WORKER
  delete process.env.DSH_FAKE_LOG
  delete process.env.DSH_FAKE_PNG_SRC
  delete process.env.DSH_FAKE_FAIL_OPEN
  delete process.env.LOCALAPPDATA
  try { rmSync(tempDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 }) } catch { /* worker may still hold the folder */ }
}

if (failures > 0) {
  console.error(`${failures} test(s) failed`)
  process.exit(1)
}
console.log('ALL TESTS PASSED')
