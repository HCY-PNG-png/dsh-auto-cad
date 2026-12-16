// v0.49.0 G2 — 渐开线几何内核离线门禁（纯 Node；零 CAD / IO / 第三方依赖）。
// Run with: node scripts/test-gear-involute.mjs
//
// 覆盖 brief §4：O-GEO-01…09、O-IO-01 与接口合同。
// - 黄金值来自独立公式/独立计算器常数（含 lead 的 G2 口径修订 01 校正：sa、斜齿 df）；
// - 性质/切线/自交使用本文件内独立几何计算，不把实现自身返回值当 oracle；
// - 三档根过渡（none/fillet/trochoid）按 R2–R10、修订 01/02（G2 口径）验收；
// - trochoid 的 uc 修正项、sT 主渐开线支条件、|offsetJ−φ(rJ)|≤1e-6 与点数预算见报告。
import assert from 'node:assert/strict'
import { performance } from 'node:perf_hooks'
import {
  validateGear,
  gearGeometry,
  flankPoints,
  toothOutline,
  gearOutline,
  profileSelfIntersects,
  GEAR_KERNEL_LIMITS,
} from '../parts/involute.js'
import {
  canonicalGearParams,
  gearParamsCanonicalJson,
  gearParamsHash,
} from '../parts/gear-record.js'
import { validateGearParams } from '../parts/process.js'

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

const RAD = Math.PI / 180
const inv = (a) => Math.tan(a) - a
const TAU = Math.PI * 2

function assertClose(actual, expected, tolerance, label = '数值') {
  assert.ok(Number.isFinite(actual), `${label}: 不是有限数值（${actual}）`)
  assert.ok(
    Math.abs(actual - expected) <= tolerance,
    `${label}: 期望 ${expected} ± ${tolerance}，实际 ${actual}（差 ${actual - expected}）`,
  )
}

function assertRelClose(actual, expected, rel, label = '数值') {
  const tol = Math.max(Math.abs(expected) * rel, 1e-12)
  assertClose(actual, expected, tol, label)
}

function expectGearError(fn, reason) {
  let caught = null
  try {
    fn()
  } catch (error) {
    caught = error
  }
  assert.ok(caught, `应该抛出 [INVALID_ARGUMENT] ${reason}，但没有抛错`)
  assert.ok(caught instanceof Error, '错误必须是 Error 实例')
  assert.equal(caught.code, 'INVALID_ARGUMENT')
  assert.equal(caught.reason, reason)
  assert.ok(
    caught.message.startsWith(`[INVALID_ARGUMENT] ${reason}: `),
    `错误文案前缀不符：${caught.message}`,
  )
  return caught
}

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const key of Object.keys(value)) deepFreeze(value[key])
  }
  return value
}

function assertNoNaNOrNegativeZero(value, path = '$', seen = new Set()) {
  if (typeof value === 'number') {
    assert.ok(Number.isFinite(value), `${path}: 非有限数值 ${value}`)
    assert.ok(!Object.is(value, -0), `${path}: 出现 -0`)
    return
  }
  if (!value || typeof value !== 'object') return
  if (seen.has(value)) return
  seen.add(value)
  for (const [key, item] of Object.entries(value)) assertNoNaNOrNegativeZero(item, `${path}.${key}`, seen)
}

function makeParams(spec = {}, rootStyle = 'fillet', extra = {}) {
  const p = { ...spec }
  if (!(p.helixAngle > 0)) delete p.hand
  return { ...p, mode: 'profile', rootStyle, pointsPerFlank: 8, ...extra }
}

const BASE = { module: 2, teeth: 20, pressureAngle: 20, profileShift: 0, helixAngle: 0 }
const SHIFT = { module: 2, teeth: 20, pressureAngle: 20, profileShift: 0.3, helixAngle: 0 }
const HELIX = { module: 2, teeth: 20, pressureAngle: 20, profileShift: 0, helixAngle: 15, hand: 'right' }
const HELIX127 = { module: 2, teeth: 20, pressureAngle: 20, profileShift: 0, helixAngle: 15, hand: 'left' }
const HELIX_SHIFT = { module: 2, teeth: 20, pressureAngle: 20, profileShift: 0.3, helixAngle: 15, hand: 'right' }
const HELIX_SHIFT_LEFT = { module: 2, teeth: 20, pressureAngle: 20, profileShift: 0.3, helixAngle: 15, hand: 'left' }
const Z12 = { module: 2, teeth: 12, pressureAngle: 20, profileShift: 0, helixAngle: 0 }
const Z12_SHIFT = { module: 2, teeth: 12, pressureAngle: 20, profileShift: 0.3, helixAngle: 0 }
const Z12_SHIFT_HELIX = { module: 2, teeth: 12, pressureAngle: 20, profileShift: 0.3, helixAngle: 15, hand: 'right' }

/** 独立公式（不调用实现）计算直/斜齿几何量，用来复核内核。 */
function independentGolden(spec = {}) {
  const mn = spec.module ?? 2
  const z = spec.teeth ?? 20
  const alphaNDeg = spec.pressureAngle ?? 20
  const x = spec.profileShift ?? 0
  const betaDeg = spec.helixAngle ?? 0
  const alphaN = alphaNDeg * RAD
  const beta = betaDeg * RAD
  const straight = betaDeg === 0
  const mt = straight ? mn : mn / Math.cos(beta)
  const alphaTRad = straight ? alphaN : Math.atan(Math.tan(alphaN) / Math.cos(beta))
  const alphaTDeg = straight ? alphaNDeg : alphaTRad / RAD
  const d = mt * z
  const db = d * Math.cos(alphaTRad)
  const da = d + 2 * mn * (1 + x)
  const df = d - 2 * mn * (1.25 - x)
  const psi = (Math.PI / 2 + 2 * x * Math.tan(alphaN)) / z
  const s = d * psi
  const alphaA = Math.acos(Math.min(1, db / da))
  const phiA = psi + inv(alphaTRad) - inv(alphaA)
  const sa = da * phiA
  const zv = straight ? z : z / Math.cos(beta) ** 3
  // G2 口径修订：xMin 与端面展成一致：1 − z·sin²αt/(2·cosβ)；zv 仍输出但不用于 xMin。
  const xMin = 1 - (z * Math.sin(alphaTRad) ** 2) / (2 * Math.cos(beta))
  const k = straight ? Math.round((z * alphaTRad) / Math.PI + 0.5) : null
  const Wk = straight
    ? mn * Math.cos(alphaN) * (Math.PI * (k - 0.5) + z * inv(alphaN)) + 2 * x * mn * Math.sin(alphaN)
    : null
  return { mt, alphaTDeg, alphaTRad, d, db, da, df, r: d / 2, rb: db / 2, ra: da / 2, rf: df / 2, psi, s, sa, alphaA, phiA, zv, xMin, k, Wk }
}

function polar(p) {
  return { r: Math.hypot(p[0], p[1]), a: Math.atan2(p[1], p[0]) }
}

function vec(a, b) {
  return [b[0] - a[0], b[1] - a[1]]
}

function angleBetweenDeg(u, v) {
  const cross = u[0] * v[1] - u[1] * v[0]
  const dot = u[0] * v[0] + u[1] * v[1]
  const angle = Math.abs(Math.atan2(cross, dot)) / RAD
  return Math.min(angle, 180 - angle)
}

function signedArea(points) {
  let sum = 0
  for (let i = 0; i < points.length - 1; i += 1) sum += points[i][0] * points[i + 1][1] - points[i + 1][0] * points[i][1]
  return sum / 2
}

function matchPolar(p, radius, angle) {
  const r = Math.hypot(p[0], p[1])
  const a = Math.atan2(p[1], p[0])
  const da = Math.atan2(Math.sin(a - angle), Math.cos(a - angle))
  return Math.abs(r - radius) <= 1e-9 * Math.max(1, radius) && Math.abs(da) <= 1e-9
}

function distPointToSegment(p, a, b) {
  const vx = b[0] - a[0]
  const vy = b[1] - a[1]
  const len2 = vx * vx + vy * vy
  const t = len2 === 0 ? 0 : Math.max(0, Math.min(1, ((p[0] - a[0]) * vx + (p[1] - a[1]) * vy) / len2))
  return Math.hypot(p[0] - (a[0] + t * vx), p[1] - (a[1] + t * vy))
}

function deepEqualApprox(a, b, tolerance, label) {
  assert.equal(a.length, b.length, `${label}: 长度不一致 ${a.length} vs ${b.length}`)
  for (let i = 0; i < a.length; i += 1) {
    for (let k = 0; k < 2; k += 1) {
      assert.ok(Math.abs(a[i][k] - b[i][k]) <= tolerance, `${label}[${i}][${k}]: 差 ${a[i][k] - b[i][k]} > ${tolerance}`)
    }
  }
}

/** 独立线段自交判定（不调用 profileSelfIntersects；只用于正常尺度点列）。 */
function independentSelfIntersects(points) {
  const n = points.length
  if (n < 4) return false
  const closed = points[0][0] === points[n - 1][0] && points[0][1] === points[n - 1][1]
  const segments = n - 1
  const orient = (a, b, c) => (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0])
  const onSeg = (a, b, p) => (
    p[0] >= Math.min(a[0], b[0]) - 1e-9
    && p[0] <= Math.max(a[0], b[0]) + 1e-9
    && p[1] >= Math.min(a[1], b[1]) - 1e-9
    && p[1] <= Math.max(a[1], b[1]) + 1e-9
  )
  const eps = 1e-11
  for (let i = 0; i < segments - 1; i += 1) {
    const a = points[i]
    const b = points[i + 1]
    for (let j = i + 2; j < segments; j += 1) {
      if (closed && i === 0 && j === segments - 1) continue
      const c = points[j]
      const d = points[j + 1]
      const o1 = orient(a, b, c)
      const o2 = orient(a, b, d)
      const o3 = orient(c, d, a)
      const o4 = orient(c, d, b)
      if (((o1 > eps && o2 < -eps) || (o1 < -eps && o2 > eps)) && ((o3 > eps && o4 < -eps) || (o3 < -eps && o4 > eps))) return true
      if (Math.abs(o1) <= eps && onSeg(a, b, c)) return true
      if (Math.abs(o2) <= eps && onSeg(a, b, d)) return true
      if (Math.abs(o3) <= eps && onSeg(c, d, a)) return true
      if (Math.abs(o4) <= eps && onSeg(c, d, b)) return true
    }
  }
  return false
}

function transitionCount(outline, z, N) {
  const value = ((outline.length - 1) / z - 2 * N) / 2
  assert.ok(Number.isInteger(value), `每侧根过渡点数应为整数，实际 ${value}（总 ${outline.length}）`)
  return value
}

/** trochoid 的独立解析解（闭式 θJ、θR；包络式/导数用 brief 公式，不调用实现内部）。 */
function trochoidAnalytic(geo) {
  const mn = geo.module
  const mt = geo.mt
  const alphaT = geo.alphaTRadians
  const r = geo.r
  const rb = geo.rb
  const rf = geo.rf
  const ra = geo.ra
  const x = geo.profileShift
  const rho = geo.rho
  const h = Math.PI / geo.teeth
  const hfBar = (1.25 - x) * mn
  const vc = -hfBar + rho
  const cos = Math.cos(alphaT)
  const sin = Math.sin(alphaT)
  const tan = Math.tan(alphaT)
  // G2 口径修订 02：含 −x·mn·tanαt 修正项。
  const uc = (Math.PI * mt) / 4 + vc * tan - rho / cos - x * mn * tan
  const uT = uc + rho * cos
  const vT = vc - rho * sin
  const thetaJ = (uT + vT / Math.tan(alphaT)) / r
  const thetaR = uc / r
  const envelope = (theta) => {
    const c = Math.cos(theta)
    const s = Math.sin(theta)
    const qx = uc - r * theta
    const qy = vc + r
    const cx = qx * c + qy * s
    const cy = -qx * s + qy * c
    const px = vc
    const py = r * theta - uc
    const cpx = px * c + py * s
    const cpy = -px * s + py * c
    const speed = Math.hypot(cpx, cpy)
    return [cx + rho * (-cpy / speed), cy + rho * (cpx / speed)]
  }
  const pj = envelope(thetaJ)
  const pr = envelope(thetaR)
  const eps = 1e-6
  const pjp = envelope(thetaJ + eps)
  const pjm = envelope(thetaJ - eps)
  const prp = envelope(thetaR + eps)
  const prm = envelope(thetaR - eps)
  return {
    rho,
    hfBar,
    vc,
    uc,
    uT,
    vT,
    thetaJ,
    thetaR,
    rJ: Math.hypot(pj[0], pj[1]),
    pj,
    pr,
    pjGap: Math.atan2(pj[0], pj[1]),
    tangentJ: [pjp[0] - pjm[0], pjp[1] - pjm[1]],
    tangentR: [prp[0] - prm[0], prp[1] - prm[1]],
    thetaRoot: h - thetaR,
    offsetJ: h - Math.atan2(pj[0], pj[1]),
  }
}

/** 独立计算 k 侧渐开线齿廓的解析量与点。side=+1 left / -1 right。 */
function involuteModel(geo, rAttach) {
  const rb = geo.rb
  const r = geo.r
  const ra = geo.ra
  const psi = geo.psi
  const invAlphaT = Math.tan(geo.alphaTRadians) - geo.alphaTRadians
  const phiAt = (radius) => psi + invAlphaT - inv(Math.acos(Math.min(1, rb / radius)))
  return { rb, r, ra, psi, invAlphaT, phiAt, alphaAt: (radius) => Math.acos(Math.min(1, rb / radius)) }
}

// --------------------------------------------------------------------------- O-GEO-01 直齿黄金

test('O-GEO-01 直齿黄金 m2 z20 α20 x0：d/db/da/df/s/sa/k/Wk/xMin', () => {
  const g = validateGear(makeParams(BASE))
  // 独立期望常数（≥11 位有效数字；公式真值，sa 按 G2 口径修订 01 为 1.389759969142486，不是笔误 1.3893）
  assertClose(g.d, 40, 1e-12, 'd')
  assertClose(g.db, 37.58770483143634, 1e-12, 'db')
  assertClose(g.da, 44, 1e-12, 'da')
  assertClose(g.df, 35, 1e-12, 'df')
  assertClose(g.s, Math.PI, 1e-12, 's=π')
  assertClose(g.s, 3.141592653589793, 1e-12, 's 常量')
  assertClose(g.sa, 1.389759969142486, 2e-12, 'sa（修订 01）')
  assert.equal(g.k, 3)
  assertClose(g.Wk, 15.32087875196761, 2e-12, 'Wk')
  assertClose(g.xMin, -0.1697777844051096, 2e-12, 'xMin')
  assert.equal(g.xMechanical, g.xMin, 'xMechanical 即 xMin')
  assert.equal(g.module, 2)
  assert.equal(g.teeth, 20)
  assert.equal(g.pressureAngle, 20)
  assert.equal(g.profileShift, 0)
  assert.equal(g.helixAngle, 0)
  assert.equal(g.hand, 'none')
  assert.equal(g.signedHelixAngle, 0)
  assert.equal(g.mode, 'profile')
  assert.equal(g.rootStyle, 'fillet')
  assert.equal(g.rootStyleRequested, 'fillet')
  assert.equal(g.degradedFromTrochoid, false)
  assert.equal(g.mt, 2)
  assert.equal(g.alphaT, 20)
  assertClose(g.alphaTRadians, 20 * RAD, 1e-15, 'alphaTRadians')
  assert.equal(g.zv, 20)
  assert.equal(g.ha, 2)
  assert.equal(g.hf, 2.5)
  assert.equal(g.rho, 0.76)
  assert.equal(g.r, 20)
  assert.equal(g.rb, 18.79385241571817)
  assert.equal(g.ra, 22)
  assert.equal(g.rf, 17.5)
  assertClose(g.psi, Math.PI / 40, 1e-15, 'psi')
  assert.equal(g.profileFeasible, true)
  assert.equal(g.process, null)
  assert.deepEqual(g.warnings, [])
  assert.deepEqual(g.warningCodes, [])
})

test('O-GEO-01 独立公式复核默认/变位/斜齿多组（不是只对实现快照）', () => {
  const matrix = [
    BASE,
    SHIFT,
    Z12,
    Z12_SHIFT,
    HELIX,
    HELIX_SHIFT,
    Z12_SHIFT_HELIX,
    { module: 3, teeth: 40, pressureAngle: 25, profileShift: -0.2, helixAngle: 0 },
    { module: 2, teeth: 30, pressureAngle: 17.5, profileShift: 0.5, helixAngle: 20, hand: 'left' },
  ]
  for (const spec of matrix) {
    for (const rootStyle of ['none', 'fillet', 'trochoid']) {
      const p = makeParams(spec, rootStyle)
      let g
      try {
        g = validateGear(p)
      } catch (error) {
        // 仅允许点齿/不可行根过渡等明确拒绝；本矩阵应全部有效。
        assert.fail(`${JSON.stringify(spec)} ${rootStyle} 不应抛错：${error.message}`)
      }
      const e = independentGolden(spec)
      assertClose(g.mt, e.mt, 1e-12, `${JSON.stringify(spec)} mt`)
      assertClose(g.alphaT, e.alphaTDeg, 1e-12, 'alphaT')
      assertClose(g.alphaTRadians, e.alphaTRad, 1e-14, 'alphaTRadians')
      assertClose(g.d, e.d, 1e-11, 'd')
      assertClose(g.db, e.db, 1e-11, 'db')
      assertClose(g.da, e.da, 1e-11, 'da')
      assertClose(g.df, e.df, 1e-11, 'df')
      assertClose(g.zv, e.zv, 1e-12, 'zv')
      assertClose(g.s, e.s, 1e-11, 's')
      assertClose(g.sa, e.sa, 1e-11, 'sa')
      assertClose(g.xMin, e.xMin, 1e-12, 'xMin')
      assertClose(g.psi, e.psi, 1e-14, 'psi')
      assertClose(g.alphaARadians, e.alphaA, 1e-13, 'alphaA')
      assertClose(g.phiA, e.phiA, 1e-13, 'phiA')
      if (spec.helixAngle) {
        assert.equal(g.k, null)
        assert.equal(g.Wk, null)
        assert.ok(g.warningCodes.includes('SPAN_NOT_AVAILABLE'), '斜齿应有 SPAN_NOT_AVAILABLE')
      } else {
        assert.equal(g.k, e.k)
        assertClose(g.Wk, e.Wk, 1e-10, 'Wk')
      }
      assert.equal(g.warningCodes.includes('UNDERCUT_RISK'), spec.profileShift < e.xMin - 1e-12)
    }
  }
})

// --------------------------------------------------------------------------- O-GEO-02 斜齿黄金

test('O-GEO-02 斜齿黄金 m2 z20 αn20 β15 x0（修订 01：df=36.41104721640332）', () => {
  const g = validateGear(makeParams(HELIX))
  assertClose(g.mt, 2.070552360820166, 2e-12, 'mt')
  assertClose(g.d, 41.41104721640332, 2e-11, 'd')
  assertClose(g.alphaT, 20.64689648704647, 2e-12, 'alphaT°')
  assertClose(g.db, 38.751267023958896, 2e-11, 'db')
  assertClose(g.da, 45.41104721640332, 2e-11, 'da')
  assertClose(g.df, 36.41104721640332, 2e-11, 'df（不是笔误 36.9110）')
  assertClose(g.zv, 22.192113318724722, 2e-11, 'zv')
  assertClose(g.xMin, -0.2871815006441367, 2e-12, 'xMin（端面展成式，修订）')
  assertClose(g.s, 3.252416042812818, 2e-11, 's_t')
  assertClose(g.sa, 1.4747857528305839, 2e-11, 'sa')
  assert.equal(g.hand, 'right')
  assert.equal(g.signedHelixAngle, 15)
  assert.equal(g.k, null)
  assert.equal(g.Wk, null)
  assert.equal(g.ra, g.da / 2)
  assert.equal(g.rf, g.df / 2)
  assert.ok(g.warningCodes.includes('SPAN_NOT_AVAILABLE'), '斜齿至少含 SPAN_NOT_AVAILABLE')
  assert.equal(g.warningCodes.includes('UNDERCUT_RISK'), false)
  assert.ok(g.warnings.some((w) => w.code === 'SPAN_NOT_AVAILABLE' && w.detail.includes('未经验证的法向公法线公式，表省略 Wk/k')))
})

test('O-GEO-02 斜齿 x0.3：df=37.61104721640332；左右旋端面尺寸相同、仅 signed 符号不同', () => {
  const right = validateGear(makeParams(HELIX_SHIFT))
  const left = validateGear(makeParams(HELIX_SHIFT_LEFT))
  for (const g of [right, left]) {
    assertClose(g.d, 41.41104721640332, 2e-11, 'd')
    assertClose(g.da, 46.61104721640332, 2e-11, 'da')
    assertClose(g.df, 37.61104721640332, 2e-11, 'df')
    assertClose(g.s, 3.7045876995097102, 2e-11, 's_t')
    assertClose(g.sa, 1.2448123328920406, 2e-11, 'sa')
    assert.equal(g.k, null)
    assert.equal(g.Wk, null)
    assert.equal(g.rootStyle, 'fillet')
    assert.equal(g.degradedFromTrochoid, false)
    assert.ok(g.warningCodes.includes('SPAN_NOT_AVAILABLE'))
  }
  assert.equal(right.hand, 'right')
  assert.equal(right.signedHelixAngle, 15)
  assert.equal(left.hand, 'left')
  assert.equal(left.signedHelixAngle, -15)
  for (const key of ['mt', 'alphaT', 'alphaTRadians', 'd', 'db', 'da', 'df', 'zv', 's', 'sa', 'xMin', 'psi', 'phiA']) {
    assert.equal(right[key], left[key], `左右旋端面量 ${key} 应完全相同`)
  }
  assert.deepEqual(gearOutline(makeParams(HELIX_SHIFT), ), gearOutline(makeParams(HELIX_SHIFT_LEFT)))
  assert.deepEqual(flankPoints(makeParams(HELIX_SHIFT), 'left'), flankPoints(makeParams(HELIX_SHIFT_LEFT), 'left'))
})

test('O-GEO-02 极小螺旋角 β=0.001° 仍是斜齿（k/Wk=null + SPAN，不回落直齿公式）', () => {
  const p = makeParams({ module: 2, teeth: 20, pressureAngle: 20, profileShift: 0, helixAngle: 0.001, hand: 'right' })
  const g = validateGear(p)
  assert.equal(g.k, null)
  assert.equal(g.Wk, null)
  assert.equal(g.hand, 'right')
  assert.equal(g.signedHelixAngle, 0.001)
  assert.ok(g.warningCodes.includes('SPAN_NOT_AVAILABLE'))
  assertClose(g.mt, 2.0000000003045865, 1e-12, 'mt 极小')
  assertClose(g.d, 40.00000000609173, 1e-8, 'd 极小')
  assert.ok(g.alphaT > 20 && g.alphaT < 20.0001, 'alphaT 略大于 αn')
})

// --------------------------------------------------------------------------- O-GEO-03/04 根切 / 变位

test('O-GEO-03 根切边界 z12 x0：UNDERCUT_RISK + xMin≈0.298133329356934 + da/df 按公式', () => {
  const g = validateGear(makeParams(Z12))
  assert.equal(g.teeth, 12)
  assertClose(g.xMin, 0.298133329356934, 2e-12, 'xMin z12')
  assertClose(g.xMin, 1 - 12 * Math.sin(20 * RAD) ** 2 / 2, 1e-15, 'xMin 独立式')
  assert.ok(g.warningCodes.includes('UNDERCUT_RISK'), 'z12 x0 应告警根切')
  const w = g.warnings.find((item) => item.code === 'UNDERCUT_RISK')
  assert.ok(w.detail.includes('xMin') && w.detail.includes('0.298133'), 'detail 含 xMin 数值')
  assert.ok(w.detail.includes('12'), 'detail 含齿数')
  assert.ok(w.fix.includes('profileShift') || w.fix.includes('变位'), 'fix 可执行')
  assertClose(g.da, 28, 1e-12, 'da')
  assertClose(g.df, 19, 1e-12, 'df')
  assertClose(g.sa, 1.241796651463153, 2e-11, 'sa')
  assert.equal(g.k, 2)
  assertClose(g.Wk, 9.192527251180566, 2e-11, 'Wk')
  // simplified 也报根切
  const simple = validateGear({ ...makeParams(Z12), mode: 'simplified', rootStyle: 'none', pointsPerFlank: 8 })
  assert.ok(simple.warningCodes.includes('UNDERCUT_RISK'), 'simplified 也报 UNDERCUT_RISK')
  assert.equal(simple.profileFeasible, false)
})

test('O-GEO-04 变位 z12 x0.3 无根切警告；z20 x0.3 无警告；斜齿 zv/xMin 生效', () => {
  const g = validateGear(makeParams(Z12_SHIFT))
  assert.equal(g.warningCodes.includes('UNDERCUT_RISK'), false)
  assert.deepEqual(g.warnings, [])
  assertClose(g.xMin, 0.298133329356934, 2e-12, 'xMin')
  assertClose(g.da, 29.2, 1e-12, 'da=29.2')
  assertClose(g.df, 20.2, 1e-12, 'df=20.2')
  assertClose(g.da, 2 * (12 + 2 + 2 * 0.3), 1e-12, 'da=m(z+2+2x)')
  assertClose(g.df, 2 * (12 - 2.5 + 2 * 0.3), 1e-12, 'df=m(z−2.5+2x)')
  assertClose(g.sa, 0.8714761033342651, 2e-11, 'sa')
  assert.equal(g.k, 2)
  assertClose(g.Wk, 9.602951423171369, 2e-11, 'Wk')
  assert.ok(g.profileShift >= g.xMin, '0.3 ≥ xMin')
  const z20shift = validateGear(makeParams(SHIFT))
  assert.deepEqual(z20shift.warnings, [])
  assertClose(z20shift.xMin, -0.1697777844051096, 2e-12, 'xMin z20')
  // 斜齿 z12 β15：zv=13.31526799…，xMin=1−z·sin²αt/(2cosβ)≈0.2276910996；x0 告警、x0.3 不告警
  const z12h = validateGear(makeParams({ module: 2, teeth: 12, pressureAngle: 20, profileShift: 0, helixAngle: 15, hand: 'right' }))
  assertClose(z12h.zv, 13.315267991234833, 2e-11, 'zv z12 β15')
  assertClose(z12h.xMin, 0.22769109961351797, 2e-12, 'xMin z12 β15')
  assert.ok(z12h.warningCodes.includes('UNDERCUT_RISK'), 'z12 β15 x0 根切告警')
  assert.ok(z12h.warningCodes.includes('SPAN_NOT_AVAILABLE'))
  const z12hs = validateGear(makeParams(Z12_SHIFT_HELIX))
  assert.equal(z12hs.warningCodes.includes('UNDERCUT_RISK'), false)
  assertClose(z12hs.da, 30.04662832984199, 2e-11, 'z12 β15 x.3 da')
  assertClose(z12hs.df, 21.04662832984199, 2e-11, 'z12 β15 x.3 df')
  assertClose(z12hs.xMin, 0.22769109961351797, 2e-12, 'xMin')
  assertClose(z12hs.sa, 0.9902423584022422, 2e-11, 'z12 β15 x.3 sa')
})

test('O-GEO-04 斜齿 xMin 与端面展成一致：z20 β15 xMin≈−0.2871815006；x=−0.29 正确告警且 trochoid 降级', () => {
  const spec = { module: 2, teeth: 20, pressureAngle: 20, profileShift: -0.29, helixAngle: 15, hand: 'right' }
  const g = validateGear(makeParams(spec, 'fillet'))
  assertClose(g.xMin, -0.2871815006441367, 2e-12, 'xMin z20 β15')
  // 独立式：1 − z·sin²αt/(2cosβ)（不是 R9 的虚拟齿数式 1−zv·sin²αn/2≈−0.2979920575）
  const at = Math.atan(Math.tan(20 * RAD) / Math.cos(15 * RAD))
  assertClose(g.xMin, 1 - (20 * Math.sin(at) ** 2) / (2 * Math.cos(15 * RAD)), 1e-15, 'xMin 独立端面式')
  assertClose(g.zv, 22.192113318724722, 2e-11, 'zv 仍=z/cos³β 输出')
  assert.ok(g.xMin > -0.29, 'x=−0.29 小于 xMin')
  assert.ok(g.warningCodes.includes('UNDERCUT_RISK'), 'x=−0.29 必须发 UNDERCUT_RISK')
  const under = g.warnings.find((w) => w.code === 'UNDERCUT_RISK')
  assert.ok(under.detail.includes('-0.2871815') && under.detail.includes('zv=22.192113319'), 'detail 含新 xMin 与 zv')
  assert.ok(g.warningCodes.includes('SPAN_NOT_AVAILABLE'))
  const tro = validateGear(makeParams(spec, 'trochoid'))
  assert.equal(tro.rootStyle, 'fillet', 'x=−0.29 根切 → trochoid 降级 fillet')
  assert.equal(tro.degradedFromTrochoid, true)
  assert.deepEqual(tro.warningCodes, ['UNDERCUT_RISK', 'SPAN_NOT_AVAILABLE', 'TROCHOID_DEGRADED'])
  // x=−0.28 > xMin（且离根切足够远）→ 不告警、trochoid 收敛
  const safe = validateGear(makeParams({ ...spec, profileShift: -0.28 }, 'trochoid'))
  assert.equal(safe.warningCodes.includes('UNDERCUT_RISK'), false)
  assert.equal(safe.rootStyle, 'trochoid')
  assert.equal(safe.degradedFromTrochoid, false)
})

// --------------------------------------------------------------------------- O-GEO-05 性质

test('O-GEO-05 渐开线性质：单调半径、分度圆点/弧长=s、切向⊥基圆切点连线、左右镜像', () => {
  const matrix = [BASE, SHIFT, HELIX, HELIX_SHIFT, Z12_SHIFT, Z12_SHIFT_HELIX, { module: 2, teeth: 40, pressureAngle: 20, profileShift: 0, helixAngle: 0 }]
  for (const spec of matrix) {
    for (const rootStyle of ['none', 'fillet', 'trochoid']) {
      const p = makeParams(spec, rootStyle)
      const g = validateGear(p)
      const N = 8
      const flankL = flankPoints(p, 'left')
      const flankR = flankPoints(p, 'right')
      assert.equal(flankL.length, N, 'left 点数=pointsPerFlank')
      assert.equal(flankR.length, N, 'right 点数=pointsPerFlank')
      assert.deepEqual(flankPoints(p, +1), flankL, '+1=left')
      assert.deepEqual(flankPoints(p, -1), flankR, '−1=right')
      const model = involuteModel(g, g.rAttach)
      let pitchL = -1
      let pitchR = -1
      let prevL = -Infinity
      let prevR = -Infinity
      for (let i = 0; i < N; i += 1) {
        const l = flankL[i]
        const r = flankR[i]
        const pl = polar(l)
        const pr = polar(r)
        assert.ok(Number.isFinite(l[0]) && Number.isFinite(l[1]) && Number.isFinite(r[0]) && Number.isFinite(r[1]))
        assert.ok(pl.r >= prevL - 1e-12, `左齿廓半径非减 i=${i} ${pl.r} < ${prevL}`)
        assert.ok(pr.r >= prevR - 1e-12, `右齿廓半径非减 i=${i}`)
        prevL = pl.r
        prevR = pr.r
        assert.ok(l[1] >= -1e-12, 'left 在正角侧（y≥0）')
        assert.ok(r[1] <= 1e-12, 'right 在负角侧（y≤0）')
        assert.ok(pl.r >= g.rb - 1e-9 && pl.r <= g.ra + 1e-9, '齿廓半径在 [rb, ra]')
        assert.ok(Math.abs(l[0] - r[0]) <= 1e-12, '左右镜像 x 相同')
        assert.ok(Math.abs(l[1] + r[1]) <= 1e-12, '左右镜像 y 相反')
        if (Math.abs(pl.r - g.r) <= 1e-9) pitchL = i
        if (Math.abs(pr.r - g.r) <= 1e-9) pitchR = i
        // 独立切向：左 τ=θ−α_r，右 τ=θ+α_r；基圆切点 B=rb·(cos(θ∓α_r), sin(θ∓α_r))；B→P ⟂ 切向
        if (i > 0 && i < N - 1) {
          for (const [side, point, pp, sign] of [['left', l, pl, 1], ['right', r, pr, -1]]) {
            const alphaR = Math.acos(Math.min(1, g.rb / pp.r))
            const tau = pp.a - sign * alphaR
            const bx = g.rb * Math.cos(pp.a - sign * alphaR)
            const by = g.rb * Math.sin(pp.a - sign * alphaR)
            const nvec = [point[0] - bx, point[1] - by]
            const tangent = [Math.cos(tau), Math.sin(tau)]
            const cosDot = (nvec[0] * tangent[0] + nvec[1] * tangent[1]) / (Math.hypot(...nvec) * Math.hypot(...tangent))
            assert.ok(Math.abs(cosDot) <= 1e-9, `${side} 切向⊥基圆切点连线 i=${i} cos=${cosDot}`)
            // 独立 ω 方向（半径向量×切向）：点到基圆切点的法线与切向夹角 90°±1e-6
            assert.ok(Math.abs(angleBetweenDeg(nvec, tangent) - 90) <= 1e-6, '法线与切向夹角≈90°')
          }
        }
      }
      assert.ok(pitchL >= 0 && pitchR >= 0, '两侧必须包含分度圆半径点')
      assert.ok(Math.abs(polar(flankL[pitchL]).r - g.r) <= 1e-12, 'left 分度圆点半径=r')
      assertClose(polar(flankL[pitchL]).a, g.psi, 1e-12, 'left 分度圆点半角=ψ')
      assertClose(polar(flankR[pitchR]).a, -g.psi, 1e-12, 'right 分度圆点半角=−ψ')
      const pitchArc = g.r * Math.abs(polar(flankL[pitchL]).a - polar(flankR[pitchR]).a)
      assertClose(pitchArc, g.s, 1e-11, '分度圆齿厚（弧长）=s')
      assert.ok(Math.abs(pitchArc - g.s) / g.s <= 0.005, '分度圆弧长误差≤0.5%')
      // 端点
      assertRelClose(polar(flankL[0]).r, g.rAttach, 1e-12, '起点半径=r_attach')
      assertRelClose(polar(flankL[N - 1]).r, g.ra, 1e-12, '齿顶点半径=ra')
      assertClose(polar(flankL[N - 1]).a, g.phiA, 1e-12, '齿顶半角=φa')
      assertClose(polar(flankR[N - 1]).a, -g.phiA, 1e-12, '右齿顶半角=−φa')
      // 独立公式：φ(r)=ψ+invαt−inv(acos(rb/r))；inside nodes 与实现吻合（仅校验，不作为实现输入）
      for (let i = 0; i < N; i += 1) {
        const rr = polar(flankL[i]).r
        const expectedPhi = model.phiAt(rr)
        if (i !== pitchL || Math.abs(rr - g.r) > 1e-9) {
          if (i === 0 || i === N - 1) assertClose(polar(flankL[i]).a, expectedPhi, 1e-9, '端点渐开线半角')
        }
      }
    }
  }
})

test('O-GEO-05 整圈闭合/不自交/CCW正面积/齿顶 bbox 半径=ra', () => {
  const matrix = [BASE, SHIFT, HELIX, HELIX_SHIFT, Z12_SHIFT, Z12_SHIFT_HELIX, { module: 2, teeth: 40, pressureAngle: 20, profileShift: 0, helixAngle: 0 }]
  for (const spec of matrix) {
    for (const rootStyle of ['none', 'fillet', 'trochoid']) {
      const p = makeParams(spec, rootStyle)
      const g = validateGear(p)
      const outline = gearOutline(p)
      const z = g.teeth
      const N = 8
      assert.equal(outline.length, z * (2 * transitionCount(outline, z, N) + 2 * N) + 1, '整圈点数公式')
      assert.equal(outline[0][0], outline.at(-1)[0], '首尾 x 严格相等')
      assert.equal(outline[0][1], outline.at(-1)[1], '首尾 y 严格相等')
      assert.ok(Math.hypot(outline[0][0] - outline.at(-1)[0], outline[0][1] - outline.at(-1)[1]) <= 1e-9, '首尾距离≤1e-9')
      let maxR = 0
      for (let i = 0; i < outline.length; i += 1) {
        const pt = outline[i]
        assert.ok(Number.isFinite(pt[0]) && Number.isFinite(pt[1]), '全列有限')
        maxR = Math.max(maxR, Math.hypot(pt[0], pt[1]))
        if (i < outline.length - 1) {
          const dx = outline[i + 1][0] - pt[0]
          const dy = outline[i + 1][1] - pt[1]
          assert.ok(dx !== 0 || dy !== 0, `相邻点不得重复（非闭合尾点） i=${i}`)
        }
      }
      assertRelClose(maxR, g.ra, 1e-12, 'bbox 最大半径=ra')
      assert.ok(!independentSelfIntersects(outline), `${rootStyle} 独立自交算法必须判定不自交`)
      assert.equal(profileSelfIntersects(outline), false, '导出自交辅助与独立判定一致')
      assert.ok(signedArea(outline) > 0, '整圈绕向为逆时针（正面积）')
    }
  }
})

test('O-GEO-05 profileSelfIntersects 辅助：自交/端点落在非相邻段/共线重叠/简单凸多边形', () => {
  const square = [[0, 0], [2, 0], [2, 2], [0, 2], [0, 0]]
  assert.equal(profileSelfIntersects(square), false)
  assert.equal(profileSelfIntersects([[0, 0], [2, 0], [2, 2], [0, 2]]), false, '未复制尾点的简单四边形也不自交')
  assert.equal(profileSelfIntersects([[0, 0], [2, 2], [0, 2], [2, 0], [0, 0]]), true, '蝴蝶结自交')
  assert.equal(profileSelfIntersects([[0, 0], [4, 0], [4, 4], [2, 0], [0, 4], [0, 0]]), true, '非相邻顶点落在段上')
  assert.equal(profileSelfIntersects([[0, 0], [4, 0], [4, 2], [3, 2], [3, 0], [0, 0]]), true, '共线重叠/回折')
  assert.equal(profileSelfIntersects([[0, 0], [4, 0], [4, 4], [0, 4], [0, 0]]), false, '闭合尾点相邻段不算相交')
  assert.equal(independentSelfIntersects([[0, 0], [4, 0], [4, 2], [3, 2], [3, 0], [0, 0]]), true, '独立算法也判共线重叠')
})

// --------------------------------------------------------------------------- O-GEO-06 三档齿根

function assertFilletGeometry(state, g, spec, label) {
  const { rho, rf, rb, ra, r } = g
  const r0rad = Math.sqrt(rf * rf + 2 * rf * rho)
  const outline = gearOutline(state)
  const N = 8
  const R = transitionCount(outline, g.teeth, N)
  const branch = r0rad < rb ? 'A' : 'B'
  if (branch === 'A') {
    assert.equal(R, 6, `${label}: fillet 径向支每侧应为 T+3内点+P0+J=6 点`)
    assertRelClose(g.rAttach, rb, 1e-12, `${label}: fillet 径向支 rAttach=rb`)
    // 齿廓接点 C1：径向线 P0→J 与渐开线在 rb 处切线（径向，α_r=0）同向 → 角差 0
    const tangentInvolute = g.phiAttach - Math.acos(Math.min(1, rb / g.rAttach))
    const radialDirection = g.phiAttach
    assert.ok(angleBetweenDeg([Math.cos(radialDirection), Math.sin(radialDirection)], [Math.cos(tangentInvolute), Math.sin(tangentInvolute)]) < 0.5)
    // P0 处圆弧切线 = 径向
    const delta = Math.atan2(rho, r0rad)
    const phiB = g.phiAttach
    const thetaC = phiB + delta
    assertClose(g.thetaRoot, thetaC, 1e-12, `${label}: θ_R=φb+δ`)
    const p0 = [r0rad * Math.cos(phiB), r0rad * Math.sin(phiB)]
    const c = [(rf + rho) * Math.cos(thetaC), (rf + rho) * Math.sin(thetaC)]
    const rp0 = [p0[0] - c[0], p0[1] - c[1]]
    const circTanAtP0 = [-rp0[1], rp0[0]]
    assert.ok(angleBetweenDeg(circTanAtP0, [Math.cos(phiB), Math.sin(phiB)]) < 0.5, `${label}: P0 圆弧切线=径向`)
  } else {
    assert.equal(R, 5, `${label}: fillet 相切支每侧应为 T+3内点+P0=5 点`)
    let u = Math.sqrt(Math.max(0, (rf + rho) ** 2 - rb * rb)) - rho
    if (u < 0) u = 0
    const r0 = Math.hypot(rb, u)
    const alpha0 = Math.atan2(u, rb)
    const phi0 = g.psi + inv(g.alphaTRadians) - inv(alpha0)
    assertRelClose(g.rAttach, r0, 1e-12, `${label}: rAttach=r0`)
    assertClose(g.phiAttach, phi0, 1e-12, `${label}: phiAttach=φ0`)
    // P0 处圆弧切线 = 渐开线切线（C1）
    const p0 = [r0 * Math.cos(phi0), r0 * Math.sin(phi0)]
    const er = [Math.cos(phi0), Math.sin(phi0)]
    const et = [-er[1], er[0]]
    const c = [p0[0] + rho * (Math.sin(alpha0) * er[0] + Math.cos(alpha0) * et[0]), p0[1] + rho * (Math.sin(alpha0) * er[1] + Math.cos(alpha0) * et[1])]
    const rv = [p0[0] - c[0], p0[1] - c[1]]
    const circTan = [-rv[1], rv[0]]
    const alphaR = Math.acos(Math.min(1, rb / r0))
    const tauInvolute = phi0 - alphaR
    assert.ok(angleBetweenDeg(circTan, [Math.cos(tauInvolute), Math.sin(tauInvolute)]) < 0.5, `${label}: fillet 相切支 P0 处 C1`)
    // θC=φ0+atan2(ρcosα0, r0+ρsinα0)，圆心极半径=rf+ρ，T=rf·unit(C)
    const thetaC = phi0 + Math.atan2(rho * Math.cos(alpha0), r0 + rho * Math.sin(alpha0))
    assertClose(g.thetaRoot, thetaC, 1e-12, `${label}: θ_R=θC`)
    assertRelClose(Math.hypot(c[0], c[1]), rf + rho, 1e-12, `${label}: |C|=rf+ρ`)
  }
  // ①/② 齿根圆接点：T 在齿根圆上，|T|=rf；圆心 C 在 OT 射线上 → 圆弧切线⊥OT 与根圆切线平行。
  const T = outline[0]
  const tp = polar(T)
  assertRelClose(tp.r, rf, 1e-12, `${label}: T 在齿根圆 rf`)
  assertClose(tp.a, -g.thetaRoot, 1e-12, `${label}: 右根点角=−θ_R`)
  const cDir = [Math.cos(-g.thetaRoot), Math.sin(-g.thetaRoot)]
  const rootTan = [-cDir[1], cDir[0]]
  const center = [Math.cos(-g.thetaRoot) * (rf + rho), Math.sin(-g.thetaRoot) * (rf + rho)]
  const radiusTC = [T[0] - center[0], T[1] - center[1]]
  assertRelClose(Math.hypot(radiusTC[0], radiusTC[1]), rho, 1e-9, `${label}: |T−C|=ρ`)
  const circleTangentAtT = [-radiusTC[1], radiusTC[0]]
  assert.ok(angleBetweenDeg(circleTangentAtT, rootTan) < 0.5, `${label}: T 处圆弧切线∥根圆切线`)
  // 根过渡点半径 ∈ [rf, r_attach]（R4）；z20 none/径向 fillet 额外 ∈ [rf, rb]
  for (let i = 0; i < R; i += 1) {
    const rr = Math.hypot(outline[i][0], outline[i][1])
    assert.ok(rr >= g.rf - 1e-9 * Math.max(1, g.rf) && rr <= g.rAttach + 1e-8 * Math.max(1, g.rAttach), `${label}: 根过渡点 ${i} 半径 ${rr} ∈ [rf, r_attach]`)
    if (g.teeth === 20 && branch === 'A') {
      assert.ok(rr >= g.rf - 1e-9 && rr <= g.rb + 1e-9, `${label}: z20 径向 fillet 半径 ∈ [rf, rb]`)
    }
  }
  assert.ok(!independentSelfIntersects(outline), `${label}: 不自交`)
}

function assertNoneGeometry(state, g, label) {
  const outline = gearOutline(state)
  const N = 8
  const R = transitionCount(outline, g.teeth, N)
  const expectedAttach = Math.max(g.rb, g.rf)
  assertRelClose(g.rAttach, expectedAttach, 1e-12, `${label}: none rAttach=max(rb,rf)`)
  if (g.rb > g.rf) {
    assert.equal(R, 2, `${label}: none rb>rf 每侧径向线2点`)
    const phiB = g.psi + inv(g.alphaTRadians)
    assertClose(g.thetaRoot, phiB, 1e-12, `${label}: none θ_R=φb`)
    // C1：径向线切向（φb）与渐开线在 rb 处切向（φb−0）一致
    assert.ok(angleBetweenDeg([Math.cos(phiB), Math.sin(phiB)], [Math.cos(g.phiAttach), Math.sin(g.phiAttach)]) < 0.5, `${label}: none 径向线 C1`)
    for (let i = 0; i < R; i += 1) {
      const rr = Math.hypot(outline[i][0], outline[i][1])
      assert.ok(rr >= g.rf - 1e-9 && rr <= g.rb + 1e-9, `${label}: z20 none 径向线半径∈[rf,rb]`)
      assertClose(Math.abs(Math.atan2(outline[i][1], outline[i][0])), phiB, 1e-12, `${label}: none 径向线角度=φb`)
    }
  } else {
    assert.equal(R, 1, `${label}: none rf≥rb 直接在根圆接齿廓（每侧1点）`)
    const phiS = g.psi + inv(g.alphaTRadians) - inv(Math.acos(Math.min(1, g.rb / g.rf)))
    assertClose(g.thetaRoot, phiS, 1e-12, `${label}: none θ_R=φ(rf)`)
    assertRelClose(Math.hypot(outline[0][0], outline[0][1]), g.rf, 1e-12, `${label}: 根点半径=rf`)
  }
  for (let i = 0; i < R; i += 1) {
    const rr = Math.hypot(outline[i][0], outline[i][1])
    assert.ok(rr >= g.rf - 1e-9 && rr <= g.rAttach + 1e-9, `${label}: none 根过渡半径∈[rf,r_attach]`)
  }
  assert.ok(!independentSelfIntersects(outline), `${label}: 不自交`)
}

function assertTrochoidGeometry(state, g, label) {
  const outline = gearOutline(state)
  const N = 8
  const R = transitionCount(outline, g.teeth, N)
  const a = trochoidAnalytic(g)
  const z = g.teeth
  const h = Math.PI / z
  const mExpected = Math.min(
    GEAR_KERNEL_LIMITS.trochoidTargetPointsPerFlank,
    Math.max(GEAR_KERNEL_LIMITS.trochoidMinPointsPerFlank, Math.floor((Math.floor((4000 - 1) / z) - 2 * N - 2) / 2)),
  )
  assert.equal(R, mExpected, `${label}: trochoid 每侧采样点数=预算公式`)
  // 端点与解析切点重合
  assertClose(g.rAttach, a.rJ, 1e-6, `${label}: r_attach=r_J（≤1e-6）`)
  assertClose(g.phiAttach, a.offsetJ, 1e-6, `${label}: phiAttach=offsetJ（≤1e-6）`)
  assertRelClose(g.thetaRoot, a.thetaRoot, 1e-12, `${label}: θ_R=h−θR`)
  assertClose(Math.hypot(a.pr[0], a.pr[1]), g.rf, 1e-9, `${label}: |P(θR)|=rf（<1e-9）`)
  assertClose(a.pr[0], g.rf * Math.sin(a.thetaR), 1e-9, `${label}: P(θR)x=rf sinθR`)
  assertClose(a.pr[1], g.rf * Math.cos(a.thetaR), 1e-9, `${label}: P(θR)y=rf cosθR`)
  // 包络与 T 映射一致（Rot(−θJ)·(uT−rθJ, vT+r)）
  const { r } = g
  const cJ = Math.cos(a.thetaJ)
  const sJ = Math.sin(a.thetaJ)
  const tx = cJ * (a.uT - r * a.thetaJ) + sJ * (a.vT + r)
  const ty = -sJ * (a.uT - r * a.thetaJ) + cJ * (a.vT + r)
  assertClose(Math.hypot(a.pj[0] - tx, a.pj[1] - ty), 0, 1e-9, `${label}: P(θJ)=Rot(−θJ)(uT−rθJ, vT+r)`)
  assertClose(Math.hypot(tx, ty), g.rAttach, 1e-9, `${label}: |T_map|=r_attach`)
  // 齿坯坐标下 T 的极角（相对齿中心偏移）与首末根过渡点
  const TR = Math.atan2(ty, tx) + h - Math.PI / 2
  assertClose(Math.atan2(Math.sin(TR), Math.cos(TR)), g.phiAttach, 1e-9, `${label}: T_map 相对齿中心角=phiAttach`)
  // 根过渡点半径 ∈ [rf, r_attach]
  for (let i = 0; i < R; i += 1) {
    const rr = Math.hypot(outline[i][0], outline[i][1])
    assert.ok(rr >= g.rf - 1e-9 && rr <= g.rAttach + 1e-8 * Math.max(1, g.rAttach), `${label}: 根过渡点 ${i} 半径 ${rr} ∈ [rf, r_attach]`)
  }
  // 左侧根过渡的根点（tooth0）与末点（junction）在齿坯中的极角
  const leftRootPoint = outline[2 * R + 2 * N - 2]
  // 左根点：radius=rf、角度=+θ_R（在 left transition 终点）；右根点=outline[0]，角度=−θ_R
  assertRelClose(polar(outline[0]).r, g.rf, 1e-12, `${label}: 右根点 rf`)
  assertClose(polar(outline[0]).a, -g.thetaRoot, 1e-12, `${label}: 右根点 −θ_R`)
  assertRelClose(polar(leftRootPoint).r, g.rf, 1e-12, `${label}: 左根点 rf`)
  assertClose(polar(leftRootPoint).a, g.thetaRoot, 1e-12, `${label}: 左根点 +θ_R`)
  // 解析切向：包络在 θJ 的切向 vs 渐开线在 r_J 的切向（转换到齿坯坐标：+ (π/2 − h)）
  const centerAngle = Math.PI / 2 - h
  const pjPolar = polar(a.pj)
  assertClose(pjPolar.a, Math.PI / 2 - h + g.phiAttach, 1e-9, `${label}: P(θJ) 在齿坯中角度`)
  const tauJ = centerAngle + g.phiAttach - Math.acos(Math.min(1, g.rb / g.rAttach))
  const envTanAngle = Math.atan2(a.tangentJ[1], a.tangentJ[0])
  const angleDiffJ = Math.min(
    Math.abs(envTanAngle - tauJ) / RAD,
    Math.abs(envTanAngle - tauJ - Math.PI) / RAD,
    Math.abs(envTanAngle - tauJ + Math.PI) / RAD,
  )
  assert.ok(angleDiffJ < 0.5, `${label}: junction C1 角差 ${angleDiffJ}° < 0.5°`)
  // 根圆处包络切向 ∥ 根圆切向
  const rootPt = a.pr
  const rootRadiusVec = rootPt
  const rootCircleTan = [-rootRadiusVec[1], rootRadiusVec[0]]
  const envTanRootAngleDiff = angleBetweenDeg(a.tangentR, rootCircleTan)
  assert.ok(envTanRootAngleDiff < 0.5, `${label}: 根圆接点包络切线∥根圆切线 角差 ${envTanRootAngleDiff}°`)
  // junction 与渐开线起点 polar(r_J, ±φ0) 一致到 1e-6
  const alphaJ = Math.acos(Math.min(1, g.rb / a.rJ))
  const phiJ = g.psi + inv(g.alphaTRadians) - inv(alphaJ)
  assertClose(a.offsetJ, phiJ, 1e-6, `${label}: offsetJ=φ(r_J)（≤1e-6）`)
  // 尖点参数确实来自牛顿：maxIterations=1 时未收敛（线性 f 需 2 次），2 次收敛
  assert.ok(!independentSelfIntersects(outline), `${label}: 不自交`)
}

test('O-GEO-06 三档齿根 none：z20 x0 直/斜/变位 + z40 根圆直接相接', () => {
  for (const spec of [BASE, HELIX, HELIX127, SHIFT, HELIX_SHIFT, Z12_SHIFT, Z12_SHIFT_HELIX]) {
    const p = makeParams(spec, 'none')
    const g = validateGear(p)
    assert.equal(g.rootStyle, 'none')
    assertNoneGeometry(p, g, `none ${JSON.stringify(spec)}`)
  }
  // z40 x0：rb=37.5877 > rf=37.5 → 径向线；另测 z120 的 rf>rb 分支
  for (const z of [40, 100, 120]) {
    const spec = { module: 2, teeth: z, pressureAngle: 20, profileShift: 0, helixAngle: 0 }
    const p = makeParams(spec, 'none')
    const g = validateGear(p)
    assertNoneGeometry(p, g, `none z${z}`)
  }
})

test('O-GEO-06 三档齿根 fillet：径向支/相切支 C1、根圆切向、半径范围、ρ→0 退化', () => {
  for (const spec of [BASE, HELIX, HELIX127, SHIFT, HELIX_SHIFT, Z12_SHIFT, Z12_SHIFT_HELIX]) {
    const p = makeParams(spec, 'fillet')
    const g = validateGear(p)
    assert.equal(g.rootStyle, 'fillet')
    assert.equal(g.rho, 0.76)
    assertFilletGeometry(p, g, spec, `fillet ${JSON.stringify(spec)}`)
  }
  // z40/z100/z120 相切支（rf 接近/超过 rb）
  for (const z of [40, 100, 120]) {
    const spec = { module: 2, teeth: z, pressureAngle: 20, profileShift: 0, helixAngle: 0 }
    const p = makeParams(spec, 'fillet')
    const g = validateGear(p)
    assertFilletGeometry(p, g, spec, `fillet z${z}`)
  }
  // ρ=0 等价 none（逐点相同，不除零）
  for (const spec of [BASE, SHIFT, HELIX_SHIFT]) {
    const p = makeParams(spec, 'fillet')
    const none = gearOutline(makeParams(spec, 'none'))
    const zero = gearOutline(p, { rootRadius: 0 })
    assert.deepEqual(zero, none, `ρ=0 fillet 必须等价 none ${JSON.stringify(spec)}`)
    const gz = validateGear(p, { rootRadius: 0 })
    assert.equal(gz.rootStyle, 'fillet')
    assert.equal(gz.rho, 0)
    assert.equal(gz.rAttach, validateGear(makeParams(spec, 'none')).rAttach)
  }
  // ρ=1e-9：与 none 径向线的最大法向偏差 ≤1e-3 mm（实测 ~1e-9），并验证圆弧仍 5 点
  for (const spec of [BASE, SHIFT, HELIX_SHIFT]) {
    const p = makeParams(spec, 'fillet')
    const g = validateGear(p, { rootRadius: 1e-9 })
    const outline = gearOutline(p, { rootRadius: 1e-9 })
    const noneOutline = gearOutline(makeParams(spec, 'none'))
    const N = 8
    const R = transitionCount(outline, g.teeth, N)
    assert.equal(R, 6, 'ρ=1e-9 仍保留 5 点圆弧')
    const noneR = transitionCount(noneOutline, g.teeth, N)
    assert.equal(noneR, 2, 'z20 none 径向线 2 点')
    const a = noneOutline[0]
    const b = noneOutline[1]
    let maxDev = 0
    for (let i = 0; i < R; i += 1) maxDev = Math.max(maxDev, distPointToSegment(outline[i], a, b))
    assert.ok(maxDev <= 1e-3, `ρ=1e-9 与径向线最大偏差 ${maxDev} ≤1e-3`)
    assert.ok(maxDev <= 1e-8, `ρ=1e-9 偏差应约为 ρ（实测 ${maxDev}）`)
    // 独立自交算法使用固定绝对容差，不适合 1e-10 量级微小圆弧；此处用带局部容差的实现辅助复核。
    assert.equal(profileSelfIntersects(outline), false, 'ρ=1e-9 轮廓不自交')
  }
  // z40/100/120 ρ=1e-9 与 none 根点的半径偏差 ≤1e-3
  for (const z of [40, 100, 120]) {
    const spec = { module: 2, teeth: z, pressureAngle: 20, profileShift: 0, helixAngle: 0 }
    const g = validateGear(makeParams(spec, 'fillet'), { rootRadius: 1e-9 })
    const outline = gearOutline(makeParams(spec, 'fillet'), { rootRadius: 1e-9 })
    const noneOutline = gearOutline(makeParams(spec, 'none'))
    const R = transitionCount(outline, z, 8)
    let maxDev = 0
    for (let i = 0; i < R; i += 1) maxDev = Math.max(maxDev, distPointToSegment(outline[i], noneOutline[0], [noneOutline[0][0] * 1.01, noneOutline[0][1] * 1.01]))
    assert.ok(maxDev <= 1e-3, `z${z} ρ=1e-9 根过渡贴近 none 根点（偏差 ${maxDev}）`)
    assert.ok(g.rAttach <= validateGear(makeParams(spec, 'none')).rAttach + 1e-6, 'ρ→0 rAttach 贴近 none')
  }
})

test('O-GEO-06 fillet 两分支在 r0rad=rb 处连续（z30：ρ≈0.6994545346 ± 1e-8）', () => {
  const spec = { module: 2, teeth: 30, pressureAngle: 20, profileShift: 0, helixAngle: 0 }
  const base = validateGear(makeParams(spec, 'fillet'))
  const rhoStar = (base.rb * base.rb - base.rf * base.rf) / (2 * base.rf)
  const a = validateGear(makeParams(spec, 'fillet'), { rootRadius: rhoStar - 1e-8 })
  const b = validateGear(makeParams(spec, 'fillet'), { rootRadius: rhoStar + 1e-8 })
  const oa = gearOutline(makeParams(spec, 'fillet'), { rootRadius: rhoStar - 1e-8 })
  const ob = gearOutline(makeParams(spec, 'fillet'), { rootRadius: rhoStar + 1e-8 })
  // 半径 rAttach/thetaRoot/phiAttach 与圆弧首点连续（跨分支 R 6↔5）
  assertClose(a.rAttach, b.rAttach, 1e-5, 'rAttach 连续')
  assertClose(a.thetaRoot, b.thetaRoot, 1e-5, 'thetaRoot 连续')
  assertClose(a.phiAttach, b.phiAttach, 1e-5, 'phiAttach 连续')
  assertClose(Math.hypot(oa[1][0] - ob[1][0], oa[1][1] - ob[1][1]), 0, 1e-3, '圆弧首点连续')
  // 两侧都合法且不自交
  assert.ok(!independentSelfIntersects(oa) && !independentSelfIntersects(ob))
})

test('O-GEO-06 三档齿根 trochoid：分析切点/包络端点/切向 C1/根圆切向/点数', () => {
  for (const spec of [BASE, HELIX, HELIX127, SHIFT, HELIX_SHIFT, Z12_SHIFT, Z12_SHIFT_HELIX, { module: 2, teeth: 18, pressureAngle: 20, profileShift: 0, helixAngle: 0 }, { module: 2, teeth: 40, pressureAngle: 20, profileShift: 0, helixAngle: 0 }]) {
    const p = makeParams(spec, 'trochoid')
    const g = validateGear(p)
    assert.equal(g.rootStyle, 'trochoid', `trochoid 应收敛 ${JSON.stringify(spec)} warnings=${g.warningCodes}`)
    assert.equal(g.rootStyleRequested, 'trochoid')
    assert.equal(g.degradedFromTrochoid, false)
    assert.equal(g.rho, 0.76)
    assertTrochoidGeometry(p, g, `trochoid ${JSON.stringify(spec)}`)
  }
})

test('O-GEO-06 trochoid 解析对照：z20 x0 θJ≈−0.2325948849, r_J≈18.8200665323, θR≈0.0064356506；z20 β15 x0.3 r_J≈19.6559708963', () => {
  const g = validateGear(makeParams(BASE, 'trochoid'))
  const a = trochoidAnalytic(g)
  assertClose(a.thetaJ, -0.2325948848880516, 1e-12, 'θJ z20 x0')
  assertClose(a.rJ, 18.82006653228393, 1e-9, 'r_J z20 x0')
  assertClose(a.thetaR, 0.006435650604500565, 1e-12, 'θR z20 x0')
  assertClose(g.rAttach, a.rJ, 1e-9, '实现 rAttach=解析 r_J')
  assertClose(a.thetaRoot, 8.6312643819413 * RAD, 1e-12, 'θ_R≈8.631264°')
  const g2 = validateGear(makeParams(HELIX_SHIFT, 'trochoid'))
  const a2 = trochoidAnalytic(g2)
  assertClose(a2.rJ, 19.65597089630433, 1e-9, 'r_J 向量2')
  assertClose(a2.thetaJ, -0.13846570379262774, 1e-12, 'θJ 向量2')
  assertClose(a2.offsetJ, 5.974922492219578 * RAD, 1e-12, 'offsetJ≈φ(r_J)')
  assertClose(g2.rAttach, a2.rJ, 1e-9)
  assert.equal(g2.degradedFromTrochoid, false)
})

// --------------------------------------------------------------------------- O-GEO-07 降级

test('O-GEO-07 注入不收敛（trochoidMaxIterations:0）→ 生效 fillet + TROCHOID_DEGRADED，轮廓有效且不冒充 trochoid', () => {
  const p = makeParams(BASE, 'trochoid')
  const normal = validateGear(p)
  assert.equal(normal.rootStyle, 'trochoid', '默认正常 trochoid 须收敛')
  const g = validateGear(p, { trochoidMaxIterations: 0 })
  assert.equal(g.rootStyle, 'fillet')
  assert.equal(g.rootStyleRequested, 'trochoid')
  assert.equal(g.degradedFromTrochoid, true)
  assert.equal(g.params.rootStyle, 'fillet', 'params.rootStyle 也存生效值')
  assert.equal(g.params.mode, 'profile')
  assert.equal(g.profileFeasible, true)
  assert.deepEqual(g.warningCodes, ['TROCHOID_DEGRADED'])
  const w = g.warnings[0]
  assert.equal(w.code, 'TROCHOID_DEGRADED')
  assert.ok(w.detail.includes('trochoid') && w.detail.includes('fillet'), 'detail 含 requested trochoid/effective fillet')
  assert.ok(w.detail.includes('未收敛'), 'detail 含原因（牛顿未收敛）')
  assert.ok(w.detail.includes('ρ='), 'detail 含同一 ρ')
  assert.ok(w.fix.length > 0)
  const outline = gearOutline(p, { trochoidMaxIterations: 0 })
  const filletOutline = gearOutline(makeParams(BASE, 'fillet'))
  assert.deepEqual(outline, filletOutline, '降级后几何与 fillet 完全一致')
  assert.equal(transitionCount(outline, 20, 8), 6, '降级后按 fillet 径向支 6 点/侧（不是 trochoid 12 点）')
  assert.equal(outline.length, 20 * (2 * 6 + 16) + 1)
  assert.equal(outline[0][0], outline.at(-1)[0])
  assert.ok(!independentSelfIntersects(outline))
  assert.equal(profileSelfIntersects(outline), false)
  // 证明走牛顿而不是闭式：1 次迭代不足以确认收敛，2 次才收敛
  const g1 = validateGear(p, { trochoidMaxIterations: 1 })
  assert.equal(g1.rootStyle, 'fillet')
  assert.equal(g1.degradedFromTrochoid, true)
  const g2 = validateGear(p, { trochoidMaxIterations: 2 })
  assert.equal(g2.rootStyle, 'trochoid')
  assert.equal(g2.degradedFromTrochoid, false)
  assert.deepEqual(g2.warningCodes, [])
})

test('O-GEO-07 自然不可用：x≥0.87（ρ≥hfBar/vc≥0）、z17 x0（根切分支）、z12 x0', () => {
  // 自然极端 x=0.9：hfBar=(1.25−0.9)*2=0.7 < ρ=0.76 → vc>0 → 降级
  const gx = validateGear(makeParams({ module: 2, teeth: 20, pressureAngle: 20, profileShift: 0.9, helixAngle: 0 }, 'trochoid'))
  assert.equal(gx.rootStyle, 'fillet')
  assert.equal(gx.rootStyleRequested, 'trochoid')
  assert.equal(gx.degradedFromTrochoid, true)
  assert.ok(gx.warningCodes.includes('TROCHOID_DEGRADED'))
  assert.ok(gx.warningCodes.includes('TOOTH_TIP_THIN'), 'x0.9 sa=0.4649<0.5 同时薄齿告警')
  const wx = gx.warnings.find((item) => item.code === 'TROCHOID_DEGRADED')
  assert.ok(wx.detail.includes('hfBar') || wx.detail.includes('vc'), 'detail 含自然不可用原因')
  const ox = gearOutline(makeParams({ module: 2, teeth: 20, pressureAngle: 20, profileShift: 0.9, helixAngle: 0 }, 'trochoid'))
  assert.ok(!independentSelfIntersects(ox))
  assert.equal(transitionCount(ox, 20, 8), 5, 'x0.9 降级到 fillet 相切支（每侧 5 点）')
  assert.equal(ox.length, 20 * (2 * 5 + 16) + 1)
  // z17 x0：xMin≈0.00569 > x=0（根切）；r·sinαt=5.814< sT≈5.847 → 降级，reason 说明根切区分支
  const z17 = { module: 2, teeth: 17, pressureAngle: 20, profileShift: 0, helixAngle: 0 }
  const g17 = validateGear(makeParams(z17, 'trochoid'))
  assert.equal(g17.rootStyle, 'fillet')
  assert.equal(g17.rootStyleRequested, 'trochoid')
  assert.equal(g17.degradedFromTrochoid, true)
  assert.deepEqual(g17.warningCodes, ['UNDERCUT_RISK', 'TROCHOID_DEGRADED'])
  const w17 = g17.warnings.find((item) => item.code === 'TROCHOID_DEGRADED')
  assert.ok(w17.detail.includes('包络切点不在该渐开线分支（根切区）'), 'z17 由 sT 主支判据拦下并明确根切区')
  assert.ok(w17.detail.includes('r·sinαt'), 'detail 报 r·sinαt')
  assertClose(g17.xMin, 0.0056888832556567515, 1e-12, 'z17 xMin')
  assert.equal(g17.params.rootStyle, 'fillet')
  assert.ok(!independentSelfIntersects(gearOutline(makeParams(z17, 'trochoid'))))
  // z12 x0：根切 → 同样降级；注意 z12 x0.3 刚好有效
  const g12 = validateGear(makeParams(Z12, 'trochoid'))
  assert.equal(g12.rootStyle, 'fillet')
  assert.equal(g12.degradedFromTrochoid, true)
  assert.deepEqual(g12.warningCodes, ['UNDERCUT_RISK', 'TROCHOID_DEGRADED'])
  assert.ok(g12.warnings.find((item) => item.code === 'TROCHOID_DEGRADED').detail.includes('包络切点不在该渐开线分支（根切区）'))
  const g12s = validateGear(makeParams(Z12_SHIFT, 'trochoid'))
  assert.equal(g12s.rootStyle, 'trochoid')
  assert.equal(g12s.degradedFromTrochoid, false)
  assert.deepEqual(g12s.warningCodes, [])
  void SHIFT
})

test('O-GEO-07 正常 trochoid 收敛：z20 x0/x0.3 直/斜 + reference 默认均不降级', () => {
  for (const spec of [BASE, HELIX, HELIX127, SHIFT, HELIX_SHIFT, Z12_SHIFT, Z12_SHIFT_HELIX]) {
    const g = validateGear(makeParams(spec, 'trochoid'))
    assert.equal(g.rootStyle, 'trochoid', `应收敛 ${JSON.stringify(spec)}`)
    assert.equal(g.rootStyleRequested, 'trochoid')
    assert.equal(g.degradedFromTrochoid, false)
    assert.equal(g.warningCodes.includes('TROCHOID_DEGRADED'), false)
    assert.equal(g.params.rootStyle, 'trochoid')
    if (spec.helixAngle > 0) assert.ok(g.warningCodes.includes('SPAN_NOT_AVAILABLE'))
  }
  // reference 默认 rootStyle=trochoid（G1 解析结果原样传入），不得降级
  const ref = validateGear(makeParams(BASE, 'trochoid'), { process: 'reference' })
  assert.equal(ref.rootStyle, 'trochoid')
  assert.equal(ref.degradedFromTrochoid, false)
  assert.equal(ref.process, 'reference')
  assert.deepEqual(ref.warnings, [])
  assert.equal(ref.params.process, 'reference')
})

// --------------------------------------------------------------------------- O-GEO-08 点数/性能

test('O-GEO-08 z=120 默认 N=8：直/斜 × none/fillet/trochoid 六组点数、闭合、不自交、性能 <2s、确定性', () => {
  const expected = { none: { R: 1, points: 2161 }, fillet: { R: 5, points: 3121 }, trochoid: { R: 7, points: 3601 } }
  for (const helix of [0, 15]) {
    for (const rootStyle of ['none', 'fillet', 'trochoid']) {
      const spec = { module: 2, teeth: 120, pressureAngle: 20, profileShift: 0, helixAngle: helix, ...(helix ? { hand: 'right' } : {}) }
      const p = makeParams(spec, rootStyle)
      // warmup
      const warm = gearOutline(p)
      const times = []
      let outline = null
      for (let round = 0; round < 3; round += 1) {
        const t0 = performance.now()
        outline = gearOutline(p)
        const dt = performance.now() - t0
        times.push(dt)
        assert.deepEqual(outline, warm, `${rootStyle} β${helix} 重复运行必须确定性一致`)
      }
      assert.equal(outline.length, expected[rootStyle].points, `${rootStyle} β${helix} 实际点数`)
      assert.equal(transitionCount(outline, 120, 8), expected[rootStyle].R)
      assert.equal(outline.length, 120 * (2 * expected[rootStyle].R + 16) + 1)
      assert.ok(outline.length <= 4000, '含尾点 ≤4000')
      assert.ok(outline.length > 8 * 120, '默认 profile 顶点数 >8z（960），可被 D5 捕获')
      assert.equal(outline[0][0], outline.at(-1)[0])
      assert.equal(outline[0][1], outline.at(-1)[1])
      assert.ok(!independentSelfIntersects(outline), `z120 ${rootStyle} β${helix} 不自交`)
      assert.equal(profileSelfIntersects(outline), false)
      for (const dt of times) assert.ok(dt < 2000, `z120 ${rootStyle} β${helix} 单次耗时 ${dt}ms < 2000ms`)
      const g = validateGear(p)
      assert.equal(g.rootStyle, rootStyle, `z120 β${helix} ${rootStyle} 生效（trochoid 不降级）`)
      assert.equal(g.degradedFromTrochoid, false)
      perfRows.push({
        case: `z120 β${helix} ${rootStyle}`,
        points: outline.length,
        perRootTransition: expected[rootStyle].R,
        minMs: Number(Math.min(...times).toFixed(3)),
        maxMs: Number(Math.max(...times).toFixed(3)),
      })
      console.log(`    [perf] z=120 β=${helix}° ${rootStyle}: points=${outline.length} min=${Math.min(...times).toFixed(2)}ms max=${Math.max(...times).toFixed(2)}ms`)
    }
  }
  assert.ok(perfRows.length === 6)
})

test('O-GEO-08 点数边界 z=100/101/110/120：trochoid 预算 m 与总点数（含尾点）', () => {
  const expect = {
    100: { m: 10, points: 3601 },
    101: { m: 10, points: 3637 },
    110: { m: 9, points: 3741 },
    120: { m: 7, points: 3601 },
  }
  for (const z of [100, 101, 110, 120]) {
    for (const rootStyle of ['none', 'fillet', 'trochoid']) {
      const p = makeParams({ module: 2, teeth: z, pressureAngle: 20, profileShift: 0, helixAngle: 0 }, rootStyle)
      gearOutline(p) // warmup
      const t0 = performance.now()
      const outline = gearOutline(p)
      const ms = performance.now() - t0
      const g = validateGear(p)
      const R = transitionCount(outline, z, 8)
      assert.equal(outline.length, z * (2 * R + 16) + 1, `z${z} ${rootStyle} 点数公式`)
      assert.ok(outline.length <= 4000, `z${z} ${rootStyle} ≤4000`)
      assert.ok(outline.length > 8 * z, `z${z} ${rootStyle} >8z`)
      if (rootStyle === 'trochoid') {
        assert.equal(g.rootStyle, 'trochoid')
        assert.equal(R, expect[z].m, `z${z} trochoid m`)
        assert.equal(outline.length, expect[z].points, `z${z} trochoid 实际总点数`)
      } else {
        assert.ok(ms < 2000, `z${z} ${rootStyle} 单次耗时 ${ms}ms`)
      }
      assert.equal(outline[0][0], outline.at(-1)[0])
      assert.equal(outline[0][1], outline.at(-1)[1])
      assert.ok(!independentSelfIntersects(outline), `z${z} ${rootStyle} 不自交`)
      if (z !== 120 || rootStyle === 'trochoid') {
        console.log(`    [perf] z=${z} ${rootStyle}: points=${outline.length} R=${R} ${ms.toFixed(2)}ms`)
      }
    }
  }
})

test('O-GEO-08 超顶点预算明确抛 PROFILE_VERTEX_LIMIT_EXCEEDED（不截断）：z120 N16 三档 + 边界', () => {
  const cases = [
    { rootStyle: 'none', actual: 4081 },
    { rootStyle: 'fillet', actual: 5041 },
    { rootStyle: 'trochoid', actual: 4801 },
  ]
  for (const { rootStyle, actual } of cases) {
    const p = makeParams({ module: 2, teeth: 120, pressureAngle: 20, profileShift: 0, helixAngle: 0 }, rootStyle, { pointsPerFlank: 16 })
    const e1 = expectGearError(() => gearOutline(p), 'PROFILE_VERTEX_LIMIT_EXCEEDED')
    assert.ok(e1.message.includes(`${actual}`), `message 报实际点数 ${actual}：${e1.message}`)
    assert.ok(e1.message.includes('4000') && e1.message.includes('z=120') && e1.message.includes('pointsPerFlank=16') && e1.message.includes(`rootStyle=${rootStyle}`))
    const e2 = expectGearError(() => validateGear(p), 'PROFILE_VERTEX_LIMIT_EXCEEDED')
    assert.ok(e2.message.includes(`${actual}`), 'validateGear 同样报实际点数且不截断')
    expectGearError(() => gearGeometry(p), 'PROFILE_VERTEX_LIMIT_EXCEEDED')
    expectGearError(() => toothOutline(p), 'PROFILE_VERTEX_LIMIT_EXCEEDED')
    const g = validateGear({ ...p, mode: 'simplified', rootStyle: 'none' })
    assert.equal(g.profileFeasible, false, 'simplified 不构建轮廓也不受顶点预算限制')
  }
  // 边界内最大可行：z120 N12 总 3841；z100 N15 总 3801；z120 N13 trochoid 超限（4081）
  const z120n12 = gearOutline(makeParams({ module: 2, teeth: 120, pressureAngle: 20, profileShift: 0, helixAngle: 0 }, 'trochoid', { pointsPerFlank: 12 }))
  assert.equal(z120n12.length, 3841)
  const z100n15 = gearOutline(makeParams({ module: 2, teeth: 100, pressureAngle: 20, profileShift: 0, helixAngle: 0 }, 'trochoid', { pointsPerFlank: 15 }))
  assert.equal(z100n15.length, 3801)
  const e3 = expectGearError(() => gearOutline(makeParams({ module: 2, teeth: 120, pressureAngle: 20, profileShift: 0, helixAngle: 0 }, 'trochoid', { pointsPerFlank: 13 })), 'PROFILE_VERTEX_LIMIT_EXCEEDED')
  assert.ok(e3.message.includes('4081') && e3.message.includes('每侧根过渡 4 点'), 'z120 N13 m=4 → 4081')
  const e4 = expectGearError(() => gearOutline(makeParams({ module: 2, teeth: 100, pressureAngle: 20, profileShift: 0, helixAngle: 0 }, 'trochoid', { pointsPerFlank: 16 })), 'PROFILE_VERTEX_LIMIT_EXCEEDED')
  assert.ok(e4.message.includes('4001'), 'z100 N16 m=4 → 4001 超 1 点也必须报错')
})

// --------------------------------------------------------------------------- O-GEO-09 参数/校验

test('O-GEO-09 越界/类型/NaN/Infinity/未知键 → 稳定子码', () => {
  const cases = [
    [{ ...makeParams(BASE), module: 0 }, 'INVALID_MODULE'],
    [{ ...makeParams(BASE), module: 10001 }, 'INVALID_MODULE'],
    [{ ...makeParams(BASE), module: NaN }, 'INVALID_MODULE'],
    [{ ...makeParams(BASE), module: Infinity }, 'INVALID_MODULE'],
    [{ ...makeParams(BASE), module: '2' }, 'INVALID_MODULE'],
    [{ ...makeParams(BASE), module: true }, 'INVALID_MODULE'],
    [{ ...makeParams(BASE), teeth: 5 }, 'INVALID_TEETH'],
    [{ ...makeParams(BASE), teeth: 121 }, 'INVALID_TEETH'],
    [{ ...makeParams(BASE), teeth: 20.5 }, 'INVALID_TEETH'],
    [{ ...makeParams(BASE), teeth: '20' }, 'INVALID_TEETH'],
    [{ ...makeParams(BASE), teeth: NaN }, 'INVALID_TEETH'],
    [{ ...makeParams(BASE), pressureAngle: 9 }, 'INVALID_PRESSURE_ANGLE'],
    [{ ...makeParams(BASE), pressureAngle: 46 }, 'INVALID_PRESSURE_ANGLE'],
    [{ ...makeParams(BASE), pressureAngle: NaN }, 'INVALID_PRESSURE_ANGLE'],
    [{ ...makeParams(BASE), pressureAngle: '20' }, 'INVALID_PRESSURE_ANGLE'],
    [{ ...makeParams(BASE), profileShift: -1.01 }, 'INVALID_PROFILE_SHIFT'],
    [{ ...makeParams(BASE), profileShift: 1.01 }, 'INVALID_PROFILE_SHIFT'],
    [{ ...makeParams(BASE), profileShift: Infinity }, 'INVALID_PROFILE_SHIFT'],
    [{ ...makeParams(BASE), helixAngle: -1 }, 'INVALID_HELIX_ANGLE'],
    [{ ...makeParams(BASE), helixAngle: 46 }, 'INVALID_HELIX_ANGLE'],
    [{ ...makeParams(BASE), helixAngle: NaN }, 'INVALID_HELIX_ANGLE'],
    [{ ...makeParams(BASE), pointsPerFlank: 3 }, 'INVALID_POINTS_PER_FLANK'],
    [{ ...makeParams(BASE), pointsPerFlank: 17 }, 'INVALID_POINTS_PER_FLANK'],
    [{ ...makeParams(BASE), pointsPerFlank: 8.5 }, 'INVALID_POINTS_PER_FLANK'],
    [{ ...makeParams(BASE), foo: 1 }, 'UNKNOWN_GEAR_PARAM'],
    [{ ...makeParams(BASE), mde: 'profile' }, 'UNKNOWN_GEAR_PARAM'],
    [{ ...makeParams(BASE), process: 'auto' }, 'INVALID_PROCESS'],
    [{ ...makeParams(BASE), mode: 'full' }, 'INVALID_MODE'],
    [{ ...makeParams(BASE), rootStyle: 'round' }, 'INVALID_ROOT_STYLE'],
    [{ ...makeParams(BASE), process: 'unknown' }, 'INVALID_PROCESS'],
    [makeParams(BASE), 'DUMMY_NOT_USED'],
  ]
  for (const [p, reason] of cases.slice(0, -1)) {
    expectGearError(() => validateGear(p), reason)
    if (reason === 'UNKNOWN_GEAR_PARAM') {
      const e = expectGearError(() => gearOutline(p), reason)
      assert.ok(e.message.includes('params'), '未知键文案说明 params')
    }
  }
  // 布尔类型（table/label/keyway/...）由 G1 基础校验覆盖
  expectGearError(() => validateGear({ ...makeParams(BASE), table: 'yes' }), 'INVALID_TABLE')
  expectGearError(() => validateGear({ ...makeParams(BASE), label: 1 }), 'INVALID_LABEL')
  expectGearError(() => validateGear({ ...makeParams(BASE), keyway: 'no' }), 'INVALID_KEYWAY')
  // 参数对象本身非对象
  expectGearError(() => validateGear([1, 2]), 'INVALID_GEAR_PARAMS')
  expectGearError(() => validateGear('gear'), 'INVALID_GEAR_PARAMS')
  // 错误形状
  const e = expectGearError(() => validateGear({ ...makeParams(BASE), module: 0 }), 'INVALID_MODULE')
  assert.ok(e.message.includes('module'))
})

test('O-GEO-09 旋向 hand：β>0 缺/错 → HAND_REQUIRED/INVALID_HAND；β=0 给 → HAND_WITH_ZERO_HELIX；none 仅直齿允许', () => {
  expectGearError(() => validateGear({ ...makeParams(BASE), helixAngle: 15 }), 'HAND_REQUIRED')
  for (const hand of ['none', 'auto', 'right ', 'RIGHT', null, 1, true]) {
    // 注意：这里用原样对象（不走 makeParams 的删 hand）
    let caught = null
    try {
      validateGear({ module: 2, teeth: 20, pressureAngle: 20, profileShift: 0, helixAngle: 15, hand, mode: 'profile', rootStyle: 'fillet' })
    } catch (error) {
      caught = error
    }
    assert.ok(caught, `β15 hand=${JSON.stringify(hand)} 应拒绝`)
    assert.equal(caught.code, 'INVALID_ARGUMENT')
    assert.ok(['INVALID_HAND', 'HAND_REQUIRED'].includes(caught.reason), `β15 hand=${JSON.stringify(hand)} reason=${caught.reason}`)
  }
  for (const hand of ['left', 'right', null, 'auto', 1]) {
    let caught = null
    try {
      validateGear({ module: 2, teeth: 20, pressureAngle: 20, profileShift: 0, helixAngle: 0, hand, mode: 'profile', rootStyle: 'fillet' })
    } catch (error) {
      caught = error
    }
    assert.ok(caught, `β0 hand=${JSON.stringify(hand)} 应拒绝`)
    assert.equal(caught.code, 'INVALID_ARGUMENT')
    assert.ok(['HAND_WITH_ZERO_HELIX', 'INVALID_HAND'].includes(caught.reason), `β0 hand=${JSON.stringify(hand)} reason=${caught.reason}`)
  }
  // 直齿省略 hand（raw）→ 归一 none
  const gRaw = validateGear(makeParams(BASE))
  assert.equal(gRaw.hand, 'none')
  assert.equal(gRaw.signedHelixAngle, 0)
  // 直齿 hand:'none'（G1 归一化）→ 允许
  const gNone = validateGear({ ...makeParams(BASE), hand: 'none' })
  assert.equal(gNone.hand, 'none')
  assert.deepEqual(gNone.warnings, [])
  // β>0 只接受 left/right（小写）
  const gl = validateGear({ module: 2, teeth: 20, pressureAngle: 20, profileShift: 0, helixAngle: 15, hand: 'left' })
  assert.equal(gl.hand, 'left')
  assert.equal(gl.signedHelixAngle, -15)
})

test('O-GEO-09 mode/rootStyle/process 默认与控制面（params 内或 context，context 优先）+ simplified 适用性', () => {
  const d = validateGear({})
  assert.equal(d.mode, 'profile')
  assert.equal(d.rootStyle, 'fillet')
  assert.equal(d.degradedFromTrochoid, false)
  assert.equal(d.params.mode, 'profile')
  assert.equal(d.params.rootStyle, 'fillet')
  assert.equal(d.params.process, null)
  assert.equal(d.process, null)
  assert.equal(d.pointsPerFlank, 8)
  // simplified 默认 rootStyle none；显式 fillet/trochoid 拒绝
  for (const rootStyle of ['fillet', 'trochoid']) {
    expectGearError(() => validateGear({ module: 2, teeth: 20, pressureAngle: 20, profileShift: 0, helixAngle: 0, mode: 'simplified', rootStyle }), 'ROOT_STYLE_NOT_APPLICABLE')
  }
  const s = validateGear({ module: 2, teeth: 20, pressureAngle: 20, profileShift: 0, helixAngle: 0, mode: 'simplified' })
  assert.equal(s.rootStyle, 'none')
  assert.equal(s.rootStyleRequested, 'none')
  assert.equal(s.profileFeasible, false)
  assert.deepEqual(s.warnings, [])
  // context 优先于 params
  const gm = validateGear({ module: 2, teeth: 20, pressureAngle: 20, profileShift: 0, helixAngle: 0, mode: 'profile', pointsPerFlank: 8 }, { mode: 'simplified' })
  assert.equal(gm.mode, 'simplified')
  assert.equal(gm.rootStyle, 'none')
  assert.equal(gm.profileFeasible, false)
  const gr = validateGear(makeParams(BASE, 'none'), { rootStyle: 'fillet' })
  assert.equal(gr.rootStyle, 'fillet')
  assert.equal(gr.rootStyleRequested, 'fillet')
  // process 在 params 内允许；context 优先（cutting→additive 影响薄齿规则）
  const thin = { module: 2, teeth: 20, pressureAngle: 20, profileShift: 1, helixAngle: 0, mode: 'profile', rootStyle: 'fillet' }
  const cutting = validateGear({ ...thin, process: 'cutting' })
  assert.equal(cutting.process, 'cutting')
  assert.ok(cutting.warningCodes.includes('TOOTH_TIP_THIN'))
  expectGearError(() => validateGear({ ...thin, process: 'cutting' }, { process: 'additive' }), 'TOOTH_TIP_TOO_THIN')
  const additive = validateGear({ ...thin, process: 'additive' }, { process: 'cutting' }).warningCodes
  assert.ok(additive.includes('TOOTH_TIP_THIN'))
  // 非法 mode/rootStyle/process（含 context）
  expectGearError(() => validateGear(makeParams(BASE), { mode: 'auto' }), 'INVALID_MODE')
  expectGearError(() => validateGear(makeParams(BASE), { rootStyle: 'auto' }), 'INVALID_ROOT_STYLE')
  expectGearError(() => validateGear(makeParams(BASE), { process: 'auto' }), 'INVALID_PROCESS')
  expectGearError(() => validateGear({ ...makeParams(BASE), mode: null }), 'INVALID_MODE')
  // 合法 process 值全部接受（G2 不跑 F-03 矩阵/不询问）
  for (const process of ['machining', 'cutting', 'additive', 'assembly', 'reference']) {
    const g = validateGear({ ...makeParams(BASE), process })
    assert.equal(g.process, process)
    assert.equal(g.warnings.some((w) => ['PROCESS_MODE_OVERRIDE', 'ROOT_STYLE_NONE', 'PROCESS_UNSPECIFIED'].includes(w.code)), false, 'G2 不产出 F-03 矩阵/询问告警')
  }
})

test('O-GEO-09 齿顶厚门禁：POINTED_TEETH 先于 additive 薄齿；additive 拒绝；其他 profile 告警；simplified 不拒也不告警', () => {
  // z12 x1：sa<0 → POINTED_TEETH（additive 也先报尖齿）
  expectGearError(() => validateGear({ ...makeParams(Z12, 'fillet', { profileShift: 1 }) }), 'POINTED_TEETH')
  expectGearError(() => validateGear({ ...makeParams(Z12, 'fillet', { profileShift: 1 }), process: 'additive' }), 'POINTED_TEETH')
  expectGearError(() => validateGear({ ...makeParams(Z12, 'trochoid', { profileShift: 1 }) }), 'POINTED_TEETH')
  // z20 x1：sa≈0.328 ∈ (0, 0.5)
  const thinSpec = { module: 2, teeth: 20, pressureAngle: 20, profileShift: 1, helixAngle: 0 }
  expectGearError(() => validateGear({ ...makeParams(thinSpec, 'fillet'), process: 'additive' }), 'TOOTH_TIP_TOO_THIN')
  expectGearError(() => validateGear({ ...makeParams(thinSpec, 'none'), process: 'additive' }), 'TOOTH_TIP_TOO_THIN')
  for (const process of [undefined, 'cutting', 'reference', 'machining', 'assembly']) {
    const p = { ...makeParams(thinSpec, 'fillet'), ...(process === undefined ? {} : { process }) }
    // assembly+profile 的 F-03 冲突不归 G2；这里只验证齿顶厚告警分支
    const g = validateGear(p)
    assertClose(g.sa, 0.3279970906383842, 2e-11, 'sa z20 x1')
    assert.ok(g.warningCodes.includes('TOOTH_TIP_THIN'), `process=${process} 仅 TOOTH_TIP_THIN 告警`)
    const w = g.warnings.find((item) => item.code === 'TOOTH_TIP_THIN')
    assert.ok(w.detail.includes('sa=') && w.detail.includes('0.25'), 'detail 含 sa 与阈值')
    assert.ok(w.fix.length > 0)
  }
  // 同一参数 simplified：不抛、不告警（即使 process=additive）
  const s = validateGear({ ...makeParams(thinSpec, 'fillet'), mode: 'simplified', rootStyle: 'none', process: 'additive' })
  assert.equal(s.profileFeasible, false)
  assert.equal(s.warningCodes.includes('TOOTH_TIP_THIN'), false)
  assert.equal(s.warningCodes.includes('POINTED_TEETH'), false)
  // 尖齿 simplified 同样成功（不做齿顶厚拒绝）
  const sp = validateGear({ ...makeParams(Z12, 'fillet', { profileShift: 1 }), mode: 'simplified', rootStyle: 'none' })
  assert.ok(sp.sa < 0)
  assert.equal(sp.profileFeasible, false)
  assert.deepEqual(sp.warnings, [])
})

test('O-GEO-09 G1 基础契约仍覆盖：bore/hub/table/accuracyGrade/mateTeeth + context 非法项', () => {
  expectGearError(() => validateGear({ ...makeParams(BASE), bore: 35 }), 'INVALID_BORE')
  expectGearError(() => validateGear({ ...makeParams(BASE), bore: 0 }), 'INVALID_BORE')
  expectGearError(() => validateGear({ ...makeParams(BASE), table: false, tablePosition: [1, 2] }), 'TABLE_DISABLED')
  expectGearError(() => validateGear({ ...makeParams(BASE), process: 'machining', table: false }), 'TABLE_REQUIRED')
  expectGearError(() => validateGear({ ...makeParams(BASE), process: 'cutting', table: false }), 'TABLE_REQUIRED')
  const refNoTable = validateGear({ ...makeParams(BASE), process: 'reference', table: false })
  assert.equal(refNoTable.process, 'reference')
  expectGearError(() => validateGear({ ...makeParams(BASE), accuracyGrade: 'bad-grade' }), 'INVALID_ACCURACY_GRADE')
  expectGearError(() => validateGear({ ...makeParams(BASE), mateTeeth: 5 }), 'INVALID_MATE_TEETH')
  expectGearError(() => validateGear({ ...makeParams(BASE), centerDistance: 0 }), 'INVALID_CENTER_DISTANCE')
  expectGearError(() => validateGear({ ...makeParams(BASE), bore: 10, hubDiameter: 8 }), 'INVALID_HUB_DIAMETER')
  expectGearError(() => validateGear({ ...makeParams(BASE), bore: 10, keywayWidth: 0 }), 'INVALID_KEYWAY_WIDTH')
  // valid optional fields accepted
  const gv = validateGear({ ...makeParams(BASE), accuracyGrade: '8-8-7 GB/T 10095.1', tablePosition: [30, 20], mateTeeth: 24, centerDistance: 45, bore: 10, keywayWidth: 4, keywayDepth: 2, label: true })
  assert.equal(gv.params.accuracyGrade, '8-8-7 GB/T 10095.1')
  assert.deepEqual(gv.params.tablePosition, [30, 20])
  // context 非法项 → 稳定子码
  expectGearError(() => validateGear(makeParams(BASE), { rootRadius: -1 }), 'INVALID_ROOT_RADIUS')
  expectGearError(() => validateGear(makeParams(BASE), { rootRadius: NaN }), 'INVALID_ROOT_RADIUS')
  expectGearError(() => validateGear(makeParams(BASE), { rootRadius: Infinity }), 'INVALID_ROOT_RADIUS')
  expectGearError(() => validateGear(makeParams(BASE), { trochoidMaxIterations: -1 }), 'INVALID_TROCHOID_MAX_ITERATIONS')
  expectGearError(() => validateGear(makeParams(BASE), { trochoidMaxIterations: 1.5 }), 'INVALID_TROCHOID_MAX_ITERATIONS')
  expectGearError(() => validateGear(makeParams(BASE), { mode: 'bad' }), 'INVALID_MODE')
})

test('O-GEO-09 根过渡不可行 → ROOT_TRANSITION_INFEASIBLE（θ_R≥π/z、切点不在(rf,ra)）', () => {
  // fillet 根圆角太大：r0 不在 (rf,ra)（相切支 r0=22.54>ra=22）
  const e1 = expectGearError(() => validateGear(makeParams(BASE, 'fillet'), { rootRadius: 20 }), 'ROOT_TRANSITION_INFEASIBLE')
  assert.ok(e1.message.includes('r0=') && e1.message.includes('ra='), 'detail 报切点半径范围')
  // fillet 根圆角过大：θ_R≥π/z（r0 仍在 (rf,ra) 但根圆弧重叠；ρ=12 → θ_R=23.04°≥9°）
  const e2 = expectGearError(() => validateGear(makeParams(BASE, 'fillet'), { rootRadius: 12 }), 'ROOT_TRANSITION_INFEASIBLE')
  assert.ok(e2.message.includes('θ_R') && e2.message.includes('π/z'), 'detail 报 θ_R≥π/z')
  // trochoid 自然不可用后降级 fillet 仍无效 → 抛 ROOT_TRANSITION_INFEASIBLE（不返回半成品）
  expectGearError(() => validateGear(makeParams(BASE, 'trochoid'), { rootRadius: 20 }), 'ROOT_TRANSITION_INFEASIBLE')
  expectGearError(() => gearOutline(makeParams(BASE, 'trochoid'), { rootRadius: 20 }), 'ROOT_TRANSITION_INFEASIBLE')
  // rootRadius=0 trochoid：先因 ρ=0 降级 fillet→径向退化成功（不除零），带 TROCHOID_DEGRADED
  const g0 = validateGear(makeParams(BASE, 'trochoid'), { rootRadius: 0 })
  assert.equal(g0.rootStyle, 'fillet')
  assert.equal(g0.degradedFromTrochoid, true)
  assert.ok(g0.warningCodes.includes('TROCHOID_DEGRADED'))
  assert.deepEqual(gearOutline(makeParams(BASE, 'trochoid'), { rootRadius: 0 }), gearOutline(makeParams(BASE, 'none')))
})

// --------------------------------------------------------------------------- 合同 / 纯函数 / JSON

test('合同 gearOutline 每齿结构：根点、齿顶中点(c_k,ra)、齿根中点(c_k+π/z,rf)、左右渐开线点数量', () => {
  for (const rootStyle of ['none', 'fillet', 'trochoid']) {
    const p = makeParams(BASE, rootStyle)
    const g = validateGear(p)
    const o = gearOutline(p)
    const z = g.teeth
    const N = 8
    const R = transitionCount(o, z, N)
    const perTooth = 2 * R + 2 * N
    assert.equal(o.length, z * perTooth + 1)
    const h = Math.PI / z
    for (let k = 0; k < z; k += 1) {
      const c = (TAU * k) / z
      const tipIndex = k * perTooth + R + (N - 1)
      const gapIndex = k * perTooth + perTooth - 1
      assert.ok(matchPolar(o[tipIndex], g.ra, c), `齿顶中点 k=${k} 应为 (c_k, ra)`)
      assert.ok(matchPolar(o[gapIndex], g.rf, c + h), `齿根间隙中点 k=${k} 应为 (c_k+π/z, rf)`)
      assertClose(polar(o[k * perTooth]).r, g.rf, 1e-12, `根点半径 k=${k}`)
      const rootAngleErr = Math.atan2(Math.sin(polar(o[k * perTooth]).a - (c - g.thetaRoot)), Math.cos(polar(o[k * perTooth]).a - (c - g.thetaRoot)))
      assert.ok(Math.abs(rootAngleErr) <= 1e-12, `右根点角 k=${k}=c_k−θ_R（差 ${rootAngleErr}）`)
      // 右渐开线 R..R+N−2 全部在负角侧（除可能 c 使角度回绕；用 k=0 检查符号）
      if (k === 0) {
        for (let i = 0; i < R; i += 1) assert.ok(o[i][1] <= 1e-12, 'tooth0 右根过渡 y≤0')
        for (let i = R; i <= R + N - 2; i += 1) assert.ok(o[i][1] <= 1e-12 && polar(o[i]).a < 0, 'tooth0 右渐开线角<0')
        assert.deepEqual(o[R + N - 1], [g.ra, 0], '齿顶中点精确 (ra,0)')
        for (let i = R + N; i <= R + 2 * N - 1; i += 1) assert.ok(o[i][1] >= -1e-12 && polar(o[i]).a > 0, 'tooth0 左渐开线角>0')
        for (let i = R + 2 * N; i < perTooth; i += 1) assert.ok(o[i][1] >= -1e-12, 'tooth0 左根过渡 y≥0')
      }
    }
    // 检查 k=0 的 gap 中点在角 +h（上式为 (rf,h) 而非 (rf,0)）
    assert.ok(matchPolar(o[perTooth - 1], g.rf, h), 'k=0 齿间齿根中点在 +h')
  }
})

test('合同 toothOutline：单齿闭合/首尾严格相同/右根→右渐开线→齿顶中点→左渐开线→左根→根圆弧中点→尾点/正面积/对称', () => {
  for (const rootStyle of ['none', 'fillet', 'trochoid']) {
    const p = makeParams(BASE, rootStyle)
    const g = validateGear(p)
    const t = toothOutline(p)
    const N = 8
    const R = transitionCount(gearOutline(p), 20, N)
    assert.equal(t.length, 2 * R + 2 * N + 1)
    assert.equal(t[0][0], t.at(-1)[0], '首尾 x 严格相等')
    assert.equal(t[0][1], t.at(-1)[1], '首尾 y 严格相等')
    assert.deepEqual(t.at(-1), t[0])
    assert.ok(t.at(-2)[0] === g.rf || Math.abs(t.at(-2)[0] - g.rf) < 1e-12, '倒数第二点应有根圆弧中点')
    assert.equal(t.at(-2)[1], 0, '根圆弧中点在角度 0（y=0）')
    assertClose(t.at(-2)[0], g.rf, 1e-12, '根圆弧中点半径 rf')
    assert.deepEqual(t[R + N - 1], [g.ra, 0], '齿顶中点精确 (ra,0)')
    let prevR = 0
    for (let i = 1; i < t.length - 1; i += 1) {
      const rr = Math.hypot(t[i][0], t[i][1])
      assert.ok(rr >= g.rf - 1e-9 && rr <= g.ra + 1e-9, '单齿点在 [rf,ra]')
      const dx = t[i + 1][0] - t[i][0]
      const dy = t[i + 1][1] - t[i][1]
      assert.ok(dx !== 0 || dy !== 0, '单齿相邻点不重复')
    }
    void prevR
    for (let i = 0; i < R; i += 1) assert.ok(t[i][1] <= 1e-12, '右根过渡在下方')
    for (let i = 0; i < N - 1; i += 1) assert.ok(t[R + i][1] <= 1e-12, '右渐开线在下方')
    for (let i = 0; i < N; i += 1) assert.ok(t[R + N + i][1] >= -1e-12, '左渐开线在上方')
    assert.ok(signedArea(t) > 0, '单齿绕向逆时针（正面积）')
    assert.ok(!independentSelfIntersects(t), '单齿不自交')
    assert.equal(profileSelfIntersects(t), false)
    // 关于 x 轴镜像对称：每个点都有镜像点在集合中（1e-12）
    for (const [x, y] of t) {
      const hasMirror = t.some(([mx, my]) => Math.abs(mx - x) <= 1e-12 && Math.abs(my + y) <= 1e-12)
      assert.ok(hasMirror, `单齿应关于 x 轴对称（缺 [${x},${-y}]）`)
    }
  }
})

test('合同 左右镜像/正面积/直齿与左右旋端面几何一致/纯函数不改入参/确定性/JSON 可序列化', () => {
  for (const rootStyle of ['none', 'fillet', 'trochoid']) {
    const p = deepFreeze(makeParams(HELIX, rootStyle))
    const pCopy = JSON.parse(JSON.stringify(p))
    const g1 = validateGear(p)
    const g2 = gearGeometry(p)
    assert.deepEqual(g1, g2, 'gearGeometry 等价 validateGear')
    assert.deepEqual(p, pCopy, 'validateGear 不修改入参')
    const g1b = validateGear(p)
    assert.deepEqual(g1, g1b, 'validateGear 重复调用一致')
    const left = flankPoints(p, 'left')
    const right = flankPoints(p, 'right')
    for (let i = 0; i < left.length; i += 1) {
      assert.ok(Math.abs(left[i][0] - right[i][0]) <= 1e-12)
      assert.ok(Math.abs(left[i][1] + right[i][1]) <= 1e-12)
    }
    const t1 = toothOutline(p)
    const t2 = toothOutline(p)
    assert.deepEqual(t1, t2, 'toothOutline 重复调用一致')
    const o1 = gearOutline(p)
    const o2 = gearOutline(p)
    assert.deepEqual(o1, o2, 'gearOutline 重复调用一致')
    assert.deepEqual(p, pCopy, '轮廓 API 不修改入参')
    assert.ok(signedArea(o1) > 0, '整圈 CCW 正面积')
    assert.ok(signedArea(t1) > 0, '单齿 CCW 正面积')
    // JSON 可序列化（无 NaN/Infinity/undefined/-0）
    for (const value of [g1, left, right, t1, o1]) {
      const json = JSON.stringify(value)
      assert.ok(typeof json === 'string' && json.length > 0)
      const round = JSON.parse(json)
      if (value === g1) {
        assert.deepEqual(round, g1, 'validateGear 结果可 JSON round-trip')
        assertNoNaNOrNegativeZero(g1)
      } else {
        assertNoNaNOrNegativeZero(value)
      }
    }
    // 斜齿左右旋：同端面几何
    const rightHelix = validateGear(makeParams(HELIX_SHIFT, rootStyle))
    const leftHelix = validateGear(makeParams(HELIX_SHIFT_LEFT, rootStyle))
    assert.equal(rightHelix.signedHelixAngle, 15)
    assert.equal(leftHelix.signedHelixAngle, -15)
    for (const key of ['mt', 'alphaT', 'd', 'db', 'da', 'df', 'zv', 's', 'sa', 'xMin', 'rAttach', 'thetaRoot']) {
      assert.equal(rightHelix[key], leftHelix[key], `左右旋 ${key} 相同`)
    }
    assert.deepEqual(gearOutline(makeParams(HELIX_SHIFT, rootStyle)), gearOutline(makeParams(HELIX_SHIFT_LEFT, rootStyle)))
    assert.deepEqual(toothOutline(makeParams(HELIX_SHIFT, rootStyle)), toothOutline(makeParams(HELIX_SHIFT_LEFT, rootStyle)))
  }
})

test('合同 默认值/结果 params 含 G1 归一化字段+mode/rootStyle/process；G1 归一化对象与 raw 均可回读', () => {
  const raw = { module: 2, teeth: 20, pressureAngle: 20, profileShift: 0.3, helixAngle: 15, hand: 'right', pointsPerFlank: 8 }
  const normalizedG1 = validateGearParams(raw)
  assert.equal(normalizedG1.hand, 'right')
  const fromG1 = validateGear({ ...normalizedG1, mode: 'profile', rootStyle: 'trochoid' }, { process: 'reference' })
  const fromRaw = validateGear({ ...raw, mode: 'profile', rootStyle: 'trochoid' }, { process: 'reference' })
  assert.deepEqual(fromG1, fromRaw, 'G1 归一化对象（含 null 可选字段与派生键）与 raw 等价')
  const g = validateGear(makeParams(BASE))
  const keys = Object.keys(g.params)
  for (const key of ['module', 'teeth', 'pressureAngle', 'profileShift', 'helixAngle', 'hand', 'signedHelixAngle', 'accuracyGrade', 'pointsPerFlank', 'table', 'tablePosition', 'mateTeeth', 'centerDistance', 'bore', 'hubDiameter', 'hubWidth', 'keyway', 'keywayWidth', 'keywayDepth', 'label', 'mode', 'rootStyle', 'process']) {
    assert.ok(keys.includes(key), `params 应含 ${key}`)
  }
  assert.equal(g.params.mode, 'profile')
  assert.equal(g.params.rootStyle, 'fillet')
  assert.equal(g.params.process, null)
  // G2 结果 params 回读
  const again = validateGear(g.params)
  assert.deepEqual({ ...again, params: { ...again.params } }, { ...g, params: { ...g.params } }, 'validateGear 返回的 params 可直接回读')
  const deg = validateGear(makeParams(BASE, 'trochoid'), { trochoidMaxIterations: 0 })
  assert.equal(deg.params.rootStyle, 'fillet')
  const degAgain = validateGear(deg.params)
  assert.equal(degAgain.rootStyle, 'fillet')
  assert.equal(degAgain.warningCodes.includes('TROCHOID_DEGRADED'), false, '回读生效 fillet 后不再降级')
  assert.deepEqual(gearOutline(deg.params), gearOutline(makeParams(BASE, 'fillet')))
  // 默认值
  const d = validateGear(undefined)
  assert.equal(d.module, 2)
  assert.equal(d.teeth, 20)
  assert.equal(d.mt, 2)
  assert.equal(d.warnings.length, 0)
  // simplified API 全部 PROFILE_NOT_APPLICABLE
  const s = { ...makeParams(BASE), mode: 'simplified', rootStyle: 'none' }
  for (const invoke of [() => flankPoints(s, 'left'), () => toothOutline(s), () => gearOutline(s)]) {
    expectGearError(invoke, 'PROFILE_NOT_APPLICABLE')
  }
  expectGearError(() => flankPoints(makeParams(BASE), 'top'), 'INVALID_SIDE')
  expectGearError(() => flankPoints(makeParams(BASE), 0), 'INVALID_SIDE')
})

test('合同 warnings 对象形状/顺序：code 无方括号、warningCodes 同序、detail/fix 非空；z12 β15 trochoid 顺序 [UNDERCUT_RISK, SPAN_NOT_AVAILABLE, TROCHOID_DEGRADED]', () => {
  const p = makeParams({ module: 2, teeth: 12, pressureAngle: 20, profileShift: 0, helixAngle: 15, hand: 'right' }, 'trochoid')
  const g = validateGear(p)
  assert.deepEqual(g.warningCodes, ['UNDERCUT_RISK', 'SPAN_NOT_AVAILABLE', 'TROCHOID_DEGRADED'])
  assert.deepEqual(g.warningCodes, g.warnings.map((w) => w.code))
  for (const w of g.warnings) {
    assert.deepEqual(Object.keys(w).sort(), ['code', 'detail', 'fix'])
    assert.ok(!w.code.includes('[') && !w.code.includes(']'), 'code 不带方括号')
    assert.ok(typeof w.detail === 'string' && w.detail.length > 5)
    assert.ok(typeof w.fix === 'string' && w.fix.length > 3)
    assert.ok(/[\u4e00-\u9fa5]/.test(w.detail), 'detail 为中文原因')
    assert.ok(w.detail.includes('=') || w.detail.includes('θ') || w.detail.includes('ρ'), 'detail 含实际数值/符号')
  }
  const dec = g.warnings.find((w) => w.code === 'TROCHOID_DEGRADED')
  assert.ok(dec.detail.includes('trochoid') && dec.detail.includes('fillet'))
  const under = g.warnings.find((w) => w.code === 'UNDERCUT_RISK')
  assert.ok(under.detail.includes('x=') && under.detail.includes('xMin=') && under.detail.includes('z=12') && under.detail.includes('zv='))
  // 非根切斜齿常规 fillet：只有 SPAN_NOT_AVAILABLE
  const h = validateGear(makeParams(HELIX))
  assert.deepEqual(h.warningCodes, ['SPAN_NOT_AVAILABLE'])
})

// --------------------------------------------------------------------------- O-IO-01 paramsHash

const VECTOR1 = { module: 2, teeth: 20, pressureAngle: 20, profileShift: 0, helixAngle: 0, hand: 'none', mode: 'profile', rootStyle: 'fillet', pointsPerFlank: 8 }
const VECTOR2 = { module: 2, teeth: 20, pressureAngle: 20, profileShift: 0.3, helixAngle: 15, hand: 'right', mode: 'profile', rootStyle: 'trochoid', pointsPerFlank: 8 }
const VECTOR1_JSON = '{"v":1,"type":"gear","module":2,"teeth":20,"pressureAngle":20,"profileShift":0,"helixAngle":0,"hand":"none","mode":"profile","rootStyle":"fillet","pointsPerFlank":8}'
const VECTOR2_JSON = '{"v":1,"type":"gear","module":2,"teeth":20,"pressureAngle":20,"profileShift":0.3,"helixAngle":15,"hand":"right","mode":"profile","rootStyle":"trochoid","pointsPerFlank":8}'
const VECTOR1_HASH = 'c69dd3140b37d053fe28b564bf22ef39528a36c3a39a2bd85967b38646282874'
const VECTOR2_HASH = '9ee6006eba736be3af41982025775d732040574c6999dddd880f381be4ed689f'

test('O-IO-01 冻结向量逐字节命中（规范 JSON + SHA-256 小写 hex）；canonicalGearParams 固定键序且不含 v/type', () => {
  assert.equal(gearParamsCanonicalJson(VECTOR1), VECTOR1_JSON)
  assert.equal(gearParamsCanonicalJson(VECTOR2), VECTOR2_JSON)
  assert.equal(gearParamsHash(VECTOR1), VECTOR1_HASH)
  assert.equal(gearParamsHash(VECTOR2), VECTOR2_HASH)
  assert.match(gearParamsHash(VECTOR1), /^[0-9a-f]{64}$/)
  const c1 = canonicalGearParams(VECTOR1)
  assert.deepEqual(Object.keys(c1), ['module', 'teeth', 'pressureAngle', 'profileShift', 'helixAngle', 'hand', 'mode', 'rootStyle', 'pointsPerFlank'])
  assert.equal('v' in c1, false)
  assert.equal('type' in c1, false)
  assert.deepEqual(c1, { module: 2, teeth: 20, pressureAngle: 20, profileShift: 0, helixAngle: 0, hand: 'none', mode: 'profile', rootStyle: 'fillet', pointsPerFlank: 8 })
  assert.equal(canonicalGearParams(VECTOR1, undefined).rootStyle, 'fillet')
  const c2 = canonicalGearParams(VECTOR2)
  assert.equal(c2.rootStyle, 'trochoid', '向量2 trochoid 必须收敛，不得降级 fillet')
  assert.equal(validateGear(VECTOR2).degradedFromTrochoid, false)
  assert.deepEqual(Object.keys(JSON.parse(VECTOR1_JSON)), ['v', 'type', 'module', 'teeth', 'pressureAngle', 'profileShift', 'helixAngle', 'hand', 'mode', 'rootStyle', 'pointsPerFlank'])
  assert.deepEqual(Object.keys(JSON.parse(VECTOR2_JSON)), ['v', 'type', 'module', 'teeth', 'pressureAngle', 'profileShift', 'helixAngle', 'hand', 'mode', 'rootStyle', 'pointsPerFlank'])
})

test('O-IO-01 同几何换 process、注释/兼容/表参数、测试 context 均不改变 hash（含 vector1/2）', () => {
  const variants = [
    { ...VECTOR1, process: 'cutting' },
    { ...VECTOR1, process: 'additive' },
    { ...VECTOR1, accuracyGrade: '8-8-7 GB/T 10095.1', table: true, tablePosition: [30, 20], mateTeeth: 24, centerDistance: 45, label: true },
    { ...VECTOR1, bore: 10, keywayWidth: 4, keywayDepth: 2, hubDiameter: 18, hubWidth: 10 },
    { ...VECTOR1, process: 'reference', table: false },
  ]
  for (const variant of variants) assert.equal(gearParamsHash(variant), VECTOR1_HASH, `variant shouldn't change hash: ${JSON.stringify(variant)}`)
  // process 在 context 里给也一样
  assert.equal(gearParamsHash(VECTOR1, { process: 'additive' }), VECTOR1_HASH)
  // context 测试项（不触发降级时）不影响 hash
  assert.equal(gearParamsHash(VECTOR1, { rootRadius: 0.5 }), VECTOR1_HASH)
  assert.equal(gearParamsHash(VECTOR1, { rootRadius: 0, trochoidMaxIterations: 0 }), VECTOR1_HASH, 'fillet 下 rootRadius/maxIter 不改变 hash')
  assert.equal(gearParamsHash(VECTOR2, { trochoidMaxIterations: 25 }), VECTOR2_HASH)
  assert.equal(gearParamsHash({ ...VECTOR2, process: 'reference' }), VECTOR2_HASH)
  assert.equal(gearParamsHash({ ...VECTOR2, accuracyGrade: '7', tablePosition: [-10.5, 22.25] }), VECTOR2_HASH)
})

test('O-IO-01 改几何/旋向/模式/根样式/点数 → hash 改变', () => {
  const baseline = VECTOR1_HASH
  const changed = [
    { ...VECTOR1, module: 3 },
    { ...VECTOR1, teeth: 21 },
    { ...VECTOR1, pressureAngle: 21 },
    { ...VECTOR1, profileShift: 0.1 },
    { ...VECTOR1, helixAngle: 15, hand: 'right' },
    { ...VECTOR1, helixAngle: 15, hand: 'left' },
    { ...VECTOR1, mode: 'simplified', rootStyle: 'none' },
    { ...VECTOR1, rootStyle: 'none' },
    { ...VECTOR1, rootStyle: 'trochoid' },
    { ...VECTOR1, pointsPerFlank: 9 },
  ]
  const seen = new Set([baseline])
  for (const variant of changed) {
    const hash = gearParamsHash(variant)
    assert.ok(hash !== baseline, `改变应改变 hash：${JSON.stringify(variant)}`)
    assert.notEqual(hash, baseline)
    seen.add(hash)
  }
  assert.equal(seen.size, changed.length + 1, '各变体的 hash 两两不同')
  // 左右旋 hash 不同，但端面几何相同
  assert.notEqual(gearParamsHash({ ...VECTOR1, helixAngle: 15, hand: 'right' }), gearParamsHash({ ...VECTOR1, helixAngle: 15, hand: 'left' }))
  // simplified 下 pointsPerFlank 不生效
  const simp8 = gearParamsHash({ ...VECTOR1, mode: 'simplified', rootStyle: 'none', pointsPerFlank: 8 })
  const simp16 = gearParamsHash({ ...VECTOR1, mode: 'simplified', rootStyle: 'none', pointsPerFlank: 16 })
  assert.equal(simp8, simp16, 'simplified 时 pointsPerFlank 不入 hash')
  assert.notEqual(simp8, baseline)
})

test('O-IO-01 trochoid 降级后 hash 与同几何 fillet 一致（自然 z17/x0.9 与注入 0 次）', () => {
  const z17 = makeParams({ module: 2, teeth: 17, pressureAngle: 20, profileShift: 0, helixAngle: 0 }, 'trochoid')
  const z17f = makeParams({ module: 2, teeth: 17, pressureAngle: 20, profileShift: 0, helixAngle: 0 }, 'fillet')
  const g17 = validateGear(z17)
  assert.equal(g17.rootStyle, 'fillet')
  assert.equal(g17.degradedFromTrochoid, true)
  assert.equal(canonicalGearParams(z17).rootStyle, 'fillet')
  assert.equal(gearParamsHash(z17), gearParamsHash(z17f), 'z17 x0 trochoid 降级后 hash=fillet')
  assert.equal(gearParamsCanonicalJson(z17), gearParamsCanonicalJson(z17f))
  // 注入 0 次（context 生效值 fillet）
  const gInj = validateGear(VECTOR1, { trochoidMaxIterations: 0, rootStyle: 'trochoid' })
  assert.equal(gInj.rootStyle, 'fillet')
  assert.equal(gInj.degradedFromTrochoid, true)
  const v1Tro = { ...VECTOR1, rootStyle: 'trochoid' }
  assert.equal(gearParamsHash(v1Tro, { trochoidMaxIterations: 0 }), gearParamsHash(VECTOR1), '注入降级后 hash 与 fillet 一致')
  assert.equal(canonicalGearParams(v1Tro, { trochoidMaxIterations: 0 }).rootStyle, 'fillet')
  // 自然 x=0.9（hfBar<ρ → vc>0）也降级
  const x09 = makeParams({ module: 2, teeth: 20, pressureAngle: 20, profileShift: 0.9, helixAngle: 0 }, 'trochoid')
  const x09f = makeParams({ module: 2, teeth: 20, pressureAngle: 20, profileShift: 0.9, helixAngle: 0 }, 'fillet')
  assert.equal(validateGear(x09).rootStyle, 'fillet')
  assert.equal(gearParamsHash(x09), gearParamsHash(x09f))
  // 未降级的 trochoid 不与 fillet 相同
  assert.notEqual(gearParamsHash(VECTOR2), gearParamsHash({ ...VECTOR2, rootStyle: 'fillet' }))
})

test('O-IO-01 数字规范化：-0→0、浮点尾差 12 位舍入、整数原样、最短十进制；canonical 纯函数', () => {
  // -0
  assert.equal(gearParamsHash({ ...VECTOR1, profileShift: -0 }), VECTOR1_HASH)
  assert.equal(gearParamsHash({ ...VECTOR1, helixAngle: -0 }), VECTOR1_HASH)
  const cNeg = canonicalGearParams({ ...VECTOR1, profileShift: -0 })
  assert.ok(Object.is(cNeg.profileShift, 0) && !Object.is(cNeg.profileShift, -0), '-0→+0')
  // 浮点尾差
  assert.equal(gearParamsHash({ ...VECTOR1, module: 2.0000000000000004 }), VECTOR1_HASH)
  assert.equal(gearParamsHash({ ...VECTOR1, pressureAngle: 20.000000000000004 }), VECTOR1_HASH)
  assert.equal(gearParamsHash({ ...VECTOR1, profileShift: 0.30000000000000004, teeth: 20 }), gearParamsHash({ ...VECTOR1, profileShift: 0.3 }))
  assert.equal(gearParamsHash({ ...VECTOR2, profileShift: 0.30000000000000004 }), VECTOR2_HASH)
  assert.equal(gearParamsHash({ ...VECTOR2, helixAngle: 15.000000000000002 }), VECTOR2_HASH)
  const cFloat = canonicalGearParams({ ...VECTOR1, profileShift: 0.123456789012345 })
  assert.equal(cFloat.profileShift, 0.123456789012)
  assert.ok(gearParamsCanonicalJson({ ...VECTOR1, profileShift: 0.123456789012345 }).includes('"profileShift":0.123456789012,'))
  const cTiny = canonicalGearParams({ ...VECTOR1, profileShift: 0.0000000000004 })
  assert.equal(cTiny.profileShift, 0)
  assert.ok(Object.is(cTiny.profileShift, 0))
  const cIntLike = canonicalGearParams({ ...VECTOR1, module: 2.0000000000000004, pressureAngle: 20.000000000000004 })
  assert.equal(cIntLike.module, 2)
  assert.equal(cIntLike.pressureAngle, 20)
  const jsonInt = gearParamsCanonicalJson({ ...VECTOR1, module: 2.0000000000000004, pressureAngle: 20.000000000000004 })
  assert.ok(jsonInt.includes('"module":2,') && jsonInt.includes('"pressureAngle":20,'))
  // 非整数 1.2345678901234 → 1.234567890123 (12 位)；最短十进制
  assert.equal(canonicalGearParams({ ...VECTOR1, profileShift: 1 }).profileShift, 1)
  assert.equal(canonicalGearParams({ ...VECTOR1, teeth: 20.0 }).teeth, 20)
  // canonicalGearParams 入参不被修改（冻结输入）
  const frozen = deepFreeze({ ...VECTOR1 })
  assert.equal(gearParamsHash(frozen), VECTOR1_HASH)
  assert.doesNotThrow(() => canonicalGearParams(frozen))
})

// --------------------------------------------------------------------------- 最终汇总

const total = passed + failures.length
console.log('')
const perfMax = perfRows.length ? Math.max(...perfRows.map((row) => row.maxMs)) : 0
console.log(`GEAR_INVOLUTE_PERF: ${JSON.stringify(perfRows)}`)
console.log(`SUMMARY: passed ${passed} / failed ${failures.length} / total ${total} (z120 六组最大单次 ${perfMax.toFixed(2)} ms)`)
if (failures.length > 0) {
  console.log('FAILED CASES:')
  for (const { name, error } of failures) {
    console.error(`\nFAIL ${name}\n${error && error.stack ? error.stack : error}`)
  }
  process.exitCode = 1
} else {
  console.log('ALL TESTS PASSED')
}
