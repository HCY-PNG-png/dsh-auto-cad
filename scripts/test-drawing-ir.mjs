#!/usr/bin/env node
/**
 * v0.52.0-09 · 二维 Drawing IR 与输出适配定向测试
 *
 * 覆盖：
 *  - 公开常量/API、createIRElement/createIR 纯构造（默认 annotations:[]、不改入参、不补默认字段）；
 *  - 10 类元素正例（冻结字段、相似变换后的几何/尺寸、raw cad_draw 与 worker 步骤结构、mapping/entities 守恒）；
 *  - 三种 symbol 的双实体公式、多实体展开与跨批；4,998 polyline + 1 symbol 边界子例；
 *  - dimension 六种 kind 只生成原生 raw dim；hatch 只生成“闭合边界 polyline + hatch 指令”；table 仅模型空间原生 bom_table；
 *  - annotations 兼容面（7 类 payload、占位/类型/值域/重复/格式、owner:ann 回溯；不判目标存在）；
 *  - N-IR-01..05 与 BND-08 大边界；错误全量/排序/去重/五字段/objectId 归属；失败关闭；确定性（含独立子进程）。
 *
 * 纯 Node ESM、零第三方依赖：只 import 产品模块；不读中间目录、不写盘、不启动 AutoCAD/worker、不联网。
 * 输出逐条 "ok - " / "FAIL - "，结尾 "DRAWING IR: passed/total"；有失败 exit 1。
 *
 * 用法：node scripts/test-drawing-ir.mjs
 *       node scripts/test-drawing-ir.mjs --determinism-child   （内部：打印一份确定性摘要供父进程比对）
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { performance } from 'node:perf_hooks'
import { fileURLToPath } from 'node:url'
import {
  IR_SCHEMA_ID,
  IR_SPEC_VERSION,
  IR_UNITS,
  IR_ELEMENT_TYPES,
  IR_SYMBOL_KINDS,
  IR_LIMITS,
  createIRElement,
  createIR,
  validateIR,
  convertToDrawPlan,
  serializeIR,
  serializeDrawPlan,
} from '../lib/drawing/ir/index.js'

/* =========================================================================================
 * 测试运行器 / 断言计数
 * ======================================================================================= */
let passed = 0
let total = 0
let assertionCount = 0

function report(name, fn) {
  total += 1
  try {
    fn()
    passed += 1
    console.log(`ok - ${name}`)
  } catch (error) {
    const message = String(error && error.message ? error.message : error).split('\n').slice(0, 8).join(' | ')
    console.log(`FAIL - ${name} :: ${message}`)
    if (error && typeof error.stack === 'string') {
      const frames = error.stack.split('\n').filter((line) => line.includes('test-drawing-ir.mjs')).slice(0, 4)
      if (frames.length > 0) console.log(`       ${frames.join('\n       ')}`)
    }
  }
}

function ok(value, message) {
  assertionCount += 1
  assert.ok(value, message)
}
function eq(actual, expected, message) {
  assertionCount += 1
  assert.deepStrictEqual(actual, expected, message)
}
function strict(actual, expected, message) {
  assertionCount += 1
  assert.strictEqual(actual, expected, message)
}
function near(actual, expected, tolerance, message) {
  assertionCount += 1
  const good = typeof actual === 'number' && Number.isFinite(actual) && Math.abs(actual - expected) <= tolerance
  assert.ok(good, `${message || 'near'}: expected ${expected} ±${tolerance}, got ${actual}`)
}
function nearPoint(actual, expected, tolerance, message) {
  ok(Array.isArray(actual) && actual.length === 2, `${message || 'point'}: not a pair`)
  near(actual[0], expected[0], tolerance, `${message || 'point'}[0]`)
  near(actual[1], expected[1], tolerance, `${message || 'point'}[1]`)
}

/* =========================================================================================
 * 通用常量与夹具辅助
 * ======================================================================================= */
const INC = 'DRAWING_DATA_INCOMPLETE'
const TY = 'INVALID_FIELD_TYPE'
const VAL = 'INVALID_FIELD_VALUE'
const UNK = 'UNKNOWN_FIELD'
const FNA = 'FIELD_NOT_ALLOWED'
const BAD_ID = 'INVALID_ID'
const DUP = 'DUPLICATE_ID'
const INV_REF = 'INVALID_REFERENCE'
const DANGLE = 'DANGLING_REFERENCE'
const UNSUP_SCHEMA = 'UNSUPPORTED_SCHEMA_VERSION'
const UNSUP_SPEC = 'UNSUPPORTED_SPEC_VERSION'
const UNSUP_ELEM = 'UNSUPPORTED_IR_ELEMENT'
const UNSUP_FORM = 'UNSUPPORTED_OUTPUT_FORM'
const LINEWEIGHTS = [-3, -2, -1, 0, 5, 9, 13, 15, 18, 20, 25, 30, 35, 40, 50, 53, 60, 70, 80, 90, 100, 106, 120, 140, 158, 200, 211]
const DIM_KINDS = ['aligned', 'linear', 'radial', 'diametric', 'angular', 'arc']
const TEXT_ALIGNS = ['left', 'center', 'right', 'middle']
const STYLE_KEYS = ['layer', 'linetype', 'lineweight', 'color']
const IR_META_KEYS = ['id', 'owner', 'transform', 'elementId']
const MM = 1e-9

const E = (code, path, objectId) => (objectId === undefined ? { code, path } : { code, path, objectId })
const proj = (result) => result.errors.map(({ code, path, objectId }) => (objectId === undefined ? { code, path } : { code, path, objectId }))
const clone = (value) => JSON.parse(JSON.stringify(value))

/** 公共信封（合法基线）；extra 可覆盖任意字段。 */
function env(id, extra = {}) {
  return {
    id,
    owner: 'view:front',
    transform: { translate: [0, 0], rotationDeg: 0, scale: 1 },
    layout: 'Model',
    layer: 'OUTLINE',
    linetype: 'Continuous',
    lineweight: 25,
    color: 256,
    ...extra,
  }
}
const el = (type, id, extra = {}) => createIRElement(type, env(id, extra))
const doc = (...elements) => createIR(elements)
const annDoc = (...annotations) => createIR([], { annotations })

/* ---------- 错误排序/去重/五字段的本地独立核对（不复用产品比较器） ---------- */
function ptrTokens(path) {
  if (path === '') return []
  return path.slice(1).split('/').map((seg) => seg.replace(/~1/g, '/').replace(/~0/g, '~'))
}
const CANON_UINT = /^(0|[1-9][0-9]*)$/
function cmpText(a, b) {
  return a < b ? -1 : a > b ? 1 : 0
}
function cmpPtr(a, b) {
  const left = ptrTokens(a)
  const right = ptrTokens(b)
  const shared = Math.min(left.length, right.length)
  for (let i = 0; i < shared; i += 1) {
    const x = left[i]
    const y = right[i]
    const xn = CANON_UINT.test(x)
    const yn = CANON_UINT.test(y)
    if (xn && yn) {
      if (x.length !== y.length) return x.length - y.length
      const diff = cmpText(x, y)
      if (diff !== 0) return diff
    } else if (xn !== yn) return xn ? -1 : 1
    else {
      const diff = cmpText(x, y)
      if (diff !== 0) return diff
    }
  }
  return left.length - right.length
}
function cmpError(a, b) {
  return cmpPtr(a.path, b.path)
    || cmpText(a.code, b.code)
    || cmpText(a.objectId ?? '', b.objectId ?? '')
    || cmpText(a.message, b.message)
    || cmpText(a.hint, b.hint)
}

function assertErrorShape(error) {
  const keys = Object.keys(error).sort().join(',')
  ok(keys === 'code,hint,message,path' || keys === 'code,hint,message,objectId,path', `error keys: ${keys}`)
  ok(typeof error.code === 'string' && error.code.length > 0, 'code string')
  ok(typeof error.path === 'string' && (error.path === '' || error.path.startsWith('/')), `path pointer: ${error.path}`)
  ok(error.objectId === undefined || (typeof error.objectId === 'string' && error.objectId.length > 0), 'objectId optional non-empty string')
  ok(typeof error.message === 'string' && error.message.startsWith(`[${error.code}] `), `message prefix: ${error.message}`)
  ok(typeof error.hint === 'string' && error.hint.length > 0, 'hint must be present and non-empty')
}

/** 校验结果/转换结果/序列化失败结果的形状、全量排序、去重。 */
function assertResultShape(result) {
  ok(result !== null && typeof result === 'object' && !Array.isArray(result), 'result is an object')
  ok(Array.isArray(result.errors), 'errors is an array')
  strict(result.errorCount, result.errors.length, 'errorCount === errors.length')
  strict(result.ok, result.errors.length === 0, 'ok === (errors.length === 0)')
  result.errors.forEach(assertErrorShape)
  for (let i = 1; i < result.errors.length; i += 1) {
    ok(cmpError(result.errors[i - 1], result.errors[i]) < 0, `errors strictly sorted & deduped at ${i}: ${JSON.stringify(result.errors.slice(i - 1, i + 1).map(({ code, path, objectId }) => (objectId === undefined ? { code, path } : { code, path, objectId })))}`)
  }
}

/** 期望校验失败并精确比对 {code,path,objectId?} 投影。 */
function expectInvalid(target, expected, label = '') {
  const result = validateIR(target)
  assertResultShape(result)
  strict(result.ok, false, label || 'expected invalid IR')
  eq(proj(result), expected, label || 'error projection')
  return result
}

/* =========================================================================================
 * raw cad_draw / worker 步骤的本地纯结构检查（不启 worker，只对照现有 cad_draw/cad_hatch/bom_table 字段）
 * ======================================================================================= */
const RAW_ALLOWED = {
  line: ['start', 'end'],
  circle: ['center', 'radius'],
  arc: ['center', 'radius', 'startAngle', 'endAngle', 'angleUnit'],
  polyline: ['points', 'closed', 'width'],
  text: ['text', 'position', 'height', 'rotation', 'style', 'align'],
  mtext: ['text', 'position', 'width', 'height', 'rotation', 'style'],
  dim: ['kind', 'p1', 'p2', 'textPosition', 'dimLinePoint', 'rotation', 'center', 'chordPoint', 'leaderLength', 'farChordPoint', 'vertex', 'dimStyle'],
}
const DIM_POINT_FIELDS = {
  aligned: ['p1', 'p2', 'textPosition'],
  linear: ['p1', 'p2', 'dimLinePoint'],
  radial: ['center', 'chordPoint'],
  diametric: ['chordPoint', 'farChordPoint'],
  angular: ['vertex', 'p1', 'p2', 'textPosition'],
  arc: ['center', 'p1', 'p2', 'textPosition'],
}
const DIM_OPTIONAL_FIELDS = {
  aligned: ['dimStyle'],
  linear: ['rotation', 'dimStyle'],
  radial: ['leaderLength', 'dimStyle'],
  diametric: ['leaderLength', 'dimStyle'],
  angular: ['dimStyle'],
  arc: ['dimStyle'],
}
const isFinitePair = (v) => Array.isArray(v) && v.length === 2 && typeof v[0] === 'number' && Number.isFinite(v[0]) && typeof v[1] === 'number' && Number.isFinite(v[1])

function checkRawShape(raw) {
  ok(raw !== null && typeof raw === 'object' && !Array.isArray(raw), 'raw entity is an object')
  ok(typeof raw.type === 'string' && Object.hasOwn(RAW_ALLOWED, raw.type), `raw.type supported: ${raw && raw.type}`)
  for (const key of IR_META_KEYS) strict(Object.hasOwn(raw, key), false, `raw entity must not carry IR meta field ${key}`)
  const allowed = new Set(['type', ...STYLE_KEYS, ...(RAW_ALLOWED[raw.type] || [])])
  for (const key of Object.keys(raw)) ok(allowed.has(key), `raw ${raw.type} has unexpected key ${key}`)
  for (const key of STYLE_KEYS) ok(Object.hasOwn(raw, key), `raw ${raw.type} carries style field ${key}`)
  strict(typeof raw.layer, 'string', 'raw.layer string')
  strict(typeof raw.linetype, 'string', 'raw.linetype string')
  ok(Number.isInteger(raw.lineweight) && LINEWEIGHTS.includes(raw.lineweight), 'raw.lineweight enum')
  ok(Number.isInteger(raw.color) && raw.color >= 0 && raw.color <= 256, 'raw.color ACI')

  switch (raw.type) {
    case 'line':
      ok(isFinitePair(raw.start), 'line.start'); ok(isFinitePair(raw.end), 'line.end')
      break
    case 'circle':
      ok(isFinitePair(raw.center), 'circle.center'); ok(typeof raw.radius === 'number' && raw.radius > 0, 'circle.radius > 0')
      break
    case 'arc':
      ok(isFinitePair(raw.center), 'arc.center'); ok(typeof raw.radius === 'number' && raw.radius > 0, 'arc.radius > 0')
      ok(typeof raw.startAngle === 'number' && Number.isFinite(raw.startAngle), 'arc.startAngle finite')
      ok(typeof raw.endAngle === 'number' && Number.isFinite(raw.endAngle), 'arc.endAngle finite')
      ok(raw.angleUnit === 'deg' || raw.angleUnit === 'rad', 'arc.angleUnit deg|rad')
      break
    case 'polyline':
      ok(Array.isArray(raw.points) && raw.points.length >= 2 && raw.points.every(isFinitePair), 'polyline.points >= 2 finite')
      strict(typeof raw.closed, 'boolean', 'polyline.closed boolean')
      if (Object.hasOwn(raw, 'width')) ok(typeof raw.width === 'number' && Number.isFinite(raw.width) && raw.width >= 0, 'polyline.width >= 0 finite')
      break
    case 'text':
      ok(typeof raw.text === 'string' && raw.text.trim().length > 0, 'text.text')
      ok(isFinitePair(raw.position), 'text.position')
      ok(typeof raw.height === 'number' && raw.height > 0, 'text.height > 0')
      if (Object.hasOwn(raw, 'rotation')) ok(typeof raw.rotation === 'number' && Number.isFinite(raw.rotation), 'text.rotation finite')
      if (Object.hasOwn(raw, 'style')) ok(typeof raw.style === 'string' && raw.style.length > 0, 'text.style string')
      if (Object.hasOwn(raw, 'align')) ok(TEXT_ALIGNS.includes(raw.align), 'text.align enum')
      break
    case 'mtext':
      ok(typeof raw.text === 'string' && raw.text.trim().length > 0, 'mtext.text')
      ok(isFinitePair(raw.position), 'mtext.position')
      ok(typeof raw.width === 'number' && raw.width > 0, 'mtext.width > 0')
      if (Object.hasOwn(raw, 'height')) ok(typeof raw.height === 'number' && raw.height > 0, 'mtext.height > 0')
      if (Object.hasOwn(raw, 'rotation')) ok(typeof raw.rotation === 'number' && Number.isFinite(raw.rotation), 'mtext.rotation finite')
      if (Object.hasOwn(raw, 'style')) ok(typeof raw.style === 'string' && raw.style.length > 0, 'mtext.style string')
      break
    case 'dim': {
      ok(DIM_KINDS.includes(raw.kind), 'dim.kind enum')
      const points = DIM_POINT_FIELDS[raw.kind]
      const optional = DIM_OPTIONAL_FIELDS[raw.kind]
      const allowedForKind = new Set(['type', 'kind', ...STYLE_KEYS, ...points, ...optional])
      for (const key of Object.keys(raw)) ok(allowedForKind.has(key), `dim ${raw.kind} unexpected key ${key}`)
      for (const key of points) ok(isFinitePair(raw[key]), `dim ${raw.kind}.${key} finite pair`)
      if (Object.hasOwn(raw, 'dimStyle')) ok(typeof raw.dimStyle === 'string' && raw.dimStyle.trim().length > 0, 'dim.dimStyle non-empty')
      if (Object.hasOwn(raw, 'rotation')) ok(typeof raw.rotation === 'number' && Number.isFinite(raw.rotation), 'dim.rotation finite')
      if (Object.hasOwn(raw, 'leaderLength')) ok(typeof raw.leaderLength === 'number' && Number.isFinite(raw.leaderLength) && raw.leaderLength >= 0, 'dim.leaderLength >= 0')
      break
    }
    default:
      ok(false, `unexpected raw type ${raw.type}`)
  }
}

/**
 * 成功计划的完整纯结构核对：计数守恒、批次 1..1000、步骤类型/工具/op、entityIndices 连续不重不漏、
 * mapping/entities 一一对应、raw 形状、$ref 只指向本元素已生成的边界实体索引、bom_table args 形状。
 */
function checkPlan(result, ir) {
  strict(result.ok, true, 'convertToDrawPlan ok')
  strict(result.errorCount, 0, 'errorCount 0 on success')
  eq(result.errors, [], 'errors [] on success')
  ok(result.plan !== null && typeof result.plan === 'object', 'plan present')
  const plan = result.plan
  eq(Object.keys(plan).sort(), ['batches', 'counts', 'entities', 'mapping', 'schema', 'specVersion', 'units'], 'plan top-level keys')
  strict(plan.schema, 'cad-draw-plan/1')
  strict(plan.specVersion, '1.0')
  strict(plan.units, 'mm')
  eq(result.counts, plan.counts, 'result.counts === plan.counts')
  eq(Object.keys(plan.counts).sort(), ['cadDrawEntities', 'drawBatches', 'irElements'])
  const N = plan.entities.length
  strict(plan.counts.cadDrawEntities, N, 'counts.cadDrawEntities === entities.length')
  strict(plan.counts.irElements, plan.mapping.length, 'counts.irElements === mapping.length')
  strict(plan.counts.drawBatches, plan.batches.length, 'counts.drawBatches === batches.length')
  ok(plan.batches.length >= 0 && plan.batches.length <= 5, 'batches in 0..5')
  strict(plan.batches.length, Math.ceil(N / 1000), 'drawBatches === ceil(N/1000)')
  if (ir) strict(plan.counts.irElements, ir.elements.length, 'counts.irElements === ir.elements.length')

  const allIndices = []
  const hatchChecks = []
  let previousBatchLast = -1
  plan.batches.forEach((batch, bi) => {
    eq(Object.keys(batch).sort(), ['entityCount', 'index', 'steps'], `batch[${bi}] keys`)
    strict(batch.index, bi, `batch[${bi}].index`)
    ok(Number.isInteger(batch.entityCount) && batch.entityCount >= 1 && batch.entityCount <= 1000, `batch[${bi}].entityCount 1..1000`)
    strict(batch.entityCount, Math.min(1000, N - bi * 1000), `batch[${bi}] expected size`)
    ok(Array.isArray(batch.steps) && batch.steps.length >= 1, `batch[${bi}] non-empty steps`)
    let sum = 0
    let batchPrev = -1
    for (const step of batch.steps) {
      ok(step.kind === 'cad_draw' || step.kind === 'cad_hatch' || step.kind === 'cad_bom_table', `step kind ${step.kind}`)
      if (step.kind === 'cad_draw') {
        strict(step.tool, 'cad_draw'); strict(step.op, 'draw')
        eq(Object.keys(step).sort(), ['args', 'entityIndices', 'kind', 'layout', 'op', 'tool'])
        eq(Object.keys(step.args).sort(), ['entities', 'layout'])
        strict(step.args.layout, step.layout)
        strict(step.args.entities.length, step.entityIndices.length, 'draw step entities === entityIndices')
        ok(step.args.entities.length >= 1 && step.args.entities.length <= 1000, 'draw step entity count 1..1000')
        ok(step.entityIndices.length >= 1 && step.entityIndices.length <= 1000, 'draw step entityIndices 1..1000')
        for (let k = 0; k < step.args.entities.length; k += 1) {
          checkRawShape(step.args.entities[k])
          const idx = step.entityIndices[k]
          const expectedNative = step.args.entities[k].type === 'dim' ? 'DIMENSION' : step.args.entities[k].type
          strict(plan.entities[idx].native, expectedNative, 'entity native matches raw.type (dim -> DIMENSION)')
        }
      } else if (step.kind === 'cad_hatch') {
        strict(step.tool, 'cad_hatch'); strict(step.op, 'hatch')
        eq(Object.keys(step).sort(), ['args', 'entityIndices', 'kind', 'layout', 'op', 'tool'])
        eq(Object.keys(step.args).sort(), ['angle', 'boundary', 'color', 'layer', 'layout', 'pattern', 'scale', 'solid'], 'cad_hatch args keys')
        strict(step.entityIndices.length, 1, 'hatch step owns exactly 1 entity')
        strict(step.args.layout, step.layout, 'hatch args.layout === step.layout')
        ok(!Object.hasOwn(step.args, 'point'), 'hatch args must not carry point')
        ok(Array.isArray(step.args.boundary) && step.args.boundary.length >= 1, 'hatch boundary refs non-empty')
        ok(typeof step.args.pattern === 'string' && step.args.pattern.length > 0, 'hatch pattern')
        strict(typeof step.args.solid, 'boolean', 'hatch solid boolean')
        ok(typeof step.args.scale === 'number' && Number.isFinite(step.args.scale) && step.args.scale > 0, 'hatch scale > 0')
        ok(typeof step.args.angle === 'number' && Number.isFinite(step.args.angle) && step.args.angle >= 0 && step.args.angle < 360, 'hatch angle normalized [0,360)')
        ok(typeof step.args.layer === 'string' && step.args.layer.length > 0, 'hatch layer')
        ok(Number.isInteger(step.args.color) && step.args.color >= 0 && step.args.color <= 256, 'hatch color')
        hatchChecks.push({ own: step.entityIndices[0], refs: step.args.boundary })
        strict(plan.entities[step.entityIndices[0]].native, 'HATCH')
      } else {
        strict(step.tool, 'cad_bom'); strict(step.op, 'bom_table')
        eq(Object.keys(step).sort(), ['args', 'entityIndices', 'kind', 'layout', 'op', 'tool'])
        strict(step.layout, 'Model')
        strict(step.entityIndices.length, 1, 'bom_table step owns exactly 1 entity')
        const keys = Object.keys(step.args).sort()
        ok(['columnWidths', 'insertion', 'layer', 'rowHeight', 'rows'].every((k) => keys.includes(k)) && (keys.length === 5 || (keys.length === 6 && keys.includes('style'))), `bom_table args keys: ${keys}`)
        ok(Array.isArray(step.args.rows) && step.args.rows.length >= 1, 'bom_table rows non-empty')
        ok(step.args.rows.every((row) => Array.isArray(row) && row.every((cell) => typeof cell === 'string')), 'bom_table all cells strings')
        const cols = step.args.rows[0].length
        ok(cols >= 1 && step.args.rows.every((row) => row.length === cols), 'bom_table rectangular')
        ok(Array.isArray(step.args.columnWidths) && step.args.columnWidths.length === cols && step.args.columnWidths.every((w) => typeof w === 'number' && Number.isFinite(w) && w > 0), 'bom_table columnWidths')
        ok(isFinitePair(step.args.insertion), 'bom_table insertion pair')
        ok(typeof step.args.rowHeight === 'number' && Number.isFinite(step.args.rowHeight) && step.args.rowHeight > 0, 'bom_table rowHeight > 0')
        ok(typeof step.args.layer === 'string' && step.args.layer.length > 0, 'bom_table layer')
        if (Object.hasOwn(step.args, 'style')) ok(typeof step.args.style === 'string' && step.args.style.length > 0, 'bom_table style non-empty')
        strict(plan.entities[step.entityIndices[0]].native, 'TABLE')
      }
      let prev = batchPrev
      for (const idx of step.entityIndices) {
        ok(Number.isInteger(idx) && idx >= 0 && idx < N, `entityIndex in range: ${idx}`)
        ok(idx > prev, `entityIndex strictly increasing within batch: ${prev} -> ${idx}`)
        if (bi > 0 && batchPrev < 0 && idx === step.entityIndices[0]) strict(idx, previousBatchLast + 1, 'first index of batch continues previous batch')
        prev = idx
        allIndices.push(idx)
      }
      batchPrev = prev
      sum += step.entityIndices.length
    }
    strict(sum, batch.entityCount, `batch[${bi}] steps entity count sum`)
    if (batch.steps.length > 0) previousBatchLast = batchPrev
  })
  eq(allIndices, Array.from({ length: N }, (_, i) => i), 'entityIndices cover 0..N-1 in order, no dup/dangling')

  eq(Object.keys(plan.entities[0] || {}).sort(), N === 0 ? [] : ['elementId', 'entityIndex', 'native', 'owner'])
  plan.entities.forEach((entity, i) => {
    strict(entity.entityIndex, i, `entities[${i}].entityIndex`)
    ok(typeof entity.elementId === 'string', 'entity.elementId string')
    ok(typeof entity.owner === 'string', 'entity.owner string')
    ok(['line', 'arc', 'circle', 'polyline', 'text', 'mtext', 'DIMENSION', 'HATCH', 'TABLE'].includes(entity.native), `native semantic: ${entity.native}`)
  })
  for (const hc of hatchChecks) {
    const ownerEntity = plan.entities[hc.own]
    strict(ownerEntity.native, 'HATCH')
    const ownerMapping = plan.mapping.find((m) => m.elementId === ownerEntity.elementId)
    ok(ownerMapping !== undefined, 'hatch owner mapping exists')
    eq(hc.refs.length, ownerMapping.entityCount - 1, 'hatch refs count = boundary loops')
    hc.refs.forEach((ref, j) => {
      const m = /^\$ref:(\d+)$/.exec(ref)
      ok(m !== null, `hatch ref pattern $ref:<n>: ${ref}`)
      const refIndex = Number(m[1])
      ok(Number.isInteger(refIndex) && refIndex < hc.own, 'hatch ref precedes hatch entity (already created boundary)')
      strict(ownerMapping.entityIndices[j], refIndex, 'hatch refs follow boundary entity order')
      strict(plan.entities[refIndex].native, 'polyline')
      strict(plan.entities[refIndex].elementId, ownerEntity.elementId)
    })
  }

  const mapIndices = []
  let mapCount = 0
  plan.mapping.forEach((entry, i) => {
    eq(Object.keys(entry).sort(), ['elementId', 'entityCount', 'entityIndices', 'owner', 'type'].sort(), `mapping[${i}] keys`)
    ok(typeof entry.elementId === 'string' && entry.elementId.length > 0, 'mapping.elementId')
    ok(IR_ELEMENT_TYPES.includes(entry.type), 'mapping.type enum')
    ok(typeof entry.owner === 'string' && entry.owner.length > 0, 'mapping.owner')
    ok(Number.isInteger(entry.entityCount) && entry.entityCount >= 1, 'mapping.entityCount >= 1')
    strict(entry.entityIndices.length, entry.entityCount, 'mapping.entityIndices length === entityCount')
    for (let k = 0; k < entry.entityIndices.length; k += 1) {
      strict(entry.entityIndices[k], mapCount + k, 'mapping indices contiguous')
      const e = plan.entities[mapCount + k]
      strict(e.elementId, entry.elementId, 'entities elementId matches mapping')
      strict(e.owner, entry.owner, 'entities owner matches mapping')
      strict(entry.entityIndices[k], mapCount + k)
      mapIndices.push(entry.entityIndices[k])
    }
    mapCount += entry.entityCount
  })
  strict(mapCount, N, 'mapping entityCount sum === N')
  eq(mapIndices, Array.from({ length: N }, (_, i) => i), 'mapping covers 0..N-1')
  if (ir) {
    strict(plan.mapping.length, ir.elements.length, 'mapping one per IR element')
    ir.elements.forEach((element, i) => {
      const entry = plan.mapping[i]
      strict(entry.elementId, element.id, `mapping[${i}].elementId === element.id`)
      strict(entry.type, element.type, `mapping[${i}].type`)
      strict(entry.owner, element.owner, `mapping[${i}].owner`)
      if (element.type === 'symbol') strict(entry.entityCount, 2, 'symbol expands to exactly 2 entities')
      else if (element.type === 'hatch') strict(entry.entityCount, 1 + element.boundary.length, 'hatch expands to 1 + boundary loops')
      else strict(entry.entityCount, 1, `${element.type} expands to 1 entity`)
    })
  }
}

const stepsOf = (plan) => plan.batches.flatMap((batch) => batch.steps)
const rawOf = (plan) => stepsOf(plan).filter((step) => step.kind === 'cad_draw').flatMap((step) => step.args.entities)

/** 从一个元素文档得到唯一 raw / 唯一步骤的便捷断言。 */
function onlyRaw(plan) {
  const raws = rawOf(plan)
  strict(raws.length, 1, 'exactly one raw cad_draw entity')
  return raws[0]
}
function onlyStep(plan) {
  const steps = stepsOf(plan)
  strict(steps.length, 1, 'exactly one step')
  return steps[0]
}

/* =========================================================================================
 * 确定性夹具（父进程与 --determinism-child 子进程共用）
 * ======================================================================================= */
function buildDeterminismDoc() {
  const elements = [
    el('line', 'ir:det-line', { owner: 'part:det-plate', transform: { translate: [1.25, -2.5], rotationDeg: 37.5, scale: 1.5 }, start: [0, 0], end: [10.125, -3.75], layer: '  DET-LAYER  ', linetype: 'DASHED', lineweight: 35, color: 5 }),
    el('arc', 'ir:det-arc', { owner: 'inst:det-gear', center: [3, 4], radius: 2.5, startAngle: 350, endAngle: 370, angleUnit: 'deg', transform: { translate: [5, 6], rotationDeg: 45, scale: 1.25 } }),
    el('circle', 'ir:det-circle', { owner: 'view:det-front', center: [1, -2], radius: 3, transform: { translate: [-3.5, 0.25], rotationDeg: 275, scale: 0.5 }, color: 1 }),
    el('polyline', 'ir:det-polyline', { owner: 'sheet:det-frame', points: [[0, 0], [2.5, 0], [2.5, 1.25], [-1, 2]], closed: true, width: 0.25, transform: { translate: [100, 200], rotationDeg: 120, scale: 2 } }),
    el('text', 'ir:det-text', { owner: 'ann:det-note', text: '技术要求：去毛刺', position: [1.5, 2.5], height: 3.5, rotation: 12.5, style: 'GB', align: 'center', transform: { translate: [10, 20], rotationDeg: 30, scale: 1.5 } }),
    el('mtext', 'ir:det-mtext', { owner: 'view:det-front', text: '第一行\r\n第二行\tA', position: [-1, -2], width: 80, height: 5, rotation: 350, style: 'SONG', transform: { translate: [0, 1], rotationDeg: 20, scale: 2 } }),
    el('hatch', 'ir:det-hatch', { owner: 'view:det-front', layer: 'HATCH', linetype: 'ByLayer', lineweight: -1, color: 3, boundary: [[[0, 0], [10, 0], [10, 10], [0, 10]], [[2, 2], [4, 2], [3, 4]]], pattern: 'ANSI31', solid: false, scale: 2, angle: 15, transform: { translate: [10, 20], rotationDeg: 30, scale: 2 } }),
    el('dimension', 'ir:det-dim', { owner: 'view:det-front', kind: 'linear', p1: [0, 0], p2: [10, 0], dimLinePoint: [5, 3], rotation: 15, dimStyle: 'ISO-25', transform: { translate: [0, 0], rotationDeg: 30, scale: 2 } }),
    el('symbol', 'ir:det-symbol', { owner: 'ann:det-note', kind: 'roughness', label: 'Ra 1.6', height: 3.5, transform: { translate: [50, 60], rotationDeg: 90, scale: 2 } }),
    el('table', 'ir:det-table', { owner: 'view:det-front', layer: 'BOM', linetype: 'ByLayer', lineweight: -1, color: 256, layout: 'Model', columns: ['序号', '名称', '数量'], rows: [['1', '齿轮', 2], [2, '轴', 1.5], ['3', '', 0]], rowHeight: 8, columnWidths: [10, 30, 15], style: 'TableStyle', transform: { translate: [12.5, 34], rotationDeg: 360, scale: 1 } }),
  ]
  const annotations = [
    { id: 'ann:det-note', kind: 'note', payload: { text: '未注倒角 C1；去除全部毛刺。' } },
    { id: 'ann:det-dim', kind: 'dimension', viewRef: 'view:det-front', targetRefs: ['inst:det-gear', 'part:det-plate'], payload: { dimensionType: 'linear', value: 25.5, tolerance: { upper: 0.02, lower: 0 } } },
  ]
  return createIR(elements, { annotations })
}

if (process.argv[2] === '--determinism-child') {
  const d = buildDeterminismDoc()
  const v = validateIR(d)
  const c = convertToDrawPlan(d)
  const ir = serializeIR(d)
  const plan = c.ok ? serializeDrawPlan(c.plan) : null
  const sha = (text) => createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex')
  process.stdout.write(JSON.stringify({
    validate: { ok: v.ok, errorCount: v.errorCount },
    convert: { ok: c.ok, counts: c.ok ? c.counts : null },
    ir: ir.ok ? { ok: true, byteLength: ir.byteLength, sha256: sha(ir.json) } : { ok: false, errors: proj(ir) },
    plan: plan && plan.ok ? { ok: true, byteLength: plan.byteLength, sha256: sha(plan.json) } : { ok: false },
  }))
  process.exit(0)
}

/* =========================================================================================
 * 1. API / 常量 / 构造器 / 空 IR / 不修改入参
 * ======================================================================================= */
report('API：导出齐全、常量值/10 类枚举/3 类 symbol/上限深冻结', () => {
  for (const name of ['IR_SCHEMA_ID', 'IR_SPEC_VERSION', 'IR_UNITS', 'IR_ELEMENT_TYPES', 'IR_SYMBOL_KINDS', 'IR_LIMITS', 'createIRElement', 'createIR', 'validateIR', 'convertToDrawPlan', 'serializeIR', 'serializeDrawPlan']) {
    ok(name.length > 0, 'api name')
  }
  strict(IR_SCHEMA_ID, 'drawing-ir/1')
  strict(IR_SPEC_VERSION, '1.0')
  strict(IR_UNITS, 'mm')
  strict(typeof createIRElement, 'function'); strict(typeof createIR, 'function'); strict(typeof validateIR, 'function')
  strict(typeof convertToDrawPlan, 'function'); strict(typeof serializeIR, 'function'); strict(typeof serializeDrawPlan, 'function')
  eq(IR_ELEMENT_TYPES, ['line', 'arc', 'circle', 'polyline', 'hatch', 'text', 'mtext', 'dimension', 'symbol', 'table'])
  eq(IR_SYMBOL_KINDS, ['roughness', 'datum', 'balloon'])
  strict(IR_ELEMENT_TYPES.length, 10)
  eq({ ...IR_LIMITS }, { elements: 5000, cadDrawEntities: 5000, entitiesPerBatch: 1000, batches: 5, artifactBytes: 16777216 })
  ok(Object.isFrozen(IR_ELEMENT_TYPES), 'IR_ELEMENT_TYPES frozen')
  ok(Object.isFrozen(IR_SYMBOL_KINDS), 'IR_SYMBOL_KINDS frozen')
  ok(Object.isFrozen(IR_LIMITS), 'IR_LIMITS frozen')
  let threw = false
  try { IR_ELEMENT_TYPES.push('spline') } catch { threw = true }
  ok(threw, 'frozen element enum rejects push')
  threw = false
  try { IR_LIMITS.elements = 1 } catch { threw = true }
  ok(threw, 'frozen limits rejects write')
  threw = false
  try { IR_SYMBOL_KINDS[0] = 'x' } catch { threw = true }
  ok(threw, 'frozen symbol kinds rejects write')
})

report('createIR：默认 annotations:[]、恰 5 字段、深拷贝、不补默认字段/ID', () => {
  const rawElements = [{ id: 'ir:raw', nested: { a: [1, 2] } }]
  const d = createIR(rawElements)
  eq(Object.keys(d), ['schema', 'specVersion', 'units', 'elements', 'annotations'])
  eq(d, { schema: 'drawing-ir/1', specVersion: '1.0', units: 'mm', elements: [{ id: 'ir:raw', nested: { a: [1, 2] } }], annotations: [] })
  ok(d.elements !== rawElements, 'elements array is a deep copy')
  ok(d.elements[0] !== rawElements[0], 'element object is a deep copy')
  ok(d.elements[0].nested !== rawElements[0].nested, 'nested object is a deep copy')
  ok(d.elements[0].nested.a !== rawElements[0].nested.a, 'nested array is a deep copy')
  eq(Object.keys(d.elements[0]), ['id', 'nested'], 'no defaults added to element')
  ok(!Object.hasOwn(d.elements[0], 'type'), 'no type default')
  d.elements[0].nested.a.push(3)
  strict(rawElements[0].nested.a.length, 2, 'mutating clone does not mutate input')
  rawElements[0].nested.a.push(9)
  strict(d.elements[0].nested.a.length, 3, 'mutating input does not mutate clone')

  const annotations = [{ id: 'ann:a', kind: 'note', payload: { text: 'x' } }]
  const d2 = createIR([], { annotations })
  ok(d2.annotations !== annotations, 'annotations deep-copied')
  ok(d2.annotations[0] !== annotations[0], 'annotation items deep-copied')
  eq(d2.annotations, annotations)
  d2.annotations[0].payload.text = 'changed'
  strict(annotations[0].payload.text, 'x')
  eq(createIR([], { annotations: undefined }).annotations, [], 'annotations undefined defaults to []')
  eq(createIR([]).annotations, [], 'options omitted defaults to []')
  strict(createIR([], { annotations: null }).annotations, null, 'explicit null is preserved (no validation/default)')

  const negZeroDoc = createIR([{ v: -0, nan: NaN }])
  ok(Object.is(negZeroDoc.elements[0].v, -0), 'deep copy preserves -0')
  ok(Number.isNaN(negZeroDoc.elements[0].nan), 'deep copy preserves NaN')
  const raw = { elements: [{ id: 'ir:x' }] }
  const d3 = createIR(raw.elements)
  strict(createIR(raw.elements).elements[0].id, 'ir:x', 'no ID generation')
  ok(Object.hasOwn(d3, 'annotations'))
})

report('createIRElement：{type,...fields} 深拷贝、未知 type 可造、不改写几何、保留自有 __proto__', () => {
  const fields = { id: 'ir:x', nested: { v: [1, 2] }, radius: -1, scale: 0 }
  const made = createIRElement('line', fields)
  eq(made, { type: 'line', id: 'ir:x', nested: { v: [1, 2] }, radius: -1, scale: 0 })
  ok(made !== fields && made.nested !== fields.nested && made.nested.v !== fields.nested.v, 'deep copy')
  eq(createIRElement('spline'), { type: 'spline' }, 'unknown type allowed, no defaults')
  eq(createIRElement('line', { type: 'circle' }).type, 'circle', 'fields.type overrides by object-spread semantics')
  eq(createIRElement('polyline', null), { type: 'polyline' }, 'null fields tolerated')
  const nz = createIRElement('line', { start: [-0, 1], nan: NaN })
  ok(Object.is(nz.start[0], -0), 'constructor does not normalize -0')
  ok(Number.isNaN(nz.nan), 'constructor does not drop NaN')
  eq(createIRElement('line', {}), { type: 'line' })

  const protoFields = {}
  Object.defineProperty(protoFields, '__proto__', { value: { polluted: true }, enumerable: true, writable: true, configurable: true })
  const withProto = createIRElement('line', protoFields)
  ok(Object.hasOwn(withProto, '__proto__'), 'own __proto__ copied as own property')
  eq(withProto['__proto__'], { polluted: true })
  strict(Object.getPrototypeOf(withProto), Object.prototype, 'prototype not polluted')
  strict(({}).polluted, undefined)
})

report('空 IR：合法、0 实体/0 批、空 JSON 规范字节确定', () => {
  const emptyDoc = createIR([])
  const v = validateIR(emptyDoc)
  assertResultShape(v)
  eq(v, { ok: true, errorCount: 0, errors: [] })
  eq(Object.keys(v).sort(), ['errorCount', 'errors', 'ok'])
  const c = convertToDrawPlan(emptyDoc)
  checkPlan(c, emptyDoc)
  eq(c.counts, { irElements: 0, cadDrawEntities: 0, drawBatches: 0 })
  eq(c.plan.batches, []); eq(c.plan.mapping, []); eq(c.plan.entities, [])
  ok(!Object.hasOwn(c.plan, 'steps'), 'no partial/empty batches invented')
  const s = serializeIR(emptyDoc)
  ok(s.ok); strict(s.byteLength, Buffer.byteLength(s.json, 'utf8'))
  strict(s.json, '{"annotations":[],"elements":[],"schema":"drawing-ir/1","specVersion":"1.0","units":"mm"}')
  eq(JSON.parse(s.json), emptyDoc)
  const sp = serializeDrawPlan(c.plan)
  ok(sp.ok); strict(sp.byteLength, Buffer.byteLength(sp.json, 'utf8')); eq(JSON.parse(sp.json), c.plan)
  eq(serializeIR(emptyDoc).json, s.json)
})

report('入参不被修改：深冻结的混合文档全管线通过；入参含 -0/NaN 校验也不改写', () => {
  const deepFreeze = (value) => {
    if (value !== null && typeof value === 'object') {
      for (const key of Object.keys(value)) deepFreeze(value[key])
      Object.freeze(value)
    }
    return value
  }
  const d = deepFreeze(buildDeterminismDoc())
  const before = JSON.stringify(d)
  const v = validateIR(d)
  assertResultShape(v); strict(v.ok, true, `frozen valid doc must validate: ${JSON.stringify(proj(v))}`)
  const c = convertToDrawPlan(d)
  checkPlan(c, d)
  const s = serializeIR(d); ok(s.ok)
  const sp = serializeDrawPlan(c.plan); ok(sp.ok)
  strict(JSON.stringify(d), before, 'input unchanged after all APIs')
  strict(serializeIR(d).json, s.json, 'repeat serializeIR identical')

  const weird = doc({ id: 'ir:weird', type: 'circle', owner: 'view:front', transform: { translate: [-0, 0], rotationDeg: -0, scale: 1 }, layout: 'Model', layer: 'L', linetype: 'Continuous', lineweight: 25, color: 256, center: [-0, 2], radius: 1 })
  const wBefore = JSON.stringify(weird)
  const wv = validateIR(weird)
  assertResultShape(wv)
  strict(JSON.stringify(weird), wBefore, '-0/NaN-bearing input not rewritten by validateIR')
})

/* =========================================================================================
 * 2. 10 类正例：变换几何、样式/布局/owner/ID 保留、raw/step 结构、mapping/entities 溯源
 * ======================================================================================= */
report('正例 line：相似变换（90°/scale2/translate）、样式四字段、mapping/entities/step', () => {
  const d = doc(el('line', 'ir:line-1', {
    owner: 'part:plate-01', transform: { translate: [100, -20], rotationDeg: 90, scale: 2 },
    start: [1, 2], end: [3, -4], layer: 'OUTLINE', linetype: 'Continuous', lineweight: 25, color: 7,
  }))
  const v = validateIR(d); assertResultShape(v); strict(v.ok, true)
  const r = convertToDrawPlan(d); checkPlan(r, d)
  const raw = onlyRaw(r.plan)
  eq(raw, { type: 'line', start: [96, -18], end: [108, -14], layer: 'OUTLINE', linetype: 'Continuous', lineweight: 25, color: 7 })
  eq(r.plan.mapping[0], { elementId: 'ir:line-1', type: 'line', owner: 'part:plate-01', entityCount: 1, entityIndices: [0] })
  eq(r.plan.entities[0], { entityIndex: 0, elementId: 'ir:line-1', owner: 'part:plate-01', native: 'line' })
  const step = onlyStep(r.plan)
  strict(step.kind, 'cad_draw'); strict(step.layout, 'Model'); eq(step.entityIndices, [0]); strict(step.args.layout, 'Model')
  eq(step.args.entities, [raw])
  eq(r.errors, []); strict(r.errorCount, 0)
})

report('正例 circle：中心按变换、半径×scale、owner/样式保留', () => {
  const d = doc(el('circle', 'ir:circle-1', {
    owner: 'inst:gear-01', transform: { translate: [1, 2], rotationDeg: 90, scale: 2 },
    center: [10, 0], radius: 5, layer: 'CIRCLE', linetype: 'DASHED', lineweight: 50, color: 256,
  }))
  strict(validateIR(d).ok, true)
  const r = convertToDrawPlan(d); checkPlan(r, d)
  const raw = onlyRaw(r.plan)
  eq(raw, { type: 'circle', center: [1, 22], radius: 10, layer: 'CIRCLE', linetype: 'DASHED', lineweight: 50, color: 256 })
  eq(r.plan.entities[0].native, 'circle')
  strict(r.plan.mapping[0].owner, 'inst:gear-01')
})

report('正例 arc：deg 起止角 + rotationDeg 归一；rad 同步按 2π 归一；angleUnit 保留', () => {
  const t1 = { translate: [5, 5], rotationDeg: 30, scale: 2 }
  const d1 = doc(el('arc', 'ir:arc-deg', { transform: t1, center: [3, 4], radius: 2, startAngle: 350, endAngle: 370, angleUnit: 'deg', linetype: 'CENTER', lineweight: 18, color: 3 }))
  strict(validateIR(d1).ok, true)
  const r1 = convertToDrawPlan(d1); checkPlan(r1, d1)
  const raw1 = onlyRaw(r1.plan)
  strict(raw1.type, 'arc'); strict(raw1.angleUnit, 'deg')
  nearPoint(raw1.center, [6.196152422706632, 14.928203230275509], 1e-9, 'arc-deg center')
  near(raw1.radius, 4, 0, 'arc radius×scale')
  near(raw1.startAngle, 20, 1e-12, 'arc startAngle')
  near(raw1.endAngle, 40, 1e-12, 'arc endAngle')
  strict(raw1.linetype, 'CENTER'); strict(raw1.lineweight, 18); strict(raw1.color, 3)

  const radNorm = (v) => ((v % (Math.PI * 2)) + Math.PI * 2) % (Math.PI * 2)
  const d2 = doc(
    el('arc', 'ir:arc-rad-1', { center: [0, 0], radius: 3, startAngle: 6.0, endAngle: 0.2, angleUnit: 'rad', transform: { translate: [0, 0], rotationDeg: 90, scale: 1 } }),
    el('arc', 'ir:arc-rad-2', { center: [0, 0], radius: 1, startAngle: 7.0, endAngle: -0.2, angleUnit: 'rad', transform: { translate: [1, 2], rotationDeg: 270, scale: 2 } }),
  )
  strict(validateIR(d2).ok, true)
  const r2 = convertToDrawPlan(d2); checkPlan(r2, d2)
  const [a1, a2] = rawOf(r2.plan)
  strict(a1.angleUnit, 'rad'); strict(a2.angleUnit, 'rad')
  near(a1.startAngle, radNorm(6.0 + Math.PI / 2), 1e-12); near(a1.endAngle, radNorm(0.2 + Math.PI / 2), 1e-12)
  near(a2.startAngle, radNorm(7.0 + 270 * Math.PI / 180), 1e-12); near(a2.endAngle, radNorm(-0.2 + 270 * Math.PI / 180), 1e-12)
  near(a2.radius, 2, 0)
  eq(a2.center, [1, 2])
  for (const a of [a1, a2]) { ok(a.startAngle >= 0 && a.startAngle < Math.PI * 2); ok(a.endAngle >= 0 && a.endAngle < Math.PI * 2) }
})

report('正例 polyline：逐点变换、closed 保留、width×scale（可选省略）', () => {
  const d = doc(
    el('polyline', 'ir:poly-1', { transform: { translate: [10, 20], rotationDeg: 90, scale: 2 }, points: [[0, 0], [2, 0], [2, 1]], closed: true, width: 0.5, layer: 'PL', linetype: 'Continuous', lineweight: 30, color: 5 }),
    el('polyline', 'ir:poly-2', { points: [[-1, -1], [3, -2]], closed: false, layer: 'PL2' }),
  )
  strict(validateIR(d).ok, true)
  const r = convertToDrawPlan(d); checkPlan(r, d)
  const [p1, p2] = rawOf(r.plan)
  eq(p1, { type: 'polyline', points: [[10, 20], [10, 24], [8, 24]], closed: true, width: 1, layer: 'PL', linetype: 'Continuous', lineweight: 30, color: 5 })
  eq(p2, { type: 'polyline', points: [[-1, -1], [3, -2]], closed: false, layer: 'PL2', linetype: 'Continuous', lineweight: 25, color: 256 })
  ok(!Object.hasOwn(p2, 'width'), 'width omitted when not given')
  strict(r.plan.mapping[0].entityCount, 1); strict(r.plan.mapping[1].entityCount, 1)
  ok(Object.hasOwn(p1, 'closed') && Object.hasOwn(p2, 'closed'))
})

report('正例 text：位置/高度/rotation 合成（含未给 rotation + 非零 transform）/style/align', () => {
  const t1 = { translate: [10, 20], rotationDeg: 30, scale: 2 }
  const d = doc(
    el('text', 'ir:text-a', { owner: 'part:plate-01', text: '技术要求 A', position: [1, 2], height: 3.5, rotation: 10, style: 'GB', align: 'center', transform: t1, layer: 'TEXT', linetype: 'DASHED', lineweight: 35, color: 7 }),
    el('text', 'ir:text-b', { text: '默认旋转', position: [1, 2], height: 2, transform: t1 }),
    el('text', 'ir:text-c', { text: '零旋转', position: [1, 2], height: 2, rotation: 0 }),
    el('text', 'ir:text-d', { text: '显式回零', position: [1, 2], height: 2, rotation: -30, transform: { translate: [0, 0], rotationDeg: 30, scale: 1 } }),
    el('text', 'ir:text-e', { text: '未给零旋转', position: [4, 5], height: 1 }),
  )
  strict(validateIR(d).ok, true)
  const r = convertToDrawPlan(d); checkPlan(r, d)
  const raws = rawOf(r.plan)
  strict(raws.length, 5)
  const [a, b, c, dd, e] = raws
  nearPoint(a.position, [10 + 2 * (1 * Math.cos(30 * Math.PI / 180) - 2 * Math.sin(30 * Math.PI / 180)), 20 + 2 * (1 * Math.sin(30 * Math.PI / 180) + 2 * Math.cos(30 * Math.PI / 180))], 1e-9, 'text-a position')
  near(a.height, 7, 0); strict(a.rotation, 40); strict(a.style, 'GB'); strict(a.align, 'center'); strict(a.text, '技术要求 A')
  strict(a.layer, 'TEXT'); strict(a.linetype, 'DASHED'); strict(a.lineweight, 35); strict(a.color, 7)
  strict(b.rotation, 30, 'text without IR rotation still carries transform.rotationDeg')
  ok(!Object.hasOwn(b, 'style') && !Object.hasOwn(b, 'align'), 'optional style/align omitted')
  near(b.height, 4, 0)
  strict(c.rotation, 0, 'explicit rotation 0 is emitted')
  eq(c.position, [1, 2])
  strict(dd.rotation, 0, 'explicit rotation that wraps to zero is emitted as 0')
  ok(!Object.hasOwn(e, 'rotation'), 'no IR rotation + zero transform rotation omits raw rotation')
  strict(e.position[0], 4); strict(e.position[1], 5)
})

report('正例 mtext：多行/制表保留、width×scale、可选 height/style、rotation 合成与默认', () => {
  const d = doc(
    el('mtext', 'ir:mtext-a', { owner: 'part:plate-01', text: '第一行\r\n第二行\tOK', position: [1, 2], width: 80, height: 5, rotation: 20, style: 'SONG', transform: { translate: [10, 20], rotationDeg: 30, scale: 2 }, layer: 'MTEXT', linetype: 'Continuous', lineweight: 18, color: 2 }),
    el('mtext', 'ir:mtext-b', { text: '无高度/无显式旋转', position: [0, 0], width: 10, transform: { translate: [1, 2], rotationDeg: 45, scale: 2 } }),
    el('mtext', 'ir:mtext-c', { text: '回零', position: [0, 0], width: 10, rotation: 350, transform: { translate: [0, 0], rotationDeg: 10, scale: 1 } }),
  )
  strict(validateIR(d).ok, true)
  const r = convertToDrawPlan(d); checkPlan(r, d)
  const [a, b, c] = rawOf(r.plan)
  strict(a.text, '第一行\r\n第二行\tOK')
  near(a.width, 160, 0); near(a.height, 10, 0); strict(a.rotation, 50); strict(a.style, 'SONG')
  nearPoint(a.position, [10 + 2 * (Math.cos(30 * Math.PI / 180) - 2 * Math.sin(30 * Math.PI / 180)), 20 + 2 * (Math.sin(30 * Math.PI / 180) + 2 * Math.cos(30 * Math.PI / 180))], 1e-9, 'mtext position')
  strict(a.layer, 'MTEXT'); strict(a.color, 2); strict(a.lineweight, 18)
  near(b.width, 20, 0); ok(!Object.hasOwn(b, 'height'), 'optional height omitted -> drawing default, not guessed')
  ok(!Object.hasOwn(b, 'style'), 'optional style omitted')
  strict(b.rotation, 45, 'mtext without IR rotation carries transform.rotationDeg')
  eq(b.position, [1, 2])
  strict(c.rotation, 0, 'mtext rotation wraps to 0 and is emitted')
})

report('正例 dimension：六种 kind 全测，只生成原生 raw dim（几何/rotation/leaderLength/scale 变换）', () => {
  const d = doc(
    el('dimension', 'ir:dim-aligned', { owner: 'part:plate-01', kind: 'aligned', p1: [1, 1], p2: [2, 2], textPosition: [0, 3], dimStyle: 'ISO-25', transform: { translate: [10, 0], rotationDeg: 90, scale: 2 }, layer: 'DIM', linetype: 'Continuous', lineweight: 18, color: 1 }),
    el('dimension', 'ir:dim-linear', { kind: 'linear', p1: [0, 0], p2: [10, 0], dimLinePoint: [5, 3], rotation: 15, transform: { translate: [0, 0], rotationDeg: 30, scale: 2 } }),
    el('dimension', 'ir:dim-radial', { kind: 'radial', center: [0, 0], chordPoint: [5, 0], leaderLength: 3, dimStyle: 'DIM-R', transform: { translate: [0, 0], rotationDeg: 0, scale: 2 } }),
    el('dimension', 'ir:dim-diametric', { kind: 'diametric', chordPoint: [2, 0], farChordPoint: [-2, 0], leaderLength: 1.5, transform: { translate: [1, 1], rotationDeg: 90, scale: 2 } }),
    el('dimension', 'ir:dim-angular', { kind: 'angular', vertex: [0, 0], p1: [10, 0], p2: [0, 10], textPosition: [3, 3], dimStyle: 'ANG', transform: { translate: [2, 3], rotationDeg: 180, scale: 1 } }),
    el('dimension', 'ir:dim-arc', { kind: 'arc', center: [1, 1], p1: [10, 1], p2: [1, 10], textPosition: [3, 3], transform: { translate: [0, 0], rotationDeg: 0, scale: 1 } }),
  )
  strict(validateIR(d).ok, true)
  const r = convertToDrawPlan(d); checkPlan(r, d)
  const raws = rawOf(r.plan)
  strict(raws.length, 6)
  eq(raws.map((raw) => raw.type), ['dim', 'dim', 'dim', 'dim', 'dim', 'dim'], 'only raw dim; no text/line/polyline impersonation')
  eq(raws.map((raw) => raw.kind), DIM_KINDS)
  eq(r.plan.entities.map((e) => e.native), Array(6).fill('DIMENSION'))
  eq(r.plan.mapping.map((m) => m.entityCount), [1, 1, 1, 1, 1, 1])

  const [al, li, ra, di, an, ar] = raws
  eq(al, { type: 'dim', kind: 'aligned', p1: [8, 2], p2: [6, 4], textPosition: [4, 0], dimStyle: 'ISO-25', layer: 'DIM', linetype: 'Continuous', lineweight: 18, color: 1 })
  eq(Object.keys(al).sort(), ['color', 'dimStyle', 'kind', 'layer', 'linetype', 'lineweight', 'p1', 'p2', 'textPosition', 'type'], 'aligned forbidden fields absent')
  eq(li.kind, 'linear'); strict(li.rotation, 45)
  nearPoint(li.p2, [20 * Math.cos(30 * Math.PI / 180), 20 * Math.sin(30 * Math.PI / 180)], 1e-9, 'linear p2')
  nearPoint(li.dimLinePoint, [2 * (5 * Math.cos(30 * Math.PI / 180) - 3 * Math.sin(30 * Math.PI / 180)), 2 * (5 * Math.sin(30 * Math.PI / 180) + 3 * Math.cos(30 * Math.PI / 180))], 1e-9, 'linear dimLinePoint')
  ok(!Object.hasOwn(li, 'dimStyle'), 'linear dimStyle omitted')
  eq(ra.kind, 'radial'); nearPoint(ra.center, [0, 0], 0); nearPoint(ra.chordPoint, [10, 0], 0); strict(ra.leaderLength, 6); strict(ra.dimStyle, 'DIM-R')
  eq(di.kind, 'diametric'); eq(di.chordPoint, [1, 5]); eq(di.farChordPoint, [1, -3]); strict(di.leaderLength, 3)
  eq(an.kind, 'angular'); nearPoint(an.vertex, [2, 3], 1e-12); nearPoint(an.p1, [-8, 3], 1e-12); nearPoint(an.p2, [2, -7], 1e-12); nearPoint(an.textPosition, [-1, 0], 1e-12); strict(an.dimStyle, 'ANG')
  eq(ar, { type: 'dim', kind: 'arc', center: [1, 1], p1: [10, 1], p2: [1, 10], textPosition: [3, 3], layer: 'OUTLINE', linetype: 'Continuous', lineweight: 25, color: 256 })

  // linear dimension 未给 rotation 时：transform.rotationDeg 非 0 仍必须落入 raw.rotation，避免丢失变换。
  const d2 = doc(
    el('dimension', 'ir:dim-linear-norot', { kind: 'linear', p1: [0, 0], p2: [10, 0], dimLinePoint: [5, 3], transform: { translate: [0, 0], rotationDeg: 30, scale: 1 } }),
    el('dimension', 'ir:dim-linear-zero', { kind: 'linear', p1: [0, 0], p2: [10, 0], dimLinePoint: [5, 3], transform: { translate: [0, 0], rotationDeg: 0, scale: 1 } }),
    el('dimension', 'ir:dim-linear-explicit-zero', { kind: 'linear', p1: [0, 0], p2: [10, 0], dimLinePoint: [5, 3], rotation: 0, transform: { translate: [0, 0], rotationDeg: 0, scale: 1 } }),
    el('dimension', 'ir:dim-linear-wrap', { kind: 'linear', p1: [0, 0], p2: [10, 0], dimLinePoint: [5, 3], rotation: -30, transform: { translate: [0, 0], rotationDeg: 30, scale: 1 } }),
  )
  strict(validateIR(d2).ok, true)
  const r2 = convertToDrawPlan(d2); checkPlan(r2, d2)
  const [ln, lz, le, lw] = rawOf(r2.plan)
  strict(ln.rotation, 30, 'linear dim without IR rotation carries transform.rotationDeg')
  ok(!Object.hasOwn(lz, 'rotation'), 'linear dim no explicit rotation + zero transform omits raw rotation')
  strict(le.rotation, 0, 'explicit rotation 0 emitted')
  strict(lw.rotation, 0, 'wrapped-to-zero rotation emitted')
})

report('正例 hatch：2 环边界先各生成闭合 polyline，再发 1 个 cad_hatch（$ref/scale/angle 精确）', () => {
  const t = { translate: [10, 20], rotationDeg: 30, scale: 2 }
  const d = doc(el('hatch', 'ir:hatch-1', {
    owner: 'view:front', layer: 'HATCH', linetype: 'ByLayer', lineweight: -1, color: 5,
    boundary: [[[0, 0], [10, 0], [10, 10], [0, 10]], [[2, 2], [4, 2], [3, 4]]],
    pattern: 'ANSI31', solid: false, scale: 2, angle: 30, transform: t,
  }))
  strict(validateIR(d).ok, true)
  const r = convertToDrawPlan(d); checkPlan(r, d)
  eq(r.counts, { irElements: 1, cadDrawEntities: 3, drawBatches: 1 })
  const steps = stepsOf(r.plan)
  eq(steps.map((s) => s.kind), ['cad_draw', 'cad_hatch'])
  eq(steps[0].entityIndices, [0, 1]); eq(steps[1].entityIndices, [2])
  ok(!Object.hasOwn(steps[1].args, 'point'), 'hatch uses $ref boundaries, not point mode')
  eq(steps[1].args, {
    boundary: ['$ref:0', '$ref:1'], layout: 'Model', pattern: 'ANSI31', solid: false,
    scale: 4, angle: 60, layer: 'HATCH', color: 5,
  })
  strict(steps[1].layout, 'Model'); strict(steps[1].tool, 'cad_hatch'); strict(steps[1].op, 'hatch')
  const boundaries = steps[0].args.entities
  strict(boundaries.length, 2)
  for (const raw of boundaries) {
    strict(raw.type, 'polyline'); strict(raw.closed, true)
    ok(!Object.hasOwn(raw, 'width') && !Object.hasOwn(raw, 'text'), 'boundary is a plain closed polyline, not fake hatch/text')
  }
  strict(boundaries[0].type, 'polyline'); strict(boundaries[0].closed, true)
  strict(boundaries[0].layer, 'HATCH'); strict(boundaries[0].linetype, 'ByLayer'); strict(boundaries[0].lineweight, -1); strict(boundaries[0].color, 5)
  eq(Object.keys(boundaries[0]).sort(), ['closed', 'color', 'layer', 'linetype', 'lineweight', 'points', 'type'])
  const xf = ([x, y], t) => {
    const rad = t.rotationDeg * Math.PI / 180
    return [t.translate[0] + t.scale * (x * Math.cos(rad) - y * Math.sin(rad)), t.translate[1] + t.scale * (x * Math.sin(rad) + y * Math.cos(rad))]
  }
  const loop0 = [[0, 0], [10, 0], [10, 10], [0, 10]]
  const loop1 = [[2, 2], [4, 2], [3, 4]]
  eq(boundaries[0].points.length, 4)
  loop0.forEach((p, j) => nearPoint(boundaries[0].points[j], xf(p, t), 1e-9, `hatch boundary0 point ${j}`))
  eq(boundaries[1].points.length, 3)
  loop1.forEach((p, j) => nearPoint(boundaries[1].points[j], xf(p, t), 1e-9, `hatch boundary1 point ${j}`))
  eq(r.plan.entities.map((e) => e.native), ['polyline', 'polyline', 'HATCH'])
  eq(r.plan.mapping[0], { elementId: 'ir:hatch-1', type: 'hatch', owner: 'view:front', entityCount: 3, entityIndices: [0, 1, 2] })
  const allTexts = rawOf(r.plan).filter((raw) => raw.type === 'text')
  strict(allTexts.length, 0, 'no TEXT impersonation')
  const solidQuads = rawOf(r.plan).filter((raw) => raw.type === 'solid' || raw.type === 'polyline' && raw.points.length === 4 && raw.closed === false)
  strict(solidQuads.length, 0, 'no solid-quad impersonation')

  // solid=true ↔ pattern SOLID；color 256 原样传；角度与 scale 仍变换。
  const d2 = doc(el('hatch', 'ir:hatch-solid', { layer: 'H', linetype: 'ByLayer', lineweight: -1, color: 256, boundary: [[[0, 0], [5, 0], [5, 5]]], pattern: 'SOLID', solid: true, scale: 1.5, angle: 350, transform: { translate: [0, 0], rotationDeg: 30, scale: 2 } }))
  strict(validateIR(d2).ok, true)
  const r2 = convertToDrawPlan(d2); checkPlan(r2, d2)
  const hs = stepsOf(r2.plan).find((s) => s.kind === 'cad_hatch')
  strict(hs.args.solid, true); strict(hs.args.pattern, 'SOLID'); strict(hs.args.scale, 3); strict(hs.args.angle, 20); strict(hs.args.color, 256)
  eq(hs.args.boundary, ['$ref:0'])
  const solidPts = rawOf(r2.plan)[0].points
  eq(solidPts.length, 3)
  ;[[0, 0], [5, 0], [5, 5]].forEach((p, j) => nearPoint(solidPts[j], xf(p, { translate: [0, 0], rotationDeg: 30, scale: 2 }), 1e-9, `solid boundary point ${j}`))
})

report('正例 table：仅模型空间生成单个 cad_bom_table 原生步骤（表头/行/宽度/样式/insertion 精确）', () => {
  const d = doc(el('table', 'ir:table-a', {
    owner: 'view:front', layer: 'BOM', linetype: 'ByLayer', lineweight: -1, color: 256,
    columns: ['序号', '名称', '数量'], rows: [['1', '齿轮', 2], [2, '轴', 1.5], ['3', '', 0]],
    rowHeight: 8, columnWidths: [10, 30, 15], style: 'TableStyle',
    transform: { translate: [12.5, 34], rotationDeg: 360, scale: 1 },
  }))
  strict(validateIR(d).ok, true)
  const r = convertToDrawPlan(d); checkPlan(r, d)
  eq(r.counts, { irElements: 1, cadDrawEntities: 1, drawBatches: 1 })
  const steps = stepsOf(r.plan)
  strict(steps.length, 1)
  const step = steps[0]
  eq(steps.map((s) => s.kind), ['cad_bom_table'], 'no cad_draw/TEXT fallback step')
  strict(rawOf(r.plan).length, 0, 'no raw cad_draw entity for a table')
  strict(step.tool, 'cad_bom'); strict(step.op, 'bom_table'); strict(step.layout, 'Model'); eq(step.entityIndices, [0])
  eq(step.args, {
    rows: [['序号', '名称', '数量'], ['1', '齿轮', '2'], ['2', '轴', '1.5'], ['3', '', '0']],
    insertion: [12.5, 34], rowHeight: 8, columnWidths: [10, 30, 15], layer: 'BOM', style: 'TableStyle',
  })
  eq(step.args.rows[0], ['序号', '名称', '数量'], 'IR columns becomes the header row, unchanged order/content')
  eq(step.args.rows.slice(1), [['1', '齿轮', '2'], ['2', '轴', '1.5'], ['3', '', '0']], 'cell strings kept, numbers ECMAScript-stringified, nothing dropped')
  eq(r.plan.entities[0], { entityIndex: 0, elementId: 'ir:table-a', owner: 'view:front', native: 'TABLE' })
  eq(r.plan.mapping[0], { elementId: 'ir:table-a', type: 'table', owner: 'view:front', entityCount: 1, entityIndices: [0] })
  eq(Object.keys(step.args).sort(), ['columnWidths', 'insertion', 'layer', 'rowHeight', 'rows', 'style'])

  // rows:[] 合法（只有表头）；无 style 时 args 不带 style；数值按 ECMAScript String 化。
  const d2 = doc(
    el('table', 'ir:table-empty', { columns: ['A'], rows: [], rowHeight: 2.5, columnWidths: [5], layer: 'T', linetype: 'ByLayer', lineweight: -1, color: 256 }),
    el('table', 'ir:table-numeric', { columns: ['a', 'b', 'c', 'd', 'e'], rows: [[1e21, -0, 0.1, 12345678901234567890, 'ok']], rowHeight: 4, columnWidths: [1, 2, 3, 4, 5], layer: 'T2', linetype: 'ByLayer', lineweight: -1, color: 256 }),
  )
  strict(validateIR(d2).ok, true)
  const r2 = convertToDrawPlan(d2); checkPlan(r2, d2)
  const [t1, t2] = stepsOf(r2.plan)
  eq(t1.args.rows, [['A']]); ok(!Object.hasOwn(t1.args, 'style'), 'style omitted when IR style absent')
  eq(t2.args.rows[0], ['a', 'b', 'c', 'd', 'e'])
  eq(t2.args.rows[1], ['1e+21', '0', '0.1', String(12345678901234567890), 'ok'])
  strict(t2.args.rows[1][0], '1e+21'); strict(t2.args.rows[1][1], '0'); strict(t2.args.rows[1][2], '0.1')
})

report('正例 symbol：datum / roughness / balloon 各展开恰 2 个 raw（几何公式 + 文字标签）', () => {
  // datum（identity, h=6）
  const d1 = doc(el('symbol', 'ir:sym-datum', { owner: 'part:plate-01', kind: 'datum', label: 'A', height: 6, layer: 'SYM', linetype: 'Continuous', lineweight: 35, color: 1 }))
  strict(validateIR(d1).ok, true)
  const r1 = convertToDrawPlan(d1); checkPlan(r1, d1)
  eq(r1.counts, { irElements: 1, cadDrawEntities: 2, drawBatches: 1 })
  const raw1 = rawOf(r1.plan)
  strict(raw1.length, 2)
  const third = 6 / Math.sqrt(3)
  eq(raw1[0], { type: 'polyline', points: [[0, 0], [-third, 6], [third, 6]], closed: true, layer: 'SYM', linetype: 'Continuous', lineweight: 35, color: 1 })
  eq(raw1[1], { type: 'text', text: 'A', height: 6, rotation: 0, position: [0, 9], align: 'center', layer: 'SYM', linetype: 'Continuous', lineweight: 35, color: 1 })
  ok(!Object.hasOwn(raw1[0], 'width'), 'symbol polyline has no width')
  eq(r1.plan.entities.map((e) => e.native), ['polyline', 'text'])
  eq(r1.plan.mapping[0], { elementId: 'ir:sym-datum', type: 'symbol', owner: 'part:plate-01', entityCount: 2, entityIndices: [0, 1] })
  eq(stepsOf(r1.plan).length, 1, 'both raw entities in one steps stream (same layout)')
  eq(stepsOf(r1.plan)[0].args.entities.length, 2)

  // roughness（identity, h=5）：H=1.4h；不闭合 3 点；text [0.56H, 0.8660254H+0.3h] left
  const d2 = doc(el('symbol', 'ir:sym-rough', { kind: 'roughness', label: 'Ra 1.6', height: 5 }))
  strict(validateIR(d2).ok, true)
  const r2 = convertToDrawPlan(d2); checkPlan(r2, d2)
  const raw2 = rawOf(r2.plan)
  strict(raw2.length, 2)
  const H = 1.4 * 5
  eq(raw2[0].type, 'polyline'); strict(raw2[0].closed, false)
  eq(raw2[0].points, [[-0.25 * H, 0.4330127 * H], [0, 0], [0.5 * H, 0.8660254 * H]])
  eq(raw2[1], { type: 'text', text: 'Ra 1.6', height: 5, rotation: 0, position: [0.56 * H, 0.8660254 * H + 0.3 * 5], align: 'left', layer: 'OUTLINE', linetype: 'Continuous', lineweight: 25, color: 256 })
  eq(r2.plan.entities.map((e) => e.native), ['polyline', 'text'])

  // balloon（identity, h=4）：circle center [0,0] r=0.75h；text [0,0] middle
  const d3 = doc(el('symbol', 'ir:sym-balloon', { kind: 'balloon', label: '12', height: 4 }))
  strict(validateIR(d3).ok, true)
  const r3 = convertToDrawPlan(d3); checkPlan(r3, d3)
  const raw3 = rawOf(r3.plan)
  strict(raw3.length, 2)
  eq(raw3[0], { type: 'circle', center: [0, 0], radius: 3, layer: 'OUTLINE', linetype: 'Continuous', lineweight: 25, color: 256 })
  eq(raw3[1], { type: 'text', text: '12', height: 4, rotation: 0, position: [0, 0], align: 'middle', layer: 'OUTLINE', linetype: 'Continuous', lineweight: 25, color: 256 })
  eq(r3.plan.entities.map((e) => e.native), ['circle', 'text'])
  eq(r3.plan.mapping[0].entityIndices, [0, 1])

  // 三类带 transform（rot90/scale2/translate[100,50], h=4）：先局部公式再施加变换；文字保持水平 rotation:0，高度×scale。
  const T = { translate: [100, 50], rotationDeg: 90, scale: 2 }
  const P = ([x, y]) => [100 - 2 * y, 50 + 2 * x]
  const d4 = doc(
    el('symbol', 'ir:sym-datum-t', { kind: 'datum', label: 'B', height: 4, transform: T }),
    el('symbol', 'ir:sym-rough-t', { kind: 'roughness', label: 'Ra 3.2', height: 4, transform: T }),
    el('symbol', 'ir:sym-balloon-t', { kind: 'balloon', label: '7', height: 4, transform: T }),
  )
  strict(validateIR(d4).ok, true)
  const r4 = convertToDrawPlan(d4); checkPlan(r4, d4)
  const [rd, rr, rb] = [rawOf(r4.plan).slice(0, 2), rawOf(r4.plan).slice(2, 4), rawOf(r4.plan).slice(4, 6)]
  const th4 = 4 / Math.sqrt(3)
  eq(rd[0].points, [[0, 0], [-th4, 4], [th4, 4]].map(P))
  eq(rd[0].closed, true)
  eq(rd[1].position, P([0, 1.5 * 4])); strict(rd[1].height, 8); strict(rd[1].align, 'center'); strict(rd[1].rotation, 0); strict(rd[1].text, 'B')
  const H4 = 1.4 * 4
  eq(rr[0].points, [[-0.25 * H4, 0.4330127 * H4], [0, 0], [0.5 * H4, 0.8660254 * H4]].map(P))
  eq(rr[0].closed, false)
  eq(rr[1].position, P([0.56 * H4, 0.8660254 * H4 + 0.3 * 4])); strict(rr[1].height, 8); strict(rr[1].align, 'left'); strict(rr[1].rotation, 0); strict(rr[1].text, 'Ra 3.2')
  eq(rb[0], { type: 'circle', center: [100, 50], radius: 6, layer: 'OUTLINE', linetype: 'Continuous', lineweight: 25, color: 256 })
  eq(rb[1].position, [100, 50]); strict(rb[1].height, 8); strict(rb[1].align, 'middle'); strict(rb[1].rotation, 0); strict(rb[1].text, '7')
  for (const pair of [rd, rr, rb]) {
    strict(pair[0].layer, pair[1].layer); strict(pair[0].linetype, pair[1].linetype)
    strict(pair[0].lineweight, pair[1].lineweight); strict(pair[0].color, pair[1].color)
  }
})

/* =========================================================================================
 * 3. annotations：与 ADR-0520-04 §7.8 同一标注兼容面（不判目标存在）
 * ======================================================================================= */
const AN_DIM = { id: 'ann:compat-dim', kind: 'dimension', viewRef: 'view:any', targetRefs: ['part:any', 'inst:any'], payload: { dimensionType: 'diameter', value: 30, tolerance: { upper: 0.02, lower: 0 } } }
const AN_ROUGH = { id: 'ann:compat-rough', kind: 'roughness', viewRef: 'view:any', targetRefs: ['inst:any'], payload: { value: 'Ra 1.6' } }
const AN_DATUM = { id: 'ann:compat-datum', kind: 'datum', viewRef: 'view:any', targetRefs: ['part:any'], payload: { label: 'A' } }
const AN_TOL = { id: 'ann:compat-tol', kind: 'tolerance', viewRef: 'view:any', targetRefs: ['inst:any'], payload: { characteristic: 'perpendicularity', value: '0.02', datums: ['A', 'B'] } }
const AN_BALLOON = { id: 'ann:compat-balloon', kind: 'balloon', viewRef: 'view:any', targetRefs: ['inst:any'], payload: { itemNumber: 2 } }
const AN_NOTE = { id: 'ann:compat-note', kind: 'note', payload: { text: '未注倒角 C1；去除全部毛刺。' } }
const AN_TABLE = { id: 'ann:compat-table', kind: 'table', viewRef: 'view:any', targetRefs: ['part:any'], payload: { tableKind: 'parameter', columns: ['参数', '符号', '数值'], rows: [['模数', 'm', '2'], ['齿数', 'z', 24]] } }
const VALID_ANNOTATIONS = [AN_DIM, AN_ROUGH, AN_DATUM, AN_TOL, AN_BALLOON, AN_NOTE, AN_TABLE]

const baseAnn = (id, kind, payload, extra = {}) => ({ id, kind, viewRef: 'view:front', targetRefs: ['inst:gear-01'], payload, ...extra })
const invalidAnn = (list, expected, label = '') => expectInvalid(annDoc(...(Array.isArray(list) ? list : [list])), expected, label)

report('annotations 正例：7 类合法示例全部 validateIR ok；数组原文保留；owner:ann 回溯同文档标注', () => {
  const source = clone(VALID_ANNOTATIONS)
  const elements = [
    el('mtext', 'ir:ann-note-text', { owner: 'ann:compat-note', text: '未注倒角 C1；去除全部毛刺。', position: [0, 0], width: 80 }),
    el('text', 'ir:ann-dim-text', { owner: 'ann:compat-dim', text: '⌀30', position: [1, 1], height: 3.5 }),
  ]
  const d = createIR(elements, { annotations: VALID_ANNOTATIONS })
  eq(d.annotations, source, 'annotations kept verbatim (no renaming/rewriting)')
  eq(VALID_ANNOTATIONS, source, 'source annotation array untouched')
  strict(d.annotations.length, 7)
  const v = validateIR(d); assertResultShape(v); strict(v.ok, true, JSON.stringify(proj(v)))
  strict(v.errorCount, 0); eq(v.errors, [])
  const c = convertToDrawPlan(d); checkPlan(c, d)
  ok(!Object.hasOwn(c.plan, 'annotations'), 'draw-plan carries no annotations payload (IR compat surface only)')
  const s = serializeIR(d); ok(s.ok)
  eq(JSON.parse(s.json).annotations, source, 'serialized annotations round-trip verbatim')
  eq(d.annotations, source, 'validation/conversion/serialization do not mutate annotations')

  // 各类关键形态均接受：tolerance datums []（显式无基准）；roughness 其它字符串；datum 1–2 位大写。
  const more = [
    baseAnn('ann:m-tol', 'tolerance', { characteristic: 'position', value: '0.1', datums: [] }),
    baseAnn('ann:m-rough', 'roughness', { value: 'Rz 6.3' }),
    baseAnn('ann:m-datum', 'datum', { label: 'AB' }),
    baseAnn('ann:m-dim', 'dimension', { dimensionType: 'arcLength', value: 25.5 }),
    { id: 'ann:m-note', kind: 'note', viewRef: 'view:declared-nowhere', targetRefs: ['part:also-missing', 'view:missing', 'inst:missing'], payload: { text: '允许绑定到本 IR 未声明的目标（格式合法即可）' } },
    baseAnn('ann:m-table', 'table', { tableKind: 'custom', columns: ['列'], rows: [] }),
  ]
  const dv = annDoc(...more)
  const vm = validateIR(dv); assertResultShape(vm); strict(vm.ok, true, JSON.stringify(proj(vm)))
  strict(vm.errorCount, 0)
})

report('annotations 反例：dimension payload（value/tolerance/dimensionType/占位/类型/未知键）', () => {
  invalidAnn(baseAnn('ann:x', 'dimension', { dimensionType: 'linear', value: 0 }), [E(VAL, '/annotations/0/payload/value', 'ann:x')], 'value 0')
  invalidAnn(baseAnn('ann:x', 'dimension', { dimensionType: 'linear', value: -5 }), [E(VAL, '/annotations/0/payload/value', 'ann:x')], 'value negative')
  invalidAnn(baseAnn('ann:x', 'dimension', { dimensionType: 'linear', value: 10, tolerance: { upper: 0.01, lower: 0.02 } }), [E(VAL, '/annotations/0/payload/tolerance/lower', 'ann:x')], 'lower > upper')
  invalidAnn(baseAnn('ann:x', 'dimension', { dimensionType: 'foo', value: 10 }), [E(VAL, '/annotations/0/payload/dimensionType', 'ann:x')], 'bad dimensionType')
  invalidAnn(baseAnn('ann:x', 'dimension', { dimensionType: 'linear' }), [E(INC, '/annotations/0/payload/value', 'ann:x')], 'missing value')
  invalidAnn(baseAnn('ann:x', 'dimension', { dimensionType: 'linear', value: 'TBD' }), [E(INC, '/annotations/0/payload/value', 'ann:x')], 'placeholder value')
  invalidAnn(baseAnn('ann:x', 'dimension', { dimensionType: 'linear', value: '25' }), [E(TY, '/annotations/0/payload/value', 'ann:x')], 'string numeric value')
  invalidAnn(baseAnn('ann:x', 'dimension', { dimensionType: 'linear', value: 10, extra: 1 }), [E(UNK, '/annotations/0/payload/extra', 'ann:x')], 'unknown payload key')
  invalidAnn(baseAnn('ann:x', 'dimension', { dimensionType: 'linear', value: 10, tolerance: null }), [E(TY, '/annotations/0/payload/tolerance', 'ann:x')], 'tolerance null')
  invalidAnn(baseAnn('ann:x', 'dimension', { dimensionType: 'linear', value: 10, tolerance: { upper: 1, lower: 0, extra: 1 } }), [E(UNK, '/annotations/0/payload/tolerance/extra', 'ann:x')], 'tolerance unknown key')
  invalidAnn(baseAnn('ann:x', 'dimension', { dimensionType: 'linear', value: 10, tolerance: { lower: 0 } }), [E(INC, '/annotations/0/payload/tolerance/upper', 'ann:x')], 'tolerance missing upper')
  invalidAnn(baseAnn('ann:x', 'dimension', { dimensionType: 'linear', value: 10, tolerance: { upper: '1', lower: 0 } }), [E(TY, '/annotations/0/payload/tolerance/upper', 'ann:x')], 'tolerance upper string')
  invalidAnn({ id: 'ann:x', kind: 'dimension', viewRef: 'view:front', targetRefs: ['inst:g'] }, [E(INC, '/annotations/0/payload', 'ann:x')], 'missing payload')
})

report('annotations 反例：roughness / datum payload', () => {
  invalidAnn(baseAnn('ann:x', 'roughness', { value: 'TBD' }), [E(INC, '/annotations/0/payload/value', 'ann:x')], 'roughness placeholder')
  invalidAnn(baseAnn('ann:x', 'roughness', { value: '' }), [E(INC, '/annotations/0/payload/value', 'ann:x')], 'roughness empty')
  invalidAnn(baseAnn('ann:x', 'roughness', { value: 5 }), [E(TY, '/annotations/0/payload/value', 'ann:x')], 'roughness number')
  invalidAnn(baseAnn('ann:x', 'roughness', { value: 'Ra 1.6', extra: 1 }), [E(UNK, '/annotations/0/payload/extra', 'ann:x')], 'roughness unknown key')
  invalidAnn(baseAnn('ann:x', 'roughness', {}), [E(INC, '/annotations/0/payload/value', 'ann:x')], 'roughness missing value')
  invalidAnn(baseAnn('ann:x', 'datum', { label: 'a' }), [E(VAL, '/annotations/0/payload/label', 'ann:x')], 'datum lowercase')
  invalidAnn(baseAnn('ann:x', 'datum', { label: 'ABC' }), [E(VAL, '/annotations/0/payload/label', 'ann:x')], 'datum 3 letters')
  invalidAnn(baseAnn('ann:x', 'datum', { label: 'A1' }), [E(VAL, '/annotations/0/payload/label', 'ann:x')], 'datum digit')
  invalidAnn(baseAnn('ann:x', 'datum', { label: '' }), [E(INC, '/annotations/0/payload/label', 'ann:x')], 'datum empty')
  invalidAnn(baseAnn('ann:x', 'datum', {}), [E(INC, '/annotations/0/payload/label', 'ann:x')], 'datum missing')
  invalidAnn(baseAnn('ann:x', 'datum', { label: 5 }), [E(TY, '/annotations/0/payload/label', 'ann:x')], 'datum number')
  invalidAnn(baseAnn('ann:x', 'datum', { label: 'A', extra: 1 }), [E(UNK, '/annotations/0/payload/extra', 'ann:x')], 'datum unknown key')
})

report('annotations 反例：tolerance / balloon / note payload', () => {
  invalidAnn(baseAnn('ann:x', 'tolerance', { characteristic: 'foo', value: '0.1', datums: [] }), [E(VAL, '/annotations/0/payload/characteristic', 'ann:x')], 'bad characteristic')
  invalidAnn(baseAnn('ann:x', 'tolerance', { characteristic: 'position', value: '待定', datums: [] }), [E(INC, '/annotations/0/payload/value', 'ann:x')], 'placeholder value')
  invalidAnn(baseAnn('ann:x', 'tolerance', { characteristic: 'position', value: '0.1', datums: ['A', 'A'] }), [E(VAL, '/annotations/0/payload/datums/1', 'ann:x')], 'duplicate datum')
  invalidAnn(baseAnn('ann:x', 'tolerance', { characteristic: 'position', value: '0.1', datums: ['A', 'B', 'C', 'D'] }), [E(VAL, '/annotations/0/payload/datums', 'ann:x')], 'too many datums')
  invalidAnn(baseAnn('ann:x', 'tolerance', { characteristic: 'position', value: '0.1', datums: ['a'] }), [E(VAL, '/annotations/0/payload/datums/0', 'ann:x')], 'bad datum label')
  invalidAnn(baseAnn('ann:x', 'tolerance', { characteristic: 'position', value: '0.1', datums: [5] }), [E(TY, '/annotations/0/payload/datums/0', 'ann:x')], 'datum non-string')
  invalidAnn(baseAnn('ann:x', 'tolerance', { characteristic: 'position', value: '0.1', datums: [''] }), [E(INC, '/annotations/0/payload/datums/0', 'ann:x')], 'datum empty')
  invalidAnn(baseAnn('ann:x', 'tolerance', { characteristic: 'position', value: '0.1' }), [E(INC, '/annotations/0/payload/datums', 'ann:x')], 'datums missing')
  invalidAnn(baseAnn('ann:x', 'tolerance', { characteristic: 'position', value: '0.1', datums: 'A' }), [E(TY, '/annotations/0/payload/datums', 'ann:x')], 'datums non-array')
  invalidAnn(baseAnn('ann:x', 'tolerance', { characteristic: 'position', value: '0.1', datums: [], extra: 1 }), [E(UNK, '/annotations/0/payload/extra', 'ann:x')], 'tolerance unknown key')
  invalidAnn(baseAnn('ann:x', 'balloon', { itemNumber: 0 }), [E(VAL, '/annotations/0/payload/itemNumber', 'ann:x')], 'balloon 0')
  invalidAnn(baseAnn('ann:x', 'balloon', { itemNumber: 1.5 }), [E(VAL, '/annotations/0/payload/itemNumber', 'ann:x')], 'balloon fraction')
  invalidAnn(baseAnn('ann:x', 'balloon', { itemNumber: '2' }), [E(TY, '/annotations/0/payload/itemNumber', 'ann:x')], 'balloon string')
  invalidAnn(baseAnn('ann:x', 'balloon', {}), [E(INC, '/annotations/0/payload/itemNumber', 'ann:x')], 'balloon missing')
  invalidAnn(baseAnn('ann:x', 'balloon', { itemNumber: 2, extra: 1 }), [E(UNK, '/annotations/0/payload/extra', 'ann:x')], 'balloon unknown key')
  invalidAnn(baseAnn('ann:x', 'note', { text: 'TBD' }), [E(INC, '/annotations/0/payload/text', 'ann:x')], 'note placeholder')
  invalidAnn(baseAnn('ann:x', 'note', { text: '' }), [E(INC, '/annotations/0/payload/text', 'ann:x')], 'note empty')
  invalidAnn(baseAnn('ann:x', 'note', { text: 7 }), [E(TY, '/annotations/0/payload/text', 'ann:x')], 'note number')
  invalidAnn(baseAnn('ann:x', 'note', {}), [E(INC, '/annotations/0/payload/text', 'ann:x')], 'note missing')
  invalidAnn(baseAnn('ann:x', 'note', { text: '说明', extra: 1 }), [E(UNK, '/annotations/0/payload/extra', 'ann:x')], 'note unknown key')
})

report('annotations 反例：table payload（columns/rows/单元格/tableKind/占位/类型/不等长）', () => {
  const table = (payload, extra = {}) => baseAnn('ann:x', 'table', payload, extra)
  invalidAnn(table({ tableKind: 'foo', columns: ['A'], rows: [] }), [E(VAL, '/annotations/0/payload/tableKind', 'ann:x')], 'bad tableKind')
  invalidAnn(table({ tableKind: 'parameter', columns: [], rows: [] }), [E(INC, '/annotations/0/payload/columns', 'ann:x')], 'columns empty')
  invalidAnn(table({ tableKind: 'parameter', columns: ['参数', ''], rows: [] }), [E(INC, '/annotations/0/payload/columns/1', 'ann:x')], 'columns empty item')
  invalidAnn(table({ tableKind: 'parameter', columns: ['参数', 'TBD'], rows: [] }), [E(INC, '/annotations/0/payload/columns/1', 'ann:x')], 'columns placeholder')
  invalidAnn(table({ tableKind: 'parameter', columns: [1], rows: [] }), [E(TY, '/annotations/0/payload/columns/0', 'ann:x')], 'columns non-string')
  invalidAnn(table({ tableKind: 'parameter', columns: 'A', rows: [] }), [E(TY, '/annotations/0/payload/columns', 'ann:x')], 'columns non-array')
  invalidAnn(table({ tableKind: 'parameter', rows: [] }), [E(INC, '/annotations/0/payload/columns', 'ann:x')], 'columns missing')
  invalidAnn(table({ tableKind: 'parameter', columns: ['A'], rows: 'x' }), [E(TY, '/annotations/0/payload/rows', 'ann:x')], 'rows non-array')
  invalidAnn(table({ tableKind: 'parameter', columns: ['A'], rows: [5] }), [E(TY, '/annotations/0/payload/rows/0', 'ann:x')], 'row non-array')
  invalidAnn(table({ tableKind: 'parameter', columns: ['A', 'B'], rows: [['x']] }), [E(VAL, '/annotations/0/payload/rows/0', 'ann:x')], 'row length mismatch')
  invalidAnn(table({ tableKind: 'parameter', columns: ['A', 'B'], rows: [['x', {}]] }), [E(TY, '/annotations/0/payload/rows/0/1', 'ann:x')], 'cell object')
  invalidAnn(table({ tableKind: 'parameter', columns: ['A', 'B'], rows: [['x', '']] }), [E(INC, '/annotations/0/payload/rows/0/1', 'ann:x')], 'cell empty')
  invalidAnn(table({ tableKind: 'parameter', columns: ['A', 'B'], rows: [['x', '待定']] }), [E(INC, '/annotations/0/payload/rows/0/1', 'ann:x')], 'cell placeholder')
  invalidAnn(table({ tableKind: 'parameter', columns: ['A', 'B'], rows: [['x', NaN]] }), [E(VAL, '/annotations/0/payload/rows/0/1', 'ann:x')], 'cell NaN')
  invalidAnn(table({ tableKind: 'parameter', columns: ['A'], rows: [], extra: 1 }), [E(UNK, '/annotations/0/payload/extra', 'ann:x')], 'table unknown key')
  const okTable = table({ tableKind: 'bom', columns: ['A'], rows: [] })
  strict(validateIR(annDoc(okTable)).ok, true, 'rows:[] allowed for annotation table')
})

report('annotations 反例：信封 id/kind/未知字段/非对象/重复（逐路径 + objectId 约定）', () => {
  // 非对象 annotation：/annotations/<i>，无 objectId
  expectInvalid(createIR([], { annotations: [5] }), [E(TY, '/annotations/0')], 'annotation non-object')
  expectInvalid(createIR([], { annotations: [AN_NOTE, null] }), [E(TY, '/annotations/1')], 'annotation null')
  // id 自身错误不带 objectId
  invalidAnn({ ...AN_NOTE, id: undefined }, [E(INC, '/annotations/0/id')], 'id undefined -> incomplete (mirrors ADR-04 present rule)')
  invalidAnn({ ...AN_NOTE, id: null }, [E(INC, '/annotations/0/id')], 'id null')
  invalidAnn({ ...AN_NOTE, id: 5 }, [E(TY, '/annotations/0/id')], 'id number')
  invalidAnn({ ...AN_NOTE, id: 'foo:x' }, [E(BAD_ID, '/annotations/0/id')], 'id bad prefix')
  invalidAnn({ ...AN_NOTE, id: 'ann:Bad' }, [E(BAD_ID, '/annotations/0/id')], 'id uppercase slug')
  invalidAnn({ ...AN_NOTE, id: 'ann:' + 'a'.repeat(61) }, [E(BAD_ID, '/annotations/0/id')], 'id over 64')
  invalidAnn({ ...AN_NOTE, id: 'TBD' }, [E(INC, '/annotations/0/id')], 'id placeholder')
  // 重复：第二项起 DUPLICATE_ID @ .../id，无 objectId；重复项自己的子树错误仍带合法 ann ID
  invalidAnn([AN_NOTE, clone(AN_NOTE)], [E(DUP, '/annotations/1/id')], 'duplicate annotation id')
  invalidAnn([AN_NOTE, { ...clone(AN_NOTE), payload: { text: 'TBD' } }], [E(DUP, '/annotations/1/id'), E(INC, '/annotations/1/payload/text', 'ann:compat-note')], 'duplicate + payload error carries valid ann id')
  // kind
  const noKind = { ...AN_NOTE }; delete noKind.kind
  invalidAnn(noKind, [E(INC, '/annotations/0/kind', 'ann:compat-note')], 'kind missing')
  invalidAnn({ ...AN_NOTE, kind: 5 }, [E(TY, '/annotations/0/kind', 'ann:compat-note')], 'kind number')
  invalidAnn({ ...AN_NOTE, kind: 'foo' }, [E(VAL, '/annotations/0/kind', 'ann:compat-note')], 'kind unknown')
  invalidAnn({ ...AN_NOTE, kind: 'TBD' }, [E(INC, '/annotations/0/kind', 'ann:compat-note')], 'kind placeholder')
  // 未知信封字段
  invalidAnn({ ...AN_NOTE, extra: 1 }, [E(UNK, '/annotations/0/extra', 'ann:compat-note')], 'unknown envelope key')
  // payload 形状
  const noPayload = { ...AN_NOTE }; delete noPayload.payload
  invalidAnn(noPayload, [E(INC, '/annotations/0/payload', 'ann:compat-note')], 'payload missing')
  invalidAnn({ ...AN_NOTE, payload: null }, [E(INC, '/annotations/0/payload', 'ann:compat-note')], 'payload null (required)')
  invalidAnn({ ...AN_NOTE, payload: [] }, [E(TY, '/annotations/0/payload', 'ann:compat-note')], 'payload array')
  invalidAnn({ ...AN_NOTE, payload: 5 }, [E(TY, '/annotations/0/payload', 'ann:compat-note')], 'payload number')
  // kind 未知：只报 kind，不解释 payload 字段
  invalidAnn({ id: 'ann:x', kind: 'chart', payload: { whatever: 1 } }, [E(VAL, '/annotations/0/kind', 'ann:x')], 'unknown kind skips payload branch')
  // 多错误排序：id 重复 + 多个 payload 错误
  const multi = baseAnn('ann:compat-note', 'datum', { label: 'a' })
  expectInvalid(annDoc(multi, clone(multi)), [
    E(VAL, '/annotations/0/payload/label', 'ann:compat-note'),
    E(DUP, '/annotations/1/id'),
    E(VAL, '/annotations/1/payload/label', 'ann:compat-note'),
  ], 'multi errors sorted by pointer')
})

report('annotations 反例：viewRef/targetRefs 必填/占位/类型/重复/格式（不判目标存在）', () => {
  const linked = (extra = {}) => ({ id: 'ann:x', kind: 'roughness', viewRef: 'view:front', targetRefs: ['inst:g'], payload: { value: 'Ra 1.6' }, ...extra })
  // 五类几何标注都要求 viewRef/targetRefs：缺两个
  invalidAnn({ id: 'ann:x', kind: 'roughness', payload: { value: 'Ra 1.6' } }, [
    E(INC, '/annotations/0/targetRefs', 'ann:x'),
    E(INC, '/annotations/0/viewRef', 'ann:x'),
  ], 'linked kind missing viewRef & targetRefs')
  for (const kind of ['dimension', 'roughness', 'datum', 'tolerance', 'balloon']) {
    const payloadByKind = {
      dimension: { dimensionType: 'linear', value: 1 }, roughness: { value: 'Ra 1.6' }, datum: { label: 'A' },
      tolerance: { characteristic: 'position', value: '0.1', datums: [] }, balloon: { itemNumber: 1 },
    }
    const missingView = { id: 'ann:x', kind, targetRefs: ['inst:g'], payload: payloadByKind[kind] }
    invalidAnn(missingView, [E(INC, '/annotations/0/viewRef', 'ann:x')], `${kind} missing viewRef`)
    const missingTargets = { id: 'ann:x', kind, viewRef: 'view:front', payload: payloadByKind[kind] }
    invalidAnn(missingTargets, [E(INC, '/annotations/0/targetRefs', 'ann:x')], `${kind} missing targetRefs`)
  }
  // viewRef：null（条件必填）→ INC；非字符串 → TY；占位 → INC；格式/长度 -> INVALID_REFERENCE
  invalidAnn(linked({ viewRef: null }), [E(INC, '/annotations/0/viewRef', 'ann:x')], 'viewRef null required')
  invalidAnn(linked({ viewRef: 5 }), [E(TY, '/annotations/0/viewRef', 'ann:x')], 'viewRef number')
  invalidAnn(linked({ viewRef: '' }), [E(INC, '/annotations/0/viewRef', 'ann:x')], 'viewRef empty')
  invalidAnn(linked({ viewRef: 'TBD' }), [E(INC, '/annotations/0/viewRef', 'ann:x')], 'viewRef placeholder')
  invalidAnn(linked({ viewRef: 'part:front' }), [E(INV_REF, '/annotations/0/viewRef', 'ann:x')], 'viewRef wrong prefix')
  invalidAnn(linked({ viewRef: 'view:Front' }), [E(INV_REF, '/annotations/0/viewRef', 'ann:x')], 'viewRef bad slug')
  invalidAnn(linked({ viewRef: 'view:front/sub' }), [E(INV_REF, '/annotations/0/viewRef', 'ann:x')], 'viewRef slash')
  invalidAnn(linked({ viewRef: 'view:' + 'a'.repeat(60) }), [E(INV_REF, '/annotations/0/viewRef', 'ann:x')], 'viewRef over 64')
  strict(validateIR(annDoc(linked({ viewRef: 'view:not-declared-anywhere' }))).ok, true, 'viewRef format valid but target absent is OK in independent IR')
  // targetRefs：必填空数组 -> INC；可选 kind（note）给空数组 -> INVALID_FIELD_VALUE
  invalidAnn(linked({ targetRefs: [] }), [E(INC, '/annotations/0/targetRefs', 'ann:x')], 'linked targetRefs empty -> incomplete')
  invalidAnn(linked({ targetRefs: null }), [E(INC, '/annotations/0/targetRefs', 'ann:x')], 'linked targetRefs null')
  invalidAnn(linked({ targetRefs: 'inst:g' }), [E(TY, '/annotations/0/targetRefs', 'ann:x')], 'targetRefs non-array')
  invalidAnn(linked({ targetRefs: [5] }), [E(TY, '/annotations/0/targetRefs/0', 'ann:x')], 'targetRef non-string')
  invalidAnn(linked({ targetRefs: [''] }), [E(INC, '/annotations/0/targetRefs/0', 'ann:x')], 'targetRef empty')
  invalidAnn(linked({ targetRefs: ['TBD'] }), [E(INC, '/annotations/0/targetRefs/0', 'ann:x')], 'targetRef placeholder')
  invalidAnn(linked({ targetRefs: ['inst:g', 'inst:g'] }), [E(VAL, '/annotations/0/targetRefs/1', 'ann:x')], 'targetRefs duplicate from index 1')
  invalidAnn(linked({ targetRefs: ['ann:other'] }), [E(INV_REF, '/annotations/0/targetRefs/0', 'ann:x')], 'targetRefs ann: forbidden')
  invalidAnn(linked({ targetRefs: ['sheet:frame'] }), [E(INV_REF, '/annotations/0/targetRefs/0', 'ann:x')], 'targetRefs sheet: forbidden')
  invalidAnn(linked({ targetRefs: ['inst:Bad'] }), [E(INV_REF, '/annotations/0/targetRefs/0', 'ann:x')], 'targetRef bad slug')
  invalidAnn(linked({ targetRefs: ['view:' + 'a'.repeat(60)] }), [E(INV_REF, '/annotations/0/targetRefs/0', 'ann:x')], 'targetRef over 64')
  strict(validateIR(annDoc(linked({ targetRefs: ['part:not-declared', 'inst:not-declared', 'view:not-declared'] }))).ok, true, 'targetRefs valid formats but targets absent are OK in independent IR')

  // note/table 可选：显式 null -> TY；空串/占位 -> INC；空 targetRefs -> VAL；合法格式不判存在。
  invalidAnn({ id: 'ann:x', kind: 'note', viewRef: null, payload: { text: '说明' } }, [E(TY, '/annotations/0/viewRef', 'ann:x')], 'note viewRef null')
  invalidAnn({ id: 'ann:x', kind: 'note', viewRef: '', payload: { text: '说明' } }, [E(INC, '/annotations/0/viewRef', 'ann:x')], 'note viewRef empty')
  invalidAnn({ id: 'ann:x', kind: 'note', viewRef: 'bad', payload: { text: '说明' } }, [E(INV_REF, '/annotations/0/viewRef', 'ann:x')], 'note viewRef bad format')
  invalidAnn({ id: 'ann:x', kind: 'note', targetRefs: [], payload: { text: '说明' } }, [E(VAL, '/annotations/0/targetRefs', 'ann:x')], 'note targetRefs empty')
  invalidAnn({ id: 'ann:x', kind: 'note', targetRefs: null, payload: { text: '说明' } }, [E(TY, '/annotations/0/targetRefs', 'ann:x')], 'note targetRefs null')
  invalidAnn({ id: 'ann:x', kind: 'table', viewRef: 'part:no', payload: { tableKind: 'custom', columns: ['A'], rows: [] } }, [E(INV_REF, '/annotations/0/viewRef', 'ann:x')], 'table viewRef bad prefix')
  strict(validateIR(annDoc({ id: 'ann:x', kind: 'note', viewRef: 'view:whatever', targetRefs: ['part:whatever'], payload: { text: '说明' } })).ok, true, 'note optional refs format-valid accepted')
})

report('owner:"ann:..." 回溯：悬空/未声明不带 objectId 且不污染其它字段归属；合法格式错误→INVALID_REFERENCE', () => {
  const base = { text: '引用标注', position: [0, 0], width: 80 }
  const dangling = el('mtext', 'ir:owner-dangling', { ...base, owner: 'ann:missing' })
  expectInvalid(doc(dangling), [E(DANGLE, '/elements/0/owner')], 'dangling ann owner')

  // owner 未通过：其余字段错误不带 objectId；owner 合法但悬空同理
  const danglingBad = el('mtext', 'ir:owner-dangling2', { ...base, owner: 'ann:missing', width: 0 })
  const r = validateIR(doc(danglingBad))
  assertResultShape(r)
  eq(proj(r), [E(DANGLE, '/elements/0/owner'), E(VAL, '/elements/0/width')], 'owner error + width error both without objectId')

  // owner 格式错（非 ann 前缀/非法 slug）→ INVALID_REFERENCE，不按 dangling
  expectInvalid(doc(el('line', 'ir:owner-bad', { owner: 'ann:TBD', start: [0, 0], end: [1, 1] })), [E(INV_REF, '/elements/0/owner')], 'ann:bad format -> INVALID_REFERENCE')
  const badOwner = el('line', 'ir:owner-bad2', { owner: 'bogus:x', start: [0, 0], end: [1, 1], color: 999 })
  eq(proj(validateIR(doc(badOwner))), [E(VAL, '/elements/0/color'), E(INV_REF, '/elements/0/owner')], 'bad owner: other errors carry no objectId')

  // 合法 ann owner（同文档声明）→ ok
  const withOwner = createIR([el('mtext', 'ir:owner-ok', { ...base, owner: 'ann:compat-note' })], { annotations: [AN_NOTE] })
  const vr = validateIR(withOwner); strict(vr.ok, true, JSON.stringify(proj(vr)))
  // 声明了其它 ann ID 但 owner 指向不存在 → dangling（只认同文档声明）
  const otherOwner = createIR([el('mtext', 'ir:owner-other', { ...base, owner: 'ann:compat-dim' })], { annotations: [AN_NOTE] })
  expectInvalid(otherOwner, [E(DANGLE, '/elements/0/owner')], 'owner must match a declared annotation id')

  // owner 前缀/长度/语法边界
  const ownerOk = ['part:p', 'inst:i', 'view:v', 'sheet:frame', 'sheet:title-block', 'sheet:paper', 'view:' + 'a'.repeat(59)]
  const okEls = ownerOk.map((owner, i) => el('line', `ir:owner-ok-${i}`, { owner, start: [0, 0], end: [1, 1] }))
  const okOwners = createIR(okEls, { annotations: [AN_NOTE] })
  const vo = validateIR(okOwners); assertResultShape(vo); strict(vo.ok, true, JSON.stringify(proj(vo)))
  for (const bad of ['', 'view:', 'view:1a', 'view:a--b', 'view:a_', 'view:a b', 'proj:x', 'sheet:x_', 'x:y']) {
    expectInvalid(doc(el('line', 'ir:owner-edge', { owner: bad, start: [0, 0], end: [1, 1] })), [E(INV_REF, '/elements/0/owner')], `bad owner ${JSON.stringify(bad)}`)
  }
  expectInvalid(doc(el('line', 'ir:owner-long', { owner: 'view:' + 'a'.repeat(60), start: [0, 0], end: [1, 1] })), [E(INV_REF, '/elements/0/owner')], 'owner 65 chars')
  const ownerMissing = el('line', 'ir:owner-missing', { start: [0, 0], end: [1, 1] })
  delete ownerMissing.owner
  expectInvalid(doc(ownerMissing), [E(INC, '/elements/0/owner')], 'owner missing')
  const ownerNum = el('line', 'ir:owner-num', { start: [0, 0], end: [1, 1] }); ownerNum.owner = 7
  expectInvalid(doc(ownerNum), [E(TY, '/elements/0/owner')], 'owner number')
})

report('annotations 无独立数量上限：2,001 条合法 note 仍校验/序列化成功（只受 16 MiB 约束）', () => {
  const many = Array.from({ length: 2001 }, (_, i) => ({ id: `ann:n${String(i).padStart(4, '0')}`, kind: 'note', payload: { text: `说明 ${i}` } }))
  const d = createIR([], { annotations: many })
  const v = validateIR(d); assertResultShape(v); strict(v.ok, true, JSON.stringify(proj(v)).slice(0, 400))
  strict(v.errorCount, 0); strict(d.annotations.length, 2001)
  const s = serializeIR(d); ok(s.ok); strict(JSON.parse(s.json).annotations.length, 2001)
  eq(d.annotations, many)
})

/* =========================================================================================
 * 4. 输出形态 fail-closed（N-IR-03 纸空间 TABLE；hatch/table 样式不可等价表达；收集全部）
 * ======================================================================================= */
function assertConvertFailure(result, expected, label = '') {
  assertResultShape(result)
  strict(result.ok, false, label || 'expected failed convert')
  eq(proj(result), expected, label || 'convert error projection')
  eq(Object.keys(result).sort(), ['errorCount', 'errors', 'ok'], 'failure carries no plan/counts/partial batches')
  ok(!Object.hasOwn(result, 'plan'), 'no plan'); ok(!Object.hasOwn(result, 'counts'), 'no counts'); ok(!Object.hasOwn(result, 'batches'), 'no batches')
}

const modelTable = (extra = {}) => el('table', 'ir:mt', {
  layer: 'TABLE', linetype: 'ByLayer', lineweight: -1, color: 256,
  columns: ['参数', '数值'], rows: [['模数', 2]], rowHeight: 8, columnWidths: [30, 30], ...extra,
})
const validHatch = (extra = {}) => el('hatch', 'ir:hv', {
  layer: 'HATCH', linetype: 'ByLayer', lineweight: -1, color: 5,
  boundary: [[[0, 0], [10, 0], [10, 10], [0, 10]]], pattern: 'ANSI31', solid: false, scale: 1, angle: 0, ...extra,
})

report('N-IR-03：Layout1 的 TABLE 是合法 IR，但转换恰 1 条 UNSUPPORTED_OUTPUT_FORM @ /elements/0（保留 owner，无 plan）', () => {
  const d = doc(el('table', 'ir:nir03-table', {
    owner: 'view:e1-front', layout: 'Layout1', layer: 'TABLE', linetype: 'ByLayer', lineweight: -1, color: 256,
    columns: ['参数', '数值'], rows: [['模数', 2]], rowHeight: 8, columnWidths: [30, 30],
  }))
  const v = validateIR(d); assertResultShape(v); strict(v.ok, true, JSON.stringify(proj(v)))
  const c = convertToDrawPlan(d)
  assertConvertFailure(c, [E(UNSUP_FORM, '/elements/0', 'view:e1-front')], 'N-IR-03')
  strict(c.errorCount, 1); strict(c.errors.length, 1)
  eq(Object.keys(c.errors[0]).sort(), ['code', 'hint', 'message', 'objectId', 'path'])
  strict(c.errors[0].message.startsWith('[UNSUPPORTED_OUTPUT_FORM] '), true)
  ok(c.errors[0].hint.length > 0)
  ok(!JSON.stringify(c).includes('"batches"'), 'no partial batches leaked')
  const s = serializeIR(d); strict(s.ok, true, `paper table is still valid IR for serializeIR: ${JSON.stringify(s.errors || [])}`)
  strict(s.byteLength, Buffer.byteLength(s.json, 'utf8')); ok(s.byteLength <= IR_LIMITS.artifactBytes)
})

report('table 输出形态：仅 layout=Model + 纯平移 + ByLayer/-1/256；否则收集全部 UNSUPPORTED_OUTPUT_FORM', () => {
  const failing = [
    [{ layout: 'Layout2' }, E(UNSUP_FORM, '/elements/0', 'view:front')],
    [{ layout: 'model' }, null], // 非法 IR（layout 大小写），见下方单独断言
    [{ transform: { translate: [0, 0], rotationDeg: 30, scale: 1 } }, E(UNSUP_FORM, '/elements/0/transform', 'view:front')],
    [{ transform: { translate: [0, 0], rotationDeg: 0, scale: 2 } }, E(UNSUP_FORM, '/elements/0/transform', 'view:front')],
    [{ transform: { translate: [3, 4], rotationDeg: 90, scale: 2 } }, E(UNSUP_FORM, '/elements/0/transform', 'view:front')],
    [{ linetype: 'Continuous' }, E(UNSUP_FORM, '/elements/0/linetype', 'view:front')],
    [{ lineweight: 0 }, E(UNSUP_FORM, '/elements/0/lineweight', 'view:front')],
    [{ color: 200 }, E(UNSUP_FORM, '/elements/0/color', 'view:front')],
  ]
  for (const [extra, expected] of failing) {
    const d = doc(modelTable(extra))
    if (expected === null) {
      const v = validateIR(d); assertResultShape(v); strict(v.ok, false, 'layout "model" is INVALID_FIELD_VALUE at validation')
      eq(proj(v), [E(VAL, '/elements/0/layout', 'view:front')])
    } else {
      const v = validateIR(d); assertResultShape(v); strict(v.ok, true, `valid IR before output-form check: ${JSON.stringify(proj(v))}`)
      const c = convertToDrawPlan(d)
      assertConvertFailure(c, [expected], JSON.stringify(extra))
    }
  }
  // 合法平移形态：rotationDeg 360 / -0 归一为 0；scale 1；translate 任意有限 → 成功。
  for (const transform of [
    { translate: [0, 0], rotationDeg: 360, scale: 1 },
    { translate: [-3.5, 7.25], rotationDeg: -0, scale: 1 },
    { translate: [1, 2], rotationDeg: 720, scale: 1 },
  ]) {
    const d = doc(modelTable({ transform }))
    strict(validateIR(d).ok, true)
    const c = convertToDrawPlan(d); checkPlan(c, d)
    const step = onlyStep(c.plan)
    strict(step.kind, 'cad_bom_table')
    eq(step.args.insertion, [transform.translate[0] === 0 ? 0 : transform.translate[0], transform.translate[1]])
    ok(Object.is(step.args.insertion[0], -0) === false, 'insertion has no -0')
  }
  // 组合错误：同一 table 全部不可表达项 → 全量收集、排序、同一 objectId；layout 纸空间时错误在元素根路径。
  const combined = el('table', 'ir:mt-bad', {
    owner: 'view:front', layout: 'Layout1', layer: 'TABLE', linetype: 'Continuous', lineweight: 0, color: 3,
    columns: ['参数', '数值'], rows: [['模数', 2]], rowHeight: 8, columnWidths: [30, 30],
    transform: { translate: [0, 0], rotationDeg: 30, scale: 2 },
  })
  const d = doc(combined)
  const v = validateIR(d); assertResultShape(v); strict(v.ok, true)
  assertConvertFailure(convertToDrawPlan(d), [
    E(UNSUP_FORM, '/elements/0', 'view:front'),
    E(UNSUP_FORM, '/elements/0/color', 'view:front'),
    E(UNSUP_FORM, '/elements/0/linetype', 'view:front'),
    E(UNSUP_FORM, '/elements/0/lineweight', 'view:front'),
    E(UNSUP_FORM, '/elements/0/transform', 'view:front'),
  ], 'all UNSUPPORTED_OUTPUT_FORM collected and sorted')
})

report('hatch 输出形态：linetype 必须 ByLayer、lineweight 必须 -1；违规为合法 IR 但转换 UNSUPPORTED_OUTPUT_FORM', () => {
  for (const [extra, expected] of [
    [{ linetype: 'Continuous' }, [E(UNSUP_FORM, '/elements/0/linetype', 'view:front')]],
    [{ lineweight: 25 }, [E(UNSUP_FORM, '/elements/0/lineweight', 'view:front')]],
    [{ linetype: 'DASHED', lineweight: 0 }, [E(UNSUP_FORM, '/elements/0/linetype', 'view:front'), E(UNSUP_FORM, '/elements/0/lineweight', 'view:front')]],
  ]) {
    const d = doc(validHatch(extra))
    const v = validateIR(d); assertResultShape(v); strict(v.ok, true, `hatch style is legal IR: ${JSON.stringify(proj(v))}`)
    assertConvertFailure(convertToDrawPlan(d), expected, JSON.stringify(extra))
  }
  // 纸空间 hatch 是允许的（worker boundary 模式支持纸空间），且按元素 layout 保留。
  const paper = doc(validHatch({ layout: 'Layout1', owner: 'sheet:frame' }))
  strict(validateIR(paper).ok, true)
  const pr = convertToDrawPlan(paper); checkPlan(pr, paper)
  for (const step of stepsOf(pr.plan)) strict(step.layout, 'Layout1')
  strict(pr.plan.entities[1].native, 'HATCH')
  // 跨元素收集全部输出形态错误（排序仍按指针段序，均带各自 owner 的 objectId）。
  const d = doc(
    validHatch({ id: 'ir:hv1', owner: 'part:plate-01', linetype: 'Continuous' }),
    validHatch({ id: 'ir:hv2', owner: 'inst:gear-01', lineweight: 25 }),
    el('table', 'ir:mt3', {
      owner: 'view:front', layout: 'Layout1', layer: 'TABLE', linetype: 'ByLayer', lineweight: -1, color: 256,
      columns: ['A'], rows: [], rowHeight: 4, columnWidths: [10],
    }),
  )
  strict(validateIR(d).ok, true)
  const c = convertToDrawPlan(d)
  assertConvertFailure(c, [
    E(UNSUP_FORM, '/elements/0/linetype', 'part:plate-01'),
    E(UNSUP_FORM, '/elements/1/lineweight', 'inst:gear-01'),
    E(UNSUP_FORM, '/elements/2', 'view:front'),
  ], 'collect unsupported forms across elements')
  eq(c.errors.length, 3)
})

/* =========================================================================================
 * 5. 结构/错误/边界（冻结字段封闭、objectId 归属、全量排序去重、五字段）
 * ======================================================================================= */
const invalidEl = (element, expected, label = '') => expectInvalid(createIR([element]), expected, label)
const lineEl = (id, extra = {}) => el('line', id, { start: [0, 0], end: [1, 1], ...extra })
const circleEl = (id, extra = {}) => el('circle', id, { center: [0, 0], radius: 1, ...extra })

report('顶层文档：5 字段必填、类型错、版本闸门、单位、未知字段、多错误排序（无 objectId）', () => {
  for (const field of ['schema', 'specVersion', 'units', 'elements', 'annotations']) {
    const d = createIR([]); delete d[field]
    expectInvalid(d, [E(INC, `/${field}`)], `missing ${field}`)
  }
  for (const [field, value, code] of [
    ['schema', null, INC], ['specVersion', null, INC], ['units', null, INC], ['elements', null, INC], ['annotations', null, INC],
    ['schema', 5, TY], ['specVersion', 5, TY], ['units', 5, TY], ['elements', {}, TY], ['annotations', 'x', TY],
    ['schema', 'drawing-ir/2', UNSUP_SCHEMA], ['schema', '', UNSUP_SCHEMA],
    ['specVersion', '1.1', UNSUP_SPEC], ['specVersion', '', UNSUP_SPEC], ['units', 1.0, TY],
    ['units', 'cm', 'INVALID_UNIT'], ['units', 'MM', 'INVALID_UNIT'], ['units', '', 'INVALID_UNIT'],
  ]) {
    expectInvalid({ ...createIR([]), [field]: value }, [E(code, `/${field}`)], `${field}=${JSON.stringify(value)}`)
  }

  expectInvalid({ ...createIR([]), extra: 1 }, [E(UNK, '/extra')], 'unknown root field')
  expectInvalid({ ...createIR([]), 'a/b~c': 1 }, [E(UNK, '/a~1b~0c')], 'pointer escaping of unknown root key')
  const mixed = { schema: 'x', specVersion: '1.0', units: 'cm', elements: 'no', annotations: 42, zzz: 1 }
  const r = validateIR(mixed)
  assertResultShape(r)
  eq(proj(r), [
    E(TY, '/annotations'), E(TY, '/elements'), E(UNSUP_SCHEMA, '/schema'), E('INVALID_UNIT', '/units'), E(UNK, '/zzz'),
  ], 'top-level errors full + sorted')
  strict(r.errorCount, 5)
  for (const error of r.errors) strict(Object.hasOwn(error, 'objectId'), false, 'top-level errors carry no objectId')

  const protoDoc = JSON.parse('{"schema":"drawing-ir/1","specVersion":"1.0","units":"mm","elements":[],"annotations":[],"__proto__":{"polluted":true}}')
  ok(Object.hasOwn(protoDoc, '__proto__'), 'parsed root carries own __proto__')
  expectInvalid(protoDoc, [E(UNK, '/__proto__')], 'unknown root own __proto__')
  strict(({}).polluted, undefined, 'no prototype pollution')
  ok(Object.hasOwn(protoDoc, '__proto__'), 'own __proto__ preserved after validation')
})

report('根非对象/元素非对象：不抛异常、域错误走返回值；未知 type 只报 1 条 UNSUPPORTED_IR_ELEMENT（N-IR-01）', () => {
  for (const bad of [null, undefined, 42, 'ir', true, []]) {
    const r = validateIR(bad)
    assertResultShape(r); strict(r.ok, false); strict(r.errorCount, 1); eq(proj(r), [E(TY, '')], `root ${String(bad)}`)
    eq(Object.keys(r).sort(), ['errorCount', 'errors', 'ok'])
    const c = convertToDrawPlan(bad); assertConvertFailure(c, [E(TY, '')], 'convert non-object root')
    const s = serializeIR(bad); eq(s, r); ok(!Object.hasOwn(s, 'json'))
  }
  expectInvalid(createIR([5]), [E(TY, '/elements/0')], 'non-object element 5')
  expectInvalid(createIR([null]), [E(TY, '/elements/0')], 'non-object element null')
  expectInvalid(createIR([[]]), [E(TY, '/elements/0')], 'array element')
  expectInvalid(createIR([5, lineEl('ir:ok', {})]), [E(TY, '/elements/0')], 'bad element 0 does not block valid element 1')
  expectInvalid(createIR([lineEl('ir:ok', {}), null]), [E(TY, '/elements/1')], 'bad element 1')

  // N-IR-01：第 0 个 owner=view:e1-front 的元素 type 改为不支持的 spline
  const e = lineEl('ir:nir01-line', { owner: 'view:e1-front' })
  e.type = 'spline'
  const r = validateIR(createIR([e]))
  assertResultShape(r)
  eq(proj(r), [E(UNSUP_ELEM, '/elements/0/type', 'view:e1-front')], 'N-IR-01 exact')
  strict(r.errorCount, 1); strict(r.errors.length, 1)
  eq(Object.keys(r.errors[0]).sort(), ['code', 'hint', 'message', 'objectId', 'path'])
  strict(r.errors[0].message.startsWith('[UNSUPPORTED_IR_ELEMENT] '), true); ok(r.errors[0].hint.length > 0)
  const c = convertToDrawPlan(createIR([e])); assertConvertFailure(c, [E(UNSUP_ELEM, '/elements/0/type', 'view:e1-front')], 'N-IR-01 convert')
  // 未知 type：id/owner 先独立校验。id/owner 均合法时只报 1 条 UNSUPPORTED_IR_ELEMENT（带 owner objectId），
  // 并跳过公共信封/专属字段/未知字段等后续检查（只给 type/owner/id，其余信封全缺也只是 1 条）。
  expectInvalid(createIR([{ id: 'ir:min-unknown', type: 'spline', owner: 'view:front' }]), [E(UNSUP_ELEM, '/elements/0/type', 'view:front')], 'unknown type with valid id/owner: only 1 error (skips envelope/type-specific)')
  expectInvalid(createIR([{ id: 'ir:min-unknown-junk', type: 'spline', owner: 'view:front', color: 999, layout: '', unknownX: 1 }]), [E(UNSUP_ELEM, '/elements/0/type', 'view:front')], 'unknown type skips envelope + unknown-field checks after valid id/owner')
  // id 非法 + 未知 type：ID 错误先独立报出（无 objectId），再加 1 条类型错误（owner 合法 → objectId=owner）；不追加后续信封错误。
  expectInvalid(createIR([{ id: 'bad-id', type: 'spline', owner: 'view:front', color: 999 }]), [E(BAD_ID, '/elements/0/id'), E(UNSUP_ELEM, '/elements/0/type', 'view:front')], 'invalid id + unknown type: ID error then type error (type carries owner objectId)')
  // owner 非法 + 未知 type：owner 错误先报出（无 objectId），类型错误无 objectId；不追加后续错误。
  expectInvalid(createIR([{ id: 'ir:min-unknown2', type: 'spline', owner: 'bogus:x' }]), [E(INV_REF, '/elements/0/owner'), E(UNSUP_ELEM, '/elements/0/type')], 'unknown type with bad owner: owner error + type error, no objectId')
  // id 与 owner 都缺失 + 未知 type：各自 INC 先报，再加类型错误（无 objectId）；不再追加信封错误。
  expectInvalid(createIR([{ type: 'spline', color: 999 }]), [E(INC, '/elements/0/id'), E(INC, '/elements/0/owner'), E(UNSUP_ELEM, '/elements/0/type')], 'unknown type with missing id/owner: id + owner + type errors only')
  // type 缺失/类型错：公共信封仍检查，错误带 owner objectId
  const noType = lineEl('ir:no-type', {}); delete noType.type
  expectInvalid(createIR([noType]), [E(INC, '/elements/0/type', 'view:front')], 'type missing')
  const badType = lineEl('ir:bad-type', { color: 999 }); badType.type = 7
  expectInvalid(createIR([badType]), [E(VAL, '/elements/0/color', 'view:front'), E(TY, '/elements/0/type', 'view:front')], 'type non-string + envelope error')
})

report('元素 id：缺失/类型/格式/≤128 边界/重复；id 错误无 objectId，其余字段错误仍带合法 owner', () => {
  const noId = lineEl('ir:tmp'); delete noId.id
  expectInvalid(doc(noId), [E(INC, '/elements/0/id')], 'id missing')
  expectInvalid(doc(lineEl(null)), [E(INC, '/elements/0/id')], 'id null -> incomplete')
  expectInvalid(doc(lineEl(7)), [E(TY, '/elements/0/id')], 'id number')
  for (const bad of ['', 'ir:', 'ir:Upper', 'tag:x', 'ir:1abc', 'ir:a--b', 'ir:a_', 'ir:a b', 'ir:' + 'a'.repeat(126)]) {
    expectInvalid(doc(lineEl(bad)), [E(BAD_ID, '/elements/0/id')], `bad id ${JSON.stringify(bad)} len=${bad.length}`)
  }
  for (const good of ['ir:a', 'ir:a1-b2_c3', 'ir:' + 'a'.repeat(125)]) {
    const d = doc(lineEl(good)); strict(validateIR(d).ok, true, `valid id len=${good.length}`)
  }
  const dupA = lineEl('ir:dup'); const dupB = lineEl('ir:dup'); const dupC = lineEl('ir:dup')
  const rd = validateIR(doc(dupA, dupB, dupC))
  assertResultShape(rd)
  eq(proj(rd), [E(DUP, '/elements/1/id'), E(DUP, '/elements/2/id')], 'duplicates from second occurrence, no objectId')
  strict(rd.errorCount, 2)
  for (const err of rd.errors) strict(Object.hasOwn(err, 'objectId'), false, 'duplicate id has no objectId')
  // 重复元素上的其它字段错误仍带 owner objectId
  const rd2 = validateIR(doc(lineEl('ir:dup2'), lineEl('ir:dup2', { color: -1 })))
  eq(proj(rd2), [E(VAL, '/elements/1/color', 'view:front'), E(DUP, '/elements/1/id')], 'duplicate + field error attribution')
  // 非法 id 的元素其它错误仍带 owner objectId
  eq(proj(validateIR(doc(lineEl('bad', { color: -1 })))), [E(VAL, '/elements/0/color', 'view:front'), E(BAD_ID, '/elements/0/id')], 'invalid id + field error attribution')
})

report('公共信封 transform：必填/封闭/translate/rotationDeg/scale>0/非有限数（错误带 owner objectId，不改入参）', () => {
  const base = () => circleEl('ir:t')
  const withTransform = (transform) => { const e = base(); e.transform = transform; return e }
  const missing = base(); delete missing.transform
  invalidEl(missing, [E(INC, '/elements/0/transform', 'view:front')], 'transform missing')
  invalidEl(withTransform(null), [E(INC, '/elements/0/transform', 'view:front')], 'transform null')
  invalidEl(withTransform(5), [E(TY, '/elements/0/transform', 'view:front')], 'transform number')
  invalidEl(withTransform([]), [E(TY, '/elements/0/transform', 'view:front')], 'transform array')
  invalidEl(withTransform({ translate: [0, 0], rotationDeg: 0, scale: 1, extra: 1 }), [E(UNK, '/elements/0/transform/extra', 'view:front')], 'transform unknown key')
  for (const [transform, expected, label] of [
    [{ rotationDeg: 0, scale: 1 }, [E(INC, '/elements/0/transform/translate', 'view:front')], 'translate missing'],
    [{ translate: null, rotationDeg: 0, scale: 1 }, [E(INC, '/elements/0/transform/translate', 'view:front')], 'translate null'],
    [{ translate: [0], rotationDeg: 0, scale: 1 }, [E(TY, '/elements/0/transform/translate', 'view:front')], 'translate wrong length'],
    [{ translate: 'x', rotationDeg: 0, scale: 1 }, [E(TY, '/elements/0/transform/translate', 'view:front')], 'translate string'],
    [{ translate: [0, '1'], rotationDeg: 0, scale: 1 }, [E(TY, '/elements/0/transform/translate/1', 'view:front')], 'translate component string'],
    [{ translate: [0, Infinity], rotationDeg: 0, scale: 1 }, [E(VAL, '/elements/0/transform/translate/1', 'view:front')], 'translate Infinity'],
    [{ translate: [NaN, 0], rotationDeg: 0, scale: 1 }, [E(VAL, '/elements/0/transform/translate/0', 'view:front')], 'translate NaN'],
    [{ translate: [0, 0], scale: 1 }, [E(INC, '/elements/0/transform/rotationDeg', 'view:front')], 'rotationDeg missing'],
    [{ translate: [0, 0], rotationDeg: '0', scale: 1 }, [E(TY, '/elements/0/transform/rotationDeg', 'view:front')], 'rotationDeg string'],
    [{ translate: [0, 0], rotationDeg: Infinity, scale: 1 }, [E(VAL, '/elements/0/transform/rotationDeg', 'view:front')], 'rotationDeg Infinity'],
    [{ translate: [0, 0], rotationDeg: NaN, scale: 1 }, [E(VAL, '/elements/0/transform/rotationDeg', 'view:front')], 'rotationDeg NaN'],
    [{ translate: [0, 0], rotationDeg: 0 }, [E(INC, '/elements/0/transform/scale', 'view:front')], 'scale missing'],
    [{ translate: [0, 0], rotationDeg: 0, scale: 0 }, [E(VAL, '/elements/0/transform/scale', 'view:front')], 'scale 0'],
    [{ translate: [0, 0], rotationDeg: 0, scale: -1 }, [E(VAL, '/elements/0/transform/scale', 'view:front')], 'scale negative'],
    [{ translate: [0, 0], rotationDeg: 0, scale: Infinity }, [E(VAL, '/elements/0/transform/scale', 'view:front')], 'scale Infinity'],
    [{ translate: [0, 0], rotationDeg: 0, scale: NaN }, [E(VAL, '/elements/0/transform/scale', 'view:front')], 'scale NaN'],
    [{ translate: [0, 0], rotationDeg: 0, scale: '1' }, [E(TY, '/elements/0/transform/scale', 'view:front')], 'scale string'],
  ]) invalidEl(withTransform(transform), expected, label)

  const protoTransform = JSON.parse('{"translate":[0,0],"rotationDeg":0,"scale":1,"__proto__":{"polluted":true}}')
  const protoEl = withTransform(protoTransform)
  const r = validateIR(doc(protoEl))
  assertResultShape(r)
  eq(proj(r), [E(UNK, '/elements/0/transform/__proto__', 'view:front')], 'transform own __proto__')
  strict(({}).polluted, undefined)
  ok(Object.hasOwn(protoTransform, '__proto__'))
})

report('公共信封 layout/layer/linetype：必填/空白/控制字符/≤255/Model 精确大小写/原样传 layer', () => {
  const cases = [
    ['layout', 'delete', [E(INC, '/elements/0/layout', 'view:front')]],
    ['layout', 5, [E(TY, '/elements/0/layout', 'view:front')]],
    ['layout', '', [E(VAL, '/elements/0/layout', 'view:front')]],
    ['layout', '   ', [E(VAL, '/elements/0/layout', 'view:front')]],
    ['layout', ' Layout1', [E(VAL, '/elements/0/layout', 'view:front')]],
    ['layout', 'Layout1 ', [E(VAL, '/elements/0/layout', 'view:front')]],
    ['layout', 'model', [E(VAL, '/elements/0/layout', 'view:front')]],
    ['layout', 'MODEL', [E(VAL, '/elements/0/layout', 'view:front')]],
    ['layout', 'Model ', [E(VAL, '/elements/0/layout', 'view:front')]],
    ['layout', 'A'.repeat(256), [E(VAL, '/elements/0/layout', 'view:front')]],
    ['layout', 'Layout\u0001', [E(VAL, '/elements/0/layout', 'view:front')]],
    ['layer', 'delete', [E(INC, '/elements/0/layer', 'view:front')]],
    ['layer', 7, [E(TY, '/elements/0/layer', 'view:front')]],
    ['layer', '', [E(VAL, '/elements/0/layer', 'view:front')]],
    ['layer', '   ', [E(VAL, '/elements/0/layer', 'view:front')]],
    ['layer', 'L\t', [E(VAL, '/elements/0/layer', 'view:front')]],
    ['layer', 'L'.repeat(256), [E(VAL, '/elements/0/layer', 'view:front')]],
    ['layer', 'L\u0000', [E(VAL, '/elements/0/layer', 'view:front')]],
    ['linetype', 'delete', [E(INC, '/elements/0/linetype', 'view:front')]],
    ['linetype', 7, [E(TY, '/elements/0/linetype', 'view:front')]],
    ['linetype', '', [E(VAL, '/elements/0/linetype', 'view:front')]],
    ['linetype', '   ', [E(VAL, '/elements/0/linetype', 'view:front')]],
    ['linetype', 'LT\u0007', [E(VAL, '/elements/0/linetype', 'view:front')]],
    ['linetype', 'T'.repeat(256), [E(VAL, '/elements/0/linetype', 'view:front')]],
  ]
  for (const [field, value, expected] of cases) {
    const e = lineEl('ir:env')
    if (value === 'delete') delete e[field]
    else e[field] = value
    invalidEl(e, expected, `${field}=${JSON.stringify(value)}`)
  }
  for (const [field, value, label] of [
    ['layout', 'Layout1', 'Layout1'], ['layout', 'A'.repeat(255), '255 chars'], ['layout', '图纸 A3', 'unicode layout'], ['layout', 'Model', 'Model'],
    ['layer', 'L'.repeat(255), 'layer 255 chars'], ['layer', '  L  ', 'layer with surrounding spaces kept'],
    ['linetype', 'T'.repeat(255), 'linetype 255 chars'],
  ]) {
    const e = lineEl('ir:env'); e[field] = value
    strict(validateIR(doc(e)).ok, true, `valid ${field}: ${label}`)
    if (field === 'layer' && value === '  L  ') {
      const r = convertToDrawPlan(doc(e)); checkPlan(r, doc(e))
      strict(onlyRaw(r.plan).layer, '  L  ', 'layer passed through verbatim (no trim/truncate/replace)')
    }
  }
})

report('公共信封 lineweight（全部 27 个枚举）/ color（0–256）：类型/整数/枚举/缺失边界', () => {
  const lwEls = LINEWEIGHTS.map((lw, i) => lineEl(`ir:lw-${i}`, { lineweight: lw, layer: 'L' }))
  const lv = validateIR(doc(...lwEls)); assertResultShape(lv); strict(lv.ok, true, JSON.stringify(proj(lv)))
  strict(lv.errorCount, 0)
  for (const bad of [1, 26, 25.5, -4, 212]) {
    invalidEl(lineEl('ir:lw-bad', { lineweight: bad }), [E(VAL, '/elements/0/lineweight', 'view:front')], `lineweight ${bad}`)
  }
  invalidEl(lineEl('ir:lw-bad', { lineweight: '25' }), [E(TY, '/elements/0/lineweight', 'view:front')], 'lineweight string')
  invalidEl(lineEl('ir:lw-bad', { lineweight: null }), [E(INC, '/elements/0/lineweight', 'view:front')], 'lineweight null -> incomplete')
  invalidEl(lineEl('ir:lw-bad', { lineweight: true }), [E(TY, '/elements/0/lineweight', 'view:front')], 'lineweight boolean')
  const lwMissing = lineEl('ir:lw-missing'); delete lwMissing.lineweight
  invalidEl(lwMissing, [E(INC, '/elements/0/lineweight', 'view:front')], 'lineweight missing')

  for (const good of [0, 1, 255, 256]) strict(validateIR(doc(lineEl('ir:c', { color: good }))).ok, true, `color ${good}`)
  for (const bad of [-1, 257, 1.5, -0.5]) invalidEl(lineEl('ir:c', { color: bad }), [E(VAL, '/elements/0/color', 'view:front')], `color ${bad}`)
  invalidEl(lineEl('ir:c', { color: '256' }), [E(TY, '/elements/0/color', 'view:front')], 'color string')
  invalidEl(lineEl('ir:c', { color: null }), [E(INC, '/elements/0/color', 'view:front')], 'color null -> incomplete')
  const cMissing = lineEl('ir:c-missing'); delete cMissing.color
  invalidEl(cMissing, [E(INC, '/elements/0/color', 'view:front')], 'color missing')
})

report('line / circle / arc 专属字段反例：缺项/类型/非有限数/长度/枚举', () => {
  invalidEl((() => { const e = lineEl('ir:l'); delete e.start; return e })(), [E(INC, '/elements/0/start', 'view:front')], 'line missing start')
  invalidEl((() => { const e = lineEl('ir:l'); delete e.end; return e })(), [E(INC, '/elements/0/end', 'view:front')], 'line missing end')
  invalidEl(lineEl('ir:l', { start: [0] }), [E(TY, '/elements/0/start', 'view:front')], 'line start wrong length')
  invalidEl(lineEl('ir:l', { start: [0, '1'] }), [E(TY, '/elements/0/start/1', 'view:front')], 'line start component type')
  invalidEl(lineEl('ir:l', { start: [0, Infinity] }), [E(VAL, '/elements/0/start/1', 'view:front')], 'line start Infinity')
  invalidEl(lineEl('ir:l', { start: [0, NaN] }), [E(VAL, '/elements/0/start/1', 'view:front')], 'line start NaN')
  invalidEl(lineEl('ir:l', { start: 'x' }), [E(TY, '/elements/0/start', 'view:front')], 'line start string')
  invalidEl(lineEl('ir:l', { end: [1] }), [E(TY, '/elements/0/end', 'view:front')], 'line end length')

  invalidEl((() => { const e = circleEl('ir:c'); delete e.center; return e })(), [E(INC, '/elements/0/center', 'view:front')], 'circle missing center')
  invalidEl((() => { const e = circleEl('ir:c'); delete e.radius; return e })(), [E(INC, '/elements/0/radius', 'view:front')], 'circle missing radius')
  for (const bad of [0, -1, Infinity, NaN]) invalidEl(circleEl('ir:c', { radius: bad }), [E(VAL, '/elements/0/radius', 'view:front')], `circle radius ${bad}`)
  invalidEl(circleEl('ir:c', { radius: '5' }), [E(TY, '/elements/0/radius', 'view:front')], 'circle radius string')
  invalidEl(circleEl('ir:c', { center: 'x' }), [E(TY, '/elements/0/center', 'view:front')], 'circle center string')
  invalidEl(circleEl('ir:c', { center: [1, '2'] }), [E(TY, '/elements/0/center/1', 'view:front')], 'circle center component type')

  const arcEl = (id, extra = {}) => el('arc', id, { center: [0, 0], radius: 1, startAngle: 0, endAngle: 90, angleUnit: 'deg', ...extra })
  invalidEl((() => { const e = arcEl('ir:a'); delete e.angleUnit; return e })(), [E(INC, '/elements/0/angleUnit', 'view:front')], 'arc missing angleUnit')
  invalidEl(arcEl('ir:a', { angleUnit: 'turn' }), [E(VAL, '/elements/0/angleUnit', 'view:front')], 'arc angleUnit enum')
  invalidEl(arcEl('ir:a', { angleUnit: 5 }), [E(TY, '/elements/0/angleUnit', 'view:front')], 'arc angleUnit type')
  invalidEl(arcEl('ir:a', { startAngle: Infinity }), [E(VAL, '/elements/0/startAngle', 'view:front')], 'arc startAngle Infinity')
  invalidEl(arcEl('ir:a', { startAngle: '0' }), [E(TY, '/elements/0/startAngle', 'view:front')], 'arc startAngle string')
  invalidEl(arcEl('ir:a', { endAngle: NaN }), [E(VAL, '/elements/0/endAngle', 'view:front')], 'arc endAngle NaN')
  invalidEl(arcEl('ir:a', { radius: 0 }), [E(VAL, '/elements/0/radius', 'view:front')], 'arc radius 0')
  invalidEl(arcEl('ir:a', { center: [0] }), [E(TY, '/elements/0/center', 'view:front')], 'arc center length')
  invalidEl((() => { const e = arcEl('ir:a'); delete e.center; return e })(), [E(INC, '/elements/0/center', 'view:front')], 'arc missing center')
})

report('polyline / text / mtext 专属字段反例：点数/closed/width/文本单行或控制字符/高度/宽度/可选值域', () => {
  const polyEl = (id, extra = {}) => el('polyline', id, { points: [[0, 0], [1, 1]], closed: false, ...extra })
  invalidEl((() => { const e = polyEl('ir:p'); delete e.points; return e })(), [E(INC, '/elements/0/points', 'view:front')], 'polyline missing points')
  invalidEl(polyEl('ir:p', { points: 'x' }), [E(TY, '/elements/0/points', 'view:front')], 'polyline points string')
  invalidEl(polyEl('ir:p', { points: [] }), [E(VAL, '/elements/0/points', 'view:front')], 'polyline points empty')
  invalidEl(polyEl('ir:p', { points: [[0, 0]] }), [E(VAL, '/elements/0/points', 'view:front')], 'polyline one point')
  invalidEl(polyEl('ir:p', { points: [[0, 0], [1, '1']] }), [E(TY, '/elements/0/points/1/1', 'view:front')], 'polyline point type')
  invalidEl(polyEl('ir:p', { points: [[0, 0], [1, NaN]] }), [E(VAL, '/elements/0/points/1/1', 'view:front')], 'polyline point NaN')
  invalidEl(polyEl('ir:p', { points: [[0, 0], [1]] }), [E(TY, '/elements/0/points/1', 'view:front')], 'polyline point length')
  invalidEl(polyEl('ir:p', { points: [[0, 0], 'x'] }), [E(TY, '/elements/0/points/1', 'view:front')], 'polyline point non-array')
  invalidEl((() => { const e = polyEl('ir:p'); delete e.closed; return e })(), [E(INC, '/elements/0/closed', 'view:front')], 'polyline missing closed')
  invalidEl(polyEl('ir:p', { closed: 'false' }), [E(TY, '/elements/0/closed', 'view:front')], 'polyline closed string')
  invalidEl(polyEl('ir:p', { closed: 0 }), [E(TY, '/elements/0/closed', 'view:front')], 'polyline closed number')
  for (const bad of [-1, Infinity, NaN]) invalidEl(polyEl('ir:p', { width: bad }), [E(VAL, '/elements/0/width', 'view:front')], `polyline width ${bad}`)
  invalidEl(polyEl('ir:p', { width: '1' }), [E(TY, '/elements/0/width', 'view:front')], 'polyline width string')
  invalidEl(polyEl('ir:p', { width: null }), [E(TY, '/elements/0/width', 'view:front')], 'polyline width null')
  invalidEl(polyEl('ir:p', { width: true }), [E(TY, '/elements/0/width', 'view:front')], 'polyline width boolean')
  strict(validateIR(doc(polyEl('ir:pw0', { width: 0 }))).ok, true, 'polyline width 0 allowed')

  const textEl = (id, extra = {}) => el('text', id, { text: 'A', position: [0, 0], height: 2.5, ...extra })
  invalidEl((() => { const e = textEl('ir:t'); delete e.text; return e })(), [E(INC, '/elements/0/text', 'view:front')], 'text missing')
  for (const bad of ['', '   ', 'a\nb', 'a\tb', 'a\u0000b', 'a\u0007b']) invalidEl(textEl('ir:t', { text: bad }), [E(VAL, '/elements/0/text', 'view:front')], `text invalid ${JSON.stringify(bad)}`)
  invalidEl(textEl('ir:t', { text: 5 }), [E(TY, '/elements/0/text', 'view:front')], 'text non-string')
  invalidEl((() => { const e = textEl('ir:t'); delete e.position; return e })(), [E(INC, '/elements/0/position', 'view:front')], 'text missing position')
  invalidEl(textEl('ir:t', { position: [0] }), [E(TY, '/elements/0/position', 'view:front')], 'text position length')
  invalidEl((() => { const e = textEl('ir:t'); delete e.height; return e })(), [E(INC, '/elements/0/height', 'view:front')], 'text missing height')
  for (const bad of [0, -1, Infinity, NaN]) invalidEl(textEl('ir:t', { height: bad }), [E(VAL, '/elements/0/height', 'view:front')], `text height ${bad}`)
  invalidEl(textEl('ir:t', { height: '3' }), [E(TY, '/elements/0/height', 'view:front')], 'text height string')
  invalidEl(textEl('ir:t', { rotation: Infinity }), [E(VAL, '/elements/0/rotation', 'view:front')], 'text rotation Infinity')
  invalidEl(textEl('ir:t', { rotation: '0' }), [E(TY, '/elements/0/rotation', 'view:front')], 'text rotation string')
  invalidEl(textEl('ir:t', { rotation: null }), [E(TY, '/elements/0/rotation', 'view:front')], 'text rotation null')
  for (const bad of ['', '  ']) invalidEl(textEl('ir:t', { style: bad }), [E(VAL, '/elements/0/style', 'view:front')], `text style ${JSON.stringify(bad)}`)
  invalidEl(textEl('ir:t', { style: 5 }), [E(TY, '/elements/0/style', 'view:front')], 'text style type')
  invalidEl(textEl('ir:t', { style: null }), [E(TY, '/elements/0/style', 'view:front')], 'text style null')
  invalidEl(textEl('ir:t', { align: 'justify' }), [E(VAL, '/elements/0/align', 'view:front')], 'text align enum')
  invalidEl(textEl('ir:t', { align: 5 }), [E(TY, '/elements/0/align', 'view:front')], 'text align type')
  invalidEl(textEl('ir:t', { align: null }), [E(TY, '/elements/0/align', 'view:front')], 'text align null')
  strict(validateIR(doc(textEl('ir:t-long', { text: '长'.repeat(300) }))).ok, true, 'text length has no artificial cap')

  const mtextEl = (id, extra = {}) => el('mtext', id, { text: 'A', position: [0, 0], width: 10, ...extra })
  invalidEl((() => { const e = mtextEl('ir:m'); delete e.text; return e })(), [E(INC, '/elements/0/text', 'view:front')], 'mtext missing text')
  for (const bad of ['', ' \n\t ', 'a\u0000b', 'a\u000bb', 'a\u001fb']) invalidEl(mtextEl('ir:m', { text: bad }), [E(VAL, '/elements/0/text', 'view:front')], `mtext invalid ${JSON.stringify(bad)}`)
  invalidEl(mtextEl('ir:m', { text: 5 }), [E(TY, '/elements/0/text', 'view:front')], 'mtext text type')
  invalidEl((() => { const e = mtextEl('ir:m'); delete e.position; return e })(), [E(INC, '/elements/0/position', 'view:front')], 'mtext missing position')
  invalidEl((() => { const e = mtextEl('ir:m'); delete e.width; return e })(), [E(INC, '/elements/0/width', 'view:front')], 'mtext missing width')
  for (const bad of [0, -1, Infinity, NaN]) invalidEl(mtextEl('ir:m', { width: bad }), [E(VAL, '/elements/0/width', 'view:front')], `mtext width ${bad}`)
  invalidEl(mtextEl('ir:m', { width: '8' }), [E(TY, '/elements/0/width', 'view:front')], 'mtext width string')
  for (const bad of [0, -2, Infinity, NaN]) invalidEl(mtextEl('ir:m', { height: bad }), [E(VAL, '/elements/0/height', 'view:front')], `mtext height ${bad}`)
  invalidEl(mtextEl('ir:m', { height: '5' }), [E(TY, '/elements/0/height', 'view:front')], 'mtext height string')
  invalidEl(mtextEl('ir:m', { height: null }), [E(TY, '/elements/0/height', 'view:front')], 'mtext height null')
  invalidEl(mtextEl('ir:m', { rotation: Infinity }), [E(VAL, '/elements/0/rotation', 'view:front')], 'mtext rotation Infinity')
  invalidEl(mtextEl('ir:m', { rotation: '0' }), [E(TY, '/elements/0/rotation', 'view:front')], 'mtext rotation string')
  invalidEl(mtextEl('ir:m', { style: '' }), [E(VAL, '/elements/0/style', 'view:front')], 'mtext style empty')
  invalidEl(mtextEl('ir:m', { style: 5 }), [E(TY, '/elements/0/style', 'view:front')], 'mtext style type')
  invalidEl(mtextEl('ir:m', { style: null }), [E(TY, '/elements/0/style', 'view:front')], 'mtext style null')
})

report('hatch 反例：空边界/环<3 点/超 500 环/solid-pattern 冲突/pattern/scale/angle（objectId=owner）', () => {
  invalidEl((() => { const e = validHatch(); delete e.boundary; return e })(), [E(INC, '/elements/0/boundary', 'view:front')], 'boundary missing')
  invalidEl(validHatch({ boundary: {} }), [E(TY, '/elements/0/boundary', 'view:front')], 'boundary non-array')
  invalidEl(validHatch({ boundary: [] }), [E(VAL, '/elements/0/boundary', 'view:front')], 'boundary empty')
  invalidEl(validHatch({ boundary: [[[0, 0], [1, 0]]] }), [E(VAL, '/elements/0/boundary/0', 'view:front')], 'loop < 3 points')
  invalidEl(validHatch({ boundary: ['x'] }), [E(TY, '/elements/0/boundary/0', 'view:front')], 'loop non-array')
  invalidEl(validHatch({ boundary: [[[0, 0], [1, 0], [0, '1']]] }), [E(TY, '/elements/0/boundary/0/2/1', 'view:front')], 'loop point type')
  invalidEl(validHatch({ boundary: [[[0, 0], [1, 0], [0, NaN]]] }), [E(VAL, '/elements/0/boundary/0/2/1', 'view:front')], 'loop point NaN')
  invalidEl(validHatch({ boundary: [[[0, 0], [1, 0], 'x']] }), [E(TY, '/elements/0/boundary/0/2', 'view:front')], 'loop point non-array')
  const manyLoops = Array.from({ length: 501 }, () => [[0, 0], [1, 0], [0, 1]])
  invalidEl(validHatch({ boundary: manyLoops }), [E(VAL, '/elements/0/boundary', 'view:front')], '501 boundary loops -> exactly one quota/value error')
  const exactly500 = Array.from({ length: 500 }, () => [[0, 0], [1, 0], [0, 1]])
  {
    const d = doc(validHatch({ id: 'ir:h500', boundary: exactly500 }))
    const v = validateIR(d); assertResultShape(v); strict(v.ok, true, JSON.stringify(proj(v)).slice(0, 300))
    const r = convertToDrawPlan(d); checkPlan(r, d); strict(r.counts.cadDrawEntities, 501); strict(r.counts.drawBatches, 1)
  }
  invalidEl((() => { const e = validHatch(); delete e.pattern; return e })(), [E(INC, '/elements/0/pattern', 'view:front')], 'pattern missing')
  for (const bad of ['', '   ', 'ANSI\u000031']) invalidEl(validHatch({ pattern: bad }), [E(VAL, '/elements/0/pattern', 'view:front')], `pattern invalid ${JSON.stringify(bad)}`)
  invalidEl(validHatch({ pattern: 5 }), [E(TY, '/elements/0/pattern', 'view:front')], 'pattern type')
  invalidEl((() => { const e = validHatch(); delete e.solid; return e })(), [E(INC, '/elements/0/solid', 'view:front')], 'solid missing')
  invalidEl(validHatch({ solid: 'false' }), [E(TY, '/elements/0/solid', 'view:front')], 'solid non-boolean')
  invalidEl(validHatch({ pattern: 'SOLID', solid: false }), [E(VAL, '/elements/0/pattern', 'view:front')], 'solid=false with SOLID')
  invalidEl(validHatch({ pattern: 'solid', solid: false }), [E(VAL, '/elements/0/pattern', 'view:front')], 'solid=false with lowercase solid (AutoCAD pattern names are case-insensitive)')
  invalidEl(validHatch({ pattern: 'Solid', solid: false }), [E(VAL, '/elements/0/pattern', 'view:front')], 'solid=false with mixed-case Solid')
  invalidEl(validHatch({ pattern: ' solid ', solid: false }), [E(VAL, '/elements/0/pattern', 'view:front')], 'solid=false with trimmed solid (worker trims pattern)')
  invalidEl(validHatch({ pattern: 'ANSI31', solid: true }), [E(VAL, '/elements/0/pattern', 'view:front')], 'solid=true with non-SOLID')
  invalidEl(validHatch({ pattern: 'solid', solid: true }), [E(VAL, '/elements/0/pattern', 'view:front')], 'solid=true requires canonical uppercase SOLID')
  for (const bad of [0, -1, Infinity, NaN]) invalidEl(validHatch({ scale: bad }), [E(VAL, '/elements/0/scale', 'view:front')], `hatch scale ${bad}`)
  invalidEl(validHatch({ scale: '2' }), [E(TY, '/elements/0/scale', 'view:front')], 'hatch scale string')
  invalidEl((() => { const e = validHatch(); delete e.scale; return e })(), [E(INC, '/elements/0/scale', 'view:front')], 'hatch scale missing')
  invalidEl(validHatch({ angle: Infinity }), [E(VAL, '/elements/0/angle', 'view:front')], 'hatch angle Infinity')
  invalidEl(validHatch({ angle: NaN }), [E(VAL, '/elements/0/angle', 'view:front')], 'hatch angle NaN')
  invalidEl(validHatch({ angle: '0' }), [E(TY, '/elements/0/angle', 'view:front')], 'hatch angle string')
  invalidEl((() => { const e = validHatch(); delete e.angle; return e })(), [E(INC, '/elements/0/angle', 'view:front')], 'hatch angle missing')
  invalidEl(validHatch({ extra: 1 }), [E(UNK, '/elements/0/extra', 'view:front')], 'hatch unknown field')
})

report('dimension 反例：kind 分支字段缺失/FIELD_NOT_ALLOWED（含 null 仅报禁用）/未知字段/值域', () => {
  const dimEl = (kind, extra = {}) => el('dimension', 'ir:d', { kind, ...extra })
  const aligned = { p1: [0, 0], p2: [1, 1], textPosition: [0, 1] }
  const linear = { p1: [0, 0], p2: [1, 0], dimLinePoint: [0, 1] }
  const radial = { center: [0, 0], chordPoint: [1, 0] }
  const diametric = { chordPoint: [1, 0], farChordPoint: [-1, 0] }
  const angular = { vertex: [0, 0], p1: [1, 0], p2: [0, 1], textPosition: [1, 1] }
  const arc = { center: [0, 0], p1: [1, 0], p2: [0, 1], textPosition: [1, 1] }

  invalidEl((() => { const e = dimEl('aligned', aligned); delete e.kind; return e })(), [E(INC, '/elements/0/kind', 'view:front')], 'kind missing')
  invalidEl(dimEl('ordinal', aligned), [E(VAL, '/elements/0/kind', 'view:front')], 'kind unknown')
  invalidEl(dimEl(5, aligned), [E(TY, '/elements/0/kind', 'view:front')], 'kind non-string')
  expectInvalid(doc(createIRElement('dimension', { ...env('ir:d'), kind: null, p1: [0, 0] })), [E(INC, '/elements/0/kind', 'view:front')], 'kind null -> incomplete')
  invalidEl(dimEl('ordinal', { p1: [0, 0], center: [0, 0] }), [E(VAL, '/elements/0/kind', 'view:front')], 'invalid kind skips branch checks')
  invalidEl(el('dimension', 'ir:d', { p1: [0, 0], center: [0, 0] }), [E(INC, '/elements/0/kind', 'view:front')], 'missing kind skips branch checks')

  invalidEl((() => { const e = dimEl('aligned', aligned); delete e.p1; return e })(), [E(INC, '/elements/0/p1', 'view:front')], 'aligned missing p1')
  invalidEl(dimEl('aligned', { p1: [0, 0], p2: [1, 1] }), [E(INC, '/elements/0/textPosition', 'view:front')], 'aligned missing textPosition')
  for (const [field, value] of [['rotation', 15], ['rotation', null], ['dimLinePoint', [0, 0]], ['center', [0, 0]], ['chordPoint', [0, 0]], ['farChordPoint', [0, 0]], ['leaderLength', 1], ['vertex', [0, 0]]]) {
    invalidEl(dimEl('aligned', { ...aligned, [field]: value }), [E(FNA, `/elements/0/${field}`, 'view:front')], `aligned disallows ${field}`)
  }
  invalidEl(dimEl('aligned', { ...aligned, foo: 1 }), [E(UNK, '/elements/0/foo', 'view:front')], 'dimension unknown field')
  for (const bad of ['', '  ']) invalidEl(dimEl('aligned', { ...aligned, dimStyle: bad }), [E(VAL, '/elements/0/dimStyle', 'view:front')], `dimStyle ${JSON.stringify(bad)}`)
  invalidEl(dimEl('aligned', { ...aligned, dimStyle: 5 }), [E(TY, '/elements/0/dimStyle', 'view:front')], 'dimStyle type')
  invalidEl(dimEl('aligned', { ...aligned, dimStyle: null }), [E(TY, '/elements/0/dimStyle', 'view:front')], 'dimStyle null')

  invalidEl((() => { const e = dimEl('linear', linear); delete e.dimLinePoint; return e })(), [E(INC, '/elements/0/dimLinePoint', 'view:front')], 'linear missing dimLinePoint')
  invalidEl(dimEl('linear', { ...linear, textPosition: [0, 1] }), [E(FNA, '/elements/0/textPosition', 'view:front')], 'linear disallows textPosition')
  invalidEl(dimEl('linear', { ...linear, p1: [0, 0], p2: [1, 0], dimLinePoint: [0, 1], rotation: Infinity }), [E(VAL, '/elements/0/rotation', 'view:front')], 'linear rotation Infinity')
  invalidEl(dimEl('linear', { ...linear, rotation: '0' }), [E(TY, '/elements/0/rotation', 'view:front')], 'linear rotation string')
  invalidEl(dimEl('linear', { ...linear, rotation: null }), [E(TY, '/elements/0/rotation', 'view:front')], 'linear rotation null')
  invalidEl((() => { const e = dimEl('radial', radial); delete e.chordPoint; return e })(), [E(INC, '/elements/0/chordPoint', 'view:front')], 'radial missing chordPoint')
  invalidEl(dimEl('radial', { ...radial, p1: [0, 0] }), [E(FNA, '/elements/0/p1', 'view:front')], 'radial disallows p1')
  for (const bad of [-0.1, Infinity, NaN]) invalidEl(dimEl('radial', { ...radial, leaderLength: bad }), [E(VAL, '/elements/0/leaderLength', 'view:front')], `radial leaderLength ${bad}`)
  invalidEl(dimEl('radial', { ...radial, leaderLength: '1' }), [E(TY, '/elements/0/leaderLength', 'view:front')], 'radial leaderLength string')
  invalidEl(dimEl('radial', { ...radial, leaderLength: null }), [E(TY, '/elements/0/leaderLength', 'view:front')], 'radial leaderLength null')
  strict(validateIR(doc(dimEl('radial-zero', { ...radial, leaderLength: 0 }).type === 'dimension' ? dimEl('radial', { ...radial, leaderLength: 0 }) : dimEl('radial', radial))).ok, true, 'leaderLength 0 allowed')
  invalidEl((() => { const e = dimEl('diametric', diametric); delete e.farChordPoint; return e })(), [E(INC, '/elements/0/farChordPoint', 'view:front')], 'diametric missing farChordPoint')
  invalidEl(dimEl('diametric', { ...diametric, vertex: [0, 0] }), [E(FNA, '/elements/0/vertex', 'view:front')], 'diametric disallows vertex')
  invalidEl(dimEl('diametric', { ...diametric, leaderLength: -1 }), [E(VAL, '/elements/0/leaderLength', 'view:front')], 'diametric leaderLength negative')
  invalidEl((() => { const e = dimEl('angular', angular); delete e.vertex; return e })(), [E(INC, '/elements/0/vertex', 'view:front')], 'angular missing vertex')
  invalidEl(dimEl('angular', { ...angular, chordPoint: [0, 0] }), [E(FNA, '/elements/0/chordPoint', 'view:front')], 'angular disallows chordPoint')
  invalidEl((() => { const e = dimEl('arc', arc); delete e.p2; return e })(), [E(INC, '/elements/0/p2', 'view:front')], 'arc missing p2')
  invalidEl(dimEl('arc', { ...arc, rotation: 15 }), [E(FNA, '/elements/0/rotation', 'view:front')], 'arc disallows rotation')
  invalidEl(dimEl('aligned', { ...aligned, p1: '[0,0]' }), [E(TY, '/elements/0/p1', 'view:front')], 'dim point non-array')
  invalidEl(dimEl('aligned', { ...aligned, p1: [0] }), [E(TY, '/elements/0/p1', 'view:front')], 'dim point wrong length')
  invalidEl(dimEl('aligned', { ...aligned, p1: [0, NaN] }), [E(VAL, '/elements/0/p1/1', 'view:front')], 'dim point NaN')
})

report('symbol 反例：未知 kind → UNSUPPORTED_IR_ELEMENT @ kind（objectId=owner）/label/height/未知字段', () => {
  const symEl = (extra = {}) => el('symbol', 'ir:s', { kind: 'datum', label: 'A', height: 3, ...extra })
  invalidEl((() => { const e = symEl(); delete e.kind; return e })(), [E(INC, '/elements/0/kind', 'view:front')], 'symbol kind missing')
  invalidEl(symEl({ kind: 'weld' }), [E(UNSUP_ELEM, '/elements/0/kind', 'view:front')], 'unsupported symbol kind')
  invalidEl(symEl({ kind: 5 }), [E(TY, '/elements/0/kind', 'view:front')], 'symbol kind type')
  invalidEl(createIRElement('symbol', env('ir:s', { kind: 'weld' })), [E(UNSUP_ELEM, '/elements/0/kind', 'view:front')], 'unsupported symbol kind skips label/height checks')
  invalidEl((() => { const e = symEl(); delete e.label; return e })(), [E(INC, '/elements/0/label', 'view:front')], 'label missing')
  for (const bad of ['', '   ', 'A\nB', 'A\tB', 'A\u0000B']) invalidEl(symEl({ label: bad }), [E(VAL, '/elements/0/label', 'view:front')], `label invalid ${JSON.stringify(bad)}`)
  invalidEl(symEl({ label: 'A'.repeat(257) }), [E(VAL, '/elements/0/label', 'view:front')], 'label 257 chars')
  strict(validateIR(doc(symEl({ label: 'A'.repeat(256) }))).ok, true, 'label 256 chars allowed')
  invalidEl(symEl({ label: 5 }), [E(TY, '/elements/0/label', 'view:front')], 'label type')
  expectInvalid(doc(createIRElement('symbol', { ...env('ir:s'), kind: 'datum', label: null, height: 3 })), [E(INC, '/elements/0/label', 'view:front')], 'label null -> incomplete')
  invalidEl((() => { const e = symEl(); delete e.height; return e })(), [E(INC, '/elements/0/height', 'view:front')], 'height missing')
  for (const bad of [0, -1, Infinity, NaN]) invalidEl(symEl({ height: bad }), [E(VAL, '/elements/0/height', 'view:front')], `symbol height ${bad}`)
  invalidEl(symEl({ height: '3' }), [E(TY, '/elements/0/height', 'view:front')], 'symbol height type')
  invalidEl(symEl({ extra: 1 }), [E(UNK, '/elements/0/extra', 'view:front')], 'symbol unknown field')
})

report('table 反例：columns/rows/单元格/rowHeight/columnWidths/style 的缺失/类型/长度/非有限/值域', () => {
  const tEl = (extra = {}) => modelTable(extra)
  invalidEl((() => { const e = tEl(); delete e.columns; return e })(), [E(INC, '/elements/0/columns', 'view:front')], 'columns missing')
  invalidEl(tEl({ columns: [] }), [E(VAL, '/elements/0/columns', 'view:front')], 'columns empty')
  invalidEl(tEl({ columns: {} }), [E(TY, '/elements/0/columns', 'view:front')], 'columns non-array')
  invalidEl(tEl({ columns: Array.from({ length: 257 }, (_, i) => `c${i}`), rows: [], columnWidths: Array.from({ length: 257 }, () => 1) }), [E(VAL, '/elements/0/columns', 'view:front')], 'columns > 256')
  invalidEl(tEl({ columns: [5], rows: [[1]], columnWidths: [30] }), [E(TY, '/elements/0/columns/0', 'view:front')], 'column item non-string')
  for (const bad of ['', '   ']) invalidEl(tEl({ columns: ['参数', bad] }), [E(VAL, '/elements/0/columns/1', 'view:front')], `column item ${JSON.stringify(bad)}`)
  invalidEl((() => { const e = tEl(); delete e.rows; return e })(), [E(INC, '/elements/0/rows', 'view:front')], 'rows missing')
  invalidEl(tEl({ rows: {} }), [E(TY, '/elements/0/rows', 'view:front')], 'rows non-array')
  invalidEl(tEl({ rows: [5] }), [E(TY, '/elements/0/rows/0', 'view:front')], 'row non-array')
  invalidEl(tEl({ rows: [['x']] }), [E(VAL, '/elements/0/rows/0', 'view:front')], 'row length mismatch')
  invalidEl(tEl({ rows: [['x', {}]] }), [E(TY, '/elements/0/rows/0/1', 'view:front')], 'cell object')
  invalidEl(tEl({ rows: [['x', null]] }), [E(TY, '/elements/0/rows/0/1', 'view:front')], 'cell null')
  invalidEl(tEl({ rows: [['x', true]] }), [E(TY, '/elements/0/rows/0/1', 'view:front')], 'cell boolean')
  invalidEl(tEl({ rows: [['x', NaN]] }), [E(VAL, '/elements/0/rows/0/1', 'view:front')], 'cell NaN')
  invalidEl(tEl({ rows: [['x', Infinity]] }), [E(VAL, '/elements/0/rows/0/1', 'view:front')], 'cell Infinity')
  strict(validateIR(doc(tEl({ rows: [['x', '']], columns: ['A', 'B'] }))).ok, true, 'IR table cell empty string allowed')
  strict(validateIR(doc(tEl({ rows: [['x', '   ']], columns: ['A', 'B'] }))).ok, true, 'IR table cell whitespace string allowed (raw content kept)')
  strict(validateIR(doc(tEl({ rows: [] }))).ok, true, 'IR table rows [] allowed')
  invalidEl((() => { const e = tEl(); delete e.rowHeight; return e })(), [E(INC, '/elements/0/rowHeight', 'view:front')], 'rowHeight missing')
  for (const bad of [0, -2, Infinity, NaN]) invalidEl(tEl({ rowHeight: bad }), [E(VAL, '/elements/0/rowHeight', 'view:front')], `rowHeight ${bad}`)
  invalidEl(tEl({ rowHeight: '8' }), [E(TY, '/elements/0/rowHeight', 'view:front')], 'rowHeight string')
  invalidEl((() => { const e = tEl(); delete e.columnWidths; return e })(), [E(INC, '/elements/0/columnWidths', 'view:front')], 'columnWidths missing')
  invalidEl(tEl({ columnWidths: 'x' }), [E(TY, '/elements/0/columnWidths', 'view:front')], 'columnWidths non-array')
  invalidEl(tEl({ columnWidths: [10] }), [E(VAL, '/elements/0/columnWidths', 'view:front')], 'columnWidths length mismatch')
  invalidEl(tEl({ columnWidths: [10, 0] }), [E(VAL, '/elements/0/columnWidths/1', 'view:front')], 'columnWidths zero')
  invalidEl(tEl({ columnWidths: [10, -1] }), [E(VAL, '/elements/0/columnWidths/1', 'view:front')], 'columnWidths negative')
  invalidEl(tEl({ columnWidths: [10, '20'] }), [E(TY, '/elements/0/columnWidths/1', 'view:front')], 'columnWidths item type')
  invalidEl(tEl({ columnWidths: [10, NaN] }), [E(VAL, '/elements/0/columnWidths/1', 'view:front')], 'columnWidths NaN')
  invalidEl(tEl({ columnWidths: [10, Infinity] }), [E(VAL, '/elements/0/columnWidths/1', 'view:front')], 'columnWidths Infinity')
  for (const bad of ['', '  ']) invalidEl(tEl({ style: bad }), [E(VAL, '/elements/0/style', 'view:front')], `table style ${JSON.stringify(bad)}`)
  invalidEl(tEl({ style: 5 }), [E(TY, '/elements/0/style', 'view:front')], 'table style type')
  invalidEl(tEl({ style: null }), [E(TY, '/elements/0/style', 'view:front')], 'table style null')
  invalidEl(tEl({ extra: 1 }), [E(UNK, '/elements/0/extra', 'view:front')], 'table unknown field')
  // columns 缺失时不再追加 columnWidths 长度错（避免级联噪声）
  invalidEl((() => { const e = tEl(); delete e.columns; return e })(), [E(INC, '/elements/0/columns', 'view:front')], 'missing columns does not cascade')
})

report('未知字段（含元素自有 __proto__）/封闭性：UNKNOWN_FIELD 带 owner objectId、无原型污染', () => {
  invalidEl(lineEl('ir:u', { extra: 1 }), [E(UNK, '/elements/0/extra', 'view:front')], 'line extra')
  invalidEl(lineEl('ir:u', { style: 'GB' }), [E(UNK, '/elements/0/style', 'view:front')], 'style not allowed on line')
  invalidEl(circleEl('ir:u', { closed: true }), [E(UNK, '/elements/0/closed', 'view:front')], 'closed not allowed on circle')
  invalidEl(el('text', 'ir:u', { text: 'A', position: [0, 0], height: 3, width: 10 }), [E(UNK, '/elements/0/width', 'view:front')], 'width not allowed on text')
  const protoEl = lineEl('ir:proto', {})
  Object.defineProperty(protoEl, '__proto__', { value: { polluted: true }, enumerable: true, writable: true, configurable: true })
  const r = validateIR(doc(protoEl))
  assertResultShape(r)
  eq(proj(r), [E(UNK, '/elements/0/__proto__', 'view:front')], 'element own __proto__ is UNKNOWN_FIELD with objectId')
  strict(({}).polluted, undefined, 'no prototype pollution')
  ok(Object.hasOwn(protoEl, '__proto__'), 'own __proto__ still present')
  strict(Object.getPrototypeOf(protoEl), Object.prototype, 'element prototype unchanged')
})

report('错误全量/排序/去重/五字段：一个元素 9 条错误精确投影；数值路径段按数值排序', () => {
  const bad = { id: 'ir:full-err', type: 'line', owner: 'view:front', transform: null, layout: '', layer: '', linetype: '', lineweight: 1, color: 999, start: [0], end: [NaN, 0], extra: true }
  const r = validateIR(doc(bad))
  assertResultShape(r)
  const expected = [
    E(VAL, '/elements/0/color', 'view:front'),
    E(VAL, '/elements/0/end/0', 'view:front'),
    E(UNK, '/elements/0/extra', 'view:front'),
    E(VAL, '/elements/0/layer', 'view:front'),
    E(VAL, '/elements/0/layout', 'view:front'),
    E(VAL, '/elements/0/linetype', 'view:front'),
    E(VAL, '/elements/0/lineweight', 'view:front'),
    E(TY, '/elements/0/start', 'view:front'),
    E(INC, '/elements/0/transform', 'view:front'),
  ]
  eq(proj(r), expected, '9 errors, full, sorted')
  strict(r.errorCount, 9); strict(r.errors.length, 9)
  for (const err of r.errors) {
    strict(err.objectId, 'view:front')
    ok(err.message.startsWith(`[${err.code}] `)); ok(err.hint.length > 0)
  }

  const lines = Array.from({ length: 11 }, (_, i) => lineEl(`ir:ord-${String(i).padStart(2, '0')}`))
  lines[2].color = -1; lines[10].color = -1
  const r2 = validateIR(doc(...lines))
  assertResultShape(r2)
  eq(proj(r2), [E(VAL, '/elements/2/color', 'view:front'), E(VAL, '/elements/10/color', 'view:front')], 'numeric pointer segments sorted numerically (2 before 10)')
  strict(r2.errorCount, 2)
  // 五字段：无 objectId 的项不能出现 objectId 键
  for (const error of r2.errors) strict(Object.keys(error).sort().join(','), 'code,hint,message,objectId,path')
})

report('失败关闭：校验失败时 convert/serializeIR 原样返回全量错误且无 plan/counts/json；serializeDrawPlan 非对象/非 JSON 安全失败', () => {
  const bad = doc(circleEl('ir:bad', { radius: 0 }))
  const v = validateIR(bad); assertResultShape(v)
  eq(proj(v), [E(VAL, '/elements/0/radius', 'view:front')])
  const c = convertToDrawPlan(bad)
  eq(c, v, 'convert returns validate errors unchanged')
  eq(Object.keys(c).sort(), ['errorCount', 'errors', 'ok'])
  ok(!Object.hasOwn(c, 'plan') && !Object.hasOwn(c, 'counts'))
  const s = serializeIR(bad)
  eq(s, v, 'serializeIR returns validate errors unchanged')
  ok(!Object.hasOwn(s, 'json') && !Object.hasOwn(s, 'byteLength'))

  for (const notObj of [null, undefined, 42, 'x', true, []]) {
    const r = serializeDrawPlan(notObj)
    assertResultShape(r)
    strict(r.ok, false); strict(r.errorCount, 1); eq(proj(r), [E(TY, '')], `serializeDrawPlan non-object ${String(notObj)}`)
    ok(!Object.hasOwn(r, 'json')); eq(Object.keys(r).sort(), ['errorCount', 'errors', 'ok'])
    eq(Object.keys(r.errors[0]).sort(), ['code', 'hint', 'message', 'path'])
  }
  for (const weird of [{ a: undefined }, { a: () => 1 }, { a: 1n }, { a: Symbol('x') }]) {
    const r = serializeDrawPlan(weird)
    assertResultShape(r)
    strict(r.ok, false); strict(r.errorCount, 1); eq(proj(r), [E(TY, '')], 'unserializable plan fails closed')
    ok(!Object.hasOwn(r, 'json'))
  }
  const good = convertToDrawPlan(buildDeterminismDoc())
  strict(good.ok, true)
  const sp = serializeDrawPlan(good.plan); ok(sp.ok)
  const roundTripped = JSON.parse(sp.json)
  const sp2 = serializeDrawPlan(roundTripped)
  ok(sp2.ok); strict(sp2.json, sp.json, 'draw-plan JSON round-trip deterministic')
  eq(Object.keys(sp).sort(), ['byteLength', 'json', 'ok'])
})

report('AUD-09-01：validate-ok 的 IR 含自有 undefined 可选字段 → convert/serializeIR 单条 INVALID_FIELD_TYPE @ "" 失败关闭（不抛）', () => {
  const cases = [
    ['text', 'ir:undef-text-style', { text: 'x', position: [0, 0], height: 2 }, 'style'],
    ['text', 'ir:undef-text-rotation', { text: 'x', position: [0, 0], height: 2 }, 'rotation'],
    ['text', 'ir:undef-text-align', { text: 'x', position: [0, 0], height: 2 }, 'align'],
    ['mtext', 'ir:undef-mtext-height', { text: 'x', position: [0, 0], width: 10 }, 'height'],
    ['mtext', 'ir:undef-mtext-style', { text: 'x', position: [0, 0], width: 10 }, 'style'],
    ['table', 'ir:undef-table-style', { columns: ['A'], rows: [['x']], rowHeight: 8, columnWidths: [10], linetype: 'ByLayer', lineweight: -1, color: 256 }, 'style'],
    ['polyline', 'ir:undef-poly-width', { points: [[0, 0], [1, 1]], closed: false }, 'width'],
    ['dimension', 'ir:undef-dim-style', { kind: 'aligned', p1: [0, 0], p2: [1, 1], textPosition: [0, 1] }, 'dimStyle'],
    ['dimension', 'ir:undef-dim-rotation', { kind: 'linear', p1: [0, 0], p2: [1, 0], dimLinePoint: [0, 1] }, 'rotation'],
    ['dimension', 'ir:undef-dim-leader', { kind: 'radial', center: [0, 0], chordPoint: [1, 0] }, 'leaderLength'],
  ]
  for (const [type, id, fields, key] of cases) {
    const e = el(type, id, fields)
    e[key] = undefined
    ok(Object.hasOwn(e, key), `${type}.${key}=undefined must be an own property`)
    const d = doc(e)
    const v = validateIR(d); assertResultShape(v)
    strict(v.ok, true, `${type}.${key}=undefined stays valid IR: ${JSON.stringify(proj(v))}`)
    strict(v.errorCount, 0)

    let c = null
    try { c = convertToDrawPlan(d) } catch (error) { throw new Error(`convertToDrawPlan threw for ${type}.${key}=undefined: ${error && error.message}`) }
    assertResultShape(c)
    strict(c.ok, false, `${type}.${key}=undefined convert fails closed`)
    strict(c.errorCount, 1); strict(c.errors.length, 1)
    eq(proj(c), [E(TY, '')], `convert ${type}.${key}=undefined -> INVALID_FIELD_TYPE @ ""`)
    eq(Object.keys(c).sort(), ['errorCount', 'errors', 'ok'], 'convert non-JSON failure has no plan/counts/batches')
    ok(!Object.hasOwn(c, 'plan') && !Object.hasOwn(c, 'counts') && !Object.hasOwn(c, 'batches'))
    eq(Object.keys(c.errors[0]).sort(), ['code', 'hint', 'message', 'path'])
    ok(c.errors[0].message.startsWith('[INVALID_FIELD_TYPE] ')); ok(c.errors[0].hint.length > 0)

    let s = null
    try { s = serializeIR(d) } catch (error) { throw new Error(`serializeIR threw for ${type}.${key}=undefined: ${error && error.message}`) }
    assertResultShape(s)
    strict(s.ok, false); strict(s.errorCount, 1)
    eq(proj(s), [E(TY, '')], `serializeIR ${type}.${key}=undefined -> same structured failure`)
    eq(Object.keys(s).sort(), ['errorCount', 'errors', 'ok'])
    ok(!Object.hasOwn(s, 'json') && !Object.hasOwn(s, 'byteLength'))
    eq(s.errors[0].code, c.errors[0].code, 'convert/serializeIR share the same failure code'); eq(s.errors[0].path, c.errors[0].path)
    ok(Object.hasOwn(e, key) && e[key] === undefined, 'input own undefined preserved')
    strict(validateIR(d).ok, true, 'input still validates ok after convert/serialize attempts')
  }
  // 多元素：一个可选 undefined + 其它合法元素 → 整份 convert 仍单条 TY @ ""（无部分 plan/counts/batches）
  const mixed = doc(lineEl('ir:undef-mixed-line'), el('text', 'ir:undef-mixed-text', { text: 'x', position: [0, 0], height: 2, style: undefined }))
  strict(validateIR(mixed).ok, true, 'mixed doc with optional undefined still validates')
  assertConvertFailure(convertToDrawPlan(mixed), [E(TY, '')], 'mixed doc with optional undefined')
  // 对照：同字段给合法值 → validate ok 且 convert ok
  const control = doc(el('text', 'ir:undef-control', { text: 'x', position: [0, 0], height: 2, style: 'GB', rotation: 0, align: 'left' }))
  strict(validateIR(control).ok, true)
  const controlPlan = convertToDrawPlan(control); ok(controlPlan.ok); checkPlan(controlPlan, control)
})

report('AUD-09-03：合法有限数经 transform 溢出 → convert 每条溢出元素 1 条 INVALID_FIELD_VALUE @ /elements/<i>（objectId=owner），无 plan/counts/batches', () => {
  const onlyFinite = (value) => {
    if (typeof value === 'number') return Number.isFinite(value)
    if (Array.isArray(value)) return value.every(onlyFinite)
    if (value !== null && typeof value === 'object') return Object.keys(value).every((key) => onlyFinite(value[key]))
    return true
  }

  // 被审计复现的最小例：radius × scale = Infinity；IR 校验仍 ok（输入均为有限数）
  const circle = el('circle', 'ir:ovf-circle', { owner: 'view:front', center: [0, 0], radius: 1e200, transform: { translate: [0, 0], rotationDeg: 0, scale: 1e308 } })
  const dCircle = doc(circle)
  const vCircle = validateIR(dCircle); assertResultShape(vCircle)
  strict(vCircle.ok, true, 'overflowing-but-finite circle is valid IR'); strict(vCircle.errorCount, 0)
  const cCircle = convertToDrawPlan(dCircle)
  assertConvertFailure(cCircle, [E(VAL, '/elements/0', 'view:front')], 'circle radius×scale overflow')
  strict(cCircle.errorCount, 1); strict(cCircle.errors.length, 1)
  eq(Object.keys(cCircle.errors[0]).sort(), ['code', 'hint', 'message', 'objectId', 'path'])
  ok(cCircle.errors[0].message.startsWith('[INVALID_FIELD_VALUE] ')); ok(cCircle.errors[0].hint.length > 0)
  const sCircle = serializeIR(dCircle); ok(sCircle.ok, 'finite IR itself still serializes; overflow exists only in transformed output')

  // 其它产出数值面：translate + scale·R·p（position）、height/width×scale、hatch angle+rotationDeg、hatch scale×transform.scale、leaderLength×scale
  const overflowing = [
    ['text', 'ir:ovf-text-pos', 'part:plate-01', { text: 'x', position: [1e308, 0], height: 1, transform: { translate: [1e308, 0], rotationDeg: 0, scale: 1 } }],
    ['text', 'ir:ovf-text-height', 'inst:gear-01', { text: 'x', position: [0, 0], height: 1e308, transform: { translate: [0, 0], rotationDeg: 0, scale: 1e308 } }],
    ['mtext', 'ir:ovf-mtext-width', 'view:front', { text: 'x', position: [0, 0], width: 1e308, transform: { translate: [0, 0], rotationDeg: 0, scale: 1e308 } }],
    ['hatch', 'ir:ovf-hatch-angle', 'sheet:frame', { layer: 'H', linetype: 'ByLayer', lineweight: -1, color: 1, boundary: [[[0, 0], [1, 0], [0, 1]]], pattern: 'ANSI31', solid: false, scale: 1, angle: 1e308, transform: { translate: [0, 0], rotationDeg: 1e308, scale: 1 } }],
    ['hatch', 'ir:ovf-hatch-scale', 'sheet:frame', { layer: 'H', linetype: 'ByLayer', lineweight: -1, color: 1, boundary: [[[0, 0], [1, 0], [0, 1]]], pattern: 'ANSI31', solid: false, scale: 1e200, angle: 0, transform: { translate: [0, 0], rotationDeg: 0, scale: 1e308 } }],
    ['dimension', 'ir:ovf-dim-leader', 'view:front', { kind: 'radial', center: [0, 0], chordPoint: [1, 0], leaderLength: 1e200, transform: { translate: [0, 0], rotationDeg: 0, scale: 1e308 } }],
    ['text', 'ir:ovf-text-rotation', 'view:front', { text: 'x', position: [0, 0], height: 1, rotation: 1e308, transform: { translate: [0, 0], rotationDeg: 1e308, scale: 1 } }],
    ['dimension', 'ir:ovf-dim-rotation', 'inst:gear-01', { kind: 'linear', p1: [0, 0], p2: [1, 0], dimLinePoint: [0, 1], rotation: 1e308, transform: { translate: [0, 0], rotationDeg: 1e308, scale: 1 } }],
    ['arc', 'ir:ovf-arc-angle', 'part:plate-01', { center: [0, 0], radius: 1, startAngle: 1e308, endAngle: 0, angleUnit: 'deg', transform: { translate: [0, 0], rotationDeg: 1e308, scale: 1 } }],
  ]
  for (const [type, id, owner, fields] of overflowing) {
    const d = doc(el(type, id, { owner, ...fields }))
    const v = validateIR(d); assertResultShape(v); strict(v.ok, true, `${type} ${id} finite input is valid IR: ${JSON.stringify(proj(v)).slice(0, 200)}`)
    const c = convertToDrawPlan(d)
    assertConvertFailure(c, [E(VAL, '/elements/0', owner)], `${type} ${id} output overflow`)
  }

  // 混合：0/1/3 溢出、2 合法 → 只对溢出元素各 1 条，全量收集并按指针排序（不产出部分 plan）
  const mixed = doc(
    el('circle', 'ir:ovf-m0', { owner: 'view:front', center: [0, 0], radius: 1e200, transform: { translate: [0, 0], rotationDeg: 0, scale: 1e308 } }),
    el('line', 'ir:ovf-m1', { owner: 'part:plate-01', start: [1e308, 0], end: [0, 0], transform: { translate: [1e308, 0], rotationDeg: 0, scale: 1 } }),
    lineEl('ir:ovf-ok', { owner: 'view:ok' }),
    el('text', 'ir:ovf-m3', { owner: 'sheet:frame', text: 'x', position: [1e308, 0], height: 1, transform: { translate: [1e308, 0], rotationDeg: 0, scale: 1 } }),
  )
  const mv = validateIR(mixed); assertResultShape(mv); strict(mv.ok, true, 'mixed overflow doc is valid IR')
  const mc = convertToDrawPlan(mixed)
  assertConvertFailure(mc, [
    E(VAL, '/elements/0', 'view:front'),
    E(VAL, '/elements/1', 'part:plate-01'),
    E(VAL, '/elements/3', 'sheet:frame'),
  ], 'collect all overflowing elements and sort by pointer')
  strict(mc.errorCount, 3)

  // 对照：不会溢出的数值 → convert ok，plan 的全部数值有限，可序列化并被 JSON.parse
  const control = doc(el('circle', 'ir:ovf-control', { center: [0, 0], radius: 1e200, transform: { translate: [0, 0], rotationDeg: 0, scale: 1e-10 } }))
  strict(validateIR(control).ok, true)
  const controlPlan = convertToDrawPlan(control); checkPlan(controlPlan, control)
  ok(onlyFinite(controlPlan.plan), 'control plan contains only finite numbers')
  const controlSer = serializeDrawPlan(controlPlan.plan); ok(controlSer.ok)
  ok(onlyFinite(JSON.parse(controlSer.json)), 'parseable control plan JSON keeps only finite numbers')
})

report('AUD-09-03：serializeDrawPlan 非有限数防御扫描：Infinity/NaN（任意嵌套）→ 单条 INVALID_FIELD_VALUE @ ""、无 json；-0 合法；非 JSON 值仍 INVALID_FIELD_TYPE @ ""', () => {
  const good = convertToDrawPlan(doc(lineEl('ir:nf-line', { start: [0, 0], end: [1, 0] })))
  strict(good.ok, true)
  const basePlan = good.plan
  const withInfinity = clone(basePlan); withInfinity.entities[0].native = Infinity
  const withNaN = clone(basePlan); withNaN.batches[0].steps[0].args.entities[0].start[0] = NaN
  const withNegInfinity = clone(basePlan); withNegInfinity.mapping[0].custom = { nested: [[-Infinity]] }
  const withNaNArray = clone(basePlan); withNaNArray.entities[0].pad = [1, NaN, 2]
  for (const [label, badPlan] of [
    ['Infinity at entities[0].native', withInfinity],
    ['NaN at nested raw start[0]', withNaN],
    ['-Infinity deep in nested object/array', withNegInfinity],
    ['NaN in an array element', withNaNArray],
  ]) {
    let r = null
    try { r = serializeDrawPlan(badPlan) } catch (error) { throw new Error(`serializeDrawPlan threw for ${label}: ${error && error.message}`) }
    assertResultShape(r)
    strict(r.ok, false, label); strict(r.errorCount, 1); strict(r.errors.length, 1)
    eq(proj(r), [E(VAL, '')], `${label}: INVALID_FIELD_VALUE @ ""`)
    eq(Object.keys(r).sort(), ['errorCount', 'errors', 'ok'])
    ok(!Object.hasOwn(r, 'json') && !Object.hasOwn(r, 'byteLength'), 'no json/byteLength on non-finite failure')
    eq(Object.keys(r.errors[0]).sort(), ['code', 'hint', 'message', 'path'])
    ok(r.errors[0].message.startsWith('[INVALID_FIELD_VALUE] ')); ok(r.errors[0].hint.length > 0)
  }
  // 带环的对象含 Infinity：扫描用 WeakSet 防环，仍正常失败（不抛）
  const cyclicInfinity = { x: Infinity }; cyclicInfinity.self = cyclicInfinity
  let cr = null
  try { cr = serializeDrawPlan(cyclicInfinity) } catch (error) { throw new Error(`serializeDrawPlan threw on cyclic non-finite object: ${error && error.message}`) }
  assertResultShape(cr); strict(cr.ok, false); strict(cr.errorCount, 1); eq(proj(cr), [E(VAL, '')]); ok(!Object.hasOwn(cr, 'json'))
  // 超深嵌套数组中的 Infinity：迭代扫描（显式栈）不栈溢出，仍单条 INVALID_FIELD_VALUE @ ""
  let deepInfinity = Infinity
  for (let i = 0; i < 20000; i += 1) deepInfinity = [deepInfinity]
  let deepRes = null
  try { deepRes = serializeDrawPlan({ deep: deepInfinity }) } catch (error) { throw new Error(`serializeDrawPlan threw on deeply nested non-finite array: ${error && error.message}`) }
  assertResultShape(deepRes); strict(deepRes.ok, false); strict(deepRes.errorCount, 1); eq(proj(deepRes), [E(VAL, '')]); ok(!Object.hasOwn(deepRes, 'json'))

  // -0 仍合法（规范化为 0），json 可 JSON.parse
  const minusZero = serializeDrawPlan({ a: -0, nested: { b: [-0, 1.5] } })
  ok(minusZero.ok, 'minus zero stays valid'); strict(minusZero.json, '{"a":0,"nested":{"b":[0,1.5]}}')
  strict(minusZero.byteLength, Buffer.byteLength(minusZero.json, 'utf8'))
  JSON.parse(minusZero.json)

  // 非 JSON 值（undefined/function/Symbol/BigInt）仍维持 INVALID_FIELD_TYPE @ ""
  for (const weird of [{ a: undefined }, { a: () => 1 }, { a: 1n }, { a: Symbol('x') }]) {
    const r = serializeDrawPlan(weird); assertResultShape(r)
    strict(r.ok, false); strict(r.errorCount, 1); eq(proj(r), [E(TY, '')], 'non-JSON value stays INVALID_FIELD_TYPE @ ""')
    ok(!Object.hasOwn(r, 'json'))
  }
  // 既有正常 plan 与确定性子例：ok:true 的 json 必可 JSON.parse，且字节数与 UTF-8 一致
  for (const s of [serializeDrawPlan(basePlan), serializeDrawPlan(convertToDrawPlan(buildDeterminismDoc()).plan)]) {
    ok(s.ok, 'valid plan serializes'); strict(s.byteLength, Buffer.byteLength(s.json, 'utf8'))
    const parsed = JSON.parse(s.json); ok(parsed !== null && typeof parsed === 'object')
  }
})

report('规范 JSON 确定性：键序 UTF-16 升序/紧凑/-0→0/中文按 UTF-8 计字节/重复与独立子进程字节一致', () => {
  const d = doc(
    lineEl('ir:canon-line', { start: [-0, 1.5], end: [2, -3] }),
    el('text', 'ir:canon-text', { text: '中文 A', position: [0, 0], height: 2.5, rotation: 0, style: 'GB', align: 'left' }),
  )
  const s = serializeIR(d); ok(s.ok)
  strict(s.byteLength, Buffer.byteLength(s.json, 'utf8'))
  ok(s.byteLength > s.json.length, 'UTF-8 byteLength accounts for Chinese characters')
  strict(s.json, JSON.stringify(JSON.parse(s.json)), 'compact canonical JSON (no extra whitespace)')
  ok(!s.json.includes('\n') && !s.json.includes('\r'))
  const parsed = JSON.parse(s.json)
  eq(parsed, JSON.parse(JSON.stringify(d)), 'round-trip equals JSON image of the IR (-0 canonicalized to 0)')
  eq(Object.keys(parsed), ['annotations', 'elements', 'schema', 'specVersion', 'units'], 'root keys sorted by UTF-16 code units')
  eq(Object.keys(parsed.elements[0]), ['color', 'end', 'id', 'layer', 'layout', 'linetype', 'lineweight', 'owner', 'start', 'transform', 'type'], 'element keys sorted')
  eq(Object.keys(parsed.elements[0].transform), ['rotationDeg', 'scale', 'translate'])
  ok(s.json.includes('"start":[0,1.5]'), '-0 canonicalized to 0')
  strict(serializeIR(d).json, s.json, 'repeat serializeIR bytes identical')
  strict(serializeIR(clone(d)).json, s.json, 'JSON-round-tripped input yields identical bytes')

  const c1 = convertToDrawPlan(d); const c2 = convertToDrawPlan(d)
  checkPlan(c1, d); eq(c1, c2, 'repeat convert deep-equal')
  const p1 = serializeDrawPlan(c1.plan); const p2 = serializeDrawPlan(c2.plan)
  ok(p1.ok && p2.ok); strict(p1.json, p2.json, 'repeat serializeDrawPlan bytes identical')
  strict(p1.byteLength, Buffer.byteLength(p1.json, 'utf8'))
  eq(JSON.parse(p1.json), c1.plan)
  eq(Object.keys(JSON.parse(p1.json)), ['batches', 'counts', 'entities', 'mapping', 'schema', 'specVersion', 'units'], 'plan root keys sorted')
  strict(p1.json, JSON.stringify(JSON.parse(p1.json)))

  // 独立子进程两次：同一输入产出相同 IR / draw-plan 字节摘要，并与父进程一致。
  const self = fileURLToPath(import.meta.url)
  const runChild = () => spawnSync(process.execPath, [self, '--determinism-child'], { encoding: 'utf8', timeout: 120000, windowsHide: true })
  const childA = runChild(); const childB = runChild()
  strict(childA.status, 0, `determinism child A exit (stderr: ${childA.stderr})`)
  strict(childB.status, 0, `determinism child B exit (stderr: ${childB.stderr})`)
  const a = JSON.parse(childA.stdout); const b = JSON.parse(childB.stdout)
  eq(a, b, 'two independent child processes produce identical digests')
  strict(a.validate.ok, true); strict(a.convert.ok, true)
  eq(a.ir.ok, true); eq(a.plan.ok, true)
  const parentDoc = buildDeterminismDoc()
  const parentV = validateIR(parentDoc); strict(parentV.ok, true, JSON.stringify(proj(parentV)))
  const parentC = convertToDrawPlan(parentDoc); checkPlan(parentC, parentDoc)
  const parentIr = serializeIR(parentDoc); const parentPlan = serializeDrawPlan(parentC.plan)
  const sha = (text) => createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex')
  strict(a.ir.sha256, sha(parentIr.json), 'child IR sha256 === parent')
  strict(a.ir.byteLength, parentIr.byteLength)
  strict(a.plan.sha256, sha(parentPlan.json), 'child draw-plan sha256 === parent')
  strict(a.plan.byteLength, parentPlan.byteLength)
  eq(a.convert.counts, parentC.counts)
  eq(parentC.counts, { irElements: 10, cadDrawEntities: 13, drawBatches: 1 })
})

/* =========================================================================================
 * 6. 冻结边界：N-IR-02 / N-IR-04 / N-IR-05 / BND-08 / 跨批多实体
 * ======================================================================================= */
const roundMs = (v) => Math.round(v * 100) / 100
const timingStats = (samples) => {
  const sorted = [...samples].sort((a, b) => a - b)
  const at = (p) => sorted[Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * p))]
  return { p50: roundMs(at(0.5)), p95: roundMs(at(0.95)), max: roundMs(sorted[sorted.length - 1]), avg: roundMs(samples.reduce((a, b) => a + b, 0) / samples.length), samples: samples.map(roundMs) }
}

report('N-IR-02 / 元素配额：5,001 个合法元素只报 1 条 INVALID_FIELD_VALUE @ /elements、无 objectId、不继续元素检查；5,000 合法', () => {
  const pts = [[0, 0], [10, 0], [10, 10], [0, 10]]
  const els = Array.from({ length: 5001 }, (_, i) => el('polyline', `ir:np${String(i).padStart(5, '0')}`, { owner: 'view:e1-front', points: pts, closed: false }))
  const d = createIR(els)
  const r = validateIR(d)
  assertResultShape(r)
  strict(r.ok, false); strict(r.errorCount, 1); strict(r.errors.length, 1)
  eq(proj(r), [E(VAL, '/elements')], 'N-IR-02 exact')
  eq(Object.keys(r.errors[0]).sort(), ['code', 'hint', 'message', 'path'], 'quota error has no objectId')
  const c = convertToDrawPlan(d); assertConvertFailure(c, [E(VAL, '/elements')], 'N-IR-02 convert')
  const s = serializeIR(d); assertResultShape(s); strict(s.ok, false); strict(s.errorCount, 1); eq(proj(s), [E(VAL, '/elements')]); ok(!Object.hasOwn(s, 'json'))
  const d5000 = createIR(els.slice(0, 5000))
  const v = validateIR(d5000); assertResultShape(v); strict(v.ok, true, JSON.stringify(proj(v)).slice(0, 300)); strict(v.errorCount, 0)
})

report('N-IR-04 / 实体配额：4,999 polyline + 1 symbol = 5,000 元素，展开 5,001 实体 → 仅 1 条 INVALID_FIELD_VALUE @ /elements，无 plan/部分批次', () => {
  const pts = [[0, 0], [10, 0], [10, 10], [0, 10]]
  const els = Array.from({ length: 4999 }, (_, i) => el('polyline', `ir:ne${String(i).padStart(5, '0')}`, { owner: 'view:e1-front', points: pts, closed: false }))
  els.push(el('symbol', 'ir:ne-symbol', { owner: 'view:e1-front', kind: 'datum', label: 'A', height: 3.5 }))
  const d = createIR(els)
  const v = validateIR(d); assertResultShape(v); strict(v.ok, true, JSON.stringify(proj(v)).slice(0, 300)); strict(v.errorCount, 0)
  const c = convertToDrawPlan(d)
  assertConvertFailure(c, [E(VAL, '/elements')], 'N-IR-04 exact')
  strict(c.errorCount, 1); strict(c.errors.length, 1)
  eq(Object.keys(c.errors[0]).sort(), ['code', 'hint', 'message', 'path'], 'aggregate entity quota error has no objectId')
  ok(!JSON.stringify(c).includes('"batches"'), 'no partial batches')
  // 同一 IR 的 serializeIR 仍成功（5,000 个小元素 IR 字节远小于 16 MiB；实体配额只属于输出适配）
  const s = serializeIR(d); strict(s.ok, true); ok(s.byteLength <= IR_LIMITS.artifactBytes)
})

report('N-IR-05 / 16 MiB 产物上限：5,000×256 点（探针风格 3 位小数 + sin 坐标）→ serializeIR/convertToDrawPlan 均恰 1 条 @ /elements；serializeDrawPlan 超限同', () => {
  const pointsFor = (i) => {
    const pts = new Array(256)
    for (let j = 0; j < 256; j += 1) {
      const t = j / 256
      pts[j] = [
        Math.round(((i % 50) * 10 + t * 25 * 1000)) / 1000,
        Math.round((Math.floor(i / 50) * 10 + Math.sin(t * Math.PI * 2) * 2) * 1000) / 1000,
      ]
    }
    return pts
  }
  const els = new Array(5000)
  for (let i = 0; i < 5000; i += 1) {
    els[i] = { id: `ir:nd${String(i).padStart(5, '0')}`, type: 'polyline', owner: 'view:e1-front', transform: { translate: [0, 0], rotationDeg: 0, scale: 1 }, layout: 'Model', layer: 'OUTLINE', linetype: 'Continuous', lineweight: 25, color: 256, points: pointsFor(i), closed: false }
  }
  const d = createIR(els)
  els.length = 0
  let t0 = performance.now()
  const v = validateIR(d)
  const validateMs = performance.now() - t0
  assertResultShape(v); strict(v.ok, true, JSON.stringify(proj(v)).slice(0, 300)); strict(v.errorCount, 0)

  t0 = performance.now()
  const sr = serializeIR(d)
  const serializeIrMs = performance.now() - t0
  assertResultShape(sr); strict(sr.ok, false); strict(sr.errorCount, 1); strict(sr.errors.length, 1)
  eq(proj(sr), [E(VAL, '/elements')], 'N-IR-05 serializeIR exact')
  eq(Object.keys(sr.errors[0]).sort(), ['code', 'hint', 'message', 'path'], 'byte quota error has no objectId')
  ok(!Object.hasOwn(sr, 'json'), 'no json returned over byte quota')
  ok(!Object.hasOwn(sr, 'byteLength'))

  t0 = performance.now()
  const cr = convertToDrawPlan(d)
  const convertMs = performance.now() - t0
  assertConvertFailure(cr, [E(VAL, '/elements')], 'N-IR-05 convert exact')
  strict(cr.errorCount, 1); strict(cr.errors.length, 1)
  ok(!JSON.stringify(cr).includes('"batches"'), 'no partial batches')

  // serializeDrawPlan 超限：基于真实的小计划的纯数据副本，把一处字符串膨胀到超 16 MiB。
  const small = convertToDrawPlan(buildDeterminismDoc()); strict(small.ok, true, 'small plan for serializeDrawPlan quota probe')
  const huge = clone(small.plan)
  huge.entities[0].native = 'x'.repeat(IR_LIMITS.artifactBytes + 1024)
  t0 = performance.now()
  const sp = serializeDrawPlan(huge)
  const serializePlanMs = performance.now() - t0
  assertResultShape(sp); strict(sp.ok, false); strict(sp.errorCount, 1); strict(sp.errors.length, 1)
  eq(proj(sp), [E(VAL, '/elements')], 'serializeDrawPlan over-limit exact')
  eq(Object.keys(sp.errors[0]).sort(), ['code', 'hint', 'message', 'path'])
  ok(!Object.hasOwn(sp, 'json'))

  const perf = { validateMs: roundMs(validateMs), serializeIRMs: roundMs(serializeIrMs), convertMs: roundMs(convertMs), serializeDrawPlanOverLimitMs: roundMs(serializePlanMs) }
  console.log(`perf - N-IR-05 ${JSON.stringify(perf)}`)
  // 只做宽松的防挂死上限（非冻结性能预算）；数值记入日志供复核。
  ok(validateMs >= 0 && validateMs < 120000, 'N-IR-05 validate completes')
  void perf
})

report('BND-08 主体：5,000×64 polyline → 5 批×1,000、索引守恒、raw 形状正确、产物≤16 MiB、重复字节一致、耗时 P95≤2000ms', () => {
  const pts = Array.from({ length: 64 }, (_, j) => [j * 0.125, (j % 5) * 0.25])
  const els = Array.from({ length: 5000 }, (_, i) => el('polyline', `ir:be${String(i).padStart(5, '0')}`, { owner: 'view:e1-front', points: pts, closed: false }))
  const d = createIR(els)
  els.length = 0
  const v = validateIR(d); assertResultShape(v); strict(v.ok, true, JSON.stringify(proj(v)).slice(0, 300)); strict(v.errorCount, 0)

  // 预热（不计入样本）后做 5 次独立计时
  convertToDrawPlan(d); serializeIR(d)
  const times = { validate: [], convert: [], serializeIR: [], serializeDrawPlan: [] }
  let last = null
  for (let k = 0; k < 5; k += 1) {
    let t = performance.now(); validateIR(d); times.validate.push(performance.now() - t)
    t = performance.now(); last = convertToDrawPlan(d); times.convert.push(performance.now() - t)
    t = performance.now(); serializeIR(d); times.serializeIR.push(performance.now() - t)
    t = performance.now(); serializeDrawPlan(last.plan); times.serializeDrawPlan.push(performance.now() - t)
  }
  checkPlan(last, d)
  eq(last.counts, { irElements: 5000, cadDrawEntities: 5000, drawBatches: 5 })
  strict(last.plan.batches.length, 5)
  last.plan.batches.forEach((batch, bi) => {
    strict(batch.index, bi)
    strict(batch.entityCount, 1000)
    strict(batch.steps.length, 1, 'one merged cad_draw step per batch (same layout)')
    strict(batch.steps[0].kind, 'cad_draw')
    strict(batch.steps[0].args.entities.length, 1000)
    strict(Object.hasOwn(batch, 'entityIndices'), false, 'batch carries no stray entityIndices field')
    eq(batch.steps[0].entityIndices[0], bi * 1000)
    eq(batch.steps[0].entityIndices[999], bi * 1000 + 999)
  })
  strict(last.plan.mapping.length, 5000)
  strict(last.plan.entities.length, 5000)
  eq(last.plan.entities[0], { entityIndex: 0, elementId: 'ir:be00000', owner: 'view:e1-front', native: 'polyline' })
  eq(last.plan.entities[4999], { entityIndex: 4999, elementId: 'ir:be04999', owner: 'view:e1-front', native: 'polyline' })
  ok(last.plan.entities.every((e, i) => e.entityIndex === i && e.native === 'polyline'))
  const allRaw = rawOf(last.plan)
  strict(allRaw.length, 5000)
  ok(allRaw.every((raw) => raw.type === 'polyline' && raw.closed === false && raw.points.length === 64 && !Object.hasOwn(raw, 'width')))
  eq(allRaw[0].points[63], [63 * 0.125, (63 % 5) * 0.25])
  eq(allRaw[4999].points[0], [0, 0])
  eq(allRaw[0].layer, 'OUTLINE'); strict(allRaw[0].linetype, 'Continuous'); strict(allRaw[0].lineweight, 25); strict(allRaw[0].color, 256)

  const sIr = serializeIR(d); const sPlan = serializeDrawPlan(last.plan)
  ok(sIr.ok, `BND-08 serializeIR ok: ${JSON.stringify(sIr.errors || [])}`)
  ok(sPlan.ok, `BND-08 serializeDrawPlan ok: ${JSON.stringify(sPlan.errors || [])}`)
  strict(sIr.byteLength, Buffer.byteLength(sIr.json, 'utf8')); strict(sPlan.byteLength, Buffer.byteLength(sPlan.json, 'utf8'))
  ok(sIr.byteLength <= IR_LIMITS.artifactBytes, `ir.json ${sIr.byteLength} <= 16 MiB`)
  ok(sPlan.byteLength <= IR_LIMITS.artifactBytes, `draw-plan.json ${sPlan.byteLength} <= 16 MiB`)
  const sIrAgain = serializeIR(d); const fresh = convertToDrawPlan(d); const sPlanAgain = serializeDrawPlan(fresh.plan)
  ok(sIrAgain.ok && sPlanAgain.ok)
  strict(sIrAgain.json, sIr.json, 'IR bytes identical on second serialization')
  strict(sPlanAgain.json, sPlan.json, 'draw-plan bytes identical on second conversion+serialization')
  eq(JSON.parse(sIr.json), JSON.parse(JSON.stringify(d)), 'IR JSON round-trip')
  eq(JSON.parse(sPlan.json), last.plan, 'plan JSON round-trip')

  const stats = Object.fromEntries(Object.entries(times).map(([key, samples]) => [key, timingStats(samples)]))
  console.log(`perf - BND-08 ${JSON.stringify({ ...stats, irBytes: sIr.byteLength, planBytes: sPlan.byteLength, counts: last.counts })}`)
  for (const key of Object.keys(stats)) {
    ok(stats[key].p50 <= 2000, `BND-08 ${key} P50 ${stats[key].p50}ms <= 2000ms`)
    ok(stats[key].p95 <= 2000, `BND-08 ${key} P95 ${stats[key].p95}ms <= 2000ms`)
    ok(stats[key].max <= 5000, `BND-08 ${key} max ${stats[key].max}ms <= 5000ms`)
  }
})

report('BND-08 子例：4,998 polyline + 1 symbol → 4,999 元素/5,000 实体/5 批各 1,000；symbol 2 实体可溯源；字节≤16 MiB 且确定', () => {
  const pts = Array.from({ length: 64 }, (_, j) => [j * 0.125, (j % 5) * 0.25])
  const els = Array.from({ length: 4998 }, (_, i) => el('polyline', `ir:bs${String(i).padStart(5, '0')}`, { owner: 'view:e1-front', points: pts, closed: false }))
  els.push(el('symbol', 'ir:bs-symbol', { owner: 'view:e1-front', kind: 'datum', label: 'A', height: 3.5 }))
  const d = createIR(els); els.length = 0
  const v = validateIR(d); assertResultShape(v); strict(v.ok, true, JSON.stringify(proj(v)).slice(0, 300))
  const r = convertToDrawPlan(d); checkPlan(r, d)
  eq(r.counts, { irElements: 4999, cadDrawEntities: 5000, drawBatches: 5 })
  eq(r.plan.batches.map((b) => b.entityCount), [1000, 1000, 1000, 1000, 1000])
  eq(r.plan.mapping[4998], { elementId: 'ir:bs-symbol', type: 'symbol', owner: 'view:e1-front', entityCount: 2, entityIndices: [4998, 4999] })
  eq(r.plan.entities.slice(4998), [
    { entityIndex: 4998, elementId: 'ir:bs-symbol', owner: 'view:e1-front', native: 'polyline' },
    { entityIndex: 4999, elementId: 'ir:bs-symbol', owner: 'view:e1-front', native: 'text' },
  ], 'symbol native entities are polyline + text (datum)')
  const lastBatch = r.plan.batches[4]
  strict(lastBatch.steps.length, 1, 'last batch merges 998 raw polylines + 2 symbol raw entities into one cad_draw step')
  strict(lastBatch.steps[0].kind, 'cad_draw')
  strict(lastBatch.steps[0].args.entities.length, 1000)
  strict(lastBatch.steps[0].args.entities[997].type, 'polyline')
  strict(lastBatch.steps[0].args.entities[998].type, 'polyline') // datum geometry
  strict(lastBatch.steps[0].args.entities[999].type, 'text') // datum label
  eq(lastBatch.steps[0].entityIndices.slice(996), [4996, 4997, 4998, 4999])

  const sIr = serializeIR(d); const sPlan = serializeDrawPlan(r.plan)
  ok(sIr.ok && sPlan.ok)
  ok(sIr.byteLength <= IR_LIMITS.artifactBytes, `subcase ir.json ${sIr.byteLength} <= 16 MiB`)
  ok(sPlan.byteLength <= IR_LIMITS.artifactBytes, `subcase draw-plan.json ${sPlan.byteLength} <= 16 MiB`)
  strict(serializeIR(d).json, sIr.json, 'subcase IR bytes deterministic')
  const r2 = convertToDrawPlan(d); strict(serializeDrawPlan(r2.plan).json, sPlan.json, 'subcase plan bytes deterministic')
  eq(r2.counts, r.counts)
  console.log(`perf - BND-08-subcase ${JSON.stringify({ irBytes: sIr.byteLength, planBytes: sPlan.byteLength, counts: r.counts })}`)
})

report('多实体元素跨批：999 line + 1 balloon symbol → 2 批 [1000,1]；circle 在第 0 批、text 在第 1 批，索引守恒', () => {
  const els = Array.from({ length: 999 }, (_, i) => lineEl(`ir:st${String(i).padStart(4, '0')}`, { owner: 'view:e1-front' }))
  els.push(el('symbol', 'ir:st-symbol', { owner: 'view:e1-front', kind: 'balloon', label: '9', height: 4 }))
  const d = createIR(els)
  strict(validateIR(d).ok, true, 'straddle doc valid')
  const r = convertToDrawPlan(d); checkPlan(r, d)
  eq(r.counts, { irElements: 1000, cadDrawEntities: 1001, drawBatches: 2 })
  eq(r.plan.batches.map((b) => b.entityCount), [1000, 1])
  eq(r.plan.mapping[999], { elementId: 'ir:st-symbol', type: 'symbol', owner: 'view:e1-front', entityCount: 2, entityIndices: [999, 1000] })
  strict(r.plan.entities[999].native, 'circle'); strict(r.plan.entities[1000].native, 'text')
  strict(r.plan.batches[0].steps.length, 1, 'batch 0: 999 lines + symbol circle merged in one draw step')
  eq(r.plan.batches[0].steps[0].args.entities.length, 1000)
  strict(r.plan.batches[0].steps[0].args.entities[999].type, 'circle')
  strict(r.plan.batches[1].steps.length, 1)
  strict(r.plan.batches[1].steps[0].kind, 'cad_draw')
  eq(r.plan.batches[1].steps[0].entityIndices, [1000])
  strict(r.plan.batches[1].steps[0].args.entities[0].type, 'text')
  strict(r.plan.batches[1].steps[0].args.entities[0].text, '9')
  eq(r.plan.batches[1].steps[0].args.entities[0].rotation, 0)
})

report('hatch 跨批：998 polyline + 2 环 hatch → 1,001 实体；边界实体在第 0 批、HATCH 指令在第 1 批，$ref 仍指全局 998/999', () => {
  const els = Array.from({ length: 998 }, (_, i) => lineEl(`ir:hb${String(i).padStart(4, '0')}`, { owner: 'view:e1-front' }))
  els.push(validHatch({ id: 'ir:hb-hatch', owner: 'view:e1-front', boundary: [[[0, 0], [10, 0], [10, 10], [0, 10]], [[2, 2], [4, 2], [3, 4]]] }))
  const d = createIR(els)
  strict(validateIR(d).ok, true, 'cross-batch hatch valid')
  const r = convertToDrawPlan(d); checkPlan(r, d)
  eq(r.counts, { irElements: 999, cadDrawEntities: 1001, drawBatches: 2 })
  eq(r.plan.batches.map((b) => b.entityCount), [1000, 1])
  eq(r.plan.mapping[998], { elementId: 'ir:hb-hatch', type: 'hatch', owner: 'view:e1-front', entityCount: 3, entityIndices: [998, 999, 1000] })
  strict(r.plan.batches[0].steps.length, 1)
  strict(r.plan.batches[0].steps[0].kind, 'cad_draw')
  eq(r.plan.batches[0].steps[0].args.entities.length, 1000)
  strict(r.plan.batches[0].steps[0].args.entities[998].type, 'polyline')
  strict(r.plan.batches[0].steps[0].args.entities[999].type, 'polyline')
  strict(r.plan.batches[1].steps.length, 1)
  const hs = r.plan.batches[1].steps[0]
  strict(hs.kind, 'cad_hatch'); eq(hs.entityIndices, [1000])
  eq(hs.args.boundary, ['$ref:998', '$ref:999'], 'hatch refs use global entity indices and precede the hatch entity')
  strict(r.plan.entities[998].native, 'polyline'); strict(r.plan.entities[999].native, 'polyline'); strict(r.plan.entities[1000].native, 'HATCH')
  for (let b = 0; b < 2; b += 1) for (const step of r.plan.batches[b].steps) strict(step.layout, 'Model')
})
console.log(`DRAWING IR ASSERTIONS: ${assertionCount}`)
console.log(`DRAWING IR: ${passed}/${total}`)
if (passed !== total) {
  console.log(`DRAWING IR FAILURES: ${total - passed}`)
  process.exitCode = 1
}
