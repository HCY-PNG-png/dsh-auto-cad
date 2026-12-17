// v0.50.0 H1 — 内齿轮/齿条纯几何内核离线门禁（纯 Node；零 CAD / IO(除源码静态检查读取) / 第三方依赖）。
// Run with: node scripts/test-gear-internal-rack.mjs
//
// 覆盖 H1.1–H1.7 与 H0 夹具台账：GEOM-50-001…007、RACK-50-001…004、GEN-50-001…006。
// - 黄金值来自 H0 冻结的 math-golden.json / 口径冻结.md 的独立复算常数（本文件不读取产品内核输出当 oracle）；
// - 性质/对称/相切/三组数值量测/自交/点序均用本文件内的独立几何计算核对；
// - 合法域内不可达的防御分支（内齿尖齿/薄齿）先做合法域漏斗扫描证明，再用内核导出的纯判定表做合成注入覆盖；
// - 本脚本只验证纯几何层，不代表 H2 出图/TABLE/记录/重画/H3 读取交付或 H5 真机验收。

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { performance } from 'node:perf_hooks'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  validateInternalGear,
  internalGearGeometry,
  internalGearOutline,
  checkInternalGenerationInterference,
  classifyInternalGearToothTip,
  INTERNAL_GEAR_KERNEL_LIMITS,
  GENERATION_INTERFERENCE_CODES,
} from '../parts/internal-gear.js'
import {
  validateRack,
  rackGeometry,
  rackOutline,
  RACK_KERNEL_LIMITS,
} from '../parts/rack.js'
import { validateGear, gearOutline } from '../parts/involute.js'
import { gearParamsHash } from '../parts/gear-record.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '..')

const failures = []
let passed = 0
const perfRows = []

function test(name, body) {
  try {
    body()
    passed += 1
    console.log(`ok - ${name}`)
  } catch (error) {
    failures.push({ name, error })
    console.log(`not ok - ${name}\n    ${String(error && error.message ? error.message : error).split('\n')[0]}`)
  }
}

// --------------------------------------------------------------------------- 通用断言 / 独立工具

const DEG = Math.PI / 180
const RAD = 180 / Math.PI
const TAU = Math.PI * 2
const inv = (a) => Math.tan(a) - a

function assertClose(actual, expected, tolerance, label = '数值') {
  assert.ok(typeof actual === 'number' && Number.isFinite(actual), `${label}: 不是有限数值（${String(actual)}）`)
  assert.ok(
    Math.abs(actual - expected) <= tolerance,
    `${label}: 期望 ${expected} ± ${tolerance}，实际 ${actual}（差 ${actual - expected}）`,
  )
}

function expectInvalid(fn, reason, label = '') {
  let caught = null
  try {
    fn()
  } catch (error) {
    caught = error
  }
  assert.ok(caught, `${label || '调用'}：应该抛出 [INVALID_ARGUMENT] ${reason}，但没有抛错`)
  assert.ok(caught instanceof Error, `${label}: 错误必须是 Error 实例`)
  assert.equal(caught.code, 'INVALID_ARGUMENT', `${label}: error.code 应为 INVALID_ARGUMENT`)
  assert.equal(caught.reason, reason, `${label}: error.reason 应为 ${reason}，实际 ${caught.reason}（${caught.message}）`)
  assert.ok(caught.message.startsWith(`[INVALID_ARGUMENT] ${reason}: `), `${label}: 错误文案前缀不符：${caught.message}`)
  return caught
}

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const key of Object.keys(value)) deepFreeze(value[key])
  }
  return value
}

function wrapPi(angle) {
  let a = angle
  while (a > Math.PI) a -= TAU
  while (a <= -Math.PI) a += TAU
  return a
}

function signedArea(points) {
  let sum = 0
  for (let i = 0; i < points.length - 1; i += 1) sum += points[i][0] * points[i + 1][1] - points[i + 1][0] * points[i][1]
  return sum / 2
}

// 独立的自交判定（不调用产品模块；O(n²) 相邻段跳过、首尾段视为相邻）。
function independentSelfIntersects(points) {
  const n = points.length
  const segs = n - 1
  let scale = 0
  for (const [x, y] of points) scale = Math.max(scale, Math.abs(x), Math.abs(y))
  const orient = (a, b, c) => (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0])
  const onSeg = (a, b, p, len) => {
    const eps = 1e-12 * len + 1e-13 * scale
    return p[0] >= Math.min(a[0], b[0]) - eps && p[0] <= Math.max(a[0], b[0]) + eps
      && p[1] >= Math.min(a[1], b[1]) - eps && p[1] <= Math.max(a[1], b[1]) + eps
  }
  for (let i = 0; i < segs - 1; i += 1) {
    const a = points[i]
    const b = points[i + 1]
    for (let j = i + 2; j < segs; j += 1) {
      if (i === 0 && j === segs - 1) continue
      const c = points[j]
      const d = points[j + 1]
      if (Math.max(a[0], b[0]) < Math.min(c[0], d[0]) - 1e-12 * (1 + scale)) continue
      if (Math.max(c[0], d[0]) < Math.min(a[0], b[0]) - 1e-12 * (1 + scale)) continue
      if (Math.max(a[1], b[1]) < Math.min(c[1], d[1]) - 1e-12 * (1 + scale)) continue
      if (Math.max(c[1], d[1]) < Math.min(a[1], b[1]) - 1e-12 * (1 + scale)) continue
      const o1 = orient(a, b, c)
      const o2 = orient(a, b, d)
      const o3 = orient(c, d, a)
      const o4 = orient(c, d, b)
      const lenAB = Math.hypot(b[0] - a[0], b[1] - a[1])
      const lenCD = Math.hypot(d[0] - c[0], d[1] - c[1])
      const tolAB = 1e-12 * lenAB * (Math.hypot(c[0] - a[0], c[1] - a[1]) + Math.hypot(d[0] - a[0], d[1] - a[1]))
      const tolCD = 1e-12 * lenCD * (Math.hypot(a[0] - c[0], a[1] - c[1]) + Math.hypot(b[0] - c[0], b[1] - c[1]))
      if ((o1 > tolAB && o2 < -tolAB || o1 < -tolAB && o2 > tolAB) && (o3 > tolCD && o4 < -tolCD || o3 < -tolCD && o4 > tolCD)) return true
      if (Math.abs(o1) <= tolAB && onSeg(a, b, c, lenAB)) return true
      if (Math.abs(o2) <= tolAB && onSeg(a, b, d, lenAB)) return true
      if (Math.abs(o3) <= tolCD && onSeg(c, d, a, lenCD)) return true
      if (Math.abs(o4) <= tolCD && onSeg(c, d, b, lenCD)) return true
    }
  }
  return false
}

function assertClosedSimple(points, label) {
  assert.ok(Array.isArray(points), `${label}: 应返回点列数组`)
  assert.ok(points.length >= 4, `${label}: 点数不足以构成闭合轮廓`)
  assert.ok(points.length <= 4000, `${label}: 含尾点超过 4000（${points.length}）`)
  const n = points.length
  assert.deepEqual(points[0], points[n - 1], `${label}: 首尾必须严格相同`)
  for (let i = 0; i < n; i += 1) {
    const p = points[i]
    assert.ok(Array.isArray(p) && p.length === 2 && Number.isFinite(p[0]) && Number.isFinite(p[1]), `${label}: 第 ${i} 点非有限`)
    assert.ok(!Object.is(p[0], -0) && !Object.is(p[1], -0), `${label}: 第 ${i} 点出现 -0`)
    if (i < n - 1) {
      const dx = points[i + 1][0] - p[0]
      const dy = points[i + 1][1] - p[1]
      assert.ok(dx !== 0 || dy !== 0, `${label}: 第 ${i}→${i + 1} 段为零长度`)
    }
  }
  // 几何按最大坐标归一化后再判面积/自交，避免极小/极大模数下面积与叉积上溢/下溢；
  // 正常尺度下归一化面积与真实面积只差浮点舍入。
  let scale = 0
  for (const [x, y] of points) scale = Math.max(scale, Math.abs(x), Math.abs(y))
  assert.ok(scale > 0 && Number.isFinite(scale), `${label}: 坐标尺度非法`)
  const normalized = points.map(([x, y]) => [x / scale, y / scale])
  const normArea = signedArea(normalized)
  assert.ok(normArea > 0, `${label}: 有向面积应为正（CCW），实际归一化面积 ${normArea}`)
  assert.equal(independentSelfIntersects(normalized), false, `${label}: 独立自交判定发现自交/相触/重叠`)
  return { area: normArea * scale * scale, normalizedArea: normArea, n }
}

function pointToPolylineDistance(p, points) {
  let best = Infinity
  for (let i = 0; i < points.length - 1; i += 1) {
    const a = points[i]
    const b = points[i + 1]
    const abx = b[0] - a[0]
    const aby = b[1] - a[1]
    const len2 = abx * abx + aby * aby
    let t = len2 > 0 ? ((p[0] - a[0]) * abx + (p[1] - a[1]) * aby) / len2 : 0
    t = Math.max(0, Math.min(1, t))
    const d = Math.hypot(p[0] - (a[0] + t * abx), p[1] - (a[1] + t * aby))
    if (d < best) best = d
  }
  return best
}

function hausdorffDistance(a, b) {
  let max = 0
  for (const p of a) max = Math.max(max, pointToPolylineDistance(p, b))
  for (const p of b) max = Math.max(max, pointToPolylineDistance(p, a))
  return max
}

function horizontalCrossings(points, y0) {
  const xs = []
  for (let i = 0; i < points.length - 1; i += 1) {
    const [x1, y1] = points[i]
    const [x2, y2] = points[i + 1]
    if ((y1 - y0) * (y2 - y0) < 0) {
      const t = (y0 - y1) / (y2 - y1)
      xs.push(x1 + t * (x2 - x1))
    }
  }
  xs.sort((a, b) => a - b)
  return xs
}

function circleCrossingAngles(points, radius) {
  const out = []
  for (let i = 0; i < points.length - 1; i += 1) {
    const [x1, y1] = points[i]
    const [x2, y2] = points[i + 1]
    const dx = x2 - x1
    const dy = y2 - y1
    const a = dx * dx + dy * dy
    const b = 2 * (x1 * dx + y1 * dy)
    const c = x1 * x1 + y1 * y1 - radius * radius
    const disc = b * b - 4 * a * c
    if (disc < 0) continue
    const sq = Math.sqrt(disc)
    for (const t of [(-b - sq) / (2 * a), (-b + sq) / (2 * a)]) {
      if (t > 0 && t < 1) out.push(Math.atan2(y1 + t * dy, x1 + t * dx))
    }
  }
  out.sort((m, n) => m - n)
  return out
}

function circumcircle(p1, p2, p3) {
  const [ax, ay] = p1
  const [bx, by] = p2
  const [cx, cy] = p3
  const d = 2 * (ax * (by - cy) + bx * (cy - ay) + cx * (ay - by))
  assert.ok(Math.abs(d) > 1e-15, '三点不共线（外接圆）')
  const a2 = ax * ax + ay * ay
  const b2 = bx * bx + by * by
  const c2 = cx * cx + cy * cy
  const ux = (a2 * (by - cy) + b2 * (cy - ay) + c2 * (ay - by)) / d
  const uy = (a2 * (cx - bx) + b2 * (ax - cx) + c2 * (bx - ax)) / d
  return { cx: ux, cy: uy, r: Math.hypot(ax - ux, ay - uy) }
}

// --------------------------------------------------------------------------- 独立参照公式（不由产品内核代算）

function oracleInternal(m, z, alphaDeg, x) {
  const alpha = alphaDeg * DEG
  const d = m * z
  const db = d * Math.cos(alpha)
  const rb = db / 2
  const da = m * (z - 2 + 2 * x)
  const df = m * (z + 2.5 + 2 * x)
  const ra = da / 2
  const rf = df / 2
  const ha = (d - da) / 2
  const hf = (df - d) / 2
  const psi = (Math.PI / 2 + 2 * x * Math.tan(alpha)) / z
  const s = m * (Math.PI / 2 - 2 * x * Math.tan(alpha))
  const e = m * (Math.PI / 2 + 2 * x * Math.tan(alpha))
  const gammaAt = (r) => psi + inv(alpha) - inv(Math.acos(rb / r))
  const alphaTip = Math.acos(rb / ra)
  const alphaRoot = Math.acos(rb / rf)
  const gammaTip = gammaAt(ra)
  const gammaRoot = gammaAt(rf)
  const halfTip = Math.PI / z - gammaTip
  return {
    alpha, d, db, rb, da, df, ra, rf, ha, hf, psi, s, e, gammaAt, gammaTip, gammaRoot, alphaTip, alphaRoot, halfTip, sa: 2 * ra * halfTip,
  }
}

function oracleInternalFillet(m, z, alphaDeg, x, rho = 0.38 * m) {
  const g = oracleInternal(m, z, alphaDeg, x)
  const w = g.rf - rho
  if (!(w > g.rb)) return { feasible: false, reason: 'rf-rho<=rb' }
  const sigma = Math.sqrt(w * w - g.rb * g.rb)
  const u0 = rho + sigma
  const r0 = Math.hypot(g.rb, u0)
  const alpha0 = Math.atan2(u0, g.rb)
  const phi0 = g.psi + inv(g.alpha) - inv(alpha0)
  const er = [Math.cos(phi0), Math.sin(phi0)]
  const et = [-er[1], er[0]]
  const n = [Math.sin(alpha0) * er[0] + Math.cos(alpha0) * et[0], Math.sin(alpha0) * er[1] + Math.cos(alpha0) * et[1]]
  const P0 = [r0 * er[0], r0 * er[1]]
  const C = [P0[0] - rho * n[0], P0[1] - rho * n[1]]
  const thetaC = Math.atan2(C[1], C[0])
  const cNorm = Math.hypot(C[0], C[1])
  const T = [g.rf * C[0] / cNorm, g.rf * C[1] / cNorm]
  const betaMax = phi0 + Math.PI / 2 - alpha0
  const feasible = thetaC > 0 && thetaC < g.gammaRoot && r0 > g.ra && r0 < g.rf && phi0 > 0
  return {
    feasible, rho, sigma, u0, r0, alpha0, phi0, thetaC, betaMax, C, T, P0, n, cNorm, targetCenterRadius: w,
  }
}

function oracleRack(m, N, alphaDeg, rhoFactor = 0.38) {
  const alpha = alphaDeg * DEG
  const p = Math.PI * m
  const W = N * p
  const ha = m
  const hf = 1.25 * m
  const rho = rhoFactor * m
  const backHeight = m
  const H = ha + hf + backHeight
  const yBottom = -(hf + backHeight)
  const yRoot = -hf
  const s = p / 2
  const e = p / 2
  const uTip0 = s / 2 - ha * Math.tan(alpha)
  const delta = rho * (1 - Math.sin(alpha)) / Math.cos(alpha)
  const uFlat = uTip0 - delta
  const sa = 2 * uFlat
  const uRoot = s / 2 + hf * Math.tan(alpha)
  return {
    alpha, p, W, ha, hf, rho, backHeight, H, yBottom, yRoot, s, e, uTip0, delta, uFlat, sa, uRoot,
    centerR: [uFlat, ha - rho], centerL: [-uFlat, ha - rho],
    topR: [uFlat, ha], topL: [-uFlat, ha],
    flankR: [uTip0 + delta * Math.sin(alpha), ha - delta * Math.cos(alpha)],
    flankL: [-(uTip0 + delta * Math.sin(alpha)), ha - delta * Math.cos(alpha)],
    toothCenter: (i) => (i + 0.5) * p - W / 2,
  }
}

function oracleInverseInvolute(y) {
  if (!(y > 0)) return null
  let lo = 0
  let hi = Math.PI / 2 - 1e-15
  if (inv(hi) < y) return null
  for (let i = 0; i < 100; i += 1) {
    const mid = (lo + hi) / 2
    if (inv(mid) < y) lo = mid
    else hi = mid
  }
  return (lo + hi) / 2
}

function oracleGeneration(m, z, alphaDeg, x, cutterTeeth = 20, cutterProfileShift = 0) {
  const alpha = alphaDeg * DEG
  const invWork = inv(alpha) + 2 * Math.tan(alpha) * (x - cutterProfileShift) / (z - cutterTeeth)
  const aw = oracleInverseInvolute(invWork)
  if (aw === null) return { status: 'unknown', margin: null }
  const da = m * (z - 2 + 2 * x)
  const db = m * z * Math.cos(alpha)
  if (!(da > db)) return { status: 'unknown', margin: null }
  const aa = Math.acos(db / da)
  const margin = cutterTeeth / z - (1 - Math.tan(aa) / Math.tan(aw))
  if (!Number.isFinite(margin)) return { status: 'unknown', margin: null }
  const tau = 1e-6
  return { status: margin > tau ? 'clear' : margin < -tau ? 'hit' : 'critical', margin, alphaWorkingDeg: aw * RAD, alphaTipDeg: aa * RAD }
}

// --------------------------------------------------------------------------- 静态/纯度（GEN-50-006 / H1.1）

test('GEN-50-006 static: internal-gear.js / rack.js are zero-import pure ESM (no CAD/IO/host/involute/process dependency)', () => {
  const stripComments = (text) => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1')
  for (const rel of ['parts/internal-gear.js', 'parts/rack.js']) {
    const source = readFileSync(path.join(ROOT, rel), 'utf8')
    assert.ok(!/^\s*import\s/m.test(source), `${rel}: 不应有任何 import（零依赖纯函数模块）`)
    const code = stripComments(source)
    assert.ok(!/\brequire\s*\(/.test(code), `${rel}: 不应使用 require`)
    assert.ok(!/node:fs|node:child_process|node:os|node:path|ActiveXObject|winax|\bworker\b|\bAutoCAD\b|\bLISP\b/i.test(code), `${rel}: 代码中不应出现 CAD/IO/宿主依赖标识`)
    assert.ok(!/parts\/involute|parts\/process|parts\/gear-record|parts\/gear\.js/.test(code), `${rel}: 不应引用外齿内核/工艺/记录模块`)
  }
})

test('GEN-50-006 static: internal kernel never uses external undercut/xMin or gearOutline; rack never calls involute/gearOutline for flanks', () => {
  const stripComments = (text) => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1')
  const internal = stripComments(readFileSync(path.join(ROOT, 'parts/internal-gear.js'), 'utf8'))
  assert.ok(!/\bxMin\b|\bUNDERCUT_RISK\b|\bxMechanical\b/.test(internal), 'internal-gear.js 代码中不得出现外齿 xMin/UNDERCUT_RISK/xMechanical')
  assert.ok(!/\bvalidateGear\s*\(|\bgearOutline\s*\(|\bvalidateGearParams\b/.test(internal), 'internal-gear.js 不得调用外齿 validateGear/gearOutline/validateGearParams')
  const rack = stripComments(readFileSync(path.join(ROOT, 'parts/rack.js'), 'utf8'))
  assert.ok(!/\bgearOutline\s*\(|\bvalidateGear\s*\(|\bvalidateGearParams\b/.test(rack), 'rack.js 不得调用外齿内核')
  assert.ok(!/\binv\s*\(|\binvolute\b|\bflankPoints\b/i.test(rack), 'rack.js 不得使用渐开线函数 inv()/involute/flankPoints 生成齿侧')
  const index = readFileSync(path.join(ROOT, 'index.js'), 'utf8')
  // 定向读侧边界（不检查 index.js 顶部写侧 import，避免 H2 正常接入写路径时误失败）：
  // 从 deliverGearNativeFieldLabel 起的 gear 读取/交付证据区不得引用新写侧内核或其函数。
  const readSideStart = index.indexOf('function deliverGearNativeFieldLabel')
  assert.ok(readSideStart > 0, '应能在 index.js 定位 gear 读取侧证据区')
  const readSide = stripComments(index.slice(readSideStart))
  assert.ok(!/internal-gear|parts\/rack|validateInternalGear|validateRack|checkInternalGenerationInterference|internalGearOutline|rackOutline|classifyInternalGearToothTip/.test(readSide), 'gear 读取侧证据区不得引用/import 新写侧内核或调用其函数')
})

// --------------------------------------------------------------------------- 内齿轮基本几何（GEOM-50-001 / 003）

test('GEOM-50-001 internal golden m=3 z=40 α=20° x=0: d=120 da=114 df=127.5 db/s/e/sa/γ/α within 1e-6 (frozen + independent oracle)', () => {
  const g = validateInternalGear({ module: 3, teeth: 40, pressureAngle: 20, profileShift: 0 })
  const o = oracleInternal(3, 40, 20, 0)
  assert.equal(g.type, 'internalGear')
  assert.equal(g.mode, 'profile')
  assert.equal(g.rootStyle, 'fillet')
  assert.equal(g.rootStyleRequested, 'fillet')
  assert.equal(g.degradedFromTrochoid, false)
  assert.equal(g.feasible, true)
  assert.equal(g.profileFeasible, true)
  assert.equal(g.accuracyGrade, null)
  // 冻结黄金（误差 ≤1e-6；实际独立复算到 ~1e-14）
  assertClose(g.d, 120, 1e-6, 'd')
  assertClose(g.da, 114, 1e-6, 'da')
  assertClose(g.df, 127.5, 1e-6, 'df')
  assertClose(g.db, 112.7631144943, 1e-6, 'db')
  assertClose(g.rb, 56.381557247154504, 1e-9, 'rb')
  assertClose(g.ra, 57, 1e-12, 'ra')
  assertClose(g.rf, 63.75, 1e-12, 'rf')
  assertClose(g.s, 4.7123889804, 1e-6, 's')
  assertClose(g.e, 4.7123889804, 1e-6, 'e')
  assertClose(g.sa, 2.9005379157, 1e-6, 'sa')
  assertClose(g.gammaTipDeg, 3.042205431, 1e-6, 'gammaTipDeg')
  assertClose(g.gammaRootDeg, 0.689703779, 1e-6, 'gammaRootDeg')
  assertClose(g.alphaTipDeg, 8.447795811, 1e-6, 'alphaTipDeg')
  assertClose(g.alphaRootDeg, 27.820188746, 1e-6, 'alphaRootDeg')
  assertClose(g.psiDeg, 2.25, 1e-9, 'psiDeg')
  assertClose(g.halfToothAngleTipDeg, 1.4577945692, 1e-6, 'halfToothAngleTipDeg')
  assertClose(g.ha, 3, 1e-12, 'ha=(d−da)/2=m(1−x)')
  assertClose(g.hf, 3.75, 1e-12, 'hf=(df−d)/2=m(1.25+x)')
  // 独立 oracle 逐项
  for (const key of ['d', 'db', 'rb', 'da', 'df', 'ra', 'rf', 'ha', 'hf', 'psi', 's', 'e', 'sa']) {
    assertClose(g[key], o[key], 1e-9, `oracle ${key}`)
  }
  assertClose(g.gammaTipRad, o.gammaTip, 1e-9, 'oracle gammaTip')
  assertClose(g.gammaRootRad, o.gammaRoot, 1e-9, 'oracle gammaRoot')
  assertClose(g.alphaTipRad, o.alphaTip, 1e-9, 'oracle alphaTip')
  assertClose(g.alphaRootRad, o.alphaRoot, 1e-9, 'oracle alphaRoot')
  assertClose(g.halfToothAngleTipRad, o.halfTip, 1e-9, 'oracle halfTip')
  assert.ok(g.da < g.d && g.d < g.df, '内齿外根内顶：da < d < df')
  assert.ok(g.ra < g.r && g.r < g.rf, 'ra < r < rf')
})

test('GEOM-50-001 internal golden: no xMin/UNDERCUT_RISK output; generationInterference hit + referenceCutter 20/0; warning non-blocking', () => {
  const g = validateInternalGear({ module: 3, teeth: 40, pressureAngle: 20, profileShift: 0 })
  assert.equal('xMin' in g, false, 'internalGear 不得输出 xMin')
  assert.equal('xMechanical' in g, false)
  assert.ok(!g.warningCodes.includes('UNDERCUT_RISK'))
  assert.deepEqual(g.referenceCutter, { teeth: 20, profileShift: 0 })
  assert.equal(g.generationInterference.model, 'fixed-standard-pinion-cutter-involute-v1')
  assert.equal(g.generationInterference.scope, 'involute-interference')
  assert.equal(g.generationInterference.status, 'hit')
  assert.equal(g.generationInterference.cutterTeeth, 20)
  assert.equal(g.generationInterference.cutterProfileShift, 0)
  assert.equal(g.generationInterference.tau, 1e-6)
  assert.deepEqual(g.warningCodes, ['GENERATION_INTERFERENCE'])
  assert.equal(g.warnings.length, 1)
  assert.equal(g.warnings[0].code, 'GENERATION_INTERFERENCE')
  assert.ok(g.warnings[0].detail.includes('margin='))
  assert.ok(g.profileFeasible && g.vertexCount === 1041, '告警不阻断：仍可构建 1041 点 fillet 真齿槽侧')
})

test('GEOM-50-001/003 defaults & aliases: validateInternalGear({}) uses m2 z40 α20 x0 P8 profile/fillet; internalGearGeometry identical; -0 canonicalized', () => {
  const g = validateInternalGear({})
  assert.equal(g.module, 2)
  assert.equal(g.teeth, 40)
  assert.equal(g.pressureAngle, 20)
  assert.equal(g.profileShift, 0)
  assert.equal(g.pointsPerFlank, 8)
  assert.equal(g.mode, 'profile')
  assert.equal(g.rootStyle, 'fillet')
  assert.equal(g.d, 80)
  assert.equal(g.da, 76)
  assert.equal(g.df, 85)
  assert.equal(g.vertexCount, 1041)
  assert.deepEqual(internalGearGeometry({ module: 2, teeth: 40, pressureAngle: 20, profileShift: 0 }), g)
  const z = validateInternalGear({ module: 2, teeth: 40, profileShift: -0 })
  assert.ok(Object.is(z.profileShift, 0))
  assert.ok(!Object.is(z.profileShift, -0))
})

test('GEOM-50-003 positive shift x=+0.3 (m2 z50 α20): s decreases to 2.7048283725, e increases to 3.5783569347, da=97.2 df=106.2 d=100', () => {
  const g = validateInternalGear({ module: 2, teeth: 50, pressureAngle: 20, profileShift: 0.3 }, { mode: 'profile', rootStyle: 'none' })
  const o = oracleInternal(2, 50, 20, 0.3)
  assert.equal(g.profileFeasible, true)
  assert.equal(g.mode, 'profile')
  assert.equal(g.rootStyle, 'none')
  assert.equal(g.warningCodes.includes('TOOTH_TIP_THIN'), false)
  assert.equal(g.generationInterference.status, 'clear')
  assert.equal(g.vertexCount, 1 + 50 * (2 * 8 + 4))
  assertClose(g.d, 100, 1e-12, 'd')
  assertClose(g.da, 97.2, 1e-12, 'da')
  assertClose(g.df, 106.2, 1e-12, 'df')
  assertClose(g.s, 2.70482837247035, 1e-6, 's(+0.3)')
  assertClose(g.e, 3.578356934709236, 1e-6, 'e(+0.3)')
  assertClose(g.s, o.s, 1e-9, 'oracle s')
  assertClose(g.e, o.e, 1e-9, 'oracle e')
  assert.ok(g.s < g.e, '正变位使内齿分度圆齿厚减薄、槽宽增宽')
  assertClose(g.s + g.e, Math.PI * 2, 1e-12, 's+e=πm')
  assert.ok(g.sa > 0 && Number.isFinite(g.sa), 'sa 有限且为正')
})

test('GEOM-50-003 negative shift x=-0.3 (m2 z50 α20): s/e swapped, da=94.8 df=103.8, d=100', () => {
  const g = validateInternalGear({ module: 2, teeth: 50, pressureAngle: 20, profileShift: -0.3 }, { mode: 'profile', rootStyle: 'none' })
  const o = oracleInternal(2, 50, 20, -0.3)
  assert.equal(g.profileFeasible, true)
  assertClose(g.d, 100, 1e-12, 'd')
  assertClose(g.da, 94.8, 1e-12, 'da')
  assertClose(g.df, 103.8, 1e-12, 'df')
  assertClose(g.s, 3.578356934709236, 1e-6, 's(−0.3)')
  assertClose(g.e, 2.70482837247035, 1e-6, 'e(−0.3)')
  assertClose(g.s, o.s, 1e-9, 'oracle s')
  assertClose(g.e, o.e, 1e-9, 'oracle e')
  assert.ok(g.s > g.e, '负变位使内齿分度圆齿厚增厚、槽宽变窄')
})

test('GEOM-50-003 independent discrete pitch-circle measurement (P=16, chord-circle intersections) matches s/e for +0.3 and −0.3', () => {
  for (const x of [0.3, -0.3]) {
    const params = { module: 2, teeth: 50, pressureAngle: 20, profileShift: x, pointsPerFlank: 16 }
    const ctx = { mode: 'profile', rootStyle: 'none' }
    const g = validateInternalGear(params, ctx)
    const o = oracleInternal(2, 50, 20, x)
    const pts = internalGearOutline(params, ctx)
    const angles = circleCrossingAngles(pts, g.d / 2)
    assert.equal(angles.length, 100, '分度圆与齿槽侧轮廓应有 2z=100 个交点')
    const r = g.d / 2
    const gaps = []
    for (let i = 0; i < angles.length; i += 1) {
      const a = angles[i]
      const b = i + 1 < angles.length ? angles[i + 1] : angles[0] + TAU
      gaps.push(r * (b - a))
    }
    const toothArcs = gaps.filter((_, i) => i % 2 === 0) // right_k → left_{k+1} = 齿厚弧
    const slotArcs = gaps.filter((_, i) => i % 2 === 1) // left_{k+1} → right_{k+1} = 槽宽弧
    assert.equal(toothArcs.length, 50)
    assert.equal(slotArcs.length, 50)
    const mean = (arr) => arr.reduce((a, b) => a + b, 0) / arr.length
    // 离散量测：用弦与分度圆交点近似连续弧长；P=16 弦高误差约 1e-3 mm 量级，容差 1e-2 mm。
    assertClose(mean(toothArcs), g.s, 1e-2, `离散分度圆齿厚弧长 x=${x}`)
    assertClose(mean(slotArcs), g.e, 1e-2, `离散分度圆槽宽弧长 x=${x}`)
    assertClose(mean(toothArcs), o.s, 1e-2, `oracle 齿厚 x=${x}`)
    assertClose(mean(slotArcs), o.e, 1e-2, `oracle 槽宽 x=${x}`)
    for (const v of toothArcs) assertClose(v, mean(toothArcs), 0.02, 'z 条齿厚弧离散量测一致')
    for (const v of slotArcs) assertClose(v, mean(slotArcs), 0.02, 'z 条槽宽弧离散量测一致')
    if (x > 0) assert.ok(mean(toothArcs) < mean(slotArcs), '正变位实测齿厚<槽宽')
    else assert.ok(mean(toothArcs) > mean(slotArcs), '负变位实测齿厚>槽宽')
  }
})

// --------------------------------------------------------------------------- 内齿轮 none 齿槽侧闭合轮廓（GEOM-50-002）

function internalOutlineUniquified(points) {
  const n = points.length
  assert.deepEqual(points[0], points[n - 1])
  return points.slice(0, n - 1)
}

function assertRotationalAndMirrorSymmetry(unique, z, tol, label) {
  const perSlot = unique.length / z
  assert.ok(Number.isInteger(perSlot), `${label}: 顶点数应被 z 整除`)
  const step = TAU / z
  const c = Math.cos(step)
  const s = Math.sin(step)
  for (let k = 0; k < z; k += 1) {
    for (let i = 0; i < perSlot; i += 1) {
      const a = unique[k * perSlot + i]
      const b = unique[((k + 1) % z) * perSlot + i]
      const rx = a[0] * c - a[1] * s
      const ry = a[0] * s + a[1] * c
      assert.ok(Math.hypot(rx - b[0], ry - b[1]) <= tol, `${label}: 第 ${k} 槽第 ${i} 点旋转 2π/z 后不重合（差 ${Math.hypot(rx - b[0], ry - b[1])}）`)
    }
  }
  // 关于 x 轴（槽 0 中心线）镜像对称：集合封闭
  for (let i = 0; i < unique.length; i += 1) {
    const [x, y] = unique[i]
    let best = Infinity
    for (let j = 0; j < unique.length; j += 1) {
      const d = Math.hypot(unique[j][0] - x, unique[j][1] + y)
      if (d < best) best = d
    }
    assert.ok(best <= tol, `${label}: 第 ${i} 点 (${x},${y}) 关于 x 轴镜像后无对应顶点（最近 ${best}）`)
  }
  // 顶点质心 = 理论圆心（0,0）
  let cx = 0
  let cy = 0
  for (const [x, y] of unique) {
    cx += x
    cy += y
  }
  cx /= unique.length
  cy /= unique.length
  assert.ok(Math.hypot(cx, cy) <= tol, `${label}: 顶点质心 (${cx},${cy}) 应回到圆心，容差 ${tol}`)
  return { perSlot, centroid: [cx, cy] }
}

test('GEOM-50-002 none golden outline m3 z40 α20 x0 P8: single closed CCW simple, V=801, first===last, no zero-length, radii∈[ra,rf], centroid=center', () => {
  const params = { module: 3, teeth: 40, pressureAngle: 20, profileShift: 0 }
  const ctx = { mode: 'profile', rootStyle: 'none' }
  const g = validateInternalGear(params, ctx)
  const o = oracleInternal(3, 40, 20, 0)
  const pts = internalGearOutline(params, ctx)
  assert.equal(pts.length, 801)
  assert.equal(g.vertexCount, 801)
  const { area } = assertClosedSimple(pts, 'internal none z40 P8')
  assert.ok(area > Math.PI * o.rf * o.rf * 0.8, '有向面积应接近外根圆面积（材料/中心区域为有限面）')
  const tolR = 1e-9 * Math.max(1, o.rf)
  let rmin = Infinity
  let rmax = -Infinity
  for (const [x, y] of pts) {
    const r = Math.hypot(x, y)
    rmin = Math.min(rmin, r)
    rmax = Math.max(rmax, r)
    assert.ok(r >= o.ra - tolR && r <= o.rf + tolR, `顶点半径 ${r} 超出 [ra=${o.ra}, rf=${o.rf}]`)
  }
  assert.ok(Math.abs(rmin - o.ra) <= tolR, '最小半径应等于里侧齿顶圆 ra')
  assert.ok(Math.abs(rmax - o.rf) <= tolR, '最大半径应等于外侧齿根圆 rf')
  assert.equal(g.ra, o.ra)
  assert.equal(g.rf, o.rf)
  const unique = internalOutlineUniquified(pts)
  const sym = assertRotationalAndMirrorSymmetry(unique, 40, 1e-9 * Math.max(1, o.rf), 'internal none z40')
  assert.equal(sym.perSlot, 20)
  assert.equal(unique.length, 800)
  // 起点冻结：槽 0 左根点 (rf, −γr)
  assertClose(pts[0][0], o.rf * Math.cos(-o.gammaRoot), 1e-12, '起点 x=(rf,−γr)')
  assertClose(pts[0][1], o.rf * Math.sin(-o.gammaRoot), 1e-12, '起点 y=(rf,−γr)')
})

test('GEOM-50-002 none outline point order & side attribution: 4z root points at rf, 4z tip points at ra with 1/3·2/3 arc interiors, all side vertices on θk±γ(r)', () => {
  const params = { module: 3, teeth: 40, pressureAngle: 20, profileShift: 0 }
  const ctx = { mode: 'profile', rootStyle: 'none' }
  const o = oracleInternal(3, 40, 20, 0)
  const pts = internalOutlineUniquified(internalGearOutline(params, ctx))
  const z = 40
  const step = TAU / z
  const tolR = 1e-7 * Math.max(1, o.rf)
  const angTol = 1e-9
  let rootCount = 0
  let tipCount = 0
  let flankCount = 0
  for (const [x, y] of pts) {
    const r = Math.hypot(x, y)
    const angle = Math.atan2(y, x)
    if (Math.abs(r - o.rf) <= tolR) {
      // 根弧点：局部角 ∈ {−γr, −γr/3, +γr/3, +γr}（最近槽中心）
      const k = Math.round(angle / step)
      const local = wrapPi(angle - k * step)
      const expected = [-o.gammaRoot, -o.gammaRoot / 3, o.gammaRoot / 3, o.gammaRoot]
      assert.ok(expected.some((a) => Math.abs(local - a) <= angTol), `根弧点局部角 ${local} 不在冻结的 1/3、2/3 内点/端点集合`)
      rootCount += 1
    } else if (Math.abs(r - o.ra) <= tolR) {
      // 顶弧点：相对最近齿中心角（θk+π/z）偏移 ∈ {−halfTip, −halfTip/3, +halfTip/3, +halfTip}
      const toothIndex = Math.round((angle - Math.PI / z) / step)
      const toothCenter = toothIndex * step + Math.PI / z
      const local = wrapPi(angle - toothCenter)
      const expected = [-o.halfTip, -o.halfTip / 3, o.halfTip / 3, o.halfTip]
      assert.ok(expected.some((a) => Math.abs(local - a) <= angTol), `顶弧点相对齿中心角 ${local} 不在冻结的 1/3、2/3 内点/端点集合`)
      tipCount += 1
    } else {
      assert.ok(r > o.ra + tolR && r < o.rf - tolR, `顶点半径 ${r} 落在内外径或中间带外`)
      const gamma = o.gammaAt(r)
      const k = Math.round(angle / step)
      let matched = false
      for (const kk of [k - 1, k, k + 1]) {
        const center = kk * step
        if (Math.abs(wrapPi(angle - (center + gamma))) <= angTol || Math.abs(wrapPi(angle - (center - gamma))) <= angTol) matched = true
      }
      assert.ok(matched, `侧壁顶点 (r=${r}, θ=${angle}) 不在任一槽的 θk±γ(r) 渐开线上（半径 ${r} 属齿槽侧齿廓）`)
      flankCount += 1
    }
  }
  assert.equal(rootCount, 4 * z, '根弧顶点数 = 4z（左右根点 + 每槽 2 个 1/3、2/3 内点）')
  assert.equal(tipCount, 4 * z, '顶弧顶点数 = 4z（C/D + 每顶弧 2 个 1/3、2/3 内点）')
  // 每槽 2P+4=20 点：根弧 4 + 顶弧 4 + 纯侧壁内点 2(P−2)=12；侧壁端点 B/C/D/A 已计入各自圆弧。
  assert.equal(flankCount, 2 * (8 - 2) * z, '严格位于 [ra,rf] 开区间的侧壁顶点 = 2(P−2)z = 480')
})

test('GEOM-50-002 none outline is star-shaped in slot/tooth axes: ray θ=0 hits outer root rf, ray θ=π/z hits inner tip ra (slot/tooth not swapped)', () => {
  const params = { module: 3, teeth: 40, pressureAngle: 20, profileShift: 0 }
  const ctx = { mode: 'profile', rootStyle: 'none' }
  const o = oracleInternal(3, 40, 20, 0)
  const pts = internalGearOutline(params, ctx)
  // 求射线与折线的交点半径（取与射线相交线段的最远交点，即边界上的最大半径；轮廓星形）
  const rayHit = (theta) => {
    const dx = Math.cos(theta)
    const dy = Math.sin(theta)
    let best = -Infinity
    for (let i = 0; i < pts.length - 1; i += 1) {
      const a = pts[i]
      const b = pts[i + 1]
      // a + u(b−a) = t d
      const ex = b[0] - a[0]
      const ey = b[1] - a[1]
      const den = dx * ey - dy * ex
      if (Math.abs(den) < 1e-15) continue
      const t = (a[0] * ey - a[1] * ex) / den // cross(a,e)/cross(d,e)
      const u = (a[0] * dy - a[1] * dx) / den // cross(a,d)/cross(d,e)
      if (t > 0 && u >= -1e-12 && u <= 1 + 1e-12) best = Math.max(best, t)
    }
    return best
  }
  // 槽中心 θ=0：边界在外根圆处（弦近似误差 ≤ rf(1−cos(γr/3)) ≈ 5e-4 mm）
  assertClose(rayHit(0), o.rf, 1e-3, '槽中心线 θ=0 处边界半径≈rf（槽底在外侧）')
  // 齿中心 θ=π/z：边界在里侧齿顶 ra。扫描线交到的是顶弧 1/3 内点间弦：弦高=ra(1−cos(halfTip/3))≈2.05e-3 mm
  assertClose(rayHit(Math.PI / 40), o.ra, o.ra * (1 - Math.cos(o.halfTip / 3)) + 1e-6, '齿中心线 θ=π/z 处边界半径≈ra（齿顶在里侧，含弦高）')
  assert.ok(rayHit(Math.PI / 40) <= o.ra && o.ra - rayHit(Math.PI / 40) < 3e-3, '齿中心射线只差顶弧弦高')
  assert.ok(rayHit(0) > rayHit(Math.PI / 40), '槽中心半径大于齿中心半径：齿顶在里、齿根在外，未把齿与槽画反')
  assert.ok(o.ra < o.rf && o.gammaTip > o.gammaRoot, 'γ(r) 从齿顶到齿根递减')
})

test('GEOM-50-002/004 flank sampling is equal in rolling parameter τ=tanαr=√((r/rb)²−1), P points incl. endpoints (none rf→ra; fillet r0→ra), for every slot', () => {
  // none：z40 x0 P8/P16 与正变位 z50 x0.3 P16
  for (const [m, z, alphaDeg, x, P] of [[3, 40, 20, 0, 8], [3, 40, 20, 0, 16], [2, 50, 20, 0.3, 16], [2, 50, 20, -0.3, 4]]) {
    const params = { module: m, teeth: z, pressureAngle: alphaDeg, profileShift: x, pointsPerFlank: P }
    const ctx = { mode: 'profile', rootStyle: 'none' }
    const g = validateInternalGear(params, ctx)
    const pts = internalGearOutline(params, ctx)
    const o = oracleInternal(m, z, alphaDeg, x)
    const tauStart = Math.sqrt((o.rf / o.rb) ** 2 - 1)
    const tauEnd = Math.sqrt((o.ra / o.rb) ** 2 - 1)
    assert.ok(tauStart > tauEnd && tauEnd > 0, 'τ(root)>τ(tip)>0（内齿渐开线滚参随半径增大）')
    const perSlot = 2 * P + 4
    for (let k = 0; k < z; k += 1) {
      // none 的右壁 P 个采样（含端点）在 S_k 内的下标：3+i（i=0 为 B_k=rf 起点，i=P−1 为 C_k=ra 终点）
      for (let i = 0; i < P; i += 1) {
        const [px, py] = pts[k * perSlot + 3 + i]
        const r = Math.hypot(px, py)
        const tau = Math.sqrt(Math.max(0, (r / o.rb) ** 2 - 1))
        const expected = tauStart + (tauEnd - tauStart) * i / (P - 1)
        assertClose(tau, expected, 1e-9, `none z${z} x${x} P${P} 槽${k} 右壁第${i}点 τ 等参数`)
        const wantR = i === 0 ? o.rf : i === P - 1 ? o.ra : o.rb * Math.sqrt(1 + expected * expected)
        assertClose(r, wantR, 1e-9 * Math.max(1, o.rf), `none 槽${k} 第${i}点半径=rb√(1+τ²)`)
      }
    }
  }
  // fillet：黄金 z40 x0 P8/P16 与正变位 z64 x0.3 P8
  for (const [m, z, alphaDeg, x, P] of [[3, 40, 20, 0, 8], [3, 40, 20, 0, 16], [2, 64, 20, 0.3, 8]]) {
    const params = { module: m, teeth: z, pressureAngle: alphaDeg, profileShift: x, pointsPerFlank: P }
    const ctx = { mode: 'profile', rootStyle: 'fillet' }
    const g = validateInternalGear(params, ctx)
    const pts = internalGearOutline(params, ctx)
    const o = oracleInternal(m, z, alphaDeg, x)
    const f = oracleInternalFillet(m, z, alphaDeg, x, 0.38 * m)
    const tauStart = Math.sqrt((g.rootFillet.r0 / o.rb) ** 2 - 1)
    const tauEnd = Math.sqrt((o.ra / o.rb) ** 2 - 1)
    assertClose(tauStart, Math.tan(f.alpha0), 1e-9, 'fillet 起点 τ0=tanα0')
    const perSlot = 2 * P + 10
    for (let k = 0; k < z; k += 1) {
      // fillet S_k 内：P_R（i=0）在 +9；右壁 i=1..P−1 在 +9+i（最后一点为 C_k=ra）
      for (let i = 0; i < P; i += 1) {
        const [px, py] = pts[k * perSlot + 9 + i]
        const r = Math.hypot(px, py)
        const tau = Math.sqrt(Math.max(0, (r / o.rb) ** 2 - 1))
        const expected = tauStart + (tauEnd - tauStart) * i / (P - 1)
        assertClose(tau, expected, 1e-9, `fillet z${z} x${x} P${P} 槽${k} 右壁第${i}点 τ 等参数`)
        const wantR = i === 0 ? g.rootFillet.r0 : i === P - 1 ? o.ra : o.rb * Math.sqrt(1 + expected * expected)
        assertClose(r, wantR, 1e-9 * Math.max(1, o.rf), `fillet 槽${k} 第${i}点半径=rb√(1+τ²)`)
      }
      // 左壁（下一槽）镜像同参数序列：S_k 末尾下标 2P+9 的回绕点为 i=1 ... 右壁同半径；只核首尾镜像
      const leftTip = pts[k * perSlot + P + 11] // D_{k+1}=(ra, θk+1−γa)
      assertClose(Math.hypot(leftTip[0], leftTip[1]), o.ra, 1e-9 * Math.max(1, o.rf), 'fillet 顶弧终点 D 在 ra')
      const nextStart = pts[((k + 1) % z) * perSlot]
      const wantStart = [g.rootFillet.r0 * Math.cos((k + 1) * TAU / z - g.rootFillet.phi0Rad), g.rootFillet.r0 * Math.sin((k + 1) * TAU / z - g.rootFillet.phi0Rad)]
      assert.ok(Math.hypot(nextStart[0] - wantStart[0], nextStart[1] - wantStart[1]) <= 1e-9 * Math.max(1, o.rf), '下一槽左壁起点=r0、−φ0 镜像')
    }
  }
})

// --------------------------------------------------------------------------- 内齿轮 fillet（GEOM-50-004）

test('GEOM-50-004 golden fillet closed-form cavity branch m3 z40 α20 x0 ρ=1.14: sigma/u0/r0/α0/φ0/θC/C/T/P0 frozen values', () => {
  const g = validateInternalGear({ module: 3, teeth: 40, pressureAngle: 20, profileShift: 0 }, { mode: 'profile', rootStyle: 'fillet' })
  const o = oracleInternalFillet(3, 40, 20, 0, 0.38 * 3)
  const f = g.rootFillet
  assert.ok(f, 'rootFillet 应存在')
  assert.equal(f.branch, 'cavity')
  assert.equal(f.degenerate, false)
  assertClose(f.rho, 1.14, 1e-12, 'rho=0.38m')
  assertClose(f.rho, 1.1400000000000001, 1e-12, 'rho float 0.38*3')
  assertClose(f.sigma, 27.22374152069916, 1e-9, 'sigma')
  assertClose(f.u0, 28.36374152069916, 1e-9, 'u0=ρ+σ')
  assertClose(f.r0, 63.11403830105624, 1e-9, 'r0')
  assertClose(f.alpha0Deg, 26.705492542386708, 1e-9, 'alpha0Deg')
  assertClose(f.phi0Deg, 0.985793601559822, 1e-9, 'phi0Deg')
  assertClose(f.thetaCDeg, 0.05379764113339858, 1e-9, 'thetaCDeg')
  assertClose(f.gammaRootDeg, 0.6897037791290312, 1e-9, 'gammaRootDeg')
  assert.ok(f.thetaCDeg > 0 && f.thetaCDeg < f.gammaRootDeg, '根弧由 γr 缩短为 θC')
  assertClose(f.center[0], 62.609972400902635, 1e-7, 'C.x')
  assertClose(f.center[1], 0.05878739839242231, 1e-9, 'C.y')
  assertClose(f.tangentRoot[0], 63.74997189837955, 1e-7, 'T.x')
  assertClose(f.tangentRoot[1], 0.05985779663818755, 1e-9, 'T.y')
  assertClose(f.tangentFlank[0], 63.10469690071205, 1e-7, 'P0.x')
  assertClose(f.tangentFlank[1], 1.0858451714939779, 1e-9, 'P0.y')
  assertClose(Math.hypot(f.center[0], f.center[1]), 62.61, 1e-9, '|C|=rf−ρ')
  assertClose(f.centerRadius, 62.61, 1e-12, 'centerRadius=rf−ρ')
  // 与独立 oracle 对齐（含理论分支判定）
  assert.equal(o.feasible, true)
  assertClose(f.sigma, o.sigma, 1e-9, 'oracle sigma')
  assertClose(f.r0, o.r0, 1e-9, 'oracle r0')
  assertClose(f.thetaCRad, o.thetaC, 1e-12, 'oracle thetaC')
  assertClose(Math.hypot(f.center[0] - o.C[0], f.center[1] - o.C[1]), 0, 1e-9, 'oracle C')
  assertClose(Math.hypot(f.tangentRoot[0] - o.T[0], f.tangentRoot[1] - o.T[1]), 0, 1e-9, 'oracle T')
  assertClose(Math.hypot(f.tangentFlank[0] - o.P0[0], f.tangentFlank[1] - o.P0[1]), 0, 1e-9, 'oracle P0')
  // 空腔支而非材料侧支：材料侧 u0=σ−ρ → r0≈62.12279、θC≈2.37077°
  const wrongU0 = o.sigma - f.rho
  const wrongR0 = Math.hypot(g.rb, wrongU0)
  const wrongPhi0 = g.psi + inv(20 * DEG) - inv(Math.atan2(wrongU0, g.rb))
  const wrongNx = Math.sin(Math.atan2(wrongU0, g.rb)) * Math.cos(wrongPhi0) + Math.cos(Math.atan2(wrongU0, g.rb)) * (-Math.sin(wrongPhi0))
  const wrongNy = Math.sin(Math.atan2(wrongU0, g.rb)) * Math.sin(wrongPhi0) + Math.cos(Math.atan2(wrongU0, g.rb)) * Math.cos(wrongPhi0)
  // 材料侧分支：圆心在材料侧 → C = P0 + ρ·n（空腔支为 P0 − ρ·n）
  const wrongCx = wrongR0 * Math.cos(wrongPhi0) + f.rho * wrongNx
  const wrongCy = wrongR0 * Math.sin(wrongPhi0) + f.rho * wrongNy
  const wrongThetaCDeg = Math.atan2(wrongCy, wrongCx) * RAD
  assertClose(wrongR0, 62.12279, 1e-3, '材料侧错误 r0 参考')
  assertClose(wrongThetaCDeg, 2.37077, 1e-3, '材料侧错误 θC 参考')
  assert.ok(Math.abs(f.thetaCDeg - wrongThetaCDeg) > 1, '实际 θC 必须是空腔支 0.0538°，不是材料侧 2.37°')
  assert.ok(Math.abs(f.r0 - wrongR0) > 0.5, '实际 r0 必须是空腔支 63.114 mm，不是材料侧 62.123 mm')
})

function rotatedPoint(local, base) {
  const c = Math.cos(base)
  const s = Math.sin(base)
  return [local[0] * c - local[1] * s, local[0] * s + local[1] * c]
}

function assertFilletOutlineProperties(params, ctx, m, z, alphaDeg, x, P, rhoOverride = null) {
  const g = validateInternalGear(params, ctx)
  const o = oracleInternal(m, z, alphaDeg, x)
  const f = oracleInternalFillet(m, z, alphaDeg, x, rhoOverride ?? 0.38 * m)
  assert.equal(f.feasible, true)
  const fk = g.rootFillet
  const pts = internalGearOutline(params, ctx)
  const expected = 1 + z * (2 * P + 10)
  assert.equal(g.vertexCount, expected)
  assert.equal(pts.length, expected)
  const { n } = assertClosedSimple(pts, `internal fillet z${z} P${P}`)
  assert.equal(n, expected)
  const tolR = 1e-9 * Math.max(1, o.rf)
  for (const [px, py] of pts) {
    const r = Math.hypot(px, py)
    assert.ok(r >= o.ra - tolR && r <= o.rf + tolR, `fillet 顶点半径 ${r} 超出 [ra,rf]`)
  }
  const unique = internalOutlineUniquified(pts)
  const sym = assertRotationalAndMirrorSymmetry(unique, z, 1e-9 * Math.max(1, o.rf), `internal fillet z${z}`)
  assert.equal(sym.perSlot, 2 * P + 10)
  const step = TAU / z
  const rho = f.rho
  const cR = f.C
  const cL = [f.C[0], -f.C[1]]
  const pR = f.P0
  const pL = [f.P0[0], -f.P0[1]]
  const tR = f.T
  const tL = [f.T[0], -f.T[1]]
  const betaMax = f.betaMax
  const angTol = 1e-9
  for (let k = 0; k < z; k += 1) {
    const base = k * step
    const idx = k * (2 * P + 10)
    const near = (pt, want, tol, what) => {
      assert.ok(Math.hypot(pt[0] - want[0], pt[1] - want[1]) <= tol, `槽 ${k} ${what}: 实际 (${pt[0]},${pt[1]}) vs 理论 (${want[0]},${want[1]})`)
    }
    // 1) S_k[0] = 左壁切点 P_L（r0, θk−φ0）
    near(pts[idx], rotatedPoint(pL, base), 1e-9 * Math.max(1, rho), 'P_L')
    // 2) 左圆角内点 1/3、2/3 + T_L
    for (let j = 0; j < 2; j += 1) {
      const u = (j + 1) / 3
      const a = -betaMax + (betaMax - f.thetaC) * u
      const local = [cL[0] + rho * Math.cos(a), cL[1] + rho * Math.sin(a)]
      near(pts[idx + 1 + j], rotatedPoint(local, base), 1e-9, `左圆角内点 ${u}`)
    }
    near(pts[idx + 3], rotatedPoint(tL, base), 1e-9 * Math.max(1, rho), 'T_L')
    // 3) 根弧内点 ±θC/3 + T_R（根弧缩短到 ±θC）
    for (let j = 0; j < 2; j += 1) {
      const a = base + (j === 0 ? -1 : 1) * f.thetaC / 3
      const want = [o.rf * Math.cos(a), o.rf * Math.sin(a)]
      near(pts[idx + 4 + j], want, 1e-9 * Math.max(1, o.rf), `根弧内点 ${j === 0 ? '−θC/3' : '+θC/3'}`)
    }
    near(pts[idx + 6], rotatedPoint(tR, base), 1e-9 * Math.max(1, rho), 'T_R')
    // 4) 右圆角内点 1/3、2/3 + P_R
    for (let j = 0; j < 2; j += 1) {
      const u = (j + 1) / 3
      const a = f.thetaC + (betaMax - f.thetaC) * u
      const local = [cR[0] + rho * Math.cos(a), cR[1] + rho * Math.sin(a)]
      near(pts[idx + 7 + j], rotatedPoint(local, base), 1e-9, `右圆角内点 ${u}`)
    }
    near(pts[idx + 9], rotatedPoint(pR, base), 1e-9 * Math.max(1, rho), 'P_R')
    // 5) 右壁渐开线 i=1..P−1 与顶弧点 1/3、2/3、D、左壁内点回绕
    // 直接逐点验证：所有非上述点要么在渐开线 θk±γ(r) 上，要么在圆角圆上，要么在顶弧 ra 上。
    for (let j = 0; j < 2 * P + 10; j += 1) {
      const [px, py] = pts[idx + j]
      const r = Math.hypot(px, py)
      const ang = Math.atan2(py, px)
      if (Math.abs(r - o.rf) <= 1e-7 * Math.max(1, o.rf)) continue // 根弧点已逐点验
      if (Math.abs(r - o.ra) <= 1e-7 * Math.max(1, o.rf)) {
        // 顶弧：相对最近齿中心角 ∈ {±halfTip, ±halfTip/3}
        const toothCenter = base + Math.PI / z
        const local = wrapPi(ang - toothCenter)
        const half = o.halfTip
        assert.ok([-half, -half / 3, half / 3, half].some((v) => Math.abs(local - v) <= angTol), `槽 ${k} 顶弧点偏移 ${local} 非冻结采样`)
        continue
      }
      if (Math.abs(r - o.ra) <= 0) continue
      // 圆角圆（右/左）或渐开线
      const dR = Math.hypot(px - rotatedPoint(cR, base)[0], py - rotatedPoint(cR, base)[1])
      const dL = Math.hypot(px - rotatedPoint(cL, base)[0], py - rotatedPoint(cL, base)[1])
      const onCircle = Math.abs(dR - rho) <= 1e-9 || Math.abs(dL - rho) <= 1e-9
      const gamma = o.gammaAt(r)
      // S_k 的右侧壁属槽 k（中心 base），左侧壁属下一槽 k+1（中心 base+step）
      let onInvo = false
      for (const slotCenter of [base, base + step]) {
        if (Math.abs(wrapPi(ang - (slotCenter + gamma))) <= angTol || Math.abs(wrapPi(ang - (slotCenter - gamma))) <= angTol) onInvo = true
      }
      assert.ok(onCircle || onInvo, `槽 ${k} 点 ${j} (r=${r}) 既不在圆角圆上也不在渐开线侧壁上`)
    }
  }
  return { g, pts, f }
}

test('GEOM-50-004 golden fillet outline z40 x0 P8 ρ=1.14: V=1041 closed CCW simple; root arc ±θC; 2z arcs radius ρ with 1/3,2/3 interiors; vertices & centroid symmetry', () => {
  const params = { module: 3, teeth: 40, pressureAngle: 20, profileShift: 0, pointsPerFlank: 8 }
  const ctx = { mode: 'profile', rootStyle: 'fillet' }
  const { g, pts, f } = assertFilletOutlineProperties(params, ctx, 3, 40, 20, 0, 8)
  assert.equal(pts.length, 1041)
  assert.equal(g.rootStyle, 'fillet')
  assert.equal(g.profileFeasible, true)
  assert.equal(g.rootFillet.branch, 'cavity')
  // 根圆弧确实缩短：指数 +3..+6 的 T_L、±θC/3、T_R，与原始 ±γr 不同
  const step = TAU / 40
  const idx0 = 0
  const thetaC = f.thetaC
  assertClose(Math.atan2(pts[idx0 + 3][1], pts[idx0 + 3][0]), -thetaC, 1e-12, 'T_L 极角 = −θC')
  assertClose(Math.atan2(pts[idx0 + 6][1], pts[idx0 + 6][0]), thetaC, 1e-12, 'T_R 极角 = +θC')
  assert.ok(thetaC * 10 < 0.6897037791290312 * DEG * 10, 'θC 明显小于原根弧半角 γr')
  assert.ok(pts[idx0 + 3][0] !== pts[idx0][0] || pts[idx0 + 3][1] !== pts[idx0][1], '根弧端点不再是 P_L/P_R 的尖角')
  assert.ok(step > 0)
})

test('GEOM-50-004 fillet tangency & branch checks (z40 x0): |C|=rf−ρ, dist(C,flank)=ρ, C⊥tangent residuals ≤1e-6, fillet radius=ρ, no material-side branch', () => {
  const params = { module: 3, teeth: 40, pressureAngle: 20, profileShift: 0 }
  const ctx = { mode: 'profile', rootStyle: 'fillet' }
  const g = validateInternalGear(params, ctx)
  const o = oracleInternal(3, 40, 20, 0)
  const f = oracleInternalFillet(3, 40, 20, 0, 1.14)
  const k = g.rootFillet
  const rho = k.rho
  const tolLen = 1e-6 * Math.max(1, rho)
  // 圆心/切点残差
  assert.ok(Math.abs(Math.hypot(k.center[0], k.center[1]) - (o.rf - rho)) <= 1e-9, '|C|=rf−ρ')
  assert.ok(Math.abs(Math.hypot(k.tangentRoot[0] - k.center[0], k.tangentRoot[1] - k.center[1]) - rho) <= tolLen, '|T−C|=ρ')
  assert.ok(Math.abs(Math.hypot(k.tangentFlank[0] - k.center[0], k.tangentFlank[1] - k.center[1]) - rho) <= tolLen, '|P0−C|=ρ')
  assert.ok(Math.abs(Math.hypot(k.tangentRoot[0], k.tangentRoot[1]) - o.rf) <= 1e-9 * Math.max(1, o.rf), '|T|=rf')
  assert.ok(Math.abs(Math.hypot(k.tangentFlank[0], k.tangentFlank[1]) - k.r0) <= 1e-9 * Math.max(1, o.rf), '|P0|=r0')
  assert.ok(k.r0 > o.ra && k.r0 < o.rf, 'r0∈(ra,rf)')
  assert.ok(k.phi0Rad > 0 && k.thetaCRad > 0 && k.thetaCRad < k.gammaRootRad, 'φ0>0、0<θC<γr')
  // 根圆相切：半径向量 T−C ∥ C（T 在 C 的径向延长线上）→ 切向夹角解析为 0
  const radialC = [k.center[0] / Math.hypot(k.center[0], k.center[1]), k.center[1] / Math.hypot(k.center[0], k.center[1])]
  const radialT = [k.tangentRoot[0] / Math.hypot(k.tangentRoot[0], k.tangentRoot[1]), k.tangentRoot[1] / Math.hypot(k.tangentRoot[0], k.tangentRoot[1])]
  const angleRootTangent = Math.acos(Math.min(1, Math.abs(radialC[0] * radialT[0] + radialC[1] * radialT[1])))
  assert.ok(angleRootTangent <= 1e-6, `根圆相切残差角 ${angleRootTangent} rad`)
  // 侧壁相切：P0−C 应平行于**独立 oracle** 的渐开线法线 n（法线切于基圆：|P0×n|=rb）→ fillet 切向 ⟂(P0−C) 与渐开线切向 ⟂n 一致
  const nx = (k.tangentFlank[0] - k.center[0]) / rho
  const ny = (k.tangentFlank[1] - k.center[1]) / rho
  const oNx = f.n[0]
  const oNy = f.n[1]
  const crossWithP = f.P0[0] * oNy - f.P0[1] * oNx
  assertClose(Math.abs(crossWithP), o.rb, 1e-9, '独立法线切于基圆的距离 = rb')
  // 内核 fillet 半径方向（由返回的 C/P0 求得）必须与独立 oracle 的渐开线法线 n 同向（点积≈1）
  assertClose(nx * oNx + ny * oNy, 1, 1e-9, 'fillet 半径方向 = 独立 oracle 渐开线法线 n')
  // fillet 切向 = 旋转内核半径向量 +90°；渐开线切向 = 旋转独立 oracle 法线 +90°；两者夹角应 ≤1e-6 rad
  const filletTan = [-ny, nx]
  const involuteTan = [-oNy, oNx]
  const tangentDiff = Math.abs(Math.atan2(filletTan[0] * involuteTan[1] - filletTan[1] * involuteTan[0], filletTan[0] * involuteTan[0] + filletTan[1] * involuteTan[1]))
  assert.ok(tangentDiff <= 1e-6, `侧壁相切残差角 ${tangentDiff} rad`)
  // 从轮廓顶点取三点定圆：右侧圆角的 T_R、两个内点 → 半径≈ρ、圆心≈(cx,cy)
  const pts = internalGearOutline(params, ctx)
  const idxT = 6
  const arc = circumcircle(pts[idxT], pts[idxT + 1], pts[idxT + 2])
  assertClose(arc.r, rho, 1e-9, '三点定圆半径=ρ')
  assert.ok(Math.hypot(arc.cx - k.center[0], arc.cy - k.center[1]) <= 1e-9, '三点定圆圆心=C')
  // 每槽两处圆角：全部 2z 个切点/内点都在半径 ρ 的圆上
  assertClose(Math.hypot(f.P0[0] - f.C[0], f.P0[1] - f.C[1]), rho, 1e-9, '独立 oracle |P0−C|=ρ')
})

test('GEOM-50-004 positive shift feasible fillet m2 z64 α20 x0.3: θC≈0.0212458716°, feasible, V=1665, clear, all fillet properties', () => {
  const params = { module: 2, teeth: 64, pressureAngle: 20, profileShift: 0.3, pointsPerFlank: 8 }
  const ctx = { mode: 'profile', rootStyle: 'fillet' }
  const { g, pts } = assertFilletOutlineProperties(params, ctx, 2, 64, 20, 0.3, 8)
  assert.equal(pts.length, 1665)
  assertClose(g.rootFillet.thetaCDeg, 0.021245871600272657, 1e-9, 'z64 x0.3 θC')
  assertClose(g.rootFillet.r0, 66.66436009610644, 1e-9, 'z64 x0.3 r0')
  assert.equal(g.rootFillet.rho, 0.76)
  assert.equal(g.generationInterference.status, 'clear')
  assert.deepEqual(g.warningCodes, [])
  // m2 z50 x0.25 可行正变位样例（θC≈0.00947694°）
  const g2 = validateInternalGear({ module: 2, teeth: 50, pressureAngle: 20, profileShift: 0.25 })
  assert.equal(g2.rootStyle, 'fillet')
  assertClose(g2.rootFillet.thetaCDeg, 0.00947694, 1e-6, 'z50 x0.25 θC')
  assert.equal(g2.vertexCount, 1 + 50 * (2 * 8 + 10))
})

test('GEOM-50-004 fillet feasibility boundary (z40≈0.17561 / z50≈0.29025 / z64≈0.43283): θC>0 accepted below, ROOT_FILLET_INFEASIBLE above', () => {
  const expected = { 40: 0.17561175324275347, 50: 0.2902547960560842, 64: 0.4328304142855508 }
  for (const z of [40, 50, 64]) {
    // 独立 oracle 扫描+bisection 找 θC=0 边界
    let prev = null
    let boundary = null
    for (let i = 0; i <= 2000; i += 1) {
      const x = -1 + (2 * i) / 2000
      const t = oracleInternalFillet(2, z, 20, x)
      if (!t.feasible && t.reason) continue
      if (prev !== null && prev.thetaC > 0 && t.thetaC <= 0) {
        let lo = prev.x
        let hi = x
        for (let it = 0; it < 100; it += 1) {
          const mid = (lo + hi) / 2
          if (oracleInternalFillet(2, z, 20, mid).thetaC > 0) lo = mid
          else hi = mid
        }
        boundary = (lo + hi) / 2
        break
      }
      if (t.feasible) prev = { x, thetaC: t.thetaC }
    }
    assert.ok(boundary !== null, `z=${z}: oracle 应能定位 fillet 边界`)
    assertClose(boundary, expected[z], 1e-6, `z=${z} θC=0 边界 x*`)
    // 边界下方 1e-4：θC>0，内核接受（默认 fillet）
    const below = boundary - 1e-4
    const gb = validateInternalGear({ module: 2, teeth: z, pressureAngle: 20, profileShift: below })
    assert.equal(gb.rootStyle, 'fillet', `z=${z} x*−1e-4 应可 fillet`)
    assert.ok(gb.rootFillet.thetaCDeg > 0 && gb.rootFillet.thetaCDeg < 0.01, `z=${z} 边界下方 θC 应为很小正值`)
    assert.ok(gb.vertexCount === 1 + z * (2 * 8 + 10))
    // 边界上方 1e-4：θC<0 → ROOT_FILLET_INFEASIBLE；显式 none 可画
    const above = boundary + 1e-4
    expectInvalid(() => validateInternalGear({ module: 2, teeth: z, pressureAngle: 20, profileShift: above }), 'ROOT_FILLET_INFEASIBLE', `z=${z} x*+1e-4`)
    expectInvalid(() => internalGearOutline({ module: 2, teeth: z, pressureAngle: 20, profileShift: above }), 'ROOT_FILLET_INFEASIBLE', `z=${z} outline above`)
    const gn = validateInternalGear({ module: 2, teeth: z, pressureAngle: 20, profileShift: above, pointsPerFlank: 4 }, { mode: 'profile', rootStyle: 'none' })
    assert.equal(gn.profileFeasible, true)
    assert.equal(gn.warningCodes.includes('ROOT_FILLET_INFEASIBLE'), false)
  }
})

test('GEOM-50-004 infeasible fillets z50 x0.3 & z40 x0.4 → ROOT_FILLET_INFEASIBLE (not degraded); explicit none/simplified unaffected', () => {
  for (const [m, z, x] of [[2, 50, 0.3], [3, 40, 0.4]]) {
    const params = { module: m, teeth: z, pressureAngle: 20, profileShift: x }
    expectInvalid(() => validateInternalGear(params), 'ROOT_FILLET_INFEASIBLE', `default fillet m${m} z${z} x${x}`)
    expectInvalid(() => validateInternalGear(params, { mode: 'profile', rootStyle: 'fillet' }), 'ROOT_FILLET_INFEASIBLE', `explicit fillet m${m} z${z} x${x}`)
    expectInvalid(() => internalGearOutline(params), 'ROOT_FILLET_INFEASIBLE', `outline m${m} z${z} x${x}`)
    const none = validateInternalGear(params, { mode: 'profile', rootStyle: 'none' })
    assert.equal(none.rootStyle, 'none')
    assert.equal(none.rootFillet, null)
    assert.equal(none.profileFeasible, true)
    assert.equal(none.generationInterference.status, 'clear')
    const simp = validateInternalGear(params, { mode: 'simplified' })
    assert.equal(simp.rootStyle, 'none')
    assert.equal(simp.profileFeasible, false)
    assert.equal(simp.vertexCount, null)
  }
})

test('GEOM-50-004 ρ→0 limit: context.rootRadius=1e-9 matches none within 1e-6 (Hausdorff); ρ=1e-6 also within 1e-6; ρ=0 degenerates to none geometry', () => {
  const params = { module: 3, teeth: 40, pressureAngle: 20, profileShift: 0 }
  const none = internalGearOutline(params, { mode: 'profile', rootStyle: 'none' })
  for (const rho of [1e-9, 1e-6]) {
    const g = validateInternalGear(params, { mode: 'profile', rootStyle: 'fillet', rootRadius: rho })
    assert.equal(g.rootStyle, 'fillet')
    assert.equal(g.rootFillet.rho, rho)
    assert.equal(g.vertexCount, 1041)
    const pts = internalGearOutline(params, { mode: 'profile', rootStyle: 'fillet', rootRadius: rho })
    const d = hausdorffDistance(pts, none)
    assert.ok(d <= 1e-6, `ρ=${rho}: 与 none 的 Hausdorff 距离 ${d} 应 ≤1e-6 mm`)
    assert.ok(Math.abs(g.rootFillet.r0 - g.rf) <= 1e-5, 'r0→rf')
    assert.ok(Math.abs(g.rootFillet.thetaCRad - g.gammaRootRad) <= 1e-5, 'θC→γr')
  }
  const g0 = validateInternalGear(params, { mode: 'profile', rootStyle: 'fillet', rootRadius: 0 })
  assert.equal(g0.rootStyle, 'fillet')
  assert.equal(g0.rootFillet.rho, 0)
  assert.equal(g0.rootFillet.degenerate, true)
  assert.equal(g0.vertexCount, 801)
  const pts0 = internalGearOutline(params, { mode: 'profile', rootStyle: 'fillet', rootRadius: 0 })
  assert.equal(pts0.length, none.length)
  let maxDiff = 0
  for (let i = 0; i < none.length; i += 1) maxDiff = Math.max(maxDiff, Math.hypot(pts0[i][0] - none[i][0], pts0[i][1] - none[i][1]))
  assert.ok(maxDiff <= 1e-12, `ρ=0 退化点列应与 none 一致（maxDiff=${maxDiff}）`)
})

test('GEOM-50-004 / RACK-50-004 near-degenerate numeric boundary: θC→0+ & uFlat→0+ accepted where representable; numeric-degeneracy guards (θC≤24·eps / uFlat≤max(16·eps·m,4·eps·W)) return frozen ROOT_FILLET_INFEASIBLE / TIP_FILLET_INFEASIBLE (never PROFILE_SELF_INTERSECTION); subnormal rack m rejected as TIP_FILLET_INFEASIBLE', () => {
  // 独立审计 D1 回归：x=0.17561175324（边界下方约 2.75e-12，θC>0）在 P=4/8/16 下都应正常构造，不再被误报自交
  for (const P of [4, 8, 16]) {
    const params = { module: 2, teeth: 40, pressureAngle: 20, profileShift: 0.17561175324, pointsPerFlank: P }
    const g = validateInternalGear(params)
    assert.equal(g.rootStyle, 'fillet')
    assert.ok(g.rootFillet.thetaCRad > 0 && g.rootFillet.thetaCRad < 1e-12, `P=${P}: θC 应为极小正值（${g.rootFillet.thetaCRad}）`)
    const pts = internalGearOutline(params)
    assert.equal(pts.length, 1 + 40 * (2 * P + 10))
    assert.deepEqual(pts[0], pts[pts.length - 1])
    const area = signedArea(pts)
    assert.ok(area > 0)
  }
  const xstar = 0.17561175324275347
  for (const d of [1e-9, 1e-11, 3e-12, 1.5e-12, 1.2e-12, 1e-12]) {
    const x = xstar - d
    assert.doesNotThrow(() => internalGearOutline({ module: 2, teeth: 40, pressureAngle: 20, profileShift: x }), `d=${d} 应可构造`)
  }
  for (const d of [9e-13, 5e-13, 1e-13, 1e-15, 0, -1e-12]) {
    const x = xstar - d
    expectInvalid(() => validateInternalGear({ module: 2, teeth: 40, pressureAngle: 20, profileShift: x }), 'ROOT_FILLET_INFEASIBLE', `d=${d} 应冻结子码拒绝`)
    expectInvalid(() => internalGearOutline({ module: 2, teeth: 40, pressureAngle: 20, profileShift: x }), 'ROOT_FILLET_INFEASIBLE', `d=${d} outline`)
  }
  // 对抗复审 D1 残余窗（θC≈16–22·eps）在 z40 的具体值：全部冻结 ROOT_FILLET_INFEASIBLE，不再 PROFILE_SELF_INTERSECTION
  for (const x of [0.17561175324206, 0.17561175324208, 0.1756117532421, 0.17561175324212]) {
    expectInvalid(() => internalGearOutline({ module: 2, teeth: 40, pressureAngle: 20, profileShift: x }), 'ROOT_FILLET_INFEASIBLE', `x=${x} 残余窄带`)
  }
  // 齿条 tipRadius→临界：uFlat 极小正值仍可构造；uFlat 数值退化/≤0 → TIP_FILLET_INFEASIBLE，不泄漏 PROFILE_SELF_INTERSECTION
  for (const rho of [1.20372291394837, 1.2037229139484]) {
    const g = validateRack({ module: 2, teeth: 10, pressureAngle: 20 }, { mode: 'profile', tipRadius: rho })
    assert.ok(g.uFlat > 0 && g.uFlat < 1e-12, `rho=${rho}: uFlat 应为极小正值（${g.uFlat}）`)
    const pts = rackOutline({ module: 2, teeth: 10, pressureAngle: 20 }, { mode: 'profile', tipRadius: rho })
    assert.equal(pts.length, 205)
    assert.ok(signedArea(pts) > 0)
  }
  for (const rho of [1.2037229139485, 1.203722914, 4]) {
    expectInvalid(() => validateRack({ module: 2, teeth: 10, pressureAngle: 20 }, { mode: 'profile', tipRadius: rho }), 'TIP_FILLET_INFEASIBLE', `rho=${rho}`)
    expectInvalid(() => rackOutline({ module: 2, teeth: 10, pressureAngle: 20 }, { mode: 'profile', tipRadius: rho }), 'TIP_FILLET_INFEASIBLE', `rho=${rho} outline`)
  }
  // 齿条大齿数 N=100：坐标尺度 W≈314m，近临界 uFlat≈1e-13…1e-12 mm 的数值退化带也必须冻结 TIP_FILLET_INFEASIBLE（不再 PROFILE_SELF_INTERSECTION）
  const rhoCrit100 = 1.203722913948492
  for (const rho of [rhoCrit100, rhoCrit100 - 1e-14, rhoCrit100 - 1e-13, rhoCrit100 - 3e-13]) {
    expectInvalid(() => rackOutline({ module: 2, teeth: 100, pressureAngle: 20 }, { mode: 'profile', tipRadius: rho }), 'TIP_FILLET_INFEASIBLE', `N100 rho=${rho} 数值退化带`)
  }
  const g100 = validateRack({ module: 2, teeth: 100, pressureAngle: 20 }, { mode: 'profile', tipRadius: rhoCrit100 - 1e-11 })
  assert.ok(g100.uFlat > 4 * Number.EPSILON * g100.W, 'N100 离开退化带后 uFlat 大于 4·eps·W')
  assert.equal(rackOutline({ module: 2, teeth: 100, pressureAngle: 20 }, { mode: 'profile', tipRadius: rhoCrit100 - 1e-11 }).length, 5 + 100 * 20)
  // 次正规模数（最小次正规数 5e-324）不得泄漏自交子码 → 冻结 TIP_FILLET_INFEASIBLE；正常/极小正规数仍工作
  for (const m of [Number.MIN_VALUE, 1e-320, 1e-309]) {
    expectInvalid(() => validateRack({ module: m, teeth: 10, pressureAngle: 20 }), 'TIP_FILLET_INFEASIBLE', `subnormal m=${m}`)
  }
  for (const m of [1e-300, 1e-200, 1e-6]) {
    const g = validateRack({ module: m, teeth: 10, pressureAngle: 20 })
    assert.equal(g.profileFeasible, true)
    assert.equal(rackOutline({ module: m, teeth: 10, pressureAngle: 20 }).length, 205)
  }
})

// --------------------------------------------------------------------------- 内齿轮不可行/边界（GEOM-50-005）

test('GEOM-50-005 internal infeasible tip below base: m2 z20 x0 → INTERNAL_TIP_BELOW_BASE in profile/simplified (all modes validate domain)', () => {
  for (const ctx of [{ mode: 'profile', rootStyle: 'none' }, { mode: 'profile', rootStyle: 'fillet' }, { mode: 'simplified' }, {}]) {
    const e = expectInvalid(() => validateInternalGear({ module: 2, teeth: 20, pressureAngle: 20, profileShift: 0 }, ctx), 'INTERNAL_TIP_BELOW_BASE', `z20 ${JSON.stringify(ctx)}`)
    assert.ok(e.message.includes('ra=') && e.message.includes('rb='), '错误信息应给出 ra/rb 诊断')
    expectInvalid(() => internalGearOutline({ module: 2, teeth: 20, pressureAngle: 20, profileShift: 0 }, ctx), 'INTERNAL_TIP_BELOW_BASE', `z20 outline ${JSON.stringify(ctx)}`)
  }
})

test('GEOM-50-005 internal root space closed: m2 z40 α30° x1 → INTERNAL_ROOT_SPACE_CLOSED; m2 z20 α20° x0.8 also closed', () => {
  const o1 = oracleInternal(2, 40, 30, 1)
  assert.ok(o1.ra > o1.rb && o1.gammaRoot <= 0, 'oracle: ra>rb 且 γ(rf)≤0')
  for (const ctx of [{ mode: 'profile', rootStyle: 'none' }, { mode: 'simplified' }]) {
    expectInvalid(() => validateInternalGear({ module: 2, teeth: 40, pressureAngle: 30, profileShift: 1 }, ctx), 'INTERNAL_ROOT_SPACE_CLOSED', `z40 a30 x1 ${JSON.stringify(ctx)}`)
    expectInvalid(() => internalGearOutline({ module: 2, teeth: 40, pressureAngle: 30, profileShift: 1 }, ctx), 'INTERNAL_ROOT_SPACE_CLOSED', `z40 outline ${JSON.stringify(ctx)}`)
  }
  const o2 = oracleInternal(2, 20, 20, 0.8)
  assert.ok(o2.ra > o2.rb && o2.gammaRoot <= 0)
  expectInvalid(() => validateInternalGear({ module: 2, teeth: 20, pressureAngle: 20, profileShift: 0.8 }, { mode: 'profile', rootStyle: 'none' }), 'INTERNAL_ROOT_SPACE_CLOSED', 'z20 x0.8')
})

test('GEOM-50-005 internal POINTED_TEETH / TOOTH_TIP_TOO_THIN / TOOTH_TIP_THIN defensive classifier (synthetic injection, frozen thresholds)', () => {
  // 尖齿：半齿角≤0 或 sa≤0
  assert.deepEqual(classifyInternalGearToothTip({ module: 2, halfToothAngleTipRad: 0, sa: 0, mode: 'profile', process: 'cutting' }), { status: 'error', code: 'POINTED_TEETH' })
  assert.equal(classifyInternalGearToothTip({ module: 2, halfToothAngleTipRad: -1e-9, sa: 0.3, mode: 'profile', process: 'cutting' }).code, 'POINTED_TEETH')
  assert.equal(classifyInternalGearToothTip({ module: 2, halfToothAngleTipRad: 0.001, sa: 0, mode: 'simplified' }).code, 'POINTED_TEETH')
  assert.equal(classifyInternalGearToothTip({ module: 2, halfToothAngleTipRad: 0.001, sa: -0.1, mode: 'profile', process: 'additive' }).code, 'POINTED_TEETH')
  // 0<sa<0.25m
  const thin = { module: 2, halfToothAngleTipRad: 0.001, sa: 0.4 }
  assert.deepEqual(classifyInternalGearToothTip({ ...thin, mode: 'profile', process: 'additive' }), { status: 'error', code: 'TOOTH_TIP_TOO_THIN' })
  assert.deepEqual(classifyInternalGearToothTip({ ...thin, mode: 'profile', process: 'cutting' }), { status: 'warning', code: 'TOOTH_TIP_THIN' })
  assert.deepEqual(classifyInternalGearToothTip({ ...thin, mode: 'profile', process: 'machining' }), { status: 'warning', code: 'TOOTH_TIP_THIN' })
  assert.deepEqual(classifyInternalGearToothTip({ ...thin, mode: 'profile', process: null }), { status: 'warning', code: 'TOOTH_TIP_THIN' })
  assert.deepEqual(classifyInternalGearToothTip({ ...thin, mode: 'simplified', process: 'additive' }), { status: 'ok' })
  // 阈值边界 sa=0.25m 恰为 ok（additive ≥ 要求）
  assert.deepEqual(classifyInternalGearToothTip({ module: 2, halfToothAngleTipRad: 0.001, sa: 0.5, mode: 'profile', process: 'additive' }), { status: 'ok' })
  assert.deepEqual(classifyInternalGearToothTip({ module: 2, halfToothAngleTipRad: 0.001, sa: 0.5000001, mode: 'profile', process: 'additive' }), { status: 'ok' })
  assert.deepEqual(classifyInternalGearToothTip({ module: 2, halfToothAngleTipRad: 0.001, sa: 0.4999999, mode: 'profile', process: 'additive' }), { status: 'error', code: 'TOOTH_TIP_TOO_THIN' })
})

test('GEOM-50-005 legal internal domain funnel: whenever ra>rb and γ(rf)>0, always halfTip>0 and sa>0.25m (so POINTED/thin-tip are defense-only in z20–120 α10–45° x±1)', () => {
  let feasibleCount = 0
  let minSaOverM = Infinity
  let minSaAt = null
  let minHalfTip = Infinity
  for (let z = 20; z <= 120; z += 1) {
    for (let alpha = 10; alpha <= 45; alpha += 1) {
      for (let xi = 0; xi <= 100; xi += 1) {
        const x = -1 + xi * 0.02
        const rb = z * Math.cos(alpha * DEG) / 2
        const ra = (z - 2 + 2 * x) / 2
        if (!(ra > rb)) continue
        const rf = (z + 2.5 + 2 * x) / 2
        const psi = (Math.PI / 2 + 2 * x * Math.tan(alpha * DEG)) / z
        const invA = inv(alpha * DEG)
        const gammaRoot = psi + invA - inv(Math.acos(rb / rf))
        if (!(gammaRoot > 0)) continue
        feasibleCount += 1
        const gammaTip = psi + invA - inv(Math.acos(rb / ra))
        const halfTip = Math.PI / z - gammaTip
        const sa = 2 * ra * halfTip // m=1
        assert.ok(halfTip > 0, `合法域出现尖齿 z=${z} α=${alpha} x=${x.toFixed(2)}`)
        assert.ok(sa > 0.25, `合法域出现 sa<0.25m：z=${z} α=${alpha} x=${x.toFixed(2)} sa/m=${sa}`)
        if (sa < minSaOverM) {
          minSaOverM = sa
          minSaAt = { z, alpha, x: Number(x.toFixed(2)) }
        }
        if (halfTip < minHalfTip) minHalfTip = halfTip
      }
    }
  }
  assert.ok(feasibleCount > 1000, `合法域采样点应足够多（实际 ${feasibleCount}）`)
  assert.ok(minSaOverM > 0.25, `扫描最小 sa/m=${minSaOverM} 应 >0.25`)
  console.log(`# internal legal-domain funnel: feasible grid points=${feasibleCount}, min sa/m=${minSaOverM.toFixed(6)} at ${JSON.stringify(minSaAt)}, min halfTip=${(minHalfTip * RAD).toFixed(6)}°`)
})

test('GEOM-50-005 / RACK-50-004 rack α=25° m2: sa≈0.308015 <0.25m → non-additive profile warns TOOTH_TIP_THIN, additive throws TOOTH_TIP_TOO_THIN, simplified no warning; α=29 legal; α=29.4/30 INVALID_PRESSURE_ANGLE', () => {
  const g25 = validateRack({ module: 2, teeth: 10, pressureAngle: 25 }, { mode: 'profile', process: 'cutting' })
  assertClose(g25.sa, 0.30801522454240915, 1e-9, 'α25 sa')
  assertClose(g25.uFlat, 0.15400761227120457, 1e-9, 'α25 uFlat')
  assert.ok(g25.sa > 0 && g25.sa < 0.5)
  assert.deepEqual(g25.warningCodes, ['TOOTH_TIP_THIN'])
  assert.equal(g25.profileFeasible, true)
  assert.equal(g25.vertexCount, 205)
  // 其他非 additive profile 工艺（含 mode-only process:null）同为告警
  for (const process of ['machining', 'reference', null]) {
    const gw = validateRack({ module: 2, teeth: 10, pressureAngle: 25 }, { mode: 'profile', process })
    assert.deepEqual(gw.warningCodes, ['TOOTH_TIP_THIN'], `process=${process} 应仅告警`)
    assert.equal(gw.profileFeasible, true)
  }
  // additive profile → 拒绝
  expectInvalid(() => validateRack({ module: 2, teeth: 10, pressureAngle: 25 }, { mode: 'profile', process: 'additive' }), 'TOOTH_TIP_TOO_THIN', 'α25 additive')
  // simplified 不做齿顶厚告警/拒绝
  for (const process of ['additive', 'cutting', null]) {
    const gs = validateRack({ module: 2, teeth: 10, pressureAngle: 25 }, { mode: 'simplified', process })
    assert.deepEqual(gs.warningCodes, [], `α25 simplified process=${process} 无告警`)
    assert.equal(gs.profileFeasible, false)
  }
  // α=29 合法可行（仍为薄齿→profile 非 additive 告警）
  const g29 = validateRack({ module: 2, teeth: 10, pressureAngle: 29 }, { mode: 'profile', process: 'cutting' })
  assert.ok(g29.uFlat > 0 && g29.sa > 0 && g29.profileFeasible)
  assert.deepEqual(g29.warningCodes, ['TOOTH_TIP_THIN'])
  assert.equal(g29.vertexCount, 205)
  // α=29.4 / 30 超出收紧后的 schema 上界 → 参数范围拒绝（先于几何）
  for (const alpha of [29.4, 30, 29.0000001]) {
    expectInvalid(() => validateRack({ module: 2, teeth: 10, pressureAngle: alpha }, { mode: 'profile' }), 'INVALID_PRESSURE_ANGLE', `α=${alpha}`)
    expectInvalid(() => validateRack({ module: 2, teeth: 10, pressureAngle: alpha }, { mode: 'simplified' }), 'INVALID_PRESSURE_ANGLE', `α=${alpha} simplified`)
  }
  for (const alpha of [9.9, 0, -10, NaN, Infinity, '20', null]) {
    expectInvalid(() => validateRack({ module: 2, teeth: 10, pressureAngle: alpha }, { mode: 'profile' }), 'INVALID_PRESSURE_ANGLE', `α=${String(alpha)}`)
  }
  // α=10 下界合法
  const g10 = validateRack({ module: 2, teeth: 10, pressureAngle: 10 }, { mode: 'profile', process: 'cutting' })
  assert.equal(g10.profileFeasible, true)
  assert.equal(g10.warningCodes.length, 0)
})

test('RACK-50-004 defensive TIP_FILLET_INFEASIBLE (uFlat≤0 via test-only context.tipRadius); legal α∈[10,29] with ρ=0.38m never triggers', () => {
  // 合法域内 uFlat 始终 >0：α 10..29 扫描
  let minUFlatRatio = Infinity
  for (let a = 10; a <= 29.0001; a += 0.25) {
    const alpha = a * DEG
    const ratio = Math.PI / 4 - Math.tan(alpha) - 0.38 * (1 - Math.sin(alpha)) / Math.cos(alpha)
    minUFlatRatio = Math.min(minUFlatRatio, ratio)
  }
  assert.ok(minUFlatRatio > 0, `合法 α 范围内 uFlat/m 最小值 ${minUFlatRatio} 应 >0`)
  // 测试钩子 tipRadius 放大圆角 → uFlat<0 → TIP_FILLET_INFEASIBLE（所有 mode；不降级为尖顶）
  for (const ctx of [{ mode: 'profile', tipRadius: 0.8 }, { mode: 'simplified', tipRadius: 0.8 }, { mode: 'profile', rootStyle: 'none', tipRadius: 4 }]) {
    const alpha = ctx.tipRadius === 0.8 ? 29 : 20
    expectInvalid(() => validateRack({ module: 2, teeth: 10, pressureAngle: alpha }, ctx), 'TIP_FILLET_INFEASIBLE', `tipRadius defense α${alpha} ${JSON.stringify(ctx)}`)
    expectInvalid(() => rackOutline({ module: 2, teeth: 10, pressureAngle: alpha }, ctx), 'TIP_FILLET_INFEASIBLE', `outline tipRadius defense α${alpha}`)
  }
  // 恰为 uFlat=0 的临界圆角同样拒绝（不静默切平）
  const alpha20 = 20 * DEG
  const uTip0 = Math.PI / 4 - Math.tan(alpha20) // m=2 → ×2 mm；此处按 m=2 换算
  const deltaPerRho = (1 - Math.sin(alpha20)) / Math.cos(alpha20)
  const criticalRho = (2 * uTip0) / deltaPerRho
  expectInvalid(() => validateRack({ module: 2, teeth: 10, pressureAngle: 20 }, { mode: 'profile', tipRadius: criticalRho * (1 + 1e-9) }), 'TIP_FILLET_INFEASIBLE', 'uFlat<0 临界上方')
  // 略小于临界 → 仍可行（防御公式自洽）
  const near = validateRack({ module: 2, teeth: 10, pressureAngle: 20 }, { mode: 'profile', tipRadius: criticalRho * (1 - 1e-6) })
  assert.ok(near.uFlat > 0 && near.profileFeasible)
  // 非法 tipRadius 测试钩子
  for (const bad of [0, -1, NaN, Infinity, '0.7']) {
    expectInvalid(() => validateRack({ module: 2, teeth: 10 }, { tipRadius: bad }), 'INVALID_TIP_RADIUS', `tipRadius=${String(bad)}`)
  }
})

// --------------------------------------------------------------------------- 参数上下界 / 合法域 / 预算（GEOM-50-006、RACK-50-004）

test('GEOM-50-006 internal legal bounds accepted: teeth 20/120, m>0 & 10000, α10 & α45 range, x±1, points 4/16 (geometry reasons distinct from param reasons)', () => {
  // 下界 teeth=20：m2 α20 x0.4 无 fillet，需显式 none；几何可行且 GI unknown（z≤20 参考刀）
  const z20 = validateInternalGear({ module: 2, teeth: 20, pressureAngle: 20, profileShift: 0.4 }, { mode: 'profile', rootStyle: 'none' })
  assert.equal(z20.teeth, 20)
  assert.equal(z20.profileFeasible, true)
  assert.equal(z20.generationInterference.status, 'unknown')
  assert.equal(z20.vertexCount, 1 + 20 * 20)
  // 上界 teeth=120：默认 x0 fillet
  const z120 = validateInternalGear({ module: 1, teeth: 120 })
  assert.equal(z120.teeth, 120)
  assert.equal(z120.rootStyle, 'fillet')
  assert.equal(z120.vertexCount, 1 + 120 * 26)
  // 模数：极小正数 / 上界 10000（simplified 避免巨大轮廓开销；仍做完整几何可行性）
  for (const m of [1e-6, 0.001, 2, 10000]) {
    const gm = validateInternalGear({ module: m }, { mode: 'simplified' })
    assert.equal(gm.module, m)
    assert.equal(gm.feasible, true)
  }
  // 压力角：α=10 可行样例（z120 m2 x0.5 none）
  const a10 = validateInternalGear({ module: 2, teeth: 120, pressureAngle: 10, profileShift: 0.5 }, { mode: 'profile', rootStyle: 'none' })
  assert.equal(a10.pressureAngle, 10)
  assert.equal(a10.profileFeasible, true)
  // α=45 在 schema 范围内：不得报 INVALID_PRESSURE_ANGLE；该值在 z≤120、x±1 内几何不可行 → 几何错误子码
  let caught45 = null
  try {
    validateInternalGear({ module: 2, teeth: 120, pressureAngle: 45, profileShift: 1 }, { mode: 'simplified' })
  } catch (error) {
    caught45 = error
  }
  assert.ok(caught45 && caught45.code === 'INVALID_ARGUMENT')
  assert.ok(['INTERNAL_TIP_BELOW_BASE', 'INTERNAL_ROOT_SPACE_CLOSED', 'POINTED_TEETH'].includes(caught45.reason), `α=45 应因几何不可行被拒，而非参数范围；实际 ${caught45.reason}`)
  assert.notEqual(caught45.reason, 'INVALID_PRESSURE_ANGLE')
  // x=+1 / −1：z120 α20 simplified 均几何可行
  const xp = validateInternalGear({ module: 2, teeth: 120, pressureAngle: 20, profileShift: 1 }, { mode: 'simplified' })
  const xn = validateInternalGear({ module: 2, teeth: 120, pressureAngle: 20, profileShift: -1 }, { mode: 'simplified' })
  assert.equal(xp.profileShift, 1)
  assert.equal(xn.profileShift, -1)
  // pointsPerFlank 4 / 16
  assert.equal(validateInternalGear({ module: 3, teeth: 40, pointsPerFlank: 4 }).vertexCount, 1 + 40 * (2 * 4 + 10))
  assert.equal(validateInternalGear({ module: 3, teeth: 40, pointsPerFlank: 16 }).vertexCount, 1 + 40 * (2 * 16 + 10))
  // 默认根式：mode-only profile → fillet；reference 默认也是 fillet（内核不跑 30 格矩阵，只验证类型内默认）
  const ref = validateInternalGear({ module: 3, teeth: 64 }, { mode: 'profile', process: 'reference' })
  assert.equal(ref.rootStyle, 'fillet')
  const simp = validateInternalGear({ module: 3, teeth: 40 }, { mode: 'simplified' })
  assert.equal(simp.rootStyle, 'none')
  assert.equal(simp.rootStyleRequested, 'none')
  assert.equal(simp.profileFeasible, false)
  assert.equal(simp.vertexCount, null)
  assert.equal(simp.rootFillet, null)
  expectInvalid(() => internalGearOutline({ module: 3, teeth: 40 }, { mode: 'simplified' }), 'PROFILE_NOT_APPLICABLE', 'simplified outline')
})

test('GEOM-50-006 internal illegal params rejected with stable reasons; no string coercion, rounding or clamping', () => {
  for (const m of [0, -1, 10000.0001, NaN, Infinity, -Infinity, '3', null, true, [], {}]) {
    expectInvalid(() => validateInternalGear({ module: m }), 'INVALID_MODULE', `module=${String(m)}`)
  }
  for (const z of [19, 121, 40.5, 0, -40, '40', null, NaN, Infinity, 40n]) {
    expectInvalid(() => validateInternalGear({ teeth: z }), 'INVALID_TEETH', `teeth=${String(z)}`)
  }
  for (const a of [9.999, 45.001, -20, NaN, Infinity, '20', null, true]) {
    expectInvalid(() => validateInternalGear({ pressureAngle: a }), 'INVALID_PRESSURE_ANGLE', `α=${String(a)}`)
  }
  for (const x of [-1.0001, 1.0001, NaN, Infinity, '0', null, true]) {
    expectInvalid(() => validateInternalGear({ profileShift: x }), 'INVALID_PROFILE_SHIFT', `x=${String(x)}`)
  }
  for (const P of [3, 17, 8.5, 0, -8, '8', null, NaN, Infinity]) {
    expectInvalid(() => validateInternalGear({ pointsPerFlank: P }), 'INVALID_POINTS_PER_FLANK', `P=${String(P)}`)
  }
  for (const params of [[], 'x', 42, true]) {
    expectInvalid(() => validateInternalGear(params), 'INVALID_GEAR_PARAMS', `params=${String(params)}`)
  }
  // 不取整：40.5 被拒而不是变成 40/41；x=1.0000001 被拒而不是 clamp 到 1
  expectInvalid(() => validateInternalGear({ teeth: 40.0000001 }), 'INVALID_TEETH')
  expectInvalid(() => validateInternalGear({ profileShift: 1.0000000001 }), 'INVALID_PROFILE_SHIFT')
})

test('GEOM-50-006 internal vertex budget: V none=1+z(2P+4), fillet=1+z(2P+10); z120 P16 → 4321/5041 rejected (no truncation); z120 P10 fillet=3601 accepted', () => {
  // 公式核验
  for (const [z, P, rs, want] of [[40, 8, 'none', 801], [40, 8, 'fillet', 1041], [120, 8, 'none', 2401], [120, 8, 'fillet', 3121], [50, 8, 'none', 1001], [50, 8, 'fillet', 1301], [64, 8, 'fillet', 1665]]) {
    assert.equal(want, 1 + z * (2 * P + (rs === 'fillet' ? 10 : 4)), '公式自检')
  }
  const okP8None = validateInternalGear({ module: 3, teeth: 120, pointsPerFlank: 8 }, { mode: 'profile', rootStyle: 'none' })
  assert.equal(okP8None.vertexCount, 2401)
  assert.equal(internalGearOutline({ module: 3, teeth: 120, pointsPerFlank: 8 }, { mode: 'profile', rootStyle: 'none' }).length, 2401)
  const okP8Fillet = validateInternalGear({ module: 3, teeth: 120, pointsPerFlank: 8 }, { mode: 'profile', rootStyle: 'fillet' })
  assert.equal(okP8Fillet.vertexCount, 3121)
  const okP10Fillet = validateInternalGear({ module: 3, teeth: 120, pointsPerFlank: 10 }, { mode: 'profile', rootStyle: 'fillet' })
  assert.equal(okP10Fillet.vertexCount, 3601)
  const o10 = internalGearOutline({ module: 3, teeth: 120, pointsPerFlank: 10 }, { mode: 'profile', rootStyle: 'fillet' })
  assert.equal(o10.length, 3601)
  assert.deepEqual(o10[0], o10[o10.length - 1])
  // 超限：不截断、不降采样、不静默改 rootStyle
  const eNone = expectInvalid(() => validateInternalGear({ module: 3, teeth: 120, pointsPerFlank: 16 }, { mode: 'profile', rootStyle: 'none' }), 'PROFILE_VERTEX_LIMIT_EXCEEDED', 'z120 P16 none')
  assert.ok(eNone.message.includes('4321') && eNone.message.includes('4000'))
  const eFillet = expectInvalid(() => validateInternalGear({ module: 3, teeth: 120, pointsPerFlank: 16 }, { mode: 'profile', rootStyle: 'fillet' }), 'PROFILE_VERTEX_LIMIT_EXCEEDED', 'z120 P16 fillet')
  assert.ok(eFillet.message.includes('5041') && eFillet.message.includes('4000'))
  expectInvalid(() => internalGearOutline({ module: 3, teeth: 120, pointsPerFlank: 16 }, { mode: 'profile', rootStyle: 'none' }), 'PROFILE_VERTEX_LIMIT_EXCEEDED', 'z120 P16 outline none')
  expectInvalid(() => internalGearOutline({ module: 3, teeth: 120, pointsPerFlank: 16 }, { mode: 'profile', rootStyle: 'fillet' }), 'PROFILE_VERTEX_LIMIT_EXCEEDED', 'z120 P16 outline fillet')
  // simplified 不建轮廓、不检查该预算（P16 z120 仍可用）
  const simp = validateInternalGear({ module: 3, teeth: 120, pointsPerFlank: 16 }, { mode: 'simplified' })
  assert.equal(simp.profileFeasible, false)
  assert.equal(simp.vertexCount, null)
  // z120 P10 none 2881 ok
  assert.equal(validateInternalGear({ module: 3, teeth: 120, pointsPerFlank: 10 }, { mode: 'profile', rootStyle: 'none' }).vertexCount, 2881)
})

test('GEOM-50-006 extreme module sizes m=1e-6 / 1e-200 / 10000: z120 P4 none/fillet profiles stay finite, simple, within [ra,rf] (no underflow, no scale-dependent self-intersection false positive)', () => {
  for (const m of [1e-6, 1e-200, 10000]) {
    for (const rs of ['none', 'fillet']) {
      const params = { module: m, teeth: 120, pointsPerFlank: 4 }
      const ctx = { mode: 'profile', rootStyle: rs }
      const g = validateInternalGear(params, ctx)
      const pts = internalGearOutline(params, ctx)
      assert.equal(g.vertexCount, 1 + 120 * (2 * 4 + (rs === 'fillet' ? 10 : 4)))
      assert.equal(pts.length, g.vertexCount)
      assertClosedSimple(pts, `internal m=${m} z120 P4 ${rs}`)
      const tolR = 1e-9 * Math.max(1, g.rf)
      for (const [x, y] of pts) {
        const r = Math.hypot(x, y)
        assert.ok(r >= g.ra - tolR && r <= g.rf + tolR, `m=${m} ${rs}: 顶点半径 ${r} 超出 [${g.ra},${g.rf}]`)
      }
      assertClose(g.df / g.d, 122.5 / 120, 1e-12, '形状比例与 m 无关（z120: df/d=(z+2.5)/z=122.5/120）')
    }
  }
})

test('GEOM-50-006 key/schema typing: unknown → UNKNOWN_GEAR_PARAM; known cross-type → PARAM_NOT_APPLICABLE even 0/null; rootStyle/mode misuse; optional keys normalized', () => {
  // internalGear 禁用已知键（含中性值）
  for (const [key, value] of [['helixAngle', 0], ['hand', null], ['hand', 'left'], ['bore', 0], ['bore', 30], ['hubDiameter', 50], ['hubWidth', 8], ['keyway', false], ['keywayWidth', 5], ['keywayDepth', 2]]) {
    expectInvalid(() => validateInternalGear({ [key]: value }), 'PARAM_NOT_APPLICABLE', `internal ${key}=${String(value)}`)
  }
  // 未知键 / 别名 / 顶层控制键塞进 params
  for (const key of ['spiralAngle', 'gearType', 'subtype', 'pressure_angle', 'wide', 'process', 'mode', 'rootStyle', 'remember', 'defaultProcess', 'redrawHandles', 'mn', 'alphaN']) {
    expectInvalid(() => validateInternalGear({ [key]: 1 }), 'UNKNOWN_GEAR_PARAM', `internal unknown ${key}`)
  }
  // rootStyle 适用性
  expectInvalid(() => validateInternalGear({ module: 3, teeth: 40 }, { mode: 'profile', rootStyle: 'trochoid' }), 'ROOT_STYLE_NOT_APPLICABLE', 'internal trochoid')
  // 顶层控制键塞进 params：冻结 F-50-01 要求 UNKNOWN_GEAR_PARAM（context 才是控制面）
  expectInvalid(() => validateInternalGear({ module: 3, teeth: 40, rootStyle: 'trochoid' }), 'UNKNOWN_GEAR_PARAM', 'internal rootStyle in params')
  expectInvalid(() => validateInternalGear({ module: 3, teeth: 40, mode: 'simplified' }), 'UNKNOWN_GEAR_PARAM', 'internal mode in params')
  expectInvalid(() => validateInternalGear({ module: 3, teeth: 40, process: 'cutting' }), 'UNKNOWN_GEAR_PARAM', 'internal process in params')
  expectInvalid(() => validateInternalGear({ module: 3, teeth: 40 }, { mode: 'simplified', rootStyle: 'fillet' }), 'ROOT_STYLE_NOT_APPLICABLE', 'internal simplified fillet')
  expectInvalid(() => validateInternalGear({ module: 3, teeth: 40 }, { mode: 'simplified', rootStyle: 'trochoid' }), 'ROOT_STYLE_NOT_APPLICABLE', 'internal simplified trochoid')
  assert.equal(validateInternalGear({ module: 3, teeth: 40 }, { mode: 'simplified', rootStyle: 'none' }).rootStyle, 'none')
  expectInvalid(() => validateInternalGear({ module: 3, teeth: 40 }, { mode: 'auto' }), 'INVALID_MODE')
  expectInvalid(() => validateInternalGear({ module: 3, teeth: 40 }, { rootStyle: 'auto' }), 'INVALID_ROOT_STYLE')
  expectInvalid(() => validateInternalGear({ module: 3, teeth: 40 }, { process: 'auto' }), 'INVALID_PROCESS')
  // 可选键归一化（不参与几何）
  const g = validateInternalGear({ module: 3, teeth: 40, accuracyGrade: '  8-8-7 GB/T 10095.1 ', table: false, centerDistance: 60, mateTeeth: 30, label: true }, { process: 'additive' })
  assert.equal(g.accuracyGrade, '8-8-7 GB/T 10095.1')
  assert.equal(g.params.table, false)
  assert.deepEqual(g.params.centerDistance, 60)
  assert.equal(g.params.mateTeeth, 30)
  assert.equal(g.params.label, true)
  // 表义务（按 context.process）：mode-only/machining/cutting 必须 table；additive 允许省略；table:false+tablePosition → TABLE_DISABLED
  expectInvalid(() => validateInternalGear({ table: false }, { process: null }), 'TABLE_REQUIRED', 'internal table mode-only')
  expectInvalid(() => validateInternalGear({ table: false }, { process: 'cutting' }), 'TABLE_REQUIRED', 'internal table cutting')
  expectInvalid(() => validateInternalGear({ table: false, tablePosition: [10, 10] }, { process: 'additive' }), 'TABLE_DISABLED', 'internal table disabled')
  assert.equal(validateInternalGear({ table: false }, { process: 'additive' }).params.table, false)
  for (const bad of ['', '13', '8-13', 'x', 8, null, '8-8-7 GB/T 10095.1 extra']) {
    expectInvalid(() => validateInternalGear({ accuracyGrade: bad }), 'INVALID_ACCURACY_GRADE', `accuracyGrade=${String(bad)}`)
  }
  expectInvalid(() => validateInternalGear({ tablePosition: [1] }), 'INVALID_TABLE_POSITION')
  expectInvalid(() => validateInternalGear({ tablePosition: [1, NaN] }), 'INVALID_TABLE_POSITION')
  expectInvalid(() => validateInternalGear({ centerDistance: 0 }), 'INVALID_CENTER_DISTANCE')
  expectInvalid(() => validateInternalGear({ mateTeeth: 5 }), 'INVALID_MATE_TEETH')
  expectInvalid(() => validateInternalGear({ label: 'true' }), 'INVALID_LABEL')
})

test('GEOM-50-006 inputs are not mutated (deep-frozen params/context) and results deterministic', () => {
  const params = deepFreeze({ module: 3, teeth: 40, pressureAngle: 20, profileShift: 0 })
  const ctx = deepFreeze({ mode: 'profile', rootStyle: 'fillet' })
  const a = validateInternalGear(params, ctx)
  const b = validateInternalGear(params, ctx)
  assert.deepEqual(a, b)
  assert.deepEqual(internalGearOutline(params, ctx), internalGearOutline(params, ctx))
  assert.deepEqual(a.warnings[0], b.warnings[0])
  assert.equal(a.params.profileShift, 0)
  // 新模块不修改外齿核心导出（函数仍可用、默认不变）
  const og = validateGear({ module: 2, teeth: 20, pressureAngle: 20, profileShift: 0, helixAngle: 0 })
  assert.equal(og.params.mode, 'profile')
})

// --------------------------------------------------------------------------- 齿条基本几何与黄金值（RACK-50-001）

test('RACK-50-001 rack golden m=2 N=10 α=20°: p=6.2831853072, s=π, e=π three groups independently; ha=2 hf=2.5 ρ=0.76 W=62.8318530718 H=6.5 yBottom=−4.5 uTip0/δ/uFlat/sa', () => {
  const g = validateRack({ module: 2, teeth: 10, pressureAngle: 20 })
  const o = oracleRack(2, 10, 20)
  assert.equal(g.type, 'rack')
  assert.equal(g.mode, 'profile')
  assert.equal(g.rootStyle, 'none')
  assert.equal(g.rootStyleRequested, 'none')
  assert.equal(g.degradedFromTrochoid, false)
  assert.equal(g.profileFeasible, true)
  assert.equal(g.feasible, true)
  assert.equal(g.teeth, 10)
  // 三组：齿距 p / 齿厚 s / 齿槽宽 e 各自独立断言（≤1e-6）
  assertClose(g.p, 6.283185307179586, 1e-6, '齿距 p=πm')
  assertClose(g.p, 2 * Math.PI, 1e-12, 'p=2π')
  assertClose(g.s, 3.141592653589793, 1e-6, '齿厚 s=πm/2')
  assertClose(g.e, 3.141592653589793, 1e-6, '齿槽宽 e=πm/2')
  assertClose(g.s, Math.PI, 1e-12, 's=π')
  assertClose(g.e, Math.PI, 1e-12, 'e=π')
  assertClose(g.s + g.e, g.p, 1e-12, 's+e=p')
  assertClose(g.s, g.e, 1e-12, '标准对称直齿条 s=e')
  assertClose(g.ha, 2, 1e-12, 'ha=m')
  assertClose(g.hf, 2.5, 1e-12, 'hf=1.25m')
  assertClose(g.rho, 0.76, 1e-12, 'ρ=0.38m')
  assertClose(g.W, 62.83185307179586, 1e-6, 'W=Nπm')
  assertClose(g.H, 6.5, 1e-12, 'H=3.25m')
  assertClose(g.yBottom, -4.5, 1e-12, 'yBottom=−2.25m')
  assertClose(g.backHeight, 2, 1e-12, 'backHeight=m')
  assertClose(g.uTip0, 0.8428558582624919, 1e-9, 'u_tip0')
  assertClose(g.delta, 0.5321577290393795, 1e-9, 'δ')
  assertClose(g.uFlat, 0.31069812922311235, 1e-9, 'uFlat')
  assertClose(g.sa, 0.6213962584462247, 1e-9, 'sa=2uFlat')
  assertClose(g.sa, 0.6213962584, 1e-6, 'sa ≤1e-6 冻结容差')
  assert.equal(g.vertexCount, 205)
  assert.deepEqual(g.warningCodes, [])
  for (const key of ['p', 'W', 'ha', 'hf', 'rho', 'backHeight', 'H', 'yBottom', 's', 'e', 'uTip0', 'delta', 'uFlat', 'sa']) {
    assertClose(g[key], o[key], key === 'uFlat' || key === 'sa' || key === 'delta' ? 1e-9 : 1e-12, `oracle ${key}`)
  }
  // 旧的/其他类型派生别名不得出现
  for (const alias of ['overallWidth', 'overallHeight', 'bottomY', 'arcInset', 'xMin', 'UNDERCUT_RISK', 'd', 'da', 'df', 'db', 'rb', 'ra', 'rf', 'alphaTipDeg', 'gammaTipDeg']) {
    assert.equal(alias in g, false, `rack 结果不得含外齿/别名派生字段 ${alias}`)
  }
})

test('RACK-50-001/004 independent y=0 intersection measurement: 2N crossings → tooth thickness s, full slot width e (N−1 slots), pitch p from tooth centers/left/right flank spacing', () => {
  const g = validateRack({ module: 2, teeth: 10, pressureAngle: 20 })
  const o = oracleRack(2, 10, 20)
  const pts = rackOutline({ module: 2, teeth: 10, pressureAngle: 20 })
  const xs = horizontalCrossings(pts, 0)
  // 在分度线 y=0 上：轮廓只由 2N 条直齿侧穿过（竖边只到根线 y=−hf=−2.5，不到 y=0；根线/齿顶线是水平线不穿 y=0）
  assert.equal(xs.length, 2 * 10, 'y=0 与轮廓交点数 = 每齿两直侧 = 2N = 20')
  assertClose(xs[0], o.toothCenter(0) - o.s / 2, 1e-9, '首个交点=齿 0 左齿侧 x0−s/2')
  assertClose(xs[xs.length - 1], o.toothCenter(9) + o.s / 2, 1e-9, '末个交点=齿 9 右齿侧 x9+s/2')
  const thickness = []
  const centers = []
  for (let i = 0; i < 10; i += 1) {
    const left = xs[2 * i]
    const right = xs[2 * i + 1]
    assertClose(right - left, g.s, 1e-9, `齿 ${i} 分度线齿厚（y=0 交线宽）`)
    assertClose(right - left, o.s, 1e-9, `oracle 齿厚 ${i}`)
    assertClose((left + right) / 2, o.toothCenter(i), 1e-9, `齿 ${i} 中心 x_i`)
    thickness.push(right - left)
    centers.push((left + right) / 2)
  }
  const slots = []
  for (let i = 0; i < 9; i += 1) {
    const rightOfToothI = xs[2 * i + 1]
    const leftOfToothI1 = xs[2 * i + 2]
    const width = leftOfToothI1 - rightOfToothI
    assertClose(width, g.e, 1e-9, `槽 ${i + 1} 分度线齿槽宽`)
    assertClose(width, o.e, 1e-9, `oracle 槽宽 ${i + 1}`)
    slots.push(width)
  }
  const pitchesFromCenters = []
  for (let i = 0; i < 9; i += 1) pitchesFromCenters.push(centers[i + 1] - centers[i])
  const pitchesFromRightFlanks = []
  for (let i = 0; i < 9; i += 1) pitchesFromRightFlanks.push(xs[2 * i + 3] - xs[2 * i + 1])
  const pitchesFromLeftFlanks = []
  for (let i = 0; i < 9; i += 1) pitchesFromLeftFlanks.push(xs[2 * i + 2] - xs[2 * i])
  const mean = (a) => a.reduce((x, y) => x + y, 0) / a.length
  assertClose(mean(pitchesFromCenters), 6.283185307179586, 1e-9, '齿距 p（齿中心间距均值）')
  assertClose(mean(pitchesFromRightFlanks), 6.283185307179586, 1e-9, '齿距 p（右齿侧交点间距均值）')
  assertClose(mean(pitchesFromLeftFlanks), 6.283185307179586, 1e-9, '齿距 p（左齿侧交点间距均值）')
  for (const v of pitchesFromCenters) assertClose(v, g.p, 1e-9, '相邻齿距累积逐项=p')
  assertClose(mean(thickness), 3.141592653589793, 1e-6, '分度线实测齿厚三组之一')
  assertClose(mean(slots), 3.141592653589793, 1e-6, '分度线实测齿槽宽三组之二')
  assertClose(10 * thickness[0] + 9 * slots[0], g.W - g.p / 2, 1e-9, '总宽 = 齿厚总和+齿间槽宽总和+两端边界半槽(p/4×2)')
})

// --------------------------------------------------------------------------- 齿条闭合轮廓（RACK-50-002/003）

function rackFilletCenters(o, mInfo) {
  const centers = []
  for (let i = 0; i < o.N; i += 1) {
    const xi = mInfo.toothCenter(i)
    centers.push({ i, side: 'R', x: xi + o.uFlat, y: o.ha - o.rho })
    centers.push({ i, side: 'L', x: xi - o.uFlat, y: o.ha - o.rho })
  }
  return centers
}

function assertRackOutlineProperties(params, ctx, opts = {}) {
  const m = params.module ?? 2
  const N = params.teeth ?? 10
  const alphaDeg = params.pressureAngle ?? 20
  const P = params.pointsPerFlank ?? 8
  const g = validateRack(params, ctx)
  const o = { ...oracleRack(m, N, alphaDeg), N }
  const pts = rackOutline(params, ctx)
  const expected = 5 + N * (2 * P + 4)
  assert.equal(g.vertexCount, expected, 'meta vertexCount = 5+N(2P+4)')
  assert.equal(pts.length, expected, '轮廓点数（含闭合尾点）')
  assertClosedSimple(pts, `rack m${m} N${N} P${P}`)
  const unique = pts.slice(0, -1)
  const tol = 1e-9 * Math.max(1, o.W, o.H)
  const tolY = 1e-9 * Math.max(1, o.H, o.ha, o.hf)
  const tolRho = 1e-9 * Math.max(1, o.rho)
  // 包围盒 / 点序起止
  const xsAll = unique.map((p) => p[0])
  const ysAll = unique.map((p) => p[1])
  assertClose(Math.min(...xsAll), -o.W / 2, 1e-9, 'bbox minX=−W/2')
  assertClose(Math.max(...xsAll), o.W / 2, 1e-9, 'bbox maxX=+W/2')
  assertClose(Math.min(...ysAll), o.yBottom, 1e-12, 'bbox minY=yBottom')
  assertClose(Math.max(...ysAll), o.ha, 1e-12, 'bbox maxY=+ha')
  assertClose(Math.max(...xsAll) - Math.min(...xsAll), o.W, 1e-9, '总宽 W')
  assertClose(Math.max(...ysAll) - Math.min(...ysAll), o.H, 1e-9, '总高 H=3.25m')
  assert.deepEqual(pts[0], [-o.W / 2, o.yBottom], '起点=左下齿背底角')
  assert.deepEqual(pts[1], [o.W / 2, o.yBottom], '第 2 点=右下底角（底边水平向右）')
  assert.deepEqual(pts[2], [o.W / 2, -o.hf], '第 3 点=右边界槽底中点（沿右侧边向上）')
  // 齿顶平台：|y−ha|≤tolY 的连续顶点段，恰 N 段、每段 2 个不同顶点
  const atTop = unique.map((p) => Math.abs(p[1] - o.ha) <= tolY)
  const runs = []
  for (let i = 0; i < unique.length; i += 1) {
    if (atTop[i] && !atTop[(i - 1 + unique.length) % unique.length]) {
      const run = [i]
      let j = (i + 1) % unique.length
      while (j !== i && atTop[j]) {
        run.push(j)
        j = (j + 1) % unique.length
      }
      runs.push(run)
    }
  }
  assert.equal(runs.length, N, `齿顶平台段数应恰为 N=${N}`)
  const flatCenters = []
  for (const run of runs) {
    assert.equal(run.length, 2, '每个齿顶平台应恰有 2 个不同顶点（水平齿顶线）')
    const p0 = unique[run[0]]
    const p1 = unique[run[1]]
    const width = Math.abs(p0[0] - p1[0])
    assertClose(width, o.sa, 1e-9, '齿顶平厚 = sa = 2uFlat')
    flatCenters.push((p0[0] + p1[0]) / 2)
    // 遍历顺序：顶平右端 → 左端
    assert.ok(p0[0] > p1[0], '齿顶线从右向左')
  }
  flatCenters.sort((a, b) => a - b)
  for (let i = 0; i < N; i += 1) assertClose(flatCenters[i], o.toothCenter(i), 1e-9, `第 ${i} 个齿顶平台中心=x_i`)
  // 根线顶点 ≥2N（实际 = 2N+2：两边界槽底 + 每齿左右根角）
  const rootVertexIdx = []
  for (let i = 0; i < unique.length; i += 1) if (Math.abs(unique[i][1] + o.hf) <= tolY) rootVertexIdx.push(i)
  assert.equal(rootVertexIdx.length, 2 * N + 2, '根线 y=−hf 上顶点数=2N+2（含两侧边界槽底）')
  // 根线边（两端点都在 y=−hf 的水平边）恰 N+1 条；边界半槽两条 + 齿间槽 N−1 条
  const rootEdges = []
  for (let i = 0; i < unique.length; i += 1) {
    const a = unique[i]
    const b = unique[(i + 1) % unique.length]
    if (Math.abs(a[1] + o.hf) <= tolY && Math.abs(b[1] + o.hf) <= tolY && Math.abs(a[1] - b[1]) <= 1e-12) {
      rootEdges.push(Math.abs(b[0] - a[0]))
    }
  }
  assert.equal(rootEdges.length, N + 1, '根线水平边数=N+1')
  if (N >= 2) {
    const sortedRootEdges = [...rootEdges].sort((a, b) => a - b)
    assertClose(sortedRootEdges[0], o.p / 2 - o.uRoot, 1e-9, '边界半槽根线宽 p/2−u_root')
    assertClose(sortedRootEdges[1], o.p / 2 - o.uRoot, 1e-9, '边界半槽根线宽（另一侧）')
    for (let i = 2; i < rootEdges.length; i += 1) assertClose(sortedRootEdges[i], o.p - 2 * o.uRoot, 1e-9, '齿间槽底宽 p−2u_root')
  }
  // 非水平/非竖直边 = 2N 条长直齿侧（长度≈2.25m 量级） + 2N·P 条短圆角弦（长≤2ρ·sin(step/2)≤0.12m）。
  // 用长度 > 0.5m 独立区分直齿侧与圆角弦；直侧每齿左右各一，斜率 |du/dy|=tanα，落在直线 u±y tanα∓s/2=0 上。
  const slanted = []
  for (let i = 0; i < unique.length; i += 1) {
    const a = unique[i]
    const b = unique[(i + 1) % unique.length]
    const dx = b[0] - a[0]
    const dy = b[1] - a[1]
    if (Math.abs(dy) <= 1e-12) continue // 水平
    if (Math.abs(dx) <= 1e-12) continue // 竖直
    slanted.push({ i, a, b, dx, dy, length: Math.hypot(dx, dy) })
  }
  const oblique = slanted.filter((e) => e.length > 0.5 * m)
  const arcChords = slanted.filter((e) => e.length <= 0.5 * m)
  assert.equal(oblique.length, 2 * N, '斜直边数=2N（每齿左右各一条直侧，直侧不插点）')
  assert.equal(arcChords.length, 2 * N * P, '圆角弦边数=2N·P（每圆角 P 段），其余斜边只可能来自圆角细分')
  // 每条圆角弦两端必须在同一理论圆角圆上（即不存在隐藏在斜边里的其他曲线）
  for (const e of arcChords) {
    let sameCircle = false
    for (let i = 0; i < N && !sameCircle; i += 1) {
      const xi = o.toothCenter(i)
      for (const c of [{ x: xi + o.uFlat, y: o.ha - o.rho }, { x: xi - o.uFlat, y: o.ha - o.rho }]) {
        if (Math.abs(Math.hypot(e.a[0] - c.x, e.a[1] - c.y) - o.rho) <= tolRho && Math.abs(Math.hypot(e.b[0] - c.x, e.b[1] - c.y) - o.rho) <= tolRho) sameCircle = true
      }
    }
    assert.ok(sameCircle, '短斜边必须是同一圆角圆上的弦')
  }
  const flankSides = { R: 0, L: 0 }
  for (const e of oblique) {
    const midX = (e.a[0] + e.b[0]) / 2
    // 最近齿中心
    let nearest = 0
    for (let i = 1; i < N; i += 1) if (Math.abs(o.toothCenter(i) - midX) < Math.abs(o.toothCenter(nearest) - midX)) nearest = i
    const xi = o.toothCenter(nearest)
    const ua = e.a[0] - xi
    const ub = e.b[0] - xi
    const ya = e.a[1]
    const yb = e.b[1]
    const slope = Math.abs((ub - ua) / (yb - ya))
    assertClose(slope, Math.tan(o.alpha), 1e-9, '直侧 |du/dy|=tanα')
    assertClose(Math.atan(slope) * RAD, alphaDeg, 1e-9, '直侧与 y 轴夹角=α')
    const onRight = Math.abs(ua + ya * Math.tan(o.alpha) - o.s / 2) <= tol && Math.abs(ub + yb * Math.tan(o.alpha) - o.s / 2) <= tol
    const onLeft = Math.abs(ua - ya * Math.tan(o.alpha) + o.s / 2) <= tol && Math.abs(ub - yb * Math.tan(o.alpha) + o.s / 2) <= tol
    assert.ok(onRight !== onLeft, '斜边只能是右齿侧或左齿侧之一')
    if (onRight) {
      flankSides.R += 1
      assert.ok(ua > ub && ya < yb, '右齿侧：自根角向左上到切点')
      assertClose(ua, o.uRoot, 1e-9, '右根角 u=+u_root')
      assertClose(ya, -o.hf, 1e-12, '右根角 y=−hf')
      assertClose(ub, o.flankR[0], 1e-9, '右切侧 u')
      assertClose(yb, o.flankR[1], 1e-9, '右切侧 y')
    } else {
      flankSides.L += 1
      assert.ok(ua > ub && ya > yb, '左齿侧：自切点向左下到根角')
      assertClose(ub, -o.uRoot, 1e-9, '左根角 u=−u_root')
      assertClose(yb, -o.hf, 1e-12, '左根角 y=−hf')
      assertClose(ua, o.flankL[0], 1e-9, '左切侧 u')
      assertClose(ya, o.flankL[1], 1e-9, '左切侧 y')
    }
  }
  assert.deepEqual(flankSides, { R: N, L: N }, '左右直齿侧各 N 条')
  // 圆角弧：2N 个理论圆心，每个恰 P+1 个轮廓顶点在其半径 ρ 圆上；三点定圆半径=ρ、圆心=理论圆心
  const centers = rackFilletCenters(o, { toothCenter: o.toothCenter })
  const onCircleIdx = centers.map(() => [])
  let arcPointCount = 0
  for (let vi = 0; vi < unique.length; vi += 1) {
    const [x, y] = unique[vi]
    let best = -1
    let bestErr = Infinity
    for (let ci = 0; ci < centers.length; ci += 1) {
      const c = centers[ci]
      const err = Math.abs(Math.hypot(x - c.x, y - c.y) - o.rho)
      if (err < bestErr) {
        bestErr = err
        best = ci
      }
    }
    if (bestErr <= tolRho) {
      onCircleIdx[best].push(vi)
      arcPointCount += 1
      continue
    }
    // 不属于任何圆角弧的顶点必须落在直线基元上（底边/侧边/根线/齿顶线/直齿侧）
    const onBottom = Math.abs(y - o.yBottom) <= tolY
    const onRoot = Math.abs(y + o.hf) <= tolY
    const onTop = Math.abs(y - o.ha) <= tolY
    const onSide = Math.abs(Math.abs(x) - o.W / 2) <= tol
    let onFlank = false
    for (let i = 0; i < N; i += 1) {
      const u = x - o.toothCenter(i)
      if (Math.abs(u + y * Math.tan(o.alpha) - o.s / 2) <= tol || Math.abs(u - y * Math.tan(o.alpha) + o.s / 2) <= tol) {
        onFlank = true
        break
      }
    }
    assert.ok(onBottom || onRoot || onTop || onSide || onFlank, `顶点 ${vi} (${x},${y}) 既不在圆角圆上也不在直线基元上（含未知曲线/渐开线即失败）`)
  }
  assert.equal(arcPointCount, 2 * N * (P + 1), '圆角弧顶点总数=2N(P+1)（每圆角 P 段、P+1 个顶点）')
  for (let ci = 0; ci < centers.length; ci += 1) assert.equal(onCircleIdx[ci].length, P + 1, `圆心 ${ci} 对应圆角顶点数=P+1`)
  // 逐个圆角：等角采样、相切残差、三点定圆
  const stepAngle = (Math.PI / 2 - o.alpha) / P
  for (let i = 0; i < N; i += 1) {
    const xi = o.toothCenter(i)
    const cR = { x: xi + o.uFlat, y: o.ha - o.rho }
    const cL = { x: xi - o.uFlat, y: o.ha - o.rho }
    const ptsR = onCircleIdx[2 * i].map((vi) => unique[vi])
    const ptsL = onCircleIdx[2 * i + 1].map((vi) => unique[vi])
    assert.equal(ptsR.length, P + 1)
    assert.equal(ptsL.length, P + 1)
    // 等角：右 α→90°；左 90°→180°−α
    const angR = ptsR.map(([x, y]) => Math.atan2(y - cR.y, x - cR.x)).sort((a, b) => a - b)
    const angL = ptsL.map(([x, y]) => Math.atan2(y - cL.y, x - cL.x)).sort((a, b) => a - b)
    for (let j = 0; j <= P; j += 1) {
      assertClose(angR[j], o.alpha + j * stepAngle, 1e-11, `齿 ${i} 右圆角第 ${j} 点参数角`)
      assertClose(angL[j], Math.PI / 2 + j * stepAngle, 1e-11, `齿 ${i} 左圆角第 ${j} 点参数角`)
    }
    // 切点/端点实际轮廓坐标 = 冻结理论值
    const nearPoint = (arr, want, tolP, what) => assert.ok(arr.some(([x, y]) => Math.hypot(x - want[0], y - want[1]) <= tolP), `${what}: 轮廓缺少 (${want})`)
    nearPoint(ptsR, [xi + o.flankR[0], o.flankR[1]], 1e-9, `齿 ${i} 右切侧`)
    nearPoint(ptsR, [xi + o.uFlat, o.ha], 1e-9, `齿 ${i} 右切顶`)
    nearPoint(ptsL, [xi - o.flankR[0], o.flankR[1]], 1e-9, `齿 ${i} 左切侧`)
    nearPoint(ptsL, [xi - o.uFlat, o.ha], 1e-9, `齿 ${i} 左切顶`)
    // 三点定圆（独立外接圆公式）：半径 = ρ，圆心 = 理论圆心
    for (const [ptsOnArc, expectedCenter] of [[ptsR, cR], [ptsL, cL]]) {
      const triple = [...ptsOnArc].sort((a, b) => Math.atan2(a[1] - expectedCenter.y, a[0] - expectedCenter.x) - Math.atan2(b[1] - expectedCenter.y, b[0] - expectedCenter.x))
      const cc = circumcircle(triple[0], triple[1], triple[2])
      assertClose(cc.r, 0.38 * m, 1e-9, '三点定圆半径=ρ=0.38m')
      assert.ok(Math.hypot(cc.cx - expectedCenter.x, cc.cy - expectedCenter.y) <= 1e-8, '三点定圆圆心=理论圆心')
    }
    // 实际轮廓相邻顶点求相切残差：在 T_R / T_L / 右切顶 / 左切顶 四处
    const idxOfPoint = (wantX, wantY, tolP = 1e-9) => unique.findIndex(([x, y]) => Math.hypot(x - wantX, y - wantY) <= tolP)
    const iTR = idxOfPoint(xi + o.flankR[0], o.flankR[1])
    const iTL = idxOfPoint(xi - o.flankR[0], o.flankR[1])
    const iTopR = idxOfPoint(xi + o.uFlat, o.ha)
    const iTopL = idxOfPoint(xi - o.uFlat, o.ha)
    assert.ok(iTR >= 0 && iTL >= 0 && iTopR >= 0 && iTopL >= 0)
    const unit = (dx, dy) => {
      const l = Math.hypot(dx, dy)
      return [dx / l, dy / l]
    }
    const angleBetween = (u, v) => Math.acos(Math.max(-1, Math.min(1, u[0] * v[0] + u[1] * v[1])))
    // 右切顶：圆角切向（增加参数角）= rot90(P−C)；顶边方向 = 下一点(top-left)−top-right
    const uTopRIncoming = unit(unique[(iTopR + 1) % unique.length][0] - unique[iTopR][0], unique[(iTopR + 1) % unique.length][1] - unique[iTopR][1])
    const tanTopR = unit(-(unique[iTopR][1] - cR.y), unique[iTopR][0] - cR.x)
    assert.ok(angleBetween(uTopRIncoming, tanTopR) <= 1e-6, `齿 ${i} 右圆角-齿顶切线残差 ≤1e-6 rad`)
    assert.ok(Math.abs(Math.hypot(unique[iTopR][0] - cR.x, unique[iTopR][1] - cR.y) - o.rho) <= 1e-9, '右切顶半径=ρ')
    // 右切侧：flank 入边方向 = T_R − 前一点(root corner)；圆角切向 = rot90(T_R−C)
    const prevTR = unique[(iTR - 1 + unique.length) % unique.length]
    const uFlankIn = unit(unique[iTR][0] - prevTR[0], unique[iTR][1] - prevTR[1])
    const tanTR = unit(-(unique[iTR][1] - cR.y), unique[iTR][0] - cR.x)
    assert.ok(angleBetween(uFlankIn, tanTR) <= 1e-6, `齿 ${i} 右圆角-右齿侧切线残差 ≤1e-6 rad`)
    assert.ok(Math.abs(Math.hypot(unique[iTR][0] - cR.x, unique[iTR][1] - cR.y) - o.rho) <= 1e-9, '右切侧半径=ρ')
    // 左切顶：入边方向 = top-left − top-right；圆角切向（增加参数角）= rot90(topLeft−C_L)
    const prevTopL = unique[(iTopL - 1 + unique.length) % unique.length]
    const uTopLIncoming = unit(unique[iTopL][0] - prevTopL[0], unique[iTopL][1] - prevTopL[1])
    const tanTopL = unit(-(unique[iTopL][1] - cL.y), unique[iTopL][0] - cL.x)
    assert.ok(angleBetween(uTopLIncoming, tanTopL) <= 1e-6, `齿 ${i} 左圆角-齿顶切线残差 ≤1e-6 rad`)
    // 左切侧：出边方向 = 下一点(left root corner) − T_L；圆角切向（增加参数角）= rot90(T_L−C_L)
    const nextTL = unique[(iTL + 1) % unique.length]
    const uFlankOut = unit(nextTL[0] - unique[iTL][0], nextTL[1] - unique[iTL][1])
    const tanTL = unit(-(unique[iTL][1] - cL.y), unique[iTL][0] - cL.x)
    assert.ok(angleBetween(uFlankOut, tanTL) <= 1e-6, `齿 ${i} 左圆角-左齿侧切线残差 ≤1e-6 rad`)
    // 解析相切距离残差：圆心到齿顶线 / 到齿侧直线（独立直线方程）的距离都应=ρ
    const distTopR = Math.abs(o.ha - cR.y)
    const distTopL = Math.abs(o.ha - cL.y)
    assertClose(distTopR, o.rho, 1e-12, '圆心到齿顶线距离=ρ')
    assertClose(distTopL, o.rho, 1e-12, '圆心到齿顶线距离=ρ')
    const norm = Math.sqrt(1 + Math.tan(o.alpha) ** 2)
    const distFlankR = Math.abs((cR.x - xi) + cR.y * Math.tan(o.alpha) - o.s / 2) / norm
    const distFlankL = Math.abs((cL.x - xi) - cL.y * Math.tan(o.alpha) + o.s / 2) / norm
    assertClose(distFlankR, o.rho, 1e-9, '右圆心到右齿侧直线距离=ρ')
    assertClose(distFlankL, o.rho, 1e-9, '左圆心到左齿侧直线距离=ρ')
    // 左右镜像：右圆角点集关于 x=xi 的镜像 == 左圆角点集
    for (const [x, y] of ptsR) {
      assert.ok(ptsL.some(([lx, ly]) => Math.hypot(lx - (2 * xi - x), ly - y) <= 1e-9), `齿 ${i} 左右圆角不镜像`)
    }
  }
  return { g, o, pts, unique, runs, centers, rootEdges, oblique }
}

test('RACK-50-002/003 golden outline m2 N10 α20 P8: V=205 single closed CCW simple; bbox W×H; 10 top flats width sa; 22 root vertices/11 root-line edges; endpoints/point order frozen', () => {
  const r = assertRackOutlineProperties({ module: 2, teeth: 10, pressureAngle: 20 })
  assert.equal(r.pts.length, 205)
  assert.equal(r.runs.length, 10)
  assert.equal(r.g.W > r.g.H, true, 'N10: W>H（长边为齿距方向）')
  assert.equal(r.o.sa, r.g.sa)
})

test('RACK-50-002/003 straight flanks: exactly 2N=20 oblique edges, only endpoints (no inserted points), |du/dy|=tan20°, right u+y tanα=s/2, left u−y tanα=−s/2, mirrored', () => {
  // 属性已在 assertRackOutlineProperties 内逐条断言；这里再作独立显式统计
  const r = assertRackOutlineProperties({ module: 2, teeth: 10, pressureAngle: 20 })
  assert.equal(r.oblique.length, 20)
  const angles = r.oblique.map((e) => Math.atan(Math.abs(e.dx / e.dy)) * RAD)
  for (const a of angles) assertClose(a, 20, 1e-9, '斜边与 y 轴夹角 20°')
  assert.equal(angles.length, 20)
})

test('RACK-50-002/004 fillet arcs: 2N arcs radius ρ=0.76 exactly tangent to top line & straight flank; three-point circumcircle radius 0.76; equal-angle P segments; mirror; every vertex on line/arc primitive (no involute)', () => {
  const r = assertRackOutlineProperties({ module: 2, teeth: 10, pressureAngle: 20 })
  assert.equal(r.centers.length, 20)
  // 额外：三点定圆的半径误差 ≤1e-9、每圆角顶点数=P+1=9 已在属性函数逐齿断言
  const sampleArc = circumcircle(r.pts[6], r.pts[7], r.pts[8])
  assertClose(sampleArc.r, 0.76, 1e-9, '黄金右圆角三点定圆半径')
  assert.ok(Math.hypot(sampleArc.cx - (r.o.toothCenter(9) + 0.31069812922311235), sampleArc.cy - 1.24) <= 1e-9, '黄金齿 9 右圆角圆心 (xi+uFlat, ha−ρ)')
})

test('RACK-50-003/004 pointsPerFlank 4→16: counts 125→365, continuous geometry invariant (same primitives/meta; sagitta decreases ~1/P²), hash-irrelevant here', () => {
  const results = []
  for (const P of [4, 8, 16]) {
    const r = assertRackOutlineProperties({ module: 2, teeth: 10, pressureAngle: 20, pointsPerFlank: P })
    assert.equal(r.pts.length, 5 + 10 * (2 * P + 4))
    for (const key of ['p', 'W', 'H', 's', 'e', 'ha', 'hf', 'rho', 'backHeight', 'uFlat', 'delta', 'uTip0', 'sa', 'yBottom']) {
      assertClose(r.g[key], results[0] ? results[0].g[key] : r.g[key], 0, `P=${P} 元数据 ${key} 与 P=4 相同`)
    }
    // 实测弦高（相邻弧点弦中点到圆心距离的缺口）= ρ(1−cos(step/2))
    const o = r.o
    const stepAngle = (Math.PI / 2 - o.alpha) / P
    const expectedSagitta = o.rho * (1 - Math.cos(stepAngle / 2))
    let maxSagitta = 0
    for (const c of r.centers) {
      const arcPts = r.unique.filter(([x, y]) => Math.abs(Math.hypot(x - c.x, y - c.y) - o.rho) <= 1e-9)
      assert.equal(arcPts.length, P + 1)
      const sorted = [...arcPts].sort((a, b) => Math.atan2(a[1] - c.y, a[0] - c.x) - Math.atan2(b[1] - c.y, b[0] - c.x))
      for (let j = 0; j < sorted.length - 1; j += 1) {
        const mx = (sorted[j][0] + sorted[j + 1][0]) / 2
        const my = (sorted[j][1] + sorted[j + 1][1]) / 2
        const sag = o.rho - Math.hypot(mx - c.x, my - c.y)
        assertClose(sag, expectedSagitta, 1e-9, '每段弦高与等角采样一致')
        maxSagitta = Math.max(maxSagitta, sag)
      }
    }
    results.push({ P, g: r.g, gSagitta: maxSagitta, expectedSagitta })
  }
  assert.ok(results[0].gSagitta > results[1].gSagitta && results[1].gSagitta > results[2].gSagitta, '弦高随 P 增大单调下降')
  assert.ok(results[2].gSagitta < results[0].gSagitta / 10, 'P16 弦高误差应远小于 P4（连续几何不因采样点数改变）')
  assert.equal(results[0].P, 4)
  assert.equal(results[2].P, 16)
})

test('RACK-50-003/004 N=1 edge: W=πm=6.283 < H=6.5 (short side is pitch axis), V=17 at P=4, 1 top flat, 4 root vertices, 2 root-line edges, simple CCW', () => {
  const r = assertRackOutlineProperties({ module: 2, teeth: 1, pressureAngle: 20, pointsPerFlank: 4 })
  assert.equal(r.pts.length, 17)
  assert.equal(r.g.W, 2 * Math.PI)
  assert.ok(Math.abs(r.g.W) < r.g.H, 'N=1: W=πm≈6.283m < H=3.25m×2=6.5m，不能把长边当齿距方向')
  assert.equal(r.runs.length, 1)
  assert.equal(r.rootEdges.length, 2)
  assert.equal(r.centers.length, 2)
  assert.equal(r.oblique.length, 2)
})

test('RACK-50-003/004 z=100 P=16: V=3605 exact, closed CCW simple, performance <2s warm; determinism', () => {
  const params = { module: 2, teeth: 100, pressureAngle: 20, pointsPerFlank: 16 }
  const g = validateRack(params)
  assert.equal(g.vertexCount, 3605)
  assert.equal(g.W, 100 * 2 * Math.PI)
  const times = []
  let pts = null
  for (let i = 0; i < 5; i += 1) {
    const t0 = performance.now()
    pts = rackOutline(params)
    times.push(performance.now() - t0)
  }
  assert.equal(pts.length, 3605)
  const minMs = Math.min(...times)
  const maxMs = Math.max(...times)
  perfRows.push({ name: 'rack z100 P16', minMs, maxMs })
  assert.ok(minMs < 2000, `rack z100 P16 单次生成 ${minMs} ms 应 <2000 ms`)
  assertClosedSimple(pts, 'rack z100 P16')
  const again = rackOutline(params)
  assert.deepEqual(again, pts)
  // 与 N=10 相同 P 的每齿点数一致：3605 = 5 + 100*(2*16+4)
  assert.equal(3605, 5 + 100 * (2 * 16 + 4))
})

test('RACK-50-003/004 defaults & simplified/reference boundaries: validateRack({}) m2 N10 α20 P8 profile/none V=205; simplified no outline/no tip warning; rackOutline simplified PROFILE_NOT_APPLICABLE; rackGeometry alias', () => {
  const g = validateRack({})
  assert.equal(g.module, 2)
  assert.equal(g.teeth, 10)
  assert.equal(g.pressureAngle, 20)
  assert.equal(g.pointsPerFlank, 8)
  assert.equal(g.mode, 'profile')
  assert.equal(g.rootStyle, 'none')
  assert.equal(g.vertexCount, 205)
  assert.equal(g.accuracyGrade, null)
  assert.deepEqual(rackGeometry({ module: 2, teeth: 10, pressureAngle: 20 }), validateRack({ module: 2, teeth: 10, pressureAngle: 20 }))
  const simp = validateRack({ module: 2, teeth: 10, pressureAngle: 29 }, { mode: 'simplified', process: 'additive' })
  assert.equal(simp.rootStyle, 'none')
  assert.equal(simp.rootStyleRequested, 'none')
  assert.equal(simp.profileFeasible, false)
  assert.equal(simp.vertexCount, null)
  assert.deepEqual(simp.warningCodes, [], 'simplified 不做齿顶厚告警')
  expectInvalid(() => rackOutline({ module: 2, teeth: 10 }, { mode: 'simplified' }), 'PROFILE_NOT_APPLICABLE', 'rack simplified outline')
  // reference：与 profile 相同的直齿廓（无基圆/无渐开线由 H2 画图；内核仅给同一轮廓）
  const prof = rackOutline({ module: 2, teeth: 10, pressureAngle: 20 }, { process: 'reference' })
  const crisp = rackOutline({ module: 2, teeth: 10, pressureAngle: 20 }, { process: 'cutting' })
  assert.deepEqual(prof, crisp)
  // pointsPerFlank 在 simplified 被接受但忽略（不入 hash 由 H3；内核不建轮廓）
  const simP = validateRack({ module: 2, teeth: 10, pointsPerFlank: 4 }, { mode: 'simplified' })
  const simQ = validateRack({ module: 2, teeth: 10, pointsPerFlank: 16 }, { mode: 'simplified' })
  assert.equal(simP.pointsPerFlank, 4)
  assert.equal(simQ.pointsPerFlank, 16)
  assert.equal(simP.profileFeasible, false)
  assert.equal(simQ.profileFeasible, false)
})

// --------------------------------------------------------------------------- 齿条参数边界 / 非法输入（RACK-50-004 / GEOM-50-006）

test('RACK-50-004/GEOM-50-006 rack legal bounds accepted: teeth 1/100, m 1e-6..10000, α10/29, P4/16; no clamping/rounding', () => {
  for (const N of [1, 100]) {
    const g = validateRack({ module: 2, teeth: N, pressureAngle: 10 }, { mode: 'simplified' })
    assert.equal(g.teeth, N)
    assert.equal(g.W, N * 2 * Math.PI)
  }
  const big = validateRack({ module: 10000, teeth: 100, pressureAngle: 20 }, { mode: 'simplified' })
  assert.equal(big.module, 10000)
  assertClose(big.W, Math.PI * 10000 * 100, 1e-6, 'm=10000 W')
  assertClose(big.H, 32500, 1e-9, 'm=10000 H')
  assertClose(big.rho, 3800, 1e-9, 'm=10000 ρ')
  const tiny = validateRack({ module: 1e-6, teeth: 1, pressureAngle: 10 }, { mode: 'profile' })
  assert.equal(tiny.module, 1e-6)
  assert.equal(tiny.profileFeasible, true)
  assert.equal(tiny.vertexCount, 5 + 1 * (2 * 8 + 4))
  const bigProfile = validateRack({ module: 10000, teeth: 2, pressureAngle: 20, pointsPerFlank: 4 }, { mode: 'profile' })
  assert.equal(bigProfile.profileFeasible, true)
  assert.equal(bigProfile.vertexCount, 5 + 2 * (2 * 4 + 4))
  assert.equal(rackOutline({ module: 10000, teeth: 2, pressureAngle: 20, pointsPerFlank: 4 }).length, 29)
  for (const P of [4, 8, 16]) {
    const g = validateRack({ module: 2, teeth: 10, pressureAngle: 20, pointsPerFlank: P })
    assert.equal(g.pointsPerFlank, P)
    assert.equal(g.vertexCount, 5 + 10 * (2 * P + 4))
  }
  for (const alpha of [10, 15.5, 20, 25, 29]) {
    const g = validateRack({ module: 2, teeth: 10, pressureAngle: alpha }, { mode: 'simplified' })
    assert.equal(g.pressureAngle, alpha)
    assert.equal(g.feasible, true)
  }
  // accuracyGrade / table 等可选键
  const opt = validateRack({ module: 2, teeth: 10, accuracyGrade: ' 7 ', table: false, tablePosition: undefined, label: true }, { process: 'reference' })
  assert.equal(opt.accuracyGrade, '7')
  assert.equal(opt.params.table, false)
  assert.equal(opt.params.label, true)
})

test('RACK-50-004/GEOM-50-006 rack illegal params rejected with stable reasons; unknown vs PARAM_NOT_APPLICABLE; rootStyle misuse; table obligations', () => {
  for (const m of [0, -1, 10000.0001, NaN, Infinity, '2', null, true, [], {}]) {
    expectInvalid(() => validateRack({ module: m }), 'INVALID_MODULE', `rack module=${String(m)}`)
  }
  for (const N of [0, 101, 10.5, 1.0000001, -1, '10', null, NaN, Infinity, 10n]) {
    expectInvalid(() => validateRack({ teeth: N }), 'INVALID_TEETH', `rack teeth=${String(N)}`)
  }
  for (const P of [3, 17, 8.5, 0, -4, '8', null, NaN, Infinity]) {
    expectInvalid(() => validateRack({ pointsPerFlank: P }), 'INVALID_POINTS_PER_FLANK', `rack P=${String(P)}`)
  }
  for (const params of [[], 'x', 42, true]) expectInvalid(() => validateRack(params), 'INVALID_GEAR_PARAMS', `rack params=${String(params)}`)
  // 禁用已知键（含中性值）
  for (const [key, value] of [['profileShift', 0], ['profileShift', 0.3], ['helixAngle', 0], ['hand', null], ['hand', 'left'], ['centerDistance', 50], ['mateTeeth', 20], ['bore', 0], ['bore', 10], ['hubDiameter', 20], ['hubWidth', 8], ['keyway', false], ['keywayWidth', 4], ['keywayDepth', 2]]) {
    expectInvalid(() => validateRack({ [key]: value }), 'PARAM_NOT_APPLICABLE', `rack ${key}=${String(value)}`)
  }
  // 未知键 / 别名 / 新字段 / 顶层控制键塞进 params
  for (const key of ['spiralAngle', 'pointsPerArc', 'gearType', 'gearKind', 'subtype', 'width', 'backHeight', 'rootRadius', 'tipRadius', 'process', 'mode', 'rootStyle', 'remember', 'defaultProcess', 'redrawHandles', 'mn', 'beta']) {
    expectInvalid(() => validateRack({ [key]: 1 }), 'UNKNOWN_GEAR_PARAM', `rack unknown ${key}`)
  }
  // rootStyle：rack 恒 none；显式 fillet/trochoid 一律不适用（无论 profile/simplified）
  for (const mode of ['profile', 'simplified']) {
    for (const rs of ['fillet', 'trochoid']) {
      expectInvalid(() => validateRack({ module: 2, teeth: 10 }, { mode, rootStyle: rs }), 'ROOT_STYLE_NOT_APPLICABLE', `rack ${mode} ${rs}`)
      expectInvalid(() => validateRack({ module: 2, teeth: 10, rootStyle: rs }), 'UNKNOWN_GEAR_PARAM', `rack params rootStyle ${rs} 应属顶层键误放`)
    }
  }
  assert.equal(validateRack({ module: 2, teeth: 10 }, { mode: 'simplified', rootStyle: 'none' }).rootStyle, 'none')
  assert.equal(validateRack({ module: 2, teeth: 10 }, { mode: 'profile', rootStyle: 'none' }).rootStyle, 'none')
  expectInvalid(() => validateRack({ module: 2, teeth: 10 }, { rootStyle: 'auto' }), 'INVALID_ROOT_STYLE')
  expectInvalid(() => validateRack({ module: 2, teeth: 10 }, { mode: 'auto' }), 'INVALID_MODE')
  expectInvalid(() => validateRack({ module: 2, teeth: 10 }, { process: 'auto' }), 'INVALID_PROCESS')
  // 表义务
  expectInvalid(() => validateRack({ table: false }, { process: null }), 'TABLE_REQUIRED', 'rack table mode-only')
  expectInvalid(() => validateRack({ table: false }, { process: 'cutting' }), 'TABLE_REQUIRED', 'rack table cutting')
  expectInvalid(() => validateRack({ table: false, tablePosition: [0, 0] }, { process: 'additive' }), 'TABLE_DISABLED', 'rack table disabled')
  assert.equal(validateRack({ table: false }, { process: 'additive' }).params.table, false)
  for (const bad of ['', '13', '8-13', 'x', 8, null]) expectInvalid(() => validateRack({ accuracyGrade: bad }), 'INVALID_ACCURACY_GRADE', `rack accuracyGrade=${String(bad)}`)
  expectInvalid(() => validateRack({ tablePosition: [1] }), 'INVALID_TABLE_POSITION')
  expectInvalid(() => validateRack({ label: 1 }), 'INVALID_LABEL')
  expectInvalid(() => validateRack({ table: 'true' }), 'INVALID_TABLE')
  // 冻结不可变入参 + 结果确定性
  const frozen = deepFreeze({ module: 2, teeth: 10, pressureAngle: 20 })
  assert.deepEqual(validateRack(frozen), validateRack(frozen))
  assert.deepEqual(rackOutline(frozen), rackOutline(frozen))
})

// --------------------------------------------------------------------------- 范成干涉（GEN-50-001…006）

test('GEN-50-001 golden hit m3 z40 α20 x0: checker + profile + simplified → hit, margin=−0.0919456367287208, αw=20°, αa=8.447795811°, warning [GENERATION_INTERFERENCE]; geometry still golden', () => {
  const gi = checkInternalGenerationInterference({ module: 3, teeth: 40, pressureAngle: 20, profileShift: 0 })
  assert.deepEqual(Object.keys(gi).sort(), ['alphaTipDeg', 'alphaWorkingDeg', 'cutterProfileShift', 'cutterTeeth', 'margin', 'model', 'scope', 'status', 'tau'].sort())
  assert.equal(gi.model, 'fixed-standard-pinion-cutter-involute-v1')
  assert.equal(gi.scope, 'involute-interference')
  assert.equal(gi.status, 'hit')
  assert.equal(gi.tau, 1e-6)
  assert.equal(gi.cutterTeeth, 20)
  assert.equal(gi.cutterProfileShift, 0)
  assert.equal('reason' in gi, false, '可判定结果不应带 reason')
  assertClose(gi.margin, -0.0919456367287208, 1e-9, 'margin')
  assertClose(gi.margin, -0.091945636729, 1e-6, 'margin 冻结 1e-6')
  assert.ok(gi.margin < -1e-6, 'margin < −τ')
  assertClose(gi.alphaWorkingDeg, 20, 1e-9, 'αw')
  assertClose(gi.alphaTipDeg, 8.447795811454125, 1e-9, 'αa')
  const o = oracleGeneration(3, 40, 20, 0)
  assertClose(gi.margin, o.margin, 1e-12, '独立 oracle margin')
  assertClose(gi.alphaTipDeg, o.alphaTipDeg, 1e-9, '独立 oracle αa')
  // 产品路径（profile 默认 fillet）与 simplified 都带 hit 告警且不阻断
  for (const ctx of [{ mode: 'profile', rootStyle: 'fillet' }, { mode: 'profile', rootStyle: 'none' }, { mode: 'simplified' }]) {
    const g = validateInternalGear({ module: 3, teeth: 40, pressureAngle: 20, profileShift: 0 }, ctx)
    assert.equal(g.generationInterference.status, 'hit')
    assert.equal(g.generationInterference.margin, gi.margin)
    assert.equal(g.generationInterference.alphaWorkingDeg, gi.alphaWorkingDeg)
    assert.equal(g.generationInterference.alphaTipDeg, gi.alphaTipDeg)
    assert.equal(g.generationInterference.tau, 1e-6)
    assert.equal(g.generationInterference.cutterTeeth, 20)
    assert.equal(g.generationInterference.cutterProfileShift, 0)
    assert.deepEqual(g.referenceCutter, { teeth: 20, profileShift: 0 })
    assert.ok(g.warningCodes.includes('GENERATION_INTERFERENCE'), `ctx=${JSON.stringify(ctx)} 应含 GENERATION_INTERFERENCE`)
    assert.ok(!g.warningCodes.includes('GENERATION_INTERFERENCE_CRITICAL') && !g.warningCodes.includes('GENERATION_INTERFERENCE_UNKNOWN'))
    assert.equal(g.feasible, true)
    if (ctx.mode === 'profile') {
      assert.equal(g.profileFeasible, true)
      assert.equal(g.vertexCount, ctx.rootStyle === 'fillet' ? 1041 : 801)
      assertClose(g.d, 120, 1e-9)
      assertClose(g.da, 114, 1e-9)
      assertClose(g.df, 127.5, 1e-9)
    } else {
      assert.equal(g.profileFeasible, false)
      assert.equal(g.vertexCount, null)
    }
  }
})

test('GEN-50-002 clear examples: m3 z64 x0 (margin +0.0010192538725, fillet V=1665) and m3 z40 x0.4 (margin +0.0524463939524, none only) → clear and no GENERATION_INTERFERENCE* warnings', () => {
  const g64 = validateInternalGear({ module: 3, teeth: 64, pressureAngle: 20, profileShift: 0 })
  assert.equal(g64.rootStyle, 'fillet')
  assert.equal(g64.profileFeasible, true)
  assert.equal(g64.vertexCount, 1665)
  assert.equal(g64.rootFillet.rho, 1.1400000000000001)
  assert.ok(g64.rootFillet.thetaCDeg > 0.0618 && g64.rootFillet.thetaCDeg < 0.062, 'z64 x0 的 fillet θC≈0.06187°')
  assertClose(g64.rootFillet.thetaCDeg, 0.06187140899100487, 1e-9, 'z64 x0 θC')
  assert.equal(g64.generationInterference.status, 'clear')
  assertClose(g64.generationInterference.margin, 0.0010192538724710376, 1e-9, 'z64 margin')
  assert.ok(g64.generationInterference.margin > 1e-6, 'margin > +τ')
  assertClose(g64.generationInterference.alphaTipDeg, 14.068621877836895, 1e-9, 'z64 αa')
  assertClose(g64.generationInterference.alphaWorkingDeg, 20, 1e-9, 'z64 αw')
  assert.deepEqual(g64.warningCodes, [], 'clear 无任何 GENERATION_INTERFERENCE* 告警')
  assert.ok(!g64.warnings.some((w) => w.code.startsWith('GENERATION_INTERFERENCE')))
  // z40 x0.4：数值 clear；默认 fillet 不可行（ROOT_FILLET_INFEASIBLE），必须显式 none 才能出真廓
  const gi40 = checkInternalGenerationInterference({ module: 3, teeth: 40, pressureAngle: 20, profileShift: 0.4 })
  assert.equal(gi40.status, 'clear')
  assertClose(gi40.margin, 0.05244639395238326, 1e-9, 'z40 x0.4 margin')
  assert.ok(gi40.margin > 1e-6)
  assertClose(gi40.alphaWorkingDeg, 24.86421107640629, 1e-9, 'z40 x0.4 αw')
  assertClose(gi40.alphaTipDeg, 14.360292053178732, 1e-9, 'z40 x0.4 αa')
  expectInvalid(() => validateInternalGear({ module: 3, teeth: 40, pressureAngle: 20, profileShift: 0.4 }), 'ROOT_FILLET_INFEASIBLE', 'z40 x0.4 default fillet')
  const g40 = validateInternalGear({ module: 3, teeth: 40, pressureAngle: 20, profileShift: 0.4 }, { mode: 'profile', rootStyle: 'none' })
  assert.equal(g40.generationInterference.status, 'clear')
  assert.equal(g40.rootStyle, 'none')
  assert.equal(g40.profileFeasible, true)
  assert.equal(g40.vertexCount, 1 + 40 * (2 * 8 + 4))
  assert.ok(!g40.warningCodes.some((c) => c.startsWith('GENERATION_INTERFERENCE')), 'clear 无 GENERATION_INTERFERENCE* 告警')
  assert.deepEqual(g40.warningCodes, [])
  // simplified 同样 clear
  const s40 = validateInternalGear({ module: 3, teeth: 40, pressureAngle: 20, profileShift: 0.4 }, { mode: 'simplified' })
  assert.equal(s40.generationInterference.status, 'clear')
  assert.deepEqual(s40.warningCodes, [])
  // 另一正变位数值夹具 m2 z50 x0.3（clear；其 fillet 不可行，仅 none）
  const g50 = validateInternalGear({ module: 2, teeth: 50, pressureAngle: 20, profileShift: 0.3 }, { mode: 'profile', rootStyle: 'none' })
  assert.equal(g50.generationInterference.status, 'clear')
  assert.deepEqual(g50.warningCodes, [])
  const o50 = oracleGeneration(2, 50, 20, 0.3)
  assert.equal(o50.status, 'clear')
  assertClose(g50.generationInterference.margin, o50.margin, 1e-12, 'z50 x0.3 oracle margin')
})

test('GEN-50-003 critical x=0.202562495818 & x=0.20256249581821173: |margin|≤1e-6 → critical + [GENERATION_INTERFERENCE_CRITICAL]; not hit/clear; geometry none/simplified works', () => {
  for (const x of [0.202562495818, 0.20256249581821173]) {
    const gi = checkInternalGenerationInterference({ module: 3, teeth: 40, pressureAngle: 20, profileShift: x })
    assert.equal(gi.status, 'critical', `x=${x} 应 critical`)
    assert.ok(Math.abs(gi.margin) <= 1e-6, `x=${x} |margin|=${Math.abs(gi.margin)} 应 ≤1e-6`)
    assert.ok(Math.abs(gi.margin) < 1e-10, `x=${x} margin 接近 0（${gi.margin}）`)
    assert.equal(gi.tau, 1e-6)
    assert.ok(Number.isFinite(gi.alphaWorkingDeg) && Number.isFinite(gi.alphaTipDeg))
    const o = oracleGeneration(3, 40, 20, x)
    assert.equal(o.status, 'critical')
    assertClose(gi.margin, o.margin, 1e-12, '独立 oracle critical margin')
    for (const ctx of [{ mode: 'profile', rootStyle: 'none' }, { mode: 'simplified' }]) {
      const g = validateInternalGear({ module: 3, teeth: 40, pressureAngle: 20, profileShift: x }, ctx)
      assert.equal(g.generationInterference.status, 'critical')
      assert.equal(g.generationInterference.margin, gi.margin)
      assert.deepEqual(g.warningCodes, ['GENERATION_INTERFERENCE_CRITICAL'])
      assert.equal(g.warnings[0].code, 'GENERATION_INTERFERENCE_CRITICAL')
      assert.equal(g.feasible, true, 'critical 只是告警，不阻断')
      if (ctx.mode === 'profile') {
        assert.equal(g.profileFeasible, true)
        assert.equal(g.vertexCount, 801)
      } else {
        assert.equal(g.profileFeasible, false)
      }
    }
  }
  assert.equal(GENERATION_INTERFERENCE_CODES.hit, 'GENERATION_INTERFERENCE')
  assert.equal(GENERATION_INTERFERENCE_CODES.critical, 'GENERATION_INTERFERENCE_CRITICAL')
  assert.equal(GENERATION_INTERFERENCE_CODES.unknown, 'GENERATION_INTERFERENCE_UNKNOWN')
})

test('GEN-50-003 tau band boundaries (independent oracle bisection): margin=+τ → clear above/critical below; margin=−τ → critical above/hit below; margin values match', () => {
  const marginAt = (x) => oracleGeneration(3, 40, 20, x).margin
  const bisect = (target, lo, hi) => {
    for (let i = 0; i < 120; i += 1) {
      const mid = (lo + hi) / 2
      if (marginAt(mid) < target) lo = mid
      else hi = mid
    }
    return (lo + hi) / 2
  }
  assert.ok(marginAt(0) < -1e-6 && marginAt(0.4) > 1e-6)
  const xMinus = bisect(-1e-6, 0.1, 0.3) // margin=−τ
  const xPlus = bisect(1e-6, 0.15, 0.35) // margin=+τ
  assert.ok(xMinus > 0.19 && xMinus < 0.21, `x(−τ)=${xMinus}`)
  assert.ok(xPlus > xMinus && xPlus < 0.25, `x(+τ)=${xPlus}`)
  assertClose(marginAt(xMinus), -1e-6, 1e-11, 'bisection margin(−τ)')
  assertClose(marginAt(xPlus), 1e-6, 1e-11, 'bisection margin(+τ)')
  const eps = 1e-9
  const samples = [
    [xMinus - eps, 'hit'],
    [xMinus + eps, 'critical'],
    [xPlus - eps, 'critical'],
    [xPlus + eps, 'clear'],
  ]
  for (const [x, want] of samples) {
    const gi = checkInternalGenerationInterference({ module: 3, teeth: 40, pressureAngle: 20, profileShift: x })
    const o = oracleGeneration(3, 40, 20, x)
    assert.equal(o.status, want, `oracle 边界分类 x=${x}`)
    assert.equal(gi.status, want, `x=${x} 应 ${want}，margin=${gi.margin}`)
    assertClose(gi.margin, o.margin, 1e-12, `x=${x} margin 与 oracle 一致`)
    if (want === 'clear') assert.ok(gi.margin > 1e-6)
    if (want === 'hit') assert.ok(gi.margin < -1e-6)
    if (want === 'critical') assert.ok(Math.abs(gi.margin) <= 1e-6)
  }
  // 临界带内部样例 x=0.2025624958 → critical
  assert.equal(checkInternalGenerationInterference({ module: 3, teeth: 40, pressureAngle: 20, profileShift: 0.2025624958 }).status, 'critical')
})

test('GEN-50-004 pure checker never throws on bad/invalid input → status unknown + reason invalid-model-input (not clear/pass)', () => {
  const invalidInputs = [
    null, undefined, [], 'x', 42, true, {},
    { teeth: 40, pressureAngle: 20, profileShift: 0 },
    { module: 3, pressureAngle: 20, profileShift: 0 },
    { module: 3, teeth: 40, profileShift: 0 },
    { module: 3, teeth: 40, pressureAngle: 20 },
    { module: 0, teeth: 40, pressureAngle: 20, profileShift: 0 },
    { module: -3, teeth: 40, pressureAngle: 20, profileShift: 0 },
    { module: NaN, teeth: 40, pressureAngle: 20, profileShift: 0 },
    { module: Infinity, teeth: 40, pressureAngle: 20, profileShift: 0 },
    { module: '3', teeth: 40, pressureAngle: 20, profileShift: 0 },
    { module: 3, teeth: NaN, pressureAngle: 20, profileShift: 0 },
    { module: 3, teeth: Infinity, pressureAngle: 20, profileShift: 0 },
    { module: 3, teeth: 40.5, pressureAngle: 20, profileShift: 0 },
    { module: 3, teeth: 40, pressureAngle: NaN, profileShift: 0 },
    { module: 3, teeth: 40, pressureAngle: 0, profileShift: 0 },
    { module: 3, teeth: 40, pressureAngle: 90, profileShift: 0 },
    { module: 3, teeth: 40, pressureAngle: 20, profileShift: NaN },
    { module: 3, teeth: 40, pressureAngle: 20, profileShift: Infinity },
    { module: 3, teeth: 40, pressureAngle: 20, profileShift: 0, cutterTeeth: 0 },
    { module: 3, teeth: 40, pressureAngle: 20, profileShift: 0, cutterTeeth: -20 },
    { module: 3, teeth: 40, pressureAngle: 20, profileShift: 0, cutterTeeth: 20.5 },
    { module: 3, teeth: 40, pressureAngle: 20, profileShift: 0, cutterTeeth: NaN },
    { module: 3, teeth: 40, pressureAngle: 20, profileShift: 0, cutterTeeth: '20' },
    { module: 3, teeth: 40, pressureAngle: 20, profileShift: 0, cutterProfileShift: NaN },
    { module: 3, teeth: 40, pressureAngle: 20, profileShift: 0, cutterProfileShift: Infinity },
    { module: 3, teeth: 40, pressureAngle: 20, profileShift: 0, cutterProfileShift: '0' },
  ]
  for (const input of invalidInputs) {
    let result
    assert.doesNotThrow(() => {
      result = checkInternalGenerationInterference(input)
    }, `纯检查器不应抛错：${String(input)}`)
    assert.equal(result.status, 'unknown', `无效输入应 unknown：${JSON.stringify(input)}`)
    assert.equal(result.reason, 'invalid-model-input', `无效输入 reason：${JSON.stringify(input)}`)
    assert.equal(result.margin, null)
    assert.equal(result.alphaWorkingDeg, null)
    assert.equal(result.alphaTipDeg, null)
    assert.equal(result.tau, 1e-6)
    assert.equal(result.model, 'fixed-standard-pinion-cutter-involute-v1')
    assert.equal(result.scope, 'involute-interference')
    assert.notEqual(result.status, 'clear')
  }
})

test('GEN-50-004 checker unknown branches: z≤zc → cutter-teeth-not-less; ra≤rb → tip-not-above-base; invWorking≤0 / no inverse → inverse-involute-unavailable; never clear', () => {
  const cases = [
    [{ module: 3, teeth: 20, pressureAngle: 20, profileShift: 0 }, 'cutter-teeth-not-less'],
    [{ module: 3, teeth: 19, pressureAngle: 20, profileShift: 0 }, 'cutter-teeth-not-less'],
    [{ module: 3, teeth: 20, pressureAngle: 20, profileShift: 0.5 }, 'cutter-teeth-not-less'],
    [{ module: 3, teeth: 15, pressureAngle: 45, profileShift: 1 }, 'cutter-teeth-not-less'],
    [{ module: 2, teeth: 20, pressureAngle: 20, profileShift: 0.4 }, 'cutter-teeth-not-less'],
    [{ module: 3, teeth: 21, pressureAngle: 20, profileShift: 0 }, 'tip-not-above-base'],
    [{ module: 3, teeth: 21, pressureAngle: 20, profileShift: 0.3 }, 'tip-not-above-base'],
    [{ module: 3, teeth: 21, pressureAngle: 20, profileShift: 0.3 }, 'tip-not-above-base'],
    [{ module: 3, teeth: 22, pressureAngle: 20, profileShift: 0 }, 'tip-not-above-base'],
    [{ module: 2, teeth: 21, pressureAngle: 45, profileShift: -1 }, 'inverse-involute-unavailable'],
    [{ module: 2, teeth: 22, pressureAngle: 45, profileShift: -1 }, 'inverse-involute-unavailable'],
    [{ module: 2, teeth: 21, pressureAngle: 20, profileShift: 1e300 }, 'inverse-involute-unavailable'],
    [{ module: 2, teeth: 21, pressureAngle: 20, profileShift: 0, cutterProfileShift: 2 }, 'inverse-involute-unavailable'],
  ]
  for (const [input, reason] of cases) {
    let result
    assert.doesNotThrow(() => {
      result = checkInternalGenerationInterference(input)
    })
    assert.equal(result.status, 'unknown', `${JSON.stringify(input)} 应 unknown`)
    assert.equal(result.reason, reason, `${JSON.stringify(input)} reason`)
    assert.equal(result.margin, null)
    assert.equal(result.alphaWorkingDeg, null)
    assert.equal(result.alphaTipDeg, null)
    assert.equal(result.tau, 1e-6)
    assert.notEqual(result.status, 'clear')
  }
  // 参考刀可选覆盖：cutterTeeth 21 时 z=21 → cutter-teeth-not-less；z=22 可判定
  const z21 = checkInternalGenerationInterference({ module: 2, teeth: 21, pressureAngle: 20, profileShift: 0.5, cutterTeeth: 21 })
  assert.equal(z21.status, 'unknown')
  assert.equal(z21.reason, 'cutter-teeth-not-less')
  assert.equal(z21.cutterTeeth, 21)
})

test('GEN-50-004/005 product-path unknown warnings: z=20 x0.4 (z≤20) → [GENERATION_INTERFERENCE_UNKNOWN] cutter-teeth-not-less; z=21 α30 x−0.4 → inverse-involute-unavailable; non-blocking, not clear', () => {
  const g20 = validateInternalGear({ module: 2, teeth: 20, pressureAngle: 20, profileShift: 0.4 }, { mode: 'profile', rootStyle: 'none' })
  assert.equal(g20.feasible, true)
  assert.equal(g20.profileFeasible, true)
  assert.equal(g20.vertexCount, 401)
  assert.equal(g20.generationInterference.status, 'unknown')
  assert.equal(g20.generationInterference.reason, 'cutter-teeth-not-less')
  assert.equal(g20.generationInterference.margin, null)
  assert.deepEqual(g20.warningCodes, ['GENERATION_INTERFERENCE_UNKNOWN'])
  assert.equal(g20.warnings[0].code, 'GENERATION_INTERFERENCE_UNKNOWN')
  assert.ok(g20.warnings[0].detail.includes('cutter-teeth-not-less'))
  // simplified 也计算 unknown 并告警、不输出轮廓
  const s20 = validateInternalGear({ module: 2, teeth: 20, pressureAngle: 20, profileShift: 0.4 }, { mode: 'simplified' })
  assert.equal(s20.generationInterference.status, 'unknown')
  assert.deepEqual(s20.warningCodes, ['GENERATION_INTERFERENCE_UNKNOWN'])
  assert.equal(s20.profileFeasible, false)
  assert.equal(s20.vertexCount, null)
  if (typeof s20.outline !== 'undefined') assert.equal(s20.outline, null)
  expectInvalid(() => internalGearOutline({ module: 2, teeth: 20, pressureAngle: 20, profileShift: 0.4 }, { mode: 'simplified' }), 'PROFILE_NOT_APPLICABLE')
  // 纯检查器注入与产品路径一致
  const gi20 = checkInternalGenerationInterference({ module: 2, teeth: 20, pressureAngle: 20, profileShift: 0.4 })
  assert.equal(gi20.status, 'unknown')
  assert.equal(gi20.reason, 'cutter-teeth-not-less')
  // z=21 α30 x−0.4：几何可行，但 inv(αw)≤0 不可逆 → unknown + warning，真廓仍可画
  const g21 = validateInternalGear({ module: 2, teeth: 21, pressureAngle: 30, profileShift: -0.4 }, { mode: 'profile', rootStyle: 'none' })
  assert.equal(g21.profileFeasible, true)
  assert.equal(g21.vertexCount, 421)
  assert.equal(g21.generationInterference.status, 'unknown')
  assert.equal(g21.generationInterference.reason, 'inverse-involute-unavailable')
  assert.deepEqual(g21.warningCodes, ['GENERATION_INTERFERENCE_UNKNOWN'])
  assert.notEqual(g21.generationInterference.status, 'clear')
  assert.equal(g21.generationInterference.margin, null)
  // 同样输入的 checker 结果
  const gi21 = checkInternalGenerationInterference({ module: 2, teeth: 21, pressureAngle: 30, profileShift: -0.4 })
  assert.equal(gi21.status, 'unknown')
  assert.equal(gi21.reason, 'inverse-involute-unavailable')
})

test('GEN-50-005 internal simplified golden still computes hit + warning, returns no outline/vertexCount; internalGearOutline throws PROFILE_NOT_APPLICABLE; profileFeasible=false', () => {
  const g = validateInternalGear({ module: 3, teeth: 40, pressureAngle: 20, profileShift: 0 }, { mode: 'simplified' })
  assert.equal(g.mode, 'simplified')
  assert.equal(g.rootStyle, 'none')
  assert.equal(g.rootStyleRequested, 'none')
  assert.equal(g.profileFeasible, false)
  assert.equal(g.vertexCount, null)
  assert.equal(g.rootFillet, null)
  assert.equal('outline' in g, false, '简化模式结果不应返回真实轮廓点')
  assert.equal(g.generationInterference.status, 'hit')
  assert.equal(g.generationInterference.margin, -0.0919456367287208)
  assert.deepEqual(g.warningCodes, ['GENERATION_INTERFERENCE'])
  assert.equal(g.warnings.length, 1)
  assertClose(g.d, 120, 1e-12)
  assertClose(g.da, 114, 1e-12)
  assertClose(g.df, 127.5, 1e-12)
  expectInvalid(() => internalGearOutline({ module: 3, teeth: 40, pressureAngle: 20, profileShift: 0 }, { mode: 'simplified' }), 'PROFILE_NOT_APPLICABLE')
  // simplified 不做齿顶厚告警：即使 geometry 漏斗中 sa 永远>0.25m，这里仅验证告警集合只有 GI
  assert.ok(!g.warningCodes.includes('TOOTH_TIP_THIN') && !g.warningCodes.includes('TOOTH_TIP_TOO_THIN'))
})

test('GEN-50-006 independent oracle grid: kernel checker matches a separately written involute/interference oracle on status/margin/angles across z>20, α10–45°, x±1', () => {
  let checked = 0
  let counts = { clear: 0, hit: 0, critical: 0, unknown: 0 }
  for (const m of [1, 2, 3, 5]) {
    for (const z of [21, 22, 25, 30, 40, 50, 64, 80, 100, 120]) {
      for (const alpha of [10, 15, 20, 25, 30, 35, 40, 45]) {
        for (const x of [-1, -0.7, -0.3, 0, 0.1, 0.25, 0.5, 0.8, 1]) {
          const input = { module: m, teeth: z, pressureAngle: alpha, profileShift: x }
          const kernel = checkInternalGenerationInterference(input)
          const oracle = oracleGeneration(m, z, alpha, x)
          assert.equal(kernel.status, oracle.status, `${JSON.stringify(input)}: kernel=${kernel.status} oracle=${oracle.status}`)
          if (oracle.status === 'unknown') {
            assert.equal(kernel.margin, null)
            assert.ok(typeof kernel.reason === 'string' && kernel.reason.length > 0, 'unknown 必须带 reason')
          } else {
            assertClose(kernel.margin, oracle.margin, 1e-9, `${JSON.stringify(input)} margin`)
            assertClose(kernel.alphaWorkingDeg, oracle.alphaWorkingDeg, 1e-7, `${JSON.stringify(input)} αw`)
            assertClose(kernel.alphaTipDeg, oracle.alphaTipDeg, 1e-7, `${JSON.stringify(input)} αa`)
            assert.ok(Math.abs(kernel.margin) > 1e-12 || oracle.status === 'critical')
          }
          counts[kernel.status] += 1
          checked += 1
        }
      }
    }
  }
  assert.equal(checked, 4 * 10 * 8 * 9)
  assert.ok(counts.clear > 0 && counts.hit > 0 && counts.unknown > 0, `oracle 网格应覆盖 clear/hit/unknown（critical 概率低可缺）：${JSON.stringify(counts)}`)
  console.log(`# GEN-50-006 oracle grid: ${checked} cases ${JSON.stringify(counts)}`)
})

// --------------------------------------------------------------------------- 既有外啮合齿型回归（GEOM-50-007 / H1.7）

test('GEOM-50-007 old gear straight golden unchanged: d=40 db=37.58770483143634 da=44 df=35 s=π sa=1.389759969142486 k=3 Wk=15.32087875196761', () => {
  const g = validateGear({ module: 2, teeth: 20, pressureAngle: 20, profileShift: 0, helixAngle: 0 })
  assert.equal(g.mode, 'profile')
  assert.equal(g.rootStyle, 'fillet')
  assert.equal(g.params.hand, 'none')
  assert.equal(g.degradedFromTrochoid, false)
  assertClose(g.d, 40, 1e-12, 'old d')
  assertClose(g.db, 37.58770483143634, 1e-9, 'old db')
  assertClose(g.da, 44, 1e-12, 'old da')
  assertClose(g.df, 35, 1e-12, 'old df')
  assertClose(g.s, Math.PI, 1e-12, 'old s')
  assertClose(g.sa, 1.389759969142486, 1e-9, 'old sa')
  assert.equal(g.k, 3)
  assertClose(g.Wk, 15.32087875196761, 1e-9, 'old Wk')
  assert.ok(Number.isFinite(g.xMin))
  assert.equal(g.profileFeasible, true)
})

test('GEOM-50-007 old gear helical β15 x0 golden unchanged: mt/αt/d/db/da/df/zv; right +15/left −15; k=Wk=null + SPAN_NOT_AVAILABLE', () => {
  const g = validateGear({ module: 2, teeth: 20, pressureAngle: 20, profileShift: 0, helixAngle: 15, hand: 'right' })
  assertClose(g.mt, 2.070552360820166, 1e-9, 'mt')
  assertClose(g.alphaT, 20.64689648704647, 1e-9, 'αt')
  assertClose(g.d, 41.41104721640332, 1e-9, 'd')
  assertClose(g.db, 38.751267023958896, 1e-9, 'db')
  assertClose(g.da, 45.41104721640332, 1e-9, 'da')
  assertClose(g.df, 36.41104721640332, 1e-9, 'df')
  assertClose(g.zv, 22.192113318724722, 1e-9, 'zv')
  assert.equal(g.hand, 'right')
  assert.equal(g.signedHelixAngle, 15)
  assert.equal(g.k, null)
  assert.equal(g.Wk, null)
  assert.ok(g.warningCodes.includes('SPAN_NOT_AVAILABLE'))
  const gl = validateGear({ module: 2, teeth: 20, pressureAngle: 20, profileShift: 0, helixAngle: 15, hand: 'left' })
  assert.equal(gl.hand, 'left')
  assert.equal(gl.signedHelixAngle, -15)
  assertClose(gl.d, g.d, 1e-12, '左右旋端面同径')
  // 直齿 z12 x0：UNDERCUT_RISK 与 xMin=0.298133329356934；x0.3 不告警
  const z12 = validateGear({ module: 2, teeth: 12, pressureAngle: 20, profileShift: 0, helixAngle: 0 })
  assertClose(z12.xMin, 0.298133329356934, 1e-12, 'old z12 xMin')
  assert.ok(z12.warningCodes.includes('UNDERCUT_RISK'))
  const z12b = validateGear({ module: 2, teeth: 12, pressureAngle: 20, profileShift: 0.3, helixAngle: 0 })
  assert.ok(!z12b.warningCodes.includes('UNDERCUT_RISK'))
  // 对比：内齿结果从不用外齿根切规则/字段
  const internal = validateInternalGear({ module: 2, teeth: 40, pressureAngle: 20, profileShift: 0 })
  assert.ok(!('xMin' in internal) && !internal.warningCodes.includes('UNDERCUT_RISK'))
})

test('GEOM-50-007 old gear three root styles & vertex budgets unchanged: z120 P8 straight none/fillet/trochoid → 2161/3121/3601 closed outlines; old hash vectors G-OLD-1/2 byte-identical', () => {
  const base = { module: 2, teeth: 120, pressureAngle: 20, profileShift: 0, helixAngle: 0, pointsPerFlank: 8 }
  const expect = { none: 2161, fillet: 3121, trochoid: 3601 }
  for (const rs of ['none', 'fillet', 'trochoid']) {
    const pts = gearOutline(base, { mode: 'profile', rootStyle: rs })
    assert.equal(pts.length, expect[rs], `old z120 P8 ${rs} 点数`)
    assert.equal(pts.length <= 4000, true)
    assert.deepEqual(pts[0], pts[pts.length - 1])
    let area = 0
    for (let i = 0; i < pts.length - 1; i += 1) area += pts[i][0] * pts[i + 1][1] - pts[i + 1][0] * pts[i][1]
    assert.ok(area > 0, `old ${rs} CCW`)
    const g = validateGear({ ...base, rootStyle: rs })
    assert.equal(g.rootStyle, rs)
    assert.equal(g.profileFeasible, true)
  }
  const z120p16 = { ...base, pointsPerFlank: 16 }
  for (const rs of ['none', 'fillet', 'trochoid']) {
    let caught = null
    try {
      gearOutline(z120p16, { mode: 'profile', rootStyle: rs })
    } catch (error) {
      caught = error
    }
    assert.ok(caught && caught.reason === 'PROFILE_VERTEX_LIMIT_EXCEEDED', `old z120 P16 ${rs} 应超限拒绝`)
  }
  // 旧向量逐字节命中（新模块不改变旧规范/hash）
  const VECTOR1 = { module: 2, teeth: 20, pressureAngle: 20, profileShift: 0, helixAngle: 0, hand: 'none', mode: 'profile', rootStyle: 'fillet', pointsPerFlank: 8 }
  const VECTOR2 = { module: 2, teeth: 20, pressureAngle: 20, profileShift: 0.3, helixAngle: 15, hand: 'right', mode: 'profile', rootStyle: 'trochoid', pointsPerFlank: 8 }
  assert.equal(gearParamsHash(VECTOR1), 'c69dd3140b37d053fe28b564bf22ef39528a36c3a39a2bd85967b38646282874')
  assert.equal(gearParamsHash(VECTOR2), '9ee6006eba736be3af41982025775d732040574c6999dddd880f381be4ed689f')
})

test('GEOM-50-007 old gear defaults/reference unchanged: default process/rootStyle from kernel stays fillet (control plane owns reference default); old trochoid unreachable cases still degrade; new modules do not alter external entry points', () => {
  // 外齿旧默认（内核上下文缺省）：profile/fillet；外齿 reference 的 trochoid 默认由 process 层决定，内核不改变
  const g = validateGear({ module: 2, teeth: 20, pressureAngle: 20, profileShift: 0, helixAngle: 0 })
  assert.equal(g.rootStyle, 'fillet')
  assert.equal(g.roots ?? undefined, undefined)
  // 典型 trochoid 降级仍按旧行为（z17 x0 直齿）：rootStyleRequested=trochoid, rootStyle=fillet, degradedFromTrochoid=true, TROCHOID_DEGRADED
  const deg = validateGear({ module: 2, teeth: 17, pressureAngle: 20, profileShift: 0, helixAngle: 0 }, { mode: 'profile', rootStyle: 'trochoid' })
  assert.equal(deg.rootStyleRequested, 'trochoid')
  assert.equal(deg.rootStyle, 'fillet')
  assert.equal(deg.degradedFromTrochoid, true)
  assert.ok(deg.warningCodes.includes('TROCHOID_DEGRADED'))
  // 参考/检验：validateGear 与 gearOutline 仍是函数，默认值不因新增两个模块而变化
  assert.equal(typeof validateGear, 'function')
  assert.equal(typeof gearOutline, 'function')
  assert.equal(typeof gearParamsHash, 'function')
})

// --------------------------------------------------------------------------- 性能（H1.6）

test('H1.6 performance: internal z120 P10 fillet (3601 pts) & z120 P8 none/fillet warm <2s; deterministic output', () => {
  const params = { module: 3, teeth: 120, pressureAngle: 20, profileShift: 0, pointsPerFlank: 10 }
  const ctx = { mode: 'profile', rootStyle: 'fillet' }
  const g = validateInternalGear(params, ctx)
  assert.equal(g.vertexCount, 3601)
  assert.equal(g.rootFillet.branch, 'cavity')
  const times = []
  let pts = null
  for (let i = 0; i < 5; i += 1) {
    const t0 = performance.now()
    pts = internalGearOutline(params, ctx)
    times.push(performance.now() - t0)
  }
  assert.equal(pts.length, 3601)
  assert.deepEqual(pts[0], pts[pts.length - 1])
  const minMs = Math.min(...times)
  const maxMs = Math.max(...times)
  perfRows.push({ name: 'internal z120 P10 fillet', minMs, maxMs })
  assert.ok(minMs < 2000, `internal z120 P10 fillet 单次生成 ${minMs} ms 应 <2000 ms`)
  assert.deepEqual(internalGearOutline(params, ctx), pts)
  // z120 P8 三档参考耗时（none/fillet；trochoid 对新类型不适用）
  for (const rs of ['none', 'fillet']) {
    const p8 = { ...params, pointsPerFlank: 8 }
    const t0 = performance.now()
    const arr = internalGearOutline(p8, { mode: 'profile', rootStyle: rs })
    const ms = performance.now() - t0
    assert.equal(arr.length, rs === 'fillet' ? 3121 : 2401)
    perfRows.push({ name: `internal z120 P8 ${rs}`, minMs: ms, maxMs: ms })
    assert.ok(ms < 2000)
  }
  // 独立自交检查（抽样于 3601 点，避免只信内核内部检查）
  assert.equal(independentSelfIntersects(pts), false, 'independent self-intersection on 3601-pt internal fillet')
})

// --------------------------------------------------------------------------- 最终汇总

const total = passed + failures.length
console.log('')
const perfMax = perfRows.length ? Math.max(...perfRows.map((row) => row.maxMs)) : 0
console.log(`GEAR_INTERNAL_RACK_PERF: ${JSON.stringify(perfRows.map((r) => ({ name: r.name, minMs: Number(r.minMs.toFixed(3)), maxMs: Number(r.maxMs.toFixed(3)) })))}`)
console.log(`SUMMARY: passed ${passed} / failed ${failures.length} / total ${total} (整轮最大单次 ${perfMax.toFixed(2)} ms)`)
if (failures.length > 0) {
  console.log('FAILED CASES:')
  for (const { name, error } of failures) {
    console.error(`\nFAIL ${name}\n${error && error.stack ? error.stack : error}`)
  }
  process.exitCode = 1
} else {
  console.log('ALL TESTS PASSED')
}
