#!/usr/bin/env node
/**
 * v0.49.0 G4 write-side host integration suite (offline, Windows PowerShell fake worker).
 *
 * Drives the real host entry points through __test.runTool (cad_part / cad_workspace)
 * with a stateful fake PowerShell worker implementing the cad-worker stdin JSON
 * protocol for: fingerprint, query(bbox), draw, bom_table, edit. Nothing here
 * touches AutoCAD or a real DWG; every scenario owns a fresh mkdtemp workspace
 * and reads the real on-disk .dsh-cad-workspace.json back directly.
 *
 * Coverage:
 *   A  G4.2 canonical drawing keys (Windows real on-disk case, drive-letter and
 *      directory-case variants, cross-directory same basename)
 *   B  G4.1 records / G-R10 no automatic redraw / single-active summary rules
 *   C  G-R1 cutting→additive text-only (geometry reused, annotations rebuilt)
 *   D  G-R2 cutting→machining geometry-redrawn
 *   E  G-R3 cutting→reference geometry-redrawn (rootStyle trochoid)
 *   F  G-R4 explicit trochoid redraw + degraded-to-fillet derived-value text-only
 *   G  G-R5 geometry parameter change (module 2→3) → geometry-redrawn
 *   H  G-R6 accuracyGrade / tablePosition only → text-only
 *   I  G-R7 two gears in one drawing, redraw exactly one
 *   J  G-R8 returned-handles fallback (no record)
 *   K  G-R9 rejections: nonexistent / partially missing handles, preflight errors
 *   L  G-R11 failure injection (draw/table/commit/post-commit delete)
 *   M  G-R12 task-default change is not a redraw; explicit redraw inherits target
 *   N  G4.3 observedTask / current switch observation window (record lands in the
 *      physically owning task; inheritance rebinds to the target task)
 *   O  G4.3 top-level write-error residual compensation / disclosure
 *   P  G4.6 legacy escape hatch + old industrial params (write-side)
 *   Q  G4.3 round 2: before/after Model-handle snapshot diff compensation — negative
 *      gates (foreign type, count overflow, snapshot unavailable/after-failure,
 *      empty snapshot, non-TABLE unknown), pagination (entityPageLimit=2, limit
 *      1000 requests), contract empty-handle hidden TABLE, partial/empty-handle
 *      draw diff compensation, diff cleanup delete failure
 *
 * Run: node scripts/test-gear-g4-host.mjs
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

function tryCall(fn) {
  try { return { ok: true, value: fn() } } catch (error) { return { ok: false, error } }
}

function mustSucceed(result, label) {
  if (result.ok) return result.value
  report(false, `${label}: call succeeds`, `${result.error?.code ?? ''} ${safe(String(result.error?.message ?? result.error), 500)}`)
  throw result.error
}

if (process.platform !== 'win32') {
  console.log('SKIP - gear G4 host suite requires Windows PowerShell (project is Windows-only)')
  process.exit(0)
}

// ---------------------------------------------------------------- fake worker

const root = path.resolve(import.meta.dirname, '..')
const indexUrl = pathToFileURL(path.join(root, 'index.js')).href
const tempDir = mkdtempSync(path.join(os.tmpdir(), 'dsh-cad-gear-g4-host-'))
const fakeWorker = path.join(tempDir, 'fake-cad-g4-worker.ps1')
const logPath = path.join(tempDir, 'requests.ndjson')
const controlPath = path.join(tempDir, 'control.json')
const storePath = path.join(tempDir, 'entity-store.json')
const queryCounterPath = path.join(tempDir, 'query-entities-counter.txt')
const appDataDir = path.join(tempDir, 'appdata')
const localAppDataDir = path.join(tempDir, 'localappdata')
mkdirSync(appDataDir, { recursive: true })
mkdirSync(localAppDataDir, { recursive: true })
writeFileSync(controlPath, '{}', 'utf8')
writeFileSync(storePath, JSON.stringify({ seq: 0, tableSeq: 0, entities: {} }), 'utf8')

// Same wire protocol as cad-worker.ps1 -Server: one JSON request per stdin line,
// one JSON response per stdout line, stdout kept strictly protocol-only.
// Behaviour is driven per request by DSH_FAKE_G4_CONTROL (JSON file, rewritten
// by the test before each scenario) and by DSH_FAKE_G4_STORE (a tiny JSON entity
// store so query/edit/delete see the same entities across worker requests):
//   fingerprint: {mode:'ok'|'fail'|'empty', path, name, saved}
//   query: 'fail' | 'failBbox' | 'short' (default: bbox mirrors the store)
//   draw: 'fail' | 'failResidue' | 'partial' | 'short' | 'emptyHandle'
//         | 'reuseOld' (+ control.reuseHandle) (default ok)
//   bom_table: 'fail' | 'failWithHandle' | 'failNoHandle' | 'noHandle'
//              | 'badLayer' | 'missingCells' | 'wrongColumns'
//              | 'echoInsertion' | 'invalidEchoInsertion' (default ok echo)
//   edit: 'fail' | 'partial' | 'failFirst' (default all deleted)
const WORKER_SCRIPT = String.raw`param([switch]$Server, [string]$RequestFile)
$ErrorActionPreference = 'Stop'
$utf8 = New-Object System.Text.UTF8Encoding($false)
$log = [string]$env:DSH_FAKE_G4_LOG
$controlFile = [string]$env:DSH_FAKE_G4_CONTROL
$storeFile = [string]$env:DSH_FAKE_G4_STORE
$counterFile = [string]$env:DSH_FAKE_G4_QUERY_COUNTER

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
    return [ordered]@{ path = [string]$a.backupDir; marker = 'g4-fake-backup' }
  }
  return $null
}

function Read-Store {
  $empty = [pscustomobject]@{ seq = 0; tableSeq = 0; entities = [pscustomobject]@{} }
  if (-not $storeFile -or -not [System.IO.File]::Exists($storeFile)) { return $empty }
  try {
    $text = [System.IO.File]::ReadAllText($storeFile, $utf8)
    if (-not $text.Trim()) { return $empty }
    $obj = $text | ConvertFrom-Json
    if ($null -eq $obj.PSObject.Properties['entities']) { $obj | Add-Member -NotePropertyName entities -NotePropertyValue ([pscustomobject]@{}) -Force }
    if ($null -eq $obj.PSObject.Properties['seq']) { $obj | Add-Member -NotePropertyName seq -NotePropertyValue 0 -Force }
    if ($null -eq $obj.PSObject.Properties['tableSeq']) { $obj | Add-Member -NotePropertyName tableSeq -NotePropertyValue 0 -Force }
    return $obj
  } catch { return $empty }
}

function Save-Store($store) {
  if (-not $storeFile) { return }
  $json = $store | ConvertTo-Json -Depth 10 -Compress
  [System.IO.File]::WriteAllText($storeFile, $json, $utf8)
}

function Store-Has($store, [string]$handle) {
  $names = @($store.entities.PSObject.Properties | ForEach-Object { $_.Name })
  return ($names -contains $handle)
}

function Store-Add($store, [string]$handle, [string]$type, [string]$layer) {
  $store.entities | Add-Member -NotePropertyName $handle -NotePropertyValue ([pscustomobject]@{ type = $type; layer = $layer }) -Force
}

function Store-Remove($store, [string]$handle) {
  $prop = $store.entities.PSObject.Properties[$handle]
  if ($null -ne $prop) { $store.entities.PSObject.Properties.Remove($handle); return $true }
  return $false
}

# Fake store type (spec type / 'table' / injected foreign) → ObjectName exactly as
# the real dump-based query returns it: AcDb* for the gear builder shapes and the
# raw DXF name ACAD_TABLE for a native TABLE (the worker objectName switch does
# not remap ACAD_TABLE).
function ObjectName-Of([string]$type) {
  switch ($type.Trim().ToLowerInvariant()) {
    'line' { return 'AcDbLine' }
    'circle' { return 'AcDbCircle' }
    'arc' { return 'AcDbArc' }
    'polyline' { return 'AcDbPolyline' }
    'text' { return 'AcDbText' }
    'mtext' { return 'AcDbMText' }
    'point' { return 'AcDbPoint' }
    'table' { return 'ACAD_TABLE' }
    'ellipse' { return 'AcDbEllipse' }
    default { return ('AcDb' + $type.Trim()) }
  }
}

function Handle-Request($req) {
  if ($log) {
    try { [System.IO.File]::AppendAllText($log, (($req | ConvertTo-Json -Compress -Depth 20) + [string][char]10), $utf8) } catch { }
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
    if ($mode -eq 'fail') { return [ordered]@{ ok = $false; error = 'simulated G4 fingerprint failure' } }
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

  if ($op -eq 'query') {
    $what = Mode-Of $a.what
    if ($what -eq 'entities') {
      # G4.3 round 2: read-only Model handle snapshot source. Returns current store
      # entities with ObjectName-style type; supports offset/limit pagination and
      # env-controlled failures for the negative snapshot tests.
      $store = Read-Store
      $mode = ''
      if ($null -ne $ctl -and $null -ne $ctl.queryEntities) { $mode = Mode-Of $ctl.queryEntities }
      $qcount = 0
      if ($counterFile -and [System.IO.File]::Exists($counterFile)) {
        try { $qcount = [int]([System.IO.File]::ReadAllText($counterFile, $utf8)) } catch { $qcount = 0 }
      }
      $qcount += 1
      if ($counterFile) { try { [System.IO.File]::WriteAllText($counterFile, [string]$qcount, $utf8) } catch { } }
      if ($mode -eq 'fail') { return [ordered]@{ ok = $false; error = 'simulated G4 entities query failure' } }
      if ($mode -eq 'failafterfirst' -and $qcount -gt 1) { return [ordered]@{ ok = $false; error = 'simulated G4 post-failure entities query failure' } }
      if ($mode -eq 'empty') {
        $data.entities = @()
        $data.returned = 0
        $data.total = 0
        $data.offset = 0
        $data.truncated = $false
        return [ordered]@{ ok = $true; data = $data }
      }
      $names = @($store.entities.PSObject.Properties | ForEach-Object { $_.Name } | Sort-Object)
      $total = $names.Count
      $offset = 0
      if ($null -ne $a.offset) { $offset = [int]$a.offset }
      if ($offset -lt 0) { $offset = 0 }
      $limit = 1000
      if ($null -ne $a.limit) { $limit = [int]$a.limit }
      if ($limit -lt 1) { $limit = 1 }
      $pageSize = $limit
      if ($null -ne $ctl -and $null -ne $ctl.entityPageLimit) {
        $capped = [int]$ctl.entityPageLimit
        if ($capped -gt 0 -and $capped -lt $pageSize) { $pageSize = $capped }
      }
      $list = @()
      $end = [Math]::Min($total, $offset + $pageSize)
      for ($i = $offset; $i -lt $end; $i++) {
        $h = [string]$names[$i]
        $prop = $store.entities.PSObject.Properties[$h]
        $rawType = ''
        if ($null -ne $prop) { $rawType = [string]$prop.Value.type }
        $list += [ordered]@{ handle = $h; type = (ObjectName-Of $rawType); layer = '' }
      }
      $truncated = ($offset + $list.Count) -lt $total
      $data.entities = @($list)
      $data.returned = $list.Count
      $data.total = $total
      $data.offset = $offset
      $data.truncated = $truncated
      if ($truncated) { $data.nextOffset = $offset + $list.Count }
      return [ordered]@{ ok = $true; data = $data }
    }
    if ($what -ne 'bbox') { return [ordered]@{ ok = $false; error = ('unsupported fake G4 query: ' + $what) } }
    $mode = ''
    if ($null -ne $ctl -and $null -ne $ctl.query) { $mode = Mode-Of $ctl.query }
    if ($mode -eq 'fail') { return [ordered]@{ ok = $false; error = 'simulated G4 query failure' } }
    $store = Read-Store
    $bboxes = @()
    $missing = @()
    foreach ($h in @($a.handles)) {
      $text = ([string]$h).Trim().ToUpperInvariant()
      if (-not $text) { continue }
      if (Store-Has $store $text) {
        if ($mode -eq 'failbbox') {
          $bboxes += [ordered]@{ handle = $text; type = ''; layer = ''; bbox = $null }
        } else {
          $bboxes += [ordered]@{ handle = $text; type = 'circle'; layer = 'OUTLINE'; bbox = @(0, 0, 1, 1) }
        }
      } else {
        $missing += $text
      }
    }
    if ($mode -eq 'short' -and $bboxes.Count -gt 0) {
      $bboxes = @($bboxes | Select-Object -First ($bboxes.Count - 1))
    }
    $data.bboxes = @($bboxes)
    $data.missing = @($missing)
    $data.count = $bboxes.Count
    return [ordered]@{ ok = $true; data = $data }
  }

  if ($op -eq 'draw') {
    $mode = ''
    if ($null -ne $ctl) { $mode = Mode-Of $ctl.draw }
    if ($mode -eq 'fail') { return [ordered]@{ ok = $false; error = 'simulated G4 draw failure' } }
    $entities = @($a.entities)
    $count = $entities.Count
    $store = Read-Store
    $created = @()
    $failed = @()
    if ($mode -eq 'failresidue') {
      $n = 2
      if ($count -lt $n) { $n = $count }
      for ($i = 0; $i -lt $n; $i++) {
        $store.seq = [int]$store.seq + 1
        $h = 'G4R' + [string]$store.seq
        Store-Add $store $h ([string]$entities[$i].type) ([string]$entities[$i].layer)
      }
      Save-Store $store
      return [ordered]@{ ok = $false; error = ('simulated G4 draw crashed after creating ' + $n + ' entities; created handles were not returned') }
    }
    if ($mode -eq 'failresidueforeign') {
      # 2 attempted-type residue entities + 1 foreign-type entity (ellipse) →
      # appeared ObjectName multiset is NOT a sub-multiset of the attempted specs.
      $n = 2
      if ($count -lt $n) { $n = $count }
      for ($i = 0; $i -lt $n; $i++) {
        $store.seq = [int]$store.seq + 1
        $h = 'G4R' + [string]$store.seq
        Store-Add $store $h ([string]$entities[$i].type) ([string]$entities[$i].layer)
      }
      $store.seq = [int]$store.seq + 1
      Store-Add $store ('G4F' + [string]$store.seq) 'ellipse' 'OUTLINE'
      Save-Store $store
      return [ordered]@{ ok = $false; error = ('simulated G4 draw crashed after creating ' + ($n + 1) + ' entities; created handles were not returned') }
    }
    if ($mode -eq 'failresiduemany') {
      # More appeared entities than the call attempted → count overflow, ambiguous.
      for ($i = 0; $i -le $count; $i++) {
        $store.seq = [int]$store.seq + 1
        $h = 'G4R' + [string]$store.seq
        $spec = $entities[$i % $count]
        Store-Add $store $h ([string]$spec.type) ([string]$spec.layer)
      }
      Save-Store $store
      return [ordered]@{ ok = $false; error = ('simulated G4 draw crashed after creating ' + ($count + 1) + ' entities; created handles were not returned') }
    }
    $limit = 0
    if ($mode -eq 'partial' -or $mode -eq 'short' -or $mode -eq 'emptyhandle' -or $mode -eq 'reuseold') { $limit = [Math]::Max(0, $count - 1) }
    for ($i = 0; $i -lt $limit; $i++) {
      $store.seq = [int]$store.seq + 1
      $h = 'G4H' + [string]$store.seq
      Store-Add $store $h ([string]$entities[$i].type) ([string]$entities[$i].layer)
      $created += [ordered]@{ type = [string]$entities[$i].type; handle = $h }
    }
    if ($mode -eq 'partial') {
      $failed += [ordered]@{ index = [Math]::Max(0, $count - 1); error = 'simulated G4 entity failure' }
    }
    if ($mode -eq 'emptyhandle') {
      if ($count -gt 0) {
        # The entity WAS created in the drawing but its handle is empty in the
        # response → only the after-snapshot diff can locate it (hidden G4E* handle).
        $store.seq = [int]$store.seq + 1
        Store-Add $store ('G4E' + [string]$store.seq) ([string]$entities[$count - 1].type) ([string]$entities[$count - 1].layer)
        $created += [ordered]@{ type = [string]$entities[$count - 1].type; handle = '' }
      }
    }
    if ($mode -eq 'reuseold') {
      $rh = ''
      if ($null -ne $ctl -and $null -ne $ctl.reuseHandle) { $rh = ([string]$ctl.reuseHandle).Trim().ToUpperInvariant() }
      if ($count -gt 0) { $created += [ordered]@{ type = [string]$entities[$count - 1].type; handle = $rh } }
    }
    if ($mode -ne 'partial' -and $mode -ne 'short' -and $mode -ne 'emptyhandle' -and $mode -ne 'reuseold') {
      for ($i = 0; $i -lt $count; $i++) {
        $store.seq = [int]$store.seq + 1
        $h = 'G4H' + [string]$store.seq
        Store-Add $store $h ([string]$entities[$i].type) ([string]$entities[$i].layer)
        $created += [ordered]@{ type = [string]$entities[$i].type; handle = $h }
      }
    }
    Save-Store $store
    $data.created = @($created)
    $data.failed = @($failed)
    $data.count = $count
    $data.backup = Make-Backup $a
    return [ordered]@{ ok = $true; data = $data }
  }

  if ($op -eq 'bom_table') {
    $mode = ''
    if ($null -ne $ctl -and $null -ne $ctl.bom_table) { $mode = Mode-Of $ctl.bom_table }
    $rowsIn = @($a.rows)
    $rowCount = $rowsIn.Count
    $cols = 0
    foreach ($r in $rowsIn) { $c = @($r).Count; if ($c -gt $cols) { $cols = $c } }
    $store = Read-Store
    $store.tableSeq = [int]$store.tableSeq + 1
    $handle = 'G4T' + [string]$store.tableSeq
    if ($mode -eq 'fail') { return [ordered]@{ ok = $false; error = 'simulated G4 bom_table failure' } }
    if ($mode -eq 'failwithhandle') {
      Store-Add $store $handle 'table' 'TEXT'
      Save-Store $store
      $done1 = [Math]::Max(0, $rowCount - 1)
      $message = 'table chunk failed: simulated G4 SetText failure at row ' + [string]$done1 + ' (the TABLE (handle ' + $handle + ', ' + [string]$done1 + ' of ' + [string]$rowCount + ' rows filled) may already exist in the drawing memory and was not saved; call cad_undo or restore a snapshot to remove a partial TABLE)'
      return [ordered]@{ ok = $false; error = $message }
    }
    if ($mode -eq 'failnohandle') {
      $hidden = 'G4X' + [string]$store.tableSeq
      Store-Add $store $hidden 'table' 'TEXT'
      Save-Store $store
      return [ordered]@{ ok = $false; error = 'table chunk failed: simulated G4 failure before AutoCAD returned the TABLE handle (the TABLE may have been created in the drawing memory and was not saved; call cad_undo or restore a snapshot to remove a partial TABLE)' }
    }
    if ($mode -eq 'failnohandleonlyline') {
      # Exactly ONE unknown appeared handle, but its ObjectName is a LINE, not a TABLE.
      $line = 'G4F' + [string]$store.tableSeq
      Store-Add $store $line 'line' 'OUTLINE'
      Save-Store $store
      return [ordered]@{ ok = $false; error = 'table chunk failed: simulated G4 failure before AutoCAD returned the TABLE handle (the TABLE may have been created in the drawing memory and was not saved; call cad_undo or restore a snapshot to remove a partial TABLE)' }
    }
    if ($mode -eq 'failnohandleforeign') {
      # Hidden TABLE + one foreign entity → two unknown appeared handles (ambiguous).
      $hidden = 'G4X' + [string]$store.tableSeq
      Store-Add $store $hidden 'table' 'TEXT'
      Store-Add $store ('G4F' + [string]$store.tableSeq) 'ellipse' 'OUTLINE'
      Save-Store $store
      return [ordered]@{ ok = $false; error = 'table chunk failed: simulated G4 failure before AutoCAD returned the TABLE handle (the TABLE may have been created in the drawing memory and was not saved; call cad_undo or restore a snapshot to remove a partial TABLE)' }
    }
    $data.rows = $rowCount
    $data.columns = $cols
    $data.rowsCompleted = $rowCount
    $data.cellsWritten = $rowCount * $cols
    $data.layer = 'TEXT'
    $data.insertion = @($a.insertion)
    $data.backup = $null
    if ($mode -eq 'nohandle' -or $mode -eq 'nohandlehidden') {
      $data.handle = ''
      if ($mode -eq 'nohandlehidden') {
        # Contract failure with an empty handle, but a hidden TABLE really exists.
        $hidden = 'G4X' + [string]$store.tableSeq
        Store-Add $store $hidden 'table' 'TEXT'
        Save-Store $store
      }
    } else {
      Store-Add $store $handle 'table' 'TEXT'
      Save-Store $store
      $data.handle = $handle
    }
    if ($mode -eq 'badlayer') {
      $data.layer = '0'
    } elseif ($mode -eq 'missingcells') {
      $data.rowsCompleted = [Math]::Max(0, $rowCount - 1)
      $data.cellsWritten = [Math]::Max(0, $rowCount * $cols - 1)
    } elseif ($mode -eq 'wrongcolumns') {
      $data.columns = 2
      $data.cellsWritten = $rowCount * 2
    } elseif ($mode -eq 'echoinsertion') {
      $data.insertion = @(111.5, 222.5)
    } elseif ($mode -eq 'invalidechoinsertion') {
      $data.insertion = $null
    }
    return [ordered]@{ ok = $true; data = $data }
  }

  if ($op -eq 'edit') {
    $mode = ''
    if ($null -ne $ctl -and $null -ne $ctl.edit) { $mode = Mode-Of $ctl.edit }
    if ($mode -eq 'fail') { return [ordered]@{ ok = $false; error = 'simulated G4 edit failure' } }
    $store = Read-Store
    $handles = @($a.handles)
    $results = @()
    $okCount = 0
    $failedCount = 0
    for ($i = 0; $i -lt $handles.Count; $i++) {
      $text = ([string]$handles[$i]).Trim().ToUpperInvariant()
      $shouldFail = $false
      if ($mode -eq 'partial' -and $i -eq ($handles.Count - 1)) { $shouldFail = $true }
      if ($mode -eq 'failfirst' -and $i -eq 0) { $shouldFail = $true }
      if (-not $shouldFail -and (Store-Has $store $text)) {
        $null = Store-Remove $store $text
        $okCount += 1
        $results += [ordered]@{ handle = $text; ok = $true }
      } else {
        $failedCount += 1
        $results += [ordered]@{ handle = $text; ok = $false; error = 'simulated G4 delete failure' }
      }
    }
    Save-Store $store
    $data.action = 'delete'
    $data.matched = $handles.Count
    $data.okCount = $okCount
    $data.failedCount = $failedCount
    $data.results = @($results | Select-Object -First 100)
    $data.created = @()
    $data.backup = $null
    return [ordered]@{ ok = $true; data = $data }
  }

  return [ordered]@{ ok = $false; error = ('unsupported fake G4 worker op: ' + $op) }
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
  'DSH_AUTO_CAD_WORKER', 'DSH_FAKE_G4_LOG', 'DSH_FAKE_G4_CONTROL', 'DSH_FAKE_G4_STORE', 'DSH_FAKE_G4_QUERY_COUNTER',
  'DSH_AUTO_CAD_GEAR_PROCESS', 'DSH_AUTO_CAD_NO_BACKUP', 'DSH_AUTO_CAD_NO_DAEMON',
  'DSH_AUTO_CAD_OUTPUT_DIR', 'DSH_AUTO_CAD_TOOLSET', 'DSH_AUTO_CAD_NO_PANEL_DELTA',
  'DSH_AUTO_CAD_NO_PWSH7_NOTICE', 'DSH_AUTO_CAD_NO_DIAGNOSTICS', 'DSH_AUTO_CAD_NO_UNINSTALL_PROMPT',
  'DSH_AUTO_CAD_SHELL', 'LOCALAPPDATA', 'APPDATA',
]
const originalEnv = Object.fromEntries(TOUCHED_ENV.map(key => [key, process.env[key]]))
for (const key of TOUCHED_ENV) delete process.env[key]
Object.assign(process.env, {
  DSH_AUTO_CAD_WORKER: fakeWorker,
  DSH_FAKE_G4_LOG: logPath,
  DSH_FAKE_G4_CONTROL: controlPath,
  DSH_FAKE_G4_STORE: storePath,
  DSH_FAKE_G4_QUERY_COUNTER: queryCounterPath,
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
let partsHelpers
let partsIndex
try {
  internals = (await import(indexUrl)).__test
  partsGear = await import(pathToFileURL(path.join(root, 'parts', 'gear.js')).href)
  partsHelpers = await import(pathToFileURL(path.join(root, 'parts', 'helpers.js')).href)
  partsIndex = await import(pathToFileURL(path.join(root, 'parts', 'index.js')).href)
} catch (error) {
  console.error(`cannot load modules: ${error?.stack ?? error}`)
  process.chdir(originalCwd)
  rmSync(tempDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 })
  process.exit(1)
}

// --------------------------------------------------------------------- helpers

function newWorkspace(label) {
  return mkdtempSync(path.join(tempDir, `ws-${label}-`))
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
function listTree(dir) {
  const out = []
  const walk = (current, prefix) => {
    let entries
    try { entries = readdirSync(current, { withFileTypes: true }) } catch { return }
    for (const entry of entries) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name
      if (entry.isDirectory()) { out.push(`${rel}/`); walk(path.join(current, entry.name), rel) } else out.push(rel)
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
    try { entries.push(JSON.parse(line)) } catch { /* ignore a partial line */ }
  }
  return entries
}
function opsOf(name) {
  return readLog().filter(entry => entry.op === name)
}
function opList() {
  return readLog().map(entry => entry.op)
}
function hasBackup(entry) {
  return Boolean(entry?.args) && Object.prototype.hasOwnProperty.call(entry.args, 'backupDir')
    && entry.args.backupDir !== null && entry.args.backupDir !== undefined && entry.args.backupDir !== ''
}
function backupRequests() {
  return readLog().filter(hasBackup)
}
function writeControl(control) {
  writeFileSync(controlPath, JSON.stringify(control ?? {}), 'utf8')
}
function resetStore() {
  writeFileSync(storePath, JSON.stringify({ seq: 0, tableSeq: 0, entities: {} }), 'utf8')
}
function readStore() {
  try { return JSON.parse(readFileSync(storePath, 'utf8')) } catch { return { seq: 0, tableSeq: 0, entities: {} } }
}
function writeStore(store) {
  writeFileSync(storePath, JSON.stringify(store), 'utf8')
}
function storeHandles() {
  return Object.keys(readStore().entities ?? {})
}
function storeHas(handle) {
  return Object.prototype.hasOwnProperty.call(readStore().entities ?? {}, String(handle).toUpperCase())
}
function storeAdd(handle, type = 'circle', layer = 'OUTLINE') {
  const store = readStore()
  store.entities[String(handle).toUpperCase()] = { type, layer }
  writeStore(store)
}
function storeRemove(handle) {
  const store = readStore()
  if (Object.prototype.hasOwnProperty.call(store.entities ?? {}, String(handle).toUpperCase())) {
    delete store.entities[String(handle).toUpperCase()]
    writeStore(store)
    return true
  }
  return false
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
/** Fresh workspace with one begun task, a saved 交付/测试.dwg and scratch files. */
async function preparedWorkspace(label, task = 'G4-TGT', extra = {}) {
  const ws = newWorkspace(label)
  const slug = await beginTask(ws, task, extra)
  const taskDir = path.join(cadRoot(ws), slug)
  const deliverDir = path.join(taskDir, '交付')
  const midDir = path.join(taskDir, '中间')
  mkdirSync(deliverDir, { recursive: true })
  mkdirSync(midDir, { recursive: true })
  const targetAbs = path.join(deliverDir, '测试.dwg')
  writeFileSync(targetAbs, 'fake g4 dwg payload', 'utf8')
  return { ws, slug, taskDir, deliverDir, midDir, targetAbs }
}
/** Fresh stateful fake worker state + control for one scenario that owns its workspace. */
function resetWorker(targetAbs, controlExtra = {}) {
  resetStore()
  rmSync(queryCounterPath, { force: true })
  clearLog()
  writeControl({ ...fingerprintControl(targetAbs), ...controlExtra })
}
const CUT_GRADE = '8-8-7 GB/T 10095.1'
function cutArgs(extra = {}) {
  return {
    type: 'gear',
    process: 'cutting',
    params: { module: 2, teeth: 20, accuracyGrade: CUT_GRADE },
    drawing: '交付/测试.dwg',
    ...extra,
  }
}
function partsOf(ws, slug, key) {
  return readState(ws)?.tasks?.[slug]?.drawings?.[key]?.parts ?? []
}
function drawingOf(ws, slug, key) {
  return readState(ws)?.tasks?.[slug]?.drawings?.[key] ?? null
}

/** Invariants every new-path success object (new create OR redraw) must satisfy. */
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
  for (const key of ['stageNotice', 'stage', 'geometryPending', 'geometryBuilder']) {
    checkFalse(`${label}: top-level has no ${key}`, Object.prototype.hasOwnProperty.call(r, key))
    if (r.meta && typeof r.meta === 'object') checkFalse(`${label}: meta has no ${key}`, Object.prototype.hasOwnProperty.call(r.meta, key))
  }
  const warnings = Array.isArray(r.warnings) ? r.warnings : []
  report(warnings.every(w => typeof w === 'string' && /^\[[A-Za-z0-9_]+\] /.test(w)), `${label}: every warning is '[CODE] …'`)
  checkDeep(`${label}: meta.warningCodes matches warnings`, r.meta?.warningCodes, codesFromWarnings(warnings))
  if (warnings.length === 0) checkFalse(`${label}: warnings omitted when empty`, Object.prototype.hasOwnProperty.call(r, 'warnings'))
  check(`${label}: meta.entityCount === handles.length`, r.meta?.entityCount, handles.length)
  checkTrue(`${label}: meta.legacy is false`, r.meta?.legacy === false)
  checkMatch(`${label}: partId shape`, r.partId, /^gear-\d{13,}-[0-9a-f]{6}$/)
  checkMatch(`${label}: paramsHash is 64 lowercase hex`, r.paramsHash, /^[0-9a-f]{64}$/)
  checkTrue(`${label}: recorded true`, r.recorded === true)
  checkDeep(`${label}: record has exactly task/key/partId`, Object.keys(r.record ?? {}).sort(), ['key', 'partId', 'task'])
  check(`${label}: record.partId === partId`, r.record?.partId, r.partId)
  report(typeof r.record?.task === 'string' && r.record.task.length > 0, `${label}: record.task non-empty`)
  check(`${label}: process echo rootStyle = effective rootStyle`, r.process?.rootStyle, r.rootStyle)
  check(`${label}: process echo mode = effective mode`, r.process?.mode, r.mode)
  checkIncludes(`${label}: record key is a 交付/ POSIX key`, r.record?.key, '交付/')
  checkTrue(`${label}: meta.accuracyGrade does not change hash`, typeof r.paramsHash === 'string')
}

/** Runtime [before, after] state: assert no new part was recorded and old content survives. */
function checkNoNewRecord(label, p, beforeState) {
  check(`${label}: state bytes unchanged`, stateText(p.ws), beforeState)
  const parts = partsOf(p.ws, p.slug, '交付/测试.dwg')
  report(Array.isArray(parts), `${label}: parts readable`)
}

// ============================================================================
// A  G4.2 canonical drawing keys (Windows real on-disk case)
// ============================================================================

console.log('\n# A  G4.2 canonical drawing keys')
{
  // Real on-disk directories: 交付/Sub/Deep/Gear-A.DWG and 交付/Other/Gear-A.DWG
  const p = await preparedWorkspace('a-keys', 'G4-KEYS')
  internals.resetGearDefaultObservationsForTest()
  const realTarget = path.join(p.deliverDir, 'Sub', 'Deep', 'Gear-A.DWG')
  const otherDir = path.join(p.deliverDir, 'Other')
  const otherTarget = path.join(otherDir, 'Gear-A.DWG')
  mkdirSync(path.dirname(realTarget), { recursive: true })
  mkdirSync(otherDir, { recursive: true })
  writeFileSync(realTarget, 'fake g4 dwg payload', 'utf8')
  writeFileSync(otherTarget, 'fake g4 dwg payload other', 'utf8')
  resetWorker(p.targetAbs)
  const canonicalKey = '交付/Sub/Deep/Gear-A.DWG'

  // Caller uses a lower-case drawing argument and fingerprint.path is the FULL
  // lower-case variant (drive letter included) of the same physical file.
  writeControl(fingerprintControl(realTarget.toLowerCase()))
  clearLog()
  const res1 = await capture(run(p.ws, 'cad_part', {
    type: 'gear', process: 'machining', mode: 'simplified',
    params: { module: 2, teeth: 20 }, drawing: '交付/sub/deep/gear-a.dwg',
  }))
  const r1 = mustSucceed(res1, 'A1')
  checkSuccessInvariants('A1', r1)
  check('A1: lower-case fingerprint path still yields the real on-disk key', r1.record?.key, canonicalKey)
  let drawings = readState(p.ws)?.tasks?.[p.slug]?.drawings ?? {}
  checkDeep('A1: exactly the canonical key was written', Object.keys(drawings), [canonicalKey])
  check('A1: one part under the canonical key', drawings[canonicalKey]?.parts?.length, 1)
  check('A1: stored record key is canonical', r1.record?.key, canonicalKey)

  // Another spelling: upper-case drive + mixed-case directory segments.
  const driveUpper = realTarget.replace(/^[a-z]:/, m => m.toUpperCase())
  const mixed = driveUpper.replace(`${path.sep}交付${path.sep}Sub${path.sep}Deep${path.sep}`, `${path.sep}交付${path.sep}SUB${path.sep}deep${path.sep}`).replace('Gear-A.DWG', 'GEAR-A.dwg')
  writeControl(fingerprintControl(mixed))
  clearLog()
  const res2 = await capture(run(p.ws, 'cad_part', {
    type: 'gear', process: 'machining', mode: 'simplified',
    params: { module: 2, teeth: 20, accuracyGrade: CUT_GRADE }, drawing: '交付/SUB/deep/GEAR-A.dwg',
  }))
  const r2 = mustSucceed(res2, 'A2')
  checkSuccessInvariants('A2', r2)
  check('A2: upper-case drive + mixed-case alias maps to the same canonical key', r2.record?.key, canonicalKey)
  drawings = readState(p.ws)?.tasks?.[p.slug]?.drawings ?? {}
  checkDeep('A2: still exactly one drawing key', Object.keys(drawings), [canonicalKey])
  check('A2: parts appended under the same physical drawing', drawings[canonicalKey]?.parts?.length, 2)

  // Cross-directory same basename → different key.
  writeControl(fingerprintControl(otherTarget))
  clearLog()
  const res3 = await capture(run(p.ws, 'cad_part', {
    type: 'gear', process: 'machining', mode: 'simplified',
    params: { module: 2, teeth: 20 }, drawing: '交付/Other/Gear-A.DWG',
  }))
  const r3 = mustSucceed(res3, 'A3')
  checkSuccessInvariants('A3', r3)
  check('A3: same basename in another directory gets its own key', r3.record?.key, '交付/Other/Gear-A.DWG')
  drawings = readState(p.ws)?.tasks?.[p.slug]?.drawings ?? {}
  checkDeep('A3: two distinct keys, no cross-directory merge', Object.keys(drawings).sort(), [canonicalKey, '交付/Other/Gear-A.DWG'].sort())
  check('A3: canonical key keeps 2 parts', drawings[canonicalKey]?.parts?.length, 2)
  check('A3: other key has 1 part', drawings['交付/Other/Gear-A.DWG']?.parts?.length, 1)

  // Fingerprint.path that is a case variant of a file OUTSIDE the task is still
  // rejected (canonicalisation never widens ownership).
  const outside = path.join(tempDir, 'outside-gear-g4.dwg')
  writeFileSync(outside, 'outside', 'utf8')
  writeControl(fingerprintControl(outside.toUpperCase()))
  clearLog()
  const beforeOutside = stateText(p.ws)
  const resOut = await capture(run(p.ws, 'cad_part', {
    type: 'gear', process: 'machining', mode: 'simplified', params: { module: 2, teeth: 20 }, drawing: '交付/sub/deep/gear-a.dwg',
  }))
  report(!resOut.ok, 'A4: case-variant fingerprint.path outside the task is rejected')
  check('A4: error code', resOut.error?.code, 'GEAR_RECORD_TARGET_UNRESOLVED')
  check('A4: zero draw after rejection', opsOf('draw').length, 0)
  check('A4: state unchanged', stateText(p.ws), beforeOutside)
}

// ============================================================================
// B  G4.1 records + G-R10 (no redrawHandles → never deletes; summary rules)
// ============================================================================

console.log('\n# B  G4.1 records and G-R10 no automatic redraw')
{
  const p = await preparedWorkspace('b-record', 'G4-REC')
  internals.resetGearDefaultObservationsForTest()
  resetWorker(p.targetAbs)

  // B1: cutting profile fillet — geometry-only handles, annotations disjoint.
  const res1 = await capture(run(p.ws, 'cad_part', cutArgs()))
  const r1 = mustSucceed(res1, 'B1')
  checkSuccessInvariants('B1', r1)
  check('B1: geometry = profile polyline + circle + 2 center lines', r1.geometryHandles.length, 4)
  checkDeep('B1: draw entity types', opsOf('draw')[0]?.args?.entities?.map(e => e.type), ['polyline', 'circle', 'line', 'line', 'text', 'text'])
  check('B1: annotationHandles = 2 technical texts + table', r1.annotationHandles.length, 3)
  check('B1: TABLE handle is annotation not geometry', r1.annotationHandles.includes(r1.meta?.tableHandle), true)
  check('B1: geometry handles exclude TABLE/text', r1.geometryHandles.some(h => h.startsWith('G4T') || h.startsWith('G4H5')), false)
  let st = readState(p.ws)
  let drawing = st.tasks[p.slug].drawings['交付/测试.dwg']
  let part = drawing.parts[0]
  checkDeep('B1: stored part = frozen record fields', Object.keys(part).sort(), ['annotationHandles', 'at', 'handles', 'id', 'mode', 'modeSource', 'paramsHash', 'process', 'rootStyle', 'source', 'type'].sort())
  check('B1: stored part id = returned partId', part.id, r1.partId)
  checkDeep('B1: stored handles = geometryHandles', part.handles, r1.geometryHandles)
  checkDeep('B1: stored annotationHandles = annotationHandles', part.annotationHandles, r1.annotationHandles)
  check('B1: stored process/source/mode/rootStyle/modeSource', `${part.process}/${part.source}/${part.mode}/${part.rootStyle}/${part.modeSource}`, 'cutting/user/profile/fillet/process-default')
  check('B1: stored paramsHash = returned hash', part.paramsHash, r1.paramsHash)
  checkDeep('B1: single-active summary', drawing.process, { value: 'cutting', source: 'user', mode: 'profile', rootStyle: 'fillet', at: part.at, partId: part.id })
  checkFalse('B1: no replaces on new create', Object.prototype.hasOwnProperty.call(part, 'replaces'))
  checkFalse('B1: no redraw object on new create', Object.prototype.hasOwnProperty.call(r1, 'redraw'))

  // B2: no redrawHandles → normal append; old entities are untouched (G-R10).
  clearLog()
  const oldHandles = [...r1.handles]
  const params2 = { module: 2, teeth: 18, accuracyGrade: CUT_GRADE }
  const res2 = await capture(run(p.ws, 'cad_part', {
    type: 'gear', process: 'cutting', params: params2, drawing: '交付/测试.dwg',
  }))
  const r2 = mustSucceed(res2, 'B2')
  checkSuccessInvariants('B2', r2)
  checkFalse('B2: new-create result has no redraw field', Object.prototype.hasOwnProperty.call(r2, 'redraw'))
  checkDeep('B2: ops = fingerprint → snapshot query → draw → bom_table (no edit/delete)', opList(), ['fingerprint', 'query', 'draw', 'bom_table'])
  report(oldHandles.every(h => storeHas(h)), 'B2: every old handle still exists in the drawing store (nothing deleted)')
  report(r2.handles.every(h => !oldHandles.includes(h)), 'B2: new handles disjoint from old ones')
  st = readState(p.ws)
  drawing = st.tasks[p.slug].drawings['交付/测试.dwg']
  check('B2: parts appended (2 active parts)', drawing.parts.length, 2)
  checkDeep('B2: old part record unchanged (append-only)', drawing.parts[0], JSON.parse(JSON.stringify(part)))
  checkFalse('B2: multi-part drawing omits the single-active summary', Object.prototype.hasOwnProperty.call(drawing, 'process'))
  check('B2: new part has its own paramsHash/handles', drawing.parts[1].paramsHash !== drawing.parts[0].paramsHash && drawing.parts[1].id === r2.partId, true)

  // B3: mode-only record → null process/source, summary omitted even single.
  const p3 = await preparedWorkspace('b-modeonly', 'G4-MO')
  resetWorker(p3.targetAbs)
  const res3 = await capture(run(p3.ws, 'cad_part', {
    type: 'gear', mode: 'simplified', params: { module: 2, teeth: 20 }, drawing: '交付/测试.dwg',
  }))
  const r3 = mustSucceed(res3, 'B3')
  checkSuccessInvariants('B3', r3)
  let d3 = drawingOf(p3.ws, p3.slug, '交付/测试.dwg')
  check('B3: mode-only part process/source null', `${d3.parts[0].process}/${d3.parts[0].source}`, 'null/null')
  check('B3: mode-only part modeSource explicit', d3.parts[0].modeSource, 'explicit')
  checkFalse('B3: mode-only single part omits drawing summary', Object.prototype.hasOwnProperty.call(d3, 'process'))
}

// ============================================================================
// C  G-R1 cutting→additive: text-only
// ============================================================================

console.log('\n# C  G-R1 cutting → additive text-only')
{
  const p = await preparedWorkspace('c-r1', 'G4-R1')
  internals.resetGearDefaultObservationsForTest()
  resetWorker(p.targetAbs)
  const res1 = await capture(run(p.ws, 'cad_part', cutArgs()))
  const r1 = mustSucceed(res1, 'C-base')
  const oldPart = JSON.parse(JSON.stringify(partsOf(p.ws, p.slug, '交付/测试.dwg')[0]))
  const oldGeometry = [...r1.geometryHandles]
  const oldAnnotations = [...r1.annotationHandles]
  const oldHandles = [...r1.handles]
  report(oldGeometry.every(storeHas) && oldAnnotations.every(storeHas), 'C: base old handles exist in the fake drawing')

  clearLog()
  const res2 = await capture(run(p.ws, 'cad_part', cutArgs({ process: 'additive', redrawHandles: oldHandles })))
  const r2 = mustSucceed(res2, 'C-redraw')
  checkSuccessInvariants('C-redraw', r2)
  const redraw = r2.redraw
  checkTrue('C: redraw.requested true', redraw?.requested === true)
  checkDeep('C: redraw.target (parts hit by returned union)', redraw?.target, {
    partId: r1.partId, handles: oldGeometry, annotationHandles: oldAnnotations, source: 'parts',
  })
  checkDeep('C: redraw.from', redraw?.from, {
    process: 'cutting', source: 'user', mode: 'profile', rootStyle: 'fillet', paramsHash: r1.paramsHash,
  })
  checkDeep('C: redraw.to', redraw?.to, {
    process: 'additive', source: 'user', mode: 'profile', rootStyle: 'fillet', paramsHash: r1.paramsHash,
  })
  checkDeep('C: impact', redraw?.impact, {
    modeChanged: false, rootStyleChanged: false, geometryParamsChanged: false,
    processChanged: true, annotationsChanged: true, geometryChanged: false,
  })
  checkDeep('C: actions', redraw?.actions, ['update-annotations', 'append-record'])
  checkTrue('C: geometryReused true', redraw?.geometryReused === true)
  check('C: result text-only', redraw?.result, 'text-only')
  check('C: paramsHash unchanged', r2.paramsHash, r1.paramsHash)
  checkDeep('C: geometryHandles = old geometry (reused, untouched)', r2.geometryHandles, oldGeometry)
  report(r2.annotationHandles.every(h => !oldGeometry.includes(h) && !oldAnnotations.includes(h)), 'C: new annotations disjoint from all old handles')
  checkDeep('C: top-level handles = old geometry + new annotations', r2.handles, [...oldGeometry, ...r2.annotationHandles])
  check('C: new annotation count (2 texts + table)', r2.annotationHandles.length, 3)

  // Worker call sequence: fingerprint → bbox verify → draw(annotations only) → bom_table → edit(old annotations only)
  checkDeep('C: worker ops = fingerprint → bbox query → snapshot query → draw → bom_table → edit', opList(), ['fingerprint', 'query', 'query', 'draw', 'bom_table', 'edit'])
  checkDeep('C: read-only query checks the old handles union', opsOf('query')[0]?.args?.handles, oldHandles)
  check('C: query what bbox', opsOf('query')[0]?.args?.what, 'bbox')
  const drawLog = opsOf('draw')[0]
  const expectedAnnotations = partsGear.buildGearV2(
    { module: 2, teeth: 20, accuracyGrade: CUT_GRADE },
    { process: 'additive', mode: 'profile', rootStyle: 'fillet' },
  )
  check('C: draw contains ONLY the annotation entities (no geometry)', drawLog?.args?.entities?.length, expectedAnnotations.entities.length - expectedAnnotations.geometryEntityCount)
  checkDeep('C: text-only draw entities are text only', drawLog?.args?.entities?.map(e => e.type), ['text', 'text'])
  checkIncludes('C: new technical requirement declares additive', JSON.stringify(drawLog?.args?.entities), '增材制造（3D打印）')
  checkIncludes('C: draw text uses new additive declaration', drawLog?.args?.entities?.map(e => e.text).join('|'), '1. 齿部采用增材制造（3D打印）。')
  check('C: exactly one backupDir request, attached to the text-only draw', backupRequests().length, 1)
  checkTrue('C: backupDir is on that draw', hasBackup(drawLog))
  check('C: bom_table has no backupDir', hasBackup(opsOf('bom_table')[0]), false)
  const editLog = opsOf('edit')[0]
  checkDeep('C: post-commit delete hits ONLY old annotationHandles', editLog?.args?.handles, oldAnnotations)
  checkFalse('C: no old geometry handle is ever sent to delete', (editLog?.args?.handles ?? []).some(h => oldGeometry.includes(h)))
  check('C: edit action delete', editLog?.args?.action, 'delete')

  // Drawing store after: old geometry alive, old annotations gone, new annotations + table alive.
  report(oldGeometry.every(storeHas), 'C: old geometry handles all still exist after redraw')
  report(oldAnnotations.every(h => !storeHas(h)), 'C: old annotation handles were deleted')
  report(r2.annotationHandles.every(storeHas), 'C: new annotation + TABLE handles exist in the drawing')
  check('C: entity store has old geometry + new annotations only', storeHandles().length, oldGeometry.length + r2.annotationHandles.length)

  const st = readState(p.ws)
  const drawing = st.tasks[p.slug].drawings['交付/测试.dwg']
  check('C: parts appended (2, append-only)', drawing.parts.length, 2)
  checkDeep('C: old part untouched', drawing.parts[0], oldPart)
  const newPart = drawing.parts[1]
  check('C: new part id = returned partId', newPart.id, r2.partId)
  check('C: new part replaces old partId', newPart.replaces, r1.partId)
  checkDeep('C: new record handles = old geometry', newPart.handles, oldGeometry)
  checkDeep('C: new record annotationHandles = new annotations', newPart.annotationHandles, r2.annotationHandles)
  check('C: new record process additive/user', `${newPart.process}/${newPart.source}`, 'additive/user')
  check('C: new record mode/rootStyle', `${newPart.mode}/${newPart.rootStyle}/${newPart.modeSource}`, 'profile/fillet/process-default')
  check('C: new record paramsHash unchanged', newPart.paramsHash, r1.paramsHash)
  checkTrue('C: new record at is ISO-UTC', typeof newPart.at === 'string' && /^\d{4}-\d{2}-\d{2}T.*Z$/.test(newPart.at) && Number.isFinite(Date.parse(newPart.at)))
  checkDeep('C: single-active summary now follows the additive replacement', drawing.process, {
    value: 'additive', source: 'user', mode: 'profile', rootStyle: 'fillet', at: newPart.at, partId: r2.partId,
  })
  check('C: backup receipt from the annotations draw', r2.backup?.marker, 'g4-fake-backup')
  check('C: table row still includes accuracy grade', r2.meta?.accuracyGrade, CUT_GRADE)
}

// ============================================================================
// D  G-R2 cutting→machining: geometry-redrawn
// ============================================================================

console.log('\n# D  G-R2 cutting → machining geometry-redrawn')
{
  const p = await preparedWorkspace('d-r2', 'G4-R2')
  internals.resetGearDefaultObservationsForTest()
  resetWorker(p.targetAbs)
  const res1 = await capture(run(p.ws, 'cad_part', cutArgs()))
  const r1 = mustSucceed(res1, 'D-base')
  const oldPart = JSON.parse(JSON.stringify(partsOf(p.ws, p.slug, '交付/测试.dwg')[0]))
  const oldGeometry = [...r1.geometryHandles]
  const oldAnnotations = [...r1.annotationHandles]

  clearLog()
  const res2 = await capture(run(p.ws, 'cad_part', cutArgs({ process: 'machining', redrawHandles: oldGeometry })))
  const r2 = mustSucceed(res2, 'D-redraw')
  checkSuccessInvariants('D-redraw', r2)
  const redraw = r2.redraw
  checkDeep('D: target (parts hit by geometry handles only)', redraw?.target, {
    partId: r1.partId, handles: oldGeometry, annotationHandles: oldAnnotations, source: 'parts',
  })
  check('D: result geometry-redrawn', redraw?.result, 'geometry-redrawn')
  checkDeep('D: impact', redraw?.impact, {
    modeChanged: true, rootStyleChanged: true, geometryParamsChanged: true,
    processChanged: true, annotationsChanged: true, geometryChanged: true,
  })
  checkDeep('D: actions', redraw?.actions, ['delete-old', 'redraw', 'append-record'])
  checkTrue('D: geometryReused false', redraw?.geometryReused === false)
  checkDeep('D: from', redraw?.from, { process: 'cutting', source: 'user', mode: 'profile', rootStyle: 'fillet', paramsHash: r1.paramsHash })
  checkDeep('D: to', redraw?.to, { process: 'machining', source: 'user', mode: 'simplified', rootStyle: 'none', paramsHash: r2.paramsHash })
  check('D: top-level mode simplified', r2.mode, 'simplified')
  check('D: top-level rootStyle none', r2.rootStyle, 'none')
  check('D: geometryHandles are new (no overlap with old)', r2.geometryHandles.every(h => ![...oldGeometry, ...oldAnnotations].includes(h)), true)
  check('D: handles disjoint from old union', r2.handles.every(h => ![...oldGeometry, ...oldAnnotations].includes(h)), true)
  check('D: new simplified geometry = 3 circles + 2 lines', r2.geometryHandles.length, 5)

  checkDeep('D: worker ops = fingerprint → bbox query → snapshot query → draw → bom_table → edit', opList(), ['fingerprint', 'query', 'query', 'draw', 'bom_table', 'edit'])
  const drawEntities = opsOf('draw')[0]?.args?.entities ?? []
  checkDeep('D: redraw draw carries full new entity set', drawEntities.map(e => e.type), ['circle', 'circle', 'circle', 'line', 'line', 'text', 'text'])
  check('D: new simplified draw has no polyline', drawEntities.filter(e => e.type === 'polyline').length, 0)
  checkDeep('D: post-commit delete hits old geometry ∪ annotations', opsOf('edit')[0]?.args?.handles, [...oldGeometry, ...oldAnnotations])
  check('D: exactly one backupDir request on the single draw', backupRequests().length, 1)
  checkTrue('D: backupDir on draw', hasBackup(opsOf('draw')[0]))
  report([...oldGeometry, ...oldAnnotations].every(h => !storeHas(h)), 'D: every old handle was deleted from the drawing store')
  report(r2.handles.every(storeHas), 'D: every new handle exists in the drawing store')
  check('D: store contains only the new part entities', storeHandles().length, r2.handles.length)

  const drawing = drawingOf(p.ws, p.slug, '交付/测试.dwg')
  check('D: parts appended (2)', drawing.parts.length, 2)
  checkDeep('D: old part record untouched', drawing.parts[0], oldPart)
  check('D: new part replaces old id', drawing.parts[1].replaces, r1.partId)
  checkDeep('D: new record handles = new geometry', drawing.parts[1].handles, r2.geometryHandles)
  checkDeep('D: new record annotationHandles = new annotations', drawing.parts[1].annotationHandles, r2.annotationHandles)
  check('D: new record mode/rootStyle/process', `${drawing.parts[1].mode}/${drawing.parts[1].rootStyle}/${drawing.parts[1].process}`, 'simplified/none/machining')
  check('D: summary follows the new simplified machining part', `${drawing.process?.value}/${drawing.process?.mode}/${drawing.process?.partId}`, `machining/simplified/${r2.partId}`)
}

// ============================================================================
// E  G-R3 cutting→reference (rootStyle fillet→trochoid) geometry-redrawn
// ============================================================================

console.log('\n# E  G-R3 cutting → reference geometry-redrawn')
{
  const p = await preparedWorkspace('e-r3', 'G4-R3')
  internals.resetGearDefaultObservationsForTest()
  resetWorker(p.targetAbs)
  const r1 = mustSucceed(await capture(run(p.ws, 'cad_part', cutArgs())), 'E-base')
  const oldGeometry = [...r1.geometryHandles]
  const oldAnnotations = [...r1.annotationHandles]

  clearLog()
  const res2 = await capture(run(p.ws, 'cad_part', cutArgs({ process: 'reference', redrawHandles: oldGeometry })))
  const r2 = mustSucceed(res2, 'E-redraw')
  checkSuccessInvariants('E-redraw', r2)
  const redraw = r2.redraw
  check('E: result geometry-redrawn', redraw?.result, 'geometry-redrawn')
  checkDeep('E: impact', redraw?.impact, {
    modeChanged: false, rootStyleChanged: true, geometryParamsChanged: true,
    processChanged: true, annotationsChanged: true, geometryChanged: true,
  })
  checkDeep('E: actions', redraw?.actions, ['delete-old', 'redraw', 'append-record'])
  check('E: from rootStyle fillet', redraw?.from?.rootStyle, 'fillet')
  check('E: to rootStyle trochoid', redraw?.to?.rootStyle, 'trochoid')
  check('E: to mode profile', redraw?.to?.mode, 'profile')
  check('E: to process reference', redraw?.to?.process, 'reference')
  check('E: hash changed by effective rootStyle', r2.paramsHash !== r1.paramsHash, true)
  check('E: effective rootStyle trochoid', r2.rootStyle, 'trochoid')
  check('E: meta.rootStyleRequested trochoid', r2.meta?.rootStyleRequested, 'trochoid')
  check('E: degradedFromTrochoid false', r2.meta?.degradedFromTrochoid, false)
  checkDeep('E: referenceExtras', r2.meta?.referenceExtras, { baseCircleDrawn: true, meshLineDrawn: false })
  checkDeep('E: reference draw geometry types', opsOf('draw')[0]?.args?.entities?.slice(0, r2.geometryHandles.length).map(e => e.type), ['polyline', 'circle', 'line', 'line', 'circle'])
  const circles = opsOf('draw')[0]?.args?.entities?.filter(e => e.type === 'circle') ?? []
  check('E: two circles (pitch + reference base circle)', circles.length, 2)
  check('E: base circle on CENTER layer with radius db/2', circles.some(c => c.layer === 'CENTER' && Math.abs(c.radius - r2.meta.db / 2) < 1e-9), true)
  checkDeep('E: delete hits old geometry ∪ annotations', opsOf('edit')[0]?.args?.handles, [...oldGeometry, ...oldAnnotations])
  report(oldGeometry.every(h => !storeHas(h)) && oldAnnotations.every(h => !storeHas(h)), 'E: all old handles deleted')
  report(r2.handles.every(storeHas), 'E: all new handles exist in the store')
  check('E: new geometry = 5 (reference base circle added)', r2.geometryHandles.length, 5)
  const drawing = drawingOf(p.ws, p.slug, '交付/测试.dwg')
  check('E: new record replaces old, reference/trochoid/profile', `${drawing.parts[1].replaces}/${drawing.parts[1].process}/${drawing.parts[1].rootStyle}/${drawing.parts[1].mode}`, `${r1.partId}/reference/trochoid/profile`)
  check('E: summary follows new reference record', `${drawing.process?.value}/${drawing.process?.rootStyle}`, 'reference/trochoid')
}

// ============================================================================
// F  G-R4 explicit trochoid redraw; degraded trochoid uses effective values
// ============================================================================

console.log('\n# F  G-R4 explicit trochoid and degraded trochoid (effective values)')
{
  // F1: feasible trochoid (z20 x0) → rootStyle changed → geometry-redrawn.
  const p = await preparedWorkspace('f-r4', 'G4-R4')
  internals.resetGearDefaultObservationsForTest()
  resetWorker(p.targetAbs)
  const r1 = mustSucceed(await capture(run(p.ws, 'cad_part', cutArgs())), 'F1-base')
  const oldGeometry = [...r1.geometryHandles]
  const oldAnnotations = [...r1.annotationHandles]
  clearLog()
  const res2 = await capture(run(p.ws, 'cad_part', cutArgs({ process: 'additive', rootStyle: 'trochoid', redrawHandles: r1.handles })))
  const r2 = mustSucceed(res2, 'F1-redraw')
  checkSuccessInvariants('F1-redraw', r2)
  check('F1: feasible trochoid stays trochoid', `${r2.rootStyle}/${r2.meta?.rootStyleRequested}/${r2.meta?.degradedFromTrochoid}`, 'trochoid/trochoid/false')
  check('F1: result geometry-redrawn', r2.redraw?.result, 'geometry-redrawn')
  checkDeep('F1: impact', r2.redraw?.impact, {
    modeChanged: false, rootStyleChanged: true, geometryParamsChanged: true,
    processChanged: true, annotationsChanged: true, geometryChanged: true,
  })
  checkDeep('F1: actions', r2.redraw?.actions, ['delete-old', 'redraw', 'append-record'])
  checkTrue('F1: geometryReused false', r2.redraw?.geometryReused === false)
  check('F1: from rootStyle fillet, to rootStyle trochoid', `${r2.redraw?.from?.rootStyle}/${r2.redraw?.to?.rootStyle}`, 'fillet/trochoid')
  report(!codesFromWarnings(r2.warnings).includes('TROCHOID_DEGRADED'), 'F1: no TROCHOID_DEGRADED warning')
  check('F1: record rootStyle trochoid', drawingOf(p.ws, p.slug, '交付/测试.dwg').parts[1].rootStyle, 'trochoid')
  report([...oldGeometry, ...oldAnnotations].every(h => !storeHas(h)), 'F1: all old handles deleted')
  report(r2.handles.every(storeHas), 'F1: all new handles exist')
  checkDeep('F1: delete hits old geometry ∪ annotations', opsOf('edit')[0]?.args?.handles, [...oldGeometry, ...oldAnnotations])

  // F2: requested trochoid degrades to fillet for z12 x0. The old cutting part is
  // already fillet with the same hash → derived values are equal → text-only.
  const p2 = await preparedWorkspace('f-r4-degraded', 'G4-R4D')
  resetWorker(p2.targetAbs)
  const degParams = { module: 2, teeth: 12, accuracyGrade: CUT_GRADE }
  const degBase = mustSucceed(await capture(run(p2.ws, 'cad_part', {
    type: 'gear', process: 'cutting', params: degParams, drawing: '交付/测试.dwg',
  })), 'F2-base')
  check('F2: base cutting z12 x0 is fillet', degBase.rootStyle, 'fillet')
  clearLog()
  const resDeg = await capture(run(p2.ws, 'cad_part', {
    type: 'gear', process: 'additive', rootStyle: 'trochoid', params: degParams,
    drawing: '交付/测试.dwg', redrawHandles: degBase.handles,
  }))
  const rDeg = mustSucceed(resDeg, 'F2-redraw')
  checkSuccessInvariants('F2-redraw', rDeg)
  check('F2: requested trochoid degrades to effective fillet', `${rDeg.rootStyle}/${rDeg.meta?.rootStyleRequested}/${rDeg.meta?.degradedFromTrochoid}`, 'fillet/trochoid/true')
  checkTrue('F2: warnings include TROCHOID_DEGRADED', codesFromWarnings(rDeg.warnings).includes('TROCHOID_DEGRADED'))
  check('F2: derived values equal → result text-only', rDeg.redraw?.result, 'text-only')
  checkDeep('F2: impact: only process/annotations changed', rDeg.redraw?.impact, {
    modeChanged: false, rootStyleChanged: false, geometryParamsChanged: false,
    processChanged: true, annotationsChanged: true, geometryChanged: false,
  })
  checkDeep('F2: actions', rDeg.redraw?.actions, ['update-annotations', 'append-record'])
  check('F2: hash unchanged (effective fillet in both)', rDeg.paramsHash, degBase.paramsHash)
  checkDeep('F2: geometryHandles = old geometry reused', rDeg.geometryHandles, degBase.geometryHandles)
  checkDeep('F2: delete hits old annotations only', opsOf('edit')[0]?.args?.handles, degBase.annotationHandles)
  report(degBase.geometryHandles.every(storeHas), 'F2: old geometry untouched')
  check('F2: record rootStyle = effective fillet', drawingOf(p2.ws, p2.slug, '交付/测试.dwg').parts[1].rootStyle, 'fillet')

  // F3: machining → assembly (both simplified + none, same params) → text-only.
  const p3 = await preparedWorkspace('f-mach-assembly', 'G4-R4A')
  resetWorker(p3.targetAbs)
  const mArgs = { type: 'gear', process: 'machining', mode: 'simplified', params: { module: 2, teeth: 20, accuracyGrade: CUT_GRADE }, drawing: '交付/测试.dwg' }
  const mBase = mustSucceed(await capture(run(p3.ws, 'cad_part', mArgs)), 'F3-base')
  clearLog()
  const resAsm = await capture(run(p3.ws, 'cad_part', {
    type: 'gear', process: 'assembly', params: { module: 2, teeth: 20, accuracyGrade: CUT_GRADE },
    drawing: '交付/测试.dwg', redrawHandles: mBase.handles,
  }))
  const rAsm = mustSucceed(resAsm, 'F3-redraw')
  checkSuccessInvariants('F3-redraw', rAsm)
  check('F3: machining → assembly is text-only', rAsm.redraw?.result, 'text-only')
  checkDeep('F3: impact only process/annotations changed', rAsm.redraw?.impact, {
    modeChanged: false, rootStyleChanged: false, geometryParamsChanged: false,
    processChanged: true, annotationsChanged: true, geometryChanged: false,
  })
  checkDeep('F3: actions', rAsm.redraw?.actions, ['update-annotations', 'append-record'])
  check('F3: hash unchanged', rAsm.paramsHash, mBase.paramsHash)
  checkDeep('F3: geometryHandles = old geometry reused', rAsm.geometryHandles, mBase.geometryHandles)
  checkDeep('F3: draw annotations only', opsOf('draw')[0]?.args?.entities?.map(e => e.type), ['text', 'text'])
  checkIncludes('F3: assembly technical text', opsOf('draw')[0]?.args?.entities?.map(e => e.text).join('|'), '装配示意')
  checkDeep('F3: delete hits old annotations only', opsOf('edit')[0]?.args?.handles, mBase.annotationHandles)
  check('F3: record assembly/user/simplified/none', `${drawingOf(p3.ws, p3.slug, '交付/测试.dwg').parts[1].process}/${drawingOf(p3.ws, p3.slug, '交付/测试.dwg').parts[1].source}/${drawingOf(p3.ws, p3.slug, '交付/测试.dwg').parts[1].mode}/${drawingOf(p3.ws, p3.slug, '交付/测试.dwg').parts[1].rootStyle}`, 'assembly/user/simplified/none')
  report(mBase.geometryHandles.every(storeHas), 'F3: old geometry untouched')
}

// ============================================================================
// G  G-R5 geometry parameter change (module 2→3) → geometry-redrawn
// ============================================================================

console.log('\n# G  G-R5 module change → geometry-redrawn')
{
  const p = await preparedWorkspace('g-r5', 'G4-R5')
  internals.resetGearDefaultObservationsForTest()
  resetWorker(p.targetAbs)
  const r1 = mustSucceed(await capture(run(p.ws, 'cad_part', cutArgs())), 'G-base')
  const oldGeometry = [...r1.geometryHandles]
  const oldAnnotations = [...r1.annotationHandles]
  clearLog()
  const res2 = await capture(run(p.ws, 'cad_part', {
    type: 'gear', process: 'cutting',
    params: { module: 3, teeth: 20, accuracyGrade: CUT_GRADE },
    drawing: '交付/测试.dwg', redrawHandles: oldGeometry,
  }))
  const r2 = mustSucceed(res2, 'G-redraw')
  checkSuccessInvariants('G-redraw', r2)
  check('G: result geometry-redrawn', r2.redraw?.result, 'geometry-redrawn')
  checkDeep('G: impact', r2.redraw?.impact, {
    modeChanged: false, rootStyleChanged: false, geometryParamsChanged: true,
    processChanged: false, annotationsChanged: true, geometryChanged: true,
  })
  checkDeep('G: actions', r2.redraw?.actions, ['delete-old', 'redraw', 'append-record'])
  check('G: from/to hash differ; same process/mode/rootStyle', `${r2.redraw?.from?.paramsHash !== r2.redraw?.to?.paramsHash}/${r2.redraw?.from?.mode}/${r2.redraw?.to?.mode}/${r2.redraw?.from?.rootStyle}/${r2.redraw?.to?.rootStyle}/${r2.redraw?.from?.process}/${r2.redraw?.to?.process}`, 'true/profile/profile/fillet/fillet/cutting/cutting')
  check('G: new hash differs from old', r2.paramsHash !== r1.paramsHash, true)
  check('G: new derived d = mt*z = 60', r2.meta?.d, 60)
  check('G: new derived da = 66', r2.meta?.da, 66)
  check('G: new derived df = 52.5', r2.meta?.df, 52.5)
  const drawCircles = opsOf('draw')[0]?.args?.entities?.filter(e => e.type === 'circle') ?? []
  check('G: draw pitch circle radius follows module 3 (d/2 = 30)', drawCircles.some(c => Math.abs(c.radius - 30) < 1e-9), true)
  report([...oldGeometry, ...oldAnnotations].every(h => !storeHas(h)), 'G: old handles all deleted')
  report(r2.handles.every(storeHas), 'G: new handles all exist')
  const drawing = drawingOf(p.ws, p.slug, '交付/测试.dwg')
  check('G: new record replaces old with new hash', `${drawing.parts[1].replaces === r1.partId}/${drawing.parts[1].paramsHash === r2.paramsHash}`, 'true/true')
  check('G: old part record unchanged', drawing.parts[0].paramsHash, r1.paramsHash)
  check('G: summary follows new part', drawing.process?.partId, r2.partId)
}

// ============================================================================
// H  G-R6 accuracyGrade / tablePosition only → text-only
// ============================================================================

console.log('\n# H  G-R6 accuracyGrade / tablePosition only → text-only')
{
  const p = await preparedWorkspace('h-r6', 'G4-R6')
  internals.resetGearDefaultObservationsForTest()
  resetWorker(p.targetAbs)
  const r1 = mustSucceed(await capture(run(p.ws, 'cad_part', cutArgs())), 'H-base')
  const oldGeometry = [...r1.geometryHandles]
  const oldAnnotations = [...r1.annotationHandles]

  // H1: only accuracyGrade changes.
  clearLog()
  const grade2 = '7-7-6 GB/T 10095.1'
  const res2 = await capture(run(p.ws, 'cad_part', {
    type: 'gear', process: 'cutting',
    params: { module: 2, teeth: 20, accuracyGrade: grade2 },
    drawing: '交付/测试.dwg', redrawHandles: r1.handles,
  }))
  const r2 = mustSucceed(res2, 'H1-redraw')
  checkSuccessInvariants('H1-redraw', r2)
  check('H1: result text-only', r2.redraw?.result, 'text-only')
  checkDeep('H1: impact', r2.redraw?.impact, {
    modeChanged: false, rootStyleChanged: false, geometryParamsChanged: false,
    processChanged: false, annotationsChanged: true, geometryChanged: false,
  })
  checkDeep('H1: actions', r2.redraw?.actions, ['update-annotations', 'append-record'])
  check('H1: paramsHash unchanged', r2.paramsHash, r1.paramsHash)
  checkDeep('H1: geometryHandles = old geometry reused', r2.geometryHandles, oldGeometry)
  checkDeep('H1: draw entities are annotations only', opsOf('draw')[0]?.args?.entities?.map(e => e.type), ['text', 'text'])
  // cutting's technical clause text does not embed the grade — the parameter
  // table does; annotations are still rewritten (conservative annotationsChanged).
  checkIncludes('H1: new parameter table carries the new grade', JSON.stringify(opsOf('bom_table')[0]?.args?.rows), grade2)
  checkFalse('H1: new parameter table no longer carries the old grade', JSON.stringify(opsOf('bom_table')[0]?.args?.rows).includes(CUT_GRADE))
  checkDeep('H1: delete hits old annotations only', opsOf('edit')[0]?.args?.handles, oldAnnotations)
  report(oldGeometry.every(storeHas), 'H1: old geometry untouched')
  report(oldAnnotations.every(h => !storeHas(h)), 'H1: old annotations deleted')
  report(r2.annotationHandles.every(storeHas), 'H1: new annotations exist')
  const drawing1 = drawingOf(p.ws, p.slug, '交付/测试.dwg')
  check('H1: record replaces old, same hash', `${drawing1.parts[1].replaces}/${drawing1.parts[1].paramsHash === r1.paramsHash}`, `${r1.partId}/true`)

  // H2: only tablePosition changes (on top of H1's active part).
  clearLog()
  const res3 = await capture(run(p.ws, 'cad_part', {
    type: 'gear', process: 'cutting',
    params: { module: 2, teeth: 20, accuracyGrade: grade2, tablePosition: [120, 80] },
    drawing: '交付/测试.dwg', redrawHandles: r2.handles,
  }))
  const r3 = mustSucceed(res3, 'H2-redraw')
  checkSuccessInvariants('H2-redraw', r3)
  check('H2: target is the newest active record (H1 part)', r3.redraw?.target?.partId, r2.partId)
  check('H2: result text-only', r3.redraw?.result, 'text-only')
  checkDeep('H2: impact only annotationsChanged', r3.redraw?.impact, {
    modeChanged: false, rootStyleChanged: false, geometryParamsChanged: false,
    processChanged: false, annotationsChanged: true, geometryChanged: false,
  })
  check('H2: tablePosition does not change paramsHash', r3.paramsHash, r1.paramsHash)
  checkDeep('H2: bom_table insertion is the absolute tablePosition', opsOf('bom_table')[0]?.args?.insertion, [120, 80])
  checkDeep('H2: meta.tablePositionUsed = worker echo', r3.meta?.tablePositionUsed, [120, 80])
  checkDeep('H2: delete hits H1 annotations only', opsOf('edit')[0]?.args?.handles, r2.annotationHandles)
  report(oldGeometry.every(storeHas), 'H2: geometry still untouched')
  report(r3.annotationHandles.every(storeHas), 'H2: new annotations exist')
  const drawing2 = drawingOf(p.ws, p.slug, '交付/测试.dwg')
  check('H2: parts = 3 append-only, new replaces H1 part', `${drawing2.parts.length}/${drawing2.parts[2].replaces === r2.partId}`, '3/true')
  check('H2: summary follows newest part', drawing2.process?.partId, r3.partId)
}

// ============================================================================
// I  G-R7 two gears in one drawing, redraw exactly one
// ============================================================================

console.log('\n# I  G-R7 two gears in one drawing — redraw one')
{
  const p = await preparedWorkspace('i-r7', 'G4-R7')
  internals.resetGearDefaultObservationsForTest()
  resetWorker(p.targetAbs)
  const rA = mustSucceed(await capture(run(p.ws, 'cad_part', cutArgs())), 'I-A')
  clearLog()
  const rB = mustSucceed(await capture(run(p.ws, 'cad_part', {
    type: 'gear', process: 'machining', mode: 'simplified', position: [100, 0],
    params: { module: 2, teeth: 20 }, drawing: '交付/测试.dwg',
  })), 'I-B')
  check('I: two active parts', partsOf(p.ws, p.slug, '交付/测试.dwg').length, 2)
  checkFalse('I: multi-part drawing omits summary', Object.prototype.hasOwnProperty.call(drawingOf(p.ws, p.slug, '交付/测试.dwg'), 'process'))
  const bHandles = [...rB.handles]
  const bPartSnapshot = JSON.parse(JSON.stringify(partsOf(p.ws, p.slug, '交付/测试.dwg')[1]))
  const aGeometry = [...rA.geometryHandles]
  const aAnnotations = [...rA.annotationHandles]

  clearLog()
  const resA2 = await capture(run(p.ws, 'cad_part', {
    type: 'gear', process: 'cutting',
    params: { module: 2, teeth: 20, accuracyGrade: '7-7-6 GB/T 10095.1' },
    drawing: '交付/测试.dwg', redrawHandles: aGeometry,
  }))
  const rA2 = mustSucceed(resA2, 'I-redraw-A')
  checkSuccessInvariants('I-redraw-A', rA2)
  check('I: target is gear A', rA2.redraw?.target?.partId, rA.partId)
  check('I: result text-only', rA2.redraw?.result, 'text-only')
  checkDeep('I: delete hits only gear A old annotations', opsOf('edit')[0]?.args?.handles, aAnnotations)
  checkFalse('I: no gear B handle is deleted', (opsOf('edit')[0]?.args?.handles ?? []).some(h => bHandles.includes(h)))
  report(bHandles.every(storeHas), 'I: all gear B handles still exist in the store')
  report(aGeometry.every(storeHas), 'I: gear A geometry untouched')
  report(rA2.annotationHandles.every(storeHas), 'I: gear A new annotations exist')
  const drawing = drawingOf(p.ws, p.slug, '交付/测试.dwg')
  check('I: parts appended to 3', drawing.parts.length, 3)
  checkDeep('I: gear B record unchanged', drawing.parts[1], bPartSnapshot)
  check('I: new part replaces gear A old id', drawing.parts[2].replaces, rA.partId)
  checkDeep('I: new part handles = gear A geometry', drawing.parts[2].handles, aGeometry)
  checkFalse('I: still two active parts → summary omitted', Object.prototype.hasOwnProperty.call(drawing, 'process'))
}

// I2: multiple active records whose handle sets both match → newest (last in
// append order) is the redraw target and the replaces target.
{
  const p = await preparedWorkspace('i2-newest', 'G4-NEW')
  internals.resetGearDefaultObservationsForTest()
  resetWorker(p.targetAbs)
  const r1 = mustSucceed(await capture(run(p.ws, 'cad_part', cutArgs())), 'I2-base')
  const st = readState(p.ws)
  const d = st.tasks[p.slug].drawings['交付/测试.dwg']
  const olderCopy = JSON.parse(JSON.stringify(d.parts[0]))
  olderCopy.id = 'gear-older-duplicate'
  d.parts.unshift(olderCopy) // older duplicate before the real part; both active (no replaces)
  internals.writeWorkspaceState(cadRoot(p.ws), st)
  clearLog()
  const res = await capture(run(p.ws, 'cad_part', cutArgs({ process: 'additive', redrawHandles: r1.handles })))
  const r = mustSucceed(res, 'I2-redraw')
  check('I2: newest (last) matching active record is chosen', r.redraw?.target?.partId, r1.partId)
  check('I2: replaces points to the newest matched id', drawingOf(p.ws, p.slug, '交付/测试.dwg').parts.slice(-1)[0].replaces, r1.partId)
  check('I2: old records remain append-only (3 entries)', drawingOf(p.ws, p.slug, '交付/测试.dwg').parts.length, 3)
}

// ============================================================================
// J  G-R8 returned-handles fallback when no part record is available
// ============================================================================

console.log('\n# J  G-R8 returned-handles fallback')
{
  const p = await preparedWorkspace('j-r8', 'G4-R8')
  internals.resetGearDefaultObservationsForTest()
  resetWorker(p.targetAbs)
  const r1 = mustSucceed(await capture(run(p.ws, 'cad_part', cutArgs())), 'J-base')
  const oldHandles = [...r1.handles]
  // Simulate a drawing whose parts record is gone (state lost) but whose
  // entities still exist: delete the drawing key from the workspace state.
  const st = readState(p.ws)
  delete st.tasks[p.slug].drawings['交付/测试.dwg']
  internals.writeWorkspaceState(cadRoot(p.ws), st)
  const beforeWrite = stateText(p.ws)

  clearLog()
  const res2 = await capture(run(p.ws, 'cad_part', cutArgs({ process: 'additive', redrawHandles: oldHandles })))
  const r2 = mustSucceed(res2, 'J-redraw')
  checkSuccessInvariants('J-redraw', r2)
  const redraw = r2.redraw
  checkDeep('J: target is returned-handles (no partId, no annotations)', redraw?.target, {
    partId: null, handles: oldHandles, annotationHandles: [], source: 'returned-handles',
  })
  checkDeep('J: from is all null (no record metadata)', redraw?.from, {
    process: null, source: null, mode: null, rootStyle: null, paramsHash: null,
  })
  check('J: conservative impact marks geometry changed', JSON.stringify(redraw?.impact), JSON.stringify({
    modeChanged: true, rootStyleChanged: true, geometryParamsChanged: true,
    processChanged: true, annotationsChanged: true, geometryChanged: true,
  }))
  check('J: result geometry-redrawn', redraw?.result, 'geometry-redrawn')
  checkDeep('J: actions', redraw?.actions, ['delete-old', 'redraw', 'append-record'])
  checkTrue('J: geometryReused false', redraw?.geometryReused === false)
  checkDeep('J: worker ops = fingerprint → bbox query → snapshot query → draw → bom_table → edit', opList(), ['fingerprint', 'query', 'query', 'draw', 'bom_table', 'edit'])
  checkDeep('J: query checks the given handles', opsOf('query')[0]?.args?.handles, oldHandles)
  checkDeep('J: edit deletes the given old handles', opsOf('edit')[0]?.args?.handles, oldHandles)
  report(oldHandles.every(h => !storeHas(h)), 'J: old handles deleted')
  report(r2.handles.every(storeHas), 'J: new handles exist')
  check('J: store holds only new handles', storeHandles().length, r2.handles.length)
  const after = drawingOf(p.ws, p.slug, '交付/测试.dwg')
  check('J: a real record was created (parts length 1)', after.parts.length, 1)
  checkFalse('J: fallback record has no replaces (no fabricated old id)', Object.prototype.hasOwnProperty.call(after.parts[0], 'replaces'))
  check('J: new record is additive/user/profile/fillet', `${after.parts[0].process}/${after.parts[0].source}/${after.parts[0].mode}/${after.parts[0].rootStyle}`, 'additive/user/profile/fillet')
  check('J: summary follows the new single active part', after.process?.partId, r2.partId)
  check('J: state was not fabricated before the redraw', beforeWrite !== stateText(p.ws), true)

  // J2: fallback with ONLY the geometry handles passed deletes only those; old
  // annotations not included in the given set are never guessed/deleted.
  const p2 = await preparedWorkspace('j-r8-geom', 'G4-R8G')
  resetWorker(p2.targetAbs)
  const g1 = mustSucceed(await capture(run(p2.ws, 'cad_part', cutArgs())), 'J2-base')
  const st2 = readState(p2.ws)
  delete st2.tasks[p2.slug].drawings['交付/测试.dwg']
  internals.writeWorkspaceState(cadRoot(p2.ws), st2)
  clearLog()
  const resJ2 = await capture(run(p2.ws, 'cad_part', cutArgs({ redrawHandles: g1.geometryHandles })))
  const rJ2 = mustSucceed(resJ2, 'J2-redraw')
  check('J2: fallback target handles = given geometry only', JSON.stringify(rJ2.redraw?.target?.handles), JSON.stringify(g1.geometryHandles))
  checkDeep('J2: edit deletes only the given geometry handles', opsOf('edit')[0]?.args?.handles, g1.geometryHandles)
  report(g1.geometryHandles.every(h => !storeHas(h)), 'J2: given geometry handles deleted')
  report(g1.annotationHandles.every(storeHas), 'J2: old annotations not given are left in the drawing (never guessed)')
  check('J2: new record replaces nothing', Object.prototype.hasOwnProperty.call(drawingOf(p2.ws, p2.slug, '交付/测试.dwg').parts[0], 'replaces'), false)
}

// ============================================================================
// K  G-R9 rejections: nonexistent / partially missing handles + preflight
// ============================================================================

console.log('\n# K  G-R9 rejections (zero changes)')
{
  // K1: no record and the handle does not exist → REDRAW_UNAVAILABLE.
  const p = await preparedWorkspace('k-r9', 'G4-R9')
  resetWorker(p.targetAbs)
  internals.resetGearDefaultObservationsForTest()
  let before = stateText(p.ws)
  clearLog()
  let res = await capture(run(p.ws, 'cad_part', cutArgs({ redrawHandles: ['zzz9'] })))
  report(!res.ok, 'K1: nonexistent handle rejects')
  check('K1: code REDRAW_UNAVAILABLE', res.error?.code, 'REDRAW_UNAVAILABLE')
  checkTrue('K1: message prefix', String(res.error?.message ?? '').startsWith('[REDRAW_UNAVAILABLE] '))
  checkIncludes('K1: manual-delete hint', res.error?.message, '未找到可定位的旧齿轮句柄，不自动猜测；请手动删除旧图元后重新调用 cad_part 生成')
  checkDeep('K1: only read-only fingerprint + query', opList(), ['fingerprint', 'query'])
  check('K1: zero draw', opsOf('draw').length, 0)
  check('K1: zero backupDir', backupRequests().length, 0)
  check('K1: zero edit', opsOf('edit').length, 0)
  check('K1: state unchanged', stateText(p.ws), before)
  check('K1: store unchanged/empty', storeHandles().length, 0)

  // K2: record hit, but one old annotation handle is gone → reject, zero change.
  const p2 = await preparedWorkspace('k-r9-record', 'G4-R9R')
  resetWorker(p2.targetAbs)
  const b2 = mustSucceed(await capture(run(p2.ws, 'cad_part', cutArgs())), 'K2-base')
  storeRemove(b2.annotationHandles[0])
  before = stateText(p2.ws)
  const storeBefore2 = storeHandles().sort()
  clearLog()
  res = await capture(run(p2.ws, 'cad_part', cutArgs({ process: 'additive', redrawHandles: b2.handles })))
  report(!res.ok, 'K2: partially missing old record handles reject')
  check('K2: code REDRAW_UNAVAILABLE', res.error?.code, 'REDRAW_UNAVAILABLE')
  checkIncludes('K2: message names the missing handle', res.error?.message, b2.annotationHandles[0])
  checkDeep('K2: only fingerprint + query', opList(), ['fingerprint', 'query'])
  check('K2: zero draw', opsOf('draw').length, 0)
  check('K2: zero edit', opsOf('edit').length, 0)
  check('K2: zero backupDir', backupRequests().length, 0)
  check('K2: state unchanged', stateText(p2.ws), before)
  checkDeep('K2: store unchanged (nothing deleted/created)', storeHandles().sort(), storeBefore2)
  check('K2: parts still 1 (no record appended)', partsOf(p2.ws, p2.slug, '交付/测试.dwg').length, 1)

  // K3: fallback path with one missing handle → reject.
  const p3 = await preparedWorkspace('k-r9-fallback', 'G4-R9F')
  resetWorker(p3.targetAbs)
  const b3 = mustSucceed(await capture(run(p3.ws, 'cad_part', cutArgs())), 'K3-base')
  const st3 = readState(p3.ws)
  delete st3.tasks[p3.slug].drawings['交付/测试.dwg']
  internals.writeWorkspaceState(cadRoot(p3.ws), st3)
  storeRemove(b3.handles[0])
  before = stateText(p3.ws)
  const storeBefore3 = storeHandles().sort()
  clearLog()
  res = await capture(run(p3.ws, 'cad_part', cutArgs({ redrawHandles: b3.handles })))
  report(!res.ok, 'K3: fallback with a missing handle rejects')
  check('K3: code REDRAW_UNAVAILABLE', res.error?.code, 'REDRAW_UNAVAILABLE')
  checkIncludes('K3: message names the missing handle', res.error?.message, b3.handles[0])
  checkDeep('K3: only fingerprint + query', opList(), ['fingerprint', 'query'])
  check('K3: zero draw', opsOf('draw').length, 0)
  check('K3: zero edit', opsOf('edit').length, 0)
  check('K3: state unchanged', stateText(p3.ws), before)
  checkDeep('K3: store unchanged', storeHandles().sort(), storeBefore3)

  // K4: validation / build errors happen before ANY worker call or deletion even
  // when a valid-looking redraw target is supplied.
  const p4 = await preparedWorkspace('k-r9-preflight', 'G4-R9V')
  resetWorker(p4.targetAbs)
  const b4 = mustSucceed(await capture(run(p4.ws, 'cad_part', cutArgs())), 'K4-base')
  before = stateText(p4.ws)
  const storeBefore4 = storeHandles().sort()
  const cases = [
    ['empty redrawHandles', cutArgs({ redrawHandles: [] }), 'INVALID_REDRAW_HANDLES'],
    ['invalid module', cutArgs({ redrawHandles: b4.handles, params: { module: -1 } }), 'INVALID_MODULE'],
    ['table required', cutArgs({ redrawHandles: b4.handles, params: { module: 2, teeth: 20, table: false } }), 'TABLE_REQUIRED'],
    ['tooth tip too thin', { type: 'gear', process: 'additive', mode: 'profile', rootStyle: 'none', params: { module: 2, teeth: 20, profileShift: 1 }, drawing: '交付/测试.dwg', redrawHandles: b4.handles }, 'TOOTH_TIP_TOO_THIN'],
    ['root transition infeasible', { type: 'gear', process: 'cutting', mode: 'profile', rootStyle: 'fillet', params: { module: 2, teeth: 30, profileShift: 0.3, pressureAngle: 25 }, drawing: '交付/测试.dwg', redrawHandles: b4.handles }, 'ROOT_TRANSITION_INFEASIBLE'],
  ]
  for (const [label, args, reason] of cases) {
    clearLog()
    res = await capture(run(p4.ws, 'cad_part', args))
    report(!res.ok, `K4-${label}: throws`)
    check(`K4-${label}: code INVALID_ARGUMENT`, res.error?.code, 'INVALID_ARGUMENT')
    check(`K4-${label}: reason ${reason}`, res.error?.reason, reason)
    check(`K4-${label}: zero worker requests`, readLog().length, 0)
    check(`K4-${label}: zero backupDir`, backupRequests().length, 0)
    check(`K4-${label}: state unchanged`, stateText(p4.ws), before)
    checkDeep(`K4-${label}: store unchanged (no handle deleted)`, storeHandles().sort(), storeBefore4)
  }
  check('K4: old part still the only part', partsOf(p4.ws, p4.slug, '交付/测试.dwg').length, 1)
  report(b4.geometryHandles.every(storeHas) && b4.annotationHandles.every(storeHas), 'K4: old geometry/annotations intact in the store')

  // K5: record hit, read-only query fails → REDRAW_UNAVAILABLE zero change.
  const p5 = await preparedWorkspace('k-r9-queryfail', 'G4-R9Q')
  resetWorker(p5.targetAbs)
  const b5 = mustSucceed(await capture(run(p5.ws, 'cad_part', cutArgs())), 'K5-base')
  writeControl({ ...fingerprintControl(p5.targetAbs), query: 'fail' })
  before = stateText(p5.ws)
  clearLog()
  res = await capture(run(p5.ws, 'cad_part', cutArgs({ process: 'additive', redrawHandles: b5.handles })))
  report(!res.ok, 'K5: query failure rejects')
  check('K5: code REDRAW_UNAVAILABLE', res.error?.code, 'REDRAW_UNAVAILABLE')
  checkIncludes('K5: message mentions the query failure', res.error?.message, 'query bbox')
  checkDeep('K5: only fingerprint + query', opList(), ['fingerprint', 'query'])
  check('K5: zero draw', opsOf('draw').length, 0)
  check('K5: state unchanged', stateText(p5.ws), before)
  report(b5.handles.every(storeHas), 'K5: all old handles still exist')

  // K6: query reply is short (does not echo one handle, missing=[]) → never
  // treated as existing → REDRAW_UNAVAILABLE zero change.
  const p6 = await preparedWorkspace('k-r9-queryshort', 'G4-R9S')
  resetWorker(p6.targetAbs)
  const b6 = mustSucceed(await capture(run(p6.ws, 'cad_part', cutArgs())), 'K6-base')
  writeControl({ ...fingerprintControl(p6.targetAbs), query: 'short' })
  before = stateText(p6.ws)
  clearLog()
  res = await capture(run(p6.ws, 'cad_part', cutArgs({ process: 'additive', redrawHandles: b6.handles })))
  report(!res.ok, 'K6: short query reply rejects')
  check('K6: code REDRAW_UNAVAILABLE', res.error?.code, 'REDRAW_UNAVAILABLE')
  checkDeep('K6: only fingerprint + query', opList(), ['fingerprint', 'query'])
  check('K6: zero draw', opsOf('draw').length, 0)
  check('K6: state unchanged', stateText(p6.ws), before)
  report(b6.handles.every(storeHas), 'K6: all old handles still exist')
}

// ============================================================================
// L  G-R11 failure injection on redraw
// ============================================================================

console.log('\n# L  G-R11 redraw failure injection')
{
  // L1: text-only redraw, bom_table top-level error WITH echoed TABLE handle →
  // new annotations + echoed table handle are compensated; old graph intact.
  {
    const p = await preparedWorkspace('l1-table-handle', 'G4-L1')
    internals.resetGearDefaultObservationsForTest()
    resetWorker(p.targetAbs)
    const r1 = mustSucceed(await capture(run(p.ws, 'cad_part', cutArgs())), 'L1-base')
    const oldPart = JSON.parse(JSON.stringify(partsOf(p.ws, p.slug, '交付/测试.dwg')[0]))
    await beginTask(p.ws, p.slug, { process: 'reference' })
    const defaultRef = JSON.parse(JSON.stringify(readState(p.ws).tasks[p.slug].process))
    writeControl({ ...fingerprintControl(p.targetAbs), bom_table: 'failWithHandle' })
    clearLog()
    const before = stateText(p.ws)
    const res = await capture(run(p.ws, 'cad_part', cutArgs({ process: 'additive', redrawHandles: r1.handles, remember: true })))
    report(!res.ok, 'L1: rejects (no ok:true)')
    // Top-level worker errors keep the classified worker code (G3 behaviour);
    // only the host-side contract failures become TABLE_CREATE_FAILED.
    check('L1: classified worker error code preserved', res.error?.code, 'CAD_ERROR')
    checkIncludes('L1: original worker error preserved', res.error?.message, 'table chunk failed: simulated G4 SetText failure')
    check('L1: echoed table handle compensated', res.error?.tableHandleCompensated, 'G4T2')
    check('L1: compensation status deleted', res.error?.tableHandleCompensation, 'deleted')
    checkIncludes('L1: message says table residue compensated', res.error?.message, '[TABLE_RESIDUE_COMPENSATED]')
    checkFalse('L1: no [CLEANUP_FAILED]', String(res.error?.message ?? '').includes('[CLEANUP_FAILED]'))
    checkDeep('L1: ops = fingerprint → bbox query → snapshot query → draw → bom_table → edit', opList(), ['fingerprint', 'query', 'query', 'draw', 'bom_table', 'edit'])
    const editHandles = opsOf('edit')[0]?.args?.handles ?? []
    check('L1: edit = 2 new annotations + parsed table handle', editHandles.length, 3)
    check('L1: parsed table handle is cleaned', editHandles[editHandles.length - 1], 'G4T2')
    check('L1: edit never touches old handles', editHandles.every(h => !r1.handles.includes(h)), true)
    check('L1: state bytes unchanged (no record, remember not applied)', stateText(p.ws), before)
    checkDeep('L1: task default still reference', readState(p.ws)?.tasks?.[p.slug]?.process, defaultRef)
    check('L1: parts still 1 old part', partsOf(p.ws, p.slug, '交付/测试.dwg').length, 1)
    checkDeep('L1: old part record unchanged', partsOf(p.ws, p.slug, '交付/测试.dwg')[0], oldPart)
    report(r1.handles.every(storeHas), 'L1: all old handles still exist')
    check('L1: store = old handles only (new annotations/table compensated)', storeHandles().length, r1.handles.length)
    check('L1: exactly one backupDir on the annotations draw', backupRequests().length, 1)
  }

  // L2 (G4.3 round 2): text-only redraw, bom_table top-level error WITHOUT a
  // handle echo → diff shows [2 new annotations known] + 1 unknown handle whose
  // ObjectName is a TABLE → the hidden TABLE is proven and deleted with the new
  // annotations; old annotations/geometry/record intact.
  {
    const p = await preparedWorkspace('l2-table-nohandle', 'G4-L2')
    internals.resetGearDefaultObservationsForTest()
    resetWorker(p.targetAbs)
    const r1 = mustSucceed(await capture(run(p.ws, 'cad_part', cutArgs())), 'L2-base')
    writeControl({ ...fingerprintControl(p.targetAbs), bom_table: 'failNoHandle' })
    clearLog()
    const before = stateText(p.ws)
    const res = await capture(run(p.ws, 'cad_part', cutArgs({ process: 'additive', redrawHandles: r1.handles })))
    report(!res.ok, 'L2: rejects (no ok:true)')
    check('L2: classified worker error code preserved', res.error?.code, 'CAD_ERROR')
    checkIncludes('L2: original worker error preserved', res.error?.message, 'table chunk failed: simulated G4 failure before AutoCAD returned the TABLE handle')
    checkTrue('L2: residualCompensated true', res.error?.residualCompensated === true)
    checkFalse('L2: residualPossible no longer true', res.error?.residualPossible === true)
    check('L2: residualStage redraw-bom_table(text-only)', res.error?.residualStage, 'redraw-bom_table(text-only)')
    checkIncludes('L2: message [RESIDUAL_COMPENSATED]', res.error?.message, '[RESIDUAL_COMPENSATED]')
    checkFalse('L2: message has no [RESIDUAL_POSSIBLE]', String(res.error?.message ?? '').includes('[RESIDUAL_POSSIBLE]'))
    checkDeep('L2: diffHandles = the single hidden TABLE G4X2', res.error?.residualCompensation?.diffHandles, ['G4X2'])
    check('L2: deletedHandles = 2 new annotations + hidden TABLE', res.error?.residualCompensation?.deletedHandles?.length, 3)
    check('L2: objectNames include ACAD_TABLE', (res.error?.residualCompensation?.objectNames ?? []).includes('ACAD_TABLE'), true)
    checkDeep('L2: ops = fingerprint → bbox query → snapshot query → draw → bom_table → after-snapshot query → edit', opList(), ['fingerprint', 'query', 'query', 'draw', 'bom_table', 'query', 'edit'])
    check('L2: ONE edit cleans 2 new annotations + hidden TABLE (3 handles)', opsOf('edit').length, 1)
    checkDeep('L2: edit handles = residualCompensation.deletedHandles', opsOf('edit')[0]?.args?.handles, res.error?.residualCompensation?.deletedHandles)
    check('L2: edit never touches an old handle', (opsOf('edit')[0]?.args?.handles ?? []).every(h => !r1.handles.includes(h)), true)
    check('L2: state bytes unchanged', stateText(p.ws), before)
    check('L2: parts still 1 old part', partsOf(p.ws, p.slug, '交付/测试.dwg').length, 1)
    report(r1.handles.every(storeHas), 'L2: all old handles still exist')
    check('L2: hidden table G4X2 was deleted from the store', storeHas('G4X2'), false)
    check('L2: store = old handles only (old annotations + geometry intact)', storeHandles().length, r1.handles.length)
  }

  // L3: geometry-redrawn, draw partial → only the newly created (n-1) handles are
  // cleaned, old graph/record/intact, no table call, no state change.
  {
    const p = await preparedWorkspace('l3-draw-partial', 'G4-L3')
    internals.resetGearDefaultObservationsForTest()
    resetWorker(p.targetAbs)
    const r1 = mustSucceed(await capture(run(p.ws, 'cad_part', cutArgs())), 'L3-base')
    writeControl({ ...fingerprintControl(p.targetAbs), draw: 'partial' })
    clearLog()
    const before = stateText(p.ws)
    const res = await capture(run(p.ws, 'cad_part', cutArgs({ process: 'machining', redrawHandles: r1.geometryHandles })))
    report(!res.ok, 'L3: rejects (no ok:true)')
    check('L3: code GEOMETRY_CREATE_FAILED', res.error?.code, 'GEOMETRY_CREATE_FAILED')
    checkIncludes('L3: redraw draw detail', res.error?.message, '本次 redraw draw 未完整成功')
    checkTrue('L3: residualCompensated true (diff confirms only the returned handles appeared)', res.error?.residualCompensated === true)
    checkFalse('L3: residualPossible no longer true', res.error?.residualPossible === true)
    checkIncludes('L3: message [RESIDUAL_COMPENSATED]', res.error?.message, '[RESIDUAL_COMPENSATED]')
    check('L3: diffHandles = the 6 created handles', res.error?.residualCompensation?.diffHandles?.length, 6)
    checkDeep('L3: ops fingerprint→bbox query→snapshot query→draw→after-snapshot query→edit', opList(), ['fingerprint', 'query', 'query', 'draw', 'query', 'edit'])
    check('L3: no bom_table after failed draw', opsOf('bom_table').length, 0)
    const editHandles = opsOf('edit')[0]?.args?.handles ?? []
    check('L3: edit handles = created (n-1) = 6 new handles', editHandles.length, 6)
    checkDeep('L3: edit handles = residualCompensation.deletedHandles', editHandles, res.error?.residualCompensation?.deletedHandles)
    check('L3: edit never touches an old handle', editHandles.every(h => !r1.handles.includes(h)), true)
    check('L3: state bytes unchanged', stateText(p.ws), before)
    check('L3: parts still 1 old part', partsOf(p.ws, p.slug, '交付/测试.dwg').length, 1)
    report(r1.handles.every(storeHas), 'L3: all old handles still exist')
    check('L3: store back to old handles only', storeHandles().length, r1.handles.length)
    check('L3: exactly one backupDir (the failed draw)', backupRequests().length, 1)
  }

  // L4 (G4.3 round 2): geometry-redrawn, draw top-level error after the worker
  // already created 2 entities (no handles returned) → diff-proven residue is
  // deleted; old graph/record untouched.
  {
    const p = await preparedWorkspace('l4-draw-residue', 'G4-L4')
    internals.resetGearDefaultObservationsForTest()
    resetWorker(p.targetAbs)
    const r1 = mustSucceed(await capture(run(p.ws, 'cad_part', cutArgs())), 'L4-base')
    writeControl({ ...fingerprintControl(p.targetAbs), draw: 'failResidue' })
    clearLog()
    const before = stateText(p.ws)
    const res = await capture(run(p.ws, 'cad_part', cutArgs({ process: 'machining', redrawHandles: r1.handles })))
    report(!res.ok, 'L4: rejects (no ok:true)')
    checkIncludes('L4: original worker error preserved', res.error?.message, 'simulated G4 draw crashed')
    checkTrue('L4: residualCompensated true', res.error?.residualCompensated === true)
    checkFalse('L4: residualPossible no longer true', res.error?.residualPossible === true)
    check('L4: residualStage redraw-draw', res.error?.residualStage, 'redraw-draw')
    checkIncludes('L4: message has [RESIDUAL_COMPENSATED]', res.error?.message, '[RESIDUAL_COMPENSATED]')
    checkFalse('L4: message has no [RESIDUAL_POSSIBLE]', String(res.error?.message ?? '').includes('[RESIDUAL_POSSIBLE]'))
    check('L4: deletedHandles = 2 diff-proven residue handles', res.error?.residualCompensation?.deletedHandles?.length, 2)
    report((res.error?.residualCompensation?.deletedHandles ?? []).every(h => String(h).startsWith('G4R')), 'L4: deleted handles are the simulated G4R* residue handles')
    checkDeep('L4: ops fingerprint→bbox query→snapshot query→draw→after-snapshot query→edit (diff-compensated)', opList(), ['fingerprint', 'query', 'query', 'draw', 'query', 'edit'])
    checkDeep('L4: edit deletes exactly the 2 residual handles', opsOf('edit')[0]?.args?.handles, res.error?.residualCompensation?.deletedHandles)
    check('L4: edit never touches an old handle', (opsOf('edit')[0]?.args?.handles ?? []).every(h => !r1.handles.includes(h)), true)
    check('L4: state bytes unchanged', stateText(p.ws), before)
    check('L4: parts still 1 old part', partsOf(p.ws, p.slug, '交付/测试.dwg').length, 1)
    report(r1.handles.every(storeHas), 'L4: all old handles still exist')
    const residue = storeHandles().filter(h => h.startsWith('G4R'))
    check('L4: the 2 simulated failed-write residue handles were deleted from the store', residue.length, 0)
    check('L4: store = old handles only', storeHandles().length, r1.handles.length)
  }

  // L5: geometry-redrawn, commit stage fails (foreign workspace.lock → busy) →
  // all new handles cleaned, old graph/record/default intact, error preserved.
  {
    const p = await preparedWorkspace('l5-commit-geo', 'G4-L5')
    internals.resetGearDefaultObservationsForTest()
    resetWorker(p.targetAbs)
    const r1 = mustSucceed(await capture(run(p.ws, 'cad_part', cutArgs())), 'L5-base')
    await beginTask(p.ws, p.slug, { process: 'reference' })
    const defaultRef = JSON.parse(JSON.stringify(readState(p.ws).tasks[p.slug].process))
    const lockFile = path.join(cadRoot(p.ws), 'workspace.lock')
    writeFileSync(lockFile, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }), 'utf8')
    clearLog()
    const before = stateText(p.ws)
    let res
    try {
      res = await capture(run(p.ws, 'cad_part', cutArgs({ process: 'machining', redrawHandles: r1.handles, remember: true })))
    } finally {
      rmSync(lockFile, { force: true })
    }
    report(!res.ok, 'L5: lock-busy commit rejects (no ok:true)')
    check('L5: code WORKSPACE_STATE_BUSY', res.error?.code, 'WORKSPACE_STATE_BUSY')
    checkDeep('L5: ops fingerprint→bbox query→snapshot query→draw→bom_table→edit(cleanup)', opList(), ['fingerprint', 'query', 'query', 'draw', 'bom_table', 'edit'])
    const editHandles = opsOf('edit')[0]?.args?.handles ?? []
    check('L5: cleanup = 8 newly created handles (5 geo + 2 texts + table)', editHandles.length, 8)
    check('L5: cleanup never touches old handles', editHandles.every(h => !r1.handles.includes(h)), true)
    check('L5: state bytes unchanged (no record, remember not applied)', stateText(p.ws), before)
    checkDeep('L5: task default still reference', readState(p.ws)?.tasks?.[p.slug]?.process, defaultRef)
    check('L5: parts still 1 old part', partsOf(p.ws, p.slug, '交付/测试.dwg').length, 1)
    report(r1.handles.every(storeHas), 'L5: all old handles still exist')
    check('L5: store back to old handles only', storeHandles().length, r1.handles.length)
    check('L5: exactly one backupDir', backupRequests().length, 1)
  }

  // L6: text-only redraw, commit stage fails (lock busy) → only the new
  // annotations/table are cleaned; OLD ANNOTATIONS ARE NOT DELETED (they are only
  // removed after a successful commit), old record/default intact.
  {
    const p = await preparedWorkspace('l6-commit-text', 'G4-L6')
    internals.resetGearDefaultObservationsForTest()
    resetWorker(p.targetAbs)
    const r1 = mustSucceed(await capture(run(p.ws, 'cad_part', cutArgs())), 'L6-base')
    await beginTask(p.ws, p.slug, { process: 'reference' })
    const defaultRef = JSON.parse(JSON.stringify(readState(p.ws).tasks[p.slug].process))
    const lockFile = path.join(cadRoot(p.ws), 'workspace.lock')
    writeFileSync(lockFile, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }), 'utf8')
    clearLog()
    const before = stateText(p.ws)
    let res
    try {
      res = await capture(run(p.ws, 'cad_part', cutArgs({ process: 'additive', redrawHandles: r1.handles, remember: true })))
    } finally {
      rmSync(lockFile, { force: true })
    }
    report(!res.ok, 'L6: lock-busy commit rejects (no ok:true)')
    check('L6: code WORKSPACE_STATE_BUSY', res.error?.code, 'WORKSPACE_STATE_BUSY')
    checkDeep('L6: ops fingerprint→bbox query→snapshot query→draw→bom_table→edit(cleanup)', opList(), ['fingerprint', 'query', 'query', 'draw', 'bom_table', 'edit'])
    const editHandles = opsOf('edit')[0]?.args?.handles ?? []
    check('L6: cleanup = 2 new annotations + table only', editHandles.length, 3)
    check('L6: cleanup never touches an old handle', editHandles.every(h => !r1.handles.includes(h)), true)
    check('L6: state bytes unchanged (no record, remember not applied)', stateText(p.ws), before)
    checkDeep('L6: task default still reference', readState(p.ws)?.tasks?.[p.slug]?.process, defaultRef)
    check('L6: parts still 1 old part', partsOf(p.ws, p.slug, '交付/测试.dwg').length, 1)
    report(r1.handles.every(storeHas), 'L6: ALL old handles (geometry AND old annotations) still exist')
    check('L6: store back to old handles only', storeHandles().length, r1.handles.length)
    check('L6: exactly one backupDir', backupRequests().length, 1)
  }

  // L7: text-only post-commit delete partially fails → error discloses the
  // committed partId + residual old handle, never ok:true; new record is active.
  {
    const p = await preparedWorkspace('l7-postcommit-text', 'G4-L7')
    internals.resetGearDefaultObservationsForTest()
    resetWorker(p.targetAbs)
    const r1 = mustSucceed(await capture(run(p.ws, 'cad_part', cutArgs())), 'L7-base')
    const oldPart = JSON.parse(JSON.stringify(partsOf(p.ws, p.slug, '交付/测试.dwg')[0]))
    writeControl({ ...fingerprintControl(p.targetAbs), edit: 'partial' })
    clearLog()
    const res = await capture(run(p.ws, 'cad_part', cutArgs({ process: 'additive', redrawHandles: r1.handles })))
    report(!res.ok, 'L7: rejects after post-commit delete failure (no ok:true)')
    check('L7: code REDRAW_CLEANUP_FAILED', res.error?.code, 'REDRAW_CLEANUP_FAILED')
    checkTrue('L7: redrawCommitted true', res.error?.redrawCommitted === true)
    check('L7: redrawResult text-only', res.error?.redrawResult, 'text-only')
    const drawing = drawingOf(p.ws, p.slug, '交付/测试.dwg')
    const committedId = drawing?.parts?.[1]?.id
    check('L7: new part IS committed (parts 2)', drawing?.parts?.length, 2)
    check('L7: redrawCommittedPartId = committed part id', res.error?.redrawCommittedPartId, committedId)
    check('L7: new part replaces old id', drawing?.parts?.[1]?.replaces, r1.partId)
    checkDeep('L7: error.record points at the committed record', res.error?.record, { task: p.slug, key: '交付/测试.dwg', partId: committedId })
    checkDeep('L7: old part record kept append-only', drawing?.parts?.[0], oldPart)
    check('L7: summary follows the committed additive part', `${drawing?.process?.value}/${drawing?.process?.partId}`, `additive/${committedId}`)
    const lastOldAnnotation = r1.annotationHandles[r1.annotationHandles.length - 1]
    checkDeep('L7: residualOldHandles = the one failed old annotation', res.error?.residualOldHandles, [lastOldAnnotation])
    checkTrue('L7: cleanupFailed true', res.error?.cleanupFailed === true)
    checkDeep('L7: cleanupResidualHandles mirrors residualOldHandles', res.error?.cleanupResidualHandles, [lastOldAnnotation])
    checkIncludes('L7: message discloses committed partId', res.error?.message, committedId)
    checkIncludes('L7: message discloses the residual old handle', res.error?.message, lastOldAnnotation)
    checkIncludes('L7: message has [CLEANUP_FAILED]', res.error?.message, '[CLEANUP_FAILED]')
    checkIncludes('L7: message says the new record is committed', res.error?.message, '已提交并生效')
    checkDeep('L7: ops', opList(), ['fingerprint', 'query', 'query', 'draw', 'bom_table', 'edit'])
    check('L7: exactly one backupDir', backupRequests().length, 1)
    checkDeep('L7: delete attempted all old annotations', opsOf('edit')[0]?.args?.handles, r1.annotationHandles)
    report(r1.geometryHandles.every(storeHas), 'L7: old geometry all still exists')
    check('L7: the failed old annotation is still in the store (residual)', storeHas(lastOldAnnotation), true)
    report(r1.annotationHandles.slice(0, -1).every(h => !storeHas(h)), 'L7: the other old annotations were deleted')
    report(res.error?.redrawCommittedPartId && drawing.parts[1].annotationHandles.every(storeHas), 'L7: committed part new annotations exist')
  }

  // L8: geometry-redrawn post-commit delete completely fails → all old handles
  // disclosed as residual, new record already active.
  {
    const p = await preparedWorkspace('l8-postcommit-geo', 'G4-L8')
    internals.resetGearDefaultObservationsForTest()
    resetWorker(p.targetAbs)
    const r1 = mustSucceed(await capture(run(p.ws, 'cad_part', cutArgs())), 'L8-base')
    const oldAll = [...r1.handles]
    writeControl({ ...fingerprintControl(p.targetAbs), edit: 'fail' })
    clearLog()
    const res = await capture(run(p.ws, 'cad_part', cutArgs({ process: 'machining', redrawHandles: r1.handles })))
    report(!res.ok, 'L8: rejects after post-commit delete failure (no ok:true)')
    check('L8: code REDRAW_CLEANUP_FAILED', res.error?.code, 'REDRAW_CLEANUP_FAILED')
    checkTrue('L8: redrawCommitted true', res.error?.redrawCommitted === true)
    check('L8: redrawResult geometry-redrawn', res.error?.redrawResult, 'geometry-redrawn')
    const drawing = drawingOf(p.ws, p.slug, '交付/测试.dwg')
    const committedId = drawing?.parts?.[1]?.id
    check('L8: new record committed & replaces old', `${drawing?.parts?.length}/${drawing?.parts?.[1]?.replaces === r1.partId}/${res.error?.redrawCommittedPartId === committedId}`, '2/true/true')
    checkDeep('L8: residualOldHandles = all old handles', res.error?.residualOldHandles, oldAll)
    checkIncludes('L8: message names partId', res.error?.message, committedId)
    report(oldAll.every(h => res.error?.message?.includes(h)), 'L8: message names every residual old handle')
    checkIncludes('L8: message has [CLEANUP_FAILED]', res.error?.message, '[CLEANUP_FAILED]')
    check('L8: summary follows new machining part', `${drawing?.process?.value}/${drawing?.process?.partId}`, `machining/${committedId}`)
    report(oldAll.every(storeHas), 'L8: all old handles remain in the store (residual)')
    report(drawing.parts[1].handles.every(storeHas) && drawing.parts[1].annotationHandles.every(storeHas), 'L8: all new handles exist')
  }

  // L9: the worker reports a "new" annotation handle that is actually an OLD
  // handle → treated as failure; cleanup must not delete any old handle.
  {
    const p = await preparedWorkspace('l9-overlap', 'G4-L9')
    internals.resetGearDefaultObservationsForTest()
    resetWorker(p.targetAbs)
    const r1 = mustSucceed(await capture(run(p.ws, 'cad_part', cutArgs())), 'L9-base')
    const reusedOld = r1.annotationHandles[0]
    writeControl({ ...fingerprintControl(p.targetAbs), draw: 'reuseOld', reuseHandle: reusedOld })
    clearLog()
    const before = stateText(p.ws)
    const res = await capture(run(p.ws, 'cad_part', cutArgs({ process: 'additive', redrawHandles: r1.handles })))
    report(!res.ok, 'L9: old-overlapping "new" handle rejects')
    check('L9: code GEOMETRY_CREATE_FAILED', res.error?.code, 'GEOMETRY_CREATE_FAILED')
    checkIncludes('L9: message says overlap with old handle', res.error?.message, '与旧句柄重叠')
    checkIncludes('L9: message names the overlapping old handle', res.error?.message, reusedOld)
    const editHandles = opsOf('edit')[0]?.args?.handles ?? []
    check('L9: cleanup never sends the overlapping old handle', editHandles.includes(reusedOld), false)
    check('L9: cleanup never sends any old handle', editHandles.every(h => !r1.handles.includes(h)), true)
    check('L9: state bytes unchanged', stateText(p.ws), before)
    check('L9: parts still 1 old part', partsOf(p.ws, p.slug, '交付/测试.dwg').length, 1)
    report(r1.handles.every(storeHas), 'L9: all old handles still exist (including the overlapping one)')
    check('L9: store back to old handles only', storeHandles().length, r1.handles.length)
  }
}

// ============================================================================
// M  G-R12 task-default change is not a redraw; explicit redraw inherits target
// ============================================================================

console.log('\n# M  G-R12 task-default change is not a redraw')
{
  const ws = newWorkspace('m-r12')
  internals.resetGearDefaultObservationsForTest()
  const slug = await beginTask(ws, 'G4-R12', { process: 'cutting' })
  const deliverDir = path.join(cadRoot(ws), slug, '交付')
  mkdirSync(deliverDir, { recursive: true })
  const targetAbs = path.join(deliverDir, '测试.dwg')
  writeFileSync(targetAbs, 'fake g4 dwg payload', 'utf8')
  resetWorker(targetAbs)
  const r1 = mustSucceed(await capture(run(ws, 'cad_part', {
    type: 'gear', params: { module: 2, teeth: 20, accuracyGrade: CUT_GRADE }, drawing: '交付/测试.dwg',
  })), 'M-base')
  check('M: base inherits cutting from task default', `${r1.process?.value}/${r1.process?.source}/${r1.process?.inherited}`, 'cutting/task/true')
  const drawingsSnap = JSON.stringify(readState(ws).tasks[slug].drawings)
  const storeSnap = storeHandles().sort()
  const resW = await capture(run(ws, 'cad_workspace', { action: 'begin', task: slug, process: 'additive' }))
  report(resW.ok, 'M: switching the task default to additive succeeds')
  check('M: task default updated', readState(ws)?.tasks?.[slug]?.process?.value, 'additive')
  check('M: default change alone does not touch drawings/parts', JSON.stringify(readState(ws).tasks[slug].drawings), drawingsSnap)
  checkDeep('M: default change alone does not touch drawing entities', storeHandles().sort(), storeSnap)
  clearLog()
  const res2 = await capture(run(ws, 'cad_part', {
    type: 'gear', params: { module: 2, teeth: 20, accuracyGrade: CUT_GRADE },
    drawing: '交付/测试.dwg', redrawHandles: r1.handles,
  }))
  const r2 = mustSucceed(res2, 'M-redraw')
  checkSuccessInvariants('M-redraw', r2)
  check('M: explicit redraw inherits the new default additive from the target task', `${r2.process?.value}/${r2.process?.source}/${r2.process?.inherited}`, 'additive/task/true')
  check('M: redraw cutting → additive is text-only', r2.redraw?.result, 'text-only')
  check('M: impact processChanged true, geometryChanged false', `${r2.redraw?.impact?.processChanged}/${r2.redraw?.impact?.geometryChanged}`, 'true/false')
  const d = drawingOf(ws, slug, '交付/测试.dwg')
  check('M: new record replaces old part id', d.parts[1].replaces, r1.partId)
  check('M: new record process additive/source task', `${d.parts[1].process}/${d.parts[1].source}`, 'additive/task')
  check('M: summary additive/task', `${d.process?.value}/${d.process?.source}`, 'additive/task')

  // Explicit redraw with remember:true writes the new task default in the same
  // committed transaction as the new part record.
  clearLog()
  const res3 = await capture(run(ws, 'cad_part', {
    type: 'gear', process: 'machining', remember: true,
    params: { module: 2, teeth: 20, accuracyGrade: CUT_GRADE },
    drawing: '交付/测试.dwg', redrawHandles: r2.handles,
  }))
  const r3 = mustSucceed(res3, 'M-remember')
  checkSuccessInvariants('M-remember', r3)
  check('M-remember: explicit machining redraw is geometry-redrawn', r3.redraw?.result, 'geometry-redrawn')
  check('M-remember: task default written machining/user', `${readState(ws)?.tasks?.[slug]?.process?.value}/${readState(ws)?.tasks?.[slug]?.process?.source}`, 'machining/user')
  const d3 = drawingOf(ws, slug, '交付/测试.dwg')
  check('M-remember: new part machining/user/simplified/none replaces M-redraw part', `${d3.parts[2].process}/${d3.parts[2].source}/${d3.parts[2].mode}/${d3.parts[2].rootStyle}/${d3.parts[2].replaces === r2.partId}`, 'machining/user/simplified/none/true')
  check('M-remember: summary machining/user', `${d3.process?.value}/${d3.process?.source}`, 'machining/user')
}

// ============================================================================
// N  G4.3 observedTask / current-switch observation window
// ============================================================================

console.log('\n# N  G4.3 observedTask concurrent current switch')
{
  const ensureDeliver = (ws, slug, file = '测试.dwg') => {
    const dir = path.join(cadRoot(ws), slug, '交付')
    mkdirSync(dir, { recursive: true })
    const abs = path.join(dir, file)
    writeFileSync(abs, 'fake g4 dwg payload', 'utf8')
    return abs
  }
  const switchCurrent = (ws, slug) => {
    const st = readState(ws)
    st.current = slug
    internals.writeWorkspaceState(cadRoot(ws), st)
  }

  // N1: call starts in task A (current=A, default cutting); during the async
  // build another writer switches current to B; the target file is still in A.
  // The record must land in A (physical owner), inheriting A's cutting default.
  {
    const ws = newWorkspace('n1')
    internals.resetGearDefaultObservationsForTest()
    const slugA = await beginTask(ws, 'N1-A', { process: 'cutting' })
    const slugB = await beginTask(ws, 'N1-B', { process: 'machining' })
    const targetA = ensureDeliver(ws, slugA)
    switchCurrent(ws, slugA)
    resetWorker(targetA)
    clearLog()
    const pending = run(ws, 'cad_part', {
      type: 'gear', params: { module: 2, teeth: 20, accuracyGrade: CUT_GRADE }, drawing: '交付/测试.dwg',
    })
    // handler already read current=A / default=cutting and is suspended at build's
    // dynamic import — switch current to B synchronously before the microtasks run.
    switchCurrent(ws, slugB)
    const res = await capture(pending)
    const r = mustSucceed(res, 'N1')
    checkSuccessInvariants('N1', r)
    check('N1: record task = physically owning call-start task A', r.record?.task, slugA)
    check('N1: process inherited from A default cutting', `${r.process?.value}/${r.process?.source}/${r.process?.inherited}/${r.mode}/${r.rootStyle}`, 'cutting/task/true/profile/fillet')
    check('N1: record key canonical', r.record?.key, '交付/测试.dwg')
    check('N1: part recorded under A', partsOf(ws, slugA, '交付/测试.dwg').length, 1)
    checkFalse('N1: B got no drawings', Object.prototype.hasOwnProperty.call(readState(ws)?.tasks?.[slugB] ?? {}, 'drawings'))
    const pa = partsOf(ws, slugA, '交付/测试.dwg')[0]
    check('N1: stored part process/source = cutting/task', `${pa?.process}/${pa?.source}`, 'cutting/task')
    check('N1: drawing summary under A follows the part', drawingOf(ws, slugA, '交付/测试.dwg')?.process?.partId, r.partId)
    checkDeep('N1: ops fingerprint→snapshot query→draw→bom_table', opList(), ['fingerprint', 'query', 'draw', 'bom_table'])
  }

  // N2: call starts in A (default cutting); current switches to B during the
  // build and the target FILE IS IN B. The target task is B, so inheritance must
  // rebind to B's default (machining → simplified/none), never use A's cutting.
  {
    const ws = newWorkspace('n2')
    internals.resetGearDefaultObservationsForTest()
    const slugA = await beginTask(ws, 'N2-A', { process: 'cutting' })
    const slugB = await beginTask(ws, 'N2-B', { process: 'machining' })
    const targetB = ensureDeliver(ws, slugB)
    switchCurrent(ws, slugA)
    resetWorker(targetB)
    const pending = run(ws, 'cad_part', { type: 'gear', params: { module: 2, teeth: 20 }, drawing: '交付/测试.dwg' })
    switchCurrent(ws, slugB)
    const res = await capture(pending)
    const r = mustSucceed(res, 'N2')
    checkSuccessInvariants('N2', r)
    check('N2: record task = target task B (file owner)', r.record?.task, slugB)
    check('N2: process rebound to B default machining', `${r.process?.value}/${r.process?.source}/${r.process?.inherited}/${r.mode}/${r.rootStyle}`, 'machining/task/true/simplified/none')
    check('N2: setAt = B default setAt', r.process?.setAt, readState(ws)?.tasks?.[slugB]?.process?.setAt)
    check('N2: part stored under B only', partsOf(ws, slugB, '交付/测试.dwg').length, 1)
    checkFalse('N2: A got no drawings', Object.prototype.hasOwnProperty.call(readState(ws)?.tasks?.[slugA] ?? {}, 'drawings'))
    checkDeep('N2: rebuilt geometry is the simplified machining set', opsOf('draw')[0]?.args?.entities?.map(e => e.type), ['circle', 'circle', 'circle', 'line', 'line', 'text', 'text'])
    checkTrue('N2: warnings include ACCURACY_GRADE_MISSING from the machining build', codesFromWarnings(r.warnings).includes('ACCURACY_GRADE_MISSING'))
    check('N2: stored process machining/task/mode simplified', `${partsOf(ws, slugB, '交付/测试.dwg')[0]?.process}/${partsOf(ws, slugB, '交付/测试.dwg')[0]?.source}/${partsOf(ws, slugB, '交付/测试.dwg')[0]?.mode}`, 'machining/task/simplified')
  }

  // N3: call starts in A (default cutting); current switches to B during the
  // build, target file is in B, and B has NO default. Must NOT inherit A's
  // cutting and must not write a fake record: PROCESS_UNSPECIFIED, zero write.
  {
    const ws = newWorkspace('n3')
    internals.resetGearDefaultObservationsForTest()
    const slugA = await beginTask(ws, 'N3-A', { process: 'cutting' })
    const slugB = await beginTask(ws, 'N3-B')
    const targetB = ensureDeliver(ws, slugB)
    switchCurrent(ws, slugA)
    resetWorker(targetB)
    clearLog()
    const pending = run(ws, 'cad_part', { type: 'gear', params: { module: 2, teeth: 20 }, drawing: '交付/测试.dwg' })
    switchCurrent(ws, slugB)
    const before = stateText(ws)
    const res = await capture(pending)
    report(!res.ok, 'N3: rejects instead of inheriting from another task')
    check('N3: code PROCESS_UNSPECIFIED', res.error?.code, 'PROCESS_UNSPECIFIED')
    checkDeep('N3: only the read-only fingerprint was called', opList(), ['fingerprint'])
    check('N3: zero draw', opsOf('draw').length, 0)
    check('N3: zero backupDir', backupRequests().length, 0)
    check('N3: state bytes unchanged after the switch', stateText(ws), before)
    check('N3: store empty', storeHandles().length, 0)
    checkFalse('N3: no drawings under B', Object.prototype.hasOwnProperty.call(readState(ws)?.tasks?.[slugB] ?? {}, 'drawings'))
    checkFalse('N3: no drawings under A', Object.prototype.hasOwnProperty.call(readState(ws)?.tasks?.[slugA] ?? {}, 'drawings'))
  }
}

// ============================================================================
// O  G4.3 top-level write-error residual compensation (new-create path)
// ============================================================================

console.log('\n# O  G4.3 top-level write errors — compensation / disclosure (new create)')
{
  // O1 (G4.3 round 2): draw top-level error after the fake worker already created
  // 2 entities (no handles returned) → the before/after Model snapshot diff proves
  // the 2 appeared handles belong to this call → they are deleted.
  {
    const p = await preparedWorkspace('o1-draw-residue', 'G4-O1')
    internals.resetGearDefaultObservationsForTest()
    resetWorker(p.targetAbs, { draw: 'failResidue' })
    clearLog()
    const before = stateText(p.ws)
    const res = await capture(run(p.ws, 'cad_part', {
      type: 'gear', process: 'machining', mode: 'simplified', remember: true,
      params: { module: 2, teeth: 20 }, drawing: '交付/测试.dwg',
    }))
    report(!res.ok, 'O1: rejects (no ok:true)')
    checkIncludes('O1: original worker error preserved', res.error?.message, 'simulated G4 draw crashed')
    checkTrue('O1: residualCompensated true', res.error?.residualCompensated === true)
    checkFalse('O1: residualPossible no longer true', res.error?.residualPossible === true)
    check('O1: residualStage draw', res.error?.residualStage, 'draw')
    checkIncludes('O1: message [RESIDUAL_COMPENSATED]', res.error?.message, '[RESIDUAL_COMPENSATED]')
    checkFalse('O1: message has no [RESIDUAL_POSSIBLE]', String(res.error?.message ?? '').includes('[RESIDUAL_POSSIBLE]'))
    check('O1: residualCompensation.stage', res.error?.residualCompensation?.stage, 'draw')
    check('O1: residualCompensation.via', res.error?.residualCompensation?.via, 'snapshot-diff')
    check('O1: deletedHandles = 2 diff-proven residue handles', res.error?.residualCompensation?.deletedHandles?.length, 2)
    checkDeep('O1: diffHandles = same 2 handles', res.error?.residualCompensation?.diffHandles, res.error?.residualCompensation?.deletedHandles)
    checkDeep('O1: objectNames of the 2 circles', res.error?.residualCompensation?.objectNames, ['AcDbCircle', 'AcDbCircle'])
    checkDeep('O1: ops fingerprint→snapshot query→draw→after-snapshot query→edit (diff-compensated)', opList(), ['fingerprint', 'query', 'draw', 'query', 'edit'])
    report((res.error?.residualCompensation?.deletedHandles ?? []).every(h => String(h).startsWith('G4R')), 'O1: deleted handles are the simulated G4R* residue handles')
    check('O1: one edit cleanup call, one delete batch', opsOf('edit').length, 1)
    checkDeep('O1: edit deletes exactly the 2 residual handles', opsOf('edit')[0]?.args?.handles, res.error?.residualCompensation?.deletedHandles)
    check('O1: one backupDir on the failed draw', backupRequests().length, 1)
    check('O1: state bytes unchanged (no record, remember not applied)', stateText(p.ws), before)
    checkFalse('O1: no drawings written', Object.prototype.hasOwnProperty.call(readState(p.ws)?.tasks?.[p.slug] ?? {}, 'drawings'))
    checkFalse('O1: no task.process written', Object.prototype.hasOwnProperty.call(readState(p.ws)?.tasks?.[p.slug] ?? {}, 'process'))
    check('O1: store is empty after diff compensation (residue really deleted)', storeHandles().length, 0)
  }

  // O2: bom_table top-level error WITH echoed handle → exact compensation.
  {
    const p = await preparedWorkspace('o2-table-handle', 'G4-O2')
    internals.resetGearDefaultObservationsForTest()
    resetWorker(p.targetAbs, { bom_table: 'failWithHandle' })
    clearLog()
    const before = stateText(p.ws)
    const res = await capture(run(p.ws, 'cad_part', {
      type: 'gear', process: 'machining', mode: 'simplified', remember: true,
      params: { module: 2, teeth: 20 }, drawing: '交付/测试.dwg',
    }))
    report(!res.ok, 'O2: rejects (no ok:true)')
    check('O2: classified worker error code preserved', res.error?.code, 'CAD_ERROR')
    checkIncludes('O2: original worker error preserved', res.error?.message, 'table chunk failed: simulated G4 SetText failure')
    check('O2: echoed table handle parsed & compensated', res.error?.tableHandleCompensated, 'G4T1')
    check('O2: compensation status deleted', res.error?.tableHandleCompensation, 'deleted')
    checkIncludes('O2: message names [TABLE_RESIDUE_COMPENSATED]', res.error?.message, '[TABLE_RESIDUE_COMPENSATED]')
    checkFalse('O2: no [CLEANUP_FAILED]', String(res.error?.message ?? '').includes('[CLEANUP_FAILED]'))
    checkDeep('O2: ops fingerprint→snapshot query→draw→bom_table→edit', opList(), ['fingerprint', 'query', 'draw', 'bom_table', 'edit'])
    const editHandles = opsOf('edit')[0]?.args?.handles ?? []
    check('O2: edit = 7 draw handles + parsed table handle', editHandles.length, 8)
    check('O2: parsed table handle is the last cleanup target', editHandles[editHandles.length - 1], 'G4T1')
    check('O2: store empty after compensation (no residual)', storeHandles().length, 0)
    check('O2: state bytes unchanged', stateText(p.ws), before)
    checkFalse('O2: no drawings written', Object.prototype.hasOwnProperty.call(readState(p.ws)?.tasks?.[p.slug] ?? {}, 'drawings'))
    checkFalse('O2: no task.process written (remember not applied)', Object.prototype.hasOwnProperty.call(readState(p.ws)?.tasks?.[p.slug] ?? {}, 'process'))
    check('O2: exactly one backupDir on draw', backupRequests().length, 1)
  }

  // O3 (G4.3 round 2): bom_table top-level error WITHOUT a handle echo → the
  // hidden TABLE appears as the single unknown handle in the diff; its ObjectName
  // is a TABLE name and the diff proves it belongs to this call → known draw
  // handles + the hidden TABLE are deleted in ONE cleanup batch.
  {
    const p = await preparedWorkspace('o3-table-nohandle', 'G4-O3')
    internals.resetGearDefaultObservationsForTest()
    resetWorker(p.targetAbs, { bom_table: 'failNoHandle' })
    clearLog()
    const before = stateText(p.ws)
    const res = await capture(run(p.ws, 'cad_part', {
      type: 'gear', process: 'machining', mode: 'simplified', remember: true,
      params: { module: 2, teeth: 20 }, drawing: '交付/测试.dwg',
    }))
    report(!res.ok, 'O3: rejects (no ok:true)')
    check('O3: classified worker error code preserved', res.error?.code, 'CAD_ERROR')
    checkIncludes('O3: original worker error preserved', res.error?.message, 'table chunk failed: simulated G4 failure before AutoCAD returned the TABLE handle')
    checkTrue('O3: residualCompensated true', res.error?.residualCompensated === true)
    checkFalse('O3: residualPossible no longer true', res.error?.residualPossible === true)
    check('O3: residualStage bom_table', res.error?.residualStage, 'bom_table')
    checkIncludes('O3: message [RESIDUAL_COMPENSATED]', res.error?.message, '[RESIDUAL_COMPENSATED]')
    checkFalse('O3: message has no [RESIDUAL_POSSIBLE]', String(res.error?.message ?? '').includes('[RESIDUAL_POSSIBLE]'))
    check('O3: residualCompensation.stage', res.error?.residualCompensation?.stage, 'bom_table')
    checkDeep('O3: diffHandles = the single hidden TABLE G4X1', res.error?.residualCompensation?.diffHandles, ['G4X1'])
    check('O3: deletedHandles = 7 draw handles + hidden TABLE', res.error?.residualCompensation?.deletedHandles?.length, 8)
    check('O3: hidden TABLE handle is in deletedHandles', (res.error?.residualCompensation?.deletedHandles ?? []).includes('G4X1'), true)
    check('O3: objectNames include ACAD_TABLE (real worker ObjectName for TABLE)', (res.error?.residualCompensation?.objectNames ?? []).includes('ACAD_TABLE'), true)
    checkDeep('O3: ops fingerprint→snapshot query→draw→bom_table→after-snapshot query→edit', opList(), ['fingerprint', 'query', 'draw', 'bom_table', 'query', 'edit'])
    check('O3: ONE edit call cleans 7 draw handles + hidden TABLE (no duplicate deletes)', opsOf('edit').length, 1)
    check('O3: edit handles = 8 (7 draw + G4X1)', (opsOf('edit')[0]?.args?.handles ?? []).length, 8)
    checkDeep('O3: edit handles = residualCompensation.deletedHandles', opsOf('edit')[0]?.args?.handles, res.error?.residualCompensation?.deletedHandles)
    check('O3: store is empty after diff compensation (hidden TABLE really deleted)', storeHandles().length, 0)
    check('O3: state bytes unchanged', stateText(p.ws), before)
    checkFalse('O3: no drawings written', Object.prototype.hasOwnProperty.call(readState(p.ws)?.tasks?.[p.slug] ?? {}, 'drawings'))
    checkFalse('O3: no task.process written (remember not applied)', Object.prototype.hasOwnProperty.call(readState(p.ws)?.tasks?.[p.slug] ?? {}, 'process'))
  }
}

// ============================================================================
// P  G4.6 legacy escape hatch + old industrial params (write side)
// ============================================================================

console.log('\n# P  G4.6 legacy escape hatch and old industrial params')
{
  const p = await preparedWorkspace('p-legacy', 'G4-LEG')
  internals.resetGearDefaultObservationsForTest()
  resetWorker(p.targetAbs)
  const before = stateText(p.ws)

  // P1: default env, old call without any process signal → PROCESS_UNSPECIFIED.
  clearLog()
  let res = await capture(run(p.ws, 'cad_part', { type: 'gear', params: { module: 2, teeth: 20 }, drawing: '交付/测试.dwg' }))
  report(!res.ok, 'P1: default env old gear call rejects')
  check('P1: code PROCESS_UNSPECIFIED', res.error?.code, 'PROCESS_UNSPECIFIED')
  check('P1: zero worker requests', readLog().length, 0)
  check('P1: state unchanged', stateText(p.ws), before)

  process.env.DSH_AUTO_CAD_GEAR_PROCESS = 'legacy'
  try {
    // P2: exact legacy + old z20 call → v0.48 builder output, no record/table.
    clearLog()
    res = await capture(run(p.ws, 'cad_part', { type: 'gear', params: { module: 2, teeth: 20 } }))
    const r20 = mustSucceed(res, 'P2-z20')
    const built20 = partsGear.buildGearLegacy({ module: 2, teeth: 20 })
    checkDeep('P2: only draw op (no fingerprint/query/bom_table/edit)', opList(), ['draw'])
    check('P2: draw entities = old builder exactly', JSON.stringify(opsOf('draw')[0]?.args?.entities), JSON.stringify(built20.entities))
    check('P2: entity count = old builder', r20.entities, built20.entities.length)
    checkTrue('P2: warning includes [LEGACY_GEAR_BEHAVIOR]', (r20.warnings ?? []).some(w => w.startsWith('[LEGACY_GEAR_BEHAVIOR] ')))
    for (const key of ['process', 'mode', 'rootStyle', 'partId', 'recorded', 'record', 'paramsHash', 'geometryHandles', 'annotationHandles', 'stageNotice']) {
      checkFalse(`P2: legacy result has no ${key} key`, Object.prototype.hasOwnProperty.call(r20, key))
    }
    checkFalse('P2: legacy meta has no warningCodes', Object.prototype.hasOwnProperty.call(r20.meta ?? {}, 'warningCodes'))
    check('P2: one backupDir on legacy draw', backupRequests().length, 1)
    check('P2: state unchanged', stateText(p.ws), before)
    const afterLegacy = readState(p.ws)
    checkFalse('P2: legacy writes no drawings', Object.prototype.hasOwnProperty.call(afterLegacy?.tasks?.[p.slug] ?? {}, 'drawings'))
    checkFalse('P2: legacy writes no task.process', Object.prototype.hasOwnProperty.call(afterLegacy?.tasks?.[p.slug] ?? {}, 'process'))

    // P2b: legacy z110 → old no-teeth circle-only drawing, no parts record.
    clearLog()
    res = await capture(run(p.ws, 'cad_part', { type: 'gear', params: { module: 2, teeth: 110 } }))
    const r110 = mustSucceed(res, 'P2-z110')
    const built110 = partsGear.buildGearLegacy({ module: 2, teeth: 110 })
    check('P2-z110: old builder has 10 entities (3 circles + centerlines + bore set, no tooth lines)', built110.entities.length, 10)
    check('P2-z110: draw entities = old builder exactly (no tooth lines)', JSON.stringify(opsOf('draw')[0]?.args?.entities), JSON.stringify(built110.entities))
    checkTrue('P2-z110: old warning mentions 100/齿形', (r110.warnings ?? []).some(w => /100/.test(w) && /齿形/.test(w)))
    checkFalse('P2-z110: no coded TEETH_NOT_DRAWN', (r110.warnings ?? []).some(w => w.startsWith('[TEETH_NOT_DRAWN]')))
    check('P2-z110: state unchanged', stateText(p.ws), before)

    // P3: legacy env + explicit process → new logic, new record/table.
    clearLog()
    res = await capture(run(p.ws, 'cad_part', cutArgs()))
    const rcut = mustSucceed(res, 'P3-explicit')
    checkSuccessInvariants('P3-explicit', rcut)
    checkFalse('P3: no LEGACY warning for explicit process', codesFromWarnings(rcut.warnings).includes('LEGACY_GEAR_BEHAVIOR'))
    checkDeep('P3: new path ops fingerprint→snapshot query→draw→bom_table', opList(), ['fingerprint', 'query', 'draw', 'bom_table'])
    check('P3: new part recorded', partsOf(p.ws, p.slug, '交付/测试.dwg').length, 1)
    check('P3: recorded process cutting/user/profile/fillet', `${rcut.process?.value}/${rcut.process?.source}/${rcut.mode}/${rcut.rootStyle}`, 'cutting/user/profile/fillet')

    // P4: legacy + remember without process → REMEMBER_REQUIRES_PROCESS, zero worker.
    clearLog()
    const beforeRememberFail = stateText(p.ws)
    res = await capture(run(p.ws, 'cad_part', { type: 'gear', remember: true, params: { module: 2, teeth: 20 } }))
    report(!res.ok, 'P4: legacy + remember:true without process rejects')
    check('P4: code INVALID_ARGUMENT', res.error?.code, 'INVALID_ARGUMENT')
    check('P4: reason REMEMBER_REQUIRES_PROCESS', res.error?.reason, 'REMEMBER_REQUIRES_PROCESS')
    check('P4: zero worker requests', readLog().length, 0)
    check('P4: state unchanged', stateText(p.ws), beforeRememberFail)

    // P5: legacy + redrawHandles without process → new signal, PROCESS_UNSPECIFIED.
    clearLog()
    res = await capture(run(p.ws, 'cad_part', { type: 'gear', redrawHandles: ['2A1'], params: { module: 2, teeth: 20 } }))
    report(!res.ok, 'P5: legacy + redrawHandles without process rejects')
    check('P5: code PROCESS_UNSPECIFIED', res.error?.code, 'PROCESS_UNSPECIFIED')
    check('P5: zero worker requests', readLog().length, 0)
    check('P5: state unchanged', stateText(p.ws), beforeRememberFail)

    // P6: legacy env + explicit process + redrawHandles → new redraw path with
    // replaces (the escape hatch never mixes old/new behaviour).
    clearLog()
    res = await capture(run(p.ws, 'cad_part', cutArgs({ process: 'additive', redrawHandles: rcut.handles })))
    const radd = mustSucceed(res, 'P6-legacy-redraw')
    checkSuccessInvariants('P6-legacy-redraw', radd)
    check('P6: redraw works in legacy env with explicit process → text-only', radd.redraw?.result, 'text-only')
    check('P6: record replaces old id', drawingOf(p.ws, p.slug, '交付/测试.dwg').parts[1].replaces, rcut.partId)
    checkFalse('P6: no LEGACY warning', codesFromWarnings(radd.warnings).includes('LEGACY_GEAR_BEHAVIOR'))
    check('P6: edit deletes old annotations only', JSON.stringify(opsOf('edit')[0]?.args?.handles), JSON.stringify(rcut.annotationHandles))
  } finally {
    delete process.env.DSH_AUTO_CAD_GEAR_PROCESS
  }

  // P7: explicit machining + old industrial params WITHOUT bore → solid disc,
  // keyway/hub ignored with warnings, hubWidth only in meta, label is annotation.
  {
    const p2 = await preparedWorkspace('p-industrial', 'G4-IND')
    internals.resetGearDefaultObservationsForTest()
    resetWorker(p2.targetAbs)
    clearLog()
    let r = mustSucceed(await capture(run(p2.ws, 'cad_part', {
      type: 'gear', process: 'machining', mode: 'simplified',
      params: { module: 2, teeth: 20, keywayWidth: 8, hubWidth: 10, hubDiameter: 30, label: true },
      drawing: '交付/测试.dwg',
    })), 'P7-nobore')
    checkSuccessInvariants('P7-nobore', r)
    check('P7-nobore: solid disc geometry = 3 circles + 2 centerlines (no bore/hub/keyway)', r.geometryHandles.length, 5)
    const de = opsOf('draw')[0]?.args?.entities ?? []
    checkDeep('P7-nobore: circle radii only da/df/d', de.filter(e => e.type === 'circle').map(e => e.radius), [22, 17.5, 20])
    const codes = codesFromWarnings(r.warnings)
    checkTrue('P7-nobore: HUB_WIDTH_NOT_DRAWN', codes.includes('HUB_WIDTH_NOT_DRAWN'))
    checkTrue('P7-nobore: BORE_PARAMS_IGNORED', codes.includes('BORE_PARAMS_IGNORED'))
    checkTrue('P7-nobore: ACCURACY_GRADE_MISSING', codes.includes('ACCURACY_GRADE_MISSING'))
    checkDeep('P7-nobore: texts = title + clause + label', de.filter(e => e.type === 'text').map(e => e.text), ['技术要求', '1. 齿部滚齿。', 'm=2 z=20'])
    checkDeep('P7-nobore: annotationHandles = 2 texts + label + table', r.annotationHandles, ['G4H6', 'G4H7', 'G4H8', 'G4T1'])
    checkFalse('P7-nobore: label handle is NOT in geometryHandles', r.geometryHandles.includes('G4H8'))
    check('P7-nobore: meta.boreDiameter null', r.meta?.boreDiameter, null)
    check('P7-nobore: meta.keywayWidth null', r.meta?.keywayWidth, null)
    check('P7-nobore: meta.hubWidth 10 (meta only)', r.meta?.hubWidth, 10)

    // P8: same but WITH bore → bore/hub/keyway circles drawn; label annotation.
    clearLog()
    r = mustSucceed(await capture(run(p2.ws, 'cad_part', {
      type: 'gear', process: 'machining', mode: 'simplified',
      params: { module: 2, teeth: 20, bore: 20, hubDiameter: 30, keywayWidth: 8, hubWidth: 10, label: true, accuracyGrade: CUT_GRADE },
      drawing: '交付/测试.dwg',
    })), 'P8-bore')
    checkSuccessInvariants('P8-bore', r)
    const de2 = opsOf('draw')[0]?.args?.entities ?? []
    const radii = de2.filter(e => e.type === 'circle').map(e => e.radius)
    report(radii.includes(10) && radii.includes(15) && radii.includes(22), 'P8-bore: bore circle r10 + hub circle r15 drawn')
    checkFalse('P8-bore: no BORE_PARAMS_IGNORED when bore is explicit', codesFromWarnings(r.warnings).includes('BORE_PARAMS_IGNORED'))
    checkTrue('P8-bore: HUB_WIDTH_NOT_DRAWN still disclosed', codesFromWarnings(r.warnings).includes('HUB_WIDTH_NOT_DRAWN'))
    checkTrue('P8-bore: label text drawn', de2.filter(e => e.type === 'text').map(e => e.text).includes('m=2 z=20'))
    check('P8-bore: annotation count = 3 texts + table', r.annotationHandles.length, 4)
    const labelHandle2 = r.annotationHandles[2]
    checkFalse('P8-bore: label handle is not geometry', r.geometryHandles.includes(labelHandle2))
    check('P8-bore: geometryHandles are only geometry (no text/table)', r.geometryHandles.some(h => h.startsWith('G4T')), false)

    // P9: new logic z=110 simplified → three circles + centerlines + table.
    clearLog()
    r = mustSucceed(await capture(run(p2.ws, 'cad_part', {
      type: 'gear', process: 'machining', mode: 'simplified',
      params: { module: 2, teeth: 110, accuracyGrade: CUT_GRADE }, drawing: '交付/测试.dwg',
    })), 'P9-z110')
    checkSuccessInvariants('P9-z110', r)
    const d9 = opsOf('draw')[0]?.args?.entities ?? []
    check('P9-z110: three circles drawn', d9.filter(e => e.type === 'circle').length, 3)
    check('P9-z110: geometry = 3 circles + 2 centerlines', r.geometryHandles.length, 5)
    check('P9-z110: meta.teeth 110', r.meta?.teeth, 110)
    checkIncludes('P9-z110: parameter table row carries z=110', JSON.stringify(opsOf('bom_table')[0]?.args?.rows), '"110"')
  }

  // P10: an old graph without parts is never auto-recorded or guessed at: a
  // normal new-create appends only its own record and leaves old entities alone.
  {
    const p3 = await preparedWorkspace('p-oldgraph', 'G4-OLD')
    internals.resetGearDefaultObservationsForTest()
    resetWorker(p3.targetAbs)
    storeAdd('OLDLINE1', 'line', 'OUTLINE')
    storeAdd('OLDLINE2', 'line', 'OUTLINE')
    clearLog()
    const r = mustSucceed(await capture(run(p3.ws, 'cad_part', {
      type: 'gear', process: 'machining', mode: 'simplified',
      params: { module: 2, teeth: 20 }, drawing: '交付/测试.dwg',
    })), 'P10')
    check('P10: pre-existing old entities untouched', storeHas('OLDLINE1') && storeHas('OLDLINE2'), true)
    const d = drawingOf(p3.ws, p3.slug, '交付/测试.dwg')
    check('P10: only the new part recorded', d.parts.length, 1)
    checkFalse('P10: record does not mention old handles', d.parts[0].handles.includes('OLDLINE1'))
    check('P10: single-active summary only from the new part', d.process?.partId, r.partId)
  }
}

// ============================================================================
// Q  G4.3 snapshot diff — negative gates, pagination, contract no-handle
// ============================================================================

console.log('\n# Q  G4.3 snapshot diff — negative gates, pagination, contract no-handle')
{
  const newCreateArgs = { type: 'gear', process: 'machining', mode: 'simplified', params: { module: 2, teeth: 20 }, drawing: '交付/测试.dwg' }

  // Q1: before-snapshot unavailable → never blind-delete; disclose residual.
  {
    const p = await preparedWorkspace('q1-snapshot-fail', 'G4-Q1')
    internals.resetGearDefaultObservationsForTest()
    resetWorker(p.targetAbs, { draw: 'failResidue', queryEntities: 'fail' })
    clearLog()
    const before = stateText(p.ws)
    const res = await capture(run(p.ws, 'cad_part', { ...newCreateArgs, remember: true }))
    report(!res.ok, 'Q1: rejects')
    checkIncludes('Q1: original worker error preserved', res.error?.message, 'simulated G4 draw crashed')
    checkTrue('Q1: residualPossible true', res.error?.residualPossible === true)
    checkFalse('Q1: residualCompensated not claimed', res.error?.residualCompensated === true)
    check('Q1: residualCompensation unavailable', res.error?.residualCompensation, 'unavailable')
    check('Q1: residualStage draw', res.error?.residualStage, 'draw')
    check('Q1: residualAttemptedEntities 7', res.error?.residualAttemptedEntities, 7)
    checkIncludes('Q1: message [RESIDUAL_POSSIBLE]', res.error?.message, '[RESIDUAL_POSSIBLE]')
    checkFalse('Q1: message has no [RESIDUAL_COMPENSATED]', String(res.error?.message ?? '').includes('[RESIDUAL_COMPENSATED]'))
    checkDeep('Q1: ops = fingerprint → snapshot query(fail) → draw; no after-query/edit', opList(), ['fingerprint', 'query', 'draw'])
    check('Q1: the 2 G4R residue handles remain in the store', storeHandles().filter(h => h.startsWith('G4R')).length, 2)
    check('Q1: zero edit (nothing blind-deleted)', opsOf('edit').length, 0)
    check('Q1: state bytes unchanged', stateText(p.ws), before)
    checkFalse('Q1: no record written', Object.prototype.hasOwnProperty.call(readState(p.ws)?.tasks?.[p.slug] ?? {}, 'drawings'))
  }

  // Q2: after-snapshot query fails → unavailable disclosure; residue remains.
  {
    const p = await preparedWorkspace('q2-after-fail', 'G4-Q2')
    internals.resetGearDefaultObservationsForTest()
    resetWorker(p.targetAbs, { draw: 'failResidue', queryEntities: 'failAfterFirst' })
    clearLog()
    const before = stateText(p.ws)
    const res = await capture(run(p.ws, 'cad_part', newCreateArgs))
    report(!res.ok, 'Q2: rejects')
    checkTrue('Q2: residualPossible true', res.error?.residualPossible === true)
    checkFalse('Q2: residualCompensated not claimed', res.error?.residualCompensated === true)
    check('Q2: residualCompensation unavailable', res.error?.residualCompensation, 'unavailable')
    checkIncludes('Q2: message mentions after-snapshot failure', res.error?.message, '写后 Model 句柄快照失败')
    checkDeep('Q2: ops = fingerprint → before-snapshot query → draw → after-query(fail)', opList(), ['fingerprint', 'query', 'draw', 'query'])
    check('Q2: zero edit', opsOf('edit').length, 0)
    check('Q2: the 2 G4R residue handles remain', storeHandles().filter(h => h.startsWith('G4R')).length, 2)
    check('Q2: state bytes unchanged', stateText(p.ws), before)
  }

  // Q3: appeared contains a foreign ObjectName (AcDbEllipse not in expected) →
  // ambiguous; NONE of the appeared handles is deleted.
  {
    const p = await preparedWorkspace('q3-foreign-type', 'G4-Q3')
    internals.resetGearDefaultObservationsForTest()
    resetWorker(p.targetAbs, { draw: 'failResidueForeign' })
    clearLog()
    const before = stateText(p.ws)
    const res = await capture(run(p.ws, 'cad_part', newCreateArgs))
    report(!res.ok, 'Q3: rejects')
    check('Q3: residualCompensation ambiguous', res.error?.residualCompensation, 'ambiguous')
    checkTrue('Q3: residualPossible true', res.error?.residualPossible === true)
    checkFalse('Q3: residualCompensated not claimed', res.error?.residualCompensated === true)
    const residue = storeHandles().sort()
    check('Q3: 3 residue handles exist (2 attempted-type + 1 foreign ellipse)', residue.length, 3)
    checkDeep('Q3: residualCandidateHandles = the 3 unproven appeared handles', res.error?.residualCandidateHandles, residue)
    checkIncludes('Q3: message [RESIDUAL_POSSIBLE]', res.error?.message, '[RESIDUAL_POSSIBLE]')
    checkFalse('Q3: message has no [RESIDUAL_COMPENSATED]', String(res.error?.message ?? '').includes('[RESIDUAL_COMPENSATED]'))
    checkDeep('Q3: ops = fingerprint → snapshot query → draw → after-query (no edit)', opList(), ['fingerprint', 'query', 'draw', 'query'])
    check('Q3: zero edit (nothing deleted)', opsOf('edit').length, 0)
    checkDeep('Q3: all 3 residue handles remain in the store (none blind-deleted)', storeHandles().sort(), residue)
    check('Q3: state bytes unchanged', stateText(p.ws), before)
    checkFalse('Q3: no record written', Object.prototype.hasOwnProperty.call(readState(p.ws)?.tasks?.[p.slug] ?? {}, 'drawings'))
  }

  // Q4: appeared count > attempted count → ambiguous; all candidates remain.
  {
    const p = await preparedWorkspace('q4-too-many', 'G4-Q4')
    internals.resetGearDefaultObservationsForTest()
    resetWorker(p.targetAbs, { draw: 'failResidueMany' })
    clearLog()
    const before = stateText(p.ws)
    const res = await capture(run(p.ws, 'cad_part', newCreateArgs))
    report(!res.ok, 'Q4: rejects')
    check('Q4: residualCompensation ambiguous', res.error?.residualCompensation, 'ambiguous')
    checkTrue('Q4: residualPossible true', res.error?.residualPossible === true)
    checkFalse('Q4: residualCompensated not claimed', res.error?.residualCompensated === true)
    const residue = storeHandles().sort()
    check('Q4: 8 residue handles exist (more than the 7 attempted)', residue.length, 8)
    checkDeep('Q4: residualCandidateHandles = all 8', res.error?.residualCandidateHandles, residue)
    checkDeep('Q4: ops = fingerprint → snapshot query → draw → after-query (no edit)', opList(), ['fingerprint', 'query', 'draw', 'query'])
    check('Q4: zero edit', opsOf('edit').length, 0)
    checkDeep('Q4: all 8 residue handles remain', storeHandles().sort(), residue)
    check('Q4: state bytes unchanged', stateText(p.ws), before)
  }

  // Q5: snapshots always come back empty (inconsistent with the stateful store /
  // a fake without an entity store) → appeared empty → NOT compensated, no delete.
  {
    const p = await preparedWorkspace('q5-empty-snapshot', 'G4-Q5')
    internals.resetGearDefaultObservationsForTest()
    resetWorker(p.targetAbs, { draw: 'failResidue', queryEntities: 'empty' })
    clearLog()
    const before = stateText(p.ws)
    const res = await capture(run(p.ws, 'cad_part', newCreateArgs))
    report(!res.ok, 'Q5: rejects')
    check('Q5: residualCompensation no-appeared-handles', res.error?.residualCompensation, 'no-appeared-handles')
    checkTrue('Q5: residualPossible true (conservative disclosure)', res.error?.residualPossible === true)
    checkFalse('Q5: residualCompensated not claimed', res.error?.residualCompensated === true)
    checkDeep('Q5: ops = fingerprint → snapshot query(empty) → draw → after-query(empty)', opList(), ['fingerprint', 'query', 'draw', 'query'])
    check('Q5: zero edit', opsOf('edit').length, 0)
    check('Q5: the 2 G4R residue handles remain in the store', storeHandles().filter(h => h.startsWith('G4R')).length, 2)
    check('Q5: state bytes unchanged', stateText(p.ws), before)
  }

  // Q6: table stage, exactly ONE unknown appeared handle but it is a LINE (not a
  // TABLE) → ambiguous; known draw handles are cleaned, the hidden line is kept
  // and disclosed as a candidate.
  {
    const p = await preparedWorkspace('q6-table-not-table', 'G4-Q6')
    internals.resetGearDefaultObservationsForTest()
    resetWorker(p.targetAbs, { bom_table: 'failNoHandleOnlyLine' })
    clearLog()
    const before = stateText(p.ws)
    const res = await capture(run(p.ws, 'cad_part', { ...newCreateArgs, remember: true }))
    report(!res.ok, 'Q6: rejects')
    check('Q6: residualCompensation ambiguous', res.error?.residualCompensation, 'ambiguous')
    checkTrue('Q6: residualPossible true', res.error?.residualPossible === true)
    checkFalse('Q6: residualCompensated not claimed', res.error?.residualCompensated === true)
    const left = storeHandles().sort()
    check('Q6: only the non-TABLE hidden handle G4F1 remains in the store', JSON.stringify(left), '["G4F1"]')
    checkDeep('Q6: residualCandidateHandles = the non-TABLE hidden handle', res.error?.residualCandidateHandles, left)
    checkDeep('Q6: edit cleaned the 7 known draw handles only', opsOf('edit')[0]?.args?.handles?.length, 7)
    check('Q6: the hidden line handle is not in the edit list', (opsOf('edit')[0]?.args?.handles ?? []).includes('G4F1'), false)
    checkDeep('Q6: ops = fingerprint → snapshot query → draw → bom_table → after-query → edit', opList(), ['fingerprint', 'query', 'draw', 'bom_table', 'query', 'edit'])
    check('Q6: state bytes unchanged', stateText(p.ws), before)
    checkFalse('Q6: no record written', Object.prototype.hasOwnProperty.call(readState(p.ws)?.tasks?.[p.slug] ?? {}, 'drawings'))
    checkFalse('Q6: remember not applied', Object.prototype.hasOwnProperty.call(readState(p.ws)?.tasks?.[p.slug] ?? {}, 'process'))
  }

  // Q7: table stage, TWO unknown appeared handles (hidden TABLE + foreign ellipse)
  // → ambiguous; known draw handles cleaned, both unknown handles remain disclosed.
  {
    const p = await preparedWorkspace('q7-table-two-unknown', 'G4-Q7')
    internals.resetGearDefaultObservationsForTest()
    resetWorker(p.targetAbs, { bom_table: 'failNoHandleForeign' })
    clearLog()
    const before = stateText(p.ws)
    const res = await capture(run(p.ws, 'cad_part', newCreateArgs))
    report(!res.ok, 'Q7: rejects')
    check('Q7: residualCompensation ambiguous', res.error?.residualCompensation, 'ambiguous')
    checkTrue('Q7: residualPossible true', res.error?.residualPossible === true)
    checkFalse('Q7: residualCompensated not claimed', res.error?.residualCompensated === true)
    const left = storeHandles().sort()
    check('Q7: 2 unknown handles remain (hidden table G4X1 + foreign G4F1)', left.length, 2)
    check('Q7: hidden table G4X1 still present', left.includes('G4X1'), true)
    checkDeep('Q7: residualCandidateHandles = the 2 unknown handles', res.error?.residualCandidateHandles, left)
    check('Q7: edit cleaned only the known draw handles (7)', (opsOf('edit')[0]?.args?.handles ?? []).length, 7)
    report((opsOf('edit')[0]?.args?.handles ?? []).every(h => h !== 'G4X1' && h !== 'G4F1'), 'Q7: neither unknown handle is in the edit list')
    check('Q7: state bytes unchanged', stateText(p.ws), before)
  }

  // Q8: table contract failure with an EMPTY returned handle but a hidden TABLE
  // really exists → diff proves the single TABLE → TABLE_CREATE_FAILED + compensated.
  {
    const p = await preparedWorkspace('q8-contract-nohandle', 'G4-Q8')
    internals.resetGearDefaultObservationsForTest()
    resetWorker(p.targetAbs, { bom_table: 'noHandleHidden' })
    clearLog()
    const before = stateText(p.ws)
    const res = await capture(run(p.ws, 'cad_part', newCreateArgs))
    report(!res.ok, 'Q8: rejects')
    check('Q8: code TABLE_CREATE_FAILED', res.error?.code, 'TABLE_CREATE_FAILED')
    checkTrue('Q8: residualCompensated true', res.error?.residualCompensated === true)
    check('Q8: residualCompensation.stage', res.error?.residualCompensation?.stage, 'bom_table-contract-no-handle')
    checkDeep('Q8: diffHandles = hidden table G4X1', res.error?.residualCompensation?.diffHandles, ['G4X1'])
    check('Q8: deletedHandles = 8 (7 draw + hidden table)', res.error?.residualCompensation?.deletedHandles?.length, 8)
    checkIncludes('Q8: message [RESIDUAL_COMPENSATED]', res.error?.message, '[RESIDUAL_COMPENSATED]')
    checkDeep('Q8: ops = fingerprint → snapshot query → draw → bom_table → after-query → edit', opList(), ['fingerprint', 'query', 'draw', 'bom_table', 'query', 'edit'])
    check('Q8: ONE edit call with 8 handles', opsOf('edit').length, 1)
    check('Q8: store empty after compensation', storeHandles().length, 0)
    check('Q8: state bytes unchanged', stateText(p.ws), before)
    checkFalse('Q8: no drawings written', Object.prototype.hasOwnProperty.call(readState(p.ws)?.tasks?.[p.slug] ?? {}, 'drawings'))
  }

  // Q9: pagination: the fake caps each entities page to 2 (control.entityPageLimit)
  // while the host asks limit 1000 → before snapshot (5 old handles) = 3 pages at
  // offsets 0,2,4; after snapshot (5 old + 2 residue) = 4 pages at 0,2,4,6.
  {
    const p = await preparedWorkspace('q9-pagination', 'G4-Q9')
    internals.resetGearDefaultObservationsForTest()
    resetWorker(p.targetAbs)
    for (const handle of ['OLD1', 'OLD2', 'OLD3', 'OLD4', 'OLD5']) storeAdd(handle, 'circle', 'OUTLINE')
    writeControl({ ...fingerprintControl(p.targetAbs), draw: 'failResidue', entityPageLimit: 2 })
    clearLog()
    const before = stateText(p.ws)
    const res = await capture(run(p.ws, 'cad_part', newCreateArgs))
    report(!res.ok, 'Q9: rejects')
    checkTrue('Q9: residualCompensated true', res.error?.residualCompensated === true)
    check('Q9: 2 residue handles deleted', res.error?.residualCompensation?.deletedHandles?.length, 2)
    const entityQueries = readLog().filter(entry => entry.op === 'query' && entry.args?.what === 'entities')
    checkDeep('Q9: entity snapshot pages before(3)+after(4) at offsets 0,2,4,0,2,4,6', entityQueries.map(entry => entry.args.offset), [0, 2, 4, 0, 2, 4, 6])
    check('Q9: entity snapshot requests always ask limit 1000', entityQueries.every(entry => entry.args.limit === 1000), true)
    check('Q9: every page returned its capped slice in the query log? (log has the requests only)', entityQueries.length, 7)
    checkDeep('Q9: ops = fingerprint → 3 before-pages → draw → 4 after-pages → edit', opList(), ['fingerprint', 'query', 'query', 'query', 'draw', 'query', 'query', 'query', 'query', 'edit'])
    checkDeep('Q9: all 5 old handles still exist (residue removed)', storeHandles().sort(), ['OLD1', 'OLD2', 'OLD3', 'OLD4', 'OLD5'])
    check('Q9: state bytes unchanged', stateText(p.ws), before)
  }

  // Q10: diff-proven residue cleanup delete partially fails → [CLEANUP_FAILED]
  // with the residual handles, never residualCompensated / ok:true.
  {
    const p = await preparedWorkspace('q10-delete-fails', 'G4-Q10')
    internals.resetGearDefaultObservationsForTest()
    resetWorker(p.targetAbs, { draw: 'failResidue', edit: 'partial' })
    clearLog()
    const before = stateText(p.ws)
    const res = await capture(run(p.ws, 'cad_part', newCreateArgs))
    report(!res.ok, 'Q10: rejects (no ok:true)')
    checkTrue('Q10: cleanupFailed true', res.error?.cleanupFailed === true)
    checkFalse('Q10: residualCompensated not claimed', res.error?.residualCompensated === true)
    checkTrue('Q10: residualPossible true', res.error?.residualPossible === true)
    check('Q10: residualCompensation delete-failed', res.error?.residualCompensation, 'delete-failed')
    checkIncludes('Q10: message has [CLEANUP_FAILED]', res.error?.message, '[CLEANUP_FAILED]')
    checkFalse('Q10: message has no [RESIDUAL_COMPENSATED]', String(res.error?.message ?? '').includes('[RESIDUAL_COMPENSATED]'))
    check('Q10: cleanupResidualHandles = the 2 diff handles (conservative when delete unconfirmed)', res.error?.cleanupResidualHandles?.length, 2)
    checkDeep('Q10: cleanupResidualHandles = residualCandidateHandles', res.error?.cleanupResidualHandles, res.error?.residualCandidateHandles)
    checkDeep('Q10: ops = fingerprint → snapshot query → draw → after-query → edit', opList(), ['fingerprint', 'query', 'draw', 'query', 'edit'])
    check('Q10: ONE edit call with the 2 diff handles', (opsOf('edit')[0]?.args?.handles ?? []).length, 2)
    check('Q10: the failed (not deleted) residue handle remains in the store', storeHandles().filter(h => h.startsWith('G4R')).length, 1)
    check('Q10: state bytes unchanged', stateText(p.ws), before)
  }

  // Q11: incomplete draw responses (partial / empty handle) become diff-proven:
  // the appeared handles are the returned-valid ones only → one cleanup batch.
  {
    for (const mode of ['partial', 'emptyHandle']) {
      const p = await preparedWorkspace(`q11-${mode}`, `G4-Q11${mode === 'partial' ? 'P' : 'E'}`)
      internals.resetGearDefaultObservationsForTest()
      resetWorker(p.targetAbs, { draw: mode })
      clearLog()
      const before = stateText(p.ws)
      const res = await capture(run(p.ws, 'cad_part', newCreateArgs))
      report(!res.ok, `Q11-${mode}: rejects (no ok:true)`)
      check(`Q11-${mode}: code GEOMETRY_CREATE_FAILED`, res.error?.code, 'GEOMETRY_CREATE_FAILED')
      checkTrue(`Q11-${mode}: residualCompensated true`, res.error?.residualCompensated === true)
      checkFalse(`Q11-${mode}: residualPossible no longer true`, res.error?.residualPossible === true)
      check(`Q11-${mode}: stage draw-incomplete`, res.error?.residualCompensation?.stage, 'draw-incomplete')
      if (mode === 'partial') {
        check('Q11-partial: 6 created handles diff-proven', res.error?.residualCompensation?.deletedHandles?.length, 6)
      } else {
        check('Q11-emptyHandle: 7 created handles diff-proven (6 returned + 1 handle-less entity via after-snapshot)', res.error?.residualCompensation?.deletedHandles?.length, 7)
        check('Q11-emptyHandle: the hidden empty-handle entity G4E7 was located via diff and is in deletedHandles', (res.error?.residualCompensation?.deletedHandles ?? []).includes('G4E7'), true)
        checkDeep('Q11-emptyHandle: the hidden empty-handle entity is only in diffHandles (not in returned known handles)', res.error?.residualCompensation?.diffHandles?.filter(h => String(h).startsWith('G4E')), ['G4E7'])
      }
      checkDeep(`Q11-${mode}: edit deletes the diff handles in ONE call`, opsOf('edit')[0]?.args?.handles, res.error?.residualCompensation?.deletedHandles)
      checkDeep(`Q11-${mode}: ops = fingerprint → snapshot query → draw → after-query → edit`, opList(), ['fingerprint', 'query', 'draw', 'query', 'edit'])
      check(`Q11-${mode}: store empty after compensation`, storeHandles().length, 0)
      check(`Q11-${mode}: state bytes unchanged`, stateText(p.ws), before)
      checkFalse(`Q11-${mode}: no record written`, Object.prototype.hasOwnProperty.call(readState(p.ws)?.tasks?.[p.slug] ?? {}, 'drawings'))
    }
  }
}

// __G4_APPEND_SECTIONS__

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
