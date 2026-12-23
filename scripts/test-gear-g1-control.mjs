#!/usr/bin/env node
/**
 * v0.49.0 G1 offline control-plane integration (fake PowerShell worker, no CAD).
 *
 * Covers the host wiring of:
 *  - F-01 defaultProcess + remember / PROCESS_UNSPECIFIED payload
 *  - F-02 mode-only / task-default non-inheritance / remember rejection
 *  - F-03 full 30-cell shell matrix through cad_part (in addition to the pure suite)
 *  - H4 retired-env reverse assertions + explicit-signal precedence + G1 redraw rejection
 *  - F-12 request bounds, cad_workspace process/processNote, status echo
 *  - G-C01 real two-process cad_workspace begin concurrency, G-C03 cross-window default change,
 *    G-C04 deleted state, G-C05 corrupt state refusal
 *
 * G3 upgraded this suite to the new cad_part contract while keeping every G1
 * control-plane assertion (signal resolution, 30-cell matrix, inheritance /
 * cross-window, remember atomicity, retired-env gate and state semantics):
 *  - the new path needs a saved deliverable in the current task and a fake
 *    worker that answers fingerprint / bom_table / edit as well as draw;
 *  - successful new-path calls now really append a parts[] record (and may
 *    commit remember in the same transaction), so old "state bytes unchanged /
 *    no drawings" expectations for SUCCESS are asserted as real records;
 *  - read-only / rejected / failed calls still assert bytes unchanged.
 * G4 redraw/REPLACES and G4.5 read-side remain out of scope.
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

let passed = 0
const failures = []
function check(label, actual, expected) {
  const ok = Object.is(actual, expected)
  if (ok) passed += 1
  else { failures.push(label); console.log(`FAIL - ${label} (expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)})`) }
  if (ok && process.env.DSH_G1_VERBOSE === '1') console.log(`ok - ${label}`)
}
function checkTrue(label, value) { check(label, Boolean(value), true) }
function checkJson(label, actual, expected) { check(label, JSON.stringify(actual), JSON.stringify(expected)) }
async function expectError(label, fn, code, reason) {
  let caught = null
  try { await fn() } catch (error) { caught = error }
  check(`${label}: rejected with error`, Boolean(caught), true)
  if (!caught) return null
  check(`${label}: error.code`, caught.code, code)
  if (reason !== undefined) check(`${label}: error.reason`, caught.reason, reason)
  return caught
}

if (process.platform !== 'win32') {
  console.log('SKIP - G1 host integration requires Windows PowerShell')
  process.exit(0)
}

const root = path.resolve(import.meta.dirname, '..')
const temp = mkdtempSync(path.join(os.tmpdir(), 'dsh-g1-control-'))
const fakeWorker = path.join(temp, 'g1-fake-worker.ps1')
const logPath = path.join(temp, 'requests.ndjson')
const failDrawMarker = path.join(temp, 'fail-draw.flag')
const partialDrawMarker = path.join(temp, 'partial-draw.flag')
const targetPathFile = path.join(temp, 'target-path.txt')

writeFileSync(fakeWorker, String.raw`param([switch]$Server, [string]$RequestFile)
$ErrorActionPreference = 'Stop'
$utf8 = New-Object System.Text.UTF8Encoding($false)
function Write-Out([object]$payload) {
  $json = $payload | ConvertTo-Json -Compress -Depth 12
  $bytes = $utf8.GetBytes($json + [string][char]10)
  $stream = [Console]::OpenStandardOutput()
  $stream.Write($bytes, 0, $bytes.Length)
  $stream.Flush()
}
function Handle-Request($req) {
  $op = [string]$req.op
  $a = $req.args
  if ($null -eq $a) { $a = [pscustomobject]@{} }
$log = [string]$env:DSH_FAKE_G1_LOG
$targetFile = [string]$env:DSH_FAKE_G1_TARGET_FILE
$script:drawSeq = 0
$script:tableSeq = 0
  if ($log) { [System.IO.File]::AppendAllText($log, (($req | ConvertTo-Json -Compress -Depth 10) + [string][char]10), $utf8) }
  $data = [ordered]@{ op = $op }
  if ($op -eq 'draw') {
    $failMarker = [string]$env:DSH_FAKE_G1_FAIL_DRAW
    if ($failMarker -and [System.IO.File]::Exists($failMarker)) { return [ordered]@{ ok = $false; error = 'simulated G1 draw failure' } }
    $entityCount = @($a.entities).Count
    $script:drawSeq = [int]$script:drawSeq + 1
    $items = @()
    $failed = @()
    $partialMarker = [string]$env:DSH_FAKE_G1_PARTIAL_DRAW
    if ($partialMarker -and [System.IO.File]::Exists($partialMarker)) {
      for ($i = 0; $i -lt [Math]::Max(0, $entityCount - 1); $i++) {
        $items += [ordered]@{ handle = ('G1D{0}H{1}' -f $script:drawSeq, $i); index = $i }
      }
      $failed = @([ordered]@{ index = [Math]::Max(0, $entityCount - 1); error = 'simulated partial entity failure' })
    } else {
      for ($i = 0; $i -lt $entityCount; $i++) {
        $items += [ordered]@{ handle = ('G1D{0}H{1}' -f $script:drawSeq, $i); index = $i }
      }
    }
    $data.created = $items
    $data.failed = $failed
    $data.action = 'draw'
    $data.count = $entityCount
    $data.backup = $null
  } elseif ($op -eq 'fingerprint') {
    $target = ''
    if ($targetFile -and [System.IO.File]::Exists($targetFile)) { $target = ([System.IO.File]::ReadAllText($targetFile, $utf8)).Trim() }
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
    $data.handle = ('G1T{0}' -f $script:tableSeq)
    $data.rows = $rowCount
    $data.columns = $cols
    $data.rowsCompleted = $rowCount
    $data.cellsWritten = $rowCount * $cols
    $data.layer = 'TEXT'
    $data.insertion = @($a.insertion)
    $data.backup = $null
  } elseif ($op -eq 'query') {
    # G4.3 round 2: this stateful-less fake has no entity store, so the read-only
    # Model handle snapshot (what=entities) is an empty complete list and the
    # redraw bbox fallback reports every requested handle missing.
    $what = ([string]$a.what).Trim().ToLowerInvariant()
    if ($what -eq 'entities') {
      $data.entities = @()
      $data.returned = 0
      $data.total = 0
      $data.offset = 0
      $data.truncated = $false
    } elseif ($what -eq 'bbox') {
      $missing = @()
      foreach ($h in @($a.handles)) {
        $text = ([string]$h).Trim()
        if ($text) { $missing += $text.ToUpperInvariant() }
      }
      $data.bboxes = @()
      $data.missing = @($missing)
      $data.count = 0
    } else {
      return [ordered]@{ ok = $false; error = ('unsupported fake G1 control query: ' + $what) }
    }
  } elseif ($op -eq 'edit') {
    $handles = @($a.handles)
    $data.action = [string]$a.action
    $data.matched = $handles.Count
    $data.okCount = $handles.Count
    $data.failedCount = 0
    $data.results = @()
    $data.backup = $null
  } elseif ($op -eq 'status') {
    $docPath = ''
    if ($targetFile -and [System.IO.File]::Exists($targetFile)) { $docPath = ([System.IO.File]::ReadAllText($targetFile, $utf8)).Trim() }
    $data.connected = $true
    $data.document = [ordered]@{ name = 'g1-control.dwg'; saved = $true; path = $docPath }
  } elseif ($op -eq 'template_dir') {
    $data.source = 'none'; $data.paths = @(); $data.primary = ''
  } elseif ($op -eq 'ping') {
    $data.pong = $true; $data.document = ''
  }
  if ($a.drawing) { $data.routedTo = [string]$a.drawing; $data.activeDrawing = 'test.dwg' }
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
`, 'ascii')

process.env.DSH_AUTO_CAD_WORKER = fakeWorker
process.env.DSH_FAKE_G1_LOG = logPath
process.env.DSH_FAKE_G1_FAIL_DRAW = failDrawMarker
process.env.DSH_FAKE_G1_PARTIAL_DRAW = partialDrawMarker
process.env.DSH_FAKE_G1_TARGET_FILE = targetPathFile
process.env.DSH_AUTO_CAD_NO_PWSH7_NOTICE = '1'
delete process.env.DSH_AUTO_CAD_NO_DAEMON
delete process.env.DSH_AUTO_CAD_NO_BACKUP

const { __test } = await import(pathToFileURL(path.join(root, 'index.js')).href)
const statePath = ws => path.join(ws, 'CAD输出', '.dsh-cad-workspace.json')
const stateOf = ws => JSON.parse(readFileSync(statePath(ws), 'utf8'))
const exec = { signal: undefined, workspaceDir: null }
const run = (name, args) => __test.runTool(__test.findTool(name), args, exec)
function freshWorkspace(tag) {
  const ws = mkdtempSync(path.join(temp, `${tag}-`))
  exec.workspaceDir = ws
  return ws
}
function clearLog() { rmSync(logPath, { force: true }) }
function setTargetMarker(targetPath) {
  if (targetPath) writeFileSync(targetPathFile, targetPath, 'utf8')
  else rmSync(targetPathFile, { force: true })
}
/** G3 record target: the current task must own a real saved deliverable in 交付/. */
function prepareTarget(ws, file = 'g1-control.dwg') {
  const state = stateOf(ws)
  const task = state.current
  const deliver = path.join(ws, 'CAD输出', task, '交付')
  mkdirSync(deliver, { recursive: true })
  const target = path.join(deliver, file)
  if (!existsSync(target)) writeFileSync(target, 'fake g1 dwg payload', 'utf8')
  setTargetMarker(target)
  return { task, target, key: `交付/${file}` }
}
function drawingEntry(ws, task, key) {
  return stateOf(ws)?.tasks?.[task]?.drawings?.[key]
}
function partsOf(ws, task, key) {
  return drawingEntry(ws, task, key)?.parts ?? []
}
function logRows() {
  if (!existsSync(logPath)) return []
  return readFileSync(logPath, 'utf8').split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line))
}
const draws = () => logRows().filter(row => row.op === 'draw')
function codes(result) { return Array.isArray(result?.meta?.warningCodes) ? result.meta.warningCodes : [] }
function taskEntry(ws) {
  const state = stateOf(ws)
  return { state, task: state.tasks[state.current] }
}
function makePart(id, overrides = {}) {
  return {
    id,
    type: 'gear',
    handles: ['2A1', '2A2'],
    annotationHandles: ['2B1'],
    paramsHash: 'a'.repeat(64),
    process: 'cutting',
    source: 'user',
    mode: 'profile',
    rootStyle: 'fillet',
    modeSource: 'process-default',
    at: '2026-12-16T04:05:00.000Z',
    ...overrides,
  }
}

try {
  // -------------------------------------------------------- schema + argument preflight
  {
    const tools = __test.toolList()
    const schemas = __test.toolSchemas()
    const desc = tools.reduce((sum, tool) => sum + tool.description.length, 0)
    const schemaChars = tools.reduce((sum, tool) => sum + tool.schemaChars, 0)
    check('G1 catalog: 40 tools', tools.length, 40)
    check('P5 catalog: description chars = 3605', desc, 3605)
    check('P5 catalog: schema chars = 29793', schemaChars, 29793)
    check('P5 catalog: tool face = 33398 <= 33500', desc + schemaChars, 33398)
    check('G1 catalog: core tools = 18', __test.coreToolNames().length, 18)
    check('G1 catalog: routes = 16', __test.panelRoutePaths().length, 16)
    check('G1 catalog: cad_part new params', Object.keys(schemas.cad_part.properties).slice(-6).join(','), 'process,mode,rootStyle,remember,defaultProcess,redrawHandles')
    check('G1 catalog: redrawHandles bounds', `${schemas.cad_part.properties.redrawHandles.minItems}/${schemas.cad_part.properties.redrawHandles.maxItems}`, '1/500')
    check('G1 catalog: cad_workspace new params', Object.keys(schemas.cad_workspace.properties).slice(-2).join(','), 'process,processNote')
    checkTrue('G1 catalog: cad_status advertises process/gear count',
      __test.findTool('cad_status').description.includes('任务工艺默认') && __test.findTool('cad_status').description.includes('齿轮图数'))
    check('G1 catalog: cad_part exact description', __test.findTool('cad_part').description,
      '参数化零件（GB）：gear/internalGear/rack、shaft、bolt/nut/washer/key/pin、bearing、spring；齿轮族须给 process/mode 或经同意的 defaultProcess；params 按类型。')
    check('G1 catalog: cad_workspace exact description', __test.findTool('cad_workspace').description,
      '管理输出目录：begin 新建/切换任务（交付/ 与 中间/，可带 process/processNote），current/list/forget；相对路径落任务目录，根目录可用 DSH_AUTO_CAD_OUTPUT_DIR 改。')
  }
  {
    const ws = freshWorkspace('validate')
    clearLog()
    const cases = [
      ['invalid process auto', { type: 'gear', process: 'auto', params: {} }, 'INVALID_PROCESS', /machining.*cutting.*additive.*assembly.*reference/],
      ['null process', { type: 'gear', process: null, params: {} }, 'INVALID_PROCESS', /五个/],
      ['invalid mode', { type: 'gear', mode: 'auto', params: {} }, 'INVALID_MODE', /simplified|profile/],
      ['invalid rootStyle', { type: 'gear', rootStyle: 'auto', params: {} }, 'INVALID_ROOT_STYLE', /none|fillet|trochoid/],
      ['shaft with process', { type: 'shaft', process: 'machining' }, 'GEAR_ONLY_ARGUMENT', /gear/],
      ['shaft with remember false', { type: 'shaft', remember: false }, 'GEAR_ONLY_ARGUMENT', /remember/],
      ['params process misplaced', { type: 'gear', process: 'machining', params: { process: 'machining' } }, 'UNKNOWN_GEAR_PARAM', /顶层/],
      ['unknown param', { type: 'gear', process: 'machining', params: { m: 2 } }, 'UNKNOWN_GEAR_PARAM', /module/],
      ['module zero', { type: 'gear', process: 'machining', params: { module: 0 } }, 'INVALID_MODULE', /module/],
      ['module string', { type: 'gear', process: 'machining', params: { module: '2' } }, 'INVALID_MODULE', /module/],
      ['teeth 5', { type: 'gear', process: 'machining', params: { teeth: 5 } }, 'INVALID_TEETH', /teeth/],
      ['teeth 121', { type: 'gear', process: 'machining', params: { teeth: 121 } }, 'INVALID_TEETH', /teeth/],
      ['helical missing hand', { type: 'gear', process: 'cutting', params: { helixAngle: 15 } }, 'HAND_REQUIRED', /hand/],
      ['straight with hand', { type: 'gear', process: 'machining', params: { hand: 'right' } }, 'HAND_WITH_ZERO_HELIX', /hand/],
      ['negative helix', { type: 'gear', process: 'cutting', params: { helixAngle: -1, hand: 'left' } }, 'INVALID_HELIX_ANGLE', /helixAngle/],
      ['bad accuracy', { type: 'gear', process: 'machining', params: { accuracyGrade: '13' } }, 'INVALID_ACCURACY_GRADE', /accuracyGrade/],
      ['machining table false', { type: 'gear', process: 'machining', params: { table: false } }, 'TABLE_REQUIRED', /table/],
      ['assembly table disabled position', { type: 'gear', process: 'assembly', params: { table: false, tablePosition: [0, 0] } }, 'TABLE_DISABLED', /tablePosition/],
      ['mode-only remember', { type: 'gear', mode: 'profile', remember: true, params: {} }, 'REMEMBER_REQUIRES_PROCESS', /remember/],
      ['redraw empty', { type: 'gear', process: 'machining', redrawHandles: [], params: {} }, 'INVALID_REDRAW_HANDLES', /redrawHandles/],
      ['redraw non-string', { type: 'gear', process: 'machining', redrawHandles: [2], params: {} }, 'INVALID_REDRAW_HANDLES', /redrawHandles/],
    ]
    for (const [label, args, reason, pattern] of cases) {
      const beforeDraws = draws().length
      const error = await expectError(`G1 preflight ${label}`, () => run('cad_part', args), 'INVALID_ARGUMENT', reason)
      if (error) checkTrue(`G1 preflight ${label}: message pattern`, pattern.test(error.message))
      check(`G1 preflight ${label}: zero draw`, draws().length, beforeDraws)
    }
    check('G1 preflight: no state file or backup/task created', existsSync(path.join(ws, 'CAD输出')), false)
    clearLog()
    for (const [label, args, reason, pattern] of [
      ['workspace invalid process', { action: 'begin', task: 'T', process: 'auto' }, 'INVALID_PROCESS', /machining.*cutting.*additive.*assembly.*reference/],
      ['workspace note without process', { action: 'begin', task: 'T', processNote: '切割' }, 'PROCESS_NOTE_REQUIRES_PROCESS', /processNote/],
      ['workspace process on list', { action: 'list', process: 'cutting' }, 'PROCESS_ONLY_BEGIN', /begin/],
      ['workspace note without begin process', { action: 'current', processNote: '切割' }, 'PROCESS_NOTE_REQUIRES_PROCESS', /processNote/],
      ['workspace blank note', { action: 'begin', task: 'T', process: 'cutting', processNote: '   ' }, 'INVALID_PROCESS_NOTE', /processNote/],
      ['workspace long note', { action: 'begin', task: 'T', process: 'cutting', processNote: 'x'.repeat(201) }, 'INVALID_PROCESS_NOTE', /processNote/],
    ]) {
      const error = await expectError(`G1 preflight ${label}`, () => run('cad_workspace', args), 'INVALID_ARGUMENT', reason)
      if (error) checkTrue(`G1 preflight ${label}: message pattern`, pattern.test(error.message))
    }
    check('G1 preflight cad_workspace: zero state write', existsSync(path.join(ws, 'CAD输出')), false)
  }

  // -------------------------------------------------------- F-01 defaultProcess / payload
  {
    const ws = freshWorkspace('f01')
    clearLog()
    const error = await expectError('AC-F01-1 missing process', () => run('cad_part', { type: 'gear', params: { module: 2, teeth: 20 } }), 'PROCESS_UNSPECIFIED')
    const payload = error?.details
    checkTrue('AC-F01-1: payload options length 5', Array.isArray(payload?.options) && payload.options.length === 5)
    check('AC-F01-1: payload option family order', (payload?.options ?? []).map(option => option.process).join(','), 'machining,cutting,additive,assembly,reference')
    checkTrue('AC-F01-1: each option states label/mode/rootStyle/effect',
      (payload?.options ?? []).every(option => option.label && option.mode && option.rootStyle && typeof option.effect === 'string' && option.effect.length > 5))
    checkTrue('AC-F01-1: fallback only after explicit consent and defaultProcess:true',
      typeof payload?.fallback === 'string' && payload.fallback.includes('defaultProcess:true') && payload.fallback.includes('明确同意') && payload.fallback.includes('machining') && payload.fallback.includes('simplified'))
    checkTrue('AC-F01-1: nextStep tells the model to ask first', typeof payload?.nextStep === 'string' && payload.nextStep.includes('五') && payload.nextStep.includes('不绘图'))
    check('AC-F01-1: message = prefix + payload JSON', error?.message, `[PROCESS_UNSPECIFIED] ${JSON.stringify(payload)}`)
    check('AC-F01-1: zero draw calls', draws().length, 0)
    check('AC-F01-1: zero state/record writes', existsSync(path.join(ws, 'CAD输出')), false)
    check('AC-F01-1: no parts record', JSON.stringify(payload ?? {}).includes('parts'), false)

    const beginFallback = await run('cad_workspace', { action: 'begin', task: 'T-F01' })
    check('AC-F01-2: setup task T-F01 created', beginFallback.created, true)
    const targetF01 = prepareTarget(ws)
    clearLog()
    const fallback = await run('cad_part', { type: 'gear', defaultProcess: true, params: { module: 2, teeth: 20 } })
    check('AC-F01-2: defaultProcess resolves machining', fallback.process.value, 'machining')
    check('AC-F01-2: source default', fallback.process.source, 'default')
    check('AC-F01-2: mode simplified', fallback.process.mode, 'simplified')
    check('AC-F01-2: rootStyle none', fallback.process.rootStyle, 'none')
    check('AC-F01-2: inherited false', fallback.process.inherited, false)
    check('AC-F01-2: modeSource process-default', fallback.process.modeSource, 'process-default')
    checkTrue('AC-F01-2: warnings include PROCESS_DEFAULT_USED', (fallback.warnings ?? []).some(w => w.startsWith('[PROCESS_DEFAULT_USED] ')))
    checkTrue('AC-F01-2: meta.warningCodes include PROCESS_DEFAULT_USED', codes(fallback).includes('PROCESS_DEFAULT_USED'))
    check('AC-F01-2: top-level mode/rootStyle echo', `${fallback.mode}/${fallback.rootStyle}`, 'simplified/none')
    // G3 replaced the G1 transition shape: no stageNotice/geometryPending/stage/
    // geometryBuilder; the new path reports table/warning facts and real records.
    check('G3: no stageNotice field on new-path result', fallback != null && Object.hasOwn(fallback, 'stageNotice'), false)
    check('G3: no geometryPending meta on new-path result', fallback.meta != null && Object.hasOwn(fallback.meta, 'geometryPending'), false)
    check('G3: no stage meta on new-path result', fallback.meta != null && Object.hasOwn(fallback.meta, 'stage'), false)
    check('G3: no geometryBuilder meta on new-path result', fallback.meta != null && Object.hasOwn(fallback.meta, 'geometryBuilder'), false)
    check('G3: new path carries meta.tableHandle from bom_table', /^G1T\d+$/.test(fallback.meta?.tableHandle ?? ''), true)
    checkJson('G3: defaultProcess warnings are PROCESS_DEFAULT_USED then ACCURACY_GRADE_MISSING', codes(fallback), ['PROCESS_DEFAULT_USED', 'ACCURACY_GRADE_MISSING'])
    check('G3: entities equals handles length (includes table handle)', fallback.entities, fallback.handles?.length)
    check('G3: draw request excludes the native TABLE (entities - 1)', draws()[0]?.args?.entities?.length, fallback.entities - 1)
    check('G3: draw request = geometry + non-table annotations', draws()[0]?.args?.entities?.length, fallback.geometryHandles?.length + fallback.annotationHandles?.length - 1)
    const fallbackState = taskEntry(ws)
    check('AC-F01-2: defaultProcess without remember does not write task default', fallbackState.task.process, undefined)
    const fallbackParts = partsOf(ws, targetF01.task, targetF01.key)
    check('AC-F01-2: G3 success writes exactly one parts record', fallbackParts.length, 1)
    check('AC-F01-2: recorded part id matches return partId', fallbackParts[0]?.id, fallback.partId)
    check('AC-F01-2: recorded part process machining', fallbackParts[0]?.process, 'machining')
    check('AC-F01-2: recorded part source default', fallbackParts[0]?.source, 'default')
    check('AC-F01-2: recorded part mode/rootStyle simplified/none', `${fallbackParts[0]?.mode}/${fallbackParts[0]?.rootStyle}`, 'simplified/none')
    checkJson('AC-F01-2: recorded geometry handles match return', fallbackParts[0]?.handles, fallback.geometryHandles)
    check('AC-F01-2: record points at 交付/ POSIX key', fallback.record?.key, targetF01.key)
    check('AC-F01-2: result recorded true', fallback.recorded, true)

    clearLog()
    const beforeConflict = readFileSync(statePath(ws), 'utf8')
    for (const extra of [{ process: 'machining' }, { mode: 'profile' }, { rootStyle: 'none' }]) {
      await expectError(`AC-F01-3 defaultProcess conflicting ${Object.keys(extra)[0]}`,
        () => run('cad_part', { type: 'gear', defaultProcess: true, ...extra, params: { module: 2, teeth: 20 } }),
        'INVALID_ARGUMENT', 'CONFLICTING_PROCESS_SIGNAL')
    }
    check('AC-F01-3: conflict makes zero draw', draws().length, 0)
    check('AC-F01-3: conflict leaves state bytes unchanged', readFileSync(statePath(ws), 'utf8'), beforeConflict)

    const ws2 = freshWorkspace('f01-remember')
    const beginRemember = await run('cad_workspace', { action: 'begin', task: 'T-F01-REM' })
    check('AC-F01-4: setup task T-F01-REM created', beginRemember.created, true)
    const targetRemember = prepareTarget(ws2)
    clearLog()
    const remembered = await run('cad_part', { type: 'gear', defaultProcess: true, remember: true, params: { module: 2, teeth: 20 } })
    check('AC-F01-4: return still says explicit default source/inherited false', `${remembered.process.source}/${remembered.process.inherited}`, 'default/false')
    const first = taskEntry(ws2)
    check('AC-F01-4: task default value machining', first.task.process.value, 'machining')
    check('AC-F01-4: task default stored source default', first.task.process.source, 'default')
    checkTrue('AC-F01-4: task default has ISO setAt', typeof first.task.process.setAt === 'string' && first.task.process.setAt.endsWith('Z'))
    const rememberedParts = partsOf(ws2, targetRemember.task, targetRemember.key)
    check('AC-F01-4: remember success also writes a parts record', rememberedParts.length, 1)
    check('AC-F01-4: remembered part carries source default', rememberedParts[0]?.source, 'default')
    check('AC-F01-4: task.process setAt equals recorded part at (same transaction)', first.task.process?.setAt, rememberedParts[0]?.at)
    check('AC-F01-4: task.updatedAt equals recorded part at', first.task.updatedAt, rememberedParts[0]?.at)
    check('AC-F01-4: single active part exposes drawings[key].process summary', drawingEntry(ws2, targetRemember.task, targetRemember.key)?.process?.partId, remembered.partId)
    const inherited = await run('cad_part', { type: 'gear', params: { module: 2, teeth: 20 } })
    check('AC-F01-4: next call inherits machining', inherited.process.value, 'machining')
    check('AC-F01-4: next call source remains default', inherited.process.source, 'default')
    check('AC-F01-4: next call inherited true', inherited.process.inherited, true)
    check('AC-F01-4: inherited setAt echoes task default', inherited.process.setAt, first.task.process.setAt)
    checkTrue('AC-F01-4: inherited default warns PROCESS_DEFAULT_USED', codes(inherited).includes('PROCESS_DEFAULT_USED'))
    check('AC-F01-4: inherited call does not rewrite default setAt', taskEntry(ws2).task.process.setAt, first.task.process.setAt)
    const inheritedTask = taskEntry(ws2).task
    check('AC-F01-4: inherited success appends a second part', partsOf(ws2, targetRemember.task, targetRemember.key).length, 2)
    check('AC-F01-4: inherited call keeps stored default object', JSON.stringify(inheritedTask.process), JSON.stringify(first.task.process))
    check('AC-F01-4: multi-part drawing drops the single-active process summary', drawingEntry(ws2, targetRemember.task, targetRemember.key)?.process, undefined)
    clearLog()
    const explicitAfterDefault = await run('cad_part', { type: 'gear', process: 'cutting', params: { module: 2, teeth: 20 } })
    check('AC-F01-5: explicit process is user-sourced even with default task state', `${explicitAfterDefault.process.source}/${explicitAfterDefault.process.inherited}`, 'user/false')
    check('AC-F01-5: explicit call does not change stored default', taskEntry(ws2).task.process.source, 'default')
    check('AC-F01-5: explicit success appends a third part', partsOf(ws2, targetRemember.task, targetRemember.key).length, 3)
    await expectError('AC-F01-5: no implicit default without a signal', () => {
      const ws3 = freshWorkspace('f01-no-implicit')
      return run('cad_part', { type: 'gear', params: { module: 2, teeth: 20 } })
    }, 'PROCESS_UNSPECIFIED')
  }

  // -------------------------------------------------------- F-02 mode-only
  {
    const ws = freshWorkspace('f02')
    await run('cad_workspace', { action: 'begin', task: 'T', process: 'cutting', processNote: '线切割' })
    const targetF02 = prepareTarget(ws)
    const before = taskEntry(ws).task.process
    const beforeProcessJson = JSON.stringify(before)
    clearLog()
    const simplified = await run('cad_part', { type: 'gear', mode: 'simplified', params: { module: 2, teeth: 20 } })
    check('AC-F02-1: process value null', simplified.process.value, null)
    check('AC-F02-1: process source null', simplified.process.source, null)
    check('AC-F02-1: mode simplified', simplified.process.mode, 'simplified')
    check('AC-F02-1: rootStyle none', simplified.process.rootStyle, 'none')
    check('AC-F02-1: modeSource explicit', simplified.process.modeSource, 'explicit')
    check('AC-F02-1: rootStyleSource mode-default', simplified.process.rootStyleSource, 'mode-default')
    check('AC-F02-1: inherited false', simplified.process.inherited, false)
    checkTrue('AC-F02-1: no setAt on mode-only', !Object.hasOwn(simplified.process, 'setAt'))
    checkTrue('AC-F02-1: mode-only warnings do not invent default/override', !codes(simplified).includes('PROCESS_MODE_OVERRIDE') && !codes(simplified).includes('PROCESS_DEFAULT_USED'))
    check('AC-F02-1: task default remains cutting', taskEntry(ws).task.process.value, 'cutting')
    check('AC-F02-1: task default setAt unchanged', taskEntry(ws).task.process.setAt, before.setAt)
    check('AC-F02-1: task default note unchanged', taskEntry(ws).task.process.note, '线切割')
    const modeOnlyParts = partsOf(ws, targetF02.task, targetF02.key)
    check('AC-F02-1: mode-only success writes a parts record', modeOnlyParts.length, 1)
    check('AC-F02-1: mode-only part process null', modeOnlyParts[0]?.process, null)
    check('AC-F02-1: mode-only part source null', modeOnlyParts[0]?.source, null)
    check('AC-F02-1: mode-only part modeSource explicit', modeOnlyParts[0]?.modeSource, 'explicit')
    check('AC-F02-1: mode-only part mode/rootStyle simplified/none', `${modeOnlyParts[0]?.mode}/${modeOnlyParts[0]?.rootStyle}`, 'simplified/none')
    check('AC-F02-1: mode-only single-active summary omitted', drawingEntry(ws, targetF02.task, targetF02.key)?.process, undefined)
    check('AC-F02-1: mode-only does not rewrite the task default object', JSON.stringify(taskEntry(ws).task.process), beforeProcessJson)
    const profile = await run('cad_part', { type: 'gear', mode: 'profile', params: { module: 2, teeth: 20 } })
    check('AC-F02: mode-only profile defaults rootStyle fillet', `${profile.process.value}/${profile.process.source}/${profile.process.mode}/${profile.process.rootStyle}`, 'null/null/profile/fillet')
    for (const rootStyle of ['none', 'fillet', 'trochoid']) {
      const result = await run('cad_part', { type: 'gear', mode: 'profile', rootStyle, params: { module: 2, teeth: 20 } })
      check(`AC-F02: mode-only profile rootStyle ${rootStyle} accepted`, `${result.process.process ?? result.process.rootStyle}/${result.process.rootStyleSource}`, `${rootStyle}/explicit`)
      check(`AC-F02: mode-only profile rootStyle ${rootStyle} no matrix warnings`, codes(result).join(','), '')
    }
    clearLog()
    await expectError('AC-F02-5: mode-only remember rejected', () => run('cad_part', { type: 'gear', mode: 'profile', remember: true, params: {} }), 'INVALID_ARGUMENT', 'REMEMBER_REQUIRES_PROCESS')
    await expectError('AC-F02: mode-only simplified fillet rejected', () => run('cad_part', { type: 'gear', mode: 'simplified', rootStyle: 'fillet', params: {} }), 'INVALID_ARGUMENT', 'ROOT_STYLE_NOT_APPLICABLE')
    check('AC-F02-5: rejected calls make zero draw', draws().length, 0)
    check('AC-F02-5: rejected calls keep task default', taskEntry(ws).task.process.value, 'cutting')
    check('AC-F02-5: rejected calls keep the task default object intact', JSON.stringify(taskEntry(ws).task.process), beforeProcessJson)
    check('AC-F02-5: five accepted mode-only calls appended five parts; rejected ones none', partsOf(ws, targetF02.task, targetF02.key).length, 5)
  }

  // -------------------------------------------------------- F-03 all 30 cells through host
  {
    const wsMatrix = freshWorkspace('matrix')
    const beginMatrix = await run('cad_workspace', { action: 'begin', task: 'M' })
    check('F-03: setup task M created', beginMatrix.created, true)
    const targetMatrix = prepareTarget(wsMatrix)
    clearLog()
    const processes = ['machining', 'cutting', 'additive', 'assembly', 'reference']
    const modes = ['simplified', 'profile']
    const roots = ['none', 'fillet', 'trochoid']
    const expected = (process, mode, rootStyle) => {
      if ((['cutting', 'additive', 'reference'].includes(process)) && mode === 'simplified') return { ok: false, reason: 'PROCESS_MODE_INCOMPATIBLE' }
      if (process === 'assembly' && mode === 'profile') return { ok: false, reason: 'PROCESS_MODE_INCOMPATIBLE' }
      if (mode === 'simplified' && rootStyle !== 'none') return { ok: false, reason: 'ROOT_STYLE_NOT_APPLICABLE' }
      const warningCodes = []
      if (process === 'machining' && mode === 'profile') warningCodes.push('PROCESS_MODE_OVERRIDE')
      if (process === 'cutting' && mode === 'profile' && rootStyle === 'none') warningCodes.push('ROOT_STYLE_NONE')
      // G3: machining without accuracyGrade now discloses ACCURACY_GRADE_MISSING
      // (resolution warnings come first, then builder warnings, same order).
      if (process === 'machining') warningCodes.push('ACCURACY_GRADE_MISSING')
      return { ok: true, warningCodes }
    }
    let cells = 0
    let accepted = 0
    for (const process of processes) {
      for (const mode of modes) {
        for (const rootStyle of roots) {
          cells += 1
          const exp = expected(process, mode, rootStyle)
          const beforeDraws = draws().length
          if (exp.ok) {
            const result = await run('cad_part', { type: 'gear', process, mode, rootStyle, params: { module: 2, teeth: 20 } })
            checkJson(`F-03 ${process}/${mode}/${rootStyle}: warning codes`, codes(result), exp.warningCodes)
            check(`F-03 ${process}/${mode}/${rootStyle}: echo`, `${result.process.value}/${result.process.mode}/${result.process.rootStyle}/${result.process.source}`, `${process}/${mode}/${rootStyle}/user`)
            check(`F-03 ${process}/${mode}/${rootStyle}: one draw`, draws().length, beforeDraws + 1)
            checkTrue(`F-03 ${process}/${mode}/${rootStyle}: warnings start [CODE]`, (result.warnings ?? []).every(w => /^\[[A-Z0-9_]+\] /.test(w)))
            check(`F-03 ${process}/${mode}/${rootStyle}: new path recorded true`, result.recorded, true)
            check(`F-03 ${process}/${mode}/${rootStyle}: new path has no stageNotice`, result != null && Object.hasOwn(result, 'stageNotice'), false)
            checkTrue(`F-03 ${process}/${mode}/${rootStyle}: new path assigned a table handle`, typeof result.meta?.tableHandle === 'string' && result.meta.tableHandle.length > 0)
            check(`F-03 ${process}/${mode}/${rootStyle}: table handle belongs to annotationHandles`, result.annotationHandles?.includes(result.meta?.tableHandle), true)
            accepted += 1
          } else {
            await expectError(`F-03 ${process}/${mode}/${rootStyle}`, () => run('cad_part', { type: 'gear', process, mode, rootStyle, params: { module: 2, teeth: 20 } }), 'INVALID_ARGUMENT', exp.reason)
            check(`F-03 ${process}/${mode}/${rootStyle}: rejected before draw`, draws().length, beforeDraws)
          }
        }
      }
    }
    check('F-03: host exercised all 30 cells', cells, 30)
    check('F-03: accepted cells count', accepted, 14)
    for (const [process, mode, rootStyle] of [
      ['machining', 'simplified', 'none'], ['cutting', 'profile', 'fillet'], ['additive', 'profile', 'fillet'], ['assembly', 'simplified', 'none'], ['reference', 'profile', 'trochoid'],
    ]) {
      const result = await run('cad_part', { type: 'gear', process, params: { module: 2, teeth: 20 } })
      check(`F-03 default derivation ${process}`, `${result.process.mode}/${result.process.rootStyle}`, `${mode}/${rootStyle}`)
      checkJson(`F-03 default derivation ${process}: G3 warnings`, codes(result), process === 'machining' ? ['ACCURACY_GRADE_MISSING'] : [])
    }
    const overOldLimit = await run('cad_part', { type: 'gear', process: 'machining', params: { module: 2, teeth: 110 } })
    check('G3 regression: z=110 new path draws teeth (meta.teeth=110, teethDrawn true)', `${overOldLimit.meta?.teeth}/${overOldLimit.meta?.teethDrawn}`, '110/true')
    check('G3 regression: z>100 new path does not emit TEETH_NOT_DRAWN',
      (overOldLimit.warnings ?? []).some(w => w.startsWith('[TEETH_NOT_DRAWN] ')), false)
    check('G3 regression: z>100 new path does not emit GEOMETRY_CREATE_FAILED warning',
      (overOldLimit.warnings ?? []).some(w => w.startsWith('[GEOMETRY_CREATE_FAILED] ')), false)
    checkJson('G3 regression: z>100 warnings only carry the missing accuracy disclosure', codes(overOldLimit), ['ACCURACY_GRADE_MISSING'])
    check('G3 regression: z>100 simplified geometry stays three circles + two center lines', overOldLimit.geometryHandles?.length, 5)
    checkTrue('G3 regression: z>100 warningCodes match every coded warning',
      !codes(overOldLimit).includes('TEETH_NOT_DRAWN') && (overOldLimit.warnings ?? []).every(w => /^\[[A-Z0-9_]+\] /.test(w)))
    check('G3 regression: matrix + defaults + z110 appended one part each', partsOf(wsMatrix, targetMatrix.task, targetMatrix.key).length, 14 + 5 + 1)
  }

  // -------------------------------------------------------- inheritance / switch / cross-window / deleted state
  {
    const ws = freshWorkspace('inherit')
    await run('cad_workspace', { action: 'begin', task: 'A', process: 'cutting', processNote: '线切割' })
    const targetInherit = prepareTarget(ws)
    const first = await run('cad_part', { type: 'gear', params: { module: 2, teeth: 20 } })
    check('inherit: source task', `${first.process.value}/${first.process.source}/${first.process.inherited}`, 'cutting/task/true')
    checkTrue('inherit: setAt is echoed from task default', first.process.setAt === taskEntry(ws).task.process.setAt)
    check('inherit: rootStyle from cutting default', `${first.process.mode}/${first.process.rootStyle}`, 'profile/fillet')
    const again = await run('cad_part', { type: 'gear', params: { module: 2, teeth: 20 } })
    check('inherit: unchanged default does not warn elsewhere', codes(again).join(','), '')
    await run('cad_workspace', { action: 'begin', task: 'B' })
    const beforeSwitch = draws().length
    await expectError('switch task: B has no inherited default', () => run('cad_part', { type: 'gear', params: { module: 2, teeth: 20 } }), 'PROCESS_UNSPECIFIED')
    check('switch task: rejected before draw', draws().length, beforeSwitch)
    await run('cad_workspace', { action: 'begin', task: 'A' })
    const preserved = taskEntry(ws).task
    check('same task begin without process keeps default', `${preserved.process.value}/${preserved.process.source}`, 'cutting/user')
    check('same task begin without process keeps note', preserved.process.note, '线切割')
    check('same task restored as current', stateOf(ws).current, 'A')
    check('inherit: two inherited successes appended two parts', partsOf(ws, targetInherit.task, targetInherit.key).length, 2)

    // another window changes the default in the authoritative state (observer map untouched)
    const changed = __test.withWorkspaceTransaction(path.join(ws, 'CAD输出'), (state, { now }) => {
      const entry = state.tasks.A
      entry.process = { value: 'additive', source: 'user', setAt: new Date(Date.parse(entry.process.setAt) + 5000).toISOString() }
      entry.updatedAt = now
      return entry.process.setAt
    })
    clearLog()
    const observed = await run('cad_part', { type: 'gear', params: { module: 2, teeth: 20 } })
    check('G-C03: adopts newer additive default', `${observed.process.value}/${observed.process.source}/${observed.process.inherited}`, 'additive/task/true')
    check('G-C03: warning code PROCESS_CHANGED_ELSEWHERE', codes(observed).includes('PROCESS_CHANGED_ELSEWHERE'), true)
    checkTrue('G-C03: warning text names additive', (observed.warnings ?? []).some(w => w.includes('[PROCESS_CHANGED_ELSEWHERE]') && w.includes('additive')))
    check('G-C03: setAt is newer writer value', observed.process.setAt, changed)
    check('G-C03: task default is additive', taskEntry(ws).task.process.value, 'additive')
    check('G-C03: cross-window inherited success appends a third part', partsOf(ws, targetInherit.task, targetInherit.key).length, 3)
    const quiet = await run('cad_part', { type: 'gear', params: { module: 2, teeth: 20 } })
    check('G-C03: warning is once, not every call', codes(quiet).includes('PROCESS_CHANGED_ELSEWHERE'), false)
    check('G-C03: repeated inherited success appends a fourth part', partsOf(ws, targetInherit.task, targetInherit.key).length, 4)
    clearLog()
    rmSync(statePath(ws), { force: true })
    await expectError('G-C04: deleted state -> PROCESS_UNSPECIFIED', () => run('cad_part', { type: 'gear', params: { module: 2, teeth: 20 } }), 'PROCESS_UNSPECIFIED')
    check('G-C04: no draw on missing state', draws().length, 0)
    const restarted = await run('cad_workspace', { action: 'begin', task: 'C', process: 'reference' })
    check('G-C04: begin works again after state deletion', restarted.process.value, 'reference')
  }

  // -------------------------------------------------------- H2: append to an older task moves current to the newest updatedAt
  {
    const ws = freshWorkspace('current-newest')
    await run('cad_workspace', { action: 'begin', task: 'A', process: 'cutting' })
    await run('cad_workspace', { action: 'begin', task: 'B', process: 'additive' })
    const before = stateOf(ws)
    const newerTime = new Date(Math.max(Date.parse(before.tasks.A.updatedAt), Date.parse(before.tasks.B.updatedAt)) + 1).toISOString()
    __test.appendDrawingPart(path.join(ws, 'CAD输出'), {
      task: 'A', key: '交付/a.dwg', part: makePart('gear-h2-a'), now: newerTime,
    })
    const after = stateOf(ws)
    check('H2 regression: append advances target updatedAt', after.tasks.A.updatedAt, newerTime)
    check('H2 regression: current follows the task with the newest updatedAt', after.current, 'A')
    check('H2 regression: other task preserved', after.tasks.B.process.value, 'additive')
    let rememberAfterSwitch = null
    await new Promise(resolve => setTimeout(resolve, 5))
    await run('cad_workspace', { action: 'begin', task: 'C' })
    const targetH2 = prepareTarget(ws)
    rememberAfterSwitch = await run('cad_part', { type: 'gear', process: 'reference', remember: true, mode: 'profile', params: { module: 2, teeth: 20 } })
    const afterRemember = stateOf(ws)
    check('H2 regression: remember writes the task it resolved for', rememberAfterSwitch.process.value, 'reference')
    check('H2 regression: remember leaves current at the task just updated', afterRemember.current, 'C')
    check('H2 regression: remember records the part under task C', partsOf(ws, targetH2.task, targetH2.key).length, 1)
    check('H2 regression: current has the max updatedAt after remember',
      Date.parse(afterRemember.tasks[afterRemember.current].updatedAt), Math.max(...Object.values(afterRemember.tasks).map(entry => Date.parse(entry.updatedAt))))
  }

  // -------------------------------------------------------- H4 retired env + G1 redraw rejection
  {
    const ws = freshWorkspace('retired-env')
    const envKey = ['DSH_AUTO_CAD_GEAR', 'PROCESS'].join('_')
    const savedEnv = process.env[envKey]
    const retiredWarning = ['LEGACY', 'GEAR', 'BEHAVIOR'].join('_')
    const begin = await run('cad_workspace', { action: 'begin', task: 'L' })
    check('H4 env: setup task L created', begin.created, true)
    const target = prepareTarget(ws)
    try {
      // H4: every env value, including the retired exact token, is inert.
      // No signal → PROCESS_UNSPECIFIED; zero worker/state/record writes.
      for (const value of ['legacy', 'LEGACY', 'legacy ', '1', 'true']) {
        process.env[envKey] = value
        clearLog()
        const beforeState = readFileSync(statePath(ws), 'utf8')
        await expectError(`H4 env ${JSON.stringify(value)}: no signal → PROCESS_UNSPECIFIED`, () => run('cad_part', { type: 'gear', params: { module: 2, teeth: 20 } }), 'PROCESS_UNSPECIFIED')
        check(`H4 env ${JSON.stringify(value)}: zero draw`, draws().length, 0)
        check(`H4 env ${JSON.stringify(value)}: zero worker requests`, logRows().length, 0)
        check(`H4 env ${JSON.stringify(value)}: state bytes unchanged`, readFileSync(statePath(ws), 'utf8'), beforeState)
        check(`H4 env ${JSON.stringify(value)}: no parts record`, partsOf(ws, target.task, target.key).length, 0)
      }

      process.env[envKey] = 'legacy'
      clearLog()
      const bytesBeforeZ110 = readFileSync(statePath(ws), 'utf8')
      await expectError('H4 env legacy: z=110 no signal still PROCESS_UNSPECIFIED', () => run('cad_part', { type: 'gear', params: { module: 2, teeth: 110 } }), 'PROCESS_UNSPECIFIED')
      check('H4 env legacy: z=110 zero draw', draws().length, 0)
      check('H4 env legacy: z=110 zero worker requests', logRows().length, 0)
      check('H4 env legacy: z=110 state bytes unchanged', readFileSync(statePath(ws), 'utf8'), bytesBeforeZ110)
      check('H4 env legacy: z=110 appends no parts', partsOf(ws, target.task, target.key).length, 0)

      clearLog()
      const explicit = await run('cad_part', { type: 'gear', process: 'machining', params: { module: 2, teeth: 20 } })
      check('H4 env: explicit process uses the new path', `${explicit.process.value}/${explicit.process.source}`, 'machining/user')
      check('H4 env: explicit new call has no retired warning', codes(explicit).includes(retiredWarning), false)
      check('H4 env: explicit new call records a part', partsOf(ws, target.task, target.key).length, 1)
      check('H4 env: explicit new call uses the native table', /^G1T\d+$/.test(explicit.meta?.tableHandle ?? ''), true)
      check('H4 env: explicit new call writes table + technical text', Array.isArray(explicit.annotationHandles) && explicit.annotationHandles.length === 3, true)
      check('H4 env: explicit new call does not write task default', taskEntry(ws).task.process, undefined)
      const explicitModeOnly = await run('cad_part', { type: 'gear', mode: 'simplified', params: { module: 2, teeth: 20 } })
      check('H4 env: mode-only new call records a second part with null process', `${partsOf(ws, target.task, target.key).length}/${partsOf(ws, target.task, target.key)[1]?.process}`, '2/null')
      check('H4 env: mode-only new call still builds the native table', /^G1T\d+$/.test(explicitModeOnly.meta?.tableHandle ?? ''), true)
      check('H4 env: mode-only new call omits the single-active summary', drawingEntry(ws, target.task, target.key)?.process, undefined)
      clearLog()
      const bytesBeforeReject = readFileSync(statePath(ws), 'utf8')
      await expectError('H4 env: remember without process rejected', () => run('cad_part', { type: 'gear', remember: true, params: { module: 2, teeth: 20 } }), 'INVALID_ARGUMENT', 'REMEMBER_REQUIRES_PROCESS')
      check('H4 env: remember rejection makes zero draw', draws().length, 0)
      check('H4 env: remember rejection zero worker requests', logRows().length, 0)
      check('H4 env: remember rejection keeps state unchanged', readFileSync(statePath(ws), 'utf8'), bytesBeforeReject)
      await expectError('H4 env: redrawHandles without process → PROCESS_UNSPECIFIED', () => run('cad_part', { type: 'gear', redrawHandles: ['2A1'], params: { module: 2, teeth: 20 } }), 'PROCESS_UNSPECIFIED')
      check('H4 env: redraw without process zero draw', draws().length, 0)
      check('H4 env: redraw without process zero worker requests', logRows().length, 0)
      check('H4 env: redraw without process keeps state unchanged', readFileSync(statePath(ws), 'utf8'), bytesBeforeReject)
      check('H4 env: rejected signals keep default absent', taskEntry(ws).task.process, undefined)

      const ws2 = freshWorkspace('redraw-g1')
      const beforeState = existsSync(path.join(ws2, 'CAD输出'))
      clearLog()
      // G4.4: valid redrawHandles now enters the real new gear path instead of the
      // G1 placeholder refusal. With no workspace state/task/saved target the
      // read-only target preflight rejects before any worker/draw/state write, so
      // the G1 zero-write guarantee still holds (locatable targets are covered by
      // scripts/test-gear-g4-host.mjs).
      await expectError('G1→G4 redraw: no task state → target unresolved (zero writes)', () => run('cad_part', { type: 'gear', process: 'cutting', redrawHandles: ['2a1', '2A1', '2a2'], params: { module: 2, teeth: 20 } }), 'GEAR_RECORD_TARGET_UNRESOLVED')
      check('G1→G4 redraw: zero draw', draws().length, 0)
      check('G1→G4 redraw: zero state/backup write', existsSync(path.join(ws2, 'CAD输出')), beforeState)
    } finally {
      if (savedEnv === undefined) delete process.env[envKey]
      else process.env[envKey] = savedEnv
    }
  }

  // -------------------------------------------------------- remember only after full success
  {
    const ws = freshWorkspace('remember')
    const beginRemember = await run('cad_workspace', { action: 'begin', task: 'R' })
    check('remember: setup task R created', beginRemember.created, true)
    const target = prepareTarget(ws)
    clearLog()
    const first = await run('cad_part', { type: 'gear', process: 'cutting', remember: true, params: { module: 2, teeth: 20 } })
    check('remember: explicit cutting echo source user', `${first.process.value}/${first.process.source}`, 'cutting/user')
    const stored = taskEntry(ws).task.process
    check('remember: task default cutting/user', `${stored.value}/${stored.source}`, 'cutting/user')
    check('remember: task default has setAt', typeof stored.setAt, 'string')
    check('remember: success writes the parts record too', partsOf(ws, target.task, target.key).length, 1)
    check('remember: part at equals remembered process setAt', partsOf(ws, target.task, target.key)[0]?.at, stored.setAt)
    check('remember: single active part exposes drawings[key].process', drawingEntry(ws, target.task, target.key)?.process?.partId, first.partId)
    const beforeBytes = readFileSync(statePath(ws), 'utf8')
    writeFileSync(failDrawMarker, 'fail', 'ascii')
    try {
      const beforeDraws = draws().length
      const error = await (async () => { try { await run('cad_part', { type: 'gear', process: 'additive', remember: true, params: { module: 2, teeth: 20 } }) } catch (e) { return e } return null })()
      checkTrue('remember failure: cad_draw error is surfaced', Boolean(error))
      checkTrue('remember failure: error text keeps the worker failure', /simulated G1 draw failure/.test(String(error?.message ?? '')))
      check('remember failure: worker draw was attempted once', draws().length, beforeDraws + 1)
      check('remember failure: state bytes unchanged (failure mutates no default)', readFileSync(statePath(ws), 'utf8'), beforeBytes)
      check('remember failure: failed draw appends no parts record', partsOf(ws, target.task, target.key).length, 1)
      check('remember failure: task default still cutting', taskEntry(ws).task.process.value, 'cutting')
    } finally {
      rmSync(failDrawMarker, { force: true })
    }
    const retry = await run('cad_part', { type: 'gear', process: 'additive', remember: true, params: { module: 2, teeth: 20 } })
    check('remember failure: later success writes additive', taskEntry(ws).task.process.value, 'additive')
    check('remember failure: later success keeps source user', taskEntry(ws).task.process.source, 'user')
    check('remember failure: only successful call echo is additive', retry.process.value, 'additive')
    check('remember failure: later success appends the second part', partsOf(ws, target.task, target.key).length, 2)
    check('remember failure: multi-part drawing drops single-active process summary', drawingEntry(ws, target.task, target.key)?.process, undefined)

    // G3 M1: a draw reporting one failed entity is now a hard failure (no ok:true
    // warning result): cleanup deletes the handles it did create, never writes a
    // record or remember. The old G1 "partial result still ok:true" expectation
    // is replaced by this new contract, keeping the "failure never mutates the
    // default; a later success may" core.
    clearLog()
    const bytesBeforePartial = readFileSync(statePath(ws), 'utf8')
    const defaultBeforePartial = JSON.stringify(taskEntry(ws).task.process)
    const partsBeforePartial = partsOf(ws, target.task, target.key).length
    writeFileSync(partialDrawMarker, 'partial', 'ascii')
    let partialError = null
    try {
      try {
        await run('cad_part', { type: 'gear', process: 'cutting', remember: true, params: { module: 2, teeth: 20 } })
      } catch (error) { partialError = error }
    checkTrue('M1 regression: partial entity failure throws (no ok:true warning result)', partialError != null)
    check('M1 regression: error code is GEOMETRY_CREATE_FAILED (error-only, not a warning)', partialError?.code, 'GEOMETRY_CREATE_FAILED')
    checkTrue('M1 regression: error message starts with [GEOMETRY_CREATE_FAILED] ', String(partialError?.message ?? '').startsWith('[GEOMETRY_CREATE_FAILED] '))
    check('M1 regression: partial draw reached the worker once', draws().length, 1)
    const partialDraw = logRows().find(row => row.op === 'draw')
    const partialEdits = logRows().filter(row => row.op === 'edit')
    const partialTables = logRows().filter(row => row.op === 'bom_table')
    check('M1 regression: partial failure calls cleanup edit exactly once', partialEdits.length, 1)
    check('M1 regression: cleanup edit deletes only the created handles', partialEdits[0]?.args?.handles?.length, (partialDraw?.args?.entities?.length ?? 0) - 1)
    check('M1 regression: cleanup handles are the created ones', (partialEdits[0]?.args?.handles ?? []).every(handle => /^G1D\d+H\d+$/.test(handle)), true)
    check('M1 regression: cleanup edit action is delete', partialEdits[0]?.args?.action, 'delete')
    check('M1 regression: cleanup edit carries no backupDir', Object.hasOwn(partialEdits[0]?.args ?? {}, 'backupDir'), false)
    check('M1 regression: failed draw never reaches bom_table', partialTables.length, 0)
    check('M1 regression: partial failure leaves state bytes unchanged', readFileSync(statePath(ws), 'utf8'), bytesBeforePartial)
    check('M1 regression: partial failure does not rewrite the task default', JSON.stringify(taskEntry(ws).task.process), defaultBeforePartial)
    check('M1 regression: partial failure appends no parts record', partsOf(ws, target.task, target.key).length, partsBeforePartial)
    } finally {
      rmSync(partialDrawMarker, { force: true })
    }
  }

  // -------------------------------------------------------- status + append + cad_workspace semantics
  {
    const ws = freshWorkspace('status')
    clearLog()
    const emptyStatus = await run('cad_status', {})
    check('status: no task -> workspace.process null', emptyStatus.workspace.process, null)
    check('status: no task -> gearDrawings 0', emptyStatus.workspace.gearDrawings, 0)
    check('status: no task -> current null', emptyStatus.workspace.current, null)
    check('status: read-only does not create state', existsSync(statePath(ws)), false)

    const began = await run('cad_workspace', { action: 'begin', task: '状态任务', process: ' cutting ', processNote: '  线切割  ' })
    check('workspace begin: process normalized', began.process.value, 'cutting')
    check('workspace begin: note trimmed', began.process.note, '线切割')
    const task = taskEntry(ws).task
    const root = path.join(ws, 'CAD输出')
    const p1 = __test.appendDrawingPart(root, { task: task.dir, key: '交付/齿轮-001.dwg', part: makePart('gear-0001') })
    const p2 = __test.appendDrawingPart(root, { task: task.dir, key: '交付/齿轮-002.DXF', part: makePart('gear-0002', { process: null, source: null, mode: 'simplified', rootStyle: 'none', modeSource: 'explicit' }) })
    check('append: handles normalized uppercase unique', p1.handles.join(','), '2A1,2A2')
    check('append: first single active writes drawing.process', stateOf(ws).tasks[task.dir].drawings['交付/齿轮-001.dwg'].process.partId, 'gear-0001')
    check('append: mode-only drawing process snapshot omitted', stateOf(ws).tasks[task.dir].drawings['交付/齿轮-002.DXF'].process, undefined)
    __test.withWorkspaceTransaction(root, (state) => {
      state.tasks[task.dir].drawings['交付/non-gear.dwg'] = { parts: [{ type: 'bolt', handles: ['B1'] }] }
    })
    const stateBeforeStatus = readFileSync(statePath(ws), 'utf8')
    const status = await run('cad_status', {})
    check('status: workspace.current', status.workspace.current, '状态任务')
    check('status: workspace.process value', status.workspace.process.value, 'cutting')
    check('status: workspace.process source', status.workspace.process.source, 'user')
    check('status: workspace.process note', status.workspace.process.note, '线切割')
    checkTrue('status: workspace.process setAt echoes stored', status.workspace.process.setAt === taskEntry(ws).task.process.setAt)
    check('status: gearDrawings counts only drawings with gear parts', status.workspace.gearDrawings, 2)
    check('status: read-only keeps state bytes', readFileSync(statePath(ws), 'utf8'), stateBeforeStatus)

    const current = await run('cad_workspace', { action: 'current' })
    check('workspace current: old fields still present', `${current.current}/${typeof current.deliverables}/${typeof current.tests}`, '状态任务/number/number')
    const listed = await run('cad_workspace', { action: 'list' })
    check('workspace list: task/count/updatedAt old fields', `${listed.tasks.length}/${listed.count}/${typeof listed.tasks[0].updatedAt}`, '1/1/string')
    const same = await run('cad_workspace', { action: 'begin', task: '状态任务' })
    check('workspace begin same task keeps process', `${same.process.value}/${same.process.note}`, 'cutting/线切割')
    check('workspace begin same task keeps two drawing keys', Object.keys(stateOf(ws).tasks[task.dir].drawings).length, 3)
    const replaced = await run('cad_workspace', { action: 'begin', task: '状态任务', process: 'additive' })
    check('workspace begin new process clears old note', Object.hasOwn(replaced.process, 'note'), false)
    check('workspace begin new process keeps drawings', Object.keys(taskEntry(ws).task.drawings).length, 3)
    const forgot = await run('cad_workspace', { action: 'forget' })
    check('workspace forget returns current null', forgot.current, null)
    const afterForget = stateOf(ws)
    check('workspace forget clears only current', afterForget.current, null)
    check('workspace forget keeps task default', afterForget.tasks[task.dir].process.value, 'additive')
    check('workspace forget keeps all drawings/parts', `${Object.keys(afterForget.tasks[task.dir].drawings).length}/${afterForget.tasks[task.dir].drawings['交付/齿轮-001.dwg'].parts.length}`, '3/1')
    const afterForgetStatus = await run('cad_status', {})
    check('status after forget: process null, gearDrawings 0, tasks kept', `${afterForgetStatus.workspace.process}/${afterForgetStatus.workspace.gearDrawings}/${Object.keys(afterForget.tasks).length}`, 'null/0/1')
  }

  // -------------------------------------------------------- G-C05 corrupt state refusal
  {
    const ws = freshWorkspace('corrupt')
    const root = path.join(ws, 'CAD输出')
    mkdirSync(root, { recursive: true })
    writeFileSync(statePath(ws), '{broken', 'utf8')
    const before = readFileSync(statePath(ws))
    clearLog()
    await expectError('G-C05: begin refuses corrupt state', () => run('cad_workspace', { action: 'begin', task: 'X', process: 'machining' }), 'WORKSPACE_STATE_CORRUPT')
    check('G-C05: corrupt bytes unchanged after begin', Buffer.compare(readFileSync(statePath(ws)), before), 0)
    check('G-C05: begin left no task dir', existsSync(path.join(root, 'X')), false)
    await expectError('G-C05: missing signal still PROCESS_UNSPECIFIED', () => run('cad_part', { type: 'gear', params: { module: 2, teeth: 20 } }), 'PROCESS_UNSPECIFIED')
    check('G-C05: missing signal made zero draw', draws().length, 0)
    // G3 R7: an explicit new-path gear call now rejects the corrupt-state record
    // target before any write (0 worker), with the R7 code; begin still reports
    // WORKSPACE_STATE_CORRUPT above. Corrupt bytes are untouched either way.
    await expectError('G-C05: explicit gear path hits corrupt state before draw (R7 target precheck)', () => run('cad_part', { type: 'gear', process: 'machining', params: { module: 2, teeth: 20 } }), 'GEAR_RECORD_TARGET_UNRESOLVED')
    check('G-C05: explicit call made zero draw', draws().length, 0)
    check('G-C05: corrupt bytes unchanged after gear failure', Buffer.compare(readFileSync(statePath(ws)), before), 0)
    check('G-C05: no lock left behind', existsSync(path.join(root, 'workspace.lock')), false)
  }

  // -------------------------------------------------------- G-C01 two real node processes through cad_workspace
  {
    const ws = freshWorkspace('concurrent')
    const indexUrl = pathToFileURL(path.join(root, 'index.js')).href
    const childScript = path.join(temp, 'g1-concurrent-child.mjs')
    writeFileSync(childScript, [
      `import { __test } from ${JSON.stringify(indexUrl)}`,
      'const workspaceDir = process.argv[2]',
      'const side = process.argv[3]',
      "const processValue = side === 'A' ? 'cutting' : 'additive'",
      'for (let index = 0; index < 4; index += 1) {',
      "  await __test.runTool(__test.findTool('cad_workspace'), {",
      "    action: 'begin', task: side + '-task-' + index, process: processValue, processNote: side + '-note-' + index,",
      '  }, { workspaceDir, signal: undefined })',
      '}',
      '',
    ].join('\n'), 'utf8')
    const runChild = side => new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [childScript, ws, side], {
        cwd: root, env: { ...process.env, DSH_AUTO_CAD_NO_PWSH7_NOTICE: '1' }, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
      })
      let stderr = ''
      child.stderr.on('data', chunk => { stderr += chunk })
      child.on('error', reject)
      child.on('exit', code => code === 0 ? resolve() : reject(new Error(`${side} child exit ${code}: ${stderr}`)))
    })
    let childError = null
    try { await Promise.all([runChild('A'), runChild('B')]) } catch (error) { childError = error }
    checkTrue('G-C01: both child processes exit 0', !childError)
    if (!childError) {
      const final = stateOf(ws)
      const taskNames = Object.keys(final.tasks).sort()
      check('G-C01: all 8 begin tasks survived', taskNames.length, 8)
      for (const side of ['A', 'B']) {
        const expectedValue = side === 'A' ? 'cutting' : 'additive'
        for (let index = 0; index < 4; index += 1) {
          const slug = `${side}-task-${index}`
          const entry = final.tasks[slug]
          checkTrue(`G-C01: ${slug} exists with process/note/dir`,
            Boolean(entry) && entry.process?.value === expectedValue && entry.process?.note === `${side}-note-${index}`
            && entry.raw === slug && existsSync(path.join(ws, 'CAD输出', slug, '交付')) && existsSync(path.join(ws, 'CAD输出', slug, '中间')))
        }
      }
      const maxUpdated = Math.max(...Object.values(final.tasks).map(entry => Date.parse(entry.updatedAt)))
      checkTrue('G-C01: current is one of the newest updatedAt tasks', Boolean(final.tasks[final.current]) && Date.parse(final.tasks[final.current].updatedAt) === maxUpdated)
      check('G-C01: workspace.lock released', existsSync(path.join(ws, 'CAD输出', 'workspace.lock')), false)
    }
  }

  // -------------------------------------------------------- M2: stale lock reclaim is serialized by the O_EXCL guard
  {
    const ws = freshWorkspace('reclaim-race')
    const stateRoot = path.join(ws, 'CAD输出')
    mkdirSync(stateRoot, { recursive: true })
    const staleMain = path.join(stateRoot, 'workspace.lock')
    writeFileSync(staleMain, `${JSON.stringify({ pid: 999999, at: '2020-01-01T00:00:00.000Z' })}\n`, 'utf8')
    const oldTime = new Date(Date.now() - 60000)
    utimesSync(staleMain, oldTime, oldTime)
    const moduleUrl = pathToFileURL(path.join(root, 'lib', 'workspace-state.js')).href
    const childScript = path.join(temp, 'g1-reclaim-child.mjs')
    writeFileSync(childScript, [
      `import { withWorkspaceTransaction } from ${JSON.stringify(moduleUrl)}`,
      'const root = process.argv[2]',
      'const side = process.argv[3]',
      "withWorkspaceTransaction(root, (state, { now }) => { state.version = 1; state.tasks[side] = { dir: side, raw: side, createdAt: now, updatedAt: now }; state.current = side })",
      '',
    ].join('\n'), 'utf8')
    const runChild = side => new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [childScript, stateRoot, side], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
      let stderr = ''
      child.stderr.on('data', chunk => { stderr += chunk })
      child.on('error', reject)
      child.on('exit', code => code === 0 ? resolve() : reject(new Error(`${side} child exit ${code}: ${stderr}`)))
    })
    let childError = null
    try { await Promise.all([runChild('R1'), runChild('R2')]) } catch (error) { childError = error }
    checkTrue('M2 regression: both stale-lock waiters completed', !childError)
    if (!childError) {
      const final = JSON.parse(readFileSync(path.join(stateRoot, '.dsh-cad-workspace.json'), 'utf8'))
      checkTrue('M2 regression: both waiter tasks survived the stale takeover', Boolean(final.tasks.R1) && Boolean(final.tasks.R2))
      check('M2 regression: no primary lock left', existsSync(staleMain), false)
      check('M2 regression: no reclaim guard left', existsSync(path.join(stateRoot, 'workspace.lock.reclaim')), false)
    }
    // A crashed reclaimer's guard is itself stale-reclaimable.
    const staleGuard = path.join(stateRoot, 'workspace.lock.reclaim')
    writeFileSync(staleMain, `${JSON.stringify({ pid: 999999, at: '2020-01-01T00:00:00.000Z' })}\n`, 'utf8')
    writeFileSync(staleGuard, `${JSON.stringify({ pid: 999998, at: '2020-01-01T00:00:00.000Z' })}\n`, 'utf8')
    utimesSync(staleMain, oldTime, oldTime)
    utimesSync(staleGuard, oldTime, oldTime)
    let reclaimed = null
    try {
      reclaimed = __test.withWorkspaceTransaction(stateRoot, (state, { now }) => {
        state.tasks.R3 = { dir: 'R3', raw: 'R3', createdAt: now, updatedAt: now }
        return 'ok'
      })
    } catch (error) { reclaimed = `error:${error?.code}:${error?.message}` }
    check('M2 regression: stale main lock + stale guard are both reclaimed', reclaimed, 'ok')
    check('M2 regression: no lock or guard remains after guarded reclaim',
      existsSync(staleMain) || existsSync(staleGuard), false)
    check('M2 regression: state committed after guarded reclaim', stateOf(ws).tasks.R3?.raw, 'R3')
  }
} catch (error) {
  failures.push('unexpected')
  console.error(`FAIL - unexpected: ${error?.stack ?? error}`)
} finally {
  try { rmSync(failDrawMarker, { force: true }) } catch { /* best effort */ }
  try { rmSync(partialDrawMarker, { force: true }) } catch { /* best effort */ }
  try { __test?.stopDaemon() } catch { /* best effort */ }
  await new Promise(resolve => setTimeout(resolve, 400))
  delete process.env.DSH_AUTO_CAD_WORKER
  delete process.env.DSH_FAKE_G1_LOG
  delete process.env.DSH_FAKE_G1_FAIL_DRAW
  delete process.env.DSH_FAKE_G1_PARTIAL_DRAW
  delete process.env.DSH_FAKE_G1_TARGET_FILE
  delete process.env.DSH_AUTO_CAD_NO_PWSH7_NOTICE
  delete process.env.DSH_AUTO_CAD_NO_BACKUP
  try { rmSync(temp, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 }) } catch { /* best effort */ }
}

const total = passed + failures.length
console.log(`G1 CONTROL: ${passed}/${total} checks passed, ${failures.length} failed`)
console.log(failures.length === 0 ? 'ALL TESTS PASSED' : `FAILED: ${failures.slice(0, 20).join(' | ')}`)
if (failures.length > 0) process.exit(1)
