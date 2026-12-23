#!/usr/bin/env node
/**
 * v0.52.0-11 视图与剖切描述：自包含纯函数套件。
 *
 * 运行：node scripts/test-view-section.mjs
 * 约束：
 *   - 只依赖 node:* 内建与 ../lib/view、../lib/geometry、../lib/drawing（含 project/projection.js）；
 *   - 不启动 AutoCAD/worker、不联网、不读写 中间/ 或任何夹具/临时文件；
 *   - 全部工程样例在文件内构造，使用自造稳定 ID；
 *   - 失败以非零退出码结束，成功打印 `VIEW_SECTION_TESTS groups=.. assertions=.. ...` 尾行。
 *
 * 覆盖：导出面/错误模型、坐标变换/比例/往返、toIRPlacement 与 projectToIR 逐位对照、
 * view 组合规则（对齐/环/detail/extent/local 边界/数据层错误原样）、可见件声明的
 * 正反例（引用/字段/几何/包含/配额）、view-description/1 文档字段与规范序列化、
 * 适配器能力协商、规模与确定性。
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { performance } from 'node:perf_hooks'
import * as V from '../lib/view/index.js'
import {
  normalizeProject, validateProject, sortErrors, projectHash,
} from '../lib/drawing/index.js'
import { projectToIR } from '../lib/drawing/project/projection.js'
import { normalizeContour, normalizeRegion } from '../lib/geometry/index.js'

// =========================================================================== mini harness
let assertionCount = 0
let groupCount = 0
const failures = []
const timings = []
const startedAt = performance.now()

function ok(cond, msg) {
  assertionCount += 1
  if (!cond) throw new Error(`断言失败：${msg}`)
}
function eq(actual, expected, msg) {
  assertionCount += 1
  if (!Object.is(actual, expected)) {
    throw new Error(`断言失败：${msg}（期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(actual)}）`)
  }
}
function deepEq(actual, expected, msg) {
  assertionCount += 1
  try {
    assert.deepStrictEqual(actual, expected)
  } catch (error) {
    throw new Error(`断言失败：${msg}：${String(error.message).split('\n').slice(0, 8).join(' | ')}`)
  }
}
function close(actual, expected, tol, msg) {
  assertionCount += 1
  if (typeof actual !== 'number' || !Number.isFinite(actual) || Math.abs(actual - expected) > tol) {
    throw new Error(`断言失败：${msg}（期望 ${expected} ± ${tol}，实际 ${actual}）`)
  }
}
function group(name, fn) {
  groupCount += 1
  const t0 = performance.now()
  try {
    fn()
    timings.push({ name, ms: Number((performance.now() - t0).toFixed(2)) })
    console.log(`PASS  ${name}`)
  } catch (error) {
    const ms = Number((performance.now() - t0).toFixed(2))
    timings.push({ name, ms, failed: true })
    failures.push({ name, message: error && error.message ? error.message : String(error), stack: error && error.stack ? error.stack : '' })
    console.log(`FAIL  ${name} :: ${error && error.message ? error.message : String(error)}`)
  }
}

// =========================================================================== generic helpers
function rect(x, y, w, h) {
  return [[x, y], [x + w, y], [x + w, y + h], [x, y + h]]
}
function regularPolygon(n, r, cx = 0, cy = 0) {
  const out = []
  for (let i = 0; i < n; i += 1) {
    const angle = (2 * Math.PI * i) / n
    out.push([cx + r * Math.cos(angle), cy + r * Math.sin(angle)])
  }
  return out
}
function signedArea(ring) {
  let sum = 0
  for (let i = 0; i < ring.length; i += 1) {
    const a = ring[i]
    const b = ring[(i + 1) % ring.length]
    sum += a[0] * b[1] - b[0] * a[1]
  }
  return sum / 2
}
function clone(value) {
  return structuredClone(value)
}
function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const key of Object.keys(value)) deepFreeze(value[key])
  }
  return value
}
function sha256(text) {
  return createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex')
}
/** 深度键序反转（对象键逆序；数组逐项递归，不改变数组顺序）。 */
function reverseObjectKeys(value) {
  if (Array.isArray(value)) return value.map((item) => reverseObjectKeys(item))
  if (value !== null && typeof value === 'object') {
    const out = {}
    for (const key of Object.keys(value).reverse()) out[key] = reverseObjectKeys(value[key])
    return out
  }
  return value
}
function expectCleanJson(value, label) {
  const problems = []
  const stack = new Set()
  const walk = (node, where) => {
    if (node === null) return
    const type = typeof node
    if (type === 'string' || type === 'boolean') return
    if (type === 'number') {
      if (!Number.isFinite(node)) problems.push(`${where} 非有限数 ${String(node)}`)
      if (Object.is(node, -0)) problems.push(`${where} 含 -0`)
      return
    }
    if (type !== 'object') {
      problems.push(`${where} 非 JSON 类型 ${type}`)
      return
    }
    if (stack.has(node)) {
      problems.push(`${where} 循环引用`)
      return
    }
    stack.add(node)
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i += 1) {
        if (!(i in node)) problems.push(`${where}[${i}] 空洞`)
        walk(node[i], `${where}[${i}]`)
      }
    } else {
      if (node instanceof Error) problems.push(`${where} 是 Error 实例`)
      const proto = Object.getPrototypeOf(node)
      if (proto !== Object.prototype && proto !== null) problems.push(`${where} 非普通对象`)
      for (const key of Object.keys(node)) {
        if (node[key] === undefined) problems.push(`${where}.${key} 为 undefined`)
        walk(node[key], `${where}.${key}`)
      }
    }
    stack.delete(node)
  }
  walk(value, label)
  ok(problems.length === 0, `${label}: 纯 JSON（无 undefined/NaN/Infinity/-0/循环）:: ${problems.slice(0, 6).join('; ')}`)
  return value
}

/** 错误对象形态：恰五字段（objectId 可选）、普通对象、message 前缀、hint 非空。 */
function expectPlainErrorShape(error, label) {
  ok(error !== null && typeof error === 'object' && !Array.isArray(error), `${label}: 错误是普通对象`)
  ok(!(error instanceof Error), `${label}: 错误不是 Error 实例`)
  const expectedKeys = ['code', 'hint', 'message', 'path']
  if (Object.hasOwn(error, 'objectId')) expectedKeys.push('objectId')
  deepEq(Object.keys(error).sort(), expectedKeys.sort(), `${label}: 恰为五字段（objectId 可选）`)
  ok(typeof error.code === 'string' && error.code.length > 0, `${label}: code 非空字符串`)
  ok(error.path === '' || (typeof error.path === 'string' && error.path.startsWith('/')), `${label}: path 为 RFC 6901 指针`)
  ok(typeof error.message === 'string' && error.message.startsWith(`[${error.code}] `), `${label}: message 以 [code] 开头`)
  ok(typeof error.hint === 'string' && error.hint.trim().length > 0, `${label}: hint 非空`)
  if (Object.hasOwn(error, 'objectId')) ok(typeof error.objectId === 'string' && error.objectId.length > 0, `${label}: objectId 非空字符串`)
}

/** 失败结果整体断言：ok:false、无 description、errorCount、排序、错误多重集与预期一致。 */
function expectFailure(result, expected, label) {
  ok(result !== null && typeof result === 'object' && !Array.isArray(result), `${label}: 返回对象`)
  eq(result.ok, false, `${label}: ok:false`)
  ok(!Object.hasOwn(result, 'description'), `${label}: 失败结果不带 description`)
  ok(Array.isArray(result.errors), `${label}: errors 为数组`)
  eq(result.errorCount, result.errors.length, `${label}: errorCount === errors.length`)
  for (const error of result.errors) expectPlainErrorShape(error, `${label}: 错误形态`)
  deepEq(result.errors, sortErrors(result.errors), `${label}: errors 已按 sortErrors 排序去重`)
  eq(result.errors.length, expected.length,
    `${label}: 错误条数（实际 ${result.errors.map((e) => `${e.code}@${e.path}${e.objectId ? `[${e.objectId}]` : ''}`).join(' | ')}）`)
  const used = new Set()
  for (const want of expected) {
    let found = -1
    for (let i = 0; i < result.errors.length; i += 1) {
      if (used.has(i)) continue
      const error = result.errors[i]
      if (error.code !== want.code || error.path !== want.path) continue
      if (want.objectId === null) {
        if (Object.hasOwn(error, 'objectId')) continue
      } else if (error.objectId !== want.objectId) continue
      if ((want.messageIncludes || []).some((text) => !error.message.includes(text))) continue
      if ((want.hintIncludes || []).some((text) => !error.hint.includes(text))) continue
      found = i
      break
    }
    ok(found >= 0, `${label}: 存在预期错误 ${want.code} @ ${want.path} objectId=${String(want.objectId)}`)
    if (found >= 0) {
      used.add(found)
      const error = result.errors[found]
      ok(typeof error.message === 'string' && error.message.length > 0, `${label}: 匹配错误带非空 message`)
    }
  }
  return result.errors
}
function expectOneFailure(result, want, label) {
  expectFailure(result, [want], label)
  return result.errors[0]
}
function wantError(code, path, objectId = null, extra = {}) {
  return { code, path, objectId, ...extra }
}

/** 断言 fn 抛 ViewError：name/instanceof/code/path/message 前缀/hint/objectId 条件。 */
function expectThrownViewError(fn, want, label) {
  let caught
  try {
    fn()
  } catch (error) {
    caught = error
  }
  ok(caught !== undefined, `${label}: 应抛出 ViewError`)
  ok(caught instanceof Error, `${label}: instanceof Error`)
  ok(caught instanceof V.ViewError, `${label}: instanceof ViewError`)
  eq(caught.name, 'ViewError', `${label}: name`)
  eq(caught.code, want.code, `${label}: code`)
  eq(caught.path, want.path ?? '', `${label}: path`)
  if (want.objectId === undefined) ok(!Object.hasOwn(caught, 'objectId'), `${label}: 不设 objectId 自有属性`)
  else eq(caught.objectId, want.objectId, `${label}: objectId`)
  ok(typeof caught.message === 'string' && caught.message.startsWith(`[${want.code}] `), `${label}: message 以 [code] 开头`)
  ok(typeof caught.hint === 'string' && caught.hint.trim().length > 0, `${label}: hint 非空`)
  for (const text of want.messageIncludes || []) ok(caught.message.includes(text), `${label}: message 含「${text}」`)
  for (const text of want.hintIncludes || []) ok(caught.hint.includes(text), `${label}: hint 含「${text}」`)
  return caught
}

// =========================================================================== fixtures (自造)
const GEOM = deepFreeze({
  'part:plate-a': {
    outer: rect(0, 0, 60, 40),
    faces: [{ outer: rect(5, 5, 20, 10), holes: [rect(10, 8, 5, 4)] }],
    hidden: [{ outer: rect(40, 20, 10, 10) }],
  },
  'part:shaft-a': {
    outer: rect(-20, -5, 40, 10),
    faces: [{ outer: rect(-15, -3, 10, 6) }],
    hidden: [{ outer: rect(0, -2, 8, 4) }],
  },
  'part:gear-a': {
    outer: rect(-10, -10, 20, 20),
    faces: [{ outer: rect(-6, -6, 12, 12), holes: [rect(-3, -3, 6, 6)] }],
    hidden: [{ outer: rect(0, 0, 4, 4) }],
  },
})

const PART_IDS = Object.freeze(['part:plate-a', 'part:shaft-a', 'part:gear-a'])

function makeCoreProject() {
  return {
    schema: 'drawing-project/1',
    specVersion: '1.0',
    projectId: 'suite-view',
    units: 'mm',
    sources: [{ id: 'src:design', kind: 'human-confirmed', confirmed: true, reference: '设计输入确认单 rev.A' }],
    sheet: {
      paper: 'A3',
      orientation: 'landscape',
      scale: { numerator: 1, denominator: 2 },
      titleBlock: { title: '视图描述测试', drawingNo: 'SUITE-VIEW-001' },
    },
    partDefinitions: [
      {
        id: 'part:plate-a', type: 'customProfile', parameterVersion: '1.0',
        parameters: { outer: rect(0, 0, 60, 40), holes: [] },
        material: { grade: 'Q235A', standard: 'GB/T 700-2006' }, sourceRef: 'src:design',
      },
      {
        id: 'part:shaft-a', type: 'customProfile', parameterVersion: '1.0',
        parameters: { outer: rect(-20, -5, 40, 10), holes: [] },
        material: { grade: '45', standard: 'GB/T 699-2015' }, sourceRef: 'src:design',
      },
      {
        id: 'part:gear-a', type: 'customProfile', parameterVersion: '1.0',
        parameters: { outer: rect(-10, -10, 20, 20), holes: [] },
        material: { grade: '45', standard: 'GB/T 699-2015' }, sourceRef: 'src:design',
      },
    ],
    instances: [
      { id: 'inst:plate-01', partRef: 'part:plate-a', position: [0, 0], rotationDeg: 0, quantity: 1 },
      { id: 'inst:shaft-01', partRef: 'part:shaft-a', position: [30, 20], rotationDeg: 90, quantity: 1 },
      { id: 'inst:gear-01', partRef: 'part:gear-a', position: [70, 20], rotationDeg: 270, quantity: 1 },
    ],
    mates: [],
    constraints: [],
    views: [],
    annotations: [],
    bom: { rows: [] },
    technicalRequirements: [],
  }
}

function projectWithViews(views) {
  const project = makeCoreProject()
  project.views = views
  return project
}
function baseView(id, kind, instanceRefs, origin = [100, 200], extra = {}) {
  return {
    id,
    kind,
    instanceRefs: [...instanceRefs],
    origin: [...origin],
    rotationDeg: 0,
    scale: { numerator: 1, denominator: 1 },
    ...extra,
  }
}

function suiteViews() {
  return [
    baseView('view:detail-a', 'detail', ['inst:shaft-01'], [620, 200], {
      scale: { numerator: 2, denominator: 1 },
      detail: { sourceViewRef: 'view:front', center: [30, 20], radiusMm: 12 },
      label: 'I',
    }),
    baseView('view:end', 'end', ['inst:shaft-01'], [300, 200], {
      scale: { numerator: 3, denominator: 1 },
      alignment: { viewRef: 'view:front', mode: 'sameY' },
    }),
    baseView('view:front', 'front', ['inst:plate-01', 'inst:shaft-01', 'inst:gear-01'], [100, 200], { label: '主视图' }),
    baseView('view:section-full', 'section', ['inst:shaft-01', 'inst:gear-01'], [400, 200], {
      section: { kind: 'full', cutLine: { from: [0, 0], to: [100, 0] }, viewDirection: [0, 1] },
    }),
    baseView('view:section-half', 'section', ['inst:plate-01'], [400, 100], {
      section: {
        kind: 'half', cutLine: { from: [0, 0], to: [100, 0] }, viewDirection: [0, 1],
        halfSide: 'left', extent: { fromMm: 0, toMm: 100 },
      },
    }),
    baseView('view:section-local', 'section', ['inst:shaft-01'], [500, 100], {
      section: {
        kind: 'local', cutLine: { from: [20, 0], to: [80, 0] }, viewDirection: [0, 1],
        localBoundary: { points: rect(20, 0, 60, 30) },
      },
    }),
    baseView('view:section-oblique', 'section', ['inst:shaft-01'], [500, 240], {
      section: {
        kind: 'oblique', cutLine: { from: [0, 0], to: [80, 80] }, viewDirection: [1, -1],
        extent: { fromMm: 10, toMm: 100 },
      },
    }),
    baseView('view:section-removed', 'section', ['inst:shaft-01'], [360, 60], {
      scale: { numerator: 2, denominator: 1 },
      section: { kind: 'removed', cutLine: { from: [10, 0], to: [10, 20] }, viewDirection: [-1, 0] },
    }),
    baseView('view:top', 'top', ['inst:plate-01', 'inst:shaft-01'], [100, 60], {
      scale: { numerator: 1, denominator: 2 },
      alignment: { viewRef: 'view:front', mode: 'sameX' },
    }),
  ]
}
function suiteProject() {
  return projectWithViews(suiteViews())
}

function decl(viewRef, instanceRef, partRef, outer, materialFaces = [], hidden = []) {
  return { viewRef, instanceRef, partRef, outer, materialFaces, hidden }
}
/** 用自造几何生成某有效 (view, instance) 的一份合法声明（每次都是新对象）。 */
function declFor(viewRef, instanceRef) {
  const inst = makeCoreProject().instances.find((item) => item.id === instanceRef)
  const geom = GEOM[inst.partRef]
  return decl(viewRef, instanceRef, inst.partRef, clone(geom.outer), clone(geom.faces), clone(geom.hidden))
}
/** 与 suiteProject 的 views 顺序、instanceRefs 顺序一致的全套合法声明（独立新对象）。 */
function suiteDecls() {
  const normalized = normalizeProject(suiteProject())
  const out = []
  for (const view of normalized.views) {
    for (const ref of view.instanceRefs) out.push(declFor(view.id, ref))
  }
  return out
}

/** 单视图双实例的最小正例：front-a 引用 plate-01 与 shaft-01。 */
function miniSetup() {
  const project = projectWithViews([
    baseView('view:front-a', 'front', ['inst:plate-01', 'inst:shaft-01'], [100, 200], { label: '主视图' }),
  ])
  const decls = [declFor('view:front-a', 'inst:plate-01'), declFor('view:front-a', 'inst:shaft-01')]
  return { project, decls }
}

function viewIndex(project, id) {
  const index = normalizeProject(project).views.findIndex((view) => view.id === id)
  ok(index >= 0, `规范化项目里存在视图 ${id}`)
  return index
}

// =========================================================================== G01 exports & errors
group('G01 导出面/冻结常量/ViewError', () => {
  const names = [
    'VIEW_DESCRIPTION_SCHEMA_ID', 'VIEW_DESCRIPTION_SPEC_VERSION', 'VIEW_DESCRIPTION_UNITS',
    'VIEW_KINDS', 'SECTION_KINDS', 'ALIGNMENT_MODES', 'HALF_SIDES', 'VISIBLE_PART_FIELDS',
    'VIEW_LIMITS', 'COMPOSITION_CAPABILITY_TOKENS', 'VIEW_ERROR_CODES', 'ViewError',
    'modelToView', 'viewToModel', 'localToModel', 'modelToLocal', 'localToView', 'viewToLocal',
    'toIRPlacement', 'validateViewCombinations', 'validateVisibleDeclarations',
    'buildViewDescription', 'serializeViewDescription',
    'compositionCapabilitiesFor', 'checkCompositionCapabilities', 'requireCompositionCapabilities',
  ]
  deepEq(Object.keys(V).sort(), [...names].sort(), '公开导出恰为冻结的 26 个名字')
  eq(names.length, 26, '冻结导出名单长度')
  for (const name of names) ok(Object.hasOwn(V, name), `导出 ${name} 存在`)

  eq(V.VIEW_DESCRIPTION_SCHEMA_ID, 'view-description/1', 'schema id')
  eq(V.VIEW_DESCRIPTION_SPEC_VERSION, '1.0', 'spec version')
  eq(V.VIEW_DESCRIPTION_UNITS, 'mm', 'units')
  deepEq(V.VIEW_KINDS, ['front', 'top', 'end', 'section', 'detail'], 'VIEW_KINDS')
  deepEq(V.SECTION_KINDS, ['full', 'half', 'local', 'oblique', 'removed'], 'SECTION_KINDS')
  deepEq(V.ALIGNMENT_MODES, ['sameX', 'sameY'], 'ALIGNMENT_MODES')
  deepEq(V.HALF_SIDES, ['left', 'right'], 'HALF_SIDES')
  deepEq(V.VISIBLE_PART_FIELDS, ['viewRef', 'instanceRef', 'partRef', 'outer', 'materialFaces', 'hidden'], 'VISIBLE_PART_FIELDS')
  deepEq(V.VIEW_LIMITS, { visiblePartsPerView: 500, contourPoints: 4000, declarationEdges: 20000 }, 'VIEW_LIMITS')
  deepEq(V.COMPOSITION_CAPABILITY_TOKENS, [
    'view:front', 'view:top', 'view:end', 'view:section', 'view:detail',
    'section:full', 'section:half', 'section:local', 'section:oblique', 'section:removed',
    'detail:enlarge', 'visible:outer', 'visible:materialFaces', 'visible:hidden',
  ], 'COMPOSITION_CAPABILITY_TOKENS 顺序恰为 14 项')
  deepEq(V.VIEW_ERROR_CODES, [
    'DRAWING_DATA_INCOMPLETE', 'INVALID_FIELD_TYPE', 'INVALID_FIELD_VALUE', 'UNKNOWN_FIELD',
    'DANGLING_REFERENCE', 'INVALID_REFERENCE', 'UNSUPPORTED_VIEW_COMBINATION',
    'PART_CAPABILITY_UNSUPPORTED', 'GEOMETRY_INVALID_CONTOUR', 'GEOMETRY_DEGENERATE',
    'GEOMETRY_SELF_INTERSECTION', 'GEOMETRY_NUMERICAL_FAILURE', 'GEOMETRY_EMPTY_RESULT',
  ], 'VIEW_ERROR_CODES 顺序恰为 13 项既有码')
  for (const key of ['VIEW_KINDS', 'SECTION_KINDS', 'ALIGNMENT_MODES', 'HALF_SIDES', 'VISIBLE_PART_FIELDS', 'COMPOSITION_CAPABILITY_TOKENS', 'VIEW_ERROR_CODES']) {
    ok(Object.isFrozen(V[key]), `${key} 已冻结`)
  }
  ok(Object.isFrozen(V.VIEW_LIMITS), 'VIEW_LIMITS 已冻结')
  for (const [key, value] of Object.entries(V.VIEW_LIMITS)) ok(Number.isInteger(value) && value > 0, `VIEW_LIMITS.${key} 为正整数`)
  deepEq(Object.keys(V.VIEW_LIMITS), ['visiblePartsPerView', 'contourPoints', 'declarationEdges'], 'VIEW_LIMITS 字段顺序')

  // ViewError 行为
  const error = new V.ViewError('INVALID_FIELD_VALUE', '/views/0/scale', '比例因子非法', '修正比例')
  ok(error instanceof Error, 'ViewError instanceof Error')
  ok(error instanceof V.ViewError, 'ViewError instanceof ViewError')
  eq(error.name, 'ViewError', 'ViewError.name')
  eq(error.code, 'INVALID_FIELD_VALUE', 'ViewError.code')
  eq(error.path, '/views/0/scale', 'ViewError.path')
  eq(error.message, '[INVALID_FIELD_VALUE] 比例因子非法', 'ViewError.message 恒以 [code] 开头')
  eq(error.hint, '修正比例', 'ViewError.hint')
  ok(!Object.hasOwn(error, 'objectId'), '无 objectId 时不添加自有属性')
  ok(!('objectId' in error), '无 objectId 时原型链上也没有')
  const json = error.toJSON()
  ok(!(json instanceof Error), 'toJSON 返回普通对象')
  deepEq(json, { code: 'INVALID_FIELD_VALUE', path: '/views/0/scale', message: '[INVALID_FIELD_VALUE] 比例因子非法', hint: '修正比例' }, 'toJSON（无 objectId）')
  eq(JSON.stringify(error), JSON.stringify(json), 'JSON.stringify(ViewError) 走 toJSON')

  const withId = new V.ViewError('DANGLING_REFERENCE', '', '链接缺失', '补上目标', 'view:front-a')
  eq(withId.objectId, 'view:front-a', '非空 objectId 写入自有属性')
  deepEq(withId.toJSON(), {
    code: 'DANGLING_REFERENCE', path: '', objectId: 'view:front-a',
    message: '[DANGLING_REFERENCE] 链接缺失', hint: '补上目标',
  }, 'toJSON（带 objectId）')
  for (const empty of ['', null, undefined, 0]) {
    const candidate = new V.ViewError('INVALID_FIELD_TYPE', '', '类型错', '修正类型', empty)
    ok(!Object.hasOwn(candidate, 'objectId'), `objectId=${JSON.stringify(empty)} 不写自有属性`)
  }
  const prefixed = new V.ViewError('INVALID_REFERENCE', '', '[INVALID_REFERENCE] 已有前缀', '修正引用')
  eq(prefixed.message, '[INVALID_REFERENCE] 已有前缀', '已有正确前缀不重复添加')
  const fallback = new V.ViewError('INVALID_FIELD_VALUE', 'not-a-pointer', '坏值', '')
  eq(fallback.path, '', '非法 path 回退为空串')
  ok(fallback.hint.trim().length > 0, '空 hint 回退为非空提示')
})

// =========================================================================== G02 transforms
group('G02 坐标变换：精确角/任意角/比例/往返/-0/非法输入/深冻结', () => {
  const front = { origin: [100, 200], rotationDeg: 0, scale: { numerator: 1, denominator: 1 } }
  deepEq(V.modelToView([3, -4], front), [103, 196], '主视 1:1 rot0')
  deepEq(V.viewToModel([103, 196], front), [3, -4], '主视逆变换')
  const top = { origin: [100, 60], rotationDeg: 0, scale: { numerator: 1, denominator: 2 } }
  deepEq(V.modelToView([6, 8], top), [103, 64], '俯视 1:2')
  const end = { origin: [300, 200], rotationDeg: 90, scale: { numerator: 3, denominator: 1 } }
  deepEq(V.modelToView([2, 4], end), [288, 206], '端视 3:1 rot90 精确 (cos=0,sin=1)')
  deepEq(V.modelToView([1, 0], { ...end, rotationDeg: 180 }), [297, 200], 'rot180 精确 cos=-1')
  deepEq(V.modelToView([1, 0], { ...end, rotationDeg: 270 }), [300, 197], 'rot270 精确 sin=-1')
  deepEq(V.modelToView([1, 0], { ...end, rotationDeg: -90 }), [300, 197], '-90→270')
  deepEq(V.modelToView([1, 0], { ...end, rotationDeg: 360 }), [303, 200], '360→0')
  deepEq(V.modelToView([1, 0], { ...end, rotationDeg: 720 }), [303, 200], '720→0')
  deepEq(V.modelToView([1, 0], { ...end, rotationDeg: -360 }), [303, 200], '-360→0')
  deepEq(V.modelToView([1, 0], { ...end, rotationDeg: 90 + 720 }), [300, 203], '810→90')

  // 任意角：独立公式对照（归一化角 → rad → cos/sin）
  const arbitrary = [
    { origin: [-10, 5], rotationDeg: 30, scale: { numerator: 2, denominator: 3 } },
    { origin: [5, -7], rotationDeg: -45, scale: { numerator: 7, denominator: 3 } },
    { origin: [0.125, -0.5], rotationDeg: 123.75, scale: { numerator: 5, denominator: 7 } },
    { origin: [40, 40], rotationDeg: 359.5, scale: { numerator: 11, denominator: 4 } },
  ]
  const points = [[3, -4], [0.5, 2.25], [-7.75, 0], [0, 0]]
  for (const view of arbitrary) {
    const normalized = ((view.rotationDeg % 360) + 360) % 360
    const radians = normalized * Math.PI / 180
    const cos = Math.cos(radians)
    const sin = Math.sin(radians)
    const s = view.scale.numerator / view.scale.denominator
    for (const point of points) {
      const expected = [
        view.origin[0] + s * (cos * point[0] - sin * point[1]),
        view.origin[1] + s * (sin * point[0] + cos * point[1]),
      ]
      const actual = V.modelToView(point, view)
      close(actual[0], expected[0], 1e-12, `任意角 ${view.rotationDeg}° x 分量`)
      close(actual[1], expected[1], 1e-12, `任意角 ${view.rotationDeg}° y 分量`)
      // 正反往返 ≤ 1e-9
      const back = V.viewToModel(actual, view)
      close(back[0], point[0], 1e-9, `任意角 ${view.rotationDeg}° 往返 x`)
      close(back[1], point[1], 1e-9, `任意角 ${view.rotationDeg}° 往返 y`)
    }
  }
  // 30° 的 cos/sin 与 Math.cos/Math.sin 同值（非 90 倍数走 Math.*）
  const v30 = { origin: [0, 0], rotationDeg: 30, scale: { numerator: 1, denominator: 1 } }
  close(V.modelToView([1, 0], v30)[0], Math.cos(30 * Math.PI / 180), 0, '30° cos 同值')
  close(V.modelToView([1, 0], v30)[1], Math.sin(30 * Math.PI / 180), 0, '30° sin 同值')
  close(V.modelToView([0, 1], v30)[0], -Math.sin(30 * Math.PI / 180), 0, '30° 旋转矩阵 -sin')
  // 视图旋转 90×k + 非整数比例
  const quarter = { origin: [3.5, -2.5], rotationDeg: 270, scale: { numerator: 5, denominator: 2 } }
  deepEq(V.modelToView([4, -6], quarter), [-11.5, -12.5], 'rot270 且比例 5:2 的 translate')
  deepEq(V.viewToModel([-11.5, -12.5], quarter), [4, -6], 'rot270 且比例 5:2 的逆变换')
})

// =========================================================================== G03 toIRPlacement / projectToIR
group('G03 toIRPlacement 与 projectToIR 逐位对照/放置形状/非法引用', () => {
  const project = projectWithViews([
    baseView('view:front-a', 'front', ['inst:a-01', 'inst:b-02', 'inst:c-03'], [100, 200]),
    baseView('view:top-b', 'top', ['inst:a-01', 'inst:b-02', 'inst:c-03'], [50, -30], {
      rotationDeg: 390, scale: { numerator: 1, denominator: 2 },
    }),
    baseView('view:end-c', 'end', ['inst:a-01', 'inst:b-02', 'inst:c-03'], [-7.5, 12], {
      rotationDeg: -45, scale: { numerator: 3, denominator: 1 },
    }),
    baseView('view:front-d', 'front', ['inst:a-01', 'inst:b-02', 'inst:c-03'], [0, 0], {
      rotationDeg: 180, scale: { numerator: 2, denominator: 3 },
    }),
  ])
  project.partDefinitions = [{
    id: 'part:block-a', type: 'customProfile', parameterVersion: '1.0',
    parameters: { outer: rect(0, 0, 10, 10), holes: [] },
    material: { grade: 'Q235A', standard: 'GB/T 700-2006' }, sourceRef: 'src:design',
  }]
  project.instances = [
    { id: 'inst:a-01', partRef: 'part:block-a', position: [0, 0], rotationDeg: 0, quantity: 1 },
    { id: 'inst:b-02', partRef: 'part:block-a', position: [30, 20], rotationDeg: 90, quantity: 1 },
    { id: 'inst:c-03', partRef: 'part:block-a', position: [-12.5, 7.25], rotationDeg: -45, quantity: 1 },
  ]
  const vc = V.validateViewCombinations(project)
  ok(vc.ok === true, 'toIRPlacement 对照工程数据层/组合校验通过')

  const normalized = normalizeProject(project)
  const ir = projectToIR(project)
  eq(ir.elements.length, 12, '4 视图 × 3 实例 × 单图元 = 12 个 IR 元素')
  let k = 0
  for (const view of normalized.views) {
    for (const ref of view.instanceRefs) {
      const instance = normalized.instances.find((item) => item.id === ref)
      const placement = V.toIRPlacement(view, instance)
      const element = ir.elements[k]
      k += 1
      eq(element.owner, view.id, `IR 元素 owner=view id（${view.id}/${ref}）`)
      deepEq(placement.transform, element.transform, `transform 与 projectToIR 逐位相等（${view.id}/${ref}）`)
      eq(placement.owner, instance.id, 'placement.owner = inst id')
      eq(placement.partRef, instance.partRef, 'placement.partRef 原样')
      eq(placement.viewRef, view.id, 'placement.viewRef 原样')
      eq(placement.layout, 'Model', 'placement.layout = Model')
      deepEq(Object.keys(placement).sort(), ['layout', 'owner', 'partRef', 'transform', 'viewRef'], 'placement 恰 5 字段')
      deepEq(Object.keys(placement.transform).sort(), ['rotationDeg', 'scale', 'translate'], 'transform 恰 3 字段')
      eq(placement.transform.translate.length, 2, 'translate 是二元数组')
    }
  }
  eq(k, ir.elements.length, '逐位对照覆盖全部 IR 元素')
  // 手工公式复核一例：top-b rot30 s=1/2 origin[50,-30] × b-02 pos[30,20] rot90
  const topB = normalized.views.find((view) => view.id === 'view:top-b')
  const b02 = normalized.instances.find((item) => item.id === 'inst:b-02')
  const placementB = V.toIRPlacement(topB, b02)
  const rad30 = 30 * Math.PI / 180
  const expectTx = 50 + 0.5 * (Math.cos(rad30) * 30 - Math.sin(rad30) * 20)
  const expectTy = -30 + 0.5 * (Math.sin(rad30) * 30 + Math.cos(rad30) * 20)
  eq(placementB.transform.translate[0], expectTx, '手工 translate x 逐位相等')
  eq(placementB.transform.translate[1], expectTy, '手工 translate y 逐位相等')
  eq(placementB.transform.rotationDeg, 120, '(30+90)→120')
  eq(placementB.transform.scale, 0.5, 'scale = 1/2')
  // 原始未归一化 view（390°）与实例（90°）：和为 480 → 120；translate 使用归一化角
  const rawTop = project.views.find((view) => view.id === 'view:top-b')
  const rawPlacement = V.toIRPlacement(rawTop, project.instances.find((item) => item.id === 'inst:b-02'))
  eq(rawPlacement.transform.rotationDeg, 120, '原始 390°+90°=480→120')
  deepEq(rawPlacement.transform.translate, placementB.transform.translate, '原始 390° 与归一化 30° 的 translate 同值')
  // 新对象/不共享引用
  ok(placementB !== V.toIRPlacement(topB, b02), 'toIRPlacement 每次返回新对象')
  ok(placementB.transform !== V.toIRPlacement(topB, b02).transform, 'transform 每次新对象')
  const p2 = V.toIRPlacement(topB, b02)
  p2.transform.translate[0] = 999
  eq(V.toIRPlacement(topB, b02).transform.translate[0], placementB.transform.translate[0], '修改返回值不污染后续调用')
  // 深冻结输入 + 输出 -0→0
  const frozenView = deepFreeze(clone(topB))
  const frozenInst = deepFreeze(clone(b02))
  const beforeView = clone(frozenView)
  const beforeInst = clone(frozenInst)
  const frozenPlacement = V.toIRPlacement(frozenView, frozenInst)
  deepEq(frozenPlacement.transform, placementB.transform, '深冻结输入结果一致')
  deepEq(frozenView, beforeView, 'toIRPlacement 不修改 view')
  deepEq(frozenInst, beforeInst, 'toIRPlacement 不修改 instance')
  const negZero = V.toIRPlacement(
    { id: 'view:front-a', origin: [-0, -0], rotationDeg: 180, scale: { numerator: 1, denominator: 1 } },
    { id: 'inst:a-01', partRef: 'part:block-a', position: [0, 0], rotationDeg: 0 },
  )
  ok(Object.is(negZero.transform.translate[0], 0) && !Object.is(negZero.transform.translate[0], -0), 'translate -0 清理为 0')
  ok(Object.is(negZero.transform.translate[1], 0) && !Object.is(negZero.transform.translate[1], -0), 'translate y -0 清理为 0')

  // ---- 非法输入 → ViewError
  const goodView = { id: 'view:front-a', origin: [10, 20], rotationDeg: 30, scale: { numerator: 3, denominator: 2 } }
  const goodInst = { id: 'inst:shaft-01', partRef: 'part:shaft-a', position: [3, 4], rotationDeg: -15 }
  const bad = (label, mutateView, mutateInst, want) => {
    const viewObj = clone(goodView)
    const instObj = clone(goodInst)
    if (mutateView) mutateView(viewObj)
    if (mutateInst) mutateInst(instObj)
    expectThrownViewError(() => V.toIRPlacement(viewObj, instObj), want, label)
  }
  expectThrownViewError(() => V.toIRPlacement(null, goodInst), { code: 'INVALID_FIELD_TYPE', path: '' }, 'toIRPlacement view=null')
  expectThrownViewError(() => V.toIRPlacement([], goodInst), { code: 'INVALID_FIELD_TYPE' }, 'toIRPlacement view=数组')
  bad('view.id 缺失', (v) => { delete v.id }, null, { code: 'INVALID_FIELD_TYPE' })
  bad('view.id 非字符串', (v) => { v.id = 7 }, null, { code: 'INVALID_FIELD_TYPE' })
  bad('view.id 非法格式', (v) => { v.id = 'front-a' }, null, { code: 'INVALID_REFERENCE' })
  bad('view.id 错前缀', (v) => { v.id = 'inst:front-a' }, null, { code: 'INVALID_REFERENCE' })
  bad('view.id 超长', (v) => { v.id = `view:${'a'.repeat(64)}` }, null, { code: 'INVALID_REFERENCE' })
  bad('view.id 有空格', (v) => { v.id = 'view:front a' }, null, { code: 'INVALID_REFERENCE' })
  bad('instance.id 缺失', null, (i) => { delete i.id }, { code: 'INVALID_FIELD_TYPE' })
  bad('instance.id 非字符串', null, (i) => { i.id = 9 }, { code: 'INVALID_FIELD_TYPE' })
  bad('instance.id 非法', null, (i) => { i.id = 'shaft-01' }, { code: 'INVALID_REFERENCE' })
  bad('instance.partRef 缺失', null, (i) => { delete i.partRef }, { code: 'INVALID_FIELD_TYPE' })
  bad('instance.partRef 非字符串', null, (i) => { i.partRef = false }, { code: 'INVALID_FIELD_TYPE' })
  bad('instance.partRef 非法', null, (i) => { i.partRef = 'inst:shaft-01' }, { code: 'INVALID_REFERENCE' })
  bad('view.origin 非数组', (v) => { v.origin = 'x' }, null, { code: 'INVALID_FIELD_TYPE' })
  bad('view.origin 长度错', (v) => { v.origin = [1] }, null, { code: 'INVALID_FIELD_TYPE' })
  bad('view.origin 非数', (v) => { v.origin = [1, '2'] }, null, { code: 'INVALID_FIELD_TYPE' })
  bad('view.origin 非有限', (v) => { v.origin = [Infinity, 0] }, null, { code: 'INVALID_FIELD_VALUE' })
  bad('view.rotationDeg 缺失', (v) => { delete v.rotationDeg }, null, { code: 'INVALID_FIELD_TYPE' })
  bad('view.rotationDeg 非数', (v) => { v.rotationDeg = '30' }, null, { code: 'INVALID_FIELD_TYPE' })
  bad('view.rotationDeg NaN', (v) => { v.rotationDeg = NaN }, null, { code: 'INVALID_FIELD_VALUE' })
  bad('view.scale 非对象', (v) => { v.scale = 2 }, null, { code: 'INVALID_FIELD_TYPE' })
  bad('view.scale.numerator 缺失', (v) => { delete v.scale.numerator }, null, { code: 'INVALID_FIELD_TYPE' })
  bad('view.scale.denominator 缺失', (v) => { delete v.scale.denominator }, null, { code: 'INVALID_FIELD_TYPE' })
  bad('view.scale.denominator 为 0', (v) => { v.scale.denominator = 0 }, null, { code: 'INVALID_FIELD_VALUE' })
  bad('view.scale.denominator 为 -0', (v) => { v.scale.denominator = -0 }, null, { code: 'INVALID_FIELD_VALUE' })
  bad('view.scale 非有限', (v) => { v.scale.numerator = Infinity }, null, { code: 'INVALID_FIELD_VALUE' })
  expectThrownViewError(() => V.toIRPlacement(goodView, null), { code: 'INVALID_FIELD_TYPE' }, 'toIRPlacement instance=null')
  expectThrownViewError(() => V.toIRPlacement(goodView, 'x'), { code: 'INVALID_FIELD_TYPE' }, 'toIRPlacement instance=字符串')
  bad('instance.position 缺失', null, (i) => { delete i.position }, { code: 'INVALID_FIELD_TYPE' })
  bad('instance.position 非有限', null, (i) => { i.position = [0, NaN] }, { code: 'INVALID_FIELD_VALUE' })
  bad('instance.rotationDeg 缺失', null, (i) => { delete i.rotationDeg }, { code: 'INVALID_FIELD_TYPE' })
  bad('instance.rotationDeg Infinity', null, (i) => { i.rotationDeg = Infinity }, { code: 'INVALID_FIELD_VALUE' })
  // 溢出：translate 非有限 → INVALID_FIELD_VALUE
  expectThrownViewError(() => V.toIRPlacement(
    { id: 'view:front-a', origin: [0, 0], rotationDeg: 0, scale: { numerator: 1e308, denominator: 1 } },
    { ...goodInst, position: [10, 0] },
  ), { code: 'INVALID_FIELD_VALUE' }, 'toIRPlacement translate 溢出')
  // 巨大但有限的角度：先按 normalizeProject 同语义分别归一，再求和 → 不会溢出（与 projectToIR 一致）。
  const hugeAngles = V.toIRPlacement(
    { ...goodView, rotationDeg: 1e308 },
    { ...goodInst, rotationDeg: 1e308 },
  )
  ok(Number.isFinite(hugeAngles.transform.rotationDeg), '巨大有限角度归一后 rotationDeg 为有限数')
  ok(hugeAngles.transform.rotationDeg >= 0 && hugeAngles.transform.rotationDeg < 360, '归一后 rotationDeg ∈ [0,360)')
})

// =========================================================================== G04 combinations positive
group('G04 validateViewCombinations：五类视图+五类剖切+detail 全正例/同 x、同 y/透传/深冻结', () => {
  const project = suiteProject()
  const data = validateProject(project)
  ok(data.ok === true, '套件工程通过数据层 validateProject')
  eq(data.errors.length, 0, '数据层 0 错误')
  const result = V.validateViewCombinations(project)
  ok(result.ok === true, 'validateViewCombinations 全部正例通过')
  deepEq(result.errors, [], '成功 errors 为空数组')
  eq(result.projectHash, projectHash(project), 'projectHash = projectHash(project)')
  eq(result.projectHash, data.projectHash, 'projectHash 与 validateProject 一致')
  eq(result.projectId, 'suite-view', 'projectId 透出')
  deepEq(result.counts, data.counts, 'counts 与 validateProject 一致')
  deepEq(result.counts, { parts: 3, instances: 3, views: 9, annotations: 0 }, 'counts 内容')
  eq(result.counts.views, 9, '9 个视图（front/top/end + 5 剖切 + detail）')
  const kinds = new Set(normalizeProject(project).views.map((view) => view.kind))
  deepEq([...kinds].sort(), ['detail', 'end', 'front', 'section', 'top'], '五类视图全覆盖')
  deepEq([...new Set(normalizeProject(project).views.filter((view) => view.kind === 'section').map((view) => view.section.kind))].sort(), ['full', 'half', 'local', 'oblique', 'removed'], '五类剖切全覆盖')
  ok(normalizeProject(project).views.some((view) => view.alignment?.mode === 'sameX'), '含 sameX 对齐正例')
  ok(normalizeProject(project).views.some((view) => view.alignment?.mode === 'sameY'), '含 sameY 对齐正例')
  ok(normalizeProject(project).views.filter((view) => view.kind === 'detail').every((view) => view.detail.sourceViewRef !== view.id), 'detail 源不是自身')

  // registeredAdapters 原样透传（不改变合法结果）
  const withOptions = V.validateViewCombinations(project, { registeredAdapters: ['x-demo.widget'] })
  ok(withOptions.ok === true, 'options.registeredAdapters 透传后仍通过')
  eq(withOptions.projectHash, result.projectHash, '透传不影响 projectHash')

  // 等价输入（身份数组逆序 + 对象键序反转）→ 同哈希、同结果
  const permuted = equivalentPermutedProject(project)
  ok(projectHash(permuted) === result.projectHash, '等价输入 projectHash 相同')
  const permutedResult = V.validateViewCombinations(permuted)
  ok(permutedResult.ok === true, '等价输入通过')
  eq(permutedResult.projectHash, result.projectHash, '等价输入 projectHash 一致')

  // 深冻结输入不变
  const frozen = deepFreeze(clone(project))
  const before = clone(frozen)
  const frozenResult = V.validateViewCombinations(frozen)
  ok(frozenResult.ok === true, '深冻结输入通过')
  deepEq(frozen, before, 'validateViewCombinations 不修改入参')
  deepEq(frozenResult, result, '深冻结与普通输入结果深等')

  // -0 规范化后按 0 比较（sameX）：origin=[-0, 50] 与 [0, 100] 视为相等
  const negZeroProject = projectWithViews([
    baseView('view:front-a', 'front', ['inst:plate-01'], [0, 100]),
    baseView('view:top-b', 'top', ['inst:plate-01'], [-0, 50], { alignment: { viewRef: 'view:front-a', mode: 'sameX' } }),
  ])
  ok(V.validateViewCombinations(negZeroProject).ok === true, 'origin -0 规范化后 sameX 相等（0 === 0）')
})

// =========================================================================== G05 combinations negatives
group('G05 validateViewCombinations：对齐/环/detail/extent/local 边界精确 code/path/objectId', () => {
  // ---- 规则 1：sameX / sameY 不满足各 1 条
  {
    const project = projectWithViews([
      baseView('view:front-a', 'front', ['inst:plate-01'], [100, 200]),
      baseView('view:top-b', 'top', ['inst:plate-01'], [100.000001, 60], { alignment: { viewRef: 'view:front-a', mode: 'sameX' } }),
    ])
    ok(validateProject(project).ok, 'sameX 负例数据层通过')
    const index = viewIndex(project, 'view:top-b')
    eq(index, 1, '规范化下标 top-b = 1')
    const error = expectOneFailure(V.validateViewCombinations(project), wantError('UNSUPPORTED_VIEW_COMBINATION', `/views/${index}/alignment`, 'view:top-b', {
      messageIncludes: ['view:front-a', 'sameX'],
      hintIncludes: ['origin'],
    }), 'sameX 不满足')
    ok(error.message.startsWith('[UNSUPPORTED_VIEW_COMBINATION] '), 'sameX 错误 message 前缀')
  }
  {
    const project = projectWithViews([
      baseView('view:front-a', 'front', ['inst:plate-01'], [100, 200]),
      baseView('view:top-b', 'top', ['inst:plate-01'], [100, 60.0000001], { alignment: { viewRef: 'view:front-a', mode: 'sameY' } }),
    ])
    const index = viewIndex(project, 'view:top-b')
    expectOneFailure(V.validateViewCombinations(project), wantError('UNSUPPORTED_VIEW_COMBINATION', `/views/${index}/alignment`, 'view:top-b', {
      messageIncludes: ['view:front-a', 'sameY'],
    }), 'sameY 不满足')
  }
  {
    // 数值严格相等：1e-9 的差也不放行（无容差）
    const project = projectWithViews([
      baseView('view:front-a', 'front', ['inst:plate-01'], [100, 200]),
      baseView('view:top-b', 'top', ['inst:plate-01'], [100 + 1e-9, 60], { alignment: { viewRef: 'view:front-a', mode: 'sameX' } }),
    ])
    const index = viewIndex(project, 'view:top-b')
    expectOneFailure(V.validateViewCombinations(project), wantError('UNSUPPORTED_VIEW_COMBINATION', `/views/${index}/alignment`, 'view:top-b'), 'sameX 无容差（1e-9 差拒绝）')
  }
  {
    // sameY 满足但 sameX 指定的分量不等 → 只按 mode 指定的分量判定
    const project = projectWithViews([
      baseView('view:front-a', 'front', ['inst:plate-01'], [100, 200]),
      baseView('view:top-b', 'top', ['inst:plate-01'], [999, 60], { alignment: { viewRef: 'view:front-a', mode: 'sameY' } }),
    ])
    const index = viewIndex(project, 'view:top-b')
    expectOneFailure(V.validateViewCombinations(project), wantError('UNSUPPORTED_VIEW_COMBINATION', `/views/${index}/alignment`, 'view:top-b'), 'sameY 只比 origin[1]')
  }

  // ---- 规则 2：对齐环
  {
    // 双视图互指，另有更小 id 的非环视图在前：环中最小规范化下标是 1
    const project = projectWithViews([
      baseView('view:aaa', 'front', ['inst:plate-01'], [50, 50]),
      baseView('view:bbb', 'top', ['inst:plate-01'], [80, 80], { alignment: { viewRef: 'view:ccc', mode: 'sameX' } }),
      baseView('view:ccc', 'end', ['inst:plate-01'], [80, 90], { alignment: { viewRef: 'view:bbb', mode: 'sameX' } }),
    ])
    ok(validateProject(project).ok, '双视图环数据层通过（自指才由数据层拒绝）')
    eq(viewIndex(project, 'view:bbb'), 1, '环中最小规范化下标 = 1')
    const error = expectOneFailure(V.validateViewCombinations(project), wantError('UNSUPPORTED_VIEW_COMBINATION', '/views/1/alignment/viewRef', 'view:bbb', {
      messageIncludes: ['view:bbb', 'view:ccc'],
    }), '双视图对齐环：每环恰 1 条、最小下标')
    ok(error.message.startsWith('[UNSUPPORTED_VIEW_COMBINATION] '), '对齐环错误前缀')
  }
  {
    // 三节点环：index 0 被报，恰 1 条
    const project = projectWithViews([
      baseView('view:aaa', 'front', ['inst:plate-01'], [80, 10], { alignment: { viewRef: 'view:bbb', mode: 'sameX' } }),
      baseView('view:bbb', 'top', ['inst:plate-01'], [80, 20], { alignment: { viewRef: 'view:ccc', mode: 'sameX' } }),
      baseView('view:ccc', 'end', ['inst:plate-01'], [80, 30], { alignment: { viewRef: 'view:aaa', mode: 'sameX' } }),
    ])
    expectOneFailure(V.validateViewCombinations(project), wantError('UNSUPPORTED_VIEW_COMBINATION', '/views/0/alignment/viewRef', 'view:aaa', {
      messageIncludes: ['view:aaa', 'view:bbb', 'view:ccc'],
    }), '三节点对齐环')
  }
  {
    // 两个互不相交的环：各 1 条，path 分别在各自最小下标成员
    const project = projectWithViews([
      baseView('view:a-01', 'front', ['inst:plate-01'], [10, 100], { alignment: { viewRef: 'view:b-02', mode: 'sameX' } }),
      baseView('view:b-02', 'top', ['inst:plate-01'], [10, 200], { alignment: { viewRef: 'view:a-01', mode: 'sameX' } }),
      baseView('view:c-03', 'end', ['inst:plate-01'], [300, 20], { alignment: { viewRef: 'view:d-04', mode: 'sameY' } }),
      baseView('view:d-04', 'front', ['inst:plate-01'], [400, 20], { alignment: { viewRef: 'view:c-03', mode: 'sameY' } }),
    ])
    expectFailure(V.validateViewCombinations(project), [
      wantError('UNSUPPORTED_VIEW_COMBINATION', '/views/0/alignment/viewRef', 'view:a-01'),
      wantError('UNSUPPORTED_VIEW_COMBINATION', '/views/2/alignment/viewRef', 'view:c-03'),
    ], '两个对齐环各 1 条')
  }
  {
    // 带尾链汇入环：只报环，不报尾链节点
    const project = projectWithViews([
      baseView('view:a-01', 'front', ['inst:plate-01'], [10, 100], { alignment: { viewRef: 'view:b-02', mode: 'sameX' } }),
      baseView('view:b-02', 'top', ['inst:plate-01'], [10, 200], { alignment: { viewRef: 'view:c-03', mode: 'sameX' } }),
      baseView('view:c-03', 'end', ['inst:plate-01'], [10, 300], { alignment: { viewRef: 'view:b-02', mode: 'sameX' } }),
    ])
    expectOneFailure(V.validateViewCombinations(project), wantError('UNSUPPORTED_VIEW_COMBINATION', '/views/1/alignment/viewRef', 'view:b-02'), '尾链汇入环只报环')
  }
  {
    // 自指：由数据层 INVALID_REFERENCE 负责，validateViewCombinations 原样保留
    const project = projectWithViews([
      baseView('view:front-a', 'front', ['inst:plate-01'], [100, 200], { alignment: { viewRef: 'view:front-a', mode: 'sameX' } }),
    ])
    const data = validateProject(project)
    ok(data.ok === false, '自指对齐数据层失败')
    const result = V.validateViewCombinations(project)
    eq(result.ok, false, '自指对齐组合校验失败')
    deepEq(result.errors, data.errors, '自指对齐忠实保留数据层错误')
    deepEq(result.errors.map((e) => e.code), ['INVALID_REFERENCE'], '自指对齐只报数据层 INVALID_REFERENCE')
  }

  // ---- 规则 3：detail 参与对齐
  {
    const project = projectWithViews([
      baseView('view:front-a', 'front', ['inst:shaft-01'], [100, 200]),
      baseView('view:detail-a', 'detail', ['inst:shaft-01'], [100, 300], {
        scale: { numerator: 2, denominator: 1 },
        detail: { sourceViewRef: 'view:front-a', center: [0, 0], radiusMm: 5 },
        alignment: { viewRef: 'view:front-a', mode: 'sameX' },
      }),
    ])
    ok(validateProject(project).ok, 'detail 声明 alignment 数据层通过（组合层拒绝）')
    const index = viewIndex(project, 'view:detail-a')
    eq(index, 0, 'detail-a 规范化下标 0')
    expectOneFailure(V.validateViewCombinations(project), wantError('UNSUPPORTED_VIEW_COMBINATION', `/views/${index}/alignment`, 'view:detail-a', {
      messageIncludes: ['detail', 'alignment'],
    }), 'detail 声明 alignment 拒绝')
  }
  {
    const project = projectWithViews([
      baseView('view:front-a', 'front', ['inst:shaft-01'], [100, 200]),
      baseView('view:detail-a', 'detail', ['inst:shaft-01'], [300, 300], {
        scale: { numerator: 2, denominator: 1 },
        detail: { sourceViewRef: 'view:front-a', center: [0, 0], radiusMm: 5 },
      }),
      baseView('view:top-b', 'top', ['inst:shaft-01'], [300, 50], { alignment: { viewRef: 'view:detail-a', mode: 'sameX' } }),
    ])
    const index = viewIndex(project, 'view:top-b')
    eq(index, 2, 'top-b 规范化下标 2')
    expectOneFailure(V.validateViewCombinations(project), wantError('UNSUPPORTED_VIEW_COMBINATION', `/views/${index}/alignment/viewRef`, 'view:top-b', {
      messageIncludes: ['view:detail-a', 'detail'],
    }), '对齐到 detail 目标拒绝')
  }
  {
    // 全部适用者都报：detail 声明 alignment + 对齐到 detail 目标 + 对齐环同时成立
    const project = projectWithViews([
      baseView('view:front-a', 'front', ['inst:shaft-01'], [100, 200]),
      baseView('view:detail-a', 'detail', ['inst:shaft-01'], [300, 300], {
        scale: { numerator: 2, denominator: 1 },
        detail: { sourceViewRef: 'view:front-a', center: [0, 0], radiusMm: 5 },
        alignment: { viewRef: 'view:top-b', mode: 'sameX' },
      }),
      baseView('view:top-b', 'top', ['inst:shaft-01'], [300, 50], { alignment: { viewRef: 'view:detail-a', mode: 'sameX' } }),
    ])
    ok(validateProject(project).ok, 'detail 双向对齐数据层通过')
    expectFailure(V.validateViewCombinations(project), [
      wantError('UNSUPPORTED_VIEW_COMBINATION', '/views/0/alignment', 'view:detail-a', { messageIncludes: ['不支持声明 alignment'] }),
      wantError('UNSUPPORTED_VIEW_COMBINATION', '/views/0/alignment/viewRef', 'view:detail-a', { messageIncludes: ['形成环'] }),
      wantError('UNSUPPORTED_VIEW_COMBINATION', '/views/2/alignment/viewRef', 'view:top-b', { messageIncludes: ['view:detail-a'] }),
    ], 'detail 对齐冲突全部适用规则都报（3 条）')
  }

  // ---- 规则 4：放大套放大（规范化下标 /views/1/detail/sourceViewRef）
  {
    const project = projectWithViews([
      baseView('view:front-a', 'front', ['inst:shaft-01'], [100, 200]),
      baseView('view:detail-one', 'detail', ['inst:shaft-01'], [500, 100], {
        scale: { numerator: 2, denominator: 1 },
        detail: { sourceViewRef: 'view:front-a', center: [0, 0], radiusMm: 5 },
      }),
      baseView('view:detail-two', 'detail', ['inst:shaft-01'], [600, 100], {
        scale: { numerator: 3, denominator: 1 },
        detail: { sourceViewRef: 'view:detail-one', center: [0, 0], radiusMm: 5 },
      }),
    ])
    ok(validateProject(project).ok, 'detail-of-detail 数据层通过（结构合法）')
    eq(viewIndex(project, 'view:detail-two'), 1, '规范化后 detail-two 下标 = 1（不是输入顺序的 2）')
    const error = expectOneFailure(V.validateViewCombinations(project), wantError('UNSUPPORTED_VIEW_COMBINATION', '/views/1/detail/sourceViewRef', 'view:detail-two', {
      messageIncludes: ['view:detail-one', 'view:detail-two'],
    }), 'detail-of-detail 等价反例：/views/1/detail/sourceViewRef')
    ok(error.message.startsWith('[UNSUPPORTED_VIEW_COMBINATION] '), 'detail-of-detail 错误前缀')
  }

  // ---- 规则 5：detail 实例非源子集（首个越界元素，仅 1 条）
  {
    const project = projectWithViews([
      baseView('view:front-a', 'front', ['inst:shaft-01'], [100, 200]),
      baseView('view:detail-a', 'detail', ['inst:shaft-01', 'inst:gear-01', 'inst:plate-01'], [500, 100], {
        scale: { numerator: 2, denominator: 1 },
        detail: { sourceViewRef: 'view:front-a', center: [0, 0], radiusMm: 5 },
      }),
    ])
    ok(validateProject(project).ok, 'detail 实例非源子集数据层通过')
    const index = viewIndex(project, 'view:detail-a')
    expectOneFailure(V.validateViewCombinations(project), wantError('UNSUPPORTED_VIEW_COMBINATION', `/views/${index}/instanceRefs/1`, 'view:detail-a', {
      messageIncludes: ['inst:gear-01', 'view:front-a'],
    }), 'detail 实例非源子集只报首个越界下标 j=1')
  }
  {
    // 下标 0 就越界
    const project = projectWithViews([
      baseView('view:front-a', 'front', ['inst:shaft-01'], [100, 200]),
      baseView('view:detail-a', 'detail', ['inst:gear-01'], [500, 100], {
        scale: { numerator: 2, denominator: 1 },
        detail: { sourceViewRef: 'view:front-a', center: [0, 0], radiusMm: 5 },
      }),
    ])
    const index = viewIndex(project, 'view:detail-a')
    expectOneFailure(V.validateViewCombinations(project), wantError('UNSUPPORTED_VIEW_COMBINATION', `/views/${index}/instanceRefs/0`, 'view:detail-a'), 'detail 实例非源子集 j=0')
  }

  // ---- 规则 6：extent 超界（含斜线浮点）
  {
    const section = (extent) => ({
      kind: 'full', cutLine: { from: [0, 0], to: [3, 4] }, viewDirection: [0, 1], extent,
    })
    const mk = (extent) => projectWithViews([
      baseView('view:section-a', 'section', ['inst:shaft-01'], [400, 200], { section: section(extent) }),
    ])
    ok(V.validateViewCombinations(mk({ fromMm: 0, toMm: 5 })).ok === true, 'extent.toMm 恰好等于 3-4-5 剖切线长通过')
    ok(V.validateViewCombinations(mk({ fromMm: 0, toMm: 5 + 1e-9 * 5 })).ok === true, 'extent.toMm 在相对容差 1e-9·len 内通过')
    ok(V.validateViewCombinations(mk({ fromMm: 2, toMm: 5 })).ok === true, 'extent fromMm>0 且 toMm=len 通过')
    ok(V.validateViewCombinations(mk({ fromMm: 0, toMm: 4.999999 })).ok === true, 'extent 小于剖切线长通过')
    const error = expectOneFailure(V.validateViewCombinations(mk({ fromMm: 0, toMm: 5.000001 })), wantError('UNSUPPORTED_VIEW_COMBINATION', '/views/0/section/extent', 'view:section-a', {
      messageIncludes: ['5.000001'],
      hintIncludes: ['extent'],
    }), 'extent.toMm 超出 1e-6 拒绝')
    ok(error.message.startsWith('[UNSUPPORTED_VIEW_COMBINATION] '), 'extent 错误前缀')
  }
  {
    const length = Math.hypot(80, 80)
    const mk = (extent) => projectWithViews([
      baseView('view:section-oblique', 'section', ['inst:shaft-01'], [400, 200], {
        section: { kind: 'oblique', cutLine: { from: [0, 0], to: [80, 80] }, viewDirection: [1, -1], extent },
      }),
    ])
    ok(V.validateViewCombinations(mk({ fromMm: 20, toMm: length })).ok === true, '斜剖 extent.toMm = hypot(80,80) 通过')
    ok(V.validateViewCombinations(mk({ fromMm: 0, toMm: length + 1e-9 * Math.max(1, length) })).ok === true, '斜剖 extent 在相对容差边界通过')
    expectOneFailure(V.validateViewCombinations(mk({ fromMm: 20, toMm: length + 1e-6 })), wantError('UNSUPPORTED_VIEW_COMBINATION', '/views/0/section/extent', 'view:section-oblique'), '斜剖 extent 超出 1e-6 拒绝')
  }
  {
    // 省略 extent = 整条 cutLine，不报
    const project = projectWithViews([
      baseView('view:section-a', 'section', ['inst:shaft-01'], [400, 200], {
        section: { kind: 'full', cutLine: { from: [0, 0], to: [100, 0] }, viewDirection: [0, 1] },
      }),
    ])
    ok(V.validateViewCombinations(project).ok === true, '省略 extent 视为整条 cutLine，不报')
  }

  // ---- 规则 7：localBoundary 合法通过、自交/退化/坏点映射 geometry 码
  {
    const mk = (points) => projectWithViews([
      baseView('view:section-local', 'section', ['inst:shaft-01'], [400, 200], {
        section: { kind: 'local', cutLine: { from: [0, 0], to: [100, 0] }, viewDirection: [0, 1], localBoundary: { points } },
      }),
    ])
    ok(V.validateViewCombinations(mk(rect(20, 0, 60, 30))).ok === true, 'localBoundary 合法矩形通过')
    const cases = [
      ['自交（蝴蝶结）', [[0, 0], [10, 10], [10, 0], [0, 10]], 'GEOMETRY_SELF_INTERSECTION'],
      ['退化（共线）', [[0, 0], [5, 0], [10, 0]], 'GEOMETRY_DEGENERATE'],
      ['坏点（重复合并后不足 3 个不同顶点）', [[0, 0], [10, 0], [10, 0], [0, 0]], 'GEOMETRY_INVALID_CONTOUR'],
      ['重复点后仅剩 2 个不同顶点', [[0, 0], [10, 0], [10, 0]], 'GEOMETRY_INVALID_CONTOUR'],
    ]
    for (const [label, points, code] of cases) {
      const project = mk(points)
      ok(validateProject(project).ok, `${label}: 数据层结构通过（几何层拒绝）`)
      const error = expectOneFailure(V.validateViewCombinations(project), wantError(code, '/views/0/section/localBoundary/points', 'view:section-local'), `localBoundary ${label}`)
      ok(error.message.startsWith(`[${code}] `), `${label}: message 以 [${code}] 开头`)
      ok(error.hint.trim().length > 0, `${label}: hint 非空`)
      ok(!(error instanceof Error), `${label}: errors[] 是普通对象而非 GeometryError 实例`)
    }
  }

  // ---- 数据层错误原样保留（视图原始顺序反序不影响规范化下标；不追加组合错误）
  {
    const project = projectWithViews([
      {
        id: 'view:z-bad', kind: 'bogus', instanceRefs: ['inst:plate-01'], origin: [0, 0], rotationDeg: 0,
        scale: { numerator: 1, denominator: 1 }, alignment: { viewRef: 'view:a-bad', mode: 'sameX' },
      },
      {
        id: 'view:a-bad', kind: 'front', instanceRefs: ['inst:missing-01'], origin: [100, 100], rotationDeg: 0,
        scale: { numerator: 1, denominator: 1 }, alignment: { viewRef: 'view:z-bad', mode: 'sameY' },
      },
    ])
    const data = validateProject(project)
    ok(data.ok === false, '数据层确已失败')
    ok(data.errors.length >= 2, '数据层多条错误')
    const result = V.validateViewCombinations(project)
    eq(result.ok, false, '数据层失败时 ok:false')
    deepEq(result.errors, data.errors, '数据层错误原样保留（不追加、不删改、不重排）')
    eq(result.errorCount, data.errors.length, 'errorCount = 数据层 errors.length')
    eq(result.projectHash, data.projectHash, 'projectHash 保留')
    eq(result.projectId, data.projectId, 'projectId 保留')
    ok(!Object.hasOwn(result, 'counts'), '失败结果不带 counts')
    const rawText = JSON.stringify(result.errors)
    deepEq(JSON.parse(rawText), data.errors, '数据层错误 JSON 往返一致')
    // 数据层错误路径按规范化下标（a-bad=0, z-bad=1）
    ok(data.errors.some((e) => e.code === 'INVALID_FIELD_VALUE' && e.path === '/views/1/kind'), '按规范化下标：未知 kind 在 z-bad 的 /views/1/kind')
    ok(data.errors.some((e) => e.code === 'DANGLING_REFERENCE' && e.path === '/views/0/instanceRefs/0'), '按规范化下标：悬空实例在 a-bad 的 /views/0/instanceRefs/0')
    ok(!data.errors.some((e) => e.code === 'UNSUPPORTED_VIEW_COMBINATION'), '数据层失败时不追加视图组合错误（环/不一致不报）')
    // 声明校验/描述构造直接沿用其错误
    const vvd = V.validateVisibleDeclarations(project, [])
    expectFailure(vvd, data.errors.map((e) => ({ code: e.code, path: e.path, objectId: Object.hasOwn(e, 'objectId') ? e.objectId : null })), '项目不合法时 validateVisibleDeclarations 原样返回数据层错误（不噪声）')
    const built = V.buildViewDescription(project, [])
    ok(built.ok === false && !Object.hasOwn(built, 'description'), '项目不合法时 build 失败且无 description')
    deepEq(built.errors, vvd.errors, 'build 原样返回声明校验失败对象')
  }

  // ---- 多错误并存：确定性、排序、等价输入一致
  {
    const project = multiErrorProject()
    ok(validateProject(project).ok === true, '多错误工程数据层合法')
    const expected = [
      wantError('UNSUPPORTED_VIEW_COMBINATION', '/views/1/alignment', 'view:b-top', { messageIncludes: ['view:a-front', 'sameX'] }),
      wantError('UNSUPPORTED_VIEW_COMBINATION', '/views/2/alignment', 'view:c-end', { messageIncludes: ['view:b-top', 'sameX'] }),
      wantError('UNSUPPORTED_VIEW_COMBINATION', '/views/3/alignment', 'view:d-detail-one', { messageIncludes: ['origin', 'sameY'] }),
      wantError('UNSUPPORTED_VIEW_COMBINATION', '/views/3/alignment', 'view:d-detail-one', { messageIncludes: ['不支持声明 alignment'] }),
      wantError('UNSUPPORTED_VIEW_COMBINATION', '/views/3/instanceRefs/1', 'view:d-detail-one', { messageIncludes: ['inst:gear-01'] }),
      wantError('UNSUPPORTED_VIEW_COMBINATION', '/views/4/detail/sourceViewRef', 'view:e-detail-two'),
      wantError('UNSUPPORTED_VIEW_COMBINATION', '/views/5/section/extent', 'view:f-section'),
      wantError('GEOMETRY_SELF_INTERSECTION', '/views/6/section/localBoundary/points', 'view:g-local'),
    ]
    const first = V.validateViewCombinations(project)
    expectFailure(first, expected, '多错误工程：8 条且各适用规则都报')
    eq(first.errorCount, 8, '多错误工程 errorCount = 8')
    const second = V.validateViewCombinations(project)
    eq(JSON.stringify(second), JSON.stringify(first), '同一输入重复调用结果逐字节相同')
    deepEq(second.errors, sortErrors(second.errors), '多错误已按 sortErrors 排序')
    const permuted = equivalentPermutedProject(project)
    ok(projectHash(permuted) === projectHash(project), '多错误工程等价输入 projectHash 相同')
    const permutedResult = V.validateViewCombinations(permuted)
    eq(JSON.stringify(permutedResult.errors), JSON.stringify(first.errors), '顶层键序/身份数组顺序不影响错误集合与排序')
  }

  // ---- 环成员豁免规则 1（D-11-02 / N-VIEW-01 冻结期望 errorCount=1）
  {
    // 等价反例：双视图互指成环，且二者 origin 也不满足 sameY（80 vs 160）→ 只报环错误
    const project = projectWithViews([
      baseView('view:front', 'front', ['inst:plate-01'], [80, 80], { alignment: { viewRef: 'view:top', mode: 'sameY' } }),
      baseView('view:top', 'top', ['inst:plate-01'], [80, 160], { alignment: { viewRef: 'view:front', mode: 'sameY' } }),
    ])
    ok(validateProject(project).ok === true, '对齐环且 origin 不等的工程数据层通过')
    const vc = V.validateViewCombinations(project)
    expectOneFailure(vc, wantError('UNSUPPORTED_VIEW_COMBINATION', '/views/0/alignment/viewRef', 'view:front', {
      messageIncludes: ['view:front', 'view:top'],
    }), '环成员 origin 也不满足 sameY：只报 1 条环错误（errorCount=1）')
    eq(vc.errorCount, 1, '对齐环冻结期望 errorCount = 1')
    ok(!vc.errors.some((e) => e.path === '/views/0/alignment' || e.path === '/views/1/alignment'), '环成员不追加 /alignment 的对齐不一致错误')
  }
  {
    // 不在任何环上的尾链视图仍报 mismatch；环成员只保留环错误
    const project = projectWithViews([
      baseView('view:a-front', 'front', ['inst:plate-01'], [0, 200], { alignment: { viewRef: 'view:b-top', mode: 'sameY' } }),
      baseView('view:b-top', 'top', ['inst:plate-01'], [10, 100], { alignment: { viewRef: 'view:c-end', mode: 'sameY' } }),
      baseView('view:c-end', 'end', ['inst:plate-01'], [20, 100], { alignment: { viewRef: 'view:b-top', mode: 'sameY' } }),
    ])
    ok(validateProject(project).ok === true, '尾链 + 环工程数据层通过')
    expectFailure(V.validateViewCombinations(project), [
      wantError('UNSUPPORTED_VIEW_COMBINATION', '/views/0/alignment', 'view:a-front', { messageIncludes: ['origin', 'sameY'] }),
      wantError('UNSUPPORTED_VIEW_COMBINATION', '/views/1/alignment/viewRef', 'view:b-top'),
    ], '不在环上的尾链视图仍报规则 1 mismatch；环 {b,c} 只报 1 条环错误（共 2 条）')
  }
  {
    // 环上的 detail 仍报规则 3 的 detail 对齐错误；仅规则 1 mismatch 被环豁免
    const project = projectWithViews([
      baseView('view:detail-a', 'detail', ['inst:shaft-01'], [300, 300], {
        scale: { numerator: 2, denominator: 1 },
        detail: { sourceViewRef: 'view:front-a', center: [0, 0], radiusMm: 5 },
        alignment: { viewRef: 'view:top-b', mode: 'sameX' },
      }),
      baseView('view:front-a', 'front', ['inst:shaft-01'], [100, 200]),
      baseView('view:top-b', 'top', ['inst:shaft-01'], [100, 50], { alignment: { viewRef: 'view:detail-a', mode: 'sameX' } }),
    ])
    ok(validateProject(project).ok === true, 'detail 在环上工程数据层通过')
    expectFailure(V.validateViewCombinations(project), [
      wantError('UNSUPPORTED_VIEW_COMBINATION', '/views/0/alignment', 'view:detail-a', { messageIncludes: ['不支持声明 alignment'] }),
      wantError('UNSUPPORTED_VIEW_COMBINATION', '/views/0/alignment/viewRef', 'view:detail-a', { messageIncludes: ['形成环'] }),
      wantError('UNSUPPORTED_VIEW_COMBINATION', '/views/2/alignment/viewRef', 'view:top-b', { messageIncludes: ['view:detail-a'] }),
    ], '环上 detail 仍报规则 3 的 detail 对齐错误；仅规则 1 mismatch 被环豁免（3 条）')
  }
})

// =========================================================================== shared fixtures for later groups
/** 等价输入：身份集合数组逆序 + 所有对象键序反转（不改 instanceRefs 等有语义数组的顺序）。 */
function equivalentPermutedProject(project) {
  const p = structuredClone(project)
  for (const key of ['sources', 'partDefinitions', 'instances', 'mates', 'constraints', 'views', 'annotations', 'technicalRequirements']) {
    if (Array.isArray(p[key])) p[key].reverse()
  }
  return reverseObjectKeys(p)
}

/** 多错误并存的组合负例（数据层合法；规范化下标 a-front=0 … g-local=6）。 */
function multiErrorProject() {
  return projectWithViews([
    baseView('view:a-front', 'front', ['inst:plate-01', 'inst:shaft-01'], [100, 200]),
    baseView('view:b-top', 'top', ['inst:plate-01'], [150, 60], { alignment: { viewRef: 'view:a-front', mode: 'sameX' } }),
    baseView('view:c-end', 'end', ['inst:plate-01'], [100, 80], { alignment: { viewRef: 'view:b-top', mode: 'sameX' } }),
    baseView('view:d-detail-one', 'detail', ['inst:shaft-01', 'inst:gear-01'], [500, 100], {
      scale: { numerator: 2, denominator: 1 },
      detail: { sourceViewRef: 'view:a-front', center: [0, 0], radiusMm: 5 },
      alignment: { viewRef: 'view:a-front', mode: 'sameY' },
    }),
    baseView('view:e-detail-two', 'detail', ['inst:shaft-01'], [650, 100], {
      scale: { numerator: 3, denominator: 1 },
      detail: { sourceViewRef: 'view:d-detail-one', center: [0, 0], radiusMm: 5 },
    }),
    baseView('view:f-section', 'section', ['inst:shaft-01'], [400, 200], {
      section: { kind: 'full', cutLine: { from: [0, 0], to: [3, 4] }, viewDirection: [0, 1], extent: { fromMm: 0, toMm: 6 } },
    }),
    baseView('view:g-local', 'section', ['inst:shaft-01'], [420, 100], {
      section: {
        kind: 'local', cutLine: { from: [0, 0], to: [10, 0] }, viewDirection: [0, 1],
        localBoundary: { points: [[0, 0], [10, 10], [10, 0], [0, 10]] },
      },
    }),
  ])
}

// =========================================================================== G06 positive declarations + description
function assertCanonicalRing(ring, counterClockwise, label) {
  ok(Array.isArray(ring) && ring.length >= 3, `${label}: 环至少 3 顶点`)
  ok(ring.every((point) => Array.isArray(point) && point.length === 2
    && typeof point[0] === 'number' && Number.isFinite(point[0])
    && typeof point[1] === 'number' && Number.isFinite(point[1])), `${label}: 点均为有限二元数`)
  const area = signedArea(ring)
  if (counterClockwise) ok(area > 0, `${label}: CCW（有向面积 > 0）`)
  else ok(area < 0, `${label}: CW（有向面积 < 0）`)
  for (let i = 0; i < ring.length; i += 1) {
    const next = ring[(i + 1) % ring.length]
    ok(!(ring[i][0] === next[0] && ring[i][1] === next[1]), `${label}: 无相邻重复点（含首尾闭合）`)
  }
  let min = 0
  for (let i = 1; i < ring.length; i += 1) {
    if (ring[i][0] < ring[min][0] || (ring[i][0] === ring[min][0] && ring[i][1] < ring[min][1])) min = i
  }
  eq(min, 0, `${label}: 起点为字典序最小点`)
  deepEq(ring, normalizeContour(ring, { orientation: counterClockwise ? 'ccw' : 'cw' }), `${label}: 与内核规范输出一致`)
}

group('G06 可见件声明正例 + view-description/1 文档字段（9 视图/五类剖切/detail/多实例）', () => {
  const project = suiteProject()
  const normalized = normalizeProject(project)
  const decls = suiteDecls()
  eq(decls.length, 13, '全套声明 = 13 条（9 视图 × 各自 instanceRefs）')
  const declBefore = clone(decls)
  const vvd = V.validateVisibleDeclarations(project, decls)
  deepEq(vvd, { ok: true, errorCount: 0, errors: [] }, 'validateVisibleDeclarations 成功形状')
  const built = V.buildViewDescription(project, decls)
  ok(built.ok === true, 'buildViewDescription 成功')
  deepEq(Object.keys(built).sort(), ['description', 'ok'], '成功结果只有 ok/description')
  const doc = built.description
  deepEq(Object.keys(doc), ['schema', 'specVersion', 'units', 'projectId', 'projectHash', 'views'], '文档根字段与顺序')
  eq(doc.schema, 'view-description/1', 'schema')
  eq(doc.specVersion, '1.0', 'specVersion')
  eq(doc.units, 'mm', 'units')
  eq(doc.projectId, 'suite-view', 'projectId')
  eq(doc.projectHash, projectHash(project), 'projectHash = projectHash(normalizeProject)')
  eq(doc.projectHash, validateProject(project).projectHash, 'projectHash 与数据层一致')
  const normalizedIds = normalized.views.map((view) => view.id)
  deepEq(doc.views.map((view) => view.viewRef), normalizedIds, 'views 顺序 = 规范化项目 views 顺序')
  deepEq(normalizedIds, ['view:detail-a', 'view:end', 'view:front', 'view:section-full', 'view:section-half', 'view:section-local', 'view:section-oblique', 'view:section-removed', 'view:top'], '规范化 views 顺序（按 id）')
  eq(doc.views.length, 9, '9 个 ViewEntry')
  expectCleanJson(doc, 'description')

  for (const entry of doc.views) {
    ok(typeof entry.kind === 'string', `${entry.viewRef}: kind`)
    ok(Array.isArray(entry.origin) && entry.origin.length === 2, `${entry.viewRef}: origin 二元`)
    ok(entry.rotationDeg >= 0 && entry.rotationDeg < 360, `${entry.viewRef}: rotationDeg ∈ [0,360)`)
    ok(Number.isInteger(entry.scale.numerator) && Number.isInteger(entry.scale.denominator), `${entry.viewRef}: scale 为正整数比`)
    eq(entry.factor, entry.scale.numerator / entry.scale.denominator, `${entry.viewRef}: factor = numerator/denominator`)
    ok(!Object.hasOwn(entry, 'label') || (typeof entry.label === 'string' && entry.label.length > 0), `${entry.viewRef}: label 可选非空字符串`)
    ok(Array.isArray(entry.visibleParts), `${entry.viewRef}: visibleParts 数组`)
    deepEq(entry.visibleParts.map((part) => part.instanceRef), normalized.views.find((view) => view.id === entry.viewRef).instanceRefs, `${entry.viewRef}: visibleParts 顺序 = instanceRefs 顺序`)
  }

  const [detailV, endV, frontV, fullV, halfV, localV, obliqueV, removedV, topV] = doc.views

  // ---- detail 视图
  eq(detailV.kind, 'detail', 'detailV.kind')
  eq(detailV.label, 'I', 'detailV.label')
  deepEq(detailV.detail, {
    sourceViewRef: 'view:front', sourceViewKind: 'front', center: [30, 20], radiusMm: 12, sheetRadiusMm: 24,
  }, 'detail 字段（sheetRadiusMm = radiusMm × factor）')
  deepEq(Object.keys(detailV.detail), ['sourceViewRef', 'sourceViewKind', 'center', 'radiusMm', 'sheetRadiusMm'], 'detail 字段集合')
  deepEq(detailV.origin, [620, 200], 'detailV.origin')
  deepEq(detailV.scale, { numerator: 2, denominator: 1 }, 'detailV.scale')
  eq(detailV.factor, 2, 'detailV.factor')
  ok(!Object.hasOwn(detailV, 'alignment') && !Object.hasOwn(detailV, 'section'), 'detail 不带 alignment/section')
  deepEq(detailV.visibleParts.map((part) => part.instanceRef), ['inst:shaft-01'], 'detailV 可见实例')

  // ---- end 视图（sameY 对齐）
  eq(endV.kind, 'end', 'endV.kind')
  ok(!Object.hasOwn(endV, 'label'), '无 label 时不输出 label 字段')
  deepEq(endV.alignment, { viewRef: 'view:front', mode: 'sameY', axis: 'y', coordinate: 200 }, 'sameY → axis y / coordinate = origin[1]')
  deepEq(endV.scale, { numerator: 3, denominator: 1 }, 'endV.scale 3:1')
  eq(endV.factor, 3, 'endV.factor 3')
  ok(!Object.hasOwn(endV, 'section') && !Object.hasOwn(endV, 'detail'), 'end 不带 section/detail')

  // ---- front 视图（3 个可见件）
  eq(frontV.kind, 'front', 'frontV.kind')
  eq(frontV.label, '主视图', 'frontV.label')
  ok(!Object.hasOwn(frontV, 'alignment') && !Object.hasOwn(frontV, 'section') && !Object.hasOwn(frontV, 'detail'), 'front 无 alignment/section/detail')
  deepEq(frontV.origin, [100, 200], 'frontV.origin')
  eq(frontV.rotationDeg, 0, 'frontV.rotationDeg')
  deepEq(frontV.scale, { numerator: 1, denominator: 1 }, 'frontV.scale')
  eq(frontV.factor, 1, 'frontV.factor')
  deepEq(frontV.visibleParts.map((part) => part.instanceRef), ['inst:plate-01', 'inst:shaft-01', 'inst:gear-01'], 'front 多实例声明顺序')
  eq(frontV.visibleParts.length, 3, 'front 3 个可见件')

  const normalizedFront = normalized.views.find((view) => view.id === 'view:front')
  const ir = projectToIR(project)
  for (const part of frontV.visibleParts) {
    deepEq(Object.keys(part), ['instanceRef', 'partRef', 'owner', 'transform', 'outer', 'outerAreaMm2', 'materialFaces', 'hidden'], 'VisiblePartEntry 字段/顺序')
    const instance = normalized.instances.find((item) => item.id === part.instanceRef)
    eq(part.owner, part.instanceRef, 'owner = instanceRef')
    eq(part.partRef, instance.partRef, 'partRef = 实例的 partRef')
    deepEq(part.transform, V.toIRPlacement(normalizedFront, instance).transform, `${part.instanceRef}: transform 与 toIRPlacement 全等`)
    assertCanonicalRing(part.outer, true, `${part.instanceRef}.outer`)
    const outerArea = Math.abs(signedArea(GEOM[part.partRef].outer))
    close(part.outerAreaMm2, outerArea, 1e-9, `${part.instanceRef}: outerAreaMm2 = 外轮廓面积`)
    eq(part.materialFaces.length, GEOM[part.partRef].faces.length, `${part.instanceRef}: materialFaces 数量保持`)
    eq(part.hidden.length, GEOM[part.partRef].hidden.length, `${part.instanceRef}: hidden 数量保持`)
    for (const region of [...part.materialFaces, ...part.hidden]) {
      deepEq(Object.keys(region), ['outer', 'holes', 'areaMm2'], '区域字段/顺序')
      ok(Array.isArray(region.holes), 'holes 总是数组')
      assertCanonicalRing(region.outer, true, `${part.instanceRef}.region.outer`)
      for (const hole of region.holes) assertCanonicalRing(hole, false, `${part.instanceRef}.region.hole`)
      const kernelRegion = normalizeRegion(region.outer, region.holes)
      deepEq(region.outer, kernelRegion.outer, 'region.outer 与 normalizeRegion 一致')
      deepEq(region.holes, kernelRegion.holes, 'region.holes 与 normalizeRegion 一致')
      close(region.areaMm2, kernelRegion.area, 1e-9, `${part.instanceRef}: areaMm2 = 净面积`)
    }
  }
  // 具体规范值（多实例）
  const [plateVP, shaftVP, gearVP] = frontV.visibleParts
  deepEq(plateVP.outer, [[0, 0], [60, 0], [60, 40], [0, 40]], 'plate outer CCW 规范环')
  eq(plateVP.outerAreaMm2, 2400, 'plate outerAreaMm2=2400')
  deepEq(plateVP.materialFaces[0].outer, [[5, 5], [25, 5], [25, 15], [5, 15]], 'plate 材料面外环 CCW')
  deepEq(plateVP.materialFaces[0].holes, [[[10, 8], [10, 12], [15, 12], [15, 8]]], 'plate 孔 CW 规范环（起点最小）')
  eq(plateVP.materialFaces[0].areaMm2, 180, 'plate 材料面净面积 200−20=180')
  deepEq(plateVP.hidden[0].outer, [[40, 20], [50, 20], [50, 30], [40, 30]], 'plate hidden 规范环')
  eq(plateVP.hidden[0].areaMm2, 100, 'plate hidden 面积 100')
  deepEq(plateVP.transform, { translate: [100, 200], rotationDeg: 0, scale: 1 }, 'plate transform（1:1 rot0）')
  deepEq(shaftVP.outer, [[-20, -5], [20, -5], [20, 5], [-20, 5]], 'shaft outer 规范环（负坐标/字典序起点）')
  eq(shaftVP.outerAreaMm2, 400, 'shaft outerAreaMm2=400')
  eq(shaftVP.materialFaces[0].areaMm2, 60, 'shaft 材料面面积 60')
  eq(shaftVP.hidden[0].areaMm2, 32, 'shaft hidden 面积 32')
  // shaft instance position [30,20]、rot90：rotationDeg = view.rot + inst.rot = 90；translate 只由 view 旋转作用
  deepEq(shaftVP.transform, { translate: [130, 220], rotationDeg: 90, scale: 1 }, 'shaft transform（view rot0 下 translate=origin+position，rotationDeg 90）')
  deepEq(gearVP.outer, [[-10, -10], [10, -10], [10, 10], [-10, 10]], 'gear outer 规范环')
  eq(gearVP.outerAreaMm2, 400, 'gear outerAreaMm2=400')
  eq(gearVP.materialFaces[0].holes.length, 1, 'gear 材料面带 1 孔')
  eq(gearVP.materialFaces[0].areaMm2, 108, 'gear 材料面净面积 144−36=108')
  eq(gearVP.hidden[0].areaMm2, 16, 'gear hidden 面积 16')
  // gear instance position [70,20]、rot270：rotationDeg = 0 + 270 = 270；translate = [100+70, 200+20]
  deepEq(gearVP.transform, { translate: [170, 220], rotationDeg: 270, scale: 1 }, 'gear transform（view rot0，rotationDeg 270）')

  // ---- 五类剖切描述
  eq(fullV.section.kind, 'full', 'full.kind')
  deepEq(fullV.section.cutLine, { from: [0, 0], to: [100, 0] }, 'full.cutLine')
  eq(fullV.section.cutLengthMm, 100, 'full.cutLengthMm')
  deepEq(fullV.section.cutDirection, [1, 0], 'full.cutDirection 单位向量')
  deepEq(fullV.section.viewDirection, { vector: [0, 1], unit: [0, 1] }, 'full.viewDirection 原值+单位')
  ok(!Object.hasOwn(fullV.section, 'extent'), 'full 无 extent')
  ok(!Object.hasOwn(fullV.section, 'halfSide'), 'full 无 halfSide')
  ok(!Object.hasOwn(fullV.section, 'localBoundary'), 'full 无 localBoundary')
  deepEq(fullV.section.effectiveCut, { from: [0, 0], to: [100, 0], lengthMm: 100 }, 'full.effectiveCut = 整条 cutLine')
  deepEq(fullV.visibleParts.map((part) => part.instanceRef), ['inst:shaft-01', 'inst:gear-01'], 'full 视图 2 个可见件')

  eq(halfV.section.kind, 'half', 'half.kind')
  eq(halfV.section.halfSide, 'left', 'half.halfSide')
  deepEq(halfV.section.extent, { fromMm: 0, toMm: 100 }, 'half.extent')
  deepEq(halfV.section.effectiveCut, { from: [0, 0], to: [100, 0], lengthMm: 100 }, 'half.effectiveCut（extent 全段）')
  ok(!Object.hasOwn(halfV.section, 'localBoundary'), 'half 无 localBoundary')

  eq(localV.section.kind, 'local', 'local.kind')
  ok(!Object.hasOwn(localV.section, 'halfSide'), 'local 无 halfSide')
  ok(!Object.hasOwn(localV.section, 'extent'), 'local 无 extent')
  deepEq(localV.section.cutLine, { from: [20, 0], to: [80, 0] }, 'local.cutLine')
  eq(localV.section.cutLengthMm, 60, 'local.cutLengthMm')
  deepEq(localV.section.cutDirection, [1, 0], 'local.cutDirection')
  deepEq(localV.section.effectiveCut, { from: [20, 0], to: [80, 0], lengthMm: 60 }, 'local.effectiveCut = cutLine')
  deepEq(localV.section.localBoundary, { points: [[20, 0], [80, 0], [80, 30], [20, 30]], areaMm2: 1800 }, 'local.localBoundary 规范化点列 + 面积')
  assertCanonicalRing(localV.section.localBoundary.points, true, 'localBoundary.points')
  deepEq(localV.section.localBoundary.points, normalizeContour(rect(20, 0, 60, 30)), 'localBoundary = normalizeContour(rect)')

  eq(obliqueV.section.kind, 'oblique', 'oblique.kind')
  deepEq(obliqueV.section.cutLine, { from: [0, 0], to: [80, 80] }, 'oblique.cutLine')
  eq(obliqueV.section.cutLengthMm, Math.hypot(80, 80), 'oblique.cutLengthMm = hypot(80,80)')
  close(obliqueV.section.cutDirection[0], 80 / Math.hypot(80, 80), 1e-15, 'oblique.cutDirection[0]')
  close(obliqueV.section.cutDirection[1], 80 / Math.hypot(80, 80), 1e-15, 'oblique.cutDirection[1]')
  close(Math.hypot(...obliqueV.section.cutDirection), 1, 1e-15, 'cutDirection 单位长度')
  deepEq(obliqueV.section.viewDirection.vector, [1, -1], 'oblique.viewDirection.vector 原值不改')
  close(obliqueV.section.viewDirection.unit[0], 1 / Math.SQRT2, 1e-15, 'oblique.viewDirection.unit[0]')
  close(obliqueV.section.viewDirection.unit[1], -1 / Math.SQRT2, 1e-15, 'oblique.viewDirection.unit[1]')
  deepEq(obliqueV.section.extent, { fromMm: 10, toMm: 100 }, 'oblique.extent')
  eq(obliqueV.section.effectiveCut.lengthMm, 90, 'oblique.effectiveCut.lengthMm = toMm − fromMm')
  deepEq(obliqueV.section.effectiveCut.from, [obliqueV.section.cutDirection[0] * 10, obliqueV.section.cutDirection[1] * 10], 'oblique.effectiveCut.from = cutFrom + u×fromMm')
  deepEq(obliqueV.section.effectiveCut.to, [obliqueV.section.cutDirection[0] * 100, obliqueV.section.cutDirection[1] * 100], 'oblique.effectiveCut.to = cutFrom + u×toMm')
  ok(!Object.hasOwn(obliqueV.section, 'halfSide') && !Object.hasOwn(obliqueV.section, 'localBoundary'), 'oblique 无 halfSide/localBoundary')

  eq(removedV.section.kind, 'removed', 'removed.kind')
  deepEq(removedV.section.cutLine, { from: [10, 0], to: [10, 20] }, 'removed.cutLine')
  eq(removedV.section.cutLengthMm, 20, 'removed.cutLengthMm')
  deepEq(removedV.section.cutDirection, [0, 1], 'removed.cutDirection')
  deepEq(removedV.section.viewDirection, { vector: [-1, 0], unit: [-1, 0] }, 'removed.viewDirection')
  deepEq(removedV.section.effectiveCut, { from: [10, 0], to: [10, 20], lengthMm: 20 }, 'removed.effectiveCut')
  ok(!Object.hasOwn(removedV.section, 'extent'), 'removed 无 extent')
  ok(!Object.hasOwn(removedV.section, 'halfSide') && !Object.hasOwn(removedV.section, 'localBoundary'), 'removed 无 halfSide/localBoundary')
  eq(removedV.factor, 2, 'removed 视图比例 2:1')

  // ---- top 视图（sameX 对齐 + 1:2 缩小）
  eq(topV.kind, 'top', 'topV.kind')
  deepEq(topV.alignment, { viewRef: 'view:front', mode: 'sameX', axis: 'x', coordinate: 100 }, 'sameX → axis x / coordinate = origin[0]')
  deepEq(topV.scale, { numerator: 1, denominator: 2 }, 'topV.scale 1:2')
  eq(topV.factor, 0.5, 'topV.factor 0.5')
  deepEq(topV.visibleParts.map((part) => part.instanceRef), ['inst:plate-01', 'inst:shaft-01'], 'topV 可见实例顺序')
  deepEq(topV.visibleParts[0].transform, { translate: [100, 60], rotationDeg: 0, scale: 0.5 }, 'topV plate transform（scale 0.5）')
  deepEq(topV.visibleParts[1].transform.translate, [100 + 0.5 * 30, 60 + 0.5 * 20], 'topV shaft translate = origin + s·position（view rot0）')
  eq(topV.visibleParts[1].transform.rotationDeg, 90, 'topV shaft rotationDeg = 0+90')
  eq(topV.visibleParts[1].transform.scale, 0.5, 'topV shaft transform.scale = factor')
  ok(!Object.hasOwn(topV, 'label'), 'top 无 label 字段')

  // ---- 每个 view×instance 的 transform 与 projectToIR 逐位一致
  eq(ir.elements.length, 13, 'projectToIR 为 13 个 view×instance 各产出 1 个 polyline')
  let cursor = 0
  for (const nv of normalized.views) {
    const dv = doc.views.find((view) => view.viewRef === nv.id)
    for (const ref of nv.instanceRefs) {
      const vp = dv.visibleParts.find((part) => part.instanceRef === ref)
      deepEq(vp.transform, ir.elements[cursor].transform, `IR transform 逐位一致（${nv.id}/${ref}）`)
      eq(vp.owner, ref, 'owner = inst id')
      cursor += 1
    }
  }
  eq(cursor, ir.elements.length, '全部 13 个 IR 元素均被对照')
  deepEq(decls, declBefore, 'buildViewDescription/validateVisibleDeclarations 不修改 visibleParts')
})

group('G06b 声明规范化：外轮廓 CCW/孔 CW/去重/闭合尾点/区域顺序/旋转与比例归一', () => {
  const project = projectWithViews([
    baseView('view:front-z', 'front', ['inst:plate-01', 'inst:shaft-01'], [-0, 120.5], {
      rotationDeg: 450, scale: { numerator: 4, denominator: 2 },
    }),
  ])
  const plateOuter = [[0, 40], [60, 40], [60, 40], [60, 0], [0, 0], [0, 40]] // CW + 相邻重复 + 闭合尾点
  const decls = [
    decl('view:front-z', 'inst:plate-01', 'part:plate-a', plateOuter, [
      { outer: [[10, 10], [10, 20], [20, 20], [20, 10]], holes: [[[12, 12], [12, 12], [12, 14], [14, 14], [14, 12], [12, 12]]] },
      { outer: rect(40, 5, 10, 10) },
    ], []),
    decl('view:front-z', 'inst:shaft-01', 'part:shaft-a', [[-20, -5], [20, -5], [20, 5], [-20, 5], [-20, -5]], [], [
      { outer: rect(0, 0, 6, 4), holes: [] },
    ]),
  ]
  const snapshot = clone(decls)
  const vvd = V.validateVisibleDeclarations(project, decls)
  ok(vvd.ok === true, '规范化样例声明校验通过')
  const built = V.buildViewDescription(project, decls)
  ok(built.ok === true, '规范化样例 build 通过')
  deepEq(decls, snapshot, '输入声明未被修改（含 CW/重复点原样）')
  const [view] = built.description.views
  deepEq(view.origin, [0, 120.5], 'origin -0→0')
  eq(view.rotationDeg, 90, 'rotationDeg 450→90')
  deepEq(view.scale, { numerator: 2, denominator: 1 }, 'scale 4/2 约分为 2/1')
  eq(view.factor, 2, 'factor = 2')
  ok(!Object.hasOwn(view, 'label'), '无 label 不输出')
  deepEq(view.visibleParts.map((part) => part.instanceRef), ['inst:plate-01', 'inst:shaft-01'], 'visibleParts 按 instanceRefs 顺序')

  const [plate, shaft] = view.visibleParts
  deepEq(plate.outer, [[0, 0], [60, 0], [60, 40], [0, 40]], 'CW/重复/闭合尾点 → CCW 规范 4 顶点')
  eq(plate.outer.length, 4, '相邻重复与闭合尾点均去除')
  eq(plate.outerAreaMm2, 2400, 'outerAreaMm2 2400')
  assertCanonicalRing(plate.outer, true, 'plate.outer')
  // 区域顺序保持输入：先带孔面（面积 96），后无孔面（holes 省略 → []）
  deepEq(plate.materialFaces.map((region) => region.areaMm2), [96, 100], 'materialFaces 保持输入顺序且 holes 省略=[]')
  deepEq(plate.materialFaces[0].outer, [[10, 10], [20, 10], [20, 20], [10, 20]], '区域外环 CW 输入 → CCW 规范')
  deepEq(plate.materialFaces[0].holes, [[[12, 12], [12, 14], [14, 14], [14, 12]]], '孔 → CW 规范（去重/去闭合尾点/最小起点）')
  assertCanonicalRing(plate.materialFaces[0].outer, true, 'materialFaces[0].outer')
  assertCanonicalRing(plate.materialFaces[0].holes[0], false, 'materialFaces[0].holes[0]')
  deepEq(plate.materialFaces[1].holes, [], 'holes 省略 → 输出 []')
  eq(plate.materialFaces[1].areaMm2, 100, '第二个面无孔面积 100')
  deepEq(plate.hidden, [], 'hidden 显式 [] 保留为空数组')
  deepEq(plate.transform, V.toIRPlacement(normalizeProject(project).views[0], normalizeProject(project).instances.find((item) => item.id === 'inst:plate-01')).transform, 'plate transform 与 toIRPlacement 全等')
  deepEq(plate.transform, { translate: [0, 120.5], rotationDeg: 90, scale: 2 }, 'plate transform 数值（rot90 → [-0,0]→0）')
  deepEq(shaft.outer, [[-20, -5], [20, -5], [20, 5], [-20, 5]], 'shaft outer 去闭合尾点 → 规范环')
  deepEq(shaft.materialFaces, [], 'materialFaces 显式 [] 保留为空数组')
  eq(shaft.hidden.length, 1, 'shaft hidden 1 项')
  deepEq(shaft.hidden[0].outer, [[0, 0], [6, 0], [6, 4], [0, 4]], 'shaft hidden 规范环')
  eq(shaft.hidden[0].holes.length, 0, 'shaft hidden holes=[]')
  eq(shaft.hidden[0].areaMm2, 24, 'shaft hidden 面积 24')
  eq(shaft.outerAreaMm2, 400, 'shaft outerAreaMm2 400')
  // 完整描述确定性 + 往返
  const text = V.serializeViewDescription(built.description)
  deepEq(JSON.parse(text), built.description, '规范序列化往返深等')
  eq(JSON.stringify(built.description), JSON.stringify(built.description), '重复读取稳定')
})

// =========================================================================== G07 declaration negatives
group('G07 可见件声明反例：覆盖/引用/字段/区域/几何/包含/配额（精确 code/path/objectId）', () => {
  const VID = 'view:front-a'
  const incomplete = (path, objectId, extra = {}) => wantError('DRAWING_DATA_INCOMPLETE', path, objectId, extra)
  const fail = (decls, expected, label, project) => {
    const target = project || miniSetup().project
    const result = V.validateVisibleDeclarations(target, decls)
    expectFailure(result, expected, label)
    const built = V.buildViewDescription(target, decls)
    expectFailure(built, expected, `build：${label}`)
    deepEq(built.errors, result.errors, `build 与 validate 错误一致：${label}`)
    return result.errors[0]
  }

  // ---- 参数/元素形状
  for (const badValue of [null, undefined, {}, 'x', 5, true]) {
    const { project } = miniSetup()
    const result = V.validateVisibleDeclarations(project, badValue)
    expectOneFailure(result, wantError('INVALID_FIELD_TYPE', '/visibleParts', null), `visibleParts 非数组（${String(badValue)}）`)
    const built = V.buildViewDescription(project, badValue)
    expectFailure(built, [wantError('INVALID_FIELD_TYPE', '/visibleParts', null)], `build：visibleParts 非数组（${String(badValue)}）`)
  }
  for (const badValue of [null, [], 'x', 5, true]) {
    const { decls } = miniSetup()
    fail([...decls, badValue], [wantError('INVALID_FIELD_TYPE', '/visibleParts/2', null)], `声明元素非普通对象（${JSON.stringify(badValue)}）`)
  }
  {
    const { decls } = miniSetup()
    const withDate = [...decls, new Date(0)]
    fail(withDate, [wantError('INVALID_FIELD_TYPE', '/visibleParts/2', null)], '声明元素为 Date 非普通对象')
  }

  // ---- 覆盖完整性
  {
    const { project } = miniSetup()
    const result = V.validateVisibleDeclarations(project, [])
    expectFailure(result, [
      incomplete('/visibleParts', VID, { messageIncludes: ['inst:plate-01', VID] }),
      incomplete('/visibleParts', VID, { messageIncludes: ['inst:shaft-01', VID] }),
    ], '显式空 visibleParts：每个缺失 (view, instance) 恰 1 条')
    const built = V.buildViewDescription(project, [])
    ok(built.ok === false && !Object.hasOwn(built, 'description'), '空声明 build 失败且无 description')
    deepEq(built.errors, result.errors, '空声明 build 错误与 validate 一致')
  }
  {
    const { project, decls } = miniSetup()
    expectFailure(V.validateVisibleDeclarations(project, [decls[0]]), [
      incomplete('/visibleParts', VID, { messageIncludes: ['inst:shaft-01', VID] }),
    ], '缺 1 个声明：精确 /visibleParts + objectId')
    expectFailure(V.validateVisibleDeclarations(project, [decls[1]]), [
      incomplete('/visibleParts', VID, { messageIncludes: ['inst:plate-01', VID] }),
    ], '缺另 1 个声明')
  }

  // ---- 重复声明（同一 (viewRef, instanceRef) 第 2 次及以后）
  {
    const { decls } = miniSetup()
    const duplicate = [...decls, clone(decls[0])]
    const error = fail(duplicate, [wantError('INVALID_FIELD_VALUE', '/visibleParts/2', VID, { messageIncludes: ['inst:plate-01'] })], '重复声明第 2 次出现在 /visibleParts/2')
    ok(error.message.startsWith('[INVALID_FIELD_VALUE] '), '重复声明错误前缀')
  }
  {
    const { decls } = miniSetup()
    fail([decls[0], clone(decls[0]), decls[1]], [wantError('INVALID_FIELD_VALUE', '/visibleParts/1', VID)], '重复声明位于中间下标')
  }

  // ---- 多余实例 / 错配 partRef
  {
    const { decls } = miniSetup()
    const extra = decl(VID, 'inst:gear-01', 'part:gear-a', clone(GEOM['part:gear-a'].outer), [], [])
    fail([...decls, extra], [wantError('UNSUPPORTED_VIEW_COMBINATION', '/visibleParts/2/instanceRef', VID, {
      messageIncludes: ['inst:gear-01', VID],
    })], '实例存在但不在该视图 → UNSUPPORTED_VIEW_COMBINATION @ instanceRef')
  }
  {
    // 直接把实例换成不在视图的 gear-01：成员错误 + 原实例缺声明
    const { decls } = miniSetup()
    decls[1].instanceRef = 'inst:gear-01'
    decls[1].partRef = 'part:gear-a'
    fail(decls, [
      wantError('UNSUPPORTED_VIEW_COMBINATION', '/visibleParts/1/instanceRef', VID, { messageIncludes: ['inst:gear-01'] }),
      incomplete('/visibleParts', VID, { messageIncludes: ['inst:shaft-01'] }),
    ], '实例不在视图 + 因此缺失原实例声明（2 条）')
  }
  {
    const { decls } = miniSetup()
    decls[0].partRef = 'part:shaft-a'
    const error = fail(decls, [wantError('INVALID_REFERENCE', '/visibleParts/0/partRef', VID, {
      messageIncludes: ['part:plate-a', 'part:shaft-a'],
    })], 'partRef 与实例 partRef 不一致 → INVALID_REFERENCE @ partRef')
    ok(error.message.startsWith('[INVALID_REFERENCE] '), 'partRef 错配错误前缀')
  }

  // ---- 悬空引用
  {
    const { decls } = miniSetup()
    const badView = { ...clone(decls[0]), viewRef: 'view:ghost-a' }
    fail([...decls, badView], [wantError('DANGLING_REFERENCE', '/visibleParts/2/viewRef', 'view:ghost-a')], '悬空 viewRef → objectId 取语法合法的 viewRef')
  }
  {
    const { decls } = miniSetup()
    const badInstance = { ...clone(decls[0]), instanceRef: 'inst:ghost-a' }
    fail([...decls, badInstance], [wantError('DANGLING_REFERENCE', '/visibleParts/2/instanceRef', VID, { messageIncludes: ['inst:ghost-a'] })], '悬空 instanceRef')
  }
  {
    const { decls } = miniSetup()
    decls[0].partRef = 'part:ghost-a'
    fail(decls, [wantError('DANGLING_REFERENCE', '/visibleParts/0/partRef', VID, { messageIncludes: ['part:ghost-a'] })], '悬空 partRef')
  }

  // ---- 错前缀 / 非法格式 / 超长
  {
    const refCases = [
      ['viewRef', 'front-a', null],
      ['viewRef', 'inst:plate-01', null],
      ['viewRef', 'part:plate-a', null],
      ['viewRef', 'view:Bad Slug', null],
      ['viewRef', `view:${'a'.repeat(64)}`, null],
      ['viewRef', 'view:9bad', null],
      ['instanceRef', 'view:front-a', VID],
      ['instanceRef', 'shaft-01', VID],
      ['instanceRef', 'part:plate-a', VID],
      ['instanceRef', `inst:${'a'.repeat(64)}`, VID],
      ['instanceRef', 'inst:Bad', VID],
      ['partRef', 'inst:shaft-01', VID],
      ['partRef', 'plate-a', VID],
      ['partRef', 'part:Bad Slug', VID],
      ['partRef', `part:${'a'.repeat(64)}`, VID],
    ]
    for (const [field, value, objectId] of refCases) {
      const { decls } = miniSetup()
      if (field === 'partRef') {
        // partRef 改动不破坏 (viewRef, instanceRef) 配对，改已有声明可避免重复声明噪声
        decls[0].partRef = value
        fail(decls, [wantError('INVALID_REFERENCE', '/visibleParts/0/partRef', objectId, { messageIncludes: [field] })], `${field}=${JSON.stringify(value)} → INVALID_REFERENCE`)
      } else {
        const bad = { ...clone(decls[0]), [field]: value }
        fail([...decls, bad], [wantError('INVALID_REFERENCE', `/visibleParts/2/${field}`, objectId, { messageIncludes: [field] })], `${field}=${JSON.stringify(value)} → INVALID_REFERENCE`)
      }
    }
  }

  // ---- 占位词 / 空串 / 纯空白
  {
    const cases = [
      ['viewRef', 'TBD', null],
      ['viewRef', '   ', null],
      ['viewRef', '', null],
      ['viewRef', '待定', null],
      ['instanceRef', 'todo', VID],
      ['instanceRef', 'ToDo', VID],
      ['instanceRef', '  ', VID],
      ['instanceRef', '', VID],
      ['partRef', '待补', VID],
      ['partRef', '  ', VID],
      ['partRef', '', VID],
      ['partRef', '按常规', VID],
    ]
    for (const [field, value, objectId] of cases) {
      const { decls } = miniSetup()
      if (field === 'partRef') {
        decls[0].partRef = value
        fail(decls, [incomplete('/visibleParts/0/partRef', objectId, { messageIncludes: [field] })], `${field}=${JSON.stringify(value)} → DRAWING_DATA_INCOMPLETE`)
      } else {
        const bad = { ...clone(decls[0]), [field]: value }
        fail([...decls, bad], [incomplete(`/visibleParts/2/${field}`, objectId, { messageIncludes: [field] })], `${field}=${JSON.stringify(value)} → DRAWING_DATA_INCOMPLETE`)
      }
    }
  }

  // ---- 必填字段缺失/null/类型错（对现有声明的非引用字段）
  {
    const fieldCases = [
      ['outer', 'delete', 'DRAWING_DATA_INCOMPLETE'],
      ['outer', null, 'DRAWING_DATA_INCOMPLETE'],
      ['outer', 'x', 'INVALID_FIELD_TYPE'],
      ['outer', {}, 'INVALID_FIELD_TYPE'],
      ['materialFaces', 'delete', 'DRAWING_DATA_INCOMPLETE'],
      ['materialFaces', null, 'DRAWING_DATA_INCOMPLETE'],
      ['materialFaces', {}, 'INVALID_FIELD_TYPE'],
      ['materialFaces', 'x', 'INVALID_FIELD_TYPE'],
      ['hidden', 'delete', 'DRAWING_DATA_INCOMPLETE'],
      ['hidden', null, 'DRAWING_DATA_INCOMPLETE'],
      ['hidden', 5, 'INVALID_FIELD_TYPE'],
      ['hidden', {}, 'INVALID_FIELD_TYPE'],
    ]
    for (const [field, value, code] of fieldCases) {
      const { decls } = miniSetup()
      if (value === 'delete') delete decls[0][field]
      else decls[0][field] = value
      fail(decls, [wantError(code, `/visibleParts/0/${field}`, VID, { messageIncludes: [field] })], `${field} ${value === 'delete' ? '缺失' : `=${JSON.stringify(value)}`} → ${code}`)
    }
  }
  // 追加一条缺字段的额外声明（不破坏覆盖）来单独测引用字段缺失/null
  {
    for (const field of ['viewRef', 'instanceRef', 'partRef']) {
      for (const mode of ['delete', 'undefined', 'null']) {
        const { decls } = miniSetup()
        const value = mode === 'null' ? null : undefined
        if (field === 'partRef') {
          if (mode === 'delete') delete decls[0].partRef
          else decls[0].partRef = value
          fail(decls, [incomplete('/visibleParts/0/partRef', VID)], `声明 partRef ${mode} → DRAWING_DATA_INCOMPLETE`)
        } else {
          const bad = clone(decls[0])
          if (mode === 'delete') delete bad[field]
          else bad[field] = value
          const objectId = field === 'viewRef' ? null : VID
          fail([...decls, bad], [incomplete(`/visibleParts/2/${field}`, objectId)], `追加声明 ${field} ${mode} → DRAWING_DATA_INCOMPLETE`)
        }
      }
    }
    for (const [field, value] of [['viewRef', 5], ['viewRef', []], ['instanceRef', 5], ['instanceRef', {}], ['partRef', 5], ['partRef', false]]) {
      const { decls } = miniSetup()
      if (field === 'partRef') {
        decls[0].partRef = value
        fail(decls, [wantError('INVALID_FIELD_TYPE', '/visibleParts/0/partRef', VID)], `声明 partRef=${JSON.stringify(value)} → INVALID_FIELD_TYPE`)
      } else {
        const bad = { ...clone(decls[0]), [field]: value }
        fail([...decls, bad], [wantError('INVALID_FIELD_TYPE', `/visibleParts/2/${field}`, field === 'viewRef' ? null : VID)], `追加声明 ${field}=${JSON.stringify(value)} → INVALID_FIELD_TYPE`)
      }
    }
  }
  {
    // 把已有声明的 viewRef 置 null：字段缺失 + 原实例缺覆盖（全部错误收集）
    const { decls } = miniSetup()
    decls[0].viewRef = null
    fail(decls, [
      incomplete('/visibleParts/0/viewRef', null),
      incomplete('/visibleParts', VID, { messageIncludes: ['inst:plate-01'] }),
    ], '已有声明 viewRef=null：字段缺失 + 覆盖缺失（2 条）')
  }

  // ---- 未知字段（含 RFC 6901 转义 / objectId 归属）
  {
    const { decls } = miniSetup()
    decls[0].extra = 1
    fail(decls, [wantError('UNKNOWN_FIELD', '/visibleParts/0/extra', VID, { messageIncludes: ['extra'] })], '声明未知字段 → UNKNOWN_FIELD')
  }
  {
    const { decls } = miniSetup()
    decls[0]['bad/key~x'] = 1
    fail(decls, [wantError('UNKNOWN_FIELD', '/visibleParts/0/bad~1key~0x', VID)], '未知字段键按 RFC 6901 转义')
  }
  {
    const { decls } = miniSetup()
    const badView = { ...clone(decls[0]), viewRef: 'view:ghost-a', zzz: 1 }
    fail([...decls, badView], [
      wantError('DANGLING_REFERENCE', '/visibleParts/2/viewRef', 'view:ghost-a'),
      wantError('UNKNOWN_FIELD', '/visibleParts/2/zzz', 'view:ghost-a'),
    ], '悬空但语法合法的 viewRef → 字段错误 objectId 取该 viewRef')
  }
  {
    const { decls } = miniSetup()
    const badView = { ...clone(decls[0]), viewRef: 'bad-view', zzz: 1 }
    fail([...decls, badView], [
      wantError('INVALID_REFERENCE', '/visibleParts/2/viewRef', null),
      wantError('UNKNOWN_FIELD', '/visibleParts/2/zzz', null),
    ], '非法 viewRef → 字段错误 objectId 省略')
  }

  // ---- 区域结构错误
  {
    const regionCases = [
      [(d) => { d.materialFaces = [null] }, 'INVALID_FIELD_TYPE', '/visibleParts/0/materialFaces/0'],
      [(d) => { d.materialFaces = [[]] }, 'INVALID_FIELD_TYPE', '/visibleParts/0/materialFaces/0'],
      [(d) => { d.materialFaces = ['x'] }, 'INVALID_FIELD_TYPE', '/visibleParts/0/materialFaces/0'],
      [(d) => { d.materialFaces[0].extra = 1 }, 'UNKNOWN_FIELD', '/visibleParts/0/materialFaces/0/extra'],
      [(d) => { d.hidden[0].extra = 1 }, 'UNKNOWN_FIELD', '/visibleParts/0/hidden/0/extra'],
      [(d) => { delete d.materialFaces[0].outer }, 'DRAWING_DATA_INCOMPLETE', '/visibleParts/0/materialFaces/0/outer'],
      [(d) => { d.materialFaces[0].outer = null }, 'DRAWING_DATA_INCOMPLETE', '/visibleParts/0/materialFaces/0/outer'],
      [(d) => { d.materialFaces[0].outer = 'x' }, 'INVALID_FIELD_TYPE', '/visibleParts/0/materialFaces/0/outer'],
      [(d) => { d.materialFaces[0].outer = {} }, 'INVALID_FIELD_TYPE', '/visibleParts/0/materialFaces/0/outer'],
      [(d) => { delete d.hidden[0].outer }, 'DRAWING_DATA_INCOMPLETE', '/visibleParts/0/hidden/0/outer'],
      [(d) => { d.hidden[0].outer = 5 }, 'INVALID_FIELD_TYPE', '/visibleParts/0/hidden/0/outer'],
      [(d) => { d.materialFaces[0].holes = {} }, 'INVALID_FIELD_TYPE', '/visibleParts/0/materialFaces/0/holes'],
      [(d) => { d.materialFaces[0].holes = null }, 'INVALID_FIELD_TYPE', '/visibleParts/0/materialFaces/0/holes'],
      [(d) => { d.materialFaces[0].holes = 'x' }, 'INVALID_FIELD_TYPE', '/visibleParts/0/materialFaces/0/holes'],
      [(d) => { d.materialFaces[0].holes = [rect(10, 8, 4, 2), 'x'] }, 'INVALID_FIELD_TYPE', '/visibleParts/0/materialFaces/0/holes/1'],
      [(d) => { d.materialFaces[0].holes = [null] }, 'INVALID_FIELD_TYPE', '/visibleParts/0/materialFaces/0/holes/0'],
      [(d) => { d.hidden[0].holes = {} }, 'INVALID_FIELD_TYPE', '/visibleParts/0/hidden/0/holes'],
      [(d) => { d.hidden[0].holes = [5] }, 'INVALID_FIELD_TYPE', '/visibleParts/0/hidden/0/holes/0'],
      [(d) => { d.materialFaces = [{ holes: [] }] }, 'DRAWING_DATA_INCOMPLETE', '/visibleParts/0/materialFaces/0/outer'],
    ]
    for (const [mutate, code, path] of regionCases) {
      const { decls } = miniSetup()
      mutate(decls[0])
      fail(decls, [wantError(code, path, VID)], `区域结构：${code} @ ${path}`)
    }
  }

  // ---- 几何合法性（内核码映射）
  {
    const bowtie = [[0, 0], [10, 10], [10, 0], [0, 10]]
    const geometryCases = [
      ['outer 自交（蝴蝶结）', (d) => { d.outer = bowtie }, 'GEOMETRY_SELF_INTERSECTION', '/visibleParts/0/outer'],
      ['outer 退化（共线）', (d) => { d.outer = [[0, 0], [5, 0], [10, 0]] }, 'GEOMETRY_DEGENERATE', '/visibleParts/0/outer'],
      ['outer 少于 3 点', (d) => { d.outer = [[0, 0], [10, 0]] }, 'GEOMETRY_INVALID_CONTOUR', '/visibleParts/0/outer'],
      ['outer 坏点（非数值）', (d) => { d.outer = [[0, 0], [10, 'x'], [10, 10], [0, 10]] }, 'GEOMETRY_INVALID_CONTOUR', '/visibleParts/0/outer'],
      ['outer 非有限坐标', (d) => { d.outer = [[0, 0], [Infinity, 0], [10, 10], [0, 10]] }, 'GEOMETRY_NUMERICAL_FAILURE', '/visibleParts/0/outer'],
      ['outer 重复合并后不足 3 点', (d) => { d.outer = [[0, 0], [10, 0], [10, 0], [0, 0]] }, 'GEOMETRY_INVALID_CONTOUR', '/visibleParts/0/outer'],
      ['区域外环自交', (d) => { d.materialFaces = [{ outer: bowtie }] }, 'GEOMETRY_SELF_INTERSECTION', '/visibleParts/0/materialFaces/0/outer'],
      ['区域外环退化', (d) => { d.materialFaces = [{ outer: [[5, 5], [10, 5], [15, 5]] }] }, 'GEOMETRY_DEGENERATE', '/visibleParts/0/materialFaces/0/outer'],
      ['区域外环少于 3 点', (d) => { d.materialFaces = [{ outer: [[5, 5], [10, 5]] }] }, 'GEOMETRY_INVALID_CONTOUR', '/visibleParts/0/materialFaces/0/outer'],
      ['区域外环非有限坐标', (d) => { d.materialFaces = [{ outer: [[5, 5], [Infinity, 5], [10, 10], [5, 10]] }] }, 'GEOMETRY_NUMERICAL_FAILURE', '/visibleParts/0/materialFaces/0/outer'],
      ['区域外环坏点', (d) => { d.materialFaces = [{ outer: [[5, 5], [10, 5], [10, 'x'], [5, 10]] }] }, 'GEOMETRY_INVALID_CONTOUR', '/visibleParts/0/materialFaces/0/outer'],
      ['孔完全在外环外', (d) => { d.materialFaces = [{ outer: rect(5, 5, 20, 10), holes: [rect(40, 5, 5, 5)] }] }, 'GEOMETRY_SELF_INTERSECTION', '/visibleParts/0/materialFaces/0/holes/0'],
      ['孔穿出外环', (d) => { d.materialFaces = [{ outer: rect(5, 5, 20, 10), holes: [rect(24, 5, 5, 5)] }] }, 'GEOMETRY_SELF_INTERSECTION', '/visibleParts/0/materialFaces/0/holes/0'],
      ['孔与外环相切', (d) => { d.materialFaces = [{ outer: rect(5, 5, 20, 10), holes: [rect(5, 5, 5, 5)] }] }, 'GEOMETRY_SELF_INTERSECTION', '/visibleParts/0/materialFaces/0/holes/0'],
      ['孔与孔相交', (d) => { d.materialFaces = [{ outer: rect(5, 5, 20, 10), holes: [rect(8, 6, 5, 5), rect(11, 8, 5, 5)] }] }, 'GEOMETRY_SELF_INTERSECTION', '/visibleParts/0/materialFaces/0/holes/1'],
      ['孔非有限坐标', (d) => { d.materialFaces = [{ outer: rect(5, 5, 20, 10), holes: [[[10, 8], [NaN, 8], [12, 10], [10, 10]]] }] }, 'GEOMETRY_NUMERICAL_FAILURE', '/visibleParts/0/materialFaces/0/holes/0'],
      ['hidden 区域外环自交', (d) => { d.hidden = [{ outer: bowtie }] }, 'GEOMETRY_SELF_INTERSECTION', '/visibleParts/0/hidden/0/outer'],
      ['hidden 外环非有限', (d) => { d.hidden = [{ outer: [[0, 0], [Infinity, 0], [5, 5], [0, 5]] }] }, 'GEOMETRY_NUMERICAL_FAILURE', '/visibleParts/0/hidden/0/outer'],
      ['hidden 孔越出', (d) => { d.hidden = [{ outer: rect(40, 20, 10, 10), holes: [rect(20, 20, 5, 5)] }] }, 'GEOMETRY_SELF_INTERSECTION', '/visibleParts/0/hidden/0/holes/0'],
    ]
    for (const [label, mutate, code, path] of geometryCases) {
      const { decls } = miniSetup()
      mutate(decls[0])
      const error = fail(decls, [wantError(code, path, VID)], `几何：${label}`)
      ok(error.message.startsWith(`[${code}] `), `${label}: message 前缀 [${code}]`)
      ok(error.hint.trim().length > 0, `${label}: hint 非空`)
      ok(!(error instanceof Error), `${label}: errors[] 为普通对象（非 GeometryError 实例）`)
      ok(error.message.length > code.length + 3, `${label}: message 保留内核说明`)
    }
  }
  {
    // 同一声明多个几何错误并存：全部收集
    const { decls } = miniSetup()
    decls[0].outer = [[0, 0], [10, 10], [10, 0], [0, 10]]
    decls[0].materialFaces = [{ outer: [[5, 5], [10, 5], [15, 5]] }]
    fail(decls, [
      wantError('GEOMETRY_SELF_INTERSECTION', '/visibleParts/0/outer', VID),
      wantError('GEOMETRY_DEGENERATE', '/visibleParts/0/materialFaces/0/outer', VID),
    ], 'outer 自交 + 区域退化并存：全部收集（2 条）')
  }

  // ---- 区域包含（必须位于外轮廓内；含边界/相等通过；允许重叠）
  {
    const containmentCases = [
      ['materialFaces 部分越出', (d) => { d.materialFaces = [{ outer: rect(50, 30, 20, 20) }] }, 'INVALID_FIELD_VALUE', '/visibleParts/0/materialFaces/0'],
      ['materialFaces 完全在外', (d) => { d.materialFaces = [{ outer: rect(200, 200, 10, 10) }] }, 'INVALID_FIELD_VALUE', '/visibleParts/0/materialFaces/0'],
      ['materialFaces 包住 outer（更大）', (d) => { d.materialFaces = [{ outer: rect(-5, -5, 100, 100) }] }, 'INVALID_FIELD_VALUE', '/visibleParts/0/materialFaces/0'],
      ['hidden 部分越出', (d) => { d.hidden = [{ outer: rect(55, 35, 10, 10) }] }, 'INVALID_FIELD_VALUE', '/visibleParts/0/hidden/0'],
      ['hidden 完全在外', (d) => { d.hidden = [{ outer: rect(-40, -40, 5, 5) }] }, 'INVALID_FIELD_VALUE', '/visibleParts/0/hidden/0'],
      ['带孔区域部分越出', (d) => { d.materialFaces = [{ outer: rect(50, 30, 20, 20), holes: [rect(55, 34, 4, 4)] }] }, 'INVALID_FIELD_VALUE', '/visibleParts/0/materialFaces/0'],
    ]
    for (const [label, mutate, code, path] of containmentCases) {
      const { decls } = miniSetup()
      mutate(decls[0])
      const error = fail(decls, [wantError(code, path, VID, {
        messageIncludes: ['必须位于外轮廓内'],
        hintIncludes: ['必须位于外轮廓内'],
      })], `区域包含：${label}`)
      ok(error.message.startsWith('[INVALID_FIELD_VALUE] '), `${label}: 错误前缀`)
    }
    // 一处声明内多个区域错误并存（中间合法区域不报）
    {
      const { decls } = miniSetup()
      decls[0].materialFaces = [
        { outer: rect(50, 30, 20, 20) },
        { outer: rect(5, 5, 10, 10) },
        { outer: rect(200, 200, 5, 5) },
      ]
      decls[0].hidden = [{ outer: rect(55, 35, 10, 10) }]
      fail(decls, [
        wantError('INVALID_FIELD_VALUE', '/visibleParts/0/materialFaces/0', VID),
        wantError('INVALID_FIELD_VALUE', '/visibleParts/0/materialFaces/2', VID),
        wantError('INVALID_FIELD_VALUE', '/visibleParts/0/hidden/0', VID),
      ], '多区域包含错误并存：全部收集且合法中间区域不报')
    }
  }
  {
    // 通过：共享边界 / 等于 outer / 带孔在内部 / 材料面相互重叠、hidden 与材料面重叠（不检查）
    const okCases = [
      ['共享边界', (d) => { d.materialFaces = [{ outer: rect(0, 0, 20, 20) }]; d.hidden = [{ outer: rect(0, 20, 60, 20) }] }],
      ['区域等于 outer', (d) => { d.materialFaces = [{ outer: rect(0, 0, 60, 40) }]; d.hidden = [] }],
      ['带孔区域位于内部', (d) => { d.materialFaces = [{ outer: rect(5, 5, 20, 20), holes: [rect(10, 10, 5, 5)] }] }],
      ['材料面互相重叠且与 hidden 重叠（不检查）', (d) => { d.materialFaces = [{ outer: rect(5, 5, 20, 20) }, { outer: rect(10, 10, 20, 20) }]; d.hidden = [{ outer: rect(12, 12, 8, 8) }] }],
      ['显式空 materialFaces/hidden', (d) => { d.materialFaces = []; d.hidden = [] }],
      ['孔显式 []', (d) => { d.materialFaces = [{ outer: rect(5, 5, 10, 10), holes: [] }] }],
    ]
    for (const [label, mutate] of okCases) {
      const { project, decls } = miniSetup()
      mutate(decls[0])
      const result = V.validateVisibleDeclarations(project, decls)
      ok(result.ok === true && result.errorCount === 0, `包含正例：${label} 通过`)
      const built = V.buildViewDescription(project, decls)
      ok(built.ok === true, `包含正例：${label} build 通过`)
    }
  }

  // ---- 配额
  {
    // 单环 > 4000：超限只报 INVALID_FIELD_VALUE @ 该环路径，不再做几何
    const { decls } = miniSetup()
    decls[0].outer = regularPolygon(4001, 50)
    const error = fail(decls, [wantError('INVALID_FIELD_VALUE', '/visibleParts/0/outer', VID, { messageIncludes: ['4001', '4000'] })], 'outer 4001 点超限')
    ok(error.message.startsWith('[INVALID_FIELD_VALUE] '), '配额错误前缀')
  }
  {
    // 区域环 > 4000
    const { decls } = miniSetup()
    decls[0].materialFaces = [{ outer: regularPolygon(4001, 4) }]
    fail(decls, [wantError('INVALID_FIELD_VALUE', '/visibleParts/0/materialFaces/0/outer', VID)], '区域外环 4001 点超限 @ 环路径')
  }
  {
    const { decls } = miniSetup()
    decls[0].materialFaces = [{ outer: rect(5, 5, 10, 10), holes: [regularPolygon(4001, 2)] }]
    fail(decls, [wantError('INVALID_FIELD_VALUE', '/visibleParts/0/materialFaces/0/holes/0', VID)], '孔环 4001 点超限 @ 孔路径')
  }
  {
    // 有效顶点恰 4000 通过（含颜色：闭合尾点不计）
    const ring4000 = regularPolygon(4000, 50)
    const { project, decls } = miniSetup()
    decls[0].outer = ring4000
    decls[0].materialFaces = []
    decls[0].hidden = []
    const result = V.validateVisibleDeclarations(project, decls)
    ok(result.ok === true, 'outer 恰 4000 点通过')
    const built = V.buildViewDescription(project, decls)
    ok(built.ok === true, 'outer 4000 点 build 通过')
    eq(built.description.views[0].visibleParts[0].outer.length, 4000, '4000 点规范输出不截断')
    close(built.description.views[0].visibleParts[0].outerAreaMm2, Math.abs(signedArea(ring4000)), 1e-6, '4000 点 outerAreaMm2 与面积一致')
    // 闭合尾点不计：4000 个有效顶点 + 重复首点 = 4001 个数组元素 → 仍通过
    const { decls: decls2, project: project2 } = miniSetup()
    decls2[0].outer = [...ring4000, [...ring4000[0]]]
    decls2[0].materialFaces = []
    decls2[0].hidden = []
    ok(V.validateVisibleDeclarations(project2, decls2).ok === true, '4000 有效顶点 + 闭合尾点（数组长 4001）通过：尾点不计')
    // 闭合尾点自身也占一个元素但有效数仍 4000；再多 1 个顶点（4001 有效）拒绝
    const { decls: decls3 } = miniSetup()
    decls3[0].outer = [...regularPolygon(4001, 50), [regularPolygon(4001, 50)[0][0], regularPolygon(4001, 50)[0][1]]]
    decls3[0].materialFaces = []
    decls3[0].hidden = []
    fail(decls3, [wantError('INVALID_FIELD_VALUE', '/visibleParts/0/outer', VID)], '4001 有效顶点 + 闭合尾点仍超限')
  }
  {
    // 单条声明总有效顶点 > 20000：只报 /visibleParts/<i>（objectId=view id），不再做几何
    const { decls } = miniSetup()
    decls[0].outer = regularPolygon(4000, 100)
    decls[0].materialFaces = [0, 1, 2, 3].map((k) => ({ outer: regularPolygon(4000, 5, -30 + k * 20, 0) }))
    decls[0].hidden = [{ outer: rect(1, 1, 2, 2) }]
    const error = fail(decls, [wantError('INVALID_FIELD_VALUE', '/visibleParts/0', VID, { messageIncludes: ['20004', '20000'] })], '声明总有效顶点 20004 > 20000 → /visibleParts/0')
    ok(error.message.startsWith('[INVALID_FIELD_VALUE] '), '总边数配额错误前缀')
  }
  {
    // 恰好 20000 有效顶点通过（4000 外环 + 4×4000 材料面）
    const project = projectWithViews([
      baseView('view:front-a', 'front', ['inst:plate-01'], [100, 200]),
    ])
    const outer = regularPolygon(4000, 50)
    const decls = [
      decl('view:front-a', 'inst:plate-01', 'part:plate-a', outer,
        [-15, -5, 5, 15].map((dx) => ({ outer: regularPolygon(4000, 5, dx, 0) })), []),
    ]
    const result = V.validateVisibleDeclarations(project, decls)
    ok(result.ok === true, '声明有效顶点恰 20000 通过（不报配额）')
    const built = V.buildViewDescription(project, decls)
    ok(built.ok === true, '恰 20000 顶点 build 通过')
    const part = built.description.views[0].visibleParts[0]
    eq(part.outer.length, 4000, '20000 边界：outer 不截断')
    eq(part.materialFaces.length, 4, '20000 边界：4 个材料面保留')
    ok(part.materialFaces.every((region) => region.outer.length === 4000), '20000 边界：每个材料面 4000 顶点')
    ok(part.materialFaces.every((region) => region.areaMm2 > 0), '20000 边界：材料面净面积为正')
  }

  // ---- 组合校验失败时，声明校验/描述构造沿用其错误，不继续声明校验
  {
    const project = projectWithViews([
      baseView('view:front-a', 'front', ['inst:plate-01'], [100, 200]),
      baseView('view:top-b', 'top', ['inst:plate-01'], [100, 60], { alignment: { viewRef: 'view:front-a', mode: 'sameY' } }),
    ])
    const vc = V.validateViewCombinations(project)
    ok(vc.ok === false, '组合校验失败样例')
    const vvd = V.validateVisibleDeclarations(project, [])
    expectFailure(vvd, vc.errors.map((e) => ({ code: e.code, path: e.path, objectId: Object.hasOwn(e, 'objectId') ? e.objectId : null })), '组合校验失败时声明校验原样返回其错误（不产生覆盖噪声）')
    const built = V.buildViewDescription(project, [])
    deepEq(built, vvd, 'build 原样返回组合/声明校验失败对象')
    ok(!Object.hasOwn(built, 'description'), 'build 失败无 description')
  }
})

// =========================================================================== G08 build / serialization
group('G08 build/serialize：确定性、等价输入、深冻结、规范 JSON、序列化失败', () => {
  const project = suiteProject()
  const decls = suiteDecls()
  const built1 = V.buildViewDescription(project, decls)
  const built2 = V.buildViewDescription(project, decls)
  ok(built1.ok === true && built2.ok === true, '重复 build 均成功')
  deepEq(built2.description, built1.description, '重复 build 结果深等')
  const text1 = V.serializeViewDescription(built1.description)
  const text2 = V.serializeViewDescription(built2.description)
  eq(text1, text2, '重复序列化逐字节相同')
  eq(sha256(text1), sha256(text2), '重复序列化 SHA-256 相同')
  deepEq(JSON.parse(text1), built1.description, 'JSON.parse(serialize) 与 description 深等')
  eq(JSON.stringify(JSON.parse(text1)), text1, '紧凑规范 JSON（JSON 往返即为原字节）')
  ok(text1.length > 1000, '描述序列化非空')

  // ---- 等价输入：键序反转、身份数组逆序、visibleParts 声明顺序打乱 → 同描述同字节
  const permProject = equivalentPermutedProject(project)
  eq(projectHash(permProject), projectHash(project), '等价项目 projectHash 相同')
  const permDecls = decls.slice().reverse().map((item) => reverseObjectKeys(item))
  const permBuilt = V.buildViewDescription(permProject, permDecls)
  ok(permBuilt.ok === true, '等价输入 build 成功')
  deepEq(permBuilt.description, built1.description, '等价输入 → 同一 description（视图按 id、visibleParts 按 instanceRefs）')
  eq(V.serializeViewDescription(permBuilt.description), text1, '等价输入 → 同一序列化字节')
  const reversedDecls = decls.slice().reverse()
  const reverseBuilt = V.buildViewDescription(project, reversedDecls)
  ok(reverseBuilt.ok === true, 'visibleParts 数组逆序仍成功')
  deepEq(reverseBuilt.description, built1.description, 'visibleParts 声明顺序不影响描述（输出按 instanceRefs 顺序）')
  eq(V.serializeViewDescription(reverseBuilt.description), text1, 'visibleParts 声明顺序不影响序列化字节')

  // ---- 深冻结输入、不修改入参、不共享引用
  const frozenProject = deepFreeze(clone(project))
  const frozenDecls = deepFreeze(clone(decls))
  const projectBefore = clone(frozenProject)
  const declsBefore = clone(frozenDecls)
  const frozenBuilt = V.buildViewDescription(frozenProject, frozenDecls)
  ok(frozenBuilt.ok === true, '深冻结输入 build 成功')
  deepEq(frozenBuilt.description, built1.description, '深冻结输入输出与普通输入深等')
  eq(V.serializeViewDescription(frozenBuilt.description), text1, '深冻结输入序列化字节一致')
  deepEq(frozenProject, projectBefore, 'build 不修改深冻结 project')
  deepEq(frozenDecls, declsBefore, 'build 不修改深冻结 visibleParts')
  const frozenVvd = V.validateVisibleDeclarations(frozenProject, frozenDecls)
  ok(frozenVvd.ok === true, '深冻结输入 validateVisibleDeclarations 成功')
  deepEq(frozenProject, projectBefore, 'validateVisibleDeclarations 不修改 project')
  deepEq(frozenDecls, declsBefore, 'validateVisibleDeclarations 不修改 visibleParts')
  const frozenVc = V.validateViewCombinations(frozenProject)
  ok(frozenVc.ok === true, '深冻结输入 validateViewCombinations 成功')
  deepEq(frozenProject, projectBefore, 'validateViewCombinations 不修改 project')
  ok(built1.description.views[2].origin !== project.views[2].origin, '输出 origin 数组不共享入参引用')
  ok(built1.description.views[2].visibleParts[0].outer !== decls[0].outer, '输出 outer 环不共享入参引用')

  // ---- 规范序列化：UTF-16 键序、-0→0、数值最短表示、转义、紧凑
  eq(V.serializeViewDescription({ b: 1, a: 2, 10: 3, 2: 4 }), '{"10":3,"2":4,"a":2,"b":1}', '对象键 UTF-16 码元序（"10" 在 "2" 前）')
  eq(V.serializeViewDescription({ z: 1, é: 2, a: -0, x: [1, 2, { q: true, p: null }] }), '{"a":0,"x":[1,2,{"p":null,"q":true}],"z":1,"é":2}', '递归键序 + -0→0 + 紧凑')
  eq(V.serializeViewDescription({ d: 100, c: 0.1, b: 1e-7, a: 1e21 }), '{"a":1e+21,"b":1e-7,"c":0.1,"d":100}', '数值 ECMAScript 最短表示')
  eq(V.serializeViewDescription({ s: 'a"b\\c\n' }), '{"s":"a\\"b\\\\c\\n"}', '字符串 JSON 转义')
  eq(V.serializeViewDescription({}), '{}', '空对象')
  eq(V.serializeViewDescription({ a: [] }), '{"a":[]}', '空数组')
  const shared = { v: 1 }
  eq(V.serializeViewDescription({ b: shared, a: shared }), '{"a":{"v":1},"b":{"v":1}}', '共享但非循环的引用可序列化')
  const frozenInput = deepFreeze({ b: [1, -0, 3], a: { y: 'x' } })
  eq(V.serializeViewDescription(frozenInput), '{"a":{"y":"x"},"b":[1,0,3]}', '序列化不修改深冻结入参')
  eq(V.serializeViewDescription({ a: '\u0000\u001f' }), '{"a":"\\u0000\\u001f"}', '控制字符按 JSON.stringify 转义')
  eq(V.serializeViewDescription({ a: '中文' }), '{"a":"中文"}', '非 ASCII 原样（UTF-8 文本）')
  eq(V.serializeViewDescription(JSON.parse('{"__proto__":{"x":1},"a":2}')), '{"__proto__":{"x":1},"a":2}', '自有 "__proto__" 键按 UTF-16 键序输出（"_" 在 "a" 前）')

  // ---- 序列化失败：根类型 → INVALID_FIELD_TYPE；不可序列化值 → INVALID_FIELD_VALUE
  const serializeError = (value, code, label) => expectThrownViewError(
    () => V.serializeViewDescription(value),
    { code, path: '' },
    label,
  )
  for (const value of [null, undefined, [], [1], 'x', 0, true, new Date(0), new Map()]) {
    serializeError(value, 'INVALID_FIELD_TYPE', `根非普通对象（${Object.prototype.toString.call(value)}）`)
  }
  const circularObject = { a: 1 }
  circularObject.self = circularObject
  const circularArray = [1]
  circularArray.push(circularArray)
  const sparseArray = [1, , 3]
  const badValues = [
    ['顶层 NaN', { a: NaN }],
    ['嵌套 Infinity', { a: { b: Infinity } }],
    ['嵌套 -Infinity', { a: [-Infinity] }],
    ['对象内数组 NaN', { a: [1, NaN] }],
    ['对象 undefined 值', { a: undefined }],
    ['对象内数组 undefined 元素', { a: [1, undefined] }],
    ['函数值', { a: () => 1 }],
    ['symbol 值', { a: Symbol('x') }],
    ['bigint 值', { a: 1n }],
    ['嵌套 Date（非普通对象）', { a: new Date(0) }],
    ['嵌套 Map（非普通对象）', { a: new Map() }],
    ['循环对象', circularObject],
    ['对象内循环数组', { a: circularArray }],
    ['对象内数组稀疏空洞', { a: sparseArray }],
    ['对象内数组含函数', { a: [1, () => 2] }],
  ]
  for (const [label, value] of badValues) serializeError(value, 'INVALID_FIELD_VALUE', `不可序列化：${label}`)
  // 失败后无残留状态，合法输入照常输出
  eq(V.serializeViewDescription({ b: 1, a: 2 }), '{"a":2,"b":1}', '序列化失败后再次合法调用正常')
  // 同一坏输入两次抛出的错误一致（不返回部分字符串）
  const firstError = expectThrownViewError(() => V.serializeViewDescription({ a: NaN }), { code: 'INVALID_FIELD_VALUE', path: '' }, '重复失败一致（1）')
  const secondError = expectThrownViewError(() => V.serializeViewDescription({ a: NaN }), { code: 'INVALID_FIELD_VALUE', path: '' }, '重复失败一致（2）')
  eq(firstError.message, secondError.message, '同一坏输入两次错误 message 相同')
})

// =========================================================================== G09 adapters
group('G09 适配器边界：14 项能力词/五类视图+五类剖切清单/协商/require/无合成实现', () => {
  const visibleTail = ['visible:outer', 'visible:materialFaces', 'visible:hidden']
  const expectCapabilities = (view, expected, label) => {
    const result = V.compositionCapabilitiesFor(view)
    deepEq(result, expected, `${label}: 能力清单精确且按 token 顺序`)
    ok(Array.isArray(result) && result !== V.COMPOSITION_CAPABILITY_TOKENS, `${label}: 返回新数组`)
    deepEq(result, V.COMPOSITION_CAPABILITY_TOKENS.filter((token) => expected.includes(token)), `${label}: 顺序 = COMPOSITION_CAPABILITY_TOKENS 过滤`)
    result.push('mutated:token')
    deepEq(V.compositionCapabilitiesFor(view), expected, `${label}: 修改返回值不影响后续调用`)
  }
  expectCapabilities({ kind: 'front' }, ['view:front', ...visibleTail], 'front')
  expectCapabilities({ kind: 'top' }, ['view:top', ...visibleTail], 'top')
  expectCapabilities({ kind: 'end' }, ['view:end', ...visibleTail], 'end')
  for (const sectionKind of V.SECTION_KINDS) {
    expectCapabilities({ kind: 'section', section: { kind: sectionKind } }, ['view:section', `section:${sectionKind}`, ...visibleTail], `section/${sectionKind}`)
  }
  const detailSkeleton = { kind: 'detail', detail: { sourceViewRef: 'view:front', center: [0, 0], radiusMm: 5 } }
  expectCapabilities(detailSkeleton, ['view:detail', 'detail:enlarge', ...visibleTail], 'detail')
  // section 只检查 section.kind，其余字段不参与能力协商
  expectCapabilities({ kind: 'section', section: { kind: 'oblique', cutLine: 'not-validated-here' } }, ['view:section', 'section:oblique', ...visibleTail], 'section 仅取 kind')

  // 与 view-description 的实际条目对接（section/detail 描述形状可直接协商）
  const built = V.buildViewDescription(suiteProject(), suiteDecls())
  ok(built.ok === true, '能力协商对接样例 build 成功')
  for (const entry of built.description.views) {
    const result = V.compositionCapabilitiesFor(entry)
    ok(result.includes(`view:${entry.kind}`), `${entry.viewRef}: 含 view:<kind>`)
    ok(result.includes('visible:outer') && result.includes('visible:materialFaces') && result.includes('visible:hidden'), `${entry.viewRef}: 恒含三项 visible 能力`)
    if (entry.kind === 'section') ok(result.includes(`section:${entry.section.kind}`), `${entry.viewRef}: 含 section:<kind>`)
    if (entry.kind === 'detail') ok(result.includes('detail:enlarge'), `${entry.viewRef}: 含 detail:enlarge`)
  }

  // ---- checkCompositionCapabilities
  const frontView = { kind: 'front', id: 'view:front-a' }
  const frontRequired = ['view:front', ...visibleTail]
  {
    const all = V.checkCompositionCapabilities([...frontRequired], frontView)
    deepEq(all, { ok: true, required: frontRequired, missing: [] }, 'check：全部声明 → ok:true/missing []')
    const withExtra = V.checkCompositionCapabilities(['unknown:word', ...frontRequired, 'view:front', 'visible:outer', 5, null, {}], frontView)
    ok(withExtra.ok === true, 'check：未知词/重复词/非字符串忽略')
    deepEq(withExtra.missing, [], 'check：忽略项不影响 missing')
    deepEq(withExtra.required, frontRequired, 'check：required 不变')
    const partial = V.checkCompositionCapabilities(['visible:outer', 'view:front'], frontView)
    deepEq(partial, { ok: false, required: frontRequired, missing: ['visible:materialFaces', 'visible:hidden'] }, 'check：missing 按 required 顺序')
    ok(!Object.hasOwn(partial, 'missingX'), 'check 结果字段固定')
    for (const badDeclared of [null, undefined, 'view:front', 42, {}, true]) {
      const result = V.checkCompositionCapabilities(badDeclared, frontView)
      eq(result.ok, false, `check：非数组声明（${String(badDeclared)}）按空集 → ok:false（不抛）`)
      deepEq(result.missing, frontRequired, 'check：非数组声明 missing = required')
      deepEq(result.required, frontRequired, 'check：非数组声明 required 仍正确')
    }
    const noDeclared = V.checkCompositionCapabilities(undefined, frontView)
    ok(noDeclared.ok === false && noDeclared.missing.length === 4, 'check：undefined 声明按空集')
  }
  {
    const halfView = { kind: 'section', id: 'view:section-half', section: { kind: 'half' } }
    const required = ['view:section', 'section:half', ...visibleTail]
    deepEq(V.compositionCapabilitiesFor(halfView), required, 'section/half 清单')
    const full = V.checkCompositionCapabilities([...required], halfView)
    ok(full.ok === true, 'check：section 全能力满足')
    const partial = V.checkCompositionCapabilities(['view:section', 'section:half'], halfView)
    deepEq(partial.missing, visibleTail, 'check：section 缺三项 visible 能力（顺序）')
  }
  {
    const detailView = { kind: 'detail', id: 'view:detail-a', detail: { sourceViewRef: 'view:front', center: [1, 2], radiusMm: 3 } }
    deepEq(V.compositionCapabilitiesFor(detailView), ['view:detail', 'detail:enlarge', ...visibleTail], 'detail 清单')
    const missing = V.checkCompositionCapabilities(['view:detail'], detailView)
    deepEq(missing.missing, ['detail:enlarge', ...visibleTail], 'check：detail 缺 detail:enlarge 与 visible 三项')
  }

  // ---- requireCompositionCapabilities
  {
    const okResult = V.requireCompositionCapabilities([...frontRequired], frontView)
    deepEq(Object.keys(okResult).sort(), ['ok', 'required'], 'require 满足 → 仅 {ok, required}')
    eq(okResult.ok, true, 'require 满足 ok:true')
    deepEq(okResult.required, frontRequired, 'require 满足 required')
    ok(okResult.required !== V.compositionCapabilitiesFor(frontView), 'require 返回新数组')
  }
  {
    const halfView = { kind: 'section', id: 'view:section-half', section: { kind: 'half' } }
    const declared = ['view:section', 'visible:outer', 'visible:outer']
    const error = expectThrownViewError(
      () => V.requireCompositionCapabilities(declared, halfView),
      { code: 'PART_CAPABILITY_UNSUPPORTED', path: '', objectId: 'view:section-half', messageIncludes: ['section:half', 'visible:materialFaces', 'visible:hidden'], hintIncludes: ['适配器', '不得降级'] },
      'require 缺能力 → PART_CAPABILITY_UNSUPPORTED',
    )
    ok(error.message.startsWith('[PART_CAPABILITY_UNSUPPORTED] '), 'require 错误 message 前缀')
    ok(!error.message.includes('view:section'), 'require 错误只列缺失词（不列已声明能力）')
    ok(error.hint.trim().length > 0, 'require 错误 hint 非空')
    ok(error instanceof V.ViewError && error instanceof Error, 'require 抛 ViewError')
  }
  {
    // objectId = view.id（若为合法非空字符串）：缺失/空串/非字符串 → 无 objectId；任意非空字符串 → 取之
    const noId = expectThrownViewError(() => V.requireCompositionCapabilities([], { kind: 'top' }), { code: 'PART_CAPABILITY_UNSUPPORTED', path: '' }, 'require：无 id 不设 objectId')
    ok(!Object.hasOwn(noId, 'objectId'), 'require：无 id 时没有 objectId 自有属性')
    for (const id of [undefined, '', null, 5]) {
      const view = { kind: 'top' }
      if (id !== undefined) view.id = id
      const err = expectThrownViewError(() => V.requireCompositionCapabilities([], view), { code: 'PART_CAPABILITY_UNSUPPORTED', path: '' }, `require：id=${JSON.stringify(id)} 不设 objectId`)
      if (id !== undefined) ok(!Object.hasOwn(err, 'objectId'), `require：id=${JSON.stringify(id)} 不写 objectId`)
    }
    const custom = expectThrownViewError(() => V.requireCompositionCapabilities([], { kind: 'top', id: 'custom-ref' }), { code: 'PART_CAPABILITY_UNSUPPORTED', path: '', objectId: 'custom-ref' }, 'require：任意非空字符串 id 作 objectId')
    eq(custom.objectId, 'custom-ref', 'require：objectId 取 view.id 原值')
  }

  // ---- view 形状非法 → ViewError（INVALID_FIELD_TYPE / INVALID_FIELD_VALUE，path=''，无 objectId）
  {
    const invalidViews = [
      [null, 'INVALID_FIELD_TYPE'],
      [[], 'INVALID_FIELD_TYPE'],
      ['front', 'INVALID_FIELD_TYPE'],
      [42, 'INVALID_FIELD_TYPE'],
      [{}, 'INVALID_FIELD_TYPE'],
      [{ kind: 5 }, 'INVALID_FIELD_TYPE'],
      [{ kind: null }, 'INVALID_FIELD_TYPE'],
      [{ kind: 'bogus' }, 'INVALID_FIELD_VALUE'],
      [{ kind: 'FRONT' }, 'INVALID_FIELD_VALUE'],
      [{ kind: 'section' }, 'INVALID_FIELD_TYPE'],
      [{ kind: 'section', section: null }, 'INVALID_FIELD_TYPE'],
      [{ kind: 'section', section: [] }, 'INVALID_FIELD_TYPE'],
      [{ kind: 'section', section: {} }, 'INVALID_FIELD_TYPE'],
      [{ kind: 'section', section: { kind: 5 } }, 'INVALID_FIELD_TYPE'],
      [{ kind: 'section', section: { kind: 'bogus' } }, 'INVALID_FIELD_VALUE'],
      [{ kind: 'detail' }, 'INVALID_FIELD_TYPE'],
      [{ kind: 'detail', detail: null }, 'INVALID_FIELD_TYPE'],
      [{ kind: 'detail', detail: [] }, 'INVALID_FIELD_TYPE'],
      [{ kind: 'detail', detail: {} }, 'INVALID_FIELD_TYPE'],
      [{ kind: 'detail', detail: { sourceViewRef: 'view:front' } }, 'INVALID_FIELD_TYPE'],
      [{ kind: 'detail', detail: { sourceViewRef: 'view:front', center: [0, 0] } }, 'INVALID_FIELD_TYPE'],
      [{ kind: 'detail', detail: { sourceViewRef: 'view:front', center: [0, 0], radiusMm: 0 } }, 'INVALID_FIELD_VALUE'],
      [{ kind: 'detail', detail: { sourceViewRef: 'view:front', center: [0, 0], radiusMm: -1 } }, 'INVALID_FIELD_VALUE'],
      [{ kind: 'detail', detail: { sourceViewRef: 'view:front', center: [0, 0], radiusMm: NaN } }, 'INVALID_FIELD_VALUE'],
      [{ kind: 'detail', detail: { sourceViewRef: 'view:front', center: [NaN, 0], radiusMm: 1 } }, 'INVALID_FIELD_VALUE'],
      [{ kind: 'detail', detail: { sourceViewRef: 'view:front', center: [0], radiusMm: 1 } }, 'INVALID_FIELD_TYPE'],
      [{ kind: 'detail', detail: { sourceViewRef: 'view:front', center: [0, '1'], radiusMm: 1 } }, 'INVALID_FIELD_TYPE'],
      [{ kind: 'detail', detail: { sourceViewRef: '', center: [0, 0], radiusMm: 1 } }, 'INVALID_FIELD_VALUE'],
      [{ kind: 'detail', detail: { sourceViewRef: 5, center: [0, 0], radiusMm: 1 } }, 'INVALID_FIELD_TYPE'],
      [{ kind: 'detail', detail: { sourceViewRef: 'view:front', center: [0, 0], radiusMm: '1' } }, 'INVALID_FIELD_TYPE'],
    ]
    for (const [view, code] of invalidViews) {
      const label = `capabilities 非法 view ${JSON.stringify(view)}`
      expectThrownViewError(() => V.compositionCapabilitiesFor(view), { code, path: '' }, label)
      expectThrownViewError(() => V.checkCompositionCapabilities(['view:front'], view), { code, path: '' }, `check：${label}`)
      expectThrownViewError(() => V.requireCompositionCapabilities(['view:front'], view), { code, path: '' }, `require：${label}`)
    }
  }

  // ---- 只冻结边界：不导出/不实现任何合成器、投影、遮挡或剖面线生成
  for (const forbidden of ['composeView', 'synthesizeView', 'generateHatch', 'generateSectionHatch', 'projectToView3D', 'occlusionCompose', 'createAdapter', 'registerAdapter']) {
    ok(!Object.hasOwn(V, forbidden), `不导出合成/适配器实现：${forbidden}`)
  }
  const allString = Object.keys(V).join(',')
  ok(!/compose|synth|hatch|occlu/i.test(allString), '导出名中没有合成/剖面线/遮挡实现')
})

// =========================================================================== G10 scale / determinism
function makeBulkProject(viewCount, instanceCount) {
  const project = makeCoreProject()
  project.projectId = 'suite-bulk'
  project.sheet.titleBlock = { title: '规模样例', drawingNo: 'SUITE-BULK-001' }
  project.partDefinitions = [project.partDefinitions[0]]
  project.instances = []
  for (let i = 0; i < instanceCount; i += 1) {
    project.instances.push({
      id: `inst:item-${String(i).padStart(3, '0')}`, partRef: 'part:plate-a',
      position: [i, i * 2], rotationDeg: i % 360, quantity: 1,
    })
  }
  project.views = []
  for (let v = 0; v < viewCount; v += 1) {
    project.views.push({
      id: `view:bulk-${String(v).padStart(2, '0')}`, kind: v === 0 ? 'front' : 'top',
      instanceRefs: project.instances.map((item) => item.id),
      origin: [v * 10, 100], rotationDeg: 0, scale: { numerator: 1, denominator: 1 },
    })
  }
  return project
}
function bulkDecls(project) {
  const out = []
  for (const view of normalizeProject(project).views) {
    for (const ref of view.instanceRefs) out.push(decl(view.id, ref, 'part:plate-a', rect(0, 0, 10, 10), [], []))
  }
  return out
}

group('G10 规模/边界/确定性：32 视图×500 实例基础描述、每视图 500 声明配额、重复哈希、总耗时', () => {
  const bulk = makeBulkProject(32, 500)
  const decls = bulkDecls(bulk)
  eq(decls.length, 16000, '32 视图 × 500 实例 = 16000 条声明')
  const t0 = performance.now()
  const vc = V.validateViewCombinations(bulk)
  const t1 = performance.now()
  ok(vc.ok === true, '32×500 组合校验通过')
  eq(vc.counts.views, 32, '32 视图')
  eq(vc.counts.instances, 500, '500 实例')
  eq(vc.counts.parts, 1, '1 零件')
  const vvd = V.validateVisibleDeclarations(bulk, decls)
  const t2 = performance.now()
  ok(vvd.ok === true && vvd.errorCount === 0, '32×500 声明校验通过')
  deepEq(vvd.errors, [], '32×500 声明校验 0 错误')
  const builtA = V.buildViewDescription(bulk, decls)
  const t3 = performance.now()
  ok(builtA.ok === true, '32×500 build 通过')
  const descA = builtA.description
  eq(descA.views.length, 32, '描述含 32 个 ViewEntry')
  ok(descA.views.every((view) => view.visibleParts.length === 500), '每个 ViewEntry 含 500 个 visibleParts')
  eq(descA.views[0].visibleParts.length, 500, '首视图 500 个可见件')
  eq(descA.views[0].visibleParts[0].instanceRef, 'inst:item-000', 'visibleParts 按 instanceRefs 顺序（首个）')
  eq(descA.views[0].visibleParts[499].instanceRef, 'inst:item-499', 'visibleParts 按 instanceRefs 顺序（末个）')
  eq(descA.views[0].visibleParts[0].owner, 'inst:item-000', 'owner=instanceRef')
  deepEq(descA.views[0].visibleParts[0].transform, { translate: [0, 100], rotationDeg: 0, scale: 1 }, '规模样例首实例 transform')
  deepEq(descA.views[0].visibleParts[1].transform, { translate: [1, 102], rotationDeg: 1, scale: 1 }, '规模样例次实例 transform（position[1,2]/rot1）')
  eq(descA.views[0].visibleParts[0].outer.length, 4, '规模样例 outer 规范 4 点')
  eq(descA.views[0].visibleParts[0].outerAreaMm2, 100, '规模样例 outerAreaMm2=100')
  const textA = V.serializeViewDescription(descA)
  const t4 = performance.now()
  ok(textA.length > 1000000, `32×500 描述序列化长度 ${textA.length} > 1,000,000 字符`)
  const builtB = V.buildViewDescription(bulk, decls)
  ok(builtB.ok === true, '32×500 第二次 build 通过')
  const textB = V.serializeViewDescription(builtB.description)
  eq(sha256(textA), sha256(textB), '32×500 重复 2 次序列化哈希相同')
  eq(textA, textB, '32×500 重复 2 次序列化逐字节相同')
  const elapsed = performance.now() - startedAt
  console.log(`      [perf] 32x500: validateCombinations=${(t1 - t0).toFixed(0)}ms validateDeclarations=${(t2 - t1).toFixed(0)}ms build=${(t3 - t2).toFixed(0)}ms serialize=${(t4 - t3).toFixed(0)}ms repeatBuild+serialize=${(performance.now() - t4).toFixed(0)}ms chars=${textA.length} totalElapsed=${elapsed.toFixed(0)}ms`)
  ok(elapsed < 15000, `整包耗时 ${elapsed.toFixed(0)}ms < 15000ms（目标 ≤5s）`)

  // ---- 每视图声明数上限 500：500 通过；501 → 1 条 INVALID_FIELD_VALUE @ /visibleParts（不截断、不对该视图逐条校验）
  {
    const single = makeBulkProject(1, 500)
    const singleDecls = bulkDecls(single)
    eq(singleDecls.length, 500, '单视图 500 实例 → 500 条声明')
    ok(V.validateVisibleDeclarations(single, singleDecls).ok === true, '每视图恰 500 条声明通过')
    const over = [...singleDecls, clone(singleDecls[0])]
    eq(over.length, 501, '追加 1 条 → 501 条声明')
    const result = V.validateVisibleDeclarations(single, over)
    const error = expectOneFailure(result, wantError('INVALID_FIELD_VALUE', '/visibleParts', 'view:bulk-00', {
      messageIncludes: ['501', '500'],
    }), '每视图声明 501 条 → INVALID_FIELD_VALUE @ /visibleParts（单条，不截断、不追加重复/缺失噪声）')
    ok(error.message.startsWith('[INVALID_FIELD_VALUE] '), '每视图配额错误前缀')
    const builtOver = V.buildViewDescription(single, over)
    expectFailure(builtOver, [wantError('INVALID_FIELD_VALUE', '/visibleParts', 'view:bulk-00')], '每视图 501 条 build 同样失败且无 description')
  }
})

// =========================================================================== G11 extra boundaries
group('G11 边界补充：非对象项目透传/构造期数值可表示性守卫/声明校验 options 透传', () => {
  for (const project of [null, undefined, [], 5, 'x']) {
    const vc = V.validateViewCombinations(project)
    ok(vc.ok === false, `非对象项目 ${String(project)}: ok:false`)
    eq(vc.projectHash, null, '非对象项目 projectHash:null')
    eq(vc.errorCount, 1, '非对象项目 errorCount=1')
    eq(vc.errors.length, 1, '非对象项目 errors 长度 1')
    eq(vc.errors[0].code, 'PROJECT_NOT_OBJECT', '非对象项目 PROJECT_NOT_OBJECT')
    eq(vc.errors[0].path, '', '非对象项目 path 空串')
    ok(!Object.hasOwn(vc.errors[0], 'objectId'), '非对象项目错误无 objectId')
    ok(!Object.hasOwn(vc, 'counts'), '非对象项目无 counts')
    const vvd = V.validateVisibleDeclarations(project, [])
    deepEq(vvd, { ok: false, errorCount: 1, errors: vc.errors }, '声明校验沿用非对象项目错误')
    const built = V.buildViewDescription(project, [])
    deepEq(built, vvd, 'build 沿用非对象项目错误')
    ok(!Object.hasOwn(built, 'description'), '非对象项目 build 无 description')
  }

  // validateVisibleDeclarations / build 透传 options（registeredAdapters）
  ok(V.validateVisibleDeclarations(suiteProject(), suiteDecls(), { registeredAdapters: ['x-demo.widget'] }).ok === true, 'validateVisibleDeclarations options 透传后通过')
  ok(V.buildViewDescription(suiteProject(), suiteDecls(), { registeredAdapters: ['x-demo.widget'] }).ok === true, 'build options 透传后通过')

  // 构造期守卫：数据层/声明层均可通过，但派生数值溢出 → build 返回结构化失败、无 description
  {
    const project = projectWithViews([
      baseView('view:section-a', 'section', ['inst:plate-01'], [400, 200], {
        section: { kind: 'full', cutLine: { from: [1e308, 0], to: [-1e308, 0] }, viewDirection: [0, 1] },
      }),
    ])
    const decls = [declFor('view:section-a', 'inst:plate-01')]
    ok(validateProject(project).ok === true, 'cutLine 溢出样例数据层通过')
    ok(V.validateVisibleDeclarations(project, decls).ok === true, 'cutLine 溢出样例声明校验通过（声明几何合法）')
    const built = V.buildViewDescription(project, decls)
    expectFailure(built, [wantError('GEOMETRY_NUMERICAL_FAILURE', '/views/0/section/cutLine', 'view:section-a', {
      messageIncludes: ['cutLine'],
    })], 'cutLine 长度非有限 → build 结构化失败（不输出 Infinity）')
    ok(!Object.hasOwn(built, 'description'), 'cutLine 溢出 build 无 description')
  }
  {
    const project = projectWithViews([
      baseView('view:front-a', 'front', ['inst:plate-01'], [100, 200]),
      baseView('view:detail-a', 'detail', ['inst:plate-01'], [300, 200], {
        scale: { numerator: 1000, denominator: 1 },
        detail: { sourceViewRef: 'view:front-a', center: [0, 0], radiusMm: 1e308 },
      }),
    ])
    const decls = [declFor('view:front-a', 'inst:plate-01'), declFor('view:detail-a', 'inst:plate-01')]
    ok(validateProject(project).ok === true, 'detail 半径溢出样例数据层通过')
    ok(V.validateVisibleDeclarations(project, decls).ok === true, 'detail 半径溢出样例声明校验通过')
    eq(viewIndex(project, 'view:detail-a'), 0, 'detail-a 规范化下标 0')
    const built = V.buildViewDescription(project, decls)
    expectFailure(built, [wantError('GEOMETRY_NUMERICAL_FAILURE', '/views/0/detail/radiusMm', 'view:detail-a', {
      messageIncludes: ['sheetRadiusMm'],
    })], 'sheetRadiusMm 溢出 → build 结构化失败（不输出 Infinity）')
    ok(Object.hasOwn(built, 'errorCount') && !Object.hasOwn(built, 'description'), 'detail 溢出 build 失败形状')
  }
  {
    const project = makeCoreProject()
    project.instances = [{ id: 'inst:plate-01', partRef: 'part:plate-a', position: [1e308, 0], rotationDeg: 0, quantity: 1 }]
    project.views = [
      baseView('view:front-a', 'front', ['inst:plate-01'], [100, 200], { scale: { numerator: 1000, denominator: 1 } }),
    ]
    const decls = [declFor('view:front-a', 'inst:plate-01')]
    ok(validateProject(project).ok === true, 'translate 溢出样例数据层通过')
    ok(V.validateVisibleDeclarations(project, decls).ok === true, 'translate 溢出样例声明校验通过')
    const built = V.buildViewDescription(project, decls)
    expectFailure(built, [wantError('INVALID_FIELD_VALUE', '/views/0/instanceRefs/0', 'view:front-a')], 'toIRPlacement translate 溢出 → build 结构化失败（INVALID_FIELD_VALUE）')
    ok(!Object.hasOwn(built, 'description'), 'translate 溢出 build 无 description')
    // 直接调用 toIRPlacement 同样抛 ViewError（不返回 Infinity）
    expectThrownViewError(() => V.toIRPlacement(normalizeProject(project).views[0], normalizeProject(project).instances[0]), { code: 'INVALID_FIELD_VALUE', path: '' }, 'toIRPlacement 溢出抛 ViewError')
  }
})

// =========================================================================== G12 round1 audit revisions
group('G12 round1 审计修订回归：toIRPlacement raw 小数角归一 / description rotationDeg 一次归一 / holes:undefined', () => {
  const makeRawProject = (viewRotationDeg, instanceRotationDeg) => {
    const project = makeCoreProject()
    project.projectId = 'suite-raw-angle'
    project.partDefinitions = [project.partDefinitions[0]]
    project.instances = [{
      id: 'inst:plate-01', partRef: 'part:plate-a', position: [5, 7], rotationDeg: instanceRotationDeg, quantity: 1,
    }]
    project.views = [
      baseView('view:front-a', 'front', ['inst:plate-01'], [100, 200], { rotationDeg: viewRotationDeg }),
    ]
    return project
  }
  const rawDecls = () => [declFor('view:front-a', 'inst:plate-01')]

  // ---- AUD-11-R1-01：raw 0.1 / 0.1（position [5,7]）与 raw -9.998 等
  {
    const project = makeRawProject(0.1, 0.1)
    ok(validateProject(project).ok === true, 'raw 0.1/0.1 项目数据层合法')
    const ir = projectToIR(project)
    eq(ir.elements.length, 1, 'raw 0.1/0.1 单实例单图元')
    const rawPlacement = V.toIRPlacement(project.views[0], project.instances[0])
    deepEq(rawPlacement.transform, ir.elements[0].transform, 'raw 0.1/0.1：toIRPlacement.transform 与 projectToIR 逐位相等')
    deepEq(rawPlacement.transform.translate, ir.elements[0].transform.translate, 'raw 0.1/0.1：translate 逐位相等')
    ok(!Object.is(rawPlacement.transform.rotationDeg, 0.19999999999998863), 'raw 0.1/0.1：不再得到旧的未预归一漂移值')
    const normalized = normalizeProject(project)
    const normalizedPlacement = V.toIRPlacement(normalized.views[0], normalized.instances[0])
    deepEq(normalizedPlacement.transform, ir.elements[0].transform, '规范化后的 0.1/0.1 输入仍与 projectToIR(raw) 逐位相等')
    deepEq(normalizedPlacement.transform, rawPlacement.transform, '0.1/0.1 情形 raw 与规范化输入结果相同')
    // build 的 transform 同样逐位一致（0.1 规格下 raw/规范化的 IR 相同）
    const built = V.buildViewDescription(project, rawDecls())
    ok(built.ok === true, 'raw 0.1/0.1 build 成功')
    deepEq(built.description.views[0].visibleParts[0].transform, ir.elements[0].transform, 'raw 0.1/0.1：description transform 与 projectToIR 逐位相等')
  }
  {
    // raw -9.998 / -9.998（view 与 instance 均为负小数）
    const project = makeRawProject(-9.998, -9.998)
    ok(validateProject(project).ok === true, 'raw -9.998/-9.998 项目数据层合法')
    const ir = projectToIR(project)
    const rawPlacement = V.toIRPlacement(project.views[0], project.instances[0])
    deepEq(rawPlacement.transform, ir.elements[0].transform, 'raw -9.998/-9.998：toIRPlacement.transform 与 projectToIR(raw) 逐位相等')
    deepEq(rawPlacement.transform.translate, ir.elements[0].transform.translate, 'raw -9.998/-9.998：translate 逐位相等')
    eq(rawPlacement.transform.rotationDeg, 340.004, 'raw -9.998/-9.998 rotationDeg = 340.004')
    const normalized = normalizeProject(project)
    eq(normalized.views[0].rotationDeg, 350.002, '一次归一：normalizeProject rotationDeg = 350.002')
    const normalizedPlacement = V.toIRPlacement(normalized.views[0], normalized.instances[0])
    deepEq(normalizedPlacement.transform, projectToIR(normalized).elements[0].transform, '规范化 -9.998 输入与 projectToIR(normalizeProject(project)) 逐位相等')
    // AUD-11-R1-02：description rotationDeg 直接采用规范化项目值，不再二次归一
    const built = V.buildViewDescription(project, rawDecls())
    ok(built.ok === true, 'raw -9.998 build 成功')
    eq(built.description.views[0].rotationDeg, normalized.views[0].rotationDeg, 'description.views[0].rotationDeg === normalizeProject(project).views[0].rotationDeg')
    eq(built.description.views[0].rotationDeg, 350.002, 'raw -9.998 → description rotationDeg 350.002')
    ok(!Object.is(built.description.views[0].rotationDeg, 350.00199999999995), '不再二次归一为 350.00199999999995')
    deepEq(built.description.views[0].visibleParts[0].transform, normalizedPlacement.transform, 'description transform 与 toIRPlacement(规范化实体) 全等')
    deepEq(built.description.views[0].visibleParts[0].transform, projectToIR(normalized).elements[0].transform, 'description transform 与 projectToIR(normalizeProject(project)) 逐位相等')
  }
  {
    // 仅 view 为 -9.998（instance.rotationDeg=0）：raw 与规范化输入都与原始 projectToIR 逐位相等
    const project = makeRawProject(-9.998, 0)
    ok(validateProject(project).ok === true, '仅 view -9.998 项目数据层合法')
    const ir = projectToIR(project)
    deepEq(V.toIRPlacement(project.views[0], project.instances[0]).transform, ir.elements[0].transform, '仅 view -9.998：raw 放置与 projectToIR(raw) 逐位相等')
    const normalized = normalizeProject(project)
    const normalizedPlacement = V.toIRPlacement(normalized.views[0], normalized.instances[0])
    deepEq(normalizedPlacement.transform, ir.elements[0].transform, '仅 view -9.998：规范化输入也与 projectToIR(raw) 逐位相等')
    const built = V.buildViewDescription(project, rawDecls())
    ok(built.ok === true, '仅 view -9.998 build 成功')
    eq(built.description.views[0].rotationDeg, 350.002, '仅 view -9.998 → description rotationDeg 350.002')
    deepEq(built.description.views[0].visibleParts[0].transform, ir.elements[0].transform, '仅 view -9.998：description transform = projectToIR(raw)')
    deepEq(built.description.views[0].visibleParts[0].transform, normalizedPlacement.transform, '仅 view -9.998：description transform = toIRPlacement(规范化实体)')
  }
  {
    // 整数角 450 → 90 行为不变；raw 450 与规范化 90 的放置一致
    const project = makeRawProject(450, 90)
    const normalized = normalizeProject(project)
    eq(normalized.views[0].rotationDeg, 90, '450 → 90')
    eq(normalized.instances[0].rotationDeg, 90, 'instance 90 不变')
    deepEq(V.toIRPlacement(project.views[0], project.instances[0]).transform, V.toIRPlacement(normalized.views[0], normalized.instances[0]).transform, 'raw 450/90 与规范化 90/90 的 transform 相同')
    const built = V.buildViewDescription(project, rawDecls())
    ok(built.ok === true, '450 build 成功')
    eq(built.description.views[0].rotationDeg, 90, 'description rotationDeg 450 → 90（行为不变）')
  }

  // ---- AUD-11-R1-03：holes 自有属性为 undefined / null 也必须拒绝；真正省略才视为 []
  {
    const { project, decls } = miniSetup()
    decls[0].materialFaces[0].holes = undefined
    const want = wantError('INVALID_FIELD_TYPE', '/visibleParts/0/materialFaces/0/holes', 'view:front-a', { messageIncludes: ['holes'] })
    const result = V.validateVisibleDeclarations(project, decls)
    expectOneFailure(result, want, 'materialFaces[0].holes 自有属性 = undefined → INVALID_FIELD_TYPE（不再当作省略）')
    expectFailure(V.buildViewDescription(project, decls), [want], 'build：materialFaces[0].holes = undefined → 无 description')
  }
  {
    const { project, decls } = miniSetup()
    decls[0].hidden[0].holes = null
    const want = wantError('INVALID_FIELD_TYPE', '/visibleParts/0/hidden/0/holes', 'view:front-a', { messageIncludes: ['holes'] })
    expectOneFailure(V.validateVisibleDeclarations(project, decls), want, 'hidden[0].holes = null → INVALID_FIELD_TYPE')
    expectFailure(V.buildViewDescription(project, decls), [want], 'build：hidden[0].holes = null → 无 description')
  }
  {
    const { project, decls } = miniSetup()
    decls[0].hidden[0].holes = undefined
    expectOneFailure(V.validateVisibleDeclarations(project, decls), wantError('INVALID_FIELD_TYPE', '/visibleParts/0/hidden/0/holes', 'view:front-a'), 'hidden[0].holes = undefined → INVALID_FIELD_TYPE')
  }
  {
    // 真正省略 holes 仍通过（默认 []）；显式 [] 也通过
    const { project, decls } = miniSetup()
    delete decls[0].materialFaces[0].holes
    delete decls[0].hidden[0].holes
    ok(!Object.hasOwn(decls[0].materialFaces[0], 'holes'), '测试前置：materialFaces[0] 确实没有 holes 键')
    const result = V.validateVisibleDeclarations(project, decls)
    ok(result.ok === true && result.errorCount === 0, '省略 holes 键仍通过（按 [] 处理）')
    const built = V.buildViewDescription(project, decls)
    ok(built.ok === true, '省略 holes build 通过')
    deepEq(built.description.views[0].visibleParts[0].materialFaces[0].holes, [], '省略 materialFaces.holes → 描述输出 []')
    deepEq(built.description.views[0].visibleParts[0].hidden[0].holes, [], '省略 hidden.holes → 描述输出 []')
  }
  {
    const { project, decls } = miniSetup()
    decls[0].materialFaces[0].holes = []
    decls[0].hidden[0].holes = []
    ok(V.validateVisibleDeclarations(project, decls).ok === true, '显式 holes: [] 仍通过')
  }
})

// =========================================================================== finalize
const elapsedMs = performance.now() - startedAt
const failedGroups = failures.length
console.log('')
if (failedGroups > 0) {
  console.log(`FAILURES (${failedGroups}):`)
  for (const failure of failures) console.log(`  - ${failure.name}: ${failure.message}`)
}
const summary = {
  groups: groupCount,
  passed: groupCount - failedGroups,
  failed: failedGroups,
  assertions: assertionCount,
  durationMs: Number(elapsedMs.toFixed(1)),
  timings,
}
console.log(`VIEW_SECTION_TESTS groups=${summary.groups} passed=${summary.passed} failed=${summary.failed} assertions=${summary.assertions} durationMs=${summary.durationMs}`)
console.log(`VIEW_SECTION_SUMMARY ${JSON.stringify(summary)}`)
process.exitCode = failedGroups === 0 ? 0 : 1
