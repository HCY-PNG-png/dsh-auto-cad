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
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { inflateRawSync } from 'node:zlib'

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
  const tmpBefore = new Set(readdirSync(os.tmpdir()).filter(name => name.startsWith('dsh-cad-')))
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
  const newTempEntries = readdirSync(os.tmpdir()).filter(name => name.startsWith('dsh-cad-') && !tmpBefore.has(name))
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
  delete process.env.DSH_FAKE_FAIL_TX
  delete process.env.DSH_FAKE_FAIL_TX_FILE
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
