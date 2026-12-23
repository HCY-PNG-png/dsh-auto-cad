#!/usr/bin/env node
/**
 * v0.52.0-06 W1 primitives -- offline suite (no AutoCAD required).
 *
 * Covers:
 *   A  tool schema / frozen T-draw-desc text / new field discoverability / text budget
 *   B  cad_draw solid/donut/leader Host validation (valid + full reject table)
 *   C  cad_hatch boundary/point/layout Host validation (valid + reject table)
 *   D  real __test.runTool entry with a minimal fake PowerShell worker:
 *        new primitives forwarded, mixed/old batches, multi-boundary + paper-space
 *        hatch request forwarding, "reject before any worker call" (zero requests,
 *        zero workspace / backup / state writes), old per-item failure semantics
 *   E  worker static wiring (validation before backup/undo; loops/paper-space/undo)
 *   F  LISP library hygiene (ASCII-only, balanced, four public functions, load contract)
 *   G  packaging regression (package.json files / npm pack --dry-run / test:offline hook)
 *
 * Run: node scripts/test-v0520-primitives.mjs
 */
import { spawnSync } from 'node:child_process'
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { isDeepStrictEqual } from 'node:util'

let total = 0
let passed = 0
let failures = 0
function report(ok, label, detail = '') {
  total += 1
  if (ok) { passed += 1; console.log(`ok - ${label}`); return true }
  failures += 1
  console.log(`FAIL - ${label}${detail ? ` :: ${detail}` : ''}`)
  return false
}
function check(label, actual, expected) {
  const ok = Object.is(actual, expected) || actual === expected
  return report(ok, label, ok ? '' : `expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`)
}
function checkTrue(label, value) { return check(label, value === true, true) }
function checkFalse(label, value) { return report(value === false, label, value === false ? '' : `expected false, got ${JSON.stringify(value)}`) }
function checkDeep(label, actual, expected) {
  const ok = isDeepStrictEqual(actual, expected)
  return report(ok, label, ok ? '' : `expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`)
}
function checkMatch(label, text, pattern) {
  const ok = pattern.test(String(text ?? ''))
  return report(ok, label, ok ? '' : `expected ${pattern}, got ${JSON.stringify(String(text ?? '').slice(0, 320))}`)
}
function tryCall(fn) {
  try { return { ok: true, value: fn() } } catch (error) { return { ok: false, error } }
}
async function capture(promise) {
  try { return { ok: true, value: await promise } } catch (error) { return { ok: false, error } }
}

if (process.platform !== 'win32') {
  console.log('SKIP - the v0.52.0 primitives suite requires Windows PowerShell (project is Windows-only)')
  process.exit(0)
}

const root = path.resolve(import.meta.dirname, '..')
const indexUrl = pathToFileURL(path.join(root, 'index.js')).href
const tempDir = mkdtempSync(path.join(os.tmpdir(), 'dsh-cad-w1-primitives-'))
const fakeWorker = path.join(tempDir, 'fake-w1-worker.ps1')
const logPath = path.join(tempDir, 'requests.ndjson')
const appDataDir = path.join(tempDir, 'appdata')
const localAppDataDir = path.join(tempDir, 'localappdata')
mkdirSync(appDataDir, { recursive: true })
mkdirSync(localAppDataDir, { recursive: true })

// ------------------------------------------------------------------ fake worker
// Same wire protocol as cad-worker.ps1 -Server: one JSON request per stdin line,
// one JSON response per stdout line; stdout stays protocol-only. Every request is
// appended to the log so "no worker call" can be asserted exactly.
const WORKER_SCRIPT = String.raw`param([switch]$Server, [string]$RequestFile)
$ErrorActionPreference = 'Stop'
$utf8 = New-Object System.Text.UTF8Encoding($false)
$log = [string]$env:DSH_FAKE_W1_LOG
$script:seq = 0

function Write-Out([object]$payload) {
  $json = $payload | ConvertTo-Json -Compress -Depth 10
  $bytes = $utf8.GetBytes($json + [string][char]10)
  $stream = [Console]::OpenStandardOutput()
  $stream.Write($bytes, 0, $bytes.Length)
  $stream.Flush()
}

function Handle-Request($req) {
  if ($log) {
    try { [System.IO.File]::AppendAllText($log, (($req | ConvertTo-Json -Compress -Depth 12) + [string][char]10), $utf8) } catch { }
  }
  $op = [string]$req.op
  $a = $req.args
  if ($null -eq $a) { $a = [pscustomobject]@{} }
  $data = [ordered]@{ op = $op }
  if ($op -eq 'draw') {
    $script:seq += 1
    $created = @()
    $i = 0
    foreach ($e in @($a.entities)) {
      $type = ''
      if ($null -ne $e) { $type = [string]$e.type }
      $created += [ordered]@{ type = $type; handle = ('W1D' + $script:seq + 'H' + $i) }
      $i += 1
    }
    $layout = 'Model'
    if ($null -ne $a.layout -and ([string]$a.layout).Trim()) { $layout = [string]$a.layout }
    $data.created = $created
    $data.failed = @()
    $data.count = $created.Count
    $data.layout = $layout
    $data.backup = $null
    $data.undoMarked = $true
  } elseif ($op -eq 'hatch') {
    $script:seq += 1
    $layout = 'Model'
    if ($null -ne $a.layout -and ([string]$a.layout).Trim()) {
      $layout = [string]$a.layout
      if ($layout -ieq 'Model') { $layout = 'Model' }
    }
    $mode = 'point'
    $createdBoundary = $false
    if ($null -ne $a.boundary) { $mode = 'boundary'; $createdBoundary = $true }
    $data.mode = $mode
    $data.space = $layout
    $data.pattern = [string]$a.pattern
    $data.solid = [bool]$a.solid
    $data.scale = $a.scale
    $data.angle = $a.angle
    $data.layer = [string]$a.layer
    $data.color = $a.color
    $data.handles = @('W1H' + $script:seq)
    $data.created = 1
    $data.modelSpaceCount = 0
    $data.backup = $null
    $data.undoMarked = $true
    $data.elapsedMs = 0
    if ($createdBoundary) { $data.boundaryCount = @($a.boundary).Count }
  } else {
    return [ordered]@{ ok = $false; error = ('fake W1 worker: unsupported op ' + $op) }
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

// -------------------------------------------------------- environment isolation
const TOUCHED_ENV = [
  'DSH_AUTO_CAD_WORKER', 'DSH_FAKE_W1_LOG',
  'DSH_AUTO_CAD_NO_BACKUP', 'DSH_AUTO_CAD_NO_DAEMON',
  'DSH_AUTO_CAD_OUTPUT_DIR', 'DSH_AUTO_CAD_TOOLSET', 'DSH_AUTO_CAD_NO_PANEL_DELTA',
  'DSH_AUTO_CAD_NO_PWSH7_NOTICE', 'DSH_AUTO_CAD_NO_DIAGNOSTICS', 'DSH_AUTO_CAD_NO_UNINSTALL_PROMPT',
  'DSH_AUTO_CAD_SHELL', 'LOCALAPPDATA', 'APPDATA',
]
const originalEnv = Object.fromEntries(TOUCHED_ENV.map(key => [key, process.env[key]]))
for (const key of TOUCHED_ENV) delete process.env[key]
Object.assign(process.env, {
  DSH_AUTO_CAD_WORKER: fakeWorker,
  DSH_FAKE_W1_LOG: logPath,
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
  try { rmSync(tempDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 }) } catch { /* best effort */ }
  process.exit(1)
}

function clearLog() { rmSync(logPath, { force: true }) }
function readLog() {
  if (!existsSync(logPath)) return []
  const entries = []
  for (const line of readFileSync(logPath, 'utf8').split(/\r?\n/)) {
    if (!line.trim()) continue
    try { entries.push(JSON.parse(line)) } catch { /* ignore partial line */ }
  }
  return entries
}
function logOf(op) { return readLog().filter(entry => entry.op === op) }
async function run(ws, name, args) {
  return internals.runTool(internals.findTool(name), args, { workspaceDir: ws })
}
function listTree(dir) {
  const out = []
  if (!existsSync(dir)) return out
  const walk = (current, prefix) => {
    let entries
    try { entries = readdirSync(current, { withFileTypes: true }) } catch { return }
    for (const entry of entries) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name
      if (entry.isDirectory()) { out.push(`${rel}/`); walk(path.join(current, entry.name), rel) } else { out.push(rel) }
    }
  }
  walk(dir, '')
  return out.sort()
}

// ------------------------------------------------------------------- fixtures
const SOLID_POINTS = [[10, 20], [40, 20], [35, 45], [12, 38]]
const solidFixture = { type: 'solid', points: SOLID_POINTS }
const donutFixture = { type: 'donut', center: [40, 30], innerDiameter: 10, outerDiameter: 24 }
const leaderFixture = { type: 'leader', points: [[15, 15], [35, 30], [60, 30]], text: '检验 A' }
const FROZEN_DRAW_DESC = '批量创建图元并返回句柄；单项失败不影响同批。type=line/circle/arc/polyline/text/mtext/point/block/dim/solid/donut/leader；可带 layer/color/linetype/lineweight/layout；arc angleUnit 可 rad/deg。'

let touchedEnvRestored = false
function cleanup() {
  if (!touchedEnvRestored) {
    touchedEnvRestored = true
    try { process.chdir(originalCwd) } catch { /* best effort */ }
    try { internals?.stopDaemon() } catch { /* best effort */ }
    for (const key of TOUCHED_ENV) {
      if (originalEnv[key] === undefined) delete process.env[key]
      else process.env[key] = originalEnv[key]
    }
  }
}

try {
  // ============================================================ A. schema
  console.log('\n--- A. schema / frozen text / budget')
  const schemas = internals.toolSchemas()
  const drawEntry = internals.findTool('cad_draw')
  const hatchEntry = internals.findTool('cad_hatch')
  const drawSchema = schemas.cad_draw
  const hatchSchema = schemas.cad_hatch
  check('A: cad_draw description equals frozen T-draw-desc', drawEntry.description, FROZEN_DRAW_DESC)
  check('A: cad_draw description length is 164', drawEntry.description.length, 164)
  const drawEntitiesDesc = String(drawSchema.properties.entities.description ?? '')
  checkTrue('A: cad_draw entities description still documents angleUnit', drawEntitiesDesc.includes('angleUnit'))
  checkTrue('A: cad_draw entities description names solid points[4]', drawEntitiesDesc.includes('solid: points[4]'))
  checkTrue('A: cad_draw entities description names donut center/innerDiameter/outerDiameter', drawEntitiesDesc.includes('donut: center/innerDiameter/outerDiameter'))
  checkTrue('A: cad_draw entities description names leader points(≥2)/text?', drawEntitiesDesc.includes('leader: points(≥2)/text?。'))
  check('A: cad_draw entities stays array 1..1000 of object', `${drawSchema.properties.entities.type}|${drawSchema.properties.entities.minItems}|${drawSchema.properties.entities.maxItems}|${drawSchema.properties.entities.items.type}`, 'array|1|1000|object')
  checkDeep('A: cad_draw required list unchanged', drawSchema.required, ['entities'])
  checkDeep('A: cad_draw parameter names unchanged', Object.keys(drawSchema.properties).sort(), ['drawing', 'entities', 'layout'])

  const hatchDesc = String(hatchEntry.description ?? '')
  checkTrue('A: cad_hatch description says boundary accepts several closed handles', hatchDesc.includes('boundary=[闭合实体句柄，可多个]'))
  checkTrue('A: cad_hatch description says layout targets a paper-space layout', hatchDesc.includes('layout 指定目标布局') && hatchDesc.includes('纸空间填布局名'))
  checkTrue('A: cad_hatch description says point is model-space only', hatchDesc.includes('point 仅模型空间'))
  checkTrue('A: cad_hatch description keeps ANSI31/SOLID/scale/angle/layer/color/defaults wording', /pattern 默认 ANSI31/.test(hatchDesc) && /solid=true 实心/.test(hatchDesc) && /scale\/angle\/layer\/color/.test(hatchDesc))
  checkDeep('A: cad_hatch parameter names = old eight + layout', Object.keys(hatchSchema.properties).sort(), ['angle', 'boundary', 'color', 'drawing', 'layer', 'layout', 'pattern', 'point', 'scale', 'solid'])
  check('A: cad_hatch boundary is array of string', `${hatchSchema.properties.boundary.type}|${hatchSchema.properties.boundary.items.type}`, 'array|string')
  check('A: cad_hatch layout is a plain optional string', `${hatchSchema.properties.layout.type}|${hatchSchema.properties.layout.required === true}`, 'string|false')
  check('A: cad_hatch point stays exactly 2 numbers', `${hatchSchema.properties.point.type}|${hatchSchema.properties.point.minItems}|${hatchSchema.properties.point.maxItems}|${hatchSchema.properties.point.items.type}`, 'array|2|2|number')
  checkTrue('A: cad_hatch boundary description says multiple handles + layout', String(hatchSchema.properties.boundary.description ?? '').includes('可多个') && String(hatchSchema.properties.boundary.description ?? '').includes('layout'))
  checkTrue('A: cad_hatch layout description says Model/paper/boundary only', /Model=模型空间/.test(String(hatchSchema.properties.layout.description ?? '')) && /纸空间仅 boundary/.test(String(hatchSchema.properties.layout.description ?? '')))
  checkTrue('A: old cad_hatch params keep their types', hatchSchema.properties.pattern.type === 'string' && hatchSchema.properties.solid.type === 'boolean' && hatchSchema.properties.scale.type === 'number' && hatchSchema.properties.angle.type === 'number' && hatchSchema.properties.layer.type === 'string' && hatchSchema.properties.color.type === 'integer' && hatchSchema.properties.drawing.type === 'string')

  // W1 text budget: every W1-added character except the frozen +16 T-draw-desc.
  const OLD_ENTITIES_DESC = '图元数组；arc angleUnit 可 rad/deg（≤1000）。'
  const OLD_HATCH_DESC = '创建填充：point=[x,y] 或 boundary=[句柄] 自动识别闭合边界；pattern 默认 ANSI31，solid=true 实心；可设 scale/angle/layer/color。'
  const OLD_BOUNDARY_DESC = '闭合实体句柄；与 point 二选一。'
  const OLD_HATCH_SCHEMA_CHARS = JSON.stringify({ ...hatchSchema, properties: Object.fromEntries(Object.entries(hatchSchema.properties).filter(([key]) => key !== 'layout')) }).length
  const entitiesDelta = drawEntitiesDesc.length - OLD_ENTITIES_DESC.length
  const hatchDescDelta = hatchDesc.length - OLD_HATCH_DESC.length
  const boundaryDelta = String(hatchSchema.properties.boundary.description).length - OLD_BOUNDARY_DESC.length
  const layoutSchemaDelta = JSON.stringify(hatchSchema).length - OLD_HATCH_SCHEMA_CHARS
  const w1TextDelta = entitiesDelta + hatchDescDelta + boundaryDelta + layoutSchemaDelta
  check('A: entities description delta is 84 chars', entitiesDelta, 84)
  check('A: cad_hatch description delta is 78 chars', hatchDescDelta, 78)
  check('A: boundary description delta is 18 chars', boundaryDelta, 18)
  check('A: layout schema (+description) delta is 77 chars', layoutSchemaDelta, 77)
  checkTrue(`A: W1 new text total ${w1TextDelta} <= 300 chars`, w1TextDelta <= 300)
  check('A: W1 new text total is 257 chars', w1TextDelta, 257)

  // ============================================================ B. cad_draw validation
  console.log('\n--- B. cad_draw primitive validation (__test.validateToolArgs)')
  const validDrawCases = [
    ['solid fixture', { entities: [solidFixture] }],
    ['solid fixture with upper-case type + style fields', { entities: [{ type: 'SOLID', points: SOLID_POINTS, layer: 'W1_SOLID', color: 1, linetype: 'Continuous', lineweight: 25 }] }],
    ['solid clockwise boundary (positive area check is absolute)', { entities: [{ type: 'solid', points: SOLID_POINTS.slice().reverse() }] }],
    ['donut fixture', { entities: [donutFixture] }],
    ['donut with style fields', { entities: [{ ...donutFixture, layer: 'W1_DONUT', layerColor: 3, color: 256, lineweight: -1 }] }],
    ['leader fixture with text', { entities: [leaderFixture] }],
    ['leader without text', { entities: [{ type: 'leader', points: [[0, 0], [10, 10]] }] }],
    ['leader text with only Chinese', { entities: [{ type: 'leader', points: [[0, 0], [10, 10]], text: '检验' }] }],
    ['mixed old + new batch', { entities: [{ type: 'line', start: [0, 0], end: [10, 0] }, solidFixture, donutFixture, leaderFixture, { type: 'point', position: [1, 1] }] }],
    ['old-only batch (host leaves old per-item checks to the worker)', { entities: [{ type: 'line', start: [0, 0] }, { type: 'mystery-old-type' }] }],
    ['entities is an object with new primitive entries? no: still must be array', { entities: [solidFixture] }],
  ]
  for (const [label, args] of validDrawCases) {
    const res = tryCall(() => internals.validateToolArgs('cad_draw', args))
    checkTrue(`B valid: ${label}`, res.ok)
    if (!res.ok) console.log('   ->', res.error?.message)
  }

  const invalidDrawCases = [
    // --- solid
    ['solid missing points', { entities: [{ type: 'solid' }] }, /缺少 points/],
    ['solid points not array', { entities: [{ type: 'solid', points: 'x' }] }, /points 必须是/],
    ['solid 3 points', { entities: [{ type: 'solid', points: SOLID_POINTS.slice(0, 3) }] }, /必须恰好 4 个顶点/],
    ['solid 5 points', { entities: [{ type: 'solid', points: [...SOLID_POINTS, [0, 0]] }] }, /必须恰好 4 个顶点/],
    ['solid flat point numbers', { entities: [{ type: 'solid', points: [10, 20, 40, 20, 35, 45, 12, 38] }] }, /必须恰好 4 个顶点/],
    ['solid string number', { entities: [{ type: 'solid', points: [[10, 20], ['40', 20], [35, 45], [12, 38]] }] }, /points\[1\]\[0\] 必须是有限数字/],
    ['solid NaN', { entities: [{ type: 'solid', points: [[10, 20], [NaN, 20], [35, 45], [12, 38]] }] }, /must be finite|必须是有限数字/],
    ['solid Infinity', { entities: [{ type: 'solid', points: [[10, 20], [40, Infinity], [35, 45], [12, 38]] }] }, /必须是有限数字/],
    ['solid 3-element point', { entities: [{ type: 'solid', points: [[10, 20, 0], [40, 20], [35, 45], [12, 38]] }] }, /必须恰好 2 项/],
    ['solid zero-area collinear', { entities: [{ type: 'solid', points: [[0, 0], [1, 1], [2, 2], [3, 3]] }] }, /面积为 0/],
    ['solid all coincident', { entities: [{ type: 'solid', points: [[1, 1], [1, 1], [1, 1], [1, 1]] }] }, /面积为 0/],
    ['solid unknown field', { entities: [{ ...solidFixture, radius: 3 }] }, /不接受字段 radius/],
    ['solid bad color', { entities: [{ ...solidFixture, color: 300 }] }, /color 必须在 0–256/],
    ['solid non-integer color', { entities: [{ ...solidFixture, color: 1.5 }] }, /color 必须是整数/],
    ['solid empty layer', { entities: [{ ...solidFixture, layer: '  ' }] }, /layer 必须是非空图层名/],
    ['solid non-string linetype', { entities: [{ ...solidFixture, linetype: 5 }] }, /linetype 必须是非空线型名/],
    ['solid bad lineweight', { entities: [{ ...solidFixture, lineweight: 37 }] }, /lineweight 必须是合法线宽/],
    ['solid bad layerColor', { entities: [{ ...solidFixture, layerColor: 0 }] }, /layerColor 必须在 1–255/],
    // --- donut
    ['donut missing center', { entities: [{ type: 'donut', innerDiameter: 10, outerDiameter: 24 }] }, /缺少 center/],
    ['donut center of 1', { entities: [{ ...donutFixture, center: [40] }] }, /center 必须恰好 2 项/],
    ['donut center string', { entities: [{ ...donutFixture, center: ['40', 30] }] }, /center\[0\] 必须是有限数字/],
    ['donut missing innerDiameter', { entities: [{ type: 'donut', center: [40, 30], outerDiameter: 24 }] }, /缺少 innerDiameter/],
    ['donut missing outerDiameter', { entities: [{ type: 'donut', center: [40, 30], innerDiameter: 10 }] }, /缺少 outerDiameter/],
    ['donut null innerDiameter', { entities: [{ ...donutFixture, innerDiameter: null }] }, /缺少 innerDiameter/],
    ['donut inner 0', { entities: [{ ...donutFixture, innerDiameter: 0 }] }, /innerDiameter 必须大于 0/],
    ['donut inner negative', { entities: [{ ...donutFixture, innerDiameter: -2 }] }, /innerDiameter 必须大于 0/],
    ['donut outer negative', { entities: [{ ...donutFixture, outerDiameter: -24 }] }, /outerDiameter 必须大于 0/],
    ['donut inner == outer', { entities: [{ ...donutFixture, innerDiameter: 10, outerDiameter: 10 }] }, /outerDiameter 必须大于 innerDiameter/],
    ['donut inner > outer', { entities: [{ ...donutFixture, innerDiameter: 24, outerDiameter: 10 }] }, /outerDiameter 必须大于 innerDiameter/],
    ['donut string innerDiameter', { entities: [{ ...donutFixture, innerDiameter: '10' }] }, /innerDiameter 必须是有限数字/],
    ['donut Infinity outerDiameter', { entities: [{ ...donutFixture, outerDiameter: Infinity }] }, /outerDiameter 必须是有限数字/],
    ['donut unknown field', { entities: [{ ...donutFixture, radius: 12 }] }, /不接受字段 radius/],
    // --- leader
    ['leader missing points', { entities: [{ type: 'leader', text: 'x' }] }, /缺少 points/],
    ['leader 1 point', { entities: [{ type: 'leader', points: [[15, 15]] }] }, /至少需要 2 个点/],
    ['leader points not array', { entities: [{ type: 'leader', points: '15,15' }] }, /points 必须是/],
    ['leader all coincident', { entities: [{ type: 'leader', points: [[15, 15], [15, 15], [15, 15]] }] }, /不能全部重合/],
    ['leader bad point shape', { entities: [{ type: 'leader', points: [[15], [35, 30]] }] }, /points\[0\] 必须恰好 2 项/],
    ['leader non-numeric coordinate', { entities: [{ type: 'leader', points: [[15, 'a'], [35, 30]] }] }, /points\[0\]\[1\] 必须是有限数字/],
    ['leader NaN coordinate', { entities: [{ type: 'leader', points: [[NaN, 15], [35, 30]] }] }, /必须是有限数字/],
    ['leader text non-string', { entities: [{ type: 'leader', points: [[15, 15], [35, 30]], text: 5 }] }, /text 必须是非空字符串/],
    ['leader text empty', { entities: [{ type: 'leader', points: [[15, 15], [35, 30]], text: '' }] }, /text 必须是非空字符串/],
    ['leader text whitespace only', { entities: [{ type: 'leader', points: [[15, 15], [35, 30]], text: '   ' }] }, /text 必须是非空字符串/],
    ['leader unknown field textHeight', { entities: [{ ...leaderFixture, textHeight: 3 }] }, /不接受字段 textHeight/],
    // --- batch-level
    ['entities empty array', { entities: [] }, /不能为空数组/],
    ['entities not an array', { entities: 'line' }, /必须是数组/],
    ['entities over 1000 items', { entities: Array.from({ length: 1001 }, () => ({ type: 'point', position: [0, 0] })) }, /最多 1000/],
    ['mixed batch: valid old line + invalid new solid', { entities: [{ type: 'line', start: [0, 0], end: [10, 0] }, { type: 'solid', points: [[0, 0], [10, 0], [10, 10]] }] }, /必须恰好 4 个顶点/],
    ['mixed batch: valid new donut + invalid new leader', { entities: [donutFixture, { type: 'leader', points: [[0, 0]] }] }, /至少需要 2 个点/],
    ['index in error message points at the offending entity', { entities: [{ type: 'circle' }, solidFixture, { type: 'solid', points: [] }] }, /entities\[2\] solid/],
  ]
  for (const [label, args, pattern] of invalidDrawCases) {
    const res = tryCall(() => internals.validateToolArgs('cad_draw', args))
    checkTrue(`B reject: ${label}: throws`, !res.ok)
    if (!res.ok) {
      check(`B reject: ${label}: INVALID_ARGUMENT`, res.error?.code, 'INVALID_ARGUMENT')
      checkMatch(`B reject: ${label}: message`, res.error?.message, pattern)
    }
  }
  // old types are NOT host-validated (their per-item semantics stay in the worker)
  for (const [label, spec] of [['line missing coordinates', { type: 'line' }], ['unknown legacy type', { type: 'mystery' }], ['null entity entry', null], ['circle bad radius', { type: 'circle', center: [0, 0], radius: 'x' }]]) {
    const res = tryCall(() => internals.validateToolArgs('cad_draw', { entities: [spec] }))
    checkTrue(`B old-type passthrough (host does not pre-judge): ${label}`, res.ok)
  }

  // ============================================================ C. cad_hatch validation
  console.log('\n--- C. cad_hatch boundary/point/layout validation')
  const validHatchCases = [
    ['point only', { point: [10, 10] }],
    ['point + layout Model', { point: [10, 10], layout: 'Model' }],
    ['point + layout model (case-insensitive)', { point: [10, 10], layout: ' model ' }],
    ['point + full old params', { point: [10, 10], pattern: 'ANSI31', solid: false, scale: 2, angle: 15, layer: 'HATCH', color: 1 }],
    ['boundary single handle', { boundary: ['8A'] }],
    ['boundary multiple handles', { boundary: ['8E', '8F', '90'], pattern: 'ANSI31', scale: 2 }],
    ['boundary multiple + layout Layout1', { boundary: ['h1', 'h2', 'h3'], pattern: 'ANSI31', scale: 2, layout: 'Layout1' }],
    ['boundary + layout Model', { boundary: ['8A'], layout: 'Model' }],
    ['boundary handles with spaces around (trimmed for duplicate check only)', { boundary: [' 8A ', '8B'] }],
    ['boundary + solid fill + color/layer/angle', { boundary: ['8A'], solid: true, layer: 'FILL', color: 7, angle: 45 }],
  ]
  for (const [label, args] of validHatchCases) {
    const res = tryCall(() => internals.validateToolArgs('cad_hatch', args))
    checkTrue(`C valid: ${label}`, res.ok)
    if (!res.ok) console.log('   ->', res.error?.message)
  }
  const invalidHatchCases = [
    ['no point and no boundary', {}, /需要 point/],
    ['point of 1', { point: [10] }, /恰好 2 项/],
    ['point of 3', { point: [10, 20, 30] }, /恰好 2 项/],
    ['point non-numeric', { point: [10, 'x'] }, /point\[1\] 必须是有限数字/],
    ['point NaN', { point: [10, NaN] }, /必须是有限数字/],
    ['point not array', { point: '10,10' }, /必须是 2 个数字的数组/],
    ['boundary empty array', { boundary: [] }, /不能为空数组/],
    ['boundary is a bare string', { boundary: '8A' }, /必须是闭合实体句柄数组/],
    ['boundary is an object', { boundary: { 0: '8A' } }, /必须是闭合实体句柄数组/],
    ['boundary numeric item', { boundary: [123] }, /必须是非空句柄字符串/],
    ['boundary null item', { boundary: [null] }, /必须是非空句柄字符串/],
    ['boundary empty item', { boundary: [''] }, /必须是非空句柄字符串/],
    ['boundary whitespace item', { boundary: ['   '] }, /必须是非空句柄字符串/],
    ['boundary duplicate exact', { boundary: ['8A', '8A'] }, /句柄重复/],
    ['boundary duplicate case-insensitive', { boundary: ['8A', '8a'] }, /句柄重复/],
    ['boundary duplicate with whitespace', { boundary: ['8A', ' 8a '] }, /句柄重复/],
    ['boundary item with quote', { boundary: ['8A"'] }, /非法控制字符或引号/],
    ['boundary more than 500 handles', { boundary: Array.from({ length: 501 }, (_, i) => i.toString(16)) }, /最多 500/],
    ['point and boundary both', { point: [0, 0], boundary: ['8A'] }, /只能传一个/],
    ['point and boundary both + empty array', { point: [0, 0], boundary: [] }, /不能为空数组/],
    ['layout non-string', { boundary: ['8A'], layout: 5 }, /layout 必须是非空布局名字符串/],
    ['layout empty string', { boundary: ['8A'], layout: '' }, /layout 必须是非空布局名字符串/],
    ['layout whitespace only', { boundary: ['8A'], layout: '  ' }, /layout 必须是非空布局名字符串/],
    ['point + layout Layout1 (paper-space point is rejected, boundary only)', { point: [0, 0], layout: 'Layout1' }, /point 模式只支持模型空间/],
    ['point + layout named Model-2 (not Model)', { point: [0, 0], layout: 'Model-2' }, /point 模式只支持模型空间/],
    ['point + layout Layout1 + boundary => point mode rejection wins', { point: [0, 0], boundary: ['8A'], layout: 'Layout1' }, /只能传一个/],
  ]
  for (const [label, args, pattern] of invalidHatchCases) {
    const res = tryCall(() => internals.validateToolArgs('cad_hatch', args))
    checkTrue(`C reject: ${label}: throws`, !res.ok)
    if (!res.ok) {
      check(`C reject: ${label}: INVALID_ARGUMENT`, res.error?.code, 'INVALID_ARGUMENT')
      checkMatch(`C reject: ${label}: message`, res.error?.message, pattern)
    }
  }

  // ============================================================ D. host entry + fake worker
  console.log('\n--- D. __test.runTool + fake PowerShell worker')
  const ws = mkdtempSync(path.join(tempDir, 'ws-valid-'))
  const wsInvalid = path.join(tempDir, 'ws-invalid-must-not-exist')

  clearLog()
  let r = await capture(run(ws, 'cad_draw', { entities: [solidFixture] }))
  checkTrue('D: runTool cad_draw solid succeeds', r.ok)
  if (r.ok) {
    checkDeep('D: solid result created[0] echoes type + handle', r.value.created?.[0], { type: 'solid', handle: 'W1D1H0' })
    check('D: solid result failed is empty', r.value.failed?.length, 0)
    check('D: solid result keeps layout', r.value.layout, 'Model')
    check('D: solid result keeps backup field', r.value.backup, null)
  } else console.log('   ->', r.error?.message)
  let drawLog = logOf('draw')
  check('D: solid made exactly one worker draw request', drawLog.length, 1)
  checkDeep('D: worker received the solid spec unchanged', drawLog[0]?.args?.entities, [solidFixture])
  checkTrue('D: valid draw request still carries a backupDir (backup policy preserved)', typeof drawLog[0]?.args?.backupDir === 'string' && drawLog[0].args.backupDir.includes('备份'))

  clearLog()
  r = await capture(run(ws, 'cad_draw', { entities: [donutFixture] }))
  checkTrue('D: runTool cad_draw donut succeeds', r.ok)
  checkDeep('D: donut result created[0]', r.value?.created?.[0], { type: 'donut', handle: 'W1D2H0' })
  checkDeep('D: worker received the donut spec unchanged', logOf('draw')[0]?.args?.entities, [donutFixture])

  clearLog()
  r = await capture(run(ws, 'cad_draw', { entities: [leaderFixture] }))
  checkTrue('D: runTool cad_draw leader (text) succeeds', r.ok)
  checkDeep('D: leader result created[0]', r.value?.created?.[0], { type: 'leader', handle: 'W1D3H0' })
  checkDeep('D: worker received the leader text unchanged (including Chinese)', logOf('draw')[0]?.args?.entities, [leaderFixture])

  clearLog()
  r = await capture(run(ws, 'cad_draw', { entities: [{ type: 'leader', points: [[0, 0], [20, 10]] }, { type: 'line', start: [0, 0], end: [10, 0] }, solidFixture] }))
  checkTrue('D: mixed new + old batch succeeds (all valid)', r.ok)
  checkDeep('D: mixed batch created types in order', r.value?.created?.map(c => c.type), ['leader', 'line', 'solid'])
  check('D: mixed batch created handles count 3', r.value?.created?.length, 3)
  check('D: mixed batch forwarded all 3 specs', logOf('draw')[0]?.args?.entities?.length, 3)
  checkDeep('D: mixed batch forwarded old line spec unchanged', logOf('draw')[0]?.args?.entities?.[1], { type: 'line', start: [0, 0], end: [10, 0] })

  clearLog()
  r = await capture(run(ws, 'cad_draw', { entities: [{ type: 'line', start: [0, 0], end: [10, 0] }, { type: 'mystery-legacy' }] }))
  checkTrue('D: old-only batch with an unknown legacy type is NOT rejected by the host', r.ok)
  checkDeep('D: old-only batch forwarded verbatim; worker result controls per-item failure', logOf('draw')[0]?.args?.entities, [{ type: 'line', start: [0, 0], end: [10, 0] }, { type: 'mystery-legacy' }])
  check('D: old-only result shape untouched (created/failed/count)', `${Array.isArray(r.value?.created)}|${Array.isArray(r.value?.failed)}|${r.value?.count}`, 'true|true|2')

  // invalid new primitives: zero worker calls, zero workspace/backup/state writes
  const invalidDrawRuns = [
    ['direct solid invalid', { entities: [{ type: 'solid', points: [[0, 0], [1, 1], [2, 2]] }] }, /必须恰好 4 个顶点/],
    ['direct donut invalid', { entities: [{ type: 'donut', center: [0, 0], innerDiameter: 10, outerDiameter: 10 }] }, /outerDiameter 必须大于 innerDiameter/],
    ['direct leader invalid', { entities: [{ type: 'leader', points: [[1, 1], [1, 1]] }] }, /不能全部重合/],
    ['mixed batch old line + invalid new solid', { entities: [{ type: 'line', start: [0, 0], end: [10, 0] }, { type: 'solid', points: [[0, 0], [10, 0]] }] }, /必须恰好 4 个顶点/],
    ['mixed batch valid donut + invalid leader bad text', { entities: [donutFixture, { type: 'leader', points: [[0, 0], [10, 0]], text: 7 }] }, /text 必须是非空字符串/],
    ['mixed batch invalid solid unknown field + valid old circle', { entities: [{ type: 'circle', center: [0, 0], radius: 5 }, { ...solidFixture, bogus: 1 }] }, /不接受字段 bogus/],
  ]
  for (const [label, args, pattern] of invalidDrawRuns) {
    clearLog()
    r = await capture(run(wsInvalid, 'cad_draw', args))
    checkTrue(`D reject-before-write: ${label}: throws`, !r.ok)
    check(`D reject-before-write: ${label}: INVALID_ARGUMENT`, r.error?.code, 'INVALID_ARGUMENT')
    checkMatch(`D reject-before-write: ${label}: message`, r.error?.message, pattern)
    check(`D reject-before-write: ${label}: zero worker requests`, readLog().length, 0)
    checkFalse(`D reject-before-write: ${label}: no workspace created`, existsSync(wsInvalid))
  }

  // hatch valid forwarding
  clearLog()
  r = await capture(run(ws, 'cad_hatch', { boundary: ['h1', 'h2', 'h3'], pattern: 'ANSI31', scale: 2, layout: 'Layout1' }))
  checkTrue('D: cad_hatch multi-boundary + Layout1 succeeds via fake worker', r.ok)
  let hatchLog = logOf('hatch')
  check('D: hatch multi made one worker hatch request', hatchLog.length, 1)
  checkDeep('D: hatch request boundary is the handle array', hatchLog[0]?.args?.boundary, ['h1', 'h2', 'h3'])
  check('D: hatch request layout is forwarded', hatchLog[0]?.args?.layout, 'Layout1')
  check('D: hatch request pattern/scale forwarded', `${hatchLog[0]?.args?.pattern}|${hatchLog[0]?.args?.scale}`, 'ANSI31|2')
  check('D: hatch request has no point in boundary mode', hatchLog[0]?.args?.point === undefined, true)
  check('D: hatch result space reflects the worker-reported layout', r.value?.space, 'Layout1')
  check('D: hatch result keeps handles/created/modelSpaceCount/undoMarked fields', `${r.value?.handles?.[0]}|${r.value?.created}|${r.value?.modelSpaceCount}|${r.value?.undoMarked}`, 'W1H6|1|0|true')
  checkTrue('D: valid hatch request still carries a backupDir (backup policy preserved)', typeof hatchLog[0]?.args?.backupDir === 'string' && hatchLog[0].args.backupDir.includes('备份'))

  clearLog()
  r = await capture(run(ws, 'cad_hatch', { boundary: ['8A'], pattern: 'ANSI31', scale: 2 }))
  hatchLog = logOf('hatch')
  checkTrue('D: cad_hatch old single-handle boundary still succeeds', r.ok)
  checkDeep('D: single-boundary request forwards boundary [handle]', hatchLog[0]?.args?.boundary, ['8A'])
  check('D: single-boundary request (no layout) omits layout', hatchLog[0]?.args?.layout === undefined, true)
  check('D: single-boundary result space Model', r.value?.space, 'Model')

  clearLog()
  r = await capture(run(ws, 'cad_hatch', { boundary: ['8A'], solid: true, layer: 'FILL', color: 3, angle: 45 }))
  hatchLog = logOf('hatch')
  checkTrue('D: cad_hatch solid fill passes unchanged', r.ok)
  checkDeep('D: solid/scale/angle/layer/color forwarded', { solid: hatchLog[0]?.args?.solid, layer: hatchLog[0]?.args?.layer, color: hatchLog[0]?.args?.color, angle: hatchLog[0]?.args?.angle, scale: hatchLog[0]?.args?.scale }, { solid: true, layer: 'FILL', color: 3, angle: 45, scale: undefined })

  clearLog()
  r = await capture(run(ws, 'cad_hatch', { point: [5, 5], pattern: 'ANSI31' }))
  hatchLog = logOf('hatch')
  checkTrue('D: cad_hatch point mode still succeeds', r.ok)
  checkDeep('D: point mode forwards point only', { point: hatchLog[0]?.args?.point, boundary: hatchLog[0]?.args?.boundary, layout: hatchLog[0]?.args?.layout }, { point: [5, 5], boundary: undefined, layout: undefined })
  check('D: point mode result space Model', r.value?.space, 'Model')

  clearLog()
  r = await capture(run(ws, 'cad_hatch', { point: [5, 5], layout: 'Model' }))
  hatchLog = logOf('hatch')
  checkTrue('D: cad_hatch point + layout Model succeeds', r.ok)
  check('D: point + layout Model forwards layout Model', hatchLog[0]?.args?.layout, 'Model')

  const invalidHatchRuns = [
    ['boundary=[]', { boundary: [] }, /不能为空数组/],
    ['boundary duplicates', { boundary: ['8A', '8a'] }, /句柄重复/],
    ['boundary non-string', { boundary: [123] }, /必须是非空句柄字符串/],
    ['boundary is string (not array)', { boundary: '8A' }, /必须是闭合实体句柄数组/],
    ['point + boundary', { point: [0, 0], boundary: ['8A'] }, /只能传一个/],
    ['point + layout Layout1', { point: [0, 0], layout: 'Layout1' }, /point 模式只支持模型空间/],
    ['layout non-string', { boundary: ['8A'], layout: 5 }, /layout 必须是非空布局名字符串/],
    ['layout empty', { boundary: ['8A'], layout: '' }, /layout 必须是非空布局名字符串/],
    ['neither point nor boundary', { pattern: 'ANSI31' }, /需要 point/],
  ]
  for (const [label, args, pattern] of invalidHatchRuns) {
    clearLog()
    r = await capture(run(wsInvalid, 'cad_hatch', args))
    checkTrue(`D hatch reject-before-write: ${label}: throws`, !r.ok)
    check(`D hatch reject-before-write: ${label}: INVALID_ARGUMENT`, r.error?.code, 'INVALID_ARGUMENT')
    checkMatch(`D hatch reject-before-write: ${label}: message`, r.error?.message, pattern)
    check(`D hatch reject-before-write: ${label}: zero worker requests`, readLog().length, 0)
    checkFalse(`D hatch reject-before-write: ${label}: no workspace created`, existsSync(wsInvalid))
  }

  // backup policy stays: both write tools always backup unless global switch
  check('D: shouldBackup cad_draw still true', typeof internals.shouldBackup === 'function' && internals.shouldBackup('cad_draw', {}, false) === true, true)
  check('D: backup policy tools list still includes cad_draw/cad_hatch', typeof internals.backupPolicyTools === 'function' && ['cad_draw', 'cad_hatch'].every(name => internals.backupPolicyTools().includes(name)), true)

  // ============================================================ E. worker statics
  console.log('\n--- E. worker static wiring')
  const workerText = readFileSync(path.join(root, 'cad-worker.ps1'), 'ascii')
  const opDrawBody = /function Op-Draw[^\n]*\{[\s\S]*?\n\}/.exec(workerText)?.[0] ?? ''
  checkTrue('E: Op-Draw body present', opDrawBody.length > 0)
  const prevalidateAt = opDrawBody.indexOf('$null = Get-NewPrimitiveGeometry -Spec $spec')
  const drawBackupAt = opDrawBody.indexOf('Backup-Document -Document $doc')
  const drawMarkAt = opDrawBody.indexOf('StartUndoMark')
  checkTrue('E: Op-Draw pre-validates every new primitive before backup', prevalidateAt > 0 && prevalidateAt < drawBackupAt)
  checkTrue('E: Op-Draw pre-validation precedes the undo mark', prevalidateAt < drawMarkAt)
  checkTrue('E: Op-Draw still wraps the batch in StartUndoMark/EndUndoMark', opDrawBody.includes('StartUndoMark') && opDrawBody.includes('EndUndoMark'))
  checkTrue('E: Op-Draw passes the resolved layout to New-Entity', opDrawBody.includes('-LayoutName $spaceState.LayoutName'))
  const newEntityBody = /function New-Entity \{[\s\S]*?\n\}/.exec(workerText)?.[0] ?? ''
  checkTrue('E: New-Entity has solid/donut/leader branches', newEntityBody.includes("'solid' {") && newEntityBody.includes("'donut' {") && newEntityBody.includes("'leader' {"))
  checkTrue('E: New-Entity keeps every legacy branch (line/circle/arc/polyline/text/mtext/point/block/dim)', ['line', 'circle', 'arc', 'polyline', 'text', 'mtext', 'point', 'block', 'dim'].every(kind => newEntityBody.includes(`'${kind}' {`)))
  checkTrue('E: New-Entity uses native AddSolid through LISP (not LINE/TEXT composition)', workerText.includes("'vla-AddSolid") && workerText.includes('(vlax-3d-point '))
  checkTrue('E: solid passes the boundary order as p0,p1,p3,p2 (AddSolid Point3 diagonal convention)', workerText.includes('foreach ($index in @(0, 1, 3, 2))'))
  checkTrue('E: donut uses closed LWPOLYLINE + SetBulge 1.0 + ConstantWidth', workerText.includes('vla-put-Closed') && workerText.includes('vla-SetBulge') && workerText.includes('vla-put-ConstantWidth') && workerText.includes('$midRadius = ($outerRadius + $innerRadius) / 2.0') && workerText.includes('$ringWidth = $outerRadius - $innerRadius'))
  checkTrue('E: leader uses native vla-AddLeader + vla-AddMText', workerText.includes("'vla-AddLeader") && workerText.includes("'vla-AddMText"))
  checkTrue('E: leader restores the exact vertices with entmod after AddLeader', workerText.includes("'entmod") && workerText.includes('could not restore the leader vertices'))
  checkTrue('E: worker validator rejects unknown fields (allowed list)', workerText.includes('does not accept field') && workerText.includes("$allowed = @('type', 'layer', 'layerColor', 'color', 'linetype', 'lineweight')"))
  const hatchBody = /function Op-Hatch \{[\s\S]*?\n\}/.exec(workerText)?.[0] ?? ''
  checkTrue('E: Op-Hatch body present', hatchBody.length > 0)
  const planAt = hatchBody.indexOf('Get-HatchBoundaryPlan -Document $doc -Boundary $a.boundary')
  const hatchBackupAt = hatchBody.indexOf('Backup-Document -Document $doc')
  const hatchMarkAt = hatchBody.indexOf('StartUndoMark')
  checkTrue('E: Op-Hatch validates boundaries/topology before backup', planAt > 0 && planAt < hatchBackupAt)
  checkTrue('E: Op-Hatch resolves the layout before backup', hatchBody.indexOf('Get-DrawSpace -Document $doc -LayoutName $requestedLayout') > 0 && hatchBody.indexOf('Get-DrawSpace -Document $doc -LayoutName $requestedLayout') < hatchBackupAt)
  checkTrue('E: Op-Hatch starts/ends an undo mark around the whole creation', hatchMarkAt > hatchBackupAt && hatchBody.includes('EndUndoMark'))
  checkTrue('E: Op-Hatch returns undoMarked', hatchBody.includes('undoMarked      = $undoMarked'))
  checkTrue('E: Op-Hatch returns the resolved space, not a hard-coded Model', hatchBody.includes('$spaceName = [string]$spaceState.LayoutName') && hatchBody.includes('space           = $spaceName'))
  checkTrue('E: Op-Hatch supports multiple outer and inner loops', workerText.includes('vla-appendouterloop') && workerText.includes('vla-appendinnerloop') && workerText.includes('function New-HatchLoopCallCode'))
  checkTrue('E: Op-Hatch deletes the new layer again on failure', hatchBody.includes('if (-not $layerExisted)') && hatchBody.includes('$createdLayer.Delete()'))
  checkTrue('E: Op-Hatch deletes a half-built hatch on failure (LISP cleanup + area/loop check)', workerText.includes('the hatch could not be created from the given boundaries; it was removed') && workerText.includes('(vla-get-NumberOfLoops *dsh-h-h*) __LOOPCOUNT__'))
  checkTrue('E: boundary validation rejects repeated handles case-insensitively', workerText.includes('is repeated (handles are compared case-insensitively)'))
  checkTrue('E: boundary validation checks target-space ownership', workerText.includes('is not in the target space'))
  checkTrue('E: boundary validation checks closed polylines/splines and allowed types', workerText.includes('is not closed; close the polyline first') && workerText.includes('boundary must be a closed polyline, circle, ellipse, spline or region'))
  checkTrue('E: topology check rejects overlapping/touching loops', workerText.includes('overlap or touch; nested loops must lie strictly inside or strictly outside each other'))
  checkTrue('E: topology classifies by containment depth (even outer, odd inner)', workerText.includes('if (($depth[$i] % 2) -eq 0) { $outer.Add($loops[$i].Handle) } else { $inner.Add($loops[$i].Handle) }'))
  checkTrue('E: paper-space HATCH is created in the layout block via vla-get-block', workerText.includes("(vla-get-block (vla-item (vla-get-layouts ' + $DocSymbol + ') ' + (Format-LispString $LayoutName) + '))"))
  checkTrue('E: point mode stays model-space only and is rejected with a non-Model layout', workerText.includes('point mode only supports model space'))
  checkTrue('E: old point-mode LISP block is preserved verbatim', workerText.includes('(command "_.-HATCH" *dsh-h-pt* ""') && workerText.includes('(setq *dsh-h-oldtile* (getvar "TILEMODE"))'))
  checkTrue('E: Ops table still has exactly 42 worker op entries (no new op)', (workerText.match(/^\s*'[a-z_]+' \{ \$data = Op-/gm) ?? []).length === 42)
  checkTrue('E: other tools backup code was not touched (Op-Clean/Op-Edit Backup-Document call sites remain)', workerText.includes('function Op-Clean') && workerText.includes('function Op-Edit'))

  // PowerShell parse (both engines, no execution)
  const parseScript = path.join(tempDir, 'parse-check.ps1')
  writeFileSync(parseScript, [
    '$tokens = $null; $errors = $null',
    '[void][System.Management.Automation.Language.Parser]::ParseFile($env:W1_PARSE_TARGET, [ref]$tokens, [ref]$errors)',
    'if ($errors.Count -eq 0) { Write-Output "PARSE_OK" } else { $errors | Select-Object -First 5 | ForEach-Object { Write-Output ("ERR " + $_.Extent.StartLineNumber + ": " + $_.Message) }; exit 1 }',
  ].join('\r\n'), 'ascii')
  for (const engine of ['powershell.exe', 'pwsh']) {
    const probe = spawnSync(engine, ['-NoProfile', '-NonInteractive', '-Command', 'exit 0'], { windowsHide: true, timeout: 30000 })
    if (engine === 'pwsh' && probe.status !== 0) continue
    const parsed = spawnSync(engine, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', parseScript], {
      encoding: 'utf8', windowsHide: true, timeout: 60000,
      env: { ...process.env, W1_PARSE_TARGET: path.join(root, 'cad-worker.ps1') },
    })
    check(`${engine}: cad-worker.ps1 parses without syntax errors`, String(parsed.stdout ?? '').trim(), 'PARSE_OK')
  }

  // ============================================================ F. LISP static
  console.log('\n--- F. LISP library hygiene')
  const lspPath = path.join(root, 'lisp', 'lib', 'dsh-primitives.lsp')
  checkTrue('F: lisp/lib/dsh-primitives.lsp exists', existsSync(lspPath))
  const lspBytes = existsSync(lspPath) ? readFileSync(lspPath) : Buffer.alloc(0)
  const lspText = lspBytes.toString('latin1')
  checkTrue('F: library is ASCII-only (every byte < 128)', lspBytes.length > 0 && lspBytes.every(byte => byte < 128))
  // parenthesis + string scanner (AutoLISP: ; comments, "..." strings with backslash escapes)
  let depth = 0; let minDepth = 0; let inString = false; let unterminatedAt = -1; let badLine = -1; let line = 1
  for (let i = 0; i < lspText.length; i += 1) {
    const ch = lspText[i]
    if (ch === '\n') { line += 1; continue }
    if (inString) {
      if (ch === '\\') { i += 1; continue }
      if (ch === '"') inString = false
      continue
    }
    if (ch === ';') { while (i < lspText.length && lspText[i] !== '\n') i += 1; line += 1; continue }
    if (ch === '"') { inString = true; continue }
    if (ch === '(') depth += 1
    if (ch === ')') { depth -= 1; if (depth < minDepth) { minDepth = depth; badLine = line } }
  }
  if (inString) unterminatedAt = line
  check('F: parenthesis depth returns to 0', depth, 0)
  check('F: no negative parenthesis depth', minDepth, 0)
  check('F: no unterminated string', unterminatedAt, -1)
  if (badLine > 0) console.log('   first negative depth at line', badLine)
  for (const fn of ['dsh:solid', 'dsh:donut', 'dsh:leader', 'dsh:hatch']) {
    const re = new RegExp(`\\(defun ${fn.replace(':', '\\:')} \\(`)
    checkTrue(`F: defines public function ${fn}`, re.test(lspText))
  }
  checkTrue('F: header comment documents the four function contracts', ['(dsh:solid points)', '(dsh:donut center innerDiameter outerDiameter)', '(dsh:leader points [text])', '(dsh:hatch handles pattern scale'].every(sig => lspText.includes(sig)))
  checkTrue('F: uses native ActiveX constructors (AddSolid/AddLightWeightPolyline/AddLeader/AddMText/AddHatch)', ['\'vla-AddSolid', '\'vla-AddLightWeightPolyline', '\'vla-AddLeader', '\'vla-AddMText', '\'vla-AddHatch'].every(name => lspText.includes(name)))
  checkTrue('F: does not send interactive command prompts (no (command ...))', !/\(command[\s)]/.test(lspText.replace(/;[^\n]*/g, '')))
  checkTrue('F: hatch classifies outer before inner (AppendOuterLoop pass then AppendInnerLoop pass)', lspText.indexOf('vla-AppendOuterLoop') > 0 && lspText.indexOf('vla-AppendInnerLoop') > lspText.indexOf('vla-AppendOuterLoop'))
  checkTrue('F: hatch accepts a layout name and resolves the layout Block', lspText.includes('(vla-get-Block blk)') && lspText.includes('vla-get-Layouts'))
  checkTrue('F: library prints a load banner', lspText.includes('dsh-primitives loaded'))

  // ============================================================ G. packaging
  console.log('\n--- G. packaging regression')
  const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'))
  checkTrue('G: package.json files includes a lisp entry', Array.isArray(pkg.files) && pkg.files.some(entry => entry === 'lisp' || entry === 'lisp/' || entry.startsWith('lisp/')))
  checkTrue('G: package.json test:offline includes this suite', String(pkg.scripts?.['test:offline'] ?? '').includes('node scripts/test-v0520-primitives.mjs'))
  const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm'
  const packed = spawnSync(npmCmd, ['pack', '--dry-run', '--json', '--ignore-scripts'], {
    cwd: root, encoding: 'utf8', windowsHide: true, timeout: 180000, shell: process.platform === 'win32',
  })
  let packedFiles = []
  try {
    const parsed = JSON.parse(String(packed.stdout ?? ''))
    packedFiles = (Array.isArray(parsed) ? parsed[0] : parsed)?.files?.map(file => file.path) ?? []
  } catch { packedFiles = [] }
  if (packed.status === 0 && packedFiles.length > 0) {
    checkTrue('G: npm pack --dry-run exits 0', true)
    checkTrue('G: npm tarball file list includes lisp/lib/dsh-primitives.lsp', packedFiles.includes('lisp/lib/dsh-primitives.lsp'))
    checkTrue('G: npm tarball still includes the worker and index.js', packedFiles.includes('cad-worker.ps1') && packedFiles.includes('index.js'))
  } else {
    report(false, 'G: npm pack --dry-run produced a file list', `status=${packed.status} stderr=${String(packed.stderr ?? '').slice(0, 400)}`)
  }
} catch (error) {
  report(false, `unexpected suite error: ${error?.stack ?? error}`)
} finally {
  cleanup()
  await new Promise(resolve => setTimeout(resolve, 350))
  try { rmSync(tempDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 }) } catch { /* best effort */ }
}

console.log(`\nW1 PRIMITIVES OFFLINE: ${passed}/${total}`)
if (failures > 0) {
  console.error(`${failures} test(s) failed`)
  process.exit(1)
}
process.exit(0)
