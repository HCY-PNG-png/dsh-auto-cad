#!/usr/bin/env node
/**
 * v0.50.0 H2→H3 — 宿主 cad_part 入口链离线测试（真实 validateToolArgs/runTool + 假 PowerShell worker）。
 *
 * internalGear/rack 已接入与 gear 相同的 executeGearPartV3 H3 写侧契约：成功后返回
 * partId/paramsHash/recorded/record，并在当前任务 交付/ 目标图的 drawings[key].parts[]
 * 追加真实记录（remember 与记录同事务写入）；失败仍清理新建句柄且不写记录。
 * 本套件保留 H2 的几何/表/工艺/失败清理回归，只把写侧断言迁移到 H3；显式重画只覆盖
 * 目标定位后“句柄不存在 → REDRAW_UNAVAILABLE”的边界（真实记录/重画由 test-gear-h3-host.mjs 覆盖）。
 *
 * 假 worker 只实现既有通用协议：status/fingerprint/query/draw/bom_table/edit/ping/template_dir，
 * 不连接 AutoCAD，不验证真机图元/TABLE；fingerprint 读取目标图标记文件，返回已保存的真实
 * 交付/ 路径（该 worker 没有持久实体 store，成功路径只需目标合格；失败后的快照回读为空）。
 * 真机验收属于 H5，不在本套件宣称。
 */

import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { bounds } from '../parts/helpers.js'
import { gearFamilyParamsHash } from '../parts/gear-record.js'

if (process.platform !== 'win32') {
  console.log('SKIP - H2 host suite requires Windows PowerShell (project is Windows-only)')
  process.exit(0)
}

const root = path.resolve(import.meta.dirname, '..')
const indexUrl = pathToFileURL(path.join(root, 'index.js')).href
const tempDir = mkdtempSync(path.join(os.tmpdir(), 'dsh-cad-h2-host-'))
const fakeWorker = path.join(tempDir, 'fake-cad-h2-worker.ps1')
const logPath = path.join(tempDir, 'requests.ndjson')
const drawModeFile = path.join(tempDir, 'draw-mode.txt')
const tableModeFile = path.join(tempDir, 'table-mode.txt')
const frameModeFile = path.join(tempDir, 'frame-mode.txt')
const editModeFile = path.join(tempDir, 'edit-mode.txt')
const targetMarkerFile = path.join(tempDir, 'target-drawing.txt')
const appDataDir = path.join(tempDir, 'appdata')
const localAppDataDir = path.join(tempDir, 'localappdata')
mkdirSync(appDataDir, { recursive: true })
mkdirSync(localAppDataDir, { recursive: true })

// Same one-JSON-line stdin/stdout protocol as cad-worker.ps1 -Server. Marker files
// select failure/risk modes on demand; environment variables are fixed at daemon start.
const WORKER_SCRIPT = String.raw`param([switch]$Server, [string]$RequestFile)
$ErrorActionPreference = 'Stop'
$utf8 = New-Object System.Text.UTF8Encoding($false)
$log = [string]$env:DSH_FAKE_H2_LOG
$drawModeFile = [string]$env:DSH_FAKE_H2_DRAW_MODE
$tableModeFile = [string]$env:DSH_FAKE_H2_TABLE_MODE
$frameModeFile = [string]$env:DSH_FAKE_H2_FRAME_MODE
$editModeFile = [string]$env:DSH_FAKE_H2_EDIT_MODE
$targetMarkerFile = [string]$env:DSH_FAKE_H2_TARGET
$script:drawSeq = 0
$script:tableSeq = 0

function Write-Out([object]$payload) {
  $json = $payload | ConvertTo-Json -Compress -Depth 20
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

function Read-TargetPath {
  if (-not $targetMarkerFile) { return '' }
  try {
    if ([System.IO.File]::Exists($targetMarkerFile)) {
      return ([System.IO.File]::ReadAllText($targetMarkerFile, $utf8)).Trim()
    }
  } catch { }
  return ''
}

function New-FrameEntities {
  $segs = @(
    @(0.0, 0.0, 420.0, 0.0),
    @(420.0, 0.0, 420.0, 297.0),
    @(420.0, 297.0, 0.0, 297.0),
    @(0.0, 297.0, 0.0, 0.0),
    @(25.0, 5.0, 415.0, 5.0),
    @(415.0, 5.0, 415.0, 292.0),
    @(415.0, 292.0, 25.0, 292.0),
    @(25.0, 292.0, 25.0, 5.0)
  )
  $rows = @()
  $idx = 0
  foreach ($seg in $segs) {
    $rows += [ordered]@{
      handle = ('H2F' + $idx)
      type = 'AcDbLine'
      layer = 'FRAME'
      start = @($seg[0], $seg[1])
      end = @($seg[2], $seg[3])
    }
    $idx += 1
  }
  return $rows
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
  $data = [ordered]@{ op = $op }
  if ($op -eq 'status') {
    $data.connected = $true
    $data.document = [ordered]@{ name = 'h2-fake.dwg'; saved = $true; path = '' }
    $data.version = 'fake-h2'
  } elseif ($op -eq 'fingerprint') {
    $targetPath = Read-TargetPath
    if ($targetPath) {
      $data.name = [System.IO.Path]::GetFileName($targetPath)
      $data.path = $targetPath
      $data.saved = $true
    } else {
      $data.name = 'h2-fake.dwg'
      $data.path = ''
      $data.saved = $false
    }
    $data.readOnly = $false
    $data.activeLayout = 'Model'
    $data.modelSpaceCount = 0
  } elseif ($op -eq 'ping') {
    $data.pong = $true
  } elseif ($op -eq 'template_dir') {
    $data.source = 'none'
    $data.paths = @()
    $data.primary = ''
  } elseif ($op -eq 'query') {
    $what = ([string]$a.what).Trim().ToLowerInvariant()
    if ($what -eq 'entities') {
      if ((Read-Flag $frameModeFile) -eq 'on') {
        $rows = @(New-FrameEntities)
        $data.entities = $rows
        $data.returned = $rows.Count
        $data.total = $rows.Count
      } else {
        $data.entities = @()
        $data.returned = 0
        $data.total = 0
      }
      $data.offset = 0
      $data.truncated = $false
    } elseif ($what -eq 'bbox') {
      $rows = @()
      if ((Read-Flag $frameModeFile) -eq 'on') {
        foreach ($h in @($a.handles)) {
          $rows += [ordered]@{ handle = [string]$h; bbox = @(425.0, 0.0, 500.0, 80.0) }
        }
      }
      $data.bboxes = $rows
      $data.count = $rows.Count
      $data.missing = @()
    } else {
      return [ordered]@{ ok = $false; error = ('unsupported fake H2 query: ' + $what) }
    }
  } elseif ($op -eq 'edit') {
    if ((Read-Flag $editModeFile) -eq 'fail') {
      return [ordered]@{ ok = $false; error = 'simulated H2 edit cleanup failure' }
    }
    $handles = @($a.handles)
    $data.action = [string]$a.action
    $data.matched = $handles.Count
    $data.okCount = $handles.Count
    $data.failedCount = 0
    $data.results = @()
    $data.backup = $null
  } elseif ($op -eq 'draw') {
    $mode = Read-Flag $drawModeFile
    if ($mode -eq 'fail') {
      return [ordered]@{ ok = $false; error = 'simulated H2 draw failure' }
    }
    $entityCount = 0
    if ($null -ne $a.entities) { $entityCount = @($a.entities).Count }
    $script:drawSeq += 1
    $created = @()
    $failed = @()
    if ($mode -eq 'failed') {
      $createdCount = [Math]::Max(0, $entityCount - 1)
      for ($i = 0; $i -lt $createdCount; $i++) {
        $created += [ordered]@{ type = [string]$a.entities[$i].type; handle = ('H2D' + $script:drawSeq + 'H' + $i) }
      }
      $failed = @([ordered]@{ index = [Math]::Max(0, $entityCount - 1); error = 'simulated H2 entity failure' })
    } else {
      for ($i = 0; $i -lt $entityCount; $i++) {
        $created += [ordered]@{ type = [string]$a.entities[$i].type; handle = ('H2D' + $script:drawSeq + 'H' + $i) }
      }
    }
    $data.created = $created
    $data.failed = $failed
    $data.backup = $null
    $data.entityCount = $entityCount
  } elseif ($op -eq 'bom_table') {
    $mode = Read-Flag $tableModeFile
    if ($mode -eq 'fail-handle') {
      return [ordered]@{ ok = $false; error = 'simulated H2 table failure (handle H2TBAD, after 2 rows)' }
    }
    if ($mode -eq 'fail-nohandle') {
      return [ordered]@{ ok = $false; error = 'simulated H2 table failure without handle' }
    }
    $rowsIn = @($a.rows)
    $rowCount = $rowsIn.Count
    $cols = 0
    foreach ($r in $rowsIn) {
      $c = @($r).Count
      if ($c -gt $cols) { $cols = $c }
    }
    $script:tableSeq = [int]$script:tableSeq + 1
    $handle = ('H2T' + $script:tableSeq)
    if ($mode -eq 'incomplete') { $handle = 'H2TBI' + $script:tableSeq }
    if ($mode -eq 'nohandle') { $handle = '' }
    $data.handle = $handle
    $data.rows = $rowCount
    $data.columns = $cols
    $data.rowsCompleted = $rowCount
    $data.cellsWritten = $rowCount * $cols
    if ($mode -eq 'incomplete') { $data.cellsWritten = [Math]::Max(0, ($rowCount * $cols) - 1) }
    $data.layer = 'TEXT'
    $data.insertion = @($a.insertion)
    $data.backup = $null
  } else {
    return [ordered]@{ ok = $false; error = ('unsupported fake H2 op: ' + $op) }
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

const TOUCHED_ENV = [
  'DSH_AUTO_CAD_WORKER', 'DSH_FAKE_H2_LOG', 'DSH_FAKE_H2_DRAW_MODE', 'DSH_FAKE_H2_TABLE_MODE',
  'DSH_FAKE_H2_FRAME_MODE', 'DSH_FAKE_H2_EDIT_MODE', 'DSH_FAKE_H2_TARGET',
  'DSH_AUTO_CAD_NO_BACKUP', 'DSH_AUTO_CAD_NO_DAEMON',
  'DSH_AUTO_CAD_OUTPUT_DIR', 'DSH_AUTO_CAD_TOOLSET', 'DSH_AUTO_CAD_NO_PANEL_DELTA',
  'DSH_AUTO_CAD_NO_PWSH7_NOTICE', 'DSH_AUTO_CAD_NO_DIAGNOSTICS', 'DSH_AUTO_CAD_NO_UNINSTALL_PROMPT',
  'DSH_AUTO_CAD_SHELL', 'LOCALAPPDATA', 'APPDATA',
]
const originalEnv = Object.fromEntries(TOUCHED_ENV.map((key) => [key, process.env[key]]))
for (const key of TOUCHED_ENV) delete process.env[key]
Object.assign(process.env, {
  DSH_AUTO_CAD_WORKER: fakeWorker,
  DSH_FAKE_H2_LOG: logPath,
  DSH_FAKE_H2_DRAW_MODE: drawModeFile,
  DSH_FAKE_H2_TABLE_MODE: tableModeFile,
  DSH_FAKE_H2_FRAME_MODE: frameModeFile,
  DSH_FAKE_H2_EDIT_MODE: editModeFile,
  DSH_FAKE_H2_TARGET: targetMarkerFile,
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

// --------------------------------------------------------------------------- helpers

const scenarioDirs = []
function newWorkspaceDir(label) {
  const dir = mkdtempSync(path.join(tempDir, `${label}-`))
  scenarioDirs.push(dir)
  return dir
}
const cadRoot = (ws) => path.join(ws, 'CAD输出')
const TARGET_KEY = '交付/测试.dwg'
const targetDrawingPath = (ws) => path.join(ws, 'CAD输出', 'H2', '交付', '测试.dwg')
const stateFilePath = (ws) => path.join(cadRoot(ws), '.dsh-cad-workspace.json')
const readState = (ws) => {
  try { return JSON.parse(readFileSync(stateFilePath(ws), 'utf8')) } catch { return null }
}
const stateText = (ws) => {
  try { return readFileSync(stateFilePath(ws), 'utf8') } catch { return null }
}
function listTree(dir) {
  const out = []
  const walk = (current, prefix) => {
    let entries
    try { entries = readdirSync(current, { withFileTypes: true }) } catch { return }
    for (const entry of entries) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name
      if (entry.isDirectory()) { out.push(`${rel}/`); walk(path.join(current, entry.name), rel) }
      else out.push(rel)
    }
  }
  walk(dir, '')
  return out.sort()
}
function clearLog() { rmSync(logPath, { force: true }) }
function readLog() {
  if (!existsSync(logPath)) return []
  const entries = []
  for (const line of readFileSync(logPath, 'utf8').split(/\r?\n/)) {
    if (!line.trim()) continue
    try { entries.push(JSON.parse(line)) } catch { /* partial line not expected */ }
  }
  return entries
}
function setFlag(file, value) { writeFileSync(file, String(value), 'utf8') }
function clearAllFlags() {
  for (const file of [drawModeFile, tableModeFile, frameModeFile, editModeFile]) rmSync(file, { force: true })
}
function requestsOf(op) { return readLog().filter((entry) => entry.op === op) }
const run = (ws, name, args) => internals.runTool(internals.findTool(name), args, { workspaceDir: ws })
async function capture(promise) {
  try { return { ok: true, value: await promise } } catch (error) { return { ok: false, error } }
}
async function expectRunError(promise, label = '') {
  const result = await capture(promise)
  assert.equal(result.ok, false, `${label}: expected an error, got success`)
  return result.error
}
async function beginWorkspace(label, { process } = {}) {
  const ws = newWorkspaceDir(label)
  const args = { action: 'begin', task: 'H2' }
  if (process) args.process = process
  const outcome = await run(ws, 'cad_workspace', args)
  assert.equal(outcome?.action, 'begin', `${label}: cad_workspace begin action`)
  assert.equal(outcome?.task, 'H2', `${label}: cad_workspace begin task`)
  // H3 write-side contract: the active drawing must already be saved inside the
  // current task's real 交付/ directory before cad_part may append a record.
  const target = targetDrawingPath(ws)
  mkdirSync(path.dirname(target), { recursive: true })
  writeFileSync(target, 'fake H2→H3 DWG target\n', 'utf8')
  writeFileSync(targetMarkerFile, target, 'utf8')
  clearLog()
  clearAllFlags()
  return ws
}
function assertNoParts(ws, label = '') {
  const state = readState(ws)
  assert.ok(state && state.tasks?.H2, `${label}: state/task exists`)
  const drawings = state.tasks.H2.drawings ?? {}
  assert.equal(Object.keys(drawings).length, 0, `${label}: no drawing record created`)
  for (const [key, entry] of Object.entries(drawings)) {
    assert.ok(Array.isArray(entry?.parts) && entry.parts.length === 0, `${label}: unexpected parts[] in ${key}`)
  }
}
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/
const STORED_PART_KEYS = ['annotationHandles', 'at', 'handles', 'id', 'mode', 'modeSource', 'paramsHash', 'process', 'rootStyle', 'source', 'type']
function assertStoredPart(ws, result, label, {
  count,
  index = count - 1,
  process,
  source,
  mode,
  rootStyle,
  modeSource,
  params = result.params,
} = {}) {
  const state = readState(ws)
  assert.ok(state && state.tasks?.H2, `${label}: state/task exists`)
  const drawings = state.tasks.H2.drawings ?? {}
  assert.deepEqual(Object.keys(drawings), [TARGET_KEY], `${label}: record only under the saved 交付/ target`)
  const drawing = drawings[TARGET_KEY]
  assert.ok(drawing && Array.isArray(drawing.parts), `${label}: drawings[key].parts[] exists`)
  const parts = drawing.parts
  if (count !== undefined) {
    assert.equal(parts.length, count, `${label}: parts[] count`)
    assert.ok(Number.isInteger(index) && index >= 0 && index < parts.length, `${label}: part index valid`)
  }
  const part = parts[index ?? parts.length - 1]
  assert.ok(part, `${label}: stored part exists`)
  assert.deepEqual(Object.keys(part).sort(), [...STORED_PART_KEYS].sort(), `${label}: stored part has exactly the frozen record fields`)
  assert.equal(part.id, result.partId, `${label}: stored id = returned partId`)
  assert.match(part.id, /^gear-\d+-[0-9a-f]{6}$/, `${label}: stored id format`)
  assert.equal(part.type, result.type, `${label}: stored type`)
  assert.deepEqual(part.handles, result.geometryHandles, `${label}: stored geometry handles`)
  assert.deepEqual(part.annotationHandles, result.annotationHandles, `${label}: stored annotation handles`)
  assert.equal(part.paramsHash, result.paramsHash, `${label}: stored paramsHash = returned paramsHash`)
  assert.match(part.paramsHash, /^[0-9a-f]{64}$/, `${label}: paramsHash is 64 lowercase hex`)
  assert.equal(result.paramsHash, gearFamilyParamsHash(result.type, params, {
    mode: result.mode, rootStyle: result.rootStyle, process: result.process.value,
  }), `${label}: paramsHash = SHA-256 of effective canonical params`)
  assert.equal(part.process, result.process.value, `${label}: stored process = process echo value`)
  assert.equal(part.source, result.process.source, `${label}: stored source = process echo source`)
  assert.equal(part.mode, result.mode, `${label}: stored mode`)
  assert.equal(part.rootStyle, result.rootStyle, `${label}: stored effective rootStyle`)
  assert.equal(part.modeSource, result.process.modeSource, `${label}: stored modeSource`)
  assert.match(part.at, ISO_RE, `${label}: stored at is ISO-8601`)
  assert.ok(Number.isFinite(Date.parse(part.at)), `${label}: stored at parses`)
  if (process !== undefined) assert.equal(part.process, process, `${label}: expected process`)
  if (source !== undefined) assert.equal(part.source, source, `${label}: expected source`)
  if (mode !== undefined) assert.equal(part.mode, mode, `${label}: expected mode`)
  if (rootStyle !== undefined) assert.equal(part.rootStyle, rootStyle, `${label}: expected rootStyle`)
  if (modeSource !== undefined) assert.equal(part.modeSource, modeSource, `${label}: expected modeSource`)
  const shouldSummarize = parts.length === 1 && result.process.value !== null
  if (shouldSummarize) {
    assert.deepEqual(drawing.process, {
      value: part.process,
      source: part.source,
      mode: part.mode,
      rootStyle: part.rootStyle,
      at: part.at,
      partId: part.id,
    }, `${label}: single-active drawing summary matches the part`)
  } else {
    assert.equal(Object.hasOwn(drawing, 'process'), false, `${label}: no single-active summary (multiple parts or null process)`)
  }
  return part
}
function codes(list) { return (list ?? []).map((warning) => /^\[([A-Z0-9_]+)\] /.exec(warning)?.[1]) }
function near(actual, expected, eps = 1e-9, label = '') {
  assert.ok(Number.isFinite(actual) && Math.abs(actual - expected) <= eps, `${label}: expected ${expected} ± ${eps}, got ${actual}`)
}
function assertHandles(result, { geometry, annotations, label }) {
  assert.equal(result.ok, true, `${label}: ok true`)
  assert.equal(result.geometryHandles.length, geometry, `${label}: geometryHandles count`)
  assert.equal(result.annotationHandles.length, annotations, `${label}: annotationHandles count`)
  assert.equal(result.handles.length, geometry + annotations, `${label}: handles union count`)
  assert.equal(result.entities, geometry + annotations, `${label}: entities count`)
  assert.deepEqual(result.handles, [...result.geometryHandles, ...result.annotationHandles], `${label}: handles = geometry ∪ annotations in order`)
  assert.equal(new Set(result.handles).size, result.handles.length, `${label}: unique handles`)
  assert.equal(result.geometryHandles.some((h) => result.annotationHandles.includes(h)), false, `${label}: disjoint buckets`)
  assert.equal(result.meta.geometryEntityCount, geometry, `${label}: meta.geometryEntityCount`)
  assert.equal(result.meta.entityCount, geometry + annotations, `${label}: meta.entityCount`)
  assert.deepEqual(result.failed, [], `${label}: failed empty`)
  // H3 write-side contract: every successful new create carries its real record identity.
  assert.equal(result.recorded, true, `${label}: recorded true`)
  assert.match(result.partId, /^gear-\d+-[0-9a-f]{6}$/, `${label}: partId`)
  assert.match(result.paramsHash, /^[0-9a-f]{64}$/, `${label}: paramsHash`)
  assert.deepEqual(result.record, { task: 'H2', key: TARGET_KEY, partId: result.partId }, `${label}: record target summary`)
  assert.equal(Object.hasOwn(result, 'redraw'), false, `${label}: new create omits redraw block`)
}

const INTERNAL_ROWS = [
  ['内齿轮参数表', '', ''], ['参数', '符号', '数值'],
  ['模数', 'm', '3'], ['齿数', 'z', '40'], ['压力角', 'alpha', '20'], ['变位系数', 'x', '0'],
  ['齿顶圆直径', 'da', '114'], ['分度圆直径', 'd', '120'], ['齿根圆直径', 'df', '127.5'],
]
const RACK_ROWS = [
  ['齿条参数表', '', ''], ['参数', '符号', '数值'],
  ['模数', 'm', '2'], ['齿数', 'z', '10'], ['压力角', 'alpha', '20'],
  ['齿距', 'p', '6.283185'], ['齿厚', 's', '3.141593'], ['齿槽宽', 'e', '3.141593'],
  ['齿顶高', 'ha', '2'], ['齿根高', 'hf', '2.5'],
]

let passed = 0
let failed = 0
async function scenario(name, fn) {
  try {
    await fn()
    passed += 1
    console.log(`ok - ${name}`)
  } catch (error) {
    failed += 1
    console.log(`FAIL - ${name}`)
    console.log(error?.stack ?? String(error))
  }
}

try {
  // -------------------------------------------------------------------------
  // A. internalGear cutting/profile/fillet success: request specs, table, handles
  // -------------------------------------------------------------------------
  await scenario('HOST-A 内齿 cutting profile fillet：真实入口发出闭合齿槽侧/分度圆/中心线+技术要求+原生TABLE，句柄分区正确并追加 parts 记录', async () => {
    const ws = await beginWorkspace('internal-success', { process: 'cutting' })
    const args = { type: 'internalGear', process: 'cutting', params: { module: 3, teeth: 40, pointsPerFlank: 8 } }
    const r = await run(ws, 'cad_part', args)
    assertHandles(r, { geometry: 4, annotations: 3, label: 'A' })
    assert.equal(r.type, 'internalGear')
    assert.deepEqual(r.params, args.params, 'raw params echo')
    assert.deepEqual(r.position, [0, 0]); assert.equal(r.rotation, 0); assert.equal(r.scale, 1)
    assert.equal(r.mode, 'profile'); assert.equal(r.rootStyle, 'fillet')
    assert.equal(r.process.value, 'cutting'); assert.equal(r.process.source, 'user'); assert.equal(r.process.mode, 'profile')
    assert.equal(r.process.rootStyle, 'fillet'); assert.equal(r.process.inherited, false)
    assert.equal(r.process.modeSource, 'process-default'); assert.equal(r.process.rootStyleSource, 'process-default')
    assert.deepEqual(codes(r.warnings), ['GENERATION_INTERFERENCE'])
    assert.deepEqual(r.meta.warningCodes, ['GENERATION_INTERFERENCE'])
    assert.equal(r.meta.type, 'internalGear'); assert.equal(r.meta.ha, 3); assert.equal(r.meta.hf, 3.75)
    assert.equal(r.meta.teethDrawn, true); assert.equal(r.meta.table, true)
    assert.equal(r.meta.tableHandle, r.annotationHandles[2])
    assert.equal(r.meta.referenceExtras.baseCircleDrawn, false)
    assert.equal(r.meta.referenceExtras.meshLineDrawn, false)
    assert.equal(r.meta.generationInterference.status, 'hit')
    assert.equal(r.meta.legacy, false)

    const log = readLog()
    assert.equal(requestsOf('draw').length, 1)
    assert.equal(requestsOf('bom_table').length, 1)
    assert.equal(requestsOf('edit').length, 0)
    assert.deepEqual(log.map((entry) => entry.op), ['fingerprint', 'query', 'draw', 'bom_table'])
    const drawReq = requestsOf('draw')[0]
    const tableReq = requestsOf('bom_table')[0]
    assert.equal(drawReq.args.layout, 'Model')
    assert.equal(typeof drawReq.args.backupDir, 'string', 'one backup decision attached to first draw')
    assert.equal(Object.hasOwn(tableReq.args, 'backupDir'), false, 'bom_table never gets backupDir')
    const entities = drawReq.args.entities
    assert.equal(entities.length, 6, 'draw: 4 geometry + 2 technical TEXT; table is separate')
    assert.deepEqual(entities.slice(0, 4).map((e) => e.type), ['polyline', 'circle', 'line', 'line'])
    const poly = entities[0]
    assert.equal(poly.closed, true); assert.equal(poly.points.length, 1040, 'V=1041 incl tail -> 1040 CAD vertices')
    assert.equal(poly.layer, 'OUTLINE'); assert.equal(poly.linetype, 'Continuous'); assert.equal(poly.lineweight, 50)
    assert.notDeepEqual(poly.points[0], poly.points[poly.points.length - 1], 'tail duplicate removed')
    near(entities[1].radius, 60, 0, 'pitch circle radius'); assert.equal(entities[1].layer, 'CENTER'); assert.equal(entities[1].linetype, 'CENTER'); assert.equal(entities[1].lineweight, 25)
    const arm = 63.75 + Math.min(6, Math.max(2, 63.75 * 0.06))
    assert.deepEqual(entities[2].start, [-arm, 0]); assert.deepEqual(entities[2].end, [arm, 0])
    assert.deepEqual(entities[3].start, [0, -arm]); assert.deepEqual(entities[3].end, [0, arm])
    for (const lineEntity of entities.slice(2, 4)) { assert.equal(lineEntity.layer, 'CENTER'); assert.equal(lineEntity.linetype, 'CENTER'); assert.equal(lineEntity.lineweight, 25) }
    assert.equal(entities.some((e) => e.type === 'circle' && (Math.abs(e.radius - 57) < 1e-9 || Math.abs(e.radius - 63.75) < 1e-9)), false, 'profile has no independent da/df circle')
    assert.equal(entities[4].type, 'text'); assert.equal(entities[4].text, '技术要求'); assert.equal(entities[5].text, '1. 内齿轮，齿部线切割。')
    for (const t of entities.slice(4)) { assert.equal(t.layer, 'TEXT'); assert.equal(t.rotation, 0); assert.equal(t.linetype, 'Continuous'); assert.equal(t.lineweight, 25); assert.ok(t.height > 0) }
    assert.deepEqual(tableReq.args.rows, INTERNAL_ROWS, 'actual bom_table rows')
    assert.equal(tableReq.args.rowHeight, 8); assert.equal(tableReq.args.colWidth, 30); assert.equal(tableReq.args.layer, 'TEXT')
    assert.equal(tableReq.args.columnWidths.length, 3)
    assert.equal(tableReq.args.insertion.length, 2)
    const autoBox = bounds(entities.slice(0, 4))
    near(tableReq.args.insertion[0], autoBox.maxX + 5, 1e-9, 'auto table x = placed geometry maxX + 5')
    near(tableReq.args.insertion[1], autoBox.maxY, 1e-9, 'auto table y = placed geometry maxY')
    near(r.meta.tablePositionUsed[0], autoBox.maxX + 5, 1e-9)
    near(r.meta.tablePositionUsed[1], autoBox.maxY, 1e-9)
    assert.equal(r.localBounds.width, 135.15); assert.equal(r.localBounds.height, 135.15)

    assertStoredPart(ws, r, 'A', {
      count: 1, process: 'cutting', source: 'user', mode: 'profile', rootStyle: 'fillet', modeSource: 'process-default',
    })
    const state = readState(ws)
    assert.equal(state.tasks.H2.process.value, 'cutting')
    assert.equal(Object.keys(state.tasks.H2.drawings ?? {}).length, 1, 'A: the saved 交付/ target gains one drawing record')
  })

  // -------------------------------------------------------------------------
  // B. internalGear simplified + transform + absolute tablePosition + label
  // -------------------------------------------------------------------------
  await scenario('HOST-B 内齿 simplified + position/rotation/scale + label + tablePosition：绝对表位不二次变换；三圆图层/线宽正确', async () => {
    const ws = await beginWorkspace('internal-simplified')
    const args = {
      type: 'internalGear', process: 'machining', mode: 'simplified', rootStyle: 'none',
      position: [100, 50], rotation: 30, scale: 2,
      params: { module: 3, teeth: 40, label: true, tablePosition: [500, 400] },
    }
    const r = await run(ws, 'cad_part', args)
    assertHandles(r, { geometry: 5, annotations: 4, label: 'B' })
    assert.equal(r.type, 'internalGear'); assert.equal(r.mode, 'simplified'); assert.equal(r.rootStyle, 'none')
    assert.deepEqual(r.position, [100, 50]); assert.equal(r.rotation, 30); assert.equal(r.scale, 2)
    assert.deepEqual(r.process, {
      value: 'machining', source: 'user', mode: 'simplified', rootStyle: 'none', inherited: false,
      modeSource: 'explicit', rootStyleSource: 'explicit',
    })
    assert.deepEqual(codes(r.warnings), ['GENERATION_INTERFERENCE', 'ACCURACY_GRADE_MISSING'])
    assert.deepEqual(r.meta.warningCodes, ['GENERATION_INTERFERENCE', 'ACCURACY_GRADE_MISSING'])
    assert.equal(r.meta.teethDrawn, false); assert.equal(r.meta.table, true)
    assert.deepEqual(r.meta.tablePositionUsed, [500, 400], 'absolute tablePosition echo')
    assert.equal(r.meta.tableHandle, r.annotationHandles[3])
    assert.equal(r.meta.referenceExtras.baseCircleDrawn, false)
    assert.equal(r.meta.tablePositionUsed.length, 2)
    // localBounds comes from local geometry (before placement), includes centre-line arms.
    assert.equal(r.localBounds.width, 135.15); assert.equal(r.localBounds.height, 135.15)

    const drawReq = requestsOf('draw')[0]
    const tableReq = requestsOf('bom_table')[0]
    const entities = drawReq.args.entities
    assert.equal(entities.length, 8, '5 geometry (3 circles + 2 centerlines) + 3 TEXT')
    assert.deepEqual(entities.slice(0, 3).map((e) => e.type), ['circle', 'circle', 'circle'])
    near(entities[0].radius, 114, 1e-12, 'placed ra*2=114')
    near(entities[1].radius, 127.5, 1e-12, 'placed rf*2=127.5')
    near(entities[2].radius, 120, 1e-12, 'placed r*2=120')
    for (const [i, expectedLayer, expectedLw, expectedLt] of [[0, 'OUTLINE', 50, 'Continuous'], [1, 'THIN', 25, 'Continuous'], [2, 'CENTER', 25, 'CENTER']]) {
      assert.equal(entities[i].layer, expectedLayer); assert.equal(entities[i].lineweight, expectedLw); assert.equal(entities[i].linetype, expectedLt)
      assert.deepEqual(entities[i].center, [100, 50], 'circle centre translates to position')
    }
    const arm = 63.75 + Math.min(6, Math.max(2, 63.75 * 0.06))
    const rad = Math.PI / 6
    const rot = (x, y) => [100 + x * Math.cos(rad) - y * Math.sin(rad), 50 + x * Math.sin(rad) + y * Math.cos(rad)]
    const hStart = rot(-arm * 2, 0); const hEnd = rot(arm * 2, 0)
    near(entities[3].start[0], hStart[0], 1e-9); near(entities[3].start[1], hStart[1], 1e-9)
    near(entities[3].end[0], hEnd[0], 1e-9); near(entities[3].end[1], hEnd[1], 1e-9)
    assert.equal(entities.some((e) => e.type === 'polyline'), false, 'simplified has no real profile')
    assert.deepEqual(entities.slice(5).map((e) => e.text), ['技术要求', '1. 内齿轮，齿部插齿。', 'm=3 z=40'])
    assert.equal(entities[7].align, 'center'); assert.equal(entities[7].rotation, 0)
    assert.equal(entities[6].align, 'left'); assert.equal(entities[6].rotation, 0)
    for (const t of entities.slice(5)) {
      assert.equal(t.layer, 'TEXT')
      near(t.height, Math.max(2.5, 127.5 * 0.03) * 2, 1e-12, 'text height scales with part')
    }
    assert.deepEqual(tableReq.args.rows, INTERNAL_ROWS, 'label is not inserted into table')
    assert.deepEqual(tableReq.args.insertion, [500, 400], 'explicit tablePosition is absolute, not rotated/scaled/translated')
    assert.equal(Object.hasOwn(tableReq.args, 'backupDir'), false)
    assertStoredPart(ws, r, 'B', {
      count: 1, process: 'machining', source: 'user', mode: 'simplified', rootStyle: 'none', modeSource: 'explicit',
    })
    assert.equal(r.paramsHash, gearFamilyParamsHash('internalGear', { module: 3, teeth: 40 }, {
      mode: 'simplified', rootStyle: 'none', process: 'machining',
    }), 'B: paramsHash excludes placement/label/tablePosition')
  })

  // -------------------------------------------------------------------------
  // C. rack inheritance, remember, defaultProcess, mode-only, table:false
  // -------------------------------------------------------------------------
  await scenario('HOST-C 齿条继承/remember/defaultProcess：任务默认跨型按类型派生根式；remember 同事务写任务默认并追加 parts[]', async () => {
    // -- inherited cutting on rack: cutting+profile+none emits NO ROOT_STYLE_NONE.
    const ws = await beginWorkspace('rack-inherit', { process: 'cutting' })
    const inherited = await run(ws, 'cad_part', { type: 'rack', params: { module: 2, teeth: 10 } })
    assertHandles(inherited, { geometry: 2, annotations: 3, label: 'C1' })
    assert.equal(inherited.mode, 'profile'); assert.equal(inherited.rootStyle, 'none')
    assert.equal(inherited.process.value, 'cutting'); assert.equal(inherited.process.source, 'task')
    assert.equal(inherited.process.inherited, true); assert.equal(typeof inherited.process.setAt, 'string')
    assert.equal(inherited.process.modeSource, 'process-default'); assert.equal(inherited.process.rootStyleSource, 'process-default')
    assert.equal(Object.hasOwn(inherited, 'warnings'), false, 'no ROOT_STYLE_NONE for rack cutting/profile/none')
    assert.deepEqual(inherited.meta.warningCodes, [])
    assert.equal(inherited.meta.teethDrawn, true); assert.equal(inherited.meta.tableHandle, inherited.annotationHandles[2])
    assert.deepEqual(requestsOf('bom_table')[0].args.rows, RACK_ROWS, 'bom_table rows exact')
    const cutDraw = requestsOf('draw')[0].args.entities
    assert.deepEqual(cutDraw.slice(0, 2).map((e) => e.type), ['polyline', 'line'])
    assert.equal(cutDraw[0].points.length, 204, 'rack V=205 incl tail -> 204 CAD vertices')
    assert.equal(cutDraw[0].closed, true)
    assert.equal(cutDraw[0].layer, 'OUTLINE'); assert.equal(cutDraw[0].linetype, 'Continuous'); assert.equal(cutDraw[0].lineweight, 50)
    const W = 10 * Math.PI * 2
    near(cutDraw[1].start[0], -W / 2 - 2, 1e-9); near(cutDraw[1].end[0], W / 2 + 2, 1e-9)
    assert.equal(cutDraw[1].layer, 'CENTER'); assert.equal(cutDraw[1].linetype, 'CENTER'); assert.equal(cutDraw[1].lineweight, 25)
    assert.equal(cutDraw.some((e) => e.type === 'circle'), false, 'rack never draws a base circle')
    assert.equal(cutDraw.some((e) => e.layer === 'THIN'), false, 'rack profile has no separate THIN root line')
    assert.deepEqual(cutDraw.slice(2).map((e) => e.text), ['技术要求', '1. 齿条，齿部线切割。'])
    const initialSetAt = readState(ws).tasks.H2.process.setAt
    assertStoredPart(ws, inherited, 'C1', {
      count: 1, process: 'cutting', source: 'task', mode: 'profile', rootStyle: 'none', modeSource: 'process-default',
    })

    // -- explicit additive + remember: user default updates and parts[] is appended in the SAME transaction.
    clearLog()
    const remembered = await run(ws, 'cad_part', { type: 'rack', process: 'additive', remember: true, params: { module: 2, teeth: 10 } })
    assertHandles(remembered, { geometry: 2, annotations: 3, label: 'C2' })
    assert.equal(remembered.process.value, 'additive'); assert.equal(remembered.process.source, 'user'); assert.equal(remembered.process.rootStyle, 'none')
    assert.equal(Object.hasOwn(remembered, 'warnings'), false)
    const stateAfterRemember = readState(ws)
    assert.equal(stateAfterRemember.tasks.H2.process.value, 'additive')
    assert.equal(stateAfterRemember.tasks.H2.process.source, 'user')
    assert.notEqual(stateAfterRemember.tasks.H2.process.setAt, initialSetAt)
    assertStoredPart(ws, remembered, 'C2', {
      count: 2, process: 'additive', source: 'user', mode: 'profile', rootStyle: 'none', modeSource: 'process-default',
    })
    assert.equal(remembered.paramsHash, inherited.paramsHash, 'C2: process/remember do not change paramsHash')

    // -- rack inherits additive (task): still rootStyle none, no omission warning (table default true).
    clearLog()
    const addInherited = await run(ws, 'cad_part', { type: 'rack', params: {} })
    assertHandles(addInherited, { geometry: 2, annotations: 3, label: 'C3' })
    assert.equal(addInherited.process.value, 'additive'); assert.equal(addInherited.process.source, 'task'); assert.equal(addInherited.process.inherited, true)
    assert.equal(addInherited.process.rootStyle, 'none'); assert.equal(Object.hasOwn(addInherited, 'warnings'), false)
    assertStoredPart(ws, addInherited, 'C3', {
      count: 3, process: 'additive', source: 'task', mode: 'profile', rootStyle: 'none', modeSource: 'process-default',
    })

    // -- internalGear inherits the SAME task default additive but derives fillet for internal profile.
    clearLog()
    const internalInherited = await run(ws, 'cad_part', { type: 'internalGear', params: { module: 3, teeth: 40 } })
    assertHandles(internalInherited, { geometry: 4, annotations: 3, label: 'C4' })
    assert.equal(internalInherited.process.value, 'additive'); assert.equal(internalInherited.process.inherited, true)
    assert.equal(internalInherited.process.rootStyle, 'fillet'); assert.equal(internalInherited.meta.rootStyle, 'fillet')
    assert.deepEqual(codes(internalInherited.warnings), ['GENERATION_INTERFERENCE'])
    assertStoredPart(ws, internalInherited, 'C4', {
      count: 4, process: 'additive', source: 'task', mode: 'profile', rootStyle: 'fillet', modeSource: 'process-default',
    })

    // -- defaultProcess:true + remember:true on rack writes machining/default and warns PROCESS_DEFAULT_USED.
    const wsD = await beginWorkspace('default-process')
    const defRack = await run(wsD, 'cad_part', { type: 'rack', defaultProcess: true, remember: true, params: { module: 2, teeth: 10 } })
    assertHandles(defRack, { geometry: 6, annotations: 3, label: 'D1' })
    assert.equal(defRack.mode, 'simplified'); assert.equal(defRack.rootStyle, 'none')
    assert.deepEqual(defRack.process, {
      value: 'machining', source: 'default', mode: 'simplified', rootStyle: 'none', inherited: false,
      modeSource: 'process-default', rootStyleSource: 'process-default',
    })
    assert.deepEqual(codes(defRack.warnings), ['PROCESS_DEFAULT_USED', 'ACCURACY_GRADE_MISSING'])
    assert.deepEqual(defRack.meta.warningCodes, ['PROCESS_DEFAULT_USED', 'ACCURACY_GRADE_MISSING'])
    const defDraw = requestsOf('draw')[0].args.entities
    assert.deepEqual(defDraw.slice(0, 6).map((e) => e.type), ['line', 'line', 'line', 'line', 'line', 'line'])
    assert.deepEqual(defDraw.slice(6).map((e) => e.text), ['技术要求', '1. 齿条，齿部铣齿。'])
    const dState = readState(wsD).tasks.H2.process
    assert.equal(dState.value, 'machining'); assert.equal(dState.source, 'default'); assert.equal(typeof dState.setAt, 'string')
    assertStoredPart(wsD, defRack, 'D1', {
      count: 1, process: 'machining', source: 'default', mode: 'simplified', rootStyle: 'none', modeSource: 'process-default',
    })
    clearLog()
    const defInternal = await run(wsD, 'cad_part', { type: 'internalGear', params: { module: 3, teeth: 40 } })
    assertHandles(defInternal, { geometry: 5, annotations: 3, label: 'D2' })
    assert.equal(defInternal.mode, 'simplified'); assert.equal(defInternal.process.source, 'default'); assert.equal(defInternal.process.inherited, true)
    assert.equal(defInternal.process.setAt, dState.setAt)
    assert.deepEqual(codes(defInternal.warnings), ['PROCESS_DEFAULT_USED', 'GENERATION_INTERFERENCE', 'ACCURACY_GRADE_MISSING'])
    assert.deepEqual(defInternal.meta.warningCodes, ['PROCESS_DEFAULT_USED', 'GENERATION_INTERFERENCE', 'ACCURACY_GRADE_MISSING'])
    assertStoredPart(wsD, defInternal, 'D2', {
      count: 2, process: 'machining', source: 'default', mode: 'simplified', rootStyle: 'none', modeSource: 'process-default',
    })

    // -- mode-only ignores task default entirely, never fabricates process, cannot remember.
    const wsE = await beginWorkspace('mode-only', { process: 'cutting' })
    const moRack = await run(wsE, 'cad_part', { type: 'rack', mode: 'profile', params: { module: 2, teeth: 10 } })
    assertHandles(moRack, { geometry: 2, annotations: 3, label: 'E1' })
    assert.equal(moRack.process.value, null); assert.equal(moRack.process.source, null); assert.equal(moRack.process.inherited, false)
    assert.equal(moRack.process.modeSource, 'explicit'); assert.equal(moRack.process.rootStyleSource, 'mode-default')
    assert.equal(moRack.mode, 'profile'); assert.equal(moRack.rootStyle, 'none')
    assert.equal(Object.hasOwn(moRack, 'warnings'), false)
    assert.deepEqual(moRack.annotationHandles.slice(0, 2).length, 2)
    assert.equal(requestsOf('draw')[0].args.entities.at(-1).text, '1. 齿条；未注公差按 GB/T 1804-m；去除毛刺，锐边倒钝。')
    assert.equal(readState(wsE).tasks.H2.process.value, 'cutting', 'mode-only did not touch task default')
    assertStoredPart(wsE, moRack, 'E1', {
      count: 1, process: null, source: null, mode: 'profile', rootStyle: 'none', modeSource: 'explicit',
    })
    clearLog()
    const moInternal = await run(wsE, 'cad_part', { type: 'internalGear', mode: 'profile', params: { module: 3, teeth: 40 } })
    assertHandles(moInternal, { geometry: 4, annotations: 3, label: 'E2' })
    assert.equal(moInternal.process.value, null); assert.equal(moInternal.rootStyle, 'fillet'); assert.equal(moInternal.process.rootStyleSource, 'mode-default')
    assert.deepEqual(codes(moInternal.warnings), ['GENERATION_INTERFERENCE'])
    assertStoredPart(wsE, moInternal, 'E2', {
      count: 2, process: null, source: null, mode: 'profile', rootStyle: 'fillet', modeSource: 'explicit',
    })
    clearLog()
    const moRackSimp = await run(wsE, 'cad_part', { type: 'rack', mode: 'simplified', params: { module: 2, teeth: 10 } })
    assertHandles(moRackSimp, { geometry: 6, annotations: 3, label: 'E3' })
    assert.equal(moRackSimp.process.value, null); assert.equal(moRackSimp.mode, 'simplified'); assert.equal(moRackSimp.rootStyle, 'none')
    assertStoredPart(wsE, moRackSimp, 'E3', {
      count: 3, process: null, source: null, mode: 'simplified', rootStyle: 'none', modeSource: 'explicit',
    })

    // -- invalid mode-only remember/table reject before worker; state unchanged.
    clearLog()
    const beforeInvalid = stateText(wsE)
    const eRemember = await expectRunError(run(wsE, 'cad_part', { type: 'rack', mode: 'profile', remember: true, params: {} }), 'E-remember')
    assert.equal(eRemember.code, 'INVALID_ARGUMENT'); assert.equal(eRemember.reason, 'REMEMBER_REQUIRES_PROCESS')
    const eTable = await expectRunError(run(wsE, 'cad_part', { type: 'rack', mode: 'profile', params: { table: false } }), 'E-table')
    assert.equal(eTable.code, 'INVALID_ARGUMENT'); assert.equal(eTable.reason, 'TABLE_REQUIRED')
    assert.deepEqual(readLog(), [], 'mode-only invalid calls made zero worker requests')
    assert.equal(stateText(wsE), beforeInvalid)
  })

  await scenario('HOST-D additive/reference table:false：无 TABLE 调用但照常写 parts/paramsHash/record；additive 告警 GEAR_TABLE_OMITTED，reference 无省略告警', async () => {
    const ws = await beginWorkspace('table-omitted')
    const rack = await run(ws, 'cad_part', { type: 'rack', process: 'additive', params: { module: 2, teeth: 10, table: false } })
    assertHandles(rack, { geometry: 2, annotations: 2, label: 'D-add' })
    assert.equal(rack.meta.table, false)
    assert.equal(Object.hasOwn(rack.meta, 'tableHandle'), false)
    assert.equal(Object.hasOwn(rack.meta, 'tablePositionUsed'), false)
    assert.deepEqual(codes(rack.warnings), ['GEAR_TABLE_OMITTED'])
    assert.deepEqual(rack.meta.warningCodes, ['GEAR_TABLE_OMITTED'])
    assert.deepEqual(readLog().map((entry) => entry.op), ['fingerprint', 'query', 'draw'])
    assert.equal(requestsOf('bom_table').length, 0)
    assert.equal(requestsOf('draw')[0].args.entities.length, 4)
    const rackPart = assertStoredPart(ws, rack, 'D-add', {
      count: 1, process: 'additive', source: 'user', mode: 'profile', rootStyle: 'none', modeSource: 'process-default',
    })
    assert.ok(rackPart.annotationHandles.every((h) => /^H2D/.test(h)), 'D-add: stored annotations contain no TABLE handle')
    assert.equal(rack.paramsHash, gearFamilyParamsHash('rack', { module: 2, teeth: 10 }, {
      mode: 'profile', rootStyle: 'none', process: 'additive',
    }), 'D-add: table:false does not change paramsHash')
    clearLog()
    const internal = await run(ws, 'cad_part', { type: 'internalGear', process: 'reference', params: { module: 3, teeth: 40, table: false } })
    assertHandles(internal, { geometry: 5, annotations: 2, label: 'D-ref' })
    assert.equal(internal.meta.table, false)
    assert.equal(Object.hasOwn(internal.meta, 'tableHandle'), false)
    assert.equal(internal.meta.referenceExtras.baseCircleDrawn, true)
    assert.equal(internal.meta.referenceExtras.meshLineDrawn, false)
    assert.deepEqual(codes(internal.warnings), ['GENERATION_INTERFERENCE'])
    assert.equal(codes(internal.warnings).includes('GEAR_TABLE_OMITTED'), false, 'reference table:false is allowed without omission warning')
    assert.deepEqual(readLog().map((entry) => entry.op), ['fingerprint', 'query', 'draw'])
    const refDraw = requestsOf('draw')[0].args.entities
    assert.deepEqual(refDraw.slice(0, 5).map((e) => e.type), ['polyline', 'circle', 'line', 'line', 'circle'])
    near(refDraw[4].radius, 56.381557247154504, 1e-12, 'reference base circle rb'); assert.equal(refDraw[4].layer, 'CENTER'); assert.equal(refDraw[4].linetype, 'CENTER'); assert.equal(refDraw[4].lineweight, 25)
    const internalPart = assertStoredPart(ws, internal, 'D-ref', {
      count: 2, process: 'reference', source: 'user', mode: 'profile', rootStyle: 'fillet', modeSource: 'process-default',
    })
    assert.ok(internalPart.annotationHandles.every((h) => /^H2D/.test(h)), 'D-ref: stored annotations contain no TABLE handle')
    assert.equal(internal.paramsHash, gearFamilyParamsHash('internalGear', { module: 3, teeth: 40 }, {
      mode: 'profile', rootStyle: 'fillet', process: 'reference',
    }), 'D-ref: table:false does not change paramsHash')
  })

  // -------------------------------------------------------------------------
  // E. invalid inputs: zero worker / zero state / zero backup mutations; redraw boundary
  // -------------------------------------------------------------------------
  await scenario('HOST-E 非法输入零副作用：参数/工艺/几何拒绝零 worker；redraw 经只读目标定位后因不存在句柄报 REDRAW_UNAVAILABLE（零写/零记录）', async () => {
    const ws = await beginWorkspace('invalid-zero', { process: 'cutting' })
    const beforeState = stateText(ws)
    const beforeTree = listTree(ws)
    const cases = [
      ['internalGear cutting/profile/trochoid', { type: 'internalGear', process: 'cutting', mode: 'profile', rootStyle: 'trochoid' }, 'INVALID_ARGUMENT', 'ROOT_STYLE_NOT_APPLICABLE'],
      ['internalGear cutting/simplified (incompatible)', { type: 'internalGear', process: 'cutting', mode: 'simplified', rootStyle: 'none' }, 'INVALID_ARGUMENT', 'PROCESS_MODE_INCOMPATIBLE'],
      ['rack assembly/profile (incompatible)', { type: 'rack', process: 'assembly', mode: 'profile', rootStyle: 'none' }, 'INVALID_ARGUMENT', 'PROCESS_MODE_INCOMPATIBLE'],
      ['rack cutting/profile/fillet', { type: 'rack', process: 'cutting', mode: 'profile', rootStyle: 'fillet' }, 'INVALID_ARGUMENT', 'ROOT_STYLE_NOT_APPLICABLE'],
      ['internalGear params.helixAngle=0', { type: 'internalGear', process: 'cutting', params: { helixAngle: 0 } }, 'INVALID_ARGUMENT', 'PARAM_NOT_APPLICABLE'],
      ['internalGear params.hand=null', { type: 'internalGear', process: 'cutting', params: { hand: null } }, 'INVALID_ARGUMENT', 'PARAM_NOT_APPLICABLE'],
      ['rack params.profileShift=0', { type: 'rack', process: 'cutting', params: { profileShift: 0 } }, 'INVALID_ARGUMENT', 'PARAM_NOT_APPLICABLE'],
      ['rack params.mode misplaced', { type: 'rack', process: 'cutting', params: { mode: 'profile' } }, 'INVALID_ARGUMENT', 'UNKNOWN_GEAR_PARAM'],
      ['internalGear params.m unknown', { type: 'internalGear', process: 'cutting', params: { m: 2 } }, 'INVALID_ARGUMENT', 'UNKNOWN_GEAR_PARAM'],
      ['internalGear grade embedded tab', { type: 'internalGear', process: 'cutting', params: { accuracyGrade: '8\tGB/T 10095.1' } }, 'INVALID_ARGUMENT', 'INVALID_ACCURACY_GRADE'],
      ['rack grade embedded newline', { type: 'rack', process: 'cutting', params: { accuracyGrade: '8\nGB/T 10095.1' } }, 'INVALID_ARGUMENT', 'INVALID_ACCURACY_GRADE'],
      ['rack cutting table:false', { type: 'rack', process: 'cutting', params: { table: false } }, 'INVALID_ARGUMENT', 'TABLE_REQUIRED'],
      ['rack mode-only table:false', { type: 'rack', mode: 'profile', params: { table: false } }, 'INVALID_ARGUMENT', 'TABLE_REQUIRED'],
      ['internalGear additive table:false+tablePosition', { type: 'internalGear', process: 'additive', params: { table: false, tablePosition: [1, 2] } }, 'INVALID_ARGUMENT', 'TABLE_DISABLED'],
      ['internalGear cutting fillet infeasible x0.3', { type: 'internalGear', process: 'cutting', params: { module: 2, teeth: 50, profileShift: 0.3 } }, 'INVALID_ARGUMENT', 'ROOT_FILLET_INFEASIBLE'],
      ['rack additive alpha25 tip too thin', { type: 'rack', process: 'additive', params: { module: 2, teeth: 10, pressureAngle: 25 } }, 'INVALID_ARGUMENT', 'TOOTH_TIP_TOO_THIN'],
      ['rack alpha30 range', { type: 'rack', process: 'cutting', params: { pressureAngle: 30 } }, 'INVALID_ARGUMENT', 'INVALID_PRESSURE_ANGLE'],
      ['internalGear alpha45 geometry', { type: 'internalGear', process: 'assembly', mode: 'simplified', params: { pressureAngle: 45 } }, 'INVALID_ARGUMENT', /INTERNAL_TIP_BELOW_BASE|INTERNAL_ROOT_SPACE_CLOSED/],
      ['internalGear z120 P16 budget', { type: 'internalGear', process: 'cutting', params: { module: 2, teeth: 120, pointsPerFlank: 16 } }, 'INVALID_ARGUMENT', 'PROFILE_VERTEX_LIMIT_EXCEEDED'],
      ['defaultProcess+process conflict', { type: 'rack', defaultProcess: true, process: 'cutting', params: {} }, 'INVALID_ARGUMENT', 'CONFLICTING_PROCESS_SIGNAL'],
      ['remember without process (mode-only)', { type: 'rack', mode: 'profile', remember: true, params: {} }, 'INVALID_ARGUMENT', 'REMEMBER_REQUIRES_PROCESS'],
      ['shaft with process', { type: 'shaft', process: 'cutting' }, 'INVALID_ARGUMENT', 'GEAR_ONLY_ARGUMENT'],
    ]
    for (const [label, args, code, reason] of cases) {
      clearLog()
      const err = await expectRunError(run(ws, 'cad_part', args), label)
      assert.equal(err.code, code, `${label}: code ${err.code} / ${err.message}`)
      if (reason instanceof RegExp) assert.match(String(err.reason), reason, `${label}: reason ${err.reason}`)
      else assert.equal(err.reason, reason, `${label}: reason ${err.reason}`)
      assert.deepEqual(readLog(), [], `${label}: zero worker requests`)
      assert.equal(stateText(ws), beforeState, `${label}: state bytes unchanged`)
      assert.deepEqual(listTree(ws), beforeTree, `${label}: workspace tree unchanged`)
    }
    // H3: a syntactically valid redrawHandles passes argument validation and the
    // read-only target/handle lookup, but a non-existent handle still yields
    // REDRAW_UNAVAILABLE before any draw/table/edit/record side effect.
    clearLog()
    const redrawErr = await expectRunError(run(ws, 'cad_part', { type: 'rack', process: 'cutting', redrawHandles: ['a1'], params: {} }), 'typed redraw missing-handle boundary')
    assert.equal(redrawErr.code, 'REDRAW_UNAVAILABLE')
    assert.match(redrawErr.message, /A1/, 'missing handle is named, not guessed')
    assert.doesNotMatch(redrawErr.message, /尚未开放/, 'H3 no longer rejects redraw merely because it is unavailable')
    const redrawLog = readLog()
    assert.deepEqual(redrawLog.map((entry) => entry.op), ['fingerprint', 'query'], 'redraw boundary uses only read-only target qualification + handle lookup')
    assert.equal(requestsOf('query')[0].args.what, 'bbox')
    for (const op of ['draw', 'bom_table', 'edit']) {
      assert.equal(requestsOf(op).length, 0, `redraw boundary made zero ${op} write calls`)
    }
    assert.equal(stateText(ws), beforeState, 'redraw boundary wrote no record/default')
    assert.deepEqual(listTree(ws), beforeTree, 'redraw boundary wrote no files')
    assertNoParts(ws, 'E-redraw')
    // No signal + no task default -> PROCESS_UNSPECIFIED; nothing created at all.
    const wsEmpty = newWorkspaceDir('unspecified-empty')
    clearLog()
    const unspec = await expectRunError(run(wsEmpty, 'cad_part', { type: 'internalGear', params: {} }), 'unspecified empty')
    assert.equal(unspec.code, 'PROCESS_UNSPECIFIED')
    assert.equal(unspec.details.options.length, 5)
    assert.deepEqual(readLog(), [])
    assert.equal(existsSync(cadRoot(wsEmpty)), false, 'no CAD output/state/backup created on PROCESS_UNSPECIFIED')
    const noTaskRemember = await expectRunError(run(wsEmpty, 'cad_part', { type: 'rack', process: 'cutting', remember: true, params: {} }), 'remember without task')
    assert.equal(noTaskRemember.code, 'GEAR_RECORD_TARGET_UNRESOLVED')
    assert.match(noTaskRemember.message, /没有任务状态/)
    assert.match(noTaskRemember.message, /未绘图、未备份、未写记录/)
    assert.deepEqual(readLog(), [], 'remember without a task made zero worker requests')
    assert.equal(existsSync(cadRoot(wsEmpty)), false, 'remember preflight created no output/state/backup')
  })

  // -------------------------------------------------------------------------
  // F. draw/table failures: no ok:true, no default change, precise cleanup
  // -------------------------------------------------------------------------
  await scenario('HOST-F 失败安全：draw 整体/部分失败、bom_table 传输/契约失败均抛错、清理本次句柄、不改任务默认、不写 parts 记录', async () => {
    const ws = await beginWorkspace('failure-cleanup', { process: 'assembly' })
    const args = { type: 'rack', process: 'cutting', remember: true, params: { module: 2, teeth: 10 } }
    const beforeState = stateText(ws)
    const beforeTree = listTree(ws)

    // F1: draw transport failure.
    setFlag(drawModeFile, 'fail'); clearLog()
    const err1 = await expectRunError(run(ws, 'cad_part', args), 'F1 draw fail')
    assert.match(err1.message, /simulated H2 draw failure/)
    assert.equal(requestsOf('draw').length, 1); assert.equal(requestsOf('bom_table').length, 0)
    assert.equal(stateText(ws), beforeState, 'F1 task default unchanged')
    assert.equal(readState(ws).tasks.H2.process.value, 'assembly')
    assertNoParts(ws, 'F1')
    rmSync(drawModeFile, { force: true })

    // F2: draw partial failure -> created handles are cleaned; no table; no commit.
    setFlag(drawModeFile, 'failed'); clearLog()
    const err2 = await expectRunError(run(ws, 'cad_part', args), 'F2 draw partial')
    assert.equal(err2.code, 'GEOMETRY_CREATE_FAILED')
    assert.match(err2.message, /created=3\/4|本次 draw 未完整成功/)
    assert.equal(requestsOf('draw').length, 1); assert.equal(requestsOf('bom_table').length, 0)
    const edits2 = requestsOf('edit')
    assert.equal(edits2.length, 1, 'F2 edited-created handles cleanup once')
    assert.equal(edits2[0].args.action, 'delete')
    assert.equal(edits2[0].args.handles.length, 3, 'F2 deletes exactly the 3 returned handles')
    assert.ok(edits2[0].args.handles.every((h) => /^H2D/.test(h)))
    assert.equal(Object.hasOwn(edits2[0].args, 'backupDir'), false, 'cleanup edit never backs up')
    assert.equal(stateText(ws), beforeState, 'F2 task default unchanged')
    assertNoParts(ws, 'F2')
    rmSync(drawModeFile, { force: true })

    // F3: bom_table transport error that echoes the created TABLE handle.
    setFlag(tableModeFile, 'fail-handle'); clearLog()
    const err3 = await expectRunError(run(ws, 'cad_part', args), 'F3 table fail-with-handle')
    assert.match(err3.message, /simulated H2 table failure/)
    assert.match(err3.message, /TABLE_RESIDUE_COMPENSATED/)
    assert.match(err3.message, /H2TBAD/)
    assert.equal(requestsOf('draw').length, 1); assert.equal(requestsOf('bom_table').length, 1)
    const edits3 = requestsOf('edit')
    assert.equal(edits3.length, 1)
    assert.equal(edits3[0].args.handles.length, 5, 'cleanup includes 4 draw handles + parsed H2TBAD')
    assert.ok(edits3[0].args.handles.includes('H2TBAD'))
    assert.equal(stateText(ws), beforeState, 'F3 task default unchanged')
    assertNoParts(ws, 'F3')
    rmSync(tableModeFile, { force: true })

    // F4: bom_table returns ok:true but incomplete contract (cellsWritten mismatch).
    setFlag(tableModeFile, 'incomplete'); clearLog()
    const err4 = await expectRunError(run(ws, 'cad_part', args), 'F4 table incomplete')
    assert.equal(err4.code, 'TABLE_CREATE_FAILED')
    assert.match(err4.message, /参数表写入回读不完整/)
    assert.equal(requestsOf('draw').length, 1); assert.equal(requestsOf('bom_table').length, 1)
    const edits4 = requestsOf('edit')
    assert.equal(edits4.length, 1)
    assert.equal(edits4[0].args.handles.length, 5, '4 draw handles + written table handle')
    assert.ok(edits4[0].args.handles.some((h) => /^H2TBI/.test(h)))
    assert.equal(stateText(ws), beforeState, 'F4 task default unchanged')
    assertNoParts(ws, 'F4')
    rmSync(tableModeFile, { force: true })

    // F5: bom_table transport error WITHOUT a handle -> known draw handles are cleaned; no blind guesses.
    setFlag(tableModeFile, 'fail-nohandle'); clearLog()
    const err5 = await expectRunError(run(ws, 'cad_part', args), 'F5 table fail-no-handle')
    assert.match(err5.message, /simulated H2 table failure without handle/)
    assert.equal(requestsOf('draw').length, 1); assert.equal(requestsOf('bom_table').length, 1)
    const edits5 = requestsOf('edit')
    assert.equal(edits5.length, 1)
    assert.equal(edits5[0].args.handles.length, 4, 'known draw handles only; table handle unknown')
    assert.ok(edits5[0].args.handles.every((h) => /^H2D/.test(h)))
    assert.match(err5.message, /RESIDUAL_POSSIBLE/, 'unknown table residue disclosed, not silently ignored')
    assert.equal(stateText(ws), beforeState)
    assertNoParts(ws, 'F5')
    rmSync(tableModeFile, { force: true })

    // F6: bom_table returns ok:true but empty handle -> contract failure + known-handle cleanup + residual disclosure.
    setFlag(tableModeFile, 'nohandle'); clearLog()
    const err6 = await expectRunError(run(ws, 'cad_part', args), 'F6 table contract no-handle')
    assert.equal(err6.code, 'TABLE_CREATE_FAILED')
    assert.match(err6.message, /无法通过 edit 清理该表/)
    assert.equal(requestsOf('draw').length, 1); assert.equal(requestsOf('bom_table').length, 1)
    const edits6 = requestsOf('edit')
    assert.equal(edits6.length, 1)
    assert.equal(edits6[0].args.handles.length, 4)
    assert.equal(stateText(ws), beforeState)
    assertNoParts(ws, 'F6')
    rmSync(tableModeFile, { force: true })
  })

  // -------------------------------------------------------------------------
  // G. A3 frame risk + automatic tablePosition after placed bbox/transform
  // -------------------------------------------------------------------------
  await scenario('HOST-G TABLE_OUT_OF_FRAME_RISK 与放置后自动表位：标准 A3 框下查询表 bbox 并追加告警；插入点=放置后几何 bbox 右上+5mm', async () => {
    const ws = await beginWorkspace('frame-risk', { process: 'cutting' })
    setFlag(frameModeFile, 'on')
    clearLog()
    const r = await run(ws, 'cad_part', {
      type: 'rack', process: 'cutting', position: [100, 50], rotation: 30, scale: 2,
      params: { module: 2, teeth: 10 },
    })
    assertHandles(r, { geometry: 2, annotations: 3, label: 'G' })
    assert.equal(r.process.value, 'cutting'); assert.equal(r.rootStyle, 'none')
    assert.deepEqual(codes(r.warnings), ['TABLE_OUT_OF_FRAME_RISK'])
    assert.deepEqual(r.meta.warningCodes, ['TABLE_OUT_OF_FRAME_RISK'])
    assert.match(r.warnings[0], /A3|标题栏|压框|越过内框/)
    const log = readLog()
    assert.deepEqual(log.map((entry) => entry.op), ['fingerprint', 'query', 'draw', 'bom_table', 'query'], 'only frame-present path adds post-table bbox query')
    const drawReq = log.find((entry) => entry.op === 'draw')
    const tableReq = log.find((entry) => entry.op === 'bom_table')
    const placedBox = bounds(drawReq.args.entities.slice(0, 2))
    near(tableReq.args.insertion[0], placedBox.maxX + 5, 1e-9, 'auto x after transform')
    near(tableReq.args.insertion[1], placedBox.maxY, 1e-9, 'auto y after transform')
    near(r.meta.tablePositionUsed[0], placedBox.maxX + 5, 1e-9)
    near(r.meta.tablePositionUsed[1], placedBox.maxY, 1e-9)
    const bboxQuery = log[4]
    assert.deepEqual(bboxQuery.args.handles, [r.meta.tableHandle])
    assertStoredPart(ws, r, 'G', {
      count: 1, process: 'cutting', source: 'user', mode: 'profile', rootStyle: 'none', modeSource: 'process-default',
    })
    rmSync(frameModeFile, { force: true })
  })

  // -------------------------------------------------------------------------
  // H. workspace-state pure helper: rememberTaskProcess rules / atomic failure
  // -------------------------------------------------------------------------
  await scenario('HOST-H rememberTaskProcess 纯 helper：较新者胜出、同一锁事务、缺任务/非法 remember 不写状态', async () => {
    const ws = newWorkspaceDir('remember-helper')
    const ensured = internals.ensureTask(ws, 'H', { process: 'assembly', now: '2026-12-17T00:00:00.000Z' })
    const root = ensured.root
    const ok = internals.rememberTaskProcess(root, { task: 'H', remember: { value: 'cutting', source: 'user' }, now: '2026-12-17T01:00:00.000Z' })
    assert.equal(ok.process.value, 'cutting'); assert.equal(ok.process.source, 'user'); assert.equal(ok.process.setAt, '2026-12-17T01:00:00.000Z')
    const after = JSON.parse(readFileSync(path.join(root, '.dsh-cad-workspace.json'), 'utf8'))
    assert.equal(after.tasks.H.process.value, 'cutting'); assert.equal(after.tasks.H.process.source, 'user')
    assert.equal(after.tasks.H.process.setAt, '2026-12-17T01:00:00.000Z')
    assert.equal(existsSync(path.join(root, 'workspace.lock')), false)
    // older incoming loses to a newer stored default (monotonic remember).
    const old = internals.rememberTaskProcess(root, { task: 'H', remember: { value: 'additive', source: 'user' }, now: '2026-12-17T00:00:00.000Z' })
    assert.equal(old.process.value, 'cutting', 'older incoming does not overwrite newer remembered default')
    const afterOld = JSON.parse(readFileSync(path.join(root, '.dsh-cad-workspace.json'), 'utf8'))
    assert.equal(afterOld.tasks.H.process.value, 'cutting')
    // missing task / invalid remember: no bytes changed, no lock/temp leftovers.
    const stable = readFileSync(path.join(root, '.dsh-cad-workspace.json'), 'utf8')
    assert.throws(() => internals.rememberTaskProcess(root, { task: 'NO-SUCH', remember: { value: 'cutting', source: 'user' } }), /任务不存在|UNKNOWN_TASK/)
    assert.throws(() => internals.rememberTaskProcess(root, { task: 'H', remember: { value: 'laser', source: 'user' } }), /INVALID_REMEMBER_DEFAULT|五族/)
    assert.throws(() => internals.rememberTaskProcess(root, { task: 'H', remember: { value: 'cutting', source: 'other' } }), /INVALID_REMEMBER_DEFAULT/)
    assert.equal(readFileSync(path.join(root, '.dsh-cad-workspace.json'), 'utf8'), stable)
    assert.equal(existsSync(path.join(root, 'workspace.lock')), false)
    assert.equal(ensured.task, 'H')
    assert.equal(existsSync(path.join(root, 'H', 'workspace.lock')), false)
  })

  // -------------------------------------------------------------------------
  // I. remember commit failure after draw+table: cleanup created handles, no default change
  // -------------------------------------------------------------------------
  await scenario('HOST-I remember 提交失败（workspace.lock 占用）：draw+TABLE 已成功仍抛错并清理全部本次句柄，不改任务默认、不写 parts 记录', async () => {
    const ws = await beginWorkspace('remember-commit-failure', { process: 'assembly' })
    const beforeState = stateText(ws)
    clearLog()
    const seed = internals.acquireWorkspaceLock(cadRoot(ws), { retries: 0, retryMs: 1 })
    assert.ok(seed, 'seed workspace lock acquired')
    let err
    try {
      err = await expectRunError(run(ws, 'cad_part', {
        type: 'rack', process: 'cutting', remember: true, params: { module: 2, teeth: 10 },
      }), 'remember commit failure')
    } finally {
      internals.releaseWorkspaceLock(seed)
    }
    assert.equal(err.code, 'WORKSPACE_STATE_BUSY', `expected busy code, got ${err.code}: ${err.message}`)
    assert.match(err.message, /workspace\.lock|占用|重试/)
    const log = readLog()
    assert.deepEqual(log.map((entry) => entry.op), ['fingerprint', 'query', 'draw', 'bom_table', 'edit'])
    const edit = log[4]
    assert.equal(edit.args.action, 'delete')
    assert.equal(edit.args.handles.length, 5, 'all 5 handles (2 geometry + 2 TEXT + 1 TABLE) cleaned after remember failure')
    assert.ok(edit.args.handles.some((h) => /^H2T/.test(h)), 'TABLE handle included in cleanup')
    assert.equal(Object.hasOwn(edit.args, 'backupDir'), false)
    assert.equal(stateText(ws), beforeState, 'task default bytes unchanged on commit failure')
    assert.equal(readState(ws).tasks.H2.process.value, 'assembly')
    assertNoParts(ws, 'I')
    assert.equal(existsSync(path.join(cadRoot(ws), 'workspace.lock')), false, 'probe lock released')
  })

  console.log(`\nH2→H3 HOST: ${passed}/${passed + failed} passed, ${failed} failed`)
} catch (error) {
  failed += 1
  console.error(`unexpected H2→H3 host suite error: ${error?.stack ?? error}`)
} finally {
  process.chdir(originalCwd)
  try { internals?.stopDaemon() } catch { /* best effort */ }
  await new Promise((resolve) => setTimeout(resolve, 350))
  for (const key of TOUCHED_ENV) {
    if (originalEnv[key] === undefined) delete process.env[key]
    else process.env[key] = originalEnv[key]
  }
  for (const dir of scenarioDirs) {
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 }) } catch { /* best effort */ }
  }
  try { rmSync(tempDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 }) } catch { /* best effort */ }
}

if (failed > 0) process.exit(1)
process.exit(0)
