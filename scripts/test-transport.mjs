/**
 * Worker transport tests (offline, Windows only).
 *
 * Points DSH_AUTO_CAD_WORKER at a fake worker script and drives the real
 * daemon/one-shot transport through runWorker: JSON framing, warm-process reuse,
 * watchdog timeouts, abort handling and restart after a timeout. The fake worker
 * never touches AutoCAD, so this runs alongside the offline suites.
 *
 * P1 additions use the same fake worker for a few end-to-end host checks that
 * cannot be covered by pure functions: noisy stdout (non-object JSON) must not
 * crash the daemon reader, the process-exit hook must not accumulate per worker
 * restart, a plugin reload must revive the warm worker, worker-side truncation
 * (`reportedCount`) must reach cad_inspect, and cad_layout export / cad_file open
 * must route their paths correctly.
 */
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

let failures = 0
function check(label, actual, expected) {
  const ok = actual === expected
  if (!ok) failures += 1
  console.log(`${ok ? 'ok' : 'FAIL'} - ${label}${ok ? '' : ` (expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)})`}`)
}
function checkTrue(label, value) {
  check(label, value === true, true)
}

if (process.platform !== 'win32') {
  console.log('SKIP - worker transport test requires Windows PowerShell')
  process.exit(0)
}

const tempDir = mkdtempSync(path.join(os.tmpdir(), 'dsh-cad-transport-test-'))
const fakeWorker = path.join(tempDir, 'fake-cad-worker.ps1')
const logPath = path.join(tempDir, 'requests.ndjson')
const pdfSource = path.join(tempDir, 'fake-export.pdf')
writeFileSync(pdfSource, '%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n', 'ascii')
writeFileSync(fakeWorker, String.raw`param([switch]$Server, [string]$RequestFile)
$ErrorActionPreference = 'Stop'
$utf8 = New-Object System.Text.UTF8Encoding($false)
$log = [string]$env:DSH_FAKE_LOG

function Write-Out([object]$payload) {
  $json = $payload | ConvertTo-Json -Compress -Depth 10
  $bytes = $utf8.GetBytes($json + [string][char]10)
  $stream = [Console]::OpenStandardOutput()
  $stream.Write($bytes, 0, $bytes.Length)
  $stream.Flush()
}

function Send-Response($req) {
  $op = [string]$req.op
  $a = $req.args
  if ($null -eq $a) { $a = [pscustomobject]@{} }
  $mode = 'server'
  if ($RequestFile) { $mode = 'once' }
  $data = [ordered]@{ op = $op; args = $a; pid = $PID; mode = $mode }
  if ($op -eq 'hang') { Start-Sleep -Seconds 20; return }
  if ($op -eq 'noise') {
    # Non-object JSON lines must be ignored by handleDaemonLine (old code threw
    # a TypeError on null.event inside the stdout handler).
    [Console]::Out.WriteLine('null')
    [Console]::Out.WriteLine('[1,2,3]')
    [Console]::Out.WriteLine('42')
    [Console]::Out.Flush()
    $data.survived = $true
  } elseif ($op -eq 'fingerprint') {
    $data.path = ''; $data.name = 'test.dwg'; $data.saved = $true; $data.dbmod = 0
    $data.modelSpaceCount = 1; $data.paperSpaceCount = 0
    $data.fileSize = 0; $data.fileMtime = 0; $data.activeLayout = 'Model'
  } elseif ($op -eq 'review') {
    $layout = 'Model'
    if ($null -ne $a.layout -and ([string]$a.layout).Trim()) { $layout = ([string]$a.layout).Trim() }
    if ($layout -eq 'Model') {
      $data.layout = 'Model'
      $data.count = 1
      $data.reportedCount = 20005
      $data.entities = @([ordered]@{ type = 'LINE'; handle = 'A1'; layer = '0'; x1 = 0; y1 = 0; x2 = 10; y2 = 10 })
      $data.layers = @()
      $data.variables = [ordered]@{ INSUNITS = 4; MEASUREMENT = 1 }
    } elseif ($layout -eq 'Sheet') {
      $data.layout = 'Sheet'
      $data.count = 2
      $data.reportedCount = 2
      $data.entities = @(
        [ordered]@{ type = 'LINE'; handle = 'B1'; layer = '0'; x1 = 0; y1 = 0; x2 = 10; y2 = 0 },
        [ordered]@{ type = 'TEXT'; handle = 'B2'; layer = '0'; x1 = 1; y1 = 1; text = 'sheet'; height = 3 }
      )
      $data.layers = @()
      $data.variables = [ordered]@{ INSUNITS = 4; MEASUREMENT = 1 }
    } else {
      # Simulates a wrong-case/nonexistent layout: nothing matches.
      $data.layout = $layout
      $data.count = 0
      $data.reportedCount = 0
      $data.entities = @()
      $data.layers = @()
      $data.variables = @{}
    }
  } elseif ($op -eq 'layouts') {
    $data.layouts = @(
      [ordered]@{ name = 'Model'; isModel = $true },
      [ordered]@{ name = 'Sheet'; isModel = $false }
    )
    $data.activeLayout = 'Model'
  } elseif ($op -eq 'file') {
    $action = ([string]$a.action).ToLowerInvariant()
    $target = [string]$a.path
    if ($action -eq 'export_pdf') {
      $dir = [System.IO.Path]::GetDirectoryName($target)
      if ($dir -and -not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Force -Path $dir | Out-Null }
      Copy-Item -LiteralPath ([string]$env:DSH_FAKE_PDF_SRC) -Destination $target -Force
      $data.action = 'export_pdf'; $data.path = $target; $data.bytes = 20; $data.validPdf = $true
    } elseif ($action -eq 'open') {
      $data.action = 'open'; $data.opened = $true; $data.path = $target
    } elseif ($action -eq 'list') {
      $data.documents = @()
    }
  }
  $payload = [ordered]@{ id = $req.id; ok = $true; data = $data }
  Write-Out $payload
}

if ($RequestFile) {
  $req = [System.IO.File]::ReadAllText($RequestFile, $utf8) | ConvertFrom-Json
  Send-Response $req
  exit 0
}
$script:Reader = New-Object System.IO.StreamReader([Console]::OpenStandardInput(), $utf8)
while ($true) {
  $line = $script:Reader.ReadLine()
  if ($null -eq $line) { break }
  if (-not $line.Trim()) { continue }
  if ($log) { [System.IO.File]::AppendAllText($log, ($line + [string][char]10), $utf8) }
  $req = $line | ConvertFrom-Json
  Send-Response $req
}
`, 'ascii')

process.env.DSH_AUTO_CAD_WORKER = fakeWorker
process.env.DSH_FAKE_LOG = logPath
process.env.DSH_FAKE_PDF_SRC = pdfSource
process.env.DSH_AUTO_CAD_NO_DIAGNOSTICS = '1'
process.env.LOCALAPPDATA = path.join(tempDir, 'localappdata')
delete process.env.DSH_AUTO_CAD_NO_DAEMON

let internals
try {
  internals = (await import('../index.js')).__test
} catch (error) {
  console.error(`cannot load index.js: ${error.message}`)
  rmSync(tempDir, { recursive: true, force: true })
  process.exit(1)
}

async function expectReject(label, promise, pattern) {
  try {
    await promise
    check(label, 'resolved', 'rejected')
  } catch (error) {
    const message = String(error?.message ?? error)
    checkTrue(`${label} (${message.slice(0, 80)})`, pattern.test(message))
  }
}

function clearLog() {
  try { rmSync(logPath, { force: true }) } catch { /* first run */ }
}
function readLog() {
  try { return readFileSync(logPath, 'utf8').split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line)) } catch { return [] }
}
const exec = { signal: undefined }
async function runTool(name, args, runExec = exec) {
  return internals.runTool(internals.findTool(name), args, runExec)
}

try {
  check('worker path honors DSH_AUTO_CAD_WORKER', internals.workerPath, fakeWorker)
  check('exit hook is not installed before the first worker', internals.daemonInfo().exitHookInstalled, false)
  const exitListenersBefore = process.listenerCount('exit')

  // Warm daemon: one process should answer both requests.
  const first = await internals.runWorker('ping', { hello: 1 }, undefined, 15000)
  check('first response is ok', first.ok, true)
  check('first response echoes the op', first.data?.op, 'ping')
  check('first response echoes the args', first.data?.args?.hello, 1)
  check('first response comes from the daemon', first.data?.mode, 'server')
  check('exit hook is installed once', internals.daemonInfo().exitHookInstalled, true)
  check('exit hook adds exactly one process listener', process.listenerCount('exit'), exitListenersBefore + 1)
  const firstPid = first.data?.pid

  const second = await internals.runWorker('ping', { hello: 2 }, undefined, 15000)
  check('daemon process is reused', second.data?.pid, firstPid)
  check('daemon tracks the child pid', internals.daemonInfo().childPid, firstPid)

  // P1: a non-object JSON line on stdout must be ignored, not dereferenced.
  const noisy = await internals.runWorker('noise', {}, undefined, 15000)
  check('non-object JSON on stdout is ignored', noisy.data?.survived, true)
  const afterNoise = await internals.runWorker('ping', {}, undefined, 15000)
  check('daemon still answers after noisy stdout', afterNoise.ok, true)

  // Watchdog: a hung op must reject and reset the daemon.
  await expectReject('hung op times out', internals.runWorker('hang', {}, undefined, 600), /没有返回/)
  // v0.45.1 B2.3: the kill path now runs one internal abort afterwards, which may
  // already have started a fresh warm worker. What must hold is that the WEDGED
  // process is gone (a new pid, never the old one).
  const afterTimeoutInfo = internals.daemonInfo()
  checkTrue('daemon is reset after a timeout',
    afterTimeoutInfo.childPid === null || afterTimeoutInfo.childPid !== firstPid)

  // The next call must start a fresh daemon; the exit hook must not be re-added.
  const third = await internals.runWorker('ping', {}, undefined, 15000)
  check('daemon restarts after a timeout', third.data?.pid !== firstPid, true)
  check('exit hook is not re-installed per restart', internals.daemonInfo().exitHookInstalled, true)
  check('exit listener count stays constant across restarts', process.listenerCount('exit'), exitListenersBefore + 1)

  // Abort: an aborted call settles as 已取消 and tears the daemon down.
  const controller = new AbortController()
  const aborted = internals.runWorker('hang', {}, controller.signal, 15000)
  setTimeout(() => controller.abort(), 150)
  await expectReject('aborted op rejects', aborted, /已取消/)
  // Same B2.3 caveat as the watchdog case: the cancelled daemon must be gone, but
  // the automatic abort may already hold a fresh warm worker.
  const afterAbortInfo = internals.daemonInfo()
  checkTrue('daemon is reset after an abort',
    afterAbortInfo.childPid === null || afterAbortInfo.childPid !== firstPid)

  // Plugin reload: dispose disables the warm worker; apply() must re-enable it.
  internals.stopDaemon()
  check('dispose disables the warm worker', internals.daemonInfo().disabled, true)
  internals.resetRuntimeStateForReload()
  check('reload re-enables the warm worker', internals.daemonInfo().disabled, false)
  const afterReload = await internals.runWorker('ping', {}, undefined, 15000)
  check('daemon answers in server mode after a reload', afterReload.data?.mode, 'server')

  // One-shot fallback (no daemon): same fake worker, -RequestFile path.
  process.env.DSH_AUTO_CAD_NO_DAEMON = '1'
  const once = await internals.runWorker('ping', { once: true }, undefined, 15000)
  check('one-shot mode responds', once.ok, true)
  check('one-shot mode is marked', once.data?.mode, 'once')
  delete process.env.DSH_AUTO_CAD_NO_DAEMON

  // ------------------------------------------------ P1 host integration (fake worker)
  // H5: cad_inspect must surface the worker's 20000-entity scan truncation.
  clearLog()
  const truncatedInspect = await runTool('cad_inspect', { refresh: true })
  check('inspect flags reportedCount truncation', truncatedInspect.truncated, true)
  check('inspect keeps the actually returned entity count', truncatedInspect.entities, 1)
  check('inspect reports the real entity count', truncatedInspect.reportedEntities, 20005)
  checkTrue('inspect emits a truncation warning', Array.isArray(truncatedInspect.warnings)
    && truncatedInspect.warnings.some(text => /20000|扫描/.test(text)))
  const reviewRequest = readLog().filter(item => item.op === 'review').pop()
  check('inspect asks the worker to refresh when refresh=true', reviewRequest?.args?.refresh, true)

  // cad_inspect with a wrong-case layout name must re-run with the real name.
  const recased = await runTool('cad_inspect', { layout: 'sheet', refresh: true })
  check('inspect recases the layout name', recased.layout, 'Sheet')
  check('inspect re-runs with the real layout', recased.entities, 2)
  let missingLayoutError = null
  try {
    await runTool('cad_inspect', { layout: 'NoSuchLayout', refresh: true })
  } catch (error) {
    missingLayoutError = error
  }
  check('inspect rejects a missing layout', missingLayoutError?.code, 'LAYOUT_NOT_FOUND')

  // H18: cad_layout export resolves relative paths into the task 交付 folder and
  // forwards `drawing` to the worker.
  const workspace = path.join(tempDir, 'workspace')
  const taskDir = path.join(workspace, 'CAD输出', '任务')
  mkdirSync(path.join(taskDir, '交付'), { recursive: true })
  writeFileSync(
    path.join(workspace, 'CAD输出', '.dsh-cad-workspace.json'),
    JSON.stringify({ version: 1, current: '任务', tasks: { 任务: { dir: '任务' } } }),
    'utf8',
  )
  clearLog()
  const exportResult = await runTool('cad_layout', {
    action: 'export',
    layout: 'Sheet',
    path: '装配图-A3.pdf',
    kind: 'deliverable',
    drawing: 'test.dwg',
  }, { signal: undefined, workspaceDir: workspace })
  const expectedExport = path.join(taskDir, '交付', '装配图-A3.pdf')
  check('layout export returns the task deliverable path', exportResult.path, expectedExport)
  check('layout export reports the routed workspace', exportResult.workspace?.task, '任务')
  checkTrue('layout export wrote the PDF', readFileSync(expectedExport, 'utf8').startsWith('%PDF'))
  const exportRequest = readLog().filter(item => item.op === 'file' && item.args?.action === 'export_pdf').pop()
  check('layout export sends an absolute task path', exportRequest?.args?.path, expectedExport)
  check('layout export forwards drawing', exportRequest?.args?.drawing, 'test.dwg')
  check('layout export uses layout plotArea', exportRequest?.args?.plotArea, 'layout')

  // cad_file open is an input path: resolved against the workspace, not routed.
  clearLog()
  await runTool('cad_file', { action: 'open', path: '图纸/输入.dwg' }, { signal: undefined, workspaceDir: workspace })
  const openRequest = readLog().filter(item => item.op === 'file' && item.args?.action === 'open').pop()
  check('cad_file open resolves against the workspace', openRequest?.args?.path, path.join(workspace, '图纸', '输入.dwg'))
} catch (error) {
  failures += 1
  console.error(`FAIL - unexpected error: ${error?.stack ?? error}`)
} finally {
  // v0.45.1 B4 test hygiene: the watchdog/user-cancel cases make the host write
  // %TEMP%/dsh-cad-recover-needed-<tag>.json. A leftover marker whose host has
  // exited is "recoverable" for the next real-machine session (it would press Esc
  // and may report a phantom stuck AutoCAD), so remove only OUR markers.
  try {
    const own = internals.sessionId()
    for (const name of readdirSync(os.tmpdir())) {
      if (!/^dsh-cad-recover-needed.*\.json$/.test(name)) continue
      const file = path.join(os.tmpdir(), name)
      try {
        const record = JSON.parse(readFileSync(file, 'utf8'))
        if (String(record.sessionId ?? '') === own) rmSync(file, { force: true })
      } catch { /* unreadable/legacy marker: leave it alone */ }
    }
  } catch { /* best effort */ }
  try { internals.stopDaemon() } catch { /* best effort */ }
  delete process.env.DSH_AUTO_CAD_WORKER
  delete process.env.DSH_FAKE_LOG
  delete process.env.DSH_FAKE_PDF_SRC
  delete process.env.DSH_AUTO_CAD_NO_DIAGNOSTICS
  delete process.env.LOCALAPPDATA
  await new Promise(resolve => setTimeout(resolve, 400))
  try { rmSync(tempDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 }) } catch { /* worker may still hold the folder */ }
}

if (failures > 0) {
  console.error(`${failures} test(s) failed`)
  process.exit(1)
}
console.log('ALL TESTS PASSED')
