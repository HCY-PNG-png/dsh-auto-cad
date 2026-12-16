#!/usr/bin/env node
/**
 * v0.49.0 G1 host-side integration suite (offline, Windows only), upgraded by
 * G3 Task 4 to the new cad_part contract while keeping every G1 coverage point.
 *
 * Drives the real host entry points through __test.runTool / __test.validateToolArgs
 * with a minimal fake PowerShell worker. Nothing here needs AutoCAD or a real DWG:
 *   A  tool schema + host-entry validation (zero draw / backup / state write)
 *   B  AC-F01: PROCESS_UNSPECIFIED payload, defaultProcess, default remember/inherit
 *   C  AC-F02: mode-only (process/source null, derived rootStyle, remember rejected)
 *   D  explicit process sources, warnings, representative rejects, full 30-cell smoke
 *   E  task default inheritance / task switch / same-task begin / cross-window change /
 *      deleted state / fresh begin
 *   F  legacy env escape hatch + redrawHandles G1 gate + invalid redraw inputs
 *   G  remember atomicity: worker draw ok:false and failed-entities injection
 *   H  cad_status workspace.process / gearDrawings (empty, disconnected, current, forgotten)
 *   I  cad_workspace begin/current/list/forget persistence + invalid input no-write
 *   J  G-C01 two independent child processes doing interleaved cad_workspace begin
 *
 * Every scenario owns a fresh mkdtemp workspace. State files and the fake worker log
 * are read back directly; the fake worker only speaks the cad-worker stdin JSON protocol.
 *
 * G3 changes to the harness (assertions are upgraded in place, nothing deleted):
 *   - the fake worker also answers fingerprint (real saved target path from a
 *     marker file), bom_table (TEXT table + uppercase handle), and edit;
 *   - successful new-path calls need cad_workspace begin + a real file under the
 *     current task's 交付/ (R7), so blocks B-G prepare one with prepareTarget();
 *   - successful new-path calls now write a real parts[] record (and remember in
 *     the same transaction), so old "bytes unchanged / no drawings" expectations
 *     for success are asserted as real records; read-only/rejected/failed calls
 *     still assert bytes unchanged;
 *   - draw partial failure is now a throw + cleanup edit (no ok:true warning).
 *
 * Run: node scripts/test-gear-g1-host.mjs
 */

import { spawn } from 'node:child_process'
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { pathToFileURL } from 'node:url'

// ---------------------------------------------------------------- tiny reporter

let total = 0
let passed = 0
let failures = 0

function report(ok, label, detail = '') {
  total += 1
  if (ok) {
    passed += 1
    console.log(`ok - ${label}`)
    return true
  }
  failures += 1
  console.log(`FAIL - ${label}${detail ? ` :: ${detail}` : ''}`)
  return false
}

function check(label, actual, expected) {
  const ok = Object.is(actual, expected) || actual === expected
  return report(ok, label, ok ? '' : `expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`)
}

function checkTrue(label, value) {
  return check(label, value === true, true)
}

function checkFalse(label, value) {
  return report(value === false, label, value === false ? '' : `expected false, got ${JSON.stringify(value)}`)
}

function checkDeep(label, actual, expected) {
  const ok = isDeepStrictEqual(actual, expected)
  return report(ok, label, ok ? '' : `expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`)
}

function checkIncludes(label, text, needle) {
  const haystack = typeof text === 'string' ? text : ''
  return report(haystack.includes(needle), label, `expected to include ${JSON.stringify(needle)}, got ${JSON.stringify(haystack).slice(0, 240)}`)
}

function isIso(value) {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/.test(value) && Number.isFinite(Date.parse(value))
}

if (process.platform !== 'win32') {
  console.log('SKIP - gear G1 host suite requires Windows PowerShell (project is Windows-only)')
  process.exit(0)
}

// ---------------------------------------------------------------- fake worker

const root = path.resolve(import.meta.dirname, '..')
const indexUrl = pathToFileURL(path.join(root, 'index.js')).href
const tempDir = mkdtempSync(path.join(os.tmpdir(), 'dsh-cad-gear-g1-host-'))
const fakeWorker = path.join(tempDir, 'fake-cad-g1-worker.ps1')
const logPath = path.join(tempDir, 'requests.ndjson')
const failMarker = path.join(tempDir, 'draw-fail-mode.txt')
const statusFailMarker = path.join(tempDir, 'status-fail.flag')
const targetPathFile = path.join(tempDir, 'target-path.txt')
const appDataDir = path.join(tempDir, 'appdata')
const localAppDataDir = path.join(tempDir, 'localappdata')
mkdirSync(appDataDir, { recursive: true })
mkdirSync(localAppDataDir, { recursive: true })

// Same wire protocol as cad-worker.ps1 -Server: one JSON request per stdin line,
// one JSON response per stdout line, stdout kept strictly protocol-only.
// DSH_FAKE_G1_FAIL_FILE toggles draw behaviour per call:
//   (missing)  -> ok:true, created.length === entities.length, failed:[]
//   "fail"     -> ok:false (transport-level worker failure; callCad throws)
//   "failed"   -> ok:true with one failed entity and one fewer created handle
const WORKER_SCRIPT = String.raw`param([switch]$Server, [string]$RequestFile)
$ErrorActionPreference = 'Stop'
$utf8 = New-Object System.Text.UTF8Encoding($false)
$log = [string]$env:DSH_FAKE_G1_LOG
$failFile = [string]$env:DSH_FAKE_G1_FAIL_FILE
$statusFailFile = [string]$env:DSH_FAKE_G1_STATUS_FAIL_FILE
$targetFile = [string]$env:DSH_FAKE_G1_TARGET_FILE
$script:drawSeq = 0
$script:tableSeq = 0

function Write-Out([object]$payload) {
  $json = $payload | ConvertTo-Json -Compress -Depth 8
  $bytes = $utf8.GetBytes($json + [string][char]10)
  $stream = [Console]::OpenStandardOutput()
  $stream.Write($bytes, 0, $bytes.Length)
  $stream.Flush()
}

function Read-Flag([string]$flagPath) {
  if (-not $flagPath) { return '' }
  try {
    if ([System.IO.File]::Exists($flagPath)) {
      return ([System.IO.File]::ReadAllText($flagPath, $utf8)).Trim().ToLowerInvariant()
    }
  } catch { }
  return ''
}

function Read-Target {
  if ($targetFile -and [System.IO.File]::Exists($targetFile)) {
    try { return ([System.IO.File]::ReadAllText($targetFile, $utf8)).Trim() } catch { }
  }
  return ''
}

function Handle-Request($req) {
  if ($log) {
    try {
      [System.IO.File]::AppendAllText($log, (($req | ConvertTo-Json -Compress -Depth 8) + [string][char]10), $utf8)
    } catch { }
  }
  $op = [string]$req.op
  $a = $req.args
  if ($null -eq $a) { $a = [pscustomobject]@{} }
  $data = [ordered]@{ op = $op }
  if ($op -eq 'status') {
    if ($statusFailFile -and [System.IO.File]::Exists($statusFailFile)) {
      return [ordered]@{ ok = $false; error = 'simulated G1 status failure' }
    }
    $target = Read-Target
    $data.connected = $true
    if ($target) { $data.document = [ordered]@{ name = [System.IO.Path]::GetFileName($target); saved = $true; path = $target } }
    else { $data.document = [ordered]@{ name = 'g1-fake.dwg'; saved = $true; path = '' } }
    $data.version = 'fake-g1'
  } elseif ($op -eq 'fingerprint') {
    # G3 R7: the new gear path reads real path/saved through this read-only op.
    # The target comes from a marker file because the warm daemon keeps its env.
    $target = Read-Target
    if ($target) {
      $data.name = [System.IO.Path]::GetFileName($target)
      $data.path = $target
      $data.saved = $true
    } else {
      $data.name = ''
      $data.path = ''
      $data.saved = $false
    }
    $data.readOnly = $false
    $data.activeLayout = 'Model'
    $data.modelSpaceCount = 0
    $data.paperSpaceCount = 0
  } elseif ($op -eq 'bom_table') {
    $rowsIn = @($a.rows)
    $rowCount = $rowsIn.Count
    $cols = 0
    foreach ($r in $rowsIn) { $c = @($r).Count; if ($c -gt $cols) { $cols = $c } }
    $script:tableSeq = [int]$script:tableSeq + 1
    $data.handle = ('G1T' + $script:tableSeq)
    $data.rows = $rowCount
    $data.columns = $cols
    $data.rowsCompleted = $rowCount
    $data.cellsWritten = $rowCount * $cols
    $data.layer = 'TEXT'
    $data.insertion = @($a.insertion)
    $data.backup = $null
  } elseif ($op -eq 'query') {
    # G4.4: the redraw fallback asks the read-only bbox query whether the given
    # handles exist. This fake has no entity store, so every requested handle is
    # reported missing.
    $what = ([string]$a.what).Trim().ToLowerInvariant()
    if ($what -eq 'bbox') {
      $missing = @()
      foreach ($h in @($a.handles)) {
        $text = ([string]$h).Trim()
        if ($text) { $missing += $text.ToUpperInvariant() }
      }
      $data.bboxes = @()
      $data.missing = @($missing)
      $data.count = 0
    } elseif ($what -eq 'entities') {
      # G4.3 round 2: no entity store in this fake → the read-only Model handle
      # snapshot is an empty, complete list (never blocks generation).
      $data.entities = @()
      $data.returned = 0
      $data.total = 0
      $data.offset = 0
      $data.truncated = $false
    } else {
      return [ordered]@{ ok = $false; error = ('unsupported fake G1 query: ' + $what) }
    }
  } elseif ($op -eq 'edit') {
    $handles = @($a.handles)
    $data.action = [string]$a.action
    $data.matched = $handles.Count
    $data.okCount = $handles.Count
    $data.failedCount = 0
    $data.results = @()
    $data.backup = $null
  } elseif ($op -eq 'template_dir') {
    $data.source = 'none'
    $data.paths = @()
    $data.primary = ''
  } elseif ($op -eq 'ping') {
    $data.pong = $true
  } elseif ($op -eq 'draw') {
    $flag = Read-Flag $failFile
    if ($flag -eq 'fail') {
      return [ordered]@{ ok = $false; error = 'simulated G1 draw failure' }
    }
    $entityCount = 0
    if ($null -ne $a.entities) { $entityCount = @($a.entities).Count }
    $script:drawSeq += 1
    $created = @()
    $failed = @()
    if ($flag -eq 'failed') {
      $createdCount = [Math]::Max(0, $entityCount - 1)
      for ($i = 0; $i -lt $createdCount; $i++) {
        $created += [ordered]@{ handle = ('G1D' + $script:drawSeq + 'H' + $i) }
      }
      $failed = @([ordered]@{ index = [Math]::Max(0, $entityCount - 1); error = 'simulated entity failure' })
    } else {
      for ($i = 0; $i -lt $entityCount; $i++) {
        $created += [ordered]@{ handle = ('G1D' + $script:drawSeq + 'H' + $i) }
      }
    }
    $data.created = $created
    $data.failed = $failed
    $data.backup = $null
    $data.entityCount = $entityCount
  }
  return [ordered]@{ ok = $true; data = $data }
}

if ($RequestFile) {
  $req = [System.IO.File]::ReadAllText($RequestFile, $utf8) | ConvertFrom-Json
  Write-Out (Handle-Request $req)
  exit 0
}
$reader = New-Object System.IO.StreamReader([Console]::OpenStandardInput(), $utf8)
while ($true) {
  $line = $reader.ReadLine()
  if ($null -eq $line) { break }
  if (-not $line.Trim()) { continue }
  $req = $line | ConvertFrom-Json
  $payload = Handle-Request $req
  if ($null -ne $req.id) { $payload.id = [int]$req.id }
  Write-Out $payload
}
`
writeFileSync(fakeWorker, WORKER_SCRIPT, 'ascii')

// ------------------------------------------------------- environment isolation

const TOUCHED_ENV = [
  'DSH_AUTO_CAD_WORKER', 'DSH_FAKE_G1_LOG', 'DSH_FAKE_G1_FAIL_FILE', 'DSH_FAKE_G1_STATUS_FAIL_FILE', 'DSH_FAKE_G1_TARGET_FILE',
  'DSH_AUTO_CAD_GEAR_PROCESS', 'DSH_AUTO_CAD_NO_BACKUP', 'DSH_AUTO_CAD_NO_DAEMON',
  'DSH_AUTO_CAD_OUTPUT_DIR', 'DSH_AUTO_CAD_TOOLSET', 'DSH_AUTO_CAD_NO_PANEL_DELTA',
  'DSH_AUTO_CAD_NO_PWSH7_NOTICE', 'DSH_AUTO_CAD_NO_DIAGNOSTICS', 'DSH_AUTO_CAD_NO_UNINSTALL_PROMPT',
  'DSH_AUTO_CAD_SHELL', 'LOCALAPPDATA', 'APPDATA',
]
const originalEnv = Object.fromEntries(TOUCHED_ENV.map(key => [key, process.env[key]]))
for (const key of TOUCHED_ENV) delete process.env[key]
Object.assign(process.env, {
  DSH_AUTO_CAD_WORKER: fakeWorker,
  DSH_FAKE_G1_LOG: logPath,
  DSH_FAKE_G1_FAIL_FILE: failMarker,
  DSH_FAKE_G1_STATUS_FAIL_FILE: statusFailMarker,
  DSH_FAKE_G1_TARGET_FILE: targetPathFile,
  DSH_AUTO_CAD_NO_PANEL_DELTA: '1',
  DSH_AUTO_CAD_NO_PWSH7_NOTICE: '1',
  DSH_AUTO_CAD_NO_DIAGNOSTICS: '1',
  DSH_AUTO_CAD_NO_UNINSTALL_PROMPT: '1',
  LOCALAPPDATA: localAppDataDir,
  APPDATA: appDataDir,
})

const originalCwd = process.cwd()
process.chdir(tempDir)

let internals
try {
  internals = (await import(indexUrl)).__test
} catch (error) {
  console.error(`cannot load index.js: ${error?.stack ?? error}`)
  process.chdir(originalCwd)
  rmSync(tempDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 })
  process.exit(1)
}

// --------------------------------------------------------------------- helpers

const scenarioDirs = []
const children = []
function newWorkspace(label) {
  const dir = mkdtempSync(path.join(tempDir, `${label}-`))
  scenarioDirs.push(dir)
  return dir
}
function cadRoot(ws) {
  return path.join(ws, 'CAD输出')
}
function stateFile(ws) {
  return path.join(cadRoot(ws), '.dsh-cad-workspace.json')
}
function stateText(ws) {
  try { return readFileSync(stateFile(ws), 'utf8') } catch { return null }
}
function readState(ws) {
  const text = stateText(ws)
  if (text === null) return null
  try { return JSON.parse(text) } catch { return null }
}
/** Sorted relative entries (dirs get a trailing slash) for before/after tree checks. */
function listTree(dir) {
  const out = []
  const walk = (current, prefix) => {
    let entries
    try { entries = readdirSync(current, { withFileTypes: true }) } catch { return }
    for (const entry of entries) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name
      if (entry.isDirectory()) {
        out.push(`${rel}/`)
        walk(path.join(current, entry.name), rel)
      } else {
        out.push(rel)
      }
    }
  }
  walk(dir, '')
  return out.sort()
}
function clearLog() {
  rmSync(logPath, { force: true })
}
function readLog() {
  if (!existsSync(logPath)) return []
  const raw = readFileSync(logPath, 'utf8')
  const entries = []
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue
    try { entries.push(JSON.parse(line)) } catch { /* a partial line must not crash the suite */ }
  }
  return entries
}
function drawRequests() {
  return readLog().filter(entry => entry.op === 'draw')
}
function drawCount() {
  return drawRequests().length
}
function setTargetMarker(targetPath) {
  if (targetPath) writeFileSync(targetPathFile, targetPath, 'utf8')
  else rmSync(targetPathFile, { force: true })
}
/** G3 R7 record target: a real saved file under the current task's 交付/. */
function prepareTarget(ws, file = 'g1-fake.dwg') {
  const state = readState(ws)
  const task = state?.current
  const deliver = path.join(cadRoot(ws), task, '交付')
  mkdirSync(deliver, { recursive: true })
  const target = path.join(deliver, file)
  if (!existsSync(target)) writeFileSync(target, 'fake g1 dwg payload', 'utf8')
  setTargetMarker(target)
  return { task, target, key: `交付/${file}` }
}
function drawingEntry(ws, task, key) {
  return readState(ws)?.tasks?.[task]?.drawings?.[key]
}
function partsOf(ws, task, key) {
  return drawingEntry(ws, task, key)?.parts ?? []
}

function run(ws, name, args) {
  return internals.runTool(internals.findTool(name), args, { workspaceDir: ws })
}
async function capture(promise) {
  try {
    return { ok: true, value: await promise }
  } catch (error) {
    return { ok: false, error }
  }
}
function tryCall(fn) {
  try { return { ok: true, value: fn() } } catch (error) { return { ok: false, error } }
}
function checkInvalid(label, result, reason) {
  const threw = !result.ok
  checkTrue(`${label}: throws`, threw)
  if (!threw) return false
  const code = result.error?.code
  const gotReason = result.error?.reason
  const ok = code === 'INVALID_ARGUMENT' && gotReason === reason
  return report(ok, `${label}: INVALID_ARGUMENT/${reason}`, ok ? '' : `got ${code}/${gotReason}: ${String(result.error?.message ?? '').slice(0, 200)}`)
}
function checkThrows(label, result) {
  return report(!result.ok, `${label}: throws`, result.ok ? `unexpectedly succeeded: ${JSON.stringify(result.value).slice(0, 200)}` : '')
}
function warningTexts(result) {
  return Array.isArray(result?.warnings) ? result.warnings : []
}
function warningCodes(result) {
  return Array.isArray(result?.meta?.warningCodes) ? result.meta.warningCodes : []
}
function hasWarning(result, code) {
  return warningTexts(result).some(text => typeof text === 'string' && text.startsWith(`[${code}] `))
}
/** G3 new-path result invariants shared by the upgraded B-G success scenarios. */
function checkNewPathResult(label, value, options = {}) {
  const table = options.table !== false
  checkTrue(`${label}: G3 recorded true`, value?.recorded === true)
  check(`${label}: G3 entities equals handles length`, value?.entities, value?.handles?.length)
  checkTrue(`${label}: G3 handles are non-empty strings`, Array.isArray(value?.handles) && value.handles.length > 0 && value.handles.every(handle => typeof handle === 'string' && handle.length > 0))
  checkTrue(`${label}: G3 geometryHandles non-empty`, Array.isArray(value?.geometryHandles) && value.geometryHandles.length > 0)
  checkTrue(`${label}: G3 annotationHandles is an array`, Array.isArray(value?.annotationHandles))
  check(`${label}: G3 handles are geometry + annotations`, (value?.handles ?? []).join(','), [...(value?.geometryHandles ?? []), ...(value?.annotationHandles ?? [])].join(','))
  checkTrue(`${label}: G3 geometry/annotation handles are disjoint`, (value?.geometryHandles ?? []).every(handle => !(value?.annotationHandles ?? []).includes(handle)))
  for (const key of ['stageNotice', 'stage', 'geometryPending', 'geometryBuilder']) {
    checkFalse(`${label}: G3 result has no ${key}`, value != null && Object.hasOwn(value, key))
  }
  for (const key of ['stage', 'geometryPending', 'geometryBuilder']) {
    checkFalse(`${label}: G3 meta has no ${key}`, value?.meta != null && Object.hasOwn(value.meta, key))
  }
  const parsedCodes = [...new Set(warningTexts(value).map(text => /^\[([A-Za-z0-9_]+)\] /.exec(String(text))?.[1]).filter(Boolean))]
  checkDeep(`${label}: G3 meta.warningCodes mirror warnings`, warningCodes(value), parsedCodes)
  for (const code of ['TEETH_NOT_DRAWN', 'GEOMETRY_CREATE_FAILED']) {
    checkFalse(`${label}: G3 new path never emits [${code}] warning`, hasWarning(value, code))
    checkFalse(`${label}: G3 warningCodes exclude ${code}`, warningCodes(value).includes(code))
  }
  checkTrue(`${label}: G3 paramsHash is 64 hex`, /^[0-9a-f]{64}$/.test(value?.paramsHash ?? ''))
  checkTrue(`${label}: G3 partId is non-empty`, typeof value?.partId === 'string' && value.partId.length > 0)
  check(`${label}: G3 record.partId matches result partId`, value?.record?.partId, value?.partId)
  if (table) {
    checkTrue(`${label}: G3 table handle present`, typeof value?.meta?.tableHandle === 'string' && value.meta.tableHandle.length > 0)
    checkTrue(`${label}: G3 tablePositionUsed is a numeric pair`, Array.isArray(value?.meta?.tablePositionUsed) && value.meta.tablePositionUsed.length === 2)
    check(`${label}: G3 table handle belongs to annotationHandles`, value?.annotationHandles?.includes(value?.meta?.tableHandle), true)
    checkDeep(`${label}: G3 handles are unique`, (value?.handles ?? []).filter((handle, index, all) => all.indexOf(handle) !== index), [])
  } else {
    check(`${label}: G3 no table handle when table disabled`, value?.meta?.tableHandle, undefined)
    check(`${label}: G3 meta.table false`, value?.meta?.table, false)
  }
}
/** Worker-request assertions; call only when the log contains just this call. */
function checkNewPathRequestLog(label, value, options = {}) {
  const table = options.table !== false
  const rows = readLog()
  const drawRows = rows.filter(entry => entry.op === 'draw')
  check(`${label}: G3 exactly one draw request`, drawRows.length, 1)
  check(`${label}: G3 draw layout is Model`, drawRows[0]?.args?.layout, 'Model')
  checkDeep(`${label}: G3 only draw carries backupDir`, rows.filter(entry => entry.args != null && Object.hasOwn(entry.args, 'backupDir') && entry.args.backupDir).map(entry => entry.op), ['draw'])
  check(`${label}: G3 draw request excludes the native TABLE`, drawRows[0]?.args?.entities?.length, value.entities - 1)
  check(`${label}: G3 draw request = geometry + non-table annotations`, drawRows[0]?.args?.entities?.length, value.geometryHandles.length + value.annotationHandles.length - 1)
  const tables = rows.filter(entry => entry.op === 'bom_table')
  if (table) {
    check(`${label}: G3 exactly one bom_table request`, tables.length, 1)
    check(`${label}: G3 bom_table layer TEXT`, tables[0]?.args?.layer, 'TEXT')
    checkFalse(`${label}: G3 bom_table carries no backupDir`, tables[0]?.args != null && Object.hasOwn(tables[0].args, 'backupDir'))
    checkTrue(`${label}: G3 bom_table rows are 3-column strings`, Array.isArray(tables[0]?.args?.rows) && tables[0].args.rows.length > 0 && tables[0].args.rows.every(row => Array.isArray(row) && row.length === 3 && row.every(cell => typeof cell === 'string')))
    checkDeep(`${label}: G3 bom_table insertion echoes meta.tablePositionUsed`, tables[0]?.args?.insertion, value.meta.tablePositionUsed)
  } else {
    check(`${label}: G3 no bom_table request when table disabled`, tables.length, 0)
  }
}
function processEcho(value, source, mode, rootStyle, options = {}) {
  const echo = {
    value,
    source,
    mode,
    rootStyle,
    inherited: options.inherited === true,
    modeSource: options.modeSource ?? 'process-default',
    rootStyleSource: options.rootStyleSource ?? 'process-default',
  }
  if (options.inherited === true) echo.setAt = options.setAt
  return echo
}
const PROCESSES = ['machining', 'cutting', 'additive', 'assembly', 'reference']
const MODES = ['simplified', 'profile']
const ROOT_STYLES = ['none', 'fillet', 'trochoid']
const GEAR_ONLY_KEYS = ['process', 'mode', 'rootStyle', 'remember', 'defaultProcess', 'redrawHandles']

// Build a schema-valid stored gear part (all required fields of schema section 5).
function gearPart(overrides = {}) {
  return {
    id: 'gear-part-1',
    type: 'gear',
    handles: ['A1'],
    annotationHandles: ['A2'],
    paramsHash: '0123456789abcdef'.repeat(4),
    process: 'cutting',
    source: 'user',
    mode: 'profile',
    rootStyle: 'fillet',
    modeSource: 'process-default',
    at: '2026-12-16T00:00:00.000Z',
    ...overrides,
  }
}
function validateAccepts(label, name, args) {
  const result = tryCall(() => internals.validateToolArgs(name, args))
  return report(result.ok, label, result.ok ? '' : `threw ${result.error?.code}/${result.error?.reason}: ${String(result.error?.message ?? '').slice(0, 200)}`)
}
function validateRejects(label, name, args, reason) {
  const result = tryCall(() => internals.validateToolArgs(name, args))
  if (result.ok) return report(false, label, `expected INVALID_ARGUMENT/${reason}, was accepted`)
  const ok = result.error?.code === 'INVALID_ARGUMENT' && result.error?.reason === reason
  return report(ok, label, ok ? '' : `expected INVALID_ARGUMENT/${reason}, got ${result.error?.code}/${result.error?.reason}: ${String(result.error?.message ?? '').slice(0, 180)}`)
}

// ===========================================================================
try {
  internals.resetGearDefaultObservationsForTest()

  // -------------------------------------------------------------------------
  // A. Schema + host-entry validation (pure, then zero-side-effect via runTool)
  // -------------------------------------------------------------------------
  console.log('\n# A. schema and host-entry validation')
  const schemas = internals.toolSchemas()
  const partSchema = schemas.cad_part
  const wsSchema = schemas.cad_workspace
  const partProps = partSchema?.properties ?? {}
  const partKeys = Object.keys(partProps)
  check('A: cad_part schema is an object', partSchema?.type, 'object')
  check('A: cad_part top-level has 12 keys', partKeys.length, 12)
  checkDeep('A: cad_part top-level keys are the frozen 12', [...partKeys].sort(), [
    'type', 'params', 'position', 'rotation', 'scale', 'drawing',
    ...GEAR_ONLY_KEYS,
  ].sort())
  checkDeep('A: cad_part process schema enum is the five families', partProps.process?.enum, PROCESSES)
  check('A: cad_part process schema type is string', partProps.process?.type, 'string')
  checkDeep('A: cad_part mode schema enum', partProps.mode?.enum, MODES)
  checkDeep('A: cad_part rootStyle schema enum', partProps.rootStyle?.enum, ROOT_STYLES)
  check('A: cad_part remember schema type boolean', partProps.remember?.type, 'boolean')
  check('A: cad_part defaultProcess schema type boolean', partProps.defaultProcess?.type, 'boolean')
  check('A: cad_part redrawHandles schema type array', partProps.redrawHandles?.type, 'array')
  checkDeep('A: cad_part redrawHandles items string', partProps.redrawHandles?.items, { type: 'string' })
  check('A: cad_part redrawHandles minItems 1', partProps.redrawHandles?.minItems, 1)
  check('A: cad_part redrawHandles maxItems 500', partProps.redrawHandles?.maxItems, 500)
  checkFalse('A: cad_part schema additionalProperties false', partSchema?.additionalProperties)
  checkTrue('A: cad_part required includes type only (new args optional)', Array.isArray(partSchema?.required)
    && partSchema.required.includes('type') && partSchema.required.every(key => key === 'type'))
  const wsProps = wsSchema?.properties ?? {}
  const wsKeys = Object.keys(wsProps)
  check('A: cad_workspace schema has 4 keys', wsKeys.length, 4)
  checkDeep('A: cad_workspace keys include process/processNote', [...wsKeys].sort(), ['action', 'task', 'process', 'processNote'].sort())
  checkDeep('A: cad_workspace action enum', wsProps.action?.enum, ['begin', 'current', 'list', 'forget'])
  checkDeep('A: cad_workspace process enum is the five families', wsProps.process?.enum, PROCESSES)
  check('A: cad_workspace processNote schema type string', wsProps.processNote?.type, 'string')
  checkFalse('A: cad_workspace schema additionalProperties false', wsSchema?.additionalProperties)

  // Validation accepts the new optional surface (signal resolution happens at execute).
  validateAccepts('A: validateToolArgs accepts gear with no process/mode signal', 'cad_part', { type: 'gear', params: { module: 2, teeth: 20 } })
  validateAccepts('A: validateToolArgs accepts trimmed/mixed-case enums', 'cad_part', { type: 'gear', process: ' Cutting ', mode: ' PROFILE ', rootStyle: ' FILLET ', params: { module: 2, teeth: 20 } })
  validateAccepts('A: validateToolArgs accepts defaultProcess+remember', 'cad_part', { type: 'gear', defaultProcess: true, remember: true, params: { module: 2, teeth: 20 } })
  validateAccepts('A: validateToolArgs accepts mode-only', 'cad_part', { type: 'gear', mode: 'simplified', params: { module: 2, teeth: 20 } })
  validateAccepts('A: validateToolArgs accepts non-gear without gear-only args', 'cad_part', { type: 'shaft' })
  validateAccepts('A: validateToolArgs accepts workspace begin with process/note', 'cad_workspace', { action: 'begin', task: 'T', process: 'cutting', processNote: '  ok  ' })
  validateAccepts('A: workspace note of exactly 200 chars is accepted', 'cad_workspace', { action: 'begin', process: 'cutting', processNote: 'x'.repeat(200) })
  const wsNormalized = tryCall(() => internals.validateCadWorkspaceArgs({ action: ' BEGIN ', process: '  CUTTING  ', processNote: '  备注  ' }))
  checkTrue('A: validateCadWorkspaceArgs trims action/process/note', wsNormalized.ok)
  checkDeep('A: validateCadWorkspaceArgs normalized request', wsNormalized.value, { action: 'begin', process: 'cutting', processNote: '备注' })

  // Process enum: invalid/auto/unknown/empty/null/number → INVALID_PROCESS listing all five.
  for (const bad of ['auto', 'laser', '', null, 42]) {
    const res = tryCall(() => internals.validateToolArgs('cad_part', { type: 'gear', process: bad, params: { module: 2, teeth: 20 } }))
    if (!res.ok) {
      check(`A: invalid process ${JSON.stringify(bad)} → INVALID_ARGUMENT/INVALID_PROCESS`, `${res.error?.code}/${res.error?.reason}`, 'INVALID_ARGUMENT/INVALID_PROCESS')
      checkTrue(`A: invalid process ${JSON.stringify(bad)} message lists all five families`, PROCESSES.every(name => String(res.error?.message).includes(name)))
    } else {
      report(false, `A: invalid process ${JSON.stringify(bad)} rejected`, 'was accepted')
    }
  }
  for (const bad of ['auto', 'brief', null, 42, '']) {
    validateRejects(`A: invalid mode ${JSON.stringify(bad)} → INVALID_MODE`, 'cad_part', { type: 'gear', mode: bad, params: { module: 2, teeth: 20 } }, 'INVALID_MODE')
  }
  for (const bad of ['auto', 'flat', null, 42, '']) {
    validateRejects(`A: invalid rootStyle ${JSON.stringify(bad)} → INVALID_ROOT_STYLE`, 'cad_part', { type: 'gear', rootStyle: bad, params: { module: 2, teeth: 20 } }, 'INVALID_ROOT_STYLE')
  }

  // params contract via the host entry (before any worker/backup/state access).
  validateRejects('A: unknown params key → UNKNOWN_GEAR_PARAM', 'cad_part', { type: 'gear', process: 'machining', params: { module: 2, teeth: 20, bogus: 1 } }, 'UNKNOWN_GEAR_PARAM')
  validateRejects('A: process misplaced inside params → UNKNOWN_GEAR_PARAM', 'cad_part', { type: 'gear', process: 'machining', params: { process: 'cutting' } }, 'UNKNOWN_GEAR_PARAM')
  validateRejects('A: mode misplaced inside params → UNKNOWN_GEAR_PARAM', 'cad_part', { type: 'gear', mode: 'simplified', params: { mode: 'profile' } }, 'UNKNOWN_GEAR_PARAM')
  validateRejects('A: β>0 without hand → HAND_REQUIRED', 'cad_part', { type: 'gear', process: 'cutting', params: { module: 2, teeth: 20, helixAngle: 15 } }, 'HAND_REQUIRED')
  validateRejects('A: β=0 with hand → HAND_WITH_ZERO_HELIX', 'cad_part', { type: 'gear', process: 'machining', params: { module: 2, teeth: 20, helixAngle: 0, hand: 'left' } }, 'HAND_WITH_ZERO_HELIX')
  validateRejects('A: β>0 with invalid hand → INVALID_HAND', 'cad_part', { type: 'gear', process: 'cutting', params: { module: 2, teeth: 20, helixAngle: 15, hand: 'up' } }, 'INVALID_HAND')
  validateRejects('A: machining table:false → TABLE_REQUIRED', 'cad_part', { type: 'gear', process: 'machining', params: { module: 2, teeth: 20, table: false } }, 'TABLE_REQUIRED')
  validateRejects('A: cutting table:false → TABLE_REQUIRED', 'cad_part', { type: 'gear', process: 'cutting', params: { module: 2, teeth: 20, table: false } }, 'TABLE_REQUIRED')
  validateRejects('A: mode-only simplified table:false → TABLE_REQUIRED', 'cad_part', { type: 'gear', mode: 'simplified', params: { module: 2, teeth: 20, table: false } }, 'TABLE_REQUIRED')
  validateRejects('A: additive table:false + tablePosition → TABLE_DISABLED', 'cad_part', { type: 'gear', process: 'additive', params: { module: 2, teeth: 20, table: false, tablePosition: [0, 0] } }, 'TABLE_DISABLED')
  validateRejects('A: assembly table:false + tablePosition → TABLE_DISABLED', 'cad_part', { type: 'gear', process: 'assembly', params: { table: false, tablePosition: [10, 20] } }, 'TABLE_DISABLED')
  for (const bad of ['yes', 1, null]) {
    validateRejects(`A: remember=${JSON.stringify(bad)} → INVALID_REMEMBER`, 'cad_part', { type: 'gear', process: 'cutting', remember: bad }, 'INVALID_REMEMBER')
  }
  for (const bad of ['true', 1, null]) {
    validateRejects(`A: defaultProcess=${JSON.stringify(bad)} → INVALID_DEFAULT_PROCESS`, 'cad_part', { type: 'gear', defaultProcess: bad }, 'INVALID_DEFAULT_PROCESS')
  }
  for (const [label, bad] of [
    ['empty array', []],
    ['non-array string', 'A1'],
    ['empty item', ['A1', '']],
    ['whitespace-only item', ['A1', '   ']],
    ['non-string item', ['A1', 123]],
    ['501 items', Array.from({ length: 501 }, (_, index) => `H${index}`)],
    ['null', null],
    ['object', {}],
  ]) {
    validateRejects(`A: redrawHandles ${label} → INVALID_REDRAW_HANDLES`, 'cad_part', { type: 'gear', process: 'cutting', redrawHandles: bad, params: { module: 2, teeth: 20 } }, 'INVALID_REDRAW_HANDLES')
  }

  // Non-gear types reject every gear-only key (even false/null/empty-ish values).
  const gearOnlySamples = {
    process: 'cutting', mode: 'profile', rootStyle: 'none', remember: true,
    defaultProcess: true, redrawHandles: ['A1'],
  }
  for (const key of GEAR_ONLY_KEYS) {
    validateRejects(`A: shaft with gear-only ${key} → GEAR_ONLY_ARGUMENT`, 'cad_part', { type: 'shaft', [key]: gearOnlySamples[key] }, 'GEAR_ONLY_ARGUMENT')
  }
  validateRejects('A: nut with process:null still → GEAR_ONLY_ARGUMENT', 'cad_part', { type: 'nut', process: null }, 'GEAR_ONLY_ARGUMENT')
  validateRejects('A: bolt with remember:false still → GEAR_ONLY_ARGUMENT', 'cad_part', { type: 'bolt', remember: false }, 'GEAR_ONLY_ARGUMENT')

  // cad_workspace pure validation.
  validateRejects('A: workspace current + process → PROCESS_ONLY_BEGIN', 'cad_workspace', { action: 'current', process: 'cutting' }, 'PROCESS_ONLY_BEGIN')
  validateRejects('A: workspace list + process/note → PROCESS_ONLY_BEGIN', 'cad_workspace', { action: 'list', process: 'cutting', processNote: 'x' }, 'PROCESS_ONLY_BEGIN')
  validateRejects('A: workspace forget + process → PROCESS_ONLY_BEGIN', 'cad_workspace', { action: 'forget', process: 'cutting' }, 'PROCESS_ONLY_BEGIN')
  validateRejects('A: workspace current + note only → PROCESS_NOTE_REQUIRES_PROCESS', 'cad_workspace', { action: 'current', processNote: 'x' }, 'PROCESS_NOTE_REQUIRES_PROCESS')
  validateRejects('A: workspace forget + note only → PROCESS_NOTE_REQUIRES_PROCESS', 'cad_workspace', { action: 'forget', processNote: 'x' }, 'PROCESS_NOTE_REQUIRES_PROCESS')
  validateRejects('A: workspace begin + note without process → PROCESS_NOTE_REQUIRES_PROCESS', 'cad_workspace', { action: 'begin', task: 'T', processNote: 'x' }, 'PROCESS_NOTE_REQUIRES_PROCESS')
  validateRejects('A: workspace note whitespace only → INVALID_PROCESS_NOTE', 'cad_workspace', { action: 'begin', process: 'cutting', processNote: '   ' }, 'INVALID_PROCESS_NOTE')
  validateRejects('A: workspace note 201 chars → INVALID_PROCESS_NOTE', 'cad_workspace', { action: 'begin', process: 'cutting', processNote: 'x'.repeat(201) }, 'INVALID_PROCESS_NOTE')
  validateRejects('A: workspace note non-string → INVALID_PROCESS_NOTE', 'cad_workspace', { action: 'begin', process: 'cutting', processNote: 123 }, 'INVALID_PROCESS_NOTE')
  validateRejects('A: workspace begin process null → INVALID_PROCESS', 'cad_workspace', { action: 'begin', process: null }, 'INVALID_PROCESS')
  for (const bad of ['auto', 'laser', '', null, 42]) {
    const res = tryCall(() => internals.validateToolArgs('cad_workspace', { action: 'begin', task: 'T', process: bad }))
    if (!res.ok) {
      check(`A: workspace invalid process ${JSON.stringify(bad)} → INVALID_ARGUMENT/INVALID_PROCESS`, `${res.error?.code}/${res.error?.reason}`, 'INVALID_ARGUMENT/INVALID_PROCESS')
      checkTrue(`A: workspace invalid process ${JSON.stringify(bad)} lists all five families`, PROCESSES.every(name => String(res.error?.message).includes(name)))
    } else {
      report(false, `A: workspace invalid process ${JSON.stringify(bad)} rejected`, 'was accepted')
    }
  }

  // Rejected runTool calls must not spawn the worker, draw, create a backup dir or write state.
  const wsA1 = newWorkspace('A-fresh')
  clearLog()
  const runtimeRejects = [
    ['cad_part', { type: 'gear', process: 'auto', params: { module: 2, teeth: 20 } }, 'INVALID_PROCESS'],
    ['cad_part', { type: 'gear', process: 'machining', params: { table: false } }, 'TABLE_REQUIRED'],
    ['cad_part', { type: 'gear', process: 'additive', params: { table: false, tablePosition: [0, 0] } }, 'TABLE_DISABLED'],
    ['cad_part', { type: 'gear', process: 'cutting', params: { helixAngle: 15 } }, 'HAND_REQUIRED'],
    ['cad_part', { type: 'gear', params: { teeth: 20 }, remember: 'yes' }, 'INVALID_REMEMBER'],
    ['cad_part', { type: 'gear', defaultProcess: true, process: 'cutting' }, 'CONFLICTING_PROCESS_SIGNAL'],
    ['cad_part', { type: 'shaft', remember: true }, 'GEAR_ONLY_ARGUMENT'],
    ['cad_workspace', { action: 'current', process: 'cutting' }, 'PROCESS_ONLY_BEGIN'],
    ['cad_workspace', { action: 'begin', processNote: 'x' }, 'PROCESS_NOTE_REQUIRES_PROCESS'],
    ['cad_workspace', { action: 'begin', task: 'X', process: 'cutting', processNote: '   ' }, 'INVALID_PROCESS_NOTE'],
  ]
  for (const [name, args, reason] of runtimeRejects) {
    const res = await capture(run(wsA1, name, args))
    checkInvalid(`A: runTool ${name} ${JSON.stringify(args).slice(0, 90)}`, res, reason)
  }
  check('A: rejected calls produced zero worker requests', readLog().length, 0)
  check('A: rejected calls produced zero draws', drawCount(), 0)
  checkFalse('A: rejected calls left no CAD output root', existsSync(cadRoot(wsA1)))
  checkFalse('A: rejected calls left no state file', existsSync(stateFile(wsA1)))

  // Against an existing state, the same class of rejections must leave bytes/tree intact.
  const wsA2 = newWorkspace('A-existing')
  const beginA2 = await capture(run(wsA2, 'cad_workspace', { action: 'begin', task: 'A2', process: 'cutting' }))
  checkTrue('A: setup begin A2 succeeds', beginA2.ok)
  const bytesA2 = stateText(wsA2)
  const treeA2 = listTree(cadRoot(wsA2))
  clearLog()
  const existingRejects = [
    ['cad_part', { type: 'gear', process: 'laser', params: { module: 2, teeth: 20 } }, 'INVALID_PROCESS'],
    ['cad_part', { type: 'gear', process: 'cutting', params: { module: 2, teeth: 20, table: false } }, 'TABLE_REQUIRED'],
    ['cad_part', { type: 'gear', process: 'additive', params: { table: false, tablePosition: [0, 0] } }, 'TABLE_DISABLED'],
    ['cad_part', { type: 'gear', defaultProcess: true, mode: 'profile' }, 'CONFLICTING_PROCESS_SIGNAL'],
    ['cad_part', { type: 'gear', process: 'machining', params: { table: false, bogus: 1 } }, 'UNKNOWN_GEAR_PARAM'],
    ['cad_part', { type: 'gear', process: 'cutting', redrawHandles: [], params: { module: 2, teeth: 20 } }, 'INVALID_REDRAW_HANDLES'],
    ['cad_workspace', { action: 'current', process: 'cutting' }, 'PROCESS_ONLY_BEGIN'],
    ['cad_workspace', { action: 'begin', task: 'X', process: 'cutting', processNote: '   ' }, 'INVALID_PROCESS_NOTE'],
  ]
  for (const [name, args, reason] of existingRejects) {
    const res = await capture(run(wsA2, name, args))
    checkInvalid(`A: existing-state rejection ${name} ${JSON.stringify(args).slice(0, 86)}`, res, reason)
  }
  check('A: existing-state rejections produced zero worker requests', readLog().length, 0)
  check('A: existing-state rejections produced zero draws', drawCount(), 0)
  check('A: existing-state rejections left state bytes unchanged', stateText(wsA2), bytesA2)
  checkDeep('A: existing-state rejections left the task tree unchanged', listTree(cadRoot(wsA2)), treeA2)
  checkFalse('A: existing-state rejections created no backup dir', existsSync(path.join(cadRoot(wsA2), 'A2', '中间', '备份')))
  checkFalse('A: existing-state rejections created no task X dir', existsSync(path.join(cadRoot(wsA2), 'X')))

  // -------------------------------------------------------------------------
  // B. AC-F01: PROCESS_UNSPECIFIED payload, defaultProcess, default remember/inherit
  // -------------------------------------------------------------------------
  console.log('\n# B. AC-F01 PROCESS_UNSPECIFIED and defaultProcess')
  const wsB = newWorkspace('B')
  internals.resetGearDefaultObservationsForTest()
  clearLog()
  let resB = await capture(run(wsB, 'cad_part', { type: 'gear', params: { module: 2, teeth: 20 } }))
  check('B: no signal → error code PROCESS_UNSPECIFIED', resB.ok ? 'NO_ERROR' : resB.error?.code, 'PROCESS_UNSPECIFIED')
  const errorB = resB.ok ? null : resB.error
  const detailsB = errorB?.details
  check('B: details.code PROCESS_UNSPECIFIED', detailsB?.code, 'PROCESS_UNSPECIFIED')
  checkTrue('B: details.message is a non-empty explanation', typeof detailsB?.message === 'string' && detailsB.message.length > 10)
  const optionsB = Array.isArray(detailsB?.options) ? detailsB.options : []
  check('B: payload options length 5', optionsB.length, 5)
  checkDeep('B: option processes in frozen order', optionsB.map(option => option?.process), PROCESSES)
  const optionDefaults = {
    machining: ['simplified', 'none'],
    cutting: ['profile', 'fillet'],
    additive: ['profile', 'fillet'],
    assembly: ['simplified', 'none'],
    reference: ['profile', 'trochoid'],
  }
  for (const process of PROCESSES) {
    const option = optionsB.find(item => item?.process === process)
    const [mode, rootStyle] = optionDefaults[process]
    checkTrue(`B: option ${process} has label/mode/rootStyle/effect`, Boolean(option)
      && typeof option.label === 'string' && option.label.trim().length > 0
      && option.mode === mode && option.rootStyle === rootStyle
      && typeof option.effect === 'string' && option.effect.length > 10)
    checkTrue(`B: option ${process} effect states the drawing consequence`, typeof option?.effect === 'string'
      && (['machining', 'assembly'].includes(process) ? /简化画法|三圆/.test(option.effect) : /真实齿形|齿廓/.test(option.effect)))
  }
  checkTrue('B: fallback explains defaultProcess:true only after explicit user consent', typeof detailsB?.fallback === 'string'
    && detailsB.fallback.includes('defaultProcess:true')
    && /仅当用户明确同意/.test(detailsB.fallback)
    && detailsB.fallback.includes('machining') && detailsB.fallback.includes('simplified') && detailsB.fallback.includes('none'))
  checkTrue('B: nextStep is a non-empty string', typeof detailsB?.nextStep === 'string' && detailsB.nextStep.length > 10)
  check('B: message is [PROCESS_UNSPECIFIED] + JSON(payload)', errorB?.message, `[PROCESS_UNSPECIFIED] ${JSON.stringify(detailsB)}`)
  checkTrue('B: message starts with [PROCESS_UNSPECIFIED] ', String(errorB?.message ?? '').startsWith('[PROCESS_UNSPECIFIED] '))
  checkTrue('B: error.details is the same payload serialized in message', isDeepStrictEqual(JSON.parse(String(errorB?.message ?? '').slice('[PROCESS_UNSPECIFIED] '.length)), errorB?.details))
  check('B: unspecified produced zero draws', drawCount(), 0)
  check('B: unspecified produced zero worker requests', readLog().length, 0)
  checkFalse('B: unspecified created no CAD output root', existsSync(cadRoot(wsB)))
  checkFalse('B: unspecified created no state file', existsSync(stateFile(wsB)))

  // G3: defaultProcess:true alone succeeds once the current task owns a saved
  // deliverable (R7); it records a real part but does not write the task default.
  const beginB0 = await capture(run(wsB, 'cad_workspace', { action: 'begin', task: 'T-BASE' }))
  checkTrue('B: setup begin T-BASE succeeds', beginB0.ok)
  const targetB0 = prepareTarget(wsB)
  clearLog()
  resB = await capture(run(wsB, 'cad_part', { type: 'gear', defaultProcess: true, params: { module: 2, teeth: 20 } }))
  checkTrue('B: defaultProcess:true succeeds', resB.ok)
  const defB = resB.value
  const defaultEcho = processEcho('machining', 'default', 'simplified', 'none')
  checkDeep('B: defaultProcess echo is machining/simplified/none, source default, not inherited', defB?.process, defaultEcho)
  check('B: defaultProcess top-level mode', defB?.mode, 'simplified')
  check('B: defaultProcess top-level rootStyle', defB?.rootStyle, 'none')
  checkFalse('B: defaultProcess echo has no setAt (not inherited)', defB?.process != null && Object.hasOwn(defB.process, 'setAt'))
  checkTrue('B: defaultProcess warnings include [PROCESS_DEFAULT_USED]', hasWarning(defB, 'PROCESS_DEFAULT_USED'))
  checkTrue('B: defaultProcess warnings include [ACCURACY_GRADE_MISSING]', hasWarning(defB, 'ACCURACY_GRADE_MISSING'))
  checkTrue('B: defaultProcess meta.warningCodes includes PROCESS_DEFAULT_USED', warningCodes(defB).includes('PROCESS_DEFAULT_USED'))
  checkDeep('B: defaultProcess warning order is PROCESS_DEFAULT_USED then ACCURACY_GRADE_MISSING', warningCodes(defB), ['PROCESS_DEFAULT_USED', 'ACCURACY_GRADE_MISSING'])
  checkFalse('B: defaultProcess meta.warningCodes has no PROCESS_MODE_OVERRIDE', warningCodes(defB).includes('PROCESS_MODE_OVERRIDE'))
  checkFalse('B: defaultProcess meta.warningCodes has no ROOT_STYLE_NONE', warningCodes(defB).includes('ROOT_STYLE_NONE'))
  check('B: defaultProcess draw count 1', drawCount(), 1)
  checkTrue('B: defaultProcess handles length matches created entities (>0)', Array.isArray(defB?.handles) && defB.handles.length === defB?.entities && defB?.entities > 0)
  checkNewPathResult('B: defaultProcess', defB)
  checkNewPathRequestLog('B: defaultProcess', defB)
  const stateB1 = readState(wsB)
  check('B: defaultProcess success leaves T-BASE current', stateB1?.current, 'T-BASE')
  check('B: defaultProcess without remember writes no task process', stateB1?.tasks?.[stateB1?.current]?.process, undefined)
  const partsB1 = partsOf(wsB, targetB0.task, targetB0.key)
  check('B: defaultProcess writes one real G3 parts record', partsB1.length, 1)
  check('B: recorded part process/source/mode/rootStyle', `${partsB1[0]?.process}/${partsB1[0]?.source}/${partsB1[0]?.mode}/${partsB1[0]?.rootStyle}`, 'machining/default/simplified/none')
  check('B: recorded part id matches result partId', partsB1[0]?.id, defB?.partId)
  check('B: record key is the 交付/ POSIX key', defB?.record?.key, targetB0.key)
  checkDeep('B: recorded geometry handles match geometryHandles', partsB1[0]?.handles, defB?.geometryHandles)
  check('B: recorded annotationHandles include the table handle', partsB1[0]?.annotationHandles?.includes(defB?.meta?.tableHandle), true)
  checkTrue('B: state JSON after defaultProcess has a parts array', /"parts"\s*:/.test(stateText(wsB) ?? ''))

  // defaultProcess:true conflicts with ANY explicit signal (process/mode/rootStyle).
  const beginDefault = await capture(run(wsB, 'cad_workspace', { action: 'begin', task: 'T-DEFAULT' }))
  checkTrue('B: begin T-DEFAULT succeeds', beginDefault.ok)
  const targetBDefault = prepareTarget(wsB)
  const bytesBeforeConflicts = stateText(wsB)
  clearLog()
  for (const [label, extra] of [
    ['process', { process: 'cutting' }],
    ['mode', { mode: 'simplified' }],
    ['rootStyle', { rootStyle: 'none' }],
    ['process+mode+rootStyle', { process: 'machining', mode: 'simplified', rootStyle: 'none' }],
  ]) {
    const res = await capture(run(wsB, 'cad_part', { type: 'gear', defaultProcess: true, ...extra, params: { module: 2, teeth: 20 } }))
    checkInvalid(`B: defaultProcess:true + ${label}`, res, 'CONFLICTING_PROCESS_SIGNAL')
  }
  check('B: conflicts produced zero draws', drawCount(), 0)
  check('B: conflicts produced zero worker requests', readLog().length, 0)
  check('B: conflicts left state bytes and default unchanged', stateText(wsB), bytesBeforeConflicts)

  // defaultProcess:true + remember:true writes {machining, default, setAt} only after success.
  clearLog()
  resB = await capture(run(wsB, 'cad_part', { type: 'gear', defaultProcess: true, remember: true, params: { module: 2, teeth: 20 } }))
  checkTrue('B: defaultProcess:true + remember:true succeeds', resB.ok)
  checkDeep('B: defaultProcess+remember echo is still default/machining/simplified/none', resB.value?.process, defaultEcho)
  checkTrue('B: defaultProcess+remember warns PROCESS_DEFAULT_USED', hasWarning(resB.value, 'PROCESS_DEFAULT_USED'))
  checkTrue('B: defaultProcess+remember meta.warningCodes includes PROCESS_DEFAULT_USED', warningCodes(resB.value).includes('PROCESS_DEFAULT_USED'))
  check('B: defaultProcess+remember draw count 1', drawCount(), 1)
  const stateB2 = readState(wsB)
  const taskB2 = stateB2?.tasks?.['T-DEFAULT']
  check('B: remember stored value machining', taskB2?.process?.value, 'machining')
  check('B: remember stored source default', taskB2?.process?.source, 'default')
  checkTrue('B: remember stored setAt is ISO', isIso(taskB2?.process?.setAt))
  checkDeep('B: remember stored only value/source/setAt (no note)', Object.keys(taskB2?.process ?? {}).sort(), ['value', 'source', 'setAt'].sort())
  check('B: remember updatedAt equals setAt', taskB2?.updatedAt, taskB2?.process?.setAt)
  const partsB2 = partsOf(wsB, targetBDefault.task, targetBDefault.key)
  check('B: remember success also writes one G3 parts record', partsB2.length, 1)
  check('B: remember part process/source/mode/rootStyle', `${partsB2[0]?.process}/${partsB2[0]?.source}/${partsB2[0]?.mode}/${partsB2[0]?.rootStyle}`, 'machining/default/simplified/none')
  check('B: remember part id matches result partId', partsB2[0]?.id, resB.value?.partId)
  check('B: remember part at equals task.process setAt (same transaction)', partsB2[0]?.at, taskB2?.process?.setAt)
  check('B: single active part exposes drawings[key].process', drawingEntry(wsB, targetBDefault.task, targetBDefault.key)?.process?.partId, resB.value?.partId)
  checkTrue('B: state after remember has a parts array', /"parts"\s*:/.test(JSON.stringify(stateB2 ?? {})))
  const storedSetAt = taskB2?.process?.setAt

  // The next call without any signal inherits the stored default and warns once per call.
  clearLog()
  resB = await capture(run(wsB, 'cad_part', { type: 'gear', params: { module: 2, teeth: 20 } }))
  checkTrue('B: next no-signal call inherits the remembered default', resB.ok)
  checkDeep('B: inherited default echo', resB.value?.process, processEcho('machining', 'default', 'simplified', 'none', { inherited: true, setAt: storedSetAt }))
  checkTrue('B: inherited default warnings include [PROCESS_DEFAULT_USED]', hasWarning(resB.value, 'PROCESS_DEFAULT_USED'))
  checkTrue('B: inherited default meta.warningCodes includes PROCESS_DEFAULT_USED', warningCodes(resB.value).includes('PROCESS_DEFAULT_USED'))
  checkFalse('B: inherited default has no PROCESS_CHANGED_ELSEWHERE', warningCodes(resB.value).includes('PROCESS_CHANGED_ELSEWHERE'))
  check('B: inherited default draw count 1', drawCount(), 1)
  const stateAfterInherit = readState(wsB)
  check('B: inherited success appends a second part', partsOf(wsB, targetBDefault.task, targetBDefault.key).length, 2)
  check('B: inherited success keeps the stored task.process object', JSON.stringify(stateAfterInherit?.tasks?.['T-DEFAULT']?.process), JSON.stringify(taskB2?.process))
  check('B: multi-part drawing drops the single-active process summary', drawingEntry(wsB, targetBDefault.task, targetBDefault.key)?.process, undefined)

  // defaultProcess:false is equivalent to omitted (F-01) → still inherits the task default.
  clearLog()
  resB = await capture(run(wsB, 'cad_part', { type: 'gear', defaultProcess: false, params: { module: 2, teeth: 20 } }))
  checkTrue('B: defaultProcess:false behaves as omitted and succeeds', resB.ok)
  check('B: defaultProcess:false inherits', resB.value?.process?.inherited, true)
  check('B: defaultProcess:false inherits source default', resB.value?.process?.source, 'default')
  check('B: defaultProcess:false echoes stored setAt', resB.value?.process?.setAt, storedSetAt)
  check('B: defaultProcess:false draw count 1', drawCount(), 1)
  check('B: defaultProcess:false success appends a third part', partsOf(wsB, targetBDefault.task, targetBDefault.key).length, 3)
  check('B: defaultProcess:false keeps the stored task.process object', JSON.stringify(readState(wsB)?.tasks?.['T-DEFAULT']?.process), JSON.stringify(taskB2?.process))

  // -------------------------------------------------------------------------
  // C. AC-F02: mode-only
  // -------------------------------------------------------------------------
  console.log('\n# C. AC-F02 mode-only')
  const wsC = newWorkspace('C')
  clearLog()
  const beginC = await capture(run(wsC, 'cad_workspace', { action: 'begin', task: 'T', process: 'cutting' }))
  checkTrue('C: begin T with cutting succeeds', beginC.ok)
  const stateC0 = readState(wsC)
  const taskC0 = stateC0?.tasks?.T
  check('C: state current T', stateC0?.current, 'T')
  check('C: task default value cutting', taskC0?.process?.value, 'cutting')
  check('C: task default source user', taskC0?.process?.source, 'user')
  checkTrue('C: task default setAt ISO', isIso(taskC0?.process?.setAt))
  const cuttingSetAt = taskC0?.process?.setAt
  const cuttingDefaultJson = JSON.stringify(taskC0?.process)
  const targetC = prepareTarget(wsC)

  clearLog()
  let resC = await capture(run(wsC, 'cad_part', { type: 'gear', mode: 'simplified', params: { module: 2, teeth: 20 } }))
  checkTrue('C: mode-only simplified succeeds under a cutting task default', resC.ok)
  checkDeep('C: mode-only simplified echo (null process/source, explicit mode, none root)', resC.value?.process,
    processEcho(null, null, 'simplified', 'none', { modeSource: 'explicit', rootStyleSource: 'mode-default' }))
  check('C: mode-only simplified top-level mode', resC.value?.mode, 'simplified')
  check('C: mode-only simplified top-level rootStyle', resC.value?.rootStyle, 'none')
  for (const code of ['PROCESS_MODE_OVERRIDE', 'ROOT_STYLE_NONE', 'PROCESS_DEFAULT_USED']) {
    checkFalse(`C: mode-only simplified has no ${code} warning text`, hasWarning(resC.value, code))
    checkFalse(`C: mode-only simplified meta.warningCodes has no ${code}`, warningCodes(resC.value).includes(code))
  }
  check('C: mode-only simplified draw count 1', drawCount(), 1)
  checkNewPathResult('C: mode-only simplified', resC.value)
  checkNewPathRequestLog('C: mode-only simplified', resC.value)
  const afterModeOnly = readState(wsC)?.tasks?.T
  check('C: task default still cutting after mode-only', afterModeOnly?.process?.value, 'cutting')
  check('C: task default setAt unchanged after mode-only', afterModeOnly?.process?.setAt, cuttingSetAt)
  check('C: task default source still user after mode-only', afterModeOnly?.process?.source, 'user')
  check('C: mode-only success writes a real parts record', partsOf(wsC, targetC.task, targetC.key).length, 1)
  check('C: mode-only part process/source are null', `${partsOf(wsC, targetC.task, targetC.key)[0]?.process}/${partsOf(wsC, targetC.task, targetC.key)[0]?.source}`, 'null/null')
  check('C: mode-only part modeSource explicit', partsOf(wsC, targetC.task, targetC.key)[0]?.modeSource, 'explicit')
  check('C: mode-only part mode/rootStyle simplified/none', `${partsOf(wsC, targetC.task, targetC.key)[0]?.mode}/${partsOf(wsC, targetC.task, targetC.key)[0]?.rootStyle}`, 'simplified/none')
  check('C: mode-only part id matches result partId', partsOf(wsC, targetC.task, targetC.key)[0]?.id, resC.value?.partId)
  check('C: mode-only single-active drawing.process summary omitted', drawingEntry(wsC, targetC.task, targetC.key)?.process, undefined)
  check('C: mode-only keeps the task default object intact', JSON.stringify(afterModeOnly?.process), cuttingDefaultJson)

  // mode-only profile derives rootStyle fillet
  clearLog()
  resC = await capture(run(wsC, 'cad_part', { type: 'gear', mode: 'profile', params: { module: 2, teeth: 20 } }))
  checkTrue('C: mode-only profile succeeds', resC.ok)
  checkDeep('C: mode-only profile default rootStyle fillet', resC.value?.process,
    processEcho(null, null, 'profile', 'fillet', { modeSource: 'explicit', rootStyleSource: 'mode-default' }))
  check('C: mode-only profile top-level rootStyle', resC.value?.rootStyle, 'fillet')
  for (const code of ['PROCESS_MODE_OVERRIDE', 'ROOT_STYLE_NONE', 'PROCESS_DEFAULT_USED']) {
    checkFalse(`C: mode-only profile has no ${code} code`, warningCodes(resC.value).includes(code))
  }
  check('C: mode-only profile draw count 1', drawCount(), 1)
  checkNewPathResult('C: mode-only profile', resC.value)
  checkNewPathRequestLog('C: mode-only profile', resC.value)
  check('C: mode-only profile appends a second part', partsOf(wsC, targetC.task, targetC.key).length, 2)
  check('C: mode-only profile keeps the task default object intact', JSON.stringify(readState(wsC)?.tasks?.T?.process), cuttingDefaultJson)
  check('C: mode-only profile still omits single-active summary', drawingEntry(wsC, targetC.task, targetC.key)?.process, undefined)
  check('C: task default remains cutting after mode-only profile', readState(wsC)?.tasks?.T?.process?.value, 'cutting')

  // mode-only + remember:true → REMEMBER_REQUIRES_PROCESS, zero draw, default unchanged
  clearLog()
  const bytesBeforeModeReject = stateText(wsC)
  for (const mode of ['simplified', 'profile']) {
    const res = await capture(run(wsC, 'cad_part', { type: 'gear', mode, remember: true, params: { module: 2, teeth: 20 } }))
    checkInvalid(`C: mode-only ${mode} + remember:true`, res, 'REMEMBER_REQUIRES_PROCESS')
  }
  check('C: mode-only+remember produced zero draws', drawCount(), 0)
  check('C: mode-only+remember produced zero worker requests', readLog().length, 0)
  check('C: mode-only+remember left state bytes unchanged', stateText(wsC), bytesBeforeModeReject)
  check('C: task default cutting intact after rejected remember', readState(wsC)?.tasks?.T?.process?.value, 'cutting')

  // mode-only profile with every explicit rootStyle is legal and emits neither matrix warning.
  for (const rootStyle of ROOT_STYLES) {
    clearLog()
    const res = await capture(run(wsC, 'cad_part', { type: 'gear', mode: 'profile', rootStyle, params: { module: 2, teeth: 20 } }))
    checkTrue(`C: mode-only profile rootStyle=${rootStyle} succeeds`, res.ok)
    checkDeep(`C: mode-only profile rootStyle=${rootStyle} echo`, res.value?.process,
      processEcho(null, null, 'profile', rootStyle, { modeSource: 'explicit', rootStyleSource: 'explicit' }))
    checkFalse(`C: mode-only profile rootStyle=${rootStyle} has no PROCESS_MODE_OVERRIDE`, warningCodes(res.value).includes('PROCESS_MODE_OVERRIDE'))
    checkFalse(`C: mode-only profile rootStyle=${rootStyle} has no ROOT_STYLE_NONE`, warningCodes(res.value).includes('ROOT_STYLE_NONE'))
    check('C: mode-only profile explicit rootStyle draw count 1', drawCount(), 1)
    checkNewPathResult(`C: mode-only profile rootStyle=${rootStyle}`, res.value)
    checkNewPathRequestLog(`C: mode-only profile rootStyle=${rootStyle}`, res.value)
    check(`C: mode-only profile rootStyle=${rootStyle} appends one part`, partsOf(wsC, targetC.task, targetC.key).length, 3 + ROOT_STYLES.indexOf(rootStyle))
    check(`C: mode-only profile rootStyle=${rootStyle} keeps the task default intact`, JSON.stringify(readState(wsC)?.tasks?.T?.process), cuttingDefaultJson)
  }
  // mode-only simplified with explicit rootStyle none is legal (explicit both mode and rootStyle).
  clearLog()
  resC = await capture(run(wsC, 'cad_part', { type: 'gear', mode: 'simplified', rootStyle: 'none', params: { module: 2, teeth: 20 } }))
  checkTrue('C: mode-only simplified + explicit rootStyle none succeeds', resC.ok)
  checkDeep('C: mode-only simplified explicit none echo', resC.value?.process,
    processEcho(null, null, 'simplified', 'none', { modeSource: 'explicit', rootStyleSource: 'explicit' }))
  check('C: mode-only simplified explicit none draw count 1', drawCount(), 1)
  checkNewPathResult('C: mode-only simplified explicit none', resC.value)
  checkNewPathRequestLog('C: mode-only simplified explicit none', resC.value)
  check('C: six accepted mode-only calls appended six parts', partsOf(wsC, targetC.task, targetC.key).length, 6)
  check('C: mode-only successes never rewrite the task default object', JSON.stringify(readState(wsC)?.tasks?.T?.process), cuttingDefaultJson)

  // -------------------------------------------------------------------------
  // D. Explicit process sources, warnings, representative rejects + 30-cell grid
  // -------------------------------------------------------------------------
  console.log('\n# D. explicit process, matrix and sources')
  const wsD = newWorkspace('D')
  const beginD = await capture(run(wsD, 'cad_workspace', { action: 'begin', task: 'D' }))
  checkTrue('D: begin D without a process default succeeds', beginD.ok)
  check('D: task D starts without a process default', readState(wsD)?.tasks?.D?.process, undefined)
  const targetD = prepareTarget(wsD)

  async function explicitCase(label, args, expected, warningCode) {
    clearLog()
    const beforeParts = partsOf(wsD, targetD.task, targetD.key).length
    const res = await capture(run(wsD, 'cad_part', { type: 'gear', ...args, params: { module: 2, teeth: 20 } }))
    const prefix = `D: ${label}`
    checkTrue(`${prefix} succeeds`, res.ok)
    const value = res.value
    checkDeep(`${prefix} process echo`, value?.process, expected)
    check(`${prefix} top-level mode`, value?.mode, expected.mode)
    check(`${prefix} top-level rootStyle`, value?.rootStyle, expected.rootStyle)
    checkTrue(`${prefix} warning text is ${warningCode ?? 'none'}`, warningCode
      ? hasWarning(value, warningCode)
      : !hasWarning(value, 'PROCESS_MODE_OVERRIDE') && !hasWarning(value, 'ROOT_STYLE_NONE'))
    const codes = warningCodes(value)
    const matrixCodes = codes.filter(code => code === 'PROCESS_MODE_OVERRIDE' || code === 'ROOT_STYLE_NONE').sort().join('|')
    check(`${prefix} meta.warningCodes matrix codes`, matrixCodes, warningCode ? warningCode : '')
    checkFalse(`${prefix} has no PROCESS_DEFAULT_USED`, codes.includes('PROCESS_DEFAULT_USED'))
    if (expected.value === 'machining') {
      checkTrue(`${prefix} also discloses ACCURACY_GRADE_MISSING`, codes.includes('ACCURACY_GRADE_MISSING') && hasWarning(value, 'ACCURACY_GRADE_MISSING'))
    } else {
      checkFalse(`${prefix} has no ACCURACY_GRADE_MISSING`, codes.includes('ACCURACY_GRADE_MISSING'))
    }
    check(`${prefix} draw count 1`, drawCount(), 1)
    checkTrue(`${prefix} handles length matches entities (>0)`, Array.isArray(value?.handles) && value.handles.length === value.entities && value.entities > 0)
    checkNewPathResult(prefix, value)
    checkNewPathRequestLog(prefix, value)
    const afterParts = partsOf(wsD, targetD.task, targetD.key)
    check(`${prefix} appends exactly one parts record`, afterParts.length, beforeParts + 1)
    const recorded = afterParts[afterParts.length - 1]
    check(`${prefix} recorded id equals result partId`, recorded?.id, value?.partId)
    check(`${prefix} recorded process/source/mode/rootStyle`, `${recorded?.process}/${recorded?.source}/${recorded?.mode}/${recorded?.rootStyle}`, `${expected.value}/user/${expected.mode}/${expected.rootStyle}`)
    check(`${prefix} recorded paramsHash equals result`, recorded?.paramsHash, value?.paramsHash)
    checkDeep(`${prefix} recorded handles equal geometryHandles`, recorded?.handles, value?.geometryHandles)
    check(`${prefix} explicit success never implicitly remembers a task default`, readState(wsD)?.tasks?.D?.process, undefined)
    check('D: explicit process echo never carries setAt', value?.process != null && Object.hasOwn(value.process, 'setAt'), false)
    return value
  }
  async function rejectCaseD(label, args, reason) {
    clearLog()
    const before = stateText(wsD)
    const res = await capture(run(wsD, 'cad_part', { type: 'gear', ...args, params: { module: 2, teeth: 20 } }))
    checkInvalid(`D: ${label}`, res, reason)
    check(`D: ${label} zero draw`, drawCount(), 0)
    check(`D: ${label} zero worker requests`, readLog().length, 0)
    check(`D: ${label} state bytes unchanged`, stateText(wsD), before)
    return res
  }

  // explicit process: trimmed/lowercased, source user, defaults derived, not inherited
  await explicitCase('process "  CUTTING  " normalized', { process: '  CUTTING  ' },
    processEcho('cutting', 'user', 'profile', 'fillet'))
  await explicitCase('modeSource/rootStyleSource when both explicit', { process: 'cutting', mode: 'profile', rootStyle: 'trochoid' },
    processEcho('cutting', 'user', 'profile', 'trochoid', { modeSource: 'explicit', rootStyleSource: 'explicit' }))
  // explicit mode + explicit process omitted rootStyle: modeSource explicit, rootStyle
  // defaults to the chosen PROCESS's default (F-03/G1.4 ruling; schema §2's mode-first
  // pseudocode is superseded for this cell). For cutting profile that is still fillet.
  await explicitCase('cutting + explicit mode profile (rootStyle omitted)', { process: 'cutting', mode: 'profile' },
    processEcho('cutting', 'user', 'profile', 'fillet', { modeSource: 'explicit', rootStyleSource: 'process-default' }))
  // explicit process omitted mode + explicit rootStyle: modeSource derived, rootStyleSource explicit
  await explicitCase('cutting + explicit rootStyle none (mode omitted) warns ROOT_STYLE_NONE', { process: 'cutting', rootStyle: 'none' },
    processEcho('cutting', 'user', 'profile', 'none', { modeSource: 'process-default', rootStyleSource: 'explicit' }), 'ROOT_STYLE_NONE')
  await explicitCase('machining + explicit mode profile (rootStyle omitted) warns PROCESS_MODE_OVERRIDE', { process: 'machining', mode: 'profile' },
    processEcho('machining', 'user', 'profile', 'none', { modeSource: 'explicit', rootStyleSource: 'process-default' }), 'PROCESS_MODE_OVERRIDE')
  await explicitCase('reference + explicit mode profile (rootStyle omitted) defaults to trochoid', { process: 'reference', mode: 'profile' },
    processEcho('reference', 'user', 'profile', 'trochoid', { modeSource: 'explicit', rootStyleSource: 'process-default' }))
  await explicitCase('machining + profile + explicit rootStyle fillet warns PROCESS_MODE_OVERRIDE', { process: 'machining', mode: 'profile', rootStyle: 'fillet' },
    processEcho('machining', 'user', 'profile', 'fillet', { modeSource: 'explicit', rootStyleSource: 'explicit' }), 'PROCESS_MODE_OVERRIDE')
  await explicitCase('cutting + profile + explicit rootStyle none warns ROOT_STYLE_NONE', { process: 'cutting', mode: 'profile', rootStyle: 'none' },
    processEcho('cutting', 'user', 'profile', 'none', { modeSource: 'explicit', rootStyleSource: 'explicit' }), 'ROOT_STYLE_NONE')
  await explicitCase('additive defaults profile/fillet without matrix warning', { process: 'additive' },
    processEcho('additive', 'user', 'profile', 'fillet'))
  await explicitCase('assembly defaults simplified/none without matrix warning', { process: 'assembly' },
    processEcho('assembly', 'user', 'simplified', 'none'))
  await explicitCase('reference defaults profile/trochoid without matrix warning', { process: 'reference' },
    processEcho('reference', 'user', 'profile', 'trochoid'))
  await explicitCase('reference + explicit rootStyle none is legal without ROOT_STYLE_NONE', { process: 'reference', rootStyle: 'none' },
    processEcho('reference', 'user', 'profile', 'none', { rootStyleSource: 'explicit' }))
  await explicitCase('machining defaults simplified/none without matrix warning', { process: 'machining' },
    processEcho('machining', 'user', 'simplified', 'none'))

  // representative rejects (all before any draw)
  await rejectCaseD('cutting + simplified → PROCESS_MODE_INCOMPATIBLE', { process: 'cutting', mode: 'simplified' }, 'PROCESS_MODE_INCOMPATIBLE')
  await rejectCaseD('cutting + simplified + fillet prioritizes PROCESS_MODE_INCOMPATIBLE', { process: 'cutting', mode: 'simplified', rootStyle: 'fillet' }, 'PROCESS_MODE_INCOMPATIBLE')
  await rejectCaseD('additive + simplified → PROCESS_MODE_INCOMPATIBLE', { process: 'additive', mode: 'simplified' }, 'PROCESS_MODE_INCOMPATIBLE')
  await rejectCaseD('reference + simplified → PROCESS_MODE_INCOMPATIBLE', { process: 'reference', mode: 'simplified' }, 'PROCESS_MODE_INCOMPATIBLE')
  await rejectCaseD('assembly + profile → PROCESS_MODE_INCOMPATIBLE', { process: 'assembly', mode: 'profile' }, 'PROCESS_MODE_INCOMPATIBLE')
  await rejectCaseD('assembly + profile + fillet → PROCESS_MODE_INCOMPATIBLE', { process: 'assembly', mode: 'profile', rootStyle: 'fillet' }, 'PROCESS_MODE_INCOMPATIBLE')
  await rejectCaseD('machining + simplified + fillet → ROOT_STYLE_NOT_APPLICABLE', { process: 'machining', mode: 'simplified', rootStyle: 'fillet' }, 'ROOT_STYLE_NOT_APPLICABLE')
  await rejectCaseD('machining + simplified + trochoid → ROOT_STYLE_NOT_APPLICABLE', { process: 'machining', mode: 'simplified', rootStyle: 'trochoid' }, 'ROOT_STYLE_NOT_APPLICABLE')
  await rejectCaseD('machining + derived simplified + explicit fillet → ROOT_STYLE_NOT_APPLICABLE', { process: 'machining', rootStyle: 'fillet' }, 'ROOT_STYLE_NOT_APPLICABLE')
  await rejectCaseD('assembly + simplified + fillet → ROOT_STYLE_NOT_APPLICABLE', { process: 'assembly', mode: 'simplified', rootStyle: 'fillet' }, 'ROOT_STYLE_NOT_APPLICABLE')
  await rejectCaseD('assembly + derived simplified + explicit trochoid → ROOT_STYLE_NOT_APPLICABLE', { process: 'assembly', rootStyle: 'trochoid' }, 'ROOT_STYLE_NOT_APPLICABLE')
  await rejectCaseD('mode-only simplified + fillet → ROOT_STYLE_NOT_APPLICABLE', { mode: 'simplified', rootStyle: 'fillet' }, 'ROOT_STYLE_NOT_APPLICABLE')
  await rejectCaseD('mode-only simplified + trochoid → ROOT_STYLE_NOT_APPLICABLE', { mode: 'simplified', rootStyle: 'trochoid' }, 'ROOT_STYLE_NOT_APPLICABLE')
  check('D: representative rejects wrote no task process default', readState(wsD)?.tasks?.D?.process, undefined)

  // Full 30-cell host smoke: 5 processes × 2 modes × 3 rootStyles via runTool.
  let gridAllowed = 0
  let gridRejected = 0
  for (const process of PROCESSES) {
    for (const mode of MODES) {
      for (const rootStyle of ROOT_STYLES) {
        let rejectReason = null
        let expectedWarning = null
        if (!['machining', 'assembly'].includes(process) && mode === 'simplified') rejectReason = 'PROCESS_MODE_INCOMPATIBLE'
        else if (process === 'assembly' && mode === 'profile') rejectReason = 'PROCESS_MODE_INCOMPATIBLE'
        else if (mode === 'simplified' && rootStyle !== 'none') rejectReason = 'ROOT_STYLE_NOT_APPLICABLE'
        else if (process === 'machining' && mode === 'profile') expectedWarning = 'PROCESS_MODE_OVERRIDE'
        else if (process === 'cutting' && mode === 'profile' && rootStyle === 'none') expectedWarning = 'ROOT_STYLE_NONE'
        const label = `${process}/${mode}/${rootStyle}`
        if (rejectReason) {
          gridRejected += 1
          clearLog()
          const before = stateText(wsD)
          const res = await capture(run(wsD, 'cad_part', { type: 'gear', process, mode, rootStyle, params: { module: 2, teeth: 20 } }))
          checkInvalid(`D: grid ${label} rejected`, res, rejectReason)
          check(`D: grid ${label} zero draw`, drawCount(), 0)
          check(`D: grid ${label} zero worker requests`, readLog().length, 0)
          check(`D: grid ${label} state unchanged`, stateText(wsD), before)
        } else {
          gridAllowed += 1
          await explicitCase(`grid ${label}`, { process, mode, rootStyle },
            processEcho(process, 'user', mode, rootStyle, { modeSource: 'explicit', rootStyleSource: 'explicit' }), expectedWarning)
        }
      }
    }
  }
  check('D: 30-cell grid smoke covered 14 allowed cells', gridAllowed, 14)
  check('D: 30-cell grid smoke covered 16 rejected cells', gridRejected, 16)
  check('D: grid left task D without an implicit default', readState(wsD)?.tasks?.D?.process, undefined)
  check('D: 13 explicit + 14 grid successes appended 27 parts', partsOf(wsD, targetD.task, targetD.key).length, 27)

  // -------------------------------------------------------------------------
  // E. Task inheritance, switch, re-begin, cross-window change, deleted state
  // -------------------------------------------------------------------------
  console.log('\n# E. task inheritance, switch, cross-window and state reset')
  const wsE = newWorkspace('E')
  const rootE = cadRoot(wsE)
  internals.resetGearDefaultObservationsForTest()
  const beginE1 = await capture(run(wsE, 'cad_workspace', { action: 'begin', task: 'T1', process: 'cutting', processNote: '  线切割 割缝0.2  ' }))
  checkTrue('E: begin T1 cutting+note succeeds', beginE1.ok)
  check('E: begin T1 note in response is trimmed', beginE1.value?.process?.note, '线切割 割缝0.2')
  const stateE1 = readState(wsE)
  const taskE1 = stateE1?.tasks?.T1
  check('E: T1 process stored cutting', taskE1?.process?.value, 'cutting')
  check('E: T1 process note stored trimmed', taskE1?.process?.note, '线切割 割缝0.2')
  check('E: T1 process source user', taskE1?.process?.source, 'user')
  checkTrue('E: T1 setAt ISO', isIso(taskE1?.process?.setAt))
  const e1SetAt = taskE1?.process?.setAt
  const e1ProcessJson = JSON.stringify(taskE1?.process)
  const targetE1 = prepareTarget(wsE)

  clearLog()
  let resE = await capture(run(wsE, 'cad_part', { type: 'gear', params: { module: 2, teeth: 20 } }))
  checkTrue('E: no-signal cad_part inherits T1 cutting', resE.ok)
  checkDeep('E: inherited cutting echo (source task, inherited true, setAt echoed)', resE.value?.process,
    processEcho('cutting', 'task', 'profile', 'fillet', { inherited: true, setAt: e1SetAt }))
  checkFalse('E: inherited cutting has no PROCESS_DEFAULT_USED', warningCodes(resE.value).includes('PROCESS_DEFAULT_USED'))
  checkFalse('E: inherited cutting has no PROCESS_CHANGED_ELSEWHERE', warningCodes(resE.value).includes('PROCESS_CHANGED_ELSEWHERE'))
  check('E: inherited cutting draw count 1', drawCount(), 1)
  checkNewPathResult('E: inherited cutting', resE.value)
  checkNewPathRequestLog('E: inherited cutting', resE.value)
  const partsE1 = partsOf(wsE, targetE1.task, targetE1.key)
  check('E: inherited cutting appends a real parts record', partsE1.length, 1)
  check('E: inherited part process/source/mode/rootStyle', `${partsE1[0]?.process}/${partsE1[0]?.source}/${partsE1[0]?.mode}/${partsE1[0]?.rootStyle}`, 'cutting/task/profile/fillet')
  check('E: inherited part id matches result partId', partsE1[0]?.id, resE.value?.partId)
  checkDeep('E: inherited part handles match geometryHandles', partsE1[0]?.handles, resE.value?.geometryHandles)
  check('E: inherited single-active summary partId', drawingEntry(wsE, targetE1.task, targetE1.key)?.process?.partId, resE.value?.partId)
  check('E: inherited cutting keeps the stored task.process object', JSON.stringify(readState(wsE)?.tasks?.T1?.process), e1ProcessJson)

  // New task without process must NOT inherit the old task's default.
  const beginE2 = await capture(run(wsE, 'cad_workspace', { action: 'begin', task: 'T2' }))
  checkTrue('E: begin new task T2 without process succeeds', beginE2.ok)
  const stateE2 = readState(wsE)
  check('E: current is now T2', stateE2?.current, 'T2')
  check('E: new task T2 has no process default', stateE2?.tasks?.T2?.process, undefined)
  check('E: T1 default still cutting after switching to T2', stateE2?.tasks?.T1?.process?.value, 'cutting')
  clearLog()
  const bytesE2 = stateText(wsE)
  resE = await capture(run(wsE, 'cad_part', { type: 'gear', params: { module: 2, teeth: 20 } }))
  check('E: cad_part in new task T2 without a default → PROCESS_UNSPECIFIED', resE.ok ? 'NO_ERROR' : resE.error?.code, 'PROCESS_UNSPECIFIED')
  check('E: switch-task failure produced zero draws', drawCount(), 0)
  check('E: switch-task failure produced zero worker requests', readLog().length, 0)
  check('E: switch-task failure left state bytes unchanged', stateText(wsE), bytesE2)
  checkTrue('E: switch-task failure error.details has 5 options', Array.isArray(resE.error?.details?.options) && resE.error.details.options.length === 5)

  // Seed a valid part record in T1, then re-begin T1 without process: process/note/drawings survive.
  const storedE = tryCall(() => internals.appendDrawingPart(rootE, {
    task: 'T1', key: '交付/gear-01.dwg', part: gearPart({ id: 'e-part-1', handles: ['E1'], annotationHandles: ['E2'], process: 'cutting', source: 'task', mode: 'profile', rootStyle: 'fillet', modeSource: 'process-default' }),
  }))
  checkTrue('E: appendDrawingPart seeds T1 drawings', storedE.ok)
  const beginE3 = await capture(run(wsE, 'cad_workspace', { action: 'begin', task: 'T1' }))
  checkTrue('E: re-begin T1 without process succeeds', beginE3.ok)
  const stateE3 = readState(wsE)
  const taskE3 = stateE3?.tasks?.T1
  check('E: re-begin T1 makes it current again', stateE3?.current, 'T1')
  check('E: re-begin T1 created false', beginE3.value?.created, false)
  check('E: re-begin T1 keeps process value cutting', taskE3?.process?.value, 'cutting')
  check('E: re-begin T1 keeps process setAt', taskE3?.process?.setAt, e1SetAt)
  check('E: re-begin T1 keeps process note', taskE3?.process?.note, '线切割 割缝0.2')
  check('E: re-begin T1 keeps drawings part id', taskE3?.drawings?.['交付/gear-01.dwg']?.parts?.[0]?.id, 'e-part-1')
  check('E: re-begin T1 keeps createdAt', taskE3?.createdAt, taskE1?.createdAt)
  check('E: re-begin T1 response echoes process', beginE3.value?.process?.value, 'cutting')
  check('E: re-begin T1 response echoes stored setAt', beginE3.value?.process?.setAt, e1SetAt)

  // Another inherited call establishes the local window's last-seen default setAt.
  clearLog()
  resE = await capture(run(wsE, 'cad_part', { type: 'gear', params: { module: 2, teeth: 20 } }))
  checkTrue('E: inherited call before the other window succeeds', resE.ok)
  check('E: pre-cross-window value cutting', resE.value?.process?.value, 'cutting')
  check('E: pre-cross-window source task', resE.value?.process?.source, 'task')
  check('E: pre-cross-window setAt echoed', resE.value?.process?.setAt, e1SetAt)
  check('E: pre-cross-window draw count 1', drawCount(), 1)
  check('E: pre-cross-window success appends a second part', partsOf(wsE, targetE1.task, targetE1.key).length, 2)
  check('E: pre-cross-window success keeps the stored task.process object', JSON.stringify(readState(wsE)?.tasks?.T1?.process), e1ProcessJson)

  // Simulate another window writing the task default directly (bypasses this process's observation cache).
  const newerSetAt = new Date(Date.parse(e1SetAt) + 60000).toISOString()
  const txE = tryCall(() => internals.withWorkspaceTransaction(rootE, (state) => {
    state.tasks.T1.process = { value: 'additive', source: 'user', setAt: newerSetAt }
    state.tasks.T1.updatedAt = newerSetAt
    state.current = 'T1'
    return true
  }))
  checkTrue('E: other-window state transaction succeeds', txE.ok && txE.value === true)
  clearLog()
  resE = await capture(run(wsE, 'cad_part', { type: 'gear', params: { module: 2, teeth: 20 } }))
  checkTrue('E: next inherited call after the other-window change succeeds', resE.ok)
  checkDeep('E: adopts the other window additive default (source task, inherited, newer setAt)', resE.value?.process,
    processEcho('additive', 'task', 'profile', 'fillet', { inherited: true, setAt: newerSetAt }))
  checkTrue('E: PROCESS_CHANGED_ELSEWHERE warning text present', hasWarning(resE.value, 'PROCESS_CHANGED_ELSEWHERE'))
  checkTrue('E: meta.warningCodes includes PROCESS_CHANGED_ELSEWHERE', warningCodes(resE.value).includes('PROCESS_CHANGED_ELSEWHERE'))
  check('E: cross-window call draw count 1', drawCount(), 1)
  checkNewPathResult('E: cross-window inherited', resE.value)
  checkNewPathRequestLog('E: cross-window inherited', resE.value)
  check('E: cross-window success appends a third part', partsOf(wsE, targetE1.task, targetE1.key).length, 3)
  check('E: cross-window part process/source/mode/rootStyle', `${partsOf(wsE, targetE1.task, targetE1.key)[2]?.process}/${partsOf(wsE, targetE1.task, targetE1.key)[2]?.source}/${partsOf(wsE, targetE1.task, targetE1.key)[2]?.mode}/${partsOf(wsE, targetE1.task, targetE1.key)[2]?.rootStyle}`, 'additive/task/profile/fillet')

  // The same window now knows the new setAt: the warning must not repeat.
  clearLog()
  resE = await capture(run(wsE, 'cad_part', { type: 'gear', params: { module: 2, teeth: 20 } }))
  checkTrue('E: second inherited call after other-window change succeeds', resE.ok)
  checkFalse('E: second call no PROCESS_CHANGED_ELSEWHERE warning text', hasWarning(resE.value, 'PROCESS_CHANGED_ELSEWHERE'))
  checkFalse('E: second call meta.warningCodes has no PROCESS_CHANGED_ELSEWHERE', warningCodes(resE.value).includes('PROCESS_CHANGED_ELSEWHERE'))
  check('E: second call still additive', resE.value?.process?.value, 'additive')
  check('E: second call still inherited', resE.value?.process?.inherited, true)
  check('E: second call still echoes newer setAt', resE.value?.process?.setAt, newerSetAt)
  check('E: second call draw count 1', drawCount(), 1)
  check('E: second inherited success appends a fourth part', partsOf(wsE, targetE1.task, targetE1.key).length, 4)
  check('E: multi-part drawing drops single-active process summary', drawingEntry(wsE, targetE1.task, targetE1.key)?.process, undefined)

  // Deleted state file → no signal → PROCESS_UNSPECIFIED, not a silent default; no file recreated.
  rmSync(stateFile(wsE), { force: true })
  clearLog()
  resE = await capture(run(wsE, 'cad_part', { type: 'gear', params: { module: 2, teeth: 20 } }))
  check('E: after deleting state, no-signal call → PROCESS_UNSPECIFIED', resE.ok ? 'NO_ERROR' : resE.error?.code, 'PROCESS_UNSPECIFIED')
  check('E: deleted-state failure produced zero draws', drawCount(), 0)
  check('E: deleted-state failure produced zero worker requests', readLog().length, 0)
  checkFalse('E: deleted-state failure did not recreate the state file', existsSync(stateFile(wsE)))
  const beginE4 = await capture(run(wsE, 'cad_workspace', { action: 'begin', task: 'T3', process: 'cutting' }))
  checkTrue('E: cad_workspace begin works normally after state deletion', beginE4.ok)
  const stateE4 = readState(wsE)
  check('E: rebuilt state current T3', stateE4?.current, 'T3')
  checkDeep('E: rebuilt state only has T3', Object.keys(stateE4?.tasks ?? {}), ['T3'])
  check('E: rebuilt T3 process cutting', stateE4?.tasks?.T3?.process?.value, 'cutting')
  check('E: rebuilt T3 process source user', stateE4?.tasks?.T3?.process?.source, 'user')
  const targetE3 = prepareTarget(wsE)
  clearLog()
  resE = await capture(run(wsE, 'cad_part', { type: 'gear', params: { module: 2, teeth: 20 } }))
  checkTrue('E: after rebuilding, no-signal call inherits T3 cutting', resE.ok)
  check('E: rebuilt inheritance value cutting', resE.value?.process?.value, 'cutting')
  check('E: rebuilt inheritance source task (never a fabricated default)', resE.value?.process?.source, 'task')
  check('E: rebuilt inheritance inherited true', resE.value?.process?.inherited, true)
  checkFalse('E: rebuilt inheritance has no PROCESS_DEFAULT_USED', warningCodes(resE.value).includes('PROCESS_DEFAULT_USED'))
  check('E: rebuilt inheritance draw count 1', drawCount(), 1)
  checkNewPathResult('E: rebuilt inheritance', resE.value)
  checkNewPathRequestLog('E: rebuilt inheritance', resE.value)
  check('E: rebuilt inheritance records one part under rebuilt T3', partsOf(wsE, targetE3.task, targetE3.key).length, 1)

  // -------------------------------------------------------------------------
  // F. Legacy env escape hatch + redrawHandles gate + invalid redraw inputs
  // -------------------------------------------------------------------------
  console.log('\n# F. legacy env, redrawHandles gate and invalid redraw inputs')
  const wsF = newWorkspace('F')
  internals.resetGearDefaultObservationsForTest()
  process.env.DSH_AUTO_CAD_GEAR_PROCESS = 'legacy'
  try {
    const beginF = await capture(run(wsF, 'cad_workspace', { action: 'begin', task: 'L' }))
    checkTrue('F: begin L without a process default succeeds', beginF.ok)
    const targetF = prepareTarget(wsF)

    // legacy exact + old invocation with no new signal → old path, warning, no process echo, no record.
    clearLog()
    const bytesFLegacy = stateText(wsF)
    let resF = await capture(run(wsF, 'cad_part', { type: 'gear', params: { module: 2, teeth: 20 } }))
    checkTrue('F: legacy old-style gear call succeeds', resF.ok)
    const legacyValue = resF.value
    checkTrue('F: legacy warnings contain [LEGACY_GEAR_BEHAVIOR]', hasWarning(legacyValue, 'LEGACY_GEAR_BEHAVIOR'))
    checkFalse('F: legacy result has no process key', legacyValue != null && Object.hasOwn(legacyValue, 'process'))
    checkFalse('F: legacy result has no mode key', legacyValue != null && Object.hasOwn(legacyValue, 'mode'))
    checkFalse('F: legacy result has no rootStyle key', legacyValue != null && Object.hasOwn(legacyValue, 'rootStyle'))
    check('F: legacy result has no meta.warningCodes', legacyValue?.meta?.warningCodes, undefined)
    check('F: legacy draw count 1', drawCount(), 1)
    const stateFLegacy = readState(wsF)
    check('F: legacy writes no task process', stateFLegacy?.tasks?.L?.process, undefined)
    check('F: legacy writes no drawings/parts record', stateFLegacy?.tasks?.L?.drawings, undefined)
    check('F: legacy leaves state bytes unchanged', stateText(wsF), bytesFLegacy)

    // G3: z>100 old-builder disclosure (raw no-teeth warning text) belongs to legacy only.
    clearLog()
    const bytesFOldOver = stateText(wsF)
    const oldOverF = await capture(run(wsF, 'cad_part', { type: 'gear', params: { module: 2, teeth: 110 } }))
    checkTrue('F: legacy z=110 old-style succeeds', oldOverF.ok)
    checkTrue('F: legacy z=110 keeps the old no-teeth warning text', warningTexts(oldOverF.value).some(text => /100/.test(String(text)) && /齿形/.test(String(text))))
    checkFalse('F: legacy z=110 has no coded TEETH_NOT_DRAWN (that was G1 transition mapping)', hasWarning(oldOverF.value, 'TEETH_NOT_DRAWN'))
    check('F: legacy z=110 draw count 1', drawCount(), 1)
    check('F: legacy z=110 leaves state bytes unchanged', stateText(wsF), bytesFOldOver)
    check('F: legacy z=110 appends no parts record', partsOf(wsF, targetF.task, targetF.key).length, 0)

    // legacy env + explicit process (or mode) → new logic, no legacy warning.
    clearLog()
    resF = await capture(run(wsF, 'cad_part', { type: 'gear', process: 'machining', params: { module: 2, teeth: 20 } }))
    checkTrue('F: legacy env + explicit process succeeds via new logic', resF.ok)
    check('F: explicit process in legacy env → value machining', resF.value?.process?.value, 'machining')
    check('F: explicit process in legacy env → source user', resF.value?.process?.source, 'user')
    check('F: explicit process in legacy env → inherited false', resF.value?.process?.inherited, false)
    checkFalse('F: explicit process in legacy env has no LEGACY warning', hasWarning(resF.value, 'LEGACY_GEAR_BEHAVIOR'))
    checkTrue('F: explicit process in legacy env has new meta.warningCodes array', Array.isArray(resF.value?.meta?.warningCodes))
    check('F: explicit process in legacy env draw count 1', drawCount(), 1)
    checkNewPathResult('F: explicit process in legacy env', resF.value)
    checkNewPathRequestLog('F: explicit process in legacy env', resF.value)
    const explicitPartsF = partsOf(wsF, targetF.task, targetF.key)
    check('F: explicit process in legacy env appends one real part', explicitPartsF.length, 1)
    check('F: explicit part process/source/mode/rootStyle', `${explicitPartsF[0]?.process}/${explicitPartsF[0]?.source}/${explicitPartsF[0]?.mode}/${explicitPartsF[0]?.rootStyle}`, 'machining/user/simplified/none')
    check('F: explicit process in legacy env does not write a task default', readState(wsF)?.tasks?.L?.process, undefined)
    checkTrue('F: explicit machining without accuracyGrade discloses ACCURACY_GRADE_MISSING', hasWarning(resF.value, 'ACCURACY_GRADE_MISSING'))
    clearLog()
    resF = await capture(run(wsF, 'cad_part', { type: 'gear', mode: 'simplified', params: { module: 2, teeth: 20 } }))
    checkTrue('F: legacy env + mode-only succeeds via new logic', resF.ok)
    check('F: mode-only in legacy env → process null', resF.value?.process?.value, null)
    check('F: mode-only in legacy env → source null', resF.value?.process?.source, null)
    check('F: mode-only in legacy env → modeSource explicit', resF.value?.process?.modeSource, 'explicit')
    checkFalse('F: mode-only in legacy env has no LEGACY warning', hasWarning(resF.value, 'LEGACY_GEAR_BEHAVIOR'))
    check('F: mode-only in legacy env draw count 1', drawCount(), 1)
    checkNewPathResult('F: mode-only in legacy env', resF.value)
    checkNewPathRequestLog('F: mode-only in legacy env', resF.value)
    const partsAfterModeOnlyF = partsOf(wsF, targetF.task, targetF.key)
    check('F: mode-only in legacy env appends a second part', partsAfterModeOnlyF.length, 2)
    check('F: mode-only part in legacy env is null-process mode-only', `${partsAfterModeOnlyF[1]?.process}/${partsAfterModeOnlyF[1]?.source}/${partsAfterModeOnlyF[1]?.modeSource}`, 'null/null/explicit')
    check('F: mode-only in legacy env leaves the drawing summary omitted', drawingEntry(wsF, targetF.task, targetF.key)?.process, undefined)
    check('F: mode-only in legacy env still writes no task default', readState(wsF)?.tasks?.L?.process, undefined)

    // legacy + remember without process → REMEMBER_REQUIRES_PROCESS, zero worker.
    clearLog()
    const bytesFRemember = stateText(wsF)
    resF = await capture(run(wsF, 'cad_part', { type: 'gear', remember: true, params: { module: 2, teeth: 20 } }))
    checkInvalid('F: legacy + remember:true without process', resF, 'REMEMBER_REQUIRES_PROCESS')
    check('F: legacy+remember zero draw', drawCount(), 0)
    check('F: legacy+remember zero worker requests', readLog().length, 0)
    check('F: legacy+remember state bytes unchanged', stateText(wsF), bytesFRemember)

    // legacy + redrawHandles without process → new path, no default → PROCESS_UNSPECIFIED (not legacy, not redraw).
    clearLog()
    resF = await capture(run(wsF, 'cad_part', { type: 'gear', redrawHandles: ['2A1'], params: { module: 2, teeth: 20 } }))
    check('F: legacy + redrawHandles without process → PROCESS_UNSPECIFIED', resF.ok ? 'NO_ERROR' : resF.error?.code, 'PROCESS_UNSPECIFIED')
    check('F: legacy+redraw without process zero draw', drawCount(), 0)
    check('F: legacy+redraw without process zero worker requests', readLog().length, 0)
    check('F: legacy+redraw without process state unchanged', stateText(wsF), bytesFRemember)

    // Non-exact env values are ignored → new path (no default → PROCESS_UNSPECIFIED).
    for (const value of ['LEGACY', 'legacy ', '1', 'true']) {
      process.env.DSH_AUTO_CAD_GEAR_PROCESS = value
      clearLog()
      resF = await capture(run(wsF, 'cad_part', { type: 'gear', params: { module: 2, teeth: 20 } }))
      check(`F: env value ${JSON.stringify(value)} is ignored → PROCESS_UNSPECIFIED`, resF.ok ? 'NO_ERROR' : resF.error?.code, 'PROCESS_UNSPECIFIED')
      check(`F: env value ${JSON.stringify(value)} zero draw`, drawCount(), 0)
      check(`F: env value ${JSON.stringify(value)} state unchanged`, stateText(wsF), bytesFRemember)
    }

    // Exact legacy + explicit process + valid redrawHandles → new logic; G4.4 target
    // lookup finds no matching part for 2A1, then the read-only fallback query reports
    // it missing → REDRAW_UNAVAILABLE with zero draw/backup/state change (only the
    // read-only fingerprint + query worker calls happen).
    process.env.DSH_AUTO_CAD_GEAR_PROCESS = 'legacy'
    clearLog()
    resF = await capture(run(wsF, 'cad_part', { type: 'gear', process: 'cutting', redrawHandles: ['2A1'], params: { module: 2, teeth: 20 } }))
    checkThrows('F: valid redrawHandles + explicit process throws (unlocatable → REDRAW_UNAVAILABLE)', resF)
    check('F: valid redrawHandles error.code REDRAW_UNAVAILABLE', resF.error?.code, 'REDRAW_UNAVAILABLE')
    checkTrue('F: REDRAW_UNAVAILABLE message has the code prefix', String(resF.error?.message ?? '').startsWith('[REDRAW_UNAVAILABLE]'))
    checkIncludes('F: REDRAW_UNAVAILABLE gives the manual-delete hint', String(resF.error?.message ?? ''), '请手动删除旧图元后重新调用 cad_part 生成')
    check('F: REDRAW_UNAVAILABLE zero draw', drawCount(), 0)
    checkDeep('F: REDRAW_UNAVAILABLE only read-only fingerprint+query', readLog().map(e => e.op), ['fingerprint', 'query'])
    check('F: REDRAW_UNAVAILABLE state unchanged', stateText(wsF), bytesFRemember)

    // Without legacy, normalized handles (trim/lower/dedupe) still reach the G4.4 gate.
    delete process.env.DSH_AUTO_CAD_GEAR_PROCESS
    clearLog()
    resF = await capture(run(wsF, 'cad_part', { type: 'gear', process: 'cutting', redrawHandles: [' 2a1 ', '2A1', '3B2'], params: { module: 2, teeth: 20 } }))
    check('F: normalized valid redrawHandles in normal env → REDRAW_UNAVAILABLE', resF.ok ? 'NO_ERROR' : resF.error?.code, 'REDRAW_UNAVAILABLE')
    check('F: normalized redrawHandles zero draw', drawCount(), 0)
    checkDeep('F: normalized redraw query handles are uppercase/deduped', readLog().find(e => e.op === 'query')?.args?.handles, ['2A1', '3B2'])
    check('F: normalized redrawHandles state unchanged', stateText(wsF), bytesFRemember)
    clearLog()
    resF = await capture(run(wsF, 'cad_part', { type: 'gear', process: 'cutting', redrawHandles: Array.from({ length: 500 }, (_, index) => `H${index}`), params: { module: 2, teeth: 20 } }))
    check('F: 500 valid redrawHandles passes schema and → REDRAW_UNAVAILABLE', resF.ok ? 'NO_ERROR' : resF.error?.code, 'REDRAW_UNAVAILABLE')
    check('F: 500 valid redrawHandles zero draw', drawCount(), 0)
    check('F: 500 valid redrawHandles are sent as one read-only bbox query chunk', readLog().find(e => e.op === 'query')?.args?.handles?.length, 500)

    // Invalid redrawHandles shapes → INVALID_ARGUMENT INVALID_REDRAW_HANDLES at the host entry, zero worker.
    clearLog()
    const beforeBadRedraw = stateText(wsF)
    const badRedrawCases = [
      ['empty array', []], ['non-array string', 'A1'], ['non-array null', null], ['non-array object', {}],
      ['contains empty item', ['A1', '']], ['contains whitespace item', ['A1', '   ']], ['non-string item', [123]],
      ['501 items', Array.from({ length: 501 }, (_, index) => `H${index}`)],
    ]
    for (const [label, bad] of badRedrawCases) {
      resF = await capture(run(wsF, 'cad_part', { type: 'gear', process: 'cutting', redrawHandles: bad, params: { module: 2, teeth: 20 } }))
      checkInvalid(`F: redrawHandles ${label}`, resF, 'INVALID_REDRAW_HANDLES')
    }
    check('F: invalid redrawHandles zero draw', drawCount(), 0)
    check('F: invalid redrawHandles zero worker requests', readLog().length, 0)
    check('F: invalid redrawHandles state unchanged', stateText(wsF), beforeBadRedraw)
  } finally {
    delete process.env.DSH_AUTO_CAD_GEAR_PROCESS
  }

  // -------------------------------------------------------------------------
  // G. remember atomicity + successful writeback after failure
  // -------------------------------------------------------------------------
  console.log('\n# G. remember atomicity with injected worker failures')
  const wsG = newWorkspace('G')
  const beginG = await capture(run(wsG, 'cad_workspace', { action: 'begin', task: 'G' }))
  checkTrue('G: begin G succeeds', beginG.ok)
  const targetG = prepareTarget(wsG)

  // (1) Worker returns ok:false at draw time → cad_part throws, no default/record written.
  writeFileSync(failMarker, 'fail', 'utf8')
  let resG
  try {
    clearLog()
    const bytesG0 = stateText(wsG)
    resG = await capture(run(wsG, 'cad_part', { type: 'gear', process: 'cutting', remember: true, params: { module: 2, teeth: 20 } }))
    checkThrows('G: worker draw ok:false makes cad_part throw', resG)
    checkTrue('G: worker draw failure message is surfaced', /simulated G1 draw failure/.test(String(resG.error?.message ?? '')))
    check('G: worker draw failure reached the fake worker draw once', drawCount(), 1)
    check('G: failed draw invokes no cleanup edit (no created handles returned)', readLog().filter(entry => entry.op === 'edit').length, 0)
    check('G: failed draw never reaches bom_table', readLog().filter(entry => entry.op === 'bom_table').length, 0)
    const stateGFail = readState(wsG)
    check('G: failed draw leaves no task process default', stateGFail?.tasks?.G?.process, undefined)
    check('G: failed draw leaves no drawings/parts record', stateGFail?.tasks?.G?.drawings, undefined)
    check('G: failed draw leaves state bytes unchanged', stateText(wsG), bytesG0)
    checkFalse('G: failed draw state JSON has no parts', /"parts"\s*:/.test(stateText(wsG) ?? ''))
  } finally {
    rmSync(failMarker, { force: true })
  }

  // (2) Clear failure, same call succeeds and writes back the task default.
  clearLog()
  resG = await capture(run(wsG, 'cad_part', { type: 'gear', process: 'cutting', remember: true, params: { module: 2, teeth: 20 } }))
  checkTrue('G: retry after cleared worker failure succeeds', resG.ok)
  checkDeep('G: cutting+remember echo', resG.value?.process,
    processEcho('cutting', 'user', 'profile', 'fillet'))
  check('G: cutting+remember draw count 1', drawCount(), 1)
  checkNewPathResult('G: cutting+remember retry', resG.value)
  checkNewPathRequestLog('G: cutting+remember retry', resG.value)
  let stateG = readState(wsG)
  let processG = stateG?.tasks?.G?.process
  check('G: remember writes task default value cutting', processG?.value, 'cutting')
  check('G: remember writes task default source user', processG?.source, 'user')
  checkTrue('G: remember writes task default ISO setAt', isIso(processG?.setAt))
  check('G: remember writes no note', processG?.note, undefined)
  check('G: remember updates task updatedAt to setAt', stateG?.tasks?.G?.updatedAt, processG?.setAt)
  const partsG1 = partsOf(wsG, targetG.task, targetG.key)
  check('G: cutting+remember success writes one real parts record', partsG1.length, 1)
  check('G: cutting remember part process/source/mode/rootStyle', `${partsG1[0]?.process}/${partsG1[0]?.source}/${partsG1[0]?.mode}/${partsG1[0]?.rootStyle}`, 'cutting/user/profile/fillet')
  check('G: cutting remember part id matches result partId', partsG1[0]?.id, resG.value?.partId)
  check('G: cutting remember part at equals process setAt', partsG1[0]?.at, processG?.setAt)
  check('G: cutting remember single-active summary matches result', drawingEntry(wsG, targetG.task, targetG.key)?.process?.partId, resG.value?.partId)
  const cuttingRememberedSetAt = processG?.setAt

  // (3) G3 R9: draw ok:true with failed entities is a hard failure now, not an
  // ok:true warning result. It deletes the handles it did create, appends no
  // record and never commits remember; a later success may still write it.
  writeFileSync(failMarker, 'failed', 'utf8')
  let stateGFailedEntities
  try {
    clearLog()
    const bytesG1 = stateText(wsG)
    const processBeforeG1 = JSON.stringify(readState(wsG)?.tasks?.G?.process)
    const partsBeforeG1 = partsOf(wsG, targetG.task, targetG.key).length
    resG = await capture(run(wsG, 'cad_part', { type: 'gear', process: 'additive', remember: true, params: { module: 2, teeth: 20 } }))
    checkThrows('G: draw ok:true with failed entities now throws (no partial-success result)', resG)
    check('G: failed-entities error code GEOMETRY_CREATE_FAILED', resG.error?.code, 'GEOMETRY_CREATE_FAILED')
    checkTrue('G: failed-entities message starts with [GEOMETRY_CREATE_FAILED] ', String(resG.error?.message ?? '').startsWith('[GEOMETRY_CREATE_FAILED] '))
    check('G: failed entities draw count 1', drawCount(), 1)
    const failedEdits = readLog().filter(entry => entry.op === 'edit')
    const failedTables = readLog().filter(entry => entry.op === 'bom_table')
    check('G: failed entities invoke cleanup edit once', failedEdits.length, 1)
    check('G: cleanup edit deletes every reported created handle', failedEdits[0]?.args?.handles?.length, (drawRequests()[0]?.args?.entities?.length ?? 0) - 1)
    check('G: cleanup edit handles are the created handles', (failedEdits[0]?.args?.handles ?? []).every(handle => /^G1D\d+H\d+$/.test(handle)), true)
    check('G: cleanup edit action is delete', failedEdits[0]?.args?.action, 'delete')
    checkFalse('G: cleanup edit carries no backupDir', failedEdits[0]?.args != null && Object.hasOwn(failedEdits[0].args, 'backupDir'))
    check('G: failed-entities call never reaches bom_table', failedTables.length, 0)
    stateGFailedEntities = readState(wsG)
    check('G: failed entities do not overwrite task default value', stateGFailedEntities?.tasks?.G?.process?.value, 'cutting')
    check('G: failed entities keep task default setAt', stateGFailedEntities?.tasks?.G?.process?.setAt, cuttingRememberedSetAt)
    check('G: failed entities keep the full default object', JSON.stringify(stateGFailedEntities?.tasks?.G?.process), processBeforeG1)
    check('G: failed entities leave state bytes unchanged', stateText(wsG), bytesG1)
    check('G: failed entities append no parts record', partsOf(wsG, targetG.task, targetG.key).length, partsBeforeG1)
  } finally {
    rmSync(failMarker, { force: true })
  }

  // (4) Clear failure, additive+remember succeeds and replaces the default; then inherit it.
  clearLog()
  resG = await capture(run(wsG, 'cad_part', { type: 'gear', process: 'additive', remember: true, params: { module: 2, teeth: 20 } }))
  checkTrue('G: additive+remember retry after failed entities succeeds', resG.ok)
  check('G: additive+remember retry draw count 1', drawCount(), 1)
  checkNewPathResult('G: additive+remember retry', resG.value)
  checkNewPathRequestLog('G: additive+remember retry', resG.value)
  stateG = readState(wsG)
  processG = stateG?.tasks?.G?.process
  check('G: successful retry writes task default value additive', processG?.value, 'additive')
  check('G: successful retry writes source user', processG?.source, 'user')
  checkTrue('G: successful retry setAt is ISO and not older than previous', isIso(processG?.setAt) && Date.parse(processG.setAt) >= Date.parse(cuttingRememberedSetAt))
  const partsG2 = partsOf(wsG, targetG.task, targetG.key)
  check('G: successful retry appends a second parts record', partsG2.length, 2)
  check('G: additive retry part process/source/mode/rootStyle', `${partsG2[1]?.process}/${partsG2[1]?.source}/${partsG2[1]?.mode}/${partsG2[1]?.rootStyle}`, 'additive/user/profile/fillet')
  check('G: additive retry part id matches result partId', partsG2[1]?.id, resG.value?.partId)
  check('G: additive retry part at equals new process setAt', partsG2[1]?.at, processG?.setAt)
  check('G: additive retry keeps the earlier part intact', partsG2[0]?.id, partsG1[0]?.id)
  check('G: multi-part drawing drops the single-active process summary', drawingEntry(wsG, targetG.task, targetG.key)?.process, undefined)
  clearLog()
  resG = await capture(run(wsG, 'cad_part', { type: 'gear', params: { module: 2, teeth: 20 } }))
  checkTrue('G: no-signal call after additive remember inherits', resG.ok)
  check('G: inherited additive value', resG.value?.process?.value, 'additive')
  check('G: inherited stored user default echoes source task', resG.value?.process?.source, 'task')
  check('G: inherited additive inherited true', resG.value?.process?.inherited, true)
  check('G: inherited additive echoes stored setAt', resG.value?.process?.setAt, processG?.setAt)
  check('G: inherited additive draw count 1', drawCount(), 1)
  checkNewPathResult('G: inherited additive', resG.value)
  checkNewPathRequestLog('G: inherited additive', resG.value)
  const partsG3 = partsOf(wsG, targetG.task, targetG.key)
  check('G: inherited additive success appends a third part', partsG3.length, 3)
  check('G: inherited additive part process/source/mode/rootStyle', `${partsG3[2]?.process}/${partsG3[2]?.source}/${partsG3[2]?.mode}/${partsG3[2]?.rootStyle}`, 'additive/task/profile/fillet')
  check('G: inherited additive keeps the stored task.process object', JSON.stringify(readState(wsG)?.tasks?.G?.process), JSON.stringify(processG))

  // -------------------------------------------------------------------------
  // H. cad_status: workspace.process / gearDrawings + read-only guarantees
  // -------------------------------------------------------------------------
  console.log('\n# H. cad_status workspace process and gearDrawings')
  const wsH = newWorkspace('H')
  const rootH = cadRoot(wsH)
  clearLog()
  let resH = await capture(run(wsH, 'cad_status', {}))
  checkTrue('H: cad_status on empty workspace succeeds', resH.ok)
  checkTrue('H: empty workspace cad_status is connected (fake status)', resH.value?.connected === true)
  check('H: empty workspace current null', resH.value?.workspace?.current, null)
  check('H: empty workspace process null', resH.value?.workspace?.process, null)
  check('H: empty workspace gearDrawings 0', resH.value?.workspace?.gearDrawings, 0)
  checkFalse('H: empty cad_status created no CAD output root', existsSync(rootH))
  checkFalse('H: empty cad_status created no state file', existsSync(stateFile(wsH)))

  // Disconnected return path (status op fails inside the worker): still null/0, no state created.
  writeFileSync(statusFailMarker, '1', 'utf8')
  try {
    clearLog()
    resH = await capture(run(wsH, 'cad_status', {}))
    checkTrue('H: disconnected cad_status returns a result', resH.ok)
    check('H: disconnected connected=false', resH.value?.connected, false)
    check('H: disconnected workspace.current null', resH.value?.workspace?.current, null)
    check('H: disconnected workspace.process null', resH.value?.workspace?.process, null)
    check('H: disconnected workspace.gearDrawings 0', resH.value?.workspace?.gearDrawings, 0)
    checkFalse('H: disconnected cad_status created no state file', existsSync(stateFile(wsH)))
  } finally {
    rmSync(statusFailMarker, { force: true })
  }

  // Create two tasks; only the current task's gear drawings count.
  const beginHOther = await capture(run(wsH, 'cad_workspace', { action: 'begin', task: 'OtherTask', process: 'reference', processNote: '其他任务' }))
  checkTrue('H: begin OtherTask succeeds', beginHOther.ok)
  const beginHStatus = await capture(run(wsH, 'cad_workspace', { action: 'begin', task: 'StatusTask', process: 'cutting', processNote: '线切割备注' }))
  checkTrue('H: begin StatusTask cutting+note succeeds', beginHStatus.ok)
  const hSeed = tryCall(() => internals.appendDrawingPart(rootH, {
    task: 'OtherTask', key: '交付/other-gear.dwg',
    part: gearPart({ id: 'h-other', handles: ['O1'], annotationHandles: ['O2'], process: 'reference', source: 'user', mode: 'profile', rootStyle: 'trochoid', modeSource: 'process-default' }),
  }))
  const hSeed1 = tryCall(() => internals.appendDrawingPart(rootH, {
    task: 'StatusTask', key: '交付/gear-1.dwg',
    part: gearPart({ id: 'h-mode-only', handles: ['M1'], annotationHandles: ['M2'], process: null, source: null, mode: 'simplified', rootStyle: 'none', modeSource: 'explicit' }),
  }))
  const hSeed2 = tryCall(() => internals.appendDrawingPart(rootH, {
    task: 'StatusTask', key: '交付/gear-2.dwg',
    part: gearPart({ id: 'h-gear-2', handles: ['N1'], annotationHandles: ['N2'], process: 'cutting', source: 'task', mode: 'profile', rootStyle: 'fillet', modeSource: 'process-default' }),
  }))
  checkTrue('H: seeded OtherTask gear drawing', hSeed.ok)
  checkTrue('H: seeded StatusTask mode-only gear drawing', hSeed1.ok)
  checkTrue('H: seeded StatusTask second gear drawing', hSeed2.ok)
  check('H: mode-only seeded record keeps process null', readState(wsH)?.tasks?.StatusTask?.drawings?.['交付/gear-1.dwg']?.parts?.[0]?.process, null)
  const distractorTx = tryCall(() => internals.withWorkspaceTransaction(rootH, (state) => {
    const drawings = state.tasks.StatusTask.drawings
    drawings['交付/non-gear.dwg'] = { parts: [{ id: 'non-gear-part', type: 'shaft', handles: ['S1'] }] }
    drawings['交付/empty.dwg'] = { parts: [] }
    return true
  }))
  checkTrue('H: mixed non-gear/empty drawings seeded', distractorTx.ok)
  const bytesBeforeStatus = stateText(wsH)
  const treeBeforeStatus = listTree(rootH)
  const stateBeforeStatus = readState(wsH)
  clearLog()
  resH = await capture(run(wsH, 'cad_status', {}))
  checkTrue('H: cad_status with current task succeeds', resH.ok)
  const workspaceH = resH.value?.workspace
  check('H: status workspace.current StatusTask', workspaceH?.current, 'StatusTask')
  check('H: status workspace.task StatusTask', workspaceH?.task, 'StatusTask')
  check('H: status workspace.dir', workspaceH?.dir, wsH)
  check('H: status workspace.root', workspaceH?.root, rootH)
  check('H: status workspace.taskDir', workspaceH?.taskDir, path.join(rootH, 'StatusTask'))
  check('H: status workspace.deliverableDir', workspaceH?.deliverableDir, path.join(rootH, 'StatusTask', '交付'))
  check('H: status workspace.testDir', workspaceH?.testDir, path.join(rootH, 'StatusTask', '中间'))
  const expectedProcessH = stateBeforeStatus?.tasks?.StatusTask?.process
  checkDeep('H: status workspace.process echoes cutting/user/setAt/note', workspaceH?.process,
    { value: 'cutting', source: 'user', setAt: expectedProcessH?.setAt, note: '线切割备注' })
  check('H: status gearDrawings counts only current task gear drawings (2)', workspaceH?.gearDrawings, 2)
  check('H: status read-only state bytes unchanged', stateText(wsH), bytesBeforeStatus)
  checkDeep('H: status read-only leaves task tree unchanged', listTree(rootH), treeBeforeStatus)
  checkDeep('H: status read-only leaves task map unchanged', Object.keys(readState(wsH)?.tasks ?? {}).sort(), Object.keys(stateBeforeStatus?.tasks ?? {}).sort())
  check('H: status read-only leaves current unchanged', readState(wsH)?.current, 'StatusTask')
  checkTrue('H: status used the fake worker status op', readLog().some(entry => entry.op === 'status'))
  checkFalse('H: status left no workspace.lock', existsSync(path.join(rootH, 'workspace.lock')))

  // After forget (current null): process null and gearDrawings 0 even though tasks still contain gear parts.
  const forgetH = await capture(run(wsH, 'cad_workspace', { action: 'forget' }))
  checkTrue('H: forget current succeeds', forgetH.ok)
  const bytesAfterForgetH = stateText(wsH)
  clearLog()
  resH = await capture(run(wsH, 'cad_status', {}))
  checkTrue('H: cad_status without current succeeds', resH.ok)
  check('H: no-current workspace.current null', resH.value?.workspace?.current, null)
  check('H: no-current workspace.process null', resH.value?.workspace?.process, null)
  check('H: no-current workspace.gearDrawings 0 (tasks still hold gear parts)', resH.value?.workspace?.gearDrawings, 0)
  check('H: no-current status read-only state bytes unchanged', stateText(wsH), bytesAfterForgetH)
  check('H: no-current status did not drop the two tasks', Object.keys(readState(wsH)?.tasks ?? {}).length, 2)

  // Current task with no process default and no gear parts → process null, gearDrawings 0.
  const beginHPlain = await capture(run(wsH, 'cad_workspace', { action: 'begin', task: 'PlainTask' }))
  checkTrue('H: begin PlainTask (no process) succeeds', beginHPlain.ok)
  clearLog()
  resH = await capture(run(wsH, 'cad_status', {}))
  checkTrue('H: cad_status on PlainTask succeeds', resH.ok)
  check('H: plain current reported', resH.value?.workspace?.current, 'PlainTask')
  check('H: plain task has no process echo → null', resH.value?.workspace?.process, null)
  check('H: plain task has no gear parts → gearDrawings 0', resH.value?.workspace?.gearDrawings, 0)

  // -------------------------------------------------------------------------
  // I. cad_workspace host actions: begin/current/list/forget persistence
  // -------------------------------------------------------------------------
  console.log('\n# I. cad_workspace begin/current/list/forget persistence')
  const wsI = newWorkspace('I')
  const rootI = cadRoot(wsI)
  let resI = await capture(run(wsI, 'cad_workspace', { action: 'begin', task: '工作-A', process: 'cutting', processNote: '  线切割 割缝 0.2  ' }))
  checkTrue('I: begin 工作-A with process/note succeeds', resI.ok)
  let valueI = resI.value
  check('I: begin action echo', valueI?.action, 'begin')
  check('I: begin workspace echo', valueI?.workspace, wsI)
  check('I: begin root echo', valueI?.root, rootI)
  check('I: begin task slug', valueI?.task, '工作-A')
  check('I: begin taskDir', valueI?.taskDir, path.join(rootI, '工作-A'))
  check('I: begin deliverableDir', valueI?.deliverableDir, path.join(rootI, '工作-A', '交付'))
  check('I: begin testDir', valueI?.testDir, path.join(rootI, '工作-A', '中间'))
  check('I: begin created true', valueI?.created, true)
  check('I: begin process value cutting', valueI?.process?.value, 'cutting')
  check('I: begin process source user', valueI?.process?.source, 'user')
  checkTrue('I: begin process setAt ISO', isIso(valueI?.process?.setAt))
  check('I: begin process note trimmed', valueI?.process?.note, '线切割 割缝 0.2')
  checkTrue('I: begin created 交付 folder', existsSync(path.join(rootI, '工作-A', '交付')))
  checkTrue('I: begin created 中间 folder', existsSync(path.join(rootI, '工作-A', '中间')))
  let stateI = readState(wsI)
  let taskIA = stateI?.tasks?.['工作-A']
  check('I: state version 1', stateI?.version, 1)
  check('I: state current 工作-A', stateI?.current, '工作-A')
  check('I: state task dir field', taskIA?.dir, '工作-A')
  check('I: state task raw field', taskIA?.raw, '工作-A')
  checkTrue('I: state task createdAt ISO', isIso(taskIA?.createdAt))
  checkTrue('I: state task updatedAt ISO', isIso(taskIA?.updatedAt))
  checkDeep('I: state task process object', taskIA?.process,
    { value: 'cutting', source: 'user', setAt: valueI?.process?.setAt, note: '线切割 割缝 0.2' })
  checkFalse('I: no leftover workspace.lock after begin', existsSync(path.join(rootI, 'workspace.lock')))
  const aCreatedAt = taskIA?.createdAt
  const aSetAt0 = taskIA?.process?.setAt

  // Same task begin without process keeps process/note; createdAt stays; updatedAt is refreshed.
  resI = await capture(run(wsI, 'cad_workspace', { action: 'begin', task: '工作-A' }))
  checkTrue('I: re-begin 工作-A without process succeeds', resI.ok)
  check('I: re-begin 工作-A created false', resI.value?.created, false)
  checkDeep('I: re-begin response keeps process echo with note', resI.value?.process,
    { value: 'cutting', source: 'user', setAt: aSetAt0, note: '线切割 割缝 0.2' })
  stateI = readState(wsI)
  taskIA = stateI?.tasks?.['工作-A']
  checkDeep('I: re-begin keeps stored process/setAt/note', taskIA?.process,
    { value: 'cutting', source: 'user', setAt: aSetAt0, note: '线切割 割缝 0.2' })
  check('I: re-begin keeps createdAt', taskIA?.createdAt, aCreatedAt)
  checkTrue('I: re-begin updatedAt not older than createdAt', Date.parse(taskIA?.updatedAt) >= Date.parse(aCreatedAt))
  check('I: re-begin current remains 工作-A', stateI?.current, '工作-A')

  // Same task begin with a new process and no note clears the old note.
  resI = await capture(run(wsI, 'cad_workspace', { action: 'begin', task: '工作-A', process: 'additive' }))
  checkTrue('I: begin same task with new process additive succeeds', resI.ok)
  stateI = readState(wsI)
  taskIA = stateI?.tasks?.['工作-A']
  check('I: new process without note stored additive', taskIA?.process?.value, 'additive')
  check('I: new process without note clears old note', taskIA?.process?.note, undefined)
  checkFalse('I: cleared note leaves no note key', taskIA?.process != null && Object.hasOwn(taskIA.process, 'note'))
  check('I: new process source user', taskIA?.process?.source, 'user')
  check('I: response process note also cleared', resI.value?.process?.note, undefined)
  const aSetAt1 = taskIA?.process?.setAt

  // New process + new note: note trimmed and saved.
  resI = await capture(run(wsI, 'cad_workspace', { action: 'begin', task: '工作-A', process: 'cutting', processNote: '  新备注  ' }))
  checkTrue('I: begin same task with process cutting and new note succeeds', resI.ok)
  stateI = readState(wsI)
  taskIA = stateI?.tasks?.['工作-A']
  check('I: new note saved trimmed', taskIA?.process?.note, '新备注')
  check('I: new note response trimmed', resI.value?.process?.note, '新备注')
  check('I: new process value cutting', taskIA?.process?.value, 'cutting')
  checkTrue('I: new setAt ISO and not older than before', isIso(taskIA?.process?.setAt) && Date.parse(taskIA.process.setAt) >= Date.parse(aSetAt1))
  const aSetAt2 = taskIA?.process?.setAt

  // Seed two drawings in 工作-A; they must survive list/current/forget/re-begin.
  const seedI1 = tryCall(() => internals.appendDrawingPart(rootI, {
    task: '工作-A', key: '交付/gear-i1.dwg',
    part: gearPart({ id: 'i-part-1', handles: ['I1'], annotationHandles: ['I2'], process: 'cutting', source: 'user', mode: 'profile', rootStyle: 'fillet', modeSource: 'process-default' }),
  }))
  const seedI2 = tryCall(() => internals.appendDrawingPart(rootI, {
    task: '工作-A', key: '交付/gear-i2.dwg',
    part: gearPart({ id: 'i-part-2', handles: ['I3'], annotationHandles: ['I4'], process: null, source: null, mode: 'simplified', rootStyle: 'none', modeSource: 'explicit' }),
  }))
  checkTrue('I: appendDrawingPart seeds first drawing', seedI1.ok)
  checkTrue('I: appendDrawingPart seeds second (mode-only) drawing', seedI2.ok)
  stateI = readState(wsI)
  taskIA = stateI?.tasks?.['工作-A']
  checkDeep('I: two drawing keys recorded in 工作-A', Object.keys(taskIA?.drawings ?? {}).sort(), ['交付/gear-i1.dwg', '交付/gear-i2.dwg'])
  check('I: __test.countGearDrawings sees 2', internals.countGearDrawings(taskIA), 2)

  // Switch to task B and put one file in each folder for countFiles-kept-old-fields checks.
  resI = await capture(run(wsI, 'cad_workspace', { action: 'begin', task: '工作-B', process: 'reference', processNote: '测绘' }))
  checkTrue('I: begin 工作-B succeeds', resI.ok)
  mkdirSync(path.join(rootI, '工作-B', '交付'), { recursive: true })
  mkdirSync(path.join(rootI, '工作-B', '中间'), { recursive: true })
  writeFileSync(path.join(rootI, '工作-B', '交付', 'a.txt'), 'A', 'utf8')
  writeFileSync(path.join(rootI, '工作-B', '中间', 'b.txt'), 'B', 'utf8')

  const bytesBeforeReads = stateText(wsI)
  const currentI = await capture(run(wsI, 'cad_workspace', { action: 'current' }))
  checkTrue('I: current action succeeds', currentI.ok)
  valueI = currentI.value
  check('I: current action echo', valueI?.action, 'current')
  check('I: current value 工作-B', valueI?.current, '工作-B')
  check('I: current task field 工作-B', valueI?.task, '工作-B')
  check('I: current workspace field', valueI?.workspace, wsI)
  check('I: current root field', valueI?.root, rootI)
  check('I: current taskDir', valueI?.taskDir, path.join(rootI, '工作-B'))
  check('I: current deliverableDir', valueI?.deliverableDir, path.join(rootI, '工作-B', '交付'))
  check('I: current testDir', valueI?.testDir, path.join(rootI, '工作-B', '中间'))
  check('I: current deliverables count old field', valueI?.deliverables, 1)
  check('I: current tests count old field', valueI?.tests, 1)
  check('I: current read-only state bytes unchanged', stateText(wsI), bytesBeforeReads)

  const listI = await capture(run(wsI, 'cad_workspace', { action: 'list' }))
  checkTrue('I: list action succeeds', listI.ok)
  valueI = listI.value
  check('I: list action echo', valueI?.action, 'list')
  check('I: list workspace field', valueI?.workspace, wsI)
  check('I: list root field', valueI?.root, rootI)
  check('I: list current 工作-B', valueI?.current, '工作-B')
  check('I: list count 2', valueI?.count, 2)
  checkTrue('I: list tasks array length 2', Array.isArray(valueI?.tasks) && valueI.tasks.length === 2)
  const listA = valueI?.tasks?.find(entry => entry?.task === '工作-A')
  const listB = valueI?.tasks?.find(entry => entry?.task === '工作-B')
  checkTrue('I: list includes 工作-A', Boolean(listA))
  checkTrue('I: list includes 工作-B', Boolean(listB))
  check('I: list A taskDir', listA?.taskDir, path.join(rootI, '工作-A'))
  check('I: list A deliverables 0', listA?.deliverables, 0)
  check('I: list A tests 0', listA?.tests, 0)
  check('I: list B taskDir', listB?.taskDir, path.join(rootI, '工作-B'))
  check('I: list B deliverables count old field', listB?.deliverables, 1)
  check('I: list B tests count old field', listB?.tests, 1)
  const stateForList = readState(wsI)
  check('I: list A updatedAt matches state', listA?.updatedAt, stateForList?.tasks?.['工作-A']?.updatedAt)
  check('I: list B updatedAt matches state', listB?.updatedAt, stateForList?.tasks?.['工作-B']?.updatedAt)
  checkTrue('I: list updatedAt values are ISO', isIso(listA?.updatedAt) && isIso(listB?.updatedAt))
  check('I: list read-only state bytes unchanged', stateText(wsI), bytesBeforeReads)
  const stateBeforeForgetI = readState(wsI)

  // forget clears ONLY current; tasks/process/note/drawings/task folders stay.
  const forgetI = await capture(run(wsI, 'cad_workspace', { action: 'forget' }))
  checkTrue('I: forget succeeds', forgetI.ok)
  check('I: forget action echo', forgetI.value?.action, 'forget')
  check('I: forget current null', forgetI.value?.current, null)
  check('I: forget workspace field', forgetI.value?.workspace, wsI)
  check('I: forget root field', forgetI.value?.root, rootI)
  stateI = readState(wsI)
  check('I: state current null after forget', stateI?.current, null)
  check('I: forget keeps both tasks', Object.keys(stateI?.tasks ?? {}).length, 2)
  const taskIAF = stateI?.tasks?.['工作-A']
  checkDeep('I: forget keeps 工作-A process/note', taskIAF?.process,
    { value: 'cutting', source: 'user', setAt: aSetAt2, note: '新备注' })
  checkDeep('I: forget keeps 工作-A drawing keys', Object.keys(taskIAF?.drawings ?? {}).sort(), ['交付/gear-i1.dwg', '交付/gear-i2.dwg'])
  check('I: forget keeps 工作-A part 1 id', taskIAF?.drawings?.['交付/gear-i1.dwg']?.parts?.[0]?.id, 'i-part-1')
  check('I: forget keeps 工作-A part 2 id', taskIAF?.drawings?.['交付/gear-i2.dwg']?.parts?.[0]?.id, 'i-part-2')
  checkDeep('I: forget keeps 工作-B process/note', stateI?.tasks?.['工作-B']?.process, stateBeforeForgetI?.tasks?.['工作-B']?.process)
  check('I: forget keeps 工作-A createdAt', taskIAF?.createdAt, aCreatedAt)
  checkTrue('I: forget keeps all task folders', ['工作-A', '工作-B'].every(name => existsSync(path.join(rootI, name, '交付')) && existsSync(path.join(rootI, name, '中间'))))
  checkFalse('I: forget leaves no workspace.lock', existsSync(path.join(rootI, 'workspace.lock')))

  const currentAfterForget = await capture(run(wsI, 'cad_workspace', { action: 'current' }))
  checkTrue('I: current after forget succeeds', currentAfterForget.ok)
  check('I: current after forget is null', currentAfterForget.value?.current, null)
  const listAfterForget = await capture(run(wsI, 'cad_workspace', { action: 'list' }))
  checkTrue('I: list after forget succeeds', listAfterForget.ok)
  check('I: list after forget current null', listAfterForget.value?.current, null)
  check('I: list after forget still count 2', listAfterForget.value?.count, 2)

  // Re-begin 工作-A: its process/note/drawings survive both forget and re-begin.
  resI = await capture(run(wsI, 'cad_workspace', { action: 'begin', task: '工作-A' }))
  checkTrue('I: re-begin 工作-A after forget succeeds', resI.ok)
  stateI = readState(wsI)
  check('I: re-begin after forget makes 工作-A current', stateI?.current, '工作-A')
  check('I: re-begin after forget created false', resI.value?.created, false)
  checkDeep('I: re-begin after forget keeps process/note', stateI?.tasks?.['工作-A']?.process,
    { value: 'cutting', source: 'user', setAt: aSetAt2, note: '新备注' })
  checkDeep('I: re-begin after forget keeps both drawing keys', Object.keys(stateI?.tasks?.['工作-A']?.drawings ?? {}).sort(), ['交付/gear-i1.dwg', '交付/gear-i2.dwg'])
  check('I: re-begin after forget keeps part 1', stateI?.tasks?.['工作-A']?.drawings?.['交付/gear-i1.dwg']?.parts?.[0]?.id, 'i-part-1')
  check('I: re-begin response echoes note', resI.value?.process?.note, '新备注')

  // Invalid workspace inputs leave existing state bytes/tree untouched.
  const bytesBeforeBadI = stateText(wsI)
  const treeBeforeBadI = listTree(rootI)
  clearLog()
  const invalidI = [
    ['begin process auto', { action: 'begin', task: '坏任务', process: 'auto' }, 'INVALID_PROCESS'],
    ['begin process laser', { action: 'begin', task: '坏任务', process: 'laser' }, 'INVALID_PROCESS'],
    ['begin process empty', { action: 'begin', task: '坏任务', process: '' }, 'INVALID_PROCESS'],
    ['begin process null', { action: 'begin', task: '坏任务', process: null }, 'INVALID_PROCESS'],
    ['begin process number', { action: 'begin', task: '坏任务', process: 42 }, 'INVALID_PROCESS'],
    ['begin note whitespace only', { action: 'begin', task: '坏任务', process: 'cutting', processNote: '   ' }, 'INVALID_PROCESS_NOTE'],
    ['begin note 201 chars', { action: 'begin', task: '坏任务', process: 'cutting', processNote: 'x'.repeat(201) }, 'INVALID_PROCESS_NOTE'],
    ['begin note non-string', { action: 'begin', task: '坏任务', process: 'cutting', processNote: 5 }, 'INVALID_PROCESS_NOTE'],
    ['begin note without process', { action: 'begin', task: '坏任务', processNote: 'note' }, 'PROCESS_NOTE_REQUIRES_PROCESS'],
    ['current with process', { action: 'current', process: 'cutting' }, 'PROCESS_ONLY_BEGIN'],
    ['list with process+note', { action: 'list', process: 'cutting', processNote: 'note' }, 'PROCESS_ONLY_BEGIN'],
    ['forget with note only', { action: 'forget', processNote: 'note' }, 'PROCESS_NOTE_REQUIRES_PROCESS'],
    ['unknown action', { action: 'bogus' }, 'INVALID_WORKSPACE_ACTION'],
  ]
  for (const [label, args, reason] of invalidI) {
    const res = await capture(run(wsI, 'cad_workspace', args))
    checkInvalid(`I: invalid workspace call ${label}`, res, reason)
    if (label === 'begin process auto') {
      checkTrue('I: workspace invalid process message lists all five families', PROCESSES.every(name => String(res.error?.message).includes(name)))
    }
  }
  check('I: invalid workspace calls produced zero worker requests', readLog().length, 0)
  check('I: invalid workspace calls left state bytes unchanged', stateText(wsI), bytesBeforeBadI)
  checkDeep('I: invalid workspace calls left the workspace tree unchanged', listTree(rootI), treeBeforeBadI)
  checkFalse('I: invalid workspace calls created no 坏任务 folder', existsSync(path.join(rootI, '坏任务')))
  checkFalse('I: no workspace.lock remains at the end of I', existsSync(path.join(rootI, 'workspace.lock')))
  const rootEntriesI = readdirSync(rootI)
  checkDeep('I: no leftover workspace temp files', rootEntriesI.filter(name => name === 'workspace.lock' || name.startsWith('.dsh-cad-workspace.json.')), [])

  // -------------------------------------------------------------------------
  // J. G-C01: two independent child processes interleaved cad_workspace begin
  // -------------------------------------------------------------------------
  console.log('\n# J. G-C01 two-process concurrent cad_workspace begin')
  const wsJ = newWorkspace('J')
  const rootJ = cadRoot(wsJ)
  const iterations = 12
  const childScript = [
    "const { __test: t } = await import(process.env.G1_INDEX_URL)",
    "const ws = process.env.G1_WS",
    "const task = process.env.G1_TASK",
    "const tool = t.findTool('cad_workspace')",
    "const iterations = Number(process.env.G1_ITERS)",
    "let done = 0",
    "try {",
    "  for (let index = 0; index < iterations; index += 1) {",
    "    await t.runTool(tool, { action: 'begin', task, process: process.env.G1_PROCESS, processNote: process.env.G1_NOTE }, { workspaceDir: ws })",
    "    done += 1",
    "    await new Promise(resolve => setTimeout(resolve, Math.random() * 3))",
    "  }",
    "  console.log('G1_CHILD_DONE ' + task + ' ' + done)",
    "} catch (error) {",
    "  console.error('G1_CHILD_FAIL ' + task + ' ' + (error && error.stack ? error.stack : error))",
    "  process.exit(1)",
    "}",
  ].join('\n')

  function spawnChild(env) {
    return new Promise((resolve) => {
      let child
      try {
        child = spawn(process.execPath, ['--input-type=module', '-e', childScript], {
          cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
        })
      } catch (error) {
        resolve({ code: -1, stdout: '', stderr: String(error), timedOut: false })
        return
      }
      children.push(child)
      let stdout = ''
      let stderr = ''
      let timedOut = false
      const timer = setTimeout(() => {
        timedOut = true
        try { child.kill() } catch { /* best effort */ }
      }, 60000)
      child.stdout.setEncoding('utf8')
      child.stderr.setEncoding('utf8')
      child.stdout.on('data', chunk => { stdout += chunk })
      child.stderr.on('data', chunk => { stderr += chunk })
      child.on('error', error => {
        clearTimeout(timer)
        resolve({ code: -1, stdout, stderr: `${stderr}${error?.message ?? error}`, timedOut })
      })
      child.on('close', code => {
        clearTimeout(timer)
        resolve({ code, stdout, stderr, timedOut })
      })
    })
  }
  const childEnvBase = { ...process.env, G1_INDEX_URL: indexUrl, G1_WS: wsJ, G1_ITERS: String(iterations) }
  delete childEnvBase.DSH_AUTO_CAD_GEAR_PROCESS
  const envChildA = { ...childEnvBase, G1_TASK: '并发A', G1_PROCESS: 'cutting', G1_NOTE: '并发备注A' }
  const envChildB = { ...childEnvBase, G1_TASK: '并发B', G1_PROCESS: 'additive', G1_NOTE: '并发备注B' }
  const [childA, childB] = await Promise.all([spawnChild(envChildA), spawnChild(envChildB)])
  check('J: child 并发A exit code 0', childA.code, 0)
  check('J: child 并发B exit code 0', childB.code, 0)
  checkFalse('J: child 并发A timed out', childA.timedOut)
  checkFalse('J: child 并发B timed out', childB.timedOut)
  checkIncludes('J: child 并发A completed all iterations', childA.stdout, `G1_CHILD_DONE 并发A ${iterations}`)
  checkIncludes('J: child 并发B completed all iterations', childB.stdout, `G1_CHILD_DONE 并发B ${iterations}`)
  checkFalse('J: child 并发A reported no failure', /G1_CHILD_FAIL/.test(`${childA.stdout}${childA.stderr}`))
  checkFalse('J: child 并发B reported no failure', /G1_CHILD_FAIL/.test(`${childB.stdout}${childB.stderr}`))

  const stateJ = readState(wsJ)
  const tasksJ = stateJ?.tasks ?? {}
  checkTrue('J: both concurrent tasks exist after both children exit', ['并发A', '并发B'].every(name => Object.hasOwn(tasksJ, name)))
  checkDeep('J: exactly the two concurrent tasks were persisted', Object.keys(tasksJ).sort(), ['并发A', '并发B'].sort())
  check('J: state.current is one of the two tasks', ['并发A', '并发B'].includes(stateJ?.current), true)
  const updatedJ = Object.values(tasksJ).map(task => Date.parse(task?.updatedAt))
  checkTrue('J: both task updatedAt values are finite ISO timestamps', updatedJ.every(Number.isFinite) && Object.values(tasksJ).every(task => isIso(task?.updatedAt)))
  const maxUpdatedJ = Math.max(...updatedJ)
  check('J: current task updatedAt equals the maximum updatedAt', Date.parse(tasksJ[stateJ?.current]?.updatedAt), maxUpdatedJ)

  check('J: 并发A process value cutting', tasksJ['并发A']?.process?.value, 'cutting')
  check('J: 并发A process source user', tasksJ['并发A']?.process?.source, 'user')
  check('J: 并发A process note intact', tasksJ['并发A']?.process?.note, '并发备注A')
  checkTrue('J: 并发A process setAt ISO', isIso(tasksJ['并发A']?.process?.setAt))
  check('J: 并发B process value additive', tasksJ['并发B']?.process?.value, 'additive')
  check('J: 并发B process source user', tasksJ['并发B']?.process?.source, 'user')
  check('J: 并发B process note intact', tasksJ['并发B']?.process?.note, '并发备注B')
  checkTrue('J: 并发B process setAt ISO', isIso(tasksJ['并发B']?.process?.setAt))
  check('J: 并发A task dir field', tasksJ['并发A']?.dir, '并发A')
  check('J: 并发B task dir field', tasksJ['并发B']?.dir, '并发B')
  check('J: 并发A raw field', tasksJ['并发A']?.raw, '并发A')
  check('J: 并发B raw field', tasksJ['并发B']?.raw, '并发B')
  checkTrue('J: task folder trees complete for both tasks', ['并发A', '并发B'].every(name => ['交付', '中间'].every(sub => existsSync(path.join(rootJ, name, sub)))))
  checkFalse('J: no workspace.lock is left after children exit', existsSync(path.join(rootJ, 'workspace.lock')))
  const lockProbe = tryCall(() => internals.acquireWorkspaceLock(rootJ, { retries: 0, retryMs: 1 }))
  checkTrue('J: workspace lock can be acquired again', lockProbe.ok && lockProbe.value != null)
  if (lockProbe.ok && lockProbe.value) internals.releaseWorkspaceLock(lockProbe.value)
  checkFalse('J: probe lock removed again', existsSync(path.join(rootJ, 'workspace.lock')))
  const entriesJ = readdirSync(rootJ)
  checkDeep('J: no leftover workspace temp files after concurrency', entriesJ.filter(name => name === 'workspace.lock' || name.startsWith('.dsh-cad-workspace.json.')), [])
} catch (error) {
  report(false, `unexpected suite error: ${error?.stack ?? error}`)
} finally {
  process.chdir(originalCwd)
  for (const child of children) {
    try { child.kill() } catch { /* best effort */ }
  }
  try { internals?.stopDaemon() } catch { /* best effort */ }
  await new Promise(resolve => setTimeout(resolve, 350))
  for (const key of TOUCHED_ENV) {
    if (originalEnv[key] === undefined) delete process.env[key]
    else process.env[key] = originalEnv[key]
  }
  for (const dir of scenarioDirs) {
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 }) } catch { /* best effort */ }
  }
  try { rmSync(tempDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 }) } catch { /* best effort */ }
}

console.log(`\nG1 HOST: ${passed}/${total}`)
if (failures > 0) {
  console.error(`${failures} test(s) failed`)
  process.exit(1)
}
process.exit(0)
