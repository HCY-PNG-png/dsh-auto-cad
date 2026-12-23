#!/usr/bin/env node
/**
 * v0.52.0-13 内核与前置原语测试总验收（runId: v0520-w4-13-regression）
 *
 * 自包含纯 ESM 离线回归：
 *   - 只用 Node 内建、随包产品模块、公开 __test 接口与随包 04 正例夹具；
 *   - 不启动 AutoCAD/COM/worker、不联网、不读 中间/ 金样；
 *   - 旧 11 型金样期望内嵌于本文件；所有可变写入只在 os.tmpdir() 隔离目录；
 *   - 默认只写 stdout；--report=<path> 才落盘机器可读摘要。
 *
 * 用法：node scripts/test-v0520-regression.mjs [--report=<path>]
 */
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import * as D from '../lib/drawing/index.js'
import * as IR from '../lib/drawing/ir/index.js'
import * as P from '../lib/drawing/project/index.js'
import * as V from '../lib/view/index.js'
import * as A from '../lib/adapters/index.js'
import * as G from '../lib/geometry/index.js'
import * as Parts from '../parts/index.js'
import { DEMO_WIDGET_TYPE, createDemoWidgetAdapter } from '../lib/adapters/examples/demo-widget.js'
import { placeEntities, polyline as helperPolyline } from '../parts/helpers.js'
import { gearOutline } from '../parts/involute.js'

const RUN_ID = 'v0520-w4-13-regression'
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const tmpRoot = os.tmpdir()
const baseTmp = mkdtempSync(path.join(tmpRoot, 'dsh-cad-w4-13-regression-'))
const fakeWorker = path.join(baseTmp, 'fake-worker-must-never-run.ps1')
const workerMarker = path.join(baseTmp, 'worker-called.marker')
writeFileSync(fakeWorker, [
  `Set-Content -LiteralPath '${workerMarker.replaceAll("'", "''")}' -Value 'called' -Encoding utf8`,
  `Write-Output '{"ok":false,"error":"W4-13 fake worker must never be called"}'`,
  '',
].join('\n'), 'utf8')

const ENV_KEYS = [
  'DSH_AUTO_CAD_WORKER', 'DSH_AUTO_CAD_NO_DAEMON', 'DSH_AUTO_CAD_NO_TEMP_CLEANUP',
  'DSH_AUTO_CAD_TOOLSET', 'DSH_AUTO_CAD_OUTPUT_DIR',
]
const savedEnv = Object.fromEntries(ENV_KEYS.map(key => [
  key, Object.prototype.hasOwnProperty.call(process.env, key) ? process.env[key] : undefined,
]))
function restoreEnv() {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key]
    else process.env[key] = savedEnv[key]
  }
}
// workerPath 在 index.js 模块求值时捕获：先安装只会落 marker 的假 worker，再动态 import。
process.env.DSH_AUTO_CAD_WORKER = fakeWorker
process.env.DSH_AUTO_CAD_NO_DAEMON = '1'
process.env.DSH_AUTO_CAD_NO_TEMP_CLEANUP = '1'
delete process.env.DSH_AUTO_CAD_TOOLSET
delete process.env.DSH_AUTO_CAD_OUTPUT_DIR

// ---------------------------------------------------------------------------
// 结果记录 / 断言原语
// ---------------------------------------------------------------------------
const groups = []
let currentGroup = null
let passed = 0
let failed = 0
let fatalError = null
const metrics = {
  envelopes: {
    successSamples: [],
    failureSamples: [],
    successTypicalChars: null,
    successMaxChars: null,
    failureTypicalChars: null,
    failureMaxChars: null,
    maxErrorItemChars: null,
    errorPreviewLimit: 5,
  },
  determinism: { childRuns: [] },
  legacy: {},
  writeScope: { tempRoot: tmpRoot, cleaned: null },
}
function observeEnvelope(kind, label, envelope) {
  const chars = prettyChars(envelope)
  const errors = Array.isArray(envelope?.errors) ? envelope.errors : []
  const itemMax = errors.reduce((max, error) => Math.max(max, compactChars(error)), 0)
  const sample = {
    label, chars, errorCount: envelope?.errorCount ?? 0, errorsShown: errors.length, maxErrorItemChars: itemMax,
  }
  metrics.envelopes[`${kind}Samples`].push(sample)
  metrics.envelopes[`${kind}MaxChars`] = Math.max(metrics.envelopes[`${kind}MaxChars`] ?? 0, chars)
  metrics.envelopes.maxErrorItemChars = Math.max(metrics.envelopes.maxErrorItemChars ?? 0, itemMax)
  return chars
}

function roundMs(value) { return Math.round(value * 1000) / 1000 }
function show(value, max = 240) {
  let text
  try { text = typeof value === 'string' ? JSON.stringify(value) : JSON.stringify(value) } catch { text = String(value) }
  if (text === undefined) text = String(value)
  return text.length > max ? `${text.slice(0, max)}…(${text.length})` : text
}
function record(ok, label, detail = '') {
  if (!currentGroup) {
    console.log(`${ok ? 'ok' : 'FAIL'} - ${label}${ok ? '' : ` :: ${detail}`}`)
    if (ok) passed += 1
    else failed += 1
    return
  }
  currentGroup.assertions += 1
  if (ok) {
    currentGroup.passed += 1
    passed += 1
  } else {
    currentGroup.failed += 1
    failed += 1
    const message = `${label}${detail ? ` :: ${detail}` : ''}`
    currentGroup.failures.push(message)
    console.log(`FAIL - ${message.slice(0, 1200)}`)
    return
  }
  console.log(`ok - ${label}`)
}
function check(label, actual, expected) {
  const ok = Object.is(actual, expected)
  record(ok, label, ok ? '' : `expected ${show(expected)}, got ${show(actual)}`)
  return ok
}
function checkTrue(label, value, detail = '') {
  const ok = value === true
  record(ok, label, ok ? '' : (detail || `expected true, got ${show(value)}`))
  return ok
}
function checkFalse(label, value, detail = '') {
  const ok = value === false
  record(ok, label, ok ? '' : (detail || `expected false, got ${show(value)}`))
  return ok
}
function checkDeep(label, actual, expected) {
  const ok = isDeepStrictEqual(actual, expected)
  record(ok, label, ok ? '' : `expected ${show(expected)}, got ${show(actual)}`)
  return ok
}
function checkMatch(label, text, regex) {
  const ok = typeof text === 'string' && regex.test(text)
  record(ok, label, ok ? '' : `text did not match ${regex}: ${show(text)}`)
  return ok
}
function checkClose(label, actual, expected, tolerance) {
  const ok = Number.isFinite(actual) && Math.abs(actual - expected) <= tolerance
  record(ok, label, ok ? '' : `expected ${expected} ± ${tolerance}, got ${actual}`)
  return ok
}
async function group(name, fn) {
  currentGroup = { name, assertions: 0, passed: 0, failed: 0, failures: [], durationMs: 0 }
  groups.push(currentGroup)
  console.log(`\n# ${name}`)
  const t0 = performance.now()
  try {
    await fn()
  } catch (error) {
    record(false, `[${name}] 组执行异常`, `${error?.stack ?? error}`)
  }
  currentGroup.durationMs = roundMs(performance.now() - t0)
  currentGroup = null
}

const clone = value => structuredClone(value)
const sha256 = text => createHash('sha256').update(text, 'utf8').digest('hex')
const prettyChars = value => JSON.stringify(value, null, 2).length
const compactChars = value => JSON.stringify(value).length
const sorted = values => [...values].sort()
const sameSorted = (a, b) => JSON.stringify(sorted(a)) === JSON.stringify(sorted(b))

// ---------------------------------------------------------------------------
// 项目输入：最小自造项目 + 随包 full-valid 正例（不读 中间/ 证据或未随包夹具）
// ---------------------------------------------------------------------------
const MINIMAL_PROJECT = {
  schema: 'drawing-project/1',
  specVersion: '1.0',
  projectId: 'sample-plate',
  units: 'mm',
  sources: [{ id: 'src:confirmed-design', kind: 'human-confirmed', confirmed: true, reference: '设计输入确认单 rev.A' }],
  sheet: {
    paper: 'A4',
    orientation: 'landscape',
    scale: { numerator: 1, denominator: 1 },
    titleBlock: { title: '底板零件图', drawingNo: 'DEMO-001' },
  },
  partDefinitions: [{
    id: 'part:base-plate',
    type: 'customProfile',
    parameterVersion: '1.0',
    parameters: { outer: [[0, 0], [100, 0], [100, 60], [0, 60]], holes: [] },
    material: { grade: 'Q235A', standard: 'GB/T 700-2006' },
    sourceRef: 'src:confirmed-design',
  }],
  instances: [{
    id: 'inst:base-plate-01', partRef: 'part:base-plate', position: [0, 0], rotationDeg: 0, quantity: 1,
  }],
  mates: [],
  constraints: [],
  views: [{
    id: 'view:front', kind: 'front', instanceRefs: ['inst:base-plate-01'], origin: [80, 80],
    rotationDeg: 0, scale: { numerator: 1, denominator: 1 },
  }],
  annotations: [],
  bom: { rows: [] },
  technicalRequirements: [],
}
const FULL_FIXTURE_PATH = path.join(root, 'lib/drawing/contract/fixtures/full-valid.json')
const FULL_PROJECT = JSON.parse(readFileSync(FULL_FIXTURE_PATH, 'utf8'))
const FULL_PROJECT_HASH = '9afc6936c9405d42976c01af49bae6a4dded450eac7543e591204b9c8849457e'

function demoProject(overrides = {}) {
  const project = clone(MINIMAL_PROJECT)
  project.projectId = 'demo-widget'
  project.sheet.titleBlock = { title: '外部适配器演示件', drawingNo: 'DEMO-WIDGET-001' }
  project.partDefinitions = [{
    id: 'part:demo-widget',
    type: DEMO_WIDGET_TYPE,
    parameterVersion: '1.0',
    parameters: {
      outer: [[0, 0], [40, 0], [40, 20], [20, 30], [0, 20]],
      mountingHoles: [[8, 8]],
      finish: '阳极氧化',
    },
    material: { grade: '6061-T6', standard: 'GB/T 3190-2020' },
    sourceRef: 'src:confirmed-design',
  }]
  project.instances = [{
    id: 'inst:demo-widget-01', partRef: 'part:demo-widget', position: [7, 11], rotationDeg: 0, quantity: 1,
  }]
  project.views = [{
    id: 'view:front', kind: 'front', instanceRefs: ['inst:demo-widget-01'], origin: [50, 60],
    rotationDeg: 0, scale: { numerator: 1, denominator: 1 },
  }]
  return Object.assign(project, overrides)
}

// ---------------------------------------------------------------------------
// 通用错误断言语义辅助
// ---------------------------------------------------------------------------
function errorKeys(error) {
  return Object.hasOwn(error ?? {}, 'objectId') ? ['code', 'hint', 'message', 'objectId', 'path'] : ['code', 'hint', 'message', 'path']
}
function checkStandardErrorShape(label, error) {
  const keys = Object.keys(error ?? {}).sort()
  check(`${label}: 错误键恰为五字段且 objectId 可选`, JSON.stringify(keys), JSON.stringify(errorKeys(error)))
  checkTrue(`${label}: message 以 [code] 开头且非空`, typeof error?.message === 'string' && error.message.startsWith(`[${error.code}] `) && error.message.length > 0)
  checkTrue(`${label}: hint 非空`, typeof error?.hint === 'string' && error.hint.length > 0)
  if (Object.hasOwn(error ?? {}, 'objectId')) {
    checkTrue(`${label}: objectId 为非空稳定 ID`, typeof error.objectId === 'string' && error.objectId.length > 0)
  }
}
function expectError(label, result, expected) {
  const errors = Array.isArray(result) ? result : (Array.isArray(result?.errors) ? result.errors : [])
  if (expected.count !== undefined) check(`${label}: errorCount/${expected.count}`, errors.length, expected.count)
  const error = errors.find(item => item?.code === expected.code && item?.path === expected.path
    && (expected.objectId === undefined || item?.objectId === expected.objectId))
  checkTrue(`${label}: 命中 ${expected.code} @ ${expected.path}${expected.objectId ? ` (${expected.objectId})` : ''}`, Boolean(error),
    `errors=${show(errors.map(e => ({ code: e.code, path: e.path, objectId: e.objectId })))}`)
  if (!error) return null
  check(`${label}: code`, error.code, expected.code)
  check(`${label}: path`, error.path, expected.path)
  if (expected.objectId !== undefined) check(`${label}: objectId`, error.objectId, expected.objectId)
  else checkTrue(`${label}: 无 objectId`, !Object.hasOwn(error, 'objectId'), `got ${show(error.objectId)}`)
  checkStandardErrorShape(label, error)
  return error
}
function expectThrows(label, fn, code = 'INVALID_ARGUMENT') {
  let thrown = null
  let returned
  let didThrow = false
  try { returned = fn() } catch (error) { didThrow = true; thrown = error }
  checkTrue(`${label}: 抛出结构化错误`, didThrow, `returned ${show(returned)}`)
  if (!didThrow) return null
  if (code) check(`${label}: code=${code}`, thrown?.code, code)
  checkTrue(`${label}: Error.message 非空`, typeof thrown?.message === 'string' && thrown.message.length > 0)
  return thrown
}
function expectGeometryError(label, fn, expected) {
  let thrown = null
  let returned
  let didThrow = false
  try { returned = fn() } catch (error) { didThrow = true; thrown = error }
  checkTrue(`${label}: 抛出`, didThrow, `返回了 ${show(returned)}`)
  if (!didThrow) {
    checkFalse(`${label}: 无部分结果（本应失败）`, returned === undefined)
    return null
  }
  checkTrue(`${label}: name=GeometryError 且 instanceof Error/GeometryError`, thrown?.name === 'GeometryError'
    && thrown instanceof Error && thrown instanceof G.GeometryError)
  check(`${label}: code`, thrown.code, expected.code)
  check(`${label}: path`, thrown.path, expected.path)
  if (expected.objectId !== undefined) check(`${label}: objectId`, thrown.objectId, expected.objectId)
  else checkTrue(`${label}: 无自有 objectId`, !Object.hasOwn(thrown, 'objectId'))
  const json = typeof thrown.toJSON === 'function' ? thrown.toJSON() : null
  check(`${label}: toJSON 键`, JSON.stringify(Object.keys(json ?? {}).sort()), JSON.stringify(errorKeys(json)))
  checkTrue(`${label}: toJSON 保留 code/path/message/hint${expected.objectId !== undefined ? '/objectId' : ''}`,
    json?.code === thrown.code && json?.path === thrown.path && json?.message === thrown.message
    && json?.hint === thrown.hint && json.message.length > 0 && json.hint.length > 0
    && (expected.objectId === undefined || json.objectId === expected.objectId))
  checkTrue(`${label}: 错误对象不带部分几何结果字段`, !('regions' in thrown) && !('area' in thrown)
    && !('contours' in thrown) && !('points' in thrown) && returned === undefined)
  return thrown
}

// ---------------------------------------------------------------------------
// 几何独立 oracle：Shoelace、射线法成员、单位格点、曲线残差与固定种子 PRNG
// （不调用 lib/geometry 的内部函数，避免自证。）
// ---------------------------------------------------------------------------
const rect = (x0, y0, x1, y1) => [[x0, y0], [x1, y0], [x1, y1], [x0, y1]]
function shoelace(ring) {
  let twice = 0
  for (let index = 0; index < ring.length; index += 1) {
    const [x1, y1] = ring[index]
    const [x2, y2] = ring[(index + 1) % ring.length]
    twice += x1 * y2 - x2 * y1
  }
  return twice / 2
}
function polygonArea(ring) { return Math.abs(shoelace(ring)) }
function pointInRing(point, ring) {
  const [x, y] = point
  let inside = false
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i, i += 1) {
    const [xi, yi] = ring[i]
    const [xj, yj] = ring[j]
    const crosses = ((yi > y) !== (yj > y)) && (x < ((xj - xi) * (y - yi)) / (yj - yi) + xi)
    if (crosses) inside = !inside
  }
  return inside
}
function pointInRegion(point, region) {
  return pointInRing(point, region.outer) && !region.holes.some(hole => pointInRing(point, hole))
}
function pointInSet(point, set) { return set.regions.some(region => pointInRegion(point, region)) }
function gridArea(set, xMin, xMax, yMin, yMax) {
  let count = 0
  for (let x = xMin; x < xMax; x += 1) {
    for (let y = yMin; y < yMax; y += 1) {
      if (pointInSet([x + 0.5, y + 0.5], set)) count += 1
    }
  }
  return count
}
function gridMismatches(set, predicate, xMin, xMax, yMin, yMax) {
  let mismatches = 0
  for (let x = xMin; x < xMax; x += 1) {
    for (let y = yMin; y < yMax; y += 1) {
      const point = [x + 0.5, y + 0.5]
      if (Boolean(predicate(point)) !== pointInSet(point, set)) mismatches += 1
    }
  }
  return mismatches
}
function isCanonicalRing(ring, sign = 1) {
  if (!Array.isArray(ring) || ring.length < 3) return false
  if (!ring.every(point => Array.isArray(point) && point.length === 2 && point.every(Number.isFinite))) return false
  if (ring.some((point, index) => {
    const next = ring[(index + 1) % ring.length]
    return point[0] === next[0] && point[1] === next[1]
  })) return false
  const first = ring[0]
  if (ring.some(point => point[0] < first[0] || (point[0] === first[0] && point[1] < first[1]))) return false
  const area = shoelace(ring)
  return sign > 0 ? area > 0 : area < 0
}
function isCanonicalRegionSet(set) {
  try {
    if (!set || !Array.isArray(set.regions) || !Number.isFinite(set.area)) return false
    const areaSum = set.regions.reduce((sum, region) => sum + region.area, 0)
    if (Math.abs(areaSum - set.area) > 1e-6 * Math.max(1, Math.abs(set.area))) return false
    return set.regions.every(region => {
      if (!isCanonicalRing(region.outer, 1) || !region.holes.every(hole => isCanonicalRing(hole, -1))) return false
      if (!isDeepStrictEqual(G.normalizeContour(region.outer), region.outer)) return false
      if (!region.holes.every(hole => isDeepStrictEqual(G.normalizeContour(hole, { orientation: 'cw' }), hole))) return false
      const computed = polygonArea(region.outer) - region.holes.reduce((sum, hole) => sum + polygonArea(hole), 0)
      return Math.abs(computed - region.area) <= 1e-6 * Math.max(1, Math.abs(region.area))
    })
  } catch { return false }
}
function distPointSegment(point, start, end) {
  const vx = end[0] - start[0]
  const vy = end[1] - start[1]
  const lengthSquared = vx * vx + vy * vy
  let t = lengthSquared === 0 ? 0 : ((point[0] - start[0]) * vx + (point[1] - start[1]) * vy) / lengthSquared
  t = Math.max(0, Math.min(1, t))
  return Math.hypot(point[0] - (start[0] + t * vx), point[1] - (start[1] + t * vy))
}
function normalizeDeg(value) { return ((value % 360) + 360) % 360 }
function angleInArc(point, curve, toleranceDeg) {
  const angle = normalizeDeg(Math.atan2(point[1] - curve.center[1], point[0] - curve.center[0]) * 180 / Math.PI)
  const sweep = normalizeDeg(curve.endAngle - curve.startAngle)
  const delta = normalizeDeg(angle - curve.startAngle)
  return delta <= sweep + toleranceDeg || delta >= 360 - toleranceDeg
}
function curveResidual(curve, point) {
  if (curve.type === 'line') return distPointSegment(point, curve.start, curve.end)
  const radial = Math.abs(Math.hypot(point[0] - curve.center[0], point[1] - curve.center[1]) - curve.radius)
  if (curve.type === 'circle') return radial
  const scale = Math.max(1, Math.abs(curve.center[0]), Math.abs(curve.center[1]), curve.radius,
    Math.abs(curve.startAngle), Math.abs(curve.endAngle))
  const toleranceDeg = Math.atan2(1e-9 * scale, curve.radius) * 180 / Math.PI
  if (angleInArc(point, curve, toleranceDeg)) return radial
  const start = [
    curve.center[0] + curve.radius * Math.cos(curve.startAngle * Math.PI / 180),
    curve.center[1] + curve.radius * Math.sin(curve.startAngle * Math.PI / 180),
  ]
  const end = [
    curve.center[0] + curve.radius * Math.cos(curve.endAngle * Math.PI / 180),
    curve.center[1] + curve.radius * Math.sin(curve.endAngle * Math.PI / 180),
  ]
  return Math.min(Math.hypot(point[0] - start[0], point[1] - start[1]), Math.hypot(point[0] - end[0], point[1] - end[1]))
}
function curveScale(...curves) {
  let scale = 1
  for (const curve of curves) {
    scale = Math.max(scale, curve.radius ?? 0, ...(curve.center ?? []), ...(curve.start ?? []), ...(curve.end ?? []))
  }
  return scale
}
function mulberry32(seed) {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6D2B79F5) | 0
    let value = Math.imul(state ^ (state >>> 15), 1 | state)
    value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296
  }
}

let internals = null
let workerSeqBaseline = null

async function runGroups() {
  await group('合同常量、schema、版本与未知字段策略', () => {
    check('DRAWING_SCHEMA_ID', D.DRAWING_SCHEMA_ID, 'drawing-project/1')
    check('DRAWING_SPEC_VERSION', D.DRAWING_SPEC_VERSION, '1.0')
    check('冻结错误码 31 个', D.DRAWING_ERROR_CODES.length, 31)
    checkTrue('错误码表冻结且无重复', Object.isFrozen(D.DRAWING_ERROR_CODES)
      && new Set(D.DRAWING_ERROR_CODES).size === 31)
    checkTrue('错误码覆盖 host/data/adapter/view/geometry/IR 六域',
      ['INVALID_ARGUMENT', 'UNKNOWN_FIELD', 'UNKNOWN_PART_TYPE', 'PART_CAPABILITY_UNSUPPORTED',
        'UNSUPPORTED_VIEW_COMBINATION', 'GEOMETRY_SELF_INTERSECTION', 'UNSUPPORTED_OUTPUT_FORM']
        .every(code => D.DRAWING_ERROR_CODES.includes(code)))
    check('随包 schema SHA-256 与冻结值一致', D.DRAWING_SCHEMA_SHA256,
      '947c62760d51b6f75c3d7e6c5002b6dbcf4c23104cdee150f998efe3277a4cb9')
    check('schema 根 required 恰 14 字段', D.DRAWING_PROJECT_SCHEMA.required?.length, 14)
    check('schema 根封闭 additionalProperties=false', D.DRAWING_PROJECT_SCHEMA.additionalProperties, false)
    checkTrue('schema 冻结', Object.isFrozen(D.DRAWING_PROJECT_SCHEMA))

    const badSchema = clone(MINIMAL_PROJECT); badSchema.schema = 'drawing-project/2'
    expectError('schema 主版本不符', D.validateProject(badSchema),
      { code: 'UNSUPPORTED_SCHEMA_VERSION', path: '/schema', count: 1 })
    const badSpec = clone(MINIMAL_PROJECT); badSpec.specVersion = '1.1'
    expectError('specVersion 次版本不符', D.validateProject(badSpec),
      { code: 'UNSUPPORTED_SPEC_VERSION', path: '/specVersion', count: 1 })
    const missingSheet = clone(MINIMAL_PROJECT); delete missingSheet.sheet
    expectError('缺必填 sheet 不补默认值', D.validateProject(missingSheet),
      { code: 'DRAWING_DATA_INCOMPLETE', path: '/sheet', count: 1 })
    const wrongUnit = clone(MINIMAL_PROJECT); wrongUnit.units = 'inch'
    expectError('非 mm 单位被拒', D.validateProject(wrongUnit),
      { code: 'INVALID_UNIT', path: '/units', count: 1 })
    const badPid = clone(MINIMAL_PROJECT); badPid.projectId = 'Bad ProjectId'
    const badPidResult = D.validateProject(badPid)
    expectError('非法 projectId', badPidResult, { code: 'INVALID_ID', path: '/projectId', count: 1 })
    checkTrue('非法 projectId 不进入失败结果', !Object.hasOwn(badPidResult, 'projectId') && !Object.hasOwn(badPidResult, 'counts'))

    const unknownRoot = clone(MINIMAL_PROJECT); unknownRoot.extra = true
    expectError('根未知字段', D.validateProject(unknownRoot),
      { code: 'UNKNOWN_FIELD', path: '/extra', count: 1 })
    const unknownNested = clone(MINIMAL_PROJECT); unknownNested.partDefinitions[0].customField = 1
    expectError('零件未知字段归属稳定 ID', D.validateProject(unknownNested),
      { code: 'UNKNOWN_FIELD', path: '/partDefinitions/0/customField', objectId: 'part:base-plate', count: 1 })
    const escaped = clone(MINIMAL_PROJECT); escaped['a/b~c'] = 1
    expectError('RFC 6901 未知键 ~ 与 / 转义', D.validateProject(escaped),
      { code: 'UNKNOWN_FIELD', path: '/a~1b~0c', count: 1 })

    const protoRaw = clone(MINIMAL_PROJECT)
    Object.defineProperty(protoRaw, '__proto__', { value: { polluted: true }, enumerable: true, writable: true, configurable: true })
    const protoNorm = D.normalizeProject(protoRaw)
    checkTrue('规范化保留自有可枚举 __proto__ 键', Object.hasOwn(protoNorm, '__proto__')
      && protoNorm['__proto__']?.polluted === true)
    checkTrue('规范串包含自有 __proto__（未被 setter 吞掉）', D.serializeProject(protoRaw).includes('"__proto__"'))
    checkTrue('拒绝 __proto__ 不污染 Object.prototype', ({}).polluted === undefined && ({}).polluted === undefined)
    expectError('根自有 __proto__ 作为未知字段拒绝', D.validateProject(protoRaw),
      { code: 'UNKNOWN_FIELD', path: '/__proto__', count: 1 })

    const demoRaw = demoProject()
    Object.defineProperty(demoRaw.partDefinitions[0].parameters, '__proto__', {
      value: { note: 'open-payload-key' }, enumerable: true, writable: true, configurable: true,
    })
    const demoDefault = D.validateProject(demoRaw)
    expectError('外部适配器默认未注册', demoDefault,
      { code: 'UNKNOWN_PART_TYPE', path: '/partDefinitions/0/type', objectId: 'part:demo-widget', count: 1 })
    const demoRegistered = D.validateProject(demoRaw, { registeredAdapters: [DEMO_WIDGET_TYPE] })
    check('显式注册后开放 parameters 放行', demoRegistered.ok, true)
    checkTrue('开放负载中的 __proto__ 进入规范串与哈希',
      D.serializeProject(demoRaw).includes('"__proto__"') && /^[0-9a-f]{64}$/.test(demoRegistered.projectHash))
    checkTrue('开放负载 __proto__ 不污染 Object.prototype', ({}).note === undefined)

    const nonObject = D.validateProject([1, 2, 3])
    expectError('根数组 → PROJECT_NOT_OBJECT', nonObject, { code: 'PROJECT_NOT_OBJECT', path: '', count: 1 })
    checkTrue('根非对象无 projectHash/counts/projectId',
      nonObject.projectHash === null && !Object.hasOwn(nonObject, 'counts') && !Object.hasOwn(nonObject, 'projectId'))
  })

  await group('数据规范化、稳定序列化、哈希与 JSON round-trip', () => {
    const full = clone(FULL_PROJECT)
    const normalized = D.normalizeProject(full)
    const canonical = D.serializeProject(full)
    const v = D.validateProject(full)
    check('随包 full-valid 正例 validate.ok', v.ok, true)
    checkDeep('full-valid 计数', v.counts, { parts: 6, instances: 6, views: 9, annotations: 8 })
    check('full-valid projectHash 等于冻结值', v.projectHash, FULL_PROJECT_HASH)
    check('projectHash 是规范串 UTF-8 的 SHA-256', D.projectHash(full), sha256(canonical))
    check('已规范化对象哈希一致', D.projectHash(normalized), FULL_PROJECT_HASH)
    checkDeep('serializeProject = canonicalStringify(normalizeProject)', canonical, D.canonicalStringify(normalized))
    check('规范串紧凑且无换行', canonical.includes('\n'), false)
    checkDeep('normalizeProject(normalized) 深等（幂等）', D.normalizeProject(normalized), normalized)
    check('规范化幂等（full 已规范化形态）', D.serializeProject(normalized), canonical)

    const parsed = D.parseProject(canonical)
    checkDeep('parseProject(serializeProject(full)) 与 normalizeProject(full) 深等', parsed, normalized)
    check('解析后重序列化字节一致', D.serializeProject(parsed), canonical)
    check('解析后哈希一致', D.projectHash(parsed), FULL_PROJECT_HASH)
    const reparsedValidate = D.validateProject(parsed)
    check('解析后再校验 ok/counts 保真', `${reparsedValidate.ok}|${JSON.stringify(reparsedValidate.counts)}`,
      `true|${JSON.stringify(v.counts)}`)
    check('parseProject 带 JSON 语法错抛 SyntaxError', (() => {
      try { D.parseProject('{bad json') } catch (error) { return error?.name === 'SyntaxError' }
      return false
    })(), true)
    check('parseProject 根非对象抛 TypeError', (() => {
      try { D.parseProject('[]') } catch (error) { return error?.name === 'TypeError' }
      return false
    })(), true)

    check('canonicalStringify 显式按 UTF-16 键序（10 在 2 前）', D.canonicalStringify({ 2: 'b', 10: 'a', a: 1 }),
      '{"10":"a","2":"b","a":1}')
    check('canonicalStringify 对象键递归排序', D.canonicalStringify({ b: { d: 1, c: 2 }, a: 3 }),
      '{"a":3,"b":{"c":2,"d":1}}')
    check('规范串 -0 → 0', D.canonicalStringify({ n: -0, a: [-0] }), '{"a":[0],"n":0}')
    checkTrue('canonicalStringify 拒绝 undefined（非 JSON 值）', (() => {
      try { D.canonicalStringify({ x: undefined }); return false } catch (error) { return error instanceof TypeError }
    })())

    const identityKeys = ['sources', 'partDefinitions', 'instances', 'mates', 'constraints', 'views', 'annotations', 'technicalRequirements']
    checkTrue('规范化的 8 个身份集合按 id UTF-16 升序', identityKeys.every(key => (
      normalized[key].every((item, index) => index === 0 || String(normalized[key][index - 1].id) <= String(item.id))
    )))
    const reversed = clone(full)
    for (const key of identityKeys) reversed[key].reverse()
    checkDeep('身份集合反序输入归一后深等', D.normalizeProject(reversed), normalized)
    check('身份集合反序输入规范字节一致', D.serializeProject(reversed), canonical)
    check('身份集合反序输入 projectHash 一致', D.projectHash(reversed), FULL_PROJECT_HASH)

    const equivalent = clone(reversed)
    equivalent.sheet.scale = { numerator: 2, denominator: 4 }
    for (const view of equivalent.views) {
      view.scale = { numerator: view.scale.numerator * 2, denominator: view.scale.denominator * 2 }
      view.rotationDeg += 360
    }
    for (const instance of equivalent.instances) instance.rotationDeg = instance.rotationDeg === 270 ? -90 : 360
    checkDeep('整数等价角/可约比例/键序差异归一后深等', D.normalizeProject(equivalent), normalized)
    check('等价输入 projectHash 一致（仅契约精确角）', D.projectHash(equivalent), FULL_PROJECT_HASH)

    const cover = full.partDefinitions.find(part => part.id === 'part:cover-plate')
    const coverNorm = normalized.partDefinitions.find(part => part.id === 'part:cover-plate')
    checkDeep('非身份数组保序：customProfile.outer', coverNorm.parameters.outer, cover.parameters.outer)
    checkDeep('非身份数组保序：customProfile.holes', coverNorm.parameters.holes, cover.parameters.holes)
    const frontRaw = full.views.find(view => view.id === 'view:front')
    const frontNorm = normalized.views.find(view => view.id === 'view:front')
    checkDeep('非身份数组保序：view.instanceRefs', frontNorm.instanceRefs, frontRaw.instanceRefs)
    const annRaw = full.annotations.find(ann => ann.id === 'ann:tolerance-gear')
    const annNorm = normalized.annotations.find(ann => ann.id === 'ann:tolerance-gear')
    checkDeep('非身份数组保序：annotation.targetRefs', annNorm.targetRefs, annRaw.targetRefs)
    checkDeep('非身份数组保序：annotation.datums', annNorm.payload.datums, annRaw.payload.datums)

    checkTrue('稳定 ID 与引用原样保留（instances→parts）', normalized.instances.every(inst => (
      normalized.partDefinitions.some(part => part.id === inst.partRef)
    )))
    checkTrue('稳定 ID 与引用原样保留（views→instances）', normalized.views.every(view => (
      view.instanceRefs.every(ref => normalized.instances.some(inst => inst.id === ref))
    )))
    checkTrue('稳定 ID 与引用原样保留（annotations→views/parts/instances）', normalized.annotations.every(ann => (
      (ann.viewRef === undefined || normalized.views.some(view => view.id === ann.viewRef))
      && (ann.targetRefs ?? []).every(ref => [...normalized.views, ...normalized.instances, ...normalized.partDefinitions]
        .some(x => x.id === ref))
    )))

    const nonFinite = clone(MINIMAL_PROJECT)
    nonFinite.instances[0].rotationDeg = JSON.parse('1e999')
    const nfResult = D.validateProject(nonFinite)
    expectError('工程字段 Infinity → INVALID_FIELD_VALUE', nfResult,
      { code: 'INVALID_FIELD_VALUE', path: '/instances/0/rotationDeg', objectId: 'inst:base-plate-01' })
    const nfCanonical = D.serializeProject(nonFinite)
    checkTrue('非有限规范串使用域分离标记且不是合法 JSON', nfCanonical.includes('@nonfinite:Infinity')
      && (() => { try { JSON.parse(nfCanonical); return false } catch { return true } })())
    check('非有限失败对象仍有确定 projectHash = sha256(规范串)', nfResult.projectHash, sha256(nfCanonical))
    const nullVariant = clone(nonFinite); nullVariant.instances[0].rotationDeg = null
    checkTrue('非有限标记哈希不与 null 碰撞', D.projectHash(nonFinite) !== D.projectHash(nullVariant))
    checkTrue('NaN/-Infinity 也使用不同域分离标记', D.canonicalStringify({ a: NaN, b: -Infinity })
      === '{"a":@nonfinite:NaN,"b":@nonfinite:-Infinity}')

    const multi = clone(MINIMAL_PROJECT)
    multi.units = 'inch'
    multi.zzzExtra = true
    multi.instances[0].partRef = 'part:missing'
    const multiResult = D.validateProject(multi)
    check('多错总数 3 且按统一排序', multiResult.errors.length, 3)
    checkDeep('多错按 JSON Pointer 段序稳定排序', multiResult.errors.map(error => `${error.code}@${error.path}`),
      ['DANGLING_REFERENCE@/instances/0/partRef', 'INVALID_UNIT@/units', 'UNKNOWN_FIELD@/zzzExtra'])
    check('errorCode 取排序后首条', multiResult.errors[0]?.code, 'DANGLING_REFERENCE')
    checkTrue('失败结果无 counts，projectHash 仍为 64 hex',
      !Object.hasOwn(multiResult, 'counts') && /^[0-9a-f]{64}$/.test(multiResult.projectHash))
    const multiAgain = D.validateProject(multi)
    checkDeep('validateProject 重复调用深等', multiAgain, multiResult)

    const customErrors = [
      { code: 'B', path: '/10', message: 'm', hint: 'h' },
      { code: 'B', path: '/2', message: 'm', hint: 'h' },
      { code: 'A', path: '/2', message: 'm', hint: 'h' },
      { code: 'A', path: '/2', message: 'm', hint: 'h' },
      { code: 'X', path: '/1/b', message: 'm', hint: 'h' },
      { code: 'Z', path: '', message: 'root', hint: 'h' },
      { code: 'X', path: '/1', message: 'm', hint: 'h' },
      { code: 'A', path: '/a', message: 'm', hint: 'h' },
      { code: 'A', path: '/a~1b', message: 'm', hint: 'h' },
    ]
    const before = JSON.stringify(customErrors)
    const sortedErrors = D.sortErrors(customErrors)
    checkDeep('sortErrors 指针段序/数值段/前缀次序确定', sortedErrors.map(error => error.path),
      ['', '/1', '/1/b', '/2', '/2', '/10', '/a', '/a~1b'])
    check('sortErrors 同路径按 code 升序', sortedErrors[3].code, 'A')
    check('sortErrors 五字段完全一致去重（9→8）', sortedErrors.length, 8)
    check('sortErrors 不修改入参数组', JSON.stringify(customErrors), before)
  })

  await group('IR 规范往返、annotations 透传、owner 回溯与确定性 draw-plan', () => {
    const compiled = P.compileProject(FULL_PROJECT)
    check('full-valid compileProject ok', compiled.ok, true)
    const ir = compiled.ir
    const plan = compiled.plan
    const normalized = D.normalizeProject(FULL_PROJECT)
    const viewIds = new Set(normalized.views.map(view => view.id))
    const annIds = new Set(normalized.annotations.map(ann => ann.id))

    check('IR 元素数 32（6 零件/6 实例/9 视图基线投影）', ir?.elements?.length, 32)
    check('IR annotations 恰 8 条', ir?.annotations?.length, 8)
    checkTrue('标注来源 ann:note-general 可回溯到规范化项目 annotations', annIds.has('ann:note-general'))
    checkDeep('annotations 规范化后原样透传（逐字段）', ir?.annotations, normalized.annotations)
    checkDeep('IR annotations 覆盖全部 7 类 kind', [...new Set(ir.annotations.map(ann => ann.kind))].sort(),
      ['balloon', 'datum', 'dimension', 'note', 'roughness', 'table', 'tolerance'])
    const irCheck = IR.validateIR(ir)
    check('validateIR(compiled.ir) ok', irCheck.ok, true)
    check('validateIR(compiled.ir) errorCount=0', irCheck.errorCount, 0)
    const irSerialized = IR.serializeIR(ir)
    check('serializeIR ok', irSerialized.ok, true)
    check('serializeIR(json) 逐字等于 compileProject.irJson', irSerialized.json, compiled.irJson)
    check('serializeIR.byteLength 等于 UTF-8 字节数', irSerialized.byteLength, Buffer.byteLength(compiled.irJson, 'utf8'))
    const parsedIR = JSON.parse(irSerialized.json)
    checkDeep('IR 规范序列化→JSON.parse 往返深等', parsedIR, ir)
    checkDeep('IR 往返后 annotations 不丢失', parsedIR.annotations, normalized.annotations)
    const irCheckParsed = IR.validateIR(parsedIR)
    check('IR 解析后再校验 ok', irCheckParsed.ok, true)
    check('IR 解析后再序列化字节一致', IR.serializeIR(parsedIR).json, compiled.irJson)
    checkTrue('IR 全部元素 owner 可回溯到已声明 view 稳定 ID', ir.elements.every(el => viewIds.has(el.owner)))

    check('plan 元素→实体映射与 IR 元素一一同序', plan.mapping.length === ir.elements.length && plan.mapping.every((row, index) => (
      row.elementId === ir.elements[index].id && row.type === ir.elements[index].type
      && row.owner === ir.elements[index].owner && row.entityCount === 1 && row.entityIndices.length === 1
      && row.entityIndices[0] === index
    )), true)
    check('plan.entities 全局实体流 0..31 同序且 owner/elementId/native 一致', plan.entities.length === 32
      && plan.entities.every((entity, index) => entity.entityIndex === index
        && entity.elementId === ir.elements[index].id && entity.owner === ir.elements[index].owner
        && entity.native === ir.elements[index].type), true)
    check('plan counts 与实体流守恒', JSON.stringify(plan.counts),
      JSON.stringify({ irElements: 32, cadDrawEntities: 32, drawBatches: 1 }))
    const allEntityIndices = plan.batches.flatMap(batch => batch.steps.flatMap(step => step.entityIndices))
    check('full-valid 单批 steps 的实体索引连续覆盖 0..31', allEntityIndices.length === 32
      && allEntityIndices.every((value, index) => value === index), true)
    checkTrue('draw-plan 不携带 annotations 载荷（兼容面只在 IR）', !Object.hasOwn(plan, 'annotations'))
    const serializedPlan = IR.serializeDrawPlan(plan)
    checkTrue('serializeDrawPlan ok 且等于 compileProject.drawPlanJson', serializedPlan.ok === true
      && serializedPlan.json === compiled.drawPlanJson && serializedPlan.byteLength === Buffer.byteLength(compiled.drawPlanJson, 'utf8'))

    const annElement = {
      id: 'ir:el-ann', type: 'line', owner: 'ann:note-general',
      transform: { translate: [0, 0], rotationDeg: 0, scale: 1 },
      layout: 'Model', layer: 'OUTLINE', linetype: 'Continuous', lineweight: 25, color: 256,
      start: [0, 0], end: [10, 0],
    }
    const annIR = IR.createIR([annElement], { annotations: normalized.annotations })
    check('owner=ann:<id> 在声明 annotations 中可回溯', IR.validateIR(annIR).ok, true)
    const annPlan = IR.convertToDrawPlan(annIR)
    checkTrue('ann owner 元素可生成计划且 mapping.owner 保持 ann ID', annPlan.ok === true
      && annPlan.plan.mapping[0]?.owner === 'ann:note-general' && annPlan.plan.entities[0]?.owner === 'ann:note-general')

    const unsupported = clone(ir)
    unsupported.elements[0].type = 'spline'
    const unsupportedResult = IR.validateIR(unsupported)
    expectError('IR 未支持元素', unsupportedResult,
      { code: 'UNSUPPORTED_IR_ELEMENT', path: '/elements/0/type', objectId: ir.elements[0].owner, count: 1 })
    const unsupportedPlan = IR.convertToDrawPlan(unsupported)
    checkTrue('IR 未支持元素失败关闭：无 plan/counts',
      unsupportedPlan.ok === false && !Object.hasOwn(unsupportedPlan, 'plan') && !Object.hasOwn(unsupportedPlan, 'counts'))

    const danglingAnn = clone(annElement); danglingAnn.owner = 'ann:not-declared'
    const danglingResult = IR.validateIR(IR.createIR([danglingAnn], { annotations: normalized.annotations }))
    expectError('IR owner ann: 未声明', danglingResult,
      { code: 'DANGLING_REFERENCE', path: '/elements/0/owner', count: 1 })
    checkTrue('IR owner ann: 未声明不产生部分计划', !Object.hasOwn(IR.convertToDrawPlan(IR.createIR([danglingAnn], { annotations: normalized.annotations })), 'plan'))

    const schemaBad = clone(ir); schemaBad.schema = 'drawing-ir/2'
    expectError('IR schema 版本闸门', IR.validateIR(schemaBad),
      { code: 'UNSUPPORTED_SCHEMA_VERSION', path: '/schema', count: 1 })
    const extraRoot = clone(ir); extraRoot.extra = 1
    expectError('IR 根未知字段拒绝', IR.validateIR(extraRoot),
      { code: 'UNKNOWN_FIELD', path: '/extra', count: 1 })

    const line = (id, layout = 'Model', extra = {}) => ({
      id, type: 'line', owner: 'view:front',
      transform: { translate: [0, 0], rotationDeg: 0, scale: 1 },
      layout, layer: 'OUTLINE', linetype: 'Continuous', lineweight: 25, color: 256,
      start: [0, 0], end: [10, 0], ...extra,
    })
    const symbol = {
      id: 'ir:sym-1', type: 'symbol', owner: 'view:front',
      transform: { translate: [0, 0], rotationDeg: 0, scale: 1 },
      layout: 'Model', layer: 'SYMBOL', linetype: 'Continuous', lineweight: 25, color: 256,
      kind: 'datum', label: 'A', height: 4,
    }
    const hatch = {
      id: 'ir:hatch-1', type: 'hatch', owner: 'view:front',
      transform: { translate: [0, 0], rotationDeg: 0, scale: 1 },
      layout: 'Model', layer: 'HATCH', linetype: 'ByLayer', lineweight: -1, color: 256,
      pattern: 'ANSI31', solid: false, scale: 1, angle: 0,
      boundary: [[[100, 0], [110, 0], [110, 10], [100, 10]]],
    }
    const table = {
      id: 'ir:table-1', type: 'table', owner: 'view:front',
      transform: { translate: [100, 50], rotationDeg: 0, scale: 1 },
      layout: 'Model', layer: 'TABLE', linetype: 'ByLayer', lineweight: -1, color: 256,
      columns: ['代号', '数量'], rows: [['A', 2], ['B', 3]], rowHeight: 8, columnWidths: [20, 20],
    }
    const mixedIR = IR.createIR([line('ir:line-1'), symbol, line('ir:line-2', 'Layout1'), hatch, table])
    const mixedCheck = IR.validateIR(mixedIR)
    check('混合 IR（line/symbol/hatch/table/纸空间）校验通过', mixedCheck.ok, true)
    const mixedPlan = IR.convertToDrawPlan(mixedIR)
    check('混合 IR convertToDrawPlan ok', mixedPlan.ok, true)
    const mp = mixedPlan.plan
    checkDeep('混合计划计数：5 元素、7 实体、1 批', mp?.counts,
      { irElements: 5, cadDrawEntities: 7, drawBatches: 1 })
    checkDeep('元素→实体展开计数按输入顺序（1/2/1/2/1）', mp?.mapping.map(row => row.entityCount), [1, 2, 1, 2, 1])
    checkDeep('全局实体 native 流（symbol 双实体、hatch 边界+HATCH、table→TABLE）',
      mp?.entities.map(row => row.native), ['line', 'polyline', 'text', 'line', 'polyline', 'HATCH', 'TABLE'])
    checkDeep('同一批按连续 layout 合并步骤，特殊步骤切断合并',
      mp?.batches.map(batch => batch.steps.map(step => `${step.kind}:${step.layout}:${step.entityIndices.join(',')}`)),
      [[
        'cad_draw:Model:0,1,2',
        'cad_draw:Layout1:3',
        'cad_draw:Model:4',
        'cad_hatch:Model:5',
        'cad_bom_table:Model:6',
      ]])
    checkDeep('hatch 步骤用 $ref:<全局实体索引> 引用同元素边界', mp?.batches[0].steps[3].args.boundary, ['$ref:4'])
    checkDeep('hatch 步骤不带 point 且样式/图案字段转发',
      mp?.batches[0].steps[3].args, {
        boundary: ['$ref:4'], layout: 'Model', pattern: 'ANSI31', solid: false,
        scale: 1, angle: 0, layer: 'HATCH', color: 256,
      })
    checkDeep('模型 TABLE 步骤 rows 字符串化且保留顺序/insertion/style 缺失不补',
      mp?.batches[0].steps[4].args, {
        rows: [['代号', '数量'], ['A', '2'], ['B', '3']], insertion: [100, 50],
        rowHeight: 8, columnWidths: [20, 20], layer: 'TABLE',
      })
    const mixedAgain = IR.convertToDrawPlan(mixedIR)
    checkTrue('混合 IR 重复转换计划规范字节一致', mixedAgain.ok && JSON.stringify(mixedAgain.plan) === JSON.stringify(mp))

    const tooMany = Array.from({ length: 5001 }, (_, index) => line(`ir:el-${index}`))
    const manyIR = IR.createIR(tooMany)
    expectError('IR 5,001 元素配额', IR.validateIR(manyIR),
      { code: 'INVALID_FIELD_VALUE', path: '/elements', count: 1 })
    const manyPlan = IR.convertToDrawPlan(manyIR)
    checkTrue('IR 元素配额失败关闭：无 plan/counts/batches',
      manyPlan.ok === false && !Object.hasOwn(manyPlan, 'plan') && !Object.hasOwn(manyPlan, 'counts') && !Object.hasOwn(manyPlan, 'batches'))
  })

  await group('确定性：重复构建、等价输入、跨进程与 draw-plan 批次顺序', () => {
    const full = clone(FULL_PROJECT)
    const normalized = D.normalizeProject(full)
    const projectIR1 = P.projectToIR(full)
    const projectIR2 = P.projectToIR(full)
    const projectIR3 = P.projectToIR(full)
    checkTrue('projectToIR 同输入重复 3 次规范字节一致', D.canonicalStringify(projectIR1) === D.canonicalStringify(projectIR2)
      && D.canonicalStringify(projectIR2) === D.canonicalStringify(projectIR3))
    checkTrue('projectToIR(full) 与 projectToIR(normalized) 字节一致',
      D.canonicalStringify(projectIR1) === D.canonicalStringify(P.projectToIR(normalized)))

    const builds = Array.from({ length: 4 }, () => P.compileProject(full))
    checkTrue('compileProject 4 次均成功', builds.every(build => build.ok === true))
    checkTrue('compileProject 4 次 projectHash/counts 相同', builds.every(build => (
      build.projectHash === builds[0].projectHash && JSON.stringify(build.counts) === JSON.stringify(builds[0].counts)
    )))
    checkTrue('compileProject 4 次 irJson 逐字节相同', builds.every(build => build.irJson === builds[0].irJson))
    checkTrue('compileProject 4 次 drawPlanJson 逐字节相同', builds.every(build => build.drawPlanJson === builds[0].drawPlanJson))
    checkTrue('compileProject 4 次 ir/plan 结构深等', builds.every(build => (
      isDeepStrictEqual(build.ir, builds[0].ir) && isDeepStrictEqual(build.plan, builds[0].plan)
    )))
    const compiledNormalized = P.compileProject(normalized)
    checkTrue('原始 full 与已规范化 full 编译结果逐字节一致',
      compiledNormalized.ok && compiledNormalized.projectHash === builds[0].projectHash
      && compiledNormalized.irJson === builds[0].irJson && compiledNormalized.drawPlanJson === builds[0].drawPlanJson)

    const identityKeys = ['sources', 'partDefinitions', 'instances', 'mates', 'constraints', 'views', 'annotations', 'technicalRequirements']
    const equivalent = clone(full)
    for (const key of identityKeys) equivalent[key].reverse()
    equivalent.sheet.scale = { numerator: 2, denominator: 4 }
    for (const view of equivalent.views) {
      view.rotationDeg += 360
      view.scale = { numerator: view.scale.numerator * 2, denominator: view.scale.denominator * 2 }
    }
    for (const instance of equivalent.instances) instance.rotationDeg = instance.rotationDeg === 270 ? -90 : 360
    const compiledEquivalent = P.compileProject(equivalent)
    checkTrue('身份集合反序+整数等价角+可约比例编译仍 ok', compiledEquivalent.ok === true)
    check('等价输入 projectHash 相同', compiledEquivalent.projectHash, builds[0].projectHash)
    check('等价输入 irJson 逐字节相同（稳定 ID/顺序不随输入次序变）', compiledEquivalent.irJson, builds[0].irJson)
    check('等价输入 drawPlanJson 逐字节相同', compiledEquivalent.drawPlanJson, builds[0].drawPlanJson)
    checkDeep('等价输入 counts 相同（包括 IR 元素/实体/批）', compiledEquivalent.counts, builds[0].counts)

    checkTrue('离线 draw-plan 不假造真实句柄（full 计划无 handle 字段；hatch 仅契约 $ref 已在 IR 组断言）',
      !builds[0].drawPlanJson.includes('"handle"'))

    const lines = Array.from({ length: 1001 }, (_, index) => ({
      id: `ir:line-${index}`, type: 'line', owner: 'view:front',
      transform: { translate: [0, 0], rotationDeg: 0, scale: 1 },
      layout: 'Model', layer: 'OUTLINE', linetype: 'Continuous', lineweight: 25, color: 256,
      start: [index, 0], end: [index + 1, 0],
    }))
    const thousandIR = IR.createIR(lines)
    const planA = IR.convertToDrawPlan(thousandIR)
    const planB = IR.convertToDrawPlan(thousandIR)
    checkTrue('1001 行 IR 两次 convertToDrawPlan 成功且字节一致',
      planA.ok && planB.ok && JSON.stringify(planA.plan) === JSON.stringify(planB.plan))
    const big = planA.plan
    checkDeep('1001 实体按 1000/1 连续切为 2 批', big?.batches.map(batch => batch.entityCount), [1000, 1])
    checkDeep('批 index/entityCount 与其范围一致', big?.batches.map(batch => [batch.index, batch.entityCount]),
      [[0, 1000], [1, 1]])
    check('全局 entityIndices 按 0..1000 连续且不重不漏', big?.batches.flatMap(batch => batch.steps.flatMap(step => step.entityIndices))
      .every((value, index) => value === index) && big?.entities.length === 1001, true)
    checkDeep('1001 元素 mapping 同序且 entityIndices 指全局流', [big?.mapping[0]?.elementId, big?.mapping[1000]?.elementId,
      big?.mapping[0]?.entityIndices?.[0], big?.mapping[1000]?.entityIndices?.[0]],
    ['ir:line-0', 'ir:line-1000', 0, 1000])
    checkDeep('两批首实体起点保持输入顺序（0 与 1000）', [
      big?.batches[0]?.steps[0]?.args?.entities?.[0]?.start?.[0],
      big?.batches[1]?.steps[0]?.args?.entities?.[0]?.start?.[0],
    ], [0, 1000])

    const childCode = [
      "import { readFileSync } from 'node:fs';",
      "import { createHash } from 'node:crypto';",
      `import { compileProject } from ${JSON.stringify(pathToFileURL(path.join(root, 'lib/drawing/project/index.js')).href)};`,
      `import { projectHash } from ${JSON.stringify(pathToFileURL(path.join(root, 'lib/drawing/index.js')).href)};`,
      "const raw = JSON.parse(readFileSync(0, 'utf8'));",
      'const c = compileProject(raw);',
      "const digest = value => createHash('sha256').update(value, 'utf8').digest('hex');",
      "const out = c.ok ? { ok: true, projectHash: c.projectHash, irSha256: digest(c.irJson), planSha256: digest(c.drawPlanJson), irBytes: Buffer.byteLength(c.irJson, 'utf8'), planBytes: Buffer.byteLength(c.drawPlanJson, 'utf8'), irElements: c.ir.elements.length, annotations: c.ir.annotations.length, drawEntities: c.plan.counts.cadDrawEntities, drawBatches: c.plan.counts.drawBatches } : { ok: false, projectHash: projectHash(raw), errorCode: c.errors?.[0]?.code ?? null, errorCount: c.errors?.length ?? 0 };",
      'process.stdout.write(JSON.stringify(out));',
    ].join('\n')
    const runChild = source => {
      const result = spawnSync(process.execPath, ['--input-type=module', '--eval', childCode], {
        cwd: root, input: JSON.stringify(source), encoding: 'utf8', timeout: 25000,
        maxBuffer: 2 * 1024 * 1024, windowsHide: true,
      })
      return { status: result.status, stdout: result.stdout, stderr: result.stderr }
    }
    const childRaw1 = runChild(full)
    const childRaw2 = runChild(full)
    const childEquivalent = runChild(equivalent)
    const childRuns = [childRaw1, childRaw2, childEquivalent]
    metrics.determinism.childRuns = childRuns.map((run, index) => ({
      index, status: run.status, stdoutChars: String(run.stdout).length,
      stderrChars: String(run.stderr).length, label: ['raw-run-1', 'raw-run-2', 'equivalent-reordered'][index],
    }))
    checkTrue('3 个独立 Node 子进程均 exit 0', childRuns.every(run => run.status === 0 && String(run.stderr).length === 0),
      childRuns.map(run => `${run.status}:${run.stderr}`).join(' | '))
    let childObj1 = null; let childObj2 = null; let childObj3 = null
    try { childObj1 = JSON.parse(childRaw1.stdout) } catch { /* recorded below */ }
    try { childObj2 = JSON.parse(childRaw2.stdout) } catch { /* recorded below */ }
    try { childObj3 = JSON.parse(childEquivalent.stdout) } catch { /* recorded below */ }
    checkTrue('子进程 stdout 均为可解析 JSON 对象', [childObj1, childObj2, childObj3].every(value => value && typeof value === 'object'))
    const expectedChild = {
      ok: true, projectHash: builds[0].projectHash, irSha256: sha256(builds[0].irJson),
      planSha256: sha256(builds[0].drawPlanJson), irBytes: Buffer.byteLength(builds[0].irJson, 'utf8'),
      planBytes: Buffer.byteLength(builds[0].drawPlanJson, 'utf8'), irElements: 32, annotations: 8,
      drawEntities: 32, drawBatches: 1,
    }
    checkDeep('子进程 #1 与父进程 compile 摘要一致', childObj1, expectedChild)
    checkDeep('子进程 #2 与子进程 #1 跨进程字节/摘要一致', childObj2, childObj1)
    checkDeep('子进程等价输入与原始输入结果一致（身份顺序/精确角）', childObj3, childObj1)
    check('子进程 #1/#2 stdout 逐字节一致', childRaw1.stdout, childRaw2.stdout)
    metrics.determinism.parentExpected = expectedChild
    metrics.determinism.childResults = [childObj1, childObj2, childObj3]
    metrics.determinism.crossProcessStdoutByteEqual = childRaw1.stdout === childRaw2.stdout
    metrics.determinism.equivalentInputEqual = isDeepStrictEqual(childObj3, childObj1)
    metrics.determinism.repeatCompile = {
      runs: builds.length,
      allOk: builds.every(build => build.ok === true),
      irJsonByteEqual: builds.every(build => build.irJson === builds[0].irJson),
      drawPlanJsonByteEqual: builds.every(build => build.drawPlanJson === builds[0].drawPlanJson),
    }
  })

  await group('视图坐标变换、view-description、可见件与能力协商', () => {
    check('VIEW_DESCRIPTION_SCHEMA_ID', V.VIEW_DESCRIPTION_SCHEMA_ID, 'view-description/1')
    check('VIEW_DESCRIPTION_SPEC_VERSION', V.VIEW_DESCRIPTION_SPEC_VERSION, '1.0')
    check('VIEW_DESCRIPTION_UNITS', V.VIEW_DESCRIPTION_UNITS, 'mm')
    checkDeep('VIEW_KINDS 冻结五类', V.VIEW_KINDS, ['front', 'top', 'end', 'section', 'detail'])
    checkDeep('SECTION_KINDS 冻结五类', V.SECTION_KINDS, ['full', 'half', 'local', 'oblique', 'removed'])
    check('COMPOSITION_CAPABILITY_TOKENS 14 词', V.COMPOSITION_CAPABILITY_TOKENS.length, 14)
    checkDeep('VIEW_LIMITS 冻结上限', V.VIEW_LIMITS,
      { visiblePartsPerView: 500, contourPoints: 4000, declarationEdges: 20000 })
    check('VISIBLE_PART_FIELDS 恰 6 项', V.VISIBLE_PART_FIELDS.length, 6)
    checkTrue('VIEW_ERROR_CODES 与 VIEW_LIMITS 冻结', Object.isFrozen(V.VIEW_ERROR_CODES) && Object.isFrozen(V.VIEW_LIMITS))

    const view = { id: 'view:t', origin: [100, 50], rotationDeg: 90, scale: { numerator: 2, denominator: 1 } }
    const inst = { id: 'inst:t', partRef: 'part:t', position: [10, 20], rotationDeg: 90 }
    checkDeep('modelToView：origin + s·R(θ)·p（90° 精确）', V.modelToView([3, 4], view), [92, 56])
    checkDeep('viewToModel 逆变换回到模型坐标', V.viewToModel([92, 56], view), [3, 4])
    checkDeep('localToModel：position + R(inst)·p', V.localToModel([1, 2], inst), [8, 21])
    checkDeep('modelToLocal 逆变换', V.modelToLocal([8, 21], inst), [1, 2])
    checkDeep('localToView 组合局部→模型→图纸', V.localToView([1, 2], inst, view), [58, 66])
    checkDeep('viewToLocal 组合图纸→模型→局部', V.viewToLocal([58, 66], view, inst), [1, 2])
    const placement = V.toIRPlacement(view, inst)
    checkDeep('toIRPlacement 完整 ownership/transform', placement, {
      owner: 'inst:t', partRef: 'part:t', viewRef: 'view:t', layout: 'Model',
      transform: { translate: [60, 70], rotationDeg: 180, scale: 2 },
    })
    checkTrue('toIRPlacement 不共享入参引用', placement.transform.translate !== inst.position
      && placement.transform.translate !== view.origin)
    checkTrue('坐标输出 -0 归一为 0', Object.is(V.modelToView([0, 0], {
      origin: [-0, 0], rotationDeg: 0, scale: { numerator: 1, denominator: 1 },
    })[0], 0))

    const full = clone(FULL_PROJECT)
    const normalized = D.normalizeProject(full)
    const vc = V.validateViewCombinations(full)
    check('full-valid 视图组合校验 ok', vc.ok, true)
    check('视图组合校验 projectHash 与数据层一致', vc.projectHash, FULL_PROJECT_HASH)
    check('视图组合 errors 为空', vc.errors?.length, 0)

    const ir = P.projectToIR(full)
    const partById = new Map(normalized.partDefinitions.map(part => [part.id, part]))
    const instById = new Map(normalized.instances.map(item => [item.id, item]))
    const primitiveCount = part => {
      if (part.type === 'customProfile') return 1 + (part.parameters.holes?.length ?? 0)
      if (part.type === 'shaft') return part.parameters.segments.length
      if (part.type === 'gearBlank') return 1
      if (part.type === 'standardPart') return 0
      if (typeof part.parameters?.outer !== 'undefined') return 1 + (Array.isArray(part.parameters.holes) ? part.parameters.holes.length : 0)
      return 0
    }
    let cursor = 0
    const firstIndex = new Map()
    for (const viewNorm of normalized.views) {
      for (const ref of viewNorm.instanceRefs) {
        const instance = instById.get(ref)
        const part = partById.get(instance.partRef)
        const count = primitiveCount(part)
        if (count > 0) {
          firstIndex.set(`${viewNorm.id}|${ref}`, cursor)
          const element = ir.elements[cursor]
          const expectedPlacement = V.toIRPlacement(viewNorm, instance)
          checkDeep(`toIRPlacement 与 IR 投影 transform 一致：${viewNorm.id} × ${ref}`,
            element?.transform, expectedPlacement.transform)
          check(`IR owner 稳定 ID 回溯：${viewNorm.id} × ${ref}`, element?.owner, viewNorm.id)
          check(`IR 元素稳定顺序 id：${viewNorm.id} × ${ref}`, element?.id, `ir:el-${cursor}`)
        }
        cursor += count
      }
    }
    check('独立计数遍历 IR 元素总数 32', cursor, 32)
    const plateIndex = firstIndex.get('view:front|inst:cover-plate-01')
    checkDeep('customProfile 局部 outer 坐标直接进入 IR（不预变换）', ir.elements[plateIndex]?.points,
      partById.get('part:cover-plate').parameters.outer)
    const gearIndex = firstIndex.get('view:detail-f|inst:gear-01')
    const gearPart = partById.get('part:gear-01')
    checkDeep('gearBlank 仅生成分度圆：半径=m·z/2', [
      ir.elements[gearIndex]?.type, ir.elements[gearIndex]?.center, ir.elements[gearIndex]?.radius,
    ], ['circle', [0, 0], gearPart.parameters.moduleMm * gearPart.parameters.teeth / 2])
    check('gearBlank 半径不在投影时乘视图比例（比例只进 transform）', ir.elements[gearIndex]?.radius,
      gearPart.parameters.moduleMm * gearPart.parameters.teeth / 2)

    const visibleParts = []
    for (const viewNorm of normalized.views) {
      for (const ref of viewNorm.instanceRefs) {
        const instance = instById.get(ref)
        visibleParts.push({
          viewRef: viewNorm.id,
          instanceRef: ref,
          partRef: instance.partRef,
          outer: [[0, 0], [100, 0], [100, 100], [0, 100]],
          materialFaces: [{ outer: [[10, 10], [30, 10], [30, 30], [10, 30]], holes: [] }],
          hidden: [],
        })
      }
    }
    const visibleCheck = V.validateVisibleDeclarations(full, visibleParts)
    check('full-valid 可见件声明校验 ok', visibleCheck.ok, true)
    check('可见件声明 errorCount=0', visibleCheck.errorCount, 0)
    const descResult = V.buildViewDescription(full, visibleParts)
    check('buildViewDescription(full) ok', descResult.ok, true)
    const desc = descResult.description
    check('description 根 schema/specVersion/units/projectId/projectHash', JSON.stringify([
      desc?.schema, desc?.specVersion, desc?.units, desc?.projectId, desc?.projectHash,
    ]), JSON.stringify(['view-description/1', '1.0', 'mm', 'parallel-gear-demo', FULL_PROJECT_HASH]))
    checkDeep('description.views 按规范化 views 顺序 9 个', desc?.views?.map(entry => entry.viewRef),
      normalized.views.map(item => item.id))
    checkDeep('description 覆盖全部 5 类视图', [...new Set(desc.views.map(entry => entry.kind))].sort(),
      ['detail', 'end', 'front', 'section', 'top'])
    checkDeep('description 覆盖全部 5 类剖切', [...new Set(desc.views.filter(entry => entry.section).map(entry => entry.section.kind))].sort(),
      ['full', 'half', 'local', 'oblique', 'removed'])
    checkTrue('detail 描述保留 sourceViewKind/center/radiusMm/sheetRadiusMm', (() => {
      const detail = desc.views.find(entry => entry.kind === 'detail')?.detail
      const entry = desc.views.find(item => item.kind === 'detail')
      return Boolean(detail) && detail.sourceViewRef === 'view:front' && detail.sourceViewKind === 'front'
        && Array.isArray(detail.center) && detail.radiusMm > 0 && detail.sheetRadiusMm === detail.radiusMm * entry.factor
    })())
    checkTrue('description 可见件顺序=instanceRefs，owner/partRef 回溯稳定 ID', desc.views.every(entry => {
      const source = normalized.views.find(item => item.id === entry.viewRef)
      return entry.visibleParts.length === source.instanceRefs.length
        && entry.visibleParts.every((part, index) => part.owner === source.instanceRefs[index]
          && part.instanceRef === part.owner && part.partRef === instById.get(part.owner)?.partRef)
    }))
    checkTrue('description.visibleParts[].transform = toIRPlacement(规范化 view/instance).transform', desc.views.every(entry => (
      entry.visibleParts.every(part => {
        const v = normalized.views.find(item => item.id === entry.viewRef)
        return isDeepStrictEqual(part.transform, V.toIRPlacement(v, instById.get(part.instanceRef)).transform)
      })
    )))
    checkTrue('description.visibleParts[].transform 与 projectToIR(规范化项目) 对应元素一致', desc.views.every(entry => (
      entry.visibleParts.every(part => {
        const index = firstIndex.get(`${entry.viewRef}|${part.instanceRef}`)
        if (index === undefined) return false
        const element = ir.elements[index]
        if (!element) return false
        return isDeepStrictEqual(part.transform, element.transform)
      })
    )))
    checkTrue('description 可见件几何按声明规范化（outer 面积/材料面面积/hidden 保留）', desc.views.every(entry => (
      entry.visibleParts.every(part => part.outerAreaMm2 === 10000 && part.materialFaces.length === 1
        && part.materialFaces[0].areaMm2 === 400 && Array.isArray(part.hidden) && part.hidden.length === 0
        && part.materialFaces[0].holes.length === 0)
    )))
    const descText = V.serializeViewDescription(desc)
    checkTrue('serializeViewDescription 返回字符串且可 JSON.parse 深等', typeof descText === 'string'
      && isDeepStrictEqual(JSON.parse(descText), desc))
    check('序列化 description 两次逐字节一致', V.serializeViewDescription(desc), descText)
    check('description 序列化规范紧凑（无换行）', descText.includes('\n'), false)
    checkTrue('description 纯 JSON（无 NaN/Infinity/-0）', !/@nonfinite:|NaN|Infinity/.test(descText))
    checkDeep('buildViewDescription 重复调用 description 深等', V.buildViewDescription(full, visibleParts).description, desc)

    const sectionView = normalized.views.find(item => item.id === 'view:section-full-a')
    const detailView = normalized.views.find(item => item.kind === 'detail')
    checkDeep('section 能力词按冻结顺序含 section:<kind>', V.compositionCapabilitiesFor(sectionView),
      ['view:section', 'section:full', 'visible:outer', 'visible:materialFaces', 'visible:hidden'])
    checkDeep('detail 能力词含 detail:enlarge', V.compositionCapabilitiesFor(detailView),
      ['view:detail', 'detail:enlarge', 'visible:outer', 'visible:materialFaces', 'visible:hidden'])
    const partialCaps = V.checkCompositionCapabilities(['view:front', 'visible:outer'], normalized.views.find(item => item.id === 'view:front'))
    check('能力不足 checkCompositionCapabilities.ok=false', partialCaps.ok, false)
    checkDeep('missing 按 required 顺序列出缺失词', partialCaps.missing, ['visible:materialFaces', 'visible:hidden'])
    check('完整能力声明协商通过', V.checkCompositionCapabilities(V.compositionCapabilitiesFor(sectionView), sectionView).ok, true)
    const capError = (() => {
      try { V.requireCompositionCapabilities(['view:front'], sectionView) } catch (error) { return error }
      return null
    })()
    check('requireCompositionCapabilities 能力不足抛 ViewError', capError?.name, 'ViewError')
    check('能力不足错误码 PART_CAPABILITY_UNSUPPORTED', capError?.code, 'PART_CAPABILITY_UNSUPPORTED')
    check('能力不足错误 objectId=view.id', capError?.objectId, sectionView.id)
    checkTrue('能力不足错误 message 带 [code] 前缀且 hint 非空', typeof capError?.message === 'string'
      && capError.message.startsWith('[PART_CAPABILITY_UNSUPPORTED] ') && typeof capError?.hint === 'string' && capError.hint.length > 0)

    const badMissing = V.validateVisibleDeclarations(full, visibleParts.slice(1))
    expectError('可见件声明缺一项覆盖', badMissing,
      { code: 'DRAWING_DATA_INCOMPLETE', path: '/visibleParts', objectId: normalized.views[0].id, count: 1 })
    const badDesc = V.buildViewDescription(full, visibleParts.slice(1))
    checkTrue('buildViewDescription 失败不返回 description/部分 views',
      badDesc.ok === false && !Object.hasOwn(badDesc, 'description') && !Object.hasOwn(badDesc, 'views'))
    const badPartRef = clone(visibleParts)
    badPartRef[0].partRef = 'part:shaft-01'
    expectError('可见件 partRef 与实例不符', V.validateVisibleDeclarations(full, badPartRef),
      { code: 'INVALID_REFERENCE', path: '/visibleParts/0/partRef', objectId: badPartRef[0].viewRef, count: 1 })
    const badGeometry = clone(visibleParts)
    badGeometry[0].outer = [[0, 0], [10, 10], [0, 10], [10, 0]]
    expectError('可见件 outer 自交映射几何码', V.validateVisibleDeclarations(full, badGeometry),
      { code: 'GEOMETRY_SELF_INTERSECTION', path: '/visibleParts/0/outer', objectId: badGeometry[0].viewRef })

    const cycle = clone(MINIMAL_PROJECT)
    cycle.views = [
      {
        id: 'view:a', kind: 'front', instanceRefs: ['inst:base-plate-01'], origin: [0, 0],
        rotationDeg: 0, scale: { numerator: 1, denominator: 1 },
        alignment: { viewRef: 'view:b', mode: 'sameX' },
      },
      {
        id: 'view:b', kind: 'front', instanceRefs: ['inst:base-plate-01'], origin: [5, 0],
        rotationDeg: 0, scale: { numerator: 1, denominator: 1 },
        alignment: { viewRef: 'view:a', mode: 'sameX' },
      },
    ]
    const cycleResult = V.validateViewCombinations(cycle)
    expectError('视图 alignment 互指成环', cycleResult,
      { code: 'UNSUPPORTED_VIEW_COMBINATION', path: '/views/0/alignment/viewRef', objectId: 'view:a', count: 1 })
    checkTrue('对齐环失败无 counts/部分描述', !Object.hasOwn(cycleResult, 'counts'))
  })

  await group('适配器协议、未内置 x-demo.widget 接入与协议投影等价', () => {
    check('ADAPTER_PROTOCOL_SCHEMA', A.ADAPTER_PROTOCOL_SCHEMA, 'part-adapter-protocol/1')
    check('ADAPTER_PROTOCOL_VERSION', A.ADAPTER_PROTOCOL_VERSION, '1.0')
    checkDeep('BUILTIN_ADAPTER_TYPES 冻结四型及顺序', A.BUILTIN_ADAPTER_TYPES,
      ['shaft', 'gearBlank', 'standardPart', 'customProfile'])
    check('ADAPTER_ERROR_CODES 恰 8 个复用码', A.ADAPTER_ERROR_CODES.length, 8)
    const freshRegistry = A.createAdapterRegistry()
    checkDeep('新注册表仅四个内建适配器（不默认含 demo）', A.listAdapters(freshRegistry),
      ['shaft', 'gearBlank', 'standardPart', 'customProfile'])
    checkFalse('x-demo.widget 默认未内置', A.hasAdapter(freshRegistry, DEMO_WIDGET_TYPE))
    check('isAdapterRegistry(createAdapterRegistry())', A.isAdapterRegistry(freshRegistry), true)
    check('非法对象不是注册表', A.isAdapterRegistry({}), false)

    const def = createDemoWidgetAdapter()
    const registered = A.registerAdapter(freshRegistry, def)
    checkDeep('registerAdapter 成功返回 {ok:true,type}', registered, { ok: true, type: DEMO_WIDGET_TYPE })
    checkDeep('注册后 listAdapters 追加外部类型在四内建之后', A.listAdapters(freshRegistry),
      ['shaft', 'gearBlank', 'standardPart', 'customProfile', DEMO_WIDGET_TYPE])
    checkTrue('getAdapter 返回深冻结快照', Object.isFrozen(A.getAdapter(freshRegistry, DEMO_WIDGET_TYPE))
      && Object.isFrozen(A.getAdapter(freshRegistry, DEMO_WIDGET_TYPE).supportsViews))
    def.supportsViews.push('top')
    checkDeep('注册后改写原描述符不影响注册表快照', A.getAdapter(freshRegistry, DEMO_WIDGET_TYPE).supportsViews, ['front'])
    const otherRegistry = A.createAdapterRegistry()
    checkFalse('两个注册表互相隔离', A.hasAdapter(otherRegistry, DEMO_WIDGET_TYPE))

    const beforeList = A.listAdapters(freshRegistry)
    const duplicate = A.registerAdapter(freshRegistry, createDemoWidgetAdapter())
    expectError('重复注册外部类型', duplicate,
      { code: 'INVALID_ADAPTER_REGISTRATION', path: '', count: 1 })
    const missingBuilder = createDemoWidgetAdapter(); delete missingBuilder.buildContribution
    expectError('注册缺 buildContribution 函数', A.registerAdapter(freshRegistry, missingBuilder),
      { code: 'INVALID_ADAPTER_REGISTRATION', path: '', count: 1 })
    const badType = createDemoWidgetAdapter(); badType.type = 'demo.widget'
    expectError('注册非法外部类型名', A.registerAdapter(freshRegistry, badType),
      { code: 'INVALID_ADAPTER_REGISTRATION', path: '', count: 1 })
    const reserved = createDemoWidgetAdapter(); reserved.type = 'shaft'
    expectError('注册占用内建保留名', A.registerAdapter(freshRegistry, reserved),
      { code: 'INVALID_ADAPTER_REGISTRATION', path: '', count: 1 })
    const badSections = createDemoWidgetAdapter(); badSections.supportsSections = ['full']
    expectError('注册剖切声明与视图声明不一致', A.registerAdapter(freshRegistry, badSections),
      { code: 'INVALID_ADAPTER_REGISTRATION', path: '', count: 1 })
    const unknownKey = createDemoWidgetAdapter(); unknownKey.extra = true
    expectError('注册描述符未知键', A.registerAdapter(freshRegistry, unknownKey),
      { code: 'INVALID_ADAPTER_REGISTRATION', path: '', count: 1 })
    const nullDef = A.registerAdapter(freshRegistry, null)
    expectError('注册 definition=null', nullDef,
      { code: 'INVALID_ADAPTER_REGISTRATION', path: '', count: 1 })
    checkDeep('全部非法注册后注册表内容/顺序不变', A.listAdapters(freshRegistry), beforeList)

    const demoDef = A.getAdapter(freshRegistry, DEMO_WIDGET_TYPE)
    checkDeep('declaredCapabilitiesOf(demo) 按冻结词序映射', A.declaredCapabilitiesOf(demoDef),
      ['view:front', 'visible:outer', 'visible:materialFaces', 'visible:hidden'])
    const frontView = { id: 'view:front', kind: 'front' }
    const topView = { id: 'view:top', kind: 'top' }
    check('demo 对 front 能力协商通过', A.checkAdapterCapabilities(demoDef, frontView).ok, true)
    const topMissing = A.checkAdapterCapabilities(demoDef, topView)
    check('demo 对 top 能力不足', topMissing.ok, false)
    checkDeep('demo 对 top 的缺失能力词', topMissing.missing, ['view:top'])
    checkDeep('requiredAdapterCapabilities(top) 恒含可见三项', A.requiredAdapterCapabilities(topView),
      ['view:top', 'visible:outer', 'visible:materialFaces', 'visible:hidden'])

    const badInvokeDef = createDemoWidgetAdapter()
    badInvokeDef.buildContribution = () => ({ geometries: [{ kind: 'circle', center: [0, 0], radius: -1 }] })
    const badInvoke = A.invokeAdapter(badInvokeDef, {
      part: { parameters: { outer: [[0, 0], [1, 0], [0, 1]], mountingHoles: [], finish: 'x' } },
      instance: {}, view: frontView, requiredCapabilities: [],
    })
    expectError('invokeAdapter 非法贡献（负半径）', badInvoke,
      { code: 'INVALID_FIELD_VALUE', path: '', count: 1 })
    checkTrue('invokeAdapter 失败不含 contribution 部分输出', !Object.hasOwn(badInvoke, 'contribution'))

    const full = clone(FULL_PROJECT)
    const fullNormalized = D.normalizeProject(full)
    const defaultCompiled = P.compileProject(full)
    const builtinProtocolIR = A.buildAdapterIR(full, { registry: freshRegistry })
    checkTrue('内建协议 buildAdapterIR 成功且结果仅 {ok,errorCount,errors,ir}', builtinProtocolIR.ok === true
      && builtinProtocolIR.errorCount === 0 && builtinProtocolIR.errors.length === 0
      && Object.keys(builtinProtocolIR).sort().join(',') === 'errorCount,errors,ir,ok')
    check('内建协议 IR 与基线 projectToIR 规范字节逐字节一致', D.canonicalStringify(builtinProtocolIR.ir),
      D.canonicalStringify(P.projectToIR(full)))
    const protocolCompiled = P.compileProject(full, { adapterRegistry: freshRegistry })
    checkTrue('内建协议 compileProject ok', protocolCompiled.ok === true)
    check('默认路径与协议路径 irJson 逐字节一致', protocolCompiled.irJson, defaultCompiled.irJson)
    check('默认路径与协议路径 drawPlanJson 逐字节一致', protocolCompiled.drawPlanJson, defaultCompiled.drawPlanJson)
    check('默认路径与协议路径 projectHash 一致', protocolCompiled.projectHash, defaultCompiled.projectHash)
    const protocolNormalized = P.compileProject(fullNormalized, { adapterRegistry: freshRegistry })
    checkTrue('协议路径原始/已规范化输入单次归一结果一致', protocolNormalized.ok
      && protocolNormalized.irJson === protocolCompiled.irJson && protocolNormalized.drawPlanJson === protocolCompiled.drawPlanJson)

    const demo = demoProject()
    expectError('x-demo.widget 默认路径仍拒绝', P.compileProject(demo),
      { code: 'UNKNOWN_PART_TYPE', path: '/partDefinitions/0/type', objectId: 'part:demo-widget', count: 1 })
    const defaultDemo = P.compileProject(demo)
    checkTrue('默认路径拒绝 demo 不带部分 ir/plan', !Object.hasOwn(defaultDemo, 'ir') && !Object.hasOwn(defaultDemo, 'irJson')
      && !Object.hasOwn(defaultDemo, 'drawPlanJson') && !Object.hasOwn(defaultDemo, 'counts'))
    const demoData = D.validateProject(demo, { registeredAdapters: [DEMO_WIDGET_TYPE] })
    check('数据层显式 registeredAdapters 正例可校验（旧缝仍有效）', demoData.ok, true)
    const demoIRResult = A.buildAdapterIR(demo, { registry: freshRegistry })
    checkTrue('demo 注册后 buildAdapterIR 成功', demoIRResult.ok === true && demoIRResult.errorCount === 0)
    check('demo 仅贡献 outer 1 条 polyline（不猜孔/不造占位孔）', demoIRResult.ir?.elements?.length, 1)
    checkDeep('demo IR owner/transform 回溯 view 与实例位置', {
      owner: demoIRResult.ir?.elements?.[0]?.owner,
      type: demoIRResult.ir?.elements?.[0]?.type,
      transform: demoIRResult.ir?.elements?.[0]?.transform,
      closed: demoIRResult.ir?.elements?.[0]?.closed,
    }, {
      owner: 'view:front', type: 'polyline',
      transform: { translate: [57, 71], rotationDeg: 0, scale: 1 }, closed: true,
    })
    const demoCompiled = P.compileProject(demo, { adapterRegistry: freshRegistry })
    checkTrue('demo 注册后 compileProject 成功', demoCompiled.ok === true)
    checkDeep('demo compile counts 与 1 个显式 outer 图元一致', demoCompiled.counts,
      { parts: 1, instances: 1, views: 1, annotations: 0, irElements: 1, cadDrawEntities: 1, drawBatches: 1 })
    checkDeep('demo 计划只含 1 个 cad_draw 步骤',
      demoCompiled.plan?.batches?.[0]?.steps?.map(step => step.kind), ['cad_draw'])
    checkDeep('demo 计划实体 outer 恰好变换一次到模型坐标', demoCompiled.plan?.batches?.[0]?.steps?.[0]?.args?.entities?.[0]?.points,
      [[57, 71], [97, 71], [97, 91], [77, 101], [57, 91]])

    const adapterWs = path.join(baseTmp, 'adapter-widget-ws')
    const hostDemo = P.executeProjectTool({ action: 'compile', project: demo }, {
      workspaceDir: adapterWs, adapterRegistry: freshRegistry,
    })
    checkTrue('executeProjectTool + adapterRegistry 编译未内置 demo 成功', hostDemo.ok === true)
    observeEnvelope('success', 'demo-adapter-host-compile', hostDemo)
    check('demo 宿主 compile counts irElements=1/drawBatches=1', `${hostDemo.counts?.irElements}|${hostDemo.counts?.drawBatches}`, '1|1')
    checkTrue('demo 宿主返回相对 POSIX reportPath/irPath/drawPlanPath',
      [hostDemo.reportPath, hostDemo.irPath, hostDemo.drawPlanPath].every(value => typeof value === 'string'
        && value.length > 0 && !value.startsWith('/') && !/^[A-Za-z]:/.test(value) && !value.includes('\\')))
    const demoIrFile = hostDemo.irPath ? JSON.parse(readFileSync(path.join(adapterWs, ...hostDemo.irPath.split('/')), 'utf8')) : null
    checkDeep('宿主写出 ir.json 的 owner/局部外轮廓可回溯', [
      demoIrFile?.elements?.[0]?.owner, demoIrFile?.elements?.[0]?.points,
    ], ['view:front', demo.partDefinitions[0].parameters.outer])
    checkTrue('宿主写出 report.json/ir.json/draw-plan.json 均存在',
      [hostDemo.reportPath, hostDemo.irPath, hostDemo.drawPlanPath].every(rel => existsSync(path.join(adapterWs, ...rel.split('/')))))

    const badVersion = demoProject()
    badVersion.partDefinitions[0].parameterVersion = '1.1'
    const versionBase = D.validateProject(badVersion, { registeredAdapters: [DEMO_WIDGET_TYPE] })
    check('外部类型 parameterVersion 1.1 数据层语法/开放负载放行（协议层负责兼容）', versionBase.ok, true)
    expectError('demo 适配器版本不兼容', A.validateProjectAdapters(badVersion, { registry: freshRegistry }),
      { code: 'ADAPTER_VERSION_INCOMPATIBLE', path: '/partDefinitions/0/parameterVersion', objectId: 'part:demo-widget', count: 1 })
    const versionCompiled = P.compileProject(badVersion, { adapterRegistry: freshRegistry })
    checkTrue('版本不兼容编译失败关闭且无 ir/plan/counts', versionCompiled.ok === false
      && !Object.hasOwn(versionCompiled, 'ir') && !Object.hasOwn(versionCompiled, 'irJson') && !Object.hasOwn(versionCompiled, 'plan'))

    const badCap = demoProject()
    badCap.views[0].kind = 'top'
    expectError('demo 仅声明 front，top 视图能力不足', A.validateProjectAdapters(badCap, { registry: freshRegistry }),
      { code: 'PART_CAPABILITY_UNSUPPORTED', path: '/views/0', objectId: 'view:front', count: 1 })
    const capCompiled = P.compileProject(badCap, { adapterRegistry: freshRegistry })
    checkTrue('能力不足编译失败关闭且无 ir/irJson', capCompiled.ok === false
      && !Object.hasOwn(capCompiled, 'ir') && !Object.hasOwn(capCompiled, 'irJson')
      && capCompiled.errors?.[0]?.code === 'PART_CAPABILITY_UNSUPPORTED')

    let brokenCalls = 0
    const brokenDef = createDemoWidgetAdapter()
    brokenDef.type = 'x-test.broken'
    brokenDef.validateParameters = () => []
    brokenDef.buildContribution = () => { brokenCalls += 1; throw new Error('SECRET_BUILDER_TOKEN') }
    const brokenReg = A.createAdapterRegistry()
    check('注册 x-test.broken 成功', A.registerAdapter(brokenReg, brokenDef).ok, true)
    const brokenProject = demoProject()
    brokenProject.partDefinitions[0].type = 'x-test.broken'
    brokenProject.instances.push({ ...clone(brokenProject.instances[0]), id: 'inst:demo-widget-02' })
    brokenProject.views[0].instanceRefs.push('inst:demo-widget-02')
    const brokenValidate = A.validateProjectAdapters(brokenProject, { registry: brokenReg })
    check('协议校验通过（校验阶段不调用 buildContribution）', brokenValidate.ok, true)
    check('validateProjectAdapters 阶段 buildContribution 调用 0 次', brokenCalls, 0)
    const brokenIR = A.buildAdapterIR(brokenProject, { registry: brokenReg })
    expectError('贡献抛错映射 /views/0/instanceRefs/0', brokenIR,
      { code: 'INVALID_FIELD_VALUE', path: '/views/0/instanceRefs/0', objectId: 'view:front', count: 1 })
    check('buildAdapterIR 首个失败后 fail-fast：两实例只调用 1 次', brokenCalls, 1)
    checkTrue('buildAdapterIR 失败无部分 ir/counts/异常文本泄漏',
      !Object.hasOwn(brokenIR, 'ir') && !Object.hasOwn(brokenIR, 'counts')
      && !String(brokenIR.errors?.[0]?.message).includes('SECRET_BUILDER_TOKEN'))
    brokenCalls = 0
    const brokenCompiled = P.compileProject(brokenProject, { adapterRegistry: brokenReg })
    expectError('compileProject 贡献失败映射项目视图实例路径', brokenCompiled,
      { code: 'INVALID_FIELD_VALUE', path: '/views/0/instanceRefs/0', objectId: 'view:front', count: 1 })
    check('compileProject 贡献失败逐实例 fail-fast 只调用 1 次', brokenCalls, 1)
    checkTrue('compileProject 贡献失败无 ir/irJson/plan/drawPlanJson/counts',
      ['ir', 'irJson', 'plan', 'drawPlanJson', 'counts'].every(key => !Object.hasOwn(brokenCompiled, key)))
  })

  await group('几何正例（一）：规范环/区域岛、布尔/裁剪、偏移与独立 oracle', () => {
    checkDeep('GEOMETRY_ERROR_CODES 恰五个稳定几何码', G.GEOMETRY_ERROR_CODES,
      ['GEOMETRY_INVALID_CONTOUR', 'GEOMETRY_DEGENERATE', 'GEOMETRY_SELF_INTERSECTION', 'GEOMETRY_NUMERICAL_FAILURE', 'GEOMETRY_EMPTY_RESULT'])
    checkDeep('GEOMETRY_LIMITS 冻结容差/上限', {
      maxEdges: G.GEOMETRY_LIMITS.MAX_OPERATION_EDGES,
      tauLenFactor: G.GEOMETRY_LIMITS.TAU_LENGTH_FACTOR,
      tauAreaFactor: G.GEOMETRY_LIMITS.TAU_AREA_FACTOR,
      tauResidualFactor: G.GEOMETRY_LIMITS.TAU_RESIDUAL_FACTOR,
      invariantRelTolerance: G.GEOMETRY_LIMITS.INVARIANT_REL_TOLERANCE,
    }, { maxEdges: 20000, tauLenFactor: 1e-9, tauAreaFactor: 1e-9, tauResidualFactor: 1e-7, invariantRelTolerance: 1e-6 })

    const square = rect(0, 0, 10, 10)
    const closedInput = [...square.map(point => [...point]), [0, 0]]
    const closedSnapshot = JSON.stringify(closedInput)
    const normalizedSquare = G.normalizeContour(closedInput)
    checkDeep('normalizeContour 去显式重复闭合尾点并保持 CCW 规范环', normalizedSquare, square)
    check('normalizeContour 不修改入参', JSON.stringify(closedInput), closedSnapshot)
    checkTrue('规范环起点是最小 (x,y)、无闭合重复、CCW', isCanonicalRing(normalizedSquare, 1))
    checkDeep('相邻重复顶点先合并：[A,A,B,C] → 合法三角形', G.normalizeContour([[0, 0], [0, 0], [4, 0], [0, 3]]),
      [[0, 0], [4, 0], [0, 3]])
    check('合并后面积由独立 Shoelace = 6', polygonArea(G.normalizeContour([[0, 0], [0, 0], [4, 0], [0, 3]])), 6)
    const cwSquare = G.normalizeContour(square, { orientation: 'cw' })
    check('orientation=cw 输出有向面积为负（Shoelace 独立验证）', shoelace(cwSquare), -100)
    checkTrue('CW 规范环起点仍为最小 (x,y)', isCanonicalRing(cwSquare, -1))
    const decimalTriangle = [[0.1, 0.2], [1.1, 0.2], [0.1, 1.2]]
    checkDeep('不圆整/不重采样：小数坐标原样保留', G.normalizeContour(decimalTriangle), decimalTriangle)
    checkDeep('normalizeContour 重复调用输出深等确定性', G.normalizeContour(closedInput), normalizedSquare)

    const outer20 = rect(0, 0, 20, 20)
    const hole10 = rect(5, 5, 15, 15)
    const region = G.normalizeRegion(outer20, [hole10])
    check('区域外环面积=400（Shoelace 独立）', Math.abs(shoelace(region.outer)), 400)
    check('孔面积=100，净面积=300', `${Math.abs(shoelace(region.holes[0]))}|${region.area}`, '100|300')
    checkDeep('normalizeRegion 外环 CCW / 孔 CW（有向面积符号）', [region.outer[0], shoelace(region.outer) > 0,
      region.holes[0][0], shoelace(region.holes[0]) < 0], [[0, 0], true, [5, 5], true])
    checkDeep('Region.holeAreas/area 与独立面积复算一致', [region.outerArea, region.holeAreas, region.area], [400, [100], 300])
    checkDeep('Region.bounds 为外环包围盒', region.bounds, { minX: 0, minY: 0, maxX: 20, maxY: 20, width: 20, height: 20 })
    checkTrue('Region 外环/孔均规范并严格包含', isCanonicalRegionSet({ regions: [region], area: region.area }))

    const nested = [rect(0, 0, 100, 100), rect(10, 10, 90, 90), rect(20, 20, 80, 80), rect(30, 30, 70, 70)]
    const nestedSnapshot = JSON.stringify(nested)
    const classified = G.classifyLoops(nested)
    checkDeep('四层嵌套角色 outer/hole/island/hole', classified.loops.map(item => item.role),
      ['outer', 'hole', 'island', 'hole'])
    checkDeep('四层嵌套 depth 0/1/2/3', classified.loops.map(item => item.depth), [0, 1, 2, 3])
    checkDeep('四层嵌套 parentIndex 链', classified.loops.map(item => item.parentIndex), [null, 0, 1, 2])
    checkDeep('四层嵌套 childIndexes 链', classified.loops.map(item => item.childIndexes), [[1], [2], [3], []])
    checkDeep('区域/岛识别输出两个材料区域（外环+岛）', classified.regions.map(item => [item.outerIndex, item.holeIndexes, item.islandIndexes, item.area]),
      [[0, [1], [2], 3600], [2, [3], [], 2000]])
    checkDeep('岛区域洞半径/面积独立复算 3600−1600=2000', [
      Math.abs(shoelace(classified.regions[1].outer)), Math.abs(shoelace(classified.regions[1].holes[0])), classified.regions[1].area,
    ], [3600, 1600, 2000])
    check('classifyLoops 不修改输入环数组', JSON.stringify(nested), nestedSnapshot)
    checkDeep('classifyLoops 重复调用结构确定', G.classifyLoops(nested), classified)

    const L = [[0, 0], [10, 0], [10, 4], [4, 4], [4, 10], [0, 10]]
    const B = rect(3, 3, 12, 8)
    const areaL = polygonArea(L)
    const areaB = polygonArea(B)
    check('独立 Shoelace：非凸 L 面积 64、矩形 B 面积 45', `${areaL}|${areaB}`, '64|45')
    const union = G.unionPolygons(L, B)
    const intersect = G.intersectPolygons(L, B)
    const difference = G.differencePolygons(L, B)
    const clip = G.clipPolygons(L, B)
    const inL = point => pointInRing(point, L)
    const inB = point => pointInRing(point, B)
    check('union 结果域=独立“inL∨inB”格点成员（0 失配）', gridMismatches(union, point => inL(point) || inB(point), 0, 13, 0, 10), 0)
    check('intersect 结果域=独立“inL∧inB”格点成员（0 失配）', gridMismatches(intersect, point => inL(point) && inB(point), 0, 13, 0, 10), 0)
    check('difference 结果域=独立“inL∧¬inB”格点成员（0 失配）', gridMismatches(difference, point => inL(point) && !inB(point), 0, 13, 0, 10), 0)
    check('clip(=intersect 语义) 结果域=独立“inL∧inB”格点成员（0 失配）', gridMismatches(clip, point => inL(point) && inB(point), 0, 13, 0, 10), 0)
    check('union 面积=单位格点独立计数', union.area, gridArea(union, 0, 13, 0, 10))
    check('intersect 面积=单位格点独立计数', intersect.area, gridArea(intersect, 0, 13, 0, 10))
    check('difference 面积=单位格点独立计数', difference.area, gridArea(difference, 0, 13, 0, 10))
    check('clip 面积=单位格点独立计数', clip.area, gridArea(clip, 0, 13, 0, 10))
    checkClose('面积容斥恒等式 |A∪B|+|A∩B|=|A|+|B|（≤1e-6 相对容差）', union.area + intersect.area, areaL + areaB,
      1e-6 * Math.max(1, areaL, areaB, union.area, intersect.area))
    checkClose('difference 面积恒等式 |A\\B|+|A∩B|=|A|', difference.area + intersect.area, areaL,
      1e-6 * Math.max(1, areaL, difference.area, intersect.area))
    check('clip 与 intersect 面积一致', clip.area, intersect.area)
    checkTrue('union/intersect/difference/clip 输出环全部规范（CCW 外环/CW 孔/最小起点）',
      [union, intersect, difference, clip].every(isCanonicalRegionSet))
    checkTrue('非凸/带缺口输出出现 multi-ring 或非矩形多顶点（不是只覆盖单矩形）',
      [union, difference].some(set => set.regions.some(region => region.outer.length > 4)))

    const left = rect(0, 0, 10, 10)
    const right = rect(10, 0, 20, 10)
    const sharedUnion = G.unionPolygons(left, right)
    check('共享边两块 union 合并为 1 个面积 200 的区域（无内部缝）', `${sharedUnion.regions.length}|${sharedUnion.area}`, '1|200')
    check('共享边 union 外环为 20×10 矩形（独立 Shoelace=200）', polygonArea(sharedUnion.regions[0].outer), 200)
    check('共享边 union 无多余孔', sharedUnion.regions[0].holes.length, 0)
    checkTrue('共享边 union 输出规范', isCanonicalRegionSet(sharedUnion))
    const sharedIntersect = G.intersectPolygons(left, right)
    checkDeep('仅共享边（零面积交集）返回显式空 RegionSet', sharedIntersect, { regions: [], area: 0 })
    const cornerTouch = G.intersectPolygons(left, rect(10, 10, 20, 20))
    checkDeep('仅顶点相切（零面积交集）返回显式空 RegionSet', cornerTouch, { regions: [], area: 0 })

    const framedDifference = G.differencePolygons(rect(0, 0, 20, 20), rect(5, 5, 15, 15))
    check('difference 挖孔：1 区域 1 孔 净面积 300', `${framedDifference.regions.length}|${framedDifference.regions[0].holes.length}|${framedDifference.area}`, '1|1|300')
    check('挖孔输出孔面积为 100（独立 Shoelace）', polygonArea(framedDifference.regions[0].holes[0]), 100)
    check('挖孔输出单位格点独立面积=300', gridArea(framedDifference, 0, 20, 0, 20), 300)
    checkTrue('挖孔输出规范且孔严格在外环内', isCanonicalRegionSet(framedDifference))
    checkTrue('生成孔的中心/角落按独立射线法不属于材料', !pointInSet([10.5, 10.5], framedDifference)
      && pointInSet([2.5, 2.5], framedDifference) && pointInSet([17.5, 17.5], framedDifference))

    const offset0 = G.offsetPolygon(square, 0)
    check('offset 0 返回规范化原区域面积 100', offset0.area, 100)
    checkTrue('offset 0 输出规范', isCanonicalRegionSet(offset0))
    const offsetPos = G.offsetPolygon(square, 2)
    const offsetNeg = G.offsetPolygon(square, -2)
    checkClose('正方形外扩 +2：Shoelace/解析面积 (10+4)^2=196', offsetPos.area, 196, 1e-6 * 196)
    checkClose('正方形内缩 −2：解析面积 (10−4)^2=36', offsetNeg.area, 36, 1e-6 * 36)
    checkTrue('正/负偏移输出规范化且无孔', isCanonicalRegionSet(offsetPos) && isCanonicalRegionSet(offsetNeg)
      && offsetPos.regions[0].holes.length === 0 && offsetNeg.regions[0].holes.length === 0)
    const offsetEmpty = G.offsetPolygon(square, -6)
    checkDeep('过深内缩 −6 得到显式空结果 {regions:[],area:0}', offsetEmpty, { regions: [], area: 0 })
    const tinyOffset = G.offsetPolygon(square, 1e-12)
    checkClose('亚容差距离（≤τ_res）返回规范原区域，面积差在容差内', tinyOffset.area, 100, 1e-6 * 100)

    const frame = { outer: rect(0, 0, 20, 20), holes: [rect(5, 5, 15, 15)] }
    const framePos = G.offsetPolygon(frame, 1)
    const frameNeg = G.offsetPolygon(frame, -1)
    checkClose('带孔外扩 +1：外环 22²−孔 8²=420（孔收缩）', framePos.area, 420, 1e-6 * 420)
    checkClose('带孔内缩 −1：外环 18²−孔 12²=180（孔扩张）', frameNeg.area, 180, 1e-6 * 180)
    check('带孔正/负偏移各保留 1 个区域 1 个孔', `${framePos.regions.length}/${framePos.regions[0].holes.length}/${frameNeg.regions.length}/${frameNeg.regions[0].holes.length}`,
      '1/1/1/1')
    checkTrue('带孔偏移结果规范且孔严格包含', isCanonicalRegionSet(framePos) && isCanonicalRegionSet(frameNeg))
    const lPos = G.offsetPolygon(L, 1)
    const lNeg = G.offsetPolygon(L, -1)
    checkTrue('非凸 L 正偏移面积不减（≥原面积−容差）且输出规范', lPos.area >= areaL - 1e-6 * Math.max(1, areaL, lPos.area)
      && isCanonicalRegionSet(lPos))
    checkTrue('非凸 L 负偏移面积不增（≤原面积+容差）且输出规范', lNeg.area <= areaL + 1e-6 * Math.max(1, areaL, lNeg.area)
      && lNeg.area > 0 && isCanonicalRegionSet(lNeg))
    checkTrue('非凸偏移仍为有效材料区域（不是空/NaN/破面）', lPos.regions.length >= 1 && lNeg.regions.length >= 1
      && Number.isFinite(lPos.area) && Number.isFinite(lNeg.area))

    const U = [[0, 0], [20, 0], [20, 16], [14, 16], [14, 5], [6, 5], [6, 16], [0, 16]]
    const plug = rect(6, 5, 14, 16)
    const areaU = polygonArea(U)
    check('独立 Shoelace：U 形槽面积 232，补块 88', `${areaU}|${polygonArea(plug)}`, '232|88')
    const uFilled = G.unionPolygons(U, plug)
    check('U 形槽 + 顶部补块 → 完整矩形：1 区域/0 孔/320', `${uFilled.regions.length}|${uFilled.regions[0].holes.length}|${uFilled.area}`, '1|0|320')
    check('U 形补满后外环独立 Shoelace=320', polygonArea(uFilled.regions[0].outer), 320)
    check('U 形 union 与独立射线法格点成员 0 失配', gridMismatches(uFilled,
      point => pointInRing(point, U) || pointInRing(point, plug), 0, 20, 0, 16), 0)
    checkTrue('U 形 union 输出规范且槽内材料点已补入', isCanonicalRegionSet(uFilled) && pointInSet([10.5, 10.5], uFilled))
    const uPos = G.offsetPolygon(U, 1)
    const uNeg = G.offsetPolygon(U, -1)
    checkTrue('U 形偏移正/负面积单调方向正确且输出规范',
      uPos.area >= areaU - 1e-6 * Math.max(1, areaU, uPos.area) && isCanonicalRegionSet(uPos)
      && uNeg.area <= areaU + 1e-6 * Math.max(1, areaU, uNeg.area) && uNeg.area > 0 && isCanonicalRegionSet(uNeg))

    const random = mulberry32(0x5EED1301)
    let randomMismatchTotal = 0
    let randomIdentityWorst = 0
    let randomCanonical = true
    for (let index = 0; index < 5; index += 1) {
      const ax0 = Math.floor(random() * 8)
      const ay0 = Math.floor(random() * 8)
      const aw = 1 + Math.floor(random() * 8)
      const ah = 1 + Math.floor(random() * 8)
      const bx0 = Math.floor(random() * 8)
      const by0 = Math.floor(random() * 8)
      const bw = 1 + Math.floor(random() * 8)
      const bh = 1 + Math.floor(random() * 8)
      const ra = rect(ax0, ay0, ax0 + aw, ay0 + ah)
      const rb = rect(bx0, by0, bx0 + bw, by0 + bh)
      const rUnion = G.unionPolygons(ra, rb)
      const rInter = G.intersectPolygons(ra, rb)
      const rDiff = G.differencePolygons(ra, rb)
      const mismatchU = gridMismatches(rUnion, point => pointInRing(point, ra) || pointInRing(point, rb), 0, 16, 0, 16)
      const mismatchI = gridMismatches(rInter, point => pointInRing(point, ra) && pointInRing(point, rb), 0, 16, 0, 16)
      const mismatchD = gridMismatches(rDiff, point => pointInRing(point, ra) && !pointInRing(point, rb), 0, 16, 0, 16)
      randomMismatchTotal += mismatchU + mismatchI + mismatchD
      const cap = 1e-6 * Math.max(1, rUnion.area, rInter.area, rDiff.area, polygonArea(ra), polygonArea(rb))
      randomIdentityWorst = Math.max(randomIdentityWorst, Math.abs(rUnion.area + rInter.area - polygonArea(ra) - polygonArea(rb)))
      randomCanonical = randomCanonical && isCanonicalRegionSet(rUnion) && isCanonicalRegionSet(rInter) && isCanonicalRegionSet(rDiff)
      checkTrue(`固定种子矩形随机 #${index + 1}：union/intersect/difference 规范且面积/成员与非负`, (
        rUnion.area >= polygonArea(ra) - cap && rInter.area >= 0 && rDiff.area >= -cap
        && rDiff.area <= polygonArea(ra) + cap && Math.abs(rDiff.area - gridArea(rDiff, 0, 16, 0, 16)) <= 1e-6
      ))
      checkClose(`固定种子矩形随机 #${index + 1}：面积容斥误差 ≤1e-6 相对容差`,
        rUnion.area + rInter.area, polygonArea(ra) + polygonArea(rb), cap)
    }
    check('固定种子随机 5 组布尔成员总失配数=0', randomMismatchTotal, 0)
    checkTrue('固定种子随机 5 组 union/intersect/difference 输出全部规范', randomCanonical)
    checkTrue('固定种子随机容斥恒等误差最大在相对容差内（≤1e-5 绝对余量）', randomIdentityWorst <= 1e-5,
      `worst=${randomIdentityWorst}`)
  })

  await group('几何正例（二）：六类曲线求交、轮廓提取与 helpers/involute 桥接', () => {
    const cases = [
      {
        name: 'line-line', a: { type: 'line', start: [0, 0], end: [10, 0] },
        b: { type: 'line', start: [5, -5], end: [5, 5] }, expected: [[5, 0]], multiplicity: [1],
      },
      {
        name: 'line-circle', a: { type: 'line', start: [-10, 0], end: [10, 0] },
        b: { type: 'circle', center: [0, 0], radius: 5 }, expected: [[-5, 0], [5, 0]], multiplicity: [1, 1],
      },
      {
        name: 'line-arc', a: { type: 'line', start: [-20, 5], end: [20, 5] },
        b: { type: 'arc', center: [0, 0], radius: 10, startAngle: 0, endAngle: 180 },
        expected: [[-Math.sqrt(75), 5], [Math.sqrt(75), 5]], multiplicity: [1, 1],
      },
      {
        name: 'line-arc-endpoints', a: { type: 'line', start: [-20, 0], end: [20, 0] },
        b: { type: 'arc', center: [0, 0], radius: 10, startAngle: 0, endAngle: 180 },
        expected: [[-10, 0], [10, 0]], multiplicity: [1, 1],
      },
      {
        name: 'circle-circle', a: { type: 'circle', center: [0, 0], radius: 5 },
        b: { type: 'circle', center: [6, 0], radius: 5 }, expected: [[3, -4], [3, 4]], multiplicity: [1, 1],
      },
      {
        name: 'circle-arc', a: { type: 'circle', center: [0, 0], radius: 10 },
        b: { type: 'arc', center: [10, 0], radius: 10, startAngle: 30, endAngle: 150 },
        expected: [[5, Math.sqrt(75)]], multiplicity: [1],
      },
      {
        name: 'arc-arc', a: { type: 'arc', center: [-3, 0], radius: 5, startAngle: -60, endAngle: 60 },
        b: { type: 'arc', center: [3, 0], radius: 5, startAngle: 120, endAngle: 240 },
        expected: [[0, -4], [0, 4]], multiplicity: [1, 1],
      },
    ]
    for (const item of cases) {
      const result = G.intersectCurves(item.a, item.b)
      const scale = curveScale(item.a, item.b)
      check(`${item.name}: kind=points`, result.kind, 'points')
      check(`${item.name}: 交点数`, result.points?.length, item.expected.length)
      checkDeep(`${item.name}: 重数（非相切=1）`, result.points?.map(point => point.multiplicity), item.multiplicity)
      const coordinateError = result.points?.length === item.expected.length
        ? Math.max(...result.points.map((point, index) => Math.max(
          Math.abs(point.x - item.expected[index][0]), Math.abs(point.y - item.expected[index][1]),
        ))) : Infinity
      checkTrue(`${item.name}: 坐标命中独立解析解（≤1e-6·S）`, coordinateError <= 1e-6 * scale,
        `maxErr=${coordinateError}, scale=${scale}`)
      checkTrue(`${item.name}: 每点对两条曲线残差 ≤τ_res=1e-7·S`, result.points.every(point => (
        curveResidual(item.a, [point.x, point.y]) <= 1e-7 * scale
        && curveResidual(item.b, [point.x, point.y]) <= 1e-7 * scale
      )))
      checkTrue(`${item.name}: 点按 (x,y) 字典序确定`, result.points.every((point, index) => index === 0
        || result.points[index - 1].x < point.x || (result.points[index - 1].x === point.x && result.points[index - 1].y <= point.y)))
    }

    const tangent = G.intersectCurves(
      { type: 'line', start: [-10, 5], end: [10, 5] },
      { type: 'circle', center: [0, 0], radius: 5 },
    )
    checkDeep('line-circle 相切：合并为一个切点、multiplicity=2', tangent, {
      kind: 'points', points: [{ x: 0, y: 5, multiplicity: 2 }],
    })
    const endpointTouch = G.intersectCurves(
      { type: 'line', start: [0, 0], end: [5, 0] },
      { type: 'line', start: [5, 0], end: [10, 0] },
    )
    checkDeep('共线端点单点相接：1 点 multiplicity=2，不误报 overlap', endpointTouch, {
      kind: 'points', points: [{ x: 5, y: 0, multiplicity: 2 }],
    })
    const collinear = G.intersectCurves(
      { type: 'line', start: [0, 0], end: [10, 0] },
      { type: 'line', start: [5, 0], end: [15, 0] },
    )
    checkDeep('共线正长度重叠 → kind=overlap 且报闭环长 5', collinear, {
      kind: 'overlap', points: [],
      overlap: { type: 'collinear', start: [5, 0], end: [10, 0], length: 5 },
    })
    const sameCircle = { type: 'circle', center: [0, 0], radius: 5 }
    const coincident = G.intersectCurves(sameCircle, sameCircle)
    checkDeep('同圆重合 → kind=overlap/coincident 不任取一点', coincident, {
      kind: 'overlap', points: [],
      overlap: { type: 'coincident', curveTypes: ['circle', 'circle'], center: [0, 0], radius: 5, angularOverlapDeg: 360 },
    })
    const none = G.intersectCurves(
      { type: 'line', start: [-10, 20], end: [10, 20] },
      { type: 'circle', center: [0, 0], radius: 5 },
    )
    checkDeep('无交点 → kind=none/points=[] 且不带 overlap', none, { kind: 'none', points: [] })
    expectGeometryError('无交点 + requireNonEmpty=true', () => G.intersectCurves(
      { type: 'line', start: [-10, 20], end: [10, 20] },
      { type: 'circle', center: [0, 0], radius: 5 },
      { requireNonEmpty: true, path: '/probe', objectId: 'ann:probe' },
    ), { code: 'GEOMETRY_EMPTY_RESULT', path: '/probe', objectId: 'ann:probe' })

    const twoFaceSegments = [
      [[0, 0], [10, 0]], [[10, 0], [20, 0]], [[0, 10], [10, 10]], [[10, 10], [20, 10]],
      [[0, 0], [0, 10]], [[20, 0], [20, 10]], [[10, 0], [10, 10]],
    ]
    const extracted = G.extractContours(twoFaceSegments)
    check('已拆分矩形+中隔线提取到 2 个有界面', extracted.contours?.length, 2)
    checkDeep('两有界面各自面积=100（独立 Shoelace）', extracted.contours.map(contour => polygonArea(contour)), [100, 100])
    checkTrue('提取轮廓均为 CCW 规范环（最小起点/无闭合重复/无开链）',
      extracted.contours.every(contour => isCanonicalRing(contour, 1)))
    const duplicatedSegments = [
      ...twoFaceSegments,
      ...twoFaceSegments.map(([start, end]) => [end, start]),
      ...twoFaceSegments,
    ]
    checkDeep('重复无向边（含反向/整边重复）去重后结果相同', G.extractContours(duplicatedSegments), extracted)
    checkDeep('extractContours 重复调用输出确定', G.extractContours(twoFaceSegments), extracted)
    const dangling = G.extractContours([
      [[0, 0], [10, 0]], [[10, 0], [10, 10]], [[10, 10], [0, 10]], [[0, 10], [0, 0]], [[10, 10], [10, 15]],
    ])
    check('悬挂枝不产出开链：仍只提取外边界 1 个闭合环', dangling.contours.length, 1)
    check('悬挂枝剔除后轮廓面积仍 100', polygonArea(dangling.contours[0]), 100)
    const unsplit = [
      [[0, 0], [20, 0]], [[0, 10], [20, 10]], [[0, 0], [0, 10]], [[20, 0], [20, 10]], [[5, 0], [5, 10]],
    ]
    expectGeometryError('未拆分 T 形接点/中段穿越：不输出错误面', () => G.extractContours(unsplit, { path: '/contours/in' }),
      { code: 'GEOMETRY_SELF_INTERSECTION', path: '/contours/in' })
    checkDeep('extractContours 空段集 → {contours:[]}', G.extractContours([]), { contours: [] })
    expectGeometryError('extractContours 空结果 + requireNonEmpty=true', () => G.extractContours([], { requireNonEmpty: true }),
      { code: 'GEOMETRY_EMPTY_RESULT', path: '/operands' })

    const rawContour = [[0, 0], [10, 0], [4, 6]]
    const rawSnapshot = JSON.stringify(rawContour)
    const placement = { position: [8, -3], rotation: 30, scale: 2 }
    const bridged = G.transformContour(rawContour, placement)
    const direct = G.normalizeContour(placeEntities([helperPolyline(rawContour, { closed: true })], placement)[0].points)
    checkDeep('transformContour 与 helpers.polyline→placeEntities→normalizeContour 深等', bridged, direct)
    checkClose('transformContour 缩放面积按 scale²：原 30 → 120', polygonArea(bridged), 120, 1e-6 * 120)
    checkTrue('transformContour 输出 CCW 规范环且不修改输入', isCanonicalRing(bridged, 1)
      && JSON.stringify(rawContour) === rawSnapshot)
    checkDeep('transformContour 重复调用确定', G.transformContour(rawContour, placement), bridged)
    checkDeep('transformContour 缺省 placement=恒等规范化', G.transformContour(rawContour), G.normalizeContour(rawContour))

    const profiles = [
      [{ module: 2, teeth: 20 }, { process: 'machining', mode: 'profile', rootStyle: 'fillet' }],
      [{ module: 1.5, teeth: 31, helixAngle: 12, hand: 'right' }, { process: 'machining', mode: 'profile', rootStyle: 'trochoid' }],
    ]
    const gearContours = []
    for (const [params, context] of profiles) {
      const paramsSnapshot = JSON.stringify(params)
      const contextSnapshot = JSON.stringify(context)
      const outline = gearOutline(params, context)
      const expected = G.normalizeContour(outline)
      const got = G.gearContour(params, context)
      gearContours.push(got)
      checkDeep(`gearContour 与 normalizeContour(gearOutline) 深等 m=${params.module} z=${params.teeth}`, got, expected)
      checkTrue('gearContour 输出规范 CCW、去闭合尾点、无重复首尾',
        isCanonicalRing(got, 1) && got.length === outline.length - 1
        && !(got[0][0] === got[got.length - 1][0] && got[0][1] === got[got.length - 1][1]))
      checkTrue('gearContour 顶点数 >50 且 ≤4000（不造占位轮廓）', got.length > 50 && got.length <= 4000)
      checkTrue('gearContour 不修改 params/context', JSON.stringify(params) === paramsSnapshot
        && JSON.stringify(context) === contextSnapshot)
      checkDeep('gearContour 重复调用确定', G.gearContour(params, context), got)
    }
    checkTrue('不同齿轮显式参数生成不同齿廓（桥接非固定输出）', !isDeepStrictEqual(gearContours[0], gearContours[1]))
    let gearError = null
    try {
      G.gearContour({ module: -1, teeth: 20 }, profiles[0][1])
    } catch (error) { gearError = error }
    checkTrue('非法齿形参数：既有内核错误原样传播（非 GeometryError 包装）', gearError instanceof Error
      && !(gearError instanceof G.GeometryError) && typeof gearError.code === 'string' && gearError.code.length > 0)
  })

  await group('几何反例与错误模型：退化/自交/数值/空结果/配额，无部分输出', () => {
    const observedCodes = new Set()
    const deny = (label, fn, expected) => {
      const thrown = expectGeometryError(label, fn, expected)
      if (thrown) observedCodes.add(thrown.code)
      return thrown
    }
    const square = rect(0, 0, 10, 10)
    deny('normalizeContour 不足 3 点 → INVALID_CONTOUR', () => G.normalizeContour(
      [[0, 0], [1, 0]], { path: '/partDefinitions/0/parameters/outer', objectId: 'part:p1' },
    ), { code: 'GEOMETRY_INVALID_CONTOUR', path: '/partDefinitions/0/parameters/outer', objectId: 'part:p1' })
    deny('normalizeContour 合并后不足 3 点 [A,B,B,A]', () => G.normalizeContour(
      [[0, 0], [2, 0], [2, 0], [0, 0]],
    ), { code: 'GEOMETRY_INVALID_CONTOUR', path: '/operands/0' })
    deny('normalizeContour 共线零面积 → DEGENERATE', () => G.normalizeContour(
      [[0, 0], [1, 0], [2, 0]], { path: '/p', objectId: 'part:p1' },
    ), { code: 'GEOMETRY_DEGENERATE', path: '/p', objectId: 'part:p1' })
    deny('normalizeContour 蝴蝶结自交（对称零面积仍报自交）', () => G.normalizeContour(
      [[0, 0], [10, 10], [0, 10], [10, 0]], { objectId: 'part:p2' },
    ), { code: 'GEOMETRY_SELF_INTERSECTION', path: '/operands/0', objectId: 'part:p2' })
    deny('normalizeContour 有限大数面积乘积溢出 → NUMERICAL_FAILURE', () => G.normalizeContour(
      [[0, 0], [1e308, 0], [1e308, 1e308], [0, 1e308]],
    ), { code: 'GEOMETRY_NUMERICAL_FAILURE', path: '/operands/0' })
    deny('normalizeContour NaN 坐标 → NUMERICAL_FAILURE', () => G.normalizeContour(
      [[0, 0], [NaN, 0], [0, 1]],
    ), { code: 'GEOMETRY_NUMERICAL_FAILURE', path: '/operands/0' })
    deny('normalizeRegion 孔穿出/相交外环：定位到出错孔路径与 objectId', () => G.normalizeRegion(
      square, [rect(8, 8, 14, 14)],
      { outerPath: '/pd/0/outer', holesPath: '/pd/0/holes', objectId: 'part:p' },
    ), { code: 'GEOMETRY_SELF_INTERSECTION', path: '/pd/0/holes/0', objectId: 'part:p' })
    deny('normalizeRegion 孔与外环边界相切（非严格内部）', () => G.normalizeRegion(
      square, [rect(0, 2, 5, 5)],
    ), { code: 'GEOMETRY_SELF_INTERSECTION', path: '/operands/1/0' })
    deny('classifyLoops 共享边接触：定位后一个环', () => G.classifyLoops(
      [square, rect(10, 0, 20, 10)], { paths: ['/loops/0', '/loops/1'], objectId: 'part:p' },
    ), { code: 'GEOMETRY_SELF_INTERSECTION', path: '/loops/1', objectId: 'part:p' })
    deny('unionPolygons 自交操作数定位 operand 0', () => G.unionPolygons(
      [[0, 0], [10, 10], [0, 10], [10, 0]], square,
    ), { code: 'GEOMETRY_SELF_INTERSECTION', path: '/operands/0' })
    deny('intersectPolygons 空交集 + requireNonEmpty=true → EMPTY_RESULT', () => G.intersectPolygons(
      square, rect(20, 20, 30, 30), { requireNonEmpty: true },
    ), { code: 'GEOMETRY_EMPTY_RESULT', path: '/operands' })
    deny('offsetPolygon 过深内缩 −6 + requireNonEmpty=true → EMPTY_RESULT（objectId 透传）',
      () => G.offsetPolygon(square, -6, { requireNonEmpty: true, objectId: 'part:off' }),
      { code: 'GEOMETRY_EMPTY_RESULT', path: '/operands', objectId: 'part:off' })
    deny('offsetPolygon NaN 距离 → NUMERICAL_FAILURE', () => G.offsetPolygon(square, NaN),
      { code: 'GEOMETRY_NUMERICAL_FAILURE', path: '/operands' })
    deny('offsetPolygon 极大有限距离 1e308 溢出 → NUMERICAL_FAILURE', () => G.offsetPolygon(square, 1e308),
      { code: 'GEOMETRY_NUMERICAL_FAILURE', path: '/operands' })
    deny('offsetPolygon 非 number 距离 → INVALID_ARGUMENT', () => G.offsetPolygon(square, '1'),
      { code: 'INVALID_ARGUMENT', path: '/operands' })
    deny('offsetPolygon 退化输入 → DEGENERATE 定位 operand 0', () => G.offsetPolygon([[0, 0], [1, 0], [2, 0]], 1),
      { code: 'GEOMETRY_DEGENERATE', path: '/operands/0' })
    deny('intersectCurves 非有限线坐标 → NUMERICAL_FAILURE 定位 operand 0', () => G.intersectCurves(
      { type: 'line', start: [NaN, 0], end: [1, 0] }, { type: 'circle', center: [0, 0], radius: 5 },
    ), { code: 'GEOMETRY_NUMERICAL_FAILURE', path: '/operands/0' })
    deny('intersectCurves angleUnit=rad 不支持 → INVALID_ARGUMENT 定位 operand 1', () => G.intersectCurves(
      { type: 'line', start: [-20, 0], end: [20, 0] },
      { type: 'arc', center: [0, 0], radius: 5, startAngle: 0, endAngle: 1, angleUnit: 'rad' },
    ), { code: 'INVALID_ARGUMENT', path: '/operands/1' })
    deny('intersectCurves 近切二义性（最近距离 ≤τ_len）→ NUMERICAL_FAILURE 不猜造点', () => G.intersectCurves(
      { type: 'line', start: [-10, 5 + 5e-9], end: [10, 5 + 5e-9] },
      { type: 'circle', center: [0, 0], radius: 5 },
    ), { code: 'GEOMETRY_NUMERICAL_FAILURE', path: '/operands' })
    deny('intersectCurves 零长线 → DEGENERATE 定位 operand 0', () => G.intersectCurves(
      { type: 'line', start: [1, 1], end: [1, 1] }, { type: 'circle', center: [0, 0], radius: 5 },
    ), { code: 'GEOMETRY_DEGENERATE', path: '/operands/0' })
    deny('transformContour scale=0 → DEGENERATE', () => G.transformContour(square, { scale: 0 }),
      { code: 'GEOMETRY_DEGENERATE', path: '/operands/0' })
    deny('transformContour scale=Infinity → NUMERICAL_FAILURE', () => G.transformContour(square, { scale: Infinity }),
      { code: 'GEOMETRY_NUMERICAL_FAILURE', path: '/operands/0' })
    deny('transformContour position 形状非法 → INVALID_ARGUMENT', () => G.transformContour(square, { position: [1] }),
      { code: 'INVALID_ARGUMENT', path: '/operands/0' })

    const overLimit = Array.from({ length: 20001 }, (_, index) => [
      100 * Math.cos(2 * Math.PI * index / 20001), 100 * Math.sin(2 * Math.PI * index / 20001),
    ])
    deny('normalizeContour 20,001 边配额 → INVALID_FIELD_VALUE @ /operands，不沿用自定义 path/objectId',
      () => G.normalizeContour(overLimit, { path: '/must/not/use', objectId: 'part:quota' }),
      { code: 'INVALID_FIELD_VALUE', path: '/operands' })
    deny('offsetPolygon 20,001 边配额 → INVALID_FIELD_VALUE（任何几何计算前拒绝）',
      () => G.offsetPolygon(overLimit, 1), { code: 'INVALID_FIELD_VALUE', path: '/operands' })

    checkTrue('反例集合覆盖全部五个 GEOMETRY_* 稳定码',
      ['GEOMETRY_INVALID_CONTOUR', 'GEOMETRY_DEGENERATE', 'GEOMETRY_SELF_INTERSECTION',
        'GEOMETRY_NUMERICAL_FAILURE', 'GEOMETRY_EMPTY_RESULT'].every(code => observedCodes.has(code)))
    checkTrue('同时覆盖操作级 INVALID_FIELD_VALUE 与 INVALID_ARGUMENT', observedCodes.has('INVALID_FIELD_VALUE')
      && observedCodes.has('INVALID_ARGUMENT'))

    const firstFailure = (() => {
      try { G.offsetPolygon(square, NaN) } catch (error) { return error }
      return null
    })()
    const secondFailure = (() => {
      try { G.offsetPolygon(square, NaN) } catch (error) { return error }
      return null
    })()
    checkDeep('同一失败重复调用的 toJSON 确定一致', secondFailure?.toJSON(), firstFailure?.toJSON())
    checkTrue('失败字段不混入部分结果（无 regions/area/contours/points）',
      firstFailure && !('regions' in firstFailure) && !('area' in firstFailure)
      && !('contours' in firstFailure) && !('points' in firstFailure))
  })

  await group('宿主 executeProjectTool：信封/报告/预算截断/旧产物清理/零 worker', async () => {
    const observe = observeEnvelope
    const absFromPosix = (ws, rel) => path.join(ws, ...rel.split('/'))
    const isRelativePosix = value => typeof value === 'string' && value.length > 0 && !value.startsWith('/')
      && !/^[A-Za-z]:/.test(value) && !value.includes('\\') && !value.includes('//')
      && value.split('/').every(part => part.length > 0 && part !== '.' && part !== '..')
    const tool = internals.findTool('cad_project')
    checkTrue('宿主目录中 cad_project 工具存在', Boolean(tool))
    const runHost = (args, workspaceDir) => internals.runTool(tool, args, { workspaceDir })
    const wsMain = path.join(baseTmp, 'host-main')
    mkdirSync(wsMain, { recursive: true })

    const vMin = await runHost({ action: 'validate', project: clone(MINIMAL_PROJECT) }, wsMain)
    check('validate 最小项目 ok/action', `${vMin.ok}|${vMin.action}`, 'true|validate')
    check('validate projectId/projectHash 可回溯', `${vMin.projectId}|${vMin.projectHash}`, `sample-plate|${D.projectHash(MINIMAL_PROJECT)}`)
    checkDeep('validate counts 四键', vMin.counts, { parts: 1, instances: 1, views: 1, annotations: 0 })
    checkTrue('validate 成功不含 irPath/drawPlanPath', !Object.hasOwn(vMin, 'irPath') && !Object.hasOwn(vMin, 'drawPlanPath'))
    checkTrue('validate reportPath 为工作区相对 POSIX 且含 hash12',
      isRelativePosix(vMin.reportPath) && vMin.reportPath === `CAD输出/项目/中间/项目/${vMin.projectHash.slice(0, 12)}/report.json`)
    const vReportAbs = absFromPosix(wsMain, vMin.reportPath)
    checkTrue('validate report.json 已写入临时工作区', existsSync(vReportAbs) && vReportAbs.startsWith(baseTmp))
    checkDeep('validate 只写 report.json（不创建 IR/计划）', readdirSync(path.dirname(vReportAbs)).sort(), ['report.json'])
    const vReport = JSON.parse(readFileSync(vReportAbs, 'utf8'))
    checkDeep('validate 报告 schema/action/ok/errors/warnings', [
      vReport.schema, vReport.action, vReport.ok, vReport.errors.length, vReport.warnings.length,
    ], ['cad-project-report/1', 'validate', true, 0, 0])
    const charsVMin = observe('success', 'minimal-validate-runTool', vMin)

    const cMin = await runHost({ action: 'compile', project: clone(MINIMAL_PROJECT) }, wsMain)
    check('compile 最小项目 ok/action', `${cMin.ok}|${cMin.action}`, 'true|compile')
    checkDeep('compile 信封 counts（不暴露 cadDrawEntities）', cMin.counts,
      { parts: 1, instances: 1, views: 1, annotations: 0, irElements: 1, drawBatches: 1 })
    checkTrue('compile 三路径均在同一 hash12 目录且为相对 POSIX',
      [cMin.reportPath, cMin.irPath, cMin.drawPlanPath].every(isRelativePosix)
      && path.posix.dirname(cMin.reportPath) === path.posix.dirname(cMin.irPath)
      && path.posix.dirname(cMin.irPath) === path.posix.dirname(cMin.drawPlanPath)
      && cMin.irPath.endsWith('/ir.json') && cMin.drawPlanPath.endsWith('/draw-plan.json'))
    const cReportAbs = absFromPosix(wsMain, cMin.reportPath)
    const cIrAbs = absFromPosix(wsMain, cMin.irPath)
    const cPlanAbs = absFromPosix(wsMain, cMin.drawPlanPath)
    checkTrue('compile 写入 report/ir/draw-plan 三件', [cReportAbs, cIrAbs, cPlanAbs].every(file => existsSync(file)
      && file.startsWith(baseTmp)))
    const cReport = JSON.parse(readFileSync(cReportAbs, 'utf8'))
    checkDeep('compile 成功报告 schema/action/ok/无 errorCount/warnings/artifacts', [
      cReport.schema, cReport.action, cReport.ok, Object.hasOwn(cReport, 'errorCount'), cReport.warnings.length, JSON.stringify(cReport.artifacts),
    ], ['cad-project-report/1', 'compile', true, false, 0, JSON.stringify({ ir: 'ir.json', drawPlan: 'draw-plan.json' })])
    checkDeep('compile 报告 counts 与信封同构', cReport.counts, cMin.counts)
    check('ir.json 字节等于 compileProject.irJson', readFileSync(cIrAbs, 'utf8'), P.compileProject(MINIMAL_PROJECT).irJson)
    check('draw-plan.json 字节等于 compileProject.drawPlanJson',
      readFileSync(cPlanAbs, 'utf8'), P.compileProject(MINIMAL_PROJECT).drawPlanJson)
    const charsCMin = observe('success', 'minimal-compile-runTool', cMin)
    metrics.envelopes.successTypicalChars = Math.max(charsVMin, charsCMin)

    const cMin2 = await runHost({ action: 'compile', project: clone(MINIMAL_PROJECT) }, wsMain)
    const reportBytes1 = readFileSync(cReportAbs)
    const irBytes1 = readFileSync(cIrAbs)
    const planBytes1 = readFileSync(cPlanAbs)
    const cMin3 = await runHost({ action: 'compile', project: clone(MINIMAL_PROJECT) }, wsMain)
    checkTrue('重复 compile 信封逐值相同（无时间/随机差异）', JSON.stringify(cMin2) === JSON.stringify(cMin)
      && JSON.stringify(cMin3) === JSON.stringify(cMin))
    checkTrue('重复 compile report.json 字节一致', readFileSync(cReportAbs).equals(reportBytes1))
    checkTrue('重复 compile ir.json 字节一致', readFileSync(cIrAbs).equals(irBytes1))
    checkTrue('重复 compile draw-plan.json 字节一致', readFileSync(cPlanAbs).equals(planBytes1))

    const fullFileRel = 'input-full.json'
    const fullFileAbs = path.join(wsMain, fullFileRel)
    const fullInputText = `${JSON.stringify(FULL_PROJECT, null, 2)}\n`
    writeFileSync(fullFileAbs, fullInputText, 'utf8')
    const fullInputHashBefore = sha256(readFileSync(fullFileAbs, 'utf8'))
    const cFull = await runHost({ action: 'compile', project: fullFileRel }, wsMain)
    check('full-valid 通过宿主 project 文件路径 compile ok', cFull.ok, true)
    checkDeep('full compile counts 与独立编译一致', cFull.counts,
      { parts: 6, instances: 6, views: 9, annotations: 8, irElements: 32, drawBatches: 1 })
    const fullIrAbs = absFromPosix(wsMain, cFull.irPath)
    const fullPlanAbs = absFromPosix(wsMain, cFull.drawPlanPath)
    const fullReportAbs = absFromPosix(wsMain, cFull.reportPath)
    checkTrue('full compile 三件落盘且位于本 hash 目录',
      [fullIrAbs, fullPlanAbs, fullReportAbs].every(file => existsSync(file) && file.startsWith(baseTmp)))
    check('full compile ir.json 与纯函数编译字节一致', readFileSync(fullIrAbs, 'utf8'), P.compileProject(FULL_PROJECT).irJson)
    check('full compile draw-plan.json 与纯函数编译字节一致', readFileSync(fullPlanAbs, 'utf8'), P.compileProject(FULL_PROJECT).drawPlanJson)
    checkTrue('宿主不修改源项目文件', sha256(readFileSync(fullFileAbs, 'utf8')) === fullInputHashBefore)
    const fullReportText = readFileSync(fullReportAbs, 'utf8')
    checkTrue('报告/IR/计划内容不含临时绝对路径或盘符',
      ![fullReportText, readFileSync(fullIrAbs, 'utf8'), readFileSync(fullPlanAbs, 'utf8')].some(text => text.includes(baseTmp) || text.includes(tmpRoot)))
    observe('success', 'full-file-compile-runTool', cFull)

    const wsFailSimple = path.join(baseTmp, 'host-fail-simple')
    const missingSheet = clone(MINIMAL_PROJECT); delete missingSheet.sheet
    const fSimple = await runHost({ action: 'compile', project: missingSheet }, wsFailSimple)
    check('项目级失败 compile ok=false/action=compile', `${fSimple.ok}|${fSimple.action}`, 'false|compile')
    check('失败信封 errorCode/errorCount/errorsOmitted', `${fSimple.errorCode}|${fSimple.errorCount}|${fSimple.errorsOmitted}`,
      'DRAWING_DATA_INCOMPLETE|1|0')
    checkTrue('失败信封保留 projectHash/projectId 并给 reportPath', typeof fSimple.projectHash === 'string'
      && fSimple.projectId === 'sample-plate' && isRelativePosix(fSimple.reportPath))
    checkTrue('失败信封无 irPath/drawPlanPath', !Object.hasOwn(fSimple, 'irPath') && !Object.hasOwn(fSimple, 'drawPlanPath'))
    const fSimpleAbs = absFromPosix(wsFailSimple, fSimple.reportPath)
    const fSimpleReport = JSON.parse(readFileSync(fSimpleAbs, 'utf8'))
    checkDeep('失败信封 errors 是报告全量错误的等值前缀', fSimple.errors, fSimpleReport.errors)
    checkDeep('失败报告 schema/action/ok/errorCode/errorCount/warnings/无 artifacts',
      [fSimpleReport.schema, fSimpleReport.action, fSimpleReport.ok, fSimpleReport.errorCode, fSimpleReport.errorCount, fSimpleReport.warnings.length,
        Object.hasOwn(fSimpleReport, 'artifacts'), Object.hasOwn(fSimpleReport, 'counts')],
      ['cad-project-report/1', 'compile', false, 'DRAWING_DATA_INCOMPLETE', 1, 0, false, false])
    checkDeep('失败目录只留 report.json（无半成品 IR/计划）', readdirSync(path.dirname(fSimpleAbs)).sort(), ['report.json'])
    expectError('失败报告内错误保持五字段与路径', fSimpleReport.errors,
      { code: 'DRAWING_DATA_INCOMPLETE', path: '/sheet', count: 1 })
    const charsFailSimple = observe('failure', 'simple-project-failure-runTool', fSimple)
    metrics.envelopes.failureTypicalChars = charsFailSimple

    const wsCleanup = path.join(baseTmp, 'host-cleanup')
    mkdirSync(wsCleanup, { recursive: true })
    writeFileSync(path.join(wsCleanup, 'full.json'), fullInputText, 'utf8')
    const baseHostCompile = P.executeProjectTool({ action: 'compile', project: 'full.json' }, { workspaceDir: wsCleanup })
    checkTrue('清理场景初始 compile 成功并写入旧 IR/计划', baseHostCompile.ok === true
      && existsSync(absFromPosix(wsCleanup, baseHostCompile.irPath))
      && existsSync(absFromPosix(wsCleanup, baseHostCompile.drawPlanPath)))
    const oldReportAbs = absFromPosix(wsCleanup, baseHostCompile.reportPath)
    const oldIrAbs = absFromPosix(wsCleanup, baseHostCompile.irPath)
    const oldPlanAbs = absFromPosix(wsCleanup, baseHostCompile.drawPlanPath)
    const failedAfter = P.executeProjectTool({ action: 'compile', project: 'full.json' }, {
      workspaceDir: wsCleanup, adapterRegistry: {},
    })
    check('同模板同 hash 后续失败 ok=false，errorCode=UNKNOWN_PART_TYPE', `${failedAfter.ok}|${failedAfter.errorCode}`, 'false|UNKNOWN_PART_TYPE')
    check('清理场景失败沿用同一 reportPath', failedAfter.reportPath, baseHostCompile.reportPath)
    checkTrue('失败信封无可用 irPath/drawPlanPath', !Object.hasOwn(failedAfter, 'irPath') && !Object.hasOwn(failedAfter, 'drawPlanPath'))
    checkTrue('同一 hash 目录旧 ir.json/draw-plan.json 被清理', !existsSync(oldIrAbs) && !existsSync(oldPlanAbs)
      && !existsSync(path.join(path.dirname(oldIrAbs), 'ir.json')) && !existsSync(path.join(path.dirname(oldIrAbs), 'draw-plan.json')))
    checkDeep('清理后该 hash 目录只留 report.json', readdirSync(path.dirname(oldReportAbs)).sort(), ['report.json'])
    const afterReport = JSON.parse(readFileSync(oldReportAbs, 'utf8'))
    checkTrue('清理后 report.json 是本次失败事实（ok=false，无 artifacts/counts）', afterReport.ok === false
      && afterReport.errorCode === 'UNKNOWN_PART_TYPE' && !Object.hasOwn(afterReport, 'artifacts')
      && !Object.hasOwn(afterReport, 'counts') && afterReport.errors.length === failedAfter.errorCount)
    observe('failure', 'adapter-failure-after-success-cleanup', failedAfter)

    const worst = clone(MINIMAL_PROJECT)
    for (let index = 0; index < 7; index += 1) worst[`w${index}-${'Q'.repeat(500)}`] = 1
    const wsWorst = path.join(baseTmp, 'host-worst-budget')
    const worstEnv = await runHost({ action: 'compile', project: worst }, wsWorst)
    check('长错误键项目级失败 ok=false / errorCode=UNKNOWN_FIELD', `${worstEnv.ok}|${worstEnv.errorCode}`, 'false|UNKNOWN_FIELD')
    check('N=5：errorCount=7、errors=5、errorsOmitted=2', `${worstEnv.errorCount}|${worstEnv.errors.length}|${worstEnv.errorsOmitted}`, '7|5|2')
    checkTrue('5 条摘要每条紧凑 JSON ≤400 字符', worstEnv.errors.every(error => compactChars(error) <= 400),
      `lens=${worstEnv.errors.map(error => compactChars(error))}`)
    checkTrue('5 条摘要保留五字段、[code] 前缀、hint 非空、objectId 可省略', worstEnv.errors.every(error => (
      (Object.keys(error).sort().join(',') === 'code,hint,message,path'
        || Object.keys(error).sort().join(',') === 'code,hint,message,objectId,path')
      && error.message.startsWith(`[${error.code}] `) && error.hint.length > 0
    )))
    const worstPretty = prettyChars(worstEnv)
    checkTrue('最坏失败信封 JSON.stringify(...,null,2) ≤4,000 字符', worstPretty <= 4000, `chars=${worstPretty}`)
    observe('failure', 'seven-long-unknown-keys-truncated-runTool', worstEnv)
    const worstReportAbs = absFromPosix(wsWorst, worstEnv.reportPath)
    const worstReport = JSON.parse(readFileSync(worstReportAbs, 'utf8'))
    checkTrue('报告保留全量 7 条未截断错误（每条原文 >400）', worstReport.errors.length === 7
      && worstReport.errors.every(error => compactChars(error) > 400))
    checkTrue('摘要 errors 是报告全量错误的前 5 条前缀投影（不删条目/code 不截断，path 可带…截断）',
      worstEnv.errors.every((error, index) => {
        const original = worstReport.errors[index]
        const pathMatches = error.path.endsWith('…')
          ? original.path.startsWith(error.path.slice(0, -1))
          : error.path === original.path
        return error.code === original.code && pathMatches
      }) && worstEnv.errors.length === 5)
    checkDeep('长错误失败目录仅 report.json', readdirSync(path.dirname(worstReportAbs)).sort(), ['report.json'])
    const renderedWorst = tool.output.render({}, worstEnv)
    checkTrue('output.render 返回单个 text block 且逐字等于 pretty JSON、≤4,000 字符', Array.isArray(renderedWorst)
      && renderedWorst.length === 1 && renderedWorst[0]?.type === 'text'
      && renderedWorst[0]?.text === JSON.stringify(worstEnv, null, 2) && renderedWorst[0].text.length <= 4000)

    const wsBadAction = path.join(baseTmp, 'host-bad-action-no-write')
    const badAction = await runHost({ action: 'export', project: clone(MINIMAL_PROJECT) }, wsBadAction)
    expectError('宿主非法 action=export → INVALID_ARGUMENT @ /action', badAction,
      { code: 'INVALID_ARGUMENT', path: '/action', count: 1 })
    checkTrue('非法 action 无 projectHash/projectId/reportPath 且不创建 workspace',
      !Object.hasOwn(badAction, 'projectHash') && !Object.hasOwn(badAction, 'projectId')
      && !Object.hasOwn(badAction, 'reportPath') && !existsSync(wsBadAction))
    observe('failure', 'invalid-action-no-report', badAction)

    const wsMissing = path.join(baseTmp, 'host-missing-file-no-write')
    const missingFile = await runHost({ action: 'validate', project: 'does-not-exist.json' }, wsMissing)
    expectError('项目文件不存在 → PROJECT_FILE_UNREADABLE @ /project', missingFile,
      { code: 'PROJECT_FILE_UNREADABLE', path: '/project', count: 1 })
    checkTrue('文件不可读不写报告/不创建 workspace', !Object.hasOwn(missingFile, 'reportPath')
      && !Object.hasOwn(missingFile, 'projectHash') && !existsSync(wsMissing))
    observe('failure', 'missing-project-file', missingFile)

    const wsBadJson = path.join(baseTmp, 'host-bad-json')
    mkdirSync(wsBadJson, { recursive: true })
    writeFileSync(path.join(wsBadJson, 'bad.json'), '{"schema":', 'utf8')
    const badJson = await runHost({ action: 'validate', project: 'bad.json' }, wsBadJson)
    expectError('项目文件 JSON 语法错 → PROJECT_JSON_INVALID @ /project', badJson,
      { code: 'PROJECT_JSON_INVALID', path: '/project', count: 1 })
    checkTrue('JSON 语法错不写报告/IR 且 workspace 只有源文件', !Object.hasOwn(badJson, 'reportPath')
      && !Object.hasOwn(badJson, 'projectHash') && JSON.stringify(readdirSync(wsBadJson).sort()) === '["bad.json"]')
    observe('failure', 'invalid-project-json', badJson)

    const wsBadRoot = path.join(baseTmp, 'host-bad-root')
    mkdirSync(wsBadRoot, { recursive: true })
    writeFileSync(path.join(wsBadRoot, 'array.json'), '[1,2,3]', 'utf8')
    const badRoot = await runHost({ action: 'validate', project: 'array.json' }, wsBadRoot)
    expectError('项目文件根为数组 → PROJECT_NOT_OBJECT @ /project', badRoot,
      { code: 'PROJECT_NOT_OBJECT', path: '/project', count: 1 })
    checkTrue('根非对象不写报告/无 hash，workspace 未产生输出文件', !Object.hasOwn(badRoot, 'reportPath')
      && !Object.hasOwn(badRoot, 'projectHash') && JSON.stringify(readdirSync(wsBadRoot).sort()) === '["array.json"]')
    observe('failure', 'project-root-not-object', badRoot)

    const inlineControl = await runHost({ action: 'validate', project: { ...clone(MINIMAL_PROJECT) } }, path.join(baseTmp, 'host-inline-control'))
    check('内联普通对象仍是正常入口（对照组 ok=true）', inlineControl.ok, true)
    observe('success', 'inline-clone-validate-control', inlineControl)

    checkTrue('全部成功信封 ≤2,000 字符且典型（最小 validate/compile）≤900', metrics.envelopes.successSamples.every(item => item.chars <= 2000)
      && metrics.envelopes.successTypicalChars <= 900, `typical=${metrics.envelopes.successTypicalChars}`)
    checkTrue('全部失败信封 ≤4,000 字符且典型项目失败 ≤1,800', metrics.envelopes.failureSamples.every(item => item.chars <= 4000)
      && metrics.envelopes.failureTypicalChars <= 1800, `typical=${metrics.envelopes.failureTypicalChars}`)
    checkTrue('每条摘要实测最大 ≤400 字符', metrics.envelopes.maxErrorItemChars <= 400,
      `max=${metrics.envelopes.maxErrorItemChars}`)
    check('N（摘要预览条数）实测=5', metrics.envelopes.errorPreviewLimit, 5)
  })

  await group('-06 原语离线契约：solid/donut/leader、多边界/纸空间 hatch 与 LISP', () => {
    const schemas = internals.toolSchemas()
    const drawSchema = schemas.cad_draw
    const hatchSchema = schemas.cad_hatch
    checkDeep('cad_draw schema required 仍只 entities', drawSchema.required, ['entities'])
    check('cad_draw entities 1..1000 array of object',
      `${drawSchema.properties.entities.type}|${drawSchema.properties.entities.minItems}|${drawSchema.properties.entities.maxItems}|${drawSchema.properties.entities.items.type}`,
      'array|1|1000|object')
    checkDeep('cad_draw 参数名仍仅 drawing/entities/layout', Object.keys(drawSchema.properties).sort(),
      ['drawing', 'entities', 'layout'])
    const drawEntitiesDesc = String(drawSchema.properties.entities.description ?? '')
    checkTrue('cad_draw schema 文档保留 solid/donut/leader/angleUnit',
      drawEntitiesDesc.includes('solid: points[4]') && drawEntitiesDesc.includes('donut: center/innerDiameter/outerDiameter')
      && drawEntitiesDesc.includes('leader: points(≥2)/text?') && drawEntitiesDesc.includes('angleUnit'))
    checkDeep('cad_hatch schema 参数名为旧八项 + layout', Object.keys(hatchSchema.properties).sort(),
      ['angle', 'boundary', 'color', 'drawing', 'layer', 'layout', 'pattern', 'point', 'scale', 'solid'])
    check('cad_hatch boundary 为 string 数组', `${hatchSchema.properties.boundary.type}|${hatchSchema.properties.boundary.items.type}`,
      'array|string')
    check('cad_hatch layout 可选普通字符串', `${hatchSchema.properties.layout.type}|${hatchSchema.properties.layout.required === true}`,
      'string|false')
    check('cad_hatch point 仍恰 2 个 number', `${hatchSchema.properties.point.type}|${hatchSchema.properties.point.minItems}|${hatchSchema.properties.point.maxItems}|${hatchSchema.properties.point.items.type}`,
      'array|2|2|number')
    checkTrue('cad_hatch schema 说明多边界、纸空间仅 boundary、point 仅 Model',
      String(hatchSchema.properties.boundary.description ?? '').includes('可多个')
      && String(hatchSchema.properties.layout.description ?? '').includes('纸空间仅 boundary')
      && String(hatchSchema.properties.layout.description ?? '').includes('Model=模型空间'))

    const solid = { type: 'solid', points: [[10, 20], [40, 20], [35, 45], [12, 38]] }
    const donut = { type: 'donut', center: [40, 30], innerDiameter: 10, outerDiameter: 24 }
    const leader = { type: 'leader', points: [[15, 15], [35, 30], [60, 30]], text: '检验 A' }
    const validate = (name, args) => {
      let error = null
      try { internals.validateToolArgs(name, args) } catch (caught) { error = caught }
      return error
    }
    const accept = (label, name, args) => {
      const error = validate(name, args)
      checkTrue(`${label}: 接受`, error === null, error ? `${error.code ?? ''} ${error.message}` : '')
    }
    const reject = (label, name, args, pattern) => {
      const error = validate(name, args)
      checkTrue(`${label}: 拒绝`, error !== null, '意外通过')
      if (!error) return
      check(`${label}: INVALID_ARGUMENT`, error.code, 'INVALID_ARGUMENT')
      checkMatch(`${label}: 原因`, error.message, pattern)
    }
    accept('solid 四点正例', 'cad_draw', { entities: [solid] })
    accept('SOLID 大写 + 样式字段', 'cad_draw', {
      entities: [{ ...solid, type: 'SOLID', layer: 'PRIM', color: 1, linetype: 'Continuous', lineweight: 25 }],
    })
    accept('donut 正例', 'cad_draw', { entities: [donut] })
    accept('leader 中文注释正例', 'cad_draw', { entities: [leader] })
    accept('旧 line + 新 solid/donut/leader 混合批', 'cad_draw', {
      entities: [{ type: 'line', start: [0, 0], end: [10, 0] }, solid, donut, leader],
    })
    accept('旧类型交 worker 逐项判定（宿主不越权拒绝 mystery）', 'cad_draw', {
      entities: [{ type: 'line', start: [0, 0] }, { type: 'mystery-legacy' }],
    })
    const mixedArgs = { entities: [{ type: 'line', start: [0, 0], end: [10, 0] }, solid, donut, leader] }
    const mixedSnapshot = JSON.stringify(mixedArgs)
    const mixedError = validate('cad_draw', mixedArgs)
    check('混合批实参对象通过校验', mixedError, null)
    check('validateToolArgs 通过后不改写/丢弃原实参对象（同一对象前后对照，供转发）',
      JSON.stringify(mixedArgs), mixedSnapshot)

    reject('solid 仅 3 点', 'cad_draw', { entities: [{ type: 'solid', points: solid.points.slice(0, 3) }] }, /必须恰好 4 个顶点/)
    reject('solid 5 点', 'cad_draw', { entities: [{ type: 'solid', points: [...solid.points, [0, 0]] }] }, /必须恰好 4 个顶点/)
    reject('solid 非有限坐标', 'cad_draw', { entities: [{ type: 'solid', points: [[0, 0], [Infinity, 0], [1, 1], [0, 1]] }] }, /必须是有限数字/)
    reject('solid 零面积共线', 'cad_draw', { entities: [{ type: 'solid', points: [[0, 0], [1, 1], [2, 2], [3, 3]] }] }, /面积为 0/)
    reject('donut 内径不小于外径', 'cad_draw', { entities: [{ ...donut, innerDiameter: 24, outerDiameter: 10 }] }, /outerDiameter 必须大于 innerDiameter/)
    reject('donut 缺 center', 'cad_draw', { entities: [{ type: 'donut', innerDiameter: 10, outerDiameter: 24 }] }, /缺少 center/)
    reject('leader 仅 1 点', 'cad_draw', { entities: [{ type: 'leader', points: [[15, 15]] }] }, /至少需要 2 个点/)
    reject('leader 全部重合', 'cad_draw', { entities: [{ type: 'leader', points: [[15, 15], [15, 15]] }] }, /不能全部重合/)
    reject('leader 纯空白注释', 'cad_draw', { entities: [{ type: 'leader', points: [[0, 0], [10, 10]], text: '   ' }] }, /text 必须是非空字符串/)
    reject('整批先拒绝：合法旧 line + 非法新 solid 整批不通过', 'cad_draw', {
      entities: [{ type: 'line', start: [0, 0], end: [10, 0] }, { type: 'solid', points: [[0, 0], [10, 0], [10, 10]] }],
    }, /必须恰好 4 个顶点/)
    reject('空 entities', 'cad_draw', { entities: [] }, /不能为空数组/)
    reject('entities 超过 1000', 'cad_draw', {
      entities: Array.from({ length: 1001 }, () => ({ type: 'point', position: [0, 0] })),
    }, /最多 1000/)

    accept('cad_hatch point 旧路径', 'cad_hatch', { point: [5, 5], pattern: 'ANSI31' })
    accept('cad_hatch point + layout Model', 'cad_hatch', { point: [5, 5], layout: 'Model' })
    accept('cad_hatch 单边界旧路径', 'cad_hatch', { boundary: ['8A'] })
    accept('cad_hatch 多边界 + 纸空间 Layout1 合法', 'cad_hatch', {
      boundary: ['h1', 'h2', 'h3'], pattern: 'ANSI31', scale: 2, layout: 'Layout1',
    })
    const legalHatchArgs = { boundary: ['h1', 'h2', 'h3'], pattern: 'ANSI31', scale: 2, layout: 'Layout1' }
    const legalHatchSnapshot = JSON.stringify(legalHatchArgs)
    validate('cad_hatch', legalHatchArgs)
    check('合法纸空间 boundary 参数校验后原样保留（供转发）', JSON.stringify(legalHatchArgs), legalHatchSnapshot)
    reject('cad_hatch 无 point/boundary', 'cad_hatch', { pattern: 'ANSI31' }, /需要 point/)
    reject('cad_hatch point 与 boundary 互斥', 'cad_hatch', { point: [0, 0], boundary: ['8A'] }, /只能传一个/)
    reject('cad_hatch boundary 空数组', 'cad_hatch', { boundary: [] }, /不能为空数组/)
    reject('cad_hatch boundary 裸字符串', 'cad_hatch', { boundary: '8A' }, /必须是闭合实体句柄数组/)
    reject('cad_hatch boundary 重复句柄（忽略大小写/空白）', 'cad_hatch', { boundary: ['8A', ' 8a '] }, /句柄重复/)
    reject('cad_hatch 句柄含引号', 'cad_hatch', { boundary: ['8A"'] }, /非法控制字符或引号/)
    reject('cad_hatch 点模式纸空间 Layout1 拒绝', 'cad_hatch', { point: [0, 0], layout: 'Layout1' }, /point 模式只支持模型空间/)
    reject('cad_hatch 点模式命名布局 Model-2 拒绝', 'cad_hatch', { point: [0, 0], layout: 'Model-2' }, /point 模式只支持模型空间/)
    reject('cad_hatch layout 非字符串', 'cad_hatch', { boundary: ['8A'], layout: 5 }, /layout 必须是非空布局名字符串/)
    reject('cad_hatch point 形状非法', 'cad_hatch', { point: [10] }, /恰好 2 项/)
    reject('cad_hatch boundary 超过 500', 'cad_hatch', {
      boundary: Array.from({ length: 501 }, (_, index) => `H${index}`),
    }, /最多 500/)

    // 不启动假 worker：用公开 execute 的调用点与 worker 预检序做静态转发/先拒绝证据。
    const hostSource = readFileSync(path.join(root, 'index.js'), 'utf8')
    const hatchStart = hostSource.indexOf("name: 'cad_hatch'")
    const hatchCallStart = hostSource.indexOf("return callCad('hatch', {", hatchStart)
    const hatchCallEnd = hostSource.indexOf('}, exec)', hatchCallStart)
    const hatchCall = hatchCallStart > hatchStart && hatchCallEnd > hatchCallStart
      ? hostSource.slice(hatchCallStart, hatchCallEnd) : ''
    checkTrue('cad_hatch 宿主 execute 调用 callCad(hatch) 且在同一对象转发 boundary/layout',
      /callCad\('hatch',\s*\{/.test(hatchCall) && /\bboundary\b/.test(hatchCall) && /\blayout\b/.test(hatchCall)
      && /layout\s*=\s*typeof args\.layout/.test(hostSource.slice(hatchStart, hatchCallStart)))
    checkTrue('cad_hatch 纸空间合法 boundary 参数未在宿主侧被丢弃或改写',
      legalHatchArgs.boundary.join(',') === 'h1,h2,h3' && legalHatchArgs.layout === 'Layout1')

    const workerText = readFileSync(path.join(root, 'cad-worker.ps1'), 'ascii')
    const opDrawBody = /function Op-Draw[^\n]*\{[\s\S]*?\n\}/.exec(workerText)?.[0] ?? ''
    const prevalidateAt = opDrawBody.indexOf('$null = Get-NewPrimitiveGeometry -Spec $spec')
    const drawBackupAt = opDrawBody.indexOf('Backup-Document -Document $doc')
    const drawMarkAt = opDrawBody.indexOf('StartUndoMark')
    checkTrue('worker Op-Draw 先对整批新原语预校验，再备份/开始撤销标记',
      prevalidateAt > 0 && prevalidateAt < drawBackupAt && prevalidateAt < drawMarkAt
      && opDrawBody.includes('EndUndoMark'))
    const newEntityBody = /function New-Entity \{[\s\S]*?\n\}/.exec(workerText)?.[0] ?? ''
    checkTrue('worker 新原语走原生构造分支且有旧图元分支',
      newEntityBody.includes("'solid' {") && newEntityBody.includes("'donut' {") && newEntityBody.includes("'leader' {")
      && workerText.includes("'vla-AddSolid") && workerText.includes('vla-SetBulge') && workerText.includes("'vla-AddLeader"))
    const hatchBody = /function Op-Hatch \{[\s\S]*?\n\}/.exec(workerText)?.[0] ?? ''
    const planAt = hatchBody.indexOf('Get-HatchBoundaryPlan -Document $doc -Boundary $a.boundary')
    const hatchBackupAt = hatchBody.indexOf('Backup-Document -Document $doc')
    const hatchMarkAt = hatchBody.indexOf('StartUndoMark')
    checkTrue('worker Op-Hatch 先解析多边界计划再备份/撤销标记，失败前不写入',
      planAt > 0 && planAt < hatchBackupAt && planAt < hatchMarkAt && hatchBody.includes('EndUndoMark'))
    checkTrue('worker dispatch 仍把 hatch 路由到 Op-Hatch',
      /'hatch'\s*\{\s*\$data\s*=\s*Op-Hatch\b/.test(workerText))
    check('cad_draw/cad_hatch 仍走备份策略', `${internals.shouldBackup('cad_draw', {}, false)}|${internals.shouldBackup('cad_hatch', {}, false)}`, 'true|true')

    const packageJson = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'))
    checkTrue('package.json.files 包含 lisp（LISP 随包）', Array.isArray(packageJson.files) && packageJson.files.includes('lisp'))
    const lispPath = path.join(root, 'lisp/lib/dsh-primitives.lsp')
    const lispBuffer = readFileSync(lispPath)
    const lispText = lispBuffer.toString('utf8')
    checkTrue('lisp/lib/dsh-primitives.lsp 存在且非空', lispBuffer.length > 1000)
    checkTrue('LISP 文件 ASCII-only（全部字节 <0x80）', [...lispBuffer].every(byte => byte < 0x80))
    for (const fn of ['solid', 'donut', 'leader', 'hatch']) {
      checkTrue(`LISP 定义 dsh:${fn}`, new RegExp(`\\(defun\\s+dsh:${fn}\\b`).test(lispText))
    }
    let depth = 0
    let minDepth = 0
    let inString = false
    let escaped = false
    let inComment = false
    let unclosedString = false
    for (const char of lispText) {
      if (inComment) {
        if (char === '\n' || char === '\r') inComment = false
        continue
      }
      if (inString) {
        if (escaped) escaped = false
        else if (char === '\\') escaped = true
        else if (char === '"') inString = false
        continue
      }
      if (char === ';') { inComment = true; continue }
      if (char === '"') { inString = true; continue }
      if (char === '(') depth += 1
      else if (char === ')') { depth -= 1; if (depth < minDepth) minDepth = depth }
    }
    unclosedString = inString
    check('LISP 括号平衡（忽略字符串/行注释后 depth 回到 0，且无负深度）',
      `${depth}|${minDepth}|${unclosedString}`, '0|0|false')
    checkDeep('LISP 四个 dsh:* 入口名字唯一且各出现一次', [...lispText.matchAll(/\(defun\s+(dsh:[A-Za-z0-9_-]+)/g)].map(match => match[1]).sort(),
      ['dsh:donut', 'dsh:hatch', 'dsh:leader', 'dsh:solid'])
  })

  await group('旧工具面/目录/预算/交付检查零回归', () => {
    const OLD_TOOL_ORDER = [
      'cad_connect', 'cad_status', 'cad_query', 'cad_draw', 'cad_command', 'cad_lisp', 'cad_preview',
      'cad_edit', 'cad_layer', 'cad_dim', 'cad_title', 'cad_undo', 'cad_transaction', 'cad_inspect',
      'cad_batch_plot', 'cad_selftest', 'cad_frame', 'cad_diff', 'cad_layout', 'cad_rename', 'cad_clean',
      'cad_hatch', 'cad_symbol', 'cad_part', 'cad_xref', 'cad_bench', 'cad_fonts', 'cad_batch_attr',
      'cad_text', 'cad_pdf', 'cad_plot_style', 'cad_bom', 'cad_standard', 'cad_package', 'cad_finalize',
      'cad_deliver', 'cad_file', 'cad_workspace', 'cad_snapshot',
    ]
    const OLD_CORE_NAMES = [
      'cad_connect', 'cad_status', 'cad_query', 'cad_inspect', 'cad_draw', 'cad_edit', 'cad_undo',
      'cad_file', 'cad_preview', 'cad_batch_plot', 'cad_package', 'cad_workspace', 'cad_lisp',
      'cad_command', 'cad_text', 'cad_layer', 'cad_standard',
    ]
    const tools = internals.toolList()
    const liveNames = tools.map(tool => tool.name)
    check('工具总数 40', tools.length, 40)
    checkDeep('旧 39 工具名称与顺序原样保留', liveNames.slice(0, 39), OLD_TOOL_ORDER)
    check('cad_project 追加末尾且不重排旧目录', liveNames[39], 'cad_project')
    check('40 个工具名唯一', new Set(liveNames).size, 40)
    const coreNames = internals.coreToolNames()
    check('CORE_TOOL_NAMES 18 项', coreNames.length, 18)
    checkTrue('旧 17 核心工具全部保留', OLD_CORE_NAMES.every(name => coreNames.includes(name)))
    checkTrue('cad_project 在核心集且核心集无重复', coreNames.includes('cad_project') && new Set(coreNames).size === 18)
    check('默认 full 选择 40 工具', internals.selectedTools().length, 40)
    try {
      process.env.DSH_AUTO_CAD_TOOLSET = 'core'
      const selectedCore = internals.selectedTools()
      check('core 模式选择 18 工具且含 cad_project', `${selectedCore.length}|${selectedCore.includes('cad_project')}`, '18|true')
    } finally {
      delete process.env.DSH_AUTO_CAD_TOOLSET
    }
    check('面板路由仍 16 条', internals.panelRoutePaths().length, 16)

    const workerText = readFileSync(path.join(root, 'cad-worker.ps1'), 'ascii')
    const dispatchBody = /function Invoke-CadRequest[\s\S]*?\n\}/.exec(workerText)?.[0] ?? ''
    const workerOps = [...dispatchBody.matchAll(/^\s+'([a-z_]+)'\s*\{\s*\$data\s*=\s*(Op-[A-Za-z]+)/gm)].map(match => match[1])
    check('worker op 仍 42（新增原语未增 op，cad_project 无 op）', workerOps.length, 42)
    checkTrue('没有任何 worker op 映射到 cad_project', !Object.values(internals.opToolNames()).includes('cad_project'))
    check('backup policy 与 40 工具一一覆盖', `${internals.backupPolicyTools().length}|${sameSorted(internals.backupPolicyTools(), liveNames)}`, '40|true')
    checkFalse('cad_project 不申请图纸备份', internals.shouldBackup('cad_project', {}, false))
    checkFalse('cad_project 不改图/不触发事务回滚', internals.toolModifiesDrawing('cad_project'))
    checkFalse('cad_project 不进入面板自动重跑策略', internals.isRerunAllowed('cad_project', {}))

    const descriptionChars = tools.reduce((sum, tool) => sum + String(tool.description ?? '').length, 0)
    const schemaChars = tools.reduce((sum, tool) => sum + Number(tool.schemaChars ?? 0), 0)
    check('工具描述合计 3,605 字符', descriptionChars, 3605)
    check('工具 schema 合计 29,793 字符', schemaChars, 29793)
    check('工具面合计 33,398 字符', descriptionChars + schemaChars, 33398)
    checkTrue('工具面 ≤ W1 最坏预留 33,441 且 ≤ 硬上限 33,500', descriptionChars + schemaChars <= 33441
      && descriptionChars + schemaChars <= 33500)
    check('对 33,500 硬上限余量仍 102 字符', 33500 - (descriptionChars + schemaChars), 102)
    check('对 33,441 预留余量仍 43 字符', 33441 - (descriptionChars + schemaChars), 43)
    const projectTool = internals.findTool('cad_project')
    const projectSchemaChars = JSON.stringify(internals.toolSchemas().cad_project).length
    check('cad_project 面字符 = 123 + 396 = 519', `${projectTool.description.length}|${projectSchemaChars}|${projectTool.description.length + projectSchemaChars}`,
      '123|396|519')

    const deliver = internals.deliverContract()
    const DELIVER_ORDER = [
      'drawing.dimensions', 'drawing.units', 'drawing.sheets', 'drawing.scale', 'drawing.titleblock',
      'drawing.fonts', 'drawing.lineweights', 'drawing.dim_values', 'pdf.sheet', 'pdf.text',
      'pair.sheet_match', 'pair.title_match', 'gear.process_match', 'gear.contour_closed', 'gear.params',
      'gear.process_default', 'gear.process_declared', 'gear.process_unrecorded', 'standard.material',
      'standard.fit', 'standard.ra', 'standard.heat_treatment', 'bom.rows', 'input.files',
    ]
    checkDeep('cad_deliver 24 项检查 ID 与冻结顺序', deliver.checkOrder, DELIVER_ORDER)
    check('cad_deliver 严重度计数 15 error + 9 warn',
      `${deliver.checkOrder.filter(id => deliver.checkSeverity[id] === 'error').length}|${deliver.checkOrder.filter(id => deliver.checkSeverity[id] === 'warn').length}`,
      '15|9')
    const gearIds = deliver.checkOrder.filter(id => id.startsWith('gear.'))
    check('gear.* 检查仍 6 项', gearIds.length, 6)
    checkDeep('gear.* 六项 ID 不变', gearIds, [
      'gear.process_match', 'gear.contour_closed', 'gear.params',
      'gear.process_default', 'gear.process_declared', 'gear.process_unrecorded',
    ])
    const finalize = internals.finalizeChecks()
    checkDeep('cad_finalize 13 项检查与顺序不变', finalize.checkOrder, [
      'drawing.file', 'drawing.sheets', 'drawing.units', 'drawing.dimensions', 'drawing.titleblock',
      'drawing.fonts', 'drawing.layers', 'drawing.lineweights', 'drawing.xref', 'drawing.scale',
      'deliverables', 'deliverables.drawing', 'deliverables.pdf',
    ])
    check('finalize 硬闸门 require 值仍仅 drawing/pdf', JSON.stringify(finalize.requireValues), JSON.stringify(['drawing', 'pdf']))
    const packageJson = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'))
    checkTrue('package files 仍包含 drawing/geometry/view/adapters/lisp 五个交付目录',
      ['lib/drawing', 'lib/geometry', 'lib/view', 'lib/adapters', 'lisp'].every(entry => packageJson.files?.includes(entry)))
  })

  await group('旧 cad_part 11 型/16 金样记录/7 异常文本零回归', async () => {
    const EXPECTED_TYPES = ['gear', 'internalGear', 'rack', 'shaft', 'bolt', 'nut', 'washer', 'key', 'pin', 'bearing', 'spring']
    checkDeep('PART_TYPES 仍恰 11 型且保持原顺序', [...Parts.PART_TYPES], EXPECTED_TYPES)
    checkDeep('加法导出 LEGACY_PART_TYPES 与 PART_TYPES 同序', [...Parts.LEGACY_PART_TYPES], EXPECTED_TYPES)
    checkTrue('LEGACY_PART_TYPES 与 PART_REGISTRY 冻结', Object.isFrozen(Parts.LEGACY_PART_TYPES)
      && Object.isFrozen(Parts.PART_REGISTRY) && Object.keys(Parts.PART_REGISTRY).length === 11)
    check('buildPart 仍为公开异步函数', typeof Parts.buildPart, 'function')

    const recordCases = [
      {
        name: 'shaft/default', type: 'shaft', params: {}, ok: false,
        error: '轴段 segments 必填，例如 [{diameter:20,length:30},{diameter:30,length:40}]',
      },
      {
        name: 'shaft/segments', type: 'shaft',
        params: { segments: [{ diameter: 20, length: 30 }, { diameter: 30, length: 40 }], keyways: [{ segment: 2, length: 18, depth: 4 }] },
        ok: true, keys: ['entities', 'meta'], entities: 21, bytes: 1549,
        sha256: '8dd4e0ce5bb8202675b1b6e2afd12a96b20e04ed5de372f07be9936d9a40ad1f',
      },
      {
        name: 'shaft/alias-upper', type: 'SHAFT', params: { segments: [{ diameter: 16, length: 25 }], chamfer: 0 },
        ok: true, keys: ['entities', 'meta'], entities: 9, bytes: 762,
        sha256: 'e4e2ec5cebd227e6be504fc2763f01ab505571b192fa538e0c51e429a3f3eb96',
      },
      {
        name: 'bolt/default', type: 'bolt', params: {}, ok: true, keys: ['entities', 'meta'], entities: 12, bytes: 1019,
        sha256: '3b1824d4097dcf7d210590741ea1020da16683fcdc462d3f8039f1c1702dd8b9',
      },
      {
        name: 'bolt/explicit', type: 'bolt', params: { diameter: 16, length: 80, threadLength: 30, label: true },
        ok: true, keys: ['entities', 'meta'], entities: 13, bytes: 1174,
        sha256: '83a113f21468e9a7a26fadaf53c16dbd790d5205dbf5142be061433e72ea7fa8',
      },
      {
        name: 'nut/default', type: 'nut', params: {}, ok: true, keys: ['entities', 'meta'], entities: 14, bytes: 1050,
        sha256: 'e64446961be71c0212ceb96e36249fb6ea4785afc80ea430b4c2d38a5e43a71a',
      },
      {
        name: 'nut/explicit', type: 'nut', params: { diameter: 16, thickness: 20 }, ok: true,
        keys: ['entities', 'meta'], entities: 14, bytes: 1193,
        sha256: 'b340e94a1ddeb9a27e2c0432af99b61793c72921684fe38447c582de085c4da4',
      },
      {
        name: 'washer/default', type: 'washer', params: {}, ok: true, keys: ['entities', 'meta'], entities: 4, bytes: 406,
        sha256: '17607fc601800ea4447ae5cd0dead34ccc822018386a0f4e92d18477a5e866fe',
      },
      {
        name: 'key/default', type: 'key', params: {}, ok: true, keys: ['entities', 'meta'], entities: 5, bytes: 541,
        sha256: 'ebbe3df7f6693ac18f5207f5b1e296259a4d2961b7850171cd2e32595ed4ec1e',
      },
      {
        name: 'pin/default', type: 'pin', params: {}, ok: true, keys: ['entities', 'meta'], entities: 2, bytes: 332,
        sha256: '4cb0964e1a02ecb98e54717d21da2c521241c5412217d48fa8a55b43c71bdd6b',
      },
      {
        name: 'bearing/default', type: 'bearing', params: {}, ok: true, keys: ['entities', 'meta'], entities: 19, bytes: 1678,
        sha256: 'f31e2c9a1a3efd1ed28e5a0bc7848fcc7e275c41175d12f8d8cff5189c17a35d',
      },
      {
        name: 'spring/default', type: 'spring', params: {}, ok: true, keys: ['entities', 'meta'], entities: 11, bytes: 1369,
        sha256: '04f252219cc630d88220582555efe0c4818a3be9cf62a85054d5d19e8add1866',
      },
      {
        name: 'gear/machining-simplified', type: 'gear', params: { module: 2, teeth: 20 },
        options: { gear: { process: 'machining', mode: 'simplified', rootStyle: 'none' } },
        ok: true, keys: ['degradedFromTrochoid', 'entities', 'geometryEntityCount', 'meta', 'mode', 'rootStyle', 'rootStyleRequested', 'table', 'warnings'],
        entities: 7, bytes: 2253, sha256: 'cde28238322d49a967565b846aeb8bdcc2ffc259c22d5ff388737e86cfda5e23',
      },
      {
        name: 'gear/cutting-profile-fillet', type: 'gear', params: { module: 3, teeth: 24 },
        options: { gear: { process: 'cutting', mode: 'profile', rootStyle: 'fillet' } },
        ok: true, keys: ['degradedFromTrochoid', 'entities', 'geometryEntityCount', 'meta', 'mode', 'rootStyle', 'rootStyleRequested', 'table', 'warnings'],
        entities: 6, bytes: 28796, sha256: 'a36221b854b585727ca14a46506c0c77f2337fc6a4ea09e6e5d9926bad219dc4',
      },
      {
        name: 'internalGear/profile', type: 'internalGear', params: { module: 3, teeth: 40 },
        options: { gear: { process: 'cutting', mode: 'profile', rootStyle: 'none' } },
        ok: true, keys: ['degradedFromTrochoid', 'entities', 'geometryEntityCount', 'meta', 'mode', 'normalizedParams', 'rootStyle', 'rootStyleRequested', 'table', 'warnings'],
        entities: 6, bytes: 34788, sha256: '4ce922119bbf9e39bd101e2ebc7f1faf148f1fa62149f0e9865c6828f3444e40',
      },
      {
        name: 'rack/simplified', type: 'rack', params: { module: 2, teeth: 20 },
        options: { gear: { process: 'cutting', mode: 'profile', rootStyle: 'none' } },
        ok: true, keys: ['degradedFromTrochoid', 'entities', 'geometryEntityCount', 'meta', 'mode', 'normalizedParams', 'rootStyle', 'rootStyleRequested', 'table', 'warnings'],
        entities: 4, bytes: 16566, sha256: '5c0bc3c755c9013d733dbef8145adf916a2735fe2ed6d04578ce046ba31f1184',
      },
    ]
    let recordsPassed = 0
    for (const item of recordCases) {
      const failedBefore = failed
      let result = null
      let thrown = null
      try {
        result = item.options === undefined
          ? await Parts.buildPart(item.type, item.params)
          : await Parts.buildPart(item.type, item.params, item.options)
      } catch (error) { thrown = error }
      if (item.ok) {
        checkTrue(`${item.name}: buildPart 成功不抛错`, thrown === null, thrown ? `${thrown?.message ?? thrown}` : '')
        if (thrown === null) {
          checkDeep(`${item.name}: 顶层键集合`, Object.keys(result).sort(), item.keys)
          check(`${item.name}: entities 数`, result.entities?.length, item.entities)
          const canonical = D.canonicalStringify(result)
          check(`${item.name}: canonical UTF-8 字节数`, Buffer.byteLength(canonical, 'utf8'), item.bytes)
          check(`${item.name}: canonical sha256`, sha256(canonical), item.sha256)
        }
      } else {
        checkTrue(`${item.name}: 已知失败项仍抛错`, thrown !== null, '未抛错')
        check(`${item.name}: 错误文本`, String(thrown?.message ?? thrown), item.error)
      }
      if (failed === failedBefore) recordsPassed += 1
    }
    check('16 条金样记录（15 成功 + 1 已知失败）均逐项命中', recordsPassed, 16)

    const errorCases = [
      ['unknown-type', 'nope', {}, undefined, '未知零件类型 "nope"；可用：gear、internalGear、rack、shaft、bolt、nut、washer、key、pin、bearing、spring'],
      ['gear/missing-options', 'gear', { module: 2, teeth: 20 }, undefined, 'gear 需要已解析的齿轮控制面 options.gear{process,mode,rootStyle}'],
      ['gear/empty-options', 'gear', { module: 2, teeth: 20 }, {}, 'gear 需要已解析的齿轮控制面 options.gear{process,mode,rootStyle}'],
      ['gear/null-control', 'gear', { module: 2, teeth: 20 }, { gear: null }, 'gear 需要已解析的齿轮控制面 options.gear{process,mode,rootStyle}'],
      ['internalGear/missing-options', 'internalGear', {}, {}, 'internalGear 需要已解析的齿轮控制面 options.gear{process,mode,rootStyle}'],
      ['shaft/bad-diameter', 'shaft', { segments: [{ diameter: 0, length: 10 }] }, undefined, '第 1 段直径 diameter 必须是正数（单位 mm），收到 0'],
      ['bolt/bad-diameter', 'bolt', { diameter: 0 }, undefined, 'diameter（螺纹公称直径 d） 必须是正数（单位 mm），收到 0'],
    ]
    let errorsPassed = 0
    for (const [name, type, params, options, message] of errorCases) {
      const failedBefore = failed
      let thrown = null
      try {
        if (options === undefined) await Parts.buildPart(type, params)
        else await Parts.buildPart(type, params, options)
      } catch (error) { thrown = error }
      checkTrue(`${name}: 异常用例仍抛错`, thrown !== null, '未抛错')
      check(`${name}: canonical 错误文本逐字一致`, String(thrown?.message ?? thrown), message)
      if (failed === failedBefore) errorsPassed += 1
    }
    check('7 条旧异常错误文本全部零回归', errorsPassed, 7)
    metrics.legacy = {
      partTypes: EXPECTED_TYPES.length,
      partTypeNames: EXPECTED_TYPES,
      records: recordCases.length,
      successRecords: recordCases.filter(item => item.ok).length,
      knownFailureRecords: recordCases.filter(item => !item.ok).length,
      recordsPassed,
      errorCases: errorCases.length,
      errorsPassed,
      ok: recordsPassed === 16 && errorsPassed === 7,
      recordNames: recordCases.map(item => item.name),
      errorNames: errorCases.map(([name]) => name),
    }
  })
}

// ==== GROUPS_INSERT ====

async function main() {
  try {
    const mod = await import(pathToFileURL(path.join(root, 'index.js')).href)
    internals = mod.__test
    if (!internals) throw new Error('index.js 未导出 __test')
    workerSeqBaseline = internals.workerCallSeqForTest()
    await runGroups()
  } catch (error) {
    fatalError = error
    await group('启动与导入（失败记录）', () => {
      record(false, '宿主 __test 可用且测试组无未捕获异常', `${error?.stack ?? error}`)
    })
    try { console.error(error?.stack ?? error) } catch { /* ignore */ }
  }
  restoreEnv()
  await group('纯函数性与隔离：零 worker 调用、环境恢复、临时目录清理', () => {
    checkTrue('假 worker 落盘 marker 不存在（真实 cad_project 路径 0 次 worker 调用）', !existsSync(workerMarker))
    if (internals) {
      check('workerCallSeq 全程未增长', internals.workerCallSeqForTest(), workerSeqBaseline)
      check('daemon 未创建子进程（childPid=null）', internals.daemonInfo().childPid, null)
    } else {
      checkTrue('宿主 __test 可用（隔离检查）', false, '初始化失败，无法读 worker 计数')
    }
    checkTrue('测试临时根位于 os.tmpdir()', baseTmp.startsWith(tmpRoot))
    checkTrue('测试开始时临时根存在', existsSync(baseTmp))
    checkTrue('环境变量已恢复到运行前值', ENV_KEYS.every(key => (
      savedEnv[key] === undefined ? !Object.hasOwn(process.env, key) : process.env[key] === savedEnv[key]
    )))
    let cleaned = false
    try {
      rmSync(baseTmp, { recursive: true, force: true, maxRetries: 8, retryDelay: 80 })
      cleaned = !existsSync(baseTmp)
    } catch { cleaned = false }
    checkTrue('os.tmpdir() 隔离临时目录及其文件已清理', cleaned)
    metrics.writeScope.cleaned = cleaned
  })

  // 若隔离组自身异常，再兜底清理一次，保证不残留临时目录/污染 env。
  try { rmSync(baseTmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 }) } catch { /* ignore */ }
  restoreEnv()

  const reportTarget = (() => {
    const args = process.argv.slice(2)
    const reportArgs = args.filter(arg => arg.startsWith('--report='))
    if (args.some(arg => !arg.startsWith('--report='))) return { error: `未知参数：${args.filter(a => !a.startsWith('--report=')).join(' ')}` }
    if (reportArgs.length > 1) return { error: '--report 只能出现一次' }
    if (reportArgs.length === 0) return null
    const target = reportArgs[0].slice('--report='.length)
    if (!target.trim()) return { error: '--report 需要非空路径' }
    return { target: path.resolve(process.cwd(), target) }
  })()

  const report = {
    schema: 'v0520-regression-report/1',
    runId: RUN_ID,
    ok: failed === 0 && !reportTarget?.error,
    runtime: {
      node: process.version,
      platform: process.platform,
      arch: process.arch,
      maxRssKb: process.resourceUsage().maxRSS,
    },
    totals: { groups: groups.length, assertions: passed + failed, passed, failed },
    durationMs: roundMs(performance.now() - suiteStartedAt),
    groups: groups.map(g => ({
      name: g.name, assertions: g.assertions, passed: g.passed, failed: g.failed,
      durationMs: g.durationMs, failures: g.failures,
    })),
    metrics: {
      envelopes: {
        successTypicalChars: metrics.envelopes.successTypicalChars,
        successMaxChars: metrics.envelopes.successMaxChars,
        failureTypicalChars: metrics.envelopes.failureTypicalChars,
        failureMaxChars: metrics.envelopes.failureMaxChars,
        maxErrorItemChars: metrics.envelopes.maxErrorItemChars,
        errorPreviewLimit: metrics.envelopes.errorPreviewLimit,
        successSamples: metrics.envelopes.successSamples,
        failureSamples: metrics.envelopes.failureSamples,
      },
      determinism: metrics.determinism,
      legacy: metrics.legacy,
      writeScope: metrics.writeScope,
    },
    fatalError: fatalError ? String(fatalError?.stack ?? fatalError) : null,
  }

  if (reportTarget?.error) {
    console.log(`FAIL - ${reportTarget.error}`)
    process.exitCode = 1
  } else if (reportTarget?.target) {
    try {
      mkdirSync(path.dirname(reportTarget.target), { recursive: true })
      writeFileSync(reportTarget.target, `${JSON.stringify(report, null, 2)}\n`, 'utf8')
      console.log(`# report: ${reportTarget.target}`)
    } catch (error) {
      console.log(`FAIL - 写入 --report 失败：${error?.message ?? error}`)
      report.ok = false
      process.exitCode = 1
    }
  }
  console.log(`V0520 REGRESSION: groups=${groups.length} assertions=${passed + failed} passed=${passed} failed=${failed} durationMs=${roundMs(performance.now() - suiteStartedAt)}`)
  if (failed > 0) process.exitCode = 1
}

const suiteStartedAt = performance.now()
await main()
