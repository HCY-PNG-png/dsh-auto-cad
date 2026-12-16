#!/usr/bin/env node
/**
 * v0.49.0 G3.7 host integration suite (offline, Windows PowerShell fake worker).
 *
 * Drives the real host entry points through __test.runTool (cad_part / cad_workspace)
 * with a minimal fake PowerShell worker implementing the cad-worker stdin JSON
 * protocol for: fingerprint, draw, bom_table, edit. Nothing here touches AutoCAD
 * or a real DWG; every scenario owns a fresh mkdtemp workspace and reads the real
 * on-disk .dsh-cad-workspace.json back directly.
 *
 * Coverage:
 *   H  harness + pure planned-entity budget helper (3000 / 3001)
 *   A  successful simplified straight machining: one backup, one draw, one
 *      bom_table, strict return shape, real parts[] + single-active summary
 *   B  helical cutting profile fillet with position/rotation/scale and table
 *      default placement based on the PLACED geometry bbox
 *   C  reference profile: base circle, no mesh line, effective rootStyle
 *   D  trochoid degradation: effective fillet everywhere + hash equality
 *   E  additive table:false: no bom_table call, GEAR_TABLE_OMITTED
 *   F  mode-only profile: null process/source, neutral declaration, no summary
 *   G  defaultProcess + remember, explicit remember, inherited default unchanged
 *   I  custom absolute tablePosition is not transformed
 *   J  tablePositionUsed echo/fallback rule
 *   K  validation / error preflight: zero worker, zero backup, zero state change
 *   L  record target preflight failures: GEAR_RECORD_TARGET_UNRESOLVED, read-only
 *   M  failure cleanup: draw partial/short/empty handle, bom_table failures,
 *      commit failure, cleanup failure note, NO_BACKUP
 *   N  appendDrawingPartAndRemember atomic unit tests
 *   O  legacy escape hatch still uses the old flow (no fingerprint/table/record)
 *
 * Run: node scripts/test-gear-g3-host.mjs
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
let failedCount = 0
const failedLabels = []

function safe(value, limit = 320) {
  let text
  try { text = JSON.stringify(value) } catch { text = String(value) }
  if (text === undefined) text = String(value)
  return text.length > limit ? `${text.slice(0, limit)}…` : text
}

function report(ok, label, detail = '') {
  total += 1
  if (ok) {
    passed += 1
    console.log(`PASS - ${label}`)
    return true
  }
  failedCount += 1
  failedLabels.push(label)
  console.log(`FAIL - ${label}${detail ? ` :: ${detail}` : ''}`)
  return false
}

function check(label, actual, expected) {
  const ok = Object.is(actual, expected) || actual === expected
  return report(ok, label, ok ? '' : `expected ${safe(expected)}, got ${safe(actual)}`)
}

function checkTrue(label, value) {
  return report(value === true, label, value === true ? '' : `expected true, got ${safe(value)}`)
}

function checkFalse(label, value) {
  return report(value === false, label, value === false ? '' : `expected false, got ${safe(value)}`)
}

function checkDeep(label, actual, expected) {
  const ok = isDeepStrictEqual(actual, expected)
  return report(ok, label, ok ? '' : `expected ${safe(expected)}, got ${safe(actual)}`)
}

function checkIncludes(label, text, needle) {
  const haystack = typeof text === 'string' ? text : ''
  return report(haystack.includes(needle), label, `expected to include ${JSON.stringify(needle)}, got ${safe(haystack)}`)
}

function checkMatch(label, text, regex) {
  return report(typeof text === 'string' && regex.test(text), label, `expected ${String(regex)} to match ${safe(text)}`)
}

function checkClose(label, actual, expected, tolerance = 1e-9) {
  const ok = typeof actual === 'number' && Number.isFinite(actual) && Math.abs(actual - expected) <= tolerance
  return report(ok, label, ok ? '' : `expected ${expected} ± ${tolerance}, got ${safe(actual)}`)
}

/** Report one aggregated point-list comparison (length + every coordinate within tolerance). */
function checkPointsClose(label, actual, expected, tolerance = 1e-9) {
  if (!Array.isArray(actual) || !Array.isArray(expected)) {
    return report(false, label, `expected two point arrays, got ${safe(actual)} / ${safe(expected)}`)
  }
  if (actual.length !== expected.length) {
    return report(false, label, `expected ${expected.length} points, got ${actual.length}`)
  }
  for (let index = 0; index < expected.length; index += 1) {
    const a = actual[index]
    const e = expected[index]
    if (!Array.isArray(a) || !Array.isArray(e) || a.length < 2 || e.length < 2
      || Math.abs(Number(a[0]) - Number(e[0])) > tolerance
      || Math.abs(Number(a[1]) - Number(e[1])) > tolerance) {
      return report(false, label, `point[${index}] expected ${safe(e)}, got ${safe(a)}`)
    }
  }
  return report(true, label)
}

function tryCall(fn) {
  try { return { ok: true, value: fn() } } catch (error) { return { ok: false, error } }
}

function isIso(value) {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/.test(value) && Number.isFinite(Date.parse(value))
}

function mustSucceed(result, label) {
  if (result.ok) return result.value
  report(false, `${label}: call succeeds`, `${result.error?.code ?? ''} ${safe(String(result.error?.message ?? result.error), 500)}`)
  throw result.error
}

if (process.platform !== 'win32') {
  console.log('SKIP - gear G3 host suite requires Windows PowerShell (project is Windows-only)')
  process.exit(0)
}

// ---------------------------------------------------------------- fake worker

const root = path.resolve(import.meta.dirname, '..')
const indexUrl = pathToFileURL(path.join(root, 'index.js')).href
const tempDir = mkdtempSync(path.join(os.tmpdir(), 'dsh-cad-gear-g3-host-'))
const fakeWorker = path.join(tempDir, 'fake-cad-g3-worker.ps1')
const logPath = path.join(tempDir, 'requests.ndjson')
const controlPath = path.join(tempDir, 'control.json')
const appDataDir = path.join(tempDir, 'appdata')
const localAppDataDir = path.join(tempDir, 'localappdata')
mkdirSync(appDataDir, { recursive: true })
mkdirSync(localAppDataDir, { recursive: true })
writeFileSync(controlPath, '{}', 'utf8')

// Same wire protocol as cad-worker.ps1 -Server: one JSON request per stdin line,
// one JSON response per stdout line, stdout kept strictly protocol-only.
// Behaviour is driven per request by DSH_FAKE_G3_CONTROL (a JSON file the test
// rewrites before each scenario):
//   fingerprint: {mode:'ok'|'fail'|'empty', path, name, saved}
//   draw: 'fail' | 'partial' | 'short' | 'emptyHandle' (default ok)
//   bom_table: 'fail' | 'badLayer' | 'missingCells' | 'noHandle' | 'wrongColumns'
//              | 'echoInsertion' | 'invalidEchoInsertion' (default ok echo)
//   edit: 'fail' | 'partial' (default all deleted)
const WORKER_SCRIPT = String.raw`param([switch]$Server, [string]$RequestFile)
$ErrorActionPreference = 'Stop'
$utf8 = New-Object System.Text.UTF8Encoding($false)
$log = [string]$env:DSH_FAKE_G3_LOG
$controlFile = [string]$env:DSH_FAKE_G3_CONTROL
$script:drawSeq = 0
$script:tableSeq = 0

function Write-Out([object]$payload) {
  $json = $payload | ConvertTo-Json -Compress -Depth 20
  $bytes = $utf8.GetBytes($json + [string][char]10)
  $stream = [Console]::OpenStandardOutput()
  $stream.Write($bytes, 0, $bytes.Length)
  $stream.Flush()
}

function Read-Control {
  if ($controlFile -and [System.IO.File]::Exists($controlFile)) {
    try {
      $text = [System.IO.File]::ReadAllText($controlFile, $utf8)
      if ($text.Trim()) { return ($text | ConvertFrom-Json) }
    } catch { }
  }
  return $null
}

function Mode-Of($value) {
  if ($null -eq $value) { return '' }
  return ([string]$value).Trim().ToLowerInvariant()
}

function Make-Backup($a) {
  if ($null -ne $a.backupDir -and [string]$a.backupDir) {
    return [ordered]@{ path = [string]$a.backupDir; marker = 'g3-fake-backup' }
  }
  return $null
}

function Handle-Request($req) {
  if ($log) {
    try {
      [System.IO.File]::AppendAllText($log, (($req | ConvertTo-Json -Compress -Depth 20) + [string][char]10), $utf8)
    } catch { }
  }
  $op = [string]$req.op
  $a = $req.args
  if ($null -eq $a) { $a = [pscustomobject]@{} }
  $ctl = Read-Control
  $data = [ordered]@{ op = $op }

  if ($op -eq 'fingerprint') {
    $fp = $null
    if ($null -ne $ctl) { $fp = $ctl.fingerprint }
    $mode = ''
    if ($null -ne $fp) { $mode = Mode-Of $fp.mode }
    if ($mode -eq 'fail') { return [ordered]@{ ok = $false; error = 'simulated G3 fingerprint failure' } }
    if ($mode -eq 'empty') { return [ordered]@{ ok = $true; data = [ordered]@{} } }
    $data.name = ''
    $data.path = ''
    $data.saved = $false
    if ($null -ne $fp) {
      if ($null -ne $fp.name) { $data.name = [string]$fp.name }
      if ($null -ne $fp.path) { $data.path = [string]$fp.path }
      if ($null -ne $fp.saved) { $data.saved = [bool]$fp.saved }
    }
    $data.readOnly = $false
    $data.activeLayout = 'Model'
    $data.modelSpaceCount = 0
    $data.paperSpaceCount = 0
    return [ordered]@{ ok = $true; data = $data }
  }

  if ($op -eq 'draw') {
    $mode = ''
    if ($null -ne $ctl) { $mode = Mode-Of $ctl.draw }
    if ($mode -eq 'fail') { return [ordered]@{ ok = $false; error = 'simulated G3 draw failure' } }
    $entities = @($a.entities)
    $count = $entities.Count
    $script:drawSeq = [int]$script:drawSeq + 1
    $created = @()
    $failed = @()
    if ($mode -eq 'partial') {
      for ($i = 0; $i -lt ($count - 1); $i++) {
        $created += [ordered]@{ type = [string]$entities[$i].type; handle = ('G3D' + $script:drawSeq + 'H' + $i) }
      }
      $failed += [ordered]@{ index = [Math]::Max(0, $count - 1); error = 'simulated entity failure' }
    } elseif ($mode -eq 'short') {
      for ($i = 0; $i -lt ($count - 1); $i++) {
        $created += [ordered]@{ type = [string]$entities[$i].type; handle = ('G3D' + $script:drawSeq + 'H' + $i) }
      }
    } elseif ($mode -eq 'emptyHandle') {
      for ($i = 0; $i -lt $count; $i++) {
        $handle = 'G3D' + $script:drawSeq + 'H' + $i
        if ($i -eq ($count - 1)) { $handle = '' }
        $created += [ordered]@{ type = [string]$entities[$i].type; handle = $handle }
      }
    } else {
      for ($i = 0; $i -lt $count; $i++) {
        $created += [ordered]@{ type = [string]$entities[$i].type; handle = ('G3D' + $script:drawSeq + 'H' + $i) }
      }
    }
    $data.created = @($created)
    $data.failed = @($failed)
    $data.count = $count
    $data.backup = Make-Backup $a
    return [ordered]@{ ok = $true; data = $data }
  }

  if ($op -eq 'bom_table') {
    $mode = ''
    if ($null -ne $ctl -and $null -ne $ctl.bom_table) { $mode = Mode-Of $ctl.bom_table }
    if ($mode -eq 'fail') { return [ordered]@{ ok = $false; error = 'simulated G3 bom_table failure' } }
    $rowsIn = @($a.rows)
    $rowCount = $rowsIn.Count
    $cols = 0
    foreach ($r in $rowsIn) {
      $c = @($r).Count
      if ($c -gt $cols) { $cols = $c }
    }
    $script:tableSeq = [int]$script:tableSeq + 1
    $data.handle = ('G3T' + $script:tableSeq)
    $data.rows = $rowCount
    $data.columns = $cols
    $data.rowsCompleted = $rowCount
    $data.cellsWritten = $rowCount * $cols
    $data.layer = 'TEXT'
    $data.insertion = @($a.insertion)
    $data.backup = $null
    if ($mode -eq 'badLayer') {
      $data.layer = '0'
    } elseif ($mode -eq 'missingCells') {
      $data.rowsCompleted = [Math]::Max(0, $rowCount - 1)
      $data.cellsWritten = [Math]::Max(0, $rowCount * $cols - 1)
    } elseif ($mode -eq 'noHandle') {
      $data.handle = ''
    } elseif ($mode -eq 'wrongColumns') {
      $data.columns = 2
      $data.cellsWritten = $rowCount * 2
    } elseif ($mode -eq 'echoInsertion') {
      $data.insertion = @(111.5, 222.5)
    } elseif ($mode -eq 'invalidEchoInsertion') {
      $data.insertion = $null
    }
    return [ordered]@{ ok = $true; data = $data }
  }

  if ($op -eq 'query') {
    # G4.4: the redraw fallback asks the read-only bbox query whether the given
    # handles exist. This fake has no entity store, so every requested handle is
    # reported missing (which must make the host refuse with REDRAW_UNAVAILABLE).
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
      return [ordered]@{ ok = $true; data = $data }
    }
    if ($what -eq 'entities') {
      # G4.3 round 2: this fake has no entity store, so the read-only Model handle
      # snapshot is an empty, complete list. Compensation can never prove an
      # appeared handle here → the old disclosure/known-cleanup path must stay.
      $data.entities = @()
      $data.returned = 0
      $data.total = 0
      $data.offset = 0
      $data.truncated = $false
      return [ordered]@{ ok = $true; data = $data }
    }
    return [ordered]@{ ok = $false; error = ('unsupported fake G3 query: ' + $what) }
  }

  if ($op -eq 'edit') {
    $mode = ''
    if ($null -ne $ctl) { $mode = Mode-Of $ctl.edit }
    if ($mode -eq 'fail') { return [ordered]@{ ok = $false; error = 'simulated G3 edit cleanup failure' } }
    $handles = @($a.handles)
    $count = $handles.Count
    $data.action = 'delete'
    $data.matched = $count
    $data.okCount = $count
    $data.failedCount = 0
    $data.results = @()
    $data.created = @()
    $data.backup = $null
    if ($mode -eq 'partial') {
      $data.okCount = [Math]::Max(0, $count - 1)
      $data.failedCount = 1
      if ($count -gt 0) {
        $data.results = @([ordered]@{ handle = [string]$handles[$count - 1]; ok = $false; error = 'simulated delete failure' })
      }
    }
    return [ordered]@{ ok = $true; data = $data }
  }

  return [ordered]@{ ok = $false; error = ('unsupported fake G3 worker op: ' + $op) }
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
  'DSH_AUTO_CAD_WORKER', 'DSH_FAKE_G3_LOG', 'DSH_FAKE_G3_CONTROL',
  'DSH_AUTO_CAD_GEAR_PROCESS', 'DSH_AUTO_CAD_NO_BACKUP', 'DSH_AUTO_CAD_NO_DAEMON',
  'DSH_AUTO_CAD_OUTPUT_DIR', 'DSH_AUTO_CAD_TOOLSET', 'DSH_AUTO_CAD_NO_PANEL_DELTA',
  'DSH_AUTO_CAD_NO_PWSH7_NOTICE', 'DSH_AUTO_CAD_NO_DIAGNOSTICS', 'DSH_AUTO_CAD_NO_UNINSTALL_PROMPT',
  'DSH_AUTO_CAD_SHELL', 'LOCALAPPDATA', 'APPDATA',
]
const originalEnv = Object.fromEntries(TOUCHED_ENV.map(key => [key, process.env[key]]))
for (const key of TOUCHED_ENV) delete process.env[key]
Object.assign(process.env, {
  DSH_AUTO_CAD_WORKER: fakeWorker,
  DSH_FAKE_G3_LOG: logPath,
  DSH_FAKE_G3_CONTROL: controlPath,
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
let partsGear
let partsInvolute
let partsHelpers
let partsRecord
let partsIndex
try {
  internals = (await import(indexUrl)).__test
  partsGear = await import(pathToFileURL(path.join(root, 'parts', 'gear.js')).href)
  partsInvolute = await import(pathToFileURL(path.join(root, 'parts', 'involute.js')).href)
  partsHelpers = await import(pathToFileURL(path.join(root, 'parts', 'helpers.js')).href)
  partsRecord = await import(pathToFileURL(path.join(root, 'parts', 'gear-record.js')).href)
  partsIndex = await import(pathToFileURL(path.join(root, 'parts', 'index.js')).href)
} catch (error) {
  console.error(`cannot load modules: ${error?.stack ?? error}`)
  process.chdir(originalCwd)
  rmSync(tempDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 })
  process.exit(1)
}

// --------------------------------------------------------------------- helpers

const scenarioDirs = []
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
function opsOf(name) {
  return readLog().filter(entry => entry.op === name)
}
function opNames() {
  return readLog().map(entry => entry.op)
}
function hasBackup(entry) {
  return Boolean(entry?.args) && Object.prototype.hasOwnProperty.call(entry.args, 'backupDir')
    && entry.args.backupDir !== null && entry.args.backupDir !== undefined && entry.args.backupDir !== ''
}
function backupRequests() {
  return readLog().filter(hasBackup)
}
function setControl(control) {
  writeFileSync(controlPath, JSON.stringify(control ?? {}), 'utf8')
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
function round3(value) {
  return Math.round(value * 1000) / 1000
}
function codesFromWarnings(warnings) {
  if (!Array.isArray(warnings)) return []
  const out = []
  for (const warning of warnings) {
    const match = /^\[([A-Za-z0-9_]+)\] /.exec(warning)
    if (match && !out.includes(match[1])) out.push(match[1])
  }
  return out
}

async function beginTask(ws, task, extra = {}) {
  const res = await run(ws, 'cad_workspace', { action: 'begin', task, ...extra })
  if (!res || typeof res !== 'object' || res.action !== 'begin') throw new Error(`cad_workspace begin failed: ${safe(res)}`)
  const state = readState(ws)
  const slug = state?.current
  if (!slug) throw new Error('cad_workspace begin did not leave a current task')
  return slug
}

/** A fresh workspace with a begun task, a saved deliverable and scratch files. */
async function preparedWorkspace(label, task = 'G3-TGT', extra = {}) {
  const ws = newWorkspace(label)
  const slug = await beginTask(ws, task, extra)
  const taskDir = path.join(cadRoot(ws), slug)
  const deliverDir = path.join(taskDir, '交付')
  const midDir = path.join(taskDir, '中间')
  mkdirSync(deliverDir, { recursive: true })
  mkdirSync(midDir, { recursive: true })
  const targetAbs = path.join(deliverDir, '测试.dwg')
  const midFile = path.join(midDir, 'scratch.dwg')
  const txtFile = path.join(deliverDir, 'notes.txt')
  writeFileSync(targetAbs, 'fake g3 dwg payload', 'utf8')
  writeFileSync(midFile, 'fake g3 mid dwg payload', 'utf8')
  writeFileSync(txtFile, 'not a drawing', 'utf8')
  return { ws, slug, taskDir, deliverDir, midDir, targetAbs, midFile, txtFile }
}

function fingerprintControl(targetAbs, overrides = {}) {
  return {
    fingerprint: {
      mode: 'ok',
      path: targetAbs,
      name: path.basename(targetAbs),
      saved: true,
      ...overrides,
    },
  }
}

/** Invariants every new-path success object must satisfy. */
function checkSuccessInvariants(label, r) {
  if (!r || typeof r !== 'object') return report(false, `${label}: success object exists`, safe(r))
  checkTrue(`${label}: ok true`, r.ok === true)
  check(`${label}: entities === handles.length`, r.entities, Array.isArray(r.handles) ? r.handles.length : -1)
  checkDeep(`${label}: failed is empty`, r.failed, [])
  const handles = Array.isArray(r.handles) ? r.handles : []
  const geometry = Array.isArray(r.geometryHandles) ? r.geometryHandles : []
  const annotations = Array.isArray(r.annotationHandles) ? r.annotationHandles : []
  report(handles.length > 0 && handles.every(h => typeof h === 'string' && h === h.trim().toUpperCase() && h.length > 0), `${label}: handles are uppercase non-empty strings`)
  check(`${label}: no duplicate handles`, new Set(handles).size, handles.length)
  checkDeep(`${label}: handles === geometry + annotations`, handles, [...geometry, ...annotations])
  report(geometry.length > 0 && geometry.every(h => !annotations.includes(h)), `${label}: geometry/annotation disjoint and geometry non-empty`)
  checkTrue(`${label}: geometryHandles non-empty`, geometry.length > 0)
  for (const key of ['stageNotice', 'stage', 'geometryPending', 'geometryBuilder']) {
    checkFalse(`${label}: top-level has no ${key}`, Object.prototype.hasOwnProperty.call(r, key))
    if (r.meta && typeof r.meta === 'object') checkFalse(`${label}: meta has no ${key}`, Object.prototype.hasOwnProperty.call(r.meta, key))
  }
  const warnings = Array.isArray(r.warnings) ? r.warnings : []
  report(warnings.every(w => typeof w === 'string' && /^\[[A-Za-z0-9_]+\] /.test(w)), `${label}: every warning is '[CODE] …'`)
  checkDeep(`${label}: meta.warningCodes matches warnings`, r.meta?.warningCodes, codesFromWarnings(warnings))
  if (warnings.length === 0) checkFalse(`${label}: warnings omitted when empty`, Object.prototype.hasOwnProperty.call(r, 'warnings'))
  report(!codesFromWarnings(warnings).includes('TEETH_NOT_DRAWN'), `${label}: no TEETH_NOT_DRAWN code`)
  report(!codesFromWarnings(warnings).includes('GEOMETRY_CREATE_FAILED'), `${label}: no GEOMETRY_CREATE_FAILED warning`)
  check(`${label}: meta.entityCount === handles.length`, r.meta?.entityCount, handles.length)
  checkTrue(`${label}: meta.legacy is false`, r.meta?.legacy === false)
  checkTrue(`${label}: meta.teethDrawn is true`, r.meta?.teethDrawn === true)
  checkMatch(`${label}: partId shape`, r.partId, /^gear-\d{13,}-[0-9a-f]{6}$/)
  checkMatch(`${label}: paramsHash is 64 lowercase hex`, r.paramsHash, /^[0-9a-f]{64}$/)
  checkTrue(`${label}: recorded true`, r.recorded === true)
  checkDeep(`${label}: record has exactly task/key/partId`, Object.keys(r.record ?? {}).sort(), ['key', 'partId', 'task'])
  check(`${label}: record.partId === partId`, r.record?.partId, r.partId)
  checkTrue(`${label}: record.task is a non-empty string`, typeof r.record?.task === 'string' && r.record.task.length > 0)
  check(`${label}: process echo rootStyle = effective rootStyle`, r.process?.rootStyle, r.rootStyle)
  check(`${label}: process echo mode = effective mode`, r.process?.mode, r.mode)
  checkIncludes(`${label}: record key is a 交付/ POSIX key`, r.record?.key, '交付/')
}

// ============================================================================
// P  pure planned-entity budget helper (3000 / 3001)
// ============================================================================

console.log('\n# P  planned-entity budget helper')
{
  check('P: GEAR_ENTITY_LIMIT is 3000', internals.gearEntityLimit(), 3000)
  check('P: 2999 entities + TABLE = 3000', internals.gearPlannedEntityCount({ entities: new Array(2999).fill({}), table: { enabled: true } }), 3000)
  check('P: 3000 entities + TABLE = 3001', internals.gearPlannedEntityCount({ entities: new Array(3000).fill({}), table: { enabled: true } }), 3001)
  check('P: 3000 entities, table disabled = 3000', internals.gearPlannedEntityCount({ entities: new Array(3000).fill({}), table: { enabled: false } }), 3000)
  check('P: 3001 entities, table disabled = 3001', internals.gearPlannedEntityCount({ entities: new Array(3001).fill({}), table: { enabled: false } }), 3001)
  check('P: assert 3000 passes', internals.assertGearEntityLimit(3000), 3000)
  const over = tryCall(() => internals.assertGearEntityLimit(3001))
  checkTrue('P: assert 3001 throws', over.ok === false)
  check('P: 3001 error.code', over.error?.code, 'INVALID_ARGUMENT')
  check('P: 3001 error.reason', over.error?.reason, 'GEAR_ENTITY_LIMIT_EXCEEDED')
  checkTrue('P: 3001 message prefix', String(over.error?.message ?? '').startsWith('[INVALID_ARGUMENT] GEAR_ENTITY_LIMIT_EXCEEDED:'))
}

// ============================================================================
// A  successful straight simplified machining — full contract / backup / state
// ============================================================================

console.log('\n# A  simplified straight machining success')
{
  const p = await preparedWorkspace('a-simp', 'G3-SIMP')
  const ws = p.ws
  internals.resetGearDefaultObservationsForTest()
  setControl(fingerprintControl(p.targetAbs))
  clearLog()
  const args = { type: 'gear', process: 'machining', mode: 'simplified', params: { module: 2, teeth: 20 }, drawing: '交付/测试.dwg' }
  const res = await capture(run(ws, 'cad_part', args))
  const r = mustSucceed(res, 'A')
  const log = readLog()

  // calls: fingerprint (read-only) → draw (only backupDir) → bom_table (no backupDir)
  checkDeep('A: op order fingerprint→snapshot query→draw→bom_table', log.map(e => e.op), ['fingerprint', 'query', 'draw', 'bom_table'])
  check('A: fingerprint called once', opsOf('fingerprint').length, 1)
  check('A: fingerprint receives drawing', opsOf('fingerprint')[0]?.args?.drawing, '交付/测试.dwg')
  const draw = opsOf('draw')[0]
  const bom = opsOf('bom_table')[0]
  check('A: one draw', opsOf('draw').length, 1)
  check('A: one bom_table', opsOf('bom_table').length, 1)
  check('A: exactly one request carries backupDir', backupRequests().length, 1)
  checkTrue('A: backupDir is on draw', hasBackup(draw))
  check('A: backupDir is the task backup folder', draw?.args?.backupDir, path.join(p.taskDir, '中间', '备份'))
  checkFalse('A: bom_table has no backupDir', hasBackup(bom))
  checkFalse('A: bom_table has no style', Object.prototype.hasOwnProperty.call(bom?.args ?? {}, 'style'))
  check('A: draw layout Model', draw?.args?.layout, 'Model')
  check('A: draw drawing passthrough', draw?.args?.drawing, '交付/测试.dwg')

  const entities = draw?.args?.entities ?? []
  check('A: draw entities count = geometry 5 + annotations 2', entities.length, 7)
  checkDeep('A: draw entity types', entities.map(e => e.type), ['circle', 'circle', 'circle', 'line', 'line', 'text', 'text'])
  check('A: simplified has no polyline/tooth lines', entities.filter(e => e.type === 'polyline').length, 0)
  checkDeep('A: layers', entities.map(e => e.layer), ['OUTLINE', 'THIN', 'CENTER', 'CENTER', 'CENTER', 'TEXT', 'TEXT'])
  checkDeep('A: circle radii da/2 df/2 d/2', entities.filter(e => e.type === 'circle').map(e => e.radius), [22, 17.5, 20])
  checkDeep('A: circle centers at origin', entities.filter(e => e.type === 'circle').map(e => e.center), [[0, 0], [0, 0], [0, 0]])
  const lines = entities.filter(e => e.type === 'line')
  checkDeep('A: horizontal centerline', [lines[0]?.start, lines[0]?.end], [[-24, 0], [24, 0]])
  checkDeep('A: vertical centerline', [lines[1]?.start, lines[1]?.end], [[0, -24], [0, 24]])
  report(entities.every(e => typeof e.linetype === 'string' && e.linetype && typeof e.lineweight === 'number' && e.lineweight > 0), 'A: every entity has explicit linetype/lineweight')
  checkDeep('A: drawn texts', entities.filter(e => e.type === 'text').map(e => e.text), ['技术要求', '1. 齿部滚齿。'])

  const expectedRows = [
    ['齿轮参数表', '', ''],
    ['参数', '符号', '数值'],
    ['法向模数', 'mn', '2'],
    ['齿数', 'z', '20'],
    ['法向压力角', 'alpha_n', '20'],
    ['螺旋角', 'beta', '0'],
    ['变位系数', 'x', '0'],
    ['齿顶圆直径', 'da', '44'],
    ['分度圆直径', 'd', '40'],
    ['齿根圆直径', 'df', '35'],
    ['公法线长度', 'Wk', '15.3209'],
    ['跨齿数', 'k', '3'],
  ]
  checkDeep('A: bom_table rows exact', bom?.args?.rows, expectedRows)
  check('A: bom_table layer TEXT', bom?.args?.layer, 'TEXT')
  check('A: bom_table rowHeight 8', bom?.args?.rowHeight, 8)
  check('A: bom_table colWidth 30', bom?.args?.colWidth, 30)
  checkDeep('A: bom_table insertion default', bom?.args?.insertion, [29, 24])
  check('A: bom_table columnWidths count 3', bom?.args?.columnWidths?.length, 3)
  report(Array.isArray(bom?.args?.columnWidths) && bom.args.columnWidths.every(v => typeof v === 'number' && Number.isFinite(v) && v > 0), 'A: bom_table columnWidths all positive')
  checkDeep('A: bom_table has no backupDir key', Object.keys(bom?.args ?? {}).filter(k => k === 'backupDir'), [])
  check('A: default insertion ≥5mm right of geometry', bom.args.insertion[0] - 24 >= 5, true)

  checkSuccessInvariants('A', r)
  checkDeep('A: geometryHandles = first 5 created handles', r.geometryHandles, ['G3D1H0', 'G3D1H1', 'G3D1H2', 'G3D1H3', 'G3D1H4'])
  checkDeep('A: annotationHandles = remaining texts + table', r.annotationHandles, ['G3D1H5', 'G3D1H6', 'G3T1'])
  checkDeep('A: handles union', r.handles, ['G3D1H0', 'G3D1H1', 'G3D1H2', 'G3D1H3', 'G3D1H4', 'G3D1H5', 'G3D1H6', 'G3T1'])
  check('A: entities count 8', r.entities, 8)
  check('A: type gear', r.type, 'gear')
  checkDeep('A: params echoed', r.params, args.params)
  checkDeep('A: position echoed', r.position, [0, 0])
  check('A: rotation echoed', r.rotation, 0)
  check('A: scale echoed', r.scale, 1)
  checkDeep('A: backup equals draw backup', r.backup, { path: path.join(p.taskDir, '中间', '备份'), marker: 'g3-fake-backup' })
  checkDeep('A: localBounds from local geometry', r.localBounds, { width: 48, height: 48 })
  check('A: paramsHash = frozen vector', r.paramsHash, '0653f3091f3f4cc343403254a1a5ca2f2c6868b9014565c0ed946ead8fa6e86e')
  check('A: paramsHash = gearParamsHash(effective)', r.paramsHash, partsRecord.gearParamsHash(args.params, { mode: 'simplified', rootStyle: 'none', process: 'machining' }))
  check('A: record task = current task', r.record?.task, p.slug)
  check('A: record key = 交付/测试.dwg', r.record?.key, '交付/测试.dwg')
  checkDeep('A: process echo', r.process, {
    value: 'machining', source: 'user', mode: 'simplified', rootStyle: 'none',
    inherited: false, modeSource: 'explicit', rootStyleSource: 'process-default',
  })
  checkFalse('A: non-inherited process has no setAt', Object.prototype.hasOwnProperty.call(r.process, 'setAt'))
  check('A: top-level mode', r.mode, 'simplified')
  check('A: top-level rootStyle', r.rootStyle, 'none')
  checkDeep('A: warnings', r.warnings, ['[ACCURACY_GRADE_MISSING] 未提供精度等级：参数表省略该行，技术要求不编造精度等级。'])
  checkDeep('A: meta.warningCodes', r.meta?.warningCodes, ['ACCURACY_GRADE_MISSING'])
  check('A: meta.table true', r.meta?.table, true)
  check('A: meta.tableHandle = TABLE handle', r.meta?.tableHandle, 'G3T1')
  checkDeep('A: meta.tablePositionUsed = worker echo', r.meta?.tablePositionUsed, [29, 24])
  check('A: meta.rootStyleRequested', r.meta?.rootStyleRequested, 'none')
  check('A: meta.degradedFromTrochoid false', r.meta?.degradedFromTrochoid, false)
  check('A: meta.accuracyGrade null', r.meta?.accuracyGrade, null)
  checkDeep('A: meta.referenceExtras', r.meta?.referenceExtras, { baseCircleDrawn: false, meshLineDrawn: false })
  check('A: meta.d 40', r.meta?.d, 40)
  check('A: meta.da 44', r.meta?.da, 44)
  check('A: meta.df 35', r.meta?.df, 35)
  check('A: meta.Wk 15.320879', Math.abs(Number(r.meta?.Wk) - 15.320879) < 1e-6, true)
  check('A: table handle in annotationHandles', r.annotationHandles.includes('G3T1'), true)
  check('A: table handle in handles', r.handles.includes('G3T1'), true)
  check('A: table handle NOT in geometryHandles', r.geometryHandles.includes('G3T1'), false)

  const after = readState(ws)
  const task = after?.tasks?.[p.slug]
  const drawing = task?.drawings?.['交付/测试.dwg']
  const part = drawing?.parts?.[0]
  check('A: state version 1', after?.version, 1)
  check('A: state current preserved', after?.current, p.slug)
  check('A: exactly one new part', drawing?.parts?.length, 1)
  check('A: part id', part?.id, r.partId)
  check('A: part type gear', part?.type, 'gear')
  checkDeep('A: part.handles = geometryHandles', part?.handles, r.geometryHandles)
  checkDeep('A: part.annotationHandles = annotationHandles', part?.annotationHandles, r.annotationHandles)
  check('A: part paramsHash', part?.paramsHash, r.paramsHash)
  check('A: part process', part?.process, 'machining')
  check('A: part source', part?.source, 'user')
  check('A: part mode', part?.mode, 'simplified')
  check('A: part rootStyle', part?.rootStyle, 'none')
  check('A: part modeSource', part?.modeSource, 'explicit')
  checkTrue('A: part at ISO UTC', isIso(part?.at))
  checkFalse('A: part has no replaces', Object.prototype.hasOwnProperty.call(part ?? {}, 'replaces'))
  checkDeep('A: part strict keys', Object.keys(part ?? {}).sort(), ['annotationHandles', 'at', 'handles', 'id', 'mode', 'modeSource', 'paramsHash', 'process', 'rootStyle', 'source', 'type'])
  check('A: task.updatedAt = part.at', task?.updatedAt, part?.at)
  checkFalse('A: unremembered explicit call leaves task.process absent', Object.prototype.hasOwnProperty.call(task ?? {}, 'process'))
  checkDeep('A: drawing single-active summary', drawing?.process, {
    value: 'machining', source: 'user', mode: 'simplified', rootStyle: 'none', at: part?.at, partId: r.partId,
  })
  check('A: record.partId matches stored part id', r.record?.partId, part?.id)
}

// ============================================================================
// B  helical cutting profile fillet β15 right x0.3 + transform + default table bbox
// ============================================================================

console.log('\n# B  helical cutting profile fillet (transformed placement, default table)')
{
  const p = await preparedWorkspace('b-helical', 'G3-HEL')
  internals.resetGearDefaultObservationsForTest()
  const params = { module: 2, teeth: 20, helixAngle: 15, hand: 'right', profileShift: 0.3 }
  const position = [10, 20]
  const rotation = 30
  const scale = 1.5
  const control = { process: 'cutting', mode: 'profile', rootStyle: 'fillet' }
  const built = partsGear.buildGearV2(params, control)
  const outline = partsInvolute.gearOutline(params, control)
  const expectedEntities = partsHelpers.placeEntities(built.entities, { position, rotation, scale })
  const expectedBox = partsHelpers.bounds(expectedEntities.slice(0, built.geometryEntityCount))
  setControl(fingerprintControl(p.targetAbs))
  clearLog()
  const args = { type: 'gear', process: 'cutting', mode: 'profile', rootStyle: 'fillet', params, position, rotation, scale, drawing: '交付/测试.dwg' }
  const res = await capture(run(p.ws, 'cad_part', args))
  const r = mustSucceed(res, 'B')
  const log = readLog()
  checkDeep('B: op order fingerprint→snapshot query→draw→bom_table', log.map(e => e.op), ['fingerprint', 'query', 'draw', 'bom_table'])
  check('B: exactly one backupDir request', backupRequests().length, 1)
  const draw = opsOf('draw')[0]
  const bom = opsOf('bom_table')[0]
  check('B: draw entity count 6', draw?.args?.entities?.length, 6)
  const entities = draw?.args?.entities ?? []
  checkDeep('B: entity types', entities.map(e => e.type), ['polyline', 'circle', 'line', 'line', 'text', 'text'])
  const polylines = entities.filter(e => e.type === 'polyline')
  check('B: exactly one closed polyline', polylines.length === 1 && polylines[0].closed === true, true)
  check('B: polyline layer OUTLINE', polylines[0]?.layer, 'OUTLINE')
  check('B: polyline point count = gearOutline.length - 1', polylines[0]?.points?.length, outline.length - 1)
  check('B: polyline expected points (transformed)', polylines[0]?.points?.length, built.entities[0].points.length)
  checkPointsClose('B: polyline points = placeEntities(gear outline minus tail)', polylines[0]?.points, expectedEntities[0].points, 1e-8)
  checkDeep('B: only pitch circle, no tip/root circles', entities.filter(e => e.type === 'circle').map(e => e.layer), ['CENTER'])
  checkClose('B: pitch circle radius = d/2 × scale', entities.find(e => e.type === 'circle')?.radius, built.meta.d / 2 * scale, 1e-7)
  checkDeep('B: pitch circle center transformed', entities.find(e => e.type === 'circle')?.center, [10, 20])
  check('B: only two lines (centerlines)', entities.filter(e => e.type === 'line').length, 2)
  checkDeep('B: row count 11 (no Wk/k rows)', bom?.args?.rows?.map(row => row.length), new Array(11).fill(3))
  const expectedRows = [
    ['齿轮参数表', '', ''],
    ['参数', '符号', '数值'],
    ['法向模数', 'mn', '2'],
    ['齿数', 'z', '20'],
    ['法向压力角', 'alpha_n', '20'],
    ['螺旋角', 'beta', '15'],
    ['旋向', 'hand', '右旋'],
    ['变位系数', 'x', '0.3'],
    ['齿顶圆直径', 'da', '46.611'],
    ['分度圆直径', 'd', '41.411'],
    ['齿根圆直径', 'df', '37.611'],
  ]
  checkDeep('B: helical rows exact (beta/hand, no Wk/k)', bom?.args?.rows, expectedRows)
  check('B: no Wk row', JSON.stringify(bom?.args?.rows ?? []).includes('"Wk"'), false)
  check('B: no k row', (bom?.args?.rows ?? []).some(row => row[1] === 'k'), false)
  checkClose('B: insertion.x = placed geom maxX + 5', bom?.args?.insertion?.[0], expectedBox.maxX + 5, 1e-7)
  checkClose('B: insertion.y = placed geom maxY', bom?.args?.insertion?.[1], expectedBox.maxY, 1e-7)
  checkClose('B: meta.tablePositionUsed = worker echo', r.meta?.tablePositionUsed?.[0], expectedBox.maxX + 5, 1e-7)
  checkClose('B: meta.tablePositionUsed.y', r.meta?.tablePositionUsed?.[1], expectedBox.maxY, 1e-7)
  check('B: transformed table gap >= 5mm', (bom?.args?.insertion?.[0] ?? 0) - expectedBox.maxX >= 4.999999, true)

  checkSuccessInvariants('B', r)
  check('B: entities = geometry 4 + text 2 + table 1', r.entities, 7)
  checkDeep('B: geometry types = polyline + circle + 2 lines', r.geometryHandles.length, 4)
  check('B: annotation handles = 2 texts + table', r.annotationHandles.length, 3)
  check('B: table handle in annotations', r.annotationHandles.includes(r.meta?.tableHandle), true)
  checkDeep('B: process echo', r.process, {
    value: 'cutting', source: 'user', mode: 'profile', rootStyle: 'fillet',
    inherited: false, modeSource: 'explicit', rootStyleSource: 'explicit',
  })
  check('B: top-level mode', r.mode, 'profile')
  check('B: top-level rootStyle', r.rootStyle, 'fillet')
  checkDeep('B: warnings = only SPAN_NOT_AVAILABLE', codesFromWarnings(r.warnings), ['SPAN_NOT_AVAILABLE'])
  checkIncludes('B: warnings[0] SPAN code', r.warnings?.[0], '[SPAN_NOT_AVAILABLE] ')
  check('B: meta.Wk null', r.meta?.Wk, null)
  check('B: meta.k null', r.meta?.k, null)
  check('B: meta.rootStyleRequested fillet', r.meta?.rootStyleRequested, 'fillet')
  check('B: meta.degradedFromTrochoid false', r.meta?.degradedFromTrochoid, false)
  checkDeep('B: meta.referenceExtras false/false', r.meta?.referenceExtras, { baseCircleDrawn: false, meshLineDrawn: false })
  const localBox = partsHelpers.bounds(built.entities.slice(0, built.geometryEntityCount))
  checkDeep('B: localBounds is local (unscaled) geometry', r.localBounds, { width: round3(localBox.width), height: round3(localBox.height) })
  checkDeep('B: position echo', r.position, position)
  check('B: rotation echo', r.rotation, rotation)
  check('B: scale echo', r.scale, scale)
  check('B: paramsHash = effective fillet hash', r.paramsHash, partsRecord.gearParamsHash(params, { mode: 'profile', rootStyle: 'fillet', process: 'cutting' }))
  check('B: paramsHash = frozen vector', r.paramsHash, '02c7dc96ec62156cb28abb073ad95f163eff3c28237e835bf22f17e863f6dbdd')
  check('B: process echo keeps effective rootStyle', r.process?.rootStyle, 'fillet')

  const after = readState(p.ws)
  const task = after?.tasks?.[p.slug]
  const drawing = task?.drawings?.['交付/测试.dwg']
  const part = drawing?.parts?.[0]
  check('B: one stored part', drawing?.parts?.length, 1)
  check('B: stored mode profile', part?.mode, 'profile')
  check('B: stored rootStyle fillet', part?.rootStyle, 'fillet')
  check('B: stored process cutting', part?.process, 'cutting')
  check('B: stored source user', part?.source, 'user')
  check('B: stored paramsHash', part?.paramsHash, r.paramsHash)
  checkDeep('B: stored handles geometry only', part?.handles, r.geometryHandles)
  checkDeep('B: stored annotationHandles', part?.annotationHandles, r.annotationHandles)
  checkDeep('B: drawing summary', drawing?.process, {
    value: 'cutting', source: 'user', mode: 'profile', rootStyle: 'fillet', at: part?.at, partId: r.partId,
  })
  check('B: record key', r.record?.key, '交付/测试.dwg')
}

// ============================================================================
// C  reference profile: base circle, no mesh line, effective rootStyle
// ============================================================================

console.log('\n# C  reference profile (base circle, no mesh line)')
{
  const p = await preparedWorkspace('c-reference', 'G3-REF')
  internals.resetGearDefaultObservationsForTest()
  const params = { module: 2, teeth: 20 }
  const built = partsGear.buildGearV2(params, { process: 'reference', mode: 'profile', rootStyle: 'fillet' })
  setControl(fingerprintControl(p.targetAbs))
  clearLog()
  const res = await capture(run(p.ws, 'cad_part', { type: 'gear', process: 'reference', rootStyle: 'fillet', params, drawing: '交付/测试.dwg' }))
  const r = mustSucceed(res, 'C')
  const log = readLog()
  checkDeep('C: op order fingerprint→snapshot query→draw→bom_table', log.map(e => e.op), ['fingerprint', 'query', 'draw', 'bom_table'])
  const draw = opsOf('draw')[0]
  const entities = draw?.args?.entities ?? []
  checkDeep('C: entity types', entities.map(e => e.type), ['polyline', 'circle', 'line', 'line', 'circle', 'text', 'text'])
  const circles = entities.filter(e => e.type === 'circle')
  check('C: exactly two circles (pitch + base)', circles.length, 2)
  check('C: both circles on CENTER layer', circles.every(c => c.layer === 'CENTER'), true)
  check('C: pitch circle radius d/2', circles[0]?.radius, 20)
  const baseCircle = circles[1]
  check('C: base circle on CENTER', baseCircle?.layer, 'CENTER')
  checkDeep('C: base circle at origin', baseCircle?.center, [0, 0])
  checkClose('C: base circle radius db/2', baseCircle?.radius, built.meta.db / 2, 1e-12)
  checkClose('C: base circle radius = 18.79385241571817', baseCircle?.radius, 18.79385241571817, 1e-12)
  check('C: exactly two lines and both are centerlines (no mesh line)', entities.filter(e => e.type === 'line').length, 2)
  checkDeep('C: centerline endpoints (4 geometry entities before base circle)', entities.filter(e => e.type === 'line').map(e => [e.start, e.end]), [[[-24, 0], [24, 0]], [[0, -24], [0, 24]]])
  checkSuccessInvariants('C', r)
  checkDeep('C: process echo (mode defaults from process)', r.process, {
    value: 'reference', source: 'user', mode: 'profile', rootStyle: 'fillet',
    inherited: false, modeSource: 'process-default', rootStyleSource: 'explicit',
  })
  checkDeep('C: mode/rootStyle', [r.mode, r.rootStyle], ['profile', 'fillet'])
  checkDeep('C: meta.referenceExtras', r.meta?.referenceExtras, { baseCircleDrawn: true, meshLineDrawn: false })
  check('C: meta.rootStyle fillet', r.meta?.rootStyle, 'fillet')
  check('C: meta.rootStyleRequested fillet', r.meta?.rootStyleRequested, 'fillet')
  check('C: meta.degradedFromTrochoid false', r.meta?.degradedFromTrochoid, false)
  checkFalse('C: reference with no warnings omits warnings', Object.prototype.hasOwnProperty.call(r, 'warnings'))
  checkDeep('C: meta.warningCodes empty', r.meta?.warningCodes, [])
  check('C: geometryHandles includes base circle', r.geometryHandles.length, 5)
  check('C: annotation handles 3', r.annotationHandles.length, 3)
  const after = readState(p.ws)
  const task = after?.tasks?.[p.slug]
  const drawing = task?.drawings?.['交付/测试.dwg']
  const part = drawing?.parts?.[0]
  check('C: stored process reference', part?.process, 'reference')
  check('C: stored mode profile', part?.mode, 'profile')
  check('C: stored rootStyle fillet', part?.rootStyle, 'fillet')
  check('C: stored modeSource process-default', part?.modeSource, 'process-default')
  check('C: recorded true', r.recorded, true)
  checkDeep('C: stored handles geometry', part?.handles, r.geometryHandles)
  check('C: table called once', opsOf('bom_table').length, 1)
}

// ============================================================================
// D  trochoid degradation: effective fillet everywhere + equal hash
// ============================================================================

console.log('\n# D  trochoid degradation')
{
  const p = await preparedWorkspace('d-degrade', 'G3-DEG')
  internals.resetGearDefaultObservationsForTest()
  const params = { module: 2, teeth: 12 }
  const control = { process: 'cutting', mode: 'profile', rootStyle: 'trochoid' }
  const built = partsGear.buildGearV2(params, control)
  check('D: builder premise: effective rootStyle fillet', built.rootStyle, 'fillet')
  check('D: builder premise: requested trochoid', built.rootStyleRequested, 'trochoid')
  check('D: builder premise: degraded true', built.degradedFromTrochoid, true)
  setControl(fingerprintControl(p.targetAbs))
  clearLog()
  const res = await capture(run(p.ws, 'cad_part', { type: 'gear', ...control, params, drawing: '交付/测试.dwg' }))
  const r = mustSucceed(res, 'D')
  checkDeep('D: op order fingerprint→snapshot query→draw→bom_table', readLog().map(e => e.op), ['fingerprint', 'query', 'draw', 'bom_table'])
  checkSuccessInvariants('D', r)
  check('D: top-level rootStyle = fillet', r.rootStyle, 'fillet')
  check('D: process.rootStyle = fillet', r.process?.rootStyle, 'fillet')
  check('D: meta.rootStyle = fillet', r.meta?.rootStyle, 'fillet')
  check('D: meta.rootStyleRequested = trochoid', r.meta?.rootStyleRequested, 'trochoid')
  check('D: meta.degradedFromTrochoid true', r.meta?.degradedFromTrochoid, true)
  checkDeep('D: process echo', r.process, {
    value: 'cutting', source: 'user', mode: 'profile', rootStyle: 'fillet',
    inherited: false, modeSource: 'explicit', rootStyleSource: 'explicit',
  })
  checkDeep('D: warning codes', codesFromWarnings(r.warnings), ['UNDERCUT_RISK', 'TROCHOID_DEGRADED'])
  checkTrue('D: warning includes TROCHOID_DEGRADED', (r.warnings ?? []).some(w => w.startsWith('[TROCHOID_DEGRADED] ')))
  const hashFillet = partsRecord.gearParamsHash(params, { mode: 'profile', rootStyle: 'fillet', process: 'cutting' })
  const hashTrochoid = partsRecord.gearParamsHash(params, { mode: 'profile', rootStyle: 'trochoid', process: 'cutting' })
  check('D: fillet/trochoid request hash both resolve to effective fillet', hashTrochoid, hashFillet)
  check('D: paramsHash = effective fillet hash', r.paramsHash, hashFillet)
  check('D: paramsHash = frozenset vector', r.paramsHash, '77cd27f0972e068a07875128c1578a640cb33bd68b606dfbd4c193f914e22d06')
  const draw = opsOf('draw')[0]
  const polylines = (draw?.args?.entities ?? []).filter(e => e.type === 'polyline')
  check('D: exactly one polyline', polylines.length, 1)
  check('D: polyline points = degraded builder outline', polylines[0]?.points?.length, built.entities[0].points.length)
  checkPointsClose('D: degraded contour equals builder fillet contour', polylines[0]?.points, built.entities[0].points, 1e-9)
  const after = readState(p.ws)
  const task = after?.tasks?.[p.slug]
  const drawing = task?.drawings?.['交付/测试.dwg']
  const part = drawing?.parts?.[0]
  check('D: stored rootStyle = fillet', part?.rootStyle, 'fillet')
  check('D: stored paramsHash = fillet hash', part?.paramsHash, hashFillet)
  checkDeep('D: drawing summary rootStyle fillet', drawing?.process, {
    value: 'cutting', source: 'user', mode: 'profile', rootStyle: 'fillet', at: part?.at, partId: r.partId,
  })
}

// ============================================================================
// E  additive table:false: no bom_table call, GEAR_TABLE_OMITTED
// ============================================================================

console.log('\n# E  additive table:false')
{
  const p = await preparedWorkspace('e-add', 'G3-ADD')
  internals.resetGearDefaultObservationsForTest()
  const params = { module: 2, teeth: 20, table: false }
  setControl(fingerprintControl(p.targetAbs))
  clearLog()
  const res = await capture(run(p.ws, 'cad_part', { type: 'gear', process: 'additive', mode: 'profile', rootStyle: 'fillet', params, drawing: '交付/测试.dwg' }))
  const r = mustSucceed(res, 'E')
  const log = readLog()
  checkDeep('E: ops = fingerprint + snapshot query + draw only', log.map(e => e.op), ['fingerprint', 'query', 'draw'])
  check('E: no bom_table call', opsOf('bom_table').length, 0)
  check('E: one backupDir request (draw)', backupRequests().length, 1)
  checkSuccessInvariants('E', r)
  checkDeep('E: warning codes', codesFromWarnings(r.warnings), ['GEAR_TABLE_OMITTED'])
  checkIncludes('E: warning text', r.warnings?.[0], '[GEAR_TABLE_OMITTED] additive')
  check('E: meta.table false', r.meta?.table, false)
  checkFalse('E: meta has no tableHandle', Object.prototype.hasOwnProperty.call(r.meta ?? {}, 'tableHandle'))
  checkFalse('E: meta has no tablePositionUsed', Object.prototype.hasOwnProperty.call(r.meta ?? {}, 'tablePositionUsed'))
  check('E: entities = 4 geometry + 2 texts', r.entities, 6)
  check('E: handles length 6', r.handles?.length, 6)
  check('E: geometryHandles length 4', r.geometryHandles?.length, 4)
  check('E: annotationHandles length 2 (no table handle)', r.annotationHandles?.length, 2)
  check('E: annotation handles equal draw text handles', r.annotationHandles?.every(h => h.startsWith('G3D')), true)
  check('E: recorded true', r.recorded, true)
  const after = readState(p.ws)
  const task = after?.tasks?.[p.slug]
  const drawing = task?.drawings?.['交付/测试.dwg']
  const part = drawing?.parts?.[0]
  check('E: stored part exists', part?.id, r.partId)
  check('E: stored process additive', part?.process, 'additive')
  checkDeep('E: stored annotationHandles', part?.annotationHandles, r.annotationHandles)
  checkDeep('E: stored handles geometry', part?.handles, r.geometryHandles)
  checkDeep('E: drawing summary', drawing?.process, {
    value: 'additive', source: 'user', mode: 'profile', rootStyle: 'fillet', at: part?.at, partId: r.partId,
  })
}

// ============================================================================
// F  mode-only profile: null process/source + neutral declaration + no summary
// ============================================================================

console.log('\n# F  mode-only profile')
{
  const p = await preparedWorkspace('f-modeonly', 'G3-MODE')
  internals.resetGearDefaultObservationsForTest()
  const params = { module: 2, teeth: 20 }
  setControl(fingerprintControl(p.targetAbs))
  clearLog()
  const res = await capture(run(p.ws, 'cad_part', { type: 'gear', mode: 'profile', params, drawing: '交付/测试.dwg' }))
  const r = mustSucceed(res, 'F')
  checkDeep('F: op order fingerprint→snapshot query→draw→bom_table', readLog().map(e => e.op), ['fingerprint', 'query', 'draw', 'bom_table'])
  checkSuccessInvariants('F', r)
  checkDeep('F: process echo', r.process, {
    value: null, source: null, mode: 'profile', rootStyle: 'fillet',
    inherited: false, modeSource: 'explicit', rootStyleSource: 'mode-default',
  })
  checkFalse('F: process has no setAt', Object.prototype.hasOwnProperty.call(r.process ?? {}, 'setAt'))
  checkDeep('F: mode/rootStyle', [r.mode, r.rootStyle], ['profile', 'fillet'])
  checkFalse('F: no warnings key', Object.prototype.hasOwnProperty.call(r, 'warnings'))
  checkDeep('F: meta.warningCodes empty', r.meta?.warningCodes, [])
  check('F: bom_table called once (table required under mode-only)', opsOf('bom_table').length, 1)
  check('F: rows are real 12-row table', opsOf('bom_table')[0]?.args?.rows?.length, 12)
  check('F: paramsHash = gearParamsHash(mode-only)', r.paramsHash, partsRecord.gearParamsHash(params, { mode: 'profile', rootStyle: 'fillet', process: null }))
  check('F: paramsHash = frozen c69dd3…', r.paramsHash, 'c69dd3140b37d053fe28b564bf22ef39528a36c3a39a2bd85967b38646282874')
  const texts = (opsOf('draw')[0]?.args?.entities ?? []).filter(e => e.type === 'text').map(e => e.text)
  checkDeep('F: drawn technical text is neutral', texts, ['技术要求', '1. 未注公差按 GB/T 1804-m；去除毛刺，锐边倒钝。'])
  report(!/滚齿|线切割|增材|3D\s*打印|装配|测绘|教学|机加工|切割/.test(texts.join(' ')), 'F: technical text contains no process-family words')
  const after = readState(p.ws)
  const task = after?.tasks?.[p.slug]
  const drawing = task?.drawings?.['交付/测试.dwg']
  const part = drawing?.parts?.[0]
  check('F: stored process null', part?.process, null)
  check('F: stored source null', part?.source, null)
  check('F: stored mode profile', part?.mode, 'profile')
  check('F: stored rootStyle fillet', part?.rootStyle, 'fillet')
  check('F: stored modeSource explicit', part?.modeSource, 'explicit')
  check('F: stored paramsHash', part?.paramsHash, r.paramsHash)
  checkFalse('F: mode-only has no drawings[key].process summary key', Object.prototype.hasOwnProperty.call(drawing ?? {}, 'process'))
  checkFalse('F: mode-only does not invent task.process', Object.prototype.hasOwnProperty.call(task ?? {}, 'process'))
  check('F: recorded true', r.recorded, true)
  checkDeep('F: record', r.record, { task: p.slug, key: '交付/测试.dwg', partId: r.partId })
}

// ============================================================================
// G  defaultProcess + remember; explicit remember; inherited default unchanged
// ============================================================================

console.log('\n# G  remember / default / inherit')
{
  // G1: defaultProcess:true + remember:true — same transaction writes source='default'
  const p1 = await preparedWorkspace('g-default', 'G3-DEF')
  internals.resetGearDefaultObservationsForTest()
  setControl(fingerprintControl(p1.targetAbs))
  clearLog()
  const res1 = await capture(run(p1.ws, 'cad_part', { type: 'gear', defaultProcess: true, remember: true, params: { module: 2, teeth: 20 }, drawing: '交付/测试.dwg' }))
  const r1 = mustSucceed(res1, 'G1')
  checkSuccessInvariants('G1', r1)
  checkDeep('G1: process echo', r1.process, {
    value: 'machining', source: 'default', mode: 'simplified', rootStyle: 'none',
    inherited: false, modeSource: 'process-default', rootStyleSource: 'process-default',
  })
  checkDeep('G1: warning codes', codesFromWarnings(r1.warnings), ['PROCESS_DEFAULT_USED', 'ACCURACY_GRADE_MISSING'])
  checkIncludes('G1: first warning PROCESS_DEFAULT_USED', r1.warnings?.[0], '[PROCESS_DEFAULT_USED] ')
  checkIncludes('G1: second warning ACCURACY_GRADE_MISSING', r1.warnings?.[1], '[ACCURACY_GRADE_MISSING] ')
  const s1 = readState(p1.ws)
  const t1 = s1?.tasks?.[p1.slug]
  const d1 = t1?.drawings?.['交付/测试.dwg']
  const part1 = d1?.parts?.[0]
  check('G1: stored process machining', part1?.process, 'machining')
  check('G1: stored source default', part1?.source, 'default')
  check('G1: stored modeSource process-default', part1?.modeSource, 'process-default')
  checkDeep('G1: task.process written in same transaction', t1?.process, { value: 'machining', source: 'default', setAt: part1?.at })
  check('G1: task.updatedAt = part.at', t1?.updatedAt, part1?.at)
  checkDeep('G1: drawing summary source default', d1?.process, {
    value: 'machining', source: 'default', mode: 'simplified', rootStyle: 'none', at: part1?.at, partId: r1.partId,
  })

  // G2: explicit process + remember:true writes value/source 'user'
  const p2 = await preparedWorkspace('g-remember', 'G3-REM')
  internals.resetGearDefaultObservationsForTest()
  setControl(fingerprintControl(p2.targetAbs))
  clearLog()
  const res2 = await capture(run(p2.ws, 'cad_part', { type: 'gear', process: 'cutting', mode: 'profile', rootStyle: 'fillet', remember: true, params: { module: 2, teeth: 20 }, drawing: '交付/测试.dwg' }))
  const r2 = mustSucceed(res2, 'G2')
  checkSuccessInvariants('G2', r2)
  const s2 = readState(p2.ws)
  const t2 = s2?.tasks?.[p2.slug]
  const part2 = t2?.drawings?.['交付/测试.dwg']?.parts?.[0]
  check('G2: stored source user', part2?.source, 'user')
  checkDeep('G2: task.process explicit remember', t2?.process, { value: 'cutting', source: 'user', setAt: part2?.at })
  check('G2: no warnings (cutting profile fillet)', Object.prototype.hasOwnProperty.call(r2, 'warnings'), false)
  checkDeep('G2: process echo', r2.process, {
    value: 'cutting', source: 'user', mode: 'profile', rootStyle: 'fillet',
    inherited: false, modeSource: 'explicit', rootStyleSource: 'explicit',
  })

  // G3: inherited task default — record source 'task', task.process untouched; then change default elsewhere → PROCESS_CHANGED_ELSEWHERE once; observation follows transaction.
  const p3 = await preparedWorkspace('g-inherit', 'G3-INH', { process: 'cutting' })
  internals.resetGearDefaultObservationsForTest()
  const before3 = readState(p3.ws)
  const originalProcess = before3.tasks[p3.slug].process
  check('G3: premise task process cutting', originalProcess?.value, 'cutting')
  setControl(fingerprintControl(p3.targetAbs))
  clearLog()
  const res3 = await capture(run(p3.ws, 'cad_part', { type: 'gear', params: { module: 2, teeth: 20 }, drawing: '交付/测试.dwg' }))
  const r3 = mustSucceed(res3, 'G3')
  checkSuccessInvariants('G3', r3)
  checkDeep('G3: inherited process echo', r3.process, {
    value: 'cutting', source: 'task', mode: 'profile', rootStyle: 'fillet',
    inherited: true, modeSource: 'process-default', rootStyleSource: 'process-default', setAt: originalProcess.setAt,
  })
  checkFalse('G3: inherited cutting has no warnings', Object.prototype.hasOwnProperty.call(r3, 'warnings'))
  let s3 = readState(p3.ws)
  let t3 = s3?.tasks?.[p3.slug]
  let d3 = t3?.drawings?.['交付/测试.dwg']
  let part3 = d3?.parts?.[0]
  check('G3: stored process cutting', part3?.process, 'cutting')
  check('G3: stored source task', part3?.source, 'task')
  checkDeep('G3: task.process unchanged by inherited call', t3?.process, originalProcess)
  checkDeep('G3: summary source task', d3?.process, { value: 'cutting', source: 'task', mode: 'profile', rootStyle: 'fillet', at: part3?.at, partId: r3.partId })

  // Simulate ANOTHER window changing the task default: rewrite the state file
  // directly with a newer setAt (this process's observation window still holds
  // the old setAt; cad_workspace begin would have refreshed it in-process).
  s3 = readState(p3.ws)
  const changedProcess = { value: 'machining', source: 'user', setAt: new Date(Date.now() + 5000).toISOString() }
  s3.tasks[p3.slug].process = changedProcess
  s3.tasks[p3.slug].updatedAt = changedProcess.setAt
  internals.writeWorkspaceState(cadRoot(p3.ws), s3)
  t3 = readState(p3.ws)?.tasks?.[p3.slug]
  check('G3: new task default machining', changedProcess?.value, 'machining')
  checkTrue('G3: new setAt differs from observed', changedProcess?.setAt !== originalProcess.setAt)
  check('G3: drawings survive default change', t3?.drawings?.['交付/测试.dwg']?.parts?.length, 1)
  clearLog()
  const res4 = await capture(run(p3.ws, 'cad_part', { type: 'gear', params: { module: 2, teeth: 20 }, drawing: '交付/测试.dwg' }))
  const r4 = mustSucceed(res4, 'G4')
  checkSuccessInvariants('G4', r4)
  checkDeep('G4: warning codes PROCESS_CHANGED_ELSEWHERE then accuracy', codesFromWarnings(r4.warnings), ['PROCESS_CHANGED_ELSEWHERE', 'ACCURACY_GRADE_MISSING'])
  checkIncludes('G4: PROCESS_CHANGED_ELSEWHERE warning', r4.warnings?.[0], '[PROCESS_CHANGED_ELSEWHERE]')
  check('G4: echo value machining', r4.process?.value, 'machining')
  check('G4: echo source task', r4.process?.source, 'task')
  check('G4: echo inherited true', r4.process?.inherited, true)
  check('G4: echo setAt = new default setAt', r4.process?.setAt, changedProcess?.setAt)
  check('G4: mode simplified', r4.mode, 'simplified')
  s3 = readState(p3.ws)
  t3 = s3?.tasks?.[p3.slug]
  d3 = t3?.drawings?.['交付/测试.dwg']
  check('G4: parts appended (2 total)', d3?.parts?.length, 2)
  check('G4: old part still intact', d3?.parts?.[0]?.id, part3?.id)
  check('G4: new part process machining', d3?.parts?.[1]?.process, 'machining')
  check('G4: new part source task', d3?.parts?.[1]?.source, 'task')
  check('G4: new part mode simplified', d3?.parts?.[1]?.mode, 'simplified')
  check('G4: new part rootStyle none', d3?.parts?.[1]?.rootStyle, 'none')
  checkDeep('G4: task.process still new default', t3?.process, changedProcess)
  checkFalse('G4: multi-part drawing drops single-active summary', Object.prototype.hasOwnProperty.call(d3 ?? {}, 'process'))

  // Third call without another change: observation was updated from the transaction, no repeated warning.
  clearLog()
  const res5 = await capture(run(p3.ws, 'cad_part', { type: 'gear', params: { module: 2, teeth: 20 }, drawing: '交付/测试.dwg' }))
  const r5 = mustSucceed(res5, 'G5')
  checkSuccessInvariants('G5', r5)
  checkDeep('G5: no repeated PROCESS_CHANGED_ELSEWHERE', codesFromWarnings(r5.warnings), ['ACCURACY_GRADE_MISSING'])
  check('G5: parts appended (3 total)', readState(p3.ws)?.tasks?.[p3.slug]?.drawings?.['交付/测试.dwg']?.parts?.length, 3)
}

// ============================================================================
// I  custom absolute tablePosition is never transformed
// ============================================================================

console.log('\n# I  custom absolute tablePosition under position/rotation/scale')
{
  const p = await preparedWorkspace('i-tablepos', 'G3-POS')
  internals.resetGearDefaultObservationsForTest()
  const params = { module: 2, teeth: 20, tablePosition: [123.5, -45.25] }
  const built = partsGear.buildGearV2(params, { process: 'machining', mode: 'simplified', rootStyle: 'none' })
  const placed = partsHelpers.placeEntities(built.entities, { position: [10, 20], rotation: 90, scale: 2 })
  setControl(fingerprintControl(p.targetAbs))
  clearLog()
  const res = await capture(run(p.ws, 'cad_part', { type: 'gear', process: 'machining', mode: 'simplified', params, position: [10, 20], rotation: 90, scale: 2, drawing: '交付/测试.dwg' }))
  const r = mustSucceed(res, 'I')
  checkSuccessInvariants('I', r)
  const bom = opsOf('bom_table')[0]
  checkDeep('I: absolute tablePosition used verbatim', bom?.args?.insertion, [123.5, -45.25])
  checkDeep('I: meta.tablePositionUsed = echo of absolute position', r.meta?.tablePositionUsed, [123.5, -45.25])
  checkDeep('I: position echoed', r.position, [10, 20])
  check('I: rotation echoed', r.rotation, 90)
  check('I: scale echoed', r.scale, 2)
  checkDeep('I: localBounds still local geometry bounds (48x48)', r.localBounds, { width: 48, height: 48 })
  const entities = opsOf('draw')[0]?.args?.entities ?? []
  checkDeep('I: geometry circle centers are placed at [10,20]', entities.filter(e => e.type === 'circle').map(e => e.center), [[10, 20], [10, 20], [10, 20]])
  checkDeep('I: geometry circle radii scaled ×2', entities.filter(e => e.type === 'circle').map(e => e.radius), [44, 35, 40])
  checkPointsClose('I: placed horizontal centerline rotated 90°', [entities[3]?.start, entities[3]?.end], [[10, -28], [10, 68]], 1e-9)
  checkDeep('I: placed entity count still 7', entities.length, placed.length)
}

// ============================================================================
// J  tablePositionUsed: valid written.insertion wins; invalid echo falls back
// ============================================================================

console.log('\n# J  tablePositionUsed echo / fallback')
{
  const p = await preparedWorkspace('j-echo', 'G3-ECHO')
  internals.resetGearDefaultObservationsForTest()
  setControl({ ...fingerprintControl(p.targetAbs), bom_table: 'echoInsertion' })
  clearLog()
  const res = await capture(run(p.ws, 'cad_part', { type: 'gear', process: 'machining', mode: 'simplified', params: { module: 2, teeth: 20 }, drawing: '交付/测试.dwg' }))
  const r = mustSucceed(res, 'J1')
  checkSuccessInvariants('J1', r)
  checkDeep('J1: requested insertion is still [29,24]', opsOf('bom_table')[0]?.args?.insertion, [29, 24])
  checkDeep('J1: meta.tablePositionUsed prefers valid worker echo', r.meta?.tablePositionUsed, [111.5, 222.5])

  const p2 = await preparedWorkspace('j-fallback', 'G3-ECHO2')
  internals.resetGearDefaultObservationsForTest()
  setControl({ ...fingerprintControl(p2.targetAbs), bom_table: 'invalidEchoInsertion' })
  clearLog()
  const res2 = await capture(run(p2.ws, 'cad_part', { type: 'gear', process: 'machining', mode: 'simplified', params: { module: 2, teeth: 20 }, drawing: '交付/测试.dwg' }))
  const r2 = mustSucceed(res2, 'J2')
  checkSuccessInvariants('J2', r2)
  checkDeep('J2: requested insertion', opsOf('bom_table')[0]?.args?.insertion, [29, 24])
  checkDeep('J2: meta.tablePositionUsed falls back to requested insertion', r2.meta?.tablePositionUsed, [29, 24])
}

// ============================================================================
// K  validation / error preflight: zero worker, zero backup, zero state write
// ============================================================================

console.log('\n# K  validation / build error preflight (zero worker)')
{
  const p = await preparedWorkspace('k-errors', 'G3-ERR')
  internals.resetGearDefaultObservationsForTest()
  setControl(fingerprintControl(p.targetAbs))
  clearLog()
  const beforeState = stateText(p.ws)
  const beforeTree = listTree(p.ws)

  async function expectPreflight(label, args, code, reason, messagePart) {
    clearLog()
    const res = await capture(run(p.ws, 'cad_part', args))
    report(!res.ok, `${label}: throws`)
    if (res.ok) return
    check(`${label}: error.code`, res.error?.code, code)
    if (reason !== undefined) check(`${label}: error.reason`, res.error?.reason, reason)
    if (messagePart) checkIncludes(`${label}: message`, res.error?.message, messagePart)
    check(`${label}: zero worker calls`, readLog().length, 0)
    check(`${label}: no backupDir request`, backupRequests().length, 0)
    check(`${label}: state bytes unchanged`, stateText(p.ws), beforeState)
    checkDeep(`${label}: workspace tree unchanged`, listTree(p.ws), beforeTree)
  }

  await expectPreflight('K-invalid-module', { type: 'gear', process: 'machining', params: { module: -1 } }, 'INVALID_ARGUMENT', 'INVALID_MODULE', '[INVALID_ARGUMENT] INVALID_MODULE')
  await expectPreflight('K-table-required', { type: 'gear', process: 'machining', params: { module: 2, teeth: 20, table: false } }, 'INVALID_ARGUMENT', 'TABLE_REQUIRED', 'TABLE_REQUIRED')
  await expectPreflight('K-tooth-tip-too-thin', { type: 'gear', process: 'additive', mode: 'profile', rootStyle: 'none', params: { module: 2, teeth: 20, profileShift: 1 } }, 'INVALID_ARGUMENT', 'TOOTH_TIP_TOO_THIN', 'TOOTH_TIP_TOO_THIN')
  await expectPreflight('K-root-transition-infeasible', { type: 'gear', process: 'cutting', mode: 'profile', rootStyle: 'fillet', params: { module: 2, teeth: 30, profileShift: 0.3, pressureAngle: 25 } }, 'INVALID_ARGUMENT', 'ROOT_TRANSITION_INFEASIBLE', 'ROOT_TRANSITION_INFEASIBLE')
  await expectPreflight('K-profile-vertex-limit', { type: 'gear', process: 'cutting', mode: 'profile', rootStyle: 'fillet', params: { module: 2, teeth: 120, pointsPerFlank: 16 } }, 'INVALID_ARGUMENT', 'PROFILE_VERTEX_LIMIT_EXCEEDED', 'PROFILE_VERTEX_LIMIT_EXCEEDED')

  // redrawHandles (G4 contract): passes resolve/validate → target preflight
  // fingerprint (read-only) → no matching parts record → fallback read-only
  // bbox query → this fake reports the handles missing → REDRAW_UNAVAILABLE,
  // zero draw/backup/state write (only read-only worker calls happened).
  clearLog()
  const redraw = await capture(run(p.ws, 'cad_part', { type: 'gear', process: 'machining', params: { module: 2, teeth: 20 }, redrawHandles: ['A1'], drawing: '交付/测试.dwg' }))
  report(!redraw.ok, 'K-redraw: throws')
  check('K-redraw: error.code', redraw.error?.code, 'REDRAW_UNAVAILABLE')
  checkIncludes('K-redraw: message prefix', redraw.error?.message, '[REDRAW_UNAVAILABLE]')
  checkDeep('K-redraw: only read-only fingerprint + query calls', readLog().map(e => e.op), ['fingerprint', 'query'])
  const redrawQuery = readLog().find(e => e.op === 'query')
  check('K-redraw: query is bbox over the requested handle', `${redrawQuery?.args?.what}/${JSON.stringify(redrawQuery?.args?.handles)}`, 'bbox/["A1"]')
  check('K-redraw: zero draw calls', readLog().filter(e => e.op === 'draw').length, 0)
  check('K-redraw: zero bom_table calls', readLog().filter(e => e.op === 'bom_table').length, 0)
  check('K-redraw: zero backupDir requests', backupRequests().length, 0)
  check('K-redraw: state bytes unchanged', stateText(p.ws), beforeState)
  checkDeep('K-redraw: workspace tree unchanged', listTree(p.ws), beforeTree)

  // state has no parts for any of the rejected calls
  const afterState = readState(p.ws)
  checkFalse('K: rejected calls wrote no drawings', Object.prototype.hasOwnProperty.call(afterState?.tasks?.[p.slug] ?? {}, 'drawings'))
  checkFalse('K: rejected calls wrote no task.process', Object.prototype.hasOwnProperty.call(afterState?.tasks?.[p.slug] ?? {}, 'process'))
}

// ============================================================================
// L  record target preflight failures → GEAR_RECORD_TARGET_UNRESOLVED
// ============================================================================

console.log('\n# L  record target preflight failures')
{
  const outsideFile = path.join(tempDir, 'outside-target.dwg')
  writeFileSync(outsideFile, 'fake outside dwg', 'utf8')

  {
    // Each case prepares its own paths, then installs the fake fingerprint control.
    const mk = async (label, controlFn, ops, includes) => {
      const p = await preparedWorkspace(`l2-${label}`, 'G3-TGT')
      const control = await controlFn(p)
      setControl(control)
      clearLog()
      const beforeState = stateText(p.ws)
      const beforeTree = listTree(p.ws)
      const res = await capture(run(p.ws, 'cad_part', { type: 'gear', process: 'machining', mode: 'simplified', params: { module: 2, teeth: 20 }, drawing: '交付/测试.dwg' }))
      report(!res.ok, `L2-${label}: throws`)
      if (!res.ok) {
        check(`L2-${label}: code`, res.error?.code, 'GEAR_RECORD_TARGET_UNRESOLVED')
        checkTrue(`L2-${label}: message prefix`, typeof res.error?.message === 'string' && res.error.message.startsWith('[GEAR_RECORD_TARGET_UNRESOLVED] '))
        if (includes) checkIncludes(`L2-${label}: reason text`, res.error?.message, includes)
      }
      const log = readLog()
      checkDeep(`L2-${label}: worker ops`, log.map(e => e.op), ops)
      check(`L2-${label}: zero backupDir requests`, backupRequests().length, 0)
      check(`L2-${label}: state bytes unchanged`, stateText(p.ws), beforeState)
      checkDeep(`L2-${label}: workspace tree unchanged`, listTree(p.ws), beforeTree)
      const after = readState(p.ws)
      const task = after?.current ? after.tasks?.[after.current] : null
      if (task) checkFalse(`L2-${label}: task default untouched`, task.process !== undefined && task.process !== null)
      if (ops.length > 0) check(`L2-${label}: fingerprint receives drawing arg`, log[0]?.args?.drawing, '交付/测试.dwg')
    }

    await mk('saved-false', p => fingerprintControl(p.targetAbs, { saved: false }), ['fingerprint'], '尚未保存')
    await mk('outside-task', p => fingerprintControl(outsideFile), ['fingerprint'], '不在当前任务目录内')
    await mk('middle-dir', p => fingerprintControl(p.midFile), ['fingerprint'], '不在当前任务')
    await mk('txt-extension', p => fingerprintControl(p.txtFile), ['fingerprint'], '不是 .dwg/.dxf')
    await mk('fingerprint-empty', () => ({ fingerprint: { mode: 'empty' } }), ['fingerprint'], '没有返回可用结果')
    await mk('fingerprint-fail', () => ({ fingerprint: { mode: 'fail' } }), ['fingerprint'], 'fingerprint 调用失败')
    await mk('missing-file', p => fingerprintControl(path.join(p.deliverDir, '不存在.dwg')), ['fingerprint'], '不存在或无法解析真实路径')
    await mk('relative-path', p => fingerprintControl('交付/测试.dwg'), ['fingerprint'], '不是绝对路径')
    await mk('dotdot-alias', p => fingerprintControl(`${p.deliverDir}\\..\\中间\\scratch.dwg`), ['fingerprint'], "'..' 回溯段")
    await mk('missing-path', p => ({ fingerprint: { mode: 'ok', saved: true } }), ['fingerprint'], 'fingerprint.path 为空')

    // no current task (state file exists, current null) → no worker call at all
    {
      const p = await preparedWorkspace('l-current-null', 'G3-TGT')
      const st = readState(p.ws)
      st.current = null
      internals.writeWorkspaceState(cadRoot(p.ws), st)
      setControl(fingerprintControl(p.targetAbs))
      clearLog()
      const beforeState = stateText(p.ws)
      const beforeTree = listTree(p.ws)
      const res = await capture(run(p.ws, 'cad_part', { type: 'gear', process: 'machining', mode: 'simplified', params: { module: 2, teeth: 20 }, drawing: '交付/测试.dwg' }))
      report(!res.ok, 'L2-no-current: throws')
      check('L2-no-current: code', res.error?.code, 'GEAR_RECORD_TARGET_UNRESOLVED')
      checkIncludes('L2-no-current: reason text', res.error?.message, '没有活动任务')
      check('L2-no-current: zero worker calls', readLog().length, 0)
      check('L2-no-current: state bytes unchanged', stateText(p.ws), beforeState)
      checkDeep('L2-no-current: tree unchanged', listTree(p.ws), beforeTree)
    }

    // no state file at all
    {
      const ws = newWorkspace('l-no-state')
      setControl({})
      clearLog()
      const res = await capture(run(ws, 'cad_part', { type: 'gear', process: 'machining', mode: 'simplified', params: { module: 2, teeth: 20 }, drawing: '交付/测试.dwg' }))
      report(!res.ok, 'L2-no-state: throws')
      check('L2-no-state: code', res.error?.code, 'GEAR_RECORD_TARGET_UNRESOLVED')
      checkIncludes('L2-no-state: reason text', res.error?.message, '状态文件不存在')
      check('L2-no-state: zero worker calls', readLog().length, 0)
      check('L2-no-state: no state file created', stateText(ws), null)
      checkDeep('L2-no-state: nothing created in workspace', listTree(ws), [])
    }

    // corrupt state file is read-only rejected and left intact
    {
      const p = await preparedWorkspace('l-corrupt', 'G3-TGT')
      writeFileSync(stateFile(p.ws), '{ this is not json', 'utf8')
      setControl(fingerprintControl(p.targetAbs))
      clearLog()
      const beforeState = stateText(p.ws)
      const beforeTree = listTree(p.ws)
      const res = await capture(run(p.ws, 'cad_part', { type: 'gear', process: 'machining', mode: 'simplified', params: { module: 2, teeth: 20 }, drawing: '交付/测试.dwg' }))
      report(!res.ok, 'L2-corrupt-state: throws')
      check('L2-corrupt-state: code', res.error?.code, 'GEAR_RECORD_TARGET_UNRESOLVED')
      checkIncludes('L2-corrupt-state: reason text', res.error?.message, '状态不可读')
      check('L2-corrupt-state: zero worker calls', readLog().length, 0)
      check('L2-corrupt-state: state bytes unchanged', stateText(p.ws), beforeState)
      checkDeep('L2-corrupt-state: tree unchanged', listTree(p.ws), beforeTree)
    }

    // current task folder missing → unresolved, zero worker
    {
      const p = await preparedWorkspace('l-missing-dir', 'G3-TGT')
      rmSync(p.taskDir, { recursive: true, force: true })
      setControl(fingerprintControl(p.targetAbs))
      clearLog()
      const beforeState = stateText(p.ws)
      const res = await capture(run(p.ws, 'cad_part', { type: 'gear', process: 'machining', mode: 'simplified', params: { module: 2, teeth: 20 }, drawing: '交付/测试.dwg' }))
      report(!res.ok, 'L2-missing-task-dir: throws')
      check('L2-missing-task-dir: code', res.error?.code, 'GEAR_RECORD_TARGET_UNRESOLVED')
      checkIncludes('L2-missing-task-dir: reason text', res.error?.message, '目录不存在')
      check('L2-missing-task-dir: zero worker calls', readLog().length, 0)
      check('L2-missing-task-dir: state bytes unchanged', stateText(p.ws), beforeState)
      checkFalse('L2-missing-task-dir: task folder was NOT recreated', existsSync(p.taskDir))
    }
  }
}

// ============================================================================
// M  failure cleanup / atomicity
// ============================================================================

console.log('\n# M  failure cleanup and atomicity')
{
  /** Prepare + run one expected failure with strict control; returns {p, res, drawLog, editLog, bomLog, log}. */
  async function runFailure(label, control, argsExtra = {}) {
    const p = await preparedWorkspace(`m-${label}`, `G3-${label}`.slice(0, 30))
    internals.resetGearDefaultObservationsForTest()
    setControl({ ...fingerprintControl(p.targetAbs), ...control })
    clearLog()
    const beforeState = stateText(p.ws)
    const beforeTree = listTree(p.ws)
    const res = await capture(run(p.ws, 'cad_part', {
      type: 'gear', process: 'machining', mode: 'simplified', params: { module: 2, teeth: 20 }, drawing: '交付/测试.dwg', ...argsExtra,
    }))
    return { p, res, beforeState, beforeTree, log: readLog() }
  }
  function statusCheck(label, ctx) {
    report(!ctx.res.ok, `${label}: rejects (no ok:true)`)
    check(`${label}: exactly one request carries backupDir`, ctx.log.filter(hasBackup).length, 1)
    checkTrue(`${label}: backupDir only on draw`, ctx.log.filter(hasBackup).every(e => e.op === 'draw'))
    check(`${label}: state bytes unchanged (no record, no remember)`, stateText(ctx.p.ws), ctx.beforeState)
    const after = readState(ctx.p.ws)
    const task = after?.tasks?.[ctx.p.slug]
    checkFalse(`${label}: no drawings written`, Object.prototype.hasOwnProperty.call(task ?? {}, 'drawings'))
    checkFalse(`${label}: no task.process written`, Object.prototype.hasOwnProperty.call(task ?? {}, 'process'))
  }

  // M1 draw partial (failed[] non-empty + fewer created): delete created handles, no table.
  {
    const ctx = await runFailure('draw-partial', { draw: 'partial' }, { remember: true })
    statusCheck('M1', ctx)
    check('M1: error.code', ctx.res.error?.code, 'GEOMETRY_CREATE_FAILED')
    checkIncludes('M1: error message mentions uncompleted draw', ctx.res.error?.message, '本次 draw 未完整成功')
  // G4.3 round 2: empty-store fake → snapshot query before draw, after-failure
  // query yields appeared=[] (cannot prove) → fallback cleans the known handles.
  checkDeep('M1: op order fingerprint→snapshot query→draw→after-query→edit', ctx.log.map(e => e.op), ['fingerprint', 'query', 'draw', 'query', 'edit'])
    const drawLog = ctx.log.find(e => e.op === 'draw')
    const editLog = ctx.log.find(e => e.op === 'edit')
    const createdCount = (drawLog?.args?.entities ?? []).length - 1
    check('M1: edit deletes only created (short) handles', editLog?.args?.handles?.length, drawLog?.args?.entities?.length - 1)
    check('M1: edit handles = created handles from draw', editLog?.args?.handles?.length, createdCount)
    report((editLog?.args?.handles ?? []).every(h => h.startsWith('G3D') && h === h.toUpperCase()), 'M1: edit handles uppercase from draw')
    check('M1: edit action delete', editLog?.args?.action, 'delete')
    check('M1: edit drawing passthrough', editLog?.args?.drawing, '交付/测试.dwg')
    checkFalse('M1: edit has no backupDir', Object.prototype.hasOwnProperty.call(editLog?.args ?? {}, 'backupDir'))
    check('M1: no bom_table after failed draw', ctx.log.filter(e => e.op === 'bom_table').length, 0)
    checkFalse('M1: cleanup succeeded (no CLEANUP_FAILED)', String(ctx.res.error?.message ?? '').includes('[CLEANUP_FAILED]'))
  }

  // M2 created count mismatch without failed[]: hard failure, cleanup created handles.
  {
    const ctx = await runFailure('draw-short', { draw: 'short' }, { remember: true })
    statusCheck('M2', ctx)
    check('M2: error.code', ctx.res.error?.code, 'GEOMETRY_CREATE_FAILED')
  checkDeep('M2: ops fingerprint→snapshot query→draw→after-query→edit', ctx.log.map(e => e.op), ['fingerprint', 'query', 'draw', 'query', 'edit'])
    const editLog = ctx.log.find(e => e.op === 'edit')
    check('M2: edit called with created handle count (n-1)', editLog?.args?.handles?.length, 6)
    checkFalse('M2: edit has no backupDir', Object.prototype.hasOwnProperty.call(editLog?.args ?? {}, 'backupDir'))
    check('M2: no bom_table', ctx.log.filter(e => e.op === 'bom_table').length, 0)
  }

  // M3 empty created handle: hard failure, only valid handles cleaned.
  {
    const ctx = await runFailure('draw-empty-handle', { draw: 'emptyHandle' }, { remember: true })
    statusCheck('M3', ctx)
    check('M3: error.code', ctx.res.error?.code, 'GEOMETRY_CREATE_FAILED')
    checkIncludes('M3: message mentions empty handle', ctx.res.error?.message, '空句柄')
    checkIncludes('M3: message flags the unaddressable created item as possibly residual', ctx.res.error?.message, '无法通过 edit 定位，可能残留')
  checkDeep('M3: ops fingerprint→snapshot query→draw→after-query→edit', ctx.log.map(e => e.op), ['fingerprint', 'query', 'draw', 'query', 'edit'])
    const editLog = ctx.log.find(e => e.op === 'edit')
    check('M3: edit handles exclude the empty handle', editLog?.args?.handles?.length, 6)
    report((editLog?.args?.handles ?? []).every(h => typeof h === 'string' && h.trim() !== ''), 'M3: no empty handle sent to edit')
  }

  // M4 draw top-level worker failure: throws, no bom_table/edit (no handles known).
  {
    const ctx = await runFailure('draw-fail', { draw: 'fail' }, { remember: true })
    report(!ctx.res.ok, 'M4: rejects')
    check('M4: exactly one backupDir request (the failed draw)', ctx.log.filter(hasBackup).length, 1)
  checkDeep('M4: ops fingerprint→snapshot query→draw→after-query (empty store, no edit)', ctx.log.map(e => e.op), ['fingerprint', 'query', 'draw', 'query'])
    check('M4: state bytes unchanged', stateText(ctx.p.ws), ctx.beforeState)
    checkIncludes('M4: worker message preserved', ctx.res.error?.message, 'simulated G3 draw failure')
  }

  // M5 bom_table top-level failure: clean draw handles, no record. Only one backupDir (draw).
  {
    const ctx = await runFailure('bom-fail', { bom_table: 'fail' }, { remember: true })
    statusCheck('M5', ctx)
  checkDeep('M5: ops fingerprint→snapshot query→draw→bom_table→after-query→edit', ctx.log.map(e => e.op), ['fingerprint', 'query', 'draw', 'bom_table', 'query', 'edit'])
    const drawLog = ctx.log.find(e => e.op === 'draw')
    const bomLog = ctx.log.find(e => e.op === 'bom_table')
    const editLog = ctx.log.find(e => e.op === 'edit')
    checkFalse('M5: bom_table has no backupDir', hasBackup(bomLog))
    check('M5: cleanup handles = draw handles', editLog?.args?.handles?.length, drawLog?.args?.entities?.length)
    report(!(editLog?.args?.handles ?? []).some(h => h.startsWith('G3T')), 'M5: no table handle exists to clean')
    checkIncludes('M5: worker error preserved', ctx.res.error?.message, 'simulated G3 bom_table failure')
    checkFalse('M5: no cleanup failure note', String(ctx.res.error?.message ?? '').includes('[CLEANUP_FAILED]'))
  }

  // M6a bom_table returns layer '0' (success payload, invalid contract): cleanup draw handles + returned table handle.
  {
    const ctx = await runFailure('bom-bad-layer', { bom_table: 'badLayer' }, { remember: true })
    statusCheck('M6a', ctx)
    check('M6a: error.code', ctx.res.error?.code, 'TABLE_CREATE_FAILED')
    checkIncludes('M6a: message layer detail', ctx.res.error?.message, 'layer="0"')
  checkDeep('M6a: ops fingerprint→snapshot query→draw→bom_table→edit', ctx.log.map(e => e.op), ['fingerprint', 'query', 'draw', 'bom_table', 'edit'])
    const drawLog = ctx.log.find(e => e.op === 'draw')
    const editLog = ctx.log.find(e => e.op === 'edit')
    const handles = editLog?.args?.handles ?? []
    check('M6a: cleanup handles = draw handles + table handle', handles.length, drawLog?.args?.entities?.length + 1)
    checkMatch('M6a: returned table handle included in cleanup', handles[handles.length - 1], /^G3T\d+$/)
    report(handles.slice(0, -1).every(h => h.startsWith('G3D')), 'M6a: draw handles included in cleanup')
    checkFalse('M6a: edit has no backupDir', Object.prototype.hasOwnProperty.call(editLog?.args ?? {}, 'backupDir'))
    check('M6a: exactly one backupDir (draw)', ctx.log.filter(hasBackup).length, 1)
  }

  // M6b bom_table missing cells (rowsCompleted/cellsWritten short): cleanup incl table handle.
  {
    const ctx = await runFailure('bom-missing-cells', { bom_table: 'missingCells' }, { remember: true })
    statusCheck('M6b', ctx)
    check('M6b: error.code', ctx.res.error?.code, 'TABLE_CREATE_FAILED')
    checkIncludes('M6b: message rowsCompleted detail', ctx.res.error?.message, 'rowsCompleted=11')
    const editLog = ctx.log.find(e => e.op === 'edit')
    checkMatch('M6b: table handle cleaned', editLog?.args?.handles?.[editLog?.args?.handles?.length - 1], /^G3T\d+$/)
    check('M6b: handles = draw 7 + table 1', editLog?.args?.handles?.length, 8)
  }

  // M6c bom_table missing handle: cleanup only draw handles.
  {
    const ctx = await runFailure('bom-no-handle', { bom_table: 'noHandle' }, { remember: true })
    statusCheck('M6c', ctx)
    check('M6c: error.code', ctx.res.error?.code, 'TABLE_CREATE_FAILED')
    checkIncludes('M6c: message mentions handle', ctx.res.error?.message, 'handle')
    checkIncludes('M6c: message flags the handle-less TABLE as possibly residual', ctx.res.error?.message, 'TABLE 未返回可用句柄')
    const drawLog = ctx.log.find(e => e.op === 'draw')
    const editLog = ctx.log.find(e => e.op === 'edit')
    check('M6c: cleanup only draw handles', editLog?.args?.handles?.length, drawLog?.args?.entities?.length)
    report(!(editLog?.args?.handles ?? []).some(h => h.startsWith('G3T')), 'M6c: no table handle in cleanup')
  }

  // M6d bom_table wrong columns: cleanup incl table handle.
  {
    const ctx = await runFailure('bom-wrong-columns', { bom_table: 'wrongColumns' }, { remember: true })
    statusCheck('M6d', ctx)
    check('M6d: error.code', ctx.res.error?.code, 'TABLE_CREATE_FAILED')
    checkIncludes('M6d: message columns detail', ctx.res.error?.message, 'columns=2')
    const editLog = ctx.log.find(e => e.op === 'edit')
    checkMatch('M6d: table handle cleaned', editLog?.args?.handles?.[editLog?.args?.handles?.length - 1], /^G3T\d+$/)
  }

  // M7 commit-stage failure: state is readable for preflight but drawings container is malformed → helper throws WORKSPACE_STATE_CORRUPT; cleanup all handles incl table; state bytes untouched (no record; remember not applied).
  {
    const p = await preparedWorkspace('m-commit', 'G3-COMMIT')
    internals.resetGearDefaultObservationsForTest()
    const oldDefault = { value: 'reference', source: 'user', setAt: '2026-01-01T00:00:00.000Z' }
    const seeded = readState(p.ws)
    seeded.tasks[p.slug].process = oldDefault
    seeded.tasks[p.slug].drawings = 'corrupt-drawings-not-an-object'
    internals.writeWorkspaceState(cadRoot(p.ws), seeded)
    setControl(fingerprintControl(p.targetAbs))
    clearLog()
    const beforeState = stateText(p.ws)
    const res = await capture(run(p.ws, 'cad_part', {
      type: 'gear', process: 'cutting', mode: 'profile', rootStyle: 'fillet', remember: true,
      params: { module: 2, teeth: 20 }, drawing: '交付/测试.dwg',
    }))
    report(!res.ok, 'M7: commit failure rejects (no ok:true)')
    check('M7: original error.code preserved (WORKSPACE_STATE_CORRUPT)', res.error?.code, 'WORKSPACE_STATE_CORRUPT')
    checkIncludes('M7: original message preserved (drawings)', res.error?.message, 'drawings')
  checkDeep('M7: ops fingerprint→snapshot query→draw→bom_table→edit', readLog().map(e => e.op), ['fingerprint', 'query', 'draw', 'bom_table', 'edit'])
    const editLog = opsOf('edit')[0]
    const tableHandle = /^G3T\d+$/.test(String(editLog?.args?.handles?.[editLog?.args?.handles?.length - 1])) ? editLog.args.handles[editLog.args.handles.length - 1] : null
    check('M7: edit handles = 6 draw + 1 table', editLog?.args?.handles?.length, 7)
    checkTrue('M7: table handle included in cleanup', typeof tableHandle === 'string')
    checkDeep('M7: table handle included in cleanup handles', editLog?.args?.handles?.slice(-1), tableHandle ? [tableHandle] : [])
    checkFalse('M7: edit has no backupDir', Object.prototype.hasOwnProperty.call(editLog?.args ?? {}, 'backupDir'))
    check('M7: exactly one backupDir request', backupRequests().length, 1)
    check('M7: state bytes unchanged (no part, remember not applied)', stateText(p.ws), beforeState)
    const after = readState(p.ws)
    checkDeep('M7: task.process still old reference default', after?.tasks?.[p.slug]?.process, oldDefault)
    check('M7: drawings container still the injected malformed value', after?.tasks?.[p.slug]?.drawings, 'corrupt-drawings-not-an-object')
    checkFalse('M7: cleanup succeeded (no CLEANUP_FAILED note)', String(res.error?.message ?? '').includes('[CLEANUP_FAILED]'))
  }

  // M8 cleanup itself fails: original error kept, message explicitly says cleanup failed and lists residual handles.
  {
    const ctx = await runFailure('cleanup-fails', { draw: 'partial', edit: 'fail' }, { remember: true })
    report(!ctx.res.ok, 'M8: rejects')
    check('M8: error.code preserved (GEOMETRY_CREATE_FAILED)', ctx.res.error?.code, 'GEOMETRY_CREATE_FAILED')
    checkTrue('M8: error.cleanupFailed true', ctx.res.error?.cleanupFailed === true)
    checkIncludes('M8: original failure text preserved', ctx.res.error?.message, '本次 draw 未完整成功')
    checkIncludes('M8: message names cleanup failure', ctx.res.error?.message, '[CLEANUP_FAILED]')
    checkIncludes('M8: message says residual possible', ctx.res.error?.message, '可能残留')
    const editLog = ctx.log.find(e => e.op === 'edit')
    const residual = Array.isArray(ctx.res.error?.cleanupResidualHandles) ? ctx.res.error.cleanupResidualHandles : []
    check('M8: residual handles = edit handles', residual.length, editLog?.args?.handles?.length)
    report(residual.every(h => ctx.res.error?.message?.includes(h)), 'M8: every residual handle is named in the message')
    check('M8: residual handles are the created (n-1) handles', residual.length, 6)
    check('M8: state bytes unchanged', stateText(ctx.p.ws), ctx.beforeState)
    check('M8: one backupDir only', ctx.log.filter(hasBackup).length, 1)
  }

  // M9 cleanup partial (edit returns failedCount=1): same explicit cleanup-failure reporting.
  {
    const ctx = await runFailure('cleanup-partial', { bom_table: 'badLayer', edit: 'partial' }, { remember: true })
    report(!ctx.res.ok, 'M9: rejects')
    check('M9: error.code preserved (TABLE_CREATE_FAILED)', ctx.res.error?.code, 'TABLE_CREATE_FAILED')
    checkTrue('M9: error.cleanupFailed true', ctx.res.error?.cleanupFailed === true)
    checkIncludes('M9: message names cleanup failure', ctx.res.error?.message, '[CLEANUP_FAILED]')
    checkIncludes('M9: message includes okCount/failedCount detail', ctx.res.error?.message, 'failedCount=1')
    check('M9: residual handles = 7 draw + 1 table', ctx.res.error?.cleanupResidualHandles?.length, 8)
    check('M9: state bytes unchanged', stateText(ctx.p.ws), ctx.beforeState)
  }

  // M10 DSH_AUTO_CAD_NO_BACKUP=1: no backupDir anywhere, backup null, still recorded.
  {
    const p = await preparedWorkspace('m-nobackup', 'G3-NOBACK')
    internals.resetGearDefaultObservationsForTest()
    setControl(fingerprintControl(p.targetAbs))
    clearLog()
    process.env.DSH_AUTO_CAD_NO_BACKUP = '1'
    let res
    try {
      res = await capture(run(p.ws, 'cad_part', { type: 'gear', process: 'machining', mode: 'simplified', params: { module: 2, teeth: 20 }, drawing: '交付/测试.dwg' }))
    } finally {
      delete process.env.DSH_AUTO_CAD_NO_BACKUP
    }
    const r = mustSucceed(res, 'M10')
    checkSuccessInvariants('M10', r)
  checkDeep('M10: ops fingerprint→snapshot query→draw→bom_table', readLog().map(e => e.op), ['fingerprint', 'query', 'draw', 'bom_table'])
    check('M10: zero requests carry backupDir', backupRequests().length, 0)
    checkDeep('M10: backup is null', r.backup, null)
    checkFalse('M10: draw args have no backupDir key', Object.prototype.hasOwnProperty.call(opsOf('draw')[0]?.args ?? {}, 'backupDir'))
    check('M10: recorded true', readState(p.ws)?.tasks?.[p.slug]?.drawings?.['交付/测试.dwg']?.parts?.length, 1)
  }

  // M11 commit-stage lock failure: a fresh foreign workspace.lock makes the
  // transaction give up with WORKSPACE_STATE_BUSY after the retry window; the
  // host still cleans up every created handle (draw + table) and writes nothing.
  {
    const p = await preparedWorkspace('m-lock-busy', 'G3-LOCK')
    internals.resetGearDefaultObservationsForTest()
    setControl(fingerprintControl(p.targetAbs))
    clearLog()
    const lockFile = path.join(cadRoot(p.ws), 'workspace.lock')
    writeFileSync(lockFile, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }), 'utf8')
    const beforeState = stateText(p.ws)
    let res
    try {
      res = await capture(run(p.ws, 'cad_part', {
        type: 'gear', process: 'machining', mode: 'simplified', remember: true,
        params: { module: 2, teeth: 20 }, drawing: '交付/测试.dwg',
      }))
    } finally {
      rmSync(lockFile, { force: true })
    }
    report(!res.ok, 'M11: lock-busy commit rejects (no ok:true)')
    check('M11: error.code is WORKSPACE_STATE_BUSY', res.error?.code, 'WORKSPACE_STATE_BUSY')
  checkDeep('M11: ops fingerprint→snapshot query→draw→bom_table→edit', readLog().map(e => e.op), ['fingerprint', 'query', 'draw', 'bom_table', 'edit'])
    const editLog = opsOf('edit')[0]
    check('M11: cleanup handles = 7 draw + 1 table', editLog?.args?.handles?.length, 8)
    checkMatch('M11: table handle included in cleanup', editLog?.args?.handles?.[editLog?.args?.handles?.length - 1], /^G3T\d+$/)
    check('M11: state bytes unchanged (no record, no remember)', stateText(p.ws), beforeState)
    check('M11: exactly one backupDir request', backupRequests().length, 1)
    checkFalse('M11: no cleanup failure note', String(res.error?.message ?? '').includes('[CLEANUP_FAILED]'))
  }
}

// ============================================================================
// N  direct unit tests for appendDrawingPartAndRemember (same transaction)
// ============================================================================

console.log('\n# N  appendDrawingPartAndRemember atomic helper')
{
  const helper = internals.appendDrawingPartAndRemember
  check('N: helper exported', typeof helper, 'function')
  const partBase = (overrides = {}) => ({
    id: 'gear-helper-1',
    type: 'gear',
    handles: ['a1', 'A1', 'b2'],
    annotationHandles: ['c3', 'C3'],
    paramsHash: 'a'.repeat(64),
    process: 'machining',
    source: 'user',
    mode: 'simplified',
    rootStyle: 'none',
    modeSource: 'explicit',
    at: '2026-12-16T10:30:00.000Z',
    ...overrides,
  })
  const seedRoot = (label, processValue) => {
    const dir = newWorkspace(label)
    const tasks = {
      T1: {
        dir: path.join(dir, 'T1'),
        createdAt: '2026-12-16T08:00:00.000Z',
        updatedAt: '2026-12-16T08:00:00.000Z',
      },
    }
    if (processValue) tasks.T1.process = processValue
    internals.writeWorkspaceState(dir, { version: 1, current: 'T1', tasks })
    return dir
  }
  const rootState = dir => JSON.parse(readFileSync(path.join(dir, '.dsh-cad-workspace.json'), 'utf8'))

  // N1 append + remember same transaction; inputs untouched, normalized storage.
  {
    const dir = seedRoot('n1')
    const inputPart = partBase()
    const res = helper(dir, {
      task: 'T1', key: '交付/测试.dwg', part: inputPart,
      remember: { value: 'machining', source: 'user' },
      now: '2026-12-16T11:00:00.000Z',
    })
    check('N1: returned part id', res.part?.id, 'gear-helper-1')
    checkDeep('N1: handles normalized uppercase unique', res.part?.handles, ['A1', 'B2'])
    checkDeep('N1: annotation normalized', res.part?.annotationHandles, ['C3'])
    checkDeep('N1: input part not mutated', inputPart.handles, ['a1', 'A1', 'b2'])
    checkDeep('N1: returned process', res.process, { value: 'machining', source: 'user', setAt: '2026-12-16T11:00:00.000Z' })
    const state = rootState(dir)
    check('N1: state version 1', state.version, 1)
    check('N1: state current T1', state.current, 'T1')
    checkDeep('N1: task.process written', state.tasks.T1.process, { value: 'machining', source: 'user', setAt: '2026-12-16T11:00:00.000Z' })
    check('N1: task.updatedAt = now', state.tasks.T1.updatedAt, '2026-12-16T11:00:00.000Z')
    check('N1: one part appended', state.tasks.T1.drawings['交付/测试.dwg'].parts.length, 1)
    checkDeep('N1: stored part = returned clone', state.tasks.T1.drawings['交付/测试.dwg'].parts[0], res.part)
    checkDeep('N1: drawing single-active summary', state.tasks.T1.drawings['交付/测试.dwg'].process, {
      value: 'machining', source: 'user', mode: 'simplified', rootStyle: 'none', at: '2026-12-16T10:30:00.000Z', partId: 'gear-helper-1',
    })
  }

  // N2 no remember: existing default unchanged, returned process is the stored one.
  {
    const existing = { value: 'cutting', source: 'user', setAt: '2026-12-16T09:00:00.000Z' }
    const dir = seedRoot('n2', existing)
    const res = helper(dir, {
      task: 'T1', key: '交付/测试2.dwg',
      part: partBase({ id: 'gear-helper-2', process: 'cutting', source: 'task', mode: 'profile', rootStyle: 'fillet', modeSource: 'process-default', handles: ['d4'], annotationHandles: [] }),
      now: '2026-12-16T11:00:00.000Z',
    })
    checkDeep('N2: returned process = existing stored default', res.process, existing)
    checkFalse('N2: no remember key in result', Object.prototype.hasOwnProperty.call(res, 'remember'))
    const state = rootState(dir)
    checkDeep('N2: task.process unchanged', state.tasks.T1.process, existing)
    check('N2: part appended', state.tasks.T1.drawings['交付/测试2.dwg'].parts.length, 1)
    checkDeep('N2: drawing summary from new part', state.tasks.T1.drawings['交付/测试2.dwg'].process, {
      value: 'cutting', source: 'task', mode: 'profile', rootStyle: 'fillet', at: '2026-12-16T10:30:00.000Z', partId: 'gear-helper-2',
    })
  }

  // N3 remember conflict: pickNewerProcess keeps the newer existing default; part still appended.
  {
    const existing = { value: 'cutting', source: 'user', setAt: '2026-12-20T00:00:00.000Z' }
    const dir = seedRoot('n3', existing)
    const res = helper(dir, {
      task: 'T1', key: '交付/测试3.dwg', part: partBase({ id: 'gear-helper-3' }),
      remember: { value: 'machining', source: 'user' }, now: '2026-12-16T12:00:00.000Z',
    })
    checkDeep('N3: newer existing default wins', res.process, existing)
    const state = rootState(dir)
    checkDeep('N3: task.process keeps newer existing', state.tasks.T1.process, existing)
    check('N3: part still appended', state.tasks.T1.drawings['交付/测试3.dwg'].parts.length, 1)
  }

  // N4 no existing default + no remember: result has no process key, state has no task.process.
  {
    const dir = seedRoot('n4')
    const res = helper(dir, { task: 'T1', key: '交付/测试4.dwg', part: partBase({ id: 'gear-helper-4' }), now: '2026-12-16T12:00:00.000Z' })
    checkFalse('N4: result omits process when none stored', Object.prototype.hasOwnProperty.call(res, 'process'))
    const state = rootState(dir)
    checkFalse('N4: task.process absent', Object.prototype.hasOwnProperty.call(state.tasks.T1, 'process'))
    check('N4: part appended', state.tasks.T1.drawings['交付/测试4.dwg'].parts.length, 1)
    check('N4: state version 1', state.version, 1)
  }

  // N5 failures leave the state file byte-identical (atomic rollback: part AND remember).
  {
    const dir = seedRoot('n5', { value: 'reference', source: 'user', setAt: '2026-12-16T09:00:00.000Z' })
    const before = readFileSync(path.join(dir, '.dsh-cad-workspace.json'), 'utf8')
    const badPart = tryCall(() => helper(dir, {
      task: 'T1', key: '交付/失败.dwg', part: partBase({ paramsHash: 'not-a-hash' }),
      remember: { value: 'machining', source: 'user' }, now: '2026-12-16T13:00:00.000Z',
    }))
    report(!badPart.ok, 'N5a: invalid part throws')
    check('N5a: code INVALID_ARGUMENT', badPart.error?.code, 'INVALID_ARGUMENT')
    check('N5a: reason INVALID_PART_RECORD', badPart.error?.reason, 'INVALID_PART_RECORD')
    check('N5a: state text unchanged', readFileSync(path.join(dir, '.dsh-cad-workspace.json'), 'utf8'), before)

    const badRemember = tryCall(() => helper(dir, {
      task: 'T1', key: '交付/失败.dwg', part: partBase({ id: 'gear-helper-5' }),
      remember: { value: 'machining', source: 'task' }, now: '2026-12-16T13:00:00.000Z',
    }))
    report(!badRemember.ok, 'N5b: invalid remember throws')
    check('N5b: code INVALID_ARGUMENT', badRemember.error?.code, 'INVALID_ARGUMENT')
    check('N5b: reason INVALID_REMEMBER_DEFAULT', badRemember.error?.reason, 'INVALID_REMEMBER_DEFAULT')
    check('N5b: state text unchanged', readFileSync(path.join(dir, '.dsh-cad-workspace.json'), 'utf8'), before)

    const unknownTask = tryCall(() => helper(dir, {
      task: 'NOPE', key: '交付/失败.dwg', part: partBase({ id: 'gear-helper-5b' }),
      remember: { value: 'machining', source: 'user' }, now: '2026-12-16T13:00:00.000Z',
    }))
    report(!unknownTask.ok, 'N5c: unknown task throws')
    check('N5c: code WORKSPACE_STATE_CORRUPT', unknownTask.error?.code, 'WORKSPACE_STATE_CORRUPT')
    check('N5c: state text unchanged', readFileSync(path.join(dir, '.dsh-cad-workspace.json'), 'utf8'), before)

    const badKey = tryCall(() => helper(dir, {
      task: 'T1', key: '中间/nope.dwg', part: partBase({ id: 'gear-helper-5d' }),
      remember: { value: 'machining', source: 'user' }, now: '2026-12-16T13:00:00.000Z',
    }))
    report(!badKey.ok, 'N5d: invalid drawing key throws')
    check('N5d: reason INVALID_DRAWING_KEY', badKey.error?.reason, 'INVALID_DRAWING_KEY')
    check('N5d: state text unchanged', readFileSync(path.join(dir, '.dsh-cad-workspace.json'), 'utf8'), before)

    const state = rootState(dir)
    checkDeep('N5: original task.process intact', state.tasks.T1.process, { value: 'reference', source: 'user', setAt: '2026-12-16T09:00:00.000Z' })
    checkFalse('N5: no drawings created by failed calls', Object.prototype.hasOwnProperty.call(state.tasks.T1, 'drawings'))
  }

  // N6 corrupt state: untouched.
  {
    const dir = seedRoot('n6')
    const file = path.join(dir, '.dsh-cad-workspace.json')
    writeFileSync(file, '{ corrupt', 'utf8')
    const before = readFileSync(file, 'utf8')
    const res = tryCall(() => helper(dir, { task: 'T1', key: '交付/坏.dwg', part: partBase({ id: 'gear-helper-6' }), remember: { value: 'machining', source: 'user' } }))
    report(!res.ok, 'N6: corrupt state throws')
    check('N6: code WORKSPACE_STATE_CORRUPT', res.error?.code, 'WORKSPACE_STATE_CORRUPT')
    check('N6: corrupt file untouched', readFileSync(file, 'utf8'), before)
  }

  // N7 existing appendDrawingPart remains a single-part API returning the stored part directly (no {part,process} wrapper) and never writes task.process.
  {
    const dir = seedRoot('n7', { value: 'reference', source: 'user', setAt: '2026-12-16T09:00:00.000Z' })
    const res = tryCall(() => internals.appendDrawingPart(dir, { task: 'T1', key: '交付/旧API.dwg', part: partBase({ id: 'gear-helper-7' }) }))
    report(res.ok, 'N7: appendDrawingPart succeeds')
    check('N7: returns stored part directly', res.value?.id, 'gear-helper-7')
    checkFalse('N7: no wrapper {part} property', Object.prototype.hasOwnProperty.call(res.value ?? {}, 'part'))
    check('N7: returned process is the part field, not a wrapper', res.value?.process, 'machining')
    checkFalse('N7: no wrapper {remember} property', Object.prototype.hasOwnProperty.call(res.value ?? {}, 'remember'))
    checkDeep('N7: stored handles normalized', res.value?.handles, ['A1', 'B2'])
    const state = rootState(dir)
    checkDeep('N7: task.process untouched', state.tasks.T1.process, { value: 'reference', source: 'user', setAt: '2026-12-16T09:00:00.000Z' })
    check('N7: part appended', state.tasks.T1.drawings['交付/旧API.dwg'].parts.length, 1)
    check('N7: drawing summary computed', state.tasks.T1.drawings['交付/旧API.dwg'].process?.partId, 'gear-helper-7')
  }
}

// ============================================================================
// O  legacy escape hatch unchanged (no fingerprint / table / record / new fields)
// ============================================================================

console.log('\n# O  legacy escape hatch unchanged')
{
  const p = await preparedWorkspace('o-legacy', 'G3-LEG')
  internals.resetGearDefaultObservationsForTest()
  setControl({ fingerprint: { mode: 'fail' } })
  clearLog()
  const beforeState = stateText(p.ws)
  const beforeTree = listTree(p.ws)
  process.env.DSH_AUTO_CAD_GEAR_PROCESS = 'legacy'
  let res
  try {
    res = await capture(run(p.ws, 'cad_part', { type: 'gear', params: { module: 2, teeth: 20 } }))
  } finally {
    delete process.env.DSH_AUTO_CAD_GEAR_PROCESS
  }
  const r = mustSucceed(res, 'O')
  const legacyBuilt = partsGear.buildGearLegacy({ module: 2, teeth: 20 })
  const log = readLog()
  checkDeep('O: only draw op (no fingerprint/bom_table/edit)', log.map(e => e.op), ['draw'])
  check('O: legacy draw entity count = old builder', opsOf('draw')[0]?.args?.entities?.length, legacyBuilt.entities.length)
  check('O: legacy draw entities match old builder exactly', JSON.stringify(opsOf('draw')[0]?.args?.entities), JSON.stringify(legacyBuilt.entities))
  check('O: one backupDir request (legacy draw)', backupRequests().length, 1)
  check('O: no bom_table request', opsOf('bom_table').length, 0)
  check('O: handles from legacy draw', r.handles?.length, legacyBuilt.entities.length)
  check('O: entities = created count', r.entities, legacyBuilt.entities.length)
  check('O: legacy warning includes LEGACY_GEAR_BEHAVIOR', (r.warnings ?? []).some(w => w.startsWith('[LEGACY_GEAR_BEHAVIOR] ')), true)
  for (const key of ['process', 'mode', 'rootStyle', 'partId', 'recorded', 'record', 'paramsHash', 'geometryHandles', 'annotationHandles', 'stageNotice']) {
    checkFalse(`O: legacy result has no ${key} key`, Object.prototype.hasOwnProperty.call(r, key))
  }
  checkFalse('O: legacy meta has no warningCodes', Object.prototype.hasOwnProperty.call(r.meta ?? {}, 'warningCodes'))
  check('O: legacy state bytes unchanged', stateText(p.ws), beforeState)
  // Legacy still resolves its pre-write backup folder the old way (which may create
  // 中间/备份 through resolveOutputPath); only the state bytes must be unchanged.
  report(listTree(p.ws).filter(entry => !entry.includes('中间/备份')).join('|') === beforeTree.filter(entry => !entry.includes('中间/备份')).join('|'), 'O: legacy creates no deliverable/record files (only the old backup folder)')
  const after = readState(p.ws)
  checkFalse('O: legacy writes no drawings', Object.prototype.hasOwnProperty.call(after?.tasks?.[p.slug] ?? {}, 'drawings'))
  checkFalse('O: legacy writes no task.process', Object.prototype.hasOwnProperty.call(after?.tasks?.[p.slug] ?? {}, 'process'))
}

// ============================================================================
// summary + cleanup
// ============================================================================

try { internals?.stopDaemon() } catch { /* best effort */ }
process.chdir(originalCwd)
for (const key of TOUCHED_ENV) {
  if (originalEnv[key] === undefined) delete process.env[key]
  else process.env[key] = originalEnv[key]
}
try { rmSync(tempDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 }) } catch { /* best effort */ }

console.log(`\nTOTAL ${total} | PASS ${passed} | FAIL ${failedCount}`)
if (failedCount > 0) {
  console.log('FAILED:')
  for (const label of failedLabels) console.log(`  - ${label}`)
  process.exitCode = 1
} else {
  console.log('ALL TESTS PASSED')
}
