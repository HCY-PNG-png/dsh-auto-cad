#!/usr/bin/env node
/**
 * v0.50.0 H3 — 内齿轮/齿条写侧记录、paramsHash 与显式重画离线宿主测试。
 *
 * 真执行器：动态 import index.js，经 __test.runTool 调真实 cad_part/参数校验。
 * 假 worker：自包含复制 v0.49 G4 的状态型 PowerShell 夹具（持久实体 store、
 * 可保存的 fingerprint、bbox/entities、draw/bom_table/edit 及失败注入），
 * 不连接 AutoCAD；真机图元/TABLE 仍归 H5。
 */

import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import * as gearRecord from '../parts/gear-record.js'

if (process.platform !== 'win32') {
  console.log('SKIP - H3 host suite requires Windows PowerShell (project is Windows-only)')
  process.exit(0)
}

const root = path.resolve(import.meta.dirname, '..')
const indexUrl = pathToFileURL(path.join(root, 'index.js')).href
const tempDir = mkdtempSync(path.join(os.tmpdir(), 'dsh-cad-h3-host-'))
const fakeWorker = path.join(tempDir, 'fake-cad-h3-worker.ps1')
const logPath = path.join(tempDir, 'requests.ndjson')
const controlPath = path.join(tempDir, 'control.json')
const storePath = path.join(tempDir, 'entity-store.json')
const queryCounterPath = path.join(tempDir, 'query-counter.txt')
const appDataDir = path.join(tempDir, 'appdata')
const localAppDataDir = path.join(tempDir, 'localappdata')
mkdirSync(appDataDir, { recursive: true })
mkdirSync(localAppDataDir, { recursive: true })
writeFileSync(controlPath, '{}', 'utf8')
writeFileSync(storePath, JSON.stringify({ seq: 0, tableSeq: 0, entities: {} }), 'utf8')

// 状态型假 worker：与 scripts/test-gear-g4-host.mjs 的 G4 夹具同源，保持自包含，
// 只有本文件改夹具时可独立调 H3，不依赖其他测试脚本的模块或运行结果。
const WORKER_SCRIPT = String.raw`$ErrorActionPreference = 'Stop'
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
}`
writeFileSync(fakeWorker, WORKER_SCRIPT, 'ascii')

// ------------------------------------------------------------ 环境隔离

const TOUCHED_ENV = [
  'DSH_AUTO_CAD_WORKER', 'DSH_FAKE_G4_LOG', 'DSH_FAKE_G4_CONTROL', 'DSH_FAKE_G4_STORE', 'DSH_FAKE_G4_QUERY_COUNTER',
  'DSH_AUTO_CAD_NO_BACKUP', 'DSH_AUTO_CAD_NO_DAEMON',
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
try {
  internals = (await import(indexUrl)).__test
} catch (error) {
  console.error(`cannot load index.js: ${error?.stack ?? error}`)
  process.chdir(originalCwd)
  rmSync(tempDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 })
  process.exit(1)
}

// ------------------------------------------------------------ 夹具辅助

const KEY = '交付/测试.dwg'
const CUT_GRADE = '8-8-7 GB/T 10095.1'
const ISO_UTC_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/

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
function clearLog() {
  rmSync(logPath, { force: true })
  rmSync(queryCounterPath, { force: true })
}
function readLog() {
  if (!existsSync(logPath)) return []
  const entries = []
  for (const line of readFileSync(logPath, 'utf8').split(/\r?\n/)) {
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
function storeHandles() {
  return Object.keys(readStore().entities ?? {}).sort()
}
function storeHas(handle) {
  return Object.prototype.hasOwnProperty.call(readStore().entities ?? {}, String(handle).toUpperCase())
}
function storeAdd(handle, type = 'circle', layer = 'OUTLINE') {
  const store = readStore()
  store.entities[String(handle).toUpperCase()] = { type, layer }
  writeFileSync(storePath, JSON.stringify(store), 'utf8')
}
function storeRemove(handle) {
  const store = readStore()
  const upper = String(handle).toUpperCase()
  if (!Object.prototype.hasOwnProperty.call(store.entities ?? {}, upper)) return false
  delete store.entities[upper]
  writeFileSync(storePath, JSON.stringify(store), 'utf8')
  return true
}
function run(ws, name, args) {
  return internals.runTool(internals.findTool(name), args, { workspaceDir: ws })
}
async function capture(promise) {
  try { return { ok: true, value: await promise } } catch (error) { return { ok: false, error } }
}
async function expectError(promise, label) {
  const result = await capture(promise)
  assert.equal(result.ok, false, `${label}: 期望抛错但成功`)
  return result.error
}
async function beginTask(ws, task, extra = {}) {
  const res = await run(ws, 'cad_workspace', { action: 'begin', task, ...extra })
  assert.ok(res && res.action === 'begin', `cad_workspace begin failed: ${JSON.stringify(res)}`)
  const slug = readState(ws)?.current
  assert.ok(slug, 'cad_workspace begin did not leave a current task')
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
async function preparedWorkspace(label, task = 'H3-TGT', extra = {}) {
  const ws = newWorkspace(label)
  const slug = await beginTask(ws, task, extra)
  const taskDir = path.join(cadRoot(ws), slug)
  const deliverDir = path.join(taskDir, '交付')
  const midDir = path.join(taskDir, '中间')
  mkdirSync(deliverDir, { recursive: true })
  mkdirSync(midDir, { recursive: true })
  const targetAbs = path.join(deliverDir, '测试.dwg')
  writeFileSync(targetAbs, 'fake h3 dwg payload', 'utf8')
  return { ws, slug, taskDir, deliverDir, midDir, targetAbs }
}
function resetWorker(targetAbs, controlExtra = {}) {
  resetStore()
  clearLog()
  writeControl({ ...fingerprintControl(targetAbs), ...controlExtra })
}
function partsOf(ws, slug) {
  return readState(ws)?.tasks?.[slug]?.drawings?.[KEY]?.parts ?? []
}
function drawingOf(ws, slug) {
  return readState(ws)?.tasks?.[slug]?.drawings?.[KEY] ?? null
}
function clone(value) {
  return JSON.parse(JSON.stringify(value))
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

let passed = 0
let failed = 0
const failedNames = []
async function scenario(name, fn) {
  try {
    await fn()
    passed += 1
    console.log(`ok ${passed} - ${name}`)
  } catch (error) {
    failed += 1
    failedNames.push(name)
    console.log(`FAIL - ${name}`)
    console.log(error?.stack ?? String(error))
  }
}

// ------------------------------------------------------------ H3 断言

function assertHandleInvariants(label, r) {
  assert.equal(r?.ok, true, `${label}: ok`)
  assert.equal(r.entities, r.handles.length, `${label}: entities=handles.length`)
  assert.equal(r.entities, r.geometryHandles.length + r.annotationHandles.length, `${label}: entities=geometry+annotation`)
  assert.deepEqual(r.handles, [...r.geometryHandles, ...r.annotationHandles], `${label}: handles 按 geometry→annotation 拼接`)
  assert.equal(new Set(r.handles).size, r.handles.length, `${label}: handles 唯一`)
  assert.ok(r.geometryHandles.length > 0, `${label}: geometry 非空`)
  assert.ok(r.geometryHandles.every(h => !r.annotationHandles.includes(h)), `${label}: geometry/annotation 不相交`)
  for (const handle of r.handles) assert.match(handle, /^[A-Z0-9]+$/, `${label}: 规范大写句柄`)
  assert.equal(r.meta.entityCount, r.handles.length, `${label}: meta.entityCount`)
  assert.equal(r.meta.geometryEntityCount, r.geometryHandles.length, `${label}: meta.geometryEntityCount`)
  assert.deepEqual(r.meta.warningCodes, codesFromWarnings(r.warnings), `${label}: warningCodes 与 warnings 同序`)
  assert.deepEqual(r.failed, [], `${label}: failed 空`)
}

function assertHash(label, type, params, context, returnedHash) {
  const expected = gearRecord.gearFamilyParamsHash(type, params, context)
  assert.match(expected, /^[0-9a-f]{64}$/, `${label}: 冻结 API 输出 64hex`)
  assert.equal(returnedHash, expected, `${label}: 返回/记录 hash = 即时重算的冻结 API`)
  return expected
}

function assertRecordedPart(label, p, r) {
  assert.equal(r.recorded, true, `${label}: recorded true`)
  assert.match(r.partId, /^gear-\d{13,}-[0-9a-f]{6}$/, `${label}: partId 沿用 gear-<ms>-<rand>`)
  assert.deepEqual(r.record, { task: p.slug, key: KEY, partId: r.partId }, `${label}: 返回 record`)
  const parts = partsOf(p.ws, p.slug)
  const part = parts[parts.length - 1]
  assert.ok(part, `${label}: parts[] 有新记录`)
  assert.equal(part.id, r.partId, `${label}: 最后记录 id`)
  assert.deepEqual(part.handles, r.geometryHandles, `${label}: record.handles===geometryHandles`)
  assert.deepEqual(part.annotationHandles, r.annotationHandles, `${label}: record.annotationHandles`)
  assert.equal(part.paramsHash, r.paramsHash, `${label}: record.paramsHash`)
  assert.equal(part.type, r.type, `${label}: record.type===返回 type`)
  assert.match(part.at, ISO_UTC_RE, `${label}: at ISO-UTC`)
  return part
}

function assertNoH3NegativeFields(r, label) {
  if (r && Object.prototype.hasOwnProperty.call(r, 'redraw')) assert.fail(`${label}: 新建不应带 redraw`)
}

function assertBlockedByLock(p) {
  const lockFile = path.join(cadRoot(p.ws), 'workspace.lock')
  writeFileSync(lockFile, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }), 'utf8')
  return () => rmSync(lockFile, { force: true })
}

function typedArgs(type, extra = {}) {
  if (type === 'internalGear') {
    return {
      type,
      process: 'cutting',
      params: { module: 3, teeth: 40, pointsPerFlank: 8, accuracyGrade: CUT_GRADE },
      drawing: KEY,
      ...extra,
    }
  }
  if (type === 'rack') {
    return {
      type,
      process: 'cutting',
      params: { module: 2, teeth: 10, pointsPerFlank: 8, accuracyGrade: CUT_GRADE },
      drawing: KEY,
      ...extra,
    }
  }
  return {
    type: 'gear',
    process: 'cutting',
    params: { module: 3, teeth: 40, accuracyGrade: CUT_GRADE },
    drawing: KEY,
    ...extra,
  }
}

async function createSuccessful(p, type, extra = {}) {
  const args = typedArgs(type, extra)
  const result = await capture(run(p.ws, 'cad_part', args))
  assert.equal(result.ok, true, `${type} 建图应成功: ${result.error?.stack ?? ''}`)
  return { args, r: result.value }
}

try {
  // ==========================================================================
  // A. 纯 hash：三型冻结向量、旧 API 字节不变、敏感/不敏感边界
  // ==========================================================================
  await scenario('HASH 三型冻结向量与旧 API 不变，process/精度/表位不入、P 仅 profile 入', async () => {
    const vectors = [
      ['I-1', 'internalGear', { module: 3, teeth: 40, pressureAngle: 20, profileShift: 0, pointsPerFlank: 8 }, { process: 'cutting', mode: 'profile', rootStyle: 'fillet' }, 'db1a3139b92c17cc4078850b9e13019c2e9d3c39b0c7c462e5fcfb91f51256d6'],
      ['I-2', 'internalGear', { module: 3, teeth: 40, pressureAngle: 20, profileShift: 0 }, { process: 'machining', mode: 'simplified', rootStyle: 'none' }, '4bcbff202dd685f00a9e8a81bd297729ed0d92c78d50542235dfa3cf56654012'],
      ['I-3', 'internalGear', { module: 2, teeth: 50, pressureAngle: 20, profileShift: 0.3, pointsPerFlank: 8 }, { process: 'cutting', mode: 'profile', rootStyle: 'none' }, 'a879806b0ddff95dd69e0c50e7a047cdac6b079404e888c1d162a331fd0adce2'],
      ['R-1', 'rack', { module: 2, teeth: 10, pressureAngle: 20, pointsPerFlank: 8 }, { process: 'cutting', mode: 'profile', rootStyle: 'none' }, 'af7cc5e1da2388f9bd5dde67205624326af5f4115b187984fa59397ceabba644'],
      ['R-2', 'rack', { module: 2, teeth: 10, pressureAngle: 20 }, { process: 'machining', mode: 'simplified', rootStyle: 'none' }, '87e039aba027feb156c6c06b2639afeac0f2aa8a06c82e04775339293850612f'],
      ['G-OLD-1', 'gear', { module: 2, teeth: 20, pressureAngle: 20, profileShift: 0, helixAngle: 0 }, { process: 'cutting', mode: 'profile', rootStyle: 'fillet' }, 'c69dd3140b37d053fe28b564bf22ef39528a36c3a39a2bd85967b38646282874'],
      ['G-OLD-2', 'gear', { module: 2, teeth: 20, pressureAngle: 20, profileShift: 0.3, helixAngle: 15, hand: 'right' }, { process: 'reference', mode: 'profile', rootStyle: 'trochoid' }, '9ee6006eba736be3af41982025775d732040574c6999dddd880f381be4ed689f'],
    ]
    for (const [id, type, params, context, expected] of vectors) {
      assert.equal(gearRecord.gearFamilyParamsHash(type, params, context), expected, `${id}: 冻结 hash`)
      assert.match(gearRecord.gearFamilyParamsCanonicalJson(type, params, context), /^\{"v":1,"type":"(gear|internalGear|rack)"/, `${id}: 紧凑固定键序`)
    }
    assert.equal(gearRecord.gearFamilyParamsHash('gear', { module: 2, teeth: 20 }, { process: 'cutting', mode: 'profile', rootStyle: 'fillet' }), vectors[5][4], 'gear 新 API 委托旧规范')
    assert.equal(gearRecord.gearParamsHash({ module: 2, teeth: 20, pressureAngle: 20, profileShift: 0, helixAngle: 0 }, { process: 'cutting', mode: 'profile', rootStyle: 'fillet' }), vectors[5][4], '旧 gearParamsHash 字节不变')

    const base = { module: 3, teeth: 40, pressureAngle: 20, profileShift: 0, pointsPerFlank: 8 }
    assert.equal(gearRecord.gearFamilyParamsHash('internalGear', { ...base, accuracyGrade: CUT_GRADE, table: true, tablePosition: [90, 80], label: true }, { process: 'cutting', mode: 'profile', rootStyle: 'fillet' }), vectors[0][4], '精度/表位/label 不入 hash')
    assert.equal(gearRecord.gearFamilyParamsHash('internalGear', base, { process: 'additive', mode: 'profile', rootStyle: 'fillet' }), vectors[0][4], 'process 不入 hash（同生效值）')
    assert.notEqual(gearRecord.gearFamilyParamsHash('internalGear', { ...base, pointsPerFlank: 10 }, { process: 'cutting', mode: 'profile', rootStyle: 'fillet' }), vectors[0][4], 'profile 的 pointsPerFlank 必入')
    assert.equal(gearRecord.gearFamilyParamsHash('internalGear', { ...base, pointsPerFlank: 10 }, { process: 'machining', mode: 'simplified', rootStyle: 'none' }), gearRecord.gearFamilyParamsHash('internalGear', base, { process: 'machining', mode: 'simplified', rootStyle: 'none' }), 'simplified 的 pointsPerFlank 不入')
    assert.notEqual(vectors[0][4], gearRecord.gearFamilyParamsHash('rack', { module: 3, teeth: 40, pressureAngle: 20 }, { process: 'cutting', mode: 'profile', rootStyle: 'none' }), 'type 入 hash')
  })

  // ==========================================================================
  // B. 新建成功、真实 parts[] 追加与摘要
  // ==========================================================================
  await scenario('H3-A internalGear 新建：返回/记录/句柄边界/唯一摘要/hash 全部真实', async () => {
    const p = await preparedWorkspace('a-internal', 'H3-A', { process: 'cutting' })
    resetWorker(p.targetAbs)
    const args = typedArgs('internalGear')
    const r = await run(p.ws, 'cad_part', args)
    assertHandleInvariants('A', r)
    assertNoH3NegativeFields(r, 'A')
    assert.equal(r.type, 'internalGear')
    assert.deepEqual(r.params, args.params, '原始 params 回显')
    assert.equal(r.mode, 'profile')
    assert.equal(r.rootStyle, 'fillet')
    assert.equal(r.process.value, 'cutting')
    assert.equal(r.process.modeSource, 'process-default')
    assert.equal(r.geometryHandles.length, 4, '内齿 profile 几何=闭合齿槽+分度圆+两中心线')
    assert.equal(r.annotationHandles.length, 3, '注释=2TEXT+TABLE')
    assert.equal(r.annotationHandles[2], r.meta.tableHandle, 'TABLE 仅入 annotation 桶')
    const part = assertRecordedPart('A', p, r)
    assert.deepEqual(Object.keys(part).sort(), ['annotationHandles', 'at', 'handles', 'id', 'mode', 'modeSource', 'paramsHash', 'process', 'rootStyle', 'source', 'type'], '新建记录字段恰为冻结集合（无 replaces）')
    assert.equal(part.type, 'internalGear')
    assert.equal(part.process, 'cutting')
    assert.equal(part.source, 'user')
    assert.equal(part.mode, 'profile')
    assert.equal(part.rootStyle, 'fillet')
    assert.equal(part.modeSource, 'process-default')
    assert.equal(assertHash('A.internalGear', 'internalGear', args.params, { process: 'cutting', mode: r.mode, rootStyle: r.rootStyle }, r.paramsHash), part.paramsHash)
    const drawing = drawingOf(p.ws, p.slug)
    assert.equal(drawing.parts.length, 1)
    assert.deepEqual(drawing.process, { value: 'cutting', source: 'user', mode: 'profile', rootStyle: 'fillet', at: part.at, partId: r.partId }, '唯一非 null 活跃件摘要')
    assert.ok(r.handles.every(storeHas), '所有返回句柄真实存在于实体 store')
    assert.equal(opsOf('draw').length, 1)
    assert.equal(opsOf('bom_table').length, 1)
    assert.equal(opsOf('edit').length, 0)
  })

  await scenario('H3-B rack 新建 + 同图第二件：多件后 drawing.process 省略、旧记录不变', async () => {
    const p = await preparedWorkspace('b-rack-multi', 'H3-B', { process: 'cutting' })
    resetWorker(p.targetAbs)
    const args = typedArgs('rack')
    const r1 = await run(p.ws, 'cad_part', args)
    assertHandleInvariants('B1', r1)
    assert.equal(r1.type, 'rack')
    assert.equal(r1.geometryHandles.length, 2, 'rack profile 几何=闭合齿廓+pitch线')
    assert.equal(r1.annotationHandles.length, 3, 'rack 注释=2TEXT+TABLE')
    const part1 = assertRecordedPart('B1', p, r1)
    assert.equal(part1.type, 'rack')
    assert.equal(part1.rootStyle, 'none')
    assert.equal(part1.modeSource, 'process-default')
    assert.equal(assertHash('B1.rack', 'rack', args.params, { process: 'cutting', mode: r1.mode, rootStyle: r1.rootStyle }, r1.paramsHash), part1.paramsHash)
    assert.equal(drawingOf(p.ws, p.slug).process.partId, r1.partId, '单 rack 件摘要')
    const oldPart = clone(part1)

    const r2 = await run(p.ws, 'cad_part', typedArgs('internalGear'))
    assertHandleInvariants('B2', r2)
    assert.equal(r2.type, 'internalGear')
    const drawing = drawingOf(p.ws, p.slug)
    assert.equal(drawing.parts.length, 2, '两次新建均为 append，不替换')
    assert.deepEqual(drawing.parts[0], oldPart, '第一件记录原样保留')
    assert.equal(drawing.parts[1].id, r2.partId)
    assert.equal(Object.prototype.hasOwnProperty.call(drawing.parts[1], 'replaces'), false, '新建无 replaces')
    assert.equal(Object.prototype.hasOwnProperty.call(drawing, 'process'), false, '两个活跃件时不能伪造单件摘要')
    assert.ok(r1.handles.every(storeHas) && r2.handles.every(storeHas), '两件实体都在图中')
  })

  await scenario('H3-C mode-only：唯一活跃 process/source=null、不写摘要、hash 按生效 mode/root/P', async () => {
    const p = await preparedWorkspace('c-modeonly', 'H3-C')
    resetWorker(p.targetAbs)
    const args = { type: 'rack', mode: 'profile', params: { module: 2, teeth: 10, pointsPerFlank: 8 }, drawing: KEY }
    const r = await run(p.ws, 'cad_part', args)
    assertHandleInvariants('C', r)
    assert.equal(r.process.value, null)
    assert.equal(r.process.source, null)
    assert.equal(r.mode, 'profile')
    assert.equal(r.rootStyle, 'none')
    assert.equal(r.process.modeSource, 'explicit')
    assert.equal(r.process.rootStyleSource, 'mode-default')
    const part = assertRecordedPart('C', p, r)
    assert.equal(part.process, null)
    assert.equal(part.source, null)
    assert.equal(part.mode, 'profile')
    assert.equal(part.rootStyle, 'none')
    assert.equal(part.modeSource, 'explicit')
    assert.equal(assertHash('C.modeOnly', 'rack', args.params, { process: null, mode: r.mode, rootStyle: r.rootStyle }, r.paramsHash), part.paramsHash, 'mode-only hash 与带工艺但同生效值相同')
    const drawing = drawingOf(p.ws, p.slug)
    assert.equal(Object.prototype.hasOwnProperty.call(drawing, 'process'), false, '唯一 mode-only 不伪造摘要')
    assert.equal(drawing.parts.length, 1)
  })

  await scenario('H3-D remember 成功与 append 同事务；锁忙失败只清新件、无记录、不改任务默认', async () => {
    const okP = await preparedWorkspace('d-remember-ok', 'H3-D-OK', { process: 'cutting' })
    resetWorker(okP.targetAbs)
    const a = { type: 'rack', process: 'additive', remember: true, params: { module: 2, teeth: 10, pointsPerFlank: 8 }, drawing: KEY }
    const rOK = await run(okP.ws, 'cad_part', a)
    assertHandleInvariants('D1', rOK)
    const recOK = assertRecordedPart('D1', okP, rOK)
    assert.equal(recOK.process, 'additive')
    assert.equal(recOK.source, 'user')
    const taskOK = readState(okP.ws).tasks[okP.slug]
    assert.equal(taskOK.process.value, 'additive', '成功 remember 写回任务默认')
    assert.equal(taskOK.process.source, 'user')
    assert.equal(drawingOf(okP.ws, okP.slug).process.value, 'additive')

    const p = await preparedWorkspace('d-remember-fail', 'H3-D-FAIL', { process: 'cutting' })
    resetWorker(p.targetAbs)
    const beforeState = stateText(p.ws)
    const unlock = assertBlockedByLock(p)
    let err
    try {
      err = await expectError(run(p.ws, 'cad_part', {
        type: 'internalGear', process: 'additive', remember: true,
        params: { module: 3, teeth: 40, pointsPerFlank: 8 }, drawing: KEY,
      }), 'D2 remember lock')
    } finally {
      unlock()
    }
    assert.equal(err.code, 'WORKSPACE_STATE_BUSY', '提交锁忙原样报错')
    assert.equal(stateText(p.ws), beforeState, '失败后状态字节不变：无假记录、默认仍 cutting')
    assert.equal(readState(p.ws).tasks[p.slug].process.value, 'cutting', 'remember 未提前落盘')
    assert.deepEqual(partsOf(p.ws, p.slug), [], '没有 parts[] 新记录')
    assert.deepEqual(storeHandles(), [], '已创建的新句柄/表全部清理')
    assert.ok(opsOf('draw').length === 1 && opsOf('bom_table').length === 1, 'draw+TABLE 已发生，失败点在 commit')
    assert.ok(opsOf('edit').length >= 1, '提交失败触发本次句柄清理')
  })

  // ==========================================================================
  // E. 两型显式重画：text-only 与 geometry-redrawn
  // ==========================================================================
  await scenario('H3-E internalGear cutting→additive 同生效值：text-only、只删旧注释、旧几何沿用并 replaces', async () => {
    const p = await preparedWorkspace('e-internal-text', 'H3-E', { process: 'cutting' })
    resetWorker(p.targetAbs)
    const base = await createSuccessful(p, 'internalGear')
    const r1 = base.r
    const oldPart = clone(partsOf(p.ws, p.slug)[0])
    const oldGeometry = [...r1.geometryHandles]
    const oldAnnotations = [...r1.annotationHandles]
    const oldHandles = [...r1.handles]
    clearLog()
    const r2 = await run(p.ws, 'cad_part', typedArgs('internalGear', {
      process: 'additive', params: { ...base.args.params }, redrawHandles: oldHandles,
    }))
    assert.equal(r2.ok, true)
    assertHandleInvariants('E.redraw', r2)
    const redraw = r2.redraw
    assert.equal(redraw.requested, true)
    assert.deepEqual(redraw.target, { partId: r1.partId, handles: oldGeometry, annotationHandles: oldAnnotations, source: 'parts' })
    assert.deepEqual(redraw.from, { type: 'internalGear', process: 'cutting', source: 'user', mode: 'profile', rootStyle: 'fillet', paramsHash: r1.paramsHash })
    assert.deepEqual(redraw.to, { type: 'internalGear', process: 'additive', source: 'user', mode: 'profile', rootStyle: 'fillet', paramsHash: r2.paramsHash })
    assert.deepEqual(redraw.impact, { typeChanged: false, modeChanged: false, rootStyleChanged: false, geometryParamsChanged: false, processChanged: true, annotationsChanged: true, geometryChanged: false })
    assert.deepEqual(redraw.actions, ['update-annotations', 'append-record'])
    assert.equal(redraw.geometryReused, true)
    assert.equal(redraw.result, 'text-only')
    assert.equal(r2.paramsHash, r1.paramsHash, 'process 不入 hash，text-only hash 不变')
    assert.deepEqual(r2.geometryHandles, oldGeometry, '旧几何原样复用')
    assert.ok(r2.annotationHandles.every(h => !oldHandles.includes(h)), '新注释与旧全套不相交')
    assert.deepEqual(r2.handles, [...oldGeometry, ...r2.annotationHandles])
    assertRecordedPart('E.redraw', p, r2)
    const parts = partsOf(p.ws, p.slug)
    assert.equal(parts.length, 2, 'append-only 2 条')
    assert.deepEqual(parts[0], oldPart, '旧记录字节/对象不变')
    const fresh = parts[1]
    assert.equal(fresh.replaces, r1.partId)
    assert.equal(fresh.type, 'internalGear')
    assert.deepEqual(fresh.handles, oldGeometry, '新记录沿用旧几何 handles')
    assert.deepEqual(fresh.annotationHandles, r2.annotationHandles, '新记录写新注释')
    assert.equal(fresh.paramsHash, r1.paramsHash)
    assert.equal(fresh.process, 'additive')
    assert.equal(fresh.source, 'user')
    assert.equal(fresh.modeSource, 'process-default')
    assert.deepEqual(drawingOf(p.ws, p.slug).process, { value: 'additive', source: 'user', mode: 'profile', rootStyle: 'fillet', at: fresh.at, partId: r2.partId }, '摘要随风向新件')
    assert.deepEqual(opList(), ['fingerprint', 'query', 'query', 'draw', 'bom_table', 'edit'], '重画调用序')
    const drawReq = opsOf('draw')[0]
    assert.equal(drawReq.args.entities.length, r2.annotationHandles.length - 1, 'text-only draw 只发 2 个 TEXT，不含几何/表')
    assert.ok(drawReq.args.entities.every(e => e.type === 'text'), 'text-only draw 实体全是 text')
    assert.ok(hasBackup(drawReq), 'text-only 的唯一备份挂在注释 draw')
    assert.equal(opsOf('edit')[0].args.action, 'delete')
    assert.deepEqual(opsOf('edit')[0].args.handles, oldAnnotations, '只删旧注释 handles')
    assert.ok(oldGeometry.every(storeHas), '旧几何仍在图中')
    assert.ok(oldAnnotations.every(h => !storeHas(h)), '旧注释已删')
    assert.ok(r2.annotationHandles.every(storeHas), '新注释/TABLE 在图中')
    assert.equal(storeHandles().length, oldGeometry.length + r2.annotationHandles.length)
  })

  await scenario('H3-E2 reference 基圆进出：process 不入 hash，但几何 handle 集变化必须 geometry-redrawn（内齿+旧外齿显式同 rootStyle）', async () => {
    for (const type of ['internalGear', 'gear']) {
      const p = await preparedWorkspace(`e2-ref-${type}`, `H3-E2-${type}`, { process: 'cutting' })
      resetWorker(p.targetAbs)
      const base = await createSuccessful(p, type)
      const r1 = base.r
      const oldGeometry = [...r1.geometryHandles]
      assert.equal(r1.meta.referenceExtras.baseCircleDrawn, false, `${type}: cutting 不画基圆`)
      clearLog()
      const r2 = await run(p.ws, 'cad_part', {
        ...base.args, process: 'reference', mode: 'profile', rootStyle: 'fillet', redrawHandles: r1.handles,
      })
      assertHandleInvariants(`${type}.E2.toReference`, r2)
      assert.equal(r2.process.value, 'reference')
      assert.equal(r2.meta.referenceExtras.baseCircleDrawn, true, `${type}: reference 实际加画基圆`)
      assert.equal(r2.geometryHandles.length, oldGeometry.length + 1, `${type}: reference 几何多一个基圆 handle`)
      assert.equal(r2.paramsHash, r1.paramsHash, `${type}: process 不入冻结 hash`)
      assert.deepEqual(r2.redraw.from, { type, process: 'cutting', source: 'user', mode: 'profile', rootStyle: 'fillet', paramsHash: r1.paramsHash })
      assert.deepEqual(r2.redraw.to, { type, process: 'reference', source: 'user', mode: 'profile', rootStyle: 'fillet', paramsHash: r2.paramsHash })
      assert.deepEqual(r2.redraw.impact, { typeChanged: false, modeChanged: false, rootStyleChanged: false, geometryParamsChanged: false, processChanged: true, annotationsChanged: true, geometryChanged: true })
      assert.deepEqual(r2.redraw.actions, ['delete-old', 'redraw', 'append-record'])
      assert.equal(r2.redraw.result, 'geometry-redrawn')
      assert.equal(r2.redraw.geometryReused, false)
      assert.ok(r2.geometryHandles.every(h => !oldGeometry.includes(h)), `${type}: 基圆变化不复用旧几何句柄`)
      assert.ok(oldGeometry.every(h => !storeHas(h)), `${type}: 旧几何已精确删除`)
      assert.ok(r2.handles.every(storeHas), `${type}: 新全套存在`)
      assert.equal(opsOf('draw').length, 1, `${type}: 建新全套`)
      assert.equal(opsOf('bom_table').length, 1)
      assert.deepEqual(opsOf('edit')[0].args.handles.slice().sort(), [...r1.handles].sort(), `${type}: 删旧全套`)
      const afterAdd = partsOf(p.ws, p.slug)
      assert.equal(afterAdd.length, 2)
      assert.equal(afterAdd[1].replaces, r1.partId)
      assert.equal(afterAdd[1].process, 'reference')
      // Reverse reference → cutting removes the base circle and is also geometry-redrawn.
      clearLog()
      const r3 = await run(p.ws, 'cad_part', {
        ...base.args, process: 'cutting', mode: 'profile', rootStyle: 'fillet', redrawHandles: r2.handles,
      })
      assertHandleInvariants(`${type}.E2.fromReference`, r3)
      assert.equal(r3.meta.referenceExtras.baseCircleDrawn, false, `${type}: 回到 cutting 不再保留基圆`)
      assert.equal(r3.geometryHandles.length, oldGeometry.length)
      assert.equal(r3.paramsHash, r1.paramsHash)
      assert.deepEqual(r3.redraw.impact, { typeChanged: false, modeChanged: false, rootStyleChanged: false, geometryParamsChanged: false, processChanged: true, annotationsChanged: true, geometryChanged: true })
      assert.deepEqual(r3.redraw.actions, ['delete-old', 'redraw', 'append-record'])
      assert.equal(r3.redraw.result, 'geometry-redrawn')
      assert.ok(r2.handles.every(h => !storeHas(h)), `${type}: reference 旧全套已删`)
      assert.ok(r3.handles.every(storeHas), `${type}: cutting 回头新全套存在`)
      const afterRemove = partsOf(p.ws, p.slug)
      assert.equal(afterRemove.length, 3)
      assert.equal(afterRemove[2].replaces, r2.partId)
      assert.equal(afterRemove[2].process, 'cutting')
    }
  })

  await scenario('H3-F rack geometry-redrawn（pointsPerFlank 8→10）：建全新全套、提交后删旧全套、记录 replaces', async () => {
    const p = await preparedWorkspace('f-rack-geometry', 'H3-F', { process: 'cutting' })
    resetWorker(p.targetAbs)
    const base = await createSuccessful(p, 'rack')
    const r1 = base.r
    const oldPart = clone(partsOf(p.ws, p.slug)[0])
    const oldAll = [...r1.handles]
    clearLog()
    const args2 = typedArgs('rack', { params: { ...base.args.params, pointsPerFlank: 10 }, redrawHandles: oldAll })
    const r2 = await run(p.ws, 'cad_part', args2)
    assert.equal(r2.ok, true)
    assertHandleInvariants('F.redraw', r2)
    assert.equal(r2.redraw.result, 'geometry-redrawn')
    assert.equal(r2.redraw.geometryReused, false)
    assert.deepEqual(r2.redraw.actions, ['delete-old', 'redraw', 'append-record'])
    assert.deepEqual(r2.redraw.target, { partId: r1.partId, handles: [...r1.geometryHandles], annotationHandles: [...r1.annotationHandles], source: 'parts' })
    assert.equal(r2.redraw.from.type, 'rack')
    assert.equal(r2.redraw.to.type, 'rack')
    assert.equal(r2.redraw.from.paramsHash, r1.paramsHash)
    assert.equal(r2.redraw.to.paramsHash, r2.paramsHash)
    assert.notEqual(r2.paramsHash, r1.paramsHash, 'profile P 变化必改 hash')
    assert.deepEqual(r2.redraw.impact, { typeChanged: false, modeChanged: false, rootStyleChanged: false, geometryParamsChanged: true, processChanged: false, annotationsChanged: true, geometryChanged: true })
    assert.equal(assertHash('F.rack', 'rack', args2.params, { process: 'cutting', mode: r2.mode, rootStyle: r2.rootStyle }, r2.paramsHash), r2.paramsHash)
    assert.ok(r2.handles.every(h => !oldAll.includes(h)), '新全套不与旧句柄重叠')
    assert.deepEqual(opList(), ['fingerprint', 'query', 'query', 'draw', 'bom_table', 'edit'], 'geometry 重画调用序')
    assert.ok(hasBackup(opsOf('draw')[0]), 'geometry 重画唯一备份挂在首个 draw')
    assert.deepEqual(opsOf('edit')[0].args.handles, oldAll, '提交后只删一次旧全套')
    assert.ok(oldAll.every(h => !storeHas(h)), '旧全套已删')
    assert.ok(r2.handles.every(storeHas), '新全套在图中')
    assert.deepEqual(storeHandles(), [...r2.handles].sort(), '实体 store 只剩新全套')
    assertRecordedPart('F.redraw', p, r2)
    const parts = partsOf(p.ws, p.slug)
    assert.equal(parts.length, 2)
    assert.deepEqual(parts[0], oldPart, '旧记录不变')
    const fresh = parts[1]
    assert.equal(fresh.replaces, r1.partId)
    assert.equal(fresh.type, 'rack')
    assert.deepEqual(fresh.handles, r2.geometryHandles)
    assert.deepEqual(fresh.annotationHandles, r2.annotationHandles)
    assert.equal(fresh.paramsHash, r2.paramsHash)
    assert.equal(fresh.rootStyle, 'none')
    assert.equal(drawingOf(p.ws, p.slug).process.partId, r2.partId)
  })

  // ==========================================================================
  // G. 跨型：同一 machining/simplified/none 下 typeChanged 独立强制几何重画
  // ==========================================================================
  await scenario('H3-G gear→internalGear→rack→gear 跨型链：均 geometry-redrawn、typeChanged true、旧全套删除、只新件活跃', async () => {
    const p = await preparedWorkspace('g-cross', 'H3-G')
    resetWorker(p.targetAbs)
    const mk = (type, params, redrawHandles) => ({
      type, process: 'machining', mode: 'simplified', params, drawing: KEY,
      ...(redrawHandles ? { redrawHandles } : {}),
    })
    const g1 = await run(p.ws, 'cad_part', mk('gear', { module: 2, teeth: 20 }))
    assert.equal(g1.ok, true)
    assertHandleInvariants('G.gear', g1)
    assertRecordedPart('G.gear', p, g1)
    assert.equal(g1.type, 'gear')
    assert.equal(g1.mode, 'simplified')
    assert.equal(g1.rootStyle, 'none')
    assert.equal(g1.redraw, undefined)
    const oldGearRecord = clone(partsOf(p.ws, p.slug)[0])

    async function crossStep(prev, nextType, params, expectedNewHandles) {
      clearLog()
      const oldAll = [...prev.handles]
      const beforeParts = clone(partsOf(p.ws, p.slug))
      const r = await run(p.ws, 'cad_part', mk(nextType, params, oldAll))
      assert.equal(r.ok, true, `${prev.type}→${nextType}: 成功`)
      assertHandleInvariants(`G.${prev.type}→${nextType}`, r)
      assert.equal(r.type, nextType)
      assert.equal(r.redraw.from.type, prev.type, 'from.type=旧记录真实型')
      assert.equal(r.redraw.to.type, nextType, 'to.type=本次新类型')
      assert.equal(r.redraw.target.partId, prev.partId)
      assert.equal(r.redraw.target.source, 'parts')
      assert.equal(r.redraw.impact.typeChanged, true, '跨型 typeChanged true')
      assert.equal(r.redraw.impact.modeChanged, false, '同有效 mode')
      assert.equal(r.redraw.impact.rootStyleChanged, false, '同有效 rootStyle')
      assert.equal(r.redraw.impact.processChanged, false, '同 process/source')
      assert.equal(r.redraw.impact.geometryParamsChanged, true, 'hash 带 type 而不同')
      assert.equal(r.redraw.impact.geometryChanged, true)
      assert.equal(r.redraw.result, 'geometry-redrawn', '跨型强制几何重画')
      assert.equal(r.redraw.geometryReused, false)
      assert.deepEqual(r.redraw.actions, ['delete-old', 'redraw', 'append-record'])
      assert.notEqual(r.paramsHash, prev.paramsHash)
      if (expectedNewHandles !== null) assert.equal(r.geometryHandles.length, expectedNewHandles, `${nextType} 新几何数量`)
      assert.ok(r.handles.every(h => !oldAll.includes(h)))
      assert.ok(oldAll.every(h => !storeHas(h)), '旧全套已删除')
      assert.ok(r.handles.every(storeHas), '新全套存在')
      assert.deepEqual(storeHandles(), [...r.handles].sort(), '图中只剩新全套')
      assert.deepEqual(opsOf('edit')[0].args.handles, oldAll, '只删旧全套')
      const parts = partsOf(p.ws, p.slug)
      assert.equal(parts.length, beforeParts.length + 1)
      assert.deepEqual(parts.slice(0, -1), beforeParts, '历史记录逐条不变')
      const fresh = parts.at(-1)
      assert.equal(fresh.replaces, prev.partId)
      assert.equal(fresh.type, nextType)
      assert.deepEqual(fresh.handles, r.geometryHandles)
      assert.deepEqual(fresh.annotationHandles, r.annotationHandles)
      assert.equal(fresh.paramsHash, r.paramsHash)
      const drawing = drawingOf(p.ws, p.slug)
      assert.equal(drawing.process.partId, r.partId, '摘要指向最新唯一活跃件')
      assert.equal(drawing.process.value, 'machining')
      return r
    }

    let prev = g1
    // internalGear machining/simplified：几何=ra/rf/d 三圆 + 两中心线 = 5。
    prev = await crossStep(prev, 'internalGear', { module: 3, teeth: 40 }, 5)
    // rack machining/simplified：矩形4线+root线+pitch线 = 6。
    prev = await crossStep(prev, 'rack', { module: 2, teeth: 10 }, 6)
    // 回到 gear（旧 gear machining/simplified 的真实几何数量由 builder 决定，只验非空且全新）。
    const finalGear = await crossStep(prev, 'gear', { module: 2, teeth: 20 }, null)
    assert.equal(finalGear.type, 'gear')
    const parts = partsOf(p.ws, p.slug)
    assert.equal(parts.length, 4)
    assert.deepEqual(parts[0], oldGearRecord, '最早 gear 历史仍未改')
    assert.equal(parts[1].replaces, parts[0].id)
    assert.equal(parts[2].replaces, parts[1].id)
    assert.equal(parts[3].replaces, parts[2].id)
    assert.deepEqual([parts[0].type, parts[1].type, parts[2].type, parts[3].type], ['gear', 'internalGear', 'rack', 'gear'])
    assert.equal(assertHash('G.finalGear', 'gear', { module: 2, teeth: 20 }, { process: 'machining', mode: 'simplified', rootStyle: 'none' }, finalGear.paramsHash), finalGear.paramsHash)
  })

  await scenario('H3-H 无记录但传全部旧返回句柄：from.type=null、typeChanged true、geometry-redrawn、无 replaces', async () => {
    const p = await preparedWorkspace('h-fallback', 'H3-H', { process: 'cutting' })
    resetWorker(p.targetAbs)
    const base = await createSuccessful(p, 'internalGear', { process: 'additive' })
    const r1 = base.r
    const oldAll = [...r1.handles]
    const st = readState(p.ws)
    delete st.tasks[p.slug].drawings[KEY]
    internals.writeWorkspaceState(cadRoot(p.ws), st)
    clearLog()
    const r2 = await run(p.ws, 'cad_part', typedArgs('rack', { process: 'cutting', redrawHandles: oldAll }))
    assert.equal(r2.ok, true)
    assertHandleInvariants('H.fallback', r2)
    assert.deepEqual(r2.redraw.target, { partId: null, handles: oldAll, annotationHandles: [], source: 'returned-handles' })
    assert.deepEqual(r2.redraw.from, { type: null, process: null, source: null, mode: null, rootStyle: null, paramsHash: null })
    assert.equal(r2.redraw.to.type, 'rack')
    assert.deepEqual(r2.redraw.impact, { typeChanged: true, modeChanged: true, rootStyleChanged: true, geometryParamsChanged: true, processChanged: true, annotationsChanged: true, geometryChanged: true })
    assert.equal(r2.redraw.result, 'geometry-redrawn')
    assert.equal(r2.redraw.geometryReused, false)
    assert.ok(oldAll.every(h => !storeHas(h)), '回退只删传入的全套旧句柄')
    assert.ok(r2.handles.every(storeHas))
    const fresh = assertRecordedPart('H.fallback', p, r2)
    assert.equal(fresh.type, 'rack')
    assert.equal(Object.prototype.hasOwnProperty.call(fresh, 'replaces'), false, '无旧记录不得伪造 replaces')
    assert.equal(partsOf(p.ws, p.slug).length, 1)
    assert.equal(drawingOf(p.ws, p.slug).process.partId, r2.partId)
  })

  // ==========================================================================
  // I. 定位失败：零 draw / 零备份 / 零 edit / state 与 store 不变
  // ==========================================================================
  await scenario('H3-I 定位失败：不存在、部分失效、正常重画后的旧历史句柄均 REDRAW_UNAVAILABLE 零写', async () => {
    // I1 无记录、不存在句柄。
    {
      const p = await preparedWorkspace('i1-missing', 'H3-I1', { process: 'cutting' })
      resetWorker(p.targetAbs)
      const beforeState = stateText(p.ws)
      const beforeStore = readStore()
      const err = await expectError(run(p.ws, 'cad_part', typedArgs('internalGear', { redrawHandles: ['DEAD001'] })), 'I1')
      assert.equal(err.code, 'REDRAW_UNAVAILABLE')
      assert.match(err.message, /^\[REDRAW_UNAVAILABLE\]/)
      assert.equal(opsOf('draw').length, 0)
      assert.equal(opsOf('bom_table').length, 0)
      assert.equal(opsOf('edit').length, 0)
      assert.equal(backupRequests().length, 0)
      assert.equal(stateText(p.ws), beforeState)
      assert.deepEqual(readStore(), beforeStore)
      assert.ok(opList().every(op => op === 'fingerprint' || op === 'query'), '只允许只读预检')
    }
    // I2 有记录，但请求集合部分失效（不是完整 records 的 geometry 或 union）。
    {
      const p = await preparedWorkspace('i2-partial', 'H3-I2', { process: 'cutting' })
      resetWorker(p.targetAbs)
      const base = await createSuccessful(p, 'rack')
      const beforeState = stateText(p.ws)
      const beforeStore = readStore()
      clearLog()
      const err = await expectError(run(p.ws, 'cad_part', typedArgs('rack', { redrawHandles: [base.r.handles[0], 'DEAD002'] })), 'I2')
      assert.equal(err.code, 'REDRAW_UNAVAILABLE')
      assert.equal(opsOf('draw').length, 0)
      assert.equal(opsOf('bom_table').length, 0)
      assert.equal(opsOf('edit').length, 0)
      assert.equal(backupRequests().length, 0)
      assert.equal(stateText(p.ws), beforeState)
      assert.deepEqual(readStore(), beforeStore)
      assert.ok(base.r.handles.every(storeHas), '旧件未被清理')
    }
    // I3 正常 geometry-redrawn 后，被 replaces 退役的旧件全套已不在图：仅旧历史句柄必须拒绝。
    {
      const p = await preparedWorkspace('i3-history', 'H3-I3', { process: 'cutting' })
      resetWorker(p.targetAbs)
      const base = await createSuccessful(p, 'rack')
      const r1 = base.r
      const oldAll = [...r1.handles]
      const r2 = await run(p.ws, 'cad_part', typedArgs('rack', { params: { ...base.args.params, pointsPerFlank: 10 }, redrawHandles: oldAll }))
      assert.equal(r2.redraw.result, 'geometry-redrawn')
      assert.ok(oldAll.every(h => !storeHas(h)))
      clearLog()
      const beforeState = stateText(p.ws)
      const beforeStore = readStore()
      const err = await expectError(run(p.ws, 'cad_part', typedArgs('rack', { params: { ...base.args.params, pointsPerFlank: 10 }, redrawHandles: oldAll })), 'I3')
      assert.equal(err.code, 'REDRAW_UNAVAILABLE')
      assert.equal(opsOf('draw').length, 0)
      assert.equal(opsOf('bom_table').length, 0)
      assert.equal(opsOf('edit').length, 0)
      assert.equal(backupRequests().length, 0)
      assert.equal(stateText(p.ws), beforeState)
      assert.deepEqual(readStore(), beforeStore)
      assert.equal(partsOf(p.ws, p.slug).length, 2, '历史与新记录都未变')
    }
  })

  await scenario('H3-J 被 replaces 的旧历史即使句柄仍在图中也不得回退为 returned-handles', async () => {
    const p = await preparedWorkspace('j-retired-residual', 'H3-J', { process: 'cutting' })
    resetWorker(p.targetAbs)
    const base = await createSuccessful(p, 'rack')
    const r1 = base.r
    // 模拟提交后删旧失败留下的真实可达状态：新记录已生效/旧记录已退役，但完整旧全套仍残留。
    writeControl({ ...fingerprintControl(p.targetAbs), edit: 'fail' })
    const failedRedraw = await capture(run(p.ws, 'cad_part', typedArgs('rack', { params: { ...base.args.params, pointsPerFlank: 10 }, redrawHandles: r1.handles })))
    assert.equal(failedRedraw.ok, false, '注入删旧失败应先抛 REDRAW_CLEANUP_FAILED')
    assert.equal(failedRedraw.error.code, 'REDRAW_CLEANUP_FAILED')
    writeControl({ ...fingerprintControl(p.targetAbs) })
    const residual = r1.handles.filter(storeHas)
    assert.deepEqual(residual, r1.handles, '旧全套句柄均残留')
    // 完整旧几何+注释集合均仍在图。旧记录已被新记录 replaces。
    // 应视为可识别的历史目标而非“上次返回句柄”的未知回退；否则会绕过 replaces 再追加无 replaces 的记录。
    clearLog()
    const beforeState = stateText(p.ws)
    const beforeStore = readStore()
    const retry = await capture(run(p.ws, 'cad_part', typedArgs('rack', { params: { ...base.args.params, pointsPerFlank: 10 }, redrawHandles: residual })))
    assert.equal(retry.ok, false, '仅退役历史句柄必须拒绝，不允许回退成功')
    assert.equal(retry.error?.code, 'REDRAW_UNAVAILABLE')
    assert.equal(opsOf('draw').length, 0)
    assert.equal(opsOf('edit').length, 0)
    assert.equal(backupRequests().length, 0)
    assert.equal(stateText(p.ws), beforeState)
    assert.deepEqual(readStore(), beforeStore)
  })

  // ==========================================================================
  // K. 提交/删除失败安全
  // ==========================================================================
  await scenario('H3-K geometry-redrawn commit 锁忙：只清新全套、旧全套/旧记录仍在原处、无新记录', async () => {
    const p = await preparedWorkspace('k-commit-fail', 'H3-K', { process: 'cutting' })
    resetWorker(p.targetAbs)
    const base = await createSuccessful(p, 'internalGear')
    const r1 = base.r
    const oldPart = clone(partsOf(p.ws, p.slug)[0])
    const oldAll = [...r1.handles]
    const beforeState = stateText(p.ws)
    clearLog()
    const unlock = assertBlockedByLock(p)
    let err
    try {
      err = await expectError(run(p.ws, 'cad_part', typedArgs('internalGear', {
        process: 'cutting', params: { ...base.args.params, module: 4 }, redrawHandles: r1.handles,
      })), 'K geometry commit')
    } finally {
      unlock()
    }
    assert.equal(err.code, 'WORKSPACE_STATE_BUSY')
    assert.equal(stateText(p.ws), beforeState, '状态字节不变：无新记录、旧记录原样')
    assert.equal(partsOf(p.ws, p.slug).length, 1)
    assert.deepEqual(partsOf(p.ws, p.slug)[0], oldPart)
    assert.deepEqual(drawingOf(p.ws, p.slug).process.partId, r1.partId)
    assert.ok(oldAll.every(storeHas), '旧全套完整保留')
    assert.deepEqual(storeHandles(), [...oldAll].sort(), '本次新全套已清干净，store 恰回旧全套')
    assert.ok(opsOf('draw').length === 1 && opsOf('bom_table').length === 1, '失败发生在新全套已创建之后')
    assert.ok(opsOf('edit').length >= 1, '清理动作发生')
  })

  await scenario('H3-L commit 锁忙 text-only：只清本次新注释/TABLE，旧注释与旧几何都保留、无新记录', async () => {
    const p = await preparedWorkspace('l-commit-text', 'H3-L', { process: 'cutting' })
    resetWorker(p.targetAbs)
    const base = await createSuccessful(p, 'rack')
    const r1 = base.r
    const oldPart = clone(partsOf(p.ws, p.slug)[0])
    const oldAll = [...r1.handles]
    const beforeState = stateText(p.ws)
    clearLog()
    const unlock = assertBlockedByLock(p)
    let err
    try {
      err = await expectError(run(p.ws, 'cad_part', typedArgs('rack', {
        process: 'additive', params: { ...base.args.params }, redrawHandles: r1.handles,
      })), 'L text commit')
    } finally {
      unlock()
    }
    assert.equal(err.code, 'WORKSPACE_STATE_BUSY')
    assert.equal(stateText(p.ws), beforeState)
    assert.equal(partsOf(p.ws, p.slug).length, 1)
    assert.deepEqual(partsOf(p.ws, p.slug)[0], oldPart)
    assert.deepEqual(storeHandles(), [...oldAll].sort(), '旧几何+旧注释都保留，新注释/TABLE 已清干净')
    assert.ok(opsOf('draw').length === 1 && opsOf('bom_table').length === 1)
    assert.ok(opsOf('edit').length >= 1)
  })

  await scenario('H3-M 提交后删旧失败：REDRAW_CLEANUP_FAILED、新记录已生效/旧件退役、披露 committed partId 与残余句柄', async () => {
    const p = await preparedWorkspace('m-postcommit-delete', 'H3-M', { process: 'cutting' })
    resetWorker(p.targetAbs)
    const base = await createSuccessful(p, 'internalGear')
    const r1 = base.r
    const oldPart = clone(partsOf(p.ws, p.slug)[0])
    const oldAll = [...r1.handles]
    clearLog()
    writeControl({ ...fingerprintControl(p.targetAbs), edit: 'partial' })
    const result = await capture(run(p.ws, 'cad_part', typedArgs('internalGear', {
      process: 'cutting', params: { ...base.args.params, module: 4 }, redrawHandles: r1.handles,
    })))
    assert.equal(result.ok, false, '提交后删旧失败不得返回 ok:true')
    const err = result.error
    assert.equal(err.code, 'REDRAW_CLEANUP_FAILED')
    assert.equal(err.redrawCommitted, true)
    assert.equal(err.cleanupFailed, true)
    assert.equal(err.redrawResult, 'geometry-redrawn')
    assert.match(err.message, /^\[REDRAW_CLEANUP_FAILED\]/)
    assert.match(err.message, /新零件记录已提交并生效/)
    assert.deepEqual(err.residualOldHandles, err.cleanupResidualHandles)
    assert.ok(err.residualOldHandles.length > 0)
    assert.ok(err.residualOldHandles.every(storeHas), '披露的残余旧句柄确实仍在 store')
    const parts = partsOf(p.ws, p.slug)
    assert.equal(parts.length, 2, '新记录已落盘，旧记录保留为 append-only 历史')
    assert.deepEqual(parts[0], oldPart)
    const fresh = parts[1]
    assert.equal(fresh.id, err.redrawCommittedPartId, '错误披露的 partId=已提交新记录 id')
    assert.equal(err.record.partId, fresh.id)
    assert.equal(err.record.key, KEY)
    assert.equal(fresh.replaces, r1.partId, '旧件已被新记录退役')
    assert.equal(fresh.type, 'internalGear')
    assert.equal(fresh.mode, 'profile')
    assert.equal(drawingOf(p.ws, p.slug).process.partId, fresh.id, '摘要已指向新件，不能假装回滚')
    assert.ok(fresh.handles.every(storeHas), '新全套仍在图中')
    assert.ok(oldAll.some(h => !storeHas(h)), '部分旧句柄已被删')
    assert.ok(fresh.handles.every(h => !oldAll.includes(h)), '新旧不相交')
  })

  await scenario('H3-N 新建 draw 失败（remember:true）：无 parts/无默认变化、只清本次可定位句柄', async () => {
    const p = await preparedWorkspace('n-new-drawfail', 'H3-N', { process: 'cutting' })
    resetWorker(p.targetAbs, { draw: 'fail' })
    const beforeState = stateText(p.ws)
    const err = await expectError(run(p.ws, 'cad_part', {
      type: 'internalGear', process: 'additive', remember: true,
      params: { module: 3, teeth: 40, pointsPerFlank: 8 }, drawing: KEY,
    }), 'N draw fail')
    assert.ok(err)
    assert.notEqual(err.code, 'REDRAW_CLEANUP_FAILED')
    assert.equal(stateText(p.ws), beforeState)
    assert.deepEqual(partsOf(p.ws, p.slug), [])
    assert.equal(readState(p.ws).tasks[p.slug].process.value, 'cutting')
    assert.deepEqual(storeHandles(), [])
  })

  // ------------------------------------------------------------ 汇总
  console.log(`\n${passed} passed, ${failed} failed`)
  if (failed > 0) {
    console.log(`FAILED: ${failedNames.join(' | ')}`)
    process.exitCode = 1
  }
} finally {
  try { internals?.stopDaemon() } catch { /* best effort */ }
  process.chdir(originalCwd)
  for (const key of TOUCHED_ENV) {
    if (originalEnv[key] === undefined) delete process.env[key]
    else process.env[key] = originalEnv[key]
  }
  try { rmSync(tempDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 }) } catch { /* best effort */ }
}
