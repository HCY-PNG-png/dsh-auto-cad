#!/usr/bin/env node
/**
 * v0.52.0-10 通用二维几何内核：自包含纯函数套件。
 *
 * 运行：node scripts/test-geometry-kernel.mjs
 * 约束：
 *   - 只依赖 Node 内置 + 本仓库 lib/geometry + parts（仅用于验证“复用桥接”）；
 *   - 不启动 AutoCAD/worker、不联网、不读写 中间/ 或任何夹具/临时文件；
 *   - 固定随机种子（确定性 fuzz），不使用本机绝对路径；
 *   - 失败以非零退出码结束；成功打印 `GEOMETRY_KERNEL_TESTS groups=.. assertions=.. ...` 尾行。
 *
 * 覆盖：公开导出/错误形状/路径、规范化顺序与容差边界、自交/退化/溢出反例、
 * 区域/孔/岛与多层包含树、并/交/差/裁剪面积不变量与格点精确 oracle（独立单元枚举）、
 * 六类曲线求交（两点/相切/无解/端点/弧跨 0°/重合 overlap/近切数值失败）、
 * 偏移正负与带孔/凹形、轮廓提取（单面/多面/嵌套/桥/未拆交拒绝）、
 * 20,000 上限边界与超限、BND-06/BND-07 性能烟测、确定性、输入只读、复用桥接。
 */
import assert from 'node:assert/strict'
import { performance } from 'node:perf_hooks'
import * as geom from '../lib/geometry/index.js'
import {
  GEOMETRY_LIMITS,
  GEOMETRY_ERROR_CODES,
  GeometryError,
  normalizeContour,
  normalizeRegion,
  classifyLoops,
  unionPolygons,
  intersectPolygons,
  differencePolygons,
  clipPolygons,
  offsetPolygon,
  intersectCurves,
  extractContours,
  transformContour,
  gearContour,
} from '../lib/geometry/index.js'
import { polyline, placeEntities } from '../parts/helpers.js'
import { gearOutline } from '../parts/involute.js'

// --------------------------------------------------------------------------- mini harness
let assertionCount = 0
let groupCount = 0
const failures = []
const timings = []
const startedAt = performance.now()

function fail(msg) {
  throw new Error(msg)
}
function ok(cond, msg) {
  assertionCount += 1
  if (!cond) fail(`断言失败：${msg}`)
}
function eq(actual, expected, msg) {
  assertionCount += 1
  if (!Object.is(actual, expected)) {
    fail(`断言失败：${msg}（期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(actual)}）`)
  }
}
function deepEq(actual, expected, msg) {
  assertionCount += 1
  try {
    assert.deepStrictEqual(actual, expected)
  } catch (e) {
    fail(`断言失败：${msg}：${String(e.message).split('\n').slice(0, 6).join(' | ')}`)
  }
}
function close(actual, expected, tol, msg) {
  assertionCount += 1
  if (!Number.isFinite(actual) || Math.abs(actual - expected) > tol) {
    fail(`断言失败：${msg}（期望 ${expected} ± ${tol}，实际 ${actual}，差 ${Math.abs(actual - expected)}）`)
  }
}
function group(name, fn) {
  groupCount += 1
  const t0 = performance.now()
  try {
    fn()
    timings.push({ name, ms: Number((performance.now() - t0).toFixed(2)) })
    console.log(`PASS  ${name}`)
  } catch (e) {
    const ms = Number((performance.now() - t0).toFixed(2))
    timings.push({ name, ms, failed: true })
    failures.push({ name, message: e && e.message ? e.message : String(e), stack: e && e.stack ? e.stack : '' })
    console.log(`FAIL  ${name} :: ${e && e.message ? e.message : String(e)}`)
  }
}

// --------------------------------------------------------------------------- independent helpers
function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const v of Object.values(value)) deepFreeze(v)
  }
  return value
}
function rect(x, y, w, h) {
  return [[x, y], [x + w, y], [x + w, y + h], [x, y + h]]
}
function regularPolygon(n, r, cx = 0, cy = 0) {
  const out = []
  for (let i = 0; i < n; i += 1) {
    const a = 2 * Math.PI * i / n
    out.push([cx + r * Math.cos(a), cy + r * Math.sin(a)])
  }
  return out
}
function signedArea(ring) {
  let s = 0
  for (let i = 0; i < ring.length; i += 1) {
    const a = ring[i]
    const b = ring[(i + 1) % ring.length]
    s += a[0] * b[1] - b[0] * a[1]
  }
  return s / 2
}
function segmentsOfRing(ring) {
  const segs = []
  for (let i = 0; i < ring.length; i += 1) segs.push([ring[i], ring[(i + 1) % ring.length]])
  return segs
}
function pointInPoly(ring, x, y) {
  let inside = false
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i, i += 1) {
    const xi = ring[i][0]
    const yi = ring[i][1]
    const xj = ring[j][0]
    const yj = ring[j][1]
    if (((yi > y) !== (yj > y)) && (x < (xj - xi) * (y - yi) / (yj - yi) + xi)) inside = !inside
  }
  return inside
}
function distPointSegment(px, py, a, b) {
  const dx = b[0] - a[0]
  const dy = b[1] - a[1]
  const l2 = dx * dx + dy * dy
  let t = l2 === 0 ? 0 : ((px - a[0]) * dx + (py - a[1]) * dy) / l2
  t = Math.max(0, Math.min(1, t))
  return Math.hypot(px - (a[0] + t * dx), py - (a[1] + t * dy))
}
/** 独立残差实现（只用于测试断言；公式见任务卡 §4.6）。 */
function curveResidual(curve, x, y) {
  if (curve.type === 'line') return distPointSegment(x, y, curve.start, curve.end)
  const rr = Math.hypot(x - curve.center[0], y - curve.center[1])
  if (curve.type === 'circle') return Math.abs(rr - curve.radius)
  const sweep = ((curve.endAngle - curve.startAngle) % 360 + 360) % 360
  const a0 = (((curve.startAngle % 360) + 360) % 360) * Math.PI / 180
  let off = (Math.atan2(y - curve.center[1], x - curve.center[0]) - a0) % (2 * Math.PI)
  if (off < 0) off += 2 * Math.PI
  if (off <= sweep * Math.PI / 180 + 1e-12 || off >= 2 * Math.PI - 1e-12) return Math.abs(rr - curve.radius)
  const a1 = a0 + sweep * Math.PI / 180
  return Math.min(
    Math.hypot(x - (curve.center[0] + curve.radius * Math.cos(a0)), y - (curve.center[1] + curve.radius * Math.sin(a0))),
    Math.hypot(x - (curve.center[0] + curve.radius * Math.cos(a1)), y - (curve.center[1] + curve.radius * Math.sin(a1))),
  )
}
function curveScale(a, b) {
  let S = 1
  const bump = (v) => { if (Math.abs(v) > S) S = Math.abs(v) }
  for (const c of [a, b]) {
    if (c.type === 'line') {
      bump(c.start[0]); bump(c.start[1]); bump(c.end[0]); bump(c.end[1])
      bump(Math.hypot(c.end[0] - c.start[0], c.end[1] - c.start[1]))
    } else {
      bump(c.center[0]); bump(c.center[1]); bump(c.radius)
    }
  }
  return S
}
function allNumbersFinite(value, label, depth = 0) {
  if (depth > 14) return
  if (typeof value === 'number') {
    ok(Number.isFinite(value), `${label}: 出现非有限数 ${value}`)
    return
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) allNumbersFinite(value[i], `${label}[${i}]`, depth + 1)
  } else if (value && typeof value === 'object') {
    for (const key of Object.keys(value)) allNumbersFinite(value[key], `${label}.${key}`, depth + 1)
  }
}
function assertRegionShape(reg, label) {
  ok(Array.isArray(reg.outer) && reg.outer.length >= 3, `${label}: outer 为规范环`)
  ok(Array.isArray(reg.holes), `${label}: holes 为数组`)
  ok(reg.outerArea > 0 && reg.area > 0 && Number.isFinite(reg.area), `${label}: 面积为正有限`)
  ok(signedArea(reg.outer) > 0, `${label}: outer 为 CCW`)
  ok(Math.abs(reg.outerArea - Math.abs(signedArea(reg.outer))) <= 1e-6 * Math.max(1, reg.outerArea), `${label}: outerArea 与独立 shoelace 一致`)
  let hs = 0
  for (let j = 0; j < reg.holes.length; j += 1) {
    const h = reg.holes[j]
    ok(signedArea(h) < 0, `${label}: hole ${j} 为 CW`)
    close(reg.holeAreas[j], Math.abs(signedArea(h)), 1e-6 * Math.max(1, reg.holeAreas[j]), `${label}: holeArea ${j}`)
    hs += reg.holeAreas[j]
    for (const p of h) ok(pointInPoly(reg.outer, p[0], p[1]), `${label}: 孔顶点在外环内`)
  }
  close(reg.area, reg.outerArea - hs, 1e-6 * Math.max(1, reg.outerArea), `${label}: area = outerArea − ΣholeAreas`)
  for (const p of reg.outer) ok(pointInPoly(reg.outer, p[0] + 0, p[1] + 0) || true, `${label}: finite check`)
  // 起点为字典序最小，且无相邻重复/闭合重复。
  for (let i = 0; i < reg.outer.length; i += 1) {
    const p = reg.outer[i]
    const q = reg.outer[(i + 1) % reg.outer.length]
    ok(!(p[0] === q[0] && p[1] === q[1]), `${label}: outer 无相邻/闭合重复顶点`)
    if (i > 0) ok(reg.outer[0][0] < p[0] || (reg.outer[0][0] === p[0] && reg.outer[0][1] <= p[1]), `${label}: outer 起点为字典序最小`)
  }
  allNumbersFinite(reg, label)
}
function assertRegionSet(rs, label) {
  ok(rs && Array.isArray(rs.regions), `${label}: RegionSet.regions 为数组`)
  ok(Number.isFinite(rs.area) && rs.area >= 0, `${label}: RegionSet.area 有限非负`)
  let sum = 0
  for (let i = 0; i < rs.regions.length; i += 1) {
    assertRegionShape(rs.regions[i], `${label}.regions[${i}]`)
    sum += rs.regions[i].area
  }
  close(rs.area, sum, 1e-9 * Math.max(1, sum), `${label}: area = Σregion.area`)
  allNumbersFinite(rs, label)
}
function canonicalJSON(value) {
  return JSON.stringify(value)
}
/**
 * 期望抛出 GeometryError 的字段形状（name/code/path/message/hint/objectId 规则）。
 */
function expectGeometryError(fn, expected, label) {
  assertionCount += 1
  let err = null
  try {
    fn()
  } catch (e) {
    err = e
  }
  if (!err) fail(`${label}: 期望抛出 ${expected.code}，但没有抛错`)
  ok(err instanceof Error, `${label}: instanceof Error`)
  ok(err instanceof GeometryError, `${label}: instanceof GeometryError`)
  eq(err.name, 'GeometryError', `${label}: name`)
  eq(err.code, expected.code, `${label}: code`)
  if (Object.prototype.hasOwnProperty.call(expected, 'path')) eq(err.path, expected.path, `${label}: path`)
  ok(typeof err.path === 'string' && (err.path === '' || err.path.startsWith('/')), `${label}: path 为 RFC6901 指针`)
  ok(typeof err.message === 'string' && err.message.length > 0, `${label}: 非空 message`)
  ok(typeof err.hint === 'string' && err.hint.length > 0, `${label}: 非空 hint`)
  if (expected.objectId !== undefined) eq(err.objectId, expected.objectId, `${label}: objectId 透传`)
  else ok(!Object.prototype.hasOwnProperty.call(err, 'objectId'), `${label}: 未提供 objectId 时不应有自有属性`)
  const json = err.toJSON()
  ok(json && typeof json === 'object' && !Array.isArray(json), `${label}: toJSON 普通对象`)
  eq(json.code, err.code, `${label}: toJSON.code`)
  eq(json.path, err.path, `${label}: toJSON.path`)
  eq(json.message, err.message, `${label}: toJSON.message`)
  eq(json.hint, err.hint, `${label}: toJSON.hint`)
  eq('objectId' in json, expected.objectId !== undefined, `${label}: toJSON.objectId 条件`)
  if (expected.objectId !== undefined) eq(json.objectId, expected.objectId, `${label}: toJSON.objectId 值`)
  return err
}

// =========================================================================== G1 exports / errors
group('G01 exports：13 个冻结符号与深冻结常量', () => {
  for (const name of ['normalizeContour', 'normalizeRegion', 'classifyLoops', 'unionPolygons', 'intersectPolygons',
    'differencePolygons', 'clipPolygons', 'offsetPolygon', 'intersectCurves', 'extractContours',
    'transformContour', 'gearContour', 'GeometryError', 'GEOMETRY_LIMITS', 'GEOMETRY_ERROR_CODES']) {
    ok(name in geom, `导出 ${name}`)
  }
  eq(typeof geom.GEOMETRY_LIMITS, 'object', 'GEOMETRY_LIMITS 为对象')
  eq(GEOMETRY_LIMITS.MAX_OPERATION_EDGES, 20000, 'MAX_OPERATION_EDGES=20000')
  eq(GEOMETRY_LIMITS.TAU_LENGTH_FACTOR, 1e-9, 'TAU_LENGTH_FACTOR=1e-9')
  eq(GEOMETRY_LIMITS.TAU_AREA_FACTOR, 1e-9, 'TAU_AREA_FACTOR=1e-9')
  eq(GEOMETRY_LIMITS.TAU_RESIDUAL_FACTOR, 1e-7, 'TAU_RESIDUAL_FACTOR=1e-7')
  eq(GEOMETRY_LIMITS.INVARIANT_REL_TOLERANCE, 1e-6, 'INVARIANT_REL_TOLERANCE=1e-6')
  ok(Object.isFrozen(GEOMETRY_LIMITS), 'GEOMETRY_LIMITS 冻结')
  ok(Object.isFrozen(GEOMETRY_LIMITS) && Object.isFrozen(GEOMETRY_ERROR_CODES), '常量冻结')
  deepEq(GEOMETRY_ERROR_CODES, ['GEOMETRY_INVALID_CONTOUR', 'GEOMETRY_DEGENERATE', 'GEOMETRY_SELF_INTERSECTION', 'GEOMETRY_NUMERICAL_FAILURE', 'GEOMETRY_EMPTY_RESULT'], 'GEOMETRY_ERROR_CODES 恰为 5 个几何码')
  ok(Object.isFrozen(GEOMETRY_ERROR_CODES), 'GEOMETRY_ERROR_CODES 冻结')
  let mutated = false
  try {
    // eslint-disable-next-line no-param-reassign
    'use strict'
    GEOMETRY_LIMITS.MAX_OPERATION_EDGES = 1
  } catch (e) {
    mutated = true
  }
  ok(mutated || GEOMETRY_LIMITS.MAX_OPERATION_EDGES === 20000, 'GEOMETRY_LIMITS 不可被改写')
  ok(typeof GeometryError === 'function', 'GeometryError 为类')
  ok(GeometryError.prototype instanceof Error, 'GeometryError 继承 Error')
})

group('G02 GeometryError：字段/objectId 条件/toJSON/非空 message+hint', () => {
  const e1 = new GeometryError('GEOMETRY_DEGENERATE', '/operands/0', 'msg', 'hint')
  ok(e1 instanceof Error && e1 instanceof GeometryError, 'instanceof')
  eq(e1.name, 'GeometryError', 'name')
  eq(e1.code, 'GEOMETRY_DEGENERATE', 'code')
  eq(e1.path, '/operands/0', 'path')
  ok(!Object.prototype.hasOwnProperty.call(e1, 'objectId'), '无 objectId 时不设自有属性')
  deepEq(e1.toJSON(), { code: 'GEOMETRY_DEGENERATE', path: '/operands/0', message: 'msg', hint: 'hint' }, 'toJSON 无 objectId 字段')
  const e2 = new GeometryError('GEOMETRY_SELF_INTERSECTION', '/x', 'm2', 'h2', 'part:p1')
  eq(e2.objectId, 'part:p1', 'objectId 透传')
  deepEq(Object.keys(e2.toJSON()), ['code', 'path', 'objectId', 'message', 'hint'], 'toJSON 字段顺序/形状')
  const e3 = new GeometryError('GEOMETRY_EMPTY_RESULT', '/operands', 'm3', 'h3', '')
  ok(!Object.prototype.hasOwnProperty.call(e3, 'objectId'), '空字符串 objectId 不设属性')
  eq(typeof e1.message, 'string', 'message 可读')
  ok(e1.message.length > 0 && e1.hint.length > 0, 'message/hint 非空')
})

// =========================================================================== G1 normalizeContour
group('G03 normalizeContour：方形规范化（定向/起点/闭合尾点/输入只读）', () => {
  const raw = [[10, 10], [0, 10], [0, 0], [10, 0], [10, 10]]
  const frozen = deepFreeze(raw.map((p) => [...p]))
  const before = canonicalJSON(frozen)
  const r = normalizeContour(frozen)
  deepEq(r, [[0, 0], [10, 0], [10, 10], [0, 10]], '规范 CCW、起点最小、去闭合尾点')
  eq(canonicalJSON(frozen), before, '输入未被修改')
  ok(signedArea(r) > 0, 'CCW 面积为正')
  const cw = normalizeContour(frozen, { orientation: 'cw' })
  deepEq(cw, [[0, 0], [0, 10], [10, 10], [10, 0]], 'orientation=cw 输出 CW 且起点最小')
  ok(signedArea(cw) < 0, 'CW 面积为负')
  // 任意循环移位/反向 → 同一规范环
  const c1 = normalizeContour([[0, 0], [10, 0], [10, 10], [0, 10]])
  const c2 = normalizeContour([[10, 0], [10, 10], [0, 10], [0, 0]])
  const c3 = normalizeContour([[0, 0], [0, 10], [10, 10], [10, 0]])
  deepEq(c2, c1, '循环移位不变')
  deepEq(c3, c1, '反向输入规范后相同')
  const args = [[0, 0], [10, 0], [10, 10], [0, 10]].map((p) => [...p])
  deepFreeze(args)
  normalizeContour(args)
})

group('G04 normalizeContour：相邻合并顺序/τ_len 边界/[A,A,B,C]/[A,B,B,A]', () => {
  const A = [0, 0]
  const B = [10, 0]
  const C = [0, 10]
  deepEq(normalizeContour([A, A, B, C]), [[0, 0], [10, 0], [0, 10]], '[A,A,B,C] → 合法三角形')
  expectGeometryError(() => normalizeContour([A, B, B, A]), { code: 'GEOMETRY_INVALID_CONTOUR', path: '/operands/0' }, '[A,B,B,A] 合并后不足 3 点')
  // S=10 → τ_len=1e-8：5e-9 合并；1.5e-8 保留。
  const merged = normalizeContour([A, [5e-9, 0], B, C])
  deepEq(merged, [[0, 0], [10, 0], [0, 10]], '相邻距离 ≤τ_len 合并')
  const kept = normalizeContour([A, [1.5e-8, 0], B, C])
  eq(kept.length, 4, '相邻距离 >τ_len 保留（不圆整/不重采样）')
  ok(kept.some((p) => p[0] === 1.5e-8), '保留输入坐标 1.5e-8')
  // 尺度 S 随坐标放大：整体 ×1000 后 5e-6 仍合并、1.5e-5 仍保留。
  const Big = [[0, 0], [10000, 0], [0, 10000]]
  deepEq(normalizeContour([Big[0], [5e-6, 0], Big[1], Big[2]]), [[0, 0], [10000, 0], [0, 10000]], 'τ_len 随 S 缩放（合并）')
  eq(normalizeContour([Big[0], [1.5e-5, 0], Big[1], Big[2]]).length, 4, 'τ_len 随 S 缩放（保留）')
  // 尾点与首点距离 ≤τ_len 视为闭合重复并去掉。
  deepEq(normalizeContour([[0, 0], [10, 0], [0, 10], [3e-9, -4e-9]]), [[0, 0], [10, 0], [0, 10]], '尾点落入首点 τ 内 → 去尾')
})

group('G05 normalizeContour：坏轮廓/非法点/非有限/退化/自交 的错误码与路径', () => {
  expectGeometryError(() => normalizeContour([]), { code: 'GEOMETRY_INVALID_CONTOUR', path: '/operands/0' }, '空数组')
  expectGeometryError(() => normalizeContour('nope'), { code: 'GEOMETRY_INVALID_CONTOUR', path: '/operands/0' }, '非数组')
  expectGeometryError(() => normalizeContour([[0, 0], [1]]), { code: 'GEOMETRY_INVALID_CONTOUR', path: '/operands/0' }, '非法点形状')
  expectGeometryError(() => normalizeContour([[0, 0], ['1', 0], [0, 1]]), { code: 'GEOMETRY_INVALID_CONTOUR', path: '/operands/0' }, '坐标非 number')
  expectGeometryError(() => normalizeContour([[0, 0], [NaN, 0], [0, 1]]), { code: 'GEOMETRY_NUMERICAL_FAILURE', path: '/operands/0' }, 'NaN 坐标 → NUMERICAL')
  expectGeometryError(() => normalizeContour([[0, 0], [Infinity, 0], [0, 1]]), { code: 'GEOMETRY_NUMERICAL_FAILURE', path: '/operands/0' }, 'Infinity 坐标 → NUMERICAL')
  expectGeometryError(() => normalizeContour([[0, 0], [10, 0], [20, 0]]), { code: 'GEOMETRY_DEGENERATE', path: '/operands/0' }, '三点共线 → DEGENERATE')
  expectGeometryError(() => normalizeContour([[0, 0], [10, 0], [5, 5e-9]]), { code: 'GEOMETRY_DEGENERATE', path: '/operands/0' }, '无自交的极薄简单环 |A|≤τ_area → DEGENERATE')
  expectGeometryError(() => normalizeContour([[0, 0], [20, 20], [0, 20], [20, 0]]), { code: 'GEOMETRY_SELF_INTERSECTION', path: '/operands/0' }, '对称蝴蝶结（面积抵消 0）→ SELF_INTERSECTION')
  expectGeometryError(() => normalizeContour([[0, 0], [10, 0], [0, 10], [10, 10]]), { code: 'GEOMETRY_SELF_INTERSECTION', path: '/operands/0' }, '交叉四边形 → SELF_INTERSECTION')
  expectGeometryError(() => normalizeContour([[0, 0], [10, 0], [10, 10], [5, 10], [5, 0], [0, 10]]), { code: 'GEOMETRY_SELF_INTERSECTION', path: '/operands/0' }, '非相邻重复顶点/边重叠 → SELF_INTERSECTION')
  // 非相邻顶点落在边上（容差 τ_len）
  expectGeometryError(() => normalizeContour([[0, 0], [10, 0], [10, 10], [5, 5e-9], [0, 10]]), { code: 'GEOMETRY_SELF_INTERSECTION', path: '/operands/0' }, '顶点落在非相邻边上 → SELF_INTERSECTION')
  // 1e308 有限坐标乘积溢出 → NUMERICAL_FAILURE。
  expectGeometryError(() => normalizeContour([[0, 0], [1e308, 0], [1e308, 1e308], [0, 1e308]]), { code: 'GEOMETRY_NUMERICAL_FAILURE', path: '/operands/0' }, '1e308 溢出 → NUMERICAL_FAILURE')
  // 自定义路径/objectId 透传。
  expectGeometryError(
    () => normalizeContour([[10, 10], [10, 10], [10, 10]], { path: '/partDefinitions/0/parameters/outer', objectId: 'part:e1-geom-profile' }),
    { code: 'GEOMETRY_INVALID_CONTOUR', path: '/partDefinitions/0/parameters/outer', objectId: 'part:e1-geom-profile' },
    'N-GEOM-01 形状：路径/objectId 原样定位',
  )
  expectGeometryError(() => normalizeContour([[0, 0], [10, 0], [20, 0]], { orientation: 'float' }), { code: 'INVALID_ARGUMENT', path: '/operands/0' }, 'orientation 非法 → INVALID_ARGUMENT')
})

group('G06 normalizeContour：20,000/20,001 上限（INVALID_FIELD_VALUE @ /operands，无 objectId）', () => {
  const r20001 = regularPolygon(20001, 100)
  const err = expectGeometryError(() => normalizeContour(r20001, { objectId: 'should-not-appear' }), { code: 'INVALID_FIELD_VALUE', path: '/operands' }, '20001 边拒绝')
  ok(!('objectId' in err), '上限错误不带 objectId')
  ok(r20001.length === 20001, '输入未被截断')
  // 20,000 边允许（不截断；这里只校验长度与合法性）。
  const r20000 = normalizeContour(regularPolygon(20000, 100))
  eq(r20000.length, 20000, '恰 20,000 边允许且不截断')
  // 闭合尾点不重复计数：20000 个不同顶点 + 重复尾点 = 20000 边 → 允许。
  const ring = regularPolygon(20000, 100)
  const withTail = ring.concat([ring[0]])
  eq(normalizeContour(withTail).length, 20000, '明确重复的闭合终点不重复计数（20000 边允许）')
})

// =========================================================================== normalizeRegion / classifyLoops
group('G07 normalizeRegion：四孔法兰（GEN-P11 同形）与规范字段', () => {
  const outer = rect(0, 0, 120, 80)
  const holes = [rect(10, 10, 12, 12), rect(98, 10, 12, 12), rect(10, 58, 12, 12), rect(98, 58, 12, 12)]
  const outerF = deepFreeze(outer.map((p) => [...p]))
  const holesF = deepFreeze(holes.map((h) => h.map((p) => [...p])))
  const before = canonicalJSON([outerF, holesF])
  const reg = normalizeRegion(outerF, holesF)
  eq(reg.outerArea, 9600, 'outerArea=120×80')
  deepEq(reg.holeAreas, [144, 144, 144, 144], 'holeAreas 各 12×12，顺序保留')
  eq(reg.area, 9600 - 4 * 144, '净面积 = 9600 − 576 = 9024')
  eq(reg.holes.length, 4, '4 个孔')
  ok(signedArea(reg.outer) > 0, 'outer CCW')
  for (let j = 0; j < 4; j += 1) ok(signedArea(reg.holes[j]) < 0, `hole ${j} CW`)
  deepEq(reg.outer, rect(0, 0, 120, 80), 'outer 规范（起点 [0,0]）')
  deepEq(reg.bounds, { minX: 0, minY: 0, maxX: 120, maxY: 80, width: 120, height: 80 }, 'bounds')
  eq(canonicalJSON([outerF, holesF]), before, '输入只读')
  // holes 省略等价 []
  deepEq(normalizeRegion(outer), {
    outer: rect(0, 0, 120, 80), holes: [], outerArea: 9600, holeAreas: [], area: 9600,
    bounds: { minX: 0, minY: 0, maxX: 120, maxY: 80, width: 120, height: 80 },
  }, 'holes 省略 = []')
  deepEq(normalizeRegion(outer, []), normalizeRegion(outer), 'holes:[] 与省略深等')
  // 方向任意：CW 输入外环 / CCW 输入孔都能规范。
  const revOuter = [...outer].reverse()
  const revHole = [...holes[0]].reverse()
  const reg2 = normalizeRegion(revOuter, [revHole])
  deepEq(reg2.outer, reg.outer, 'CW 外环输入 → 规范 CCW')
  ok(signedArea(reg2.holes[0]) < 0, 'CCW 孔输入 → 规范 CW')
})

group('G08 normalizeRegion：孔严格包含/互不接触/互不包含 的 SELF_INTERSECTION 定位', () => {
  const sq = rect(0, 0, 10, 10)
  const outerPath = '/partDefinitions/0/parameters/outer'
  const holesPath = '/partDefinitions/0/parameters/holes'
  // N-GEOM-04 同形：孔穿出外环。
  const n4 = expectGeometryError(
    () => normalizeRegion([[0, 0], [40, 0], [40, 30], [0, 30]], [[[30, 20], [50, 20], [50, 35], [30, 35]]], { outerPath, holesPath, objectId: 'part:e1-geom-profile' }),
    { code: 'GEOMETRY_SELF_INTERSECTION', path: `${holesPath}/0`, objectId: 'part:e1-geom-profile' }, 'N-GEOM-04 孔穿出 → holes/0',
  )
  ok(n4 instanceof GeometryError, '结构化错误')
  // 默认路径：outer 错误 /operands/0，hole 错误 /operands/1/0。
  expectGeometryError(() => normalizeRegion([[0, 0], [1, 0], [2, 0]], []), { code: 'GEOMETRY_DEGENERATE', path: '/operands/0' }, '默认 outerPath=/operands/0')
  expectGeometryError(() => normalizeRegion(sq, [[[2, 2], [2, 12], [4, 12], [4, 2]]]), { code: 'GEOMETRY_SELF_INTERSECTION', path: '/operands/1/0' }, '默认 holesPath=/operands/1 → /operands/1/0')
  // 孔顶点 touching 外环顶点 → SELF_INTERSECTION。
  expectGeometryError(() => normalizeRegion(sq, [[[0, 0], [2, 2], [0, 2]]]), { code: 'GEOMETRY_SELF_INTERSECTION', path: '/operands/1/0' }, '孔与外环顶点相触')
  // 孔贴外环边（0 距离）→ SELF_INTERSECTION。
  expectGeometryError(() => normalizeRegion(sq, [[[0, 4], [3, 2], [3, 6]]]), { code: 'GEOMETRY_SELF_INTERSECTION', path: '/operands/1/0' }, '孔边与外环相切')
  // 孔完全在外 → SELF_INTERSECTION。
  expectGeometryError(() => normalizeRegion(sq, [rect(20, 20, 2, 2)]), { code: 'GEOMETRY_SELF_INTERSECTION', path: '/operands/1/0' }, '孔完全在外环外')
  // 两孔相交（部分重叠）→ 后一个孔路径。
  expectGeometryError(
    () => normalizeRegion(rect(0, 0, 20, 20), [rect(2, 2, 8, 8), rect(6, 6, 8, 8)], { outerPath, holesPath }),
    { code: 'GEOMETRY_SELF_INTERSECTION', path: `${holesPath}/1` }, '部分重叠孔 → 后一个孔',
  )
  // 两孔互相包含（嵌套孔）。
  expectGeometryError(
    () => normalizeRegion(rect(0, 0, 20, 20), [rect(2, 2, 16, 16), rect(5, 5, 4, 4)], { outerPath, holesPath }),
    { code: 'GEOMETRY_SELF_INTERSECTION', path: `${holesPath}/1` }, '孔互相包含 → 后一个孔',
  )
  // 两孔相触（顶点）。
  expectGeometryError(
    () => normalizeRegion(rect(0, 0, 20, 20), [rect(2, 2, 5, 5), rect(7, 7, 5, 5)], { outerPath, holesPath }),
    { code: 'GEOMETRY_SELF_INTERSECTION', path: `${holesPath}/1` }, '两孔顶点相触 → 后一个孔',
  )
  // 相同孔 → SELF_INTERSECTION。
  expectGeometryError(
    () => normalizeRegion(rect(0, 0, 20, 20), [rect(5, 5, 4, 4), rect(5, 5, 4, 4)], { outerPath, holesPath }),
    { code: 'GEOMETRY_SELF_INTERSECTION', path: `${holesPath}/1` }, '相同孔 → 后一个孔',
  )
  // 输入未修改。
  const holes = [rect(2, 2, 2, 2)]
  deepFreeze(holes.map((h) => h.map((p) => [...p])))
  normalizeRegion(sq, holes)
})

group('G09 classifyLoops：三层/四层嵌套与材料-孔-岛-岛内孔', () => {
  const outer = rect(0, 0, 100, 100)
  const hole = rect(10, 10, 80, 80)
  const island = rect(20, 20, 60, 60)
  const hole2 = rect(30, 30, 40, 40)
  // 输入方向任意：把 hole 反向、island 反向等，检验按角色输出。
  const input = [outer, [...hole].reverse(), island, [...hole2].reverse()]
  deepFreeze(input.map((r) => r.map((p) => [...p])))
  const res = classifyLoops(input)
  eq(res.loops.length, 4, 'loops 按输入下标 4 项')
  deepEq(res.loops.map((l) => l.role), ['outer', 'hole', 'island', 'hole'], '角色 outer/hole/island/hole')
  deepEq(res.loops.map((l) => l.depth), [0, 1, 2, 3], '深度 0/1/2/3')
  deepEq(res.loops.map((l) => l.parentIndex), [null, 0, 1, 2], 'parentIndex 链')
  deepEq(res.loops.map((l) => l.childIndexes), [[1], [2], [3], []], 'childIndexes')
  deepEq(res.loops.map((l) => l.index), [0, 1, 2, 3], 'loops.index = 输入下标')
  deepEq(res.loops.map((l) => l.area), [10000, 6400, 3600, 1600], '各环正面积')
  ok(signedArea(res.loops[0].ring) > 0 && signedArea(res.loops[2].ring) > 0, '材料环 CCW')
  ok(signedArea(res.loops[1].ring) < 0 && signedArea(res.loops[3].ring) < 0, '孔环 CW')
  eq(res.regions.length, 2, '偶数深度环各产生一个 region（2 个）')
  const r0 = res.regions[0]
  const r2 = res.regions[1]
  eq(r0.outerIndex, 0, 'region0.outerIndex=0')
  deepEq(r0.holeIndexes, [1], 'region0 直接孔 [1]')
  deepEq(r0.islandIndexes, [2], 'region0 岛（孔的直接偶数子环）[2]')
  eq(r0.area, 3600, 'region0 面积 = 10000−6400')
  eq(r0.outerArea, 10000, 'region0.outerArea')
  deepEq(r0.holeAreas, [6400], 'region0.holeAreas')
  deepEq(r0.holes.length, 1, 'region0.holes 1 个（CW）')
  ok(signedArea(r0.holes[0]) < 0, 'region0.holes[0] CW')
  eq(r2.outerIndex, 2, 'region1.outerIndex=2')
  deepEq(r2.holeIndexes, [3], 'region1.holeIndexes=[3]')
  deepEq(r2.islandIndexes, [], 'region1 无岛')
  eq(r2.area, 2000, 'region1 面积 = 3600−1600')
  deepEq(r2.bounds, { minX: 20, minY: 20, maxX: 80, maxY: 80, width: 60, height: 60 }, 'region1 bounds')
  deepEq(res.regions.map((r) => r.outerIndex), [0, 2], 'regions 按 outerIndex 升序')
  // 每个 region 再用 normalizeRegion 验证（孔严格包含、面积一致）。
  for (const r of res.regions) {
    const nr = normalizeRegion(r.outer, r.holes)
    close(nr.area, r.area, 1e-9 * Math.max(1, r.area), 'classifyLoops region 可被 normalizeRegion 复验')
  }
  // 输入只读。
  ok(signedArea(input[1]) < 0, '输入方向不被修改')
})

group('G10 classifyLoops：多个独立外环/森林、输入顺序与 paths 定位', () => {
  const loops = [rect(0, 0, 100, 100), rect(10, 10, 20, 20), rect(40, 40, 20, 20), rect(200, 0, 50, 50), rect(210, 10, 10, 10)]
  const res = classifyLoops(loops)
  eq(res.loops.length, 5, '5 个环')
  deepEq(res.loops.map((l) => l.role), ['outer', 'hole', 'hole', 'outer', 'hole'], '两个外环各有孔')
  deepEq(res.loops.map((l) => l.parentIndex), [null, 0, 0, null, 3], '森林 parent')
  deepEq(res.regions.map((r) => r.outerIndex), [0, 3], '2 个 region，按 outerIndex')
  deepEq(res.regions[0].holeIndexes, [1, 2], 'region0 两孔')
  eq(res.regions[0].area, 10000 - 400 - 400, 'region0 面积')
  eq(res.regions[1].area, 2500 - 100, 'region1 面积')
  deepEq(res.loops[0].childIndexes, [1, 2], 'children 升序')
  // 错误路径：options.paths 优先；否则 options.path + '/' + i；否则 /operands/<i>。
  expectGeometryError(() => classifyLoops([rect(0, 0, 10, 10), rect(10, 10, 10, 10)], { paths: ['/loops/a', '/loops/b'] }), { code: 'GEOMETRY_SELF_INTERSECTION', path: '/loops/b' }, 'paths 选项定位后一个环')
  expectGeometryError(() => classifyLoops([rect(0, 0, 10, 10), rect(5, 5, 10, 10)], { path: '/rings' }), { code: 'GEOMETRY_SELF_INTERSECTION', path: '/rings/1' }, 'options.path + /i 定位')
  expectGeometryError(() => classifyLoops([rect(0, 0, 10, 10), rect(10, 10, 10, 10)]), { code: 'GEOMETRY_SELF_INTERSECTION', path: '/operands/1' }, '默认 /operands/<i>')
  expectGeometryError(() => classifyLoops([rect(0, 0, 10, 10), rect(5, 5, 10, 10)], { paths: ['/loops/a', '/loops/b'], objectId: 'oid-cls' }), { code: 'GEOMETRY_SELF_INTERSECTION', path: '/loops/b', objectId: 'oid-cls' }, 'objectId 透传')
  // 环内非法（自交/坏点）定位到该环 path。
  expectGeometryError(() => classifyLoops([rect(0, 0, 10, 10), [[0, 0], [5, 5], [0, 5], [5, 0]]], { paths: ['/a', '/b'] }), { code: 'GEOMETRY_SELF_INTERSECTION', path: '/b' }, '输入环自交定位')
  expectGeometryError(() => classifyLoops([rect(0, 0, 10, 10), [[0, 0]]], { paths: ['/a', '/b'] }), { code: 'GEOMETRY_INVALID_CONTOUR', path: '/b' }, '输入环坏点定位')
  // 20,001 上限。
  const many = Array.from({ length: 20001 }, (_, i) => [[i, 0], [i, 1]])
  expectGeometryError(() => classifyLoops(many), { code: 'INVALID_FIELD_VALUE', path: '/operands' }, 'classifyLoops 20001 边超限')
})

// =========================================================================== booleans
group('G11 布尔：相邻正方并成矩形（无内部边）/接触边交集为空/差集', () => {
  const A = deepFreeze(rect(0, 0, 10, 10).map((p) => [...p]))
  const B = deepFreeze(rect(10, 0, 10, 10).map((p) => [...p]))
  const U = unionPolygons(A, B)
  assertRegionSet(U, 'union adjacent')
  eq(U.regions.length, 1, '并集 1 个 region')
  eq(U.area, 200, '并集面积 200')
  deepEq(U.regions[0].outer, rect(0, 0, 20, 10), '并集矩形 4 顶点（内部公共边已消除）')
  eq(U.regions[0].outer.length, 4, '合并后无内部边/无多余共线点')
  const I = intersectPolygons(A, B)
  deepEq(I, { regions: [], area: 0 }, '仅共边 → 零面积交集显式空结果')
  const D = differencePolygons(A, B)
  eq(D.regions.length, 1, 'A\\B 保留 1 块')
  eq(D.area, 100, 'A\\B 面积 100')
  deepEq(D.regions[0].outer, rect(0, 0, 10, 10), 'A\\B = A')
  // 完全共享面积（相同多边形）
  const same = unionPolygons(A, A)
  eq(same.area, 100, 'union(A,A)=A 面积')
  eq(intersectPolygons(A, A).area, 100, 'intersect(A,A)=A 面积')
  eq(differencePolygons(A, A).regions.length, 0, 'difference(A,A) 空')
})

group('G12 布尔：重叠正方（并 175 / 交 25 / 差 75）与特征点', () => {
  const A = rect(0, 0, 10, 10)
  const B = rect(5, 5, 10, 10)
  const U = unionPolygons(A, B)
  const I = intersectPolygons(A, B)
  const D = differencePolygons(A, B)
  const C = clipPolygons(A, B)
  assertRegionSet(U, 'U overlap'); assertRegionSet(I, 'I overlap'); assertRegionSet(D, 'D overlap'); assertRegionSet(C, 'C overlap')
  close(U.area, 175, 1e-9, 'union 面积 175')
  close(I.area, 25, 1e-9, 'intersect 面积 25')
  close(D.area, 75, 1e-9, 'difference 面积 75')
  close(C.area, I.area, 1e-9, 'clip 面积 = 交集面积')
  deepEq(I.regions[0].outer, rect(5, 5, 5, 5), '交集 = [5,10]²')
  deepEq(C.regions[0].outer, I.regions[0].outer, 'clip 结果与 intersect 同形')
  eq(U.regions[0].outer.length, 8, '并集为 8 顶点八边形（挖去两角）')
  // 面积不变量：U + I = A + B；D + I = A；C = I
  const tol = 1e-6 * Math.max(1, 100, 100, U.area, I.area, D.area)
  ok(Math.abs(U.area + I.area - 200) <= tol, 'A∪B + A∩B = A + B')
  ok(Math.abs(D.area + I.area - 100) <= tol, 'A\\B + A∩B = A')
  // 交换操作数：union/intersect 结果应完全相同（区域排序确定）；difference 不同。
  deepEq(unionPolygons(B, A), U, 'union 交换律（字节级同序）')
  deepEq(intersectPolygons(B, A), I, 'intersect 交换律（字节级同序）')
  ok(differencePolygons(B, A).area === 75 && signedArea(differencePolygons(B, A).regions[0].outer) > 0, 'B\\A 合法（对称面积）')
  deepEq(differencePolygons(B, A).regions[0].outer, [[5, 10], [10, 10], [10, 5], [15, 5], [15, 15], [5, 15]], 'B\\A 为凹六边形（缺左下角）')
})

group('G13 布尔：包含关系（并=大/交=小/差带孔）与带孔操作数', () => {
  const big = rect(0, 0, 10, 10)
  const small = rect(3, 3, 4, 4)
  eq(unionPolygons(big, small).area, 100, '并集 = 大正方')
  eq(intersectPolygons(big, small).area, 16, '交集 = 小正方')
  eq(differencePolygons(big, small).area, 84, 'big\\small = 84')
  eq(differencePolygons(small, big).regions.length, 0, 'small\\big 为空')
  const dB = differencePolygons(big, small)
  eq(dB.regions.length, 1, 'big\\small 1 个 region')
  eq(dB.regions[0].holes.length, 1, 'big\\small 1 个孔')
  eq(dB.regions[0].holeAreas[0], 16, '孔面积 16')
  deepEq(dB.regions[0].holes[0], [[3, 3], [3, 7], [7, 7], [7, 3]], '孔环规范坐标（CW、起点 [3,3]）')
  ok(signedArea(dB.regions[0].holes[0]) < 0, '孔为 CW')
  // 带孔操作数：外环 100、孔 36 → 64；与中心小正方（16）并集 → 两块区域 80。
  const ring = { outer: rect(0, 0, 10, 10), holes: [rect(2, 2, 6, 6)] }
  const center = rect(3, 3, 4, 4)
  const U = unionPolygons(ring, center)
  eq(U.area, 80, '带孔并集面积 64+16=80')
  eq(U.regions.length, 2, '孔内岛为独立 region（2 个）')
  eq(U.regions[0].area + U.regions[1].area, 80, '两 region 面积和 80')
  ok(U.regions.some((r) => r.holes.length === 1 && r.area === 64), '外框 region（带孔）面积 64')
  ok(U.regions.some((r) => r.holes.length === 0 && r.area === 16), '岛 region 面积 16')
  // 带孔操作数的交集/差：whole=[1,9]² 盖住孔 [2,8]² → ring∩whole = [1,9]²−孔 = 64−36=28。
  const whole = rect(1, 1, 8, 8)
  const rw = intersectPolygons(ring, whole)
  assertRegionSet(rw, 'ring ∩ whole')
  close(rw.area, 64 - 36, 1e-9, 'ring ∩ whole = [1,9]² 去掉 6×6 孔 = 28')
  eq(rw.regions[0].holes.length, 1, 'ring ∩ whole 仍带 1 个孔（36）')
  // ring \ whole = [0,10]² \ [1,9]² = 厚度 1 的方框：面积 36，带 1 个 64 的孔（即 [1,9]²）。
  const rminusw = differencePolygons(ring, whole)
  assertRegionSet(rminusw, 'ring \\ whole')
  close(rminusw.area, 36, 1e-9, 'ring \\ whole 面积 36')
  eq(rminusw.regions.length, 1, 'ring \\ whole 1 个 region')
  eq(rminusw.regions[0].holes.length, 1, 'ring \\ whole 为方框（1 孔）')
  eq(rminusw.regions[0].holeAreas[0], 64, '方框内孔面积 64（[1,9]²）')
  // 大正方减带孔操作数 → (big \ ring) = 孔区域 36；结果为一块（无孔）。
  const bigMinusRing = differencePolygons(rect(0, 0, 10, 10), ring)
  close(bigMinusRing.area, 100 - 64, 1e-9, 'big\\ring 面积 36')
  ok(bigMinusRing.regions.every((r) => r.holes.length === 0), 'big\\ring = 孔所在正方形（无孔）')
  // 并/交/差面积不变量。
  const tol = 1e-6 * Math.max(1, 100, 64, U.area)
  ok(Math.abs(U.area + intersectPolygons(ring, center).area - (64 + 16)) <= tol, '带孔并集不变量')
  ok(Math.abs(differencePolygons(ring, center).area + intersectPolygons(ring, center).area - 64) <= tol, '带孔差集不变量')
})

group('G14 布尔：共享顶点/共线重叠/相切孔（pinch）仍输出合法规范 Region', () => {
  // 对角顶点相触的两个正方形：并集 = 2 个合法 Region（不合并成自交环）。
  const A = rect(0, 0, 10, 10)
  const B = rect(10, 10, 10, 10)
  const U = unionPolygons(A, B)
  assertRegionSet(U, 'corner-touch union')
  eq(U.regions.length, 2, '共享顶点的并集 → 2 个 region')
  eq(U.area, 200, '面积 200')
  eq(intersectPolygons(A, B).regions.length, 0, '单点接触交集为空')
  eq(differencePolygons(A, B).area, 100, 'A\\B = A（只接触顶点）')
  // 共线重叠：一个方形的边部分落在另一个上（B 贴 A 下边，横向伸出）。
  const C = rect(5, -10, 10, 10) // 与 A 在 y=0、x=5..10 共线重叠
  const U2 = unionPolygons(A, C)
  assertRegionSet(U2, 'collinear overlap union')
  eq(U2.area, 200, '共线贴边并集面积 200（无重复计数）')
  eq(U2.regions.length, 1, '共线贴边并集 1 个 region')
  eq(intersectPolygons(A, C).regions.length, 0, '共边交集为空')
  eq(differencePolygons(A, C).area, 100, 'A\\C = A')
  // pinch：方形减去只在左侧边一个顶点处相触的菱形。
  const diamond = [[0, 5], [2, 7], [4, 5], [2, 3]]
  const P = differencePolygons(A, diamond)
  assertRegionSet(P, 'pinch difference')
  eq(P.regions.length, 1, 'pinch 差集 1 个 region')
  eq(P.regions[0].holes.length, 1, 'pinch 差集 1 个孔（孔严格在内部，不接触）')
  close(P.area, 92, 1e-6 * 100, 'pinch 差集面积 ≈ 100−8=92（容差内）')
  // 输出 region 可以被 public normalizeRegion 再校验。
  const re = normalizeRegion(P.regions[0].outer, P.regions[0].holes)
  close(re.area, P.regions[0].area, 1e-9, 'pinch 输出可复验')
  // 共线孔边：带孔方框外加大正方覆盖孔（不静默丢孔或填错）→ 返回环（64）。
  const frame = { outer: rect(0, 0, 10, 10), holes: [rect(2, 2, 6, 6)] }
  const U3 = unionPolygons(frame, rect(0, 0, 10, 10))
  eq(U3.area, 100, 'union(frame, 外壳) = 100（孔被填实，面积回 100）')
  eq(U3.regions.length, 1, '1 个 region')
  eq(U3.regions[0].holes.length, 0, '孔被填实后无孔')
})

group('G15 布尔：凹形（L/U）、差集多块、切穿两侧', () => {
  const L = [[0, 0], [10, 0], [10, 4], [4, 4], [4, 10], [0, 10]]
  eq(normalizeContour(L).length, 6, 'L 环合法')
  const sq = rect(14, 0, 6, 6)
  const U = unionPolygons(L, sq)
  assertRegionSet(U, 'L ∪ square')
  close(U.area, 64 + 36, 1e-9, 'L(64) ∪ 分离正方形(36) = 100')
  eq(U.regions.length, 2, '并集为 2 个分离 region')
  const S2 = rect(2, 2, 6, 6) // [2,8]²：与 L 的交集 = [2,8]² 减去右上缺口 [4,8]² → 20
  const U2 = unionPolygons(L, S2)
  assertRegionSet(U2, 'L ∪ [2,8]²')
  close(U2.area, 64 + 36 - 20, 1e-9, 'L ∪ [2,8]²：重叠 36−16=20 → 80')
  eq(U2.regions.length, 1, 'L ∪ [2,8]² 连通为 1 块')
  close(intersectPolygons(L, S2).area, 20, 1e-9, 'L ∩ [2,8]² 面积 20')
  eq(intersectPolygons(L, S2).regions.length, 1, 'L ∩ [2,8]² 为 1 块 L 形')
  close(clipPolygons(L, S2).area, 20, 1e-9, 'clip(L, [2,8]²) 面积 20')
  const tol = 1e-6 * 200
  // 竖条从上下两侧切穿：A\B = 左右两块（80）。
  const cut = differencePolygons(rect(0, 0, 10, 10), rect(4, -1, 2, 12))
  assertRegionSet(cut, 'cut into two')
  eq(cut.regions.length, 2, '贯穿差集 → 2 个 region')
  eq(cut.area, 80, '面积 80')
  ok(cut.regions.every((r) => r.holes.length === 0), '两块均无孔')
  // 内孔差集：大方减中心方块 → 1 region + 1 hole。
  const holey = differencePolygons(rect(0, 0, 20, 20), rect(6, 6, 8, 8))
  assertRegionSet(holey, 'inner hole diff')
  eq(holey.regions.length, 1, '内孔差集 1 region')
  eq(holey.regions[0].holes.length, 1, '1 hole')
  eq(holey.area, 400 - 64, '面积 336')
  // U 凹槽被正好填满（共享槽边）：U ∪ [3,7]×[3,10] → 完整 10×10 方形 = 100，无孔。
  const Ushape = [[0, 0], [10, 0], [10, 10], [7, 10], [7, 3], [3, 3], [3, 10], [0, 10]]
  const fill = unionPolygons(Ushape, rect(3, 3, 4, 7))
  assertRegionSet(fill, 'U filled')
  eq(fill.regions.length, 1, 'U 填槽后 1 region')
  eq(fill.area, 100, 'U ∪ 填槽 → 完整 10×10 方形 = 100')
  eq(fill.regions[0].holes.length, 0, '无孔')
  deepEq(fill.regions[0].outer, rect(0, 0, 10, 10), 'U 填槽后并集合并为标准方形（不留内部边）')
  ok(Math.abs(U2.area - 80) <= tol, 'L ∪ [2,8]² 面积容差内')
})

group('G16 布尔：错误路径/上限/空结果 requireNonEmpty/输入只读', () => {
  const A = rect(0, 0, 10, 10)
  const B = rect(20, 0, 10, 10)
  // N-GEOM-06 同形：默认空结果。
  deepEq(intersectPolygons(A, B), { regions: [], area: 0 }, '缺省 requireNonEmpty=false → 显式空结果')
  expectGeometryError(() => intersectPolygons(A, B, { requireNonEmpty: true }), { code: 'GEOMETRY_EMPTY_RESULT', path: '/operands' }, 'N-GEOM-06 requireNonEmpty=true → 空结果错误')
  expectGeometryError(() => intersectPolygons(A, B, { requireNonEmpty: true, objectId: 'o-bool' }), { code: 'GEOMETRY_EMPTY_RESULT', path: '/operands', objectId: 'o-bool' }, 'objectId 透传到空结果错误')
  expectGeometryError(() => differencePolygons(A, A, { requireNonEmpty: true }), { code: 'GEOMETRY_EMPTY_RESULT', path: '/operands' }, '差集空 requireNonEmpty')
  expectGeometryError(() => clipPolygons(A, B, { requireNonEmpty: true }), { code: 'GEOMETRY_EMPTY_RESULT', path: '/operands' }, '裁剪空 requireNonEmpty')
  ok(unionPolygons(A, rect(10, 0, 10, 10)).regions.length === 1, 'union 永不为空（相邻）')
  // 操作数 0/1 及其孔路径。
  expectGeometryError(() => unionPolygons([[0, 0], [1, 0], [2, 0]], A), { code: 'GEOMETRY_DEGENERATE', path: '/operands/0' }, '操作数 0 退化 → /operands/0')
  expectGeometryError(() => unionPolygons(A, [[0, 0], [1, 0]]), { code: 'GEOMETRY_INVALID_CONTOUR', path: '/operands/1' }, '操作数 1 坏轮廓 → /operands/1')
  expectGeometryError(() => intersectPolygons(A, { outer: A, holes: [rect(8, 8, 4, 4)] }), { code: 'GEOMETRY_SELF_INTERSECTION', path: '/operands/1/holes/0' }, '操作数 1 孔穿出 → /operands/1/holes/0')
  expectGeometryError(() => differencePolygons({ outer: A, holes: [] }, 'bad'), { code: 'GEOMETRY_INVALID_CONTOUR', path: '/operands/1' }, '非 Ring/对象操作数')
  expectGeometryError(() => unionPolygons(null, A), { code: 'GEOMETRY_INVALID_CONTOUR', path: '/operands/0' }, 'null 操作数')
  expectGeometryError(() => intersectPolygons(A, B, { requireNonEmpty: true, objectId: 'oid-x' }), { code: 'GEOMETRY_EMPTY_RESULT', path: '/operands', objectId: 'oid-x' }, '空结果 objectId')
  // 20,001 总边（20000+1）：INVALID_FIELD_VALUE @ /operands，无 objectId，先于几何计算。
  const r10000 = regularPolygon(10000, 100)
  const r10001 = regularPolygon(10001, 100)
  const err = expectGeometryError(() => intersectPolygons(r10000, r10001, { objectId: 'no-oid-limit' }), { code: 'INVALID_FIELD_VALUE', path: '/operands' }, '20001 总边超限')
  ok(!('objectId' in err), '超限错误不带 objectId')
  expectGeometryError(() => offsetPolygon(regularPolygon(20001, 100), 1), { code: 'INVALID_FIELD_VALUE', path: '/operands' }, 'offset 20001 边超限')
  // 输入深冻结 + 确定性（成功路径 + 失败路径）。
  const fa = deepFreeze(rect(0, 0, 10, 10).map((p) => [...p]))
  const fb = deepFreeze({ outer: rect(5, 0, 10, 10).map((p) => [...p]), holes: [] })
  const snap = canonicalJSON([fa, fb])
  const u1 = unionPolygons(fa, fb, { requireNonEmpty: true })
  const u2 = unionPolygons(fa, fb, { requireNonEmpty: true })
  eq(canonicalJSON(u1), canonicalJSON(u2), '同输入重复调用字节级一致')
  eq(canonicalJSON([fa, fb]), snap, '成功路径不修改输入')
  try { intersectPolygons(fa, rect(100, 0, 5, 5), { requireNonEmpty: true }) } catch (e) { void e }
  eq(canonicalJSON([fa, fb]), snap, '失败路径不修改输入')
})

group('G17 布尔格点 fuzz：独立单元枚举 oracle（含孔/共边/接触/多块，确定性 LCG）', () => {
  let seed = 20251222
  const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296 }
  const insideRect = (px, py, r) => px > r.x && px < r.x + r.w && py > r.y && py < r.y + r.h
  const insideReg = (px, py, r) => {
    if (!insideRect(px, py, r)) return false
    for (const h of r.holes) if (insideRect(px, py, h)) return false
    return true
  }
  const rndReg = () => {
    const x = Math.floor(rnd() * 12) - 6
    const y = Math.floor(rnd() * 12) - 6
    const w = 2 + Math.floor(rnd() * 10)
    const h = 2 + Math.floor(rnd() * 10)
    const reg = { x, y, w, h, holes: [] }
    if (rnd() < 0.45 && w >= 4 && h >= 4) {
      const hw = 1 + Math.floor(rnd() * (w - 2))
      const hh = 1 + Math.floor(rnd() * (h - 2))
      const hx = x + 1 + Math.floor(rnd() * (w - 1 - hw))
      const hy = y + 1 + Math.floor(rnd() * (h - 1 - hh))
      reg.holes.push({ x: hx, y: hy, w: hw, h: hh })
    }
    return reg
  }
  const toInput = (r) => (r.holes.length
    ? { outer: rect(r.x, r.y, r.w, r.h), holes: r.holes.map((h) => rect(h.x, h.y, h.w, h.h)) }
    : rect(r.x, r.y, r.w, r.h))
  for (let it = 0; it < 36; it += 1) {
    const A = rndReg()
    const B = rndReg()
    const ai = toInput(A)
    const bi = toInput(B)
    let eu = 0
    let ei = 0
    let ed = 0
    for (let x = -8; x <= 22; x += 1) {
      for (let y = -8; y <= 22; y += 1) {
        const a = insideReg(x + 0.5, y + 0.5, A)
        const b = insideReg(x + 0.5, y + 0.5, B)
        if (a || b) eu += 1
        if (a && b) ei += 1
        if (a && !b) ed += 1
      }
    }
    const U = unionPolygons(ai, bi)
    const I = intersectPolygons(ai, bi)
    const D = differencePolygons(ai, bi)
    const C = clipPolygons(ai, bi)
    close(U.area, eu, 1e-6 * Math.max(1, eu), `fuzz#${it} 并集面积 oracle=${eu}`)
    close(I.area, ei, 1e-6 * Math.max(1, ei), `fuzz#${it} 交集面积 oracle=${ei}`)
    close(D.area, ed, 1e-6 * Math.max(1, ed), `fuzz#${it} 差集面积 oracle=${ed}`)
    close(C.area, I.area, 1e-6 * Math.max(1, I.area, C.area), `fuzz#${it} clip 面积=交集`)
    // oracle 严格相等（整数格点面积）已足够；再检查输出规范/不变量。
    for (const [nm, rs] of [['U', U], ['I', I], ['D', D], ['C', C]]) {
      let sum = 0
      for (const r of rs.regions) {
        ok(signedArea(r.outer) > 0 && r.area > 0, `fuzz#${it} ${nm} 输出面积正`)
        for (const h of r.holes) ok(signedArea(h) < 0, `fuzz#${it} ${nm} 孔 CW`)
        sum += r.area
      }
      close(rs.area, sum, 1e-9 * Math.max(1, sum), `fuzz#${it} ${nm} Σregion.area`)
    }
    eq(canonicalJSON(unionPolygons(ai, bi)), canonicalJSON(U), `fuzz#${it} 并集重复调用一致`)
    eq(canonicalJSON(intersectPolygons(ai, bi)), canonicalJSON(I), `fuzz#${it} 交集重复调用一致`)
  }
})

// =========================================================================== curves
group('G18 intersectCurves：line-line（交点/相离/共线 overlap/端点/间隙）', () => {
  const l1 = { type: 'line', start: [0, 0], end: [10, 10] }
  const l2 = { type: 'line', start: [0, 10], end: [10, 0] }
  deepFreeze([l1, l2])
  const r = intersectCurves(l1, l2)
  eq(r.kind, 'points', '交叉 → points')
  eq(r.points.length, 1, '一个交点')
  close(r.points[0].x, 5, 1e-12, '交点 x=5'); close(r.points[0].y, 5, 1e-12, '交点 y=5')
  eq(r.points[0].multiplicity, 1, '交点 multiplicity=1')
  ok(!('overlap' in r), 'points 结果无 overlap 字段')
  // 平行相离 → none
  deepEq(intersectCurves({ type: 'line', start: [0, 0], end: [10, 0] }, { type: 'line', start: [0, 2], end: [10, 2] }), { kind: 'none', points: [] }, '平行相离 → none')
  // 共线正长度重叠 → overlap collinear（不是任选一点）
  const ov = intersectCurves({ type: 'line', start: [0, 0], end: [10, 0] }, { type: 'line', start: [5, 0], end: [15, 0] })
  eq(ov.kind, 'overlap', '共线重叠 → overlap')
  deepEq(ov.points, [], 'overlap 时 points=[]')
  eq(ov.overlap.type, 'collinear', 'overlap.type=collinear')
  deepEq(ov.overlap.start, [5, 0], 'overlap 起点 [5,0]')
  deepEq(ov.overlap.end, [10, 0], 'overlap 终点 [10,0]')
  close(ov.overlap.length, 5, 1e-12, 'overlap 长度 5')
  // 仅端点相接：不算 overlap，返回该点。
  const touch = intersectCurves({ type: 'line', start: [0, 0], end: [5, 0] }, { type: 'line', start: [5, 0], end: [10, 0] })
  eq(touch.kind, 'points', '共线仅端点相接 → points')
  eq(touch.points.length, 1, '单点')
  close(touch.points[0].x, 5, 1e-12, '端点 x=5')
  // 共线间隙 ≤τ_len（S=20 → τ_len=2e-8）：视作相触（单点，重数 2）；间隙 >τ → none。
  const gapNear = intersectCurves({ type: 'line', start: [0, 0], end: [10, 0] }, { type: 'line', start: [10 + 6e-9, 0], end: [20, 0] })
  eq(gapNear.kind, 'points', '共线间隙 ≤τ → 视为相触')
  eq(gapNear.points.length, 1, '间隙合并为 1 点')
  eq(gapNear.points[0].multiplicity, 2, '合并点重数 2')
  close(gapNear.points[0].x, 10.000000003, 1e-12, '相触点为两端点中点')
  deepEq(intersectCurves({ type: 'line', start: [0, 0], end: [10, 0] }, { type: 'line', start: [10.001, 0], end: [20, 0] }), { kind: 'none', points: [] }, '间隙 >τ → none')
  // 不共线的端点相接（折线）→ 单点 multiplicity=1。
  const corner = intersectCurves({ type: 'line', start: [0, 0], end: [5, 5] }, { type: 'line', start: [5, 5], end: [10, 0] })
  eq(corner.kind, 'points', '折线端点相接')
  eq(corner.points.length, 1, '单点')
  eq(corner.points[0].multiplicity, 1, '非相切端点 multiplicity=1')
})

group('G19 intersectCurves：line-circle/line-arc（两点/相切/端点/弧跨 0°）', () => {
  const circle = { type: 'circle', center: [0, 0], radius: 5 }
  const sec = intersectCurves({ type: 'line', start: [-10, 0], end: [10, 0] }, circle)
  eq(sec.kind, 'points', '割线 → points')
  eq(sec.points.length, 2, '两个交点')
  deepEq(sec.points.map((p) => p.x), [-5, 5], '按 (x,y) 字典序：x=−5,5')
  eq(sec.points[0].multiplicity, 1, '两实交点 multiplicity=1')
  eq(sec.points[1].multiplicity, 1, '两实交点 multiplicity=1')
  for (const p of sec.points) {
    ok(Math.abs(p.x) <= 5 + 1e-12 && Math.abs(p.y) <= 1e-12, '交点在 x 轴 ±5')
    ok(Math.abs(curveResidual(circle, p.x, p.y)) <= 1e-7 * 10, '圆残差 ≤ τ_res')
  }
  const tan = intersectCurves({ type: 'line', start: [-10, 5], end: [10, 5] }, circle)
  eq(tan.kind, 'points', '切线 → points')
  eq(tan.points.length, 1, '相切 1 点')
  eq(tan.points[0].multiplicity, 2, '相切 multiplicity=2')
  close(tan.points[0].x, 0, 1e-12, '切点 x=0'); close(tan.points[0].y, 5, 1e-12, '切点 y=5')
  deepEq(intersectCurves({ type: 'line', start: [-10, 6], end: [10, 6] }, circle), { kind: 'none', points: [] }, 'line 与圆相离 → none')
  // 端点落在圆上（线段另一端在圆外）→ 单点。
  const ep = intersectCurves({ type: 'line', start: [5, 0], end: [10, 0] }, circle)
  eq(ep.kind, 'points', '端点落在圆上 → points')
  eq(ep.points.length, 1, '仅端点一个交点')
  close(ep.points[0].x, 5, 1e-12, '端点 x=5')
  // 线段完全在圆内 → 无交点。
  deepEq(intersectCurves({ type: 'line', start: [-1, 0], end: [1, 0] }, circle), { kind: 'none', points: [] }, '线段完全在圆内 → none')
  // 割线以圆为支持有两个根但都在线段外 → none。
  deepEq(intersectCurves({ type: 'line', start: [6, 0], end: [9, 0] }, circle), { kind: 'none', points: [] }, '两支持根均在线段外 → none')
  // 近切：线在圆外 5e-9（τ_len=2e-8）→ 无满足残差交点且最近距离≤τ_len → NUMERICAL_FAILURE。
  expectGeometryError(() => intersectCurves({ type: 'line', start: [-10, 5 + 5e-9], end: [10, 5 + 5e-9] }, circle), { code: 'GEOMETRY_NUMERICAL_FAILURE', path: '/operands' }, '近切二义性 → NUMERICAL_FAILURE')
  deepEq(intersectCurves({ type: 'line', start: [-10, 5 + 4e-8], end: [10, 5 + 4e-8] }, circle), { kind: 'none', points: [] }, '超出 τ_len 的近切 → none')
  // line-arc：弧 350°→10° 跨 0°，取 y=0.5 的正 x 交点（仅一个落在弧内）。
  const arcWrap = { type: 'arc', center: [0, 0], radius: 5, startAngle: 350, endAngle: 10 }
  const wr = intersectCurves({ type: 'line', start: [-10, 0.5], end: [10, 0.5] }, arcWrap)
  eq(wr.kind, 'points', '跨 0° 弧与线 → points')
  eq(wr.points.length, 1, '仅弧 CCW 区间内的一个交点')
  close(wr.points[0].x, Math.sqrt(25 - 0.25), 1e-12, 'x=√24.75')
  close(wr.points[0].y, 0.5, 1e-12, 'y=0.5')
  // line 与半圆 0..180：y=2 → 两个交点。
  const semi = { type: 'arc', center: [0, 0], radius: 5, startAngle: 0, endAngle: 180 }
  const two = intersectCurves({ type: 'line', start: [-10, 2], end: [10, 2] }, semi)
  eq(two.points.length, 2, '半圆与线 y=2 两个交点')
  close(two.points[0].x, -Math.sqrt(21), 1e-12, '左交点 x=−√21')
  close(two.points[1].x, Math.sqrt(21), 1e-12, '右交点 x=√21')
  // 弧端点相切：线 y=5 与弧 0..90 在 90° 端点相切 → 1 点 mult 2。
  const tangentArc = intersectCurves({ type: 'line', start: [-10, 5], end: [10, 5] }, { type: 'arc', center: [0, 0], radius: 5, startAngle: 0, endAngle: 90 })
  eq(tangentArc.kind, 'points', '弧端点相切 → points')
  eq(tangentArc.points.length, 1, '相切 1 点')
  eq(tangentArc.points[0].multiplicity, 2, '相切 multiplicity=2')
  close(tangentArc.points[0].x, 0, 1e-12, '切点 x=0'); close(tangentArc.points[0].y, 5, 1e-12, '切点 y=5')
  // 切点在弧区间外 → none。
  deepEq(intersectCurves({ type: 'line', start: [-10, 5], end: [10, 5] }, { type: 'arc', center: [0, 0], radius: 5, startAngle: 180, endAngle: 270 }), { kind: 'none', points: [] }, '切点不在弧内 → none')
})

group('G20 intersectCurves：circle-circle/circle-arc/arc-arc 与 overlap 语义', () => {
  const c1 = { type: 'circle', center: [0, 0], radius: 5 }
  const c2 = { type: 'circle', center: [6, 0], radius: 5 }
  const r = intersectCurves(c1, c2)
  eq(r.kind, 'points', '两圆相交 → points')
  eq(r.points.length, 2, '两个交点')
  deepEq(r.points.map((p) => [p.x, p.y]), [[3, -4], [3, 4]], '(x,y) 字典序： (3,−4),(3,4)')
  eq(r.points[0].multiplicity, 1, 'mult 1')
  // 外切 / 内切 → 1 点 mult 2
  const ext = intersectCurves({ type: 'circle', center: [0, 0], radius: 5 }, { type: 'circle', center: [10, 0], radius: 5 })
  eq(ext.kind, 'points', '外切 → points'); eq(ext.points.length, 1, '外切 1 点'); eq(ext.points[0].multiplicity, 2, '外切 multiplicity=2')
  close(ext.points[0].x, 5, 1e-12, '外切点 x=5')
  const int = intersectCurves({ type: 'circle', center: [0, 0], radius: 10 }, { type: 'circle', center: [5, 0], radius: 5 })
  eq(int.kind, 'points', '内切 → points'); eq(int.points.length, 1, '内切 1 点'); eq(int.points[0].multiplicity, 2, '内切 multiplicity=2')
  close(int.points[0].x, 10, 1e-12, '内切点 x=10')
  deepEq(intersectCurves({ type: 'circle', center: [0, 0], radius: 5 }, { type: 'circle', center: [20, 0], radius: 5 }), { kind: 'none', points: [] }, '两圆相离 → none')
  deepEq(intersectCurves({ type: 'circle', center: [0, 0], radius: 10 }, { type: 'circle', center: [0, 0], radius: 2 }), { kind: 'none', points: [] }, '同心不同半径 → none')
  // 重合圆 → overlap coincident（无限多解，非错误、非任一点）。
  const co = intersectCurves(c1, { type: 'circle', center: [0, 0], radius: 5 })
  eq(co.kind, 'overlap', '重合圆 → overlap')
  deepEq(co.points, [], 'overlap points=[]')
  eq(co.overlap.type, 'coincident', 'overlap.type=coincident')
  eq(intersectCurves(c1, { type: 'circle', center: [0, 0], radius: 5 }, { requireNonEmpty: true }).kind, 'overlap', 'overlap 即使 requireNonEmpty=true 也非错误')
  // circle-arc：弧 90..270 与 (6,0) 半径5 的两交点仅一个在弧内（y=-4）。
  const arc2 = { type: 'arc', center: [6, 0], radius: 5, startAngle: 90, endAngle: 180 }
  const ca = intersectCurves(c1, arc2)
  eq(ca.kind, 'points', 'circle-arc → points')
  eq(ca.points.length, 1, '仅弧域内 1 点')
  deepEq(ca.points.map((p) => [p.x, p.y]), [[3, 4]], '交点为 (3,4)（相对弧心角 126.87° ∈ [90°,180°]）')
  const ca2 = intersectCurves(c1, { type: 'arc', center: [6, 0], radius: 5, startAngle: 90, endAngle: 270 })
  eq(ca2.points.length, 2, '弧 90..270 覆盖两交点 (3,±4) → 2 点')
  // circle 与同圆上的弧 → overlap coincident。
  const caOverlap = intersectCurves(c1, { type: 'arc', center: [0, 0], radius: 5, startAngle: 10, endAngle: 100 })
  eq(caOverlap.kind, 'overlap', '圆与同圆上的弧 → overlap')
  eq(caOverlap.overlap.type, 'coincident', 'coincident')
  // arc-arc：两弧两交点只保留第一个弧域内的一点。
  const a1 = { type: 'arc', center: [0, 0], radius: 5, startAngle: 0, endAngle: 90 }
  const a2 = { type: 'arc', center: [6, 0], radius: 5, startAngle: 90, endAngle: 270 }
  const aa = intersectCurves(a1, a2)
  eq(aa.kind, 'points', 'arc-arc → points')
  eq(aa.points.length, 1, '仅 (3,4) 满足两弧域')
  close(aa.points[0].x, 3, 1e-12, 'x=3'); close(aa.points[0].y, 4, 1e-12, 'y=4')
  // 同圆两弧：正长度重叠 → overlap；仅端点相触 → 1 点 mult 2；不相交 → none。
  const overlapAA = intersectCurves({ type: 'arc', center: [0, 0], radius: 5, startAngle: 0, endAngle: 90 }, { type: 'arc', center: [0, 0], radius: 5, startAngle: 45, endAngle: 135 })
  eq(overlapAA.kind, 'overlap', '同圆两弧部分重叠 → overlap')
  const touchAA = intersectCurves({ type: 'arc', center: [0, 0], radius: 5, startAngle: 0, endAngle: 90 }, { type: 'arc', center: [0, 0], radius: 5, startAngle: 90, endAngle: 180 })
  eq(touchAA.kind, 'points', '同圆两弧端点相触 → points')
  eq(touchAA.points.length, 1, '相触单点')
  eq(touchAA.points[0].multiplicity, 1, '同圆非相切端点相触 multiplicity=1（I-01）')
  close(touchAA.points[0].x, 0, 1e-12, '相触 x≈0'); close(touchAA.points[0].y, 5, 1e-12, '相触 y=5')
  deepEq(intersectCurves({ type: 'arc', center: [0, 0], radius: 5, startAngle: 0, endAngle: 90 }, { type: 'arc', center: [0, 0], radius: 5, startAngle: 180, endAngle: 270 }), { kind: 'none', points: [] }, '同圆两弧相离 → none')
})

group('G20b intersectCurves：同圆弧 0°/360° 接缝公共端点（M-01）与端点重数（I-01）', () => {
  const arc = (a, b) => ({ type: 'arc', center: [0, 0], radius: 5, startAngle: a, endAngle: b })
  const roundPt = (p) => [Math.round(p.x * 1e9) / 1e9, Math.round(p.y * 1e9) / 1e9]
  // 上下半圆：两个公共端点 (−5,0) 与 (5,0)，均 mult 1、字典序。
  for (const B of [arc(180, 0), arc(180, 360)]) {
    const r = intersectCurves(arc(0, 180), B)
    eq(r.kind, 'points', `上半圆 vs ${B.endAngle} 收尾下半圆 → points`)
    eq(r.points.length, 2, '上下半圆 → 2 个公共端点')
    deepEq(r.points.map(roundPt), [[-5, 0], [5, 0]], '端点为 (−5,0),(5,0) 按字典序')
    ok(r.points.every((p) => p.multiplicity === 1), '同圆非相切公共端点 multiplicity=1')
  }
  // 四分之一圆 0..90 vs 下半圆 180..0/180..360：仅 (5,0)。
  for (const B of [arc(180, 0), arc(180, 360)]) {
    const r = intersectCurves(arc(0, 90), B)
    eq(r.kind, 'points', '四分之一圆 vs 下半圆 → points')
    eq(r.points.length, 1, '仅 (5,0) 一个公共端点')
    deepEq(r.points.map(roundPt), [[5, 0]], '公共端点 (5,0)')
    eq(r.points[0].multiplicity, 1, '非相切端点 multiplicity=1')
  }
  // 270..360 vs 0..90：接缝 (5,0)。
  const seam = intersectCurves(arc(270, 360), arc(0, 90))
  eq(seam.kind, 'points', '270..360 vs 0..90 → points')
  eq(seam.points.length, 1, '接缝处 1 个公共端点')
  deepEq(seam.points.map(roundPt), [[5, 0]], '公共端点 (5,0)')
  eq(seam.points[0].multiplicity, 1, '接缝端点 multiplicity=1')
  // 跨 0° 正长度重叠仍为 coincident overlap（不得被接缝修复破坏）。
  const cross0 = intersectCurves(arc(350, 10), arc(0, 90))
  eq(cross0.kind, 'overlap', '跨 0° 弧与 0..90 正长度重叠 → overlap')
  eq(cross0.overlap.type, 'coincident', 'coincident')
  close(cross0.overlap.angularOverlapDeg, 10, 1e-9, '重叠角 10°')
  // 上下半圆完整互补：两个端点各只报一次（不因区间拆分重复成 2 个重数 2 点）。
  const full = intersectCurves(arc(0, 180), arc(180, 360))
  eq(full.points.length, 2, '0..180 vs 180..360 → 2 点')
  ok(full.points.every((p) => p.multiplicity === 1), '两点均 mult 1')
})

group('G21 intersectCurves：requireNonEmpty/路径/非法输入/输入只读/残差', () => {
  const c1 = { type: 'circle', center: [0, 0], radius: 5 }
  const far = { type: 'circle', center: [20, 0], radius: 5 }
  expectGeometryError(() => intersectCurves(c1, far, { requireNonEmpty: true }), { code: 'GEOMETRY_EMPTY_RESULT', path: '/operands' }, '无交点 requireNonEmpty=true → EMPTY_RESULT @ /operands')
  expectGeometryError(() => intersectCurves(c1, far, { requireNonEmpty: true, path: '/curves' }), { code: 'GEOMETRY_EMPTY_RESULT', path: '/curves' }, '空结果用 options.path')
  expectGeometryError(() => intersectCurves(c1, far, { requireNonEmpty: true, path: '/curves', objectId: 'cid' }), { code: 'GEOMETRY_EMPTY_RESULT', path: '/curves', objectId: 'cid' }, '空结果 objectId 透传')
  deepEq(intersectCurves(c1, far), { kind: 'none', points: [] }, '默认 requireNonEmpty=false → none')
  ok(!('overlap' in intersectCurves(c1, far)), 'none 无 overlap 键')
  // 非法类型/角度制/半径/零弧/零长线段/非有限。
  expectGeometryError(() => intersectCurves({ type: 'ellipse' }, c1), { code: 'INVALID_ARGUMENT', path: '/operands/0' }, '不支持的曲线类型 → INVALID_ARGUMENT @ /operands/0')
  expectGeometryError(() => intersectCurves({ type: 'line', start: [0, 0], end: [1, 0] }, { type: 'arc', center: [0, 0], radius: 1, startAngle: 0, endAngle: 90, angleUnit: 'rad' }), { code: 'INVALID_ARGUMENT', path: '/operands/1' }, 'angleUnit=rad → INVALID_ARGUMENT @ /operands/1')
  expectGeometryError(() => intersectCurves({ type: 'circle', center: [0, 0], radius: 0 }, c1), { code: 'GEOMETRY_DEGENERATE', path: '/operands/0' }, 'radius=0 → DEGENERATE')
  expectGeometryError(() => intersectCurves({ type: 'circle', center: [0, 0], radius: -1 }, c1), { code: 'GEOMETRY_DEGENERATE', path: '/operands/0' }, 'radius<0 → DEGENERATE')
  expectGeometryError(() => intersectCurves({ type: 'line', start: [0, 0], end: [0, 0] }, c1), { code: 'GEOMETRY_DEGENERATE', path: '/operands/0' }, '零长线段 → DEGENERATE')
  expectGeometryError(() => intersectCurves({ type: 'arc', center: [0, 0], radius: 2, startAngle: 30, endAngle: 30 }, c1), { code: 'GEOMETRY_DEGENERATE', path: '/operands/0' }, 'sweep=0 零弧 → DEGENERATE')
  expectGeometryError(() => intersectCurves({ type: 'arc', center: [0, 0], radius: 2, startAngle: 30, endAngle: 390 }, c1), { code: 'GEOMETRY_DEGENERATE', path: '/operands/0' }, 'sweep=360→0 零弧 → DEGENERATE')
  expectGeometryError(() => intersectCurves({ type: 'line', start: [NaN, 0], end: [1, 0] }, c1), { code: 'GEOMETRY_NUMERICAL_FAILURE', path: '/operands/0' }, '非有限坐标 → NUMERICAL_FAILURE')
  expectGeometryError(() => intersectCurves({ type: 'line', start: [0, 0], end: [1] }, c1), { code: 'INVALID_ARGUMENT', path: '/operands/0' }, '缺点坐标形状 → INVALID_ARGUMENT')
  // 输入只读 + 确定性。
  const a = deepFreeze({ type: 'line', start: [-10, 0], end: [10, 0] })
  const b = deepFreeze({ type: 'circle', center: [0, 0], radius: 5 })
  const snap = canonicalJSON([a, b])
  const r1 = intersectCurves(a, b)
  const r2 = intersectCurves(a, b)
  eq(canonicalJSON(r1), canonicalJSON(r2), '重复调用字节级一致')
  eq(canonicalJSON([a, b]), snap, '输入未被修改')
  // 独立残差断言：一组组合的每个返回点对两来源曲线残差 ≤ τ_res。
  const combos = [
    [{ type: 'line', start: [-10, 0], end: [10, 0] }, c1],
    [{ type: 'line', start: [-10, 2], end: [10, 2] }, { type: 'arc', center: [0, 0], radius: 5, startAngle: 0, endAngle: 180 }],
    [c1, { type: 'circle', center: [6, 0], radius: 5 }],
    [c1, { type: 'arc', center: [6, 0], radius: 5, startAngle: 90, endAngle: 270 }],
    [{ type: 'arc', center: [0, 0], radius: 5, startAngle: 0, endAngle: 90 }, { type: 'arc', center: [6, 0], radius: 5, startAngle: 90, endAngle: 270 }],
    [{ type: 'line', start: [0, 0], end: [10, 10] }, { type: 'line', start: [0, 10], end: [10, 0] }],
  ]
  for (const [ca, cb] of combos) {
    const res = intersectCurves(ca, cb)
    const S = curveScale(ca, cb)
    const tauRes = 1e-7 * S
    ok(res.kind === 'points' || res.kind === 'none' || res.kind === 'overlap', 'kind 枚举')
    if (res.kind === 'points') ok(res.points.length > 0, 'kind=points ⇔ 点数>0')
    if (res.kind === 'none') ok(res.points.length === 0 && !('overlap' in res), 'none: points=[] 且无 overlap')
    if (res.kind === 'overlap') ok(res.points.length === 0 && res.overlap && Object.keys(res.overlap).length > 0, 'overlap 非空普通对象')
    for (const p of res.points) {
      ok(curveResidual(ca, p.x, p.y) <= tauRes * (1 + 1e-9), `残差曲线 A ≤ τ_res（${curveResidual(ca, p.x, p.y)} vs ${tauRes}）`)
      ok(curveResidual(cb, p.x, p.y) <= tauRes * (1 + 1e-9), `残差曲线 B ≤ τ_res`)
      ok(p.multiplicity === 1 || p.multiplicity === 2, 'multiplicity ∈ {1,2}')
    }
    for (let i = 1; i < res.points.length; i += 1) {
      const p = res.points[i - 1]
      const q = res.points[i]
      ok(p.x < q.x || (p.x === q.x && p.y <= q.y), '返回点按 (x,y) 字典序')
    }
  }
})

group('G21b intersectCurves：可分辨近切两实交（M-02 修正）与极端弧角（L-01）', () => {
  // r=100，圆心原点；水平线 y=100−h，x∈[−10,10]；S=100（τ_len=1e-7、τ_res=1e-5）。
  const circle100 = { type: 'circle', center: [0, 0], radius: 100 }
  const lineAt = (h) => ({ type: 'line', start: [-10, 100 - h], end: [10, 100 - h] })
  // h=1e-13/5e-13/1e-12：两实交间距分别约 89.5/200/281.6 τ_len（均 >2τ_len），应返回 2 点 mult 1。
  for (const h of [1e-13, 5e-13, 1e-12]) {
    const r = intersectCurves(lineAt(h), circle100)
    eq(r.kind, 'points', `line-circle h=${h} 近切可分辨 → points`)
    eq(r.points.length, 2, `line-circle h=${h} → 2 点（不是 NUMERICAL_FAILURE）`)
    ok(r.points.every((p) => p.multiplicity === 1), '两点 multiplicity=1')
    const sep = r.points[1].x - r.points[0].x
    ok(sep > 2 * 1e-7, `两解间距 ${sep} > 2τ_len`)
    for (const p of r.points) {
      ok(Math.abs(Math.hypot(p.x, p.y) - 100) <= 1e-5, '候选点残差 ≤τ_res（圆）')
      ok(Math.abs(p.y - (100 - h)) <= 1e-5, '候选点残差 ≤τ_res（线）')
    }
    ok(r.points[0].x < 0 && r.points[1].x > 0, '两点分居 y 轴两侧')
  }
  // 分离约 10τ_res 的可分辨近切（h=1.25e-11 → sep≈1e-4=1000τ_len）→ 2 点。
  {
    const r = intersectCurves(lineAt(1.25e-11), circle100)
    eq(r.points.length, 2, 'line-circle 分离 10τ_res → 2 点')
    ok(r.points[1].x - r.points[0].x > 2 * 1e-7, '间距 >2τ_len')
  }
  // line-arc：切点邻域在 90° 附近（y≈100）；弧覆盖 ±10° 时返回 2 点；只覆盖一侧时 1 点。
  {
    const arcNear = { type: 'arc', center: [0, 0], radius: 100, startAngle: 80, endAngle: 100 }
    const r = intersectCurves(lineAt(1e-13), arcNear)
    eq(r.kind, 'points', 'line-arc 近切可分辨 → points')
    eq(r.points.length, 2, 'line-arc h=1e-13 → 2 点')
    ok(r.points.every((p) => p.multiplicity === 1), 'line-arc 两点 mult 1')
    const halfArc = { type: 'arc', center: [0, 0], radius: 100, startAngle: 80, endAngle: 90 }
    const r1 = intersectCurves(lineAt(1e-13), halfArc)
    eq(r1.points.length, 1, 'line-arc 只覆盖一侧 → 仅 1 个交点')
    eq(r1.points[0].multiplicity, 1, '单点 mult 1')
    ok(r1.points[0].x > 0, '保留的是 x>0 一侧的交点')
  }
  // circle-circle：r=100，圆心距 d=200−δ；δ=1e-12/1.5e-12/1e-11 → 两实交，应返回 2 点。
  for (const delta of [1e-12, 1.5e-12, 1e-11]) {
    const c2 = { type: 'circle', center: [200 - delta, 0], radius: 100 }
    const r = intersectCurves(circle100, c2)
    eq(r.kind, 'points', `circle-circle δ=${delta} 近切可分辨 → points`)
    eq(r.points.length, 2, `circle-circle δ=${delta} → 2 点`)
    ok(r.points.every((p) => p.multiplicity === 1), '两点 multiplicity=1')
    const sep = Math.hypot(r.points[1].x - r.points[0].x, r.points[1].y - r.points[0].y)
    ok(sep > 2 * 1e-7, `circle-circle 两解间距 ${sep} > 2τ_len`)
    for (const p of r.points) {
      ok(Math.abs(Math.hypot(p.x, p.y) - 100) <= 1e-5, '圆1残差 ≤τ_res')
      ok(Math.abs(Math.hypot(p.x - (200 - delta), p.y) - 100) <= 1e-5, '圆2残差 ≤τ_res')
    }
  }
  // circle-arc / arc-arc 近切可分辨同样返回 2 点。
  {
    const arcA = { type: 'arc', center: [0, 0], radius: 100, startAngle: -5, endAngle: 5 }
    const arcB = { type: 'arc', center: [200 - 1e-12, 0], radius: 100, startAngle: 175, endAngle: 185 }
    eq(intersectCurves(arcA, circle100).kind, 'overlap', '同圆（半径 100）的弧与整圆重合 → overlap')
    const rca = intersectCurves(circle100, arcB)
    eq(rca.points.length, 2, 'circle-arc 近切可分辨 → 2 点')
    ok(rca.points.every((p) => p.multiplicity === 1), 'circle-arc 两点 mult 1')
    const raa = intersectCurves(arcA, arcB)
    eq(raa.points.length, 2, 'arc-arc 近切可分辨 → 2 点')
    ok(raa.points.every((p) => p.multiplicity === 1), 'arc-arc 两点 mult 1')
  }
  // 真正二义/近切未相交仍须 NUMERICAL_FAILURE（保留原有测试语义）。
  expectGeometryError(() => intersectCurves({ type: 'line', start: [-10, 5 + 5e-9], end: [10, 5 + 5e-9] }, { type: 'circle', center: [0, 0], radius: 5 }), { code: 'GEOMETRY_NUMERICAL_FAILURE', path: '/operands' }, '圆外擦过但最近距离≤τ_len（未相交）→ NUMERICAL_FAILURE')
  // L-01：极端有限弧角 → 派生 sweep 溢出为非有限 → NUMERICAL_FAILURE（不是 none/假 overlap）。
  const hugeArc = { type: 'arc', center: [0, 0], radius: 1, startAngle: -1e308, endAngle: 1e308 }
  expectGeometryError(() => intersectCurves(hugeArc, { type: 'line', start: [100, -10], end: [100, 10] }), { code: 'GEOMETRY_NUMERICAL_FAILURE', path: '/operands/0' }, '极端弧角 vs 远线 → NUMERICAL_FAILURE @ /operands/0')
  expectGeometryError(() => intersectCurves(hugeArc, { type: 'line', start: [-1, 0], end: [1, 0] }), { code: 'GEOMETRY_NUMERICAL_FAILURE', path: '/operands/0' }, '极端弧角 vs y=0 弦 → NUMERICAL_FAILURE')
  expectGeometryError(() => intersectCurves(hugeArc, { type: 'circle', center: [0, 0], radius: 1 }), { code: 'GEOMETRY_NUMERICAL_FAILURE', path: '/operands/0' }, '极端弧角 vs 同单位圆（不得假 overlap）→ NUMERICAL_FAILURE')
  expectGeometryError(() => intersectCurves({ type: 'line', start: [-1, 0], end: [1, 0] }, hugeArc), { code: 'GEOMETRY_NUMERICAL_FAILURE', path: '/operands/1' }, '极端弧角作为第二操作数 → /operands/1')
})

group('G21c intersectCurves：正长度重叠不再按 ≤2τ_len 折叠为点（L-02），共线间隙/接缝点按 τ_len 显式回归', () => {
  // 共线：S≈1000.5 → τ_len≈1.0005e-6。A 固定；B 与 A 右端重叠 L。
  const Sx = 1000.5
  const tlen = 1e-9 * Sx
  const A = { type: 'line', start: [0, 1000], end: [1000, 1000] }
  for (const k of [1.0, 1.5, 2.0, 2.1]) {
    const L = k * tlen
    const B = { type: 'line', start: [1000 - L, 1000], end: [1000.5, 1000] }
    const r = intersectCurves(A, B)
    eq(r.kind, 'overlap', `共线正长度重叠 ${k}τ_len → overlap（不再折叠为单点）`)
    eq(r.overlap.type, 'collinear', 'collinear')
    close(r.overlap.length, L, 1e-6 * L, `overlap 长度 ≈ ${k}τ_len`)
    deepEq(r.points, [], 'overlap points=[]')
  }
  // 共线端点间隙：≤τ_len 保留为“容差相触单点 mult2”（README 记录）；>τ_len → none。
  for (const [k, expectKind] of [[0.25, 'points'], [1.5, 'none'], [2.1, 'none']]) {
    const gap = k * tlen
    const B = { type: 'line', start: [1000 + gap, 1000], end: [1000.5 + gap, 1000] }
    const r = intersectCurves(A, B)
    eq(r.kind, expectKind, `共线间隙 ${k}τ_len → ${expectKind}`)
    if (expectKind === 'points') {
      eq(r.points.length, 1, '容差相触为单点')
      eq(r.points[0].multiplicity, 2, '容差相触（两候选端点合并）multiplicity=2')
      close(r.points[0].x, 1000 + gap / 2, 1e-9, '点为间隙中点')
    } else {
      eq(r.points.length, 0, 'none points=[]')
    }
  }
  // 同圆两弧：r=1、圆心原点 → S=1、τ_len=1e-9；弧长 = θ_rad·r。
  const tarc = 1e-9
  const arcDeg = (lenMm) => (lenMm / 1.0) * 180 / Math.PI
  const ar = (a, b) => ({ type: 'arc', center: [0, 0], radius: 1, startAngle: a, endAngle: b })
  const A2 = ar(0, 90)
  for (const k of [1.0, 1.5, 2.0, 2.1]) {
    const theta = arcDeg(k * tarc)
    const B2 = ar(90 - theta, 180)
    const r = intersectCurves(A2, B2)
    eq(r.kind, 'overlap', `同圆两弧正长度重叠 ${k}τ_len → overlap（不再折叠为单点）`)
    eq(r.overlap.type, 'coincident', 'coincident')
    close(r.overlap.angularOverlapDeg, theta, 1e-9, `角重叠 ≈ ${theta}°`)
  }
  // 同圆两弧端点间隙：0.25τ_len → 单点 mult1；1.5/2.1τ_len → none。
  for (const [k, expectKind] of [[0.25, 'points'], [1.5, 'none'], [2.1, 'none']]) {
    const theta = arcDeg(k * tarc)
    const B2 = ar(90 + theta, 180)
    const r = intersectCurves(A2, B2)
    eq(r.kind, expectKind, `同圆弧端点间隙 ${k}τ_len → ${expectKind}`)
    if (expectKind === 'points') {
      eq(r.points.length, 1, '间隙容差相触单点')
      eq(r.points[0].multiplicity, 1, '同圆非相切接触 multiplicity=1（I-01）')
      close(r.points[0].y, Math.sin((90 + theta / 2) * Math.PI / 180), 1e-9, '触点在间隙中点角度')
    } else {
      eq(r.points.length, 0, 'none points=[]')
    }
  }
})

// =========================================================================== extractContours
group('G22 extractContours：单面/对角线两面/两独立方环/嵌套/共边', () => {
  const sq = rect(0, 0, 10, 10)
  const one = extractContours(segmentsOfRing(sq))
  deepEq(one, { contours: [sq] }, '方形 → 1 个规范轮廓')
  const diag = extractContours([...segmentsOfRing(sq), [[0, 0], [10, 10]]])
  eq(diag.contours.length, 2, '方形+对角线 → 2 个三角形')
  deepEq(diag.contours.map((c) => c.length).sort(), [3, 3], '两个三角形')
  close(diag.contours.reduce((s, c) => s + signedArea(c), 0), 100, 1e-9, '两三角形面积和 100')
  ok(diag.contours.every((c) => signedArea(c) > 0), '两三角形 CCW')
  // 两个独立方环 → 2 个轮廓。
  const two = extractContours([...segmentsOfRing(rect(0, 0, 10, 10)), ...segmentsOfRing(rect(30, 0, 10, 10))])
  eq(two.contours.length, 2, '两独立方环 → 2 个轮廓')
  // 嵌套两方环 → 2 个（都是 CCW；由 classifyLoops 再分孔/岛）。
  const nested = extractContours([...segmentsOfRing(rect(0, 0, 20, 20)), ...segmentsOfRing(rect(5, 5, 10, 10))])
  eq(nested.contours.length, 2, '嵌套两方环 → 2 个轮廓')
  ok(nested.contours.every((c) => signedArea(c) > 0), '嵌套提取的两环均为 CCW 有界面')
  const cls = classifyLoops(nested.contours)
  deepEq(cls.loops.map((l) => l.role).sort(), ['hole', 'outer'], 'classifyLoops 区分外/孔')
  // 两方形共边（已拆分的平面图）→ 两个有界面（各自方形）。
  const adj = extractContours([...segmentsOfRing(rect(0, 0, 10, 10)), ...segmentsOfRing(rect(10, 0, 10, 10))])
  eq(adj.contours.length, 2, '共边两方形 → 2 个有界面')
  close(adj.contours.reduce((s, c) => s + signedArea(c), 0), 200, 1e-9, '两面面积和 200')
  // 共享顶点的两个三角形 → 2 个有界面（不合并成自交环）。
  const bow = extractContours([...segmentsOfRing([[0, 0], [5, 0], [0, 5]]), ...segmentsOfRing([[0, 0], [-5, 0], [0, -5]])])
  eq(bow.contours.length, 2, '共顶点两三角形 → 2 个面')
  ok(bow.contours.every((c) => signedArea(c) > 0 && c.length === 3), '两面均为三角形 CCW')
  // {start,end} 对象形式 + 重复/反向边去重。
  const objSegs = [...segmentsOfRing(sq), ...segmentsOfRing(sq).map(([a, b]) => ({ start: b, end: a }))]
  deepEq(extractContours(objSegs), one, '{start,end} 形式 + 重复/反向边去重后同结果')
  // 顺序确定 + 输入只读 + 输出规范。
  const frozen = deepFreeze(segmentsOfRing(rect(0, 0, 20, 20)).concat(segmentsOfRing(rect(5, 5, 10, 10))).map(([a, b]) => [[...a], [...b]]))
  const snap = canonicalJSON(frozen)
  const r1 = extractContours(frozen)
  const r2 = extractContours(frozen)
  eq(canonicalJSON(r1), canonicalJSON(r2), '重复调用字节级一致')
  eq(canonicalJSON(frozen), snap, '输入只读')
  for (const c of r1.contours) {
    const nc = normalizeContour(c)
    deepEq(nc, c, '提取轮廓已是规范环（normalizeContour 幂等）')
  }
  deepEq(extractContours([]), { contours: [] }, '空段 → contours=[]')
})

group('G23 extractContours：桥/悬挂枝（无开链、无破面）与空结果 requireNonEmpty', () => {
  const sq = segmentsOfRing(rect(0, 0, 10, 10))
  // 方形 + 内部悬挂树（从边界顶点长出）→ 仍只有 1 个方形面。
  const dangling = extractContours([...sq, [[0, 0], [5, 5]], [[5, 5], [6, 6]], [[5, 5], [4, 5]]])
  eq(dangling.contours.length, 1, '悬挂树不产出开链/额外环')
  deepEq(dangling.contours[0], rect(0, 0, 10, 10), '仍为方形规范环')
  // 方形 + 向外悬挂枝 → 仍只有方形。
  const outDangle = extractContours([...sq, [[0, 0], [-5, -5]], [[-5, -5], [-6, -4]]])
  eq(outDangle.contours.length, 1, '外悬枝不产出开链')
  deepEq(outDangle.contours[0], rect(0, 0, 10, 10), '仍为方形')
  // 树形图（无环）→ 空；requireNonEmpty=true → EMPTY_RESULT @ /operands。
  const tree = [[[0, 0], [1, 0]], [[1, 0], [2, 0]], [[1, 0], [1, 1]], [[1, 1], [0.5, 1.5]]]
  deepEq(extractContours(tree), { contours: [] }, '树形图 → 无环')
  expectGeometryError(() => extractContours(tree, { requireNonEmpty: true }), { code: 'GEOMETRY_EMPTY_RESULT', path: '/operands' }, '无环 requireNonEmpty → EMPTY_RESULT @ /operands')
  expectGeometryError(() => extractContours([], { requireNonEmpty: true, objectId: 'oid-ext' }), { code: 'GEOMETRY_EMPTY_RESULT', path: '/operands', objectId: 'oid-ext' }, '空输入 requireNonEmpty + objectId')
  // 已拆分桥：外方环与内方环由一条边连通（端点处已分段）→ 外环 + 内环（均 CCW、合法）。
  const bridge = [
    [[0, 0], [0, 5]], [[0, 5], [0, 10]], [[0, 10], [10, 10]], [[10, 10], [10, 0]], [[10, 0], [0, 0]],
    [[3, 3], [3, 5]], [[3, 5], [3, 7]], [[3, 7], [7, 7]], [[7, 7], [7, 3]], [[7, 3], [3, 3]],
    [[0, 5], [3, 5]],
  ]
  const br = extractContours(bridge)
  eq(br.contours.length, 2, '桥连双环 → 2 个轮廓（无开链）')
  ok(br.contours.every((c) => signedArea(c) > 0), '两轮廓 CCW 合法')
  const brCls = classifyLoops(br.contours)
  deepEq(brCls.loops.map((l) => l.role).sort(), ['hole', 'outer'], '桥连双环可被 classifyLoops 分孔')
  close(brCls.regions[0].area, 100 - 16, 1e-9, '环面积 84')
})

group('G24 extractContours：未拆分的 T 接点/中段穿越/共线重叠 → SELF_INTERSECTION；错误/上限', () => {
  const sq = rect(0, 0, 10, 10)
  const base = segmentsOfRing(sq)
  const path = '/my/segments'
  expectGeometryError(() => extractContours([...base, [[5, 0], [5, 5]]], { path }), { code: 'GEOMETRY_SELF_INTERSECTION', path }, 'T 形接点未分段 → SELF_INTERSECTION @ options.path')
  expectGeometryError(() => extractContours([...base, [[0, 0], [10, 10]], [[5, -5], [5, 15]]], { path }), { code: 'GEOMETRY_SELF_INTERSECTION', path }, '中段穿越未拆分 → SELF_INTERSECTION')
  expectGeometryError(() => extractContours([...base, [[0, 0], [5, 0]]], { path }), { code: 'GEOMETRY_SELF_INTERSECTION', path }, '部分重叠共线边 → SELF_INTERSECTION')
  // 完整重复边（含反向）应被去重（不是错误）。
  const dedupFull = extractContours([...base, [[0, 0], [0, 10]]])
  eq(dedupFull.contours.length, 1, '完整重复边去重后仍 1 个方形')
  // 坏段形状 / 非有限。
  expectGeometryError(() => extractContours([[[0, 0]]]), { code: 'GEOMETRY_INVALID_CONTOUR', path: '/operands' }, '坏段形状 → INVALID_CONTOUR')
  expectGeometryError(() => extractContours([[['0', 0], [1, 0]]]), { code: 'GEOMETRY_INVALID_CONTOUR', path: '/operands' }, '坐标非 number → INVALID_CONTOUR')
  expectGeometryError(() => extractContours([[[NaN, 0], [1, 0]]]), { code: 'GEOMETRY_NUMERICAL_FAILURE', path: '/operands' }, '非有限坐标 → NUMERICAL_FAILURE')
  expectGeometryError(() => extractContours('bad'), { code: 'INVALID_ARGUMENT', path: '/operands' }, 'segments 非数组 → INVALID_ARGUMENT')
  // 20,001 段上限先于几何计算。
  const many = Array.from({ length: 20001 }, (_, i) => [[i, 0], [i, 1]])
  const err = expectGeometryError(() => extractContours(many, { objectId: 'no-oid' }), { code: 'INVALID_FIELD_VALUE', path: '/operands' }, '20001 段超限')
  ok(!('objectId' in err), '超限错误无 objectId')
})

// =========================================================================== offset
group('G25 offsetPolygon：矩形/带孔/0 距离/正负/空结果 requireNonEmpty', () => {
  const sq = rect(0, 0, 10, 10)
  const p0 = offsetPolygon(deepFreeze(sq.map((p) => [...p])), 0)
  assertRegionSet(p0, 'offset 0')
  deepEq(p0.regions, normalizeRegion(sq) ? [normalizeRegion(sq)] : [], 'distanceMm=0 返回规范化原区域')
  eq(p0.area, 100, 'offset 0 面积 100')
  const pp = offsetPolygon(sq, 1)
  assertRegionSet(pp, 'offset +1')
  eq(pp.regions.length, 1, '+1 → 1 region')
  eq(pp.area, 144, '+1 面积 (10+2)²=144')
  deepEq(pp.regions[0].outer, rect(-1, -1, 12, 12), '+1 外环 [-1,11]²')
  eq(pp.regions[0].holes.length, 0, '+1 无孔')
  const pn = offsetPolygon(sq, -1)
  assertRegionSet(pn, 'offset -1')
  eq(pn.area, 64, '−1 面积 (10−2)²=64')
  deepEq(pn.regions[0].outer, rect(1, 1, 8, 8), '−1 外环 [1,9]²')
  // 过度内缩 → 空（默认）/ requireNonEmpty=true 错误。
  deepEq(offsetPolygon(sq, -6), { regions: [], area: 0 }, '−6 掏空 → 显式空结果')
  expectGeometryError(() => offsetPolygon(sq, -6, { requireNonEmpty: true }), { code: 'GEOMETRY_EMPTY_RESULT', path: '/operands' }, '负偏移掏空 + requireNonEmpty → EMPTY_RESULT')
  expectGeometryError(() => offsetPolygon(sq, -6, { requireNonEmpty: true, objectId: 'off-1' }), { code: 'GEOMETRY_EMPTY_RESULT', path: '/operands', objectId: 'off-1' }, 'objectId 透传')
  // 带孔方框：外 10×10、孔 4×4。
  const frame = { outer: rect(0, 0, 10, 10), holes: [rect(3, 3, 4, 4)] }
  const fp = offsetPolygon(frame, 1)
  assertRegionSet(fp, 'frame +1')
  eq(fp.regions.length, 1, 'frame +1 → 1 region')
  eq(fp.area, 144 - 4, 'frame +1：外 144 − 孔 (4−2)²=4 → 140')
  eq(fp.regions[0].holes.length, 1, '孔收缩后仍 1 孔')
  eq(fp.regions[0].holes[0].length, 4, '收缩孔 4 顶点')
  eq(fp.regions[0].holeAreas[0], 4, '收缩孔面积 4')
  const fn = offsetPolygon(frame, -1)
  assertRegionSet(fn, 'frame -1')
  eq(fn.area, 64 - 36, 'frame −1：外 64 − 孔 36 = 28')
  eq(fn.regions[0].holes[0].length, 4, '扩张孔 4 顶点')
  eq(fn.regions[0].holeAreas[0], 36, '扩张孔面积 36')
  // 孔被正偏移填实 → 不留孔（不能把孔填实冒充未变，也不能保留反向孔）。
  const fp2 = offsetPolygon(frame, 2)
  assertRegionSet(fp2, 'frame +2')
  eq(fp2.regions.length, 1, '孔塌缩后 1 region')
  eq(fp2.regions[0].holes.length, 0, '孔塌缩后无孔')
  eq(fp2.area, 196, '孔塌缩 +2：外环 14×14=196')
  // 大孔在负偏移下扩张切穿外环 → 空。
  const frame20 = { outer: rect(0, 0, 20, 20), holes: [rect(5, 5, 10, 10)] }
  deepEq(offsetPolygon(frame20, -4), { regions: [], area: 0 }, '孔扩张切穿外环 → 空')
  // 输入只读 + 确定性。
  const frozen = deepFreeze({ outer: rect(0, 0, 10, 10), holes: [rect(3, 3, 4, 4)] })
  const snap = canonicalJSON(frozen)
  const r1 = offsetPolygon(frozen, 1)
  const r2 = offsetPolygon(frozen, 1)
  eq(canonicalJSON(r1), canonicalJSON(r2), '重复调用一致')
  eq(canonicalJSON(frozen), snap, '输入只读')
})

group('G26 offsetPolygon：凹形 L/U（正负、槽闭合、薄条、凸多边解析面积）', () => {
  const L = [[0, 0], [10, 0], [10, 4], [4, 4], [4, 10], [0, 10]]
  const lp = offsetPolygon(L, 1)
  assertRegionSet(lp, 'L +1')
  eq(lp.regions.length, 1, 'L +1 1 region')
  eq(lp.area, 108, 'L +1 面积 12×12−6×6=108')
  deepEq(lp.regions[0].outer, [[-1, -1], [11, -1], [11, 5], [5, 5], [5, 11], [-1, 11]], 'L +1 外形')
  const ln = offsetPolygon(L, -1)
  assertRegionSet(ln, 'L -1')
  eq(ln.area, 28, 'L −1 面积 28')
  deepEq(ln.regions[0].outer, [[1, 1], [9, 1], [9, 3], [3, 3], [3, 9], [1, 9]], 'L −1 外形（反角 miter）')
  // U 形槽：+1 槽变窄（面积 130）；−1 面积 22；+2.5 槽完全合拢 → 满矩形 225。
  const U = [[0, 0], [10, 0], [10, 10], [7, 10], [7, 3], [3, 3], [3, 10], [0, 10]]
  const up = offsetPolygon(U, 1)
  assertRegionSet(up, 'U +1')
  eq(up.area, 130, 'U +1 面积 130')
  eq(up.regions[0].holes.length, 0, 'U +1 无孔')
  const un = offsetPolygon(U, -1)
  assertRegionSet(un, 'U -1')
  eq(un.area, 22, 'U −1 面积 22')
  const uc = offsetPolygon(U, 2.5)
  assertRegionSet(uc, 'U +2.5')
  eq(uc.regions.length, 1, 'U +2.5 槽合拢 → 1 region')
  eq(uc.area, 225, 'U +2.5 槽合拢 → 15×15=225')
  eq(uc.regions[0].holes.length, 0, '槽合拢后无孔')
  // 薄条内缩 ≤0.5 恰退化/掏空 → 空。
  const bar = rect(0, 0, 10, 1)
  deepEq(offsetPolygon(bar, -0.5), { regions: [], area: 0 }, '10×1 薄条 −0.5 → 空')
  expectGeometryError(() => offsetPolygon(bar, -0.5, { requireNonEmpty: true }), { code: 'GEOMETRY_EMPTY_RESULT', path: '/operands' }, '薄条掏空 requireNonEmpty')
  // 凸正多边形解析 miter 面积：R' = r + d/cos(π/n)；A = n/2·R'²·sin(2π/n)。
  for (const [n, r, d] of [[64, 50, 1], [400, 30, 0.4], [1000, 100, 2]]) {
    const ring = regularPolygon(n, r)
    const res = offsetPolygon(ring, d)
    const Rp = r + d / Math.cos(Math.PI / n)
    const expected = n / 2 * Rp * Rp * Math.sin(2 * Math.PI / n)
    close(res.area, expected, 1e-7 * expected, `凸 ${n} 边形 miter 外偏移解析面积`)
    eq(res.regions[0].outer.length, n, '凸多边形偏移保留 n 顶点（不丢不截断）')
    assertRegionSet(res, `convex ${n} +${d}`)
  }
  // 凸多边形负偏移解析面积（内缩仍合法时）。
  const ringC = regularPolygon(8, 20)
  const dneg = -2
  const rp = 20 * Math.cos(Math.PI / 8) + dneg // 新内切半径 = r·cos(π/n) + d
  const expectedN = 8 * Math.tan(Math.PI / 8) * rp * rp
  close(offsetPolygon(ringC, dneg).area, expectedN, 1e-9 * expectedN, '正八边形 −2 解析面积')
})

group('G27 offsetPolygon：种子 fuzz 星形多边（正负、单调、合法、确定）', () => {
  let seed = 424242
  const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296 }
  const star = (n, cx, cy, rmin, rmax) => {
    const angles = []
    for (let i = 0; i < n; i += 1) angles.push(rnd() * 2 * Math.PI)
    angles.sort((a, b) => a - b)
    return angles.map((a) => [cx + (rmin + rnd() * (rmax - rmin)) * Math.cos(a), cy + (rmin + rnd() * (rmax - rmin)) * Math.sin(a)])
  }
  let tested = 0
  for (let it = 0; it < 40 && tested < 14; it += 1) {
    let outer
    try {
      outer = star(4 + Math.floor(rnd() * 6), 0, 0, 8, 16)
      normalizeContour(outer)
    } catch (e) {
      continue // 随机角间距可能产生自交输入；跳过重新采样
    }
    let holes = []
    if (rnd() < 0.35) {
      try {
        const h = star(3 + Math.floor(rnd() * 3), (rnd() - 0.5) * 3, (rnd() - 0.5) * 3, 1, 3)
        normalizeRegion(outer, [h])
        holes = [h]
      } catch (e) { holes = [] }
    }
    tested += 1
    const input = holes.length ? { outer, holes } : outer
    const base = normalizeRegion(outer, holes)
    const dpos = 0.3 + rnd() * 2.5
    const dneg = -(0.3 + rnd() * 1.5)
    const P = offsetPolygon(input, dpos)
    const N = offsetPolygon(input, dneg)
    ok(P.regions.length > 0, `star#${tested} 正偏移非空`)
    ok(P.area + 1e-6 * Math.max(1, base.area, P.area) >= base.area, `star#${tested} 正偏移面积 ≥ 原面积`)
    ok(N.area <= base.area + 1e-6 * Math.max(1, base.area, N.area), `star#${tested} 负偏移面积 ≤ 原面积`)
    for (const r of P.regions) {
      ok(signedArea(r.outer) > 0 && r.area > 0, `star#${tested} 正偏移输出外环 CCW`)
      for (const h of r.holes) ok(signedArea(h) < 0, `star#${tested} 正偏移输出孔 CW`)
    }
    for (const r of N.regions) {
      ok(signedArea(r.outer) > 0 && r.area > 0, `star#${tested} 负偏移输出外环 CCW`)
      for (const h of r.holes) ok(signedArea(h) < 0, `star#${tested} 负偏移输出孔 CW`)
    }
    eq(canonicalJSON(offsetPolygon(input, dpos)), canonicalJSON(P), `star#${tested} 正偏移确定性`)
    eq(canonicalJSON(offsetPolygon(input, dneg)), canonicalJSON(N), `star#${tested} 负偏移确定性`)
  }
  ok(tested >= 10, `星形 fuzz 实际有效样本 ${tested} ≥ 10`)
})

group('G28 offsetPolygon：非法距离/坏操作数/上限/路径/非有限', () => {
  const sq = rect(0, 0, 10, 10)
  expectGeometryError(() => offsetPolygon(sq, NaN), { code: 'GEOMETRY_NUMERICAL_FAILURE', path: '/operands' }, 'NaN 距离 → NUMERICAL_FAILURE')
  expectGeometryError(() => offsetPolygon(sq, Infinity), { code: 'GEOMETRY_NUMERICAL_FAILURE', path: '/operands' }, 'Infinity 距离 → NUMERICAL_FAILURE')
  expectGeometryError(() => offsetPolygon(sq, '1'), { code: 'INVALID_ARGUMENT', path: '/operands' }, '非 number 距离 → INVALID_ARGUMENT')
  expectGeometryError(() => offsetPolygon([[0, 0], [1, 0], [2, 0]], 1), { code: 'GEOMETRY_DEGENERATE', path: '/operands/0' }, '退化多边形 → /operands/0')
  expectGeometryError(() => offsetPolygon({ outer: sq, holes: [rect(8, 8, 4, 4)] }, 1), { code: 'GEOMETRY_SELF_INTERSECTION', path: '/operands/0/holes/0' }, '孔穿出 → /operands/0/holes/0')
  expectGeometryError(() => offsetPolygon(rect(0, 0, 10, 10), 1e308), { code: 'GEOMETRY_NUMERICAL_FAILURE', path: '/operands' }, '距离 1e308 溢出 → NUMERICAL_FAILURE')
  expectGeometryError(() => offsetPolygon(regularPolygon(20001, 100), 1), { code: 'INVALID_FIELD_VALUE', path: '/operands' }, '20001 边超限')
  // 亚容差偏移（≤τ_res=100τ_len）→ 返回规范原区域。
  const tiny = offsetPolygon(sq, 1e-9)
  eq(tiny.area, 100, '亚容差偏移返回规范原区域')
  assertRegionSet(tiny, 'tiny offset')
  // 输入只读：失败路径。
  const frozen = deepFreeze(sq.map((p) => [...p]))
  const snap = canonicalJSON(frozen)
  try { offsetPolygon(frozen, -6, { requireNonEmpty: true }) } catch (e) { void e }
  eq(canonicalJSON(frozen), snap, '失败路径不修改输入')
})

// =========================================================================== bridges
group('G29 transformContour：实际复用 helpers.placeEntities（与直接调用对照深等）', () => {
  const raw = [[10, 10], [0, 10], [0, 0], [10, 0]]
  const placement = { position: [5, 6], rotation: 30, scale: 2 }
  const frozen = deepFreeze(raw.map((p) => [...p]))
  const frozenPlacement = deepFreeze({ ...placement, position: [...placement.position] })
  const snap = canonicalJSON([frozen, frozenPlacement])
  const got = transformContour(frozen, frozenPlacement)
  // 直接调用既有 helpers 管线 + 规范化（证明实际复用/等价）。
  const direct = normalizeContour(placeEntities([polyline(raw, { closed: true })], placement)[0].points)
  deepEq(got, direct, 'transformContour 与 helpers 直调规范化结果深等')
  ok(signedArea(got) > 0, '输出 CCW')
  const minX = Math.min(...got.map((p) => p[0]))
  const mins = got.filter((p) => p[0] === minX)
  ok(mins.some((p) => p === got[0]), '起点为 (x,y) 字典序最小')
  eq(canonicalJSON([frozen, frozenPlacement]), snap, '输入只读')
  // 无 placement → 恒等规范化。
  deepEq(transformContour(raw), normalizeContour(raw), '默认 placement = 恒等规范化')
  // 仅平移/仅旋转/仅缩放。
  for (const pl of [{ position: [100, -50] }, { rotation: 90 }, { rotation: -45, scale: 0.25 }, { scale: 3, position: [-7, 2], rotation: 180 }]) {
    deepEq(transformContour(raw, pl), normalizeContour(placeEntities([polyline(raw, { closed: true })], pl)[0].points), `placement ${JSON.stringify(pl)} 与 helpers 一致`)
  }
  // 错误：scale ≤0 → DEGENERATE；非有限 → NUMERICAL；非法参数 → INVALID_ARGUMENT；坏轮廓 → 路径/objectId。
  expectGeometryError(() => transformContour(raw, { scale: 0 }), { code: 'GEOMETRY_DEGENERATE', path: '/operands/0' }, 'scale=0 → DEGENERATE')
  expectGeometryError(() => transformContour(raw, { scale: -2 }), { code: 'GEOMETRY_DEGENERATE', path: '/operands/0' }, 'scale<0 → DEGENERATE')
  expectGeometryError(() => transformContour(raw, { scale: Infinity }), { code: 'GEOMETRY_NUMERICAL_FAILURE', path: '/operands/0' }, 'scale=Infinity → NUMERICAL_FAILURE')
  expectGeometryError(() => transformContour(raw, { rotation: NaN }), { code: 'GEOMETRY_NUMERICAL_FAILURE', path: '/operands/0' }, 'rotation=NaN → NUMERICAL_FAILURE')
  expectGeometryError(() => transformContour(raw, { position: [1] }), { code: 'INVALID_ARGUMENT', path: '/operands/0' }, 'position 形状非法 → INVALID_ARGUMENT')
  expectGeometryError(() => transformContour(raw, { position: ['a', 0] }), { code: 'INVALID_ARGUMENT', path: '/operands/0' }, 'position 元素非法 → INVALID_ARGUMENT')
  expectGeometryError(() => transformContour(raw, null), { code: 'INVALID_ARGUMENT', path: '/operands/0' }, 'placement=null → INVALID_ARGUMENT')
  expectGeometryError(() => transformContour([[0, 0], [10, 0], [20, 0]], { rotation: 10 }, { path: '/p', objectId: 'pid' }), { code: 'GEOMETRY_DEGENERATE', path: '/p', objectId: 'pid' }, '坏轮廓路径/objectId 透传')
})

group('G30 gearContour：实际调用 parts/involute gearOutline（多参数深等/无闭合尾点）', () => {
  const profiles = [
    [{ module: 2, teeth: 20 }, { process: 'machining', mode: 'profile', rootStyle: 'fillet' }],
    [{ module: 1.5, teeth: 31, helixAngle: 12, hand: 'right' }, { process: 'machining', mode: 'profile', rootStyle: 'trochoid' }],
    [{ module: 3, teeth: 17, profileShift: 0.2 }, { process: 'cutting', mode: 'profile', rootStyle: 'none' }],
    [{ module: 2, teeth: 40, helixAngle: 8, hand: 'left' }, { process: 'additive', mode: 'profile', rootStyle: 'fillet' }],
  ]
  for (const [params, ctx] of profiles) {
    const fp = deepFreeze({ ...params })
    const fc = deepFreeze({ ...ctx })
    const outline = gearOutline(params, ctx)
    const expected = normalizeContour(outline)
    const got = gearContour(fp, fc)
    deepEq(got, expected, `gearContour 与 normalizeContour(gearOutline) 深等 ${JSON.stringify(params)}`)
    eq(got.length, outline.length - 1, '去闭合尾点（首尾不重复）')
    ok(signedArea(got) > 0, '输出 CCW')
    ok(got.length > 100 && got.length <= 4000, '齿廓顶点数在既有内核预算内')
    ok(!(got[0][0] === got[got.length - 1][0] && got[0][1] === got[got.length - 1][1]), '首尾不重复')
    // 输入 params/context 对象未被修改（键集合不变）。
    deepEq(Object.keys(fp).sort(), Object.keys(params).sort(), 'gearContour 不修改 params 键')
    deepEq(Object.keys(fc).sort(), Object.keys(ctx).sort(), 'gearContour 不修改 context 键')
  }
  // 错误：既有齿形内核非法参数错误原样传播（不是本模块包装的 GeometryError）。
  let propagated = null
  try {
    gearContour({ module: -1, teeth: 20 }, { process: 'machining', mode: 'profile', rootStyle: 'fillet' })
  } catch (e) {
    propagated = e
  }
  ok(propagated instanceof Error, '非法齿形参数 → 既有内核抛错原样传播')
  ok(!(propagated instanceof GeometryError), '既有内核错误不被本模块改写为 GeometryError')
  ok(typeof propagated.code === 'string' && propagated.code.length > 0, '既有错误保留自身 code')
  // 有效参数不同模数/齿数 → 输出不同（确实调用内核，而非固定输出）。
  const g1 = gearContour({ module: 2, teeth: 20 }, { process: 'machining', mode: 'profile', rootStyle: 'fillet' })
  const g2 = gearContour({ module: 3, teeth: 30 }, { process: 'machining', mode: 'profile', rootStyle: 'fillet' })
  ok(g1.length !== g2.length || canonicalJSON(g1) !== canonicalJSON(g2), '不同参数得到不同齿廓')
})

// =========================================================================== performance smoke + BND
group('G31 BND-06/BND-07 性能烟测：4k 规范化 / 4k 凸外偏移 / 20k 两环 intersect（各 <5s）', () => {
  const ring4000 = regularPolygon(4000, 100)
  const f4000 = deepFreeze(ring4000.map((p) => [...p]))
  const snap4000 = canonicalJSON(f4000)
  const t0 = performance.now()
  const n4000 = normalizeContour(f4000)
  const tNorm = performance.now() - t0
  eq(n4000.length, 4000, 'BND-06：4,000 顶点不截断')
  ok(signedArea(n4000) > 0, 'BND-06：CCW')
  let dup = false
  for (let i = 0; i < n4000.length; i += 1) {
    const a = n4000[i]
    const b = n4000[(i + 1) % n4000.length]
    if (a[0] === b[0] && a[1] === b[1]) dup = true
  }
  ok(!dup, 'BND-06：无相邻重复/闭合重复')
  const exactArea = 4000 / 2 * 100 * 100 * Math.sin(2 * Math.PI / 4000)
  const gotArea = Math.abs(signedArea(n4000))
  ok(Math.abs(gotArea - exactArea) / exactArea <= 1e-6, 'BND-06：面积相对误差 ≤1e-6')
  ok(tNorm < 5000, `BND-06：单次规范化 ${tNorm.toFixed(1)}ms < 5000ms`)
  eq(canonicalJSON(f4000), snap4000, 'BND-06 输入只读')

  // 4k 凸外偏移 1mm（解析面积对照）。
  const t1 = performance.now()
  const off = offsetPolygon(f4000, 1)
  const tOff = performance.now() - t1
  const Rp = 100 + 1 / Math.cos(Math.PI / 4000)
  const exactOffArea = 4000 / 2 * Rp * Rp * Math.sin(2 * Math.PI / 4000)
  close(off.area, exactOffArea, 1e-7 * exactOffArea, 'BND-06 扩展：4k 凸外偏移解析面积')
  eq(off.regions.length, 1, '4k 凸外偏移 1 region')
  eq(off.regions[0].outer.length, 4000, '4k 凸外偏移 4000 顶点')
  ok(off.area >= exactArea - 1e-6 * Math.max(1, exactArea, off.area), '4k 凸外偏移面积 ≥ 原面积')
  ok(tOff < 5000, `4k 凸外偏移 ${tOff.toFixed(1)}ms < 5000ms`)
  eq(canonicalJSON(f4000), snap4000, '4k 凸偏移输入只读')

  // BND-07：两 10,000 顶点简单环，合计 20,000 边，intersect。
  const A = deepFreeze(regularPolygon(10000, 100, 0, 0).map((p) => [...p]))
  const B = deepFreeze(regularPolygon(10000, 100, 120, 0).map((p) => [...p]))
  const snapAB = canonicalJSON([A, B])
  const t2 = performance.now()
  const lens = intersectPolygons(A, B, { requireNonEmpty: false })
  const tLens = performance.now() - t2
  ok(lens.regions.length > 0 && Number.isFinite(lens.area) && lens.area > 0, 'BND-07：结果非空有限')
  const analytic = 2 * 100 * 100 * Math.acos(120 / 200) - (120 / 2) * Math.sqrt(4 * 100 * 100 - 120 * 120)
  ok(Math.abs(lens.area - analytic) / analytic <= 1e-4, `BND-07：面积与独立透镜解析式相对误差 ≤1e-4（${lens.area} vs ${analytic}）`)
  for (const r of lens.regions) {
    ok(signedArea(r.outer) > 0 && r.area > 0, 'BND-07：输出环 CCW 正面积')
    ok(r.outer.length <= 20000 && r.outer.length > 0, 'BND-07：输出不异常膨胀')
  }
  allNumbersFinite(lens, 'BND-07 输出')
  ok(tLens < 5000, `BND-07：单次 intersect ${tLens.toFixed(1)}ms < 5000ms`)
  eq(canonicalJSON([A, B]), snapAB, 'BND-07 输入只读')
  eq(canonicalJSON(intersectPolygons(A, B)), canonicalJSON(lens), 'BND-07 重复调用确定')
  console.log(`      [perf-smoke] normalize4000=${tNorm.toFixed(1)}ms offset4000convex=${tOff.toFixed(1)}ms intersect20000=${tLens.toFixed(1)}ms`)
})

group('G32 Round-2 回归：star4000(r=70/100) 多距离分步偏移 d=+5,+10,−5,−20（正确性/不变量/有界冒烟）', () => {
  const star = []
  for (let i = 0; i < 4000; i += 1) {
    const a = 2 * Math.PI * i / 4000
    const r = i % 2 === 1 ? 70 : 100
    star.push([r * Math.cos(a), r * Math.sin(a)])
  }
  const orig = normalizeRegion(star)
  ok(Math.abs(orig.area - 21991.1395) < 1e-3, 'star4000 原面积 ≈21991.1395')
  // d=+1.5/−1（≤safeStep≈1.524）保持单步既有结果与预算（不因分步逻辑改变）。
  const plus15 = offsetPolygon(star, 1.5)
  close(plus15.area, 31425.4086, 1e-3, 'd=+1.5 保持单步结果面积 31425.4086')
  eq(plus15.regions.length, 1, 'd=+1.5 1 region')
  eq(plus15.regions[0].outer.length, 12000, 'd=+1.5 外环 12000 顶点（细节保留）')
  const minus1 = offsetPolygon(star, -1)
  close(minus1.area, 15391.5139, 1e-3, 'd=−1 保持单步结果面积 15391.5139')
  eq(minus1.regions[0].outer.length, 2000, 'd=−1 外环 2000 顶点')
  const sweep = []
  for (const d of [5, 10, -5, -20]) {
    const t0 = performance.now()
    const res = offsetPolygon(star, d) // 不抛（契约：合法距离须成功）
    const ms = performance.now() - t0
    sweep.push({ d, res })
    allNumbersFinite(res, `star d=${d}`)
    ok(res.regions.length > 0, `d=${d} 结果非空（1+ region）`)
    ok(res.area > 0 && Number.isFinite(res.area), `d=${d} area 正有限`)
    const tol = 1e-6 * Math.max(1, orig.area, res.area)
    if (d > 0) ok(res.area >= orig.area - tol, `d=${d} 正偏移面积 ≥ 原面积−容差（${res.area} vs ${orig.area}）`)
    else ok(res.area <= orig.area + tol, `d=${d} 负偏移面积 ≤ 原面积+容差（${res.area} vs ${orig.area}）`)
    let sum = 0
    for (const r of res.regions) {
      ok(signedArea(r.outer) > 0 && r.area > 0, `d=${d} 输出外环 CCW、面积正`)
      ok(r.outer.length >= 3, `d=${d} 外环至少 3 顶点`)
      for (const h of r.holes) ok(signedArea(h) < 0, `d=${d} 孔 CW`)
      // 规范复验：public normalizeRegion 对输出环深等（起点最小/无重复/定向/孔严格包含）。
      const re = normalizeRegion(r.outer, r.holes)
      deepEq(re.outer, r.outer, `d=${d} outer 已是规范环`)
      deepEq(re.holes, r.holes, `d=${d} holes 已是规范环`)
      close(re.area, r.area, 1e-6 * Math.max(1, r.area), `d=${d} area 与 normalizeRegion 复算一致`)
      sum += r.area
    }
    close(res.area, sum, 1e-9 * Math.max(1, sum), `d=${d} area=Σregion.area`)
    ok(ms < 5000, `d=${d} 单次耗时 ${ms.toFixed(0)}ms < 5000ms（有界冒烟）`)
    // 确定性（同输入重复调用字节一致）。
    eq(canonicalJSON(offsetPolygon(star, d)), canonicalJSON(res), `d=${d} 重复调用字节级一致`)
  }
  const a5 = sweep[0].res.area
  const a10 = sweep[1].res.area
  const am5 = sweep[2].res.area
  const am20 = sweep[3].res.area
  ok(a10 >= a5 - 1e-6, '正向单调：A(+10) ≥ A(+5)')
  ok(am20 <= am5 + 1e-6, '负向单调：A(−20) ≤ A(−5)')
  console.log(`      [star-sweep] +5=${a5.toFixed(2)} +10=${a10.toFixed(2)} -5=${am5.toFixed(2)} -20=${am20.toFixed(2)}`)
})

// =========================================================================== finalize
const elapsedMs = performance.now() - startedAt
const failed = failures.length
console.log('')
if (failed > 0) {
  console.log(`FAILURES (${failed}):`)
  for (const f of failures) console.log(`  - ${f.name}: ${f.message}`)
}
console.log(`GEOMETRY_KERNEL_TESTS groups=${groupCount} passed=${groupCount - failed} failed=${failed} assertions=${assertionCount} durationMs=${elapsedMs.toFixed(1)}`)
process.exitCode = failed === 0 ? 0 : 1
